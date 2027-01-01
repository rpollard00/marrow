#!/usr/bin/env bun
/**
 * Black-box live E2E suite for `pkg/mito_ai/` via the real compiled `mito` binary.
 *
 * Usage:
 *   bun scripts/e2e-mito-ai.ts --bin /path/to/mito [--verbose]
 *
 * Safety:
 *   - Uses isolated temp HOME + PI_CODING_AGENT_DIR + workspace; never touches the
 *     developer's real agent config directory (built dynamically with no literal path).
 *   - Starts a single loopback HTTP server on 127.0.0.1:0 serving:
 *       /v1/chat/completions                       (OpenAI Completions SSE)
 *       /v1/responses                              (OpenAI Responses SSE)
 *       /v1beta/models/<id>:streamGenerateContent  (Google Gemini SSE)
 *   - Drives `--print`, `--mode json`, `--mode rpc`, `--list-models`, `--models`,
 *     `--thinking`, `--tools`, `--model`, and `--api-key` against that server.
 */

import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

interface ToolCallTurn {
  id: string;
  name: string;
  /** Object args are JSON-stringified; string args are sent verbatim (for malformed JSON). */
  arguments?: Record<string, unknown> | string;
  /** Optional explicit raw argument chunks for multi-chunk streaming. */
  chunks?: string[];
}

interface TurnUsage {
  input?: number;
  output?: number;
  total?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  /** OpenRouter reported usage accounting. */
  cost?: number;
  isByok?: boolean;
  upstreamCost?: number;
}

interface MockTurn {
  text?: string | string[];
  reasoning?: string | string[];
  /** OpenAI Completions reasoning field name (default `reasoning_content`). */
  reasoningField?: "reasoning_content" | "reasoning" | "reasoning_text";
  toolCalls?: ToolCallTurn[];
  finishReason?: string;
  usage?: TurnUsage;
  httpStatus?: number;
  httpBody?: string;
  contentType?: string;
  httpHeaders?: Record<string, string>;
  retryAfter?: string;
  retryAfterMs?: string;
  omitRetryAfter?: boolean;
  /** Raw SSE frames (already formatted including `data:` / blank lines). */
  rawSse?: string[];
  holdStreamMs?: number;
  headerDelayMs?: number;
  headerGate?: Promise<void>;
  frameDelayMs?: number;
  /** OpenAI Responses encrypted reasoning replay payload on output_item.done. */
  reasoningEncrypted?: string;
  /** OpenAI Responses: omit response.output_item.done for function calls. */
  omitOutputItemDone?: boolean;
  /** Google exact parts override. */
  googleParts?: Array<Record<string, unknown>>;
  /** Google exact usageMetadata override. */
  googleUsage?: Record<string, unknown>;
  /** Emit slow text chunks so RPC abort can cancel mid-stream. */
  slowChunks?: number;
  slowDelayMs?: number;
  slowTextPrefix?: string;
}

interface CapturedRequest {
  protocol: "completions" | "responses" | "google" | "interactions" | "unknown";
  path: string;
  query: string;
  method: string;
  receivedAt: number;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown>;
  sseChunksSent: number;
  contentChunksSent: number;
  streaming: boolean;
  aborted: boolean;
}

interface ScenarioResult {
  name: string;
  passed: boolean;
  ms: number;
  detail: string;
}

function parseArgs(argv: string[]): { bin: string; verbose: boolean } {
  let bin = process.env.MITO_BIN ?? "";
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin") {
      if (i + 1 >= argv.length) {
        console.error("Error: --bin requires a path.\nUsage: bun scripts/e2e-mito-ai.ts --bin <path-to-mito> [--verbose]");
        process.exit(2);
      }
      bin = argv[++i];
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length);
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/e2e-mito-ai.ts --bin <path-to-mito> [--verbose]");
      process.exit(0);
    } else {
      console.error(`Error: unknown argument: ${arg}\nUsage: bun scripts/e2e-mito-ai.ts --bin <path-to-mito> [--verbose]`);
      process.exit(2);
    }
  }
  if (!bin) {
    console.error("Error: --bin <path-to-compiled-mito> is required.\nUsage: bun scripts/e2e-mito-ai.ts --bin <path-to-mito> [--verbose]");
    process.exit(2);
  }
  if (!existsSync(bin)) {
    console.error(`Error: compiled mito binary not found: "${bin}". Pass --bin <path-to-compiled-mito>.`);
    process.exit(2);
  }
  return { bin: resolve(bin), verbose };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunkList(value: string | string[] | undefined, parts = 2): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  if (value.length <= 2) return [value];
  const n = Math.max(1, Math.min(parts, value.length));
  const size = Math.ceil(value.length / n);
  const out: string[] = [];
  for (let i = 0; i < value.length; i += size) out.push(value.slice(i, i + size));
  return out;
}

function rawToolArgs(tc: ToolCallTurn): string {
  if (typeof tc.arguments === "string") return tc.arguments;
  return JSON.stringify(tc.arguments ?? {});
}

function toolArgChunks(tc: ToolCallTurn): string[] {
  if (tc.chunks && tc.chunks.length > 0) return tc.chunks;
  const raw = rawToolArgs(tc);
  if (raw.length <= 6) return [raw];
  const mid = Math.floor(raw.length / 2);
  return [raw.slice(0, mid), raw.slice(mid)];
}

function googleArgsValue(tc: ToolCallTurn): unknown {
  if (typeof tc.arguments === "string") {
    try {
      return JSON.parse(tc.arguments);
    } catch {
      return tc.arguments;
    }
  }
  return tc.arguments ?? {};
}

function createMockAiServer() {
  let queue: MockTurn[] = [];
  const requests: CapturedRequest[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST") {
        return new Response(`Not found: ${url.pathname}`, { status: 404 });
      }
      const rawBody = await req.text();
      let body: Record<string, unknown> = {};
      try {
        body = req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
          ? Object.fromEntries(new URLSearchParams(rawBody))
          : JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });

      let protocol: CapturedRequest["protocol"] = "unknown";
      if (url.pathname.endsWith("/chat/completions")) protocol = "completions";
      else if (url.pathname.endsWith("/responses")) protocol = "responses";
      else if (url.pathname.includes(":streamGenerateContent")) protocol = "google";
      else if (url.pathname.endsWith("/interactions:createPerUserQuota")) protocol = "interactions";

      const captured: CapturedRequest = {
        protocol,
        path: url.pathname,
        query: url.search,
        method: req.method,
        receivedAt: performance.now(),
        headers,
        rawBody,
        body,
        sseChunksSent: 0,
        contentChunksSent: 0,
        streaming: false,
        aborted: false,
      };
      requests.push(captured);

      if (url.pathname === "/oauth/token") {
        const chatGptGrant = body.resource === "https://api.openai.com/v1" ? {
          id_token: "oauth-live-id",
          scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        } : {};
        return Response.json({
          access_token: "oauth-live-access",
          refresh_token: "oauth-live-refresh",
          expires_in: 3600,
          ...chatGptGrant,
        });
      }

      const turn = queue.shift() ?? { text: "mock default response" };
      if (turn.headerGate) await turn.headerGate;
      if (turn.headerDelayMs) await Bun.sleep(turn.headerDelayMs);

      if (turn.httpStatus !== undefined) {
        const status = turn.httpStatus;
        const errBody = turn.httpBody ?? '{"error":{"message":"mock provider error"}}';
        const respHeaders: Record<string, string> = {
          "Content-Type": turn.contentType ?? "application/json",
          ...(turn.httpHeaders ?? {}),
        };
        if (turn.retryAfter !== undefined) respHeaders["Retry-After"] = turn.retryAfter;
        if (turn.retryAfterMs !== undefined) respHeaders["Retry-After-Ms"] = turn.retryAfterMs;
        if (
          turn.httpStatus === 429 && !turn.omitRetryAfter &&
          respHeaders["Retry-After"] === undefined &&
          respHeaders["retry-after"] === undefined &&
          turn.retryAfterMs === undefined
        ) {
          respHeaders["Retry-After"] = "0";
        }
        return new Response(errBody, { status, headers: respHeaders });
      }

      const streamResponse = (
        producer: (
          send: (frame: string) => boolean,
          closed: () => boolean,
          sleep: (ms: number) => Promise<void>,
        ) => Promise<void>,
      ) => {
        captured.streaming = true;
        let isClosed = false;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (frame: string): boolean => {
              if (isClosed || req.signal.aborted) return false;
              try {
                controller.enqueue(encoder.encode(frame));
                captured.sseChunksSent++;
                return true;
              } catch {
                isClosed = true;
                return false;
              }
            };
            const closed = () => isClosed || req.signal.aborted;
            const onAbort = () => {
              captured.aborted = true;
              isClosed = true;
              try {
                controller.close();
              } catch {
                // already closed
              }
            };
            req.signal.addEventListener("abort", onAbort, { once: true });
            try {
              await producer(send, closed, (ms) => Bun.sleep(ms));
              if (!isClosed && !req.signal.aborted) {
                controller.close();
                isClosed = true;
              }
            } finally {
              req.signal.removeEventListener("abort", onAbort);
              captured.streaming = false;
            }
          },
          cancel() {
            captured.aborted = true;
            isClosed = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      };

      if (turn.rawSse !== undefined) {
        return streamResponse(async (send, closed, sleep) => {
          for (const [index, frame] of turn.rawSse!.entries()) {
            if (index > 0 && turn.frameDelayMs) await sleep(turn.frameDelayMs);
            if (closed() || !send(frame)) return;
          }
          const deadline = performance.now() + (turn.holdStreamMs ?? 0);
          while (!closed() && performance.now() < deadline) await sleep(20);
        });
      }

      if (protocol === "completions") {
        const model = typeof body.model === "string" ? body.model : "mock-model";
        const base = () => ({
          id: "chatcmpl-s5",
          object: "chat.completion.chunk",
          created: 1,
          model,
        });
        return streamResponse(async (send, closed, sleep) => {
          const sendDelta = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
            send(sseFrame({ ...base(), ...extra, choices: [{ index: 0, delta, finish_reason: finish }] }));

          if (!sendDelta({ role: "assistant" })) return;
          const rField = turn.reasoningField ?? "reasoning_content";
          for (const chunk of chunkList(turn.reasoning)) {
            if (closed() || !sendDelta({ [rField]: chunk })) return;
          }
          if (turn.slowChunks && turn.slowChunks > 0) {
            const delay = turn.slowDelayMs ?? 120;
            const prefix = turn.slowTextPrefix ?? "slow";
            for (let i = 0; i < turn.slowChunks; i++) {
              if (closed()) return;
              if (!sendDelta({ content: `${prefix}-${i} ` })) return;
              captured.contentChunksSent++;
              await sleep(delay);
            }
          } else {
            for (const chunk of chunkList(turn.text)) {
              if (!sendDelta({ content: chunk })) return;
              captured.contentChunksSent++;
            }
          }
          if (turn.toolCalls && turn.toolCalls.length > 0) {
            for (let idx = 0; idx < turn.toolCalls.length; idx++) {
              const tc = turn.toolCalls[idx];
              const chunks = toolArgChunks(tc);
              if (!sendDelta({
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: chunks[0] ?? "" },
                  },
                ],
              })) return;
              for (let ci = 1; ci < chunks.length; ci++) {
                if (!sendDelta({
                  tool_calls: [{ index: idx, function: { arguments: chunks[ci] } }],
                })) return;
              }
              captured.contentChunksSent++;
            }
          }
          const finish = turn.finishReason ?? (turn.toolCalls && turn.toolCalls.length > 0 ? "tool_calls" : "stop");
          const u = turn.usage ?? {};
          const prompt = u.input ?? 12;
          const cached = u.cacheRead ?? 0;
          const completion = u.output ?? 5;
          const usage: Record<string, unknown> = {
            prompt_tokens: prompt + cached + (u.cacheWrite ?? 0),
            completion_tokens: completion,
            total_tokens: u.total ?? prompt + cached + (u.cacheWrite ?? 0) + completion,
          };
          if (cached > 0 || u.cacheWrite) {
            usage.prompt_tokens_details = {
              cached_tokens: cached,
              ...(u.cacheWrite ? { cache_write_tokens: u.cacheWrite } : {}),
            };
          }
          if (u.reasoning) {
            usage.completion_tokens_details = { reasoning_tokens: u.reasoning };
          }
          if (u.cost !== undefined) {
            usage.cost = u.cost;
            usage.is_byok = u.isByok ?? false;
            if (u.upstreamCost !== undefined) {
              usage.cost_details = { upstream_inference_cost: u.upstreamCost };
            }
          }
          if (!sendDelta({}, finish, { usage })) return;
          send("data: [DONE]\n\n");
        });
      }

      if (protocol === "responses") {
        const model = typeof body.model === "string" ? body.model : "resp-model";
        return streamResponse(async (send, closed, sleep) => {
          let outputIndex = 0;
          const ev = (payload: Record<string, unknown>) => send(sseFrame(payload));
          if (!ev({ type: "response.created", response: { id: "resp_s5", status: "in_progress", model } })) return;
          const reasoningChunks = chunkList(turn.reasoning);
          if (reasoningChunks.length > 0) {
            const rIdx = outputIndex++;
            if (!ev({
              type: "response.output_item.added",
              output_index: rIdx,
              item: { type: "reasoning", id: "rs_s5", summary: [] },
            })) return;
            for (const chunk of reasoningChunks) {
              if (closed()) return;
              if (!ev({
                type: "response.reasoning_summary_text.delta",
                output_index: rIdx,
                item_id: "rs_s5",
                delta: chunk,
              })) return;
            }
            const rDone: Record<string, unknown> = {
              type: "reasoning",
              id: "rs_s5",
              summary: [{ type: "summary_text", text: reasoningChunks.join("") }],
            };
            if (turn.reasoningEncrypted) rDone.encrypted_content = turn.reasoningEncrypted;
            if (!ev({
              type: "response.output_item.done",
              output_index: rIdx,
              item: rDone,
            })) return;
          }
          const textChunks = chunkList(turn.text);
          if (textChunks.length > 0 || turn.slowChunks) {
            const mIdx = outputIndex++;
            if (!ev({
              type: "response.output_item.added",
              output_index: mIdx,
              item: { type: "message", id: "msg_s5", role: "assistant", content: [] },
            })) return;
            if (turn.slowChunks && turn.slowChunks > 0) {
              const delay = turn.slowDelayMs ?? 120;
              const prefix = turn.slowTextPrefix ?? "slow";
              for (let i = 0; i < turn.slowChunks; i++) {
                if (closed()) return;
                if (!ev({
                  type: "response.output_text.delta",
                  output_index: mIdx,
                  content_index: 0,
                  delta: `${prefix}-${i} `,
                })) return;
                captured.contentChunksSent++;
                await sleep(delay);
              }
            } else {
              for (const chunk of textChunks) {
                if (!ev({
                  type: "response.output_text.delta",
                  output_index: mIdx,
                  content_index: 0,
                  delta: chunk,
                })) return;
                captured.contentChunksSent++;
              }
            }
          }
          for (let i = 0; i < (turn.toolCalls ?? []).length; i++) {
            const tc = turn.toolCalls![i];
            const idx = outputIndex++;
            const itemId = `fc_${i}_${tc.id}`;
            const chunks = toolArgChunks(tc);
            const full = rawToolArgs(tc);
            if (!ev({
              type: "response.output_item.added",
              output_index: idx,
              item: {
                type: "function_call",
                id: itemId,
                call_id: tc.id,
                name: tc.name,
                arguments: "",
              },
            })) return;
            for (const chunk of chunks) {
              if (!ev({
                type: "response.function_call_arguments.delta",
                output_index: idx,
                item_id: itemId,
                delta: chunk,
              })) return;
              captured.contentChunksSent++;
            }
            if (!ev({
              type: "response.function_call_arguments.done",
              output_index: idx,
              item_id: itemId,
              arguments: full,
            })) return;
            if (!turn.omitOutputItemDone) {
              if (!ev({
                type: "response.output_item.done",
                output_index: idx,
                item: {
                  type: "function_call",
                  id: itemId,
                  call_id: tc.id,
                  name: tc.name,
                  arguments: full,
                },
              })) return;
            }
          }
          const u = turn.usage ?? {};
          const input = u.input ?? 12;
          const cached = u.cacheRead ?? 0;
          const cacheWrite = u.cacheWrite ?? 0;
          const output = u.output ?? 5;
          const rawInput = input + cached + cacheWrite;
          const usageObj: Record<string, unknown> = {
            input_tokens: rawInput,
            output_tokens: output,
            total_tokens: u.total ?? rawInput + output,
            input_tokens_details: { cached_tokens: cached, cache_write_tokens: cacheWrite },
          };
          if (u.reasoning) usageObj.output_tokens_details = { reasoning_tokens: u.reasoning };
          const finishReason = turn.finishReason ?? "stop";
          if (finishReason === "length") {
            if (!ev({
              type: "response.incomplete",
              response: {
                id: "resp_s5",
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
                usage: usageObj,
              },
            })) return;
          } else {
            if (!ev({
              type: "response.completed",
              response: { id: "resp_s5", status: "completed", usage: usageObj },
            })) return;
          }
          send("data: [DONE]\n\n");
        });
      }

      if (protocol === "google") {
        return streamResponse(async (send, closed, sleep) => {
          if (turn.googleParts && turn.googleParts.length > 0) {
            const last = turn.googleParts.length - 1;
            for (let i = 0; i <= last; i++) {
              if (closed()) return;
              const frame: Record<string, unknown> = {
                candidates: [
                  {
                    content: { role: "model", parts: [turn.googleParts[i]] },
                    ...(i === last ? { finishReason: turn.finishReason ?? "STOP" } : {}),
                  },
                ],
              };
              if (i === last && turn.googleUsage) frame.usageMetadata = turn.googleUsage;
              if (!send(sseFrame(frame))) return;
              captured.contentChunksSent++;
            }
            return;
          }
          const parts: Array<Record<string, unknown>> = [];
          const reasonChunks = chunkList(turn.reasoning, 2);
          for (let i = 0; i < reasonChunks.length; i++) {
            parts.push({
              thought: true,
              text: reasonChunks[i],
              ...(i === 0 ? { thoughtSignature: "c2lnLXRo" } : {}),
            });
          }
          if (turn.slowChunks && turn.slowChunks > 0) {
            const delay = turn.slowDelayMs ?? 120;
            const prefix = turn.slowTextPrefix ?? "slow";
            for (let i = 0; i < turn.slowChunks; i++) {
              if (closed()) return;
              if (!send(sseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: `${prefix}-${i} ` }] } }],
              }))) return;
              captured.contentChunksSent++;
              await sleep(delay);
            }
            return;
          }
          for (const chunk of chunkList(turn.text, 2)) {
            parts.push({ text: chunk });
          }
          for (let i = 0; i < (turn.toolCalls ?? []).length; i++) {
            const tc = turn.toolCalls![i];
            parts.push({
              functionCall: {
                id: tc.id,
                name: tc.name,
                args: googleArgsValue(tc),
              },
              ...(i === 0 ? { thoughtSignature: "c2lnLWZj" } : {}),
            });
          }
          const u = turn.usage ?? {};
          const googleUsage = turn.googleUsage ?? {
            promptTokenCount: (u.input ?? 12) + (u.cacheRead ?? 0),
            candidatesTokenCount: u.output ?? 5,
            thoughtsTokenCount: u.reasoning ?? 0,
            cachedContentTokenCount: u.cacheRead ?? 0,
            totalTokenCount: u.total ?? ((u.input ?? 12) + (u.cacheRead ?? 0) + (u.output ?? 5)),
          };
          if (!send(sseFrame({
            candidates: [
              {
                content: { role: "model", parts },
                finishReason: turn.finishReason ?? "STOP",
              },
            ],
            usageMetadata: googleUsage,
          }))) return;
          captured.contentChunksSent += Math.max(1, parts.length);
        });
      }

      return new Response(`Unsupported path: ${url.pathname}`, { status: 404 });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    port: server.port,
    requests,
    setTurns(turns: MockTurn[]) {
      queue = [...turns];
    },
    reset() {
      queue = [];
      requests.length = 0;
    },
    get inFlightCount() {
      return requests.filter((request) => request.streaming).length;
    },
    get abortedCount() {
      return requests.filter((request) => request.aborted).length;
    },
    stop() {
      server.stop(true);
    },
  };
}

interface IsolatedEnv {
  root: string;
  home: string;
  agentDir: string;
  cwd: string;
  sessionsDir: string;
  modelsJsonPath: string;
  settingsJsonPath: string;
  env: Record<string, string>;
  cleanup: () => void;
}

const CODEX_TOKEN = `test.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "phase-four-account" },
})).toString("base64url")}.test`;

function defaultModelsConfig(origin: string) {
  return {
    providers: {
      "s5-oai": {
        name: "S5 OpenAI Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-literal-key",
        headers: {
          "X-Provider-Header": "provider-hdr",
          "X-Override-Me": "provider-value",
        },
        models: [
          {
            id: "mock-model",
            name: "S5 Mock Model",
            reasoning: false,
            input: ["text", "image"],
            contextWindow: 128000,
            maxTokens: 4096,
            headers: {
              "X-Model-Header": "model-hdr",
              "X-Override-Me": "model-value",
            },
          },
          {
            id: "reasoning-model",
            name: "S5 Reasoning Model",
            reasoning: true,
            contextWindow: 128000,
            maxTokens: 8192,
            thinkingLevelMap: { xhigh: "xhigh" },
          },
          {
            id: "compat-model",
            name: "S5 Compat Model",
            reasoning: true,
            contextWindow: 64000,
            maxTokens: 1024,
            headers: {
              "X-Model-Header": "model-hdr",
              "X-Override-Me": "model-value",
            },
            compat: {
              supportsDeveloperRole: false,
              supportsStore: false,
              supportsUsageInStreaming: false,
              promptCacheKeyMode: "disabled",
              zaiToolStream: true,
            },
          },
          {
            id: "override-me",
            name: "Before Override",
            reasoning: false,
            contextWindow: 64000,
            maxTokens: 1024,
          },
        ],
        modelOverrides: {
          "override-me": {
            name: "After Override",
            contextWindow: 200000,
            maxTokens: 2048,
            headers: { "X-Model-Override": "override-hdr" },
          },
        },
      },
      "s5-codex": {
        baseUrl: `${origin}/backend-api/`,
        api: "openai-codex-responses",
        apiKey: CODEX_TOKEN,
        models: [
          { id: "gpt-5.5", name: "Codex SSE fixture", reasoning: true,
            thinkingLevelMap: { minimal: "low", low: "low", xhigh: "xhigh" } },
          { id: "codex-headers", name: "Codex overridden identity",
            headers: { Originator: "test-client", "user-agent": "mito-e2e/1" },
            compat: { promptCacheKeyMode: "disabled" } },
        ],
      },
      "s5-interactions": {
        baseUrl: `${origin}/v1beta`,
        api: "google-interactions",
        apiKey: "ultra-loopback-token",
        models: [
          { id: "gemini-4-hydrogen", name: "Interactions Hydrogen", reasoning: true,
            thinkingLevelMap: { off: "low", low: "low", medium: "medium", high: "high" } },
        ],
      },
      "llama.cpp": {
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        models: [{ id: "local-llama", name: "Local llama.cpp", contextWindow: 8192 }],
      },
      "s5-responses": {
        name: "S5 Responses Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-responses",
        apiKey: "sk-responses-key",
        models: [
          { id: "resp-developer", name: "Developer role", reasoning: true, compat: { supportsDeveloperRole: true } },
          { id: "resp-system", name: "System role", reasoning: true, compat: { supportsDeveloperRole: false } },
          {
            id: "tier-model",
            name: "Tier Model",
            maxTokens: 4096,
            cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 },
            samplingParams: { service_tier: "priority" },
          },
          {
            id: "resp-model",
            name: "S5 Responses Model",
            reasoning: true,
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
      "s5-google": {
        name: "S5 Google Loopback",
        baseUrl: `${origin}/v1beta`,
        api: "google-generative-ai",
        apiKey: "sk-google-key",
        models: [
          {
            id: "gemini-2.5-flash",
            name: "S5 Gemini 2.5 Flash",
            input: ["text", "image"],
            reasoning: true,
            contextWindow: 1048576,
            maxTokens: 8192,
            compat: { thinkingConfig: "budget" },
          },
          {
            id: "gemini-3.5-flash",
            name: "S5 Gemini 3.5 Flash",
            input: ["text", "image"],
            reasoning: true,
            contextWindow: 1048576,
            maxTokens: 8192,
            compat: { thinkingConfig: "level" },
          },
        ],
      },
      "google-vertex": {
        baseUrl: `${origin}/vertex/v1`,
        apiKey: "vertex-loopback-key",
        headers: { "X-Vertex-Route": "mock-vertex" },
      },
      "s5-bedrock": {
        baseUrl: `${origin}/bedrock`,
        api: "bedrock-converse-stream",
        apiKey: "bedrock-loopback-key",
        headers: { "X-Bedrock-Route": "mock-bedrock" },
        models: [{ id: "us.mock-v1:0", name: "Bedrock proxy", maxTokens: 4096, cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } }],
      },
      "s5-cache": {
        baseUrl: `${origin}/cache/v1`,
        api: "openai-responses",
        apiKey: "sk-cache-key",
        headers: { "X-Client-Request-ID": "configured-affinity" },
        models: [
          { id: "cache-disabled", name: "Disabled key", compat: { promptCacheKeyMode: "disabled" } },
          { id: "cache-long", name: "Long cache", compat: { supportsLongCacheRetention: true } },
          { id: "cache-short", name: "Short cache", compat: { supportsLongCacheRetention: false } },
        ],
      },
      "s5-envkey": {
        name: "S5 Env Key Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "$S5_AI_ENV_KEY",
        models: [
          { id: "env-model", name: "S5 Env Key Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-cmdkey": {
        name: "S5 Cmd Key Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "!printf 'sk-from-command'",
        models: [
          { id: "cmd-model", name: "S5 Cmd Key Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-hdrenv": {
        name: "S5 Header Env Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-hdrenv",
        headers: { "X-Env-Header": "${S5_HEADER_ENV}" },
        models: [
          { id: "hdrenv-model", name: "S5 Header Env Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-cmdhdr": {
        name: "S5 Cmd Header Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-cmdhdr",
        headers: { "X-Cmd-Header": "!printf 'cmd-header-from-shell'" },
        models: [
          { id: "cmd-hdr-model", name: "S5 Cmd Header Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-authcmd": {
        name: "S5 AuthHeader Cmd Key Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "!sh -c 'echo tick >> \"$PI_CODING_AGENT_DIR/authcmd-count\"; printf sk-authcmd-once'",
        authHeader: true,
        models: [
          { id: "auth-model", name: "S5 AuthHeader Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      openai: {
        baseUrl: `${origin}/v1`,
        apiKey: "sk-openai-override",
        headers: { "X-OpenAI-Override": "yes" },
        modelOverrides: {
          "gpt-5.4": {
            name: "S5 GPT 5.4 Override",
            contextWindow: 512000,
            maxTokens: 64000,
            compat: { promptCacheKeyMode: "enabled" },
          },
        },
      },
      "s5-mistral": {
        name: "S5 Mistral Loopback",
        baseUrl: `${origin}/v1`,
        api: "mistral-conversations",
        apiKey: "sk-mistral-key",
        headers: { "X-Mistral-Hdr": "mistral-hdr" },
        models: [
          {
            id: "mistral-magistral",
            name: "S5 Mistral Magistral",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 128000,
            maxTokens: 4096,
          },
          {
            id: "mistral-effort",
            name: "S5 Mistral Effort",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            thinkingLevelMap: {
              off: "none",
              minimal: null,
              low: null,
              medium: null,
              high: "high",
              xhigh: null,
              max: "max",
            },
          },
          {
            id: "mistral-plain",
            name: "S5 Mistral Plain",
            reasoning: false,
            input: ["text", "image"],
            contextWindow: 128000,
            maxTokens: 2048,
          },
          {
            id: "mistral-strict",
            name: "S5 Mistral Strict",
            reasoning: false,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 2048,
            compat: { supportsStrictMode: true },
          },
        ],
      },
      openrouter: {
        baseUrl: `${origin}/api/v1`,
        apiKey: "sk-openrouter-key",
      },
      groq: {
        baseUrl: `${origin}/openai/v1`,
        apiKey: "gsk-loopback-key",
        modelOverrides: {
          "openai/gpt-oss-20b": {
            compat: {
              supportsDeveloperRole: true,
              maxTokensField: "max_completion_tokens",
              requiresToolResultName: true,
            },
          },
        },
      },
      cerebras: {
        baseUrl: `${origin}/v1`,
        apiKey: "csk-loopback-key",
      },
      xai: {
        baseUrl: `${origin}/v1`,
        apiKey: "xai-loopback-key",
      },
      azure: {
        baseUrl: `${origin}/openai/v1?api-version=2025-01-01-preview`,
        apiKey: "az-loopback-key",
        headers: { "X-Azure-Custom": "az-hdr" },
        models: [{
          id: "azure-chat",
          name: "Azure Chat deployment",
          api: "openai-completions",
          reasoning: true,
          thinkingLevelMap: { high: "high" },
          compat: { supportsDeveloperRole: true, thinkingFormat: "deepseek", promptCacheKeyMode: "enabled" },
        }],
      },
      "s5-ollama": {
        name: "S5 Ollama Local Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        models: [
          { id: "llama-local", name: "S5 Local Llama", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
          {
            id: "llama-compat",
            name: "S5 Local Llama Compat",
            reasoning: true,
            contextWindow: 64000,
            maxTokens: 2048,
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: "max_tokens",
              requiresToolResultName: true,
              thinkingFormat: "openai",
            },
          },
        ],
      },
      "s5-azdep": {
        name: "S5 Azure Deployment Path Loopback",
        baseUrl: `${origin}/openai/deployments/mydeploy?api-version=2024-10-21`,
        api: "azure-openai-responses",
        apiKey: "sk-azdep-key",
        models: [
          { id: "dep-model", name: "S5 Azure Deploy Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-azdefault": {
        name: "S5 Azure Default Version Loopback",
        baseUrl: `${origin}/v1`,
        api: "azure-openai-responses",
        apiKey: "sk-azdef-key",
        models: [
          { id: "dep-default", name: "S5 Azure Default Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-authcust": {
        name: "S5 Custom Auth Header Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-provider-secret",
        headers: { Authorization: "Bearer custom-auth-token", "X-Static": "static-hdr" },
        models: [
          {
            id: "cust-model",
            name: "S5 Custom Auth Model",
            reasoning: false,
            contextWindow: 64000,
            maxTokens: 2048,
            headers: { "X-Model-Env": "${S5_HEADER_ENV}", "X-Model-Cmd": "!printf 'model-cmd-ok'" },
          },
        ],
      },
      "s5-authon": {
        name: "S5 AuthHeader True Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-authon-secret",
        authHeader: true,
        headers: { Authorization: "Bearer ignored-config-token", "X-AuthOn": "yes" },
        models: [
          { id: "authon-model", name: "S5 AuthOn Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-azcust": {
        name: "S5 Azure Custom Header Loopback",
        baseUrl: `${origin}/v1?api-version=2024-10-21`,
        api: "azure-openai-responses",
        apiKey: "az-provider-secret",
        headers: { "api-key": "custom-az-key", "X-Az": "yes" },
        models: [
          { id: "azcust-model", name: "S5 Azure Custom Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-gcust": {
        name: "S5 Google Custom Header Loopback",
        baseUrl: `${origin}/v1beta`,
        api: "google-generative-ai",
        apiKey: "google-provider-secret",
        headers: { "x-goog-api-key": "custom-goog-key", "X-Goog-Extra": "gb" },
        models: [
          { id: "gem-cust", name: "S5 Gemini Custom Model", reasoning: false, contextWindow: 64000, maxTokens: 2048 },
        ],
      },
      "s5-gcli": {
        name: "S5 Gemini CLI Loopback",
        baseUrl: `${origin}/v1internal`,
        api: "google-gemini-cli",
        apiKey: "sk-gcli-key",
        models: [
          { id: "gemini-2.5-flash", name: "S5 Gemini CLI Flash", reasoning: true, contextWindow: 1048576, maxTokens: 8192 },
        ],
      },
      "s5-compat": {
        name: "S5 Compat Overrides Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-compat-key",
        models: [
          {
            id: "dev-max",
            name: "S5 Dev Max",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 64000,
            maxTokens: 2048,
            compat: {
              supportsDeveloperRole: true,
              maxTokensField: "max_completion_tokens",
              requiresToolResultName: true,
              supportsStore: false,
              supportsUsageInStreaming: true,
              supportsStrictMode: true,
              thinkingFormat: "openai",
            },
          },
          {
            id: "deepseek-style",
            name: "S5 DeepSeek Style",
            reasoning: true,
            input: ["text"],
            contextWindow: 64000,
            maxTokens: 2048,
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: "max_tokens",
              requiresToolResultName: true,
              requiresReasoningContentOnAssistantMessages: true,
              thinkingFormat: "deepseek",
              supportsUsageInStreaming: false,
            },
          },
          {
            id: "qwen-style",
            name: "S5 Qwen Style",
            reasoning: true,
            input: ["text"],
            contextWindow: 64000,
            maxTokens: 2048,
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: "max_tokens",
              thinkingFormat: "qwen",
            },
          },
          {
            id: "zai-style",
            name: "S5 Zai Style",
            reasoning: true,
            input: ["text"],
            contextWindow: 64000,
            maxTokens: 2048,
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: "max_tokens",
              thinkingFormat: "zai",
              zaiToolStream: true,
            },
          },
        ],
      },
      "github-copilot": {
        baseUrl: `${origin}`,
        apiKey: "gh-copilot-key",
        modelOverrides: {
          "gemini-4-carbon": {
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: "max_tokens",
              requiresToolResultName: true,
              thinkingFormat: "openai",
            },
          },
        },
      },
    },
  };
}

function createIsolatedEnv(
  origin: string,
  opts: { modelsRaw?: string; settingsRaw?: string } = {},
): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), "mito-ai-"));
  const home = join(root, "home");
  const agentDir = join(home, [".pi", "agent"].join("/"));
  const cwd = join(root, "workspace");
  const sessionsDir = join(root, "sessions");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const modelsJsonPath = join(agentDir, "models.json");
  writeFileSync(
    modelsJsonPath,
    opts.modelsRaw ?? `${JSON.stringify(defaultModelsConfig(origin), null, 2)}\n`,
    "utf8",
  );
  const settingsJsonPath = join(agentDir, "settings.json");
  writeFileSync(
    settingsJsonPath,
    opts.settingsRaw ??
      `${JSON.stringify(
        {
          retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
          cacheWarming: "off",
          autoCompact: false,
        },
        null,
        2,
      )}\n`,
    "utf8",
  );

  writeFileSync(join(cwd, "a.txt"), "ALPHA_FILE_CONTENT\n", "utf8");
  writeFileSync(join(cwd, "b.txt"), "BETA_FILE_CONTENT\n", "utf8");
  writeFileSync(join(cwd, "secret.txt"), "DO_NOT_READ_PARTIAL_TOOL_ARG\n", "utf8");

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    TERM: "xterm-256color",
    NO_COLOR: "1",
    S5_AI_ENV_KEY: "sk-from-env",
    S5_HEADER_ENV: "header-from-env",
  };
  return {
    root,
    home,
    agentDir,
    cwd,
    sessionsDir,
    modelsJsonPath,
    settingsJsonPath,
    env,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

type MitoChild = Pick<Bun.Subprocess, "exited" | "exitCode" | "signalCode" | "kill">;

async function childExitWithin(child: MitoChild, timeoutMs: number): Promise<number | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      child.exited,
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function reapChild(child: MitoChild): Promise<number> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    if (await childExitWithin(child, 500) === undefined) child.kill("SIGKILL");
  }
  return await child.exited;
}

async function runMito(
  bin: string,
  args: string[],
  env: IsolatedEnv,
  timeoutMs = 20_000,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    cwd: env.cwd,
    env: { ...env.env, ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const [code, stdout, stderr] = await Promise.all([
      (async () => {
        const code = await childExitWithin(proc, timeoutMs);
        if (code === undefined) await reapChild(proc);
        return code;
      })(),
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (code === undefined) {
      throw new Error(`mito timed out after ${timeoutMs}ms: ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`);
    }
    return { code, stdout, stderr };
  } finally {
    await reapChild(proc);
  }
}

const BASE_FLAGS = [
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-session",
];

function modelArgs(provider: string, model: string, extra: string[] = []): string[] {
  return [...BASE_FLAGS, "--provider", provider, "--model", model, ...extra];
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") out.push(obj as Record<string, unknown>);
    } catch (err) {
      throw new Error(`Non-JSON line in stream: ${line} (${String(err)})`);
    }
  }
  return out;
}

function assistantMessages(events: Array<Record<string, unknown>>) {
  const out: Array<Record<string, unknown>> = [];
  for (const ev of events) {
    if (ev.type === "message_end" && ev.message && (ev.message as Record<string, unknown>).role === "assistant") {
      out.push(ev.message as Record<string, unknown>);
    }
  }
  return out;
}

function messageText(msg: Record<string, unknown>): string {
  const content = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
  return content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => String(b.text))
    .join("");
}

function lastAssistant(events: Array<Record<string, unknown>>): Record<string, unknown> {
  const msgs = assistantMessages(events);
  assert(msgs.length > 0, "expected at least one assistant message_end");
  return msgs[msgs.length - 1];
}

function messageUsage(msg: Record<string, unknown>): Record<string, unknown> {
  const u = msg.usage;
  assert(u && typeof u === "object", `assistant message missing usage: ${JSON.stringify(msg).slice(0, 200)}`);
  return u as Record<string, unknown>;
}

function messageStopReason(msg: Record<string, unknown>): string {
  return String(msg.stopReason ?? "");
}

function thinkingDeltas(events: Array<Record<string, unknown>>): string {
  let text = "";
  for (const ev of events) {
    if (ev.type !== "message_update") continue;
    const ame = ev.assistantMessageEvent as Record<string, unknown> | undefined;
    if (!ame) continue;
    if (ame.type === "thinking_delta" && typeof ame.delta === "string") text += ame.delta;
  }
  return text;
}

function textDeltas(events: Array<Record<string, unknown>>): string {
  let text = "";
  for (const ev of events) {
    if (ev.type !== "message_update") continue;
    const ame = ev.assistantMessageEvent as Record<string, unknown> | undefined;
    if (!ame) continue;
    if (ame.type === "text_delta" && typeof ame.delta === "string") text += ame.delta;
  }
  return text;
}

function toolCallEndEvents(events: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const ev of events) {
    if (ev.type !== "message_update") continue;
    const ame = ev.assistantMessageEvent as Record<string, unknown> | undefined;
    if (ame && ame.type === "toolcall_end") out.push(ame);
  }
  return out;
}

function toolExecutions(events: Array<Record<string, unknown>>) {
  const starts = new Map<string, Record<string, unknown>>();
  const ends = new Map<string, { isError: boolean; text: string; toolName: string; raw: Record<string, unknown> }>();
  for (const ev of events) {
    if (ev.type === "tool_execution_start") {
      starts.set(String(ev.toolCallId ?? ""), ev);
    } else if (ev.type === "tool_execution_end") {
      const id = String(ev.toolCallId ?? "");
      const result = (ev.result ?? {}) as { content?: Array<Record<string, unknown>> };
      const text = (result.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => String(b.text))
        .join("\n");
      ends.set(id, {
        isError: ev.isError === true,
        text,
        toolName: String(ev.toolName ?? ""),
        raw: ev,
      });
    }
  }
  return { starts, ends };
}

function headerValue(req: CapturedRequest, name: string): string | undefined {
  return req.headers[name.toLowerCase()];
}

function providerCount(stdout: string): number {
  return stdout.trim().split("\n").length - 1;
}

function sysTextArg(text: string): string[] {
  return ["--system-prompt", text];
}

class RpcClient {
  private proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  private buffer = "";
  private lines: Array<Record<string, unknown>> = [];
  private waiters: Array<{
    pred: (ev: Record<string, unknown>) => boolean;
    resolve: (ev: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private closed = false;
  private stderrBuf = "";
  private readerPromise: Promise<void>;

  constructor(bin: string, args: string[], env: IsolatedEnv) {
    this.proc = Bun.spawn([bin, ...args], {
      cwd: env.cwd,
      env: env.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.readerPromise = this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStderr() {
    const reader = this.proc.stderr.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrBuf += dec.decode(value, { stream: true });
      }
    } catch {
      // ignore
    }
  }

  private async pumpStdout() {
    const reader = this.proc.stdout.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = this.buffer.indexOf("\n")) !== -1) {
          const rawLine = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (!rawLine) continue;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(rawLine) as Record<string, unknown>;
          } catch (err) {
            this.failAll(new Error(`Invalid RPC JSONL line: ${rawLine} (${String(err)})`));
            continue;
          }
          let matched = false;
          for (let i = 0; i < this.waiters.length; i++) {
            const w = this.waiters[i];
            if (w.pred(obj)) {
              this.waiters.splice(i, 1);
              clearTimeout(w.timer);
              w.resolve(obj);
              matched = true;
              break;
            }
          }
          if (!matched) this.lines.push(obj);
        }
      }
    } finally {
      this.closed = true;
      this.failAll(new Error(`RPC stdout closed unexpectedly. stderr=${this.stderrBuf}`));
    }
  }

  private failAll(err: Error) {
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  send(cmd: Record<string, unknown>) {
    this.proc.stdin.write(`${JSON.stringify(cmd)}\n`);
    this.proc.stdin.flush();
  }

  sendRawLine(line: string) {
    this.proc.stdin.write(`${line}\n`);
    this.proc.stdin.flush();
  }

  waitFor(
    pred: (ev: Record<string, unknown>) => boolean,
    label: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    for (let i = 0; i < this.lines.length; i++) {
      if (pred(this.lines[i])) {
        const [hit] = this.lines.splice(i, 1);
        return Promise.resolve(hit);
      }
    }
    if (this.closed) {
      return Promise.reject(new Error(`RPC already closed while waiting for ${label}; stderr=${this.stderrBuf}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}; stderr=${this.stderrBuf}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  async waitForResponse(id: string, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    return this.waitFor((ev) => ev.type === "response" && ev.id === id, `response id=${id}`, timeoutMs);
  }

  hasBufferedEvent(type: string): boolean {
    return this.lines.some(event => event.type === type);
  }

  async close(): Promise<number> {
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      const code = await childExitWithin(this.proc, 5_000);
      if (code !== undefined) return code;
      return await reapChild(this.proc);
    } finally {
      await this.proc.exited;
      await Promise.race([this.readerPromise, Bun.sleep(200)]);
    }
  }

  get stderr() {
    return this.stderrBuf;
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main() {
  const { bin, verbose } = parseArgs(process.argv.slice(2));
  const mock = createMockAiServer();
  const results: ScenarioResult[] = [];

  const runScenario = async (
    name: string,
    fn: (env: IsolatedEnv) => Promise<string>,
    envOpts: { modelsRaw?: string; settingsRaw?: string } = {},
  ) => {
    const t0 = performance.now();
    const env = createIsolatedEnv(mock.origin, envOpts);
    mock.reset();
    try {
      const detail = await fn(env);
      const ms = Math.round(performance.now() - t0);
      results.push({ name, passed: true, ms, detail });
      if (verbose) console.log(`[PASS] ${name} (${ms}ms): ${detail}`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ name, passed: false, ms, detail: msg });
      console.error(`[FAIL] ${name} (${ms}ms): ${msg}`);
    } finally {
      env.cleanup();
    }
  };

  const abortRpcScenario = async (
    env: IsolatedEnv,
    provider: string,
    model: string,
    slowTurn: MockTurn,
  ) => {
    mock.setTurns([slowTurn]);
    const rpc = new RpcClient(
      bin,
      [...BASE_FLAGS, "--provider", provider, "--model", model, "--mode", "rpc", "--session-dir", env.sessionsDir, "--tools", "none"],
      env,
    );
    try {
      rpc.send({ id: "p1", type: "prompt", message: "Stream slowly" });
      const p1 = await rpc.waitForResponse("p1");
      assert(p1.success === true, `prompt failed: ${JSON.stringify(p1)}`);
      const firstChunk = await rpc.waitFor(
        (ev) => ev.type === "message_update" && JSON.stringify(ev).includes("slow-0"),
        "first slow chunk",
        15_000,
      );
      assert(firstChunk.type === "message_update", `unexpected event: ${JSON.stringify(firstChunk)}`);
      const t0 = performance.now();
      rpc.send({ id: "a1", type: "abort" });
      const a1 = await rpc.waitForResponse("a1");
      assert(a1.success === true, `abort failed: ${JSON.stringify(a1)}`);
      const abortedEnd = await rpc.waitFor(
        (ev) => ev.type === "agent_end" && ev.aborted === true,
        "agent_end(aborted=true)",
        10_000,
      );
      const elapsed = Math.round(performance.now() - t0);
      assert(abortedEnd.aborted === true, `expected aborted agent_end: ${JSON.stringify(abortedEnd)}`);
      assert(elapsed < 4_000, `abort took too long (${elapsed}ms)`);
      assert(
        !JSON.stringify(abortedEnd).includes("slow-49"),
        `aborted turn still contains last slow chunk: ${JSON.stringify(abortedEnd).slice(0, 300)}`,
      );
      await waitUntil(() => mock.abortedCount > 0, 2_000, "mock SSE abort");
      const code = await rpc.close();
      assert(code === 0, `rpc exited ${code}: stderr=${rpc.stderr}`);
      return `aborted in ${elapsed}ms, serverAborted=${mock.abortedCount}, clean exit`;
    } finally {
      await rpc.close().catch(() => {});
    }
  };

  const abortThenFollowUpRpcScenario = async (
    env: IsolatedEnv,
    provider: string,
    model: string,
    slowTurn: MockTurn,
  ) => {
    mock.setTurns([slowTurn, { text: "FOLLOWUP_CLEAN_OK" }]);
    const rpc = new RpcClient(
      bin,
      [...BASE_FLAGS, "--provider", provider, "--model", model, "--mode", "rpc", "--session-dir", env.sessionsDir, "--tools", "none"],
      env,
    );
    try {
      rpc.send({ id: "p1", type: "prompt", message: "Stream slowly" });
      const p1 = await rpc.waitForResponse("p1");
      assert(p1.success === true, `prompt failed: ${JSON.stringify(p1)}`);
      await rpc.waitFor(
        (ev) => ev.type === "message_update" && JSON.stringify(ev).includes("slow-0"),
        "first slow chunk",
        15_000,
      );
      const t0 = performance.now();
      rpc.send({ id: "a1", type: "abort" });
      const a1 = await rpc.waitForResponse("a1");
      assert(a1.success === true, `abort failed: ${JSON.stringify(a1)}`);
      const abortedEnd = await rpc.waitFor(
        (ev) => ev.type === "agent_end" && ev.aborted === true,
        "agent_end(aborted=true)",
        10_000,
      );
      const elapsed = Math.round(performance.now() - t0);
      assert(abortedEnd.aborted === true, `expected aborted agent_end: ${JSON.stringify(abortedEnd)}`);
      assert(elapsed < 4_000, `abort took too long (${elapsed}ms)`);
      await waitUntil(() => mock.abortedCount > 0, 2_000, "mock SSE abort");

      rpc.send({ id: "p2", type: "prompt", message: "Continue cleanly" });
      const p2 = await rpc.waitForResponse("p2");
      assert(p2.success === true, `follow-up prompt failed: ${JSON.stringify(p2)}`);
      const followMsg = await rpc.waitFor(
        (ev) =>
          ev.type === "message_end" &&
          (ev.message as Record<string, unknown> | undefined)?.role === "assistant" &&
          JSON.stringify(ev).includes("FOLLOWUP_CLEAN_OK"),
        "follow-up assistant message",
        15_000,
      );
      assert(
        messageStopReason(followMsg.message as Record<string, unknown>) === "stop",
        `follow-up not clean stop: ${JSON.stringify(followMsg)}`,
      );
      await rpc.waitFor(
        (ev) => ev.type === "agent_end" && ev.aborted === false,
        "follow-up agent_end(aborted=false)",
        10_000,
      );
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const req2 = mock.requests[1];
      let parsed2: Record<string, unknown> = {};
      try {
        parsed2 = JSON.parse(req2.rawBody) as Record<string, unknown>;
      } catch (err) {
        assert(false, `follow-up request body invalid JSON: ${String(err)}`);
      }
      if (provider === "s5-google") {
        assert(req2.path.includes(`/models/${model}:streamGenerateContent`), `follow-up request path=${req2.path}`);
      } else {
        assert(parsed2.model !== undefined, `follow-up request missing model: ${req2.rawBody.slice(0, 200)}`);
      }
      assert(req2.rawBody.includes("Continue cleanly"), `follow-up request missing user prompt: ${req2.rawBody.slice(0, 600)}`);
      assert(!req2.rawBody.includes("slow-49"), "follow-up request leaked last aborted chunk");
      await waitUntil(() => mock.inFlightCount === 0, 2_000, "aborted stream cleanup");
      assert(mock.inFlightCount === 0, `in-flight requests leaked: ${mock.inFlightCount}`);
      const code = await rpc.close();
      assert(code === 0, `rpc exited ${code}: stderr=${rpc.stderr}`);
      return `aborted in ${elapsed}ms then clean follow-up (2 requests, serverAborted=${mock.abortedCount})`;
    } finally {
      await rpc.close().catch(() => {});
    }
  };

  const rpcTruncatedThenFollowUpScenario = async (
    env: IsolatedEnv,
    provider: string,
    model: string,
    errorNeedle: string,
  ) => {
    mock.setTurns([
      {
        slowChunks: 1,
        slowDelayMs: 1,
        slowTextPrefix: "slow",
      },
      { text: "RECOVERED_AFTER_TRUNCATION" },
    ]);
    // Replace first turn with a truncated raw SSE stream for the selected protocol.
    if (provider === "s5-responses") {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ type: "response.created", response: { id: "resp_trunc", status: "in_progress", model } }),
            sseFrame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial-before-eof" }),
          ],
        },
        { text: "RECOVERED_AFTER_TRUNCATION" },
      ]);
    } else if (provider === "s5-google") {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ candidates: [{ content: { role: "model", parts: [{ text: "partial-before-eof" }] } }] }),
          ],
        },
        { text: "RECOVERED_AFTER_TRUNCATION" },
      ]);
    } else {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ id: "chatcmpl-trunc", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "partial-before-eof" }, finish_reason: null }] }),
            "data: [DONE]\n\n",
          ],
        },
        { text: "RECOVERED_AFTER_TRUNCATION" },
      ]);
    }
    const rpc = new RpcClient(
      bin,
      [...BASE_FLAGS, "--provider", provider, "--model", model, "--mode", "rpc", "--session-dir", env.sessionsDir, "--tools", "none"],
      env,
    );
    try {
      rpc.send({ id: "p1", type: "prompt", message: "Truncated stream prompt" });
      const p1 = await rpc.waitForResponse("p1");
      assert(p1.success === true, `first prompt failed: ${JSON.stringify(p1)}`);
      const errEvt = await rpc.waitFor(
        (ev) => {
          const serialized = JSON.stringify(ev);
          return (ev.type === "message_end" || ev.type === "agent_end") && serialized.includes(errorNeedle);
        },
        `truncated error containing ${errorNeedle}`,
        15_000,
      );
      assert(mock.requests.length === 1, `truncated turn should issue 1 request, got ${mock.requests.length}`);
      rpc.send({ id: "p2", type: "prompt", message: "Continue after truncation" });
      const p2 = await rpc.waitForResponse("p2");
      assert(p2.success === true, `recovery prompt failed: ${JSON.stringify(p2)}`);
      const okMsg = await rpc.waitFor(
        (ev) =>
          ev.type === "message_end" &&
          (ev.message as Record<string, unknown> | undefined)?.role === "assistant" &&
          JSON.stringify(ev).includes("RECOVERED_AFTER_TRUNCATION"),
        "recovered assistant message",
        15_000,
      );
      assert(messageStopReason(okMsg.message as Record<string, unknown>) === "stop", `recovery not clean stop: ${JSON.stringify(okMsg)}`);
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const code = await rpc.close();
      assert(code === 0, `rpc exited ${code}: stderr=${rpc.stderr}`);
      return `error surfaced (${errorNeedle}), follow-up recovered cleanly`;
    } finally {
      await rpc.close().catch(() => {});
    }
  };

  const retrySettings = (maxRetries: number, maxRetryDelayMs: number) =>
    `${JSON.stringify(
      {
        retry: {
          enabled: false,
          maxRetries: 0,
          provider: { maxRetries, maxRetryDelayMs },
        },
        cacheWarming: "off",
        autoCompact: false,
      },
      null,
      2,
    )}\n`;

  const startPty = (argv: string[], ptyEnv: Record<string, string>, cwd: string) => {
    let raw = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn(argv, {
      cwd,
      env: ptyEnv,
      terminal: {
        cols: 120,
        rows: 40,
        data(_terminal, data) {
          raw += decoder.decode(data, { stream: true });
        },
      },
    });
    const terminal = proc.terminal!;
    return {
      proc,
      terminal,
      raw: () => raw,
      close: () => {
        try {
          terminal.close();
        } catch {
          // already closed
        }
      },
    };
  };
  const disposePty = async (pty: ReturnType<typeof startPty>) => {
    try {
      await reapChild(pty.proc);
    } finally {
      pty.close();
    }
  };
  const waitPtyText = async (pty: { raw: () => string }, needle: string, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pty.raw().includes(needle)) return;
      await Bun.sleep(20);
    }
    throw new Error(`Timed out waiting for PTY text ${JSON.stringify(needle)}; tail=${pty.raw().slice(-1200)}`);
  };
  const waitPtyExit = async (pty: ReturnType<typeof startPty>, timeoutMs = 12000) => {
    const res = await childExitWithin(pty.proc, timeoutMs);
    if (res === undefined) {
      await disposePty(pty);
      throw new Error(`Timed out waiting for PTY exit; tail=${pty.raw().slice(-1200)}`);
    }
    await Bun.sleep(50);
    pty.close();
    return res;
  };
  const authLoginCallback = async (
    env: IsolatedEnv,
    provider: string,
    extraArgs: string[] = [],
    extraEnv: Record<string, string> = {},
  ) => {
    const pty = startPty(
      [bin, "auth", "login", provider, ...extraArgs],
      {
        ...env.env,
        PI_OAUTH_TOKEN_URL: `${mock.origin}/oauth/token`,
        PI_OAUTH_AUTHORIZE_URL: `${mock.origin}/oauth/authorize`,
        ...extraEnv,
      },
      env.cwd,
    );
    try {
      await waitPtyText(pty, "Open this URL to sign in:", 8000);
      const raw = pty.raw();
      const match = raw.match(/Open this URL to sign in:\s*\n?\s*(https?:\/\/\S+)/);
      assert(match, `missing login URL in PTY output: ${raw.slice(-1200)}`);
      const authUrl = new URL(match![1]);
      const state = authUrl.searchParams.get("state") ?? "";
      const redirectRaw =
        authUrl.searchParams.get("redirect_uri") ?? authUrl.searchParams.get("callback_url") ?? "";
      assert(redirectRaw, `missing redirect_uri/callback_url in login URL: ${authUrl.toString()}`);
      return { pty, authUrl, redirectUrl: new URL(redirectRaw), state };
    } catch (err) {
      await disposePty(pty);
      throw err;
    }
  };
  const chatGptClientId = "oaiapp_issued";
  const oauthCallbackUrl = (redirectUrl: URL, code: string, state: string, clientId?: string): string => {
    const url = new URL(redirectUrl.toString());
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);
    if (clientId) url.searchParams.set("client_id", clientId);
    return url.toString();
  };

  const runSurrogateToolLoop = async (
    env: IsolatedEnv,
    provider: string,
    model: string,
    kind: "completions" | "responses" | "google" | "mistral",
  ) => {
    const filePath = join(env.cwd, "surrogate.txt");
    writeFileSync(
      filePath,
      "tool lone:\\uD83D low:\\uDE48 pair:\\uD83D\\uDE48 emoji:🙈 cjk:日本語\n",
      "utf8",
    );
    mock.setTurns([
      {
        toolCalls: [{ id: "call_sur_tool", name: "read", arguments: { path: "surrogate.txt" } }],
      },
      { text: "SURROGATE_TOOL_DONE" },
    ]);
    const res = await runMito(
      bin,
      modelArgs(provider, model, ["--mode", "json", "--tools", "read", "Read surrogate file"]),
      env,
    );
    assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
    const events = parseJsonLines(res.stdout);
    const { ends } = toolExecutions(events);
    assert(ends.get("call_sur_tool")?.isError === false, `tool failed: ${JSON.stringify(ends.get("call_sur_tool"))}`);
    assert(ends.get("call_sur_tool")!.text.includes("🙈"), "tool result lost emoji");
    assert(messageText(lastAssistant(events)).includes("SURROGATE_TOOL_DONE"), "final text missing");
    assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
    const req2 = mock.requests[1];
    const raw = req2.rawBody;
    const expected = "tool lone: low: pair:\\uD83D\\uDE48 emoji:🙈 cjk:日本語\n";
    assert(!raw.includes("lone:\\uD83D"), `lone high surrogate leaked in outbound ${kind} body`);
    assert(!raw.includes("low:\\uDE48"), `lone low surrogate leaked in outbound ${kind} body`);
    assert((raw.match(/\\uD83D/gi) ?? []).length === 1, `${kind}: expected one valid high surrogate escape in raw body`);
    assert((raw.match(/\\uDE48/gi) ?? []).length === 1, `${kind}: expected one valid low surrogate escape in raw body`);
    assert(raw.includes("🙈") && raw.includes("日本語"), `${kind}: emoji/CJK missing in raw body`);
    const body = req2.body as Record<string, any>;
    if (kind === "completions" || kind === "mistral") {
      const msgs = body.messages as Array<Record<string, any>>;
      const toolMsg = msgs.find((m) => m.role === "tool");
      assert(toolMsg !== undefined, "tool message missing in replay");
      assert(String(toolMsg!.content) === expected, `${kind} tool result mismatch: ${JSON.stringify(toolMsg!.content)}`);
    } else if (kind === "responses") {
      const input = body.input as Array<Record<string, any>>;
      const out = input.find((it) => it.type === "function_call_output");
      assert(out !== undefined, "function_call_output missing in replay");
      assert(out!.output === expected, `responses tool output mismatch: ${JSON.stringify(out!.output)}`);
    } else {
      const contents = body.contents as Array<Record<string, any>>;
      const respPart = contents.flatMap((c) => (c.parts ?? []) as Array<Record<string, any>>).find((p) => p.functionResponse !== undefined);
      assert(respPart !== undefined, "functionResponse missing in replay");
      const out = respPart!.functionResponse.response.output;
      assert(out === expected, `google tool output mismatch: ${JSON.stringify(out)}`);
    }
    return `${kind} outbound tool result sanitized; valid pair/emoji/CJK preserved`;
  };

  try {
    // ======================================================================
    // Model registry / models.json / --list-models / --models
    // ======================================================================

    await runScenario("01. --list-models lists custom providers, models, and overrides", async (env) => {
      const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "s5-oai"], env);
      assert(res.code === 0, `--list-models exited ${res.code}: ${res.stderr}`);
      assert(res.stdout.startsWith("provider\tmodel\tcontext\tmax-out\tthinking\timages"), `missing header: ${res.stdout.slice(0, 120)}`);
      assert(res.stdout.includes("s5-oai\tmock-model\t128000\t4096\tno\tyes"), `missing mock-model row: ${res.stdout}`);
      assert(res.stdout.includes("s5-oai\treasoning-model\t128000\t8192\tyes\tno"), `missing reasoning-model row: ${res.stdout}`);
      const s5All = await runMito(bin, [...BASE_FLAGS, "--list-models", "s5-"], env);
      assert(s5All.code === 0, `--list-models s5- exited ${s5All.code}: ${s5All.stderr}`);
      for (const provider of ["s5-responses", "s5-google", "s5-envkey", "s5-cmdkey", "s5-hdrenv"]) {
        assert(s5All.stdout.includes(provider), `missing provider ${provider} in list-models: ${s5All.stdout}`);
      }
      assert(s5All.stdout.includes("s5-google\tgemini-3.5-flash\t1048576\t8192\tyes\tyes"), `missing gemini row`);
      return `listed s5-oai rows + ${providerCount(s5All.stdout)} total matched rows`;
    });

    await runScenario("02. --list-models search filters by overridden name and rejects old name", async (env) => {
      const after = await runMito(bin, [...BASE_FLAGS, "--list-models", "After Override"], env);
      assert(after.code === 0, `exited ${after.code}: ${after.stderr}`);
      assert(after.stdout.includes("s5-oai\toverride-me\t200000\t2048\tno\tno"), `override row mismatch: ${after.stdout}`);
      const before = await runMito(bin, [...BASE_FLAGS, "--list-models", "Before Override"], env);
      assert(before.code === 0, `exited ${before.code}: ${before.stderr}`);
      assert(before.stdout.includes('No models matching "before override".'), `old name still matched: ${before.stdout}`);
      const builtin = await runMito(bin, [...BASE_FLAGS, "--list-models", "S5 GPT 5.4 Override"], env);
      assert(builtin.code === 0, `builtin override list exited ${builtin.code}: ${builtin.stderr}`);
      assert(builtin.stdout.includes("openai\tgpt-5.4\t512000\t64000\tyes"), `built-in override row missing: ${builtin.stdout}`);
      return "name override search, old-name miss, built-in model override visible";
    });

    await runScenario(
      "03. malformed models.json surfaces warning diagnostic on --list-models",
      async (env) => {
        const res = await runMito(bin, [...BASE_FLAGS, "--list-models"], env);
        assert(res.code === 0, `exited ${res.code}: ${res.stderr}`);
        assert(res.stderr.includes("Warning: models.json error:"), `missing warning: stderr=${res.stderr}`);
        assert(res.stderr.includes("Malformed models.json") || res.stderr.includes("Failed to read"), `unexpected warning: ${res.stderr}`);
        return `warning=${JSON.stringify(res.stderr.trim().split("\n")[0])}`;
      },
      { modelsRaw: '{ "providers": { "broken": ' },
    );

    await runScenario("04. --models scope selects default provider/model", async (env) => {
      mock.setTurns([{ text: "SCOPED_SELECTION_OK" }]);
      const res = await runMito(
        bin,
        [...BASE_FLAGS, "--models", "s5-oai/override-me", "--mode", "json", "Scope prompt"],
        env,
      );
      assert(res.code === 0, `exited ${res.code}: stderr=${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      const req = mock.requests[0];
      assert(req.protocol === "completions", `wrong protocol: ${req.protocol}`);
      assert(req.body.model === "override-me", `wrong scoped model: ${JSON.stringify(req.body.model)}`);
      assert(req.headers["x-model-override"] === "override-hdr", `missing override header: ${JSON.stringify(req.headers)}`);
      assert(extractFinalText(res.stdout, "json").includes("SCOPED_SELECTION_OK"), "missing assistant output");
      return `scoped model=${req.body.model} header=x-model-override`;
    });

    await runScenario("05. --model provider/id:thinking suffix sets reasoning_effort", async (env) => {
      mock.setTurns([{ text: "SUFFIX_OK" }]);
      const res = await runMito(
        bin,
        [...BASE_FLAGS, "--model", "s5-oai/reasoning-model:high", "--print", "think"],
        env,
      );
      assert(res.code === 0, `exited ${res.code}: stderr=${res.stderr}`);
      const req = mock.requests[0];
      assert(req.body.reasoning_effort === "high", `expected reasoning_effort=high, got ${JSON.stringify(req.body.reasoning_effort)}`);
      return `model=${req.body.model} reasoning_effort=${req.body.reasoning_effort}`;
    });

    // ======================================================================
    // OpenAI Completions
    // ======================================================================

    await runScenario("06. Completions --print streams text deltas over loopback", async (env) => {
      mock.setTurns([{ text: "Hello from completions SSE!" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--print", "Say hello"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("Hello from completions SSE!"), `stdout=${JSON.stringify(res.stdout)}`);
      assert(mock.requests.length === 1, `requests=${mock.requests.length}`);
      const req = mock.requests[0];
      assert(req.protocol === "completions", `protocol=${req.protocol}`);
      assert(req.path === "/v1/chat/completions", `path=${req.path}`);
      assert(req.body.stream === true, "stream != true");
      assert(Array.isArray(req.body.messages), "messages missing");
      assert(req.headers.authorization === "Bearer sk-literal-key", `auth=${req.headers.authorization}`);
      assert(headerValue(req, "X-Provider-Header") === "provider-hdr", `provider header missing: ${JSON.stringify(req.headers)}`);
      assert(headerValue(req, "X-Model-Header") === "model-hdr", `model header missing`);
      assert(headerValue(req, "X-Override-Me") === "model-value", `model header did not override provider header: ${JSON.stringify(req.headers)}`);
      return `1 request, auth+provider/model headers, stdout=${JSON.stringify(res.stdout.trim())}`;
    });

    await runScenario("07. Completions --mode json reasoning_content + text deltas + cached usage", async (env) => {
      mock.setTurns([
        {
          reasoning: ["Think ", "step!"],
          reasoningField: "reasoning_content",
          text: ["JSON ", "mode ", "reply"],
          usage: { input: 30, cacheRead: 5, output: 11, total: 46, reasoning: 4 },
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "reasoning-model", ["--mode", "json", "Explain"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(events.some((e) => e.type === "session"), "missing session event");
      assert(events.some((e) => e.type === "message_update"), "missing message_update");
      assert(!res.stdout.includes('"partial":'), "message_update leaked forbidden partial field");
      assert(thinkingDeltas(events) === "Think step!", `thinking deltas=${JSON.stringify(thinkingDeltas(events))}`);
      assert(textDeltas(events) === "JSON mode reply", `text deltas=${JSON.stringify(textDeltas(events))}`);
      const msg = lastAssistant(events);
      assert(messageText(msg) === "JSON mode reply", `message text=${messageText(msg)}`);
      assert(messageStopReason(msg) === "stop", `stopReason=${messageStopReason(msg)}`);
      const usage = messageUsage(msg);
      assert(usage.input === 30 && usage.cacheRead === 5 && usage.output === 11 && usage.totalTokens === 46, `usage=${JSON.stringify(usage)}`);
      return `events=${events.length}, thinking+text deltas, usage=${JSON.stringify(usage)}`;
    });

    await runScenario("08. Completions fallback reasoning field + finish_reason length", async (env) => {
      mock.setTurns([
        {
          reasoning: ["reason text"],
          reasoningField: "reasoning",
          text: ["partial answer"],
          finishReason: "length",
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "reasoning-model", ["--mode", "json", "Trim"]),
        env,
      );
      assert(res.code === 0 || res.code === 1, `unexpected exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(thinkingDeltas(events) === "reason text", `thinking=${thinkingDeltas(events)}`);
      const msg = lastAssistant(events);
      assert(messageText(msg) === "partial answer", `text=${messageText(msg)}`);
      assert(messageStopReason(msg) === "length", `stopReason=${messageStopReason(msg)}`);
      assert(res.stderr.includes("Response was truncated") || res.code === 0, `missing truncation notice: ${res.stderr}`);
      return `reasoning fallback + stopReason=${messageStopReason(msg)} (exit=${res.code})`;
    });

    await runScenario("09. Completions multi-chunk tool args + live read tool loop", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            { id: "call_read_1", name: "read", arguments: { path: "a.txt" } },
          ],
        },
        { text: "READ_DONE: ALPHA_FILE_CONTENT" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--mode", "json", "--tools", "read", "Read a.txt"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const tcEnd = toolCallEndEvents(events);
      assert(tcEnd.length === 1, `expected 1 toolcall_end, got ${tcEnd.length}`);
      const tc = tcEnd[0].toolCall as Record<string, unknown>;
      assert(tc.id === "call_read_1" && tc.name === "read", `toolCall=${JSON.stringify(tc)}`);
      assert(JSON.stringify(tc.arguments) === '{"path":"a.txt"}', `toolCall args=${JSON.stringify(tc.arguments)}`);
      const { ends } = toolExecutions(events);
      const end = ends.get("call_read_1");
      assert(end !== undefined && !end.isError, `read failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("ALPHA_FILE_CONTENT"), `read result=${end.text}`);
      const req2 = mock.requests[1];
      const msgs = Array.isArray(req2.body.messages) ? (req2.body.messages as Array<Record<string, unknown>>) : [];
      assert(msgs.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls)), "turn 2 missing assistant tool_calls");
      assert(msgs.some((m) => m.role === "tool" && m.tool_call_id === "call_read_1" && String(m.content).includes("ALPHA_FILE_CONTENT")), `turn 2 tool result missing: ${JSON.stringify(msgs)}`);
      assert(messageText(lastAssistant(events)).includes("READ_DONE"), "missing final answer");
      return "tool args streamed in 2 chunks, read executed, tool result replayed in turn 2";
    });

    await runScenario("10. Completions parallel tool calls execute both reads", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            { id: "call_a", name: "read", arguments: { path: "a.txt" } },
            { id: "call_b", name: "read", arguments: { path: "b.txt" } },
          ],
        },
        { text: "PARALLEL_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--mode", "json", "--tools", "read", "Read both"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(toolCallEndEvents(events).length === 2, `toolcall_end count=${toolCallEndEvents(events).length}`);
      const { ends } = toolExecutions(events);
      assert(ends.size === 2, `tool execution count=${ends.size}`);
      assert(!ends.get("call_a")!.isError && ends.get("call_a")!.text.includes("ALPHA_FILE_CONTENT"), "call_a bad");
      assert(!ends.get("call_b")!.isError && ends.get("call_b")!.text.includes("BETA_FILE_CONTENT"), "call_b bad");
      const msgs2 = mock.requests[1].body.messages as Array<Record<string, unknown>>;
      assert(msgs2.filter((m) => m.role === "tool").length === 2, "expected 2 tool result messages in turn 2");
      assert(mock.requests[1].body.parallel_tool_calls === undefined, "default request should not force parallel_tool_calls");
      return "2 parallel reads executed and replayed";
    });

    await runScenario("11. Completions truncated tool JSON becomes {} and surfaces tool error (#12750)", async (env) => {
      const truncated = '{"path":"a.txt"';
      mock.setTurns([
        {
          toolCalls: [{ id: "call_trunc", name: "read", arguments: truncated, chunks: ['{"path":"a.txt"', ""] }],
        },
        { text: "RECOVERED_AFTER_MALFORMED_TOOL" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--mode", "json", "--tools", "read", "Try truncated"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { starts, ends } = toolExecutions(events);
      const start = starts.get("call_trunc");
      assert(start !== undefined, "missing tool_execution_start");
      assert(JSON.stringify(start.args) === "{}", `expected {} args, got ${JSON.stringify(start.args)}`);
      const end = ends.get("call_trunc");
      assert(end !== undefined, "missing tool_execution_end");
      assert(end.isError === true, `expected isError=true, got ${JSON.stringify(end)}`);
      assert(!end.text.includes("ALPHA_FILE_CONTENT"), `truncated JSON should not read file content: ${end.text}`);
      const tcEnd = toolCallEndEvents(events);
      assert(tcEnd.length === 1, `toolcall_end count=${tcEnd.length}`);
      const tc = tcEnd[0].toolCall as Record<string, unknown>;
      assert(JSON.stringify(tc.arguments) === "{}", `toolcall_end arguments=${JSON.stringify(tc.arguments)}`);
      const finalMsg = lastAssistant(events);
      assert(messageText(finalMsg).includes("RECOVERED_AFTER_MALFORMED_TOOL"), "turn did not recover after tool error");
      const req2 = mock.requests[1];
      const msgs2 = req2.body.messages as Array<Record<string, unknown>>;
      const toolMsg = msgs2.find((m) => m.role === "tool" && m.tool_call_id === "call_trunc");
      assert(toolMsg !== undefined, "turn 2 missing tool error result");
      assert(String(toolMsg!.content).length > 0, "tool error result empty");
      return `args={} and tool error surfaced: ${String(toolMsg!.content).slice(0, 80)}`;
    });

    await runScenario("12. Completions non-object tool JSON [1,2] becomes {} (#12750)", async (env) => {
      mock.setTurns([
        { toolCalls: [{ id: "call_arr", name: "read", arguments: "[1,2]" }] },
        { text: "ARRAY_RECOVERED" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--mode", "json", "--tools", "read", "Try array args"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { starts, ends } = toolExecutions(events);
      assert(JSON.stringify(starts.get("call_arr")!.args) === "{}", `args=${JSON.stringify(starts.get("call_arr")!.args)}`);
      assert(ends.get("call_arr")!.isError === true, `expected tool error: ${JSON.stringify(ends.get("call_arr"))}`);
      return "non-object JSON rejected as {}";
    });

    await runScenario("12b. Malformed ls tool JSON is rejected without executing ls", async (env) => {
      const malformed = '{"path":';
      mock.setTurns([
        {
          toolCalls: [{ id: "call_ls_bad", name: "ls", arguments: malformed, chunks: ['{"path":', ""] }],
        },
        { text: "LS_MALFORMED_RECOVERED" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--mode", "json", "--tools", "ls", "Try malformed ls"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { starts, ends } = toolExecutions(events);
      assert(JSON.stringify(starts.get("call_ls_bad")?.args) === "{}", `args=${JSON.stringify(starts.get("call_ls_bad")?.args)}`);
      const end = ends.get("call_ls_bad");
      assert(end !== undefined, "missing tool_execution_end for malformed ls");
      assert(end.isError === true, `expected ls rejection isError=true, got ${JSON.stringify(end)}`);
      assert(
        end.text.includes("Invalid tool arguments JSON") && end.text.includes("Received arguments:"),
        `missing malformed JSON diagnostic: ${end.text}`,
      );
      assert(
        !end.text.includes("a.txt") && !end.text.includes("b.txt") && !end.text.includes("secret.txt"),
        `ls executed despite malformed args: ${end.text}`,
      );
      assert(messageText(lastAssistant(events)).includes("LS_MALFORMED_RECOVERED"), "turn did not recover after malformed ls");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const msgs2 = mock.requests[1].body.messages as Array<Record<string, unknown>>;
      const toolMsg = msgs2.find((m) => m.role === "tool" && m.tool_call_id === "call_ls_bad");
      assert(toolMsg !== undefined, "turn 2 missing rejected ls tool result");
      assert(String(toolMsg!.content).includes("Invalid tool arguments JSON"), `turn 2 tool diagnostic missing: ${String(toolMsg!.content)}`);
      return "malformed ls rejected with parse diagnostic; ls never ran";
    });

    await runScenario("13. Completions HTTP 400 error body surfaces cleanly", async (env) => {
      mock.setTurns([
        {
          httpStatus: 400,
          httpBody: JSON.stringify({ error: { message: "invalid request apple-banana-400", code: "bad_request" } }),
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--mode", "json", "Trigger 400"]),
        env,
      );
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(combined.includes("400") || combined.includes("invalid request apple-banana-400"), `error text missing: code=${res.code} stdout=${res.stdout.slice(0, 300)} stderr=${res.stderr}`);
      assert(combined.includes("invalid request apple-banana-400"), `provider error body missing: ${combined.slice(0, 500)}`);
      return `code=${res.code}, surfaced provider 400 message`;
    });

    await runScenario("14. Completions HTTP 500 error body surfaces cleanly", async (env) => {
      mock.setTurns([
        { httpStatus: 500, httpBody: "upstream exploded 500-marker" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--print", "Trigger 500"]),
        env,
      );
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      assert(combined.includes("upstream exploded 500-marker"), `500 body missing: code=${res.code} stderr=${res.stderr} stdout=${res.stdout}`);
      return `code=${res.code}, surfaced 500 body`;
    });

    // Reasoning effort levels across the live CLI -> wire body
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh"]) {
      await runScenario(`15. reasoning_effort ${level} on Completions`, async (env) => {
        mock.setTurns([{ text: `EFFORT_${level}_OK` }]);
        const res = await runMito(
          bin,
          modelArgs("s5-oai", "reasoning-model", ["--thinking", level, "--print", "effort"]),
          env,
        );
        assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
        const body = mock.requests[0].body;
        if (level === "off") {
          assert(body.reasoning_effort === undefined, `expected no reasoning_effort for off, got ${JSON.stringify(body.reasoning_effort)}`);
        } else {
          assert(body.reasoning_effort === level, `expected reasoning_effort=${level}, got ${JSON.stringify(body.reasoning_effort)}`);
        }
        return `wire reasoning_effort=${JSON.stringify(body.reasoning_effort)}`;
      });
    }

    await runScenario("16. Completions --thinking max clamps to highest supported effort", async (env) => {
      mock.setTurns([{ text: "MAX_CLAMP_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "reasoning-model", ["--thinking", "max", "--print", "max effort"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const effort = mock.requests[0].body.reasoning_effort;
      assert(effort === "xhigh" || effort === "high", `unexpected clamped effort: ${JSON.stringify(effort)}`);
      return `max -> ${effort}`;
    });

    await runScenario("17. API key !cmd resolution sends Bearer from command stdout", async (env) => {
      mock.setTurns([{ text: "CMD_KEY_OK" }]);
      const res = await runMito(bin, modelArgs("s5-cmdkey", "cmd-model", ["--print", "key"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const auth = mock.requests[0].headers.authorization;
      assert(auth === "Bearer sk-from-command", `expected command key, got ${JSON.stringify(auth)}`);
      return `Authorization=${auth}`;
    });

    await runScenario("18. API key $ENV resolution sends Bearer from environment", async (env) => {
      mock.setTurns([{ text: "ENV_KEY_OK" }]);
      const res = await runMito(bin, modelArgs("s5-envkey", "env-model", ["--print", "key"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const auth = mock.requests[0].headers.authorization;
      assert(auth === "Bearer sk-from-env", `expected env key, got ${JSON.stringify(auth)}`);
      return `Authorization=${auth}`;
    });

    await runScenario("19. CLI --api-key overrides models.json apiKey", async (env) => {
      mock.setTurns([{ text: "CLI_KEY_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--api-key", "sk-cli-override", "--print", "key"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const auth = mock.requests[0].headers.authorization;
      assert(auth === "Bearer sk-cli-override", `expected CLI key, got ${JSON.stringify(auth)}`);
      return `Authorization=${auth}`;
    });

    await runScenario("20. models.json provider ${ENV}-interpolated custom header", async (env) => {
      mock.setTurns([{ text: "HEADER_ENV_OK" }]);
      const res = await runMito(bin, modelArgs("s5-hdrenv", "hdrenv-model", ["--print", "header"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const hv = headerValue(mock.requests[0], "X-Env-Header");
      assert(hv === "header-from-env", `expected resolved env header, got ${JSON.stringify(hv)}`);
      return `X-Env-Header=${hv}`;
    });

    await runScenario("20b. models.json provider !cmd custom header resolves from shell stdout", async (env) => {
      mock.setTurns([{ text: "HEADER_CMD_OK" }]);
      const res = await runMito(bin, modelArgs("s5-cmdhdr", "cmd-hdr-model", ["--print", "header"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const hv = headerValue(mock.requests[0], "X-Cmd-Header");
      assert(hv === "cmd-header-from-shell", `expected resolved cmd header, got ${JSON.stringify(hv)}`);
      return `X-Cmd-Header=${hv}`;
    });

    await runScenario("20c. authHeader !cmd API key executes exactly once", async (env) => {
      mock.setTurns([{ text: "AUTH_CMD_ONCE_OK" }]);
      const res = await runMito(bin, modelArgs("s5-authcmd", "auth-model", ["--print", "auth once"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const auth = headerValue(mock.requests[0], "Authorization");
      assert(auth === "Bearer sk-authcmd-once", `expected authHeader Bearer key, got ${JSON.stringify(auth)}`);
      const countPath = join(env.agentDir, "authcmd-count");
      assert(existsSync(countPath), "authHeader !cmd counter file missing (command never ran)");
      const ticks = readFileSync(countPath, "utf8").trim().split(/\r?\n/).filter((l) => l.length > 0);
      assert(ticks.length === 1, `authHeader !cmd ran ${ticks.length} times (expected exactly once)`);
      return `Authorization=${auth}, !cmd executions=${ticks.length}`;
    });

    await runScenario("21. compat flags shape Completions request (developer role/store/usage/cache/tool_stream)", async (env) => {
      mock.setTurns([{ text: "COMPAT_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "compat-model", [
          "--thinking", "high",
          "--tools", "read",
          ...sysTextArg("You are compat system."),
          "--print", "compat",
        ]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const req = mock.requests[0];
      const body = req.body;
      const msgs = body.messages as Array<Record<string, unknown>>;
      assert(msgs[0]?.role === "system", `expected system role, got ${JSON.stringify(msgs[0])}`);
      assert(body.store === undefined, `supportsStore=false should omit store: ${JSON.stringify(body.store)}`);
      assert(body.stream_options === undefined, `supportsUsageInStreaming=false should omit stream_options`);
      assert(body.prompt_cache_key === undefined, `promptCacheKeyMode=disabled should omit prompt_cache_key`);
      assert(body.tool_stream === true, `zaiToolStream should emit tool_stream=\"true\": ${JSON.stringify(body.tool_stream)}`);
      assert(body.reasoning_effort === "high", `compat model reasoning_effort missing: ${JSON.stringify(body.reasoning_effort)}`);
      assert(Array.isArray(body.tools) && body.tools.length >= 1, "tools missing");
      return "system role, no store/stream_options/prompt_cache_key, tool_stream=true, reasoning_effort=high";
    });

    await runScenario("21b. Completions tool schema serialization + default tool_choice omitted", async (env) => {
      mock.setTurns([{ text: "TOOLS_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--tools", "read,write", "--print", "list tools"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const body = mock.requests[0].body;
      assert(Array.isArray(body.tools) && body.tools.length === 2, `tools=${JSON.stringify(body.tools)}`);
      const tools = body.tools as Array<Record<string, unknown>>;
      const names = tools.map((t) => String((t.function as Record<string, unknown>)?.name ?? "")).sort();
      assert(names.join(",") === "read,write", `tool names=${names.join(",")}`);
      const readTool = tools.find((t) => (t.function as Record<string, unknown>)?.name === "read");
      const params = (readTool?.function as Record<string, unknown>)?.parameters;
      assert(params && typeof params === "object", `read parameters missing: ${JSON.stringify(readTool)}`);
      assert((params as Record<string, unknown>).required !== undefined, "read schema required missing");
      assert(body.tool_choice === undefined, `default request should omit tool_choice: ${JSON.stringify(body.tool_choice)}`);
      assert(body.parallel_tool_calls === undefined, `default request should omit parallel_tool_calls`);
      return "tools=[read,write] schema serialized; default tool_choice omitted";
    });

    await runScenario("22. built-in openai baseUrl+modelOverrides override live request", async (env) => {
      mock.setTurns([{ text: "BUILTIN_OVERRIDE_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("openai", "gpt-5.4", ["--thinking", "low", "--print", "builtin"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const req = mock.requests[0];
      assert(req.protocol === "responses", `built-in gpt-5.4 should use responses API, got ${req.protocol}`);
      assert(req.path === "/v1/responses", `override baseUrl not used: ${req.path}`);
      assert(req.body.model === "gpt-5.4", `model=${req.body.model}`);
      assert(JSON.stringify(req.body.reasoning) === '{"effort":"low"}', `reasoning=${JSON.stringify(req.body.reasoning)}`);
      assert(req.headers.authorization === "Bearer sk-openai-override", `auth=${req.headers.authorization}`);
      assert(headerValue(req, "X-OpenAI-Override") === "yes", "openai provider override header missing");
      assert(typeof req.body.prompt_cache_key === "string" && req.body.prompt_cache_key.length > 0, `prompt_cache_key missing: ${JSON.stringify(req.body.prompt_cache_key)}`);
      return `override baseUrl/auth/header honored; responses reasoning.effort=low; prompt_cache_key=${req.body.prompt_cache_key}`;
    });

    await runScenario("23. Unicode surrogate sanitization on live Completions wire (#13897)", async (env) => {
      const prompt = "lone:\\uD83D low:\\uDE48 pair:\\uD83D\\uDE48 emoji:🙈 cjk:こんにちは";
      mock.setTurns([{ text: "SANITIZED_OK" }]);
      const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", prompt]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const raw = mock.requests[0].rawBody;
      const expected = "lone: low: pair:\\uD83D\\uDE48 emoji:🙈 cjk:こんにちは";
      const msgs = mock.requests[0].body.messages as Array<Record<string, unknown>>;
      const userText = msgs
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      assert(!userText.includes("lone:\\uD83D"), `lone high surrogate leaked: ${userText}`);
      assert(!userText.includes("low:\\uDE48"), `lone low surrogate leaked: ${userText}`);
      assert(userText === expected, `sanitized text mismatch: ${JSON.stringify(userText)}`);
      assert(raw.includes("🙈") && raw.includes("こんにちは"), `valid emoji/CJK missing: ${raw.slice(0, 300)}`);
      assert((raw.match(/uD83D/gi) ?? []).length === 1, `expected only the valid pair uD83D in raw body`);
      assert((raw.match(/uDE48/gi) ?? []).length === 1, `expected only the valid pair uDE48 in raw body`);
      return "lone surrogates stripped; valid pair escape + emoji + CJK preserved";
    });

    // ======================================================================
    // OpenAI Responses
    // ======================================================================

    await runScenario("24. Responses --print streams text + reasoning over loopback", async (env) => {
      mock.setTurns([{ reasoning: ["resp think"], text: "Hello from Responses SSE!" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--print", "Say hello"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("Hello from Responses SSE!"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.protocol === "responses", `protocol=${req.protocol}`);
      assert(req.path === "/v1/responses", `path=${req.path}`);
      assert(req.body.stream === true, "stream != true");
      assert(Array.isArray(req.body.input), "input missing");
      assert(req.headers.authorization === "Bearer sk-responses-key", `auth=${req.headers.authorization}`);
      assert(typeof req.body.prompt_cache_key === "string", `prompt_cache_key missing: ${JSON.stringify(req.body)}`);
      assert(req.headers["session-id"] !== undefined, `session-id header missing: ${JSON.stringify(req.headers)}`);
      return `path=${req.path}, prompt_cache_key+session-id present, stdout=${JSON.stringify(res.stdout.trim())}`;
    });

    await runScenario("25. Responses --mode json reasoning + text events + usage details", async (env) => {
      mock.setTurns([
        {
          reasoning: ["Resp ", "reasoning"],
          text: ["Resp ", "answer"],
          usage: { input: 15, cacheRead: 2, cacheWrite: 3, output: 7, total: 27, reasoning: 2 },
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--mode", "json", "Explain"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(thinkingDeltas(events) === "Resp reasoning", `thinking=${thinkingDeltas(events)}`);
      assert(textDeltas(events) === "Resp answer", `text=${textDeltas(events)}`);
      const msg = lastAssistant(events);
      assert(messageText(msg) === "Resp answer", `text=${messageText(msg)}`);
      assert(messageStopReason(msg) === "stop", `stopReason=${messageStopReason(msg)}`);
      const usage = messageUsage(msg);
      assert(usage.input === 15 && usage.cacheRead === 2 && usage.cacheWrite === 3 && usage.output === 7 && usage.totalTokens === 27, `usage=${JSON.stringify(usage)}`);
      return `events=${events.length}, thinking+text, usage=${JSON.stringify(usage)}`;
    });

    await runScenario("26. Responses tool call loop replays encrypted reasoning + function_call/result", async (env) => {
      mock.setTurns([
        {
          reasoning: ["plan tool"],
          reasoningEncrypted: "enc_reasoning_replay_token",
          toolCalls: [{ id: "call_resp_read", name: "read", arguments: { path: "a.txt" } }],
        },
        { text: "RESP_TOOL_LOOP_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--mode", "json", "--tools", "read", "Read via responses"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const { starts, ends } = toolExecutions(events);
      assert(JSON.stringify(starts.get("call_resp_read")?.args) === '{"path":"a.txt"}', `args=${JSON.stringify(starts.get("call_resp_read")?.args)}`);
      assert(!ends.get("call_resp_read")!.isError && ends.get("call_resp_read")!.text.includes("ALPHA_FILE_CONTENT"), "read failed");
      const req2Raw = mock.requests[1].rawBody;
      assert(req2Raw.includes("enc_reasoning_replay_token"), `encrypted reasoning not replayed: ${req2Raw.slice(0, 600)}`);
      assert(req2Raw.includes('"type":"function_call"') && req2Raw.includes('"call_id":"call_resp_read"'), `function_call not replayed: ${req2Raw.slice(0, 800)}`);
      assert(req2Raw.includes('"type":"function_call_output"') && req2Raw.includes("ALPHA_FILE_CONTENT"), `function_call_output missing: ${req2Raw.slice(0, 900)}`);
      assert(messageText(lastAssistant(events)).includes("RESP_TOOL_LOOP_DONE"), "final text missing");
      return "2 requests; encrypted reasoning + function_call/output replayed";
    });

    await runScenario("27. Responses truncated tool JSON becomes {} and surfaces tool error (#12750)", async (env) => {
      const bad = '{"path":"a.txt"';
      mock.setTurns([
        { toolCalls: [{ id: "call_resp_bad", name: "read", arguments: bad, chunks: ['{"path":"a.txt"', ""] }] },
        { text: "RESP_MALFORMED_RECOVERED" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--mode", "json", "--tools", "read", "bad args"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { starts, ends } = toolExecutions(events);
      assert(JSON.stringify(starts.get("call_resp_bad")?.args) === "{}", `expected {} args: ${JSON.stringify(starts.get("call_resp_bad")?.args)}`);
      assert(ends.get("call_resp_bad")?.isError === true, `expected tool error: ${JSON.stringify(ends.get("call_resp_bad"))}`);
      assert(!ends.get("call_resp_bad")!.text.includes("ALPHA_FILE_CONTENT"), "malformed args read file content");
      const tcEnd = toolCallEndEvents(events);
      assert(JSON.stringify((tcEnd[0].toolCall as Record<string, unknown>).arguments) === "{}", `toolcall_end args=${JSON.stringify(tcEnd[0])}`);
      assert(messageText(lastAssistant(events)).includes("RESP_MALFORMED_RECOVERED"), "did not recover");
      return "malformed args -> {} and tool error surfaced";
    });

    await runScenario("28. Responses malformed args without output_item.done still finalizes to {} (#12750)", async (env) => {
      mock.setTurns([
        {
          omitOutputItemDone: true,
          toolCalls: [{ id: "call_resp_nodone", name: "read", arguments: '{"path":"a.txt"' }],
        },
        { text: "NODONE_RECOVERED" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--mode", "json", "--tools", "read", "no done"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { starts, ends } = toolExecutions(events);
      assert(JSON.stringify(starts.get("call_resp_nodone")?.args) === "{}", `args=${JSON.stringify(starts.get("call_resp_nodone")?.args)}`);
      assert(ends.get("call_resp_nodone")?.isError === true, `expected tool error: ${JSON.stringify(ends.get("call_resp_nodone"))}`);
      return "finalized without output_item.done";
    });

    await runScenario("29. Responses parsing tool call without explicit reasoning block", async (env) => {
      mock.setTurns([
        { toolCalls: [{ id: "call_resp_plain", name: "read", arguments: { path: "b.txt" } }] },
        { text: "RESP_PLAIN_TOOL_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--print", "--tools", "read", "Read b"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(mock.requests.length === 2, `requests=${mock.requests.length}`);
      assert(mock.requests[1].rawBody.includes("BETA_FILE_CONTENT"), "tool result not sent back");
      assert(res.stdout.includes("RESP_PLAIN_TOOL_DONE"), `stdout=${JSON.stringify(res.stdout)}`);
      return "plain text tool loop done";
    });

    await runScenario("30. Responses reasoning effort high/xhigh wire values", async (env) => {
      mock.setTurns([{ text: "RESP_EFFORT_HIGH" }, { text: "RESP_EFFORT_XHIGH" }]);
      const rHigh = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--thinking", "high", "--print", "high"]),
        env,
      );
      assert(rHigh.code === 0, `high exit ${rHigh.code}: ${rHigh.stderr}`);
      const bodyHigh = mock.requests[0].body;
      assert(JSON.stringify(bodyHigh.reasoning) === '{"effort":"high"}', `high reasoning=${JSON.stringify(bodyHigh.reasoning)}`);
      const rX = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--thinking", "xhigh", "--print", "xhigh"]),
        env,
      );
      assert(rX.code === 0, `xhigh exit ${rX.code}: ${rX.stderr}`);
      const bodyX = mock.requests[1].body;
      assert(JSON.stringify(bodyX.reasoning) === '{"effort":"xhigh"}', `xhigh reasoning=${JSON.stringify(bodyX.reasoning)}`);
      return "reasoning.effort high + xhigh verified";
    });

    await runScenario("31. Responses HTTP 401 error body surfaces cleanly", async (env) => {
      mock.setTurns([
        { httpStatus: 401, httpBody: JSON.stringify({ error: { message: "responses unauthorized 401-marker", code: "unauthorized" } }) },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--print", "auth error"]),
        env,
      );
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(combined.includes("responses unauthorized 401-marker"), `missing error message: code=${res.code} stderr=${res.stderr}`);
      return `code=${res.code}, surfaced 401 body`;
    });

    await runScenario("32. Responses Unicode surrogate sanitization on live wire (#13897)", async (env) => {
      const text = "resp lone:\\uD83D pair:\\uD83D\\uD83D\\uDE00 emoji:🙈 cjk:日本語";
      mock.setTurns([{ text: "RESP_SANITIZED" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--print", text]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const raw = mock.requests[0].rawBody;
      assert(raw.includes("lone: pair:"), `lone surrogate not cleanly stripped: ${raw.slice(0, 400)}`);
      assert(raw.includes("🙈") && raw.includes("日本語"), `emoji/CJK missing: ${raw.slice(0, 400)}`);
      assert((raw.match(/uD83D/g) ?? []).length === 1, `expected only the valid pair's high surrogate: ${raw.slice(0, 400)}`);
      assert((raw.match(/uDE00/g) ?? []).length >= 1, "valid surrogate pair escape missing");
      return "Responses wire sanitized lone surrogate; emoji/CJK preserved";
    });

    // ======================================================================
    // Google Generative AI
    // ======================================================================

    await runScenario("33. Google Gemini --print streams text + thinking + usage", async (env) => {
      mock.setTurns([
        {
          reasoning: ["gemini thought"],
          text: "Hello from Gemini SSE!",
          usage: { input: 15, cacheRead: 5, output: 7, total: 27, reasoning: 3 },
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--thinking", "high", "--print", "Say hello"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("Hello from Gemini SSE!"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.protocol === "google", `protocol=${req.protocol}`);
      assert(req.path === "/v1beta/models/gemini-2.5-flash:streamGenerateContent", `path=${req.path}`);
      assert(mock.requests[0].headers["x-goog-api-key"] === "sk-google-key", `goog key header=${JSON.stringify(mock.requests[0].headers)}`);
      const body = req.body;
      assert(Array.isArray(body.contents), "contents missing");
      assert(body.generationConfig?.thinkingConfig !== undefined, `thinkingConfig missing: ${JSON.stringify(body.generationConfig)}`);
      return `path=${req.path}, key header + thinkingConfig present`;
    });

    await runScenario("34. Google Gemini --mode json thinking/text deltas + usage", async (env) => {
      mock.setTurns([
        {
          reasoning: ["g think "],
          text: ["g text ", "answer"],
          googleUsage: {
            promptTokenCount: 20,
            candidatesTokenCount: 7,
            thoughtsTokenCount: 3,
            cachedContentTokenCount: 5,
            totalTokenCount: 25,
          },
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--mode", "json", "Explain"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(thinkingDeltas(events) === "g think ", `thinking=${thinkingDeltas(events)}`);
      assert(textDeltas(events) === "g text answer", `text=${textDeltas(events)}`);
      const msg = lastAssistant(events);
      assert(messageText(msg) === "g text answer", `text=${messageText(msg)}`);
      const usage = messageUsage(msg);
      assert(usage.input === 15 && usage.cacheRead === 5 && usage.output === 10 && usage.totalTokens === 25, `usage=${JSON.stringify(usage)}`);
      return `events=${events.length}, usage=${JSON.stringify(usage)} (output includes thoughts)`;
    });

    await runScenario("35. Google Gemini tool call + read loop replays functionResponse/thoughtSignature", async (env) => {
      mock.setTurns([
        {
          toolCalls: [{ id: "gcall_read_1", name: "read", arguments: { path: "a.txt" } }],
        },
        { text: "GOOGLE_TOOL_LOOP_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--mode", "json", "--tools", "read", "Read a"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const { starts, ends } = toolExecutions(events);
      assert(JSON.stringify(starts.get("gcall_read_1")?.args) === '{"path":"a.txt"}', `args=${JSON.stringify(starts.get("gcall_read_1")?.args)}`);
      assert(!ends.get("gcall_read_1")!.isError && ends.get("gcall_read_1")!.text.includes("ALPHA_FILE_CONTENT"), "read failed");
      const req2Raw = mock.requests[1].rawBody;
      assert(req2Raw.includes("functionResponse") && req2Raw.includes("ALPHA_FILE_CONTENT"), `functionResponse missing: ${req2Raw.slice(0, 900)}`);
      assert(req2Raw.includes("c2lnLWZj"), `thoughtSignature not replayed: ${req2Raw.slice(0, 900)}`);
      assert(messageText(lastAssistant(events)).includes("GOOGLE_TOOL_LOOP_DONE"), "final text missing");
      return "2 requests; functionResponse + thoughtSignature replayed";
    });

    await runScenario("36. Google Gemini non-object functionCall args become {} and surface tool error (#12750)", async (env) => {
      mock.setTurns([
        { toolCalls: [{ id: "gcall_bad", name: "read", arguments: "[1,2]" }] },
        { text: "GOOGLE_MALFORMED_RECOVERED" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--mode", "json", "--tools", "read", "bad google args"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { starts, ends } = toolExecutions(events);
      assert(JSON.stringify(starts.get("gcall_bad")?.args) === "{}", `expected {} args: ${JSON.stringify(starts.get("gcall_bad")?.args)}`);
      assert(ends.get("gcall_bad")?.isError === true, `expected tool error: ${JSON.stringify(ends.get("gcall_bad"))}`);
      assert(messageText(lastAssistant(events)).includes("GOOGLE_MALFORMED_RECOVERED"), "did not recover");
      return "Google malformed args -> {} + tool error";
    });

    await runScenario("37. Google Gemini thinking level mapping for Gemini 3.5 high", async (env) => {
      mock.setTurns([{ text: "G35_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-3.5-flash", ["--thinking", "high", "--print", "level"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const tc = mock.requests[0].body.generationConfig?.thinkingConfig;
      assert(tc?.thinkingLevel === "HIGH", `thinkingLevel=${JSON.stringify(tc)}`);
      assert(tc?.includeThoughts === true, `includeThoughts=${JSON.stringify(tc)}`);
      return `thinkingConfig=${JSON.stringify(tc)}`;
    });

    await runScenario("38. Google Gemini HTTP 400 error body surfaces cleanly", async (env) => {
      mock.setTurns([
        { httpStatus: 400, httpBody: JSON.stringify({ error: { message: "google bad request 400-marker", status: "INVALID_ARGUMENT" } }) },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--print", "bad request"]),
        env,
      );
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(combined.includes("google bad request 400-marker"), `missing error message: code=${res.code} stderr=${res.stderr}`);
      return `code=${res.code}, surfaced Google 400 body`;
    });

    await runScenario("39. Google Gemini Unicode surrogate sanitization on live wire (#13897)", async (env) => {
      const text = "google lone:\\uD83D pair:\\uD83D\\uDE48 emoji:こんにちは cjk:你好";
      mock.setTurns([{ text: "GOOGLE_SANITIZED" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--print", text]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const raw = mock.requests[0].rawBody;
      assert(raw.includes("lone: pair:"), `lone surrogate not stripped: ${raw.slice(0, 400)}`);
      assert(raw.includes("こんにちは") && raw.includes("你好"), `CJK missing: ${raw.slice(0, 400)}`);
      assert((raw.match(/uD83D/g) ?? []).length === 1, `expected only the valid pair's high surrogate: ${raw.slice(0, 400)}`);
      assert((raw.match(/uDE48/g) ?? []).length === 1, `expected valid low surrogate: ${raw.slice(0, 400)}`);
      return "Google wire sanitized lone surrogate; CJK preserved";
    });

    // ======================================================================
    // Mid-stream abort (RPC) across all three wire protocols
    // ======================================================================

    await runScenario("40. RPC mid-stream abort terminates Completions SSE", async (env) => {
      return abortRpcScenario(env, "s5-oai", "mock-model", {
        slowChunks: 50,
        slowDelayMs: 120,
        slowTextPrefix: "slow",
      });
    });

    await runScenario("41. RPC mid-stream abort terminates Responses SSE", async (env) => {
      return abortRpcScenario(env, "s5-responses", "resp-model", {
        slowChunks: 50,
        slowDelayMs: 120,
        slowTextPrefix: "slow",
      });
    });

    await runScenario("42. RPC mid-stream abort terminates Google Gemini SSE", async (env) => {
      return abortRpcScenario(env, "s5-google", "gemini-2.5-flash", {
        slowChunks: 50,
        slowDelayMs: 120,
        slowTextPrefix: "slow",
      });
    });

    // ======================================================================
    // Mistral Conversations wire contracts
    // ======================================================================

    await runScenario("43. Mistral wire: headers, x-affinity, prompt_cache_key, reasoning_effort, native thinking SSE", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ id: "mistral-1", choices: [{ index: 0, delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "M think " }] }] } }] }),
            sseFrame({ id: "mistral-1", choices: [{ index: 0, delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "done" }] }, { type: "text", text: "M answer" }] } }] }),
            sseFrame({
              id: "mistral-1",
              choices: [{ index: 0, finish_reason: "stop", delta: {} }],
              usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 3 } },
            }),
            "data: [DONE]\n\n",
          ],
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-mistral", "mistral-effort", ["--thinking", "high", "--mode", "json", "Mistral prompt"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(thinkingDeltas(events) === "M think done", `thinking=${JSON.stringify(thinkingDeltas(events))}`);
      assert(textDeltas(events) === "M answer", `text=${JSON.stringify(textDeltas(events))}`);
      const msg = lastAssistant(events);
      assert(messageText(msg) === "M answer", `message text=${messageText(msg)}`);
      assert(messageStopReason(msg) === "stop", `stopReason=${messageStopReason(msg)}`);
      const usage = messageUsage(msg);
      assert(usage.input === 17 && usage.cacheRead === 3 && usage.output === 5 && usage.totalTokens === 25, `usage=${JSON.stringify(usage)}`);

      const req = mock.requests[0];
      assert(req.protocol === "completions", `protocol=${req.protocol}`);
      assert(req.path === "/v1/chat/completions", `path=${req.path}`);
      assert(req.headers.authorization === "Bearer sk-mistral-key", `auth=${req.headers.authorization}`);
      assert(headerValue(req, "accept") === "text/event-stream", `accept=${headerValue(req, "accept")}`);
      assert(headerValue(req, "x-mistral-hdr") === "mistral-hdr", `custom header missing: ${JSON.stringify(req.headers)}`);
      assert(typeof headerValue(req, "user-agent") === "string" && String(headerValue(req, "user-agent")).length > 0, "user-agent missing");
      const affinity = headerValue(req, "x-affinity");
      assert(typeof affinity === "string" && affinity.length > 0, `x-affinity missing: ${JSON.stringify(req.headers)}`);
      const body = req.body as Record<string, any>;
      assert(body.stream === true, "stream != true");
      assert(body.model === "mistral-effort", `model=${body.model}`);
      assert(body.reasoning_effort === "high", `reasoning_effort=${JSON.stringify(body.reasoning_effort)}`);
      assert(body.prompt_mode === undefined, `prompt_mode should be absent: ${JSON.stringify(body.prompt_mode)}`);
      assert(body.prompt_cache_key === affinity, `prompt_cache_key=${body.prompt_cache_key} affinity=${affinity}`);
      const msgs = body.messages as Array<Record<string, any>>;
      assert(msgs[0].role === "system" && typeof msgs[0].content === "string" && msgs[0].content.length > 0, `system missing: ${JSON.stringify(msgs[0])}`);
      assert(msgs.some((m) => m.role === "user" && String(m.content).includes("Mistral prompt")), "user prompt missing");
      return `path=/v1/chat/completions, x-affinity=${affinity}, reasoning_effort=high, native thinking/text/usage ok`;
    });

    await runScenario("44. Mistral Magistral prompt_mode reasoning and thinking-off omission", async (env) => {
      mock.setTurns([{ text: "MAG_HIGH_OK" }, { text: "MAG_OFF_OK" }]);
      const rHigh = await runMito(bin, modelArgs("s5-mistral", "mistral-magistral", ["--thinking", "high", "--print", "hi"]), env);
      assert(rHigh.code === 0, `high exit ${rHigh.code}: ${rHigh.stderr}`);
      const bodyHigh = mock.requests[0].body as Record<string, any>;
      assert(bodyHigh.prompt_mode === "reasoning", `expected prompt_mode=reasoning: ${JSON.stringify(bodyHigh.prompt_mode)}`);
      assert(bodyHigh.reasoning_effort === undefined, `expected no reasoning_effort: ${JSON.stringify(bodyHigh.reasoning_effort)}`);
      const rOff = await runMito(bin, modelArgs("s5-mistral", "mistral-magistral", ["--thinking", "off", "--print", "hi"]), env);
      assert(rOff.code === 0, `off exit ${rOff.code}: ${rOff.stderr}`);
      const bodyOff = mock.requests[1].body as Record<string, any>;
      assert(bodyOff.prompt_mode === undefined && bodyOff.reasoning_effort === undefined, `thinking-off emitted controls: ${JSON.stringify(bodyOff)}`);
      return "Magistral high uses prompt_mode=reasoning; off omits reasoning controls";
    });

    await runScenario("45. Mistral tool loop replays 9-char tool id, prefix:false, thinking-off reasoning_effort none", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({
              id: "m-tool",
              choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_read_1", type: "function", function: { name: "read", arguments: '{"path":' } }] } }],
            }),
            sseFrame({
              id: "m-tool",
              choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
            }),
            "data: [DONE]\n\n",
          ],
        },
        { text: "MISTRAL_TOOL_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-mistral", "mistral-effort", ["--thinking", "off", "--mode", "json", "--tools", "read", "Read file"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.get("call_read_1")?.isError === false, `tool execution failed: ${JSON.stringify(ends.get("call_read_1"))}`);
      assert(ends.get("call_read_1")!.text.includes("ALPHA_FILE_CONTENT"), "read result wrong");
      assert(messageText(lastAssistant(events)).includes("MISTRAL_TOOL_DONE"), "final text missing");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const body2 = mock.requests[1].body as Record<string, any>;
      assert(body2.reasoning_effort === "none", `thinking-off reasoning_effort=${JSON.stringify(body2.reasoning_effort)}`);
      const msgs2 = body2.messages as Array<Record<string, any>>;
      const asst = msgs2.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
      assert(asst !== undefined && asst.prefix === false, `assistant missing prefix:false: ${JSON.stringify(asst)}`);
      const tc = asst!.tool_calls[0] as Record<string, any>;
      const normId = String(tc.id);
      assert(/^[A-Za-z0-9]{9}$/.test(normId), `tool call id not 9-char alphanumeric: ${normId}`);
      const toolMsg = msgs2.find((m) => m.role === "tool");
      assert(toolMsg !== undefined && toolMsg.tool_call_id === normId, `tool_call_id mismatch: ${JSON.stringify(toolMsg)}`);
      assert(String(toolMsg!.content).includes("ALPHA_FILE_CONTENT"), "tool content missing in replay");
      return `normalized tool id=${normId}, prefix:false, reasoning_effort=none`;
    });

    // ======================================================================
    // OpenRouter / xAI / Groq / Cerebras / Ollama / Azure wire contracts
    // ======================================================================

    await runScenario("46. OpenRouter wire: attribution+affinity headers, reasoning effort high, wire body", async (env) => {
      mock.setTurns([{ reasoning: ["or think"], text: "OPENROUTER_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("openrouter", "moonshotai/kimi-k2.6", ["--thinking", "high", "--print", "or prompt"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("OPENROUTER_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.path === "/api/v1/chat/completions", `path=${req.path}`);
      assert(req.headers.authorization === "Bearer sk-openrouter-key", `auth=${req.headers.authorization}`);
      assert(headerValue(req, "http-referer") === "https://pi.dev", `referer=${headerValue(req, "http-referer")}`);
      assert(headerValue(req, "x-openrouter-title") === "pi", `title=${headerValue(req, "x-openrouter-title")}`);
      assert(headerValue(req, "x-openrouter-categories") === "cli-agent", `categories=${headerValue(req, "x-openrouter-categories")}`);
      assert(typeof headerValue(req, "x-session-id") === "string" && headerValue(req, "x-session-id")!.length > 0, `x-session-id missing: ${JSON.stringify(req.headers)}`);
      const body = req.body as Record<string, any>;
      assert(JSON.stringify(body.reasoning) === '{"effort":"high"}', `reasoning=${JSON.stringify(body.reasoning)}`);
      assert(body.model === "moonshotai/kimi-k2.6", `model=${body.model}`);
      assert(body.stream === true, "stream != true");
      return "OpenRouter path/auth/attribution/affinity/reasoning high verified";
    });

    await runScenario("47. OpenRouter thinking off sends reasoning.effort none and reports provider cost (non-BYOK + BYOK)", async (env) => {
      mock.setTurns([
        { text: "OR_OFF_OK" },
        {
          text: "OR_COST_OK",
          usage: { input: 100, output: 20, total: 120, cost: 0.004, isByok: false, upstreamCost: 0.003 },
        },
        {
          text: "OR_BYOK_OK",
          usage: { input: 100, output: 20, total: 120, cost: 0.0002, isByok: true, upstreamCost: 0.003 },
        },
      ]);
      const rOff = await runMito(bin, modelArgs("openrouter", "moonshotai/kimi-k2.6", ["--thinking", "off", "--print", "off"]), env);
      assert(rOff.code === 0, `off exit ${rOff.code}: ${rOff.stderr}`);
      const bodyOff = mock.requests[0].body as Record<string, any>;
      assert(JSON.stringify(bodyOff.reasoning) === '{"effort":"none"}', `reasoning off=${JSON.stringify(bodyOff.reasoning)}`);

      const rCost = await runMito(bin, modelArgs("openrouter", "openai/gpt-4o", ["--mode", "json", "cost"]), env);
      assert(rCost.code === 0, `cost exit ${rCost.code}: ${rCost.stderr}`);
      const usageCost = messageUsage(lastAssistant(parseJsonLines(rCost.stdout)));
      const total1 = Number((usageCost.cost as Record<string, unknown>).total);
      assert(Math.abs(total1 - 0.004) < 1e-6, `non-BYOK cost total=${total1} usage=${JSON.stringify(usageCost)}`);

      const rByok = await runMito(bin, modelArgs("openrouter", "openai/gpt-4o", ["--mode", "json", "byok"]), env);
      assert(rByok.code === 0, `byok exit ${rByok.code}: ${rByok.stderr}`);
      const usageByok = messageUsage(lastAssistant(parseJsonLines(rByok.stdout)));
      const total2 = Number((usageByok.cost as Record<string, unknown>).total);
      assert(Math.abs(total2 - 0.0032) < 1e-6, `BYOK cost total=${total2} usage=${JSON.stringify(usageByok)}`);
      return `reasoning.effort=none; costs nonByok=${total1} byok=${total2}`;
    });

    await runScenario("48. xAI catalog routes built-in models through Responses with wire body/headers", async (env) => {
      const list = await runMito(bin, [...BASE_FLAGS, "--list-models", "xai"], env);
      assert(list.code === 0, `list exit ${list.code}: ${list.stderr}`);
      assert(list.stdout.includes("xai\tgrok-4.7\t500000\t500000\tyes\tyes"), `grok-4.7 row missing: ${list.stdout}`);
      assert(list.stdout.includes("xai\tgrok-4.3\t256000\t64000\tyes\tyes"), `grok-4.3 row missing: ${list.stdout}`);

      mock.setTurns([{ text: "XAI_MEDIUM_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("xai", "grok-4.5", ["--thinking", "medium", "--system-prompt", "xAI developer system", "--print", "hi xai"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("XAI_MEDIUM_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.protocol === "responses", `protocol=${req.protocol}`);
      assert(req.path === "/v1/responses", `path=${req.path}`);
      assert(req.headers.authorization === "Bearer xai-loopback-key", `auth=${req.headers.authorization}`);
      const ua = headerValue(req, "user-agent") ?? "";
      assert(ua.startsWith("pi/"), `user-agent=${ua}`);
      assert(typeof headerValue(req, "session-id") === "string", `session-id missing: ${JSON.stringify(req.headers)}`);
      assert(headerValue(req, "session_id") === undefined, `session_id must not be sent: ${JSON.stringify(req.headers)}`);
      const body = req.body as Record<string, any>;
      assert(body.model === "grok-4.5", `model=${body.model}`);
      assert(body.stream === true, "stream != true");
      assert(body.store === false, `store=${JSON.stringify(body.store)}`);
      assert(typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length > 0, `prompt_cache_key missing: ${JSON.stringify(body)}`);
      assert(body.prompt_cache_retention === undefined, `xai must omit prompt_cache_retention: ${JSON.stringify(body.prompt_cache_retention)}`);
      assert(JSON.stringify(body.reasoning) === '{"effort":"medium"}', `reasoning=${JSON.stringify(body.reasoning)}`);
      assert(JSON.stringify(body.include) === '["reasoning.encrypted_content"]', `include=${JSON.stringify(body.include)}`);
      assert(body.instructions === undefined, `xai must use developer input instead of instructions: ${JSON.stringify(body.instructions)}`);
      const input = body.input as Array<Record<string, any>>;
      assert(input.some((it) => it.role === "developer" && String(it.content).includes("xAI developer system")), `developer system missing: ${JSON.stringify(input.slice(0, 3))}`);
      return `list rows + /responses store:false include encrypted developer input reasoning=medium`;
    });

    await runScenario("49. xAI thinking off omits reasoning; grok-4.7 xhigh effort honored", async (env) => {
      mock.setTurns([{ text: "XAI_OFF_OK" }, { text: "XAI_XHIGH_OK" }]);
      const rOff = await runMito(bin, modelArgs("xai", "grok-4.5", ["--thinking", "off", "--print", "off"]), env);
      assert(rOff.code === 0, `off exit ${rOff.code}: ${rOff.stderr}`);
      const bodyOff = mock.requests[0].body as Record<string, any>;
      assert(bodyOff.reasoning === undefined, `grok-4.5 off should omit reasoning: ${JSON.stringify(bodyOff.reasoning)}`);
      assert(JSON.stringify(bodyOff.include) === '["reasoning.encrypted_content"]', `include missing on off: ${JSON.stringify(bodyOff.include)}`);
      assert(bodyOff.store === false, "store false missing");

      const rX = await runMito(bin, modelArgs("xai", "grok-4.7", ["--thinking", "xhigh", "--print", "xhigh"]), env);
      assert(rX.code === 0, `xhigh exit ${rX.code}: ${rX.stderr}`);
      const bodyX = mock.requests[1].body as Record<string, any>;
      assert(JSON.stringify(bodyX.reasoning) === '{"effort":"xhigh"}', `xhigh reasoning=${JSON.stringify(bodyX.reasoning)}`);
      return "grok-4.5 off omits reasoning + encrypted include; grok-4.7 xhigh verified";
    });

    await runScenario("50. Groq/Cerebras OpenAI-compat wire: bearer auth, system role, strict off, reasoning_effort", async (env) => {
      mock.setTurns([{ text: "GROQ_OK" }, { text: "CEREBRAS_OK" }]);
      const g = await runMito(
        bin,
        modelArgs("groq", "openai/gpt-oss-120b", ["--thinking", "high", "--tools", "read", "--mode", "json", "groq"]),
        env,
      );
      assert(g.code === 0, `groq exit ${g.code}: ${g.stderr}`);
      const reqG = mock.requests[0];
      assert(reqG.path === "/openai/v1/chat/completions", `groq path=${reqG.path}`);
      assert(reqG.headers.authorization === "Bearer gsk-loopback-key", `groq auth=${reqG.headers.authorization}`);
      const bodyG = reqG.body as Record<string, any>;
      assert(bodyG.model === "openai/gpt-oss-120b", `groq model=${bodyG.model}`);
      assert(JSON.stringify(bodyG.reasoning_effort) === '"high"', `groq reasoning_effort=${JSON.stringify(bodyG.reasoning_effort)}`);
      const msgsG = bodyG.messages as Array<Record<string, any>>;
      assert(msgsG[0].role === "system", `groq expected system role: ${JSON.stringify(msgsG[0])}`);
      assert(!reqG.rawBody.includes('"strict"'), `groq must omit strict tools: ${reqG.rawBody.slice(0, 500)}`);

      const c = await runMito(
        bin,
        modelArgs("cerebras", "gpt-oss-120b", ["--thinking", "high", "--tools", "read", "--mode", "json", "cerebras"]),
        env,
      );
      assert(c.code === 0, `cerebras exit ${c.code}: ${c.stderr}`);
      const reqC = mock.requests[1];
      assert(reqC.path === "/v1/chat/completions", `cerebras path=${reqC.path}`);
      assert(reqC.headers.authorization === "Bearer csk-loopback-key", `cerebras auth=${reqC.headers.authorization}`);
      const bodyC = reqC.body as Record<string, any>;
      assert(bodyC.model === "gpt-oss-120b", `cerebras model=${bodyC.model}`);
      assert(JSON.stringify(bodyC.reasoning_effort) === '"high"', `cerebras reasoning_effort=${JSON.stringify(bodyC.reasoning_effort)}`);
      const msgsC = bodyC.messages as Array<Record<string, any>>;
      assert(msgsC[0].role === "system", `cerebras expected system role: ${JSON.stringify(msgsC[0])}`);
      assert(!reqC.rawBody.includes('"strict"'), "cerebras must omit strict");
      return "groq=/openai/v1 + cerebras=/v1, bearer auth, system role, no strict, reasoning_effort=high";
    });

    await runScenario("51. Ollama local OpenAI-compat provider sends no auth headers without apiKey", async (env) => {
      mock.setTurns([{ text: "OLLAMA_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-ollama", "llama-local", ["--print", "local prompt"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("OLLAMA_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.path === "/v1/chat/completions", `path=${req.path}`);
      for (const h of ["authorization", "x-api-key", "api-key", "x-goog-api-key"]) {
        assert(req.headers[h] === undefined, `unexpected auth header ${h}=${req.headers[h]}`);
      }
      const body = req.body as Record<string, any>;
      assert(body.model === "llama-local", `model=${body.model}`);
      const msgs = body.messages as Array<Record<string, any>>;
      assert(msgs[0].role === "system", `expected system role for local compat: ${JSON.stringify(msgs[0])}`);
      assert(body.stream_options?.include_usage === true, `stream_options missing: ${JSON.stringify(body.stream_options)}`);
      return "local provider path/body ok with zero auth headers";
    });

    await runScenario("52. Azure OpenAI Responses wire: api-key, api-version query, deployment map, store:false, reasoning", async (env) => {
      mock.setTurns([{ text: "AZURE_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("azure", "gpt-6.1-terra", ["--thinking", "medium", "--print", "azure prompt"]),
        env,
        20_000,
        { AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "gpt-6.1-terra=my-deploy" },
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("AZURE_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.protocol === "responses", `protocol=${req.protocol}`);
      assert(req.path === "/openai/v1/responses", `path=${req.path}`);
      assert(req.query === "?api-version=2025-01-01-preview", `query=${req.query}`);
      assert(req.headers["api-key"] === "az-loopback-key", `api-key=${req.headers["api-key"]}`);
      assert(req.headers.authorization === undefined, `azure must not send bearer auth: ${req.headers.authorization}`);
      assert(headerValue(req, "x-azure-custom") === "az-hdr", `custom header missing: ${JSON.stringify(req.headers)}`);
      const body = req.body as Record<string, any>;
      assert(body.model === "my-deploy", `mapped deployment model=${body.model}`);
      assert(body.store === false, `store=${JSON.stringify(body.store)}`);
      assert(JSON.stringify(body.reasoning) === '{"effort":"medium"}', `reasoning=${JSON.stringify(body.reasoning)}`);
      return `path=/openai/v1/responses${req.query}, api-key header, deployment my-deploy, store:false`;
    });

    await runScenario("53. Azure deployment URL path + explicit api-version and default v1 api-version", async (env) => {
      mock.setTurns([{ text: "AZDEP_OK" }, { text: "AZDEF_OK" }]);
      const dep = await runMito(bin, modelArgs("s5-azdep", "dep-model", ["--print", "dep"]), env);
      assert(dep.code === 0, `azdep exit ${dep.code}: ${dep.stderr}`);
      const reqDep = mock.requests[0];
      assert(reqDep.path === "/openai/deployments/mydeploy/responses", `deploy path=${reqDep.path}`);
      assert(reqDep.query === "?api-version=2024-10-21", `deploy query=${reqDep.query}`);
      assert(reqDep.headers["api-key"] === "sk-azdep-key", `azdep api-key=${reqDep.headers["api-key"]}`);
      const bodyDep = reqDep.body as Record<string, any>;
      assert(bodyDep.model === "dep-model", `azdep model=${bodyDep.model}`);

      const def = await runMito(bin, modelArgs("s5-azdefault", "dep-default", ["--print", "def"]), env);
      assert(def.code === 0, `azdef exit ${def.code}: ${def.stderr}`);
      const reqDef = mock.requests[1];
      assert(reqDef.path === "/v1/responses", `default path=${reqDef.path}`);
      assert(reqDef.query === "?api-version=v1", `default query=${reqDef.query}`);
      assert(reqDef.headers["api-key"] === "sk-azdef-key", `azdef api-key=${reqDef.headers["api-key"]}`);
      return "deployment path preserved with api-version; default api-version=v1 appended";
    });

    // ======================================================================
    // authHeader false/true + custom header merge/override
    // ======================================================================

    await runScenario("54. authHeader:false custom Authorization + model $ENV/!cmd headers override provider key", async (env) => {
      mock.setTurns([{ text: "AUTHCUST_OK" }]);
      const res = await runMito(bin, modelArgs("s5-authcust", "cust-model", ["--print", "authcust"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const req = mock.requests[0];
      assert(req.headers.authorization === "Bearer custom-auth-token", `authorization=${req.headers.authorization}`);
      assert(headerValue(req, "x-static") === "static-hdr", "x-static missing");
      assert(headerValue(req, "x-model-env") === "header-from-env", `x-model-env=${headerValue(req, "x-model-env")}`);
      assert(headerValue(req, "x-model-cmd") === "model-cmd-ok", `x-model-cmd=${headerValue(req, "x-model-cmd")}`);
      assert(!JSON.stringify(req.headers).includes("sk-provider-secret"), `provider API key leaked into headers: ${JSON.stringify(req.headers)}`);
      return "custom Authorization won; model $ENV/!cmd resolved; provider key not leaked";
    });

    await runScenario("55. authHeader:true overrides configured Authorization with Bearer apiKey", async (env) => {
      mock.setTurns([{ text: "AUTHON_OK" }]);
      const res = await runMito(bin, modelArgs("s5-authon", "authon-model", ["--print", "authon"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const req = mock.requests[0];
      assert(req.headers.authorization === "Bearer sk-authon-secret", `authorization=${req.headers.authorization}`);
      assert(headerValue(req, "x-authon") === "yes", "x-authon missing");
      assert(!JSON.stringify(req.headers).includes("ignored-config-token"), `configured token should be overridden: ${JSON.stringify(req.headers)}`);
      return "authHeader:true applied Bearer sk-authon-secret over configured Authorization";
    });

    await runScenario("56. Azure custom api-key header overrides provider key without leaking secret", async (env) => {
      mock.setTurns([{ text: "AZCUST_OK" }]);
      const res = await runMito(bin, modelArgs("s5-azcust", "azcust-model", ["--print", "azcust"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const req = mock.requests[0];
      assert(req.path === "/v1/responses", `path=${req.path}`);
      assert(req.query === "?api-version=2024-10-21", `query=${req.query}`);
      assert(req.headers["api-key"] === "custom-az-key", `api-key=${req.headers["api-key"]}`);
      assert(req.headers.authorization === undefined, `authorization leaked: ${req.headers.authorization}`);
      assert(headerValue(req, "x-az") === "yes", "x-az missing");
      assert(!JSON.stringify(req.headers).includes("az-provider-secret"), `provider secret leaked: ${JSON.stringify(req.headers)}`);
      const body = req.body as Record<string, any>;
      assert(body.store === false, "store:false missing");
      return "api-key custom header won; no Authorization/secret leak; api-version preserved";
    });

    await runScenario("57. Gemini custom x-goog-api-key header overrides provider key and suppresses URL key", async (env) => {
      mock.setTurns([{ text: "GCUST_OK" }]);
      const res = await runMito(bin, modelArgs("s5-gcust", "gem-cust", ["--print", "gcust"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const req = mock.requests[0];
      assert(req.path === "/v1beta/models/gem-cust:streamGenerateContent", `path=${req.path}`);
      assert(req.query === "?alt=sse", `query should omit key= when custom auth header set: ${req.query}`);
      assert(req.headers["x-goog-api-key"] === "custom-goog-key", `x-goog-api-key=${req.headers["x-goog-api-key"]}`);
      assert(req.headers.authorization === undefined, `authorization leaked: ${req.headers.authorization}`);
      assert(headerValue(req, "x-goog-extra") === "gb", "x-goog-extra missing");
      assert(!JSON.stringify(req.headers).includes("google-provider-secret"), "google provider secret leaked into headers");
      return "custom x-goog-api-key won, no key= query, no provider secret in headers";
    });

    // ======================================================================
    // Live HTTP retry / Retry-After / terminal failure propagation
    // ======================================================================

    await runScenario(
      "58. provider retry retries 429/500/503 honoring Retry-After-Ms",
      async (env) => {
        mock.setTurns([
          { httpStatus: 429, retryAfterMs: "10", httpBody: JSON.stringify({ error: { message: "rate limited 429" } }) },
          { httpStatus: 500, retryAfterMs: "10", httpBody: "server error 500" },
          { httpStatus: 503, retryAfterMs: "10", httpBody: "service unavailable 503" },
          { text: "RETRY_RECOVERED" },
        ]);
        const t0 = performance.now();
        const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "retry once"]), env);
        const elapsed = Math.round(performance.now() - t0);
        assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
        assert(res.stdout.includes("RETRY_RECOVERED"), `stdout=${JSON.stringify(res.stdout)}`);
        assert(mock.requests.length === 4, `expected 4 attempts, got ${mock.requests.length}`);
        assert(elapsed < 4_000, `retry suite too slow: ${elapsed}ms`);
        return `4 attempts (429,500,503,200) succeeded in ${elapsed}ms`;
      },
      { settingsRaw: retrySettings(3, 2000) },
    );

    await runScenario(
      "59. provider retry honors Retry-After: 1 (seconds) before succeeding",
      async (env) => {
        mock.setTurns([
          { httpStatus: 429, retryAfter: "1", httpBody: JSON.stringify({ error: { message: "wait a second" } }) },
          { text: "AFTER_RETRY_AFTER_OK" },
        ]);
        const t0 = performance.now();
        const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "retry delay"]), env);
        const elapsed = Math.round(performance.now() - t0);
        assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
        assert(res.stdout.includes("AFTER_RETRY_AFTER_OK"), `stdout=${JSON.stringify(res.stdout)}`);
        assert(mock.requests.length === 2, `expected 2 attempts, got ${mock.requests.length}`);
        assert(elapsed >= 850, `Retry-After 1 was not honored: ${elapsed}ms`);
        assert(elapsed < 5_000, `Retry-After wait too long: ${elapsed}ms`);
        return `honored Retry-After: 1 in ${elapsed}ms`;
      },
      { settingsRaw: retrySettings(1, 3000) },
    );

    await runScenario(
      "60. provider retry rejects Retry-After above maxRetryDelayMs without retrying",
      async (env) => {
        mock.setTurns([
          { httpStatus: 429, retryAfter: "120", httpBody: JSON.stringify({ error: { message: "rate limited cap" } }) },
          { text: "SHOULD_NOT_REACH" },
        ]);
        const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "cap"]), env);
        const combined = `${res.stdout}\n${res.stderr}`;
        assert(mock.requests.length === 1, `expected 1 attempt, got ${mock.requests.length}`);
        assert(combined.includes("Server requested 120s retry delay (max: 1s)"), `missing cap diagnostic: ${combined.slice(0, 500)}`);
        assert(res.code !== 0, `expected failure exit code, got ${res.code}`);
        return `cap rejected immediately with 1 attempt: ${combined.trim().slice(0, 140)}`;
      },
      { settingsRaw: retrySettings(2, 1000) },
    );

    await runScenario(
      "61. provider retry honors x-should-retry:false on 429",
      async (env) => {
        mock.setTurns([
          {
            httpStatus: 429,
            retryAfterMs: "0",
            httpHeaders: { "x-should-retry": "false" },
            httpBody: JSON.stringify({ error: { message: "no-retry-marker" } }),
          },
          { text: "SHOULD_NOT_REACH" },
        ]);
        const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "no retry"]), env);
        const combined = `${res.stdout}\n${res.stderr}`;
        assert(mock.requests.length === 1, `expected 1 attempt, got ${mock.requests.length}`);
        assert(combined.includes("no-retry-marker"), `missing provider error marker: ${combined.slice(0, 500)}`);
        return `x-should-retry:false stopped after 1 attempt`;
      },
      { settingsRaw: retrySettings(2, 2000) },
    );

    await runScenario(
      "62. provider retry does not retry terminal 400/401/403 errors",
      async (env) => {
        for (const status of [400, 401, 403]) {
          mock.setTurns([
            {
              httpStatus: status,
              httpBody: JSON.stringify({ error: { message: `terminal-marker-${status}` } }),
            },
            { text: "SHOULD_NOT_REACH" },
          ]);
          const before = mock.requests.length;
          const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", `terminal ${status}`]), env);
          const combined = `${res.stdout}\n${res.stderr}`;
          assert(mock.requests.length === before + 1, `status ${status} made ${mock.requests.length - before} attempts`);
          assert(combined.includes(`terminal-marker-${status}`), `status ${status} error body missing: ${combined.slice(0, 400)}`);
          assert(res.code !== 0, `status ${status} expected non-zero exit, got ${res.code}`);
        }
        return "400/401/403 each made exactly 1 attempt and surfaced clean errors";
      },
      { settingsRaw: retrySettings(2, 2000) },
    );

    await runScenario(
      "63. RPC prompt reports terminal 403 error cleanly without retry",
      async (env) => {
        mock.setTurns([
          {
            httpStatus: 403,
            httpBody: JSON.stringify({ error: { message: "rpc forbidden 403-marker" } }),
          },
        ]);
        const rpc = new RpcClient(
          bin,
          [...BASE_FLAGS, "--provider", "s5-oai", "--model", "mock-model", "--mode", "rpc", "--session-dir", env.sessionsDir, "--tools", "none"],
          env,
        );
        try {
          rpc.send({ id: "p1", type: "prompt", message: "Trigger 403" });
          const p1 = await rpc.waitForResponse("p1");
          assert(p1.success === true, `prompt command failed: ${JSON.stringify(p1)}`);
          await rpc.waitFor(
            (ev) => JSON.stringify(ev).includes("rpc forbidden 403-marker"),
            "RPC event carrying 403 error",
            15_000,
          );
          assert(mock.requests.length === 1, `RPC 403 retried unexpectedly: ${mock.requests.length}`);
          const code = await rpc.close();
          assert(code === 0, `rpc exited ${code}: stderr=${rpc.stderr}`);
          return "RPC emitted clean 403 error marker after 1 attempt";
        } finally {
          await rpc.close().catch(() => {});
        }
      },
      { settingsRaw: retrySettings(2, 2000) },
    );

    // ======================================================================
    // #13897 Real surrogate sanitization on outbound tool results / raw JSON RPC
    // ======================================================================

    await runScenario("64. Surrogate sanitization in Completions tool result output", async (env) => {
      return runSurrogateToolLoop(env, "s5-oai", "mock-model", "completions");
    });

    await runScenario("65. Surrogate sanitization in Responses tool result output", async (env) => {
      return runSurrogateToolLoop(env, "s5-responses", "resp-model", "responses");
    });

    await runScenario("66. Surrogate sanitization in Google Gemini tool result output", async (env) => {
      return runSurrogateToolLoop(env, "s5-google", "gemini-2.5-flash", "google");
    });

    await runScenario("67. Surrogate sanitization in Mistral tool result output", async (env) => {
      return runSurrogateToolLoop(env, "s5-mistral", "mistral-plain", "mistral");
    });

    await runScenario("68. RPC raw JSON escaped lone surrogates are sanitized before outbound wire", async (env) => {
      mock.setTurns([{ text: "RAW_SURROGATE_OK" }]);
      const rpc = new RpcClient(
        bin,
        [...BASE_FLAGS, "--provider", "s5-oai", "--model", "mock-model", "--mode", "rpc", "--tools", "none"],
        env,
      );
      try {
        rpc.sendRawLine(
          '{"id":"p1","type":"prompt","message":"raw lone:\\uD83D low:\\uDE48 pair:\\uD83D\\uDE48 emoji:🙈 cjk:日本語"}',
        );
        const p1 = await rpc.waitForResponse("p1");
        assert(p1.success === true, `prompt failed: ${JSON.stringify(p1)}`);
        await rpc.waitFor(
          (ev) =>
            ev.type === "message_end" &&
            JSON.stringify(ev).includes("RAW_SURROGATE_OK"),
          "assistant completion for raw surrogate prompt",
          15_000,
        );
        assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
        const raw = mock.requests[0].rawBody;
        assert(raw.includes("🙈") && raw.includes("日本語"), `emoji/CJK missing: ${raw.slice(0, 500)}`);
        const msgs = mock.requests[0].body.messages as Array<Record<string, any>>;
        const userText = msgs
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");
        assert(userText.includes("raw lone") && userText.includes("pair") && userText.includes("emoji"), `prompt text missing: ${userText}`);
        assert((raw.match(/uD83D/gi) ?? []).length <= 1, `unpaired high surrogate escape leaked into raw JSON: ${raw.slice(0, 500)}`);
        assert((raw.match(/uDE48/gi) ?? []).length <= 1, `unpaired low surrogate escape leaked into raw JSON: ${raw.slice(0, 500)}`);
        const code = await rpc.close();
        assert(code === 0, `rpc exited ${code}: stderr=${rpc.stderr}`);
        return "raw RFC JSON lone surrogate escapes sanitized; valid pair/emoji/CJK preserved";
      } finally {
        await rpc.close().catch(() => {});
      }
    });

    // ======================================================================
    // OpenAI Responses edge cases: refusal, reasoning parts, cache/store body
    // ======================================================================

    await runScenario("69. Responses refusal deltas + refusal message item done surface as text", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ type: "response.created", response: { id: "resp_ref", status: "in_progress", model: "resp-model" } }),
            sseFrame({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_ref", role: "assistant", status: "in_progress", content: [] } }),
            sseFrame({ type: "response.refusal.delta", output_index: 0, item_id: "msg_ref", content_index: 0, delta: "I cannot help " }),
            sseFrame({ type: "response.refusal.delta", output_index: 0, item_id: "msg_ref", content_index: 0, delta: "with that." }),
            sseFrame({
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "message",
                id: "msg_ref",
                role: "assistant",
                status: "completed",
                content: [{ type: "refusal", refusal: "I cannot help with that." }],
              },
            }),
            sseFrame({
              type: "response.completed",
              response: { id: "resp_ref", status: "completed", usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } },
            }),
            "data: [DONE]\n\n",
          ],
        },
      ]);
      const res = await runMito(bin, modelArgs("s5-responses", "resp-model", ["--mode", "json", "refuse"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(textDeltas(events) === "I cannot help with that.", `text deltas=${JSON.stringify(textDeltas(events))}`);
      const msg = lastAssistant(events);
      assert(messageText(msg) === "I cannot help with that.", `message text=${messageText(msg)}`);
      assert(messageStopReason(msg) === "stop", `stopReason=${messageStopReason(msg)}`);
      const usage = messageUsage(msg);
      assert(usage.input === 9 && usage.output === 4 && usage.totalTokens === 13, `usage=${JSON.stringify(usage)}`);
      return "refusal deltas + refusal output_item.done preserved text/usage";
    });

    await runScenario("70. Responses reasoning_summary_part.done separates summary parts", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ type: "response.created", response: { id: "resp_rs", status: "in_progress", model: "resp-model" } }),
            sseFrame({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_parts", summary: [] } }),
            sseFrame({ type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_parts", delta: "First" }),
            sseFrame({ type: "response.reasoning_summary_part.done", output_index: 0, item_id: "rs_parts", summary_index: 0 }),
            sseFrame({ type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_parts", delta: "Second" }),
            sseFrame({ type: "response.reasoning_summary_part.done", output_index: 0, item_id: "rs_parts", summary_index: 1 }),
            sseFrame({
              type: "response.output_item.done",
              output_index: 0,
              item: { type: "reasoning", id: "rs_parts", summary: [{ type: "summary_text", text: "First" }, { type: "summary_text", text: "Second" }] },
            }),
            sseFrame({ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "FINAL_AFTER_REASONING" }),
            sseFrame({
              type: "response.completed",
              response: { id: "resp_rs", status: "completed", usage: { input_tokens: 11, output_tokens: 6, total_tokens: 17 } },
            }),
            "data: [DONE]\n\n",
          ],
        },
      ]);
      const res = await runMito(bin, modelArgs("s5-responses", "resp-model", ["--mode", "json", "split summary"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(thinkingDeltas(events) === "First\n\nSecond\n\n", `thinking deltas=${JSON.stringify(thinkingDeltas(events))}`);
      const msg = lastAssistant(events);
      const thinkBlock = (msg.content as Array<Record<string, unknown>>).find((b) => b.type === "thinking");
      assert(thinkBlock?.thinking === "First\n\nSecond", `final thinking=${JSON.stringify(thinkBlock)}`);
      assert(messageText(msg) === "FINAL_AFTER_REASONING", `text=${messageText(msg)}`);
      return "summary part done inserted separator; final thinking normalized";
    });

    await runScenario("71. Responses request body sends store:false, include encrypted, prompt cache key on reasoning", async (env) => {
      mock.setTurns([{ text: "RESP_BODY_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--thinking", "high", "--print", "body check"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const req = mock.requests[0];
      const body = req.body as Record<string, any>;
      assert(body.store === false, `store=${JSON.stringify(body.store)}`);
      assert(body.stream === true, "stream missing");
      assert(JSON.stringify(body.reasoning) === '{"effort":"high"}', `reasoning=${JSON.stringify(body.reasoning)}`);
      assert(JSON.stringify(body.include) === '["reasoning.encrypted_content"]', `include=${JSON.stringify(body.include)}`);
      assert(typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length > 0, "prompt_cache_key missing");
      assert(body.prompt_cache_retention === undefined, `unexpected prompt_cache_retention: ${JSON.stringify(body.prompt_cache_retention)}`);
      assert(typeof headerValue(req, "session-id") === "string", "session-id header missing");
      return `store:false + include encrypted + reasoning high + prompt_cache_key=${body.prompt_cache_key.slice(0, 8)}...`;
    });

    // ======================================================================
    // Parallel tool-call streaming across protocols
    // ======================================================================

    await runScenario("72. Completions interleaved parallel tool-call streaming executes both reads", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ id: "chatcmpl-par", object: "chat.completion.chunk", created: 1, model: "mock-model", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }),
            sseFrame({ id: "chatcmpl-par", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_par_a", type: "function", function: { name: "read", arguments: '{"pa' } }] }, finish_reason: null }] }),
            sseFrame({ id: "chatcmpl-par", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_par_b", type: "function", function: { name: "read", arguments: '{"pa' } }] }, finish_reason: null }] }),
            sseFrame({ id: "chatcmpl-par", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }, finish_reason: null }] }),
            sseFrame({ id: "chatcmpl-par", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: 'th":"b.txt"}' } }] }, finish_reason: null }] }),
            sseFrame({
              id: "chatcmpl-par",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 },
            }),
            "data: [DONE]\n\n",
          ],
        },
        { text: "PARALLEL_COMPLETIONS_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "mock-model", ["--mode", "json", "--tools", "read", "Read both parallel"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.size === 2, `tool execution count=${ends.size}`);
      assert(ends.get("call_par_a")?.isError === false && ends.get("call_par_a")!.text.includes("ALPHA_FILE_CONTENT"), "call_par_a bad");
      assert(ends.get("call_par_b")?.isError === false && ends.get("call_par_b")!.text.includes("BETA_FILE_CONTENT"), "call_par_b bad");
      assert(messageText(lastAssistant(events)).includes("PARALLEL_COMPLETIONS_DONE"), "final text missing");
      const msgs2 = mock.requests[1].body.messages as Array<Record<string, any>>;
      const asst = msgs2.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
      assert(asst?.tool_calls?.length === 2, `assistant tool_calls=${JSON.stringify(asst?.tool_calls)}`);
      assert(msgs2.filter((m) => m.role === "tool").length === 2, "expected 2 tool result messages");
      return "2 interleaved tool calls finalized/replayed/executed";
    });

    await runScenario("73. Responses interleaved parallel tool-call streaming executes both reads", async (env) => {
      const fc = (idx: number, id: string, callId: string) => ({
        type: "response.output_item.added",
        output_index: idx,
        item: { type: "function_call", id, call_id: callId, name: "read", arguments: "" },
      });
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ type: "response.created", response: { id: "resp_par", status: "in_progress", model: "resp-model" } }),
            sseFrame(fc(0, "fc_par_a", "call_r_a")),
            sseFrame(fc(1, "fc_par_b", "call_r_b")),
            sseFrame({ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_par_a", delta: '{"pa' }),
            sseFrame({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_par_b", delta: '{"pa' }),
            sseFrame({ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_par_a", delta: 'th":"a.txt"}' }),
            sseFrame({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_par_b", delta: 'th":"b.txt"}' }),
            sseFrame({ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_par_a", arguments: '{"path":"a.txt"}' }),
            sseFrame({ type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_par_b", arguments: '{"path":"b.txt"}' }),
            sseFrame({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_par_a", call_id: "call_r_a", name: "read", arguments: '{"path":"a.txt"}' } }),
            sseFrame({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_par_b", call_id: "call_r_b", name: "read", arguments: '{"path":"b.txt"}' } }),
            sseFrame({
              type: "response.completed",
              response: { id: "resp_par", status: "completed", usage: { input_tokens: 16, output_tokens: 8, total_tokens: 24 } },
            }),
            "data: [DONE]\n\n",
          ],
        },
        { text: "PARALLEL_RESPONSES_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-responses", "resp-model", ["--mode", "json", "--tools", "read", "Read both aligned"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.size === 2, `tool execution count=${ends.size}`);
      assert(ends.get("call_r_a")?.isError === false && ends.get("call_r_a")!.text.includes("ALPHA_FILE_CONTENT"), "call_r_a bad");
      assert(ends.get("call_r_b")?.isError === false && ends.get("call_r_b")!.text.includes("BETA_FILE_CONTENT"), "call_r_b bad");
      assert(messageText(lastAssistant(events)).includes("PARALLEL_RESPONSES_DONE"), "final text missing");
      const req2Raw = mock.requests[1].rawBody;
      assert(req2Raw.includes('"call_id":"call_r_a"') && req2Raw.includes('"call_id":"call_r_b"'), "both function_call ids not replayed");
      assert(req2Raw.includes("ALPHA_FILE_CONTENT") && req2Raw.includes("BETA_FILE_CONTENT"), "both tool outputs not replayed");
      return "2 interleaved responses tool calls finalized/replayed/executed";
    });

    await runScenario("74. Google Gemini multiple parallel functionCall parts execute both reads", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      { functionCall: { id: "gpar_a", name: "read", args: { path: "a.txt" } }, thoughtSignature: "sig_a" },
                      { functionCall: { id: "gpar_b", name: "read", args: { path: "b.txt" } } },
                    ],
                  },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
            }),
          ],
        },
        { text: "PARALLEL_GOOGLE_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--mode", "json", "--tools", "read", "Read both gemini"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.size === 2, `tool execution count=${ends.size}`);
      assert(ends.get("gpar_a")?.isError === false && ends.get("gpar_a")!.text.includes("ALPHA_FILE_CONTENT"), "gpar_a bad");
      assert(ends.get("gpar_b")?.isError === false && ends.get("gpar_b")!.text.includes("BETA_FILE_CONTENT"), "gpar_b bad");
      assert(messageText(lastAssistant(events)).includes("PARALLEL_GOOGLE_DONE"), "final text missing");
      const req2 = mock.requests[1].rawBody;
      assert((req2.match(/functionResponse/g) ?? []).length === 2, `expected 2 functionResponse parts: ${req2.slice(0, 800)}`);
      return "2 Gemini functionCall parts executed and both functionResponses replayed";
    });

    // ======================================================================
    // Mid-stream abort + immediate clean follow-up on same RPC session
    // ======================================================================

    await runScenario("75. RPC abort mid-stream Completions then immediate clean follow-up", async (env) => {
      return abortThenFollowUpRpcScenario(env, "s5-oai", "mock-model", {
        slowChunks: 50,
        slowDelayMs: 120,
        slowTextPrefix: "slow",
      });
    });

    await runScenario("76. RPC abort mid-stream Responses then immediate clean follow-up", async (env) => {
      return abortThenFollowUpRpcScenario(env, "s5-responses", "resp-model", {
        slowChunks: 50,
        slowDelayMs: 120,
        slowTextPrefix: "slow",
      });
    });

    await runScenario("77. RPC abort mid-stream Gemini then immediate clean follow-up", async (env) => {
      return abortThenFollowUpRpcScenario(env, "s5-google", "gemini-2.5-flash", {
        slowChunks: 50,
        slowDelayMs: 120,
        slowTextPrefix: "slow",
      });
    });

    // ======================================================================
    // Malformed / truncated SSE recovery across protocols
    // ======================================================================

    await runScenario("78. Completions truncated SSE without finish_reason errors then clean follow-up", async (env) => {
      return rpcTruncatedThenFollowUpScenario(env, "s5-oai", "mock-model", "Stream ended without finish_reason");
    });

    await runScenario("79. Responses truncated SSE without terminal event errors then clean follow-up", async (env) => {
      return rpcTruncatedThenFollowUpScenario(env, "s5-responses", "resp-model", "OpenAI Responses stream ended before a terminal response event");
    });

    await runScenario("80. Gemini truncated SSE without finish reason errors then clean follow-up", async (env) => {
      return rpcTruncatedThenFollowUpScenario(env, "s5-google", "gemini-2.5-flash", "Google stream ended without a finish reason after receiving 1 chunk");
    });

    await runScenario("81. Malformed SSE JSON frames are ignored and valid frame completes (Completions + Gemini)", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            "data: {this-is-not-json}\n\n",
            sseFrame({ id: "mal-ok", object: "chat.completion.chunk", created: 1, model: "mock-model", choices: [{ index: 0, delta: { content: "MALFORMED_RECOVERED" }, finish_reason: "stop" }] }),
            "data: [DONE]\n\n",
          ],
        },
        {
          rawSse: [
            "data: {still-not-json}\n\n",
            sseFrame({
              candidates: [{ content: { role: "model", parts: [{ text: "GEMINI_MALFORMED_RECOVERED" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
            }),
          ],
        },
      ]);
      const r1 = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "malformed"]), env);
      assert(r1.code === 0, `completions exit ${r1.code}: ${r1.stderr}`);
      assert(r1.stdout.includes("MALFORMED_RECOVERED"), `completions stdout=${JSON.stringify(r1.stdout)}`);
      const r2 = await runMito(bin, modelArgs("s5-google", "gemini-2.5-flash", ["--print", "malformed gemini"]), env);
      assert(r2.code === 0, `gemini exit ${r2.code}: ${r2.stderr}`);
      assert(r2.stdout.includes("GEMINI_MALFORMED_RECOVERED"), `gemini stdout=${JSON.stringify(r2.stdout)}`);
      return "malformed JSON frames ignored; valid frames completed on both protocols";
    });

    await runScenario("82. Gemini SSE final frame without trailing blank line flushes at EOF", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            `data: ${JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ text: "EOF_FLUSH_OK" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
            })}`,
          ],
        },
      ]);
      const res = await runMito(bin, modelArgs("s5-google", "gemini-2.5-flash", ["--print", "eof flush"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("EOF_FLUSH_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      return "trailing Gemini SSE frame flushed without blank line";
    });

    await runScenario("83. Mistral provider error finish_reason surfaces cleanly", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({
              id: "m-err",
              model: "mistral-plain",
              choices: [{ index: 0, finish_reason: "error", delta: {} }],
              usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
            }),
            "data: [DONE]\n\n",
          ],
        },
      ]);
      const res = await runMito(bin, modelArgs("s5-mistral", "mistral-plain", ["--print", "mistral error"]), env);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(res.code !== 0, `expected non-zero exit for provider error stop, got ${res.code}`);
      assert(combined.includes("Provider stopped with: error"), `missing Mistral provider error: ${combined.slice(0, 500)}`);
      return `Mistral finish_reason=error surfaced cleanly (exit=${res.code})`;
    });

    // ======================================================================
    // Helium follow-ups + remaining live packages/ai wire contracts
    // ======================================================================

    await runScenario("84. Mistral stream EOF without finish_reason surfaces clean provider error", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ id: "m-eof", choices: [{ index: 0, delta: { content: "partial" } }] }),
            "data: [DONE]\n\n",
          ],
        },
      ]);
      const res = await runMito(bin, modelArgs("s5-mistral", "mistral-plain", ["--print", "missing finish"]), env);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(res.code !== 0, `expected non-zero exit for missing finish_reason, got ${res.code}`);
      assert(
        combined.includes("Mistral stream ended without a finish reason"),
        `missing Mistral EOF error: ${combined.slice(0, 500)}`,
      );
      return `missing finish_reason EOF surfaced cleanly (exit=${res.code})`;
    });

    await runScenario("85. Mistral non-image model strips @image attachment from live wire", async (env) => {
      writeFileSync(join(env.cwd, "shot.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
      mock.setTurns([{ text: "MISTRAL_NO_IMAGE_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("s5-mistral", "mistral-effort", ["--print", "@shot.png", "describe image"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("MISTRAL_NO_IMAGE_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      const raw = mock.requests[0].rawBody;
      assert(!raw.includes("image_url"), `non-image Mistral leaked image_url: ${raw.slice(0, 800)}`);
      assert(!raw.includes("data:image"), `non-image Mistral leaked data URL: ${raw.slice(0, 800)}`);
      assert(raw.includes("describe image"), `user prompt text missing: ${raw.slice(0, 600)}`);
      return "non-image Mistral omitted image parts and preserved text";
    });

    await runScenario("86. Mistral strict tools gated by compat.supportsStrictMode", async (env) => {
      mock.setTurns([{ text: "MISTRAL_PLAIN_TOOLS" }, { text: "MISTRAL_STRICT_TOOLS" }]);
      const rPlain = await runMito(
        bin,
        modelArgs("s5-mistral", "mistral-plain", ["--tools", "read", "--print", "plain tools"]),
        env,
      );
      assert(rPlain.code === 0, `plain exit ${rPlain.code}: ${rPlain.stderr}`);
      const plainTools = mock.requests[0].body.tools as Array<Record<string, any>>;
      assert(plainTools.length >= 1, "plain tools missing");
      assert(plainTools[0].function.strict === false, `expected strict=false: ${JSON.stringify(plainTools[0])}`);

      const rStrict = await runMito(
        bin,
        modelArgs("s5-mistral", "mistral-strict", ["--tools", "read", "--print", "strict tools"]),
        env,
      );
      assert(rStrict.code === 0, `strict exit ${rStrict.code}: ${rStrict.stderr}`);
      const strictTools = mock.requests[1].body.tools as Array<Record<string, any>>;
      assert(strictTools.length >= 1, "strict tools missing");
      assert(strictTools[0].function.strict === true, `expected strict=true: ${JSON.stringify(strictTools[0])}`);
      return "Mistral strict=false by default and strict=true with compat supportsStrictMode";
    });

    await runScenario(
      "87. provider retry retries HTTP 409 Conflict honoring Retry-After-Ms",
      async (env) => {
        mock.setTurns([
          { httpStatus: 409, retryAfterMs: "10", httpBody: JSON.stringify({ error: { message: "conflict 409" } }) },
          { text: "AFTER_409_OK" },
        ]);
        const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "retry 409"]), env);
        assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
        assert(res.stdout.includes("AFTER_409_OK"), `stdout=${JSON.stringify(res.stdout)}`);
        assert(mock.requests.length === 2, `expected 2 attempts, got ${mock.requests.length}`);
        return "409 retried then recovered on attempt 2";
      },
      { settingsRaw: retrySettings(2, 2000) },
    );

    await runScenario(
      "88. provider retry honors fractional Retry-After seconds",
      async (env) => {
        mock.setTurns([
          { httpStatus: 429, retryAfter: "0.05", httpBody: JSON.stringify({ error: { message: "fractional wait" } }) },
          { text: "AFTER_FLOAT_RETRY_OK" },
        ]);
        const t0 = performance.now();
        const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "float retry"]), env);
        const elapsed = Math.round(performance.now() - t0);
        assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
        assert(res.stdout.includes("AFTER_FLOAT_RETRY_OK"), `stdout=${JSON.stringify(res.stdout)}`);
        assert(mock.requests.length === 2, `expected 2 attempts, got ${mock.requests.length}`);
        assert(elapsed < 400, `fractional Retry-After not honored (used exponential backoff?): ${elapsed}ms`);
        return `honored Retry-After: 0.05 in ${elapsed}ms`;
      },
      { settingsRaw: retrySettings(1, 3000) },
    );

    await runScenario(
      "89. provider retry applies default 60s max delay when maxRetryDelayMs is omitted",
      async (env) => {
        mock.setTurns([
          { httpStatus: 429, retryAfter: "120", httpBody: JSON.stringify({ error: { message: "over default cap" } }) },
          { text: "SHOULD_NOT_REACH" },
        ]);
        const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "default cap"]), env);
        const combined = `${res.stdout}\n${res.stderr}`;
        assert(mock.requests.length === 1, `expected 1 attempt, got ${mock.requests.length}`);
        assert(
          combined.includes("Server requested 120s retry delay (max: 60s)"),
          `missing default 60s cap diagnostic: ${combined.slice(0, 500)}`,
        );
        assert(res.code !== 0, `expected failure exit, got ${res.code}`);
        return "omitted maxRetryDelayMs enforced 60s default cap after 1 attempt";
      },
      {
        settingsRaw: `${JSON.stringify({
          retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 2 } },
          cacheWarming: "off",
          autoCompact: false,
        })}\n`,
      },
    );

    await runScenario("90. Gemini promptFeedback.blockReason surfaces blocked prompt error", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({
              promptFeedback: {
                blockReason: "PROHIBITED_CONTENT",
                safetyRatings: [{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", probability: "HIGH" }],
              },
            }),
          ],
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--print", "blocked prompt"]),
        env,
      );
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(res.code !== 0, `expected non-zero exit for blocked prompt, got ${res.code}`);
      assert(
        combined.includes(
          "Google prompt blocked: PROHIBITED_CONTENT. Safety rating: HARM_CATEGORY_SEXUALLY_EXPLICIT (HIGH)",
        ),
        `missing Gemini prompt block error: ${combined.slice(0, 500)}`,
      );
      return `Gemini promptFeedback block surfaced (exit=${res.code})`;
    });

    await runScenario("91. Gemini prompt block errors only while pending; finishReason STOP wins", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "Blocked by policy" } }),
            sseFrame({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }),
          ],
        },
      ]);
      const blocked = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--print", "blocked pending"]),
        env,
      );
      const blockedCombined = `${blocked.stdout}\n${blocked.stderr}`;
      assert(blocked.code !== 0, `expected error for pending block, got ${blocked.code}`);
      assert(
        blockedCombined.includes("Google prompt blocked: SAFETY. Blocked by policy"),
        `missing first prompt block error: ${blockedCombined.slice(0, 500)}`,
      );
      assert(
        !blockedCombined.includes("PROHIBITED_CONTENT"),
        `later prompt block overrode first: ${blockedCombined.slice(0, 500)}`,
      );

      mock.setTurns([
        {
          rawSse: [
            sseFrame({ promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "Blocked by policy" } }),
            sseFrame({
              candidates: [
                {
                  content: { role: "model", parts: [{ text: "LATE_BLOCK_OK" }] },
                  finishReason: "STOP",
                },
              ],
            }),
          ],
        },
      ]);
      const recovered = await runMito(
        bin,
        modelArgs("s5-google", "gemini-2.5-flash", ["--print", "finished candidate"]),
        env,
      );
      const recoveredCombined = `${recovered.stdout}\n${recovered.stderr}`;
      assert(recovered.code === 0, `expected clean stop despite early promptFeedback, got ${recovered.code}: ${recoveredCombined}`);
      assert(recovered.stdout.includes("LATE_BLOCK_OK"), `final text missing: ${recovered.stdout}`);
      assert(
        !recoveredCombined.includes("Google prompt blocked"),
        `prompt block poisoned finished stream: ${recoveredCombined.slice(0, 500)}`,
      );
      return "pending prompt block used first blockReason; late finishReason STOP succeeded cleanly";
    });

    await runScenario("92. Gemini truncated SSE with 2 chunks uses plural wording", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({ candidates: [{ content: { role: "model", parts: [{ text: "one" }] } }] }),
            sseFrame({ candidates: [{ content: { role: "model", parts: [{ text: "two" }] } }] }),
          ],
        },
      ]);
      const res = await runMito(bin, modelArgs("s5-google", "gemini-2.5-flash", ["--print", "two chunks"]), env);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(res.code !== 0, `expected error for truncated Gemini stream, got ${res.code}`);
      assert(
        combined.includes("Google stream ended without a finish reason after receiving 2 chunks"),
        `missing plural chunk wording: ${combined.slice(0, 500)}`,
      );
      return "2-chunk EOF error used plural wording";
    });

    await runScenario("93. Gemini 3 multi-turn parallel tool replay preserves IDs + thought signatures", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      { thought: true, text: "g3 plan", thoughtSignature: "ZzMtdGhvdWdodA==" },
                      {
                        functionCall: { id: "g3_read_a", name: "read", args: { path: "a.txt" } },
                        thoughtSignature: "sig_g3_a",
                      },
                      { functionCall: { id: "g3_read_b", name: "read", args: { path: "b.txt" } } },
                    ],
                  },
                  finishReason: "STOP",
                },
              ],
            }),
          ],
        },
        { text: "GEMINI3_REPLAY_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-google", "gemini-3.5-flash", ["--mode", "json", "--tools", "read", "Read both G3"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.get("g3_read_a")?.isError === false && ends.get("g3_read_a")!.text.includes("ALPHA_FILE_CONTENT"), "g3_read_a failed");
      assert(ends.get("g3_read_b")?.isError === false && ends.get("g3_read_b")!.text.includes("BETA_FILE_CONTENT"), "g3_read_b failed");
      assert(messageText(lastAssistant(events)).includes("GEMINI3_REPLAY_DONE"), "final text missing");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const req2Raw = mock.requests[1].rawBody;
      assert(req2Raw.includes('"id":"g3_read_a"') && req2Raw.includes('"id":"g3_read_b"'), `Gemini3 functionCall IDs missing: ${req2Raw.slice(0, 1200)}`);
      assert((req2Raw.match(/\"id\":\"g3_read_/g) ?? []).length >= 4, `expected functionCall+functionResponse IDs: ${req2Raw.slice(0, 1400)}`);
      assert(req2Raw.includes("ZzMtdGhvdWdodA==") && req2Raw.includes("sig_g3_a"), `thought signatures not replayed: ${req2Raw.slice(0, 1200)}`);
      assert(!req2Raw.includes("skip_thought_signature_validator"), "must not inject skip sentinel");
      assert((req2Raw.match(/functionResponse/g) ?? []).length === 2, `expected 2 functionResponse parts: ${req2Raw.slice(0, 1200)}`);
      return "Gemini 3 replayed thought/text signatures, IDs, and parallel functionResponses";
    });

    await runScenario("94. Google Gemini CLI wraps request in model/request and unwraps response chunks", async (env) => {
      mock.setTurns([
        {
          rawSse: [
            sseFrame({
              response: {
                candidates: [
                  {
                    content: { role: "model", parts: [{ text: "GCLI_WRAPPED_OK", thoughtSignature: "sig_cli_txt" }] },
                    finishReason: "STOP",
                  },
                ],
                usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 4, totalTokenCount: 10 },
              },
            }),
          ],
        },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-gcli", "gemini-2.5-flash", ["--print", "gemini cli wrapped"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("GCLI_WRAPPED_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.protocol === "google", `protocol=${req.protocol}`);
      assert(req.path === "/v1internal:streamGenerateContent", `path=${req.path}`);
      assert(req.query === "?alt=sse", `query=${req.query}`);
      assert(req.headers.authorization === "Bearer sk-gcli-key", `auth=${req.headers.authorization}`);
      const body = req.body as Record<string, any>;
      assert(body.model === "gemini-2.5-flash", `model=${body.model}`);
      assert(body.request && Array.isArray(body.request.contents), `wrapped request missing: ${req.rawBody.slice(0, 500)}`);
      return "Gemini CLI body wrapped {model,request}; wrapped SSE response parsed";
    });

    await runScenario("95. GitHub Copilot completions wire: baseUrl override, dynamic headers, compat effort", async (env) => {
      mock.setTurns([{ text: "COPILOT_OK" }]);
      const res = await runMito(
        bin,
        modelArgs("github-copilot", "gemini-4-carbon", [
          "--thinking", "high",
          "--tools", "read",
          ...sysTextArg("Copilot system."),
          "--print", "copilot prompt",
        ]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("COPILOT_OK"), `stdout=${JSON.stringify(res.stdout)}`);
      const req = mock.requests[0];
      assert(req.path === "/chat/completions", `path=${req.path}`);
      assert(req.headers.authorization === "Bearer gh-copilot-key", `auth=${req.headers.authorization}`);
      assert(headerValue(req, "x-initiator") === "user", `x-initiator=${headerValue(req, "x-initiator")}`);
      assert(headerValue(req, "openai-intent") === "conversation-edits", `openai-intent=${headerValue(req, "openai-intent")}`);
      const body = req.body as Record<string, any>;
      const msgs = body.messages as Array<Record<string, any>>;
      assert(msgs[0].role === "system", `expected system role: ${JSON.stringify(msgs[0])}`);
      assert(body.reasoning_effort === "high", `reasoning_effort=${JSON.stringify(body.reasoning_effort)}`);
      return "Copilot path/auth/X-Initiator/Openai-Intent/system/reasoning_effort verified";
    });

    await runScenario("96. OpenAI Completions compat: developer role + tool result name + reasoning replay", async (env) => {
      mock.setTurns([
        {
          reasoning: ["dev plan"],
          reasoningField: "reasoning",
          toolCalls: [{ id: "call_dev_1", name: "read", arguments: { path: "a.txt" } }],
        },
        { text: "DEV_MAX_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-compat", "dev-max", [
          "--thinking", "high",
          "--tools", "read",
          ...sysTextArg("Dev max system."),
          "--mode", "json", "Read dev",
        ]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.get("call_dev_1")?.isError === false && ends.get("call_dev_1")!.text.includes("ALPHA_FILE_CONTENT"), "tool read failed");
      assert(messageText(lastAssistant(events)).includes("DEV_MAX_DONE"), "final text missing");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const req1 = mock.requests[0].body as Record<string, any>;
      assert(req1.max_tokens === undefined, `dev-max must not send max_tokens: ${JSON.stringify({ mt: req1.max_tokens })}`);
      assert(
        req1.max_completion_tokens === undefined,
        `unrequested max_completion_tokens should be omitted: ${JSON.stringify({ mc: req1.max_completion_tokens })}`,
      );
      assert(req1.messages[0].role === "developer", `expected developer role: ${JSON.stringify(req1.messages[0])}`);
      const req2 = mock.requests[1].body as Record<string, any>;
      const msgs2 = req2.messages as Array<Record<string, any>>;
      const asst = msgs2.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
      assert(asst?.reasoning === "dev plan" && asst?.reasoning_content === undefined, `reasoning replay=${JSON.stringify(asst)}`);
      const toolMsg = msgs2.find((m) => m.role === "tool");
      assert(toolMsg?.tool_call_id === "call_dev_1" && toolMsg?.name === "read", `tool result name/id=${JSON.stringify(toolMsg)}`);
      assert(String(toolMsg?.content).includes("ALPHA_FILE_CONTENT"), "tool content missing");
      return "developer role + requiresToolResultName + reasoning field replay verified; maxTokensField=max_completion_tokens omits unrequested field";
    });

    await runScenario("97. OpenAI Completions compat: deepseek thinkingFormat + empty reasoning_content replay", async (env) => {
      mock.setTurns([
        {
          toolCalls: [{ id: "call_ds_1", name: "read", arguments: { path: "b.txt" } }],
        },
        { text: "DEEPSEEK_COMPAT_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-compat", "deepseek-style", [
          "--thinking", "high",
          "--tools", "read",
          ...sysTextArg("DeepSeek system."),
          "--mode", "json", "Read ds",
        ]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.get("call_ds_1")?.isError === false && ends.get("call_ds_1")!.text.includes("BETA_FILE_CONTENT"), "tool read failed");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const req1 = mock.requests[0];
      const body1 = req1.body as Record<string, any>;
      assert(
        body1.max_completion_tokens === undefined,
        `deepseek-style must not send max_completion_tokens: ${JSON.stringify({ mc: body1.max_completion_tokens })}`,
      );
      assert(body1.max_tokens === undefined, `unrequested max_tokens should be omitted: ${JSON.stringify({ mt: body1.max_tokens })}`);
      assert(body1.messages[0].role === "system", `expected system role: ${JSON.stringify(body1.messages[0])}`);
      assert(JSON.stringify(body1.thinking) === '{"type":"enabled"}', `thinking=${JSON.stringify(body1.thinking)}`);
      assert(body1.reasoning_effort === "high", `reasoning_effort=${JSON.stringify(body1.reasoning_effort)}`);
      assert(body1.stream_options === undefined, `stream_options should be omitted: ${JSON.stringify(body1.stream_options)}`);
      const req2 = mock.requests[1];
      const body2 = req2.body as Record<string, any>;
      const msgs2 = body2.messages as Array<Record<string, any>>;
      const asst = msgs2.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
      assert(asst?.reasoning_content === "" && asst?.reasoning === undefined, `expected empty reasoning_content: ${JSON.stringify(asst)}`);
      const toolMsg = msgs2.find((m) => m.role === "tool");
      assert(toolMsg?.name === "read" && toolMsg?.tool_call_id === "call_ds_1", `tool name/id=${JSON.stringify(toolMsg)}`);
      assert(!req1.rawBody.includes('"strict"'), "deepseek-style should omit strict tools");
      return "deepseek thinking block + no stream_options + requiresReasoningContentOnAssistantMessages verified; maxTokensField=max_tokens omits unrequested field";
    });

    await runScenario("98. OpenAI Completions compat: qwen/zai thinkingFormat wire fields", async (env) => {
      mock.setTurns([{ text: "QWEN_HIGH_OK" }, { text: "QWEN_OFF_OK" }, { text: "ZAI_HIGH_OK" }]);
      const rHigh = await runMito(
        bin,
        modelArgs("s5-compat", "qwen-style", ["--thinking", "high", "--print", "qwen high"]),
        env,
      );
      assert(rHigh.code === 0, `qwen high exit ${rHigh.code}: ${rHigh.stderr}`);
      const qHigh = mock.requests[0].body as Record<string, any>;
      assert(qHigh.enable_thinking === true && qHigh.reasoning_effort === "high", `qwen high=${JSON.stringify({ e: qHigh.enable_thinking, r: qHigh.reasoning_effort })}`);
      assert(qHigh.messages[0].role === "system", "qwen system role mismatch");

      const rOff = await runMito(
        bin,
        modelArgs("s5-compat", "qwen-style", ["--thinking", "off", "--print", "qwen off"]),
        env,
      );
      assert(rOff.code === 0, `qwen off exit ${rOff.code}: ${rOff.stderr}`);
      const qOff = mock.requests[1].body as Record<string, any>;
      assert(qOff.enable_thinking === false && qOff.reasoning_effort === undefined, `qwen off=${JSON.stringify({ e: qOff.enable_thinking, r: qOff.reasoning_effort })}`);

      const rZai = await runMito(
        bin,
        modelArgs("s5-compat", "zai-style", ["--thinking", "high", "--tools", "read", "--print", "zai high"]),
        env,
      );
      assert(rZai.code === 0, `zai exit ${rZai.code}: ${rZai.stderr}`);
      const zai = mock.requests[2].body as Record<string, any>;
      assert(JSON.stringify(zai.thinking) === '{"type":"enabled","clear_thinking":false}', `zai thinking=${JSON.stringify(zai.thinking)}`);
      assert(zai.reasoning_effort === "high", `zai effort=${JSON.stringify(zai.reasoning_effort)}`);
      assert(zai.tool_stream === true, `zai tool_stream=${JSON.stringify(zai.tool_stream)}`);
      assert(!mock.requests[2].rawBody.includes('"strict"'), "zai should omit strict");
      return "qwen enable_thinking on/off + zai thinking/clear_thinking/tool_stream verified";
    });

    await runScenario("99. Completions reasoning_text field streams and replays on tool-call loop", async (env) => {
      mock.setTurns([
        {
          reasoning: ["opaque say"],
          reasoningField: "reasoning_text",
          toolCalls: [{ id: "call_rt_1", name: "read", arguments: { path: "a.txt" } }],
        },
        { text: "REASONING_TEXT_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-oai", "reasoning-model", ["--mode", "json", "--tools", "read", "Read reason"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(thinkingDeltas(events) === "opaque say", `thinking=${JSON.stringify(thinkingDeltas(events))}`);
      const { ends } = toolExecutions(events);
      assert(ends.get("call_rt_1")?.isError === false, "tool failed");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const msgs2 = mock.requests[1].body.messages as Array<Record<string, any>>;
      const asst = msgs2.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
      assert(asst?.reasoning_text === "opaque say" && asst?.reasoning_content === undefined, `reasoning_text replay=${JSON.stringify(asst)}`);
      return "reasoning_text delta parsed and replayed in its original field on next turn";
    });

    await runScenario("100. Ollama local compat tool loop: no auth, system role, tool name, reasoning field", async (env) => {
      mock.setTurns([
        {
          reasoning: ["local think"],
          reasoningField: "reasoning",
          toolCalls: [{ id: "call_ol_1", name: "read", arguments: { path: "b.txt" } }],
        },
        { text: "OLLAMA_COMPAT_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("s5-ollama", "llama-compat", [
          "--thinking", "high",
          "--tools", "read",
          ...sysTextArg("Local system."),
          "--mode", "json", "Read local",
        ]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.get("call_ol_1")?.isError === false && ends.get("call_ol_1")!.text.includes("BETA_FILE_CONTENT"), "local tool read failed");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const req1 = mock.requests[0];
      for (const h of ["authorization", "x-api-key", "api-key", "x-goog-api-key"]) {
        assert(req1.headers[h] === undefined, `unexpected auth header ${h}=${req1.headers[h]}`);
      }
      const body1 = req1.body as Record<string, any>;
      assert(
        body1.max_completion_tokens === undefined,
        `Ollama compat must not send max_completion_tokens: ${JSON.stringify({ mc: body1.max_completion_tokens })}`,
      );
      assert(body1.max_tokens === undefined, `unrequested max_tokens should be omitted: ${JSON.stringify({ mt: body1.max_tokens })}`);
      assert(body1.messages[0].role === "system", `expected system role: ${JSON.stringify(body1.messages[0])}`);
      assert(body1.reasoning_effort === "high", `reasoning_effort=${JSON.stringify(body1.reasoning_effort)}`);
      const body2 = mock.requests[1].body as Record<string, any>;
      const msgs2 = body2.messages as Array<Record<string, any>>;
      const asst = msgs2.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
      assert(asst?.reasoning === "local think", `Ollama reasoning replay=${JSON.stringify(asst)}`);
      const toolMsg = msgs2.find((m) => m.role === "tool");
      assert(toolMsg?.name === "read" && toolMsg?.tool_call_id === "call_ol_1", `Ollama tool result=${JSON.stringify(toolMsg)}`);
      return "Ollama local compat: no auth, system role, max_tokens omitted when unrequested, reasoning replay, tool result name";
    });

    await runScenario("101. OpenAI Completions compat: Groq modelOverrides developer role + tool name + no strict", async (env) => {
      mock.setTurns([
        {
          toolCalls: [{ id: "call_groq_1", name: "read", arguments: { path: "a.txt" } }],
        },
        { text: "GROQ_OVERRIDE_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs("groq", "openai/gpt-oss-20b", [
          "--thinking", "high",
          "--tools", "read",
          ...sysTextArg("Groq override system."),
          "--mode", "json", "Read groq",
        ]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const { ends } = toolExecutions(events);
      assert(ends.get("call_groq_1")?.isError === false && ends.get("call_groq_1")!.text.includes("ALPHA_FILE_CONTENT"), "groq tool read failed");
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const req1 = mock.requests[0];
      assert(req1.path === "/openai/v1/chat/completions", `groq path=${req1.path}`);
      assert(req1.headers.authorization === "Bearer gsk-loopback-key", `groq auth=${req1.headers.authorization}`);
      const body1 = req1.body as Record<string, any>;
      assert(
        body1.max_tokens === undefined,
        `groq modelOverrides must not send max_tokens: ${JSON.stringify({ mt: body1.max_tokens })}`,
      );
      assert(
        body1.max_completion_tokens === undefined,
        `unrequested max_completion_tokens should be omitted: ${JSON.stringify({ mc: body1.max_completion_tokens })}`,
      );
      assert(body1.messages[0].role === "developer", `groq override expected developer: ${JSON.stringify(body1.messages[0])}`);
      assert(!req1.rawBody.includes('"strict"'), "groq override should still omit strict");
      const body2 = mock.requests[1].body as Record<string, any>;
      const toolMsg = (body2.messages as Array<Record<string, any>>).find((m) => m.role === "tool");
      assert(toolMsg?.name === "read" && toolMsg?.tool_call_id === "call_groq_1", `groq tool result=${JSON.stringify(toolMsg)}`);
      return "Groq modelOverrides applied developer role and requiresToolResultName; maxTokensField=max_completion_tokens omits unrequested field";
    });

    await runScenario("102. Cross-provider handoff Responses -> Completions -> Gemini -> Mistral preserves tool history", async (env) => {
      mock.setTurns([
        {
          reasoning: ["handoff plan"],
          reasoningEncrypted: "enc_handoff_reasoning",
          toolCalls: [{ id: "call_handoff_resp", name: "read", arguments: { path: "a.txt" } }],
        },
        { text: "RESP_HANDOFF_STEP1_DONE" },
        { text: "COMPLETIONS_HANDOFF_DONE" },
        { text: "GEMINI_HANDOFF_DONE" },
        { text: "MISTRAL_HANDOFF_DONE" },
      ]);
      const rpc = new RpcClient(
        bin,
        [
          ...BASE_FLAGS,
          "--provider", "s5-responses",
          "--model", "resp-model",
          "--mode", "rpc",
          "--session-dir", env.sessionsDir,
          "--tools", "read",
        ],
        env,
      );
      try {
        const setModel = async (id: string, provider: string, modelId: string) => {
          rpc.send({ id, type: "set_model", provider, modelId });
          const resp = await rpc.waitForResponse(id);
          assert(resp.success === true, `set_model ${provider}/${modelId} failed: ${JSON.stringify(resp)}`);
        };
        const runPrompt = async (id: string, message: string, expectedText: string) => {
          rpc.send({ id, type: "prompt", message });
          const resp = await rpc.waitForResponse(id);
          assert(resp.success === true, `prompt ${id} failed: ${JSON.stringify(resp)}`);
          const assistantEnd = await rpc.waitFor(
            (ev) =>
              ev.type === "message_end" &&
              (ev.message as Record<string, unknown> | undefined)?.role === "assistant" &&
              JSON.stringify(ev).includes(expectedText),
            `assistant message containing ${expectedText} for ${id}`,
            20_000,
          );
          assert(
            messageStopReason(assistantEnd.message as Record<string, unknown>) === "stop",
            `assistant ${id} did not stop cleanly: ${JSON.stringify(assistantEnd)}`,
          );
          await rpc.waitFor(
            (ev) => ev.type === "agent_end" && ev.aborted === false,
            `agent_end for ${id}`,
            20_000,
          );
          assert(
            mock.requests.length >= 1 && JSON.stringify(mock.requests[mock.requests.length - 1]).length > 0,
            `no request captured for ${id}`,
          );
          return expectedText;
        };

        await runPrompt("p1", "Read a.txt through Responses", "RESP_HANDOFF_STEP1_DONE");
        assert(mock.requests.length === 2, `expected 2 Responses requests, got ${mock.requests.length}`);
        assert(mock.requests[1].rawBody.includes('"call_id":"call_handoff_resp"'), "Responses tool call id not replayed");
        assert(mock.requests[1].rawBody.includes("ALPHA_FILE_CONTENT"), "Responses tool output missing");

        await setModel("m-oai", "s5-oai", "mock-model");
        await runPrompt("p2", "Completions handoff", "COMPLETIONS_HANDOFF_DONE");
        assert(mock.requests.length === 3, `expected 3 requests after Completions prompt, got ${mock.requests.length}`);
        const compMsgs = mock.requests[2].body.messages as Array<Record<string, any>>;
        const compAsst = compMsgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
        assert(compAsst?.tool_calls?.[0]?.id === "call_handoff_resp", `Completions handoff tool id lost: ${JSON.stringify(compAsst?.tool_calls)}`);
        const compTool = compMsgs.find((m) => m.role === "tool");
        assert(compTool?.tool_call_id === "call_handoff_resp" && String(compTool?.content).includes("ALPHA_FILE_CONTENT"), `Completions handoff tool result lost: ${JSON.stringify(compTool)}`);

        await setModel("m-gem", "s5-google", "gemini-2.5-flash");
        await runPrompt("p3", "Gemini handoff", "GEMINI_HANDOFF_DONE");
        assert(mock.requests.length === 4, `expected 4 requests after Gemini prompt, got ${mock.requests.length}`);
        const gemRaw = mock.requests[3].rawBody;
        assert(gemRaw.includes('"functionCall"') && gemRaw.includes('"name":"read"'), `Gemini handoff lost functionCall: ${gemRaw.slice(0, 1200)}`);
        assert(gemRaw.includes('"functionResponse"') && gemRaw.includes("ALPHA_FILE_CONTENT"), `Gemini handoff lost functionResponse: ${gemRaw.slice(0, 1200)}`);
        assert(gemRaw.includes("RESP_HANDOFF_STEP1_DONE") && gemRaw.includes("COMPLETIONS_HANDOFF_DONE"), "Gemini handoff lost prior assistant text");

        await setModel("m-mis", "s5-mistral", "mistral-effort");
        await runPrompt("p4", "Mistral handoff", "MISTRAL_HANDOFF_DONE");
        assert(mock.requests.length === 5, `expected 5 requests after Mistral prompt, got ${mock.requests.length}`);
        const misBody = mock.requests[4].body as Record<string, any>;
        const misMsgs = misBody.messages as Array<Record<string, any>>;
        const misAsst = misMsgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
        const normId = String(misAsst?.tool_calls?.[0]?.id ?? "");
        assert(/^[A-Za-z0-9]{9}$/.test(normId), `Mistral handoff normalized tool id invalid: ${normId}`);
        const misTool = misMsgs.find((m) => m.role === "tool");
        assert(misTool?.tool_call_id === normId, `Mistral handoff tool_call_id mismatch: ${JSON.stringify(misTool)}`);
        assert(String(misTool?.content).includes("ALPHA_FILE_CONTENT"), "Mistral handoff tool output missing");
        assert(mock.requests[4].rawBody.includes("GEMINI_HANDOFF_DONE"), "Mistral handoff lost prior assistant text");
        assert(mock.requests[4].rawBody.includes("COMPLETIONS_HANDOFF_DONE"), "Mistral handoff lost Completions assistant text");

        const code = await rpc.close();
        assert(code === 0, `rpc exited ${code}: stderr=${rpc.stderr}`);
        return `5 requests; tool id/output preserved across Responses->Completions->Gemini->Mistral (Mistral id=${normId})`;
      } finally {
        await rpc.close().catch(() => {});
      }
    });

    await runScenario("103. compaction summary wire honors maxTokensField max_completion_tokens vs max_tokens", async (env) => {
      mock.setTurns([
        { text: "COMPACT_SEED_ONE" },
        { text: "COMPACT_SUMMARY_ONE" },
        { text: "COMPACT_SEED_TWO" },
        { text: "COMPACT_SUMMARY_TWO" },
      ]);
      const runCompact = async (provider: string, model: string, promptId: string, compactId: string) => {
        const rpc = new RpcClient(
          bin,
          [
            ...BASE_FLAGS,
            "--provider", provider,
            "--model", model,
            "--mode", "rpc",
            "--session-dir", env.sessionsDir,
            "--tools", "none",
          ],
          env,
        );
        try {
          rpc.send({ id: promptId, type: "prompt", message: "Seed compaction message" });
          const p = await rpc.waitForResponse(promptId);
          assert(p.success === true, `seed prompt failed: ${JSON.stringify(p)}`);
          await rpc.waitFor((ev) => ev.type === "agent_end" && ev.aborted === false, `agent_end ${promptId}`, 15_000);
          rpc.send({ id: compactId, type: "compact", keepTail: 1 });
          const c = await rpc.waitForResponse(compactId);
          assert(c.success === true, `compact failed for ${provider}/${model}: ${JSON.stringify(c)}`);
          const code = await rpc.close();
          assert(code === 0, `rpc exited ${code}: ${rpc.stderr}`);
        } finally {
          await rpc.close().catch(() => {});
        }
      };

      await runCompact("s5-compat", "dev-max", "p1", "c1");
      assert(mock.requests.length === 2, `expected prompt+compact requests, got ${mock.requests.length}`);
      const maxComp = mock.requests[1].body as Record<string, any>;
      assert(maxComp.max_completion_tokens === 1024 && maxComp.max_tokens === undefined, `dev-max compaction max field=${JSON.stringify({ mc: maxComp.max_completion_tokens, mt: maxComp.max_tokens })}`);
      assert(maxComp.stream_options !== undefined, "dev-max compaction missing stream_options");

      await runCompact("s5-compat", "deepseek-style", "p2", "c2");
      assert(mock.requests.length === 4, `expected second prompt+compact requests, got ${mock.requests.length}`);
      const maxTok = mock.requests[3].body as Record<string, any>;
      assert(maxTok.max_tokens === 1024 && maxTok.max_completion_tokens === undefined, `deepseek compaction max field=${JSON.stringify({ mc: maxTok.max_completion_tokens, mt: maxTok.max_tokens })}`);
      assert(maxTok.stream_options === undefined, "deepseek-style should omit stream_options");
      return "compaction summary body honored max_completion_tokens vs max_tokens (1024)";
    });

    // Responses terminal events also carry usage and pricing metadata.
    for (const { label, response, factor } of [
      { label: "reported flex tier", response: { service_tier: "flex" }, factor: 0.5 },
      { label: "reported default tier", response: { service_tier: "default" }, factor: 1 },
      { label: "requested priority tier fallback", response: {}, factor: 2 },
    ]) {
      await runScenario(`104. Responses accounts for ${label}`, async (env) => {
        mock.setTurns([{ rawSse: [
          sseFrame({ type: "response.output_text.delta", delta: "Tier accounted" }),
          sseFrame({ type: "response.completed", response: {
            ...response,
            usage: {
              input_tokens: 165, output_tokens: 20, total_tokens: 185,
              input_tokens_details: { cached_tokens: 50, cache_write_tokens: 15 },
              output_tokens_details: { reasoning_tokens: 7 },
            },
          } }),
        ] }]);
        const res = await runMito(bin, modelArgs("s5-responses", "tier-model", ["--mode", "json", "Cost"]), env);
        assert(res.code === 0, res.stderr);
        assert(mock.requests[0].body.service_tier === "priority", "model samplingParams lost service_tier");
        const msg = lastAssistant(parseJsonLines(res.stdout));
        const usage = messageUsage(msg);
        assert(messageText(msg) === "Tier accounted" && usage.input === 100 && usage.output === 20
          && usage.cacheRead === 50 && usage.cacheWrite === 15 && usage.totalTokens === 185, JSON.stringify(usage));
        const cost = usage.cost as Record<string, number>;
        assert(Math.abs(cost.total - 0.000375 * factor) < 1e-10, `unexpected tier cost: ${JSON.stringify(cost)}`);
        return `usage preserved with ${factor}x cost`;
      });
    }

    for (const { label, output } of [
      { label: "max_output_tokens", output: "length" },
      { label: "content_filter", output: "error" },
      { label: "unknown incomplete reason", output: "error" },
    ]) {
      await runScenario(`105. Responses terminal status for ${label}`, async (env) => {
        mock.setTurns([{ rawSse: [
          sseFrame({ type: "response.output_item.added", item: { type: "message", phase: "final_answer" } }),
          sseFrame({ type: "response.output_text.delta", delta: "Partial answer" }),
          sseFrame({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: label } } }),
        ] }]);
        const res = await runMito(bin, modelArgs("s5-responses", "resp-model", ["--mode", "json", "Incomplete"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code === 1 && messageStopReason(msg) === output, JSON.stringify(msg));
        if (output === "error") assert(String(msg.errorMessage).includes(label), JSON.stringify(msg));
        return `finish reason ${output} after the provisional final answer`;
      });
    }

    await runScenario("106. Responses ignores malformed SSE but accepts a terminal frame at EOF", async (env) => {
      mock.setTurns([{ rawSse: [
        "data: {broken-json}\n\n",
        sseFrame({ type: "response.output_text.delta", delta: "Responses recovered" }),
        'data: {"type":"response.completed","response":{"id":"resp_eof","status":"completed"}}',
      ] }]);
      const res = await runMito(bin, modelArgs("s5-responses", "resp-model", ["--print", "Malformed SSE"]), env);
      assert(res.code === 0 && res.stdout.includes("Responses recovered"), `${res.stdout}\n${res.stderr}`);
      return "recovered past malformed JSON and flushed the terminal frame";
    });

    await runScenario("107. Responses empty SSE fails with a missing terminal event", async (env) => {
      mock.setTurns([{ rawSse: ["data: [DONE]\n\n"] }]);
      const res = await runMito(bin, modelArgs("s5-responses", "resp-model", ["--print", "Empty SSE"]), env);
      assert(res.code !== 0 && `${res.stdout}\n${res.stderr}`.includes("before a terminal response event"), res.stderr);
      assert(mock.requests.length === 1, "empty stream unexpectedly retried");
      return "empty stream produced a terminal error";
    });

    await runScenario("108. Completions usage-only trailer preserves cached usage and terminal length", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ choices: [{ delta: { content: "Partial completion" }, finish_reason: "length" }] }),
        sseFrame({ choices: [], usage: {
          prompt_tokens: 100, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 40 },
        } }),
        "data: [DONE]\n\n",
      ] }]);
      const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--mode", "json", "Usage trailer"]), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      const usage = messageUsage(msg);
      assert(res.code === 1 && messageStopReason(msg) === "length" && messageText(msg) === "Partial completion", JSON.stringify(msg));
      assert(usage.input === 60 && usage.cacheRead === 40 && usage.output === 15 && usage.totalTokens === 115, JSON.stringify(usage));
      return "trailer accounted for all 115 tokens";
    });

    for (const { model, sendKey } of [
      { model: "cache-disabled", sendKey: false },
      { model: "cache-short", sendKey: true },
    ]) {
      await runScenario(`109. Responses honors prompt cache key mode on ${model}`, async (env) => {
        mock.setTurns([{ text: "Cache configuration applied" }]);
        const res = await runMito(bin, modelArgs("s5-cache", model, ["--print", "Cache key"]), env);
        assert(res.code === 0 && res.stdout.includes("Cache configuration applied"), res.stderr);
        const req = mock.requests[0];
        assert(req.path === "/cache/v1/responses", req.path);
        assert((typeof req.body.prompt_cache_key === "string") === sendKey, req.rawBody);
        assert(req.headers["x-client-request-id"] === "configured-affinity", JSON.stringify(req.headers));
        assert(!("prompt_cache_retention" in req.body), "short cache sent long retention");
        return "model cache-key mode and configured affinity reached the wire";
      });
    }

    await runScenario("110. Azure Chat Completions keeps Azure wire compatibility when mapped to a deployment", async (env) => {
      mock.setTurns([{ text: "Azure Chat done" }]);
      const res = await runMito(bin, modelArgs("azure", "azure-chat", ["--thinking", "high", "--print", "Azure Chat"]), env, 20_000, {
        AZURE_OPENAI_BASE_URL: `${mock.origin}/actual-azure/v1?api-version=2025-01-01-preview`,
        AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "azure-chat=mapped-chat",
      });
      assert(res.code === 0 && res.stdout.includes("Azure Chat done"), res.stderr);
      const req = mock.requests[0];
      assert(req.path === "/actual-azure/v1/chat/completions" && req.query === "?api-version=2025-01-01-preview", `${req.path}${req.query}`);
      assert(req.body.model === "mapped-chat", req.rawBody);
      assert(req.headers.authorization === "Bearer az-loopback-key", JSON.stringify(req.headers));
      assert((req.body.messages as Array<{ role: string }>)[0].role === "system", req.rawBody);
      assert(req.body.reasoning_effort === "high" && !("thinking" in req.body) && !("prompt_cache_key" in req.body), req.rawBody);
      return "Azure base URL, bearer auth, system role, and deployment ID reached Chat Completions";
    });

    for (const provider of ["s5-responses", "azure"]) {
      await runScenario(`111. ${provider} replays separate reasoning summaries and matching tool output`, async (env) => {
        const model = provider === "azure" ? "gpt-6.1-terra" : "resp-model";
        const reasoning = ["first", "second"].flatMap((part, index) => [
          sseFrame({ type: "response.output_item.added", output_index: index, item: { type: "reasoning", id: `rs_${part}` } }),
          sseFrame({ type: "response.reasoning_summary_text.delta", output_index: index, item_id: `rs_${part}`, delta: `summary-${part}` }),
          sseFrame({ type: "response.output_item.done", output_index: index, item: {
            type: "reasoning", id: `rs_${part}`, summary: [{ type: "summary_text", text: `summary-${part}` }],
            ...(part === "first" ? { encrypted_content: "first-opaque" } : {}),
          } }),
        ]);
        mock.setTurns([{ rawSse: [
          ...reasoning,
          sseFrame({ type: "response.output_item.added", output_index: 2, item: { type: "function_call", id: "fc_read", call_id: "call_replay", name: "read", arguments: "" } }),
          sseFrame({ type: "response.output_item.done", output_index: 2, item: { type: "function_call", id: "fc_read", call_id: "call_replay", name: "read", arguments: '{"path":"a.txt"}' } }),
          sseFrame({ type: "response.completed", response: { output: [
            { type: "reasoning", id: "rs_second", encrypted_content: "second-opaque" },
            { type: "reasoning", id: "rs_first", encrypted_content: "must-not-overwrite" },
          ] } }),
        ] }, { text: "Replay done" }]);
        const res = await runMito(bin, modelArgs(provider, model, ["--mode", "json", "--tools", "read", "Replay"]), env, 20_000, {
          AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "gpt-6.1-terra=azure-replay",
        });
        assert(res.code === 0 && mock.requests.length === 2, `${res.stderr} requests=${mock.requests.length}`);
        const req = mock.requests[1];
        const input = req.body.input as Array<Record<string, unknown>>;
        const items = input.filter((entry) => entry.type === "reasoning");
        assert(items.length === 2 && items[0].encrypted_content === "first-opaque" && items[1].encrypted_content === "second-opaque", JSON.stringify(items));
        for (const [index, part] of ["first", "second"].entries()) {
          assert(JSON.stringify(items[index].summary) === JSON.stringify([{ type: "summary_text", text: `summary-${part}` }]), JSON.stringify(items));
        }
        const call = input.find((entry) => entry.type === "function_call");
        const output = input.find((entry) => entry.type === "function_call_output");
        assert(call?.call_id === "call_replay" && output?.call_id === call.call_id && String(output?.output).includes("ALPHA_FILE_CONTENT"), req.rawBody);
        if (provider === "azure") assert(req.body.model === "azure-replay", req.rawBody);
        return "terminal backfill matched item IDs and replay kept each summary with its own signature";
      });
    }

    for (const { label, signature, thought, replay } of [
      { label: "signed empty thinking", signature: "dGg=", thought: true, replay: true },
      { label: "signed empty text", signature: "dHg=", thought: false, replay: true },
      { label: "misaligned signature", signature: "abc", thought: true, replay: false },
      { label: "embedded padding", signature: "ab=c", thought: false, replay: false },
    ]) {
      await runScenario(`112. Gemini 3 tool replay handles ${label}`, async (env) => {
        mock.setTurns([{
          googleParts: [
            { text: "", ...(thought ? { thought: true } : {}), thoughtSignature: signature },
            { functionCall: { id: "g3_sig", name: "read", args: { path: "a.txt" } },
              ...(!replay ? { thoughtSignature: signature } : {}) },
          ],
        }, { text: "Signed replay done" }]);
        const res = await runMito(bin, modelArgs("s5-google", "gemini-3.5-flash", ["--tools", "read", "--print", "Gemini replay"]), env);
        assert(res.code === 0 && mock.requests.length === 2 && res.stdout.includes("Signed replay done"), res.stderr);
        const contents = mock.requests[1].body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        const parts = contents.find((content) => content.role === "model")?.parts ?? [];
        assert(parts.length === (replay ? 2 : 1), JSON.stringify(parts));
        assert(parts.some((part) => part.thoughtSignature === signature) === replay, JSON.stringify(parts));
        if (replay) assert(parts[0].text === "" && Boolean(parts[0].thought) === thought, JSON.stringify(parts));
        const response = contents.flatMap((content) => content.parts).find((part) => part.functionResponse)?.functionResponse as Record<string, unknown>;
        assert(response?.id === "g3_sig", JSON.stringify(contents));
        return "function result retained its ID and replay applied base64 validation";
      });
    }

    for (const { provider, model, reason } of [
      { provider: "s5-google", model: "gemini-2.5-flash", reason: "SAFETY" },
      { provider: "s5-google", model: "gemini-3.5-flash", reason: "RECITATION" },
      { provider: "google-vertex", model: "gemini-2.5-flash", reason: "SAFETY" },
      { provider: "google-vertex", model: "gemini-2.5-flash", reason: "RECITATION" },
    ]) {
      await runScenario(`113. ${provider} surfaces ${reason}`, async (env) => {
        mock.setTurns([{ finishReason: reason }]);
        const res = await runMito(bin, modelArgs(provider, model, ["--mode", "json", "Terminal reason"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code !== 0 && messageStopReason(msg) === "error" && String(msg.errorMessage).includes(reason), JSON.stringify(msg));
        assert(mock.requests.length === 1, "terminal provider reason was retried");
        if (provider === "google-vertex") {
          const req = mock.requests[0];
          assert(req.path === `/vertex/v1/models/${model}:streamGenerateContent` && req.query === "?alt=sse", req.path);
          assert(req.headers["x-goog-api-key"] === "vertex-loopback-key" && req.headers["x-vertex-route"] === "mock-vertex", JSON.stringify(req.headers));
        }
        return `preserved ${reason} on the selected API`;
      });
    }

    for (const model of ["gemini-2.5-flash", "gemini-3.5-flash"]) {
      await runScenario(`114. ${model} routes multiple image tool results to the right parts`, async (env) => {
        writeFileSync(join(env.cwd, "one.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
        writeFileSync(join(env.cwd, "two.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
        mock.setTurns([{
          toolCalls: [
            { id: "pic_a", name: "read", arguments: { path: "one.png" } },
            { id: "pic_b", name: "read", arguments: { path: "two.png" } },
          ],
        }, { text: "Images received" }]);
        const res = await runMito(bin, modelArgs("s5-google", model, ["--tools", "read", "--print", "Read images"]), env);
        assert(res.code === 0 && res.stdout.includes("Images received") && mock.requests.length === 2, res.stderr);
        const contents = mock.requests[1].body.contents as Array<{ parts: Array<Record<string, unknown>> }>;
        const responses = contents.filter((content) => content.parts.some((part) => part.functionResponse));
        if (model === "gemini-3.5-flash") {
          assert(responses.length === 1 && responses[0].parts.length === 2, JSON.stringify(responses));
          assert(responses[0].parts.every((part) => JSON.stringify(part.functionResponse).includes('"inlineData"')), JSON.stringify(responses));
        } else {
          assert(responses.length === 2 && responses.every((content) => !JSON.stringify(content).includes('"inlineData"')), JSON.stringify(responses));
          assert(contents.filter((content) => content.parts.some((part) => part.inlineData)).length === 2, JSON.stringify(contents));
        }
        return "both image results reached the wire in the model's expected format";
      });
    }

    await runScenario("115. Bedrock-compatible endpoint receives custom path and bearer headers", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Bedrock replied" } } }),
        sseFrame({ messageStop: { stopReason: "end_turn" } }),
      ] }]);
      const res = await runMito(bin, modelArgs("s5-bedrock", "us.mock-v1:0", ["--print", "Bedrock proxy"]), env);
      assert(res.code === 0 && res.stdout.includes("Bedrock replied"), `${res.stdout}\n${res.stderr}`);
      const req = mock.requests[0];
      assert(req.path === "/bedrock/model/us.mock-v1:0/converse-stream", req.path);
      assert(req.headers["x-bedrock-route"] === "mock-bedrock" && req.headers.authorization === "Bearer bedrock-loopback-key", JSON.stringify(req.headers));
      return "custom Bedrock proxy streamed through the production codec";
    });

    await runScenario("116. Groq uses rate-limit reset for exhausted tokens only", async (env) => {
      mock.setTurns([{
        httpStatus: 429,
        omitRetryAfter: true,
        httpHeaders: {
          "x-ratelimit-remaining-tokens": "0",
          "x-ratelimit-reset-tokens": "700ms",
          "x-ratelimit-remaining-requests": "5",
          "x-ratelimit-reset-requests": "15s",
        },
      }, { text: "Reset recovered" }]);
      const res = await runMito(bin, modelArgs("groq", "openai/gpt-oss-120b", ["--print", "Reset"]), env);
      assert(res.code === 0 && res.stdout.includes("Reset recovered") && mock.requests.length === 2, res.stderr);
      const delay = mock.requests[1].receivedAt - mock.requests[0].receivedAt;
      assert(delay >= 680 && delay < 2000, `wrong reset interval ${delay}ms`);
      return `retried after ${Math.round(delay)}ms`;
    }, { settingsRaw: retrySettings(1, 2000) });

    await runScenario("117. Cerebras retry budget counts attempts and uses bounded fallback jitter", async (env) => {
      mock.setTurns([{ httpStatus: 502 }, { httpStatus: 502 }, { text: "Budget exceeded" }]);
      const res = await runMito(bin, modelArgs("cerebras", "gpt-oss-120b", ["--print", "Budget"]), env);
      assert(res.code !== 0 && mock.requests.length === 2, `exit=${res.code} requests=${mock.requests.length}`);
      const delay = mock.requests[1].receivedAt - mock.requests[0].receivedAt;
      assert(delay >= 350 && delay <= 700, `wrong backoff interval ${delay}ms`);
      return `one retry after ${Math.round(delay)}ms, then provider error`;
    }, { settingsRaw: retrySettings(1, 2000) });

    await runScenario("118. OpenRouter aborts during server Retry-After and accepts a fresh prompt", async (env) => {
      mock.setTurns([{ httpStatus: 429, retryAfter: "5" }, { text: "FRESH_AFTER_BACKOFF" }]);
      const rpc = new RpcClient(bin, modelArgs("openrouter", "openai/gpt-4o", ["--mode", "rpc"]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "Try then wait" });
        assert((await rpc.waitForResponse("p1")).success === true, "prompt rejected");
        await waitUntil(() => mock.requests.length === 1, 2000, "initial request");
        rpc.send({ id: "abort", type: "abort" });
        assert((await rpc.waitForResponse("abort")).success === true, "abort rejected");
        const end = await rpc.waitFor((event) => event.type === "agent_end", "aborted turn", 2000);
        assert(end.aborted === true && mock.requests.length === 1, JSON.stringify(end));
        rpc.send({ id: "p2", type: "prompt", message: "Fresh request" });
        assert((await rpc.waitForResponse("p2")).success === true, "fresh prompt rejected");
        const next = await rpc.waitFor((event) => event.type === "agent_end", "fresh turn", 2000);
        assert(next.aborted === false && JSON.stringify(next).includes("FRESH_AFTER_BACKOFF"), JSON.stringify(next));
        return "backoff cancelled before the retry and the next turn completed";
      } finally {
        await rpc.close();
      }
    }, { settingsRaw: retrySettings(2, 6000) });

    await runScenario("119. xAI aborts a Responses stream and keeps the next turn usable", async (env) => {
      return abortThenFollowUpRpcScenario(env, "xai", "grok-4.5", {
        slowChunks: 50, slowDelayMs: 100, slowTextPrefix: "slow",
      });
    });

    for (const { model, long } of [
      { model: "cache-long", long: true },
      { model: "cache-short", long: false },
    ]) {
      await runScenario(`120. Responses applies environment long retention to ${model} when supported`, async (env) => {
        mock.setTurns([{ text: "Cache retention applied" }]);
        const res = await runMito(bin, modelArgs("s5-cache", model, ["--print", "Long retention"]), env, 20_000, {
          PI_CACHE_RETENTION: "long",
        });
        assert(res.code === 0 && res.stdout.includes("Cache retention applied"), res.stderr);
        const body = mock.requests[0].body;
        assert((body.prompt_cache_retention === "24h") === long, JSON.stringify(body));
        assert(typeof body.prompt_cache_key === "string", "long retention discarded the cache key");
        return long ? "24h retention with a cache key" : "cache key only for a short-retention model";
      });
    }

    await runScenario("121. Completions empty SSE reports a missing finish reason", async (env) => {
      mock.setTurns([{ rawSse: [] }]);
      const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "Empty stream"]), env);
      assert(res.code !== 0 && `${res.stdout}\n${res.stderr}`.includes("without finish_reason"), res.stderr);
      return "empty Completions stream produced a terminal error";
    });

    await runScenario("122. A server HTTP-date Retry-After still obeys the maximum delay", async (env) => {
      mock.setTurns([{ httpStatus: 429, retryAfter: new Date(Date.now() + 5_000).toUTCString() }]);
      const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--print", "Date timeout"]), env);
      assert(res.code !== 0 && mock.requests.length === 1, `exit=${res.code} requests=${mock.requests.length}`);
      const error = `${res.stdout}\n${res.stderr}`;
      assert(/Server requested [345]s retry delay \(max: 1s\)/.test(error), error);
      return "retry was refused before opening another request";
    }, { settingsRaw: retrySettings(2, 1000) });

    for (const { count, error } of [
      { count: 1, error: "unfinished tool call" },
      { count: 2, error: "parallel tool calls without output_index" },
    ]) {
      await runScenario(`123. Responses refuses to execute ${error}`, async (env) => {
        const calls = Array.from({ length: count }, (_, index) => ({
          type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name: "read",
          arguments: JSON.stringify({ path: "secret.txt" }),
        }));
        mock.setTurns([{ rawSse: [
          ...calls.map((item) => sseFrame({ type: "response.output_item.added", item })),
          ...(count > 1 ? calls.map((item) => sseFrame({ type: "response.output_item.done", item })) : []),
          sseFrame({ type: "response.completed" }),
        ] }]);
        const res = await runMito(bin, modelArgs("s5-responses", "resp-model", ["--mode", "json", "--tools", "read", "Read"]), env);
        const events = parseJsonLines(res.stdout);
        assert(res.code !== 0 && String(lastAssistant(events).errorMessage).includes(error), `${res.stdout}\n${res.stderr}`);
        assert(toolExecutions(events).starts.size === 0 && mock.requests.length === 1, "unconfirmed tool call was executed");
        return "provider stream failed before any tool execution";
      });
    }

    await runScenario("124. Copilot to Completions handoff keeps long composite tool IDs distinct", async (env) => {
      const calls = ["a", "b"].map((suffix) => ({
        type: "function_call", id: `fc_${"A".repeat(80)}_${suffix}`, call_id: "call_shared",
        name: "read", arguments: JSON.stringify({ path: `${suffix}.txt` }),
      }));
      mock.setTurns([{ rawSse: [
        ...calls.map((item, output_index) => sseFrame({ type: "response.output_item.added", output_index, item })),
        ...calls.map((item, output_index) => sseFrame({ type: "response.output_item.done", output_index, item })),
        sseFrame({ type: "response.completed" }),
      ] }, { text: "Both read" }, { text: "Handoff done" }]);
      const rpc = new RpcClient(bin, modelArgs("github-copilot", "gpt-5.4", ["--mode", "rpc", "--tools", "read"]), env);
      try {
        rpc.send({ id: "first", type: "prompt", message: "Read both files" });
        assert((await rpc.waitForResponse("first")).success === true, "initial prompt rejected");
        const read = await rpc.waitFor((event) => event.type === "agent_end", "read completed");
        assert(JSON.stringify(read).includes("Both read") && mock.requests.length === 2, JSON.stringify(read));
        rpc.send({ id: "model", type: "set_model", provider: "s5-oai", modelId: "mock-model" });
        assert((await rpc.waitForResponse("model")).success === true, "handoff model rejected");
        rpc.send({ id: "second", type: "prompt", message: "Use results" });
        assert((await rpc.waitForResponse("second")).success === true, "handoff prompt rejected");
        const handoff = await rpc.waitFor((event) => event.type === "agent_end", "handoff completed");
        assert(JSON.stringify(handoff).includes("Handoff done"), JSON.stringify(handoff));
        const req = mock.requests[2];
        const messages = req.body.messages as Array<{
          role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string; content?: unknown;
        }>;
        const ids = messages.flatMap((message) => message.tool_calls ?? []).map((call) => call.id);
        assert(ids.length === 2 && new Set(ids).size === 2 && ids.every((id) => /^[A-Za-z0-9_-]{1,40}$/.test(id)), req.rawBody);
        const outputs = messages.filter((message) => message.role === "tool");
        assert(outputs[0]?.tool_call_id === ids[0] && String(outputs[0].content).includes("ALPHA_FILE_CONTENT"), req.rawBody);
        assert(outputs[1]?.tool_call_id === ids[1] && String(outputs[1].content).includes("BETA_FILE_CONTENT"), req.rawBody);
        return "each bounded call ID matched its own tool output after the handoff";
      } finally {
        await rpc.close();
      }
    });

    for (const role of ["developer", "system"]) {
      await runScenario(`125. Responses honors the configured ${role} instruction role`, async (env) => {
        mock.setTurns([{ text: "Instruction received" }]);
        const res = await runMito(bin, modelArgs("s5-responses", `resp-${role}`, [
          ...sysTextArg("Use the configured instruction role."), "--print", "Role check",
        ]), env);
        assert(res.code === 0 && res.stdout.includes("Instruction received"), res.stderr);
        const req = mock.requests[0];
        const first = (req.body.input as Array<Record<string, unknown>>)[0];
        assert(first.role === role && String(first.content).includes("Use the configured instruction role."), JSON.stringify(first));
        assert(!("instructions" in req.body), "request duplicated the system prompt");
        return `explicit ${role} role reached the Responses input`;
      });
    }

    const codexArgs = (prompt: string, extra: string[] = [], model = "gpt-5.5") =>
      modelArgs("s5-codex", model, ["--mode", "json", ...extra, prompt]);
    await runScenario("126. Codex sends the account, affinity and developer instructions over SSE", async (env) => {
      mock.setTurns([{ text: ["Hello", " Codex"], usage: { input: 8, output: 3, cacheRead: 4 } }]);
      const res = await runMito(bin, codexArgs("Hello", sysTextArg("Be concise.")), env);
      assert(res.code === 0 && mock.requests.length === 1, res.stderr);
      const req = mock.requests[0];
      assert(req.path === "/backend-api/codex/responses", req.path);
      assert(req.headers.authorization === `Bearer ${CODEX_TOKEN}` && !req.headers["x-api-key"], JSON.stringify(req.headers));
      assert(req.headers["chatgpt-account-id"] === "phase-four-account" &&
        req.headers["openai-beta"] === "responses=experimental" && req.headers.originator === "pi" &&
        req.headers.accept === "text/event-stream", JSON.stringify(req.headers));
      const input = req.body.input as Array<Record<string, unknown>>;
      assert(input[0].role === "developer" && String(input[0].content).includes("Be concise."), req.rawBody);
      assert(!("instructions" in req.body), req.rawBody);
      const key = req.body.prompt_cache_key;
      assert(typeof key === "string" && key.length > 0 &&
        req.headers["session-id"] === key && req.headers["x-client-request-id"] === key, req.rawBody);
      const events = parseJsonLines(res.stdout);
      const usage = messageUsage(lastAssistant(events));
      assert(textDeltas(events) === "Hello Codex" && usage.input === 8 &&
        usage.output === 3 && usage.cacheRead === 4 && usage.totalTokens === 15, JSON.stringify(usage));
      return "wire identity, instruction role, content deltas and cached usage verified";
    });

    await runScenario("127. Codex honors model identity header overrides", async (env) => {
      mock.setTurns([{ text: "Identity verified" }]);
      const res = await runMito(bin, codexArgs("Who is the client?", sysTextArg("Identify the client."), "codex-headers"), env);
      assert(res.code === 0 && messageText(lastAssistant(parseJsonLines(res.stdout))) === "Identity verified", res.stderr);
      const { headers, body } = mock.requests[0];
      assert(headers.originator === "test-client" && headers["user-agent"] === "mito-e2e/1", JSON.stringify(headers));
      assert(!("prompt_cache_key" in body), JSON.stringify(body));
      const instruction = (body.input as Array<Record<string, unknown>>)[0];
      assert(instruction.role === "system" && String(instruction.content).includes("Identify the client."), JSON.stringify(instruction));
      return "both model headers reached the server and the disabled cache key stayed unset";
    });

    for (const [requested, expected] of [["minimal", "low"], ["xhigh", "xhigh"]]) {
      await runScenario(`128. Codex maps ${requested} reasoning to ${expected}`, async (env) => {
        mock.setTurns([{ text: "Answer", reasoning: ["Plan", " complete"], usage: { output: 8, reasoning: 3 } }]);
        const res = await runMito(bin, codexArgs("Think", ["--thinking", requested]), env);
        const events = parseJsonLines(res.stdout);
        const req = mock.requests[0];
        assert(res.code === 0 && (req.body.reasoning as Record<string, unknown>)?.effort === expected, req.rawBody);
        const usage = messageUsage(lastAssistant(events));
        assert(thinkingDeltas(events) === "Plan complete" && usage.output === 8 &&
          usage.totalTokens === 20, JSON.stringify(usage));
        return "request effort, reasoning deltas and usage verified";
      });
    }

    await runScenario("129. Codex streams a tool call and replays encrypted reasoning", async (env) => {
      mock.setTurns([
        { reasoning: "Read a file", reasoningEncrypted: "encrypted-replay",
          toolCalls: [{ id: "codex_read", name: "read", arguments: { path: "a.txt" }, chunks: ['{"path":', '"a.txt"}'] }] },
        { text: "Read complete" },
      ]);
      const res = await runMito(bin, codexArgs("Read a.txt", ["--tools", "read", "--thinking", "low"]), env);
      const events = parseJsonLines(res.stdout);
      assert(res.code === 0 && messageText(lastAssistant(events)) === "Read complete" && mock.requests.length === 2, res.stderr);
      const input = mock.requests[1].body.input as Array<Record<string, unknown>>;
      assert(input.some((item) => item.type === "reasoning" && item.encrypted_content === "encrypted-replay"), JSON.stringify(input));
      assert(input.some((item) => item.type === "function_call_output" &&
        item.call_id === "codex_read" && String(item.output).includes("ALPHA_FILE_CONTENT")), JSON.stringify(input));
      return "split arguments executed once and the tool output matched its call";
    });

    const responseEnd = (status: string, details: Record<string, unknown> = {}) => ({
      type: `response.${status}`, response: { id: "codex_terminal", status, ...details },
    });
    for (const status of ["completed", "incomplete"]) {
      for (const ending of ["open stream", "bare EOF"]) {
        await runScenario(`130. Codex handles ${status} with ${ending}`, async (env) => {
          const terminal = responseEnd(status, { incomplete_details: { reason: "max_output_tokens" } });
          mock.setTurns([{ rawSse: [
            sseFrame({ type: "response.output_text.delta", delta: "Available text" }),
            ending === "bare EOF" ? `data: ${JSON.stringify(terminal)}` : sseFrame(terminal),
          ], holdStreamMs: ending === "open stream" ? 5_000 : undefined }]);
          const res = await runMito(bin, codexArgs("Terminal event"), env, 3_000);
          const msg = lastAssistant(parseJsonLines(res.stdout));
          assert(messageText(msg) === "Available text" &&
            messageStopReason(msg) === (status === "completed" ? "stop" : "length"), JSON.stringify(msg));
          return "terminal event finalized the visible answer";
        });
      }
    }

    for (const status of [429, 503]) {
      await runScenario(`131. Codex refuses a ${status} retry beyond the delay cap`, async (env) => {
        mock.setTurns([{ httpStatus: status, retryAfter: "5" }]);
        const res = await runMito(bin, codexArgs("Delay cap"), env);
        assert(res.code !== 0 && mock.requests.length === 1 &&
          `${res.stdout}\n${res.stderr}`.includes("Server requested 5s retry delay (max: 1s)"), res.stdout);
        return "retry rejected before a second request";
      }, { settingsRaw: retrySettings(2, 1_000) });
    }

    await runScenario("132. Codex retries using Retry-After-Ms ahead of Retry-After", async (env) => {
      mock.setTurns([{ httpStatus: 429, retryAfter: "5", retryAfterMs: "15" }, { text: "Recovered" }]);
      const res = await runMito(bin, codexArgs("Retry"), env);
      assert(res.code === 0 && mock.requests.length === 2 &&
        messageText(lastAssistant(parseJsonLines(res.stdout))) === "Recovered", res.stderr);
      return "the millisecond header took precedence and the retry completed";
    }, { settingsRaw: retrySettings(1, 1_000) });

    await runScenario("133. Codex reports the provider's in-stream failure", async (env) => {
      mock.setTurns([{ rawSse: [sseFrame(responseEnd("failed", {
        error: { code: "invalid_request_error", message: "Codex rejected the message" },
      }))] }]);
      const res = await runMito(bin, codexArgs("Fail"), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code !== 0 && messageStopReason(msg) === "error" &&
        String(msg.errorMessage).includes("Codex rejected the message"), JSON.stringify(msg));
      return "failure text survived the Responses codec";
    });

    const interactionsArgs = (prompt: string, extra: string[] = []) =>
      modelArgs("s5-interactions", "gemini-4-hydrogen", ["--mode", "json", ...extra, prompt]);
    const interactionFrame = (event_type: string, payload: Record<string, unknown> = {}) =>
      `event: ${event_type}\n${sseFrame({ event_type, ...payload })}`;
    const interactionStart = (index: number, type: string, fields: Record<string, unknown> = {}) =>
      interactionFrame("step.start", { index, step: { type, ...fields } });
    const interactionDelta = (index: number, type: string, fields: Record<string, unknown>) =>
      interactionFrame("step.delta", { index, delta: { type, ...fields } });
    const interactionStop = (index: number) => interactionFrame("step.stop", { index });
    const interactionEnd = (status: string, fields: Record<string, unknown> = {}) =>
      interactionFrame("interaction.completed", { interaction: { status, id: "int_loopback", ...fields } });
    const interactionText = (text: string) => [
      interactionStart(0, "model_output"),
      interactionDelta(0, "text", { text }),
      interactionStop(0),
    ];
    const interactionAnswer = (text: string) => ({
      rawSse: [...interactionText(text), interactionEnd("completed")],
    });

    await runScenario("134. Google Interactions streams signed thoughts, usage and a tool round trip", async (env) => {
      mock.setTurns([{ rawSse: [
        interactionStart(0, "thought"),
        interactionDelta(0, "thought_summary", { content: { type: "text", text: "Need the file." } }),
        interactionDelta(0, "thought_signature", { signature: "c2" }),
        interactionDelta(0, "thought_signature", { signature: "ln" }),
        interactionStop(0),
        interactionStart(1, "function_call", { id: "g_read", name: "read" }),
        interactionDelta(1, "arguments_delta", { arguments: '{"path":' }),
        interactionDelta(1, "arguments_delta", { arguments: '"a.txt"}' }),
        interactionStop(1),
        interactionEnd("requires_action", { usage: {
          total_input_tokens: 114, total_cached_tokens: 10, total_output_tokens: 26,
          total_thought_tokens: 44, total_tokens: 184,
        } }),
      ] }, interactionAnswer("File read")]);
      const res = await runMito(bin, interactionsArgs("Read a.txt", ["--tools", "read", "--thinking", "minimal",
        ...sysTextArg("Be brief.")]), env);
      const events = parseJsonLines(res.stdout);
      const msgs = assistantMessages(events);
      assert(res.code === 0 && mock.requests.length === 2 && messageText(lastAssistant(events)) === "File read", res.stderr);
      const first = mock.requests[0];
      assert(first.path === "/v1beta/interactions:createPerUserQuota" &&
        first.headers.authorization === "Bearer ultra-loopback-token", JSON.stringify(first));
      assert(first.body.store === false && first.body.stream === true &&
        (first.body.generation_config as Record<string, unknown>)?.thinking_level === "low" &&
        !JSON.stringify(first.body.generation_config).includes("temperature") &&
        String(first.body.system_instruction).includes("Be brief."), first.rawBody);
      assert((first.body.input as Array<Record<string, unknown>>)[0].type === "user_input", first.rawBody);
      const usage = messageUsage(msgs[0]);
      assert(messageStopReason(msgs[0]) === "toolUse" && usage.input === 104 && usage.output === 70 &&
        usage.cacheRead === 10 && usage.totalTokens === 184, JSON.stringify(msgs[0]));
      assert(thinkingDeltas(events) === "Need the file.", res.stdout);
      const replay = mock.requests[1].body.input as Array<Record<string, unknown>>;
      const thought = replay.findIndex((step) => step.type === "thought" && step.signature === "c2ln");
      const tool = replay.findIndex((step) => step.type === "function_call" && step.id === "g_read");
      assert(thought >= 0 && thought < tool && replay[tool + 1]?.type === "function_result" &&
        replay[tool + 1]?.call_id === "g_read" && String(replay[tool + 1]?.result).includes("ALPHA_FILE_CONTENT"),
        JSON.stringify(replay));
      return "incremental events, summed usage and signed same-model replay verified";
    });

    for (const [status, stop] of [["completed", "stop"], ["incomplete", "length"], ["failed", "error"]]) {
      await runScenario(`135. Google Interactions maps ${status} while the body stays open`, async (env) => {
        mock.setTurns([{ rawSse: [...interactionText("Partial answer"), interactionEnd(status)], holdStreamMs: 5_000 }]);
        const res = await runMito(bin, interactionsArgs("Status"), env, 3_000);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(messageStopReason(msg) === stop && messageText(msg) === "Partial answer", JSON.stringify(msg));
        return `terminal reason ${stop} arrived without waiting for EOF`;
      });
    }

    for (const [label, frames, error] of [
      ["missing completion", interactionText("Tentative"), "ended before interaction.completed"],
      ["provider error", [interactionFrame("error", { error: { message: "Interaction provider rejected this request" } })], "Interaction provider rejected this request"],
      ["unfinished tool call", [
        interactionStart(0, "function_call", { id: "unsafe_partial", name: "read" }),
        interactionDelta(0, "arguments_delta", { arguments: '{"path":"secret.txt"}' }),
        interactionEnd("requires_action"),
      ], "unfinished tool call"],
    ] as const) {
      await runScenario(`136. Google Interactions rejects ${label}`, async (env) => {
        mock.setTurns([{ rawSse: [...frames] }]);
        const res = await runMito(bin, interactionsArgs("Broken stream", ["--tools", "read"]), env);
        const events = parseJsonLines(res.stdout);
        const msg = lastAssistant(events);
        const errorMatches = label === "provider error" ? msg.errorMessage === error : String(msg.errorMessage).includes(error);
        assert(res.code !== 0 && errorMatches &&
          toolExecutions(events).starts.size === 0 && mock.requests.length === 1, JSON.stringify(msg));
        return "error surfaced before any tool ran";
      });
    }

    for (const { status, message, expected, retryAfter } of [
      { status: 429, message: "You've reached your monthly Google AI Ultra allowance.", expected: "Resets in 10m", retryAfter: "600" },
      { status: 429, message: "Please upgrade your tier", expected: "not available on the Google AI Ultra plan" },
      { status: 401, message: "Expired token", expected: "Please sign in again." },
      { status: 403, message: "Request had insufficient authentication scopes.", expected: "Please sign in again." },
      { status: 403, message: "Denied by account plan", expected: "does not have an eligible Google AI Ultra plan" },
    ]) {
      await runScenario(`137. Google Interactions explains ${message}`, async (env) => {
        mock.setTurns([{ httpStatus: status, retryAfter, omitRetryAfter: true,
          httpBody: JSON.stringify(status === 401 ? [{ code: 401, message }] : { error: { message } }) }]);
        const res = await runMito(bin, interactionsArgs("Denied"), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code !== 0 && mock.requests.length === 1 && String(msg.errorMessage).includes(expected), JSON.stringify(msg));
        return "the classified provider error reached the assistant without a provider retry";
      }, { settingsRaw: retrySettings(2, 1_000) });
    }

    await runScenario("138. Google Interactions retries a per-minute quota response", async (env) => {
      mock.setTurns([{ httpStatus: 429, retryAfter: "0.025", httpBody: '{"error":{"message":"Requests per minute exceeded"}}' },
        interactionAnswer("Quota retry succeeded")]);
      const res = await runMito(bin, interactionsArgs("Retry"), env);
      assert(res.code === 0 && mock.requests.length === 2 &&
        messageText(lastAssistant(parseJsonLines(res.stdout))) === "Quota retry succeeded", res.stderr);
      return "temporary quota error retried through the same endpoint";
    }, { settingsRaw: retrySettings(1, 1_000) });

    await runScenario("139. llama.cpp reports the server context overflow text", async (env) => {
      const error = "the request exceeds the available context size, try increasing it";
      mock.setTurns([{ httpStatus: 400, httpBody: JSON.stringify({ error: { message: error, type: "exceed_context_size_error" } }) }]);
      const res = await runMito(bin, modelArgs("llama.cpp", "local-llama", ["--mode", "json", "Overflow"]), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code !== 0 && mock.requests.length === 1 && msg.provider === "llama.cpp" &&
        !mock.requests[0].headers.authorization && String(msg.errorMessage).includes(error), JSON.stringify(msg));
      return "the unauthenticated local endpoint's overflow error reached the assistant";
    });

    const timeoutSettings = JSON.stringify({
      retry: { enabled: false, provider: { maxRetries: 0, timeoutMs: 150 } },
      autoCompact: false,
      cacheWarming: "off",
    });
    for (const { name, args } of [
      { name: "Codex", args: codexArgs },
      { name: "Google", args: interactionsArgs },
    ]) {
      await runScenario(`140. ${name} rejects a delayed response header`, async (env) => {
        mock.setTurns([{ ...interactionAnswer("Too late"), headerDelayMs: 1_000 }]);
        const res = await runMito(bin, args("Delay the headers"), env);
        const error = String(lastAssistant(parseJsonLines(res.stdout)).errorMessage);
        assert(res.code !== 0 && mock.requests.length === 1 &&
          error.includes("response headers timed out after 150ms"), error);
        return "the provider settings applied a real response-header deadline";
      }, { settingsRaw: timeoutSettings });
    }

    await runScenario("140a. Codex distinguishes a header timeout from caller cancellation", async (env) => {
      const headers = Promise.withResolvers<void>();
      mock.setTurns([{ headerGate: headers.promise, text: "Unexpected reply" }]);
      try {
        const res = await runMito(bin, codexArgs("Stall before headers"), env);
        const message = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code !== 0 && mock.requests.length === 1 && messageStopReason(message) === "error" &&
          String(message.errorMessage).includes("response headers timed out after 150ms"), JSON.stringify(message));
      } finally {
        headers.resolve();
      }

      const pending = Promise.withResolvers<void>();
      mock.reset();
      mock.setTurns([{ headerGate: pending.promise, text: "Unexpected reply" }]);
      writeFileSync(env.settingsJsonPath, JSON.stringify({
        ...JSON.parse(timeoutSettings),
        retry: { enabled: false, provider: { maxRetries: 0, timeoutMs: 10_000 } },
      }));
      const rpc = new RpcClient(bin, modelArgs("s5-codex", "gpt-5.5", ["--mode", "rpc"]), env);
      try {
        rpc.send({ id: "timeout-prompt", type: "prompt", message: "Cancel before headers" });
        assert((await rpc.waitForResponse("timeout-prompt")).success === true, "prompt rejected");
        await waitUntil(() => mock.requests.length === 1, 5_000, "request awaiting headers");
        rpc.send({ id: "timeout-abort", type: "abort" });
        assert((await rpc.waitForResponse("timeout-abort")).success === true, "abort rejected");
        const end = await rpc.waitFor((ev) => ev.type === "agent_end", "aborted turn");
        assert(end.aborted === true && !JSON.stringify(end).includes("headers timed out"), JSON.stringify(end));
        return "the same stalled response produced a timeout error or an aborted turn";
      } finally {
        pending.resolve();
        await rpc.close();
      }
    }, { settingsRaw: timeoutSettings });

    await runScenario("140b. Codex starts a new header deadline after retry backoff", async (env) => {
      mock.setTurns([
        { httpStatus: 500, retryAfterMs: "1500" },
        { text: "Retry received a fresh deadline" },
      ]);
      const res = await runMito(bin, codexArgs("Retry after backoff"), env);
      const message = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code === 0 && messageStopReason(message) === "stop" &&
        messageText(message) === "Retry received a fresh deadline", JSON.stringify(message));
      assert(mock.requests.length === 2 && mock.requests[0].rawBody === mock.requests[1].rawBody,
        "expected one retry with the original request body");
      const delay = mock.requests[1].receivedAt - mock.requests[0].receivedAt;
      assert(delay >= 1000, `expected at least 1000ms between requests, got ${delay}ms`);
      return `the provider replied after a ${Math.round(delay)}ms retry delay`;
    }, { settingsRaw: JSON.stringify({
      ...JSON.parse(timeoutSettings),
      retry: { enabled: false, provider: { maxRetries: 1, maxRetryDelayMs: 2_000, timeoutMs: 750 } },
    }) });

    await runScenario("141. Google Interactions keeps streaming after the header deadline", async (env) => {
      mock.setTurns([{ ...interactionAnswer("Slow but valid"), frameDelayMs: 200 }]);
      const res = await runMito(bin, interactionsArgs("Slow body"), env);
      assert(res.code === 0 && messageText(lastAssistant(parseJsonLines(res.stdout))) === "Slow but valid", res.stderr);
      return "successful headers cleared the configured request timer";
    }, { settingsRaw: timeoutSettings });

    await runScenario("142. Codex aborts an active SSE body and starts a fresh turn", async (env) => {
      return abortThenFollowUpRpcScenario(env, "s5-codex", "gpt-5.5", {
        slowChunks: 50, slowDelayMs: 100, slowTextPrefix: "codex-slow",
      });
    });

    await runScenario("143. Model runtime selects the built-in Google Interactions model", async (env) => {
      const config = defaultModelsConfig(mock.origin);
      Object.assign(config.providers, {
        "google-ai-ultra": { baseUrl: `${mock.origin}/v1beta`, apiKey: "ultra-local" },
      });
      writeFileSync(env.modelsJsonPath, JSON.stringify(config));
      mock.setTurns([interactionAnswer("Catalog model selected")]);
      const res = await runMito(bin, modelArgs("google-ai-ultra", "gemini-4-hydrogen", ["--mode", "json", "Catalog model"]), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code === 0 && msg.api === "google-interactions" &&
        msg.provider === "google-ai-ultra" && msg.model === "gemini-4-hydrogen" &&
        messageText(msg) === "Catalog model selected", JSON.stringify(msg));
      assert(mock.requests[0].protocol === "interactions" &&
        mock.requests[0].headers.authorization === "Bearer ultra-local", mock.requests[0].rawBody);
      return "the model registry selected the Interactions codec and configured credentials";
    });

    await runScenario("144. Google handoff replays cross-model thinking as unsigned text", async (env) => {
      mock.setTurns([
        { googleParts: [
          { thought: true, thoughtSignature: "c2ln", text: "Source reasoning" },
          { text: "Source reply" },
        ] },
        { text: "Handoff completed" },
      ]);
      const rpc = new RpcClient(bin, modelArgs("s5-google", "gemini-2.5-flash", ["--mode", "rpc"]), env);
      try {
        rpc.send({ id: "source", type: "prompt", message: "Start" });
        assert((await rpc.waitForResponse("source")).success === true, "source prompt rejected");
        assert(JSON.stringify(await rpc.waitFor((ev) => ev.type === "agent_end", "source end")).includes("Source reply"), "source reply missing");
        rpc.send({ id: "model", type: "set_model", provider: "s5-google", modelId: "gemini-3.5-flash" });
        assert((await rpc.waitForResponse("model")).success === true, "handoff model rejected");
        rpc.send({ id: "target", type: "prompt", message: "Continue" });
        assert((await rpc.waitForResponse("target")).success === true, "handoff prompt rejected");
        assert(JSON.stringify(await rpc.waitFor((ev) => ev.type === "agent_end", "target end")).includes("Handoff completed"), "target reply missing");
        const req = mock.requests[1];
        const contents = req.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        const part = contents.find((entry) => entry.role === "model")?.parts.find((item) => item.text === "Source reasoning");
        assert(part && !("thought" in part) && !("thoughtSignature" in part), req.rawBody);
        return "visible reasoning survived the model switch without reusing the prior signature";
      } finally {
        await rpc.close();
      }
    });

    await runScenario("145. Codex keeps streaming after a mid-reasoning pause", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ type: "response.reasoning_summary_text.delta", delta: "Start reasoning." }),
        sseFrame({ type: "response.reasoning_summary_text.delta", delta: " Continue reasoning." }),
        sseFrame({ type: "response.output_text.delta", delta: "Slow Codex reply" }),
        sseFrame(responseEnd("completed")),
      ], frameDelayMs: 300 }]);
      const res = await runMito(bin, codexArgs("Pause while reasoning", ["--thinking", "low"]), env);
      const events = parseJsonLines(res.stdout);
      const msg = lastAssistant(events);
      assert(res.code === 0 && mock.requests.length === 1 && messageStopReason(msg) === "stop" &&
        messageText(msg) === "Slow Codex reply" &&
        thinkingDeltas(events) === "Start reasoning. Continue reasoning.", JSON.stringify(msg));
      return "Codex finished after a 300ms pause with a 150ms header timeout";
    }, { settingsRaw: timeoutSettings });

    // Override only the endpoint. Keep the model catalog, capabilities and credential lookup live.
    const routed = (provider: string) => ({
      modelsRaw: JSON.stringify({ providers: { [provider]: { baseUrl: mock.origin + "/v1" } } }),
    });
    for (const [provider, planKey, sharedKey] of [
      ["qwen-token-plan", "QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
      ["qwen-token-plan-cn", "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
      ["qwen-token-plan-individual", "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
      ["qwen-token-plan-individual-cn", "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
    ]) {
      for (const [id, level, effort, budget] of [
        ["qwen3.8-max", "xhigh", "xhigh", undefined],
        ["qwen3.8-flash", "off", undefined, undefined],
        ["qwen3.7-plus", "medium", undefined, 8192],
        ["glm-5.2", "high", "high", undefined],
        ["deepseek-v4-pro", "max", "max", undefined],
      ] as const) {
        await runScenario(`146. ${provider}/${id} ${level}`, async (env) => {
          mock.setTurns([{ text: "PLAN_OK" }]);
          env.env[sharedKey] = "shared";
          if (level !== "off") env.env[planKey] = "plan";
          const res = await runMito(bin, modelArgs(provider, id, ["--thinking", level, "--print", "Plan"]), env);
          assert(res.code === 0 && res.stdout.includes("PLAN_OK") && mock.requests.length === 1, res.stderr || res.stdout);
          const req = mock.requests[0];
          assert(req.path === "/v1/chat/completions" && req.body.model === id, req.rawBody);
          assert(req.headers.authorization === (level === "off" ? "Bearer shared" : "Bearer plan"), "wrong plan key");
          assert(req.body.enable_thinking === (level !== "off") && !("thinking" in req.body)
            && req.body.reasoning_effort === effort && req.body.thinking_budget === budget, req.rawBody);
          return "plan key, toggle, effort and budget verified";
        }, routed(provider));
      }
    }

    for (const [provider, id, requested, expected] of [
      ["openai", "gpt-5.5-pro", "low", "medium"],
      ["openai", "gpt-6.2-sol", "max", "max"],
      ["openai", "gpt-6.1-terra", "minimal", "low"],
      ["azure", "gpt-6.3-astra", "max", "max"],
      ["azure", "gpt-6-luna", "xhigh", "xhigh"],
      ["openrouter", "openai/gpt-5.5-pro", "minimal", "medium"],
      ["openrouter", "deepseek/deepseek-v4-flash", "low", "high"],
      ["openrouter", "deepseek/deepseek-v4.1-flash", "xhigh", "max"],
    ]) {
      await runScenario(`147. ${provider}/${id} maps ${requested} to ${expected}`, async (env) => {
        mock.setTurns([{ text: "EFFORT_OK" }]);
        const res = await runMito(bin, modelArgs(provider, id, ["--api-key", "sk-effort", "--thinking", requested, "--print", "Effort"]), env);
        assert(res.code === 0 && res.stdout.includes("EFFORT_OK") && mock.requests.length === 1, res.stderr || res.stdout);
        const req = mock.requests[0];
        assert(req.body.model === id && (req.body.reasoning as { effort?: string })?.effort === expected, req.rawBody);
        return "built-in effort reached " + req.path;
      }, routed(provider));
    }

    for (const [status, nested] of [[413, true], [413, false], [400, true]] as const) {
      await runScenario(`148. Copilot HTTP ${status} nested=${nested}`, async (env) => {
        const error = { message: "failed to parse request", code: "" };
        mock.setTurns([{ httpStatus: status, httpBody: JSON.stringify(nested ? { error } : error) }]);
        const res = await runMito(bin, modelArgs("github-copilot", "gpt-5.4", ["--mode", "json", "Continue"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code !== 0 && mock.requests.length === 1 && msg.provider === "github-copilot"
          && messageStopReason(msg) === "error" && messageUsage(msg).totalTokens === 0
          && String(msg.errorMessage).includes(`(${status})`) && String(msg.errorMessage).includes(error.message), JSON.stringify(msg));
        return "error preserved status, message and zero usage";
      });
    }

    await runScenario("149. Bedrock mixed cache TTL pricing", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Cached" } } }),
        sseFrame({ messageStop: { stopReason: "end_turn" } }),
        sseFrame({ metadata: { usage: { inputTokens: 100, outputTokens: 5, totalTokens: 1000105,
          cacheWriteInputTokens: 1000000, cacheDetails: [
            { ttl: "1h", inputTokens: 150000 }, { ttl: "5m", inputTokens: 600000 }, { ttl: "1h", inputTokens: 250000 },
          ] } } }),
      ] }]);
      const res = await runMito(bin, modelArgs("s5-bedrock", "us.mock-v1:0", ["--mode", "json", "Cache"]), env);
      const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
      const cost = usage.cost as Record<string, number>;
      assert(res.code === 0 && usage.cacheWrite === 1000000 && usage.totalTokens === 1000105
        && Math.abs(cost.cacheWrite - 3.1) < 1e-8, JSON.stringify(usage));
      return "400000 one-hour writes at twice input price";
    });

    for (const recorded of ["current", "legacy", "other"]) {
      await runScenario(`150. Radius refresh with ${recorded} gateway`, async (env) => {
        const auth = join(env.agentDir, "auth.json");
        const gateway = recorded === "legacy" ? undefined : recorded === "current" ? mock.origin : mock.origin + "/other";
        writeFileSync(auth, JSON.stringify({ radius: { type: "oauth", access: "expired", refresh: "r+&=% /", expires: 1, gateway } }));
        mock.setTurns([{ httpStatus: 200, httpBody: JSON.stringify({ access_token: "renewed", refresh_token: "rotated", expires_in: 3600 }) }]);
        const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "radius"], env);
        const stored = JSON.parse(readFileSync(auth, "utf8")).radius;
        if (recorded === "other") {
          assert(res.code !== 0 && res.stderr.includes("sign-in is from") && mock.requests.length === 0
            && stored.access === "expired", res.stderr);
          return "refused a mismatched credential before sending";
        }
        assert(res.code === 0 && res.stdout.trim() === "renewed" && mock.requests.length === 1, res.stderr || res.stdout);
        const req = mock.requests[0];
        assert(req.path === "/v1/oauth/token" && req.body.grant_type === "refresh_token"
          && req.body.client_id === "pi-gateway" && req.body.refresh_token === "r+&=% /", req.rawBody);
        assert(stored.refresh === "rotated" && stored.gateway === mock.origin && stored.expires > Date.now(), "refresh not persisted");
        return "direct gateway exchange and credential rotation";
      }, routed("radius"));
    }

    for (const [provider, id] of [["openrouter", "openai/gpt-4o"], ["github-copilot", "gpt-5.4"], ["openai", "gpt-6-sol"]]) {
      await runScenario(`151. ${provider} stored OAuth access reaches chat`, async (env) => {
        writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({ [provider]: {
          type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3600000,
        } }));
        mock.setTurns([{ text: "ACCESS_OK" }]);
        const res = await runMito(bin, modelArgs(provider, id, ["--print", "Access"]), env);
        assert(res.code === 0 && res.stdout.includes("ACCESS_OK") && mock.requests.length === 1, res.stderr || res.stdout);
        const req = mock.requests[0];
        assert(req.headers.authorization === "Bearer fixture-access" && !req.rawBody.includes("fixture-refresh"), "unexpected auth");
        return "stored access token only";
      }, routed(provider));
    }

    for (const input of [272000, 272001]) {
      await runScenario(`152. Azure GPT-6 Sol pricing at ${input} prompt tokens`, async (env) => {
        mock.setTurns([{ text: "Tier", usage: { input: input - 100, cacheRead: 100, output: 1000 } }]);
        const res = await runMito(bin, modelArgs("azure", "gpt-6-sol", ["--api-key", "sk-tier", "--mode", "json", "Tier"]), env);
        const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
        const cost = usage.cost as Record<string, number>;
        const long = input > 272000;
        assert(res.code === 0 && mock.requests.length === 1 && usage.input === input - 100 &&
          Math.abs(cost.input - (input - 100) * (long ? 4 : 2) / 1e6) < 1e-8 &&
          Math.abs(cost.output - (long ? 0.015 : 0.01)) < 1e-8, JSON.stringify(usage));
        return "cached tokens contribute to the prompt threshold";
      }, routed("azure"));
    }

    await runScenario("153. Bedrock split arguments execute and replay exactly once", async (env) => {
      mock.setTurns([{ rawSse: [
        ...["AQI=", "Aw=="].map((redactedContent) => sseFrame({ contentBlockDelta: {
          contentBlockIndex: 0, delta: { reasoningContent: { redactedContent } },
        } })),
        sseFrame({ contentBlockStop: { contentBlockIndex: 0 } }),
        sseFrame({ contentBlockStart: { contentBlockIndex: 2, start: { toolUse: { name: "read", toolUseId: "bed-read" } } } }),
        ...['{"pa', 'th":"a.', 'txt"}'].map((input) => sseFrame({ contentBlockDelta: { contentBlockIndex: 2, delta: { toolUse: { input } } } })),
        sseFrame({ contentBlockStop: { contentBlockIndex: 2 } }),
        sseFrame({ messageStop: { stopReason: "tool_use" } }),
      ] }, { rawSse: [
        sseFrame({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Read complete" } } }),
        sseFrame({ messageStop: { stopReason: "end_turn" } }),
      ] }]);
      const res = await runMito(bin, modelArgs("s5-bedrock", "us.mock-v1:0", ["--mode", "json", "--tools", "read", "Read file"]), env);
      const messages = mock.requests[1]?.body.messages as Array<{ content: Array<Record<string, any>> }>;
      assert(res.code === 0 && mock.requests.length === 2 && messages && res.stdout.includes("Read complete"), res.stderr || res.stdout.slice(-650));
      const blocks = messages.flatMap((m) => m.content);
      assert(blocks.filter((b) => b.reasoningContent?.redactedContent === "AQID").length === 1, JSON.stringify(blocks));
      const calls = blocks.filter((b) => b.toolUse?.toolUseId === "bed-read");
      assert(calls.length === 1 && JSON.stringify(calls[0].toolUse.input) === '{"path":"a.txt"}'
        && blocks.some((b) => b.toolResult?.toolUseId === "bed-read" && JSON.stringify(b).includes("ALPHA_FILE_CONTENT")), JSON.stringify(blocks));
      return "streamed read arguments and result survived Bedrock replay";
    });

    await runScenario("154. Resume null and missing content from a legacy session", async (env) => {
      const session = join(env.root, "history.jsonl");
      const args = modelArgs("s5-oai", "mock-model", ["--session", session, "--print"]).filter((arg) => arg !== "--no-session");
      mock.setTurns([{ text: "Prior reply" }, { text: "Resumed safely" }]);
      const first = await runMito(bin, [...args, "Prior prompt"], env);
      assert(first.code === 0 && existsSync(session), first.stderr);
      const entries = parseJsonLines(readFileSync(session, "utf8"));
      const previous = entries.filter((e) => e.type === "message").map((e) => e.message as Record<string, unknown>);
      const user = previous.find((m) => m.role === "user");
      const assistant = previous.find((m) => m.role === "assistant");
      assert(user && assistant, JSON.stringify(previous.map((m) => m.role)));
      user.content = null;
      delete assistant.content;
      writeFileSync(session, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      const res = await runMito(bin, [...args, "Continue safely"], env);
      assert(res.code === 0 && res.stdout.includes("Resumed safely") && mock.requests.length === 2, res.stderr || res.stdout);
      const messages = mock.requests[1].body.messages as Array<Record<string, unknown>>;
      assert(messages.every((m) => m.content != null) && JSON.stringify(messages).includes("Continue safely"), JSON.stringify(messages));
      return "null and missing content normalized on resume";
    });
    for (const [label, rates, expected] of [
      ["negative completion", { completion: "-1" }, [3, 0, 0.5, 4]],
      ["missing completion", {}, [3, 0, 0.5, 4]],
      ["negative prompt", { prompt: "-1", completion: "0.000002" }, [0, 2, 0.5, 4]],
      ["prompt tier", { overrides: [
        { min_prompt_tokens: 1199, prompt: "-1", completion: "0.000008", input_cache_read: "0.000001" },
        { min_prompt_tokens: 1199, utc_days: [], prompt: "0.01" },
      ] }, [3, 8, 1, 4]],
    ] as const) {
      await runScenario(`155. OpenRouter account pricing with ${label}`, async (env) => {
        const id = "openai/gpt-4o";
        const pricing = { prompt: "0.000003", input_cache_read: "0.0000005", input_cache_write: "0.000004", ...rates };
        writeFileSync(join(env.agentDir, "models-store.json"), JSON.stringify({
          openrouter: { lastModified: Date.now(), models: [{ id, pricing }] },
        }));
        mock.setTurns([{ text: "Account", usage: { input: 900, output: 500, cacheRead: 100, cacheWrite: 200 } }]);
        const res = await runMito(bin, modelArgs("openrouter", id, ["--api-key", "sk-account", "--mode", "json", "Account"]), env);
        assert(res.code === 0 && mock.requests.length === 1, res.stderr || res.stdout);
        const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
        const cost = usage.cost as Record<string, number>;
        for (const [i, key] of ["input", "output", "cacheRead", "cacheWrite"].entries()) {
          assert(Math.abs(cost[key] - expected[i] * [900, 500, 100, 200][i] / 1e6) < 1e-9, JSON.stringify(usage));
        }
        return "per-key input, output and cache charges verified";
      }, routed("openrouter"));
    }

    const chatArgs = (prompt: string, extra: string[] = []) =>
      modelArgs("s5-oai", "mock-model", ["--mode", "json", ...extra, prompt]);
    const responseArgs = modelArgs("s5-responses", "resp-model", ["--mode", "json", "Retry"]);
    for (const [label, status, headers, args] of [
      ["gateway timeout", 524, {}, chatArgs("Retry")],
      ["origin SSL failure", 525, {}, responseArgs],
      ["unknown origin failure", 520, {}, chatArgs("Retry")],
      ["request timeout", 408, {}, responseArgs],
      ["forced bad request", 400, { "x-should-retry": "true" }, chatArgs("Retry")],
      ["forced locked response", 423, { "x-should-retry": "true" }, responseArgs],
    ] as const) {
      await runScenario(`156. SDK retries ${label}`, async (env) => {
        mock.setTurns([{ httpStatus: status, httpHeaders: headers, retryAfterMs: "0" }, { text: "Recovered" }]);
        const res = await runMito(bin, args, env);
        assert(res.code === 0 && messageText(lastAssistant(parseJsonLines(res.stdout))) === "Recovered", res.stderr || res.stdout);
        assert(mock.requests.length === 2 && mock.requests[0].rawBody === mock.requests[1].rawBody, "retry changed the payload");
        return `HTTP ${status} replayed once`;
      }, { settingsRaw: retrySettings(1, 200) });
    }

    for (const [label, status, body, retry] of [
      ["quota", 429, "insufficient_quota", false],
      ["monthly plan", 429, "Monthly usage limit reached", false],
      ["balance", 429, "available balance too low", false],
      ["billing", 429, "Billing verification required", false],
      ["upstream", 400, "upstream_connect error", true],
      ["service", 400, "service-unavailable", true],
      ["connection", 400, "Connection refused", true],
      ["load", 400, "Overloaded", true],
      ["rate", 400, "rate_limit_exceeded", true],
      ["permanent error", 501, "Unsupported operation", false],
    ] as const) {
      await runScenario(`157. Codex classifies ${label} from the HTTP body`, async (env) => {
        mock.setTurns([{ httpStatus: status, retryAfterMs: "1", httpBody: JSON.stringify({ error: { message: body } }) },
          { text: "Second attempt" }]);
        const res = await runMito(bin, codexArgs("Check failure"), env);
        const output = res.stdout + res.stderr;
        assert(mock.requests.length === (retry ? 2 : 1), output);
        if (retry) assert(res.code === 0 && messageText(lastAssistant(parseJsonLines(res.stdout))) === "Second attempt", output);
        else assert(res.code !== 0 && output.includes(body), output);
        return `${mock.requests.length} attempt(s) for HTTP ${status}`;
      }, { settingsRaw: retrySettings(1, 100) });
    }

    for (const [label, body, expected, args] of [
      ["empty body", "", "400 status code (no body)", chatArgs("Empty")],
      ["blank body", "   \n\t", "400 status code (no body)", responseArgs],
      ["long ASCII", "x".repeat(4000) + "TAIL", "xxx... [truncated 4 chars]", chatArgs("Long")],
      ["long Unicode", "界".repeat(4000) + "😀TAIL", "界界... [truncated 5 chars]", responseArgs],
    ] as const) {
      await runScenario(`158. Provider error with ${label}`, async (env) => {
        mock.setTurns([{ httpStatus: 400, httpBody: body, contentType: "text/plain" }]);
        const res = await runMito(bin, args, env);
        const output = res.stdout + res.stderr;
        assert(res.code !== 0 && mock.requests.length === 1 && output.includes(expected) && !output.includes("TAIL"), output.slice(-500));
        return "bounded error diagnostic";
      });
    }

    for (const [label, fields, read, write] of [
      ["Kimi cache", { cached_tokens: 7 }, 7, 0],
      ["DeepSeek hit", { prompt_cache_hit_tokens: 12 }, 12, 0],
      ["DeepSeek over Kimi", { cached_tokens: 5, prompt_cache_hit_tokens: 9 }, 9, 0],
      ["nested zero", { prompt_cache_hit_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }, 0, 0],
      ["separate writes", { cached_tokens: 10, prompt_tokens_details: { cache_write_tokens: 4 } }, 10, 4],
      ["overreported hits", { prompt_cache_hit_tokens: 35 }, 35, 0],
    ] as const) {
      await runScenario(`159. Completions usage trailer with ${label}`, async (env) => {
        mock.setTurns([{ rawSse: [
          sseFrame({ choices: [{ delta: { content: "Counted" }, finish_reason: "stop" }] }),
          sseFrame({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 999, ...fields } }),
        ] }]);
        const res = await runMito(bin, chatArgs("Count"), env);
        const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
        const input = Math.max(0, 30 - read - write);
        assert(res.code === 0 && usage.input === input && usage.cacheRead === read && usage.cacheWrite === write &&
          usage.output === 8 && usage.totalTokens === input + read + write + 8, JSON.stringify(usage));
        return JSON.stringify({ input, read, write });
      });
    }

    for (const [label, initial, next, last] of [
      ["late index", { id: "call_real" }, { index: 5, id: "call_real" }, { index: 5 }],
      ["mutated ID", { index: 1, id: "call_real" }, { index: 1, id: "call_other" }, { index: 1 }],
      ["resumed by new ID", { index: 1, id: "call_real" }, { index: 1, id: "other" }, { id: "other" }],
      ["late ID", { index: 4 }, { index: 4, id: "call_real" }, { id: "call_real" }],
    ] as const) {
      await runScenario(`160. Streamed tool call with ${label}`, async (env) => {
        const part = (identity: object, fragment: string, name?: string) => sseFrame({
          choices: [{ delta: { tool_calls: [{ ...identity, function: { name, arguments: fragment } }] } }],
        });
        mock.setTurns([{ rawSse: [part(initial, '{"pa', "read"), part(next, 'th":"a.'), part(last, 'txt"}'),
          sseFrame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })] }, { text: "Complete" }]);
        const res = await runMito(bin, chatArgs("Read", ["--tools", "read"]), env);
        const events = parseJsonLines(res.stdout);
        const { ends } = toolExecutions(events);
        assert(res.code === 0 && mock.requests.length === 2 && toolCallEndEvents(events).length === 1 &&
          ends.size === 1 && ends.get("call_real")?.text.includes("ALPHA_FILE_CONTENT"), res.stderr || res.stdout.slice(-900));
        const msgs = mock.requests[1].body.messages as Array<Record<string, unknown>>;
        assert(msgs.some(m => m.role === "tool" && m.tool_call_id === "call_real"), JSON.stringify(msgs));
        return "one read executed and replayed with the original ID";
      });
    }

    const localCatalog = (model: object, provider: object = {}) => ({
      modelsRaw: JSON.stringify({ providers: { local: {
        baseUrl: mock.origin + "/v1", api: "openai-completions", apiKey: "model-default",
        models: [{ id: "test", reasoning: true, maxTokens: 8192, ...model }], ...provider,
      } } }),
    });
    const localArgs = (extra: string[] = []) => modelArgs("local", "test", ["--print", ...extra, "Prompt"]);
    for (const [label, model, expected] of [
      ["classifier", { api: "openai-decisions" }, "classifier API"],
      ["decision", { api: "pi-decision" }, "classifier API"],
      ["image", { api: "pi-image" }, "image API"],
      ["image chat", { api: "openrouter-chat-images" }, "image API"],
      ["unknown type", { type: "embeddings" }, "type must be"],
      ["invalid modality", { input: ["text", "audio"] }, "invalid input modalities"],
      ["empty modalities", { input: [] }, "invalid input modalities"],
    ] as const) {
      await runScenario(`161. Model registry rejects ${label} as a chat model`, async (env) => {
        const res = await runMito(bin, [...BASE_FLAGS, "--list-models"], env);
        assert(res.code === 0 && res.stderr.includes(expected) && !res.stdout.includes("local\ttest\t"), res.stderr);
        return "reported the configuration error and omitted the chat entry";
      }, localCatalog(model));
    }

    for (const [label, compat, level, field, tokens] of [
      ["boolean alias", { supportsThinkingTokenBudget: true }, "low", "thinking_token_budget", 2048],
      ["custom field", { thinkingTokenBudgetField: "thinking_budget" }, "minimal", "thinking_budget", 1024],
      ["explicit over alias", { supportsThinkingTokenBudget: true, thinkingTokenBudgetField: "thinking_budget_tokens" },
        "high", "thinking_budget_tokens", 7168],
      ["off", { supportsThinkingTokenBudget: true }, "off", "thinking_token_budget", undefined],
    ] as const) {
      await runScenario(`162. Model thinking budget uses ${label}`, async (env) => {
        mock.setTurns([{ text: "Budget" }]);
        const res = await runMito(bin, localArgs(["--thinking", level]), env);
        const body = mock.requests[0]?.body;
        assert(res.code === 0 && body && body[field] === tokens && body.priority === -3, res.stderr || JSON.stringify(body));
        if (field !== "thinking_token_budget") assert(!("thinking_token_budget" in body), "duplicate thinking budget");
        return `${level} sent ${String(tokens)} with inherited priority`;
      }, localCatalog({}, { compat: { vllmPriority: 2 }, modelOverrides: { test: { compat: { vllmPriority: -3, ...compat } } } }));
    }

    for (const flag of ["requiresNonNullAssistantContent", "requiresAssistantAfterToolResult", "requiresThinkingAsText"]) {
      await runScenario(`163. Tool replay honors ${flag}`, async (env) => {
        const asText = flag === "requiresThinkingAsText";
        mock.setTurns([{ reasoning: asText ? "Review input" : undefined,
          toolCalls: [{ id: "read1", name: "read", arguments: { path: "a.txt" } }] }, { text: "Replay" }]);
        const res = await runMito(bin, localArgs(["--tools", "read"]), env);
        assert(res.code === 0 && mock.requests.length === 2 && res.stdout.includes("Replay"), res.stderr);
        const messages = mock.requests[1].body.messages as Array<Record<string, unknown>>;
        const content = messages.find(m => m.role === "assistant" && m.tool_calls)?.content;
        assert(asText ? JSON.stringify(content) === '[{"type":"text","text":"Review input"}]' : content === "", JSON.stringify(messages));
        return "verified assistant content on the second request";
      }, localCatalog({ compat: { [flag]: true } }));
    }

    for (const [model, ids] of [["gemini-2.5-flash", true], ["gemini-3.5-flash", false]] as const) {
      await runScenario(`164. ${model} overrides ID replay for an image result`, async (env) => {
        writeFileSync(join(env.cwd, "photo.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
        mock.setTurns([{ toolCalls: [{ id: "picture", name: "read", arguments: { path: "photo.png" } }] }, { text: "Received" }]);
        const res = await runMito(bin, modelArgs("s5-google", model, ["--tools", "read", "--print", "Photo"]), env);
        assert(res.code === 0 && mock.requests.length === 2 && res.stdout.includes("Received"), res.stderr);
        const contents = mock.requests[1].body.contents as Array<{ parts: Array<Record<string, any>> }>;
        const parts = contents.flatMap(c => c.parts);
        const call = parts.find(p => p.functionCall)?.functionCall;
        const result = parts.find(p => p.functionResponse)?.functionResponse;
        assert(call && result && call.id === (ids ? "picture" : undefined) && result.id === call.id &&
          JSON.stringify(contents).includes("inlineData"), JSON.stringify(contents));
        return "matched call and result ID policy while preserving image data";
      }, { modelsRaw: JSON.stringify({ providers: { "s5-google": {
        ...defaultModelsConfig(mock.origin).providers["s5-google"], compat: { requiresToolCallId: ids },
      } } }) });
    }

    for (const [label, key, expected] of [
      ["scoped variable", "$S5_AI_ENV_KEY", "scoped"],
      ["embedded variable", "token-${S5_AI_ENV_KEY}-v2", "token-scoped-v2"],
      ["escaped dollar", "$$S5_AI_ENV_KEY", "$S5_AI_ENV_KEY"],
      ["shell command", "!printf auth-command", "auth-command"],
    ]) {
      await runScenario(`165. auth.json resolves ${label} ahead of models.json`, async (env) => {
        writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
          LOCAL: { type: "api_key", key, env: { S5_AI_ENV_KEY: "scoped", S5_HEADER_ENV: "credential-header" } },
        }));
        mock.setTurns([{ text: "Authenticated" }]);
        const res = await runMito(bin, localArgs(), env);
        const headers = mock.requests[0]?.headers;
        assert(res.code === 0 && headers?.authorization === `Bearer ${expected}` && headers["x-scope"] === "credential-header",
          res.stderr || JSON.stringify(headers));
        return "selected the stored credential and its header scope";
      }, localCatalog({}, { headers: { "X-Scope": "$S5_HEADER_ENV" } }));
    }

    await runScenario("166. Repeated header commands share one result within a request", async (env) => {
      mock.setTurns([{ text: "Cached" }]);
      const res = await runMito(bin, localArgs(), env);
      const headers = mock.requests[0]?.headers;
      assert(res.code === 0 && headers?.["x-first"] === "secret" && headers["x-second"] === "secret", res.stderr);
      assert(readFileSync(join(env.cwd, "calls"), "utf8") === "x", "duplicate command execution");
      return "one process populated both headers";
    }, localCatalog({}, { headers: { "X-First": "!printf x >>calls; printf secret", "X-Second": "!printf x >>calls; printf secret" } }));

    await runScenario("167. An unregistered virtual model never reaches the chat endpoint", async (env) => {
      const res = await runMito(bin, localArgs(), env);
      const output = res.stdout + res.stderr;
      assert(res.code !== 0 && mock.requests.length === 0 && output.includes("Virtual model local/test"), output);
      return "unrouted selection failed locally";
    }, localCatalog({ api: "pi-virtual" }));

    for (const [api, expected] of [
      ["mistral-conversations", 'Mistral API error (403): {"error":{"message":"blocked","code":"denied"}}'],
      ["pi-messages", "403 Error: blocked (denied)"],
    ]) {
      await runScenario(`168. ${api} formats HTTP errors before returning to the CLI`, async (env) => {
        mock.setTurns([{ httpStatus: 403, httpBody: JSON.stringify({ error: { message: "blocked", code: "denied" } }) }]);
        const res = await runMito(bin, localArgs(), env);
        const output = res.stdout + res.stderr;
        assert(res.code !== 0 && mock.requests.length === 1 && output.includes(expected), output);
        return "provider status and diagnostic retained";
      }, localCatalog({ api }));
    }

    await runScenario("169. A late stop cannot clear an earlier provider SSE error", async (env) => {
      mock.setTurns([{ rawSse: [sseFrame({ error: { code: "refused", message: "blocked request" } }),
        sseFrame({ choices: [{ delta: { content: "late output" }, finish_reason: "stop" }] })] }]);
      const res = await runMito(bin, chatArgs("Blocked"), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code !== 0 && messageStopReason(msg) === "error" && msg.errorMessage === "refused: blocked request" &&
        !res.stdout.includes("late output"), JSON.stringify(msg));
      return "error remained terminal";
    });

    await runScenario("170. Cached provider merges chat rows and filters non-chat APIs", async (env) => {
      writeFileSync(join(env.agentDir, "models-store.json"), JSON.stringify({ openai: {
        lastModified: Date.now(), models: [
          { id: "cache-sample-chat", api: "openai-completions", input: ["text", "image"], contextWindow: 98765 },
          { id: "cache-sample-image", api: "pi-image" },
          { id: "cache-sample-decision", api: "openai-decisions" },
          { id: "cache-sample-audio", input: ["audio"] },
        ],
      } }));
      const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "cache-sample"], env);
      assert(res.code === 0 && res.stdout.includes("openai\tcache-sample-chat\t98765") &&
        res.stdout.match(/cache-sample-/g)?.length === 1, res.stderr || res.stdout);
      return "only the cached chat entry was selectable";
    });

    for (const [provider, model] of [["s5-oai", "mock-model"], ["s5-responses", "resp-model"], ["s5-google", "gemini-2.5-flash"]]) {
      await runScenario(`171. ${provider} repairs a missing result on session resume`, async (env) => {
        const session = join(env.root, "interrupted.jsonl");
        const args = modelArgs(provider, model, ["--session", session, "--tools", "read", "--print"]).filter(a => a !== "--no-session");
        mock.setTurns([{ toolCalls: [{ id: "interrupted", name: "read", arguments: { path: "a.txt" } }] },
          { text: "Original" }, { text: "Resumed" }]);
        const first = await runMito(bin, [...args, "Read"], env);
        assert(first.code === 0 && mock.requests.length === 2, first.stderr);
        const entries = parseJsonLines(readFileSync(session, "utf8"));
        const resultIndex = entries.findIndex(e => (e.message as Record<string, unknown>)?.role === "toolResult");
        assert(resultIndex > 0, "missing tool result in saved session");
        writeFileSync(session, entries.slice(0, resultIndex).map(e => JSON.stringify(e)).join("\n") + "\n");
        const resumed = await runMito(bin, [...args, "Continue"], env);
        const wire = mock.requests[2]?.rawBody ?? "";
        assert(resumed.code === 0 && resumed.stdout.includes("Resumed") && wire.match(/No result provided/g)?.length === 1 &&
          !wire.includes("ALPHA_FILE_CONTENT"), resumed.stderr || wire.slice(-900));
        return "one synthetic result preceded the new prompt";
      });
    }

    for (const [provider, model, finish] of [
      ["s5-oai", "mock-model", "end"], ["s5-mistral", "mistral-plain", "stop"],
    ]) {
      await runScenario(`172. ${provider} completes on the SSE sentinel without waiting for EOF`, async (env) => {
        mock.setTurns([{ rawSse: [
          sseFrame({ choices: [{ delta: { content: "Finished" }, finish_reason: finish }] }),
          "data: [DONE]\n\n",
        ], holdStreamMs: 5000 }]);
        const res = await runMito(bin, modelArgs(provider, model, ["--print", "Finish"]), env, 3000);
        assert(res.code === 0 && res.stdout.includes("Finished") && mock.requests.length === 1, res.stderr || res.stdout);
        return "returned while the HTTP connection was open";
      });
    }

    await runScenario("173. Codex reads a structured overload code before retrying", async (env) => {
      mock.setTurns([{ httpStatus: 400, httpBody: '{"error":{"code":"server_error","message":"Please retry"}}',
        retryAfterMs: "0" }, { text: "Retried" }]);
      const res = await runMito(bin, codexArgs("Retry code"), env);
      assert(res.code === 0 && mock.requests.length === 2 &&
        messageText(lastAssistant(parseJsonLines(res.stdout))) === "Retried", res.stderr || res.stdout);
      return "the nested error code selected a retry";
    }, { settingsRaw: retrySettings(1, 200) });

    await runScenario("174. Mistral rejects malformed arguments split across frames", async (env) => {
      mock.setTurns([{ toolCalls: [{ id: "badinput", name: "read", chunks: ['{"path":', '"secret.txt"'] }] },
        { text: "Handled" }]);
      const res = await runMito(bin, modelArgs("s5-mistral", "mistral-plain", ["--tools", "read", "--print", "Read"]), env);
      const replay = mock.requests[1]?.rawBody ?? "";
      assert(res.code === 0 && replay.includes("Invalid tool arguments JSON") && replay.includes("Received arguments:") && !replay.includes("DO_NOT_READ_PARTIAL_TOOL_ARG"),
        res.stderr || replay.slice(-700));
      return "replay contained the validation failure and no file contents";
    });

    // ======================================================================
    // 175-181: Remaining packages/ai parity closure (OAuth, classifier/image
    // registry & store filtering, OpenRouter vision/cost, cache/abort/llama)
    // ======================================================================

    await runScenario("175a. auth print-bearer-token --no-refresh prints stored expired OAuth token", async (env) => {
      const auth = join(env.agentDir, "auth.json");
      writeFileSync(auth, JSON.stringify({
        radius: { type: "oauth", access: "expired-tok", refresh: "ref-tok", expires: 1, gateway: mock.origin },
      }));
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "radius", "--no-refresh"], env);
      assert(res.code === 0 && res.stdout.trim() === "expired-tok" && mock.requests.length === 0,
        res.stderr || res.stdout);
      return "printed the stored OAuth token without contacting the token endpoint";
    }, routed("radius"));

    await runScenario("175b. auth print-bearer-token --min-expiry 2h triggers refresh when expiring in 1h", async (env) => {
      const auth = join(env.agentDir, "auth.json");
      writeFileSync(auth, JSON.stringify({
        radius: { type: "oauth", access: "soon-tok", refresh: "ref-2h", expires: Date.now() + 3600_000, gateway: mock.origin },
      }));
      mock.setTurns([{ httpStatus: 200, httpBody: JSON.stringify({ access_token: "fresh-2h", refresh_token: "rot-2h", expires_in: 7200 }) }]);
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "radius", "--min-expiry", "2h"], env);
      const stored = JSON.parse(readFileSync(auth, "utf8")).radius;
      assert(res.code === 0 && res.stdout.trim() === "fresh-2h" && mock.requests.length === 1 && stored.refresh === "rot-2h",
        res.stderr || res.stdout);
      return "refreshed early due to --min-expiry window and rotated auth.json";
    }, routed("radius"));

    await runScenario("175c. auth print-bearer-token --min-expiry 10m keeps cached token expiring in 1h", async (env) => {
      const auth = join(env.agentDir, "auth.json");
      writeFileSync(auth, JSON.stringify({
        radius: { type: "oauth", access: "cached-1h", refresh: "ref-1h", expires: Date.now() + 3600_000, gateway: mock.origin },
      }));
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "radius", "--min-expiry", "10m"], env);
      assert(res.code === 0 && res.stdout.trim() === "cached-1h" && mock.requests.length === 0, res.stderr || res.stdout);
      return "returned valid cached OAuth token without refreshing";
    }, routed("radius"));

    await runScenario("175d. auth print-bearer-token openrouter returns permanent OAuth token without refreshing", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        openrouter: { type: "oauth", access: "or-perm-key", refresh: "", expires: 0 },
      }));
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "openrouter", "--min-expiry", "24h"], env);
      assert(res.code === 0 && res.stdout.trim() === "or-perm-key" && mock.requests.length === 0, res.stderr || res.stdout);
      return "permanent OpenRouter OAuth credential returned directly";
    }, routed("openrouter"));

    await runScenario("175e. auth print-bearer-token preserves old credential when refresh returns HTTP 401", async (env) => {
      const auth = join(env.agentDir, "auth.json");
      writeFileSync(auth, JSON.stringify({
        radius: { type: "oauth", access: "old-access", refresh: "bad-ref", expires: 1, gateway: mock.origin },
      }));
      mock.setTurns([{ httpStatus: 401, httpBody: JSON.stringify({ error: "invalid_grant", error_description: "Refresh revoked" }) }]);
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "radius"], env);
      const stored = JSON.parse(readFileSync(auth, "utf8")).radius;
      const out = res.stdout + res.stderr;
      assert(res.code !== 0 && mock.requests.length === 1 && stored.access === "old-access" && stored.refresh === "bad-ref" &&
        out.includes("401"), out);
      return "failed refresh left stored OAuth credential intact";
    }, routed("radius"));

    await runScenario("176a. auth print-api-key rejects OAuth-configured provider", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        openrouter: { type: "oauth", access: "or-oauth-tok", refresh: "", expires: 0 },
      }));
      const res = await runMito(bin, ["auth", "print-api-key", "--provider", "openrouter"], env);
      const out = res.stdout + res.stderr;
      assert(res.code !== 0 && out.includes("print-bearer-token") && !res.stdout.includes("or-oauth-tok"), out);
      return "directed user to print-bearer-token without leaking OAuth access";
    }, routed("openrouter"));

    await runScenario("176b. auth print-bearer-token rejects unconfigured provider cleanly", async (env) => {
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "no-such-prov-e2e"], env);
      assert(res.code !== 0 && (res.stdout + res.stderr).toLowerCase().includes("unknown provider"), res.stdout + res.stderr);
      return "missing provider reported cleanly";
    });

    await runScenario("176c. auth list reports stored OAuth and API-key credentials", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        openrouter: { type: "oauth", access: "or-secret-never-shown", refresh: "", expires: 0 },
        "s5-oai": { type: "api_key", key: "sk-secret-never-shown" },
      }));
      const res = await runMito(bin, ["auth", "list"], env);
      assert(res.code === 0 && res.stdout.includes("openrouter") && res.stdout.includes("s5-oai") &&
        !res.stdout.includes("or-secret-never-shown") && !res.stdout.includes("sk-secret-never-shown"), res.stderr || res.stdout);
      return "listed configured providers without leaking secret values";
    });

    await runScenario("176d. auth check --provider radius --no-refresh --json reports valid OAuth", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        radius: { type: "oauth", access: "valid-rad", refresh: "ref-rad", expires: Date.now() + 3600_000, gateway: mock.origin },
      }));
      const res = await runMito(bin, ["auth", "check", "--provider", "radius", "--no-refresh", "--json"], env);
      assert(res.code === 0 && res.stdout.includes("radius") && res.stdout.toLowerCase().includes("oauth") &&
        !res.stdout.includes("valid-rad") && mock.requests.length === 0, res.stderr || res.stdout);
      return "reported ready OAuth status without leaking token";
    }, routed("radius"));

    await runScenario("176e. auth check --provider radius --no-refresh --json reports stored expired OAuth as ready", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        radius: { type: "oauth", access: "exp-rad", refresh: "ref-rad", expires: 1, gateway: mock.origin },
      }));
      const res = await runMito(bin, ["auth", "check", "--provider", "radius", "--no-refresh", "--json"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      const status = JSON.parse(res.stdout);
      assert(status.status === "ready" && status.provider === "radius" && status.authType === "oauth" &&
        !res.stdout.includes("exp-rad") && mock.requests.length === 0, res.stdout);
      return "reported ready OAuth status without refreshing or exposing the token";
    }, routed("radius"));

    for (const [label, api, expected] of [
      ["llama-cpp-classify", "llama-cpp-classify", "classifier API"],
      ["typesafe-system-one", "typesafe-system-one", "classifier API"],
      ["cloudflare-workers-ai-system-one", "cloudflare-workers-ai-system-one", "classifier API"],
      ["openrouter-images", "openrouter-images", "image API"],
    ] as const) {
      await runScenario(`177. Model registry rejects ${label} as a chat model`, async (env) => {
        const res = await runMito(bin, [...BASE_FLAGS, "--list-models"], env);
        assert(res.code === 0 && res.stderr.includes(expected) && !res.stdout.includes("local	test	"), res.stderr);
        return `omitted ${label} from chat models with ${expected} diagnostic`;
      }, localCatalog({ api }));
    }

    for (const [label, badRows] of [
      ["llama-cpp-classify + openrouter-chat-images", [
        { id: "f16-llama-cls", api: "llama-cpp-classify" },
        { id: "f16-or-chat-img", api: "openrouter-chat-images" },
      ]],
      ["typesafe-system-one + openrouter-images", [
        { id: "f16-ts-cls", api: "typesafe-system-one" },
        { id: "f16-or-img", api: "openrouter-images" },
      ]],
    ] as const) {
      await runScenario(`178. models-store.json filters ${label}`, async (env) => {
        writeFileSync(join(env.agentDir, "models-store.json"), JSON.stringify({
          openai: {
            lastModified: Date.now(),
            models: [
              { id: "f16-chat-ok", api: "openai-completions", input: ["text", "image"], contextWindow: 65536 },
              ...badRows,
            ],
          },
        }));
        const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "f16-"], env);
        assert(res.code === 0 && res.stdout.includes("openai	f16-chat-ok	65536") &&
          res.stdout.match(/f16-/g)?.length === 1, res.stderr || res.stdout);
        return "retained only the cached chat model";
      });
    }

    await runScenario("179a. OpenRouter @photo.png attachment serializes image_url data URL on wire", async (env) => {
      writeFileSync(join(env.cwd, "photo.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
      mock.setTurns([{ text: "SEEN_OR_IMAGE" }]);
      const res = await runMito(bin, modelArgs("openrouter", "openai/gpt-4o", ["--api-key", "sk-or-vis", "--print", "Describe", "@photo.png"]), env);
      assert(res.code === 0 && res.stdout.includes("SEEN_OR_IMAGE") && mock.requests.length === 1, res.stderr || res.stdout);
      const wire = mock.requests[0].rawBody;
      assert(wire.includes("image_url") && wire.includes(`data:image/png;base64,${TINY_PNG_BASE64}`), wire.slice(0, 600));
      return "OpenRouter chat wire carried data:image/png;base64 image_url part";
    }, routed("openrouter"));

    await runScenario("179b. OpenRouter reported usage.cost=0 (non-BYOK) preserves exact zero provider cost", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ choices: [{ delta: { content: "Zero" }, finish_reason: "stop" }] }),
        sseFrame({ choices: [], usage: {
          prompt_tokens: 12, completion_tokens: 556, cost: 0, is_byok: false,
          cost_details: { upstream_inference_cost: 0.00568, upstream_inference_prompt_cost: 0.00012, upstream_inference_completions_cost: 0.00556 },
        } }),
        "data: [DONE]\n\n",
      ] }]);
      const res = await runMito(bin, modelArgs("openrouter", "openai/gpt-4o", ["--api-key", "sk-or", "--mode", "json", "Zero"]), env);
      const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
      const cost = usage.cost as Record<string, unknown>;
      assert(res.code === 0 && cost.total === 0 && Number(cost.input) + Number(cost.output) > 0.005, JSON.stringify(usage));
      return "non-BYOK zero cost overrode non-zero catalog cost";
    }, routed("openrouter"));

    await runScenario("179c. OpenRouter is_byok=true with upstream_inference_cost sums both charges", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ choices: [{ delta: { content: "Byok" }, finish_reason: "stop" }] }),
        sseFrame({ choices: [], usage: {
          prompt_tokens: 100, completion_tokens: 50, cost: 0.001, is_byok: true,
          cost_details: { upstream_inference_cost: 0.004, upstream_inference_prompt_cost: 0.001, upstream_inference_completions_cost: 0.003 },
        } }),
        "data: [DONE]\n\n",
      ] }]);
      const res = await runMito(bin, modelArgs("openrouter", "openai/gpt-4o", ["--api-key", "sk-or", "--mode", "json", "Byok"]), env);
      const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
      const cost = usage.cost as Record<string, unknown>;
      assert(res.code === 0 && Math.abs(Number(cost.total) - 0.005) < 1e-9, JSON.stringify(usage));
      return "BYOK charged + upstream_inference_cost summed accurately";
    }, routed("openrouter"));

    await runScenario("179d. OpenRouter is_byok=true with null upstream_inference_cost sums prompt+completions", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ choices: [{ delta: { content: "ByokSplit" }, finish_reason: "stop" }] }),
        sseFrame({ choices: [], usage: {
          prompt_tokens: 100, completion_tokens: 50, cost: 0.001, is_byok: true,
          cost_details: { upstream_inference_cost: null, upstream_inference_prompt_cost: 0.002, upstream_inference_completions_cost: 0.003 },
        } }),
        "data: [DONE]\n\n",
      ] }]);
      const res = await runMito(bin, modelArgs("openrouter", "openai/gpt-4o", ["--api-key", "sk-or", "--mode", "json", "Split"]), env);
      const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
      const cost = usage.cost as Record<string, unknown>;
      assert(res.code === 0 && Math.abs(Number(cost.total) - 0.006) < 1e-9, JSON.stringify(usage));
      return "BYOK charged + prompt + completions details summed accurately";
    }, routed("openrouter"));

    await runScenario("180a. Completions usage clamps input to 0 when cache read+write exceed prompt_tokens", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ choices: [{ delta: { content: "Clamp" }, finish_reason: "stop" }] }),
        sseFrame({ choices: [], usage: {
          prompt_tokens: 10, completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 8, cache_write_tokens: 6 },
        } }),
        "data: [DONE]\n\n",
      ] }]);
      const res = await runMito(bin, chatArgs("Clamp"), env);
      const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
      assert(res.code === 0 && usage.cacheRead === 8 && usage.cacheWrite === 6 && usage.input === 0 &&
        usage.output === 5 && usage.totalTokens === 19, JSON.stringify(usage));
      return "no unsigned underflow on overreported cache_read + cache_write";
    });

    await runScenario("180b. Completions streaming error finish_reason exits non-zero", async (env) => {
      mock.setTurns([{ rawSse: [
        sseFrame({ choices: [{ delta: { content: "Partial" } }] }),
        sseFrame({ choices: [{ delta: {}, finish_reason: "error" }] }),
        "data: [DONE]\n\n",
      ] }]);
      const res = await runMito(bin, chatArgs("FailFinish"), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code !== 0 && messageStopReason(msg) === "error", JSON.stringify(msg));
      return "error finish_reason remained terminal";
    });

    await runScenario("180c. RPC abort mid-stream llama.cpp then immediate clean follow-up", async (env) => {
      // Supply the loopback fixture credential required by RPC prompt preflight.
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        "llama.cpp": { type: "api_key", key: "llama-rpc-loopback" },
      }));
      return abortThenFollowUpRpcScenario(env, "llama.cpp", "local-llama", {
        slowChunks: 50,
        slowDelayMs: 120,
        slowTextPrefix: "llama-slow",
      });
    });

    await runScenario("180d. llama.cpp 503 error envelope surfaces diagnostic text", async (env) => {
      mock.setTurns([{ httpStatus: 503, httpBody: JSON.stringify({ error: { message: "server busy loading model" } }) }]);
      const res = await runMito(bin, modelArgs("llama.cpp", "local-llama", ["--mode", "json", "Busy"]), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code !== 0 && String(msg.errorMessage).includes("server busy loading model"), JSON.stringify(msg));
      return "503 diagnostic propagated to assistant error message";
    }, { settingsRaw: retrySettings(0, 100) });

    await runScenario("180e. llama.cpp unauthenticated local request preserves reasoning output", async (env) => {
      mock.setTurns([{ reasoning: ["Local", " thought"], text: ["Local", " answer"] }]);
      const res = await runMito(bin, modelArgs("llama.cpp", "local-llama", ["--mode", "json", "Think"]), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      const thinking = ((msg.content as Array<Record<string, unknown>>) ?? [])
        .filter((b) => b.type === "thinking").map((b) => String(b.thinking ?? "")).join("");
      assert(res.code === 0 && !mock.requests[0].headers.authorization &&
        messageText(msg) === "Local answer" && thinking === "Local thought", JSON.stringify(msg));
      return "local unauthenticated llama.cpp preserved thinking and text";
    });

    await runScenario("181a. xAI stored OAuth access reaches chat without leaking refresh token", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        xai: { type: "oauth", access: "xai-access-tok", refresh: "xai-refresh-secret", expires: Date.now() + 3600_000 },
      }));
      mock.setTurns([{ text: "XAI_OAUTH_OK" }]);
      const res = await runMito(bin, modelArgs("xai", "grok-4.5", ["--print", "Ping"]), env);
      const req = mock.requests[0];
      assert(res.code === 0 && res.stdout.includes("XAI_OAUTH_OK") && req &&
        req.headers.authorization === "Bearer xai-access-tok" && !req.rawBody.includes("xai-refresh-secret"),
        res.stderr || res.stdout);
      return "xAI bearer token came from stored OAuth credential";
    }, routed("xai"));

    await runScenario("181b. openai-codex stored OAuth access reaches chat without leaking refresh token", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        "openai-codex": { type: "oauth", access: "codex-access-tok", refresh: "codex-refresh-secret", expires: Date.now() + 3600_000 },
      }));
      mock.setTurns([{ text: "CODEX_OAUTH_OK" }]);
      const res = await runMito(bin, modelArgs("openai-codex", "gpt-5.5", ["--print", "Ping"]), env);
      const req = mock.requests[0];
      assert(res.code === 0 && res.stdout.includes("CODEX_OAUTH_OK") && req &&
        req.headers.authorization === "Bearer codex-access-tok" && !req.rawBody.includes("codex-refresh-secret"),
        res.stderr || res.stdout);
      return "openai-codex bearer token came from stored OAuth credential";
    }, { modelsRaw: JSON.stringify({ providers: { "openai-codex": { baseUrl: mock.origin + "/backend-api/codex" } } }) });

    // ======================================================================
    // 182-185: OAuth callback and stored credential flows.
    // ======================================================================

    await runScenario("182. OAuth callback completes alongside an idle socket and releases the port", async (env) => {
      let spare: ReturnType<typeof createConnection> | undefined;
      let first: Awaited<ReturnType<typeof authLoginCallback>> | undefined;
      let second: Awaited<ReturnType<typeof authLoginCallback>> | undefined;
      try {
        first = await authLoginCallback(env, "radius", ["--no-browser"]);
        const port = Number(first.redirectUrl.port);
        assert(first.redirectUrl.hostname === "127.0.0.1" && port > 0, `unexpected radius redirect ${first.redirectUrl}`);
        spare = createConnection({ host: "127.0.0.1", port });
        await new Promise<void>((resolveConnect, rejectConnect) => {
          const timer = setTimeout(() => rejectConnect(new Error("spare connection connect timeout")), 3_000);
          spare!.once("connect", () => {
            clearTimeout(timer);
            resolveConnect();
          });
          spare!.once("error", (err) => {
            clearTimeout(timer);
            rejectConnect(err);
          });
        });
        const closedPromise = new Promise<void>((resolveClosed) => spare!.once("close", resolveClosed));
        spare.resume();
        // The preconnect must survive the former 250 ms idle cutoff.
        await Bun.sleep(400);
        assert(!spare.destroyed && !spare.readableEnded, "idle socket closed before callback");

        const response = await fetch(oauthCallbackUrl(first.redirectUrl, "first-code", first.state), {
          headers: { Connection: "close" },
          signal: AbortSignal.timeout(1_000),
        });
        const page = await response.text();
        assert(response.status === 200 && page.includes("Signed in to Radius Gateway."),
          `first callback status=${response.status} body=${page.slice(0, 200)}`);
        const closeOutcome = await Promise.race([
          closedPromise.then(() => "closed"),
          Bun.sleep(3_000).then(() => "still-open"),
        ]);
        assert(closeOutcome === "closed", "idle keepalive socket remained open after callback");
        const firstCode = await waitPtyExit(first.pty);
        assert(firstCode === 0 && first.pty.raw().includes("Logged in to Radius Gateway"),
          `first login exit=${firstCode} out=${first.pty.raw().slice(-800)}`);
        const stored = JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8"));
        assert(stored.radius?.type === "oauth" && stored.radius?.access === "oauth-live-access" &&
          stored.radius?.refresh === "oauth-live-refresh", JSON.stringify(stored));
        assert(mock.requests.some((req) => req.path === "/oauth/token" && req.rawBody.includes("code=first-code")),
          "first token exchange did not reach loopback token endpoint");

        second = await authLoginCallback(env, "radius", ["--no-browser"]);
        assert(second.redirectUrl.port === String(port), `second login did not reuse port ${port}`);
        const response2 = await fetch(oauthCallbackUrl(second.redirectUrl, "second-code", second.state));
        const page2 = await response2.text();
        assert(response2.status === 200 && page2.includes("Signed in to Radius Gateway."),
          `second callback status=${response2.status} body=${page2.slice(0, 200)}`);
        const secondCode = await waitPtyExit(second.pty);
        assert(secondCode === 0 && second.pty.raw().includes("Logged in to Radius Gateway"),
          `second login exit=${secondCode} out=${second.pty.raw().slice(-800)}`);
        assert(mock.requests.some((req) => req.path === "/oauth/token" && req.rawBody.includes("code=second-code")),
          "second token exchange did not reach loopback token endpoint");
        return "callback completed alongside idle socket, then the same port completed a second OAuth login";
      } finally {
        if (spare && !spare.destroyed) spare.destroy();
        for (const login of [first, second]) {
          if (login) await disposePty(login.pty);
        }
      }
    });

    await runScenario("183. OAuth callback live login rejects timed out callback wait", async (env) => {
      let login: Awaited<ReturnType<typeof authLoginCallback>> | undefined;
      try {
        login = await authLoginCallback(env, "radius", ["--no-browser"], { PI_OAUTH_TIMEOUT_MS: "150" });
        const code = await waitPtyExit(login.pty, 8_000);
        const out = login.pty.raw();
        assert(code === 1 && (out.includes("TimedOut") || out.toLowerCase().includes("timed out")),
          `expected timeout exit=1, got exit=${code} out=${out.slice(-800)}`);
        const authPath = join(env.agentDir, "auth.json");
        assert(!existsSync(authPath) || !readFileSync(authPath, "utf8").includes("oauth-live-access"),
          "timed out login persisted OAuth credentials");
        return "callback wait timed out without persisting credentials";
      } finally {
        if (login) await disposePty(login.pty);
      }
    });

    await runScenario("184a. OpenAI accepts interactive API-key login alongside ChatGPT OAuth", async (env) => {
      const pty = startPty([bin, "auth", "login", "openai", "--api-key"], env.env, env.cwd);
      try {
        await waitPtyText(pty, "API key", 8_000);
        pty.terminal.write("sk-openai-login-key\r");
        const code = await waitPtyExit(pty);
        assert(code === 0, `OpenAI API-key login failed exit=${code} out=${pty.raw().slice(-800)}`);
      } finally {
        await disposePty(pty);
      }
      const stored = JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8"));
      assert(stored.openai?.type === "api_key" && stored.openai?.key === "sk-openai-login-key", JSON.stringify(stored));
      const printed = await runMito(bin, ["auth", "print-api-key", "--provider", "openai"], env);
      assert(printed.code === 0 && printed.stdout.trim() === "sk-openai-login-key", printed.stderr || printed.stdout);
      return "OpenAI API-key login stored and resolved through auth print-api-key";
    }, routed("openai"));

    await runScenario("184b. OpenAI ChatGPT OAuth login exchanges PKCE callback and reaches chat", async (env) => {
      let login: Awaited<ReturnType<typeof authLoginCallback>> | undefined;
      try {
        login = await authLoginCallback(env, "openai", ["--no-browser"]);
        assert(login.redirectUrl.hostname === "127.0.0.1" && login.redirectUrl.port === "1455",
          `unexpected OpenAI redirect ${login.redirectUrl}`);
        const response = await fetch(oauthCallbackUrl(login.redirectUrl, "openai-code", login.state, chatGptClientId));
        const page = await response.text();
        assert(response.status === 200 && page.includes("Signed in to ChatGPT. You may now close this page."),
          `OpenAI callback status=${response.status} body=${page.slice(0, 200)}`);
        const code = await waitPtyExit(login.pty);
        assert(code === 0 && login.pty.raw().includes("Logged in to OpenAI"),
          `OpenAI OAuth login exit=${code} out=${login.pty.raw().slice(-800)}`);
      } finally {
        if (login) await disposePty(login.pty);
      }
      const stored = JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8"));
      assert(stored.openai?.type === "oauth" && stored.openai?.access === "oauth-live-access" &&
        stored.openai?.refresh === "oauth-live-refresh" && stored.openai?.clientId === chatGptClientId,
        JSON.stringify(stored));
      const exchange = mock.requests.find((req) => req.path === "/oauth/token" && req.body.code === "openai-code");
      assert(exchange?.body.client_id === chatGptClientId && typeof exchange.body.code_verifier === "string" &&
        exchange.body.code_verifier.length > 0, "OpenAI token exchange did not receive the issued client ID and verifier");
      mock.setTurns([{ text: "OPENAI_CHATGPT_LOGIN_OK" }]);
      const res = await runMito(bin, modelArgs("openai", "gpt-6-sol", ["--print", "Ping"]), env);
      const req = mock.requests.find((item) => item.protocol === "responses");
      assert(res.code === 0 && res.stdout.includes("OPENAI_CHATGPT_LOGIN_OK") && req &&
        req.headers.authorization === "Bearer oauth-live-access" && !req.rawBody.includes("oauth-live-refresh"),
        res.stderr || res.stdout);
      return "ChatGPT OAuth login persisted and reached the live chat wire";
    }, routed("openai"));

    await runScenario("185. xAI stored OAuth toAuth resolves the access token for bearer output", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        xai: { type: "oauth", access: "xai-access-tok", refresh: "xai-refresh-secret", expires: Date.now() + 3600_000 },
      }));
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "xai", "--min-expiry", "1m"], env);
      assert(res.code === 0 && res.stdout.trim() === "xai-access-tok" && mock.requests.length === 0 &&
        !res.stdout.includes("xai-refresh-secret"), res.stderr || res.stdout);
      for (const req of mock.requests) {
        assert(!req.rawBody.includes("xai-refresh-secret") && req.headers.authorization !== "Bearer xai-refresh-secret",
          "refresh token leaked");
      }
      return "xAI OAuth access token resolved via toAuth without refresh";
    });
    for (const behavior of ["timeout", "retry"] as const) {
      const id = behavior === "timeout" ? 13857 : 13858;
      await runScenario(`#${id} live codemode classifier ${behavior}`, async (env) => {
        const requests: Array<{ body: Record<string, unknown>; authorization: string | null }> = [];
        let releaseResponse: (() => void) | undefined;
        const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
        const classifier = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            assert(new URL(req.url).pathname === "/v1/systemone", req.url);
            requests.push({ body: await req.json(), authorization: req.headers.get("authorization") });
            if (behavior === "timeout") await responseGate;
            if (behavior === "retry" && requests.length === 1) {
              return new Response("retry", { status: 500, headers: { "retry-after-ms": "0" } });
            }
            return Response.json({ answers: { accepted: { type: "bool", probability: 0.75 } } });
          },
        });
        try {
          const config = defaultModelsConfig(mock.origin);
          writeFileSync(env.modelsJsonPath, JSON.stringify({
            providers: {
              ...config.providers,
              judge: {
                baseUrl: `http://127.0.0.1:${classifier.port}/v1`,
                apiKey: "local-judge-key",
                models: [{ type: "classifier", id: "judge-v1", api: "typesafe-system-one" }],
              },
            },
          }));
          mock.setTurns([
            { toolCalls: [{ id: "judge_call", name: "codemode", arguments: {
              timeoutMs: 1500,
              code: `
                const [model] = await models.getAvailableOfType("classifier", "judge");
                const exact = await models.getModelOfType("classifier", "judge", "judge-v1");
                if (!model || model.id !== exact?.id || "headers" in model) throw Error("invalid catalog");
                return await models.classify(model, {
                  state: { text: "live classifier input" },
                  questions: { accepted: {
                    type: "bool", instructions: "Does the sample pass?", criteria: { true: "Accept", false: "Reject" },
                  } }
                });
              `,
            } }] },
            { text: "judge complete" },
          ]);
          const run = await runMito(bin, modelArgs("s5-oai", "mock-model", [
            "--mode", "json", "--no-session", "--tools", "codemode", "classify this",
          ]), env);
          const result = toolExecutions(parseJsonLines(run.stdout)).ends.get("judge_call");
          assert(run.code === 0 && result && !result.isError, run.stderr || run.stdout);
          assert(requests.length === (behavior === "retry" ? 2 : 1), JSON.stringify(requests));
          assert(requests.every(req => req.authorization === "Bearer local-judge-key" &&
            JSON.stringify(req.body).includes("live classifier input")), "classifier did not receive the configured input and authentication");
          if (behavior === "timeout") {
            assert(result.text.includes("Request timed out") && !result.text.includes('"stopReason":"aborted"'), result.text);
          } else {
            assert(result.text.includes("0.75") && !result.text.includes("Classifier error"), result.text);
            assert(JSON.stringify(requests[0].body) === JSON.stringify(requests[1].body), "retry body changed");
          }
          return result.text;
        } finally {
          releaseResponse?.();
          classifier.stop(true);
        }
      });
    }

    await runScenario("[#12905] xAI resolves stored OAuth access as the API bearer token", async (env) => {
      const path = join(env.agentDir, "auth.json");
      const xai = { type: "oauth", access: "access-token", refresh: "refresh-token", expires: 0 };
      const tokenEnv = { PI_OAUTH_TOKEN_URL: `${mock.origin}/oauth/token` };
      writeFileSync(path, JSON.stringify({ xai }));
      const result = await runMito(bin, ["auth", "print-bearer-token", "--provider", "xai", "--no-refresh"], env, 20_000, tokenEnv);
      assert(result.code === 0 && result.stdout.trim() === "access-token", result.stderr || result.stdout);
      assert(mock.requests.length === 0, "bearer resolution sent an HTTP request");
      writeFileSync(path, JSON.stringify({ xai: { ...xai, expires: Date.now() + 3_600_000 } }));
      mock.setTurns([{ text: "Authenticated xAI reply" }]);
      const chat = await runMito(bin, modelArgs("xai", "grok-4.5", ["--print", "Ping"]), env, 20_000, tokenEnv);
      assert(chat.code === 0 && chat.stdout.includes("Authenticated xAI reply"), chat.stderr || chat.stdout);
      const requests = mock.requests.slice();
      assert(requests.length === 1 && requests[0].headers.authorization === "Bearer access-token",
        "xAI request did not authenticate with the stored access token");
      return "bearer output and the authenticated xAI request both used the OAuth access token";
    }, routed("xai"));

    await runScenario("[#12920] OAuth callback closes an unused browser connection and allows reuse of the port", async (env) => {
      const logins: Array<Awaited<ReturnType<typeof authLoginCallback>>> = [];
      const signal = AbortSignal.timeout(30_000);
      let spare: ReturnType<typeof createConnection> | undefined;
      const completeLogin = async (login: Awaited<ReturnType<typeof authLoginCallback>>, code: string) => {
        const response = await fetch(oauthCallbackUrl(login.redirectUrl, code, login.state), {
          headers: { Connection: "close" },
          signal,
        });
        const page = await response.text();
        assert(response.status === 200 && page.includes("Signed in to Radius Gateway.") && page.endsWith("</html>"),
          `callback returned ${response.status}: ${page}`);
        const exit = await waitPtyExit(login.pty, 20_000);
        assert(exit === 0 && login.pty.raw().includes("Logged in to Radius Gateway"), login.pty.raw());
      };
      try {
        const first = await authLoginCallback(env, "radius", ["--no-browser"]);
        logins.push(first);
        const port = Number(first.redirectUrl.port);
        assert(first.redirectUrl.hostname === "127.0.0.1" && port > 0, String(first.redirectUrl));
        spare = createConnection({ host: first.redirectUrl.hostname, port });
        await once(spare, "connect", { signal });
        spare.resume();
        await Promise.all([once(spare, "close", { signal }), completeLogin(first, "first-browser-code")]);

        const second = await authLoginCallback(env, "radius", ["--no-browser"]);
        logins.push(second);
        assert(second.redirectUrl.origin === first.redirectUrl.origin, String(second.redirectUrl));
        await completeLogin(second, "second-browser-code");
        const exchanges = mock.requests.filter((req) => req.path === "/oauth/token");
        assert(exchanges.length === 2 && exchanges[0].body.code === "first-browser-code" &&
          exchanges[1].body.code === "second-browser-code", JSON.stringify(exchanges.map((req) => req.body)));
        return "both sign-in pages completed and the unused connection closed before the second login reused the port";
      } finally {
        spare?.destroy();
        for (const { pty } of logins) {
          await disposePty(pty);
        }
      }
    });

    await runScenario("[#13269] Pi Image calculates missing usage cost from configured model pricing", async (env) => {
      const config = defaultModelsConfig(mock.origin);
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        ...config.providers,
        studio: {
          baseUrl: mock.origin + "/v1", apiKey: "studio-key",
          models: [{ type: "image", id: "nano-banana", api: "pi-image",
            cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 } }],
        },
      } }));
      mock.setTurns([
        { toolCalls: [{ id: "image_call", name: "codemode", arguments: {
          code: `
            const model = await models.getModelOfType("image", "studio", "nano-banana");
            const result = await models.generateImages(model, { input: [{ type: "text", text: "A red fox in the snow" }] });
            for (const block of result.output) if (block.type === "image") image(block);
            return result;
          `,
        } }] },
        { httpStatus: 200, httpBody: JSON.stringify({
          output: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
          usage: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0, totalTokens: 3000 },
        }) },
        { text: "Image complete" },
      ]);
      const res = await runMito(bin, chatArgs("Generate a picture", ["--tools", "codemode"]), env);
      const tool = toolExecutions(parseJsonLines(res.stdout)).ends.get("image_call");
      assert(res.code === 0 && tool && !tool.isError, res.stderr || res.stdout);
      const image = mock.requests.find((request) => request.path === "/v1/image");
      assert(mock.requests.length === 3 && image && image.headers.authorization === "Bearer studio-key" &&
        image.body.model === "nano-banana" && JSON.stringify(image.body.context) ===
        JSON.stringify({ input: [{ type: "text", text: "A red fox in the snow" }] }), JSON.stringify(mock.requests));
      const encodedResult = tool.text.split("\n").find((line) => line.startsWith("{"));
      assert(encodedResult, tool.text);
      const result = JSON.parse(encodedResult);
      assert(result.stopReason === "stop" && result.output[0]?.mimeType === "image/png" &&
        result.output[0]?.data === TINY_PNG_BASE64, tool.text);
      const usage = result.usage;
      assert(Math.abs(usage?.cost.input - 0.0003) < 1e-10 && Math.abs(usage?.cost.output - 0.005) < 1e-10 &&
        Math.abs(usage?.cost.total - 0.0053) < 1e-10 && usage.reasoning === undefined && usage.imageOutput === undefined,
        tool.text);
      return "the image result reported a calculated cost of 0.0053";
    });

    const authCheckCases = [
      ["[#19156] Auth check reports a stored API key as ready", { type: "api_key", key: "stored-key" },
        0, { status: "ready", provider: "openai", authType: "api_key" }],
      ["[#19161] Auth check reports an unresolved stored environment reference as not ready",
        { type: "api_key", key: "$MISSING_AUTH_CHECK_KEY" },
        1, { status: "not_ready", provider: "openai", reason: "credentials_not_configured" }],
      ["[#19162] Auth check reports malformed auth state as invalid", null,
        2, { status: "invalid", provider: "openai", reason: "invalid_state" }],
    ] as const;
    for (const [title, credential, code, expected] of authCheckCases) {
      await runScenario(title, async (env) => {
        writeFileSync(join(env.agentDir, "auth.json"), credential === null
          ? "{invalid-json"
          : JSON.stringify({ openai: credential }));
        const res = await runMito(bin, ["auth", "check", "--provider", "openai", "--no-refresh", "--json"], env);
        const output = JSON.parse(res.stdout);
        assert(res.code === code && Object.keys(output).length === Object.keys(expected).length &&
          Object.entries(expected).every(([key, value]) => output[key] === value), res.stderr || res.stdout);
        assert(mock.requests.length === 0, "auth check made a network request");
        return JSON.stringify(output);
      }, { modelsRaw: JSON.stringify({ providers: {} }) });
    }

    const logoutNotice = "Environment variables and models.json config are unchanged.";
    await runScenario("[#19190] Auth logout removes the API key by provider name and preserves the OAuth credential", async (env) => {
      const path = join(env.agentDir, "auth.json");
      const radius = { type: "oauth", access: "radius-access", refresh: "radius-refresh", expires: 4_102_444_800_000 };
      writeFileSync(path, JSON.stringify({ openai: { type: "api_key", key: "stored-key" }, radius }));
      const res = await runMito(bin, ["auth", "logout", "OpenAI"], env);
      assert(res.code === 0 && res.stdout.trim() === `Removed stored API key for OpenAI. ${logoutNotice}`,
        res.stderr || res.stdout);
      const remaining = JSON.parse(readFileSync(path, "utf8"));
      assert(Object.keys(remaining).length === 1 &&
        Object.entries(radius).every(([key, value]) => remaining.radius?.[key] === value), JSON.stringify(remaining));
      return "only the Radius OAuth credential remained";
    });

    await runScenario("[#19191] Auth logout is repeatable with no stored credential", async (env) => {
      const path = join(env.agentDir, "auth.json");
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await runMito(bin, ["auth", "logout", "radius"], env);
        assert(res.code === 0 && res.stdout.trim() === `No stored credentials for Radius. ${logoutNotice}`,
          res.stderr || res.stdout);
        assert(!existsSync(path), "logout created an auth file");
      }
      return "both logout attempts reported success";
    });

    const printStoredKey = (env: IsolatedEnv) =>
      runMito(bin, ["auth", "print-api-key", "--provider", "openai"], env);
    await runScenario("[#19197] A persisted command-backed credential resolves to its output", async (env) => {
      const path = join(env.agentDir, "auth.json");
      const stored = JSON.stringify({ openai: { type: "api_key", key: "!printf command-key" } });
      writeFileSync(path, stored);
      const res = await printStoredKey(env);
      assert(res.code === 0 && res.stdout.trimEnd() === "command-key", res.stderr || res.stdout);
      assert(readFileSync(path, "utf8") === stored, "resolution rewrote the stored command");
      return "the CLI returned command-key and kept the credential expression";
    }, routed("openai"));

    await runScenario("[#19203] API-key login creates an owner-only auth file", async (env) => {
      const path = join(env.agentDir, "auth.json");
      assert(!existsSync(path), "auth file already exists");
      const pty = startPty([
        "sh", "-c", 'umask 022; exec "$@"', "auth-login", bin, "auth", "login", "openai", "--api-key",
      ], env.env, env.cwd);
      try {
        await waitPtyText(pty, "API key");
        pty.terminal.write("test-key\r");
        const code = await waitPtyExit(pty);
        assert(code === 0, pty.raw());
        const { openai } = JSON.parse(readFileSync(path, "utf8"));
        assert(openai?.type === "api_key" && openai?.key === "test-key", "the new file is missing the credential");
        const mode = statSync(path).mode & 0o777;
        assert(mode === 0o600, `auth.json mode is ${mode.toString(8)}`);
        return "the newly written auth.json has mode 0600";
      } finally {
        await disposePty(pty);
      }
    }, routed("openai"));

    const compositionCases = [
      ["[#20094] Model composition reports my-custom-provider", { "my-custom-provider": {
        apiKey: "test-key",
        models: [{ id: "my-model", api: "openai-completions", reasoning: false, input: ["text"] }],
      } }, ['Provider "my-custom-provider"', "baseUrl"]],
      ["[#20095] Model composition reports broken-one and broken-two", {
        "broken-one": { api: "openai-completions", models: [{ id: "one" }] },
        "broken-two": { api: "openai-completions", models: [{ id: "two" }] },
      }, ['Provider "broken-one"', 'Provider "broken-two"']],
    ] as const;
    for (const [title, providers, diagnostics] of compositionCases) {
      await runScenario(title, async (env) => {
        const res = await runMito(bin, [...BASE_FLAGS, "--list-models"], env);
        assert(res.code === 0 && diagnostics.every((diagnostic) => res.stderr.includes(diagnostic)), res.stderr);
        assert(res.stdout.includes("valid-provider\tvalid-model\t"), res.stdout);
        assert(!res.stdout.split("\n").some((row) => Object.keys(providers).includes(row.split(/\s+/)[0])),
          "a rejected provider appeared in the model list");
        return "reported each expected composition error";
      }, { modelsRaw: JSON.stringify({ providers: {
        ...providers,
        "valid-provider": { baseUrl: mock.origin + "/v1", api: "openai-completions", apiKey: "test-key",
          models: [{ id: "valid-model" }] },
      } }) });
    }

    await runScenario("[#20099] The same configured provider URL applies to built-in and custom models", async (env) => {
      const models = ["gpt-5.5", "custom-completions"];
      mock.setTurns(models.map((id) => ({ text: `Response for ${id}` })));
      for (const id of models) {
        const res = await runMito(bin, modelArgs("openai", id, ["--print", "Ping"]), env);
        assert(res.code === 0 && res.stdout.trim() === `Response for ${id}`, res.stderr || res.stdout);
      }
      assert(mock.requests.length === 2 && mock.requests[0].path === "/override/responses" &&
        mock.requests[1].path === "/override/chat/completions" &&
        models.every((id, index) => mock.requests[index].body.model === id), JSON.stringify(mock.requests));
      return "both APIs used the configured /override endpoint";
    }, { modelsRaw: JSON.stringify({ providers: { openai: {
      baseUrl: mock.origin + "/override", apiKey: "test-key",
      models: [{ id: "custom-completions", api: "openai-completions" }],
    } } }) });

    await runScenario("[#20118] Model override forwards OpenRouter provider routing preferences", async (env) => {
      const models = ["moonshotai/kimi-k2.6", "openai/gpt-4o"];
      mock.setTurns(models.map((id) => ({ text: `Response for ${id}` })));
      for (const id of models) {
        const res = await runMito(bin, modelArgs("openrouter", id, ["--print", "Ping"]), env);
        assert(res.code === 0 && res.stdout.trim() === `Response for ${id}`, res.stderr || res.stdout);
      }
      assert(mock.requests.length === 2, `expected two chat requests, got ${mock.requests.length}`);
      const [overridden, sibling] = mock.requests;
      assert(overridden.body.model === models[0] &&
        JSON.stringify(overridden.body.provider) === JSON.stringify({ only: ["amazon-bedrock"] }),
        JSON.stringify({ model: overridden.body.model, provider: overridden.body.provider }));
      assert(sibling.body.model === models[1] && !("provider" in sibling.body),
        JSON.stringify({ model: sibling.body.model, provider: sibling.body.provider }));
      return "only the overridden model sent provider.only";
    }, { modelsRaw: JSON.stringify({ providers: { openrouter: {
      baseUrl: mock.origin + "/v1", apiKey: "test-key",
      modelOverrides: { "moonshotai/kimi-k2.6": { compat: { openRouterRouting: { only: ["amazon-bedrock"] } } } },
    } } }) });

    await runScenario("[#20168] Copilot OAuth account allowlist filters the available model list", async (env) => {
      const path = join(env.agentDir, "auth.json");
      const credential = {
        type: "oauth", access: "tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;",
        refresh: "github-token", expires: 4_102_444_800_000,
      };
      const listCopilot = async () => {
        const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "github-copilot"], env);
        assert(res.code === 0, res.stderr);
        return res.stdout.split("\n").filter((row) => row.startsWith("github-copilot\t")).map((row) => row.split("\t")[1]);
      };
      writeFileSync(path, JSON.stringify({ "github-copilot": credential }));
      const all = await listCopilot();
      assert(all.length > 1, "expected several Copilot models without the account allowlist");
      const allowed = all[0];
      writeFileSync(path, JSON.stringify({ "github-copilot": { ...credential, availableModelIds: [allowed] } }));
      const filtered = await listCopilot();
      assert(filtered.length === 1 && filtered[0] === allowed, JSON.stringify(filtered));
      assert(mock.requests.length === 0, "model listing made a provider request");
      return `only the account's ${allowed} model was available`;
    }, routed("github-copilot"));

    await runScenario("[#20806] Stored credentials resolve literals, environment templates, and escapes", async (env) => {
      const path = join(env.agentDir, "auth.json");
      env.env.TEST_CONFIG_LEFT = "left";
      env.env.TEST_CONFIG_RIGHT = "right";
      for (const [key, expected] of [
        ["literal-key", "literal-key"],
        ["$TEST_CONFIG_LEFT", "left"],
        ["${TEST_CONFIG_LEFT}_$TEST_CONFIG_RIGHT", "left_right"],
        ["$$TEST_CONFIG_LEFT", "$TEST_CONFIG_LEFT"],
        ["$!literal-$TEST_CONFIG_RIGHT", "!literal-right"],
      ]) {
        writeFileSync(path, JSON.stringify({ openai: { type: "api_key", key } }));
        const res = await printStoredKey(env);
        assert(res.code === 0 && res.stdout === `${expected}\n`, `${key}: ${res.stderr || JSON.stringify(res.stdout)}`);
      }
      return "all five credential expressions returned the upstream values";
    }, routed("openai"));

    await runScenario("[#20807] Credential-scoped environment takes precedence over process environment", async (env) => {
      env.env.TEST_CONFIG_SCOPED = "process";
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        openai: { type: "api_key", key: "$TEST_CONFIG_SCOPED", env: { TEST_CONFIG_SCOPED: "credential" } },
      }));
      const res = await printStoredKey(env);
      assert(res.code === 0 && res.stdout === "credential\n", res.stderr || res.stdout);
      return "the stored credential used its own variable value";
    }, routed("openai"));

    await runScenario("[#20808] Command-backed credential values support shell pipelines and trim output", async (env) => {
      const path = join(env.agentDir, "auth.json");
      for (const [key, expected] of [
        ["!echo '  spaced-key  '", "spaced-key"],
        ["!printf 'line1\\nline2'", "line1\nline2"],
        ["!echo 'hello world' | tr ' ' '-'", "hello-world"],
      ]) {
        writeFileSync(path, JSON.stringify({ openai: { type: "api_key", key } }));
        const res = await printStoredKey(env);
        assert(res.code === 0 && res.stdout === `${expected}\n`, `${key}: ${res.stderr || JSON.stringify(res.stdout)}`);
      }
      return "trimmed surrounding whitespace and preserved interior newlines";
    }, routed("openai"));

    await runScenario("[#20954] Provider retries honor the configured retry count and delay cap", async (env) => {
      const expectRetries = async (retryAfterMs: string, expectedRequests: number) => {
        mock.reset();
        mock.setTurns(Array.from({ length: 3 }, () => ({
          httpStatus: 429, httpBody: '{"error":{"message":"Too many requests"}}', retryAfterMs,
        })));
        const res = await runMito(bin, chatArgs("Retry probe"), env);
        const message = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code !== 0 && messageStopReason(message) === "error" && mock.requests.length === expectedRequests,
          `retry-after-ms=${retryAfterMs}: ${mock.requests.length} requests, ${JSON.stringify(message)}`);
      };
      await expectRetries("1", 3);
      await expectRetries("3001", 1);
      return "two retries below the configured cap and no retry above it";
    }, { settingsRaw: retrySettings(2, 3000) });

    await runScenario("[#21181] The global project trust default takes precedence over the project setting", async (env) => {
      const projectDir = join(env.cwd, ".pi");
      mkdirSync(projectDir);
      writeFileSync(join(projectDir, "settings.json"), JSON.stringify({
        defaultProjectTrust: "never", defaultProvider: "s5-oai", defaultModel: "reasoning-model",
      }));
      for (const [policy, expectedModel] of [["always", "reasoning-model"], ["never", "mock-model"]]) {
        writeFileSync(env.settingsJsonPath, JSON.stringify({
          defaultProjectTrust: policy, defaultProvider: "s5-oai", defaultModel: "mock-model", cacheWarming: "off",
        }));
        mock.setTurns([{ text: expectedModel }]);
        const res = await runMito(bin, [...BASE_FLAGS, "--print", "Ping"], env);
        assert(res.code === 0 && res.stdout.trim() === expectedModel &&
          mock.requests.at(-1)?.body.model === expectedModel, res.stderr || res.stdout);
      }
      assert(mock.requests.length === 2, `expected one request per trust policy, got ${mock.requests.length}`);
      return "the project model loaded only when global settings granted trust";
    });

    await runScenario("[#21183] Reading project settings leaves an absent .pi directory absent", async (env) => {
      const projectDir = join(env.cwd, ".pi");
      assert(!existsSync(projectDir), "project configuration directory already exists");
      mock.setTurns([{ text: "Configuration loaded" }]);
      const res = await runMito(bin, chatArgs("Ping"), env);
      assert(res.code === 0 && messageText(lastAssistant(parseJsonLines(res.stdout))) === "Configuration loaded",
        res.stderr || res.stdout);
      assert(!existsSync(projectDir), "startup created a project configuration directory");
      return "the prompt completed without creating .pi in the workspace";
    });

    await runScenario("[#20093] A custom chat model inherits the built-in provider API and URL", async (env) => {
      env.env.OPENROUTER_API_KEY = "routing-key";
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: { openrouter: {
        models: [{ id: "local/inherited-model", name: "Inherited model", reasoning: true, input: ["text"] }],
      } } }));
      const rpc = new RpcClient(bin, [...BASE_FLAGS, "--mode", "rpc", "--provider", "openrouter",
        "--model", "local/inherited-model"], env);
      try {
        rpc.send({ id: "state", type: "get_state" });
        const response = await rpc.waitForResponse("state");
        const model = (response.data as { model: Record<string, unknown> })?.model;
        assert(response.success && model?.provider === "openrouter" && model.id === "local/inherited-model" &&
          model.api === "openai-completions" && model.baseUrl === "https://openrouter.ai/api/v1", JSON.stringify(response));
      } finally {
        await rpc.close();
      }
      return "RPC returned the inherited API and URL for the selected custom model";
    });

    await runScenario("A same-ID replacement keeps the built-in model's Responses API", async (env) => {
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: { "github-copilot": {
        apiKey: "local-copilot-key", baseUrl: mock.origin + "/v1",
        models: [{ id: "gpt-5.4", name: "Local replacement" }],
      } } }));
      mock.setTurns([{ text: "replacement answer" }]);
      const res = await runMito(bin, modelArgs("github-copilot", "gpt-5.4", ["--print", "Use the replacement"]), env);
      assert(res.code === 0 && res.stdout.includes("replacement answer"), res.stderr || res.stdout);
      assert(mock.requests.length === 1 && mock.requests[0].path === "/v1/responses" &&
        mock.requests[0].body.model === "gpt-5.4", JSON.stringify(mock.requests));
      return "the replacement used the original model's Responses API at the configured endpoint";
    });

    const runModelTool = async (env: IsolatedEnv, provider: Record<string, unknown>, code: string, turns: MockTurn[] = []) => {
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        ...defaultModelsConfig(mock.origin).providers, studio: provider,
      } }));
      mock.setTurns([
        { toolCalls: [{ id: "model_probe", name: "codemode", arguments: { code } }] },
        ...turns, { text: "model probe complete" },
      ]);
      const res = await runMito(bin, chatArgs("Run the model probe", ["--tools", "codemode"]), env);
      const tool = toolExecutions(parseJsonLines(res.stdout)).ends.get("model_probe");
      assert(res.code === 0 && tool && !tool.isError, res.stderr || res.stdout);
      const json = tool.text.split("\n").find(line => line.startsWith("{"));
      assert(json, tool.text);
      return JSON.parse(json);
    };

    const runImage = async (env: IsolatedEnv, api: string, path: string, response: unknown) => {
      const result = await runModelTool(env, {
        baseUrl: mock.origin + "/studio/v1", apiKey: "studio-key",
        models: [{ type: "image", id: "image-model", api, cost: { input: 10, output: 10 } }],
      }, `
        const model = await models.getModelOfType("image", "studio", "image-model");
        const result = await models.generateImages(model, { input: [{ type: "text", text: "A compass rose" }] });
        for (const block of result.output) if (block.type === "image") image(block);
        return result;
      `, [{ httpStatus: 200, httpBody: JSON.stringify(response) }]);
      const request = mock.requests[1];
      assert(mock.requests.length === 3 && request.path === path &&
        request.headers.authorization === "Bearer studio-key" && request.body.model === "image-model" &&
        request.rawBody.includes("A compass rose"), JSON.stringify(mock.requests));
      return result;
    };

    await runScenario("Pi Image displays reported cost without token counts", async (env) => {
      const result = await runImage(env, "pi-image", "/studio/v1/image", {
        output: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
        usage: { cost: { input: 0, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.04, totalFromProvider: true } },
      });
      assert(result.stopReason === "stop" && result.output[0]?.mimeType === "image/png" &&
        result.usage?.cost?.total === 0.04 && result.usage.totalTokens === 0, JSON.stringify(result));
      return "the generated image retained the provider's cost-only usage";
    });

    await runScenario("OpenRouter chat images display reported cost for a successful generation", async (env) => {
      const result = await runImage(env, "openrouter-chat-images", "/studio/v1/chat/completions", {
        id: "generated-image", usage: { prompt_tokens: 15, completion_tokens: 1290, cost: 0.042, is_byok: false },
        choices: [{ finish_reason: "stop", message: {
          role: "assistant", content: null, images: [{ image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}` } }],
        } }],
      });
      assert(result.stopReason === "stop" && result.output[0]?.mimeType === "image/png" &&
        result.usage?.cost?.total === 0.042 && result.usage.input === 15 && result.usage.output === 1290, JSON.stringify(result));
      return "the image used the reported total instead of the configured token pricing";
    });

    await runScenario("OpenRouter image errors display the provider's zero charge", async (env) => {
      const result = await runImage(env, "openrouter-chat-images", "/studio/v1/chat/completions", {
        id: "generated-error",
        usage: { prompt_tokens: 12, completion_tokens: 556, cost: 0, is_byok: false,
          cost_details: { upstream_inference_cost: 0.00568 } },
        choices: [{ finish_reason: "error", message: { role: "assistant", content: null } }],
      });
      assert(result.stopReason === "error" && result.errorMessage === "Provider finish_reason: error" &&
        result.output.length === 0 && result.usage?.cost?.total === 0, JSON.stringify(result));
      return "the live error response retained the reported zero charge";
    });

    const classifierProvider = (origin: string) => ({
      baseUrl: origin + "/v1", apiKey: "judge-key",
      models: [{ type: "classifier", id: "llama-judge", api: "llama-cpp-classify" }],
    });
    const classify = (env: IsolatedEnv, context: unknown, origin = mock.origin + "/judge") =>
      runModelTool(env, classifierProvider(origin), `
        const model = await models.getModelOfType("classifier", "studio", "llama-judge");
        return await models.classify(model, ${JSON.stringify(context)});
      `);
    const choiceQuestion = { type: "choice", instructions: "Pick a team", criteria: { billing: "", technical: "" } };

    await runScenario("llama.cpp rejects choice counts outside its supported range before any classifier request", async (env) => {
      for (const [invalid, message] of [
        [{ ...choiceQuestion, criteria: { only: "" } }, "A choice question needs 2 to 62 options, got 1"],
        [{ ...choiceQuestion, criteria: Object.fromEntries(Array.from({ length: 63 }, (_, i) => ["choice" + i, ""])) },
          "A choice question needs 2 to 62 options, got 63"],
      ] as const) {
        mock.reset();
        const result = await classify(env, { state: {}, questions: { valid: choiceQuestion, invalid } });
        assert(result.stopReason === "error" && result.errorMessage?.includes(message) &&
          mock.requests.length === 2 && mock.requests.every(req => req.path === "/v1/chat/completions"), JSON.stringify(result));
      }
      return "choice questions with 1 and 63 options were rejected before any classifier request";
    });

    const withLlama = async (env: IsolatedEnv, questions: Record<string, unknown>, openReasoning = false) => {
      const prompts: string[] = [];
      const questionContents: string[] = [];
      let tokenizations = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(req) {
          const body = await req.json() as Record<string, unknown>;
          switch (new URL(req.url).pathname) {
            case "/tokenize":
              tokenizations++;
              const tokens = String(body.content).match(/Yes|No|[\s\S]/gu) ?? [];
              return Response.json({ tokens: tokens.map(token => token.codePointAt(0)) });
            case "/apply-template": {
              if (openReasoning) return Response.json({ prompt: "<|assistant|>\n<think>" });
              const messages = body.messages as Array<{ content: string }>;
              questionContents.push(messages.at(-1)!.content);
              return Response.json({ prompt: messages.map(message => message.content).join("\n") + "\n<assistant>" });
            }
            case "/completion": {
              const prompt = String(body.prompt);
              prompts.push(prompt);
              const labels = prompt.includes("Answer Yes or No.") ? ["Yes", "No"] : ["A", "B"];
              return Response.json({ completion_probabilities: [{ top_logprobs: labels.map((label, i) => ({
                id: label.codePointAt(0), token: label, logprob: -0.1 - i,
              })) }] });
            }
            default: return new Response("unexpected classifier request", { status: 404 });
          }
        },
      });
      try {
        // The classifier uses its own endpoint, so its requests do not consume chat turns.
        const result = await classify(env, { state: { message: "Payouts failed" }, questions },
          `http://127.0.0.1:${server.port}`);
        assert(result.stopReason === "stop" && prompts.length === Object.keys(questions).length && tokenizations > 0,
          JSON.stringify({ result, prompts, tokenizations }));
        return { prompts, questionContents };
      } finally {
        server.stop(true);
      }
    };

    await runScenario("llama.cpp sends the same prompt prefix for choice and yes/no questions", async (env) => {
      const { questionContents } = await withLlama(env, {
        team: choiceQuestion,
        urgent: { type: "bool", instructions: "Is it urgent?", criteria: {
          true: "The user needs help soon", false: "No time pressure",
        } },
      });
      const [team, urgent] = questionContents;
      const prefix = (prompt: string) => prompt.slice(0, prompt.lastIndexOf("Question:"));
      assert(questionContents.length === 2 && prefix(team) === prefix(urgent) &&
        prefix(team).includes("Payouts failed") && team.endsWith("Answer with one letter.") &&
        urgent.endsWith("No means: No time pressure\n\nAnswer Yes or No."), JSON.stringify(questionContents));
      return "choice and yes/no prompts shared a prefix and ended with their own answer instructions";
    });

    await runScenario("[#12770] llama.cpp closes a reasoning block left open by the template", async (env) => {
      const { prompts } = await withLlama(env, { team: choiceQuestion }, true);
      assert(prompts[0] === "<|assistant|>\n<think></think>", JSON.stringify(prompts));
      return "the completion request closed the template's reasoning block before reading label probabilities";
    });

    const withLoginPty = async <T>(
      env: IsolatedEnv, args: string[], action: (pty: ReturnType<typeof startPty>) => Promise<T>,
    ): Promise<T> => {
      const pty = startPty([bin, "auth", "login", ...args], env.env, env.cwd);
      try {
        return await action(pty);
      } finally {
        await disposePty(pty);
      }
    };

    const openAiLoginName = "OpenAI (ChatGPT subscription)";
    await runScenario("[#19180] Forced API-key login saves and announces the credential", async (env) => {
      await withLoginPty(env, ["openai", "--api-key"], async pty => {
        await waitPtyText(pty, `Enter ${openAiLoginName} API key: `);
        pty.terminal.write("batch-key\r");
        assert(await waitPtyExit(pty) === 0 && pty.raw().includes(`Saved API key for ${openAiLoginName}.`), pty.raw());
      });
      const stored = JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8"));
      const res = await printStoredKey(env);
      assert(stored.openai?.type === "api_key" && stored.openai.key === "batch-key" &&
        res.code === 0 && res.stdout === "batch-key\n" && mock.requests.length === 0, res.stderr || res.stdout);
      return "the live key prompt saved a credential readable by a second CLI process";
    });

    await runScenario("[#19179] Login reports a saved credential when local model synchronization fails", async (env) => {
      // Invalid UTF-8 makes the local snapshot unreadable after the credential is saved.
      writeFileSync(join(env.agentDir, "models-store.json"), Buffer.from([0xff]));
      await withLoginPty(env, ["openai", "--api-key"], async pty => {
        await waitPtyText(pty, "API key:");
        pty.terminal.write("saved-before-sync\r");
        assert(await waitPtyExit(pty) === 1 &&
          pty.raw().includes(`Saved API key for ${openAiLoginName}, but local model state could not be synchronized:`), pty.raw());
      });
      const stored = JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8"));
      assert(stored.openai?.type === "api_key" && stored.openai.key === "saved-before-sync", JSON.stringify(stored));
      return "the failure reported synchronization while the credential was committed on disk";
    });

    await runScenario("Cancelling the API-key prompt leaves credentials absent", async (env) => {
      await withLoginPty(env, ["openai", "--api-key"], async pty => {
        await waitPtyText(pty, "API key:");
        pty.terminal.write("\x04");
        assert(await waitPtyExit(pty) === 1 && pty.raw().includes("Login cancelled."), pty.raw());
      });
      assert(!existsSync(join(env.agentDir, "auth.json")) && mock.requests.length === 0, "cancellation wrote a credential");
      return "terminal EOF cancelled login before any credential was saved";
    });

    const browserRecorder = (env: IsolatedEnv) => {
      const dir = join(env.root, "bin");
      const openedPath = join(env.root, "opened-url");
      mkdirSync(dir);
      writeFileSync(join(dir, "xdg-open"), '#!/bin/sh\nprintf "%s\\n" "$1" > "$TEST_OPENED_URL"\n', { mode: 0o700 });
      env.env.PATH = dir + ":" + env.env.PATH;
      env.env.TEST_OPENED_URL = openedPath;
      return openedPath;
    };

    const finishBrowserLogin = async (login: Awaited<ReturnType<typeof authLoginCallback>>) => {
      const response = await fetch(oauthCallbackUrl(login.redirectUrl, "batch-browser-code", login.state, chatGptClientId), {
        signal: AbortSignal.timeout(5_000),
      });
      assert(response.ok, await response.text());
      assert(await waitPtyExit(login.pty) === 0 && login.pty.raw().includes("Logged in to"), login.pty.raw());
      assert(mock.requests.some(req => req.path === "/oauth/token" && req.body.code === "batch-browser-code" &&
        req.body.client_id === chatGptClientId), "the browser code was not exchanged with the issued client ID");
    };

    await runScenario("Default OpenAI account login opens the browser", async (env) => {
      const openedPath = browserRecorder(env);
      const login = await authLoginCallback(env, openAiLoginName);
      try {
        await waitUntil(() => existsSync(openedPath), 3_000, "browser launch");
        assert(readFileSync(openedPath, "utf8").trim() === login.authUrl.href &&
          !login.pty.raw().includes("Select 1-"), login.pty.raw());
        await finishBrowserLogin(login);
        const stored = JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8"));
        assert(stored.openai?.type === "oauth" && stored.openai.access === "oauth-live-access", JSON.stringify(stored));
      } finally {
        await disposePty(login.pty);
      }
      return "the default browser sign-in persisted the access token from the callback";
    });

    await runScenario("Headless OpenAI account login completes through the callback", async (env) => {
      const openedPath = browserRecorder(env);
      const login = await authLoginCallback(env, "openai", ["--no-browser"]);
      try {
        await finishBrowserLogin(login);
        assert(!existsSync(openedPath) && !login.pty.raw().includes("Select 1-"), login.pty.raw());
        const stored = JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8"));
        assert(stored.openai?.type === "oauth" && stored.openai.access === "oauth-live-access", JSON.stringify(stored));
      } finally {
        await disposePty(login.pty);
      }
      return "the callback completed without launching a browser or showing a method chooser";
    });

    const routeFlags = BASE_FLAGS.filter(flag => flag !== "--no-extensions" && flag !== "--no-session");
    const writeRouter = (env: IsolatedEnv, route: string, extra = "") => {
      const path = join(env.root, "router.mjs");
      writeFileSync(path, `
        import { appendFileSync } from "node:fs";
        const physical = (id) => ({
          provider: "s5-oai", id, api: "openai-completions",
          baseUrl: ${JSON.stringify(mock.origin + "/v1")}, contextWindow: 128000,
          maxTokens: 4096, reasoning: id === "reasoning-model",
        });
        export default pi => {
          ${extra}
          pi.registerVirtualModel({
            provider: "router", id: "auto", name: "Auto", thinkingLevels: ["off", "low", "high"],
            route(request) {
              appendFileSync(${JSON.stringify(join(env.root, "route.jsonl"))}, JSON.stringify({
                reason: request.reason, previous: request.previous?.model.id,
                failed: request.failed?.model.id, thinking: request.thinkingLevel, state: request.state,
              }) + "\\n");
              ${route}
            },
          });
        };
      `);
      return ["-e", path];
    };
    const routeLog = (env: IsolatedEnv) => parseJsonLines(readFileSync(join(env.root, "route.jsonl"), "utf8"));

    const seedVirtual = (env: IsolatedEnv) => {
      const path = join(env.sessionsDir, "routing.jsonl");
      const timestamp = "2026-12-31T00:00:00.000Z";
      writeFileSync(path, [
        { type: "session", version: 3, id: "routing", timestamp, cwd: env.cwd },
        { type: "model_change", id: "r0", parentId: null, timestamp, provider: "router", modelId: "auto" },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      return path;
    };
    const withRouterRpc = async (
      env: IsolatedEnv, path: string, extension: string[], action: (rpc: RpcClient) => Promise<void>, extra: string[] = [],
    ) => {
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        ...defaultModelsConfig(mock.origin).providers,
        router: { api: "pi-virtual", baseUrl: mock.origin + "/router", apiKey: "local-router-key",
          models: [{ id: "auto", reasoning: true, contextWindow: 1000, maxTokens: 100 }] },
      } }));
      const rpc = new RpcClient(bin, [...routeFlags, ...extension, "--session", path, "--mode", "rpc", ...extra], env);
      try {
        await action(rpc);
      } finally {
        await rpc.close();
      }
    };
    const routerSelection = async (rpc: RpcClient) => {
      rpc.send({ id: "state", type: "get_state" });
      const response = await rpc.waitForResponse("state");
      assert(response.success, JSON.stringify(response));
      return (response.data as { model: { provider: string; id: string; contextWindow: number; maxTokens: number } }).model;
    };
    const routedPrompt = async (rpc: RpcClient, id: string, message: string) => {
      rpc.send({ id, type: "prompt", message });
      const res = await rpc.waitForResponse(id);
      assert(res.success, JSON.stringify(res));
      return await rpc.waitFor(event => event.type === "agent_settled", "routed turn settled");
    };
    const defaultRoute = 'return { model: physical("mock-model"), thinkingLevel: "off" };';

    await runScenario("Routing to a model without reasoning removes the router's requested thinking", async (env) => {
      const path = seedVirtual(env);
      const extension = writeRouter(env, 'return { model: physical("mock-model"), thinkingLevel: "high" };');
      mock.setTurns([{ text: "routed answer" }]);
      await withRouterRpc(env, path, extension, async rpc => {
        const model = await routerSelection(rpc);
        assert(model.provider === "router" && model.id === "auto",
          JSON.stringify(model));
        await routedPrompt(rpc, "route", "Route with low thinking");
      }, ["--thinking", "low"]);
      assert(routeLog(env).length === 1 && routeLog(env)[0].reason === "user" && mock.requests.length === 1 &&
        mock.requests[0].body.model === "mock-model" && mock.requests[0].body.reasoning_effort === undefined,
        JSON.stringify(mock.requests.map(req => ({ model: req.body.model, effort: req.body.reasoning_effort }))));
      return "the router requested high thinking and the physical request omitted reasoning effort";
    });

    await runScenario("Before-start extension context leaves a prompt classified as a user turn", async (env) => {
      const path = seedVirtual(env);
      const extension = writeRouter(env, defaultRoute,
        'pi.on("before_agent_start", () => ({ message: { customType: "context", content: "Extra route context", display: false } }));');
      await withRouterRpc(env, path, extension, async rpc => {
        await routedPrompt(rpc, "one", "First prompt");
        await routedPrompt(rpc, "two", "Second prompt");
      });
      assert(Bun.deepEquals(routeLog(env).map(row => row.reason), ["user", "user"]) && mock.requests.length === 2 &&
        mock.requests.every(req => req.rawBody.includes("Extra route context")), JSON.stringify(mock.requests));
      return "both physical requests included extension context and both route reasons were user";
    });

    await runScenario("Router state persists across a tool continuation and session reopen", async (env) => {
      const path = seedVirtual(env);
      const extension = writeRouter(env, `
        const state = request.reason === "continuation" ? request.state : { turns: (request.state?.turns ?? 0) + 1 };
        return { model: physical("mock-model"), thinkingLevel: "off", state };
      `);
      mock.setTurns([{ toolCalls: [{ id: "route_read", name: "read", arguments: { path: "a.txt" } }] },
        { text: "first answer" }, { text: "second answer" }]);
      for (const [id, message] of [["one", "Read a.txt"], ["two", "Continue the session"]]) {
        await withRouterRpc(env, path, extension, rpc => routedPrompt(rpc, id, message).then(() => {}), ["--tools", "read"]);
      }
      const routes = routeLog(env);
      const stored = parseJsonLines(readFileSync(path, "utf8")).filter(row => row.customType === "pi.virtual-model-state");
      assert(Bun.deepEquals(routes.map(row => [row.reason, row.state]), [
        ["user", undefined], ["continuation", { turns: 1 }], ["user", { turns: 1 }],
      ]) && Bun.deepEquals(stored.map(row => row.data), [
        { provider: "router", modelId: "auto", state: { turns: 1 } },
        { provider: "router", modelId: "auto", state: { turns: 2 } },
      ]) && mock.requests.length === 3, JSON.stringify({ routes, stored }));
      return "the continuation reused state and reopening the branch recovered it from disk";
    });

    await runScenario("[#22175] Physical routing does not append a model change for each prompt", async (env) => {
      const path = seedVirtual(env);
      const extension = writeRouter(env, defaultRoute);
      mock.setTurns([{ text: "first routed answer" }, { text: "second routed answer" }]);
      await withRouterRpc(env, path, extension, async rpc => {
        await routedPrompt(rpc, "one", "First prompt");
        await routedPrompt(rpc, "two", "Second prompt");
        const selected = await routerSelection(rpc);
        assert(selected.provider === "router" && selected.id === "auto", JSON.stringify(selected));
      });
      const rows = parseJsonLines(readFileSync(path, "utf8"));
      const changes = rows.filter(row => row.type === "model_change");
      const physical = rows.flatMap(row => {
        const message = row.message as { role: string; model: string } | undefined;
        return message?.role === "assistant" ? [message.model] : [];
      });
      assert(changes.length === 1 && changes[0].provider === "router" && changes[0].modelId === "auto" &&
        Bun.deepEquals(physical, ["mock-model", "mock-model"]), JSON.stringify(rows));
      return "one virtual selection persisted alongside two physical assistant responses";
    });

    const studioImage = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
    const openRouterImage = {
      id: "img-1",
      choices: [{ finish_reason: "stop", message: {
        content: "Here is your image.",
        images: [{ image_url: `data:image/png;base64,${TINY_PNG_BASE64}` }],
      } }],
    };
    const generateStudioImage = async (
      env: IsolatedEnv,
      api: "pi-image" | "openrouter-chat-images" | "openrouter-images",
      body: unknown,
      {
        status = 200,
        input = [{ type: "text", text: "A compass rose" }] as Record<string, unknown>[],
        output = ["image"],
        options = {},
        reference = false,
        queueProviderResponse = true,
      } = {},
    ) => {
      const result = await runModelTool(env, {
        baseUrl: mock.origin + "/studio/v1", apiKey: "studio-key",
        models: [{ type: "image", id: "image-model", api, input: reference ? ["text", "image"] : ["text"], output }],
      }, `
        const model = await models.getModelOfType("image", "studio", "image-model");
        return await models.generateImages(model, { input: ${JSON.stringify(input)} }, ${JSON.stringify(options)});
      `, queueProviderResponse ? [{ httpStatus: status, httpBody: JSON.stringify(body) }] : []);
      const requests = mock.requests.filter(req => req.path.startsWith("/studio/"));
      const endpoint = { "pi-image": "image", "openrouter-chat-images": "chat/completions", "openrouter-images": "images" }[api];
      const path = `/studio/v1/${endpoint}`;
      assert(requests.every(req => req.path === path && req.method === "POST" &&
        req.headers.authorization === "Bearer studio-key" && req.body.model === "image-model"), JSON.stringify(requests));
      return { result, requests };
    };

    await runScenario("[#13204] An image-only OpenRouter model requests only image output", async (env) => {
      const { result, requests } = await generateStudioImage(env, "openrouter-chat-images", openRouterImage);
      assert(requests.length === 1 && Bun.deepEquals(requests[0].body.modalities, ["image"]) &&
        requests[0].body.image_config === undefined, JSON.stringify(requests));
      assert(result.output.some((block: unknown) => Bun.deepEquals(block, studioImage)), JSON.stringify(result));
      return "the image was decoded and the request used only the image modality without image_config";
    });

    await runScenario("[#13205] OpenRouter maps image options and requests text when the catalog declares it", async (env) => {
      const { result, requests } = await generateStudioImage(env, "openrouter-chat-images", openRouterImage, {
        output: ["text", "image"], options: { aspectRatio: "16:9", size: "2K" },
      });
      assert(requests.length === 1 && Bun.deepEquals(requests[0].body.image_config, {
        aspect_ratio: "16:9", image_size: "2K",
      }) && Bun.deepEquals(requests[0].body.modalities, ["image", "text"]) &&
        requests[0].body.stream === false, JSON.stringify(requests));
      assert(result.stopReason === "stop" && Bun.deepEquals(result.output, [
        { type: "text", text: "Here is your image." }, studioImage,
      ]), JSON.stringify(result));
      return "the request carried image_config and both output modalities, and the result retained both blocks";
    });

    await runScenario("[#13207] OpenRouter reports missing choices, top-level errors, and native finish reasons", async (env) => {
      for (const [body, message] of [
        [{ id: "gen-empty", error: { message: null, code: null }, choices: [] }, "Provider returned no choices"],
        [{ id: "gen-choice-err", error: { code: 503, message: "Top-level error" }, choices: [
          { finish_reason: "error", error: { message: "   ", code: "" }, message: { content: null } },
        ] }, "Top-level error"],
        [{ id: "gen-native-reason", choices: [
          { finish_reason: "error", native_finish_reason: "IMAGE_SAFETY", message: { content: null } },
        ] }, "Provider finish_reason: error (native_finish_reason: IMAGE_SAFETY)"],
      ] as const) {
        mock.reset();
        const { result, requests } = await generateStudioImage(env, "openrouter-chat-images", body);
        assert(requests.length === 1 && result.stopReason === "error" && result.errorMessage === message, JSON.stringify(result));
      }
      return "all three failure responses produced their expected diagnostics";
    });

    await runScenario("[#13210] OpenRouter chat image generation makes one attempt by default", async (env) => {
      const { result, requests } = await generateStudioImage(env, "openrouter-chat-images", {
        error: { message: "Upstream error" },
      }, { status: 500 });
      assert(requests.length === 1 && result.stopReason === "error", JSON.stringify({ result, requests }));
      return "the HTTP 500 ended generation after one attempt";
    });

    await runScenario("OpenRouter image HTTP errors discard images and usage from the body", async (env) => {
      const { result, requests } = await generateStudioImage(env, "openrouter-chat-images", {
        ...openRouterImage, usage: { prompt_tokens: 15, completion_tokens: 34, cost: 0.042, is_byok: false },
      }, { status: 500 });
      assert(requests.length === 1 && result.stopReason === "error" && result.errorMessage.includes("500") &&
        Bun.deepEquals(result.output, []) && result.usage === undefined, JSON.stringify(result));
      return "the CLI reported the HTTP failure without presenting generated output or usage";
    });

    await runScenario("[#13271] Pi Image returns an error result for an HTTP error envelope", async (env) => {
      const { result, requests } = await generateStudioImage(env, "pi-image", {
        error: { message: "Insufficient credits", code: "insufficient_credits" },
      }, { status: 402 });
      assert(requests.length === 1 && result.stopReason === "error" && Bun.deepEquals(result.output, []) &&
        result.errorMessage.includes("Insufficient credits"), JSON.stringify(result));
      return "the HTTP 402 surfaced the backend diagnostic and empty output";
    });

    await runScenario("[#13273] Pi Image rejects malformed image blocks", async (env) => {
      const { result, requests } = await generateStudioImage(env, "pi-image", {
        output: [{ ...studioImage, data: "" }],
      });
      assert(requests.length === 1 && result.stopReason === "error" && Bun.deepEquals(result.output, []) &&
        result.errorMessage.includes("invalid image block"), JSON.stringify(result));
      return "an empty data field invalidated the output block";
    });

    await runScenario("[#13274] Pi Image forwards reference images only for models that support them", async (env) => {
      const input = [studioImage, { type: "text", text: "Make it blue" }];
      const body = { output: [studioImage] };
      const allowed = await generateStudioImage(env, "pi-image", body, { input, reference: true });
      assert(allowed.result.stopReason === "stop" && allowed.requests.length === 1 &&
        Bun.deepEquals(allowed.requests[0].body.context, { input }), JSON.stringify(allowed));
      const rejected = await generateStudioImage(env, "pi-image", body, { input, queueProviderResponse: false });
      assert(rejected.result.stopReason === "error" && rejected.result.errorMessage.includes("does not support image input") &&
        rejected.requests.length === 1, JSON.stringify(rejected));
      return "the image reached the capable model and the text-only model made no image request";
    });

    await runScenario("Pi Image falls back to summed counts for a negative reported token total", async (env) => {
      const { result, requests } = await generateStudioImage(env, "pi-image", {
        output: [studioImage], usage: { input: 1000, output: 2000, cacheRead: 30, cacheWrite: 40, totalTokens: -1 },
      });
      assert(requests.length === 1 && result.stopReason === "stop" && result.usage?.totalTokens === 3070,
        JSON.stringify(result));
      return "the invalid total was replaced by the sum of input, output, cache reads, and cache writes";
    });

    await runScenario("[#13218] OpenRouter Images handles HTTP failure, empty data, and missing media types", async (env) => {
      const http = await generateStudioImage(env, "openrouter-images", { error: { message: "Resolution not supported" } }, {
        status: 500,
      });
      assert(http.requests.length === 1 && http.result.stopReason === "error" &&
        http.result.errorMessage.includes("500") && http.result.errorMessage.includes("Resolution not supported"),
        JSON.stringify(http));
      mock.reset();
      const empty = await generateStudioImage(env, "openrouter-images", { data: [] });
      assert(empty.requests.length === 1 && empty.result.stopReason === "error" &&
        empty.result.errorMessage === "Provider returned no images", JSON.stringify(empty));
      mock.reset();
      const missing = await generateStudioImage(env, "openrouter-images", {
        created: 1, data: [{ b64_json: TINY_PNG_BASE64, media_type: "image/png" }, { b64_json: TINY_PNG_BASE64 }],
      });
      assert(missing.requests.length === 1 && missing.result.stopReason === "error" &&
        Bun.deepEquals(missing.result.output, []) &&
        missing.result.errorMessage === "Provider returned an image without a media type", JSON.stringify(missing));
      return "HTTP failure made one attempt, while empty and partially malformed success bodies returned errors";
    });

    const probeLlama = async (
      env: IsolatedEnv,
      context: unknown,
      next: (prompt: string, depth: number) => Record<string, number>,
      tokenize = (content: string) => (content.match(/Yes|No|[\s\S]/gu) ?? []).map(token => token.codePointAt(0)),
    ) => {
      const requests: { path: string; body: Record<string, unknown>; authorization: string | null }[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(req) {
          const path = new URL(req.url).pathname;
          const body = await req.json() as Record<string, unknown>;
          requests.push({ path, body, authorization: req.headers.get("authorization") });
          if (path === "/tokenize") {
            return Response.json({ tokens: tokenize(String(body.content)) });
          }
          if (path === "/apply-template") {
            const messages = body.messages as { content: string }[];
            return Response.json({ prompt: messages.map(message => message.content).join("\n") + "\n<assistant>" });
          }
          if (path === "/completion") {
            const scores = next(String(body.prompt), Number(body.n_probs));
            return Response.json({ completion_probabilities: [{ top_logprobs: Object.entries(scores).map(([token, logprob]) => ({
              id: token.codePointAt(0), token, logprob,
            })) }] });
          }
          return new Response("unexpected classifier request", { status: 404 });
        },
      });
      try {
        const result = await classify(env, context, `http://127.0.0.1:${server.port}`);
        return { result, requests };
      } finally {
        await server.stop(true);
      }
    };

    await runScenario("[#12769] llama.cpp retries deeper readouts and fails when a label never ranks", async (env) => {
      const context = { state: {}, questions: { pick: { type: "choice", instructions: "Pick one", criteria: { a: "", b: "" } } } };
      const depths = (requests: Awaited<ReturnType<typeof probeLlama>>["requests"]) =>
        requests.filter(req => req.path === "/completion").map(req => req.body.n_probs);
      const recovered = await probeLlama(env, context, (_prompt, depth): Record<string, number> =>
        depth < 4096 ? { A: -0.1 } : { A: -0.1, B: -9 });
      assert(recovered.result.stopReason === "stop" && Bun.deepEquals(depths(recovered.requests), [256, 4096]),
        JSON.stringify(recovered));
      mock.reset();
      const failed = await probeLlama(env, context, () => ({ A: -0.1 }));
      assert(failed.result.stopReason === "error" && Bun.deepEquals(failed.result.answers, {}) &&
        failed.result.errorMessage.includes("did not rank labels B for pick within the top 32768 tokens") &&
        Bun.deepEquals(depths(failed.requests), [256, 4096, 32768]), JSON.stringify(failed));
      return "the second readout recovered a missing label, while exhaustion returned no answers";
    });

    await runScenario("[#12771] llama.cpp falls back from reply-position tokens and rejects split labels", async (env) => {
      const characterTokens = (content: string) => Array.from(content, character => character.codePointAt(0));
      const merged = await probeLlama(env, {
        state: {}, questions: { pick: { type: "choice", instructions: "Pick", criteria: { a: "", b: "" } } },
      }, () => ({ A: -0.1, B: -2.5 }),
      content => content.startsWith("\n") && content.length > 1 ? [1000] : characterTokens(content));
      const tokenized = merged.requests.filter(req => req.path === "/tokenize").map(req => req.body.content);
      assert(merged.result.stopReason === "stop" && ["\nA", "\nB", "A", "B"].every(label => tokenized.includes(label)),
        JSON.stringify(merged));
      mock.reset();
      const split = await probeLlama(env, {
        state: {}, questions: { ok: { type: "bool", instructions: "OK?", criteria: { true: "", false: "" } } },
      }, () => ({ Yes: -0.1, No: -2.5 }), characterTokens);
      assert(split.result.stopReason === "error" && split.result.errorMessage.includes('Label "Yes" is not a single token for llama-judge'),
        JSON.stringify(split));
      return "merged reply-position tokens fell back to plain labels, while a split Yes label stopped classification";
    });

    await runScenario("[#21820] A routing failure reports the virtual model and preserves the last physical limits", async (env) => {
      const path = seedVirtual(env);
      const extension = writeRouter(env, `
        if (request.previous) throw new Error("router unavailable");
        return { model: { ...physical("reasoning-model"), contextWindow: 50_000 }, thinkingLevel: "high" };
      `);
      mock.setTurns([{ text: "answer", usage: { input: 10, output: 2 } }]);
      await withRouterRpc(env, path, extension, async rpc => {
        await routedPrompt(rpc, "one", "Hello");
        await routedPrompt(rpc, "two", "Again");
        rpc.send({ id: "stats", type: "get_session_stats" });
        const stats = await rpc.waitForResponse("stats");
        const data = stats.data as { contextUsage?: { contextWindow?: number } };
        assert(stats.success && data.contextUsage?.contextWindow === 50_000, JSON.stringify(stats));
      });
      const transcript = parseJsonLines(readFileSync(path, "utf8")).filter(row => row.type === "message");
      const last = transcript.at(-1)?.message as Record<string, unknown> | undefined;
      assert(last?.role === "assistant" && last.provider === "router" && last.model === "auto" &&
        last.stopReason === "error" && String(last.errorMessage).includes("router unavailable") &&
        mock.requests.length === 1, JSON.stringify({ last, requests: mock.requests }));
      return "the virtual error was persisted and context usage retained the physical model's 50,000-token window";
    });

    await runScenario("[#21821] Auto-compaction uses the context window of the routed model", async (env) => {
      const path = seedVirtual(env);
      const extension = writeRouter(env,
        'return { model: { ...physical("reasoning-model"), contextWindow: 50_000 }, thinkingLevel: "high" };');
      const message = "x".repeat(80_000);
      mock.setTurns([
        { text: "short answer", usage: { input: 20, output: 3 } },
        { text: "long answer", usage: { input: 20_025, output: 20 } },
      ]);
      await withRouterRpc(env, path, extension, async rpc => {
        rpc.send({ id: "state-check", type: "get_state" });
        const state = await rpc.waitForResponse("state-check");
        const data = state.data as { autoCompactionEnabled: boolean; model: { contextWindow: number } };
        assert(state.success && data.autoCompactionEnabled && data.model.contextWindow === 1000, JSON.stringify(state));
        await routedPrompt(rpc, "one", "Hello");
        await routedPrompt(rpc, "two", message);
        assert(!rpc.hasBufferedEvent("compaction_start"), "the long prompt triggered compaction");
      });
      assert(mock.requests.length === 2 && mock.requests.every(req => req.body.model === "reasoning-model") &&
        mock.requests[1].rawBody.includes(message), `expected two physical requests, got ${mock.requests.length}`);
      return "the roughly 20,000-token turn fit the routed 50,000-token context without compaction";
    }, { settingsRaw: JSON.stringify({ compaction: { enabled: true }, cacheWarming: "off" }) });

    const assertTierCosts = async (
      env: IsolatedEnv,
      tiers: Record<string, number>[],
      cases: { cacheWrite: number; cost: number[] }[],
    ) => {
      const provider = defaultModelsConfig(mock.origin).providers["s5-oai"];
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: { "s5-oai": {
        ...provider,
        models: [{ id: "cost-tier-probe", name: "Cost tier probe",
          cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25, tiers } }],
      } } }));
      for (const { cacheWrite, cost } of cases) {
        mock.reset();
        mock.setTurns([{ text: "Priced response", usage: { input: 200_000, output: 100_000, cacheRead: 72_000, cacheWrite } }]);
        const res = await runMito(bin, modelArgs("s5-oai", "cost-tier-probe", ["--mode", "json", "Price this turn"]), env);
        assert(res.code === 0 && mock.requests.length === 1, res.stderr || res.stdout);
        const usage = messageUsage(lastAssistant(parseJsonLines(res.stdout)));
        const rates = usage.cost as Record<string, number>;
        assert(usage.input === 200_000 && usage.output === 100_000 && usage.cacheRead === 72_000 &&
          usage.cacheWrite === cacheWrite, JSON.stringify(usage));
        for (const [index, key] of ["input", "output", "cacheRead", "cacheWrite"].entries()) {
          assert(Math.abs(rates[key] - cost[index]) < 1e-10, JSON.stringify(usage));
        }
      }
    };
    const requestTier = { inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 };

    await runScenario("[#12846] Request pricing changes only above the prompt token threshold", async (env) => {
      await assertTierCosts(env, [requestTier], [
        { cacheWrite: 0, cost: [1, 3, 0.036, 0] },
        { cacheWrite: 1, cost: [2, 4.5, 0.072, 0.0000125] },
      ]);
      return "one cache-write token crossed the threshold and changed all four rates";
    });

    await runScenario("The first pricing tier wins when two tiers share the highest matching threshold", async (env) => {
      await assertTierCosts(env, [requestTier, { ...requestTier, output: 90 }], [
        { cacheWrite: 1, cost: [2, 4.5, 0.072, 0.0000125] },
      ]);
      return "the live assistant usage applied the first tier's output rate";
    });

    const classifierContext = {
      state: { message: "Help! My payouts have been failing for 3 days." },
      questions: {
        team: { type: "choice", instructions: "Which team should handle this?", criteria: {
          billing: "Payments and refunds", technical: "Bugs and outages", sales: "",
        } },
        urgent: { type: "bool", instructions: "Does this convey urgency?", criteria: {
          true: "The user needs help soon", false: "No time pressure",
        } },
        severity: { type: "score", instructions: "How severe is this?", criteria: ["low", "medium", "high"] },
      },
    };

    await runScenario("[#12766] All three llama.cpp question types share the prompt before the final question", async (env) => {
      const { result, requests } = await probeLlama(env, classifierContext, (prompt): Record<string, number> => {
        if (prompt.includes("Answer Yes or No.")) return { Y: -0.05, N: -3 };
        if (prompt.includes("Answer with one level number.")) return { "2": -0.2, "1": -1.8, "0": -4 };
        return { B: -0.3, A: -1.5, C: -3 };
      });
      const prompts = requests.filter(req => req.path === "/apply-template").map(req => {
        const messages = req.body.messages as { content: string }[];
        return messages.at(-1)!.content;
      });
      const [team, urgent, severity] = prompts;
      const prefix = (prompt: string) => prompt.slice(0, prompt.lastIndexOf("Question:"));
      assert(result.stopReason === "stop" && prompts.length === 3 && prefix(team).length > 0 &&
        prefix(urgent) === prefix(team) && prefix(severity) === prefix(team) &&
        urgent.endsWith("No means: No time pressure\n\nAnswer Yes or No.") &&
        severity.endsWith("2. high\n\nAnswer with one level number."), JSON.stringify({ result, prompts }));
      return "choice, yes/no, and score prompts shared an identical prefix and kept their own answer instructions";
    });

    type GoogleToolContent = {
      role: string;
      parts: {
        text?: string;
        inlineData?: { mimeType: string; data: string };
        functionResponse?: { response: unknown; parts?: { inlineData?: { mimeType: string; data: string } }[] };
      }[];
    };
    const readToolHistory = async (env: IsolatedEnv, model: string, whitespace = false) => {
      const provider = "s5-google";
      const api = "google-generative-ai";
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: { [provider]: {
        ...defaultModelsConfig(mock.origin).providers[provider],
        models: [{ id: model, name: model, input: ["text", "image"] }],
      } } }));
      const session = join(env.sessionsDir, "tool-history.jsonl");
      const timestamp = new Date().toISOString();
      const toolCall = (id: string, path: string) => ({ type: "toolCall", id, name: "read", arguments: { path } });
      const toolResult = (toolCallId: string, content: unknown[]) =>
        ({ role: "toolResult", toolCallId, toolName: "read", content, isError: false, timestamp: Date.now() });
      const textBlock = (text: string) => ({ type: "text", text });
      const history = [
        { role: "user", content: [textBlock("read the files")], timestamp: Date.now() },
        { role: "assistant", api, provider, model, stopReason: "toolUse", timestamp: Date.now(),
          content: [toolCall("call_a", "a.txt"), toolCall("call_img", "image.png"), toolCall("call_b", "b.txt")] },
        toolResult("call_a", [textBlock(whitespace ? "\r\n" : "alpha text")]),
        toolResult("call_img", whitespace ? [textBlock(" \n"), studioImage] : [studioImage]),
        toolResult("call_b", [textBlock("beta text")]),
      ];
      writeFileSync(session, [
        { type: "session", version: 3, id: "tool-history", timestamp, cwd: env.cwd },
        ...history.map((message, index) => ({ type: "message", id: "m" + index,
          parentId: index ? "m" + (index - 1) : null, timestamp, message })),
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      const prompt = "Summarize the completed reads";
      mock.setTurns([{ text: "Read history received" }]);
      const res = await runMito(bin, modelArgs(provider, model, ["--session", session, "--print", prompt])
        .filter(flag => flag !== "--no-session"), env);
      assert(res.code === 0 && res.stdout.includes("Read history received") && mock.requests.length === 1 &&
        mock.requests[0].path === `/v1beta/models/${model}:streamGenerateContent`, res.stderr || res.stdout);
      const contents = mock.requests[0].body.contents as GoogleToolContent[];
      assert(Bun.deepEquals(contents.at(-1), { role: "user", parts: [{ text: prompt }] }), JSON.stringify(contents));
      return contents.slice(0, -1);
    };
    const inlineImage = { mimeType: "image/png", data: TINY_PNG_BASE64 };

    await runScenario("[#12616] Gemini 2.5 interleaves a synthetic image turn between function responses", async (env) => {
      const contents = await readToolHistory(env, "gemini-2.5-flash");
      assert(contents.length === 5 && contents[2].parts.length === 2 &&
        contents[2].parts.every(part => part.functionResponse) && contents[3].parts[0]?.text === "Tool result image:" &&
        Bun.deepEquals(contents[3].parts[1]?.inlineData, inlineImage) && contents[4].parts[0]?.functionResponse,
        JSON.stringify(contents));
      return "the image was emitted in its own user turn before the final text tool result";
    });

    await runScenario("[#12617] Gemini 3 nests the image inside the matching function response", async (env) => {
      const contents = await readToolHistory(env, "gemini-3-pro-preview");
      const responses = contents[2]?.parts;
      assert(contents.length === 3 && responses?.length === 3 && responses[1].functionResponse?.parts?.length === 1 &&
        Bun.deepEquals(responses[1].functionResponse.parts[0]?.inlineData, inlineImage), JSON.stringify(contents));
      return "three tool results occupied one turn, with the image attached to the middle result";
    });

    await runScenario("[#12618] A prefixed Gemini 4 ID retains nested function response images", async (env) => {
      const contents = await readToolHistory(env, "randomprefix-gemini-4-argon");
      assert(contents.length === 3 &&
        Bun.deepEquals(contents[2].parts[1]?.functionResponse?.parts?.[0]?.inlineData, inlineImage),
        JSON.stringify(contents));
      return "the model ID prefix did not change image routing";
    });

    await runScenario("[#12619] Gemini ignores whitespace-only text in function results", async (env) => {
      const contents = await readToolHistory(env, "gemini-3-pro-preview", true);
      const responses = contents[2]?.parts.map(part => part.functionResponse?.response);
      assert(Bun.deepEquals(responses, [{ output: "" }, { output: "(see attached image)" }, { output: "beta text" }]),
        JSON.stringify(contents));
      return "the empty result, image placeholder, and nonempty text were all distinct";
    });

    await runScenario("[#13124] Completions batches consecutive tool-result images in one user message", async (env) => {
      for (const name of ["one.png", "two.png"]) {
        writeFileSync(join(env.cwd, name), Buffer.from(TINY_PNG_BASE64, "base64"));
      }
      mock.setTurns([{ toolCalls: [
        { id: "tool-1", name: "read", arguments: { path: "one.png" } },
        { id: "tool-2", name: "read", arguments: { path: "two.png" } },
      ] }, { text: "Both images received" }]);
      const res = await runMito(bin, modelArgs("s5-oai", "mock-model", ["--tools", "read", "--print", "Read the images"]), env);
      assert(res.code === 0 && res.stdout.includes("Both images received") && mock.requests.length === 2, res.stderr || res.stdout);
      const messages = (mock.requests[1].body.messages as { role: string; content: unknown }[])
        .filter(message => message.role !== "system" && message.role !== "developer");
      const images = messages.at(-1)?.content;
      assert(Bun.deepEquals(messages.map(message => message.role), ["user", "assistant", "tool", "tool", "user"]) &&
        Array.isArray(images) && images.filter(part => part.type === "image_url").length === 2, JSON.stringify(messages));
      return "two consecutive tool responses were followed by one user message containing both images";
    });

    await runScenario("[#19185] Cancelling API-key login reports cancellation without saving credentials", async (env) => {
      await withLoginPty(env, ["openai", "--api-key"], async pty => {
        await waitPtyText(pty, "API key:");
        pty.terminal.write("\x03");
        assert(await waitPtyExit(pty) === 1 && pty.raw().includes("Login cancelled."), pty.raw());
      });
      assert(!existsSync(join(env.agentDir, "auth.json")) && !existsSync(join(env.agentDir, "models-store.json")) &&
        mock.requests.length === 0, "cancelled login changed local or remote state");
      return "terminal interrupt cancelled login without persisting credentials";
    });

    await runScenario("[#13123] Completions omits an empty text part next to a user image", async (env) => {
      mock.setTurns([{ text: "Image received" }]);
      const rpc = new RpcClient(bin, modelArgs("s5-oai", "mock-model", ["--mode", "rpc"]), env);
      try {
        rpc.send({ id: "image-only", type: "prompt", message: "", images: [studioImage] });
        const res = await rpc.waitForResponse("image-only");
        assert(res.success, JSON.stringify(res));
        await rpc.waitFor(event => event.type === "agent_settled", "image turn settled");
      } finally {
        await rpc.close();
      }
      const messages = (mock.requests[0]?.body.messages as { role: string; content: unknown }[])
        .filter(message => message.role !== "system" && message.role !== "developer");
      assert(mock.requests.length === 1 && Bun.deepEquals(messages, [{ role: "user", content: [{
        type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}` },
      }] }]), JSON.stringify(messages));
      return "the image was the only content part of the user message";
    });

    await runScenario("[#21816] A retry reports the current turn's failed model and the previous turn's successful model", async (env) => {
      const path = seedVirtual(env);
      const extension = writeRouter(env, `
        const sticky = request.failed ?? request.previous;
        if (request.reason !== "user" && sticky) {
          return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? "high" };
        }
        return request.thinkingLevel === "high"
          ? { model: physical("reasoning-model"), thinkingLevel: "high" }
          : { model: physical("mock-model"), thinkingLevel: "off" };
      `);
      mock.setTurns([
        { text: "easy answer" },
        { httpStatus: 503, httpBody: '{"error":{"message":"overloaded_error"}}' },
        { text: "hard answer" },
      ]);
      await withRouterRpc(env, path, extension, async rpc => {
        await routedPrompt(rpc, "easy", "easy");
        rpc.send({ id: "high", type: "set_thinking_level", level: "high" });
        const switched = await rpc.waitForResponse("high");
        assert(switched.success, JSON.stringify(switched));
        await routedPrompt(rpc, "hard", "hard");
      }, ["--thinking", "low"]);
      const routes = routeLog(env);
      const sent = mock.requests.map(({ body }) => [body.model, body.reasoning_effort]);
      const answers = parseJsonLines(readFileSync(path, "utf8")).flatMap(row => {
        const message = row.message as Record<string, unknown> | undefined;
        return message?.role === "assistant" && message.stopReason === "stop" ? [message.model] : [];
      });
      assert(Bun.deepEquals(routes.map(row => row.reason), ["user", "user", "retry"]) &&
        routes[2].failed === "reasoning-model" && routes[2].previous === "mock-model" &&
        Bun.deepEquals(sent, [["mock-model", undefined], ["reasoning-model", "high"], ["reasoning-model", "high"]]) &&
        Bun.deepEquals(answers, ["mock-model", "reasoning-model"]), JSON.stringify({ routes, sent, answers }));
      return "the retry kept the high-thinking model while reporting the previous non-reasoning response separately";
    }, { settingsRaw: JSON.stringify({
      cacheWarming: "off", compaction: { enabled: false },
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, provider: { maxRetries: 0 } },
    }) });

    for (const [title, error, recover] of [
      ["[#13392] A generic connection limit is terminal", "connection limit reached", false],
      ["[#13395] Upstream request buffer exhaustion retries",
        "Error: exceeded request buffer limit while retrying upstream", true],
      ["[#13399] Azure peak-load capacity diagnostics retry",
        "The system is currently experiencing high demand and cannot process your request. Your request exceeds the maximum usage size allowed during peak load. For improved capacity reliability, consider switching to Provisioned Throughput.", true],
    ] as const) {
      await runScenario(title, async (env) => {
        // A non-transient HTTP status leaves the retry decision to the message classifier.
        mock.setTurns([{ httpStatus: 400, httpBody: JSON.stringify({ error: { message: error } }) }, { text: "Recovered" }]);
        const res = await runMito(bin, chatArgs("Check the provider retry decision"), env);
        const message = lastAssistant(parseJsonLines(res.stdout));
        if (recover) {
          assert(res.code === 0 && message.stopReason === "stop" && messageText(message) === "Recovered" &&
            mock.requests.length === 2, JSON.stringify({ message, requests: mock.requests.length }));
          return "the agent retried the diagnostic and returned the second response";
        }
        assert(res.code !== 0 && message.stopReason === "error" && String(message.errorMessage).includes(error) &&
          mock.requests.length === 1, JSON.stringify({ message, requests: mock.requests.length }));
        return "the error ended the turn after one request";
      }, { settingsRaw: JSON.stringify({
        cacheWarming: "off", retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 } },
      }) });
    }

    const azureDeepSeek = "deepseek-v4-pro";
    const azureDeepSeekOptions = { modelsRaw: JSON.stringify({ providers: {
      azure: {
        baseUrl: `${mock.origin}/openai/v1`, apiKey: "azure-loopback",
        models: [{
          id: azureDeepSeek, api: "openai-completions", reasoning: true,
          thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
          compat: { supportsDeveloperRole: true, thinkingFormat: "deepseek",
            promptCacheKeyMode: "enabled", supportsLongCacheRetention: true },
        }],
      },
    } }) };
    for (const [title, level, expectedEffort] of [
      ["[#12130] Azure DeepSeek uses reasoning effort for high thinking", "high", "high"],
      ["[#12131] Azure DeepSeek clamps max thinking to the highest supported effort", "max", "high"],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Azure DeepSeek reply" }]);
        const res = await runMito(bin, modelArgs("azure", azureDeepSeek, ["--thinking", level, "--print", "Azure thinking"]), env);
        assert(res.code === 0 && res.stdout.includes("Azure DeepSeek reply") && mock.requests.length === 1, res.stderr || res.stdout);
        const req = mock.requests[0];
        assert(req.protocol === "completions" && req.body.model === azureDeepSeek &&
          req.body.reasoning_effort === expectedEffort && !("thinking" in req.body), req.rawBody);
        return `wire reasoning effort: ${expectedEffort}`;
      }, azureDeepSeekOptions);
    }

    await runScenario("[#12133] Azure DeepSeek omits prompt cache fields with long retention from the environment", async (env) => {
      mock.setTurns([{ text: "Azure cache reply" }]);
      const session = join(env.sessionsDir, "azure-cache.jsonl");
      const args = modelArgs("azure", azureDeepSeek, ["--session", session, "--print", "Azure cache"]);
      const res = await runMito(bin, args.filter(arg => arg !== "--no-session"), env, 20_000, { PI_CACHE_RETENTION: "long" });
      assert(res.code === 0 && res.stdout.includes("Azure cache reply") && mock.requests.length === 1, res.stderr || res.stdout);
      assert(existsSync(session), "expected a persisted session for the cache key");
      const req = mock.requests[0];
      assert(req.protocol === "completions" && !("prompt_cache_key" in req.body) &&
        !("prompt_cache_retention" in req.body), req.rawBody);
      return "the persisted session sent neither prompt cache field";
    }, azureDeepSeekOptions);

    await runScenario("[#12134] Azure DeepSeek sends the configured prompt under the system role", async (env) => {
      mock.setTurns([{ text: "Azure system reply" }]);
      const prompt = "Follow the Azure system instructions.";
      const res = await runMito(bin, modelArgs("azure", azureDeepSeek,
        ["--thinking", "low", "--system-prompt", prompt, "--print", "Azure system"]), env);
      assert(res.code === 0 && res.stdout.includes("Azure system reply") && mock.requests.length === 1, res.stderr || res.stdout);
      const req = mock.requests[0];
      const messages = req.body.messages as Array<{ role: string; content: string }>;
      assert(req.body.reasoning_effort === "low" && messages[0]?.role === "system" &&
        messages[0].content.includes(prompt), req.rawBody);
      return "the configured system prompt reached the provider alongside low reasoning effort";
    }, azureDeepSeekOptions);

    await runScenario("[#12137] Azure DeepSeek replays reasoning_content on the prior assistant turn", async (env) => {
      mock.setTurns([{ reasoning: "internal reasoning", text: "first answer" }, { text: "second answer" }]);
      const rpc = new RpcClient(bin, modelArgs("azure", azureDeepSeek, ["--thinking", "high", "--mode", "rpc"]), env);
      try {
        await routedPrompt(rpc, "azure-first", "First Azure question");
        await routedPrompt(rpc, "azure-second", "Second Azure question");
      } finally {
        await rpc.close();
      }
      assert(mock.requests.length === 2, `expected two Azure requests, got ${mock.requests.length}`);
      const messages = mock.requests[1].body.messages as Array<Record<string, unknown>>;
      const prior = messages.find(message => message.role === "assistant");
      assert(prior?.content === "first answer" && prior.reasoning_content === "internal reasoning", JSON.stringify(messages));
      return "the second request included the first answer and its reasoning_content";
    }, azureDeepSeekOptions);

    for (const [title, thinking, effort] of [
      ["[#12150] Baseten enables GLM thinking and sends the requested effort", "high", "high"],
      ["[#12151] Baseten explicitly disables opt-in GLM thinking when off", "off", "none"],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Baseten reply" }]);
        const res = await runMito(bin, modelArgs("baseten", "zai-org/GLM-5.2", ["--thinking", thinking, "--print", "Baseten thinking"]),
          env, 20_000, { BASETEN_API_KEY: "baseten-loopback" });
        assert(res.code === 0 && res.stdout.includes("Baseten reply") && mock.requests.length === 1, res.stderr || res.stdout);
        const req = mock.requests[0];
        assert(req.protocol === "completions" && req.body.model === "zai-org/GLM-5.2" &&
          Bun.deepEquals(req.body.chat_template_args, { enable_thinking: thinking !== "off" }) &&
          req.body.reasoning_effort === effort, req.rawBody);
        return `the built-in GLM model sent its Baseten thinking toggle and ${effort} effort`;
      }, { modelsRaw: JSON.stringify({ providers: { baseten: { baseUrl: `${mock.origin}/v1` } } }) });
    }

    const authFixture = (apiKey: string) => ({
      modelsRaw: JSON.stringify({ providers: { "batch-auth": {
        baseUrl: `${mock.origin}/v1`, api: "openai-completions", apiKey,
        models: [{ id: "auth-model" }],
      } } }),
    });
    for (const [title, expression, expectedKey] of [
      ["[#20144] Provider auth trims whitespace around command output", "!printf '  spaced-key  \\n'", "spaced-key"],
      ["[#20150] Provider auth resolves a braced environment reference", "${S5_AI_ENV_KEY}", "sk-from-env"],
      ["[#20151] Provider auth interpolates multiple braced references", "${S5_AI_ENV_KEY}_${S5_HEADER_ENV}", "sk-from-env_header-from-env"],
      ["[#20152] Provider auth preserves an escaped leading dollar", "$$S5_AI_ENV_KEY", "$S5_AI_ENV_KEY"],
      ["[#20153] Provider auth preserves an escaped bang and expands the later variable", "$!literal-$S5_AI_ENV_KEY", "!literal-sk-from-env"],
      ["[#20154] Provider auth treats a bare environment variable name as a literal key", "S5_AI_ENV_KEY", "S5_AI_ENV_KEY"],
      ["[#20156] Provider auth supports shell pipelines in key commands", "!printf 'hello world' | tr ' ' '-'", "hello-world"],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Authenticated reply" }]);
        const res = await runMito(bin, modelArgs("batch-auth", "auth-model", ["--print", "Resolve credential"]), env);
        assert(res.code === 0 && res.stdout.includes("Authenticated reply") && mock.requests.length === 1, res.stderr || res.stdout);
        assert(mock.requests[0].headers.authorization === `Bearer ${expectedKey}`, "provider received an unexpected Authorization header");
        return "the resolved key authenticated the loopback request";
      }, authFixture(expression));
    }

    await runScenario("[#20171] Stored credentials bypass a lower-priority provider key command", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({ "batch-auth": { type: "api_key", key: "stored-key" } }));
      mock.setTurns([{ text: "Stored key reply" }]);
      const res = await runMito(bin, modelArgs("batch-auth", "auth-model", ["--print", "Use stored key"]), env);
      assert(res.code === 0 && res.stdout.includes("Stored key reply") && mock.requests.length === 1, res.stderr || res.stdout);
      assert(mock.requests[0].headers.authorization === "Bearer stored-key" && !existsSync(join(env.cwd, "fallback-ran")),
        "the request did not bypass configured key execution");
      return "the stored key authenticated the request and the fallback command never ran";
    }, authFixture("!touch fallback-ran && printf fallback-key"));

    const samplingModels = { modelsRaw: JSON.stringify({ providers: { "batch-sampling": {
      baseUrl: `${mock.origin}/v1`, api: "openai-completions", apiKey: "sampling-loopback",
      models: [
        { id: "no-sampling" },
        { id: "clamped-sampling", reasoning: true,
          thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
          samplingParams: { temperature: 1, top_p: 0.95 },
          samplingParamsByThinkingLevel: { high: { temperature: 0.8, top_k: 64 } } },
        { id: "off-sampling", samplingParamsByThinkingLevel: { off: { temperature: 0.7 } } },
      ],
    } } }) };
    for (const [title, model, args, expected] of [
      ["[#13416] Completions omits sampling params when none are configured", "no-sampling", [],
        [undefined, undefined, undefined, undefined]],
      ["[#13418] Completions applies sampling overrides for the clamped thinking level", "clamped-sampling", ["--thinking", "low"],
        [0.8, 0.95, 64, "high"]],
      ["[#13419] Completions applies the off sampling override on a non-reasoning model", "off-sampling", [],
        [0.7, undefined, undefined, undefined]],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Sampling reply" }]);
        const res = await runMito(bin, modelArgs("batch-sampling", model, [...args, "--print", "Sampling request"]), env);
        assert(res.code === 0 && res.stdout.includes("Sampling reply") && mock.requests.length === 1, res.stderr || res.stdout);
        const req = mock.requests[0];
        assert(Bun.deepEquals([req.body.temperature, req.body.top_p, req.body.top_k, req.body.reasoning_effort], [...expected]),
          req.rawBody);
        return "the sampling fields matched the effective model configuration";
      }, samplingModels);
    }

    await runScenario("[#13423] Completions SSE framing survives different chunk sizes and line endings", async (env) => {
      const encoder = new TextEncoder();
      let streams = 0;
      await withChunkedCompletions(bin, env, async (check) => {
        for (const separator of ["\n", "\r\n", "\r"]) {
          const bytes = encoder.encode([
            ": ping", "event: delta", 'data: {"choices":', 'data:  [{"delta":{"content":"é😀"}}]}', "",
            'data:{"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}',
          ].join(separator));
          for (let size = 1; size <= bytes.length; size++) {
            const chunks: Uint8Array[] = [];
            for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
            await check(chunks, ["é😀", "!"], `${JSON.stringify(separator)}, chunk size ${size}/${bytes.length}`);
            streams++;
          }
        }
      });
      return `${streams} streams matched both deltas, including the event flushed at EOF`;
    });

    await runScenario("[#13424] Completions keeps a multiline SSE event intact across a split CRLF", async (env) => {
      const encoder = new TextEncoder();
      await withChunkedCompletions(bin, env, check => check([
        encoder.encode('data: {"choices":\r'),
        encoder.encode('\ndata: [{"delta":{"content":"same event"},"finish_reason":"stop"}]}\r\n\r\n'),
      ], ["same event"], "split CRLF", 25));
      return "the split CRLF joined both data lines into one completion delta";
    });

    // Google thinking controls from google-thinking-level-map.test.ts.
    const googleAdapters = ["s5-google", "google-vertex"] as const;
    const geminiLevels = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
    const runGoogleThinking = async (
      env: IsolatedEnv,
      provider: typeof googleAdapters[number],
      model: string,
      thinking: string | undefined,
      expected: Record<string, unknown>,
      overrides: object,
    ) => {
      const vertex = provider === "google-vertex";
      const baseUrl = vertex ? `${mock.origin}/vertex/v1` : `${mock.origin}/v1beta`;
      const api = vertex ? "google-vertex" : "google-generative-ai";
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        [provider]: { baseUrl, api, apiKey: "google-thinking-loopback", models: [{
          id: model, api, reasoning: true, contextWindow: 128_000, maxTokens: 4096, ...overrides,
        }] },
      } }));
      mock.reset();
      mock.setTurns([{ text: "Thinking reply" }]);
      const flags = thinking === undefined ? [] : ["--thinking", thinking];
      const args = modelArgs(provider, model, [...flags, "--tools", "none", "--print", "Check thinking"]);
      const res = await runMito(bin, args, env);
      assert(res.code === 0 && res.stdout.includes("Thinking reply") && mock.requests.length === 1, res.stderr || res.stdout);
      const req = mock.requests[0];
      assert(req.path === `${new URL(baseUrl).pathname}/models/${model}:streamGenerateContent`, req.path);
      const generation = req.body.generationConfig as { thinkingConfig?: Record<string, unknown> };
      assert(Bun.deepEquals(generation?.thinkingConfig, expected), JSON.stringify({ provider, expected, actual: generation }));
    };

    for (const [title, model, level, expected, overrides] of [
      ["[#12641] Google preserves Gemini 3.1 Pro medium effort",
        "gemini-3.1-pro-preview", "medium", { thinkingLevel: "MEDIUM", includeThoughts: true }, { thinkingLevelMap: geminiLevels }],
      ["[#12642] Google disables Gemini 2.5 thinking when omitted",
        "gemini-2.5-flash", undefined, { thinkingBudget: 0 }, {}],
      ["[#12643] Google emits a thinking level for Gemini 4",
        "gemini-4-argon", "medium", { thinkingLevel: "MEDIUM", includeThoughts: true }, {}],
      ["[#12644] Google emits XHIGH for Gemini 4 when the model supports it",
        "gemini-4-hydrogen", "xhigh", { thinkingLevel: "XHIGH", includeThoughts: true },
        { thinkingLevelMap: { ...geminiLevels, xhigh: "xhigh" } }],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const provider of googleAdapters) await runGoogleThinking(env, provider, model, level, expected, overrides);
        return `Generative AI and Vertex sent ${JSON.stringify(expected)}`;
      });
    }

    await runScenario("[#12645] Google Generative AI maps xhigh and max to high", async (env) => {
      for (const level of ["xhigh", "max"]) {
        await runGoogleThinking(env, "s5-google", "gemini-3.7-flash", level,
          { thinkingLevel: "HIGH", includeThoughts: true }, { thinkingLevelMap: { xhigh: "high", max: "high" } });
      }
      return "both logical levels sent HIGH";
    });

    await runScenario("[#12646] Google honors level compatibility for an unversioned model", async (env) => {
      const compat = { thinkingConfig: "level" };
      await runGoogleThinking(env, "s5-google", "gemini-helium", "minimal",
        { thinkingLevel: "MINIMAL", includeThoughts: true }, { compat, thinkingLevelMap: { minimal: "minimal", xhigh: "xhigh" } });
      await runGoogleThinking(env, "google-vertex", "gemini-helium", "xhigh",
        { thinkingLevel: "XHIGH", includeThoughts: true }, { compat, thinkingLevelMap: { xhigh: "xhigh" } });
      return "Generative AI sent MINIMAL and Vertex sent XHIGH for Gemini Helium";
    });

    for (const [title, provider, model, level, mapping, expected] of [
      ["[#12648] Google Generative AI honors an uppercase provider mapping", "s5-google",
        "gemini-3.7-flash", "high", { high: "LOW" }, { thinkingLevel: "LOW", includeThoughts: true }],
      ["[#12651] Google Vertex maps extended levels", "google-vertex",
        "gemini-3.7-flash", "xhigh", { xhigh: "high" }, { thinkingLevel: "HIGH", includeThoughts: true }],
      ["[#12652] Google Vertex uses the high budget for Gemini 2.5 Pro xhigh", "google-vertex",
        "gemini-2.5-pro", "xhigh", { xhigh: "xhigh" }, { thinkingBudget: 32768, includeThoughts: true }],
      ["[#12653] Google Vertex uses the Gemini Flash-Lite minimal budget", "google-vertex",
        "gemini-2.5-flash-lite", "minimal", {}, { thinkingBudget: 512, includeThoughts: true }],
    ] as const) {
      await runScenario(title, async (env) => {
        await runGoogleThinking(env, provider, model, level, expected, { thinkingLevelMap: mapping });
        return `the request sent ${JSON.stringify(expected)}`;
      });
    }

    // Mistral wire names differ from the SDK payload names upstream.
    const mistralLevels = { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null };
    const glm52Levels = { ...mistralLevels, max: "max" };
    const glm53Levels = { ...glm52Levels, off: null, low: "low" };
    const mistralModels = {
      "mistral-small-2603": { reasoning: true, thinkingLevelMap: mistralLevels },
      "mistral-medium-latest": { reasoning: true, thinkingLevelMap: mistralLevels },
      "zai-glm-5-2": { reasoning: true, thinkingLevelMap: glm52Levels },
      "zai-glm-5-3": { reasoning: true, thinkingLevelMap: glm53Levels },
      "mistral-medium-2505": { reasoning: false },
    };
    const mistralThinkingOptions = { modelsRaw: JSON.stringify({ providers: { "s5-mistral": {
      baseUrl: `${mock.origin}/v1`, api: "mistral-conversations", apiKey: "mistral-thinking-loopback",
      models: Object.entries(mistralModels).map(([id, config]) => ({ id, maxTokens: 16384, ...config })),
    } } }) };
    const effortModels = ["mistral-small-2603", "mistral-medium-latest", "zai-glm-5-2"];

    for (const [title, models, levels, effort] of [
      ["[#12805] Mistral clamps unsupported low to high effort", effortModels, ["low"], "high"],
      ["[#12806] Mistral mapped models send explicit none effort when off", effortModels, ["off"], "none"],
      ["[#12807] Mistral GLM 5.2 sends max effort", ["zai-glm-5-2"], ["max"], "max"],
      ["[#12808] Mistral GLM 5.3 sends each supported effort", ["zai-glm-5-3"], ["low", "high", "max"], "requested"],
      ["[#12809] Mistral GLM 5.3 maps medium to high", ["zai-glm-5-3"], ["medium"], "high"],
      ["[#12810] Mistral omits reasoning controls for a non-reasoning model", ["mistral-medium-2505"],
        ["medium"], undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const model of models) {
          for (const level of levels) {
            mock.setTurns([{ text: "Mistral controls reply" }]);
            const requestCount = mock.requests.length;
            const args = modelArgs("s5-mistral", model, ["--thinking", level, "--tools", "none", "--print", "Check effort"]);
            const res = await runMito(bin, args, env);
            assert(res.code === 0 && res.stdout.includes("Mistral controls reply") &&
              mock.requests.length === requestCount + 1, res.stderr || res.stdout);
            const req = mock.requests[requestCount];
            assert(req.protocol === "completions" && req.body.model === model &&
              req.body.prompt_mode === undefined && req.body.reasoning_effort === (effort === "requested" ? level : effort),
              JSON.stringify({ model, level, requestModel: req.body.model, protocol: req.protocol,
                promptMode: req.body.prompt_mode, effort: req.body.reasoning_effort }));
          }
        }
        return `verified both reasoning fields across ${mock.requests.length} requests`;
      }, mistralThinkingOptions);
    }

    for (const [title, priority] of [
      ["[#13125] Completions sends compat.vllmPriority as a top-level field", 10],
      ["[#13126] Completions omits priority for an unconfigured model", undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Priority reply" }]);
        const res = await runMito(bin, localArgs(), env);
        assert(res.code === 0 && res.stdout.includes("Priority reply") && mock.requests.length === 1, res.stderr || res.stdout);
        const req = mock.requests[0];
        assert(req.protocol === "completions" && req.body.priority === priority, req.rawBody);
        return priority === undefined ? "priority was absent on the wire" : "priority was the number 10 on the wire";
      }, localCatalog({ reasoning: false, compat: priority === undefined ? {} : { vllmPriority: priority } }));
    }

    await runScenario("[#12141] Azure sends the deployment name while the assistant keeps the catalog model", async (env) => {
      mock.setTurns([{ text: "Azure deployment reply" }]);
      const args = modelArgs("azure", azureDeepSeek, ["--mode", "json", "Check deployment identity"]);
      const res = await runMito(bin, args, env, 20_000, {
        AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${azureDeepSeek}=my-deepseek`,
      });
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code === 0 && mock.requests.length === 1 && msg.model === azureDeepSeek &&
        messageText(msg) === "Azure deployment reply", res.stderr || JSON.stringify(msg));
      const req = mock.requests[0];
      assert(req.path === "/openai/v1/chat/completions" && req.body.model === "my-deepseek", req.rawBody);
      return "the deployment reached Azure and the assistant message retained its catalog ID";
    }, azureDeepSeekOptions);

    const completionsUsage = {
      prompt_tokens: 100,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 30 },
      completion_tokens_details: { reasoning_tokens: 0 },
    };
    for (const [title, terminalFields, expected] of [
      ["[#13111] Completions counts reasoning tokens only once",
        { usage: {
          prompt_tokens: 10, completion_tokens: 33, prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 21 },
        } }, [10, 33, 0, 0, 43]],
      ["[#13112] Completions reports separate cache reads and writes from chunk usage",
        { usage: completionsUsage }, [20, 5, 50, 30, 105]],
      ["[#13113] Completions falls back to cache accounting from choice usage",
        { choices: [{ delta: {}, finish_reason: "stop", usage: completionsUsage }] }, [20, 5, 50, 30, 105]],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ rawSse: [
          sseFrame({ id: "chatcmpl-usage", choices: [{ delta: { content: "OK" }, finish_reason: null }] }),
          sseFrame({ id: "chatcmpl-usage", choices: [{ delta: {}, finish_reason: "stop" }], ...terminalFields }),
          "data: [DONE]\n\n",
        ] }]);
        const res = await runMito(bin, chatArgs("Reply with OK", ["--tools", "none"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        const usage = messageUsage(msg);
        assert(res.code === 0 && mock.requests.length === 1 && msg.stopReason === "stop" && messageText(msg) === "OK",
          res.stderr || JSON.stringify(msg));
        assert(Bun.deepEquals([usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens], [...expected]),
          JSON.stringify(usage));
        return `input=${usage.input}, output=${usage.output}, cache read=${usage.cacheRead}, cache write=${usage.cacheWrite}, total=${usage.totalTokens}`;
      });
    }

    await runScenario("[#12152] Baseten resolves its configured environment key", async (env) => {
      mock.setTurns([{ text: "Baseten authenticated reply" }]);
      const res = await runMito(bin, modelArgs("baseten", "zai-org/GLM-5.2", ["--print", "Check the Baseten key"]),
        env, 20_000, { BASETEN_API_KEY: "baseten-env-loopback" });
      assert(res.code === 0 && res.stdout.includes("Baseten authenticated reply") &&
        mock.requests.length === 1, res.stderr || res.stdout);
      assert(mock.requests[0].headers.authorization === "Bearer baseten-env-loopback",
        "the request did not use the Baseten environment key");
      return "the environment key authenticated the request without an explicit key";
    }, { modelsRaw: JSON.stringify({ providers: { baseten: { baseUrl: `${mock.origin}/v1` } } }) });

    await runScenario("[#12658] Google retains the thinking signature across unsigned deltas", async (env) => {
      const signature = "c2lnLTE=";
      mock.setTurns([{ googleParts: [
        { thought: true, text: "First", thoughtSignature: signature },
        { thought: true, text: " second" },
        { thought: true, text: " third", thoughtSignature: "" },
        { text: "Signed reasoning reply" },
      ] }]);
      const args = modelArgs("s5-google", "gemini-2.5-flash", ["--thinking", "low", "--mode", "json", "Check signature"]);
      const res = await runMito(bin, args, env);
      const events = parseJsonLines(res.stdout);
      const msg = lastAssistant(events);
      const thinking = (msg.content as Array<Record<string, unknown>>).filter(block => block.type === "thinking");
      assert(res.code === 0 && mock.requests.length === 1 && mock.requests[0].contentChunksSent === 4 &&
        thinkingDeltas(events) === "First second third" && messageText(msg) === "Signed reasoning reply" &&
        thinking.length === 1 && thinking[0].thinking === "First second third" && thinking[0].thinkingSignature === signature,
        JSON.stringify(msg));
      return "the original signature survived both the missing and empty signature deltas";
    });

    await runScenario("[#13182] Responses rejects EOF after partial reasoning without a terminal event", async (env) => {
      const reasoning = "partial reasoning before the stream ends";
      mock.setTurns([{ rawSse: [
        sseFrame({ type: "response.created", sequence_number: 0, response: { id: "resp_early_eof" } }),
        sseFrame({ type: "response.output_item.added", sequence_number: 1, output_index: 0,
          item: { type: "reasoning", id: "rs_early_eof", summary: [] } }),
        sseFrame({ type: "response.reasoning_text.delta", sequence_number: 2, output_index: 0,
          content_index: 0, item_id: "rs_early_eof", delta: reasoning }),
      ] }]);
      const res = await runMito(bin, modelArgs("s5-responses", "resp-model", ["--mode", "json", "Check truncated reasoning"]), env);
      const events = parseJsonLines(res.stdout);
      const msg = lastAssistant(events);
      assert(res.code !== 0 && mock.requests.length === 1 && msg.stopReason === "error" &&
        msg.errorMessage === "OpenAI Responses stream ended before a terminal response event" &&
        thinkingDeltas(events) === reasoning, JSON.stringify(msg));
      return "the reasoning delta streamed before EOF ended the turn with the missing-terminal error";
    });

    // Batch 8: provider streams, request serialization, pricing and OAuth refresh.
    for (const [title, parts, expectedThinking, expectedText, signature] of [
      ["[#12655] Google classifies explicit thought parts with or without a signature",
        [{ thought: true, text: "Unsigned thought" }, { thought: true, text: " then signed", thoughtSignature: "c2lnLTE=" }],
        "Unsigned thought then signed", "Answer", "c2lnLTE="],
      ["[#12656] Google leaves signed parts without a true thought flag as text",
        [{ text: "Unset flag ", thoughtSignature: "c2lnLTE=" }, { thought: false, text: "false flag ", thoughtSignature: "c2lnLTI=" }],
        "", "Unset flag false flag Answer", undefined],
      ["[#12657] Google leaves parts with empty or missing signatures as text",
        [{ text: "Missing signature " }, { thought: false, text: "empty signature ", thoughtSignature: "" }],
        "", "Missing signature empty signature Answer", undefined],
      ["[#12659] Google replaces a thinking signature when a new non-empty one arrives",
        [{ thought: true, text: "First", thoughtSignature: "c2lnLTE=" }, { thought: true, text: " second", thoughtSignature: "c2lnLTI=" }],
        "First second", "Answer", "c2lnLTI="],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ googleParts: [...parts, { text: "Answer" }] }]);
        const args = modelArgs("s5-google", "gemini-2.5-flash", ["--thinking", "low", "--mode", "json", "Classify streamed parts"]);
        const res = await runMito(bin, args, env);
        const events = parseJsonLines(res.stdout);
        const msg = lastAssistant(events);
        const thinking = (msg.content as Array<Record<string, unknown>>).filter(block => block.type === "thinking");
        assert(res.code === 0 && mock.requests.length === 1 && mock.requests[0].protocol === "google" &&
          mock.requests[0].contentChunksSent === parts.length + 1 && msg.stopReason === "stop" &&
          thinkingDeltas(events) === expectedThinking && textDeltas(events) === expectedText &&
          messageText(msg) === expectedText, res.stderr || JSON.stringify(msg));
        assert(expectedThinking === "" ? thinking.length === 0 :
          thinking.length === 1 && thinking[0].thinking === expectedThinking && thinking[0].thinkingSignature === signature,
          JSON.stringify(thinking));
        return "the stream deltas and final blocks agreed on the thought flags and signature";
      });
    }

    await runScenario("[#13118] Completions sends Qwen chat template thinking and preservation kwargs", async (env) => {
      for (const [level, enabled] of [["high", true], ["off", false]] as const) {
        const before = mock.requests.length;
        mock.setTurns([{ text: "Template applied" }]);
        const res = await runMito(bin, localArgs(["--thinking", level, "--tools", "none"]), env);
        const req = mock.requests[before];
        assert(res.code === 0 && res.stdout.includes("Template applied") && mock.requests.length === before + 1 &&
          req.protocol === "completions", res.stderr || res.stdout);
        assert(Bun.deepEquals(req.body.chat_template_kwargs, { enable_thinking: enabled, preserve_thinking: true }) &&
          !("reasoning_effort" in req.body), JSON.stringify(req.body.chat_template_kwargs));
      }
      return "the high and off requests both preserved thinking history and sent the correct toggle";
    }, localCatalog({ compat: { supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" } }));

    const budgetCompat = { thinkingFormat: "zai", supportsThinkingTokenBudget: true };
    const templateBudgetCompat = {
      thinkingFormat: "chat-template",
      chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" }, thinking_budget: { $var: "thinking.budget" } },
    };
    for (const [title, compat, level, expectedBudget, expectedKwargs] of [
      ["[#13069] Completions reserves answer tokens when thinking reaches the ceiling",
        budgetCompat, "high", 15360, undefined],
      ["[#13072] Completions substitutes the clamped thinking budget into chat template kwargs",
        templateBudgetCompat, "high", undefined, { enable_thinking: true, thinking_budget: 15360 }],
      ["[#13073] Completions omits the chat template budget with thinking disabled",
        templateBudgetCompat, "off", undefined, { enable_thinking: false }],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Budget applied" }]);
        const res = await runMito(bin, localArgs(["--thinking", level, "--tools", "none"]), env);
        const req = mock.requests[0];
        assert(res.code === 0 && res.stdout.includes("Budget applied") && mock.requests.length === 1 &&
          req.protocol === "completions" && req.body.thinking_token_budget === expectedBudget &&
          !("thinking_budget" in req.body) && !("thinking_budget_tokens" in req.body) &&
          Bun.deepEquals(req.body.chat_template_kwargs, expectedKwargs), res.stderr || req?.rawBody || res.stdout);
        return `verified ${level} budget placement with a 16384-token response cap`;
      }, localCatalog({ maxTokens: 16384, compat }));
    }

    for (const [title, delta, expectedThinking] of [
      ["[#13044] Completions places reasoning_content before text from the same delta",
        { role: "assistant", reasoning_content: "thinking", content: "answer" },
        { type: "thinking", thinking: "thinking", thinkingSignature: "reasoning_content" }],
      ["[#13045] Completions places reasoning_details before text from the same delta",
        { reasoning_details: [{ type: "reasoning.encrypted", id: "call_1", data: "encrypted-signature" }], content: "answer" },
        undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ rawSse: [sseFrame({ id: "chatcmpl-mixed", choices: [{ index: 0, delta, finish_reason: "stop" }] }),
          "data: [DONE]\n\n"] }]);
        const res = await runMito(bin, chatArgs("Decode a mixed delta", ["--tools", "none"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        const blocks = msg.content as Array<Record<string, unknown>>;
        assert(res.code === 0 && mock.requests.length === 1 && msg.stopReason === "stop" &&
          Bun.deepEquals(blocks.map(block => block.type), ["thinking", "text"]) && messageText(msg) === "answer",
          res.stderr || JSON.stringify(msg));
        if (expectedThinking) assert(Bun.deepEquals(blocks[0], expectedThinking), JSON.stringify(blocks));
        return "the final assistant content preserves thinking-before-text order";
      });
    }

    await runScenario("[#13060] Completions honors two provider retries and both advertised delays", async (env) => {
      mock.setTurns([
        { httpStatus: 429, retryAfterMs: "100", httpBody: '{"error":{"message":"rate limited"}}' },
        { httpStatus: 500, retryAfterMs: "100", httpBody: '{"error":{"message":"server error"}}' },
        { text: "Recovered on the third attempt" },
      ]);
      const res = await runMito(bin, chatArgs("Try the provider again"), env);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Recovered on the third attempt" &&
        mock.requests.length === 3, res.stderr || JSON.stringify(msg));
      const [first, second, third] = mock.requests;
      assert(second.receivedAt - first.receivedAt >= 100 && third.receivedAt - second.receivedAt >= 100 &&
        second.rawBody === first.rawBody && third.rawBody === first.rawBody,
        JSON.stringify(mock.requests.map(req => [req.receivedAt - first.receivedAt, req.rawBody])));
      return "three identical requests observed with both 100ms retry delays";
    }, { settingsRaw: retrySettings(2, 100) });

    await runScenario("[#13061] Completions rejects a Retry-After above the delay cap before retrying", async (env) => {
      mock.setTurns([
        { httpStatus: 429, retryAfter: "277403", httpBody: '{"error":{"message":"rate limited"}}' },
        { text: "Unexpected retry" },
      ]);
      const res = await runMito(bin, chatArgs("Check the retry delay cap"), env, 5_000);
      const msg = lastAssistant(parseJsonLines(res.stdout));
      assert(res.code !== 0 && mock.requests.length === 1 && msg.stopReason === "error" &&
        String(msg.errorMessage).includes("Server requested 277403s retry delay (max: 1s)") &&
        String(msg.errorMessage).includes("rate limited"), JSON.stringify(msg));
      return "one request produced the provider diagnostic and delay-limit error";
    }, { settingsRaw: retrySettings(2, 1000) });

    for (const [title, compat, expected] of [
      ["[#13155] Responses forwards an explicit output limit by default", {}, 1024],
      ["[#13156] Responses omits the output limit when compat disables it", { supportsMaxOutputTokens: false }, undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Conversation to compact" }, { text: "Compaction finished" }]);
        // The explicit 1024-token limit enters the provider request through compaction.
        const rpc = new RpcClient(bin, modelArgs("openai", "gpt-5.4", ["--mode", "rpc", "--tools", "none"]), env);
        try {
          await routedPrompt(rpc, "limit-prompt", "Seed the conversation");
          rpc.send({ id: "limit-compact", type: "compact", keepTail: 1 });
          const compact = await rpc.waitForResponse("limit-compact");
          assert(compact.success === true, JSON.stringify(compact));
        } finally {
          await rpc.close();
        }
        const req = mock.requests[1];
        assert(mock.requests.length === 2 && req.protocol === "responses" && req.body.model === "gpt-5.4" &&
          req.body.max_output_tokens === expected, req?.rawBody || JSON.stringify(mock.requests));
        return expected === undefined ? "the capped compaction request omitted max_output_tokens" : "compaction sent max_output_tokens=1024";
      }, { modelsRaw: JSON.stringify({ providers: { openai: {
        baseUrl: mock.origin + "/v1", apiKey: "compaction-key", modelOverrides: { "gpt-5.4": { compat } },
      } } }) });
    }

    for (const [title, provider, model, compat, headers, sessionId, key, sessionHeader, clientHeader, routerHeader] of [
      ["[#13146] Responses truncates the prompt cache key to 64 characters",
        "openai", "gpt-5.4", {}, {}, "x".repeat(67), "x".repeat(64), "x".repeat(64), "x".repeat(64), undefined],
      ["[#13148] Responses honors explicit OpenRouter affinity format",
        "response-proxy", "test", { sessionAffinityFormat: "openrouter" }, {}, "session-proxy",
        "session-proxy", undefined, undefined, "session-proxy"],
      ["[#13150] Responses honors explicit OpenAI no-session affinity format",
        "response-proxy", "test", { sessionAffinityFormat: "openai-nosession" }, {}, "session-proxy",
        "session-proxy", undefined, "session-proxy", undefined],
      ["[#13153] Responses honors explicit overrides for both affinity headers",
        "openai", "gpt-5.4", {}, { "session-id": "override-session", "x-client-request-id": "override-request" },
        "session-123", "session-123", "override-session", "override-request", undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Affinity checked" }]);
        const session = join(env.sessionsDir, "affinity.jsonl");
        writeFileSync(session, JSON.stringify({
          type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: env.cwd,
        }) + "\n");
        const args = modelArgs(provider, model, ["--session", session, "--tools", "none", "--print", "Check Responses affinity"])
          .filter(arg => arg !== "--no-session");
        const res = await runMito(bin, args, env, 20_000, { PI_CACHE_RETENTION: "short" });
        const req = mock.requests[0];
        assert(res.code === 0 && res.stdout.includes("Affinity checked") && mock.requests.length === 1 &&
          req.protocol === "responses", res.stderr || res.stdout);
        assert(req.body.prompt_cache_key === key && !("session_id" in req.body) &&
          req.headers["session-id"] === sessionHeader && req.headers["x-client-request-id"] === clientHeader &&
          req.headers["x-session-id"] === routerHeader,
          JSON.stringify({ cacheKey: req.body.prompt_cache_key, session: req.headers["session-id"],
            client: req.headers["x-client-request-id"], router: req.headers["x-session-id"] }));
        return "the cache key and each affinity header matched the configured format and persisted session ID";
      }, { modelsRaw: JSON.stringify({ providers: { [provider]: {
        baseUrl: mock.origin + "/v1", api: "openai-responses", apiKey: "affinity-key", headers,
        ...(provider === "openai" ? {} : { models: [{ id: model, compat }] }),
      } } }) });
    }

    await runScenario("[#13173] Responses removes partial JSON from the finalized tool call", async (env) => {
      const finalJson = '{"path":"a.txt"}';
      const item = { type: "function_call", id: "fc_batch8", call_id: "call_batch8", name: "read" };
      mock.setTurns([{ rawSse: [
        sseFrame({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } }),
        sseFrame({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: '{"path":' }),
        sseFrame({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: '"a.txt"}' }),
        sseFrame({ type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: finalJson }),
        sseFrame({ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: finalJson } }),
        sseFrame({ type: "response.completed", response: { id: "resp_batch8", status: "completed" } }),
      ] }, { text: "Tool turn finished" }]);
      const session = join(env.sessionsDir, "tool-finalization.jsonl");
      const args = modelArgs("s5-responses", "resp-model",
        ["--session", session, "--tools", "read", "--mode", "json", "Read the file"])
        .filter(arg => arg !== "--no-session");
      const res = await runMito(bin, args, env);
      const events = parseJsonLines(res.stdout);
      assert(res.code === 0 && mock.requests.length === 2 &&
        messageText(lastAssistant(events)) === "Tool turn finished", res.stderr || res.stdout);
      const [assistant] = assistantMessages(events);
      const [endEvent, ...extraEnds] = toolCallEndEvents(events);
      const frames = parseJsonLines(readFileSync(session, "utf8"));
      const persisted = frames.map(frame => frame.message as Record<string, unknown> | undefined)
        .find(message => message?.role === "assistant");
      const blocks = persisted?.content as Array<Record<string, unknown>> | undefined;
      assert(blocks?.length === 1 && extraEnds.length === 0 && endEvent &&
        Bun.deepEquals([blocks[0]], assistant.content) && Bun.deepEquals(blocks[0], endEvent.toolCall) &&
        blocks[0].type === "toolCall" && blocks[0].name === "read" &&
        Bun.deepEquals(blocks[0].arguments, { path: "a.txt" }) && !("partialJson" in blocks[0]),
        JSON.stringify({ blocks, assistant, endEvent }));
      const result = toolExecutions(events).ends.get(String(blocks[0].id));
      assert(result && !result.isError && result.text.includes("ALPHA_FILE_CONTENT"), JSON.stringify(result));
      return "the finalized event and persisted tool call match and the parsed arguments reach the read tool";
    });

    await runScenario("[#12819] OpenRouter pricing tiers inherit omitted cache rates", async (env) => {
      const model = "openai/gpt-4o";
      writeFileSync(join(env.agentDir, "models-store.json"), JSON.stringify({
        openrouter: { lastModified: Date.now(), models: [{ id: model, pricing: {
          prompt: "0.000002", completion: "0.000012",
          input_cache_read: "0.0000002", input_cache_write: "0.000000375",
          overrides: [{ min_prompt_tokens: 200000, prompt: "0.000004", completion: "0.000018" }],
        } }] },
      }));
      for (const [promptTokens, inputRate, outputRate] of [[199999, 2, 12], [200001, 4, 18]]) {
        const before = mock.requests.length;
        const cacheRead = 1000;
        const cacheWrite = 2000;
        const output = 500;
        const input = promptTokens - cacheRead - cacheWrite;
        mock.setTurns([{ text: "Priced", usage: { input, output, cacheRead, cacheWrite } }]);
        const res = await runMito(bin, modelArgs("openrouter", model,
          ["--api-key", "pricing-loopback-key", "--mode", "json", "--tools", "none", "Price this request"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        const usage = messageUsage(msg);
        assert(res.code === 0 && mock.requests.length === before + 1 && mock.requests[before].protocol === "completions" &&
          msg.stopReason === "stop" && messageText(msg) === "Priced" &&
          Bun.deepEquals([usage.input, usage.output, usage.cacheRead, usage.cacheWrite], [input, output, cacheRead, cacheWrite]),
          res.stderr || JSON.stringify(msg));
        const charges = { input: input * inputRate, output: output * outputRate, cacheRead: cacheRead * 0.2, cacheWrite: cacheWrite * 0.375 };
        const cost = usage.cost as Record<string, number>;
        const expected = { ...charges, total: Object.values(charges).reduce((sum, charge) => sum + charge, 0) };
        assert(Object.entries(expected).every(([key, charge]) => Math.abs(cost[key] - charge / 1e6) < 1e-10),
          JSON.stringify({ promptTokens, cost }));
      }
      return "the higher tier raised prompt and completion charges while preserving both base cache rates";
    }, routed("openrouter"));

    await runScenario("[#12903] Codex derives request authentication from the stored OAuth access token", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        "openai-codex": { type: "oauth", access: CODEX_TOKEN, refresh: "unused-refresh", expires: Date.now() + 3_600_000 },
      }));
      mock.setTurns([{ text: "Codex authenticated" }]);
      const res = await runMito(bin, modelArgs("openai-codex", "gpt-5.5", ["--print", "Check Codex OAuth"]), env);
      const req = mock.requests[0];
      assert(res.code === 0 && res.stdout.includes("Codex authenticated") && mock.requests.length === 1 &&
        req.path === "/backend-api/codex/responses" && req.headers.authorization === `Bearer ${CODEX_TOKEN}` &&
        req.headers["chatgpt-account-id"] === "phase-four-account" && !req.rawBody.includes("unused-refresh"),
        res.stderr || req?.path || res.stdout);
      return "the Responses request used the stored access token and its account ID";
    }, { modelsRaw: JSON.stringify({ providers: { "openai-codex": { baseUrl: mock.origin + "/backend-api/codex" } } }) });

    const xaiClientId = "b1a00492-073a-47ea-816f-4c329264a828";
    const xaiAuthPath = (env: IsolatedEnv) => join(env.agentDir, "auth.json");
    const refreshXai = async (env: IsolatedEnv, refresh: string, status: number, body: object) => {
      const credential = { type: "oauth", access: "old-access", refresh, expires: 1 };
      writeFileSync(xaiAuthPath(env), JSON.stringify({ xai: credential }));
      mock.setTurns([{ httpStatus: status, httpBody: JSON.stringify(body) }]);
      const before = mock.requests.length;
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "xai"], env, 10_000, {
        PI_OAUTH_TOKEN_URL: mock.origin + "/oauth/xai/token",
      });
      const req = mock.requests[before];
      assert(mock.requests.length === before + 1 && req.path === "/oauth/xai/token" &&
        req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded") &&
        Bun.deepEquals(req.body, { grant_type: "refresh_token", refresh_token: refresh, client_id: xaiClientId }),
        res.stderr || JSON.stringify(req));
      const stored = JSON.parse(readFileSync(xaiAuthPath(env), "utf8")).xai;
      return { res, stored, credential };
    };

    await runScenario("[#13966] xAI refresh rotates a supplied token and preserves an omitted one", async (env) => {
      for (const [previous, reply, expected] of [
        ["old-refresh", { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }, "new-refresh"],
        ["keep-refresh", { access_token: "newer-access", expires_in: 3600 }, "keep-refresh"],
      ] as const) {
        const { res, stored } = await refreshXai(env, previous, 200, reply);
        assert(res.code === 0 && res.stdout.trim() === reply.access_token && stored.type === "oauth" &&
          stored.access === reply.access_token && stored.refresh === expected, res.stderr || JSON.stringify(stored));
      }
      return "both refresh responses produced the new bearer and the correct stored refresh token";
    });

    await runScenario("[#13967] xAI refresh defaults a missing expiry to one hour with a five-minute margin", async (env) => {
      const before = Date.now();
      const { res, stored } = await refreshXai(env, "old-refresh", 200, { access_token: "new-access" });
      const after = Date.now();
      assert(res.code === 0 && res.stdout.trim() === "new-access" && stored.expires >= before + 3_300_000 &&
        stored.expires <= after + 3_300_000, res.stderr || JSON.stringify({ expires: stored.expires, before, after }));
      return "the persisted expiry matched the default lifetime and safety margin";
    });

    for (const [title, status, body, diagnostic] of [
      ["[#13968] xAI refresh rejects a successful token response with no access token",
        200, { refresh_token: "replacement-refresh", expires_in: 3600 }, "Invalid xAI OAuth response field: access_token"],
      ["[#13969] xAI refresh reports the upstream error code and description",
        400, { error: "invalid_grant", error_description: "refresh token revoked" },
        "xAI OAuth token refresh failed (HTTP 400): invalid_grant: refresh token revoked"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, stored, credential } = await refreshXai(env, "old-refresh", status, body);
        assert(res.code !== 0 && res.stdout.trim() === "" && res.stderr.includes(diagnostic) &&
          Bun.deepEquals(stored, credential), res.stderr || res.stdout);
        return "the refresh failed with the provider diagnostic and preserved the original credential";
      });
    }


    // Batch 9. Keep the production provider, model and authentication paths on loopback.
    const azureBatchOptions = (baseUrl: string, headers?: Record<string, string>) => ({
      modelsRaw: JSON.stringify({ providers: { azure: {
        baseUrl, apiKey: "azure-batch-key", api: "azure-openai-responses", headers,
        models: [{ id: "gpt-4o-mini" }],
      } } }),
    });
    const azureBatchArgs = (extra: string[] = []) =>
      modelArgs("azure", "gpt-4o-mini", ["--mode", "json", "--tools", "none", ...extra, "Azure probe"]);

    for (const [title, basePath, targetPath, query] of [
      ["[#12119] Azure Responses preserves a custom proxy path", "/teams/custom/v1", "/teams/custom/v1/responses", ""],
      ["[#12121] Azure Responses preserves a custom proxy query", "/teams/v1?custom=true", "/teams/v1/responses", "true"],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Azure proxy response" }]);
        const res = await runMito(bin, azureBatchArgs(), env);
        const [req] = mock.requests;
        assert(res.code === 0 && messageText(lastAssistant(parseJsonLines(res.stdout))) === "Azure proxy response" &&
          mock.requests.length === 1 && req.path === targetPath &&
          (new URLSearchParams(req.query).get("custom") ?? "") === query,
          res.stderr || JSON.stringify(mock.requests));
        return "the explicit proxy URL reached the loopback Responses endpoint";
      }, azureBatchOptions(mock.origin + basePath));
    }

    for (const [title, headers, expected] of [
      ["[#12128] Azure Responses uses the default Pi User-Agent", undefined, /^pi\/1\.12\.0\b/],
      ["[#12129] Azure Responses honors an explicit User-Agent", { "User-Agent": "custom-agent" }, /^custom-agent$/],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Azure header response" }]);
        const res = await runMito(bin, azureBatchArgs(), env);
        const [req] = mock.requests;
        assert(res.code === 0 && mock.requests.length === 1 && req.protocol === "responses" &&
          expected.test(req.headers["user-agent"] ?? ""), res.stderr || JSON.stringify(req?.headers));
        return "the Responses request carried the expected User-Agent";
      }, azureBatchOptions(mock.origin + "/v1", headers));
    }

    await runScenario("[#12804] Mistral mapped models send high effort without prompt_mode", async (env) => {
      for (const model of effortModels) {
        const before = mock.requests.length;
        mock.setTurns([{ text: "Mistral control response" }]);
        const res = await runMito(bin, modelArgs("s5-mistral", model,
          ["--thinking", "high", "--tools", "none", "--print", "Mistral probe"]), env);
        const req = mock.requests[before];
        assert(res.code === 0 && res.stdout.includes("Mistral control response") && mock.requests.length === before + 1 &&
          req.protocol === "completions" && req.body.model === model &&
          req.body.prompt_mode === undefined && req.body.reasoning_effort === "high", res.stderr || req?.rawBody);
      }
      return "all three mapped models sent high reasoning effort without prompt_mode";
    }, mistralThinkingOptions);

    await runScenario("[#12811] Mistral uses the session ID as its cache key", async (env) => {
      const session = join(env.sessionsDir, "mistral-cache.jsonl");
      mock.setTurns([{ text: "Mistral cache response" }]);
      const res = await runMito(bin, modelArgs("s5-mistral", "mistral-large-latest",
        ["--session", session, "--tools", "none", "--print", "Mistral cache probe"]).filter(arg => arg !== "--no-session"), env);
      assert(res.code === 0 && mock.requests.length === 1 && res.stdout.includes("Mistral cache response"), res.stderr);
      const sessionId = parseJsonLines(readFileSync(session, "utf8"))[0]?.id;
      const req = mock.requests[0];
      assert(typeof sessionId === "string" && sessionId.length > 0 && req.body.prompt_cache_key === sessionId, req.rawBody);
      return "the cache key matched the persisted session ID";
    }, { modelsRaw: JSON.stringify({ providers: { "s5-mistral": {
      baseUrl: mock.origin + "/v1", api: "mistral-conversations", apiKey: "mistral-batch-key",
      models: [{ id: "mistral-large-latest" }],
    } } }) });

    await runScenario("[#13970] xAI excludes redundant Grok variants from its catalog", async (env) => {
      const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "xai"], env);
      const ids = res.stdout.split("\n").map(line => line.split("\t")).filter(([provider]) => provider === "xai")
        .map(([, id]) => id);
      assert(res.code === 0 && ids.includes("grok-4.7") && !ids.includes("grok-4.20-0309-non-reasoning") &&
        !ids.includes("grok-4.20-0309-reasoning"), res.stderr || res.stdout);
      return "the built-in xAI model listing omitted both redundant variants";
    }, routed("xai"));

    await runScenario("[#13972] Grok 4.7 exposes its capabilities and applies long-context pricing", async (env) => {
      const listed = await runMito(bin, [...BASE_FLAGS, "--list-models", "grok-4.7"], env);
      assert(listed.code === 0 && listed.stdout.split("\n").includes("xai\tgrok-4.7\t500000\t500000\tyes\tyes"),
        listed.stderr || listed.stdout);
      for (const [prompt, inputRate, outputRate, cacheReadRate] of [[200_000, 2, 6, 0.5], [200_001, 4, 12, 1]]) {
        const before = mock.requests.length;
        const output = 10;
        const cacheRead = 20;
        const cacheWrite = 30;
        const input = prompt - cacheRead - cacheWrite;
        mock.setTurns([{ text: "Grok pricing response", usage: { input, output, cacheRead, cacheWrite } }]);
        const res = await runMito(bin, modelArgs("xai", "grok-4.7",
          ["--api-key", "xai-batch-key", "--mode", "json", "--tools", "none", "Grok pricing probe"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        const usage = messageUsage(msg);
        assert(res.code === 0 && mock.requests.length === before + 1 && mock.requests[before].protocol === "responses" &&
          msg.stopReason === "stop" && messageText(msg) === "Grok pricing response" &&
          Bun.deepEquals([usage.input, usage.output, usage.cacheRead, usage.cacheWrite], [input, output, cacheRead, cacheWrite]),
          res.stderr || JSON.stringify(msg));
        const rates = [input * inputRate, output * outputRate, cacheRead * cacheReadRate, 0].map(charge => charge / 1e6);
        const cost = usage.cost as Record<string, number>;
        const actual = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total];
        assert([...rates, rates.reduce((sum, charge) => sum + charge)].every((charge, i) => Math.abs(actual[i] - charge) < 1e-10),
          JSON.stringify({ prompt, expected: rates, cost }));
      }
      return "the catalog exposed thinking, image input and token limits, and one extra prompt token switched rates";
    }, routed("xai"));

    for (const [title, model, level, effort] of [
      ["[#13975] Grok 4.7 sends xhigh effort and encrypted reasoning over Responses", "grok-4.7", "xhigh", "xhigh"],
      ["[#13976] Grok 4.3 sends low effort over Responses", "grok-4.3", "low", "low"],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Grok response" }]);
        const res = await runMito(bin, modelArgs("xai", model,
          ["--api-key", "xai-batch-key", "--thinking", level, "--print", "Grok probe"]), env);
        const [req] = mock.requests;
        assert(res.code === 0 && res.stdout.includes("Grok response") && mock.requests.length === 1 &&
          req.path === "/v1/responses" && req.body.model === model && req.body.store === false && req.body.stream === true &&
          Bun.deepEquals(req.body.reasoning, effort === undefined ? undefined : { effort }) &&
          Bun.deepEquals(req.body.include, ["reasoning.encrypted_content"]), res.stderr || req?.rawBody);
        return "the Responses body matched the model, effort and encrypted reasoning contract";
      }, routed("xai"));
    }

    for (const [title, provider, model, protocol, headers, expected] of [
      ["[#13977] OpenAI Responses sends the Pi User-Agent by default", "openai", "gpt-4o-mini", "responses",
        undefined, /^pi\/1\.12\.0\b/],
      ["[#13978] Responses honors an explicit xAI User-Agent", "xai", "grok-4.5", "responses",
        { "User-Agent": "custom-agent" }, /^custom-agent$/],
      ["[#13979] OpenAI Completions sends the Pi User-Agent by default", "openai", "gpt-4o-mini", "completions",
        undefined, /^pi\/1\.12\.0\b/],
      ["[#13980] OpenAI Completions honors an explicit User-Agent", "openai", "gpt-4o-mini", "completions",
        { "User-Agent": "custom-agent" }, /^custom-agent$/],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Header response" }]);
        const res = await runMito(bin, modelArgs(provider, model,
          ["--api-key", "header-batch-key", "--mode", "json", "--tools", "none", "Check identity"]), env);
        const [req] = mock.requests;
        assert(res.code === 0 && messageText(lastAssistant(parseJsonLines(res.stdout))) === "Header response" &&
          mock.requests.length === 1 && req.protocol === protocol && expected.test(req.headers["user-agent"] ?? ""),
          res.stderr || JSON.stringify(req?.headers));
        return "the request carried the expected User-Agent and completed the stream";
      }, { modelsRaw: JSON.stringify({ providers: { [provider]: {
        baseUrl: mock.origin + "/v1", api: `openai-${protocol}`, headers,
      } } }) });
    }

    await runScenario("[#12904] OpenRouter uses its permanent OAuth key for requests and bearer output", async (env) => {
      const authPath = join(env.agentDir, "auth.json");
      const credential = { type: "oauth", access: "permanent-key", refresh: "", expires: Number.MAX_SAFE_INTEGER };
      writeFileSync(authPath, JSON.stringify({ openrouter: credential }));
      mock.setTurns([{ text: "OpenRouter OAuth response" }]);
      const res = await runMito(bin, modelArgs("openrouter", "openai/gpt-4o", ["--print", "OAuth probe"]), env);
      const bearer = await runMito(bin, ["auth", "print-bearer-token", "--provider", "openrouter", "--min-expiry", "24h"], env);
      assert(res.code === 0 && res.stdout.includes("OpenRouter OAuth response") &&
        bearer.code === 0 && bearer.stdout.trim() === credential.access && mock.requests.length === 1 &&
        mock.requests[0].headers.authorization === `Bearer ${credential.access}` &&
        Bun.deepEquals(JSON.parse(readFileSync(authPath, "utf8")).openrouter, credential), res.stderr || bearer.stderr);
      return "chat and the bearer command used the same stored credential without a refresh request";
    }, routed("openrouter"));

    for (const [title, interval, completeUri, trusted] of [
      ["[#13962] xAI waits five seconds when the device interval is zero", 0, undefined, true],
      ["[#13963] xAI displays the complete device verification URI", 5,
        "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234", true],
      ["[#13964] xAI rejects a non-HTTPS complete device verification URI", 1,
        "http://accounts.x.ai/oauth2/device?user_code=ABCD-1234", false],
    ] as const) {
      await runScenario(title, async (env) => {
        const verificationUri = "https://accounts.x.ai/oauth2/device";
        mock.setTurns([
          { httpStatus: 200, httpBody: JSON.stringify({
            device_code: "batch-device", user_code: "ABCD-1234", verification_uri: verificationUri,
            verification_uri_complete: completeUri, interval, expires_in: 900,
          }) },
          { httpStatus: 200, httpBody: JSON.stringify({
            access_token: "device-access", refresh_token: "device-refresh", expires_in: 21600,
          }) },
        ]);
        const pty = startPty([bin, "auth", "login", "xai", "--no-browser"], { ...env.env,
          PI_OAUTH_DEVICE_CODE_URL: mock.origin + "/oauth/device", PI_OAUTH_DEVICE_TOKEN_URL: mock.origin + "/oauth/device-token",
        }, env.cwd);
        try {
          if (!trusted) {
            assert(await waitPtyExit(pty, 5_000) === 1 && pty.raw().includes("Untrusted verification URI") &&
              mock.requests.length === 1 && mock.requests[0].path === "/oauth/device" && !existsSync(xaiAuthPath(env)),
              pty.raw());
            return "the unsafe URI failed before polling or saving an OAuth credential";
          }
          await waitPtyText(pty, `Open ${completeUri ?? verificationUri} and enter code: ABCD-1234`);
          assert(await waitPtyExit(pty, 9_000) === 0 && mock.requests.length === 2, pty.raw());
          const [grant, poll] = mock.requests;
          const delay = poll.receivedAt - grant.receivedAt;
          assert(grant.path === "/oauth/device" && poll.path === "/oauth/device-token" &&
            poll.body.grant_type === "urn:ietf:params:oauth:grant-type:device_code" &&
            poll.body.device_code === "batch-device" && delay >= 4_990 && delay < 6_500,
            JSON.stringify({ delay, grant: grant.path, poll: poll.body }));
          const stored = JSON.parse(readFileSync(xaiAuthPath(env), "utf8")).xai;
          assert(stored.type === "oauth" && stored.access === "device-access" && stored.refresh === "device-refresh",
            "successful polling did not save the OAuth credential");
        } finally {
          await disposePty(pty);
        }
        return "the verification link was displayed and one token poll saved the grant";
      });
    }

    await runScenario("[#12585] Google Interactions lets the body outlive its header timeout", async (env) => {
      mock.setTurns([{ rawSse: [...interactionText("Hello"), interactionEnd("completed")], frameDelayMs: 175 }]);
      const res = await runMito(bin, interactionsArgs("Stream after headers", ["--tools", "none"]), env);
      const events = parseJsonLines(res.stdout);
      const msg = lastAssistant(events);
      assert(res.code === 0 && mock.requests.length === 1 && msg.stopReason === "stop" &&
        Bun.deepEquals(msg.content, [{ type: "text", text: "Hello" }]) && textDeltas(events) === "Hello",
        res.stderr || JSON.stringify(msg));
      return "the complete text streamed after the response-header deadline elapsed";
    }, { settingsRaw: timeoutSettings });

    await runScenario("[#13143] Copilot Responses omits reasoning for an off request", async (env) => {
      mock.setTurns([{ text: "Copilot response" }]);
      const res = await runMito(bin, modelArgs("github-copilot", "gpt-6-sol",
        ["--api-key", "copilot-batch-key", "--thinking", "off", "--print", "Copilot probe"]), env);
      const [req] = mock.requests;
      assert(res.code === 0 && res.stdout.includes("Copilot response") && mock.requests.length === 1 &&
        req.protocol === "responses" && !("reasoning" in req.body), res.stderr || req?.rawBody);
      return "the Copilot Responses request omitted the reasoning object";
    }, routed("github-copilot"));

    await runScenario("[#13066] Completions omits thinking budgets with no compatible field", async (env) => {
      mock.setTurns([{ text: "Budget response" }]);
      const res = await runMito(bin, localArgs(["--thinking", "medium"]), env);
      const [req] = mock.requests;
      assert(res.code === 0 && res.stdout.includes("Budget response") && mock.requests.length === 1 &&
        req.protocol === "completions" && ["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"]
          .every(field => !(field in req.body)), res.stderr || req?.rawBody);
      return "the request did not send any thinking budget field";
    }, localCatalog({ compat: { thinkingFormat: "zai" } }));

    await runScenario("[#12818] OpenRouter prompt-length overrides price all four token categories", async (env) => {
      const model = "openai/gpt-4o";
      writeFileSync(join(env.agentDir, "models-store.json"), JSON.stringify({
        openrouter: { lastModified: Date.now(), models: [{ id: model, pricing: {
          prompt: "0.0000001", completion: "0.0000005", input_cache_read: "0.00000001", input_cache_write: "0.000000125",
          overrides: [{ min_prompt_tokens: 100000, prompt: "0.0000005", completion: "0.0000025",
            input_cache_read: "0.00000005", input_cache_write: "0.000000625" }],
        } }] },
      }));
      for (const [prompt, rates] of [
        [100000, [0.1, 0.5, 0.01, 0.125]], [100001, [0.5, 2.5, 0.05, 0.625]],
      ] as const) {
        const before = mock.requests.length;
        const counts = [prompt - 30, 5, 10, 20];
        const [input, output, cacheRead, cacheWrite] = counts;
        mock.setTurns([{ text: "OpenRouter pricing response", usage: { input, output, cacheRead, cacheWrite } }]);
        const res = await runMito(bin, modelArgs("openrouter", model,
          ["--api-key", "pricing-batch-key", "--mode", "json", "--tools", "none", "Price all token categories"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        const usage = messageUsage(msg);
        assert(res.code === 0 && mock.requests.length === before + 1 && mock.requests[before].protocol === "completions" &&
          msg.stopReason === "stop" && messageText(msg) === "OpenRouter pricing response" &&
          Bun.deepEquals([usage.input, usage.output, usage.cacheRead, usage.cacheWrite], counts),
          res.stderr || JSON.stringify(msg));
        const charges = counts.map((count, i) => count * rates[i] / 1e6);
        const { cost } = usage as { cost: Record<string, number> };
        const expected = [...charges, charges.reduce((sum, charge) => sum + charge, 0)];
        assert([cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total]
          .every((charge, i) => Math.abs(charge - expected[i]) < 1e-10), JSON.stringify({ prompt, cost, expected }));
      }
      return "crossing the prompt boundary applied all four override rates and the correct total";
    }, routed("openrouter"));

    await runScenario("[#12584] Google Interactions sends stateless tools and thinking without sampling", async (env) => {
      mock.setTurns([interactionAnswer("Interaction response")]);
      const res = await runMito(bin, interactionsArgs("Inspect the request",
        ["--tools", "read", "--thinking", "minimal", "--system-prompt", "Be brief."]), env);
      const [req] = mock.requests;
      assert(res.code === 0 && mock.requests.length === 1 && req.protocol === "interactions" &&
        messageText(lastAssistant(parseJsonLines(res.stdout))) === "Interaction response", res.stderr || res.stdout);
      const { generation_config, tools } = req.body as {
        generation_config: Record<string, unknown>; tools: Array<Record<string, unknown>>;
      };
      assert(req.body.model === "gemini-4-hydrogen" && req.body.store === false && req.body.stream === true &&
        req.body.system_instruction === `Be brief.\n\n<cwd>\n${env.cwd}\n</cwd>` && tools.length === 1 && tools[0].type === "function" &&
        tools[0].name === "read" && typeof tools[0].description === "string" &&
        generation_config.thinking_level === "low" && generation_config.thinking_summaries === "auto" &&
        !("temperature" in generation_config), req.rawBody);
      return "the wire request included the system instruction, one tool, and supported thinking settings";
    }, { modelsRaw: JSON.stringify({ providers: { "s5-interactions": {
      ...defaultModelsConfig(mock.origin).providers["s5-interactions"],
      models: [{ ...defaultModelsConfig(mock.origin).providers["s5-interactions"].models[0], samplingParams: { temperature: 0.5 } }],
    } } }) });

    for (const [title, turn, diagnostic] of [
      ["[#12574] Google Interactions reads an authentication failure from a JSON array",
        { httpStatus: 401, httpBody: JSON.stringify([
          { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } },
        ]) }, "401 Request had invalid authentication credentials. Please sign in again."],
      ["[#12576] Google Interactions extracts an HTTP error message from SSE",
        { httpStatus: 400, contentType: "text/event-stream", httpBody: interactionFrame("error", { error: {
          message: "Function call is missing a thought_signature.", code: "invalid_request",
        } }) }, "400 Function call is missing a thought_signature."],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([turn]);
        const res = await runMito(bin, interactionsArgs("Provider error", ["--tools", "none"]), env);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code !== 0 && mock.requests.length === 1 && mock.requests[0].protocol === "interactions" &&
          msg.stopReason === "error" && msg.errorMessage === diagnostic, JSON.stringify(msg));
        return "the provider diagnostic reached the final assistant error";
      });
    }

    // Batch 10. Exercise the production codecs, credential store and provider catalog.
    const loopbackProvider = (provider: string, config: object) => ({
      modelsRaw: JSON.stringify({ providers: { [provider]: {
        baseUrl: mock.origin + "/v1", apiKey: "batch10-key", ...config,
      } } }),
    });
    const streamProbe = async (
      env: IsolatedEnv, provider: string, model: string, turns: MockTurn[],
      extra: string[] = [], vars: Record<string, string> = {},
    ) => {
      mock.setTurns(turns);
      const res = await runMito(bin, modelArgs(provider, model,
        ["--mode", "json", "--tools", "none", ...extra, "Provider probe"]).filter(
        arg => arg !== "--no-session" || !extra.includes("--session")), env, 8_000, vars);
      const events = parseJsonLines(res.stdout);
      assert(assistantMessages(events).length > 0, res.stderr || res.stdout);
      return { res, events, msg: lastAssistant(events) };
    };
    const completeProbe = async (
      env: IsolatedEnv, provider: string, model: string,
      extra: string[] = [], vars: Record<string, string> = {},
    ) => {
      const before = mock.requests.length;
      const { res, msg } = await streamProbe(env, provider, model, [{ text: "Wire checked" }], extra, vars);
      const req = mock.requests[before];
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Wire checked" &&
        mock.requests.length === before + 1, res.stderr || JSON.stringify(msg));
      return req;
    };
    const writeProbeSession = (env: IsolatedEnv, id: string, history: object[] = []) => {
      const path = join(env.sessionsDir, "batch10.jsonl");
      const timestamp = new Date().toISOString();
      writeFileSync(path, [
        { type: "session", version: 3, id, cwd: env.cwd, timestamp },
        ...history.map((message, index) => ({
          type: "message", id: "entry-" + index, parentId: index ? "entry-" + (index - 1) : null, timestamp, message,
        })),
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      return ["--session", path];
    };

    for (const [title, sessionId, retention, compat, expectedKey, expectedRetention] of [
      ["[#13007] Completions omits cache settings on a proxy without long retention",
        "session-proxy", "long", { supportsLongCacheRetention: false }, undefined, undefined],
      ["[#13011] A Completions proxy can disable the key and retain 24-hour caching",
        "session-proxy", "long", { promptCacheKeyMode: "disabled", supportsLongCacheRetention: true }, undefined, "24h"],
      ["[#13013] Completions truncates the proxy cache key by Unicode characters",
        "𐐀".repeat(67), "short", { promptCacheKeyMode: "enabled" }, "𐐀".repeat(64), undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        const req = await completeProbe(env, "batch-proxy", "probe", sessionId ? writeProbeSession(env, sessionId) : [],
          retention ? { PI_CACHE_RETENTION: retention } : {});
        assert(req.protocol === "completions" && req.body.prompt_cache_key === expectedKey &&
          req.body.prompt_cache_retention === expectedRetention, req.rawBody);
        return "the proxy sent the expected cache fields";
      }, loopbackProvider("batch-proxy", { api: "openai-completions", models: [{ id: "probe", compat }] }));
    }

    for (const [title, provider, model, compat, retention, headers, expected] of [
      ["[#13015] Completions emits all opted-in cache-affinity headers", "batch-proxy", "probe",
        { sendSessionAffinityHeaders: true }, "short", {}, ["affinity-probe", "affinity-probe", "affinity-probe", undefined]],
      ["[#13016] Baseten enables cache-affinity headers from its built-in catalog", "baseten", "zai-org/GLM-5.2",
        undefined, "short", {}, [undefined, "affinity-probe", "affinity-probe", undefined]],
      ["[#13017] Completions supports OpenAI affinity without the session-id header", "openai", "gpt-4o-mini",
        { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openai-nosession", promptCacheKeyMode: "enabled" },
        "short", {}, [undefined, "affinity-probe", "affinity-probe", undefined]],
      ["[#13018] Completions proxies can opt into OpenRouter affinity", "batch-proxy", "probe",
        { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openrouter" },
        "short", {}, [undefined, undefined, undefined, "affinity-probe"]],
      ["[#13019] OpenRouter Completions uses its session header by default", "openrouter", "auto",
        undefined, "short", {}, [undefined, undefined, undefined, "affinity-probe"]],
      ["[#13020] OpenRouter Completions lets the model disable affinity", "openrouter", "auto",
        { sendSessionAffinityHeaders: false }, "short", {}, [undefined, undefined, undefined, undefined]],
      ["[#13022] Explicit Completions headers override generated affinity", "batch-proxy", "probe",
        { sendSessionAffinityHeaders: true }, "short",
        { session_id: "override-session", "x-client-request-id": "override-request", "x-session-affinity": "override-affinity" },
        ["override-session", "override-request", "override-affinity", undefined]],
    ] as const) {
      await runScenario(title, async (env) => {
        const req = await completeProbe(env, provider, model, writeProbeSession(env, "affinity-probe"),
          { PI_CACHE_RETENTION: retention });
        const actual = ["session_id", "x-client-request-id", "x-session-affinity", "x-session-id"].map(
          key => req.headers[key]);
        assert(req.protocol === "completions" && Bun.deepEquals(actual, [...expected]), JSON.stringify(req.headers));
        if (compat && "sessionAffinityFormat" in compat && compat.sessionAffinityFormat === "openai-nosession") {
          assert(req.body.prompt_cache_key === "affinity-probe" && req.body.session_id === undefined, req.rawBody);
        }
        if (expected[3] || provider === "openrouter") {
          assert(req.body.prompt_cache_key === undefined && req.body.session_id === undefined, req.rawBody);
        }
        return "the wire headers matched the selected affinity policy";
      }, loopbackProvider(provider, { api: "openai-completions", headers,
        ...(provider === "batch-proxy" ? { models: [{ id: model, compat }] } : { modelOverrides: { [model]: { compat } } }),
      }));
    }

    for (const [title, compat, retention, expectedHeaders, expectedKey] of [
      ["[#13147] Responses proxy affinity uses the same session in the body and headers",
        {}, "short", ["affinity-probe", "affinity-probe", undefined], "affinity-probe"],
      ["[#13152] Responses can suppress the session header while keeping other affinity",
        { sessionAffinityFormat: "openai-nosession" }, "short", [undefined, "affinity-probe", undefined], "affinity-probe"],
    ] as const) {
      await runScenario(title, async (env) => {
        const req = await completeProbe(env, "batch-proxy", "probe", writeProbeSession(env, "affinity-probe"),
          { PI_CACHE_RETENTION: retention });
        const headers = ["session-id", "x-client-request-id", "x-session-id"].map(key => req.headers[key]);
        assert(req.protocol === "responses" && req.body.session_id === undefined && req.body.prompt_cache_key === expectedKey &&
          Bun.deepEquals(headers, [...expectedHeaders]), JSON.stringify({ body: req.body, headers }));
        return "the request body and headers used the expected Responses affinity";
      }, loopbackProvider("batch-proxy", { api: "openai-responses", models: [{ id: "probe", compat }] }));
    }

    const batchCompletions = loopbackProvider("openai", { api: "openai-completions" });
    for (const [title, useHistory, historyEnabled] of [
      ["[#12988] Completions omits tools for an empty enabled tool set", false, false],
      ["[#12998] Completions omits tools with completed tool history by default", true, false],
      ["[#12999] Completions emits an empty tools array when tool history requires it", true, true],
    ] as const) {
      await runScenario(title, async (env) => {
        const timestamp = Date.now();
        const session = useHistory ? writeProbeSession(env, "finished-tools", [
          { role: "user", content: [{ type: "text", text: "Read the file" }], timestamp },
          { role: "assistant", content: [{ type: "toolCall", id: "call_history", name: "read", arguments: { path: "a.txt" } }],
            api: "openai-completions", provider: "openai", model: "gpt-4o-mini", stopReason: "toolUse", timestamp },
          { role: "toolResult", toolCallId: "call_history", toolName: "read", content: [{ type: "text", text: "Read completed" }],
            isError: false, timestamp },
        ]) : [];
        const req = await completeProbe(env, "openai", "gpt-4o-mini", session);
        assert(req.protocol === "completions" && Bun.deepEquals(req.body.tools, historyEnabled ? [] : undefined), req.rawBody);
        if (useHistory) {
          const messages = req.body.messages as Array<{ role: string; tool_call_id?: string }>;
          assert(messages.some(msg => msg.role === "tool" && msg.tool_call_id === "call_history"), req.rawBody);
        }
        return "the tools field matched the active declarations and transcript history";
      }, loopbackProvider("openai", { api: "openai-completions",
        modelOverrides: { "gpt-4o-mini": { compat: { requiresToolsWithToolHistory: historyEnabled } } },
      }));
    }

    const bedrockStop = { rawSse: [
      sseFrame({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Wire checked" } } }),
      sseFrame({ messageStop: { stopReason: "end_turn" } }),
    ] };
    for (const [title, model] of [
      ["[#12234] Bedrock omits GPT-6 reasoning controls when off",
        "global.openai.gpt-6-sol"],
      ["[#12236] Bedrock omits reasoning controls when GLM hides off",
        "global.zai.glm-5.3"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "amazon-bedrock", model, [bedrockStop], ["--thinking", "off"]);
        const [req] = mock.requests;
        assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Wire checked" &&
          mock.requests.length === 1 && req.path.endsWith("/converse-stream") &&
          req.body.additionalModelRequestFields === undefined, res.stderr || req?.rawBody);
        return "the ConverseStream request omitted reasoning fields when thinking was off";
      }, loopbackProvider("amazon-bedrock", {}));
    }

    for (const [title, headers, apiKey, expected] of [
      ["[#12179] Bedrock forwards custom headers on the normal agent request",
        { "X-Custom": "agent-header" }, "batch10-key", "agent-header"],
      ["[#12188] Bedrock treats the explicit API key as a bearer token",
        {}, "explicit-bedrock-key", undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "amazon-bedrock", "global.openai.gpt-6-sol", [bedrockStop], ["--api-key", apiKey]);
        const [req] = mock.requests;
        assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Wire checked" &&
          mock.requests.length === 1 && req.path.endsWith("/converse-stream") &&
          req.headers["x-custom"] === expected && req.headers.authorization === "Bearer " + apiKey,
          res.stderr || JSON.stringify(req?.headers));
        return "the ConverseStream request carried the expected bearer and configured headers";
      }, loopbackProvider("amazon-bedrock", { headers }));
    }

    await runScenario("[#12629] Gemini and Vertex end a continuation turn after one request", async (env) => {
      for (const provider of googleAdapters) {
        writeFileSync(env.modelsJsonPath, loopbackProvider(provider, {
          api: provider === "google-vertex" ? "google-vertex" : "google-generative-ai",
          models: [{ id: "gemini-2.5-flash" }],
        }).modelsRaw);
        const before = mock.requests.length;
        const { msg } = await streamProbe(env, provider, "gemini-2.5-flash", [{ rawSse: [sseFrame({
          candidates: [{ content: { role: "model", parts: [{ text: "partial" }] },
            finishReason: "CONTINUATION", continuationToken: "token-1" }],
        })] }]);
        assert(mock.requests.length === before + 1 && mock.requests[before].protocol === "google" &&
          msg.stopReason === "length" && messageText(msg) === "partial", JSON.stringify(msg));
      }
      return "both Google transports returned a length stop without continuing";
    });

    for (const [title, basePath, headers, userAgent] of [
      ["[#12663] Vertex sends a real API key on the API-key route", "/v1", {}, /^pi\/1\.12\.0\b/],
      ["[#12665] Vertex preserves the configured User-Agent", "/v1", { "User-Agent": "custom-agent" }, /^custom-agent$/],
      ["[#12667] Vertex routes API-key requests to a custom base URL", "/custom/collection", {}, /^pi\/1\.12\.0\b/],
      ["[#12668] Vertex keeps a versioned custom URL without appending another version",
        "/teams/vertex/v1beta1", {}, /^pi\/1\.12\.0\b/],
    ] as const) {
      await runScenario(title, async (env) => {
        const model = "gemini-2.5-flash";
        const req = await completeProbe(env, "google-vertex", model, ["--api-key", "AIzaSyExampleRealisticLookingApiKey123456"]);
        assert(req.protocol === "google" && req.path === `${basePath}/models/${model}:streamGenerateContent` &&
          new URLSearchParams(req.query).get("alt") === "sse" && userAgent.test(req.headers["user-agent"] ?? "") &&
          req.headers["x-goog-api-key"] === "AIzaSyExampleRealisticLookingApiKey123456" && req.headers.authorization === undefined,
          JSON.stringify(req));
        return "the key and request path reached the Vertex endpoint";
      }, loopbackProvider("google-vertex", { baseUrl: mock.origin + basePath, headers,
        api: "google-vertex", models: [{ id: "gemini-2.5-flash" }],
      }));
    }

    const agentRetrySettings = { settingsRaw: JSON.stringify({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 10, provider: { maxRetries: 1, maxRetryDelayMs: 500 } },
      cacheWarming: "off", autoCompact: false,
    }) };
    const allowanceText = "You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset.";
    const allowanceError = { code: "too_many_requests", message: allowanceText };
    const zeroLimitText = "Rate limit exceeded for model gemini-4-argon (limit: 0 tokens per day)";
    const quotaError = (quotaId: string, quotaValue: string) => ({
      message: "Resource exhausted.",
      details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId, quotaValue }] }],
    });
    const unavailable = "gemini-4-hydrogen is not available on the Google AI Ultra plan. Choose another model.";
    const allowanceGuide = "Learn more: https://ai.dev/connect";
    for (const [title, cases] of [
      ["[#12569] Google Interactions preserves allowance text and adds only a meaningful reset",
        [[429, allowanceError, "1050000", `429 ${allowanceText} Resets in 12d 3h. ${allowanceGuide}`],
          [429, allowanceError, "30", `429 ${allowanceText} ${allowanceGuide}`]]],
      ["[#12570] Google Interactions identifies monthly quota errors from three provider forms",
        [[429, quotaError("GenerateTokensPer30DaysPerUser", "1000000"), "0", "429 Resource exhausted. Monthly Google AI Ultra allowance reached."],
          [429, { message: "Rate limit exceeded (usage per month)" }, "0", "Monthly Google AI Ultra allowance reached"],
          [429, { message: "Too many requests." }, "19104", "429 Too many requests. Monthly Google AI Ultra allowance reached (resets in 5h 19m)."]]],
      ["[#12573] Google Interactions explains both unsupported-model response forms",
        ["Model gemini-4-argon is not supported for per-user quota requests.", "Model gemini-4-argon isn't supported for this request."]
          .map(message => [400, { message, code: "invalid_request" }, "0", `400 ${message} ${unavailable}`] as const)],
      ["[#12577] Google Interactions monthly allowance stops request and agent retries",
        [[429, allowanceError, "0", allowanceText]]],
      ["[#12578] Google Interactions excluded model stops request and agent retries",
        [[429, { message: zeroLimitText }, "0", unavailable]]],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const [httpStatus, error, retryAfter, diagnostic] of cases) {
          const before = mock.requests.length;
          mock.setTurns([{ httpStatus, httpBody: JSON.stringify({ error }), retryAfter }, { text: "unexpected retry" }]);
          const res = await runMito(bin, interactionsArgs("Check allowance", ["--tools", "none"]), env, 8_000);
          const msg = lastAssistant(parseJsonLines(res.stdout));
          assert(res.code !== 0 && msg.stopReason === "error" && String(msg.errorMessage).includes(diagnostic) &&
            mock.requests.length === before + 1 && mock.requests[before].protocol === "interactions", JSON.stringify(msg));
        }
        return "the provider diagnostic was surfaced after one attempt for each response";
      }, agentRetrySettings);
    }

    await runScenario("[#12579] Google Interactions retries a per-minute limit and streams the answer", async (env) => {
      mock.setTurns([
        { httpStatus: 429, httpBody: JSON.stringify({ error: { message: "Too many requests." } }), retryAfter: "0" },
        { rawSse: [interactionStart(0, "model_output"), interactionDelta(0, "text", { text: "hello" }),
          interactionStop(0), interactionEnd("completed")] },
      ]);
      const res = await runMito(bin, interactionsArgs("Retry this turn", ["--tools", "none"]), env, 8_000);
      const events = parseJsonLines(res.stdout);
      const msg = lastAssistant(events);
      assert(res.code === 0 && mock.requests.length === 2 && mock.requests.every(req => req.protocol === "interactions") &&
        mock.requests[0].rawBody === mock.requests[1].rawBody && msg.stopReason === "stop" &&
        Bun.deepEquals(msg.content, [{ type: "text", text: "hello" }]) && textDeltas(events) === "hello", JSON.stringify(msg));
      return "the same request was retried once and yielded one text block";
    }, agentRetrySettings);

    const mistralTransport = loopbackProvider("mistral", {});
    const mistralModel = "mistral-large-latest";
    const mistralDelta = (delta: object, finish_reason: string | null = null, usage?: object) =>
      sseFrame({ id: "mistral-batch10", choices: [{ index: 0, delta, finish_reason }], usage });
    const nativeThought = (text: string) => ({ type: "thinking", thinking: [{ type: "text", text }] });
    const mistralTimeout = { ...mistralTransport, settingsRaw: JSON.stringify({
      retry: { enabled: false, provider: { maxRetries: 0, timeoutMs: 170 } }, cacheWarming: "off",
    }) };
    await runScenario("[#12796] Mistral reports its timeout waiting for response headers", async (env) => {
      const { res, msg } = await streamProbe(env, "mistral", mistralModel, [{ headerDelayMs: 650, text: "too late" }]);
      assert(res.code !== 0 && mock.requests.length === 1 && msg.stopReason === "error" &&
        String(msg.errorMessage).endsWith("Mistral response headers timed out after 170ms"), JSON.stringify(msg));
      return "the header timeout terminated the single request";
    }, mistralTimeout);

    await runScenario("[#12797] Mistral keeps an active response open longer than the header timeout", async (env) => {
      const { res, events, msg } = await streamProbe(env, "mistral", mistralModel, [{ frameDelayMs: 90, rawSse: [
        ...Array.from({ length: 5 }, () => mistralDelta({ content: [nativeThought("x")] })),
        mistralDelta({}, "stop"), "data: [DONE]\n\n",
      ] }]);
      const content = msg.content as Array<Record<string, unknown>>;
      assert(res.code === 0 && mock.requests.length === 1 && mock.requests[0].sseChunksSent === 7 &&
        msg.stopReason === "stop" && thinkingDeltas(events) === "xxxxx" &&
        content.length === 1 && content[0].type === "thinking" && content[0].thinking === "xxxxx", JSON.stringify(msg));
      return "every thinking delta survived a response longer than the header deadline";
    }, mistralTimeout);

    await runScenario("[#12798] Mistral preserves an HTTP rejection status and JSON body", async (env) => {
      const httpBody = '{"message":"blocked by gateway"}';
      const { res, msg } = await streamProbe(env, "mistral", mistralModel, [{ httpStatus: 403, httpBody }]);
      assert(res.code !== 0 && mock.requests.length === 1 && msg.stopReason === "error" &&
        msg.errorMessage === `Mistral API error (403): ${httpBody}`, JSON.stringify(msg));
      return "the full gateway response reached the assistant error";
    }, mistralTransport);

    for (const [title, thinking, promptMode] of [
      ["[#12802] Mistral Magistral sends reasoning prompt mode for an unmapped model", "medium", "reasoning"],
      ["[#12803] Mistral Magistral omits both reasoning controls with thinking omitted", undefined, undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        const req = await completeProbe(env, "mistral", "magistral-medium-latest", thinking ? ["--thinking", thinking] : []);
        assert(req.protocol === "completions" && req.body.prompt_mode === promptMode &&
          req.body.reasoning_effort === undefined, req.rawBody);
        return "the Magistral request used the expected reasoning toggle";
      }, mistralTransport);
    }

    await runScenario("[#12795] Mistral aborts while waiting for an SSE data chunk", async (env) => {
      mock.setTurns([{ rawSse: [": opened\n\n"], holdStreamMs: 4_000 }]);
      const rpc = new RpcClient(bin, modelArgs("mistral", mistralModel, ["--mode", "rpc", "--tools", "none"]), env);
      try {
        rpc.send({ id: "waiting", type: "prompt", message: "Wait for the first chunk" });
        assert((await rpc.waitForResponse("waiting")).success, "Mistral prompt rejected");
        await waitUntil(() => mock.requests[0]?.sseChunksSent === 1, 3_000, "open Mistral SSE response");
        rpc.send({ id: "abort-wait", type: "abort" });
        assert((await rpc.waitForResponse("abort-wait")).success, "Mistral abort rejected");
        const event = await rpc.waitFor(ev => ev.type === "message_end" &&
          (ev.message as Record<string, unknown>)?.stopReason === "aborted", "aborted assistant", 4_000);
        assert(messageText(event.message as Record<string, unknown>) === "" && mock.requests.length === 1,
          JSON.stringify(event));
        await waitUntil(() => mock.abortedCount === 1, 2_000, "Mistral disconnect");
        return "the live RPC abort closed the stalled SSE connection";
      } finally {
        await rpc.close();
      }
    }, mistralTransport);

    await runScenario("[#12791] Empty Mistral deltas do not split thought, text or fragmented tool calls", async (env) => {
      const toolDelta = (args: string, first = false) => ({ content: "", tool_calls: [{
        index: 0, ...(first ? { id: "abc123456" } : {}), function: { name: first ? "read" : "", arguments: args },
      }] });
      const { res, events } = await streamProbe(env, "mistral", "zai-glm-5-3", [{ rawSse: [
        mistralDelta({ content: "" }), mistralDelta({ content: [nativeThought("first part,")] }),
        mistralDelta({ content: "" }), mistralDelta({ content: [{ type: "text", text: "" }] }),
        mistralDelta({ content: [nativeThought(" second part."), { type: "text", text: "Reading." }] }),
        mistralDelta(toolDelta("", true)), mistralDelta(toolDelta('{"path":')), mistralDelta(toolDelta('"a.txt"}')),
        mistralDelta({ content: "" }, "tool_calls"), "data: [DONE]\n\n",
      ] }, { text: "Wire checked" }], ["--tools", "read"]);
      const [first] = assistantMessages(events);
      assert(res.code === 0 && mock.requests.length === 2 && first.stopReason === "toolUse" &&
        Bun.deepEquals(first.content, [{ type: "thinking", thinking: "first part, second part." },
          { type: "text", text: "Reading." }, { type: "toolCall", id: "abc123456", name: "read", arguments: { path: "a.txt" } }]) &&
        toolExecutions(events).ends.get("abc123456")?.text.includes("ALPHA_FILE_CONTENT"), JSON.stringify(first));
      return "the assistant retained exactly three blocks and executed the complete read arguments";
    }, mistralTransport);

    const callbackFetch = (url: URL | string, method = "GET") =>
      fetch(url, { method, signal: AbortSignal.timeout(3_000), headers: { Connection: "close" } });

    await runScenario("[#12912] OAuth callback ignores stray requests until the correct state and code", async (env) => {
      const { pty, redirectUrl, state } = await authLoginCallback(env, "radius", ["--no-browser"]);
      try {
        assert(redirectUrl.hostname === "127.0.0.1" && state.length > 0, redirectUrl.toString());
        const wrongPath = await callbackFetch(new URL("/other", redirectUrl));
        await wrongPath.text();
        const wrongState = await callbackFetch(oauthCallbackUrl(redirectUrl, "stray", "wrong-state"));
        const mismatch = await wrongState.text();
        const wrongMethod = await callbackFetch(oauthCallbackUrl(redirectUrl, "stray", state), "POST");
        await wrongMethod.text();
        const missingCode = new URL(redirectUrl);
        missingCode.searchParams.set("state", state);
        const missing = await callbackFetch(missingCode);
        await missing.text();
        assert(wrongPath.status === 404 && wrongState.status === 400 && mismatch.includes("State mismatch.") &&
          wrongMethod.status === 404 && missing.status === 400 && mock.requests.length === 0, mismatch);
        const valid = await callbackFetch(oauthCallbackUrl(redirectUrl, "the-code", state));
        const page = await valid.text();
        assert(valid.status === 200 && valid.headers.get("content-type") === "text/html; charset=utf-8" &&
          page.includes("Authentication successful") && page.includes("Signed in to Radius Gateway.") &&
          await waitPtyExit(pty, 5_000) === 0 && mock.requests.length === 1 &&
          mock.requests[0].body.code === "the-code" && existsSync(join(env.agentDir, "auth.json")), page);
        return "four stray requests were ignored and only the valid code was exchanged";
      } finally {
        await disposePty(pty);
      }
    });

    await runScenario("[#12915] OAuth callback reports a provider redirect error without exchanging a token", async (env) => {
      const { pty, redirectUrl, state } = await authLoginCallback(env, "radius", ["--no-browser"]);
      try {
        redirectUrl.searchParams.set("state", state);
        redirectUrl.searchParams.set("error", "access_denied");
        redirectUrl.searchParams.set("error_description", "User denied access");
        const response = await callbackFetch(redirectUrl);
        const page = await response.text();
        assert(response.status === 400 && page.includes("User denied access") &&
          await waitPtyExit(pty, 5_000) !== 0 && pty.raw().includes("User denied access") &&
          mock.requests.length === 0 && !existsSync(join(env.agentDir, "auth.json")), page + pty.raw());
        return "the browser and CLI reported the same denial without storing a credential";
      } finally {
        await disposePty(pty);
      }
    });

    await runScenario("[#12874] A stored OpenAI API key takes precedence over the environment", async (env) => {
      const stored = join(env.agentDir, "auth.json");
      writeFileSync(stored, JSON.stringify({ openai: { type: "api_key", key: "stored-key" } }));
      const ambient = { OPENAI_API_KEY: "env-key" };
      const selected = await completeProbe(env, "openai", "gpt-4o-mini", [], ambient);
      rmSync(stored);
      const fallback = await completeProbe(env, "openai", "gpt-4o-mini", [], ambient);
      assert(selected.headers.authorization === "Bearer stored-key" && fallback.headers.authorization === "Bearer env-key",
        "stored and ambient authentication precedence differed on the wire");
      return "removing the stored key restored the environment fallback";
    }, { modelsRaw: JSON.stringify({ providers: { openai: { baseUrl: mock.origin + "/v1", api: "openai-completions" } } }) });

    const priceImageResponse = async (env: IsolatedEnv, usage: object) => {
      const before = mock.requests.length;
      const imageModel = "google/gemini-3-pro-image";
      const result = await runModelTool(env, {
        baseUrl: mock.origin + "/studio/v1", apiKey: "image-pricing-key",
        models: [{ id: imageModel, type: "image", api: "openrouter-chat-images", output: ["image"],
          cost: { input: 2, output: 12, imageOutput: 120, cacheRead: 0.2, cacheWrite: 0.375 } }],
      }, `
        const model = await models.getModelOfType("image", "studio", ${JSON.stringify(imageModel)});
        return await models.generateImages(model, { input: [{ type: "text", text: "A compass rose" }] });
      `, [{ httpStatus: 200, httpBody: JSON.stringify({
        id: "image-pricing-response", usage, choices: [{ finish_reason: "stop", message: {
          content: null, images: [{ image_url: `data:image/png;base64,${TINY_PNG_BASE64}` }],
        } }],
      }) }]);
      const request = mock.requests[before + 1];
      assert(mock.requests.length === before + 3 && request.path === "/studio/v1/chat/completions" &&
        request.body.model === imageModel && request.body.stream === false &&
        request.headers.authorization === "Bearer image-pricing-key" &&
        result.stopReason === "stop", JSON.stringify(result));
      return result;
    };

    await runScenario("[#13209] OpenRouter prices reasoning and image tokens as subsets of output", async (env) => {
      const { usage } = await priceImageResponse(env, {
        prompt_tokens: 15, completion_tokens: 2290,
        completion_tokens_details: { reasoning_tokens: 1000, image_tokens: 1120 },
      });
      assert(usage.output === 2290 && usage.reasoning === 1000 && usage.imageOutput === 1120 &&
        Math.abs(usage.cost.output - (1120 * 120 + 1170 * 12) / 1e6) < 1e-9 &&
        usage.cost.totalFromProvider !== true, JSON.stringify(usage));
      return "image and other output tokens used different catalog rates without double-counting reasoning";
    });

    const upstreamCostParts = { upstream_inference_prompt_cost: 0.6, upstream_inference_completions_cost: 0.3 };
    for (const [title, accounting, expected, reported] of [
      ["[#13212] OpenRouter favors a reported non-BYOK total over catalog rates",
        [{ cost: 0, is_byok: false, cost_details: { upstream_inference_cost: 0 } }], 0, true],
      ["[#13213] OpenRouter adds upstream inference cost to a BYOK charge",
        [{ cost: 0.1, is_byok: true, cost_details: { ...upstreamCostParts, upstream_inference_cost: 0.9 } }], 1, true],
      ["[#13214] OpenRouter sums BYOK components when the upstream total is missing",
        [{ cost: 0.1, is_byok: true, cost_details: { ...upstreamCostParts, upstream_inference_cost: null } }], 1, true],
      ["[#13215] OpenRouter keeps catalog prices for incomplete accounting",
        [{ cost: null, is_byok: false, cost_details: null }, { cost: 0.1, is_byok: true, cost_details: null }],
        (15 * 2 + 1290 * 120) / 1e6, false],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const report of accounting) {
          const result = await priceImageResponse(env, { prompt_tokens: 15, completion_tokens: 1290, ...report });
          assert(result.output.length === 1 && result.output[0].type === "image" &&
            Math.abs(result.usage.cost.total - expected) < 1e-9 &&
            (result.usage.cost.totalFromProvider === true) === reported, JSON.stringify(result.usage));
        }
        return "the live result retained the correct total and the accounting source";
      });
    }

    await runScenario("[#12880] OAuth refresh rotates an expired credential and returns its new bearer", async (env) => {
      const path = join(env.agentDir, "auth.json");
      writeFileSync(path, JSON.stringify({ radius: {
        type: "oauth", access: "old-token", refresh: "old-refresh", expires: 1, gateway: mock.origin,
      } }));
      mock.setTurns([{ httpStatus: 200, httpBody: JSON.stringify({
        access_token: "new-token", refresh_token: "new-refresh", expires_in: 3600,
      }) }]);
      const res = await runMito(bin, ["auth", "print-bearer-token", "--provider", "radius"], env, 8_000);
      const stored = JSON.parse(readFileSync(path, "utf8")).radius;
      const [req] = mock.requests;
      assert(res.code === 0 && res.stdout.trim() === "new-token" && mock.requests.length === 1 &&
        req.body.grant_type === "refresh_token" && req.body.refresh_token === "old-refresh" &&
        stored.access === "new-token" && stored.refresh === "new-refresh" && stored.expires > Date.now(),
        res.stderr || "the credential store or refresh form differed from the expected values");
      return "one refresh exchanged the expired credential and persisted both rotated tokens";
    }, routed("radius"));

    await runScenario("[#12198] The Bedrock CLI catalog includes provider models", async (env) => {
      const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "amazon-bedrock"], env);
      const rows = res.stdout.split("\n").filter(line => line.startsWith("amazon-bedrock\t"));
      assert(res.code === 0 && rows.some(line => line.includes("\tglobal.openai.gpt-6-sol\t")) &&
        rows.some(line => line.includes("\topenai.gpt-oss-120b-1:0\t")) && mock.requests.length === 0, res.stderr || res.stdout);
      return `${rows.length} Bedrock models came from the live catalog without a request`;
    }, loopbackProvider("amazon-bedrock", {}));

    await runScenario("[#12149] The Baseten GLM 5.2 catalog lists only text input", async (env) => {
      const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "zai-org/GLM-5.2"], env);
      const row = res.stdout.split("\n").find(line => line.startsWith("baseten\tzai-org/GLM-5.2\t"));
      assert(res.code === 0 && row?.split("\t").at(-1) === "no" && mock.requests.length === 0, res.stderr || res.stdout);
      return "the built-in GLM 5.2 row excludes image input";
    }, loopbackProvider("baseten", {}));

    for (const [title, provider, extraEnv, token] of [
      ["[#12454] Copilot does not accept generic GitHub environment credentials",
        "github-copilot", { GH_TOKEN: "gh-token", GITHUB_TOKEN: "github-token" }, undefined],
      ["[#12455] Copilot resolves COPILOT_GITHUB_TOKEN even with generic tokens set",
        "github-copilot", { COPILOT_GITHUB_TOKEN: "copilot-token", GH_TOKEN: "gh-token", GITHUB_TOKEN: "github-token" }, "copilot-token"],
      ["[#12456] ZAI China Coding Plan resolves its dedicated environment key",
        "zai-coding-cn", { ZAI_CODING_CN_API_KEY: "zai-coding-cn-token" }, "zai-coding-cn-token"],
    ] as const) {
      await runScenario(title, async (env) => {
        const res = await runMito(bin, ["auth", "print-api-key", "--provider", provider], env, 5_000, extraEnv);
        assert(mock.requests.length === 0 && (token === undefined ? res.code !== 0 && !res.stdout.trim() :
          res.code === 0 && res.stdout.trim() === token), res.stderr || res.stdout);
        return "the CLI resolved only the provider's supported environment key";
      }, routed(provider));
    }

    for (const [title, provider, model, compat] of [
      ["[#13076] Completions leaves strict off when model compatibility disables it",
        "openai", "gpt-4o-mini", { supportsStrictMode: false }],
      ["[#13077] Unknown Completions endpoints keep optional schema properties optional",
        "batch-proxy", "probe", {}],
      ["[#13078] DeepSeek Completions retains strict tools on the built-in model",
        "deepseek", "deepseek-v4-pro", undefined],
      ["[#13079] Groq Completions sends a non-strict tool schema", "groq", "openai/gpt-oss-20b", undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        const req = await completeProbe(env, provider, model, ["--tools", "read"]);
        const tools = req.body.tools as Array<{ function: { name: string; strict?: boolean; parameters: { required: string[] } } }>;
        assert(req.protocol === "completions" && tools.length === 1 && tools[0].function.name === "read" &&
          tools[0].function.strict === (provider === "deepseek" ? true : undefined) &&
          Bun.deepEquals(tools[0].function.parameters.required, provider === "deepseek" ?
            ["path", "offset", "limit"] : ["path"]), req.rawBody);
        return "the read schema kept the required fields and strictness appropriate for the provider";
      }, loopbackProvider(provider, { api: "openai-completions", ...(provider === "batch-proxy" ?
        { models: [{ id: model, compat }] } : { modelOverrides: { [model]: { compat } } }),
      }));
    }

    for (const [title, finishReason, delta, diagnostic, supportsFinishReason] of [
      ["[#13089] Completions surfaces an unknown provider finish reason as an error",
        "network_error", "partial", "Provider finish_reason: network_error", true],
      ["[#13091] Completions rejects EOF after only null finish reasons",
        null, "partial answer", "Stream ended without finish_reason", true],
      ["[#13092] Completions accepts a finish-reasonless stream when compatibility allows it",
        null, "complete answer", undefined, false],
    ] as const) {
      await runScenario(title, async (env) => {
        const frames = [sseFrame({ choices: [{ delta: { content: delta }, finish_reason: null }] })];
        if (finishReason) frames.push(sseFrame({ choices: [{ delta: {}, finish_reason: finishReason }] }));
        else if (supportsFinishReason) frames.push(frames[0]);
        const { res, events, msg } = await streamProbe(env, "batch-proxy", "probe", [{ rawSse: frames }]);
        assert(mock.requests.length === 1 && textDeltas(events).includes(delta) &&
          (diagnostic ? res.code !== 0 && msg.stopReason === "error" && msg.errorMessage === diagnostic :
            res.code === 0 && msg.stopReason === "stop" && messageText(msg) === delta), JSON.stringify(msg));
        return "the codec applied the configured terminal-frame requirement";
      }, loopbackProvider("batch-proxy", { api: "openai-completions", models: [{ id: "probe", compat: { supportsFinishReason } }] }));
    }

    await runScenario("[#13090] Completions ignores a JSON null SSE frame without losing identity or usage", async (env) => {
      const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [{ rawSse: [
        sseFrame(null),
        sseFrame({ id: "chatcmpl-test", choices: [{ delta: { content: "OK" }, finish_reason: null }] }),
        sseFrame({ id: "chatcmpl-test", choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }),
      ] }]);
      assert(res.code === 0 && mock.requests.length === 1 && msg.stopReason === "stop" && msg.errorMessage === undefined &&
        msg.responseId === "chatcmpl-test" && messageUsage(msg).totalTokens === 4 &&
        Bun.deepEquals(msg.content, [{ type: "text", text: "OK" }]), JSON.stringify(msg));
      return "the valid chunks alone determined identity, usage and content";
    }, batchCompletions);

    for (const [title, provider, model, api, thinking] of [
      ["[#11951] Mistral keeps partial output on abort and accepts a follow-up",
        "mistral", "mistral-medium-latest", "mistral-conversations", "off"],
      ["[#11953] Together keeps partial output on abort and accepts a follow-up",
        "together", "moonshotai/Kimi-K3", "openai-completions", "high"],
      ["[#11955] Baseten keeps partial output on abort and accepts a follow-up",
        "baseten", "zai-org/GLM-5.2", "openai-completions", "high"],
      ["[#11957] MiniMax keeps partial output on abort and accepts a follow-up",
        "minimax", "MiniMax-M2.7", "openai-completions", "off"],
      ["[#11959] Xiaomi keeps partial output on abort and accepts a follow-up",
        "xiaomi", "mimo-v2.6-pro", "openai-completions", "off"],
      ["[#11967] Qwen Token Plan keeps partial output on abort and accepts a follow-up",
        "qwen-token-plan", "qwen3.7-max", "openai-completions", "off"],
      ["[#11969] Qwen Individual keeps partial output on abort and accepts a follow-up",
        "qwen-token-plan-individual", "qwen3.8-max", "openai-completions", "off"],
      ["[#11971] Qwen China keeps partial output on abort and accepts a follow-up",
        "qwen-token-plan-cn", "qwen3.7-max", "openai-completions", "off"],
      ["[#11973] Qwen Individual China keeps partial output on abort and accepts a follow-up",
        "qwen-token-plan-individual-cn", "qwen3.8-max", "openai-completions", "off"],
    ] as const) {
      await runScenario(title, async (env) => {
        const partial = "Partial provider output that has at least fifty characters.";
        mock.setTurns([{ rawSse: [mistralDelta({ content: partial })], holdStreamMs: 6_000 }, { text: "Follow-up answer" }]);
        const rpc = new RpcClient(bin, modelArgs(provider, model, ["--mode", "rpc", "--tools", "none", "--thinking", thinking]), env);
        try {
          rpc.send({ id: "first", type: "prompt", message: "Think step by step, then list fifty names." });
          assert((await rpc.waitForResponse("first")).success, "initial prompt rejected");
          await rpc.waitFor(ev => textDeltas([ev]) === partial, "first fifty characters", 5_000);
          rpc.send({ id: "cancel", type: "abort" });
          assert((await rpc.waitForResponse("cancel")).success, "abort rejected");
          const aborted = await rpc.waitFor(ev => ev.type === "agent_end" && ev.aborted === true, "aborted turn", 5_000);
          const messages = aborted.messages as Array<Record<string, unknown>>;
          const assistant = messages.find(message => message.role === "assistant");
          assert(assistant?.stopReason === "aborted" && messageText(assistant) === partial, JSON.stringify(aborted));
          await waitUntil(() => mock.abortedCount === 1, 2_000, "abort on provider connection");
          rpc.send({ id: "next", type: "prompt", message: "Please continue with five names." });
          assert((await rpc.waitForResponse("next")).success, "follow-up prompt rejected");
          const finished = await rpc.waitFor(ev => ev.type === "agent_end" && ev.aborted === false, "completed follow-up", 5_000);
          const followUp = (finished.messages as Array<Record<string, unknown>>).filter(message => message.role === "assistant").at(-1);
          assert(followUp?.stopReason === "stop" && messageText(followUp) === "Follow-up answer" &&
            mock.requests.length === 2 && mock.requests.every(req => req.protocol === "completions" && req.body.model === model) &&
            mock.requests[1].rawBody.includes("Please continue with five names."), JSON.stringify(finished));
          return "the first response stopped with its partial text and the next turn completed";
        } finally {
          await rpc.close();
        }
      }, loopbackProvider(provider, { api }));
    }

    // Batch 11. Override vendor endpoints while keeping built-in models and codecs.
    const vendorKey = "vendor-probe-key";
    const vendorProbe = (provider: string, config: object = {}) =>
      loopbackProvider(provider, { apiKey: vendorKey, ...config });
    const providerEvents = (events: Array<Record<string, unknown>>) =>
      events.filter(event => event.type === "message_update").map(event =>
        event.assistantMessageEvent as Record<string, unknown>);

    const assertVendorRequest = (
      request: CapturedRequest, protocol: "completions" | "responses",
      model: string, prompt: string,
    ) => {
      assert(request.protocol === protocol && request.method === "POST" && request.body.model === model &&
        request.body.stream === true && request.headers.authorization === "Bearer " + vendorKey &&
        request.rawBody.includes(prompt), JSON.stringify(request));
    };

    for (const { provider, model, scenarios } of [
      {
        provider: "deepseek", model: "deepseek-flash",
        scenarios: [
          ["[#13444] DeepSeek completes two successive text prompts", "text"],
          ["[#13445] DeepSeek assembles streamed tool arguments", "tool"],
          ["[#13446] DeepSeek emits ordered text stream events", "stream"],
          ["[#13447] DeepSeek streams thinking separately from the answer", "thinking", "high"],
          ["[#13448] DeepSeek continues after two tool results in a thinking turn", "multi", "high"],
        ],
      },
      {
        provider: "xai", model: "grok-4.7",
        scenarios: [
          ["[#13463] xAI completes two successive Responses prompts", "text"],
          ["[#13464] xAI assembles streamed Responses tool arguments", "tool"],
          ["[#13465] xAI emits ordered Responses text stream events", "stream"],
          ["[#13466] xAI streams a separate reasoning summary", "thinking", "medium"],
          ["[#13467] xAI continues a reasoning turn after two tool results", "multi", "medium"],
        ],
      },
      {
        provider: "groq", model: "openai/gpt-oss-20b",
        scenarios: [
          ["[#13468] Groq completes two successive text prompts", "text"],
          ["[#13469] Groq assembles streamed tool arguments", "tool"],
          ["[#13470] Groq emits ordered text stream events", "stream"],
          ["[#13471] Groq streams thinking separately from the answer", "thinking", "medium"],
          ["[#13472] Groq continues after two tool results in a thinking turn", "multi", "medium"],
        ],
      },
      {
        provider: "cerebras", model: "gpt-oss-120b",
        scenarios: [
          ["[#13473] Cerebras completes two successive text prompts", "text"],
          ["[#13474] Cerebras assembles streamed tool arguments", "tool"],
          ["[#13475] Cerebras emits ordered text stream events", "stream"],
          ["[#13476] Cerebras streams thinking separately from the answer", "thinking", "medium"],
          ["[#13477] Cerebras continues after two tool results in a thinking turn", "multi", "medium"],
        ],
      },
      {
        provider: "together", model: "moonshotai/Kimi-K3",
        scenarios: [
          ["[#13503] Together completes two successive text prompts", "text"],
          ["[#13504] Together assembles streamed tool arguments", "tool"],
          ["[#13505] Together emits ordered text stream events", "stream"],
          ["[#13506] Together streams thinking separately from the answer", "thinking", "high"],
          ["[#13507] Together continues after two tool results in a thinking turn", "multi", "high"],
        ],
      },
      {
        provider: "baseten", model: "zai-org/GLM-5.2",
        scenarios: [
          ["[#13509] Baseten completes two successive text prompts", "text"],
          ["[#13510] Baseten assembles streamed tool arguments", "tool"],
          ["[#13511] Baseten emits ordered text stream events", "stream"],
          ["[#13512] Baseten streams thinking separately from the answer", "thinking", "high"],
          ["[#13513] Baseten continues after two tool results in a thinking turn", "multi", "high"],
        ],
      },
      {
        provider: "zai", model: "glm-5.4",
        scenarios: [
          ["[#13540] Z.AI completes two successive text prompts", "text"],
          ["[#13541] Z.AI assembles streamed tool arguments", "tool"],
          ["[#13542] Z.AI emits ordered text stream events", "stream"],
          ["[#13543] Z.AI streams thinking separately from the answer", "thinking", "medium"],
          ["[#13544] Z.AI continues after two tool results in a thinking turn", "multi", "medium"],
        ],
      },
      {
        provider: "mistral", model: "mistral-medium-latest",
        scenarios: [
          ["[#13546] Mistral Medium completes two successive text prompts", "text"],
        ],
      },
      {
        provider: "mistral", model: "ministral-14b-latest",
        scenarios: [
          ["[#13551] Ministral completes two successive text prompts", "text"],
        ],
      },
    ] as const) {
      for (const [title, operation, level] of scenarios) {
        await runScenario(title, async (env) => {
          const protocol = provider === "xai" ? "responses" : "completions";
          const toolEnabled = operation === "tool" || operation === "multi";
          const args = ["--mode", "json", "--tools", toolEnabled ? "read" : "none"];
          if (level) args.push("--thinking", level);

          if (operation === "text") {
            const session = writeProbeSession(env, "provider-conversation");
            for (const [index, prompt, answer] of [
              [0, "Say hello", "Hello test successful"],
              [1, "Say goodbye", "Goodbye test successful"],
            ] as const) {
              mock.setTurns([{ text: answer, usage: { input: 23, output: 7 } }]);
              const res = await runMito(bin, modelArgs(provider, model, [...args, ...session, prompt])
                .filter(arg => arg !== "--no-session"), env, 8_000);
              const msg = lastAssistant(parseJsonLines(res.stdout));
              const request = mock.requests[index];
              assert(res.code === 0 && msg.provider === provider && msg.model === model && msg.stopReason === "stop" &&
                messageText(msg) === answer && msg.errorMessage === undefined && mock.requests.length === index + 1,
                res.stderr || JSON.stringify(msg));
              const usage = messageUsage(msg);
              assert(usage.input === 23 && usage.output === 7, JSON.stringify(usage));
              assertVendorRequest(request, protocol, model, prompt);
              if (index > 0) {
                assert(request.rawBody.includes("Say hello") && request.rawBody.includes("Hello test successful"), request.rawBody);
              }
            }
            return "both completions reported usage and the second request replayed the first exchange";
          }

          const text = ["one, ", "two, ", "three"];
          const thought = ["Inspect ", "the input."];
          const calls = [
            { id: "a12345678", name: "read", arguments: { path: "a.txt" }, chunks: ['{"path":', '"a.txt"}'] },
            { id: "b12345678", name: "read", arguments: { path: "b.txt" }, chunks: ['{"path":', '"b.txt"}'] },
          ].slice(0, operation === "multi" ? 2 : 1);
          if (toolEnabled) {
            mock.setTurns([{ toolCalls: calls, ...(operation === "multi" ? { reasoning: thought } : {}) }, { text }]);
          } else {
            mock.setTurns([{ text, ...(operation === "thinking" ? { reasoning: thought } : {}) }]);
          }

          const prompt = toolEnabled ? "Read the requested files" : "Count to three";
          const res = await runMito(bin, modelArgs(provider, model, [...args, prompt]), env, 8_000);
          const events = parseJsonLines(res.stdout);
          const updates = providerEvents(events);
          const messages = assistantMessages(events);
          const final = lastAssistant(events);
          assert(res.code === 0 && final.provider === provider && final.model === model &&
            final.stopReason === "stop" && messageText(final) === text.join("") &&
            mock.requests.length === (toolEnabled ? 2 : 1), res.stderr || JSON.stringify({ final, requests: mock.requests }));
          mock.requests.forEach(request => assertVendorRequest(request, protocol, model, prompt));

          if (operation === "stream") {
            const textUpdates = updates.filter(event => String(event.type).startsWith("text_"));
            assert(Bun.deepEquals(textUpdates.map(event => event.type),
              ["text_start", "text_delta", "text_delta", "text_delta", "text_end"]) &&
              Bun.deepEquals(textUpdates.filter(event => event.type === "text_delta").map(event => event.delta), text),
              JSON.stringify(textUpdates));
          }
          if (level) {
            const thinking = updates.filter(event => String(event.type).startsWith("thinking_"));
            const blocks = messages[0].content as Array<Record<string, unknown>>;
            assert(Bun.deepEquals(thinking.map(event => event.type),
              ["thinking_start", "thinking_delta", "thinking_delta", "thinking_end"]) &&
              thinkingDeltas(events) === thought.join("") &&
              blocks.some(block => block.type === "thinking" && block.thinking === thought.join("")),
              JSON.stringify({ thinking, blocks }));
          }
          if (toolEnabled) {
            const toolEnds = toolCallEndEvents(events);
            const executions = toolExecutions(events).ends;
            const initial = messages[0];
            const toolBlocks = (initial.content as Array<Record<string, unknown>>).filter(block => block.type === "toolCall");
            assert(messages.length === 2 && initial.stopReason === "toolUse" &&
              toolEnds.length === calls.length && toolBlocks.length === calls.length && executions.size === calls.length,
              JSON.stringify({ initial, toolEnds }));
            const followUp = mock.requests[1];
            for (const [index, call] of calls.entries()) {
              const block = toolBlocks[index];
              const id = String(block.id);
              const marker = index === 0 ? "ALPHA_FILE_CONTENT" : "BETA_FILE_CONTENT";
              const execution = executions.get(id);
              const deltas = updates.filter(event => event.type === "toolcall_delta" &&
                event.contentIndex === toolEnds[index].contentIndex);
              const start = updates.find(event => event.type === "toolcall_start" &&
                event.contentIndex === toolEnds[index].contentIndex);
              assert(start?.id === call.id && start.toolName === "read" && id === call.id && block.name === "read" && Bun.deepEquals(block.arguments, call.arguments) &&
                Bun.deepEquals(toolEnds[index].toolCall, block) &&
                deltas.map(event => event.delta).join("") === call.chunks.join("") &&
                execution?.toolName === "read" && !execution.isError && execution.text.includes(marker),
                JSON.stringify({ start, block, deltas, execution }));
              const history = (protocol === "responses" ? followUp.body.input : followUp.body.messages) as Array<Record<string, unknown>>;
              const replay = history.find(item => protocol === "responses"
                ? item.type === "function_call_output" && item.call_id === call.id
                : item.role === "tool" && item.tool_call_id === id);
              assert(replay && String(replay.content ?? replay.output).includes(marker), followUp.rawBody);
            }
          }
          return "the live model route preserved the expected stream events and final result";
        }, vendorProbe(provider));
      }
    }

    for (const [title, mode, retention, expected] of [
      ["[#13175] Responses sends a cache key by default", undefined, "short", "cache-session"],
      ["[#13176] Responses sends a cache key when explicitly enabled", "enabled", "short", "cache-session"],
      ["[#13177] Responses omits an explicitly disabled cache key", "disabled", "short", undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        const request = await completeProbe(env, "cache-proxy", "cache-model", writeProbeSession(env, "cache-session"),
          { PI_CACHE_RETENTION: retention });
        assert(request.protocol === "responses" && request.body.prompt_cache_key === expected, request.rawBody);
        return "the Responses payload followed the cache key policy";
      }, vendorProbe("cache-proxy", { api: "openai-responses",
        models: [{ id: "cache-model", compat: { promptCacheKeyMode: mode } }] }));
    }

    await runScenario("[#13008] Completions keeps omitted and auto proxy cache modes equivalent", async (env) => {
      for (const model of ["default-key", "auto-key"]) {
        for (const retention of ["short", "long"]) {
          const request = await completeProbe(env, "cache-proxy", model, writeProbeSession(env, "cache-session"),
            { PI_CACHE_RETENTION: retention });
          assert(request.protocol === "completions" && request.body.model === model &&
            request.body.prompt_cache_key === (retention === "long" ? "cache-session" : undefined) &&
            request.body.prompt_cache_retention === (retention === "long" ? "24h" : undefined), request.rawBody);
        }
      }
      return "both proxy defaults send a key only with long retention";
    }, vendorProbe("cache-proxy", { api: "openai-completions",
      models: [{ id: "default-key" }, { id: "auto-key", compat: { promptCacheKeyMode: "auto" } }] }));

    await runScenario("[#13010] Completions disables the key independently of short or long caching", async (env) => {
      for (const retention of ["short", "long"]) {
        const request = await completeProbe(env, "openai", "gpt-4o-mini", writeProbeSession(env, "cache-session"),
          { PI_CACHE_RETENTION: retention });
        assert(request.protocol === "completions" && request.body.prompt_cache_key === undefined &&
          request.body.prompt_cache_retention === (retention === "long" ? "24h" : undefined), request.rawBody);
      }
      return "long retention retained its lifetime with no prompt cache key";
    }, vendorProbe("openai", { api: "openai-completions",
      modelOverrides: { "gpt-4o-mini": { compat: { promptCacheKeyMode: "disabled", supportsLongCacheRetention: true } } },
    }));

    for (const [title, headers, userAgent] of [
      ["[#12595] Google streaming sends the Pi user agent", {}, /^pi\/1\.12\.0\b/],
      ["[#12596] Google streaming honors a configured user agent", { "User-Agent": "google-loopback-client" },
        /^google-loopback-client$/],
    ] as const) {
      await runScenario(title, async (env) => {
        const request = await completeProbe(env, "google", "gemini-2.5-flash");
        assert(request.protocol === "google" && request.path.endsWith("/gemini-2.5-flash:streamGenerateContent") &&
          request.headers["x-goog-api-key"] === vendorKey &&
          userAgent.test(request.headers["user-agent"] ?? ""), JSON.stringify(request));
        return "the live Google request sent the expected user agent";
      }, vendorProbe("google", { baseUrl: mock.origin + "/v1beta", headers }));
    }

    await runScenario("[#12628] A Gemini continuation finish ends the turn for length", async (env) => {
      const { res, msg } = await streamProbe(env, "google", "gemini-2.5-flash",
        [{ text: "Partial response", finishReason: "CONTINUATION" }]);
      assert(res.code !== 0 && res.stderr.includes("stopReason=length") &&
        mock.requests.length === 1 && mock.requests[0].protocol === "google" &&
        msg.stopReason === "length" && messageText(msg) === "Partial response", JSON.stringify({ res, msg }));
      return "the continuation ended after one request with the streamed text intact";
    }, vendorProbe("google", { baseUrl: mock.origin + "/v1beta" }));

    for (const [title, provider, model, status, body] of [
      ["[#12622] Google does not retry a terminal bad request", "google", "gemini-2.5-flash", 400, "Invalid Gemini argument"],
      ["[#13294] Bedrock preserves a plain-text gateway failure", "amazon-bedrock", "global.openai.gpt-6-sol",
        502, "The upstream gateway could not complete this request"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, provider, model,
          [{ httpStatus: status, httpBody: body, contentType: "text/plain" }], ["--thinking", "off"]);
        const request = mock.requests[0];
        assert(res.code !== 0 && msg.stopReason === "error" && mock.requests.length === 1 &&
          String(msg.errorMessage).includes(String(status)) && String(msg.errorMessage).includes(body) &&
          (provider === "google" ? request.protocol === "google" : request.path.endsWith("/converse-stream")),
          res.stderr || JSON.stringify({ msg, request }));
        return "the single streaming request preserved the provider diagnostic";
      }, { ...vendorProbe(provider, provider === "google" ? { baseUrl: mock.origin + "/v1beta" } : {}),
        settingsRaw: retrySettings(provider === "google" ? 2 : 0, 500) });
    }

    await runScenario("[#12242] Bedrock sends the configured user agent unchanged", async (env) => {
      const { res, msg } = await streamProbe(env, "amazon-bedrock", "global.openai.gpt-6-sol", [bedrockStop]);
      const request = mock.requests[0];
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Wire checked" &&
        mock.requests.length === 1 && request.path.endsWith("/converse-stream") &&
        request.headers["user-agent"] === "bedrock-loopback-client", res.stderr || JSON.stringify(request));
      return "the Bedrock request retained its explicit user agent";
    }, vendorProbe("amazon-bedrock", { headers: { "User-Agent": "bedrock-loopback-client" } }));

    for (const [title, reason] of [
      ["[#13190] Responses stops without retrying an incomplete content-filtered turn", "content_filter"],
      ["[#13191] Responses preserves an unknown terminal incomplete reason", "max_time_limit"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "openai", "gpt-4o", [{ rawSse: [
          sseFrame({ type: "response.incomplete", response: {
            id: "resp_incomplete", status: "incomplete", incomplete_details: { reason },
          } }),
        ] }]);
        assert(res.code !== 0 && mock.requests.length === 1 && mock.requests[0].protocol === "responses" &&
          msg.stopReason === "error" && msg.responseId === "resp_incomplete" &&
          msg.errorMessage === "Response incomplete: " + reason, res.stderr || JSON.stringify(msg));
        return "the binary surfaced the terminal reason and made no retry";
      }, { ...vendorProbe("openai", { api: "openai-responses" }), settingsRaw: JSON.stringify({
        cacheWarming: "off", retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, provider: { maxRetries: 0 } },
      }) });
    }

    const charge = (msg: Record<string, unknown>) => messageUsage(msg).cost as Record<string, unknown>;
    const agentRetryOptions = (enabled: boolean) => ({
      ...vendorProbe("openai", { api: "openai-completions" }),
      settingsRaw: JSON.stringify({
        cacheWarming: "off", retry: { enabled, maxRetries: 2, baseDelayMs: 20, provider: { maxRetries: 0 } },
      }),
    });
    for (const [title, enabled, status, diagnostics, expectedAttempts] of [
      ["[#13407] Agent retry stops on billing quota errors", true, 429, ["You exceeded your current quota, check your plan and billing details"], 1],
      ["[#13408] Agent retry surfaces the last failure when the attempt budget runs out", true, 503,
        ["Service unavailable initially", "Service unavailable again", "Service unavailable finally"], 3],
      ["[#13412] A disabled agent retry policy leaves transient failures terminal", false, 503, ["Service unavailable"], 1],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini",
          diagnostics.map(message => ({ httpStatus: status, httpBody: JSON.stringify({ error: { message } }) })));
        assert(res.code !== 0 && msg.stopReason === "error" && mock.requests.length === expectedAttempts &&
          mock.requests.every(request => request.protocol === "completions" && request.body.model === "gpt-4o-mini") &&
          String(msg.errorMessage).includes(diagnostics.at(-1)!), res.stderr || JSON.stringify({ msg, requests: mock.requests }));
        return "the agent made exactly the expected attempts and returned the last failure";
      }, agentRetryOptions(enabled));
    }

    await runScenario("[#13405] Agent retry leaves a successful first attempt alone", async (env) => {
      const request = await completeProbe(env, "openai", "gpt-4o-mini");
      assert(request.protocol === "completions" && request.body.model === "gpt-4o-mini", request.rawBody);
      return "a successful stream used one attempt with retry enabled";
    }, agentRetryOptions(true));

    await runScenario("[#13059] Completions makes no transport retries by default", async (env) => {
      const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
        { httpStatus: 429, httpBody: '{"error":{"message":"Transient rate limit"}}' }, { text: "Unexpected retry" },
      ]);
      assert(res.code !== 0 && msg.stopReason === "error" && String(msg.errorMessage).includes("Transient rate limit") &&
        mock.requests.length === 1 && mock.requests[0].protocol === "completions", res.stderr || JSON.stringify(msg));
      return "the default transport issued one request for the rate limit";
    }, { ...vendorProbe("openai", { api: "openai-completions" }), settingsRaw: JSON.stringify({
      cacheWarming: "off", retry: { enabled: false },
    }) });

    for (const [title, modelCompat, expectedField] of [
      ["[#20100] Custom models inherit their provider token limit field", undefined, "max_tokens"],
      ["[#20101] A custom model can override its provider token limit field",
        { maxTokensField: "max_completion_tokens", supportsUsageInStreaming: true }, "max_completion_tokens"],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Before compaction" }, { text: "Compacted history" }]);
        const rpc = new RpcClient(bin, modelArgs("registry-probe", "overlay-model",
          ["--mode", "rpc", "--tools", "none", "--session-dir", env.sessionsDir]), env);
        try {
          await routedPrompt(rpc, "seed", "Seed the compaction history");
          rpc.send({ id: "compact", type: "compact", keepTail: 1 });
          const result = await rpc.waitForResponse("compact");
          assert(result.success === true, JSON.stringify(result));
        } finally {
          await rpc.close();
        }
        assert(mock.requests.length === 2 && mock.requests[1].rawBody.includes("Seed the compaction history"),
          JSON.stringify(mock.requests));
        const request = mock.requests[1];
        const otherField = expectedField === "max_tokens" ? "max_completion_tokens" : "max_tokens";
        assert(request.protocol === "completions" && request.body.model === "overlay-model" &&
          request.body[expectedField] === 1024 && request.body[otherField] === undefined &&
          Bun.deepEquals(request.body.stream_options, modelCompat ? { include_usage: true } : undefined), request.rawBody);
        return "the resolved compatibility field reached the wire at the configured limit";
      }, vendorProbe("registry-probe", {
        api: "openai-completions", compat: { maxTokensField: "max_tokens", supportsUsageInStreaming: false },
        models: [{ id: "overlay-model", maxTokens: 4096, compat: modelCompat }],
      }));
    }

    await runScenario("[#20122] Multiple OpenRouter overrides keep their model-specific routing", async (env) => {
      for (const [model, only] of [["openai/gpt-4o", ["openai"]], ["moonshotai/kimi-k3", ["together"]]] as const) {
        const request = await completeProbe(env, "openrouter", model);
        assert(request.protocol === "completions" && request.body.model === model &&
          Bun.deepEquals(request.body.provider, { only }), request.rawBody);
      }
      return "each built-in model used its own routing override";
    }, vendorProbe("openrouter", { modelOverrides: {
      "openai/gpt-4o": { compat: { openRouterRouting: { only: ["openai"] } } },
      "moonshotai/kimi-k3": { compat: { openRouterRouting: { only: ["together"] } } },
    } }));

    await runScenario("[#20124] An override for an unknown model does not add a catalog row", async (env) => {
      const result = await runMito(bin, [...BASE_FLAGS, "--list-models", "openai"], env, 8_000);
      const models = result.stdout.split("\n").filter(row => row.startsWith("openai\t")).map(row => row.split("\t")[1]);
      assert(result.code === 0 && models.includes("gpt-4o") && !models.includes("no-such-model") &&
        mock.requests.length === 0, result.stderr || result.stdout);
      return "the known model remained available and the unknown override created no model";
    }, vendorProbe("openai", { modelOverrides: { "no-such-model": { maxTokens: 777 } } }));

    await runScenario("[#20125] A partial model cost override preserves the inherited output rate", async (env) => {
      const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
        { text: "Catalog price", usage: { input: 10_000, output: 5_000 } },
      ]);
      const usage = messageUsage(msg);
      const cost = charge(msg);
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Catalog price" &&
        mock.requests.length === 1 && usage.input === 10_000 && usage.output === 5_000 &&
        Math.abs(Number(cost.input) - 0.04) < 1e-10 && Math.abs(Number(cost.output) - 0.003) < 1e-10 &&
        Math.abs(Number(cost.total) - 0.043) < 1e-10 && cost.totalFromProvider !== true, JSON.stringify(usage));
      return "the override changed input pricing while output used the model's built-in rate";
    }, vendorProbe("openai", { api: "openai-completions",
      modelOverrides: { "gpt-4o-mini": { cost: { input: 4 } } },
    }));

    for (const [title, apiKey] of [
      ["[#20146] A failing key command cannot configure the provider", "!printf unusable; exit 1"],
      ["[#20147] A missing key command cannot configure the provider", "!missing-mito-ai-test-command"],
      ["[#20148] An empty key command cannot configure the provider", "!printf '  '"],
    ] as const) {
      await runScenario(title, async (env) => {
        const result = await runMito(bin, ["auth", "print-api-key", "--provider", "registry-probe"], env, 8_000);
        assert(result.code !== 0 && result.stdout.trim() === "" && mock.requests.length === 0 &&
          result.stderr.includes("No API key found for provider 'registry-probe'"), JSON.stringify(result));
        return "the credential command rejected the provider and printed no key";
      }, vendorProbe("registry-probe", { apiKey, api: "openai-completions", models: [{ id: "overlay-model" }] }));
    }

    await runScenario("[#12112] Azure GPT-6 Sol retains the long-context pricing tier", async (env) => {
      for (const [index, input, inputRate, outputRate, cacheRate] of [
        [0, 271_000, 2, 10, 0.2], [1, 273_000, 4, 15, 0.4],
      ]) {
        const { res, msg } = await streamProbe(env, "azure", "gpt-6-sol", [
          { text: "Azure priced", usage: { input, output: 100, cacheRead: 50 } },
        ], ["--thinking", "off"]);
        const request = mock.requests[index];
        const cost = charge(msg);
        const charges = { input: input * inputRate, output: 100 * outputRate, cacheRead: 50 * cacheRate };
        assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Azure priced" &&
          mock.requests.length === index + 1 && request.protocol === "responses" && request.body.model === "gpt-6-sol" &&
          request.headers["api-key"] === vendorKey, res.stderr || JSON.stringify(request));
        assert(Object.entries({ ...charges, total: charges.input + charges.output + charges.cacheRead }).every(
          ([key, amount]) => Math.abs(Number(cost[key]) - amount / 1e6) < 1e-10), JSON.stringify({ input, cost }));
      }
      return "the Azure model applied both the base rates and the inherited long-context rates";
    }, vendorProbe("azure", { baseUrl: mock.origin + "/openai/v1" }));

    for (const [title, error] of [
      ["[#13397] The agent retries a gateway stream reporting a closed connection",
        { rawSse: [sseFrame({ type: "error", error: { type: "api_error", message: "Connection closed." } })] }],
      ["[#13398] The agent retries an OpenAI Responses stream that ends before its terminal event",
        { rawSse: [sseFrame({ type: "response.created", response: { id: "resp_interrupted", status: "in_progress" } })] }],
    ] as const) {
      await runScenario(title, async (env) => {
        const rawSse = [...error.rawSse];
        const { res, msg } = await streamProbe(env, "openai", "gpt-4o", [{ rawSse }, { text: "Recovered" }]);
        assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Recovered" &&
          mock.requests.length === 2 && mock.requests.every(request => request.protocol === "responses") &&
          mock.requests[0].rawBody === mock.requests[1].rawBody, res.stderr || JSON.stringify({ msg, requests: mock.requests }));
        return "the retry replayed the request and returned the complete second response";
      }, { ...agentRetryOptions(true), ...vendorProbe("openai") });
    }

    await runScenario("[#13410] The agent stops retrying as soon as an attempt succeeds", async (env) => {
      const { res, events, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
        { httpStatus: 503, httpBody: '{"error":{"message":"Service unavailable"}}' },
        { text: "Available again" },
        { httpStatus: 503, httpBody: '{"error":{"message":"Unexpected further attempt"}}' },
      ]);
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Available again" &&
        mock.requests.length === 2 && mock.requests[0].rawBody === mock.requests[1].rawBody &&
        assistantMessages(events).filter(message => message.stopReason === "stop").length === 1,
        res.stderr || JSON.stringify({ msg, requests: mock.requests }));
      return "the successful retry was the last request despite remaining retry budget";
    }, agentRetryOptions(true));

    for (const [title, body, overflow] of [
      ["[#13242] Ollama's explicit prompt-too-long error triggers compaction",
        "prompt too long; exceeded max context length by 100918 tokens", true],
      ["[#13251] An Ollama runner crash does not trigger context compaction", "model runner crashed unexpectedly", false],
    ] as const) {
      await runScenario(title, async (env) => {
        const prompt = "Continue the conversation.";
        const timestamp = Date.now();
        const history = Array.from({ length: 6 }, (_, index) => [
          { role: "user", content: [{ type: "text", text: "Prior question " + index }], timestamp },
          { role: "assistant", content: [{ type: "text", text: "Prior answer " + index }], timestamp,
            api: "openai-completions", model: "gpt-oss:20b", provider: "ollama", stopReason: "stop" },
        ]).flat();
        const session = writeProbeSession(env, "ollama-conversation", history);
        mock.setTurns([
          { httpStatus: overflow ? 400 : 500, httpBody: JSON.stringify({ error: { message: body } }) },
          { text: "Summary of earlier turns" }, { text: "Compacted reply" },
        ]);
        const res = await runMito(bin, modelArgs("ollama", "gpt-oss:20b",
          ["--mode", "json", "--tools", "none", ...session, prompt]).filter(arg => arg !== "--no-session"), env, 8_000);
        const events = parseJsonLines(res.stdout);
        const msg = lastAssistant(events);
        assert(mock.requests.every(request => request.protocol === "completions" && request.body.model === "gpt-oss:20b"),
          JSON.stringify(mock.requests));
        if (overflow) {
          assert(res.code === 0 && mock.requests.length === 3 && msg.stopReason === "stop" &&
            messageText(msg) === "Compacted reply" && mock.requests[1].rawBody.includes("Prior question 0") &&
            mock.requests[2].rawBody.includes("Summary of earlier turns"), res.stderr || JSON.stringify({ msg, requests: mock.requests }));
        } else {
          assert(res.code !== 0 && mock.requests.length === 1 && msg.stopReason === "error" &&
            String(msg.errorMessage).includes(body), res.stderr || JSON.stringify(msg));
        }
        return "the recovered history or terminal error matched the provider's failure class";
      }, { ...vendorProbe("ollama", { api: "openai-completions",
        models: [{ id: "gpt-oss:20b", contextWindow: 128_000, maxTokens: 16_000 }] }),
        settingsRaw: JSON.stringify({ cacheWarming: "off", compaction: { enabled: true, keepRecentTokens: 24 },
          retry: { enabled: false, provider: { maxRetries: 0 } },
        }),
      });
    }

    await runScenario("[#13080] Groq uses ordinary reasoning effort for a model without a level map", async (env) => {
      const request = await completeProbe(env, "groq", "openai/gpt-oss-20b", ["--thinking", "medium"]);
      assert(request.protocol === "completions" && request.body.model === "openai/gpt-oss-20b" &&
        request.body.reasoning_effort === "medium", request.rawBody);
      return "the unmodified Groq model sent medium reasoning effort";
    }, vendorProbe("groq"));

    for (const [title, tools, expected] of [
      ["[#13081] Z.AI enables tool streaming when tools are declared", "read", true],
      ["[#13088] Z.AI omits tool streaming when no tools are declared", "none", undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ text: "Z.AI probe" }]);
        const result = await runMito(bin, modelArgs("zai", "glm-5.4",
          ["--mode", "json", "--tools", tools, "Check tool streaming"]), env, 8_000);
        const msg = lastAssistant(parseJsonLines(result.stdout));
        const request = mock.requests[0];
        const declarations = request?.body.tools as Array<{ function: { name: string } }> | undefined;
        assert(result.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Z.AI probe" &&
          mock.requests.length === 1 && request.protocol === "completions" && request.body.tool_stream === expected &&
          (tools === "read" ? declarations?.length === 1 && declarations[0].function.name === "read" : declarations === undefined),
          result.stderr || request?.rawBody);
        return "the tool-stream flag followed the actual tool declarations";
      }, vendorProbe("zai"));
    }

    const completionsToolFrame = (tool: object, finishReason: string | null = null) =>
      sseFrame({ id: "chatcmpl-tool", choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: finishReason }] });
    const completionToolArgs = modelArgs("openai", "gpt-4o-mini", ["--mode", "json", "--tools", "read", "Read a.txt"]);

    for (const [title, callId, frames] of [
      ["[#13093] A function tool delta ignores an empty custom object", "call_read", [
        completionsToolFrame({ index: 0, id: "call_read", type: "function",
          function: { name: "read", arguments: '{"path":"a.txt"}' }, custom: {} }, "tool_calls"),
      ]],
      ["[#13094] Tool arguments stay together when a provider mutates the ID at the same index", "functions.read:0", [
        completionsToolFrame({ index: 0, id: "functions.read:0", type: "function",
          function: { name: "read", arguments: "" } }),
        completionsToolFrame({ index: 0, id: "chatcmpl-tool-a", type: "function",
          function: { name: null, arguments: '{"path":"a' } }),
        completionsToolFrame({ index: 0, id: "chatcmpl-tool-b", type: "function",
          function: { name: null, arguments: '.txt"}' } }, "tool_calls"),
      ]],
    ] as const) {
      await runScenario(title, async (env) => {
        mock.setTurns([{ rawSse: [...frames, "data: [DONE]\n\n"] }, { text: "Finished reading" }]);
        const result = await runMito(bin, completionToolArgs, env, 8_000);
        const events = parseJsonLines(result.stdout);
        const [toolTurn, final] = assistantMessages(events);
        const expectedCall = { type: "toolCall", id: callId, name: "read", arguments: { path: "a.txt" } };
        const execution = toolExecutions(events).ends.get(callId);
        const updates = providerEvents(events).filter(event => String(event.type).startsWith("toolcall_"));
        assert(result.code === 0 && mock.requests.length === 2 && toolTurn.stopReason === "toolUse" &&
          Bun.deepEquals(toolTurn.content, [expectedCall]) && Bun.deepEquals(toolCallEndEvents(events)[0]?.toolCall, expectedCall) &&
          updates[0]?.type === "toolcall_start" && updates.every(event => event.contentIndex === 0) &&
          updates.filter(event => event.type === "toolcall_delta").map(event => event.delta).join("") === '{"path":"a.txt"}' &&
          execution && !execution.isError && execution.text.includes("ALPHA_FILE_CONTENT") &&
          final.stopReason === "stop" && messageText(final) === "Finished reading", result.stderr || JSON.stringify({ toolTurn, updates }));
        const history = mock.requests[1].body.messages as Array<Record<string, unknown>>;
        assert(history.some(message => message.role === "tool" && message.tool_call_id === callId &&
          String(message.content).includes("ALPHA_FILE_CONTENT")), mock.requests[1].rawBody);
        return "one stable tool call executed and replayed the real file contents";
      }, vendorProbe("openai", { api: "openai-completions" }));
    }

    // Batch 12. Check provider wire contracts through the CLI and persisted sessions.
    const batch12Completions = vendorProbe("openai", { api: "openai-completions" });
    const batch12Responses = vendorProbe("openai", { api: "openai-responses" });
    const batch12Router = vendorProbe("openrouter", { api: "openai-completions" });
    const chatFrame = (delta: object, finishReason: string | null = null) =>
      sseFrame({ id: "chatcmpl-1", choices: [{ index: 0, delta, finish_reason: finishReason }] });
    const requestMessages = (req: CapturedRequest) => req.body.messages as Array<Record<string, unknown>>;

    // openai-completions-non-null-assistant-content.test.ts
    for (const [title, compat, assistantContents, roles] of [
      ["[#13000] Completions replays null content for a tool-call-only assistant by default", {},
        [null], ["user", "assistant", "tool", "user"]],
      ["[#13001] Completions can replay empty assistant content without adding a message",
        { requiresNonNullAssistantContent: true }, [""], ["user", "assistant", "tool", "user"]],
      ["[#13002] Completions inserts an assistant acknowledgment when tool replay requires it",
        { requiresAssistantAfterToolResult: true }, ["", "I have processed the tool results."],
        ["user", "assistant", "tool", "assistant", "user"]],
    ] as const) {
      await runScenario(title, async (env) => {
        const timestamp = Date.now();
        const req = await completeProbe(env, "openai", "gpt-4o-mini", writeProbeSession(env, "content-replay", [
          { role: "user", content: "Read the file", timestamp },
          { role: "assistant", api: "openai-completions", provider: "openai", model: "gpt-4o-mini",
            content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } }],
            stopReason: "toolUse", timestamp },
          { role: "toolResult", toolCallId: "call_1", toolName: "read",
            content: [{ type: "text", text: "ok" }], isError: false, timestamp },
        ]));
        const history = requestMessages(req).filter(msg => msg.role !== "system" && msg.role !== "developer");
        const assistants = history.filter(msg => msg.role === "assistant");
        assert(req.protocol === "completions" && Bun.deepEquals(history.map(msg => msg.role), [...roles]) &&
          Bun.deepEquals(assistants.map(msg => msg.content), [...assistantContents]) &&
          (assistants[0].tool_calls as Array<{ id: string }>)[0]?.id === "call_1" &&
          history[2].tool_call_id === "call_1" && history[2].content === "ok", req.rawBody);
        return "the persisted tool exchange was replayed in order with the expected assistant content";
      }, vendorProbe("openai", { api: "openai-completions", modelOverrides: { "gpt-4o-mini": { compat } } }));
    }

    // provider-error-body-regression.test.ts
    for (const [title, provider, model, api, protocol, body, contentType, diagnostic] of [
      ["[#13291] Completions includes the HTTP status and plain-text gateway denial", "openai", "gpt-4o-mini",
        "openai-completions", "completions", "blocked by gateway WAF", "text/plain", "403"],
      ["[#13292] OpenRouter includes nested provider error details exactly once", "openrouter", "auto",
        "openai-completions", "completions", JSON.stringify({ error: { message: "Provider returned error", code: 403,
          metadata: { raw: "upstream WAF blocked policy XYZ" } } }), "application/json", "Provider returned error"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, provider, model, [
          { httpStatus: 403, httpBody: body, contentType },
        ]);
        const detail = provider === "openrouter" ? "upstream WAF blocked policy XYZ" : body;
        const error = String(msg.errorMessage);
        assert(res.code !== 0 && msg.stopReason === "error" && mock.requests.length === 1 &&
          mock.requests[0].protocol === protocol && error.includes(diagnostic) &&
          error.split(detail).length === 2, JSON.stringify(msg));
        return "the assistant error included the HTTP diagnostic and the gateway detail";
      }, vendorProbe(provider, { api }));
    }

    // openai-responses-terminal-event.test.ts
    await runScenario("[#13186] Responses reports an error when a text stream closes before the terminal event", async (env) => {
      const { res, msg, events } = await streamProbe(env, "openai", "gpt-4o", [{ rawSse: [
        sseFrame({ type: "response.created", response: { id: "resp_cut", status: "in_progress" } }),
        sseFrame({ type: "response.output_text.delta", item_id: "msg_cut", output_index: 0,
          content_index: 0, delta: "Partial answer" }),
      ] }]);
      assert(res.code !== 0 && msg.responseId === "resp_cut" && msg.stopReason === "error" &&
        textDeltas(events) === "Partial answer" && mock.requests.length === 1 &&
        String(msg.errorMessage).includes("ended before a terminal response event"), JSON.stringify(msg));
      return "the client emitted the partial text but reported the missing terminal event as an error";
    }, batch12Responses);

    // openai-completions-reasoning-opaque.test.ts and openai-completions-reasoning-details.test.ts
    const firstRead = { tool_calls: [{ index: 0, id: "call_1", type: "function",
      function: { name: "read", arguments: '{"path":"a.txt"}' } }] };
    const secondRead = { tool_calls: [{ index: 1, id: "call_2", type: "function",
      function: { name: "read", arguments: '{"path":"b.txt"}' } }] };
    const opaqueSignature = (value: string) => ({ field: "reasoning_text", reasoning_opaque: value });
    const encryptedDetail = { type: "reasoning.encrypted", id: "call_1", data: "encrypted-signature" };
    const signedDetail = { type: "reasoning.text", id: "signed-1", index: 0, text: "Read the file.", signature: "sig-1" };
    const summaryDetail = { type: "reasoning.summary", id: "summary-1", index: 1, summary: "Inspect the file." };
    for (const [title, deltas, firstThinking, signature, replayFields, blockTypes] of [
      ["[#13037] Completions preserves reasoning details in the thinking signature",
        [{ reasoning_details: [encryptedDetail] }, firstRead], "", [encryptedDetail],
        { reasoning_details: [encryptedDetail] }, ["thinking", "toolCall"]],
      ["[#13039] Completions replays signed text, an encrypted detail, and a summary in order",
        [{ reasoning: signedDetail.text, reasoning_details: [signedDetail] },
          { reasoning_details: [encryptedDetail, summaryDetail] }, firstRead],
        signedDetail.text, [signedDetail, encryptedDetail, summaryDetail],
        { reasoning_details: [signedDetail, encryptedDetail, summaryDetail] }, ["thinking", "toolCall"]],
      ["[#13046] Completions replays reasoning text with a separately streamed opaque signature",
        [{ reasoning_text: "Read the file" }, { reasoning_text: " first." }, { reasoning_opaque: "opaque-1" }, firstRead],
        "Read the file first.", opaqueSignature("opaque-1"),
        { reasoning_text: "Read the file first.", reasoning_opaque: "opaque-1" }, ["thinking", "toolCall"]],
      ["[#13047] Completions replays concatenated reasoning with the latest opaque signature",
        [{ reasoning_text: "Read the first file." }, { reasoning_opaque: "opaque-first" }, firstRead,
          { reasoning_text: " Then the second." }, { reasoning_opaque: "opaque-second" }, secondRead],
        "Read the first file. Then the second.", opaqueSignature("opaque-second"),
        { reasoning_text: "Read the first file. Then the second.", reasoning_opaque: "opaque-second" }, ["thinking", "toolCall", "toolCall"]],
      ["[#13048] Completions replays opaque reasoning that arrived without reasoning text",
        [{ content: "Checking.", reasoning_opaque: "opaque-only" }, firstRead], "", undefined,
        { reasoning_opaque: "opaque-only" }, ["thinking", "text", "toolCall"]],
      ["[#13049] Completions reads reasoning text and its opaque signature from one delta",
        [{ reasoning_text: "Plan.", reasoning_opaque: "opaque-1" }, firstRead], "Plan.", opaqueSignature("opaque-1"),
        { reasoning_text: "Plan.", reasoning_opaque: "opaque-1" }, ["thinking", "toolCall"]],
      ["[#13050] Completions gives reasoning details precedence over opaque reasoning",
        [{ reasoning_text: "Plan.", reasoning_details: [encryptedDetail] }, { reasoning_opaque: "opaque-1" }, firstRead],
        "Plan.", [encryptedDetail], { reasoning_details: [encryptedDetail] }, ["thinking", "toolCall"]],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, events, msg } = await streamProbe(env, "openrouter", "auto", [
          { rawSse: [...deltas.map(delta => chatFrame(delta)), chatFrame({}, "tool_calls")] },
          { text: "ok" },
        ], ["--tools", "read"]);
        const initial = assistantMessages(events)[0];
        const content = initial.content as Array<Record<string, unknown>>;
        const thought = content.find(block => block.type === "thinking");
        assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "ok" &&
          mock.requests.length === 2 && initial.stopReason === "toolUse", res.stderr || JSON.stringify(initial));
        const replay = requestMessages(mock.requests[1]).find(message => message.role === "assistant");
        const keys = ["reasoning_details", "reasoning_text", "reasoning_opaque"] as const;
        const actualFields = Object.fromEntries(keys.filter(key => replay && key in replay).map(key => [key, replay![key]]));
        assert(Bun.deepEquals(content.map(block => block.type), [...blockTypes]) &&
          thought?.thinking === firstThinking &&
          (signature === undefined ? replay?.content === "Checking." :
            Bun.deepEquals(JSON.parse(String(thought.thinkingSignature)), signature)) &&
          Bun.deepEquals(actualFields, replayFields), JSON.stringify({ content, actualFields, replay }));
        for (const [index, id] of ["call_1", "call_2"].slice(0, blockTypes.filter(type => type === "toolCall").length).entries()) {
          const execution = toolExecutions(events).ends.get(id);
          assert(execution && !execution.isError && execution.text.includes(index ? "BETA_FILE_CONTENT" : "ALPHA_FILE_CONTENT"),
            JSON.stringify(execution));
        }
        return "streamed reasoning and the executed tool calls survived assistant replay";
      }, batch12Router);
    }

    await runScenario("[#13051] A failed Completions stream retains its partial opaque reasoning", async (env) => {
      const { res, msg, events } = await streamProbe(env, "openrouter", "auto", [{ rawSse: [
        chatFrame({ reasoning_text: "Plan." }), chatFrame({ reasoning_opaque: "opaque-1" }),
      ] }]);
      const blocks = msg.content as Array<Record<string, unknown>>;
      assert(res.code !== 0 && mock.requests.length === 1 && msg.stopReason === "error" &&
        String(msg.errorMessage).includes("Stream ended without finish_reason") && thinkingDeltas(events) === "Plan." &&
        blocks[0]?.type === "thinking" && blocks[0].thinking === "Plan." &&
        Bun.deepEquals(JSON.parse(String(blocks[0].thinkingSignature)), opaqueSignature("opaque-1")), JSON.stringify(msg));
      return "the failed assistant turn retained the received reasoning text and signature";
    }, batch12Router);

    await runScenario("[#13052] Completions drops opaque reasoning when replaying to another model", async (env) => {
      const session = writeProbeSession(env, "opaque-model-switch");
      const { res, msg } = await streamProbe(env, "openrouter", "auto", [{ rawSse: [
        chatFrame({ reasoning_text: "Plan." }), chatFrame({ reasoning_opaque: "opaque-1" }),
        chatFrame({ content: "Done." }, "stop"),
      ] }], session);
      assert(res.code === 0 && messageText(msg) === "Done." && mock.requests.length === 1, JSON.stringify(msg));
      const req = await completeProbe(env, "openrouter", "openai/gpt-4o", session);
      const replay = requestMessages(req).find(message => message.role === "assistant");
      assert(replay?.content === "Done." && !("reasoning_text" in replay) && !("reasoning_opaque" in replay), req.rawBody);
      return "the second provider request replayed the answer and omitted the former model's opaque state";
    }, batch12Router);

    // openai-completions-thinking-as-text.test.ts
    for (const [title, answer] of [
      ["[#13062] Completions replays same-model thinking and text as assistant text parts", "Answer"],
      ["[#13063] Completions replays same-model thinking-only history as assistant text parts", undefined],
      ["[#13064] Completions sends a full thinking-as-text replay to the provider endpoint", "The answer is 42."],
    ] as const) {
      await runScenario(title, async (env) => {
        const timestamp = Date.now();
        const thinking = "I should verify the answer.";
        const req = await completeProbe(env, "batch-compat", "probe", writeProbeSession(env, "thinking-as-text", [
          { role: "user", content: "Verify", timestamp },
          { role: "assistant", api: "openai-completions", provider: "batch-compat", model: "probe", stopReason: "stop",
            timestamp, content: [{ type: "thinking", thinking }, ...(answer ? [{ type: "text", text: answer }] : [])] },
        ]));
        const replay = requestMessages(req).find(message => message.role === "assistant");
        const expected = [thinking, ...(answer ? [answer] : [])].map(text => ({ type: "text", text }));
        assert(req.protocol === "completions" && Bun.deepEquals(replay?.content, expected) &&
          replay?.reasoning_content === undefined, req.rawBody);
        return "the provider received text parts for every prior assistant block";
      }, vendorProbe("batch-compat", { api: "openai-completions",
        models: [{ id: "probe", reasoning: true, compat: { requiresThinkingAsText: true } }] }));
    }

    // openai-completions-thinking-token-budget.test.ts
    for (const [title, levels, compat, field, expected] of [
      ["[#13067] Local Completions omits the configured reasoning budget when thinking is off",
        ["off"], budgetCompat, "thinking_token_budget", undefined],
      ["[#13068] Local Completions uses the high budget for xhigh and max",
        ["xhigh", "max"], budgetCompat, "thinking_token_budget", 15360],
      ["[#13071] An explicit budget field wins over the Completions boolean alias",
        ["medium"], { ...budgetCompat, thinkingTokenBudgetField: "thinking_budget" }, "thinking_budget", 8192],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const level of levels) {
          const req = await completeProbe(env, "batch-compat", "probe", ["--thinking", level]);
          const actual = Object.fromEntries(["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"]
            .filter(key => key in req.body).map(key => [key, req.body[key]]));
          assert(req.protocol === "completions" && Bun.deepEquals(actual, expected === undefined ? {} : { [field]: expected }),
            req.rawBody);
        }
        return "the configured thinking-token budget field matched the active level";
      }, vendorProbe("batch-compat", { api: "openai-completions",
        models: [{ id: "probe", maxTokens: 16384, reasoning: true, compat,
          thinkingLevelMap: { off: "none", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } }] }));
    }

    // openai-completions-tool-choice.test.ts
    await runScenario("[#13116] OpenRouter writes a reasoning object for Completions effort", async (env) => {
      const req = await completeProbe(env, "openrouter", "deepseek/deepseek-r1-0528", ["--thinking", "high"]);
      assert(req.protocol === "completions" && Bun.deepEquals(req.body.reasoning, { effort: "high" }) &&
        req.body.reasoning_effort === undefined, req.rawBody);
      return "the OpenRouter request used its own reasoning object";
    }, batch12Router);

    for (const [title, model, levels, config, expected] of [
      ["[#13117] Completions fills a configured boolean in chat-template kwargs", "deepseek-ai/DeepSeek-V3.1",
        ["high", "off"], { thinking: { $var: "thinking.enabled" } }, [{ thinking: true }, { thinking: false }]],
      ["[#13119] Completions combines a mapped effort with static chat-template kwargs", "unsloth/gpt-oss-120b-GGUF",
        ["xhigh"], { preserve_thinking: true, reasoning_effort: { $var: "thinking.effort", omitWhenOff: true } },
        [{ preserve_thinking: true, reasoning_effort: "max" }]],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const [index, level] of levels.entries()) {
          const req = await completeProbe(env, "batch-compat", model, ["--thinking", level]);
          assert(req.protocol === "completions" && Bun.deepEquals(req.body.chat_template_kwargs, expected[index]) &&
            req.body.reasoning_effort === undefined && req.body.thinking === undefined, req.rawBody);
        }
        return "only the configured template kwargs carried the thinking controls";
      }, vendorProbe("batch-compat", { api: "openai-completions", models: [{ id: model, reasoning: true,
        thinkingLevelMap: { xhigh: "max" }, compat: { thinkingFormat: "chat-template",
          supportsReasoningEffort: false, chatTemplateKwargs: config },
      }] }));
    }

    // google-shared-signed-empty-blocks.test.ts
    const geminiSignature = "AAAAAAAAAAAAAAAAAAAAAA==";
    const emptyThought = { type: "thinking", thinking: "", thinkingSignature: geminiSignature };
    const emptyText = { type: "text", text: "", textSignature: geminiSignature };
    const googleReplay = vendorProbe("google", { baseUrl: mock.origin + "/v1beta" });
    for (const [title, source, blocks, signature, thought] of [
      ["[#12624] Gemini replays a signed empty thinking block",
        "gemini-3-pro-preview", [emptyThought], geminiSignature, true],
      ["[#12625] Gemini replays a signed empty text block",
        "gemini-3-pro-preview", [emptyText], geminiSignature, false],
      ["[#12626] Gemini drops unsigned empty blocks while keeping the tool call",
        "gemini-3-pro-preview", [{ type: "thinking", thinking: "" }, { type: "text", text: "   " }], undefined, false],
      ["[#12627] Gemini drops empty signed blocks from another model",
        "other-model", [emptyThought, emptyText], undefined, false],
    ] as const) {
      await runScenario(title, async (env) => {
        const timestamp = Date.now();
        const req = await completeProbe(env, "google", "gemini-3-pro-preview", writeProbeSession(env, "signed-empty", [
          { role: "user", content: "Hi", timestamp },
          { role: "assistant", api: "google-generative-ai", provider: "google", model: source, stopReason: "toolUse",
            timestamp, content: [...blocks, { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }] },
        ]));
        const history = req.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        const model = history.find(message => message.role === "model");
        const signed = model?.parts.filter(part => part.thoughtSignature === geminiSignature) ?? [];
        assert(req.protocol === "google" && model?.parts.filter(part => part.functionCall).length === 1 &&
          model.parts.length === (signature ? 2 : 1) && signed.length === (signature ? 1 : 0) &&
          (!signature || (signed[0].thought === true) === thought), req.rawBody);
        return "Gemini replayed the call and kept only usable signed empty parts";
      }, googleReplay);
    }

    // qwen-token-plan-models.test.ts
    const individualQwen = ["deepseek-v4-flash-0731", "deepseek-v4-pro", "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "glm-5.2", "glm-5.3", "qwen3.6-flash", "qwen3.7-max",
      "qwen3.7-plus", "qwen3.8-flash", "qwen3.8-max", "qwen4-max"];
    const modelRows = async (env: IsolatedEnv, provider: string) => {
      const res = await runMito(bin, [...BASE_FLAGS, "--list-models", provider], env, 8_000);
      assert(res.code === 0, res.stderr || res.stdout);
      return res.stdout.split("\n").map(line => line.split("\t")).filter(([name]) => name === provider);
    };
    for (const [title, provider] of [
      ["[#13339] Qwen Individual exposes exactly the documented global text models", "qwen-token-plan-individual"],
      ["[#13340] Qwen Individual exposes exactly the documented China text models", "qwen-token-plan-individual-cn"],
    ] as const) {
      await runScenario(title, async (env) => {
        const rows = await modelRows(env, provider);
        const ids = rows.map(([, id]) => id).sort();
        assert(Bun.deepEquals(ids, [...individualQwen].sort()) && mock.requests.length === 0, JSON.stringify(rows));
        return "the configured CLI exposed the exact Individual catalog";
      }, vendorProbe(provider));
    }

    await runScenario("[#13341] Qwen gives each plan key precedence and keeps sibling keys out", async (env) => {
      const providers = [
        ["qwen-token-plan", "QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
        ["qwen-token-plan-cn", "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
        ["qwen-token-plan-individual", "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
        ["qwen-token-plan-individual-cn", "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
      ] as const;
      for (const [provider, plan, shared] of providers) {
        for (const [vars, expected] of [
          [{ [plan]: "plan-key", [shared]: "shared-key" }, "plan-key"],
          [{ [shared]: "shared-key" }, "shared-key"],
        ] as const) {
          const res = await runMito(bin, ["auth", "print-api-key", "--provider", provider], env, 8_000, vars);
          assert(res.code === 0 && res.stdout.trim() === expected, res.stderr || provider);
        }
      }
      for (const [provider, sibling] of [
        ["qwen-token-plan", "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY"],
        ["qwen-token-plan-individual-cn", "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY"],
      ]) {
        const res = await runMito(bin, ["auth", "print-api-key", "--provider", provider], env, 8_000,
          { [sibling]: "sibling-key" });
        assert(res.code !== 0 && res.stdout.trim() === "" && mock.requests.length === 0, JSON.stringify(res));
      }
      return "the native credential resolver selected only the matching per-plan or shared keys";
    }, { modelsRaw: '{"providers":{}}' });

    for (const [title, key, provider, model] of [
      ["[#12530] Fireworks accepts its provider environment key", "FIREWORKS_API_KEY", "fireworks",
        "accounts/fireworks/models/kimi-k3"],
      ["[#13757] Together accepts its provider environment key", "TOGETHER_API_KEY", "together", "moonshotai/Kimi-K3"],
    ] as const) {
      await runScenario(title, async (env) => {
        const req = await completeProbe(env, provider, model, [], { [key]: "provider-environment-key" });
        assert(req.protocol === "completions" && req.headers.authorization === "Bearer provider-environment-key", req.rawBody);
        return "the provider's environment key authenticated the live request";
      }, { modelsRaw: JSON.stringify({ providers: { [provider]: { baseUrl: mock.origin + "/v1" } } }) });
    }

    await runScenario("[#13755] Together Kimi K3 uses Chat Completions and the published catalog rates", async (env) => {
      const model = "moonshotai/Kimi-K3";
      const { res, msg } = await streamProbe(env, "together", model, [{ text: "Kimi reply",
        usage: { input: 100, cacheRead: 10, output: 20 } }], ["--thinking", "high"]);
      const rows = await modelRows(env, "together");
      const [req] = mock.requests;
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Kimi reply" &&
        mock.requests.length === 1 && req.protocol === "completions" && req.body.model === model &&
        rows.some(row => Bun.deepEquals(row.slice(1), [model, "1048576", "1048576", "yes", "yes"])) &&
        messageUsage(msg).cacheRead === 10 && Math.abs(Number(charge(msg).total) - 0.000603) < 1e-10,
        JSON.stringify({ msg, rows, req }));
      return "the built-in Kimi K3 entry exposed its chat and vision capabilities on the Together route";
    }, vendorProbe("together"));

    // provider-retry.test.ts
    for (const [title, turn, maxDelay, retries, minimumDelay, expectedError] of [
      ["[#13297] Completions retries a rate limit after the advertised millisecond delay",
        { retryAfterMs: "1000" }, 5000, 1, 1000, undefined],
      ["[#13298] Completions respects the provider's explicit no-retry header",
        { httpHeaders: { "x-should-retry": "false" } }, 5000, 2, 0, "rate limited"],
      ["[#13300] Completions rejects a provider delay beyond the configured ceiling",
        { retryAfter: "277403" }, 1000, 1, 0, "Server requested 277403s retry delay (max: 1s)"],
      ["[#13301] Completions accepts a provider Retry-After when the ceiling is disabled",
        { retryAfter: "2" }, 0, 1, 2000, undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
          { httpStatus: 429, httpBody: '{"error":{"message":"rate limited"}}', ...turn }, { text: "Recovered" },
        ]);
        assert(mock.requests.every(request => request.protocol === "completions"), JSON.stringify(mock.requests));
        if (expectedError) {
          assert(res.code !== 0 && msg.stopReason === "error" && mock.requests.length === 1 &&
            String(msg.errorMessage).includes(expectedError), res.stderr || JSON.stringify(msg));
        } else {
          const [first, second] = mock.requests;
          assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Recovered" &&
            mock.requests.length === 2 && first.rawBody === second.rawBody &&
            second.receivedAt - first.receivedAt >= minimumDelay - 30, JSON.stringify({ msg, first, second }));
        }
        return "the observed retry schedule and final result matched the provider policy";
      }, { ...batch12Completions, settingsRaw: retrySettings(retries, maxDelay) });
    }

    // model-registry.test.ts
    await runScenario("[#20120] Built-in models inherit provider cache-key policy unless individually overridden", async (env) => {
      for (const [model, expected] of [["gpt-4o", "registry-session"], ["gpt-4o-mini", undefined]] as const) {
        const req = await completeProbe(env, "openai", model, writeProbeSession(env, "registry-session"),
          { PI_CACHE_RETENTION: "short" });
        assert(req.protocol === "completions" && req.body.model === model && req.body.prompt_cache_key === expected, req.rawBody);
      }
      return "the sibling retained the provider cache-key policy while the overridden model suppressed it";
    }, vendorProbe("openai", { api: "openai-completions", compat: { promptCacheKeyMode: "enabled" },
      modelOverrides: { "gpt-4o-mini": { compat: { promptCacheKeyMode: "disabled" } } } }));

    await runScenario("[#20106] Custom models inherit or override cache keys independently of retention", async (env) => {
      for (const [model, expected] of [["inherit", "registry-session"], ["disable", undefined]] as const) {
        const req = await completeProbe(env, "batch-cache", model, writeProbeSession(env, "registry-session"),
          { PI_CACHE_RETENTION: "long" });
        assert(req.protocol === "completions" && req.body.model === model &&
          req.body.prompt_cache_key === expected && req.body.prompt_cache_retention === "24h", req.rawBody);
      }
      return "the custom model override changed the key while preserving long retention";
    }, vendorProbe("batch-cache", { api: "openai-completions",
      compat: { promptCacheKeyMode: "enabled", supportsLongCacheRetention: true },
      models: [{ id: "inherit" }, { id: "disable", compat: { promptCacheKeyMode: "disabled" } }],
    }));

    await runScenario("Built-in OpenRouter models share provider-level usage and strict-tool flags", async (env) => {
      for (const model of ["openai/gpt-4o", "moonshotai/kimi-k3"]) {
        const req = await completeProbe(env, "openrouter", model, ["--tools", "read"]);
        const tools = req.body.tools as Array<{ function: { name: string; strict?: boolean } }>;
        assert(req.protocol === "completions" && req.body.stream_options === undefined &&
          tools.length === 1 && tools[0].function.name === "read" && tools[0].function.strict === undefined, req.rawBody);
      }
      return "both built-in models honored the same provider compatibility flags on the wire";
    }, vendorProbe("openrouter", { api: "openai-completions",
      compat: { supportsUsageInStreaming: false, supportsStrictMode: false },
    }));

    // stream.test.ts
    for (const { provider, model, scenarios } of [
      {
        provider: "qwen-token-plan", model: "qwen3.7-max",
        scenarios: [
          ["[#13590] Qwen Team carries conversation history into a second text prompt", "text"],
          ["[#13591] Qwen Team assembles and executes a streamed tool call", "tool"],
          ["[#13592] Qwen Team delivers ordered text stream updates", "stream"],
          ["[#13593] Qwen Team separates thinking from the final answer", "thinking"],
          ["[#13594] Qwen Team continues a thinking turn after two tool results", "multi"],
        ],
      },
      {
        provider: "qwen-token-plan-individual", model: "qwen3.8-max",
        scenarios: [
          ["[#13595] Qwen Individual carries conversation history into a second text prompt", "text"],
          ["[#13596] Qwen Individual assembles and executes a streamed tool call", "tool"],
          ["[#13597] Qwen Individual delivers ordered text stream updates", "stream"],
          ["[#13598] Qwen Individual separates thinking from the final answer", "thinking"],
          ["[#13599] Qwen Individual continues a thinking turn after two tool results", "multi"],
        ],
      },
      {
        provider: "qwen-token-plan-cn", model: "qwen3.7-max",
        scenarios: [
          ["[#13600] Qwen China Team carries history into a second text prompt", "text"],
          ["[#13601] Qwen China Team assembles and executes a streamed tool call", "tool"],
          ["[#13602] Qwen China Team delivers ordered text stream updates", "stream"],
          ["[#13603] Qwen China Team separates thinking from the final answer", "thinking"],
          ["[#13604] Qwen China Team continues a thinking turn after two tool results", "multi"],
        ],
      },
      {
        provider: "qwen-token-plan-individual-cn", model: "qwen3.8-max",
        scenarios: [
          ["[#13605] Qwen China Individual carries history into a second text prompt", "text"],
          ["[#13606] Qwen China Individual assembles and executes a streamed tool call", "tool"],
          ["[#13607] Qwen China Individual delivers ordered text stream updates", "stream"],
          ["[#13608] Qwen China Individual separates thinking from the final answer", "thinking"],
          ["[#13609] Qwen China Individual continues a thinking turn after two tool results", "multi"],
        ],
      },
    ] as const) {
      for (const [title, operation] of scenarios) {
        await runScenario(title, async (env) => {
          if (operation === "text") {
            const session = writeProbeSession(env, "model-conversation");
            for (const [index, prompt, answer] of [
              [0, "Say hello", "Hello test successful"],
              [1, "Say goodbye", "Goodbye test successful"],
            ] as const) {
              mock.setTurns([{ text: answer, usage: { input: 23, output: 7 } }]);
              const result = await runMito(bin, modelArgs(provider, model,
                ["--mode", "json", "--tools", "none", ...session, prompt]).filter(arg => arg !== "--no-session"), env, 8_000);
              const msg = lastAssistant(parseJsonLines(result.stdout));
              const req = mock.requests[index];
              assert(result.code === 0 && msg.provider === provider && msg.model === model &&
                msg.stopReason === "stop" && messageText(msg) === answer && mock.requests.length === index + 1 &&
                messageUsage(msg).input === 23 && messageUsage(msg).output === 7, result.stderr || JSON.stringify(msg));
              assertVendorRequest(req, "completions", model, prompt);
              if (index === 1) {
                const history = requestMessages(req);
                assert(history.some(message => message.role === "user" && JSON.stringify(message.content).includes("Say hello")) &&
                  history.some(message => message.role === "assistant" && message.content === "Hello test successful"), req.rawBody);
              }
            }
            return "both turns completed and the second request replayed the first exchange";
          }

          const reading = operation === "tool" || operation === "multi";
          const thinking = operation === "thinking" || operation === "multi";
          const text = ["one, ", "two, ", "three"];
          const reasoning = ["Inspect ", "the input."];
          const calls = [
            { id: "a12345678", name: "read", arguments: { path: "a.txt" }, chunks: ['{"path":', '"a.txt"}'] },
            { id: "b12345678", name: "read", arguments: { path: "b.txt" }, chunks: ['{"path":', '"b.txt"}'] },
          ].slice(0, operation === "multi" ? 2 : 1);
          const turns = reading
            ? [{ toolCalls: calls, reasoning: thinking ? reasoning : undefined }, { text }]
            : [{ text, reasoning: thinking ? reasoning : undefined }];
          const { res, events, msg } = await streamProbe(env, provider, model, turns,
            ["--tools", reading ? "read" : "none", "--thinking", thinking ? "high" : "off"]);
          const updates = providerEvents(events);
          const messages = assistantMessages(events);
          assert(res.code === 0 && msg.provider === provider && msg.model === model && msg.stopReason === "stop" &&
            messageText(msg) === text.join("") && mock.requests.length === (reading ? 2 : 1),
            res.stderr || JSON.stringify({ msg, requests: mock.requests }));
          mock.requests.forEach(request => assertVendorRequest(request, "completions", model, "Provider probe"));
          if (operation === "stream") {
            const textUpdates = updates.filter(event => String(event.type).startsWith("text_"));
            assert(Bun.deepEquals(textUpdates.map(event => event.type),
              ["text_start", "text_delta", "text_delta", "text_delta", "text_end"]) &&
              Bun.deepEquals(textUpdates.filter(event => event.type === "text_delta").map(event => event.delta), text),
              JSON.stringify(textUpdates));
          }
          if (thinking) {
            const blocks = messages[0].content as Array<Record<string, unknown>>;
            const thinkingUpdates = updates.filter(event => String(event.type).startsWith("thinking_"));
            assert(Bun.deepEquals(thinkingUpdates.map(event => event.type),
              ["thinking_start", "thinking_delta", "thinking_delta", "thinking_end"]) &&
              thinkingDeltas(events) === reasoning.join("") &&
              blocks.some(block => block.type === "thinking" && block.thinking === reasoning.join("")), JSON.stringify(blocks));
          }
          if (reading) {
            const ends = toolCallEndEvents(events);
            const executions = toolExecutions(events).ends;
            const history = requestMessages(mock.requests[1]);
            assert(messages.length === 2 && messages[0].stopReason === "toolUse" &&
              ends.length === calls.length && executions.size === calls.length, JSON.stringify({ messages, ends }));
            for (const [index, call] of calls.entries()) {
              const actual = ends[index].toolCall;
              const marker = index ? "BETA_FILE_CONTENT" : "ALPHA_FILE_CONTENT";
              const execution = executions.get(call.id);
              const deltas = updates.filter(event => event.type === "toolcall_delta" && event.contentIndex === ends[index].contentIndex);
              const start = updates.find(event => event.type === "toolcall_start" && event.contentIndex === ends[index].contentIndex);
              assert(start?.id === call.id && start.toolName === "read" &&
                Bun.deepEquals(actual, { type: "toolCall", id: call.id, name: "read", arguments: call.arguments }) &&
                deltas.map(event => event.delta).join("") === call.chunks.join("") &&
                execution && !execution.isError && execution.text.includes(marker) &&
                history.some(message => message.role === "tool" && message.tool_call_id === call.id &&
                  String(message.content).includes(marker)), JSON.stringify({ actual, execution, history }));
            }
          }
          return "the native provider route delivered the expected events and final response";
        }, vendorProbe(provider));
      }
    }

    // openai-completions-prompt-cache.test.ts
    await runScenario("[#13014] Completions reads long prompt cache retention from the environment", async (env) => {
      const req = await completeProbe(env, "openai", "gpt-4o-mini", writeProbeSession(env, "session-123"),
        { PI_CACHE_RETENTION: "long" });
      assert(req.protocol === "completions" && req.body.prompt_cache_key === "session-123" &&
        req.body.prompt_cache_retention === "24h", req.rawBody);
      return "the environment selected the session cache key and 24-hour retention";
    }, batch12Completions);

    // azure-openai-completions.test.ts. Use the upstream DeepSeek model definition already configured above.
    for (const [title, check] of [
      ["[#12140] Azure sends its model ID unchanged without a deployment mapping",
        (req: CapturedRequest) => req.body.model === azureDeepSeek],
      ["[#12144] Azure sends its Completions model to the chat endpoint",
        (req: CapturedRequest) => req.path === "/openai/v1/chat/completions"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "azure", azureDeepSeek, [{ text: "Azure reply" }], ["--thinking", "off"]);
        const [req] = mock.requests;
        assert(res.code === 0 && msg.model === azureDeepSeek && msg.stopReason === "stop" &&
          messageText(msg) === "Azure reply" && mock.requests.length === 1 &&
          req.protocol === "completions" && check(req), res.stderr || JSON.stringify({ msg, req }));
        return "the Azure request and assistant model followed the selected Completions route";
      }, azureDeepSeekOptions);
    }

    await runScenario("[#12184] Bedrock sends ConverseStream to the configured runtime endpoint", async (env) => {
      const model = "global.openai.gpt-6-sol";
      const { res, msg } = await streamProbe(env, "amazon-bedrock", model, [bedrockStop], [], { AWS_REGION: "us-west-2" });
      const [req] = mock.requests;
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Wire checked" &&
        mock.requests.length === 1 && req.path === "/bedrock-runtime/model/" + model + "/converse-stream" &&
        req.headers.host === new URL(mock.origin).host && req.headers.authorization === "Bearer " + vendorKey,
        res.stderr || JSON.stringify({ msg, path: req?.path }));
      return "the explicit runtime endpoint took precedence over the standard regional endpoint";
    }, vendorProbe("amazon-bedrock", { baseUrl: mock.origin + "/bedrock-runtime" }));

    await runScenario("[#12583] Google Interactions reports an error when a text step closes before completion", async (env) => {
      mock.setTurns([{ rawSse: [
        interactionFrame("step.start", { index: 0, step: { type: "model_output" } }),
        interactionFrame("step.delta", { index: 0, delta: { type: "text", text: "Partial" } }),
      ] }]);
      const res = await runMito(bin, interactionsArgs("Read the interrupted response", ["--tools", "none"]), env, 8_000);
      const events = parseJsonLines(res.stdout);
      const msg = lastAssistant(events);
      assert(res.code !== 0 && mock.requests.length === 1 && mock.requests[0].protocol === "interactions" &&
        msg.stopReason === "error" && String(msg.errorMessage).includes("Google stream ended before interaction.completed") &&
        textDeltas(events) === "Partial", JSON.stringify(msg));
      return "the text delta appeared before the missing terminal event became an error";
    });

    await runScenario("[#12814] Mistral Large 4 disables strict sampling for a preferred read-tool schema", async (env) => {
      const req = await completeProbe(env, "mistral", "mistral-large-4", ["--tools", "read"]);
      const [tool] = req.body.tools as Array<{ function: { name: string; strict?: boolean; parameters: { required: string[] } } }>;
      assert(req.protocol === "completions" && req.body.model === "mistral-large-4" &&
        tool.function.name === "read" && tool.function.strict === false &&
        Bun.deepEquals(tool.function.parameters.required, ["path"]), req.rawBody);
      return "the request kept the schema requirement without enabling strict sampling";
    }, vendorProbe("mistral", { api: "mistral-conversations", models: [{ id: "mistral-large-4" }] }));

    await runScenario("[#13302] RPC abort interrupts the provider-requested retry delay", async (env) => {
      mock.setTurns([
        { httpStatus: 429, httpBody: '{"error":{"message":"rate limited"}}', retryAfter: "277403" },
        { text: "unexpected retry" },
      ]);
      const rpc = new RpcClient(bin, modelArgs("openai", "gpt-4o-mini", ["--mode", "rpc", "--tools", "none"]), env);
      try {
        rpc.send({ id: "retry", type: "prompt", message: "Check provider retry cancellation" });
        assert((await rpc.waitForResponse("retry")).success === true, "prompt was rejected");
        await waitUntil(() => mock.requests.length === 1, 2_000, "rate-limited request");
        await Bun.sleep(100);
        assert(mock.requests.length === 1, "a request began before the advertised retry interval");
        rpc.send({ id: "abort", type: "abort" });
        assert((await rpc.waitForResponse("abort")).success === true, "abort was rejected");
        const end = await rpc.waitFor(event => event.type === "message_end" &&
          (event.message as Record<string, unknown>)?.role === "assistant", "aborted assistant", 2_000);
        assert((end.message as Record<string, unknown>).stopReason === "aborted" && mock.requests.length === 1,
          JSON.stringify(end));
        return "the abort ended the turn and no retry reached the endpoint";
      } finally {
        await rpc.close();
      }
    }, { ...batch12Completions, settingsRaw: retrySettings(2, 0) });

    // Batch 13. Observe provider finish metadata, retry classification, and replay on the wire.
    const noRetry13 = JSON.stringify({ cacheWarming: "off", retry: {
      enabled: false, provider: { maxRetries: 0 },
    } });
    const retryOnce13 = JSON.stringify({ cacheWarming: "off", retry: {
      enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 0 },
    } });
    const stopFrame13 = (finish: string, native?: string) => sseFrame({
      id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: finish,
        ...(native === undefined ? {} : { native_finish_reason: native }) }],
    });
    const nativeError13 = "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL)";
    for (const [title, provider, frames, reason, raw, text, error, retry] of [
      ["[#13026] Completions reports its raw successful finish reason", "openai",
        [chatFrame({ content: "Done." }, "stop")], "stop", "stop", "Done.", undefined, false],
      ["[#13028] A Completions finish_reason error triggers an agent retry", "openai",
        [stopFrame13("error")], "error", "error", "", "Provider finish_reason: error", true],
      ["[#13029] OpenRouter preserves a native malformed reason on a successful text turn", "openrouter",
        [chatFrame({ content: "Done." }), stopFrame13("stop", "MALFORMED_RESPONSE")],
        "stop", "stop.MALFORMED_RESPONSE", "Done.", undefined, false],
      ["[#13030] OpenRouter retries a native malformed response after reasoning alone", "openrouter",
        [chatFrame({ reasoning_content: "Plan." }), stopFrame13("stop", "MALFORMED_RESPONSE")],
        "error", "stop.MALFORMED_RESPONSE", "", "OpenRouter returned an empty response (native_finish_reason: MALFORMED_RESPONSE)", true],
      ["[#13031] OpenRouter retries a whitespace-only stop with lowercase malformed reason", "openrouter",
        [chatFrame({ content: "  " }), stopFrame13("stop", "malformed_response")],
        "error", "stop.malformed_response", "  ", "OpenRouter returned an empty response (native_finish_reason: malformed_response)", true],
      ["[#13033] OpenRouter preserves the native function error and retries", "openrouter",
        [stopFrame13("error", "MALFORMED_FUNCTION_CALL")],
        "error", "error.MALFORMED_FUNCTION_CALL", "", nativeError13, true],
      ["[#13034] OpenRouter keeps the native reason across a repeated terminal chunk", "openrouter",
        [stopFrame13("error", "MALFORMED_FUNCTION_CALL"), stopFrame13("error")],
        "error", "error.MALFORMED_FUNCTION_CALL", "", nativeError13, false],
      ["[#13035] OpenRouter does not duplicate a native reason equal to the finish reason", "openrouter",
        [stopFrame13("stop", "stop")], "stop", "stop", "", undefined, false],
      ["[#13036] A non-OpenRouter Completions stream ignores native_finish_reason", "openai",
        [stopFrame13("stop", "MALFORMED_RESPONSE")], "stop", "stop", "", undefined, false],
    ] as const) {
      await runScenario(title, async (env) => {
        const model = provider === "openrouter" ? "auto" : "gpt-4o-mini";
        const { res, events, msg } = await streamProbe(env, provider, model,
          [{ rawSse: [...frames] }, { text: "Recovered" }]);
        const first = assistantMessages(events)[0];
        assert(first.stopReason === reason && first.rawStopReason === raw && messageText(first) === text &&
          first.errorMessage === error && mock.requests.length === (retry ? 2 : 1) &&
          mock.requests.every(req => req.protocol === "completions" && req.body.model === model),
          JSON.stringify({ first, msg, res, requests: mock.requests.length }));
        assert(retry
          ? res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Recovered"
          : (res.code === 0) === (reason === "stop"), res.stderr || JSON.stringify(msg));
        return "the provider finish reason and agent result matched the terminal frames";
      }, { ...(provider === "openrouter" ? batch12Router : batch12Completions),
        settingsRaw: retry ? retryOnce13 : noRetry13 });
    }

    // openai-completions-response-model.test.ts
    for (const [title, reported, served] of [
      ["[#13056] OpenRouter retains the requested model and reports its routed model", ["openai/gpt-4o"], "openai/gpt-4o"],
      ["[#13057] OpenRouter omits responseModel for the requested model", ["auto"], undefined],
      ["[#13058] OpenRouter ignores empty and missing model fields", ["", undefined], undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        const chunks = reported.map((model, index) => sseFrame({
          id: "gen-1", model, choices: [{ index: 0, delta: { content: index ? " again" : "Hello" }, finish_reason: null }],
        }));
        const { res, msg } = await streamProbe(env, "openrouter", "auto", [{ rawSse: [...chunks, stopFrame13("stop")] }]);
        assert(res.code === 0 && msg.provider === "openrouter" && msg.model === "auto" && msg.responseModel === served &&
          msg.stopReason === "stop" && messageText(msg) === (chunks.length === 1 ? "Hello" : "Hello again") &&
          mock.requests.length === 1 && mock.requests[0].body.model === "auto", JSON.stringify(msg));
        return "the assistant reported routed identity independently of the request model";
      }, batch12Router);
    }

    await runScenario("[#13032] OpenRouter records the provider stop reason on a tool call", async (env) => {
      const { res, events, msg } = await streamProbe(env, "openrouter", "auto", [
        { rawSse: [chatFrame(firstRead), stopFrame13("tool_calls", "STOP")] }, { text: "Read complete" },
      ], ["--tools", "read"]);
      const initial = assistantMessages(events)[0];
      const execution = toolExecutions(events).ends.get("call_1");
      assert(res.code === 0 && initial.stopReason === "toolUse" && initial.rawStopReason === "tool_calls.STOP" &&
        execution?.isError === false && execution.text.includes("ALPHA_FILE_CONTENT") &&
        messageText(msg) === "Read complete" && mock.requests.length === 2, JSON.stringify({ initial, msg, execution }));
      return "the tool-use turn retained the native stop reason and executed the streamed call";
    }, batch12Router);

    // google-raw-stop-reason.test.ts
    for (const [title, provider, reason, retry] of [
      ["[#12590] Google GenAI preserves MALFORMED_FUNCTION_CALL as a terminal error", "google", "MALFORMED_FUNCTION_CALL", false],
      ["[#12591] Google Vertex preserves SAFETY as a terminal error", "google-vertex", "SAFETY", false],
      ["[#12592] Google retries MALFORMED_RESPONSE on GenAI and Vertex", "google", "MALFORMED_RESPONSE", true],
    ] as const) {
      const providers = provider === "google-vertex" ? ["google-vertex"] : retry ? ["google", "google-vertex"] : ["google"];
      await runScenario(title, async (env) => {
        for (const target of providers) {
          mock.reset();
          const { res, msg, events } = await streamProbe(env, target, "gemini-2.5-flash",
            [{ finishReason: reason }, { text: "Gemini recovered" }]);
          const first = assistantMessages(events)[0];
          assert(first.stopReason === "error" && first.rawStopReason === reason &&
            first.errorMessage === `Provider stopped with: ${reason}` && mock.requests.length === (retry ? 2 : 1) &&
            mock.requests.every(req => req.protocol === "google"),
            JSON.stringify({ first, msg, requests: mock.requests, stderr: res.stderr }));
          assert(retry ? res.code === 0 && messageText(msg) === "Gemini recovered" : res.code !== 0, JSON.stringify(msg));
        }
        return "the Gemini finish reason survived and controlled whether the turn retried";
      }, { settingsRaw: retryOnce13, modelsRaw: JSON.stringify({ providers: {
        google: { baseUrl: mock.origin + "/v1beta", apiKey: vendorKey },
        "google-vertex": { baseUrl: mock.origin + "/vertex/v1", apiKey: vendorKey },
      } }) });
    }

    for (const [title, finishReason, expectedStop] of [
      ["[#12593] Gemini MAX_TOKENS stays a length stop alongside a tool call", "MAX_TOKENS", "length"],
      ["[#12594] Gemini STOP maps to toolUse alongside a tool call", "STOP", "toolUse"],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const provider of ["google", "google-vertex"]) {
          mock.reset();
          const { res, events, msg } = await streamProbe(env, provider, "gemini-2.5-flash",
            [{ finishReason, toolCalls: [{ id: "call_1", name: "read", arguments: { path: "a.txt" } }] },
              { text: "Gemini read complete" }], ["--tools", "read"]);
          const first = assistantMessages(events)[0];
          const call = (first.content as Array<Record<string, unknown>>).find(block => block.type === "toolCall");
          const executed = toolExecutions(events).ends;
          assert(first.stopReason === expectedStop && first.rawStopReason === finishReason && call?.name === "read" &&
            Bun.deepEquals(call.arguments, { path: "a.txt" }) && mock.requests.every(req => req.protocol === "google"),
            JSON.stringify({ first, requests: mock.requests, stderr: res.stderr }));
          assert(expectedStop === "toolUse"
            ? res.code === 0 && mock.requests.length === 2 && executed.size === 1 && messageText(msg) === "Gemini read complete"
            : res.code !== 0 && mock.requests.length === 1 && executed.size === 0, JSON.stringify({ msg, executed: [...executed] }));
        }
        return "both Gemini routes retained the call and respected the terminal reason";
      }, { modelsRaw: JSON.stringify({ providers: {
        google: { baseUrl: mock.origin + "/v1beta", apiKey: vendorKey },
        "google-vertex": { baseUrl: mock.origin + "/vertex/v1", apiKey: vendorKey },
      } }) });
    }

    // openai-responses-terminal-event.test.ts
    await runScenario("[#13188] A completed Responses terminal event carries its response ID and full usage", async (env) => {
      const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [{ rawSse: [sseFrame({
        type: "response.completed", response: { id: "resp_completed", status: "completed", output: [],
          usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27,
            input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 } },
        },
      })] }]);
      const usage = messageUsage(msg);
      assert(res.code === 0 && msg.responseId === "resp_completed" && msg.stopReason === "stop" &&
        msg.rawStopReason === "completed" && usage.input === 15 && usage.output === 7 &&
        usage.cacheRead === 2 && usage.cacheWrite === 3 && usage.totalTokens === 27 &&
        mock.requests.length === 1 && mock.requests[0].protocol === "responses", JSON.stringify(msg));
      return "the completed event exposed its ID, finish reason, and exact token accounting";
    }, batch12Responses);

    // tool-call-without-result.test.ts. Seed an interrupted assistant turn in the real session format.
    for (const [title, provider, model, api, protocol] of [
      ["[#13792] xAI pairs an orphaned Responses tool call before the next user turn", "xai", "grok-4.3", "openai-responses", "responses"],
      ["[#13793] Groq pairs an orphaned tool call before the next user turn", "groq", "openai/gpt-oss-20b", "openai-completions", "completions"],
      ["[#13794] Cerebras pairs an orphaned tool call before the next user turn", "cerebras", "gpt-oss-120b", "openai-completions", "completions"],
      ["[#13797] Hugging Face pairs an orphaned tool call before the next user turn", "huggingface", "moonshotai/Kimi-K2.5", "openai-completions", "completions"],
      ["[#13798] Together pairs an orphaned tool call before the next user turn", "together", "moonshotai/Kimi-K3", "openai-completions", "completions"],
      ["[#13799] Baseten pairs an orphaned tool call before the next user turn", "baseten", "zai-org/GLM-5.2", "openai-completions", "completions"],
      ["[#13800] Z.AI pairs an orphaned tool call before the next user turn", "zai", "glm-5.4", "openai-completions", "completions"],
      ["[#13801] Mistral pairs an orphaned tool call before the next user turn", "mistral", "mistral-medium-latest", "mistral-conversations", "completions"],
      ["[#13802] MiniMax pairs an orphaned tool call before the next user turn", "minimax", "MiniMax-M2.7", "openai-completions", "completions"],
      ["[#13803] Xiaomi pairs an orphaned tool call before the next user turn", "xiaomi", "mimo-v2.6-pro", "openai-completions", "completions"],
      ["[#13804] Xiaomi China Token Plan pairs an orphaned tool call", "xiaomi-token-plan-cn", "mimo-v2.6-pro", "openai-completions", "completions"],
      ["[#13805] Xiaomi AMS Token Plan pairs an orphaned tool call", "xiaomi-token-plan-ams", "mimo-v2.6-pro", "openai-completions", "completions"],
      ["[#13806] Xiaomi Singapore Token Plan pairs an orphaned tool call", "xiaomi-token-plan-sgp", "mimo-v2.6-pro", "openai-completions", "completions"],
      ["[#13807] Qwen Team pairs an orphaned tool call", "qwen-token-plan", "qwen3.7-max", "openai-completions", "completions"],
      ["[#13808] Qwen Individual pairs an orphaned tool call", "qwen-token-plan-individual", "qwen3.8-max", "openai-completions", "completions"],
      ["[#13809] Qwen China Team pairs an orphaned tool call", "qwen-token-plan-cn", "qwen3.7-max", "openai-completions", "completions"],
      ["[#13810] Qwen China Individual pairs an orphaned tool call", "qwen-token-plan-individual-cn", "qwen3.8-max", "openai-completions", "completions"],
      ["[#13811] Kimi Coding pairs an orphaned tool call", "kimi-coding", "kimi-for-coding", "openai-completions", "completions"],
      ["[#13812] Vercel AI Gateway pairs an orphaned tool call", "vercel-ai-gateway", "google/gemini-2.5-flash", "openai-completions", "completions"],
    ] as const) {
      await runScenario(title, async (env) => {
        const callId = "a12345678";
        const original = "Please calculate 25 * 18 using the calculate tool.";
        const next = "Never mind, just tell me what is 2+2?";
        const session = writeProbeSession(env, "interrupted-tool-turn", [
          { role: "user", content: original, timestamp: 1 },
          { role: "assistant", api, provider, model, stopReason: "toolUse", timestamp: 2,
            content: [{ type: "toolCall", id: callId, name: "calculate", arguments: { expression: "25 * 18" } }] },
        ]);
        mock.setTurns([{ text: "2 + 2 = 4" }]);
        const res = await runMito(bin, modelArgs(provider, model, ["--mode", "json", "--tools", "none", ...session, next])
          .filter(arg => arg !== "--no-session"), env, 8_000);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code === 0 && msg.provider === provider && msg.model === model && msg.stopReason === "stop" &&
          messageText(msg) === "2 + 2 = 4" && mock.requests.length === 1, res.stderr || JSON.stringify(msg));
        const req = mock.requests[0];
        assert(req.protocol === protocol && req.body.model === model &&
          req.rawBody.includes(original) && req.rawBody.includes(next), req.rawBody);
        if (protocol === "responses") {
          const input = req.body.input as Array<Record<string, unknown>>;
          const call = input.findIndex(item => item.type === "function_call" && item.call_id === callId);
          assert(call >= 0 && input[call].name === "calculate" && input[call + 1]?.type === "function_call_output" &&
            input[call + 1].call_id === callId && input[call + 1].output === "No result provided" &&
            input[call + 2]?.role === "user", req.rawBody);
        } else {
          const messages = requestMessages(req);
          const call = messages.findIndex(message => Array.isArray(message.tool_calls) && message.tool_calls.length === 1);
          const tool = (messages[call]?.tool_calls as Array<{ id: string; function: { name: string } }> | undefined)?.[0];
          assert(tool?.id === callId && tool.function.name === "calculate" && messages[call + 1]?.role === "tool" &&
            messages[call + 1].tool_call_id === tool.id && messages[call + 1].content === "No result provided" &&
            messages[call + 2]?.role === "user", req.rawBody);
        }
        return "session replay paired the interrupted call and the provider completed the next turn";
      }, vendorProbe(provider));
    }

    // empty.test.ts. Resume the same transcript shape as the upstream empty-assistant cases.
    for (const [title, provider, model, api, protocol] of [
      ["[#12367] xAI resumes after an empty Responses assistant turn", "xai", "grok-4.3", "openai-responses", "responses"],
      ["[#12371] Groq resumes after an empty assistant turn", "groq", "openai/gpt-oss-20b", "openai-completions", "completions"],
      ["[#12375] Cerebras resumes after an empty assistant turn", "cerebras", "gpt-oss-120b", "openai-completions", "completions"],
      ["[#12387] Hugging Face resumes after an empty assistant turn", "huggingface", "moonshotai/Kimi-K2.5", "openai-completions", "completions"],
      ["[#12391] Together resumes after an empty assistant turn", "together", "moonshotai/Kimi-K3", "openai-completions", "completions"],
      ["[#12395] Baseten resumes after an empty assistant turn", "baseten", "zai-org/GLM-5.2", "openai-completions", "completions"],
      ["[#12399] Z.AI resumes after an empty assistant turn", "zai", "glm-5.4", "openai-completions", "completions"],
      ["[#12403] Mistral resumes after an empty assistant turn", "mistral", "mistral-medium-latest", "mistral-conversations", "completions"],
      ["[#12407] MiniMax resumes after an empty assistant turn", "minimax", "MiniMax-M2.7", "openai-completions", "completions"],
      ["[#12411] Xiaomi resumes after an empty assistant turn", "xiaomi", "mimo-v2.6-pro", "openai-completions", "completions"],
    ] as const) {
      await runScenario(title, async (env) => {
        const previous = "Hello, how are you?";
        const prompt = "Please respond this time.";
        const session = writeProbeSession(env, "empty-assistant", [
          { role: "user", content: previous, timestamp: 1 },
          { role: "assistant", api, provider, model, content: [], stopReason: "stop", timestamp: 2,
            usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 } },
        ]);
        mock.setTurns([{ text: "I can respond now." }]);
        const res = await runMito(bin, modelArgs(provider, model, ["--mode", "json", "--tools", "none", ...session, prompt])
          .filter(arg => arg !== "--no-session"), env, 8_000);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code === 0 && msg.provider === provider && msg.model === model &&
          msg.stopReason === "stop" && messageText(msg) === "I can respond now." &&
          mock.requests.length === 1, res.stderr || JSON.stringify(msg));
        const [req] = mock.requests;
        assert(req.protocol === protocol && req.body.model === model, req.rawBody);
        const messages = (protocol === "responses" ? req.body.input : req.body.messages) as Array<Record<string, unknown>>;
        const userTurns = messages.filter(message => message.role === "user");
        assert(userTurns.length === 2 && JSON.stringify(userTurns[0].content).includes(previous) &&
          JSON.stringify(userTurns[1].content).includes(prompt), req.rawBody);
        const assistant = messages.filter(message => message.role === "assistant");
        assert(assistant.length === 0 || (assistant.length === 1 &&
          (assistant[0].content === "" || assistant[0].content === null || Bun.deepEquals(assistant[0].content, []))),
          req.rawBody);
        return "the provider turn completed with both user messages in their original order";
      }, vendorProbe(provider));
    }

    // Provider-specific catalog entries must drive requests and usage through the registered adapters.
    const qwenPlans13 = ["qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual",
      "qwen-token-plan-individual-cn"];
    const xiaomiPlans13 = ["xiaomi", "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp"];
    const planCatalog13 = { modelsRaw: JSON.stringify({ providers: Object.fromEntries(
      [...qwenPlans13, ...xiaomiPlans13, "zai", "zai-coding-cn"].map(provider =>
        [provider, { baseUrl: mock.origin + "/v1", apiKey: vendorKey }]),
    ) }) };
    for (const [title, providers, present, absent] of [
      ["[#13342] Qwen plans expose current text models and omit retired ones", qwenPlans13,
        ["qwen3.7-max", "qwen3.8-max"], ["qwen3.8-max-preview", "deepseek-v3.2", "deepseek-v4-flash"]],
      ["[#13343] Qwen Team and Individual plans omit the documented image models", qwenPlans13,
        ["qwen3.7-max"], ["qwen-image-2.0", "wan2.7-image"]],
      ["[#13984] All Xiaomi catalogs omit the retired MiMo v2 family", xiaomiPlans13,
        ["mimo-v2.6-pro"], ["mimo-v2-flash", "mimo-v2-omni", "mimo-v2-pro"]],
      ["[#13985] All Xiaomi catalogs retain both MiMo v2.6 replacement models", xiaomiPlans13,
        ["mimo-v2.6-flash", "mimo-v2.6-pro"], []],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const provider of providers) {
          const ids = (await modelRows(env, provider)).map(([, id]) => id);
          assert(present.every(id => ids.includes(id)) && absent.every(id => !ids.includes(id)), JSON.stringify({ provider, ids }));
        }
        assert(mock.requests.length === 0, "static catalog listing made a provider request");
        return "every configured provider listed the expected built-in entries";
      }, planCatalog13);
    }

    await runScenario("[#13344] Qwen Individual GLM 5.3 exposes low, high and max effort on the wire", async (env) => {
      for (const level of ["low", "high", "max"]) {
        const req = await completeProbe(env, "qwen-token-plan-individual", "glm-5.3", ["--thinking", level]);
        assert(req.body.reasoning_effort === level && !("thinking_budget" in req.body), req.rawBody);
      }
      return "each supported logical level reached the model as the same native effort";
    }, planCatalog13);

    await runScenario("[#13345] Qwen 3.8 off omits both effort and budget on each plan", async (env) => {
      for (const provider of qwenPlans13) {
        for (const id of ["qwen3.8-flash", "qwen3.8-max"]) {
          const req = await completeProbe(env, provider, id, ["--thinking", "off"]);
          assert(req.body.enable_thinking === false && !("reasoning_effort" in req.body) && !("thinking_budget" in req.body),
            JSON.stringify({ provider, request: req.body }));
        }
      }
      return "every Qwen 3.8 route sent a disabled toggle without a budget or effort";
    }, planCatalog13);

    await runScenario("[#13346] Qwen Individual GLM keeps thinking enabled when off is requested", async (env) => {
      for (const [id, minimum] of [["glm-5.2", "high"], ["glm-5.3", "low"]]) {
        const req = await completeProbe(env, "qwen-token-plan-individual", id, ["--thinking", "off"]);
        assert(req.body.enable_thinking === true && req.body.reasoning_effort === minimum, req.rawBody);
      }
      return "both always-thinking GLM entries clamped off to their lowest native effort";
    }, planCatalog13);

    await runScenario("[#13986] Xiaomi MiMo reasoning is a toggle on every plan", async (env) => {
      for (const provider of xiaomiPlans13) {
        const reasoningIds = (await modelRows(env, provider)).filter(row => row[4] === "yes").map(row => row[1]);
        assert(reasoningIds.includes("mimo-v2.6-pro"), JSON.stringify({ provider, reasoningIds }));
        for (const model of reasoningIds) {
          for (const [level, type] of [["high", "enabled"], ["off", "disabled"]]) {
            const req = await completeProbe(env, provider, model, ["--thinking", level]);
            assert(Bun.deepEquals(req.body.thinking, { type }) && !("reasoning_effort" in req.body), req.rawBody);
          }
        }
      }
      return "the catalog reasoning models sent a toggle without a reasoning_effort field";
    }, planCatalog13);

    await runScenario("[#13989] Z.AI Coding Plan models use API-equivalent reference prices", async (env) => {
      for (const provider of ["zai", "zai-coding-cn"]) {
        for (const model of ["glm-5.3", "glm-5.4"]) {
          const before = mock.requests.length;
          const { res, msg } = await streamProbe(env, provider, model,
            [{ text: "Cost check", usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5 } }]);
          const req = mock.requests[before];
          const cost = charge(msg);
          const amounts = [100 * 1.4, 20 * 4.4, 10 * 0.26, 0].map(value => value / 1e6);
          const total = amounts.reduce((sum, value) => sum + value, 0);
          assert(res.code === 0 && msg.model === model && msg.stopReason === "stop" && messageText(msg) === "Cost check" &&
            mock.requests.length === before + 1 && req.protocol === "completions" &&
            [cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total].every((value, index) =>
              Math.abs(Number(value) - [...amounts, total][index]) < 1e-10), JSON.stringify({ msg, req }));
        }
      }
      return "live usage was priced at the catalog's per-token reference rates";
    }, planCatalog13);

    // openai-completions-provider-stream-event.test.ts
    for (const [title, byok, reported, upstream, expected] of [
      ["[#13024] OpenRouter does not double-count non-BYOK upstream inference cost", false, 0.004, 0.003, 0.004],
      ["[#13025] OpenRouter adds upstream inference cost to a BYOK charge", true, 0.0002, 0.003, 0.0032],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "openrouter", "auto", [{ text: "done",
          usage: { input: 100, output: 20, cost: reported, isByok: byok, upstreamCost: upstream } }]);
        const usage = messageUsage(msg);
        const cost = charge(msg);
        assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "done" &&
          usage.input === 100 && usage.output === 20 && Math.abs(Number(cost.total) - expected) < 1e-10 &&
          cost.totalFromProvider === true && mock.requests.length === 1, JSON.stringify(msg));
        return "the live completion reported the provider total with the correct BYOK treatment";
      }, batch12Router);
    }

    await runScenario("[#13114] Completions reads reasoning_tokens when nested completion details omit it", async (env) => {
      const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [{ rawSse: [
        chatFrame({ content: "Done." }, "stop"),
        sseFrame({ id: "chatcmpl-1", choices: [], usage: {
          prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, reasoning_tokens: 30,
          prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 30 },
        } }),
      ] }]);
      const usage = messageUsage(msg);
      assert(res.code === 0 && messageText(msg) === "Done." && msg.stopReason === "stop" &&
        usage.reasoning === 30 && usage.input === 20 && usage.output === 40 &&
        usage.cacheRead === 50 && usage.cacheWrite === 30 && usage.totalTokens === 140 &&
        mock.requests.length === 1, JSON.stringify(msg));
      return "the top-level reasoning token count was retained independently of cache usage";
    }, batch12Completions);

    for (const [title, provider, api, headers] of [
      ["[#13021] Cache retention none suppresses opted-in Completions affinity", "openai", "openai-completions",
        ["session_id", "x-client-request-id", "x-session-affinity"]],
      ["[#13154] Cache retention none suppresses Responses affinity", "openai", "openai-responses",
        ["session-id", "x-client-request-id", "x-session-id"]],
      ["[#13178] Cache retention none overrides enabled Responses prompt caching", "openai", "openai-responses",
        ["session-id", "x-client-request-id"]],
    ] as const) {
      await runScenario(title, async (env) => {
        const session = writeProbeSession(env, "affinity-retention");
        const on = await completeProbe(env, provider, "gpt-4o-mini", session, { PI_CACHE_RETENTION: "short" });
        const off = await completeProbe(env, provider, "gpt-4o-mini", session, { PI_CACHE_RETENTION: "none" });
        assert(on.body.prompt_cache_key === "affinity-retention" && on.headers["x-client-request-id"] === "affinity-retention" &&
          !("prompt_cache_key" in off.body) && !("prompt_cache_retention" in off.body) &&
          headers.every(header => !(header in off.headers)) && on.protocol === off.protocol, JSON.stringify({ on, off }));
        return "the same persisted session stopped sending affinity when retention was disabled";
      }, vendorProbe(provider, { api, modelOverrides: { "gpt-4o-mini": {
        compat: { promptCacheKeyMode: "enabled", sendSessionAffinityHeaders: true },
      } } }));
    }

    // model-registry.test.ts
    await runScenario("[#20096] A custom OpenAI entry merges with the provider's built-in catalog", async (env) => {
      const rows = await modelRows(env, "openai");
      assert(rows.some(([, id]) => id === "gpt-4o-mini") && rows.some(([, id]) => id === "custom-probe"), JSON.stringify(rows));
      for (const model of ["gpt-4o-mini", "custom-probe"]) {
        const req = await completeProbe(env, "openai", model);
        assert(req.body.model === model && req.protocol === "completions" &&
          req.headers.authorization === "Bearer " + vendorKey, req.rawBody);
      }
      return "the custom and built-in model both used the configured provider";
    }, vendorProbe("openai", { api: "openai-completions", models: [{ id: "custom-probe", contextWindow: 8192, maxTokens: 512 }] }));

    await runScenario("[#20119] Model compatibility can override the provider's finish-reason requirement", async (env) => {
      for (const [model, expected] of [["eof-ok", "stop"], ["needs-finish", "error"]]) {
        mock.reset();
        const { res, msg } = await streamProbe(env, "compat-probe", model,
          [{ rawSse: [chatFrame({ content: "Partial answer" })] }]);
        assert(msg.stopReason === expected && messageText(msg) === "Partial answer" &&
          mock.requests.length === 1 && (res.code === 0) === (expected === "stop") &&
          (expected === "stop" || String(msg.errorMessage).includes("ended without finish_reason")), JSON.stringify(msg));
      }
      return "the model's EOF policy controlled how its incomplete stream finalized";
    }, { ...vendorProbe("compat-probe", { api: "openai-completions", compat: { supportsFinishReason: false },
      models: [{ id: "eof-ok" }, { id: "needs-finish", compat: { supportsFinishReason: true } }] }),
      settingsRaw: noRetry13 });

    await runScenario("[#13309] Model listing returns no catalog entries for an unknown provider", async (env) => {
      const res = await runMito(bin, [...BASE_FLAGS, "--list-models", "provider-without-a-catalog"], env, 8_000);
      assert(res.code === 0 && !res.stdout.split("\n").some(line => line.includes("\t")) &&
        mock.requests.length === 0, JSON.stringify(res));
      assert((await modelRows(env, "openai")).some(([, id]) => id === "gpt-4o-mini"), "known provider catalog is also empty");
      return "an unknown filter yielded no model rows while a known provider remained available";
    }, batch12Completions);


    await runScenario("[#12640] Both Gemini adapters use the lowest supported level when effort is omitted", async (env) => {
      for (const provider of ["google", "google-vertex"]) {
        const req = await completeProbe(env, provider, "gemini-3.8-flash");
        const generation = req.body.generationConfig as Record<string, unknown>;
        assert(req.protocol === "google" && Bun.deepEquals(generation.thinkingConfig, { thinkingLevel: "LOW" }), req.rawBody);
      }
      return "both Gemini endpoints received the catalog's minimum supported level";
    }, { modelsRaw: JSON.stringify({ providers: {
      google: { baseUrl: mock.origin + "/v1beta", apiKey: vendorKey },
      "google-vertex": { baseUrl: mock.origin + "/vertex/v1", apiKey: vendorKey },
    } }) });

    await runScenario("[#13174] Responses rejects a malformed final tool argument object and retains the diagnostic", async (env) => {
      const raw = '{"path":"README.md","content":"updated","mode":.5}';
      const { res, msg, events } = await streamProbe(env, "openai", "gpt-5-mini", [
        { toolCalls: [{ id: "call_1", name: "write", arguments: raw, chunks: ['{"path":"README.md","content":"updated"', ',"mode":.5}'] }] },
        { text: "No file changed" },
      ], ["--tools", "write"]);
      const first = assistantMessages(events)[0];
      const call = (first.content as Array<Record<string, unknown>>).find(block => block.type === "toolCall");
      assert(res.code === 0 && first.stopReason === "toolUse" && msg.stopReason === "stop" &&
        mock.requests.length === 2 && call?.name === "write" && Bun.deepEquals(call.arguments, {}) &&
        String(call.argumentsError).endsWith(`Received arguments:\n${raw}`) && !existsSync(join(env.cwd, "README.md")),
        JSON.stringify({ first, final: msg, error: res.stderr }));
      return "finalization discarded the parsed prefix and the invalid write did not execute";
    }, vendorProbe("openai", { api: "openai-responses",
      models: [{ id: "gpt-5-mini", reasoning: true, contextWindow: 400000, maxTokens: 128000 }],
    }));

    for (const [title, argsJson, expected, error] of [
      ["[#12747] Completions repairs invalid escapes when finalizing tool arguments",
        String.raw`{"kind":"seek","note":"\url"}`, { kind: "seek", note: String.raw`\url` }, undefined],
      ["[#12748] Completions turns whitespace-only tool arguments into an empty object", " \t\n ", {}, undefined],
      ["[#12749] Completions discards a valid prefix and retains the malformed argument text",
        '{"action":"apply","actions":[{"kind":"seek","time":.5}]}', {}, "Received arguments:"],
      ["[#12751] Completions rejects an array root as tool arguments", "[1,2]", {}, "Tool arguments must be a JSON object"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, events, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
          { toolCalls: [{ id: "call_1", name: "read", arguments: argsJson }] }, { text: "Tool response received" },
        ], ["--tools", "read"]);
        const first = assistantMessages(events)[0];
        const call = (first.content as Array<Record<string, unknown>>).find(block => block.type === "toolCall");
        const diagnostic = call?.argumentsError;
        assert(res.code === 0 && first.stopReason === "toolUse" && call?.id === "call_1" &&
          Bun.deepEquals(call.arguments, expected) && (error === undefined ? diagnostic === undefined :
            typeof diagnostic === "string" && diagnostic.includes(error) && diagnostic.endsWith(argsJson)) &&
          mock.requests.length === 2 && msg.stopReason === "stop" && messageText(msg) === "Tool response received",
          JSON.stringify({ first, msg, stderr: res.stderr }));
        return "the streamed tool arguments finalized with the exact object and diagnostic";
      }, batch12Completions);
    }

    // Batch 14. Replay persisted tool results and inspect the native adapters' wire requests.
    // unicode-surrogate.test.ts
    const unicodeToolResults = {
      emoji: {
        id: "test_1", tool: "test_tool", user: "Use the test tool", prompt: "Summarize the tool result briefly.",
        text: `Test with emoji 🙈 and other characters:
- Monkey emoji: 🙈
- Thumbs up: 👍
- Heart: ❤️
- Thinking face: 🤔
- Rocket: 🚀
- Mixed text: Mario Zechner wann? Wo? Bin grad äußersr eventuninformiert 🙈
- Japanese: こんにちは
- Chinese: 你好
- Mathematical symbols: ∑∫∂√
- Special quotes: "curly" 'quotes'`,
      },
      comments: {
        id: "linkedin_1", tool: "linkedin_skill", user: "Use the linkedin tool to get comments",
        prompt: "How many comments are there?",
        text: `Post: Hab einen "Generative KI für Nicht-Techniker" Workshop gebaut.
Unanswered Comments: 2

=> {
  "comments": [
    {
      "author": "Matthias Neumayer's  graphic link",
      "text": "Leider nehmen das viel zu wenige Leute ernst"
    },
    {
      "author": "Mario Zechner",
      "text": "Mario Zechner wann? Wo? Bin grad äußersr eventuninformiert 🙈"
    }
  ]
}`,
      },
    };
    for (const [title, provider, model, variant] of [
      ["[#13880] groq replays a tool result containing emoji", "groq", "openai/gpt-oss-20b", "emoji"],
      ["[#13881] groq replays multilingual comments containing emoji", "groq", "openai/gpt-oss-20b", "comments"],
      ["[#13883] cerebras replays a tool result containing emoji", "cerebras", "gpt-oss-120b", "emoji"],
      ["[#13884] cerebras replays multilingual comments containing emoji", "cerebras", "gpt-oss-120b", "comments"],
      ["[#13892] huggingface replays a tool result containing emoji", "huggingface", "moonshotai/Kimi-K2.5", "emoji"],
      ["[#13893] huggingface replays multilingual comments containing emoji", "huggingface", "moonshotai/Kimi-K2.5", "comments"],
      ["[#13895] together replays a tool result containing emoji", "together", "moonshotai/Kimi-K3", "emoji"],
      ["[#13896] together replays multilingual comments containing emoji", "together", "moonshotai/Kimi-K3", "comments"],
      ["[#13898] baseten replays a tool result containing emoji", "baseten", "zai-org/GLM-5.2", "emoji"],
      ["[#13899] baseten replays multilingual comments containing emoji", "baseten", "zai-org/GLM-5.2", "comments"],
      ["[#13901] zai replays a tool result containing emoji", "zai", "glm-5.4", "emoji"],
      ["[#13902] zai replays multilingual comments containing emoji", "zai", "glm-5.4", "comments"],
      ["[#13907] minimax replays a tool result containing emoji", "minimax", "MiniMax-M2.7", "emoji"],
      ["[#13908] minimax replays multilingual comments containing emoji", "minimax", "MiniMax-M2.7", "comments"],
      ["[#13910] xiaomi replays a tool result containing emoji", "xiaomi", "mimo-v2.6-pro", "emoji"],
      ["[#13911] xiaomi replays multilingual comments containing emoji", "xiaomi", "mimo-v2.6-pro", "comments"],
      ["[#13913] xiaomi-token-plan-cn replays a tool result containing emoji", "xiaomi-token-plan-cn", "mimo-v2.6-pro", "emoji"],
      ["[#13914] xiaomi-token-plan-cn replays multilingual comments containing emoji", "xiaomi-token-plan-cn", "mimo-v2.6-pro", "comments"],
      ["[#13915] xiaomi-token-plan-ams replays a tool result containing emoji", "xiaomi-token-plan-ams", "mimo-v2.6-pro", "emoji"],
      ["[#13916] xiaomi-token-plan-ams replays multilingual comments containing emoji", "xiaomi-token-plan-ams", "mimo-v2.6-pro", "comments"],
      ["[#13917] xiaomi-token-plan-sgp replays a tool result containing emoji", "xiaomi-token-plan-sgp", "mimo-v2.6-pro", "emoji"],
      ["[#13918] xiaomi-token-plan-sgp replays multilingual comments containing emoji", "xiaomi-token-plan-sgp", "mimo-v2.6-pro", "comments"],
      ["[#13919] qwen-token-plan replays a tool result containing emoji", "qwen-token-plan", "qwen3.7-max", "emoji"],
      ["[#13920] qwen-token-plan replays multilingual comments containing emoji", "qwen-token-plan", "qwen3.7-max", "comments"],
      ["[#13922] qwen-token-plan-individual replays a tool result containing emoji", "qwen-token-plan-individual", "qwen3.8-max", "emoji"],
      ["[#13923] qwen-token-plan-individual replays multilingual comments containing emoji", "qwen-token-plan-individual", "qwen3.8-max", "comments"],
      ["[#13925] qwen-token-plan-cn replays a tool result containing emoji", "qwen-token-plan-cn", "qwen3.7-max", "emoji"],
      ["[#13926] qwen-token-plan-cn replays multilingual comments containing emoji", "qwen-token-plan-cn", "qwen3.7-max", "comments"],
      ["[#13928] qwen-token-plan-individual-cn replays a tool result containing emoji", "qwen-token-plan-individual-cn", "qwen3.8-max", "emoji"],
      ["[#13929] qwen-token-plan-individual-cn replays multilingual comments containing emoji", "qwen-token-plan-individual-cn", "qwen3.8-max", "comments"],
      ["[#13930] kimi-coding replays a tool result containing emoji", "kimi-coding", "kimi-for-coding", "emoji"],
      ["[#13931] kimi-coding replays multilingual comments containing emoji", "kimi-coding", "kimi-for-coding", "comments"],
      ["[#13933] vercel-ai-gateway replays a tool result containing emoji", "vercel-ai-gateway", "google/gemini-2.5-flash", "emoji"],
      ["[#13934] vercel-ai-gateway replays multilingual comments containing emoji", "vercel-ai-gateway", "google/gemini-2.5-flash", "comments"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { id, tool, user, prompt, text } = unicodeToolResults[variant];
        const session = writeProbeSession(env, "unicode-tool-result", [
          { role: "user", content: user, timestamp: 1 },
          { role: "assistant", api: "openai-completions", provider, model, stopReason: "toolUse", timestamp: 2,
            content: [{ type: "toolCall", id, name: tool, arguments: {} }] },
          { role: "toolResult", toolCallId: id, toolName: tool, isError: false, timestamp: 3,
            content: [{ type: "text", text }] },
        ]);
        mock.setTurns([{ text: "I received the tool result." }]);
        const res = await runMito(bin, modelArgs(provider, model, ["--mode", "json", "--tools", "none", ...session, prompt])
          .filter(arg => arg !== "--no-session"), env, 8_000);
        const msg = lastAssistant(parseJsonLines(res.stdout));
        assert(res.code === 0 && msg.provider === provider && msg.model === model &&
          msg.stopReason === "stop" && !msg.errorMessage && messageText(msg) === "I received the tool result." &&
          mock.requests.length === 1, res.stderr || JSON.stringify(msg));
        const [req] = mock.requests;
        assertVendorRequest(req, "completions", model, prompt);
        const messages = requestMessages(req);
        const resultIndex = messages.findIndex(message => message.role === "tool" && message.tool_call_id === id);
        const calls = messages[resultIndex - 1]?.tool_calls as Array<{ id: string; function: { name: string } }> | undefined;
        assert(calls?.length === 1 && calls[0].id === id && calls[0].function.name === tool &&
          messages[resultIndex].content === text && messages[resultIndex + 1]?.role === "user", req.rawBody);
        return "the matching tool result survived session replay and reached the provider as valid Unicode";
      }, vendorProbe(provider));
    }

    const rpcThinkingCatalog = async (
      env: IsolatedEnv, provider: string, model: string, requested?: string,
    ) => {
      const before = mock.requests.length;
      const rpc = new RpcClient(bin, modelArgs(provider, model,
        ["--mode", "rpc", "--tools", "none", ...(requested ? ["--thinking", requested] : [])]), env);
      try {
        rpc.send({ id: "state", type: "get_state" });
        rpc.send({ id: "levels", type: "get_available_thinking_levels" });
        const state = await rpc.waitForResponse("state");
        const available = await rpc.waitForResponse("levels");
        const selection = state.data as { model?: { provider: string; id: string }; thinkingLevel?: string };
        const data = available.data as { levels?: string[] };
        assert(state.success && selection?.model?.provider === provider && selection.model.id === model &&
          available.success && Array.isArray(data?.levels) && mock.requests.length === before,
          JSON.stringify({ state, available }));
        return { levels: data.levels, active: selection.thinkingLevel };
      } finally {
        await rpc.close();
      }
    };

    // openai-completions-tool-choice.test.ts
    await runScenario("[#13082] Z.AI built-in GLM models enable tool streaming", async (env) => {
      for (const model of ["glm-5.3", "glm-5.3-flash", "glm-5.4"]) {
        const req = await completeProbe(env, "zai", model, ["--tools", "read"]);
        const tools = req.body.tools as Array<{ function: { name: string } }>;
        assert(req.protocol === "completions" && req.body.model === model &&
          req.body.tool_stream === true && tools.length === 1 && tools[0].function.name === "read", req.rawBody);
      }
      return "each built-in GLM request enabled tool_stream alongside the read schema";
    }, vendorProbe("zai"));

    await runScenario("[#13083] Z.AI GLM 5.3 exposes the mapped effort on both plans", async (env) => {
      const model = "glm-5.3";
      for (const provider of ["zai", "zai-coding-cn"]) {
        writeFileSync(env.modelsJsonPath, vendorProbe(provider).modelsRaw);
        const { levels } = await rpcThinkingCatalog(env, provider, model);
        assert(Bun.deepEquals(levels, ["low", "high", "max"]), JSON.stringify({ provider, levels }));
        for (const level of levels) {
          const req = await completeProbe(env, provider, model, ["--thinking", level]);
          assert(req.protocol === "completions" && req.body.reasoning_effort === level, req.rawBody);
        }
      }
      return "both built-in models exposed and sent only low, high, and max";
    });

    await runScenario("[#13084] Z.AI GLM 5.3 sends mapped effort with persistent thinking", async (env) => {
      for (const [level, effort] of [["low", "low"], ["medium", "high"], ["high", "high"], ["max", "max"]]) {
        const req = await completeProbe(env, "zai", "glm-5.3", ["--thinking", level]);
        assert(req.protocol === "completions" && req.body.reasoning_effort === effort &&
          Bun.deepEquals(req.body.thinking, { type: "enabled", clear_thinking: false }), req.rawBody);
      }
      return "the configured logical levels reached the provider as the expected native effort";
    }, vendorProbe("zai"));

    await runScenario("[#13087] Z.AI honors an explicit tool streaming setting", async (env) => {
      const req = await completeProbe(env, "zai", "glm-5.4", ["--tools", "read"]);
      assert(req.protocol === "completions" && req.body.tool_stream === true &&
        (req.body.tools as unknown[]).length === 1, req.rawBody);
      return "the model override enabled tool streaming with a real built-in tool";
    }, vendorProbe("zai", { modelOverrides: { "glm-5.4": { compat: { zaiToolStream: true } } } }));

    for (const [title, provider, model, reasoning, thinking, effort] of [
      ["[#13085] Z.AI replays prior thinking with the tool call",
        "zai", "glm-5.4", "prior reasoning", { type: "enabled", clear_thinking: false }, "high"],
      ["[#13101] Xiaomi supplies empty reasoning_content when replay has no thinking",
        "xiaomi", "mimo-v2.6-pro", undefined, { type: "enabled" }, undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        writeFileSync(join(env.cwd, "README.md"), "contents\n");
        const { res, msg } = await streamProbe(env, provider, model, [
          { reasoning, toolCalls: [{ id: "call_1", name: "read", arguments: { path: "README.md" } }] },
          { text: "Read complete" },
        ], ["--thinking", "high", "--tools", "read"]);
        assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Read complete" &&
          mock.requests.length === 2, res.stderr || JSON.stringify(msg));
        const replay = mock.requests[1];
        const messages = requestMessages(replay);
        const call = messages.findIndex(message => message.role === "assistant" && Array.isArray(message.tool_calls));
        assert(call >= 0 && messages[call].reasoning_content === (reasoning ?? "") &&
          messages[call + 1]?.tool_call_id === "call_1" && messages[call + 1].content === "contents\n" &&
          replay.body.reasoning_effort === effort && Bun.deepEquals(replay.body.thinking, thinking), replay.rawBody);
        return "the second provider request replayed the tool result and the expected reasoning field";
      }, vendorProbe(provider));
    }

    for (const [title, provider, model, signature] of [
      ["[#13102] OpenCode Go normalizes the reasoning signature for replay", "opencode-go", "kimi-k3", "reasoning_content"],
      ["[#13103] OpenAI Completions preserves the original reasoning signature", "openai", "gpt-4o-mini", "reasoning"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, provider, model, [{ reasoning: ["think"], reasoningField: "reasoning" }]);
        assert(res.code === 0 && msg.stopReason === "stop" && mock.requests.length === 1 &&
          mock.requests[0].protocol === "completions" &&
          Bun.deepEquals(msg.content, [{ type: "thinking", thinking: "think", thinkingSignature: signature }]),
          res.stderr || JSON.stringify(msg));
        return "the thinking block carried the provider-specific signature";
      }, vendorProbe(provider, { api: "openai-completions" }));
    }

    for (const [title, providers, model, level, thinking] of [
      ["[#13106] Moonshot Kimi K2.6 sends a disabled thinking object",
        ["moonshotai-cn"], "kimi-k2.6", "off", { type: "disabled" }],
      ["[#13110] OpenCode Grok Build omits reasoning_effort at high",
        ["opencode"], "grok-build-0.1", "high", undefined],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const provider of providers) {
          writeFileSync(env.modelsJsonPath, vendorProbe(provider).modelsRaw);
          const req = await completeProbe(env, provider, model, ["--thinking", level]);
          assert(req.protocol === "completions" && Bun.deepEquals(req.body.thinking, thinking) &&
            req.body.reasoning_effort === undefined, req.rawBody);
        }
        return "the native request used the model's thinking controls";
      });
    }

    // openai-responses-terminal-event.test.ts
    const responsesToolItem = (id: string, args: string) => ({
      type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: "bash", arguments: args,
    });
    for (const [title, added, diagnostic] of [
      ["[#13183] Responses rejects a completed stream with an unfinished tool call", [
        { type: "response.output_item.added", output_index: 0, item: responsesToolItem("1", "") },
      ], "unfinished tool call: bash (call_1|fc_1)"],
      ["[#13184] Responses rejects parallel tool calls without output indexes", [
        { type: "response.output_item.added", item: responsesToolItem("a", "") },
        { type: "response.function_call_arguments.delta", item_id: "fc_a", delta: '{"command":"echo a"}' },
        { type: "response.output_item.added", item: responsesToolItem("b", "") },
        { type: "response.function_call_arguments.delta", item_id: "fc_b", delta: '{"command":"echo b"}' },
        { type: "response.output_item.done", item: responsesToolItem("a", '{"command":"echo a"}') },
        { type: "response.output_item.done", item: responsesToolItem("b", '{"command":"echo b"}') },
      ], "unfinished tool call: bash (call_a|fc_a)"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, events, msg } = await streamProbe(env, "openai", "gpt-5.4", [{ rawSse: [
          ...added.map(sseFrame),
          sseFrame({ type: "response.completed", response: { status: "completed" } }),
        ] }], ["--tools", "read,bash"]);
        assert(res.code !== 0 && msg.stopReason === "error" && String(msg.errorMessage).includes(diagnostic) &&
          mock.requests.length === 1 && mock.requests[0].protocol === "responses" &&
          !events.some(event => event.type === "tool_execution_start"), res.stderr || JSON.stringify(msg));
        return "the invalid stream ended in an error before any tool ran";
      }, batch12Responses);
    }

    await runScenario("[#13187] Responses replaces a provisional answer stop with the incomplete reason", async (env) => {
      const { msg } = await streamProbe(env, "openai", "gpt-5.4", [{ rawSse: [
        sseFrame({ type: "response.output_item.added", output_index: 0,
          item: { type: "message", id: "m1", role: "assistant", phase: "final_answer", content: [] } }),
        sseFrame({ type: "response.output_item.done", output_index: 0, item: {
          type: "message", id: "m1", role: "assistant", phase: "final_answer", status: "completed",
          content: [{ type: "output_text", text: "answer", annotations: [] }],
        } }),
        sseFrame({ type: "response.incomplete",
          response: { id: "r4", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }),
      ] }]);
      assert(msg.stopReason === "length" && msg.rawStopReason === "incomplete.max_output_tokens" &&
        mock.requests.length === 1 && mock.requests[0].protocol === "responses", JSON.stringify(msg));
      return "the terminal event took precedence over the earlier final-answer phase";
    }, batch12Responses);

    await runScenario("[#13172] Responses replays ordinary function calls without a namespace", async (env) => {
      const { res, msg } = await streamProbe(env, "openai", "gpt-5.4", [
        { toolCalls: [{ id: "call_1", name: "read", arguments: { path: "a.txt" } }] },
        { text: "Read complete" },
      ], ["--tools", "read"]);
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Read complete" &&
        mock.requests.length === 2 && mock.requests[1].protocol === "responses", res.stderr || JSON.stringify(msg));
      const req = mock.requests[1];
      const input = req.body.input as Array<Record<string, unknown>>;
      const call = input.findIndex(item => item.type === "function_call" && item.name === "read");
      assert(call >= 0 && input[call].call_id === "call_1" && !("namespace" in input[call]) &&
        input[call + 1]?.type === "function_call_output" && input[call + 1].call_id === "call_1" &&
        String(input[call + 1].output).includes("ALPHA_FILE_CONTENT"), req.rawBody);
      return "the replay paired a namespace-free call with its actual tool output";
    }, batch12Responses);

    await runScenario("[#13104] OpenCode Go replays stored reasoning in reasoning_content", async (env) => {
      const provider = "opencode-go";
      const model = "kimi-k3";
      const session = writeProbeSession(env, "stored-opencode-thinking", [
        { role: "user", content: "Use reasoning.", timestamp: 1 },
        { role: "assistant", api: "openai-completions", provider, model, stopReason: "stop", timestamp: 2,
          content: [
            { type: "thinking", thinking: "prior reasoning", thinkingSignature: "reasoning" },
            { type: "text", text: "previous answer" },
          ] },
      ]);
      const req = await completeProbe(env, provider, model, session);
      const assistant = requestMessages(req).find(message => message.role === "assistant");
      assert(req.protocol === "completions" && assistant?.reasoning_content === "prior reasoning" &&
        assistant.reasoning === undefined && assistant.content === "previous answer", req.rawBody);
      return "session replay moved stored reasoning to the provider's expected field";
    }, vendorProbe("opencode-go"));

    await runScenario("[#13122] Ant Ling toggles thinking on for every non-off effort", async (env) => {
      for (const level of ["off", "minimal", "low", "medium", "high", "xhigh"]) {
        const req = await completeProbe(env, "ant-ling", "Ling-3.1-flash", ["--thinking", level]);
        assert(req.protocol === "completions" && req.body.reasoning_effort === undefined &&
          Bun.deepEquals(req.body.thinking, { type: level === "off" ? "disabled" : "enabled" }), req.rawBody);
      }
      return "only the off level disabled thinking and every request omitted reasoning_effort";
    }, vendorProbe("ant-ling"));

    await runScenario("[#12848] OpenAI turns expose catalog-derived cost without marking it provider-reported", async (env) => {
      const { res, msg } = await streamProbe(env, "openai", "gpt-5.6-sol", [
        { text: "Done", usage: { input: 1_000_000, output: 0, total: 1_000_000 } },
      ]);
      const usage = messageUsage(msg);
      const cost = usage.cost as Record<string, unknown>;
      assert(res.code === 0 && msg.stopReason === "stop" && messageText(msg) === "Done" &&
        usage.input === 1_000_000 && usage.output === 0 && usage.totalTokens === 1_000_000 &&
        cost.input === 4 && cost.total === 4 && cost.totalFromProvider !== true &&
        mock.requests.length === 1 && mock.requests[0].protocol === "responses", JSON.stringify(msg));
      return "the long-context catalog rate supplied the exact charge without a provider-reported total";
    }, batch12Responses);

    // retry.test.ts. Keep provider retries disabled so the agent's classification is observable.
    await runScenario("[#13393] Agent retries explicit recovery guidance from OpenAI, Bedrock, and NIM", async (env) => {
      for (const diagnostic of [
        "An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID req_******** in your message.",
        '{"message":"The system encountered an unexpected error during processing. Try your request again."}',
        "ResourceExhausted: Worker local total request limit reached (288/48)",
      ]) {
        const before = mock.requests.length;
        const { res, events, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
          { httpStatus: 400, httpBody: diagnostic.startsWith("{") ? diagnostic : JSON.stringify({ error: { message: diagnostic } }) },
          { text: "Recovered" },
        ]);
        const first = assistantMessages(events)[0];
        assert(res.code === 0 && first.stopReason === "error" && String(first.errorMessage).includes(diagnostic) &&
          msg.stopReason === "stop" && messageText(msg) === "Recovered" &&
          mock.requests.length === before + 2, res.stderr || JSON.stringify({ first, msg }));
      }
      return "each documented diagnostic triggered exactly one successful agent retry";
    }, { ...batch12Completions, settingsRaw: retryOnce13 });

    for (const [title, status, body, diagnostic] of [
      ["[#13400] Agent does not retry an exhausted provider quota", 429, "quota exceeded", "quota exceeded"],
      ["[#13401] Agent does not retry the ChatGPT subscription usage limit", 429,
        '{"code":"subscription_sharing_usage_limit_exceeded","message":"Usage limit reached."}',
        "subscription_sharing_usage_limit_exceeded"],
      ["[#13402] Agent does not retry the ChatGPT Business workspace usage limit", 429,
        '{"code":"subscription_sharing_workplace_individual_usage_limit_exceeded","message":"Usage limit reached."}',
        "subscription_sharing_workplace_individual_usage_limit_exceeded"],
    ] as const) {
      await runScenario(title, async (env) => {
        const { res, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
          { httpStatus: status, httpBody: body }, { text: "An incorrect retry would reach this reply" },
        ]);
        assert(res.code !== 0 && msg.stopReason === "error" && String(msg.errorMessage).includes(diagnostic) &&
          mock.requests.length === 1, res.stderr || JSON.stringify(msg));
        return "the terminal limit reached the caller without another request";
      }, { ...batch12Responses, settingsRaw: retryOnce13 });
    }

    // transform-messages-cross-model-thinking.test.ts
    await runScenario("[#13845] Completions replays thinking only from the selected model in alternating history", async (env) => {
      const provider = "sference";
      const model = "moonshotai/Kimi-K3";
      const history = [
        [model, "kimi 1", "a"], ["zai-org/GLM-5.3", "glm 1", "b"],
        [model, "kimi 2", "c"], ["zai-org/GLM-5.3", "glm 2", "d"],
      ].flatMap(([source, thinking, text], i) => [
        { role: "user", content: String(i + 1), timestamp: 2 * i + 1 },
        { role: "assistant", api: "openai-completions", provider, model: source, stopReason: "stop", timestamp: 2 * i + 2,
          content: [{ type: "thinking", thinking, thinkingSignature: "reasoning_content" }, { type: "text", text }] },
      ]);
      const req = await completeProbe(env, provider, model, writeProbeSession(env, "mixed-model-thinking", history));
      const assistants = requestMessages(req).filter(message => message.role === "assistant");
      assert(req.protocol === "completions" && Bun.deepEquals(
        assistants.map(message => [message.content, message.reasoning_content]),
        [["a", "kimi 1"], ["b", undefined], ["c", "kimi 2"], ["d", undefined]],
      ) && !req.rawBody.includes("glm 1") && !req.rawBody.includes("glm 2"), req.rawBody);
      return "all four answers were replayed in order with reasoning only from the active model";
    }, vendorProbe("sference", { api: "openai-completions",
      models: [{ id: "moonshotai/Kimi-K3", reasoning: true, contextWindow: 1_048_576, maxTokens: 32768 }],
    }));

    await runScenario("[#13095] Completions keeps mixed text, reasoning, and four tool streams independent", async (env) => {
      const toolDelta = (args: string, id?: string, index?: number, name?: string) =>
        ({ index, id, type: "function", function: { name, arguments: args } });
      const first = chatFrame({
        content: "answer 1", reasoning_content: "think 1",
        tool_calls: [
          toolDelta('{"path":"README', "tc_read_initial", 0, "read"),
          toolDelta('{"pattern":"TODO', "tc_grep_initial", 1, "grep"),
          toolDelta('{"path":"packages', "tc_list_no_index", undefined, "list"),
          toolDelta('{"path":"out', "tc_write_no_index", undefined, "write"),
        ],
      });
      const second = chatFrame({
        content: " answer 2",
        tool_calls: [
          toolDelta('","path":"src', "tc_grep_changed", 1),
          toolDelta('.txt","content":"ok"}', "tc_write_no_index"),
          toolDelta('/ai"}', "tc_list_no_index"),
        ],
      });
      const third = sseFrame({
        id: "chatcmpl-1", choices: [{ index: 0, finish_reason: "tool_calls", delta: {
          content: "\n", reasoning_content: " think 2", tool_calls: [
            toolDelta('.md"}', "tc_read_changed", 0),
            toolDelta('"}', undefined, 1),
          ],
        } }], usage: { prompt_tokens: 10, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 2 } },
      });
      const { res, events, msg } = await streamProbe(env, "openai", "gpt-4o-mini", [
        { rawSse: [first, second, third] }, { text: "Tool responses received" },
      ], ["--tools", "read,grep,ls,write"]);
      const turn = assistantMessages(events)[0];
      const calls = [
        { type: "toolCall", id: "tc_read_initial", name: "read", arguments: { path: "README.md" } },
        { type: "toolCall", id: "tc_grep_initial", name: "grep", arguments: { pattern: "TODO", path: "src" } },
        { type: "toolCall", id: "tc_list_no_index", name: "list", arguments: { path: "packages/ai" } },
        { type: "toolCall", id: "tc_write_no_index", name: "write", arguments: { path: "out.txt", content: "ok" } },
      ];
      assert(res.code === 0 && turn.stopReason === "toolUse" && msg.stopReason === "stop" &&
        mock.requests.length === 2 && Bun.deepEquals(turn.content, [
          { type: "thinking", thinking: "think 1 think 2", thinkingSignature: "reasoning_content" },
          { type: "text", text: "answer 1 answer 2\n" },
          ...calls,
        ]), res.stderr || JSON.stringify(turn));
      const updates = providerEvents(events);
      const firstUpdates = updates.slice(0, updates.findIndex(update => update.type === "toolcall_end") + 1);
      assert(Bun.deepEquals(firstUpdates.filter(update => update.type === "text_delta").map(update => update.delta),
        ["answer 1", " answer 2", "\n"]) &&
        Bun.deepEquals(firstUpdates.filter(update => update.type === "thinking_delta").map(update => update.delta),
          ["think 1", " think 2"]), JSON.stringify(firstUpdates));
      const ends = toolCallEndEvents(events);
      assert(ends.length === 4, JSON.stringify(ends));
      for (const [index, call] of calls.entries()) {
        const sequence = updates.filter(update => String(update.type).startsWith("toolcall_") &&
          update.contentIndex === ends[index].contentIndex).map(update => update.type);
        const expected = ["toolcall_start", ...Array(index === 1 ? 3 : 2).fill("toolcall_delta"), "toolcall_end"];
        assert(Bun.deepEquals(ends[index].toolCall, call) && Bun.deepEquals(sequence, expected),
          JSON.stringify({ end: ends[index], sequence }));
      }
      return "four independent tool streams kept their original IDs, event sequences, and arguments";
    }, batch12Completions);

    // supports-xhigh.test.ts
    for (const [title, providers, model, expected] of [
      ["[#13711] OpenAI GPT-5.5 Pro exposes only medium, high, and xhigh", ["openai"], "gpt-5.5-pro", ["medium", "high", "xhigh"]],
      ["[#13712] OpenRouter GPT-5.5 Pro exposes only medium, high, and xhigh",
        ["openrouter"], "openai/gpt-5.5-pro", ["medium", "high", "xhigh"]],
      ["[#13713] DeepSeek Flash exposes off, low, high, and max",
        ["deepseek"], "deepseek-flash", ["off", "low", "high", "max"]],
      ["[#13714] OpenRouter DeepSeek V4.1 Flash preserves off, low, high, and max",
        ["openrouter"], "deepseek/deepseek-v4.1-flash", ["off", "low", "high", "max"]],
      ["[#13715] OpenCode Go DeepSeek V4.1 Flash preserves low, high, and max",
        ["opencode-go"], "deepseek-v4.1-flash", ["low", "high", "max"]],
      ["[#13716] Moonshot Kimi K2.7 Code excludes off on both endpoints",
        ["moonshotai", "moonshotai-cn"], "kimi-k2.7-code", ["minimal", "low", "medium", "high"]],
      ["[#13717] Moonshot Kimi K3 exposes low, high, and max on both endpoints",
        ["moonshotai", "moonshotai-cn"], "kimi-k3", ["low", "high", "max"]],
      ["[#13718] Kimi Coding K3 exposes low, high, and max", ["kimi-coding"], "k3", ["low", "high", "max"]],
      ["[#13720] OpenCode Grok Build exposes only high", ["opencode"], "grok-build-0.1", ["high"]],
      ["[#13721] OpenRouter DeepSeek V4 Flash exposes off, high, and xhigh",
        ["openrouter"], "deepseek/deepseek-v4-flash", ["off", "high", "xhigh"]],
      ["[#13724] xAI Grok 4.6 exposes low through xhigh", ["xai"], "grok-4.6", ["low", "medium", "high", "xhigh"]],
    ] as const) {
      await runScenario(title, async (env) => {
        for (const provider of providers) {
          writeFileSync(env.modelsJsonPath, vendorProbe(provider).modelsRaw);
          const { levels } = await rpcThinkingCatalog(env, provider, model);
          assert(Bun.deepEquals(levels, expected), JSON.stringify({ provider, model, levels }));
        }
        return "RPC exposed the exact built-in thinking levels in catalog order";
      });
    }

    // max-thinking.test.ts
    for (const [title, model, mapping, requested, clamped, expected] of [
      ["[#12780] Ordinary custom reasoning models clamp max to high", "ordinary-reasoning", {}, "max", "high",
        ["off", "minimal", "low", "medium", "high"]],
      ["[#12781] Custom reasoning models can support max while omitting xhigh", "high-and-max", { xhigh: null, max: "max" },
        "xhigh", "max", ["off", "minimal", "low", "medium", "high", "max"]],
    ] as const) {
      await runScenario(title, async (env) => {
        const { levels, active } = await rpcThinkingCatalog(env, "test", model, requested);
        assert(Bun.deepEquals(levels, expected) && active === clamped, JSON.stringify({ levels, active }));
        return "RPC exposed the expected catalog and clamped the requested startup level";
      }, vendorProbe("test", { api: "openai-completions",
        models: [{ id: model, reasoning: true, contextWindow: 128000, maxTokens: 4096, thinkingLevelMap: mapping }],
      }));
    }

  } finally {
    mock.stop();
  }

  console.log("\n=== mito_ai Live-Binary E2E Summary ===");
  const nameWidth = Math.max(...results.map((r) => r.name.length), 10);
  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    console.log(`  [${status}] ${r.name.padEnd(nameWidth)}  ${String(r.ms).padStart(5)}ms  ${r.detail}`);
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nTotal: ${results.length - failed}/${results.length} passed`);
  if (failed > 0) process.exit(1);
}

function extractFinalText(stdout: string, mode: "json" | "text"): string {
  if (mode === "text") return stdout;
  const events = parseJsonLines(stdout);
  const msgs = assistantMessages(events);
  if (msgs.length === 0) return stdout;
  return messageText(msgs[msgs.length - 1]);
}

async function withChunkedCompletions(
  bin: string,
  env: IsolatedEnv,
  run: (check: (chunks: Uint8Array[], expected: string[], label: string, delayMs?: number) => Promise<void>) => Promise<void>,
) {
  let chunks: Uint8Array[] = [];
  let delayMs = 0;
  let requests = 0;
  let writes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions") {
        return new Response(null, { status: 404 });
      }
      await req.arrayBuffer();
      requests++;
      let index = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (index === chunks.length) {
            controller.close();
            return;
          }
          if (index > 0) {
            if (delayMs > 0) await Bun.sleep(delayMs);
            else await new Promise<void>(resolve => setImmediate(resolve));
          }
          controller.enqueue(chunks[index++]);
          writes++;
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    writeFileSync(env.modelsJsonPath, JSON.stringify(defaultModelsConfig(`http://127.0.0.1:${server.port}`)));
    const rpc = new RpcClient(bin, modelArgs("s5-oai", "mock-model", ["--mode", "rpc"]), env);
    try {
      await run(async (responseChunks, expected, label, frameDelayMs = 0) => {
        const expectedRequests = requests + 1;
        const id = String(expectedRequests);
        rpc.send({ id: `session-${id}`, type: "new_session" });
        const session = await rpc.waitForResponse(`session-${id}`);
        assert(session.success === true, `${label}: ${JSON.stringify(session)}`);

        chunks = responseChunks;
        delayMs = frameDelayMs;
        const previousWrites = writes;
        rpc.send({ id, type: "prompt", message: "Decode SSE" });
        const result = await rpc.waitForResponse(id);
        assert(result.success === true, `${label}: ${JSON.stringify(result)}`);
        await rpc.waitFor(event => event.type === "agent_settled", `${label}: settled turn`);
        assert(requests === expectedRequests && writes - previousWrites === chunks.length,
          `${label}: expected ${chunks.length} writes on one response stream`);

        const deltas: string[] = [];
        while (true) {
          const event = await rpc.waitFor(event => textDeltas([event]) !== "" || assistantMessages([event]).length > 0,
            `${label}: completion event`);
          const message = assistantMessages([event])[0];
          if (message) {
            assert(message.stopReason === "stop" && messageText(message) === expected.join("") && Bun.deepEquals(deltas, expected),
              `${label}: ${JSON.stringify({ deltas, message })}`);
            break;
          }
          deltas.push(textDeltas([event]));
        }
      });
    } finally {
      await rpc.close();
    }
  } finally {
    await server.stop(true);
  }
}

await main();
