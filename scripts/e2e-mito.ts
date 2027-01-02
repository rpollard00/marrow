#!/usr/bin/env bun
/**
 * Black-box E2E test harness for the real compiled `mito` binary.
 *
 * Usage:
 *   bun scripts/e2e-mito.ts --bin /path/to/mito
 *   MITO_BIN=/path/to/mito bun scripts/e2e-mito.ts
 *
 * Safety:
 *   - Uses an isolated `mkdtempSync` HOME + PI_CODING_AGENT_DIR + cwd workspace.
 *   - Never touches the developer's home agent config directory.
 *   - Binds an ephemeral loopback HTTP server on 127.0.0.1:0 implementing the
 *     OpenAI-compatible `/v1/chat/completions` SSE streaming protocol.
 */

import { deepStrictEqual } from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

interface ExecFixtureResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
  truncated: boolean;
}

interface ToolCallSpec {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface MockTurn {
  textChunkSize?: number;
  text?: string;
  reasoning?: string;
  toolCalls?: ToolCallSpec[];
  /** Emit chunked SSE slowly so RPC abort can cancel mid-stream. */
  slowChunks?: number;
  slowDelayMs?: number;
  finishReason?: string;
  status?: number;
}

interface CapturedRequest {
  path: string;
  method: string;
  receivedAt: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  sseChunksSent: number;
  contentChunksSent: number;
}

interface ScenarioResult {
  name: string;
  passed: boolean;
  ms: number;
  detail: string;
}

const spillFilesToClean = new Set<string>();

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
      console.log("Usage: bun scripts/e2e-mito.ts --bin <path-to-mito> [--verbose]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!bin) {
    const candidates = [
      "/tmp/mito-live1",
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
    throw new Error(
      `Compiled mito binary not found: "${bin}". Pass --bin <path-to-compiled-mito>.`,
    );
  }
  return { bin: resolve(bin), verbose };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function sseLine(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function createMockOpenAIServer() {
  let queue: MockTurn[] = [];
  const requests: CapturedRequest[] = [];
  let inFlightCount = 0;
  let abortedCount = 0;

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

      const rawBody = await req.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<Record<string, unknown>>)
        : [];
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const captured: CapturedRequest = {
        path: url.pathname,
        method: req.method,
        receivedAt: performance.now(),
        headers,
        body,
        messages,
        sseChunksSent: 0,
        contentChunksSent: 0,
      };
      requests.push(captured);

      const turn = queue.shift() ?? { text: "mock default response" };
      if (turn.status) {
        return Response.json({ error: { message: "Server overloaded" } }, { status: turn.status });
      }
      const isStream = body.stream !== false;
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const finishReason =
        turn.finishReason ?? (turn.toolCalls && turn.toolCalls.length > 0 ? "tool_calls" : "stop");

      if (!isStream) {
        const message: Record<string, unknown> = {
          role: "assistant",
          content: turn.text ?? "",
        };
        if (turn.toolCalls && turn.toolCalls.length > 0) {
          message.tool_calls = turn.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          }));
        }
        return Response.json({
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 1,
          model,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }

      inFlightCount++;
      const signal = req.signal;
      let closed = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const onAbort = () => {
            abortedCount++;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          };
          signal.addEventListener("abort", onAbort, { once: true });

          const send = (obj: unknown) => {
            if (closed || signal.aborted) return false;
            try {
              controller.enqueue(sseLine(obj));
              captured.sseChunksSent++;
              return true;
            } catch {
              closed = true;
              return false;
            }
          };

          const baseChunk = (delta: Record<string, unknown>, fr: string | null = null) => ({
            id: "chatcmpl-mock",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason: fr }],
          });

          try {
            if (!send(baseChunk({ role: "assistant" }))) return;

            if (turn.reasoning) {
              if (!send(baseChunk({ reasoning_content: turn.reasoning }))) return;
            }

            if (turn.slowChunks && turn.slowChunks > 0) {
              const delay = turn.slowDelayMs ?? 120;
              for (let i = 0; i < turn.slowChunks; i++) {
                if (closed || signal.aborted) return;
                if (!send(baseChunk({ content: `chunk-${i} ` }))) return;
                captured.contentChunksSent++;
                await Bun.sleep(delay);
              }
            } else if (turn.text && turn.textChunkSize) {
              for (let offset = 0; offset < turn.text.length; offset += turn.textChunkSize) {
                if (!send(baseChunk({ content: turn.text.slice(offset, offset + turn.textChunkSize) }))) return;
                captured.contentChunksSent++;
              }
            } else if (turn.text) {
              const mid = Math.ceil(turn.text.length / 2);
              const parts =
                turn.text.length > 4
                  ? [turn.text.slice(0, mid), turn.text.slice(mid)]
                  : [turn.text];
              for (const part of parts) {
                if (!send(baseChunk({ content: part }))) return;
                captured.contentChunksSent++;
              }
            }

            if (turn.toolCalls && turn.toolCalls.length > 0) {
              for (let idx = 0; idx < turn.toolCalls.length; idx++) {
                const tc = turn.toolCalls[idx];
                const argJson = JSON.stringify(tc.args);
                if (
                  !send(
                    baseChunk({
                      tool_calls: [
                        {
                          index: idx,
                          id: tc.id,
                          type: "function",
                          function: { name: tc.name, arguments: "" },
                        },
                      ],
                    }),
                  )
                ) {
                  return;
                }
                if (
                  !send(
                    baseChunk({
                      tool_calls: [
                        {
                          index: idx,
                          function: { arguments: argJson },
                        },
                      ],
                    }),
                  )
                ) {
                  return;
                }
              }
            }

            if (
              !send({
                id: "chatcmpl-mock",
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
              })
            ) {
              return;
            }
            if (!closed && !signal.aborted) {
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              controller.close();
              closed = true;
            }
          } finally {
            signal.removeEventListener("abort", onAbort);
            inFlightCount--;
          }
        },
        cancel() {
          closed = true;
          abortedCount++;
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
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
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
  env: Record<string, string>;
  cleanup: () => void;
}

function createIsolatedEnv(baseUrl: string): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), "mito-e2e-"));
  const home = join(root, "home");
  // Construct config path dynamically instead of embedding a literal home agent path.
  const agentDir = join(home, [".pi", "agent"].join("/"));
  const cwd = join(root, "workspace");
  const sessionsDir = join(root, "sessions");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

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
    PI_SKIP_VERSION_CHECK: "1",
    PI_BUN_BIN: process.env.PI_BUN_BIN ?? process.execPath,
  };
  return {
    root,
    home,
    agentDir,
    cwd,
    sessionsDir,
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
  input?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    cwd: env.cwd,
    env: env.env,
    stdin: input === undefined ? "ignore" : new Blob([input]),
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

async function runLiveCommand(
  bin: string,
  args: string[],
  env: IsolatedEnv,
  input?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([bin, ...args], {
    cwd: env.cwd,
    env: env.env,
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).then(([code, stdout, stderr]) => ({ code, stdout, stderr })),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`mito timed out: ${args.join(" ")}`)), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(500)]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await child.exited;
  }
}

async function runTui(
  bin: string,
  args: string[],
  env: IsolatedEnv,
  steps: Array<[string, string, string?]>,
  signalFile?: string,
): Promise<{ pid: number; code: number; output: string }> {
  const driver = String.raw`
import errno, fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
steps = json.loads(sys.argv[1])
signal_file = sys.argv[2]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 28, 100, 0, 0))
child = subprocess.Popen(sys.argv[3:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
output = bytearray()
deadline = time.monotonic() + 15
try:
    while True:
        if time.monotonic() >= deadline:
            raise TimeoutError(f"PTY timed out, pending steps: {steps}, output: {bytes(output[-3000:])!r}")
        if not select.select([master], [], [], 0.1)[0]:
            continue
        try:
            data = os.read(master, 8192)
        except OSError as e:
            if e.errno != errno.EIO:
                raise
            break
        if not data:
            break
        output += data
        while steps and steps[0][0].encode() in output:
            _, keys, *after = steps.pop(0)
            if signal_file and not keys:
                with open(signal_file, "w"):
                    pass
            else:
                os.write(master, keys.encode())
            if after:
                time.sleep(0.15)
                os.write(master, after[0].encode())
    if steps:
        raise RuntimeError(f"PTY exited with pending steps: {steps}, output: {bytes(output[-3000:])!r}")
    print(json.dumps({"pid": child.pid, "code": child.wait(timeout=1), "output": output.decode(errors="replace")}))
finally:
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            pass
    if child.poll() is None:
        child.kill()
        child.wait()
    child.wait()
    os.close(master)
`;
  const proc = Bun.spawn(["python3", "-c", driver, JSON.stringify(steps), signalFile ?? "", bin, ...args], {
    cwd: env.cwd,
    env: env.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  assert(code === 0, stderr);
  return JSON.parse(stdout);
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") {
        out.push(obj as Record<string, unknown>);
      }
    } catch (err) {
      throw new Error(`Non-JSON line in stream: ${line} (${String(err)})`);
    }
  }
  return out;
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
          if (!matched) {
            this.lines.push(obj);
          }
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

  drainBuffered(): Array<Record<string, unknown>> {
    const out = this.lines.slice();
    this.lines.length = 0;
    return out;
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
    return this.waitFor(
      (ev) => ev.type === "response" && ev.id === id,
      `response id=${id}`,
      timeoutMs,
    );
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

function modelArgs(baseUrl: string, extra: string[] = []): string[] {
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
    "--no-mcp",
    ...extra,
  ];
}

function extractToolResultText(messages: Array<Record<string, unknown>>, toolCallId: string): string {
  for (const m of messages) {
    if (m.role === "tool" && m.tool_call_id === toolCallId) {
      if (typeof m.content === "string") return m.content;
      if (Array.isArray(m.content)) {
        return m.content
          .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
          .join("\n");
      }
    }
  }
  return "";
}

function collectToolExecutionEnds(events: Array<Record<string, unknown>>) {
  const map = new Map<string, { isError: boolean; text: string; toolName: string }>();
  for (const ev of events) {
    if (ev.type === "tool_execution_end") {
      const id = String(ev.toolCallId ?? "");
      const res = ev.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
      const text = (res?.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("\n");
      map.set(id, {
        isError: ev.isError === true,
        text,
        toolName: String(ev.toolName ?? ""),
      });
    }
  }
  return map;
}

async function main() {
  const { bin, verbose } = parseArgs(process.argv.slice(2));
  const mock = createMockOpenAIServer();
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

  try {
    await runScenario("Auth logout: requires exactly one provider", async (env) => {
      for (const args of [[], ["--api-key"], ["radius", "extra"]]) {
        const res = await runMito(bin, ["auth", "logout", ...args], env);
        assert(res.code === 1 && res.stdout === "" && res.stderr === "Usage: pi auth logout <provider>\n", JSON.stringify(res));
      }
      return "all three invalid invocations print usage";
    });

    const oauth = { type: "oauth", access: "access", refresh: "refresh", expires: Date.now() + 3_600_000 };
    for (const fixture of [
      { label: "removes an account login", provider: "radius", stored: { radius: oauth }, remaining: {},
        stdout: "Logged out of Radius." },
      { label: "removes an API key by name and keeps other credentials", provider: "OpenAI",
        stored: { openai: { type: "api_key", key: "sk-test" }, radius: { ...oauth, accountId: "account-fixture" } },
        remaining: { radius: { ...oauth, accountId: "account-fixture" } },
        stdout: "Removed stored API key for OpenAI. Environment variables and models.json config are unchanged." },
      { label: "succeeds repeatedly without stored credentials", provider: "radius", stored: {}, remaining: {}, repeat: true,
        stdout: "No stored credentials for Radius. Environment variables and models.json config are unchanged." },
      { label: "removes an unloaded provider by ID", provider: "extension-provider",
        stored: { "extension-provider": oauth }, remaining: {}, stdout: "Logged out of extension-provider." },
      { label: "reports credential removal failure", provider: "radius", stored: { radius: oauth },
        remaining: { radius: oauth }, storageFailure: true,
        stderr: /^Logout failed: .*auth\.json temp file\n$/ },
      { label: "reports synchronization failure after removal commits", provider: "radius",
        stored: { radius: oauth }, remaining: {}, syncFailure: true,
        stderr: /^Credentials removed for Radius, but local model state could not be synchronized: .*Malformed models-store\.json\n$/ },
      { label: "rejects an unknown provider and lists stored credentials", provider: "nope",
        stored: { radius: oauth }, remaining: { radius: oauth },
        stderr: /^Unknown provider "nope"\.\nStored credentials: radius\n$/ },
    ]) {
      await runScenario(`Auth logout: ${fixture.label}`, async (env) => {
        const authPath = join(env.agentDir, "auth.json");
        const modelsPath = join(env.agentDir, "models.json");
        const modelsBefore = readFileSync(modelsPath, "utf8");
        writeFileSync(authPath, JSON.stringify(fixture.stored), { mode: 0o600 });
        if (fixture.storageFailure) mkdirSync(authPath + ".tmp");
        if (fixture.syncFailure) writeFileSync(join(env.agentDir, "models-store.json"), "{broken");

        for (let i = 0; i < (fixture.repeat ? 2 : 1); i++) {
          const res = await runMito(bin, ["auth", "logout", fixture.provider], env);
          if (fixture.stderr) {
            assert(res.code === 1 && res.stdout === "" && fixture.stderr.test(res.stderr), JSON.stringify(res));
          } else {
            assert(res.code === 0 && res.stderr === "" && res.stdout === fixture.stdout + "\n", JSON.stringify(res));
          }
        }

        const stored = JSON.parse(readFileSync(authPath, "utf8"));
        assert(Object.keys(stored).length === Object.keys(fixture.remaining).length, "wrong number of credentials");
        for (const [provider, credential] of Object.entries(fixture.remaining)) {
          assert(stored[provider] && Object.keys(stored[provider]).length === Object.keys(credential).length
            && Object.entries(credential).every(([key, value]) => stored[provider][key] === value),
          `stored credential for ${provider} changed`);
        }
        assert(readFileSync(modelsPath, "utf8") === modelsBefore, "models.json changed");
        return "verified exit status, terminal output, and persisted credentials";
      });
    }

    const authCheck = ["auth", "check", "--provider", "openai", "--json"];
    for (const fixture of [
      { label: "stored key is ready", stored: { type: "api_key", key: "stored-key" }, code: 0, status: "ready" },
      { label: "environment key is ready", envKey: "env-key", code: 0, status: "ready" },
      { label: "stored key precedes environment", stored: { type: "api_key", key: "stored-key" }, envKey: "env-key", code: 0, status: "ready", credential: "stored-key" },
      { label: "stored environment reference resolves", stored: { type: "api_key", key: "$FIXTURE_KEY" }, code: 0, status: "ready", credential: "referenced-key" },
      { label: "unresolved stored reference is unavailable", stored: { type: "api_key", key: "$MISSING_AUTH_CHECK_KEY" }, code: 1, status: "not_ready", reason: "credentials_not_configured" },
      { label: "malformed storage is invalid", malformed: true, code: 2, status: "invalid", reason: "invalid_state" },
      { label: "missing credentials do not create storage", missingDir: true, code: 1, status: "not_ready", reason: "credentials_not_configured" },
      { label: "unknown provider is reported", provider: "not-installed", code: 1, status: "not_ready", reason: "provider_not_found" },
      { label: "qualified model resolves provider", model: "openai/gpt-5.5", envKey: "env-key", code: 0, status: "ready" },
      { label: "provider takes precedence over model", model: "bogus/not-found", provider: "openai", envKey: "env-key", code: 0, status: "ready" },
    ]) {
      await runScenario(`Auth check: ${fixture.label}`, async (env) => {
        const auth = join(env.agentDir, "auth.json");
        if (fixture.stored) writeFileSync(auth, JSON.stringify({ openai: fixture.stored }));
        if (fixture.malformed) writeFileSync(auth, "{invalid-json");
        if (fixture.envKey) env.env.OPENAI_API_KEY = fixture.envKey;
        env.env.FIXTURE_KEY = "referenced-key";
        if (fixture.missingDir) env.env.PI_CODING_AGENT_DIR = join(env.root, "missing-agent");
        const target = fixture.model
          ? ["--model", fixture.model, ...(fixture.provider ? ["--provider", fixture.provider] : [])]
          : ["--provider", fixture.provider ?? "openai"];
        const args = ["auth", "check", ...target, "--json", ...(fixture.credential ? ["--credentials"] : [])];
        const result = await runMito(bin, args, env);
        assert(result.code === fixture.code, JSON.stringify(result));
        const state = JSON.parse(result.stdout);
        assert(state.status === fixture.status && state.provider === (fixture.provider ?? "openai"), result.stdout);
        if (fixture.reason) assert(state.reason === fixture.reason, result.stdout);
        assert(state.credentials === fixture.credential, result.stdout);
        if (fixture.missingDir) assert(!existsSync(env.env.PI_CODING_AGENT_DIR), "auth check created its agent directory");
        return state.status;
      });
    }

    for (const action of ["check-no-refresh", "print-no-refresh", "refresh"] as const) {
      await runScenario(`Auth OAuth: ${action}`, async (env) => {
        const auth = join(env.agentDir, "auth.json");
        writeFileSync(auth, JSON.stringify({ "openai-codex": { type: "oauth", access: "old-token", refresh: "refresh-fixture", expires: Date.now() - 1000 } }));
        const bodies: URLSearchParams[] = [];
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          bodies.push(new URLSearchParams(await req.text()));
          return Response.json({ access_token: "new-token", refresh_token: "rotated", expires_in: 3600 });
        } });
        env.env.PI_OAUTH_TOKEN_URL = server.url.href;
        try {
          const flags = action === "print-no-refresh" ? ["print-bearer-token"] : ["check", "--json", "--credentials"];
          const result = await runMito(bin, ["auth", ...flags, "--provider", "openai-codex",
            ...(action === "refresh" ? [] : ["--no-refresh"])], env);
          if (action === "refresh") {
            assert(result.code === 0 && JSON.parse(result.stdout).credentials === "new-token", JSON.stringify(result));
            assert(bodies.length === 1 && bodies[0].get("refresh_token") === "refresh-fixture", "missing refresh exchange");
            assert(readFileSync(auth, "utf8").includes("rotated"), "refreshed token was not persisted");
          } else {
            assert(bodies.length === 0 && readFileSync(auth, "utf8").includes("old-token"), "refresh happened despite --no-refresh");
            if (action === "print-no-refresh") assert(result.code === 0 && result.stdout.trim() === "old-token", JSON.stringify(result));
            else assert(result.code === 0 && JSON.parse(result.stdout).status === "ready"
              && JSON.parse(result.stdout).credentials === "old-token", JSON.stringify(result));
          }
          return "verified refresh requests and stored credentials";
        } finally { server.stop(true); }
      });
    }

    await runScenario("Auth check: human-readable status", async (env) => {
      env.env.OPENAI_API_KEY = "test-secret";
      const result = await runMito(bin, authCheck.slice(0, -1), env);
      assert(result.code === 0 && result.stdout.trim() === "ready", JSON.stringify(result));
      return result.stdout.trim();
    });

    for (const [label, args, diagnostic] of [
      ["missing provider", [], "Usage:"],
      ["extra provider", ["openai", "openrouter"], "Usage:"],
      ["unknown option", ["openai", "--unknown"], "Usage:"],
      ["conflicting methods", ["openai", "--api-key", "--no-browser"], "--no-browser only applies"],
      ["unknown provider", ["not-installed"], "Unknown provider"],
      ["non-interactive terminal", ["openai"], "requires an interactive terminal"],
    ] as const) {
      await runScenario(`Auth login: ${label}`, async (env) => {
        const result = await runMito(bin, ["auth", "login", ...args], env);
        assert(result.code === 1 && result.stderr.includes(diagnostic), JSON.stringify(result));
        assert(!existsSync(join(env.agentDir, "auth.json")), "invalid login saved credentials");
        return diagnostic;
      });
    }

    await runScenario("Auth login: saves a prompted API key", async (env) => {
      const login = await runTui(bin, ["auth", "login", "openai", "--api-key"], env, [["API key:", "prompted-test-key\r"]]);
      const read = await runMito(bin, [...authCheck, "--credentials"], env);
      assert(login.code === 0 && !login.output.includes("prompted-test-key")
        && read.code === 0 && JSON.parse(read.stdout).credentials === "prompted-test-key", JSON.stringify(login));
      return "prompted key was readable by auth check";
    });

    for (const rejects of [false, true]) {
      await runScenario(`Auth login: browser callback ${rejects ? "exchange fails" : "commits provider credentials"}`, async env => {
        const authorize: URL[] = [];
        const exchanges: URLSearchParams[] = [];
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/authorize") {
            authorize.push(url);
            const callback = new URL(url.searchParams.get("redirect_uri")!);
            callback.searchParams.set("code", "browser-code");
            callback.searchParams.set("state", url.searchParams.get("state")!);
            return Response.redirect(callback);
          }
          exchanges.push(new URLSearchParams(await req.text()));
          if (rejects) return Response.json({ error: "invalid_grant" }, { status: 400 });
          return Response.json({ access_token: "browser-access", refresh_token: "browser-refresh", expires_in: 3600 });
        } });
        env.env.PI_OAUTH_AUTHORIZE_URL = new URL("/authorize", server.url).href;
        env.env.PI_OAUTH_TOKEN_URL = new URL("/token", server.url).href;
        env.env.PI_OAUTH_TIMEOUT_MS = "4000";
        writeFileSync(join(env.cwd, "xdg-open"), '#!/bin/sh\ncurl --silent --location --max-time 3 "$1" >/dev/null\n', { mode: 0o755 });
        env.env.PATH = `${env.cwd}:${env.env.PATH}`;
        try {
          const result = await runTui(bin, ["auth", "login", "google-ai-ultra"], env, []);
          assert(result.code === (rejects ? 1 : 0), result.output);
          assert(authorize.length === 1 && authorize[0].searchParams.get("code_challenge_method") === "S256", JSON.stringify(authorize));
          assert(exchanges.length === 1 && exchanges[0].get("code") === "browser-code" && exchanges[0].has("code_verifier"), "callback did not reach the exchange");
          const auth = join(env.agentDir, "auth.json");
          if (rejects) assert(!existsSync(auth), "rejected token exchange saved auth");
          else assert(JSON.parse(readFileSync(auth, "utf8"))["google-ai-ultra"].access === "browser-access", "missing browser credential");
          return "checked the real callback, exchange and credential write";
        } finally { server.stop(true); }
      });
    }

    for (const mode of ["terminal", "TUI confirmation", "TUI cancellation"] as const) {
      await runScenario(`Device code login: ${mode}`, async (env) => {
        const posts: URLSearchParams[] = [];
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
          const form = new URLSearchParams(await req.text());
          if (new URL(req.url).pathname === "/device") {
            return Response.json({ device_code: "private-device-code", user_code: "FIXT-TEST",
              verification_uri: new URL("/activate", req.url).href, interval: 1, expires_in: 10 });
          }
          posts.push(form);
          await Bun.sleep(700);
          if (mode === "TUI cancellation") return Response.json({ error: "authorization_pending" }, { status: 400 });
          return Response.json({ access_token: "device-token", refresh_token: "device-refresh", expires_in: 3600 });
        } });
        env.env.PI_OAUTH_DEVICE_CODE_URL = new URL("/device", server.url).href;
        env.env.PI_OAUTH_DEVICE_TOKEN_URL = new URL("/token", server.url).href;
        env.env.PI_OAUTH_TIMEOUT_MS = "4000";
        const browserLog = join(env.root, "browser");
        writeFileSync(join(env.cwd, "xdg-open"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$BROWSER_LOG"\n', { mode: 0o755 });
        env.env.PATH = `${env.cwd}:${env.env.PATH}`;
        env.env.BROWSER_LOG = browserLog;
        try {
          const tui = mode !== "terminal";
          const cancelled = mode === "TUI cancellation";
          const steps: Array<[string, string, string?]> = tui
            ? [["\x1b[?2004h", "/login\r"], ["Select provider to configure:", "kimi\r"],
              ["Enter code: FIXT-TEST", cancelled ? "\x1b" : "\r\r"],
              [cancelled ? "OAuth login cancelled" : "Signed in to Kimi", "\x04"]]
            : [];
          const login = await runTui(bin, tui ? modelArgs(mock.baseUrl, ["--offline", "--no-session"]) :
            ["auth", "login", "kimi-coding", "--no-browser"], env, steps);
          assert(login.code === 0 && login.output.includes("FIXT-TEST") && !login.output.includes("private-device-code"), login.output);
          const auth = join(env.agentDir, "auth.json");
          if (cancelled) {
            assert(!existsSync(auth) && !existsSync(browserLog), "cancelled login saved a credential or opened the browser");
          } else {
            assert(posts.length > 0 && posts[0].get("device_code") === "private-device-code", "device code was not polled");
            assert(JSON.parse(readFileSync(auth, "utf8"))["kimi-coding"].access === "device-token", "missing device credential");
            if (tui) assert(readFileSync(browserLog, "utf8").trim() === new URL("/activate", server.url).href, "confirmation did not open the browser exactly once");
            else assert(!existsSync(browserLog), "--no-browser opened the browser");
          }
          return "verified the real device grant, terminal interaction and auth storage";
        } finally { server.stop(true); }
      });
    }

    for (const [label, args, code, out, err, input] of [
      ["missing command", [], 1, "Usage:", "", undefined],
      ["help", ["--help"], 0, "Usage:", "", undefined],
      ["spawn failure", ["nonexistent-mito-fixture"], 1, "", "ENOENT", undefined],
      ["silent failure", ["/bin/sh", "-c", "exit 7"], 7, "", "", undefined],
      ["stdout", ["/bin/sh", "-c", "printf stdout"], 0, "stdout", "", undefined],
      ["stderr", ["/bin/sh", "-c", "printf stderr >&2"], 0, "", "stderr", undefined],
      ["stdin", ["/bin/cat"], 0, "raw input\n", "", "raw input\n"],
      ["signal exit", ["/bin/sh", "-c", "kill -TERM $$"], 143, "", "", undefined],
      ["literal command arguments", ["/bin/sh", "-c", 'printf "%s" "$1"', "_", "two words;$x"], 0, "two words;$x", "", undefined],
      ["UTF-8 through stdin", ["/bin/cat"], 0, "β 🤖\n", "", "β 🤖\n"],
    ] as const) {
      await runScenario(`Exec: ${label}`, async (env) => {
        const result = await runMito(bin, ["exec", ...args], env, 3000, input);
        assert(result.code === code && (out ? result.stdout.startsWith(out) : result.stdout === "")
          && (err ? result.stderr.includes(err) : result.stderr === ""), JSON.stringify(result));
        return `exit ${code}`;
      });
    }

    for (const fixture of [
      { label: "new release", version: "1.13.0", expected: "Update available", calls: 1 },
      { label: "equal precedence", version: "1.12.0+build.1", expected: "up to date", calls: 1 },
      { label: "older prerelease", version: "1.12.0-beta.20", expected: "up to date", calls: 1 },
      { label: "release notes and package name", version: "9.0.0", expected: "@fixture/pi: 9.0.0", notes: true, calls: 1 },
      { label: "explicit retry", version: "1.13.0", expected: "Update available", errors: 2, calls: 3 },
      { label: "rejects invalid release metadata", version: "\x1b[31munavailable\x1b[0m\x07", expected: "Invalid release version", calls: 3, code: 1 },
      { label: "server failure", version: "1.13.0", expected: "HTTP 503", errors: 3, calls: 3, code: 1 },
      { label: "offline environment", version: "1.13.0", expected: "Offline:", offline: true, calls: 0 },
      { label: "offline flag", version: "1.13.0", expected: "Offline:", flags: ["--offline"], calls: 0 },
      { label: "automatic skip", version: "1.13.0", expected: "", tui: true, calls: 0 },
      { label: "automatic single attempt", version: "1.13.0", expected: "", tui: true, automatic: true, errors: 1, calls: 1 },
    ]) {
      await runScenario(`Version check: ${fixture.label}`, async (env) => {
        const requests: Headers[] = [];
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
          requests.push(req.headers);
          if (requests.length <= (fixture.errors ?? 0)) return new Response(null, { status: 503 });
          return Response.json({ version: fixture.version, ...(fixture.notes ? { packageName: "\x1b[31m@fixture/pi\x1b[0m\r", note: "  Release \x1b]8;;https://example.invalid\x07notes\x1b]8;;\x07\x7f  " } : {}) });
        } });
        env.env.PI_VERSION_CHECK_URL = server.url.href;
        if (fixture.offline) env.env.PI_OFFLINE = "1";
        if (fixture.automatic) delete env.env.PI_SKIP_VERSION_CHECK;
        try {
          if (fixture.tui) {
            const tui = await runTui(bin, modelArgs(mock.baseUrl, ["--no-session"]), env, [["\x1b[?2004h", "\x04"]]);
            assert(tui.code === 0 && !tui.output.includes("Update available"), tui.output);
          } else {
            const res = await runMito(bin, [...(fixture.flags ?? []), "version-check"], env);
            assert(res.code === (fixture.code ?? 0) && (res.stdout + res.stderr).includes(fixture.expected), JSON.stringify(res));
            if (fixture.notes) assert(res.stdout.includes("\nRelease notes\n"), res.stdout);
            assert(!/[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(res.stdout + res.stderr), JSON.stringify(res));
          }
          assert(requests.length === fixture.calls, `expected ${fixture.calls} requests, got ${requests.length}`);
          assert(requests.every(h => h.get("accept") === "application/json" && h.get("user-agent")?.startsWith("pi/1.12.0 ")), "wrong version-check request headers");
          if (fixture.label === "rejects invalid release metadata") {
            env.env.PI_VERSION_CHECK_URL = "bad-url-\x1b[31mfixture\x07";
            const invalidUrl = await runMito(bin, ["version-check"], env);
            assert(invalidUrl.code === 1 && invalidUrl.stderr.includes("bad-url-fixture"), JSON.stringify(invalidUrl));
            assert(!/[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(invalidUrl.stderr), JSON.stringify(invalidUrl));
          }
          return `${requests.length} requests`;
        } finally { server.stop(true); }
      });
    }

    for (const [label, rules, visible] of [
      ["glob exclusion", ["-prompts/*.md", "+prompts/other.md"], false],
      ["file added after directory exclusion", ["-prompts", "+prompts/review.md", "+prompts/other.md"], true],
      ["directory excluded after file added", ["+prompts/review.md", "-prompts", "+prompts/other.md"], false],
    ] as const) {
      await runScenario(`Prompt templates: ${label}`, async (env) => {
        const dir = join(env.agentDir, "prompts");
        mkdirSync(dir);
        writeFileSync(join(dir, "review.md"), "REVIEW_EXPANDED");
        writeFileSync(join(dir, "other.md"), "OTHER_EXPANDED");
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ prompts: rules }));
        for (const [prompt, expected] of [["/review", visible ? "REVIEW_EXPANDED" : "/review"], ["/other", "OTHER_EXPANDED"]]) {
          mock.setTurns([{ text: "done" }]);
          const res = await runMito(bin, modelArgs(mock.baseUrl, ["--no-session", "-p", prompt]), env);
          assert(res.code === 0, res.stderr);
          const messages = JSON.stringify(mock.requests.at(-1)?.messages);
          assert(messages.includes(expected), messages);
        }
        return "ordered selectors controlled template expansion";
      });
    }

    for (const failed of [{ finishReason: "length", text: "Partial provider response" }, { status: 413 }]) {
      await runScenario(`Single-shot output preserves provider ${failed.finishReason ?? failed.status}`, async env => {
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({
          retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
        }));
        mock.setTurns([failed, { text: "Unexpected recovery request" }]);
        const result = await runMito(bin, modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "one turn"]), env);
        assert(mock.requests.length === 1 && !result.stdout.includes("Unexpected recovery request"), JSON.stringify(result));
        assert(result.stdout.includes(failed.text ?? "413") || result.stderr.includes("413"), JSON.stringify(result));
        return "the caller received the first provider outcome";
      });
    }

    await runScenario("Install accepts git+ssh sources in offline mode", async env => {
      const result = await runMito(bin, ["install", "git+ssh://git@127.0.0.1/fixture/pkg.git", "--offline"], env);
      assert(!result.stderr.includes("Invalid or unsafe git package source"), JSON.stringify(result));
      assert((result.stdout + result.stderr).toLowerCase().includes("offline"), JSON.stringify(result));
      return "the git+ssh source reached the offline installer";
    });

    await runScenario("Native subagent runs a configured child through the CLI tool dispatcher", async env => {
      const path = join(env.agentDir, "agents");
      mkdirSync(path);
      writeFileSync(join(path, "fixture.md"), "---\nname: fixture\ndescription: Fixture agent\nmodel: local/mock-model\n---\nYou are the fixture agent.\n");
      mock.setTurns([
        { toolCalls: [{ id: "child", name: "subagent", args: { agent: "fixture", task: "Verify child dispatch" } }] },
        { text: "Child completed" },
        { text: "Parent completed" },
      ]);
      const result = await runMito(bin, modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "--tools", "subagent", "parent prompt"]), env);
      const end = collectToolExecutionEnds(parseJsonLines(result.stdout)).get("child");
      assert(result.code === 0 && end && !end.isError && end.text.includes("Child completed"), JSON.stringify({ result, end }));
      assert(mock.requests.length === 3 && JSON.stringify(mock.requests[1].messages).includes("Verify child dispatch"), "child did not reach the mock provider");
      return "the parent received the real child output";
    });

    // 1. CLI flags: --version, --help, invalid flags
    await runScenario("1. CLI --version / --help / invalid flags", async (env) => {
      const v = await runMito(bin, ["--version"], env);
      assert(v.code === 0, `--version exited ${v.code}: ${v.stderr}`);
      assert(v.stdout.trim().length > 0 && v.stdout.includes("mito"), `unexpected version: ${v.stdout}`);

      const h = await runMito(bin, ["--help"], env);
      assert(h.code === 0, `--help exited ${h.code}: ${h.stderr}`);
      assert(h.stdout.includes("Usage:") && h.stdout.includes("--mode"), `help missing usage: ${h.stdout}`);

      const bad1 = await runMito(bin, ["--definitely-not-a-flag"], env);
      assert(bad1.code !== 0, `expected non-zero exit for unknown flag, got ${bad1.code}`);

      const bad2 = await runMito(bin, ["--mode", "bogus-mode"], env);
      assert(bad2.code !== 0, `expected non-zero exit for invalid --mode, got ${bad2.code}`);

      const bad3 = await runMito(bin, ["--model"], env);
      assert(bad3.code !== 0, `expected non-zero exit for missing --model value, got ${bad3.code}`);

      return `version="${v.stdout.trim()}", invalid exits=[${bad1.code},${bad2.code},${bad3.code}]`;
    });

    // 2. --print single-turn SSE streaming over loopback 127.0.0.1
    await runScenario("2. --print loopback SSE streaming", async (env) => {
      mock.setTurns([{ text: "Hello from loopback SSE server!" }]);
      const res = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--print", "--no-session", "Say hello"]),
        env,
      );
      assert(res.code === 0, `--print exited ${res.code}: stderr=${res.stderr}`);
      assert(
        res.stdout.includes("Hello from loopback SSE server!"),
        `missing streamed text in stdout: ${JSON.stringify(res.stdout)}`,
      );
      assert(mock.requests.length === 1, `expected 1 HTTP request, got ${mock.requests.length}`);
      const req0 = mock.requests[0];
      assert(req0.body.stream === true, `expected stream: true in request body, got ${JSON.stringify(req0.body.stream)}`);
      assert(
        req0.contentChunksSent >= 2 && req0.sseChunksSent >= 3,
        `expected multi-chunk SSE delivery, got contentChunksSent=${req0.contentChunksSent}, sseChunksSent=${req0.sseChunksSent}`,
      );
      return `1 req (stream=true, ${req0.contentChunksSent} content / ${req0.sseChunksSent} SSE chunks), stdout=${JSON.stringify(res.stdout.trim())}`;
    });

    // 3. --mode json structured event stream (with reasoning deltas + no leaked partial)
    await runScenario("3. --mode json structured events", async (env) => {
      mock.setTurns([{ reasoning: "thinking step", text: "JSON mode reply" }]);
      const res = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "Explain briefly"]),
        env,
      );
      assert(res.code === 0, `--mode json exited ${res.code}: stderr=${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const types = new Set(events.map((e) => String(e.type ?? "")));
      for (const reqType of [
        "session",
        "turn_start",
        "message_start",
        "message_update",
        "turn_end",
        "agent_end",
      ]) {
        assert(types.has(reqType), `missing event type "${reqType}" in: ${[...types].join(", ")}`);
      }
      const hasPartial = events.some((e) => {
        if (e.type !== "message_update") return false;
        const ame = e.assistantMessageEvent as Record<string, unknown> | undefined;
        return ame !== undefined && "partial" in ame;
      });
      assert(!hasPartial, "message_update leaked forbidden `partial` field");
      assert(res.stdout.includes("JSON mode reply"), "missing assistant text in JSON events");
      const thinkingDeltas = events
        .filter((e) => e.type === "message_update")
        .map((e) => e.assistantMessageEvent as Record<string, unknown> | undefined)
        .filter((ame) => {
          if (!ame) return false;
          const t = String(ame.type ?? "");
          return t === "thinking_delta" || t === "reasoning_delta";
        });
      const thinkingText = thinkingDeltas
        .map((ame) => (typeof ame?.delta === "string" ? ame.delta : ""))
        .join("");
      assert(
        thinkingDeltas.length > 0 && thinkingText === "thinking step",
        `expected thinking_delta/reasoning_delta with delta="thinking step", got: ${JSON.stringify(thinkingDeltas)}`,
      );
      return `${events.length} events, types=[${[...types].join(",")}], thinking=${JSON.stringify(thinkingText)}`;
    });

    // 4. Multi-turn real tool loop: write -> read -> edit -> grep -> find -> bash
    await runScenario("4. Multi-turn tools (write/read/edit/grep/find/bash)", async (env) => {
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_write",
              name: "write",
              args: { path: "src/hello.txt", content: "line one\nalpha marker\nline three\n" },
            },
          ],
        },
        {
          toolCalls: [
            { id: "tc_read", name: "read", args: { path: "src/hello.txt" } },
          ],
        },
        {
          toolCalls: [
            {
              id: "tc_edit",
              name: "edit",
              args: {
                path: "src/hello.txt",
                edits: [{ oldText: "alpha marker", newText: "beta UPDATED" }],
              },
            },
          ],
        },
        {
          toolCalls: [
            { id: "tc_grep", name: "grep", args: { pattern: "beta UPDATED", path: "src" } },
          ],
        },
        {
          toolCalls: [
            { id: "tc_find", name: "find", args: { pattern: "*.txt", path: "." } },
          ],
        },
        {
          toolCalls: [
            { id: "tc_bash", name: "bash", args: { command: "cat src/hello.txt | wc -l | tr -d ' '" } },
          ],
        },
        { text: "ALL_TOOLS_VERIFIED" },
      ]);

      const res = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "--tools", "all", "Run tools"]),
        env,
        30_000,
      );
      assert(res.code === 0, `tool loop exited ${res.code}: stderr=${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const types = new Set(events.map((e) => String(e.type ?? "")));
      assert(types.has("tool_execution_start"), "missing tool_execution_start");
      assert(types.has("tool_execution_end"), "missing tool_execution_end");
      assert(mock.requests.length === 7, `expected 7 LLM round-trips, got ${mock.requests.length}`);

      const ends = collectToolExecutionEnds(events);
      for (const id of ["tc_write", "tc_read", "tc_edit", "tc_grep", "tc_find", "tc_bash"]) {
        const end = ends.get(id);
        assert(end !== undefined, `missing tool_execution_end for ${id}`);
        assert(!end.isError, `tool ${id} (${end.toolName}) returned error: ${end.text}`);
      }
      assert(ends.get("tc_read")!.text.includes("alpha marker"), `read mismatch: ${ends.get("tc_read")!.text}`);
      assert(ends.get("tc_grep")!.text.includes("beta UPDATED"), `grep mismatch: ${ends.get("tc_grep")!.text}`);
      assert(ends.get("tc_find")!.text.includes("hello.txt"), `find mismatch: ${ends.get("tc_find")!.text}`);
      assert(ends.get("tc_bash")!.text.trim() === "3", `bash wc -l mismatch: ${ends.get("tc_bash")!.text}`);

      const onDisk = readFileSync(join(env.cwd, "src/hello.txt"), "utf8");
      assert(onDisk.includes("beta UPDATED"), `disk file not edited: ${onDisk}`);
      assert(res.stdout.includes("ALL_TOOLS_VERIFIED"), "missing final assistant message");

      // Also verify tool result made it back to mock server
      const lastReqMsgs = mock.requests[mock.requests.length - 1].messages;
      assert(
        extractToolResultText(lastReqMsgs, "tc_bash").trim() === "3",
        "mock server did not receive bash tool result in next turn",
      );
      return "6/6 tools executed live across 7 turns";
    });

    // 5. --mode rpc interactive JSON-RPC over stdin/stdout
    await runScenario("5. --mode rpc lifecycle + abort + thinking + new_session", async (env) => {
      const rpc = new RpcClient(
        bin,
        modelArgs(mock.baseUrl, ["--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        // Initial get_state
        rpc.send({ id: "s1", type: "get_state" });
        const s1 = await rpc.waitForResponse("s1");
        assert(s1.success === true, `get_state failed: ${JSON.stringify(s1)}`);

        // set_thinking_level
        rpc.send({ id: "t1", type: "set_thinking_level", level: "high" });
        const t1 = await rpc.waitForResponse("t1");
        assert(t1.success === true, `set_thinking_level failed: ${JSON.stringify(t1)}`);

        // Normal prompt turn
        mock.setTurns([{ text: "RPC_FIRST_REPLY" }]);
        rpc.send({ id: "p1", type: "prompt", message: "Say RPC_FIRST_REPLY" });
        const p1 = await rpc.waitForResponse("p1");
        assert(p1.success === true, `prompt failed: ${JSON.stringify(p1)}`);
        await rpc.waitFor(
          (ev) => ev.type === "agent_end" && ev.aborted === false,
          "agent_end after p1",
        );
        // Drain all turn-1 events so turn-2 waits cannot match stale buffered updates.
        const turn1Buffered = rpc.drainBuffered();
        assert(
          turn1Buffered.length === 0 || turn1Buffered.every((ev) => !JSON.stringify(ev).includes("chunk-0")),
          "unexpected turn-2 chunk seen before p2 was sent",
        );

        // Slow prompt + abort mid-stream specifically after turn-2's first streamed chunk arrives
        const t2Start = performance.now();
        mock.setTurns([{ slowChunks: 50, slowDelayMs: 120 }]);
        rpc.send({ id: "p2", type: "prompt", message: "Stream slowly" });
        const p2 = await rpc.waitForResponse("p2");
        assert(p2.success === true, `slow prompt failed: ${JSON.stringify(p2)}`);
        const firstT2Chunk = await rpc.waitFor(
          (ev) => ev.type === "message_update" && JSON.stringify(ev).includes("chunk-0"),
          "turn-2 message_update containing chunk-0",
        );
        assert(
          firstT2Chunk.type === "message_update" && JSON.stringify(firstT2Chunk).includes("chunk-0"),
          `unexpected turn-2 update event: ${JSON.stringify(firstT2Chunk)}`,
        );
        rpc.send({ id: "a1", type: "abort" });
        const a1 = await rpc.waitForResponse("a1");
        assert(a1.success === true, `abort failed: ${JSON.stringify(a1)}`);
        const abortedEnd = await rpc.waitFor(
          (ev) => ev.type === "agent_end" && ev.aborted === true,
          "agent_end(aborted=true)",
          10_000,
        );
        assert(abortedEnd.aborted === true, `expected aborted agent_end: ${JSON.stringify(abortedEnd)}`);
        const abortElapsedMs = Math.round(performance.now() - t2Start);
        assert(abortElapsedMs < 4000, `abort took too long (${abortElapsedMs}ms), may not have cancelled mid-stream`);
        assert(
          !JSON.stringify(abortedEnd).includes("chunk-49"),
          `aborted turn still completed final chunk-49: ${JSON.stringify(abortedEnd).slice(0, 300)}`,
        );

        // new_session
        rpc.send({ id: "n1", type: "new_session" });
        const n1 = await rpc.waitForResponse("n1");
        assert(n1.success === true, `new_session failed: ${JSON.stringify(n1)}`);

        const exitCode = await rpc.close();
        assert(exitCode === 0, `rpc exited ${exitCode}: stderr=${rpc.stderr}`);
        return `get_state, set_thinking_level, prompt, mid-stream abort (${abortElapsedMs}ms after chunk-0), new_session, clean exit`;
      } finally {
        await rpc.close().catch(() => {});
      }
    });

    await runScenario("RPC shutdown kills Bash descendants (#21239)", async (env) => {
      const rpc = new RpcClient(bin, modelArgs(mock.baseUrl, ["--mode", "rpc", "--no-session"]), env);
      const descendants: number[] = [];
      // An orphan killed by Mito can remain a zombie until the container reaps it.
      const isRunning = (pid: number) => {
        const path = `/proc/${pid}/stat`;
        try {
          const stat = readFileSync(path, "utf8");
          const state = stat[stat.lastIndexOf(")") + 2];
          return state !== "Z" && state !== "X";
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw err;
        }
      };
      try {
        rpc.send({
          id: "detached",
          type: "bash",
          command: "sleep 60 </dev/null >/dev/null 2>&1 & echo $!",
        });
        const completed = await rpc.waitForResponse("detached");
        const data = completed.data as { output: string; exitCode: number };
        assert(completed.success && data.exitCode === 0, JSON.stringify(completed));
        const pid = Number(data.output.trim());
        assert(Number.isSafeInteger(pid) && pid > 1, `invalid descendant PID: ${data.output}`);
        descendants.push(pid);
        assert(isRunning(pid), `descendant ${pid} should survive completion of the command`);

        rpc.send({
          id: "active",
          type: "bash",
          command: "exec >/dev/null 2>&1; sleep 60 & echo $! > active.pid; wait",
        });
        const pidFile = join(env.cwd, "active.pid");
        const readyDeadline = performance.now() + 5_000;
        let activePid = 0;
        while (performance.now() < readyDeadline) {
          if (existsSync(pidFile)) {
            activePid = Number(readFileSync(pidFile, "utf8").trim());
            if (Number.isSafeInteger(activePid) && activePid > 1) break;
          }
          await Bun.sleep(10);
        }
        assert(Number.isSafeInteger(activePid) && activePid > 1, "active Bash descendant did not start");
        descendants.push(activePid);
        assert(isRunning(activePid), `active descendant ${activePid} was not running before shutdown`);

        const exitCode = await rpc.close();
        assert(exitCode === 0, `rpc exited ${exitCode}: ${rpc.stderr}`);
        const deadline = performance.now() + 2_000;
        while (descendants.some(isRunning) && performance.now() < deadline) {
          await Bun.sleep(10);
        }
        assert(!descendants.some(isRunning), `RPC shutdown left a descendant running: ${descendants}`);
        return "RPC stdin EOF terminated descendants from both completed and active Bash commands";
      } finally {
        for (const pid of descendants) {
          try { process.kill(pid, "SIGKILL"); } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
          }
        }
        await rpc.close();
      }
    });

    // 6. Real session persistence & resume (--session and --continue)
    await runScenario("6. Session persistence & resume (--session + --continue)", async (env) => {
      const sessPath = join(env.sessionsDir, "explicit-session.jsonl");
      mock.setTurns([{ text: "Remembered token is COBALT-77." }]);
      const t1 = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--print", "--session", sessPath, "My token is COBALT-77."]),
        env,
      );
      assert(t1.code === 0, `turn 1 exited ${t1.code}: ${t1.stderr}`);
      assert(existsSync(sessPath), `session file was not created at ${sessPath}`);

      mock.setTurns([{ text: "Your token was COBALT-77." }]);
      const t2 = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--print", "--session", sessPath, "What was my token?"]),
        env,
      );
      assert(t2.code === 0, `turn 2 exited ${t2.code}: ${t2.stderr}`);
      assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
      const turn2Json = JSON.stringify(mock.requests[1].messages);
      assert(
        turn2Json.includes("COBALT-77"),
        `turn 2 request did not contain turn 1 history: ${turn2Json.slice(0, 400)}`,
      );

      // Now test default --session-dir + --continue
      const contDir = join(env.root, "cont-sessions");
      mkdirSync(contDir, { recursive: true });
      mock.reset();
      mock.setTurns([{ text: "Saved marker is AMBER-99." }]);
      const c1 = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--print", "--session-dir", contDir, "Marker is AMBER-99."]),
        env,
      );
      assert(c1.code === 0, `--continue turn 1 exited ${c1.code}: ${c1.stderr}`);
      mock.setTurns([{ text: "AMBER-99" }]);
      const c2 = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--print", "--session-dir", contDir, "--continue", "Repeat marker"]),
        env,
      );
      assert(c2.code === 0, `--continue turn 2 exited ${c2.code}: ${c2.stderr}`);
      const contJson = JSON.stringify(mock.requests[1].messages);
      assert(
        contJson.includes("AMBER-99"),
        `--continue turn 2 missing turn 1 history: ${contJson.slice(0, 400)}`,
      );
      return "--session and --continue both replayed turn-1 history";
    });

    // 7. Bash long-output spill-file persistence + RPC bash ANSI/UTF-8 sanitization (#21320)
    await runScenario("7. Bash spill-file persistence + RPC sanitization (#21320)", async (env) => {
      // 7a. Live bash tool call emitting > 50KB / 2500 lines
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "tc_big_bash",
              name: "bash",
              args: { command: "seq 1 2500 | awk '{printf \"LINE-%04d: abcdefghijklmnopqrstuvwxyz\\n\", $1}'" },
            },
          ],
        },
        { text: "SPILL_DONE" },
      ]);
      const res = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "--tools", "bash", "Run big bash"]),
        env,
      );
      assert(res.code === 0, `big bash exited ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const ends = collectToolExecutionEnds(events);
      const bashEnd = ends.get("tc_big_bash");
      assert(bashEnd !== undefined && !bashEnd.isError, `big bash failed: ${JSON.stringify(bashEnd)}`);
      assert(bashEnd.text.includes("LINE-2500:"), "truncated output missing tail line");
      assert(!bashEnd.text.includes("LINE-0001:"), "output was not truncated from head");
      const m = bashEnd.text.match(/Full output:\s*(\/tmp\/pi-bash-[A-Za-z0-9_.-]+\.log)/);
      assert(m !== null, `missing spill-file path in tool output: ${bashEnd.text.slice(-300)}`);
      const spillPath = m[1];
      spillFilesToClean.add(spillPath);
      assert(existsSync(spillPath), `spill file does not exist on disk: ${spillPath}`);
      const spillText = readFileSync(spillPath, "utf8");
      assert(spillText.includes("LINE-0001:"), "spill file missing first line");
      assert(spillText.includes("LINE-2500:"), "spill file missing last line");
      const spillLines = spillText.trimEnd().split("\n").length;
      assert(spillLines === 2500, `expected 2500 lines in spill file, got ${spillLines}`);

      // 7b. Live RPC bash command emitting > 50KB / 2500 lines + ANSI/OSC + incomplete UTF-8
      const rpc = new RpcClient(
        bin,
        modelArgs(mock.baseUrl, ["--mode", "rpc", "--no-session"]),
        env,
      );
      try {
        rpc.send({
          id: "b_big",
          type: "bash",
          command: "seq 1 2500 | awk '{printf \"RPC-%04d: 01234567890123456789\\n\", $1}'",
        });
        const bBig = await rpc.waitForResponse("b_big");
        assert(bBig.success === true, `rpc bash failed: ${JSON.stringify(bBig)}`);
        const bData = bBig.data as Record<string, unknown>;
        assert(bData.truncated === true, `expected truncated=true, got ${JSON.stringify(bData)}`);
        assert(
          typeof bData.fullOutputPath === "string" && bData.fullOutputPath.startsWith("/tmp/pi-bash-"),
          `rpc bash missing fullOutputPath: ${JSON.stringify(bData)}`,
        );
        const rpcSpill = bData.fullOutputPath as string;
        spillFilesToClean.add(rpcSpill);
        assert(existsSync(rpcSpill), `rpc spill file missing on disk: ${rpcSpill}`);
        const rpcSpillText = readFileSync(rpcSpill, "utf8");
        assert(rpcSpillText.includes("RPC-0001:") && rpcSpillText.includes("RPC-2500:"), "rpc spill incomplete");

        // Exact 3-chunk split OSC boundary across separate pipe reads (matching agent-session-bash-persistence.test.ts:379)
        rpc.send({
          id: "b_osc_split",
          type: "bash",
          command: "printf '\\033]99;hello'; sleep 0.15; printf ' world\\033'; sleep 0.15; printf '\\\\after'",
        });
        const bOscSplit = await rpc.waitForResponse("b_osc_split");
        assert(bOscSplit.success === true, `rpc split OSC bash failed: ${JSON.stringify(bOscSplit)}`);
        const oscSplitOut = String((bOscSplit.data as Record<string, unknown>).output ?? "");
        assert(
          oscSplitOut === "after",
          `unexpected split 3-chunk OSC output (leaked payload?): ${JSON.stringify(oscSplitOut)}`,
        );

        // ANSI + OSC + incomplete trailing UTF-8 byte (0xC3 from U+00E9) + CR/binary ctrl
        rpc.send({
          id: "b_ansi",
          type: "bash",
          command: "printf '\\033[31mERR\\033[0m:\\033]0;title\\033\\\\ok\\r\\001\\303'",
        });
        const bAnsi = await rpc.waitForResponse("b_ansi");
        assert(bAnsi.success === true, `rpc ansi bash failed: ${JSON.stringify(bAnsi)}`);
        const ansiOut = String((bAnsi.data as Record<string, unknown>).output ?? "");
        assert(ansiOut === "ERR:ok\uFFFD", `unexpected sanitized RPC bash output: ${JSON.stringify(ansiOut)}`);

        // Long unterminated OSC (>256 bytes) is not held back / dropped
        const longX = "x".repeat(300);
        rpc.send({
          id: "b_long_osc",
          type: "bash",
          command: `printf '\\033]${longX}'`,
        });
        const bLongOsc = await rpc.waitForResponse("b_long_osc");
        assert(bLongOsc.success === true, `rpc long osc failed: ${JSON.stringify(bLongOsc)}`);
        const longOscOut = String((bLongOsc.data as Record<string, unknown>).output ?? "");
        assert(longOscOut === `]${longX}`, `unexpected long unterminated OSC output len=${longOscOut.length}`);

        const exitCode = await rpc.close();
        assert(exitCode === 0, `rpc exited ${exitCode}`);
      } finally {
        await rpc.close().catch(() => {});
      }

      return `tool spill=2500 lines, rpc spill=2500 lines, 3-chunk split OSC="after", rpc ANSI/UTF-8 sanitized`;
    });

    // 8. read / grep / find / edit edge cases (#22064)
    await runScenario("8. read / grep / find / edit edge cases (#22064)", async (env) => {
      // Create test fixtures
      const lines2500 = Array.from({ length: 2500 }, (_, i) => `row-${i + 1}: payload`).join("\n") + "\n";
      writeFileSync(join(env.cwd, "big.txt"), lines2500, "utf8");
      writeFileSync(join(env.cwd, "utf8.txt"), "café naïve — 日本語 🚀\nsecond line\n", "utf8");
      writeFileSync(join(env.cwd, "bin.dat"), Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]));
      mkdirSync(join(env.cwd, "nested"), { recursive: true });
      writeFileSync(join(env.cwd, "nested", "hit.ts"), "export const NEEDLE = 42;\n", "utf8");
      writeFileSync(join(env.cwd, "nested", "other.md"), "no match here\n", "utf8");
      writeFileSync(join(env.cwd, "edit_dup.txt"), "dup\ndup\n", "utf8");
      writeFileSync(join(env.cwd, "edit_bom.txt"), "\uFEFFalpha\r\nbeta\r\n", "utf8");
      writeFileSync(join(env.cwd, "edit plain.txt"), "before\n", "utf8");

      mock.setTurns([
        {
          toolCalls: [
            { id: "r_slice", name: "read", args: { path: "big.txt", offset: 10, limit: 3 } },
            { id: "r_big", name: "read", args: { path: "big.txt" } },
            { id: "r_miss", name: "read", args: { path: "does-not-exist.txt" } },
            { id: "r_bin", name: "read", args: { path: "bin.dat" } },
            { id: "r_utf8", name: "read", args: { path: "utf8.txt" } },
            { id: "g_hit", name: "grep", args: { pattern: "NEEDLE", path: "nested" } },
            { id: "g_none", name: "grep", args: { pattern: "ZZZ_MISSING_ZZZ", path: "nested" } },
            { id: "g_miss", name: "grep", args: { pattern: "x", path: "no-such-dir" } },
            { id: "f_hit", name: "find", args: { pattern: "*.ts", path: "." } },
            { id: "f_miss", name: "find", args: { pattern: "*.ts", path: "no-such-dir" } },
            { id: "e_miss", name: "edit", args: { path: "no-such-edit.txt", edits: [{ oldText: "a", newText: "b" }] } },
            { id: "e_nomatch", name: "edit", args: { path: "edit_dup.txt", edits: [{ oldText: "missing", newText: "b" }] } },
            { id: "e_ambig", name: "edit", args: { path: "edit_dup.txt", edits: [{ oldText: "dup", newText: "one" }] } },
            { id: "e_noop", name: "edit", args: { path: "edit_dup.txt", edits: [{ oldText: "dup\ndup", newText: "dup\ndup" }] } },
            { id: "e_bom", name: "edit", args: { path: "edit_bom.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] } },
            { id: "e_nbsp", name: "edit", args: { path: "edit\u00A0plain.txt", edits: [{ oldText: "before", newText: "after" }] } },
          ],
        },
        { text: "EDGE_CASES_DONE" },
      ]);

      const res = await runMito(
        bin,
        modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "--tools", "read,grep,find,edit", "Edge cases"]),
        env,
      );
      assert(res.code === 0, `edge cases exited ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const ends = collectToolExecutionEnds(events);

      const rSlice = ends.get("r_slice")!;
      assert(!rSlice.isError && rSlice.text.includes("row-10:") && rSlice.text.includes("row-12:"), `r_slice bad: ${rSlice.text}`);
      assert(!rSlice.text.includes("row-13:") && rSlice.text.includes("offset=13"), `r_slice limit/notice bad: ${rSlice.text}`);

      const rBig = ends.get("r_big")!;
      assert(!rBig.isError && rBig.text.includes("row-1:") && rBig.text.includes("row-2000:"), "r_big missing expected range");
      assert(!rBig.text.includes("row-2001:") && rBig.text.includes("offset=2001"), `r_big truncation notice bad: ${rBig.text.slice(-200)}`);

      const rMiss = ends.get("r_miss")!;
      assert(rMiss.isError, `expected missing file error, got: ${JSON.stringify(rMiss)}`);

      const rBin = ends.get("r_bin")!;
      assert(!rBin.isError && rBin.text === "AB\u0000CD", `expected read to preserve the NUL byte, got: ${JSON.stringify(rBin)}`);

      const rUtf8 = ends.get("r_utf8")!;
      assert(!rUtf8.isError && rUtf8.text.includes("café naïve — 日本語 🚀"), `utf8 corrupted: ${rUtf8.text}`);

      const gHit = ends.get("g_hit")!;
      assert(!gHit.isError && gHit.text.includes("NEEDLE"), `grep hit bad: ${gHit.text}`);

      const gNone = ends.get("g_none")!;
      assert(!gNone.isError && gNone.text.includes("No matches"), `grep none bad: ${gNone.text}`);

      const gMiss = ends.get("g_miss")!;
      assert(gMiss.isError, `grep missing path should error: ${JSON.stringify(gMiss)}`);

      const fHit = ends.get("f_hit")!;
      assert(!fHit.isError && fHit.text.includes("hit.ts"), `find hit bad: ${fHit.text}`);

      const fMiss = ends.get("f_miss")!;
      assert(fMiss.isError, `find missing dir should error: ${JSON.stringify(fMiss)}`);

      const eMiss = ends.get("e_miss")!;
      assert(eMiss.isError, `edit missing file should error: ${JSON.stringify(eMiss)}`);

      const eNomatch = ends.get("e_nomatch")!;
      assert(eNomatch.isError, `edit no-match should error: ${JSON.stringify(eNomatch)}`);

      const eAmbig = ends.get("e_ambig")!;
      assert(eAmbig.isError, `edit ambiguous match should error: ${JSON.stringify(eAmbig)}`);

      const eNoop = ends.get("e_noop")!;
      assert(eNoop.isError, `edit noop should error: ${JSON.stringify(eNoop)}`);

      assert(readFileSync(join(env.cwd, "edit_dup.txt"), "utf8") === "dup\ndup\n", "failed edits mutated edit_dup.txt");

      const eBom = ends.get("e_bom")!;
      assert(!eBom.isError, `edit BOM+CRLF failed: ${JSON.stringify(eBom)}`);
      assert(
        readFileSync(join(env.cwd, "edit_bom.txt"), "utf8") === "\uFEFFALPHA\r\nbeta\r\n",
        `edit BOM+CRLF corrupted file: ${JSON.stringify(readFileSync(join(env.cwd, "edit_bom.txt"), "utf8"))}`,
      );

      const eNbsp = ends.get("e_nbsp")!;
      assert(!eNbsp.isError, `edit NBSP fallback failed: ${JSON.stringify(eNbsp)}`);
      assert(
        readFileSync(join(env.cwd, "edit plain.txt"), "utf8") === "after\n",
        "edit NBSP fallback did not update edit plain.txt",
      );

      return "16/16 read/grep/find/edit edge cases verified";
    });

    // 9. RPC compact customInstructions + persisted projected tokensBefore
    await runScenario("9. RPC compact customInstructions + exact tokensBefore", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-rpc.jsonl");
      const rpc = new RpcClient(
        bin,
        modelArgs(mock.baseUrl, ["--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        for (let i = 1; i <= 4; i++) {
          mock.setTurns([{ text: `REPLY-${i} ${"detail ".repeat(40)}` }]);
          rpc.send({ id: `cp${i}`, type: "prompt", message: `Turn ${i}: ${"context ".repeat(30)}` });
          const pr = await rpc.waitForResponse(`cp${i}`);
          assert(pr.success === true, `prompt ${i} failed: ${JSON.stringify(pr)}`);
          await rpc.waitFor((ev) => ev.type === "agent_end" && ev.aborted === false, `agent_end cp${i}`);
          rpc.drainBuffered();
        }
        const reqsBeforeCompact = mock.requests.length;
        mock.setTurns([{ text: "COMPACTED SUMMARY WITH FOCUS_MARKER_77" }]);
        rpc.send({
          id: "cmp1",
          type: "compact",
          keepTail: 2,
          customInstructions: "FOCUS_MARKER_77 preserve port numbers",
        });
        const cmpResp = await rpc.waitForResponse("cmp1");
        assert(cmpResp.success === true, `compact failed: ${JSON.stringify(cmpResp)}`);
        const data = (cmpResp.data ?? {}) as Record<string, unknown>;
        assert(typeof data.summary === "string" && data.summary.length > 0, `empty summary: ${JSON.stringify(cmpResp)}`);
        assert(typeof data.tokensBefore === "number" && data.tokensBefore > 0, `bad tokensBefore: ${JSON.stringify(cmpResp)}`);

        // Verify customInstructions reached the summarization LLM request
        const cmpReqs = mock.requests.slice(reqsBeforeCompact);
        assert(cmpReqs.length >= 1, "compact did not send LLM summarization request");
        const cmpBodyStr = JSON.stringify(cmpReqs[0].messages);
        assert(
          cmpBodyStr.includes("FOCUS_MARKER_77 preserve port numbers"),
          `customInstructions missing from compact request: ${cmpBodyStr.slice(0, 400)}`,
        );

        // Verify RPC tokensBefore matches the persisted compaction entry EXACTLY
        const lines = readFileSync(sessPath, "utf8").trim().split("\n").filter(Boolean);
        let persistedTokensBefore: number | undefined;
        let persistedFirstKept: string | undefined;
        for (let i = lines.length - 1; i >= 0; i--) {
          const entry = JSON.parse(lines[i]) as Record<string, unknown>;
          if (entry.type === "compaction") {
            persistedTokensBefore = entry.tokensBefore as number;
            persistedFirstKept = entry.firstKeptEntryId as string;
            break;
          }
        }
        assert(persistedTokensBefore !== undefined, "no compaction entry persisted in session JSONL");
        assert(
          data.tokensBefore === persistedTokensBefore,
          `RPC tokensBefore=${String(data.tokensBefore)} != persisted=${String(persistedTokensBefore)}`,
        );
        assert(
          data.firstKeptEntryId === persistedFirstKept,
          `RPC firstKeptEntryId=${String(data.firstKeptEntryId)} != persisted=${String(persistedFirstKept)}`,
        );

        const exitCode = await rpc.close();
        assert(exitCode === 0, `rpc exited ${exitCode}: ${rpc.stderr}`);
        return `customInstructions sent to LLM; tokensBefore=${String(data.tokensBefore)} matches persisted entry`;
      } finally {
        await rpc.close().catch(() => {});
      }
    });

    // 10. Scoped model (--models) expands dynamic !cmd and ${ENV} headers on wire
    await runScenario("10. Scoped model dynamic !cmd and $ENV header expansion", async (env) => {
      const modelsCfg = {
        providers: {
          scopedprov: {
            baseUrl: `${mock.baseUrl}/v1`,
            api: "openai-completions",
            apiKey: "dummy-scoped-key",
            headers: {
              "X-Env-Hdr": "${E2E_HDR_TOK}",
              "X-Cmd-Hdr": "!printf cmd-expanded-ok",
            },
            models: [
              { id: "sm-one", name: "Scoped One", reasoning: false, contextWindow: 128000, maxTokens: 4096 },
            ],
          },
        },
      };
      writeFileSync(join(env.agentDir, "models.json"), JSON.stringify(modelsCfg, null, 2), "utf8");
      mock.setTurns([{ text: "SCOPED_HDR_OK" }]);
      const res = await runMito(
        bin,
        ["--print", "--no-session", "--models", "scopedprov/sm-one", "ping"],
        {
          ...env,
          env: { ...env.env, E2E_HDR_TOK: "env-expanded-99" },
        },
      );
      assert(res.code === 0, `scoped model exit ${res.code}: ${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      const hdrs = mock.requests[0].headers;
      assert(
        hdrs["x-env-hdr"] === "env-expanded-99",
        `X-Env-Hdr not expanded on wire: ${JSON.stringify(hdrs)}`,
      );
      assert(
        hdrs["x-cmd-hdr"] === "cmd-expanded-ok",
        `X-Cmd-Hdr not expanded on wire: ${JSON.stringify(hdrs)}`,
      );
      return "X-Env-Hdr and X-Cmd-Hdr expanded on wire for --models scoped selection";
    });

    // 11. file:// and git:file:// package install
    await runScenario("11. mito install git:file:// and file:// local git repos", async (env) => {
      const repoDir = join(env.root, "local-git-pkg");
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(
        join(repoDir, "package.json"),
        JSON.stringify({ name: "local-git-pkg", version: "1.0.0" }, null, 2),
        "utf8",
      );
      const runGit = async (args: string[], cwd: string) => {
        const proc = Bun.spawn(["git", ...args], {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        const code = await proc.exited;
        if (code !== 0) {
          throw new Error(`git ${args.join(" ")} failed (${code}): ${await new Response(proc.stderr).text()}`);
        }
      };
      await runGit(["init", "-b", "main"], repoDir);
      await runGit(["add", "."], repoDir);
      await runGit(["commit", "-m", "init"], repoDir);

      const fileUrl = `file://${repoDir}`;
      const res1 = await runMito(bin, ["install", `git:${fileUrl}/`], env);
      assert(res1.code === 0, `install git:file:// failed (${res1.code}): ${res1.stderr}\n${res1.stdout}`);
      assert(res1.stdout.includes("Installed"), `unexpected install output: ${res1.stdout}`);

      const repoDir2 = join(env.root, "local-git-pkg2");
      mkdirSync(repoDir2, { recursive: true });
      writeFileSync(
        join(repoDir2, "package.json"),
        JSON.stringify({ name: "local-git-pkg2", version: "1.0.0" }, null, 2),
        "utf8",
      );
      await runGit(["init", "-b", "main"], repoDir2);
      await runGit(["add", "."], repoDir2);
      await runGit(["commit", "-m", "init"], repoDir2);
      const fileUrl2 = `file://${repoDir2}`;
      const res2 = await runMito(bin, ["install", `${fileUrl2}/`], env);
      assert(res2.code === 0, `install file:// failed (${res2.code}): ${res2.stderr}\n${res2.stdout}`);
      // Add a branch after the initial shallow clone, then reinstall at that branch.
      await runGit(["switch", "-c", "topic"], repoDir);
      writeFileSync(join(repoDir, "topic.txt"), "first topic commit");
      await runGit(["add", "topic.txt"], repoDir);
      await runGit(["commit", "-m", "add topic marker"], repoDir);
      await runGit(["switch", "main"], repoDir);
      const pinnedSource = `git:${fileUrl}/@topic`;
      const pinned = await runMito(bin, ["install", pinnedSource], env);
      assert(pinned.code === 0, `non-default branch reinstall failed (${pinned.code}): ${pinned.stderr}`);

      await runGit(["switch", "topic"], repoDir);
      writeFileSync(join(repoDir, "topic.txt"), "second topic commit");
      await runGit(["add", "topic.txt"], repoDir);
      await runGit(["commit", "-m", "update topic marker"], repoDir);
      await runGit(["switch", "main"], repoDir);
      const pinnedAgain = await runMito(bin, ["install", pinnedSource], env);
      assert(pinnedAgain.code === 0, `pinned branch refresh failed (${pinnedAgain.code}): ${pinnedAgain.stderr}`);
      const settingsText = readFileSync(join(env.agentDir, "settings.json"), "utf8");
      assert(settingsText.includes(`git:${fileUrl}@topic`), `settings.json missing git:file:// entry: ${settingsText}`);
      assert(settingsText.includes(`git:${fileUrl2}`), `settings.json missing canonicalized git:file:// entry for bare file://: ${settingsText}`);
      assert(!settingsText.includes("../"), `settings.json mangled file:// into relative path: ${settingsText}`);

      const bad = await runMito(bin, ["install", "file:///tmp/../../etc"], env);
      assert(bad.code !== 0, `unsafe file:// traversal should fail: ${bad.stdout}`);

      // Restart discovery: `mito list` must resolve BOTH installed file:// repos to existing directories.
      const listed = await runMito(bin, ["list"], env);
      assert(listed.code === 0, `mito list failed (${listed.code}): ${listed.stderr}\n${listed.stdout}`);
      for (const fu of [fileUrl, fileUrl2]) {
        const expectedSource = `git:${fu}`;
        const line = listed.stdout.split(/\r?\n/).find((l) => l.includes(expectedSource));
        assert(line !== undefined, `mito list missing ${expectedSource}: ${listed.stdout}`);
        const match = line.match(/\(([^)]+)\)\s*$/);
        assert(match !== null, `mito list did not resolve installed path for ${expectedSource}: ${line}`);
        const installedPath = match[1];
        assert(
          existsSync(installedPath) && existsSync(join(installedPath, "package.json")),
          `resolved installed path missing package.json for ${expectedSource}: ${installedPath}`,
        );
        if (fu === fileUrl) {
          assert(
            readFileSync(join(installedPath, "topic.txt"), "utf8") === "second topic commit",
            "reinstall did not check out the latest commit on the pinned branch",
          );
        }
      }
      return "trailing-slash Git URLs install and rediscover; the shallow clone refreshes its pinned branch";
    });
    for (const mode of ["text", "json", "rpc"] as const) {
      await runScenario(`First-request context transformation in ${mode} mode`, async (env) => {
        const ext = join(env.cwd, "context.mjs");
        writeFileSync(ext, `export default pi => pi.on("context", ev => ({
          messages: ev.messages.map(m => m.role === "user"
            ? { ...m, content: [{ type: "text", text: "CONTEXT_REPLACED" }] }
            : m)
        }));`);
        const args = modelArgs(mock.baseUrl, ["--mode", mode, "--no-session", "-e", ext]);
        if (mode === "rpc") {
          const rpc = new RpcClient(bin, args, env);
          try {
            rpc.send({ id: "context", type: "prompt", message: "ORIGINAL_PROMPT" });
            assert((await rpc.waitForResponse("context")).success === true, "RPC prompt failed");
            await rpc.waitFor(ev => ev.type === "agent_end", "context run completion");
          } finally {
            await rpc.close();
          }
        } else {
          const res = await runMito(bin, [...args, "-p", "ORIGINAL_PROMPT"], env);
          assert(res.code === 0, res.stderr);
        }
        const messages = JSON.stringify(mock.requests[0]?.messages ?? []);
        assert(messages.includes("CONTEXT_REPLACED") && !messages.includes("ORIGINAL_PROMPT"), messages);
        return "first provider request contained the transformed user message";
      });
    }

    for (const mode of ["text", "json", "rpc"] as const) {
      await runScenario(`Input extension handles or reports errors and transforms a ${mode} prompt`, async (env) => {
        const ext = join(env.cwd, "input.mjs");
        writeFileSync(ext, `export default pi => {
          pi.on("input", ev => {
            if (ev.text === "HANDLE_IT") return { action: "handled" };
            throw new Error("input hook threw");
          });
          pi.on("input", ev => ({ action: "transform", text: "INPUT_REPLACED:" + ev.source + ":" + ev.text }));
        };`);
        const args = modelArgs(mock.baseUrl, ["--mode", mode, "--no-session", "-e", ext]);
        if (mode === "rpc") {
          const rpc = new RpcClient(bin, args, env);
          try {
            rpc.send({ id: "handled", type: "prompt", message: "HANDLE_IT" });
            const handled = await rpc.waitForResponse("handled");
            assert(handled.success && (handled.data as Record<string, unknown>)?.disposition === "handled", JSON.stringify(handled));
            assert(mock.requests.length === 0, "handled prompt reached the model");
            rpc.send({ id: "rewrite", type: "prompt", message: "ORIGINAL_INPUT" });
            assert((await rpc.waitForResponse("rewrite")).success, rpc.stderr);
            const error = await rpc.waitFor(ev => ev.type === "extension_error", "input hook error");
            assert(error.event === "input" && error.extensionPath === ext && error.error === "input hook threw", JSON.stringify(error));
            await rpc.waitFor(ev => ev.type === "agent_settled", "rewritten prompt completion");
          } finally {
            await rpc.close();
          }
        } else {
          const handled = await runMito(bin, [...args, "-p", "HANDLE_IT"], env);
          assert(handled.code === 0 && mock.requests.length === 0, handled.stderr);
          const transformed = await runMito(bin, [...args, "-p", "ORIGINAL_INPUT"], env);
          assert(transformed.code === 0 && transformed.stderr.includes(`Extension error (${ext}): input hook threw`), transformed.stderr);
        }
        const [request, ...extraRequests] = mock.requests;
        const messages = JSON.stringify(request?.messages ?? []);
        const source = mode === "rpc" ? "rpc" : "interactive";
        assert(extraRequests.length === 0 && messages.includes(`"INPUT_REPLACED:${source}:ORIGINAL_INPUT"`), messages);
        return "the hook error was reported and the later handler transformed the prompt sent to the model";
      });
    }

    await runScenario("Assistant message_end replacement is emitted and persisted", async (env) => {
      const ext = join(env.cwd, "message-end.mjs");
      const session = join(env.cwd, "message-end.jsonl");
      writeFileSync(ext, `export default pi => pi.on("message_end", ({ message }) =>
        message.role === "assistant" ? {
          message: { ...message, content: [{ type: "text", text: "FINAL_REPLACEMENT" }] }
        } : undefined);`);
      mock.setTurns([{ text: "ORIGINAL_ASSISTANT" }]);
      const args = modelArgs(mock.baseUrl, ["--mode", "json", "--session", session, "-e", ext, "reply"]);
      const result = await runMito(bin, args, env);
      assert(result.code === 0, result.stderr);
      const events = parseJsonLines(result.stdout);
      const end = events.find(ev => ev.type === "message_end" && (ev.message as Record<string, unknown>)?.role === "assistant");
      assert(JSON.stringify(end)?.includes("FINAL_REPLACEMENT"), JSON.stringify(end));
      const stored = readFileSync(session, "utf8");
      assert(stored.includes("FINAL_REPLACEMENT") && !stored.includes("ORIGINAL_ASSISTANT"), stored);
      return "the replacement reached the message_end event and session JSONL";
    });

    await runScenario("Session-start user and custom messages enter the first request", async (env) => {
      const ext = join(env.cwd, "startup.mjs");
      writeFileSync(ext, `export default pi => pi.on("session_start", () => {
        pi.sendUserMessage([{type: "text", text: "STARTUP_USER_MARKER"}]);
        pi.sendMessage({ customType: "startup-fixture", content: "STARTUP_CUSTOM_MARKER", display: false });
      });`);
      const res = await runMito(bin, modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "-e", ext, "prompt"]), env);
      assert(res.code === 0, res.stderr);
      const messages = JSON.stringify(mock.requests[0]?.messages ?? []);
      assert(messages.includes("STARTUP_USER_MARKER") && messages.includes("STARTUP_CUSTOM_MARKER"), messages);
      return "startup collected both user and custom messages";
    });

    await runScenario("Before-agent-start returned message enters the provider context", async (env) => {
      const ext = join(env.cwd, "before.mjs");
      writeFileSync(ext, `export default pi => pi.on("before_agent_start", () => ({
        message: { customType: "before-fixture", content: [{type:"text", text:"BEFORE_AGENT_MARKER"}], display: false }
      }));`);
      const res = await runMito(bin, modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "-e", ext, "prompt"]), env);
      assert(res.code === 0, res.stderr);
      const messages = JSON.stringify(mock.requests[0]?.messages ?? []);
      assert(messages.includes("BEFORE_AGENT_MARKER"), messages);
      return "provider received the returned extension message";
    });

    for (const hook of ["tool_call", "tool_result"] as const) {
      await runScenario(`Built-in tools honor ${hook} changes`, async (env) => {
        const ext = join(env.cwd, "tools.mjs");
        const path = join(env.cwd, "hook.txt");
        writeFileSync(ext, hook === "tool_call"
          ? `export default pi => pi.on("tool_call", ev => { if (ev.toolName === "write") ev.input.content = "CHANGED"; });`
          : `export default pi => pi.on("tool_result", ev => ev.toolName === "write"
            ? { content: [{type: "text", text: "PATCHED_RESULT"}], isError: true } : undefined);`);
        mock.setTurns([{ toolCalls: [{ id: "hook-call", name: "write", args: {path, content: "ORIGINAL"} }] }, { text: "done" }]);
        const res = await runMito(bin, modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "-e", ext, "tool hook"]), env);
        assert(res.code === 0, res.stderr);
        if (hook === "tool_call") {
          assert(readFileSync(path, "utf8") === "CHANGED", "write used its original input");
        } else {
          const end = collectToolExecutionEnds(parseJsonLines(res.stdout)).get("hook-call");
          assert(end?.isError && end.text === "PATCHED_RESULT", JSON.stringify(end));
          assert(extractToolResultText(mock.requests[1]?.messages ?? [], "hook-call") === "PATCHED_RESULT", "provider missed the patched result");
        }
        return "the native write path applied the extension hook";
      });
    }

    for (const fixture of [
      { name: "configured project prompt overrides auto-discovered project prompt", project: true, approved: true, flags: [], marker: "CONFIGURED_PROJECT" },
      { name: "untrusted project prompt cannot override the global prompt", project: true, approved: false, flags: [], marker: "AUTO_USER" },
      { name: "configured project prompt wins with explicit template discovery disabled", project: true, approved: true, flags: ["--no-prompt-templates", "--prompt-template", "explicit/compose.md"], marker: "EXPLICIT_CLI" },
      { name: "configured global prompt overrides the auto-discovered global prompt", project: false, approved: false, flags: [], marker: "CONFIGURED_USER" },
    ]) {
      await runScenario(fixture.name, async (env) => {
        const put = (root: string, relative: string, body: string) => {
          const path = join(root, relative);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, body);
        };
        put(env.agentDir, "prompts/compose.md", "AUTO_USER $1");
        if (fixture.project) {
          put(env.cwd, ".pi/settings.json", JSON.stringify({ prompts: ["custom/compose.md"] }));
          put(env.cwd, ".pi/custom/compose.md", "CONFIGURED_PROJECT $1");
          put(env.cwd, ".pi/prompts/compose.md", "AUTO_PROJECT $1");
        } else {
          put(env.agentDir, "settings.json", JSON.stringify({ prompts: ["custom/compose.md"] }));
          put(env.agentDir, "custom/compose.md", "CONFIGURED_USER $1");
        }
        put(env.cwd, "explicit/compose.md", "EXPLICIT_CLI $1");
        const result = await runMito(bin, modelArgs(mock.baseUrl, [
          fixture.approved ? "--approve" : "--no-approve", "--no-session", "-p", ...fixture.flags, "/compose argument",
        ]), env);
        assert(result.code === 0, result.stderr);
        const request = JSON.stringify(mock.requests[0]?.messages);
        assert(request.includes(fixture.marker + " argument"), request);
        return fixture.marker;
      });
    }

    for (const fixture of [
      { name: "home skill is auto-discovered", skills: [], flags: [], present: true },
      { name: "home skill folder is filtered by a relative settings rule", skills: ["-skills/home-fixture"], flags: [], present: false },
      { name: "home skill folder exclusion takes precedence", skills: ["-skills/home-fixture", "+skills/home-fixture"], flags: [], present: false },
      { name: "no-skills suppresses home skill discovery", skills: [], flags: ["--no-skills"], present: false },
    ]) {
      await runScenario(fixture.name, async (env) => {
        const skill = join(env.home, ".agents", "skills", "home-fixture");
        mkdirSync(skill, { recursive: true });
        writeFileSync(join(skill, "SKILL.md"), "---\nname: home-fixture\ndescription: HOME_SKILL_MARKER\n---\nSkill body.");
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ skills: fixture.skills }));
        const rpc = new RpcClient(bin, modelArgs(mock.baseUrl, ["--mode", "rpc", "--no-session", ...fixture.flags]), env);
        try {
          rpc.send({ id: "catalog", type: "get_commands" });
          const reply = await rpc.waitForResponse("catalog");
          assert(reply.success && JSON.stringify(reply.data).includes("skill:home-fixture") === fixture.present, JSON.stringify(reply));
        } finally {
          await rpc.close();
        }
        return fixture.present ? "catalog contains the home skill" : "catalog omits the home skill";
      });
    }

    for (const hook of ["session_start", "before_agent_start", "tool_call", "tool_result"] as const) {
      await runScenario(`Winning extension schema registered from ${hook}`, async (env) => {
        const ext = join(env.cwd, "late-tool.mjs");
        const path = join(env.cwd, "tool.txt");
        const duringTool = hook === "tool_call" || hook === "tool_result";
        writeFileSync(ext, `export default pi => {
          const register = (marker) => pi.registerTool({
            name: "late_fixture", label: "Late fixture", description: marker,
            parameters: { type: "object", properties: { [marker]: { type: "string" } } },
            async execute() { return { content: [{ type: "text", text: marker }] }; },
          });
          register("ORIGINAL_SCHEMA");
          pi.on(${JSON.stringify(hook)}, () => { register("WINNING_SCHEMA"); });
        };`);
        if (duringTool) {
          mock.setTurns([{ toolCalls: [{ id: "late-hook", name: "write", args: { path, content: "fixture" } }] }, { text: "done" }]);
        }
        const result = await runMito(bin, modelArgs(mock.baseUrl, ["--mode", "json", "--no-session", "-e", ext, "late schema"]), env);
        assert(result.code === 0, result.stderr);
        const wire = JSON.stringify(mock.requests[duringTool ? 1 : 0]?.body.tools);
        assert(wire.includes("WINNING_SCHEMA") && !wire.includes("ORIGINAL_SCHEMA"), wire);
        return "provider received the winning definition";
      });
    }

    await runScenario("RPC extension command replaces the next request's tool schema", async (env) => {
      const path = join(env.cwd, "command-schema.mjs");
      writeFileSync(path, `export default pi => {
        const register = (key) => pi.registerTool({
          name: "command_fixture", label: "Command fixture", description: key,
          parameters: { type: "object", properties: { [key]: { type: "string" } } },
          async execute() { return { content: [{ type: "text", text: key }] }; },
        });
        register("ORIGINAL_COMMAND_SCHEMA");
        pi.registerCommand("replace-schema", {
          description: "Replace the fixture definition",
          handler: () => register("WINNING_COMMAND_SCHEMA"),
        });
      };`);
      const rpc = new RpcClient(bin, modelArgs(mock.baseUrl, ["--mode", "rpc", "--no-session", "-e", path]), env);
      try {
        rpc.send({ id: "command", type: "prompt", message: "/replace-schema" });
        assert((await rpc.waitForResponse("command")).success && mock.requests.length === 0, "extension command did not run locally");
        rpc.send({ id: "turn", type: "prompt", message: "Inspect the registered tools" });
        assert((await rpc.waitForResponse("turn")).success, "provider prompt failed");
        await rpc.waitFor(e => e.type === "agent_settled", "provider turn");
      } finally {
        await rpc.close();
      }
      const wire = JSON.stringify(mock.requests[0]?.body.tools);
      assert(wire.includes("WINNING_COMMAND_SCHEMA") && !wire.includes("ORIGINAL_COMMAND_SCHEMA"), wire);
      return "provider received the schema from the command callback";
    });

    for (const action of ["settings", "disable", "enable", "abort"] as const) {
      await runScenario(`RPC retry ${action}`, async (env) => {
        const enabled = action !== "enable";
        const maxRetries = action === "settings" ? 3 : 1;
        const maxAgentDelayMs = action === "settings" ? 900 : action === "abort" ? 4_000 : 20;
        const baseDelayMs = action === "settings" ? 600 : maxAgentDelayMs * 2;
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({
          retry: { enabled, maxRetries, baseDelayMs, maxAgentDelayMs, provider: { maxRetries: 0 } },
        }));
        mock.setTurns(Array.from({ length: maxRetries + 1 }, () => ({ status: 503 })));
        const rpc = new RpcClient(bin, modelArgs(mock.baseUrl, ["--mode", "rpc", "--no-session"]), env);
        try {
          if (action === "enable" || action === "disable") {
            rpc.send({ id: "toggle", type: "set_auto_retry", enabled: action === "enable" });
            assert((await rpc.waitForResponse("toggle")).success, "retry toggle failed");
          }
          rpc.send({ id: "retry", type: "prompt", message: "retry fixture" });
          assert((await rpc.waitForResponse("retry")).success, "prompt was rejected");
          const expectedDelays = action === "settings" ? [600, 900, 900] : [maxAgentDelayMs];
          for (const [index, delay] of expectedDelays.entries()) {
            if (action === "disable") break;
            const attempt = index + 1;
            const start = await rpc.waitFor(e => e.type === "auto_retry_start", `retry ${attempt} start`);
            assert(start.attempt === attempt && start.delayMs === delay && start.maxAttempts === maxRetries, JSON.stringify(start));
          }
          if (action === "abort") {
            const startedAt = performance.now();
            rpc.send({ id: "cancel-retry", type: "abort_retry" });
            assert((await rpc.waitForResponse("cancel-retry")).success, "retry cancellation was rejected");
            const end = await rpc.waitFor(e => e.type === "auto_retry_end", "retry cancellation", 2_000);
            assert(end.attempt === 1 && end.success === false && end.finalError === "Retry cancelled" && performance.now() - startedAt < 2_000, JSON.stringify(end));
          }
          await rpc.waitFor(e => e.type === "agent_settled", "retry turn settled");
          const expected = action === "disable" || action === "abort" ? 1 : 1 + maxRetries;
          assert(mock.requests.length === expected, `expected ${expected} provider requests, got ${mock.requests.length}`);
          if (action === "settings") {
            const gaps = expectedDelays.map((delay, index) => {
              const elapsed = Math.round(mock.requests[index + 1].receivedAt - mock.requests[index].receivedAt);
              // Allow loopback and scheduler overhead, keeping the upper bound below either an uncapped or a duplicate delay.
              assert(elapsed >= delay - 20 && elapsed < delay + 200, `retry ${index + 1} took ${elapsed} ms, expected ${delay} ms`);
              return elapsed;
            });
            return `provider request gaps: ${gaps.join(", ")} ms`;
          }
          return `${expected} provider requests`;
        } finally {
          await rpc.close();
        }
      });
    }

    await runScenario("RPC forwards a Responses API tool-call namespace", async (env) => {
      const item = { type: "function_call", id: "fc_test", call_id: "call_test", name: "lookup", arguments: "{}" };
      let first = true;
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch() {
          const events: unknown[] = first ? [
            { type: "response.output_item.added", output_index: 0, item },
            { type: "response.output_item.done", output_index: 0, item: { ...item, namespace: "dynamic_tools" } },
          ] : [];
          first = false;
          events.push({ type: "response.completed", response: { id: "resp_test", status: "completed" } });
          return new Response(events.map(ev => `data: ${JSON.stringify(ev)}\n\n`).join(""), {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
      const base = `http://127.0.0.1:${server.port}/v1`;
      const args = modelArgs(base, ["--mode", "rpc", "--no-session"]);
      args[args.indexOf("--api") + 1] = "openai-responses";
      const rpc = new RpcClient(bin, args, env);
      try {
        rpc.send({ id: "namespace", type: "prompt", message: "Call lookup" });
        assert((await rpc.waitForResponse("namespace")).success === true, rpc.stderr);
        await rpc.waitFor(ev => ev.type === "message_end" && JSON.stringify(ev).includes('"namespace":"dynamic_tools"'),
          "assistant message with namespaced tool call", 5000);
        return "RPC message_end retained the SSE namespace";
      } finally {
        await rpc.close();
        server.stop(true);
      }
    });

    for (const action of ["disabled", "trusted-at-start", "approved-in-tui"] as const) {
      await runScenario(`TUI /mcp dispatch with builtin override: ${action}`, async (env) => {
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
        if (action !== "disabled") {
          mkdirSync(join(env.cwd, ".pi"), { recursive: true });
          writeFileSync(join(env.cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["+builtin:mcp"] }));
        }
        const steps: Array<[string, string, string?]> = action === "approved-in-tui"
          ? [["\x1b[?2004h", "/trust\r"], ["Current session: untrusted", "\r"], ["Trusted project:", "/mcp\r"], ["No MCP servers configured.", "\x1b", "\x04"]]
          : [["\x1b[?2004h", "/mcp\r"],
            [action === "disabled" ? "Unknown command: /mcp" : "No MCP servers configured.", action === "disabled" ? "\x04" : "\x1b", ...(action === "disabled" ? [] : ["\x04"]) ]];
        const result = await runTui(bin, modelArgs(mock.baseUrl, [
          action === "approved-in-tui" ? "--no-approve" : "--approve", "--offline", "--no-session",
        ]).filter(arg => arg !== "--no-mcp" && arg !== "--no-extensions"), env, steps);
        assert(result.code === 0, result.output);
        assert(result.output.includes("No MCP servers configured.") === (action !== "disabled"), result.output);
        return "slash command dispatch matched the current trust and extension settings";
      });
    }

    await runScenario("TUI session_start renders after new and reload", async (env) => {
      const ext = join(env.cwd, "rebind.mjs");
      writeFileSync(ext, `export default pi => pi.on("session_start", (ev, ctx) => {
        if (ev.reason === "startup") return;
        ctx.ui.notify("NOTICE_" + ev.reason, "error");
        pi.sendMessage({ customType: "rebind", content: "CUSTOM_" + ev.reason, display: true });
        if (ev.reason === "new") pi.sendUserMessage("USER_FROM_SESSION_START");
      });`);
      mock.setTurns([{ text: "RBND" }]);
      const result = await runTui(bin, modelArgs(mock.baseUrl, ["--approve", "--offline", "--no-session", "-e", ext])
        .filter(arg => arg !== "--no-extensions"), env, [
          ["\x1b[?2004h", "/new\r"],
          ["RBND", "/reload\r"],
          ["NOTICE_reload", "\x04"],
        ]);
      assert(result.code === 0, result.output);
      assert(result.output.indexOf("Started new session") < result.output.indexOf("NOTICE_new"), result.output);
      assert(result.output.includes("CUSTOM_new") && result.output.includes("CUSTOM_reload"), result.output);
      const messages = JSON.stringify(mock.requests[0]?.messages ?? []);
      assert(messages.includes("USER_FROM_SESSION_START") && messages.includes("CUSTOM_new"), messages);
      return "the new transcript received notifications, custom messages, and a user turn";
    });

    await runScenario("TUI reports input hook errors and sends the same prompt", async (env) => {
      const ext = join(env.cwd, "input-error.mjs");
      writeFileSync(ext, `export default pi => pi.on("input", ({ text }) => {
        if (text === "ORIGINAL_INPUT") throw new Error("INPUT_HOOK_ERROR");
      });`);
      mock.setTurns([{ text: "RCVR" }]);
      const args = modelArgs(mock.baseUrl, ["--approve", "--offline", "--no-session", "-e", ext])
        .filter(arg => arg !== "--no-extensions");
      const result = await runTui(bin, args, env, [
        ["\x1b[?2004h", "ORIGINAL_INPUT\r"],
        ["RCVR", "\x04"],
      ]);
      assert(result.code === 0 && result.output.includes("INPUT_HOOK_ERROR"), result.output);
      const messages = JSON.stringify(mock.requests[0]?.messages ?? []);
      assert(mock.requests.length === 1 && messages.includes("ORIGINAL_INPUT"), messages);
      return "the TUI reported the hook error and sent the original prompt";
    });

    await runScenario("TUI rejects tree navigation during an awaited input hook", async (env) => {
      const ext = join(env.cwd, "prompt-preflight.mjs");
      const ready = join(env.cwd, "continue-preflight");
      writeFileSync(ext, `export default pi => pi.on("input", async ev => {
        while (!(await Bun.file(${JSON.stringify(ready)}).exists())) await Bun.sleep(20);
        return { action: "transform", text: "PROMPT_PREFLIGHT:" + ev.text };
      });`);
      mock.setTurns([{ text: "PRFL" }]);
      const result = await runTui(bin, modelArgs(mock.baseUrl, ["--approve", "--offline", "--no-session", "-e", ext])
        .filter(arg => arg !== "--no-extensions"), env, [
          ["\x1b[?2004h", "initial preflight\r"],
          ["streaming", "/tree\r"],
          ["Wait for the current response to finish before navigating the session tree.", ""],
          ["PRFL", "\x04"],
        ], ready);
      assert(result.code === 0, result.output);
      const messages = JSON.stringify(mock.requests[0]?.messages ?? []);
      assert(messages.includes("PROMPT_PREFLIGHT:initial preflight") && !messages.includes("/tree"), messages);
      return "the navigation was rejected and the transformed prompt reached the model";
    });

    await runScenario("TUI rejects prompts during tree navigation and sends them after context is installed", async (env) => {
      const ext = join(env.cwd, "tree.mjs");
      const session = join(env.cwd, "tree.jsonl");
      const ready = join(env.cwd, "continue-tree");
      writeFileSync(ext, `export default pi => {
        pi.on("session_before_tree", async () => {
          while (!(await Bun.file(${JSON.stringify(ready)}).exists())) await Bun.sleep(20);
        });
        pi.on("session_tree", () => pi.sendUserMessage("TREE_CONTINUATION"));
      };`);
      for (const [prompt, reply] of [["first tree branch", "FIRST_TREE_REPLY"], ["abandoned branch", "ABANDONED_REPLY"]]) {
        mock.setTurns([{ text: reply }]);
        const seed = await runMito(bin, modelArgs(mock.baseUrl, ["--session", session, "-p", prompt]), env);
        assert(seed.code === 0, seed.stderr);
      }
      mock.setTurns([{ text: "TRDN" }, { text: "TRDN" }]);
      const result = await runTui(bin, modelArgs(mock.baseUrl, ["--approve", "--offline", "--session", session, "-e", ext])
        .filter(arg => arg !== "--no-extensions"), env, [
          ["ABANDONED_REPLY", "/tree\r"],
          ["Session Tree", "FIRST_TREE_REPLY\r"],
          ["Summarize Branch?", "\x1b[B\r", "REJECT_DURING_TREE\r"],
          ["branch summarization to finish before sending a prompt", ""],
          ["TRDN", "\x04"],
        ], ready);
      assert(result.code === 0, result.output);
      const continuation = mock.requests.find(req => JSON.stringify(req.messages).includes("TREE_CONTINUATION"));
      assert(continuation, "session_tree handler did not continue the selected branch");
      const userMessages = continuation.messages.filter(msg => msg.role === "user");
      assert(!JSON.stringify(userMessages).includes("abandoned branch"), JSON.stringify(userMessages));
      assert(!readFileSync(session, "utf8").includes("REJECT_DURING_TREE"), "blocked prompt was persisted");
      return "the awaited tree hook blocked input and the continuation used the selected context";
    });

    await runScenario("TUI paints Bash output before the tool exits", async (env) => {
      const script = join(env.cwd, "progress.sh");
      const ready = join(env.cwd, "continue-bash");
      writeFileSync(script, `printf 'BASH_RUNNING\\n'
while ! test -f '${ready}'; do sleep .05; done
printf 'BASH_FINISHED\\n'
`);
      mock.setTurns([
        { toolCalls: [{ id: "bash-live", name: "bash", args: {
          command: `sh '${script}'`,
        } }] },
        { text: "BSOK" },
      ]);
      const result = await runTui(bin, modelArgs(mock.baseUrl, ["--approve", "--offline", "--no-session", "run bash"]),
        env, [["BASH_RUNNING", ""], ["BSOK", "\x04"]], ready);
      assert(result.code === 0, result.output);
      const partial = result.output.indexOf("BASH_RUNNING");
      const final = result.output.indexOf("BASH_FINISHED");
      assert(partial >= 0 && final > partial, result.output);
      return "a real PTY displayed the running tool output before the final result";
    });

    await runScenario("OSC 7577 uses the actual PID and clears during streaming quit", async (env) => {
      env.env.OSC7577_TOKEN = "resume-fixture-token";
      mock.setTurns([{ slowChunks: 80, slowDelayMs: 120 }]);
      const result = await runTui(bin, modelArgs(mock.baseUrl, ["--approve", "--offline", "stream until quit"]), env, [["chunk-0", "\x04"]]);
      assert(result.code === 0, result.output);
      const reports = [...result.output.matchAll(/\x1b\]7577;([^\x1b]+)\x1b\\/g)].map(match => match[1]);
      assert(reports.length === 2, JSON.stringify(reports));
      assert(reports.every(report => report.includes(`pid=${result.pid}:`)), JSON.stringify(reports));
      assert(reports[1].includes("clear=1"), reports[1]);
      assert(mock.requests[0]?.contentChunksSent < 80, "stream finished before quit");
      return "both the advertisement and the streaming-quit clear carried the child PID";
    });

    await runScenario("Explicit CLI theme remains available under --no-themes", async (env) => {
      const explicit = join(env.cwd, "explicit.json");
      const auto = join(env.agentDir, "themes", "automatic.json");
      mkdirSync(join(env.agentDir, "themes"), { recursive: true });
      writeFileSync(explicit, JSON.stringify({ name: "explicit-fixture", colors: { accent: "#abcdef" } }));
      writeFileSync(auto, JSON.stringify({ name: "automatic-fixture", colors: { accent: "#abcdef" } }));
      const result = await runTui(bin, modelArgs(mock.baseUrl, ["--approve", "--offline", "--no-themes", "--theme", explicit]), env,
        [["\x1b[?2004h", "/theme explicit-fixture\r"], ["Theme set to explicit-fixture", "/theme automatic-fixture\r"],
          ["Theme set to dark", "\x04"]]);
      assert(result.code === 0, result.output);
      assert(!result.output.includes("Theme set to automatic-fixture"), "automatic theme was discovered");
      return "the TUI selected the explicit theme while skipping auto-discovery";
    });
    // Pi 1.12.0 auth-check.test.ts, auth-logout.test.ts, config-value-migration.test.ts,
    // and credential-print.test.ts.
    await runScenario("[#19165] Auth check recognizes built-in providers without catalog storage", async (env) => {
      rmSync(env.agentDir, { recursive: true });
      const result = await runLiveCommand(bin, ["auth", "check", "--provider", "openai", "--json"], env);
      const state = JSON.parse(result.stdout);
      assert(result.code === 1 && state.provider === "openai" && state.reason === "credentials_not_configured", JSON.stringify(result));
      assert(!existsSync(env.agentDir), "auth check initialized catalog storage");
      return "built-in provider was resolved and no storage was created";
    });

    for (const { title, committed } of [
      { title: "[#19193] Auth logout reports a failed credential removal", committed: false },
      { title: "[#19194] Auth logout reports synchronization failure after credential removal commits", committed: true },
    ]) {
      await runScenario(title, async (env) => {
        const auth = join(env.agentDir, "auth.json");
        const credential = { radius: { type: "oauth", access: "fixture", refresh: "fixture-refresh", expires: Date.now() + 3600_000 } };
        writeFileSync(auth, JSON.stringify(credential), { mode: 0o600 });
        const fault = committed ? join(env.agentDir, "models-store.json") : auth + ".tmp";
        if (committed) writeFileSync(fault, "{broken");
        else mkdirSync(fault);

        const result = await runLiveCommand(bin, ["auth", "logout", "radius"], env);
        const expected = committed
          ? /^Credentials removed for Radius, but local model state could not be synchronized: .*Malformed models-store\.json\n$/
          : /^Logout failed: .*auth\.json temp file\n$/;
        assert(result.code === 1 && result.stdout === "" && expected.test(result.stderr), JSON.stringify(result));
        deepStrictEqual(JSON.parse(readFileSync(auth, "utf8")), committed ? {} : credential);
        rmSync(fault, { recursive: true });
        const retry = await runLiveCommand(bin, ["auth", "logout", "radius"], env);
        assert(retry.code === 0 && retry.stderr === "", JSON.stringify(retry));
        assert(retry.stdout.startsWith(committed ? "No stored credentials for Radius." : "Logged out of Radius."), retry.stdout);
        deepStrictEqual(JSON.parse(readFileSync(auth, "utf8")), {});
        return committed ? "the retry found the credential already removed" : "the retry removed the credential after storage recovered";
      });
    }

    await runScenario("[#19433] Startup migrations preserve literal and env-backed stored credentials", async (env) => {
      const auth = join(env.agentDir, "auth.json");
      const stored = {
        local: { type: "api_key", key: "LOCAL_API_KEY" },
        openai: { type: "api_key", key: "$OPENAI_API_KEY" },
        opencode: { type: "api_key", key: "public" },
        github: { type: "oauth", access: "ACCESS_TOKEN", refresh: "REFRESH_TOKEN", expires: 1 },
      };
      env.env.LOCAL_API_KEY = "env-value";
      writeFileSync(auth, JSON.stringify(stored));
      mock.setTurns([{ text: "migration fixture reply" }]);
      const result = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--no-session", "-p", "migration fixture"]), env);
      assert(result.code === 0 && result.stdout === "migration fixture reply\n" && result.stderr === "", JSON.stringify(result));
      deepStrictEqual(JSON.parse(readFileSync(auth, "utf8")), stored);
      return "startup produced no migration notice and preserved all four credentials";
    });

    await runScenario("[#19465] Auth prints the bearer token used in the provider Authorization header", async (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        "kimi-coding": { type: "oauth", access: "header-test-token", refresh: "test-refresh-token", expires: Date.now() + 3600_000 },
      }));
      const result = await runLiveCommand(bin, ["auth", "print-bearer-token", "--provider", "kimi-coding"], env);
      deepStrictEqual(result, { code: 0, stdout: "header-test-token\n", stderr: "" });
      mock.setTurns([{ text: "done" }]);
      const turn = await runLiveCommand(bin, [
        "--provider", "kimi-coding", "--model", "kimi-for-coding", "--base-url", mock.baseUrl,
        "--offline", "--no-session", "-p", "check provider authorization",
      ], env);
      assert(turn.code === 0 && mock.requests.length === 1, JSON.stringify(turn));
      assert(mock.requests[0].headers.authorization === `Bearer ${result.stdout.trim()}`, "wire authorization differed from the printed token");
      return "stdout contained the bare token used in the provider request";
    });

    await runScenario("[#19468] Auth credential commands validate usage and credential type", async (env) => {
      env.env.OPENAI_API_KEY = "valid-test-key";
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        "openai-codex": { type: "oauth", access: "test-token-not-to-be-printed", refresh: "test-refresh-token", expires: Date.now() + 3600_000 },
      }));
      const invoke = (...args: string[]) => runLiveCommand(bin, ["auth", ...args], env);
      deepStrictEqual(await invoke("print-api-key", "--provider", "openai"), { code: 0, stdout: "valid-test-key\n", stderr: "" });
      for (const args of [[], ["--min-expiry", "30m"]]) {
        const result = await invoke("print-bearer-token", ...args, "--provider", "openai-codex");
        deepStrictEqual(result, { code: 0, stdout: "test-token-not-to-be-printed\n", stderr: "" });
      }
      for (const args of [["--help"], ["print-api-key", "--help"], ["print-bearer-token", "-h"], ["check", "--help"]]) {
        const result = await invoke(...args);
        assert(result.code === 0 && result.stdout.includes("Usage:") && result.stderr === "", JSON.stringify(result));
      }
      for (const [args, diagnostic] of [
        [["print-api-key", "--min-expiry", "30m"], "only supported by print-bearer-token"],
        [["unknown"], "Unknown"],
        [["print-api-key"], "requires --provider <provider> or --model <model>"],
        [["print-api-key", "--provider", "openai-codex"], "configured with OAuth"],
      ] as const) {
        const result = await invoke(...args);
        assert(result.code === 1 && result.stdout === "" && result.stderr.includes(diagnostic), JSON.stringify(result));
      }
      return "valid options and help succeeded, while invalid invocations emitted no credential";
    });

    // Pi 1.12.0 exec.test.ts. Capture the full result from the public extension API.
    for (const fixture of [
      {
        title: "pi.exec reports a spawn error on stderr",
        source: 'pi.exec("pi-command-that-does-not-exist-11085", [])',
        verify: (result: ExecFixtureResult) => {
          assert(/ENOENT/.test(result.stderr), JSON.stringify(result));
          deepStrictEqual(result, { stdout: "", stderr: result.stderr, code: 1, killed: false, truncated: false });
        },
      },
      {
        title: "pi.exec keeps stderr empty for a silent failure",
        source: 'pi.exec("/bin/sh", ["-c", "exit 1"])',
        verify: (result: ExecFixtureResult) => deepStrictEqual(result, {
          stdout: "", stderr: "", code: 1, killed: false, truncated: false,
        }),
      },
      {
        title: "pi.exec caps combined output and terminates the command",
        source: 'pi.exec(process.execPath, ["-e", ' + JSON.stringify(
          'process.stderr.write("e".repeat(600)); process.stdout.write("o".repeat(600)); setInterval(() => process.stdout.write("x".repeat(1000)), 10);',
        ) + '], { maxBuffer: 1000 })',
        verify: (result: ExecFixtureResult) => {
          assert(result.truncated && result.killed && result.code !== 0, JSON.stringify(result));
          assert(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) === 1000, JSON.stringify(result));
        },
      },
      {
        title: "pi.exec flushes incomplete UTF-8 on normal EOF",
        source: 'pi.exec(process.execPath, ["-e", ' + JSON.stringify(
          "process.stdout.write(Buffer.from([0xe2])); process.stderr.write(Buffer.from([0xf0]));",
        ) + '])',
        verify: (result: ExecFixtureResult) => deepStrictEqual(result, {
          stdout: "�", stderr: "�", code: 0, killed: false, truncated: false,
        }),
      },
      {
        title: "pi.exec preserves output exactly at the byte cap",
        source: 'pi.exec(process.execPath, ["-e", \'process.stdout.write("a".repeat(1000))\'], { maxBuffer: 1000 })',
        verify: (result: ExecFixtureResult) => deepStrictEqual(result, {
          stdout: "a".repeat(1000), stderr: "", code: 0, killed: false, truncated: false,
        }),
      },
      {
        title: "pi.exec reports SIGTERM status for a timeout",
        source: 'pi.exec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 100 })',
        verify: (result: ExecFixtureResult) => {
          assert(result.code === 143 && result.killed && !result.truncated, JSON.stringify(result));
        },
      },
      {
        title: "pi.exec reports SIGTERM status for an abort",
        setup: "const controller = new AbortController(); setTimeout(() => controller.abort(), 100);",
        source: 'pi.exec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { signal: controller.signal })',
        verify: (result: ExecFixtureResult) => {
          assert(result.code === 143 && result.killed && !result.truncated, JSON.stringify(result));
        },
      },
    ]) {
      await runScenario(fixture.title, async (env) => {
        const ext = join(env.cwd, "exec.mjs");
        const capture = join(env.cwd, "exec-result.json");
        writeFileSync(ext, `
          import { writeFileSync } from "node:fs";
          export default pi => pi.on("session_start", async () => {
            ${fixture.setup ?? ""}
            const result = await ${fixture.source};
            writeFileSync(${JSON.stringify(capture)}, JSON.stringify(result));
          });
        `);
        const result = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--no-session", "-e", ext, "-p", "check exec"]), env);
        assert(result.code === 0 && existsSync(capture), JSON.stringify(result));
        fixture.verify(JSON.parse(readFileSync(capture, "utf8")));
        return "verified the public exec result from the native CLI extension host";
      });
    }

    // Pi 1.12.0 version-check.test.ts. Exercise the actual HTTP client over loopback.
    for (const fixture of [
      { title: "[#22151] Version checks announce only newer releases", mode: "newer" },
      { title: "[#22153] Explicit version check retries transient transport failures", mode: "retry" },
      { title: "[#22154] Automatic version check attempts a failed request once", mode: "automatic-error" },
      { title: "[#22156] Version check reports the active package name", mode: "package" },
      { title: "[#22157] Version check returns trimmed release notes", mode: "notes" },
      { title: "[#22158] PI_SKIP_VERSION_CHECK suppresses automatic requests", mode: "automatic-skip" },
      { title: "[#22159] PI_SKIP_VERSION_CHECK leaves explicit requests enabled", mode: "explicit" },
    ] as const) {
      await runScenario(fixture.title, async (env) => {
        const current = "1.12.0";
        const newer = "1.12.1";
        let release: { version: string; packageName?: string; note?: string } = {
          version: fixture.mode === "newer" ? current : newer,
        };
        if (fixture.mode === "package") release.packageName = "@fixture/pi";
        if (fixture.mode === "notes") release.note = " **Read this** ";
        let requests = 0;
        const server = createServer((req, res) => {
          requests++;
          if (fixture.mode === "automatic-error" || (fixture.mode === "retry" && requests < 3)) {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify(release));
        });
        try {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          });
          const address = server.address();
          assert(address && typeof address === "object", "missing version-check fixture address");
          env.env.PI_VERSION_CHECK_URL = `http://127.0.0.1:${address.port}/api/latest-version`;
          if (fixture.mode === "automatic-error" || fixture.mode === "automatic-skip") {
            if (fixture.mode === "automatic-error") delete env.env.PI_SKIP_VERSION_CHECK;
            const result = await runTui(bin, modelArgs(mock.baseUrl, ["--no-session"]), env, [["\x1b[?2004h", "\x04"]]);
            assert(result.code === 0 && !result.output.includes("Update available"), result.output);
            assert(requests === (fixture.mode === "automatic-error" ? 1 : 0), `observed ${requests} requests`);
          } else {
            if (fixture.mode !== "explicit") delete env.env.PI_SKIP_VERSION_CHECK;
            if (fixture.mode === "newer") {
              deepStrictEqual(await runLiveCommand(bin, ["version-check"], env), {
                code: 0, stdout: `Pi ${current} is up to date.\n`, stderr: "",
              });
              release = { version: newer };
            }
            deepStrictEqual(await runLiveCommand(bin, ["version-check"], env), {
              code: 0,
              stdout: `Update available for ${release.packageName ?? "Pi"}: ${newer} (current ${current})\n` +
                (fixture.mode === "notes" ? "**Read this**\n" : ""),
              stderr: "",
            });
            assert(requests === (fixture.mode === "retry" ? 3 : fixture.mode === "newer" ? 2 : 1), `observed ${requests} requests`);
          }
          return `observed ${requests} version requests and the expected CLI result`;
        } finally {
          server.closeAllConnections();
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      });
    }

    // Pi 1.12.0 package-command-paths.test.ts.
    await runScenario("[#20364] A failing configured self-update command makes update fail", async (env) => {
      const updater = join(env.cwd, "pi-wrapper");
      const invocation = join(env.cwd, "update-invocation");
      writeFileSync(updater, '#!/bin/sh\nprintf "%s\\n" "$@" > "' + invocation + '"\nexit 23\n', { mode: 0o700 });
      env.env.PATH = `${env.cwd}:${env.env.PATH}`;
      env.env.PI_SELF_UPDATE_COMMAND = "pi-wrapper upgrade";
      const result = await runLiveCommand(bin, ["update", "--self"], env);
      assert(result.code === 1 && result.stderr.includes("pi-wrapper upgrade exited with code 23"), JSON.stringify(result));
      assert(!result.stdout.includes("Ran pi-wrapper"), JSON.stringify(result));
      assert(readFileSync(invocation, "utf8") === "upgrade\n", "configured command did not receive its argument");
      return "the configured command ran and its failure reached the CLI";
    });

    // Pi 1.12.0 model-scope-session-replacement.test.ts.
    await runScenario("[#20264] RPC warns about an unmatched model pattern only at startup", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({
        defaultProvider: "local",
        defaultModel: "mock-model",
        enabledModels: ["local/mock-model", "github-copilot/missing-model"],
      }));
      const input = JSON.stringify({ id: "replace", type: "new_session" }) + "\n";
      const result = await runLiveCommand(bin, ["--mode", "rpc", "--no-session", "--offline"], env, input);
      const response = parseJsonLines(result.stdout).find(event => event.id === "replace");
      assert(result.code === 0 && response?.command === "new_session" && response.success === true, JSON.stringify(result));
      assert((result.stderr.match(/No models match pattern "github-copilot\/missing-model"/g) ?? []).length === 1, result.stderr);
      return "the new_session succeeded and stderr contained one startup warning";
    });

    // Pi 1.12.0 suite/regressions/5661-uppercase-header-values.test.ts.
    await runScenario("[#21684] Startup keeps uppercase provider keys and Authorization values literal", async (env) => {
      const models = join(env.agentDir, "models.json");
      const config = {
        providers: {
          "my-provider": {
            baseUrl: mock.baseUrl, api: "openai-completions", apiKey: "CUSTOM_API_KEY",
            headers: { Authorization: "BEARER" }, models: [{ id: "my-model" }],
          },
        },
      };
      env.env.CUSTOM_API_KEY = "env-CUSTOM_API_KEY";
      env.env.BEARER = "env-BEARER";
      writeFileSync(models, JSON.stringify(config));
      const result = await runLiveCommand(bin, ["--offline", "--no-session", "--provider", "my-provider", "--model", "my-model", "-p", "check provider"], env);
      assert(result.code === 0 && mock.requests.length === 1, JSON.stringify(result));
      deepStrictEqual(JSON.parse(readFileSync(models, "utf8")), config);
      assert(mock.requests[0].headers.authorization === "BEARER", JSON.stringify(mock.requests[0].headers));
      deepStrictEqual(await runLiveCommand(bin, ["auth", "print-api-key", "--provider", "my-provider"], env), {
        code: 0, stdout: "CUSTOM_API_KEY\n", stderr: "",
      });
      return "startup, provider authorization, and credential resolution all preserved literal values";
    });

    // Pi 1.12.0 args.test.ts and package-command-paths.test.ts.
    const invalidModeStderr = (mode: string) =>
      `pi: Invalid mode "${mode}". Valid values: text, json, rpc\nRun 'pi --help' for usage.\n`;
    await runScenario("[#19080] A second --mode still validates its operand", async (env) => {
      const result = await runLiveCommand(bin, ["--mode", "json", "--mode", "yaml"], env);
      deepStrictEqual(result, { code: 2, stdout: "", stderr: invalidModeStderr("yaml") });
      return result.stderr.trim();
    });

    for (const fixture of [
      { title: "[#19078] --mode requires an operand", args: ["--mode"], code: 2, error: "missing value for option '--mode'" },
      { title: "--mode does not consume the next flag", args: ["--mode", "--version"], code: 2, error: "missing value for option '--mode'" },
      { title: "[#18978] --agent-dir requires a directory", args: ["--agent-dir"], code: 2, error: "missing value for option '--agent-dir'" },
      { title: "[#20351] Install rejects an unknown option", args: ["install", "--unknown"], code: 1,
        error: 'Unknown option --unknown for "install".\nUse "pi --help" or "pi install <source> [-l] [--approve|--no-approve]".\n' },
      { title: "[#20352] Install reports a missing source with usage", args: ["install"], code: 1,
        error: "Missing install source.\nUsage: pi install <source> [-l]\n" },
      { title: "[#20347] Model catalog refresh rejects a second update target", args: ["update", "--models", "--self"], code: 1,
        error: "--models cannot be combined with --self" },
    ]) {
      await runScenario(fixture.title, async (env) => {
        const result = await runLiveCommand(bin, fixture.args, env);
        assert(result.code === fixture.code && result.stdout === "" && result.stderr.includes(fixture.error), JSON.stringify(result));
        assert(!result.stderr.includes("\n    at "), result.stderr);
        return result.stderr.trim();
      });
    }

    await runScenario("[#19052] --version takes precedence over help and a prompt", async (env) => {
      const result = await runLiveCommand(bin, ["--version", "--help", "some message"], env);
      assert(result.code === 0 && /^mito \S+[^\n]*\n$/.test(result.stdout) && result.stderr === "", JSON.stringify(result));
      assert(mock.requests.length === 0, "a version query contacted the model");
      return result.stdout.trim();
    });

    await runScenario("[#21287] Redirected help writes plain usage to stdout", async (env) => {
      const result = await runLiveCommand(bin, ["--help"], env);
      assert(result.code === 0 && result.stdout.includes("Usage:") && !result.stdout.includes("\x1b"), JSON.stringify(result));
      assert(result.stderr === "" && mock.requests.length === 0, JSON.stringify(result));
      return "piped stdout contained plain usage and stderr was empty";
    });

    await runScenario("[#20343] Install help prints usage on stdout", async (env) => {
      const result = await runLiveCommand(bin, ["install", "--help"], env);
      assert(result.code === 0 && result.stderr === "" && result.stdout.includes("Usage:") &&
        result.stdout.includes("pi install <source> [-l]"), JSON.stringify(result));
      return "install help exited successfully";
    });

    // Pi 1.12.0 agent-dir-arg.test.ts. Give each agent directory distinct models.
    for (const fixture of [
      { title: "[#18975] The last --agent-dir takes precedence", args: ["--agent-dir", "first-agent", "--agent-dir", "second-agent"] },
      { title: "[#18979] Startup lists models from the requested agent directory", args: ["--agent-dir", "second-agent"] },
    ]) {
      await runScenario(fixture.title, async (env) => {
        for (const directory of ["first-agent", "second-agent"]) {
          const agentDir = join(env.cwd, directory);
          mkdirSync(agentDir);
          writeFileSync(join(agentDir, "models.json"), JSON.stringify({
            providers: { local: { baseUrl: mock.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: `${directory}-model` }] } },
          }));
        }
        const result = await runLiveCommand(bin, ["--list-models", "agent-model", ...fixture.args], env);
        assert(result.code === 0 && result.stderr === "" && result.stdout.includes("second-agent-model") &&
          !result.stdout.includes("first-agent-model"), JSON.stringify(result));
        return "the model listing used the selected directory's models.json";
      });
    }

    // Pi 1.12.0 args.test.ts. Check the model-facing messages.
    const messageText = (request: CapturedRequest, role: string): string[] =>
      request.messages.filter(message => message.role === role).map(({ content }) => {
        if (typeof content === "string") return content;
        assert(Array.isArray(content), JSON.stringify(content));
        return content.map(block => block.text ?? "").join("");
      });

    await runScenario("[#19057] A print prompt can start with YAML frontmatter", async (env) => {
      const prompt = "---\ntitle: hello\n---\nSay hi.";
      const result = await runLiveCommand(bin, ["--offline", "--no-session", "--provider", "local", "--model", "mock-model", "-p", prompt], env);
      assert(result.code === 0 && mock.requests.length === 1, JSON.stringify(result));
      deepStrictEqual(messageText(mock.requests[0], "user"), [prompt]);
      return "the model received the whole prompt verbatim";
    });

    await runScenario("[#19058] Options after -p select the provider without becoming prompt text", async (env) => {
      const path = join(env.agentDir, "models.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      config.providers.alternate = {
        ...config.providers.local, apiKey: "alternate-key",
      };
      writeFileSync(path, JSON.stringify(config));
      for (const [provider, key] of [["local", "test-key"], ["alternate", "alternate-key"]]) {
        mock.reset();
        const result = await runLiveCommand(bin, [
          "--offline", "--no-session", "--model", "mock-model", "-p", "--provider", provider, "Say hi.",
        ], env);
        assert(result.code === 0 && result.stdout.includes("mock default response") && mock.requests.length === 1, JSON.stringify(result));
        assert(mock.requests[0].headers.authorization === `Bearer ${key}`, `the request did not use provider ${provider}`);
        deepStrictEqual(messageText(mock.requests[0], "user"), ["Say hi."]);
      }
      return "each provider received only the positional prompt and used its configured credential";
    });

    await runScenario("[#19065] --api-key supplies the bearer credential for the run", async (env) => {
      const result = await runLiveCommand(bin, [
        "--offline", "--no-session", "--provider", "local", "--model", "mock-model", "--api-key", "sk-test-key", "-p", "hello",
      ], env);
      assert(result.code === 0 && mock.requests.length === 1, JSON.stringify(result));
      assert(mock.requests[0].headers.authorization === "Bearer sk-test-key", "request did not use the explicit API key");
      return "the loopback provider received the CLI credential";
    });

    await runScenario("[#19068] Repeated --append-system-prompt flags retain both values in order", async (env) => {
      const result = await runLiveCommand(bin, modelArgs(mock.baseUrl, [
        "--offline", "--no-session", "--append-system-prompt", "Context A", "--append-system-prompt", "Context B", "-p", "hello",
      ]), env);
      assert(result.code === 0 && mock.requests.length === 1, JSON.stringify(result));
      const system = messageText(mock.requests[0], "system").join("\n");
      assert(system.indexOf("Context A") >= 0 && system.indexOf("Context B") > system.indexOf("Context A"), system);
      return "both appended contexts appeared in order in the system prompt";
    });

    await runScenario("[#19132] @file operands are read in argument order", async (env) => {
      const first = join(env.cwd, "README.md");
      const second = join(env.cwd, "main.ts");
      writeFileSync(first, "first file fixture");
      writeFileSync(second, "second file fixture");
      const result = await runLiveCommand(bin, modelArgs(mock.baseUrl, [
        "--offline", "--no-session", "-p", "@README.md", "@main.ts",
      ]), env);
      assert(result.code === 0 && mock.requests.length === 1, JSON.stringify(result));
      deepStrictEqual(messageText(mock.requests[0], "user"), [
        `<file name="${first}">\nfirst file fixture\n</file>\n<file name="${second}">\nsecond file fixture\n</file>`,
      ]);
      return "both files were expanded in the order given";
    });

    await runScenario("[#19076] Text, JSON, and RPC modes produce their respective outputs", async (env) => {
      const text = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--no-session", "--mode", "text", "hello"]), env);
      deepStrictEqual(text, { code: 0, stdout: "mock default response\n", stderr: "" });
      const json = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--no-session", "--mode", "json", "hello"]), env);
      assert(json.code === 0 && json.stderr === "" && parseJsonLines(json.stdout).some(event => event.type === "agent_end"), JSON.stringify(json));
      const rpc = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--no-session", "--mode", "rpc"]), env,
        JSON.stringify({ id: "state", type: "get_state" }) + "\n");
      assert(rpc.code === 0 && rpc.stderr === "" && parseJsonLines(rpc.stdout).some(event =>
        event.id === "state" && event.type === "response" && event.command === "get_state" && event.success === true), JSON.stringify(rpc));
      return "all three output modes completed with their expected protocol";
    });

    await runScenario("[#19073] --thinking initializes the RPC session at the requested level", async (env) => {
      const result = await runLiveCommand(bin, ["--offline", "--no-session", "--provider", "local", "--model", "mock-model",
        "--mode", "rpc", "--thinking", "high"], env, JSON.stringify({ id: "state", type: "get_state" }) + "\n");
      assert(result.code === 0, JSON.stringify(result));
      const state = parseJsonLines(result.stdout).find(event => event.id === "state");
      assert(state?.success === true, JSON.stringify(state));
      assert((state.data as Record<string, unknown>).thinkingLevel === "high", JSON.stringify(state));
      return "get_state returned thinkingLevel high";
    });

    // Pi 1.12.0 args.test.ts and session-file-invalid.test.ts. Use real transcript files.
    await runScenario("[#19072] --export writes the input transcript as HTML", async (env) => {
      const session = join(env.cwd, "session.jsonl");
      mock.setTurns([{ text: "exported assistant reply" }]);
      const seed = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--session", session, "-p", "exported user prompt"]), env);
      assert(seed.code === 0 && existsSync(session), JSON.stringify(seed));
      const result = await runLiveCommand(bin, ["--export", "session.jsonl"], env);
      const output = join(env.cwd, "session.html");
      deepStrictEqual(result, { code: 0, stdout: `Exported to ${output}\n`, stderr: "" });
      const html = readFileSync(output, "utf8");
      assert(/<!doctype html>/i.test(html) && html.includes("exported user prompt") &&
        html.includes("exported assistant reply"), "HTML export omitted the transcript");
      return "both messages were present in the default HTML output";
    });

    await runScenario("[#20978] An invalid session reports an error and preserves its contents", async (env) => {
      const path = join(env.cwd, "not-a-session.log");
      const original = '{"type":"event","data":"not a session"}\n';
      writeFileSync(path, original);
      const result = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--session", path, "-p", "hi"]), env);
      assert(result.code === 1 && result.stderr.includes(`Session file is not a valid pi session: ${path}`), JSON.stringify(result));
      assert(!result.stderr.includes("SessionManager.open") && !result.stderr.includes("\n    at "), result.stderr);
      assert(readFileSync(path, "utf8") === original && mock.requests.length === 0, "invalid session was used or rewritten");
      return "the friendly diagnostic left the input file intact";
    });

    // Pi 1.12.0 export-html-cost.test.ts.
    await runScenario("[#19549] Export uses recorded costs and sums components for legacy entries", async (env) => {
      const timestamp = new Date(0).toISOString();
      const entries = [
        { type: "session", version: 3, id: "cost-fixture", cwd: env.cwd, timestamp },
        ...[
          { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.9 },
          { input: 0.4, output: 0.1, cacheRead: 0, cacheWrite: 0 },
        ].map((cost, index) => ({
          type: "message",
          id: `reply-${index}`,
          parentId: index === 0 ? null : "reply-0",
          timestamp,
          message: { role: "assistant", content: [], usage: { cost }, timestamp: index },
        })),
      ];
      writeFileSync(join(env.cwd, "cost.jsonl"), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const result = await runLiveCommand(bin, ["--export", "cost.jsonl"], env);
      assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
      const html = readFileSync(join(env.cwd, "cost.html"), "utf8");
      const embedded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
      assert(embedded, "HTML export is missing session data");
      const { cost } = JSON.parse(embedded[1]).stats.usage;
      for (const [key, expected] of Object.entries({ input: 0.5, output: 0.3, total: 1.4 })) {
        assert(Math.abs(cost[key] - expected) < 1e-9, JSON.stringify(cost));
      }
      return "HTML carried the expected input, output, and total cost";
    });

    // Pi 1.12.0 default-tools-setting.test.ts.
    await runScenario("[#19479] Explicit tool options take precedence over configured defaults", async (env) => {
      for (const fixture of [
        { defaults: ["grep"], flags: ["--tools", "read"], expected: ["read"] },
        { defaults: ["read", "grep"], flags: ["--exclude-tools", "read"], expected: ["grep"] },
        { defaults: ["read"], flags: ["--no-tools"], expected: [] },
      ]) {
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ defaultTools: fixture.defaults }));
        mock.reset();
        const result = await runLiveCommand(bin, modelArgs(mock.baseUrl, ["--offline", "--no-session", ...fixture.flags, "-p", "hello"]), env);
        assert(result.code === 0 && mock.requests.length === 1, JSON.stringify(result));
        const tools = (mock.requests[0].body.tools ?? []) as Array<{ function: { name: string } }>;
        deepStrictEqual(tools.map(tool => tool.function.name), fixture.expected);
      }
      return "allowlist, exclusion, and tool disabling all overrode settings";
    });

    // Pi 1.12.0 print-mode.test.ts.
    await runScenario("[#20646] Print emits session_shutdown and exits one on an assistant error", async (env) => {
      const ext = join(env.cwd, "shutdown.mjs");
      const capture = join(env.cwd, "shutdown.jsonl");
      writeFileSync(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => pi.on("session_shutdown", event =>
          appendFileSync(${JSON.stringify(capture)}, JSON.stringify(event) + "\\n"));
      `);
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({
        retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      }));
      mock.setTurns([{ status: 400 }]);
      const result = await runLiveCommand(bin, [
        "--offline", "--provider", "local", "--model", "mock-model", "--no-session", "-e", ext, "-p", "hello",
      ], env);
      assert(result.code === 1 && result.stderr.includes("Server overloaded") && mock.requests.length === 1, JSON.stringify(result));
      const events = parseJsonLines(readFileSync(capture, "utf8"));
      assert(events.length === 1 && events[0].type === "session_shutdown" && events[0].reason === "quit", JSON.stringify(events));
      return "the provider error reached stderr and shutdown ran once";
    });

    // Batch 4: Pi 1.12.0 CLI, print, export, and startup configuration.
    const runPrint = (env: IsolatedEnv, args: string[]) =>
      runLiveCommand(bin, ["--offline", "--no-mcp", "--no-extensions", "--print", ...args], env);

    const writeModels = (directory: string, providers: Record<string, unknown>) => {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "models.json"), JSON.stringify({ providers }));
    };
    const localProvider = {
      baseUrl: mock.baseUrl, api: "openai-completions", apiKey: "batch-fixture-key",
      models: [{ id: "mock-model", reasoning: true }],
    };
    const printTurn = async (env: IsolatedEnv, args: string[]) => {
      const priorRequests = mock.requests.length;
      const result = await runPrint(env, args);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n", stderr: "" });
      assert(mock.requests.length === priorRequests + 1, "expected one new model request");
      return mock.requests[priorRequests];
    };
    const rpcState = async (env: IsolatedEnv, args: string[], stderr = "") => {
      const result = await runLiveCommand(bin, ["--offline", "--no-mcp", "--no-extensions", "--mode", "rpc", ...args],
        env, '{"id":"batch-state","type":"get_state"}\n');
      assert(result.code === 0 && result.stderr === stderr, JSON.stringify(result));
      const state = parseJsonLines(result.stdout).find(event => event.id === "batch-state");
      assert(state?.type === "response" && state.success === true, JSON.stringify(state));
      return state.data as Record<string, unknown>;
    };

    // agent-dir-arg.test.ts
    await runScenario("[#18974] Global agent-dir is consumed before subcommand and session dispatch", async (env) => {
      const alternate = join(env.cwd, "alternate-agent");
      writeModels(alternate, { local: localProvider });
      const result = await runLiveCommand(bin, ["--agent-dir", "alternate-agent", "auth", "print-api-key", "--provider", "local"], env);
      deepStrictEqual(result, { code: 0, stdout: "batch-fixture-key\n", stderr: "" });
      const session = join(env.cwd, "override.jsonl");
      const request = await printTurn(env, ["--session", session, "--agent-dir", "alternate-agent", "--provider", "local", "--model", "mock-model", "hello"]);
      assert(existsSync(session) && request.headers.authorization === "Bearer batch-fixture-key", JSON.stringify(request.headers));
      return "both dispatch paths used the override and print wrote the requested session";
    });

    await runScenario("[#18976] Relative and home-prefixed agent directories resolve at startup", async (env) => {
      for (const fixture of [
        { arg: "relative/agent", directory: join(env.cwd, "relative", "agent"), model: "relative-model" },
        { arg: "~/custom-agent", directory: join(env.home, "custom-agent"), model: "home-model" },
      ]) {
        writeModels(fixture.directory, { local: { ...localProvider, models: [{ id: fixture.model }] } });
        const result = await runLiveCommand(bin, ["--offline", "--agent-dir", fixture.arg, "--list-models"], env);
        assert(result.code === 0 && result.stderr === "" && result.stdout.includes(fixture.model) &&
          !result.stdout.includes("mock-model"), JSON.stringify(result));
      }
      return "each path selected the corresponding models.json";
    });

    await runScenario("[#18977] Agent-dir after the option terminator remains prompt text", async (env) => {
      const prompt = "missing-agent";
      mock.setTurns([{ text: "first reply" }, { text: "second reply" }]);
      const result = await runPrint(env, ["--no-session", "--provider", "local", "--model", "mock-model", "--", "--agent-dir", prompt]);
      deepStrictEqual(result, { code: 0, stdout: "second reply\n", stderr: "" });
      deepStrictEqual(mock.requests.map(request => messageText(request, "user")), [
        ["--agent-dir"],
        ["--agent-dir", prompt],
      ]);
      deepStrictEqual(messageText(mock.requests[1], "assistant"), ["first reply"]);
      deepStrictEqual(mock.requests.map(request => request.headers.authorization), ["Bearer test-key", "Bearer test-key"]);
      assert(!existsSync(join(env.cwd, prompt)), "the literal prompt was used as an agent directory");
      return "two separate prompts used the originally configured agent directory";
    });

    // args.test.ts
    await runScenario("[#19055] --print sends one prompt and exits with the reply", async (env) => {
      const request = await printTurn(env, ["--no-session", "--provider", "local", "--model", "mock-model", "Say done."]);
      deepStrictEqual(messageText(request, "user"), ["Say done."]);
      return "one prompt produced one plain-text reply";
    });

    await runScenario("[#19060] -c continues the most recent saved conversation", async (env) => {
      const args = ["--session-dir", env.sessionsDir, "--provider", "local", "--model", "mock-model"];
      await printTurn(env, [...args, "saved prompt"]);
      const request = await printTurn(env, [...args, "-c", "follow-up"]);
      deepStrictEqual(messageText(request, "user"), ["saved prompt", "follow-up"]);
      deepStrictEqual(messageText(request, "assistant"), ["mock default response"]);
      return "the request included both sides of the saved conversation";
    });

    await runScenario("[#19066] --system-prompt replaces the default instructions", async (env) => {
      const args = ["--no-session", "--provider", "local", "--model", "mock-model"];
      const baseline = messageText(await printTurn(env, [...args, "hello"]), "system").join("\n");
      const custom = "You are a helpful assistant. Use short replies.";
      const replaced = messageText(await printTurn(env, [...args, "--system-prompt", custom, "hello"]), "system").join("\n");
      const defaultPersona = baseline.split("\n")[0];
      assert(defaultPersona.length > 0 && replaced.startsWith(custom) && !replaced.includes(defaultPersona), replaced);
      return "the custom instructions replaced the built-in prompt";
    });

    await runScenario("[#19067] --append-system-prompt keeps the built-in instructions", async (env) => {
      const args = ["--no-session", "--provider", "local", "--model", "mock-model"];
      const baseline = messageText(await printTurn(env, [...args, "hello"]), "system").join("\n");
      const appended = messageText(await printTurn(env, [...args, "--append-system-prompt", "Additional context", "hello"]), "system").join("\n");
      const addendum = "\n\n<addendum>\nAdditional context\n</addendum>";
      assert(appended.includes(addendum), appended);
      deepStrictEqual(appended.replace(addendum, ""), baseline);
      return "the model received the original instructions followed by the addition";
    });

    await runScenario("[#19070] --session-id becomes the saved transcript ID", async (env) => {
      await printTurn(env, ["--session-dir", env.sessionsDir, "--session-id", "orchestrated-session", "--provider", "local", "--model", "mock-model", "hello"]);
      const files = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: env.sessionsDir, absolute: true })];
      assert(files.length === 1, JSON.stringify(files));
      const [header] = parseJsonLines(readFileSync(files[0], "utf8"));
      assert(header?.type === "session" && header.id === "orchestrated-session", JSON.stringify(header));
      return "the persisted session header retained the exact ID";
    });

    for (const fixture of [
      { title: "[#19085] Missing session name reports a CLI error", args: ["--name"], error: "missing value for option '--name'" },
      { title: "[#19115] Invalid TUI mode is rejected", args: ["--tui-mode", "other"], error: "invalid value 'other' for '--tui-mode' (expected regular|fullscreen)" },
    ]) {
      await runScenario(fixture.title, async (env) => {
        const result = await runLiveCommand(bin, fixture.args, env);
        assert(result.code === 2 && result.stdout === "" && result.stderr.includes(fixture.error), JSON.stringify(result));
        assert(mock.requests.length === 0, "invalid arguments reached the model");
        return "Mito rejected the argument and identified the option on stderr";
      });
    }

    await runScenario("[#19082] -n names the session before the first prompt", async (env) => {
      const state = await rpcState(env, ["--provider", "local", "--model", "mock-model", "-n", "quick-session"]);
      assert(state.sessionName === "quick-session", JSON.stringify(state));
      return "RPC state exposed the requested session name";
    });

    await runScenario("[#19087] --no-session prevents transcript persistence", async (env) => {
      const args = ["--session-dir", env.sessionsDir, "--provider", "local", "--model", "mock-model"];
      const files = new Bun.Glob("**/*.jsonl");
      await printTurn(env, [...args, "--no-session", "ephemeral prompt"]);
      deepStrictEqual([...files.scanSync({ cwd: env.sessionsDir })], []);
      await printTurn(env, [...args, "persistent prompt"]);
      assert([...files.scanSync({ cwd: env.sessionsDir })].length === 1, "control run did not persist a transcript");
      return "only the control run created a transcript";
    });

    await runScenario("[#19107] -nc suppresses project context files", async (env) => {
      const marker = "Project context fixture must be visible.";
      writeFileSync(join(env.cwd, "AGENTS.md"), marker);
      const args = ["--no-session", "--provider", "local", "--model", "mock-model", "--approve"];
      const normal = await printTurn(env, [...args, "hello"]);
      const disabled = await printTurn(env, [...args, "-nc", "hello"]);
      assert(messageText(normal, "system").join("\n").includes(marker), JSON.stringify(normal.messages));
      assert(!messageText(disabled, "system").join("\n").includes(marker), JSON.stringify(disabled.messages));
      return "only the control request included the project context";
    });

    const toolNames = (request: CapturedRequest) =>
      ((request.body.tools ?? []) as Array<{ function: { name: string } }>).map(tool => tool.function.name);
    await runScenario("[#19128] -xt excludes every named tool", async (env) => {
      const args = ["--no-session", "--provider", "local", "--model", "mock-model"];
      const baseline = toolNames(await printTurn(env, [...args, "hello"]));
      assert(baseline.includes("read") && baseline.includes("bash"), JSON.stringify(baseline));
      const filtered = toolNames(await printTurn(env, [...args, "-xt", "read,bash", "hello"]));
      deepStrictEqual(filtered, baseline.filter(name => name !== "read" && name !== "bash"));
      return "both named tools were removed and every other tool stayed available";
    });

    // settings-manager.test.ts
    await runScenario("[#21212] Global settings sessionDir controls the transcript path", async (env) => {
      const directory = join(env.root, "global-sessions");
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ sessionDir: directory }));
      const args = ["--provider", "local", "--model", "mock-model"];
      const state = await rpcState(env, args);
      assert(typeof state.sessionFile === "string" && dirname(state.sessionFile) === directory, JSON.stringify(state));
      await printTurn(env, [...args, "save to the configured directory"]);
      const files = [...new Bun.Glob("*.jsonl").scanSync({ cwd: directory, absolute: true })];
      assert(files.length === 1 && readFileSync(files[0], "utf8").includes("save to the configured directory"),
        JSON.stringify(files));
      return "RPC and the persisted transcript used the exact configured directory";
    });

    // model-resolver.test.ts and model-registry.test.ts
    await runScenario("[#20180] Explicit provider prefix is stripped once from an unlisted model ID", async (env) => {
      const result = await runPrint(env, ["--no-session", "--provider", "local", "--model", "local/vendor/ghost-model", "hello"]);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n",
        stderr: 'Model "vendor/ghost-model" not found for provider "local". Using custom model id.\n' });
      assert(mock.requests.length === 1, "expected one model request");
      const [request] = mock.requests;
      assert(request.body.model === "vendor/ghost-model" && request.headers.authorization === "Bearer test-key", JSON.stringify(request.body));
      return "the request used the selected provider and retained the vendor prefix";
    });

    for (const fixture of [
      { title: "[#20179] An unrecognized thinking suffix remains in the model ID", model: "mock-model:extended", flags: [], expected: "mock-model:extended", level: "off" },
      { title: "[#20189] A valid thinking suffix selects the level for an explicit provider", model: "vendor/custom:high", flags: [], expected: "vendor/custom", level: "high" },
      { title: "[#20190] Explicit thinking preserves the colon suffix as part of the model ID", model: "vendor/custom:high", flags: ["--thinking", "medium"], expected: "vendor/custom:high", level: "medium" },
    ]) {
      await runScenario(fixture.title, async (env) => {
        const state = await rpcState(env, ["--no-session", "--provider", "local", "--model", fixture.model, ...fixture.flags],
          `Model "${fixture.expected}" not found for provider "local". Using custom model id.\n`);
        const model = state.model as Record<string, unknown>;
        assert(model?.provider === "local" && model.id === fixture.expected && state.thinkingLevel === fixture.level, JSON.stringify(state));
        return "RPC state reported the expected provider, model ID, and thinking level";
      });
    }

    await runScenario("[#20108] A custom model can override its provider endpoint", async (env) => {
      const modelUrl = mock.baseUrl.replace(/\/v1$/, "/model");
      writeModels(env.agentDir, { local: { ...localProvider, models: [
        { id: "model-endpoint", baseUrl: modelUrl }, { id: "provider-endpoint" },
      ] } });
      for (const [model, path] of [["model-endpoint", "/model/chat/completions"], ["provider-endpoint", "/v1/chat/completions"]]) {
        const request = await printTurn(env, ["--no-session", "--provider", "local", "--model", model, "hello"]);
        assert(request.path === path && request.body.model === model, JSON.stringify({ path: request.path, model: request.body.model }));
      }
      return "the selected model used its own endpoint and its sibling inherited the provider endpoint";
    });

    await runScenario("[#20155] A literal models.json key authenticates without an environment variable", async (env) => {
      writeModels(env.agentDir, { local: { ...localProvider, apiKey: "literal_api_key_value" } });
      const request = await printTurn(env, ["--no-session", "--provider", "local", "--model", "mock-model", "hello"]);
      assert(request.headers.authorization === "Bearer literal_api_key_value", JSON.stringify(request.headers));
      return "the config key reached the provider verbatim";
    });

    // export-html-cost.test.ts and export-html-embedded-scripts.test.ts
    const exportFixture = async (env: IsolatedEnv, entries: Array<Record<string, unknown>>) => {
      const timestamp = new Date(0).toISOString();
      const header = { type: "session", version: 3, id: "usage-fixture", cwd: env.cwd, timestamp };
      const lines = entries.map((entry, i) => ({ id: `entry-${i}`, parentId: i === 0 ? null : `entry-${i - 1}`, timestamp, ...entry }));
      writeFileSync(join(env.cwd, "usage.jsonl"), [header, ...lines].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const result = await runLiveCommand(bin, ["--export", "usage.jsonl"], env);
      deepStrictEqual(result, { code: 0, stdout: `Exported to ${join(env.cwd, "usage.html")}\n`, stderr: "" });
      return readFileSync(join(env.cwd, "usage.html"), "utf8");
    };
    const recordedUsage = (input: number, output: number, total: number) => ({
      input, output, cacheRead: 0, cacheWrite: 0,
      cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
    });

    await runScenario("[#19550] HTML export counts usage outside assistant messages", async (env) => {
      const html = await exportFixture(env, [
        { type: "message", message: { role: "assistant", content: [], usage: recordedUsage(1000, 100, 0.1) } },
        { type: "message", message: { role: "toolResult", content: [], usage: recordedUsage(300, 30, 0.01) } },
        { type: "usage", usage: recordedUsage(2000, 10, 0.02) },
        { type: "compaction", firstKeptEntryId: "entry-0", usage: recordedUsage(4000, 400, 0.05) },
        { type: "branch_summary", fromId: "entry-0", usage: recordedUsage(500, 50, 0.004) },
        { type: "compaction", firstKeptEntryId: "entry-0" },
        { type: "message", message: { role: "toolResult", content: [] } },
      ]);
      const embedded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
      assert(embedded, "HTML export is missing session data");
      const { entryCount, usage } = JSON.parse(embedded[1]).stats;
      assert(entryCount === 7 && usage.input === 7800 && usage.output === 590 &&
        Math.abs(usage.cost.total - 0.184) < 1e-9, JSON.stringify({ entryCount, usage }));
      return "all seven entries and the non-assistant costs appeared in export statistics";
    });

    await runScenario("[#19552] HTML export retains the dollar sign in the displayed cost", async (env) => {
      const html = await exportFixture(env, [
        { type: "message", message: { role: "assistant", content: [], usage: recordedUsage(100, 10, 0.125) } },
      ]);
      assert(html.includes("Cost: $0.125</span>"), "HTML header omitted the currency prefix or the recorded cost");
      return "the HTML header displayed the exact cost with its currency prefix";
    });

    // suite/regressions/7290-json-stream-linear.test.ts
    await runScenario("[#21751] JSON message updates carry deltas and grow linearly", async (env) => {
      const measure = async (size: number) => {
        const reply = "x".repeat(size);
        mock.reset();
        mock.setTurns([{ text: reply, textChunkSize: 100 }]);
        const result = await runLiveCommand(bin, ["--offline", "--no-session", "--provider", "local",
          "--model", "mock-model", "--mode", "json", "respond"], env);
        assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
        const updates = parseJsonLines(result.stdout).filter(event => event.type === "message_update");
        const deltas: string[] = [];
        for (const update of updates) {
          const event = update.assistantMessageEvent as Record<string, unknown>;
          assert(event && !("message" in update) && !("partial" in event), JSON.stringify(update));
          if (event.type === "text_delta" && typeof event.delta === "string") deltas.push(event.delta);
        }
        assert(deltas.length > 1 && deltas.join("") === reply, "JSON deltas did not reconstruct the streamed reply");
        return updates.reduce((bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)), 0);
      };
      const small = await measure(2_000);
      const large = await measure(4_000);
      assert(large > small && large / small < 2.2, `update bytes: ${small} for 2,000 and ${large} for 4,000`);
      return "doubling the reply kept serialized updates below 2.2 times the size";
    });

    // flush-stdout.test.ts
    await runScenario("[#19705] Print flushes output larger than the OS pipe buffer before exiting", async (env) => {
      const reply = "x".repeat(4 * 1024 * 1024) + "END";
      mock.setTurns([{ text: reply, textChunkSize: 32_768 }]);
      const result = await runPrint(env, ["--no-session", "--provider", "local", "--model", "mock-model", "long reply"]);
      assert(result.code === 0 && result.stderr === "", `exit=${result.code}: ${result.stderr}`);
      assert(mock.requests.length === 1 && mock.requests[0].contentChunksSent === Math.ceil(reply.length / 32_768),
        "the fixture did not complete its response in one request");
      assert(result.stdout === reply + "\n", `expected ${reply.length + 1} output bytes, got ${result.stdout.length}`);
      return "the full 4 MiB reply and end marker reached stdout";
    });

    // Batch 5: Pi 1.12.0 CLI, print, settings, model/auth resolution, and export.
    const localArgs = ["--provider", "local", "--model", "mock-model"];
    const ephemeralArgs = ["--no-session", ...localArgs];

    // agent-dir-arg.test.ts and args.test.ts
    await runScenario("[#18973] Startup uses the configured agent directory without a CLI override", async (env) => {
      const configured = join(env.root, "configured-agent");
      writeModels(configured, { local: { ...localProvider, models: [{ id: "configured-model" }] } });
      env.env.PI_CODING_AGENT_DIR = configured;
      const request = await printTurn(env, ["--no-session", "--provider", "local", "--model", "configured-model", "hello"]);
      assert(request.body.model === "configured-model" && request.headers.authorization === "Bearer batch-fixture-key", JSON.stringify(request.body));
      return "startup took both the model and the credential from the configured directory";
    });

    await runScenario("[#19056] -p selects print even with an explicit TUI mode", async (env) => {
      const result = await runLiveCommand(bin, ["--offline", ...ephemeralArgs, "--mode", "tui", "-p", "hello"], env);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n", stderr: "" });
      assert(mock.requests.length === 1, "expected exactly one non-interactive turn");
      deepStrictEqual(messageText(mock.requests[0], "user"), ["hello"]);
      return "the shorthand ran one turn and returned its reply on stdout";
    });

    await runScenario("[#19059] --continue loads the latest saved conversation", async (env) => {
      const args = ["--session-dir", env.sessionsDir, ...localArgs];
      await printTurn(env, [...args, "first saved message"]);
      const request = await printTurn(env, [...args, "--continue", "continue now"]);
      deepStrictEqual(messageText(request, "user"), ["first saved message", "continue now"]);
      deepStrictEqual(messageText(request, "assistant"), ["mock default response"]);
      return "the continued request included the saved prompt and reply";
    });

    await runScenario("[#19077] Invalid and empty --mode values are rejected even before --version", async (env) => {
      for (const mode of ["yaml", ""]) {
        const result = await runLiveCommand(bin, ["--mode", mode, "--version"], env);
        deepStrictEqual(result, { code: 2, stdout: "", stderr: invalidModeStderr(mode) });
      }
      deepStrictEqual(mock.requests, []);
      return "both values produced a mode diagnostic before dispatch";
    });

    await runScenario("[#19079] --mode recognizes a following option as a missing value", async (env) => {
      const result = await runLiveCommand(bin, ["--mode", "--version"], env);
      assert(result.code === 2 && result.stdout === "" &&
        result.stderr.includes("missing value for option '--mode'"), JSON.stringify(result));
      deepStrictEqual(mock.requests, []);
      return "the diagnostic identified the missing mode value";
    });

    await runScenario("[#19104] --no-prompt-templates sends a slash prompt through literally", async (env) => {
      const prompts = join(env.agentDir, "prompts");
      mkdirSync(prompts);
      writeFileSync(join(prompts, "compose.md"), "Expanded prompt: $1");
      const normal = await printTurn(env, [...ephemeralArgs, "/compose fixture"]);
      const disabled = await printTurn(env, [...ephemeralArgs, "--no-prompt-templates", "/compose fixture"]);
      deepStrictEqual(messageText(normal, "user"), ["Expanded prompt: fixture"]);
      deepStrictEqual(messageText(disabled, "user"), ["/compose fixture"]);
      return "template expansion happened only in the control turn";
    });

    await runScenario("[#19118] --no-tools suppresses the available tools", async (env) => {
      const baseline = toolNames(await printTurn(env, [...ephemeralArgs, "hello"]));
      assert(baseline.includes("read") && baseline.includes("bash"), JSON.stringify(baseline));
      deepStrictEqual(toolNames(await printTurn(env, [...ephemeralArgs, "--no-tools", "hello"])), []);
      return "the model received no tool definitions with the flag enabled";
    });

    await runScenario("[#19123] -t sends only the requested built-in tools", async (env) => {
      const request = await printTurn(env, [...ephemeralArgs, "-t", "read,bash", "hello"]);
      deepStrictEqual(toolNames(request).sort(), ["bash", "read"]);
      return "the model saw both named tools";
    });

    await runScenario("[#19124] -t accepts additive and subtractive tool modifiers", async (env) => {
      const baseline = toolNames(await printTurn(env, [...ephemeralArgs, "hello"]));
      assert(baseline.includes("write") && !baseline.includes("grep"), JSON.stringify(baseline));
      const modified = toolNames(await printTurn(env, [...ephemeralArgs, "-t", "+grep,-write", "hello"]));
      deepStrictEqual(modified.sort(), [...baseline.filter(name => name !== "write"), "grep"].sort());
      return "the model gained grep and lost write while keeping the other tools";
    });

    // settings-manager.test.ts
    await runScenario("[#21206] Approved project settings replace the global default tool selection", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "bash"] }));
      const initial = await printTurn(env, [...ephemeralArgs, "--approve", "hello"]);
      deepStrictEqual(toolNames(initial).sort(), ["bash", "read"]);
      const project = join(env.cwd, ".pi");
      mkdirSync(project);
      writeFileSync(join(project, "settings.json"), JSON.stringify({ defaultTools: ["grep"] }));
      const overridden = await printTurn(env, [...ephemeralArgs, "--approve", "hello"]);
      deepStrictEqual(toolNames(overridden), ["grep"]);
      return "the project replaced the global list in the model request";
    });

    await runScenario("[#21209] Project and CLI modifiers layer over configured defaults", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "bash", "+find"] }));
      const project = join(env.cwd, ".pi");
      mkdirSync(project);
      writeFileSync(join(project, "settings.json"), JSON.stringify({ defaultTools: ["-find", "+grep"] }));
      const args = [...ephemeralArgs, "--approve"];
      deepStrictEqual(toolNames(await printTurn(env, [...args, "hello"])).sort(), ["bash", "grep", "read"]);
      deepStrictEqual(toolNames(await printTurn(env, [...args, "--tools", "+find", "hello"])).sort(), ["bash", "find", "grep", "read"]);
      return "project modifiers applied first and the CLI could restore the removed tool";
    });

    // auth-storage.test.ts and model-registry.test.ts
    const printKey = (env: IsolatedEnv, provider = "local") =>
      runLiveCommand(bin, ["auth", "print-api-key", "--provider", provider], env);

    await runScenario("[#19196] Auth storage resolves an environment-backed API key", async (env) => {
      env.env.TEST_AUTH_STORAGE_KEY = "environment-key";
      const auth = { local: { type: "api_key", key: "$TEST_AUTH_STORAGE_KEY" } };
      const path = join(env.agentDir, "auth.json");
      writeFileSync(path, JSON.stringify(auth), { mode: 0o600 });
      deepStrictEqual(await printKey(env), { code: 0, stdout: "environment-key\n", stderr: "" });
      deepStrictEqual(JSON.parse(readFileSync(path, "utf8")), auth);
      return "the CLI resolved the stored reference and left the stored reference intact";
    });

    await runScenario("[#19227] Auth mutation rejects a malformed credential file and preserves its bytes", async (env) => {
      const path = join(env.agentDir, "auth.json");
      const malformed = "{invalid-json";
      writeFileSync(path, malformed, { mode: 0o600 });
      const result = await runLiveCommand(bin, ["auth", "logout", "openai"], env);
      assert(result.code === 1 && result.stdout === "" && result.stderr.includes("auth"), JSON.stringify(result));
      deepStrictEqual(readFileSync(path, "utf8"), malformed);
      return "logout failed and the malformed file remained byte-for-byte intact";
    });

    await runScenario("[#20143] A command-backed models.json key uses command stdout", async (env) => {
      writeModels(env.agentDir, { local: { ...localProvider, apiKey: "!printf 'command-key\\n'" } });
      const request = await printTurn(env, [...ephemeralArgs, "hello"]);
      assert(request.headers.authorization === "Bearer command-key", JSON.stringify(request.headers));
      return "the provider received the credential emitted by the configured command";
    });

    await runScenario("[#20145] A multiline command-backed key retains its interior newline", async (env) => {
      writeModels(env.agentDir, { local: { ...localProvider, apiKey: "!printf 'line1\\nline2'" } });
      deepStrictEqual(await printKey(env), { code: 0, stdout: "line1\nline2\n", stderr: "" });
      return "auth print returned both lines in the resolved key";
    });

    await runScenario("[#20149] A models.json key can reference an environment variable", async (env) => {
      env.env.TEST_API_KEY_12345 = "env-api-key-value";
      writeModels(env.agentDir, { local: { ...localProvider, apiKey: "$TEST_API_KEY_12345" } });
      const request = await printTurn(env, [...ephemeralArgs, "hello"]);
      assert(request.headers.authorization === "Bearer env-api-key-value", JSON.stringify(request.headers));
      return "the configured variable became the request credential";
    });

    await runScenario("[#20097] A custom catalog entry replaces a built-in model with the same ID", async (env) => {
      env.env.OPENAI_API_KEY = "catalog-key";
      const args = ["--offline", "--list-models", "gpt-4o"];
      const exactRows = (stdout: string) => stdout.split("\n").filter(line => line.startsWith("openai\tgpt-4o\t"));
      const baseline = await runLiveCommand(bin, args, env);
      assert(baseline.code === 0 && baseline.stderr === "" && exactRows(baseline.stdout).length === 1, JSON.stringify(baseline));
      writeModels(env.agentDir, {
        openai: { ...localProvider, models: [{ id: "gpt-4o", contextWindow: 12345, maxTokens: 512 }] },
      });
      const list = await runLiveCommand(bin, args, env);
      assert(list.code === 0 && list.stderr === "", JSON.stringify(list));
      deepStrictEqual(exactRows(list.stdout).map(line => line.split("\t").slice(0, 4)), [["openai", "gpt-4o", "12345", "512"]]);
      const request = await printTurn(env, ["--no-session", "--provider", "openai", "--model", "gpt-4o", "hello"]);
      assert(request.body.model === "gpt-4o" && request.path === "/v1/chat/completions", JSON.stringify(request.body));
      return "one replacement row remained and the selected model called the replacement endpoint";
    });

    // model-resolver.test.ts
    await runScenario("[#20188] An invalid fallback thinking suffix stays in the custom model ID", async (env) => {
      const id = "vendor/custom:invalid";
      const result = await runPrint(env, ["--no-session", "--model", `local/${id}`, "hello"]);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n",
        stderr: `Model "${id}" not found for provider "local". Using custom model id.\n` });
      assert(mock.requests.length === 1 && mock.requests[0].body.model === id, JSON.stringify(mock.requests));
      const state = await rpcState(env, ["--no-session", "--model", `local/${id}`], result.stderr);
      const model = state.model as { provider: string; id: string };
      assert(model?.provider === "local" && model.id === id && state.thinkingLevel === "off", JSON.stringify(state));
      return "implicit provider resolution preserved the suffix and left thinking off";
    });

    // export-html-skill-block.test.ts and export-html-whitespace.test.ts
    const exportSkill = (env: IsolatedEnv, prompt = "Inspect the fixture.") => exportFixture(env, [{
      type: "message", message: {
        role: "user",
        content: [{ type: "text", text: `<skill name="inspect" location="/fixture/SKILL.md">\n# Skill instructions\n\nUse **care**.\n</skill>\n\n${prompt}` }],
      },
    }]);
    const transcriptHtml = (html: string) => {
      const section = html.match(/<section id="messages">([\s\S]*?)<\/section>/);
      assert(section, "the export omitted the transcript section");
      return section[1];
    };

    await runScenario("[#19553] HTML renders the prompt without its structural skill wrapper", async (env) => {
      const transcript = transcriptHtml(await exportSkill(env));
      assert(transcript.includes("Inspect the fixture.") && !/<\/?skill[\s>]|&lt;\/?skill[\s&]/.test(transcript), transcript);
      return "the visible transcript included the prompt and omitted the wrapper tags";
    });

    await runScenario("[#19554] HTML renders the skill and user prompt as separate sibling blocks", async (env) => {
      const transcript = transcriptHtml(await exportSkill(env));
      assert(/class="skill-invocation"[\s\S]*?<\/div><\/div>\s*<div class="msg user user-message"[\s\S]*?Inspect the fixture\./.test(transcript), transcript);
      const skillOnly = transcriptHtml(await exportSkill(env, ""));
      assert(skillOnly.includes('class="skill-invocation"') && !skillOnly.includes("user-message"), skillOnly);
      return "a sibling user block appeared only with a user prompt";
    });

    await runScenario("[#19555] HTML renders skill instructions as Markdown", async (env) => {
      const transcript = transcriptHtml(await exportSkill(env));
      assert(transcript.includes("<h1>Skill instructions</h1>") && transcript.includes("Use <strong>care</strong>."), transcript);
      return "the skill body rendered both its Markdown heading and emphasis";
    });

    await runScenario("[#19556] HTML sidebar shows both the skill name and its user prompt", async (env) => {
      const sidebar = (await exportSkill(env)).match(/<aside id="sidebar">([\s\S]*?)<\/aside>/);
      assert(sidebar?.[1].match(/tree-role-skill[\s\S]*?inspect[\s\S]*?Inspect the fixture\./), JSON.stringify(sidebar));
      return "the exported tree displayed the skill badge, name, and prompt";
    });

    await runScenario("[#19561] HTML preserves tool output whitespace on the line elements", async (env) => {
      const html = await exportFixture(env, [{
        type: "message", message: { role: "toolResult", toolName: "bash", toolCallId: "fixture",
          content: [{ type: "text", text: "  keep  spaces\n    keep indentation" }], isError: false },
      }]);
      const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
      assert(css?.match(/\.output-preview > div:not\(\.expand-hint\),\s*\.output-full > div:not\(\.expand-hint\)\s*\{[^}]*white-space:\s*pre-wrap/), "line-level wrapping rule missing");
      assert(/\.ansi-line\s*\{[^}]*white-space:\s*pre;/.test(css), "the ANSI line rule did not preserve whitespace");
      assert(!/\.output-preview,\s*\.output-full\s*\{[^}]*white-space:\s*pre-wrap/.test(css), "container-level wrapping would preserve template whitespace");
      const transcript = transcriptHtml(html);
      assert(transcript.includes(">  keep  spaces</div>") && transcript.includes(">    keep indentation</div>"), transcript);
      return "the generated CSS applies whitespace preservation to individual lines, and the content kept its spaces";
    });

    await runScenario("[#19562] HTML emits adjacent ANSI lines without inserted source whitespace", async (env) => {
      const html = await exportFixture(env, [{
        type: "message", message: { role: "toolResult", toolName: "bash", toolCallId: "fixture",
          content: [{ type: "text", text: "one\ntwo" }], isError: false },
      }]);
      const transcript = transcriptHtml(html);
      assert(transcript.includes('<div class="ansi-line">one</div><div class="ansi-line">two</div>'), transcript);
      return "the two output lines occupied adjacent ANSI line elements";
    });

    // export-html-system-messages.test.ts
    await runScenario("[#19559] HTML treats a compaction snapshot as earlier system state", async (env) => {
      const system = { type: "message", message: { role: "system", content: "Post-compaction system instructions" } };
      const control = transcriptHtml(await exportFixture(env, [system]));
      assert(control.includes("<summary>System Prompt</summary>"), control);
      const snapshot = { role: "system", content: "Earlier system instructions" };
      const html = await exportFixture(env, [
        { type: "compaction", firstKeptEntryId: "entry-0", summary: "Earlier conversation", tokensBefore: 42, systemMessage: snapshot },
        system,
      ]);
      const after = transcriptHtml(html);
      const update = after.match(/<article class="msg system" id="entry-entry-1"[\s\S]*?<\/article>/)?.[0];
      assert(update?.includes("<summary>System Update</summary>") && update.includes(system.message.content), after);
      return "the same system entry was labeled as an update after the compaction snapshot";
    });

    // Batch 6: Pi 1.12.0 prompt templates, resources, print lifecycle, and exports.
    const writeResource = (root: string, relativePath: string, contents: string) => {
      const path = join(root, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
      return path;
    };

    const expandTemplate = async (env: IsolatedEnv, body: string, args = "") => {
      writeResource(env.agentDir, "prompts/fixture.md", body);
      const request = await printTurn(env, [...ephemeralArgs, args ? `/fixture ${args}` : "/fixture"]);
      return messageText(request, "user");
    };

    // prompt-templates.test.ts. Inspect the exact model-facing prompt.
    await runScenario("Both all-argument placeholders expand the same argument list", async (env) => {
      deepStrictEqual(await expandTemplate(env, "Test: $@", "foo bar baz"), ["Test: foo bar baz"]);
      deepStrictEqual(await expandTemplate(env, "Test: $ARGUMENTS", "foo bar baz"), ["Test: foo bar baz"]);
      return "each placeholder produced the same exact prompt";
    });

    await runScenario("A template can mix both all-argument placeholders", async (env) => {
      deepStrictEqual(await expandTemplate(env, "$@ and $ARGUMENTS", "a b"), ["a b and a b"]);
      return "both placeholders expanded in one model request";
    });

    await runScenario("Expansion keeps spaces inside multiple quoted arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "$ARGUMENTS", '"first arg" "second arg"'), ["first arg second arg"]);
      return "the model received both arguments without their quote delimiters";
    });

    await runScenario("The long all-arguments form expands a single value", async (env) => {
      deepStrictEqual(await expandTemplate(env, "Test: $ARGUMENTS", "only"), ["Test: only"]);
      return "one word replaced the long placeholder";
    });

    await runScenario("The short all-arguments form expands a single value", async (env) => {
      deepStrictEqual(await expandTemplate(env, "Test: $@", "only"), ["Test: only"]);
      return "one word replaced the short placeholder";
    });

    await runScenario("Numbered placeholders use one-based positions", async (env) => {
      deepStrictEqual(await expandTemplate(env, "$1 $2 $3", "a b c"), ["a b c"]);
      return "three distinct positions reached the model in order";
    });

    await runScenario("Numbered and wildcard placeholders expand together", async (env) => {
      deepStrictEqual(await expandTemplate(env, "$1: $@ ($ARGUMENTS)", "first second third"), [
        "first: first second third (first second third)",
      ]);
      return "the positional value and both complete lists expanded";
    });

    await runScenario("Arguments do not change a template with no placeholders", async (env) => {
      deepStrictEqual(await expandTemplate(env, "Just plain text", "a b"), ["Just plain text"]);
      return "the prompt consisted of the template body alone";
    });

    await runScenario("A template may consist entirely of placeholders", async (env) => {
      deepStrictEqual(await expandTemplate(env, "$1 $2 $@", "a b c"), ["a b a b c"]);
      return "the substituted arguments formed the entire prompt";
    });

    await runScenario("Slices without a length consume every argument from the start index", async (env) => {
      deepStrictEqual(await expandTemplate(env, "${@:2}", "a b c d"), ["b c d"]);
      deepStrictEqual(await expandTemplate(env, "${@:1}", "a b c"), ["a b c"]);
      deepStrictEqual(await expandTemplate(env, "${@:3}", "a b c d"), ["c d"]);
      return "starting at the first, second, or third argument retained the full suffix";
    });

    await runScenario("Array slices can follow numbered arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "$1: ${@:2}", "cmd arg1 arg2"), ["cmd: arg1 arg2"]);
      deepStrictEqual(await expandTemplate(env, "$1 $2 ${@:3}", "a b c d"), ["a b c d"]);
      return "explicit leading arguments combined with the remaining suffix";
    });

    await runScenario("A slice expands to empty when the command has no arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "before[${@:1}][${@:2}]after"), ["before[][]after"]);
      return "both slice positions expanded to empty strings";
    });

    await runScenario("A one-argument list has an empty slice at position two", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[${@:1}][${@:2}]", "only"), ["[only][]"]);
      return "only the slice starting at position one contained the argument";
    });

    await runScenario("A slice expands inside surrounding template text", async (env) => {
      deepStrictEqual(await expandTemplate(env, "Process ${@:2} with $1", "tool file1 file2"), [
        "Process file1 file2 with tool",
      ]);
      return "the argument suffix landed between the literal words";
    });

    await runScenario("An oversized slice length stops at the last argument", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[${@:2:9999}]", "a b c"), ["[b c]"]);
      return "the large length produced the available suffix";
    });

    await runScenario("Ordinary spaces split positional template arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$3][$4]", "a b c"), ["[a][b][c][]"]);
      return "three separate fields were populated";
    });

    await runScenario("A double-quoted argument occupies one template slot", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$3]", '"first arg" second'), ["[first arg][second][]"]);
      return "the embedded space stayed in the first argument";
    });

    await runScenario("A single-quoted argument occupies one template slot", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$3]", "'first arg' second"), ["[first arg][second][]"]);
      return "the single-quoted text stayed in the first argument";
    });

    await runScenario("[#20738] A template invoked without argument text has empty positional slots", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$ARGUMENTS]"), ["[][][]"]);
      return "neither positional nor wildcard expansion found an argument";
    });

    await runScenario("Consecutive spaces do not create extra template slots", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$3][$4]", "a  b   c"), ["[a][b][c][]"]);
      return "repeated interior spaces acted as single separators";
    });

    await runScenario("Tabs split unquoted template arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$3]", "a\tb\tc"), ["[a][b][c]"]);
      return "each tab-delimited field landed in its own position";
    });

    await runScenario("Template arguments preserve CJK text, emoji, and accents", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$3]", "日本語 🎉 café"), ["[日本語][🎉][café]"]);
      return "all three Unicode arguments reached the provider intact";
    });

    await runScenario("Blank lines separate unquoted template arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$1][$2][$3][$4]", "label-2\n\nHere is some description"), [
        "[label-2][Here][is][some]",
      ]);
      return "the two newlines separated arguments without adding empty slots";
    });

    await runScenario("[#20750] Trailing spaces do not add empty template arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$@]", "a b c   "), ["[a b c]"]);
      return "the all-arguments value ended at the last word";
    });

    await runScenario("[#20751] Leading spaces do not add empty template arguments", async (env) => {
      deepStrictEqual(await expandTemplate(env, "[$@]", "   a b c"), ["[a b c]"]);
      return "the all-arguments value started at the first word";
    });

    await runScenario("Quoted arguments and positional substitution compose in a real print prompt", async (env) => {
      deepStrictEqual(await expandTemplate(env, "Create component $1 with features: $ARGUMENTS",
        'Button "onClick handler" "disabled support"'), [
        "Create component Button with features: Button onClick handler disabled support",
      ]);
      return "the request contained the complete expanded component instruction";
    });

    const batchCommands = async (env: IsolatedEnv, args: string[] = []) => {
      const result = await runLiveCommand(bin, [
        "--offline", "--no-mcp", "--no-extensions", "--mode", "rpc", ...ephemeralArgs, ...args,
      ], env, '{"id":"resources","type":"get_commands"}\n');
      assert(result.code === 0, JSON.stringify(result));
      const response = parseJsonLines(result.stdout).find(event => event.id === "resources");
      assert(response?.success === true, JSON.stringify(result));
      const data = response.data as { commands: Array<{ name: string; source: string; description: string; path: string }> };
      return { commands: data.commands, stderr: result.stderr };
    };

    // frontmatter.test.ts and prompt-templates.test.ts
    await runScenario("[#19746] Prompt metadata strips YAML quotes and keeps the template body", async (env) => {
      const path = writeResource(env.agentDir, "prompts/fixture.md",
        '---\ndescription: "A prompt: with punctuation"\n---\nWrite a line.');
      const { commands, stderr } = await batchCommands(env);
      assert(stderr === "", stderr);
      deepStrictEqual(commands.find(command => command.name === "fixture"), {
        name: "fixture", source: "prompt", path, description: "A prompt: with punctuation",
      });
      const request = await printTurn(env, [...ephemeralArgs, "/fixture"]);
      deepStrictEqual(messageText(request, "user"), ["Write a line."]);
      return "RPC exposed the parsed description and print used the body";
    });

    await runScenario("[#19747] Windows line endings are normalized in prompt frontmatter and body", async (env) => {
      const source = "---\r\ndescription: Windows file\r\n---\r\nFirst line.\r\nSecond line.\r\n";
      writeResource(env.agentDir, "prompts/fixture.md", source);
      const { commands } = await batchCommands(env);
      assert(commands.find(command => command.name === "fixture")?.description === "Windows file", JSON.stringify(commands));
      const request = await printTurn(env, [...ephemeralArgs, "/fixture"]);
      deepStrictEqual(messageText(request, "user"), ["First line.\nSecond line."]);
      return "the catalog and client request used normalized text";
    });

    await runScenario("[#19748] Invalid frontmatter reports a source location", async (env) => {
      const path = writeResource(env.agentDir, "prompts/test-invalid.md",
        "---\ndescription: Broken: unquoted colon\n---\nDiscard this.");
      const { commands, stderr } = await batchCommands(env);
      assert(!commands.some(command => command.name === "test-invalid"), JSON.stringify(commands));
      assert(stderr.includes(path) && /line 1, column 14/.test(stderr), stderr);
      return "the RPC startup diagnostic named the malformed file and YAML position";
    });

    await runScenario("[#19749] Literal YAML block values retain line breaks in a prompt description", async (env) => {
      writeResource(env.agentDir, "prompts/fixture.md", "---\ndescription: |\n  first line\n  second line\n---\nPrompt body");
      const { commands, stderr } = await batchCommands(env);
      assert(stderr === "", stderr);
      assert(commands.find(command => command.name === "fixture")?.description === "first line\nsecond line\n", JSON.stringify(commands));
      const request = await printTurn(env, [...ephemeralArgs, "/fixture"]);
      deepStrictEqual(messageText(request, "user"), ["Prompt body"]);
      return "the literal scalar and the body retained their separate text";
    });

    await runScenario("[#19750] Incomplete frontmatter is kept in the model-facing template", async (env) => {
      const incomplete = "---\ndescription: Unterminated\nKeep this body.";
      deepStrictEqual(await expandTemplate(env, incomplete), [incomplete]);
      return "without a closing fence the entire template reached the model";
    });

    await runScenario("[#19751] Empty and comment-only frontmatter yield the body without any fields", async (env) => {
      deepStrictEqual(await expandTemplate(env, "---\n---\nThe first prompt."), ["The first prompt."]);
      deepStrictEqual(await expandTemplate(env, "---\n# Only a comment\n---\nThe next prompt."), ["The next prompt."]);
      const { commands, stderr } = await batchCommands(env);
      assert(stderr === "", stderr);
      assert(commands.find(command => command.name === "fixture")?.description === "The next prompt.", JSON.stringify(commands));
      return "both envelopes were removed and the description fell back to the body";
    });

    await runScenario("[#19752] A completed frontmatter envelope is stripped and its body trimmed", async (env) => {
      deepStrictEqual(await expandTemplate(env, "---\ndescription: fixture\n---\n\n  Read this.  \n\n"), ["Read this."]);
      return "the provider received the trimmed body with its metadata removed";
    });

    await runScenario("[#19753] A template without frontmatter preserves its outer whitespace", async (env) => {
      const body = "\n  A spaced prompt.  \n";
      deepStrictEqual(await expandTemplate(env, body), [body]);
      return "the exact unfenced template reached the provider";
    });

    await runScenario("A malformed Unicode-named prompt leaves its valid sibling usable", async (env) => {
      const invalid = writeResource(env.agentDir, "prompts/壊れた.md", "---\ndescription: Broken: value\n---\nInvalid body.");
      const valid = writeResource(env.agentDir, "prompts/確認.md", "Valid Unicode prompt.");
      const { commands, stderr } = await batchCommands(env);
      deepStrictEqual(commands.filter(command => command.source === "prompt").map(command => command.path), [valid]);
      assert(stderr.includes(invalid) && /line 1, column 14/.test(stderr), stderr);
      const result = await runPrint(env, [...ephemeralArgs, "/確認"]);
      assert(result.code === 0 && result.stdout === "mock default response\n" && result.stderr.includes(invalid), JSON.stringify(result));
      assert(mock.requests.length === 1, JSON.stringify(mock.requests));
      deepStrictEqual(messageText(mock.requests[0], "user"), ["Valid Unicode prompt."]);
      return "both startup paths identified the invalid file and print expanded its valid sibling";
    });

    const batchSystem = async (env: IsolatedEnv, args: string[] = []) =>
      messageText(await printTurn(env, [...ephemeralArgs, ...args, "Check resources."]), "system").join("\n");

    const skillFile = (root: string, name: string, description: string, metadata = "") =>
      writeResource(root, `skills/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${description}\n${metadata}---\nInstructions for ${name}.\n`);

    // resource-loader.test.ts and skills.test.ts
    await runScenario("A standalone Markdown skill is discovered under the active agent directory", async (env) => {
      const path = writeResource(env.agentDir, "skills/standalone.md",
        "---\nname: standalone\ndescription: Standalone instructions\n---\nA direct skill.");
      const system = await batchSystem(env);
      assert(system.includes("<name>standalone</name>") && system.includes(`<location>${path}</location>`), system);
      return "the prompt listed the standalone file as a skill";
    });

    await runScenario("[#20827] Trusted project prompts and skills win collisions with user resources", async (env) => {
      writeResource(env.agentDir, "prompts/duplicate.md", "Global collision prompt.");
      writeResource(join(env.cwd, ".pi"), "prompts/duplicate.md", "Project collision prompt.");
      skillFile(env.agentDir, "duplicate", "Global skill marker");
      const projectSkill = skillFile(join(env.cwd, ".pi"), "duplicate", "Project skill marker");
      const { commands } = await batchCommands(env, ["--approve"]);
      for (const [source, description] of [["prompt", "Project collision prompt."], ["skill", "Project skill marker"]]) {
        deepStrictEqual(commands.filter(command => command.source === source).map(command => command.description), [description]);
      }
      assert(commands.some(command => command.path === projectSkill), JSON.stringify(commands));
      return "the live resource catalog listed each trusted project winner once";
    });

    await runScenario("Directory context candidates are ignored in favor of an ancestor file", async (env) => {
      mkdirSync(join(env.cwd, "AGENTS.md"));
      mkdirSync(join(env.cwd, "AGENTS.override.md"));
      const path = writeResource(env.root, "AGENTS.md", "Ancestor instructions for directory candidates.");
      const system = await batchSystem(env, ["--approve"]);
      assert(system.includes(path) && system.includes("Ancestor instructions for directory candidates."), system);
      assert(!system.includes(join(env.cwd, "AGENTS.md")) && !system.includes(join(env.cwd, "AGENTS.override.md")), system);
      return "only the regular ancestor context file appeared in the prompt";
    });

    await runScenario("No-context mode omits both global and project context files", async (env) => {
      writeResource(env.agentDir, "AGENTS.md", "Global context marker");
      writeResource(env.cwd, "AGENTS.override.md", "Project override marker");
      const normal = await batchSystem(env, ["--approve"]);
      const restricted = await batchSystem(env, ["--approve", "--no-context-files"]);
      for (const marker of ["Global context marker", "Project override marker"]) {
        assert(normal.includes(marker) && !restricted.includes(marker), restricted);
      }
      return "context discovery was disabled in both scopes";
    });

    await runScenario("An untrusted workspace does not supply project prompts or skills", async (env) => {
      skillFile(env.agentDir, "user-skill", "Global skill marker");
      skillFile(join(env.cwd, ".pi"), "project-skill", "Project skill marker");
      writeResource(join(env.cwd, ".pi"), "prompts/project-prompt.md", "Untrusted project prompt.");
      const restricted = (await batchCommands(env)).commands;
      assert(restricted.some(command => command.name === "skill:user-skill"), JSON.stringify(restricted));
      assert(!restricted.some(command => command.name === "skill:project-skill" || command.name === "project-prompt"), JSON.stringify(restricted));
      const approved = (await batchCommands(env, ["--approve"])).commands;
      assert(approved.some(command => command.name === "skill:project-skill") &&
        approved.some(command => command.name === "project-prompt"), JSON.stringify(approved));
      return "the resource catalog added the project entries only with approval";
    });

    await runScenario("Trusted project SYSTEM.md supplies the model's system instructions", async (env) => {
      writeResource(env.agentDir, "SYSTEM.md", "Global system marker.");
      writeResource(join(env.cwd, ".pi"), "SYSTEM.md", "Project system marker.");
      const system = await batchSystem(env, ["--approve"]);
      assert(system.startsWith("Project system marker.") && !system.includes("Global system marker."), system);
      return "the project source supplied the system prefix";
    });

    await runScenario("Global SYSTEM.md supplies the system instructions without a project override", async (env) => {
      writeResource(env.agentDir, "SYSTEM.md", "Global custom system marker.");
      const system = await batchSystem(env);
      assert(system.startsWith("Global custom system marker."), system);
      return "the provider received the configured global system prefix";
    });

    await runScenario("A discovered APPEND_SYSTEM.md adds instructions after the global system prompt", async (env) => {
      writeResource(env.agentDir, "SYSTEM.md", "Primary system marker.");
      writeResource(join(env.cwd, ".pi"), "APPEND_SYSTEM.md", "Append system marker.");
      const system = await batchSystem(env, ["--approve"]);
      assert(system.startsWith("Primary system marker.") &&
        system.includes("<addendum>\nAppend system marker.\n</addendum>"), system);
      return "the addendum wrapped the discovered append instructions";
    });

    await runScenario("No-skills mode removes discovered skills and keeps explicit paths", async (env) => {
      skillFile(env.agentDir, "automatic", "Automatic skill marker");
      const explicit = skillFile(env.root, "manual", "Explicit skill marker");
      const normal = await batchSystem(env);
      const restricted = await batchSystem(env, ["--no-skills", "--skill", explicit]);
      assert(normal.includes("<name>automatic</name>") && !normal.includes("<name>manual</name>"), normal);
      assert(!restricted.includes("<name>automatic</name>") && restricted.includes("<name>manual</name>"), restricted);
      return "only the explicitly requested skill survived disabled discovery";
    });

    await runScenario("[#20861] A symlinked agent directory contributes shared context only once", async (env) => {
      writeResource(env.root, "AGENTS.md", "One shared context marker.");
      const link = join(env.home, "linked-agent");
      const { symlinkSync } = await import("node:fs");
      symlinkSync(env.root, link, "dir");
      writeModels(env.root, { local: localProvider });
      const system = await batchSystem(env, ["--approve", "--agent-dir", link]);
      deepStrictEqual(system.split("One shared context marker.").length, 2);
      assert(system.includes(join(link, "AGENTS.md")), system);
      return "the shared instructions appeared once at the global source path";
    });

    await runScenario("A valid directory skill is cataloged and can be invoked", async (env) => {
      const path = skillFile(env.agentDir, "valid-skill", "A valid skill description");
      const { commands, stderr } = await batchCommands(env);
      assert(stderr === "", stderr);
      deepStrictEqual(commands.find(command => command.name === "skill:valid-skill"), {
        name: "skill:valid-skill", source: "skill", path, description: "A valid skill description",
      });
      const [prompt] = messageText(await printTurn(env, [...ephemeralArgs, "/skill:valid-skill"]), "user");
      assert(prompt.includes(`<skill name="valid-skill" location="${path}">`) && prompt.includes("Instructions for valid-skill."), prompt);
      return "the catalog and model request identified the same discovered skill";
    });

    await runScenario("[#21258] Skill discovery keeps described files and excludes Unicode-blank descriptions", async (env) => {
      for (const name of ["build", "deploy", "release", "review", "test-case", "triage"]) {
        skillFile(env.agentDir, name, `Description for ${name}`);
      }
      const blank = skillFile(env.agentDir, "blank", "'　'");
      const invalid = writeResource(env.agentDir, "skills/no-description/SKILL.md", "---\nname: no-description\n---\nBody.");
      const { commands, stderr } = await batchCommands(env);
      deepStrictEqual(commands.filter(command => command.source === "skill").map(command => command.name).sort(),
        ["skill:build", "skill:deploy", "skill:release", "skill:review", "skill:test-case", "skill:triage"]);
      for (const path of [blank, invalid]) {
        assert(stderr.split("\n").some(line => line.includes(path) && line.includes("description is required")), stderr);
      }
      return "all six valid skills appeared and the two missing descriptions were diagnosed";
    });

    await runScenario("Model-hidden skills can still be invoked explicitly", async (env) => {
      const path = skillFile(env.agentDir, "private-skill", "A model-hidden skill", "disable-model-invocation: true\n");
      const request = await printTurn(env, [...ephemeralArgs, "/skill:private-skill"]);
      const system = messageText(request, "system").join("\n");
      const [prompt] = messageText(request, "user");
      assert(!system.includes("<name>private-skill</name>"), system);
      assert(prompt.includes(`<skill name="private-skill" location="${path}">`) && prompt.includes("Instructions for private-skill."), prompt);
      return "the hidden skill was absent from discovery instructions and available by command";
    });

    await runScenario("Skills are model-visible by default", async (env) => {
      skillFile(env.agentDir, "visible-by-default", "Default invocation policy");
      const system = await batchSystem(env);
      assert(system.includes("<name>visible-by-default</name>") && system.includes("Default invocation policy"), system);
      return "omitting the invocation flag left the skill visible";
    });

    await runScenario("[#21263] With no skills the system prompt has no available-skills block", async (env) => {
      const empty = await batchSystem(env);
      skillFile(env.agentDir, "control", "Control skill marker");
      const populated = await batchSystem(env);
      assert(!empty.includes("<available_skills>") && populated.includes("<available_skills>"), populated);
      return "only the populated environment emitted the skills block";
    });

    await runScenario("[#21264] Visible skill metadata is serialized as XML", async (env) => {
      const path = skillFile(env.agentDir, "xml-skill", "'Forms & <fields>'");
      const system = await batchSystem(env);
      assert(system.match(/<skill>\s*<name>xml-skill<\/name>\s*<description>Forms &amp; &lt;fields&gt;<\/description>/)
        && system.includes(`<location>${path}</location>`), system);
      return "skill metadata used XML elements and escaped ordinary punctuation";
    });

    await runScenario("An explicit skill file outside the discovery roots reaches the provider", async (env) => {
      const path = skillFile(env.root, "external", "External skill marker");
      const normal = await batchSystem(env);
      const explicit = await batchSystem(env, ["--skill", path]);
      assert(!normal.includes("<name>external</name>") && explicit.includes(`<location>${path}</location>`), explicit);
      return "the additional file became visible only when selected";
    });

    await runScenario("[#21271] A missing explicit skill path produces a diagnostic", async (env) => {
      const path = join(env.root, "missing-skill");
      const { commands, stderr } = await batchCommands(env, ["--skill", path]);
      assert(!commands.some(command => command.source === "skill"), JSON.stringify(commands));
      assert(stderr.includes(path) && /not found|does not exist/i.test(stderr), stderr);
      return "the RPC catalog stayed available and identified the missing path";
    });

    await runScenario("Explicit skill paths can start with a home shortcut", async (env) => {
      const path = skillFile(env.home, "home-only", "Home skill marker");
      const system = await batchSystem(env, ["--skill", "~/skills/home-only/SKILL.md"]);
      assert(system.includes("<name>home-only</name>") && system.includes(`<location>${path}</location>`), system);
      return "the location in the system prompt used the isolated home directory";
    });

    const batchSettings = (env: IsolatedEnv, values: Record<string, unknown>, root = env.agentDir) =>
      writeResource(root, "settings.json", JSON.stringify(values));

    // args.test.ts
    const assertInvalidSessionName = async (env: IsolatedEnv, name: string) => {
      const result = await runLiveCommand(bin, ["--offline", "--no-mcp", "--no-extensions", "--mode", "rpc", ...ephemeralArgs, "--name", name], env);
      deepStrictEqual(result, { code: 1, stdout: "", stderr: "Error: --name requires a non-empty value\n" });
    };

    await runScenario("[#19083] An explicit empty session name reaches session validation", async (env) => {
      await assertInvalidSessionName(env, "");
      return "startup rejected the empty name with the session name diagnostic";
    });

    await runScenario("[#19084] Session names trim outer whitespace and reject whitespace-only values", async (env) => {
      const named = await rpcState(env, [...ephemeralArgs, "--name", "  named session  "]);
      deepStrictEqual(named.sessionName, "named session");
      await assertInvalidSessionName(env, "   ");
      return "RPC exposed the trimmed name and startup rejected a whitespace-only name";
    });

    // default-tools-setting.test.ts
    await runScenario("defaultTools narrows the initial model-facing built-in selection", async (env) => {
      batchSettings(env, { defaultTools: ["grep", "find"] });
      const request = await printTurn(env, [...ephemeralArgs, "Check the available tools."]);
      deepStrictEqual(toolNames(request), ["grep", "find"]);
      const system = messageText(request, "system").join("\n");
      assert(system.includes("- grep:") && !system.includes("- read:"), system);
      return "the declaration list and system instructions reflected the configured selection";
    });

    const runToolExtension = async (env: IsolatedEnv, registrations: Array<Record<string, unknown>>, args: string[] = []) => {
      const ext = writeResource(env.cwd, "tools.mjs", `
        export default pi => {
          for (const tool of ${JSON.stringify(registrations)}) {
            pi.registerTool({
              label: tool.name, description: "A fixture tool",
              parameters: { type: "object", properties: {} },
              execute: async () => ({ content: [{ type: "text", text: "fixture result" }] }),
              ...tool,
            });
          }
        };
      `);
      const result = await runLiveCommand(bin, [
        "--offline", "--no-mcp", "--no-extensions", "-e", ext, "--print", ...ephemeralArgs, ...args,
        "Check extension tools.",
      ], env);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n", stderr: "" });
      assert(mock.requests.length === 1, JSON.stringify(mock.requests));
      return mock.requests[0];
    };

    await runScenario("[case-19477] Config modifiers can activate an inactive extension tool", async (env) => {
      batchSettings(env, { defaultTools: ["+inactive_tool", "-write"] });
      const request = await runToolExtension(env, [{ name: "inactive_tool", defaultActive: false }]);
      deepStrictEqual(toolNames(request).sort(), ["bash", "edit", "inactive_tool", "read"]);
      return "defaultTools enabled the registered tool and removed write";
    });

    // system-prompt.test.ts
    await runScenario("Nonblank tool snippets appear in the prompt and blank snippets are omitted", async (env) => {
      const request = await runToolExtension(env, [
        { name: "dynamic_tool", promptSnippet: "Run dynamic test behavior" },
        { name: "blank_snippet", promptSnippet: " \t　" },
      ], ["--tools", "read,dynamic_tool,blank_snippet"]);
      deepStrictEqual(toolNames(request).sort(), ["blank_snippet", "dynamic_tool", "read"]);
      const system = messageText(request, "system").join("\n");
      assert(system.includes("- dynamic_tool: Run dynamic test behavior") && !system.includes("blank_snippet"), system);
      return "both tools were callable and only the meaningful snippet was rendered";
    });

    // settings-manager.test.ts and settings-manager-compaction.test.ts
    await runScenario("[#21174] In-process reload reads the current global settings file", async (env) => {
      const before = writeResource(env.cwd, "before.md", "BEFORE_RELOAD_PROMPT");
      const after = writeResource(env.cwd, "after.md", "AFTER_RELOAD_PROMPT");
      const settings = batchSettings(env, { prompts: [before] });
      const ext = writeResource(env.cwd, "edit-settings.mjs", `
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("edit-settings", {
          handler: async (_args, ctx) => {
            writeFileSync(${JSON.stringify(settings)}, JSON.stringify({ prompts: [${JSON.stringify(after)}] }));
            ctx.ui.notify("BATCH_SETTINGS_EDITED", "info");
          },
        });
      `);
      mock.setTurns([{ text: "BATCHOK1", textChunkSize: 32 }, { text: "BATCHOK2", textChunkSize: 32 }]);
      const result = await runTui(bin, [
        "--offline", "--no-mcp", "--no-extensions", "--approve", "-e", ext, ...ephemeralArgs,
      ], env, [
        ["\x1b[?2004h", "/before\r"], ["BATCHOK1", "", "/edit-settings\r"],
        ["BATCH_SETTINGS_EDITED", "/reload\r"], ["Reloaded extensions, settings", "/after\r"],
        ["BATCHOK2", "", "\x04"],
      ]);
      assert(result.code === 0 && mock.requests.length === 2, result.output);
      deepStrictEqual(messageText(mock.requests[0], "user"), ["BEFORE_RELOAD_PROMPT"]);
      deepStrictEqual(messageText(mock.requests[1], "user"), ["BEFORE_RELOAD_PROMPT", "AFTER_RELOAD_PROMPT"]);
      return "the same process expanded the old and new settings-backed prompts on either side of reload";
    });

    await runScenario("Untrusted project settings cannot override global startup settings", async (env) => {
      batchSettings(env, { defaultThinkingLevel: "low" });
      batchSettings(env, { defaultThinkingLevel: "high" }, join(env.cwd, ".pi"));
      const restricted = await rpcState(env, ephemeralArgs);
      const trusted = await rpcState(env, [...ephemeralArgs, "--approve"]);
      deepStrictEqual([restricted.thinkingLevel, trusted.thinkingLevel], ["low", "high"]);
      return "only the approved run loaded the project value";
    });

    await runScenario("[#21153] Compaction is enabled when the settings file has no compaction entry", async (env) => {
      batchSettings(env, { defaultThinkingLevel: "off" });
      const state = await rpcState(env, ephemeralArgs);
      assert(state.autoCompactionEnabled === true, JSON.stringify(state));
      return "RPC exposed the enabled default";
    });

    await runScenario("A saved compaction toggle preserves the per-model override", async (env) => {
      const settings = batchSettings(env, {
        compaction: { modelOverrides: { "local/mock-model": { enabled: false, reserveTokens: 9000 } } },
      });
      const state = await rpcState(env, ephemeralArgs);
      assert(state.autoCompactionEnabled === true, JSON.stringify(state));
      const result = await runTui(bin, ["--offline", "--no-mcp", "--no-extensions", ...ephemeralArgs], env, [
        ["\x1b[?2004h", "/settings\r"], ["Search settings", "auto-compact\r"],
        ["Updated autoCompact = false", "\x1b", "\x04"],
      ]);
      assert(result.code === 0, result.output);
      const next = await rpcState(env, ephemeralArgs);
      assert(next.autoCompactionEnabled === false, JSON.stringify(next));
      deepStrictEqual(JSON.parse(readFileSync(settings, "utf8")).compaction, {
        enabled: false, modelOverrides: { "local/mock-model": { enabled: false, reserveTokens: 9000 } },
      });
      return "the persisted toggle and model override both survived a fresh launch";
    });

    await runScenario("[#21211] An unset sessionDir uses the workspace-specific default", async (env) => {
      batchSettings(env, { theme: "dark" });
      const state = await rpcState(env, localArgs);
      const path = state.sessionFile;
      assert(typeof path === "string" && path.startsWith(join(env.agentDir, "sessions") + "/") &&
        dirname(path) !== join(env.agentDir, "sessions"), JSON.stringify(state));
      return "the session path stayed inside the active agent's per-workspace directory";
    });

    // export-html-ansi-links.test.ts, export-html-whitespace.test.ts, and export-html-system-messages.test.ts
    const exportToolText = async (env: IsolatedEnv, text: string, toolName = "bash") =>
      transcriptHtml(await exportFixture(env, [{
        type: "message", message: {
          role: "toolResult", toolName, toolCallId: "export-fixture", isError: false,
          content: [{ type: "text", text }],
        },
      }]));

    await runScenario("[#19544] HTML export converts OSC 8 terminal links to styled anchors", async (env) => {
      const linked = "see \x1b]8;;https://example.com/a?b=1&c=2\x1b\\\x1b[4mdocs\x1b[24m\x1b]8;;\x1b\\.";
      const mail = "\x1b]8;;mailto:me@example.com\x07mail\x1b]8;;\x07";
      const transcript = await exportToolText(env, `${linked}\n${mail}`);
      assert(transcript.includes('see <a href="https://example.com/a?b=1&amp;c=2"><span style="text-decoration:underline">docs</span></a>.')
        && transcript.includes('<a href="mailto:me@example.com">mail</a>'), transcript);
      return "ST and BEL terminators both produced complete HTML anchors";
    });

    await runScenario("[#19545] An unterminated terminal hyperlink closes at the end of the styled line", async (env) => {
      const transcript = await exportToolText(env, "\x1b[31mred \x1b]8;;https://example.com\x1b\\link\nnext");
      const expected = '<div class="ansi-line"><span style="color:#800000">red </span><a href="https://example.com">' +
        '<span style="color:#800000">link</span></a></div><div class="ansi-line">next</div>';
      assert(transcript.includes(expected), transcript);
      return "the styled link closed before the following output line";
    });

    await runScenario("[#19557] HTML renders a recorded system prompt with the text sent to the model", async (env) => {
      const custom = "Use the export fixture.\nPreserve the second instruction.";
      const request = await printTurn(env, [
        ...localArgs, "--session-dir", env.sessionsDir, "--system-prompt", custom, "Record this prompt.",
      ]);
      const system = messageText(request, "system").join("\n");
      assert(system.startsWith(custom), system);
      const [path] = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: env.sessionsDir, absolute: true })];
      assert(path, "print did not create a session file");
      const output = join(env.cwd, "system.html");
      deepStrictEqual(await runLiveCommand(bin, ["--export", path, output], env),
        { code: 0, stdout: `Exported to ${output}\n`, stderr: "" });
      const transcript = transcriptHtml(readFileSync(output, "utf8"));
      const details = transcript.match(/<summary>System Prompt<\/summary><pre><code>([\s\S]*?)<\/code><\/pre>/)?.[1];
      assert(details, transcript);
      const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
      deepStrictEqual(details.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity: string) => entities[entity]), system);
      return "the exported system block and provider request contained identical instructions";
    });

    await runScenario("[#19563] Custom tool output sheds terminal spacing lines around its content", async (env) => {
      const transcript = await exportToolText(env, "\n\x1b[31mone\x1b[0m\ntwo\n\x1b[0m\x1b]8;;\x07", "custom");
      const expected = '<div class="ansi-line"><span style="color:#800000">one</span></div><div class="ansi-line">two</div>';
      const rendered = transcript.match(/<div class="output-full">([\s\S]*?)<\/div><\/details>/)?.[1];
      deepStrictEqual(rendered, expected);
      return "only the two visible output lines remained";
    });

    // config-schemas.test.ts
    await runScenario("[#19430] Custom themes accept a schema annotation and reject malformed names", async (env) => {
      const good = { $schema: "https://example.com/theme.schema.json", name: "schema-theme", colors: { accent: "#112233" } };
      writeResource(env.agentDir, "themes/schema-theme.json", JSON.stringify(good));
      writeResource(env.agentDir, "themes/broken-theme.json", JSON.stringify({ ...good, name: "bad/name" }));
      const tui = await runTui(bin, ["--offline", "--no-mcp", "--no-extensions", ...ephemeralArgs], env, [
        ["\x1b[?2004h", "/theme bad/name\r"], ["Theme set to dark", "/theme schema-theme\r"],
        ["Theme set to schema-theme", "\x04"],
      ]);
      assert(tui.code === 0 && !tui.output.includes("Theme set to bad/name"), tui.output);
      const saved = JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8"));
      assert(saved.theme === "schema-theme", JSON.stringify(saved));
      return "the theme picker rejected the malformed name and accepted the schema-annotated theme";
    });

    // print-mode.test.ts
    await runScenario("[#20648] One SIGTERM waits for print disposal and a second forces exit", async (env) => {
      const ext = writeResource(env.cwd, "dispose.mjs", `
        import { appendFileSync, existsSync } from "node:fs";
        export default pi => pi.on("session_shutdown", async event => {
          appendFileSync("started", JSON.stringify(event) + "\\n");
          const deadline = Date.now() + 6000;
          while (!existsSync("release") && Date.now() < deadline) await Bun.sleep(10);
          appendFileSync("finished", "finished");
        });
      `);
      for (const repeat of [false, true]) {
        const entered = join(env.cwd, "started");
        const finished = join(env.cwd, "finished");
        const release = join(env.cwd, "release");
        for (const path of [entered, finished, release]) rmSync(path, { force: true });
        const child = Bun.spawn([
          bin, "--offline", "--no-mcp", "--no-extensions", "-e", ext, "--print", ...ephemeralArgs, "Dispose.",
        ], { cwd: env.cwd, env: env.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const stdout = new Response(child.stdout).text();
        const stderr = new Response(child.stderr).text();
        try {
          const deadline = performance.now() + 5000;
          while (!existsSync(entered) && child.exitCode === null && child.signalCode === null && performance.now() < deadline) {
            await Bun.sleep(10);
          }
          assert(existsSync(entered), "the real shutdown hook never started");
          child.kill("SIGTERM");
          const early = await Promise.race([child.exited, Bun.sleep(150).then(() => null)]);
          assert(early === null && !existsSync(finished), `first signal interrupted shutdown: ${early}`);
          if (repeat) child.kill("SIGTERM");
          else writeFileSync(release, "");
          const code = await Promise.race([child.exited, Bun.sleep(2500).then(() => null)]);
          assert(code === 143 && child.signalCode === null, `expected a handled exit with status 143, got ${code} (${child.signalCode})`);
          deepStrictEqual(parseJsonLines(readFileSync(entered, "utf8")), [{ type: "session_shutdown", reason: "quit" }]);
          assert(existsSync(finished) === !repeat, `unexpected hook completion after ${repeat ? "two signals" : "one signal"}`);
          deepStrictEqual(await Promise.all([stdout, stderr]), ["mock default response\n", ""]);
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            await Promise.race([child.exited, Bun.sleep(500)]);
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          }
          await child.exited;
        }
      }
      return "the hook completed after one signal and was interrupted by a second";
    });

    // Batch 7: Pi 1.12.0 startup, context loading, package resources, and exports.
    const { appendFileSync, chmodSync, readdirSync, symlinkSync } = await import("node:fs");

    await runScenario("[#19113] The offline flag suppresses version checks without disabling print requests", async (env) => {
      delete env.env.PI_SKIP_VERSION_CHECK;
      let checks = 0;
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
        checks++;
        return Response.json({ version: "999.0.0" });
      } });
      try {
        env.env.PI_VERSION_CHECK_URL = server.url.href;
        const blocked = await runLiveCommand(bin, ["--offline", "version-check"], env);
        assert(blocked.code === 0 && /offline/i.test(blocked.stdout + blocked.stderr), JSON.stringify(blocked));
        await printTurn(env, [...ephemeralArgs, "Print offline."]);
        deepStrictEqual(checks, 0);
      } finally {
        server.stop(true);
      }
      return "offline mode bypassed the update endpoint and still contacted the local provider";
    });

    await runScenario("CLI tool modifiers operate on the configured default selection", async (env) => {
      batchSettings(env, { defaultTools: ["read", "bash"] });
      const request = await printTurn(env, [...ephemeralArgs, "--tools", "+grep,-bash", "Inspect."]);
      const tools = request.body.tools as Array<{ function: { name: string } }>;
      deepStrictEqual(tools.map(tool => tool.function.name).sort(), ["grep", "read"]);
      return "the request contained the retained and added tools";
    });

    await runScenario("[#21852] Default and custom prompts use their expected opening text", async (env) => {
      const normal = await batchSystem(env);
      assert(normal.startsWith("You are a coding assistant running inside Mito, the terminal coding agent harness of the Marrow stack (mito, cyto, ribo, ribod)."), normal);
      const custom = await batchSystem(env, ["--system-prompt", "Custom batch preamble."]);
      assert(custom.startsWith("Custom batch preamble.") && !custom.includes("You are a coding assistant running inside Mito, the terminal coding agent harness of the Marrow stack (mito, cyto, ribo, ribod)."), custom);
      return "a custom preamble replaced the default on the provider wire";
    });

    await runScenario("[#20852] Explicit system instructions override a discovered system file", async (env) => {
      writeResource(env.agentDir, "SYSTEM.md", "Discovered instructions to replace.");
      const original = await batchSystem(env);
      assert(original.includes("Discovered instructions to replace."), original);
      const overridden = await batchSystem(env, ["--system-prompt", "Explicit replacement instructions."]);
      assert(overridden.startsWith("Explicit replacement instructions.") && !overridden.includes("Discovered instructions to replace."), overridden);
      return "the same discovered file was used by default and replaced by the explicit value";
    });

    // Prompt templates and project context.
    await runScenario("The short and long template placeholders both expand quoted input", async (env) => {
      const args = '"one two" three';
      const shortFirst = await expandTemplate(env, "$@ and $ARGUMENTS", args);
      const longFirst = await expandTemplate(env, "$ARGUMENTS and $@", args);
      deepStrictEqual(shortFirst, ["one two three and one two three"]);
      deepStrictEqual(longFirst, shortFirst);
      return "both spellings expanded the same quoted argument list";
    });

    await runScenario("Both template spellings expand the same ten arguments", async (env) => {
      const args = "one two three four five six seven eight nine ten";
      deepStrictEqual(await expandTemplate(env, "Test: $@", args), [`Test: ${args}`]);
      deepStrictEqual(await expandTemplate(env, "Test: $ARGUMENTS", args), [`Test: ${args}`]);
      return "each spelling retained all ten arguments";
    });

    await runScenario("User prompt discovery applies an exclusion from settings", async (env) => {
      const visible = writeResource(env.agentDir, "prompts/visible.md", "Visible template.");
      writeResource(env.agentDir, "prompts/hidden.md", "Hidden template.");
      batchSettings(env, { prompts: ["!prompts/hidden.md"] });
      const { commands } = await batchCommands(env);
      deepStrictEqual(commands.filter(command => command.source === "prompt").map(command => command.path), [visible]);
      return "the excluded template was absent from the catalog";
    });

    await runScenario("[#20389] Symlinked user and project resources produce one command", async (env) => {
      const source = writeResource(env.agentDir, "prompts/shared.md", "One shared template.");
      const project = join(env.cwd, ".pi", "prompts");
      mkdirSync(project, { recursive: true });
      symlinkSync(source, join(project, "shared.md"));
      const { commands } = await batchCommands(env, ["--approve"]);
      deepStrictEqual(commands.filter(command => command.source === "prompt").map(command => [command.name, command.description]),
        [["shared", "One shared template."]]);
      return "the symlinked resource was deduplicated";
    });

    const contextAt = (env: IsolatedEnv, cwd: string) => batchSystem({ ...env, cwd }, ["--approve"]);
    const linkedContext = (env: IsolatedEnv, sibling = false) => {
      const main = join(env.cwd, "outer", "main");
      const worktree = sibling ? join(dirname(main), "sibling") : join(main, "worktrees", "feature");
      const gitDir = join(main, ".git", "worktrees", "feature");
      writeResource(main, ".git/HEAD", "ref: refs/heads/main\n");
      writeResource(gitDir, "HEAD", "ref: refs/heads/feature\n");
      writeResource(gitDir, "commondir", "../..\n");
      writeResource(worktree, ".git", `gitdir: ${gitDir}\n`);
      return { main, worktree };
    };
    const contextFiles = (system: string) =>
      [...system.matchAll(/<project_instructions path="([^"]+)">/g)].map(match => match[1]);
    const writeContext = (root: string, marker: string) => writeResource(root, "AGENTS.md", marker);

    await runScenario("A nested worktree's context takes precedence over the main checkout", async (env) => {
      const { main, worktree } = linkedContext(env);
      writeContext(main, "Main checkout instructions.");
      const chosen = writeContext(worktree, "Nested worktree instructions.");
      const system = await contextAt(env, worktree);
      deepStrictEqual(contextFiles(system), [chosen]);
      assert(system.includes("Nested worktree instructions.") && !system.includes("Main checkout instructions."), system);
      return "only the worktree instructions reached the provider";
    });

    await runScenario("A worktree context symlink uses the worktree source path once", async (env) => {
      const { main, worktree } = linkedContext(env);
      const source = writeContext(main, "Shared worktree instructions.");
      const linked = join(worktree, "AGENTS.md");
      symlinkSync(source, linked);
      const system = await contextAt(env, worktree);
      deepStrictEqual(contextFiles(system), [linked]);
      assert(system.split("Shared worktree instructions.").length === 2, system);
      return "the shared file was labeled with the worktree path";
    });

    await runScenario("Two context symlinks to a shared file use the worktree path", async (env) => {
      const { main, worktree } = linkedContext(env);
      const source = writeResource(env.cwd, "shared.md", "Shared context through two links.");
      const linked = join(worktree, "AGENTS.md");
      symlinkSync(source, join(main, "AGENTS.md"));
      symlinkSync(source, linked);
      const system = await contextAt(env, worktree);
      deepStrictEqual(contextFiles(system), [linked]);
      assert(system.split("Shared context through two links.").length === 2, system);
      return "only the worktree link contributed context";
    });

    await runScenario("A nested worktree without context inherits the main checkout file", async (env) => {
      const { main, worktree } = linkedContext(env);
      const inherited = writeContext(main, "Inherited main checkout instructions.");
      const system = await contextAt(env, worktree);
      deepStrictEqual(contextFiles(system), [inherited]);
      assert(system.includes("Inherited main checkout instructions."), system);
      return "the owning checkout still contributed its context";
    });

    await runScenario("[#20868] Worktree deduplication preserves a differently named ancestor context file", async (env) => {
      const { main, worktree } = linkedContext(env);
      const ancestor = writeResource(main, "AGENTS.override.md", "Main checkout override.");
      const local = writeContext(worktree, "Worktree conventional context.");
      const system = await contextAt(env, worktree);
      deepStrictEqual(contextFiles(system), [ancestor, local]);
      return "the ancestor and worktree supplied distinct context files";
    });

    await runScenario("A sibling worktree still loads the common ancestor context", async (env) => {
      const { main, worktree } = linkedContext(env, true);
      const outer = writeContext(dirname(main), "Shared ancestor instructions.");
      writeContext(main, "Unrelated main checkout instructions.");
      const local = writeContext(worktree, "Sibling checkout instructions.");
      const system = await contextAt(env, worktree);
      deepStrictEqual(contextFiles(system), [outer, local]);
      assert(!system.includes("Unrelated main checkout instructions."), system);
      return "the ancestor and sibling context paths were present in order";
    });

    await runScenario("A submodule keeps the superproject's context", async (env) => {
      const superproject = join(env.cwd, "superproject");
      const module = join(superproject, "vendor", "module");
      const gitDir = join(superproject, ".git", "modules", "module");
      writeResource(gitDir, "HEAD", "ref: refs/heads/main\n");
      writeResource(module, ".git", `gitdir: ${gitDir}\n`);
      const outer = writeContext(superproject, "Superproject instructions.");
      const inner = writeContext(module, "Submodule instructions.");
      deepStrictEqual(contextFiles(await contextAt(env, module)), [outer, inner]);
      return "the submodule and superproject both contributed context";
    });

    await runScenario("Context loading continues through an ordinary Git root", async (env) => {
      const repo = join(env.cwd, "repo");
      const leaf = join(repo, "src");
      writeResource(repo, ".git/HEAD", "ref: refs/heads/main\n");
      const outer = writeContext(env.cwd, "Outside repository instructions.");
      const root = writeContext(repo, "Repository instructions.");
      const inner = writeContext(leaf, "Source directory instructions.");
      deepStrictEqual(contextFiles(await contextAt(env, leaf)), [outer, root, inner]);
      return "all three ancestors contributed context in order";
    });

    await runScenario("A missing gitdir target does not interrupt context loading", async (env) => {
      const repo = join(env.cwd, "repo");
      const leaf = join(repo, "src");
      writeResource(repo, ".git", `gitdir: ${join(env.root, "missing")}\n`);
      const root = writeContext(repo, "Repository context despite a missing gitdir.");
      const inner = writeContext(leaf, "Source context despite a missing gitdir.");
      deepStrictEqual(contextFiles(await contextAt(env, leaf)), [root, inner]);
      return "the invalid Git pointer left ancestor traversal intact";
    });

    // Skill discovery and package resource filters.
    await runScenario("A missing configured skill directory contributes no commands", async (env) => {
      batchSettings(env, { skills: ["extra/skills"] });
      const missing = await batchCommands(env);
      deepStrictEqual(missing.commands.filter(command => command.source === "skill"), []);
      const created = skillFile(join(env.agentDir, "extra"), "present", "Present skill");
      const present = await batchCommands(env);
      deepStrictEqual(present.commands.filter(command => command.source === "skill").map(command => command.path), [created]);
      return "the configured directory contributed commands after it existed";
    });

    await runScenario("Configured skill directories contribute model-visible skills", async (env) => {
      const path = skillFile(join(env.agentDir, "extra"), "configured", "Configured skill description");
      batchSettings(env, { skills: ["extra/skills"] });
      const system = await batchSystem(env);
      assert(system.includes("<name>configured</name>") && system.includes(`<location>${path}</location>`), system);
      return "the configured path appeared in the model's skill catalog";
    });

    await runScenario("[#20401] Skill discovery honors a configured directory's gitignore", async (env) => {
      const path = skillFile(env.agentDir, "kept", "Kept skill");
      writeResource(env.agentDir, "skills/.gitignore", "venv\n");
      skillFile(join(env.agentDir, "skills", "venv"), "ignored", "Ignored skill");
      batchSettings(env, { skills: ["skills"] });
      const { commands } = await batchCommands(env);
      deepStrictEqual(commands.filter(command => command.source === "skill").map(command => command.path), [path]);
      return "the ignored subtree supplied no skill commands";
    });

    await runScenario("[#20460] Skill filters expand home shortcuts in glob and exact exclusions", async (env) => {
      const kept = skillFile(join(env.home, "extra"), "kept", "Kept skill");
      skillFile(join(env.home, "extra"), "glob-excluded", "Glob excluded");
      skillFile(join(env.home, "extra"), "exact-excluded", "Exactly excluded");
      batchSettings(env, { skills: ["~/extra/skills", "!~/extra/skills/glob-*", "-~/extra/skills/exact-excluded"] });
      const { commands } = await batchCommands(env);
      deepStrictEqual(commands.filter(command => command.source === "skill").map(command => command.path), [kept]);
      return "the home-relative filters left only the intended skill";
    });

    const packageSkills = async (env: IsolatedEnv, names: string[], filters: string[] = [], manifest?: string[]) => {
      const source = join(env.cwd, "skill-package");
      const paths = Object.fromEntries(names.map(name => [name, skillFile(source, name, `Skill ${name}`)]));
      if (manifest) writeResource(source, "package.json", JSON.stringify({ name: "skill-package", pi: { skills: manifest } }));
      batchSettings(env, { packages: [filters.length ? { source, skills: filters } : source] });
      const { commands, stderr } = await batchCommands(env);
      assert(stderr === "", stderr);
      return { paths, found: commands.filter(command => command.source === "skill").map(command => command.path) };
    };

    await runScenario("A package skill manifest can exclude a skill with a glob", async (env) => {
      const { paths, found } = await packageSkills(env, ["kept", "excluded"], [], ["skills", "!**/excluded"]);
      deepStrictEqual(found, [paths.kept]);
      return "only the manifest-enabled skill became a command";
    });

    await runScenario("Positive manifest globs expand before skill discovery", async (env) => {
      const source = join(env.cwd, "glob-package");
      const first = skillFile(join(source, "plugins", "first"), "first-skill", "First plugin skill");
      const second = skillFile(join(source, "plugins", "second"), "second-skill", "Second plugin skill");
      skillFile(join(source, "elsewhere"), "not-matched", "Unmatched skill");
      writeResource(source, "package.json", JSON.stringify({ name: "glob-package", pi: { skills: ["plugins/*/skills"] } }));
      batchSettings(env, { packages: [source] });
      const { commands } = await batchCommands(env);
      deepStrictEqual(commands.filter(command => command.source === "skill").map(command => command.path).sort(), [first, second]);
      return "both matched plugin directories supplied skills";
    });

    await runScenario("One package filter can force-include two skills", async (env) => {
      const { paths, found } = await packageSkills(env, ["alpha", "beta", "gamma"],
        ["!**/*", "+skills/alpha", "+skills/gamma"]);
      deepStrictEqual(found.sort(), [paths.alpha, paths.gamma]);
      return "both selected skills survived the blanket exclusion";
    });

    await runScenario("[#20382] An ordinary launch without packages lists no package-sourced commands", async (env) => {
      const source = join(env.cwd, "available-package");
      const path = skillFile(source, "packaged", "Available package skill");
      const empty = await batchCommands(env);
      deepStrictEqual(empty.commands.filter(command => command.path?.startsWith(source)), []);
      batchSettings(env, { packages: [source] });
      const populated = await batchCommands(env);
      deepStrictEqual(populated.commands.filter(command => command.path?.startsWith(source)).map(command => command.path), [path]);
      return "the package became visible only after configuration";
    });

    const extensionMarker = (root: string, path: string, marker: string) => writeResource(root, path, `
      import { appendFileSync } from "node:fs";
      export default pi => pi.on("session_start", () => appendFileSync("loaded.txt", ${JSON.stringify(marker + "\n")}));
    `);
    const loadedExtensions = async (env: IsolatedEnv, args: string[] = []) => {
      const result = await runLiveCommand(bin, ["--offline", "--no-mcp", "--print", ...ephemeralArgs, ...args, "Load resources."], env);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n", stderr: "" });
      const file = join(env.cwd, "loaded.txt");
      return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").sort() : [];
    };
    const packageManifest = (source: string, pi: Record<string, unknown>) =>
      writeResource(source, "package.json", JSON.stringify({ name: "batch-package", pi }));

    await runScenario("Explicit local extension files in settings are loaded", async (env) => {
      extensionMarker(env.agentDir, "extra/configured.ts", "configured");
      batchSettings(env, { extensions: ["extra/configured.ts"] });
      deepStrictEqual(await loadedExtensions(env), ["configured"]);
      return "the configured extension received session_start";
    });

    await runScenario("Project resource paths resolve from the project settings directory", async (env) => {
      const project = join(env.cwd, ".pi");
      extensionMarker(project, "extra/project.ts", "project");
      extensionMarker(env.cwd, "extra/project.ts", "wrong-base");
      batchSettings(env, { extensions: ["extra/project.ts"] }, project);
      deepStrictEqual(await loadedExtensions(env, ["--approve"]), ["project"]);
      return "only the extension relative to the project settings file ran";
    });

    await runScenario("A manifest with only changelog metadata keeps convention discovery", async (env) => {
      const source = join(env.cwd, "convention-package");
      extensionMarker(source, "extensions/index.ts", "convention");
      writeResource(source, "CHANGELOG.md", "## 1.0.0\n\nInitial release.");
      packageManifest(source, { changelogPath: "CHANGELOG.md" });
      batchSettings(env, { packages: [source] });
      deepStrictEqual(await loadedExtensions(env), ["convention"]);
      return "the changelog-only manifest still loaded the conventional extension";
    });

    await runScenario("[#20413] Local package installation emits no package-manager progress messages", async (env) => {
      const source = join(env.cwd, "local-package");
      extensionMarker(source, "extensions/index.ts", "installed");
      const result = await runLiveCommand(bin, ["install", source, "--offline"], env);
      deepStrictEqual(result, { code: 0, stdout: `Installed ${source}\n`, stderr: "" });
      const settings = JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8"));
      deepStrictEqual(settings.packages.map((path: string) => resolve(env.agentDir, path)), [source]);
      return "the command persisted the source and printed only the installation result";
    });

    await runScenario("A literal extension path needs no filter syntax", async (env) => {
      extensionMarker(env.agentDir, "manual/chosen.ts", "chosen");
      extensionMarker(env.agentDir, "manual/other.ts", "other");
      batchSettings(env, { extensions: ["manual/chosen.ts"] });
      deepStrictEqual(await loadedExtensions(env), ["chosen"]);
      return "the literal file loaded without its sibling";
    });

    await runScenario("[#20469] Manifest discovery sorts globs and honors exact hidden and linked entries", async (env) => {
      const source = join(env.cwd, "glob-package");
      extensionMarker(source, "extension-files/z.ts", "z");
      extensionMarker(source, "extension-files/a.ts", "a");
      extensionMarker(source, "extension-files/.ignored.ts", "ignored");
      extensionMarker(source, "extension-files/nested/.hidden.ts", "hidden");
      extensionMarker(source, "extension-groups/group/index.ts", "group");
      const local = skillFile(join(source, "plugins", "local"), "local-skill", "Local plugin skill");
      const linkedPlugin = join(source, "linked-plugin");
      skillFile(linkedPlugin, "linked-skill", "Linked plugin skill");
      symlinkSync(linkedPlugin, join(source, "plugins", "linked"), "dir");
      packageManifest(source, {
        extensions: ["./extension-files/*.ts", "./extension-files/**/.ignored.ts",
          "./extension-files/nested/.hidden.ts", "./extension-groups/*/"],
        skills: ["./plugins/*/skills", "./plugins/linked/skills"],
      });
      batchSettings(env, { packages: [source] });
      await loadedExtensions(env);
      deepStrictEqual(readFileSync(join(env.cwd, "loaded.txt"), "utf8").trimEnd().split("\n"), ["a", "z", "hidden", "group"]);
      const system = messageText(mock.requests[0], "system").join("\n");
      const locations = [...system.matchAll(/<location>([^<]+)<\/location>/g)].map(match => match[1]).sort();
      deepStrictEqual(locations, [join(source, "plugins/linked/skills/linked-skill/SKILL.md"), local].sort());
      return "the exact extension order and both skill sources reached startup";
    });

    await runScenario("Settings filters add exclusions on top of package manifest exclusions", async (env) => {
      const source = join(env.cwd, "filtered-package");
      for (const name of ["kept", "user-excluded", "manifest-excluded"]) extensionMarker(source, `extensions/${name}.ts`, name);
      packageManifest(source, { extensions: ["extensions", "!**/manifest-excluded.ts"] });
      batchSettings(env, { packages: [{ source, extensions: ["!**/user-excluded.ts"] }] });
      deepStrictEqual(await loadedExtensions(env), ["kept"]);
      return "the extension loader applied both exclusions";
    });

    await runScenario("[#20475] A project package with autoload disabled can subtract from a global package", async (env) => {
      const source = join(env.agentDir, "npm", "node_modules", "batch-delta");
      writeResource(source, "package.json", JSON.stringify({ name: "batch-delta", version: "1.0.0" }));
      extensionMarker(source, "extensions/kept.ts", "kept");
      extensionMarker(source, "extensions/removed.ts", "removed");
      batchSettings(env, { packages: ["npm:batch-delta"] });
      batchSettings(env, { packages: [{ source: "npm:batch-delta", autoload: false, extensions: ["-extensions/removed.ts"] }] },
        join(env.cwd, ".pi"));
      deepStrictEqual(await loadedExtensions(env), ["kept", "removed"]);
      rmSync(join(env.cwd, "loaded.txt"));
      deepStrictEqual(await loadedExtensions(env, ["--approve"]), ["kept"]);
      return "approving the project applied its exclusion to the installed global package";
    });

    await runScenario("[#20476] A project package with autoload disabled loads only its positive allowlist", async (env) => {
      const source = join(env.cwd, "project-package");
      extensionMarker(source, "extensions/kept.ts", "kept");
      extensionMarker(source, "extensions/unlisted.ts", "unlisted");
      skillFile(source, "unlisted", "Unlisted package skill");
      batchSettings(env, { packages: [{ source, autoload: false, extensions: ["+extensions/kept.ts"] }] }, join(env.cwd, ".pi"));
      deepStrictEqual(await loadedExtensions(env, ["--approve"]), ["kept"]);
      assert(!messageText(mock.requests[0], "system").join("\n").includes("<name>unlisted</name>"), JSON.stringify(mock.requests[0].messages));
      return "only the explicitly enabled extension loaded";
    });

    await runScenario("Package settings can restore one extension after a blanket exclusion", async (env) => {
      const source = join(env.cwd, "filtered-package");
      for (const name of ["alpha", "beta", "gamma"]) extensionMarker(source, `extensions/${name}.ts`, name);
      batchSettings(env, { packages: [{ source, extensions: ["!**/*.ts", "+extensions/beta.ts"] }] });
      deepStrictEqual(await loadedExtensions(env), ["beta"]);
      return "the force-include restored exactly one extension";
    });

    await runScenario("A top-level force-include overrides a specific extension exclusion", async (env) => {
      extensionMarker(env.agentDir, "extra/first.ts", "first");
      extensionMarker(env.agentDir, "extra/second.ts", "second");
      batchSettings(env, { extensions: ["extra", "!extra/second.ts", "+extra/second.ts"] });
      deepStrictEqual(await loadedExtensions(env), ["first", "second"]);
      return "the restored file and its ordinary sibling both loaded";
    });

    await runScenario("Package manifests can force-include an excluded extension", async (env) => {
      const source = join(env.cwd, "filtered-package");
      for (const name of ["alpha", "beta", "gamma"]) extensionMarker(source, `extensions/${name}.ts`, name);
      packageManifest(source, { extensions: ["extensions", "!**/beta.ts", "+extensions/beta.ts"] });
      batchSettings(env, { packages: [source] });
      deepStrictEqual(await loadedExtensions(env), ["alpha", "beta", "gamma"]);
      return "the manifest restored the excluded extension";
    });

    await runScenario("[#20486] The same local package in both settings scopes loads the project selection once", async (env) => {
      const source = join(env.cwd, "shared-package");
      extensionMarker(source, "extensions/shared.ts", "shared");
      extensionMarker(source, "extensions/user-only.ts", "user-only");
      batchSettings(env, { packages: [source] });
      batchSettings(env, { packages: [{ source, extensions: ["!**/user-only.ts"] }] }, join(env.cwd, ".pi"));
      deepStrictEqual(await loadedExtensions(env, ["--approve"]), ["shared"]);
      return "the project filter won and the shared hook fired once";
    });

    await runScenario("Package extension subdirectories load index modules but skip their helpers", async (env) => {
      const source = join(env.cwd, "module-package");
      const helper = extensionMarker(source, "extensions/nested/helper.ts", "standalone-helper");
      appendFileSync(helper, "\nexport const helper = 'imported';\n");
      writeResource(source, "extensions/nested/index.ts", `
        import { appendFileSync } from "node:fs";
        import { helper } from "./helper.ts";
        export default pi => pi.on("session_start", () => appendFileSync("loaded.txt", helper + "\\n"));
      `);
      extensionMarker(source, "extensions/root.ts", "root");
      batchSettings(env, { packages: [source] });
      deepStrictEqual(await loadedExtensions(env), ["imported", "root"]);
      return "the helper was imported by the entry point without being loaded as an extension";
    });

    await runScenario("An extension subdirectory can declare a non-index entry point", async (env) => {
      const source = join(env.cwd, "module-package");
      const folder = join(source, "extensions", "nested");
      extensionMarker(folder, "main.ts", "main");
      extensionMarker(folder, "helper.ts", "helper");
      packageManifest(folder, { extensions: ["./main.ts"] });
      batchSettings(env, { packages: [source] });
      deepStrictEqual(await loadedExtensions(env), ["main"]);
      return "the inner manifest selected the main module only";
    });

    await runScenario("Package discovery loads both loose modules and directory entry points", async (env) => {
      const source = join(env.cwd, "module-package");
      extensionMarker(source, "extensions/simple.ts", "simple");
      extensionMarker(source, "extensions/complex/index.ts", "complex");
      extensionMarker(source, "extensions/complex/a.ts", "a");
      extensionMarker(source, "extensions/complex/b.ts", "b");
      batchSettings(env, { packages: [source] });
      deepStrictEqual(await loadedExtensions(env), ["complex", "simple"]);
      return "the package loaded precisely the two entry points";
    });

    await runScenario("Package extension folders with no declared entry point are ignored", async (env) => {
      const source = join(env.cwd, "module-package");
      extensionMarker(source, "extensions/no-entry/helper.ts", "helper");
      extensionMarker(source, "extensions/no-entry/other.ts", "other");
      extensionMarker(source, "extensions/valid.ts", "valid");
      batchSettings(env, { packages: [source] });
      deepStrictEqual(await loadedExtensions(env), ["valid"]);
      return "the loose extension loaded and the entryless folder supplied nothing";
    });

    await runScenario("Offline startup does not install a missing package source", async (env) => {
      batchSettings(env, { packages: ["npm:batch7-offline-fixture", "git:example.invalid/team/batch7-offline"] });
      env.env.PI_OFFLINE = "1";
      const result = await runLiveCommand(bin, ["--no-mcp", "--print", ...ephemeralArgs, "Work offline."], env);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n", stderr: "" });
      for (const directory of ["npm", "git"]) {
        assert(!existsSync(join(env.agentDir, directory)), `offline startup created ${directory}`);
      }
      return "the model request completed without installing either configured source";
    });

    const selectBatchTheme = async (env: IsolatedEnv, excluded: string, included: string) => {
      const result = await runTui(bin, ["--offline", "--no-mcp", "--no-extensions", ...ephemeralArgs], env, [
        ["\x1b[?2004h", `/theme ${excluded}\r`], ["Theme set to dark", `/theme ${included}\r`],
        [`Theme set to ${included}`, "\x04"],
      ]);
      assert(result.code === 0 && !result.output.includes(`Theme set to ${excluded}`), result.output);
      deepStrictEqual(JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8")).theme, included);
    };
    const themeFile = (root: string, name: string) =>
      writeResource(root, `themes/${name}.json`, JSON.stringify({ name, colors: { accent: "#123456" } }));

    await runScenario("[#20472] Package filters remove an excluded custom theme", async (env) => {
      const source = join(env.cwd, "theme-package");
      themeFile(source, "batch-kept");
      themeFile(source, "batch-excluded");
      batchSettings(env, { packages: [{ source, themes: ["!batch-excluded.json"] }] });
      await selectBatchTheme(env, "batch-excluded", "batch-kept");
      return "the package filter left the intended theme selectable";
    });

    await runScenario("A directory package discovers extensions and themes without a manifest", async (env) => {
      const source = join(env.cwd, "convention-package");
      extensionMarker(source, "extensions/main.ts", "auto-extension");
      themeFile(source, "auto-theme");
      batchSettings(env, { packages: [source] });
      deepStrictEqual(await loadedExtensions(env), ["auto-extension"]);
      const result = await runTui(bin, ["--offline", "--no-mcp", "--no-extensions", ...ephemeralArgs], env, [
        ["\x1b[?2004h", "/theme auto-theme\r"], ["Theme set to auto-theme", "\x04"],
      ]);
      assert(result.code === 0, result.output);
      deepStrictEqual(JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8")).theme, "auto-theme");
      return "both convention-based resources were usable";
    });

    // Package commands against local sources and installed fixtures.
    await runScenario("[#21184] A local package install creates the absent project settings directory", async (env) => {
      const source = join(env.cwd, "local-package");
      extensionMarker(source, "extensions/index.ts", "local");
      assert(!existsSync(join(env.cwd, ".pi")), "project settings directory already exists");
      const result = await runLiveCommand(bin, ["install", "--local", source], env);
      assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
      const settings = JSON.parse(readFileSync(join(env.cwd, ".pi", "settings.json"), "utf8"));
      deepStrictEqual(settings.packages, ["../local-package"]);
      return "the project directory and local package entry were created";
    });

    await runScenario("Package update suggests the npm prefix for a configured source", async (env) => {
      batchSettings(env, { packages: ["npm:batch-update-example"] });
      const result = await runLiveCommand(bin, ["update", "batch-update-example"], env);
      assert(result.code !== 0 && /did you mean.*npm:batch-update-example/i.test(result.stderr), JSON.stringify(result));
      return "the update diagnostic spelled out the configured npm source";
    });

    await runScenario("Package update suggests the git prefix for a configured source", async (env) => {
      batchSettings(env, { packages: ["git:example.invalid/team/batch-update"] });
      const result = await runLiveCommand(bin, ["update", "example.invalid/team/batch-update"], env);
      assert(result.code !== 0 && /did you mean.*git:example\.invalid\/team\/batch-update/i.test(result.stderr), JSON.stringify(result));
      return "the update diagnostic spelled out the configured Git source";
    });

    const gitFixture = async (env: IsolatedEnv) => {
      const cwd = join(env.cwd, "git-package");
      const gitEnv = { ...env, cwd };
      const git = async (...args: string[]) => {
        const result = await runLiveCommand("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", ...args], gitEnv);
        assert(result.code === 0, JSON.stringify(result));
      };
      packageManifest(cwd, { extensions: ["extensions"] });
      extensionMarker(cwd, "extensions/main.ts", "version-one");
      await git("init", "-b", "main");
      await git("add", ".");
      await git("commit", "-m", "First package revision");
      await git("tag", "v1");
      extensionMarker(cwd, "extensions/main.ts", "version-two");
      await git("add", ".");
      await git("commit", "-m", "Second package revision");
      await git("tag", "v2");
      return `git:file://${cwd}`;
    };

    const installBatchPackage = async (env: IsolatedEnv, source: string) => {
      const result = await runLiveCommand(bin, ["install", source], env);
      assert(result.code === 0 && result.stdout.includes(`Installed ${source}`), JSON.stringify(result));
      return JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8")).packages;
    };

    await runScenario("Reinstalling the same Git source and ref keeps one settings entry", async (env) => {
      const source = (await gitFixture(env)) + "@v1";
      deepStrictEqual(await installBatchPackage(env, source), [source]);
      const path = join(env.agentDir, "settings.json");
      const before = readFileSync(path, "utf8");
      deepStrictEqual(await installBatchPackage(env, source), [source]);
      deepStrictEqual(readFileSync(path, "utf8"), before);
      return "the second successful install left the registration unchanged";
    });

    await runScenario("Installing a different Git ref replaces the prior package source", async (env) => {
      const source = await gitFixture(env);
      deepStrictEqual(await installBatchPackage(env, source + "@v1"), [source + "@v1"]);
      deepStrictEqual(await installBatchPackage(env, source + "@v2"), [source + "@v2"]);
      return "the new ref replaced the old registration";
    });

    await runScenario("Replacing a Git ref preserves the package's resource filters", async (env) => {
      const source = await gitFixture(env);
      const filters = { extensions: ["extensions/main.ts"], skills: [], prompts: ["prompts/review.md"], themes: ["themes/dark.json"] };
      batchSettings(env, { packages: [{ source: source + "@v1", ...filters }] });
      deepStrictEqual(await installBatchPackage(env, source + "@v2"), [{ source: source + "@v2", ...filters }]);
      return "all four filter arrays survived the ref change";
    });

    await runScenario("Installing a pinned Git ref switches an already installed checkout", async (env) => {
      const source = await gitFixture(env);
      await installBatchPackage(env, source);
      deepStrictEqual(await loadedExtensions(env), ["version-two"]);
      rmSync(join(env.cwd, "loaded.txt"));
      await installBatchPackage(env, source + "@v1");
      deepStrictEqual(await loadedExtensions(env), ["version-one"]);
      return "normal startup loaded the extension from the newly pinned revision";
    });

    await runScenario("A failed local Git clone leaves no package registration or checkout", async (env) => {
      const source = `git:file://${join(env.root, "missing-repo")}`;
      const result = await runLiveCommand(bin, ["install", source], env);
      assert(result.code !== 0 && /clone/i.test(result.stderr), JSON.stringify(result));
      assert(!existsSync(join(env.agentDir, "settings.json")), "failed clone registered a package");
      const gitRoot = join(env.agentDir, "git");
      assert(!existsSync(gitRoot) || !readdirSync(gitRoot, { recursive: true }).some(path => path.endsWith("missing-repo")),
        "failed clone left a package checkout");
      return "the real Git error left no installed package state";
    });

    await runScenario("An offline package update avoids contacting configured remote sources", async (env) => {
      const source = "npm:batch7-offline-update";
      const path = batchSettings(env, { packages: [source] });
      const before = readFileSync(path, "utf8");
      const result = await runLiveCommand(bin, ["update", "--extensions", "--offline"], env);
      deepStrictEqual(result, { code: 0, stdout: "Skipped package updates (offline mode)\n", stderr: "" });
      deepStrictEqual(readFileSync(path, "utf8"), before);
      assert(!existsSync(join(env.agentDir, "npm")), "offline update created an npm installation root");
      return "the CLI reported its offline decision and left the configured source untouched";
    });

    // Settings changes through the existing CLI and TUI entry points.
    const bashSettingOutput = async (env: IsolatedEnv) => {
      mock.setTurns([{ toolCalls: [{ id: "shell-setting", name: "bash", args: { command: "printf '%s' \"$BATCH_SHELL\"" } }] },
        { text: "Bash settings observed." }]);
      const result = await runPrint(env, [...ephemeralArgs, "Run the shell fixture."]);
      deepStrictEqual(result, { code: 0, stdout: "Bash settings observed.\n", stderr: "" });
      deepStrictEqual(mock.requests.length, 2);
      return extractToolResultText(mock.requests[1].messages, "shell-setting").trim();
    };
    const shellFixture = (root: string, relativePath: string) => {
      const path = writeResource(root, relativePath, '#!/bin/sh\nexport BATCH_SHELL=custom-shell\nexec /bin/sh "$@"\n');
      chmodSync(path, 0o755);
      return path;
    };

    await runScenario("[case-21203] Configured shell prefixes execute before the requested command", async (env) => {
      batchSettings(env, { shellCommandPrefix: "export BATCH_SHELL=from-prefix" });
      deepStrictEqual(await bashSettingOutput(env), "from-prefix");
      return "the real shell inherited the prefix's exported variable";
    });

    await runScenario("An absolute shellPath selects that shell executable", async (env) => {
      const shell = shellFixture(env.cwd, "custom-shell");
      batchSettings(env, { shellPath: shell });
      deepStrictEqual(await bashSettingOutput(env), "custom-shell");
      return "the absolute executable ran the requested bash tool command";
    });

    await runScenario("A home-relative shellPath selects the shell under HOME", async (env) => {
      shellFixture(env.home, "bin/custom-shell");
      batchSettings(env, { shellPath: "~/bin/custom-shell" });
      deepStrictEqual(await bashSettingOutput(env), "custom-shell");
      return "the tilde-expanded executable ran the tool command";
    });

    await runScenario("[#21165] A live settings change takes precedence over an external edit of the same key", async (env) => {
      const settings = batchSettings(env, { theme: "dark" });
      themeFile(env.agentDir, "external-theme");
      const edit = writeResource(env.cwd, "external-theme-edit.mjs", `
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("external-theme-edit", {
          handler: async (_args, ctx) => {
            writeFileSync(${JSON.stringify(settings)}, JSON.stringify({
              theme: "external-theme", defaultThinkingLevel: "low",
            }));
            ctx.ui.notify("External theme edit saved", "info");
          },
        });
      `);
      const result = await runTui(bin, ["--offline", "--no-mcp", "--no-extensions", "-e", edit, ...ephemeralArgs], env, [
        ["\x1b[?2004h", "/external-theme-edit\r"], ["External theme edit saved", "/theme light\r"],
        ["Theme set to light", "\x04"],
      ]);
      assert(result.code === 0, result.output);
      const persisted = JSON.parse(readFileSync(settings, "utf8"));
      deepStrictEqual([persisted.theme, persisted.defaultThinkingLevel], ["light", "low"]);
      return "the theme update won while the unrelated external setting survived";
    });

    await runScenario("[#21179] Trusting a workspace loads project settings in the running session", async (env) => {
      const global = writeResource(env.agentDir, "global-mode/fixture.md", "Global template selected.");
      const project = writeResource(env.cwd, ".pi/project-mode/fixture.md", "Project template selected.");
      batchSettings(env, { prompts: [global] });
      batchSettings(env, { prompts: [project] }, join(env.cwd, ".pi"));
      mock.setTurns([{ text: "GLOBAL-TURN", textChunkSize: 32 }, { text: "PROJECT-TURN", textChunkSize: 32 }]);
      const result = await runTui(bin, ["--offline", "--no-mcp", "--no-extensions", "--no-approve", ...ephemeralArgs], env, [
        ["\x1b[?2004h", "/fixture\r"], ["GLOBAL-TURN", "", "/trust\r"],
        ["Current session: untrusted", "\r"], ["Trusted project:", "/fixture\r"],
        ["PROJECT-TURN", "", "\x04"],
      ]);
      assert(result.code === 0 && mock.requests.length === 2, result.output);
      deepStrictEqual(mock.requests.map(request => messageText(request, "user")), [
        ["Global template selected."], ["Global template selected.", "Project template selected."],
      ]);
      return "the same template command began using the project setting after trust changed";
    });

    // HTML generated from real session exports.
    await runScenario("[#19546] HTML export discards unrecognized terminal links and keeps their visible text", async (env) => {
      const transcript = await exportToolText(env, "\x1b]8;;fixture:example\x07kept text\x1b]8;;\x07\x1b[2J");
      assert(transcript.includes("kept text") && !transcript.includes("fixture:example") && !transcript.includes("\x1b"), transcript);
      return "only the visible label survived export";
    });

    const exportImage = async (env: IsolatedEnv, mimeType: string, data: string) =>
      transcriptHtml(await exportFixture(env, [{ type: "message", message: {
        role: "user", content: [{ type: "image", mimeType, data }],
      } }]));

    await runScenario("[#19568] HTML export escapes the MIME portion of embedded image attributes", async (env) => {
      const transcript = await exportImage(env, 'image/x-fixture"&', "AQID");
      assert(transcript.includes('src="data:image/x-fixture&quot;&amp;;base64,AQID"'), transcript);
      return "the image MIME value stayed within a single source attribute";
    });

    await runScenario("[#19569] HTML export escapes the data portion of embedded image attributes", async (env) => {
      const transcript = await exportImage(env, "image/png", 'AQID"&');
      assert(transcript.includes('src="data:image/png;base64,AQID&quot;&amp;"'), transcript);
      return "the image data stayed within a single source attribute";
    });

    await runScenario("[#19570] HTML export escapes transcript and sidebar entry identifiers", async (env) => {
      const html = await exportFixture(env, [{ id: 'fixture"&', type: "message", message: {
        role: "user", content: "Entry identifier fixture.",
      } }]);
      assert(html.includes('data-entry-id="fixture&quot;&amp;"'), html.slice(0, 8000));
      assert(transcriptHtml(html).includes('id="entry-fixture&quot;&amp;"'), transcriptHtml(html));
      return "both entry attributes used the same escaped identifier";
    });

    await runScenario("[#19571] Exported tree labels escape markup in session metadata", async (env) => {
      const html = await exportFixture(env, [
        { type: "message", message: { role: "toolResult", toolName: "tool<&>", toolCallId: "fixture", content: [] } },
        { type: "model_change", provider: "local", modelId: "model<&>" },
      ]);
      const tree = html.match(/<div id="tree-container">([\s\S]*?)<\/div>/)?.[1];
      assert(tree && tree.includes("tool&lt;&amp;&gt;") && tree.includes("model&lt;&amp;&gt;"), tree ?? "missing sidebar");
      assert(!tree.includes("tool<&>") && !tree.includes("model<&>"), tree);
      return "both metadata values appeared as visible text";
    });

    await runScenario("[#19572] Model labels in exported HTML headers render as text", async (env) => {
      const html = await exportFixture(env, [
        { type: "model_change", provider: "local", modelId: "fixture<&>" },
        { type: "message", message: { role: "assistant", provider: "local", model: "fixture<&>", content: [] } },
      ]);
      const header = html.match(/<div class="meta-grid">([\s\S]*?)<\/div>/)?.[1];
      assert(header?.includes("local/fixture&lt;&amp;&gt;") && !header.includes("local/fixture<&>"), header ?? "missing header");
      return "the header escaped the model's markup characters";
    });

    const exportedMarkdown = async (env: IsolatedEnv, content: string) =>
      transcriptHtml(await exportFixture(env, [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: content }] } }]));

    await runScenario("[#19564] Exported Markdown retains allowed link schemes and omits unknown schemes", async (env) => {
      const html = await exportedMarkdown(env,
        "[site](https://example.com/docs) [email](mailto:docs@example.com) [custom](fixture:blocked)");
      assert(html.includes('href="https://example.com/docs"') && html.includes('href="mailto:docs@example.com"')
        && html.includes("custom") && !html.includes('href="fixture:'), html);
      return "both allowed schemes retained links while the unknown scheme stayed plain text";
    });

    await runScenario("[#19565] Exported Markdown omits images with unknown URL schemes", async (env) => {
      const html = await exportedMarkdown(env, "![kept](https://example.com/image.png) ![excluded](fixture:blocked)");
      assert(html.includes('src="https://example.com/image.png"') && html.includes("excluded") && !html.includes('src="fixture:'), html);
      return "the HTTPS image was retained and the unknown scheme had no image source";
    });

    await runScenario("[#19566] Exported Markdown strips control bytes from URLs", async (env) => {
      const html = await exportedMarkdown(env, "[kept](https://exam\u0007ple.com/docs) [excluded](fix\u0007ture:blocked)");
      assert(html.includes('href="https://example.com/docs"') && html.includes("excluded")
        && !html.includes('href="fixture:') && !html.includes("\u0007"), html);
      return "control bytes were removed before emitting or rejecting the URLs";
    });

    await runScenario("[#19567] Exported Markdown escapes ampersands in link attributes", async (env) => {
      const html = await exportedMarkdown(env, "[params](https://example.com/docs?a=one&b=two)");
      assert(html.includes('href="https://example.com/docs?a=one&amp;b=two"') && html.includes(">params</a>"), html);
      return "the link retained both query parameters in an escaped attribute";
    });

    // Batch 8: Pi 1.12.0 CLI arguments, startup configuration, and package resources.
    const batch8Print = (env: IsolatedEnv, args: string[], input?: string) =>
      runLiveCommand(bin, ["--offline", "--no-mcp", "--print", ...args], env, input);

    // args.test.ts
    const batch8Tui = (env: IsolatedEnv, args: string[], steps: Array<[string, string, string?]>) =>
      runTui(bin, ["--offline", "--no-mcp", ...args], env, steps);

    const batch8ResumeReports = async (env: IsolatedEnv, args: string[]) => {
      env.env.OSC7577_TOKEN = "batch8-fixture-token";
      const path = writeResource(env.cwd, "resume.jsonl", [
        { type: "session", version: 3, id: "batch8-resume", cwd: env.cwd, timestamp: "2025-01-01T00:00:00.000Z" },
        { type: "message", id: "root", parentId: null, timestamp: "2025-01-01T00:00:00.000Z",
          message: { role: "user", content: "A persisted turn.", timestamp: 1735689600000 } },
      ].map(record => JSON.stringify(record)).join("\n") + "\n");
      const steps: Array<[string, string, string?]> = args.includes("--") ?
        [["Startup message reply.", "", "\x04"]] : [["\x1b[?2004h", "\x04"]];
      const tui = await batch8Tui(env, [...localArgs, "--session", path, ...args], steps);
      assert(tui.code === 0, tui.output);
      const reports = [...tui.output.matchAll(/\x1b\]7577;[^\x1b]*:argv=([^:]*):cwd=([^:]*):mac=/g)].map(report => ({
        argv: report[1].split(",").map(arg => Buffer.from(arg, "base64").toString()),
        cwd: Buffer.from(report[2], "base64").toString(),
      }));
      return { reports, path, output: tui.output };
    };

    await runScenario("[#19138] Resume metadata preserves the spelling, order, and values of resource flags", async (env) => {
      const extension = writeResource(env.cwd, "ext.ts", "export default function() {}");
      const other = writeResource(env.cwd, "other.ts", "export default function() {}");
      const skill = skillFile(env.cwd, "resume-skill", "Resume skill");
      const flags = ["-t", "read,grep", "--no-extensions", "-e", extension, "--extension", other,
        "--skill", skill, "--append-system-prompt", "Be terse", "-na"];
      const { reports, path, output } = await batch8ResumeReports(env, flags);
      assert(reports.length > 0, output);
      deepStrictEqual(reports[0], { argv: ["pi", "--session", path, "--no-mcp", ...flags], cwd: env.cwd });
      return "the TUI advertised a resume command carrying the original resource flags";
    });

    await runScenario("[#19139] Resume metadata excludes model selection, credentials, and startup messages", async (env) => {
      mock.setTurns([{ text: "Startup message reply.", textChunkSize: 32 }]);
      const { reports, path, output } = await batch8ResumeReports(env, [
        "--thinking", "high", "--api-key", "fixture-secret", "--use-theme", "dark", "--tools", "read", "--", "Startup message.",
      ]);
      deepStrictEqual(messageText(mock.requests[0], "user"), ["A persisted turn.", "Startup message."]);
      assert(reports.length > 0, output);
      deepStrictEqual(reports[0], { argv: ["pi", "--session", path, "--no-mcp", "--tools", "read"], cwd: env.cwd });
      return "the resume command retained the tool restriction and omitted session and display settings";
    });

    // package-manager.test.ts and skills.test.ts
    const batch8Skills = async (env: IsolatedEnv, args: string[] = []) =>
      (await batchCommands(env, args)).commands.filter(command => command.source === "skill");

    await runScenario("[case-20397] Skill discovery traverses ancestors outside a Git repository", async (env) => {
      const outer = join(env.cwd, ".agents");
      const middle = join(env.cwd, "a", ".agents");
      const leaf = join(env.cwd, "a", "b");
      mkdirSync(leaf, { recursive: true });
      const paths = [skillFile(outer, "root", "Root skill"), skillFile(middle, "middle", "Middle skill")];
      deepStrictEqual((await batch8Skills({ ...env, cwd: leaf }, ["--approve"])).map(command => command.path).sort(), paths.sort());
      return "both ancestor skills appeared in the command catalog";
    });

    await runScenario("[case-20399] A home skill is available without approving a project below HOME", async (env) => {
      const leaf = join(env.home, "scratch", "nested");
      mkdirSync(leaf, { recursive: true });
      const path = skillFile(join(env.home, ".agents"), "home-skill", "Home skill");
      const skills = await batch8Skills({ ...env, cwd: leaf }, ["--no-approve"]);
      deepStrictEqual(skills.map(command => command.path), [path]);
      return "the catalog treated the enclosing home skill as a user resource";
    });

    await runScenario("[case-20400] A symlink between the two user skill locations contributes one command", async (env) => {
      const path = skillFile(join(env.home, ".agents"), "shared", "Shared user skill");
      symlinkSync(dirname(dirname(path)), join(env.agentDir, "skills"));
      const skills = await batch8Skills(env);
      deepStrictEqual(skills.map(command => [command.name, command.description]), [["skill:shared", "Shared user skill"]]);
      return "both discovery routes resolved to a single skill command";
    });

    await runScenario("[case-20402] Parent Git ignore rules leave conventional project skills discoverable", async (env) => {
      writeResource(env.cwd, ".gitignore", ".pi\n");
      const path = skillFile(join(env.cwd, ".pi"), "auto-skill", "Auto skill");
      deepStrictEqual((await batch8Skills(env, ["--approve"])).map(command => command.path), [path]);
      return "the conventional project skill remained in the trusted catalog";
    });

    await runScenario("[case-20404] An explicit local extension file is loaded directly", async (env) => {
      const path = extensionMarker(env.cwd, "outside-extension-path.ts", "from-local-file");
      deepStrictEqual(await loadedExtensions(env, ["-e", path]), ["from-local-file"]);
      return "the file outside the default extension folder received session_start";
    });

    // git-update.test.ts uses a real checkout, with the remote kept inside the fixture.
    const batch8Git = async (env: IsolatedEnv, cwd: string, ...args: string[]) => {
      const result = await runLiveCommand("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", ...args], { ...env, cwd });
      assert(result.code === 0, JSON.stringify(result));
      return result.stdout.trim();
    };
    const batch8InstalledGit = async (env: IsolatedEnv, ref = "") => {
      const source = await gitFixture(env);
      const remote = source.slice("git:file://".length);
      await installBatchPackage(env, source + ref);
      const dir = join(env.agentDir, "packages", "git");
      const [checkout] = readdirSync(dir);
      return { source, remote, checkout: join(dir, checkout) };
    };
    const batch8Commit = async (env: IsolatedEnv, remote: string, body: string) => {
      writeResource(remote, "extensions/main.ts", body);
      await batch8Git(env, remote, "add", "extensions/main.ts");
      await batch8Git(env, remote, "commit", "-m", body);
      return batch8Git(env, remote, "rev-parse", "HEAD");
    };
    const batch8Update = async (env: IsolatedEnv, ...args: string[]) => {
      const result = await runLiveCommand(bin, ["update", ...args], env);
      assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
      return result.stdout;
    };

    await runScenario("[case-19773] Updating a current Git package leaves local checkout changes alone", async (env) => {
      const { checkout } = await batch8InstalledGit(env);
      const head = await batch8Git(env, checkout, "rev-parse", "HEAD");
      const untracked = writeResource(checkout, "notes.txt", "Local notes.");
      const tracked = writeResource(checkout, "extensions/main.ts", "// Local work");
      const trace = join(env.root, "git-trace");
      env.env.GIT_TRACE = trace;
      assert((await batch8Update(env)).includes("already up to date"), "current checkout was reported as updated");
      const commands = readFileSync(trace, "utf8");
      assert(commands.includes("git fetch --prune --no-tags origin") && !/git (reset|clean) /.test(commands), commands);
      deepStrictEqual(await batch8Git(env, checkout, "rev-parse", "HEAD"), head);
      deepStrictEqual([readFileSync(untracked, "utf8"), readFileSync(tracked, "utf8")], ["Local notes.", "// Local work"]);
      return "Git fetched remote state without resetting or cleaning the checkout";
    });

    await runScenario("[case-19776] A Git package follows a rewritten remote history", async (env) => {
      const { source, remote, checkout } = await batch8InstalledGit(env, "@v2");
      await batch8Git(env, checkout, "checkout", "main");
      batchSettings(env, { packages: [source] });
      const before = await batch8Commit(env, remote, "// Original new history");
      await batch8Update(env);
      deepStrictEqual(await batch8Git(env, checkout, "rev-parse", "HEAD"), before);
      await batch8Git(env, remote, "reset", "--hard", "v1");
      const after = await batch8Commit(env, remote, "// Rewritten history");
      await batch8Update(env);
      deepStrictEqual(await batch8Git(env, checkout, "rev-parse", "HEAD"), after);
      deepStrictEqual(readFileSync(join(checkout, "extensions/main.ts"), "utf8"), "// Rewritten history");
      return "the installed checkout followed the rewritten source";
    });

    await runScenario("[case-19777] Full and targeted updates restore the configured pinned Git ref", async (env) => {
      const { source, checkout, remote } = await batch8InstalledGit(env, "@v2");
      const expected = await batch8Git(env, remote, "rev-parse", "v2");
      for (const args of [[], [source + "@v2"]]) {
        await batch8Git(env, checkout, "checkout", "v1");
        await batch8Update(env, ...args);
        deepStrictEqual(await batch8Git(env, checkout, "rev-parse", "HEAD"), expected);
        assert(readFileSync(join(checkout, "extensions/main.ts"), "utf8").includes("version-two"), "pinned extension content was not restored");
      }
      return "both update entry points reconciled the checkout with the pinned revision";
    });

    await runScenario("[#20525] Update checks skip exact npm version pins", async (env) => {
      const source = "npm:batch8-pinned@1.2.3";
      const path = batchSettings(env, { packages: [source], npmCommand: [join(env.root, "missing-npm")] });
      const before = readFileSync(path, "utf8");
      deepStrictEqual(await batch8Update(env, source), `${source} is already up to date\n`);
      deepStrictEqual(readFileSync(path, "utf8"), before);
      return "the exact pin was preserved without invoking a package manager";
    });

    await runScenario("[case-20508] An autoload-disabled project package delta does not schedule an update", async (env) => {
      const source = "npm:batch8-delta";
      const installed = join(env.agentDir, "npm/node_modules/batch8-delta");
      writeResource(installed, "package.json", JSON.stringify({ name: "batch8-delta", version: "1.0.0" }));
      batchSettings(env, { packages: [source + "@1.0.0"], npmCommand: [join(env.root, "missing-user-npm")] });
      writeResource(env.agentDir, "trust.json", JSON.stringify({ [env.cwd]: true }));
      writeResource(env.cwd, ".pi/npm/node_modules/batch8-delta/package.json", JSON.stringify({ name: "batch8-delta", version: "1.0.0" }));
      const project = batchSettings(env, { packages: [{ source, autoload: false, extensions: ["-extensions/main.ts"] }],
        npmCommand: [join(env.root, "missing-project-npm")] }, join(env.cwd, ".pi"));
      const before = readFileSync(project, "utf8");
      assert((await batch8Update(env)).includes("already up to date"), "project delta scheduled a full update");
      assert((await batch8Update(env, source)).includes("already up to date"), "project delta scheduled a targeted update");
      deepStrictEqual(readFileSync(project, "utf8"), before);
      return "the project override remained an override of the installed user package";
    });

    // model-registry.test.ts
    const batch8Provider = (env: IsolatedEnv, config: Record<string, unknown>) =>
      writeModels(env.agentDir, { local: { ...localProvider, ...config } });
    const batch8Key = (env: IsolatedEnv, provider = "local") =>
      runLiveCommand(bin, ["--offline", "auth", "print-api-key", "--provider", provider], env);
    const batch8List = (env: IsolatedEnv, search: string) =>
      runLiveCommand(bin, ["--offline", "--list-models", search], env);

    await runScenario("An override without a matching model creates no catalog entry", async (env) => {
      batch8Provider(env, { modelOverrides: { "nonexistent/model-id": { name: "Should not appear" } } });
      const missing = await batch8List(env, "nonexistent/model-id");
      const existing = await batch8List(env, "mock-model");
      assert(missing.code === 0 && missing.stderr === "" && missing.stdout === 'No models matching "nonexistent/model-id".\n', JSON.stringify(missing));
      assert(existing.code === 0 && existing.stderr === "" && /local\s+mock-model/.test(existing.stdout), JSON.stringify(existing));
      return "the orphan override left the valid catalog available";
    });

    const batch8MissingKey = async (env: IsolatedEnv, apiKey: string) => {
      batch8Provider(env, { apiKey });
      const result = await batch8Key(env);
      assert(result.code !== 0 && result.stdout === "" && /no api key|failed to resolve/i.test(result.stderr), JSON.stringify(result));
    };

    await runScenario("A failing key command yields no credential", async (env) => {
      await batch8MissingKey(env, "!exit 1");
      return "print-api-key reported credential resolution failure";
    });

    await runScenario("A nonexistent key command yields no credential", async (env) => {
      await batch8MissingKey(env, "!nonexistent-command-12345");
      return "print-api-key failed without printing a key";
    });

    await runScenario("An empty successful key command yields no credential", async (env) => {
      await batch8MissingKey(env, "!printf ''");
      return "successful command exit alone did not configure an empty key";
    });

    await runScenario("Different providers resolve independent key commands", async (env) => {
      writeModels(env.agentDir, {
        "provider-a": { ...localProvider, apiKey: "!printf key-a" },
        "provider-b": { ...localProvider, apiKey: "!printf key-b" },
      });
      deepStrictEqual(await batch8Key(env, "provider-a"), { code: 0, stdout: "key-a\n", stderr: "" });
      deepStrictEqual(await batch8Key(env, "provider-b"), { code: 0, stdout: "key-b\n", stderr: "" });
      return "each provider printed the output of its own configured command";
    });

    // Startup, print, and resource reporting.
    const batch8Startup = async (env: IsolatedEnv, args: string[] = []) => {
      const tui = await batch8Tui(env, [...ephemeralArgs, ...args], [["\x1b[?2004h", "", "\x04"]]);
      assert(tui.code === 0, tui.output);
      return tui.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    };

    await runScenario("[#19706] Print exits successfully when its stdout reader closes", async (env) => {
      mock.setTurns([{ text: "Closed stdout fixture.", textChunkSize: 32 }]);
      const script = `
import subprocess, sys
child = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    child.stdout.close()
    _, err = child.communicate(timeout=4)
    sys.stderr.buffer.write(err)
    sys.exit(child.returncode)
finally:
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            child.kill()
    child.wait()
`;
      const result = await runLiveCommand("python3", ["-c", script, bin, "--offline", "--no-mcp", "--print", ...ephemeralArgs, "hello"], env);
      deepStrictEqual(result, { code: 0, stdout: "", stderr: "" });
      deepStrictEqual(mock.requests.length, 1);
      return "closing the real pipe did not turn a completed print request into an error";
    });

    await runScenario("[#19885] A selected theme is persisted to global settings", async (env) => {
      const settings = batchSettings(env, { theme: "dark" });
      const tui = await batch8Tui(env, ephemeralArgs, [
        ["\x1b[?2004h", "/theme light\r"], ["Theme set to light", "\x04"],
      ]);
      assert(tui.code === 0, tui.output);
      deepStrictEqual(JSON.parse(readFileSync(settings, "utf8")).theme, "light");
      return "the interactive theme change updated global settings";
    });

    await runScenario("[case-19894] Startup shows skill names in the compact resource listing", async (env) => {
      const path = skillFile(env.agentDir, "fixture-commit", "Fixture commit skill");
      const output = await batch8Startup(env);
      assert(output.includes("[Skills]") && output.includes("fixture-commit") && !output.includes(path), output);
      return "the compact listing identified the skill without its path";
    });

    await runScenario("[case-19897] Compact startup abbreviates loose extensions to filenames", async (env) => {
      extensionMarker(env.agentDir, "extensions/answer.ts", "answer");
      extensionMarker(env.agentDir, "extensions/btw.ts", "btw");
      const output = await batch8Startup(env);
      assert(output.includes("[Extensions]") && /answer\.ts, btw\.ts/.test(output)
        && !output.includes("extensions/answer.ts"), output);
      return "the startup list displayed both short extension names";
    });

    await runScenario("[case-19900] Compact startup labels an index extension by its parent folder", async (env) => {
      extensionMarker(env.agentDir, "extensions/local-index/index.ts", "indexed");
      const output = await batch8Startup(env);
      assert(output.includes("[Extensions]") && output.includes("local-index") && !output.includes("index.ts"), output);
      return "the resource heading identified the entry point by its folder";
    });

    await runScenario("[case-19901] Compact startup also abbreviates JavaScript index extensions", async (env) => {
      extensionMarker(env.agentDir, "extensions/js-index/index.js", "indexed");
      const output = await batch8Startup(env);
      assert(output.includes("[Extensions]") && output.includes("js-index") && !output.includes("index.js"), output);
      return "JavaScript and TypeScript entry points use the same folder label";
    });

    await runScenario("[case-19902] The compact list distinguishes loose extensions and directory entry points", async (env) => {
      extensionMarker(env.agentDir, "extensions/loose.ts", "loose");
      extensionMarker(env.agentDir, "extensions/nested-fixture/index.ts", "indexed");
      const output = await batch8Startup(env);
      assert(output.includes("[Extensions]") && /loose\.ts, nested-fixture/.test(output)
        && !output.includes("index.ts"), output);
      return "the loose module kept its filename and the indexed extension used its folder name";
    });

    await runScenario("[case-19903] Unique local index folders need no extra parent components", async (env) => {
      const alpha = extensionMarker(env.cwd, "parent/alpha/index.ts", "alpha");
      const beta = extensionMarker(env.cwd, "parent/beta/index.ts", "beta");
      const output = await batch8Startup(env, ["-e", alpha, "-e", beta]);
      assert(output.includes("[Extensions]") && /alpha, beta/.test(output) && !output.includes("parent/alpha"), output);
      return "the distinct directory names were sufficient to identify both entries";
    });

    await runScenario("[case-19905] A non-index file in a nested folder keeps its filename", async (env) => {
      const path = extensionMarker(env.cwd, "nested/main.ts", "nested");
      const output = await batch8Startup(env, ["-e", path]);
      assert(output.includes("[Extensions]") && output.includes("main.ts") && !output.includes("nested/main.ts"), output);
      return "the list used the explicit non-index module's filename";
    });

    await runScenario("[case-19910] Startup reports local context relative to cwd and global context relative to home", async (env) => {
      writeContext(env.agentDir, "Global instructions.");
      const path = writeContext(env.cwd, "Project instructions.");
      const homePath = ["~", ".pi", "agent", "AGENTS.md"].join("/");
      const output = await batch8Startup(env, ["--approve"]);
      assert(output.includes("[Context]") && output.includes(`${homePath}, AGENTS.md`) && !output.includes(path), output);
      return "global and local context paths were rendered relative to their respective roots";
    });

    await runScenario("[#19913] Reload preserves quiet startup and does not reveal a new resource listing", async (env) => {
      batchSettings(env, { quietStartup: true });
      skillFile(env.agentDir, "hidden-listing-skill", "A quiet startup skill");
      const tui = await batch8Tui(env, ephemeralArgs, [
        ["\x1b[?2004h", "/reload\r"], ["Reloaded extensions", "\x04"],
      ]);
      assert(tui.code === 0 && !tui.output.includes("[Skills]") && !tui.output.includes("hidden-listing-skill"), tui.output);
      return "loading resources again did not undo the quiet startup setting";
    });

    await runScenario("[#20841] Literal system prompt content is never displayed as a source path", async (env) => {
      writeContext(env.cwd, "Project instructions.");
      const literal = "This is literal startup instruction text.";
      const output = await batch8Startup(env, ["--approve", "--system-prompt", literal]);
      assert(output.includes("[Context]") && output.includes("AGENTS.md") && !output.includes(literal), output);
      assert((await batchSystem(env, ["--system-prompt", literal])).startsWith(literal), "literal prompt was not used");
      return "the instruction reached the model while only real paths were listed";
    });

    await runScenario("[#20844] Literal appended instruction text does not appear as a source path", async (env) => {
      writeContext(env.cwd, "Project instructions.");
      const literal = "This is literal appended instruction text.";
      const output = await batch8Startup(env, ["--approve", "--append-system-prompt", literal]);
      assert(output.includes("[Context]") && output.includes("AGENTS.md") && !output.includes(literal), output);
      assert((await batchSystem(env, ["--append-system-prompt", literal])).includes(literal), "literal addendum was not used");
      return "the addendum reached the model while the listing showed only real sources";
    });

    // settings-manager.test.ts and shell-path-exists.test.ts.
    await runScenario("[#21177] Startup surfaces separate global and project settings parse errors", async (env) => {
      const global = writeResource(env.agentDir, "settings.json", "{ invalid global json");
      const project = writeResource(env.cwd, ".pi/settings.json", "{ invalid project json");
      const result = await batch8Print(env, [...ephemeralArgs, "--approve", "Still run a turn."]);
      assert(result.code === 0 && result.stdout === "mock default response\n"
        && result.stderr.includes(global) && result.stderr.includes(project), JSON.stringify(result));
      deepStrictEqual([result.stderr.split(global).length, result.stderr.split(project).length], [2, 2]);
      return "both diagnostics appeared once and print output stayed usable";
    });

    await runScenario("Without a shell command prefix the default shell runs only the requested command", async (env) => {
      batchSettings(env, { theme: "dark" });
      mock.setTurns([{ toolCalls: [{ id: "shell-default", name: "bash", args: { command: "printf 'shell-default'" } }] }, { text: "Done." }]);
      const result = await batch8Print(env, [...ephemeralArgs, "Run the command."]);
      deepStrictEqual(result, { code: 0, stdout: "Done.\n", stderr: "" });
      deepStrictEqual(messageText(mock.requests[1], "tool"), ["shell-default"]);
      return "the bash result contained exactly the requested output";
    });

    await runScenario("On Linux the default shell uses the installed /bin/bash", async (env) => {
      mock.setTurns([{ toolCalls: [{ id: "shell-binary", name: "bash", args: { command: "printf '%s' \"$BASH\"" } }] }, { text: "Done." }]);
      const result = await batch8Print(env, [...ephemeralArgs, "Identify the shell."]);
      deepStrictEqual(result, { code: 0, stdout: "Done.\n", stderr: "" });
      deepStrictEqual(messageText(mock.requests[1], "tool"), ["/bin/bash"]);
      return "the real shell identified its executable";
    });

    await runScenario("A missing explicitly configured shell fails with its path", async (env) => {
      const path = join(env.root, "missing-bash");
      batchSettings(env, { shellPath: path });
      mock.setTurns([{ toolCalls: [{ id: "shell-missing", name: "bash", args: { command: "printf 'unexpected'" } }] }, { text: "Done." }]);
      const result = await batch8Print(env, [...ephemeralArgs, "Run the command."]);
      deepStrictEqual(result, { code: 0, stdout: "Done.\n", stderr: "" });
      const [failure] = messageText(mock.requests[1], "tool");
      assert(failure?.includes(path) && /not found|does not exist|ENOENT/i.test(failure) && !failure.includes("unexpected"), failure);
      return "the tool reported the missing executable instead of using the default shell";
    });

    // Package-manager contracts against an isolated registry and the actual npm executable.
    const batch8Registry = async (env: IsolatedEnv, name: string, versions: string[]) => {
      const archives = new Map<string, Uint8Array>();
      for (const version of versions) {
        const cwd = join(env.root, `archive-${version}`);
        writeResource(cwd, "package/package.json", JSON.stringify({ name, version }));
        extensionMarker(join(cwd, "package"), "extensions/index.ts", `${name}@${version}`);
        const tar = join(cwd, "package.tgz");
        deepStrictEqual(await runLiveCommand("tar", ["-czf", tar, "package"], { ...env, cwd }),
          { code: 0, stdout: "", stderr: "" });
        archives.set(version, readFileSync(tar));
      }
      const requests: string[] = [];
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        const url = new URL(request.url);
        requests.push(url.pathname);
        if (url.pathname === `/${name}`) {
          return Response.json({
            name,
            "dist-tags": { latest: versions.at(-1) },
            versions: Object.fromEntries(versions.map(version => [version, {
              name, version, dist: { tarball: new URL(`/${name}/-/${name}-${version}.tgz`, url).href },
            }])),
          });
        }
        const archive = versions.find(version => url.pathname === `/${name}/-/${name}-${version}.tgz`);
        return archive ? new Response(archives.get(archive)) : Response.json({ error: "not found" }, { status: 404 });
      } });
      return { requests, url: server.url.href, stop: () => server.stop(true) };
    };
    const batch8Npm = (env: IsolatedEnv, registry: string) => {
      const trace = join(env.root, "npm-argv");
      const wrapper = writeResource(env.root, "npm-wrapper", "#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$BATCH8_NPM_TRACE\"\nexec npm \"$@\"\n");
      chmodSync(wrapper, 0o755);
      Object.assign(env.env, {
        BATCH8_NPM_TRACE: trace, npm_config_registry: registry, npm_config_cache: join(env.root, "npm-cache"),
        npm_config_fetch_retries: "0", npm_config_audit: "false", npm_config_fund: "false", npm_config_ignore_scripts: "true",
      });
      return { argv: [wrapper], trace };
    };

    await runScenario("[#20432] Installing a user npm package places it in the agent-managed npm root", async (env) => {
      const name = "batch8-managed-package";
      const registry = await batch8Registry(env, name, ["1.0.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        batchSettings(env, { npmCommand: argv });
        const source = `npm:${name}`;
        deepStrictEqual(await installBatchPackage(env, source), [source]);
        const prefix = join(env.agentDir, "npm");
        assert(readFileSync(trace, "utf8").includes(`--prefix\n${prefix}\n`), readFileSync(trace, "utf8"));
        deepStrictEqual(JSON.parse(readFileSync(join(prefix, "node_modules", name, "package.json"), "utf8")).version, "1.0.0");
        const commands = readFileSync(trace, "utf8");
        deepStrictEqual(await loadedExtensions(env), [`${name}@1.0.0`]);
        rmSync(join(env.cwd, "loaded.txt"));
        deepStrictEqual(await loadedExtensions(env), [`${name}@1.0.0`]);
        deepStrictEqual(readFileSync(trace, "utf8"), commands);
      } finally {
        registry.stop();
      }
      return "the installed extension loaded on later runs without invoking npm again";
    });

    await runScenario("[case-20414] The npm invocation preserves a prefix containing spaces as one argv entry", async (env) => {
      const name = "batch8-spaced-package";
      const registry = await batch8Registry(env, name, ["1.0.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        const alternate = join(env.root, "agent with spaces");
        env.env.PI_CODING_AGENT_DIR = alternate;
        const spaced = { ...env, agentDir: alternate };
        batchSettings(spaced, { npmCommand: argv });
        deepStrictEqual(await installBatchPackage(spaced, `npm:${name}`), [`npm:${name}`]);
        const prefix = join(alternate, "npm");
        const args = readFileSync(trace, "utf8").trimEnd().split("\n");
        deepStrictEqual(args[args.indexOf("--prefix") + 1], prefix);
        assert(existsSync(join(prefix, "node_modules", name, "package.json")), "npm did not install to the exact prefix");
      } finally {
        registry.stop();
      }
      return "the actual npm child received and used the intact path";
    });

    await runScenario("[case-20526] A package update reads the latest available version via npm view", async (env) => {
      const name = "batch8-view-package";
      const registry = await batch8Registry(env, name, ["1.0.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        const source = `npm:${name}`;
        batchSettings(env, { packages: [source], npmCommand: argv });
        writeResource(env.agentDir, `npm/node_modules/${name}/package.json`, JSON.stringify({ name, version: "1.0.0" }));
        assert((await batch8Update(env, source)).includes("already up to date"), "current npm package was reported as updated");
        assert(readFileSync(trace, "utf8").includes(`view\n${name}\nversion\n--json\n`), readFileSync(trace, "utf8"));
        assert(registry.requests.includes(`/${name}`) && registry.requests.every(path => !path.endsWith(".tgz")), JSON.stringify(registry.requests));
      } finally {
        registry.stop();
      }
      return "the metadata lookup reached the registry without downloading a package";
    });

    await runScenario("[case-20527] Metadata checks honor all configured npm command arguments", async (env) => {
      const name = "batch8-wrapped-view";
      const registry = await batch8Registry(env, name, ["1.0.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        const source = `npm:${name}`;
        batchSettings(env, { packages: [source], npmCommand: ["env", "npm_config_loglevel=error", ...argv] });
        writeResource(env.agentDir, `npm/node_modules/${name}/package.json`, JSON.stringify({ name, version: "1.0.0" }));
        await batch8Update(env, source);
        assert(readFileSync(trace, "utf8").includes(`view\n${name}\nversion\n--json\n`), readFileSync(trace, "utf8"));
        assert(registry.requests.includes(`/${name}`), JSON.stringify(registry.requests));
      } finally {
        registry.stop();
      }
      return "npm view ran through the configured env wrapper and reached the isolated registry";
    });

    await runScenario("[#20436] A failed package install reports the failed attempt and leaves no registration", async (env) => {
      const name = "batch8-missing-package";
      const registry = await batch8Registry(env, "batch8-present-package", []);
      try {
        const { argv } = batch8Npm(env, registry.url);
        const settings = batchSettings(env, { npmCommand: argv });
        const before = readFileSync(settings, "utf8");
        const result = await runLiveCommand(bin, ["install", `npm:${name}@1.0.0`], env);
        assert(result.code !== 0 && result.stderr.includes(name) && /404|not found/i.test(result.stderr), JSON.stringify(result));
        assert(registry.requests.includes(`/${name}`), JSON.stringify(registry.requests));
        deepStrictEqual(readFileSync(settings, "utf8"), before);
      } finally {
        registry.stop();
      }
      return "an actual registry 404 failed install without recording the missing source";
    });

    const batch8GitDependency = (env: IsolatedEnv) => {
      const name = "batch8-git-dependency";
      const path = join(env.root, "local-dependency");
      writeResource(path, "package.json", JSON.stringify({ name, version: "1.0.0" }));
      return { name, path };
    };

    await runScenario("[case-20427] An updated Git package installs runtime dependencies without peers", async (env) => {
      const { remote, checkout } = await batch8InstalledGit(env);
      const { name, path } = batch8GitDependency(env);
      const { argv, trace } = batch8Npm(env, "http://127.0.0.1:1/");
      batchSettings(env, { packages: [`git:file://${remote}`], npmCommand: argv });
      writeResource(remote, "package.json", JSON.stringify({
        name: "batch8-git-package", version: "1.0.0", dependencies: { [name]: `file:${path}` },
        peerDependencies: { "unavailable-fixture-peer": "1.0.0" },
      }));
      await batch8Git(env, remote, "add", "package.json");
      await batch8Git(env, remote, "commit", "-m", "Declare runtime dependency and an unavailable peer");
      await batch8Update(env);
      const commands = readFileSync(trace, "utf8");
      assert(commands.includes("install\n--omit=dev\n--legacy-peer-deps\n--no-audit\n--no-fund\n"), commands);
      assert(existsSync(join(checkout, "node_modules", name, "package.json"))
        && !existsSync(join(checkout, "node_modules", "unavailable-fixture-peer")), "npm did not install exactly the required runtime dependency");
      return "the dependency was present and the unavailable peer was never required";
    });

    await runScenario("[#20428] Updating a current Git checkout repairs missing dependencies without cleaning", async (env) => {
      const { source, checkout, remote } = await batch8InstalledGit(env);
      const { name, path } = batch8GitDependency(env);
      const { argv, trace } = batch8Npm(env, "http://127.0.0.1:1/");
      batchSettings(env, { packages: [source], npmCommand: argv });
      writeResource(remote, "package.json", JSON.stringify({
        name: "batch8-repair", version: "1.0.0", dependencies: { [name]: `file:${path}` },
      }));
      await batch8Git(env, remote, "add", "package.json");
      await batch8Git(env, remote, "commit", "-m", "Declare a runtime dependency");
      await batch8Update(env, source);
      const installed = join(checkout, "node_modules", name);
      assert(existsSync(join(installed, "package.json")), "first update did not install the dependency");
      rmSync(join(checkout, "node_modules"), { recursive: true, force: true });
      rmSync(trace);
      const localFile = writeResource(checkout, "local.txt", "Keep this during repair.");
      const gitTrace = join(env.root, "git-trace");
      env.env.GIT_TRACE = gitTrace;
      await batch8Update(env, source);
      assert(existsSync(join(installed, "package.json")) && existsSync(localFile), "repair did not preserve the local untracked file");
      assert(readFileSync(trace, "utf8").includes("install\n--omit=dev\n--legacy-peer-deps\n"), readFileSync(trace, "utf8"));
      assert(!readFileSync(gitTrace, "utf8").includes("git clean "), readFileSync(gitTrace, "utf8"));
      return "the second update repaired node_modules at the same commit without cleaning the checkout";
    });

    // Model startup configuration and provider request behavior.
    const batch8OpenRouter = (env: IsolatedEnv, config: Record<string, unknown> = {}) =>
      writeModels(env.agentDir, { openrouter: { baseUrl: mock.baseUrl, api: "openai-completions", apiKey: "fixture-key", ...config } });
    const batch8Model = (env: IsolatedEnv, provider: string, id: string, args: string[] = []) =>
      printTurn(env, ["--no-session", "--provider", provider, "--model", id, ...args, "Inspect the model."]);

    await runScenario("Setting a provider base URL preserves its built-in model inventory", async (env) => {
      env.env.OPENROUTER_API_KEY = "fixture-key";
      const before = await batch8List(env, "openrouter/");
      const models = (text: string) => text.split("\n").filter(line => line.startsWith("openrouter\t"));
      assert(before.code === 0 && before.stderr === "" && models(before.stdout).length > 1, JSON.stringify(before));
      batch8OpenRouter(env);
      const after = await batch8List(env, "openrouter/");
      assert(after.code === 0 && after.stderr === "", JSON.stringify(after));
      deepStrictEqual(models(after.stdout), models(before.stdout));
      return "overriding the endpoint did not replace any built-in model rows";
    });

    await runScenario("All selected built-in models use the overridden provider endpoint", async (env) => {
      batch8OpenRouter(env, { baseUrl: mock.baseUrl.replace("/v1", "/overridden") });
      for (const id of ["openai/gpt-4o", "openai/gpt-5.6-terra"]) {
        const request = await batch8Model(env, "openrouter", id);
        deepStrictEqual([request.path, request.body.model], ["/overridden/chat/completions", id]);
      }
      return "two distinct built-in models reached the overridden path";
    });

    await runScenario("[#20087] Built-in models use headers configured at provider scope", async (env) => {
      batch8OpenRouter(env, { headers: { "X-Custom-Header": "custom-value" } });
      for (const id of ["openai/gpt-4o", "openai/gpt-5.6-terra"]) {
        const request = await batch8Model(env, "openrouter", id);
        deepStrictEqual(request.headers["x-custom-header"], "custom-value");
      }
      return "the configured provider header reached both requests";
    });

    await runScenario("Several model overrides on one provider apply independently", async (env) => {
      const routes = [["openai/gpt-4o", ["openai"]], ["openai/gpt-5.6-terra", ["azure"]]] as const;
      batch8OpenRouter(env, { modelOverrides: Object.fromEntries(routes.map(([id, only]) => [id, {
        compat: { openRouterRouting: { only } },
      }])) });
      for (const [id, only] of routes) {
        const request = await batch8Model(env, "openrouter", id);
        deepStrictEqual(request.body.provider, { only });
      }
      return "each built-in model sent its own provider routing policy";
    });

    await runScenario("A provider endpoint override composes with one model's name override", async (env) => {
      batch8OpenRouter(env, {
        baseUrl: mock.baseUrl.replace("/v1", "/proxy"),
        modelOverrides: { "openai/gpt-4o": { name: "Proxied model" } },
      });
      const changed = await batch8Model(env, "openrouter", "openai/gpt-4o");
      const sibling = await batch8Model(env, "openrouter", "openai/gpt-5.6-terra");
      deepStrictEqual([changed.path, sibling.path], ["/proxy/chat/completions", "/proxy/chat/completions"]);
      for (const [id, renamed] of [["openai/gpt-4o", true], ["openai/gpt-5.6-terra", false]] as const) {
        const state = await rpcState(env, ["--no-session", "--provider", "openrouter", "--model", id]);
        const model = state.model as { name: string; baseUrl: string };
        deepStrictEqual(model.baseUrl, mock.baseUrl.replace("/v1", "/proxy"));
        deepStrictEqual(model.name === "Proxied model", renamed);
      }
      return "both models used the proxy while only the selected override changed its name";
    });

    await runScenario("A model override adds its configured header at request time", async (env) => {
      batch8OpenRouter(env, { modelOverrides: { "openai/gpt-4o": { headers: { "X-Custom-Model-Header": "value" } } } });
      const changed = await batch8Model(env, "openrouter", "openai/gpt-4o");
      const sibling = await batch8Model(env, "openrouter", "openai/gpt-5.6-terra");
      deepStrictEqual([changed.headers["x-custom-model-header"], sibling.headers["x-custom-model-header"]], ["value", undefined]);
      return "the model-specific header was isolated to its own request";
    });

    await runScenario("Scoped model resolution treats brackets as literal ID characters before globbing", async (env) => {
      const exact = "bracketed-model[1m]";
      batch8Provider(env, { models: [exact, "bracketed-model1", "bracketed-modelm"].map(id => ({ id, reasoning: true })) });
      const state = await rpcState(env, ["--no-session", "--models", `local/${exact}:high`]);
      deepStrictEqual([(state.model as { id: string }).id, state.thinkingLevel], [exact, "high"]);
      return "the exact bracketed model won over glob matches and retained its thinking level";
    });

    await runScenario("[case-19208] Deleting one stored credential preserves all other credentials", async (env) => {
      const kept = { type: "api_key", key: "other-fixture-key" };
      const file = writeResource(env.agentDir, "auth.json", JSON.stringify({
        openai: { type: "api_key", key: "deleted-fixture-key" }, local: kept,
      }));
      const result = await runLiveCommand(bin, ["auth", "logout", "openai"], env);
      assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
      deepStrictEqual(JSON.parse(readFileSync(file, "utf8")), { local: kept });
      deepStrictEqual(await batch8Key(env), { code: 0, stdout: kept.key + "\n", stderr: "" });
      return "the other provider's credential remained readable after logout";
    });

    await runScenario("[#19204] Changing stored credentials preserves the existing auth file's mode", async (env) => {
      const file = writeResource(env.agentDir, "auth.json", JSON.stringify({
        local: { type: "api_key", key: "remaining-fixture-key" }, openai: { type: "api_key", key: "deleted-fixture-key" },
      }));
      chmodSync(file, 0o660);
      const result = await runLiveCommand(bin, ["auth", "logout", "openai"], env);
      assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
      const { statSync } = await import("node:fs");
      deepStrictEqual(statSync(file).mode & 0o777, 0o660);
      assert(!JSON.parse(readFileSync(file, "utf8")).openai, "logout did not change the credential file");
      return "the existing file mode survived an on-disk mutation";
    });

    // Session files at the CLI and export boundaries.
    const batch8Session = (env: IsolatedEnv, entries: Array<Record<string, unknown>>, name = "fixture") => {
      const timestamp = "2025-01-01T00:00:00.000Z";
      return writeResource(env.cwd, `${name}.jsonl`, [
        { type: "session", version: 3, id: name, cwd: env.cwd, timestamp },
        ...entries.map((entry, i) => ({ type: "message", id: `r${i}`, parentId: i ? `r${i - 1}` : null, timestamp, ...entry })),
      ].map(record => JSON.stringify(record)).join("\n") + "\n");
    };

    await runScenario("A redirected print session emits no interactive resume command", async (env) => {
      env.env.OSC7577_TOKEN = "batch8-fixture-token";
      const session = batch8Session(env, [{ message: { role: "user", content: "Earlier turn." } }]);
      deepStrictEqual(await batch8Print(env, [...localArgs, "--session", session, "One more turn."]), {
        code: 0, stdout: "mock default response\n", stderr: "",
      });
      deepStrictEqual(messageText(mock.requests[0], "user"), ["Earlier turn.", "One more turn."]);
      return "the resumed conversation ran with stdout containing only the reply";
    });

    await runScenario("[case-19739] An interactive in-memory session advertises no resume command", async (env) => {
      env.env.OSC7577_TOKEN = "batch8-fixture-token";
      mock.setTurns([{ text: "Completed ephemeral reply.", textChunkSize: 32 }]);
      const tui = await batch8Tui(env, ephemeralArgs, [
        ["\x1b[?2004h", "An ephemeral turn.\r"], ["Completed ephemeral reply.", "", "\x04"],
      ]);
      assert(tui.code === 0 && !tui.output.includes("\x1b]7577;"), tui.output);
      deepStrictEqual(mock.requests.length, 1);
      return "the completed in-memory turn provided no resumable file";
    });

    await runScenario("[case-19742] Program resume reports append the original tool and extension options", async (env) => {
      const pathArg = extensionMarker(env.cwd, "resume-ext.ts", "active");
      const flags = ["-t", "read", "-e", pathArg];
      const { reports, path } = await batch8ResumeReports(env, flags);
      deepStrictEqual(reports[0], { argv: ["pi", "--session", path, "--no-mcp", ...flags], cwd: env.cwd });
      return "the reported argv retained the exact tool and extension restrictions";
    });

    await runScenario("An empty session file is rewritten with a valid header", async (env) => {
      const file = writeResource(env.cwd, "empty.jsonl", "");
      const state = await rpcState(env, [...localArgs, "--session", file]);
      const records = parseJsonLines(readFileSync(file, "utf8"));
      deepStrictEqual(records.length, 1);
      assert(records[0].type === "session" && records[0].id === state.sessionId && typeof state.sessionId === "string", JSON.stringify({ records, state }));
      return "opening the file stored exactly the new session header";
    });

    await runScenario("Recovering an empty explicit session retains its supplied file path", async (env) => {
      const file = writeResource(env.cwd, "my-session.jsonl", "");
      const state = await rpcState(env, [...localArgs, "--session", file]);
      deepStrictEqual(state.sessionFile, file);
      return "the RPC state still referenced the explicitly selected session file";
    });

    await runScenario("Reopening an initialized empty session preserves its generated identity", async (env) => {
      const file = writeResource(env.cwd, "empty.jsonl", "");
      const args = [...localArgs, "--session", file];
      const first = await rpcState(env, args);
      const second = await rpcState(env, args);
      assert(typeof first.sessionId === "string" && first.sessionId.length > 0, JSON.stringify(first));
      deepStrictEqual(second.sessionId, first.sessionId);
      deepStrictEqual(parseJsonLines(readFileSync(file, "utf8"))[0].id, first.sessionId);
      return "both CLI processes opened the same persisted session identity";
    });

    await runScenario("[case-21070] In-memory session startup stays off the sessions filesystem", async (env) => {
      const missing = join(env.root, "unused-sessions");
      await printTurn(env, [...ephemeralArgs, "--session-dir", missing, "Run without saving."]);
      assert(!existsSync(missing), "print mode created a directory for an in-memory session");
      return "the completed nonpersistent turn created no session directory";
    });

    await runScenario("[#20344] Updating only models leaves extension package state untouched", async (env) => {
      const path = batchSettings(env, { packages: ["npm:batch8-uninstalled"], npmCommand: [join(env.root, "missing-npm")] });
      const before = readFileSync(path, "utf8");
      const seenPaths: string[] = [];
      let failStatus = 0;
      const catalogServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          seenPaths.push(url.pathname);
          if (failStatus !== 0) {
            return new Response("catalog unavailable", { status: failStatus });
          }
          if (url.pathname.endsWith("/api/models/providers/openai")) {
            return Response.json([
              {
                id: "gpt-loopback-e2e-20344",
                name: "Loopback E2E 20344",
                api: "openai-completions",
                baseUrl: "https://api.openai.com/v1",
                reasoning: false,
                input: ["text"],
                contextWindow: 128000,
                maxTokens: 8192,
                cost: { input: 1.0, output: 2.0, cacheRead: 0.0, cacheWrite: 0.0 },
              },
            ]);
          }
          return new Response("not found", { status: 404 });
        },
      });
      try {
        const baseEnv = { ...env.env, PI_MODELS_CATALOG_URL: `http://127.0.0.1:${catalogServer.port}` };
        delete baseEnv.PI_OFFLINE;
        const okEnv = { ...env, env: baseEnv };
        const result = await runLiveCommand(bin, ["update", "--models"], okEnv);
        deepStrictEqual(result, { code: 0, stdout: "Model catalogs refreshed\n", stderr: "" });
        assert(seenPaths.some((p) => p.includes("/api/models/providers/openai")), JSON.stringify(seenPaths));
        const storePath = join(env.agentDir, "models-store.json");
        assert(existsSync(storePath), "models-store.json was not written");
        const storeText = readFileSync(storePath, "utf8");
        assert(storeText.includes("gpt-loopback-e2e-20344"), storeText);
        deepStrictEqual(readFileSync(path, "utf8"), before);
        assert(!existsSync(join(env.agentDir, "npm")), "refresh installed an extension package");

        const hitsBeforeOffline = seenPaths.length;
        const offlineResult = await runLiveCommand(bin, ["update", "--models"], {
          ...env,
          env: { ...baseEnv, PI_OFFLINE: "1" },
        });
        deepStrictEqual(offlineResult.code, 0);
        assert(/offline/i.test(offlineResult.stdout), JSON.stringify(offlineResult));
        deepStrictEqual(seenPaths.length, hitsBeforeOffline);

        failStatus = 500;
        const failResult = await runLiveCommand(bin, ["update", "--models"], okEnv);
        assert(failResult.code !== 0, JSON.stringify(failResult));
        assert(failResult.stderr.trim().length > 0, JSON.stringify(failResult));
      } finally {
        catalogServer.stop(true);
      }
      return "loopback catalog refresh wrote models-store.json, honored PI_OFFLINE, and surfaced errors";
    });

    // Command restrictions and resource changes across a real interactive reload.
    const batch8ReloadTools = async (env: IsolatedEnv, options: string[], initial: string[], updated: string[], inactive = false) => {
      const settings = batchSettings(env, { defaultTools: initial });
      const extension = writeResource(env.cwd, "tool-reload.ts", `
        import { writeFileSync } from "node:fs";
        export default pi => {
          if (${inactive}) pi.registerTool({
            name: "inactive_tool", label: "Inactive Tool", description: "Available on demand", defaultActive: false,
            parameters: { type: "object" }, async execute() { return { content: [], details: {} }; },
          });
          pi.registerCommand("edit-tool-settings", {
            description: "Edit tool settings on disk",
            async handler(_args, ctx) {
              writeFileSync(${JSON.stringify(settings)}, ${JSON.stringify(JSON.stringify({ defaultTools: updated }))});
              ctx.ui.notify("Edited tool settings", "info");
            },
          });
        };
      `);
      mock.reset();
      mock.setTurns([{ text: "FIRST-REPLY", textChunkSize: 32 }, { text: "SECOND-REPLY", textChunkSize: 32 }]);
      const tui = await batch8Tui(env, ["-e", extension, ...ephemeralArgs, ...options], [
        ["\x1b[?2004h", "Before reload\r"], ["FIRST-REPLY", "", "/edit-tool-settings\r"],
        ["Edited tool settings", "/reload\r"], ["models, skills, prompts, themes, and keybindings", "After reload\r"], ["SECOND-REPLY", "", "\x04"],
      ]);
      assert(tui.code === 0, tui.output);
      return mock.requests.map(request => toolNames(request).sort());
    };

    await runScenario("[#19483] A negative CLI tool modifier survives a settings reload", async (env) => {
      deepStrictEqual(await batch8ReloadTools(env, ["--tools", "-bash,+grep"], ["read"], ["read", "bash", "inactive_tool"], true),
        [["grep", "read"], ["grep", "inactive_tool", "read"]]);
      return "the edited default added the explicitly enabled extension tool and kept bash disabled";
    });

    await runScenario("[#19484] Explicit CLI tool restrictions stay in force after reload", async (env) => {
      deepStrictEqual(await batch8ReloadTools(env, ["--tools", "read"], [], ["+grep"]), [["read"], ["read"]]);
      deepStrictEqual(await batch8ReloadTools(env, ["--no-builtin-tools"], [], ["+grep"]), [[], []]);
      return "the allowlist and builtin restriction both survived a disk settings change";
    });

    // Saved project trust, diagnostics, and the real share command.
    const batch8TrustProbe = (env: IsolatedEnv) => {
      writeContext(env.cwd, "Project instructions.");
      const log = join(env.cwd, "trust-probe.json");
      const extension = writeResource(env.root, "trust-probe.ts", `
        import { writeFileSync } from "node:fs";
        export default pi => pi.on("session_start", (_event, ctx) => {
          writeFileSync(${JSON.stringify(log)}, JSON.stringify({ trusted: ctx.isProjectTrusted() }));
        });
      `);
      return async () => {
        deepStrictEqual(await batch8Print(env, [...ephemeralArgs, "-e", extension, "Check trust."]),
          { code: 0, stdout: "mock default response\n", stderr: "" });
        return JSON.parse(readFileSync(log, "utf8")).trusted;
      };
    };

    await runScenario("[case-20665] A saved untrusted decision is visible to an explicitly loaded extension", async (env) => {
      const probe = batch8TrustProbe(env);
      writeResource(env.agentDir, "trust.json", JSON.stringify({ [env.cwd]: false }));
      deepStrictEqual(await probe(), false);
      return "the extension's startup context reported the saved denial";
    });

    await runScenario("[case-20666] A workspace containing only AGENTS.md is automatically trusted", async (env) => {
      const probe = batch8TrustProbe(env);
      deepStrictEqual(await probe(), true);
      return "the extension's startup context observed automatic trust";
    });

    await runScenario("[case-20667] Saved trust decisions take precedence over automatic trust", async (env) => {
      const probe = batch8TrustProbe(env);
      deepStrictEqual(await probe(), true);
      const trust = writeResource(env.agentDir, "trust.json", JSON.stringify({ [env.cwd]: false }));
      deepStrictEqual(await probe(), false);
      writeFileSync(trust, JSON.stringify({ [env.cwd]: true }));
      deepStrictEqual(await probe(), true);
      return "an explicit denial overrode auto-trust and a subsequent approval restored it";
    });

    const batch8NoShareTransport = (env: IsolatedEnv) => {
      const path = writeResource(env.root, "bin/gh", "#!/bin/sh\nprintf invoked > \"$BATCH8_GH_TRACE\"\nexit 97\n");
      chmodSync(path, 0o755);
      env.env.PATH = `${dirname(path)}:${env.env.PATH}`;
      env.env.BATCH8_GH_TRACE = join(env.root, "gh-invoked");
      return env.env.BATCH8_GH_TRACE;
    };

    await runScenario("[case-21144] Sharing reports an unwritable export directory before uploading", async (env) => {
      const trace = batch8NoShareTransport(env);
      env.env.TMPDIR = join(env.root, "missing", "tmp");
      const session = batch8Session(env, [{ message: { role: "user", content: "Share fixture." } }]);
      const tui = await batch8Tui(env, [...localArgs, "--session", session], [
        ["\x1b[?2004h", "/share\r"], ["Failed to export session: ENOENT", "\x04"],
      ]);
      assert(tui.code === 0 && !existsSync(trace), tui.output);
      return "the interactive error appeared and the upload command was never invoked";
    });

    await runScenario("[case-21145] Forced Radius sharing reports missing authentication before uploading", async (env) => {
      const trace = batch8NoShareTransport(env);
      batchSettings(env, { sessionShareDestination: "radius" });
      const session = batch8Session(env, [{ message: { role: "user", content: "Share fixture." } }]);
      const tui = await batch8Tui(env, [...localArgs, "--session", session], [
        ["\x1b[?2004h", "/share\r"], ["Radius authentication is not configured. Run '/login radius' first.", "\x04"],
      ]);
      assert(tui.code === 0 && !existsSync(trace), tui.output);
      return "the TUI surfaced the configured destination's auth error without using GitHub";
    });

    await runScenario("[#19495] A deleted working directory produces an actionable CLI diagnostic", async (env) => {
      const cwd = join(env.root, "removed-cwd");
      mkdirSync(cwd);
      const result = await runLiveCommand("python3", ["-c",
        "import os, sys; os.chdir(sys.argv[1]); os.rmdir(sys.argv[1]); os.execv(sys.argv[2], sys.argv[2:])",
        cwd, bin, "--offline", "--print", ...ephemeralArgs, "hello",
      ], env);
      assert(result.code === 1 && result.stdout === "" && /working directory.*(deleted|no longer exists)/i.test(result.stderr)
        && /change to an existing directory/i.test(result.stderr), JSON.stringify(result));
      deepStrictEqual(mock.requests, []);
      return "the diagnostic identified the missing cwd and told the user how to recover";
    });

    await runScenario("JSON stream deltas retain cumulative usage without message snapshots", async (env) => {
      mock.setTurns([{ text: "hello", textChunkSize: 2 }]);
      const result = await runLiveCommand(bin, ["--offline", "--no-mcp", "--mode", "json", ...ephemeralArgs, "respond"], env);
      assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
      const events = parseJsonLines(result.stdout);
      const update = events.find(event => event.type === "message_update" && Number((event.usage as Record<string, unknown>)?.totalTokens) > 0);
      const end = events.find(event => event.type === "message_end" && (event.message as Record<string, unknown>)?.role === "assistant");
      assert(update && end && update.usage && !("message" in update) && !("partial" in (update.assistantMessageEvent as object)), JSON.stringify(events));
      deepStrictEqual(update.usage, (end.message as Record<string, unknown>).usage);
      return "the compact update carried the same accumulated usage as the final assistant message";
    });

    // agent-session-retry.test.ts through the RPC print-mode runtime.
    const batch8Retry = async (env: IsolatedEnv, failures: number, maxRetries: number, maxAgentDelayMs: number) => {
      batchSettings(env, { retry: { enabled: true, maxRetries, baseDelayMs: 1, maxAgentDelayMs, provider: { maxRetries: 0 } } });
      mock.setTurns([...Array.from({ length: failures }, () => ({ status: 503 })), { text: "Success." }]);
      const result = await runLiveCommand(bin, ["--offline", "--no-mcp", "--mode", "rpc", ...ephemeralArgs],
        env, '{"id":"retry","type":"prompt","message":"Test"}\n');
      assert(result.code === 0 && result.stderr === "", JSON.stringify(result));
      const events = parseJsonLines(result.stdout);
      return {
        starts: events.filter(event => event.type === "auto_retry_start"),
        ends: events.filter(event => event.type === "auto_retry_end"),
      };
    };

    await runScenario("[case-19011] A transient provider error emits one retry and then succeeds", async (env) => {
      const { starts, ends } = await batch8Retry(env, 1, 3, 60000);
      deepStrictEqual(starts.map(event => event.attempt), [1]);
      deepStrictEqual(ends.map(event => event.success), [true]);
      deepStrictEqual(mock.requests.length, 2);
      return "the single retry completed successfully and cleared retry state";
    });

    await runScenario("[case-19012] Exhausting the configured retry count emits a final failure", async (env) => {
      const { starts, ends } = await batch8Retry(env, 3, 2, 60000);
      deepStrictEqual(starts.map(event => event.attempt), [1, 2]);
      deepStrictEqual(ends.map(event => event.success), [false]);
      deepStrictEqual(mock.requests.length, 3);
      return "the prompt stopped after exactly two retries";
    });

    await runScenario("Retry events show delays capped at the configured maximum", async (env) => {
      const { starts, ends } = await batch8Retry(env, 4, 5, 5);
      deepStrictEqual(starts.map(event => event.delayMs), [1, 2, 4, 5]);
      deepStrictEqual(ends.map(event => event.success), [true]);
      deepStrictEqual(mock.requests.length, 5);
      return "the exponential delay reached the cap before the eventual success";
    });

    // Prompt-template metadata as it appears in the interactive slash menu.
    const batch8PromptHint = async (env: IsolatedEnv, hintLine: string, expected: string) => {
      writeResource(env.agentDir, "prompts/fixture-prompt.md",
        `---\ndescription: Fixture prompt description\n${hintLine}---\nAnalyze the fixture.\n`);
      const tui = await batch8Tui(env, ephemeralArgs, [
        ["\x1b[?2004h", "/fixture-pro"], ["Fixture prompt description", "\x03", "\x04"],
      ]);
      assert(tui.code === 0, tui.output);
      const output = tui.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
      const item = output.match(/\/fixture-prompt\s+([^│\x1b\r\n]+)/)?.[1].trim();
      deepStrictEqual(item, expected);
    };

    await runScenario("[case-20760] A prompt without an argument hint displays its description alone", async (env) => {
      await batch8PromptHint(env, "", "Fixture prompt description");
      return "the slash menu did not add a placeholder or separator";
    });

    await runScenario("[case-20761] An empty argument hint is omitted from the slash menu", async (env) => {
      await batch8PromptHint(env, 'argument-hint: ""\n', "Fixture prompt description");
      return "the empty frontmatter field left the command description intact";
    });

    await runScenario("[case-20437] A bare HTTPS GitHub package source is passed to the real Git clone command", async (env) => {
      const fileSource = await gitFixture(env);
      const source = "https://github.com/batch8-fixture/package";
      const trace = join(env.root, "git-trace");
      Object.assign(env.env, {
        GIT_TRACE: trace, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${fileSource.slice(4)}.insteadOf`,
        GIT_CONFIG_VALUE_0: source, GIT_ALLOW_PROTOCOL: "file",
      });
      const result = await runLiveCommand(bin, ["install", source], env);
      assert(result.code === 0 && result.stderr === "" && result.stdout.includes("Installed"), JSON.stringify(result));
      const commands = readFileSync(trace, "utf8");
      assert(commands.includes("git clone") && commands.includes(source), commands);
      deepStrictEqual(await loadedExtensions(env), ["version-two"]);
      return "Git rewrote the URL to a local origin and the binary loaded the installed extension";
    });

    await runScenario("[#22152] Version checks send the Pi user agent and request JSON", async (env) => {
      const requests: Array<{ path: string; userAgent: string | null; accept: string | null }> = [];
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        requests.push({ path: new URL(request.url).pathname, userAgent: request.headers.get("user-agent"), accept: request.headers.get("accept") });
        return Response.json({ version: "1.13.0" });
      } });
      try {
        env.env.PI_VERSION_CHECK_URL = new URL("/api/latest-version", server.url).href;
        const result = await runLiveCommand(bin, ["version-check"], env);
        assert(result.code === 0 && result.stdout.includes("1.13.0") && result.stderr === "", JSON.stringify(result));
        deepStrictEqual(requests.map(request => [request.path, request.accept]), [["/api/latest-version", "application/json"]]);
        assert(/^pi\/1\.12\.0 /.test(requests[0].userAgent ?? ""), JSON.stringify(requests));
      } finally {
        server.stop(true);
      }
      return "the real version client used Pi's HTTP request fields";
    });

    // Batch 9: Pi 1.12.0 session paths, startup diagnostics, settings, and package parity.
    await runScenario("[case-19737] Resume reporting uses a path for a session outside the default store", async (env) => {
      const { reports, path, output } = await batch8ResumeReports(env, []);
      assert(reports.length > 0, output);
      deepStrictEqual(reports[0], { argv: ["pi", "--session", path, "--no-mcp"], cwd: env.cwd });
      assert(!path.startsWith(join(env.agentDir, "sessions") + "/"), path);
      return "the emitted command addresses the persisted file outside the session store";
    });

    await runScenario("[case-19741] An ephemeral session without a file emits no resume command", async (env) => {
      env.env.OSC7577_TOKEN = "batch9-fixture-token";
      const result = await batch8Tui(env, ephemeralArgs, [["\x1b[?2004h", "", "\x04"]]);
      assert(result.code === 0 && !result.output.includes("\x1b]7577;"), result.output);
      assert(!existsSync(join(env.agentDir, "sessions")) ||
        !readdirSync(join(env.agentDir, "sessions"), { recursive: true }).some(entry => entry.toString().endsWith(".jsonl")),
        "ephemeral startup wrote a session file");
      return "PTY startup and shutdown published no resume metadata";
    });

    const batch9MissingSessionCwd = (env: IsolatedEnv) => {
      const missing = join(env.cwd, "deleted-workspace");
      const path = batch8Session(env, [{ message: { role: "user", content: "Earlier turn." } }]);
      const rows = parseJsonLines(readFileSync(path, "utf8"));
      rows[0].cwd = missing;
      const saved = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
      writeFileSync(path, saved);
      return { missing, path, saved };
    };

    await runScenario("[#20975] Reopening a persisted session detects its missing working directory", async (env) => {
      const { missing, path, saved } = batch9MissingSessionCwd(env);
      const result = await batch8Print(env, [...localArgs, "--session", path, "Resume this."]);
      assert(result.code !== 0 && result.stdout === "" && result.stderr.includes(missing) &&
        /directory.*(missing|exist)|missing.*directory/i.test(result.stderr), JSON.stringify(result));
      deepStrictEqual(readFileSync(path, "utf8"), saved);
      return "the stored working directory was diagnosed and the source session was preserved";
    });

    await runScenario("[case-20977] Print resume fails cleanly before prompting from a missing stored cwd", async (env) => {
      const { path, missing } = batch9MissingSessionCwd(env);
      const result = await batch8Print(env, [...localArgs, "--session", path, "Resume this."]);
      assert(result.code === 1 && result.stdout === "" && result.stderr.includes(missing), JSON.stringify(result));
      deepStrictEqual(mock.requests.length, 0);
      return "startup exited with a controlled error before a model request";
    });

    await runScenario("[case-21214] A home-relative session directory receives the persisted print session", async (env) => {
      batchSettings(env, { sessionDir: "~/sessions" });
      await printTurn(env, [...localArgs, "Save under the isolated home."]);
      const root = join(env.home, "sessions");
      const entries = readdirSync(root, { recursive: true }).filter(name => name.toString().endsWith(".jsonl"));
      assert(entries.length === 1, JSON.stringify(entries));
      const rows = parseJsonLines(readFileSync(join(root, entries[0].toString()), "utf8"));
      assert(rows[0]?.type === "session" && rows.some(row => row.type === "message" &&
        (row.message as { role?: string }).role === "user"), JSON.stringify(rows));
      return "a real session header and user entry were written under HOME";
    });

    await runScenario("[case-21215] An unset session directory uses the agent session store", async (env) => {
      batchSettings(env, { theme: "dark" });
      await printTurn(env, [...localArgs, "Save in the default store."]);
      const root = join(env.agentDir, "sessions");
      const entries = readdirSync(root, { recursive: true }).filter(name => name.toString().endsWith(".jsonl"));
      assert(entries.length === 1, JSON.stringify(entries));
      const rows = parseJsonLines(readFileSync(join(root, entries[0].toString()), "utf8"));
      assert(rows[0]?.type === "session" && rows[0].cwd === env.cwd && rows.some(row => row.type === "message"), JSON.stringify(rows));
      return "the default agent store received the working-directory session";
    });

    await runScenario("[#19916] Quiet startup still reports malformed skills", async (env) => {
      batchSettings(env, { quietStartup: true });
      const path = writeResource(env.agentDir, "skills/broken/SKILL.md", "---\nname: broken\n---\nMissing required description.");
      skillFile(env.agentDir, "healthy", "A valid skill");
      const output = await batch8Startup(env, ["--approve"]);
      assert(output.includes(path) && /description/i.test(output) && !output.includes("[Skills]"), output);
      return "the startup diagnostic appeared without the normal resource listing";
    });

    await runScenario("[#21189] Invalid HTTP idle timeout settings fail before a model request", async (env) => {
      batchSettings(env, { httpIdleTimeoutMs: -1 });
      const result = await batch8Print(env, [...ephemeralArgs, "Check the idle timeout."]);
      assert(result.code !== 0 && result.stdout === "" && result.stderr.includes("Invalid httpIdleTimeoutMs setting"), JSON.stringify(result));
      deepStrictEqual(mock.requests.length, 0);
      return "startup reported the invalid timeout without contacting the provider";
    });

    await runScenario("[#21202] An unsupported Mermaid rendering mode falls back to streaming", async (env) => {
      batchSettings(env, { markdown: { mermaid: "sometimes" } });
      const rendered = join(env.root, "partial-rendered");
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        const response = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (delta: Record<string, unknown>, finish: string | null = null) =>
              controller.enqueue(sseLine({
                id: "diagram", object: "chat.completion.chunk", model: "mock-model",
                choices: [{ index: 0, delta, finish_reason: finish }],
              }));
            send({ role: "assistant", content: "~~~mermaid\nflowchart LR\nA[Start] --> B[Done]\n" });
            const deadline = performance.now() + 4_000;
            while (!existsSync(rendered) && !request.signal.aborted && performance.now() < deadline) await Bun.sleep(20);
            if (request.signal.aborted) return;
            if (existsSync(rendered)) send({ content: "~~~\n\nDiagram tail" });
            send({}, "stop");
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(response, { headers: { "content-type": "text/event-stream" } });
      } });
      try {
        writeModels(env.agentDir, { local: { ...localProvider, baseUrl: new URL("/v1", server.url).href } });
        const result = await runTui(bin, ["--offline", "--no-mcp", ...ephemeralArgs], env, [
          ["\x1b[?2004h", "Render a diagram.\r"], ["▶", ""], ["Diagram tail", "\x04"],
        ], rendered);
        assert(result.code === 0 && existsSync(rendered), result.output);
      } finally {
        server.stop(true);
      }
      return "the open fence rendered a diagram before the provider sent its closing fence";
    });

    await runScenario("[#19429] Keybindings metadata coexists with a working user binding", async (env) => {
      batch8Provider(env, { models: [{ id: "mock-model" }, { id: "second-model" }] });
      writeResource(env.agentDir, "keybindings.json", JSON.stringify({
        $schema: "https://example.invalid/keybindings.schema.json",
        "app.model.select": "ctrl+y",
        "extension.invalid": "ctrl+not-a-key",
      }));
      const result = await batch8Tui(env, ephemeralArgs, [
        ["\x1b[?2004h", "\x19"], ["Model Selector", "second-model\r"],
        ["Switched model to local/second-model", "", "\x04"],
      ]);
      assert(result.code === 0 && !result.output.includes("Unknown action: $schema"), result.output);
      return "the binding selected a real model while the metadata was ignored";
    });

    const batch9RecordedLoadout = async (env: IsolatedEnv, options: string[]) => {
      const toolReferences = (names: string[]) => names.map(name => ({ name, description: name, parameters: { type: "object" } }));
      const history: Array<Record<string, unknown>> = [
        { message: { role: "system", content: "", toolsAdded: toolReferences(["read", "grep", "active_tool"]) } },
        { message: { role: "system", content: "", toolsAdded: toolReferences(["inactive_tool"]), toolsRemoved: toolReferences(["active_tool"]) } },
        { message: { role: "user", content: "Earlier turn." } },
      ];
      const session = batch8Session(env, history);
      const ext = writeResource(env.cwd, "tools.mjs", `
        export default api => {
          for (const [name, defaultActive] of [["active_tool", true], ["inactive_tool", false]]) {
            api.registerTool({
              name, defaultActive, label: name, description: name,
              parameters: { type: "object" }, async execute() { return { content: [] }; },
            });
          }
        };
      `);
      const result = await batch8Print(env, [...localArgs, "--session", session, "-e", ext, ...options, "Resume the session."]);
      deepStrictEqual(result, { code: 0, stdout: "mock default response\n", stderr: "" });
      deepStrictEqual(mock.requests.length, 1);
      return toolNames(mock.requests[0]).sort();
    };

    await runScenario("[case-19491] Explicit tool options replace a recorded session loadout", async (env) => {
      deepStrictEqual(await batch9RecordedLoadout(env, ["--tools", "read,write"]), ["read", "write"]);
      mock.reset();
      deepStrictEqual(await batch9RecordedLoadout(env, ["--no-builtin-tools"]), ["active_tool"]);
      return "both the allowlist and builtin restriction determined the resumed request's tools";
    });

    await runScenario("[#22150] The version command compares numeric components and prerelease identifiers", async (env) => {
      let version = "1.9.99";
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ version }) });
      try {
        env.env.PI_VERSION_CHECK_URL = server.url.href;
        for (const [release, available] of [["1.9.99", false], ["1.12.0", false], ["1.12.0-beta.1", false], ["1.12.1", true], ["1.13.0", true]] as const) {
          version = release;
          const result = await runLiveCommand(bin, ["version-check"], env);
          deepStrictEqual(result, {
            code: 0, stderr: "",
            stdout: available ? `Update available for Pi: ${release} (current 1.12.0)\n` : "Pi 1.12.0 is up to date.\n",
          });
        }
      } finally {
        server.stop(true);
      }
      return "the update decision followed release precedence across five registry responses";
    });

    // Git updates against real fixture checkouts.
    await runScenario("[case-19774] A Git update advances the installed checkout to the new remote commit", async (env) => {
      const { remote, checkout } = await batch8InstalledGit(env);
      const before = await batch8Git(env, checkout, "rev-parse", "HEAD");
      const after = await batch8Commit(env, remote, `
        import { appendFileSync } from "node:fs";
        export default pi => pi.on("session_start", () => appendFileSync("loaded.txt", "new-commit\\n"));
      `);
      const output = await batch8Update(env);
      assert(output.includes("Updated 1 package(s)") && after !== before, output);
      deepStrictEqual(await batch8Git(env, checkout, "rev-parse", "HEAD"), after);
      deepStrictEqual(await loadedExtensions(env), ["new-commit"]);
      return "update advanced the real checkout and startup loaded the new extension";
    });

    await runScenario("[#19775] Git package update retries a failed clean on the next invocation", async (env) => {
      const { source, remote, checkout } = await batch8InstalledGit(env);
      const { name, path } = batch8GitDependency(env);
      const { argv, trace } = batch8Npm(env, "http://127.0.0.1:1/");
      batchSettings(env, { packages: [source], npmCommand: argv });
      writeResource(remote, "package.json", JSON.stringify({
        name: "batch9-clean", version: "1.0.0", dependencies: { [name]: `file:${path}` },
      }));
      await batch8Git(env, remote, "add", "package.json");
      await batch8Git(env, remote, "commit", "-m", "Add package dependency");
      const expected = await batch8Git(env, remote, "rev-parse", "HEAD");
      const blocked = join(checkout, "untracked");
      writeResource(blocked, "file", "The real Git clean cannot descend into this directory.");
      const marker = join(dirname(checkout), "." + basename(checkout) + ".pi-update-incomplete");
      const gitTrace = join(env.root, "git-trace");
      env.env.GIT_TRACE = gitTrace;
      chmodSync(blocked, 0o000);
      try {
        const result = await batch8Update(env, source);
        assert(result.includes("Could not remove all untracked files") && existsSync(marker), result);
        deepStrictEqual(await batch8Git(env, checkout, "rev-parse", "HEAD"), expected);
        assert(readFileSync(trace, "utf8").includes("install\n--omit=dev") &&
          existsSync(join(checkout, "node_modules", name, "package.json")), "npm did not install the dependency");
      } finally {
        if (existsSync(blocked)) chmodSync(blocked, 0o755);
      }
      const initial = readFileSync(gitTrace, "utf8");
      assert(initial.includes("git clean -fdx"), initial);
      rmSync(gitTrace);
      await batch8Update(env, source);
      assert(readFileSync(gitTrace, "utf8").includes("git clean -fdx") &&
        !existsSync(marker) && !existsSync(blocked), "the retry did not finish the pending clean");
      return "the first update installed dependencies and the next update cleared the real clean failure";
    });

    // npm updates using the real client and isolated registries.
    const batch9NpmFixture = (env: IsolatedEnv, prefix: string, name: string, version: string) => {
      const path = join(prefix, "node_modules", name);
      writeResource(path, "package.json", JSON.stringify({ name, version }));
      extensionMarker(path, "extensions/index.ts", `${name}@${version}`);
      return path;
    };

    await runScenario("[#20503] Updating a project npm range installs the latest matching release", async (env) => {
      const name = "batch9-range";
      const registry = await batch8Registry(env, name, ["1.0.0", "1.2.0", "2.0.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        batchSettings(env, { npmCommand: argv });
        batchSettings(env, { packages: [`npm:${name}@^1.0.0`] }, join(env.cwd, ".pi"));
        writeResource(env.agentDir, "trust.json", JSON.stringify({ [env.cwd]: true }));
        const prefix = join(env.cwd, ".pi", "npm");
        const installed = batch9NpmFixture(env, prefix, name, "1.0.0");
        const output = await batch8Update(env, `npm:${name}`);
        assert(output.includes("Updated 1 package(s)"), output);
        const commands = readFileSync(trace, "utf8");
        assert(commands.includes(`view\n${name}@^1.0.0\nversion\n--json\n`) &&
          commands.includes(`install\n${name}@^1.0.0\n--prefix\n${prefix}\n`), commands);
        deepStrictEqual(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version, "1.2.0");
        assert(registry.requests.includes(`/${name}/-/${name}-1.2.0.tgz`) &&
          !registry.requests.includes(`/${name}/-/${name}-2.0.0.tgz`), JSON.stringify(registry.requests));
      } finally {
        registry.stop();
      }
      return "npm used the configured range for both metadata lookup and installation";
    });

    await runScenario("[#20506] Updating a legacy global npm package migrates it to the managed prefix", async (env) => {
      const name = "batch9-legacy";
      const registry = await batch8Registry(env, name, ["1.0.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        const legacy = join(env.root, "legacy-npm");
        env.env.npm_config_prefix = legacy;
        const old = batch9NpmFixture(env, join(legacy, "lib"), name, "1.0.0");
        batchSettings(env, { packages: [`npm:${name}`], npmCommand: argv });
        await batch8Update(env, `npm:${name}`);
        const prefix = join(env.agentDir, "npm");
        const commands = readFileSync(trace, "utf8");
        assert(commands.includes(`install\n${name}@latest\n--prefix\n${prefix}\n`) && !commands.includes("view\n"), commands);
        assert(existsSync(join(old, "package.json")) && existsSync(join(prefix, "node_modules", name, "package.json")), commands);
        deepStrictEqual(await loadedExtensions(env), [`${name}@1.0.0`]);
      } finally {
        registry.stop();
      }
      return "the real npm install migrated the extension even at the same release";
    });

    await runScenario("[case-20520] Offline startup loads an installed npm range without a metadata lookup", async (env) => {
      const name = "batch9-cached";
      const registry = await batch8Registry(env, name, ["1.0.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        batchSettings(env, { npmCommand: argv });
        batchSettings(env, { packages: [`npm:${name}@^1.0.0`] }, join(env.cwd, ".pi"));
        batch9NpmFixture(env, join(env.cwd, ".pi", "npm"), name, "1.0.0");
        deepStrictEqual(await loadedExtensions(env, ["--approve"]), [`${name}@1.0.0`]);
        assert(!existsSync(trace) && registry.requests.length === 0, JSON.stringify(registry.requests));
      } finally {
        registry.stop();
      }
      return "the approved project extension ran from its local npm package";
    });

    await runScenario("[#20524] An installed package newer than the registry release is kept", async (env) => {
      const name = "batch9-ahead-of-registry";
      const registry = await batch8Registry(env, name, ["1.9.0"]);
      try {
        const { argv, trace } = batch8Npm(env, registry.url);
        const source = `npm:${name}`;
        batchSettings(env, { npmCommand: argv, packages: [source] });
        const path = batch9NpmFixture(env, join(env.agentDir, "npm"), name, "2.0.0");
        deepStrictEqual(await batch8Update(env, source), `${source} is already up to date\n`);
        const commands = readFileSync(trace, "utf8");
        assert(commands.includes(`view\n${name}\nversion\n--json`) && !commands.includes("install\n"), commands);
        deepStrictEqual(JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version, "2.0.0");
        assert(registry.requests.includes(`/${name}`) && registry.requests.every(path => !path.endsWith(".tgz")), JSON.stringify(registry.requests));
      } finally {
        registry.stop();
      }
      return "the real registry lookup left the newer installed release untouched";
    });

    // Model configuration through the live catalog, RPC state, and auth commands.
    const batch9ModelState = async (env: IsolatedEnv, provider: string, model: string) =>
      (await rpcState(env, ["--no-session", "--provider", provider, "--model", model])).model as Record<string, unknown>;

    await runScenario("[case-20096] Custom models augment the built-in provider's catalog", async (env) => {
      batch8OpenRouter(env, { models: [{ id: "custom-router-model" }] });
      const available = await batch8List(env, "openrouter");
      assert(available.code === 0 && available.stderr === "" && /openrouter\s+custom-router-model\s/.test(available.stdout)
        && /openrouter\s+openai\/gpt-4o\s/.test(available.stdout), JSON.stringify(available));
      return "the CLI listed the new model and a preexisting built-in model together";
    });

    await runScenario("[case-20112] A named model override leaves its sibling's name unchanged", async (env) => {
      const target = "openai/gpt-4o";
      const sibling = "openai/gpt-5.6-terra";
      batch8OpenRouter(env);
      const before = await batch9ModelState(env, "openrouter", sibling);
      batch8OpenRouter(env, { modelOverrides: { [target]: { name: "Custom model label" } } });
      deepStrictEqual((await batch9ModelState(env, "openrouter", target)).name, "Custom model label");
      deepStrictEqual((await batch9ModelState(env, "openrouter", sibling)).name, before.name);
      return "the RPC model selection retained the sibling's original display name";
    });

    await runScenario("[case-20164] An unset explicit key leaves the configured model unavailable", async (env) => {
      batch8Provider(env, { apiKey: "$FIXTURE_MISSING_KEY" });
      const status = await runLiveCommand(bin, ["auth", "check", "--provider", "local", "--json", "--no-refresh"], env);
      assert(status.code === 1 && status.stderr === "", JSON.stringify(status));
      deepStrictEqual(JSON.parse(status.stdout), { status: "not_ready", provider: "local", reason: "credentials_not_configured" });
      const unavailable = await batch8List(env, "mock-model");
      assert(!/local\s+mock-model\s/.test(unavailable.stdout), JSON.stringify(unavailable));
      env.env.FIXTURE_MISSING_KEY = "fixture-key";
      const available = await batch8List(env, "mock-model");
      assert(available.code === 0 && /local\s+mock-model\s/.test(available.stdout), JSON.stringify(available));
      return "the provider was unconfigured and its model was absent from the available catalog";
    });

    await runScenario("[case-20160] A provider key command failure is retried on the next lookup", async (env) => {
      const marker = join(env.root, "key-command-attempts");
      batch8Provider(env, { apiKey: `!printf attempt >> "${marker}"; exit 1` });
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await batch8Key(env);
        assert(result.code !== 0 && result.stdout === "", JSON.stringify(result));
      }
      deepStrictEqual(readFileSync(marker, "utf8"), "attemptattempt");
      return "both lookups invoked the failing command and neither printed a credential";
    });

  } finally {
    mock.stop();
    for (const sp of spillFilesToClean) {
      try {
        rmSync(sp, { force: true });
      } catch {
        // ignore
      }
    }
  }

  console.log("\n=== mito Live-Binary E2E Summary ===");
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
