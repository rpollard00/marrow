#!/usr/bin/env bun
/**
 * Black-box live-binary E2E suite for Mito MCP (`pkg/mito_mcp`) and QuickJS-NG codemode (`pkg/mito_codemode`).
 *
 * Usage:
 *   bun scripts/e2e-mito-mcp-codemode.ts --bin /path/to/mito [--verbose]
 *   MITO_BIN=/path/to/mito bun scripts/e2e-mito-mcp-codemode.ts
 *
 * Safety:
 *   - Uses an isolated mkdtemp HOME + PI_CODING_AGENT_DIR + cwd workspace.
 *   - Never touches the developer's home agent config directory.
 *   - Spawns a real stdio MCP test server, a real Streamable HTTP/SSE MCP test server on
 *     127.0.0.1:0, and a loopback OpenAI-compatible SSE mock LLM server.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

interface ToolCallSpec {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface MockTurn {
  text?: string;
  toolCalls?: ToolCallSpec[];
}

interface CapturedRequest {
  body: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
}

interface ScenarioResult {
  name: string;
  passed: boolean;
  ms: number;
  detail: string;
}

interface ToolEnd {
  id: string;
  name: string;
  isError: boolean;
  content: Array<Record<string, unknown>>;
  text: string;
}

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function parseArgs(argv: string[]): { bin: string; verbose: boolean } {
  let bin = process.env.MITO_BIN ?? "";
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin" && i + 1 < argv.length) {
      bin = argv[++i];
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length);
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/e2e-mito-mcp-codemode.ts --bin <path-to-mito> [--verbose]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!bin) {
    const candidates = [
      "/tmp/mito-s3",
      resolve(process.cwd(), "target/release/mito"),
      resolve(process.cwd(), "target/debug/mito"),
    ];
    for (const cand of candidates) {
      if (existsSync(cand)) {
        bin = cand;
        break;
      }
    }
  }
  if (!bin || !existsSync(bin)) {
    throw new Error(`Compiled mito binary not found: "${bin}". Pass --bin <path-to-compiled-mito>.`);
  }
  return { bin: resolve(bin), verbose };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function sseLine(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function createMockLLM() {
  let queue: MockTurn[] = [];
  const requests: CapturedRequest[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models" && req.method === "GET") {
        return Response.json({
          object: "list",
          data: [{ id: "mock-model", object: "model", created: 0, owned_by: "mock" }],
        });
      }
      if (!url.pathname.endsWith("/chat/completions") || req.method !== "POST") {
        return new Response(`Not found: ${url.pathname}`, { status: 404 });
      }
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
      const tools = Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : [];
      requests.push({ body, messages, tools });

      const turn = queue.shift() ?? { text: "mock default response" };
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const finishReason = turn.toolCalls && turn.toolCalls.length > 0 ? "tool_calls" : "stop";
      const baseChunk = (delta: Record<string, unknown>, fr: string | null = null) => ({
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason: fr }],
      });
      const chunks: Uint8Array[] = [];
      chunks.push(sseLine(baseChunk({ role: "assistant" })));
      if (turn.text) {
        const mid = Math.ceil(turn.text.length / 2);
        const parts = turn.text.length > 4 ? [turn.text.slice(0, mid), turn.text.slice(mid)] : [turn.text];
        for (const part of parts) chunks.push(sseLine(baseChunk({ content: part })));
      }
      if (turn.toolCalls && turn.toolCalls.length > 0) {
        for (let idx = 0; idx < turn.toolCalls.length; idx++) {
          const tc = turn.toolCalls[idx];
          chunks.push(
            sseLine(
              baseChunk({
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                  },
                ],
              }),
            ),
          );
        }
      }
      chunks.push(
        sseLine({
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
      chunks.push(new TextEncoder().encode("data: [DONE]\n\n"));
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        },
      );
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    setTurns(turns: MockTurn[]) {
      queue = [...turns];
    },
    reset() {
      queue = [];
      requests.length = 0;
    },
    stop() {
      server.stop(true);
    },
  };
}

interface HttpMcpState {
  authHeaders: Array<{ authorization: string | null; apiKey: string | null }>;
  expireInits: number;
  sseCalls: number;
  statelessSeen: Array<{ method: string; mcpMethod: string | null; mcpName: string | null }>;
  dynCalls: number;
  resumeRequestId: number;
  resumedEventId: string | null;
  oauthRefreshes: number;
  oauthRefresh?: (form: URLSearchParams) => Response;
  oauthInteractiveRequests: number;
  closedWithBearer: string | null;
  changedCatalog: boolean;
}

function testMcpEnvelope(kind: string, id: number, result: unknown) {
  const valid = { jsonrpc: "2.0", id, result };
  switch (kind) {
    case "hybrid": return { ...valid, method: "ping" };
    case "result-and-error": return { ...valid, error: { code: -32603, message: "ambiguous" } };
    case "wrong-id": return { ...valid, id: id + 50 };
    case "version": return { ...valid, jsonrpc: "1.0" };
    case "missing-result": return { jsonrpc: "2.0", id };
    case "string-id": return { ...valid, id: String(id) };
    default: throw new Error(`Unrecognized fixture: ${kind}`);
  }
}

function createHttpMcpServer() {
  const state: HttpMcpState = {
    authHeaders: [],
    expireInits: 0,
    sseCalls: 0,
    statelessSeen: [],
    dynCalls: 0,
    resumeRequestId: 0,
    resumedEventId: null,
    oauthRefreshes: 0,
    oauthInteractiveRequests: 0,
    closedWithBearer: null,
    changedCatalog: false,
  };

  const jsonReply = (msg: any, result: unknown, extraHeaders: Record<string, string> = {}) =>
    Response.json({ jsonrpc: "2.0", id: msg.id, result }, { headers: extraHeaders });

  const sseReply = (msg: any, result: unknown, extraHeaders: Record<string, string> = {}) => {
    const enc = new TextEncoder();
    const notif = `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: 1, progress: 1, total: 2 },
    })}\n\n`;
    const ev = `event: message\nid: ev-${state.sseCalls}\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(notif));
          controller.enqueue(enc.encode(ev));
          controller.close();
        },
      }),
      {
        headers: {
          "Content-Type": "text/event-stream",
          ...extraHeaders,
        },
      },
    );
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/mcp-resume") {
        state.resumedEventId = req.headers.get("last-event-id");
        if (state.resumedEventId !== "checkpoint" || req.headers.get("mcp-session-id") !== "resume-session") {
          return new Response("wrong resumption headers", { status: 400 });
        }
        return sseReply({ id: state.resumeRequestId }, { content: [{ type: "text", text: "RESUMED" }] });
      }
      if (req.method === "DELETE" && url.pathname === "/mcp-auth") {
        state.closedWithBearer = req.headers.get("authorization");
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/register" || url.pathname === "/authorize") {
        state.oauthInteractiveRequests++;
        return new Response(null, { status: 404 });
      }
      if (req.method === "POST" && url.pathname === "/oauth/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== "refresh-fixture") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        state.oauthRefreshes++;
        if (state.oauthRefresh) return state.oauthRefresh(form);
        return Response.json({ access_token: "e2e-token", token_type: "Bearer", refresh_token: "rotated-fixture", expires_in: 3600 });
      }
      if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
      let msg: any;
      try {
        msg = await req.json();
      } catch {
        return new Response("bad json", { status: 400 });
      }
      if (!msg || typeof msg !== "object" || !("id" in msg)) {
        return new Response(null, { status: 202 });
      }

      const replyJson = (result: unknown, headers: Record<string, string> = {}) =>
        jsonReply(msg, result, headers);

      if (url.pathname === "/mcp-list-change") {
        if (msg.method === "initialize") return replyJson({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } } });
        if (msg.method === "tools/list") {
          return replyJson({ tools: [{
            name: state.changedCatalog ? "replacement" : "original", inputSchema: { type: "object", properties: {} },
          }] });
        }
        state.changedCatalog = true;
        return new Response([
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }),
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "changed" }] } }),
        ].map(data => `data: ${data}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.pathname === "/mcp-timeout") {
        const stage = url.searchParams.get("stage");
        if (stage === msg.method) await Bun.sleep(1_500);
        if (msg.method === "initialize") return replyJson({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
        if (msg.method === "tools/list") {
          return replyJson({ tools: [{ name: "deadline", inputSchema: { type: "object", properties: {} } }] });
        }
        return replyJson({ content: [{ type: "text", text: "too late" }] });
      }
      if (url.pathname === "/mcp-resume") {
        if (msg.method === "initialize") {
          return replyJson({ protocolVersion: "2025-06-18", capabilities: { tools: {} } }, {
            "Mcp-Session-Id": "resume-session",
          });
        }
        if (msg.method === "tools/list") {
          return replyJson({ tools: [{ name: "resume", inputSchema: { type: "object", properties: {} } }] });
        }
        state.resumeRequestId = msg.id;
        return new Response("id: checkpoint\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{}}\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      if (url.pathname === "/mcp-body-limit") {
        if (msg.method === "initialize") return replyJson({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
        if (msg.method === "tools/list") {
          return replyJson({ tools: [{ name: "probe", inputSchema: { type: "object", properties: {} } }] });
        }
        const kind = url.searchParams.get("kind");
        if (kind === "error-excerpt") {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("fixture error excerpt: " + "e".repeat(16_384)));
            },
          }), { status: 500 });
        }
        const text = "x".repeat(16_777_216);
        if (kind === "unfinished-sse") {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: " + text));
            },
          }), { headers: { "Content-Type": "text/event-stream" } });
        }
        return replyJson({ content: [{ type: "text", text }] });
      }

      if (url.pathname === "/mcp-envelope") {
        if (msg.method === "initialize") {
          return replyJson({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
        }
        if (msg.method === "tools/list") {
          return replyJson({
            tools: [{ name: "probe", inputSchema: { type: "object", properties: {} } }],
          });
        }
        const kind = url.searchParams.get("kind")!;
        const envelope = testMcpEnvelope(kind, msg.id, { content: [{ type: "text", text: "fixture reply" }] });
        if (url.searchParams.has("sse")) {
          return new Response(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return Response.json(envelope);
      }

      if (url.pathname === "/mcp" || url.pathname === "/mcp-sse") {
        const isSsePath = url.pathname === "/mcp-sse";
        const reply = (result: unknown, headers: Record<string, string> = {}) =>
          isSsePath ? sseReply(msg, result, headers) : jsonReply(msg, result, headers);
        if (msg.method === "initialize") {
          return reply(
            {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {}, resources: {}, prompts: {} },
              serverInfo: { name: isSsePath ? "http-sse" : "http-test", version: "1.0.0" },
              instructions: "HTTP MCP test server",
            },
            { "Mcp-Session-Id": isSsePath ? "sse-sess-1" : "http-sess-1" },
          );
        }
        if (msg.method === "tools/list") {
          if (isSsePath) {
            return reply({
              tools: [
                {
                  name: "sse_echo",
                  description: "Echo over SSE",
                  inputSchema: {
                    type: "object",
                    properties: { v: { type: "string" } },
                    required: ["v"],
                  },
                },
              ],
            });
          }
          return reply({
            tools: [
              {
                name: "http_echo",
                description: "Echo over HTTP",
                inputSchema: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
              },
              {
                name: "http_fail",
                description: "Fail over HTTP",
                inputSchema: { type: "object", properties: {} },
              },
              {
                name: "http_structured",
                description: "Structured over HTTP",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          });
        }
        if (msg.method === "tools/call") {
          const name = msg.params?.name;
          const args = msg.params?.arguments ?? {};
          if (isSsePath) {
            state.sseCalls++;
            return reply({ content: [{ type: "text", text: `SSE:${String(args.v ?? "")}` }] });
          }
          if (name === "http_echo") {
            return reply({ content: [{ type: "text", text: `HTTP_ECHO:${String(args.v ?? "")}` }] });
          }
          if (name === "http_fail") {
            return reply({ content: [{ type: "text", text: "http boom" }], isError: true });
          }
          if (name === "http_structured") {
            return reply({ content: [], structuredContent: { ok: true, n: 7 } });
          }
          return reply({ content: [{ type: "text", text: `HTTP_UNKNOWN:${String(name)}` }], isError: true });
        }
        if (msg.method === "resources/list") {
          return reply({
            resources: [
              { uri: "docs://http-intro", name: "intro", mimeType: "text/markdown" },
              { uri: "ui://http/viewer", name: "viewer", mimeType: "text/html;profile=mcp-app" },
            ],
          });
        }
        if (msg.method === "resources/templates/list") {
          return reply({ resourceTemplates: [{ uriTemplate: "docs://http/{slug}", name: "page" }] });
        }
        if (msg.method === "resources/read") {
          const uri = String(msg.params?.uri ?? "");
          return reply({ contents: [{ uri, mimeType: "text/plain", text: `HTTP_RESOURCE:${uri}` }] });
        }
        if (msg.method === "prompts/list") {
          return reply({ prompts: [{ name: "http_prompt", description: "HTTP prompt" }] });
        }
        if (msg.method === "prompts/get") {
          const who = msg.params?.arguments?.who ?? "world";
          return reply({
            description: "HTTP prompt",
            messages: [{ role: "user", content: { type: "text", text: `prompt ${String(who)}` } }],
          });
        }
        if (msg.method === "ping") return reply({});
        return Response.json(
          { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${String(msg.method)}` } },
          { status: 200 },
        );
      }

      if (url.pathname === "/mcp-auth") {
        const authorization = req.headers.get("authorization");
        const apiKey = req.headers.get("x-api-key");
        state.authHeaders.push({ authorization, apiKey });
        if (authorization !== "Bearer e2e-token" || apiKey !== "e2e-key") {
          return new Response("unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
          });
        }
        if (msg.method === "initialize") {
          return replyJson(
            {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-auth", version: "1.0.0" },
            },
            { "Mcp-Session-Id": "auth-sess-1" },
          );
        }
        if (msg.method === "tools/list") {
          return replyJson({
            tools: [
              {
                name: "auth_echo",
                description: "Echo with auth",
                inputSchema: { type: "object", properties: { v: { type: "string" } } },
              },
            ],
          });
        }
        if (msg.method === "tools/call") {
          const v = String(msg.params?.arguments?.v ?? "");
          return replyJson({ content: [{ type: "text", text: `AUTH:${v}` }] });
        }
        if (msg.method === "ping") return replyJson({});
        return replyJson({});
      }

      if (url.pathname === "/mcp-expired") {
        if (msg.method === "initialize") {
          state.expireInits++;
          return replyJson(
            {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-expire", version: "1.0.0" },
            },
            { "Mcp-Session-Id": `exp-sess-${state.expireInits}` },
          );
        }
        if (msg.method === "tools/list") {
          return replyJson({
            tools: [
              { name: "exp_tool", description: "Expiry test", inputSchema: { type: "object", properties: {} } },
            ],
          });
        }
        if (msg.method === "tools/call") {
          const sid = req.headers.get("mcp-session-id");
          if (sid !== "exp-sess-2") {
            return new Response("session expired", { status: 404 });
          }
          return replyJson({ content: [{ type: "text", text: "EXP_OK" }] });
        }
        if (msg.method === "ping") return replyJson({});
        return replyJson({});
      }

      if (url.pathname === "/mcp-broken") {
        return new Response("broken upstream", { status: 500 });
      }

      if (url.pathname === "/mcp-dyn") {
        if (msg.method === "initialize") {
          return replyJson(
            {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-dyn", version: "1.0.0" },
            },
            { "Mcp-Session-Id": "dyn-sess-1" },
          );
        }
        if (msg.method === "tools/list") {
          return replyJson({
            tools: [
              {
                name: "dyn_echo",
                description: "Dynamic echo",
                inputSchema: { type: "object", properties: { v: { type: "string" } } },
              },
            ],
          });
        }
        if (msg.method === "tools/call") {
          state.dynCalls++;
          const v = String(msg.params?.arguments?.v ?? "");
          return replyJson({ content: [{ type: "text", text: `DYN:${v}` }] });
        }
        if (msg.method === "ping") return replyJson({});
        return replyJson({});
      }

      if (url.pathname === "/mcp-stateless") {
        state.statelessSeen.push({
          method: String(msg.method ?? ""),
          mcpMethod: req.headers.get("mcp-method"),
          mcpName: req.headers.get("mcp-name"),
        });
        if (msg.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: msg.id, error: { code: -32022, message: "Unsupported protocol version" } },
            { status: 400 },
          );
        }
        if (msg.method === "server/discover") {
          return replyJson({
            supportedVersions: ["2026-07-28"],
            resultType: "complete",
            capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "http-stateless", version: "1.0.0" } },
          });
        }
        const fixture = url.searchParams.get("case");
        const annotated = fixture === "header" || fixture === "refresh-header";
        if (msg.method === "tools/list") {
          const refreshed = state.dynCalls > 0;
          const header = fixture === "refresh-header" && !refreshed ? "old-key" : "fixture-key";
          return replyJson({
            resultType: "complete",
            tools: [{
              name: "sl_echo",
              description: "Stateless echo",
              inputSchema: {
                type: "object",
                properties: { v: { type: "string", ...(annotated ? { "x-mcp-header": header } : {}) } },
              },
            }],
          });
        }
        if (msg.method === "tools/call") {
          const v = String(msg.params?.arguments?.v ?? "");
          if (fixture === "refresh-header" && req.headers.get("mcp-param-old-key")) {
            state.dynCalls++;
            return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32020, message: "stale header" } }, { status: 400 });
          }
          if (annotated) {
            return replyJson({ resultType: "complete", content: [{ type: "text", text: `HEADER:${req.headers.get("mcp-param-fixture-key")}` }] });
          }
          if (fixture === "roots" || fixture === "sampling" || fixture === "never-completes") {
            if (!msg.params?.requestState || fixture === "never-completes") {
              return replyJson({
                resultType: "input_required",
                requestState: "fixture-state",
                inputRequests: { fixture: { method: fixture === "sampling" ? "sampling/createMessage" : "roots/list" } },
              });
            }
            return replyJson({
              resultType: "complete",
              content: [{ type: "text", text: `ROOTS:${JSON.stringify(msg.params.inputResponses?.fixture?.roots)}` }],
            });
          }
          const proto = msg.params?._meta?.["io.modelcontextprotocol/protocolVersion"] ?? "";
          return replyJson({
            resultType: "complete",
            content: [
              {
                type: "text",
                text: `SL:${v}:METHOD=${String(req.headers.get("mcp-method"))}:NAME=${String(req.headers.get("mcp-name"))}:META=${String(proto)}`,
              },
            ],
          });
        }
        return replyJson({ resultType: "complete" });
      }

      return new Response("not found", { status: 404 });
    },
  });

  return {
    port: server.port,
    url: `http://127.0.0.1:${server.port}`,
    state,
    stop() {
      server.stop(true);
    },
  };
}

function createStdioMcpServerScript(root: string): string {
  const scriptPath = join(root, "mcp-stdio-server.js");
  const script = `
const fs = require("node:fs");
const readline = require("node:readline");
const pidFile = process.argv[2] || "";
const logFile = process.argv[3] || "";
const tricky = process.env.E2E_MCP_TRICKY === "1";
if (pidFile) {
  try { fs.writeFileSync(pidFile, String(process.pid)); } catch {}
}
let sawPingReply = false;
let sawUnsupportedReply = false;
let sawMixedReply = false;
let rootUri = null;
let toolsChanged = false;
const stdioCase = process.env.E2E_MCP_CASE;
const stringIds = process.env.E2E_MCP_STRING_IDS === "1";
const legacyVersion = process.env.E2E_MCP_PROTOCOL ?? (process.env.E2E_MCP_LEGACY_VERSION === "1" ? "2025-03-26" : "2025-06-18");
const unsupportedRequest = process.env.E2E_MCP_UNKNOWN_REQUEST === "1";
const stateless = stdioCase?.startsWith("stateless-");
let rejectedInitialize = false;
const TINY_PNG = ${JSON.stringify(TINY_PNG_BASE64)};
function logEntry(entry) {
  if (!logFile) return;
  try { fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n"); } catch {}
}
function send(obj) {
  if (stringIds && typeof obj.id === "number") obj.id = String(obj.id);
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin });
if (stdioCase === "graceful-close" || stdioCase === "term-close" || stdioCase === "escalated-close") {
  const keepAlive = setInterval(() => {}, 1000);
  const stamp = (kind) => logEntry({ kind, at: performance.timeOrigin + performance.now() });
  if (stdioCase === "escalated-close") {
    const descendant = Bun.spawn(["/bin/sh", "-c", "trap '' TERM; exec sleep 30"], {
      stdin: "ignore", stdout: "inherit", stderr: "inherit",
    });
    fs.writeFileSync(pidFile + ".child", String(descendant.pid));
  }
  if (stdioCase === "term-close") {
    process.on("exit", code => logEntry({ kind: "exit", code }));
  }
  process.on("SIGTERM", async () => {
    stamp("term");
    if (stdioCase === "term-close") {
      // Both pipes can fill while the client is waiting for this handler to finish.
      const output = "x".repeat(256 * 1024);
      const flush = stream => new Promise((resolve, reject) => {
        stream.write(output, error => error ? reject(error) : resolve());
      });
      await Promise.all([flush(process.stdout), flush(process.stderr)]);
      clearInterval(keepAlive);
    } else if (stdioCase === "escalated-close") {
      setInterval(() => stamp("still-alive"), 150);
    }
  });
  rl.on("close", () => {
    stamp("stdin-closed");
    if (stdioCase === "graceful-close") {
      setTimeout(() => {
        logEntry({ kind: "flushed" });
        clearInterval(keepAlive);
      }, 50);
    }
  });
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === "srv-mixed") {
    sawMixedReply = true;
    return;
  }
  if (msg.id === "srv-roots") {
    rootUri = msg.result?.roots?.[0]?.uri ?? null;
    return;
  }
  if (msg.id === "srv-ping") {
    sawPingReply = "result" in msg && !("error" in msg) && typeof msg.result === "object" && msg.result !== null;
    return;
  }
  if (msg.id === "srv-unknown") {
    sawUnsupportedReply = msg.error?.code === -32601 && !("result" in msg);
    return;
  }
  if (!("id" in msg)) return;
  if (process.env.E2E_MCP_TRACE === "1") logEntry({ kind: "request", pid: process.pid, method: msg.method, params: msg.params });
  if (stdioCase === "stateless-batch4") {
    if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", tools: [
        { name: "broken", inputSchema: { type: "object", properties: { data: { type: "object", "x-mcp-header": "Data" } } } }
      ] } });
      return;
    }
    if (msg.method === "tools/call") {
      logEntry({ kind: "headerless-call", wire: msg });
      send({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", content: [] } });
      return;
    }
  }
  if (stateless) {
    if (msg.method === "initialize") {
      rejectedInitialize = true;
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32022, message: "Unsupported protocol version" } });
      if (stdioCase === "stateless-exit") process.stdout.write("", () => process.exit(0));
      return;
    }
    if (msg.method === "server/discover") {
      if (rejectedInitialize && stdioCase === "stateless-timeout") return;
      if ((rejectedInitialize && stdioCase === "stateless-refuse") || stdioCase === "stateless-fail") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601,
          message: rejectedInitialize ? "This connection serves the handshake protocol era" : "Restart also failed" } });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: {
        supportedVersions: ["2026-07-28"], resultType: "complete", capabilities: { tools: {} }
      } });
      return;
    }
    if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", tools: [
        { name: "echo", inputSchema: { type: "object", properties: { data: { type: "object", "x-mcp-header": "Data" } } } }
      ] } });
      return;
    }
    if (msg.method === "tools/call") {
      send({ jsonrpc: "2.0", id: msg.id, result: {
        resultType: "complete", content: [{ type: "text", text: "stateless echo" }]
      } });
      return;
    }
  }
  if (msg.method === "initialize") {
    if (tricky) {
      send({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "booting" } });
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: legacyVersion,
        capabilities: stdioCase === "prompts-only" ? { prompts: {} } : { tools: { listChanged: true }, resources: {}, prompts: {} },
        serverInfo: { name: "stdio-test", version: "1.0.0" },
        instructions: "Stdio MCP test server"
      }
    });
    return;
  }
  if (msg.method === "tools/list") {
    if (stdioCase === "prompts-only") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "tools are unavailable" } });
      return;
    }
    if (stdioCase === "schemas") {
      const tools = [
        ["empty", {}],
        ["object", { type: "object" }],
        ["keywords", { type: "object", properties: { "a.b-c_1": { type: "string" } }, required: ["a.b-c_1"], additionalProperties: false }],
        ["definitions", { properties: { a: {} }, $defs: { x: {} } }],
        ["data", { properties: { op: { enum: ["$gt"], default: { $gt: 1 } } } }],
        ["bad_root", { properties: { $vectorSearch: {} } }],
        ["bad_nested", { properties: { filter: { properties: { "StartTime<": {} } } } }],
        ["bad_def", { properties: {}, $defs: { x: { properties: { "a b": {} } } } }],
        ["bad_length", { properties: { ["x".repeat(65)]: {} } }],
      ].map(([name, inputSchema]) => ({ name, inputSchema }));
      send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
      return;
    }
    if (stdioCase === "list-change") {
      send({ jsonrpc: "2.0", id: msg.id, result: {
        tools: [{ name: toolsChanged ? "replacement" : "original", inputSchema: { type: "object", properties: {} } }]
      } });
      return;
    }
    if (stdioCase === "roots") send({ jsonrpc: "2.0", id: "srv-roots", method: "roots/list" });
    if (stdioCase === "hybrid") send({ jsonrpc: "2.0", id: "srv-mixed", method: "ping", result: {} });
    if (stdioCase === "wrong-id") send({ jsonrpc: "2.0", id: msg.id + 50, result: { tools: [] } });
    if (stdioCase === "invalid-json") process.stdout.write("not a JSON frame\\n");
    if (stdioCase === "missing-result") send({ jsonrpc: "2.0", id: msg.id });
    if (unsupportedRequest) send({jsonrpc: "2.0", id: "srv-unknown", method: "sampling/createMessage"});
    if (tricky) {
      send({ jsonrpc: "2.0", id: "srv-ping", method: "ping", params: {} });
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} });
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo input text",
            inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
          },
          { name: "fail_tool", description: "Always fails", inputSchema: { type: "object", properties: {} } },
          { name: "shot", description: "Returns an image", inputSchema: { type: "object", properties: {} } },
          { name: "structured_only", description: "Structured only result", inputSchema: { type: "object", properties: {} } },
          { name: "schema_less", description: "Schema without type/properties", inputSchema: {} },
          {
            name: "args_echo",
            description: "Echo JSON arguments",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string" },
                n: { type: "number" },
                b: { type: "boolean" },
                nested: { type: "object" },
                unicode: { type: "string" }
              }
            }
          },
          { name: "env_echo", description: "Echo env", inputSchema: { type: "object", properties: {} } },
          { name: "secret_tool", description: "Filtered tool", inputSchema: { type: "object", properties: {} } },
          { name: "hidden_ok", description: "Succeeds if erroneously called", inputSchema: { type: "object", properties: {} } },
          {
            name: "bad_schema",
            description: "Non-declarable property name",
            inputSchema: { type: "object", properties: { "$bad": { type: "string" } } }
          },
          { name: "big_output", description: "Returns >2000 lines / >50KB", inputSchema: { type: "object", properties: {} } },
          { name: "empty_error", description: "Returns isError:true with empty content:[]", inputSchema: { type: "object", properties: {} } },
          { name: "huge_structured", description: "Returns >30KB structuredContent with empty content:[]", inputSchema: { type: "object", properties: {} } }
        ]
      }
    });
    return;
  }
  if (msg.method === "tools/call") {
    if (stdioCase === "list-change") {
      toolsChanged = true;
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} });
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "changed" }] } });
      return;
    }
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (stdioCase === "chunked-frame" || stdioCase === "mixed-frames") {
      const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: "ECHO:" + args.text }] } });
      const delayed = (bytes, next) => process.stdout.write(bytes, () => setTimeout(next, 10));
      if (stdioCase === "chunked-frame") {
        const bytes = Buffer.from(reply);
        let offset = 0;
        function writeChunk() {
          if (offset === bytes.length) {
            process.stdout.write("\\n");
            return;
          }
          const part = bytes.subarray(offset, offset + 2048);
          offset += part.length;
          process.stdout.write(part, writeChunk);
        }
        writeChunk();
      } else {
        const notice = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message",
          params: { level: "info", data: "ready" } });
        const bytes = Buffer.from("\\r\\n" + notice + "\\r\\n" + notice + "\\r\\n" + reply + "\\r\\n");
        const split = bytes.indexOf(Buffer.from("é")) + 1;
        delayed(bytes.subarray(0, split), () => {
          delayed(bytes.subarray(split, bytes.length - 1), () => process.stdout.write("\\n"));
        });
      }
      return;
    }
    if (stdioCase === "missing-newline") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: "unterminated result" }] } }), () => process.exit(0));
      return;
    }
    if (stdioCase === "oversized") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: "X".repeat(16 * 1024 * 1024) }] } }) + "\\n");
    }
    logEntry({ kind: "call", name, args });
    if (tricky) {
      send({ jsonrpc: "2.0", id: "srv-ping2", method: "ping", params: {} });
    }
    let result;
    if (name === "echo") result = { content: [{ type: "text", text: "ECHO:" + String(args.text ?? "") }] };
    else if (name === "fail_tool") result = { content: [{ type: "text", text: "boom from tool" }], isError: true };
    else if (name === "shot") result = { content: [{ type: "image", data: TINY_PNG, mimeType: "image/png" }] };
    else if (name === "structured_only") {
      if (stdioCase === "structured-values") result = { content: [], structuredContent: args.value };
      else if (stdioCase === "structured-missing") result = args.invalid
        ? { content: "not a list" }
        : { structuredContent: { ok: true } };
      else result = { content: [], structuredContent: { hits: ["alpha", "beta"], count: 2 } };
    }
    else if (name === "schema_less") result = { content: [{ type: "text", text: "SCHEMA_LESS_OK" }] };
    else if (name === "args_echo") result = { content: [{ type: "text", text: JSON.stringify(args) }] };
    else if (name === "env_echo") {
      result = {
        content: [{
          type: "text",
          text: "ENV=" + String(process.env.E2E_MCP_SECRET ?? "") +
            " PATH_OK=" + String(Boolean(process.env.PATH)) +
            " PING=" + String(sawPingReply) +
            " UNKNOWN=" + String(sawUnsupportedReply) +
            " MIXED_REPLY=" + String(sawMixedReply) +
            " ROOT_URI=" + String(rootUri) +
            " RESUME_TOKEN_PRESENT=" + String("OSC7577_TOKEN" in process.env)
        }]
      };
    }
    else if (name === "secret_tool") result = { content: [{ type: "text", text: "SECRET" }] };
    else if (name === "hidden_ok") result = { content: [{ type: "text", text: "HIDDEN_EXECUTED" }] };
    else if (name === "bad_schema") result = { content: [{ type: "text", text: "BAD_SCHEMA_OK" }] };
    else if (name === "big_output") {
      const lines = [];
      for (let i = 1; i <= 2500; i++) lines.push("line " + i + ": xxxxxxxxxxxxxxxxxxxxxxxx");
      const text = stdioCase === "utf8-output" ? "a" + "é".repeat(20_000) + "end"
        : stdioCase === "limit-output" ? "x".repeat(20 * 1024) : lines.join("\\n");
      result = { content: [{ type: "text", text }] };
      if (stdioCase === "limit-output") result.content.push({ type: "image", data: TINY_PNG, mimeType: "image/png" });
    }
    else if (name === "empty_error") result = { content: [], isError: true };
    else if (name === "huge_structured") result = { content: [], structuredContent: { blob: "S".repeat(30000) } };
    else result = { content: [{ type: "text", text: "unknown tool " + String(name) }], isError: true };
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }
  if (msg.method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        resources: [
          { uri: "docs://intro", name: "intro", mimeType: "text/markdown" },
          { uri: "ui://docs/viewer", name: "viewer", mimeType: "text/html;profile=mcp-app" }
        ]
      }
    });
    return;
  }
  if (msg.method === "resources/templates/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { resourceTemplates: [{ uriTemplate: "docs://pages/{slug}", name: "page" }] }
    });
    return;
  }
  if (msg.method === "resources/read") {
    const uri = (msg.params && msg.params.uri) || "";
    if (uri === "docs://unknown") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "fixture resource missing" } });
      return;
    }
    if (uri === "docs://image") {
      send({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri, mimeType: "image/png", blob: TINY_PNG }] } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { contents: [{ uri, mimeType: "text/markdown", text: "# " + uri }] }
    });
    return;
  }
  if (msg.method === "prompts/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { prompts: [{ name: "greet", description: "Greet prompt" }] }
    });
    return;
  }
  if (msg.method === "prompts/get") {
    const who = (msg.params && msg.params.arguments && msg.params.arguments.who) || "world";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        description: "Greet prompt",
        messages: [{ role: "user", content: { type: "text", text: "hi " + String(who) } }]
      }
    });
    return;
  }
  if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

interface IsolatedEnv {
  root: string;
  home: string;
  agentDir: string;
  cwd: string;
  env: Record<string, string>;
  cleanup: () => void;
}

function createIsolatedEnv(baseUrl: string, extraEnv: Record<string, string> = {}): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), "mito-s3-e2e-"));
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const cwd = join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          local: {
            baseUrl,
            api: "openai-completions",
            apiKey: "test-key",
            models: [
              {
                id: "mock-model",
                name: "Mock Loopback Model",
                reasoning: true,
                contextWindow: 128000,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    TERM: "xterm-256color",
    NO_COLOR: "1",
    ...extraEnv,
  };
  return {
    root,
    home,
    agentDir,
    cwd,
    env,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function writeMcpConfig(env: IsolatedEnv, config: unknown) {
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify(config, null, 2), "utf8");
}

function modelFlags(baseUrl: string, extra: string[] = []): string[] {
  return [
    "--provider",
    "local",
    "--api",
    "openai-completions",
    "--base-url",
    baseUrl,
    "--model",
    "mock-model",
    "--api-key",
    "test-key",
    "--no-extensions",
    ...extra,
  ];
}

async function stopFixtureProcess(proc: Pick<ReturnType<typeof Bun.spawn>, "exitCode" | "signalCode" | "kill" | "exited">) {
  const alive = () => proc.exitCode === null && proc.signalCode === null;
  if (alive()) {
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, Bun.sleep(1000)]);
    if (alive()) proc.kill("SIGKILL");
  }
  await proc.exited;
}

async function runMito(
  bin: string,
  args: string[],
  env: IsolatedEnv,
  timeoutMs = 20_000,
): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  const proc = Bun.spawn([bin, ...args], {
    cwd: env.cwd,
    env: env.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`mito timed out after ${timeoutMs}ms: ${args.join(" ")}`)), timeoutMs);
    });
    const [stdout, stderr, code] = await Promise.race([done, deadline]);
    return { code, stdout, stderr, ms: Math.round(performance.now() - t0) };
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await Promise.race([proc.exited, Bun.sleep(1000)]);
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill("SIGKILL"); } catch {}
      await Promise.race([proc.exited.catch(() => {}), Bun.sleep(2000)]);
    }
    await proc.exited;
  }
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

function collectToolEnds(events: Array<Record<string, unknown>>): Map<string, ToolEnd> {
  const map = new Map<string, ToolEnd>();
  for (const ev of events) {
    if (ev.type !== "tool_execution_end") continue;
    const result = ev.result as { content?: Array<Record<string, unknown>> } | undefined;
    const content = Array.isArray(result?.content) ? result!.content! : [];
    const text = content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n");
    map.set(String(ev.toolCallId ?? ""), {
      id: String(ev.toolCallId ?? ""),
      name: String(ev.toolName ?? ""),
      isError: ev.isError === true,
      content,
      text,
    });
  }
  return map;
}

function toolDefMap(req: CapturedRequest): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const raw of req.tools) {
    const fn = raw.function as Record<string, unknown> | undefined;
    const def = (fn ?? raw) as Record<string, unknown>;
    const name = typeof def.name === "string" ? def.name : "";
    if (name) {
      assert(!map.has(name), `duplicate tool name on wire: ${name}`);
      map.set(name, def);
    }
  }
  return map;
}

function findToolResultMessage(
  messages: Array<Record<string, unknown>>,
  toolCallId: string,
): Record<string, unknown> | undefined {
  for (const m of messages) {
    if (m.role === "tool" && m.tool_call_id === toolCallId) return m;
  }
  return undefined;
}

function toolResultText(msg: Record<string, unknown> | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return (msg.content as Array<Record<string, unknown>>)
      .map((c) => (typeof c?.text === "string" ? c.text : ""))
      .join("\n");
  }
  return "";
}

function parseCodeModeEnvelope(end: ToolEnd | undefined): Record<string, any> {
  assert(end !== undefined, "missing code_mode tool result");
  const parsed = JSON.parse(end.text) as Record<string, any>;
  return parsed;
}

function waitDead(pid: number, timeoutMs = 1500, allowZombie = false): boolean {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    try {
      process.kill(pid, 0);
      if (allowZombie) {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) return true;
      }
    } catch {
      return true;
    }
    Bun.sleepSync(25);
  }
  return false;
}

// Stdio fixtures are children of mito, which normally reaps them on shutdown.
async function reapFixturePid(pid: number) {
  assert(Number.isSafeInteger(pid) && pid > 1, `invalid stdio fixture PID ${pid}`);
  const signal = (sig: NodeJS.Signals | 0) => {
    try {
      process.kill(pid, sig);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  };
  if (!signal("SIGTERM")) return;
  for (let attempt = 0; attempt < 40 && signal(0); attempt++) await Bun.sleep(25);
  if (!signal("SIGKILL")) return;
  for (let attempt = 0; attempt < 80 && signal(0); attempt++) await Bun.sleep(25);
  assert(!signal(0), `stdio fixture process ${pid} was not reaped`);
}

async function main() {
  const { bin, verbose } = parseArgs(process.argv.slice(2));
  const mock = createMockLLM();
  const httpMcp = createHttpMcpServer();
  const results: ScenarioResult[] = [];

  const runScenario = async (name: string, fn: (env: IsolatedEnv) => Promise<string>) => {
    const t0 = performance.now();
    const env = createIsolatedEnv(mock.baseUrl);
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

  const runJson = async (
    env: IsolatedEnv,
    extraFlags: string[],
    timeoutMs = 20_000,
  ) => {
    const reqBefore = mock.requests.length;
    const res = await runMito(
      bin,
      [...modelFlags(mock.baseUrl, extraFlags), "--mode", "json", "--no-session", "Run"],
      env,
      timeoutMs,
    );
    const events = parseJsonLines(res.stdout);
    return {
      ...res,
      events,
      ends: collectToolEnds(events),
      reqs: mock.requests.slice(reqBefore),
    };
  };

  try {
    // 1. Live stdio MCP discovery → tool definitions in LLM request + normalized schema
    await runScenario("1. stdio MCP discovery in LLM tool definitions", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: { command: process.execPath, args: [server], exposure: "direct" },
        },
      });
      mock.setTurns([{ text: "ok" }]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.reqs.length === 1, `expected 1 LLM request, got ${res.reqs.length}`);
      const defs = toolDefMap(res.reqs[0]);
      for (const name of [
        "mcp__demo__echo",
        "mcp__demo__fail_tool",
        "mcp__demo__shot",
        "mcp__demo__structured_only",
        "mcp__demo__schema_less",
        "mcp__demo__args_echo",
        "mcp__demo__env_echo",
      ]) {
        assert(defs.has(name), `missing MCP tool definition ${name}; have ${[...defs.keys()].join(",")}`);
      }
      for (const name of ["mcp_list_servers", "mcp_list_tools", "mcp_call_tool", "read_mcp_resource"]) {
        assert(defs.has(name), `missing MCP plugin tool ${name}`);
      }
      const schemaLess = defs.get("mcp__demo__schema_less")!;
      const params = schemaLess.parameters as Record<string, unknown> | undefined;
      assert(params && params.type === "object", `schema_less missing type object: ${JSON.stringify(schemaLess)}`);
      assert(
        params.properties && typeof params.properties === "object",
        `schema_less missing properties: ${JSON.stringify(params)}`,
      );
      return `${defs.size} tool defs incl mcp__demo__* + normalized schema_less`;
    });

    // 2. Live stdio MCP tool call → result returned to LLM + invocation log
    await runScenario("2. stdio MCP echo tool call round-trip", async (env) => {
      const logFile = join(env.root, "stdio-calls.log");
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: { command: process.execPath, args: [server, "", logFile], exposure: "direct" },
        },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_echo", name: "mcp__demo__echo", args: { text: "hello" } }] },
        { text: "DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.reqs.length === 2, `expected 2 LLM requests, got ${res.reqs.length}`);
      const end = res.ends.get("tc_echo");
      assert(end !== undefined, "missing tool_execution_end for tc_echo");
      assert(!end.isError, `echo tool returned error: ${end.text}`);
      assert(end.text === "ECHO:hello", `unexpected echo result: ${JSON.stringify(end.text)}`);
      const toolMsg = findToolResultMessage(res.reqs[1].messages, "tc_echo");
      assert(toolResultText(toolMsg).includes("ECHO:hello"), "LLM follow-up missing echo tool result");
      const log = readFileSync(logFile, "utf8");
      assert(log.includes('"name":"echo"') && log.includes('"text":"hello"'), `stdio server log missing call: ${log}`);
      return "tool def → stdio call → ECHO:hello → LLM tool result";
    });

    // 3. Live stdio MCP isError tool handling
    await runScenario("3. stdio MCP isError tool result", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: { demo: { command: process.execPath, args: [server], exposure: "direct" } },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_fail", name: "mcp__demo__fail_tool", args: {} }] },
        { text: "FAIL_HANDLED" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_fail");
      assert(end !== undefined && end.isError, `expected isError=true, got ${JSON.stringify(end)}`);
      assert(end.text.includes("boom from tool"), `missing error text: ${end.text}`);
      const toolMsg = findToolResultMessage(res.reqs[1].messages, "tc_fail");
      assert(toolMsg !== undefined, "LLM follow-up missing failed tool result message");
      return `isError=true, text=${JSON.stringify(end.text)}`;
    });

    // 4. Live stdio MCP image content passthrough
    await runScenario("4. stdio MCP image content block", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: { demo: { command: process.execPath, args: [server], exposure: "direct" } },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_shot", name: "mcp__demo__shot", args: {} }] },
        { text: "IMAGE_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_shot");
      assert(end !== undefined && !end.isError, `shot failed: ${JSON.stringify(end)}`);
      const img = end.content.find((b) => b.type === "image");
      assert(img !== undefined, `missing image block: ${JSON.stringify(end.content)}`);
      assert(img.data === TINY_PNG_BASE64, "image base64 mismatch");
      assert(img.mimeType === "image/png", `image mime mismatch: ${String(img.mimeType)}`);
      return `image/png ${TINY_PNG_BASE64.length} base64 chars`;
    });

    // 5. Live stdio MCP structuredContent fallback when content is empty
    await runScenario("5. stdio MCP structuredContent fallback", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: { demo: { command: process.execPath, args: [server], exposure: "direct" } },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_struct", name: "mcp__demo__structured_only", args: {} }] },
        { text: "STRUCT_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_struct");
      assert(end !== undefined && !end.isError, `structured_only failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("hits") && end.text.includes("alpha"), `missing structured JSON: ${end.text}`);
      return `structured fallback text len=${end.text.length}`;
    });

    // 6. Live stdio MCP nested JSON argument marshaling
    await runScenario("6. stdio MCP JSON argument marshaling", async (env) => {
      const logFile = join(env.root, "stdio-args.log");
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: { command: process.execPath, args: [server, "", logFile], exposure: "direct" },
        },
      });
      const payload = {
        text: "x",
        n: 42,
        b: true,
        nested: { k: [1, 2] },
        unicode: "café",
      };
      mock.setTurns([
        { toolCalls: [{ id: "tc_args", name: "mcp__demo__args_echo", args: payload }] },
        { text: "ARGS_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_args");
      assert(end !== undefined && !end.isError, `args_echo failed: ${JSON.stringify(end)}`);
      const echoed = JSON.parse(end.text) as Record<string, unknown>;
      assert(echoed.text === "x" && echoed.n === 42 && echoed.b === true, `echo mismatch: ${end.text}`);
      assert(JSON.stringify(echoed.nested) === JSON.stringify({ k: [1, 2] }), `nested mismatch: ${end.text}`);
      assert(echoed.unicode === "café", `unicode mismatch: ${end.text}`);
      const log = readFileSync(logFile, "utf8");
      assert(log.includes('"n":42') && log.includes('"café"'), `server log mismatch: ${log}`);
      return "nested JSON args preserved";
    });

    // 7. Live stdio MCP env var expansion + parent PATH preservation
    await runScenario("7. stdio MCP env expansion and merged environment", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeFileSync(
        join(env.agentDir, "mcp.json"),
        `{
          "mcpServers": {
            "demo": {
              "command": ${JSON.stringify(process.execPath)},
              "args": [${JSON.stringify(server)}],
              "exposure": "direct",
              "env": { "E2E_MCP_SECRET": "\${E2E_MCP_SECRET}" }
            }
          }
        }`,
        "utf8",
      );
      env.env.E2E_MCP_SECRET = "secret-42";
      mock.setTurns([
        { toolCalls: [{ id: "tc_env", name: "mcp__demo__env_echo", args: {} }] },
        { text: "ENV_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_env");
      assert(end !== undefined && !end.isError, `env_echo failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("ENV=secret-42"), `env var not expanded: ${end.text}`);
      assert(end.text.includes("PATH_OK=true"), `parent PATH lost: ${end.text}`);
      return end.text;
    });

    // 8. Live stdio MCP child process teardown on mito exit
    await runScenario("8. stdio MCP child process teardown", async (env) => {
      const pidFile = join(env.root, "stdio.pid");
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: { command: process.execPath, args: [server, pidFile], exposure: "direct" },
        },
      });
      mock.setTurns([{ text: "ok" }]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(existsSync(pidFile), "stdio server did not record its PID");
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      assert(Number.isFinite(pid) && pid > 0, `invalid PID ${pid}`);
      assert(waitDead(pid, 2000), `stdio MCP child PID ${pid} still alive after mito exit`);
      return `child pid ${pid} terminated`;
    });

    // 9. Broken stdio MCP server isolation (healthy server still works)
    await runScenario("9. broken stdio MCP server isolation", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          broken: { command: "/nonexistent/mcp-binary", args: [], exposure: "direct" },
          demo: { command: process.execPath, args: [server], exposure: "direct" },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            { id: "tc_ok", name: "mcp__demo__echo", args: { text: "alive" } },
            { id: "tc_servers", name: "mcp_list_servers", args: {} },
          ],
        },
        { text: "ISO_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const okEnd = res.ends.get("tc_ok");
      assert(okEnd !== undefined && !okEnd.isError && okEnd.text === "ECHO:alive", `healthy call failed: ${JSON.stringify(okEnd)}`);
      const srvEnd = res.ends.get("tc_servers");
      assert(srvEnd !== undefined && !srvEnd.isError, `mcp_list_servers failed: ${JSON.stringify(srvEnd)}`);
      const servers = JSON.parse(srvEnd.text) as Array<Record<string, unknown>>;
      const demo = servers.find((s) => s.name === "demo");
      const broken = servers.find((s) => s.name === "broken");
      assert(demo?.status === "connected", `demo not connected: ${srvEnd.text}`);
      assert(broken?.status === "error", `broken not reported as error: ${srvEnd.text}`);
      return `demo connected (3 tools), broken error isolated`;
    });

    // 10. Stdio server→client ping request + notifications while listing/calling
    await runScenario("10. stdio MCP server request reply + notifications", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server],
            exposure: "direct",
            env: { E2E_MCP_TRICKY: "1" },
          },
        },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_ping", name: "mcp__demo__env_echo", args: {} }] },
        { text: "PING_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_ping");
      assert(end !== undefined && !end.isError, `tricky tool failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("PING=true"), `client did not answer server ping: ${end.text}`);
      return end.text;
    });

    // 11. --mcp-config extra config file server
    await runScenario("11. --mcp-config extra stdio server", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      const extraCfg = join(env.root, "extra-mcp.json");
      writeFileSync(
        extraCfg,
        JSON.stringify({
          mcpServers: {
            extra: {
              command: process.execPath,
              args: [server],
              exposure: "direct",
              env: { E2E_MCP_SECRET: "from-extra" },
            },
          },
        }),
        "utf8",
      );
      mock.setTurns([
        { toolCalls: [{ id: "tc_extra", name: "mcp__extra__env_echo", args: {} }] },
        { text: "EXTRA_DONE" },
      ]);
      const res = await runJson(env, ["--mcp-config", extraCfg]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_extra");
      assert(end !== undefined && !end.isError, `extra server tool failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("ENV=from-extra"), `extra config env missing: ${end.text}`);
      return "--mcp-config server connected and called";
    });

    // 12. Disabled MCP server is never spawned
    await runScenario("12. disabled MCP server not started", async (env) => {
      const marker = join(env.root, "should-not-exist.marker");
      writeMcpConfig(env, {
        mcpServers: {
          disabled_one: {
            command: process.execPath,
            args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`],
            enabled: false,
            exposure: "direct",
          },
        },
      });
      mock.setTurns([{ text: "ok" }]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(![...defs.keys()].some((n) => n.startsWith("mcp__disabled_one__")), "disabled server exposed tools");
      assert(!existsSync(marker), "disabled MCP server was spawned");
      return "enabled:false server absent and never spawned";
    });

    // 13. --no-mcp disables MCP plugin and all MCP tools
    await runScenario("13. --no-mcp disables MCP plugin and tools", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: { demo: { command: process.execPath, args: [server], exposure: "direct" } },
      });
      mock.setTurns([{ text: "ok" }]);
      const res = await runJson(env, ["--no-mcp"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(![...defs.keys()].some((n) => n.startsWith("mcp__")), "--no-mcp still exposed MCP tools");
      assert(!defs.has("mcp_list_servers"), "--no-mcp still exposed MCP plugin tool");
      return "--no-mcp hid all mcp__ tools and plugin tools";
    });

    // 14. MCP exposure filtering: hidden toolExposure + disabledTools + allowedTools
    await runScenario("14. MCP exposure/tool filtering", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      const logFile = join(env.root, "filtered-calls.jsonl");
      writeMcpConfig(env, {
        mcpServers: {
          filtered: {
            command: process.execPath,
            args: [server, "", logFile],
            exposure: "direct",
            allowedTools: ["echo", "hidden_ok", "secret_tool"],
            disabledTools: ["secret_tool"],
            toolExposure: { hidden_ok: "hidden" },
          },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            { id: "tc_hidden", name: "mcp__filtered__hidden_ok", args: {} },
            { id: "tc_disabled", name: "mcp__filtered__secret_tool", args: {} },
            { id: "tc_visible", name: "mcp__filtered__echo", args: { text: "ok" } },
          ],
        },
        { text: "FILTER_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(defs.has("mcp__filtered__echo"), "allowed echo tool missing");
      assert(!defs.has("mcp__filtered__hidden_ok"), "hidden hidden_ok leaked into tool defs");
      assert(!defs.has("mcp__filtered__secret_tool"), "disabled secret_tool leaked into tool defs");
      assert(!defs.has("mcp__filtered__shot"), "unlisted shot tool leaked past allowedTools");
      const hiddenEnd = res.ends.get("tc_hidden");
      const disabledEnd = res.ends.get("tc_disabled");
      const visibleEnd = res.ends.get("tc_visible");
      assert(hiddenEnd !== undefined && hiddenEnd.isError, "hidden tool call should be rejected");
      assert(!hiddenEnd.text.includes("HIDDEN_EXECUTED"), `hidden tool actually executed: ${hiddenEnd.text}`);
      assert(disabledEnd !== undefined && disabledEnd.isError, "disabled tool call should be rejected");
      assert(visibleEnd !== undefined && !visibleEnd.isError && visibleEnd.text === "ECHO:ok", "allowed tool failed");
      const calls = existsSync(logFile)
        ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];
      const hiddenCalls = calls.filter((c) => c.name === "hidden_ok").length;
      const disabledCalls = calls.filter((c) => c.name === "secret_tool").length;
      const echoCalls = calls.filter((c) => c.name === "echo").length;
      assert(hiddenCalls === 0, `hidden_ok reached MCP server ${hiddenCalls} times`);
      assert(disabledCalls === 0, `secret_tool reached MCP server ${disabledCalls} times`);
      assert(echoCalls === 1, `expected 1 echo call, got ${echoCalls}`);
      return "allowedTools/disabledTools/toolExposure enforced (server-side hidden_ok calls=0)";
    });

    // 15. Live HTTP MCP discovery + loopback tool call
    await runScenario("15. HTTP MCP discovery and loopback tool call", async (env) => {
      writeMcpConfig(env, {
        mcpServers: {
          web: { url: `${httpMcp.url}/mcp`, exposure: "direct" },
        },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_http", name: "mcp__web__http_echo", args: { v: "hello" } }] },
        { text: "HTTP_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(defs.has("mcp__web__http_echo"), "HTTP MCP tool not declared");
      const end = res.ends.get("tc_http");
      assert(end !== undefined && !end.isError, `HTTP tool failed: ${JSON.stringify(end)}`);
      assert(end.text === "HTTP_ECHO:hello", `unexpected HTTP result: ${end.text}`);
      return "http://127.0.0.1 MCP initialize/list/call verified";
    });

    // 16. HTTP MCP SSE transport response parsing
    await runScenario("16. HTTP MCP SSE stream responses", async (env) => {
      writeMcpConfig(env, {
        mcpServers: {
          sse: { url: `${httpMcp.url}/mcp-sse`, exposure: "direct" },
        },
      });
      const beforeCalls = httpMcp.state.sseCalls;
      mock.setTurns([
        { toolCalls: [{ id: "tc_sse", name: "mcp__sse__sse_echo", args: { v: "abc" } }] },
        { text: "SSE_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_sse");
      assert(end !== undefined && !end.isError, `SSE tool failed: ${JSON.stringify(end)}`);
      assert(end.text === "SSE:abc", `unexpected SSE result: ${end.text}`);
      assert(httpMcp.state.sseCalls > beforeCalls, "SSE endpoint was not called");
      return "event-stream notification + response parsed";
    });

    // 17. HTTP MCP custom headers + bearer env expansion
    await runScenario("17. HTTP MCP env-expanded auth headers", async (env) => {
      writeMcpConfig(
        env,
        JSON.parse(
          `{
            "mcpServers": {
              "auth": {
                "url": ${JSON.stringify(`${httpMcp.url}/mcp-auth`)},
                "headers": {
                  "Authorization": "Bearer \${E2E_MCP_TOKEN}",
                  "X-API-Key": "\${E2E_MCP_KEY}"
                },
                "exposure": "direct"
              }
            }
          }`,
        ),
      );
      env.env.E2E_MCP_TOKEN = "e2e-token";
      env.env.E2E_MCP_KEY = "e2e-key";
      const before = httpMcp.state.authHeaders.length;
      mock.setTurns([
        { toolCalls: [{ id: "tc_auth", name: "mcp__auth__auth_echo", args: { v: "yes" } }] },
        { text: "AUTH_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_auth");
      assert(end !== undefined && !end.isError, `auth tool failed: ${JSON.stringify(end)}`);
      assert(end.text === "AUTH:yes", `unexpected auth result: ${end.text}`);
      const seen = httpMcp.state.authHeaders.slice(before);
      assert(seen.length > 0, "auth endpoint not contacted");
      assert(
        seen.some((h) => h.authorization === "Bearer e2e-token" && h.apiKey === "e2e-key"),
        `expanded headers not sent: ${JSON.stringify(seen)}`,
      );
      return "Bearer + X-API-Key expanded from env";
    });

    // 18. HTTP MCP session 404 expiry auto re-initialize retry
    await runScenario("18. HTTP MCP 404 session expiry auto-reinit", async (env) => {
      const beforeInits = httpMcp.state.expireInits;
      writeMcpConfig(env, {
        mcpServers: { exp: { url: `${httpMcp.url}/mcp-expired`, exposure: "direct" } },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_exp", name: "mcp__exp__exp_tool", args: {} }] },
        { text: "EXP_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_exp");
      assert(end !== undefined && !end.isError, `expiry retry failed: ${JSON.stringify(end)}`);
      assert(end.text === "EXP_OK", `unexpected expiry result: ${end.text}`);
      assert(httpMcp.state.expireInits - beforeInits >= 2, `expected reinitialize, inits=${httpMcp.state.expireInits - beforeInits}`);
      return `HTTP 404 session expired → re-initialize → retry (${httpMcp.state.expireInits - beforeInits} inits)`;
    });

    // 19. HTTP MCP broken server isolation
    await runScenario("19. broken HTTP MCP server isolation", async (env) => {
      writeMcpConfig(env, {
        mcpServers: {
          broken_http: { url: `${httpMcp.url}/mcp-broken`, exposure: "direct" },
          web: { url: `${httpMcp.url}/mcp`, exposure: "direct" },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            { id: "tc_ok", name: "mcp__web__http_echo", args: { v: "alive" } },
            { id: "tc_list", name: "mcp_list_servers", args: {} },
          ],
        },
        { text: "ISO_HTTP_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const okEnd = res.ends.get("tc_ok");
      assert(okEnd !== undefined && !okEnd.isError && okEnd.text === "HTTP_ECHO:alive", "healthy HTTP server failed");
      const listEnd = res.ends.get("tc_list");
      assert(listEnd !== undefined && !listEnd.isError, "mcp_list_servers failed");
      const servers = JSON.parse(listEnd.text) as Array<Record<string, unknown>>;
      assert(servers.find((s) => s.name === "web")?.status === "connected", "web not connected");
      const broken = servers.find((s) => s.name === "broken_http");
      assert(broken?.status === "error", `broken_http not error: ${listEnd.text}`);
      assert(String(broken.error ?? "").includes("HTTP MCP status 500"), `unexpected error: ${String(broken.error)}`);
      return "HTTP 500 broken server isolated from healthy web server";
    });

    // 20. HTTP MCP stateless 2026-07-28 handshake + headers
    await runScenario("20. HTTP MCP 2026-07-28 stateless negotiation", async (env) => {
      const before = httpMcp.state.statelessSeen.length;
      writeMcpConfig(env, {
        mcpServers: { sl: { url: `${httpMcp.url}/mcp-stateless`, exposure: "direct" } },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_sl", name: "mcp__sl__sl_echo", args: { v: "xyz" } }] },
        { text: "SL_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_sl");
      assert(end !== undefined && !end.isError, `stateless tool failed: ${JSON.stringify(end)}`);
      assert(
        end.text === "SL:xyz:METHOD=tools/call:NAME=sl_echo:META=2026-07-28",
        `stateless headers/meta mismatch: ${end.text}`,
      );
      const seen = httpMcp.state.statelessSeen.slice(before);
      assert(seen.some((s) => s.method === "server/discover"), "server/discover not called");
      assert(seen.some((s) => s.method === "tools/list" && s.mcpMethod === "tools/list"), "tools/list headers missing");
      assert(
        seen.some((s) => s.method === "tools/call" && s.mcpMethod === "tools/call" && s.mcpName === "sl_echo"),
        "tools/call Mcp-Method/Mcp-Name missing",
      );
      return "server/discover + Mcp-Method/Mcp-Name/_meta verified";
    });

    // 21. HTTP MCP resources/list + templates + read (UI resources filtered)
    await runScenario("21. HTTP MCP resources list/read/templates", async (env) => {
      writeMcpConfig(env, {
        mcpServers: { web: { url: `${httpMcp.url}/mcp`, exposure: "direct" } },
      });
      mock.setTurns([
        {
          toolCalls: [
            { id: "tc_res", name: "list_mcp_resources", args: {} },
            { id: "tc_tpl", name: "list_mcp_resource_templates", args: {} },
            { id: "tc_read", name: "read_mcp_resource", args: { server: "web", uri: "docs://http-intro" } },
          ],
        },
        { text: "RES_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const listEnd = res.ends.get("tc_res");
      const tplEnd = res.ends.get("tc_tpl");
      const readEnd = res.ends.get("tc_read");
      assert(listEnd !== undefined && !listEnd.isError, `list_mcp_resources failed: ${JSON.stringify(listEnd)}`);
      assert(listEnd.text.includes("docs://http-intro"), `missing docs resource: ${listEnd.text}`);
      assert(!listEnd.text.includes("ui://http/viewer"), `MCP App UI resource leaked: ${listEnd.text}`);
      assert(tplEnd !== undefined && !tplEnd.isError, `templates failed: ${JSON.stringify(tplEnd)}`);
      assert(tplEnd.text.includes("docs://http/{slug}"), `missing template: ${tplEnd.text}`);
      assert(readEnd !== undefined && !readEnd.isError, `read_mcp_resource failed: ${JSON.stringify(readEnd)}`);
      assert(readEnd.text === "HTTP_RESOURCE:docs://http-intro", `unexpected read result: ${readEnd.text}`);
      return "resources list filtered UI app, templates + read verified";
    });

    // 22. MCP plugin tools lifecycle: list/call/add/remove
    await runScenario("22. MCP plugin tools list/add/call/remove", async (env) => {
      writeMcpConfig(env, {
        mcpServers: { web: { url: `${httpMcp.url}/mcp`, exposure: "direct" } },
      });
      const dynUrl = `${httpMcp.url}/mcp-dyn`;
      mock.setTurns([
        {
          toolCalls: [
            { id: "tc_servers", name: "mcp_list_servers", args: {} },
            { id: "tc_tools", name: "mcp_list_tools", args: { server_name: "web" } },
            { id: "tc_call_web", name: "mcp_call_tool", args: { server_name: "web", tool_name: "http_echo", arguments: { v: "plugin" } } },
            { id: "tc_add", name: "mcp_add_server", args: { name: "dyn", transport: "http", url: dynUrl } },
            { id: "tc_call_dyn", name: "mcp_call_tool", args: { server_name: "dyn", tool_name: "dyn_echo", arguments: { v: "dynamic" } } },
            { id: "tc_remove", name: "mcp_remove_server", args: { name: "dyn" } },
            { id: "tc_gone", name: "mcp_call_tool", args: { server_name: "dyn", tool_name: "dyn_echo", arguments: { v: "after" } } },
          ],
        },
        { text: "PLUGIN_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const servers = JSON.parse(res.ends.get("tc_servers")!.text) as Array<Record<string, unknown>>;
      assert(servers.some((s) => s.name === "web" && s.status === "connected"), "mcp_list_servers missing web");
      const tools = JSON.parse(res.ends.get("tc_tools")!.text) as Array<Record<string, unknown>>;
      assert(tools.some((t) => t.qualifiedName === "mcp__web__http_echo"), "mcp_list_tools missing web tool");
      const callWeb = res.ends.get("tc_call_web")!;
      assert(!callWeb.isError && callWeb.text === "HTTP_ECHO:plugin", `mcp_call_tool mismatch: ${callWeb.text}`);
      const addEnd = res.ends.get("tc_add")!;
      assert(!addEnd.isError && addEnd.text.includes('"added":true') && addEnd.text.includes('"toolCount":1'), `add mismatch: ${addEnd.text}`);
      const callDyn = res.ends.get("tc_call_dyn")!;
      assert(!callDyn.isError && callDyn.text === "DYN:dynamic", `dynamic call mismatch: ${callDyn.text}`);
      const rmEnd = res.ends.get("tc_remove")!;
      assert(!rmEnd.isError && rmEnd.text.includes('"removed":true'), `remove mismatch: ${rmEnd.text}`);
      const gone = res.ends.get("tc_gone")!;
      assert(gone.isError, "removed dynamic server still callable");
      return "list_servers/list_tools/call_tool/add_server/remove_server verified";
    });

    // 23. mito mcp list --json CLI
    await runScenario("23. mito mcp list --json CLI", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: { command: process.execPath, args: [server], exposure: "direct" },
          web: { url: `${httpMcp.url}/mcp`, exposure: "direct" },
        },
      });
      const res = await runMito(bin, ["mcp", "list", "--json"], env, 20_000);
      assert(res.code === 0, `mcp list exited ${res.code}: ${res.stderr}\n${res.stdout}`);
      const parsed = JSON.parse(res.stdout) as { servers?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      const list = Array.isArray(parsed) ? parsed : parsed.servers ?? [];
      assert(Array.isArray(list) && list.length >= 2, `unexpected mcp list JSON: ${res.stdout}`);
      const names = list.map((s) => String(s.name ?? ""));
      assert(names.includes("demo") && names.includes("web"), `missing server names: ${res.stdout}`);
      return `mcp list --json reported ${list.length} servers`;
    });

    await runScenario("MCP CLI #20001 lists tools, states, and configuration errors", async env => {
      const server = createStdioMcpServerScript(env.root);
      const good = { command: process.execPath, args: [server], allowedTools: ["echo"] };
      writeMcpConfig(env, { mcpServers: {
        fixture: good,
        broken: { command: "pi-test-missing-mcp-server" },
        parked: { ...good, enabled: false },
        bad: { args: ["no command"] },
      } });
      const mixed = await runMito(bin, ["mcp", "list"], env);
      assert(mixed.code === 1 && mixed.stdout.includes("fixture: connected, 1 tool (codemode, global)\n  tools: echo"), mixed.stdout);
      assert(mixed.stdout.includes("broken: failed (codemode, global)\n  pi-test-missing-mcp-server")
        && mixed.stdout.includes("failed to spawn MCP server pi-test-missing-mcp-server"), mixed.stdout);
      assert(mixed.stdout.includes("parked: disabled (codemode, global)")
        && mixed.stdout.includes("config error:") && mixed.stdout.includes('server "bad"'), mixed.stdout);
      writeMcpConfig(env, { mcpServers: { fixture: good } });
      const onlyGood = await runMito(bin, ["mcp", "list"], env);
      assert(onlyGood.code === 0, onlyGood.stdout + onlyGood.stderr);
      return "mixed configuration exits 1 and a working server exits 0";
    });

    // 24. autoEnableCodemode from MCP codemode exposure
    await runScenario("24. codemode auto-enabled by MCP codemode exposure", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: { command: process.execPath, args: [server] },
        },
      });
      mock.setTurns([{ text: "ok" }]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(defs.has("codemode"), "codemode tool was not auto-enabled");
      const system = res.reqs[0].messages.find((m) => m.role === "system");
      const sysText = typeof system?.content === "string" ? system.content : JSON.stringify(system?.content ?? "");
      assert(sysText.includes("<codemode>"), "system prompt missing <codemode> section");
      assert(sysText.includes("mcp__demo__echo"), "codemode prompt section missing MCP tool");
      return "autoEnableCodemode default true → codemode tool + section";
    });

    // 25. autoEnableCodemode:false keeps codemode off
    await runScenario("25. autoEnableCodemode false disables codemode", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        autoEnableCodemode: false,
        mcpServers: { demo: { command: process.execPath, args: [server] } },
      });
      mock.setTurns([{ text: "ok" }]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(!defs.has("codemode"), "codemode should not be auto-enabled when autoEnableCodemode=false");
      return "autoEnableCodemode:false kept codemode inactive";
    });

    // 26. codemode tool: multi-tool read/write + console + JSON return
    await runScenario("26. codemode tool local write/read/console/JSON return", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm1",
              name: "codemode",
              args: {
                code: `await tools.write({ path: "note.txt", content: "hello codemode\\nsecond line" });
console.log("step", 1, { ok: true });
const r = await tools.read({ path: "note.txt" });
const content = typeof r === "string" ? r : (r && r.text) || "";
return { content, doubled: [1, 2, 3].map((x) => x * 2), total: 42 };`,
              },
            },
          ],
        },
        { text: "CM_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm1");
      assert(end !== undefined && !end.isError, `codemode failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("Script completed"), `missing completion header: ${end.text}`);
      assert(end.content[0].text === "Script completed\nWall time 0.0 seconds\nOutput:\n" || String(end.content[0].text).startsWith("Script completed\nWall time "), "bad header");
      assert(end.text.includes("hello codemode"), `missing read content: ${end.text}`);
      assert(end.text.includes("\\nsecond line") || end.text.includes("second line"), "missing second line");
      assert(end.text.includes('"doubled":[2,4,6]'), `missing JSON return: ${end.text}`);
      assert(end.text.includes('"total":42'), `missing total: ${end.text}`);
      assert(end.text.includes("<console_output>") && end.text.includes('step 1 {"ok":true}'), `missing console output: ${end.text}`);
      assert(readFileSync(join(env.cwd, "note.txt"), "utf8") === "hello codemode\nsecond line", "file write mismatch");
      return "QuickJS-NG write/read/console/JSON return verified";
    });

    // 27. codemode async/await chaining across multiple local tools
    await runScenario("27. codemode async/await chaining + Promise.all", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm2",
              name: "codemode",
              args: {
                code: `await tools.write({ path: "a.txt", content: "alpha\\nbeta\\n" });
await tools.write({ path: "b.txt", content: "gamma\\n" });
const [a, b] = await Promise.all([
  tools.read({ path: "a.txt" }),
  tools.read({ path: "b.txt" }),
]);
const aText = (typeof a === "string" ? a : (a && a.text) || "").trim();
const bText = (typeof b === "string" ? b : (b && b.text) || "").trim();
const found = await tools.grep({ pattern: "beta", path: "." });
const files = await tools.find({ pattern: "*.txt", path: "." });
const grepText = typeof found === "string" ? found : (found && found.text) || "";
const findText = typeof files === "string" ? files : (files && files.text) || "";
return { a: aText, b: bText, grep: grepText.includes("beta"), hasA: findText.includes("a.txt"), hasB: findText.includes("b.txt") };`,
              },
            },
          ],
        },
        { text: "CHAIN_DONE" },
      ]);
      const res = await runJson(env, ["--codemode", "--tools", "read,write,edit,bash,grep,find,ls,codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm2");
      assert(end !== undefined && !end.isError, `chain failed: ${JSON.stringify(end)}`);
      assert(end.text.includes('"a":"alpha\\nbeta"'), `bad a: ${end.text}`);
      assert(end.text.includes('"b":"gamma"'), `bad b: ${end.text}`);
      assert(end.text.includes('"grep":true'), `grep failed: ${end.text}`);
      assert(end.text.includes('"hasA":true') && end.text.includes('"hasB":true'), `find failed: ${end.text}`);
      return "Promise.all write→read + grep + find verified";
    });

    // 28. codemode runtime exception is_error true with prior call summary
    await runScenario("28. codemode runtime exception reporting", async (env) => {
      writeFileSync(join(env.cwd, "seed.txt"), "seed", "utf8");
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm3",
              name: "codemode",
              args: {
                code: `const r = await tools.read({ path: "seed.txt" });
throw new Error("boom runtime");`,
              },
            },
          ],
        },
        { text: "ERR_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm3");
      assert(end !== undefined && end.isError, `expected isError=true: ${JSON.stringify(end)}`);
      assert(end.text.includes("Script failed"), `missing failed header: ${end.text}`);
      assert(end.text.includes("Script error:"), `missing Script error section: ${end.text}`);
      assert(end.text.includes("Error: boom runtime"), `missing exception text: ${end.text}`);
      assert(end.text.includes("codemode.js"), `missing script location: ${end.text}`);
      assert(end.text.includes("read (ok)"), `missing prior tool call summary: ${end.text}`);
      return "runtime error isError=true with codemode.js frame + prior call summary";
    });

    // 29. codemode syntax error single stack frame
    await runScenario("29. codemode syntax error reporting", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            { id: "tc_cm4", name: "codemode", args: { code: "const a = 1;\nconst b = ;\nreturn a;" } },
          ],
        },
        { text: "SYN_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm4");
      assert(end !== undefined && end.isError, `expected isError=true: ${JSON.stringify(end)}`);
      assert(end.text.includes("SyntaxError"), `missing SyntaxError: ${end.text}`);
      assert(end.text.includes("codemode.js:2"), `missing line number: ${end.text}`);
      const frames = end.text.match(/at codemode\.js:2/g) ?? [];
      assert(frames.length === 1, `stack frame duplicated or missing: count=${frames.length} text=${end.text}`);
      return "SyntaxError with exactly one codemode.js:2 stack frame";
    });

    // 30. codemode infinite loop timeout protection
    await runScenario("30. codemode infinite-loop timeout protection", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm5",
              name: "codemode",
              args: { code: `// @options: {"timeout_ms": 150}\nwhile (true) {}` },
            },
          ],
        },
        { text: "TIMEOUT_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"], 10_000);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.ms < 5000, `timeout took too long: ${res.ms}ms`);
      const end = res.ends.get("tc_cm5");
      assert(end !== undefined && end.isError, `expected timeout error: ${JSON.stringify(end)}`);
      assert(/timed out/i.test(end.text), `missing timeout message: ${end.text}`);
      return `while(true) interrupted in ${res.ms}ms total run (150ms budget)`;
    });

    // 31. codemode memory bomb OOM bounded
    await runScenario("31. codemode memory bomb OOM bounded", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm6",
              name: "codemode",
              args: { code: `const x = new Array(1e8).fill(0); return x.length;` },
            },
          ],
        },
        { text: "OOM_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"], 10_000);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm6");
      assert(end !== undefined && end.isError, `expected OOM error: ${JSON.stringify(end)}`);
      assert(/out of memory/i.test(end.text), `missing OOM message: ${end.text}`);
      return "64MiB heap bomb terminated cleanly (process exited 0)";
    });

    // 32. codemode output truncation + spill file
    await runScenario("32. codemode output truncation and spill file", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm7",
              name: "codemode",
              args: {
                code: `// @options: {"max_output_tokens": 20}\ntext("BEGIN" + "x".repeat(1000) + "END");`,
              },
            },
          ],
        },
        { text: "TRUNC_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm7");
      assert(end !== undefined && !end.isError, `truncation script failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("Warning: truncated output"), `missing truncation warning: ${end.text}`);
      assert(end.text.includes("BEGIN") && end.text.includes("END"), `head/tail missing: ${end.text}`);
      const m = end.text.match(/\[Full output: ([^\]]+?\.txt)/);
      assert(m !== null, `missing spill path: ${end.text}`);
      const spillPath = m[1];
      assert(existsSync(spillPath), `spill file missing: ${spillPath}`);
      const spilled = readFileSync(spillPath, "utf8");
      assert(spilled.startsWith("BEGIN") && spilled.endsWith("END") && spilled.length === 1008, `spill content mismatch len=${spilled.length}`);
      return `truncated to tail/head + full 1008B spill at ${spillPath}`;
    });

    // 33. codemode store/load + exit() semantics
    await runScenario("33. codemode store/load and exit()", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm8",
              name: "codemode",
              args: {
                code: `store("k", 42);
text("before");
const v = load("k");
text("loaded=" + v);
exit();
text("after");
return "unreachable";`,
              },
            },
          ],
        },
        { text: "STORE_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm8");
      assert(end !== undefined && !end.isError, `store/exit script failed: ${JSON.stringify(end)}`);
      assert(end.text.includes("before"), `missing before output: ${end.text}`);
      assert(end.text.includes("loaded=42"), `store/load failed: ${end.text}`);
      assert(!end.text.includes("after"), `text after exit() leaked: ${end.text}`);
      assert(!end.text.includes("unreachable"), `return after exit() leaked: ${end.text}`);
      return "store/load=42 + exit() stopped script cleanly";
    });

    // 34. codemode image output saved + deduplicated label
    await runScenario("34. codemode image output save and dedup", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm9",
              name: "codemode",
              args: {
                code: `image("data:image/png;base64,${TINY_PNG_BASE64}");\nimage("data:image/png;base64,${TINY_PNG_BASE64}");`,
              },
            },
          ],
        },
        { text: "IMG_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm9");
      assert(end !== undefined && !end.isError, `image script failed: ${JSON.stringify(end)}`);
      const images = end.content.filter((b) => b.type === "image");
      assert(images.length === 2, `expected 2 image blocks, got ${images.length}`);
      assert(images[0].data === TINY_PNG_BASE64 && images[1].mimeType === "image/png", "image payload mismatch");
      const labels = end.text.match(/\[Image saved to ([^\]]+)\]/g) ?? [];
      assert(labels.length === 2, `expected 2 image labels, got ${labels.length}: ${end.text}`);
      assert(labels[0] === labels[1], `duplicate image saved twice with different labels: ${labels.join("|")}`);
      const imgPath = join(env.cwd, "image-1.png");
      assert(existsSync(imgPath), `saved image missing: ${imgPath}`);
      assert(readFileSync(imgPath).toString("base64") === TINY_PNG_BASE64, "saved image bytes mismatch");
      return "2 image blocks share deduplicated image-1.png";
    });

    // 35. codemode invalid @options directive rejected
    await runScenario("35. codemode invalid @options rejected", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm10",
              name: "codemode",
              args: { code: `// @options: {"bogus": true}\nreturn 1;` },
            },
          ],
        },
        { text: "OPT_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_cm10");
      assert(end !== undefined && end.isError, `invalid options should fail: ${JSON.stringify(end)}`);
      assert(end.text.includes("@options only supports"), `unexpected options error: ${end.text}`);
      return "unknown @options key rejected";
    });

    // 36. code_mode tool: local tools + MCP tools via tools.* and dotted namespaces
    await runScenario("36. code_mode local + MCP tool dispatch", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeFileSync(join(env.cwd, "hello.txt"), "CONTENT_A", "utf8");
      writeMcpConfig(env, {
        mcpServers: { demo: { command: process.execPath, args: [server], exposure: "direct" } },
      });
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_code_mode",
              name: "code_mode",
              args: {
                code: `await tools.write({ path: "written.txt", content: "FROM_CODE_MODE" });
const a = await tools.read({ path: "hello.txt" });
const b = await tools.mcp__demo__echo({ text: "flat" });
const c = await tools.demo.echo({ text: "dotted" });
return { a: a.text, b: b.text, c: c.text, wrote: (await tools.read({ path: "written.txt" })).text };`,
              },
            },
          ],
        },
        { text: "CODE_MODE_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_code_mode");
      assert(end !== undefined && !end.isError, `code_mode failed: ${JSON.stringify(end)}`);
      const envl = parseCodeModeEnvelope(end);
      assert(envl.status === "ok", `unexpected status: ${end.text}`);
      assert(envl.result.a === "CONTENT_A", `read mismatch: ${end.text}`);
      assert(envl.result.b === "ECHO:flat", `flat MCP dispatch mismatch: ${end.text}`);
      assert(envl.result.c === "ECHO:dotted", `dotted MCP dispatch mismatch: ${end.text}`);
      assert(envl.result.wrote === "FROM_CODE_MODE", `write mismatch: ${end.text}`);
      assert(envl.liveCalls >= 4, `expected >=4 live calls, got ${String(envl.liveCalls)}`);
      assert(envl.replayedCalls === 0, `unexpected replay calls: ${String(envl.replayedCalls)}`);
      return `QuickJS-NG code_mode dispatched read/write + MCP flat/dotted (liveCalls=${envl.liveCalls})`;
    });

    // 37. code_mode BM25 api()/describeNamespace()/describeTool() discovery
    await runScenario("37. code_mode BM25 tool discovery", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_disc",
              name: "code_mode",
              args: {
                code: `const apiText = await api("read file");
const ns = await describeNamespace("tools");
const tool = await describeTool("read");
const sigLines = apiText.split("\\n").filter((l) => l.trim().length > 0 && !l.trim().startsWith("//"));
return {
  firstHit: sigLines[0] ?? "",
  nsName: ns.name,
  hasReadFn: ns.functions.includes("read"),
  toolMentionsRead: tool.includes("tools.read"),
};`,
              },
            },
          ],
        },
        { text: "DISC_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_disc");
      assert(end !== undefined && !end.isError, `discovery failed: ${JSON.stringify(end)}`);
      const envl = parseCodeModeEnvelope(end);
      assert(envl.status === "ok", `bad status: ${end.text}`);
      assert(
        String(envl.result.firstHit).includes("tools.read("),
        `expected tools.read ranked FIRST in api("read file"), got: ${JSON.stringify(envl.result.firstHit)}`,
      );
      assert(envl.result.nsName === "tools", `describeNamespace mismatch: ${end.text}`);
      assert(envl.result.hasReadFn === true, `namespace functions missing read: ${end.text}`);
      assert(envl.result.toolMentionsRead === true, `describeTool mismatch: ${end.text}`);
      return "BM25 ranked tools.read first; describeNamespace/describeTool verified";
    });

    // 38. code_mode timeoutMs override enforcement
    await runScenario("38. code_mode timeoutMs override", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm_to",
              name: "code_mode",
              args: { code: "while (true) {}", timeoutMs: 120 },
            },
          ],
        },
        { text: "CM_TO_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"], 10_000);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.ms < 5000, `code_mode timeout took too long: ${res.ms}ms`);
      const end = res.ends.get("tc_cm_to");
      assert(end !== undefined && end.isError, `expected timeout error: ${JSON.stringify(end)}`);
      const envl = parseCodeModeEnvelope(end);
      assert(envl.status === "timeout", `expected status timeout, got ${end.text}`);
      assert(String(envl.error ?? "").toLowerCase().includes("timed out"), `missing timeout error: ${end.text}`);
      return `timeoutMs=120 enforced in ${res.ms}ms total run`;
    });

    // 39. code_mode tool error propagation + JS catch
    await runScenario("39. code_mode tool error propagation", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_cm_err",
              name: "code_mode",
              args: {
                code: `const caught = await tools.read({ path: "missing.txt" }).then(() => "no-error", (e) => String(e.message));
return { caught };`,
              },
            },
            {
              id: "tc_cm_throw",
              name: "code_mode",
              args: { code: `throw new Error("code_mode boom");` },
            },
          ],
        },
        { text: "CM_ERR_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const caughtEnd = res.ends.get("tc_cm_err");
      assert(caughtEnd !== undefined && !caughtEnd.isError, `caught script failed: ${JSON.stringify(caughtEnd)}`);
      const caughtEnv = parseCodeModeEnvelope(caughtEnd);
      assert(caughtEnv.status === "ok", `caught status mismatch: ${caughtEnd.text}`);
      assert(String(caughtEnv.result.caught).includes("File not found"), `missing caught error: ${caughtEnd.text}`);
      const throwEnd = res.ends.get("tc_cm_throw");
      assert(throwEnd !== undefined && throwEnd.isError, `throw script should be error: ${JSON.stringify(throwEnd)}`);
      const throwEnv = parseCodeModeEnvelope(throwEnd);
      assert(throwEnv.status === "exception", `expected exception status: ${throwEnd.text}`);
      assert(String(throwEnv.error ?? "").includes("code_mode boom"), `missing throw error: ${throwEnd.text}`);
      return "tool rejection catchable in JS; uncaught error reports exception envelope";
    });

    // 40. --plugin codemode enables codemode without --codemode
    await runScenario("40. --plugin codemode enables QuickJS sandbox", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            { id: "tc_plugin_cm", name: "codemode", args: { code: `const x = await Promise.resolve(21); return x * 2;` } },
          ],
        },
        { text: "PLUGIN_CM_DONE" },
      ]);
      const res = await runJson(env, ["--plugin", "codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(defs.has("codemode"), "--plugin codemode did not declare codemode tool");
      const end = res.ends.get("tc_plugin_cm");
      assert(end !== undefined && !end.isError, `plugin codemode failed: ${JSON.stringify(end)}`);
      assert(end.text.trim().endsWith("42"), `expected return 42, got ${JSON.stringify(end.text)}`);
      return "--plugin codemode enabled sandbox, return 42";
    });

    // 41. Non-declarable MCP tool schema omitted from direct LLM tool defs
    await runScenario("41. non-declarable MCP schema omitted from direct defs", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server],
            exposure: "direct",
            allowedTools: ["echo", "bad_schema"],
          },
        },
      });
      mock.setTurns([{ text: "SCHEMA_FILTER_DONE" }]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(defs.has("mcp__demo__echo"), "valid declarable echo tool missing");
      assert(!defs.has("mcp__demo__bad_schema"), "non-declarable bad_schema leaked into direct LLM tool defs");
      return "bad_schema ($bad property) excluded; echo declared";
    });

    await runScenario("MCP input schemas #24256 #24257 #24258 #24259", async env => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, { mcpServers: { schema: {
        command: process.execPath, args: [server], exposure: "direct", env: { E2E_MCP_CASE: "schemas" },
      } } });
      const res = await runJson(env, []);
      assert(res.code === 0, res.stderr);
      const defs = toolDefMap(res.reqs[0]);
      const params = (name: string) => defs.get(`mcp__schema__${name}`)?.parameters;
      for (const name of ["empty", "object"]) {
        const schema = params(name) as Record<string, unknown> | undefined;
        assert(schema?.type === "object" && JSON.stringify(schema.properties) === '{}', JSON.stringify(schema));
      }
      const keywords = params("keywords") as Record<string, unknown> | undefined;
      assert(keywords?.type === "object" && keywords.additionalProperties === false
        && JSON.stringify(keywords.properties) === '{"a.b-c_1":{"type":"string"}}'
        && JSON.stringify(keywords.required) === '["a.b-c_1"]', JSON.stringify(keywords));
      const definitions = params("definitions") as Record<string, unknown> | undefined;
      assert(definitions?.type === "object" && JSON.stringify(definitions.properties) === '{"a":{}}'
        && JSON.stringify(definitions.$defs) === '{"x":{}}', JSON.stringify(definitions));
      assert(params("data"), "enum values and defaults affected provider eligibility");
      for (const name of ["bad_root", "bad_nested", "bad_def", "bad_length"]) {
        assert(!defs.has(`mcp__schema__${name}`), `${name} was declared to the model`);
      }
      return "provider schemas preserve keywords and filter invalid property names";
    });

    // 42. Oversized MCP tool output truncated by limit_mcp_content
    await runScenario("42. oversized MCP output truncated with notice", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server],
            exposure: "direct",
            allowedTools: ["big_output"],
          },
        },
      });
      mock.setTurns([
        { toolCalls: [{ id: "tc_big", name: "mcp__demo__big_output", args: {} }] },
        { text: "BIG_DONE" },
      ]);
      const res = await runJson(env, []);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const end = res.ends.get("tc_big");
      assert(end !== undefined && !end.isError, `big_output failed: ${JSON.stringify(end)}`);
      assert(end.text.startsWith("Warning: truncated output (original token count:"), `missing truncation header: ${end.text.slice(0, 200)}`);
      assert(end.text.includes("Total output lines: 2500"), `missing line count notice: ${end.text.slice(0, 200)}`);
      assert(end.text.includes("chars truncated…"), `missing middle truncation marker`);
      assert(end.text.length < 30_000, `output was not truncated: len=${end.text.length}`);
      return `2500-line MCP output truncated to ${end.text.length} chars`;
    });

    // 43. Upstream codemode tool dispatches live MCP tools, resolves discovery queries, and enforces timeoutMs
    await runScenario("43. upstream codemode MCP dispatch, discovery, and timeoutMs", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server],
            exposure: "codemode",
            allowedTools: ["echo"],
          },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_up_cm",
              name: "codemode",
              args: {
                code: `const echoed = await tools.mcp__demo__echo({ text: "from-upstream-cm" });
const ns = await describeNamespace("demo");
const hits = await searchTools("echo");
const desc = await describeTool("mcp__demo__echo");
const missing = await describeTool("does_not_exist");
return {
  echoed,
  nsName: ns && ns.name,
  nsHasEcho: Array.isArray(ns && ns.tools) && ns.tools.includes("mcp__demo__echo"),
  searchHasEcho: Array.isArray(hits) && hits.some((h) => h.name === "mcp__demo__echo"),
  descHasEcho: typeof desc === "string" && desc.includes("mcp__demo__echo"),
  missingIsUndef: missing === undefined,
};`,
              },
            },
            {
              id: "tc_up_to",
              name: "codemode",
              args: { code: "while (true) {}", timeoutMs: 120 },
            },
          ],
        },
        { text: "UPSTREAM_CM_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"], 10_000);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.ms < 5000, `upstream codemode timeout took too long: ${res.ms}ms`);
      const cmEnd = res.ends.get("tc_up_cm");
      assert(cmEnd !== undefined && !cmEnd.isError, `upstream codemode failed: ${JSON.stringify(cmEnd)}`);
      const bodyStart = cmEnd.text.indexOf("{");
      assert(bodyStart >= 0, `expected JSON object in codemode output: ${cmEnd.text}`);
      const out = JSON.parse(cmEnd.text.slice(bodyStart));
      assert(
        out.echoed &&
          Array.isArray(out.echoed.content) &&
          out.echoed.content[0]?.type === "text" &&
          out.echoed.content[0]?.text === "ECHO:from-upstream-cm" &&
          out.echoed.isError === undefined,
        `MCP CallToolResult mismatch: ${cmEnd.text}`,
      );
      assert(out.nsName === "demo" && out.nsHasEcho === true, `describeNamespace mismatch: ${cmEnd.text}`);
      assert(out.searchHasEcho === true, `searchTools mismatch: ${cmEnd.text}`);
      assert(out.descHasEcho === true, `describeTool mismatch: ${cmEnd.text}`);
      assert(out.missingIsUndef === true, `describeTool missing should be undefined: ${cmEnd.text}`);
      const toEnd = res.ends.get("tc_up_to");
      assert(toEnd !== undefined && toEnd.isError, `expected timeout error on upstream codemode: ${JSON.stringify(toEnd)}`);
      assert(/timed out/i.test(toEnd.text), `missing timeout message on upstream codemode: ${toEnd.text}`);
      return `upstream codemode dispatched MCP CallToolResult + discovery + timeoutMs=120 (${res.ms}ms)`;
    });

    // 44. Zero duplicate wire tool names with direct MCP + --codemode (and codemode-only excluded from direct defs)
    await runScenario("44. zero duplicate wire tool names with direct MCP + codemode", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server],
            exposure: "direct",
            allowedTools: ["echo", "args_echo"],
            toolExposure: { args_echo: "codemode" },
          },
        },
      });
      mock.setTurns([{ text: "DEDUP_DONE" }]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const names = res.reqs[0].tools.map((raw) => {
        const fn = raw.function as Record<string, unknown> | undefined;
        const def = (fn ?? raw) as Record<string, unknown>;
        return typeof def.name === "string" ? def.name : "";
      }).filter(Boolean);
      const unique = new Set(names);
      assert(unique.size === names.length, `duplicate tool names on wire: ${JSON.stringify(names)}`);
      const echoCount = names.filter((n) => n === "mcp__demo__echo").length;
      assert(echoCount === 1, `expected mcp__demo__echo exactly once, got ${echoCount}`);
      assert(!unique.has("mcp__demo__args_echo"), "codemode-only args_echo leaked into direct wire tools");
      assert(unique.has("codemode"), "codemode tool missing");
      return `wire tools unique (${names.length} tools), direct echo x1, codemode-only hidden`;
    });

    // 45. Explicit mcp__ selection patterns enforced in upstream codemode discovery AND execution
    await runScenario("45. explicit mcp__ allowlist enforced in codemode discovery and execution", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      const pidFile = join(env.root, "s45-mcp.pid");
      const logFile = join(env.root, "s45-mcp.log");
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server, pidFile, logFile],
            exposure: "direct",
            allowedTools: ["echo", "args_echo"],
          },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_allowlist_cm",
              name: "codemode",
              args: {
                code: `const ns = await describeNamespace("demo");
const hits = await searchTools("echo");
const echoDesc = await describeTool("mcp__demo__echo");
const argsDesc = await describeTool("mcp__demo__args_echo");
let flatErr = "";
try {
  await tools.mcp__demo__echo({ text: "probe" });
} catch (e) {
  flatErr = String((e && e.message) || e);
}
let dottedErr = "";
try {
  await tools.demo.echo({ text: "probe" });
} catch (e) {
  dottedErr = String((e && e.message) || e);
}
const allowedOut = await tools.mcp__demo__args_echo({ text: "allowed" });
return {
  nsTools: (ns && ns.tools) || [],
  hitNames: Array.isArray(hits) ? hits.map((h) => h.name) : [],
  echoDescUndef: echoDesc === undefined,
  argsDescOk: typeof argsDesc === "string" && argsDesc.includes("mcp__demo__args_echo"),
  flatErr,
  dottedErr,
  allowedOut,
};`,
              },
            },
          ],
        },
        { text: "ALLOWLIST_CM_DONE" },
      ]);
      const res = await runJson(env, ["--tools", "read,codemode,mcp__demo__args*"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(!defs.has("mcp__demo__echo"), "disallowed mcp__demo__echo leaked into wire tool defs");
      assert(defs.has("mcp__demo__args_echo"), "allowed mcp__demo__args_echo missing from wire tool defs");
      const cmEnd = res.ends.get("tc_allowlist_cm");
      assert(cmEnd !== undefined && !cmEnd.isError, `codemode failed: ${JSON.stringify(cmEnd)}`);
      const bodyStart = cmEnd.text.indexOf("{");
      assert(bodyStart >= 0, `expected JSON object in codemode output: ${cmEnd.text}`);
      const out = JSON.parse(cmEnd.text.slice(bodyStart));
      assert(!out.nsTools.includes("mcp__demo__echo"), `echo leaked into describeNamespace: ${cmEnd.text}`);
      assert(out.nsTools.includes("mcp__demo__args_echo"), `args_echo missing from describeNamespace: ${cmEnd.text}`);
      assert(!out.hitNames.includes("mcp__demo__echo"), `echo leaked into searchTools: ${cmEnd.text}`);
      assert(out.hitNames.includes("mcp__demo__args_echo"), `args_echo missing from searchTools: ${cmEnd.text}`);
      assert(out.echoDescUndef === true, `describeTool(echo) should be undefined: ${cmEnd.text}`);
      assert(out.argsDescOk === true, `describeTool(args_echo) missing: ${cmEnd.text}`);
      assert(out.flatErr.length > 0 && /does not exist|not found/i.test(out.flatErr), `flat echo call not rejected: ${cmEnd.text}`);
      assert(out.dottedErr.length > 0 && /does not exist|not found/i.test(out.dottedErr), `dotted echo call not rejected: ${cmEnd.text}`);
      assert(
        out.allowedOut &&
          Array.isArray(out.allowedOut.content) &&
          out.allowedOut.content[0]?.type === "text" &&
          JSON.parse(out.allowedOut.content[0].text).text === "allowed",
        `args_echo CallToolResult mismatch: ${cmEnd.text}`,
      );
      const logLines = existsSync(logFile)
        ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { name?: string })
        : [];
      const serverEchoCalls = logLines.filter((l) => l.name === "echo").length;
      const serverArgsEchoCalls = logLines.filter((l) => l.name === "args_echo").length;
      assert(serverEchoCalls === 0, `disallowed echo reached MCP server ${serverEchoCalls} times`);
      assert(serverArgsEchoCalls === 1, `expected args_echo once on MCP server, got ${serverArgsEchoCalls}`);
      return "echo hidden & rejected (serverEchoCalls=0); args_echo discovered & succeeded";
    });

    // 46. Upstream codemode dispatches HTTP MCP tools via call_any_tool with full CallToolResult shape
    await runScenario("46. upstream codemode HTTP MCP discovery and CallToolResult dispatch", async (env) => {
      writeMcpConfig(env, {
        mcpServers: {
          web: {
            url: `${httpMcp.url}/mcp`,
            exposure: "codemode",
          },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_http_cm",
              name: "codemode",
              args: {
                code: `const ns = await describeNamespace("web");
const hits = await searchTools("http_echo");
const desc = await describeTool("mcp__web__http_echo");
const echoed = await tools.mcp__web__http_echo({ v: "from-http-cm" });
const structured = await tools.mcp__web__http_structured({});
const failed = await tools.mcp__web__http_fail({});
return {
  nsName: ns && ns.name,
  nsHasTool: Array.isArray(ns && ns.tools) && ns.tools.includes("mcp__web__http_echo"),
  searchHasTool: Array.isArray(hits) && hits.some((h) => h.name === "mcp__web__http_echo"),
  descHasTool: typeof desc === "string" && desc.includes("mcp__web__http_echo"),
  echoed,
  structured,
  failed,
};`,
              },
            },
          ],
        },
        { text: "HTTP_CM_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const defs = toolDefMap(res.reqs[0]);
      assert(!defs.has("mcp__web__http_echo"), "codemode-only HTTP MCP tool leaked into direct wire defs");
      const cmEnd = res.ends.get("tc_http_cm");
      assert(cmEnd !== undefined && !cmEnd.isError, `HTTP codemode failed: ${JSON.stringify(cmEnd)}`);
      const bodyStart = cmEnd.text.indexOf("{");
      assert(bodyStart >= 0, `expected JSON object in HTTP codemode output: ${cmEnd.text}`);
      const out = JSON.parse(cmEnd.text.slice(bodyStart));
      assert(out.nsName === "web" && out.nsHasTool === true, `describeNamespace(web) mismatch: ${cmEnd.text}`);
      assert(out.searchHasTool === true, `searchTools(http_echo) mismatch: ${cmEnd.text}`);
      assert(out.descHasTool === true, `describeTool(http_echo) mismatch: ${cmEnd.text}`);
      assert(
        out.echoed &&
          Array.isArray(out.echoed.content) &&
          out.echoed.content[0]?.type === "text" &&
          out.echoed.content[0]?.text === "HTTP_ECHO:from-http-cm" &&
          out.echoed.isError === undefined,
        `HTTP MCP CallToolResult mismatch: ${cmEnd.text}`,
      );
      assert(
        out.structured &&
          Array.isArray(out.structured.content) &&
          out.structured.content.length === 0 &&
          out.structured.structuredContent?.ok === true &&
          out.structured.structuredContent?.n === 7,
        `HTTP MCP structuredContent mismatch (expected raw content: []): ${cmEnd.text}`,
      );
      assert(
        out.failed &&
          out.failed.isError === true &&
          Array.isArray(out.failed.content) &&
          out.failed.content[0]?.text === "http boom",
        `HTTP MCP isError CallToolResult mismatch: ${cmEnd.text}`,
      );
      return "upstream codemode discovered and returned CallToolResult for HTTP echo, structured, and error";
    });

    // 47. --tools read,codemode preserves codemode-exposed MCP tools; --exclude-tools & --no-tools filter them
    await runScenario("47. --tools read,codemode preserves MCP, --exclude-tools and --no-tools filter", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      const pidFile = join(env.root, "s47-mcp.pid");
      const logFile = join(env.root, "s47-mcp.log");
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server, pidFile, logFile],
            exposure: "codemode",
            allowedTools: ["echo", "args_echo"],
          },
        },
      });

      // (a) --tools read,codemode keeps both codemode-exposed MCP tools discoverable & callable
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_keep_cm",
              name: "codemode",
              args: {
                code: `const ns = await describeNamespace("demo");
const e = await tools.mcp__demo__echo({ text: "kept" });
const a = await tools.mcp__demo__args_echo({ text: "also-kept" });
return {
  nsTools: (ns && ns.tools) || [],
  echoText: e && e.content && e.content[0] && e.content[0].text,
  argsText: a && a.content && a.content[0] && a.content[0].text,
};`,
              },
            },
          ],
        },
        { text: "KEEP_CM_DONE" },
      ]);
      const keepRes = await runJson(env, ["--tools", "read,codemode"]);
      assert(keepRes.code === 0, `keep exit ${keepRes.code}: ${keepRes.stderr}`);
      const keepDefs = toolDefMap(keepRes.reqs[0]);
      assert(keepDefs.has("read") && keepDefs.has("codemode"), "read or codemode missing");
      assert(!keepDefs.has("mcp__demo__echo") && !keepDefs.has("mcp__demo__args_echo"), "codemode MCP tools leaked onto wire");
      const keepEnd = keepRes.ends.get("tc_keep_cm");
      assert(keepEnd !== undefined && !keepEnd.isError, `keep codemode failed: ${JSON.stringify(keepEnd)}`);
      const keepOut = JSON.parse(keepEnd.text.slice(keepEnd.text.indexOf("{")));
      assert(
        keepOut.nsTools.includes("mcp__demo__echo") && keepOut.nsTools.includes("mcp__demo__args_echo"),
        `--tools read,codemode dropped MCP tools from discovery: ${keepEnd.text}`,
      );
      assert(keepOut.echoText === "ECHO:kept", `echo call failed: ${keepEnd.text}`);
      assert(JSON.parse(keepOut.argsText).text === "also-kept", `args_echo call failed: ${keepEnd.text}`);

      // (b) --tools read,codemode --exclude-tools mcp__demo__echo hides/blocks echo while keeping args_echo
      const logFileB = join(env.root, "s47b-mcp.log");
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server, pidFile, logFileB],
            exposure: "codemode",
            allowedTools: ["echo", "args_echo"],
          },
        },
      });
      mock.reset();
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_excl_cm",
              name: "codemode",
              args: {
                code: `const ns = await describeNamespace("demo");
let echoErr = "";
try {
  await tools.mcp__demo__echo({ text: "blocked" });
} catch (e) {
  echoErr = String((e && e.message) || e);
}
const a = await tools.mcp__demo__args_echo({ text: "allowed" });
return {
  nsTools: (ns && ns.tools) || [],
  echoErr,
  argsText: a && a.content && a.content[0] && a.content[0].text,
};`,
              },
            },
          ],
        },
        { text: "EXCL_CM_DONE" },
      ]);
      const exclRes = await runJson(env, ["--tools", "read,codemode", "--exclude-tools", "mcp__demo__echo"]);
      assert(exclRes.code === 0, `excl exit ${exclRes.code}: ${exclRes.stderr}`);
      const exclEnd = exclRes.ends.get("tc_excl_cm");
      assert(exclEnd !== undefined && !exclEnd.isError, `excl codemode failed: ${JSON.stringify(exclEnd)}`);
      const exclOut = JSON.parse(exclEnd.text.slice(exclEnd.text.indexOf("{")));
      assert(!exclOut.nsTools.includes("mcp__demo__echo"), `excluded echo leaked into discovery: ${exclEnd.text}`);
      assert(exclOut.nsTools.includes("mcp__demo__args_echo"), `args_echo missing after excluding echo: ${exclEnd.text}`);
      assert(/does not exist|not found/i.test(exclOut.echoErr), `excluded echo not rejected: ${exclEnd.text}`);
      assert(JSON.parse(exclOut.argsText).text === "allowed", `args_echo failed after excluding echo: ${exclEnd.text}`);
      const logB = existsSync(logFileB)
        ? readFileSync(logFileB, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { name?: string })
        : [];
      assert(logB.filter((l) => l.name === "echo").length === 0, "excluded echo reached MCP server");
      assert(logB.filter((l) => l.name === "args_echo").length === 1, "args_echo did not reach MCP server");

      // (c) --no-tools hides/blocks all MCP tools
      mock.reset();
      mock.setTurns([{ text: "NO_TOOLS_DONE" }]);
      const ntRes = await runJson(env, ["--no-tools"]);
      assert(ntRes.code === 0, `no-tools exit ${ntRes.code}: ${ntRes.stderr}`);
      assert(ntRes.reqs[0].tools.length === 0, `--no-tools exposed tools: ${JSON.stringify(ntRes.reqs[0].tools)}`);
      return "read,codemode keeps MCP; --exclude-tools blocks echo; --no-tools exposes 0 tools";
    });

    // 48. Stdio MCP CallToolResult shape in codemode: content, structuredContent, isError (resolves), image block
    await runScenario("48. codemode stdio MCP CallToolResult structuredContent, isError, and image", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server],
            exposure: "codemode",
            allowedTools: ["structured_only", "fail_tool", "shot"],
          },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_ctr_cm",
              name: "codemode",
              args: {
                code: `const [st, fl, sh] = await Promise.all([
  tools.mcp__demo__structured_only({}),
  tools.mcp__demo__fail_tool({}),
  tools.mcp__demo__shot({}),
]);
image(sh.content[0]);
text(JSON.stringify({
  hits: st.structuredContent.hits,
  count: st.structuredContent.count,
  hasContent: Array.isArray(st.content),
  contentLen: st.content.length,
  failed: fl.isError,
  failure: fl.content[0].text,
  shotType: sh.content[0].type,
  shotMime: sh.content[0].mimeType,
  stErrUndef: st.isError === undefined,
}));`,
              },
            },
          ],
        },
        { text: "CTR_CM_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const cmEnd = res.ends.get("tc_ctr_cm");
      assert(cmEnd !== undefined && !cmEnd.isError, `CallToolResult codemode failed: ${JSON.stringify(cmEnd)}`);
      const bodyStart = cmEnd.text.indexOf("{");
      assert(bodyStart >= 0, `expected JSON object in output: ${cmEnd.text}`);
      const out = JSON.parse(cmEnd.text.slice(bodyStart));
      assert(
        Array.isArray(out.hits) && out.hits[0] === "alpha" && out.hits[1] === "beta" && out.count === 2,
        `structuredContent mismatch: ${cmEnd.text}`,
      );
      assert(
        out.hasContent === true && out.contentLen === 0 && out.stErrUndef === true,
        `content/isError mismatch (expected raw content.length === 0): ${cmEnd.text}`,
      );
      assert(out.failed === true && out.failure === "boom from tool", `fail_tool did not resolve with isError: ${cmEnd.text}`);
      assert(out.shotType === "image" && out.shotMime === "image/png", `image content block mismatch: ${cmEnd.text}`);
      const imgBlock = cmEnd.content.find((b) => b.type === "image");
      assert(imgBlock !== undefined && imgBlock.mimeType === "image/png", `image() did not emit image block: ${JSON.stringify(cmEnd.content)}`);
      return "stdio CallToolResult verified: content, structuredContent, isError resolve, image()";
    });

    // 49. Raw isError:true + content:[] preserved in codemode; huge structuredContent capped on direct MCP
    await runScenario("49. codemode raw empty isError + direct huge structuredContent cap", async (env) => {
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [server],
            exposure: "codemode",
            allowedTools: ["empty_error", "huge_structured"],
          },
          direct: {
            command: process.execPath,
            args: [server],
            exposure: "direct",
            allowedTools: ["huge_structured"],
          },
        },
      });
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_empty_err_cm",
              name: "codemode",
              args: {
                code: `const r = await tools.mcp__demo__empty_error({});
return { isError: r.isError, isArr: Array.isArray(r.content), len: r.content.length };`,
              },
            },
            {
              id: "tc_huge_struct_direct",
              name: "mcp__direct__huge_structured",
              args: {},
            },
          ],
        },
        { text: "EMPTY_ERR_AND_CAP_DONE" },
      ]);
      const res = await runJson(env, ["--codemode"]);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const cmEnd = res.ends.get("tc_empty_err_cm");
      assert(cmEnd !== undefined && !cmEnd.isError, `empty_error codemode failed: ${JSON.stringify(cmEnd)}`);
      const bodyStart = cmEnd.text.indexOf("{");
      assert(bodyStart >= 0, `expected JSON object in output: ${cmEnd.text}`);
      const parsed = JSON.parse(cmEnd.text.slice(bodyStart));
      assert(
        parsed.isError === true && parsed.isArr === true && parsed.len === 0,
        `expected raw { isError: true, content: [] } in codemode, got: ${cmEnd.text}`,
      );

      const directEnd = res.ends.get("tc_huge_struct_direct");
      assert(directEnd !== undefined && !directEnd.isError, `huge_structured direct failed: ${JSON.stringify(directEnd)}`);
      assert(
        directEnd.text.length < 30_000 && directEnd.text.includes("truncated"),
        `huge_structured direct output was not truncated (len=${directEnd.text.length})`,
      );
      return `codemode preserved empty isError content=[]; direct structuredContent capped to len=${directEnd.text.length}`;
    });
    for (const setting of [
      { name: "user disables the MCP builtin", user: "-builtin:mcp", project: undefined, approve: true, enabled: false },
      { name: "trusted project re-enables the MCP builtin", user: "-builtin:mcp", project: "+builtin:mcp", approve: true, enabled: true },
      { name: "untrusted project cannot re-enable the MCP builtin", user: "-builtin:mcp", project: "+builtin:mcp", approve: false, enabled: false },
    ]) {
      await runScenario(setting.name, async (env) => {
        const server = createStdioMcpServerScript(env.root);
        const pid = join(env.root, "override.pid");
        writeMcpConfig(env, { mcpServers: { demo: { command: process.execPath, args: [server, pid], exposure: "direct" } } });
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ extensions: [setting.user] }));
        if (setting.project) {
          const projectDir = join(env.cwd, ".pi");
          mkdirSync(projectDir, { recursive: true });
          writeFileSync(join(projectDir, "settings.json"), JSON.stringify({ extensions: [setting.project] }));
        }
        const res = await runJson(env, [setting.approve ? "--approve" : "--no-approve"]);
        assert(res.code === 0, res.stderr);
        assert(existsSync(pid) === setting.enabled, "stdio server launch disagreed with the extension override");
        assert(toolDefMap(res.reqs[0]).has("mcp__demo__echo") === setting.enabled, "provider tool list disagreed with override");
        return setting.enabled ? "native MCP server was connected" : "native MCP server stayed disabled";
      });
    }

    for (const fixture of [
      { name: "MCP 2025-03-26 and string response IDs", env: { E2E_MCP_STRING_IDS: "1", E2E_MCP_LEGACY_VERSION: "1" }, expected: "ECHO:legacy", tool: "echo", args: { text: "legacy" } },
      { name: "Unsupported server request receives a JSON-RPC error", env: { E2E_MCP_UNKNOWN_REQUEST: "1" }, expected: "UNKNOWN=true", tool: "env_echo", args: {} },
      { name: "OSC 7577 token stays out of subprocess environments", env: {}, expected: "RESUME_TOKEN_PRESENT=false", tool: "env_echo", args: {} },
    ]) {
      await runScenario(fixture.name, async (env) => {
        env.env.OSC7577_TOKEN = "resume-fixture-token";
        const server = createStdioMcpServerScript(env.root);
        writeMcpConfig(env, {
          mcpServers: { demo: { command: process.execPath, args: [server], exposure: "direct", env: fixture.env } },
        });
        mock.setTurns([
          { toolCalls: [{ id: "tc_rpc_fixture", name: `mcp__demo__${fixture.tool}`, args: fixture.args }] },
          { text: "done" },
        ]);
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        const end = res.ends.get("tc_rpc_fixture");
        assert(end && !end.isError && end.text.includes(fixture.expected), JSON.stringify(end));
        return end.text;
      });
    }
    for (const fixture of [
      { kind: "error-excerpt", expected: /fixture error excerpt/ },
      { kind: "unfinished-sse", expected: /MCP SSE event exceeds|MCP response stream failed: invalid SSE framing/ },
      { kind: "large-json", expected: /MCP JSON response exceeds/ },
    ]) {
      await runScenario(`HTTP body limit: ${fixture.kind}`, async (env) => {
        const url = `${httpMcp.url}/mcp-body-limit?kind=${fixture.kind}`;
        writeMcpConfig(env, { mcpServers: { wire: { url, exposure: "direct" } } });
        mock.setTurns([{ toolCalls: [{ id: "body", name: "mcp__wire__probe", args: {} }] }, { text: "done" }]);
        const res = await runJson(env, [], 8_000);
        assert(res.code === 0, res.stderr);
        const result = res.ends.get("body");
        assert(result?.isError && fixture.expected.test(result.text) && result.text.length < 600, JSON.stringify(result));
        return "client bounded the response and returned an error excerpt";
      });
    }

    for (const transport of ["stdio", "HTTP"]) {
      await runScenario(`${transport} tools/list_changed replaces the live catalog`, async (env) => {
        httpMcp.state.changedCatalog = false;
        const server = transport === "stdio"
          ? { command: process.execPath, args: [createStdioMcpServerScript(env.root)], env: { E2E_MCP_CASE: "list-change" } }
          : { url: `${httpMcp.url}/mcp-list-change` };
        writeMcpConfig(env, { mcpServers: { wire: { ...server, exposure: "direct" } } });
        mock.setTurns([
          { toolCalls: [{ id: "initial", name: "mcp__wire__original", args: {} }] },
          { toolCalls: [
            { id: "catalog", name: "mcp_list_tools", args: { server_name: "wire" } },
            { id: "withdrawn", name: "mcp__wire__original", args: {} },
          ] },
          { text: "done" },
        ]);
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        assert(res.ends.get("initial")?.text === "changed", JSON.stringify(res.ends.get("initial")));
        const catalog = res.ends.get("catalog");
        assert(catalog && !catalog.isError && catalog.text.includes("replacement") && !catalog.text.includes("original"), JSON.stringify(catalog));
        assert(res.ends.get("withdrawn")?.isError, "withdrawn tool was dispatched");
        return "catalog refreshed and the withdrawn tool was rejected";
      });
    }

    for (const stage of ["initialize", "tools/call"]) {
      await runScenario(`HTTP request timeout during ${stage}`, async (env) => {
        const url = `${httpMcp.url}/mcp-timeout?stage=${stage}`;
        writeMcpConfig(env, { mcpServers: { wire: {
          url, exposure: "direct", ...(stage === "initialize" ? { connectTimeoutMs: 100 } : { timeoutMs: 100 }),
        } } });
        if (stage === "tools/call") {
          mock.setTurns([{ toolCalls: [{ id: "timeout", name: "mcp__wire__deadline", args: {} }] }, { text: "done" }]);
        }
        const started = performance.now();
        const res = await runJson(env, []);
        assert(res.code === 0 && performance.now() - started < 1_250, `bound not honored: ${res.stderr}`);
        if (stage === "initialize") {
          assert(!toolDefMap(res.reqs[0]).has("mcp__wire__deadline"), "slow initialization exposed a tool");
        } else {
          const result = res.ends.get("timeout");
          assert(result?.isError && result.text.includes("timed out"), JSON.stringify(result));
        }
        return "configured deadline bounded the wire operation";
      });
    }

    for (const mode of ["stored", "wrong-url", "refresh"]) {
      await runScenario(`HTTP MCP OAuth credentials: ${mode}`, async (env) => {
        const url = `${httpMcp.url}/mcp-auth`;
        const cached = join(env.agentDir, "mcp-oauth");
        mkdirSync(cached, { recursive: true });
        const state = join(cached, "auth.json");
        writeFileSync(state, JSON.stringify({
          serverUrl: mode === "wrong-url" ? url + "?other=1" : url,
          tokens: {
            access_token: mode === "refresh" ? "expired-fixture" : "e2e-token",
            token_type: "Bearer",
            ...(mode === "refresh" ? { refresh_token: "refresh-fixture" } : {}),
          },
          clientInformation: { client_id: "fixture-client", token_endpoint_auth_method: "none" },
          discovery: {
            authorizationServerUrl: httpMcp.url,
            authorizationServerMetadata: {
              issuer: httpMcp.url,
              authorization_endpoint: `${httpMcp.url}/oauth/authorize`,
              token_endpoint: `${httpMcp.url}/oauth/token`,
              response_types_supported: ["code"],
            },
          },
        }), { mode: 0o600 });
        httpMcp.state.oauthRefreshes = 0;
        httpMcp.state.closedWithBearer = null;
        httpMcp.state.authHeaders.length = 0;
        writeMcpConfig(env, { mcpServers: { auth: { url, exposure: "direct", headers: { "x-api-key": "e2e-key" } } } });
        if (mode !== "wrong-url") {
          mock.setTurns([{ toolCalls: [{ id: "oauth", name: "mcp__auth__auth_echo", args: { v: "fixture" } }] }, { text: "done" }]);
        }
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        if (mode === "wrong-url") {
          assert(!toolDefMap(res.reqs[0]).has("mcp__auth__auth_echo"), "credentials were reused for a different URL");
          assert(httpMcp.state.authHeaders.length > 0 && httpMcp.state.authHeaders.every(entry => entry.authorization === null), "token sent to the wrong URL");
        } else {
          assert(res.ends.get("oauth")?.text === "AUTH:fixture", JSON.stringify(res.ends.get("oauth")));
          assert(httpMcp.state.closedWithBearer === "Bearer e2e-token", "DELETE did not use the last MCP token");
          if (mode === "refresh") {
            assert(httpMcp.state.oauthRefreshes === 1, "expected one refresh");
            assert(JSON.parse(readFileSync(state, "utf8")).tokens.refresh_token === "rotated-fixture", "refresh token rotation was not persisted");
          }
        }
        return "stored OAuth state was applied according to its server URL and expiry";
      });
    }

    for (const fixture of [
      { name: "#24196 refreshes a rejected token", mode: "retry" },
      { name: "#24197 refreshes a token about to expire", mode: "expire" },
      { name: "#24199 does not register a missing client during refresh", mode: "no-client" },
      { name: "#24200 clears a rejected client and tokens, preserving pending sign-in", mode: "invalid-client" },
      { name: "#24201 refreshes with the client concurrently saved during rejection", mode: "new-client" },
      { name: "#24202 preserves tokens and pending sign-in after an OAuth server error", mode: "server-error" },
      { name: "#24203 preserves tokens and pending sign-in after a network error", mode: "network-error" },
    ]) {
      await runScenario(`HTTP MCP OAuth provider: ${fixture.name}`, async env => {
        const dir = join(env.agentDir, "mcp-oauth");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, "auth.json");
        const resource = `${httpMcp.url}/mcp-auth`;
        let disconnected = 0;
        const brokenEndpoint = fixture.mode === "network-error" ? createServer(socket => {
          disconnected++;
          socket.destroy();
        }) : undefined;
        try {
          if (brokenEndpoint) {
            brokenEndpoint.listen(0, "127.0.0.1");
            await once(brokenEndpoint, "listening");
          }
          const brokenAddress = brokenEndpoint?.address();
          const tokenEndpoint = brokenAddress && typeof brokenAddress !== "string"
            ? `http://127.0.0.1:${brokenAddress.port}/token` : `${httpMcp.url}/oauth/token`;
          const initial = {
            serverUrl: resource,
            tokens: { access_token: "rejected-token", token_type: "Bearer", refresh_token: "refresh-fixture" },
            tokensExpireAt: Date.now() + (fixture.mode === "expire" ? 2000 : 3_600_000),
            oauthState: "pending-state",
            codeVerifier: "pending-verifier",
            clientInformation: fixture.mode === "no-client" ? undefined
              : { client_id: "fixture-client", token_endpoint_auth_method: "none" },
            discovery: {
              authorizationServerUrl: httpMcp.url,
              authorizationServerMetadata: {
                issuer: httpMcp.url, authorization_endpoint: `${httpMcp.url}/authorize`,
                token_endpoint: tokenEndpoint, registration_endpoint: `${httpMcp.url}/register`,
                response_types_supported: ["code"],
              },
            },
          };
          writeFileSync(path, JSON.stringify(initial), { mode: 0o600 });
          const clients: Array<string | null> = [];
          httpMcp.state.authHeaders.length = 0;
          httpMcp.state.oauthInteractiveRequests = 0;
          httpMcp.state.oauthRefresh = form => {
            clients.push(form.get("client_id"));
            if (fixture.mode === "invalid-client") return Response.json({ error: "invalid_client" }, { status: 401 });
            if (fixture.mode === "server-error") return Response.json({ error: "server_error" }, { status: 500 });
            if (fixture.mode === "new-client" && clients.length === 1) {
              writeFileSync(path, JSON.stringify({
                ...initial, clientInformation: { ...initial.clientInformation, client_id: "client-new" },
              }));
              return Response.json({ error: "invalid_client" }, { status: 401 });
            }
            return Response.json({ access_token: "e2e-token", token_type: "Bearer", refresh_token: "rotated-fixture" });
          };
          writeMcpConfig(env, { mcpServers: { auth: { url: resource, exposure: "direct", headers: { "x-api-key": "e2e-key" } } } });
          const res = await runJson(env, []);
          assert(res.code === 0 && res.reqs.length > 0, res.stderr);
          const saved = JSON.parse(readFileSync(path, "utf8"));
          const exposed = toolDefMap(res.reqs[0]).has("mcp__auth__auth_echo");
          assert(saved.oauthState === initial.oauthState && saved.codeVerifier === initial.codeVerifier, "pending authorization was changed");
          assert(httpMcp.state.oauthInteractiveRequests === 0, "a background refresh attempted interactive sign-in");
          if (fixture.mode === "retry" || fixture.mode === "expire" || fixture.mode === "new-client") {
            assert(exposed && saved.tokens.access_token === "e2e-token", JSON.stringify(saved));
            assert(JSON.stringify(clients) === JSON.stringify(fixture.mode === "new-client"
              ? ["fixture-client", "client-new"] : ["fixture-client"]), JSON.stringify(clients));
            const first = httpMcp.state.authHeaders[0];
            assert(first?.authorization === (fixture.mode === "expire" ? "Bearer e2e-token" : "Bearer rejected-token"),
              JSON.stringify(httpMcp.state.authHeaders));
            if (fixture.mode === "new-client") assert(saved.clientInformation.client_id === "client-new", JSON.stringify(saved));
          } else {
            assert(!exposed, "a tool was exposed before authorization");
            if (fixture.mode === "invalid-client") {
              assert(clients.length === 1 && !saved.clientInformation && !saved.tokens, JSON.stringify(saved));
            } else {
              assert(saved.tokens.access_token === "rejected-token", JSON.stringify(saved));
              if (fixture.mode === "no-client") assert(clients.length === 0 && !saved.clientInformation, JSON.stringify(saved));
              if (fixture.mode === "server-error") assert(clients.length === 1, JSON.stringify(clients));
              if (fixture.mode === "network-error") assert(disconnected > 0, "refresh never reached the disconnected endpoint");
            }
          }
          return "verified the live retry and resulting credential file";
        } finally {
          httpMcp.state.oauthRefresh = undefined;
          brokenEndpoint?.close();
        }
      });
    }

    await runScenario("MCP naming: #24277 normalizes the namespace prefix", async env => {
      const server = createStdioMcpServerScript(env.root);
      const entry = { command: process.execPath, args: [server], allowedTools: ["echo"], exposure: "codemode" };
      writeMcpConfig(env, { mcpServers: {
        "my-server": entry,
        docs: entry,
      } });
      mock.setTurns([{ toolCalls: [{ id: "namespace", name: "codemode", args: { code: `
        const docs = await describeNamespace("docs");
        const hyphenated = await describeNamespace("my-server");
        const underscored = await describeNamespace("my_server");
        return {
          docs: docs.name,
          same: hyphenated.name === underscored.name,
          tools: hyphenated.tools
        };
      ` } }] }, { text: "done" }]);
      const res = await runJson(env, []);
      assert(res.code === 0 && res.reqs.length > 0, res.stderr);
      const described = res.ends.get("namespace");
      assert(described && !described.isError, JSON.stringify(described));
      const result = JSON.parse(described.text.slice(described.text.indexOf("{")));
      assert(result.docs === "docs" && result.same && result.tools.includes("mcp__my_server__echo"), described.text);
      return "both namespace spellings resolve to the normalized tool prefix";
    });

    for (const fixture of [
      { name: "#24333 browser callback and persisted tokens with dynamic registration", registration: true, issuer: true },
      { name: "#24264 completes sign-in on the loopback callback", callbackUrl: "http://127.0.0.1/callback", registration: true },
      { name: "#24198 a pending sign-in completes after the old refresh fails", paste: true, revokedGrant: true },
      { name: "#21415 default dynamic registration metadata", registration: true },
      { name: "#24266 pasted redirect reaches the same token exchange", paste: true },
      { name: "#24265 rejects a browser callback on the shared path", callbackUrl: "http://127.0.0.1/oauth/callback/server-id", wrongCallback: true },
      { name: "#24267 empty paste cancels the callback wait", paste: true, pasted: "empty", error: "was cancelled" },
      { name: "#24268 pasted callback retains the issuer", paste: true, issuer: true },
      { name: "#24269 rejects a pasted callback with another state", paste: true, pasted: "state", error: "belongs to a different sign-in" },
      { name: "rejects a pasted callback with another path", paste: true, pasted: "path", error: "does not match this sign-in's redirect URI" },
      { name: "rejects a pasted authorization error", paste: true, pasted: "error", error: "access_denied" },
      { name: "rejects a pasted value that is not a full redirect URL", paste: true, pasted: "partial", error: "Expected the full redirect URL" },
      { name: "#24292 closes while the browser has an idle connection", idleSocket: true },
      { name: "#24320 a busy refresh lock falls back to the browser", lock: "busy" },
      { name: "#24321 an unavailable refresh lock stops sign-in", lock: "unavailable" },
      { name: "#24340 timeout while waiting for another process's refresh lock", lock: "cancel" },
      { name: "#24336 explicit CIMD fails before registration when documents are unsupported", requireCimd: true },
      { name: "#24319 persists a refresh under the store lock", lockedRefresh: true },
      { name: "#21415 configured dynamic client name", clientName: "Fixture client" },
      { name: "explicit scope", scope: "issues:read" },
      { name: "configured callback path gets an ephemeral port", callbackUrl: "http://127.0.0.1/oauth/done" },
      { name: "#21414 configured callback URL retains its fixed port", fixedPort: true, scope: "issues:read", nextTurn: true },
      { name: "preconfigured client ID skips registration", clientId: "static-client" },
      { name: "#21418 credentials are used on the next turn", nextTurn: true },
      { name: "expired access token refreshes before the turn", nextTurn: true, expire: true },
      { name: "session teardown uses the initialized bearer", nextTurn: true, teardown: true },
      { name: "logout removes all saved credentials", logout: true },
      { name: "#20064 keeps credentials separate for two servers sharing a URL", separateAccounts: true },
      { name: "#21417 deadline covers waiting for approval", stall: "approval" },
      { name: "#21417 deadline covers stalled discovery", stall: "discovery" },
      { name: "#24338 deadline covers stalled client registration", stall: "register" },
      { name: "#24339 deadline covers stalled token exchange", stall: "token" },
    ]) {
      await runScenario(`MCP OAuth login: ${fixture.name}`, async env => {
        const registrations: Record<string, unknown>[] = [];
        const grants: URLSearchParams[] = [];
        const opened: URL[] = [];
        const authenticated: string[] = [];
        const closed: string[] = [];
        let discoveryStarted = false;
        let pasteRedirect: URL | undefined;
        let callbackReply: { status: number; contentType: string | null; body: string } | undefined;
        let idleConnection: ReturnType<typeof createConnection> | undefined;
        let idleClosed: Promise<unknown> | undefined;
        let refreshLockHeld = false;
        const stateFile = join(env.agentDir, "mcp-oauth", "issues.json");
        const lockPath = stateFile + ".refresh.lock";
        let active = "access-one";
        const hold = async () => {
          await Bun.sleep(2000);
          return new Response(null, { status: 503 });
        };
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const url = new URL(req.url);
          const base = url.origin;
          const resource = `${base}/mcp`;
          switch (url.pathname) {
            case "/.well-known/oauth-protected-resource/mcp":
              return Response.json({ resource, authorization_servers: [base], scopes_supported: ["issues:default"] });
            case "/.well-known/oauth-authorization-server":
              discoveryStarted = true;
              if (fixture.stall === "discovery") return hold();
              return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
                response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
                authorization_response_iss_parameter_supported: fixture.issuer ?? false });
            case "/register": {
              const metadata = await req.json();
              registrations.push(metadata);
              if (fixture.stall === "register") return hold();
              return Response.json({ ...metadata, client_id: "dynamic-client" }, { status: 201 });
            }
            case "/authorize": {
              opened.push(url);
              if (fixture.stall === "approval") return new Response("waiting for approval");
              const redirect = new URL(url.searchParams.get("redirect_uri")!);
              redirect.searchParams.set("code", "fixture-code");
              redirect.searchParams.set("state", url.searchParams.get("state")!);
              if (fixture.issuer) redirect.searchParams.set("iss", base);
              if (fixture.paste) {
                pasteRedirect = redirect;
                return new Response("copy this redirect");
              }
              if (fixture.wrongCallback) {
                redirect.pathname = "/oauth/callback";
                const reply = await fetch(redirect, { signal: AbortSignal.timeout(2500) });
                callbackReply = { status: reply.status, contentType: reply.headers.get("content-type"), body: await reply.text() };
                return new Response("callback submitted");
              }
              if (fixture.idleSocket) {
                idleConnection = createConnection({ host: redirect.hostname, port: Number(redirect.port) });
                idleClosed = once(idleConnection, "close");
                await once(idleConnection, "connect");
              }
              return Response.redirect(redirect);
            }
            case "/token": {
              const params = new URLSearchParams(await req.text());
              grants.push(params);
              if (fixture.stall === "token") return hold();
              if (params.get("grant_type") === "refresh_token") {
                if (fixture.revokedGrant) return Response.json({ error: "invalid_grant" }, { status: 400 });
                refreshLockHeld = existsSync(lockPath);
                active = "access-two";
              }
              return Response.json({ access_token: active, refresh_token: "refresh-fixture", token_type: "Bearer", expires_in: 3600 });
            }
            case "/mcp": {
              const auth = req.headers.get("authorization");
              if (auth !== `Bearer ${active}`) {
                return new Response(null, { status: 401, headers: {
                  "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
                } });
              }
              authenticated.push(auth);
              if (req.method === "DELETE") {
                closed.push(auth);
                return new Response(null, { status: 204 });
              }
              const msg = await req.json();
              if (!("id" in msg)) return new Response(null, { status: 202 });
              const result = msg.method === "initialize"
                ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "issues", version: "1" } }
                : msg.method === "tools/list"
                  ? { tools: [{ name: "whoami", description: "Current identity", inputSchema: { type: "object", properties: {} } }] }
                  : { content: [{ type: "text", text: active }] };
              return Response.json({ jsonrpc: "2.0", id: msg.id, result },
                { headers: { "MCP-Session-Id": "oauth-session" } });
            }
            default:
              return new Response(null, { status: 404 });
          }
        } });
        const browser = join(env.cwd, "xdg-open");
        writeFileSync(browser, '#!/bin/sh\ncurl --silent --location --max-time 3 "$1" >/dev/null\n', { mode: 0o755 });
        env.env.PATH = `${env.cwd}:${env.env.PATH}`;
        const resource = new URL("/mcp", server.url).href;
        let port: number | undefined;
        if (fixture.fixedPort) {
          const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
          port = probe.port;
          probe.stop(true);
        }
        const callback = port ? `http://localhost:${port}/oauth/done` : fixture.callbackUrl;
        writeMcpConfig(env, { mcpServers: { issues: { url: resource, exposure: "direct", oauth: {
          clientName: fixture.clientName, scope: fixture.scope, clientId: fixture.clientId, callbackUrl: callback,
          clientRegistration: fixture.requireCimd ? "cimd" : undefined,
        } } } });
        try {
          if (fixture.lock) {
            mkdirSync(join(env.agentDir, "mcp-oauth"), { recursive: true });
            if (fixture.lock === "unavailable") {
              // A path with no writable parent fails the lock operation before any discovery.
              rmSync(join(env.agentDir, "mcp-oauth"), { recursive: true });
              writeFileSync(join(env.agentDir, "mcp-oauth"), "not a directory");
            } else {
              writeFileSync(lockPath, "other process");
              writeFileSync(stateFile, JSON.stringify({
                serverUrl: resource,
                clientInformation: { client_id: "stored-client", redirect_uris: ["http://127.0.0.1:1/callback"] },
                tokens: { access_token: "saved-access", refresh_token: "saved-refresh", token_type: "Bearer" },
                discovery: {
                  authorizationServerUrl: server.url.origin,
                  authorizationServerMetadata: {
                    issuer: server.url.origin,
                    authorization_endpoint: new URL("/authorize", server.url).href,
                    token_endpoint: new URL("/token", server.url).href,
                    registration_endpoint: new URL("/register", server.url).href,
                    response_types_supported: ["code"],
                  },
                },
              }), { mode: 0o600 });
            }
          }
          const timeout = fixture.stall || fixture.lock === "cancel" ? "0.5" : fixture.lock === "busy" ? "10" : "5";
          const args = ["mcp", "login", "issues", "--timeout", timeout];
          const login = await (async () => {
            if (!fixture.paste) return runMito(bin, args, env);
            const proc = Bun.spawn([bin, ...args], { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
            const stdout = new Response(proc.stdout).text();
            const stderr = new Response(proc.stderr).text();
            const started = performance.now();
            try {
              while (pasteRedirect === undefined && proc.exitCode === null && performance.now() - started < 4000) {
                await Bun.sleep(20);
              }
              assert(pasteRedirect, "browser did not return a redirect to paste");
              if (fixture.revokedGrant) {
                const pending = JSON.parse(readFileSync(stateFile, "utf8"));
                assert(pending.oauthState && pending.codeVerifier, "pending authorization was not persisted");
                writeFileSync(stateFile, JSON.stringify({
                  ...pending,
                  tokens: { access_token: "rejected-token", refresh_token: "revoked-fixture", token_type: "Bearer" },
                }));
                const failedRefresh = await runJson(env, []);
                assert(failedRefresh.code === 0 && grants.length === 1 && grants[0].get("grant_type") === "refresh_token",
                  JSON.stringify(grants));
                const after = JSON.parse(readFileSync(stateFile, "utf8"));
                assert(after.oauthState === pending.oauthState && after.codeVerifier === pending.codeVerifier,
                  "failed refresh invalidated the pending sign-in");
                assert(!after.tokens && registrations.length === 1, JSON.stringify(after));
              }
              if (fixture.pasted === "state") pasteRedirect.searchParams.set("state", "other-sign-in");
              if (fixture.pasted === "path") pasteRedirect.pathname += "/other";
              if (fixture.pasted === "error") {
                pasteRedirect.searchParams.delete("code");
                pasteRedirect.searchParams.set("error", "access_denied");
              }
              const pasted = fixture.pasted === "empty" ? "  "
                : fixture.pasted === "partial" ? "code=fixture-code"
                  : ` ${pasteRedirect.href} `;
              proc.stdin.write(pasted + "\n");
              proc.stdin.end();
              return { code: await proc.exited, stdout: await stdout, stderr: await stderr, ms: performance.now() - started };
            } finally {
              if (proc.exitCode === null) proc.kill("SIGKILL");
              await proc.exited;
            }
          })();
          if (fixture.error || fixture.wrongCallback || fixture.lock === "unavailable" || fixture.lock === "cancel" || fixture.requireCimd) {
            assert(login.code === 1 && grants.length === 0, JSON.stringify(login));
            if (fixture.error) assert(login.stderr.includes(fixture.error), login.stderr);
            if (fixture.wrongCallback) {
              const deadline = performance.now() + 15_000;
              while (!callbackReply && performance.now() < deadline) await Bun.sleep(20);
              assert(callbackReply?.status === 400 && callbackReply.contentType === "text/html; charset=utf-8"
                && callbackReply.body.includes("Unexpected redirect URI"), JSON.stringify(callbackReply));
              assert(login.stderr.includes("arrived on another redirect URI"), login.stderr);
            }
            if (fixture.lock === "unavailable") assert(login.stderr.includes("failed to acquire OAuth refresh lock"), login.stderr);
            if (fixture.lock === "cancel") {
              assert(login.ms < 1500 && login.stderr.includes("not completed within 0.5s"), JSON.stringify(login));
              assert(readFileSync(lockPath, "utf8") === "other process", "cancellation removed the held lock");
              assert(JSON.parse(readFileSync(stateFile, "utf8")).tokens.access_token === "saved-access", "cancellation changed the saved access token");
            }
            if (fixture.lock) assert(!discoveryStarted && opened.length === 0, JSON.stringify(opened));
            if (fixture.requireCimd) {
              assert(discoveryStarted && opened.length === 0 && registrations.length === 0
                && login.stderr.includes("does not support Client ID Metadata Documents"), JSON.stringify(login));
            }
            return "sign-in ended before token exchange";
          }
          if (fixture.stall) {
            assert(login.code === 1 && login.ms < 1500 && login.stderr.includes("not completed within 0.5s"), JSON.stringify(login));
            const beforeBrowser = fixture.stall === "discovery" || fixture.stall === "register";
            assert(discoveryStarted && opened.length === (beforeBrowser ? 0 : 1), JSON.stringify(opened));
            if (fixture.stall === "register") assert(registrations.length === 1 && grants.length === 0, JSON.stringify(registrations));
            if (fixture.stall === "token") assert(grants.length === 1, "token exchange did not start");
            assert(!existsSync(join(env.agentDir, "mcp-auth.json")), "incomplete login wrote committed tokens");
            return "deadline ended the live sign-in";
          }
          assert(login.code === 0 && login.stdout.includes('Signed in to MCP server "issues"'), JSON.stringify(login));
          const store = join(env.agentDir, "mcp-auth.json");
          assert(readFileSync(store, "utf8").includes("access-one"), "shared OAuth store omitted the completed authorization");
          const exchange = grants.at(-1);
          assert(opened.length === 1 && grants.length === (fixture.revokedGrant ? 2 : 1)
            && exchange?.get("code") === "fixture-code", "missing callback exchange");
          const redirect = opened[0].searchParams.get("redirect_uri");
          assert(redirect && exchange.get("redirect_uri") === redirect, JSON.stringify(exchange));
          if (fixture.registration || fixture.clientName) {
            assert(registrations.length === 1 && registrations[0].application_type === "native"
              && registrations[0].client_name === (fixture.clientName ?? "pi")
              && JSON.stringify(registrations[0].redirect_uris) === JSON.stringify([redirect]), JSON.stringify(registrations));
            assert(opened[0].searchParams.get("client_id") === "dynamic-client", opened[0].href);
          }
          if (fixture.clientId) {
            assert(registrations.length === 0 && opened[0].searchParams.get("client_id") === fixture.clientId, "static client was not used");
          }
          if (fixture.scope) assert(opened[0].searchParams.get("scope") === fixture.scope, opened[0].href);
          if (fixture.callbackUrl) {
            const callbackTarget = new URL(redirect);
            assert(callbackTarget.hostname === "127.0.0.1" && callbackTarget.port.length > 0
              && callbackTarget.pathname === new URL(fixture.callbackUrl).pathname, redirect);
          }
          if (port) assert(redirect === callback, redirect);
          if (fixture.idleSocket) {
            assert(idleClosed, "the browser did not open the unused connection");
            assert(await Promise.race([idleClosed.then(() => true), Bun.sleep(2000).then(() => false)]),
              "callback shutdown left the unused connection open");
          }
          if (fixture.lock === "busy") {
            assert(login.ms >= 5000 && readFileSync(lockPath, "utf8") === "other process", JSON.stringify(login));
            assert(grants.map(grant => grant.get("grant_type")).join(",") === "authorization_code", JSON.stringify(grants));
          }
          if (fixture.lockedRefresh) {
            const refresh = await runMito(bin, args, env);
            assert(refresh.code === 0 && opened.length === 1 && registrations.length === 1, JSON.stringify(refresh));
            assert(grants.map(grant => grant.get("grant_type")).join(",") === "authorization_code,refresh_token", JSON.stringify(grants));
            assert(grants.at(-1)?.get("client_id") === "dynamic-client", JSON.stringify(grants));
            assert(refreshLockHeld && !existsSync(lockPath), "refresh did not acquire and release the store lock");
            assert(JSON.parse(readFileSync(stateFile, "utf8")).tokens.access_token === "access-two", "refresh was not persisted");
          }
          if (fixture.nextTurn) {
            if (fixture.expire) {
              const state = JSON.parse(readFileSync(stateFile, "utf8"));
              state.tokensExpireAt = Date.now() - 1000;
              writeFileSync(stateFile, JSON.stringify(state));
            }
            mock.setTurns([{ toolCalls: [{ id: "identity", name: "mcp__issues__whoami", args: {} }] }, { text: "done" }]);
            const turn = await runJson(env, []);
            assert(turn.code === 0 && turn.ends.get("identity")?.text === active, JSON.stringify(turn.ends.get("identity")));
            assert(authenticated.length > 0 && grants.length === (fixture.expire ? 2 : 1), JSON.stringify(authenticated));
            if (fixture.teardown) assert(closed.length === 1 && closed[0] === "Bearer access-one", JSON.stringify(closed));
          }
          if (fixture.logout) {
            const logout = await runMito(bin, ["mcp", "logout", "issues"], env);
            assert(logout.code === 0 && !existsSync(stateFile) && !readFileSync(store, "utf8").includes("access-one"), JSON.stringify(logout));
            const list = await runMito(bin, ["mcp", "list", "--json"], env);
            assert(!list.stdout.includes("whoami"), list.stdout);
          }
          if (fixture.separateAccounts) {
            active = "access-personal";
            writeMcpConfig(env, { mcpServers: { issues: { url: resource }, personal: { url: resource, exposure: "direct" } } });
            const second = await runMito(bin, ["mcp", "login", "personal", "--timeout", "5"], env);
            assert(second.code === 0, second.stdout + second.stderr);
            const saved = JSON.parse(readFileSync(store, "utf8"));
            assert(saved[`mcp__issues|${resource}`]?.tokens?.access_token === "access-one"
              && saved[`mcp__personal|${resource}`]?.tokens?.access_token === "access-personal", JSON.stringify(saved));
            const logout = await runMito(bin, ["mcp", "logout", "issues"], env);
            const remaining = JSON.parse(readFileSync(store, "utf8"));
            assert(logout.code === 0 && remaining[`mcp__issues|${resource}`] === undefined
              && remaining[`mcp__personal|${resource}`]?.tokens?.access_token === "access-personal", JSON.stringify(remaining));
            mock.setTurns([{ toolCalls: [{ id: "identity", name: "mcp__personal__whoami", args: {} }] }, { text: "done" }]);
            const turn = await runJson(env, []);
            assert(turn.ends.get("identity")?.text === "access-personal", JSON.stringify(turn.ends.get("identity")));
          }
          return "verified the live authorization exchange and its persisted state";
        } finally {
          idleConnection?.destroy();
          server.stop(true);
        }
      });
    }

    await runScenario("MCP OAuth #20049 concurrent processes share one refresh", async env => {
      const clients = 3;
      const allRejected = Promise.withResolvers<void>();
      let rejected = 0;
      let refreshedCalls = 0;
      const refreshGrants: Array<string | null> = [];
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        if (new URL(req.url).pathname === "/token") {
          const params = new URLSearchParams(await req.text());
          refreshGrants.push(params.get("refresh_token"));
          if (refreshGrants.length !== 1 || params.get("refresh_token") !== "refresh-old") {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          return Response.json({ access_token: "access-new", refresh_token: "refresh-new",
            token_type: "Bearer", expires_in: 3600 });
        }
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        const msg = await req.json();
        if (!("id" in msg)) return new Response(null, { status: 202 });
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
        if (msg.method === "tools/list") return reply({ tools: [{ name: "identity", inputSchema: { type: "object" } }] });
        const authorization = req.headers.get("authorization");
        if (authorization === "Bearer access-old") {
          if (++rejected === clients) allRejected.resolve();
          await allRejected.promise;
          return new Response(null, { status: 401 });
        }
        if (authorization !== "Bearer access-new") return new Response(null, { status: 401 });
        refreshedCalls++;
        return reply({ content: [{ type: "text", text: "refreshed" }] });
      } });
      const resource = new URL("/mcp", server.url).href;
      const dir = join(env.agentDir, "mcp-oauth");
      const state = join(dir, "shared.json");
      mkdirSync(dir, { recursive: true });
      writeFileSync(state, JSON.stringify({
        serverUrl: resource,
        tokens: { access_token: "access-old", refresh_token: "refresh-old", token_type: "Bearer" },
        tokensExpireAt: Date.now() + 3_600_000,
        clientInformation: { client_id: "fixture-client", token_endpoint_auth_method: "none" },
        discovery: {
          authorizationServerUrl: server.url.origin,
          authorizationServerMetadata: {
            issuer: server.url.origin, authorization_endpoint: new URL("/authorize", server.url).href,
            token_endpoint: new URL("/token", server.url).href, response_types_supported: ["code"],
          },
        },
      }), { mode: 0o600 });
      writeMcpConfig(env, { mcpServers: { shared: { url: resource, exposure: "direct" } } });
      mock.setTurns(Array.from({ length: clients }, () => ({
        toolCalls: [{ id: "identity", name: "mcp__shared__identity", args: {} }],
      })));
      try {
        const settled = await Promise.allSettled(Array.from({ length: clients }, () => runJson(env, [])));
        for (const run of settled) {
          if (run.status === "rejected") throw run.reason;
          const result = run.value.ends.get("identity");
          assert(run.value.code === 0 && result && !result.isError && result.text === "refreshed",
            JSON.stringify(result) + run.value.stderr);
        }
        assert(rejected === clients && refreshedCalls === clients && JSON.stringify(refreshGrants) === '["refresh-old"]',
          JSON.stringify({ rejected, refreshedCalls, refreshGrants }));
        assert(JSON.parse(readFileSync(state, "utf8")).tokens.refresh_token === "refresh-new", "refresh was not persisted");
        assert(!existsSync(state + ".refresh.lock"), "the refresh lock was left behind");
        return "three callers reused one persisted token rotation";
      } finally {
        allRejected.resolve();
        server.stop(true);
      }
    });

    for (const fixture of [
      { id: 24285, kind: "metadata-issuer", error: /issuer.*mismatch|expected.*issuer/i, browser: false },
      { id: 24286, kind: "authorization-url", error: /invalid authorization endpoint/i, browser: false },
      { id: 24288, kind: "response-issuer", error: /issuer.*mismatch|expected.*issuer/i, browser: true },
      { id: 24291, kind: "malformed-target", error: /bad request/i, browser: true },
    ]) {
      await runScenario(`MCP OAuth #${fixture.id}: ${fixture.kind}`, async env => {
        let browserVisits = 0;
        let registrations = 0;
        let exchangeAttempts = 0;
        let callbackReply = "";
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const url = new URL(req.url);
          const base = url.origin;
          switch (url.pathname) {
            case "/.well-known/oauth-protected-resource/mcp":
              return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
            case "/.well-known/oauth-authorization-server":
              return Response.json({
                issuer: fixture.kind === "metadata-issuer" ? `${base}/another-issuer` : base,
                authorization_endpoint: fixture.kind === "authorization-url" ? "file:///tmp/fixture" : `${base}/authorize`,
                token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
                response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
                authorization_response_iss_parameter_supported: true,
              });
            case "/register":
              registrations++;
              return Response.json({ ...await req.json(), client_id: "fixture-client" }, { status: 201 });
            case "/authorize": {
              browserVisits++;
              const redirect = new URL(url.searchParams.get("redirect_uri")!);
              if (fixture.kind === "malformed-target") {
                const socket = createConnection({ host: redirect.hostname, port: Number(redirect.port) });
                try {
                  socket.setEncoding("utf8");
                  socket.on("data", chunk => { callbackReply += chunk; });
                  socket.setTimeout(2000, () => socket.destroy(new Error("callback did not respond")));
                  await once(socket, "connect");
                  socket.write("GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
                  await once(socket, "end");
                } finally {
                  socket.destroy();
                }
                return new Response("callback submitted");
              }
              redirect.searchParams.set("code", "fixture-code");
              redirect.searchParams.set("state", url.searchParams.get("state")!);
              redirect.searchParams.set("iss", `${base}/another-issuer`);
              return Response.redirect(redirect);
            }
            case "/token":
              exchangeAttempts++;
              return Response.json({ access_token: "unexpected-token", token_type: "Bearer" });
            default:
              return new Response(null, { status: 404 });
          }
        } });
        writeFileSync(join(env.cwd, "xdg-open"), '#!/bin/sh\nexec curl --silent --location --max-time 3 "$1" >/dev/null\n', { mode: 0o755 });
        env.env.PATH = `${env.cwd}:${env.env.PATH}`;
        writeMcpConfig(env, { mcpServers: { issues: { url: new URL("/mcp", server.url).href } } });
        try {
          const result = await runMito(bin, ["mcp", "login", "issues", "--timeout", "5"], env);
          assert(result.code === 1 && fixture.error.test(result.stderr), result.stdout + result.stderr);
          assert(browserVisits === Number(fixture.browser) && registrations === Number(fixture.browser),
            `unexpected browser or registration requests (${browserVisits}, ${registrations})`);
          assert(exchangeAttempts === 0 && !existsSync(join(env.agentDir, "mcp-auth.json")), "login committed credentials");
          if (fixture.kind === "malformed-target") {
            const deadline = performance.now() + 2000;
            while (!callbackReply.includes("Bad request") && performance.now() < deadline) {
              await Bun.sleep(10);
            }
            const [head, body] = callbackReply.split("\r\n\r\n");
            assert(head?.startsWith("HTTP/1.1 400 Bad Request\r\n") && /\r\nCache-Control: no-store\r\n/i.test(head)
              && body?.includes("Bad request"), callbackReply);
          }
          return "live sign-in rejected the response before token exchange";
        } finally {
          server.stop(true);
        }
      });
    }

    await runScenario("MCP OAuth #20066 logout removes a legacy URL-keyed entry", async env => {
      const url = "https://mcp.example.invalid/mcp";
      const store = join(env.agentDir, "mcp-auth.json");
      writeMcpConfig(env, { mcpServers: { work: { url } } });
      writeFileSync(store, JSON.stringify({
        [url]: { serverUrl: url, tokens: { access_token: "legacy-fixture", token_type: "Bearer" } },
      }), { mode: 0o600 });
      const result = await runMito(bin, ["mcp", "logout", "work"], env);
      assert(result.code === 0 && result.stdout.includes('Signed out of MCP server "work"'), result.stdout + result.stderr);
      assert(Object.keys(JSON.parse(readFileSync(store, "utf8"))).length === 0, "legacy credential remained in the store");
      const repeated = await runMito(bin, ["mcp", "logout", "work"], env);
      assert(repeated.code === 0 && Object.keys(JSON.parse(readFileSync(store, "utf8"))).length === 0, repeated.stderr);
      return "legacy entry removed and repeated logout left the store empty";
    });

    await runScenario("Stateful HTTP resumes an unanswered SSE response", async (env) => {
      httpMcp.state.resumedEventId = null;
      writeMcpConfig(env, { mcpServers: { wire: { url: `${httpMcp.url}/mcp-resume`, exposure: "direct" } } });
      mock.setTurns([{ toolCalls: [{ id: "resumed", name: "mcp__wire__resume", args: {} }] }, { text: "done" }]);
      const res = await runJson(env, []);
      assert(res.code === 0, res.stderr);
      const result = res.ends.get("resumed");
      assert(result && !result.isError && result.text === "RESUMED", JSON.stringify(result));
      assert(httpMcp.state.resumedEventId === "checkpoint", "client did not resume from Last-Event-ID");
      return "response recovered on GET using the session and event ID";
    });

    for (const sse of [false, true]) {
      for (const kind of ["hybrid", "result-and-error", "wrong-id", "version", "missing-result", "string-id"]) {
        await runScenario(`HTTP ${sse ? "SSE" : "JSON"} response envelope: ${kind}`, async (env) => {
          const url = `${httpMcp.url}/mcp-envelope?kind=${kind}${sse ? "&sse" : ""}`;
          writeMcpConfig(env, { mcpServers: { wire: { url, exposure: "direct" } } });
          mock.setTurns([{ toolCalls: [{ id: "envelope", name: "mcp__wire__probe", args: {} }] }, { text: "done" }]);
          const res = await runJson(env, []);
          assert(res.code === 0, res.stderr);
          assert(toolDefMap(res.reqs[0]).has("mcp__wire__probe"), "fixture tools were never advertised");
          const result = res.ends.get("envelope");
          assert(result && result.isError === (kind !== "string-id"), JSON.stringify(result));
          if (kind === "string-id") {
            assert(result.text === "fixture reply", result.text);
          } else {
            const expected = sse ? "stream ended without a response" : "Invalid HTTP MCP JSON-RPC response";
            assert(result.text.includes(expected), result.text);
          }
          return result.text;
        });
      }
    }

    for (const fixture of [
      { kind: "header", expected: "HEADER:value", error: false },
      { kind: "refresh-header", expected: "HEADER:value", error: false },
      { kind: "roots", expected: "ROOTS:[{\"uri\":\"file://", error: false },
      { kind: "sampling", expected: "input this client does not provide", error: true },
      { kind: "never-completes", expected: "still asks for input after 16 rounds", error: true },
    ]) {
      await runScenario(`Stateless HTTP tool call: ${fixture.kind}`, async (env) => {
        httpMcp.state.dynCalls = 0;
        const url = `${httpMcp.url}/mcp-stateless?case=${fixture.kind}`;
        writeMcpConfig(env, { mcpServers: { wire: { url, exposure: "direct" } } });
        mock.setTurns([{ toolCalls: [{ id: "stateless", name: "mcp__wire__sl_echo", args: { v: "value" } }] }, { text: "done" }]);
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        const result = res.ends.get("stateless");
        assert(result && result.isError === fixture.error && result.text.includes(fixture.expected), JSON.stringify(result));
        if (fixture.kind === "refresh-header") assert(httpMcp.state.dynCalls === 1, "the stale header was rejected more or less than once");
        return result.text;
      });
    }

    for (const fixture of [
      { kind: "roots", expected: "ROOT_URI=file://" },
      { kind: "hybrid", expected: "MIXED_REPLY=false" },
      { kind: "wrong-id", expected: "PATH_OK=true" },
      { kind: "invalid-json", expected: "PATH_OK=true" },
      { kind: "missing-result", expected: "PATH_OK=true" },
    ]) {
      await runScenario(`Stdio incoming JSON-RPC: ${fixture.kind}`, async (env) => {
        const server = createStdioMcpServerScript(env.root);
        writeMcpConfig(env, { mcpServers: { wire: {
          command: process.execPath, args: [server], exposure: "direct", env: { E2E_MCP_CASE: fixture.kind },
        } } });
        mock.setTurns([{ toolCalls: [{ id: "stdio", name: "mcp__wire__env_echo", args: {} }] }, { text: "done" }]);
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        const result = res.ends.get("stdio");
        assert(result && !result.isError && result.text.includes(fixture.expected), JSON.stringify(result));
        return result.text;
      });
    }

    for (const fixture of [
      { id: 20027, kind: "prompts-only", methods: ["initialize"], spawns: 1, noTools: true },
      { id: 20042, kind: "resources", methods: ["initialize", "tools/list"], spawns: 1 },
      { id: 20028, kind: "stateless-stay", methods: ["initialize", "server/discover", "tools/list", "tools/call"], spawns: 1, call: true },
      { id: 20029, kind: "stateless-exit", methods: ["initialize", "server/discover", "tools/list"], spawns: 2 },
      { id: 20030, kind: "stateless-refuse", methods: ["initialize", "server/discover", "server/discover", "tools/list"], spawns: 2 },
      { id: 20031, kind: "stateless-fail", methods: ["initialize", "server/discover", "server/discover"], spawns: 2, error: "This connection serves the handshake protocol era" },
      { id: 20031, kind: "stateless-timeout", methods: ["initialize", "server/discover"], spawns: 1, error: "timed out" },
      { id: 24232, kind: "stateless-stay", methods: ["initialize", "server/discover", "tools/list", "tools/call"], spawns: 1, call: true },
      { id: 24211, kind: "old-revision", revision: "2024-11-05", methods: ["initialize", "tools/list"], spawns: 1 },
      { id: 24211, kind: "unknown-revision", revision: "1999-01-01", methods: ["initialize"], spawns: 1, error: "unsupported protocol version" },
    ]) {
      await runScenario(`Stdio discovery #${fixture.id}: ${fixture.kind}`, async env => {
        const server = createStdioMcpServerScript(env.root);
        const log = join(env.root, "requests.jsonl");
        writeMcpConfig(env, { mcpServers: { trace: {
          command: process.execPath, args: [server, "", log], exposure: "direct", timeoutMs: fixture.kind === "stateless-timeout" ? 600 : 3000,
          env: { E2E_MCP_CASE: fixture.kind, E2E_MCP_TRACE: "1", E2E_MCP_PROTOCOL: fixture.revision },
        } } });
        if (fixture.call) {
          mock.setTurns([{ toolCalls: [{ id: "echo", name: "mcp__trace__echo", args: { data: {} } }] }, { text: "done" }]);
          const res = await runJson(env, []);
          assert(res.code === 0 && res.ends.get("echo")?.text === "stateless echo", res.stderr + res.stdout);
        } else {
          const list = await runMito(bin, fixture.error ? ["mcp", "list"] : ["mcp", "list", "--json"], env);
          if (fixture.error) {
            assert(list.code === 1 && (list.stdout + list.stderr).includes(fixture.error), list.stdout + list.stderr);
          } else {
            assert(list.code === 0, list.stdout + list.stderr);
            const payload = JSON.parse(list.stdout);
            const trace = (Array.isArray(payload) ? payload : payload.servers).find((s: Record<string, unknown>) => s.name === "trace");
            assert((trace?.state ?? trace?.status) === "connected", list.stdout);
            assert(Array.isArray(trace.tools) && (trace.tools.length === 0) === Boolean(fixture.noTools), list.stdout);
          }
        }
        const requests = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
        assert(requests.map(r => r.method).join(",") === fixture.methods.join(","), JSON.stringify(requests));
        assert(new Set(requests.map(r => r.pid)).size === fixture.spawns, JSON.stringify(requests));
        if (fixture.call) {
          for (const req of requests.slice(1)) {
            const meta = req.params?._meta;
            assert(meta?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28"
              && meta["io.modelcontextprotocol/logLevel"] === "info", JSON.stringify(req));
          }
        }
        return requests.map(r => r.method).join(", ");
      });
    }

    for (const fixture of [
      { id: 24262, kind: "oversized", expected: "ECHO:following frame" },
      { id: 24263, kind: "missing-newline", expected: "incomplete JSON-RPC message", error: true },
      { id: 24212, kind: "structured-missing", expected: "" },
      { id: 24213, kind: "structured-values", expected: "" },
      { id: 24273, kind: "structured-model-text", expected: JSON.stringify([{ id: 1 }], null, 2) },
      { id: 24295, kind: "limit-output", expected: "x".repeat(20 * 1024) },
      { id: 24298, kind: "utf8-output", expected: "" },
    ]) {
      await runScenario(`Stdio tool results #${fixture.id}: ${fixture.kind}`, async env => {
        const server = createStdioMcpServerScript(env.root);
        writeMcpConfig(env, { mcpServers: { wire: {
          command: process.execPath, args: [server], exposure: "direct",
          env: { E2E_MCP_CASE: fixture.kind === "structured-model-text" ? "structured-values" : fixture.kind },
        } } });
        const values = [[{ id: 1 }, { id: 2 }], null, "text", 3, false];
        const calls: ToolCallSpec[] = fixture.kind === "structured-values"
          ? values.map((value, i) => ({ id: `value-${i}`, name: "mcp__wire__structured_only", args: { value } }))
          : fixture.kind === "structured-missing"
          ? [
            { id: "result", name: "mcp__wire__structured_only", args: {} },
            { id: "invalid", name: "mcp__wire__structured_only", args: { invalid: true } },
          ]
          : fixture.kind === "structured-model-text"
          ? [{ id: "result", name: "mcp__wire__structured_only", args: { value: [{ id: 1 }] } }]
          : [{ id: "result", name: fixture.kind.endsWith("-output") ? "mcp__wire__big_output" : "mcp__wire__echo",
            args: { text: "following frame" } }];
        mock.setTurns([{ toolCalls: calls }, { text: "done" }]);
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        if (fixture.kind === "structured-values") {
          values.forEach((value, i) => {
            const result = res.ends.get(`value-${i}`);
            assert(result && !result.isError && JSON.stringify(JSON.parse(result.text)) === JSON.stringify(value), JSON.stringify(result));
          });
          return "array, null, string, number and boolean preserved";
        }
        const result = res.ends.get("result");
        assert(result && result.isError === Boolean(fixture.error), JSON.stringify(result));
        if (fixture.kind === "structured-missing") {
          assert(JSON.parse(result.text).ok === true, result.text);
          const invalid = res.ends.get("invalid");
          assert(invalid?.isError && invalid.text.includes("Invalid MCP tools/call result"), JSON.stringify(invalid));
        } else if (fixture.kind === "structured-model-text" || fixture.kind === "limit-output") {
          assert(result.text === fixture.expected, `unexpected formatted text (${result.text.length} characters)`);
          if (fixture.kind === "limit-output") {
            assert(result.content.some(block => block.type === "image" && block.data === TINY_PNG_BASE64), "missing image");
          }
        } else if (fixture.kind === "utf8-output") {
          const payload = result.text.slice(result.text.indexOf("\n\n") + 2);
          const [head, omitted, tail] = payload.split(/…(\d+) chars truncated…/);
          assert(tail?.endsWith("end") && !payload.includes("\uFFFD"), "the truncation split a character");
          assert(Buffer.byteLength(head) <= 10240 && Buffer.byteLength(tail) <= 10240, "a retained half exceeds its byte budget");
          assert([...head].length + Number(omitted) + [...tail].length === 20004, "wrong omitted character count");
        } else {
          assert(result.text.includes(fixture.expected), result.text);
        }
        return "verified the tool result received by the compiled client";
      });
    }

    await runScenario("HTTP MCP discovery #3505: prompts-only capability", async env => {
      const methods: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(req) {
          const msg = await req.json();
          methods.push(msg.method);
          if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
          if (msg.method !== "initialize") return new Response("unexpected method", { status: 400 });
          return Response.json({ jsonrpc: "2.0", id: msg.id, result: {
            protocolVersion: "2025-06-18", capabilities: { prompts: {} },
          } });
        },
      });
      try {
        writeMcpConfig(env, { mcpServers: { prompts: { url: server.url.href } } });
        const list = await runMito(bin, ["mcp", "list", "--json"], env);
        assert(list.code === 0, list.stdout + list.stderr);
        const [entry] = JSON.parse(list.stdout).servers;
        assert(entry.name === "prompts" && entry.state === "connected" && entry.tools.length === 0, list.stdout);
        assert(methods.join(",") === "initialize,notifications/initialized", JSON.stringify(methods));
        return "connected without requesting a tool catalog";
      } finally {
        server.stop(true);
      }
    });

    for (const fixture of [
      { name: "HTTP MCP #20034 retries transient initialization once", status: 503, minDelay: 0 },
      { name: "HTTP MCP initialize honors Retry-After on 429", status: 429, headers: { "Retry-After": "1" }, minDelay: 1000 },
    ]) {
      await runScenario(fixture.name, async env => {
        const attempts = { retry: 0, bad: 0 };
        let firstAttemptAt = 0;
        let retryDelay = 0;
        const server = Bun.serve({
          hostname: "127.0.0.1", port: 0,
          async fetch(req) {
            const msg = await req.json();
            if (!("id" in msg)) return new Response(null, { status: 202 });
            if (new URL(req.url).pathname === "/bad") {
              attempts.bad++;
              return new Response("bad configuration", { status: 400 });
            }
            if (msg.method === "initialize") {
              if (++attempts.retry === 1) {
                firstAttemptAt = performance.now();
                return new Response("busy", { status: fixture.status, headers: fixture.headers });
              }
              retryDelay = performance.now() - firstAttemptAt;
            }
            const result = msg.method === "initialize"
              ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
              : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
            return Response.json({ jsonrpc: "2.0", id: msg.id, result });
          },
        });
        try {
          writeMcpConfig(env, { mcpServers: {
            retry: { url: new URL("/retry", server.url).href },
            bad: { url: new URL("/bad", server.url).href },
          } });
          const list = await runMito(bin, ["mcp", "list"], env);
          assert(list.code === 1 && list.stdout.includes("retry: connected, 1 tool")
            && list.stdout.includes("bad: failed") && list.stdout.includes("400")
            && list.stdout.includes("bad configuration"), list.stdout + list.stderr);
          assert(attempts.retry === 2 && attempts.bad === 1, JSON.stringify(attempts));
          assert(retryDelay >= fixture.minDelay, `initialize retried after ${retryDelay}ms`);
          return `${fixture.status} retried once after ${Math.round(retryDelay)}ms and 400 reported on its first attempt`;
        } finally {
          server.stop(true);
        }
      });
    }

    await runScenario("HTTP MCP #20037 retries a resource read once and surfaces a failed tool call", async env => {
      const attempts = { read: 0, call: 0 };
      let firstReadAt = 0;
      let readRetryDelay = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(req) {
          const msg = await req.json();
          if (!("id" in msg)) return new Response(null, { status: 202 });
          const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
          if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} } });
          if (msg.method === "tools/list") return reply({ tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] });
          if (msg.method === "resources/read") {
            if (++attempts.read === 1) {
              firstReadAt = performance.now();
              return new Response("transient failure", { status: 502, headers: { "Retry-After": "1" } });
            }
            readRetryDelay = performance.now() - firstReadAt;
            return reply({ contents: [{ uri: "docs://a", text: "recovered resource" }] });
          }
          if (msg.method === "tools/call") attempts.call++;
          return new Response("transient failure", { status: 502 });
        },
      });
      try {
        writeMcpConfig(env, { mcpServers: { docs: { url: server.url.href, exposure: "direct" } } });
        mock.setTurns([{ toolCalls: [
          { id: "read", name: "read_mcp_resource", args: { server: "docs", uri: "docs://a" } },
          { id: "call", name: "mcp__docs__echo", args: {} },
        ] }, { text: "done" }]);
        const res = await runJson(env, []);
        const read = res.ends.get("read");
        const call = res.ends.get("call");
        assert(res.code === 0 && read && !read.isError && read.text.includes("recovered resource"), JSON.stringify(read));
        assert(call?.isError && call.text.includes("502"), JSON.stringify(call));
        assert(attempts.read === 2 && attempts.call === 1, JSON.stringify(attempts));
        assert(readRetryDelay >= 1000, `resources/read retried after ${readRetryDelay}ms`);
        return `resource read retried after ${Math.round(readRetryDelay)}ms and tool call attempted once`;
      } finally {
        server.stop(true);
      }
    });

    for (const fixture of [
      { id: 24260, kind: "chunked-frame", text: "x".repeat(16_384) },
      { id: 24261, kind: "mixed-frames", text: "café 🌱" },
    ]) {
      await runScenario(`Stdio framing #${fixture.id}: ${fixture.kind}`, async env => {
        const server = createStdioMcpServerScript(env.root);
        writeMcpConfig(env, { mcpServers: { wire: {
          command: process.execPath, args: [server], exposure: "direct", env: { E2E_MCP_CASE: fixture.kind },
        } } });
        mock.setTurns([{ toolCalls: [{ id: "frame", name: "mcp__wire__echo", args: { text: fixture.text } }] }, { text: "done" }]);
        const res = await runJson(env, []);
        const result = res.ends.get("frame");
        assert(res.code === 0 && result && !result.isError && result.text === `ECHO:${fixture.text}`, res.stderr);
        assert(res.events.filter(event => event.type === "tool_execution_end" && event.toolCallId === "frame").length === 1,
          "expected exactly one tool completion");
        return "reply reassembled across writes and delivered once";
      });
    }

    for (const fixture of [
      { id: 24308, kind: "graceful-close" },
      { kind: "term-close" },
      { id: 24310, kind: "escalated-close" },
    ]) {
      const caseId = fixture.id === undefined ? "" : ` #${fixture.id}`;
      await runScenario(`Stdio shutdown${caseId}: ${fixture.kind}`, async env => {
        const server = createStdioMcpServerScript(env.root);
        const log = join(env.root, "shutdown.jsonl");
        const pidFile = join(env.root, "server.pid");
        writeMcpConfig(env, { mcpServers: { wire: {
          command: process.execPath, args: [server, pidFile, log], env: { E2E_MCP_CASE: fixture.kind },
        } } });
        const result = await runMito(bin, ["mcp", "list"], env);
        const shutdownFinishedAt = performance.timeOrigin + performance.now();
        assert(result.code === 0 && result.stdout.includes("wire: connected"), result.stdout + result.stderr);
        assert(waitDead(Number(readFileSync(pidFile, "utf8")), 2000), "MCP process survived shutdown");
        assert(existsSync(log), "server was killed before seeing stdin close");
        const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
        if (fixture.kind === "graceful-close") {
          assert(events.map(e => e.kind).join(",") === "stdin-closed,flushed", JSON.stringify(events));
          return "server flushed its state after stdin EOF";
        }
        const signalDelay = events[1]?.at - events[0]?.at;
        assert(events[1]?.kind === "term" && signalDelay >= 400 && signalDelay < 1500,
          `expected SIGTERM about 500ms after stdin EOF: ${JSON.stringify(events)}`);
        if (fixture.kind === "term-close") {
          assert(events.map(e => e.kind).join(",") === "stdin-closed,term,exit" && events[2].code === 0,
            JSON.stringify(events));
          return "server received SIGTERM, flushed both pipes, and exited with status 0";
        }
        const heartbeats = events.slice(2);
        assert(events[0].kind === "stdin-closed" && heartbeats.every(e => e.kind === "still-alive")
          && heartbeats.at(-1)?.at - events[1].at >= 1500, JSON.stringify(events));
        const termGrace = shutdownFinishedAt - events[1].at;
        assert(termGrace >= 1950, `shutdown finished only ${termGrace}ms after SIGTERM`);
        assert(waitDead(Number(readFileSync(pidFile + ".child", "utf8")), 2000, true),
          "MCP descendant holding stdout and stderr survived SIGKILL");
        const groupStoppedAfter = performance.timeOrigin + performance.now() - events[1].at;
        assert(groupStoppedAfter < 10_000, `MCP process group took ${groupStoppedAfter}ms to stop after SIGTERM`);
        return `SIGTERM-resistant group was cleaned up after ${Math.round(groupStoppedAfter)}ms`;
      });
    }

    for (const fixture of [
      { tool: "list_mcp_resources", args: { server: "docs" }, expected: "docs://intro" },
      { tool: "list_mcp_resource_templates", args: { server: "docs" }, expected: "docs://pages/{slug}" },
      { tool: "read_mcp_resource", args: { server: "docs", uri: "docs://intro" }, expected: "# docs://intro" },
      { tool: "read_mcp_resource", args: { server: "docs", uri: "docs://unknown" }, expected: "fixture resource missing", error: true },
      { tool: "read_mcp_resource", args: { server: "docs", uri: "docs://image" }, expected: "", image: true },
    ]) {
      await runScenario(`Stdio resource API: ${fixture.args.uri ?? fixture.tool}`, async (env) => {
        const server = createStdioMcpServerScript(env.root);
        writeMcpConfig(env, { mcpServers: { docs: { command: process.execPath, args: [server], exposure: "direct" } } });
        mock.setTurns([{ toolCalls: [{ id: "resource", name: fixture.tool, args: fixture.args }] }, { text: "done" }]);
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        const result = res.ends.get("resource");
        assert(result && result.isError === Boolean(fixture.error), JSON.stringify(result));
        assert(result.text.includes(fixture.expected) && !result.text.includes("ui://"), result.text);
        if (fixture.image) {
          assert(result.content.some(block => block.type === "image" && block.data === TINY_PNG_BASE64), JSON.stringify(result));
        }
        return fixture.image ? "image resource preserved" : result.text;
      });
    }
    await runScenario("[#20027] stdio connects without requesting a tool catalog", async env => {
      const script = createStdioMcpServerScript(env.root);
      const log = join(env.root, "requests.jsonl");
      writeMcpConfig(env, { mcpServers: { prompts: {
        command: process.execPath, args: [script, "", log],
        env: { E2E_MCP_CASE: "prompts-only", E2E_MCP_TRACE: "1" },
      } } });
      const list = await runMito(bin, ["mcp", "list", "--json"], env);
      assert(list.code === 0, list.stdout + list.stderr);
      const [entry] = JSON.parse(list.stdout).servers;
      assert(entry.name === "prompts" && entry.state === "connected" && entry.tools.length === 0, list.stdout);
      const requests = parseJsonLines(readFileSync(log, "utf8"));
      assert(requests.map(request => request.method).join(",") === "initialize", JSON.stringify(requests));
      return "initialize was the only request";
    });

    const stdioNegotiation = async (env: IsolatedEnv, kind: string) => {
      const script = createStdioMcpServerScript(env.root);
      const log = join(env.root, kind + ".jsonl");
      writeMcpConfig(env, { mcpServers: { wire: {
        command: process.execPath, args: [script, "", log], timeoutMs: 1500,
        env: { E2E_MCP_CASE: kind, E2E_MCP_TRACE: "1" },
      } } });
      const list = await runMito(bin, ["mcp", "list"], env);
      const requests = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const methods = requests.map(request => request.method).join(",");
      const firstPid = requests[0].pid;
      const secondProcess = requests.filter(request => request.pid !== firstPid);
      return { list, requests, methods, secondProcess };
    };

    for (const fixture of [
      { name: "[#20029] stdio restarts after the first server exits", kind: "stateless-exit",
        methods: ["initialize,server/discover,tools/list", "initialize,server/discover,server/discover,tools/list"], legacy: true },
      { name: "[#20030] stdio restarts after the first server refuses discovery", kind: "stateless-refuse",
        methods: ["initialize,server/discover,server/discover,tools/list"], legacy: false },
    ]) {
      await runScenario(fixture.name, async env => {
        const { list, requests, methods, secondProcess } = await stdioNegotiation(env, fixture.kind);
        assert(list.code === 0 && list.stdout.includes("wire: connected, 1 tool")
          && list.stdout.includes("tools: echo"), list.stdout + list.stderr);
        // A child that exits immediately can close its pipe before it reads the first discovery request.
        assert(fixture.methods.includes(methods), JSON.stringify(requests));
        assert(new Set(requests.map(request => request.pid)).size === 2
          && secondProcess.map(request => request.method).join(",") === "server/discover,tools/list", JSON.stringify(requests));
        for (const request of secondProcess) {
          assert(request.params?._meta?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28", JSON.stringify(request));
        }
        if (fixture.legacy) {
          const legacy = await stdioNegotiation(env, "legacy");
          assert(legacy.list.code === 0 && legacy.list.stdout.includes("wire: connected")
            && legacy.methods === "initialize,tools/list" && legacy.secondProcess.length === 0, JSON.stringify(legacy));
        }
        return "the second process handled MCP 2026-07-28 without initializing again";
      });
    }

    await runScenario("[#20031] stdio retains the first refusal and never restarts on timeout", async env => {
      const refused = await stdioNegotiation(env, "stateless-fail");
      assert(refused.list.code === 1 && refused.list.stdout.includes("This connection serves the handshake protocol era")
        && !refused.list.stdout.includes("Restart also failed"), refused.list.stdout + refused.list.stderr);
      assert(refused.methods === "initialize,server/discover,server/discover" && refused.secondProcess.length === 1,
        JSON.stringify(refused.requests));
      const stalled = await stdioNegotiation(env, "stateless-timeout");
      assert(stalled.list.code === 1 && stalled.list.stdout.includes("timed out"), stalled.list.stdout + stalled.list.stderr);
      assert(stalled.methods === "initialize,server/discover" && stalled.secondProcess.length === 0, JSON.stringify(stalled.requests));
      return "a refusal restarted once and a discovery timeout made only one attempt";
    });

    await runScenario("[#20034] HTTP retries a 503 initialization once and reports a 400 immediately", async env => {
      const methods: Record<string, string[]> = { "/transient": [], "/permanent": [] };
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        const path = new URL(req.url).pathname;
        const msg = await req.json();
        assert(req.headers.get("authorization") === "Bearer fixture", "missing configured Authorization");
        methods[path].push(msg.method);
        if (path === "/permanent") return new Response("bad", { status: 400 });
        if (methods[path].length === 1) return new Response("transient", { status: 503 });
        if (!("id" in msg)) return new Response(null, { status: 202 });
        const result = msg.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
          : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
        return Response.json({ jsonrpc: "2.0", id: msg.id, result });
      } });
      try {
        writeMcpConfig(env, { mcpServers: Object.fromEntries(Object.keys(methods).map(path => [
          path.slice(1), { url: new URL(path, server.url).href, headers: { Authorization: "Bearer fixture" } },
        ])) });
        const list = await runMito(bin, ["mcp", "list"], env);
        assert(list.code === 1 && list.stdout.includes("transient: connected, 1 tool")
          && list.stdout.includes("permanent: failed") && list.stdout.includes("400")
          && list.stdout.includes("bad"), list.stdout + list.stderr);
        assert(methods["/transient"].join(",") === "initialize,initialize,notifications/initialized,tools/list"
          && methods["/permanent"].join(",") === "initialize", JSON.stringify(methods));
        return "only the transient failure retried initialization";
      } finally {
        server.stop(true);
      }
    });

    await runScenario("[#24277] normalized namespace is the prefix of the live tool name", async env => {
      const script = createStdioMcpServerScript(env.root);
      const entry = { command: process.execPath, args: [script], allowedTools: ["echo"], exposure: "codemode" };
      writeMcpConfig(env, { mcpServers: { docs: entry, "my-server": entry } });
      mock.setTurns([{ toolCalls: [{ id: "prefixes", name: "codemode", args: { code: `
        const docs = await describeNamespace("mcp__docs");
        const hyphen = await describeNamespace("my-server");
        const underscore = await describeNamespace("mcp__my_server");
        const result = await tools.mcp__my_server__echo({ text: "prefix" });
        return { docs: docs.tools, hyphen: hyphen.tools, underscore: underscore.tools, result };
      ` } }] }, { text: "done" }]);
      const turn = await runJson(env, []);
      const output = turn.ends.get("prefixes");
      assert(output && !output.isError && output.text.includes("{"), JSON.stringify(output));
      const result = JSON.parse(output.text.slice(output.text.indexOf("{")));
      const system = turn.reqs[0]?.messages.find(message => message.role === "system")?.content;
      assert(turn.code === 0 && typeof system === "string" && system.includes("mcp__docs__echo")
        && system.includes("mcp__my_server__echo") && !system.includes("mcp__my-server__echo"), "incorrect model-visible namespace prefixes");
      assert(JSON.stringify(result.docs) === '["mcp__docs__echo"]'
        && JSON.stringify(result.hyphen) === '["mcp__my_server__echo"]'
        && JSON.stringify(result.underscore) === '["mcp__my_server__echo"]'
        && result.result?.content?.[0]?.text === "ECHO:prefix", JSON.stringify(result));
      return "both aliases resolve to a callable tool with the advertised namespace prefix";
    });

    for (const fixture of [
      { name: "[#24196] refreshes a rejected bearer with its registered client", mode: "refresh" },
      { name: "[#24200] invalid client drops credentials and preserves pending authorization", mode: "invalid_client" },
      { name: "[#24201] retries with the client saved during the rejected refresh", mode: "new-client" },
      { name: "[#24202] refresh server error preserves tokens and pending authorization", mode: "server_error" },
      { name: "[#24203] refresh connection loss preserves tokens and pending authorization", mode: "disconnect" },
    ]) {
      await runScenario(fixture.name, async env => {
        const directory = join(env.agentDir, "mcp-oauth");
        const stateFile = join(directory, "issues.json");
        const requests: { client: string | null; grant: string | null; refresh: string | null }[] = [];
        const calls: (string | null)[] = [];
        const unexpected: string[] = [];
        const pending = { oauthState: "pending-step-up", codeVerifier: "pending-verifier" };
        const client = { client_id: "saved-client", token_endpoint_auth_method: "none" };
        const tokens = { access_token: "access-old", refresh_token: "refresh-old", token_type: "Bearer" };
        let disconnected = 0;
        const dropped = fixture.mode === "disconnect" ? createServer(socket => {
          disconnected++;
          socket.destroy();
        }) : undefined;
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === "/token") {
            const form = new URLSearchParams(await req.text());
            requests.push({ client: form.get("client_id"), grant: form.get("grant_type"), refresh: form.get("refresh_token") });
            if (fixture.mode === "new-client" && requests.length === 1) {
              const saved = JSON.parse(readFileSync(stateFile, "utf8"));
              writeFileSync(stateFile, JSON.stringify({ ...saved, clientInformation: { ...client, client_id: "replacement-client" } }));
            }
            if (fixture.mode === "invalid_client" || (fixture.mode === "new-client" && requests.length === 1)) {
              return Response.json({ error: "invalid_client" }, { status: 401 });
            }
            if (fixture.mode === "server_error") return Response.json({ error: "server_error" }, { status: 500 });
            return Response.json({ access_token: "access-new", refresh_token: "refresh-new", token_type: "Bearer" });
          }
          if (path !== "/mcp") {
            unexpected.push(path);
            return new Response(null, { status: 404 });
          }
          if (req.method === "DELETE") return new Response(null, { status: 204 });
          const msg = await req.json();
          if (!("id" in msg)) return new Response(null, { status: 202 });
          const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
          if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
          if (msg.method === "tools/list") return reply({ tools: [{ name: "whoami", inputSchema: { type: "object" } }] });
          const bearer = req.headers.get("authorization");
          calls.push(bearer);
          if (bearer !== "Bearer access-new") return new Response(null, { status: 401 });
          return reply({ content: [{ type: "text", text: "access-new" }] });
        } });
        try {
          if (dropped) {
            dropped.listen(0, "127.0.0.1");
            await once(dropped, "listening");
          }
          const address = dropped?.address();
          const tokenEndpoint = address && typeof address !== "string"
            ? `http://127.0.0.1:${address.port}/token` : new URL("token", server.url).href;
          const serverUrl = new URL("mcp", server.url).href;
          mkdirSync(directory);
          writeFileSync(stateFile, JSON.stringify({
            ...pending, clientInformation: client, tokens, serverUrl,
            discovery: {
              authorizationServerUrl: server.url.origin,
              authorizationServerMetadata: {
                issuer: server.url.origin, authorization_endpoint: new URL("authorize", server.url).href,
                token_endpoint: tokenEndpoint, registration_endpoint: new URL("register", server.url).href,
                response_types_supported: ["code"],
              },
            },
          }), { mode: 0o600 });
          writeMcpConfig(env, { mcpServers: { issues: { url: serverUrl, exposure: "direct" } } });
          mock.setTurns([{ toolCalls: [{ id: "identity", name: "mcp__issues__whoami", args: {} }] }, { text: "done" }]);
          const turn = await runJson(env, []);
          const tool = turn.ends.get("identity");
          assert(turn.code === 0 && tool && calls[0] === "Bearer access-old", turn.stdout + turn.stderr);
          const saved = JSON.parse(readFileSync(stateFile, "utf8"));
          assert(saved.oauthState === pending.oauthState && saved.codeVerifier === pending.codeVerifier, JSON.stringify(saved));
          assert(unexpected.length === 0, JSON.stringify(unexpected));
          const expectedClients = fixture.mode === "disconnect" ? []
            : fixture.mode === "new-client" ? ["saved-client", "replacement-client"] : ["saved-client"];
          assert(JSON.stringify(requests) === JSON.stringify(expectedClients.map(id => ({
            client: id, grant: "refresh_token", refresh: "refresh-old",
          }))), JSON.stringify(requests));
          if (fixture.mode === "refresh" || fixture.mode === "new-client") {
            assert(!tool.isError && tool.text === "access-new"
              && calls.join(",") === "Bearer access-old,Bearer access-new", JSON.stringify({ tool, calls }));
            assert(saved.tokens.access_token === "access-new" && saved.tokens.refresh_token === "refresh-new"
              && saved.clientInformation.client_id === expectedClients.at(-1), JSON.stringify(saved));
          } else {
            assert(tool.isError && calls.length === 1, JSON.stringify({ tool, calls }));
            if (fixture.mode === "disconnect") assert(disconnected > 0, "the token socket was never reached");
            if (fixture.mode === "invalid_client") {
              assert(!saved.tokens && !saved.clientInformation, JSON.stringify(saved));
            } else {
              assert(saved.tokens.access_token === tokens.access_token && saved.tokens.refresh_token === tokens.refresh_token
                && saved.clientInformation.client_id === client.client_id, JSON.stringify(saved));
            }
          }
          return "verified the refresh grant, tool result and persisted OAuth state";
        } finally {
          server.stop(true);
          if (dropped?.listening) await new Promise<void>(resolve => dropped.close(() => resolve()));
        }
      });
    }
    for (const fixture of [
      { name: "[#24264] completes on the loopback callback", mode: "callback" },
      { name: "[#24265] rejects a request on the shared callback path", mode: "wrong-path" },
      { name: "[#24268] reads the code, state and issuer from a pasted redirect", mode: "issuer" },
      { name: "[#24269] rejects mismatched, denied and incomplete pasted redirects", mode: "invalid-paste" },
      { name: "[#24292] closes its listener with an idle browser connection", mode: "idle" },
    ]) {
      await runScenario(fixture.name, async env => {
        const registrations: Record<string, unknown>[] = [];
        const grants: URLSearchParams[] = [];
        const callbackPath = fixture.mode === "wrong-path" || fixture.mode === "invalid-paste" ? "/callback/server-id" : "/callback";
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const url = new URL(req.url);
          const base = url.origin;
          switch (url.pathname) {
            case "/.well-known/oauth-protected-resource/mcp":
              return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
            case "/.well-known/oauth-authorization-server":
              return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
                response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
                authorization_response_iss_parameter_supported: fixture.mode === "issuer" });
            case "/register": {
              const metadata = await req.json();
              registrations.push(metadata);
              return Response.json({ ...metadata, client_id: "callback-client" }, { status: 201 });
            }
            case "/authorize": {
              const redirect = new URL(url.searchParams.get("redirect_uri")!);
              redirect.searchParams.set("code", "callback-code");
              redirect.searchParams.set("state", url.searchParams.get("state")!);
              if (fixture.mode === "issuer") redirect.searchParams.set("iss", base);
              return Response.redirect(redirect);
            }
            case "/token":
              grants.push(new URLSearchParams(await req.text()));
              return Response.json({ access_token: "callback-token", token_type: "Bearer" });
            default:
              return new Response(null, { status: 404 });
          }
        } });
        try {
          const redirectFile = join(env.cwd, "browser-url");
          writeFileSync(join(env.cwd, "xdg-open"), '#!/bin/sh\nprintf "%s\\n" "$1" > browser-url.tmp\nmv browser-url.tmp browser-url\n',
            { mode: 0o755 });
          env.env.PATH = `${env.cwd}:${env.env.PATH}`;
          writeMcpConfig(env, { mcpServers: { docs: {
            url: new URL("mcp", server.url).href,
            oauth: { callbackUrl: `http://127.0.0.1${callbackPath}` },
          } } });
          const login = async (act: (redirect: URL, paste: (value: string) => void) => Promise<void>) => {
            rmSync(redirectFile, { force: true });
            const proc = Bun.spawn([bin, "mcp", "login", "docs", "--timeout", "15"], {
              cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
            });
            const stdout = new Response(proc.stdout).text();
            const stderr = new Response(proc.stderr).text();
            let exited = false;
            void proc.exited.then(() => { exited = true; });
            const timer = setTimeout(() => proc.kill("SIGKILL"), 25_000);
            try {
              while (!existsSync(redirectFile) && !exited) await Bun.sleep(20);
              if (!existsSync(redirectFile)) throw new Error(`browser did not open: ${await stderr}`);
              const authorization = new URL(readFileSync(redirectFile, "utf8").trim());
              assert(authorization.searchParams.get("state"), authorization.href);
              const response = await fetch(authorization, { redirect: "manual", signal: AbortSignal.timeout(5000) });
              const location = response.headers.get("location");
              assert(response.status === 302 && location, `did not get a redirect: ${response.status}`);
              const redirect = new URL(location);
              assert(redirect.protocol === "http:" && redirect.hostname === "127.0.0.1" && redirect.port
                && redirect.pathname === callbackPath, redirect.href);
              await act(redirect, value => {
                proc.stdin.write(value + "\n");
                proc.stdin.end();
              });
              return { code: await proc.exited, stdout: await stdout, stderr: await stderr };
            } finally {
              clearTimeout(timer);
              if (!exited) proc.kill("SIGKILL");
              await proc.exited;
            }
          };
          if (fixture.mode === "invalid-paste") {
            for (const rejection of [
              { error: "belongs to a different sign-in", value: (url: URL) => { url.searchParams.set("state", "other"); return url.href; } },
              { error: "does not match this sign-in's redirect URI", value: (url: URL) => { url.pathname = "/callback"; return url.href; } },
              { error: "access_denied", value: (url: URL) => { url.search = "?error=access_denied"; return url.href; } },
              { error: "Expected the full redirect URL", value: () => "code=callback-code" },
            ]) {
              const result = await login(async (redirect, paste) => paste(rejection.value(redirect)));
              assert(result.code === 1 && result.stderr.includes(rejection.error), JSON.stringify(result));
            }
            assert(grants.length === 0 && !existsSync(join(env.agentDir, "mcp-auth.json")), "invalid input committed an authorization");
            return "all four invalid redirects were rejected before token exchange";
          }
          if (fixture.mode === "wrong-path") {
            const result = await login(async redirect => {
              redirect.pathname = "/callback";
              const response = await fetch(redirect, { signal: AbortSignal.timeout(5000) });
              assert(response.status === 400, `shared callback returned ${response.status}`);
            });
            assert(result.code === 1 && result.stderr.includes("arrived on another redirect URI")
              && grants.length === 0, JSON.stringify(result));
            return "the shared callback did not authorize the server-specific sign-in";
          }
          if (fixture.mode === "issuer") {
            const rejected = await login(async (redirect, paste) => {
              redirect.searchParams.set("iss", server.url.origin + "/other");
              paste(redirect.href);
            });
            assert(rejected.code === 1 && /issuer/i.test(rejected.stderr) && grants.length === 0, JSON.stringify(rejected));
          }
          let spare: ReturnType<typeof createConnection> | undefined;
          let spareClosed = false;
          let redirectUri = "";
          try {
            const result = await login(async (redirect, paste) => {
              redirectUri = redirect.origin + redirect.pathname;
              if (fixture.mode === "issuer") {
                paste(` ${redirect.href} `);
                return;
              }
              if (fixture.mode === "idle") {
                spare = createConnection({ host: redirect.hostname, port: Number(redirect.port) });
                spare.on("close", () => { spareClosed = true; });
                await once(spare, "connect");
              }
              const response = await fetch(redirect, { signal: AbortSignal.timeout(5000) });
              assert(response.ok && /authorization complete/i.test(await response.text()), `callback returned ${response.status}`);
            });
            assert(result.code === 0 && result.stdout.includes('Signed in to MCP server "docs"'), JSON.stringify(result));
            const [grant] = grants;
            assert(grants.length === 1 && grant.get("code") === "callback-code" && grant.get("redirect_uri") === redirectUri,
              JSON.stringify(grants.map(entry => Object.fromEntries(entry))));
            const saved = JSON.parse(readFileSync(join(env.agentDir, "mcp-auth.json"), "utf8"));
            const key = `mcp__docs|${new URL("mcp", server.url).href}`;
            assert(saved[key]?.tokens?.access_token === "callback-token", JSON.stringify(saved));
            const registration = registrations.at(-1);
            assert(registration?.application_type === "native" && JSON.stringify(registration.redirect_uris) === JSON.stringify([redirectUri]),
              JSON.stringify(registrations));
            if (spare && !spareClosed) {
              spare.setTimeout(5000, () => spare?.destroy(new Error("callback listener left an accepted socket open")));
              await once(spare, "close");
            }
            if (fixture.mode === "idle") assert(spareClosed, "the idle socket did not close");
            return "the verified callback reached token exchange and persisted credentials";
          } finally {
            spare?.destroy();
          }
        } finally {
          server.stop(true);
        }
      });
    }
    await runScenario("[#3574] codemode gains a newly advertised tool and receives its server error", async env => {
      const catalogs: string[][] = [];
      const calls: string[] = [];
      let grown = false;
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        const message = await req.json();
        if (!("id" in message)) return new Response(null, { status: 202 });
        const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
        if (message.method === "initialize") return Response.json(reply({
          protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "Local", version: "1" },
        }));
        if (message.method === "tools/list") {
          const names = grown ? ["echo", "grown"] : ["echo"];
          catalogs.push(names);
          return Response.json(reply({ tools: names.map(name => ({ name, inputSchema: {
            type: "object", properties: name === "echo" ? { text: { type: "string" } } : {},
          } })) }));
        }
        if (message.method !== "tools/call") return new Response(null, { status: 400 });
        const { name, arguments: args } = message.params;
        calls.push(name);
        if (name === "echo") {
          grown = true;
          const notification = { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} };
          const result = reply({ content: [{ type: "text", text: args.text }] });
          return new Response(`data: ${JSON.stringify(notification)}\n\ndata: ${JSON.stringify(result)}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } });
        }
        return Response.json(reply({ content: [{ type: "text", text: "no such tool" }], isError: true }));
      } });
      try {
        writeMcpConfig(env, { mcpServers: { Local: { url: server.url.href, exposure: "codemode" } } });
        mock.setTurns([
          { toolCalls: [{ id: "echo", name: "codemode", args: { code: `
            const before = Object.keys(tools).includes("mcp__Local__grown");
            const answer = await tools.mcp__Local__echo({ text: "here" });
            return { before, answer };
          ` } }] },
          { toolCalls: [{ id: "grown", name: "codemode", args: { code: `
            return { result: await tools.mcp__Local__grown({}) };
          ` } }] },
          { text: "done" },
        ]);
        const res = await runJson(env, []);
        assert(res.code === 0, res.stderr);
        const first = res.ends.get("echo");
        const second = res.ends.get("grown");
        assert(first && !first.isError && second && !second.isError, JSON.stringify({ first, second }));
        const before = JSON.parse(first.text.slice(first.text.indexOf("{")));
        const after = JSON.parse(second.text.slice(second.text.indexOf("{")));
        assert(before.before === false && before.answer.content[0].text === "here", first.text);
        assert(after.result.isError === true && JSON.stringify(after.result.content)
          === JSON.stringify([{ type: "text", text: "no such tool" }]), second.text);
        assert(catalogs[0]?.join(",") === "echo" && catalogs.some(names => names.join(",") === "echo,grown")
          && calls.join(",") === "echo,grown", JSON.stringify({ calls, catalogs }));
        return "one live session refreshed the catalog and forwarded the newly listed tool's real error";
      } finally {
        server.stop(true);
      }
    });
    await runScenario("[#24289] cancellation stops OAuth discovery and refresh before browser authorization", async env => {
      const stateFile = join(env.agentDir, "mcp-oauth", "issues.json");
      const lockFile = stateFile + ".refresh.lock";
      const sharedStore = join(env.agentDir, "mcp-auth.json");
      const paths: string[] = [];
      const grants: string[] = [];
      const releaseResponse = Promise.withResolvers<void>();
      let registrations = 0;
      let browserVisits = 0;
      let stall: "discovery" | "refresh" | undefined = "discovery";
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
        const url = new URL(req.url);
        paths.push(url.pathname);
        switch (url.pathname) {
          case "/.well-known/oauth-protected-resource/mcp":
            if (stall === "discovery") await releaseResponse.promise;
            return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] });
          case "/.well-known/oauth-authorization-server":
            return Response.json({
              issuer: url.origin, authorization_endpoint: `${url.origin}/authorize`,
              registration_endpoint: `${url.origin}/register`, token_endpoint: `${url.origin}/token`,
              response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
            });
          case "/register": {
            registrations++;
            return Response.json({ ...await req.json(), client_id: "fixture-client" }, { status: 201 });
          }
          case "/authorize": {
            browserVisits++;
            const redirect = new URL(url.searchParams.get("redirect_uri")!);
            redirect.searchParams.set("code", "fixture-code");
            redirect.searchParams.set("state", url.searchParams.get("state")!);
            return Response.redirect(redirect);
          }
          case "/token": {
            const grant = new URLSearchParams(await req.text()).get("grant_type");
            assert(grant === "refresh_token" || grant === "authorization_code", JSON.stringify(grant));
            grants.push(grant);
            const refresh = grant === "refresh_token";
            if (refresh && stall === "refresh") await releaseResponse.promise;
            return Response.json({
              access_token: refresh ? "access-refreshed" : "access-first",
              refresh_token: "refresh-fixture", token_type: "Bearer", expires_in: 3600,
            });
          }
          default:
            return new Response(null, { status: 404 });
        }
      } });
      const saved = () => JSON.parse(readFileSync(stateFile, "utf8"));
      const login = (timeout: string) => runMito(bin, ["mcp", "login", "issues", "--timeout", timeout], env);
      const expectCancelled = (result: Awaited<ReturnType<typeof login>>) =>
        assert(result.code === 1 && result.stderr.includes('Sign-in to "issues" was cancelled or not completed within 2s.'),
          JSON.stringify(result));
      try {
        const browser = join(env.cwd, "xdg-open");
        writeFileSync(browser, '#!/bin/sh\nexec curl --silent --location --max-time 10 "$1" >/dev/null\n', { mode: 0o755 });
        env.env.PATH = `${env.cwd}:${env.env.PATH}`;
        writeMcpConfig(env, { mcpServers: { issues: { url: new URL("/mcp", server.url).href, oauth: {} } } });

        expectCancelled(await login("2"));
        assert(paths.join(",") === "/.well-known/oauth-protected-resource/mcp"
          && !existsSync(sharedStore) && !existsSync(lockFile), JSON.stringify(paths));

        stall = undefined;
        const first = await login("15");
        assert(first.code === 0 && saved().tokens.access_token === "access-first"
          && grants.join(",") === "authorization_code" && browserVisits === 1, JSON.stringify(first));

        stall = "refresh";
        expectCancelled(await login("2"));
        assert(grants.join(",") === "authorization_code,refresh_token" && browserVisits === 1
          && registrations === 1 && saved().tokens.access_token === "access-first"
          && !existsSync(lockFile), JSON.stringify(paths));
        return "both stalled HTTP operations were cancelled without opening a fallback authorization";
      } finally {
        releaseResponse.resolve();
        server.stop(true);
      }
    });
    await runScenario("[#24218] pinned HTTP uses only stateless discovery", async env => {
      const protocol = "2026-07-28";
      const traffic: { path: string; method: string; version: string | null }[] = [];
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const path = new URL(req.url).pathname;
        const message = await req.json();
        traffic.push({ path, method: message.method, version: req.headers.get("mcp-protocol-version") });
        const response = { jsonrpc: "2.0", id: message.id };
        if (path === "/legacy" || message.method !== "server/discover") {
          return Response.json({ ...response, error: { code: -32601, message: "Method not found: " + message.method } });
        }
        return Response.json({ ...response, result: { supportedVersions: [protocol], capabilities: { prompts: {} } } });
      } });
      try {
        writeMcpConfig(env, { mcpServers: {
          stateless: { url: new URL("/stateless", server.url).href, protocol },
          legacy: { url: new URL("/legacy", server.url).href, protocol },
        } });
        const result = await runMito(bin, ["mcp", "list"], env);
        assert(result.code === 1 && result.stdout.includes("stateless: connected, 0 tools")
          && result.stdout.includes("legacy: failed")
          && result.stdout.includes("Method not found: server/discover"), result.stdout + result.stderr);
        traffic.sort((a, b) => a.path.localeCompare(b.path));
        assert(JSON.stringify(traffic) === JSON.stringify(["/legacy", "/stateless"].map(path => ({
          path, method: "server/discover", version: protocol,
        }))), JSON.stringify(traffic));
        return "both servers received only server/discover at the pinned revision";
      } finally {
        server.stop(true);
      }
    });

    await runScenario("[#24305] stdio reports an incomplete message when its server exits", async env => {
      const script = join(env.cwd, "partial.cjs");
      const pidFile = join(env.cwd, "partial.pid");
      const childExitTimeoutMs = 15_000;
      writeFileSync(script, `
        require("node:fs").writeFileSync(process.argv[2], String(process.pid));
        const rl = require("node:readline").createInterface({ input: process.stdin });
        rl.once("line", line => {
          if (JSON.parse(line).method !== "initialize") process.exit(2);
          process.stdout.write('{"jsonrpc":"2.0"', () => process.exit(1));
        });
      `);
      writeMcpConfig(env, { mcpServers: { partial: { command: process.execPath, args: [script, pidFile] } } });
      let reaped = false;
      try {
        const result = await runMito(bin, ["mcp", "list"], env);
        assert(result.code === 1 && result.stdout.includes("partial: failed")
          && result.stdout.includes("MCP stdio server closed with an incomplete JSON-RPC message"),
        result.stdout + result.stderr);
        reaped = waitDead(Number(readFileSync(pidFile, "utf8")), childExitTimeoutMs);
        assert(reaped, "stdio child was still alive after mito exited");
        return "initialization reported the truncated message and reaped the child";
      } finally {
        if (!reaped && existsSync(pidFile)) {
          try {
            const pid = Number(readFileSync(pidFile, "utf8"));
            if (Number.isSafeInteger(pid) && pid > 0) {
              process.kill(pid, "SIGKILL");
              waitDead(pid, childExitTimeoutMs);
            }
          } catch {}
        }
      }
    });

    await runScenario("[#24270] model-facing resource links name the read tool when available", async env => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        const readable = new URL(req.url).pathname === "/docs";
        const message = await req.json();
        if (!("id" in message)) return new Response(null, { status: 202 });
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
        switch (message.method) {
          case "initialize":
            return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {}, ...(readable ? { resources: {} } : {}) } });
          case "tools/list":
            return reply({ tools: [{ name: "link", inputSchema: { type: "object" } }] });
          case "tools/call":
            return reply({ content: [readable ? {
              type: "resource_link", uri: "docs://guide", name: "guide", title: "The Guide",
              mimeType: "text/markdown", size: 2048, description: "How to use it",
            } : { type: "resource_link", uri: "file:///a", name: "a" }] });
          default:
            return new Response(null, { status: 405 });
        }
      } });
      try {
        writeMcpConfig(env, { mcpServers: {
          docs: { url: new URL("/docs", server.url).href, exposure: "direct" },
          plain: { url: new URL("/plain", server.url).href, exposure: "direct" },
        } });
        mock.setTurns([{ toolCalls: [
          { id: "rich", name: "mcp__docs__link", args: {} },
          { id: "plain", name: "mcp__plain__link", args: {} },
        ] }, { text: "done" }]);
        const turn = await runJson(env, []);
        assert(turn.code === 0 && turn.reqs.length === 2, turn.stdout + turn.stderr);
        assert(toolDefMap(turn.reqs[0]).has("read_mcp_resource"), "the model did not receive the resource read tool");
        const messages = turn.reqs[1].messages;
        const rich = toolResultText(findToolResultMessage(messages, "rich"));
        const plain = toolResultText(findToolResultMessage(messages, "plain"));
        assert(rich === '[Resource docs://guide "The Guide" (text/markdown, 2.0KB): How to use it. Read it with read_mcp_resource (server "docs")]', rich);
        assert(plain === '[Resource file:///a "a"]', plain);
        return "the model received the upstream link format for both servers";
      } finally {
        server.stop(true);
      }
    });

    await runScenario("[#24335] OAuth registers dynamically without documents or with an explicit client name", async env => {
      const registrations: Record<string, unknown>[] = [];
      const grants: URLSearchParams[] = [];
      const authorizations: URL[] = [];
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        const url = new URL(req.url);
        switch (url.pathname) {
          case "/.well-known/oauth-protected-resource/mcp":
            return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] });
          case "/.well-known/oauth-authorization-server":
            return Response.json({
              issuer: url.origin, authorization_endpoint: `${url.origin}/authorize`,
              token_endpoint: `${url.origin}/token`, registration_endpoint: `${url.origin}/register`,
              response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
              client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
            });
          case "/register": {
            const registration = await req.json();
            registrations.push(registration);
            return Response.json({ ...registration, client_id: `dynamic-${registrations.length}` }, { status: 201 });
          }
          case "/authorize": {
            authorizations.push(url);
            const redirect = new URL(url.searchParams.get("redirect_uri")!);
            redirect.searchParams.set("code", "fixture-code");
            redirect.searchParams.set("state", url.searchParams.get("state")!);
            redirect.searchParams.set("iss", url.origin);
            return Response.redirect(redirect);
          }
          case "/token":
            grants.push(new URLSearchParams(await req.text()));
            return Response.json({ access_token: "fixture-token", token_type: "Bearer" });
          default:
            return new Response(null, { status: 404 });
        }
      } });
      try {
        const browser = join(env.cwd, "xdg-open");
        writeFileSync(browser, '#!/bin/sh\nexec curl --silent --location --max-time 10 "$1" >/dev/null\n', { mode: 0o755 });
        env.env.PATH = `${env.cwd}:${env.env.PATH}`;
        const resource = new URL("/mcp", server.url).href;
        writeMcpConfig(env, { mcpServers: {
          standard: { url: resource, oauth: {} },
          custom: { url: resource, oauth: { clientName: "Other" } },
        } });
        for (const name of ["standard", "custom"]) {
          const result = await runMito(bin, ["mcp", "login", name, "--timeout", "15"], env);
          assert(result.code === 0, result.stdout + result.stderr);
        }
        assert(JSON.stringify(registrations.map(reg => reg.client_name)) === '["pi","Other"]', JSON.stringify(registrations));
        assert(grants.length === 2 && authorizations.length === 2, JSON.stringify({ grants: grants.length, authorizations }));
        for (const [i, grant] of grants.entries()) {
          const url = authorizations[i];
          const client = `dynamic-${i + 1}`;
          const redirect = url.searchParams.get("redirect_uri");
          assert(grant.get("grant_type") === "authorization_code" && grant.get("client_id") === client
            && url.searchParams.get("client_id") === client && grant.get("redirect_uri") === redirect
            && JSON.stringify(registrations[i].redirect_uris) === JSON.stringify([redirect]), JSON.stringify(registrations[i]));
        }
        return "both logins used their dynamically registered client and callback";
      } finally {
        server.stop(true);
      }
    });

    const wireInitialize = (protocolVersion: string) => ({
      protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "wire", version: "1" },
    });
    const withWireTools = async (
      env: IsolatedEnv,
      tools: { name: string; inputSchema: Record<string, unknown> }[],
      run: () => Promise<string>,
      call: (name: string, args: Record<string, unknown>) => unknown = () => ({ content: [] }),
      exposure = "direct",
    ) => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        const msg = await req.json();
        if (!("id" in msg)) return new Response(null, { status: 202 });
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
        switch (msg.method) {
          case "initialize": return reply(wireInitialize("2025-06-18"));
          case "tools/list": return reply({ tools });
          case "tools/call": return reply(call(msg.params.name, msg.params.arguments ?? {}));
          default: return new Response(null, { status: 405 });
        }
      } });
      try {
        writeMcpConfig(env, { mcpServers: { wire: { url: server.url.href, exposure } } });
        return await run();
      } finally {
        await server.stop(true);
      }
    };

    const objectSchema = { type: "object", properties: {} };
    const ownKeywords = {
      type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false,
    };
    const definitionNamedProperties = { definitions: {
      properties: { type: "object", properties: { ok: { type: "string" } } },
    } };
    for (const fixture of [
      {
        name: "[#24256] MCP declarations default a missing type and properties",
        inputs: [{}, { type: "object" }, { type: null, "": 42, properties: {} }, { properties: null }],
        expected: [objectSchema, objectSchema, { ...objectSchema, "": 42 }, { type: "object", properties: null }],
      },
      {
        name: "[#24257] MCP declarations keep the schema's existing keywords",
        inputs: [ownKeywords, { properties: { a: {} }, $defs: { x: {} } }],
        expected: [ownKeywords, { type: "object", properties: { a: {} }, $defs: { x: {} } }],
      },
      {
        name: "[#24258] MCP declarations accept safe keys and allow arbitrary enum and default data",
        inputs: [
          { type: "object", properties: { "a.b-c_1": { type: "string" } } },
          { properties: { op: { enum: ["$gt"], default: { $gt: 1 } } } },
        ],
        expected: [
          { type: "object", properties: { "a.b-c_1": { type: "string" } } },
          { type: "object", properties: { op: { enum: ["$gt"], default: { $gt: 1 } } } },
        ],
      },
      {
        name: "[#24259] MCP declarations exclude forbidden names in nested properties and definitions",
        inputs: [
          { properties: { $vectorSearch: {} } },
          { properties: { filter: { properties: { "StartTime<": {} } } } },
          { properties: {}, $defs: { x: { properties: { "a b": {} } } } },
          { properties: { ["x".repeat(65)]: {} } },
          { definitions: { enum: { properties: { "a b": {} } } } },
          Array.from({ length: 40 }).reduce<Record<string, unknown>>(inner => ({ items: inner }), { properties: { "a b": {} } }),
          definitionNamedProperties,
          objectSchema,
        ],
        expected: [
          undefined, undefined, undefined, undefined, undefined, undefined,
          { ...objectSchema, ...definitionNamedProperties }, objectSchema,
        ],
      },
    ]) {
      await runScenario(fixture.name, env => withWireTools(env,
        fixture.inputs.map((inputSchema, i) => ({ name: `schema_${i}`, inputSchema })),
        async () => {
          const result = await runJson(env, []);
          assert(result.code === 0 && result.reqs.length === 1, result.stdout + result.stderr);
          const defs = toolDefMap(result.reqs[0]);
          const actual = fixture.inputs.map((_, i) => defs.get(`mcp__wire__schema_${i}`)?.parameters);
          assert(isDeepStrictEqual(actual, fixture.expected), JSON.stringify(actual));
          return "the model received exactly the expected MCP declarations";
        }));
    }

    await runScenario("[#24211] HTTP MCP uses the negotiated old revision and closes unsupported connections", async env => {
      const requests: Record<string, { method: string; revision: string | null }[]> = { old: [], unsupported: [] };
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        const name = new URL(req.url).pathname.slice(1);
        const msg = await req.json();
        requests[name].push({ method: msg.method, revision: req.headers.get("mcp-protocol-version") });
        if (!("id" in msg)) return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: "2.0", id: msg.id, result: msg.method === "initialize"
          ? wireInitialize(name === "old" ? "2024-11-05" : "1999-01-01")
          : { tools: [{ name: "echo", inputSchema: objectSchema }] } });
      } });
      try {
        writeMcpConfig(env, { mcpServers: {
          old: { url: new URL("/old", server.url).href },
          unsupported: { url: new URL("/unsupported", server.url).href },
        } });
        const result = await runMito(bin, ["mcp", "list"], env);
        assert(result.code === 1 && result.stdout.includes("old: connected, 1 tool")
          && result.stdout.includes("unsupported: failed")
          && result.stdout.includes("unsupported protocol version"), result.stdout + result.stderr);
        assert(requests.old.map(request => request.method).join(",") === "initialize,notifications/initialized,tools/list"
          && requests.old.at(-1)?.revision === "2024-11-05", JSON.stringify(requests));
        assert(requests.unsupported.map(request => request.method).join(",") === "initialize", JSON.stringify(requests));
        return "only the compatible connection reached tools/list, with its selected revision";
      } finally {
        await server.stop(true);
      }
    });

    const codemodeResultObject = (output: ToolEnd) => {
      const start = output.text.indexOf("{");
      assert(start >= 0, output.text);
      return JSON.parse(output.text.slice(start));
    };

    await runScenario("[#24232] stateless stdio keeps header-annotated tools without sending headers", async env => {
      const pidFile = join(env.root, "stdio-child.pid");
      const trace = join(env.root, "stdio-wire.jsonl");
      const script = createStdioMcpServerScript(env.root);
      try {
        writeMcpConfig(env, { mcpServers: { wire: {
          command: process.execPath, args: [script, pidFile, trace], exposure: "codemode",
          env: { E2E_MCP_CASE: "stateless-batch4", E2E_MCP_TRACE: "1" },
        } } });
        mock.setTurns([{ toolCalls: [{ id: "headerless", name: "codemode", args: { code: `
          const listed = await describeNamespace("mcp__wire");
          return { listed: listed.tools, result: await tools.mcp__wire__broken({ data: {} }) };
        ` } }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const output = turn.ends.get("headerless");
        assert(turn.code === 0 && output && !output.isError, JSON.stringify(output) + turn.stderr);
        assert(isDeepStrictEqual(codemodeResultObject(output), { listed: ["mcp__wire__broken"], result: { content: [] } }), output.text);
        const requests = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
        assert(requests.filter(entry => entry.kind === "request").map(entry => entry.method).join(",")
          === "initialize,server/discover,tools/list,tools/call", JSON.stringify(requests));
        const call = requests.at(-1).wire;
        assert(isDeepStrictEqual(Object.keys(call).sort(), ["id", "jsonrpc", "method", "params"])
          && call.params.name === "broken" && isDeepStrictEqual(call.params.arguments, { data: {} })
          && !("headers" in call.params) && !("headers" in call.params._meta), JSON.stringify(call));
        return "the listed tool was invoked over newline-delimited JSON-RPC with no headers";
      } finally {
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, "utf8"));
          await reapFixturePid(pid);
        }
      }
    });

    const runRawWireCall = async (env: IsolatedEnv, code: string) => {
      mock.setTurns([{ toolCalls: [{ id: "wire-result", name: "codemode", args: { code } }] }, { text: "done" }]);
      const turn = await runJson(env, []);
      const output = turn.ends.get("wire-result");
      assert(turn.code === 0 && output && !output.isError, JSON.stringify(output) + turn.stderr);
      return codemodeResultObject(output);
    };

    await runScenario("[#24212] raw MCP results default omitted content and reject non-array content", env =>
      withWireTools(env, ["structured", "broken", "null_content"].map(name => ({ name, inputSchema: objectSchema })),
        async () => {
          const result = await runRawWireCall(env, `
            const valid = await tools.mcp__wire__structured({});
            const errors = [];
            for (const name of ["mcp__wire__broken", "mcp__wire__null_content"]) {
              try { await tools[name]({}); errors.push(null); }
              catch (error) { errors.push(String(error)); }
            }
            return { valid, errors };
          `);
          assert(isDeepStrictEqual(result.valid, { content: [], structuredContent: { ok: true } }), JSON.stringify(result));
          assert(result.errors.length === 2
            && result.errors.every((error: string | null) => error?.includes("Invalid MCP tools/call result")), JSON.stringify(result));
          return "raw content defaults to an empty array only when omitted";
        }, name => name === "structured" ? { structuredContent: { ok: true } }
          : { content: name === "broken" ? "not a list" : null }, "codemode"));

    await runScenario("[#24213] raw MCP structuredContent supports arrays, null and primitives", env =>
      withWireTools(env, [{ name: "structured", inputSchema: objectSchema }], async () => {
        const values = [[{ id: 1 }, { id: 2 }], null, "text", 3, false];
        const result = await runRawWireCall(env, `
          const results = [];
          for (const value of ${JSON.stringify(values)}) {
            results.push(await tools.mcp__wire__structured({ value }));
          }
          return { results };
        `);
        assert(isDeepStrictEqual(result.results, values.map(structuredContent => ({ content: [], structuredContent }))), JSON.stringify(result));
        return "all five wire values survived in their raw CallToolResult";
      }, (_name, { value }) => ({ content: [], structuredContent: value }), "codemode"));

    await runScenario("[#24273] empty MCP content renders structured data as exact JSON text for the model", env =>
      withWireTools(env, [{ name: "structured", inputSchema: objectSchema }], async () => {
        mock.setTurns([{ toolCalls: [{ id: "structured", name: "mcp__wire__structured", args: {} }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const end = turn.ends.get("structured");
        const text = JSON.stringify([{ id: 1 }], null, 2);
        assert(turn.code === 0 && turn.reqs.length === 2 && end && !end.isError
          && isDeepStrictEqual(end.content, [{ type: "text", text }]), JSON.stringify(end) + turn.stderr);
        const message = findToolResultMessage(turn.reqs[1].messages, "structured");
        assert(toolResultText(message) === text, JSON.stringify(message));
        return "one text block carried the JSON through to the next model request";
      }, () => ({ content: [], structuredContent: [{ id: 1 }] })));

    for (const fixture of [
      { name: "[#24320] busy refresh lock sends an already authorized client to the browser", mode: "busy" },
      { name: "[#24325] changing the redirect URI still refreshes with the stored client", mode: "refresh" },
      { name: "[#24326] revoked refresh keeps the registered client for the same redirect URI", mode: "same" },
      { name: "[#24327] revoked refresh drops the old client and tokens for a different redirect URI", mode: "different" },
      { name: "cancelling while the refresh lock is held attempts no refresh", mode: "cancel" },
    ]) {
      await runScenario(fixture.name, async env => {
        const registrations: Record<string, unknown>[] = [];
        const grants: URLSearchParams[] = [];
        const browserVisits: URL[] = [];
        let revoked = false;
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const url = new URL(req.url);
          switch (url.pathname) {
            case "/.well-known/oauth-protected-resource/mcp":
              return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] });
            case "/.well-known/oauth-authorization-server":
              return Response.json({
                issuer: url.origin, authorization_endpoint: `${url.origin}/authorize`,
                token_endpoint: `${url.origin}/token`, registration_endpoint: `${url.origin}/register`,
                response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
              });
            case "/register": {
              const registration = await req.json();
              registrations.push(registration);
              return Response.json({ ...registration, client_id: `client-${registrations.length}` }, { status: 201 });
            }
            case "/authorize": {
              browserVisits.push(url);
              const redirect = new URL(url.searchParams.get("redirect_uri")!);
              redirect.searchParams.set("code", "fixture-code");
              redirect.searchParams.set("state", url.searchParams.get("state")!);
              return Response.redirect(redirect);
            }
            case "/token": {
              const params = new URLSearchParams(await req.text());
              grants.push(params);
              if (params.get("grant_type") === "refresh_token" && revoked) {
                return Response.json({ error: "invalid_grant" }, { status: 400 });
              }
              return Response.json({
                access_token: `access-${grants.length}`, refresh_token: "fixture-refresh", token_type: "Bearer",
              });
            }
            default:
              return new Response(null, { status: 404 });
          }
        } });
        const browser = join(env.cwd, "xdg-open");
        const opened = join(env.cwd, "authorization-url");
        const stateFile = join(env.agentDir, "mcp-oauth", "issues.json");
        const lockFile = stateFile + ".refresh.lock";
        const saved = () => JSON.parse(readFileSync(stateFile, "utf8"));
        const grantTypes = () => grants.map(grant => grant.get("grant_type")).join(",");
        const resource = new URL("/mcp", server.url).href;
        const configure = (callbackUrl?: string) =>
          writeMcpConfig(env, { mcpServers: { issues: { url: resource, oauth: { callbackUrl } } } });
        const loginArgs = ["mcp", "login", "issues", "--timeout"];
        let ownsLock = false;
        try {
          writeFileSync(browser, '#!/bin/sh\nexec curl --silent --location --max-time 10 "$1" >/dev/null\n', { mode: 0o755 });
          env.env.PATH = `${env.cwd}:${env.env.PATH}`;
          configure();
          const first = await runMito(bin, [...loginArgs, "20"], env, 25_000);
          assert(first.code === 0 && registrations.length === 1 && browserVisits.length === 1
            && grantTypes() === "authorization_code" && saved().tokens.access_token === "access-1", first.stdout + first.stderr);
          const firstRedirect = browserVisits[0].searchParams.get("redirect_uri");
          assert(firstRedirect && saved().clientInformation.client_id === "client-1", JSON.stringify(saved()));
          const redirect = new URL(firstRedirect);
          if (fixture.mode === "refresh" || fixture.mode === "different") redirect.pathname = "/callback";
          configure(redirect.href);
          writeFileSync(browser, '#!/bin/sh\nprintf "%s\\n" "$1" > "$PWD/authorization-url"\n', { mode: 0o755 });

          if (fixture.mode === "busy" || fixture.mode === "cancel") {
            writeFileSync(lockFile, String(process.pid), { flag: "wx" });
            ownsLock = true;
          }
          if (fixture.mode === "refresh") {
            const next = await runMito(bin, [...loginArgs, "20"], env, 25_000);
            assert(next.code === 0 && !existsSync(opened) && registrations.length === 1
              && grants[1]?.get("client_id") === "client-1" && grantTypes() === "authorization_code,refresh_token"
              && saved().clientInformation.client_id === "client-1" && saved().tokens.access_token === "access-2",
              next.stdout + next.stderr);
            return "refresh reused client-1 without opening a second browser";
          }
          if (fixture.mode === "cancel") {
            const result = await runMito(bin, [...loginArgs, "1"], env);
            assert(result.code === 1 && result.stderr.includes("was cancelled or not completed within 1s")
              && result.ms < 4_000 && readFileSync(lockFile, "utf8") === String(process.pid), JSON.stringify(result));
            rmSync(lockFile);
            ownsLock = false;
            assert(!existsSync(lockFile) && grantTypes() === "authorization_code" && browserVisits.length === 1
              && !existsSync(opened) && saved().tokens.access_token === "access-1", JSON.stringify(grants));
            return "the sign-in exited while another process held the lock and before any refresh or browser step";
          }

          revoked = fixture.mode === "same" || fixture.mode === "different";
          const started = performance.now();
          const proc = Bun.spawn([bin, ...loginArgs, "20"], {
            cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
          });
          const stdout = new Response(proc.stdout).text();
          const stderr = new Response(proc.stderr).text();
          try {
            const deadline = performance.now() + 15_000;
            let authorization: URL | undefined;
            while (performance.now() < deadline && proc.exitCode === null) {
              if (existsSync(opened)) {
                const line = readFileSync(opened, "utf8");
                if (line.endsWith("\n")) {
                  authorization = new URL(line.trim());
                  break;
                }
              }
              await Bun.sleep(20);
            }
            assert(authorization, "the second login did not reach the browser step");
            const nextClient = fixture.mode === "different" ? "client-2" : "client-1";
            assert(authorization.searchParams.get("client_id") === nextClient
              && authorization.searchParams.get("redirect_uri") === redirect.href
              && browserVisits.length === 1, authorization.href);
            assert(grantTypes() === (revoked ? "authorization_code,refresh_token" : "authorization_code"),
              JSON.stringify(grants.map(grant => grant.toString())));
            if (fixture.mode === "busy") {
              assert(performance.now() - started >= 5_000 && readFileSync(lockFile, "utf8") === String(process.pid),
                "the browser step began before the refresh-lock deadline");
            }
            if (fixture.mode === "different") {
              assert(isDeepStrictEqual(registrations.length, 2) && isDeepStrictEqual(registrations[1].redirect_uris, [redirect.href])
                && saved().clientInformation.client_id === "client-2" && saved().tokens === undefined, JSON.stringify(saved()));
            } else {
              assert(registrations.length === 1, JSON.stringify(registrations));
            }
            proc.stdin.write("\n");
            proc.stdin.end();
            assert(await Promise.race([proc.exited.then(() => true), Bun.sleep(15_000).then(() => false)]),
              "login stayed open after cancelling its browser step");
            assert(proc.exitCode === 1 && (await stderr).includes("was cancelled"), await stdout);
            return `the second sign-in reached the browser as ${nextClient} with the expected credentials`;
          } finally {
            await stopFixtureProcess(proc);
            await Promise.all([stdout, stderr]);
          }
        } finally {
          if (ownsLock) rmSync(lockFile, { force: true });
          await server.stop(true);
        }
      });
    }
    for (const fixture of [
      { name: "unrelated browser request leaves the OAuth sign-in pending", mode: "unrelated" },
      { name: "stale loopback state leaves the current OAuth sign-in pending", mode: "stale" },
      { name: "loopback request without state leaves the OAuth sign-in pending", mode: "no-state" },
      { name: "OAuth denial with the current state displays the reason and ends sign-in", mode: "denied" },
      { name: "OAuth callback with matching state but no code ends sign-in", mode: "no-code" },
      { name: "[#24317] a second sign-in refreshes stored tokens without opening the browser", mode: "refresh" },
      { name: "[#24323] a second OAuth sign-in supersedes the first pending authorization", mode: "superseded" },
      { name: "[#24283] changing the MCP server URL invalidates the stored OAuth grant", mode: "resource" },
      { name: "[#24285] metadata discovery rejects an issuer other than the advertised authorization server", mode: "issuer" },
      { name: "OAuth login rejects every upstream non-HTTP authorization endpoint before launching it", mode: "endpoint" },
      { name: "a granted OAuth scope survives a code exchange and refresh that omit scope", mode: "scope" },
      { name: "advertised OAuth scopes request offline consent and become the saved grant", mode: "advertised-scope" },
    ]) {
      await runScenario(fixture.name, async env => {
        const grants: URLSearchParams[] = [];
        const registrations: Record<string, unknown>[] = [];
        const authorizations: URL[] = [];
        const codes = new Map<string, URL>();
        const pending = new Set<ReturnType<typeof Bun.spawn>>();
        const stateFile = join(env.agentDir, "mcp-oauth", "batch.json");
        const saved = () => JSON.parse(readFileSync(stateFile, "utf8"));
        const capture = join(env.cwd, "opened-url");
        const loginArgs = [bin, "mcp", "login", "batch", "--timeout", "20"];
        let authorizationEndpoint: string | undefined;
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const url = new URL(req.url);
          switch (url.pathname) {
            case "/.well-known/oauth-protected-resource/mcp":
            case "/.well-known/oauth-protected-resource/mcp/replacement":
              return Response.json({
                resource: url.href.replace("/.well-known/oauth-protected-resource", ""),
                authorization_servers: [url.origin],
                scopes_supported: fixture.mode === "advertised-scope" ? ["issues:read", "offline_access"] : undefined,
              });
            case "/.well-known/oauth-authorization-server":
              return Response.json({
                issuer: fixture.mode === "issuer" ? "https://idp.example" : url.origin,
                authorization_endpoint: authorizationEndpoint ?? `${url.origin}/authorize`,
                token_endpoint: `${url.origin}/token`,
                registration_endpoint: `${url.origin}/register`,
                response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
                token_endpoint_auth_methods_supported: ["none"],
              });
            case "/register": {
              const registration = await req.json();
              registrations.push(registration);
              return Response.json({ ...registration, client_id: `client-${registrations.length}` }, { status: 201 });
            }
            case "/authorize": {
              authorizations.push(url);
              const code = `code-${authorizations.length}`;
              codes.set(code, url);
              const redirect = new URL(url.searchParams.get("redirect_uri")!);
              redirect.searchParams.set("state", url.searchParams.get("state")!);
              redirect.searchParams.set("code", code);
              return Response.redirect(redirect);
            }
            case "/token": {
              const params = new URLSearchParams(await req.text());
              grants.push(params);
              if (params.get("grant_type") === "authorization_code") {
                const code = params.get("code")!;
                const authorization = codes.get(code);
                const challenge = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url");
                if (!authorization || authorization.searchParams.get("code_challenge") !== challenge
                    || authorization.searchParams.get("client_id") !== params.get("client_id")
                    || authorization.searchParams.get("redirect_uri") !== params.get("redirect_uri")) {
                  return Response.json({ error: "invalid_grant" }, { status: 400 });
                }
                codes.delete(code);
              } else if (params.get("grant_type") !== "refresh_token" || params.get("refresh_token") !== "refresh-1"
                  || params.get("client_id") !== "client-1") {
                return Response.json({ error: "invalid_grant" }, { status: 400 });
              }
              return Response.json({
                access_token: `access-${grants.length}`, refresh_token: `refresh-${grants.length}`, token_type: "Bearer",
              });
            }
            default:
              return new Response(null, { status: 404 });
          }
        } });
        const start = (label: string) => {
          const path = `${capture}-${label}`;
          const proc = Bun.spawn(loginArgs, {
            cwd: env.cwd, env: { ...env.env, MCP_BROWSER_CAPTURE: path }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
          });
          pending.add(proc);
          const stdout = new Response(proc.stdout).text();
          const stderr = new Response(proc.stderr).text();
          const finished = async () => ({ code: await proc.exited, stdout: await stdout, stderr: await stderr });
          const redirect = async () => {
            const deadline = performance.now() + 15_000;
            while (!existsSync(path) && proc.exitCode === null && performance.now() < deadline) await Bun.sleep(20);
            assert(existsSync(path), proc.exitCode === null ? "browser did not open" : JSON.stringify(await finished()));
            const authorization = new URL(readFileSync(path, "utf8").trim());
            const response = await fetch(authorization, { redirect: "manual", signal: AbortSignal.timeout(5000) });
            const location = response.headers.get("location");
            assert(response.status === 302 && location, `authorization returned ${response.status}`);
            return new URL(location);
          };
          return { path, finished, redirect };
        };
        const callback = (url: URL) => fetch(url, { signal: AbortSignal.timeout(5000) });
        try {
          writeFileSync(join(env.cwd, "xdg-open"),
            '#!/bin/sh\nprintf "%s\\n" "$1" > "$MCP_BROWSER_CAPTURE.tmp"\nmv "$MCP_BROWSER_CAPTURE.tmp" "$MCP_BROWSER_CAPTURE"\n',
            { mode: 0o755 });
          env.env.PATH = `${env.cwd}:${env.env.PATH}`;
          writeMcpConfig(env, { mcpServers: { batch: {
            url: new URL("/mcp", server.url).href,
            oauth: { callbackUrl: "http://127.0.0.1/callback", scope: fixture.mode === "scope" ? "issues:read" : undefined },
          } } });

          if (fixture.mode === "issuer" || fixture.mode === "endpoint") {
            const invalidEndpoints = fixture.mode === "issuer" ? [undefined] : ["file://idp.example/share/x.exe", "search-ms:query=x", "ms-msdt:/id"];
            for (const [i, endpoint] of invalidEndpoints.entries()) {
              authorizationEndpoint = endpoint;
              const attempt = start(`rejected-${i}`);
              const result = await attempt.finished();
              const error = fixture.mode === "issuer" ? /issuer.*mismatch/i : /invalid authorization endpoint/i;
              assert(result.code === 1 && error.test(result.stderr) && !existsSync(attempt.path), JSON.stringify(result));
            }
            assert(grants.length === 0 && registrations.length === 0 && !existsSync(stateFile), "discovery failure changed OAuth state");
            return "the login stopped during discovery";
          }

          const first = start("first");
          const redirect = await first.redirect();
          assert(redirect.searchParams.get("state") === saved().oauthState && saved().codeVerifier, JSON.stringify(saved()));

          if (fixture.mode === "superseded") {
            const second = start("second");
            const next = await second.redirect();
            assert(next.searchParams.get("state") !== redirect.searchParams.get("state"), "sign-ins reused state");
            const response = await callback(redirect);
            assert(response.status === 200, `first callback returned ${response.status}`);
            await response.text();
            const rejected = await first.finished();
            assert(rejected.code === 1 && rejected.stderr.includes("Another sign-in to this MCP server started since")
              && grants.length === 0 && saved().oauthState === next.searchParams.get("state"), JSON.stringify(rejected));
            const current = await callback(next);
            assert(current.status === 200, `second callback returned ${current.status}`);
            await current.text();
            assert((await second.finished()).code === 0 && grants[0]?.get("code") === "code-2", JSON.stringify(grants));
            return "only the newer authorization reached token exchange";
          }

          const unrelated = new URL(redirect);
          if (fixture.mode === "unrelated" || fixture.mode === "stale" || fixture.mode === "no-state") {
            if (fixture.mode === "unrelated") unrelated.pathname = "/favicon.ico";
            if (fixture.mode === "stale") unrelated.searchParams.set("state", "other-sign-in");
            if (fixture.mode === "no-state") unrelated.searchParams.delete("state");
            const response = await callback(unrelated);
            const text = await response.text();
            const status = fixture.mode === "unrelated" ? 404 : 400;
            assert(response.status === status
              && text.includes(status === 404 ? "Not found" : "Invalid or expired OAuth state"), text);
          } else if (fixture.mode === "denied" || fixture.mode === "no-code") {
            unrelated.searchParams.delete("code");
            if (fixture.mode === "denied") {
              unrelated.searchParams.set("error", "access_denied");
              unrelated.searchParams.set("error_description", "Denied <by user>");
            }
            const response = await callback(unrelated);
            const body = await response.text();
            if (fixture.mode === "denied") {
              assert(response.status === 200 && response.headers.get("content-type") === "text/html; charset=utf-8"
                && body.includes("Authorization failed. You may close this window.")
                && body.includes("Denied &lt;by user&gt;"), body);
            } else {
              assert(response.status === 400 && body.includes("Missing authorization code"), body);
            }
            const result = await first.finished();
            assert(result.code === 1 && result.stderr.includes(fixture.mode === "denied"
              ? "Denied <by user>" : "OAuth callback did not include an authorization code")
              && grants.length === 0 && !saved().tokens, JSON.stringify(result));
            return "the browser and CLI both reported the authorization failure";
          }

          assert(grants.length === 0 && !saved().tokens, "authorization was exchanged before its callback");
          const response = await callback(redirect);
          assert(response.status === 200 && (await response.text()).includes("Authorization complete."), "valid callback failed");
          const signedIn = await first.finished();
          assert(signedIn.code === 0 && saved().tokens.access_token === "access-1"
            && grants[0]?.get("grant_type") === "authorization_code", JSON.stringify(signedIn));
          if (fixture.mode === "advertised-scope") {
            const query = authorizations[0]?.searchParams;
            assert(query?.get("scope") === "issues:read offline_access" && query.get("prompt") === "consent"
              && saved().tokens.scope === query.get("scope"), JSON.stringify(saved()));
            return "the advertised scope reached the browser and was saved with the token";
          }
          if (fixture.mode === "resource") {
            const replacementUrl = new URL("/mcp/replacement", server.url).href;
            writeMcpConfig(env, { mcpServers: { batch: { url: replacementUrl, oauth: {} } } });
            const replacement = start("replacement");
            const next = await replacement.redirect();
            assert(grants.map(grant => grant.get("grant_type")).join(",") === "authorization_code"
              && saved().serverUrl === replacementUrl && saved().tokens === undefined
              && authorizations[1]?.searchParams.get("resource") === replacementUrl, JSON.stringify(saved()));
            const page = await callback(next);
            assert(page.status === 200, "the replacement server's callback failed");
            await page.text();
            const result = await replacement.finished();
            assert(result.code === 0 && saved().tokens.access_token === "access-2"
              && grants[1]?.get("grant_type") === "authorization_code", JSON.stringify(result));
            return "the replacement server obtained a new grant without refreshing the previous one";
          }
          if (fixture.mode === "refresh" || fixture.mode === "scope") {
            if (fixture.mode === "scope") {
              assert(saved().tokens.scope === "issues:read"
                && authorizations[0]?.searchParams.get("scope") === "issues:read", JSON.stringify(saved()));
            }
            const second = start("refresh");
            const refreshed = await second.finished();
            assert(refreshed.code === 0 && !existsSync(second.path) && authorizations.length === 1
              && grants[1]?.get("grant_type") === "refresh_token" && saved().tokens.access_token === "access-2",
              JSON.stringify(refreshed));
            if (fixture.mode === "scope") assert(saved().tokens.scope === "issues:read", JSON.stringify(saved()));
            return "the second invocation refreshed the stored grant without opening a browser";
          }
          return "the valid callback completed the sign-in after the unrelated request";
        } finally {
          await Promise.all([...pending].map(stopFixtureProcess));
          await server.stop(true);
        }
      });
    }

    for (const fixture of [
      { name: "stdio EOF ignores trailing whitespace during initialization", tail: " \t\r", expected: "stdio MCP process closed stdout" },
      { name: "stdio EOF reports a complete JSON response missing its frame delimiter", tail: JSON.stringify({
        jsonrpc: "2.0", id: 1, result: wireInitialize("2025-06-18"),
      }), expected: "MCP stdio server closed with an incomplete JSON-RPC message" },
    ]) {
      await runScenario(fixture.name, async env => {
        const script = join(env.cwd, "unterminated.cjs");
        const pidFile = join(env.cwd, "stdio.pid");
        writeFileSync(script, `
          require("node:fs").writeFileSync(process.argv[2], String(process.pid));
          const lines = require("node:readline").createInterface({ input: process.stdin });
          lines.once("line", line => {
            if (JSON.parse(line).method !== "initialize") process.exit(2);
            process.stdout.write(${JSON.stringify(fixture.tail)}, () => process.exit(0));
          });
        `);
        writeMcpConfig(env, { mcpServers: { wire: { command: process.execPath, args: [script, pidFile] } } });
        try {
          const result = await runMito(bin, ["mcp", "list"], env);
          assert(result.code === 1 && result.stdout.includes("wire: failed")
            && result.stdout.includes(fixture.expected), result.stdout + result.stderr);
          assert(waitDead(Number(readFileSync(pidFile, "utf8")), 15_000), "stdio fixture was not reaped");
          return "the compiled client reported the expected stdout closure";
        } finally {
          if (existsSync(pidFile)) await reapFixturePid(Number(readFileSync(pidFile, "utf8")));
        }
      });
    }

    type HttpExchange = {
      method: string;
      id?: number;
      params?: { cursor?: string; name?: string; arguments?: Record<string, unknown>; uri?: string };
      headers: Headers;
    };
    const textResult = (text: string) => ({ content: [{ type: "text", text }] });
    const batchTool = { name: "probe", inputSchema: { type: "object" } };
    const batchEnvelope = (id: number | undefined, result: unknown) => ({ jsonrpc: "2.0", id, result });
    const batchSseHeaders = { "content-type": "text/event-stream" };
    const batchStream = (
      chunks: (Uint8Array | string)[],
      headers: Record<string, string>,
      keepOpen = false,
    ) => {
      let next = 0;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (next === chunks.length) {
            if (!keepOpen) controller.close();
            return;
          }
          const chunk = chunks[next++];
          controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
          if (next < chunks.length) await Bun.sleep(10);
        },
      }), { headers });
    };
    const withBatchHttp = async (
      env: IsolatedEnv,
      respond: (exchange: HttpExchange) => Response | undefined,
      exercise: (traffic: HttpExchange[], url: URL) => Promise<string>,
      config: Record<string, unknown> = {},
    ) => {
      const traffic: HttpExchange[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const exchange: HttpExchange = {
            ...(req.method === "POST" ? await req.json() : { method: req.method }),
            headers: req.headers,
          };
          traffic.push(exchange);
          const response = respond(exchange);
          if (response) return response;
          const reply = (result: unknown) => Response.json(batchEnvelope(exchange.id, result));
          switch (exchange.method) {
            case "initialize": return reply(wireInitialize("2025-06-18"));
            case "tools/list": return reply({ tools: [batchTool] });
            case "notifications/initialized": return new Response(null, { status: 202 });
            case "DELETE": return new Response(null, { status: 204 });
            default: return new Response(null, { status: 405 });
          }
        },
      });
      try {
        const url = new URL("/mcp", server.url);
        writeMcpConfig(env, { mcpServers: { wire: { url: url.href, exposure: "direct", ...config } } });
        return await exercise(traffic, url);
      } finally {
        await server.stop(true);
      }
    };
    const runBatchProbe = async (env: IsolatedEnv) => {
      mock.setTurns([{ toolCalls: [{ id: "probe", name: "mcp__wire__probe", args: {} }] }, { text: "done" }]);
      const turn = await runJson(env, [], 8000);
      const result = turn.ends.get("probe");
      assert(turn.code === 0 && result, turn.stdout + turn.stderr);
      return result;
    };

    const streamText = "café €";
    for (const fixture of [
      {
        name: "[#24345] SSE joins data lines across chunks with comments and event IDs",
        send: (head: string, rest: string) => batchStream(
          [`: keepalive\r\nid: 7\r\ndata: ${head}\r\n`, `data: ${rest}\r\n\r\n`], batchSseHeaders),
      },
      {
        name: "[#24346] SSE accepts mixed CR, LF and split CRLF line endings",
        send: (head: string, rest: string) => batchStream(
          [`id: 1\r: comment\ndata: ${head}\r`, `\ndata: ${rest}\n\r\n`], batchSseHeaders),
      },
      {
        name: "[#24348] SSE dispatches a CR-terminated response while the stream remains open",
        send: (head: string, rest: string) => batchStream([`data: ${head}${rest}\r\r`], batchSseHeaders, true),
      },
      {
        name: "[#24362] HTTP reassembles UTF-8 split inside the BOM and payload",
        send: (head: string, rest: string) => {
          const encoder = new TextEncoder();
          const bytes = encoder.encode(`\uFEFF${head}${rest}`);
          const split = bytes.indexOf(0xc3) + 1;
          return batchStream([bytes.slice(0, 1), bytes.slice(1, 2), bytes.slice(2, split), bytes.slice(split)],
            { "content-type": "application/json" });
        },
      },
    ]) {
      await runScenario(fixture.name, env => withBatchHttp(env, exchange => {
        if (exchange.method !== "tools/call") return;
        const serialized = JSON.stringify(batchEnvelope(exchange.id, textResult(streamText)));
        const split = serialized.indexOf(',"result"') + 1;
        return fixture.send(serialized.slice(0, split), serialized.slice(split));
      }, async () => {
        const result = await runBatchProbe(env);
        assert(!result.isError && result.text === streamText, JSON.stringify(result));
        return "the tool received the complete response";
      }));
    }

    for (const fixture of [
      { name: "[#24360] HTTP rejects 202 Accepted for a request needing a response",
        send: () => new Response(null, { status: 202 }), expected: /202.*without a response/ },
      { name: "[#24358] HTTP reports when a response stream ends without an answer",
        send: () => new Response(": no response\n\n", { headers: batchSseHeaders }),
        expected: /MCP response stream failed: stream ended without a response/ },
      { name: "[#24364] HTTP includes the body in a request error",
        send: () => new Response("Invalid Accept header", { status: 400 }), expected: /400: Invalid Accept header/ },
    ]) {
      await runScenario(fixture.name, env => withBatchHttp(env, exchange =>
        exchange.method === "tools/call" ? fixture.send() : undefined, async () => {
        const result = await runBatchProbe(env);
        assert(result.isError && fixture.expected.test(result.text), JSON.stringify(result));
        return result.text;
      }));
    }

    await runScenario("[#24361] HTTP enforces the JSON message limit during tools/list", env =>
      withBatchHttp(env, exchange => {
        if (exchange.method !== "tools/list") return;
        const description = exchange.params?.cursor === "overflow" ? "x".repeat(16 * 1024 * 1024) : "First page";
        return Response.json(batchEnvelope(exchange.id, {
          tools: [{ ...batchTool, description }], ...(description === "First page" ? { nextCursor: "overflow" } : {}),
        }));
      }, async traffic => {
        const result = await runMito(bin, ["mcp", "list"], env);
        assert(result.code === 1 && /MCP JSON response exceeds/.test(result.stdout), result.stdout + result.stderr);
        assert(isDeepStrictEqual(traffic.filter(entry => entry.method === "tools/list")
          .map(entry => entry.params?.cursor), [undefined, "overflow"]), "the first page was not accepted");
        return "the first page passed and the oversized JSON page was refused";
      }));

    await runScenario("[#24363] HTTP closes a resumed SSE request after a bounded error excerpt", async env => {
      let cancelled = false;
      return withBatchHttp(env, exchange => {
        if (exchange.method === "tools/call") {
          return new Response("id: checkpoint\ndata:\n\n", { headers: batchSseHeaders });
        }
        if (exchange.method === "GET" && exchange.headers.get("last-event-id") === "checkpoint") {
          const bytes = new TextEncoder().encode("resumed response denied " + "x".repeat(1024));
          return new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
              controller.enqueue(bytes);
              await Bun.sleep(15);
            },
            cancel() { cancelled = true; },
          }), { status: 500 });
        }
      }, async traffic => {
        const result = await runBatchProbe(env);
        assert(result.isError && result.text.includes("HTTP MCP status 500: resumed response denied")
          && result.text.length < 600, JSON.stringify(result));
        assert(traffic.filter(entry => entry.method === "GET"
          && entry.headers.get("last-event-id") === "checkpoint").length === 1, "expected a single resume request");
        for (let i = 0; i < 40 && !cancelled; i++) await Bun.sleep(25);
        assert(cancelled, "server did not observe the resumed request close");
        return "the server observed the disconnect before ending its error body";
      });
    });

    await runScenario("[#24352] HTTP negotiates session and revision headers for JSON and SSE", env =>
      withBatchHttp(env, exchange => {
        if (exchange.method === "initialize") {
          return Response.json(batchEnvelope(exchange.id, {
            ...wireInitialize("2025-06-18"), capabilities: { tools: {}, resources: { subscribe: true } },
          }),
            { headers: { "mcp-session-id": "session-1" } });
        }
        if (exchange.method === "tools/call") {
          return new Response(`data: ${JSON.stringify(batchEnvelope(exchange.id, textResult("hello")))}\n\n`,
            { headers: batchSseHeaders });
        }
        if (exchange.method === "GET") {
          const notification = { jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: "docs://update" } };
          return new Response(`data: ${JSON.stringify(notification)}\n\n`, { headers: batchSseHeaders });
        }
      }, async traffic => {
        mock.setTurns([
          { toolCalls: [{ id: "probe", name: "mcp__wire__probe", args: {} }] },
          { toolCalls: [{ id: "poll", name: "mcp_poll_resource_updates", args: { server: "wire" } }] },
          { text: "done" },
        ]);
        const turn = await runJson(env, []);
        const result = turn.ends.get("probe");
        const update = turn.ends.get("poll");
        assert(turn.code === 0 && result && !result.isError && result.text === "hello"
          && update && !update.isError && update.text.includes("docs://update"), JSON.stringify({ result, update }));
        assert(traffic[0]?.method === "initialize" && !traffic[0].headers.has("mcp-session-id"), "invalid initial request");
        for (const method of ["notifications/initialized", "tools/list", "tools/call", "GET", "DELETE"]) {
          const exchange = traffic.find(entry => entry.method === method);
          assert(exchange?.headers.get("mcp-session-id") === "session-1"
            && exchange.headers.get("mcp-protocol-version") === "2025-06-18", `missing negotiated headers for ${method}`);
        }
        assert(!traffic.find(entry => entry.method === "GET")?.headers.has("last-event-id"), "fresh GET tried to resume");
        return "initialization, tool traffic and teardown used the expected headers";
      }));

    await runScenario("[#24367] HTTP session teardown reuses the latest OAuth bearer", async env => {
      const grants: string[] = [];
      return withBatchHttp(env, exchange => {
        if (exchange.method === "initialize") {
          return Response.json(batchEnvelope(exchange.id, wireInitialize("2025-06-18")),
            { headers: { "mcp-session-id": "auth-session" } });
        }
        if (exchange.method === "tools/call" && exchange.headers.get("authorization") === "Bearer before-refresh") {
          return new Response("expired", { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } });
        }
        if (exchange.method === "tools/call") return Response.json(batchEnvelope(exchange.id, textResult("renewed")));
      }, async (traffic, url) => {
        // Use a separate mock endpoint for OAuth so every token request is counted.
        const tokenServer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          grants.push(new URLSearchParams(await req.text()).get("grant_type") ?? "");
          return Response.json({ access_token: "after-refresh", refresh_token: "rotated", token_type: "Bearer" });
        } });
        try {
          const dir = join(env.agentDir, "mcp-oauth");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "wire.json"), JSON.stringify({
            serverUrl: url.href,
            clientInformation: { client_id: "fixture", token_endpoint_auth_method: "none" },
            discovery: {
              authorizationServerUrl: tokenServer.url.origin,
              authorizationServerMetadata: {
                issuer: tokenServer.url.origin,
                authorization_endpoint: new URL("/authorize", tokenServer.url).href,
                token_endpoint: tokenServer.url.href,
                response_types_supported: ["code"],
              },
            },
            tokens: { access_token: "before-refresh", refresh_token: "original", token_type: "Bearer" },
          }));
          const result = await runBatchProbe(env);
          assert(!result.isError && result.text === "renewed", JSON.stringify(result));
          const bearers = (method: string) => traffic.filter(entry => entry.method === method)
            .map(entry => entry.headers.get("authorization"));
          assert(isDeepStrictEqual(bearers("tools/call"), ["Bearer before-refresh", "Bearer after-refresh"])
            && isDeepStrictEqual(bearers("DELETE"), ["Bearer after-refresh"])
            && traffic.find(entry => entry.method === "DELETE")?.headers.get("mcp-session-id") === "auth-session"
            && isDeepStrictEqual(grants, ["refresh_token"]), JSON.stringify({ grants, deletes: bearers("DELETE") }));
          return "one refresh and the last bearer on DELETE";
        } finally {
          await tokenServer.stop(true);
        }
      }, { oauth: {} });
    });

    const statelessRevision = "2026-07-28";
    for (const fixture of [
      { name: "[#24370] HTTP falls back after rejected initialize and sends stateless requests", mode: "rejected" },
      { name: "[#24371] HTTP drops the session when initialize selects the stateless revision", mode: "session" },
      { name: "[#24225] stateless discovery rejects unsupported versions", mode: "unsupported" },
    ]) {
      await runScenario(fixture.name, env => withBatchHttp(env, exchange => {
        const reply = (result: unknown) => Response.json(batchEnvelope(exchange.id, result),
          { headers: { "mcp-session-id": "must-not-be-reused" } });
        if (exchange.method === "initialize") {
          if (fixture.mode === "session") return reply(wireInitialize(statelessRevision));
          return Response.json({ jsonrpc: "2.0", id: exchange.id,
            error: { code: -32022, message: "Unsupported protocol version", data: { supported: [statelessRevision] } } },
          { status: 400 });
        }
        if (exchange.method === "server/discover") {
          return reply({ supportedVersions: [fixture.mode === "unsupported" ? "2027-01-01" : statelessRevision],
            capabilities: { tools: {}, resources: {} } });
        }
        if (exchange.method === "tools/list") return reply({ tools: [{
          ...batchTool, inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
        }] });
        if (exchange.method === "tools/call") return reply(textResult("stateless reply"));
        if (exchange.method === "resources/read") return Response.json({
          jsonrpc: "2.0", id: exchange.id, error: { code: -32602, message: "Unknown resource" },
        }, { status: 404 });
      }, async traffic => {
        if (fixture.mode === "rejected") {
          mock.setTurns([
            { toolCalls: [{ id: "probe", name: "mcp__wire__probe", args: { region: "Zürich" } }] },
            { toolCalls: [{ id: "missing", name: "read_mcp_resource", args: { server: "wire", uri: "file:///missing" } }] },
            { text: "done" },
          ]);
          const turn = await runJson(env, []);
          const result = turn.ends.get("probe");
          const missing = turn.ends.get("missing");
          assert(turn.code === 0 && result && !result.isError && result.text === "stateless reply"
            && missing?.isError && missing.text.includes("Unknown resource"), JSON.stringify({ result, missing }));
          const call = traffic.find(entry => entry.method === "tools/call");
          const read = traffic.find(entry => entry.method === "resources/read");
          assert(call?.headers.get("mcp-name") === "probe"
            && call.headers.get("mcp-param-region") === "=?base64?WsO8cmljaA==?="
            && read?.headers.get("mcp-name") === "file:///missing", "missing stateless call or resource headers");
        } else {
          const result = await runMito(bin, ["mcp", "list"], env);
          const expected = fixture.mode === "session" ? /wire: connected, 1 tool/
            : /MCP server supports none of this client's protocol versions: 2027-01-01/;
          assert(result.code === (fixture.mode === "session" ? 0 : 1) && expected.test(result.stdout),
            result.stdout + result.stderr);
        }
        const methods = fixture.mode === "unsupported" ? ["server/discover"]
          : ["initialize", "server/discover", "tools/list", ...(fixture.mode === "rejected" ? ["tools/call", "resources/read"] : [])];
        assert(isDeepStrictEqual(traffic.map(entry => entry.method), methods), JSON.stringify(traffic));
        assert(!traffic.find(entry => entry.method === "initialize")?.headers.has("mcp-method"),
          "handshake sent a stateless method header");
        for (const entry of traffic.filter(entry => entry.method !== "initialize")) {
          assert(entry.headers.get("mcp-protocol-version") === statelessRevision
            && entry.headers.get("mcp-method") === entry.method && !entry.headers.has("mcp-session-id"),
          `incorrect stateless headers for ${entry.method}`);
        }
        return methods.join(" → ");
      }, fixture.mode === "unsupported" ? { protocol: statelessRevision } : {}));
    }

    await runScenario("HTTP tool discovery paginates and exposes the second page's input schema", env =>
      withBatchHttp(env, exchange => {
        if (exchange.method !== "tools/list") return;
        const result = exchange.params?.cursor === "page-2"
          ? { tools: [{ name: "read", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
              outputSchema: { type: "object" }, annotations: { readOnlyHint: true } }], nextCursor: "" }
          : { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }], nextCursor: "page-2" };
        return Response.json(batchEnvelope(exchange.id, result));
      }, async traffic => {
        const turn = await runJson(env, []);
        assert(turn.code === 0 && turn.reqs.length === 1, turn.stdout + turn.stderr);
        const defs = toolDefMap(turn.reqs[0]);
        const search = defs.get("mcp__wire__search");
        const read = defs.get("mcp__wire__read");
        assert(search?.description === "Search" && read && JSON.stringify(read.parameters).includes('"required":["id"]'),
          JSON.stringify({ search, read }));
        assert(isDeepStrictEqual(traffic.filter(entry => entry.method === "tools/list")
          .map(entry => entry.params?.cursor), [undefined, "page-2"]), "pagination did not stop at the empty cursor");
        return "both pages reached the model with the advertised tool definitions";
      }));

    await runScenario("[#24207] codemode retains structured content and surfaces JSON-RPC errors", env =>
      withBatchHttp(env, exchange => {
        if (exchange.method !== "tools/call") return;
        if (exchange.params?.arguments?.fail) {
          return Response.json({ jsonrpc: "2.0", id: exchange.id,
            error: { code: 1234, message: "tool failed", data: { retryable: false } } });
        }
        return Response.json(batchEnvelope(exchange.id, {
          ...textResult("ok"), structuredContent: { count: exchange.params?.arguments?.count },
        }));
      }, async () => {
        mock.setTurns([{ toolCalls: [{ id: "script", name: "codemode", args: { code: `
          const value = await tools.mcp__wire__probe({count: 3});
          let message = "";
          try { await tools.mcp__wire__probe({fail: true}); } catch (error) { message = String(error); }
          return {value, message};
        ` } }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const end = turn.ends.get("script");
        assert(turn.code === 0 && end && !end.isError && end.text.includes("{"), JSON.stringify(end));
        const result = JSON.parse(end.text.slice(end.text.indexOf("{")));
        assert(isDeepStrictEqual(result.value, { ...textResult("ok"), structuredContent: { count: 3 } })
          && result.message.includes("tool failed"), JSON.stringify(result));
        return "the script got the structured result and caught the protocol error";
      }, { exposure: "codemode" }));

    await runScenario("[#24304] stdio sends one JSON-RPC message per line", async env => {
      const script = join(env.cwd, "line-writer.cjs");
      const trace = join(env.cwd, "stdin.jsonl");
      const pidFile = join(env.cwd, "stdio.pid");
      writeFileSync(script, `
        const fs = require("node:fs");
        fs.writeFileSync(process.argv[3], String(process.pid));
        process.stdin.setEncoding("utf8");
        let pending = "";
        process.stdin.on("data", chunk => {
          pending += chunk;
          let newline;
          while ((newline = pending.indexOf("\\n")) !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            fs.appendFileSync(process.argv[2], line + "\\n");
            const request = JSON.parse(line);
            const send = result => process.stdout.write(JSON.stringify({jsonrpc: "2.0", id: request.id, result}) + "\\n");
            if (request.method === "initialize") send(${JSON.stringify(wireInitialize("2025-06-18"))});
            if (request.method === "tools/list") send(${JSON.stringify({ tools: [batchTool] })});
            if (request.method === "tools/call") send({ content: [{ type: "text", text: request.params.arguments.value }] });
          }
        });
        process.stdin.on("end", () => {
          if (pending) fs.appendFileSync(process.argv[2], pending);
        });
      `);
      writeMcpConfig(env, { mcpServers: {
        wire: { command: process.execPath, args: [script, trace, pidFile], exposure: "direct" },
      } });
      try {
        const value = "line one\nline two";
        mock.setTurns([{ toolCalls: [{ id: "probe", name: "mcp__wire__probe", args: { value } }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const result = turn.ends.get("probe");
        assert(turn.code === 0 && result && !result.isError && result.text === value, JSON.stringify(result));
        const lines = readFileSync(trace, "utf8").split("\n");
        assert(lines.pop() === "", "the final request had no newline delimiter");
        const messages = lines.map(line => JSON.parse(line));
        assert(isDeepStrictEqual(messages.map(message => message.method),
          ["initialize", "notifications/initialized", "tools/list", "tools/call"])
          && messages[3]?.params.arguments.value === value, JSON.stringify(messages));
        return "initialize, notification, list and call each occupied one line";
      } finally {
        if (existsSync(pidFile)) await reapFixturePid(Number(readFileSync(pidFile, "utf8")));
      }
    });
    // Batch 7: run each script as a model-issued tool call in the live session.
    const runBatchScripts = async (env: IsolatedEnv, sources: string[]) => {
      mock.setTurns([
        ...sources.map((code, index) => ({
          toolCalls: [{ id: `script-${index}`, name: "codemode", args: { code } }],
        })),
        { text: "done" },
      ]);
      const turn = await runJson(env, ["--codemode"], 10_000);
      assert(turn.code === 0 && turn.reqs.length === sources.length + 1, turn.stdout + turn.stderr);
      return sources.map((_, index) => {
        const end = turn.ends.get(`script-${index}`);
        assert(end, `missing script-${index}: ${turn.stdout}`);
        return end;
      });
    };
    const scriptBody = (end: ToolEnd) => {
      assert(/^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/.test(String(end.content[0]?.text)),
        end.text);
      assert(end.content.slice(1).every(block => block.type === "text"), JSON.stringify(end.content));
      return end.content.slice(1).map(block => block.text).join("\n");
    };

    for (const fixture of [
      {
        name: "[#18906] Code Mode executes top-level await",
        sources: ["const x = await Promise.resolve(41); return x + 1"],
        expected: ["42"],
      },
      {
        name: "[#18962] Code Mode executes plain source with and without a leading comment",
        sources: ["text('hi')", "// just a comment\nreturn 1"],
        expected: ["hi", "1"],
      },
      {
        name: "[#18964] Code Mode leaves lookalike directives and quoted options alone",
        sources: ["// @optionsx {}\ntext(1)", 'text("// @options: {}")'],
        expected: ["1", "// @options: {}"],
      },
      {
        name: "[#18934] Code Mode rejects invalid store inputs and both size overruns inside the script",
        sources: [`
          const attempt = fn => { try { fn(); return "ok"; } catch (error) { return error.name; } };
          return [
            attempt(() => store(1, "x")),
            attempt(() => load({})),
            attempt(() => store("fn", () => 1)),
            attempt(() => store("big", "x".repeat(300 * 1024))),
            attempt(() => { for (let i = 0; i < 8; i++) store("k" + i, "x".repeat(200 * 1024)); }),
          ];
        `],
        expected: ['["TypeError","TypeError","TypeError","RangeError","RangeError"]'],
      },
    ]) {
      await runScenario(fixture.name, async env => {
        const ends = await runBatchScripts(env, fixture.sources);
        assert(ends.every(end => !end.isError), JSON.stringify(ends));
        assert(isDeepStrictEqual(ends.map(scriptBody), fixture.expected), JSON.stringify(ends));
        return `exact output from ${ends.length} script call(s)`;
      });
    }

    for (const fixture of [
      {
        name: "[#18916] Code Mode formats an object thrown in place of an Error",
        code: "throw { code: 7 }",
        messages: ['{"code":7}'],
      },
      {
        name: "[#18917] Code Mode rejects a non-serializable return value",
        code: "return 10n",
        messages: ["TypeError", "BigInt"],
      },
      {
        name: "[#18935] Code Mode explains how to handle an oversized store write",
        code: 'store("img", "x".repeat(300 * 1024));',
        messages: ['store("img") value has 307202 characters of JSON', "Show images with image()"],
      },
      {
        name: "[#18944] Code Mode interrupts an infinite microtask loop",
        code: '// @options: {"timeout_ms": 200}\nwhile (true) await null',
        messages: ["timed out"],
      },
      {
        name: "[#18956] Code Mode coerces a numeric error message to text",
        code: "const error = new Error('x'); error.message = 42; throw error;",
        messages: ["Error: 42"],
      },
    ]) {
      await runScenario(fixture.name, async env => {
        const [end] = await runBatchScripts(env, [fixture.code]);
        assert(end.isError && scriptBody(end).startsWith("Script error:\n")
          && fixture.messages.every(message => end.text.includes(message)), end.text);
        return fixture.messages.join(", ");
      });
    }

    await runScenario("[#18908] Code Mode shows non-finite numbers in console, text and thrown values", async env => {
      const [printed, thrown] = await runBatchScripts(env, [
        'console.log("avg", 0 / 0, 1 / 0, -1 / 0, { a: 1 }); text(0 / 0);',
        "throw NaN",
      ]);
      assert(!printed.isError && scriptBody(printed) === 'NaN\n<console_output>\navg NaN Infinity -Infinity {"a":1}\n</console_output>',
        printed.text);
      assert(thrown.isError && /^Script error:\n(?:Error: )?NaN(?:\n|$)/.test(scriptBody(thrown)), thrown.text);
      return "NaN and both infinities survived formatting";
    });

    await runScenario("[#18912] Code Mode retains text emitted before a script failure", async env => {
      const [end] = await runBatchScripts(env, ['text("partial");\nthrow new Error("boom")']);
      assert(end.isError && scriptBody(end).startsWith("partial\nScript error:\nError: boom"), end.text);
      return "the failed result includes its partial output";
    });

    await runScenario("[#18965] Code Mode rejects options directives on every later line", async env => {
      const sources = [
        '// count things\n// @options: {"timeout_ms": 1000}\nwhile (true) {}',
        '\n  // @options: {"timeout_ms": 1000}\nwhile (true) {}',
        'text(1)\r\n// @options: {"timeout_ms": 1}',
        '// @options: {"timeout_ms": 1}\ntext(1)\n// @options: {"timeout_ms": 2}',
      ];
      const ends = await runBatchScripts(env, sources);
      for (const [index, line] of [2, 2, 2, 3].entries()) {
        assert(ends[index].isError && ends[index].text.includes(
          `The // @options: line must be the first line of the input; found one on line ${line}`), ends[index].text);
      }
      return "all four inputs failed before execution with the directive's original line number";
    });

    const batchStatelessConfig = { protocol: "2026-07-28" };
    const batchDiscover = { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } };
    const headerProperty = (type: string | string[], name: string) => ({ type, "x-mcp-header": name });
    const scalarHeaderProperties = {
      region: headerProperty("string", "Region"),
      priority: headerProperty("integer", "Priority"),
      verbose: headerProperty("boolean", "Verbose"),
      options: { type: "object", properties: { mode: headerProperty("string", "Mode") } },
    };
    for (const fixture of [
      {
        name: "[#24251] Stateless MCP maps annotated properties at multiple nesting levels",
        properties: {
          region: headerProperty("string", "Region"),
          options: { type: "object", properties: { verbose: headerProperty(["boolean", "null"], "Verbose") } },
          count: headerProperty("integer", "Count"),
          query: { type: "string" },
        },
        args: [{ region: "north", options: { verbose: true }, count: 4, query: "unbound" }],
        expected: [{ region: "north", verbose: "true", count: "4" }],
      },
      {
        name: "[#24252] Stateless MCP ignores header annotations inside default values",
        properties: { config: { type: "object", default: { "x-mcp-header": "nope" } } },
        args: [{ config: { "x-mcp-header": "nope" } }],
        expected: [{}],
      },
      {
        name: "[#24254] Stateless MCP encodes unsafe strings and mirrors integers and booleans",
        properties: scalarHeaderProperties,
        args: [{ region: " us-west1", priority: 42, verbose: false, options: { mode: "fast" } }],
        expected: [{ region: "=?base64?IHVzLXdlc3Qx?=", priority: "42", verbose: "false", mode: "fast" }],
      },
    ]) {
      await runScenario(fixture.name, env => withBatchHttp(env, exchange => {
        const reply = (result: unknown) => Response.json(batchEnvelope(exchange.id, result));
        if (exchange.method === "server/discover") return reply(batchDiscover);
        if (exchange.method === "tools/list") return reply({ tools: [
          { ...batchTool, inputSchema: { type: "object", properties: fixture.properties } },
        ] });
        if (exchange.method === "tools/call") return reply(textResult("accepted"));
      }, async traffic => {
        mock.setTurns([
          ...fixture.args.map((args, index) => ({
            toolCalls: [{ id: `header-${index}`, name: "mcp__wire__probe", args }],
          })),
          { text: "done" },
        ]);
        const turn = await runJson(env, []);
        assert(turn.code === 0 && fixture.args.every((_, index) => {
          const end = turn.ends.get(`header-${index}`);
          return end && !end.isError && end.text === "accepted";
        }), turn.stdout + turn.stderr);
        const calls = traffic.filter(entry => entry.method === "tools/call");
        assert(isDeepStrictEqual(calls.map(entry => entry.params?.arguments), fixture.args), JSON.stringify(calls));
        const headers = calls.map(entry => Object.fromEntries(Array.from(entry.headers)
          .filter(([key]) => key.startsWith("mcp-param-")).map(([key, value]) => [key.slice(10), value])));
        assert(isDeepStrictEqual(headers, fixture.expected), JSON.stringify(headers));
        return "wire arguments and the exact mirrored headers matched";
      }, batchStatelessConfig));
    }

    await runScenario("[#24255] Stateless MCP omits absent, null and invalid primitive header values", env =>
      withBatchHttp(env, exchange => {
        const reply = (result: unknown) => Response.json(batchEnvelope(exchange.id, result));
        if (exchange.method === "server/discover") return reply(batchDiscover);
        if (exchange.method === "tools/list") return reply({ tools: [{
          ...batchTool,
          inputSchema: { type: "object", properties: scalarHeaderProperties },
        }] });
        if (exchange.method === "tools/call") return reply(textResult("accepted"));
      }, async traffic => {
        const args = { region: null, priority: 1.5, options: "flat" };
        const result = await runRawWireCall(env, `
          return {results: [
            await tools.mcp__wire__probe(${JSON.stringify(args)}),
            await tools.mcp__wire__probe(),
          ]};
        `);
        assert(isDeepStrictEqual(result.results, [textResult("accepted"), textResult("accepted")]), JSON.stringify(result));
        const calls = traffic.filter(entry => entry.method === "tools/call");
        assert(calls.length === 2 && isDeepStrictEqual(calls[0].params?.arguments, args)
          && Object.keys(calls[1].params?.arguments ?? {}).length === 0, JSON.stringify(calls));
        assert(calls.every(entry => !Array.from(entry.headers.keys()).some(key => key.startsWith("mcp-param-"))),
          JSON.stringify(calls.map(entry => Array.from(entry.headers))));
        return "both calls succeeded and neither carried a parameter header";
      }, { ...batchStatelessConfig, exposure: "codemode" }));

    await runScenario("[#24253] Stateless MCP excludes tools annotated at the schema root or in definitions", env =>
      withBatchHttp(env, exchange => {
        const reply = (result: unknown) => Response.json(batchEnvelope(exchange.id, result));
        if (exchange.method === "server/discover") return reply(batchDiscover);
        if (exchange.method === "tools/list") return reply({ tools: [
          batchTool,
          { name: "at_root", inputSchema: { type: "object", "x-mcp-header": "Root" } },
          { name: "in_defs", inputSchema: { type: "object", $defs: { id: headerProperty("string", "Id") } } },
        ] });
      }, async () => {
        const turn = await runJson(env, []);
        assert(turn.code === 0 && turn.reqs.length === 1, turn.stdout + turn.stderr);
        const names = [...toolDefMap(turn.reqs[0]).keys()].filter(name => name.startsWith("mcp__wire__"));
        assert(isDeepStrictEqual(names, ["mcp__wire__probe"]), JSON.stringify(names));
        return "only the valid control tool reached the model";
      }, batchStatelessConfig));

    await runScenario("[#24249] MCP renders empty structured results as JSON and prefers explicit text", env =>
      withBatchHttp(env, exchange => {
        if (exchange.method !== "tools/call") return;
        const structuredContent = exchange.params?.arguments?.value;
        const content = exchange.params?.arguments?.explicit ? textResult("n=1").content : [];
        return Response.json(batchEnvelope(exchange.id, { content, structuredContent }));
      }, async () => {
        const fixtures = [
          { args: { value: [1, 2] }, text: "[\n  1,\n  2\n]" },
          { args: { value: null }, text: "null" },
          { args: { value: { n: 1 } }, text: '{\n  "n": 1\n}' },
          { args: { value: { n: 1 }, explicit: true }, text: "n=1" },
        ];
        mock.setTurns([
          ...fixtures.map(({ args }, index) => ({
            toolCalls: [{ id: `structured-${index}`, name: "mcp__wire__probe", args }],
          })),
          { text: "done" },
        ]);
        const turn = await runJson(env, []);
        assert(turn.code === 0 && turn.reqs.length === fixtures.length + 1, turn.stdout + turn.stderr);
        for (const [index, { text }] of fixtures.entries()) {
          const id = `structured-${index}`;
          const end = turn.ends.get(id);
          assert(end && !end.isError && isDeepStrictEqual(end.content, textResult(text).content), JSON.stringify(end));
          const message = findToolResultMessage(turn.reqs[index + 1].messages, id);
          assert(toolResultText(message) === text, JSON.stringify(message));
        }
        return "array, null, object and explicit text reached the model exactly";
      }));

    const replyBatchError = (exchange: HttpExchange, code: number, message: string, data?: unknown) =>
      Response.json({ jsonrpc: "2.0", id: exchange.id, error: { code, message, data } });

    await runScenario("[#24219] MCP reports the original initialize error when discovery fails or hangs", async env => {
      for (const silent of [false, true]) {
        await withBatchHttp(env, exchange => {
          if (exchange.method === "initialize") return replyBatchError(exchange, -32600, "bad initialize");
          if (exchange.method === "server/discover") {
            return silent ? batchStream([], batchSseHeaders, true)
              : replyBatchError(exchange, -32601, "discovery unavailable");
          }
        }, async traffic => {
          const result = await runMito(bin, ["mcp", "list"], env, 4000);
          assert(result.code === 1 && result.stdout.includes("bad initialize") && result.ms < 3000,
            result.stdout + result.stderr);
          assert(isDeepStrictEqual(traffic.map(entry => entry.method), ["initialize", "server/discover"]),
            JSON.stringify(traffic));
          return "";
        }, { timeoutMs: 300 });
      }
      return "immediate and silent discovery failures preserved the first rejection";
    });

    await runScenario("[#24221] MCP reports the discovery error after a confirmed stateless rejection", env =>
      withBatchHttp(env, exchange => {
        if (exchange.method === "initialize") return replyBatchError(exchange, -32022, "Unsupported protocol version",
          { supported: ["2026-07-28"] });
        if (exchange.method === "server/discover") return replyBatchError(exchange, -32021,
          "Missing required client capability: elicitation");
      }, async traffic => {
        const result = await runMito(bin, ["mcp", "list"], env);
        assert(result.code === 1 && result.stdout.includes("Missing required client capability: elicitation"),
          result.stdout + result.stderr);
        assert(isDeepStrictEqual(traffic.map(entry => entry.method), ["initialize", "server/discover"]),
          JSON.stringify(traffic));
        return "the final error explained the required capability";
      }));

    await runScenario("[#24224] MCP does not probe stateless discovery after an unanswered initialize", env =>
      withBatchHttp(env, exchange => {
        if (exchange.method === "initialize") return batchStream([], batchSseHeaders, true);
      }, async traffic => {
        const result = await runMito(bin, ["mcp", "list"], env, 4000);
        assert(result.code === 1 && /timed out/i.test(result.stdout)
          && result.ms >= 150 && result.ms < 3000, result.stdout + result.stderr);
        assert(isDeepStrictEqual(traffic.map(entry => entry.method), ["initialize"]), JSON.stringify(traffic));
        return "initialize reached its deadline without a second request";
      }, { timeoutMs: 200 }));

    await runScenario("[#18863] Code Mode reads wall time and fresh random values across runs", async env => {
      const before = Date.now();
      const source = "return {now: Date.now(), random: Math.random()}";
      const [first, second] = await runBatchScripts(env, [source, source]);
      const after = Date.now();
      for (const result of [first, second]) assert(!result.isError, result.text);
      const samples = [first, second].map(result => JSON.parse(scriptBody(result)));
      assert(samples.every(({ now, random }) => Number.isInteger(now) && now >= before && now <= after
        && random >= 0 && random < 1) && samples[0].random !== samples[1].random, JSON.stringify(samples));
      return "both samples were inside the wall-clock interval and their random values differed";
    });

    await runScenario("[#18897] Code Mode ranks a tool name above mentions in other descriptions", env => {
      const tools = [
        { ...batchTool, name: "status", description: "Deploy status: last deploy, deploy log, deploy errors." },
        { ...batchTool, name: "deploy_release", description: "Start a release of the current branch to an environment." },
      ];
      return withWireTools(env, tools, async () => {
        const result = await runRawWireCall(env, `
          const hits = await searchTools("deploy", {limit: 1});
          return { names: hits.map(hit => hit.name) };
        `);
        assert(isDeepStrictEqual(result.names, ["mcp__wire__deploy_release"]), JSON.stringify(result));
        return "the sole hit was deploy_release";
      }, undefined, "codemode");
    });

    await runScenario("[#18894] Code Mode search returns no hits for unknown and stop-word queries", env =>
      withWireTools(env, [
        { ...batchTool, name: "list_issues", description: "List issues in a repository. State open or closed." },
        { ...batchTool, name: "create_pull_request", description: "Open a pull request." },
        { ...batchTool, name: "search_issues", description: "Search issues by text." },
        { ...batchTool, name: "search", description: "Search the documentation." },
      ], async () => {
        const result = await runRawWireCall(env, `
          const queries = ["kubernetes", "the", "未知"];
          const hits = [];
          for (const query of queries) hits.push(await searchTools(query, {namespace: "wire", limit: 8}));
          const control = await searchTools("closed", {namespace: "wire", limit: 8});
          return {hits, control: control.map(hit => hit.name)};
        `);
        assert(isDeepStrictEqual(result, { hits: [[], [], []], control: ["mcp__wire__list_issues"] }), JSON.stringify(result));
        return "the positive control matched and all three unmatched queries returned empty arrays";
      }, undefined, "codemode"));

    // Batch 8: exercise sandbox state through consecutive calls on the live model connection.
    for (const fixture of [
      {
        name: "[#18911] Code Mode exit keeps output and commits only writes before exit",
        sources: [
          "console.log('before'); store('k', 1); try { exit(); } catch {} console.log('after'); store('k', 2); return 'unreachable';",
          "return load('k')",
        ],
        expected: [null, 1],
        console: "before",
      },
      {
        name: "[#18932] Code Mode reads its snapshot and commits updates and deletions",
        sources: [
          "store('counter', 41); store('old', 'x'); return 'setup'",
          `const seen = load("counter");
           store("counter", seen + 1); store("list", [1, {a: null}]); store("old", undefined);
           return [seen, load("counter"), load("missing"), load("old")];`,
          "return [load('counter'), load('list'), load('old')]",
        ],
        expected: ["setup", [41, 42, null, null], [42, [1, { a: null }], null]],
      },
      {
        name: "[#18933] Code Mode store and load detach values from script objects",
        sources: [
          "store('obj', {a: 1}); return 'setup'",
          `const value = load("obj"); value.a = 2;
           const kept = {b: 1}; store("kept", kept); kept.b = 2;
           return [load("obj").a, load("kept").b];`,
          "return [load('obj').a, load('kept').b]",
        ],
        expected: ["setup", [1, 1], [1, 1]],
      },
    ]) {
      await runScenario(fixture.name, async env => {
        mock.setTurns([...fixture.sources.map((code, i) => ({
          toolCalls: [{ id: `store-${i}`, name: "code_mode", args: { code } }],
        })), { text: "done" }]);
        const run = await runJson(env, ["--codemode"]);
        assert(run.code === 0 && run.ends.size === fixture.sources.length, run.stdout + run.stderr);
        const envelopes = fixture.sources.map((_, i) => parseCodeModeEnvelope(run.ends.get(`store-${i}`)));
        assert(envelopes.every(result => result.status === "ok")
          && isDeepStrictEqual(envelopes.map(result => result.result), fixture.expected)
          && (fixture.console === undefined || envelopes[0].console?.trim() === fixture.console), JSON.stringify(envelopes));
        return "the native engine returned the expected outputs across consecutive tool calls";
      });
    }

    await runScenario("[#18949] Code Mode reports deep recursion as a catchable RangeError", async env => {
      const [end] = await runBatchScripts(env, [`
        let depth = 0;
        function dive() { depth++; dive(); }
        try { dive(); } catch (error) { return [error.name, depth > 1000]; }
      `]);
      assert(!end.isError && scriptBody(end) === '["RangeError",true]', end.text);
      return "the script caught a RangeError after more than 1,000 frames";
    });

    const runCatalogQuery = (env: IsolatedEnv, code: string, tools: Parameters<typeof withWireTools>[1],
      verify: (value: Record<string, unknown>) => void) =>
      withWireTools(env, tools, async () => {
        const result = await runRawWireCall(env, code);
        verify(result);
        return "the live Code Mode catalog returned the expected declaration or matches";
      }, undefined, "codemode");

    // Use MCP input properties to exercise the same renderer behind api() and describeTool().
    const declarationTools = (inputSchema: Record<string, unknown>) => [{ ...batchTool, inputSchema }];
    const schemaProperties = (properties: Record<string, unknown>, required: string[] = []) =>
      ({ type: "object", properties, required, additionalProperties: false });
    for (const fixture of [
      {
        name: "[#18826] Code Mode renders primitive, literal, union and intersection property types",
        schema: schemaProperties({
          integer: { type: "integer" }, optional: { type: ["string", "null"] },
          literal: { const: "a" }, choice: { enum: ["a", 1, null] },
          union: { anyOf: [{ type: "string" }, { type: "number" }] },
          intersection: { allOf: [{ anyOf: [{ type: "string" }, { type: "number" }] }, { const: 1 }] },
          open: { anyOf: [{ type: "string" }, {}] }, impossible: false,
        }),
        parts: ["integer?: number;", "optional?: string | null;", 'literal?: "a";',
          'choice?: "a" | 1 | null;', "union?: string | number;", "intersection?: (string | number) & 1;",
          "open?: unknown;", "impossible?: never;"],
      },
      {
        name: "[#18827] Code Mode sorts object properties and quotes non-identifiers",
        schema: schemaProperties({ "max-lines": { type: "number" }, city: { type: "string" } }, ["city"]),
        parts: ['{ city: string; "max-lines"?: number; }'],
      },
      {
        name: "[#18828] Code Mode declarations put nested property descriptions on comment lines",
        schema: schemaProperties({ outer: { type: "object", description: "Outer",
          properties: { inner: { type: "string", description: "Inner" } } } }),
        parts: ["// Outer\n", "outer?: {\n", "// Inner\n", "inner?: string;"],
      },
      {
        name: "[#18829] Code Mode declares numeric, string and array constraints in comments",
        schema: schemaProperties({
          timeoutMs: { type: "integer", minimum: 0, maximum: 30000, default: 0, description: "Wait in milliseconds." },
          id: { type: "string", pattern: "^[a-z]+$", maxLength: 8 },
          tags: { type: "array", items: { type: "string" }, maxItems: 5, uniqueItems: true, deprecated: true },
        }, ["id"]),
        parts: ["// @maxLength 8 @pattern ^[a-z]+$", "// @maxItems 5 @uniqueItems @deprecated",
          "// Wait in milliseconds.", "// @integer @minimum 0 @maximum 30000 @default 0"],
      },
      {
        name: "[#18830] Code Mode reads constraints from the non-null branch of optional fields",
        schema: schemaProperties({
          limit: { anyOf: [{ type: "integer", minimum: 1, maximum: 100 }, { type: "null" }], default: null },
          n: { anyOf: [{ type: "integer", minimum: 10, maximum: 50, format: "int32" }, { type: "null" }],
            minimum: 0, maximum: 20, format: "port" },
        }),
        parts: ["// @integer @minimum 1 @maximum 100", "limit?: number | null;",
          "// @integer @minimum 10 @maximum 20 @format port @format int32", "n?: number | null;"],
      },
      {
        name: "[#18831] Code Mode renders draft-04 boolean exclusive bounds",
        schema: schemaProperties({
          n: { type: "integer", minimum: 0, exclusiveMinimum: true, maximum: 10, exclusiveMaximum: false },
          m: { anyOf: [{ type: "number", maximum: 5, exclusiveMaximum: true }, { type: "null" }], maximum: 8 },
        }),
        parts: ["// @maximum 8 @exclusiveMaximum 5", "// @integer @exclusiveMinimum 0 @maximum 10"],
      },
      {
        name: "[#18832] Code Mode escapes line terminators and omits oversized constraint tags",
        schema: schemaProperties({
          config: { type: "object", default: { text: "x".repeat(100) } },
          sep: { type: "string", pattern: "^[\r\n\u2028\u2029]$", default: "\u2028", description: "a\u2028b" },
        }),
        parts: ["config?: { [key: string]: unknown; };", "// a\n", "// b\n",
          '@pattern ^[\\u000d\\u000a\\u2028\\u2029]$ @default "\\u2028"'],
        absent: ["x".repeat(100), "\u2028", "\u2029"],
      },
      {
        name: "[#18834] Code Mode expands local schema references and stops at recursion",
        schema: {
          ...schemaProperties({ item: { $ref: "#/$defs/Item" }, legacy: { $ref: "#/definitions/Legacy" },
            remote: { $ref: "https://example.invalid/schema.json" } }, ["item"]),
          $defs: { Item: schemaProperties({ id: { type: "string" }, parent: { $ref: "#/$defs/Item" } }, ["id"]) },
          definitions: { Legacy: { enum: ["a", "b"] } },
        },
        parts: ['{ item: { id: string; parent?: unknown; }; legacy?: "a" | "b"; remote?: unknown; }'],
      },
      {
        name: "[#18835] Code Mode distinguishes arrays, tuples and untyped arrays",
        schema: schemaProperties({
          list: { type: "array", items: { type: "string" } },
          tuple: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] },
          untyped: { type: "array" },
        }),
        parts: ["list?: Array<string>;", "tuple?: [string, number];", "untyped?: unknown[];"],
      },
      {
        name: "[#18837] Code Mode resolves escaped and percent-encoded schema pointer segments",
        schema: {
          ...schemaProperties({ slash: { $ref: "#/$defs/a~1b" }, tilde: { $ref: "#/$defs/c~0d" },
            space: { $ref: "#/$defs/e%20f" }, empty: { $ref: "#/$defs/" } }),
          $defs: { "a/b": { type: "string" }, "c~d": { type: "boolean" }, "e f": { type: "number" }, "": { type: "null" } },
        },
        parts: ["slash?: string;", "tilde?: boolean;", "space?: number;", "empty?: null;"],
      },
      {
        name: "[#18838] Code Mode treats remote, missing and malformed references as unknown",
        schema: schemaProperties({
          remote: { $ref: "other.json#/$defs/item" }, missing: { $ref: "#/$defs/missing" },
          malformed: { $ref: "#/$defs/%E0%A4%A" },
        }),
        parts: ["{ malformed?: unknown; missing?: unknown; remote?: unknown; }"],
      },
    ]) {
      await runScenario(fixture.name, env => runCatalogQuery(env,
        'return { declaration: await describeTool("mcp__wire__probe") }',
        declarationTools(fixture.schema),
        ({ declaration }) => {
          assert(typeof declaration === "string" && fixture.parts.every(part => declaration.includes(part))
            && (fixture.absent ?? []).every(part => !declaration.includes(part)), String(declaration));
        }));
    }

    for (const fixture of [
      {
        name: "[#18900] Code Mode search indexes names and descriptions behind local references",
        schema: { ...schemaProperties({ options: { $ref: "#/$defs/options" } }),
          $defs: { options: schemaProperties({ mode: { type: "string", description: "reconciliation" } }) } },
        hits: ["mode", "reconciliation"], misses: ["unrelated"],
      },
      {
        name: "[#18901] Code Mode search follows escaped pointer segments",
        schema: { ...schemaProperties({ range: { $ref: "#/$defs/date~1range" } }),
          $defs: { "date/range": { description: "fiscal period" } } },
        hits: ["fiscal", "period"], misses: ["date"],
      },
      {
        name: "[#18902] Code Mode search traverses recursive and shared schema definitions",
        schema: {
          ...schemaProperties({ root: { $ref: "#/$defs/node" }, other: { $ref: "#/$defs/node" }, self: { $ref: "#" } }),
          $defs: { node: { description: "tree node",
            properties: { children: { type: "array", items: { $ref: "#/$defs/node" } } } } },
        },
        hits: ["children", "tree", "other"], misses: ["unrelated"],
      },
      {
        name: "[#18903] Code Mode search ignores unreferenced, remote and invalid schema definitions",
        schema: {
          ...schemaProperties({ remote: { $ref: "https://example.invalid/schema.json#/$defs/x" },
            missing: { $ref: "#/$defs/missing" }, malformed: { $ref: "#/$defs/%E0%A4%A" } }),
          $defs: { unused: { description: "reconciliation" } },
        },
        hits: ["remote", "missing", "malformed"], misses: ["reconciliation", "unused", "example"],
      },
    ]) {
      await runScenario(fixture.name, env => runCatalogQuery(env, `
        const names = async term => (await searchTools(term, {namespace: "wire"})).map(hit => hit.name);
        return { hits: await Promise.all(${JSON.stringify(fixture.hits)}.map(names)),
          misses: await Promise.all(${JSON.stringify(fixture.misses)}.map(names)) };
      `, declarationTools(fixture.schema), result => {
        assert(isDeepStrictEqual(result, {
          hits: fixture.hits.map(() => ["mcp__wire__probe"]),
          misses: fixture.misses.map(() => []),
        }), JSON.stringify(result));
      }));
    }

    for (const fixture of [
      {
        name: "[#18904] Code Mode initializes the sandbox prelude and discovery globals",
        code: "return [typeof tools, typeof api, typeof text, typeof image, typeof store, typeof load, typeof exit]",
        expected: '["object","function","function","function","function","function","function"]',
      },
      {
        name: "[#18950] Code Mode has no host process, module, networking or timer globals",
        code: `return [typeof process, typeof require, typeof module, typeof setTimeout, typeof fetch,
          typeof WebAssembly, typeof std, typeof os, typeof globalThis.constructor]`,
        expected: '["undefined","undefined","undefined","undefined","undefined","undefined","undefined","undefined","function"]',
      },
      {
        name: "[#18954] Code Mode freezes intrinsics reached through instances",
        code: `return [
          Object.getPrototypeOf(function* () {}).prototype,
          Object.getPrototypeOf(async function () {}), Object.getPrototypeOf(Int8Array).prototype,
          Object.getPrototypeOf([][Symbol.iterator]()), Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())),
          Object.getPrototypeOf(new Map()[Symbol.iterator]()), Object.getPrototypeOf(/a/[Symbol.matchAll](""))
        ].every(Object.isFrozen)`,
        expected: "true",
      },
      {
        name: "[#18955] Code Mode permits instance overrides of frozen prototype properties",
        code: `const object = {}; object.toString = () => "custom";
          function Legacy() {}
          Legacy.prototype = Object.create(Error.prototype); Legacy.prototype.constructor = Legacy;
          const bare = new Error(); bare.message = "set later";
          class MyError extends Error { constructor(message) { super(message); this.name = "MyError"; } }
          let patched = "silent";
          try { Error.prototype.name = "Patched"; } catch (error) { patched = error.constructor.name; }
          return [String(object), new Legacy().constructor === Legacy, bare.message,
            new MyError("x").name, Error.prototype.name, patched]`,
        expected: '["custom",true,"set later","MyError","Error","TypeError"]',
      },
      {
        name: "[#18909] Code Mode reports invalid text and image inputs as script errors",
        code: `const failures = [];
          for (const call of [() => { const circular = {}; circular.self = circular; text(circular); }, () => image(""), () => image(1),
              () => image("not-base64!"), () => image("aGVsbG8=")]) {
            try { call(); failures.push("accepted"); } catch (error) { failures.push(error.name); }
          }
          return failures`,
        expected: '["TypeError","TypeError","TypeError","TypeError","TypeError"]',
      },
    ]) {
      await runScenario(fixture.name, async env => {
        const [end] = await runBatchScripts(env, [fixture.code]);
        assert(!end.isError && scriptBody(end) === fixture.expected, end.text);
        return "the sandbox returned the expected values";
      });
    }

    for (const fixture of [
      {
        name: "[#18915] Code Mode formats source stack frames and removes prelude frames",
        sources: ["console.log(new Error('inner'));\nthrow new RangeError('outer')"],
        patterns: [/Error: inner\n    at .*codemode\.js:1/, /RangeError: outer\n    at .*codemode\.js:2/],
      },
      {
        name: "[#18923] Code Mode rejects an unknown tool call",
        sources: ["return await tools.missing()"],
        patterns: [/TypeError:.*missing.*does not exist/],
      },
      {
        name: "[#18927] Code Mode diagnoses a script declaration hiding a global",
        sources: ['const text = text("a"); return text;', "const value = later; const later = 1; return value;"],
        patterns: [/text is not initialized: the script declares its own text, which hides the global text/,
          /later is not initialized/],
      },
    ]) {
      await runScenario(fixture.name, async env => {
        const ends = await runBatchScripts(env, fixture.sources);
        assert(ends.every(end => end.isError && !end.text.includes("codemode-prelude.js")), JSON.stringify(ends));
        const outputs = ends.map(scriptBody);
        assert(fixture.patterns.every((pattern, i) => pattern.test(outputs.length === 1 ? outputs[0] : outputs[i])),
          JSON.stringify(outputs));
        return "source diagnostics identified the actual failing JavaScript or option";
      });
    }

    await runScenario("[#18943] Code Mode detects a promise that cannot settle after a tool returns", env =>
      withWireTools(env, [batchTool], async () => {
        const [stalled, returned] = await runBatchScripts(env, [
          "await tools.mcp__wire__probe({}); await new Promise(() => {}); return 'never'",
          "tools.mcp__wire__probe({}); return 'early'",
        ]);
        assert(stalled.isError && /can never settle/.test(stalled.text), stalled.text);
        assert(!returned.isError && scriptBody(returned) === "early", returned.text);
        return "the stalled script failed and the early return succeeded";
      }, () => textResult("ok"), "codemode"));

    await runScenario("[#18907] Code Mode orders text and images and sniffs image format", async env => {
      const [end] = await runBatchScripts(env, [`
        text("before"); image("data:image/jpeg;base64,${TINY_PNG_BASE64}"); text("after"); console.log("logged");
      `]);
      const images = end.content.filter(block => block.type === "image");
      assert(!end.isError && images.length === 1 && images[0].mimeType === "image/png"
        && images[0].data === TINY_PNG_BASE64, JSON.stringify(end.content));
      const imageAt = end.content.indexOf(images[0]);
      const findTextLine = (line: string) => end.content.findIndex(block =>
        typeof block.text === "string" && block.text.split("\n").includes(line));
      const before = findTextLine("before");
      assert(before >= 0 && before < imageAt && findTextLine("after") > imageAt
        && end.text.includes("<console_output>\nlogged\n</console_output>"), JSON.stringify(end.content));
      return "the PNG was emitted between the surrounding text blocks";
    });

    await runScenario("[#18920] Code Mode publishes normalized MCP names in its immutable tool catalog", env => {
      const tools = [{ ...batchTool, name: "get-item", description: "Get the item." }, batchTool];
      const calls: string[] = [];
      return withWireTools(env, tools, async () => {
        const result = await runRawWireCall(env, `
          try { ALL_TOOLS.push({name: "invented"}); } catch {}
          const first = await tools.mcp__wire__get_item({});
          const second = await tools["mcp__wire__get-item"]({});
          return { listed: ALL_TOOLS.filter(tool => tool.name.includes("wire") || tool.name === "invented"),
            values: [first.content[0].text, second.content[0].text] };
        `);
        assert(isDeepStrictEqual((result.listed as { name: string; description: string }[]).map(tool => ({
          ...tool, description: tool.description.split("\n\ncodemode tool declaration:")[0],
        })), [
          { name: "mcp__wire__get_item", description: "Get the item." },
          { name: "mcp__wire__probe", description: "" },
        ]) && isDeepStrictEqual(result.values, ["get-item", "get-item"])
          && isDeepStrictEqual(calls, ["get-item", "get-item"]), JSON.stringify({ result, calls }));
        return "both spellings called the same advertised MCP tool";
      }, name => { calls.push(name); return textResult(name); }, "codemode");
    });

    await runScenario("[#18925] Code Mode resolves unambiguous case and punctuation variants", env =>
      withWireTools(env, [{ ...batchTool, name: "members_list" }], async () => {
        const result = await runRawWireCall(env, `
          return { same: tools.mcp__wire__MembersList === tools.mcp__wire__members_list,
            flat: (await tools.mcp__wire__MembersList({})).content[0].text,
            nested: (await tools.mcp__wire.MembersList({})).content[0].text };
        `);
        assert(isDeepStrictEqual(result, { same: true, flat: "members_list", nested: "members_list" }),
          JSON.stringify(result));
        return "flat and namespaced variants both resolved to the advertised member";
      }, name => textResult(name), "codemode"));

    await runScenario("[#18926] Code Mode suggests a close match on an unresolved tool member", env =>
      withWireTools(env, [{ ...batchTool, name: "web_search" }], async () => {
        const [end] = await runBatchScripts(env, ["return tools.wire.Search"]);
        assert(end.isError && end.text.includes("Did you mean tools.mcp__wire__web_search?")
          && end.text.includes('await api("wire")'), end.text);
        return "the error named the available search tool and tool catalog";
      }, undefined, "codemode"));

    await runScenario("[#18957] Code Mode keeps tools and console frozen", env =>
      withWireTools(env, [batchTool], async () => {
        const result = await runRawWireCall(env, `
          try { tools.mcp__wire__probe = () => "replaced"; } catch {}
          try { tools.extra = () => "added"; } catch {}
          try { globalThis.tools = null; } catch {}
          const tool = await tools.mcp__wire__probe({});
          return { extra: "extra" in tools, frozen: Object.isFrozen(console), value: tool.content[0].text };
        `);
        assert(isDeepStrictEqual(result, { extra: false, frozen: true, value: "still" }), JSON.stringify(result));
        return "the script could neither replace the advertised tool nor add another";
      }, () => textResult("still"), "codemode"));

    await runScenario("[#21365] Code Mode caps memory for runaway script allocations", async env => {
      const [end] = await runBatchScripts(env, [
        '// @options: {"timeout_ms":3000}\nconst held = []; for (;;) held.push(new Array(1 << 20).fill(7))',
      ]);
      assert(end.isError && /out of memory|memory limit/i.test(end.text) && !/timed out/i.test(end.text), end.text);
      return "memory exhaustion reached the model as a script failure";
    });

    await runScenario("[#20019] exact tool exposure precedes the first matching wildcard", async env => {
      const pidFile = join(env.cwd, "exposure.pid");
      const server = createStdioMcpServerScript(env.root);
      writeMcpConfig(env, { mcpServers: { demo: {
        command: process.execPath, args: [server, pidFile], exposure: "hidden",
        toolExposure: { "*echo": "codemode", "args*": "hidden", echo: "direct" },
      } } });
      try {
        mock.setTurns([{ toolCalls: [{ id: "lookup", name: "codemode", args: { code: `
          const names = Object.keys(tools).filter(name => name.startsWith("mcp__demo__")).sort();
          const answer = await tools.mcp__demo__args_echo({ text: "first wildcard" });
          return { names, args: JSON.parse(answer.content[0].text) };
        ` } }] }, { text: "done" }]);
        const turn = await runJson(env, ["--codemode"]);
        const end = turn.ends.get("lookup");
        assert(turn.code === 0 && turn.reqs.length === 2 && end && !end.isError, turn.stdout + turn.stderr);
        const defs = toolDefMap(turn.reqs[0]);
        assert(defs.has("mcp__demo__echo") && !defs.has("mcp__demo__args_echo"), JSON.stringify([...defs.keys()]));
        const result = codemodeResultObject(end);
        assert(isDeepStrictEqual(result.names, ["mcp__demo__args_echo", "mcp__demo__echo", "mcp__demo__env_echo"])
          && isDeepStrictEqual(result.args, { text: "first wildcard" }), JSON.stringify(result));
        return "the exact rule exposed echo directly and the first wildcard kept args_echo callable in scripts";
      } finally {
        if (existsSync(pidFile)) await reapFixturePid(Number(readFileSync(pidFile, "utf8")));
      }
    });

    await runScenario("[#21448] servers with direct-only tools stay out of the MCP server prompt section", env =>
      withWireTools(env, [batchTool], async () => {
        const turn = await runJson(env, []);
        assert(turn.code === 0 && turn.reqs.length === 1 && toolDefMap(turn.reqs[0]).has("mcp__wire__probe"), turn.stderr);
        const system = turn.reqs[0].messages.find(message => message.role === "system")?.content;
        assert(typeof system === "string" && !/<mcp_servers>|mcp__wire \((codemode|tool_search)\)/.test(system),
          String(system));
        return "the tool was declared directly and the system prompt had no MCP server section";
      }));

    const readSessionToolDetails = (events: Record<string, unknown>[], id: string) =>
      (events.find(event => event.type === "tool_execution_end" && event.toolCallId === id)?.result as
        { details?: { calls?: { name: string }[] } } | undefined)?.details;

    await runScenario("[#18865] Code Mode indexes large namespaces and expands an individual tool on request", env => {
      const tools = Array.from({ length: 300 }, (_, index) => ({
        ...batchTool, name: `tool_${index}`,
        description: `Tool number ${index} does a thing with a long description of what exactly it does.`,
        inputSchema: schemaProperties({ id: { type: "string" } }),
      }));
      return runCatalogQuery(env, `
        return { index: await api("wire"), detail: await api("tool_7"), invalid: await api({tool: "tool_7"}) };
      `, tools, ({ index, detail, invalid }) => {
        assert(typeof index === "string" && index.includes("300 tools")
          && index.includes("mcp__wire__tool_0, mcp__wire__tool_1,") && index.includes("tool_299") && !index.includes("id?: string"),
          String(index));
        assert(typeof detail === "string" && detail.includes("tools.mcp__wire__tool_7(")
          && detail.includes("id?: string"), String(detail));
        assert(invalid === "// api() takes tool and namespace names, { query, namespace?, limit? } and { namespace }",
          String(invalid));
      });
    });

    await runScenario("[#18866] Code Mode api shows the full tool description and field notes under either name", env =>
      runCatalogQuery(env, 'return { qualified: await api("wire.list_invoices"), short: await api("list_invoices") }',
        [{ ...batchTool, name: "list_invoices", description: "List invoices of an account.\nPass next_cursor for the next page.",
          inputSchema: schemaProperties({ amount: { type: "number", description: "Cents" } }) }],
        ({ qualified, short }) => {
          assert(typeof short === "string" && qualified === short
            && short.includes("// List invoices of an account.\n// Pass next_cursor for the next page.")
            && short.includes("amount?: number /* Cents */"), String(short));
        }));

    await runScenario("[#18867] Code Mode keeps full titled-schema notes when explicitly requested alongside a search", env => {
      const note = `The item's name, ${"long ".repeat(40)}end.`;
      return runCatalogQuery(env, `
        return { full: await api({query: "create item"}, "create_item") };
      `, [{ ...batchTool, name: "create_item", description: "Create an item.",
        inputSchema: schemaProperties({ item: {
          title: "Item", type: "object", properties: { name: { type: "string", description: note } },
        } }) }], ({ full }) => {
        assert(typeof full === "string" && full.includes(note.slice(0, -1))
          && full.includes("tools.mcp__wire__create_item("), String(full));
      });
    });

    await runScenario("[#18869] Code Mode formats search hits as signatures followed by a compact index", env => {
      const tools = ["search", "lookup", "find", "inspect", "scan", "retrieve"].map(name => ({
        ...batchTool, name, description: "Find repository issues, releases and invoices.",
        inputSchema: schemaProperties({ query: { type: "string" } }, ["query"]),
      }));
      return runCatalogQuery(env, `
        return { search: await api({query: "repository issues release invoices"}),
          fallback: await api("latest release"), unknown: await api({query: "x", namespace: "nope"}) };
      `, tools, ({ search, fallback, unknown }) => {
        assert(typeof search === "string" && search.includes('// best matches for "repository issues release invoices"')
          && search.includes('// full signatures: api("<name>")') && /\nmcp__wire__\w+\(query\) — /.test(search)
          && /\ntools\.mcp__wire__\w+\(args:/.test(search), String(search));
        assert(typeof fallback === "string" && fallback.includes('// no namespace or tool named "latest release"; searching instead')
          && unknown === '// no namespace named "nope"', JSON.stringify({ fallback, unknown }));
      });
    });

    await runScenario("[#18870] Code Mode search preserves a short multiline tool description", env =>
      runCatalogQuery(env, 'return { hit: await api({query: "invoices account", limit: 1}) }',
        [{ ...batchTool, name: "list_invoices", description: "List invoices of an account.\nPages hold 10; pass next_cursor for the next page." }],
        ({ hit }) => {
          assert(typeof hit === "string" && hit.includes("// List invoices of an account.\n// Pages hold 10; pass next_cursor for the next page.")
            && hit.includes("tools.mcp__wire__list_invoices("), String(hit));
        }));

    await runScenario("[#18843] Code Mode includes a normalized per-tool declaration with its description", env =>
      runCatalogQuery(env, 'return { sample: await describeTool("mcp__wire__build-info") }',
        [{ ...batchTool, name: "build-info", description: "Build info.", inputSchema: schemaProperties({}) }],
        ({ sample }) => {
          assert(sample === "Build info.\n\ncodemode tool declaration:\n```ts\ndeclare const tools: { mcp__wire__build_info(args: {}): Promise<unknown>; };\n```",
            String(sample));
        }));

    await runScenario("[#18846] Code Mode tool descriptions cannot close their declaration comments", env =>
      runCatalogQuery(env, 'return { section: await api("wire") }',
        [{ ...batchTool, description: "First */ last.", inputSchema: schemaProperties({
          text: { type: "string", description: "Input */ note." },
        }) }], ({ section }) => {
          assert(typeof section === "string" && section.includes(String.raw`Input *\/ note`)
            && section.includes(String.raw`First *\/ last.`)
            && !section.includes("Input */ note"), String(section));
        }));

    await runScenario("[#18898] Code Mode ranks complete tool names above description matches", env => {
      const tools = [
        { ...batchTool, name: "app", description: "Launch an application." },
        { ...batchTool, name: "see", description: "Capture the app window and describe the app." },
        { ...batchTool, name: "menu", description: "Click a menu item of an app." },
      ];
      return runCatalogQuery(env, `
        const hits = [];
        for (const q of ["wire app", "open the wire app tool", "describe window"]) {
          hits.push((await searchTools(q, {limit: 1}))[0]?.name);
        }
        return { hits };
      `, tools, ({ hits }) => {
        assert(isDeepStrictEqual(hits, ["mcp__wire__app", "mcp__wire__app", "mcp__wire__see"]), JSON.stringify(hits));
      });
    });

    await runScenario("[#18899] Code Mode ranks coverage of more query terms above single exact name matches", env => {
      const tools = [
        { ...batchTool, name: "app", description: "Launch, quit, focus, or switch applications by name." },
        { ...batchTool, name: "see", description: "Capture the app window and describe its contents." },
        { ...batchTool, name: "window", description: "Move, resize, or close an app window." },
        { ...batchTool, name: "image", description: "Take a screenshot of the screen, an app, or a window." },
      ];
      return runCatalogQuery(env, `
        const hits = [];
        for (const q of ["screenshot window", "describe app", "window"]) {
          hits.push((await searchTools(q, {limit: 1}))[0]?.name);
        }
        return { hits };
      `, tools, ({ hits }) => {
        assert(isDeepStrictEqual(hits, ["mcp__wire__image", "mcp__wire__see", "mcp__wire__window"]), JSON.stringify(hits));
      });
    });

    await runScenario("[#18937] Code Mode exposes top-level discovery globals without recording tool calls for them", env =>
      withWireTools(env, [batchTool], async () => {
        const id = "global";
        mock.setTurns([{ toolCalls: [{ id, name: "codemode", args: { code: `
          const signature = await api("probe");
          return { same: globalThis.api === api, signature: signature.includes("mcp__wire__probe("),
            reply: (await tools.mcp__wire__probe({})).content[0].text };
        ` } }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const end = turn.ends.get(id);
        assert(turn.code === 0 && end && !end.isError
          && isDeepStrictEqual(codemodeResultObject(end), { same: true, signature: true, reply: "wire" })
          && isDeepStrictEqual(readSessionToolDetails(turn.events, id)?.calls?.map(call => call.name), ["mcp__wire__probe"]),
          turn.stdout + turn.stderr);
        return "the discovery global was visible but only the nested MCP call was recorded";
      }, () => textResult("wire"), "codemode"));

    await runScenario("[#18939] Code Mode names close matches within the models namespace", async env => {
      const [end] = await runBatchScripts(env, ["await models.generateImage();"]);
      assert(end.isError && end.text.includes("models.generateImage does not exist.")
        && end.text.includes("Did you mean models.generateImages?")
        && end.text.includes('Check for a member with "generateImage" in models.'), end.text);
      return "the error gave a suggestion in the right namespace";
    });

    await runScenario("[#18930] Code Mode resolves namespaced MCP members in alternate spellings", env => {
      const calls: string[] = [];
      return withWireTools(env, [{ ...batchTool, name: "list_members" }], async () => {
        const result = await runRawWireCall(env, `
          const all = [];
          for (const member of ["list_members", "ListMembers", "list-members", "LIST_MEMBERS"]) {
            all.push((await tools.mcp__wire[member]({})).content[0].text);
          }
          return { all };
        `);
        assert(isDeepStrictEqual(result.all, Array(4).fill("listed"))
          && isDeepStrictEqual(calls, Array(4).fill("list_members")), JSON.stringify({ result, calls }));
        return "all four spellings invoked the exact discovered server member";
      }, name => { calls.push(name); return textResult("listed"); }, "codemode");
    });

    const runBatchRpcPrompt = async (env: IsolatedEnv) => {
      const child = Bun.spawn([bin, ...modelFlags(mock.baseUrl, ["--codemode"]), "--mode", "rpc", "--no-session"], {
        cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      const reader = child.stdout.getReader();
      const stderr = new Response(child.stderr).text();
      const decoder = new TextDecoder();
      const events: Record<string, unknown>[] = [];
      const readTurn = async () => {
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          assert(!done, `RPC stdout closed before agent_end: ${JSON.stringify(events)}`);
          buffer += decoder.decode(value, { stream: true });
          const last = buffer.lastIndexOf("\n");
          if (last < 0) continue;
          events.push(...parseJsonLines(buffer.slice(0, last + 1)));
          buffer = buffer.slice(last + 1);
          if (events.some(event => event.type === "agent_end")) return;
        }
      };
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        child.stdin.write(JSON.stringify({ id: "prompt", type: "prompt", message: "Run" }) + "\n");
        child.stdin.flush();
        await Promise.race([readTurn(), new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("RPC prompt did not finish within 5 seconds")), 5000);
        })]);
        assert(events.some(event => event.type === "response" && event.id === "prompt" && event.success === true),
          JSON.stringify(events));
        child.stdin.end();
        const code = await Promise.race([child.exited, Bun.sleep(1000).then(() => null)]);
        assert(code === 0, `RPC did not exit cleanly: ${code}`);
        assert(await stderr === "", "unexpected RPC stderr");
        return collectToolEnds(events);
      } finally {
        clearTimeout(deadline);
        await stopFixtureProcess(child);
        await reader.cancel();
      }
    };

    await runScenario("[#18905] Code Mode returns JSON values and plain strings through RPC", async env => {
      mock.setTurns([
        { toolCalls: [{ id: "object", name: "codemode", args: { code: "return {a: 1, b: [true, 'café']}" } }] },
        { toolCalls: [{ id: "plain", name: "codemode", args: { code: "return 'plain'" } }] },
        { text: "done" },
      ]);
      const ends = await runBatchRpcPrompt(env);
      const object = ends.get("object");
      const plain = ends.get("plain");
      assert(ends.size === 2 && object && plain && !object.isError && !plain.isError
        && isDeepStrictEqual(JSON.parse(scriptBody(object)), { a: 1, b: [true, "café"] })
        && scriptBody(plain) === "plain", JSON.stringify([...ends]));
      return "RPC preserved the object structure and emitted the string as plain text";
    });

    await runScenario("[#18913] Code Mode syntax errors keep their source line through RPC", async env => {
      mock.setTurns([{ toolCalls: [{ id: "syntax", name: "codemode", args: { code: "const a = 1;\nconst b = ;\nreturn a" } }] },
        { text: "done" }]);
      const ends = await runBatchRpcPrompt(env);
      const error = ends.get("syntax");
      assert(error?.isError && /SyntaxError: .*\n +at .*codemode\.js:2\b/.test(scriptBody(error)), JSON.stringify(error));
      return "RPC returned a SyntaxError on the second source line";
    });

    await runScenario("[#18914] Code Mode runtime errors keep their message and source line through RPC", async env => {
      mock.setTurns([{ toolCalls: [{ id: "thrown", name: "codemode", args: {
        code: "const a = 1;\nthrow new TypeError('boom ' + a)",
      } }] }, { text: "done" }]);
      const ends = await runBatchRpcPrompt(env);
      const error = ends.get("thrown");
      assert(error?.isError && /TypeError: boom 1\n +at .*codemode\.js:2\b/.test(scriptBody(error)), JSON.stringify(error));
      return "RPC returned the original runtime error and the second source line";
    });

    await runScenario("[#18910] Code Mode accepts wrapped and large base64 images", async env => {
      const wrapped = TINY_PNG_BASE64.match(/.{1,12}/g)!.join("\r\n");
      const large = "iVBORw0KGgoA" + "QUJD".repeat(256 * 1024);
      const [end] = await runBatchScripts(env, [
        `image(${JSON.stringify("data:image/png;base64," + wrapped)}); image("data:image/png;base64,iVBORw0KGgoA" + "QUJD".repeat(256 * 1024));`,
      ]);
      assert(!end.isError, end.text);
      const images = end.content.filter(block => block.type === "image");
      assert(images.length === 2 && images.every(image => image.mimeType === "image/png")
        && images[0].data === TINY_PNG_BASE64 && images[1].data === large,
        JSON.stringify(images.map(image => ({ mime: image.mimeType, size: String(image.data).length }))));
      return "both image payloads survived byte for byte";
    });

    for (const fixture of [
      {
        name: "[#18889] Code Mode search splits camelCase and snake_case and folds plurals",
        label: "listIssues for the GitHub_repo searches queries HTTPServer",
        queries: ["issues", "query", "hub", "server", "the"],
        expected: [true, true, true, true, false],
      },
      {
        name: "[#18890] Code Mode search preserves words at mixed-language identifier boundaries",
        label: "搜索GitHub_repoIssues résumé cafés",
        queries: ["搜索", "hub", "issue", "résumé", "cafés", "missing"],
        expected: [true, true, true, true, true, false],
      },
      {
        name: "[#18891] Code Mode search treats decomposed and composed Unicode as equivalent",
        label: "Rechercher un café",
        queries: ["CAFÉ", "cafe\u0301", "teahouse"],
        expected: [true, true, false],
      },
      {
        name: "[#18892] Code Mode search ignores punctuation, whitespace and emoji",
        label: "Protocol tools",
        queries: [" \t，。!? 😀 ", "!? protocol 😀", "😀"],
        expected: [false, true, false],
      },
    ]) {
      await runScenario(fixture.name, env => runCatalogQuery(env, `
        const hits = [];
        for (const word of ${JSON.stringify(fixture.queries)}) {
          hits.push((await searchTools(word, {namespace: "wire"})).map(tool => tool.name));
        }
        return { hits };
      `, [{ ...batchTool, description: fixture.label }], ({ hits }) => {
        assert(isDeepStrictEqual(hits, fixture.expected.map(hit => hit ? ["mcp__wire__probe"] : [])), JSON.stringify(hits));
      }));
    }

    await runScenario("[#18893] Code Mode search applies relevance ranking and the requested hit limit", env => {
      const tools = [
        { ...batchTool, name: "list_issues", description: "List issues in a repository. State open or closed." },
        { ...batchTool, name: "create_pull_request", description: "Open a pull request." },
        { ...batchTool, name: "search_issues", description: "Search Linear issues by text." },
        { ...batchTool, name: "search", description: "Search the documentation." },
      ];
      return runCatalogQuery(env, `
        const names = async (query, limit) => (await searchTools(query, {namespace: "wire", limit})).map(hit => hit.name);
        return { issue: await names("issue", 8), pull: await names("pull requests", 1),
          search: await names("search", 1), closed: await names("closed", 8) };
      `, tools, result => {
        assert(isDeepStrictEqual(result, {
          issue: ["mcp__wire__search_issues", "mcp__wire__list_issues"],
          pull: ["mcp__wire__create_pull_request"],
          search: ["mcp__wire__search"],
          closed: ["mcp__wire__list_issues"],
        }), JSON.stringify(result));
      });
    });

    await runScenario("[#18896] Code Mode ranks exact tool names ahead of partial matches", env =>
      runCatalogQuery(env, `
        const hits = [];
        for (const q of ["thread_read", "wire__thread_read", "mcp__wire__thread_read", "Thread_Read", "queue"]) {
          hits.push((await searchTools(q, {limit: 1}))[0]?.name);
        }
        return { hits };
      `, [
        { ...batchTool, name: "queue_read", description: "Read a queued message of this thread." },
        { ...batchTool, name: "thread_read", description: "Read a paginated timeline from any thread." },
      ], ({ hits }) => {
        assert(isDeepStrictEqual(hits, [...Array(4).fill("mcp__wire__thread_read"), "mcp__wire__queue_read"]),
          JSON.stringify(hits));
      }));
    // Batch 9: MCP commands, wire transports, and Code Mode calls through the live binary.
    const mcpList = (env: IsolatedEnv, ...flags: string[]) =>
      runMito(bin, ["mcp", "list", ...flags], env, 7000);
    const loopbackFixture = (fetch: (req: Request) => Response | Promise<Response>) =>
      Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
    const wireReply = (entry: HttpExchange, result: unknown, headers?: Record<string, string>) =>
      Response.json(batchEnvelope(entry.id, result), { headers });
    const wireError = (entry: HttpExchange, code: number, message: string) =>
      Response.json({ jsonrpc: "2.0", id: entry.id, error: { code, message } });
    const mcpEntries = (output: string) => JSON.parse(output).servers as {
      name: string; state: string; tools: string[];
    }[];

    await runScenario("[#19418] MCP configuration edits preserve the schema declaration", async env => {
      const schema = "https://example.invalid/mcp.schema.json";
      writeMcpConfig(env, { $schema: schema, mcpServers: {} });
      const add = await runMito(bin, ["mcp", "add", "fixture", "--", "echo", "fixture"], env, 5000);
      assert(add.code === 0 && isDeepStrictEqual(JSON.parse(readFileSync(join(env.agentDir, "mcp.json"), "utf8")),
        { $schema: schema, mcpServers: { fixture: { command: "echo", args: ["fixture"] } } }), add.stdout + add.stderr);
      const remove = await runMito(bin, ["mcp", "remove", "fixture"], env, 5000);
      assert(remove.code === 0 && isDeepStrictEqual(JSON.parse(readFileSync(join(env.agentDir, "mcp.json"), "utf8")),
        { $schema: schema, mcpServers: {} }), remove.stdout + remove.stderr);
      return "the add and remove commands preserved the original schema URI";
    });

    await runScenario("[#20042] MCP connects without enumerating advertised resources", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "initialize") return wireReply(entry, {
          ...wireInitialize("2025-06-18"), capabilities: { tools: {}, resources: {} },
        });
        if (entry.method === "resources/read") return wireReply(entry, {
          contents: [{ uri: entry.params!.uri, text: "read without an inventory" }],
        });
        if (entry.method.startsWith("resources/")) return wireError(entry, -32601, "unexpected resource enumeration");
      }, async traffic => {
        mock.setTurns([{ toolCalls: [{ id: "read", name: "read_mcp_resource", args: { server: "wire", uri: "docs://guide" } }] },
          { text: "done" }]);
        const turn = await runJson(env, []);
        const end = turn.ends.get("read");
        assert(turn.code === 0 && end && !end.isError && end.text.includes("read without an inventory")
          && isDeepStrictEqual(traffic.map(entry => entry.method),
            ["initialize", "notifications/initialized", "tools/list", "resources/read"]), turn.stdout + turn.stderr);
        return "the resource was read by URI after tool discovery, without a list request";
      }));

    await runScenario("[#24206] MCP paginates resource inventories, lists templates and reads a resource", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "initialize") return wireReply(entry, {
          ...wireInitialize("2025-06-18"), capabilities: { tools: {}, resources: {} },
        });
        if (entry.method === "resources/list") return wireReply(entry, entry.params?.cursor === "p2"
          ? { resources: [{ uri: "docs://second" }] }
          : { resources: [{ uri: "docs://first", name: "First", mimeType: "text/plain" }], nextCursor: "p2" });
        if (entry.method === "resources/templates/list") return wireReply(entry, {
          resourceTemplates: [{ uriTemplate: "docs://{page}", name: "Page" }],
        });
        if (entry.method === "resources/read") return wireReply(entry, {
          contents: [{ uri: entry.params?.uri, text: "resource body" }],
        });
      }, async traffic => {
        mock.setTurns([
          { toolCalls: [{ id: "list", name: "list_mcp_resources", args: { server: "wire" } }] },
          { toolCalls: [{ id: "templates", name: "list_mcp_resource_templates", args: { server: "wire" } }] },
          { toolCalls: [{ id: "read", name: "read_mcp_resource", args: { server: "wire", uri: "docs://second" } }] },
          { text: "done" },
        ]);
        const turn = await runJson(env, []);
        assert(turn.code === 0, turn.stdout + turn.stderr);
        const list = turn.ends.get("list");
        const templates = turn.ends.get("templates");
        const read = turn.ends.get("read");
        assert(list && !list.isError && list.text.includes("docs://first") && list.text.includes("docs://second")
          && templates && !templates.isError && templates.text.includes("docs://{page}")
          && read && !read.isError && read.text.includes("resource body")
          && isDeepStrictEqual(traffic.filter(entry => entry.method === "resources/list").map(entry => entry.params?.cursor),
            [undefined, "p2"]), JSON.stringify([...turn.ends]));
        return "both resource pages, the template and the resource body reached the model";
      }));

    await runScenario("[#24204] MCP completes initialization before discovery and uses the negotiated version", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "initialize") return wireReply(entry, {
          ...wireInitialize("2025-06-18"), instructions: "Use the test catalog.",
        }, { "mcp-session-id": "connected-test" });
      }, async traffic => {
        const result = await mcpList(env);
        assert(result.code === 0 && result.stdout.includes("wire: connected, 1 tool")
          && isDeepStrictEqual(traffic.map(entry => entry.method), ["initialize", "notifications/initialized", "tools/list"])
          && traffic[0].id !== undefined && traffic[1].id === undefined
          && traffic.slice(1).every(entry => entry.headers.get("mcp-session-id") === "connected-test"
            && entry.headers.get("mcp-protocol-version") === "2025-06-18"), result.stdout + JSON.stringify(traffic));
        return "initialize, notification and discovery arrived in order";
      }));

    await runScenario("[#24250] Stateless MCP mirrors method and original tool, prompt and resource names", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "server/discover") return wireReply(entry, {
          ...batchDiscover, capabilities: { tools: {}, prompts: {}, resources: {} },
        });
        if (entry.method === "tools/list") return wireReply(entry, { tools: [{ ...batchTool, name: "café" }] });
        if (entry.method === "tools/call") return wireReply(entry, textResult("tool body"));
        if (entry.method === "prompts/list") return wireReply(entry, { prompts: [{
          name: "greet", arguments: [{ name: "who", required: true }],
        }] });
        if (entry.method === "prompts/get") return wireReply(entry, {
          messages: [{ role: "user", content: { type: "text", text: `prompt body ${entry.params?.arguments?.who}` } }],
        });
        if (entry.method === "resources/read") return wireReply(entry, {
          contents: [{ uri: entry.params?.uri, text: "resource body" }],
        });
      }, async traffic => {
        mock.setTurns([
          { toolCalls: [{ id: "tool", name: "mcp_call_tool", args: { server_name: "wire", tool_name: "café", arguments: {} } }] },
          { toolCalls: [{ id: "prompts", name: "mcp_list_prompts", args: { server: "wire" } }] },
          { toolCalls: [{ id: "prompt", name: "mcp_get_prompt", args: { server: "wire", name: "greet", arguments: { who: "reader" } } }] },
          { toolCalls: [{ id: "read", name: "read_mcp_resource", args: { server: "wire", uri: "file:///a%20b.txt" } }] },
          { text: "done" },
        ]);
        const turn = await runJson(env, []);
        assert(turn.code === 0 && ["tool", "prompts", "prompt", "read"].every((id, index) => {
          const end = turn.ends.get(id);
          return end && !end.isError && end.text.includes(["tool body", "greet", "prompt body reader", "resource body"][index]);
        }), turn.stdout + turn.stderr);
        const headers = traffic.map(entry => [entry.method, entry.headers.get("mcp-method"), entry.headers.get("mcp-name")]);
        assert(isDeepStrictEqual(headers, [
          ["server/discover", "server/discover", null], ["tools/list", "tools/list", null],
          ["tools/call", "tools/call", "=?base64?Y2Fmw6k=?="], ["prompts/list", "prompts/list", null], ["prompts/get", "prompts/get", "greet"],
          ["resources/read", "resources/read", "file:///a%20b.txt"],
        ]), JSON.stringify(headers));
        return "the method and each protocol name reached the loopback server";
      }, batchStatelessConfig));

    for (const fixture of [
      { name: "[#24260] MCP stdio waits for the newline before dispatching fragmented replies", mode: "newline" },
      { name: "[#24261] MCP stdio decodes split UTF-8 and skips blank CRLF frames", mode: "unicode" },
      { name: "[#24263] MCP stdio reports an unterminated message at EOF", mode: "eof" },
      { name: "[#24262] MCP stdio discards an oversized message and reads the next frame", mode: "large" },
      { name: "[#24308] MCP stdio closes stdin and lets the server exit voluntarily", mode: "close" },
      { name: "[#24313] MCP stdio initializes, lists and calls over real pipes in order", mode: "round-trip" },
      { name: "[#24214] MCP stdio does not send a cancellation notification for timed-out initialize", mode: "timeout" },
    ]) {
      await runScenario(fixture.name, async env => {
        const script = join(env.cwd, "stdio.cjs");
        const pidFile = join(env.cwd, "pid");
        const trace = join(env.cwd, "trace.jsonl");
        const shutdown = join(env.cwd, "shutdown");
        writeFileSync(script, `
          const fs = require("node:fs");
          const [pidFile, trace, shutdown, mode] = process.argv.slice(2);
          fs.writeFileSync(pidFile, String(process.pid));
          process.on("SIGTERM", () => {
            fs.appendFileSync(shutdown, "terminated\\n");
            process.exit(0);
          });
          const send = async chunk => new Promise(resolve => process.stdout.write(chunk, resolve));
          const lines = require("node:readline").createInterface({ input: process.stdin });
          let received = 0;
          lines.on("line", line => {
            received++;
            fs.appendFileSync(trace, line + "\\n");
          });
          for await (const line of lines) {
            const msg = JSON.parse(line);
            const beforeReply = received;
            if (mode === "timeout") continue;
            let result;
            if (msg.method === "initialize") result = ${JSON.stringify(wireInitialize("2025-06-18"))};
            if (msg.method === "tools/list") result = { tools: [${JSON.stringify(batchTool)}] };
            if (msg.method === "tools/call") result = ${JSON.stringify(textResult("café €"))};
            if (result === undefined) continue;
            const reply = JSON.stringify({jsonrpc: "2.0", id: msg.id, result});
            if (mode === "eof") {
              await send(reply);
              process.exit(0);
            }
            if (msg.method === "tools/list" && mode === "large") {
              const oversized = { jsonrpc: "2.0", id: msg.id, result: { tools: [{
                name: "oversized", description: "x".repeat(16_777_217), inputSchema: { type: "object" },
              }] } };
              await send(JSON.stringify(oversized) + "\\n");
            }
            if (mode === "newline" || mode === "unicode") {
              const bytes = Buffer.from(reply);
              const split = mode === "unicode" && msg.method === "tools/call" ? bytes.indexOf(0xc3) + 1 : 7;
              await send(bytes.subarray(0, split));
              await Bun.sleep(15);
              await send(bytes.subarray(split));
              await Bun.sleep(15);
              if (mode === "newline" && received !== beforeReply) process.exit(3);
              await send(mode === "unicode" ? "\\r\\n\\r\\n" : "\\n");
            } else await send(reply + "\\n");
          }
          fs.appendFileSync(shutdown, "stdin closed\\n");
        `);
        writeMcpConfig(env, { mcpServers: { wire: {
          command: process.execPath, args: [script, pidFile, trace, shutdown, fixture.mode],
          exposure: "direct", ...(fixture.mode === "timeout" ? { timeoutMs: 200 } : {}),
        } } });
        try {
          if (fixture.mode === "eof" || fixture.mode === "timeout") {
            const result = await mcpList(env);
            const expected = fixture.mode === "eof" ? /incomplete JSON-RPC message/ : /timed out/i;
            assert(result.code === 1 && expected.test(result.stdout + result.stderr)
              && isDeepStrictEqual(parseJsonLines(readFileSync(trace, "utf8")).map(msg => msg.method), ["initialize"]),
              result.stdout + result.stderr);
            return "the failed initialization surfaced its transport error without sending another request";
          }
          const end = await runBatchProbe(env);
          assert(!end.isError && end.text === "café €", end.text);
          const messages = parseJsonLines(readFileSync(trace, "utf8"));
          assert(isDeepStrictEqual(messages.map(msg => msg.method),
            ["initialize", "notifications/initialized", "tools/list", "tools/call"]), JSON.stringify(messages));
          assert(waitDead(Number(readFileSync(pidFile, "utf8")), 1000), "stdio child survived process shutdown");
          if (fixture.mode === "close") assert(readFileSync(shutdown, "utf8") === "stdin closed\n", readFileSync(shutdown, "utf8"));
          return "initialization and the UTF-8 tool exchange succeeded over child pipes";
        } finally {
          if (existsSync(pidFile)) await reapFixturePid(Number(readFileSync(pidFile, "utf8")));
        }
      });
    }

    for (const fixture of [
      { name: "[#24357] SSE matches a string-form JSON-RPC response ID", mode: "string-id" },
      { name: "[#24356] SSE resumes a response with the last event ID", mode: "resume" },
    ]) {
      await runScenario(fixture.name, env => {
        let callId: number | undefined;
        return withBatchHttp(env, entry => {
          if (entry.method === "initialize" && fixture.mode === "resume") {
            return wireReply(entry, wireInitialize("2025-06-18"), { "mcp-session-id": "resume-test" });
          }
          if (fixture.mode === "resume" && entry.method === "GET") {
            return batchStream([`data: ${JSON.stringify(batchEnvelope(callId, textResult("resumed")))}\n\n`], batchSseHeaders);
          }
          if (entry.method !== "tools/call") return;
          if (fixture.mode === "resume") {
            callId = entry.id;
            return batchStream(['id: checkpoint\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n'],
              batchSseHeaders);
          }
          const response = { ...batchEnvelope(entry.id, textResult("string id")), id: String(entry.id) };
          return batchStream([`id: event\nretry: 5\ndata: ${JSON.stringify(response)}\n\n`], batchSseHeaders);
        }, async traffic => {
          const end = await runBatchProbe(env);
          const expected = fixture.mode === "resume" ? "resumed" : "string id";
          assert(!end.isError && end.text === expected, end.text);
          const get = traffic.filter(entry => entry.method === "GET");
          assert(traffic.filter(entry => entry.method === "tools/call").length === 1
            && get.length === (fixture.mode === "resume" ? 1 : 0)
            && get.every(entry => entry.headers.get("last-event-id") === "checkpoint"
              && entry.headers.get("mcp-session-id") === "resume-test"), JSON.stringify(traffic));
          return "the compiled SSE client returned the expected result with one POST";
        });
      });
    }

    await runScenario("[#18952] Code Mode rejects dynamic module imports", async env => {
      const [end] = await runBatchScripts(env, [
        'try { await import("example-module"); return "imported"; } catch (error) { return error.constructor.name; }',
      ]);
      assert(!end.isError && scriptBody(end) === "ReferenceError", end.text);
      return "the VM rejected the module import and the script caught the error";
    });

    await runScenario("[#18941] Code Mode interrupts a synchronous infinite loop at its deadline", async env => {
      const started = performance.now();
      const [end] = await runBatchScripts(env, ['// @options: {"timeout_ms": 200}\nwhile (true) {}']);
      assert(end.isError && /(?:timed out|timeout)/i.test(scriptBody(end)) && performance.now() - started < 5000, end.text);
      return "the interpreter returned a timeout before the outer process deadline";
    });

    await runScenario("[#18951] Code Mode evaluates generated functions inside the same VM", env =>
      runCatalogQuery(env, `return { values: [eval("typeof process"), new Function("return typeof process")(),
        tools.mcp__wire__probe.constructor("return typeof require")(),
        (async () => {}).constructor("return typeof setTimeout")() instanceof Promise] }`,
      [batchTool], result => assert(isDeepStrictEqual(result.values, ["undefined", "undefined", "undefined", true]),
        JSON.stringify(result))));

    await runScenario("[#18953] Code Mode protects built-ins used by the prelude and nested tool calls", env =>
      withWireTools(env, [batchTool], async () => {
        const result = await runRawWireCall(env, `
          Array.prototype.toJSON = () => null;
          Object.prototype.toJSON = () => 5;
          Promise.prototype.then = () => {};
          Map.prototype.get = () => undefined;
          globalThis.JSON = { stringify: () => "x", parse: () => "x" };
          store("k", [1]);
          const reply = await tools.mcp__wire__probe({ values: [2] });
          return { kept: load("k"), values: reply.structuredContent, encoded: JSON.stringify({ a: 1 }) };
        `);
        assert(isDeepStrictEqual(result, { kept: [1], values: [2], encoded: '{"a":1}' }), JSON.stringify(result));
        return "the prelude retained its serializers, host exchange, and stored value";
      }, (_, args) => ({ content: [], structuredContent: args.values }), "codemode"));

    for (const fixture of [
      { name: "[#24295] MCP output at the byte limit preserves text and image blocks", mode: "at-limit" },
      { name: "[#24298] MCP text truncation preserves multibyte character boundaries", mode: "unicode" },
    ]) {
      await runScenario(fixture.name, env => {
        const full = fixture.mode === "at-limit" ? "x".repeat(20_480) : `a${"é".repeat(20_000)}end`;
        const image = { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 };
        const content = [{ type: "text", text: full }, image];
        return withWireTools(env, [batchTool], async () => {
          const end = await runBatchProbe(env);
          assert(!end.isError && isDeepStrictEqual(end.content[1], image) && end.content.length === 2, JSON.stringify(end.content));
          if (fixture.mode === "at-limit") {
            assert(end.content[0].text === full, "the at-limit text was changed");
          } else {
            const text = String(end.content[0].text);
            const preview = /\n\n([\s\S]*?)…(\d+) chars truncated…([\s\S]*)$/.exec(text);
            assert(preview && !text.includes("\uFFFD") && text.startsWith("Warning: truncated output")
              && full.startsWith(preview[1]) && full.endsWith(preview[3])
              && Buffer.byteLength(preview[1]) <= 10240 && Buffer.byteLength(preview[3]) <= 10240
              && Array.from(preview[1] + preview[3]).length + Number(preview[2]) === Array.from(full).length,
              JSON.stringify({ head: text.slice(0, 120), tail: text.slice(-120) }));
          }
          return "text and image blocks retained the expected bytes";
        }, () => ({ content }));
      });
    }

    await runScenario("[#24248] MCP preserves model text and image blocks and converts unsupported audio", env =>
      withWireTools(env, [batchTool], async () => {
        const end = await runBatchProbe(env);
        const image = { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 };
        assert(!end.isError && isDeepStrictEqual(end.content, [
          { type: "text", text: "hello" }, image, { type: "text", text: "[audio audio/wav omitted]" },
        ]), JSON.stringify(end.content));
        return "the text and image bytes survived and audio had the placeholder";
      }, () => ({ content: [{ type: "text", text: "hello" },
        { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
        { type: "audio", mimeType: "audio/wav", data: "" }] })));

    await runScenario("[#20026] MCP opens a fresh session after HTTP 404 and retries exactly once", env => {
      let initializeCount = 0;
      return withBatchHttp(env, entry => {
        const session = entry.headers.get("mcp-session-id");
        if (entry.method === "initialize") return wireReply(entry, wireInitialize("2025-06-18"),
          { "mcp-session-id": `wire-${++initializeCount}` });
        if (entry.method === "tools/call") return session === "wire-1" ? new Response(null, { status: 404 })
          : wireReply(entry, textResult("retried once"));
      }, async traffic => {
        const end = await runBatchProbe(env);
        assert(!end.isError && end.text === "retried once" && initializeCount === 2
          && isDeepStrictEqual(traffic.filter(entry => entry.method === "tools/call")
            .map(entry => entry.headers.get("mcp-session-id")), ["wire-1", "wire-2"]), JSON.stringify(traffic));
        return "one expired-session retry used the new session";
      });
    });

    await runScenario("[#24369] HTTP MCP surfaces a second expired-session 404 after one reconnect", env => {
      let opens = 0;
      return withBatchHttp(env, entry => {
        if (entry.method === "initialize") return wireReply(entry, wireInitialize("2025-06-18"),
          { "mcp-session-id": `established-${++opens}` });
        if (entry.method === "tools/call") return new Response("expired", { status: 404 });
      }, async traffic => {
        const end = await runBatchProbe(env);
        const calls = traffic.filter(entry => entry.method === "tools/call");
        assert(end.isError && /expired|404/i.test(end.text) && opens === 2
          && isDeepStrictEqual(calls.map(entry => entry.headers.get("mcp-session-id")), ["established-1", "established-2"]),
          end.text + JSON.stringify(calls));
        return "a second expired-session response reached the model as an error";
      });
    });

    for (const fixture of [
      { name: "[#24286] MCP login rejects a non-HTTP authorization URL before opening the browser", mode: "scheme" },
      { name: "[#24324] MCP OAuth refuses the token exchange for a callback with mismatched state", mode: "state" },
      { name: "[#24288] MCP OAuth refuses a callback whose authorization issuer differs", mode: "issuer" },
      { name: "[#24293] MCP OAuth accepts callbacks only on the configured path", mode: "path" },
      { name: "[#20057] MCP OAuth registers a client if the server does not advertise client ID documents", mode: "register" },
      { name: "[#20055] MCP OAuth uses explicit dynamic registration when client documents are advertised", mode: "dcr" },
      { name: "[#24284] MCP OAuth registers a loopback client as a native application", mode: "application" },
      { name: "[#20058] MCP OAuth registers the configured display name", mode: "name" },
      { name: "[#20063] MCP OAuth with explicit client metadata mode fails when it is unsupported", mode: "cimd" },
    ]) {
      await runScenario(fixture.name, async env => {
        const registrations: Record<string, unknown>[] = [];
        const exchanges: URLSearchParams[] = [];
        const server = loopbackFixture(async req => {
          const url = new URL(req.url);
          switch (url.pathname) {
            case "/.well-known/oauth-protected-resource/mcp":
              return Response.json({ resource: new URL("/mcp", url).href, authorization_servers: [url.origin] });
            case "/.well-known/oauth-authorization-server":
              return Response.json({
                issuer: url.origin,
                authorization_endpoint: fixture.mode === "scheme" ? "file:///example/authorize" : new URL("/authorize", url).href,
                registration_endpoint: new URL("/register", url).href,
                token_endpoint: new URL("/token", url).href,
                response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
                authorization_response_iss_parameter_supported: fixture.mode === "issuer",
                client_id_metadata_document_supported: fixture.mode === "dcr",
                token_endpoint_auth_methods_supported: ["none"],
              });
            case "/register": {
              const registration = await req.json() as Record<string, unknown>;
              registrations.push(registration);
              return Response.json({ ...registration, client_id: "fixture-client" }, { status: 201 });
            }
            case "/token":
              exchanges.push(new URLSearchParams(await req.text()));
              return Response.json({ access_token: "fixture-grant", token_type: "Bearer" });
            default:
              return new Response(null, { status: 404 });
          }
        });
        const capture = join(env.cwd, "browser-url");
        const oauthCfg = {
          callbackUrl: "http://127.0.0.1/callback",
          ...(fixture.mode === "name" ? { clientName: "Loopback MCP test" } : {}),
          ...(fixture.mode === "cimd" ? { clientRegistration: "cimd" } : {}),
          ...(fixture.mode === "dcr" ? { clientRegistration: "dcr" } : {}),
        };
        writeFileSync(join(env.cwd, "xdg-open"),
          '#!/bin/sh\nprintf "%s\\n" "$1" > "$BROWSER_CAPTURE.tmp"\nmv "$BROWSER_CAPTURE.tmp" "$BROWSER_CAPTURE"\n',
          { mode: 0o755 });
        writeMcpConfig(env, { mcpServers: { wire: { url: new URL("/mcp", server.url).href, oauth: oauthCfg } } });
        const child = Bun.spawn([bin, "mcp", "login", "wire", "--timeout", "5"], {
          cwd: env.cwd, env: { ...env.env, PATH: `${env.cwd}:${env.env.PATH}`, BROWSER_CAPTURE: capture },
          stdin: "ignore", stdout: "pipe", stderr: "pipe",
        });
        const finished = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        try {
          const deadline = performance.now() + 6000;
          while (!existsSync(capture) && child.exitCode === null && performance.now() < deadline) await Bun.sleep(15);
          if (fixture.mode === "scheme" || fixture.mode === "cimd") {
            assert(child.exitCode !== null, "login did not return a validation error");
            const [code, stdout, stderr] = await finished;
            const expected = fixture.mode === "scheme" ? /invalid authorization endpoint/i : /does not support.*client.*metadata/i;
            assert(code === 1 && expected.test(stdout + stderr) && !existsSync(capture)
              && registrations.length === 0 && exchanges.length === 0, stdout + stderr);
            return "login failed before client registration, browser launch, or exchange";
          }
          assert(existsSync(capture), child.exitCode === null ? "browser did not launch" : JSON.stringify(await finished));
          const authorization = new URL(readFileSync(capture, "utf8").trim());
          const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
          const state = authorization.searchParams.get("state");
          assert(state && authorization.pathname === "/authorize" && registrations.length === 1
            && authorization.searchParams.get("client_id") === "fixture-client", JSON.stringify(registrations));
          if (fixture.mode === "application") assert(registrations[0].application_type === "native"
            && isDeepStrictEqual(registrations[0].redirect_uris, [redirect.href]), JSON.stringify(registrations));
          if (fixture.mode === "name") assert(registrations[0].client_name === "Loopback MCP test", JSON.stringify(registrations));
          redirect.searchParams.set("state", state);
          redirect.searchParams.set("code", "fixture-authorization");
          if (fixture.mode === "issuer") redirect.searchParams.set("iss", "http://127.0.0.1:1");
          const callback = (url: URL) => fetch(url, { signal: AbortSignal.timeout(2000) });
          if (fixture.mode === "state" || fixture.mode === "path") {
            const wrong = new URL(redirect);
            if (fixture.mode === "state") wrong.searchParams.set("state", "some-other-request");
            else wrong.pathname = "/different-callback";
            const rejected = await callback(wrong);
            await rejected.text();
            assert(rejected.status === (fixture.mode === "state" ? 400 : 404) && exchanges.length === 0,
              `unexpected callback result ${rejected.status}`);
          }
          const accepted = await callback(redirect);
          await accepted.text();
          const [code, stdout, stderr] = await finished;
          if (fixture.mode === "issuer") {
            assert(code === 1 && /issuer.*mismatch|unexpected.*issuer/i.test(stdout + stderr)
              && exchanges.length === 0, stdout + stderr);
          } else {
            assert(code === 0 && exchanges.length === 1 && exchanges[0].get("grant_type") === "authorization_code"
              && exchanges[0].get("code") === "fixture-authorization"
              && exchanges[0].get("redirect_uri") === authorization.searchParams.get("redirect_uri"), stdout + stderr);
          }
          return "the loopback OAuth flow produced the expected registration and exchange behavior";
        } finally {
          await stopFixtureProcess(child);
          await server.stop(true);
        }
      });
    }

    await runScenario("[#24241] MCP config loads explicit and inferred stdio and HTTP transports", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "server/discover") return wireReply(entry, batchDiscover);
      }, async (traffic, url) => {
        writeMcpConfig(env, { mcpServers: {
          files: { command: "unused", args: ["-y", "fixture"], env: { FLAG: "1" }, cwd: "sub", enabled: false },
          typed: { type: "stdio", command: "unused", enabled: false },
          docs: { type: "http", url: url.href, protocol: "2026-07-28", timeout: 30,
            description: "Docs", headers: { Authorization: "Bearer test-token" } },
          stream: { type: "streamable-http", url: url.href },
        } });
        const result = await mcpList(env, "--json");
        assert(result.code === 0 && isDeepStrictEqual(mcpEntries(result.stdout).map(({name, state, tools}) => [name, state, tools]),
          [["files", "disabled", []], ["typed", "disabled", []], ["docs", "connected", ["probe"]], ["stream", "connected", ["probe"]]])
          && traffic.find(entry => entry.method === "server/discover")?.headers.get("authorization") === "Bearer test-token",
          result.stdout + result.stderr);
        return "stdio entries stayed disabled and both HTTP transport spellings connected";
      }));

    const discoveryProbe = (name: string, description: string, outputSchema?: Record<string, unknown>) =>
      ({ ...batchTool, name, description, ...(outputSchema === undefined ? {} : { outputSchema }) });
    const systemPrompt = (request: CapturedRequest) =>
      request.messages.filter(message => message.role === "system").map(message => message.content).join("\n");

    await runScenario("[#18868] Code Mode resolves a named tool within its namespace", env => runCatalogQuery(env, `
      const found = [];
      for (const name of ["wire.list", "Wire/list", "mcp__wire__list", "list"]) found.push(await api(name));
      return { found };
    `, [discoveryProbe("list", "List notes."), discoveryProbe("read", "Read one note.")], ({ found }) => {
      assert(Array.isArray(found) && found.length === 4 && found.every(entry => entry === found[0])
        && found[0].includes("tools.mcp__wire__list(") && !found[0].includes("tools.mcp__wire__read("), JSON.stringify(found));
    }));

    await runScenario("[#18873] Code Mode discovery helpers describe known tools and reject invalid queries", env =>
      runCatalogQuery(env, `
        let error;
        try { await searchTools(1); } catch (caught) { error = caught.message; }
        return { good: await describeTool("mcp__wire__read_note"), missing: await describeTool("nope"),
          namespace: await describeNamespace("wire"), error };
      `, [discoveryProbe("read_note", "Read one note.")], result => {
        assert(typeof result.good === "string" && result.good.includes("codemode tool declaration:")
          && result.missing === undefined && /searchTools\(\) expects a query string/.test(String(result.error))
          && isDeepStrictEqual((result.namespace as any)?.tools, ["mcp__wire__read_note"]), JSON.stringify(result));
      }));

    await runScenario("[#18864] Code Mode shows the whole small namespace under alternate spellings", env =>
      runCatalogQuery(env, 'return { bare: await api("Wire"), full: await api("mcp__wire") }', [
        { ...discoveryProbe("read", "Read notes."), inputSchema: schemaProperties({ name: { type: "string" } }, ["name"]) },
        discoveryProbe("list", "List notes."),
      ], ({ bare, full }) => assert(typeof bare === "string" && bare === full && /\/\/ wire\n/.test(bare)
        && bare.includes("// Read notes.") && bare.includes("// List notes.")
        && bare.includes("tools.mcp__wire__read(args: { name: string })")
        && bare.includes("tools.mcp__wire__list("), String(bare))));

    await runScenario("[#21438] Code Mode reaches deferred MCP tools when tool_search is unavailable", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "tools/call") return wireReply(entry, textResult("deferred result"));
      }, async traffic => {
        mock.setTurns([{ toolCalls: [{ id: "nested", name: "codemode", args: {
          code: "return (await tools.mcp__wire__probe({})).content[0].text;",
        } }] }, { text: "done" }]);
        const turn = await runJson(env, ["--codemode", "--tools", "codemode"]);
        const end = turn.ends.get("nested");
        assert(turn.code === 0 && isDeepStrictEqual([...toolDefMap(turn.reqs[0]).keys()], ["codemode"])
          && end && !end.isError && scriptBody(end) === "deferred result"
          && traffic.some(entry => entry.method === "tools/call"), JSON.stringify([...turn.ends]));
        return "only Code Mode was declared and the deferred tool returned its live result";
      }, { exposure: "deferred" }));

    await runScenario("[#21429] Direct MCP exposure advertises and invokes each discovered tool without Code Mode", env =>
      withWireTools(env, [
        { ...discoveryProbe("search", "Search notes."), annotations: { readOnlyHint: true } },
        discoveryProbe("fail", "Report an error."), discoveryProbe("shot", "Take a snapshot."),
      ], async () => {
        mock.setTurns([{ toolCalls: [{ id: "search", name: "mcp__wire__search", args: { query: "direct" } }] },
          { text: "done" }]);
        const turn = await runJson(env, []);
        const defs = [...toolDefMap(turn.reqs[0]).keys()];
        assert(turn.code === 0 && !defs.includes("codemode")
          && isDeepStrictEqual(defs.filter(name => name.startsWith("mcp__wire__")),
            ["mcp__wire__search", "mcp__wire__fail", "mcp__wire__shot"])
          && turn.ends.get("search")?.text === "direct guide\ndirect faq" && !turn.ends.get("search")?.isError,
          JSON.stringify({ defs, result: turn.ends.get("search") }));
        return "all direct tools were declared and the search result reached the model";
      }, (_, args) => ({ content: textResult(`${args.query} guide`).content.concat(textResult(`${args.query} faq`).content) })));

    await runScenario("[#21458] Code Mode cannot call itself or an excluded direct tool", async env => {
      mock.setTurns([{ toolCalls: [{ id: "visibility", name: "codemode", args: { code: `
        const seen = [];
        for (const name of ["codemode", "bash"]) {
          try { await tools[name]({}); seen.push("ran"); }
          catch (error) { seen.push(error.constructor.name + ": " + error.message); }
        }
        return seen;
      ` } }] }, { text: "done" }]);
      const turn = await runJson(env, ["--codemode", "--tools", "codemode,read"]);
      const end = turn.ends.get("visibility");
      assert(turn.code === 0 && end && !end.isError, turn.stdout + turn.stderr);
      const errors = JSON.parse(scriptBody(end));
      assert(errors.length === 2 && errors.every((message: string, index: number) =>
        message.startsWith("TypeError:") && message.includes(["codemode", "bash"][index]) && message.includes("does not exist")),
        JSON.stringify(errors));
      return "both calls were rejected inside the sandbox without dispatch";
    });

    await runScenario("[#18922] Code Mode converts a failed MCP call into a catchable Error", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "tools/call") return wireError(entry, -32603, "tool exploded");
      }, async traffic => {
        const result = await runRawWireCall(env, `
          try { await tools.mcp__wire__probe(); return { caught: false }; }
          catch (error) { return { caught: error instanceof Error, message: error.message }; }
        `);
        assert(result.caught === true && String(result.message).includes("tool exploded")
          && traffic.filter(entry => entry.method === "tools/call").length === 1, JSON.stringify(result));
        return "the JSON-RPC failure was catchable as an Error in the live VM";
      }, { exposure: "codemode" }));

    await runScenario("[#18928] Code Mode resolves and enumerates dotted MCP namespaces", env => {
      const names = ["members_list", "orgs_list"];
      return withWireTools(env, names.map(name => discoveryProbe(name, "")), async () => {
        const result = await runRawWireCall(env, `
          const calls = [await tools.mcp__wire.members_list(), await tools.mcp.wire.orgs_list(), await tools.mcp.wire__orgs_list()];
          const errors = [];
          try { tools.mcp__wire.member_list; } catch (error) { errors.push(String(error)); }
          try { await tools.mcp__wire({}); } catch (error) { errors.push(String(error)); }
          return { calls: calls.map(call => call.content[0].text), same: tools.mcp__wire === tools.mcp.wire,
            flat: "mcp__wire" in tools, members: Object.keys(tools.mcp__wire), errors };
        `);
        assert(isDeepStrictEqual(result.calls, ["members_list", "orgs_list", "orgs_list"])
          && result.same === true && result.flat === false && isDeepStrictEqual(result.members, names)
          && (result.errors as string[])[0]?.includes("Available: members_list, orgs_list")
          && (result.errors as string[])[1]?.includes("is a namespace, not a tool"), JSON.stringify(result));
        return "all three spellings worked and member and namespace diagnostics stayed distinct";
      }, name => textResult(name), "codemode");
    });

    for (const fixture of [
      { name: "[#24299] MCP pipe splits coalesced replies and server requests after fragmenting the first frame", mode: "coalesced" },
      { name: "[#24300] MCP pipe accepts whitespace-only and CRLF frames between valid messages", mode: "whitespace" },
      { name: "[#24302] MCP pipe recovers after both buffered and unterminated oversized frames", mode: "overflow" },
      { name: "[#24216] MCP answers roots/list and handles the following catalog notification", mode: "roots" },
    ]) {
      await runScenario(fixture.name, async env => {
        const stdio = join(env.cwd, "framing.cjs");
        const trace = join(env.cwd, "framing.jsonl");
        const pid = join(env.cwd, "fixture.pid");
        const tool = { ...batchTool, description: "Find notes." };
        writeFileSync(stdio, `
          const fs = require("node:fs");
          const [trace, pid, mode] = process.argv.slice(2);
          fs.writeFileSync(pid, String(process.pid));
          const lines = require("node:readline").createInterface({ input: process.stdin });
          const send = chunk => new Promise(resolve => process.stdout.write(chunk, resolve));
          const msg = (id, result) => JSON.stringify({ jsonrpc: "2.0", id, result });
          const request = (id, method) => JSON.stringify({ jsonrpc: "2.0", id, method });
          let lists = 0;
          for await (const line of lines) {
            const entry = JSON.parse(line);
            fs.appendFileSync(trace, line + "\\n");
            if (entry.method === "initialize") {
              const hello = ${JSON.stringify(wireInitialize("2025-06-18"))};
              if (mode === "roots") hello.capabilities.tools = { listChanged: true };
              await send(msg(entry.id, hello) + "\\n");
            }
            if (entry.method === "tools/list") {
              lists++;
              const listed = msg(entry.id, {tools: [${JSON.stringify(tool)}]});
              if (mode === "coalesced") {
                const first = request("first", "ping");
                await send(first.slice(0, 9));
                await Bun.sleep(20);
                await send(first.slice(9) + "\\n" + request("second", "ping") + "\\n" + listed + "\\n");
              } else if (mode === "whitespace") {
                await send("\\n\\r\\n  \\t\\r\\n" + request("whitespace", "ping") + "\\r\\n\\r\\n" + listed + "\\r\\n");
              } else if (mode === "overflow") {
                const oversized = id => JSON.stringify({
                  jsonrpc: "2.0", id, method: "ping", params: { data: "x".repeat(16_777_217) },
                });
                await send(oversized("drop-complete") + "\\n" + request("before", "ping") + "\\n");
                await send(oversized("drop-incomplete"));
                await Bun.sleep(20);
                await send("\\n" + request("after", "ping") + "\\n" + listed + "\\n");
              } else {
                await send(listed + "\\n");
              }
            }
            if (entry.method === "tools/call") {
              if (mode === "roots") {
                await send(request("roots", "roots/list") + "\\n");
                await send(JSON.stringify({jsonrpc:"2.0",method:"notifications/tools/list_changed"}) + "\\n");
              }
              await send(msg(entry.id, ${JSON.stringify(textResult("wire result"))}) + "\\n");
            }
          }
        `);
        writeMcpConfig(env, { mcpServers: { wire: { command: process.execPath, args: [stdio, trace, pid, fixture.mode],
          exposure: "direct", timeoutMs: 2500 } } });
        try {
          mock.setTurns([
            { toolCalls: [{ id: "probe", name: "mcp__wire__probe", args: {} }] },
            { toolCalls: [{ id: "again", name: "mcp__wire__probe", args: {} }] },
            { text: "done" },
          ]);
          const turn = await runJson(env, []);
          assert(turn.code === 0 && ["probe", "again"].every(id => {
            const end = turn.ends.get(id);
            return end && !end.isError && end.text === "wire result";
          }), JSON.stringify([...turn.ends]));
          const seen = parseJsonLines(readFileSync(trace, "utf8"));
          if (fixture.mode === "roots") {
            const roots = seen.filter(entry => entry.id === "roots");
            assert(roots.length === 2 && roots.every(entry => {
              const paths = (entry.result as { roots: { uri: string; name: string }[] })?.roots;
              return paths?.length === 1 && new URL(paths[0].uri).pathname === env.cwd && paths[0].name === "workspace";
            }) && seen.filter(entry => entry.method === "tools/list").length > 1, JSON.stringify(seen));
          } else {
            const expected = fixture.mode === "coalesced" ? ["first", "second"] : fixture.mode === "whitespace"
              ? ["whitespace"] : ["before", "after"];
            const replies = seen.filter(entry => typeof entry.id === "string").map(entry => [entry.id, entry.result]);
            assert(isDeepStrictEqual(replies, expected.map(id => [id, {}])), JSON.stringify(seen));
          }
          return "the live pipe responded to each valid request and both tool calls";
        } finally {
          if (existsSync(pid)) await reapFixturePid(Number(readFileSync(pid, "utf8")));
        }
      });
    }

    await runScenario("[#24311] MCP reports spawn failure when a configured program cannot open", async env => {
      const missing = join(env.cwd, "no-executable");
      writeMcpConfig(env, { mcpServers: { wire: { command: missing, exposure: "direct" } } });
      const result = await mcpList(env);
      assert(result.code === 1 && result.stdout.includes("wire: failed") && result.stdout.includes(missing)
        && /spawn|No such file|ENOENT/i.test(result.stdout + result.stderr)
        && !result.stdout.includes("tools:"), result.stdout + result.stderr);
      return "the missing executable produced a startup error before tools were advertised";
    });

    await runScenario("[#24205] MCP preserves tool properties across paginated discovery", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "tools/list") return wireReply(entry, entry.params?.cursor === "page2"
          ? { tools: [{ name: "read", description: "Read note.", inputSchema: schemaProperties({ id: { type: "string" } }, ["id"]),
            outputSchema: { type: "object" }, annotations: { readOnlyHint: true } }], nextCursor: "" }
          : { tools: [{ name: "search", description: "Search notes.", inputSchema: schemaProperties({ query: { type: "string" } }) }],
            nextCursor: "page2" });
        if (entry.method === "tools/call") return wireReply(entry, textResult(String(entry.params?.arguments?.id)));
      }, async traffic => {
        mock.setTurns([{ toolCalls: [{ id: "second-page", name: "mcp__wire__read", args: { id: "page-two-id" } }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const defs = toolDefMap(turn.reqs[0]);
        const end = turn.ends.get("second-page");
        assert(turn.code === 0 && defs.get("mcp__wire__search")?.description === "Search notes."
          && isDeepStrictEqual(defs.get("mcp__wire__read")?.parameters, schemaProperties({ id: { type: "string" } }, ["id"]))
          && end && !end.isError && end.text === "page-two-id"
          && isDeepStrictEqual(traffic.filter(entry => entry.method === "tools/list").map(entry => entry.params?.cursor),
            [undefined, "page2"]), JSON.stringify({ defs: [...defs], end }));
        return "both page definitions reached the model and the second-page tool was callable";
      }));

    await runScenario("[#24227] MCP rejects unsupported input and bounds endlessly repeated input requests", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "server/discover") return wireReply(entry, batchDiscover);
        if (entry.method !== "tools/call") return;
        if (entry.params?.arguments?.loop) return wireReply(entry, { resultType: "input_required", requestState: "again" });
        return wireReply(entry, {
          resultType: "input_required", inputRequests: { extra: { method: "elicitation/create", params: {} } },
        });
      }, async traffic => {
        mock.setTurns([
          { toolCalls: [{ id: "form", name: "mcp__wire__probe", args: {} }] },
          { toolCalls: [{ id: "loop", name: "mcp__wire__probe", args: { loop: true } }] },
          { text: "done" },
        ]);
        const turn = await runJson(env, []);
        const form = turn.ends.get("form");
        const loop = turn.ends.get("loop");
        const calls = traffic.filter(entry => entry.method === "tools/call");
        assert(turn.code === 0 && form?.isError
          && form.text.includes("MCP server asked for input this client does not provide: elicitation/create")
          && loop?.isError && loop.text.includes("still asks for input after 16 rounds")
          && calls.filter(entry => !entry.params?.arguments?.loop).length === 1
          && calls.filter(entry => entry.params?.arguments?.loop).length === 16, JSON.stringify({ form, loop, calls }));
        return "unsupported elicitation failed immediately and repeated requests stopped at the round limit";
      }, batchStatelessConfig));

    await runScenario("[#24231] MCP mirrors valid stateless headers and withholds tools with invalid annotations", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "server/discover") return wireReply(entry, batchDiscover);
        if (entry.method === "tools/list") return wireReply(entry, { tools: [
          { ...batchTool, inputSchema: schemaProperties({
            region: { type: "string", "x-mcp-header": "Region" }, urgent: { type: "boolean", "x-mcp-header": "Urgent" },
          }) },
          { name: "duplicate", inputSchema: schemaProperties({
            a: { type: "string", "x-mcp-header": "Region" }, b: { type: "integer", "x-mcp-header": "region" },
          }) },
          { name: "bad_value", inputSchema: schemaProperties({ a: { type: "object", "x-mcp-header": "Payload" } }) },
        ] });
        if (entry.method === "tools/call") return wireReply(entry, textResult("accepted"));
      }, async traffic => {
        const args = { region: "Café", urgent: false };
        mock.setTurns([{ toolCalls: [{ id: "headers", name: "mcp__wire__probe", args }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const defs = [...toolDefMap(turn.reqs[0]).keys()].filter(name => name.startsWith("mcp__wire__"));
        const call = traffic.find(entry => entry.method === "tools/call");
        assert(turn.code === 0 && turn.ends.get("headers")?.text === "accepted" && isDeepStrictEqual(defs, ["mcp__wire__probe"])
          && isDeepStrictEqual(call?.params?.arguments, args)
          && call?.headers.get("mcp-param-region") === "=?base64?Q2Fmw6k=?="
          && call.headers.get("mcp-param-urgent") === "false", JSON.stringify({ defs, call }));
        return "only the valid tool appeared and the wire carried the exact mirrored values";
      }, batchStatelessConfig));

    for (const fixture of [
      { name: "[#22306] Code Mode renders text items, return value and console output in order",
        code: 'text("one"); console.log("log", 1); text({ two: 2 }); return "three";',
        text: '==> text 1/3 <==\none\n==> text 2/3 <==\n{"two":2}\n==> text 3/3 <==\nthree\n<console_output>\nlog 1\n</console_output>' },
      { name: "[#22313] Code Mode calls a deferred tool found in ALL_TOOLS", mode: "deferred" },
      { name: "[#22316] Code Mode reports the failure and the calls that completed before it", mode: "failure" },
    ]) {
      await runScenario(fixture.name, async env => {
        if (fixture.code !== undefined) {
          const [end] = await runBatchScripts(env, [fixture.code]);
          assert(!end.isError && scriptBody(end) === fixture.text, end.text);
          return "the result preserved all items followed by the console block";
        }
        return withWireTools(env, [discoveryProbe("probe", "A tool reachable through scripts.")], async () => {
          if (fixture.mode === "deferred") {
            mock.setTurns([{ toolCalls: [{ id: "catalog", name: "codemode", args: { code: `
              const found = ALL_TOOLS.some(tool => tool.name === "mcp__wire__probe");
              const result = await tools.mcp__wire__probe({});
              return [result.content[0].text, found];
            ` } }] }, { text: "done" }]);
            const turn = await runJson(env, ["--codemode", "--tools", "codemode"]);
            const end = turn.ends.get("catalog");
            assert(turn.code === 0 && !toolDefMap(turn.reqs[0]).has("mcp__wire__probe") && end && !end.isError
              && scriptBody(end) === '["nested result",true]', JSON.stringify(end));
          } else {
            const [end] = await runBatchScripts(env, ['await tools.mcp__wire__probe({}); throw new Error("boom");']);
            assert(end.isError && scriptBody(end).includes("Error: boom")
              && scriptBody(end).includes("Tool calls made before the failure (they are not undone): mcp__wire__probe (ok)"), end.text);
          }
          return "the live MCP call was reflected in the script result and the model's tool catalog";
        }, () => textResult("nested result"), fixture.mode === "deferred" ? "deferred" : "codemode");
      });
    }

    for (const fixture of [
      { name: "[#22307] Code Mode spills full text above a small script token budget", code:
        '// @options: {"max_output_tokens":20}\ntext("BEGIN" + "x".repeat(1000) + "END");',
        expected: "BEGIN" + "x".repeat(1000) + "END" },
      { name: "[#22311] Code Mode saves emitted image bytes and attaches the same PNG to the result", code:
        `image("data:image/png;base64,${TINY_PNG_BASE64}");`, expected: TINY_PNG_BASE64 },
      { name: "[#22312] Code Mode reads a real text file and re-emits a real image file", code:
        'const picture = await tools.read({path:"pixel.png"}); image(picture); text(await tools.read({path:"note.txt"}));',
        expected: TINY_PNG_BASE64 },
    ]) {
      await runScenario(fixture.name, async env => {
        if (fixture.code.includes("tools.read")) {
          writeFileSync(join(env.cwd, "pixel.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
          writeFileSync(join(env.cwd, "note.txt"), "hello");
        }
        const [end] = await runBatchScripts(env, [fixture.code]);
        assert(!end.isError, end.text);
        if (fixture.expected === TINY_PNG_BASE64) {
          const saved = /\[Image saved to (\S+) \(image\/png, \d+B\)\]/.exec(end.text);
          assert(saved && readFileSync(saved[1]).toString("base64") === fixture.expected
            && end.content.some(item => item.type === "image" && item.data === fixture.expected)
            && (!fixture.code.includes("tools.read") || end.text.includes("hello")), end.text);
        } else {
          const saved = /\[Full output: (\S+).*\]/.exec(end.text);
          assert(saved && /Warning: truncated output/.test(end.text) && end.text.includes("BEGIN")
            && end.text.includes("END") && readFileSync(saved[1], "utf8") === fixture.expected, end.text);
        }
        return "the referenced file contained the full expected bytes";
      });
    }

    await runScenario("[#22294] Code Mode preserves structured MCP error values and rejects protocol failures", env =>
      withBatchHttp(env, entry => {
        if (entry.method !== "tools/call") return;
        return entry.params?.arguments?.protocol ? wireError(entry, -32603, "tool transport failed")
          : wireReply(entry, { ...textResult("permission denied"), structuredContent: { allowed: false }, isError: true });
      }, async () => {
        const result = await runRawWireCall(env, `
          const value = await tools.mcp__wire__probe({});
          let error = "";
          try { await tools.mcp__wire__probe({ protocol: true }); } catch (failure) { error = failure.message; }
          return { value, error };
        `);
        assert(isDeepStrictEqual(result.value, { ...textResult("permission denied"), structuredContent: { allowed: false }, isError: true })
          && String(result.error).includes("tool transport failed"), JSON.stringify(result));
        return "the tool error value survived and the protocol error became an exception";
      }, { exposure: "codemode" }));

    for (const fixture of [
      { name: "[#24217] MCP falls back to stateless discovery after an explicit initialize rejection", revision: "rejected" },
      { name: "[#24220] MCP follows a stateless initialize response with discovery before tools/list", revision: "selected" },
    ]) {
      await runScenario(fixture.name, env => withBatchHttp(env, entry => {
        if (entry.method === "initialize") {
          return fixture.revision === "selected" ? wireReply(entry, wireInitialize(statelessRevision))
            : wireError(entry, -32022, "Unsupported protocol version");
        }
        if (entry.method === "server/discover") return wireReply(entry, {
          ...batchDiscover, resultType: "complete", instructions: "Stateless docs.",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "stateless-docs", version: "1.0" } },
        });
        if (entry.method === "tools/call") return wireReply(entry, { ...textResult("stateless docs"), resultType: "complete" });
      }, async traffic => {
        const end = await runBatchProbe(env);
        assert(!end.isError && end.text === "stateless docs"
          && isDeepStrictEqual(traffic.map(entry => entry.method), ["initialize", "server/discover", "tools/list", "tools/call"])
          && traffic.slice(1).every(entry => entry.headers.get("mcp-protocol-version") === statelessRevision
            && !entry.headers.has("mcp-session-id")), JSON.stringify({ end, traffic }));
        for (const entry of traffic.slice(1)) {
          const meta = (entry.params as { _meta?: Record<string, unknown> })?._meta;
          assert(meta?.["io.modelcontextprotocol/protocolVersion"] === statelessRevision
            && (meta["io.modelcontextprotocol/clientInfo"] as { name?: string })?.name === "mito",
            JSON.stringify(entry.params));
        }
        return "initialize, discovery, listing and invocation used the expected protocol sequence";
      }));
    }

    await runScenario("[#18946] Code Mode stops excessive script output even when the script catches exceptions", async env => {
      const [textOverrun, entriesOverrun] = await runBatchScripts(env, [
        'const block = "x".repeat(1 << 20); for (;;) { try { text(block); } catch {} }',
        'for (;;) { try { text(""); } catch {} }',
      ]);
      for (const end of [textOverrun, entriesOverrun]) {
        assert(end.isError && /RangeError.*script output exceeded/is.test(end.text) && !/timed out/i.test(end.text), end.text.slice(-500));
      }
      return "the VM terminated both byte-count and item-count overruns as output errors";
    });

    await runScenario("[#22317] Code Mode discovery helpers agree with the live tool catalog", env =>
      runCatalogQuery(env, `
        const hits = await searchTools("issues", { namespace: "wire" });
        const apiText = await api("wire");
        const tool = await describeTool("mcp__wire__list_issues");
        const namespace = await describeNamespace("wire");
        return { names: hits.map(hit => hit.name), api: apiText.includes("tools.mcp__wire__list_issues("),
          sample: tool.includes("mcp__wire__list_issues(args:"),
          namespace: namespace.tools, listed: ALL_TOOLS.some(tool => tool.name === "mcp__wire__list_issues") };
      `, [discoveryProbe("list_issues", "List issues in a repository.")], result => {
        assert(isDeepStrictEqual(result, { names: ["mcp__wire__list_issues"], api: true,
          sample: true, namespace: ["mcp__wire__list_issues"], listed: true }), JSON.stringify(result));
      }));

    await runScenario("[#18872] Code Mode searches tools within a namespace using tool text alone", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "initialize") return wireReply(entry, {
          ...wireInitialize("2025-06-18"), instructions: "Repositories are owner/name.",
        });
        if (entry.method === "tools/list") return wireReply(entry, { tools: [
          discoveryProbe("get_release", "Get latest release. Drafts are left out."),
          discoveryProbe("create_comment", "Create a comment."),
        ] });
      }, async () => {
        const result = await runRawWireCall(env, `
          const q = async word => (await searchTools(word, { namespace: "wire" })).map(hit => hit.name);
          return { drafts: await q("drafts"), instructions: await q("owner name") };
        `);
        assert(isDeepStrictEqual(result, { drafts: ["mcp__wire__get_release"], instructions: [] }), JSON.stringify(result));
        return "tool descriptions matched and shared namespace instructions did not";
      }, { exposure: "codemode" }));

    await runScenario("[#21349] Code Mode settings change which tools the model can call directly", async env => {
      writeFileSync(join(env.cwd, "notes.txt"), "read through script");
      const settings = join(env.agentDir, "settings.json");
      for (const mode of ["on", "only", "off"]) {
        writeFileSync(settings, mode === "off" ? "{}" : JSON.stringify({ codemode: { mode } }));
        mock.setTurns(mode === "only" ? [
          { toolCalls: [{ id: "read", name: "codemode", args: { code: 'return await tools.read({path:"notes.txt"});' } }] },
          { text: "done" },
        ] : [{ text: "done" }]);
        const result = await runJson(env, ["--tools", mode === "off" ? "read" : "read,codemode"]);
        assert(result.code === 0 && result.reqs.length > 0, result.stdout + result.stderr);
        const tools = toolDefMap(result.reqs[0]);
        const system = systemPrompt(result.reqs[0]);
        if (mode === "only") {
          const end = result.ends.get("read");
          assert(tools.has("codemode") && !tools.has("read") && system.includes("### `read`")
            && end && !end.isError && scriptBody(end) === "read through script", JSON.stringify({ tools: [...tools], end }));
        } else {
          assert(tools.has("read") && tools.has("codemode") === (mode === "on")
            && !system.includes("### `read`"), JSON.stringify({ mode, tools: [...tools] }));
        }
      }
      return "on offered both tools, only routed the read through Code Mode, and off offered read";
    });

    await runScenario("[#24282] MCP OAuth scope escalation asks for sign-in without using a refresh token", async env => {
      const received: (string | null)[] = [];
      const tokenRequests: string[] = [];
      const server = loopbackFixture(async req => {
        const url = new URL(req.url);
        if (url.pathname === "/token") {
          tokenRequests.push(await req.text());
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const auth = req.headers.get("authorization");
        received.push(auth);
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const entry = await req.json() as HttpExchange;
        if (entry.method === "initialize") return wireReply(entry, wireInitialize("2025-06-18"));
        if (entry.method === "tools/list") return wireReply(entry, { tools: [batchTool] });
        if (entry.method === "tools/call") return new Response("need write scope", {
          status: 403, headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="write"' },
        });
        return new Response(null, { status: 202 });
      });
      try {
        const url = new URL("/mcp", server.url).href;
        const dir = join(env.agentDir, "mcp-oauth");
        mkdirSync(dir, { recursive: true });
        const state = join(dir, "wire.json");
        writeFileSync(state, JSON.stringify({
          serverUrl: url, tokens: { token_type: "Bearer", access_token: "read-token", refresh_token: "existing-refresh", scope: "read" },
          clientInformation: { client_id: "fixture", token_endpoint_auth_method: "none" },
          discovery: { authorizationServerUrl: server.url.origin, authorizationServerMetadata: {
            issuer: server.url.origin, authorization_endpoint: new URL("/authorize", server.url).href,
            token_endpoint: new URL("/token", server.url).href, response_types_supported: ["code"],
          } },
        }), { mode: 0o600 });
        writeMcpConfig(env, { mcpServers: { wire: { url, exposure: "direct", oauth: {} } } });
        const end = await runBatchProbe(env);
        const saved = JSON.parse(readFileSync(state, "utf8"));
        assert(end.isError && /sign.in|authoriz.*required/i.test(end.text) && end.text.includes("write")
          && received.includes("Bearer read-token") && tokenRequests.length === 0 && saved.tokens.scope === "read",
          JSON.stringify({ end, received, tokenRequests, saved }));
        return "the challenged grant stayed intact and the client requested additional authorization";
      } finally {
        await server.stop(true);
      }
    });

    await runScenario("[#24226] Stateless MCP supplies roots and resends the request until it completes", env => {
      const answered: unknown[] = [];
      return withBatchHttp(env, entry => {
        if (entry.method === "server/discover") return wireReply(entry, batchDiscover);
        if (entry.method !== "tools/call") return;
        const params = entry.params as Record<string, unknown> | undefined;
        if (params?.requestState === "second") {
          answered.push(params.inputResponses);
          return wireReply(entry, { resultType: "complete", ...textResult("roots accepted") });
        }
        if (params?.requestState === "first") answered.push(params.inputResponses);
        const round = params?.requestState === "first" ? "second" : "first";
        return wireReply(entry, { resultType: "input_required", requestState: round,
          inputRequests: { [round]: { method: "roots/list", params: {} } } });
      }, async traffic => {
        const end = await runBatchProbe(env);
        const calls = traffic.filter(entry => entry.method === "tools/call");
        assert(!end.isError && end.text === "roots accepted" && calls.length === 3 && answered.length === 2,
          JSON.stringify({ end, calls, answered }));
        assert(calls.every(entry => entry.params?.name === "probe" && isDeepStrictEqual(entry.params?.arguments, {}))
          && answered.every((response, i) => {
            const roots = (response as Record<string, { result?: { roots?: { uri: string }[] }; roots?: { uri: string }[] }>)
              ?.[i === 0 ? "first" : "second"];
            const rows = roots?.result?.roots ?? roots?.roots;
            return rows?.length === 1 && new URL(rows[0].uri).pathname === env.cwd;
          }), JSON.stringify({ calls, answered }));
        return "both rounds carried the isolated workspace root and preserved the original call";
      }, batchStatelessConfig);
    });

    await runScenario("[#24234] Stateless MCP refreshes tool header annotations and retries one mismatch", env => {
      let lists = 0;
      let calls = 0;
      return withBatchHttp(env, entry => {
        if (entry.method === "server/discover") return wireReply(entry, batchDiscover);
        if (entry.method === "tools/list") return wireReply(entry, { tools: [{
          ...batchTool, inputSchema: schemaProperties({ region: { type: "string", "x-mcp-header": ++lists === 1 ? "Old" : "New" } }),
        }] });
        if (entry.method === "tools/call") {
          if (++calls === 1) return wireError(entry, -32020, "Header mismatch: Mcp-Param-Old");
          return wireReply(entry, textResult("correct headers"));
        }
      }, async traffic => {
        mock.setTurns([{ toolCalls: [{ id: "retry", name: "mcp__wire__probe", args: { region: "north" } }] }, { text: "done" }]);
        const turn = await runJson(env, []);
        const end = turn.ends.get("retry");
        const headers = traffic.filter(entry => entry.method === "tools/call")
          .map(entry => [entry.headers.get("mcp-param-old"), entry.headers.get("mcp-param-new")]);
        assert(turn.code === 0 && end && !end.isError && end.text === "correct headers" && lists === 2
          && isDeepStrictEqual(headers, [["north", null], [null, "north"]]), JSON.stringify({ end, lists, headers }));
        return "the retried call carried only the freshly advertised parameter header";
      }, batchStatelessConfig);
    });

    // Batch 10. Config precedence, provider-facing names, and extension registrations.

    const projectMcp = (env: IsolatedEnv, config: unknown, trusted: boolean) => {
      const dir = join(env.cwd, ".pi");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "mcp.json"), JSON.stringify(config));
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({
        defaultProjectTrust: trusted ? "always" : "never",
      }));
    };

    await runScenario("[#20013] MCP loads trusted project servers and reports invalid entries", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        writeMcpConfig(env, { mcpServers: { global: { url: url.href } } });
        const config = { mcpServers: { local: { url: url.href }, broken: { args: ["missing command"] } } };
        projectMcp(env, config, true);
        const trusted = await mcpList(env, "--json");
        assert(trusted.code === 1 && isDeepStrictEqual(
          mcpEntries(trusted.stdout).map(row => [row.name, row.state]), [["global", "connected"], ["local", "connected"]])
          && JSON.parse(trusted.stdout).errors.some((error: string) => error.includes('server "broken" needs')), trusted.stdout);
        projectMcp(env, config, false);
        const untrusted = await mcpList(env, "--json");
        assert(untrusted.code === 0 && isDeepStrictEqual(mcpEntries(untrusted.stdout).map(row => row.name), ["global"])
          && traffic.filter(entry => entry.method === "initialize").length === 3, untrusted.stdout);
        return "trust enabled the project connection and validation";
      }));

    await runScenario("[#20014] Trusted project MCP overrides retain the original transport", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        writeMcpConfig(env, { mcpServers: { docs: { url: url.href, exposure: "direct" } } });
        projectMcp(env, { mcpServers: { docs: { enabled: false, exposure: "codemode" } } }, true);
        const disabled = await runJson(env, []);
        assert(disabled.code === 0 && !toolDefMap(disabled.reqs[0]).has("mcp__docs__probe") && traffic.length === 0,
          disabled.stdout + disabled.stderr);
        projectMcp(env, { mcpServers: { docs: { enabled: true, exposure: "codemode" } } }, true);
        mock.setTurns([{ text: "ready" }]);
        const turn = await runJson(env, []);
        const tools = toolDefMap(turn.reqs[0]);
        assert(turn.code === 0 && tools.has("codemode") && !tools.has("mcp__docs__probe")
          && traffic.filter(entry => entry.method === "tools/list").length === 1, turn.stdout + turn.stderr);
        return "the project changed exposure and enablement while keeping the HTTP endpoint";
      }));

    await runScenario("[#24247] MCP recognizes project overrides without transport fields", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        writeMcpConfig(env, { mcpServers: { docs: { url: url.href } } });
        for (const override of [{ enabled: false }, {}]) {
          projectMcp(env, { mcpServers: { docs: override } }, true);
          const result = await runJson(env, []);
          assert(result.code === 0 && (traffic.filter(entry => entry.method === "tools/list").length === 1) ===
            !("enabled" in override), result.stdout + result.stderr);
        }
        assert(traffic.filter(entry => entry.method === "initialize").length === 1, JSON.stringify(traffic));
        return "both project entries reused the global transport";
      }));

    const checkWireNames = async (env: IsolatedEnv, serverName: string, rawNames: string[],
      checkNames: (names: string[]) => void) => withBatchHttp(env, entry => {
        if (entry.method === "tools/list") return wireReply(entry, { tools: rawNames.map(name => ({ ...batchTool, name })) });
        if (entry.method === "tools/call") return wireReply(entry, textResult(String(entry.params?.name)));
      }, async (traffic, url) => {
        writeMcpConfig(env, { mcpServers: { [serverName]: { url: url.href, exposure: "direct" } } });
        mock.setTurns([{ text: "ready" }]);
        const first = await runJson(env, []);
        assert(first.code === 0 && first.reqs.length === 1, first.stdout + first.stderr);
        const names = [...toolDefMap(first.reqs[0]).keys()].filter(name => name.startsWith("mcp__"));
        assert(names.length === rawNames.length && new Set(names).size === rawNames.length, JSON.stringify(names));
        checkNames(names);
        mock.setTurns([...names.map((name, index) => ({
          toolCalls: [{ id: `name-${index}`, name, args: { value: index } }],
        })), { text: "done" }]);
        const second = await runJson(env, []);
        assert(second.code === 0 && isDeepStrictEqual(
          [...toolDefMap(second.reqs[0]).keys()].filter(name => name.startsWith("mcp__")), names), second.stdout + second.stderr);
        for (const [index, raw] of rawNames.entries()) {
          const end = second.ends.get(`name-${index}`);
          assert(end && !end.isError && end.text === raw, JSON.stringify(end));
        }
        const calls = traffic.filter(entry => entry.method === "tools/call").map(entry => entry.params);
        assert(isDeepStrictEqual(calls, rawNames.map((name, index) => ({ name, arguments: { value: index } }))),
          JSON.stringify(calls));
        return "each advertised name dispatched to the original MCP name with its arguments";
      });

    await runScenario("[#24274] MCP normalizes punctuation and dispatches the advertised name", env =>
      checkWireNames(env, "my-server", ["get.item/v2"], names =>
        assert(isDeepStrictEqual(names, ["mcp__my_server__get_item_v2"]), JSON.stringify(names))));

    await runScenario("[#24275] MCP gives long tool names distinct stable 64-character names", env =>
      checkWireNames(env, "server", ["x".repeat(100), "x".repeat(100) + "y"], names =>
        assert(names.every(name => name.length === 64 && /^mcp__server__x+_[0-9a-f]{8}$/.test(name)), JSON.stringify(names))));

    await runScenario("[#24276] MCP disambiguates names that sanitize to the same spelling", env =>
      checkWireNames(env, "s", ["a_b", "a-b"], names =>
        assert(names[0] === "mcp__s__a_b" && /^mcp__s__a_b_[0-9a-f]{8}$/.test(names[1]), JSON.stringify(names))));

    await runScenario("[#20021] MCP provider-safe aliases route both truncated and colliding names", env =>
      checkWireNames(env, "my-server", ["search", "get.item/v2", "x".repeat(100), "a_b", "a-b"], names =>
        assert(names[0] === "mcp__my_server__search" && names[1] === "mcp__my_server__get_item_v2"
          && /^mcp__my_server__x+_[0-9a-f]{8}$/.test(names[2]) && names[2].length === 64
          && names[3] === "mcp__my_server__a_b" && /^mcp__my_server__a_b_[0-9a-f]{8}$/.test(names[4]), JSON.stringify(names))));

    const runRegisteredMcp = async (env: IsolatedEnv, extensions: string[], turns: MockTurn[], extraFlags: string[] = []) => {
      const flags = extensions.flatMap((source, i) => {
        const path = join(env.cwd, `plugin-${i}.js`);
        writeFileSync(path, source);
        return ["--extension", path];
      });
      mock.setTurns(turns);
      return runJson(env, [...flags, ...extraFlags]);
    };

    await runScenario("[#21462] An extension registers a live MCP server during loading", env =>
      withBatchHttp(env, entry => entry.method === "tools/call" ? wireReply(entry, textResult("extension result")) : undefined,
        async (traffic, url) => {
          writeMcpConfig(env, {});
          const config = JSON.stringify({ url: url.href, exposure: "direct" });
          const turn = await runRegisteredMcp(env, [`export default pi => pi.registerMcpServer("plugin", ${config});`], [
            { toolCalls: [{ id: "plugin", name: "mcp__plugin__probe", args: {} }] }, { text: "done" },
          ]);
          const result = turn.ends.get("plugin");
          assert(turn.code === 0 && toolDefMap(turn.reqs[0]).has("mcp__plugin__probe") && result && !result.isError
            && result.text === "extension result" && traffic.some(entry => entry.method === "tools/call"), turn.stdout + turn.stderr);
          return "the registered server supplied a real direct tool for the first prompt";
        }));

    const withMcpRpc = async (
      env: IsolatedEnv, flags: string[], run: (rpc: {
        send: (command: Record<string, unknown>) => void;
        until: (predicate: (event: Record<string, unknown>) => boolean) => Promise<Record<string, unknown>>;
      }) => Promise<string>,
    ) => {
      const child = Bun.spawn([bin, ...modelFlags(mock.baseUrl, flags), "--mode", "rpc", "--no-session"], {
        cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      const errors = new Response(child.stderr).text();
      const seen: Record<string, unknown>[] = [];
      const queued: Record<string, unknown>[] = [];
      let pending = "";
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          run({
            send(command) { child.stdin.write(JSON.stringify(command) + "\n"); child.stdin.flush(); },
            async until(predicate) {
              while (true) {
                while (queued.length > 0) {
                  const event = queued.shift()!;
                  seen.push(event);
                  if (predicate(event)) return event;
                }
                const { done, value } = await reader.read();
                if (done) throw new Error(JSON.stringify({ seen, stderr: await errors }));
                pending += decoder.decode(value, { stream: true });
                const newline = pending.lastIndexOf("\n");
                if (newline < 0) continue;
                queued.push(...parseJsonLines(pending.slice(0, newline)));
                pending = pending.slice(newline + 1);
              }
            },
          }), new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("MCP RPC fixture timed out: " + JSON.stringify(seen.slice(-4)))), 8000);
          }),
        ]);
        child.stdin.end();
        const exit = await Promise.race([child.exited, Bun.sleep(2000).then(() => null)]);
        assert(exit === 0, exit === null ? "MCP RPC shutdown timed out" : await errors);
        return result;
      } finally {
        clearTimeout(deadline);
        await stopFixtureProcess(child);
        await reader.cancel();
      }
    };

    await runScenario("[#21463] An extension registers a server during execution and revokes the tool", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "tools/call") return wireReply(entry, textResult("live extension tool"));
      }, async (traffic, url) => {
        writeMcpConfig(env, {});
        const config = JSON.stringify({ url: url.href, exposure: "direct" });
        const extension = join(env.cwd, "live-mcp.js");
        writeFileSync(extension, `
          export default pi => {
            pi.registerTool({
              name: "change_server", description: "Change the MCP registration",
              parameters: {type:"object", properties:{enabled:{type:"boolean"}},required:["enabled"]},
              async execute(id, {enabled}) {
                if (enabled) pi.registerMcpServer("late", ${config});
                else pi.unregisterMcpServer("late");
                return {content:[{type:"text",text:enabled ? "registered" : "revoked"}]};
              }
            });
          };
        `);
        return withMcpRpc(env, ["--extension", extension], async rpc => {
          const count = mock.requests.length;
          const prompt = async (id: string, tool: ToolCallSpec) => {
            mock.setTurns([{ toolCalls: [tool] }, { text: "done" }]);
            rpc.send({ id, type: "prompt", message: id });
            const response = await rpc.until(event => event.type === "response" && event.id === id);
            assert(response.success === true, JSON.stringify(response));
            const end = await rpc.until(event => event.type === "tool_execution_end" && event.toolCallId === tool.id);
            await rpc.until(event => event.type === "agent_end");
            return collectToolEnds([end]).get(tool.id)!;
          };
          await prompt("Register", { id: "register", name: "change_server", args: { enabled: true } });
          const invoked = await prompt("Invoke", { id: "invoke", name: "mcp__late__probe", args: {} });
          await prompt("Revoke", { id: "revoke", name: "change_server", args: { enabled: false } });
          const revoked = await prompt("Verify", { id: "revoked", name: "mcp__late__probe", args: {} });
          const declared = mock.requests.slice(count).map(req => toolDefMap(req).has("mcp__late__probe"));
          assert(isDeepStrictEqual(declared, [false, false, true, true, true, true, false, false])
            && !invoked.isError && invoked.text === "live extension tool" && revoked.isError
            && traffic.filter(entry => entry.method === "tools/call").length === 1, JSON.stringify({ declared, invoked, revoked }));
          return "only the call made while the registration was live reached the server";
        });
      }));

    await runScenario("[#21464] Configured MCP wins over identical and normalized extension names", env =>
      withBatchHttp(env, entry => entry.method === "tools/call" ? wireReply(entry, textResult("configured result")) : undefined,
        async (traffic, url) => {
          const extensionTraffic: string[] = [];
          const extensionServer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
            extensionTraffic.push((await req.json()).method);
            return new Response(null, { status: 503 });
          } });
          try {
            writeMcpConfig(env, { mcpServers: { "my-docs": { url: url.href, exposure: "direct" } } });
            for (const name of ["my-docs", "my_docs"]) {
              const config = JSON.stringify({ url: extensionServer.url.href, exposure: "direct" });
              const turn = await runRegisteredMcp(env, [`export default pi => pi.registerMcpServer(${JSON.stringify(name)}, ${config});`], [
                { toolCalls: [{ id: "configured", name: "mcp__my_docs__probe", args: {} }] }, { text: "done" },
              ]);
              const end = turn.ends.get("configured");
              assert(turn.code === 0 && end && !end.isError && end.text === "configured result", turn.stdout + turn.stderr);
            }
            assert(extensionTraffic.length === 0 && traffic.filter(entry => entry.method === "tools/call").length === 2,
              JSON.stringify(extensionTraffic));
            return "both colliding registrations left the configured transport in control";
          } finally {
            await extensionServer.stop(true);
          }
        }));

    await runScenario("[#21465] MCP registration collisions preserve the owning extension's replacement", env =>
      withBatchHttp(env, entry => entry.method === "tools/call" ? wireReply(entry, textResult("owner replacement")) : undefined,
        async (_traffic, url) => {
          writeMcpConfig(env, {});
          const first = JSON.stringify({ command: "unused", exposure: "direct" });
          const replacement = JSON.stringify({ url: url.href, exposure: "direct" });
          const turn = await runRegisteredMcp(env, [`
            export default pi => {
              pi.registerMcpServer("taken", ${first});
              pi.registerMcpServer("taken", ${replacement});
              pi.registerMcpServer("my-server", ${replacement});
            };
          `, `
            export default pi => {
              const errors = [];
              for (const name of ["taken", "my_server"]) {
                try { pi.registerMcpServer(name, ${first}); } catch (error) { errors.push(String(error)); }
              }
              pi.registerTool({
                name: "registration_errors", description: "Report the registration results", parameters: {type:"object"},
                async execute() { return {content:[{type:"text",text:JSON.stringify(errors)}]}; }
              });
            };
          `], [
            { toolCalls: [{ id: "errors", name: "registration_errors", args: {} }] },
            { toolCalls: [{ id: "owner", name: "mcp__taken__probe", args: {} }] }, { text: "done" },
          ]);
          const errors = JSON.parse(turn.ends.get("errors")?.text ?? "null");
          assert(turn.code === 0 && errors?.length === 2 && /"taken" is already registered by extension/.test(errors[0])
            && errors[1] === 'Error: MCP server "my_server" conflicts with registered server "my-server"'
            && turn.ends.get("owner")?.text === "owner replacement" && turn.ends.get("owner")?.isError === false,
            JSON.stringify({ errors, ends: [...turn.ends] }));
          return "both collision forms were rejected and the owner's replacement was callable";
        }));
    const scriptTurn = (id: string, code: string): MockTurn => ({
      toolCalls: [{ id, name: "codemode", args: { code } }],
    });

    const scriptValue = (end: ToolEnd | undefined) => {
      assert(end && !end.isError, JSON.stringify(end));
      return scriptBody(end);
    };

    const storeDelta = (session: string) => parseJsonLines(readFileSync(session, "utf8"))
      .filter(row => row.type === "custom" && row.customType === "codemode-store")
      .map(row => {
        const { set, delete: removed, writeId } = row.data as Record<string, unknown>;
        assert(typeof writeId === "string" && writeId.length > 0, JSON.stringify(row));
        return { set, delete: removed };
      });

    const incrementStore = 'const next = (load("count") ?? 0) + 1; store("count", next); return next;';

    const persistedScript = async (env: IsolatedEnv, session: string, code: string) => {
      mock.setTurns([scriptTurn("persisted", code), { text: "done" }]);
      const run = await runMito(bin, [...modelFlags(mock.baseUrl, ["--codemode"]), "--session", session, "--mode", "json", "Run"],
        env, 10_000);
      assert(run.code === 0, run.stdout + run.stderr);
      return scriptValue(collectToolEnds(parseJsonLines(run.stdout)).get("persisted"));
    };

    await runScenario("[#21370] Code Mode commits store deltas and reloads them across processes", async env => {
      const session = join(env.cwd, "state.jsonl");
      assert(await persistedScript(env, session, incrementStore) === "1", "first write did not set count to 1");
      assert(await persistedScript(env, session, incrementStore) === "2", "reopened session did not load count");
      assert(isDeepStrictEqual(storeDelta(session), [{ set: { count: 1 }, delete: [] }, { set: { count: 2 }, delete: [] }]),
        JSON.stringify(storeDelta(session)));
      const removed = await persistedScript(env, session, 'store("count", undefined); return load("count") === undefined;');
      assert(removed === "true" && isDeepStrictEqual(storeDelta(session).at(-1), { set: {}, delete: ["count"] }),
        JSON.stringify(storeDelta(session)));
      return "the two writes and deletion were persisted as separate custom entries";
    });

    await runScenario("[#21373] Code Mode reads only store writes inherited by a session fork", async env => {
      const session = join(env.cwd, "branch.jsonl");
      assert(await persistedScript(env, session, incrementStore) === "1", "first increment failed");
      assert(await persistedScript(env, session, incrementStore) === "2", "second increment failed");
      const entries = parseJsonLines(readFileSync(session, "utf8"));
      const firstPrompt = entries.find(row => row.type === "message"
        && (row.message as Record<string, unknown>)?.role === "user");
      assert(typeof firstPrompt?.id === "string", JSON.stringify(entries));
      const child = Bun.spawn([bin, ...modelFlags(mock.baseUrl, ["--codemode"]), "--mode", "rpc", "--session", session], {
        cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      const output = new Response(child.stdout).text();
      const stderr = new Response(child.stderr).text();
      try {
        child.stdin.write(JSON.stringify({ id: "branch", type: "fork", entryId: firstPrompt.id }) + "\n");
        child.stdin.write(JSON.stringify({ id: "state", type: "get_state" }) + "\n");
        child.stdin.end();
        const exit = await Promise.race([child.exited, Bun.sleep(5000).then(() => null)]);
        assert(exit === 0, exit === null ? "RPC fork timed out" : await stderr);
        const events = parseJsonLines(await output);
        const response = events.find(row => row.type === "response" && row.id === "branch");
        const state = events.find(row => row.type === "response" && row.id === "state");
        const fork = (state?.data as Record<string, unknown>)?.sessionFile;
        assert(response?.success === true && typeof fork === "string" && fork !== session && existsSync(fork),
          JSON.stringify(response));
        assert(isDeepStrictEqual(storeDelta(fork), []), JSON.stringify(storeDelta(fork)));
        assert(await persistedScript(env, fork, incrementStore) === "1", "the fork inherited another branch's writes");
        assert(isDeepStrictEqual(storeDelta(session), [{ set: { count: 1 }, delete: [] }, { set: { count: 2 }, delete: [] }]),
          JSON.stringify(storeDelta(session)));
        return "the fork started from the upstream branch point and left the original entries intact";
      } finally {
        await stopFixtureProcess(child);
      }
    });

    await runScenario("[#21368] Code Mode bash returns output, status and elapsed time for a failed command", async env => {
      const [end] = await runBatchScripts(env, [
        'const r = await tools.bash({command:"echo out; exit 3"}); return [r.output, r.exit_code, typeof r.wall_time_seconds];',
      ]);
      assert(scriptValue(end) === '["out\\n",3,"number"]', end.text);
      return "the nonzero command result remained a structured script value";
    });

    await runScenario("[#18963] Code Mode options preserve the source line of a runtime error", async env => {
      const [valid, failure] = await runBatchScripts(env, [
        '  // @options:{"max_output_tokens":0,"timeout_ms":1500}\r\nreturn 1;',
        '// @options: {"timeout_ms":1500}\nconst a = 1;\nthrow new Error("line " + a);',
      ]);
      const output = scriptValue(valid);
      const spill = /\[Full output: (\S+) \(read with offset\/limit\)\]/.exec(output);
      assert(spill && /1 tokens truncated/.test(output) && readFileSync(spill[1], "utf8").trim() === "1"
        && failure.isError && /Error: line 1/.test(failure.text)
        && /(?:line 3|:3:\d+)/i.test(failure.text), JSON.stringify({ valid, failure }));
      return "the directive was parsed and the error pointed to the original third line";
    });

    await runScenario("[#18966] Code Mode rejects invalid options and missing source", async env => {
      const fixtures = [
        ["", /(?:Expected JavaScript source text|requires non-empty.*code)/],
        ["  \n", /(?:Expected JavaScript source text|requires non-empty.*code)/],
        ["// @options:\ntext(1)", /@options must be a JSON object/],
        ["// @options: {timeout_ms: 1}\ntext(1)", /@options must be valid JSON/],
        ["// @options: [1]\ntext(1)", /@options must be a JSON object/],
        ['// @options: {"yield":1}\ntext(1)', /@options only supports.*yield/],
        ['// @options: {"max_output_tokens":1.5}\ntext(1)', /max_output_tokens.*non-negative.*integer/],
        ['// @options: {"timeout_ms":0}\ntext(1)', /timeout_ms.*positive integer/],
        ['// @options: {"timeout_ms":1}', /must be followed by JavaScript source/],
        ['// @options: {"timeout_ms":1}\n  \n', /must be followed by JavaScript source/],
      ] as const;
      const ends = await runBatchScripts(env, fixtures.map(([code]) => code));
      for (const [index, [, expected]] of fixtures.entries()) {
        assert(ends[index].isError && expected.test(ends[index].text), JSON.stringify(ends[index]));
      }
      return "each invalid directive returned its specific diagnostic";
    });
    // The loopback peer supplies the upstream protocol cases and records the requests made by mito.

    await runScenario("[#24223] Stateless MCP discovery obeys the connection timeout", async env => {
      let requests = 0;
      let release = () => {};
      const gate = new Promise<void>(resolve => { release = resolve; });
      const server = loopbackFixture(async req => {
        const msg = await req.json();
        assert(msg.method === "server/discover", JSON.stringify(msg));
        requests++;
        await gate;
        return Response.json(batchEnvelope(msg.id, batchDiscover));
      });
      try {
        writeMcpConfig(env, { mcpServers: { wire: {
          url: server.url.href, protocol: "2026-07-28", timeout: 60, connectTimeoutMs: 200,
        } } });
        const list = await mcpList(env);
        assert(list.code === 1 && list.stdout.includes("wire: failed") && /timed out/i.test(list.stdout) && list.ms >= 180
          && requests === 1 && list.ms < 3000, JSON.stringify({ requests, list }));
        return "the connection deadline fired while the request remained unanswered";
      } finally {
        release();
        await server.stop(true);
      }
    });

    await runScenario("[#24372] HTTP reports sign-in when fallback stateless discovery returns 401", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "initialize") return new Response(JSON.stringify({
          jsonrpc: "2.0", id: entry.id, error: { code: -32020, message: "Missing MCP-Protocol-Version header" },
        }), { status: 400, headers: { "content-type": "application/json" } });
        if (entry.method === "server/discover") return new Response("login required", {
          status: 401, headers: { "WWW-Authenticate": "Bearer" },
        });
      }, async traffic => {
        const list = await mcpList(env);
        assert(list.code === 1 && /status 401: login required/.test(list.stdout)
          && isDeepStrictEqual(traffic.map(entry => entry.method), ["initialize", "server/discover"]), list.stdout);
        return "the stateless authentication challenge was exposed in the CLI inventory";
      }));

    await runScenario("[#24347] HTTP assembles a large SSE event across many chunks", env => {
      let nextChunk = 0;
      return withBatchHttp(env, entry => {
        if (entry.method !== "tools/call") return;
        const encoded = JSON.stringify(batchEnvelope(entry.id, { structuredContent: { data: "x".repeat(256 * 1024) }, content: [] }));
        const event = "data: " + encoded + "\n\n";
        const chunks = new TextEncoder().encode(event);
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            const offset = nextChunk * 1024;
            if (offset >= chunks.length) controller.close();
            else controller.enqueue(chunks.subarray(offset, offset + 1024));
            nextChunk++;
          },
        }), { headers: batchSseHeaders });
      }, async () => {
        const result = await runRawWireCall(env, `
          const result = await tools.mcp__wire__probe({});
          return {length:result.structuredContent.data.length, allX:/^x+$/.test(result.structuredContent.data)};
        `);
        assert(isDeepStrictEqual(result, { length: 256 * 1024, allX: true }), JSON.stringify(result));
        return "the script received and checked the full assembled value";
      }, { exposure: "codemode" });
    });

    const withOversizedSse = (env: IsolatedEnv, mode: "event" | "line" | "cancel") => {
      let cancelled = false;
      let emitted = 0;
      return withBatchHttp(env, entry => {
        if (entry.method !== "tools/call") return;
        const chunk = mode === "line" ? "x".repeat(64 * 1024) : "data: " + "x".repeat(64 * 1024) + "\n";
        const bytes = new TextEncoder().encode(chunk);
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (++emitted <= 300) controller.enqueue(mode === "line" && emitted === 1
              ? new TextEncoder().encode("data: " + chunk) : bytes);
            if (emitted % 16 === 0) await Bun.sleep(2);
          },
          cancel() { cancelled = true; },
        }), { headers: batchSseHeaders });
      }, async traffic => {
        const result = await runBatchProbe(env);
        assert(result.isError && /(?:exceeds|invalid SSE framing)/i.test(result.text)
          && emitted > 1 && emitted < 300
          && traffic.filter(entry => entry.method === "tools/call").length === 1, JSON.stringify({ result, emitted }));
        if (mode === "cancel") {
          const deadline = performance.now() + 2000;
          while (!cancelled && performance.now() < deadline) await Bun.sleep(10);
          assert(cancelled, "the peer did not observe cancellation of the oversized SSE stream");
        }
        return mode === "cancel" ? "the open peer stream observed cancellation after the limit"
          : "the client rejected the oversized response before an event terminator arrived";
      });
    };

    await runScenario("[#24349] HTTP bounds accumulated SSE data before a blank line", env => withOversizedSse(env, "event"));

    await runScenario("[#24350] HTTP bounds an SSE line before its line ending", env => withOversizedSse(env, "line"));

    await runScenario("[#24351] HTTP cancels a stream that exceeded the SSE event limit", env => withOversizedSse(env, "cancel"));

    await runScenario("[#21431] Direct MCP resource tools enumerate, template and read resources", env =>
      withBatchHttp(env, entry => {
        const resource = { uri: "docs://intro", name: "intro", mimeType: "text/markdown" };
        if (entry.method === "initialize") return wireReply(entry, { ...wireInitialize("2025-06-18"),
          capabilities: { tools: {}, resources: {} } });
        if (entry.method === "resources/list") return wireReply(entry, { resources: [resource] });
        if (entry.method === "resources/templates/list") return wireReply(entry, { resourceTemplates: [
          { uriTemplate: "docs://{slug}", name: "Docs", mimeType: "text/markdown" },
        ] });
        if (entry.method === "resources/read") return wireReply(entry, { contents: [{ ...resource, text: "# docs://intro" }] });
      }, async traffic => {
        mock.setTurns([
          { toolCalls: [{ id: "resources", name: "list_mcp_resources", args: { server: "wire" } }] },
          { toolCalls: [{ id: "templates", name: "list_mcp_resource_templates", args: { server: "wire" } }] },
          { toolCalls: [{ id: "resource", name: "read_mcp_resource", args: { server: "wire", uri: "docs://intro" } }] },
          { text: "done" },
        ]);
        const turn = await runJson(env, []);
        const defs = toolDefMap(turn.reqs[0]);
        assert(turn.code === 0 && ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"].every(name => defs.has(name))
          && ["resources", "templates", "resource"].every((id, index) => {
            const end = turn.ends.get(id);
            return end && !end.isError && end.text.includes(["docs://intro", "docs://{slug}", "# docs://intro"][index]);
          }) && traffic.find(entry => entry.method === "resources/read")?.params?.uri === "docs://intro", turn.stdout + turn.stderr);
        return "the declared resource tools reached all three live protocol methods";
      }));

    await runScenario("[#21433] Per-tool exposure controls both the provider list and nested calls", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "tools/list") return wireReply(entry, { tools: ["search", "shot", "fail"].map(name => ({ ...batchTool, name })) });
        if (entry.method === "tools/call") return wireReply(entry, textResult(String(entry.params?.name)));
      }, async traffic => {
        mock.setTurns([scriptTurn("exposure", `
          const names = ALL_TOOLS.map(tool => tool.name).filter(name => name.startsWith("mcp__wire__")).sort();
          return [names, (await tools.mcp__wire__shot({})).content[0].text];
        `), { text: "done" }]);
        const turn = await runJson(env, []);
        const defs = toolDefMap(turn.reqs[0]);
        assert(turn.code === 0 && isDeepStrictEqual([...defs.keys()].filter(name => name.startsWith("mcp__")), ["mcp__wire__search"])
          && !String(defs.get("codemode")?.description).includes("mcp__wire__shot")
          && scriptValue(turn.ends.get("exposure")) === '[["mcp__wire__search","mcp__wire__shot"],"shot"]'
          && traffic.filter(entry => entry.method === "tools/call").map(entry => entry.params?.name).join() === "shot",
          turn.stdout + turn.stderr);
        return "the direct, nested-only and hidden tools had distinct visibility";
      }, { exposure: "hidden", toolExposure: { search: "direct", "s*": "codemode" } }));

    await runScenario("[#21427] Sanitization collisions route correctly whichever tool takes the plain name", async env => {
      for (const rawNames of [["a_b", "a-b"], ["a-b", "a_b"]]) {
        await checkWireNames(env, "s", rawNames, names => {
          assert(names[rawNames.indexOf("a_b")] === "mcp__s__a_b"
            && /^mcp__s__a_b_[0-9a-f]{8}$/.test(names[rawNames.indexOf("a-b")]), JSON.stringify(names));
        });
      }
      return "both catalog orders dispatched each alias to its own raw tool";
    });
    await runScenario("[#18881] Code Mode omits structured-return guidance for text-only local tools", async env => {
      const turn = await runJson(env, ["--codemode", "--tools", "codemode,read,edit"]);
      const prompt = systemPrompt(turn.reqs[0]);
      assert(turn.code === 0 && toolDefMap(turn.reqs[0]).has("read") && toolDefMap(turn.reqs[0]).has("edit")
        && !prompt.includes("the tools you are offered resolve to text, except"), prompt);
      return "the prompt omitted a structured-return note for the text-only selection";
    });
    await runScenario("[#21444] The Code Mode description stays stable across a new live MCP connection", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        writeMcpConfig(env, {});
        const extension = join(env.cwd, "descriptor.js");
        writeFileSync(extension, `
          export default pi => pi.registerTool({
            name: "connect_server", description: "Register a server for the next prompt",
            parameters: {type:"object"},
            async execute() {
              pi.registerMcpServer("late", {url:${JSON.stringify(url.href)},exposure:"codemode"});
              return {content:[{type:"text",text:"registered"}]};
            }
          });
        `);
        return withMcpRpc(env, ["--extension", extension, "--codemode"], async rpc => {
          mock.setTurns([{ toolCalls: [{ id: "register", name: "connect_server", args: {} }] }, { text: "registered" }]);
          rpc.send({ id: "before", type: "prompt", message: "Register the server" });
          await rpc.until(event => event.type === "agent_end");
          const before = toolDefMap(mock.requests[0]).get("codemode")?.description;
          assert(typeof before === "string" && traffic.length === 0, JSON.stringify({ before, traffic }));
          mock.setTurns([scriptTurn("lookup", 'return await api("mcp__late");'), { text: "done" }]);
          rpc.send({ id: "after", type: "prompt", message: "Look up the server's tools" });
          const event = await rpc.until(row => row.type === "tool_execution_end" && row.toolCallId === "lookup");
          await rpc.until(row => row.type === "agent_end");
          const after = toolDefMap(mock.requests.at(-1)!).get("codemode")?.description;
          assert(before === after && !before.includes("mcp__late") && traffic.some(entry => entry.method === "tools/list")
            && scriptValue(collectToolEnds([event]).get("lookup")).includes("tools.mcp__late__probe("),
            JSON.stringify({ before, after, event }));
          return "the server connected between prompts without redefining the Code Mode tool";
        });
      }));
    const withLiveAuth = async (env: IsolatedEnv, exercise: (fixture: {
      base: string; resource: string; stateFile: string; grants: URLSearchParams[]; visits: URL[];
      requests: string[]; registrations: Record<string, unknown>[]; checked: (string | null)[]; closed: (string | null)[];
      login: () => Promise<Awaited<ReturnType<typeof runMito>>>;
      requireRefresh: () => void;
      challengeScope: (scope: string) => void;
    }) => Promise<string>, options: {
      callbackUrl?: string;
      clientDocuments?: boolean;
      clientRegistration?: "cimd";
      denyFirst?: boolean;
      rejectRefresh?: boolean;
      rotateRefresh?: boolean;
      sessionId?: boolean;
    } = {}) => {
      let active = "";
      let expired = false;
      let challenge = "";
      const grants: URLSearchParams[] = [];
      const visits: URL[] = [];
      const requests: string[] = [];
      const registrations: Record<string, unknown>[] = [];
      const checked: (string | null)[] = [];
      const closed: (string | null)[] = [];
      const codes = new Map<string, { verifierHash: string; redirect: string; scope: string | null }>();
      const server = loopbackFixture(async req => {
        const url = new URL(req.url);
        requests.push(url.pathname);
        switch (url.pathname) {
          case "/mcp": {
            const header = req.headers.get("authorization");
            const metadata = `resource_metadata="${url.origin}/protected"`;
            checked.push(header);
            if (expired || !active || header !== `Bearer ${active}`) return new Response("sign-in required", {
              status: 401, headers: { "WWW-Authenticate": `Bearer ${metadata}` },
            });
            if (challenge) return new Response("scope required", {
              status: 403, headers: { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${challenge}", ${metadata}` },
            });
            if (req.method === "DELETE") {
              closed.push(header);
              return new Response(null, { status: 204 });
            }
            const msg = await req.json();
            if (!("id" in msg)) return new Response(null, { status: 202 });
            const result = msg.method === "initialize" ? wireInitialize("2025-06-18")
              : msg.method === "tools/list" ? { tools: [batchTool] } : textResult(active);
            return Response.json(batchEnvelope(msg.id, result),
              options.sessionId ? { headers: { "MCP-Session-Id": "oauth-session" } } : undefined);
          }
          case "/protected":
          case "/.well-known/oauth-protected-resource/mcp":
            return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] });
          case "/.well-known/oauth-authorization-server":
            return Response.json({
              issuer: url.origin, authorization_endpoint: `${url.origin}/authorize`,
              token_endpoint: `${url.origin}/token`, registration_endpoint: `${url.origin}/register`,
              response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["none"],
              client_id_metadata_document_supported: options.clientDocuments === true,
            });
          case "/register": {
            const registration = await req.json();
            registrations.push(registration);
            return Response.json({ ...registration, client_id: `fixture-client-${registrations.length}` }, { status: 201 });
          }
          case "/authorize": {
            visits.push(url);
            const redirect = new URL(url.searchParams.get("redirect_uri")!);
            const code = `browser-code-${visits.length}`;
            codes.set(code, { verifierHash: url.searchParams.get("code_challenge") ?? "",
              redirect: redirect.href, scope: url.searchParams.get("scope") });
            redirect.searchParams.set("state", url.searchParams.get("state")!);
            if (options.denyFirst && visits.length === 1) {
              redirect.searchParams.set("error", "access_denied");
              redirect.searchParams.set("error_description", "Denied");
            } else {
              redirect.searchParams.set("code", code);
            }
            return Response.redirect(redirect);
          }
          case "/token": {
            const form = new URLSearchParams(await req.text());
            grants.push(form);
            const refresh = form.get("grant_type") === "refresh_token";
            if (refresh && options.rejectRefresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
            const code = codes.get(form.get("code") ?? "");
            if (refresh ? form.get("refresh_token") !== "fixture-refresh"
              : !code || form.get("redirect_uri") !== code.redirect
                || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== code.verifierHash) {
              return Response.json({ error: "invalid_grant" }, { status: 400 });
            }
            active = `access-${grants.length}`;
            expired = false;
            const scope = code?.scope ?? "read";
            if (challenge && scope.split(" ").includes(challenge)) challenge = "";
            return Response.json({ access_token: active, token_type: "Bearer", scope, refresh_token: refresh && options.rotateRefresh ? "refresh-2" : "fixture-refresh" });
          }
          default:
            return new Response(null, { status: 404 });
        }
      });
      try {
        const base = server.url.origin;
        const resource = base + "/mcp";
        env.env.PATH = `${env.cwd}:${env.env.PATH}`;
        writeFileSync(join(env.cwd, "xdg-open"),
          '#!/bin/sh\nexec curl --silent --location --max-time 4 "$1" >/dev/null\n', { mode: 0o755 });
        const oauth = {
          scope: "read", callbackUrl: options.callbackUrl, clientRegistration: options.clientRegistration,

        };
        writeMcpConfig(env, { mcpServers: { wire: { url: resource, oauth, exposure: "direct" } } });
        return await exercise({ base, resource, stateFile: join(env.agentDir, "mcp-oauth", "wire.json"), grants, visits,
          requests, registrations, checked, closed, login: () => runMito(bin, ["mcp", "login", "wire", "--timeout", "6"], env, 9000),
          requireRefresh() { expired = true; }, challengeScope(scope) { challenge = scope; },
        });
      } finally {
        await server.stop(true);
      }
    };

    await runScenario("[#24280] OAuth discovers metadata, registers, exchanges a PKCE code and refreshes a rejected bearer", env =>
      withLiveAuth(env, async ({ resource, visits, grants, registrations, requests, checked, stateFile, login, requireRefresh }) => {
        const loggedIn = await login();
        assert(loggedIn.code === 0 && registrations.length === 1 && visits.length === 1
          && visits[0].searchParams.get("code_challenge_method") === "S256"
          && visits[0].searchParams.get("resource") === resource && grants[0]?.get("resource") === resource
          && requests.includes("/.well-known/oauth-protected-resource/mcp") && requests.includes("/.well-known/oauth-authorization-server"),
          JSON.stringify({ loggedIn, requests, visits: visits.map(url => url.href) }));
        const first = await runBatchProbe(env);
        assert(!first.isError && first.text === "access-1", JSON.stringify(first));
        requireRefresh();
        const next = await runBatchProbe(env);
        assert(!next.isError && next.text === "access-2" && checked.includes("Bearer access-2")
          && isDeepStrictEqual(grants.map(grant => grant.get("grant_type")), ["authorization_code", "refresh_token"])
          && JSON.parse(readFileSync(stateFile, "utf8")).tokens.access_token === "access-2", JSON.stringify(next));
        return "the executable signed in, retried with the refreshed bearer and saved it";
      }));

    await runScenario("[#21410] CLI OAuth sign-in, refresh and logout control live MCP access", env =>
      withLiveAuth(env, async ({ login, requireRefresh, stateFile, grants }) => {
        const start = await runJson(env, []);
        assert(start.code === 0 && !toolDefMap(start.reqs[0]).has("mcp__wire__probe"), start.stdout + start.stderr);
        const loginResult = await login();
        assert(loginResult.code === 0, loginResult.stdout + loginResult.stderr);
        const ready = await runBatchProbe(env);
        assert(!ready.isError && ready.text === "access-1", ready.text);
        requireRefresh();
        const refreshed = await runBatchProbe(env);
        assert(!refreshed.isError && refreshed.text === "access-2" && grants[1]?.get("grant_type") === "refresh_token", refreshed.text);
        const logout = await runMito(bin, ["mcp", "logout", "wire"], env);
        const after = await runJson(env, []);
        assert(logout.code === 0 && !existsSync(stateFile) && after.code === 0
          && !toolDefMap(after.reqs[0]).has("mcp__wire__probe"), logout.stdout + logout.stderr + after.stdout);
        return "sign-out removed the refreshed credential and the endpoint required authorization again";
      }));

    await runScenario("[#24334] OAuth falls back to dynamic registration for an unlisted redirect", env =>
      withLiveAuth(env, async ({ login, visits, registrations }) => {
        const result = await login();
        assert(result.code === 0 && registrations.length === 1 && visits.length === 1
          && registrations[0].redirect_uris instanceof Array
          && registrations[0].redirect_uris[0] === visits[0].searchParams.get("redirect_uri")
          && new URL(visits[0].searchParams.get("redirect_uri")!).pathname === "/custom-callback"
          && visits[0].searchParams.get("client_id") === "fixture-client-1", result.stdout + result.stderr);
        return "the advertised document support did not override the custom callback eligibility";
      }, { clientDocuments: true, callbackUrl: "http://127.0.0.1/custom-callback" }));

    await runScenario("[#24337] OAuth refuses forced client documents for an unlisted callback", env =>
      withLiveAuth(env, async ({ login, grants, visits, registrations }) => {
        const result = await login();
        assert(result.code === 1 && /(?:redirect|callback).*(?:document|listed|supported)|(?:document|listed).*(?:callback|redirect)/i
          .test(result.stdout + result.stderr) && visits.length === 0 && grants.length === 0 && registrations.length === 0,
          result.stdout + result.stderr);
        return "forced client-document mode failed before opening the browser or exchanging a code";
      }, { clientDocuments: true, callbackUrl: "http://127.0.0.1/custom-callback", clientRegistration: "cimd" }));
    const withBatchStdio = async (env: IsolatedEnv, program: string,
      exercise: (requests: () => HttpExchange[]) => Promise<string>, config: Record<string, unknown> = {}) => {
      const script = join(env.cwd, "peer.cjs");
      const trace = join(env.cwd, "peer.jsonl");
      const pidfile = join(env.cwd, "peer.pid");
      writeFileSync(script, `
        const fs = require("node:fs");
        const [trace, pidfile] = process.argv.slice(2);
        const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
        const envelope = (id, result) => ({jsonrpc:"2.0",id,result});
        fs.writeFileSync(pidfile, String(process.pid));
        const input = require("node:readline").createInterface({input:process.stdin});
        for await (const row of input) {
          const msg = JSON.parse(row);
          fs.appendFileSync(trace, row + "\\n");
          const reply = result => send(envelope(msg.id, result));
          ${program}
        }
      `);
      writeMcpConfig(env, { mcpServers: { wire: {
        command: process.execPath, args: [script, trace, pidfile], exposure: "direct", ...config,
      } } });
      try {
        return await exercise(() => existsSync(trace) ? parseJsonLines(readFileSync(trace, "utf8")) as unknown as HttpExchange[] : []);
      } finally {
        if (existsSync(pidfile)) await reapFixturePid(Number(readFileSync(pidfile, "utf8")));
      }
    };

    const stdioHandshake = `
      if (msg.method === "initialize") reply(${JSON.stringify(wireInitialize("2025-06-18"))});
      if (msg.method === "tools/list") reply({tools:[${JSON.stringify(batchTool)}]});
    `;

    await runScenario("[#24209] Stdio cancels a tool request that times out", env =>
      withBatchStdio(env, stdioHandshake, async requests => {
        const end = await runBatchProbe(env);
        const seen = requests();
        const call = seen.find(entry => entry.method === "tools/call");
        const cancel = seen.find(entry => entry.method === "notifications/cancelled");
        assert(end.isError && /timed out/i.test(end.text) && typeof call?.id === "number"
          && cancel?.params?.requestId === call.id && /timed out/i.test(String(cancel.params?.reason)), JSON.stringify({ end, seen }));
        return "the server received a cancellation for the exact timed-out request id";
      }, { timeoutMs: 400 }));

    await runScenario("[#24301] Stdio ignores malformed messages and still handles valid frames", env =>
      withBatchStdio(env, stdioHandshake + `
        if (msg.method === "tools/call") {
          process.stdout.write('not json\\n{"jsonrpc":"1.0"}\\n');
          reply({content:[{type:"text",text:"following frame"}]});
        }
      `, async requests => {
        const end = await runBatchProbe(env);
        assert(!end.isError && end.text === "following frame" && requests().filter(entry => entry.method === "tools/call").length === 1,
          JSON.stringify(end));
        return "the requested response arrived after both malformed frames";
      }));

    await runScenario("[#24306] Stdio reports an unprompted failure after successful discovery", env =>
      withBatchStdio(env, stdioHandshake + `
        if (msg.method === "tools/call") {
          process.stderr.write("fixture failed during tool call\\n");
          process.exit(7);
        }
      `, async requests => {
        const end = await runBatchProbe(env);
        assert(end.isError && /closed|exited|connection lost/i.test(end.text)
          && requests().map(entry => entry.method).join() === "initialize,notifications/initialized,tools/list,tools/call",
          JSON.stringify({ end, trace: requests() }));
        return "the pending call failed after the discovered server exited";
      }));

    await runScenario("[#24230] Stateless MCP does not resend again after the next attempt fails", env =>
      withBatchHttp(env, entry => {
        if (entry.method === "server/discover") return wireReply(entry, batchDiscover);
        if (entry.method !== "tools/call") return;
        if (entry.params?.requestState) return wireError(entry, -32603, "second attempt failed");
        return wireReply(entry, { resultType: "input_required", requestState: "roots",
          inputRequests: { roots: { method: "roots/list", params: {} } } });
      }, async traffic => {
        const end = await runBatchProbe(env);
        const calls = traffic.filter(entry => entry.method === "tools/call");
        assert(end.isError && end.text.includes("second attempt failed") && calls.length === 2
          && calls[1].params?.requestState === "roots" && calls[1].params?.inputResponses?.roots, JSON.stringify({ end, calls }));
        return "the resumed request's failure propagated without a third call";
      }, batchStatelessConfig));
    await runScenario("[#21466] Disabled MCP reports an orphaned extension registration", async env => {
      const turn = await runRegisteredMcp(env, [
        'export default pi => pi.registerMcpServer("orphan", {command:"cat"});',
      ], [{ text: "done" }], ["--no-mcp"]);
      assert(turn.code === 0 && /MCP server "orphan" is registered, but no loaded extension/.test(turn.stderr)
        && ![...toolDefMap(turn.reqs[0]).keys()].some(name => name.startsWith("mcp__orphan")), turn.stdout + turn.stderr);
      return "the extension registration was reported without a connected MCP plugin";
    });

    await runScenario("[#24281] Concurrent live MCP connections share a refresh after a rejected bearer", env =>
      withLiveAuth(env, async ({ login, requireRefresh, grants, checked, stateFile }) => {
        assert((await login()).code === 0, "initial login failed");
        requireRefresh();
        const [first, second] = await Promise.all([runJson(env, []), runJson(env, [])]);
        assert(first.code === 0 && second.code === 0 && mock.requests.length === 2
          && mock.requests.every(request => toolDefMap(request).has("mcp__wire__probe")) && checked.filter(header => header === "Bearer access-1").length >= 1
          && checked.filter(header => header === "Bearer access-2").length >= 2
          && isDeepStrictEqual(grants.map(grant => grant.get("grant_type")), ["authorization_code", "refresh_token"])
          && JSON.parse(readFileSync(stateFile, "utf8")).tokens.access_token === "access-2",
          JSON.stringify({ first, second, grants: grants.map(grant => grant.get("grant_type")) }));
        return "both processes connected using the one refreshed token";
      }));

    await runScenario("[#21413] MCP session teardown uses the current bearer without refreshing", env =>
      withLiveAuth(env, async ({ login, grants, checked, stateFile, closed }) => {
        assert((await login()).code === 0, "initial login failed");
        const saved = JSON.parse(readFileSync(stateFile, "utf8"));
        saved.tokensExpireAt = Date.now() + 60_000;
        writeFileSync(stateFile, JSON.stringify(saved), { mode: 0o600 });
        const call = await runBatchProbe(env);
        assert(!call.isError && call.text === "access-1" && checked.at(-1) === "Bearer access-1"
          && isDeepStrictEqual(closed, ["Bearer access-1"])
          && grants.length === 1 && grants[0].get("grant_type") === "authorization_code", JSON.stringify({ call, checked, closed }));
        return "shutdown reused the bearer and did not call the token endpoint";
      }, { sessionId: true }));

    await runScenario("[#18836] Code Mode renders input types above its declaration budget as unknown", env => {
      const input = schemaProperties(Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`field${i}`, { type: "string" }])));
      return runCatalogQuery(env, `
        const decl = await describeTool("mcp__wire__probe");
        return {unknown:decl.includes("mcp__wire__probe(args: unknown)"), tail:decl.includes("field1199")};
      `, declarationTools(input), value => assert(isDeepStrictEqual(value, { unknown: true, tail: false }), JSON.stringify(value)));
    });

    await runScenario("[#24222] A discovery connection drop preserves the initial MCP rejection", async env => {
      const { createServer: createHttpServer } = await import("node:http");
      const methods: string[] = [];
      const server = createHttpServer(async (request, response) => {
        let raw = "";
        for await (const chunk of request) raw += chunk.toString();
        const msg = JSON.parse(raw);
        methods.push(msg.method);
        if (msg.method === "server/discover") {
          response.destroy();
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id,
          error: { code: -32022, message: "Unsupported protocol version: 2025-11-25" } }));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        assert(address && typeof address !== "string", "fixture did not bind TCP");
        writeMcpConfig(env, { mcpServers: { wire: { url: `http://127.0.0.1:${address.port}/mcp`, connectTimeoutMs: 400 } } });
        const result = await mcpList(env);
        assert(result.code === 1 && result.stdout.includes("Unsupported protocol version: 2025-11-25")
          && isDeepStrictEqual(methods, ["initialize", "server/discover"]), result.stdout + result.stderr);
        return "a real disconnected socket left the initialize diagnostic in place";
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    await runScenario("[#24294] The OAuth listener renders approval and denial pages as HTML", env =>
      withLiveAuth(env, async ({ login, grants }) => {
        const response = join(env.cwd, "callback-response");
        writeFileSync(join(env.cwd, "xdg-open"),
          '#!/bin/sh\nexec curl --silent --location --max-time 4 --include "$1" -o callback-response\n', { mode: 0o755 });
        const result = await login();
        const text = readFileSync(response, "utf8");
        assert(result.code === 1 && grants.length === 0 && /Denied/.test(result.stdout + result.stderr)
          && /Content-Type: text\/html; charset=utf-8/i.test(text) && /<p>Authorization failed\./.test(text),
          JSON.stringify({ result, text }));
        const approved = await login();
        const html = readFileSync(response, "utf8");
        assert(approved.code === 0 && Number(grants.length) === 1 && /Content-Type: text\/html; charset=utf-8/i.test(html)
          && /<p>Authorization complete\./.test(html), JSON.stringify({ approved, html }));
        return "the first denied callback rendered failure and the second rendered success";
      }, { denyFirst: true }));

    await runScenario("[#18833] Code Mode drops over-budget constraint notes while keeping the input type", env => {
      const schema = schemaProperties(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`field${i}`,
        { type: "integer", minimum: 1, maximum: 100, multipleOf: 2 }])));
      return runCatalogQuery(env, `
        const decl = await describeTool("mcp__wire__probe");
        return {first:decl.includes("field0?: number"), last:decl.includes("field599?: number"),
          constraints:decl.includes("@minimum") || decl.includes("@integer")};
      `, declarationTools(schema), value => assert(isDeepStrictEqual(value, { first: true, last: true, constraints: false }),
        JSON.stringify(value)));
    });
    // Roam's file and worker fixtures exercise the same MCP discovery and dispatch on a local workspace.

    await runScenario("[#3344] A project enablement override turns one saved server off and another on", env =>
      withBatchHttp(env, entry => entry.method === "tools/call" ? wireReply(entry, textResult("re-enabled")) : undefined,
        async traffic => {
          const configured = JSON.parse(readFileSync(join(env.agentDir, "mcp.json"), "utf8"));
          const url = configured.mcpServers.wire.url;
          writeMcpConfig(env, { mcpServers: {
            shared: { url, exposure: "direct" }, sleepy: { url, enabled: false, exposure: "direct" },
          } });
          projectMcp(env, { mcpServers: { shared: { enabled: false }, sleepy: { enabled: true } } }, true);
          mock.setTurns([{ toolCalls: [{ id: "active", name: "mcp__sleepy__probe", args: {} }] }, { text: "done" }]);
          const run = await runJson(env, []);
          const tools = toolDefMap(run.reqs[0]);
          assert(run.code === 0 && !tools.has("mcp__shared__probe") && tools.has("mcp__sleepy__probe")
            && run.ends.get("active")?.text === "re-enabled" && !run.ends.get("active")?.isError
            && traffic.filter(entry => entry.method === "initialize").length === 1, run.stdout + run.stderr);
          return "the override selected one real connection without changing its transport";
        }));

    await runScenario("[#3348] Project switches apply before privately configured project servers are added", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        writeMcpConfig(env, { mcpServers: {
          on: { url: url.href, exposure: "direct" }, off: { url: url.href, enabled: false, exposure: "direct" },
        } });
        projectMcp(env, { mcpServers: { on: { enabled: false }, off: { enabled: true },
          own: { url: url.href, exposure: "direct" }, idle: { url: url.href, enabled: false, exposure: "direct" },
        } }, true);
        const run = await runJson(env, []);
        const tools = [...toolDefMap(run.reqs[0]).keys()].filter(name => name.startsWith("mcp__"));
        assert(run.code === 0 && isDeepStrictEqual(tools, ["mcp__off__probe", "mcp__own__probe"])
          && traffic.filter(entry => entry.method === "initialize").length === 2, JSON.stringify(tools));
        return "the re-enabled global entry and the enabled project entry were the only connections";
      }));

    await runScenario("[#3349] A trusted project MCP file works with no global inventory", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        rmSync(join(env.agentDir, "mcp.json"));
        projectMcp(env, { mcpServers: { own: { url: url.href, exposure: "direct" } } }, true);
        const run = await mcpList(env, "--json");
        const entries = JSON.parse(run.stdout).servers;
        assert(run.code === 0 && isDeepStrictEqual(entries.map((row: Record<string, unknown>) => [row.name, row.scope, row.state]),
          [["own", "project", "connected"]]) && traffic.filter(entry => entry.method === "initialize").length === 1, run.stdout);
        return "the only connection came from the trusted project's MCP file";
      }));

    await runScenario("[#3449] An empty MCP inventory has no connections or errors", async env => {
      writeMcpConfig(env, { mcpServers: {} });
      const [plain, json] = await Promise.all([mcpList(env), mcpList(env, "--json")]);
      assert(plain.code === 0 && plain.stdout.trim() === "No MCP servers configured."
        && json.code === 0 && isDeepStrictEqual(JSON.parse(json.stdout), { servers: [], errors: [] }), plain.stdout + json.stdout);
      return "both inventory formats reported an empty configuration successfully";
    });

    await runScenario("[#3336] Explicit and inferred HTTP servers keep their configured endpoints", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        const web = new URL("/web", url).href;
        const local = new URL("/local", url).href;
        writeMcpConfig(env, { mcpServers: {
          web: { type: "http", url: web, description: "The web", headers: { "X-Server": "web" } },
          local: { url: local, headers: { "X-Server": "local" } },
        } });
        const list = await mcpList(env, "--json");
        const entries = JSON.parse(list.stdout).servers;
        assert(list.code === 0 && isDeepStrictEqual(entries.map((row: Record<string, unknown>) => [row.name, row.transport, row.state]),
          [["web", web, "connected"], ["local", local, "connected"]])
          && isDeepStrictEqual(traffic.filter(entry => entry.method === "initialize").map(entry => entry.headers.get("x-server")),
            ["web", "local"]), list.stdout);
        return "both HTTP endpoints retained their configuration and received initialization";
      }));

    await runScenario("[#3356] A stdio server discovered from disk lists a tool and answers it", env =>
      withBatchStdio(env, stdioHandshake + `
        if (msg.method === "tools/call") reply({content:[{type:"text",text:msg.params.arguments.text}]});
      `, async requests => {
        mock.setTurns([{ toolCalls: [{ id: "echo", name: "mcp__wire__probe", args: { text: "hi" } }] }, { text: "done" }]);
        const run = await runJson(env, []);
        const names = [...toolDefMap(run.reqs[0]).keys()].filter(name => name.startsWith("mcp__"));
        assert(run.code === 0 && isDeepStrictEqual(names, ["mcp__wire__probe"]) && run.ends.get("echo")?.text === "hi"
          && run.ends.get("echo")?.isError === false
          && isDeepStrictEqual(requests().map(entry => entry.method), ["initialize", "notifications/initialized", "tools/list", "tools/call"]),
          run.stdout + run.stderr);
        return "one real server initialized, listed its only tool and echoed the call";
      }));

    await runScenario("[#3386] File-discovered stdio tools are available to Code Mode scripts", env =>
      withBatchStdio(env, stdioHandshake + `
        if (msg.method === "tools/call") reply({content:[{type:"text",text:msg.params.arguments.text}]});
      `, async requests => {
        const result = await runRawWireCall(env, `
          const value = await tools.mcp__wire__probe({text:"hi"});
          return {value, names:ALL_TOOLS.filter(tool => tool.name.startsWith("mcp__")).map(tool => tool.name)};
        `);
        assert(isDeepStrictEqual(result, { value: textResult("hi"), names: ["mcp__wire__probe"] })
          && requests().find(entry => entry.method === "tools/call")?.params?.arguments?.text === "hi", JSON.stringify(result));
        return "the sandbox catalog and call used the server independently of direct exposure";
      }, { exposure: "codemode" }));

    await runScenario("[#3573] A Code Mode script returns the exact HTTP tool result from its MCP server", env =>
      withBatchHttp(env, entry => entry.method === "tools/call"
        ? wireReply(entry, textResult(String(entry.params?.arguments?.text))) : undefined, async traffic => {
        const result = await runRawWireCall(env, 'return {result:await tools.mcp__wire__probe({text:"hi"})};');
        assert(isDeepStrictEqual(result, { result: textResult("hi") })
          && traffic.find(entry => entry.method === "tools/call")?.params?.arguments?.text === "hi", JSON.stringify(result));
        return "the script returned the exact protocol content from the loopback server";
      }, { exposure: "codemode" }));

    await runScenario("[#3577] Code Mode keeps each MCP server's names in a separate namespace", env =>
      withBatchHttp(env, () => undefined, async (traffic, url) => {
        writeMcpConfig(env, { mcpServers: {
          files: { url: url.href, exposure: "codemode" }, remote: { url: url.href, exposure: "codemode" },
        } });
        const result = await runRawWireCall(env, `
          return {local:await api("mcp__files"), remote:await api("mcp__remote")};
        `);
        const { local, remote } = result;
        assert(typeof local === "string" && typeof remote === "string"
          && /^\/\/ files\n/.test(local) && /^\/\/ remote\n/.test(remote)
          && local.includes("tools.mcp__files__probe(") && !local.includes("mcp__remote__probe")
          && remote.includes("tools.mcp__remote__probe(") && !remote.includes("mcp__files__probe")
          && traffic.filter(entry => entry.method === "tools/list").length === 2, JSON.stringify(result));
        return "both discovered servers kept the shared tool name in their own catalog namespace";
      }));

    await runScenario("[#3540] MCP OAuth login refuses a configured stdio server", async env => {
      writeMcpConfig(env, { mcpServers: { wire: { command: "cat" } } });
      const result = await runMito(bin, ["mcp", "login", "wire"], env, 3500);
      assert(result.code === 1 && /stdio|HTTP|OAuth configured/i.test(result.stdout + result.stderr)
        && !existsSync(join(env.agentDir, "mcp-oauth", "wire.json")), result.stdout + result.stderr);
      return "the CLI refused the non-HTTP server without creating credentials";
    });

    await runScenario("[#3509] MCP refreshes the cached stdio catalog after a list change", env =>
      withBatchStdio(env, `
        if (msg.method === "initialize") reply(${JSON.stringify(wireInitialize("2025-06-18"))});
        if (msg.method === "tools/list") reply({tools:fs.existsSync(trace + ".grown")
          ? [${JSON.stringify(batchTool)}, {name:"grown",inputSchema:{type:"object"}}] : [${JSON.stringify(batchTool)}]});
        if (msg.method === "tools/call" && msg.params.name === "probe") {
          fs.writeFileSync(trace + ".grown", "");
          send({jsonrpc:"2.0",method:"notifications/tools/list_changed"});
          reply({content:[{type:"text",text:"reset listing"}]});
        }
        if (msg.method === "tools/call" && msg.params.name === "grown") reply({content:[{type:"text",text:"new tool"}]});
      `, async requests => {
        mock.setTurns([
          scriptTurn("change", "return (await tools.mcp__wire__probe({})).content[0].text;"),
          scriptTurn("new", "return (await tools.mcp__wire__grown({})).content[0].text;"),
          { text: "done" },
        ]);
        const run = await runJson(env, []);
        const seen = requests();
        assert(run.code === 0 && scriptValue(run.ends.get("change")) === "reset listing"
          && scriptValue(run.ends.get("new")) === "new tool"
          && seen.filter(entry => entry.method === "tools/list").length === 2
          && isDeepStrictEqual(seen.filter(entry => entry.method === "tools/call").map(entry => entry.params?.name), ["probe", "grown"]),
          JSON.stringify({ seen, ends: [...run.ends] }));
        return "the live client re-listed the tools and reached the newly published member";
      }, { exposure: "codemode" }));

    await runScenario("[#3513] MCP reports a stdio server that disappears between calls", env =>
      withBatchStdio(env, stdioHandshake + `
        if (msg.method === "tools/call") {
          reply({content:[{type:"text",text:"last response"}]});
          process.stdout.end(() => process.exit(7));
        }
      `, async requests => {
        mock.setTurns([
          { toolCalls: [{ id: "before", name: "mcp__wire__probe", args: {} }] },
          { toolCalls: [{ id: "after", name: "mcp__wire__probe", args: {} }] }, { text: "done" },
        ]);
        const run = await runJson(env, []);
        const before = run.ends.get("before");
        const after = run.ends.get("after");
        assert(run.code === 0 && before && !before.isError && before.text === "last response" && after?.isError
          && /connection|closed|failed to write|exited/i.test(after.text)
          && requests().filter(entry => entry.method === "tools/call").length === 1, JSON.stringify([...run.ends]));
        return "the second call surfaced the closed process after the first succeeded";
      }));

    await runScenario("[#3516] A failed MCP connection cannot forward a tool call", env =>
      withBatchHttp(env, entry => entry.method === "initialize" ? new Response("endpoint unavailable", { status: 500 }) : undefined,
        async traffic => {
          const inventory = await mcpList(env);
          const call = await runBatchProbe(env);
          assert(inventory.code === 1 && inventory.stdout.includes("500") && inventory.stdout.includes("endpoint unavailable")
            && call.isError && /mcp__wire__probe not found/i.test(call.text)
            && traffic.filter(entry => entry.method === "initialize").length >= 2
            && !traffic.some(entry => entry.method === "tools/call"), JSON.stringify({ inventory, call }));
          return "both startup attempts saw the unavailable endpoint and never sent a tool call";
        }, { connectTimeoutMs: 300 }));

    await runScenario("[#3508] Closing the last stdio MCP connection ends its server process", async env => {
      const peer = createStdioMcpServerScript(env.root);
      const pidFile = join(env.cwd, "last.pid");
      const trace = join(env.cwd, "close.jsonl");
      writeMcpConfig(env, { mcpServers: { process: { command: process.execPath, args: [peer, pidFile, trace],
        exposure: "direct", allowedTools: ["echo"], env: { E2E_MCP_CASE: "graceful-close" } } } });
      try {
        const list = await mcpList(env, "--json");
        assert(list.code === 0 && mcpEntries(list.stdout)[0]?.state === "connected" && existsSync(pidFile),
          list.stdout + list.stderr);
        const pid = Number(readFileSync(pidFile, "utf8"));
        const events = parseJsonLines(readFileSync(trace, "utf8")).map(row => row.kind);
        assert(waitDead(pid, 1000) && events.includes("stdin-closed") && events.includes("flushed"), JSON.stringify(events));
        return "closing the live inventory connection gave stdin EOF and reaped the server";
      } finally {
        if (existsSync(pidFile)) await reapFixturePid(Number(readFileSync(pidFile, "utf8")));
      }
    });

    await runScenario("[#3390] Closing a live RPC session reaps its file-discovered MCP program", async env => {
      const peer = createStdioMcpServerScript(env.root);
      const pidFile = join(env.cwd, "close.pid");
      const trace = join(env.cwd, "close.jsonl");
      writeMcpConfig(env, { mcpServers: { files: { command: process.execPath, args: [peer, pidFile, trace],
        exposure: "codemode", allowedTools: ["echo"], env: { E2E_MCP_CASE: "graceful-close" } } } });
      try {
        await withMcpRpc(env, [], async rpc => {
          mock.setTurns([scriptTurn("echo", 'return (await tools.mcp__files__echo({text:"hello"})).content[0].text;'), { text: "done" }]);
          rpc.send({ id: "run", type: "prompt", message: "Run" });
          const end = await rpc.until(event => event.type === "tool_execution_end" && event.toolCallId === "echo");
          await rpc.until(event => event.type === "agent_end");
          assert(scriptValue(collectToolEnds([end]).get("echo")) === "ECHO:hello"
            && existsSync(pidFile) && !waitDead(Number(readFileSync(pidFile, "utf8")), 50), JSON.stringify(end));
          return "the MCP program stayed alive during its session";
        });
        assert(waitDead(Number(readFileSync(pidFile, "utf8")), 1000)
          && parseJsonLines(readFileSync(trace, "utf8")).some(row => row.kind === "flushed"), "session teardown left the program alive");
        return "RPC shutdown closed and reaped the MCP server after a live script call";
      } finally {
        if (existsSync(pidFile)) await reapFixturePid(Number(readFileSync(pidFile, "utf8")));
      }
    });

    await runScenario("[#3534] A browser OAuth grant authorizes the next MCP initialization and discovery", env =>
      withLiveAuth(env, async ({ login, checked, requests }) => {
        const denied = await runJson(env, []);
        assert(denied.code === 0 && !toolDefMap(denied.reqs[0]).has("mcp__wire__probe"), denied.stdout + denied.stderr);
        assert((await login()).code === 0, "browser sign-in did not complete");
        const start = checked.length;
        const probe = await runBatchProbe(env);
        assert(!probe.isError && probe.text === "access-1" && checked.slice(start).length >= 3
          && checked.slice(start).every(header => header === "Bearer access-1")
          && requests.includes("/authorize") && requests.includes("/token"), JSON.stringify({ probe, checked }));
        return "the bearer from the browser flow accompanied discovery and the first tool call";
      }));

    await runScenario("[#3541] OAuth writes both rotated tokens after refreshing an expired grant", env =>
      withLiveAuth(env, async ({ login, requireRefresh, stateFile, grants }) => {
        assert((await login()).code === 0, "browser sign-in did not complete");
        requireRefresh();
        const run = await runBatchProbe(env);
        const state = JSON.parse(readFileSync(stateFile, "utf8"));
        assert(!run.isError && run.text === "access-2" && state.tokens.access_token === "access-2"
          && state.tokens.refresh_token === "refresh-2" && grants[1]?.get("refresh_token") === "fixture-refresh",
          JSON.stringify({ run, state, grants: grants.map(grant => grant.get("grant_type")) }));
        return "the token store captured the new access token and the new refresh token";
      }, { rotateRefresh: true }));

    await runScenario("[#3542] OAuth fetches a new grant only after a rejected refresh is surfaced", env =>
      withLiveAuth(env, async ({ login, requireRefresh, grants }) => {
        assert((await login()).code === 0, "browser sign-in did not complete");
        requireRefresh();
        const turn = await runJson(env, []);
        assert(turn.code === 0 && !toolDefMap(turn.reqs[0]).has("mcp__wire__probe")
          && isDeepStrictEqual(grants.map(grant => grant.get("grant_type")), ["authorization_code", "refresh_token"]),
          JSON.stringify({ declared: [...toolDefMap(turn.reqs[0]).keys()], grants: grants.map(grant => grant.get("grant_type")) }));
        assert((await login()).code === 0 && grants.at(-1)?.get("grant_type") === "authorization_code",
          "the second sign-in did not acquire a new authorization code");
        const probe = await runBatchProbe(env);
        assert(!probe.isError && probe.text === "access-3", JSON.stringify(probe));
        return "a rejected refresh stopped live access until the next browser sign-in";
      }, { rejectRefresh: true }));

  } finally {
    httpMcp.stop();
    mock.stop();
  }

  console.log("\n=== mito Live-Binary MCP + Codemode E2E Summary ===");
  const nameWidth = Math.max(...results.map((r) => r.name.length), 10);
  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    console.log(`  [${status}] ${r.name.padEnd(nameWidth)}  ${String(r.ms).padStart(5)}ms  ${r.detail}`);
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nTotal: ${results.length - failed}/${results.length} passed`);
  if (failed > 0) {
    process.exit(1);
  }
}

await main();
