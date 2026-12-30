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

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  protocol: "completions" | "responses" | "google" | "unknown";
  path: string;
  method: string;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown>;
  sseChunksSent: number;
  contentChunksSent: number;
}

interface ScenarioResult {
  name: string;
  passed: boolean;
  ms: number;
  detail: string;
}

function parseArgs(argv: string[]): { bin: string; verbose: boolean } {
  let bin = "";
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
  let inFlightCount = 0;
  let abortedCount = 0;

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
        body = JSON.parse(rawBody) as Record<string, unknown>;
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

      const captured: CapturedRequest = {
        protocol,
        path: url.pathname,
        method: req.method,
        headers,
        rawBody,
        body,
        sseChunksSent: 0,
        contentChunksSent: 0,
      };
      requests.push(captured);

      const turn = queue.shift() ?? { text: "mock default response" };

      if (turn.httpStatus !== undefined) {
        const status = turn.httpStatus;
        const errBody = turn.httpBody ?? '{"error":{"message":"mock provider error"}}';
        return new Response(errBody, {
          status,
          headers: {
            "Content-Type": turn.contentType ?? "application/json",
            ...(turn.httpStatus === 429 ? { "Retry-After": "0" } : {}),
          },
        });
      }

      const streamResponse = (
        producer: (
          send: (frame: string) => boolean,
          closed: () => boolean,
          sleep: (ms: number) => Promise<void>,
        ) => Promise<void>,
      ) => {
        inFlightCount++;
        let isClosed = false;
        let abortAccounted = false;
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
              if (!abortAccounted) {
                abortAccounted = true;
                abortedCount++;
              }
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
              inFlightCount = Math.max(0, inFlightCount - 1);
            }
          },
          cancel() {
            if (!abortAccounted) {
              abortAccounted = true;
              abortedCount++;
            }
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
              ...(i === 0 ? { thoughtSignature: "sig_thought_s5" } : {}),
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
              ...(i === 0 ? { thoughtSignature: "sig_fc_s5" } : {}),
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
      abortedCount = 0;
    },
    get inFlightCount() {
      return inFlightCount;
    },
    get abortedCount() {
      return abortedCount;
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
      "s5-responses": {
        name: "S5 Responses Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-responses",
        apiKey: "sk-responses-key",
        models: [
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
            reasoning: true,
            contextWindow: 1048576,
            maxTokens: 8192,
            compat: { thinkingConfig: "budget" },
          },
          {
            id: "gemini-3.5-flash",
            name: "S5 Gemini 3.5 Flash",
            reasoning: true,
            contextWindow: 1048576,
            maxTokens: 8192,
            compat: { thinkingConfig: "level" },
          },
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
    },
  };
}

function createIsolatedEnv(
  origin: string,
  opts: { modelsRaw?: string; settingsRaw?: string } = {},
): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), "mito-ai-e2e-"));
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
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (timedOut) {
    throw new Error(`mito timed out after ${timeoutMs}ms: ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`);
  }
  return { code, stdout, stderr };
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

  async close(): Promise<number> {
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 5_000);
    const code = await this.proc.exited;
    clearTimeout(timer);
    await Promise.race([this.readerPromise, Bun.sleep(200)]);
    return code;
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
      assert(s5All.stdout.includes("s5-google\tgemini-3.5-flash\t1048576\t8192\tyes\tno"), `missing gemini row`);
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
      assert(req2Raw.includes("sig_fc_s5"), `thoughtSignature not replayed: ${req2Raw.slice(0, 900)}`);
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

await main();
