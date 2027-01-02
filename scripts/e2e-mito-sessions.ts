#!/usr/bin/env bun
/**
 * Black-box live E2E suite for `mito` sessions, tree traversal/branching, compaction,
 * prompt queueing, and settings persistence through the REAL compiled `mito` binary.
 *
 * Usage:
 *   bun scripts/e2e-mito-sessions.ts --bin /path/to/mito [--verbose] [--filter <substr>]
 *
 * Safety:
 *   - Requires an explicit --bin or MITO_BIN path (exits 2 if omitted/missing).
 *   - Uses isolated temp HOME, PI_CODING_AGENT_DIR, workspace, and session dirs.
 *   - Drives --print, --mode json, --mode rpc, --session, --continue, --no-session,
 *     against a single loopback OpenAI-compatible SSE server on 127.0.0.1:0.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { symlinkSync } from "node:fs";
import { utimesSync } from "node:fs";
import { runInNewContext } from "node:vm";

interface ToolCallTurn {
  id: string;
  name: string;
  arguments?: Record<string, unknown> | string;
}

interface TurnUsage {
  input?: number;
  output?: number;
  total?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface HoldGate {
  wait: Promise<void>;
  onEnter: () => void;
}

interface MockTurn {
  reasoning?: string;
  text?: string | string[];
  toolCalls?: ToolCallTurn[];
  finishReason?: string;
  usage?: TurnUsage;
  httpStatus?: number;
  httpBody?: string;
  contentType?: string;
  hold?: HoldGate;
}

interface CapturedRequest {
  path: string;
  method: string;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown>;
}

interface ScenarioResult {
  name: string;
  passed: boolean;
  ms: number;
  detail: string;
}

function parseArgs(argv: string[]): { bin: string; verbose: boolean; filter: string } {
  let bin = process.env.MITO_BIN ?? "";
  let verbose = false;
  let filter = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin") {
      if (i + 1 >= argv.length) {
        console.error("Error: --bin requires a path.\nUsage: bun scripts/e2e-mito-sessions.ts --bin <path-to-mito> [--verbose] [--filter <substr>]");
        process.exit(2);
      }
      bin = argv[++i];
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length);
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--filter" || arg === "-f") {
      if (i + 1 >= argv.length) {
        console.error("Error: --filter requires a substring.\nUsage: bun scripts/e2e-mito-sessions.ts --bin <path-to-mito> [--verbose] [--filter <substr>]");
        process.exit(2);
      }
      filter = argv[++i];
    } else if (arg.startsWith("--filter=")) {
      filter = arg.slice("--filter=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/e2e-mito-sessions.ts --bin <path-to-mito> [--verbose] [--filter <substr>]");
      process.exit(0);
    } else {
      console.error(`Error: unknown argument: ${arg}\nUsage: bun scripts/e2e-mito-sessions.ts --bin <path-to-mito> [--verbose] [--filter <substr>]`);
      process.exit(2);
    }
  }
  if (!bin) {
    console.error("Error: --bin <path-to-compiled-mito> or MITO_BIN is required.\nUsage: bun scripts/e2e-mito-sessions.ts --bin <path-to-mito> [--verbose] [--filter <substr>]");
    process.exit(2);
  }
  if (!existsSync(bin)) {
    console.error(`Error: compiled mito binary not found: "${bin}". Pass --bin <path-to-compiled-mito>.`);
    process.exit(2);
  }
  return { bin: resolve(bin), verbose, filter };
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
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const captured: CapturedRequest = {
        path: url.pathname,
        method: req.method,
        headers,
        rawBody,
        body,
      };
      requests.push(captured);

      if (queue.length === 0) {
        return new Response(
          JSON.stringify({
            error: {
              message: `Unexpected mock request #${requests.length}: ${url.pathname} (no scripted turn remaining)`,
            },
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
      const turn = queue.shift()!;

      if (turn.httpStatus !== undefined) {
        const status = turn.httpStatus;
        const errBody = turn.httpBody ?? '{"error":{"message":"s9 mock provider error"}}';
        return new Response(errBody, {
          status,
          headers: {
            "Content-Type": turn.contentType ?? "application/json",
            ...(status === 429 ? { "Retry-After": "0" } : {}),
          },
        });
      }

      if (!url.pathname.endsWith("/chat/completions")) {
        return new Response(`Unsupported path: ${url.pathname}`, { status: 404 });
      }
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const send = (frame: string): boolean => {
            if (closed || req.signal.aborted) return false;
            try {
              controller.enqueue(encoder.encode(frame));
              return true;
            } catch {
              closed = true;
              return false;
            }
          };
          const sendDelta = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
            send(
              sseFrame({
                id: "chatcmpl-s9",
                object: "chat.completion.chunk",
                created: 1,
                model,
                ...extra,
                choices: [{ index: 0, delta, finish_reason: finish }],
              }),
            );

          if (!sendDelta({ role: "assistant" })) return;
          if (turn.reasoning && !sendDelta({ reasoning_content: turn.reasoning })) return;
          const chunks = chunkList(turn.text, 2);
          if (turn.hold) {
            if (chunks.length === 0) chunks.push("held-chunk");
            if (!sendDelta({ content: chunks[0] })) return;
            turn.hold.onEnter();
            await turn.hold.wait;
            for (let i = 1; i < chunks.length; i++) {
              if (req.signal.aborted) {
                closed = true;
                break;
              }
              if (!sendDelta({ content: chunks[i] })) return;
            }
          } else {
            for (const chunk of chunks) {
              if (!sendDelta({ content: chunk })) return;
            }
          }
          if (closed || req.signal.aborted) return;

          if (turn.toolCalls && turn.toolCalls.length > 0) {
            for (let idx = 0; idx < turn.toolCalls.length; idx++) {
              const tc = turn.toolCalls[idx];
              const rawArgs = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {});
              if (!sendDelta({
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: rawArgs },
                  },
                ],
              })) return;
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
          if (!sendDelta({}, finish, { usage })) return;
          send("data: [DONE]\n\n");
          if (!closed && !req.signal.aborted) {
            controller.close();
            closed = true;
          }
        },
        cancel() {
          // client aborted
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
    origin: `http://127.0.0.1:${server.port}`,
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

function defaultSettingsObj(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    cacheWarming: "off",
    autoCompact: true,
    ...overrides,
  };
}

function defaultModelsConfig(origin: string) {
  return {
    providers: {
      "s9-oai": {
        name: "S9 OpenAI Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-s9-key",
        models: [
          {
            id: "mock-model",
            name: "S9 Mock Model",
            reasoning: false,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
          },
          {
            id: "reasoning-model",
            name: "S9 Reasoning Model",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 8192,
            thinkingLevelMap: { xhigh: "xhigh" },
          },
          {
            id: "alt-model",
            name: "S9 Alt Model",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            thinkingLevelMap: { xhigh: "xhigh" },
          },
          {
            id: "cache-model",
            name: "S9 Cache Warm Model",
            reasoning: false,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
            promptCache: { short: 11, long: 3600 },
          },
          {
            id: "low-cache-model",
            name: "S9 Low Value Cache Model",
            reasoning: false,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            cost: { input: 0.001, output: 0.001, cacheRead: 0.001, cacheWrite: 0.001 },
            promptCache: { short: 11, long: 3600 },
          },
        ],
      },
      "s9-alt": {
        name: "S9 Alt Provider Loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        apiKey: "sk-s9-alt-key",
        models: [
          {
            id: "alt-model",
            name: "S9 Alt Provider Model",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            thinkingLevelMap: { xhigh: "xhigh" },
          },
        ],
      },
    },
  };
}

function createIsolatedEnv(
  origin: string,
  opts: { modelsRaw?: string; settingsRaw?: string; settingsObj?: Record<string, unknown> } = {},
): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), "mito-sessions-e2e-"));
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
  const settingsRaw = opts.settingsRaw ?? `${JSON.stringify(defaultSettingsObj(opts.settingsObj), null, 2)}\n`;
  writeFileSync(settingsJsonPath, settingsRaw, "utf8");

  writeFileSync(join(cwd, "a.txt"), "ALPHA_FILE_CONTENT\n", "utf8");
  writeFileSync(join(cwd, "b.txt"), "BETA_FILE_CONTENT\n", "utf8");

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    TERM: "xterm-256color",
    NO_COLOR: "1",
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

function writeProjectSettings(env: IsolatedEnv, obj: Record<string, unknown>): string {
  const piDir = join(env.cwd, ".pi");
  mkdirSync(piDir, { recursive: true });
  const p = join(piDir, "settings.json");
  writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  return p;
}

function writeProjectSettingsRaw(env: IsolatedEnv, raw: string): string {
  const piDir = join(env.cwd, ".pi");
  mkdirSync(piDir, { recursive: true });
  const p = join(piDir, "settings.json");
  writeFileSync(p, raw, "utf8");
  return p;
}

async function runMito(
  bin: string,
  args: string[],
  env: IsolatedEnv,
  timeoutMs = 25_000,
  stdinData?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    cwd: env.cwd,
    env: env.env,
    stdin: stdinData === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (stdinData !== undefined) {
    try {
      proc.stdin.write(stdinData);
      proc.stdin.end();
    } catch {
      // ignore
    }
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`mito timed out after ${timeoutMs}ms: ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`);
    }
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    await proc.exited;
  }
}

const COMMON_FLAGS = [
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
];

function cliArgs(provider: string, model: string, extra: string[] = []): string[] {
  return [...COMMON_FLAGS, "--provider", provider, "--model", model, ...extra];
}

function noTools(): string[] {
  return ["--tools", "none"];
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const obj = JSON.parse(line);
    if (obj && typeof obj === "object") out.push(obj as Record<string, unknown>);
  }
  return out;
}

function walkFiles(dir: string, ext?: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const visit = (current: string) => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(current, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) visit(full);
      else if (st.isFile() && (!ext || full.endsWith(ext))) out.push(full);
    }
  };
  visit(dir);
  return out.sort();
}

function jsonlFiles(env: IsolatedEnv): string[] {
  return walkFiles(env.root, ".jsonl");
}

function readSession(path: string): { header: Record<string, unknown>; entries: Array<Record<string, unknown>>; raw: string } {
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  assert(lines.length > 0, `session file is empty: ${path}`);
  const header = JSON.parse(lines[0]) as Record<string, unknown>;
  const entries = lines.slice(1).map((l) => JSON.parse(l) as Record<string, unknown>);
  return { header, entries, raw };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "text")
    .map((b) => String((b as Record<string, unknown>).text ?? ""))
    .join("");
}

function entryRole(e: Record<string, unknown>): string {
  if (e.type === "message") {
    const m = e.message as Record<string, unknown> | undefined;
    return String(m?.role ?? "");
  }
  return String(e.type ?? "");
}

function entryMessageText(e: Record<string, unknown>): string {
  if (e.type !== "message") return "";
  const m = e.message as Record<string, unknown> | undefined;
  if (!m) return "";
  const role = String(m.role ?? "");
  if (role === "toolResult") {
    return `${String(m.toolName ?? "")}:${contentText(m.content)}`;
  }
  return contentText(m.content);
}

function entriesOfRole(entries: Array<Record<string, unknown>>, role: string): Array<Record<string, unknown>> {
  return entries.filter((e) => entryRole(e) === role);
}

function usageEntriesOfKind(path: string, kind: string): Array<Record<string, unknown>> {
  return readSession(path).entries.filter((e) => e.type === "usage" && e.kind === kind);
}

function cacheWarmRequestCount(requests: CapturedRequest[]): number {
  return requests.filter((r) => r.body.max_tokens === 1 || r.body.max_completion_tokens === 1).length;
}

function requestMessagesJson(req: CapturedRequest): string {
  return JSON.stringify(req.body.messages ?? []);
}

function requestUserTexts(req: CapturedRequest): string[] {
  const msgs = (req.body.messages as Array<Record<string, unknown>> | undefined) ?? [];
  return msgs
    .filter((m) => m.role === "user")
    .map((m) => contentText(m.content));
}

function makeGate(): { hold: HoldGate; entered: Promise<void>; release: () => void } {
  let markEntered = () => {};
  const entered = new Promise<void>((resolveEntered) => {
    markEntered = resolveEntered;
  });
  let releaseGate = () => {};
  const wait = new Promise<void>((resolveWait) => {
    releaseGate = resolveWait;
  });
  return {
    hold: {
      wait,
      onEnter: () => markEntered(),
    },
    entered,
    release: () => releaseGate(),
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function navigateTreeWithSummary(
  bin: string,
  env: IsolatedEnv,
  path: string,
  target: string,
  entryId: string,
  prompt: string,
  reply: string,
  checkSummary: () => void,
  waitForSummaryDialog = false,
) {
  const ttyEnv: Record<string, string> = { ...env.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
  delete ttyEnv.NO_COLOR;
  let output = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(
    [bin, ...cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "tui", "--offline", "--approve", "--session", path])],
    {
      cwd: env.cwd,
      env: ttyEnv,
      terminal: {
        cols: 110,
        rows: 32,
        data(_, data) { output += decoder.decode(data, { stream: true }); },
      },
    },
  );
  const write = (input: string) => proc.terminal.write(input);
  const waitFor = async (token: string) => {
    if (waitForSummaryDialog && token.startsWith("Switch to entry ")) {
      await waitUntil(() => output.includes("Switch without summary"), 8_000, token);
      return;
    }
    try {
      await waitUntil(() => output.includes(token) || proc.exitCode !== null, 8_000, token);
      assert(output.includes(token), `TUI exited with ${proc.exitCode}`);
    } catch (error) {
      throw new Error(`${error}: ${JSON.stringify(output.slice(-2500))}`);
    }
  };
  try {
    await waitFor("s9-oai/mock-model");
    write("/tree\r");
    await waitFor("Session Tree");
    write(`${target}\r`);
    await waitFor(`Switch to entry ${entryId}`);
    write("\x1b[B\r");
    await waitFor(`Switched branch leaf to ${entryId}`);
    checkSummary();
    write(`\x01\x0b${prompt}\r`);
    await waitUntil(() => {
      const lastAssistant = entriesOfRole(readSession(path).entries, "assistant").at(-1);
      return lastAssistant !== undefined && JSON.stringify(lastAssistant.message).includes(reply);
    }, 8_000, `persisted TUI reply ${reply}`);
    write("\x04");
    const code = await Promise.race([proc.exited, Bun.sleep(4000).then(() => null)]);
    assert(code === 0, `TUI did not exit cleanly (${code}): ${JSON.stringify(output.slice(-1000))}`);
  } finally {
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
    proc.terminal.close();
  }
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
  private fatalError: Error | null = null;
  private stderrBuf = "";
  private readerPromise: Promise<void>;
  readonly transcript: Array<Record<string, unknown>> = [];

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
            const parseErr = new Error(`Invalid RPC JSONL line: ${rawLine} (${String(err)})`);
            this.fatalError = parseErr;
            this.failAll(parseErr);
            try {
              this.proc.kill("SIGKILL");
            } catch {
              // ignore
            }
            continue;
          }
          this.transcript.push(obj);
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
      const closeErr = this.fatalError ?? new Error(`RPC stdout closed unexpectedly. stderr=${this.stderrBuf}`);
      this.failAll(closeErr);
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
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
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
    if (this.fatalError) {
      throw this.fatalError;
    }
    return code;
  }

  async closeWithEscalation(): Promise<number> {
    const terminate = setTimeout(() => this.proc.kill("SIGTERM"), 5_000);
    const kill = setTimeout(() => this.proc.kill("SIGKILL"), 7_000);
    try {
      this.proc.stdin.end();
      return await this.proc.exited;
    } finally {
      await this.proc.exited;
      clearTimeout(terminate);
      clearTimeout(kill);
      await this.readerPromise;
      if (this.fatalError) throw this.fatalError;
    }
  }

  get stderr() {
    return this.stderrBuf;
  }
}

function isResponse(ev: Record<string, unknown>, command: string): boolean {
  return ev.type === "response" && ev.command === command;
}

async function main() {
  const { bin, verbose, filter } = parseArgs(process.argv.slice(2));
  const mock = createMockAiServer();
  const results: ScenarioResult[] = [];
  let matched = 0;

  const runScenario = async (
    name: string,
    fn: (env: IsolatedEnv) => Promise<string>,
    envOpts: { modelsRaw?: string; settingsRaw?: string; settingsObj?: Record<string, unknown> } = {},
  ) => {
    if (filter && !name.includes(filter)) return;
    matched++;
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

  try {
    // ======================================================================
    // Session JSONL v3 creation, deferred flush, and resume
    // ======================================================================

    await runScenario("01. --no-session creates zero session files on disk", async (env) => {
      mock.setTurns([{ text: "EPHEMERAL_OK", usage: { input: 9, output: 4, total: 13 } }]);
      const res = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--no-session", "--mode", "json", "ephemeral prompt"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("EPHEMERAL_OK"), `missing reply: ${res.stdout.slice(0, 300)}`);
      const events = parseJsonLines(res.stdout);
      const sessEv = events.find((e) => e.type === "session");
      assert(sessEv !== undefined && sessEv.version === 3, `missing session v3 event: ${JSON.stringify(events[0])}`);
      const files = jsonlFiles(env);
      assert(files.length === 0, `expected zero .jsonl files, found ${files.join(", ")}`);
      return "ephemeral mode emitted session header, persisted 0 files";
    });

    await runScenario("02. persistent --print writes JSONL v3 header, cwd, parentId chain, roles and usage", async (env) => {
      mock.setTurns([
        { text: "PERSIST_REPLY", usage: { input: 21, output: 7, cacheRead: 3, cacheWrite: 1, total: 32 } },
      ]);
      const res = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "PERSIST_USER"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(res.stdout.includes("PERSIST_REPLY"), `stdout missing reply: ${JSON.stringify(res.stdout)}`);
      const files = walkFiles(join(env.agentDir, "sessions"), ".jsonl");
      assert(files.length === 1, `expected 1 default session file, found ${files.length}: ${files.join(", ")}`);
      const { header, entries, raw } = readSession(files[0]);
      assert(header.type === "session", `header.type=${String(header.type)}`);
      assert(header.version === 3, `header.version=${String(header.version)}`);
      assert(typeof header.id === "string" && String(header.id).length > 0, `header.id missing: ${JSON.stringify(header)}`);
      assert(typeof header.timestamp === "string" && String(header.timestamp).length > 0, "header.timestamp missing");
      assert(header.cwd === env.cwd, `header.cwd=${String(header.cwd)} expected=${env.cwd}`);
      assert(raw.endsWith("\n"), "session file does not end with newline");

      const modelChanges = entries.filter((e) => e.type === "model_change");
      assert(modelChanges.length === 1, `expected 1 model_change, got ${modelChanges.length}`);
      assert(modelChanges[0].provider === "s9-oai" && modelChanges[0].modelId === "mock-model", `model_change mismatch: ${JSON.stringify(modelChanges[0])}`);
      const thinking = entries.filter((e) => e.type === "thinking_level_change");
      assert(thinking.length === 1, `expected 1 thinking_level_change, got ${thinking.length}`);
      const userEntries = entriesOfRole(entries, "user");
      const asstEntries = entriesOfRole(entries, "assistant");
      assert(userEntries.length === 1 && entryMessageText(userEntries[0]) === "PERSIST_USER", `user entry mismatch: ${JSON.stringify(userEntries)}`);
      assert(asstEntries.length === 1 && entryMessageText(asstEntries[0]) === "PERSIST_REPLY", `assistant entry mismatch: ${JSON.stringify(asstEntries)}`);

      const asstMsg = asstEntries[0].message as Record<string, unknown>;
      const usage = asstMsg.usage as Record<string, unknown>;
      assert(asstMsg.role === "assistant" && asstMsg.stopReason === "stop", `assistant metadata mismatch: ${JSON.stringify(asstMsg)}`);
      assert(asstMsg.api === "openai-completions" && asstMsg.provider === "s9-oai" && asstMsg.model === "mock-model", `assistant model metadata mismatch: ${JSON.stringify(asstMsg)}`);
      assert(usage.input === 21 && usage.output === 7 && usage.cacheRead === 3 && usage.cacheWrite === 1 && usage.totalTokens === 32, `usage mismatch: ${JSON.stringify(usage)}`);
      assert(typeof asstMsg.timestamp === "number" && (asstMsg.timestamp as number) > 1_000_000_000_000, `assistant timestamp not epoch ms: ${String(asstMsg.timestamp)}`);

      for (let i = 1; i < entries.length; i++) {
        assert(entries[i].parentId === entries[i - 1].id, `parentId chain broken at index ${i}: ${JSON.stringify(entries[i])}`);
      }
      assert(entries[0].parentId === null, `first entry parentId must be null: ${JSON.stringify(entries[0])}`);
      return `1 file, v3 header, ${entries.length} entries, parentId chain intact, assistant usage=${JSON.stringify(usage)}`;
    });

    await runScenario("03. --mode json stdout session header matches persisted header and emits structured events", async (env) => {
      const sessPath = join(env.root, "json-mode-session.jsonl");
      mock.setTurns([{ text: "JSON_MODE_REPLY", usage: { input: 5, output: 2, total: 7 } }]);
      const res = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "json", "--session", sessPath, "JSON_MODE_PROMPT"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      const headerEv = events.find((e) => e.type === "session");
      assert(headerEv !== undefined && headerEv.version === 3, `missing stdout session header: ${JSON.stringify(events[0])}`);
      assert(events.some((e) => e.type === "message_end" && (e.message as Record<string, unknown>)?.role === "assistant"), "missing assistant message_end");
      assert(events.some((e) => e.type === "agent_end"), "missing agent_end");
      assert(events[events.length - 1]?.type === "agent_settled", `last event=${String(events[events.length - 1]?.type)}`);
      const { header, entries } = readSession(sessPath);
      assert(header.id === headerEv.id, `stdout id ${String(headerEv.id)} != file id ${String(header.id)}`);
      assert(entries.some((e) => entryMessageText(e) === "JSON_MODE_PROMPT"), "file missing user prompt");
      assert(entries.some((e) => entryMessageText(e) === "JSON_MODE_REPLY"), "file missing assistant reply");
      return `stdout ${events.length} events, header id=${String(header.id)}, persisted entries=${entries.length}`;
    });

    await runScenario("04. --session <path> creates explicit file and multi-process resume replays history on wire", async (env) => {
      const sessPath = join(env.root, "explicit", "resume.jsonl");
      mock.setTurns([{ text: "Remembered token is COBALT-77." }]);
      const t1 = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "My token is COBALT-77."]), env);
      assert(t1.code === 0, `turn1 exit ${t1.code}: ${t1.stderr}`);
      assert(existsSync(sessPath), `explicit session file missing: ${sessPath}`);
      const first = readSession(sessPath);
      assert(first.entries.some((e) => entryMessageText(e) === "My token is COBALT-77."), "turn1 user entry missing");

      mock.reset();
      mock.setTurns([{ text: "Your token was COBALT-77." }]);
      const t2 = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "What was my token?"]), env);
      assert(t2.code === 0, `turn2 exit ${t2.code}: ${t2.stderr}`);
      assert(mock.requests.length === 1, `expected 1 turn2 LLM request, got ${mock.requests.length}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("My token is COBALT-77."), `turn2 wire missing turn1 user: ${wire.slice(0, 500)}`);
      assert(wire.includes("Remembered token is COBALT-77."), `turn2 wire missing turn1 assistant: ${wire.slice(0, 500)}`);
      assert(wire.includes("What was my token?"), `turn2 wire missing new prompt: ${wire.slice(0, 500)}`);
      const second = readSession(sessPath);
      assert(second.header.id === first.header.id, "resume changed session id");
      const rawHeaders = second.raw.split("\n").filter((l) => l.includes('"type":"session"'));
      assert(rawHeaders.length === 1, `expected single header line, got ${rawHeaders.length}`);
      assert(entriesOfRole(second.entries, "user").length === 2 && entriesOfRole(second.entries, "assistant").length === 2, "resumed session did not append turn2 entries");
      return `explicit path resumed; turn2 request had ${(mock.requests[0].body.messages as unknown[]).length} messages; file entries=${second.entries.length}`;
    });

    await runScenario("05. --continue resumes most recent session from --session-dir", async (env) => {
      mock.setTurns([{ text: "Saved marker is AMBER-99." }]);
      const c1 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "Marker is AMBER-99."]),
        env,
      );
      assert(c1.code === 0, `turn1 exit ${c1.code}: ${c1.stderr}`);
      await Bun.sleep(15);
      mock.reset();
      mock.setTurns([{ text: "AMBER-99 confirmed." }]);
      const c2 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "--continue", "Repeat marker"]),
        env,
      );
      assert(c2.code === 0, `continue exit ${c2.code}: ${c2.stderr}`);
      assert(mock.requests.length === 1, `expected 1 continue request, got ${mock.requests.length}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("Marker is AMBER-99.") && wire.includes("Saved marker is AMBER-99."), `--continue did not replay history: ${wire.slice(0, 500)}`);
      const files = walkFiles(env.sessionsDir, ".jsonl");
      assert(files.length === 1, `--continue should reuse existing file, found ${files.length}`);
      return `--continue resumed ${files[0].split("/").pop()} with history replayed`;
    });

    await runScenario("06. --continue picks newest valid session and ignores invalid/non-jsonl files", async (env) => {
      mock.setTurns([{ text: "OLD_REPLY" }]);
      const oldRun = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "OLD_MARKER"]),
        env,
      );
      assert(oldRun.code === 0, `old session exit ${oldRun.code}: ${oldRun.stderr}`);
      await Bun.sleep(25);
      mock.reset();
      mock.setTurns([{ text: "NEW_REPLY" }]);
      const newRun = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "NEW_MARKER"]),
        env,
      );
      assert(newRun.code === 0, `new session exit ${newRun.code}: ${newRun.stderr}`);
      writeFileSync(join(env.sessionsDir, "invalid.jsonl"), '{"type":"message","id":"e1"}\n', "utf8");
      writeFileSync(join(env.sessionsDir, "notes.txt"), "not a session\n", "utf8");
      mock.reset();
      mock.setTurns([{ text: "CONTINUE_NEWEST_OK" }]);
      const cont = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "--continue", "Continue newest"]),
        env,
      );
      assert(cont.code === 0, `continue exit ${cont.code}: ${cont.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("NEW_MARKER") && wire.includes("NEW_REPLY"), `did not pick newest session: ${wire.slice(0, 500)}`);
      assert(!wire.includes("OLD_MARKER") && !wire.includes("OLD_REPLY"), `picked stale session: ${wire.slice(0, 500)}`);
      return "newest valid session selected; invalid.jsonl and notes.txt ignored";
    });

    await runScenario("07. corrupt trailing truncated JSONL line is skipped/repaired on resume", async (env) => {
      const sessPath = join(env.root, "corrupt-tail.jsonl");
      mock.setTurns([{ text: "BEFORE_CORRUPTION_REPLY" }]);
      const t1 = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "BEFORE_CORRUPTION"]), env);
      assert(t1.code === 0, `turn1 exit ${t1.code}: ${t1.stderr}`);
      const original = readSession(sessPath);
      // Simulate a crash mid-append: truncated final JSON record with no trailing newline.
      writeFileSync(sessPath, `${original.raw}{"type":"message","id":"e99","parentId":"${String(original.entries[original.entries.length - 1].id)}","timestamp":"bad","message":{"role":"user"`, "utf8");

      mock.reset();
      mock.setTurns([{ text: "RESUMED_AFTER_TRUNCATION" }]);
      const t2 = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "AFTER_TRUNCATION"]), env);
      assert(t2.code === 0, `resume after corrupt tail exit ${t2.code}: ${t2.stderr}`);
      assert(mock.requests.length === 1, `expected 1 resumed request, got ${mock.requests.length}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("BEFORE_CORRUPTION") && wire.includes("BEFORE_CORRUPTION_REPLY"), `history lost after corrupt tail: ${wire.slice(0, 500)}`);
      const repaired = readSession(sessPath);
      assert(!repaired.raw.includes("e99"), `corrupt fragment still present after repair: ${repaired.raw.slice(-200)}`);
      assert(repaired.raw.endsWith("\n"), "repaired session missing trailing newline");
      assert(repaired.entries.some((e) => entryMessageText(e) === "AFTER_TRUNCATION"), "new turn missing from repaired file");
      const lastId = repaired.entries[repaired.entries.length - 1].id;
      assert(typeof lastId === "string" && !String(lastId).includes("e99"), "new entry id suspicious");
      return "truncated trailing JSONL skipped, file repaired, history replayed, new turn appended";
    });

    await runScenario("08. corrupt trailing JSONL garbage line with newline is skipped on --continue", async (env) => {
      mock.setTurns([{ text: "GARBAGE_BASE_REPLY" }]);
      const t1 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "GARBAGE_BASE_PROMPT"]),
        env,
      );
      assert(t1.code === 0, `base session exit ${t1.code}: ${t1.stderr}`);
      const files = walkFiles(env.sessionsDir, ".jsonl");
      assert(files.length === 1, `expected 1 file, got ${files.length}`);
      writeFileSync(files[0], `${readFileSync(files[0], "utf8")}not-valid-json-at-all\n`, "utf8");

      mock.reset();
      mock.setTurns([{ text: "CONTINUED_AFTER_GARBAGE" }]);
      const t2 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "--continue", "AFTER_GARBAGE"]),
        env,
      );
      assert(t2.code === 0, `continue after garbage exit ${t2.code}: ${t2.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("GARBAGE_BASE_PROMPT") && wire.includes("GARBAGE_BASE_REPLY"), `history lost after trailing garbage: ${wire.slice(0, 500)}`);
      const repaired = readSession(files[0]);
      assert(!repaired.raw.includes("not-valid-json-at-all"), "trailing garbage not repaired");
      assert(repaired.entries.some((e) => entryMessageText(e) === "AFTER_GARBAGE"), "continued turn missing");
      return "trailing garbage line removed; --continue replayed valid history and appended new turn";
    });

    await runScenario("09. invalid non-session header is rejected cleanly without modifying file", async (env) => {
      const badPath = join(env.root, "not-a-session.jsonl");
      const original = '{"type":"message","id":"abc","parentId":null,"timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"hi","timestamp":1}}\n';
      writeFileSync(badPath, original, "utf8");
      mock.setTurns([{ text: "SHOULD_NOT_RUN" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", badPath, "hello"]), env);
      assert(res.code !== 0, `expected non-zero exit, got ${res.code}`);
      assert(mock.requests.length === 0, `LLM should not be called, got ${mock.requests.length}`);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert(combined.includes("not a valid") || combined.includes("Invalid session") || combined.includes("Failed to open session"), `unexpected error output: ${combined.slice(0, 400)}`);
      assert(readFileSync(badPath, "utf8") === original, "invalid session file was modified");
      return `exit=${res.code}, file preserved byte-for-byte`;
    });

    await runScenario("10. --mode json with no prompt emits session header and writes no file (deferred flush)", async (env) => {
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "json"]), env);
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      const events = parseJsonLines(res.stdout);
      assert(events.length === 1 && events[0].type === "session" && events[0].version === 3, `unexpected events: ${JSON.stringify(events)}`);
      assert(jsonlFiles(env).length === 0, `deferred session should not touch disk: ${jsonlFiles(env).join(", ")}`);
      return "empty session emitted header only, zero files written";
    });

    // ======================================================================
    // RPC state, session naming, tree/entries, fork/clone/switch
    // ======================================================================

    await runScenario("11. RPC get_state reports model/thinking/session metadata and deferred session file", async (env) => {
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "reasoning-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "s1", type: "get_state" });
        const s1 = await rpc.waitForResponse("s1");
        assert(s1.success === true, `get_state failed: ${JSON.stringify(s1)}`);
        const data = s1.data as Record<string, unknown>;
        const model = data.model as Record<string, unknown>;
        assert(model.provider === "s9-oai" && model.id === "reasoning-model", `state model mismatch: ${JSON.stringify(model)}`);
        assert(data.thinkingLevel === "off", `thinkingLevel=${String(data.thinkingLevel)}`);
        assert(data.autoCompactionEnabled === true, `autoCompactionEnabled=${String(data.autoCompactionEnabled)}`);
        assert(data.isStreaming === false && data.isCompacting === false, `streaming flags mismatch: ${JSON.stringify(data)}`);
        assert(data.steeringMode === "one-at-a-time" && data.followUpMode === "one-at-a-time", `queue modes mismatch`);
        assert(data.messageCount === 0 && data.pendingMessageCount === 0, `counts mismatch: ${JSON.stringify(data)}`);
        assert(data.sessionName === null, `sessionName expected null: ${JSON.stringify(data.sessionName)}`);
        assert(typeof data.sessionId === "string" && String(data.sessionId).length > 0, "sessionId missing");
        assert(typeof data.sessionFile === "string" && String(data.sessionFile).startsWith(env.sessionsDir), `sessionFile mismatch: ${String(data.sessionFile)}`);
        assert(!existsSync(String(data.sessionFile)), "setup-only RPC session should not have flushed a file yet");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "get_state model/thinking/queue modes/counts/deferred file verified";
    });

    await runScenario("12. RPC new_session creates fresh deferred session preserving old file + parentSession", async (env) => {
      mock.setTurns([{ text: "OLD_SESSION_REPLY" }, { text: "NEW_SESSION_REPLY" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "OLD_SESSION_PROMPT" });
        const p1 = await rpc.waitForResponse("p1");
        assert(p1.success === true, `prompt failed: ${JSON.stringify(p1)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "old agent_end");
        rpc.send({ id: "st1", type: "get_state" });
        const st1 = await rpc.waitForResponse("st1");
        const d1 = st1.data as Record<string, unknown>;
        const oldPath = String(d1.sessionFile);
        assert(existsSync(oldPath), `old session file missing: ${oldPath}`);
        assert(readSession(oldPath).entries.some((e) => entryMessageText(e) === "OLD_SESSION_PROMPT"), "old file missing prompt");

        rpc.send({ id: "n1", type: "new_session", parentSession: oldPath });
        const n1 = await rpc.waitForResponse("n1");
        assert(n1.success === true, `new_session failed: ${JSON.stringify(n1)}`);
        rpc.send({ id: "st2", type: "get_state" });
        const st2 = await rpc.waitForResponse("st2");
        const d2 = st2.data as Record<string, unknown>;
        assert(d2.sessionId !== d1.sessionId, "new_session reused session id");
        assert(d2.sessionFile !== oldPath, "new_session reused session file");
        assert(d2.messageCount === 0 && d2.sessionName === null, `new session not empty: ${JSON.stringify(d2)}`);
        assert(!existsSync(String(d2.sessionFile)), "fresh new_session file should still be deferred");

        rpc.send({ id: "p2", type: "prompt", message: "NEW_SESSION_PROMPT" });
        const p2 = await rpc.waitForResponse("p2");
        assert(p2.success === true, `new prompt failed: ${JSON.stringify(p2)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "new agent_end");
        const newPath = String(d2.sessionFile);
        assert(existsSync(newPath), "new session file not created after prompt");
        const newLoaded = readSession(newPath);
        assert(newLoaded.header.parentSession === oldPath, `parentSession=${String(newLoaded.header.parentSession)}`);
        const newWire = requestMessagesJson(mock.requests[1]);
        assert(newWire.includes("NEW_SESSION_PROMPT") && !newWire.includes("OLD_SESSION_PROMPT"), `new session leaked old history: ${newWire.slice(0, 400)}`);
        assert(readSession(oldPath).entries.some((e) => entryMessageText(e) === "OLD_SESSION_PROMPT"), "old session file was overwritten");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "new_session switched id/path, parentSession recorded, old file intact, new wire isolated";
    });

    await runScenario("13. RPC set_session_name persists session_info and restores on reopen", async (env) => {
      const sessPath = join(env.sessionsDir, "named-session.jsonl");
      mock.setTurns([{ text: "NAME_REPLY" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      let sid = "";
      try {
        rpc.send({ id: "p1", type: "prompt", message: "NAME_PROMPT" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "name agent_end");
        rpc.send({ id: "n1", type: "set_session_name", name: "Sprint 9 Session" });
        const n1 = await rpc.waitForResponse("n1");
        assert(n1.success === true, `set_session_name failed: ${JSON.stringify(n1)}`);
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const data = st.data as Record<string, unknown>;
        sid = String(data.sessionId);
        assert(data.sessionName === "Sprint 9 Session", `sessionName=${String(data.sessionName)}`);
      } finally {
        await rpc.close();
      }
      const loaded = readSession(sessPath);
      assert(loaded.entries.some((e) => e.type === "session_info" && e.name === "Sprint 9 Session"), `session_info missing: ${JSON.stringify(loaded.entries)}`);
      assert(loaded.entries.some((e) => e.type === "session_info" && e.parentId !== undefined), "session_info not parented in tree");

      const rpc2 = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc2.send({ id: "s1", type: "get_state" });
        const s1 = await rpc2.waitForResponse("s1");
        const data = s1.data as Record<string, unknown>;
        assert(s1.success === true && data.sessionName === "Sprint 9 Session", `name not restored: ${JSON.stringify(data)}`);
        assert(data.sessionId === sid, `session id changed on reopen: ${String(data.sessionId)} vs ${sid}`);
      } finally {
        const code = await rpc2.close();
        assert(code === 0, `rpc2 exit ${code}: ${rpc2.stderr}`);
      }
      return "session_info persisted in JSONL, get_state name restored on reopen";
    });

    await runScenario("14. RPC get_messages/get_entries/get_tree expose system + linear parent chain and last assistant text", async (env) => {
      const sessPath = join(env.sessionsDir, "tree-session.jsonl");
      mock.setTurns([{ text: "TREE_REPLY_1" }, { text: "TREE_REPLY_2" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        for (const [id, msg] of [["p1", "TREE_PROMPT_1"], ["p2", "TREE_PROMPT_2"]] as const) {
          rpc.send({ id, type: "prompt", message: msg });
          const resp = await rpc.waitForResponse(id);
          assert(resp.success === true, `${id} failed: ${JSON.stringify(resp)}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `${id} agent_end`);
        }
        rpc.send({ id: "m1", type: "get_messages" });
        const m1 = await rpc.waitForResponse("m1");
        const msgs = ((m1.data as Record<string, unknown>).messages as Array<Record<string, unknown>>) ?? [];
        assert(msgs.length > 0 && msgs[0].role === "system", `expected leading system message: ${JSON.stringify(msgs.slice(0, 2))}`);
        const roles = msgs.map((m) => String(m.role));
        const u1 = roles.indexOf("user");
        assert(u1 >= 0 && roles[u1 + 1] === "assistant", `unexpected message roles: ${roles.join(",")}`);
        const userTexts = msgs.filter((m) => m.role === "user").map((m) => contentText(m.content));
        assert(userTexts[0] === "TREE_PROMPT_1" && userTexts[1] === "TREE_PROMPT_2", `user texts mismatch: ${JSON.stringify(userTexts)}`);
        const asstTexts = msgs.filter((m) => m.role === "assistant").map((m) => contentText(m.content));
        assert(asstTexts[0] === "TREE_REPLY_1" && asstTexts[1] === "TREE_REPLY_2", `assistant texts mismatch: ${JSON.stringify(asstTexts)}`);

        rpc.send({ id: "e1", type: "get_entries" });
        const e1 = await rpc.waitForResponse("e1");
        const ed = e1.data as Record<string, unknown>;
        const entries = ed.entries as Array<Record<string, unknown>>;
        assert(entries.length >= 6, `expected entries incl metadata, got ${entries.length}`);
        assert(ed.leafId === entries[entries.length - 1].id, "leafId is not last entry");
        for (let i = 1; i < entries.length; i++) {
          assert(entries[i].parentId === entries[i - 1].id, `get_entries parent chain broken at ${i}`);
        }

        rpc.send({ id: "t1", type: "get_tree" });
        const t1 = await rpc.waitForResponse("t1");
        const td = t1.data as Record<string, unknown>;
        const tree = td.tree as Array<Record<string, unknown>>;
        assert(tree.length === 1, `expected single root, got ${tree.length}`);
        let node = tree[0];
        let nodeCount = 1;
        const treeIds: string[] = [String((node.entry as Record<string, unknown>).id)];
        while (Array.isArray(node.children) && node.children.length > 0) {
          assert(node.children.length === 1, `unexpected branch in linear session at ${String((node.entry as Record<string, unknown>).id)}`);
          node = node.children[0] as Record<string, unknown>;
          nodeCount++;
          treeIds.push(String((node.entry as Record<string, unknown>).id));
        }
        assert(nodeCount === entries.length, `tree node count ${nodeCount} != entries ${entries.length}`);
        const entryIds = entries.map((e) => String(e.id));
        assert(
          treeIds.length === entryIds.length && treeIds.every((id, idx) => id === entryIds[idx]),
          `get_tree entry IDs ${JSON.stringify(treeIds)} != get_entries IDs ${JSON.stringify(entryIds)}`,
        );
        assert(td.leafId === ed.leafId, "get_tree leafId mismatch");

        rpc.send({ id: "l1", type: "get_last_assistant_text" });
        const l1 = await rpc.waitForResponse("l1");
        assert((l1.data as Record<string, unknown>).text === "TREE_REPLY_2", `last assistant text mismatch: ${JSON.stringify(l1.data)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "messages (system+2 turns), entries parent chain, linear tree, last assistant text verified";
    });

    await runScenario("15. RPC get_fork_messages + fork from earlier user drops later turns on wire", async (env) => {
      const sessPath = join(env.sessionsDir, "fork-user.jsonl");
      mock.setTurns([{ text: "FIRST_ANSWER" }, { text: "SECOND_ANSWER" }, { text: "EDITED_ANSWER" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      let oldPath = sessPath;
      let oldId = "";
      try {
        rpc.send({ id: "p1", type: "prompt", message: "FIRST_QUESTION" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "fork p1");
        rpc.send({ id: "p2", type: "prompt", message: "SECOND_QUESTION" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "fork p2");

        rpc.send({ id: "gf", type: "get_fork_messages" });
        const gf = await rpc.waitForResponse("gf");
        const messages = (gf.data as Record<string, unknown>).messages as Array<Record<string, unknown>>;
        assert(messages.length === 2, `expected 2 forkable messages, got ${messages.length}`);
        assert(messages[0].text === "FIRST_QUESTION" && messages[1].text === "SECOND_QUESTION", `fork messages mismatch: ${JSON.stringify(messages)}`);
        const firstUserId = String(messages[0].entryId);

        rpc.send({ id: "f1", type: "fork", entryId: firstUserId });
        const f1 = await rpc.waitForResponse("f1");
        assert(f1.success === true, `fork failed: ${JSON.stringify(f1)}`);
        const fdata = f1.data as Record<string, unknown>;
        assert(fdata.text === "FIRST_QUESTION", `fork extracted text mismatch: ${JSON.stringify(fdata)}`);

        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const sd = st.data as Record<string, unknown>;
        oldId = String(sd.sessionId);
        const forkPath = String(sd.sessionFile);
        assert(forkPath !== oldPath, "fork reused original session file");
        assert(existsSync(forkPath), `forked file missing: ${forkPath}`);
        const forked = readSession(forkPath);
        assert(forked.header.parentSession === oldPath, `fork parentSession=${String(forked.header.parentSession)}`);
        assert(!forked.raw.includes("SECOND_QUESTION") && !forked.raw.includes("FIRST_ANSWER"), "forged fork retained later turns");
        assert(!forked.entries.some((e) => entryMessageText(e) === "FIRST_QUESTION"), "fork at user should drop that user entry");

        rpc.send({ id: "p3", type: "prompt", message: "EDITED_PROMPT" });
        const p3 = await rpc.waitForResponse("p3");
        assert(p3.success === true, `forked prompt failed: ${JSON.stringify(p3)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "fork p3");
        const wire = requestMessagesJson(mock.requests[2]);
        assert(wire.includes("EDITED_PROMPT"), `edited prompt missing: ${wire.slice(0, 400)}`);
        assert(!wire.includes("FIRST_QUESTION") && !wire.includes("SECOND_QUESTION") && !wire.includes("FIRST_ANSWER") && !wire.includes("SECOND_ANSWER"), `fork wire leaked dropped turns: ${wire.slice(0, 500)}`);
        assert(oldId.length > 0, "old session id missing");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "fork at user extracted text, created parent-linked file, dropped later/edited turn on wire";
    });

    await runScenario("16. RPC fork from assistant entry retains earlier history and drops later turns", async (env) => {
      const sessPath = join(env.sessionsDir, "fork-assistant.jsonl");
      mock.setTurns([{ text: "REPLY_A1" }, { text: "REPLY_A2" }, { text: "REPLY_A3" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "QUESTION_A1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "asst p1");
        rpc.send({ id: "p2", type: "prompt", message: "QUESTION_A2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "asst p2");

        rpc.send({ id: "e1", type: "get_entries" });
        const e1 = await rpc.waitForResponse("e1");
        const entries = ((e1.data as Record<string, unknown>).entries as Array<Record<string, unknown>>) ?? [];
        const asst1 = entries.find((e) => entryRole(e) === "assistant" && entryMessageText(e) === "REPLY_A1");
        assert(asst1 !== undefined, "could not find assistant A1 entry");
        const asst1Id = String(asst1.id);

        rpc.send({ id: "f1", type: "fork", entryId: asst1Id });
        const f1 = await rpc.waitForResponse("f1");
        assert(f1.success === true, `fork assistant failed: ${JSON.stringify(f1)}`);
        const fd = f1.data as Record<string, unknown>;
        assert(fd.leafId === asst1Id, `fork assistant leafId=${String(fd.leafId)} expected=${asst1Id}`);

        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const sd = st.data as Record<string, unknown>;
        const forkPath = String(sd.sessionFile);
        const forked = readSession(forkPath);
        assert(forked.header.parentSession === sessPath, `fork parentSession mismatch: ${String(forked.header.parentSession)}`);
        assert(forked.raw.includes("QUESTION_A1") && forked.raw.includes("REPLY_A1"), "fork missing retained first turn");
        assert(!forked.raw.includes("QUESTION_A2") && !forked.raw.includes("REPLY_A2"), "fork retained later second turn");

        rpc.send({ id: "p3", type: "prompt", message: "QUESTION_A3" });
        const p3 = await rpc.waitForResponse("p3");
        assert(p3.success === true, `fork assistant prompt failed: ${JSON.stringify(p3)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "asst p3");
        const wire = requestMessagesJson(mock.requests[2]);
        assert(wire.includes("QUESTION_A1") && wire.includes("REPLY_A1") && wire.includes("QUESTION_A3"), `fork wire missing retained/next messages: ${wire.slice(0, 500)}`);
        assert(!wire.includes("QUESTION_A2") && !wire.includes("REPLY_A2"), `fork wire leaked dropped turn: ${wire.slice(0, 500)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "fork at assistant kept through target, dropped second turn, next wire replayed retained history";
    });

    await runScenario("17. RPC clone copies full branch into parent-linked session file", async (env) => {
      const sessPath = join(env.sessionsDir, "clone-src.jsonl");
      mock.setTurns([{ text: "CLONE_ANSWER" }, { text: "CLONE_NEXT_ANSWER" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "CLONE_QUESTION" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "clone p1");
        rpc.send({ id: "c1", type: "clone" });
        const c1 = await rpc.waitForResponse("c1");
        assert(c1.success === true, `clone failed: ${JSON.stringify(c1)}`);
        const cd = c1.data as Record<string, unknown>;
        const clonePath = String(cd.sessionFile);
        assert(clonePath !== sessPath && existsSync(clonePath), `clone file missing: ${clonePath}`);
        const cloned = readSession(clonePath);
        assert(cloned.header.parentSession === sessPath, `clone parentSession=${String(cloned.header.parentSession)}`);
        assert(cloned.raw.includes("CLONE_QUESTION") && cloned.raw.includes("CLONE_ANSWER"), "clone missing copied history");

        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const sd = st.data as Record<string, unknown>;
        assert(sd.sessionFile === clonePath && sd.sessionId === cd.sessionId, "get_state not pointing at clone");
        rpc.send({ id: "p2", type: "prompt", message: "CLONE_NEXT" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "clone p2");
        const wire = requestMessagesJson(mock.requests[1]);
        assert(wire.includes("CLONE_QUESTION") && wire.includes("CLONE_ANSWER") && wire.includes("CLONE_NEXT"), `clone wire missing history: ${wire.slice(0, 500)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "clone created parent-linked copy with full history replayed on next request";
    });

    await runScenario("18. RPC switch_session loads another file and next prompt replays its history", async (env) => {
      const fileA = join(env.sessionsDir, "switch-target.jsonl");
      mock.setTurns([{ text: "SWITCH_TARGET_REPLY" }]);
      const createA = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", fileA, "SWITCH_TARGET_MARKER"]),
        env,
      );
      assert(createA.code === 0, `create A exit ${createA.code}: ${createA.stderr}`);
      const loadedA = readSession(fileA);

      mock.reset();
      mock.setTurns([{ text: "RPC_OWN_REPLY" }, { text: "AFTER_SWITCH_REPLY" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "RPC_OWN_PROMPT" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "switch p1");

        rpc.send({ id: "sw", type: "switch_session", sessionPath: fileA });
        const sw = await rpc.waitForResponse("sw");
        assert(sw.success === true, `switch_session failed: ${JSON.stringify(sw)}`);

        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const sd = st.data as Record<string, unknown>;
        assert(sd.sessionId === loadedA.header.id, `switched sessionId=${String(sd.sessionId)} expected=${String(loadedA.header.id)}`);
        assert(sd.sessionFile === fileA, `switched sessionFile=${String(sd.sessionFile)}`);
        assert((sd.messageCount as number) >= 2, `switched messageCount=${String(sd.messageCount)}`);

        rpc.send({ id: "p2", type: "prompt", message: "AFTER_SWITCH" });
        const p2 = await rpc.waitForResponse("p2");
        assert(p2.success === true, `after switch prompt failed: ${JSON.stringify(p2)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "switch p2");
        const wire = requestMessagesJson(mock.requests[1]);
        assert(wire.includes("SWITCH_TARGET_MARKER") && wire.includes("SWITCH_TARGET_REPLY"), `switched history missing: ${wire.slice(0, 500)}`);
        assert(!wire.includes("RPC_OWN_PROMPT"), `previous session leaked after switch: ${wire.slice(0, 500)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "switch_session loaded target id/path/history and replaced context on next LLM request";
    });

    // ======================================================================
    // Compaction (manual RPC, custom instructions, overflow auto, tool pairs)
    // ======================================================================

    await runScenario("19. RPC compact calls loopback LLM, persists compaction entry, and replays summary+kept on next turn", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-manual.jsonl");
      mock.setTurns([
        { text: "reply-turn-1" },
        { text: "reply-turn-2" },
        { text: "reply-turn-3" },
        { text: "LLM_COMPACT_SUMMARY_XYZ", usage: { input: 40, output: 9, total: 49 } },
        { text: "AFTER_COMPACT_REPLY" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `user-turn-${i}` });
          const pr = await rpc.waitForResponse(`p${i}`);
          assert(pr.success === true, `p${i} failed: ${JSON.stringify(pr)}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `compact p${i}`);
        }
        assert(mock.requests.length === 3, `expected 3 pre-compact requests, got ${mock.requests.length}`);

        rpc.send({ id: "cmp", type: "compact" });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `compact failed: ${JSON.stringify(cmp)}`);
        const cd = cmp.data as Record<string, unknown>;
        assert(cd.summary === "LLM_COMPACT_SUMMARY_XYZ", `compact summary=${String(cd.summary)}`);
        assert(typeof cd.firstKeptEntryId === "string" && String(cd.firstKeptEntryId).length > 0, `firstKeptEntryId missing: ${JSON.stringify(cd)}`);
        assert(typeof cd.tokensBefore === "number" && (cd.tokensBefore as number) > 0, `tokensBefore=${String(cd.tokensBefore)}`);
        assert(mock.requests.length === 4, `expected compaction summary request, got ${mock.requests.length}`);
        const summaryReq = mock.requests[3];
        assert(summaryReq.rawBody.includes("Summarize the earlier conversation"), `summary instruction missing: ${summaryReq.rawBody.slice(0, 500)}`);
        assert(summaryReq.rawBody.includes("user-turn-1") || summaryReq.rawBody.includes("reply-turn-1"), `summary transcript missing old turns: ${summaryReq.rawBody.slice(0, 700)}`);

        const afterCompact = readSession(sessPath);
        const compEntry = afterCompact.entries.find((e) => e.type === "compaction");
        assert(compEntry !== undefined, "no compaction entry on disk");
        assert(compEntry.summary === "LLM_COMPACT_SUMMARY_XYZ", `disk summary=${String(compEntry.summary)}`);
        assert(compEntry.firstKeptEntryId === cd.firstKeptEntryId, `disk firstKeptEntryId=${String(compEntry.firstKeptEntryId)} response=${String(cd.firstKeptEntryId)}`);
        assert(typeof compEntry.tokensBefore === "number" && (compEntry.tokensBefore as number) > 0, `disk tokensBefore=${String(compEntry.tokensBefore)}`);

        rpc.send({ id: "p4", type: "prompt", message: "AFTER_COMPACT_PROMPT" });
        const p4 = await rpc.waitForResponse("p4");
        assert(p4.success === true, `after compact prompt failed: ${JSON.stringify(p4)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "after compact agent_end");
        assert(mock.requests.length === 5, `expected 5 total requests, got ${mock.requests.length}`);
        const wireMsgs = JSON.stringify(mock.requests[4].body.messages);
        assert(wireMsgs.includes("LLM_COMPACT_SUMMARY_XYZ") && wireMsgs.includes("[Compaction Summary]"), `compaction summary not injected: ${wireMsgs.slice(0, 600)}`);
        assert(wireMsgs.includes("user-turn-2") && wireMsgs.includes("reply-turn-2"), `kept turns missing from post-compact wire: ${wireMsgs.slice(0, 700)}`);
        assert(wireMsgs.includes("AFTER_COMPACT_PROMPT"), "new post-compact prompt missing");
        assert(!wireMsgs.includes("user-turn-1") && !wireMsgs.includes("reply-turn-1"), `dropped pre-compaction turns leaked: ${wireMsgs.slice(0, 700)}`);
        assert(rpc.transcript.some((e) => e.type === "compaction_start"), "missing compaction start event");
        assert(rpc.transcript.some((e) => e.type === "compaction_end"), "missing compaction end event");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "manual compact summarized via LLM, wrote compaction entry, next turn sent summary+kept only";
    });

    await runScenario("20. RPC compact on tiny session returns clean NothingToCompact error and keeps session usable", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-tiny.jsonl");
      mock.setTurns([{ text: "TINY_REPLY" }, { text: "NEXT_TINY_REPLY" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "tiny prompt" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "tiny agent_end");
        rpc.send({ id: "cmp", type: "compact" });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === false, `expected compact failure: ${JSON.stringify(cmp)}`);
        assert(String(cmp.error ?? "").includes("Nothing to compact"), `unexpected error: ${String(cmp.error)}`);
        assert(mock.requests.length === 1, `compaction should not call LLM on tiny session, got ${mock.requests.length}`);
        const loaded = readSession(sessPath);
        assert(!loaded.entries.some((e) => e.type === "compaction"), "unexpected compaction entry");

        rpc.send({ id: "p2", type: "prompt", message: "still usable" });
        const p2 = await rpc.waitForResponse("p2");
        assert(p2.success === true, `session unusable after failed compact: ${JSON.stringify(p2)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "post-fail agent_end");
        assert(mock.requests.length === 2, `expected 2 normal requests, got ${mock.requests.length}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "tiny compact rejected cleanly with no compaction entry; subsequent prompt succeeded";
    });

    await runScenario("21. Custom compaction instructions reach the summarizer via /compact prompt", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-custom.jsonl");
      mock.setTurns([
        { text: "reply-1" },
        { text: "reply-2" },
        { text: "reply-3" },
        { text: "CUSTOM_FOCUS_SUMMARY" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `focus-turn-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `focus p${i}`);
        }
        rpc.send({ id: "slash", type: "prompt", message: "/compact preserve auth decisions specifically" });
        const slash = await rpc.waitForResponse("slash");
        assert(slash.success === true, `/compact prompt failed: ${JSON.stringify(slash)}`);
        await rpc.waitFor(
          (e) => e.type === "compaction_end" && (e.result as RpcRow | undefined)?.summary === "CUSTOM_FOCUS_SUMMARY",
          "custom compaction end",
          15_000,
        );
        assert(mock.requests.length === 4, `expected compaction LLM call, got ${mock.requests.length}`);
        const raw = mock.requests[3].rawBody;
        assert(raw.includes("Additional focus: preserve auth decisions specifically"), `custom instructions missing on wire: ${raw.slice(0, 800)}`);
        const loaded = readSession(sessPath);
        const comp = loaded.entries.find((e) => e.type === "compaction");
        assert(comp !== undefined && comp.summary === "CUSTOM_FOCUS_SUMMARY", `custom compaction entry mismatch: ${JSON.stringify(comp)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "custom compaction focus instruction reached loopback LLM; compaction entry persisted";
    });

    await runScenario("22. Auto-compaction on context overflow error summarizes via LLM and retries cleanly", async (env) => {
      const sessPath = join(env.sessionsDir, "auto-overflow.jsonl");
      mock.setTurns([
        { text: "reply-turn-1" },
        { text: "reply-turn-2" },
        { text: "reply-turn-3" },
        {
          httpStatus: 400,
          httpBody: JSON.stringify({ error: { message: "maximum context length exceeded: reduce the length of the messages", type: "invalid_request_error" } }),
        },
        { text: "AUTO_OVERFLOW_SUMMARY", usage: { input: 35, output: 8, total: 43 } },
        { text: "RECOVERED_AFTER_OVERFLOW" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `turn${i}`, type: "prompt", message: `user-turn-${i}` });
          const pr = await rpc.waitForResponse(`turn${i}`);
          assert(pr.success === true, `turn${i} failed: ${JSON.stringify(pr)}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `overflow turn${i}`);
        }
        assert(mock.requests.length === 3, `expected 3 pre-overflow requests, got ${mock.requests.length}`);
        rpc.send({ id: "turn4", type: "prompt", message: "user-turn-4" });
        const p4 = await rpc.waitForResponse("turn4");
        assert(p4.success === true, `turn4 prompt failed: ${JSON.stringify(p4)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "overflow recovery agent_end", 20_000);
        assert(mock.requests.length === 6, `expected error+summary+retry requests (6 total), got ${mock.requests.length}`);
        const summaryReq = mock.requests[4];
        assert(summaryReq.rawBody.includes("Summarize the earlier conversation"), `overflow summary instruction missing: ${summaryReq.rawBody.slice(0, 600)}`);
        assert(summaryReq.rawBody.includes("user-turn-1"), `overflow summary transcript missing old turns: ${summaryReq.rawBody.slice(0, 700)}`);
        const retryRequests = mock.requests[5];
        const retryWire = JSON.stringify(retryRequests.body.messages);
        assert(retryWire.includes("AUTO_OVERFLOW_SUMMARY") && retryWire.includes("[Compaction Summary]"), `retry missing compaction summary: ${retryWire.slice(0, 700)}`);
        assert(retryWire.includes("user-turn-3") && retryWire.includes("reply-turn-3"), `retry missing kept recent turns: ${retryWire.slice(0, 700)}`);
        assert(retryWire.includes("user-turn-4"), `retry missing triggering prompt: ${retryWire.slice(0, 700)}`);
        assert(!retryWire.includes("user-turn-1") && !retryWire.includes("reply-turn-1"), `retry leaked summarized turns: ${retryWire.slice(0, 700)}`);

        const loaded = readSession(sessPath);
        const comp = loaded.entries.find((e) => e.type === "compaction");
        assert(comp !== undefined, "auto-compaction did not persist compaction entry");
        assert(comp.summary === "AUTO_OVERFLOW_SUMMARY", `auto compaction summary=${String(comp.summary)}`);
        assert(typeof comp.firstKeptEntryId === "string" && String(comp.firstKeptEntryId).length > 0, "auto compaction firstKeptEntryId missing");
        const assts = entriesOfRole(loaded.entries, "assistant");
        assert(assts.some((e) => entryMessageText(e) === "RECOVERED_AFTER_OVERFLOW"), "recovered assistant reply not persisted");
        assert(rpc.transcript.some((e) => e.type === "compaction_start"), "missing compaction_start event");
        assert(rpc.transcript.some((e) => e.type === "compaction_end" && (e.result as RpcRow | undefined)?.summary === "AUTO_OVERFLOW_SUMMARY"), "missing compaction_end summary");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "overflow error triggered LLM compaction + clean retry; JSONL compaction entry and events verified";
    });

    await runScenario("23. autoCompact=false leaves overflow error un-compacted (no summary LLM call)", async (env) => {
      const sessPath = join(env.sessionsDir, "auto-disabled.jsonl");
      mock.setTurns([
        {
          httpStatus: 400,
          httpBody: JSON.stringify({ error: { message: "context length exceeded marker", type: "invalid_request_error" } }),
        },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        assert((st.data as Record<string, unknown>).autoCompactionEnabled === false, `autoCompactionEnabled=${String((st.data as Record<string, unknown>).autoCompactionEnabled)}`);
        rpc.send({ id: "p1", type: "prompt", message: "overflow while disabled" });
        const p1 = await rpc.waitForResponse("p1");
        assert(p1.success === true, `prompt failed unexpectedly: ${JSON.stringify(p1)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "disabled overflow agent_end");
        assert(mock.requests.length === 1, `disabled auto-compaction still made extra request: ${mock.requests.length}`);
        assert(!rpc.transcript.some((e) => e.type === "compaction_start"), "unexpected compaction start event");
        const loaded = readSession(sessPath);
        assert(!loaded.entries.some((e) => e.type === "compaction"), "unexpected compaction entry when disabled");
        const asst = entriesOfRole(loaded.entries, "assistant")[0];
        assert(asst !== undefined && (asst.message as Record<string, unknown>).stopReason === "error", `assistant error not persisted: ${JSON.stringify(asst)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "autoCompact=false disabled compaction; single error request persisted, no compaction entry";
    }, { settingsObj: { autoCompact: false } });

    await runScenario("24. compaction cut never splits assistant tool call from its tool result", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-toolpair.jsonl");
      mock.setTurns([
        { toolCalls: [{ id: "call_pair_1", name: "read", arguments: { path: "a.txt" } }] },
        { text: "after-tool-reply" },
        { text: "second-turn-reply" },
        { text: "TOOL_PAIR_SUMMARY" },
        { text: "AFTER_TOOL_PAIR_COMPACT" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "read a.txt please" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "tool p1");
        rpc.send({ id: "p2", type: "prompt", message: "second prompt" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "tool p2");
        assert(mock.requests.length === 3, `expected tool+followup+second prompt requests, got ${mock.requests.length}`);

        rpc.send({ id: "e1", type: "get_entries" });
        const e1 = await rpc.waitForResponse("e1");
        const entries = ((e1.data as Record<string, unknown>).entries as Array<Record<string, unknown>>) ?? [];
        const toolAssistant = entries.find((e) => {
          if (entryRole(e) !== "assistant") return false;
          const content = (e.message as Record<string, unknown>).content as Array<Record<string, unknown>> | undefined;
          return Array.isArray(content) && content.some((b) => b.type === "toolCall" && b.id === "call_pair_1");
        });
        assert(toolAssistant !== undefined, `could not find assistant toolCall entry in ${JSON.stringify(entries.map((e) => [e.id, entryRole(e)]))}`);
        const toolAssistantId = String(toolAssistant.id);

        rpc.send({ id: "cmp", type: "compact" });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `tool-pair compact failed: ${JSON.stringify(cmp)}`);
        const cd = cmp.data as Record<string, unknown>;
        assert(cd.firstKeptEntryId === toolAssistantId, `firstKeptEntryId=${String(cd.firstKeptEntryId)} expected assistant toolCall ${toolAssistantId}`);
        assert(cd.summary === "TOOL_PAIR_SUMMARY", `summary=${String(cd.summary)}`);

        rpc.send({ id: "p3", type: "prompt", message: "after tool pair compact" });
        await rpc.waitForResponse("p3");
        await rpc.waitFor((ev) => ev.type === "agent_end", "tool p3");
        const msgs = ((mock.requests[mock.requests.length - 1].body.messages as Array<Record<string, unknown>>) ?? []);
        let sawToolCall = false;
        for (let i = 0; i < msgs.length; i++) {
          const m = msgs[i];
          if (m.role === "assistant" && Array.isArray(m.tool_calls) && (m.tool_calls as Array<Record<string, unknown>>).some((tc) => tc.id === "call_pair_1")) {
            sawToolCall = true;
            assert(msgs[i + 1]?.role === "tool" && msgs[i + 1]?.tool_call_id === "call_pair_1", `tool result not immediately after assistant tool call: ${JSON.stringify(msgs.slice(i, i + 2))}`);
          }
          if (m.role === "tool" && m.tool_call_id === "call_pair_1") {
            assert(sawToolCall, "orphaned tool result appeared before its assistant tool call");
          }
        }
        assert(sawToolCall, `retained assistant tool call missing after compaction: ${JSON.stringify(msgs).slice(0, 800)}`);
        assert(JSON.stringify(msgs).includes("TOOL_PAIR_SUMMARY"), "compaction summary missing after tool-pair compact");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction moved cut back to assistant toolCall, preserving tool_call/tool_result pair on wire";
    });

    // ======================================================================
    // Prompt queueing & steering
    // ======================================================================

    await runScenario("25. RPC steer + follow_up during gated SSE stream delivered in exact order", async (env) => {
      const sessPath = join(env.sessionsDir, "steer-order.jsonl");
      const gate = makeGate();
      mock.setTurns([
        { text: "T1_DONE", hold: gate.hold },
        { text: "STEER_REPLY" },
        { text: "FOLLOWUP_REPLY" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "ORIGINAL_PROMPT" });
        const p1 = await rpc.waitForResponse("p1");
        assert(p1.success === true, `prompt failed: ${JSON.stringify(p1)}`);
        await gate.entered;
        await rpc.waitFor((ev) => ev.type === "message_update", "first streamed chunk");

        rpc.send({ id: "st1", type: "steer", message: "STEER_MIDSTREAM" });
        const st1 = await rpc.waitForResponse("st1");
        assert(st1.success === true && (st1.data as Record<string, unknown>).disposition === "queued", `steer response mismatch: ${JSON.stringify(st1)}`);
        rpc.send({ id: "fu1", type: "follow_up", message: "FOLLOWUP_AFTER" });
        const fu1 = await rpc.waitForResponse("fu1");
        assert(fu1.success === true && (fu1.data as Record<string, unknown>).disposition === "queued", `follow_up response mismatch: ${JSON.stringify(fu1)}`);

        rpc.send({ id: "gs", type: "get_state" });
        const gs = await rpc.waitForResponse("gs");
        const gd = gs.data as Record<string, unknown>;
        assert(gd.isStreaming === true, `get_state while streaming isStreaming=${String(gd.isStreaming)}`);
        assert((gd.pendingMessageCount as number) >= 2, `pendingMessageCount=${String(gd.pendingMessageCount)} expected >=2`);

        // Release gated SSE stream; queued steer then follow_up must drive two more requests.
        const waitForDone = rpc.waitFor((ev) => ev.type === "agent_end", "steer/followup agent_end", 20_000);
        gate.release();
        await waitForDone;
        assert(mock.requests.length === 3, `expected 3 total LLM requests, got ${mock.requests.length}`);
        const req1Users = requestUserTexts(mock.requests[0]);
        const req2Users = requestUserTexts(mock.requests[1]);
        const req3Users = requestUserTexts(mock.requests[2]);
        assert(req1Users[req1Users.length - 1] === "ORIGINAL_PROMPT", `req1 users=${JSON.stringify(req1Users)}`);
        assert(req2Users[req2Users.length - 1] === "STEER_MIDSTREAM", `req2 users=${JSON.stringify(req2Users)}`);
        assert(req3Users[req3Users.length - 1] === "FOLLOWUP_AFTER", `req3 users=${JSON.stringify(req3Users)}`);
        const req2Wire = requestMessagesJson(mock.requests[1]);
        assert(req2Wire.includes("T1_DONE"), `req2 missing gated reply: ${req2Wire.slice(0, 600)}`);
        assert(!req2Wire.includes("FOLLOWUP_AFTER"), `req2 delivered follow_up too early: ${req2Wire.slice(0, 600)}`);
        const req3Wire = requestMessagesJson(mock.requests[2]);
        assert(req3Wire.includes("STEER_MIDSTREAM") && req3Wire.includes("STEER_REPLY"), `req3 missing steer turn: ${req3Wire.slice(0, 700)}`);
        assert(req3Wire.includes("FOLLOWUP_AFTER"), `req3 missing follow_up: ${req3Wire.slice(0, 700)}`);

        const loaded = readSession(sessPath);
        const userTexts = entriesOfRole(loaded.entries, "user").map((e) => entryMessageText(e));
        assert(JSON.stringify(userTexts) === JSON.stringify(["ORIGINAL_PROMPT", "STEER_MIDSTREAM", "FOLLOWUP_AFTER"]), `JSONL user order mismatch: ${JSON.stringify(userTexts)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "gated stream accepted steer+follow_up; wire and JSONL delivered steer then follow_up in order";
    });

    await runScenario("26. RPC busy prompt rejected without streamingBehavior and queued with streamingBehavior=steer", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "GATED_DONE", hold: gate.hold },
        { text: "BEHAVIOR_STEER_REPLY" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "GATED_PROMPT" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        await rpc.waitFor((ev) => ev.type === "message_update", "gated first chunk");

        rpc.send({ id: "p2", type: "prompt", message: "BUSY_PROMPT" });
        const p2 = await rpc.waitForResponse("p2");
        assert(p2.success === false, `busy prompt should fail: ${JSON.stringify(p2)}`);
        assert(String(p2.error ?? "").includes("already processing"), `unexpected busy error: ${String(p2.error)}`);

        rpc.send({ id: "p3", type: "prompt", message: "BEHAVIOR_STEER_PROMPT", streamingBehavior: "steer" });
        const p3 = await rpc.waitForResponse("p3");
        assert(p3.success === true, `steer behavior prompt failed: ${JSON.stringify(p3)}`);

        const done = rpc.waitFor((ev) => ev.type === "agent_end", "busy/steer agent_end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
        const req2 = requestMessagesJson(mock.requests[1]);
        assert(req2.includes("BEHAVIOR_STEER_PROMPT") && !req2.includes("BUSY_PROMPT"), `wire mismatch: ${req2.slice(0, 500)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "busy prompt rejected, streamingBehavior=steer queued and delivered next turn";
    });

    await runScenario("27. RPC clear_queue removes queued follow_up and steer before delivery", async (env) => {
      const gate = makeGate();
      mock.setTurns([{ text: "CLEAR_GATE_DONE", hold: gate.hold }]);
      const sessPath = join(env.sessionsDir, "clear-queue.jsonl");
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "CLEAR_ORIGINAL" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        await rpc.waitFor((ev) => ev.type === "message_update", "clear first chunk");
        rpc.send({ id: "st", type: "steer", message: "DROP_STEER" });
        await rpc.waitForResponse("st");
        rpc.send({ id: "fu", type: "follow_up", message: "DROP_FOLLOWUP" });
        await rpc.waitForResponse("fu");
        rpc.send({ id: "cq", type: "clear_queue" });
        const cq = await rpc.waitForResponse("cq");
        assert(cq.success === true, `clear_queue failed: ${JSON.stringify(cq)}`);
        const cd = cq.data as Record<string, unknown>;
        assert(JSON.stringify(cd.steering) === JSON.stringify(["DROP_STEER"]), `steering queue mismatch: ${JSON.stringify(cd)}`);
        assert(JSON.stringify(cd.followUp) === JSON.stringify(["DROP_FOLLOWUP"]), `followUp queue mismatch: ${JSON.stringify(cd)}`);
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "clear agent_end", 15_000);
        gate.release();
        await done;
        assert(mock.requests.length === 1, `dropped queued messages triggered extra LLM request: ${mock.requests.length}`);
        const loaded = readSession(sessPath);
        assert(!loaded.raw.includes("DROP_STEER") && !loaded.raw.includes("DROP_FOLLOWUP"), "cleared queued messages leaked into JSONL");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "clear_queue returned dropped steering/followUp and prevented delivery";
    });

    // ======================================================================
    // Settings persistence and precedence
    // ======================================================================

    await runScenario("28. global settings provide default provider/model/thinking and persist session metadata", async (env) => {
      mock.setTurns([{ text: "SETTINGS_REPLY" }]);
      const sessPath = join(env.sessionsDir, "settings-default.jsonl");
      const res = await runMito(
        bin,
        [...COMMON_FLAGS, ...noTools(), "--print", "--session", sessPath, "SETTINGS_PROMPT"],
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      assert(mock.requests[0].body.model === "reasoning-model", `model=${String(mock.requests[0].body.model)}`);
      assert(mock.requests[0].body.reasoning_effort === "high", `reasoning_effort=${String(mock.requests[0].body.reasoning_effort)}`);
      const loaded = readSession(sessPath);
      const mc = loaded.entries.find((e) => e.type === "model_change");
      const tc = loaded.entries.find((e) => e.type === "thinking_level_change");
      assert(mc?.provider === "s9-oai" && mc?.modelId === "reasoning-model", `model_change mismatch: ${JSON.stringify(mc)}`);
      assert(tc?.thinkingLevel === "high", `thinking_level_change mismatch: ${JSON.stringify(tc)}`);
      return "global defaults drove wire model/reasoning_effort=high and session model/thinking entries";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "high" } });

    await runScenario("29. trusted project settings override global defaults for model and thinking", async (env) => {
      writeProjectSettings(env, {
        defaultProvider: "s9-alt",
        defaultModel: "alt-model",
        defaultThinkingLevel: "high",
      });
      mock.setTurns([{ text: "PROJECT_OVERRIDE_REPLY" }]);
      const sessPath = join(env.sessionsDir, "project-settings.jsonl");
      const res = await runMito(
        bin,
        [...COMMON_FLAGS, ...noTools(), "--approve", "--print", "--session", sessPath, "PROJECT_OVERRIDE_PROMPT"],
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      assert(mock.requests[0].body.model === "alt-model", `project model did not override global: ${String(mock.requests[0].body.model)}`);
      assert(mock.requests[0].body.reasoning_effort === "high", `reasoning_effort=${String(mock.requests[0].body.reasoning_effort)}`);
      const loaded = readSession(sessPath);
      const mc = loaded.entries.find((e) => e.type === "model_change");
      assert(mc?.provider === "s9-alt" && mc?.modelId === "alt-model", `project model_change mismatch: ${JSON.stringify(mc)}`);
      return "project settings overrode global provider/model/thinking with --approve";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "mock-model", defaultThinkingLevel: "low" } });

    await runScenario("30. trusted project settings override global autoCompact=true with false", async (env) => {
      writeProjectSettings(env, { compaction: { enabled: false } });
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--approve", "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const d = st.data as Record<string, unknown>;
        assert(d.autoCompactionEnabled === false, `project autoCompact=false did not override global true: ${JSON.stringify(d)}`);
        assert((d.model as Record<string, unknown>).id === "mock-model", "global model fallback changed unexpectedly");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "project autoCompact=false overrode global autoCompact=true in RPC state";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "mock-model", autoCompact: true } });

    await runScenario("31. untrusted project settings are ignored fail-closed", async (env) => {
      writeProjectSettings(env, {
        defaultProvider: "s9-alt",
        defaultModel: "alt-model",
        defaultThinkingLevel: "high",
        autoCompact: false,
      });
      mock.setTurns([{ text: "UNTRUSTED_PROJECT_REPLY" }]);
      const sessPath = join(env.sessionsDir, "untrusted-project.jsonl");
      const res = await runMito(
        bin,
        [...COMMON_FLAGS, ...noTools(), "--print", "--session", sessPath, "UNTRUSTED_PROJECT_PROMPT"],
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      assert(mock.requests[0].body.model === "mock-model", `untrusted project model leaked: ${String(mock.requests[0].body.model)}`);
      assert(mock.requests[0].body.reasoning_effort === undefined, `untrusted project thinking leaked: ${String(mock.requests[0].body.reasoning_effort)}`);
      const loaded = readSession(sessPath);
      const mc = loaded.entries.find((e) => e.type === "model_change");
      assert(mc?.provider === "s9-oai" && mc?.modelId === "mock-model", `untrusted project model_change leaked: ${JSON.stringify(mc)}`);
      return "untrusted .pi/settings.json ignored; global provider/model/thinking applied";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "mock-model", defaultThinkingLevel: "off" } });

    await runScenario("32. malformed global settings.json warns and falls back cleanly with CLI model", async (env) => {
      mock.setTurns([{ text: "MALFORMED_GLOBAL_OK" }]);
      const sessPath = join(env.sessionsDir, "malformed-global.jsonl");
      const res = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "MALFORMED_GLOBAL_PROMPT"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      assert(res.stdout.includes("MALFORMED_GLOBAL_OK"), `reply missing: ${res.stdout}`);
      assert(
        res.stderr.includes(`Warning: Invalid settings file ${env.settingsJsonPath}:`),
        `missing global malformed-settings diagnostic naming exact path: stderr=${res.stderr}`,
      );
      assert(
        res.stderr.includes("Malformed settings.json"),
        `missing malformed JSON detail in global settings diagnostic: stderr=${res.stderr}`,
      );
      const loaded = readSession(sessPath);
      assert(loaded.entries.some((e) => entryMessageText(e) === "MALFORMED_GLOBAL_PROMPT"), "session not written with fallback defaults");
      return `warning surfaced (${res.stderr.trim().split("\n")[0]}), turn succeeded with defaults`;
    }, { settingsRaw: '{ "defaultModel": "broken", "defaultProvider": ' });

    await runScenario("33. malformed trusted project settings.json warns and still runs", async (env) => {
      const projectSettingsPath = writeProjectSettingsRaw(env, '{ "defaultModel": ');
      mock.setTurns([{ text: "MALFORMED_PROJECT_OK" }]);
      const sessPath = join(env.sessionsDir, "malformed-project.jsonl");
      const res = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--approve", "--print", "--session", sessPath, "MALFORMED_PROJECT_PROMPT"]),
        env,
      );
      assert(res.code === 0, `exit ${res.code}: ${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      assert(res.stdout.includes("MALFORMED_PROJECT_OK"), `reply missing: ${res.stdout}`);
      assert(
        res.stderr.includes(`Warning: Invalid settings file ${projectSettingsPath}:`),
        `missing project malformed-settings diagnostic naming exact path: stderr=${res.stderr}`,
      );
      assert(
        res.stderr.includes("Malformed settings.json"),
        `missing malformed JSON detail in project settings diagnostic: stderr=${res.stderr}`,
      );
      return `project settings warning named ${projectSettingsPath}, turn succeeded with CLI --model`;
    });

    await runScenario("34. --session-id custom id persists exact header id and reopens by id", async (env) => {
      mock.setTurns([{ text: "CUSTOM_ID_REPLY" }]);
      const res1 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "--session-id", "custom-sess-9001", "CUSTOM_ID_PROMPT"]),
        env,
      );
      assert(res1.code === 0, `turn1 exit ${res1.code}: ${res1.stderr}`);
      const files = walkFiles(env.sessionsDir, ".jsonl");
      assert(files.length === 1, `expected 1 custom session file, got ${files.length}`);
      assert(files[0].includes("custom-sess-9001"), `filename missing custom id: ${files[0]}`);
      const loaded1 = readSession(files[0]);
      assert(loaded1.header.id === "custom-sess-9001", `header id=${String(loaded1.header.id)}`);

      mock.reset();
      mock.setTurns([{ text: "CUSTOM_ID_RESUMED" }]);
      const res2 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "--session", "custom-sess-9001", "REOPEN_BY_ID"]),
        env,
      );
      assert(res2.code === 0, `turn2 exit ${res2.code}: ${res2.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("CUSTOM_ID_PROMPT") && wire.includes("CUSTOM_ID_REPLY"), `reopen by id did not replay history: ${wire.slice(0, 500)}`);
      const loaded2 = readSession(files[0]);
      assert(loaded2.entries.some((e) => entryMessageText(e) === "REOPEN_BY_ID"), "new turn not appended to custom id session");
      return "custom --session-id header id exact; --session <id> resolved and replayed history";
    });

    await runScenario("35. RPC set_thinking_level persists thinking_level_change and restores on reopen", async (env) => {
      const sessPath = join(env.sessionsDir, "thinking-session.jsonl");
      mock.setTurns([{ text: "THINK_REPLY" }, { text: "THINK_REOPEN_REPLY" }]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "reasoning-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "THINK_PROMPT" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "think p1");
        rpc.send({ id: "th", type: "set_thinking_level", level: "high" });
        const th = await rpc.waitForResponse("th");
        assert(th.success === true, `set_thinking_level failed: ${JSON.stringify(th)}`);
        await rpc.waitFor((ev) => ev.type === "thinking_level_changed" && ev.level === "high", "thinking_level_changed high");
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        assert((st.data as Record<string, unknown>).thinkingLevel === "high", `state thinkingLevel mismatch: ${JSON.stringify(st.data)}`);
        rpc.send({ id: "p2", type: "prompt", message: "THINK_PROMPT_2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "think p2");
        assert(mock.requests[1].body.reasoning_effort === "high", `thinking level not applied on wire: ${String(mock.requests[1].body.reasoning_effort)}`);
      } finally {
        await rpc.close();
      }
      const loaded = readSession(sessPath);
      const levels = loaded.entries.filter((e) => e.type === "thinking_level_change" && e.thinkingLevel === "high");
      assert(levels.length >= 1, `thinking_level_change high not persisted: ${JSON.stringify(loaded.entries.filter((e) => e.type === "thinking_level_change"))}`);

      mock.reset();
      mock.setTurns([{ text: "REOPENED_THINK_REPLY" }]);
      const rpc2 = new RpcClient(
        bin,
        cliArgs("s9-oai", "reasoning-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc2.send({ id: "s1", type: "get_state" });
        const s1 = await rpc2.waitForResponse("s1");
        assert((s1.data as Record<string, unknown>).thinkingLevel === "high", `thinking level not restored on reopen: ${JSON.stringify(s1.data)}`);
        rpc2.send({ id: "p3", type: "prompt", message: "REOPENED_THINK_PROMPT" });
        await rpc2.waitForResponse("p3");
        await rpc2.waitFor((ev) => ev.type === "agent_end", "reopen think p3");
        assert(mock.requests[0].body.reasoning_effort === "high", `reopened thinking level not on wire: ${String(mock.requests[0].body.reasoning_effort)}`);
      } finally {
        const code = await rpc2.close();
        assert(code === 0, `rpc2 exit ${code}: ${rpc2.stderr}`);
      }
      return "set_thinking_level persisted high, applied on wire, and restored across reopen";
    });

    await runScenario("36. --print exits non-zero on terminal assistant error (print-mode parity)", async (env) => {
      mock.setTurns([
        {
          httpStatus: 400,
          httpBody: JSON.stringify({ error: { message: "provider failure" } }),
        },
      ]);
      const sessPath = join(env.sessionsDir, "print-error.jsonl");
      const res = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "PRINT_ERROR_PROMPT"]),
        env,
      );
      assert(res.code === 1, `expected exit code 1 on terminal assistant error, got ${res.code}; stderr=${res.stderr}`);
      assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
      assert(res.stderr.includes("provider failure"), `stderr missing assistant error message: ${res.stderr}`);
      const loaded = readSession(sessPath);
      assert(
        loaded.entries.some((e) => entryMessageText(e) === "PRINT_ERROR_PROMPT"),
        "user prompt was not persisted before failure",
      );
      const asst = entriesOfRole(loaded.entries, "assistant")[0];
      assert(asst !== undefined, `assistant error entry missing: ${JSON.stringify(loaded.entries)}`);
      const msg = asst.message as Record<string, unknown>;
      assert(msg.stopReason === "error", `expected persisted stopReason=error, got ${JSON.stringify(msg)}`);
      assert(String(msg.errorMessage ?? "").includes("provider failure"), `persisted error message mismatch: ${JSON.stringify(msg)}`);
      return "terminal assistant error produced exit code 1, stderr diagnostic, and persisted error entry";
    });

    await runScenario("37. repeated overflow hits one-retry ceiling and terminates without infinite loop", async (env) => {
      const sessPath = join(env.sessionsDir, "auto-overflow-ceiling.jsonl");
      const overflowBody = JSON.stringify({
        error: { message: "maximum context length exceeded: reduce the length of the messages", type: "invalid_request_error" },
      });
      mock.setTurns([
        { text: "reply-turn-1" },
        { text: "reply-turn-2" },
        { text: "reply-turn-3" },
        { httpStatus: 400, httpBody: overflowBody },
        { text: "CEILING_SUMMARY", usage: { input: 30, output: 8, total: 38 } },
        { httpStatus: 400, httpBody: overflowBody },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `turn${i}`, type: "prompt", message: `user-turn-${i}` });
          const pr = await rpc.waitForResponse(`turn${i}`);
          assert(pr.success === true, `turn${i} failed: ${JSON.stringify(pr)}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `ceiling turn${i}`);
        }
        assert(mock.requests.length === 3, `expected 3 pre-overflow requests, got ${mock.requests.length}`);
        rpc.send({ id: "turn4", type: "prompt", message: "user-turn-4" });
        const p4 = await rpc.waitForResponse("turn4");
        assert(p4.success === true, `turn4 prompt failed: ${JSON.stringify(p4)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "overflow ceiling agent_end", 20_000);
        assert(
          mock.requests.length === 6,
          `repeated overflow did not stop at one compact-and-retry (expected 6 requests, got ${mock.requests.length})`,
        );
        const compStarts = rpc.transcript.filter((ev) => ev.type === "compaction_start");
        const compEnds = rpc.transcript.filter((ev) => ev.type === "compaction_end");
        assert(compStarts.length === 1, `expected exactly one compaction attempt, got ${compStarts.length}`);
        assert(compEnds.length === 2, `expected compaction completion + terminal failure event, got ${JSON.stringify(compEnds)}`);
        assert(
          String((compEnds[0].result as RpcRow | undefined)?.summary ?? "") === "CEILING_SUMMARY",
          `unexpected compaction summary: ${JSON.stringify(compEnds[0])}`,
        );
        assert(
          String(compEnds[1].errorMessage ?? "").includes("Context overflow recovery failed after one compact-and-retry attempt"),
          `missing terminal overflow failure compaction_end: ${JSON.stringify(compEnds[1])}`,
        );
        assert(rpc.transcript.some((ev) => ev.type === "agent_end"), "missing terminal agent_end event");
        const loaded = readSession(sessPath);
        const comps = loaded.entries.filter((e) => e.type === "compaction");
        assert(comps.length === 1, `expected exactly one persisted compaction entry, got ${comps.length}`);
        const assts = entriesOfRole(loaded.entries, "assistant");
        const lastAsst = assts[assts.length - 1];
        assert(
          lastAsst !== undefined && (lastAsst.message as Record<string, unknown>).stopReason === "error",
          `final assistant entry should remain error: ${JSON.stringify(lastAsst)}`,
        );
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "second overflow terminated cleanly at 6 requests after one compaction attempt with terminal failure event";
    });

    // ======================================================================
    // Phase 2: Agent loop parity (agent-loop.test.ts, agent.test.ts)
    // ======================================================================

    await runScenario("38. multi-turn tool loop chains write -> read -> edit -> read with tool events before turn_end", async (env) => {
      const sessPath = join(env.sessionsDir, "multi-turn-tools.jsonl");
      mock.setTurns([
        { toolCalls: [{ id: "tc_w", name: "write", arguments: { path: "chain.txt", content: "HELLO_WORLD\n" } }] },
        { toolCalls: [{ id: "tc_r1", name: "read", arguments: { path: "chain.txt" } }] },
        { toolCalls: [{ id: "tc_e", name: "edit", arguments: { path: "chain.txt", oldText: "WORLD", newText: "PARITY" } }] },
        { toolCalls: [{ id: "tc_r2", name: "read", arguments: { path: "chain.txt" } }] },
        { text: "CHAIN_COMPLETE" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read,write,edit", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "run tool chain" });
        const p1 = await rpc.waitForResponse("p1");
        assert(p1.success === true, `prompt failed: ${JSON.stringify(p1)}`);
        await rpc.waitFor((ev) => ev.type === "agent_end", "chain agent_end", 20_000);
        assert(mock.requests.length === 5, `expected 5 LLM turns, got ${mock.requests.length}`);
        assert(readFileSync(join(env.cwd, "chain.txt"), "utf8").includes("HELLO_PARITY"), "file edit did not persist");

        // Verify every tool_execution_end appears strictly before its turn_end and toolResults are attached
        const turnEnds = rpc.transcript.filter((e) => e.type === "turn_end");
        assert(turnEnds.length === 5, `expected 5 turn_end events, got ${turnEnds.length}`);
        for (let i = 0; i < 4; i++) {
          const te = turnEnds[i];
          const trs = (te.toolResults as Array<Record<string, unknown>>) ?? [];
          assert(trs.length === 1, `turn ${i} expected 1 attached toolResult, got ${trs.length}`);
        }
        const firstToolEndIdx = rpc.transcript.findIndex((e) => e.type === "tool_execution_end");
        const firstTurnEndIdx = rpc.transcript.findIndex((e) => e.type === "turn_end");
        assert(firstToolEndIdx >= 0 && firstTurnEndIdx > firstToolEndIdx, "tool_execution_end must precede turn_end");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "4-step tool loop completed with tool events strictly before turn_end and attached toolResults";
    });

    await runScenario("39. multiple tool calls in one assistant message execute and persist in source order", async (env) => {
      const sessPath = join(env.sessionsDir, "multi-tool-order.jsonl");
      mock.setTurns([
        {
          toolCalls: [
            { id: "ord_1", name: "read", arguments: { path: "a.txt" } },
            { id: "ord_2", name: "read", arguments: { path: "b.txt" } },
          ],
        },
        { text: "BOTH_READ" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "read both files" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "multi-tool agent_end");
        const loaded = readSession(sessPath);
        const trs = entriesOfRole(loaded.entries, "toolResult");
        assert(trs.length === 2, `expected 2 toolResults, got ${trs.length}`);
        assert((trs[0].message as Record<string, unknown>).toolCallId === "ord_1", "first toolResult out of order");
        assert((trs[1].message as Record<string, unknown>).toolCallId === "ord_2", "second toolResult out of order");
        const wireMsgs = (mock.requests[1].body.messages as Array<Record<string, unknown>>) ?? [];
        const toolMsgs = wireMsgs.filter((m) => m.role === "tool");
        assert(toolMsgs.length === 2 && toolMsgs[0].tool_call_id === "ord_1" && toolMsgs[1].tool_call_id === "ord_2", `wire tool order mismatch: ${JSON.stringify(toolMsgs)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "multi-tool batch persisted and replayed strictly in assistant source order";
    });

    await runScenario("40. disallowed tool call returns isError=true without executing on disk and loop recovers", async (env) => {
      const sessPath = join(env.sessionsDir, "tool-allowlist.jsonl");
      mock.setTurns([
        { toolCalls: [{ id: "tc_bad", name: "write", arguments: { path: "forbidden.txt", content: "NOPE" } }] },
        { text: "RECOVERED_AFTER_DENY" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "try forbidden write" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "allowlist agent_end");
        assert(!existsSync(join(env.cwd, "forbidden.txt")), "disallowed write tool executed on disk!");
        const loaded = readSession(sessPath);
        const trs = entriesOfRole(loaded.entries, "toolResult");
        assert(trs.length === 1, `expected 1 toolResult, got ${trs.length}`);
        const tm = trs[0].message as Record<string, unknown>;
        assert(tm.isError === true, `expected isError=true, got ${JSON.stringify(tm)}`);
        assert(contentText(tm.content).includes("not found"), `expected 'not found' error, got ${contentText(tm.content)}`);
        const assts = entriesOfRole(loaded.entries, "assistant");
        assert(entryMessageText(assts[assts.length - 1]) === "RECOVERED_AFTER_DENY", "loop did not recover after disallowed tool");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "disallowed tool blocked with isError=true 'not found' and loop recovered on next turn";
    });

    await runScenario("41. length-truncated tool call is never executed on disk", async (env) => {
      const sessPath = join(env.sessionsDir, "trunc-tool.jsonl");
      mock.setTurns([
        {
          toolCalls: [{ id: "tc_trunc", name: "write", arguments: { path: "truncated.txt", content: "SHOULD_NOT_EXIST" } }],
          finishReason: "length",
        },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "write", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "trigger truncated tool" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "trunc agent_end");
        assert(!existsSync(join(env.cwd, "truncated.txt")), "truncated tool call executed on disk!");
        const toolEnds = rpc.transcript.filter((e) => e.type === "tool_execution_end");
        assert(toolEnds.length === 0, `truncated tool should not execute, got ${JSON.stringify(toolEnds)}`);
        const loaded = readSession(sessPath);
        const asst = entriesOfRole(loaded.entries, "assistant")[0];
        assert(asst !== undefined && (asst.message as Record<string, unknown>).stopReason === "length", `expected stopReason=length, got ${JSON.stringify(asst)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "finish_reason=length tool call guarded and never executed on disk";
    });

    await runScenario("42. steering queued during tool loop is delivered after tool result and before follow_up", async (env) => {
      const sessPath = join(env.sessionsDir, "steer-after-tool.jsonl");
      const gate = makeGate();
      mock.setTurns([
        { toolCalls: [{ id: "tc_st", name: "read", arguments: { path: "a.txt" } }] },
        { text: "TOOL_FOLLOW_DONE", hold: gate.hold },
        { text: "MID_TOOL_STEER_REPLY" },
        { text: "AFTER_STEER_FOLLOWUP_REPLY" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "START_TOOL_STEER" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        await rpc.waitFor((ev) => ev.type === "tool_execution_end", "tool end before steer");
        rpc.send({ id: "st1", type: "steer", message: "STEER_AFTER_TOOL" });
        await rpc.waitForResponse("st1");
        rpc.send({ id: "fu1", type: "follow_up", message: "FOLLOWUP_AFTER_TOOL" });
        await rpc.waitForResponse("fu1");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "steer-after-tool end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 4, `expected 4 requests, got ${mock.requests.length}`);
        const req3 = requestMessagesJson(mock.requests[2]);
        assert(req3.includes("ALPHA_FILE_CONTENT") && req3.includes("STEER_AFTER_TOOL") && !req3.includes("FOLLOWUP_AFTER_TOOL"), `req3 wrong order: ${req3.slice(0, 800)}`);
        const req4 = requestMessagesJson(mock.requests[3]);
        assert(req4.includes("MID_TOOL_STEER_REPLY") && req4.includes("FOLLOWUP_AFTER_TOOL"), `req4 wrong order: ${req4.slice(0, 800)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "tool result followed by steer then follow_up delivered in strict order";
    });

    await runScenario("43. set_steering_mode=one-at-a-time delivers two queued steers across separate turns", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "T1", hold: gate.hold },
        { text: "T2_S1" },
        { text: "T3_S2" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "sm", type: "set_steering_mode", mode: "one-at-a-time" });
        assert((await rpc.waitForResponse("sm")).success === true, "set_steering_mode failed");
        rpc.send({ id: "p1", type: "prompt", message: "INIT_ONE" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        await rpc.waitFor((ev) => ev.type === "message_update", "first chunk");
        rpc.send({ id: "s1", type: "steer", message: "STEER_ONE" });
        await rpc.waitForResponse("s1");
        rpc.send({ id: "s2", type: "steer", message: "STEER_TWO" });
        await rpc.waitForResponse("s2");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "one-at-a-time end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 3, `expected 3 requests (1 per steer), got ${mock.requests.length}`);
        const r2 = requestUserTexts(mock.requests[1]);
        const r3 = requestUserTexts(mock.requests[2]);
        assert(r2.includes("STEER_ONE") && !r2.includes("STEER_TWO"), `req2 should only contain STEER_ONE: ${JSON.stringify(r2)}`);
        assert(r3.includes("STEER_TWO"), `req3 should contain STEER_TWO: ${JSON.stringify(r3)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "one-at-a-time steering mode delivered STEER_ONE and STEER_TWO in separate turns";
    });

    await runScenario("44. set_steering_mode=all batches two queued steers into one turn", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "T1", hold: gate.hold },
        { text: "T2_BOTH" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "sm", type: "set_steering_mode", mode: "all" });
        assert((await rpc.waitForResponse("sm")).success === true, "set_steering_mode all failed");
        rpc.send({ id: "p1", type: "prompt", message: "INIT_ALL" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        await rpc.waitFor((ev) => ev.type === "message_update", "first chunk");
        rpc.send({ id: "s1", type: "steer", message: "BATCH_S1" });
        await rpc.waitForResponse("s1");
        rpc.send({ id: "s2", type: "steer", message: "BATCH_S2" });
        await rpc.waitForResponse("s2");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "batch steer end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 2, `expected 2 requests (batched), got ${mock.requests.length}`);
        const r2 = requestUserTexts(mock.requests[1]);
        assert(r2.includes("BATCH_S1") && r2.includes("BATCH_S2"), `req2 missing batched steers: ${JSON.stringify(r2)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "all steering mode batched both queued steers into one turn";
    });

    await runScenario("45. follow_up queue drains only after full multi-turn tool completion", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "CALLING", hold: gate.hold, toolCalls: [{ id: "tc_fu", name: "read", arguments: { path: "a.txt" } }] },
        { text: "TOOL_TURN_DONE" },
        { text: "FOLLOWUP_AFTER_FULL_TOOL_LOOP" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "START_FU_TOOL" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        rpc.send({ id: "fu1", type: "follow_up", message: "WAIT_FOR_COMPLETION" });
        await rpc.waitForResponse("fu1");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "fu tool end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 3, `expected 3 requests, got ${mock.requests.length}`);
        const req2Wire = requestMessagesJson(mock.requests[1]);
        assert(req2Wire.includes("ALPHA_FILE_CONTENT") && !req2Wire.includes("WAIT_FOR_COMPLETION"), `follow_up leaked before tool loop ended: ${req2Wire.slice(0, 700)}`);
        const req3Wire = requestMessagesJson(mock.requests[2]);
        assert(req3Wire.includes("TOOL_TURN_DONE") && req3Wire.includes("WAIT_FOR_COMPLETION"), `follow_up missing after tool loop ended: ${req3Wire.slice(0, 700)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "follow_up waited until after tool call + tool result + final reply";
    });

    await runScenario("46. set_follow_up_mode=all vs one-at-a-time controls batch follow_up delivery", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "T1", hold: gate.hold },
        { text: "T2_BATCH_FU" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "fm", type: "set_follow_up_mode", mode: "all" });
        assert((await rpc.waitForResponse("fm")).success === true, "set_follow_up_mode all failed");
        rpc.send({ id: "p1", type: "prompt", message: "INIT_FU_ALL" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        rpc.send({ id: "f1", type: "follow_up", message: "FU_BATCH_1" });
        await rpc.waitForResponse("f1");
        rpc.send({ id: "f2", type: "follow_up", message: "FU_BATCH_2" });
        await rpc.waitForResponse("f2");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "fu batch end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 2, `expected 2 requests for all follow_up mode, got ${mock.requests.length}`);
        const r2 = requestUserTexts(mock.requests[1]);
        assert(r2.includes("FU_BATCH_1") && r2.includes("FU_BATCH_2"), `req2 missing batched follow_ups: ${JSON.stringify(r2)}`);

        rpc.send({ id: "fmbad", type: "set_follow_up_mode", mode: "bogus" });
        const bad = await rpc.waitForResponse("fmbad");
        assert(bad.success === false, "invalid follow_up mode should fail");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "follow_up_mode=all batched queued follow_ups and rejected invalid mode";
    });

    await runScenario("47. empty prompt is rejected cleanly without issuing LLM request", async (env) => {
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "empty", type: "prompt", message: "" });
        const resp = await rpc.waitForResponse("empty");
        assert(resp.success === false, `empty prompt should fail: ${JSON.stringify(resp)}`);
        assert(mock.requests.length === 0, `empty prompt triggered ${mock.requests.length} LLM requests`);
        rpc.send({ id: "est", type: "steer", message: "" });
        assert((await rpc.waitForResponse("est")).success === false, "empty steer should fail");
        rpc.send({ id: "efu", type: "follow_up", message: "" });
        assert((await rpc.waitForResponse("efu")).success === false, "empty follow_up should fail");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "empty prompt, steer, and follow_up all rejected with zero LLM calls";
    });

    await runScenario("48. RPC abort cancels gated SSE stream cleanly and session remains usable", async (env) => {
      const sessPath = join(env.sessionsDir, "abort-recover.jsonl");
      const gate = makeGate();
      mock.setTurns([
        { text: ["PARTIAL_A", "PARTIAL_B", "PARTIAL_C"], hold: gate.hold },
        { text: "AFTER_ABORT_OK" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "WILL_BE_ABORTED" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        await rpc.waitFor((ev) => ev.type === "message_update", "partial chunk before abort");
        rpc.send({ id: "ab", type: "abort" });
        const ab = await rpc.waitForResponse("ab");
        assert(ab.success === true, `abort failed: ${JSON.stringify(ab)}`);
        gate.release();
        const end1 = await rpc.waitFor((ev) => ev.type === "agent_end", "aborted agent_end", 15_000);
        assert(end1.aborted === true, `expected aborted=true on agent_end, got ${JSON.stringify(end1)}`);
        await rpc.waitFor((ev) => ev.type === "agent_settled", "aborted settled", 10_000);

        rpc.send({ id: "p2", type: "prompt", message: "RECOVER_PROMPT" });
        assert((await rpc.waitForResponse("p2")).success === true, "post-abort prompt failed");
        const end2 = await rpc.waitFor((ev) => ev.type === "agent_end", "recovered agent_end", 15_000);
        assert(end2.aborted === false, `expected aborted=false on recovery, got ${JSON.stringify(end2)}`);
        const loaded = readSession(sessPath);
        const assts = entriesOfRole(loaded.entries, "assistant");
        assert(assts.some((a) => entryMessageText(a) === "AFTER_ABORT_OK"), "recovery assistant reply missing");
        assert(assts.some((a) => (a.message as Record<string, unknown>).stopReason === "aborted"), "aborted assistant entry missing");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "abort terminated gated stream with aborted=true and subsequent prompt recovered";
    });

    await runScenario("49. HTTP 500 error in RPC turn persists stopReason=error and next prompt recovers", async (env) => {
      const sessPath = join(env.sessionsDir, "http-500-recover.jsonl");
      mock.setTurns([
        { httpStatus: 500, httpBody: JSON.stringify({ error: { message: "upstream boom" } }) },
        { text: "NEXT_TURN_OK" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "FAIL_TURN" });
        assert((await rpc.waitForResponse("p1")).success === true, "p1 start failed");
        await rpc.waitFor((ev) => ev.type === "agent_end", "p1 error agent_end", 15_000);
        await rpc.waitFor((ev) => ev.type === "agent_settled", "p1 error settled", 10_000);

        rpc.send({ id: "p2", type: "prompt", message: "RECOVER_TURN" });
        assert((await rpc.waitForResponse("p2")).success === true, "p2 start failed");
        await rpc.waitFor((ev) => ev.type === "agent_end", "p2 recover agent_end", 15_000);
        const loaded = readSession(sessPath);
        const assts = entriesOfRole(loaded.entries, "assistant");
        assert(assts.length === 2, `expected 2 assistant entries, got ${assts.length}`);
        assert((assts[0].message as Record<string, unknown>).stopReason === "error", "first assistant should be error");
        assert(entryMessageText(assts[1]) === "NEXT_TURN_OK", "second assistant should succeed");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "HTTP 500 persisted error stopReason and next RPC turn succeeded cleanly";
    });

    await runScenario("50. get_session_stats accumulates exact token usage and message counts across tool loop", async (env) => {
      const sessPath = join(env.sessionsDir, "stats-accum.jsonl");
      mock.setTurns([
        { toolCalls: [{ id: "tc_st1", name: "read", arguments: { path: "a.txt" } }], usage: { input: 100, output: 20, total: 120 } },
        { text: "STATS_DONE", usage: { input: 150, output: 30, total: 180 } },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "stats test" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "stats agent_end");
        rpc.send({ id: "st", type: "get_session_stats" });
        const st = await rpc.waitForResponse("st");
        assert(st.success === true, `get_session_stats failed: ${JSON.stringify(st)}`);
        const d = st.data as Record<string, unknown>;
        const tokens = d.tokens as Record<string, unknown>;
        assert(tokens.input === 250 && tokens.output === 50 && tokens.total === 300, `usage mismatch: ${JSON.stringify(d)}`);
        assert((d.userMessages as number) === 1 && (d.assistantMessages as number) === 2 && (d.toolResults as number) === 1, `message counts mismatch: ${JSON.stringify(d)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "get_session_stats reported exact 250/50/300 tokens and 1u/2a/1tr counts";
    });

    // ======================================================================
    // Phase 2: Session tree, branching, context editing & boundaries
    // ======================================================================

    await runScenario("51. multiple forks from same parent preserve sibling branches and get_tree graph", async (env) => {
      const sessPath = join(env.sessionsDir, "fork-parent.jsonl");
      mock.setTurns([
        { text: "ROOT_REPLY" },
        { text: "MAIN_BRANCH_REPLY" },
        { text: "FORK_A_REPLY" },
        { text: "FORK_B_REPLY" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "ROOT_Q" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "root end");
        rpc.send({ id: "p2", type: "prompt", message: "MAIN_Q" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "main end");
        const origLoaded = readSession(sessPath);
        const mainUser = entriesOfRole(origLoaded.entries, "user")[1];
        const forkPointId = String(mainUser.id);

        rpc.send({ id: "f1", type: "fork", entryId: forkPointId });
        const f1 = await rpc.waitForResponse("f1");
        assert(f1.success === true, `fork1 failed: ${JSON.stringify(f1)}`);
        rpc.send({ id: "fp1", type: "prompt", message: "FORK_A_Q" });
        await rpc.waitForResponse("fp1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "forkA end");

        rpc.send({ id: "gt", type: "get_tree" });
        const gt = await rpc.waitForResponse("gt");
        assert(gt.success === true, `get_tree failed: ${JSON.stringify(gt)}`);
        assert(JSON.stringify(gt.data).includes("FORK_A_Q"), `get_tree missing fork prompt: ${JSON.stringify(gt.data)}`);

        rpc.send({ id: "sw", type: "switch_session", sessionPath: sessPath });
        assert((await rpc.waitForResponse("sw")).success === true, "switch back failed");
        rpc.send({ id: "f2", type: "fork", entryId: forkPointId });
        assert((await rpc.waitForResponse("f2")).success === true, "fork2 failed");
        rpc.send({ id: "fp2", type: "prompt", message: "FORK_B_Q" });
        await rpc.waitForResponse("fp2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "forkB end");

        // Original session must still contain MAIN_Q untouched without FORK_A_Q or FORK_B_Q
        const origAfter = readSession(sessPath);
        assert(origAfter.raw.includes("MAIN_Q"), "original session lost MAIN_Q");
        assert(!origAfter.raw.includes("FORK_A_Q") && !origAfter.raw.includes("FORK_B_Q"), "fork leaked into original file");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "multiple forks isolated from original session; get_tree reflected active branch";
    });

    await runScenario("52. resuming pre-seeded multi-branch JSONL replays only active leaf branch", async (env) => {
      const sessPath = join(env.sessionsDir, "multi-branch.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "mb-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "SHARED_ROOT" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "ROOT_ANSWER" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "DEAD_SIBLING_SECRET" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e2", timestamp: "t4", message: { role: "user", content: [{ type: "text", text: "ACTIVE_BRANCH_NODE" }], timestamp: 4 } }),
        JSON.stringify({ type: "message", id: "e5", parentId: "e4", timestamp: "t5", message: { role: "assistant", content: [{ type: "text", text: "ACTIVE_REPLY" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 5 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "BRANCH_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "FINAL_Q"]), env);
      assert(res.code === 0, `resume failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("SHARED_ROOT") && wire.includes("ACTIVE_BRANCH_NODE"), `active branch missing on wire: ${wire}`);
      assert(!wire.includes("DEAD_SIBLING_SECRET"), `sibling branch leaked onto wire: ${wire}`);
      return "multi-branch JSONL replayed only root->active leaf, excluding sibling branch";
    });

    await runScenario("53. pre-seeded branch_summary entry injects [Branch Summary] onto wire", async (env) => {
      const sessPath = join(env.sessionsDir, "branch-summary.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "bs-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "ROOT_BS" }], timestamp: 1 } }),
        JSON.stringify({ type: "branch_summary", id: "e2", parentId: "e1", timestamp: "t2", fromId: "dead-1", summary: "ABANDONED_FINDING_XYZ", fromHook: false }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "SAW_BS" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "ASK_BS"]), env);
      assert(res.code === 0, `branch_summary resume failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("[Branch Summary]") && wire.includes("ABANDONED_FINDING_XYZ"), `branch_summary missing on wire: ${wire}`);
      return "branch_summary replayed onto LLM wire with [Branch Summary] marker";
    });

    await runScenario("54. pre-seeded custom_message entry replays custom content onto wire", async (env) => {
      const sessPath = join(env.sessionsDir, "custom-msg.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "cm-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "CM_ROOT" }], timestamp: 1 } }),
        JSON.stringify({ type: "custom_message", id: "e2", parentId: "e1", timestamp: "t2", customType: "ext-note", content: "CUSTOM_MARKER_9911", display: true }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "SAW_CM" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "ASK_CM"]), env);
      assert(res.code === 0, `custom_message resume failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("CUSTOM_MARKER_9911"), `custom_message missing on wire: ${wire}`);
      return "custom_message replayed onto LLM wire";
    });

    await runScenario("55. context_edit replacement rewrites target message on wire while preserving raw JSONL", async (env) => {
      const sessPath = join(env.sessionsDir, "ctx-edit-replace.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ce-rep", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "ORIGINAL_UNEDITED_TEXT" }], timestamp: 1 } }),
        JSON.stringify({ type: "context_edit", id: "e2", parentId: "e1", timestamp: "t2", targetId: "e1", replacement: { content: "REPLACED_EDITED_TEXT" } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "EDITED_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "FOLLOW_EDIT"]), env);
      assert(res.code === 0, `context_edit replace failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("REPLACED_EDITED_TEXT"), `replacement missing on wire: ${wire}`);
      assert(!wire.includes("ORIGINAL_UNEDITED_TEXT"), `original leaked onto wire: ${wire}`);
      assert(readFileSync(sessPath, "utf8").includes("ORIGINAL_UNEDITED_TEXT"), "raw JSONL lost original entry");
      return "context_edit replaced message on wire while leaving original JSONL intact";
    });

    await runScenario("56. context_edit null replacement omits target message from wire", async (env) => {
      const sessPath = join(env.sessionsDir, "ctx-edit-omit.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ce-omit", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "OMIT_ME_SECRET" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "user", content: [{ type: "text", text: "KEEP_ME_VISIBLE" }], timestamp: 2 } }),
        JSON.stringify({ type: "context_edit", id: "e3", parentId: "e2", timestamp: "t3", targetId: "e1", replacement: null }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "OMIT_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "AFTER_OMIT"]), env);
      assert(res.code === 0, `context_edit omit failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(!wire.includes("OMIT_ME_SECRET"), `omitted entry leaked onto wire: ${wire}`);
      assert(wire.includes("KEEP_ME_VISIBLE"), `kept entry missing on wire: ${wire}`);
      return "context_edit null replacement omitted target entry from LLM wire";
    });

    await runScenario("57. bashExecution entry replays on wire unless excludeFromContext=true", async (env) => {
      const sessPath = join(env.sessionsDir, "bash-excl.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "bx-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "bashExecution", command: "echo inc", output: "INCLUDED_BASH_OUT", exitCode: 0, cancelled: false, truncated: false } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "bashExecution", command: "echo exc", output: "EXCLUDED_BASH_OUT", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "BX_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "CHECK_BASH"]), env);
      assert(res.code === 0, `bashExecution resume failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("INCLUDED_BASH_OUT"), `included bashExecution missing on wire: ${wire}`);
      assert(!wire.includes("EXCLUDED_BASH_OUT"), `excluded bashExecution leaked onto wire: ${wire}`);
      return "bashExecution honored excludeFromContext on live wire replay";
    });

    await runScenario("58. pre-seeded label entries persist in get_entries and get_tree across reopen", async (env) => {
      const sessPath = join(env.sessionsDir, "labels.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "lb-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "LABELED_TURN" }], timestamp: 1 } }),
        JSON.stringify({ type: "label", id: "e2", parentId: "e1", timestamp: "t2", targetId: "e1", label: "bookmark-alpha" }),
        JSON.stringify({ type: "label", id: "e3", parentId: "e2", timestamp: "t3", targetId: "e1", label: "bookmark-final" }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "ge", type: "get_entries" });
        const ge = await rpc.waitForResponse("ge");
        assert(ge.success === true, `get_entries failed: ${JSON.stringify(ge)}`);
        assert(JSON.stringify(ge.data).includes("bookmark-final"), `latest label missing in get_entries: ${JSON.stringify(ge.data)}`);
        rpc.send({ id: "gt", type: "get_tree" });
        const gt = await rpc.waitForResponse("gt");
        assert(gt.success === true, `get_tree failed: ${JSON.stringify(gt)}`);
        assert(JSON.stringify(gt.data).includes("bookmark-final"), `latest label missing in get_tree: ${JSON.stringify(gt.data)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "label entries preserved across reopen in get_entries and get_tree";
    });

    await runScenario("59. set_model persists model_change in JSONL and restores model on reopen", async (env) => {
      const sessPath = join(env.sessionsDir, "model-persist.jsonl");
      mock.setTurns([{ text: "M1" }, { text: "M2" }]);
      const rpc1 = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc1.send({ id: "p1", type: "prompt", message: "first model" });
        await rpc1.waitForResponse("p1");
        await rpc1.waitFor((ev) => ev.type === "agent_end", "m1 end");
        rpc1.send({ id: "sm", type: "set_model", provider: "s9-oai", modelId: "alt-model" });
        const sm = await rpc1.waitForResponse("sm");
        assert(sm.success === true, `set_model failed: ${JSON.stringify(sm)}`);
        rpc1.send({ id: "p2", type: "prompt", message: "second model" });
        await rpc1.waitForResponse("p2");
        await rpc1.waitFor((ev) => ev.type === "agent_end", "m2 end");
        assert(mock.requests[1].body.model === "alt-model", `req2 model=${String(mock.requests[1].body.model)}`);
      } finally {
        const code = await rpc1.close();
        assert(code === 0, `rpc1 exit ${code}: ${rpc1.stderr}`);
      }
      const loaded = readSession(sessPath);
      const mcs = loaded.entries.filter((e) => e.type === "model_change");
      const mc = mcs[mcs.length - 1];
      assert(mc !== undefined && mc.modelId === "alt-model", `model_change not persisted: ${JSON.stringify(loaded.entries)}`);
      const rpc2 = new RpcClient(bin, [...COMMON_FLAGS, ...noTools(), "--mode", "rpc", "--session", sessPath], env);
      try {
        rpc2.send({ id: "st", type: "get_state" });
        const st = await rpc2.waitForResponse("st");
        const model = ((st.data as Record<string, unknown>).model as Record<string, unknown>) ?? {};
        assert(model.id === "alt-model", `model not restored on reopen: ${JSON.stringify(st.data)}`);
      } finally {
        const code = await rpc2.close();
        assert(code === 0, `rpc2 exit ${code}: ${rpc2.stderr}`);
      }
      return "set_model recorded model_change, switched wire model, and restored on reopen";
    });

    await runScenario("60. cycle_model and cycle_thinking_level update state and persist entries", async (env) => {
      const sessPath = join(env.sessionsDir, "cycle-state.jsonl");
      mock.setTurns([{ text: "CYCLED" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "seed session" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "seed end");
        rpc.send({ id: "cm", type: "cycle_model" });
        const cm = await rpc.waitForResponse("cm");
        assert(cm.success === true, `cycle_model failed: ${JSON.stringify(cm)}`);
        rpc.send({ id: "ct", type: "cycle_thinking_level" });
        const ct = await rpc.waitForResponse("ct");
        assert(ct.success === true, `cycle_thinking_level failed: ${JSON.stringify(ct)}`);
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const sd = st.data as Record<string, unknown>;
        assert(sd.thinkingLevel !== undefined, `missing thinkingLevel in get_state: ${JSON.stringify(sd)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "cycle_model and cycle_thinking_level succeeded and updated session state";
    });

    await runScenario("61. RPC bash executes command, emits update, persists output, and replays on next prompt", async (env) => {
      const sessPath = join(env.sessionsDir, "rpc-bash.jsonl");
      mock.setTurns([{ text: "BASE_REPLY" }, { text: "SAW_BASH" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "start session" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "base end");
        rpc.send({ id: "b1", type: "bash", command: "echo RPC_BASH_TOKEN_42" });
        const b1 = await rpc.waitForResponse("b1");
        assert(b1.success === true, `rpc bash failed: ${JSON.stringify(b1)}`);
        const bd = b1.data as Record<string, unknown>;
        assert(String(bd.output ?? "").includes("RPC_BASH_TOKEN_42") && bd.exitCode === 0, `bash data mismatch: ${JSON.stringify(bd)}`);
        assert(rpc.transcript.some((e) => e.type === "bash_execution_update"), "missing bash_execution_update event");
        rpc.send({ id: "p2", type: "prompt", message: "what did bash print?" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "after bash end");
        const wire = requestMessagesJson(mock.requests[1]);
        assert(wire.includes("RPC_BASH_TOKEN_42"), `bash output missing from wire: ${wire}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "RPC bash executed, streamed update, persisted, and replayed on wire";
    });

    await runScenario("62. RPC export_html writes valid standalone XSS-safe HTML viewer", async (env) => {
      const sessPath = join(env.sessionsDir, "export-html.jsonl");
      const outHtml = join(env.root, "session-export.html");
      mock.setTurns([{ text: "SAFE_REPLY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "<script>alert(1)</script> XSS_CHECK" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "export end");
        rpc.send({ id: "ex", type: "export_html", outputPath: outHtml });
        const ex = await rpc.waitForResponse("ex");
        assert(ex.success === true, `export_html failed: ${JSON.stringify(ex)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      assert(existsSync(outHtml), "export_html did not create output file");
      const html = readFileSync(outHtml, "utf8");
      assert(html.includes("<!DOCTYPE html") && html.includes("XSS_CHECK"), "HTML missing doctype or message");
      assert(!html.includes("<script>alert(1)</script>"), "HTML leaked unescaped <script> tag!");
      return "export_html produced standalone HTML with XSS payload escaped";
    });

    await runScenario("63. resuming JSONL missing trailing newline repairs via O_APPEND and keeps prior entries", async (env) => {
      const sessPath = join(env.sessionsDir, "no-trailing-nl.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "nl-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "NO_NL_PRIOR" }], timestamp: 1 } }),
      ];
      // Intentionally omit trailing newline!
      writeFileSync(sessPath, lines.join("\n"), "utf8");
      mock.setTurns([{ text: "NL_REPAIRED_REPLY" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "AFTER_NL_REPAIR"]), env);
      assert(res.code === 0, `no-newline resume failed: ${res.stderr}`);
      const loaded = readSession(sessPath);
      assert(loaded.raw.endsWith("\n"), "repaired file missing trailing newline");
      assert(loaded.entries.length === 3, `expected 3 entries after append, got ${loaded.entries.length}`);
      assert(loaded.entries[0].id === "e1" && entryMessageText(loaded.entries[0]) === "NO_NL_PRIOR", "prior entry corrupted");
      assert(loaded.entries[1].parentId === "e1", "parentId chain broken after newline repair");
      return "missing trailing newline repaired via O_APPEND; subsequent entries chained cleanly";
    });

    // ======================================================================
    // Phase 2: Compaction deep edge cases
    // ======================================================================

    await runScenario("64. RPC compact with keepTail=0 fails with NothingToCompact and never persists empty firstKeptEntryId", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-kt0.jsonl");
      mock.setTurns([
        { text: "r1" },
        { text: "r2" },
        { text: "r3" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `kt0-turn-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `kt0 p${i}`);
        }
        rpc.send({ id: "c0", type: "compact", keepTail: 0 });
        const c0 = await rpc.waitForResponse("c0");
        assert(c0.success === false, `keepTail=0 should fail with NothingToCompact, got ${JSON.stringify(c0)}`);
        assert(String(c0.error ?? "").toLowerCase().includes("nothing to compact"), `unexpected error: ${JSON.stringify(c0)}`);
        const loaded = readSession(sessPath);
        assert(!loaded.entries.some((e) => e.type === "compaction"), "compaction entry should not be persisted for keepTail=0");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "keepTail=0 rejected cleanly with NothingToCompact and zero empty firstKeptEntryId entries";
    });

    await runScenario("65. compaction on oversized single turn fails cleanly with NothingToCompact", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-oversized.jsonl");
      mock.setTurns([{ text: "BIG_REPLY ".repeat(500) }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "BIG_PROMPT ".repeat(500) });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "oversized end");
        rpc.send({ id: "cmp", type: "compact" });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === false, `oversized single turn should fail compact: ${JSON.stringify(cmp)}`);
        assert(mock.requests.length === 1, "oversized single turn should not call summarizer LLM");
        const loaded = readSession(sessPath);
        assert(!loaded.entries.some((e) => e.type === "compaction"), "unexpected compaction entry");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "oversized single turn rejected compaction without calling LLM or mutating JSONL";
    });

    await runScenario("66. sequential second compaction accumulates prior summary in summarizer prompt", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-double.jsonl");
      mock.setTurns([
        { text: "r1" },
        { text: "r2" },
        { text: "r3" },
        { text: "SUMMARY_WAVE_ONE" },
        { text: "r4" },
        { text: "r5" },
        { text: "SUMMARY_WAVE_TWO" },
        { text: "AFTER_DOUBLE" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `wave1-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `w1 p${i}`);
        }
        rpc.send({ id: "c1", type: "compact", keepTail: 2 });
        assert((await rpc.waitForResponse("c1")).success === true, "first compact failed");
        for (let i = 4; i <= 5; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `wave2-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `w2 p${i}`);
        }
        rpc.send({ id: "c2", type: "compact", keepTail: 2 });
        const c2 = await rpc.waitForResponse("c2");
        assert(c2.success === true, `second compact failed: ${JSON.stringify(c2)}`);
        const secondSummaryReq = mock.requests[6].rawBody;
        assert(secondSummaryReq.includes("SUMMARY_WAVE_ONE"), `second summarizer did not receive prior summary: ${secondSummaryReq.slice(0, 800)}`);
        rpc.send({ id: "pf", type: "prompt", message: "final after double compact" });
        await rpc.waitForResponse("pf");
        await rpc.waitFor((ev) => ev.type === "agent_end", "after double end");
        const wire = requestMessagesJson(mock.requests[7]);
        assert(wire.includes("SUMMARY_WAVE_TWO"), `final wire missing second summary: ${wire}`);
        assert(!wire.includes("SUMMARY_WAVE_ONE"), `final wire leaked superseded first summary: ${wire}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "second compaction accumulated prior summary and superseded it on subsequent wire replay";
    });

    await runScenario("67. compaction LLM HTTP 500 rejects compaction and persists zero compaction entries", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-500.jsonl");
      mock.setTurns([
        { text: "alpha-reply" },
        { text: "beta-reply" },
        { text: "gamma-reply" },
        { httpStatus: 500, httpBody: JSON.stringify({ error: { message: "summarizer down" } }) },
        { text: "POST_FAIL_OK" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `fb-turn-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `fb p${i}`);
        }
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === false, `HTTP 500 compaction should fail instead of persisting extractive fallback: ${JSON.stringify(cmp)}`);
        assert(String(cmp.error ?? "").toLowerCase().includes("summarization failed"), `unexpected error: ${JSON.stringify(cmp)}`);
        const loaded = readSession(sessPath);
        assert(loaded.entries.filter((e) => e.type === "compaction").length === 0, "compaction entry should not be persisted on HTTP 500");
        rpc.send({ id: "p4", type: "prompt", message: "after failed compact" });
        await rpc.waitForResponse("p4");
        await rpc.waitFor((ev) => ev.type === "agent_end", "post failed compact end");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction HTTP 500 rejected cleanly with 0 compaction entries persisted and session stayed usable";
    });

    await runScenario("68. compaction LLM empty content rejects compaction and persists zero compaction entries", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-empty-llm.jsonl");
      mock.setTurns([
        { text: "empty-llm-a" },
        { text: "empty-llm-b" },
        { text: "empty-llm-c" },
        { text: "" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `emp-turn-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `emp p${i}`);
        }
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === false, `empty LLM compact should fail instead of persisting extractive fallback: ${JSON.stringify(cmp)}`);
        assert(String(cmp.error ?? "").toLowerCase().includes("empty"), `unexpected error: ${JSON.stringify(cmp)}`);
        const loaded = readSession(sessPath);
        assert(loaded.entries.filter((e) => e.type === "compaction").length === 0, "compaction entry should not be persisted on empty summary");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "empty compaction LLM response rejected cleanly with 0 compaction entries persisted";
    });

    await runScenario("69. compaction skips trailing metadata-only entries to anchor at a real message boundary", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-meta-tail.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "mt-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "OLD_MSG" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "KEPT_REAL_MSG" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "thinking_level_change", id: "e3", parentId: "e2", timestamp: "t3", thinkingLevel: "high" }),
        JSON.stringify({ type: "session_info", id: "e4", parentId: "e3", timestamp: "t4", name: "meta-tail-session" }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "META_SAFE_SUMMARY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `meta-tail compact failed: ${JSON.stringify(cmp)}`);
        const cd = cmp.data as Record<string, unknown>;
        assert(cd.firstKeptEntryId === "e2", `expected firstKeptEntryId=e2, got ${String(cd.firstKeptEntryId)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction walked past trailing metadata entries and anchored firstKeptEntryId at e2";
    });

    await runScenario("70. overflow compaction on tiny session emits terminal failure event and stops at 1 request", async (env) => {
      const sessPath = join(env.sessionsDir, "overflow-tiny-fail.jsonl");
      mock.setTurns([
        {
          httpStatus: 400,
          httpBody: JSON.stringify({ error: { message: "maximum context length exceeded: reduce the length of the messages", type: "invalid_request_error" } }),
        },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "tiny overflow" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "tiny overflow end", 15_000);
        assert(mock.requests.length === 1, `should not retry after failed overflow compaction, got ${mock.requests.length}`);
        const compEnds = rpc.transcript.filter((e) => e.type === "compaction_end");
        assert(compEnds.length === 1, `expected terminal compaction_end failure, got ${JSON.stringify(compEnds)}`);
        assert(String(compEnds[0].errorMessage ?? "").startsWith("Context overflow recovery failed:"), `unexpected failure summary: ${JSON.stringify(compEnds[0])}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "failed overflow compaction emitted terminal CompactionEnd failure and stopped at 1 request";
    });

    await runScenario("71. self-referencing retain-none compaction boundary replays only summary and later entries", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-retain-none.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "rn-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "DROPPED_PRE_RETAIN_NONE" }], timestamp: 1 } }),
        JSON.stringify({ type: "compaction", id: "e2", parentId: "e1", timestamp: "t2", summary: "RETAIN_NONE_SUM", firstKeptEntryId: "e2", tokensBefore: 500 }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "POST_RETAIN_NONE" }], timestamp: 3 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "RN_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "FINAL_RN"]), env);
      assert(res.code === 0, `retain-none resume failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("RETAIN_NONE_SUM") && wire.includes("POST_RETAIN_NONE"), `missing summary/post entry: ${wire}`);
      assert(!wire.includes("DROPPED_PRE_RETAIN_NONE"), `pre-compaction entry leaked on wire: ${wire}`);
      return "self-referencing retain-none compaction boundary replayed only summary and post entries";
    });

    await runScenario("72. /compact custom instructions preserve quotes and punctuation on summarizer wire", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-custom-json.jsonl");
      mock.setTurns([
        { text: "r1" },
        { text: "r2" },
        { text: "r3" },
        { text: "QUOTED_FOCUS_SUMMARY" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `q-turn-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `q p${i}`);
        }
        rpc.send({ id: "slash", type: "prompt", message: '/compact keep "API v2" errors & exit-code: 1' });
        assert((await rpc.waitForResponse("slash")).success === true, "/compact with quotes failed");
        await rpc.waitFor((e) => e.type === "compaction_end" && (e.result as RpcRow | undefined)?.summary === "QUOTED_FOCUS_SUMMARY", "quoted compact end");
        const wireBody = requestMessagesJson(mock.requests[3]);
        assert(wireBody.includes('keep \\"API v2\\" errors & exit-code: 1') || wireBody.includes('keep "API v2" errors & exit-code: 1'), `custom instructions mangled: ${wireBody.slice(0, 800)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "/compact custom instructions with quotes/punctuation preserved cleanly on wire";
    });

    await runScenario("73. compaction LLM finish_reason=length rejects truncated summary and persists zero compaction entries (#7048)", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-length-7048.jsonl");
      mock.setTurns([
        { text: "len-a" },
        { text: "len-b" },
        { text: "len-c" },
        { text: "partial summar", finishReason: "length" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        for (let i = 1; i <= 3; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `len-turn-${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `len p${i}`);
        }
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === false, `length-limited compaction should fail (#7048): ${JSON.stringify(cmp)}`);
        assert(String(cmp.error ?? "").includes("generation hit the token cap"), `unexpected error: ${JSON.stringify(cmp)}`);
        const loaded = readSession(sessPath);
        assert(loaded.entries.filter((e) => e.type === "compaction").length === 0, "truncated summary must not persist compaction entry");
        assert(!readFileSync(sessPath, "utf8").includes("partial summar"), "partial summary text leaked into session JSONL");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "finish_reason=length compaction rejected with token-cap error and 0 persisted compaction entries";
    });

    // ======================================================================
    // Phase 3: Steering/Follow-up, Export XSS, Compaction, Tree & Session Lifecycle
    // ======================================================================

    await runScenario("74. steering queued during multi-tool batch delivers after both sequential tools complete (Pi 1.12.0)", async (env) => {
      const sessPath = join(env.sessionsDir, "steer-multi-tool.jsonl");
      const gate = makeGate();
      mock.setTurns([
        {
          hold: gate.hold,
          toolCalls: [
            { id: "tc_m1", name: "read", arguments: { path: "a.txt" } },
            { id: "tc_m2", name: "read", arguments: { path: "b.txt" } },
          ],
        },
        { text: "AFTER_MULTI_TOOL_AND_STEER" },
      ]);
      writeFileSync(join(env.cwd, "b.txt"), "BETA_FILE_CONTENT\n", "utf8");
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "RUN_TWO_TOOLS" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        rpc.send({ id: "st", type: "steer", message: "STEER_DURING_BATCH" });
        await rpc.waitForResponse("st");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "multi-tool steer end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
        const req2 = requestMessagesJson(mock.requests[1]);
        assert(req2.includes("ALPHA_FILE_CONTENT") && req2.includes("BETA_FILE_CONTENT"), `expected both tool results in req2: ${req2.slice(0, 900)}`);
        assert(req2.includes("STEER_DURING_BATCH"), `steering missing from req2: ${req2.slice(0, 900)}`);
        const toolEnds = rpc.transcript.filter((e) => e.type === "tool_execution_end");
        assert(toolEnds.length === 2, `expected 2 tool_execution_end events, got ${toolEnds.length}`);
        const toolEnd1Idx = rpc.transcript.findIndex((e) => e.type === "tool_execution_end" && e.toolCallId === "tc_m1");
        const toolEnd2Idx = rpc.transcript.findIndex((e) => e.type === "tool_execution_end" && e.toolCallId === "tc_m2");
        const toolMsg1Idx = rpc.transcript.findIndex((e) => {
          const msg = e.message as Record<string, unknown> | undefined;
          return e.type === "message_start" && msg?.role === "toolResult" && msg?.toolCallId === "tc_m1";
        });
        const toolMsg2Idx = rpc.transcript.findIndex((e) => {
          const msg = e.message as Record<string, unknown> | undefined;
          return e.type === "message_start" && msg?.role === "toolResult" && msg?.toolCallId === "tc_m2";
        });
        const steerMsgIdx = rpc.transcript.findIndex((e) => {
          const msg = e.message as Record<string, unknown> | undefined;
          return e.type === "message_start" && msg?.role === "user" && JSON.stringify(msg?.content ?? "").includes("STEER_DURING_BATCH");
        });
        assert(toolEnd1Idx >= 0 && toolEnd2Idx >= 0, `missing tool_execution_end IDs: ${toolEnd1Idx}, ${toolEnd2Idx}`);
        assert(toolEnd1Idx < toolEnd2Idx, `expected tc_m1 end before tc_m2 end: ${toolEnd1Idx}, ${toolEnd2Idx}`);
        assert(rpc.transcript[toolEnd1Idx].isError === false && rpc.transcript[toolEnd2Idx].isError === false, "expected both tool executions to succeed");
        assert(toolMsg1Idx >= 0 && toolMsg2Idx >= 0, `missing toolResult message_start events: ${toolMsg1Idx}, ${toolMsg2Idx}`);
        assert(steerMsgIdx >= 0, `missing steering user message_start event in transcript`);
        assert(toolEnd1Idx < steerMsgIdx && toolEnd2Idx < steerMsgIdx, `both tool_execution_end events must precede steer message: ${toolEnd1Idx}, ${toolEnd2Idx}, ${steerMsgIdx}`);
        assert(toolMsg1Idx < steerMsgIdx && toolMsg2Idx < steerMsgIdx, `both toolResult message_start events must precede steer message: ${toolMsg1Idx}, ${toolMsg2Idx}, ${steerMsgIdx}`);
      } finally {
        gate.release();
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "both tools executed in order before steering injected on next turn";
    });

    await runScenario("75. set_follow_up_mode=one-at-a-time delivers two queued follow-ups in separate turns", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "T1_INIT", hold: gate.hold },
        { text: "T2_FU1" },
        { text: "T3_FU2" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "fm", type: "set_follow_up_mode", mode: "one-at-a-time" });
        assert((await rpc.waitForResponse("fm")).success === true, "set_follow_up_mode one-at-a-time failed");
        rpc.send({ id: "p1", type: "prompt", message: "INIT_FU_ONE" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        rpc.send({ id: "f1", type: "follow_up", message: "FU_ONE_FIRST" });
        await rpc.waitForResponse("f1");
        rpc.send({ id: "f2", type: "follow_up", message: "FU_ONE_SECOND" });
        await rpc.waitForResponse("f2");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "fu one-at-a-time end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 3, `expected 3 requests (1 per follow_up), got ${mock.requests.length}`);
        const r2 = requestUserTexts(mock.requests[1]);
        const r3 = requestUserTexts(mock.requests[2]);
        assert(r2.includes("FU_ONE_FIRST") && !r2.includes("FU_ONE_SECOND"), `req2 should only deliver FU_ONE_FIRST: ${JSON.stringify(r2)}`);
        assert(r3.includes("FU_ONE_SECOND"), `req3 should deliver FU_ONE_SECOND: ${JSON.stringify(r3)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "follow_up_mode=one-at-a-time delivered queued follow-ups strictly one per turn";
    });

    await runScenario("76. switching set_follow_up_mode from all back to one-at-a-time takes effect live", async (env) => {
      const gate1 = makeGate();
      const gate2 = makeGate();
      mock.setTurns([
        { text: "P1", hold: gate1.hold },
        { text: "P1_BATCH" },
        { text: "P2", hold: gate2.hold },
        { text: "P2_ONE" },
        { text: "P2_TWO" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "fm1", type: "set_follow_up_mode", mode: "all" });
        assert((await rpc.waitForResponse("fm1")).success === true, "set all failed");
        rpc.send({ id: "p1", type: "prompt", message: "RUN1" });
        await rpc.waitForResponse("p1");
        await gate1.entered;
        rpc.send({ id: "a1", type: "follow_up", message: "ALL_A" });
        await rpc.waitForResponse("a1");
        rpc.send({ id: "a2", type: "follow_up", message: "ALL_B" });
        await rpc.waitForResponse("a2");
        const done1 = rpc.waitFor((ev) => ev.type === "agent_end", "run1 end", 20_000);
        gate1.release();
        await done1;
        assert(mock.requests.length === 2, `expected 2 requests for all mode, got ${mock.requests.length}`);

        rpc.send({ id: "fm2", type: "set_follow_up_mode", mode: "one-at-a-time" });
        assert((await rpc.waitForResponse("fm2")).success === true, "set one-at-a-time failed");
        rpc.send({ id: "p2", type: "prompt", message: "RUN2" });
        await rpc.waitForResponse("p2");
        await gate2.entered;
        rpc.send({ id: "o1", type: "follow_up", message: "ONE_A" });
        await rpc.waitForResponse("o1");
        rpc.send({ id: "o2", type: "follow_up", message: "ONE_B" });
        await rpc.waitForResponse("o2");
        const done2 = rpc.waitFor((ev) => ev.type === "agent_end" && rpc.transcript.filter((e) => e.type === "agent_end").length >= 2, "run2 end", 20_000);
        gate2.release();
        await done2;
        assert(mock.requests.length === 5, `expected 5 total requests after mode switch, got ${mock.requests.length}`);
        const r4 = requestUserTexts(mock.requests[3]);
        assert(r4.includes("ONE_A") && !r4.includes("ONE_B"), `req4 should contain only ONE_A: ${JSON.stringify(r4)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "switched follow_up_mode from all (batched) to one-at-a-time (split across turns)";
    });

    await runScenario("77. set_steering_mode rejects invalid mode cleanly", async (env) => {
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "bad", type: "set_steering_mode", mode: "invalid-mode" });
        const resp = await rpc.waitForResponse("bad");
        assert(resp.success === false, `expected error for invalid steering mode, got ${JSON.stringify(resp)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "invalid steering mode rejected with success=false";
    });

    await runScenario("78. clear_queue drains pending steering and follow_up messages and returns both", async (env) => {
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "s1", type: "steer", message: "QUEUED_STEER" });
        assert((await rpc.waitForResponse("s1")).success === true, "steer queue failed");
        rpc.send({ id: "f1", type: "follow_up", message: "QUEUED_FU" });
        assert((await rpc.waitForResponse("f1")).success === true, "follow_up queue failed");
        rpc.send({ id: "cq", type: "clear_queue" });
        const cq = await rpc.waitForResponse("cq");
        assert(cq.success === true, `clear_queue failed: ${JSON.stringify(cq)}`);
        const data = cq.data as { steering?: string[]; followUp?: string[] };
        assert(JSON.stringify(data.steering) === JSON.stringify(["QUEUED_STEER"]), `unexpected steering: ${JSON.stringify(data)}`);
        assert(JSON.stringify(data.followUp) === JSON.stringify(["QUEUED_FU"]), `unexpected followUp: ${JSON.stringify(data)}`);
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        assert(((st.data as Record<string, unknown>).pendingMessageCount) === 0, `pendingMessageCount should be 0: ${JSON.stringify(st)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "clear_queue returned drained steering/followUp arrays and reset pendingMessageCount=0";
    });

    await runScenario("79. get_state while streaming reports live pendingMessageCount for queued steer and follow_up", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "STREAMING_NOW", hold: gate.hold },
        { text: "STEER_DONE" },
        { text: "FU_DONE" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "p1", type: "prompt", message: "START_LIVE_COUNT" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        rpc.send({ id: "s1", type: "steer", message: "COUNT_STEER" });
        await rpc.waitForResponse("s1");
        rpc.send({ id: "f1", type: "follow_up", message: "COUNT_FU" });
        await rpc.waitForResponse("f1");
        rpc.send({ id: "gs", type: "get_state" });
        const gs = await rpc.waitForResponse("gs");
        const data = gs.data as Record<string, unknown>;
        assert(data.isStreaming === true, `expected isStreaming=true, got ${JSON.stringify(data)}`);
        assert(data.pendingMessageCount === 2, `expected pendingMessageCount=2, got ${JSON.stringify(data)}`);
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "live count end", 20_000);
        gate.release();
        await done;
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "get_state reported isStreaming=true and pendingMessageCount=2 mid-stream";
    });

    await runScenario("80. steering one-at-a-time drains all steers before delivering queued follow_up", async (env) => {
      const gate = makeGate();
      mock.setTurns([
        { text: "T0", hold: gate.hold },
        { text: "T1_S1" },
        { text: "T2_S2" },
        { text: "T3_FU" },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "sm", type: "set_steering_mode", mode: "one-at-a-time" });
        assert((await rpc.waitForResponse("sm")).success === true, "set steering mode failed");
        rpc.send({ id: "p1", type: "prompt", message: "ORDER_ROOT" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        rpc.send({ id: "f1", type: "follow_up", message: "ORDER_FU" });
        await rpc.waitForResponse("f1");
        rpc.send({ id: "s1", type: "steer", message: "ORDER_S1" });
        await rpc.waitForResponse("s1");
        rpc.send({ id: "s2", type: "steer", message: "ORDER_S2" });
        await rpc.waitForResponse("s2");
        const done = rpc.waitFor((ev) => ev.type === "agent_end", "order end", 20_000);
        gate.release();
        await done;
        assert(mock.requests.length === 4, `expected 4 requests, got ${mock.requests.length}`);
        const r2 = requestUserTexts(mock.requests[1]);
        const r3 = requestUserTexts(mock.requests[2]);
        const r4 = requestUserTexts(mock.requests[3]);
        assert(r2.includes("ORDER_S1") && !r2.includes("ORDER_S2") && !r2.includes("ORDER_FU"), `req2 bad: ${JSON.stringify(r2)}`);
        assert(r3.includes("ORDER_S2") && !r3.includes("ORDER_FU"), `req3 bad: ${JSON.stringify(r3)}`);
        assert(r4.includes("ORDER_FU"), `req4 bad: ${JSON.stringify(r4)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "delivered ORDER_S1 -> ORDER_S2 -> ORDER_FU in strict separate turns";
    });

    await runScenario("81. export_html escapes XSS across title, user, assistant markdown, tool args, and tool output", async (env) => {
      const sessPath = join(env.sessionsDir, "export-xss-full.jsonl");
      const outHtml = join(env.root, "xss-full.html");
      mock.setTurns([
        {
          toolCalls: [{ id: "tc_x", name: "read", arguments: { path: "</script><svg onload=alert('arg')>" } }],
        },
        {
          text: "See [evil](javascript:alert('link')) and [attr](https://example.com/\" onclick=\"alert('attr')) and <script>alert('asst')</script>",
        },
      ]);
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc", "--session", sessPath]),
        env,
      );
      try {
        rpc.send({ id: "nm", type: "set_session_name", name: "</title><script>alert('title')</script>" });
        assert((await rpc.waitForResponse("nm")).success === true, "set_session_name failed");
        rpc.send({ id: "p1", type: "prompt", message: "<img src=x onerror=alert('user')> XSS_FULL_CHECK" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "xss full end", 20_000);
        rpc.send({ id: "ex", type: "export_html", outputPath: outHtml });
        const ex = await rpc.waitForResponse("ex");
        assert(ex.success === true, `export_html failed: ${JSON.stringify(ex)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      const html = readFileSync(outHtml, "utf8");
      assert(html.includes("XSS_FULL_CHECK"), "missing content marker");
      assert(!html.includes("<script>alert("), "leaked raw <script>alert(");
      assert(!html.includes("<img src=x onerror="), "leaked raw img onerror");
      assert(!html.includes("<svg onload="), "leaked raw svg onload");
      assert(!html.includes("href=\"javascript:"), "leaked javascript: href");
      assert(!html.includes("\" onclick=\"alert('attr')\""), "leaked onclick attribute breakout");
      assert(!html.includes("</title><script>"), "leaked title breakout");
      return "export_html neutralized XSS payloads across title, messages, markdown links, and tool args";
    });

    await runScenario("82. export_html renders and escapes custom_message, branch_summary, and bashExecution entries", async (env) => {
      const sessPath = join(env.sessionsDir, "export-extra-types.jsonl");
      const outHtml = join(env.root, "extra-types.html");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ex-extra", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "HELLO" }], timestamp: 1 } }),
        JSON.stringify({ type: "custom_message", id: "e2", parentId: "e1", timestamp: "t2", customType: "note", content: "</script><script>alert('cm')</script> CM_BODY", display: true }),
        JSON.stringify({ type: "branch_summary", id: "e3", parentId: "e2", timestamp: "t3", fromId: "old", summary: "<img src=x onerror=alert('bs')> BS_BODY" }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "bashExecution", command: "echo hi", output: "<script>alert('bash')</script> BASH_BODY", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: false } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "ex", type: "export_html", outputPath: outHtml });
        assert((await rpc.waitForResponse("ex")).success === true, "export_html failed");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      const html = readFileSync(outHtml, "utf8");
      const bodyOnly = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
      assert(bodyOnly.includes("custom-message"), "missing rendered .custom-message HTML markup outside <script>");
      assert(bodyOnly.includes("bash-execution"), "missing rendered .bash-execution HTML markup outside <script>");
      assert(bodyOnly.includes("Custom: note"), "missing rendered CustomMessage header outside <script>");
      assert(bodyOnly.includes("Branch Summary"), "missing rendered BranchSummary header outside <script>");
      assert(bodyOnly.includes("Bash: echo hi"), "missing rendered BashExecution header outside <script>");
      assert(bodyOnly.includes("CM_BODY") && bodyOnly.includes("BS_BODY") && bodyOnly.includes("BASH_BODY"), "missing rendered extra entry bodies outside <script>");
      assert(!bodyOnly.includes("<script>alert("), "leaked script tag from extra entry types");
      assert(!bodyOnly.includes("<img src=x onerror="), "leaked img tag from branch_summary");
      assert(!html.includes("<script>alert("), "leaked script tag in full HTML");
      assert(!html.includes("<img src=x onerror="), "leaked img tag in full HTML");
      return "custom_message, branch_summary, and bashExecution rendered in DOM outside <script> with XSS escaping";
    });

    await runScenario("83. export_html on unflushed empty session fails cleanly without creating file", async (env) => {
      const outHtml = join(env.root, "should-not-exist.html");
      const rpc = new RpcClient(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session-dir", env.sessionsDir]),
        env,
      );
      try {
        rpc.send({ id: "ex", type: "export_html", outputPath: outHtml });
        const ex = await rpc.waitForResponse("ex");
        assert(ex.success === false, `expected export_html error on empty session, got ${JSON.stringify(ex)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      assert(!existsSync(outHtml), "empty export_html should not create output file");
      return "empty session export_html rejected cleanly without writing file";
    });

    await runScenario("84. export_html without outputPath creates default <id>.html in cwd", async (env) => {
      const sessPath = join(env.sessionsDir, "export-default-path.jsonl");
      mock.setTurns([{ text: "DEFAULT_EXPORT_OK" }]);
      let returnedPath = "";
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "nm", type: "set_session_name", name: "Default Export Title" });
        await rpc.waitForResponse("nm");
        rpc.send({ id: "p1", type: "prompt", message: "HELLO_DEFAULT_EXPORT" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "default export end");
        rpc.send({ id: "ex", type: "export_html" });
        const ex = await rpc.waitForResponse("ex");
        assert(ex.success === true, `default export_html failed: ${JSON.stringify(ex)}`);
        returnedPath = String((ex.data as Record<string, unknown>).path ?? "");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      assert(returnedPath.endsWith(".html") && existsSync(returnedPath), `expected existing .html path, got ${returnedPath}`);
      const html = readFileSync(returnedPath, "utf8");
      assert(html.includes("<title>Default Export Title</title>"), "missing session title in exported HTML");
      return "default outputPath created .html using session_info title";
    });

    await runScenario("85. export_html strips unsafe OSC-8 javascript hyperlink scheme in tool output", async (env) => {
      const sessPath = join(env.sessionsDir, "export-osc8.jsonl");
      const outHtml = join(env.root, "osc8.html");
      const oscPayload = "\x1b]8;;javascript:alert(1)\x07BADLINK\x1b]8;;\x07 \x1b]8;;https://example.com\x07GOODLINK\x1b]8;;\x07";
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ex-osc", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: oscPayload }], isError: false, timestamp: 1 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "ex", type: "export_html", outputPath: outHtml });
        assert((await rpc.waitForResponse("ex")).success === true, "export_html osc8 failed");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      const html = readFileSync(outHtml, "utf8");
      assert(html.includes("BADLINK") && html.includes("GOODLINK"), "missing link text");
      assert(!html.includes("href=\"javascript:"), "unsafe OSC-8 javascript: link leaked");
      assert(html.includes("href=\"https://example.com\""), "safe OSC-8 https link missing");
      return "unsafe OSC-8 javascript: scheme stripped while preserving safe https: link";
    });

    await runScenario("86. resuming JSONL with non-contiguous entry IDs avoids ID collision on append", async (env) => {
      const sessPath = join(env.sessionsDir, "sparse-ids.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "sparse-e2e", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "SPARSE_1" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e10", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "SPARSE_10" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "SPARSE_REPLY" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "SPARSE_NEXT"]), env);
      assert(res.code === 0, `sparse resume failed: ${res.stderr}`);
      const loaded = readSession(sessPath);
      const ids = loaded.entries.map((e) => String(e.id));
      assert(new Set(ids).size === ids.length, `entry ID collision detected: ${JSON.stringify(ids)}`);
      assert(ids.includes("e11"), `expected next_seq to start at e11, got ${JSON.stringify(ids)}`);
      return "non-contiguous JSONL IDs resumed and appended starting at e11 with 0 collisions";
    });

    await runScenario("87. multi-compaction after retain-none compaction chains prior summary", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-after-rn.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "rn-c2", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "DROPPED_ORIGIN" }], timestamp: 1 } }),
        JSON.stringify({ type: "compaction", id: "e2", parentId: "e1", timestamp: "t2", summary: "RN_SUM_WAVE1", firstKeptEntryId: "e2", tokensBefore: 400 }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "POST_RN_U1" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "POST_RN_A1" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 4 }, timestamp: 4 } }),
        JSON.stringify({ type: "message", id: "e5", parentId: "e4", timestamp: "t5", message: { role: "user", content: [{ type: "text", text: "POST_RN_U2" }], timestamp: 5 } }),
        JSON.stringify({ type: "message", id: "e6", parentId: "e5", timestamp: "t6", message: { role: "assistant", content: [{ type: "text", text: "POST_RN_A2" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 4 }, timestamp: 6 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "RN_CHAIN_OK" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "c2", type: "compact", keepTail: 2 });
        const c2 = await rpc.waitForResponse("c2");
        assert(c2.success === true, `second compact after retain-none failed: ${JSON.stringify(c2)}`);
        const wireBody = mock.requests[0].rawBody;
        assert(wireBody.includes("RN_SUM_WAVE1") && wireBody.includes("POST_RN_U1"), `summarizer wire missing chained content: ${wireBody}`);
        assert(!wireBody.includes("DROPPED_ORIGIN"), `summarizer wire leaked pre-retain-none entry: ${wireBody}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction after retain-none chained RN_SUM_WAVE1 and dropped pre-boundary origin";
    });

    await runScenario("88. compact includes branch_summary and custom_message entries in summary", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-bs-cm.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "bs-cm-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "branch_summary", id: "e1", parentId: null, timestamp: "t1", fromId: "old", summary: "KEEP_BS_FACT" }),
        JSON.stringify({ type: "custom_message", id: "e2", parentId: "e1", timestamp: "t2", customType: "memo", content: "KEEP_CM_FACT", display: true }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "RECENT_U" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "RECENT_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 4 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "BS_CM_SUMMARY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `compact failed: ${JSON.stringify(cmp)}`);
        const wireBody = mock.requests[0].rawBody;
        assert(wireBody.includes("KEEP_BS_FACT") && wireBody.includes("KEEP_CM_FACT"), `summarizer wire dropped branch_summary/custom_message: ${wireBody}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction summary preserved branch_summary and custom_message entries";
    });

    await runScenario("89. compact preserves included bashExecution and omits excludeFromContext=true", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-bash-exc.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "be-cmp", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "bashExecution", command: "ls", output: "BASH_INCLUDED_OUT", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: false } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "bashExecution", command: "env", output: "BASH_EXCLUDED_OUT", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "TAIL_U" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "TAIL_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 4 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "BASH_EXC_SUMMARY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `compact failed: ${JSON.stringify(cmp)}`);
        const wireBody = mock.requests[0].rawBody;
        assert(wireBody.includes("BASH_INCLUDED_OUT"), `summarizer wire dropped included bashExecution: ${wireBody}`);
        assert(!wireBody.includes("BASH_EXCLUDED_OUT"), `summarizer wire leaked excluded bashExecution: ${wireBody}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction included visible bashExecution and omitted excludeFromContext=true";
    });

    await runScenario("90. compact walks cut backwards across toolResult so assistant toolCall stays paired", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-tool-pair.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "tp-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "FIRST_U" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.txt" } }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "toolUse", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "FILE_DATA" }], isError: false, timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "DONE" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 4 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "TOOL_PAIR_SUMMARY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        // keepTail=2 would naively cut at e3 (toolResult); must walk back to e2 (toolCall)
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `tool-pair compact failed: ${JSON.stringify(cmp)}`);
        assert((cmp.data as Record<string, unknown>).firstKeptEntryId === "e2", `expected firstKeptEntryId=e2, got ${JSON.stringify(cmp.data)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction cut walked back from toolResult (e3) to toolCall (e2)";
    });

    await runScenario("91. compact after prior compaction with only 1 new message fails cleanly with NothingToCompact", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-post-small.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ps-1", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "OLD" }], timestamp: 1 } }),
        JSON.stringify({ type: "compaction", id: "e2", parentId: "e1", timestamp: "t2", summary: "PRIOR_SUM", firstKeptEntryId: "e2", tokensBefore: 100 }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "ONLY_ONE" }], timestamp: 3 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "cmp", type: "compact", keepTail: 2 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === false, `expected NothingToCompact, got ${JSON.stringify(cmp)}`);
        const loaded = readSession(sessPath);
        assert(loaded.entries.filter((e) => e.type === "compaction").length === 1, "prior compaction should remain untouched");
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "insufficient post-compaction window returned NothingToCompact and preserved prior summary";
    });

    await runScenario("92. compact with keepTail larger than entry count fails cleanly", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-huge-kt.jsonl");
      mock.setTurns([{ text: "small" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "hello" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "huge kt p1");
        rpc.send({ id: "cmp", type: "compact", keepTail: 99 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === false, `expected NothingToCompact for keepTail=99, got ${JSON.stringify(cmp)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "oversized keepTail failed cleanly with NothingToCompact";
    });

    await runScenario("93. /compact slash command on tiny session fails cleanly and keeps session usable", async (env) => {
      const sessPath = join(env.sessionsDir, "slash-compact-tiny.jsonl");
      mock.setTurns([{ text: "tiny-ok" }, { text: "STILL_USABLE" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "one turn" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "tiny p1");
        rpc.send({ id: "slash", type: "prompt", message: "/compact" });
        await rpc.waitForResponse("slash");
        await rpc.waitFor((ev) => ev.type === "error" || (ev.type === "agent_end" && rpc.transcript.filter((e) => e.type === "agent_end").length >= 2), "tiny slash compact outcome", 10_000);
        rpc.send({ id: "p2", type: "prompt", message: "after tiny slash compact" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "message_end" && JSON.stringify(ev).includes("STILL_USABLE"), "usable after tiny slash compact", 15_000);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "/compact on tiny session failed gracefully without breaking subsequent prompts";
    });

    await runScenario("94. multiple context_edit entries targeting same message apply latest edit on wire", async (env) => {
      const sessPath = join(env.sessionsDir, "ctx-edit-chain.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ce-chain", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "ORIG_TEXT" }], timestamp: 1 } }),
        JSON.stringify({ type: "context_edit", id: "e2", parentId: "e1", timestamp: "t2", targetId: "e1", replacement: { content: "FIRST_EDIT" } }),
        JSON.stringify({ type: "context_edit", id: "e3", parentId: "e2", timestamp: "t3", targetId: "e1", replacement: { content: "SECOND_EDIT_WINS" } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "CE_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "FOLLOW"]), env);
      assert(res.code === 0, `ctx edit chain failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("SECOND_EDIT_WINS"), `wire missing latest edit: ${wire}`);
      assert(!wire.includes("ORIG_TEXT") && !wire.includes("FIRST_EDIT"), `wire leaked superseded text: ${wire}`);
      const raw = readFileSync(sessPath, "utf8");
      assert(raw.includes("ORIG_TEXT") && raw.includes("FIRST_EDIT") && raw.includes("SECOND_EDIT_WINS"), "raw JSONL lost history");
      return "latest context_edit won on wire while preserving full raw JSONL history";
    });

    await runScenario("95. context_edit targeting branch_summary rewrites summary on wire", async (env) => {
      const sessPath = join(env.sessionsDir, "ctx-edit-bs.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ce-bs", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "branch_summary", id: "e1", parentId: null, timestamp: "t1", fromId: "old", summary: "OLD_BS_TEXT" }),
        JSON.stringify({ type: "context_edit", id: "e2", parentId: "e1", timestamp: "t2", targetId: "e1", replacement: { content: "EDITED_BS_TEXT" } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "BS_EDIT_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "CHECK"]), env);
      assert(res.code === 0, `bs context_edit failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("EDITED_BS_TEXT") && !wire.includes("OLD_BS_TEXT"), `unexpected wire: ${wire}`);
      return "context_edit rewrote branch_summary on wire while preserving raw JSONL";
    });

    await runScenario("96. context_edit omit after compaction drops target message without leaking pre-compaction turns", async (env) => {
      const sessPath = join(env.sessionsDir, "ctx-edit-post-cmp.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "ce-cmp", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "PRE_CMP_SECRET" }], timestamp: 1 } }),
        JSON.stringify({ type: "compaction", id: "e2", parentId: "e1", timestamp: "t2", summary: "CMP_SUM_OK", firstKeptEntryId: "e2", tokensBefore: 200 }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "POST_CMP_DROP_ME" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "user", content: [{ type: "text", text: "POST_CMP_KEEP_ME" }], timestamp: 4 } }),
        JSON.stringify({ type: "context_edit", id: "e5", parentId: "e4", timestamp: "t5", targetId: "e3", replacement: null }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "OMIT_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", sessPath, "NEXT"]), env);
      assert(res.code === 0, `post-compaction omit failed: ${res.stderr}`);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("CMP_SUM_OK") && wire.includes("POST_CMP_KEEP_ME"), `wire missing summary/kept: ${wire}`);
      assert(!wire.includes("PRE_CMP_SECRET") && !wire.includes("POST_CMP_DROP_ME"), `wire leaked omitted/compacted entry: ${wire}`);
      return "post-compaction context_edit omitted target cleanly without leaking compacted entries";
    });

    await runScenario("97. label clearing (label: null) overrides earlier label in get_tree across reopen", async (env) => {
      const sessPath = join(env.sessionsDir, "label-clear.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "lbl-clr", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "TARGET" }], timestamp: 1 } }),
        JSON.stringify({ type: "label", id: "e2", parentId: "e1", timestamp: "t2", targetId: "e1", label: "old-bookmark" }),
        JSON.stringify({ type: "label", id: "e3", parentId: "e2", timestamp: "t3", targetId: "e1", label: null }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "gt", type: "get_tree" });
        const gt = await rpc.waitForResponse("gt");
        assert(gt.success === true, `get_tree failed: ${JSON.stringify(gt)}`);
        const gtData = gt.data as Record<string, unknown>;
        const nodes = ((gtData.tree ?? gtData.entries ?? gtData.nodes) as Array<Record<string, unknown>>) ?? [];
        const e1Node = nodes.find((n) => {
          const entry = n.entry as Record<string, unknown> | undefined;
          return n.entryId === "e1" || n.id === "e1" || entry?.id === "e1";
        });
        assert(e1Node !== undefined && (e1Node.label === null || e1Node.label === undefined || e1Node.label === ""), `expected cleared label on e1, got ${JSON.stringify(e1Node)} in ${JSON.stringify(gt.data).slice(0, 400)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "null label entry cleared earlier label on e1 across reopen";
    });

    await runScenario("98. set_thinking_level persists across reopen and rejects invalid level", async (env) => {
      const sessPath = join(env.sessionsDir, "thinking-persist.jsonl");
      mock.setTurns([{ text: "THINK_OK" }]);
      const rpc1 = new RpcClient(bin, cliArgs("s9-oai", "reasoning-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc1.send({ id: "bad", type: "set_thinking_level", level: "turbo-ultra" });
        assert((await rpc1.waitForResponse("bad")).success === false, "invalid thinking level should fail");
        rpc1.send({ id: "tl", type: "set_thinking_level", level: "high" });
        assert((await rpc1.waitForResponse("tl")).success === true, "set_thinking_level high failed");
        rpc1.send({ id: "p1", type: "prompt", message: "FLUSH_THINKING" });
        await rpc1.waitForResponse("p1");
        await rpc1.waitFor((ev) => ev.type === "agent_end", "thinking flush end");
      } finally {
        assert((await rpc1.close()) === 0, `rpc1 stderr: ${rpc1.stderr}`);
      }
      const rpc2 = new RpcClient(bin, cliArgs("s9-oai", "reasoning-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc2.send({ id: "gs", type: "get_state" });
        const gs = await rpc2.waitForResponse("gs");
        assert((gs.data as Record<string, unknown>).thinkingLevel === "high", `expected thinkingLevel=high on reopen, got ${JSON.stringify(gs)}`);
      } finally {
        assert((await rpc2.close()) === 0, `rpc2 stderr: ${rpc2.stderr}`);
      }
      return "thinking_level_change persisted on disk, restored on reopen, and invalid level rejected";
    });

    await runScenario("99. set_model + set_thinking_level persist together in JSONL and survive reopen", async (env) => {
      const sessPath = join(env.sessionsDir, "model-think-both.jsonl");
      mock.setTurns([{ text: "BOTH_OK" }]);
      const rpc1 = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc1.send({ id: "sm", type: "set_model", provider: "s9-oai", modelId: "alt-model" });
        assert((await rpc1.waitForResponse("sm")).success === true, "set_model failed");
        rpc1.send({ id: "tl", type: "set_thinking_level", level: "medium" });
        assert((await rpc1.waitForResponse("tl")).success === true, "set_thinking_level failed");
        rpc1.send({ id: "p1", type: "prompt", message: "SAVE_BOTH" });
        await rpc1.waitForResponse("p1");
        await rpc1.waitFor((ev) => ev.type === "agent_end", "save both end");
      } finally {
        assert((await rpc1.close()) === 0, `rpc1 stderr: ${rpc1.stderr}`);
      }
      const loaded = readSession(sessPath);
      assert(loaded.entries.some((e) => e.type === "model_change" && e.modelId === "alt-model"), "missing model_change entry");
      assert(loaded.entries.some((e) => e.type === "thinking_level_change" && e.thinkingLevel === "medium"), "missing thinking_level_change entry");
      const rpc2 = new RpcClient(bin, [...COMMON_FLAGS, ...noTools(), "--mode", "rpc", "--session", sessPath], env);
      try {
        rpc2.send({ id: "gs", type: "get_state" });
        const data = ((await rpc2.waitForResponse("gs")).data as Record<string, unknown>);
        const model = data.model as Record<string, unknown>;
        assert(model.id === "alt-model" && data.thinkingLevel === "medium", `reopen mismatch: ${JSON.stringify(data)}`);
      } finally {
        assert((await rpc2.close()) === 0, `rpc2 stderr: ${rpc2.stderr}`);
      }
      return "model_change and thinking_level_change persisted and restored together on reopen";
    });

    await runScenario("100. fork from very first user entry creates empty branch and returns original prompt text", async (env) => {
      const sessPath = join(env.sessionsDir, "fork-first-user.jsonl");
      mock.setTurns([{ text: "FIRST_REPLY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "INITIAL_EDITABLE_PROMPT" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "fork first p1");
        rpc.send({ id: "fm", type: "get_fork_messages" });
        const fm = await rpc.waitForResponse("fm");
        const msgs = ((fm.data as Record<string, unknown>).messages as Array<Record<string, unknown>>) ?? [];
        assert(msgs.length === 1, `expected 1 fork message, got ${JSON.stringify(msgs)}`);
        const entryId = String(msgs[0].entryId ?? "");
        rpc.send({ id: "fk", type: "fork", entryId });
        const fk = await rpc.waitForResponse("fk");
        assert(fk.success === true, `fork first user failed: ${JSON.stringify(fk)}`);
        const fdata = fk.data as Record<string, unknown>;
        assert(fdata.text === "INITIAL_EDITABLE_PROMPT", `expected extracted text, got ${JSON.stringify(fdata)}`);
        rpc.send({ id: "gm", type: "get_messages" });
        const gm = await rpc.waitForResponse("gm");
        const afterMsgs = ((gm.data as Record<string, unknown>).messages as Array<Record<string, unknown>>) ?? [];
        const nonSys = afterMsgs.filter((m) => m.role !== "system");
        assert(nonSys.length === 0, `forked branch before first user should have 0 non-system messages, got ${JSON.stringify(nonSys)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "forking first user entry yielded empty branch and returned editable prompt text";
    });

    await runScenario("101. fork from unknown entry ID fails cleanly without modifying active session", async (env) => {
      const sessPath = join(env.sessionsDir, "fork-bad-id.jsonl");
      mock.setTurns([{ text: "KEEP_INTACT" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "STAY_HERE" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "fork bad p1");
        rpc.send({ id: "fk", type: "fork", entryId: "does-not-exist-999" });
        const fk = await rpc.waitForResponse("fk");
        assert(fk.success === false, `expected fork failure on unknown ID, got ${JSON.stringify(fk)}`);
        rpc.send({ id: "la", type: "get_last_assistant_text" });
        const la = await rpc.waitForResponse("la");
        assert((la.data as Record<string, unknown>).text === "KEEP_INTACT", `session mutated after bad fork: ${JSON.stringify(la)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "unknown entryId fork rejected and active session remained intact";
    });

    await runScenario("102. switch_session to nonexistent path opens fresh deferred session without touching disk", async (env) => {
      const sessPath = join(env.sessionsDir, "switch-origin.jsonl");
      const missingPath = join(env.sessionsDir, "no-such-file.jsonl");
      mock.setTurns([{ text: "ORIGIN_TURN" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "ACTIVE_TURN" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "switch missing p1");
        rpc.send({ id: "sw", type: "switch_session", sessionPath: missingPath });
        const sw = await rpc.waitForResponse("sw");
        assert(sw.success === true, `switch_session to new path failed: ${JSON.stringify(sw)}`);
        assert(!existsSync(missingPath), "missing switch_session path should remain deferred on disk");
        rpc.send({ id: "gs", type: "get_state" });
        const gs = await rpc.waitForResponse("gs");
        const data = gs.data as Record<string, unknown>;
        assert(data.sessionFile === missingPath && data.messageCount === 0, `unexpected deferred state: ${JSON.stringify(data)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "switch_session to nonexistent path created clean deferred session without touching disk";
    });

    await runScenario("103. set_session_name updates and clearing with empty name removes sessionName across reopen", async (env) => {
      const sessPath = join(env.sessionsDir, "rename-clear.jsonl");
      mock.setTurns([{ text: "NAME_OK" }]);
      const rpc1 = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc1.send({ id: "n1", type: "set_session_name", name: "Alpha Name" });
        assert((await rpc1.waitForResponse("n1")).success === true, "set name failed");
        rpc1.send({ id: "p1", type: "prompt", message: "FLUSH_NAME" });
        await rpc1.waitForResponse("p1");
        await rpc1.waitFor((ev) => ev.type === "agent_end", "name flush");
        rpc1.send({ id: "n2", type: "set_session_name", name: "" });
        assert((await rpc1.waitForResponse("n2")).success === true, "clear name failed");
        rpc1.send({ id: "gs", type: "get_state" });
        const gs = await rpc1.waitForResponse("gs");
        const sname = (gs.data as Record<string, unknown>).sessionName;
        assert(sname === undefined || sname === null || sname === "", `expected cleared sessionName, got ${JSON.stringify(gs)}`);
      } finally {
        assert((await rpc1.close()) === 0, `rpc1 stderr: ${rpc1.stderr}`);
      }
      const rpc2 = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc2.send({ id: "gs", type: "get_state" });
        const gs = await rpc2.waitForResponse("gs");
        const sname = (gs.data as Record<string, unknown>).sessionName;
        assert(sname === undefined || sname === null || sname === "", `expected cleared sessionName after reopen, got ${JSON.stringify(gs)}`);
      } finally {
        assert((await rpc2.close()) === 0, `rpc2 stderr: ${rpc2.stderr}`);
      }
      return "set_session_name empty string cleared sessionName and persisted across reopen";
    });

    await runScenario("104. abort during stream persists stopReason=aborted and leaves clean reopenable session", async (env) => {
      const sessPath = join(env.sessionsDir, "abort-persist.jsonl");
      const gate = makeGate();
      mock.setTurns([
        { text: ["PART_1", "PART_2"], hold: gate.hold },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "ABORT_ME_PROMPT" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        rpc.send({ id: "ab", type: "abort" });
        assert((await rpc.waitForResponse("ab")).success === true, "abort failed");
        gate.release();
        await rpc.waitFor((ev) => ev.type === "agent_end", "abort end", 15_000);
        rpc.send({ id: "gs", type: "get_state" });
        const gs = await rpc.waitForResponse("gs");
        assert((gs.data as Record<string, unknown>).isStreaming === false, `expected isStreaming=false after abort: ${JSON.stringify(gs)}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      const loaded = readSession(sessPath);
      const asst = entriesOfRole(loaded.entries, "assistant");
      assert(asst.length === 1 && (asst[0].message as Record<string, unknown>).stopReason === "aborted", `expected persisted aborted assistant, got ${JSON.stringify(asst)}`);
      return "mid-stream abort persisted stopReason=aborted and reset isStreaming=false";
    });

    await runScenario("105. RPC bash non-zero exit code reports exact exitCode and replays output on next prompt", async (env) => {
      const sessPath = join(env.sessionsDir, "bash-nonzero.jsonl");
      mock.setTurns([{ text: "SAW_FAIL_EXIT" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "b1", type: "bash", command: "printf 'ERR_MARKER\\n' && exit 7" });
        const b1 = await rpc.waitForResponse("b1");
        assert(b1.success === true, `bash RPC failed: ${JSON.stringify(b1)}`);
        const data = b1.data as Record<string, unknown>;
        assert(data.exitCode === 7, `expected exitCode=7, got ${JSON.stringify(data)}`);
        assert(String(data.output ?? "").includes("ERR_MARKER"), `missing output: ${JSON.stringify(data)}`);
        rpc.send({ id: "p1", type: "prompt", message: "WHAT_HAPPENED" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "bash nonzero prompt end");
        const wire = requestMessagesJson(mock.requests[0]);
        assert(wire.includes("ERR_MARKER"), `bash output missing from wire: ${wire}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "bash non-zero exit returned exitCode=7 and replayed output on wire";
    });

    await runScenario("106. compaction sends edited projection (omitted/replaced entries) to summarization LLM", async (env) => {
      const sessPath = join(env.sessionsDir, "compact-context-edit.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "cmp-edit-e2e", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "OMIT_ME_SECRET" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "ORIG_ME_SECRET" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "custom_message", id: "e3", parentId: "e2", timestamp: "t3", customType: "hint", content: "OMIT_CM_SECRET", display: true }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "user", content: [{ type: "text", text: "KEEP_U1" }], timestamp: 4 } }),
        JSON.stringify({ type: "message", id: "e5", parentId: "e4", timestamp: "t5", message: { role: "assistant", content: [{ type: "text", text: "KEEP_A1" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 5 } }),
        JSON.stringify({ type: "context_edit", id: "e6", parentId: "e5", timestamp: "t6", targetId: "e1", replacement: null }),
        JSON.stringify({ type: "context_edit", id: "e7", parentId: "e6", timestamp: "t7", targetId: "e2", replacement: { content: "EDITED_SAFE_REPLY" } }),
        JSON.stringify({ type: "context_edit", id: "e8", parentId: "e7", timestamp: "t8", targetId: "e3", replacement: null }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([{ text: "SUMMARY_WITH_EDITS" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "cmp", type: "compact", keepTail: 4 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `compact failed: ${JSON.stringify(cmp)}`);
        assert(mock.requests.length === 1, `expected 1 summarization request, got ${mock.requests.length}`);
        const wire = requestMessagesJson(mock.requests[0]);
        assert(!wire.includes("OMIT_ME_SECRET"), `omitted user message leaked into compaction wire: ${wire}`);
        assert(!wire.includes("ORIG_ME_SECRET"), `original unedited assistant message leaked into compaction wire: ${wire}`);
        assert(!wire.includes("OMIT_CM_SECRET"), `omitted custom_message leaked into compaction wire: ${wire}`);
        assert(wire.includes("EDITED_SAFE_REPLY"), `replacement text missing from compaction wire: ${wire}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "compaction LLM received only edited projection with omitted/original secrets stripped";
    });

    await runScenario("107. custom_message content block array preserved in wire replay, HTML export body, and compaction", async (env) => {
      const sessPath = join(env.sessionsDir, "cm-array-blocks.jsonl");
      const outHtml = join(env.root, "cm-array.html");
      const imgB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "cm-arr-e2e", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({
          type: "custom_message",
          id: "e1",
          parentId: null,
          timestamp: "t1",
          customType: "ext",
          content: [
            { type: "text", text: "CM_ARR_HEAD" },
            { type: "image", data: imgB64, mimeType: "image/png" },
            { type: "text", text: "CM_ARR_TAIL" },
          ],
          display: true,
        }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "user", content: [{ type: "text", text: "KEEP_U" }], timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "assistant", content: [{ type: "text", text: "KEEP_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 3 } }),
      ];
      writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");
      mock.setTurns([
        { text: "SAW_CM_ARRAY" },
        { text: "CMP_CM_ARRAY_OK" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "ex", type: "export_html", outputPath: outHtml });
        assert((await rpc.waitForResponse("ex")).success === true, "export_html failed");
        const html = readFileSync(outHtml, "utf8");
        const bodyOnly = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
        assert(bodyOnly.includes("custom-message"), "missing .custom-message markup in HTML body");
        assert(bodyOnly.includes("CM_ARR_HEAD") && bodyOnly.includes("CM_ARR_TAIL"), "custom_message text blocks missing from HTML body");
        assert(bodyOnly.includes(`src="data:image/png;base64,${imgB64}"`), "custom_message image block missing from HTML body");

        rpc.send({ id: "p1", type: "prompt", message: "CHECK_BLOCKS" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "cm array prompt end");
        const wire1 = requestMessagesJson(mock.requests[0]);
        assert(wire1.includes("CM_ARR_HEAD") && wire1.includes("CM_ARR_TAIL"), `custom_message text blocks missing on wire: ${wire1}`);
        assert(wire1.includes(imgB64), `custom_message image block missing on wire: ${wire1.slice(0, 800)}`);

        rpc.send({ id: "cmp", type: "compact", keepTail: 4 });
        const cmp = await rpc.waitForResponse("cmp");
        assert(cmp.success === true, `compact failed: ${JSON.stringify(cmp)}`);
        const wire2 = requestMessagesJson(mock.requests[1]);
        assert(wire2.includes("CM_ARR_HEAD") && wire2.includes("CM_ARR_TAIL") && wire2.includes("[image: image/png]"), `custom_message blocks missing from compaction wire: ${wire2}`);
      } finally {
        const code = await rpc.close();
        assert(code === 0, `rpc exit ${code}: ${rpc.stderr}`);
      }
      return "custom_message array blocks preserved in HTML body, LLM wire replay, and compaction";
    });

    // Resource discovery and invocation through the same process flags as normal sessions.
    const resourceArgs = cliArgs("s9-oai", "mock-model").filter(
      (arg) => !["--no-prompt-templates", "--no-skills", "--no-context-files"].includes(arg),
    );
    function fixture(root: string, relative: string, text: string) {
      const path = join(root, relative);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
      return path;
    }
    async function rpcRequest(env: IsolatedEnv, args: string[], command: Record<string, unknown>) {
      const rpc = new RpcClient(bin, [...args, "--mode", "rpc"], env);
      try {
        rpc.send({ ...command, id: "request" });
        return await rpc.waitForResponse("request");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
    }
    async function commands(env: IsolatedEnv, args = resourceArgs) {
      const response = await rpcRequest(env, args, { type: "get_commands" });
      assert(response.success, JSON.stringify(response));
      return (response.data as { commands: { name: string; description: string; path: string }[] }).commands;
    }
    async function printOnce(env: IsolatedEnv, prompt: string, args = resourceArgs) {
      mock.setTurns([{ text: "RESOURCE_REPLY" }]);
      const result = await runMito(bin, [...args, "--print", "--no-session", prompt], env);
      assert(result.code === 0 && result.stdout.includes("RESOURCE_REPLY"), result.stderr || result.stdout);
      assert(mock.requests.length === 1, "expected one provider request");
      return mock.requests[0];
    }

    for (const [name, root] of [
      ["108. explicit null frontmatter", "null"],
      ["109. YAML tilde frontmatter", "~"],
    ]) {
      await runScenario(name + " loads with empty metadata", async (env) => {
        const path = fixture(env.agentDir, "prompts/plain.md", "---\n" + root + "\n---\n  PLAIN_BODY  ");
        const item = (await commands(env)).find((c) => c.path === path);
        assert(item?.description === "PLAIN_BODY", "missing body-derived description");
        const wire = await printOnce(env, "/plain");
        assert(requestUserTexts(wire).at(-1) === "PLAIN_BODY", "unexpected prompt expansion");
        return "registered and expanded the trimmed body";
      });
    }

    for (const [name, root] of [
      ["110. plain scalar frontmatter", "plain text"],
      ["111. sequence frontmatter", "- first\n- second"],
      ["112. nested mapping after unquoted colon", "description: Broken: unquoted colon"],
    ]) {
      await runScenario(name + " rejects only the malformed prompt", async (env) => {
        fixture(env.agentDir, "prompts/broken.md", "---\n" + root + "\n---\nREJECTED_BODY");
        const valid = fixture(env.agentDir, "prompts/valid.md", "---\n---\nVALID_BODY");
        const list = await commands(env);
        assert(!list.some((c) => c.name === "broken"), "malformed prompt registered");
        assert(list.some((c) => c.path === valid && c.description === "VALID_BODY"), "missing valid sibling");
        return "get_commands retained the empty-map sibling";
      });
    }

    await runScenario("113. Unicode prompt description truncates at 60 UTF-16 units", async (env) => {
      const prefix = "世界🌏".repeat(15);
      fixture(env.agentDir, "prompts/i18n.md", prefix + "extra\nsecond line");
      const item = (await commands(env)).find((c) => c.name === "i18n");
      assert(item?.description === prefix + "...", JSON.stringify(item));
      return "multibyte first line retained up to the JS string limit";
    });

    for (const [name, template, input, expected] of [
      ["114. quoted empty positional default", "Review $2 for ${1:-bugs}", '/review "" "a file.ts"', "Review a file.ts for bugs"],
      ["115. unquoted newline argument boundaries", "$1 | ${@:2}", "/review\ntitle\n\none two", "title | one two"],
      ["116. no recursive placeholder expansion", "$1 / ${2:-$1}", "/review $ARGUMENTS", "$ARGUMENTS / $1"],
      ["117. maximum u64 slice length", "tail ${@:2:18446744073709551615}", "/review a b c", "tail b c"],
      ["118. overflowing slice index", "left${@:18446744073709551616}right", "/review a b", "leftright"],
      ["119. BOM and CRLF prompt with quoted colon", '\uFEFF---\r\ndescription: "task: review"\r\n---\r\nRun $@', "/review now", "Run now"],
    ]) {
      await runScenario(name, async (env) => {
        fixture(env.agentDir, "prompts/review.md", template);
        const wire = await printOnce(env, input);
        assert(requestUserTexts(wire).at(-1) === expected, JSON.stringify(requestUserTexts(wire)));
        return "expanded prompt matched the provider request";
      });
    }

    await runScenario("120. trusted project prompt overrides the user template", async (env) => {
      fixture(env.agentDir, "prompts/review.md", "GLOBAL $1");
      fixture(env.cwd, ".pi/prompts/review.md", "PROJECT $1");
      const wire = await printOnce(env, "/review test", [...resourceArgs, "--approve"]);
      assert(requestUserTexts(wire).at(-1) === "PROJECT test", "project template lost collision");
      return "project winner expanded";
    });

    await runScenario("121. untrusted project cannot replace a user prompt", async (env) => {
      fixture(env.agentDir, "prompts/review.md", "GLOBAL $1");
      fixture(env.cwd, ".pi/prompts/review.md", "PROJECT $1");
      const wire = await printOnce(env, "/review test");
      assert(requestUserTexts(wire).at(-1) === "GLOBAL test", "untrusted project template loaded");
      return "user prompt remained active";
    });

    await runScenario("122. skill root suppresses nested skills and sibling markdown", async (env) => {
      const skill = "---\ndescription: workflow\n---\nROOT_SKILL";
      fixture(env.agentDir, "skills/work/SKILL.md", skill);
      fixture(env.agentDir, "skills/work/nested/SKILL.md", skill);
      fixture(env.agentDir, "skills/work/other.md", "---\nname: other\ndescription: unrelated\n---\nOTHER");
      const skills = (await commands(env)).filter((c) => c.name.startsWith("skill:"));
      assert(skills.length === 1 && skills[0].name === "skill:work", JSON.stringify(skills));
      return "get_commands listed just the root skill";
    });

    await runScenario("123. hidden skill remains manually invocable", async (env) => {
      const path = fixture(env.agentDir, "skills/work/SKILL.md",
        "---\ndescription: HIDDEN_SKILL_DESCRIPTION\ndisable-model-invocation: true\n---\nWORK_BODY");
      const wire = await printOnce(env, "/skill:work selected.txt", [...resourceArgs, "--tools", "read"]);
      const user = requestUserTexts(wire).at(-1) ?? "";
      assert(user.includes(path) && user.includes("WORK_BODY") && user.endsWith("selected.txt"), user);
      assert(!requestMessagesJson(wire).includes("HIDDEN_SKILL_DESCRIPTION"), "hidden skill advertised");
      return "manual invocation included the body, path and arguments";
    });

    await runScenario("124. visible skill XML escapes descriptions and omits the body", async (env) => {
      fixture(env.agentDir, "skills/work/SKILL.md", '---\ndescription: "Read <data> & check"\n---\nPRIVATE_BODY');
      const wire = await printOnce(env, "check skills", [...resourceArgs, "--tools", "read"]);
      const messages = requestMessagesJson(wire);
      assert(messages.includes("Read &lt;data&gt; &amp; check") && !messages.includes("PRIVATE_BODY"), messages);
      return "escaped skill listing reached the system message";
    });

    await runScenario("125. AGENTS.override.md shadows the local file and retains ancestors", async (env) => {
      fixture(env.agentDir, "AGENTS.md", "GLOBAL_GUIDE");
      fixture(env.cwd, "AGENTS.md", "SHADOWED_GUIDE");
      fixture(env.cwd, "AGENTS.override.md", "LOCAL_GUIDE");
      const messages = requestMessagesJson(await printOnce(env, "context", [...resourceArgs, "--approve"]));
      assert(messages.includes("GLOBAL_GUIDE") && messages.indexOf("LOCAL_GUIDE") > messages.indexOf("GLOBAL_GUIDE"), messages);
      assert(!messages.includes("SHADOWED_GUIDE"), "both local context files loaded");
      return "global guide precedes the local override";
    });

    await runScenario("126. trusted SYSTEM and APPEND_SYSTEM override global files", async (env) => {
      for (const file of ["SYSTEM.md", "APPEND_SYSTEM.md"]) {
        fixture(env.agentDir, file, "GLOBAL_" + file);
        fixture(env.cwd, ".pi/" + file, "PROJECT_" + file);
      }
      const messages = requestMessagesJson(await printOnce(env, "context", [...resourceArgs, "--approve"]));
      assert(messages.includes("PROJECT_SYSTEM.md") && messages.includes("PROJECT_APPEND_SYSTEM.md"), messages);
      assert(!messages.includes("GLOBAL_"), "project and global prompts combined");
      return "both project prompt sources selected";
    });

    for (const [name, key, expected, extra] of [
      ["127. auth file takes priority over provider config", "stored-key", "stored-key", []],
      ["128. stored credential resolves environment reference", "$SESSION_TEST_KEY", "resolved-key", []],
      ["129. explicit API key overrides stored credentials", "stored-key", "cli-key", ["--api-key", "cli-key"]],
    ] as const) {
      await runScenario(name, async (env) => {
        env.env.SESSION_TEST_KEY = "resolved-key";
        const raw = JSON.stringify({ "s9-oai": { type: "api_key", key } });
        const path = fixture(env.agentDir, "auth.json", raw);
        const wire = await printOnce(env, "auth", [...resourceArgs, ...extra]);
        assert(wire.headers.authorization === "Bearer " + expected, "wrong credential on request");
        assert(readFileSync(path, "utf8") === raw, "credential file modified by read");
        return "verified loopback authorization and unchanged auth file";
      });
    }

    await runScenario("130. provider-qualified model resolves a thinking suffix", async (env) => {
      const wire = await printOnce(env, "model", [...COMMON_FLAGS, "--model", "s9-oai/reasoning-model:high"]);
      assert(wire.body.model === "reasoning-model" && wire.body.reasoning_effort === "high", "wrong model or effort");
      return "qualified model and thinking level reached provider";
    });

    await runScenario("131. project thinking override retains global provider and model", async (env) => {
      const path = writeProjectSettings(env, { defaultThinkingLevel: "high" });
      const global = readFileSync(env.settingsJsonPath, "utf8");
      const project = readFileSync(path, "utf8");
      const wire = await printOnce(env, "settings", [...COMMON_FLAGS, "--approve"]);
      assert(wire.body.model === "reasoning-model" && wire.body.reasoning_effort === "high", "bad merged settings");
      assert(readFileSync(env.settingsJsonPath, "utf8") === global && readFileSync(path, "utf8") === project,
        "merged settings leaked into a source file");
      return "partial override affected only the request";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "low" } });

    await runScenario("132. CLI instructions take precedence over discovered prompt files", async (env) => {
      fixture(env.agentDir, "SYSTEM.md", "FILE_BASE");
      fixture(env.agentDir, "APPEND_SYSTEM.md", "FILE_APPEND");
      const wire = await printOnce(env, "check", [...resourceArgs, "--system-prompt", "CLI_BASE",
        "--append-system-prompt", "CLI_APPEND"]);
      const messages = requestMessagesJson(wire);
      assert(messages.includes("CLI_BASE") && messages.includes("CLI_APPEND") && !messages.includes("FILE_"), messages);
      return "explicit base and addendum replaced file defaults";
    });

    await runScenario("133. untrusted project system files fall back to user instructions", async (env) => {
      fixture(env.agentDir, "SYSTEM.md", "USER_BASE");
      fixture(env.agentDir, "APPEND_SYSTEM.md", "USER_APPEND");
      fixture(env.cwd, ".pi/SYSTEM.md", "UNTRUSTED_BASE");
      fixture(env.cwd, ".pi/APPEND_SYSTEM.md", "UNTRUSTED_APPEND");
      const messages = requestMessagesJson(await printOnce(env, "check"));
      assert(messages.includes("USER_BASE") && messages.includes("USER_APPEND") && !messages.includes("UNTRUSTED_"), messages);
      return "untrusted files excluded";
    });

    // Small upstream v3 transcripts keep branch placement and compaction boundaries explicit.
    function seed(env: IsolatedEnv, entries: Record<string, unknown>[]) {
      const header = { type: "session", version: 3, id: "source", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd };
      const rows = entries.map((entry, i) => ({
        id: "e" + (i + 1), parentId: i ? "e" + i : null, timestamp: "t" + (i + 1), ...entry,
      }));
      return fixture(env.sessionsDir, "source.jsonl", [header, ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n");
    }
    const user = (text: string) => ({ type: "message", message: { role: "user", content: text, timestamp: 1 } });
    const assistant = (text: string) => ({ type: "message", message: {
      role: "assistant", content: [{ type: "text", text }], provider: "s9-oai", api: "openai-completions",
      model: "mock-model", stopReason: "stop", timestamp: 2,
    } });
    const label = (targetId: string, value: string | null) => ({ type: "label", targetId, label: value });
    const sessionArgs = (path: string) => cliArgs("s9-oai", "mock-model", [...noTools(), "--session", path]);

    async function branchCopy(env: IsolatedEnv, path: string, entryId?: string) {
      const original = readFileSync(path, "utf8");
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send(entryId ? { id: "copy", type: "fork", entryId } : { id: "copy", type: "clone" });
        const copy = await rpc.waitForResponse("copy");
        assert(copy.success, JSON.stringify(copy));
        rpc.send({ id: "state", type: "get_state" });
        const state = await rpc.waitForResponse("state");
        const newPath = (state.data as { sessionFile: string }).sessionFile;
        const child = readSession(newPath);
        assert(child.header.parentSession === path && newPath !== path, "missing parent link");
        assert(readFileSync(path, "utf8") === original, "branch operation mutated the source");
        return child;
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
    }

    await runScenario("134. fork carries a later label but excludes off-path targets", async (env) => {
      const path = seed(env, [user("root"), assistant("answer"), user("omitted"), label("e3", "off-path"), label("e1", "saved")]);
      const child = await branchCopy(env, path, "e2");
      const labels = child.entries.filter((e) => e.type === "label");
      assert(labels.length === 1 && labels[0].label === "saved" && labels[0].timestamp === "t5", child.raw);
      assert(labels[0].parentId === "e2" && labels[0].targetId === "e1" && !child.raw.includes("omitted"), child.raw);
      return "on-path label and original timestamp survived";
    });

    await runScenario("135. clear after fork point removes stale inline label and rewires children", async (env) => {
      const path = seed(env, [user("root"), label("e1", "old"), assistant("answer"), label("e1", null)]);
      const child = await branchCopy(env, path, "e3");
      assert(child.entries.length === 2 && child.entries[1].id === "e3" && child.entries[1].parentId === "e1", child.raw);
      return "no orphaned child or stale label";
    });

    await runScenario("136. clone advances compaction boundary past consecutive labels", async (env) => {
      const path = seed(env, [user("root"), label("e1", "old"), label("e1", "new"), assistant("retained"),
        { type: "compaction", firstKeptEntryId: "e2", summary: "checkpoint", tokensBefore: 100 }]);
      const child = await branchCopy(env, path);
      assert(child.entries.find((e) => e.type === "compaction")?.firstKeptEntryId === "e4", child.raw);
      assert(child.entries.length === 4 && child.entries[1].parentId === "e1" && child.entries[3].label === "new", child.raw);
      return "clone kept only the winning label and a valid retained boundary";
    });

    await runScenario("137. sibling model and thinking changes cannot alter resumed branch defaults", async (env) => {
      const path = seed(env, [user("root"), { type: "model_change", provider: "s9-alt", modelId: "alt-model" },
        { type: "thinking_level_change", thinkingLevel: "high" }, { ...user("active"), parentId: "e1" }]);
      const state = await rpcRequest(env, [...COMMON_FLAGS, "--session", path], { type: "get_state" });
      const data = state.data as { model: { id: string }; thinkingLevel: string };
      assert(data.model.id === "reasoning-model" && data.thinkingLevel === "low", JSON.stringify(data));
      return "only active branch settings restored";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "low" } });

    await runScenario("138. sibling system prompt cannot leak into a resumed request", async (env) => {
      const path = seed(env, [user("root"), { type: "message", message: { role: "system", content: "OTHER_BRANCH_SYSTEM" } },
        { ...user("ACTIVE_INPUT"), parentId: "e1" }]);
      mock.setTurns([{ text: "reply" }]);
      const res = await runMito(bin, [...sessionArgs(path), "--print", "continue"], env);
      assert(res.code === 0, res.stderr);
      const messages = requestMessagesJson(mock.requests[0]);
      assert(messages.includes("ACTIVE_INPUT") && !messages.includes("OTHER_BRANCH_SYSTEM"), messages);
      return "active path contained no sibling instructions";
    });

    await runScenario("139. compaction rejects text accompanied by a tool call", async (env) => {
      const path = seed(env, [user("root"), assistant("answer"), user("kept"), assistant("recent")]);
      mock.setTurns([{ text: "partial summary", toolCalls: [{ id: "unexpected", name: "read", arguments: { path: "a.txt" } }] }]);
      const cmp = await rpcRequest(env, sessionArgs(path), { type: "compact", keepTail: 2 });
      assert(!cmp.success && String(cmp.error).includes("attempted to call a tool"), JSON.stringify(cmp));
      assert(mock.requests.length === 1 && !readSession(path).entries.some((e) => e.type === "compaction"), "invalid summary persisted");
      return "no follow-on request or checkpoint";
    });

    await runScenario("140. compaction includes assistant tool arguments and omits thinking", async (env) => {
      const path = seed(env, [user("root"), { type: "message", message: {
        ...assistant("").message, stopReason: "toolUse", content: [
          { type: "thinking", thinking: "PRIVATE_PLAN" },
          { type: "toolCall", id: "call1", name: "read", arguments: { path: "source.ts" } },
        ],
      } }, { type: "message", message: { role: "toolResult", toolCallId: "call1", toolName: "read",
        content: [{ type: "text", text: "FILE_CONTENT" }], isError: false } }, user("kept"), assistant("recent")]);
      mock.setTurns([{ text: "summary" }]);
      const cmp = await rpcRequest(env, sessionArgs(path), { type: "compact", keepTail: 2 });
      assert(cmp.success, JSON.stringify(cmp));
      const transcript = requestUserTexts(mock.requests[0]).join("\n");
      assert(transcript.includes('[Assistant tool calls]: read(path="source.ts")') && transcript.includes("FILE_CONTENT"), transcript);
      assert(!transcript.includes("PRIVATE_PLAN"), "thinking exposed");
      return "summary input preserved tool provenance";
    });

    await runScenario("141. compaction uses the current reasoning level on capable models", async (env) => {
      const path = seed(env, [user("root"), assistant("answer"), user("kept"), assistant("recent")]);
      mock.setTurns([{ text: "summary" }]);
      const args = cliArgs("s9-oai", "reasoning-model", ["--session", path, "--thinking", "high"]);
      const cmp = await rpcRequest(env, args, { type: "compact", keepTail: 2 });
      assert(cmp.success, JSON.stringify(cmp));
      assert(mock.requests[0].body.reasoning_effort === "high", "missing reasoning effort");
      return "summary request used high reasoning";
    });

    await runScenario("142. HTML export keeps Unicode and suppresses unsafe mixed-case markdown URLs", async (env) => {
      const path = seed(env, [user("question"), assistant("世界🌏 [visible](JaVaScRiPt:alert) [docs](https://example.org)")]);
      const outputPath = join(env.root, "links.html");
      const result = await rpcRequest(env, sessionArgs(path), { type: "export_html", outputPath });
      assert(result.success, JSON.stringify(result));
      const body = readFileSync(outputPath, "utf8").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
      assert(body.includes("世界🌏") && body.includes("visible") && body.includes('href="https://example.org"'), "missing link or text");
      assert(!/href=["']javascript:/i.test(body), "unsafe URL rendered as a link");
      return "safe link retained, unsafe scheme removed";
    });

    await runScenario("143. resume applies discovered system instructions exactly once", async (env) => {
      fixture(env.agentDir, "SYSTEM.md", "RESUME_BASE");
      fixture(env.agentDir, "APPEND_SYSTEM.md", "RESUME_ADDENDUM");
      const path = join(env.sessionsDir, "resume.jsonl");
      mock.setTurns([{ text: "first reply" }, { text: "second reply" }]);
      for (const prompt of ["first", "second"]) {
        const result = await runMito(bin, [...sessionArgs(path), "--print", prompt], env);
        assert(result.code === 0, result.stderr);
      }
      assert(mock.requests.length === 2, "expected two turns");
      for (const req of mock.requests) {
        const messages = requestMessagesJson(req);
        assert(messages.split("RESUME_BASE").length === 2 && messages.split("RESUME_ADDENDUM").length === 2, messages);
      }
      return "recorded prompt and addendum each appeared once per request";
    });

    await runScenario("144. trusted project skill wins a name collision on manual invocation", async (env) => {
      fixture(env.agentDir, "skills/work/SKILL.md", "---\ndescription: global\n---\nGLOBAL_WORK");
      const path = fixture(env.cwd, ".pi/skills/work/SKILL.md", "---\ndescription: project\n---\nPROJECT_WORK");
      const wire = await printOnce(env, "/skill:work", [...resourceArgs, "--approve"]);
      const input = requestUserTexts(wire).at(-1) ?? "";
      assert(input.includes(path) && input.includes("PROJECT_WORK") && !input.includes("GLOBAL_WORK"), input);
      return "project skill path and content selected";
    });

    await runScenario("145. stored command credential resolves for a live request", async (env) => {
      const key = "!printf 'command-key'";
      const path = fixture(env.agentDir, "auth.json", JSON.stringify({ "s9-oai": { type: "api_key", key } }));
      const wire = await printOnce(env, "auth command");
      assert(wire.headers.authorization === "Bearer command-key", "command-backed credential was not resolved");
      assert(JSON.parse(readFileSync(path, "utf8"))["s9-oai"].key === key, "credential expression overwritten");
      return "resolved value went to the loopback endpoint only";
    });

    await runScenario("146. proxy toolcall_end metadata survives execution and resume", async (env) => {
      const path = join(env.sessionsDir, "proxy.jsonl");
      fixture(env.cwd, "source.txt", "PROXY_SOURCE");
      const toolCall = {
        type: "toolCall", id: "call_test|fc_test", name: "read", arguments: { path: "source.txt" },
        namespace: "dynamic_tools", thoughtSignature: "c2ln",
      };
      const stream = (...events: unknown[]): MockTurn => ({
        httpStatus: 200, contentType: "text/event-stream", httpBody: [{ type: "start" }, ...events].map(sseFrame).join(""),
      });
      const reply = stream(
        { type: "text_start", contentIndex: 0 },
        { type: "text_delta", contentIndex: 0, delta: "PROXY_REPLY" },
        { type: "text_end", contentIndex: 0 },
        { type: "done", reason: "stop" },
      );
      mock.setTurns([
        stream(
          { type: "toolcall_start", contentIndex: 0, id: toolCall.id, toolName: toolCall.name },
          { type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(toolCall.arguments) },
          { type: "toolcall_end", contentIndex: 0, toolCall },
          { type: "done", reason: "toolUse" },
        ),
        reply, reply,
      ]);
      const args = cliArgs("s9-oai", "mock-model", [
        "--proxy-url", mock.origin, "--proxy-auth-token", "test-token", "--tools", "read", "--session", path, "--print",
      ]);
      for (const prompt of ["read source", "resume"]) {
        const result = await runMito(bin, [...args, prompt], env);
        assert(result.code === 0 && result.stdout.includes("PROXY_REPLY"), result.stderr || result.stdout);
      }
      assert(mock.requests.length === 3, "expected tool call, follow-up and resume");
      for (const req of mock.requests.slice(1)) {
        assert(req.path === "/api/stream", req.path);
        const { messages } = req.body.context as { messages: { role: string; content: unknown }[] };
        const content = messages.find((m) => m.role === "assistant")?.content;
        const call = Array.isArray(content) && content[0];
        assert(call?.namespace === toolCall.namespace && call.thoughtSignature === toolCall.thoughtSignature,
          "lost namespace or signature on replay");
        assert(call.id === toolCall.id && call.name === "read" && call.arguments.path === "source.txt", "lost tool call");
        assert(messages.some((m) => m.role === "toolResult" && contentText(m.content).includes("PROXY_SOURCE")), "missing read result");
      }
      return "tool metadata and read result reached both follow-up requests";
    });

    // ======================================================================
    // Phase 5: File-ops/migration, settings merge/BOM, model resolution,
    //          queue/retry RPC events, system prompt sections & tree nav
    // ======================================================================

    await runScenario("147. --session opens file with leading blank and malformed lines without rewriting", async (env) => {
      const path = join(env.sessionsDir, "leading-junk.jsonl");
      const raw = [
        "",
        "  ",
        "not json",
        "{broken json",
        JSON.stringify({ type: "session", version: 3, id: "lead-147", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: "LEAD_BEFORE", timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "LEAD_REPLY" }], provider: "s9-oai", api: "openai-completions", model: "mock-model", stopReason: "stop", timestamp: 2 } }),
      ].join("\n") + "\n";
      writeFileSync(path, raw, "utf8");
      mock.setTurns([{ text: "LEAD_OK" }]);
      const res = await runMito(bin, [...sessionArgs(path), "--print", "LEAD_AFTER"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("LEAD_BEFORE") && wire.includes("LEAD_REPLY"), wire.slice(0, 400));
      assert(readFileSync(path, "utf8").startsWith("\n  \nnot json\n{broken json\n"), "leading prefix was rewritten");
      return "leading blank/malformed lines skipped and preserved";
    });

    await runScenario("148. --session persists v1->v3 migration to disk and maps compaction firstKeptEntryIndex across reopen", async (env) => {
      const path = join(env.sessionsDir, "v1-migrate.jsonl");
      const raw = [
        JSON.stringify({ type: "session", id: "v1-148", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", timestamp: "t1", message: { role: "user", content: "V1_DROPPED", timestamp: 1 } }),
        JSON.stringify({ type: "message", timestamp: "t2", message: { role: "user", content: "V1_KEPT", timestamp: 2 } }),
        JSON.stringify({ type: "message", timestamp: "t3", message: { role: "assistant", content: [{ type: "text", text: "V1_SECOND" }], provider: "s9-oai", api: "openai-completions", model: "mock-model", stopReason: "stop", timestamp: 3 } }),
        JSON.stringify({ type: "compaction", timestamp: "t4", summary: "V1_SUMMARY", firstKeptEntryIndex: 2, tokensBefore: 42 }),
      ].join("\n") + "\n";
      writeFileSync(path, raw, "utf8");
      mock.setTurns([{ text: "V1_OK" }, { text: "V1_REOPEN_OK" }]);
      const rpc1 = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      let migratedIds: string[];
      try {
        rpc1.send({ id: "ent", type: "get_entries" });
        const entResp = await rpc1.waitForResponse("ent");
        assert(entResp.success === true, JSON.stringify(entResp));
        const entries = (entResp.data as { entries: Record<string, unknown>[] }).entries;
        assert(entries.length === 4, `expected 4 entries, got ${entries.length}`);
        migratedIds = entries.map((entry, index) => {
          assert(typeof entry.id === "string" && /^[0-9a-f]{8}$/.test(entry.id), JSON.stringify(entry));
          assert(entry.parentId === (index === 0 ? null : entries[index - 1].id), JSON.stringify(entry));
          return entry.id;
        });
        assert(new Set(migratedIds).size === entries.length, JSON.stringify(migratedIds));
        assert(entries[3].type === "compaction" && entries[3].firstKeptEntryId === migratedIds[1], JSON.stringify(entries[3]));
        rpc1.send({ id: "p1", type: "prompt", message: "V1_NEXT" });
        assert((await rpc1.waitForResponse("p1")).success === true, "p1 failed");
        await rpc1.waitFor((ev) => ev.type === "agent_end", "v1 end");
        const wire1 = requestMessagesJson(mock.requests[0]);
        assert(wire1.includes("V1_SUMMARY") && wire1.includes("V1_KEPT") && wire1.includes("V1_SECOND"), wire1.slice(0, 500));
        assert(!wire1.includes("V1_DROPPED"), `dropped entry leaked: ${wire1.slice(0, 500)}`);
      } finally {
        assert((await rpc1.close()) === 0, rpc1.stderr);
      }

      const persisted = readSession(path);
      assert(persisted.header.version === 3, `expected persisted version 3, got ${JSON.stringify(persisted.header)}`);
      assert(Bun.deepEquals(persisted.entries.slice(0, 4).map(entry => entry.id), migratedIds), persisted.raw);
      assert(persisted.entries[3].type === "compaction" && persisted.entries[3].firstKeptEntryId === migratedIds[1], JSON.stringify(persisted.entries[3]));
      assert(!persisted.raw.includes("firstKeptEntryIndex"), "firstKeptEntryIndex should be replaced on disk");

      const res2 = await runMito(bin, [...sessionArgs(path), "--print", "V1_REOPEN"], env);
      assert(res2.code === 0, res2.stderr || res2.stdout);
      const wire2 = requestMessagesJson(mock.requests[1]);
      assert(wire2.includes("V1_SUMMARY") && wire2.includes("V1_KEPT") && wire2.includes("V1_SECOND"), wire2.slice(0, 500));
      assert(!wire2.includes("V1_DROPPED"), `dropped entry leaked on reopen: ${wire2.slice(0, 500)}`);
      return "v1 migration persisted as v3 with the generated ID of the kept entry and replayed identically across reopen";
    });

    await runScenario("149. --session migrates v2 hookMessage entry to custom_message", async (env) => {
      const path = join(env.sessionsDir, "v2-hook.jsonl");
      const raw = [
        JSON.stringify({ type: "session", version: 2, id: "v2-149", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "h1", parentId: null, timestamp: "t1", message: { role: "hookMessage", customType: "hook-note", content: "HOOK_V2_TEXT", display: true, timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "u1", parentId: "h1", timestamp: "t2", message: { role: "user", content: "AFTER_HOOK", timestamp: 2 } }),
      ].join("\n") + "\n";
      writeFileSync(path, raw, "utf8");
      mock.setTurns([{ text: "HOOK_OK" }]);
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "ent", type: "get_entries" });
        const entResp = await rpc.waitForResponse("ent");
        assert(entResp.success === true, JSON.stringify(entResp));
        const entries = (entResp.data as { entries: Record<string, unknown>[] }).entries;
        assert(entries[0].type === "custom_message", JSON.stringify(entries[0]));
        assert(entries[0].content === "HOOK_V2_TEXT", JSON.stringify(entries[0]));
        rpc.send({ id: "p1", type: "prompt", message: "CHECK_HOOK" });
        assert((await rpc.waitForResponse("p1")).success === true, "p1 failed");
        await rpc.waitFor((ev) => ev.type === "agent_end", "hook end");
        assert(requestMessagesJson(mock.requests[0]).includes("HOOK_V2_TEXT"), "migrated hookMessage missing on wire");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "v2 hookMessage migrated to custom_message and replayed";
    });

    await runScenario("150. v3 session preserves hookMessage unmigrated", async (env) => {
      const path = join(env.sessionsDir, "v3-hook.jsonl");
      const raw = [
        JSON.stringify({ type: "session", version: 3, id: "v3-150", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "h1", parentId: null, timestamp: "t1", message: { role: "hookMessage", content: "STAY_RAW", timestamp: 1 } }),
      ].join("\n") + "\n";
      writeFileSync(path, raw, "utf8");
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "ent", type: "get_entries" });
        const entResp = await rpc.waitForResponse("ent");
        assert(entResp.success === true, JSON.stringify(entResp));
        const entries = (entResp.data as { entries: Record<string, unknown>[] }).entries;
        assert(entries.length === 1 && entries[0].type !== "custom_message", JSON.stringify(entries[0]));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "v3 hookMessage kept unmigrated";
    });

    await runScenario("151. --session <id> resolves session with leading malformed lines", async (env) => {
      const path = join(env.sessionsDir, "prefixed-id.jsonl");
      writeFileSync(
        path,
        "garbage\n{broken\n" +
          JSON.stringify({ type: "session", version: 3, id: "pref-id-151", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }) + "\n" +
          JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: "PREF_FOUND", timestamp: 1 } }) + "\n",
        "utf8",
      );
      mock.setTurns([{ text: "OK_151" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--session-dir", env.sessionsDir, "--session", "pref-id-151", "--print", "PING"]), env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(requestMessagesJson(mock.requests[0]).includes("PREF_FOUND"), "did not reopen prefixed session by id");
      return "session ID lookup skipped malformed prefix";
    });

    await runScenario("152. --session <id> skips oversized corrupt file (>1 MiB) and opens valid sibling", async (env) => {
      const huge = join(env.sessionsDir, "aaa-huge.jsonl");
      writeFileSync(huge, "x".repeat(1_049_000) + "\n" + JSON.stringify({ type: "session", version: 3, id: "huge-152", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }) + "\n", "utf8");
      const valid = join(env.sessionsDir, "zzz-valid.jsonl");
      writeFileSync(
        valid,
        JSON.stringify({ type: "session", version: 3, id: "valid-152", timestamp: "2026-12-31T00:00:01Z", cwd: env.cwd }) + "\n" +
          JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: "SIBLING_152", timestamp: 1 } }) + "\n",
        "utf8",
      );
      mock.setTurns([{ text: "OK_152" }]);
      const miss = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--session-dir", env.sessionsDir, "--session", "huge-152", "--print", "PING"]), env);
      assert(miss.code !== 0, "oversized header beyond scan limit should not resolve by id");
      const hit = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--session-dir", env.sessionsDir, "--session", "valid-152", "--print", "PING"]), env);
      assert(hit.code === 0, hit.stderr || hit.stdout);
      assert(requestMessagesJson(mock.requests[0]).includes("SIBLING_152"), "valid sibling not opened");
      return "oversized corrupt file skipped; valid sibling resolved";
    });

    await runScenario("153. --continue discovery does not mutate older file missing trailing newline", async (env) => {
      const older = join(env.sessionsDir, "older-nonl.jsonl");
      const olderRaw =
        JSON.stringify({ type: "session", version: 3, id: "old-nonl-153", timestamp: "2026-12-30T00:00:00Z", cwd: env.cwd }) + "\n" +
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-30T00:00:01Z", message: { role: "user", content: "OLD_NONL", timestamp: 1 } });
      writeFileSync(older, olderRaw, "utf8");
      const newer = join(env.sessionsDir, "newer.jsonl");
      writeFileSync(
        newer,
        JSON.stringify({ type: "session", version: 3, id: "new-153", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }) + "\n" +
          JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-31T00:00:01Z", message: { role: "user", content: "NEW_153", timestamp: 2 } }) + "\n",
        "utf8",
      );
      mock.setTurns([{ text: "OK_153" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--session-dir", env.sessionsDir, "--continue", "--print", "NEXT"]), env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(requestMessagesJson(mock.requests[0]).includes("NEW_153"), "did not continue newest");
      assert(readFileSync(older, "utf8") === olderRaw, "read-only discovery mutated older session file");
      return "read-only listing left non-selected file untouched";
    });

    await runScenario("154. --session repairs missing trailing newline and appends cleanly", async (env) => {
      const path = join(env.sessionsDir, "nonl-open.jsonl");
      const raw =
        JSON.stringify({ type: "session", version: 3, id: "nonl-154", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }) + "\n" +
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: "FIRST_154", timestamp: 1 } });
      writeFileSync(path, raw, "utf8");
      mock.setTurns([{ text: "SECOND_154" }]);
      const res = await runMito(bin, [...sessionArgs(path), "--print", "FOLLOW_154"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      const after = readSession(path);
      assert(after.raw.endsWith("\n"), "missing trailing newline");
      assert(after.entries.some((e) => entryMessageText(e) === "FIRST_154"), "lost first entry");
      assert(after.entries.some((e) => entryMessageText(e) === "FOLLOW_154"), "missing appended entry");
      return "missing newline repaired and new turn appended cleanly";
    });

    await runScenario("155. --session skips corrupt interior JSONL line like upstream Pi and keeps valid entries", async (env) => {
      const path = join(env.sessionsDir, "interior-bad.jsonl");
      const raw = [
        JSON.stringify({ type: "session", version: 3, id: "int-155", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        "{interior-corrupt-json",
        JSON.stringify({ type: "message", id: "e2", parentId: null, timestamp: "t2", message: { role: "user", content: "AFTER", timestamp: 2 } }),
      ].join("\n") + "\n";
      writeFileSync(path, raw, "utf8");
      mock.setTurns([{ text: "INTERIOR_SKIP_OK" }]);
      const res = await runMito(bin, [...sessionArgs(path), "--print", "AFTER_BAD"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(requestMessagesJson(mock.requests[0]).includes("AFTER"), "valid entry after corrupt interior line missing on wire");
      assert(readFileSync(path, "utf8").startsWith(raw), "existing corrupt interior line was rewritten");
      return "interior malformed line skipped cleanly while valid entries replayed";
    });

    await runScenario("156. RPC set_session_name allows reopening via --session <name>", async (env) => {
      const path = join(env.sessionsDir, "named-156.jsonl");
      mock.setTurns([{ text: "NAMED_REPLY" }, { text: "REOPENED_REPLY" }]);
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "NAMED_MARKER" });
        assert((await rpc.waitForResponse("p1")).success === true, "p1 failed");
        await rpc.waitFor((ev) => ev.type === "agent_end", "named end");
        rpc.send({ id: "rn", type: "set_session_name", name: "alpha-release-156" });
        assert((await rpc.waitForResponse("rn")).success === true, "rename failed");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--session-dir", env.sessionsDir, "--session", "alpha-release-156", "--print", "CHECK_NAME"]), env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(requestMessagesJson(mock.requests[1]).includes("NAMED_MARKER"), "did not resolve session by name");
      return "renamed session reopened by display name";
    });

    await runScenario("157. global settings default model/provider persist with partial project thinking override", async (env) => {
      const path = join(env.sessionsDir, "merge-157.jsonl");
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "low" })),
        "utf8",
      );
      writeProjectSettings(env, { defaultThinkingLevel: "high" });
      mock.setTurns([{ text: "MERGE_157_OK" }]);
      const res = await runMito(bin, [...noTools(), "--approve", "--session", path, "--print", "MERGE_157"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(mock.requests[0].body.model === "reasoning-model", String(mock.requests[0].body.model));
      assert(mock.requests[0].body.reasoning_effort === "high", String(mock.requests[0].body.reasoning_effort));
      const entries = readSession(path).entries;
      assert(entries.some((e) => e.type === "model_change" && e.modelId === "reasoning-model"), "missing model_change");
      assert(entries.some((e) => e.type === "thinking_level_change" && e.thinkingLevel === "high"), "missing thinking_level_change");
      return "global model/provider retained while trusted project overrode thinking level";
    });

    await runScenario("158. global settings with notices/retry/enabledModels load cleanly alongside project overrides", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({
          defaultProvider: "s9-oai",
          defaultModel: "mock-model",
          autoCompact: false,
          enabledModels: ["s9-oai/mock-model", "s9-oai/reasoning-model"],
          retry: { enabled: true, maxRetries: 2, baseDelayMs: 5 },
          notices: { cacheMisses: false },
        })),
        "utf8",
      );
      writeProjectSettings(env, { defaultModel: "reasoning-model", defaultThinkingLevel: "medium" });
      mock.setTurns([{ text: "PROJ_158_OK" }]);
      const res = await runMito(bin, [...noTools(), "--approve", "--print", "PROJ_158"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(mock.requests[0].body.model === "reasoning-model", String(mock.requests[0].body.model));
      assert(mock.requests[0].body.reasoning_effort === "medium", String(mock.requests[0].body.reasoning_effort));
      return "nested settings objects preserved while trusted project overrides applied";
    });

    await runScenario("159. --no-approve ignores project settings.json and retains global defaults", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "mock-model", defaultThinkingLevel: "off" })),
        "utf8",
      );
      writeProjectSettings(env, { defaultModel: "reasoning-model", defaultThinkingLevel: "high" });
      mock.setTurns([{ text: "NO_APPROVE_OK" }]);
      const res = await runMito(bin, [...noTools(), "--no-approve", "--print", "UNTRUSTED"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(mock.requests[0].body.model === "mock-model", String(mock.requests[0].body.model));
      assert(mock.requests[0].body.reasoning_effort === undefined, String(mock.requests[0].body.reasoning_effort));
      return "project settings skipped under --no-approve";
    });

    await runScenario("160. CLI --thinking overrides both global and trusted project defaults", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "low" })),
        "utf8",
      );
      writeProjectSettings(env, { defaultThinkingLevel: "medium" });
      mock.setTurns([{ text: "CLI_THINK_OK" }]);
      const res = await runMito(bin, [...noTools(), "--approve", "--thinking", "high", "--print", "THINK_OVERRIDE"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(mock.requests[0].body.reasoning_effort === "high", String(mock.requests[0].body.reasoning_effort));
      return "CLI --thinking took precedence over global and project";
    });

    await runScenario("161. CLI --model overrides both global and trusted project defaultModel", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "off" })),
        "utf8",
      );
      writeProjectSettings(env, { defaultModel: "reasoning-model" });
      mock.setTurns([{ text: "CLI_MODEL_OK" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--approve", "--print", "MODEL_OVERRIDE"]), env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(mock.requests[0].body.model === "mock-model", String(mock.requests[0].body.model));
      return "CLI --model took precedence over global and project";
    });

    await runScenario("162. global settings.json sessionDir controls persisted session location", async (env) => {
      const customDir = join(env.root, "global-sessions");
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "mock-model", sessionDir: customDir })),
        "utf8",
      );
      mock.setTurns([{ text: "SESS_DIR_GLOBAL_OK" }]);
      const res = await runMito(bin, [...noTools(), "--print", "GLOBAL_DIR"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(walkFiles(customDir, ".jsonl").length === 1, `expected 1 session in ${customDir}`);
      return "session persisted into global settings.sessionDir";
    });

    await runScenario("163. trusted project settings.json sessionDir overrides global sessionDir", async (env) => {
      const globalDir = join(env.root, "g-sess-163");
      const projDir = join(env.root, "p-sess-163");
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "mock-model", sessionDir: globalDir })),
        "utf8",
      );
      writeProjectSettings(env, { sessionDir: projDir });
      mock.setTurns([{ text: "SESS_DIR_PROJ_OK" }]);
      const res = await runMito(bin, [...noTools(), "--approve", "--print", "PROJ_DIR"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(walkFiles(projDir, ".jsonl").length === 1, `expected 1 session in ${projDir}`);
      assert(existsSync(globalDir) ? walkFiles(globalDir, ".jsonl").length === 0 : true, "should not write to global dir");
      return "trusted project sessionDir overrode global sessionDir";
    });

    await runScenario("164. settings.json with unknown extension keys loads cleanly", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "mock-model", customExtensionFlag: { nested: [1, 2, 3] } })),
        "utf8",
      );
      mock.setTurns([{ text: "EXT_KEYS_OK" }]);
      const res = await runMito(bin, [...noTools(), "--print", "EXT_KEYS"], env);
      assert(res.code === 0 && res.stdout.includes("EXT_KEYS_OK"), res.stderr || res.stdout);
      return "unknown extension settings ignored without error";
    });

    await runScenario("165. provider/model:high suffix sets reasoning_effort=high on live wire", async (env) => {
      mock.setTurns([{ text: "SUFFIX_HIGH_OK" }]);
      const res = await runMito(bin, [...noTools(), "--model", "s9-oai/reasoning-model:high", "--print", "SUFFIX_HI"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(mock.requests[0].body.model === "reasoning-model", String(mock.requests[0].body.model));
      assert(mock.requests[0].body.reasoning_effort === "high", String(mock.requests[0].body.reasoning_effort));
      return "provider/model:high resolved model and reasoning effort";
    });

    await runScenario("166. provider/model:off overrides high defaultThinkingLevel in settings", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify(defaultSettingsObj({ defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "high" })),
        "utf8",
      );
      mock.setTurns([{ text: "SUFFIX_OFF_OK" }]);
      const res = await runMito(bin, [...noTools(), "--model", "s9-oai/reasoning-model:off", "--print", "SUFFIX_OFF"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(mock.requests[0].body.reasoning_effort === undefined, String(mock.requests[0].body.reasoning_effort));
      return "explicit :off suffix overrode settings defaultThinkingLevel";
    });

    await runScenario("167. RPC set_model switches wire model and records model_change", async (env) => {
      const path = join(env.sessionsDir, "switch-model.jsonl");
      mock.setTurns([{ text: "M1" }, { text: "M2" }]);
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "FIRST_MODEL" });
        assert((await rpc.waitForResponse("p1")).success === true, "p1 failed");
        await rpc.waitFor((ev) => ev.type === "agent_end", "m1 end");
        rpc.send({ id: "sm", type: "set_model", provider: "s9-oai", modelId: "reasoning-model" });
        assert((await rpc.waitForResponse("sm")).success === true, "set_model failed");
        rpc.send({ id: "p2", type: "prompt", message: "SECOND_MODEL" });
        assert((await rpc.waitForResponse("p2")).success === true, "p2 failed");
        await rpc.waitFor((ev) => ev.type === "agent_end", "m2 end");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      assert(mock.requests[0].body.model === "mock-model", String(mock.requests[0].body.model));
      assert(mock.requests[1].body.model === "reasoning-model", String(mock.requests[1].body.model));
      const mc = readSession(path).entries.filter((e) => e.type === "model_change");
      assert(mc.length === 2 && mc[0].modelId === "mock-model" && mc[1].modelId === "reasoning-model", JSON.stringify(mc));
      return "wire model switched and model_change entries recorded";
    });

    await runScenario("168. RPC get_available_models lists configured models without mutating session", async (env) => {
      const path = join(env.sessionsDir, "avail-models.jsonl");
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "gm", type: "get_available_models" });
        const resp = await rpc.waitForResponse("gm");
        assert(resp.success === true, JSON.stringify(resp));
        const models = (resp.data as { models: Record<string, unknown>[] }).models;
        assert(models.some((m) => m.id === "mock-model") && models.some((m) => m.id === "reasoning-model"), JSON.stringify(models));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      assert(!existsSync(path), "get_available_models must not create session file");
      return "available models listed with zero disk writes";
    });

    await runScenario("169. RPC busy prompt with streamingBehavior=followUp waits until turn ends", async (env) => {
      const gate = makeGate();
      mock.setTurns([{ text: "FIRST_169", hold: gate.hold }, { text: "FOLLOW_169" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc"]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "START_169" });
        await gate.entered;
        rpc.send({ id: "p2", type: "prompt", message: "QUEUED_FOLLOW_169", streamingBehavior: "followUp" });
        assert((await rpc.waitForResponse("p2")).success === true, "followUp enqueue failed");
        gate.release();
        await rpc.waitFor((ev) => ev.type === "agent_settled", "settled 169", 15_000);
        assert(mock.requests.length === 2, `expected 2 requests, got ${mock.requests.length}`);
        assert(!requestMessagesJson(mock.requests[0]).includes("QUEUED_FOLLOW_169"), "followUp leaked into first request");
        assert(requestMessagesJson(mock.requests[1]).includes("QUEUED_FOLLOW_169"), "followUp missing from second request");
      } finally {
        gate.release();
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "streamingBehavior=followUp delivered cleanly on next turn";
    });

    await runScenario("170. RPC steer during active stream emits message_start and message_end", async (env) => {
      const gate = makeGate();
      mock.setTurns([{ text: "FIRST_170", hold: gate.hold }, { text: "STEERED_170" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc"]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "START_170" });
        await gate.entered;
        rpc.send({ id: "st", type: "steer", message: "STEER_PAYLOAD_170" });
        assert((await rpc.waitForResponse("st")).success === true, "steer failed");
        gate.release();
        await rpc.waitFor((ev) => ev.type === "agent_settled", "settled 170", 15_000);
        const userStarts = rpc.transcript.filter((ev) => ev.type === "message_start" && (ev.message as Record<string, unknown>)?.role === "user");
        const userEnds = rpc.transcript.filter((ev) => ev.type === "message_end" && (ev.message as Record<string, unknown>)?.role === "user");
        assert(userStarts.length >= 2 && userEnds.length >= 2, `expected >=2 user start/end events, got ${userStarts.length}/${userEnds.length}`);
        assert(requestMessagesJson(mock.requests[1]).includes("STEER_PAYLOAD_170"), "steer missing on wire");
      } finally {
        gate.release();
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "queued steer delivered with matching user message_start/message_end";
    });

    await runScenario("171. RPC set_steering_mode rejects invalid mode without altering current mode", async (env) => {
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc"]), env);
      try {
        rpc.send({ id: "ok", type: "set_steering_mode", mode: "all" });
        assert((await rpc.waitForResponse("ok")).success === true, "valid set_steering_mode failed");
        rpc.send({ id: "bad", type: "set_steering_mode", mode: "random" });
        assert((await rpc.waitForResponse("bad")).success === false, "invalid mode should fail");
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        assert((st.data as { steeringMode: string }).steeringMode === "all", JSON.stringify(st.data));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "invalid steeringMode rejected; prior mode retained";
    });

    await runScenario("172. RPC set_follow_up_mode rejects invalid mode without altering current mode", async (env) => {
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc"]), env);
      try {
        rpc.send({ id: "ok", type: "set_follow_up_mode", mode: "all" });
        assert((await rpc.waitForResponse("ok")).success === true, "valid set_follow_up_mode failed");
        rpc.send({ id: "bad", type: "set_follow_up_mode", mode: "later" });
        assert((await rpc.waitForResponse("bad")).success === false, "invalid mode should fail");
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        assert((st.data as { followUpMode: string }).followUpMode === "all", JSON.stringify(st.data));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "invalid followUpMode rejected; prior mode retained";
    });

    await runScenario("173. RPC HTTP 401 non-retryable error persists stopReason=error in 1 request", async (env) => {
      const path = join(env.sessionsDir, "http-401.jsonl");
      mock.setTurns([{ httpStatus: 401, httpBody: JSON.stringify({ error: { message: "invalid_api_key" } }) }]);
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "AUTH_FAIL" });
        assert((await rpc.waitForResponse("p1")).success === true, "p1 start failed");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "401 settled", 15_000);
        assert(mock.requests.length === 1, `expected 1 request, got ${mock.requests.length}`);
        const assts = entriesOfRole(readSession(path).entries, "assistant");
        assert(assts.length === 1 && (assts[0].message as Record<string, unknown>).stopReason === "error", JSON.stringify(assts));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "non-retryable HTTP 401 stopped after 1 request with stopReason=error";
    });

    await runScenario("174. RPC abort during active stream leaves session idle and reopenable", async (env) => {
      const path = join(env.sessionsDir, "abort-idle.jsonl");
      const gate = makeGate();
      mock.setTurns([{ text: "PARTIAL_174", hold: gate.hold }, { text: "REOPENED_174" }]);
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "STOP_ME" });
        await gate.entered;
        rpc.send({ id: "ab", type: "abort" });
        await rpc.waitFor((ev) => ev.type === "agent_settled", "aborted settled", 15_000);
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        assert((st.data as { isStreaming: boolean }).isStreaming === false, JSON.stringify(st.data));
      } finally {
        gate.release();
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      const res = await runMito(bin, [...sessionArgs(path), "--print", "AFTER_ABORT"], env);
      assert(res.code === 0 && res.stdout.includes("REOPENED_174"), res.stderr || res.stdout);
      return "aborted stream returned to idle and reopened cleanly";
    });

    await runScenario("175. RPC get_messages returns exact role sequence across tool loop", async (env) => {
      fixture(env.cwd, "note.txt", "ROLE_SEQ_BODY");
      mock.setTurns([
        { toolCalls: [{ id: "tc_175", name: "read", arguments: { path: "note.txt" } }] },
        { text: "ROLE_SEQ_DONE" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", ["--tools", "read", "--mode", "rpc"]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "READ_NOTE" });
        assert((await rpc.waitForResponse("p1")).success === true, "p1 failed");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "tool loop settled", 15_000);
        rpc.send({ id: "gm", type: "get_messages" });
        const gm = await rpc.waitForResponse("gm");
        assert(gm.success === true, JSON.stringify(gm));
        const roles = (gm.data as { messages: Record<string, unknown>[] }).messages.map((m) => m.role);
        assert(roles.join(",") === "system,user,assistant,toolResult,assistant", roles.join(","));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "role sequence matched system,user,assistant,toolResult,assistant";
    });

    await runScenario("176. RPC set_auto_retry accepts booleans and rejects non-boolean input", async (env) => {
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc"]), env);
      try {
        rpc.send({ id: "off", type: "set_auto_retry", enabled: false });
        assert((await rpc.waitForResponse("off")).success === true, "disable failed");
        rpc.send({ id: "on", type: "set_auto_retry", enabled: true });
        assert((await rpc.waitForResponse("on")).success === true, "enable failed");
        rpc.send({ id: "bad", type: "set_auto_retry", enabled: "yes" });
        assert((await rpc.waitForResponse("bad")).success === false, "non-boolean should fail");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "set_auto_retry accepted booleans and rejected invalid input";
    });

    await runScenario("177. --system-prompt overrides default preamble and omits <tools>", async (env) => {
      const wire = await printOnce(env, "SYS_OVERRIDE", [...resourceArgs, "--system-prompt", "EXACT_CUSTOM_177"]);
      const sys = requestMessagesJson(wire);
      assert(sys.includes("EXACT_CUSTOM_177"), sys.slice(0, 400));
      assert(!sys.includes("<tools>"), "custom system prompt should omit default <tools> section");
      return "custom --system-prompt replaced default prompt";
    });

    await runScenario("178. --append-system-prompt appears inside <addendum>", async (env) => {
      const wire = await printOnce(env, "SYS_APPEND", [...resourceArgs, "--append-system-prompt", "APPENDED_RULE_178"]);
      const sys = requestMessagesJson(wire);
      assert(sys.includes("<addendum>\\nAPPENDED_RULE_178\\n</addendum>"), sys.slice(0, 800));
      return "append prompt rendered inside <addendum>";
    });

    await runScenario("179. --no-tools renders (none) inside <tools> section on wire", async (env) => {
      const wire = await printOnce(env, "NO_TOOLS_WIRE", cliArgs("s9-oai", "mock-model", ["--no-tools"]));
      const sys = requestMessagesJson(wire);
      assert(sys.includes("<tools>\\n(none)"), sys.slice(0, 800));
      return "empty tool selection rendered (none) in <tools>";
    });

    await runScenario("180. --tools read,bash omits edit and write from <tools> section", async (env) => {
      const wire = await printOnce(env, "SUBSET_TOOLS", cliArgs("s9-oai", "mock-model", ["--tools", "read,bash"]));
      const sys = requestMessagesJson(wire);
      assert(sys.includes("- read:") && sys.includes("- bash:"), sys.slice(0, 1000));
      assert(!sys.includes("- edit:") && !sys.includes("- write:"), "excluded tools appeared in <tools>");
      return "tool subset accurately reflected in system prompt";
    });

    await runScenario("181. AGENTS.md in cwd appears inside <project_context> with file path", async (env) => {
      const agentsPath = fixture(env.cwd, "AGENTS.md", "PROJECT_GUIDELINE_181");
      const wire = await printOnce(env, "CHECK_AGENTS", [...resourceArgs, "--approve"]);
      const sys = requestMessagesJson(wire);
      assert(sys.includes("<project_context>") && sys.includes("PROJECT_GUIDELINE_181") && sys.includes(agentsPath), sys.slice(0, 1200));
      return "AGENTS.md loaded into <project_context> with path attribute";
    });

    await runScenario("182. AGENTS.md and --append-system-prompt occupy distinct XML sections", async (env) => {
      fixture(env.cwd, "AGENTS.md", "CTX_MARKER_182");
      const wire = await printOnce(env, "CHECK_BOTH", [...resourceArgs, "--approve", "--append-system-prompt", "ADD_MARKER_182"]);
      const sys = requestMessagesJson(wire);
      assert(sys.includes("<addendum>") && sys.includes("ADD_MARKER_182"), "missing addendum");
      assert(sys.includes("<project_context>") && sys.includes("CTX_MARKER_182"), "missing project_context");
      return "addendum and project_context sections both present";
    });

    await runScenario("183. RPC fork from assistant entry keeps sibling branch intact when source continues", async (env) => {
      const path = seed(env, [user("ROOT_183"), assistant("ANS_183"), user("TAIL_183"), assistant("TAIL_ANS_183")]);
      const child = await branchCopy(env, path, "e2");
      assert(child.entries.length === 2, `expected 2 forked entries, got ${child.entries.length}`);
      const src = readSession(path);
      assert(src.entries.length === 4, `source mutated: ${src.entries.length}`);
      return "forked child retained e1..e2 while source retained e1..e4";
    });

    await runScenario("184. resumed session with session_info, label, and branch_summary replays active branch", async (env) => {
      const path = seed(env, [
        { type: "session_info", name: "combo-184" },
        user("BRANCH_A_Q"),
        assistant("BRANCH_A_A"),
        label("e2", "keep-label"),
        { type: "branch_summary", fromId: "e3", summary: "SUMMARY_184", fromHook: false },
      ]);
      mock.setTurns([{ text: "COMBO_OK" }]);
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        assert((st.data as { sessionName: string }).sessionName === "combo-184", JSON.stringify(st.data));
        rpc.send({ id: "p1", type: "prompt", message: "AFTER_SUMMARY" });
        assert((await rpc.waitForResponse("p1")).success === true, "p1 failed");
        await rpc.waitFor((ev) => ev.type === "agent_end", "combo end");
        assert(requestMessagesJson(mock.requests[0]).includes("SUMMARY_184"), "branch_summary missing on wire");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "session_info name, label, and branch_summary preserved on resume";
    });

    // Settings paths are relative to the declaring scope. Exercise both the command
    // catalog and the actual provider request, with isolated project trust per run.
    for (const [name, rules, visible] of [
      ["185. exact prompt exclusion preserves siblings", ["-prompts/review.md"], false],
      ["186. directory exclusion with single file re-enabled", ["-prompts", "+prompts/review.md"], true],
      ["187. later exclusion takes precedence", ["+prompts/review.md", "-prompts"], false],
      ["188. normalized relative exclusion resolves dot segments", ["-prompts/../prompts/review.md"], false],
    ] as const) {
      await runScenario(name, async (env) => {
        fixture(env.agentDir, "prompts/review.md", "REVIEW_TEXT");
        fixture(env.agentDir, "prompts/other.md", "OTHER_TEXT");
        const names = (await commands(env)).map(c => c.name);
        assert(names.includes("review") === visible, JSON.stringify(names));
        assert(names.includes("other") === !rules.some(r => r === "-prompts"), JSON.stringify(names));
        return "catalog reflects ordered settings";
      }, { settingsObj: { prompts: rules } });
    }

    for (const [name, path, spec] of [
      ["189. configured prompt file outside prompts", "extra/task.md", "extra/task.md"],
      ["190. configured prompt directory with spaces", "more prompts/task.md", "more prompts"],
      ["191. configured file URL with escaped space", "shared docs/task.md", "url"],
      ["192. absolute prompt file path", "external/task.md", "absolute"],
    ]) {
      await runScenario(name, async (env) => {
        const file = fixture(env.agentDir, path, "SELECTED $1");
        const source = spec === "url" ? Bun.pathToFileURL(file).href : spec === "absolute" ? file : spec;
        writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ prompts: [source] })));
        const req = await printOnce(env, "/task argument");
        assert(requestUserTexts(req).at(-1) === "SELECTED argument", requestMessagesJson(req));
        if (spec === "url") {
          const names = (await commands(env, [...resourceArgs, "--no-prompt-templates"])).map(c => c.name);
          assert(!names.includes("task"), "disabled prompts included the configured file URL");
        }
        return "configured template expanded on wire";
      });
    }

    await runScenario("193. filtered project prompt yields to user prompt", async (env) => {
      fixture(env.agentDir, "prompts/review.md", "USER_BODY");
      fixture(env.cwd, ".pi/prompts/review.md", "PROJECT_BODY");
      fixture(env.cwd, ".pi/settings.json", JSON.stringify({ prompts: ["-prompts/review.md"] }));
      const req = await printOnce(env, "/review", [...resourceArgs, "--approve"]);
      assert(requestUserTexts(req).at(-1) === "USER_BODY", requestMessagesJson(req));
      return "excluded project winner no longer shadows user template";
    });

    await runScenario("194. trusted project settings resolve extra prompt relative to project config", async (env) => {
      fixture(env.cwd, ".pi/team/task.md", "TEAM_BODY");
      fixture(env.cwd, "team/task.md", "WRONG_BASE");
      fixture(env.cwd, ".pi/settings.json", JSON.stringify({ prompts: ["team"] }));
      const req = await printOnce(env, "/task", [...resourceArgs, "--approve"]);
      assert(requestUserTexts(req).at(-1) === "TEAM_BODY", requestMessagesJson(req));
      return "project config directory used";
    });

    await runScenario("195. untrusted project settings cannot inject an external template", async (env) => {
      const file = fixture(env.cwd, "external/task.md", "INJECTED");
      fixture(env.cwd, ".pi/settings.json", JSON.stringify({ prompts: [file] }));
      const names = (await commands(env, [...resourceArgs, "--no-approve"])).map(c => c.name);
      assert(!names.includes("task"), JSON.stringify(names));
      return "untrusted additions ignored";
    });

    await runScenario("196. disabling templates suppresses settings additions but keeps CLI template", async (env) => {
      fixture(env.agentDir, "team/blocked.md", "BLOCKED");
      const path = fixture(env.cwd, "manual.md", "EXPLICIT");
      const names = (await commands(env, [...resourceArgs, "--no-prompt-templates", "--prompt-template", path])).map(c => c.name);
      assert(names.includes("manual") && !names.includes("blocked"), JSON.stringify(names));
      return "CLI template survived default suppression";
    }, { settingsObj: { prompts: ["team"] } });

    await runScenario("197. excluded skill is absent from the model skill listing", async (env) => {
      for (const name of ["keep", "skip"]) {
        fixture(env.agentDir, "skills/" + name + "/SKILL.md", "---\ndescription: DESC_" + name + "\n---\nbody");
      }
      const text = requestMessagesJson(await printOnce(env, "list", [...resourceArgs, "--tools", "read"]));
      assert(text.includes("DESC_keep") && !text.includes("DESC_skip"), text);
      return "skill exclusion applied to XML";
    }, { settingsObj: { skills: ["-skills/skip"] } });

    await runScenario("198. configured skill root expands a manual invocation", async (env) => {
      const file = fixture(env.agentDir, "workflows/check/SKILL.md", "---\ndescription: Check\n---\nTASK_BODY");
      const text = requestUserTexts(await printOnce(env, "/skill:check docs")).at(-1) ?? "";
      assert(text.includes(file) && text.includes("TASK_BODY") && text.endsWith("docs"), text);
      return "configured skill body and arguments reached user turn";
    }, { settingsObj: { skills: ["workflows"] } });

    const shell = (overrides: Record<string, unknown>) => ({ type: "message", message: {
      role: "bashExecution", command: "run", output: "out", exitCode: 0, cancelled: false, truncated: false, ...overrides,
    } });
    const ran = "Ran `run`\n";
    const fenced = ran + "```\nout\n```";
    for (const [name, fields, expected] of [
      ["199. empty bash output has no empty fence", { output: "" }, ran + "(no output)"],
      ["200. nonzero bash exit appears after the fence", { exitCode: 17 }, fenced + "\n\nCommand exited with code 17"],
      ["201. cancellation takes priority over exit code", { cancelled: true, exitCode: 130 }, fenced + "\n\n(command cancelled)"],
      ["202. truncated bash reports saved output path", { truncated: true, fullOutputPath: "/tmp/run log" }, fenced + "\n\n[Output truncated. Full output: /tmp/run log]"],
      ["203. truncated bash reports spill failure", { truncated: true, fullOutputError: "disk full" }, fenced + "\n\n[Output truncated. Could not save the full output: disk full]"],
      ["204. truncation without spill metadata", { truncated: true, exitCode: null }, fenced + "\n\n[Output truncated]"],
      ["205. bash replay preserves trailing newline and Unicode", { output: "λ\n" }, ran + "```\nλ\n\n```"],
    ] as const) {
      await runScenario(name, async (env) => {
        const path = seed(env, [shell(fields)]);
        mock.setTurns([{ text: "SEEN" }]);
        const result = await runMito(bin, [...sessionArgs(path), "--mode", "json", "next"], env);
        assert(result.code === 0 && parseJsonLines(result.stdout).some(e => e.type === "agent_end"), result.stderr || result.stdout);
        const users = requestUserTexts(mock.requests[0]);
        assert(users[0] === expected && users.at(-1) === "next", JSON.stringify(users));
        return "exact bash text reached provider on resume";
      });
    }

    await runScenario("206. bash-only RPC session survives shutdown before first prompt", async (env) => {
      const path = join(env.sessionsDir, "shell.jsonl");
      const response = await rpcRequest(env, sessionArgs(path), { type: "bash", command: "printf %s SHELL_ONLY" });
      assert(response.success && existsSync(path), JSON.stringify(response));
      mock.setTurns([{ text: "OK" }]);
      const result = await runMito(bin, [...sessionArgs(path), "--print", "resume"], env);
      assert(result.code === 0 && requestUserTexts(mock.requests[0])[0] === "Ran `printf %s SHELL_ONLY`\n```\nSHELL_ONLY\n```", result.stderr);
      return "shell result persisted independently of user messages";
    });

    await runScenario("207. fork preserves excluded bash metadata without replaying it", async (env) => {
      const path = seed(env, [shell({ truncated: true, fullOutputPath: "/tmp/private", excludeFromContext: true }), user("later")]);
      const copy = await branchCopy(env, path, "e1");
      const message = copy.entries[0].message as Record<string, unknown>;
      assert(message.fullOutputPath === "/tmp/private" && message.excludeFromContext === true, copy.raw);
      mock.setTurns([{ text: "OK" }]);
      const result = await runMito(bin, [...sessionArgs(path), "--print", "resume"], env);
      assert(result.code === 0 && !requestMessagesJson(mock.requests[0]).includes("/tmp/private"), result.stderr);
      return "private spill path retained only on disk";
    });

    for (const [name, call, complete] of [
      ["208. clone retains successful nested arguments and timing", { status: "ok", durationMs: 0, arguments: { path: "a.ts" } }, true],
      ["209. clone retains nested error and elapsed time", { status: "error", error: "failed", durationMs: 28, arguments: {} }, true],
      ["210. unfinished nested call prevents a complete snapshot", { status: "unfinished", arguments: {} }, false],
      ["211. omitted nested arguments preserve byte count and incomplete state", { status: "ok", argumentsBytes: 12000 }, false],
    ] as const) {
      await runScenario(name, async (env) => {
        const child = { id: "outer/1", name: "read", ...call };
        const path = seed(env, [user("execute"), { type: "message", message: {
          role: "toolResult", toolName: "code", toolCallId: "outer", isError: false, content: [],
          nestedCalls: { calls: [child], complete: true },
        } }]);
        const copy = await branchCopy(env, path);
        const message = copy.entries[1].message as { nestedCalls: unknown };
        assert(Bun.deepEquals(message.nestedCalls, { calls: [child], complete }), copy.raw);
        return "snapshot checked in rewritten JSONL";
      });
    }

    for (const [name, fields, expected] of [
      ["212. compaction includes failed command status", { exitCode: 9 }, "Command exited with code 9"],
      ["213. compaction preserves cancellation", { cancelled: true }, "(command cancelled)"],
      ["214. compaction retains spill location", { truncated: true, fullOutputPath: "/tmp/log" }, "Full output: /tmp/log"],
    ] as const) {
      await runScenario(name, async (env) => {
        const path = seed(env, [shell(fields), shell({ output: "SECRET_SHELL", excludeFromContext: true }), user("retain"), assistant("recent")]);
        mock.setTurns([{ text: "SHELL_SUMMARY" }]);
        const response = await rpcRequest(env, sessionArgs(path), { type: "compact", keepTail: 2, customInstructions: "preserve status" });
        assert(response.success, JSON.stringify(response));
        const input = requestUserTexts(mock.requests[0]).join("\n");
        assert(input.includes(expected) && !input.includes("SECRET_SHELL") && !input.includes("recent"), input);
        assert(requestMessagesJson(mock.requests[0]).includes("preserve status"), "lost custom instructions");
        const persisted = readSession(path).entries.at(-1)!;
        assert(persisted.summary === "SHELL_SUMMARY" && persisted.firstKeptEntryId === "e3", JSON.stringify(persisted));
        return "checked summary request and kept entry";
      });
    }

    await runScenario("215. excluded shell-only prefix cannot trigger a summary", async (env) => {
      const path = seed(env, [shell({ excludeFromContext: true }), user("keep"), assistant("keep too")]);
      const before = readFileSync(path, "utf8");
      const result = await rpcRequest(env, sessionArgs(path), { type: "compact", keepTail: 2 });
      assert(!result.success && mock.requests.length === 0 && readFileSync(path, "utf8") === before, JSON.stringify(result));
      return "no provider call or persisted compaction";
    });

    await runScenario("216. compacted shell transcript reopens at the retained pair", async (env) => {
      const path = seed(env, [shell({ output: "OLD_OUTPUT" }), user("TAIL_Q"), assistant("TAIL_A")]);
      mock.setTurns([{ text: "SUMMARY_ONLY" }, { text: "AFTER" }]);
      const result = await rpcRequest(env, sessionArgs(path), { type: "compact", keepTail: 2 });
      assert(result.success, JSON.stringify(result));
      const res = await runMito(bin, [...sessionArgs(path), "--print", "next"], env);
      assert(res.code === 0, res.stderr);
      const wire = requestMessagesJson(mock.requests[1]);
      assert(wire.includes("SUMMARY_ONLY") && wire.includes("TAIL_Q") && wire.includes("TAIL_A") && !wire.includes("OLD_OUTPUT"), wire);
      return "summary replaced exactly the shell prefix";
    });

    const routerState = (token: string) => ({
      type: "custom", customType: "pi.virtual-model-state", data: { provider: "router", modelId: "auto", state: { token } },
    });
    await runScenario("217. virtual model state stays branch-local on fork", async (env) => {
      const path = seed(env, [user("q"), routerState("route-one"), assistant("a"), routerState("route-two")]);
      const child = await branchCopy(env, path, "e3");
      assert(Bun.deepEquals(child.entries[1].data, routerState("route-one").data) && !child.raw.includes("route-two"), child.raw);
      return "fork kept only router state through target";
    });

    await runScenario("218. private router state is absent from provider messages on resume", async (env) => {
      const path = seed(env, [user("VISIBLE"), routerState("PRIVATE_ROUTE"), assistant("reply")]);
      mock.setTurns([{ text: "OK" }]);
      const res = await runMito(bin, [...sessionArgs(path), "--print", "continue"], env);
      assert(res.code === 0, res.stderr);
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("VISIBLE") && !wire.includes("PRIVATE_ROUTE"), wire);
      return "routing metadata stayed out of model context";
    });

    await runScenario("219. compaction isolates virtual router state from the summarizer", async (env) => {
      const path = seed(env, [user("EARLY"), routerState("PRIVATE_ROUTE"), assistant("answer"), user("recent"), assistant("tail")]);
      mock.setTurns([{ text: "COMPACTED" }]);
      const res = await rpcRequest(env, sessionArgs(path), { type: "compact", keepTail: 2 });
      assert(res.success, JSON.stringify(res));
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("EARLY") && !wire.includes("PRIVATE_ROUTE"), wire);
      assert(readSession(path).raw.includes("PRIVATE_ROUTE"), "router state was erased");
      return "router history retained outside summary input";
    });

    for (const [name, status, reason] of [
      ["220. disabled retries settle rate limit and accept a new prompt", 429, "rate limit exceeded"],
      ["221. disabled retries settle overloaded response and accept a new prompt", 503, "overloaded_error"],
      ["222. nonretryable invalid input ends once before next prompt", 400, "invalid parameter"],
    ] as const) {
      await runScenario(name, async (env) => {
        const path = join(env.sessionsDir, "recover.jsonl");
        mock.setTurns([{ httpStatus: status, httpBody: JSON.stringify({ error: { message: reason } }) }, { text: "RECOVERED" }]);
        const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
        try {
          for (const id of ["first", "second"]) {
            rpc.send({ id, type: "prompt", message: id });
            assert((await rpc.waitForResponse(id)).success, id);
            await rpc.waitFor(e => e.type === "agent_settled", id);
            assert(mock.requests.length === (id === "first" ? 1 : 2), "unexpected automatic retry");
          }
          const stops = entriesOfRole(readSession(path).entries, "assistant").map(e => (e.message as { stopReason: string }).stopReason);
          assert(Bun.deepEquals(stops, ["error", "stop"]), JSON.stringify(stops));
          const terminal = rpc.transcript.filter(e => ["agent_end", "agent_settled", "auto_retry_start"].includes(String(e.type)));
          assert(terminal.map(e => e.type).join(",") === "agent_end,agent_settled,agent_end,agent_settled", JSON.stringify(terminal));
        } finally {
          assert((await rpc.close()) === 0, rpc.stderr);
        }
        return "one terminal pair per prompt with clean re-entry";
      });
    }

    for (const [name, kind, mode] of [
      ["223. steering batch persists both messages once", "steer", "set_steering_mode"],
      ["224. follow-up batch persists both messages once", "follow_up", "set_follow_up_mode"],
    ]) {
      await runScenario(name, async (env) => {
        const gate = makeGate();
        const path = join(env.sessionsDir, "batch.jsonl");
        mock.setTurns([{ text: "initial", hold: gate.hold }, { text: "batch" }]);
        const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
        try {
          rpc.send({ id: "mode", type: mode, mode: "all" });
          assert((await rpc.waitForResponse("mode")).success, mode);
          rpc.send({ id: "start", type: "prompt", message: "root" });
          await waitUntil(() => mock.requests.length === 1, 5000, "initial request");
          for (const id of ["one", "two"]) {
            rpc.send({ id, type: kind, message: id });
            assert((await rpc.waitForResponse(id)).success, id);
          }
          gate.release();
          await rpc.waitFor(e => e.type === "agent_settled", kind);
          const users = entriesOfRole(readSession(path).entries, "user").map(entryMessageText);
          assert(Bun.deepEquals(users, ["root", "one", "two"]), JSON.stringify(users));
          assert(mock.requests.length === 2 && Bun.deepEquals(requestUserTexts(mock.requests[1]), users), "unexpected batch request");
        } finally {
          gate.release();
          assert((await rpc.close()) === 0, rpc.stderr);
        }
        return "one batch, ordered messages on disk and wire";
      });
    }

    for (const [name, file] of [
      ["225. system file change takes effect on session resume", "SYSTEM.md"],
      ["226. appended instructions change on session resume", "APPEND_SYSTEM.md"],
      ["227. project context change takes effect on session resume", "AGENTS.md"],
    ]) {
      await runScenario(name, async (env) => {
        const path = join(env.sessionsDir, "changing.jsonl");
        mock.setTurns([{ text: "first" }, { text: "second" }]);
        for (const token of ["OLD_INSTRUCTIONS", "NEW_INSTRUCTIONS"]) {
          fixture(env.agentDir, file, token);
          const res = await runMito(bin, [...resourceArgs, "--session", path, "--print", "go"], env);
          assert(res.code === 0, res.stderr);
        }
        const before = requestMessagesJson(mock.requests[0]);
        const after = requestMessagesJson(mock.requests[1]);
        assert(before.includes("OLD_INSTRUCTIONS") && after.split("NEW_INSTRUCTIONS").length === 2 && !after.includes("OLD_INSTRUCTIONS"), after);
        return "only current instructions on second wire request";
      });
    }

    for (const [name, total, enabled, compact] of [
      ["228. usage exactly at the reserve threshold does not compact", 111616, true, false],
      ["229. usage above reserve compacts once without retrying the completed turn", 111617, true, true],
      ["230. disabled compaction ignores usage above reserve", 111617, false, false],
    ] as const) {
      await runScenario(name, async (env) => {
        // The last user input alone fills the default keepRecentTokens budget.
        const path = seed(env, [user("EARLY_CONTEXT"), assistant("EARLY_REPLY")]);
        const tail = "KEEP_RECENT_" + "x".repeat(80000);
        mock.setTurns([{ text: "FINAL_ANSWER", usage: { input: total - 1, output: 1, total } }, { text: "AUTO_SUMMARY" }]);
        const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
        try {
          rpc.send({ id: "turn", type: "prompt", message: tail });
          assert((await rpc.waitForResponse("turn")).success, "turn did not start");
          await rpc.waitFor(e => e.type === "agent_settled", "threshold settlement");
          const events = rpc.transcript.filter(e => String(e.type).startsWith("compaction_")).map(e => e.type);
          assert(Bun.deepEquals(events, compact ? ["compaction_start", "compaction_end"] : []), JSON.stringify(events));
          assert(mock.requests.length === (compact ? 2 : 1), "unexpected request count");
          const rows = readSession(path).entries;
          const summaries = rows.filter(e => e.type === "compaction");
          assert(summaries.length === Number(compact), "unexpected persisted summary count");
          assert(entriesOfRole(rows, "assistant").filter(e => entryMessageText(e) === "FINAL_ANSWER").length === 1, "lost or duplicated final answer");
          if (compact) {
            const summary = summaries[0];
            const kept = rows.find(e => e.id === summary.firstKeptEntryId);
            assert(summary.summary === "AUTO_SUMMARY" && summary.tokensBefore === total && kept && entryMessageText(kept) === tail, JSON.stringify(summary));
            const wire = requestMessagesJson(mock.requests[1]);
            assert(wire.includes("EARLY_CONTEXT") && !wire.includes("KEEP_RECENT_"), "incorrect summary boundary");
          }
        } finally {
          assert((await rpc.close()) === 0, rpc.stderr);
        }
        return "verified threshold, event count, and durable history";
      }, { settingsObj: { autoCompact: enabled } });
    }

    await runScenario("231. registered virtual selection yields to explicit physical override on first prompt", async (env) => {
      const ext = fixture(env.cwd, "router.ts", [
        "export default function(pi) {",
        "  pi.registerVirtualModel({ provider: 'router', id: 'auto', name: 'Auto',",
        "    route() { throw new Error('unexpected route for explicit physical model'); } });",
        "}",
      ].join("\n"));
      const path = seed(env, [{ type: "model_change", provider: "router", modelId: "auto" }, user("earlier"), assistant("prior")]);
      const args = [...sessionArgs(path), "-e", ext];
      const state = await rpcRequest(env, args, { type: "get_state" });
      assert(state.success && readSession(path).entries.length === 3, "opening changed the branch");
      mock.setTurns([{ text: "one" }, { text: "two" }]);
      for (const text of ["first", "second"]) {
        const res = await runMito(bin, [...args, "--print", text], env);
        assert(res.code === 0, res.stderr);
      }
      const changes = readSession(path).entries.filter(e => e.type === "model_change");
      assert(changes.length === 2 && changes[1].provider === "s9-oai" && changes[1].modelId === "mock-model", JSON.stringify(changes));
      assert(mock.requests.length === 2 && mock.requests.every(r => r.body.model === "mock-model"), "wrong routed model");
      return "registered router overridden once on the active branch";
    });

    await runScenario("232. resumed thinking override is recorded once when the next turn starts", async (env) => {
      const path = seed(env, [{ type: "thinking_level_change", thinkingLevel: "low" }, user("earlier"), assistant("prior")]);
      const args = cliArgs("s9-oai", "reasoning-model", ["--session", path, "--thinking", "high"]);
      mock.setTurns([{ text: "one" }, { text: "two" }]);
      for (const text of ["first", "second"]) {
        const result = await runMito(bin, [...args, "--print", text], env);
        assert(result.code === 0, result.stderr);
      }
      const levels = readSession(path).entries.filter(e => e.type === "thinking_level_change").map(e => e.thinkingLevel);
      assert(Bun.deepEquals(levels, ["low", "high"]), JSON.stringify(levels));
      return "no duplicate thinking change";
    });

    await runScenario("233. resume rebuilds executable tool declarations and instructions together", async (env) => {
      const path = join(env.sessionsDir, "tools.jsonl");
      mock.setTurns([{ text: "one" }, { text: "two" }]);
      for (const tool of ["read", "bash"]) {
        const result = await runMito(bin, [...resourceArgs, "--session", path, "--tools", tool, "--print", "go"], env);
        assert(result.code === 0, result.stderr);
      }
      const req = mock.requests[1];
      const sys = requestMessagesJson(req);
      assert(sys.includes("- bash:") && !sys.includes("- read:") && sys.split("<cwd>").length === 2, sys);
      const tools = req.body.tools as { function: { name: string } }[];
      assert(tools.length === 1 && tools[0].function.name === "bash", JSON.stringify(tools));
      return "updated tool prompt matched the actual provider declaration";
    });

    await runScenario("234. explicit skill file re-enables one member of an excluded directory", async (env) => {
      for (const name of ["one", "two"]) {
        fixture(env.agentDir, "skills/" + name + "/SKILL.md", "---\ndescription: Workflow_" + name + "\n---\nbody");
      }
      const wire = await printOnce(env, "check", [...resourceArgs, "--tools", "read"]);
      const text = requestMessagesJson(wire);
      assert(text.includes("Workflow_one") && !text.includes("Workflow_two"), text);
      return "last matching override wins for the skill file";
    }, { settingsObj: { skills: ["-skills", "+skills/one/SKILL.md"] } });

    await runScenario("235. failed threshold summary ends once without replacing the completed answer", async (env) => {
      const path = seed(env, [user("old"), assistant("answer")]);
      mock.setTurns([{ text: "FINAL", usage: { input: 112000, output: 1 } }, { text: "", finishReason: "length" }]);
      const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      try {
        rpc.send({ id: "turn", type: "prompt", message: "x".repeat(80000) });
        assert((await rpc.waitForResponse("turn")).success, "prompt rejected");
        await rpc.waitFor(e => e.type === "agent_settled", "failed summary");
        const ended = rpc.transcript.filter(e => e.type === "compaction_end");
        assert(ended.length === 1 && /fail|cap/i.test(String(ended[0].errorMessage)), JSON.stringify(ended));
        const rows = readSession(path).entries;
        assert(mock.requests.length === 2 && !rows.some(e => e.type === "compaction") && entryMessageText(rows.at(-1)!) === "FINAL", "failed summary changed history");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "failure settled without retry or invalid compaction";
    });

    await runScenario("236. tool batch isolates disallowed and malformed calls from a valid sibling", async (env) => {
      mock.setTurns([{ toolCalls: [
        { id: "denied", name: "write", arguments: { path: "unsafe.txt", content: "blocked" } },
        { id: "bad", name: "read", arguments: "{bad" },
        { id: "good", name: "read", arguments: { path: "a.txt" } },
      ] }, { text: "DONE" }]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", ["--mode", "json", "--tools", "read", "run batch"]), env);
      assert(res.code === 0 && !existsSync(join(env.cwd, "unsafe.txt")), res.stderr);
      const toolEnds = parseJsonLines(res.stdout).filter(e => e.type === "tool_execution_end");
      assert(Bun.deepEquals(toolEnds.map(e => [e.toolCallId, e.isError]), [["denied", true], ["bad", true], ["good", false]]), JSON.stringify(toolEnds));
      assert(mock.requests.length === 2 && requestMessagesJson(mock.requests[1]).includes("ALPHA_FILE_CONTENT"), "missing valid result");
      return "only the permitted, valid tool ran";
    });

    // Record extension activity separately from RPC events. An invalid call still
    // emits a result on the wire, but neither tool hook nor execute should run.
    async function schemaRound(env: IsolatedEnv, calls: ToolCallTurn[]) {
      const log = join(env.root, "tool-log");
      const ext = fixture(env.root, "validation.mjs", `
        import { appendFileSync } from "node:fs";
        const record = (...parts) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(parts) + "\\n");
        export default pi => {
          for (const event of ["tool_call", "tool_result"]) {
            pi.on(event, ev => { record(event, ev.toolCallId, ev.input); });
          }
          pi.registerTool({
            name: "choose", label: "Choose", description: "Select a mode",
            parameters: {
              type: "object", required: ["mode"], additionalProperties: false,
              properties: {
                mode: { type: "string", enum: ["fast", "slow"] },
                count: { type: "integer" }, active: { type: "boolean" },
                tags: { type: "array", items: { type: "string" } }, values: { type: "array" }
              }
            },
            execute: async (id, params) => {
              record("execute", id, params);
              return { content: [{ type: "text", text: JSON.stringify(params) }] };
            }
          });
        };
      `);
      mock.setTurns([{ toolCalls: calls }, { text: "ANSWER" }]);
      const tools = [...new Set(calls.map(c => c.name))].join(",");
      const args = cliArgs("s9-oai", "mock-model", ["--tools", tools, "-e", ext, "--mode", "rpc"]);
      const rpc = new RpcClient(bin, args.filter(arg => arg !== "--no-extensions"), env);
      try {
        rpc.send({ id: "round", type: "prompt", message: "use tools" });
        assert((await rpc.waitForResponse("round")).success, rpc.stderr);
        await rpc.waitFor(e => e.type === "agent_settled", "tool round");
        const ends = rpc.transcript.filter(e => e.type === "tool_execution_end");
        assert(mock.requests.length === 2 && ends.length === calls.length, rpc.stderr || JSON.stringify(ends));
        const messages = mock.requests[1].body.messages as Record<string, unknown>[];
        const results = messages.filter(m => m.role === "tool");
        assert(Bun.deepEquals(results.map(m => m.tool_call_id), calls.map(c => c.id)), JSON.stringify(results));
        const trace: [string, string, unknown][] = existsSync(log)
          ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
        return { ends, texts: results.map(m => contentText(m.content)), trace };
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
    }

    for (const [title, name, args, detail] of [
      ["237. schema requires read path", "read", {}, "path: missing"],
      ["238. schema rejects nonnumeric read limit", "read", { path: "a.txt", limit: "many" }, "limit: expected number, got string"],
      ["239. schema requires write content", "write", { path: "unsafe.txt" }, "content: missing"],
      ["240. schema rejects write object content", "write", { path: "unsafe.txt", content: {} }, "content: expected string"],
      ["241. schema checks nested edit pairs", "edit", { path: "a.txt", edits: [{ oldText: "ALPHA" }] }, "edits.0.newText: missing"],
      ["242. schema rejects bash timeout before side effects", "bash", { command: "touch unsafe.txt", timeout: {} }, "timeout: expected number"],
      ["243. schema requires grep pattern", "grep", { path: "." }, "pattern: missing"],
      ["244. schema rejects find array pattern", "find", { pattern: ["*"] }, "pattern: expected string"],
      ["245. schema rejects ls object path", "ls", { path: {} }, "path: expected string"],
      ["246. schema checks required extension option", "choose", {}, "mode: missing"],
      ["247. schema rejects unknown enum value", "choose", { mode: "turbo" }, 'mode: expected one of ["fast","slow"]'],
      ["248. schema rejects extra field on closed tool", "choose", { mode: "fast", typo: 1 }, "typo: unknown field"],
      ["249. schema rejects invalid boolean", "choose", { mode: "fast", active: "perhaps" }, "active: expected boolean"],
    ] as const) {
      await runScenario(title, async env => {
        const { ends, texts, trace } = await schemaRound(env, [
          { id: "invalid", name, arguments: args },
          { id: "control", name: "choose", arguments: { mode: "slow" } },
        ]);
        assert(ends[0].isError === true && ends[1].isError === false, JSON.stringify(ends));
        assert(texts[0].startsWith(`Validation failed for tool "${name}":\n  - ${detail}`) &&
          texts[0].endsWith("Received arguments:\n" + JSON.stringify(args, null, 2)), texts[0]);
        assert(JSON.parse(texts[1]).mode === "slow", texts[1]);
        assert(Bun.deepEquals(trace.map(([event, id]) => [event, id]), [
          ["tool_call", "control"], ["execute", "control"], ["tool_result", "control"],
        ]), JSON.stringify(trace));
        assert(!existsSync(join(env.cwd, "unsafe.txt")), "invalid call touched the filesystem");
        return "only the valid sibling ran and fired hooks, model received both results";
      });
    }

    for (const [title, raw, expected] of [
      ["250. schema coerces string integer", { count: "42" }, { count: 42 }],
      ["251. schema coerces string boolean", { active: "false" }, { active: false }],
      ["252. schema wraps scalar array member", { tags: "blue" }, { tags: ["blue"] }],
      ["253. schema omits optional null", { count: null }, {}],
      ["254. schema preserves valid arrays and false values", { tags: ["a", "β"], active: false }, { tags: ["a", "β"], active: false }],
    ] as const) {
      await runScenario(title, async env => {
        const args = { mode: "fast", ...raw };
        const normalized = { mode: "fast", ...expected };
        const { ends, texts, trace } = await schemaRound(env, [{ id: "valid", name: "choose", arguments: args }]);
        assert(!ends[0].isError && Bun.deepEquals(JSON.parse(texts[0]), normalized), texts[0]);
        assert(Bun.deepEquals(trace, ["tool_call", "execute", "tool_result"].map(event => [event, "valid", normalized])), JSON.stringify(trace));
        const rows = readSession(jsonlFiles(env)[0]).entries;
        const original = entriesOfRole(rows, "assistant")[0].message as { content: { arguments: unknown }[] };
        assert(Bun.deepEquals(original.content[0].arguments, args), JSON.stringify(original));
        return "hooks and execution saw coerced values, transcript retained raw arguments";
      });
    }

    for (const [title, payload] of [
      ["255. schema accepts legacy top-level edit", { oldText: "ALPHA", newText: "NEW" }],
      ["256. schema accepts stringified edit array", { edits: '[{"oldText":"ALPHA","newText":"NEW"}]' }],
      ["257. schema accepts a single edit object", { edits: { oldText: "ALPHA", newText: "NEW" } }],
    ] as const) {
      await runScenario(title, async env => {
        const { ends, trace } = await schemaRound(env, [{ id: "edit", name: "edit", arguments: { path: "a.txt", ...payload } }]);
        assert(!ends[0].isError && readFileSync(join(env.cwd, "a.txt"), "utf8") === "NEW_FILE_CONTENT\n", JSON.stringify(ends));
        assert(Bun.deepEquals(trace[0][2], { path: "a.txt", edits: [{ oldText: "ALPHA", newText: "NEW" }] }), JSON.stringify(trace));
        return "normalized edit reached hook and changed file";
      });
    }

    await runScenario("258. schema preserves extra fields for open tools", async env => {
      const args = { path: "a.txt", limit: "1", extra: { keep: true } };
      const { ends, trace, texts } = await schemaRound(env, [{ id: "read", name: "read", arguments: args }]);
      assert(!ends[0].isError && texts[0].includes("ALPHA_FILE_CONTENT"), texts[0]);
      assert(Bun.deepEquals(trace[0][2], { ...args, limit: 1 }), JSON.stringify(trace));
      return "extra property preserved alongside numeric coercion";
    });

    for (const [title, project] of [
      ["259. filtered user prompt yields to same-scope explicit path", false],
      ["260. filtered project prompt yields to same-scope explicit path", true],
    ] as const) {
      await runScenario(title, async env => {
        const base = project ? join(env.cwd, ".pi") : env.agentDir;
        fixture(base, "prompts/shared.md", "EXCLUDED");
        fixture(base, "team/shared.md", "SELECTED $1");
        fixture(base, "settings.json", JSON.stringify({ prompts: ["-prompts/shared.md", "team"] }));
        const req = await printOnce(env, "/shared item", [...resourceArgs, "--approve"]);
        assert(requestUserTexts(req).at(-1) === "SELECTED item", requestMessagesJson(req));
        return "explicit prompt expanded after filtering";
      });
    }

    await runScenario("261. filtered skill yields to same-name explicit skill", async env => {
      for (const dir of ["skills", "team"]) {
        fixture(env.agentDir, dir + "/shared/SKILL.md", "---\ndescription: Shared\n---\nBODY_" + dir);
      }
      const req = await printOnce(env, "/skill:shared");
      const text = requestUserTexts(req).at(-1) ?? "";
      assert(text.includes("BODY_team") && !text.includes("BODY_skills"), text);
      return "explicit skill loaded despite same name in excluded directory";
    }, { settingsObj: { skills: ["team", "-skills/shared"] } });

    await runScenario("262. resumed session in a different cwd replaces generated instructions", async env => {
      const path = join(env.sessionsDir, "moving.jsonl");
      const moved = join(env.root, "new place");
      fixture(env.cwd, "AGENTS.md", "ORIGINAL_PROJECT");
      fixture(moved, "AGENTS.md", "CURRENT_PROJECT");
      mock.setTurns([{ text: "PREVIOUS_REPLY" }, { text: "NEW_REPLY" }]);
      for (const cwd of [env.cwd, moved]) {
        const res = await runMito(bin, [...resourceArgs, "--approve", "--session", path, "--print", "continue"], { ...env, cwd });
        assert(res.code === 0, res.stderr);
      }
      assert(requestMessagesJson(mock.requests[0]).includes("ORIGINAL_PROJECT"), "original context missing");
      const wire = requestMessagesJson(mock.requests[1]);
      assert(wire.includes("PREVIOUS_REPLY") && wire.includes("CURRENT_PROJECT") && wire.includes(moved) &&
        !wire.includes("ORIGINAL_PROJECT") && !wire.includes(env.cwd) && wire.split("<cwd>").length === 2, wire);
      return "history retained with only the new project context and cwd";
    });

    await runScenario("263. completed answer over context window compacts without a retry", async env => {
      const path = seed(env, [user("EARLY"), assistant("EARLY_REPLY")]);
      mock.setTurns([{ text: "ANSWER_TO_KEEP", usage: { input: 128001, output: 1 } }, { text: "OVERFLOW_SUMMARY" }]);
      const result = await runMito(bin, [...sessionArgs(path), "--mode", "json", "x".repeat(80000)], env);
      const rows = readSession(path).entries;
      assert(result.code === 0 && mock.requests.length === 2, result.stderr || "wrong number of requests");
      assert(entriesOfRole(rows, "assistant").filter(e => entryMessageText(e) === "ANSWER_TO_KEEP").length === 1, "answer lost");
      assert(rows.at(-1)?.type === "compaction" && rows.at(-1)?.summary === "OVERFLOW_SUMMARY", "summary missing");
      assert(requestMessagesJson(mock.requests[1]).includes("EARLY_REPLY"), "incorrect summary input");
      return "answer persisted once followed by a summary";
    });

    await runScenario("264. schema validation guards direct MCP dispatch and coerces valid sibling", async env => {
      const log = join(env.root, "mcp-calls");
      const server = fixture(env.root, "mcp.mjs", `
        import { createInterface } from "node:readline";
        import { appendFileSync } from "node:fs";
        for await (const line of createInterface({ input: process.stdin })) {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) continue;
          let result = {};
          if (method === "initialize") result = {
            protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1" }
          };
          if (method === "tools/list") result = { tools: [{ name: "count", description: "Count", inputSchema: {
            type: "object", required: ["n"], properties: { n: { type: "integer" } }
          } }] };
          if (method === "tools/call") {
            appendFileSync(${JSON.stringify(log)}, JSON.stringify(params.arguments) + "\\n");
            result = { content: [{ type: "text", text: "COUNT=" + params.arguments.n }] };
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }
      `);
      fixture(env.agentDir, "mcp.json", JSON.stringify({ mcpServers: {
        demo: { command: process.execPath, args: [server], exposure: "direct" },
      } }));
      const name = "mcp__demo__count";
      mock.setTurns([{ toolCalls: [
        { id: "bad", name, arguments: {} }, { id: "good", name, arguments: { n: "12" } },
      ] }, { text: "DONE" }]);
      const args = cliArgs("s9-oai", "mock-model", ["--print", "count"]).filter(arg => arg !== "--no-mcp");
      const res = await runMito(bin, args, env);
      assert(res.code === 0 && mock.requests.length === 2 && existsSync(log), res.stderr || res.stdout);
      const wire = requestMessagesJson(mock.requests[1]);
      assert(wire.includes("n: missing") && wire.includes("COUNT=12"), wire);
      assert(readFileSync(log, "utf8") === '{"n":12}\n', "unexpected MCP dispatch");
      return "MCP server received one call with a numeric n";
    });

    for (const [title, output, enabled, retry] of [
      ["265. recoverable length stop retries with summary and omits partial text", 10, true, true],
      ["266. length stop at desired output limit keeps answer", 4096, true, false],
      ["267. disabled compaction leaves a short length stop untouched", 10, false, false],
    ] as const) {
      await runScenario(title, async env => {
        const path = seed(env, [user("HISTORY"), assistant("OLD_REPLY")]);
        mock.setTurns([
          { text: "PARTIAL_TEXT", finishReason: "length", usage: { input: 100, output } },
          { text: "RETRY_SUMMARY" }, { text: "RECOVERED" },
        ]);
        const res = await runMito(bin, [...sessionArgs(path), "--mode", "json", "finish"], env);
        assert(res.code === (retry ? 0 : 1) && mock.requests.length === (retry ? 3 : 1), res.stderr || res.stdout);
        assert(res.stderr.includes("stopReason=length") === !retry, res.stderr);
        const rows = readSession(path).entries;
        assert(rows.filter(e => e.type === "compaction").length === Number(retry), "unexpected compaction count");
        assert(entryMessageText(rows.at(-1)!) === (retry ? "RECOVERED" : "PARTIAL_TEXT"), "wrong final answer");
        if (retry) {
          const summary = requestMessagesJson(mock.requests[1]);
          const next = requestMessagesJson(mock.requests[2]);
          assert(summary.includes("OLD_REPLY") && !summary.includes("PARTIAL_TEXT"), summary);
          assert(next.includes("RETRY_SUMMARY") && !next.includes("PARTIAL_TEXT"), next);
        }
        return "verified provider requests and persisted history at output limit";
      }, { settingsObj: { autoCompact: enabled } });
    }

    await runScenario("268. second short length stop exhausts the recovery budget", async env => {
      const partial = { text: "PARTIAL", finishReason: "length", usage: { input: 100, output: 3 } };
      mock.setTurns([partial, { text: "SUMMARY" }, partial]);
      const res = await runMito(bin, cliArgs("s9-oai", "mock-model", ["--mode", "json", "go"]), env);
      const ends = parseJsonLines(res.stdout).filter(e => e.type === "compaction_end");
      assert(res.code === 1 && res.stderr.includes("stopReason=length"), res.stderr);
      assert(mock.requests.length === 3 && ends.length === 2, JSON.stringify(ends));
      assert(String(ends[1].errorMessage).startsWith("Truncated response recovery failed"), JSON.stringify(ends));
      return "one summary, one retry and terminal failure";
    });

    await runScenario("269. schema wraps an unconstrained array scalar", async env => {
      const { texts, trace } = await schemaRound(env, [
        { id: "array", name: "choose", arguments: { mode: "fast", values: 42 } },
      ]);
      const expected = { mode: "fast", values: [42] };
      assert(Bun.deepEquals(JSON.parse(texts[0]), expected) && Bun.deepEquals(trace[0][2], expected), texts[0]);
      return "array without items accepted a numeric element";
    });

    for (const [title, stale] of [
      ["270. terminal error compacts from the preceding successful usage", false],
      ["271. terminal error ignores usage retained across compaction", true],
    ] as const) {
      await runScenario(title, async env => {
        const prior = assistant("OLD_ANSWER");
        const path = seed(env, [
          user("EARLY_INPUT"),
          { ...prior, message: { ...prior.message, usage: { input: 112000, output: 1, totalTokens: 112001 } } },
          ...(stale ? [{ type: "compaction", summary: "PREVIOUS", firstKeptEntryId: "e2", tokensBefore: 112001 }] : []),
        ]);
        mock.setTurns([{ httpStatus: 401, httpBody: '{"error":{"message":"invalid_api_key"}}' }, { text: "AFTER_ERROR" }]);
        const rpc = new RpcClient(bin, [...sessionArgs(path), "--mode", "rpc"], env);
        try {
          rpc.send({ id: "error", type: "prompt", message: "x".repeat(80000) });
          assert((await rpc.waitForResponse("error")).success, rpc.stderr);
          await rpc.waitFor(e => e.type === "agent_settled", "error settlement");
          const rows = readSession(path).entries;
          const last = entriesOfRole(rows, "assistant").at(-1)?.message as Record<string, unknown>;
          assert(last.stopReason === "error", JSON.stringify(last));
          assert(mock.requests.length === (stale ? 1 : 2), "unexpected number of requests");
          const summaries = rows.filter(row => row.type === "compaction").map(row => row.summary);
          assert(Bun.deepEquals(summaries, [stale ? "PREVIOUS" : "AFTER_ERROR"]), JSON.stringify(summaries));
        } finally {
          assert((await rpc.close()) === 0, rpc.stderr);
        }
        return "checked the usage boundary and preserved the failed turn";
      });
    }

    // ======================================================================
    // Phase 3: cache-warmer live parity (upstream cache-warmer.test.ts)
    // ======================================================================

    await runScenario("272. cacheWarming=off settings suppresses scheduled warm request despite profitable model", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-off.jsonl");
      mock.setTurns([
        { text: "CACHE_OFF_A", usage: { input: 12, output: 5, cacheRead: 100000, cacheWrite: 500 } },
        { text: "CACHE_OFF_B" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "CACHE_OFF_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "cache off p1");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "cache off p1 settled");
        await Bun.sleep(1150);
        rpc.send({ id: "p2", type: "prompt", message: "CACHE_OFF_PROMPT_2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "cache off p2");
        assert(mock.requests.length === 2, `off settings issued ${mock.requests.length} requests`);
        assert(cacheWarmRequestCount(mock.requests) === 0, "cacheWarming=off still issued max_tokens=1 warm request");
        assert(usageEntriesOfKind(sessPath, "cache_warm").length === 0, "off settings persisted cache_warm usage");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "cacheWarming=off suppressed warming even with a profitable cache-model";
    }, { settingsObj: { cacheWarming: "off" } });

    await runScenario("273. cacheWarming=idle schedules and emits max_tokens=1 warm replay with persisted usage", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-idle.jsonl");
      mock.setTurns([
        { text: "CACHE_IDLE_A", usage: { input: 12, output: 5, cacheRead: 100000, cacheWrite: 500 } },
        { text: "WARM_REPLY", usage: { input: 0, output: 1, cacheRead: 100000 } },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "CACHE_IDLE_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "cache idle p1");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "cache idle p1 settled");
        const updateBaseline = rpc.transcript.filter((e) => e.type === "message_update").length;
        await waitUntil(() => cacheWarmRequestCount(mock.requests) === 1, 8_000, "prompt-independent idle cache warm");
        assert(mock.requests.length === 2, `expected real+warm requests without another prompt, got ${mock.requests.length}`);
        const warmReq = mock.requests[1];
        assert(warmReq.body.max_tokens === 1, `warm request max_tokens=${String(warmReq.body.max_tokens)}`);
        assert(warmReq.body.model === "cache-model", `warm request model=${String(warmReq.body.model)}`);
        const warmUsers = requestUserTexts(warmReq);
        assert(Bun.deepEquals(warmUsers, ["CACHE_IDLE_PROMPT_1"]), `warm replay messages=${JSON.stringify(warmUsers)}`);
        assert(!requestMessagesJson(warmReq).includes("WARM_REPLY"), "warm replay included the assistant reply it was meant to preserve the prefix before");
        await waitUntil(() => usageEntriesOfKind(sessPath, "cache_warm").length === 1, 4_000, "cache_warm usage entry");
        const assts = entriesOfRole(readSession(sessPath).entries, "assistant");
        assert(assts.length === 1 && !assts.some((a) => entryMessageText(a) === "WARM_REPLY"), "warm reply leaked into conversation messages");
        assert(rpc.transcript.filter((e) => e.type === "message_update").length === updateBaseline, "warm refresh leaked MessageUpdate events into the session transcript");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "idle mode replayed prompt cache with max_tokens=1 and recorded cache_warm usage without another prompt or leaked updates";
    }, { settingsObj: { cacheWarming: "idle" } });

    await runScenario("274. idle warming repeats across cycles and preserves session options each refresh", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-repeat.jsonl");
      const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3 };
      writeFileSync(sessPath, [
        { type: "session", version: 3, id: "cache-repeat", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd },
        { type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "Read an earlier file" }], timestamp: 1 } },
        { type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "retained-tool-args.txt" } }], api: "openai-completions", provider: "s9-oai", model: "cache-model", stopReason: "toolUse", usage, timestamp: 2 } },
        { type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "Earlier file contents" }], isError: false, timestamp: 3 } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      const warmTurn = { text: "WARM_REPEAT", usage: { input: 0, output: 1, cacheRead: 100000 } };
      mock.setTurns([
        { text: "REPEAT_A", usage: { input: 12, output: 5, cacheRead: 100000 } },
        warmTurn,
        warmTurn,
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "REPEAT_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "repeat p1");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "repeat p1 settled");
        const updates = rpc.transcript.filter((e) => e.type === "message_update").length;
        await waitUntil(() => usageEntriesOfKind(sessPath, "cache_warm").length === 2, 8_000, "two idle refreshes after one prompt");
        assert(mock.requests.length === 3 && cacheWarmRequestCount(mock.requests) === 2, "expected one real request and two idle refreshes");
        const [original, ...refreshes] = mock.requests;
        assert(requestMessagesJson(original).includes("retained-tool-args.txt"), "the real request dropped the seeded tool arguments");
        assert(refreshes.every((r) => r.body.model === original.body.model
          && r.headers["user-agent"] === original.headers["user-agent"]
          && Bun.deepEquals(r.body.messages, original.body.messages)), "warm refresh changed the captured request context or client identity");
        const usages = usageEntriesOfKind(sessPath, "cache_warm");
        assert(usages.every((u) => u.provider === "s9-oai" && u.model === "cache-model"), `usage entries mismatch: ${JSON.stringify(usages)}`);
        assert(rpc.transcript.filter((e) => e.type === "message_update").length === updates, "warm refresh leaked MessageUpdate events");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "two consecutive idle refresh cycles fired without extra trigger prompts, preserved request options, and persisted 2 usage entries";
    }, { settingsObj: { cacheWarming: "idle" } });

    await runScenario("275. safe refresh deadline is computed from response completion after a slow response", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-deadline.jsonl");
      const gate = makeGate();
      mock.setTurns([
        { text: "DEADLINE_A", usage: { input: 12, output: 5, cacheRead: 100000 }, hold: gate.hold },
        { text: "WARM_REPLY", usage: { input: 0, output: 1, cacheRead: 100000 } },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "DEADLINE_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await gate.entered;
        // Hold the response past the 6s safe-deadline cutoff computed from prompt start.
        await Bun.sleep(6500);
        gate.release();
        await rpc.waitFor((ev) => ev.type === "agent_end", "deadline slow p1", 20_000);
        await rpc.waitFor((ev) => ev.type === "agent_settled", "deadline slow p1 settled");
        await waitUntil(() => cacheWarmRequestCount(mock.requests) === 1, 8_000, "fresh-deadline cache warm after slow response");
        assert(mock.requests.length === 2, `fresh deadline issued ${mock.requests.length} requests`);
        await waitUntil(() => usageEntriesOfKind(sessPath, "cache_warm").length === 1, 4_000, "fresh-deadline cache_warm usage");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "slow response completed beyond prompt-start deadline and freshly scheduled a warm replay";
    }, { settingsObj: { cacheWarming: "idle" } });

    await runScenario("276. unprofitable expected savings stops warming without a replay request", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-unprofitable.jsonl");
      mock.setTurns([
        { text: "LOW_A", usage: { input: 12, output: 5, cacheRead: 100000 } },
        { text: "LOW_B" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "low-cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "LOW_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "low p1");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "low p1 settled");
        await Bun.sleep(1150);
        rpc.send({ id: "p2", type: "prompt", message: "LOW_PROMPT_2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "low p2");
        assert(mock.requests.length === 2, `unprofitable refresh issued ${mock.requests.length} requests`);
        assert(usageEntriesOfKind(sessPath, "cache_warm").length === 0, "unprofitable refresh recorded usage");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "below-threshold economics stopped refresh with no warm request or usage";
    }, { settingsObj: { cacheWarming: "idle" } });

    await runScenario("277. PI_CACHE_RETENTION=none defaults to short retention and keeps idle warming active", async (env) => {
      env.env.PI_CACHE_RETENTION = "none";
      const sessPath = join(env.sessionsDir, "cache-none.jsonl");
      mock.setTurns([
        { text: "NONE_A", usage: { input: 12, output: 5, cacheRead: 100000 } },
        { text: "WARM_NONE_REPLY", usage: { input: 0, output: 1, cacheRead: 100000 } },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "NONE_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "none p1");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "none p1 settled");
        await waitUntil(() => cacheWarmRequestCount(mock.requests) === 1, 8_000, "env none defaults to short warm");
        assert(mock.requests.length === 2 && cacheWarmRequestCount(mock.requests) === 1, "env none unexpectedly disabled warming");
        await waitUntil(() => usageEntriesOfKind(sessPath, "cache_warm").length === 1, 4_000, "env none cache_warm usage");
        const warmReq = mock.requests[1];
        assert(!JSON.stringify(warmReq.body).includes("\"prompt_cache_retention\":\"24h\""), "env none must not request 24h retention");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "PI_CACHE_RETENTION=none resolved to short (not disabled) and warmed cache with default short retention";
    }, { settingsObj: { cacheWarming: "idle" } });

    await runScenario("278. cacheWarming=streaming stops pending warming when agent settles", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-streaming.jsonl");
      mock.setTurns([
        { text: "STREAM_A", usage: { input: 12, output: 5, cacheRead: 100000 } },
        { text: "STREAM_B" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "STREAM_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "stream p1");
        await rpc.waitFor((ev) => ev.type === "agent_settled", "stream p1 settled");
        await Bun.sleep(1150);
        rpc.send({ id: "p2", type: "prompt", message: "STREAM_PROMPT_2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "stream p2");
        assert(mock.requests.length === 2 && cacheWarmRequestCount(mock.requests) === 0, "streaming mode warmed after agent settled");
        assert(usageEntriesOfKind(sessPath, "cache_warm").length === 0, "streaming mode persisted cache_warm usage");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "streaming mode stopped warming on agent_settled with zero warm requests";
    }, { settingsObj: { cacheWarming: "streaming" } });

    await runScenario("279. new_session cancels previously scheduled cache warming before replacement", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-reset.jsonl");
      mock.setTurns([
        { text: "RESET_A", usage: { input: 12, output: 5, cacheRead: 100000 } },
        { text: "RESET_B" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath, "--session-dir", env.sessionsDir]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "RESET_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "reset p1");
        rpc.send({ id: "ns", type: "new_session" });
        assert((await rpc.waitForResponse("ns")).success === true, "new_session failed");
        await Bun.sleep(1150);
        rpc.send({ id: "p2", type: "prompt", message: "RESET_PROMPT_2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "reset p2");
        assert(mock.requests.length === 2 && cacheWarmRequestCount(mock.requests) === 0, "old session cache warming survived new_session");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "new_session disposal discarded the old scheduled warm run";
    }, { settingsObj: { cacheWarming: "idle" } });

    await runScenario("280. model change cancels an in-flight cache refresh", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-model-change.jsonl");
      const heldRefresh = makeGate();
      mock.setTurns([
        { text: "CTX_A", usage: { input: 12, output: 5, cacheRead: 100000 } },
        { text: "CANCELLED_WARM_REPLY", hold: heldRefresh.hold },
        { text: "CTX_B" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "cache-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "CTX_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "ctx p1");
        await waitUntil(() => cacheWarmRequestCount(mock.requests) === 1, 8_000, "in-flight refresh");
        await heldRefresh.entered;
        rpc.send({ id: "sm", type: "set_model", provider: "s9-oai", modelId: "alt-model" });
        assert((await rpc.waitForResponse("sm")).success === true, "set_model failed");
        rpc.send({ id: "p2", type: "prompt", message: "CTX_PROMPT_2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "ctx p2");
        assert(mock.requests.length === 3 && cacheWarmRequestCount(mock.requests) === 1, "expected one cancelled refresh and two real requests");
        assert(mock.requests[2].body.model === "alt-model", `expected alt-model request, got ${String(mock.requests[2].body.model)}`);
      } finally {
        try {
          assert((await rpc.close()) === 0, rpc.stderr);
        } finally {
          heldRefresh.release();
        }
      }
      assert(usageEntriesOfKind(sessPath, "cache_warm").length === 0, "cancelled refresh recorded usage");
      return "the model changed and RPC shut down while the provider held the cancelled refresh open";
    }, { settingsObj: { cacheWarming: "idle" } });

    await runScenario("281. model without promptCache metadata cannot schedule cache warming", async (env) => {
      const sessPath = join(env.sessionsDir, "cache-no-meta.jsonl");
      mock.setTurns([
        { text: "META_A", usage: { input: 12, output: 5, cacheRead: 100000 } },
        { text: "META_B" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", sessPath]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "META_PROMPT_1" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "meta p1");
        await Bun.sleep(1150);
        rpc.send({ id: "p2", type: "prompt", message: "META_PROMPT_2" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "meta p2");
        assert(mock.requests.length === 2 && cacheWarmRequestCount(mock.requests) === 0, "model without promptCache still warmed");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "missing promptCache TTL metadata kept warming inactive";
    }, { settingsObj: { cacheWarming: "idle" } });

    // ======================================================================
    // Phase 4: crash-log live parity (upstream crash-log.test.ts)
    // ======================================================================

    const crashPath = (env: IsolatedEnv) => join(env.agentDir, "crashes.json");

    await runScenario("282. startup announces a recent unnotified crash exactly once and marks it notified", async (env) => {
      writeFileSync(crashPath(env), JSON.stringify([
        { timestamp: new Date(Date.now() - 60_000).toISOString(), version: "1.12.0", kind: "uncaught_exception", message: "boom once", stack: "Error: boom\n at x", sessionFile: null, cwd: env.cwd, notified: false },
      ]), "utf8");
      const first = await runMito(bin, ["--list-models"], env);
      assert(first.code === 0, first.stderr || first.stdout);
      assert(first.stderr.includes("previous run ended with uncaught_exception: boom once"), `missing startup crash notice: ${first.stderr}`);
      const after = JSON.parse(readFileSync(crashPath(env), "utf8")) as Array<Record<string, unknown>>;
      assert(after.length === 1 && after[0].notified === true, `crash record not marked notified: ${JSON.stringify(after)}`);
      const second = await runMito(bin, ["--list-models"], env);
      assert(second.code === 0 && !second.stderr.includes("previous run ended"), `second startup repeated notice: ${second.stderr}`);
      return "recent unnotified crash announced once and persisted notified=true";
    });

    await runScenario("283. terminal_lost crash kind round-trips through announcement without becoming a generic crash", async (env) => {
      writeFileSync(crashPath(env), JSON.stringify([
        { timestamp: new Date(Date.now() - 60_000).toISOString(), version: "1.12.0", kind: "terminal_lost", message: "write EPIPE", stack: null, sessionFile: "s.jsonl", cwd: env.cwd, notified: false },
      ]), "utf8");
      const res = await runMito(bin, ["--list-models"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(res.stderr.includes("terminal_lost: write EPIPE"), `terminal_lost not preserved: ${res.stderr}`);
      assert(!res.stderr.includes("uncaught_exception"), "terminal_lost misclassified");
      const records = JSON.parse(readFileSync(crashPath(env), "utf8")) as Array<Record<string, unknown>>;
      assert(records[0].kind === "terminal_lost" && records[0].sessionFile === "s.jsonl" && records[0].notified === true, JSON.stringify(records));
      return "terminal_lost kind + metadata preserved and announced";
    });

    await runScenario("284. fatal startup failure records fatal_error then next start announces it", async (env) => {
      const res = await runMito(bin, [...COMMON_FLAGS, "--provider", "bogus", "--model", "bogus", "--print", "hello"], env);
      assert(res.code === 1, `expected startup failure, got ${res.code}`);
      const records = JSON.parse(readFileSync(crashPath(env), "utf8")) as Array<Record<string, unknown>>;
      assert(records.length === 1, `expected one crash record, got ${JSON.stringify(records)}`);
      const rec = records[0];
      assert(rec.kind === "fatal_error" && String(rec.message).includes("Provider not found: bogus"), JSON.stringify(rec));
      assert(rec.cwd === env.cwd && rec.stack === null && rec.notified === false, JSON.stringify(rec));
      assert(typeof rec.timestamp === "string" && typeof rec.version === "string", JSON.stringify(rec));
      const next = await runMito(bin, ["--list-models"], env);
      assert(next.code === 0 && next.stderr.includes("previous run ended with fatal_error: Provider not found: bogus"), `fatal crash not announced: ${next.stderr}`);
      return "fatal startup error persisted fatal_error metadata and announced on next start";
    });

    await runScenario("285. crash log rotation keeps only the newest five records and drops the oldest", async (env) => {
      const existing = Array.from({ length: 5 }, (_, i) => ({
        timestamp: `2026-12-30T0${i + 1}:00:00Z`, version: "1.12.0", kind: "fatal_error",
        message: `old-crash-${i + 1}`, stack: null, sessionFile: null, cwd: env.cwd, notified: true,
      }));
      writeFileSync(crashPath(env), JSON.stringify(existing), "utf8");
      const res = await runMito(bin, [...COMMON_FLAGS, "--provider", "bogus", "--model", "bogus", "--print", "hello"], env);
      assert(res.code === 1, `expected startup failure, got ${res.code}`);
      const records = JSON.parse(readFileSync(crashPath(env), "utf8")) as Array<Record<string, unknown>>;
      assert(records.length === 5, `rotation kept ${records.length} records`);
      assert(!records.some((r) => r.message === "old-crash-1"), "oldest crash record was not rotated out");
      assert(records.some((r) => r.message === "old-crash-2"), "second oldest record was lost");
      assert(records[4].kind === "fatal_error" && records[4].notified === false, JSON.stringify(records[4]));
      return "rotation capped crash log at 5 newest records and dropped old-crash-1";
    });

    await runScenario("286. stale and far-future crash records are not announced or marked notified", async (env) => {
      writeFileSync(crashPath(env), JSON.stringify([
        { timestamp: "2020-01-01T00:00:00Z", version: "1.12.0", kind: "fatal_error", message: "stale-crash", stack: null, sessionFile: null, cwd: env.cwd, notified: false },
        { timestamp: "2099-01-01T00:00:00Z", version: "1.12.0", kind: "fatal_error", message: "future-crash", stack: null, sessionFile: null, cwd: env.cwd, notified: false },
      ]), "utf8");
      const res = await runMito(bin, ["--list-models"], env);
      assert(res.code === 0 && !res.stderr.includes("previous run ended"), `stale/future crash was announced: ${res.stderr}`);
      const records = JSON.parse(readFileSync(crashPath(env), "utf8")) as Array<Record<string, unknown>>;
      assert(records.every((r) => r.notified === false), `stale records mutated: ${JSON.stringify(records)}`);
      return "7-day age window excluded stale and far-future records without mutation";
    });

    await runScenario("287. malformed crashes.json is ignored and next failure rewrites a clean JSON log", async (env) => {
      writeFileSync(crashPath(env), "{ this is not json", "utf8");
      const clean = await runMito(bin, ["--list-models"], env);
      assert(clean.code === 0 && !clean.stderr.includes("previous run ended"), `malformed crash log warned: ${clean.stderr}`);
      assert(readFileSync(crashPath(env), "utf8") === "{ this is not json", "read should not mutate malformed crash log");
      const fail = await runMito(bin, [...COMMON_FLAGS, "--provider", "bogus", "--model", "bogus", "--print", "hello"], env);
      assert(fail.code === 1, "expected startup failure");
      const records = JSON.parse(readFileSync(crashPath(env), "utf8")) as Array<Record<string, unknown>>;
      assert(records.length === 1 && records[0].kind === "fatal_error" && !records[0].notified, JSON.stringify(records));
      return "malformed crash log ignored on read and replaced by valid array on next fatal";
    });

    await runScenario("288. crash reader filters out records missing timestamp or message fields", async (env) => {
      writeFileSync(crashPath(env), JSON.stringify([
        { version: "1.12.0", kind: "fatal_error", message: "missing-ts", notified: false },
        { timestamp: new Date(Date.now() - 120_000).toISOString(), version: "1.12.0", kind: "fatal_error" },
        { timestamp: new Date(Date.now() - 60_000).toISOString(), version: "1.12.0", kind: "fatal_error", message: "valid-crash", notified: false },
      ]), "utf8");
      const res = await runMito(bin, ["--list-models"], env);
      assert(res.code === 0, res.stderr || res.stdout);
      assert(res.stderr.includes("valid-crash") && !res.stderr.includes("missing-ts"), `filtering failed: ${res.stderr}`);
      const records = JSON.parse(readFileSync(crashPath(env), "utf8")) as Array<Record<string, unknown>>;
      assert(records.every((r) => r.notified === true), `filtered record rewrite mismatch: ${JSON.stringify(records)}`);
      return "records lacking timestamp/message were dropped while valid record announced and marked";
    });

    // ======================================================================
    // Phase 5: session runtime + tree navigation live parity
    // ======================================================================

    await runScenario("289. switch_session restores destination model and thinking level on next turn", async (env) => {
      const targetPath = join(env.sessionsDir, "runtime-model-target.jsonl");
      writeFileSync(targetPath, [
        JSON.stringify({ type: "session", version: 3, id: "rt-model", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "model_change", id: "e1", parentId: null, timestamp: "t1", provider: "s9-oai", modelId: "alt-model" }),
        JSON.stringify({ type: "thinking_level_change", id: "e2", parentId: "e1", timestamp: "t2", thinkingLevel: "low" }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "TARGET_HISTORY" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "TARGET_REPLY" }], api: "openai-completions", provider: "s9-oai", model: "alt-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
      ].join("\n") + "\n", "utf8");
      mock.setTurns([{ text: "RESTORED_MODEL_REPLY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", join(env.sessionsDir, "runtime-origin.jsonl")]), env);
      try {
        rpc.send({ id: "sw", type: "switch_session", sessionPath: targetPath });
        assert((await rpc.waitForResponse("sw")).success === true, "switch_session failed");
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const data = st.data as Record<string, unknown>;
        const model = data.model as Record<string, unknown>;
        assert(model.id === "alt-model", `restored model=${JSON.stringify(model)}`);
        assert(data.thinkingLevel === "low", `restored thinking=${String(data.thinkingLevel)}`);
        rpc.send({ id: "p", type: "prompt", message: "AFTER_MODEL_RESTORE" });
        await rpc.waitForResponse("p");
        await rpc.waitFor((ev) => ev.type === "agent_end", "restored model turn");
        assert(mock.requests[0].body.model === "alt-model", `wire model=${String(mock.requests[0].body.model)}`);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "switch_session restored alt-model + low thinking in state and on next wire";
    });

    await runScenario("290. switch_session across cwd preserves destination cwd header and conversation", async (env) => {
      const otherDir = join(env.root, "other-cwd");
      mkdirSync(otherDir, { recursive: true });
      const targetPath = join(env.sessionsDir, "runtime-cwd-target.jsonl");
      writeFileSync(targetPath, [
        JSON.stringify({ type: "session", version: 3, id: "rt-cwd", timestamp: "2026-12-31T00:00:00Z", cwd: otherDir }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "OTHER_CWD_MSG" }], timestamp: 1 } }),
      ].join("\n") + "\n", "utf8");
      mock.setTurns([{ text: "OTHER_CWD_REPLY" }]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", join(env.sessionsDir, "runtime-cwd-origin.jsonl")]), env);
      try {
        rpc.send({ id: "sw", type: "switch_session", sessionPath: targetPath });
        assert((await rpc.waitForResponse("sw")).success === true, "switch_session failed");
        rpc.send({ id: "ge", type: "get_entries" });
        const ge = await rpc.waitForResponse("ge");
        assert(JSON.stringify(ge.data).includes("OTHER_CWD_MSG"), `switched entries missing destination message: ${JSON.stringify(ge.data).slice(0, 400)}`);
        rpc.send({ id: "p", type: "prompt", message: "AFTER_CWD_SWITCH" });
        await rpc.waitForResponse("p");
        await rpc.waitFor((ev) => ev.type === "agent_end", "cwd switch turn");
        const wire = requestMessagesJson(mock.requests[0]);
        assert(wire.includes("OTHER_CWD_MSG") && wire.includes("AFTER_CWD_SWITCH"), `cross-cwd switch wire lost history: ${wire.slice(0, 500)}`);
        const after = readSession(targetPath);
        assert(after.header.cwd === otherDir, `header cwd=${String(after.header.cwd)} expected=${otherDir}`);
        assert(after.raw.includes("OTHER_CWD_REPLY") && after.raw.includes("AFTER_CWD_SWITCH"), "cross-cwd switch did not persist next turn");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "cross-cwd switch_session kept destination cwd header and replayed history";
    });

    await runScenario("291. fork at current leaf duplicates full active branch into parent-linked file", async (env) => {
      const origPath = join(env.sessionsDir, "runtime-fork-leaf.jsonl");
      mock.setTurns([
        { text: "LEAF_ANSWER_1" },
        { text: "LEAF_ANSWER_2" },
        { text: "LEAF_FORK_ANSWER" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", origPath]), env);
      try {
        for (let i = 1; i <= 2; i++) {
          rpc.send({ id: `p${i}`, type: "prompt", message: `LEAF_QUESTION_${i}` });
          await rpc.waitForResponse(`p${i}`);
          await rpc.waitFor((ev) => ev.type === "agent_end", `leaf p${i}`);
        }
        const orig = readSession(origPath);
        const leafId = String(orig.entries[orig.entries.length - 1].id);
        rpc.send({ id: "fk", type: "fork", entryId: leafId });
        const fk = await rpc.waitForResponse("fk");
        assert(fk.success === true, JSON.stringify(fk));
        assert((fk.data as Record<string, unknown>).text === undefined, "assistant fork should not return editor text");
        rpc.send({ id: "st", type: "get_state" });
        const st = await rpc.waitForResponse("st");
        const newPath = String((st.data as Record<string, unknown>).sessionFile);
        const cloned = readSession(newPath);
        assert(cloned.header.parentSession === origPath && newPath !== origPath, "fork missing parent link/path");
        assert(entryMessageText(cloned.entries.find((e) => e.type === "message" && (e.message as Record<string, unknown>).role === "user")!) === "LEAF_QUESTION_1", "fork dropped first question");
        assert(cloned.raw.includes("LEAF_ANSWER_1") && cloned.raw.includes("LEAF_QUESTION_2") && cloned.raw.includes("LEAF_ANSWER_2"), "fork dropped active branch history");
        rpc.send({ id: "p3", type: "prompt", message: "LEAF_FORK_QUESTION" });
        await rpc.waitForResponse("p3");
        await rpc.waitFor((ev) => ev.type === "agent_end", "leaf fork p3");
        const wire = requestMessagesJson(mock.requests[2]);
        assert(wire.includes("LEAF_QUESTION_1") && wire.includes("LEAF_ANSWER_2") && wire.includes("LEAF_FORK_QUESTION"), `fork wire lost history: ${wire.slice(0, 500)}`);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "fork at leaf cloned full active branch with parent link and replayed it";
    });

    await runScenario("292. CLI --fork copies a persisted session into a new file and continues with its history", async (env) => {
      const origPath = join(env.sessionsDir, "cli-fork-source.jsonl");
      mock.setTurns([{ text: "CLI_FORK_BASE_REPLY" }, { text: "CLI_FORK_NEXT_REPLY" }]);
      const first = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session", origPath, "CLI_FORK_BASE_Q"]), env);
      assert(first.code === 0, first.stderr || first.stdout);
      const origRaw = readFileSync(origPath, "utf8");
      const second = await runMito(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--session-dir", env.sessionsDir, "--fork", origPath, "CLI_FORK_CONT_Q"]), env);
      assert(second.code === 0, second.stderr || second.stdout);
      const files = jsonlFiles(env);
      const forked = files.map((f) => ({ f, data: readSession(f) })).filter((x) => x.f !== origPath && x.data.header.parentSession === origPath);
      assert(forked.length === 1, `expected one forked session, got ${JSON.stringify(files)}`);
      assert(forked[0].data.raw.includes("CLI_FORK_BASE_Q") && forked[0].data.raw.includes("CLI_FORK_NEXT_REPLY"), "forked session missing history or next turn");
      assert(readFileSync(origPath, "utf8") === origRaw, "original session file morphed during --fork");
      const wire = requestMessagesJson(mock.requests[1]);
      assert(wire.includes("CLI_FORK_BASE_Q") && wire.includes("CLI_FORK_BASE_REPLY") && wire.includes("CLI_FORK_CONT_Q"), `fork continuation wire missing history: ${wire.slice(0, 500)}`);
      return "--fork cloned persisted history into a new parent-linked file and continued it";
    });

    await runScenario("293. unflushed RPC fork and clone reject with exact unsaved message and zero files", async (env) => {
      const freshPath = join(env.sessionsDir, "runtime-unflushed.jsonl");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", freshPath]), env);
      try {
        rpc.send({ id: "fk", type: "fork", entryId: "e1" });
        const fk = await rpc.waitForResponse("fk");
        assert(fk.success === false, JSON.stringify(fk));
        assert(String(fk.error ?? "").includes("This session has not been saved yet. Send a message before cloning or forking it."), `fork error=${String(fk.error)}`);
        rpc.send({ id: "cl", type: "clone" });
        const cl = await rpc.waitForResponse("cl");
        assert(cl.success === false, JSON.stringify(cl));
        assert(String(cl.error ?? "").includes("This session has not been saved yet. Send a message before cloning or forking it."), `clone error=${String(cl.error)}`);
        assert(!existsSync(freshPath), "unflushed fork/clone touched session file");
        assert(walkFiles(env.sessionsDir, ".jsonl").length === 0, "unflushed fork/clone created another session file");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "unflushed fork/clone both rejected with exact unsaved-session error and zero files";
    });

    await runScenario("294. custom --session-dir survives switch_session, new_session and fork", async (env) => {
      const fileA = join(env.sessionsDir, "runtime-custom-a.jsonl");
      mock.setTurns([
        { text: "CUSTOM_A_REPLY" },
        { text: "CUSTOM_NEW_REPLY" },
        { text: "CUSTOM_A2_REPLY" },
        { text: "CUSTOM_FORK_REPLY" },
      ]);
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", fileA, "--session-dir", env.sessionsDir]), env);
      try {
        rpc.send({ id: "p1", type: "prompt", message: "CUSTOM_A_Q" });
        await rpc.waitForResponse("p1");
        await rpc.waitFor((ev) => ev.type === "agent_end", "custom p1");
        rpc.send({ id: "ns", type: "new_session" });
        assert((await rpc.waitForResponse("ns")).success === true, "new_session failed");
        rpc.send({ id: "stn", type: "get_state" });
        const newPath = String(((await rpc.waitForResponse("stn")).data as Record<string, unknown>).sessionFile);
        assert(newPath.startsWith(env.sessionsDir + "/"), `new session path outside custom dir: ${newPath}`);
        rpc.send({ id: "p2", type: "prompt", message: "CUSTOM_NEW_Q" });
        await rpc.waitForResponse("p2");
        await rpc.waitFor((ev) => ev.type === "agent_end", "custom p2");
        rpc.send({ id: "sw", type: "switch_session", sessionPath: fileA });
        assert((await rpc.waitForResponse("sw")).success === true, "switch_session failed");
        rpc.send({ id: "p3", type: "prompt", message: "CUSTOM_A2_Q" });
        await rpc.waitForResponse("p3");
        await rpc.waitFor((ev) => ev.type === "agent_end", "custom p3");
        rpc.send({ id: "fm", type: "get_fork_messages" });
        const fm = await rpc.waitForResponse("fm");
        const firstUser = ((fm.data as Record<string, unknown>).messages as Array<Record<string, unknown>>)[0];
        rpc.send({ id: "fk", type: "fork", entryId: String(firstUser.entryId) });
        assert((await rpc.waitForResponse("fk")).success === true, "fork failed");
        rpc.send({ id: "stf", type: "get_state" });
        const forkPath = String(((await rpc.waitForResponse("stf")).data as Record<string, unknown>).sessionFile);
        assert(forkPath.startsWith(env.sessionsDir + "/") && forkPath !== fileA, `fork path outside custom dir: ${forkPath}`);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "custom session directory preserved through new_session and fork after resume";
    });

    await runScenario("295. fork from nested user returns editable text and retains only its parent chain", async (env) => {
      const path = join(env.sessionsDir, "runtime-fork-nested.jsonl");
      writeFileSync(path, [
        JSON.stringify({ type: "session", version: 3, id: "rt-nested", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "FIRST_Q" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "FIRST_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "SECOND_Q_EDITABLE" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "SECOND_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 4 } }),
      ].join("\n") + "\n", "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", path]), env);
      try {
        rpc.send({ id: "fk", type: "fork", entryId: "e3" });
        const fk = await rpc.waitForResponse("fk");
        assert(fk.success === true && (fk.data as Record<string, unknown>).text === "SECOND_Q_EDITABLE", JSON.stringify(fk));
        rpc.send({ id: "ge", type: "get_entries" });
        const ge = await rpc.waitForResponse("ge");
        const data = ge.data as Record<string, unknown>;
        assert(data.leafId === "e2", `forked leaf=${String(data.leafId)} expected=e2`);
        const entries = data.entries as Array<Record<string, unknown>>;
        assert(entries.some((e) => e.id === "e1") && entries.some((e) => e.id === "e2") && !entries.some((e) => e.id === "e3" || e.id === "e4"), `unexpected fork entries: ${JSON.stringify(entries.map((e) => e.id))}`);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "nested user fork returned editor text and truncated to parent chain";
    });

    await runScenario("296. fork from assistant entry returns no editor text and keeps entries through that node", async (env) => {
      const path = join(env.sessionsDir, "runtime-fork-assistant.jsonl");
      writeFileSync(path, [
        JSON.stringify({ type: "session", version: 3, id: "rt-asst", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "ASSIST_Q1" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "ASSIST_A1" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "ASSIST_Q2" }], timestamp: 3 } }),
      ].join("\n") + "\n", "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", path]), env);
      try {
        rpc.send({ id: "fk", type: "fork", entryId: "e2" });
        const fk = await rpc.waitForResponse("fk");
        assert(fk.success === true, JSON.stringify(fk));
        assert((fk.data as Record<string, unknown>).text === undefined, `assistant fork returned text: ${JSON.stringify(fk)}`);
        rpc.send({ id: "ge", type: "get_entries" });
        const data = (await rpc.waitForResponse("ge")).data as Record<string, unknown>;
        assert(data.leafId === "e2", `assistant fork leaf=${String(data.leafId)}`);
        const ids = (data.entries as Array<Record<string, unknown>>).map((e) => e.id);
        assert(ids.includes("e1") && ids.includes("e2") && !ids.includes("e3"), `assistant fork ids=${JSON.stringify(ids)}`);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "assistant-entry fork kept history through e2 with no editor text";
    });

    await runScenario("297. get_tree exposes sibling branches, labels, and active leaf from a seeded tree", async (env) => {
      const treePath = join(env.sessionsDir, "runtime-tree-siblings.jsonl");
      writeFileSync(treePath, [
        JSON.stringify({ type: "session", version: 3, id: "rt-tree-sib", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "SIB_ROOT_Q" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "SIB_ROOT_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "SIB_MAIN_Q" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "SIB_MAIN_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 4 } }),
        JSON.stringify({ type: "message", id: "e5", parentId: "e2", timestamp: "t5", message: { role: "user", content: [{ type: "text", text: "SIB_FORK_Q" }], timestamp: 5 } }),
        JSON.stringify({ type: "message", id: "e6", parentId: "e5", timestamp: "t6", message: { role: "assistant", content: [{ type: "text", text: "SIB_FORK_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 6 } }),
        JSON.stringify({ type: "label", id: "e7", parentId: "e6", timestamp: "t7", targetId: "e5", label: "sibling-label" }),
      ].join("\n") + "\n", "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", treePath]), env);
      try {
        rpc.send({ id: "gt", type: "get_tree" });
        const tree = (await rpc.waitForResponse("gt")).data as Record<string, unknown>;
        const text = JSON.stringify(tree);
        assert(text.includes("SIB_MAIN_Q") && text.includes("SIB_FORK_Q") && text.includes("sibling-label"), `tree missing sibling branches or label: ${text.slice(0, 800)}`);
        const leafId = String(tree.leafId);
        assert(leafId === "e7", `expected active leaf e7 (winning label on last branch), got ${leafId}`);
        assert(text.includes('"id":"e5"') && text.includes('"id":"e6"') && text.includes('"id":"e7"'), `tree missing sibling nodes: ${text.slice(0, 800)}`);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "get_tree exposed sibling branches, label, and active leaf from multi-branch JSONL";
    });

    await runScenario("298. TUI tree navigation attaches a nested summary to the selected user entry’s parent", async (env) => {
      const path = join(env.sessionsDir, "runtime-tree-summary-nested.jsonl");
      writeFileSync(path, [
        JSON.stringify({ type: "session", version: 3, id: "rt-sum-nested", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "SUM_Q1" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "SUM_A1" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e5", parentId: "e2", timestamp: "t5", message: { role: "user", content: [{ type: "text", text: "SELECTED_TARGET_298" }], timestamp: 5 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "ABANDONED_Q" }], timestamp: 3 } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_A" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 4 } }),
      ].join("\n") + "\n", "utf8");
      mock.setTurns([{ text: "LLM_NESTED_SUMMARY_298" }, { text: "AFTER_SUMMARY_298_REPLY" }]);
      await navigateTreeWithSummary(bin, env, path, "SELECTED_TARGET_298", "e5", "AFTER_SUMMARY_PROMPT", "AFTER_SUMMARY_298_REPLY", () => {
        const last = readSession(path).entries.at(-1);
        assert(last?.type === "branch_summary" && last.parentId === "e2" && last.fromId === "e4", `summary placement wrong: ${JSON.stringify(last)}`);
        assert(String(last.summary).includes("LLM_NESTED_SUMMARY_298"), `summary text missing: ${JSON.stringify(last)}`);
      });
      const wire = requestMessagesJson(mock.requests[1]);
      assert(wire.includes("[Branch Summary]") && wire.includes("LLM_NESTED_SUMMARY_298"), `branch summary missing from wire: ${wire.slice(0, 600)}`);
      assert(!wire.includes("SELECTED_TARGET_298") && !wire.includes("ABANDONED_Q"), `unexpected branch messages: ${wire.slice(0, 600)}`);
      return "tree selection moved to e5 and saved the summary under its parent e2";
    });

    await runScenario("299. TUI tree navigation attaches a summary at the root for a selected root user entry", async (env) => {
      const path = join(env.sessionsDir, "runtime-tree-summary-root.jsonl");
      writeFileSync(path, [
        JSON.stringify({ type: "session", version: 3, id: "rt-sum-root", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "ROOT_SUM_Q" }], timestamp: 1 } }),
      ].join("\n") + "\n", "utf8");
      mock.setTurns([{ text: "LLM_ROOT_SUMMARY_299" }, { text: "ROOT_SUM_REPLY" }]);
      await navigateTreeWithSummary(bin, env, path, "ROOT_SUM_Q", "e1", "ROOT_SUM_CONTINUE", "ROOT_SUM_REPLY", () => {
        const last = readSession(path).entries.at(-1);
        assert(last?.type === "branch_summary" && last.parentId === null && last.fromId === "e1", `root summary placement wrong: ${JSON.stringify(last)}`);
        assert(String(last.summary).includes("LLM_ROOT_SUMMARY_299"), `root summary text missing: ${JSON.stringify(last)}`);
      });
      const wire = requestMessagesJson(mock.requests[1]);
      assert(wire.includes("LLM_ROOT_SUMMARY_299") && !wire.includes("ROOT_SUM_Q"), `root summary branch replay wrong: ${wire.slice(0, 600)}`);
      return "tree selection saved a root-level summary and the next turn used the summarized branch";
    });

    await runScenario("300. get_fork_messages follows active branch order after forking a nested user turn", async (env) => {
      const path = join(env.sessionsDir, "runtime-fork-messages-order.jsonl");
      writeFileSync(path, [
        JSON.stringify({ type: "session", version: 3, id: "rt-fm", timestamp: "2026-12-31T00:00:00Z", cwd: env.cwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "FM_FIRST" }], timestamp: 1 } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "FM_A1" }], api: "openai-completions", provider: "s9-oai", model: "mock-model", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, timestamp: 2 } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "FM_SECOND_EDIT" }], timestamp: 3 } }),
      ].join("\n") + "\n", "utf8");
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", "--session", path]), env);
      try {
        rpc.send({ id: "fk", type: "fork", entryId: "e3" });
        const fk = await rpc.waitForResponse("fk");
        assert(fk.success === true && (fk.data as Record<string, unknown>).text === "FM_SECOND_EDIT", JSON.stringify(fk));
        rpc.send({ id: "fm", type: "get_fork_messages" });
        const fm = await rpc.waitForResponse("fm");
        const msgs = (fm.data as Record<string, unknown>).messages as Array<Record<string, unknown>>;
        assert(msgs.length === 1 && msgs[0].entryId === "e1" && msgs[0].text === "FM_FIRST", `fork messages after branch truncation: ${JSON.stringify(msgs)}`);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "get_fork_messages listed only active-branch user prompts in order after nested fork";
    });

    // Session compaction and persistence contracts from the upstream SessionManager and AgentSession suites.
    type RpcRow = Record<string, unknown>;

    async function sessionCommand(rpc: RpcClient, type: string, fields: RpcRow = {}) {
      rpc.send({ id: type, type, ...fields });
      const response = await rpc.waitForResponse(type);
      assert(response.success === true, JSON.stringify(response));
      return response.data as RpcRow;
    }

    async function settledPrompt(rpc: RpcClient, message: string) {
      await sessionCommand(rpc, "prompt", { message });
      await rpc.waitFor(e => e.type === "agent_settled", "prompt settlement");
      // This command is serialized with the worker publishing the settled session.
      await sessionCommand(rpc, "get_entries");
    }

    async function conversation(rpc: RpcClient) {
      const data = await sessionCommand(rpc, "get_messages");
      return (data.messages as RpcRow[]).filter(message => message.role !== "system");
    }

    async function withSessionRpc<T>(env: IsolatedEnv, path: string | undefined, fn: (rpc: RpcClient) => Promise<T>) {
      const args = path ? sessionArgs(path) : cliArgs("s9-oai", "mock-model", [...noTools(), "--no-session"]);
      const rpc = new RpcClient(bin, [...args, "--mode", "rpc"], env);
      try {
        return await fn(rpc);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
    }

    function compactions(entries: RpcRow[]) {
      return entries.filter(entry => entry.type === "compaction");
    }

    async function compactTwoTurns(rpc: RpcClient) {
      await settledPrompt(rpc, "Old question");
      await settledPrompt(rpc, "Recent question");
      return await sessionCommand(rpc, "compact", { keepTail: 2 });
    }

    await runScenario("[#18989] Manual compaction returns a nonempty summary and places it first in context", async env => {
      mock.setTurns([{ text: "Old answer" }, { text: "Recent answer" }, { text: "Earlier discussion summarized" }]);
      await withSessionRpc(env, join(env.sessionsDir, "manual.jsonl"), async rpc => {
        const result = await compactTwoTurns(rpc);
        assert(result.summary === "Earlier discussion summarized" && Number(result.tokensBefore) > 0, JSON.stringify(result));
        const [first, ...retained] = await conversation(rpc);
        // RPC represents the compaction summary as a synthetic user message.
        assert(first?.role === "user" && contentText(first.content) === "[Compaction Summary]\nEarlier discussion summarized", JSON.stringify(first));
        assert(Bun.deepEquals(retained.map(m => contentText(m.content)), ["Recent question", "Recent answer"]), JSON.stringify(retained));
      });
      return "manual compaction returned the provider summary and projected it ahead of the retained turn";
    });

    await runScenario("[#18990] The same live session can complete another turn after compaction", async env => {
      mock.setTurns([{ text: "Old answer" }, { text: "Recent answer" }, { text: "Summary" }, { text: "Answer after compaction" }]);
      await withSessionRpc(env, join(env.sessionsDir, "continue.jsonl"), async rpc => {
        await compactTwoTurns(rpc);
        await settledPrompt(rpc, "Question after compaction");
        const messages = await conversation(rpc);
        const last = messages.at(-1);
        assert(last?.role === "assistant" && contentText(last.content) === "Answer after compaction", JSON.stringify(last));
        assert(mock.requests.length === 4, "expected two initial turns, one summary and one continued turn");
        assert(Bun.deepEquals(requestUserTexts(mock.requests[3]), ["[Compaction Summary]\nSummary", "Recent question", "Question after compaction"]), requestMessagesJson(mock.requests[3]));
      });
      return "the next provider request replayed the summary and retained turn and its answer reached the session";
    });

    await runScenario("[#18991] Manual compaction persists one valid entry and replays it after reopening", async env => {
      const path = join(env.sessionsDir, "persist.jsonl");
      mock.setTurns([{ text: "Old answer" }, { text: "Recent answer" }, { text: "Saved summary" }]);
      const result = await withSessionRpc(env, path, compactTwoTurns);
      const { entries } = readSession(path);
      const saved = compactions(entries);
      assert(saved.length === 1, JSON.stringify(saved));
      const [entry] = saved;
      assert(entry.summary === "Saved summary" && entry.summary === result.summary && Number(entry.tokensBefore) > 0, JSON.stringify(entry));
      assert(typeof entry.firstKeptEntryId === "string" && entry.firstKeptEntryId === result.firstKeptEntryId, JSON.stringify(entry));
      const boundary = entries.find(row => row.id === entry.firstKeptEntryId);
      assert(boundary && entryMessageText(boundary) === "Recent question", JSON.stringify(boundary));
      await withSessionRpc(env, path, async rpc => {
        const messages = await conversation(rpc);
        assert(Bun.deepEquals(messages.map(m => contentText(m.content)), ["[Compaction Summary]\nSaved summary", "Recent question", "Recent answer"]), JSON.stringify(messages));
      });
      return "one compaction record survived process exit with its summary, token count and retained entry";
    });

    await runScenario("[#18992] Manual compaction works in memory with no session file", async env => {
      mock.setTurns([{ text: "Old answer" }, { text: "Recent answer" }, { text: "In-memory summary" }]);
      await withSessionRpc(env, undefined, async rpc => {
        const result = await compactTwoTurns(rpc);
        const data = await sessionCommand(rpc, "get_entries");
        const saved = compactions(data.entries as RpcRow[]);
        assert(result.summary === "In-memory summary" && saved.length === 1 && saved[0].summary === result.summary, JSON.stringify(data));
        assert(jsonlFiles(env).length === 0, "in-memory compaction wrote a session file");
      });
      assert(jsonlFiles(env).length === 0, "closing the process persisted the in-memory compaction");
      return "the live session retained one compaction record entirely in memory";
    });

    for (const [name, malformed] of [
      ["[#21020] RPC loads a valid session header and its message", false],
      ["[#21021] RPC skips a malformed JSONL line while retaining valid records", true],
    ] as const) {
      await runScenario(name, async env => {
        const path = seed(env, [user("Loaded message")]);
        if (malformed) {
          const [header, message] = readFileSync(path, "utf8").split("\n");
          writeFileSync(path, `${header}\nnot valid json\n${message}\n`);
        }
        await withSessionRpc(env, path, async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          assert(state.sessionId === "source" && state.sessionFile === path, JSON.stringify(state));
          const data = await sessionCommand(rpc, "get_entries");
          const entries = data.entries as RpcRow[];
          assert(entries.length === 1 && entries[0].id === "e1" && entryMessageText(entries[0]) === "Loaded message", JSON.stringify(data));
        });
        return "the RPC process opened the stored session identity and exposed the valid message entry";
      });
    }

    for (const [name, filename, raw] of [
      ["[#21043] RPC rejects a message-only file without modifying it", "no-header.jsonl", JSON.stringify({ ...assistant("Orphan"), id: "abc", parentId: "orphaned", timestamp: "2025-01-01T00:00:00Z" }) + "\n"],
      ["[#21044] RPC rejects a non-session JSONL log without modifying it", "events.log", '{"type":"event","data":"not a session"}\n'],
    ] as const) {
      await runScenario(name, async env => {
        const path = fixture(env.sessionsDir, filename, raw);
        const result = await runMito(bin, [...sessionArgs(path), "--mode", "rpc"], env);
        assert(result.code !== 0 && result.stderr.includes("not a valid") && result.stderr.includes(path), result.stderr);
        assert(readFileSync(path, "utf8") === raw && mock.requests.length === 0, "RPC startup changed the invalid file or called the provider");
        return "opening the file failed with a path-specific diagnostic and preserved its bytes";
      });
    }

    await runScenario("[#21048] The first user message is already durable while its assistant is still streaming", async env => {
      const path = join(env.sessionsDir, "first-user.jsonl");
      const gate = makeGate();
      mock.setTurns([{ text: "Unfinished answer", hold: gate.hold }]);
      await withSessionRpc(env, path, async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "First question" });
          await rpc.waitFor(event => event.type === "message_update", "held assistant stream");
          const { header, entries } = readSession(path);
          assert(header.type === "session" && entries.some(e => e.type === "model_change" && e.modelId === "mock-model"), JSON.stringify(entries));
          const storedMessages = entries.filter(e => e.type === "message" && entryRole(e) !== "system");
          assert(storedMessages.length === 1 && entryRole(storedMessages[0]) === "user" && entryMessageText(storedMessages[0]) === "First question", JSON.stringify(entries));
          await withSessionRpc(env, path, async reopened => {
            const messages = await conversation(reopened);
            assert(messages.length === 1 && messages[0].role === "user" && contentText(messages[0].content) === "First question", JSON.stringify(messages));
          });
        } finally {
          gate.release();
        }
        await rpc.waitFor(e => e.type === "agent_settled", "held turn settlement");
      });
      return "a separate RPC process loaded the first user message before the original assistant finished";
    });

    await runScenario("[#21315] Aborting a streaming response persists an aborted assistant message", async env => {
      const path = join(env.sessionsDir, "aborted.jsonl");
      const gate = makeGate();
      mock.setTurns([{ text: "Partial assistant response", hold: gate.hold }]);
      await withSessionRpc(env, path, async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "Please answer" });
          await rpc.waitFor(e => e.type === "message_update", "assistant delta before abort");
          await sessionCommand(rpc, "abort");
          await rpc.waitFor(e => e.type === "agent_settled", "aborted turn settlement");
          const last = readSession(path).entries.at(-1);
          assert(last?.type === "message" && entryRole(last) === "assistant" && (last.message as RpcRow).stopReason === "aborted", JSON.stringify(last));
        } finally {
          gate.release();
        }
      });
      return "the last JSONL record contains the assistant response with stopReason aborted";
    });

    await runScenario("[#21396] A length stop at the desired output limit does not start compaction", async env => {
      const path = seed(env, [user("Old question"), assistant("Old answer")]);
      mock.setTurns([{ text: "Reached the limit", finishReason: "length", usage: { input: 100, output: 4096 } }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Write a full answer");
        assert(mock.requests.length === 1 && !rpc.transcript.some(e => e.type === "compaction_start"), JSON.stringify(rpc.transcript));
        const entries = readSession(path).entries;
        assert(compactions(entries).length === 0 && (entries.at(-1)?.message as RpcRow).stopReason === "length", JSON.stringify(entries));
      });
      return "one provider request reached the output cap without launching overflow recovery";
    });

    for (const [name, retainedUsage] of [
      ["[#21406] A terminal error without prior successful usage does not compact", false],
      ["[#21407] A terminal error ignores successful usage retained from before compaction", true],
    ] as const) {
      await runScenario(name, async env => {
        const prior = assistant("Pre-compaction answer");
        const path = seed(env, retainedUsage ? [
          user("Pre-compaction question"),
          { ...prior, message: { ...prior.message, usage: { input: 119999, output: 1, totalTokens: 120000 } } },
          { type: "compaction", summary: "Existing summary", firstKeptEntryId: "e1", tokensBefore: 120000 },
        ] : []);
        mock.setTurns([{ httpStatus: 401, httpBody: '{"error":{"message":"invalid_api_key"}}' }]);
        await withSessionRpc(env, path, async rpc => {
          await settledPrompt(rpc, retainedUsage ? "New question " + "x".repeat(80000) : "New question");
          const entries = readSession(path).entries;
          const last = entriesOfRole(entries, "assistant").at(-1)?.message as RpcRow | undefined;
          assert(last?.stopReason === "error", JSON.stringify(last));
          assert(mock.requests.length === 1 && !rpc.transcript.some(e => e.type === "compaction_start"), "the failed turn started a compaction");
          assert(Bun.deepEquals(compactions(entries).map(e => e.summary), retainedUsage ? ["Existing summary"] : []), "the error added a compaction record");
        });
        return "the provider error settled with no new compaction or provider request";
      });
    }

    await runScenario("[#21408] Threshold compaction stays idle below reserve or when disabled", async env => {
      for (const [enabled, total] of [[true, 1000], [false, 120000]] as const) {
        writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ autoCompact: enabled })));
        const path = seed(env, [user("Old question"), assistant("Old answer")]);
        mock.reset();
        mock.setTurns([{ text: "Completed answer", usage: { input: total - 1, output: 1, total } }]);
        await withSessionRpc(env, path, async rpc => {
          // This turn alone exceeds the retained-context budget, leaving old messages available to summarize.
          await settledPrompt(rpc, "New question " + "x".repeat(80000));
          const entries = readSession(path).entries;
          const last = entriesOfRole(entries, "assistant").at(-1);
          assert(last && entryMessageText(last) === "Completed answer", "missing completed answer");
          assert(mock.requests.length === 1 && compactions(entries).length === 0 && !rpc.transcript.some(e => e.type === "compaction_start"),
            `unexpected compaction with enabled=${enabled} and usage=${total}`);
        });
      }
      return "neither below-threshold usage nor disabled compaction started a summary";
    });

    await runScenario("[#21556] Forking at the current position copies the active conversation to a new file", async env => {
      const path = join(env.sessionsDir, "before-fork.jsonl");
      mock.setTurns([{ text: "First answer" }, { text: "Second answer" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "First question");
        await settledPrompt(rpc, "Second question");
        const before = await conversation(rpc);
        const { leafId } = await sessionCommand(rpc, "get_entries");
        assert(typeof leafId === "string" && leafId.length > 0 && before.length === 4, "two completed turns are required");
        const fork = await sessionCommand(rpc, "fork", { entryId: leafId });
        assert(fork.cancelled === false && fork.text === undefined, JSON.stringify(fork));
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && sessionFile !== path, JSON.stringify(sessionFile));
        assert(readSession(sessionFile).header.parentSession === path, "fork file lost its parent link");
        assert(Bun.deepEquals(await conversation(rpc), before), "fork changed the active conversation");
      });
      return "the fork switched to a new persisted session with identical conversation messages";
    });

    await runScenario("[#21558] Fork rejects an invalid entry ID", async env => {
      const path = seed(env, [user("Current question"), assistant("Current answer")]);
      await withSessionRpc(env, path, async rpc => {
        const before = await conversation(rpc);
        rpc.send({ id: "bad-fork", type: "fork", entryId: "missing-entry" });
        const error = await rpc.waitForResponse("bad-fork");
        assert(error.success === false && error.error === "Invalid entry ID for forking", JSON.stringify(error));
        assert(Bun.deepEquals(await conversation(rpc), before) && jsonlFiles(env).length === 1, "failed fork mutated the session");
      });
      return "an invalid entry ID returned the fork-specific error and left the source active";
    });

    await runScenario("[#21560] Switching sessions restores the destination model and thinking level", async env => {
      const destination = join(env.sessionsDir, "destination.jsonl");
      mock.setTurns([{ text: "Destination answer" }, { text: "Continuation answer" }]);
      await withSessionRpc(env, destination, async rpc => {
        await sessionCommand(rpc, "set_model", { provider: "s9-oai", modelId: "alt-model" });
        await sessionCommand(rpc, "set_thinking_level", { level: "off" });
        await settledPrompt(rpc, "Destination question");
      });
      await withSessionRpc(env, join(env.sessionsDir, "origin.jsonl"), async rpc => {
        await sessionCommand(rpc, "set_model", { provider: "s9-oai", modelId: "reasoning-model" });
        await sessionCommand(rpc, "set_thinking_level", { level: "high" });
        const switched = await sessionCommand(rpc, "switch_session", { sessionPath: destination });
        assert(switched.cancelled === false, JSON.stringify(switched));
        const state = await sessionCommand(rpc, "get_state");
        assert((state.model as RpcRow).id === "alt-model" && state.thinkingLevel === "off", JSON.stringify(state));
        await settledPrompt(rpc, "Continue here");
        assert(mock.requests.length === 2 && mock.requests[1].body.model === "alt-model"
          && Bun.deepEquals(requestUserTexts(mock.requests[1]), ["Destination question", "Continue here"]), "continuation did not use the destination model and history");
      });
      return "RPC restored the destination model and thinking level and used the destination history on the wire";
    });

    await runScenario("[#21771] A short turn with zero reported usage stays below the compaction threshold", async env => {
      const models = defaultModelsConfig(mock.origin);
      const model = models.providers["s9-oai"].models[0];
      model.contextWindow = 100;
      model.maxTokens = 20;
      writeFileSync(env.modelsJsonPath, JSON.stringify(models));
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({
        compaction: { enabled: true, reserveTokens: 10, keepRecentTokens: 1 },
      })));
      const path = seed(env, [user("Hi"), assistant("Hello")]);
      mock.setTurns([{ text: "Response", usage: { input: 0, output: 0, total: 0 } }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Short");
        const entries = readSession(path).entries;
        const last = entriesOfRole(entries, "assistant").at(-1)?.message as RpcRow | undefined;
        assert(last?.stopReason === "stop" && (last.usage as RpcRow)?.totalTokens === 0, JSON.stringify(last));
        assert(mock.requests.length === 1 && compactions(entries).length === 0 && !rpc.transcript.some(e => e.type === "compaction_start"),
          "zero usage on a short turn unexpectedly started compaction");
      });
      return "the zero-usage turn settled without summarization under the configured 90-token threshold";
    });

    await runScenario("[#21783] Fork advances a removed label boundary and preserves the compacted context", async env => {
      const path = seed(env, [
        user("Old question"), label("e1", "checkpoint"), user("Kept question"),
        { type: "compaction", summary: "Saved summary", firstKeptEntryId: "e2", tokensBefore: 100 },
        user("Question after summary"), user("Editable fork point"),
      ]);
      await withSessionRpc(env, path, async rpc => {
        const fork = await sessionCommand(rpc, "fork", { entryId: "e6" });
        assert(fork.cancelled === false && fork.text === "Editable fork point", JSON.stringify(fork));
        const entries = (await sessionCommand(rpc, "get_entries")).entries as RpcRow[];
        const saved = compactions(entries);
        assert(saved.length === 1 && saved[0].id === "e4" && saved[0].firstKeptEntryId === "e3", JSON.stringify(entries));
        const messages = await conversation(rpc);
        assert(Bun.deepEquals(messages.map(m => [m.role, contentText(m.content)]), [
          ["user", "[Compaction Summary]\nSaved summary"], ["user", "Kept question"], ["user", "Question after summary"],
        ]), JSON.stringify(messages));
      });
      return "fork rewrote the cut to the kept entry and projected the summary followed by both retained messages";
    });

    // Batch 2: verify the persisted file, reconstructed context, and provider requests.
    async function withRpcArgs<T>(env: IsolatedEnv, args: string[], fn: (rpc: RpcClient) => Promise<T>) {
      const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [...noTools(), "--mode", "rpc", ...args]), env);
      try {
        return await fn(rpc);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
    }

    function transcriptTexts(messages: RpcRow[]) {
      return messages.map(message => [message.role, contentText(message.content)]);
    }

    async function forkOptions(rpc: RpcClient) {
      return (await sessionCommand(rpc, "get_fork_messages")).messages as RpcRow[];
    }

    await runScenario("[#18987] Forking the first in-memory prompt keeps the new session off disk", async env => {
      mock.setTurns([{ text: "First answer" }]);
      await withSessionRpc(env, undefined, async rpc => {
        const before = await sessionCommand(rpc, "get_state");
        assert(before.sessionFile === null, JSON.stringify(before));
        await settledPrompt(rpc, "Say hi");
        const prompts = await forkOptions(rpc);
        assert(prompts.length === 1 && prompts[0].text === "Say hi", JSON.stringify(prompts));
        assert((await conversation(rpc)).length === 2, "the original conversation should contain a completed turn");
        const fork = await sessionCommand(rpc, "fork", { entryId: prompts[0].entryId });
        assert(fork.cancelled === false && fork.text === "Say hi", JSON.stringify(fork));
        assert((await conversation(rpc)).length === 0, "the selected prompt remained in the fork");
        const after = await sessionCommand(rpc, "get_state");
        assert(after.sessionFile === null && jsonlFiles(env).length === 0, JSON.stringify(after));
      });
      return "the selected prompt became editable and the empty fork did not write a file";
    });

    await runScenario("[#18988] Forking the middle prompt preserves only the earlier turn", async env => {
      const path = join(env.sessionsDir, "middle.jsonl");
      mock.setTurns([{ text: "One" }, { text: "Two" }, { text: "Three" }]);
      await withSessionRpc(env, path, async rpc => {
        for (const text of ["Say one", "Say two", "Say three"]) await settledPrompt(rpc, text);
        const prompts = await forkOptions(rpc);
        assert(Bun.deepEquals(prompts.map(prompt => prompt.text), ["Say one", "Say two", "Say three"]), JSON.stringify(prompts));
        const original = readFileSync(path, "utf8");
        const fork = await sessionCommand(rpc, "fork", { entryId: prompts[1].entryId });
        assert(fork.cancelled === false && fork.text === "Say two", JSON.stringify(fork));
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [["user", "Say one"], ["assistant", "One"]]), "the fork did not preserve exactly the first turn");
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && readSession(sessionFile).header.parentSession === path, JSON.stringify(sessionFile));
        assert(readFileSync(path, "utf8") === original, "fork rewrote the original conversation");
      });
      return "the second prompt became editable and only the first exchange survived in the new file";
    });

    await runScenario("[#21024] An unterminated non-session file is left byte-for-byte intact", async env => {
      const raw = '{"type":"message","id":"1"}';
      const path = fixture(env.sessionsDir, "not-session.jsonl", raw);
      const result = await runMito(bin, [...sessionArgs(path), "--mode", "rpc"], env);
      assert(result.code !== 0 && result.stderr.includes("not a valid") && result.stderr.includes(path), result.stderr);
      assert(readFileSync(path, "utf8") === raw, "invalid file was repaired as though it were a session");
      return "RPC refused the file without adding a newline or replacing its bytes";
    });

    for (const [title, corrupt] of [
      ["[#21033] Continuing the most recent session skips an unrelated JSONL file", '{"type":"not-session"}\n'],
      ["[#21034] Continuing the most recent session skips an oversized corrupt file", "x".repeat(1024 * 1024 + 1)],
    ] as const) {
      await runScenario(title, async env => {
        const valid = seed(env, []);
        const invalid = fixture(env.sessionsDir, "invalid.jsonl", corrupt);
        await withRpcArgs(env, ["--session-dir", env.sessionsDir, "--continue"], async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          assert(state.sessionId === "source" && state.sessionFile === valid, JSON.stringify(state));
        });
        assert(readFileSync(invalid, "utf8") === corrupt, "discovery touched the invalid candidate");
        return "RPC selected the valid session and left the corrupt candidate untouched";
      });
    }

    await runScenario("[#21039] Reopening a session keeps its explicitly configured storage directory", async env => {
      const custom = join(env.root, "custom");
      const origin = join(env.root, "original-project");
      mkdirSync(origin);
      const path = fixture(custom, "original.jsonl", JSON.stringify({
        type: "session", version: 3, id: "original", timestamp: "2025-01-01T00:00:00Z", cwd: origin,
      }) + "\n");
      mock.setTurns([{ text: "New answer" }]);
      await withRpcArgs(env, ["--session-dir", custom, "--session", path], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionFile === path, "custom source path changed on open");
        await sessionCommand(rpc, "new_session");
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && sessionFile !== path && dirname(sessionFile) === custom, JSON.stringify(sessionFile));
        await settledPrompt(rpc, "New question");
        assert(readSession(sessionFile).entries.some(entry => entryMessageText(entry) === "New answer"), "new session was not written to the custom directory");
      });
      return "opening a session from a different working directory retained explicit storage for its replacement";
    });

    await runScenario("[#21041] Reopening a session does not create its replacement directory until the first prompt", async env => {
      const sessions = join(env.agentDir, "sessions");
      const source = fixture(join(sessions, "--original--"), "original.jsonl", [
        { type: "session", version: 3, id: "original", timestamp: "2025-01-01T00:00:00Z", cwd: join(env.root, "removed") },
        { ...user("Earlier question"), id: "e1", parentId: null, timestamp: "2025-01-01T00:00:01Z" },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      const folders = readdirSync(sessions).sort();
      mock.setTurns([{ text: "New answer" }]);
      await withRpcArgs(env, ["--session", source], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionFile === source, "did not reopen the source");
        assert(Bun.deepEquals(readdirSync(sessions).sort(), folders), "opening the source created a directory");
        await sessionCommand(rpc, "new_session");
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && !existsSync(dirname(sessionFile)), JSON.stringify(sessionFile));
        await settledPrompt(rpc, "Write the first turn");
        assert(existsSync(sessionFile) && dirname(dirname(sessionFile)) === sessions, JSON.stringify(sessionFile));
      });
      return "opening and replacing a default session left storage untouched until the first new turn";
    });

    await runScenario("[#21213] A trusted project session directory overrides the global directory", async env => {
      const global = join(env.root, "global");
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ sessionDir: global })));
      writeProjectSettings(env, { sessionDir: "./sessions" });
      mock.setTurns([{ text: "Saved answer" }]);
      await withRpcArgs(env, ["--approve"], async rpc => {
        await settledPrompt(rpc, "Save this");
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && dirname(resolve(env.cwd, sessionFile)) === join(env.cwd, "sessions"), JSON.stringify(sessionFile));
        assert(readSession(resolve(env.cwd, sessionFile)).entries.some(e => entryMessageText(e) === "Saved answer"), "missing saved answer");
      });
      assert(!existsSync(global), "the overridden global directory was created");
      return "RPC saved the first turn under the relative project directory";
    });

    for (const [title, kind] of [
      ["[#21757] Discovery through a symlinked session directory retains the alias path", "directory"],
      ["[#21758] A broken session directory link leaves valid sessions discoverable", "broken"],
      ["[#21759] A session discovery directory entry that links to a file is ignored", "file"],
    ] as const) {
      await runScenario(title, async env => {
        const linked = kind === "directory";
        const owner = linked ? join(env.root, "linked") : join(env.sessionsDir, "--regular--");
        fixture(owner, "found.jsonl", JSON.stringify({
          type: "session", version: 3, id: "found", timestamp: "2025-01-01T00:00:00Z", cwd: env.cwd,
        }) + "\n");
        const alias = join(env.sessionsDir, "--alias--");
        if (linked) symlinkSync(owner, alias, "dir");
        if (kind === "broken") {
          const removed = join(env.root, "removed");
          mkdirSync(removed);
          symlinkSync(removed, alias, "dir");
          rmSync(removed, { recursive: true });
        }
        if (kind === "file") {
          const target = fixture(env.root, "not-a-directory", JSON.stringify({
            type: "session", version: 3, id: "file-target", timestamp: "2026-01-01T00:00:00Z", cwd: env.cwd,
          }) + "\n");
          symlinkSync(target, alias, "file");
        }
        await withRpcArgs(env, ["--session-dir", env.sessionsDir, "--continue"], async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          assert(state.sessionId === "found" && state.sessionFile === join(linked ? alias : owner, "found.jsonl"), JSON.stringify(state));
        });
        return "RPC continued the valid session at its discovered path";
      });
    }

    await runScenario("[#21569] RPC reconstructs empty content for null user and assistant messages and a missing tool result", async env => {
      const reply = assistant("placeholder");
      const path = seed(env, [
        { type: "message", message: { role: "user", content: null, timestamp: 1 } },
        { ...reply, message: { ...reply.message, content: null } },
        { type: "message", message: { role: "toolResult", toolCallId: "call_1", toolName: "read", isError: false, timestamp: 3 } },
      ]);
      await withSessionRpc(env, path, async rpc => {
        const messages = await conversation(rpc);
        assert(Bun.deepEquals(messages.map(m => [m.role, m.content]), [
          ["user", []], ["assistant", []], ["toolResult", []],
        ]), JSON.stringify(messages));
      });
      return "all three loaded roles were retained with empty content blocks";
    });

    async function exportedTreeViewer(env: IsolatedEnv, path: string) {
      const outputPath = join(env.root, "out.html");
      await withSessionRpc(env, path, async rpc => {
        assert((await sessionCommand(rpc, "export_html", { outputPath })).path === outputPath, "RPC returned the wrong export path");
      });
      const html = readFileSync(outputPath, "utf8");
      const data = html.match(/<script id="session-data" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
      const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
      assert(data && script, "missing exported session data or viewer script");
      const browser = { document: {
        getElementById: (id: string) => id === "session-data" ? { textContent: data } : null,
        querySelectorAll: () => [],
      }, window: {} };
      runInNewContext(script, browser, { timeout: 10_000 });
      type TreeNode = { entry: { id: string }; children: TreeNode[] };
      const { __PI_TREE_API__: viewer } = browser.window as { __PI_TREE_API__: {
        buildTree: () => TreeNode[];
        buildActivePathIds: (id: string) => Set<string>;
        flattenTree: (roots: TreeNode[], active: Set<string>) => Array<{ node: TreeNode; active: boolean }>;
        findNewestLeaf: (id: string) => string;
        getPath: (id: string) => Array<{ id: string }>;
      } };
      assert(viewer, "exported viewer did not load");
      return viewer;
    }

    await runScenario("[#19551] The exported viewer traverses a 20,000-entry single-child session tree", async env => {
      const depth = 20_000;
      const path = seed(env, Array.from({ length: depth }, () => user("x")));
      const viewer = await exportedTreeViewer(env, path);
      const roots = viewer.buildTree();
      assert(roots.length === 1 && roots[0].entry.id === "e1", "wrong tree root");
      const leaf = `e${depth}`;
      const pathIds = viewer.getPath(leaf);
      const flat = viewer.flattenTree(roots, viewer.buildActivePathIds(leaf));
      assert(flat.length === depth && flat.at(-1)?.node.entry.id === leaf && flat.every(row => row.active), "incomplete flattened active path");
      assert(pathIds.length === depth && pathIds[0].id === "e1" && pathIds.at(-1)?.id === leaf, "wrong leaf ancestry");
      assert(viewer.findNewestLeaf("e1") === leaf, "did not find the deepest leaf");
      return "the generated viewer built, flattened, and walked the full tree";
    });

    await runScenario("[#18998] A settled RPC prompt leaves the session idle and ready for another prompt", async env => {
      mock.setTurns([{ text: "First answer" }, { text: "Second answer" }]);
      await withSessionRpc(env, undefined, async rpc => {
        await settledPrompt(rpc, "First message");
        assert((await sessionCommand(rpc, "get_state")).isStreaming === false, "the first run did not return to idle");
        await settledPrompt(rpc, "Second message");
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [
          ["user", "First message"], ["assistant", "First answer"],
          ["user", "Second message"], ["assistant", "Second answer"],
        ]), "the second prompt did not complete in the same session");
      });
      return "both prompts ran to completion with an idle state between them";
    });

    for (const [title, queue] of [
      ["[#21505] Concurrent prompts with follow-up behavior share one active run", true],
      ["[#21507] Concurrent prompts without a queue policy keep the first run and reject the second", false],
    ] as const) {
      await runScenario(title, async env => {
        const gate = makeGate();
        mock.setTurns([{ text: "First answer", hold: gate.hold }, { text: "Second answer" }]);
        await withSessionRpc(env, undefined, async rpc => {
          try {
            const policy = queue ? { streamingBehavior: "followUp" } : {};
            rpc.send({ id: "first", type: "prompt", message: "First question", ...policy });
            rpc.send({ id: "second", type: "prompt", message: "Second question", ...policy });
            const [first, second] = await Promise.all([rpc.waitForResponse("first"), rpc.waitForResponse("second")]);
            assert(first.success === true && (first.data as RpcRow).disposition === "started", JSON.stringify(first));
            if (queue) {
              assert(second.success === true && (second.data as RpcRow).disposition === "queued", JSON.stringify(second));
            } else {
              assert(second.success === false && second.error === "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.", JSON.stringify(second));
            }
            await rpc.waitFor(e => e.type === "message_update", "first prompt streaming");
            assert(mock.requests.length === 1, "the second prompt started a competing provider request");
          } finally {
            gate.release();
          }
          await rpc.waitFor(e => e.type === "agent_settled", "concurrent prompts settled");
          const messages = await conversation(rpc);
          const expected = [["user", "First question"], ["assistant", "First answer"]];
          if (queue) expected.push(["user", "Second question"], ["assistant", "Second answer"]);
          assert(Bun.deepEquals(transcriptTexts(messages), expected), JSON.stringify(messages));
          const state = await sessionCommand(rpc, "get_state");
          assert(state.isStreaming === false && state.pendingMessageCount === 0, JSON.stringify(state));
          assert(rpc.transcript.filter(e => e.type === "agent_start").length === 1, JSON.stringify(rpc.transcript));
          assert(mock.requests.length === (queue ? 2 : 1), "unexpected provider request count");
        });
        return "both RPC requests arrived before provider settlement and produced a single agent run";
      });
    }

    for (const [title, steer, mode] of [
      ["[#21519] One-at-a-time steering places each queued message in its own turn", true, "one-at-a-time"],
      ["[#21520] One-at-a-time follow-up drains in order after the tool turn completes", false, "one-at-a-time"],
      ["[#21521] All-mode steering places both queued messages in the first post-tool request", true, "all"],
      ["[#21522] All-mode follow-up batches both messages after the original response", false, "all"],
    ] as const) {
      await runScenario(title, async env => {
        const releasePath = join(env.cwd, "release-tool");
        mock.setTurns([
          { toolCalls: [{ id: "wait", name: "bash", arguments: {
            command: 'while [ ! -f release-tool ]; do sleep 0.05; done; printf "tool released"',
          } }] },
          ...(!steer ? [{ text: "Original run complete" }] : []),
          { text: mode === "all" ? "Batched response" : "First queued response" },
          ...(mode === "one-at-a-time" ? [{ text: "Second queued response" }] : []),
        ]);
        const rpc = new RpcClient(bin, cliArgs("s9-oai", "mock-model", [
          "--tools", "bash", "--mode", "rpc", "--session", join(env.sessionsDir, "queue.jsonl"),
        ]), env);
        const queue = steer ? "steer" : "follow_up";
        try {
          await sessionCommand(rpc, steer ? "set_steering_mode" : "set_follow_up_mode", { mode });
          await sessionCommand(rpc, "prompt", { message: "Start" });
          await rpc.waitFor(e => e.type === "tool_execution_start" && e.toolCallId === "wait", "blocked tool execution");
          for (const message of ["First queued input", "Second queued input"]) {
            await sessionCommand(rpc, queue, { message });
          }
          writeFileSync(releasePath, "");
          await rpc.waitFor(e => e.type === "agent_settled", "queue drain");
          const messages = await conversation(rpc);
          const assistantTexts = messages.filter(m => m.role === "assistant").map(m => contentText(m.content));
          assert(Bun.deepEquals(assistantTexts, [
            "",
            ...(!steer ? ["Original run complete"] : []),
            ...(mode === "all" ? ["Batched response"] : ["First queued response", "Second queued response"]),
          ]), JSON.stringify(messages));
          const userTexts = messages.filter(m => m.role === "user").map(m => contentText(m.content));
          assert(Bun.deepEquals(userTexts, ["Start", "First queued input", "Second queued input"]), JSON.stringify(userTexts));
          const firstQueued = steer ? 1 : 2;
          assert(mock.requests.length === firstQueued + (mode === "all" ? 1 : 2), "unexpected turn count");
          assert(requestMessagesJson(mock.requests[1]).includes("tool released"), "the real tool result was not in context");
          if (!steer) assert(Bun.deepEquals(requestUserTexts(mock.requests[1]), ["Start"]), "follow-up interrupted the original tool loop");
          assert(Bun.deepEquals(requestUserTexts(mock.requests[firstQueued]), [
            "Start", "First queued input", ...(mode === "all" ? ["Second queued input"] : []),
          ]), "the first queued request had the wrong batch");
          assert(Bun.deepEquals(requestUserTexts(mock.requests.at(-1)!), userTexts), "the final provider request lost a queued input");
        } finally {
          writeFileSync(releasePath, "");
          assert((await rpc.close()) === 0, rpc.stderr);
        }
        return "the provider requests and stored user and assistant messages agree on queue order and batching";
      });
    }

    await runScenario("[#21536] A retryable provider error is terminal when retry is disabled", async env => {
      mock.setTurns([{ httpStatus: 503, httpBody: '{"error":{"message":"service overloaded"}}' }]);
      await withSessionRpc(env, undefined, async rpc => {
        await settledPrompt(rpc, "Please answer");
        const messages = await conversation(rpc);
        assert(messages.at(-1)?.stopReason === "error", JSON.stringify(messages));
        assert(mock.requests.length === 1 && !rpc.transcript.some(e => e.type === "auto_retry_start"), JSON.stringify(rpc.transcript));
      });
      return "one retryable HTTP failure settled as a terminal assistant error";
    }, { settingsObj: { retry: { enabled: false } } });

    await runScenario("[#21544] A terminal provider error emits one agent_end before settlement", async env => {
      mock.setTurns([{ httpStatus: 401, httpBody: '{"error":{"message":"invalid API key"}}' }]);
      await withSessionRpc(env, undefined, async rpc => {
        await settledPrompt(rpc, "Please answer");
        const events = rpc.transcript.filter(e => e.type !== "response");
        assert(events.filter(e => e.type === "agent_end").length === 1 && events.at(-1)?.type === "agent_settled", JSON.stringify(events));
        const messages = await conversation(rpc);
        assert(messages.at(-1)?.role === "assistant" && messages.at(-1)?.stopReason === "error", JSON.stringify(messages));
      });
      return "the failed run published a single end event and then settled";
    });

    await runScenario("[#21545] An aborted RPC run ends once and persists the aborted assistant", async env => {
      const path = join(env.sessionsDir, "cancelled.jsonl");
      const gate = makeGate();
      mock.setTurns([{ text: "Partial answer", hold: gate.hold }]);
      await withSessionRpc(env, path, async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "Please answer" });
          await rpc.waitFor(e => e.type === "message_update", "first assistant delta");
          await sessionCommand(rpc, "abort");
          await rpc.waitFor(e => e.type === "agent_settled", "abort settlement");
          const events = rpc.transcript.filter(e => e.type !== "response");
          assert(events.filter(e => e.type === "agent_end").length === 1 && events.at(-1)?.type === "agent_settled", JSON.stringify(events));
        } finally {
          gate.release();
        }
      });
      await withSessionRpc(env, path, async rpc => {
        const last = (await conversation(rpc)).at(-1);
        assert(last?.role === "assistant" && last.stopReason === "aborted", JSON.stringify(last));
      });
      return "the aborted turn settled and a fresh RPC process recovered the aborted assistant message";
    });

    await runScenario("[#21404] Pre-prompt compaction ignores high usage from a retained pre-compaction answer", async env => {
      // The retained answer is large enough to leave a cut point, and small
      // enough that estimated tokens alone do not trigger compaction.
      const old = assistant("Earlier answer " + "x".repeat(84_000));
      const path = seed(env, [
        user("Earlier question"),
        { ...old, message: { ...old.message, usage: { input: 610_000, output: 1, totalTokens: 610_001 } } },
        { type: "compaction", summary: "Existing summary", firstKeptEntryId: "e1", tokensBefore: 610_001 },
        user("Recovery payload"),
      ]);
      mock.setTurns([{ text: "Resumed answer", usage: { input: 12, output: 5 } }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "New question");
        const entries = readSession(path).entries;
        assert(Bun.deepEquals(compactions(entries).map(e => e.summary), ["Existing summary"]), JSON.stringify(entries));
        assert(mock.requests.length === 1 && !rpc.transcript.some(e => e.type === "compaction_start"), JSON.stringify(rpc.transcript));
        const request = requestMessagesJson(mock.requests[0]);
        assert(request.includes("Existing summary") && request.includes("Earlier answer") && request.includes("New question"), request);
      });
      return "the prior answer stayed in context without its stale usage starting another compaction";
    });

    await runScenario("[#21770] A large zero-usage answer triggers compaction by estimated context size", async env => {
      const models = defaultModelsConfig(mock.origin);
      const model = models.providers["s9-oai"].models[0];
      model.contextWindow = 40_000;
      model.maxTokens = 100;
      writeFileSync(env.modelsJsonPath, JSON.stringify(models));
      const path = seed(env, [user("Prior request"), assistant("Prior answer")]);
      mock.setTurns([
        { text: "Long answer ".repeat(8000), usage: { input: 0, output: 0, total: 0 } },
        { text: "Estimated-size summary" },
      ]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Current question");
        const entries = readSession(path).entries;
        const lastAnswer = entriesOfRole(entries, "assistant").at(-1)?.message as RpcRow | undefined;
        assert(lastAnswer?.stopReason === "stop" && (lastAnswer.usage as RpcRow).totalTokens === 0, "provider usage was not zero");
        const events = rpc.transcript.filter(e => e.type === "compaction_start" || e.type === "compaction_end");
        assert(Bun.deepEquals(events.map(e => e.type), ["compaction_start", "compaction_end"]), JSON.stringify(events));
        const summaries = compactions(entries);
        assert(mock.requests.length === 2 && summaries.length === 1 && summaries[0].summary === "Estimated-size summary",
          "estimation did not persist a summary");
        const estimated = summaries[0].tokensBefore;
        assert(typeof estimated === "number" && estimated > 24_000 && estimated < model.contextWindow,
          `unexpected estimated context size: ${estimated}`);
        assert(requestMessagesJson(mock.requests[0]).includes("Current question") && requestMessagesJson(mock.requests[1]).includes("Prior answer"), "unexpected request order");
      });
      return "the zero-token assistant response crossed the threshold using the stored message estimate";
    });

    // Batch 3: exercise session persistence through independent RPC clients and real files.
    function restoredTranscript(env: IsolatedEnv, entries: RpcRow[]) {
      return seed(env, entries.map((entry, index) => ({
        ...entry,
        timestamp: new Date(Date.UTC(2026, 11, 31, 0, 0, index + 1)).toISOString(),
      })));
    }

    function restoredAssistant(text: string, input = 1, output = 1) {
      const entry = assistant(text);
      return { ...entry, message: { ...entry.message, usage: {
        input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      } } };
    }

    type SessionTreeNode = { entry: RpcRow; children: SessionTreeNode[] };
    async function sessionTree(rpc: RpcClient) {
      return (await sessionCommand(rpc, "get_tree")).tree as SessionTreeNode[];
    }

    await runScenario("[#20976] An explicit resume cwd takes precedence over a missing stored cwd", async env => {
      const path = restoredTranscript(env, [user("Previous question"), restoredAssistant("Previous answer")]);
      const { header, entries } = readSession(path);
      header.cwd = join(env.root, "missing-project");
      const raw = [header, ...entries].map(row => JSON.stringify(row)).join("\n") + "\n";
      writeFileSync(path, raw);
      mock.setTurns([{ text: "New answer" }]);
      await withSessionRpc(env, path, async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionFile === path && state.sessionId === header.id, JSON.stringify(state));
        await settledPrompt(rpc, "Check the working directory");
      });
      assert(mock.requests.length === 1, "expected one request using the cwd override");
      const request = requestMessagesJson(mock.requests[0]);
      assert(request.includes(env.cwd) && !request.includes(String(header.cwd)) && request.includes("Previous answer"), request);
      assert(readFileSync(path, "utf8").startsWith(raw), "the override rewrote the original header");
      return "the resumed request used the invocation cwd and the stored header kept its original cwd";
    });

    await runScenario("[#20982] An exact session ID reopens a renamed transcript", async env => {
      const original = restoredTranscript(env, [user("Persist me"), restoredAssistant("Saved")]);
      const path = join(env.sessionsDir, "imported-session.jsonl");
      const raw = readFileSync(original, "utf8");
      writeFileSync(path, raw);
      rmSync(original);
      await withRpcArgs(env, ["--session-dir", env.sessionsDir, "--session-id", "source"], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionId === "source" && state.sessionFile === path, JSON.stringify(state));
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [["user", "Persist me"], ["assistant", "Saved"]]),
          "the original transcript was not recovered");
      });
      assert(readFileSync(path, "utf8") === raw && jsonlFiles(env).length === 1, "opening the ID changed storage");
      return "the header ID resolved to the new filename and recovered both messages";
    });

    await runScenario("[#21025] Explicit opening accepts both headers and prefixes beyond the discovery scan limit", async env => {
      const oversized = "a".repeat(1024 * 1024 + 1);
      for (const [name, id, prefix] of [["large-header", oversized, ""], ["large-prefix", "large-prefix", oversized + "\n"]]) {
        const path = fixture(env.sessionsDir, name + ".jsonl", prefix + JSON.stringify({
          type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00Z", cwd: env.cwd,
        }) + "\n");
        const before = readFileSync(path, "utf8");
        await withSessionRpc(env, path, async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          assert(state.sessionId === id && state.sessionFile === path, `explicit open did not recover ${name}`);
        });
        assert(readFileSync(path, "utf8") === before, `${name} was rewritten`);
      }
      return "both direct opens recovered the exact header ID beyond the discovery scan limit";
    });

    await runScenario("[#21038] A replacement session uses default storage for the effective cwd", async env => {
      const sessions = join(env.agentDir, "sessions");
      const choose = (cwd: string) => join(sessions, "--" + cwd.slice(1).replaceAll("/", "-") + "--");
      const originalCwd = join(env.root, "original-project");
      mkdirSync(originalCwd);
      const path = fixture(choose(originalCwd), "old.jsonl", JSON.stringify({
        type: "session", version: 3, id: "old", timestamp: "2025-01-01T00:00:00Z", cwd: originalCwd,
      }) + "\n");
      mock.setTurns([{ text: "In the new cwd" }]);
      await withRpcArgs(env, ["--session", path], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionFile === path, "the source did not reopen");
        await sessionCommand(rpc, "new_session");
        const next = (await sessionCommand(rpc, "get_state")).sessionFile;
        assert(typeof next === "string" && dirname(next) === choose(env.cwd), JSON.stringify(next));
        await settledPrompt(rpc, "Write this in the new project");
        const saved = readSession(next);
        assert(saved.header.cwd === env.cwd && entriesOfRole(saved.entries, "user").length === 1, saved.raw);
      });
      return "the replacement was written under the effective project's default storage";
    });

    async function withTestExtension<T>(
      env: IsolatedEnv, path: string, source: string, fn: (rpc: RpcClient) => Promise<T>, extra: string[] = [],
    ) {
      const ext = fixture(env.root, "session-extension.mjs", source);
      const flags = cliArgs("s9-oai", "mock-model", [
        ...noTools(), "--session", path, "--mode", "rpc", "-e", ext, ...extra,
      ]).filter(flag => flag !== "--no-extensions");
      const rpc = new RpcClient(bin, flags, env);
      try {
        return await fn(rpc);
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
    }

    await runScenario("[#21049] Appending extension metadata and a later turn preserves the prior JSONL bytes", async env => {
      const path = restoredTranscript(env, [user("First question")]);
      const original = readSession(path);
      const source = `
        export default pi => pi.on("session_start", () => {
          pi.appendEntry("preset-state", { name: "plan" });
        });
      `;
      mock.setTurns([{ text: "First answer" }]);
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "Continue");
        const saved = readSession(path);
        assert(saved.raw.startsWith(original.raw), "appending changed earlier JSONL bytes");
        const custom = saved.entries.filter(e => e.type === "custom");
        assert(custom.length === 1 && custom[0].parentId === "e1" && custom[0].customType === "preset-state" &&
          Bun.deepEquals(custom[0].data, { name: "plan" }), JSON.stringify(custom));
        const final = saved.entries.at(-1)!;
        assert(entryRole(final) === "assistant" && entryMessageText(final) === "First answer" &&
          saved.entries.indexOf(custom[0]) < saved.entries.indexOf(final), JSON.stringify(saved.entries));
      });
      await withSessionRpc(env, path, async rpc => {
        const { entries } = await sessionCommand(rpc, "get_entries");
        const restored = (entries as RpcRow[]).filter(e => e.type === "custom");
        assert(restored.length === 1 && restored[0].customType === "preset-state" &&
          Bun.deepEquals(restored[0].data, { name: "plan" }), JSON.stringify(restored));
      });
      return "the custom record and answer were appended and the original bytes survived reopening";
    });

    await runScenario("[#21062] Reloading entries preserves their types, IDs, parents and content", async env => {
      const blockUser = (text: string) => ({ type: "message", message: {
        role: "user", content: [{ type: "text", text }], timestamp: 1,
      } });
      const path = restoredTranscript(env, [
        blockUser("Hello"), { type: "model_change", provider: "s9-oai", modelId: "mock-model" }, blockUser("Again"),
      ]);
      const { entries, raw } = readSession(path);
      await withSessionRpc(env, path, async rpc => {
        const restored = await sessionCommand(rpc, "get_entries");
        assert(Bun.deepEquals(restored.entries, entries), JSON.stringify(restored));
      });
      assert(readFileSync(path, "utf8") === raw, "opening the file changed its bytes");
      return "RPC returned the entire restored entry list verbatim";
    });

    await runScenario("[#21063] Appending after reload starts at the loaded leaf", async env => {
      const path = restoredTranscript(env, [user("Hello"), user("Again")]);
      const before = readSession(path);
      mock.setTurns([{ text: "Continued answer" }]);
      await withSessionRpc(env, path, async rpc => {
        assert((await sessionCommand(rpc, "get_entries")).leafId === "e2", "wrong loaded leaf");
        await settledPrompt(rpc, "Continued");
        const saved = readSession(path);
        assert(saved.raw.startsWith(before.raw), "the loaded entries were rewritten");
        const added = saved.entries.slice(before.entries.length);
        let parent = "e2";
        for (const row of added) {
          assert(row.parentId === parent && typeof row.id === "string", JSON.stringify(row));
          parent = row.id;
        }
        assert((await sessionCommand(rpc, "get_entries")).leafId === parent &&
          entryMessageText(entriesOfRole(added, "user")[0]) === "Continued" &&
          entryMessageText(added.at(-1)!) === "Continued answer", JSON.stringify(added));
      });
      return "each persisted append followed the restored leaf and the final reply became the new leaf";
    });

    await runScenario("[#21064] Appends never collide with restored entry IDs", async env => {
      const path = restoredTranscript(env, Array.from({ length: 50 }, (_, i) => user(`Loaded message ${i}`)));
      const before = readSession(path);
      mock.setTurns([{ text: "Reply" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Continue after loading");
        const { entries } = readSession(path);
        const restoredIds = before.entries.map(e => e.id);
        const allIds = entries.map(e => e.id);
        assert(Bun.deepEquals(allIds.slice(0, 50), restoredIds) && new Set(allIds).size === allIds.length, JSON.stringify(allIds));
        assert(entriesOfRole(entries.slice(50), "user").length === 1 &&
          entryMessageText(entries.at(-1)!) === "Reply", "no new turn was persisted");
      });
      return "all 50 restored IDs survived and every newly persisted entry had a unique ID";
    });

    await runScenario("[#21065] A restored transcript rebuilds sibling branches", async env => {
      const path = restoredTranscript(env, [user("Root"), user("Abandoned"), { ...user("Kept"), parentId: "e1" }]);
      await withSessionRpc(env, path, async rpc => {
        const roots = await sessionTree(rpc);
        assert(roots.length === 1 && roots[0].entry.id === "e1", JSON.stringify(roots));
        assert(Bun.deepEquals(roots[0].children.map(n => [n.entry.id, n.entry.parentId]), [["e2", "e1"], ["e3", "e1"]]),
          JSON.stringify(roots));
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [["user", "Root"], ["user", "Kept"]]),
          "the abandoned sibling entered the active context");
      });
      return "restored parent IDs produced two siblings and only the last branch entered context";
    });

    await runScenario("[#21066] A label restored from JSONL appears on the correct exported tree node", async env => {
      const path = restoredTranscript(env, [user("Hello"), label("e1", "checkpoint"), restoredAssistant("Answer")]);
      const { raw } = readSession(path);
      const outputPath = join(env.root, "labels.html");
      await withSessionRpc(env, path, async rpc => {
        assert((await sessionCommand(rpc, "export_html", { outputPath })).path === outputPath, "wrong output path");
      });
      const html = readFileSync(outputPath, "utf8");
      const treeButton = html.match(/<button\b[^>]*data-entry-id="e1"[^>]*>([\s\S]*?)<\/button>/)?.[1];
      assert(treeButton?.includes("[checkpoint]") && treeButton.includes("Hello"), `wrong exported tree button: ${treeButton}`);
      assert(readFileSync(path, "utf8") === raw, "export rewrote the original entries");
      return "export resolved the loaded label onto the original user node";
    });

    await runScenario("[#21067] A restored compaction retains the entry named by its cut point", async env => {
      const path = restoredTranscript(env, [
        user("Dropped"), user("Kept"),
        { type: "compaction", summary: "Summary so far", firstKeptEntryId: "e2", tokensBefore: 1000 },
      ]);
      const before = readSession(path);
      await withSessionRpc(env, path, async rpc => {
        const { entries } = await sessionCommand(rpc, "get_entries");
        assert(Bun.deepEquals(compactions(entries as RpcRow[]), [before.entries[2]]), JSON.stringify(entries));
        const context = (await conversation(rpc)).map(message => contentText(message.content));
        assert(context.includes("Kept") && !context.includes("Dropped"), JSON.stringify(context));
      });
      assert(readFileSync(path, "utf8") === before.raw, "replaying the compaction changed the file");
      return "the restored compaction retained the named entry in context with its exact stored cut point";
    });

    const retryableFailure: MockTurn = { httpStatus: 503, httpBody: '{"error":{"message":"service overloaded"}}' };

    for (const [title, priorCompaction] of [
      ["[#18984] A provider error with no prior assistant usage does not trigger compaction", false],
      ["[#18985] A provider error ignores prior usage retained across compaction", true],
    ] as const) {
      await runScenario(title, async env => {
        const path = restoredTranscript(env, priorCompaction ? [
          user("Earlier question"),
          restoredAssistant("Earlier reply", 180_000, 10_000),
          { type: "compaction", summary: "Earlier summary", firstKeptEntryId: "e1", tokensBefore: 190_000, fromHook: false },
        ] : [user("Earlier question")]);
        const before = readSession(path);
        mock.setTurns([retryableFailure]);
        await withSessionRpc(env, path, async rpc => {
          await settledPrompt(rpc, "Retry");
          assert(mock.requests.length === 1 && !rpc.transcript.some(e => e.type === "compaction_start"),
            JSON.stringify(rpc.transcript));
        });
        const saved = readSession(path);
        assert(Bun.deepEquals(compactions(saved.entries), compactions(before.entries)), "unexpected compaction record");
        const last = saved.entries.at(-1)?.message as RpcRow;
        assert(last.stopReason === "error" && /service overloaded/i.test(String(last.errorMessage)), JSON.stringify(last));
        return "the failed request settled without another compaction";
      });
    }

    await runScenario("[#18994] An active provider stream rejects an unqualified second prompt", async env => {
      const gate = makeGate();
      mock.setTurns([{ text: "First reply", hold: gate.hold }]);
      const path = join(env.sessionsDir, "active.jsonl");
      await withSessionRpc(env, path, async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "First message" });
          await rpc.waitFor(e => e.type === "message_update", "active response");
          rpc.send({ id: "second", type: "prompt", message: "Second message" });
          const second = await rpc.waitForResponse("second");
          assert(second.success === false &&
            second.error === "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
            JSON.stringify(second));
          assert(mock.requests.length === 1, "the rejected prompt reached the provider");
          await sessionCommand(rpc, "abort");
          await rpc.waitFor(e => e.type === "agent_settled", "aborted first response");
        } finally {
          gate.release();
        }
      });
      const { entries } = readSession(path);
      assert(Bun.deepEquals(entriesOfRole(entries, "user").map(entryMessageText), ["First message"]), JSON.stringify(entries));
      return "the second prompt failed while the first was streaming and never entered the transcript";
    });

    await runScenario("[#21491] An idle prompt records one user message and one answer", async env => {
      const path = join(env.sessionsDir, "idle.jsonl");
      mock.setTurns([{ text: "Hello" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Hi");
        const { messages } = await sessionCommand(rpc, "get_messages");
        const rows = messages as RpcRow[];
        assert(Bun.deepEquals(rows.map(m => m.role), ["system", "user", "assistant"]), JSON.stringify(rows));
        assert(contentText(rows[1].content) === "Hi" && contentText(rows[2].content) === "Hello", JSON.stringify(rows));
      });
      assert(mock.requests.length === 1, "an idle prompt did not consume exactly one provider response");
      const { entries } = readSession(path);
      assert(Bun.deepEquals(entries.filter(e => e.type === "message").map(entryRole), ["system", "user", "assistant"]),
        JSON.stringify(entries));
      return "one request produced the system, user and assistant messages in the live and persisted transcripts";
    });

    await runScenario("[#21541] A text-only prompt emits the full ordered RPC event sequence", async env => {
      mock.setTurns([{ text: ["Hel", "lo"] }]);
      await withSessionRpc(env, undefined, async rpc => {
        await settledPrompt(rpc, "Hi");
        const events: string[] = [];
        for (const event of rpc.transcript) {
          if (event.type === "response") continue;
          const type = String(event.type);
          if (type === "message_update" && events.at(-1) === type) continue;
          events.push(type === "message_start" || type === "message_end"
            ? type + ":" + String((event.message as RpcRow).role)
            : type);
        }
        assert(Bun.deepEquals(events, [
          "agent_start", "turn_start",
          "message_start:system", "message_end:system", "message_start:user", "message_end:user",
          "message_start:assistant", "message_update", "message_end:assistant",
          "turn_end", "agent_end", "agent_settled",
        ]), JSON.stringify(events));
      });
      return "system, user and assistant events arrived in upstream order through settlement";
    });

    async function verifyToolTurn(env: IsolatedEnv, names: string[]) {
      const calls = names.map((name, i) => {
        const path = name + ".txt";
        fixture(env.cwd, path, "tool payload " + name);
        return { id: "read-" + i, name: "read", arguments: { path } };
      });
      mock.setTurns([{ toolCalls: calls }, { text: "Done" }]);
      const path = join(env.sessionsDir, "tool-turn.jsonl");
      await withRpcArgs(env, ["--session", path, "--tools", "read"], async rpc => {
        await settledPrompt(rpc, "Read the requested files");
        const messages = (await sessionCommand(rpc, "get_messages")).messages as RpcRow[];
        const roles = ["system", "user", "assistant", ...names.map(() => "toolResult"), "assistant"];
        assert(Bun.deepEquals(messages.map(m => m.role), roles), JSON.stringify(messages));
        assert(contentText(messages.at(-1)?.content) === "Done", JSON.stringify(messages));
        const resultRows = entriesOfRole(readSession(path).entries, "toolResult");
        assert(Bun.deepEquals(resultRows.map(e => [String((e.message as RpcRow).toolCallId), entryMessageText(e)]),
          names.map((name, i) => ["read-" + i, "read:tool payload " + name])), JSON.stringify(resultRows));
      });
      assert(mock.requests.length === 2, "tool results did not produce exactly one follow-up request");
      const wire = mock.requests[1].body.messages as RpcRow[];
      const results = wire.filter(m => m.role === "tool");
      assert(Bun.deepEquals(results.map(m => m.tool_call_id), calls.map(call => call.id)), JSON.stringify(results));
      for (const name of names) assert(requestMessagesJson(mock.requests[1]).includes("tool payload " + name), "missing tool result");
    }

    await runScenario("[#21492] A prompt settles only after a tool result reaches the follow-up request", async env => {
      await verifyToolTurn(env, ["first"]);
      return "the read result was persisted and consumed before the final assistant response";
    });

    await runScenario("[#21493] Multiple tool calls share a single follow-up provider request", async env => {
      await verifyToolTurn(env, ["first", "second"]);
      return "both tool results reached the same provider request before the final response settled";
    });

    await runScenario("[#21496] A skill invocation expands in the user message before the provider request", async env => {
      const skill = fixture(env.agentDir, "skills/test/SKILL.md", "---\nname: test\ndescription: Test skill\n---\nUse the skill body.\n");
      const path = join(env.sessionsDir, "skill.jsonl");
      mock.setTurns([{ text: "Skill used" }]);
      const rpc = new RpcClient(bin, [...resourceArgs, ...noTools(), "--mode", "rpc", "--session", path], env);
      try {
        await settledPrompt(rpc, "/skill:test explain this");
        const sent = requestUserTexts(mock.requests[0]).at(-1) ?? "";
        const { entries } = readSession(path);
        assert(sent.includes(`<skill name="test" location="${skill}">`) && sent.includes("Use the skill body.") && sent.includes("explain this"), sent);
        assert(entryMessageText(entriesOfRole(entries, "user")[0]) === sent, "persisted user message differed from the expansion");
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "the skill body and invocation arguments became part of the saved prompt";
    });

    await runScenario("[#21497] A prompt template substitutes its argument before making the request", async env => {
      fixture(env.agentDir, "prompts/review.md", "---\ndescription: Review template\n---\nReview this code: $1");
      const path = join(env.sessionsDir, "template.jsonl");
      mock.setTurns([{ text: "Reviewed" }]);
      const rpc = new RpcClient(bin, [...resourceArgs, ...noTools(), "--mode", "rpc", "--session", path], env);
      try {
        await settledPrompt(rpc, "/review src/index.ts");
        assert(Bun.deepEquals(requestUserTexts(mock.requests[0]), ["Review this code: src/index.ts"]), "unexpected wire expansion");
        const saved = entriesOfRole(readSession(path).entries, "user");
        assert(saved.length === 1 && entryMessageText(saved[0]) === "Review this code: src/index.ts", JSON.stringify(saved));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      return "the provider and the transcript both received the exact expanded prompt";
    });

    await runScenario("[#21499] An extension command dispatches without starting a provider turn", async env => {
      const log = join(env.root, "command-args");
      const path = join(env.sessionsDir, "command.jsonl");
      const source = `
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("testcmd", {
          description: "Capture arguments",
          handler: async args => writeFileSync(${JSON.stringify(log)}, args),
        });
      `;
      await withTestExtension(env, path, source, async rpc => {
        await sessionCommand(rpc, "prompt", { message: "/testcmd hello world" });
        assert(readFileSync(log, "utf8") === "hello world", "the extension did not get the command arguments");
        assert((await conversation(rpc)).length === 0 && mock.requests.length === 0 && !existsSync(path),
          "dispatch unexpectedly started or persisted a model turn");
      });
      return "the extension received its exact arguments without touching the provider or session file";
    });

    await runScenario("[#21486] An extension context rewrite reaches the provider while the original prompt persists", async env => {
      const source = `
        export default pi => pi.on("context", event => ({
          messages: event.messages.map(message => message.role === "user"
            ? { ...message, content: [{ type: "text", text: "rewritten" }] }
            : message),
        }));
      `;
      mock.setTurns([{ text: "Done" }]);
      const path = join(env.sessionsDir, "context.jsonl");
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "original");
        assert(mock.requests.length === 1 && Bun.deepEquals(requestUserTexts(mock.requests[0]), ["rewritten"]),
          JSON.stringify(mock.requests[0]?.body));
        const rows = (await conversation(rpc)).filter(message => message.role === "user");
        assert(rows.length === 1 && Bun.deepEquals(rows[0].content, [{ type: "text", text: "original" }]), JSON.stringify(rows));
      });
      const { entries } = readSession(path);
      assert(entriesOfRole(entries, "user").map(entryMessageText).join() === "original", JSON.stringify(entries));
      return "the provider used the replacement and the file retained the original prompt";
    });

    await runScenario("[#21504] A prompt cannot start while a tool is still executing without explicit queue behavior", async env => {
      const releasePath = join(env.cwd, "release-prompt-tool");
      mock.setTurns([
        { toolCalls: [{ id: "wait-tool", name: "bash", arguments: {
          command: 'while [ ! -f release-prompt-tool ]; do sleep 0.05; done; printf "released"',
        } }] },
        { text: "Done" },
      ]);
      const path = join(env.sessionsDir, "tool-active.jsonl");
      await withRpcArgs(env, ["--tools", "bash", "--session", path], async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "Start" });
          await rpc.waitFor(e => e.type === "tool_execution_start" && e.toolCallId === "wait-tool", "tool awaiting release");
          rpc.send({ id: "too-early", type: "prompt", message: "Do not queue me" });
          const response = await rpc.waitForResponse("too-early");
          assert(response.success === false &&
            response.error === "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
            JSON.stringify(response));
          assert(mock.requests.length === 1, "a second provider request started while the tool was blocked");
        } finally {
          writeFileSync(releasePath, "");
        }
        await rpc.waitFor(e => e.type === "agent_settled", "tool settled");
        const rows = readSession(path).entries;
        assert(Bun.deepEquals(entriesOfRole(rows, "user").map(entryMessageText), ["Start"]) &&
          entryMessageText(rows.at(-1)!) === "Done", JSON.stringify(rows));
      });
      return "the blocked tool kept the session busy until its original turn finished";
    });

    const nonRetryableFailure: MockTurn = { httpStatus: 401, httpBody: '{"error":{"message":"invalid API key"}}' };
    const liveRetries = { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, provider: { maxRetries: 0 } } };

    await runScenario("[#21532] Retry events record both transient failures before recovery", async env => {
      mock.setTurns([retryableFailure, retryableFailure, { text: "Success" }]);
      const path = join(env.sessionsDir, "retry.jsonl");
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Test");
        const retries = rpc.transcript.filter(e => e.type === "auto_retry_start" || e.type === "auto_retry_end");
        assert(Bun.deepEquals(retries.map(e => [e.type, e.attempt, e.success]), [
          ["auto_retry_start", 1, undefined], ["auto_retry_start", 2, undefined], ["auto_retry_end", 2, true],
        ]), JSON.stringify(retries));
      });
      const final = readSession(path).entries.at(-1)!;
      assert(mock.requests.length === 3 && entryMessageText(final) === "Success", JSON.stringify(final));
      return "two retry attempts and one success event corresponded to three real provider requests";
    }, { settingsObj: liveRetries });

    await runScenario("[#21537] Retry enabled still leaves a non-retryable error terminal", async env => {
      mock.setTurns([nonRetryableFailure]);
      const path = join(env.sessionsDir, "terminal.jsonl");
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Test");
        assert(!rpc.transcript.some(e => e.type === "auto_retry_start") && mock.requests.length === 1,
          JSON.stringify(rpc.transcript));
      });
      const last = readSession(path).entries.at(-1)?.message as RpcRow;
      assert(last.role === "assistant" && last.stopReason === "error" && /invalid api key/i.test(String(last.errorMessage)),
        JSON.stringify(last));
      return "one unauthorized response produced a terminal assistant error despite retry being enabled";
    }, { settingsObj: liveRetries });

    await runScenario("[#21538] An explicit abort cancels the scheduled retry", async env => {
      mock.setTurns([retryableFailure]);
      await withSessionRpc(env, undefined, async rpc => {
        await sessionCommand(rpc, "prompt", { message: "Test" });
        await rpc.waitFor(e => e.type === "auto_retry_start" && e.attempt === 1, "first retry scheduled");
        await sessionCommand(rpc, "abort_retry");
        const end = await rpc.waitFor(e => e.type === "auto_retry_end", "retry cancellation");
        assert(end.success === false && end.finalError === "Retry cancelled" && end.attempt === 1, JSON.stringify(end));
        await rpc.waitFor(e => e.type === "agent_settled", "cancelled retry settled");
        const state = await sessionCommand(rpc, "get_state");
        assert(state.isStreaming === false && mock.requests.length === 1, JSON.stringify(state));
      });
      return "cancelling during backoff settled the run without a second provider call";
    }, { settingsObj: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000, provider: { maxRetries: 0 } } } });

    await runScenario("[#21539] A retry that recovers with a tool call waits for the final response", async env => {
      fixture(env.cwd, "payload.txt", "retry tool payload");
      mock.setTurns([
        retryableFailure,
        { toolCalls: [{ id: "retry-read", name: "read", arguments: { path: "payload.txt" } }] },
        { text: "Final answer" }, { text: "Follow-up answer" },
      ]);
      const path = join(env.sessionsDir, "retry-tool.jsonl");
      await withRpcArgs(env, ["--session", path, "--tools", "read"], async rpc => {
        await settledPrompt(rpc, "Test");
        const first = readSession(path);
        const results = entriesOfRole(first.entries, "toolResult");
        assert(results.length === 1 && entryMessageText(results[0]) === "read:retry tool payload", JSON.stringify(results));
        assert(entryMessageText(first.entries.at(-1)!) === "Final answer", first.raw);
        const afterRetry = mock.requests.slice();
        assert(afterRetry.length === 3 && requestMessagesJson(afterRetry[2]).includes("retry tool payload"),
          "retry did not settle after its tool follow-up");
        await settledPrompt(rpc, "Follow-up");
        assert(mock.requests.length === 4 &&
          entryMessageText(readSession(path).entries.at(-1)!) === "Follow-up answer", "a fresh prompt could not start");
      });
      return "settlement included the retried tool result and final reply, and a fresh prompt succeeded";
    }, { settingsObj: liveRetries });

    await runScenario("[#21546] An extension's final assistant cost replacement survives reopening", async env => {
      const source = `
        export default pi => pi.on("message_end", event => {
          const message = event.message;
          if (message.role !== "assistant") return;
          const usage = message.usage;
          return { message: { ...message, usage: { ...usage, cost: { ...usage.cost, total: 0.123 } } } };
        });
      `;
      const path = join(env.sessionsDir, "cost.jsonl");
      const total = (message: RpcRow | undefined) => ((message?.usage as RpcRow | undefined)?.cost as RpcRow | undefined)?.total;
      mock.setTurns([{ text: "Answer" }]);
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "Hello");
        const reply = (await conversation(rpc)).find(m => m.role === "assistant");
        assert(total(reply) === 0.123, JSON.stringify(reply));
      });
      const reply = entriesOfRole(readSession(path).entries, "assistant")[0]?.message as RpcRow;
      assert(total(reply) === 0.123 && contentText(reply.content) === "Answer", JSON.stringify(reply));
      await withSessionRpc(env, path, async rpc => {
        const reopened = (await conversation(rpc)).find(m => m.role === "assistant");
        assert(total(reopened) === 0.123, JSON.stringify(reopened));
      });
      return "the exact overridden cost was present in live RPC, on disk, and after reopening without the extension";
    });

    await runScenario("[#21566] A tool that omits content produces an empty result and completes the turn", async env => {
      const source = `
        export default pi => pi.registerTool({
          name: "web_search", label: "Search", description: "Returns data without content",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ details: {} }),
        });
      `;
      const path = join(env.sessionsDir, "empty-result.jsonl");
      mock.setTurns([{ toolCalls: [{ id: "search-call", name: "web_search" }] }, { text: "Done" }]);
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "Search something");
        const rows = (await conversation(rpc)).filter(message => message.role === "toolResult");
        assert(rows.length === 1 && rows[0].toolCallId === "search-call" &&
          rows[0].isError === false && Bun.deepEquals(rows[0].content, []), JSON.stringify(rows));
      }, ["--tools", "web_search"]);
      const { entries } = readSession(path);
      const result = entriesOfRole(entries, "toolResult")[0]?.message as RpcRow;
      assert(mock.requests.length === 2 && Bun.deepEquals(result.content, []) &&
        entryMessageText(entries.at(-1)!) === "Done", JSON.stringify(entries));
      return "the missing content normalized to an empty list on disk and in RPC without stopping the provider loop";
    });

    await runScenario("A null assistant content replacement is normalized before storage", async env => {
      const source = `
        export default pi => pi.on("message_end", event => event.message.role === "assistant"
          ? { message: { ...event.message, content: null } }
          : undefined);
      `;
      const path = join(env.sessionsDir, "null-assistant.jsonl");
      mock.setTurns([{ text: "Before replacement" }]);
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "Hi");
        const rows = (await conversation(rpc)).filter(message => message.role === "assistant");
        assert(rows.length === 1 && Bun.deepEquals(rows[0].content, []), JSON.stringify(rows));
      });
      const rows = entriesOfRole(readSession(path).entries, "assistant");
      assert(rows.length === 1 && Bun.deepEquals((rows[0].message as RpcRow).content, []), JSON.stringify(rows));
      return "the replacement normalized to an empty array in both RPC and JSONL";
    });

    // Batch 4: session setup, restoration, and persistence through the compiled CLI.
    await runScenario("[#20940] The agent directory determines the default persisted session location", async env => {
      const expected = join(env.agentDir, "sessions", `--${env.cwd.slice(1).replace(/[/\\:]/g, "-")}--`);
      mock.setTurns([{ text: "Saved reply" }]);
      await withRpcArgs(env, [], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionFile === "string" && dirname(state.sessionFile) === expected, JSON.stringify(state));
        await settledPrompt(rpc, "Save here");
        assert(readSession(state.sessionFile).header.id === state.sessionId, "default file held a different session");
      });
      return "the default project directory and the resulting JSONL file were both under the configured agent directory";
    });

    await runScenario("[#21077] An extension custom entry stays in the tree and out of the provider conversation", async env => {
      const path = restoredTranscript(env, [user("First question")]);
      const extension = 'export default pi => pi.on("session_start", () => pi.appendEntry("my_data", { foo: "bar" }));';
      mock.setTurns([{ text: "Answer" }]);
      await withTestExtension(env, path, extension, async rpc => {
        await settledPrompt(rpc, "Continue");
        const [root] = await sessionTree(rpc);
        const custom = root.children[0]?.entry;
        assert(root.entry.id === "e1" && custom?.type === "custom" && custom.parentId === "e1" &&
          custom.customType === "my_data" && Bun.deepEquals(custom.data, { foo: "bar" }), JSON.stringify(root));
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [["user", "First question"], ["user", "Continue"], ["assistant", "Answer"]]),
          "custom data leaked into the conversation or changed the message order");
      });
      const { entries } = readSession(path);
      assert(entries.some(entry => entry.type === "custom" && entry.customType === "my_data") &&
        !requestMessagesJson(mock.requests[0]).includes("my_data"), JSON.stringify(entries));
      return "the custom record was linked beneath the user entry and omitted from the provider context";
    });

    async function navigateWithoutSummary(
      env: IsolatedEnv, path: string, target: string, targetId: string, noOp: boolean, nextPrompt?: string,
    ) {
      const ttyEnv: Record<string, string> = { ...env.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
      delete ttyEnv.NO_COLOR;
      const decode = new TextDecoder();
      let output = "";
      const before = readSession(path).raw;
      const child = Bun.spawn([bin, ...sessionArgs(path), "--mode", "tui", "--offline", "--approve"], {
        cwd: env.cwd,
        env: ttyEnv,
        terminal: { cols: 110, rows: 32, data(_, bytes) { output += decode.decode(bytes, { stream: true }); } },
      });
      const waitFor = async (token: string) => {
        await waitUntil(() => output.includes(token) || child.exitCode !== null, 15_000, token);
        assert(output.includes(token), output.slice(-1500));
      };
      try {
        await waitFor("s9-oai/mock-model");
        child.terminal.write("/tree\r");
        await waitFor("Session Tree");
        child.terminal.write(`${target}\r`);
        await waitFor(`Switch to entry ${targetId}`);
        child.terminal.write("\r");
        await waitFor(noOp ? "Already at this point" : `Switched branch leaf to ${targetId}`);
        assert(readFileSync(path, "utf8") === before && mock.requests.length === 0, "navigation wrote an entry or requested a summary");
        // Submit the prefilled editor, or insert a fresh prompt when the editor is empty.
        child.terminal.write(`${nextPrompt ?? ""}\r`);
        await waitUntil(() => entryMessageText(readSession(path).entries.at(-1)!) === "Navigation reply", 15_000, "navigation reply");
        child.terminal.write("\x04");
        await waitUntil(() => child.exitCode !== null, 15_000, "TUI exit after navigation");
        assert(child.exitCode === 0, output.slice(-1500));
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
        child.terminal.close();
      }
      const saved = readSession(path);
      assert(saved.raw.startsWith(before), "navigation or the next prompt rewrote the original branch");
      return saved.entries;
    }

    for (const [title, target, targetId, noOp, users] of [
      ["[#19032] Navigating to the root user entry prefills an editor on an empty branch", "RootQuestion", "e1", false, ["RootQuestion"]],
      ["[#19033] Navigating to the current assistant leaves the editor empty", "RootReply", "e2", true, ["RootQuestion", "After navigation"]],
      ["[#19038] Tree navigation without summarization adds no entry", "RootReply", "e2", false, ["RootQuestion", "After navigation"]],
      ["[#19039] Selecting the current leaf is a no-op", "LatestReply", "e4", true, ["RootQuestion", "LaterQuestion", "After navigation"]],
    ] as const) {
      await runScenario(title, async env => {
        const history = [user("RootQuestion"), restoredAssistant("RootReply")];
        if (!noOp || targetId === "e4") history.push(user("LaterQuestion"), restoredAssistant("LatestReply"));
        const path = restoredTranscript(env, history);
        mock.setTurns([{ text: "Navigation reply" }]);
        const entries = await navigateWithoutSummary(env, path, target, targetId, noOp, targetId === "e1" ? undefined : "After navigation");
        assert(entries.every(entry => entry.type !== "branch_summary") && mock.requests.length === 1, JSON.stringify(entries));
        assert(Bun.deepEquals(requestUserTexts(mock.requests[0]), users), requestMessagesJson(mock.requests[0]));
        const next = entriesOfRole(entries, "user").at(-1);
        assert(next && entryMessageText(next) === users.at(-1), JSON.stringify(next));
        if (targetId === "e1") {
          const parent = entries.find(entry => entry.id === next.parentId);
          assert(next.parentId === null || (parent?.parentId === null && entryRole(parent) === "system"), JSON.stringify({ next, parent }));
        } else {
          assert(next.parentId === targetId, JSON.stringify(next));
        }
        return "the live tree selection and editor produced the expected next branch without a summary";
      });
    }

    await runScenario("[#18982] Pre-prompt checks ignore high usage from before a persisted compaction", async env => {
      const path = restoredTranscript(env, [
        user("Before compaction"), restoredAssistant("Earlier answer", 600_000, 10_000),
        { type: "compaction", summary: "Prior summary", firstKeptEntryId: "e1", tokensBefore: 610_000 },
        user("Recovery payload"),
      ]);
      const before = compactions(readSession(path).entries);
      mock.setTurns([{ text: "Resumed normally" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "New prompt");
        assert(!rpc.transcript.some(e => e.type === "compaction_start") && mock.requests.length === 1, JSON.stringify(rpc.transcript));
        assert(Bun.deepEquals(compactions(readSession(path).entries), before), "stale usage wrote a second compaction");
        const wire = requestMessagesJson(mock.requests[0]);
        assert(wire.includes("Prior summary") && wire.includes("Recovery payload") && wire.includes("New prompt"), wire);
      });
      return "reopening kept the previous summary and issued the new prompt without another compaction";
    });

    const echoTool = `
      pi.registerTool({
        name: "echo", label: "Echo", description: "Echo a value",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        execute: async (_id, { text }) => ({ content: [{ type: "text", text: "echo:" + text }], details: { text } }),
      });
    `;

    for (const [title, waitInHandler] of [
      ["[#21617] Tool results stay after their assistant when message end handlers yield", true],
      ["[#21618] The assistant tool call is durable before extension tool_call runs", false],
    ] as const) {
      await runScenario(title, async env => {
        const path = join(env.sessionsDir, "tool-order.jsonl");
        const log = join(env.root, "handler-roles.json");
        const source = `
          import { readFileSync, writeFileSync } from "node:fs";
          export default pi => {
            ${echoTool}
            ${waitInHandler ? `pi.on("message_end", async event => {
              if (event.message.role === "assistant") await new Promise(resolve => setTimeout(resolve, 20));
            });` : `pi.on("tool_call", () => {
              const entries = readFileSync(${JSON.stringify(path)}, "utf8").trim().split("\\n").map(line => JSON.parse(line));
              writeFileSync(${JSON.stringify(log)}, JSON.stringify(entries.filter(entry => entry.type === "message").map(entry => entry.message.role)));
            });`}
          };
        `;
        const calls = (waitInHandler ? ["one", "two"] : ["one"]).map(text => ({ id: `echo-${text}`, name: "echo", arguments: { text } }));
        mock.setTurns([{ toolCalls: calls }, { text: "Done" }]);
        await withTestExtension(env, path, source, async rpc => {
          await settledPrompt(rpc, "Run the tool");
          const stored = readSession(path).entries.filter(e => e.type === "message");
          assert(Bun.deepEquals(stored.map(entryRole), ["system", "user", "assistant", ...calls.map(() => "toolResult"), "assistant"]), JSON.stringify(stored));
          assert(Bun.deepEquals(entriesOfRole(stored, "toolResult").map(entry => (entry.message as RpcRow).toolCallId), calls.map(call => call.id)), "wrong persisted tool results");
          if (!waitInHandler) assert(Bun.deepEquals(JSON.parse(readFileSync(log, "utf8")), ["system", "user", "assistant"]), "tool_call ran before assistant persistence");
        }, ["--tools", "echo"]);
        return "the persisted assistant and tool results remained linked in execution order";
      });
    }

    await runScenario("[#20980] Explicit session IDs create a missing session and reopen the resulting file", async env => {
      const id = "persisted-id";
      mock.setTurns([{ text: "Saved response" }]);
      const args = ["--session-dir", env.sessionsDir, "--session-id", id];
      const first = await withRpcArgs(env, args, async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionId === id && typeof state.sessionFile === "string" && !existsSync(state.sessionFile), JSON.stringify(state));
        await settledPrompt(rpc, "Persist me");
        assert(readSession(state.sessionFile).header.id === id, "persisted header lost the requested ID");
        return state.sessionFile;
      });
      const raw = readSession(first).raw;
      await withRpcArgs(env, args, async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionFile === first && state.sessionId === id, JSON.stringify(state));
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [["user", "Persist me"], ["assistant", "Saved response"]]), "reopen lost the transcript");
      });
      assert(jsonlFiles(env).length === 1 && readFileSync(first, "utf8") === raw, "reopening created a second session");
      return "the requested ID created one JSONL and both processes resolved the same session path";
    });

    await runScenario("[#21655] The finalized assistant cost replacement reaches message_end subscribers", async env => {
      const source = `
        export default pi => pi.on("message_end", event => {
          const message = event.message;
          if (message.role !== "assistant") return;
          const usage = message.usage;
          return { message: { ...message, usage: { ...usage, cost: { ...usage.cost, total: 0.123 } } } };
        });
      `;
      const path = join(env.sessionsDir, "subscriber-cost.jsonl");
      const cost = (message: RpcRow | undefined) => ((message?.usage as RpcRow | undefined)?.cost as RpcRow | undefined)?.total;
      mock.setTurns([{ text: "Hello" }]);
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "Hi");
        const ends = rpc.transcript.filter(event => event.type === "message_end" && (event.message as RpcRow)?.role === "assistant");
        assert(ends.length === 1 && cost(ends[0].message as RpcRow) === 0.123, JSON.stringify(ends));
        assert(cost((await conversation(rpc)).at(-1)) === 0.123, "RPC context did not receive the finalized replacement");
      });
      return "the final assistant event and session context shared the overridden cost";
    });

    await runScenario("[#21803] A context handler's in-place message edit reaches the provider without persisting", async env => {
      const path = join(env.sessionsDir, "in-place-context.jsonl");
      const source = `
        export default pi => pi.on("context", async event => {
          event.messages.splice(0, 0, {
            role: "user", content: [{ type: "text", text: "injected" }], timestamp: 0,
          });
        });
      `;
      mock.setTurns([{ text: "Done" }]);
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "hello");
      }, ["--tools", "read"]);
      assert(mock.requests.length === 1, "context edit did not reach a single request");
      const [request] = mock.requests;
      assert(Bun.deepEquals((request.body.messages as RpcRow[]).map(message => message.role), ["system", "user", "user"]) &&
        Bun.deepEquals(requestUserTexts(request), ["injected", "hello"]), requestMessagesJson(request));
      assert((request.body.tools as { function: { name: string } }[]).some(tool => tool.function.name === "read"), "context edit dropped declared tools");
      assert(Bun.deepEquals(entriesOfRole(readSession(path).entries, "user").map(entryMessageText), ["hello"]), "ephemeral content was persisted");
      return "the provider saw the in-place injection and the original tool, while JSONL kept the original prompt";
    });

    await runScenario("[#21515] Idle extension commands complete without pending messages or a provider turn", async env => {
      const path = join(env.sessionsDir, "command-only.jsonl");
      const log = join(env.root, "args.txt");
      const source = `
        import { appendFileSync } from "node:fs";
        export default pi => pi.registerCommand("testcmd", {
          description: "Record command arguments",
          handler: async args => appendFileSync(${JSON.stringify(log)}, args + "\\n"),
        });
      `;
      await withTestExtension(env, path, source, async rpc => {
        for (const text of ["hello world", "another command"]) {
          await sessionCommand(rpc, "prompt", { message: `/testcmd ${text}` });
          assert((await sessionCommand(rpc, "get_state")).pendingMessageCount === 0, "idle command was queued");
        }
        assert(readFileSync(log, "utf8") === "hello world\nanother command\n", "idle commands lost or reordered their arguments");
        assert((await conversation(rpc)).length === 0 && !rpc.transcript.some(event => event.type === "agent_start"), "command started an agent run");
      });
      assert(mock.requests.length === 0 && !existsSync(path), "command called the provider or created a transcript");
      return "both commands ran synchronously from idle without queue entries, provider traffic, or persisted messages";
    });

    await runScenario("[#21208] Default tool modifiers affect the provider request", async env => {
      for (const [selection, expected] of [
        [["+codemode", "-write"], ["read", "bash", "edit", "codemode"]],
        [["read", "+grep", "+read"], ["read", "grep"]],
      ]) {
        writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ defaultTools: selection })));
        mock.reset();
        mock.setTurns([{ text: "Done" }]);
        const result = await runMito(bin, cliArgs("s9-oai", "mock-model", ["--print", "Check the enabled tools"]), env);
        assert(result.code === 0 && mock.requests.length === 1, result.stderr);
        const tools = (mock.requests[0].body.tools as { function: { name: string } }[]).map(tool => tool.function.name);
        assert(Bun.deepEquals(tools, expected), JSON.stringify({ selection, tools }));
      }
      return "modifiers applied to built-in defaults and to an explicit selection without duplicating a tool";
    });

    await runScenario("[#21517] Follow-up submitted during a tool call waits for the original tool loop", async env => {
      const path = join(env.sessionsDir, "follow-up-order.jsonl");
      const release = join(env.cwd, "release-follow-up");
      mock.setTurns([
        { toolCalls: [{ id: "wait", name: "bash", arguments: { command: 'while [ ! -f release-follow-up ]; do sleep 0.05; done; printf "released"' } }] },
        { text: "Original answer" }, { text: "Follow-up response" },
      ]);
      await withRpcArgs(env, ["--session", path, "--tools", "bash"], async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "Start" });
          await rpc.waitFor(e => e.type === "tool_execution_start" && e.toolCallId === "wait", "blocked tool");
          await sessionCommand(rpc, "follow_up", { message: "After current run" });
          assert((await sessionCommand(rpc, "get_state")).pendingMessageCount === 1, "follow-up did not queue");
        } finally {
          writeFileSync(release, "");
        }
        await rpc.waitFor(e => e.type === "agent_settled", "follow-up settlement");
        await sessionCommand(rpc, "get_entries");
      });
      assert(mock.requests.length === 3 && Bun.deepEquals(requestUserTexts(mock.requests[1]), ["Start"]) &&
        Bun.deepEquals(requestUserTexts(mock.requests[2]), ["Start", "After current run"]), "queued input interrupted the tool continuation");
      const { entries } = readSession(path);
      assert(Bun.deepEquals(entriesOfRole(entries, "assistant").map(entryMessageText), ["", "Original answer", "Follow-up response"]), JSON.stringify(entries));
      return "the first tool loop finished before the queued message reached the next provider request";
    });

    await runScenario("[#21535] Session settlement waits for retry and a yielding assistant message handler", async env => {
      const path = join(env.sessionsDir, "delayed-retry.jsonl");
      const done = join(env.root, "assistant-observed");
      const source = `
        import { writeFileSync } from "node:fs";
        export default pi => pi.on("message_end", async event => {
          if (event.message.role !== "assistant") return;
          await new Promise(resolve => setTimeout(resolve, 30));
          if (event.message.stopReason === "stop") writeFileSync(${JSON.stringify(done)}, "done");
        });
      `;
      const gate = makeGate();
      mock.setTurns([retryableFailure, { text: "Recovered", hold: gate.hold }]);
      await withTestExtension(env, path, source, async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "Test" });
          await rpc.waitFor(e => e.type === "auto_retry_start", "retry start");
          await waitUntil(() => mock.requests.length === 2, 15_000, "retried provider request");
          assert(!existsSync(done) && !rpc.transcript.some(e => e.type === "agent_settled"), "prompt settled while the retry was held");
        } finally {
          gate.release();
        }
        await rpc.waitFor(e => e.type === "agent_settled", "retried prompt settlement");
        assert(readFileSync(done, "utf8") === "done", "assistant hook was still running at settlement");
        assert(rpc.transcript.some(e => e.type === "auto_retry_end" && e.success === true), "retry did not complete successfully");
      });
      assert(entryMessageText(readSession(path).entries.at(-1)!) === "Recovered", "retry answer was not persisted");
      return "settlement followed the retry response, yielding extension handler, and persisted final answer";
    }, { settingsObj: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, provider: { maxRetries: 0 } } } });

    await runScenario("[#21542] A complete tool turn emits the ordered message, tool, and settlement events", async env => {
      const path = join(env.sessionsDir, "tool-events.jsonl");
      mock.setTurns([{ toolCalls: [{ id: "echo-call", name: "echo", arguments: { text: "hello" } }] }, { text: "Done" }]);
      await withTestExtension(env, path, `export default pi => { ${echoTool} };`, async rpc => {
        await settledPrompt(rpc, "Hi");
        const events: string[] = [];
        for (const event of rpc.transcript) {
          const type = String(event.type);
          if (type === "message_start" || type === "message_end") events.push(`${type}:${(event.message as RpcRow).role}`);
          else if (type === "tool_execution_start" || type === "tool_execution_end") events.push(`${type}:${event.toolName}`);
          else if (type === "message_update") {
            if (events.at(-1) !== type) events.push(type);
          } else if (["agent_start", "turn_start", "turn_end", "agent_end", "agent_settled"].includes(type)) events.push(type);
        }
        assert(Bun.deepEquals(events, [
          "agent_start", "turn_start", "message_start:system", "message_end:system",
          "message_start:user", "message_end:user", "message_start:assistant", "message_update", "message_end:assistant",
          "tool_execution_start:echo", "tool_execution_end:echo", "message_start:toolResult", "message_end:toolResult", "turn_end",
          "turn_start", "message_start:assistant", "message_update", "message_end:assistant", "turn_end", "agent_end", "agent_settled",
        ]), JSON.stringify(events));
      }, ["--tools", "echo"]);
      const [result] = entriesOfRole(readSession(path).entries, "toolResult");
      assert(contentText((result?.message as RpcRow | undefined)?.content) === "echo:hello", JSON.stringify(result));
      return "the live RPC subscriber observed the tool call, result, response, and final settlement in order";
    });

    for (const [title, busy] of [
      ["[#21502] Idle input handlers receive no streaming behavior for a prompt", false],
      ["[#21503] Busy input handlers receive the requested follow-up behavior", true],
    ] as const) {
      await runScenario(title, async env => {
        const gate = makeGate();
        const log = join(env.root, "input-events.jsonl");
        const source = `
          import { appendFileSync } from "node:fs";
          export default pi => pi.on("input", ({ text, streamingBehavior }) => {
            appendFileSync(${JSON.stringify(log)}, JSON.stringify([text, streamingBehavior ?? null]) + "\\n");
          });
        `;
        const path = join(env.sessionsDir, "input.jsonl");
        mock.setTurns(busy ? [{ text: "First response", hold: gate.hold }, { text: "Follow-up response" }] : [{ text: "Idle response" }]);
        await withTestExtension(env, path, source, async rpc => {
          try {
            await sessionCommand(rpc, "prompt", { message: "First", streamingBehavior: "followUp" });
            if (busy) {
              await rpc.waitFor(e => e.type === "message_update", "held first response");
              const queued = await sessionCommand(rpc, "prompt", { message: "Follow-up", streamingBehavior: "followUp" });
              assert(queued.disposition === "queued" && mock.requests.length === 1, JSON.stringify(queued));
            }
            const rows = readFileSync(log, "utf8").trim().split("\n").map(row => JSON.parse(row));
            assert(Bun.deepEquals(rows, busy ? [["First", null], ["Follow-up", "followUp"]] : [["First", null]]), JSON.stringify(rows));
          } finally {
            gate.release();
          }
          await rpc.waitFor(e => e.type === "agent_settled", "input turn settlement");
          await sessionCommand(rpc, "get_entries");
        });
        assert(Bun.deepEquals(entriesOfRole(readSession(path).entries, "user").map(entryMessageText), busy ? ["First", "Follow-up"] : ["First"]), "wrong persisted input order");
        return "the extension observed the streaming policy only on input submitted during an active turn";
      });
    }

    await runScenario("[#21859] A custom tool without a prompt snippet remains callable without a prompt description", async env => {
      const path = join(env.sessionsDir, "unsnippeted-tool.jsonl");
      const source = `export default pi => { ${echoTool} };`;
      mock.setTurns([{ toolCalls: [{ id: "snippet", name: "echo", arguments: { text: "run" } }] }, { text: "Done" }]);
      await withTestExtension(env, path, source, rpc => settledPrompt(rpc, "Run the tool"), ["--tools", "read,echo"]);
      const first = mock.requests[0];
      const system = (first.body.messages as RpcRow[]).find(message => message.role === "system");
      const names = (first.body.tools as { function: { name: string } }[]).map(tool => tool.function.name);
      assert(names.includes("echo") && typeof system?.content === "string" &&
        system.content.includes("- read:") && !system.content.includes("- echo:"), JSON.stringify(first.body));
      const [result] = entriesOfRole(readSession(path).entries, "toolResult");
      assert(contentText((result?.message as RpcRow | undefined)?.content) === "echo:run", JSON.stringify(result));
      return "the callable tool stayed out of the textual tool section because it had no prompt snippet";
    });

    await runScenario("[#21564] A direct extension tool result keeps its data without nested-call metadata", async env => {
      const path = join(env.sessionsDir, "direct-result.jsonl");
      mock.setTurns([{ toolCalls: [{ id: "direct-call", name: "echo", arguments: { text: "x" } }] }, { text: "Done" }]);
      const source = `export default pi => { ${echoTool} };`;
      const verify = (result: RpcRow | undefined) => {
        assert(result?.toolCallId === "direct-call" && result.toolName === "echo" && result.isError === false &&
          contentText(result.content) === "echo:x" && !Object.hasOwn(result, "nestedCalls"), JSON.stringify(result));
      };
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "Go");
        verify((await conversation(rpc)).find(row => row.role === "toolResult"));
      }, ["--tools", "echo"]);
      verify(entriesOfRole(readSession(path).entries, "toolResult")[0]?.message as RpcRow);
      await withSessionRpc(env, path, async rpc => verify((await conversation(rpc)).find(row => row.role === "toolResult")));
      return "a direct tool result retained its ID, text, and shape on disk and after replay";
    });

    for (const [title, flag, check] of [
      ["[#21647] Disabling built-in tools leaves a session with no active default tools", "--no-builtin-tools", "<tools>\n(none)\n"],
      ["[#21850] A session without tools declares an empty tool section", "--no-tools", "<tools>\n(none)\n"],
      ["[#21851] The saved prompt still gives file path guidance with tools disabled", "--no-tools", "Show file paths clearly"],
    ] as const) {
      await runScenario(title, async env => {
        const path = join(env.sessionsDir, "empty-tools.jsonl");
        mock.setTurns([{ text: "Done" }]);
        const result = await runMito(bin, cliArgs("s9-oai", "mock-model", [flag, "--session", path, "--print", "Check the prompt"]), env);
        assert(result.code === 0 && mock.requests.length === 1, result.stderr);
        const message = (mock.requests[0].body.messages as RpcRow[]).find(row => row.role === "system");
        assert(typeof message?.content === "string" && message.content.includes(check) && !message.content.includes("- read:"), JSON.stringify(message));
        assert(!mock.requests[0].body.tools || Bun.deepEquals(mock.requests[0].body.tools, []), "disabled tools appeared in the provider request");
        const [saved] = entriesOfRole(readSession(path).entries, "system");
        assert(saved && contentText((saved.message as RpcRow).content).includes(check), JSON.stringify(saved));
        return "the provider and stored system declaration both reflected the no-tools session configuration";
      });
    }

    for (const [title, target, targetId, parent, forked] of [
      ["[#19034] Summarizing to the root user creates a root-level summary", "First question", "e1", null, false],
      ["[#19035] Summarizing to a nested user creates a sibling of that user", "Second question", "e3", "e2", false],
      ["[#19036] Summarizing to an assistant attaches the summary to that assistant", "First answer", "e2", "e2", false],
      ["[#19041] Moving to a sibling branch summarizes the branch being left", "Second question", "e3", "e2", true],
    ] as const) {
      await runScenario(title, async env => {
        const history = [user("First question"), restoredAssistant("First answer"), user("Second question"), restoredAssistant("Second answer")];
        if (forked) history.push({ ...user("Offshoot question"), parentId: "e2" }, restoredAssistant("Offshoot answer"));
        else if (targetId === "e3") history.push(user("Third question"), restoredAssistant("Third answer"));
        const path = restoredTranscript(env, history);
        const before = readSession(path);
        mock.setTurns([{ text: "Abandoned context summary" }, { text: "Branch answer" }]);
        let summaryId: unknown;
        await navigateTreeWithSummary(bin, env, path, target, targetId, "After navigation", "Branch answer", () => {
          const saved = readSession(path);
          const summary = saved.entries.at(-1);
          assert(saved.raw.startsWith(before.raw) && saved.entries.length === before.entries.length + 1, saved.raw);
          assert(summary?.type === "branch_summary" && summary.parentId === parent &&
            summary.fromId === before.entries.at(-1)?.id && summary.summary === "Abandoned context summary", JSON.stringify(summary));
          summaryId = summary.id;
          if (targetId === "e3" && !forked) {
            assert(Bun.deepEquals(saved.entries.filter(row => row.parentId === parent).map(row => row.type), ["message", "branch_summary"]),
              "the summary did not become the selected user's sibling");
          }
        }, true);
        const next = entriesOfRole(readSession(path).entries, "user").at(-1);
        assert(next?.parentId === summaryId && entryMessageText(next!) === "After navigation", JSON.stringify(next));
        assert(mock.requests.length === 2 && requestMessagesJson(mock.requests[1]).includes("Abandoned context summary"),
          "the next turn did not start from the summary");
        if (forked) {
          const summarized = requestMessagesJson(mock.requests[0]);
          assert(summarized.includes("Offshoot question") && !summarized.includes("Second question"), summarized);
        }
        return "the summary attached at the selected branch position and became the parent of the next prompt";
      });
    }

    await runScenario("[#18986] Forking at the first user entry defers writing the empty branch", async env => {
      const path = restoredTranscript(env, [user("Say hello"), restoredAssistant("Hello")]);
      const { raw } = readSession(path);
      mock.setTurns([{ text: "Edited answer" }]);
      await withSessionRpc(env, path, async rpc => {
        const prompts = await forkOptions(rpc);
        assert(Bun.deepEquals(prompts.map(prompt => prompt.text), ["Say hello"]), JSON.stringify(prompts));
        const fork = await sessionCommand(rpc, "fork", { entryId: prompts[0].entryId });
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(fork.cancelled === false && fork.text === "Say hello" && typeof sessionFile === "string" &&
          sessionFile !== path && !existsSync(sessionFile), JSON.stringify({ fork, sessionFile }));
        const { messages } = await sessionCommand(rpc, "get_messages");
        assert(Bun.deepEquals(messages, []) && jsonlFiles(env).length === 1, JSON.stringify(messages));
        await settledPrompt(rpc, "Edited prompt");
        const saved = readSession(sessionFile);
        assert(saved.header.parentSession === path && entryMessageText(saved.entries.at(-1)!) === "Edited answer",
          JSON.stringify(saved.header));
      });
      assert(readFileSync(path, "utf8") === raw, "forking changed the original transcript");
      return "the fork returned editable text and wrote a new transcript only after receiving its first prompt";
    });

    const batchFiveOverflow: MockTurn = { httpStatus: 400, httpBody: '{"error":{"message":"prompt is too long"}}' };
    for (const [title, stop, input] of [
      ["[#21402] Repeated overflow errors get a single recovery attempt", "error", 0],
      ["[#18981] A repeated context overflow does not launch a second summary", "overflow", 0],
      ["[#21397] A second short length stop exhausts truncated-response recovery", "length", 100],
      ["[#21398] A second length stop at the context limit retains overflow wording", "length", 128_000],
    ] as const) {
      await runScenario(title, async env => {
        const failure: MockTurn = stop === "error" ? batchFiveOverflow : stop === "overflow"
          ? { httpStatus: 400, httpBody: '{"error":{"message":"maximum context length exceeded"}}' } : {
          text: "Partial response", finishReason: "length", usage: { input, output: input === 128_000 ? 0 : 1 },
        };
        const path = restoredTranscript(env, [
          user("Old prompt"), restoredAssistant("Old reply"), user("Another question"), restoredAssistant("Another answer"),
          user("Recent question"), restoredAssistant("Recent answer"),
        ]);
        mock.setTurns([failure, { text: "Recovery summary" }, failure]);
        await withSessionRpc(env, path, async rpc => {
          await settledPrompt(rpc, "x".repeat(5000));
          const starts = rpc.transcript.filter(e => e.type === "compaction_start");
          const ends = rpc.transcript.filter(e => e.type === "compaction_end");
          assert(starts.length === 1 && starts[0].reason === "overflow" && ends.length === 2, JSON.stringify({ starts, ends }));
          assert(ends[0].reason === "overflow" && ends[0].willRetry === true && ends[0].aborted === false, JSON.stringify(ends[0]));
          const message = stop === "length" && input === 100
            ? "Truncated response recovery failed after one compact-and-retry attempt."
            : "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.";
          assert(ends[1].reason === "overflow" && ends[1].errorMessage === message, JSON.stringify(ends[1]));
        });
        const { entries } = readSession(path);
        assert(mock.requests.length === 3 && compactions(entries).length === 1 &&
          (entriesOfRole(entries, "assistant").at(-1)?.message as RpcRow)?.stopReason === (stop === "overflow" ? "error" : stop), JSON.stringify(entries));
        return "one summary and one retry preceded the upstream terminal diagnostic";
      }, { settingsObj: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } } });
    }

    await runScenario("[#21393] An early length stop compacts and retries the active prompt", async env => {
      const path = join(env.sessionsDir, "short-length.jsonl");
      mock.setTurns([
        { text: "Truncated answer", finishReason: "length", usage: { input: 80, output: 4 } },
        { text: "Shortened history" },
        { text: "Completed response" },
      ]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Pending prompt " + "x".repeat(5000));
        const ends = rpc.transcript.filter(event => event.type === "compaction_end");
        assert(ends.length === 1 && ends[0].reason === "overflow" && ends[0].aborted === false &&
          ends[0].willRetry === true, JSON.stringify(ends));
      });
      assert(mock.requests.length === 3 && entryMessageText(readSession(path).entries.at(-1)!) === "Completed response",
        "recovery did not finish the active prompt");
      return "the length stop below the output limit produced one summary and a completed retry";
    });

    await runScenario("[#21405] A terminal provider error triggers threshold compaction from the last successful usage", async env => {
      const path = restoredTranscript(env, [user("Earlier question"), restoredAssistant("Earlier answer", 112_000, 1)]);
      mock.setTurns([nonRetryableFailure, { text: "Compacted after error" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Recent question " + "x".repeat(80_000));
        const starts = rpc.transcript.filter(e => e.type === "compaction_start");
        const ends = rpc.transcript.filter(e => e.type === "compaction_end");
        assert(starts.length === 1 && starts[0].reason === "threshold" && ends.length === 1 &&
          ends[0].reason === "threshold" && ends[0].willRetry === false, JSON.stringify({ starts, ends }));
      });
      const { entries } = readSession(path);
      assert(mock.requests.length === 2 && compactions(entries).length === 1 && compactions(entries)[0].summary === "Compacted after error",
        "the prior usage did not produce a persisted summary");
      return "the preceding successful token count drove a threshold summary without retrying the error";
    });

    await runScenario("[#21390] A provider-generated manual compaction persists its reported usage", async env => {
      const path = restoredTranscript(env, [
        user("Earlier question"), restoredAssistant("Earlier answer"),
        user("Recent question"), restoredAssistant("Recent answer"),
      ]);
      mock.setTurns([{ text: "Manual usage summary", usage: { input: 10, output: 3, cacheRead: 2, total: 15 } }]);
      await withSessionRpc(env, path, async rpc => {
        const response = await sessionCommand(rpc, "compact", { keepTail: 2 });
        assert(response.summary === "Manual usage summary", JSON.stringify(response));
        const event = await rpc.waitFor(e => e.type === "compaction_end", "manual summary usage");
        const summaries = compactions(readSession(path).entries);
        const usage = summaries[0]?.usage as RpcRow;
        assert(summaries.length === 1 && usage?.input === 10 && usage.output === 3 && usage.cacheRead === 2 &&
          usage.cacheWrite === 0 && usage.totalTokens === 15 && Bun.deepEquals((event.result as RpcRow)?.usage, usage),
          JSON.stringify({ event, summaries }));
      });
      assert(mock.requests.length === 1, "manual compaction made extra provider calls");
      return "the result event and persisted compaction both reported the summarizer's token usage";
    });

    await runScenario("[#21811] Reopening a length stop compacts before requesting a new prompt", async env => {
      const old = restoredAssistant("Length-stopped response", 128_000, 1);
      const path = restoredTranscript(env, [user("Previous prompt"), { ...old, message: { ...old.message, stopReason: "length" } }]);
      mock.setTurns([{ text: "Pre-prompt summary" }, { text: "Answered next prompt" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Next prompt");
        const ends = rpc.transcript.filter(e => e.type === "compaction_end");
        assert(ends.length === 1 && ends[0].reason === "overflow" && ends[0].aborted === false &&
          ends[0].willRetry === true, JSON.stringify(ends));
      });
      assert(mock.requests.length === 2 && requestUserTexts(mock.requests[1]).at(-1) === "Next prompt" &&
        !requestMessagesJson(mock.requests[0]).includes("Next prompt"), JSON.stringify(mock.requests));
      return "summarization preceded the request ending in the new user prompt";
    }, { settingsObj: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } } });

    await runScenario("[#21582] Recovering a saved length stop omits its tool call and matching result", async env => {
      const partial = restoredAssistant("Partial", 100, 16);
      const path = restoredTranscript(env, [
        user("Check status"),
        { ...partial, message: { ...partial.message, stopReason: "length", content: [
          { type: "toolCall", id: "call_truncated", name: "bash", arguments: { command: "echo" } },
        ] } },
        { type: "message", message: { role: "toolResult", toolCallId: "call_truncated", toolName: "bash",
          isError: true, content: [{ type: "text", text: "Not executed: output token limit reached." }], timestamp: 3 } },
      ]);
      mock.setTurns([{ text: "Recovery summary" }, { text: "Done" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Continue");
        const request = mock.requests.at(-1)!;
        assert(requestUserTexts(request).at(-1) === "Continue", requestMessagesJson(request));
        assert((request.body.messages as RpcRow[]).every(row => row.role !== "tool" && !row.tool_calls),
          requestMessagesJson(request));
        assert(!requestMessagesJson(request).includes("Not executed: output token limit reached."), requestMessagesJson(request));
      });
      return "the resumed provider context excluded the truncated call and its orphaned result";
    });

    await runScenario("[#20985] Continuing selects the newest conversation by file modification time", async env => {
      const older = fixture(env.sessionsDir, "older.jsonl", "");
      const newer = fixture(env.sessionsDir, "newer.jsonl", "");
      for (const [path, id, day, mtime] of [
        [newer, "older-message", 1, new Date("2030-01-01")],
        [older, "newer-message", 2, new Date("2000-01-01")],
      ] as const) {
        const timestamp = new Date(Date.UTC(2025, 0, day)).toISOString();
        const header = { type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00.000Z", cwd: env.cwd };
        const reply = restoredAssistant(id);
        writeFileSync(path, [header, {
          ...reply, id: "reply", parentId: null, timestamp, message: { ...reply.message, timestamp: Date.parse(timestamp) },
        }].map(row => JSON.stringify(row)).join("\n") + "\n");
        utimesSync(path, mtime, mtime);
      }
      await withRpcArgs(env, ["--session-dir", env.sessionsDir, "--continue"], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionFile === newer && state.sessionId === "older-message", JSON.stringify(state));
      });
      return "the most recently modified file was resumed even though its last message was older";
    });

    for (const [title, raw] of [
      ["[#21017] Continuing skips an empty transcript", ""],
      ["[#21018] Continuing skips a transcript without a session header", '{"type":"message","id":"orphan"}\n'],
      ["[#21019] Continuing skips a transcript containing only malformed JSON", "not json\n"],
    ] as const) {
      await runScenario(title, async env => {
        const invalid = fixture(env.sessionsDir, "invalid.jsonl", raw);
        const args = ["--session-dir", env.sessionsDir, "--continue"];
        await withRpcArgs(env, args, async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          assert(state.sessionFile !== invalid && (await conversation(rpc)).length === 0, JSON.stringify(state));
          assert(jsonlFiles(env).length === 1, "continuing an empty listing wrote a session");
        });
        assert(readFileSync(invalid, "utf8") === raw && mock.requests.length === 0,
          "session discovery modified the invalid transcript or called the provider");
        return "discovery ignored the invalid file and opened an empty deferred session";
      });
    }

    await runScenario("[#21843] A restored transcript gains its system declaration on the first new request", async env => {
      const path = restoredTranscript(env, [user("existing")]);
      const { raw } = readSession(path);
      mock.setTurns([{ text: "New answer" }]);
      await withSessionRpc(env, path, async rpc => {
        const before = await sessionCommand(rpc, "get_messages");
        assert(Bun.deepEquals((before.messages as RpcRow[]).map(message => message.role), ["user"]) &&
          readFileSync(path, "utf8") === raw, JSON.stringify(before));
        await settledPrompt(rpc, "New prompt");
        const wire = mock.requests[0].body.messages as RpcRow[];
        assert(wire[0].role === "system" && typeof wire[0].content === "string" && wire[0].content.length > 0, JSON.stringify(wire));
      });
      return "opening left the original messages alone and the first request declared the system prompt";
    });

    await runScenario("[#19000] An asynchronous message_end handler preserves the persisted tool-turn order", async env => {
      const path = join(env.sessionsDir, "delayed-message-end.jsonl");
      const entered = join(env.root, "entered");
      const release = join(env.root, "release");
      const source = `
        import { existsSync, writeFileSync } from "node:fs";
        export default pi => {
          ${echoTool}
          pi.on("message_end", async ({ message }) => {
            if (message.role !== "assistant" || message.stopReason !== "toolUse") return;
            writeFileSync(${JSON.stringify(entered)}, "");
            while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(25);
          });
        };
      `;
      mock.setTurns([{ toolCalls: [{ id: "ordered-call", name: "echo", arguments: { text: "x" } }] }, { text: "Done" }]);
      await withTestExtension(env, path, source, async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "Call the tool" });
          await waitUntil(() => existsSync(entered), 15_000, "assistant message_end handler");
          assert(mock.requests.length === 1 && !entriesOfRole(readSession(path).entries, "toolResult").length,
            "the tool turn overtook the pending assistant handler");
        } finally {
          writeFileSync(release, "");
        }
        await rpc.waitFor(e => e.type === "agent_settled", "tool turn settled");
        const messages = readSession(path).entries.filter(row => row.type === "message");
        assert(Bun.deepEquals(messages.map(entryRole), ["system", "user", "assistant", "toolResult", "assistant"]), JSON.stringify(messages));
        assert((messages[3].message as RpcRow).toolCallId === "ordered-call" &&
          messages[3].parentId === messages[2].id && entryMessageText(messages[4]) === "Done", JSON.stringify(messages));
      }, ["--tools", "echo"]);
      return "the assistant's async hook finished before its persisted tool result and final reply";
    });

    await runScenario("[#18999] Both tool calls see the assistant already persisted before their results", async env => {
      const path = join(env.sessionsDir, "tool-call-snapshots.jsonl");
      const log = join(env.root, "snapshots.jsonl");
      const source = `
        import { appendFileSync, readFileSync } from "node:fs";
        export default pi => {
          ${echoTool}
          pi.on("tool_call", event => {
            const rows = readFileSync(${JSON.stringify(path)}, "utf8").trim().split("\\n").map(row => JSON.parse(row));
            const roles = rows.filter(row => row.type === "message").map(row => row.message.role);
            appendFileSync(${JSON.stringify(log)}, JSON.stringify([event.toolCallId, roles]) + "\\n");
          });
        };
      `;
      const calls = ["first", "second"].map(id => ({ id, name: "echo", arguments: { text: id } }));
      mock.setTurns([{ toolCalls: calls }, { text: "Done" }]);
      await withTestExtension(env, path, source, rpc => settledPrompt(rpc, "Call both tools"), ["--tools", "echo"]);
      const snapshots = readFileSync(log, "utf8").trim().split("\n").map(row => JSON.parse(row));
      assert(Bun.deepEquals(snapshots, calls.map(call => [call.id, ["system", "user", "assistant"]])), JSON.stringify(snapshots));
      return "both preflight callbacks saw the complete assistant entry before any tool result";
    });

    await runScenario("[#21384] A new prompt can start as soon as manual compaction ends", async env => {
      const path = restoredTranscript(env, [
        user("Old question"), restoredAssistant("Old answer"),
        user("Last question"), restoredAssistant("Last answer"),
      ]);
      mock.setTurns([{ text: "Manual summary" }, { text: "Queued response" }]);
      await withSessionRpc(env, path, async rpc => {
        rpc.send({ id: "manual-compaction", type: "compact", keepTail: 2 });
        const end = await rpc.waitFor(e => e.type === "compaction_end", "manual compaction completion");
        assert(end.reason === "manual" && (end.result as RpcRow)?.summary === "Manual summary", JSON.stringify(end));
        await settledPrompt(rpc, "Queued after compaction");
        assert((await rpc.waitForResponse("manual-compaction")).success === true, "manual compaction failed");
      });
      const rows = readSession(path).entries;
      assert(compactions(rows).length === 1 && mock.requests.length === 2 &&
        requestUserTexts(mock.requests[1]).at(-1) === "Queued after compaction" && entryMessageText(rows.at(-1)!) === "Queued response",
        "the queued prompt did not run when manual compaction ended");
      return "the completion event let the waiting prompt start and reach the provider";
    });

    await runScenario("[#21494] An image attached to an RPC prompt reaches the provider context", async env => {
      const config = defaultModelsConfig(mock.origin);
      config.providers["s9-oai"].models[0].input.push("image");
      writeFileSync(env.modelsJsonPath, JSON.stringify(config));
      const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=";
      mock.setTurns([{ text: "Image received" }]);
      await withSessionRpc(env, undefined, async rpc => {
        await sessionCommand(rpc, "prompt", { message: "Describe", images: [{ type: "image", mimeType: "image/png", data }] });
        await rpc.waitFor(e => e.type === "agent_settled", "image prompt settlement");
        const request = mock.requests[0]?.body.messages as RpcRow[];
        const message = request?.find(row => row.role === "user");
        assert(Array.isArray(message?.content) && (message.content as RpcRow[]).some(part =>
          part.type === "image_url" && (part.image_url as RpcRow).url === `data:image/png;base64,${data}`), JSON.stringify(message));
      });
      return "the user message sent the complete image attachment on the provider request";
    });

    await runScenario("[#21796] Aborting an over-threshold response suppresses post-run compaction", async env => {
      const gate = makeGate();
      const path = restoredTranscript(env, [
        user("Earlier prompt"), restoredAssistant("Earlier answer", 112_000, 1),
        user("Recent prompt"), restoredAssistant("Recent answer", 112_000, 1),
      ]);
      mock.setTurns([{ text: "Partial answer", hold: gate.hold }]);
      await withSessionRpc(env, path, async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "x".repeat(80_000) });
          await rpc.waitFor(e => e.type === "message_update", "active assistant response");
          await sessionCommand(rpc, "abort");
          await rpc.waitFor(e => e.type === "agent_settled", "aborted response settled");
        } finally {
          gate.release();
        }
        assert(!rpc.transcript.some(event => event.type === "compaction_start"), "the aborted turn triggered compaction");
      });
      const { entries } = readSession(path);
      assert(mock.requests.length === 1 && compactions(entries).length === 0 &&
        (entriesOfRole(entries, "assistant").at(-1)?.message as RpcRow)?.stopReason === "aborted", "the aborted turn did not settle cleanly");
      return "the prior successful usage stayed above threshold without starting a summary after the abort";
    });

    function providerSystemMessages(request: CapturedRequest) {
      return (request.body.messages as RpcRow[]).filter(message => message.role === "system");
    }

    function providerToolNames(request: CapturedRequest) {
      const tools = request.body.tools as { function: { name: string } }[] | undefined;
      return (tools ?? []).map(tool => tool.function.name).sort();
    }

    function compactableHistory(env: IsolatedEnv) {
      return restoredTranscript(env, [
        user("Earlier question"), restoredAssistant("Earlier answer"),
        user("Recent question"), restoredAssistant("Recent answer"),
      ]);
    }

    await runScenario("[#20941] The explicit in-memory session keeps its identity and its conversation off disk", async env => {
      mock.setTurns([{ text: "First reply" }, { text: "Second reply" }]);
      await withRpcArgs(env, ["--no-session", "--session-id", "in-memory-override"], async rpc => {
        const first = await sessionCommand(rpc, "get_state");
        assert(first.sessionId === "in-memory-override" && first.sessionFile === null, JSON.stringify(first));
        await settledPrompt(rpc, "First prompt");
        await settledPrompt(rpc, "Second prompt");
        const second = await sessionCommand(rpc, "get_state");
        assert(second.sessionId === first.sessionId && second.sessionFile === null, JSON.stringify(second));
      });
      assert(walkFiles(env.root, ".jsonl").length === 0 &&
        Bun.deepEquals(requestUserTexts(mock.requests[1]), ["First prompt", "Second prompt"]),
        "the explicit in-memory session lost history or wrote to disk");
      return "both turns used the explicit in-memory identity and no transcript was created";
    });

    for (const [title, skillSource, tool, advertised] of [
      ["[#20944] Default resource loading advertises a discovered skill", "discovery", "read", true],
      ["[#20945] Disabling skill loading suppresses discovered skills", "disabled", "read", false],
      ["[#20946] An explicitly supplied skill is available when discovery is disabled", "explicit", "read", true],
      ["[#21862] Skills are omitted from the provider prompt without read or bash", "discovery", "write", false],
    ] as const) {
      await runScenario(title, async env => {
        const path = fixture(env.agentDir, "skills/session-review/SKILL.md",
          "---\nname: session-review\ndescription: Review a stored conversation.\n---\n\nReview instructions.");
        const flags = [...resourceArgs, "--tools", tool];
        if (skillSource !== "discovery") flags.push("--no-skills");
        if (skillSource === "explicit") flags.push("--skill", path);
        const request = await printOnce(env, "Review this conversation", flags);
        const head = providerSystemMessages(request)[0];
        assert(typeof head?.content === "string" && head.content.includes("<available_skills>") === advertised &&
          head.content.includes("<name>session-review</name>") === advertised &&
          head.content.includes("Review a stored conversation.") === advertised, JSON.stringify(head));
        return advertised ? "the skill name and description reached the provider" : "the provider received no skill catalog";
      });
    }

    await runScenario("[#21855] Appended instructions and project context occupy their own prompt sections", async env => {
      const path = fixture(env.cwd, "AGENTS.md", "Project instructions.");
      const request = await printOnce(env, "Check the instructions", [
        ...resourceArgs, "--approve", "--system-prompt", "You are Exact.",
        "--append-system-prompt", "Additional instructions.", "--no-tools",
      ]);
      const { content } = providerSystemMessages(request)[0];
      assert(typeof content === "string" && content.includes("<addendum>\nAdditional instructions.\n</addendum>") &&
        content.includes('<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="' +
          path + '">\nProject instructions.\n</project_instructions>') &&
        content.includes("<cwd>\n" + env.cwd + "\n</cwd>"), String(content));
      return "the provider received separate addendum, project instructions and working directory sections";
    });

    await runScenario("[#21856] The system prompt names all four default tools", async env => {
      const request = await printOnce(env, "Check your tools");
      const { content } = providerSystemMessages(request)[0];
      assert(typeof content === "string" && ["read", "bash", "edit", "write"].every(name => content.includes("- " + name + ":")),
        String(content));
      assert(["bash", "edit", "read", "write"].every(name => providerToolNames(request).includes(name)), JSON.stringify(request.body.tools));
      return "read, bash, edit and write were declared in the prompt and on the provider request";
    });

    await runScenario("[#21846] A forced extension prompt is used for its turn and is never recorded", async env => {
      const path = join(env.sessionsDir, "forced-system-prompt.jsonl");
      const source = `export default pi => pi.on("before_agent_start", event =>
        event.prompt === "Force this turn" ? { systemPrompt: "Exact prompt." } : undefined);`;
      mock.setTurns([{ text: "First" }, { text: "Forced" }, { text: "Last" }]);
      await withTestExtension(env, path, source, async rpc => {
        for (const prompt of ["Normal turn", "Force this turn", "Normal again"]) await settledPrompt(rpc, prompt);
      });
      assert(mock.requests.length === 3, "expected three requests");
      const [initial, forced, next] = mock.requests.map(providerSystemMessages);
      assert(initial.length === 1 && forced.length === 1 && forced[0].content === "Exact prompt." &&
        Bun.deepEquals(initial, next), JSON.stringify({ initial, forced, next }));
      assert(!readSession(path).raw.includes("Exact prompt."), "the temporary prompt entered the stored transcript");
      return "only the designated turn used the exact temporary prompt and the default returned on the next turn";
    });

    for (const [title, withAgentSkill, project] of [
      ["[#21621] An agent skill takes precedence over a package skill", true, false],
      ["[#21622] A project skill takes precedence over a package skill", false, true],
      ["[#21623] A project skill takes precedence over both agent and package skills", true, true],
    ] as const) {
      await runScenario(title, async env => {
        const pkg = join(env.root, "fake-package");
        fixture(pkg, "package.json", JSON.stringify({ name: "fake-package", version: "1.0.0", pi: { skills: ["skills/same-name"] } }));
        const skill = (source: string) => "---\nname: same-name\ndescription: " + source + " instructions.\n---\n" + source + " body";
        const packaged = fixture(pkg, "skills/same-name/SKILL.md", skill("Package"));
        writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ packages: [pkg] })));
        const flags = [...resourceArgs, "--approve", "--tools", "read"];
        const packageOnly = await printOnce(env, "/skill:same-name", flags);
        assert(String(providerSystemMessages(packageOnly)[0].content).includes(packaged) &&
          requestUserTexts(packageOnly).at(-1)?.includes("Package body"), "the package skill was never loaded");
        mock.reset();
        const userPath = withAgentSkill ? fixture(env.agentDir, "skills/same-name/SKILL.md", skill("Agent")) : undefined;
        const projectPath = project ? fixture(env.cwd, ".pi/skills/same-name/SKILL.md", skill("Project")) : undefined;
        const request = await printOnce(env, "/skill:same-name", flags);
        const { content } = providerSystemMessages(request)[0];
        const expected = project ? "Project" : "Agent";
        const prompt = requestUserTexts(request).at(-1);
        assert(typeof content === "string" && content.includes(projectPath ?? userPath!) &&
          content.includes(expected + " instructions.") && !content.includes(packaged) &&
          (!project || !userPath || !content.includes(userPath)), String(content));
        assert(prompt?.includes(expected + " body") && !prompt.includes("Package body"), String(prompt));
        return "the winning skill supplied both the catalog description and the expanded slash command";
      });
    }

    await runScenario("[#22135] Saved ancestor trust applies until a child directory overrides it", async env => {
      fixture(env.cwd, ".pi/prompts/trust-probe.md", "---\ndescription: Project trust probe.\n---\nProject probe.");
      const hasProjectPrompt = async () => (await commands(env)).some(command => command.name === "trust-probe");
      assert(!await hasProjectPrompt(), "project resources were loaded before trust was granted");
      const trust = fixture(env.agentDir, "trust.json", JSON.stringify({ [env.root]: true }));
      assert(await hasProjectPrompt(), "the project did not inherit the ancestor grant");
      writeFileSync(trust, JSON.stringify({ [env.root]: true, [env.cwd]: false }));
      assert(!await hasProjectPrompt(), "the explicit project denial did not override the ancestor");
      writeFileSync(trust, JSON.stringify({ [env.root]: true }));
      assert(await hasProjectPrompt(), "removing the child decision did not restore inheritance");
      return "the project prompt followed the nearest persisted trust decision across four launches";
    });

    await runScenario("[#22136] A project settings file triggers trust gating", async env => {
      const flags = [...resourceArgs, "--exclude-tools", "t3_*,delegate_task,task_status,task_cancel"];
      writeProjectSettings(env, { defaultTools: ["grep"] });
      const untrusted = await printOnce(env, "Untrusted tools", flags);
      mock.reset();
      const trusted = await printOnce(env, "Trusted tools", [...flags, "--approve"]);
      assert(providerToolNames(untrusted).includes("read") && !providerToolNames(untrusted).includes("grep") &&
        Bun.deepEquals(providerToolNames(trusted), ["grep"]), JSON.stringify([providerToolNames(untrusted), providerToolNames(trusted)]));
      return "the project tool settings became active only after a trust grant";
    });

    for (const [title, suffix] of [
      ["[#20185] A thinking suffix on a slash-containing custom model ID stays off the provider wire", ":high"],
      ["[#20186] A slash-containing custom model ID works without a thinking suffix", ""],
    ] as const) {
      await runScenario(title, async env => {
        const config = defaultModelsConfig(mock.origin);
        const model = config.providers["s9-oai"].models[1];
        model.id = "fixture-org/reasoning-model";
        writeFileSync(env.modelsJsonPath, JSON.stringify(config));
        mock.setTurns([{ text: "Model selected" }]);
        const args = [...COMMON_FLAGS, "--model", "s9-oai/" + model.id + suffix, "--no-session", "--mode", "rpc"];
        const rpc = new RpcClient(bin, args, env);
        try {
          const state = await sessionCommand(rpc, "get_state");
          assert((state.model as RpcRow)?.id === model.id && (state.model as RpcRow)?.provider === "s9-oai", JSON.stringify(state));
          if (suffix) assert(state.thinkingLevel === "high", JSON.stringify(state));
          await settledPrompt(rpc, "Select the custom model");
        } finally {
          assert((await rpc.close()) === 0, rpc.stderr);
        }
        assert(mock.requests.length === 1 && mock.requests[0].body.model === model.id, JSON.stringify(mock.requests));
        return "the configured provider received the exact custom model ID";
      });
    }

    await runScenario("[#21475] Cycling models and thinking levels leaves configured defaults intact", async env => {
      const path = join(env.sessionsDir, "cycling.jsonl");
      const flags = [...COMMON_FLAGS, "--session", path, "--mode", "rpc"];
      const rpc = new RpcClient(bin, flags, env);
      try {
        await sessionCommand(rpc, "cycle_model");
        await sessionCommand(rpc, "set_thinking_level", { level: "off" });
        await sessionCommand(rpc, "cycle_thinking_level");
        const state = await sessionCommand(rpc, "get_state");
        assert((state.model as RpcRow).id === "alt-model" && state.thinkingLevel === "minimal", JSON.stringify(state));
      } finally {
        assert((await rpc.close()) === 0, rpc.stderr);
      }
      const settings = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
      assert(settings.defaultModel === "reasoning-model" && settings.defaultThinkingLevel === "low", JSON.stringify(settings));
      return "the new selection and thinking level applied only to the current session";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "reasoning-model", defaultThinkingLevel: "low",
      enabledModels: ["s9-oai/reasoning-model", "s9-oai/alt-model"] } });

    await runScenario("[#21543] Streaming emits thinking, text and tool-call deltas", async env => {
      const path = join(env.sessionsDir, "stream-deltas.jsonl");
      mock.setTurns([{ reasoning: "Plan first", text: "Answer", toolCalls: [
        { id: "echo-call", name: "echo", arguments: { text: "hello" } },
      ] }, { text: "Done" }]);
      await withTestExtension(env, path, `export default pi => { ${echoTool} };`, async rpc => {
        await settledPrompt(rpc, "Check the stream");
        const deltas = rpc.transcript.filter(event => event.type === "message_update")
          .map(event => event.assistantMessageEvent as RpcRow);
        for (const type of ["thinking_delta", "text_delta", "toolcall_delta"]) {
          assert(deltas.some(delta => delta?.type === type), JSON.stringify(deltas));
        }
      }, ["--model", "reasoning-model", "--tools", "echo"]);
      return "real provider frames produced all three upstream public delta types";
    });

    await runScenario("[#21644] The session retries a provider error identifying a lost connection", async env => {
      const path = join(env.sessionsDir, "lost-connection.jsonl");
      mock.setTurns([{ httpStatus: 400, httpBody: '{"error":{"message":"Network connection lost."}}' }, { text: "Reconnected" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Recover the connection");
        const start = rpc.transcript.filter(event => event.type === "auto_retry_start");
        const end = rpc.transcript.filter(event => event.type === "auto_retry_end");
        assert(start.length === 1 && String(start[0].errorMessage).includes("Network connection lost.") &&
          end.length === 1 && end[0].success === true, JSON.stringify({ start, end }));
      });
      assert(mock.requests.length === 2 && entryMessageText(readSession(path).entries.at(-1)!) === "Reconnected",
        "the lost connection was not retried once");
      return "a provider error carrying the connection-lost reason was followed by one successful retry";
    }, { settingsObj: liveRetries });

    await runScenario("[#21697] Explicit provider retry guidance is sufficient to retry the turn", async env => {
      const cases = [
        "An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID req_******** in your message.",
        '{"message":"The system encountered an unexpected error during processing. Try your request again."}',
      ];
      for (const guidance of cases) {
        mock.reset();
        mock.setTurns([{ httpStatus: 400, httpBody: guidance.startsWith("{") ? guidance : JSON.stringify({ error: { message: guidance } }) }, { text: "Recovered" }]);
        await withSessionRpc(env, undefined, async rpc => {
          await settledPrompt(rpc, "Follow the retry guidance");
          const starts = rpc.transcript.filter(event => event.type === "auto_retry_start");
          const ends = rpc.transcript.filter(event => event.type === "auto_retry_end");
          assert(starts.length === 1 && String(starts[0].errorMessage).includes(guidance) &&
            ends.length === 1 && ends[0].success === true && mock.requests.length === 2, JSON.stringify({ starts, ends }));
          assert(contentText((await conversation(rpc)).at(-1)?.content) === "Recovered", "the retry did not produce an answer");
        });
      }
      return "both provider-specific messages triggered a retry despite the HTTP 400 status";
    }, { settingsObj: liveRetries });

    await runScenario("[#21389] A standalone compaction request bypasses the conversation context hook", async env => {
      const path = compactableHistory(env);
      const source = `export default pi => pi.on("context", event => ({
        messages: [...event.messages, { role: "user", content: "Conversation hook marker", timestamp: 1 }],
      }));`;
      mock.setTurns([{ text: "Conversational answer" }, { text: "Standalone summary" }]);
      await withTestExtension(env, path, source, async rpc => {
        await settledPrompt(rpc, "Check the context hook");
        const result = await sessionCommand(rpc, "compact", { keepTail: 2 });
        assert(result.summary === "Standalone summary", JSON.stringify(result));
      });
      assert(mock.requests.length === 2 && requestMessagesJson(mock.requests[0]).includes("Conversation hook marker") &&
        !requestMessagesJson(mock.requests[1]).includes("Conversation hook marker") &&
        requestMessagesJson(mock.requests[1]).includes("Earlier question"), JSON.stringify(mock.requests.map(requestUserTexts)));
      assert(!Bun.deepEquals(providerSystemMessages(mock.requests[0]), providerSystemMessages(mock.requests[1])),
        "the summary request used the ordinary conversation prompt");
      return "the chat hook changed the chat request and the separate summary used its own prompt and history";
    });

    await runScenario("[#21388] Manual compaction authenticates with the provider's bearer header", async env => {
      const config = defaultModelsConfig(mock.origin);
      const { apiKey, ...provider } = config.providers["s9-oai"];
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        "s9-oai": { ...provider, headers: { Authorization: "Bearer ambient-token" } },
      } }));
      const path = compactableHistory(env);
      mock.setTurns([{ text: "Bearer-authenticated summary" }]);
      const result = await withSessionRpc(env, path, rpc => sessionCommand(rpc, "compact", { keepTail: 2 }));
      assert(result.summary === "Bearer-authenticated summary" && mock.requests.length === 1 &&
        mock.requests[0].headers.authorization === "Bearer ambient-token", JSON.stringify(result));
      return "the summarizer sent the provider's bearer credential without an API-key field";
    });

    await runScenario("[#21403] A successful response over context capacity compacts without retrying", async env => {
      const path = compactableHistory(env);
      mock.setTurns([{ text: "Completed answer", usage: { input: 128_100, output: 5 } }, { text: "Overflow summary" }]);
      await withSessionRpc(env, path, async rpc => {
        await settledPrompt(rpc, "Send a completed response " + "x".repeat(80_000));
        const events = rpc.transcript.filter(event => event.type === "compaction_end");
        assert(events.length === 1 && events[0].reason === "overflow" && events[0].willRetry === false &&
          events[0].aborted === false, JSON.stringify(events));
      });
      const { entries } = readSession(path);
      assert(mock.requests.length === 2 && compactions(entries).length === 1 && compactions(entries)[0].summary === "Overflow summary" &&
        entriesOfRole(entries, "assistant").filter(entry => entryMessageText(entry) === "Completed answer").length === 1,
        "the completed response or its summary was lost");
      return "the completed answer was saved once and the only additional provider call summarized its history";
    }, { settingsObj: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } } });

    await runScenario("[#21321] Bash emits a replacement character for incomplete UTF-8 at EOF", async env => {
      await withSessionRpc(env, undefined, async rpc => {
        rpc.send({ id: "partial-utf8", type: "bash", command: "printf 'ok\\303'" });
        const response = await rpc.waitForResponse("partial-utf8");
        const text = rpc.transcript.filter(event => event.type === "bash_execution_update" && event.id === "partial-utf8")
          .map(event => event.delta).join("");
        assert(response.success === true && (response.data as RpcRow).output === "ok\uFFFD" && text === "ok\uFFFD",
          JSON.stringify({ response, text }));
      });
      return "the incomplete byte was replaced consistently in the update and final output";
    });

    async function withParityTui<T>(env: IsolatedEnv, flags: string[], fn: (
      write: (input: string) => void, see: (text: string) => Promise<void>, output: () => string,
    ) => Promise<T>) {
      const decoder = new TextDecoder();
      let output = "";
      const child = Bun.spawn([bin, ...flags, "--mode", "tui", "--offline"], {
        cwd: env.cwd, env: env.env,
        terminal: { cols: 110, rows: 32, data(_, bytes) { output += decoder.decode(bytes, { stream: true }); } },
      });
      const write = (input: string) => child.terminal.write(input);
      const see = async (text: string) => {
        try {
          await waitUntil(() => output.includes(text) || child.exitCode !== null, 10_000, text);
        } catch (error) {
          throw new Error(`${error}: ${JSON.stringify(output.slice(-2200))}`);
        }
        assert(output.includes(text), output.slice(-1500));
      };
      try {
        const result = await fn(write, see, () => output);
        write("\x04");
        await waitUntil(() => child.exitCode !== null, 10_000, "TUI exit");
        assert(child.exitCode === 0, output.slice(-1500));
        return result;
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await Promise.race([child.exited, Bun.sleep(500)]);
        }
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
        child.terminal.close();
      }
    }

    await runScenario("[#21168] Local extension paths load without becoming packages", async env => {
      const command = (name: string) => `export default pi => pi.registerCommand("${name}", {
        description: "Local extension", handler: async () => {},
      });`;
      const absolute = fixture(env.root, "absolute.mjs", command("absolute-extension"));
      fixture(env.agentDir, "relative.mjs", command("relative-extension"));
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ extensions: [absolute, "./relative.mjs"] })));
      const listed = await commands(env, resourceArgs.filter(flag => flag !== "--no-extensions"));
      assert(listed.some(command => command.name === "absolute-extension") &&
        listed.some(command => command.name === "relative-extension"), JSON.stringify(listed));
      const packages = await runMito(bin, ["list"], env);
      assert(packages.code === 0 && packages.stdout.trim() === "No packages installed.", packages.stderr || packages.stdout);
      return "both configured extensions were available and the package list was empty";
    });

    await runScenario("[#21169] A package object filters its extensions and can disable all its skills", async env => {
      const simple = join(env.root, "simple-package");
      const filtered = join(env.root, "filtered-package");
      for (const [dir, names] of [[simple, ["ordinary"]], [filtered, ["oracle", "hidden"]]] as const) {
        fixture(dir, "package.json", JSON.stringify({ name: dir.split("/").at(-1), version: "1.0.0",
          pi: { extensions: names.map(name => `extensions/${name}.mjs`), skills: ["skills"] } }));
        for (const name of names) {
          fixture(dir, `extensions/${name}.mjs`, `export default pi => pi.registerCommand("${name}", {
            description: "Package command", handler: async () => {},
          });`);
        }
      }
      const hiddenSkill = fixture(filtered, "skills/package-review/SKILL.md",
        "---\nname: package-review\ndescription: Review marker.\n---\nPackage review instructions.");
      const flags = resourceArgs.filter(flag => flag !== "--no-extensions");
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ packages: [simple, filtered] })));
      const unfiltered = await printOnce(env, "Check ordinary resources", flags);
      assert(providerSystemMessages(unfiltered).some(row => String(row.content).includes(hiddenSkill)), "skill fixture was not discovered");
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ packages: [simple, {
        source: filtered, extensions: ["extensions/oracle.mjs"], skills: [],
      }] })));
      const listed = (await commands(env, flags)).map(command => command.name);
      assert(listed.includes("ordinary") && listed.includes("oracle") && !listed.includes("hidden"), JSON.stringify(listed));
      mock.reset();
      const request = await printOnce(env, "Check filtered resources", flags);
      assert(!providerSystemMessages(request).some(row => String(row.content).includes(hiddenSkill)), "empty skills filter allowed the skill");
      return "the string package stayed active and the package object applied both resource filters";
    });

    await runScenario("[#21182] An invalid default trust policy opens the ordinary trust prompt", async env => {
      writeProjectSettings(env, { defaultTools: ["grep"] });
      await withParityTui(env, [...resourceArgs, "--no-session"], async (write, see) => {
        await see("Trust");
        await see("Do not trust");
        write("\x1b[B\x1b[B\x1b[B\r");
        await see("Project marked as untrusted");
      });
      return "a project with settings required a trust decision when the global policy was invalid";
    }, { settingsObj: { defaultProjectTrust: "sometimes" } });

    await runScenario("[#21205] Saving a theme preserves shellCommandPrefix", async env => {
      await withParityTui(env, [...resourceArgs, "--no-session"], async (write, see) => {
        await see("s9-oai/mock-model");
        write("/theme light\r");
        await waitUntil(() => {
          try {
            return JSON.parse(readFileSync(env.settingsJsonPath, "utf8")).theme === "light";
          } catch {
            return false;
          }
        }, 10_000, "theme saved");
        const settings = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
        assert(settings.shellCommandPrefix === "shopt -s expand_aliases", JSON.stringify(settings));
      });
      return "the theme changed on disk while the configured shell prefix survived the settings write";
    }, { settingsObj: { theme: "dark", shellCommandPrefix: "shopt -s expand_aliases" } });

    for (const [title, legacy, notices] of [
      ["[#21171] A settings save rewrites the legacy notice flag as per-notice values", false,
        { cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: false }],
      ["[#21173] An explicit notice value wins over the legacy all-notices flag", true,
        { cacheMisses: true, cacheWarming: false, compactionCosts: true, reasoningDrops: true }],
    ] as const) {
      await runScenario(title, async env => {
        await withParityTui(env, [...resourceArgs, "--no-session"], async (write, see) => {
          await see("s9-oai/mock-model");
          write("/theme light\r");
          await waitUntil(() => {
            try {
              return JSON.parse(readFileSync(env.settingsJsonPath, "utf8")).theme === "light";
            } catch {
              return false;
            }
          }, 10_000, "theme saved");
          const stored = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
          assert(stored.theme === "light" && !Object.hasOwn(stored, "showCacheMissNotices") && Bun.deepEquals(stored.notices, notices), JSON.stringify(stored));
        });
        return "a live settings write persisted the migrated notice options and dropped the legacy key";
      }, { settingsObj: { theme: "dark", showCacheMissNotices: legacy, ...(legacy ? { notices: { cacheWarming: false } } : {}) } });
    }

    await runScenario("[#21513] A non-triggering custom message added during before_agent_start reaches the first request", async env => {
      const source = `export default pi => pi.on("before_agent_start", () => {
        pi.sendMessage({ customType: "note", content: "context from handler", display: true }, { triggerTurn: false });
      });`;
      mock.setTurns([{ text: "done" }]);
      await withTestExtension(env, join(env.sessionsDir, "first-request.jsonl"), source, rpc => settledPrompt(rpc, "hello"));
      assert(mock.requests.length === 1 && requestMessagesJson(mock.requests[0]).includes("context from handler"), JSON.stringify(mock.requests.map(requestUserTexts)));
      return "the initial request included the hook's custom message and no second turn started";
    });

    await runScenario("[#19009] A custom tool without a snippet stays callable and out of the tool prompt", async env => {
      const source = `export default pi => pi.registerTool({
        name: "dynamic_tool", label: "Dynamic Tool", description: "Dynamic test tool",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "Dynamic result" }], details: {} }),
      });`;
      mock.setTurns([{ toolCalls: [{ id: "dynamic", name: "dynamic_tool" }] }, { text: "done" }]);
      await withTestExtension(env, join(env.sessionsDir, "hidden-tool.jsonl"), source,
        rpc => settledPrompt(rpc, "Try the custom tool"), ["--tools", "dynamic_tool"]);
      assert(mock.requests.length === 2 && providerToolNames(mock.requests[0]).includes("dynamic_tool"), "custom tool was not active");
      const system = providerSystemMessages(mock.requests[0]).map(row => row.content).join("\n");
      assert(!system.includes("dynamic_tool") && !system.includes("Dynamic test tool") &&
        requestMessagesJson(mock.requests[1]).includes("Dynamic result"), system.slice(0, 700));
      return "the custom tool ran even though its name and description were absent from the system prompt";
    });

    await runScenario("[#21854] A forced system prompt reaches the provider as exact unsectioned text", async env => {
      const prompt = "Return one exact sentence.";
      const source = `export default pi => pi.on("before_agent_start", () => ({ systemPrompt: ${JSON.stringify(prompt)} }));`;
      const extension = fixture(env.root, "forced-prompt.mjs", source);
      const request = await printOnce(env, "Check the forced instructions", [...resourceArgs.filter(flag => flag !== "--no-extensions"), "-e", extension]);
      assert(Bun.deepEquals(providerSystemMessages(request).map(row => row.content), [prompt]), JSON.stringify(providerSystemMessages(request)));
      return "the provider received the forced prompt verbatim without default sections";
    });

    await runScenario("[#21620] Reload applies changes to top-level prompt settings", async env => {
      fixture(env.agentDir, "prompts/initial.md", "---\ndescription: Initially configured\n---\nInitial body.");
      fixture(env.agentDir, "later.md", "---\ndescription: Reloaded prompt\n---\nReloaded body.");
      const path = join(env.sessionsDir, "prompt-reload.jsonl");
      assert((await commands(env)).some(command => command.name === "initial"), "the original template was not discovered");
      mock.setTurns([{ text: ["ReloadedReply"] }]);
      await withParityTui(env, [...resourceArgs, "--session", path], async (write, see) => {
        await see("s9-oai/mock-model");
        writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ prompts: ["-prompts/initial.md", "./later.md"] })));
        write("/reload\r");
        await see("Reloaded extensions");
        write("/initial\r");
        await see("Unknown command: /initial");
        write("/later\r");
        await waitUntil(() => existsSync(path) && readFileSync(path, "utf8").includes("ReloadedReply"), 10_000, "reloaded reply persisted");
      });
      assert(Bun.deepEquals(mock.requests.map(request => requestUserTexts(request).at(-1)),
        ["Reloaded body."]), JSON.stringify(mock.requests.map(requestUserTexts)));
      return "reload stopped expanding the excluded template and picked up the newly configured template";
    });

    await runScenario("[#22176] An explicit resume model is recorded with the next prompt", async env => {
      const path = restoredTranscript(env, [
        { type: "model_change", provider: "router", modelId: "auto" },
        user("First question"), restoredAssistant("Previous answer"),
      ]);
      const original = readFileSync(path, "utf8");
      mock.setTurns([{ text: "Done" }]);
      await withRpcArgs(env, ["--session", path, "--model", "reasoning-model"], async rpc => {
        await sessionCommand(rpc, "get_state");
        assert(readFileSync(path, "utf8") === original, "opening changed the saved selection");
      });
      const extension = fixture(env.root, "router.mjs", `export default pi => pi.registerVirtualModel({
        provider: "router", id: "auto", name: "Auto",
        route() { throw new Error("unexpected routing after explicit override"); },
      });`);
      const result = await runMito(bin, [...cliArgs("s9-oai", "reasoning-model", ["--session", path, "--print", "Again"])
        .filter(flag => flag !== "--no-extensions"), "-e", extension], env);
      assert(result.code === 0, result.stderr);
      const changes = readSession(path).entries.filter(row => row.type === "model_change");
      assert(Bun.deepEquals(changes.map(row => [row.provider, row.modelId]), [
        ["router", "auto"], ["s9-oai", "reasoning-model"],
      ]) && mock.requests.length === 1 && mock.requests[0].body.model === "reasoning-model", JSON.stringify(changes));
      return "opening left the original virtual selection intact and the next prompt persisted the explicit override";
    });

    await runScenario("[#19205] Saving a credential preserves an external edit made after startup", async env => {
      const auth = fixture(env.agentDir, "auth.json", JSON.stringify({ "s9-alt": { type: "api_key", key: "old-key" } }));
      const externallyAdded = { type: "api_key", key: "external-fixture-key" };
      await withParityTui(env, [...resourceArgs, "--no-session"], async (write, see) => {
        await see("s9-oai/mock-model");
        write("/login\r");
        await see("Provider Login");
        write("s9-alt\r");
        await see("Login: s9-alt");
        writeFileSync(auth, JSON.stringify({ "s9-alt": { type: "api_key", key: "old-key" }, external: externallyAdded }));
        write("new-fixture-key\r");
        await waitUntil(() => {
          try {
            return JSON.parse(readFileSync(auth, "utf8"))["s9-alt"]?.key === "new-fixture-key";
          } catch {
            return false;
          }
        }, 10_000, "credential saved");
      });
      assert(Bun.deepEquals(JSON.parse(readFileSync(auth, "utf8")), {
        "s9-alt": { type: "api_key", key: "new-fixture-key" }, external: externallyAdded,
      }), "the credential save did not preserve the external edit");
      return "the changed credential and the independently written credential were both present on disk";
    });

    await runScenario("[#20284] An invalid model property appears once as a startup warning", async env => {
      const result = await runMito(bin, [...COMMON_FLAGS, "--mode", "rpc", "--no-session"], env, 25_000, "");
      const warnings = result.stderr.split("\n").filter(line => line.startsWith("Warning: models.json error:"));
      assert(result.code === 0 && warnings.length === 1 && warnings[0].includes("providers.local.models.0.contextWindow"), result.stderr);
      return "the live RPC startup reported one diagnostic for the invalid configuration property";
    }, { modelsRaw: JSON.stringify({ providers: { local: {
      api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "local-model", contextWindow: "bad" }],
    } } }) });

    for (const [title, reason] of [
      ["[#21501] An extension user message sent while idle starts a provider turn", "startup"],
      ["[#21690] A replacement session displays the user turn started by its session_start hook", "new"],
    ] as const) {
      await runScenario(title, async env => {
        const extension = fixture(env.root, "start-user.mjs", `export default pi => pi.on("session_start", event => {
          if (event.reason === ${JSON.stringify(reason)}) pi.sendUserMessage("user from start");
        });`);
        const path = compactableHistory(env);
        mock.setTurns([{ text: ["assistant from start"] }]);
        await withParityTui(env, [...sessionArgs(path).filter(flag => flag !== "--no-extensions"),
          "--session-dir", env.sessionsDir, "-e", extension], async (write, see) => {
          await see("s9-oai/mock-model");
          if (reason === "new") {
            assert(mock.requests.length === 0, "the startup hook sent the replacement message early");
            write("/new\r");
            await see("Started new session");
          }
          await see("user from start");
          await see("assistant from start");
          await waitUntil(() => walkFiles(env.sessionsDir, ".jsonl").some(file =>
            readFileSync(file, "utf8").includes("assistant from start")), 10_000, "startup assistant reply persisted");
        });
        const paths = walkFiles(env.sessionsDir, ".jsonl");
        const session = reason === "startup" ? path : paths.find(file => file !== path);
        assert(session && mock.requests.length === 1 && requestUserTexts(mock.requests[0]).at(-1) === "user from start" &&
          entryMessageText(entriesOfRole(readSession(session).entries, "assistant").at(-1)!) === "assistant from start", "the extension turn was not saved in the intended session");
        return "the extension's idle prompt and provider reply were both displayed and persisted";
      });
    }

    await runScenario("[#21689] A replacement session displays and persists a custom message from session_start", async env => {
      const extension = fixture(env.root, "start-custom.mjs", `export default pi => pi.on("session_start", event => {
        if (event.reason === "new") pi.sendMessage({ customType: "session-start", content: "custom from start", display: true });
      });`);
      const path = compactableHistory(env);
      mock.setTurns([{ text: ["CustomStartReply"] }]);
      await withParityTui(env, [...sessionArgs(path).filter(flag => flag !== "--no-extensions"),
        "--session-dir", env.sessionsDir, "-e", extension], async (write, see) => {
        await see("s9-oai/mock-model");
        write("/new\r");
        await see("Started new session");
        await see("custom from start");
        assert(mock.requests.length === 0, "the custom message started a provider turn");
        write("Save this transcript\r");
        await waitUntil(() => walkFiles(env.sessionsDir, ".jsonl").some(file =>
          readFileSync(file, "utf8").includes("CustomStartReply")), 10_000, "custom startup turn persisted");
      });
      const next = walkFiles(env.sessionsDir, ".jsonl").find(file => file !== path);
      assert(next && readSession(next).entries.some(row => row.type === "custom_message" &&
        row.customType === "session-start" && row.content === "custom from start"), "the replacement did not store its startup message");
      return "the replacement was already displaying its own state when the extension message arrived";
    });

    await runScenario("[#21688] A replacement session renders its state before startup notification", async env => {
      const extension = fixture(env.root, "start-notice.mjs", `export default pi => pi.on("session_start", (event, ctx) => {
        if (event.reason === "new") ctx.ui.notify("Hello Error", "error");
      });`);
      const path = compactableHistory(env);
      await withParityTui(env, [...sessionArgs(path).filter(flag => flag !== "--no-extensions"), "-e", extension],
        async (write, see, terminalOutput) => {
          await see("Recent answer");
          write("/new\r");
          await see("Hello Error");
          const output = terminalOutput();
          const replaced = output.indexOf("Started new session");
          assert(replaced >= 0 && replaced < output.indexOf("Hello Error"), output.slice(-1000));
        });
      return "the terminal rendered the replacement session before the extension notified";
    });

    await runScenario("[#21691] Reload redraws before the extension can notify from session_start", async env => {
      const extension = fixture(env.root, "reload-notice.mjs", `export default pi => pi.on("session_start", (event, ctx) => {
        ctx.ui.notify("Notification-" + event.reason, "error");
      });`);
      await withParityTui(env, [...resourceArgs.filter(flag => flag !== "--no-extensions"), "--no-session", "-e", extension],
        async (write, see, terminalOutput) => {
          await see("Notification-startup");
          write("/reload\r");
          await see("Notification-reload");
          const output = terminalOutput();
          const refreshed = output.indexOf("Reloaded extensions");
          assert(refreshed > output.indexOf("Notification-startup") && refreshed < output.indexOf("Notification-reload"), output.slice(-1200));
        });
      return "the live TUI reported startup and rendered its reload state before the reload notification";
    });

    await runScenario("[#21692] Reload reveals newly enabled thinking text before session_start notifies", async env => {
      const answer = restoredAssistant("Visible answer");
      const path = restoredTranscript(env, [user("Question"), { ...answer, message: { ...answer.message, content: [
        { type: "thinking", thinking: "ReasoningMarker", thinkingSignature: "" }, ...answer.message.content,
      ] } }]);
      const extension = fixture(env.root, "reload-thinking.mjs", `export default pi => pi.on("session_start", (event, ctx) => {
        if (event.reason === "reload") ctx.ui.notify("ThinkingReloaded", "info");
      });`);
      await withParityTui(env, [...sessionArgs(path).filter(flag => flag !== "--no-extensions"), "-e", extension],
        async (write, see, terminalOutput) => {
          await see("Visible answer");
          assert(!terminalOutput().includes("ReasoningMarker"), "startup showed thinking while hidden");
          writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ hideThinkingBlock: false })));
          write("/reload\r");
          await see("ThinkingReloaded");
          const output = terminalOutput();
          const reasoning = output.indexOf("ReasoningMarker");
          assert(reasoning >= 0 && reasoning < output.indexOf("ThinkingReloaded"), output.slice(-1500));
        });
      return "the rebuilt transcript reflected the updated thinking setting before the reload hook notified";
    }, { settingsObj: { hideThinkingBlock: true } });

    await runScenario("[#21716] Branch summarization works with ambient provider authorization", async env => {
      const config = defaultModelsConfig(mock.origin);
      config.providers["s9-oai"].models[0].cost = { input: 0, output: 250_000, cacheRead: 0, cacheWrite: 0 };
      const { apiKey, ...provider } = config.providers["s9-oai"];
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        "s9-oai": { ...provider, headers: { Authorization: "Bearer ambient-fixture-token" } },
      } }));
      const path = restoredTranscript(env, [
        user("RootQuestion"), restoredAssistant("First reply"),
        user("Abandoned branch work"), restoredAssistant("Abandoned reply"),
      ]);
      mock.setTurns([{ text: "Branch summary from ambient auth", usage: { input: 1, output: 1 } }, { text: "Continued branch" }]);
      await navigateTreeWithSummary(bin, env, path, "RootQuestion", "e1", "Continue the summarized branch",
        "Continued branch", () => {
          const summary = readSession(path).entries.find(entry => entry.type === "branch_summary");
          const usage = summary?.usage as RpcRow | undefined;
          assert(String(summary?.summary).includes("Branch summary from ambient auth") &&
            (usage?.cost as RpcRow | undefined)?.total === 0.25, JSON.stringify(summary));
          assert(mock.requests.length === 1 && mock.requests[0].headers.authorization === "Bearer ambient-fixture-token" &&
            requestMessagesJson(mock.requests[0]).includes("Abandoned branch work"), JSON.stringify(mock.requests.map(requestUserTexts)));
        }, true);
      return "the branch summarizer used header-based authorization with no API-key configuration";
    });

    await runScenario("[#20182] An authenticated gateway wins a slash-containing model ID with or without a thinking suffix", async env => {
      const id = "model-family/fixture-model";
      const gatewayModel = { id, name: "Gateway fixture model", reasoning: true, input: ["text"], contextWindow: 8000, maxTokens: 1024 };
      const unavailable = { api: "openai-completions", baseUrl: "https://unconfigured.invalid/v1" };
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        "model-family": { ...unavailable, models: [{ ...gatewayModel, id: "fixture-model" }] },
        "first-gateway": { ...unavailable, models: [gatewayModel] },
        "selected-gateway": { api: "openai-completions", baseUrl: mock.origin + "/v1", apiKey: "gateway-fixture-key", models: [gatewayModel] },
      } }));
      mock.setTurns([{ text: "One" }, { text: "Two" }]);
      for (const suffix of ["", ":high"]) {
        const rpc = new RpcClient(bin, [...COMMON_FLAGS, "--no-session", "--mode", "rpc", "--model", id + suffix], env);
        try {
          const state = await sessionCommand(rpc, "get_state");
          const model = state.model as RpcRow;
          assert(model.id === id && model.provider === "selected-gateway" && (!suffix || state.thinkingLevel === "high"),
            JSON.stringify(state));
          await settledPrompt(rpc, "Check gateway selection");
        } finally {
          assert(await rpc.close() === 0, rpc.stderr);
        }
      }
      assert(mock.requests.length === 2 && mock.requests.every(request => request.body.model === id &&
        request.headers.authorization === "Bearer gateway-fixture-key"), JSON.stringify(mock.requests.map(request => request.body.model)));
      return "both launches resolved the same authenticated gateway and applied the explicit thinking suffix";
    });

    await runScenario("[#20202] Startup ignores a saved default whose provider has no configured authentication", async env => {
      const config = defaultModelsConfig(mock.origin);
      const { apiKey, ...unauthenticated } = config.providers["s9-alt"];
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {
        ...config.providers, "s9-alt": { ...unauthenticated, baseUrl: "https://unconfigured.invalid/v1" },
      } }));
      const rpc = new RpcClient(bin, [...COMMON_FLAGS, "--mode", "rpc", "--no-session"], env);
      mock.setTurns([{ text: "Authenticated reply" }]);
      try {
        const state = await sessionCommand(rpc, "get_state");
        const model = state.model as RpcRow;
        assert(model.id === "alt-model" && model.provider === "s9-oai", JSON.stringify(state));
        await settledPrompt(rpc, "Use the available provider");
      } finally {
        assert(await rpc.close() === 0, rpc.stderr);
      }
      assert(mock.requests.length === 1 && mock.requests[0].headers.authorization === "Bearer sk-s9-key" &&
        mock.requests[0].body.model === "alt-model", "the authenticated model did not receive the prompt");
      return "the saved unauthenticated model was bypassed at startup in favor of the available provider";
    }, { settingsObj: { defaultProvider: "s9-alt", defaultModel: "alt-model" } });

    // Session-store parity through the persisted transcript, RPC context, and provider requests.
    async function withStoreRpc<T>(env: IsolatedEnv, args: string[], fn: (rpc: RpcClient) => Promise<T>) {
      const rpc = new RpcClient(bin, [...COMMON_FLAGS, "--mode", "rpc", ...args], env);
      try {
        return await fn(rpc);
      } finally {
        assert(await rpc.closeWithEscalation() === 0, rpc.stderr);
      }
    }

    await runScenario("[#21022] Reopening terminates an unterminated valid session record", async env => {
      const path = restoredTranscript(env, [user("Saved question"), restoredAssistant("Saved answer")]);
      const raw = readSession(path).raw;
      writeFileSync(path, raw.slice(0, -1));
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)),
          [["user", "Saved question"], ["assistant", "Saved answer"]]), "a valid final entry was lost");
      });
      assert(readFileSync(path, "utf8") === raw, "reopening must append exactly one newline");
      return "the final entry replayed and the original bytes gained one newline";
    });

    for (const [title, storage] of [
      ["[#21027] Continuing an empty session directory starts a deferred session", "empty"],
      ["[#21028] Continuing a missing session directory starts a deferred session", "missing"],
      ["[#21029] Continuing ignores a valid transcript with a non-JSONL extension", "non-jsonl"],
      ["[#21031] Continuing opens the one valid session in the directory", "single"],
    ] as const) {
      await runScenario(title, async env => {
        const dir = join(env.root, "continue-storage");
        const savedHeader = { type: "session", version: 3, id: "saved", cwd: env.cwd, timestamp: "2025-01-01T00:00:00Z" };
        const raw = JSON.stringify(savedHeader) + "\n";
        let saved: string | undefined;
        if (storage === "empty") mkdirSync(dir);
        if (storage === "non-jsonl" || storage === "single") {
          saved = fixture(dir, storage === "single" ? "saved.jsonl" : "saved.log", raw);
        }
        await withStoreRpc(env, ["--continue", "--session-dir", dir], async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          if (storage === "single") {
            assert(state.sessionId === savedHeader.id && state.sessionFile === saved, JSON.stringify(state));
          } else {
            assert(state.sessionId !== savedHeader.id && typeof state.sessionFile === "string" &&
              dirname(state.sessionFile) === dir && !existsSync(state.sessionFile), JSON.stringify(state));
          }
          assert((await conversation(rpc)).length === 0, "unexpected restored messages");
        });
        assert(mock.requests.length === 0, "session discovery sent a provider request");
        if (saved) assert(readFileSync(saved, "utf8") === raw, "session discovery rewrote the fixture");
        return "continuing selected the expected session path without writing a new transcript";
      });
    }

    await runScenario("[#21047] A session with model and thinking selections stays deferred until conversation", async env => {
      mock.setTurns([{ text: "First answer" }]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir], async rpc => {
        const { sessionFile: path } = await sessionCommand(rpc, "get_state");
        assert(typeof path === "string", String(path));
        await sessionCommand(rpc, "set_model", { provider: "s9-oai", modelId: "reasoning-model" });
        await sessionCommand(rpc, "set_thinking_level", { level: "high" });
        assert(!existsSync(path), "model or thinking selection flushed the session");
        await settledPrompt(rpc, "First question");
        const { entries } = readSession(path);
        assert(entries.some(row => row.type === "model_change" && row.modelId === "reasoning-model") &&
          entries.some(row => row.type === "thinking_level_change" && row.thinkingLevel === "high") &&
          Bun.deepEquals(entriesOfRole(entries, "user").map(entryMessageText), ["First question"]), JSON.stringify(entries));
      });
      return "the first prompt flushed the preceding model and thinking selections";
    });

    await runScenario("A failed assistant append preserves the last committed parent", async env => {
      const { renameSync } = await import("node:fs");
      const path = join(env.sessionsDir, "append-failure.jsonl");
      const backup = path + ".backup";
      const gate = makeGate();
      mock.setTurns([{ text: "Unwritten answer", hold: gate.hold }, { text: "Retried answer" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        let lastUser: RpcRow;
        try {
          await sessionCommand(rpc, "prompt", { message: "Committed question" });
          await rpc.waitFor(e => e.type === "message_update", "assistant stream entered");
          const committed = readSession(path).entries;
          lastUser = entriesOfRole(committed, "user").at(-1)!;
          assert(entryMessageText(lastUser) === "Committed question", "user message had not been saved");
          renameSync(path, backup);
          mkdirSync(path);
          gate.release();
          await rpc.waitFor(e => e.type === "agent_settled", "failed append settled");
          assert(rpc.transcript.some(e => e.type === "error" && String(e.error).includes("session store I/O error")),
            JSON.stringify(rpc.transcript));
          const current = await conversation(rpc);
          assert(Bun.deepEquals(transcriptTexts(current), [["user", "Committed question"]]), JSON.stringify(current));
          const { entries, leafId } = await sessionCommand(rpc, "get_entries");
          assert(leafId === lastUser.id &&
            Bun.deepEquals((entries as RpcRow[]).map(row => row.id), committed.map(row => row.id)),
            "the failed assistant append changed the in-memory session entries");
        } finally {
          gate.release();
          if (existsSync(backup)) {
            rmSync(path, { recursive: true });
            renameSync(backup, path);
          }
        }
        await settledPrompt(rpc, "Retry question");
        const rows = readSession(path).entries;
        const nextUser = entriesOfRole(rows, "user").at(-1)!;
        assert(nextUser.parentId === lastUser!.id && entriesOfRole(rows, "assistant").length === 1 &&
          entryMessageText(rows.at(-1)!) === "Retried answer", JSON.stringify(rows));
      });
      return "the failed assistant record stayed out of memory and the retry attached to the committed question";
    });

    await runScenario("A failed first write leaves setup state available for retry", async env => {
      const path = join(env.sessionsDir, "create-failure.jsonl");
      const competing = JSON.stringify({ type: "session", version: 3, id: "competing", cwd: env.cwd, timestamp: "2025-01-01T00:00:00Z" }) + "\n";
      mock.setTurns([{ text: "Retried answer" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "set_model", { provider: "s9-oai", modelId: "reasoning-model" });
        const setup = await sessionCommand(rpc, "get_entries");
        assert(!existsSync(path), "the model change flushed the new file");
        writeFileSync(path, competing);
        await sessionCommand(rpc, "prompt", { message: "Unwritten question" });
        await rpc.waitFor(e => e.type === "agent_settled", "failed first append settled");
        assert(rpc.transcript.some(e => e.type === "error" && String(e.error).includes("session store I/O error")) &&
          mock.requests.length === 0 && readFileSync(path, "utf8") === competing, "the first flush overwrote an existing file or ran the model");
        assert((await conversation(rpc)).length === 0, "a failed user append entered context");
        const afterFailure = await sessionCommand(rpc, "get_entries");
        assert(Bun.deepEquals(afterFailure, setup), "the failed first write changed the setup entries");
        rmSync(path);
        await settledPrompt(rpc, "Retried question");
        const { header, entries } = readSession(path);
        assert(header.id !== "competing" &&
          entries.some(row => row.type === "model_change" && row.modelId === "reasoning-model") &&
          Bun.deepEquals(entriesOfRole(entries, "user").map(entryMessageText), ["Retried question"]), JSON.stringify(entries));
      });
      return "exclusive creation preserved the competing file and the successful retry flushed the original setup";
    });

    await runScenario("Opening a version-one transcript assigns IDs and reconstructs its parent chain", async env => {
      const path = fixture(env.sessionsDir, "version-one.jsonl", [
        { type: "session", version: 1, id: "legacy", cwd: env.cwd, timestamp: "2025-01-01T00:00:00Z" },
        { ...user("Original question"), timestamp: "2025-01-01T00:00:01Z" },
        { ...restoredAssistant("Original answer"), timestamp: "2025-01-01T00:00:02Z" },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)),
          [["user", "Original question"], ["assistant", "Original answer"]]), "migration lost conversation history");
      });
      const { header, entries: [first, second] } = readSession(path);
      assert(header.version === 3 && typeof first.id === "string" && first.id.length > 0 &&
        typeof second.id === "string" && second.id.length > 0 &&
        first.id !== second.id && first.parentId === null && second.parentId === first.id, readSession(path).raw);
      return "migration saved two distinct IDs and linked the response to its question";
    });

    await runScenario("[#21076] Reopening a migrated transcript preserves its bytes and entry IDs", async env => {
      const path = restoredTranscript(env, [user("Saved question"), restoredAssistant("Saved answer")]);
      const { header, entries } = readSession(path);
      writeFileSync(path, JSON.stringify({ ...header, version: 2 }) + "\n" +
        entries.map(row => JSON.stringify(row)).join("\n") + "\n");
      await withStoreRpc(env, ["--session", path], rpc => sessionCommand(rpc, "get_state"));
      const migrated = readSession(path);
      const links = (rows: RpcRow[]) => rows.map(row => [row.id, row.parentId]);
      assert(migrated.header.version === 3 && Bun.deepEquals(links(migrated.entries), links(entries)), migrated.raw);
      await withStoreRpc(env, ["--session", path], rpc => sessionCommand(rpc, "get_state"));
      assert(readFileSync(path, "utf8") === migrated.raw, "a second reopen rewrote migrated history");
      return "the first reopen migrated the header and the second preserved the file byte for byte";
    });

    await runScenario("A session rename persists a single-line display name", async env => {
      const path = restoredTranscript(env, [user("Question"), restoredAssistant("Answer")]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "set_session_name", { name: "  Sprint\r\n\nReview\rNotes  " });
        const { entries } = await sessionCommand(rpc, "get_entries");
        const info = (entries as RpcRow[]).at(-1);
        assert(info?.type === "session_info" && info.name === "Sprint Review Notes", JSON.stringify(info));
      });
      await withStoreRpc(env, ["--session", path], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionName === "Sprint Review Notes", JSON.stringify(state));
      });
      assert(readSession(path).entries.at(-1)?.name === "Sprint Review Notes", "session_name diverged on disk");
      return "the recorded name collapsed consecutive line breaks and round-tripped across reopen";
    });

    await runScenario("Reopen uses the latest compaction on the active path", async env => {
      const path = restoredTranscript(env, [
        user("Discarded start"), restoredAssistant("Discarded answer"),
        { type: "compaction", summary: "Superseded summary", firstKeptEntryId: "e3", tokensBefore: 100 },
        user("Retained question"), restoredAssistant("Retained answer"),
        { type: "compaction", summary: "Current summary", firstKeptEntryId: "e4", tokensBefore: 200 },
      ]);
      mock.setTurns([{ text: "New answer" }]);
      await withStoreRpc(env, ["--session", path], rpc => settledPrompt(rpc, "Continue"));
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("Current summary") && wire.includes("Retained question") && wire.includes("Retained answer") &&
        !wire.includes("Superseded summary") && !wire.includes("Discarded start") && !wire.includes("Discarded answer"), wire);
      return "only the newest summary and its kept conversation reached the model";
    });

    await runScenario("Reopen retains thinking settings from before compaction", async env => {
      const answer = restoredAssistant("Old answer");
      const path = restoredTranscript(env, [
        { type: "model_change", provider: "s9-oai", modelId: "reasoning-model" },
        user("Old question"), { type: "thinking_level_change", thinkingLevel: "high" },
        { ...answer, message: { ...answer.message, model: "alt-model" } },
        user("Kept question"), { type: "compaction", summary: "Old conversation summary", firstKeptEntryId: "e5", tokensBefore: 100 },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        const model = state.model as RpcRow;
        assert(state.thinkingLevel === "high" && model.provider === "s9-oai" && model.id === "alt-model", JSON.stringify(state));
        const texts = JSON.stringify(await conversation(rpc));
        assert(texts.includes("Old conversation summary") && texts.includes("Kept question") &&
          !texts.includes("Old question") && !texts.includes("Old answer"), texts);
      });
      return "reopening restored the last assistant model and saved high thinking level from the compacted history";
    });

    await runScenario("[#21002] Reopen ends the ancestry walk at a missing parent", async env => {
      const path = restoredTranscript(env, [
        user("Unrelated question"), { ...restoredAssistant("Orphaned answer"), parentId: "missing" },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [["assistant", "Orphaned answer"]]),
          "the missing parent pulled an unrelated root into context");
      });
      return "an orphaned assistant entry replayed without the unrelated question";
    });

    await runScenario("[#21060] Label entries stay outside the model context", async env => {
      const path = restoredTranscript(env, [user("Bookmarked question"), label("e1", "Private bookmark")]);
      mock.setTurns([{ text: "Answer" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const data = await sessionCommand(rpc, "get_entries");
        assert((data.entries as RpcRow[]).some(row => row.type === "label" && row.label === "Private bookmark"),
          JSON.stringify(data));
        const messages = await conversation(rpc);
        assert(Bun.deepEquals(transcriptTexts(messages), [["user", "Bookmarked question"]]), JSON.stringify(messages));
        await settledPrompt(rpc, "Next question");
      });
      const wire = requestMessagesJson(mock.requests[0]);
      assert(wire.includes("Bookmarked question") && !wire.includes("Private bookmark"), wire);
      return "RPC exposed the saved label and the provider received only conversation content";
    });

    await runScenario("[#21104] Reopen projects only the active branch into the next provider request", async env => {
      const path = restoredTranscript(env, [
        user("Root question"), restoredAssistant("Root answer"),
        user("Other branch question"), restoredAssistant("Other branch answer"),
        { ...user("Active branch question"), parentId: "e2" }, restoredAssistant("Active branch answer"),
      ]);
      mock.setTurns([{ text: "New answer" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const messages = await conversation(rpc);
        assert(Bun.deepEquals(transcriptTexts(messages), [
          ["user", "Root question"], ["assistant", "Root answer"],
          ["user", "Active branch question"], ["assistant", "Active branch answer"],
        ]), JSON.stringify(messages));
        await settledPrompt(rpc, "Next question");
      });
      const request = mock.requests[0];
      assert(Bun.deepEquals(requestUserTexts(request), ["Root question", "Active branch question", "Next question"]) &&
        requestMessagesJson(request).includes("Active branch answer") &&
        !requestMessagesJson(request).includes("Other branch"), requestMessagesJson(request));
      return "the provider saw the root and active branch while the sibling stayed in the saved tree";
    });

    await runScenario("[#19365] Compaction records files touched by nested tool calls", async env => {
      const call = { type: "toolCall", id: "codemode-1", name: "codemode", arguments: {} };
      const toolAssistant = restoredAssistant("");
      const path = restoredTranscript(env, [
        user("Inspect and update the files"),
        { ...toolAssistant, message: { ...toolAssistant.message, content: [call], stopReason: "toolUse" } },
        { type: "message", message: {
          role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, timestamp: 3,
          content: [{ type: "text", text: "Nested operation completed" }],
          nestedCalls: { complete: false, calls: [
            { id: "codemode-1/1", name: "read", arguments: { path: "a.ts" }, status: "ok" },
            { id: "codemode-1/2", name: "edit", arguments: { path: "b.ts", edits: [] }, status: "ok" },
            { id: "codemode-1/3", name: "write", argumentsBytes: 40_000, status: "ok" },
            { id: "codemode-1/4", name: "read", arguments: { path: " report.txt " }, status: "ok" },
            { id: "codemode-1/5", name: "edit", arguments: { path: "   " }, status: "ok" },
          ] },
        } },
        restoredAssistant("Update complete"),
        user("Latest question"), restoredAssistant("Latest answer"),
      ]);
      mock.setTurns([{ text: "Work summary" }]);
      const summary = "Work summary\n\n<read-files>\n report.txt \na.ts\n</read-files>\n\n<modified-files>\n   \nb.ts\n</modified-files>";
      const details = { readFiles: [" report.txt ", "a.ts"], modifiedFiles: ["   ", "b.ts"] };
      await withStoreRpc(env, ["--session", path], async rpc => {
        const response = await sessionCommand(rpc, "compact", { keepTail: 2 });
        assert(response.summary === summary, JSON.stringify(response));
      });
      const saved = compactions(readSession(path).entries).at(-1);
      assert(saved?.summary === summary && Bun.deepEquals(saved.details, details), JSON.stringify(saved));
      await withStoreRpc(env, ["--session", path], async rpc => {
        const data = await sessionCommand(rpc, "get_entries");
        const reopened = compactions(data.entries as RpcRow[]).at(-1);
        assert(Bun.deepEquals(reopened?.details, details), JSON.stringify(reopened));
      });
      return "the summary and JSONL details retained the read and edit paths and skipped the omitted arguments";
    });

    await runScenario("Aborting manual compaction leaves the session ready for another prompt", async env => {
      const path = restoredTranscript(env, [
        user("First question"), restoredAssistant("First answer"),
        user("Second question"), restoredAssistant("Second answer"),
        user("Recent question"), restoredAssistant("Recent answer"),
      ]);
      const gate = makeGate();
      mock.setTurns([{ text: "Incomplete summary", hold: gate.hold }, { text: "Continued" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "/compact" });
          await rpc.waitFor(e => e.type === "compaction_start" && e.reason === "manual", "manual compaction started");
          await waitUntil(() => mock.requests.length === 1, 15_000, "held summary request");
          await sessionCommand(rpc, "abort");
          const end = await rpc.waitFor(e => e.type === "compaction_end", "manual compaction cancelled");
          assert(end.reason === "manual" && end.aborted === true, JSON.stringify(end));
          await rpc.waitFor(e => e.type === "agent_settled", "compaction settled");
        } finally {
          gate.release();
        }
        const state = await sessionCommand(rpc, "get_state");
        assert(state.isStreaming === false && state.isCompacting === false, JSON.stringify(state));
        await settledPrompt(rpc, "Continue after cancellation");
      });
      const rows = readSession(path).entries;
      assert(compactions(rows).length === 0 && entryMessageText(rows.at(-1)!) === "Continued", JSON.stringify(rows));
      return "abort settled the held manual compaction without saving a summary, and the next prompt completed";
    });
    // Live E2E Batch 9
    async function waitForSessionFile<T>(path: string, parse: (raw: string) => T, expected: (value: T) => boolean) {
      let result!: T;
      await waitUntil(() => {
        try {
          const value = parse(readFileSync(path, "utf8"));
          if (!expected(value)) return false;
          result = value;
          return true;
        } catch (error) {
          if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      }, 8_000, `expected content in ${path}`);
      return result;
    }

    await runScenario("[#21026] An explicit resume streams a session larger than Node's string limit", async env => {
      const { appendFileSync, closeSync, openSync, writeSync } = await import("node:fs");
      const { constants } = await import("node:buffer");
      const header = { type: "session", version: 3, id: "abc", timestamp: "2025-01-01T00:00:00Z", cwd: env.cwd };
      const path = fixture(env.sessionsDir, "large.jsonl", JSON.stringify(header) + "\n");
      const fd = openSync(path, "r+");
      try {
        const stride = 16 * 1024 * 1024;
        for (let offset = stride; offset <= constants.MAX_STRING_LENGTH + stride; offset += stride) {
          writeSync(fd, Buffer.from("\n"), 0, 1, offset);
        }
      } finally {
        closeSync(fd);
      }
      const message = { role: "user", content: "hi", timestamp: 1 };
      appendFileSync(path, JSON.stringify({ type: "message", id: "1", parentId: null, timestamp: "2025-01-01T00:00:01Z", message }) + "\n");
      assert(statSync(path).size > constants.MAX_STRING_LENGTH, "the sparse file must exceed Node's string limit");
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionId === "abc", "the header did not survive the large file");
        const { entries } = await sessionCommand(rpc, "get_entries");
        const messages = (await sessionCommand(rpc, "get_messages")).messages as RpcRow[];
        assert((entries as RpcRow[]).length === 1 && messages.length === 1 &&
          messages[0].role === message.role && contentText(messages[0].content) === message.content &&
          messages[0].timestamp === message.timestamp, JSON.stringify({ entries, messages }));
      });
      return "the live session recovered the original header and its only message";
    });

    await runScenario("Resume retains valid records around invalid UTF-8 bytes", async env => {
      const path = restoredTranscript(env, [user("alpha"), restoredAssistant("kept reply")]);
      const { header, entries } = readSession(path);
      const [left, right] = JSON.stringify(entries[0]).replace("alpha", "prefix PLACEHOLDER suffix").split("PLACEHOLDER");
      const raw = Buffer.concat([
        Buffer.from(JSON.stringify(header) + "\n"),
        Buffer.from([255, 10]),
        Buffer.from(left),
        Buffer.from([255]),
        Buffer.from(right + "\n"),
        Buffer.from(JSON.stringify(entries[1])),
      ]);
      writeFileSync(path, raw);
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)),
          [["user", "prefix � suffix"], ["assistant", "kept reply"]]), "valid history was lost");
      });
      assert(readFileSync(path).equals(Buffer.concat([raw, Buffer.from("\n")])), "resume modified the original bytes");
      return "a damaged standalone line was skipped and invalid bytes in a valid message decoded as replacements";
    });

    await runScenario("Session discovery and explicit reopen decode the same damaged header", async env => {
      const path = restoredTranscript(env, [user("Existing question")]);
      const bytes = readFileSync(path);
      const marker = Buffer.from('"id":"source"');
      const start = bytes.indexOf(marker);
      assert(start !== -1, "the fixture has no source ID");
      const offset = start + marker.length - 1;
      const damaged = Buffer.concat([bytes.subarray(0, offset), Buffer.from([255]), bytes.subarray(offset)]);
      writeFileSync(path, damaged);

      for (const args of [["--continue"], ["--session", "source�"], ["--session", path]]) {
        await withStoreRpc(env, ["--session-dir", env.sessionsDir, ...args], async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          assert(state.sessionId === "source�" && state.sessionFile === path, JSON.stringify(state));
          assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [["user", "Existing question"]]),
            "session discovery did not recover the saved message");
        });
      }
      assert(readFileSync(path).equals(damaged), "discovery rewrote the header bytes");
      return "continue, ID lookup, and explicit open recovered the same transcript without changing it";
    });

    const modelFields = (modelId: string) => ({ provider: "s9-oai", modelId });
    const reasoningArgs = ["--provider", "s9-oai", "--model", "reasoning-model", "--no-session"];

    await runScenario("Changing reasoning models preserves the current thinking level without defaults", async env => {
      await withStoreRpc(env, reasoningArgs, async rpc => {
        await sessionCommand(rpc, "set_thinking_level", { level: "high" });
        await sessionCommand(rpc, "set_model", modelFields("alt-model"));
        const state = await sessionCommand(rpc, "get_state");
        assert((state.model as RpcRow).id === "alt-model" && state.thinkingLevel === "high", JSON.stringify(state));
      });
      return "the model switch used the current session thinking level when no default applied";
    });

    await runScenario("[#21479] Scoped model cycling restores the scoped thinking preference", async env => {
      await withStoreRpc(env, [...reasoningArgs, "--models", "s9-oai/reasoning-model:high,s9-oai/mock-model"], async rpc => {
        await sessionCommand(rpc, "set_thinking_level", { level: "high" });
        for (const [id, level] of [["mock-model", "off"], ["reasoning-model", "high"]]) {
          await sessionCommand(rpc, "cycle_model");
          const state = await sessionCommand(rpc, "get_state");
          assert((state.model as RpcRow).id === id && state.thinkingLevel === level, JSON.stringify(state));
        }
      });
      return "the non-reasoning model clamped to off and returning restored the scoped high preference";
    });

    await runScenario("A non-reasoning model clamps thinking and has no next level", async env => {
      await withStoreRpc(env, ["--provider", "s9-oai", "--model", "mock-model", "--no-session"], async rpc => {
        await sessionCommand(rpc, "set_thinking_level", { level: "high" });
        assert((await sessionCommand(rpc, "get_state")).thinkingLevel === "off", "thinking did not clamp to off");
        assert(await sessionCommand(rpc, "cycle_thinking_level") === null, "non-reasoning model reported a next level");
      });
      return "high clamped to off and cycling returned no level";
    });

    await runScenario("Thinking cycle advances through xhigh and max before returning to off", async env => {
      const config = defaultModelsConfig(mock.origin);
      const target = config.providers["s9-oai"].models[1];
      Object.assign(target, { thinkingLevelMap: { xhigh: "xhigh", max: "max" } });
      writeFileSync(env.modelsJsonPath, JSON.stringify(config));
      await withStoreRpc(env, reasoningArgs, async rpc => {
        const { levels } = await sessionCommand(rpc, "get_available_thinking_levels");
        assert(Bun.deepEquals(levels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]), JSON.stringify(levels));
        await sessionCommand(rpc, "set_thinking_level", { level: "high" });
        for (const level of ["xhigh", "max", "off"]) {
          const next = await sessionCommand(rpc, "cycle_thinking_level");
          assert(next.level === level, JSON.stringify(next));
        }
      });
      return "the advertised and actual cycle matched the full supported level order";
    });

    await runScenario("[#21483] Selecting a model without configured authentication fails", async env => {
      const config = defaultModelsConfig(mock.origin);
      const { apiKey: _, ...provider } = config.providers["s9-oai"];
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: { "s9-oai": provider } }));
      await withStoreRpc(env, ["--no-session"], async rpc => {
        rpc.send({ id: "unauthenticated", type: "set_model", ...modelFields("alt-model") });
        const response = await rpc.waitForResponse("unauthenticated");
        assert(response.success === false && String(response.error).includes("No API key for s9-oai/alt-model"), JSON.stringify(response));
      });
      return "the unauthenticated target was rejected with its provider and model ID";
    });

    await runScenario("An explicit model switch appends a selection without changing global defaults", async env => {
      await withStoreRpc(env, reasoningArgs, async rpc => {
        const before = (await sessionCommand(rpc, "get_entries")).entries as RpcRow[];
        await sessionCommand(rpc, "set_model", modelFields("alt-model"));
        const state = await sessionCommand(rpc, "get_state");
        const { entries } = await sessionCommand(rpc, "get_entries");
        const models = (entries as RpcRow[]).slice(before.length).filter(row => row.type === "model_change");
        assert((state.model as RpcRow).id === "alt-model" && models.length === 1 &&
          models[0].provider === "s9-oai" && models[0].modelId === "alt-model", JSON.stringify({ state, models }));
      });
      const settings = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
      assert(settings.defaultProvider === undefined && settings.defaultModel === undefined, JSON.stringify(settings));
      return "the new model was recorded in the session without adding global defaults";
    });

    const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    await runScenario("[#21005] A custom session ID accepts interior punctuation", async env => {
      const id = "abc-123_def.456";
      await withStoreRpc(env, ["--no-session", "--session-id", id], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionId === id && state.sessionFile === null, JSON.stringify(state));
      });
      return "the in-memory session retained all three kinds of interior punctuation";
    });

    for (const [title, parentSession] of [
      ["[#21007] A new in-memory session receives a UUIDv7", undefined],
      ["[#21008] Creating a new session with only a parent still generates a UUIDv7", "parent.jsonl"],
    ] as const) {
      await runScenario(title, async env => {
        await withStoreRpc(env, ["--no-session"], async rpc => {
          const previous = (await sessionCommand(rpc, "get_state")).sessionId;
          await sessionCommand(rpc, "new_session", parentSession ? { parentSession } : {});
          const state = await sessionCommand(rpc, "get_state");
          assert(typeof state.sessionId === "string" && uuidV7.test(state.sessionId) &&
            state.sessionId !== previous && state.sessionFile === null, JSON.stringify(state));
        });
        return "the replacement received a fresh UUIDv7 without creating a file";
      });
    }

    await runScenario("[#21013] Forking another file generates a UUIDv7 and records the parent", async env => {
      const path = restoredTranscript(env, [restoredAssistant("hello")]);
      const before = readFileSync(path, "utf8");
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--fork", path], async rpc => {
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && sessionFile !== path, JSON.stringify(sessionFile));
        const [header] = await waitForSessionFile(
          sessionFile,
          raw => raw.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as RpcRow),
          rows => rows[0]?.type === "session" && rows.some(row => entryMessageText(row) === "hello"),
        );
        assert(typeof header.id === "string" && uuidV7.test(header.id) && header.parentSession === path, JSON.stringify(header));
      });
      assert(readFileSync(path, "utf8") === before, "forking changed the source");
      return "the fork header used a new UUIDv7 and recorded the original transcript as its parent";
    });

    await runScenario("[#21079] Replacing a session resets the cached title", async env => {
      const path = restoredTranscript(env, [{ type: "session_info", name: "named" }]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "set_model", modelFields("reasoning-model"));
        assert((await sessionCommand(rpc, "get_state")).sessionName === null, "fresh session unexpectedly had a title");
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        assert((await sessionCommand(rpc, "get_state")).sessionName === "named", "the saved title was not loaded");
        await sessionCommand(rpc, "new_session");
        assert((await sessionCommand(rpc, "get_state")).sessionName === null, "the prior title survived replacement");
      });
      return "the title was absent, loaded from the destination, then cleared on replacement";
    });

    await runScenario("[#20989] Replaying a thinking change restores its level outside the conversation", async env => {
      const path = restoredTranscript(env, [
        user("hello"), { type: "thinking_level_change", thinkingLevel: "high" }, restoredAssistant("thinking hard"),
      ]);
      await withStoreRpc(env, ["--provider", "s9-oai", "--model", "reasoning-model", "--session", path], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).thinkingLevel === "high", "saved thinking level was not restored");
        const messages = (await sessionCommand(rpc, "get_messages")).messages as RpcRow[];
        assert(Bun.deepEquals(transcriptTexts(messages), [["user", "hello"], ["assistant", "thinking hard"]]),
          "thinking metadata altered the two-message conversation");
      });
      return "the saved thinking selection was high and the conversation contained the two original messages";
    });

    await runScenario("[#20993] A compaction keeping the first message replays the entire conversation", async env => {
      const path = restoredTranscript(env, [
        user("first"), restoredAssistant("response"),
        { type: "compaction", summary: "Empty summary", firstKeptEntryId: "e1", tokensBefore: 10 },
        user("second"),
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const messages = (await sessionCommand(rpc, "get_messages")).messages as RpcRow[];
        assert(messages.length === 4 && contentText(messages[0].content).includes("Empty summary"), JSON.stringify(messages));
        assert(Bun.deepEquals(transcriptTexts(messages.slice(1)), [["user", "first"], ["assistant", "response"], ["user", "second"]]),
          "compaction discarded some of the conversation even though it kept from the first entry");
      });
      return "the summary preceded all three conversation messages in replay";
    });

    await runScenario("[#20999] Replaying a branch summary excludes its abandoned source branch", async env => {
      const path = restoredTranscript(env, [
        user("start"), restoredAssistant("response"), user("abandoned path"),
        { type: "branch_summary", parentId: "e2", fromId: "e3", summary: "Summary of abandoned work" },
        user("new direction"),
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const messages = (await sessionCommand(rpc, "get_messages")).messages as RpcRow[];
        assert(messages.length === 4 && contentText(messages[2].content).includes("Summary of abandoned work") &&
          contentText(messages[3].content) === "new direction", JSON.stringify(messages));
      });
      return "the resumed context contained the branch summary and the new direction";
    });

    await runScenario("[#21210] Project-only tool modifiers apply to the built-in defaults", async env => {
      writeProjectSettings(env, { defaultTools: ["+codemode"] });
      mock.setTurns([{ text: "Done" }]);
      const result = await runMito(bin, cliArgs("s9-oai", "mock-model", ["--approve", "--print", "--no-session", "Tools?"]), env);
      const tools = (mock.requests[0]?.body.tools as { function: { name: string } }[] | undefined)?.map(tool => tool.function.name);
      assert(result.code === 0 && mock.requests.length === 1 &&
        Bun.deepEquals(tools, ["read", "bash", "edit", "write", "codemode"]), JSON.stringify({ tools, stderr: result.stderr }));
      return "the project addition kept the four built-in tools in order";
    });

    await runScenario("[#21164] A live theme save preserves settings added externally after startup", async env => {
      const extension = fixture(env.root, "external.mjs", "export default () => {};");
      await withParityTui(env, [...resourceArgs, "--no-session"], async (write, see) => {
        await see("s9-oai/mock-model");
        const settings = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
        writeFileSync(env.settingsJsonPath, JSON.stringify({ ...settings, shellPath: "/bin/zsh", extensions: [extension] }));
        write("/theme light\r");
        const saved = await waitForSessionFile<RpcRow>(env.settingsJsonPath, JSON.parse, settings => settings.theme === "light");
        assert(saved.shellPath === "/bin/zsh" && Bun.deepEquals(saved.extensions, [extension]) && saved.theme === "light",
          JSON.stringify(saved));
      });
      return "saving the theme retained both externally added settings";
    }, { settingsObj: { defaultModel: "mock-model" } });

    // Live E2E Batch 10
    async function batchCommand(env: IsolatedEnv, args: string[]) {
      const child = Bun.spawn([bin, ...args], { cwd: env.cwd, env: env.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const term = setTimeout(() => child.kill("SIGTERM"), 15_000);
      const kill = setTimeout(() => child.kill("SIGKILL"), 17_000);
      try {
        const [code, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        return { code, stdout, stderr, signal: child.signalCode };
      } finally {
        await child.exited;
        clearTimeout(term);
        clearTimeout(kill);
      }
    }

    await runScenario("[#20979] Help with a custom session ID leaves no persisted session", async env => {
      const id = "read-only-help";
      const result = await batchCommand(env, ["--session-id", id, "--help"]);
      assert(result.code === 0 && result.signal === null, JSON.stringify(result));
      const files = walkFiles(join(env.agentDir, "sessions"), ".jsonl");
      assert(!files.some(path => readSession(path).header.id === id), JSON.stringify(files));
      return "the help command exited successfully without persisting the supplied ID";
    });

    await runScenario("[#21275] Startup saves the trimmed name before model validation", async env => {
      const path = restoredTranscript(env, [user("Existing conversation"), restoredAssistant("Existing response")]);
      const result = await batchCommand(env, [
        ...COMMON_FLAGS, "--session", path, "--name", "  CLI Named Session  ", "--model", "missing-model", "--print", "hi",
      ]);
      assert(result.code === 1 && result.signal === null, JSON.stringify(result));
      const names = readSession(path).entries.filter(entry => entry.type === "session_info").map(entry => entry.name);
      assert(Bun.deepEquals(names, ["CLI Named Session"]) && mock.requests.length === 0, JSON.stringify(names));
      return "the existing transcript received the name before startup rejected the unknown model";
    });

    await runScenario("[#18995] Steering an active stream is accepted and adds exactly one pending message", async env => {
      const gate = makeGate();
      mock.setTurns([{ text: "Held answer", hold: gate.hold }]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "First message" });
          await rpc.waitFor(event => event.type === "message_update", "held response");
          const before = await sessionCommand(rpc, "get_state");
          assert(before.isStreaming === true && before.pendingMessageCount === 0, JSON.stringify(before));
          const steering = await sessionCommand(rpc, "steer", { message: "Steering message" });
          assert(steering.disposition === "queued", JSON.stringify(steering));
          const after = await sessionCommand(rpc, "get_state");
          assert(after.pendingMessageCount === 1, JSON.stringify(after));
          await sessionCommand(rpc, "abort");
        } finally {
          gate.release();
        }
        await rpc.waitFor(event => event.type === "agent_settled", "aborted stream");
      });
      return "the live steering command succeeded and the pending count increased from zero to one";
    });

    await runScenario("[#21023] Opening a transcript terminates its malformed final fragment without removing it", async env => {
      const header = { type: "session", version: 3, id: "abc", timestamp: "2025-01-01T00:00:00Z", cwd: env.cwd };
      const raw = JSON.stringify(header) + '\n{"type":"message"';
      const path = fixture(env.sessionsDir, "malformed-tail.jsonl", raw);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        const { entries } = await sessionCommand(rpc, "get_entries");
        assert(state.sessionId === header.id && Bun.deepEquals(entries, []), JSON.stringify({ state, entries }));
        assert(readFileSync(path, "utf8") === raw + "\n", "opening changed bytes other than the missing newline");
      });
      return "the session contained just the header and the malformed bytes gained one newline";
    });

    await runScenario("A stale torn-tail repair preserves a record appended by another writer", async env => {
      const path = restoredTranscript(env, [user("original user")]);
      const raw = readFileSync(path, "utf8") + '{"type":"message"';
      writeFileSync(path, raw);
      const external = JSON.stringify({
        ...user("external user"), id: "external", parentId: "e1", timestamp: "2025-01-01T00:00:01Z",
      });
      const updated = raw + "\n" + external + "\n";
      await withStoreRpc(env, ["--session", path], async rpc => {
        const before = await sessionCommand(rpc, "get_entries");
        assert(before.leafId === "e1", JSON.stringify(before));
        assert(readFileSync(path, "utf8") === raw + "\n", "opening did not terminate the torn record");
        writeFileSync(path, external + "\n", { flag: "a" });
        await sessionCommand(rpc, "prompt", { message: "stale writer" });
        await rpc.waitFor(event => event.type === "agent_settled", "stale writer settlement");
        const after = await sessionCommand(rpc, "get_entries");
        assert(Bun.deepEquals(after, before) && mock.requests.length === 0, JSON.stringify(after));
        assert(readFileSync(path, "utf8") === updated, "the stale repair replaced another writer's record");
      });
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert(Bun.deepEquals(transcriptTexts(await conversation(rpc)), [
          ["user", "original user"], ["user", "external user"],
        ]), "a fresh open did not recover both committed records");
      });
      return "the stale write left the file and its in-memory branch intact, and reopening replayed the new record";
    });

    await runScenario("A missing model scope pattern is reported once across session replacement", async env => {
      const rpc = new RpcClient(bin, [...COMMON_FLAGS, "--mode", "rpc", "--no-session"], env);
      try {
        await sessionCommand(rpc, "new_session");
      } finally {
        assert(await rpc.closeWithEscalation() === 0, rpc.stderr);
      }
      const warnings = rpc.stderr.match(/No models match pattern "github-copilot\/missing-model"/g) ?? [];
      assert(warnings.length === 1, rpc.stderr);
      return "stderr contained one diagnostic after startup and new_session";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "mock-model",
      enabledModels: ["s9-oai/mock-model", "github-copilot/missing-model"] } });

    await runScenario("[#20084] Switching to a missing saved model reports the fallback only on stderr", async env => {
      const missing = restoredAssistant("hi");
      missing.message.provider = "gone";
      missing.message.model = "missing-model";
      const path = restoredTranscript(env, [user("hello"), missing]);
      const rpc = new RpcClient(bin, [...COMMON_FLAGS, "--mode", "rpc", "--no-session"], env);
      try {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        const { model } = await sessionCommand(rpc, "get_state");
        assert((model as RpcRow)?.id === "mock-model", JSON.stringify(model));
      } finally {
        assert(await rpc.closeWithEscalation() === 0, rpc.stderr);
      }
      assert(rpc.stderr.includes("Warning: Could not restore model gone/missing-model. Using s9-oai/mock-model") &&
        !JSON.stringify(rpc.transcript).includes("Could not restore model"), rpc.stderr);
      return "switch_session retained the configured available model and kept the diagnostic off the RPC channel";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "mock-model" } });

    await runScenario("[#20899] A diagnostic first detected on replacement goes only to stderr once", async env => {
      const rpc = new RpcClient(bin, [...COMMON_FLAGS, "--mode", "rpc", "--no-session"], env);
      try {
        await sessionCommand(rpc, "new_session");
        const current = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
        writeFileSync(env.settingsJsonPath, JSON.stringify({
          ...current, enabledModels: ["s9-oai/mock-model", "github-copilot/missing-model"],
        }));
        await sessionCommand(rpc, "new_session");
        await sessionCommand(rpc, "new_session");
      } finally {
        assert(await rpc.closeWithEscalation() === 0, rpc.stderr);
      }
      assert((rpc.stderr.match(/Warning: No models match pattern "github-copilot\/missing-model"/g) ?? []).length === 1 &&
        !JSON.stringify(rpc.transcript).includes("No models match pattern"), rpc.stderr);
      return "only the first replacement after the settings change emitted the diagnostic";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "mock-model", enabledModels: ["s9-oai/mock-model"] } });

    await runScenario("[#21073] Resuming a version-two hook message migrates its role and retains its ID", async env => {
      const path = fixture(env.sessionsDir, "v2-hook.jsonl", [
        { type: "session", version: 2, id: "v2-session", timestamp: "2026-01-01T00:00:00Z", cwd: env.cwd },
        { type: "message", id: "abc12345", parentId: null, timestamp: "2026-01-01T00:00:01Z",
          message: { role: "hookMessage", content: "from a hook", timestamp: 1 } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      await withStoreRpc(env, ["--session", path], async rpc => {
        const { entries } = await sessionCommand(rpc, "get_entries");
        const [restored] = entries as RpcRow[];
        assert(restored?.id === "abc12345" && restored.type === "custom_message", JSON.stringify(restored));
        const messages = await conversation(rpc);
        assert(messages.length === 1 && contentText(messages[0].content) === "from a hook",
          JSON.stringify(messages));
        const saved = readSession(path);
        assert(saved.header.version === 3 &&
          saved.entries[0]?.id === "abc12345" && saved.entries[0].type === "custom_message", saved.raw);
      });
      return "the v3 transcript retained the entry ID and exposed the old hook message as custom";
    });

    for (const [title, messages] of [
      ["[#20987] A saved context with one user message replays just that message", [["user", "hello"]]],
      ["[#20988] A saved two-turn conversation replays its exact role sequence",
        [["user", "hello"], ["assistant", "hi there"], ["user", "how are you"], ["assistant", "great"]]],
    ] as const) {
      await runScenario(title, async env => {
        const path = restoredTranscript(env, messages.map(([role, text]) => role === "user" ? user(text) : restoredAssistant(text)));
        await withStoreRpc(env, ["--session", path], async rpc => {
          const { messages: replayed } = await sessionCommand(rpc, "get_messages");
          assert(Bun.deepEquals(transcriptTexts(replayed as RpcRow[]), messages), JSON.stringify(replayed));
        });
        return "replay returned the saved messages in their original order and roles";
      });
    }

    await runScenario("[#20990] A transcript without model-change entries restores the assistant's saved model", async env => {
      const reply = restoredAssistant("hi");
      reply.message.model = "reasoning-model";
      const path = restoredTranscript(env, [user("hello"), reply]);
      mock.setTurns([{ text: "Continuing" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const { model } = await sessionCommand(rpc, "get_state");
        assert((model as RpcRow)?.provider === "s9-oai" && (model as RpcRow)?.id === "reasoning-model", JSON.stringify(model));
        await settledPrompt(rpc, "Continue");
      });
      assert(mock.requests.length === 1 && mock.requests[0].body.model === "reasoning-model", JSON.stringify(mock.requests.map(request => request.body.model)));
      return "the saved assistant identity supplied both the active model and the next request's model";
    }, { settingsObj: { defaultProvider: "s9-oai", defaultModel: "mock-model" } });

    await runScenario("[#20994] A transcript with two compactions replays the latest summary and its kept messages", async env => {
      const path = restoredTranscript(env, [
        user("a"), restoredAssistant("b"),
        { type: "compaction", summary: "First summary", firstKeptEntryId: "e1", tokensBefore: 1000 },
        user("c"), restoredAssistant("d"),
        { type: "compaction", summary: "Second summary", firstKeptEntryId: "e4", tokensBefore: 1000 },
        user("e"),
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const { messages } = await sessionCommand(rpc, "get_messages");
        const [summary, ...kept] = messages as RpcRow[];
        assert(contentText(summary?.content).includes("Second summary") &&
          !JSON.stringify(messages).includes("First summary") &&
          Bun.deepEquals(transcriptTexts(kept), [["user", "c"], ["assistant", "d"], ["user", "e"]]),
          JSON.stringify(messages));
      });
      return "only the second summary and the three entries at or after its keep point were replayed";
    });

    await runScenario("[#20996] Compaction keeps earlier thinking settings while replaying only retained messages", async env => {
      const path = restoredTranscript(env, [
        user("first"), { type: "thinking_level_change", thinkingLevel: "high" },
        restoredAssistant("response1"), user("second"),
        { type: "compaction", summary: "Summary", firstKeptEntryId: "e4", tokensBefore: 1000 },
      ]);
      await withStoreRpc(env, ["--session", path, "--provider", "s9-oai", "--model", "reasoning-model"], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        const { messages } = await sessionCommand(rpc, "get_messages");
        const [summary, kept] = messages as RpcRow[];
        assert(state.thinkingLevel === "high" && (messages as RpcRow[]).length === 2 &&
          contentText(summary?.content).includes("Summary") && kept?.role === "user" && contentText(kept.content) === "second",
          JSON.stringify({ state, messages }));
      });
      return "the thinking option survived even though replay kept just the summary and the second prompt";
    });

    await runScenario("[#20177] A bracketed model ID is resolved exactly before glob matching", async env => {
      const config = defaultModelsConfig(mock.origin);
      config.providers["s9-oai"].models[0].id = "deepseek-v3.2[think]";
      config.providers["s9-oai"].models[1].id = "deepseek-v3.2t";
      writeFileSync(env.modelsJsonPath, JSON.stringify(config));
      const rpc = new RpcClient(bin, [...COMMON_FLAGS, "--mode", "rpc", "--no-session", "--models", "s9-oai/deepseek-v3.2[think]"], env);
      try {
        const state = await sessionCommand(rpc, "get_state");
        assert((state.model as RpcRow)?.id === "deepseek-v3.2[think]", JSON.stringify(state));
        assert(await sessionCommand(rpc, "cycle_model") === null, "the scope unexpectedly offered a second model");
      } finally {
        assert(await rpc.closeWithEscalation() === 0, rpc.stderr);
      }
      assert(rpc.stderr.trim() === "", rpc.stderr);
      return "the scoped model list selected only the literal bracketed ID";
    });

    await runScenario("[#21207] An explicitly empty tool list delivers no tools to the provider", async env => {
      mock.setTurns([{ text: "Done" }, { text: "Done again" }]);
      await withStoreRpc(env, ["--no-session"], rpc => settledPrompt(rpc, "Use no tools"));
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj()));
      await withStoreRpc(env, ["--no-session"], rpc => settledPrompt(rpc, "Use the default tools"));
      const toolLists = mock.requests.map(providerToolNames);
      assert(toolLists.length === 2 && toolLists[0].length === 0 &&
        ["bash", "edit", "read", "write"].every(name => toolLists[1].includes(name)), JSON.stringify(toolLists));
      return "explicit emptiness reached the provider and omitting the setting restored the defaults";
    }, { settingsObj: { defaultTools: [] } });

    // Live E2E Batch 11: resume, tree mutations, and forked transcripts.
    const savedCompaction = (summary: string, firstKeptEntryId: string, tokensBefore = 100) =>
      ({ type: "compaction", summary, firstKeptEntryId, tokensBefore });
    const savedEdit = (targetId: string, content: string | null) =>
      ({ type: "context_edit", targetId, replacement: content === null ? null : { content } });

    function assertConversation(actual: RpcRow[], expected: string[][]) {
      assert(Bun.deepEquals(transcriptTexts(actual), expected), JSON.stringify(actual));
    }

    async function savedRows(rpc: RpcClient) {
      return (await sessionCommand(rpc, "get_entries")).entries as RpcRow[];
    }

    await runScenario("[#20958] The last context edit restores only the content of an omitted assistant turn", async env => {
      const original = restoredAssistant("Original", 10, 1);
      const path = restoredTranscript(env, [
        original, savedEdit("e1", "First replacement"), savedEdit("e1", null), savedEdit("e1", "Restored"),
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const [saved] = await savedRows(rpc);
        assert(entryMessageText(saved) === "Original", JSON.stringify(saved));
        const messages = await conversation(rpc);
        assertConversation(messages, [["assistant", "Restored"]]);
        assert(Bun.deepEquals(messages[0].usage, original.message.usage), JSON.stringify(messages[0]));
      });
      return "the restored assistant content retained the original usage and left the saved entry unchanged";
    });

    await runScenario("[#20960] An imported assistant context replacement is projected as a text block", async env => {
      const path = restoredTranscript(env, [restoredAssistant("Original"), savedEdit("e1", "Imported replacement")]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const messages = await conversation(rpc);
        assert(messages.length === 1 && messages[0].role === "assistant" &&
          Bun.deepEquals(messages[0].content, [{ type: "text", text: "Imported replacement" }]),
          JSON.stringify(messages));
      });
      return "the imported string became a structured assistant text block";
    });

    await runScenario("[#20961] Context edits apply only on the branch where they were recorded", async env => {
      const path = restoredTranscript(env, [
        user("Original"), savedEdit("e1", "Edited"),
        { type: "custom", customType: "marker", parentId: "e1" },
      ]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        assertConversation(await conversation(rpc), [["user", "Original"]]);
        await sessionCommand(rpc, "fork", { entryId: "e2" });
        assertConversation(await conversation(rpc), [["user", "Edited"]]);
      });
      return "replay showed the original text on the sibling branch and the replacement on the edited branch";
    });

    await runScenario("[#20962] A self-referencing compaction keeps only its handoff and later messages", async env => {
      const path = restoredTranscript(env, [user("Discarded"), savedCompaction("Exact handoff", "e2"), user("After")]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const [, cut] = await savedRows(rpc);
        assert(cut.type === "compaction" && cut.firstKeptEntryId === cut.id, JSON.stringify(cut));
        assertConversation(await conversation(rpc), [["user", "[Compaction Summary]\nExact handoff"], ["user", "After"]]);
      });
      return "resume recognized the self-referencing boundary and excluded its preceding entry";
    });

    await runScenario("[#20963] A post-compaction edit replaces a retained pre-compaction message", async env => {
      const path = restoredTranscript(env, [
        user("Summarized"), user("Original retained"), savedCompaction("Summary", "e2"), savedEdit("e2", "Edited retained"),
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        assertConversation(await conversation(rpc), [["user", "[Compaction Summary]\nSummary"], ["user", "Edited retained"]]);
        assert(entryMessageText((await savedRows(rpc))[1]) === "Original retained", "the stored user entry changed");
      });
      return "replay applied the later edit across the retention boundary and preserved the original text on disk";
    });

    await runScenario("[#20965] Repeated retain-none compactions leave only the last handoff", async env => {
      const path = restoredTranscript(env, [
        user("Discarded"), savedCompaction("First handoff", "e2"),
        user("Also discarded"), savedCompaction("Second handoff", "e4", 50),
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const latest = (await savedRows(rpc)).at(-1);
        assert(latest?.type === "compaction" && latest.firstKeptEntryId === latest.id, JSON.stringify(latest));
        assertConversation(await conversation(rpc), [["user", "[Compaction Summary]\nSecond handoff"]]);
      });
      return "replay hid the older summary and both discarded entries";
    });

    await runScenario("[#21000] The compacted main branch and summarized sibling restore different histories", async env => {
      const path = restoredTranscript(env, [
        user("Start"), restoredAssistant("First answer"), user("Second question"), restoredAssistant("Second answer"),
        savedCompaction("Compacted history", "e3"), user("Third question"), restoredAssistant("Third answer"),
        { ...user("Wrong path"), parentId: "e3" }, restoredAssistant("Wrong answer"),
        { type: "branch_summary", parentId: "e3", fromId: "e9", summary: "Tried the wrong approach" },
        user("Better approach"),
      ]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        assertConversation(await conversation(rpc), [
          ["user", "Start"], ["assistant", "First answer"], ["user", "Second question"],
          ["user", "[Branch Summary]\nTried the wrong approach"], ["user", "Better approach"],
        ]);
        await sessionCommand(rpc, "fork", { entryId: "e7" });
        assertConversation(await conversation(rpc), [
          ["user", "[Compaction Summary]\nCompacted history"], ["user", "Second question"], ["assistant", "Second answer"],
          ["user", "Third question"], ["assistant", "Third answer"],
        ]);
      });
      return "switching the active leaf changed which summary and exact message sequence were replayed";
    });

    await runScenario("[#21004] An explicit in-memory session ID is available without a persisted path", async env => {
      await withStoreRpc(env, ["--no-session", "--session-id", "memory-session-id", "--session-dir", env.sessionsDir], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionId === "memory-session-id" && state.sessionFile === null, JSON.stringify(state));
      });
      assert(jsonlFiles(env).length === 0, "an in-memory session created a transcript");
      return "RPC reported the requested identity with no session file";
    });

    await runScenario("[#21010] A fresh in-memory session starts with its own UUIDv7", async env => {
      await withStoreRpc(env, ["--no-session"], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionId === "string" && uuidV7.test(state.sessionId) && state.sessionFile === null, JSON.stringify(state));
      });
      return "a bare in-memory launch returned a UUIDv7 immediately";
    });

    await runScenario("[#21012] Forking an in-memory session creates a new UUIDv7 without writing a file", async env => {
      mock.setTurns([{ text: "Answer" }]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        const original = (await sessionCommand(rpc, "get_state")).sessionId;
        await settledPrompt(rpc, "Original question");
        const [question] = await forkOptions(rpc);
        await sessionCommand(rpc, "fork", { entryId: question.entryId });
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionId === "string" && uuidV7.test(state.sessionId) &&
          state.sessionId !== original && state.sessionFile === null, JSON.stringify(state));
      });
      assert(jsonlFiles(env).length === 0, "in-memory forking created a session file");
      return "the branch received a distinct UUIDv7 while remaining in memory";
    });

    await runScenario("[#21057] A persisted branch preserves labels and their original timestamps", async env => {
      const path = restoredTranscript(env, [
        user("Question"), restoredAssistant("Answer"), label("e1", "Important"), label("e2", "Also important"),
      ]);
      const source = readSession(path);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await sessionCommand(rpc, "fork", { entryId: "e2" });
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && sessionFile !== path, JSON.stringify(sessionFile));
        const copiedLabels = readSession(sessionFile).entries.filter(row => row.type === "label");
        const labelFields = (rows: RpcRow[]) => rows.map(row => [row.targetId, row.label, row.timestamp]);
        assert(Bun.deepEquals(labelFields(copiedLabels), labelFields(source.entries.slice(2))), JSON.stringify(copiedLabels));
      });
      return "the fork reattached both on-path labels with the source timestamps";
    });

    await runScenario("[#21058] A fork rewires the child of a removed label to the original message", async env => {
      const path = restoredTranscript(env, [
        user("Question"), label("e1", "Checkpoint"), { type: "model_change", provider: "s9-oai", modelId: "mock-model" },
        user("Follow-up"),
      ]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await sessionCommand(rpc, "fork", { entryId: "e4" });
        const entries = await savedRows(rpc);
        const model = entries.find(row => row.id === "e3");
        assert(model?.type === "model_change" && model.parentId === "e1" &&
          entries.some(row => row.type === "label" && row.targetId === "e1" && row.label === "Checkpoint"), JSON.stringify(entries));
      });
      return "the model-change record linked directly to the question and the checkpoint was reattached separately";
    });

    await runScenario("[#21059] A fork keeps on-path labels and drops the excluded prompt's label", async env => {
      const path = restoredTranscript(env, [
        user("Question"), restoredAssistant("Answer"), user("Excluded follow-up"),
        label("e1", "First"), label("e2", "Second"), label("e3", "Third"),
      ]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await sessionCommand(rpc, "fork", { entryId: "e2" });
        const entries = await savedRows(rpc);
        const labels = entries.filter(row => row.type === "label").map(row => [row.targetId, row.label]);
        assert(Bun.deepEquals(labels, [["e1", "First"], ["e2", "Second"]]) && !entries.some(row => row.id === "e3"),
          JSON.stringify(entries));
      });
      return "only the labels for the retained question and answer came across to the fork";
    });

    await runScenario("[#21080] Live prompts link user and assistant entries through their assigned parent IDs", async env => {
      const path = restoredTranscript(env, []);
      mock.setTurns([{ text: "First answer" }, { text: "Second answer" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "First question");
        await settledPrompt(rpc, "Second question");
        const entries = await savedRows(rpc);
        const messages = entries.filter(row => ["user", "assistant"].includes(entryRole(row)));
        assert(Bun.deepEquals(messages.map(entryMessageText), ["First question", "First answer", "Second question", "Second answer"]),
          JSON.stringify(messages));
        assert(messages.every((row, index) => index === 0
          ? row.parentId === null || entries.some(parent => parent.id === row.parentId && entryRole(parent) === "system" && parent.parentId === null)
          : row.parentId === messages[index - 1].id), JSON.stringify(entries));
        assert(new Set(messages.map(row => row.id)).size === 4, JSON.stringify(messages));
      });
      return "each live message had a distinct ID and linked to the preceding message in the conversation";
    });

    for (const [title, command, fields, type, valueField, value, model] of [
      ["[#21081] A thinking change participates in the live session's parent chain",
        "set_thinking_level", { level: "high" }, "thinking_level_change", "thinkingLevel", "high", "reasoning-model"],
      ["[#21082] A model change participates in the live session's parent chain",
        "set_model", modelFields("alt-model"), "model_change", "modelId", "alt-model", "mock-model"],
    ] as const) {
      await runScenario(title, async env => {
        const path = restoredTranscript(env, [user("Existing question")]);
        mock.setTurns([{ text: "Next answer" }]);
        await withStoreRpc(env, ["--session", path, "--provider", "s9-oai", "--model", model], async rpc => {
          await sessionCommand(rpc, command, fields);
          await settledPrompt(rpc, "Next question");
          const entries = await savedRows(rpc);
          const change = entries.find(row => row.type === type && row[valueField] === value);
          const next = entries.find(row => entryMessageText(row) === "Next question");
          assert(change?.parentId === "e1" && next?.parentId === change.id &&
            (type !== "model_change" || change.provider === "s9-oai"), JSON.stringify(entries));
        });
        assert(mock.requests.length === 1 && (type === "model_change" ? mock.requests[0].body.model === value
          : mock.requests[0].body.reasoning_effort === value), JSON.stringify(mock.requests));
        return "the saved setting linked the original question to the next turn and reached the provider";
      });
    }

    await runScenario("[#21083] Manual compaction links its keep point, usage, and the next entry into the tree", async env => {
      const path = restoredTranscript(env, [
        user("First question"), restoredAssistant("First answer"), user("Kept question"), restoredAssistant("Kept answer"),
      ]);
      mock.setTurns([
        { text: "Summary", usage: { input: 10, output: 20, cacheRead: 30, total: 60 } },
        { text: "Continued" },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const compact = await sessionCommand(rpc, "compact", { keepTail: 2 });
        assert(typeof compact.tokensBefore === "number" && compact.tokensBefore > 0, JSON.stringify(compact));
        await settledPrompt(rpc, "Next question");
        const entries = await savedRows(rpc);
        const summary = compactions(entries).at(-1);
        const next = entries.find(row => entryMessageText(row) === "Next question");
        const usage = {
          input: 10, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 60,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        assert(summary?.parentId === "e4" && summary.firstKeptEntryId === "e3" && summary.summary === "Summary" &&
          summary.tokensBefore === compact.tokensBefore && Bun.deepEquals(summary.usage, usage) &&
          next?.parentId === summary.id, JSON.stringify({ summary, next }));
      });
      return "the live summary stored its measured usage and was the parent of the next question";
    });

    await runScenario("[#21093] Repeated branch changes create three children at the same assistant entry", async env => {
      const path = restoredTranscript(env, [user("Root"), restoredAssistant("Branch point")]);
      mock.setTurns([{ text: "A answer" }, { text: "B answer" }, { text: "C answer" }]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        for (const prompt of ["Branch A", "Branch B", "Branch C"]) {
          await sessionCommand(rpc, "fork", { entryId: "e2" });
          await settledPrompt(rpc, prompt);
        }
        const [root] = await sessionTree(rpc);
        const point = root?.children.find(node => node.entry.id === "e2");
        assert(point && Bun.deepEquals(point.children.map(node => entryMessageText(node.entry)), ["Branch A", "Branch B", "Branch C"]),
          JSON.stringify(root));
      });
      assert(mock.requests.length === 3 && mock.requests.every((request, index) =>
        Bun.deepEquals(requestUserTexts(request), ["Root", `Branch ${"ABC"[index]}`])),
        JSON.stringify(mock.requests.map(requestUserTexts)));
      return "the live tree kept three sibling prompts and each provider request saw only its own branch";
    });

    await runScenario("[#21094] Restoring a deeply branched session preserves both levels of sibling nodes", async env => {
      const path = restoredTranscript(env, [
        user("Root"), restoredAssistant("Shared answer"), user("Main path"), restoredAssistant("Main answer"),
        { ...user("Side path"), parentId: "e2" }, restoredAssistant("Side answer"),
        { ...user("Nested branch"), parentId: "e5" },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const [root] = await sessionTree(rpc);
        const shared = root?.children[0];
        const [main, side] = shared?.children ?? [];
        assert(root?.entry.id === "e1" && shared?.entry.id === "e2" &&
          Bun.deepEquals(shared.children.map(node => node.entry.id), ["e3", "e5"]) &&
          Bun.deepEquals(main.children.map(node => node.entry.id), ["e4"]) &&
          Bun.deepEquals(side.children.map(node => node.entry.id), ["e6", "e7"]), JSON.stringify(root));
      });
      return "RPC reconstructed the main and side branches and the two children of the side branch";
    });

    await runScenario("[#21095] Selecting an earlier assistant moves the active pointer without dropping its descendants", async env => {
      const path = restoredTranscript(env, [
        user("First question"), restoredAssistant("First answer"), user("Later question"), restoredAssistant("Later answer"),
      ]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        const before = await sessionCommand(rpc, "get_entries");
        await sessionCommand(rpc, "fork", { entryId: "e2" });
        const after = await sessionCommand(rpc, "get_entries");
        assert(before.leafId === "e4" && after.leafId === "e2" && Bun.deepEquals(before.entries, after.entries),
          JSON.stringify({ before, after }));
        assertConversation(await conversation(rpc), [["user", "First question"], ["assistant", "First answer"]]);
      });
      return "the live leaf and projected conversation moved back two entries while the full tree remained available";
    });

    await runScenario("[#21107] Forking an assistant on a sibling branch copies only its ancestry", async env => {
      const path = restoredTranscript(env, [
        user("Root question"), restoredAssistant("Root answer"), user("Abandoned branch"),
        { ...user("Selected branch"), parentId: "e2" }, restoredAssistant("Selected answer"),
      ]);
      const source = readSession(path);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await sessionCommand(rpc, "fork", { entryId: "e5" });
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && sessionFile !== path, JSON.stringify(sessionFile));
        const forked = readSession(sessionFile);
        assert(forked.header.parentSession === path && Bun.deepEquals(
          forked.entries.map(row => [row.id, row.parentId]), [["e1", null], ["e2", "e1"], ["e4", "e2"], ["e5", "e4"]],
        ), forked.raw);
      });
      assert(readSession(path).raw === source.raw, "forking changed the original branches");
      return "the fork persisted the selected path in order and left the sibling in the source";
    });

    await runScenario("[#21109] Tool, compaction, and branch summary usage survive reopening the same transcript", async env => {
      const usage = {
        input: 10, output: 20, cacheRead: 30, cacheWrite: 40, totalTokens: 100,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
      };
      const path = restoredTranscript(env, [
        user("Question"), restoredAssistant("Answer"),
        { type: "message", message: {
          role: "toolResult", toolCallId: "call-1", toolName: "nested-model", timestamp: 3, isError: false,
          content: [{ type: "text", text: "Result" }], usage,
        } },
        { ...savedCompaction("Summary", "e1"), usage },
        { type: "branch_summary", parentId: "e1", fromId: "e4", summary: "Branch summary", usage },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const entries = await savedRows(rpc);
        assert(Bun.deepEquals(entries.slice(2).map(row => [
          row.id, row.type === "message" ? (row.message as RpcRow).usage : row.usage,
        ]), [["e3", usage], ["e4", usage], ["e5", usage]]), JSON.stringify(entries));
      });
      return "all three record types retained their full token counts and cost fields on live reload";
    });

    await runScenario("[#21548] A custom session directory survives session replacement and forking", async env => {
      const path = restoredTranscript(env, [user("Question"), restoredAssistant("Answer")]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        assert((await sessionCommand(rpc, "get_state")).sessionFile === path, "the original transcript did not open");
        await sessionCommand(rpc, "new_session");
        const fresh = (await sessionCommand(rpc, "get_state")).sessionFile;
        assert(typeof fresh === "string" && dirname(fresh) === env.sessionsDir && !existsSync(fresh), JSON.stringify(fresh));
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        await sessionCommand(rpc, "fork", { entryId: "e2" });
        const forked = (await sessionCommand(rpc, "get_state")).sessionFile;
        assert(typeof forked === "string" && forked !== path && dirname(forked) === env.sessionsDir &&
          readSession(forked).header.parentSession === path, JSON.stringify(forked));
      });
      return "switching, starting fresh, and forking all retained the configured storage directory";
    });

    await runScenario("[#21555] Forking the current leaf refuses a transcript whose first turn has yet to be flushed", async env => {
      await withStoreRpc(env, ["--session-dir", env.sessionsDir], async rpc => {
        await sessionCommand(rpc, "set_model", modelFields("mock-model"));
        const state = await sessionCommand(rpc, "get_state");
        const { leafId } = await sessionCommand(rpc, "get_entries");
        assert(typeof state.sessionFile === "string" && !existsSync(state.sessionFile) && typeof leafId === "string",
          JSON.stringify({ state, leafId }));
        rpc.send({ id: "unflushed-fork", type: "fork", entryId: leafId });
        const response = await rpc.waitForResponse("unflushed-fork");
        assert(response.success === false &&
          response.error === "This session has not been saved yet. Send a message before cloning or forking it.", JSON.stringify(response));
        assert((await sessionCommand(rpc, "get_state")).sessionId === state.sessionId, "a failed fork replaced the live session");
      });
      assert(jsonlFiles(env).length === 0, "forking created a transcript anyway");
      return "the fork emitted the actionable unflushed-session error and retained the original session";
    });

    // Live E2E Batch 12: session-manager contracts exposed by the compiled CLI.
    async function restoredRpc<T>(env: IsolatedEnv, entries: RpcRow[], fn: (rpc: RpcClient) => Promise<T>) {
      return withStoreRpc(env, ["--session", restoredTranscript(env, entries)], fn);
    }

    const summaryMessage = (summary: string) => ["user", `[Compaction Summary]\n${summary}`];
    const thinkingChange = (thinkingLevel: string) => ({ type: "thinking_level_change", thinkingLevel });

    async function assertStateModel(rpc: RpcClient, id: string, thinking: string) {
      const state = await sessionCommand(rpc, "get_state");
      const model = state.model as RpcRow;
      assert(model?.provider === "s9-oai" && model?.id === id && state.thinkingLevel === thinking, JSON.stringify(state));
    }

    async function rejectedSessionCommand(rpc: RpcClient, type: string, fields: RpcRow, error: RegExp) {
      rpc.send({ id: type, type, ...fields });
      const response = await rpc.waitForResponse(type);
      assert(response.success === false && error.test(String(response.error)), JSON.stringify(response));
    }

    await runScenario("[#19401] Resume replays every turn when there is no compaction", async env => {
      await restoredRpc(env, [user("First"), restoredAssistant("One"), user("Second"), restoredAssistant("Two")], async rpc => {
        assertConversation(await conversation(rpc), [
          ["user", "First"], ["assistant", "One"], ["user", "Second"], ["assistant", "Two"],
        ]);
        await assertStateModel(rpc, "mock-model", "off");
      });
      return "resume returned all four messages with the recorded model and default thinking";
    });

    await runScenario("[#19402] A single compaction prepends its handoff to the retained and later turns", async env => {
      await restoredRpc(env, [
        user("First"), restoredAssistant("One"), user("Second"), restoredAssistant("Two"),
        savedCompaction("Summary of earlier turns", "e3"), user("Third"), restoredAssistant("Three"),
      ], async rpc => {
        assertConversation(await conversation(rpc), [
          summaryMessage("Summary of earlier turns"), ["user", "Second"], ["assistant", "Two"],
          ["user", "Third"], ["assistant", "Three"],
        ]);
      });
      return "the projected conversation contains the handoff and the two expected turns";
    });

    await runScenario("[#19403] The latest of two compactions supplies the handoff and keep point", async env => {
      await restoredRpc(env, [
        user("First"), restoredAssistant("One"), savedCompaction("First summary", "e1"),
        user("Second"), restoredAssistant("Two"), user("Third"), restoredAssistant("Three"),
        savedCompaction("Second summary", "e6"), user("Fourth"), restoredAssistant("Four"),
      ], async rpc => {
        assertConversation(await conversation(rpc), [
          summaryMessage("Second summary"), ["user", "Third"], ["assistant", "Three"],
          ["user", "Fourth"], ["assistant", "Four"],
        ]);
      });
      return "only the second handoff and turns from its keep point were replayed";
    });

    await runScenario("[#19404] A compaction that keeps from the root retains both turns", async env => {
      await restoredRpc(env, [
        user("First"), restoredAssistant("One"), savedCompaction("First summary", "e1"),
        user("Second"), restoredAssistant("Two"),
      ], async rpc => {
        assertConversation(await conversation(rpc), [
          summaryMessage("First summary"), ["user", "First"], ["assistant", "One"],
          ["user", "Second"], ["assistant", "Two"],
        ]);
      });
      return "the summary appeared before all four messages";
    });

    await runScenario("[#20998] Navigating to either assistant leaf projects only that branch", async env => {
      const path = restoredTranscript(env, [
        user("Start"), restoredAssistant("Shared answer"), restoredAssistant("Branch A"),
        { ...restoredAssistant("Branch B"), parentId: "e2" },
      ]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        for (const [leaf, text] of [["e3", "Branch A"], ["e4", "Branch B"]]) {
          await sessionCommand(rpc, "fork", { entryId: leaf });
          assertConversation(await conversation(rpc), [["user", "Start"], ["assistant", "Shared answer"], ["assistant", text]]);
        }
      });
      return "both projections shared the root and included exactly the selected continuation";
    });

    await runScenario("[#20957] An omitted tool exchange remains in the saved transcript", async env => {
      const answer = restoredAssistant("");
      const call = { type: "toolCall", id: "call-read", name: "read", arguments: { path: "notes.txt" } };
      const result = { role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 3, isError: false,
        content: [{ type: "text", text: "Original result" }] };
      await restoredRpc(env, [
        user("Read notes"), { ...answer, message: { ...answer.message, content: [call], stopReason: "toolUse" } },
        { type: "message", message: result }, savedEdit("e2", null), savedEdit("e3", null),
      ], async rpc => {
        assertConversation(await conversation(rpc), [["user", "Read notes"]]);
        const messages = (await savedRows(rpc)).filter(row => row.type === "message");
        assert(messages.length === 3 && Bun.deepEquals(messages[2].message, result), JSON.stringify(messages));
      });
      return "both tool messages remained on record while only the original question reached model context";
    });

    await runScenario("[#21030] Continue ignores a JSONL file with no session header", async env => {
      const junk = fixture(env.sessionsDir, "invalid.jsonl", '{"type":"message"}\n');
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--continue"], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionFile === "string" && state.sessionFile !== junk && !existsSync(state.sessionFile),
          JSON.stringify(state));
        assertConversation(await conversation(rpc), []);
      });
      assert(readFileSync(junk, "utf8") === '{"type":"message"}\n', "continue changed the invalid candidate");
      return "continue opened an unsaved empty session and left the unrelated JSONL intact";
    });

    await runScenario("[#21032] Continue chooses the most recently modified session header", async env => {
      const old = restoredTranscript(env, []);
      const newer = fixture(env.sessionsDir, "newer.jsonl", JSON.stringify({ ...readSession(old).header, id: "newer" }) + "\n");
      utimesSync(old, 1_000, 1_000);
      utimesSync(newer, 2_000, 2_000);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--continue"], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionId === "newer" && state.sessionFile === newer, JSON.stringify(state));
      });
      return "two header-only transcripts were ordered by file modification time";
    });

    await runScenario("[#21085] Live changes advance the leaf from empty through a turn and a thinking update", async env => {
      const gate = makeGate();
      mock.setTurns([{ text: "Answer", hold: gate.hold }]);
      const path = restoredTranscript(env, []);
      await withStoreRpc(env, ["--session", path, "--model", "reasoning-model", "--provider", "s9-oai"], async rpc => {
        assert((await sessionCommand(rpc, "get_entries")).leafId === null, "empty session already has a leaf");
        try {
          await sessionCommand(rpc, "prompt", { message: "Question" });
          await waitUntil(() => mock.requests.length === 1, 5_000, "held answer");
          const sent = readSession(path).entries.at(-1);
          assert(sent && entryRole(sent) === "user" && entryMessageText(sent) === "Question", JSON.stringify(sent));
        } finally {
          gate.release();
        }
        await rpc.waitFor(e => e.type === "agent_settled", "answer settlement");
        const answered = await sessionCommand(rpc, "get_entries");
        const reply = (answered.entries as RpcRow[]).at(-1);
        assert(reply && entryMessageText(reply) === "Answer" && answered.leafId === reply.id, JSON.stringify(answered));
        await sessionCommand(rpc, "set_thinking_level", { level: "high" });
        const changed = await sessionCommand(rpc, "get_entries");
        const update = (changed.entries as RpcRow[]).at(-1);
        assert(update?.type === "thinking_level_change" && update.thinkingLevel === "high" &&
          update.parentId === reply.id && changed.leafId === update.id, JSON.stringify(changed));
      });
      return "the pending user, settled assistant, and thinking record advanced the live transcript in order";
    });

    await runScenario("[#21086] An empty persisted transcript projects an empty branch", async env => {
      await restoredRpc(env, [], async rpc => {
        assertConversation(await conversation(rpc), []);
        assert((await savedRows(rpc)).length === 0, "empty transcript returned entries");
      });
      return "the branch contains no records or messages";
    });

    await runScenario("[#21087] A one-node transcript exposes a one-entry active path", async env => {
      await restoredRpc(env, [user("Hello")], async rpc => {
        const branch = await forkOptions(rpc);
        assert(Bun.deepEquals(branch.map(row => [row.entryId, row.text]), [["e1", "Hello"]]), JSON.stringify(branch));
        assertConversation(await conversation(rpc), [["user", "Hello"]]);
      });
      return "both the fork picker and replay resolve to the only user entry";
    });

    await runScenario("[#21088] A persisted fork copies the complete root-to-leaf path including settings", async env => {
      const path = restoredTranscript(env, [user("First"), restoredAssistant("Answer"), thinkingChange("high"), restoredAssistant("End")]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await sessionCommand(rpc, "fork", { entryId: "e4" });
        const data = await sessionCommand(rpc, "get_entries");
        assert(data.leafId === "e4" && Bun.deepEquals((data.entries as RpcRow[]).map(row => row.id),
          ["e1", "e2", "e3", "e4"]), JSON.stringify(data));
      });
      return "the complete copied path includes the intervening thinking entry";
    });

    await runScenario("[#21089] Forking at a specified assistant returns exactly its root path", async env => {
      const path = restoredTranscript(env, [user("First"), restoredAssistant("Answer"), user("Later"), restoredAssistant("End")]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await sessionCommand(rpc, "fork", { entryId: "e2" });
        const data = await sessionCommand(rpc, "get_entries");
        assert(data.leafId === "e2" && Bun.deepEquals((data.entries as RpcRow[]).map(row => row.id),
          ["e1", "e2"]), JSON.stringify(data));
      });
      return "the copied branch stops at the specified assistant and contains its root";
    });

    await runScenario("[#21090] An empty session reports an empty tree", async env => {
      await restoredRpc(env, [], async rpc => {
        const tree = await sessionTree(rpc);
        assert(Bun.deepEquals(tree, []), JSON.stringify(tree));
      });
      return "RPC reports an empty array for the empty tree";
    });

    await runScenario("[#21091] A linear tree has one root and precisely two successive children", async env => {
      await restoredRpc(env, [user("Root"), restoredAssistant("Answer"), user("End")], async rpc => {
        const roots = await sessionTree(rpc);
        const shape = (nodes: SessionTreeNode[]): unknown[] => nodes.map(node => [node.entry.id, shape(node.children)]);
        assert(Bun.deepEquals(shape(roots), [["e1", [["e2", [["e3", []]]]]]]), JSON.stringify(roots));
      });
      return "the exact tree structure contains one linear ancestry chain";
    });

    async function withLiveBranch<T>(env: IsolatedEnv, fn: (rpc: RpcClient, branchPoint: RpcRow, original: RpcRow) => Promise<T>) {
      mock.setTurns([{ text: "Shared answer" }, { text: "First branch answer" }, { text: "Second branch answer" }]);
      const path = restoredTranscript(env, []);
      await withStoreRpc(env, [...noTools(), "--session", path], async rpc => {
        await settledPrompt(rpc, "Root");
        await settledPrompt(rpc, "First branch");
      });
      return withStoreRpc(env, [...noTools(), "--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        const entries = await savedRows(rpc);
        const branchPoint = entries.find(row => entryMessageText(row) === "Shared answer");
        const original = entries.find(row => entryMessageText(row) === "First branch");
        assert(branchPoint && original && original.parentId === branchPoint.id, JSON.stringify(entries));
        await sessionCommand(rpc, "fork", { entryId: branchPoint.id });
        return fn(rpc, branchPoint, original);
      });
    }

    await runScenario("[#21092] Appending after a branch switch adds a second child to the branch point", async env => {
      await withLiveBranch(env, async (rpc, branchPoint, original) => {
        await settledPrompt(rpc, "Second branch");
        const roots = await sessionTree(rpc);
        const findNode = (nodes: SessionTreeNode[]): SessionTreeNode | undefined => {
          for (const node of nodes) {
            if (node.entry.id === branchPoint.id) return node;
            const child = findNode(node.children);
            if (child) return child;
          }
        };
        const shared = findNode(roots);
        assert(roots.length === 1 && shared?.children[0]?.entry.id === original.id &&
          Bun.deepEquals(shared.children.map(node => entryMessageText(node.entry)), ["First branch", "Second branch"]),
          JSON.stringify(shared));
      });
      return "the two branch prompts were siblings under the shared answer";
    });

    await runScenario("[#21096] Branch selection rejects an unknown target and preserves the active leaf", async env => {
      const path = restoredTranscript(env, [user("Root"), restoredAssistant("Current leaf")]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        await rejectedSessionCommand(rpc, "fork", { entryId: "nonexistent" }, /invalid entry id/i);
        assert((await sessionCommand(rpc, "get_entries")).leafId === "e2", "failed selection moved the leaf");
      });
      return "selection returned an invalid-entry error and the previous leaf remained active";
    });

    await runScenario("[#21097] A new turn links directly to the selected branch point", async env => {
      await withLiveBranch(env, async (rpc, branchPoint, original) => {
        await settledPrompt(rpc, "New sibling");
        const entries = await savedRows(rpc);
        const sibling = entries.find(row => entryMessageText(row) === "New sibling");
        assert(sibling?.parentId === branchPoint.id && original.parentId === branchPoint.id &&
          sibling?.id !== original.id, JSON.stringify({ branchPoint, sibling, original }));
      });
      return "the new user entry and the former leaf point to the same parent";
    });

    await runScenario("[#21100] A header-only session has no current leaf", async env => {
      await restoredRpc(env, [], async rpc => {
        const tree = await sessionCommand(rpc, "get_tree");
        assert(tree.leafId === null && Bun.deepEquals(tree.tree, []), JSON.stringify(tree));
      });
      return "the public tree response reports no leaf for a header-only transcript";
    });

    await runScenario("[#21101] A restored assistant appears as the current leaf", async env => {
      await restoredRpc(env, [user("Question"), restoredAssistant("Answer")], async rpc => {
        const data = await sessionCommand(rpc, "get_entries");
        const leaf = (data.entries as RpcRow[]).find(row => row.id === data.leafId);
        assert(data.leafId === "e2" && leaf && entryRole(leaf) === "assistant" && entryMessageText(leaf) === "Answer",
          JSON.stringify(data));
      });
      return "the reported leaf resolves to the latest assistant entry";
    });

    await runScenario("[#21105] Persisted fork rejects an unknown ID without creating a transcript", async env => {
      const path = restoredTranscript(env, [user("Root")]);
      const original = readSession(path).raw;
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await rejectedSessionCommand(rpc, "fork", { entryId: "nonexistent" }, /invalid entry id/i);
        assert((await sessionCommand(rpc, "get_state")).sessionFile === path, "fork replaced the original session");
      });
      assert(Bun.deepEquals(jsonlFiles(env), [path]) && readSession(path).raw === original, "failed fork changed persisted sessions");
      return "the invalid fork left the original transcript as the only session file";
    });

    const toolResult = (text: string, usage?: RpcRow) => ({ type: "message", message: {
      role: "toolResult", toolCallId: "summary-read", toolName: "read", timestamp: 3, isError: false,
      content: [{ type: "text", text }], ...(usage && { usage }),
    } });

    function historyWithTool(text: string) {
      const answer = restoredAssistant("");
      return [
        user("Read a file"),
        { ...answer, message: { ...answer.message, stopReason: "toolUse", content: [
          { type: "toolCall", id: "summary-read", name: "read", arguments: { path: "notes.txt" } },
        ] } },
        toolResult(text),
      ];
    }

    async function compactHistory(env: IsolatedEnv, history: RpcRow[], turn: MockTurn = { text: "History summary" }, args: string[] = []) {
      const path = restoredTranscript(env, [...history, user("Retain this"), restoredAssistant("Latest answer")]);
      mock.setTurns([turn]);
      const response = await withStoreRpc(env, ["--session", path, ...args], rpc => sessionCommand(rpc, "compact", { keepTail: 2 }));
      const entry = compactions(readSession(path).entries).at(-1);
      assert(mock.requests.length === 1 && entry && entry.summary === response.summary && entry.firstKeptEntryId === `e${history.length + 1}`,
        JSON.stringify({ response, entry, requests: mock.requests.length }));
      const request = mock.requests[0];
      return { response, entry, request, prompt: requestUserTexts(request).join("\n") };
    }

    await runScenario("[#19366] Compaction truncates a long tool result at two thousand characters", async env => {
      const { prompt } = await compactHistory(env, historyWithTool("x".repeat(5000)));
      assert(prompt.includes(`[Tool result]: ${"x".repeat(2000)}\n\n[... 3000 more characters truncated]`) &&
        !prompt.includes("x".repeat(2001)), prompt.slice(-850));
      return "the provider received the exact retained prefix and omitted-character count";
    });

    await runScenario("[#19367] Compaction serializes a short tool result in full", async env => {
      const text = "x".repeat(1500);
      const { prompt } = await compactHistory(env, historyWithTool(text));
      assert(prompt.split("\n").includes(`[Tool result]: ${text}`) && !prompt.includes("truncated"), prompt.slice(-850));
      return "the complete short result appeared as one tool-result line";
    });

    await runScenario("[#19368] Compaction serializes long user and assistant messages in full", async env => {
      const question = "y".repeat(5000);
      const answer = "z".repeat(5000);
      const { prompt } = await compactHistory(env, [user(question), restoredAssistant(answer)]);
      assert(prompt.includes(`User: ${question}`) && prompt.includes(`[Assistant]: ${answer}`) &&
        !prompt.includes("characters truncated"), JSON.stringify({
          questionLength: prompt.match(/y+/g)?.reduce((length, text) => Math.max(length, text.length), 0),
          answerLength: prompt.match(/z+/g)?.reduce((length, text) => Math.max(length, text.length), 0),
          userLabel: prompt.includes("User: "), assistantLabel: prompt.includes("[Assistant]: "),
        }));
      return "neither 5,000-character conversational message was shortened";
    });

    await runScenario("[#19369] Compaction serializes the reply and tool call while omitting thinking", async env => {
      const answer = restoredAssistant("Visible reply");
      const { prompt } = await compactHistory(env, [user("Question"), {
        ...answer, message: { ...answer.message, stopReason: "toolUse", content: [
          { type: "thinking", thinking: "HIDDEN_THINKING_FIXTURE" },
          ...answer.message.content,
          { type: "toolCall", id: "read-call", name: "read", arguments: { path: "a.ts" } },
        ] },
      }]);
      assert(prompt.includes('[Assistant]: Visible reply\n\n[Assistant tool calls]: read(path="a.ts")') &&
        !prompt.includes("HIDDEN_THINKING_FIXTURE"), prompt);
      return "the summarizer received the exact visible reply and serialized tool call";
    });

    const compactedTurn = () => [user("Earlier question"), restoredAssistant("Earlier answer")];

    await runScenario("[#19370] Compaction sends the selected reasoning effort and persists summary usage", async env => {
      const { response, entry, request } = await compactHistory(env, compactedTurn(), {
        text: "## Goal\nTest summary", usage: { input: 10, output: 20, cacheRead: 30, total: 60 },
      }, ["--provider", "s9-oai", "--model", "reasoning-model", "--thinking", "medium"]);
      assert(response.summary === "## Goal\nTest summary" && Bun.deepEquals(entry.usage, {
        input: 10, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 60,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      }) && request.body.reasoning_effort === "medium" && request.headers.authorization === "Bearer sk-s9-key",
        JSON.stringify({ response, entry, request }));
      return "the summary request used medium reasoning and the result kept its exact text and measured usage";
    });

    await runScenario("[#19371] Manual compaction preserves the summary text verbatim", async env => {
      const text = "## Goal\nTest summary";
      const { response, entry } = await compactHistory(env, compactedTurn(), { text });
      assert(response.summary === text && entry.summary === text, JSON.stringify({ response, entry }));
      return "the RPC result and stored summary both match the provider string exactly";
    });

    async function rejectSummary(env: IsolatedEnv, turn: MockTurn, error: RegExp) {
      const path = restoredTranscript(env, [...compactedTurn(), user("Keep"), restoredAssistant("Recent")]);
      mock.setTurns([turn]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await rejectedSessionCommand(rpc, "compact", { keepTail: 2 }, error);
        const entries = await sessionCommand(rpc, "get_entries");
        assert(entries.leafId === "e4" && compactions(entries.entries as RpcRow[]).length === 0,
          JSON.stringify(entries));
      });
      assert(mock.requests.length === 1 && compactions(readSession(path).entries).length === 0,
        "the rejected summary did not make exactly one provider request or changed the file");
    }

    const summaryToolCall = { toolCalls: [{ id: "summary-call", name: "read", arguments: { path: "unused.txt" } }] };

    await runScenario("[#19376] History compaction rejects a summarizer tool call", async env => {
      await rejectSummary(env, summaryToolCall, /Summarization attempted to call a tool/);
      return "the provider tool call produced the history-summary error and no compaction record";
    });

    await runScenario("[#19378] History compaction rejects a length-limited summary", async env => {
      await rejectSummary(env, { text: "Partial history", finishReason: "length" }, /generation hit the token cap/);
      return "the token-cap error left the saved history unchanged";
    });

    await runScenario("[#19380] Compaction omits reasoning when a capable model has thinking off", async env => {
      const { request } = await compactHistory(env, compactedTurn(), { text: "Summary" },
        ["--provider", "s9-oai", "--model", "reasoning-model", "--thinking", "off"]);
      assert(request.body.model === "reasoning-model" && !("reasoning_effort" in request.body) &&
        request.headers.authorization === "Bearer sk-s9-key", JSON.stringify(request));
      return "the capable model received an authenticated summary request without reasoning effort";
    });

    await runScenario("[#19381] Compaction omits reasoning for a model without thinking support", async env => {
      const { request } = await compactHistory(env, compactedTurn(), { text: "Summary" },
        ["--provider", "s9-oai", "--model", "mock-model", "--thinking", "medium"]);
      assert(request.body.model === "mock-model" && !("reasoning_effort" in request.body) &&
        request.headers.authorization === "Bearer sk-s9-key", JSON.stringify(request));
      return "the non-reasoning model received an authenticated summary request without reasoning effort";
    });

    async function restoredContextTokens(env: IsolatedEnv, entries: RpcRow[]) {
      return restoredRpc(env, entries, async rpc => {
        const stats = await sessionCommand(rpc, "get_session_stats");
        return (stats.contextUsage as RpcRow).tokens;
      });
    }

    function answerWithUsage(text: string, input: number, output: number, cacheRead: number, cacheWrite: number, cost = 0) {
      const answer = restoredAssistant(text);
      return { ...answer, message: { ...answer.message, usage: {
        input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
      } } };
    }

    await runScenario("[#19385] Context totals sum input, output, cache reads, and cache writes", async env => {
      const tokens = await restoredContextTokens(env, [user("Question"), answerWithUsage("Answer", 1000, 500, 200, 100)]);
      assert(tokens === 1800, `context tokens: ${tokens}`);
      return "the live context total is exactly 1,800 tokens";
    });

    await runScenario("[#19386] Session totals preserve all-zero assistant usage", async env => {
      await restoredRpc(env, [answerWithUsage("", 0, 0, 0, 0)], async rpc => {
        const stats = await sessionCommand(rpc, "get_session_stats");
        assert(Bun.deepEquals(stats.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }),
          JSON.stringify(stats));
      });
      return "every usage field, including the combined total, is zero";
    });

    await runScenario("[#19387] Context usage is anchored by the most recent successful assistant", async env => {
      const tokens = await restoredContextTokens(env, [
        user("Hello"), restoredAssistant("Hi", 100, 50), user("How are you?"), restoredAssistant("Good", 200, 100),
      ]);
      assert(tokens === 300, `context tokens: ${tokens}`);
      return "the context total uses the latest 200 input and 100 output tokens";
    });

    await runScenario("[#19388] Context usage ignores the billed counts of an aborted assistant", async env => {
      const aborted = restoredAssistant("Aborted", 300, 150);
      const tokens = await restoredContextTokens(env, [
        user("Hello"), restoredAssistant("Hi", 100, 50), user("How are you?"),
        { ...aborted, message: { ...aborted.message, stopReason: "aborted" } },
      ]);
      assert(typeof tokens === "number" && tokens >= 150 && tokens < 200, `context tokens: ${tokens}`);
      return "the prior 150-token response anchors the estimate instead of the aborted response's 450 tokens";
    });

    await runScenario("[#19389] A zero-usage assistant does not replace the previous context anchor", async env => {
      const tokens = await restoredContextTokens(env, [
        user("Hello"), restoredAssistant("Hi", 100, 50), user("continue"), restoredAssistant("Partial", 0, 0),
      ]);
      assert(typeof tokens === "number" && tokens > 150 && tokens < 200, `context tokens: ${tokens}`);
      return "the prior 150-token response remains the anchor after the zero-usage reply";
    });

    await runScenario("[#19391] Context estimation adds trailing message tokens to the last recorded usage", async env => {
      const prefix = [user("Hello"), restoredAssistant("Hi", 100, 50)];
      const trailing = [user("continue"), restoredAssistant("Partial thinking", 0, 0)];
      const anchor = await restoredContextTokens(env, prefix);
      const suffix = await restoredContextTokens(env, trailing);
      const combined = await restoredContextTokens(env, [...prefix, ...trailing]);
      assert(anchor === 150 && typeof suffix === "number" && suffix > 0 && combined === anchor + suffix,
        JSON.stringify({ anchor, suffix, combined }));
      return "the live estimate is the measured 150-token anchor plus the independently observed trailing estimate";
    });

    await runScenario("[#20966] Removing old input invalidates the pre-edit context usage anchor", async env => {
      const entries = [user("discarded input ".repeat(2000)), restoredAssistant("Small answer", 10_000, 1), savedEdit("e1", null)];
      const edited = await restoredContextTokens(env, entries);
      const omitted = await restoredContextTokens(env, [...entries, savedEdit("e2", null)]);
      assert(typeof edited === "number" && edited > 0 && edited < 100 && omitted === 0, JSON.stringify({ edited, omitted }));
      return "the estimate dropped below 100 after removing the input and reached zero after removing its answer";
    });

    await runScenario("[#20967] Assistant usage measured after a context edit is the new anchor", async env => {
      const tokens = await restoredContextTokens(env, [
        user("Original"), savedEdit("e1", "Edited"), restoredAssistant("Answer", 4000, 100), user("next"),
      ]);
      assert(tokens === 4101, `context tokens: ${tokens}`);
      return "the estimate combines 4,100 measured tokens and one trailing token";
    });

    await runScenario("[#20969] Edited context estimates include the effective system prompt and tool declaration", async env => {
      const history = [user("Ask"), restoredAssistant("Done"), savedEdit("e1", "Ask")];
      const system = { type: "message", message: {
        role: "system", content: "system prompt ".repeat(3000), timestamp: 1,
        toolsAdded: [{ name: "example", description: "tool declaration ".repeat(100),
          parameters: { type: "object", properties: {} } }],
      } };
      const withSystem = await restoredContextTokens(env, [system, ...history.slice(0, 2), savedEdit("e2", "Ask")]);
      const withoutSystem = await restoredContextTokens(env, history);
      assert(typeof withSystem === "number" && withSystem > 10_000 &&
        typeof withoutSystem === "number" && withoutSystem < 100, JSON.stringify({ withSystem, withoutSystem }));
      return "the edited estimate included the large system and tool context after measured usage was invalidated";
    });

    await runScenario("[#20974] Compaction excludes the omitted message from the summary request", async env => {
      const { prompt } = await compactHistory(env, [
        user("OMIT-ME ".repeat(100)), restoredAssistant("Old answer ".repeat(100)), savedEdit("e1", null),
      ]);
      assert(prompt.includes("Old answer ") && !prompt.includes("OMIT-ME"), prompt.slice(-850));
      return "the summarizer received the retained answer while the omitted input stayed out";
    });

    await runScenario("[#19029] Session statistics include the complete usage and cost of a tool result", async env => {
      const usage = {
        input: 10, output: 20, cacheRead: 30, cacheWrite: 40, totalTokens: 100,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
      };
      await restoredRpc(env, [toolResult("Output", usage)], async rpc => {
        const stats = await sessionCommand(rpc, "get_session_stats");
        assert(Bun.deepEquals(stats.tokens, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 }) &&
          stats.cost === 1, JSON.stringify(stats));
      });
      return "all four usage categories and the exact cost reached RPC statistics";
    });

    await runScenario("[#19030] Session statistics group tools and summaries separately from model usage", async env => {
      const usage = (total: number) => ({ input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } });
      await restoredRpc(env, [
        user("Hello"), answerWithUsage("Response", 100, 0, 0, 0, 0.5), toolResult("Result", usage(1)),
        { ...savedCompaction("Summary", "e1"), usage: usage(2) },
        { type: "branch_summary", parentId: null, fromId: "e4", summary: "Branch summary", usage: usage(3) },
      ], async rpc => {
        const stats = await sessionCommand(rpc, "get_session_stats");
        assert(Bun.deepEquals(stats.usageBreakdown, [
          { key: "Tools/summaries", cost: 6, tokens: 300 }, { key: "s9-oai/mock-model", cost: 0.5, tokens: 100 },
        ]), JSON.stringify(stats));
      });
      return "the reported cost groups exactly match model-attributed and tool/summary usage";
    });

    await runScenario("[#19031] A post-compaction zero-usage reply keeps context usage available", async env => {
      const tokens = await restoredContextTokens(env, [
        user("First"), restoredAssistant("One", 180_000, 0), user("Second"), restoredAssistant("Two", 195_000, 0),
        savedCompaction("Summary", "e3", 195_000), user("Third"), restoredAssistant("Three", 25_000, 0),
        user("Continue"), restoredAssistant("Partial", 0, 0),
      ]);
      assert(typeof tokens === "number" && tokens > 25_000 && tokens < 26_000, `context tokens: ${tokens}`);
      return "the estimate uses the last non-zero post-compaction usage plus the trailing conversation";
    });

    async function exportRestoredHtml(env: IsolatedEnv, entries: RpcRow[]) {
      const outputPath = join(env.root, "batch-12.html");
      await restoredRpc(env, entries, async rpc => {
        const exported = await sessionCommand(rpc, "export_html", { outputPath });
        assert(exported.path === outputPath, JSON.stringify(exported));
      });
      return readFileSync(outputPath, "utf8").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
    }

    const systemInstruction = (content: string, fields: RpcRow = {}) => ({ type: "message", message: {
      role: "system", content, timestamp: 1, ...fields,
    } });

    await runScenario("[#19547] HTML export renders emphasis adjacent to CJK punctuation", async env => {
      const examples = [
        ["**这是测试。**后面", "<strong>这是测试。</strong>后面"],
        ["**一句话说清：**一台机器", "<strong>一句话说清：</strong>一台机器"],
        ["**要点到此为止。**20 小时", "<strong>要点到此为止。</strong>20 小时"],
        ["字**「引用」**字", "字<strong>「引用」</strong>字"],
        ["*斜体。*后面", "<em>斜体。</em>后面"],
      ];
      const html = await exportRestoredHtml(env, [user("Question"), restoredAssistant(examples.map(([input]) => input).join("\n\n"))]);
      for (const [, expected] of examples) assert(html.includes(expected), `missing emphasized text: ${expected}`);
      return "the generated transcript renders the delimited CJK text in a strong element";
    });

    await runScenario("[#19548] HTML export preserves CommonMark emphasis flanking for Latin words", async env => {
      const html = await exportRestoredHtml(env, [user("Question"), restoredAssistant("**end.**Then next")]);
      assert(html.includes("<p>**end.**Then next</p>"), "Latin word flanking changed");
      return "Latin punctuation followed by a letter leaves the asterisks literal";
    });

    await runScenario("[#19558] HTML export distinguishes the first system message from later updates", async env => {
      const added = { name: "bash", description: "Run a command", parameters: { type: "object", properties: {} } };
      const html = await exportRestoredHtml(env, [
        systemInstruction("Initial instructions", { sections: { rules: "Be concise", project_context: "v1" } }),
        user("Hello"),
        systemInstruction("Extra instructions", {
          sections: { project_context: "v2", rules: null }, toolsAdded: [added], toolsRemoved: [{ name: "read" }],
        }),
      ]);
      assert(/id="entry-e1"[^>]*><div[^>]*><span[^>]*>System Prompt<\/span>/.test(html) &&
        /id="entry-e3"[^>]*><div[^>]*><span[^>]*>System Update<\/span>/.test(html) &&
        html.includes("instructions, project_context, -rules, tools +bash -read"), "system entry headings or update details missing");
      return "the first system block is the prompt and the later block lists its instruction, section, and tool changes";
    });

    await runScenario("A compaction snapshot makes the next system record an update in export", async env => {
      const html = await exportRestoredHtml(env, [
        { ...savedCompaction("Checkpoint", "e1"), systemMessage: systemInstruction("Earlier prompt").message },
        systemInstruction("Later instructions"), user("Continue"),
      ]);
      assert(/id="entry-e2"[^>]*><div[^>]*><span[^>]*>System Update<\/span>/.test(html) &&
        html.includes("Later instructions"), "export treated the post-snapshot entry as the initial prompt");
      return "the exported system block after the checkpoint is headed System Update";
    });

    await runScenario("[#19560] HTML export renders system prompt text and available tools in the transcript", async env => {
      const html = await exportRestoredHtml(env, [
        systemInstruction("System instructions fixture", { toolsAdded: [
          { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
        ] }), user("Hello"),
      ]);
      assert(/<article class="msg system"[^>]*>[\s\S]*?System Prompt[\s\S]*?System instructions fixture[\s\S]*?Available Tools[\s\S]*?Read a file[\s\S]*?<\/article>/
        .test(html), "missing visible system prompt or tool description");
      return "the standalone transcript displays the system prompt and its available tool";
    });

    await runScenario("[#21399] Aborting a held manual compaction leaves no summary record", async env => {
      const path = restoredTranscript(env, [
        ...compactedTurn(), user("Second question"), restoredAssistant("Second answer"),
        user("Recent question"), restoredAssistant("Recent answer"),
      ]);
      const gate = makeGate();
      mock.setTurns([{ text: "Cancelled summary", hold: gate.hold }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "/compact" });
          await rpc.waitFor(e => e.type === "compaction_start" && e.reason === "manual", "manual compaction");
          await waitUntil(() => mock.requests.length === 1, 5_000, "held summary request");
          await sessionCommand(rpc, "abort");
          const end = await rpc.waitFor(e => e.type === "compaction_end", "cancelled compaction");
          assert(end.aborted === true && end.reason === "manual" && end.willRetry === false, JSON.stringify(end));
          const failure = await rpc.waitFor(e => e.type === "error", "compaction cancellation error");
          assert(/abort|cancel/i.test(String(failure.error)), JSON.stringify(failure));
        } finally {
          gate.release();
        }
      });
      assert(compactions(readSession(path).entries).length === 0, "aborted compaction persisted a summary");
      return "the active summarization was aborted without altering the saved history";
    });

    await runScenario("[#20964] Repeated compaction uses only the newest summary even when the keep point precedes the older one", async env => {
      const path = restoredTranscript(env, [
        user("Old question"), restoredAssistant("Old reply"), savedCompaction("Stale checkpoint", "e1"),
        user("Middle question"), restoredAssistant("Middle reply"), savedCompaction("Latest checkpoint", "e1"),
        user("Keep"), restoredAssistant("Recent"),
      ]);
      mock.setTurns([{ text: "Refreshed checkpoint" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        assertConversation(await conversation(rpc), [
          summaryMessage("Latest checkpoint"), ["user", "Old question"], ["assistant", "Old reply"],
          ["user", "Middle question"], ["assistant", "Middle reply"], ["user", "Keep"], ["assistant", "Recent"],
        ]);
        await sessionCommand(rpc, "compact", { keepTail: 2 });
      });
      assert(mock.requests.length === 1, JSON.stringify(mock.requests));
      const prompt = requestUserTexts(mock.requests[0]).join("\n");
      assert(prompt.includes("Latest checkpoint") && !prompt.includes("Stale checkpoint"), prompt);
      return "both model projection and the next summarizer used the latest checkpoint alone";
    });

    async function thresholdRun(env: IsolatedEnv, usage: number, compact: boolean) {
      mock.setTurns([{ text: "Latest response", usage: { input: usage - 100, output: 100, total: usage } },
        ...(compact ? [{ text: "Threshold summary" }] : [])]);
      const path = restoredTranscript(env, [...compactedTurn(), user("Second question"), restoredAssistant("Second answer")]);
      const config = defaultModelsConfig(mock.origin);
      config.providers["s9-oai"].models[0].contextWindow = 100_000;
      writeFileSync(env.modelsJsonPath, JSON.stringify(config));
      await withStoreRpc(env, ["--session", path], async rpc => {
        const recent = "Latest question " + "x".repeat(80_000);
        await settledPrompt(rpc, recent);
        const state = await sessionCommand(rpc, "get_state");
        assert((state.model as RpcRow).contextWindow === 100_000, JSON.stringify(state.model));
        const summaries = compactions(await savedRows(rpc));
        assert(summaries.length === Number(compact) && (!compact || summaries[0].summary === "Threshold summary") &&
          mock.requests.length === 1 + Number(compact), JSON.stringify({
            usage, summaries, requests: mock.requests.length,
            events: rpc.transcript.filter(event => String(event.type).startsWith("compaction_")),
          }));
      });
    }

    await runScenario("[#19394] Disabled compaction leaves an over-threshold response intact", async env => {
      await thresholdRun(env, 95_000, false);
      mock.reset();
      const settings = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
      settings.compaction.enabled = true;
      writeFileSync(env.settingsJsonPath, JSON.stringify(settings));
      await thresholdRun(env, 95_000, true);
      return "the same above-threshold response produced a summary only when compaction was enabled";
    }, { settingsObj: { compaction: { enabled: false, reserveTokens: 10_000, keepRecentTokens: 20_000 } } });

    // Live E2E Batch 13: session recovery, branch summaries, and compaction through RPC and the terminal.
    await runScenario("[#20986] A new session projects no conversation messages", async env => {
      await withStoreRpc(env, ["--no-session"], async rpc => {
        assertConversation(await conversation(rpc), []);
        assert((await sessionCommand(rpc, "get_session_stats")).userMessages === 0, "new session has a user message");
      });
      return "the live conversation and user-message count started empty";
    });

    await runScenario("[#20991] A recorded model change restores the provider and model", async env => {
      await restoredRpc(env, [
        user("Prior question"), restoredAssistant("Prior answer"),
        { type: "model_change", provider: "s9-oai", modelId: "alt-model" },
      ], async rpc => {
        await assertStateModel(rpc, "alt-model", "off");
        mock.setTurns([{ text: "New model answer" }]);
        await settledPrompt(rpc, "Continue");
      });
      assert(mock.requests.length === 1 && mock.requests[0].body.model === "alt-model", JSON.stringify(mock.requests));
      return "both the restored state and the new provider request used the recorded model";
    });

    await runScenario("[#20997] A deep custom-entry chain after compaction reaches the final user message", async env => {
      // Far beyond ordinary recursive traversal depth, without constructing a deep JSON tree.
      const count = 12_000;
      await restoredRpc(env, [
        user("First"), savedCompaction("Checkpoint", "e1"),
        ...Array.from({ length: count }, () => ({ type: "custom", customType: "bulk" })),
        user("Last"),
      ], async rpc => {
        const data = await sessionCommand(rpc, "get_entries");
        assert(data.leafId === `e${count + 3}` && (data.entries as RpcRow[]).length === count + 3,
          JSON.stringify({ leaf: data.leafId, count: (data.entries as RpcRow[]).length }));
        assertConversation(await conversation(rpc), [summaryMessage("Checkpoint"), ["user", "First"], ["user", "Last"]]);
      });
      return "the live projection traversed all 12,000 metadata links";
    });

    await runScenario("[#21011] The requested ID appears in the deferred persisted session filename", async env => {
      const id = "created-session-id";
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session-id", id], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionId === id && typeof state.sessionFile === "string" && dirname(state.sessionFile) === env.sessionsDir &&
          /\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_created-session-id\.jsonl$/.test(state.sessionFile) &&
          !existsSync(state.sessionFile), JSON.stringify(state));
        mock.setTurns([{ text: "Saved" }]);
        await settledPrompt(rpc, "Persist this ID");
        assert(readSession(state.sessionFile).header.id === id, "the persisted header changed the requested ID");
      });
      return "the deferred filename and the first persisted header both used the supplied ID";
    });

    await runScenario("[#21014] Concurrent CLI forks each use their requested ID and record the shared source", async env => {
      const source = restoredTranscript(env, [user("Root"), restoredAssistant("Source answer")]);
      const before = readSession(source);
      const ids = ["forked-session-id", "sibling-session-id"];
      const outcomes = await Promise.allSettled(ids.map(id =>
        withStoreRpc(env, ["--session-dir", env.sessionsDir, "--fork", source, "--session-id", id], async rpc => {
          const state = await sessionCommand(rpc, "get_state");
          assert(state.sessionId === id && typeof state.sessionFile === "string" && dirname(state.sessionFile) === env.sessionsDir &&
            /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_/.test(state.sessionFile.slice(env.sessionsDir.length + 1)) &&
            state.sessionFile.endsWith(`_${id}.jsonl`), JSON.stringify(state));
          const child = readSession(state.sessionFile);
          assert(child.header.id === id && child.header.parentSession === source && Bun.deepEquals(child.entries, before.entries), child.raw);
          return state.sessionFile;
        })));
      const failure = outcomes.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
      assert(jsonlFiles(env).length === 3 && readSession(source).raw === before.raw, "the sibling forks changed the source or used the same destination");
      return "both live processes created independent parent-linked transcripts with the caller-supplied IDs";
    });

    await runScenario("[#21015] A CLI fork preserves every row of a populated transcript", async env => {
      const source = restoredTranscript(env, Array.from({ length: 50 }, (_, index) => user(`Message ${index}`)));
      const before = readSession(source);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--fork", source], async rpc => {
        const { sessionFile } = await sessionCommand(rpc, "get_state");
        assert(typeof sessionFile === "string" && sessionFile !== source, JSON.stringify(sessionFile));
        const child = readSession(sessionFile);
        assert(child.header.parentSession === source && Bun.deepEquals(child.entries, before.entries), child.raw);
      });
      assert(readSession(source).raw === before.raw, "forking changed source bytes");
      return "all 50 rows matched field for field in the new parent-linked transcript";
    });

    for (const [title, check] of [
      ["[#21042] Opening an empty transcript writes exactly one valid header", "header"],
      ["[#21045] Opening an empty explicit transcript keeps that exact path", "path"],
      ["[#21046] Reopening an initialized transcript preserves its generated identity", "reopen"],
    ] as const) {
      await runScenario(title, async env => {
        const path = fixture(env.sessionsDir, "empty.jsonl", "");
        const args = ["--session", path];
        const state = await withStoreRpc(env, args, rpc => sessionCommand(rpc, "get_state"));
        if (check === "path") {
          assert(state.sessionFile === path && Bun.deepEquals(jsonlFiles(env), [path]), JSON.stringify(state));
        } else {
          const before = readSession(path);
          assert(before.header.type === "session" && before.header.version === 3 && before.header.id === state.sessionId &&
            typeof state.sessionId === "string" && uuidV7.test(state.sessionId) && before.entries.length === 0, before.raw);
          if (check === "reopen") {
            await withStoreRpc(env, args, async rpc => {
              const reopened = await sessionCommand(rpc, "get_state");
              assert(reopened.sessionId === state.sessionId && reopened.sessionFile === path, JSON.stringify(reopened));
              assert((await savedRows(rpc)).length === 0, "header-only transcript gained entries on reopen");
            });
            assert(readSession(path).raw === before.raw, "reopening rewrote the initialized header");
          }
        }
        return "the live open preserved the requested path and initialized the session in place";
      });
    }

    await runScenario("[#21072] A restored header supplies the session identity and stored working directory", async env => {
      const path = restoredTranscript(env, [user("Already saved")]);
      const saved = readSession(path);
      const cwd = join(env.root, "saved-workspace");
      mkdirSync(cwd);
      writeFileSync(path, [{ ...saved.header, id: "stored-identity", cwd }, ...saved.entries].map(row => JSON.stringify(row)).join("\n") + "\n");
      await withStoreRpc(env, ["--session", path], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        const stats = await sessionCommand(rpc, "get_session_stats");
        assert(state.sessionId === "stored-identity" && state.sessionFile === path &&
          (stats.sessionFile === path || stats.sessionPath === path), JSON.stringify({ state, stats }));
        assertConversation(await conversation(rpc), [["user", "Already saved"]]);
      });
      assert(readSession(path).header.cwd === cwd, "restoring the session changed its stored cwd");
      return "the explicit transcript retained its identity, conversation, and stored project path";
    });

    await runScenario("[#21078] The latest title is visible after reopening a conversation that already contained an answer", async env => {
      const path = restoredTranscript(env, [user("Question"), restoredAssistant("Answer"), { type: "session_info", name: "First title" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionName === "First title", "the old title was not loaded");
        await sessionCommand(rpc, "set_session_name", { name: "Final title" });
        assert((await sessionCommand(rpc, "get_state")).sessionName === "Final title", "the latest title did not win");
      });
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionName === "Final title", "the latest title did not survive reopening");
        assertConversation(await conversation(rpc), [["user", "Question"], ["assistant", "Answer"]]);
      });
      assert(Bun.deepEquals(readSession(path).entries.filter(row => row.type === "session_info").map(row => row.name),
        ["First title", "Final title"]), "renaming overwrote an earlier title row");
      return "the latest name was applied without rewriting the answer or earlier name";
    });

    await runScenario("[#21084] An extension custom entry links the saved leaf to the next turn", async env => {
      const path = restoredTranscript(env, [user("Question"), restoredAssistant("Previous answer")]);
      const ext = fixture(env.root, "checkpoint.mjs", `export default pi => {
        pi.on("session_start", () => pi.appendEntry("checkpoint", { phase: "ready" }));
      };`);
      mock.setTurns([{ text: "Next answer" }]);
      await withStoreRpc(env, ["--session", path, "--extension", ext], async rpc => {
        await settledPrompt(rpc, "Next question");
        const rows = await savedRows(rpc);
        const entry = rows.find(row => row.type === "custom" && row.customType === "checkpoint");
        const next = rows.find(row => entryMessageText(row) === "Next question");
        assert(entry?.parentId === "e2" && Bun.deepEquals(entry?.data, { phase: "ready" }) &&
          typeof entry.id === "string" && next?.parentId === entry.id,
          JSON.stringify(rows.map(row => [row.id, row.parentId, row.type])));
      });
      const saved = readSession(path).entries;
      assert(saved.some(row => row.type === "custom" && row.customType === "checkpoint"), JSON.stringify(saved));
      return "a real extension appended the checkpoint in the same parent chain as the saved turns";
    });

    await runScenario("[#21108] Forking at metadata before the first user message never duplicates entries", async env => {
      const path = restoredTranscript(env, [
        { type: "model_change", provider: "s9-oai", modelId: "mock-model" }, thinkingChange("off"),
        user("First question"), restoredAssistant("First answer"),
      ]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        await sessionCommand(rpc, "fork", { entryId: "e2" });
        const rows = await savedRows(rpc);
        assert(Bun.deepEquals(rows.map(row => [row.id, row.parentId]), [["e1", null], ["e2", "e1"]]), JSON.stringify(rows));
        assertConversation(await conversation(rpc), []);
      });
      return "the fork held exactly the two pre-conversation records once each";
    });

    await runScenario("[#21110] A user-message fork writes its new file before another prompt", async env => {
      const path = restoredTranscript(env, [user("Question"), restoredAssistant("Answer"), user("Editable follow-up")]);
      const original = readSession(path);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session", path], async rpc => {
        const fork = await sessionCommand(rpc, "fork", { entryId: "e3" });
        const state = await sessionCommand(rpc, "get_state");
        assert(fork.text === "Editable follow-up" && typeof state.sessionFile === "string" &&
          state.sessionFile !== path && existsSync(state.sessionFile), JSON.stringify({ fork, state }));
        const child = readSession(state.sessionFile);
        assert(child.header.parentSession === path && Bun.deepEquals(child.entries, original.entries.slice(0, 2)), child.raw);
      });
      assert(readSession(path).raw === original.raw && mock.requests.length === 0, "fork relied on another prompt or changed its source");
      return "the parent-linked file already existed when the editable prompt was returned";
    });

    await runScenario("[#19390] A user-only conversation estimates tokens without inventing assistant usage", async env => {
      const text = "x".repeat(800);
      await restoredRpc(env, [user(text)], async rpc => {
        const stats = await sessionCommand(rpc, "get_session_stats");
        assert(Bun.deepEquals(stats.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }) &&
          (stats.contextUsage as RpcRow).tokens === 200, JSON.stringify(stats));
      });
      return "the estimate used the user text alone, with no billed assistant tokens";
    });

    await runScenario("[#19392] Excluded bash output contributes no context tokens", async env => {
      const history = [user("Hello"), restoredAssistant("Reply", 100, 50)];
      const bash = (excludeFromContext: boolean) => ({ type: "message", message: {
        role: "bashExecution", command: "git diff", output: "x".repeat(800), exitCode: 0,
        cancelled: false, truncated: false, timestamp: 3, excludeFromContext,
      } });
      const hidden = await restoredContextTokens(env, [...history, bash(true)]);
      const visible = await restoredContextTokens(env, [...history, bash(false)]);
      assert(hidden === 150 && visible === 352, JSON.stringify({ hidden, visible }));
      return "only the context-visible shell output increased the estimate by 202 tokens";
    });

    await runScenario("[#20968] A later compaction invalidates usage measured after an earlier context edit", async env => {
      const entries = [user("Small input"), savedEdit("e1", "Edited input"), restoredAssistant("Answer", 50_000, 1)];
      const before = await restoredContextTokens(env, entries);
      const path = restoredTranscript(env, [...entries, savedCompaction("Small summary", "e1", 50_001),
        user("Recent input"), restoredAssistant("Recent reply", 0, 0)]);
      mock.setTurns([{ text: "New handoff" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const compact = await sessionCommand(rpc, "compact", { keepTail: 2 });
        assert(before === 50_001 && typeof compact.tokensBefore === "number" &&
          compact.tokensBefore > 0 && compact.tokensBefore < 100, JSON.stringify({ before, compact }));
      });
      return "the compacted projection estimated its new text instead of reusing the 50,001-token anchor";
    });

    await runScenario("[#21336] Retaining an assistant across compaction does not revive its old token anchor", async env => {
      const history = [user("Retained question"), restoredAssistant("Retained reply", 95_000, 1)];
      const before = await restoredContextTokens(env, history);
      const after = await restoredContextTokens(env, [...history, savedCompaction("Prior handoff", "e1", 95_001)]);
      assert(before === 95_001 && after === null, JSON.stringify({ before, after }));
      return "the retained reply remained visible while its pre-compaction usage stopped anchoring context";
    });

    function batch13LargeHistory() {
      return Array.from({ length: 64 }, (_, index) => [
        user(`Question ${index}: ${"background ".repeat(80)}`),
        restoredAssistant(`Answer ${index}: ${"analysis ".repeat(80)}`, 1_000 + 450 * index, 100),
      ]).flat();
    }

    await runScenario("[#19409] A large JSONL transcript restores every message row in original order", async env => {
      const path = restoredTranscript(env, batch13LargeHistory());
      const before = readSession(path);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const rows = await savedRows(rpc);
        assert(rows.length === 128 && Bun.deepEquals(rows, before.entries), JSON.stringify(rows.at(-1)));
      });
      assert(readSession(path).raw === before.raw, "opening a current-version transcript rewrote the file");
      return "all 128 saved records survived live loading without changing the file";
    });

    await runScenario("[#19411] A large restored conversation projects all turns with an available saved model", async env => {
      const history = batch13LargeHistory();
      await restoredRpc(env, history, async rpc => {
        const messages = await conversation(rpc);
        assert(messages.length === history.length && messages.every((row, index) =>
          row.role === history[index].message.role && contentText(row.content) === contentText(history[index].message.content)),
          JSON.stringify({ count: messages.length, first: messages[0]?.role, last: messages.at(-1)?.role }));
        const state = await sessionCommand(rpc, "get_state");
        assert((state.model as RpcRow)?.id === "mock-model", JSON.stringify(state.model));
      });
      return "the model and the exact role and content of all 128 turns were recovered";
    });

    await runScenario("[#19412] A model-generated compaction records its summary, token estimate, and keep point for a large session", async env => {
      const path = restoredTranscript(env, batch13LargeHistory());
      const summary = "Resolved the initial parser migration. Keep the streaming interface, preserve diagnostics, and finish the remaining regression cases.";
      mock.setTurns([{ text: summary }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const result = await sessionCommand(rpc, "compact", { keepTail: 16 });
        const saved = compactions(await savedRows(rpc));
        assert(result.summary === summary && typeof result.tokensBefore === "number" && result.tokensBefore > 0 &&
          saved.length === 1 && saved[0].firstKeptEntryId === "e113" && saved[0].tokensBefore === result.tokensBefore,
          JSON.stringify({ result, saved }));
      });
      assert(mock.requests.length === 1, JSON.stringify(mock.requests.length));
      return "one provider response produced the stored handoff and a valid retained message ID";
    });

    await runScenario("[#19413] A large compacted session reopens with its handoff and exact retained conversation", async env => {
      const history = batch13LargeHistory();
      const path = restoredTranscript(env, history);
      mock.setTurns([{ text: "Large transcript handoff" }]);
      await withStoreRpc(env, ["--session", path], rpc => sessionCommand(rpc, "compact", { keepTail: 8 }));
      await withStoreRpc(env, ["--session", path], async rpc => {
        const expected = history.slice(-8).map(row => [row.message.role, contentText(row.message.content)]);
        assertConversation(await conversation(rpc), [summaryMessage("Large transcript handoff"), ...expected]);
      });
      return "the reopened context contained the handoff followed by the last eight messages";
    });

    await runScenario("[#19408] Recompaction includes formerly kept messages when the keep boundary advances", async env => {
      const path = restoredTranscript(env, [
        user("Already summarized"), restoredAssistant("Already covered"), user("Formerly kept"), restoredAssistant("Former reply"),
        savedCompaction("Earlier handoff", "e3"), user("Still retained"), restoredAssistant("Latest reply"),
      ]);
      mock.setTurns([{ text: "Updated handoff" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 2 });
        assertConversation(await conversation(rpc), [
          summaryMessage("Updated handoff"), ["user", "Still retained"], ["assistant", "Latest reply"],
        ]);
      });
      assert(mock.requests.length === 1, JSON.stringify(mock.requests.length));
      const prompt = requestUserTexts(mock.requests[0]).join("\n");
      assert(prompt.includes("Earlier handoff") && prompt.includes("Formerly kept") && prompt.includes("Former reply") &&
        !prompt.includes("Already summarized") && !prompt.includes("Still retained"), prompt);
      return "the new handoff included the old summary and the formerly retained turn only";
    });

    await runScenario("[#19407] Repeating compaction does not replace a handoff when all active history is kept", async env => {
      const path = restoredTranscript(env, [
        user("Earlier"), restoredAssistant("Earlier reply"), user("Retained"), restoredAssistant("Retained reply"),
        savedCompaction("Prior handoff", "e3"), user("Recent"), restoredAssistant("Recent reply"),
      ]);
      const before = readSession(path).raw;
      await withStoreRpc(env, ["--session", path], async rpc => {
        await rejectedSessionCommand(rpc, "compact", { keepTail: 4 }, /Nothing to compact/i);
        assertConversation(await conversation(rpc), [
          summaryMessage("Prior handoff"), ["user", "Retained"], ["assistant", "Retained reply"],
          ["user", "Recent"], ["assistant", "Recent reply"],
        ]);
      });
      assert(mock.requests.length === 0 && readSession(path).raw === before, "a redundant compaction touched history or the provider");
      return "the existing handoff and all four active messages remained intact";
    });

    await runScenario("[#19406] System text is excluded from conversation history sent for compaction", async env => {
      const system = { type: "message", message: { role: "system", content: "", sections: { preamble: "PRIVATE SYSTEM PREAMBLE" }, timestamp: 1 } };
      const path = restoredTranscript(env, [system, user("Long turn " + "x".repeat(1000)), restoredAssistant("Retained suffix")]);
      mock.setTurns([{ text: "Turn handoff" }]);
      await withStoreRpc(env, ["--session", path], rpc => sessionCommand(rpc, "compact", { keepTail: 1 }));
      const summary = compactions(readSession(path).entries).at(-1);
      assert(summary?.firstKeptEntryId === "e3" && mock.requests.length === 1, JSON.stringify(summary));
      const prompt = requestUserTexts(mock.requests[0]).join("\n");
      assert(prompt.includes("Long turn") && !prompt.includes("PRIVATE SYSTEM PREAMBLE") && !prompt.includes("Retained suffix"), prompt);
      return "the summarizer received the turn prefix and kept its assistant suffix";
    });

    await runScenario("[#19397] History that fits the recent budget skips compaction even above the context threshold", async env => {
      const path = compactableHistory(env);
      mock.setTurns([{ text: "Small recent reply", usage: { input: 95_000, output: 1 } }]);
      await withStoreRpc(env, ["--session", path], rpc => settledPrompt(rpc, "Small recent input"));
      assert(mock.requests.length === 1 && compactions(readSession(path).entries).length === 0,
        JSON.stringify({ requests: mock.requests.length, summaries: compactions(readSession(path).entries) }));
      return "all conversation text fit in the recent window without a summary request";
    }, { settingsObj: { compaction: { enabled: true, reserveTokens: 40_000, keepRecentTokens: 50_000 } } });

    await runScenario("[#21673] A manual summary reports the manual reason throughout its lifecycle", async env => {
      const path = compactableHistory(env);
      mock.setTurns([{ text: "Manual handoff" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 2 });
        const events = rpc.transcript.filter(row => row.type === "compaction_start" || row.type === "compaction_end");
        assert(Bun.deepEquals(events.map(row => [row.type, row.reason, row.willRetry ?? false]),
          [["compaction_start", "manual", false], ["compaction_end", "manual", false]]), JSON.stringify(events));
        assert((events[1].result as RpcRow)?.summary === "Manual handoff" && events[1].aborted === false, JSON.stringify(events[1]));
      });
      return "the manual request and completed summary used the same reason";
    });

    await runScenario("[#21674] Successful threshold compaction reports no automatic retry", async env => {
      const path = compactableHistory(env);
      const config = defaultModelsConfig(mock.origin);
      config.providers["s9-oai"].models[0].contextWindow = 100_000;
      writeFileSync(env.modelsJsonPath, JSON.stringify(config));
      mock.setTurns([{ text: "Latest reply", usage: { input: 94_990, output: 10 } }, { text: "Threshold handoff" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Recent question " + "x".repeat(80_000));
        const events = rpc.transcript.filter(row => row.type === "compaction_start" || row.type === "compaction_end");
        assert(Bun.deepEquals(events.map(row => [row.type, row.reason, row.willRetry ?? false]),
          [["compaction_start", "threshold", false], ["compaction_end", "threshold", false]]), JSON.stringify(events));
        assert((events[1].result as RpcRow)?.summary === "Threshold handoff", JSON.stringify(events[1]));
      });
      assert(mock.requests.length === 2 && compactions(readSession(path).entries).length === 1,
        "the provider did not produce exactly one threshold summary");
      return "the successful prompt led to a threshold handoff without retrying the response";
    }, { settingsObj: { compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 20_000 } } });

    await runScenario("[#21675] An overflow handoff reports its retry and replays the pending prompt", async env => {
      const path = compactableHistory(env);
      const input = "Pending " + "x".repeat(5000);
      mock.setTurns([
        { httpStatus: 400, httpBody: '{"error":{"message":"maximum context length exceeded"}}' },
        { text: "Overflow handoff" }, { text: "Recovered response" },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, input);
        const events = rpc.transcript.filter(row => row.type === "compaction_start" || row.type === "compaction_end");
        assert(events.length === 2 && events[0].type === "compaction_start" && events[0].reason === "overflow" &&
          events[1].type === "compaction_end" && events[1].reason === "overflow" && events[1].willRetry === true &&
          (events[1].result as RpcRow)?.summary === "Overflow handoff", JSON.stringify(events));
      });
      assert(mock.requests.length === 3 && requestUserTexts(mock.requests[2]).includes(input) &&
        entryMessageText(readSession(path).entries.at(-1)!) === "Recovered response", "the pending prompt did not complete after recovery");
      return "one overflow notification, one handoff, and one successful retry reached the saved transcript";
    }, { settingsObj: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } } });

    await runScenario("[#21400] Aborting manual compaction settles with the original session ready for work", async env => {
      const path = restoredTranscript(env, [
        user("First question"), restoredAssistant("First answer"), user("Second question"), restoredAssistant("Second answer"),
        user("Recent question"), restoredAssistant("Recent answer"),
      ]);
      const gate = makeGate();
      mock.setTurns([{ text: "Interrupted summary", hold: gate.hold }, { text: "Response after cancellation" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "/compact" });
          await rpc.waitFor(row => row.type === "compaction_start", "manual compaction began");
          await waitUntil(() => mock.requests.length === 1, 5000, "held summary");
          await sessionCommand(rpc, "abort");
          const result = await rpc.waitFor(row => row.type === "compaction_end", "manual compaction aborted");
          assert(result.aborted === true && (result.result === null || result.result === undefined), JSON.stringify(result));
          await rpc.waitFor(row => row.type === "agent_settled", "manual compaction settled");
          assert((await sessionCommand(rpc, "get_state")).isCompacting === false, "compaction stayed active after cancellation");
        } finally {
          gate.release();
        }
        await settledPrompt(rpc, "Continue after cancellation");
        assert(compactions(await savedRows(rpc)).length === 0, "an aborted summary was persisted");
      });
      assert(mock.requests.length === 2 && entryMessageText(readSession(path).entries.at(-1)!) === "Response after cancellation",
        "a new prompt failed after cancellation");
      return "the aborted request settled, then the next prompt completed against the original history";
    });

    await runScenario("[#21722] A quota error stops summarization without retrying or saving a handoff", async env => {
      await rejectSummary(env, { httpStatus: 429, httpBody: '{"error":{"code":"insufficient_quota","message":"insufficient_quota"}}' },
        /insufficient_quota/);
      return "the quota failure surfaced after one request and preserved the existing leaf";
    });

    await runScenario("[#21723] Disabling retries keeps a transient summary error to one attempt", async env => {
      await rejectSummary(env, { httpStatus: 503, httpBody: '{"error":{"message":"terminated"}}' }, /terminated/);
      return "the transient failure surfaced without a retry or a new compaction row";
    }, { settingsObj: { retry: { enabled: false } } });

    function batch13TuiFlags(path: string) {
      return [...sessionArgs(path), "--approve"];
    }

    async function openSummaryChoice(
      write: (text: string) => void, see: (text: string) => Promise<void>, search: string,
    ) {
      await see("s9-oai/mock-model");
      write("/tree\r");
      await see("Session Tree");
      write(search + "\r");
      await see("Switch without summary");
    }

    const treeHandoff = "Carry this branch forward";
    const branchSummaryRows = (path: string) => readSession(path).entries.filter(row => row.type === "branch_summary");

    for (const [title, history, target, parentId, fromId] of [
      ["[#21610] A selected user message is sent to the summarizer and returned to the editor",
        [user("CommonQuestion"), restoredAssistant("CommonAnswer"), user("SelectedRequest"), restoredAssistant("AbandonedReply")],
        "SelectedRequest", "e2", "e4"],
      ["[#21611] Summarizing the first user message includes its text in a root handoff",
        [user("RootRequest"), restoredAssistant("AbandonedReply")],
        "RootRequest", null, "e2"],
      ["[#21612] A selected custom message is summarized and can be resubmitted as editor text",
        [user("CommonQuestion"), restoredAssistant("CommonAnswer"),
          { type: "custom_message", customType: "note", content: "SelectedNote", display: true }, restoredAssistant("AbandonedReply")],
        "SelectedNote", "e2", "e4"],
      ["[#21613] Selecting a user at the leaf summarizes its input and returns it to the editor",
        [user("CommonQuestion"), restoredAssistant("CommonAnswer"), user("PendingLeafRequest")],
        "PendingLeafRequest", "e2", "e3"],
    ] as const) {
      await runScenario(title, async env => {
        const path = restoredTranscript(env, [...history]);
        const before = readSession(path).raw;
        mock.setTurns([{ text: treeHandoff }, { text: "Edited branch reply" }]);
        await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
          await openSummaryChoice(write, see, target);
          write("\x1b[B\r");
          await waitUntil(() => branchSummaryRows(path).length === 1, 5000, "branch handoff record");
          const summary = branchSummaryRows(path);
          assert(summary[0].parentId === parentId && summary[0].fromId === fromId &&
            summary[0].summary === treeHandoff && readSession(path).raw.startsWith(before), JSON.stringify(summary));
          const request = requestUserTexts(mock.requests[0]).join("\n");
          assert(request.includes(target), request);
          await see(`> \x1b[0m${target}`);
          write("\r");
          await waitUntil(() => entriesOfRole(readSession(path).entries, "assistant").some(row =>
            entryMessageText(row) === "Edited branch reply"), 8000, "reply to the prefilled editor");
          const submitted = entriesOfRole(readSession(path).entries, "user").at(-1);
          assert((submitted?.parentId === summary[0].id ||
            readSession(path).entries.some(row => row.id === submitted?.parentId && row.parentId === summary[0].id && entryRole(row) === "system")) &&
            submitted && entryMessageText(submitted) === target &&
            requestUserTexts(mock.requests[1]).at(-1) === target, JSON.stringify(submitted));
        });
        assert(mock.requests.length === 2, JSON.stringify(mock.requests.length));
        return "the saved summary and the provider request reflect the selected tree boundary";
      });
    }

    await runScenario("[#21614] Choosing to summarize the current assistant is a no-op", async env => {
      const path = restoredTranscript(env, [user("Question"), restoredAssistant("ActiveReply")]);
      const before = readSession(path).raw;
      await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
        await openSummaryChoice(write, see, "ActiveReply");
        write("\x1b[B\r");
        await see("Already at this point");
      });
      assert(mock.requests.length === 0 && readSession(path).raw === before, "the active assistant was summarized or the file changed");
      return "the selected assistant remained active without a provider call or file write";
    });

    await runScenario("[#21098] A successful branch summary stores its origin and destination and advances the leaf", async env => {
      const path = compactableHistory(env);
      mock.setTurns([{ text: treeHandoff }]);
      await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
        await openSummaryChoice(write, see, "Earlier answer");
        write("\x1b[B\r");
        await see("Switched branch leaf to e2");
      });
      const [summary] = branchSummaryRows(path);
      assert(summary?.parentId === "e2" && summary.fromId === "e4" && summary.summary === treeHandoff, JSON.stringify(summary));
      await withStoreRpc(env, ["--session", path], async rpc => {
        const data = await sessionCommand(rpc, "get_entries");
        assert(data.leafId === summary.id && mock.requests.length === 1, JSON.stringify(data));
        assertConversation(await conversation(rpc), [
          ["user", "Earlier question"], ["assistant", "Earlier answer"], ["user", "[Branch Summary]\n" + treeHandoff],
        ]);
      });
      return "reopening resolved the saved source and destination and made the summary the active leaf";
    });

    await runScenario("[#19253] A branch summary request does not override tool choice", async env => {
      const path = compactableHistory(env);
      mock.setTurns([{ text: treeHandoff }]);
      const flags = batch13TuiFlags(path).filter(flag => flag !== "--tools" && flag !== "none");
      await withParityTui(env, flags, async (write, see) => {
        await openSummaryChoice(write, see, "Earlier answer");
        write("\x1b[B\r");
        await see("Switched branch leaf to e2");
      });
      assert(mock.requests.length === 1 && !Object.hasOwn(mock.requests[0].body, "tool_choice") &&
        branchSummaryRows(path)[0]?.summary === treeHandoff, JSON.stringify(mock.requests.map(row => row.body)));
      return "the summary succeeded without forcing a tool choice even with tools configured for normal turns";
    });

    await runScenario("[#19256] A branch summary uses edited content and excludes omitted attempts", async env => {
      const path = restoredTranscript(env, [
        user("CommonQuestion"), restoredAssistant("RetainedAnswer"), user("InvestigateLogin"),
        restoredAssistant("OmittedAttempt"), savedEdit("e4", null),
        restoredAssistant("OriginalReply"), savedEdit("e6", "ReplacementReply"),
      ]);
      mock.setTurns([{ text: treeHandoff }]);
      await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
        await openSummaryChoice(write, see, "RetainedAnswer");
        write("\x1b[B\r");
        await see("Switched branch leaf to e2");
      });
      assert(mock.requests.length === 1 && branchSummaryRows(path)[0]?.summary === treeHandoff, "branch summary failed");
      const request = requestUserTexts(mock.requests[0]).join("\n");
      assert(request.includes("InvestigateLogin") && request.includes("ReplacementReply") &&
        !request.includes("OmittedAttempt") && !request.includes("OriginalReply"), request);
      return "the summary wire payload contained the final replacement and omitted the superseded rows";
    });

    function batch13LabelHistory(...labels: RpcRow[]) {
      return [user("Bookmark question"), restoredAssistant("Bookmark answer"), ...labels];
    }

    for (const [title, rows, shown, hidden] of [
      ["[#21054] A cleared bookmark disappears from the labeled tree filter",
        [label("e1", "OldBookmark"), label("e1", null)], [], ["OldBookmark"]],
      ["[#21055] The last bookmark wins when several labels target the same tree entry",
        [label("e1", "FirstBookmark"), label("e1", "SecondBookmark"), label("e1", "FinalBookmark")],
        ["FinalBookmark"], ["FirstBookmark", "SecondBookmark"]],
      ["[#21056] Bookmarks appear on their corresponding user and assistant tree nodes",
        [label("e1", "QuestionBookmark"), label("e2", "AnswerBookmark")], ["QuestionBookmark", "AnswerBookmark"], []],
    ] as const) {
      await runScenario(title, async env => {
        const path = restoredTranscript(env, batch13LabelHistory(...rows));
        await withParityTui(env, batch13TuiFlags(path), async (write, see, output) => {
          await see("s9-oai/mock-model");
          write("/tree\r");
          await see("Session Tree");
          const offset = output().length;
          write("\x0c");
          if (shown.length === 0) await see("No matching tree entries");
          for (const bookmark of shown) await waitUntil(() => output().slice(offset).includes(`[${bookmark}]`), 5000, bookmark);
          const render = output().slice(offset);
          assert(hidden.every(bookmark => !render.includes(`[${bookmark}]`)), JSON.stringify(render));
          write("\x03");
        });
        assert(mock.requests.length === 0, "displaying labels contacted the provider");
        return "the compiled tree selector resolved the active bookmark records";
      });
    }

    function batch13SessionFile(env: IsolatedEnv, dir: string, id: string, firstMessage: string,
      options: { cwd?: string; name?: string; order?: number } = {}) {
      const time = new Date(Date.UTC(2026, 0, 1, 0, 0, options.order ?? 0));
      const stamp = time.toISOString();
      const path = fixture(dir, id + ".jsonl", [
        { type: "session", version: 3, cwd: options.cwd ?? env.cwd, id, timestamp: stamp },
        { ...user(firstMessage), id: "u1", parentId: null, timestamp: stamp },
        { ...restoredAssistant("Saved reply"), id: "a1", parentId: "u1", timestamp: stamp },
        ...(options.name === undefined ? [] : [{ type: "session_info", id: "n1", parentId: "a1", timestamp: stamp, name: options.name }]),
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      utimesSync(path, time, time);
      return path;
    }

    for (const [title, query, result] of [
      ["[#21135] The all-names filter shows both named and unnamed transcripts", "", "all"],
      ["[#21136] The named filter excludes sessions without a name", "UnnamedBlue", "empty"],
      ["[#21137] A named filter and a search select the matching saved transcript", "Blue", "resume"],
      ["[#21138] A whitespace-only session name does not count as a named session", "BlankTitle", "empty"],
    ] as const) {
      await runScenario(title, async env => {
        const named = batch13SessionFile(env, env.sessionsDir, "session-a", "NamedBlue", { name: "Named work", order: 10 });
        batch13SessionFile(env, env.sessionsDir, "session-b", "NamedGreen", { name: "Green work", order: 20 });
        batch13SessionFile(env, env.sessionsDir, "session-c", "UnnamedBlue", { order: 30 });
        batch13SessionFile(env, env.sessionsDir, "session-d", "BlankTitle", { name: "   ", order: 40 });
        mock.setTurns(result === "resume" ? [{ text: "Resumed selected file" }] : []);
        await withParityTui(env, [...cliArgs("s9-oai", "mock-model"), "--session-dir", env.sessionsDir], async (write, see) => {
          await see("s9-oai/mock-model");
          write("/resume\r");
          await see("Search sessions...");
          for (const preview of ["NamedBlue", "NamedGreen", "UnnamedBlue", "BlankTitle"]) await see(preview);
          if (result === "all") {
            write("\x03");
            return;
          }
          write("\x0e" + query);
          if (result === "empty") {
            await see("No matching sessions");
            write("\x03");
          } else {
            write("\r");
            await see("Resumed session");
            write("Continue selected session\r");
            await waitUntil(() => entryMessageText(readSession(named).entries.at(-1)!) === "Resumed selected file",
              5000, "saved reply in the selected session");
          }
        });
        assert(mock.requests.length === Number(result === "resume"), JSON.stringify(mock.requests.length));
        return "the terminal session selector applied its name filter to real persisted sessions";
      });
    }

    await runScenario("[#21549] Cloning a cross-directory session records the active working directory", async env => {
      const oldCwd = join(env.root, "removed-project");
      const source = batch13SessionFile(env, env.sessionsDir, "old-project", "Existing prompt", { cwd: oldCwd });
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--fork", source], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionFile === "string" && state.sessionFile !== source, JSON.stringify(state));
        const child = readSession(state.sessionFile);
        assert(child.header.parentSession === source && child.header.cwd === env.cwd, JSON.stringify(child.header));
        assertConversation(await conversation(rpc), [["user", "Existing prompt"], ["assistant", "Saved reply"]]);
      });
      assert(readSession(source).header.cwd === oldCwd, "the original project path was rewritten");
      return "the child pointed to the current project and preserved the source conversation";
    });

    await runScenario("[#21158] Toggling automatic compaction persists the flag alongside model overrides", async env => {
      const settings = {
        enabled: true, reserveTokens: 14_000, keepRecentTokens: 9000,
        modelOverrides: { "s9-oai/mock-model": { reserveTokens: 20_000 }, "s9-oai/alt-model": { keepRecentTokens: 1200 } },
      };
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj({ compaction: settings })));
      await withParityTui(env, [...cliArgs("s9-oai", "mock-model"), "--no-session"], async (write, see) => {
        await see("s9-oai/mock-model");
        write("/settings\r");
        await see("Settings");
        write("auto-compact");
        await see("→ Auto-compact");
        write("\r");
        await waitUntil(() => JSON.parse(readFileSync(env.settingsJsonPath, "utf8")).compaction.enabled === false,
          5000, "saved compaction setting");
        write("\x03");
      });
      const saved = JSON.parse(readFileSync(env.settingsJsonPath, "utf8"));
      assert(Bun.deepEquals(saved.compaction, { ...settings, enabled: false }), JSON.stringify(saved.compaction));
      await withStoreRpc(env, ["--no-session"], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).autoCompactionEnabled === false, "saved toggle did not survive startup");
      });
      return "disabling compaction kept every saved model override and survived a fresh connection";
    });

    await runScenario("[#19013] Retry delays stop growing at the configured agent cap", async env => {
      mock.setTurns([retryableFailure, retryableFailure, retryableFailure, retryableFailure, { text: "Recovered" }]);
      const path = restoredTranscript(env, []);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Retry with a delay cap");
        const delays = rpc.transcript.filter(row => row.type === "auto_retry_start").map(row => row.delayMs);
        assert(Bun.deepEquals(delays, [1, 2, 4, 5]), JSON.stringify(delays));
      });
      assert(mock.requests.length === 5 && entryMessageText(readSession(path).entries.at(-1)!) === "Recovered",
        "the retry sequence failed to complete its original turn");
      return "the four observed delays doubled up to the five-millisecond cap";
    }, { settingsObj: { retry: { enabled: true, maxRetries: 5, baseDelayMs: 1, maxAgentDelayMs: 5, provider: { maxRetries: 0 } } } });

    await runScenario("[#19016] An assistant retry that calls a tool settles after the tool continuation", async env => {
      const path = restoredTranscript(env, []);
      fixture(env.cwd, "retry.txt", "FILE READ DURING RETRY");
      mock.setTurns([
        retryableFailure, { toolCalls: [{ id: "retry-read", name: "read", arguments: { path: "retry.txt" } }] },
        { text: "Tool retry completed" },
      ]);
      await withStoreRpc(env, ["--session", path, "--tools", "read"], async rpc => {
        await settledPrompt(rpc, "Read the file");
        const events = rpc.transcript;
        const tool = events.findIndex(row => row.type === "tool_execution_end" && row.toolCallId === "retry-read");
        const settle = events.findIndex(row => row.type === "agent_settled");
        assert(tool >= 0 && settle > tool && (await conversation(rpc)).at(-1)?.role === "assistant", JSON.stringify(events.slice(-12)));
      });
      const entries = readSession(path).entries;
      assert(mock.requests.length === 3 && requestMessagesJson(mock.requests[2]).includes("FILE READ DURING RETRY") &&
        entryMessageText(entries.at(-1)!) === "Tool retry completed", JSON.stringify(entries.slice(-3)));
      return "the retried assistant executed a real read and completed its follow-up before settlement";
    }, { settingsObj: liveRetries });

    await runScenario("[#21534] Exhausting the retry budget emits a terminal failure once", async env => {
      mock.setTurns([retryableFailure, retryableFailure, retryableFailure]);
      const path = restoredTranscript(env, []);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Request that stays unavailable");
        const events = rpc.transcript.filter(row => row.type === "auto_retry_start" || row.type === "auto_retry_end");
        assert(Bun.deepEquals(events.map(row => [row.type, row.attempt, row.success]), [
          ["auto_retry_start", 1, undefined], ["auto_retry_start", 2, undefined], ["auto_retry_end", 2, false],
        ]), JSON.stringify(events));
      });
      const failure = entriesOfRole(readSession(path).entries, "assistant").at(-1);
      assert(mock.requests.length === 3 && (failure?.message as RpcRow)?.stopReason === "error", JSON.stringify(failure));
      return "two retries exhausted the configured limit and left one final failed response";
    }, { settingsObj: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0 } } } });

    await runScenario("[#21106] Forking an in-memory branch at a selected prompt keeps only its root path", async env => {
      const path = restoredTranscript(env, [
        user("Root question"), restoredAssistant("Root answer"), user("Sibling prompt"), restoredAssistant("Sibling reply"),
        { ...user("Selected prompt"), parentId: "e2" }, restoredAssistant("Selected reply"),
      ]);
      const before = readSession(path).raw;
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        const copy = await sessionCommand(rpc, "fork", { entryId: "e5" });
        const state = await sessionCommand(rpc, "get_state");
        const entries = await sessionCommand(rpc, "get_entries");
        assert(copy.text === "Selected prompt" && state.sessionFile === null && entries.leafId === "e2" &&
          Bun.deepEquals((entries.entries as RpcRow[]).map(row => row.id), ["e1", "e2"]), JSON.stringify({ copy, state, entries }));
      });
      assert(readSession(path).raw === before && Bun.deepEquals(jsonlFiles(env), [path]), "in-memory fork wrote files");
      return "the selected sibling's original prompt became editable and only its ancestry was copied";
    });

    await runScenario("[#21103] Fork resolves a saved non-leaf entry by its original ID", async env => {
      const path = batch13SessionFile(env, env.sessionsDir, "lookup", "Original prompt");
      const original = readSession(path).entries[0];
      await withStoreRpc(env, ["--session", path, "--session-dir", env.sessionsDir], async rpc => {
        const result = await sessionCommand(rpc, "fork", { entryId: original.id });
        assert(result.text === "Original prompt" && (await sessionCommand(rpc, "get_entries")).leafId === null, JSON.stringify(result));
      });
      assert(Bun.deepEquals(readSession(path).entries[0], original), "lookup changed the original entry");
      return "the saved non-leaf user ID resolved to its original text and root boundary";
    });

    await runScenario("[#21050] A failed append leaves the last durable parent available for the next turn", async env => {
      const path = restoredTranscript(env, [user("First question"), restoredAssistant("First answer")]);
      const backup = path + ".saved";
      const fs = await import("node:fs");
      const gate = makeGate();
      mock.setTurns([{ text: "Lost reply", hold: gate.hold }, { text: "Durable reply" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        try {
          await sessionCommand(rpc, "prompt", { message: "Question before the failure" });
          await waitUntil(() => mock.requests.length === 1, 5000, "held reply");
          const rows = readSession(path).entries;
          const committed = rows.at(-1)!;
          assert(entryRole(committed) === "user" && entryMessageText(committed) === "Question before the failure", JSON.stringify(committed));
          fs.renameSync(path, backup);
          mkdirSync(path);
          gate.release();
          await rpc.waitFor(row => row.type === "error" && /session store I\/O error/.test(String(row.error)), "failed saved reply");
          await rpc.waitFor(row => row.type === "agent_settled", "failed write settled");
          const data = await sessionCommand(rpc, "get_entries");
          assert(data.leafId === committed.id && Bun.deepEquals(data.entries, rows), JSON.stringify(data));
        } finally {
          gate.release();
          if (existsSync(backup)) {
            rmSync(path, { recursive: true });
            fs.renameSync(backup, path);
          }
        }
        await settledPrompt(rpc, "Retry after restoring the file");
      });
      await withStoreRpc(env, ["--session", path], async rpc => {
        const rows = await savedRows(rpc);
        const committed = rows.find(row => entryMessageText(row) === "Question before the failure");
        const retry = rows.find(row => entryMessageText(row) === "Retry after restoring the file");
        assert(committed && retry?.parentId === committed.id && entryMessageText(rows.at(-1)!) === "Durable reply" &&
          !rows.some(row => entryMessageText(row) === "Lost reply"), JSON.stringify(rows.map(row => [row.id, row.parentId])));
      });
      return "reopening confirmed the failed response left neither a row nor a dangling parent";
    });

    await runScenario("[#20959] Restored edits normalize both assistant and tool result replacements to text blocks", async env => {
      const path = restoredTranscript(env, [
        ...historyWithTool("Original tool output"), restoredAssistant("Original assistant reply"),
        savedEdit("e3", "Replacement tool output"), savedEdit("e4", "Replacement assistant reply"),
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const messages = await conversation(rpc);
        const tool = messages.find(row => row.role === "toolResult");
        const assistant = messages.at(-1);
        assert(tool?.toolCallId === "summary-read" && Bun.deepEquals(tool.content, [{ type: "text", text: "Replacement tool output" }]) &&
          assistant?.role === "assistant" && Bun.deepEquals(assistant.content, [{ type: "text", text: "Replacement assistant reply" }]),
          JSON.stringify(messages));
        assert(entryMessageText((await savedRows(rpc))[2]) === "read:Original tool output", "a context edit rewrote the stored tool result");
      });
      return "both array-only message roles received structured replacement blocks during replay";
    });

    await runScenario("[#21142] Concurrent transcript exports keep their output files isolated", async env => {
      const first = batch13SessionFile(env, env.sessionsDir, "first", "ExportOneMarker");
      const second = batch13SessionFile(env, env.sessionsDir, "second", "ExportTwoMarker");
      const exports = await Promise.allSettled([first, second].map((path, index) =>
        withStoreRpc(env, ["--session", path], async rpc => {
          const outputPath = join(env.root, `export-${index}.html`);
          assert((await sessionCommand(rpc, "export_html", { outputPath })).path === outputPath, outputPath);
          return readFileSync(outputPath, "utf8");
        })));
      assert(exports.every(output => output.status === "fulfilled"), JSON.stringify(exports.map(output => output.status)));
      const [one, two] = exports.map(output => output.status === "fulfilled" ? output.value : "");
      assert(one.includes("ExportOneMarker") && !one.includes("ExportTwoMarker") &&
        two.includes("ExportTwoMarker") && !two.includes("ExportOneMarker"), "concurrent exports mixed transcripts");
      return "two live processes produced independent HTML from distinct saved sessions";
    });

    await runScenario("[#19738] Redirected output never includes a terminal resume command", async env => {
      const path = compactableHistory(env);
      mock.setTurns([{ text: "Only the response" }]);
      const result = await batchCommand(env, [...sessionArgs(path), "--print", "Continue"]);
      assert(result.code === 0 && result.signal === null && result.stdout.trim() === "Only the response" &&
        !result.stderr.includes("--session"), JSON.stringify(result));
      assert(entryMessageText(readSession(path).entries.at(-1)!) === "Only the response", "the prompt did not use a persisted session");
      return "the non-TTY invocation saved the conversation and printed only the response";
    });

    // Live E2E Batch 14: persisted session boundaries, the resume picker, and summary lifecycle.

    function writeBatch14Session(path: string, header: RpcRow, rows: RpcRow[]) {
      writeFileSync(path, [header, ...rows].map(row => JSON.stringify(row)).join("\n") + "\n");
    }

    await runScenario("[#21016] Explicitly opening a missing transcript starts with no stored entries", async env => {
      const path = join(env.sessionsDir, "missing.jsonl");
      assert(!existsSync(path), path);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionFile === path && state.messageCount === 0 && !existsSync(path), JSON.stringify(state));
        assertConversation(await conversation(rpc), []);
        mock.setTurns([{ text: "First saved reply" }]);
        await settledPrompt(rpc, "First saved question");
        const saved = readSession(path);
        assert(Bun.deepEquals(entriesOfRole(saved.entries, "user").map(entryMessageText), ["First saved question"]) &&
          Bun.deepEquals(entriesOfRole(saved.entries, "assistant").map(entryMessageText), ["First saved reply"]), saved.raw);
      });
      return "the missing file supplied no history and its first saved turn contained only the new conversation";
    });

    await runScenario("[#21051] Failing to create a session file leaves the first user entry uncommitted", async env => {
      await withStoreRpc(env, ["--session-dir", env.sessionsDir], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionFile === "string" && !existsSync(state.sessionFile), JSON.stringify(state));
        mkdirSync(state.sessionFile);
        try {
          await sessionCommand(rpc, "prompt", { message: "Cannot be saved" });
          await rpc.waitFor(row => row.type === "error" && /session store I\/O error/.test(String(row.error)), "failed first write");
          const data = await sessionCommand(rpc, "get_entries");
          assert(!(data.entries as RpcRow[]).some(row => entryMessageText(row) === "Cannot be saved") &&
            mock.requests.length === 0, JSON.stringify(data));
        } finally {
          rmSync(state.sessionFile, { recursive: true });
        }
        mock.setTurns([{ text: "Saved reply" }]);
        await settledPrompt(rpc, "Save after restoring the path");
        const saved = readSession(state.sessionFile);
        assert(Bun.deepEquals(entriesOfRole(saved.entries, "user").map(entryMessageText), ["Save after restoring the path"]), saved.raw);
      });
      return "removing the filesystem obstruction allowed a clean first persisted turn";
    });

    async function batch14BranchSummary(env: IsolatedEnv, path: string, model: string, thinking: string) {
      await withParityTui(env, [...batch13TuiFlags(path), "--model", model, "--thinking", thinking], async (write, see) => {
        await see("s9-oai/" + model);
        write("/tree\r");
        await see("Session Tree");
        write("Earlier answer\r");
        await see("Switch without summary");
        write("\x1b[B\r");
        await see("Switched branch leaf to e2");
      });
      const rows = branchSummaryRows(path);
      assert(rows.length === 1, JSON.stringify(rows));
      return rows[0];
    }

    async function withBatch14Tree(env: IsolatedEnv, path: string, fn: Parameters<typeof withParityTui>[2]) {
      await withParityTui(env, batch13TuiFlags(path), async (write, see, output) => {
        await see("s9-oai/mock-model");
        write("/tree\r");
        await see("Search tree entries...");
        await fn(write, see, output);
        write("\x03");
      });
    }

    function batch14TreeBranch() {
      return [
        user("RootQuestion"), restoredAssistant("RootReply"),
        { ...user("SiblingBranch"), parentId: "e2" }, { ...user("ActiveBranch"), parentId: "e2" },
        restoredAssistant("ActiveReply"),
      ];
    }

    for (const [title, restoreDefault] of [
      ["[#22105] The user-only tree filter selects the visible parent of the active assistant", false],
      ["[#22106] Returning to the default tree filter retains the selected user ancestor", true],
    ] as const) {
      await runScenario(title, async env => {
        const path = restoredTranscript(env, batch14TreeBranch());
        await withBatch14Tree(env, path, async (write, _see, output) => {
          const selected = (text: string) => new RegExp(`→ [^\\n]*${text}`);
          await waitUntil(() => selected("assistant: ActiveReply").test(Bun.stripANSI(output())), 2500, "initial assistant selection");
          let offset = output().length;
          write("\x15");
          await waitUntil(() => Bun.stripANSI(output().slice(offset)).includes("Filter: user"), 2500, "user-only filter");
          if (restoreDefault) {
            offset = output().length;
            write("\x04");
            await waitUntil(() => Bun.stripANSI(output().slice(offset)).includes("Filter: default"), 2500, "default filter");
          }
          write("\r");
          await waitUntil(() => Bun.stripANSI(output().slice(offset)).includes("Switch without summary"), 2500, "confirm branch");
          write("\r");
          await waitUntil(() => Bun.stripANSI(output()).includes("Switched branch leaf to e4"), 2500, "confirmed nearest user");
          write("\x03");
        });
        return "the selection followed the active ancestry through the filter transition";
      });
    }

    await runScenario("[#22113] An empty labeled filter preserves the active selection when returning to Default", async env => {
      const path = restoredTranscript(env, batch14TreeBranch());
      await withBatch14Tree(env, path, async (write, see, output) => {
        const selected = /→ [^\n]*assistant: ActiveReply/;
        await waitUntil(() => selected.test(Bun.stripANSI(output())), 2500, "initial selection");
        write("\x0c");
        await see("No matching tree entries");
        const offset = output().length;
        write("\x04");
        await waitUntil(() => selected.test(Bun.stripANSI(output().slice(offset))), 2500, "restored selection");
      });
      return "the empty overlay restored focus to the original assistant, including with a sibling in the tree";
    });

    await runScenario("[#22123] Live tree search accepts printable keys and backspaces from Kitty and xterm", async env => {
      const path = restoredTranscript(env, [user("alpha"), user("Edge:Case")]);
      await withBatch14Tree(env, path, async (write, _see, output) => {
        const offset = output().length;
        write("\x1b[27;2;69~\x1b[100u\x1b[103u\x1b[101u\x1b[27;2;58~\x1b[99:67;2u\x1b[27;2;127~\x1b[127;2u");
        await waitUntil(() => />\s*Edge(?!:)/.test(Bun.stripANSI(output().slice(offset))), 2500, "query decoded without removed suffix");
        write("\r");
        await waitUntil(() => Bun.stripANSI(output()).includes("Switch to entry e2:"), 2500, "search selected the intended entry");
        write("\r");
        await waitUntil(() => Bun.stripANSI(output()).includes("Switched branch leaf to e2"), 2500, "tree navigation completed");
        write("\x03");
      });
      return "both key encodings changed the live search and filtered the nonmatching user entry";
    });

    await runScenario("[#19393] Threshold compaction triggers above the reserve boundary and stays idle below it", async env => {
      await thresholdRun(env, 83_615, false);
      mock.reset();
      await thresholdRun(env, 83_617, true);
      return "the same live model retained both replies and requested a handoff only above the default 83,616-token threshold";
    });

    await runScenario("[#19396] A one-entry assistant transcript leaves no earlier history to compact", async env => {
      const path = restoredTranscript(env, [restoredAssistant("Only entry")]);
      const before = readSession(path).raw;
      await withStoreRpc(env, ["--session", path], async rpc => {
        await rejectedSessionCommand(rpc, "compact", { keepTail: 1 }, /Nothing to compact/i);
        assertConversation(await conversation(rpc), [["assistant", "Only entry"]]);
      });
      assert(mock.requests.length === 0 && readSession(path).raw === before, "no valid cut point was available");
      return "the only entry stayed active with no summary request";
    });

    await runScenario("[#19410] Automatic compaction in a large session selects a real conversation entry as its boundary", async env => {
      const path = restoredTranscript(env, batch13LargeHistory());
      const previous = readSession(path);
      mock.setTurns([{ text: "Recent reply", usage: { input: 115_000, output: 20 } }, { text: "Long transcript handoff" }]);
      await withStoreRpc(env, ["--session", path], rpc => settledPrompt(rpc, "Latest question " + "x".repeat(80_000)));
      const saved = readSession(path);
      const [compact] = compactions(saved.entries);
      const boundary = saved.entries.find(row => row.id === compact?.firstKeptEntryId);
      assert(mock.requests.length === 2 && compact?.summary === "Long transcript handoff" && boundary &&
        ["user", "assistant"].includes(entryRole(boundary)) && boundary.id !== previous.entries[0].id &&
        saved.raw.startsWith(previous.raw), JSON.stringify({ compact, boundary, requests: mock.requests.length }));
      return "the automatically generated handoff has an explicit boundary at a saved user or assistant";
    }, { settingsObj: { compaction: { enabled: true, reserveTokens: 60_000, keepRecentTokens: 300 } } });

    await runScenario("[#19395] Recent token differences move the cut through the saved conversation", async env => {
      const boundaryFor = async (recentSize: number) => {
        const path = restoredTranscript(env, Array.from({ length: 10 }, (_, i) => [
          user(`User ${i} ${"u".repeat(8000)}`), restoredAssistant(`Assistant ${i} ${"a".repeat(8000)}`, (i + 1) * 1000, 100),
        ]).flat());
        mock.setTurns([{ text: "Recent", usage: { input: 115_000, output: 20 } }, { text: "Context handoff" }]);
        await withStoreRpc(env, ["--session", path], rpc => settledPrompt(rpc, "Continue " + "x".repeat(recentSize)));
        const entries = readSession(path).entries;
        const [compact] = compactions(entries);
        const index = entries.findIndex(row => row.id === compact?.firstKeptEntryId);
        assert(index > 0 && ["user", "assistant"].includes(entryRole(entries[index])) && compact.summary === "Context handoff",
          JSON.stringify({ compact, index }));
        return index;
      };
      const longerTail = await boundaryFor(20_000);
      const shorterTail = await boundaryFor(80_000);
      assert(longerTail < shorterTail && mock.requests.length === 4, JSON.stringify({ longerTail, shorterTail }));
      return "the larger newest prompt moved the cut forward through the same source history";
    });

    function batch14SplitHistory(env: IsolatedEnv, priorSummary?: string) {
      return restoredTranscript(env, [
        ...(priorSummary ? [savedCompaction(priorSummary, "e1")] : []),
        user("Split turn question"), restoredAssistant("Kept assistant suffix"),
      ]);
    }

    await runScenario("[#19375] Custom compaction instructions are applied to the split turn prefix", async env => {
      const path = batch14SplitHistory(env, "previous checkpoint");
      mock.setTurns([{ text: "New prefix checkpoint" }]);
      await withStoreRpc(env, ["--session", path], rpc => sessionCommand(rpc, "compact", {
        keepTail: 1, customInstructions: "Focus on discovered constraints",
      }));
      assert(mock.requests.length === 1, JSON.stringify(mock.requests.length));
      const prompt = requestUserTexts(mock.requests[0]).join("\n");
      assert(requestMessagesJson(mock.requests[0]).includes("Focus on discovered constraints") && prompt.includes("Split turn question") &&
        !prompt.includes("Kept assistant suffix"), prompt);
      return "the single prefix request contains the custom instruction and excludes the kept suffix";
    });

    for (const [title, turn, error] of [
      ["[#19377] Tool calls from the split-turn summarizer leave the original transcript intact", summaryToolCall, /attempted to call a tool/i],
      ["[#19379] A length-limited split-turn summary leaves the original transcript intact", { text: "Partial prefix", finishReason: "length" }, /truncat|length|token cap/i],
    ] as const) {
      await runScenario(title, async env => {
        const path = batch14SplitHistory(env);
        const before = readSession(path).raw;
        mock.setTurns([turn]);
        await withStoreRpc(env, ["--session", path], async rpc => {
          await rejectedSessionCommand(rpc, "compact", { keepTail: 1 }, error);
          const data = await sessionCommand(rpc, "get_entries");
          assert(data.leafId === "e2" && compactions(data.entries as RpcRow[]).length === 0, JSON.stringify(data));
        });
        assert(mock.requests.length === 1 && readSession(path).raw === before &&
          requestUserTexts(mock.requests[0]).join("\n").includes("Split turn question"), "failure did not come from the split prefix request");
        return "the invalid response came from the prefix summarizer and no summary was saved";
      });
    }

    await runScenario("[#20970] Compaction retains the pending replacement of an already-answered input", async env => {
      const path = restoredTranscript(env, [
        user("Old request"), restoredAssistant("Old answer"), user("Original input"), restoredAssistant("Old attempt"),
        savedEdit("e3", "NEW-INSTRUCTION ".repeat(100)), savedEdit("e4", null), { type: "custom", customType: "bookkeeping" },
      ]);
      mock.setTurns([{ text: "Prior work summarized" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 1 });
        const row = compactions(await savedRows(rpc))[0];
        assert(row?.firstKeptEntryId === "e3", JSON.stringify(row));
        assertConversation(await conversation(rpc), [summaryMessage("Prior work summarized"), ["user", "NEW-INSTRUCTION ".repeat(100)]]);
      });
      assert(mock.requests.length === 1 && !requestUserTexts(mock.requests[0]).join("\n").includes("NEW-INSTRUCTION"),
        "the pending replacement reached the summary instead of the retained conversation");
      return "the replacement remained the first retained entry despite the omitted answer and metadata";
    });

    await runScenario("[#20972] Omitting a custom message does not make its preceding unanswered user eligible for compaction", async env => {
      const message = "unanswered input ".repeat(100);
      const path = restoredTranscript(env, [
        user(message), { type: "custom_message", customType: "temporary", content: "temporary context", display: false },
        savedEdit("e2", null),
      ]);
      const before = readSession(path).raw;
      await withStoreRpc(env, ["--session", path], async rpc => {
        await rejectedSessionCommand(rpc, "compact", { keepTail: 1 }, /Nothing to compact/i);
        assertConversation(await conversation(rpc), [["user", message]]);
      });
      assert(mock.requests.length === 0 && readSession(path).raw === before, "the pending user turn was summarized");
      return "the omitted context entry was not treated as an assistant recovery attempt";
    });

    await runScenario("[#19252] A branch summary forwards thinking effort only when the selected model supports it", async env => {
      for (const [id, thinking, expected] of [
        ["reasoning-model", "high", "high"], ["reasoning-model", "off", undefined], ["mock-model", "high", undefined],
      ] as const) {
        const path = compactableHistory(env);
        mock.setTurns([{ text: treeHandoff }]);
        const row = await batch14BranchSummary(env, path, id, thinking);
        const { body } = mock.requests.at(-1)!;
        assert(row.summary === treeHandoff && body.model === id && body.reasoning_effort === expected, JSON.stringify({ row, body }));
      }
      assert(mock.requests.length === 3, JSON.stringify(mock.requests.length));
      return "all three summary calls used the selected model and only the enabled reasoning model sent an effort";
    });

    await runScenario("[#21557] In-memory cloning copies the current branch through the leaf without saving a fork", async env => {
      const source = restoredTranscript(env, [
        user("Root"), restoredAssistant("Shared response"), user("Sibling prompt"),
        { ...user("Active prompt"), parentId: "e2" }, restoredAssistant("Active answer"),
      ]);
      const before = readSession(source);
      mock.setTurns([{ text: "Answer in the clone" }]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: source });
        const result = await sessionCommand(rpc, "clone");
        assert(result.cancelled === false && result.sessionFile === null && result.sessionId !== before.header.id, JSON.stringify(result));
        const rows = await savedRows(rpc);
        assert(Bun.deepEquals(rows, before.entries.filter(row => row.id !== "e3")), JSON.stringify(rows));
        await settledPrompt(rpc, "Clone follow-up");
      });
      const history = requestUserTexts(mock.requests[0]);
      assert(Bun.deepEquals(history, ["Root", "Active prompt", "Clone follow-up"]) &&
        readSession(source).raw === before.raw && jsonlFiles(env).length === 1, JSON.stringify(history));
      return "the clone had a distinct identity, preserved the active ancestry and wrote no file";
    });

    await runScenario("[#21070] Appending after in-memory restoration keeps the source transcript untouched", async env => {
      const path = restoredTranscript(env, [user("hello"), restoredAssistant("answer"), user("next")]);
      const before = readSession(path);
      mock.setTurns([{ text: "In-memory response" }]);
      await withStoreRpc(env, ["--no-session"], async rpc => {
        await sessionCommand(rpc, "switch_session", { sessionPath: path });
        await sessionCommand(rpc, "fork", { entryId: "e3" });
        assert((await sessionCommand(rpc, "get_state")).sessionFile === null, "the cloned prefix has a backing path");
        await settledPrompt(rpc, "continued");
        assertConversation(await conversation(rpc), [
          ["user", "hello"], ["assistant", "answer"], ["user", "continued"], ["assistant", "In-memory response"],
        ]);
      });
      assert(readSession(path).raw === before.raw && jsonlFiles(env).length === 1, "the in-memory append changed disk state");
      return "the restored conversation continued in memory while the source bytes stayed intact";
    });

    await runScenario("[#21559] Switching to a session from another cwd updates relative output and future session headers", async env => {
      const source = restoredTranscript(env, [user("First workspace"), restoredAssistant("First reply")]);
      const other = join(env.root, "second");
      mkdirSync(other);
      const destination = batch13SessionFile(env, env.sessionsDir, "other-cwd", "Second workspace", { cwd: other });
      await withStoreRpc(env, ["--session", source], async rpc => {
        assert((await sessionCommand(rpc, "export_html", { outputPath: "before.html" })).path === join(env.cwd, "before.html"),
          "the original session did not use the original cwd");
        await sessionCommand(rpc, "switch_session", { sessionPath: destination });
        const next = await sessionCommand(rpc, "export_html", { outputPath: "after.html" });
        assert(next.path === join(other, "after.html") && readFileSync(String(next.path), "utf8").includes("Second workspace"), JSON.stringify(next));
        await sessionCommand(rpc, "new_session");
        const state = await sessionCommand(rpc, "get_state");
        mock.setTurns([{ text: "New session reply" }]);
        await settledPrompt(rpc, "Begin in new cwd");
        assert(typeof state.sessionFile === "string" && readSession(state.sessionFile).header.cwd === other, JSON.stringify(state));
      });
      return "relative export and the next persisted session both used the destination cwd";
    });

    await runScenario("[#21849] A custom tool keeps the same declarative schema when its session JSONL is reopened", async env => {
      const path = restoredTranscript(env, []);
      const ext = fixture(env.root, "plain.mjs", `export default pi => pi.registerTool({
        name: "plain", label: "Plain", description: "Plain tool", parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [], details: {} })
      });`);
      mock.setTurns([{ text: "First" }, { text: "Second" }]);
      for (const text of ["one", "two"]) {
        await withStoreRpc(env, ["--session", path, "--tools", "plain", "--extension", ext], rpc => settledPrompt(rpc, text));
      }
      const declarations = mock.requests.map(req => (req.body.tools as RpcRow[]).find(tool => (tool.function as RpcRow)?.name === "plain"));
      const savedSystems = readSession(path).entries.filter(row => entryRole(row) === "system");
      const declaration = declarations[0]?.function as RpcRow;
      assert(savedSystems.length === 1 && declarations.length === 2 && declaration?.description === "Plain tool" &&
        !Object.hasOwn(declaration, "execute") && !Object.hasOwn(declaration, "constrainedSampling") &&
        Bun.deepEquals(declarations[0], declarations[1]), JSON.stringify({ declarations, savedSystems }));
      return "the executable remained registered while only its declarative schema survived on the wire";
    });

    function batch14Settings(env: IsolatedEnv, settings: RpcRow) {
      writeFileSync(env.settingsJsonPath, JSON.stringify(defaultSettingsObj(settings)));
    }

    await runScenario("[case-21153] Default compaction settings use the built-in reserve and keep window", async env => {
      const history = [user("Earlier question"), assistant("Earlier reply")];
      const recent = "Keep recent " + "x".repeat(80_000);
      batch14Settings(env, {});
      for (const [usage, expectSummary] of [[111_616, false], [111_617, true]] as const) {
        const path = restoredTranscript(env, history);
        const start = mock.requests.length;
        mock.setTurns([{ text: "Reply", usage: { input: usage - 1, output: 1, total: usage } },
          ...(expectSummary ? [{ text: "Default handoff" }] : [])]);
        await withStoreRpc(env, ["--session", path], async rpc => {
          assert((await sessionCommand(rpc, "get_state")).autoCompactionEnabled === true, "default compaction disabled");
          await settledPrompt(rpc, recent);
        });
        const summaries = compactions(readSession(path).entries);
        assert(mock.requests.length - start === 1 + Number(expectSummary) && summaries.length === Number(expectSummary) &&
          (!expectSummary || summaries[0].summary === "Default handoff"), JSON.stringify(summaries));
      }
      return "default automatic compaction first ran one token above the default reserve boundary";
    });

    await runScenario("[#21789] A session_tree hook can continue from the newly selected history", async env => {
      const path = compactableHistory(env);
      const ext = fixture(env.root, "tree-continue.mjs", `
        export default pi => pi.on("session_tree", () => pi.sendUserMessage("Continue selected branch"));
      `);
      mock.setTurns([{ text: "Continued from hook" }]);
      await withParityTui(env, [...batch13TuiFlags(path), "--extension", ext], async (write, see) => {
        await openSummaryChoice(write, see, "Earlier answer");
        write("\r");
        await see("Switched branch leaf to e2");
        await waitUntil(() => entryMessageText(readSession(path).entries.at(-1)!) === "Continued from hook", 4000, "hook continuation");
      });
      const rows = readSession(path).entries;
      const next = rows.find(row => entryMessageText(row) === "Continue selected branch");
      assert(mock.requests.length === 1 && Bun.deepEquals(requestUserTexts(mock.requests[0]), ["Earlier question", "Continue selected branch"]) &&
        (next?.parentId === "e2" || rows.some(row => row.id === next?.parentId && row.parentId === "e2" && entryRole(row) === "system")),
        JSON.stringify({ next, requests: mock.requests.map(requestUserTexts) }));
      return "the hook started a real turn linked to the selected branch and excluded the abandoned question";
    });

    await runScenario("[#21786] A prompt submitted while a branch summary is held is rejected without being queued", async env => {
      const path = compactableHistory(env);
      const gate = makeGate();
      mock.setTurns([{ text: treeHandoff, hold: gate.hold }]);
      await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
        try {
          await openSummaryChoice(write, see, "Earlier answer");
          write("\x1b[B\r");
          await waitUntil(() => mock.requests.length === 1, 4000, "held summary request");
          write("Prompt during branch summary\r");
          await see("Wait for the current compaction or branch summarization");
        } finally {
          gate.release();
        }
        await see("Switched branch leaf to e2");
      });
      assert(mock.requests.length === 1 && branchSummaryRows(path)[0]?.summary === treeHandoff &&
        !readSession(path).raw.includes("Prompt during branch summary"), "a rejected prompt changed the stored session");
      return "the in-progress summary finished while the intervening prompt neither reached the provider nor entered JSONL";
    });

    await runScenario("[#21585] A turn after tree navigation records the live thinking level on the selected branch", async env => {
      const reasoningReply = (text: string) => {
        const entry = restoredAssistant(text);
        entry.message.model = "reasoning-model";
        return entry;
      };
      const path = restoredTranscript(env, [
        { type: "model_change", provider: "s9-oai", modelId: "reasoning-model" }, thinkingChange("high"),
        user("First question"), reasoningReply("First answer"), thinkingChange("low"),
        user("Sibling question"), reasoningReply("Sibling answer"),
      ]);
      mock.setTurns([{ text: "Selected branch answer" }]);
      await withParityTui(env, [...batch13TuiFlags(path), "--model", "reasoning-model", "--thinking", "low"], async (write, see) => {
        await see("s9-oai/reasoning-model");
        write("/tree\r");
        await see("Session Tree");
        write("First answer\r");
        await see("Switch without summary");
        write("\r");
        await see("Switched branch leaf to e4");
        write("Selected branch question\r");
        await waitUntil(() => entryMessageText(readSession(path).entries.at(-1)!) === "Selected branch answer", 4000, "selected branch reply");
      });
      const changes = readSession(path).entries.filter(row => row.type === "thinking_level_change");
      assert(Bun.deepEquals(changes.map(row => row.thinkingLevel), ["high", "low", "low"]) && changes.at(-1)?.parentId === "e4" &&
        mock.requests.length === 1 && mock.requests[0].body.reasoning_effort === "low" &&
        !requestMessagesJson(mock.requests[0]).includes("Sibling question"), JSON.stringify(changes));
      return "the low effort was used on the wire and re-recorded where the original branch had high";
    });

    await runScenario("[#21343] A nonretryable response after a retry closes bookkeeping without starting another attempt", async env => {
      const path = compactableHistory(env);
      mock.setTurns([retryableFailure, nonRetryableFailure]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Fails after retry");
        const events = rpc.transcript.filter(row => row.type === "auto_retry_start" || row.type === "auto_retry_end");
        assert(Bun.deepEquals(events.map(row => [row.type, row.attempt, row.success]), [
          ["auto_retry_start", 1, undefined], ["auto_retry_end", 1, false],
        ]) && typeof events[1].finalError === "string", JSON.stringify(events));
        const state = await sessionCommand(rpc, "get_state");
        assert(state.isStreaming === false, JSON.stringify(state));
      });
      assert(mock.requests.length === 2 && (readSession(path).entries.at(-1)?.message as RpcRow)?.stopReason === "error", "nonretryable result did not settle");
      return "the one retry emitted a final failure and no further provider request";
    }, { settingsObj: liveRetries });

    await runScenario("[case-19015] A provider network_error finish reason retries the same stored conversation", async env => {
      const path = compactableHistory(env);
      mock.setTurns([{ finishReason: "network_error" }, { text: "Recovered after network error" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "New question");
        const start = rpc.transcript.find(row => row.type === "auto_retry_start");
        assert(start?.attempt === 1 && /network_error/i.test(String(start.errorMessage)), JSON.stringify(start));
      });
      assert(mock.requests.length === 2 && Bun.deepEquals(mock.requests.map(req => requestUserTexts(req).at(-1)), ["New question", "New question"]) &&
        entryMessageText(readSession(path).entries.at(-1)!) === "Recovered after network error", "network failure did not recover");
      return "the retry reused the pending question and saved the successful provider response";
    }, { settingsObj: liveRetries });

    await runScenario("[case-20883] An RPC command error leaves subsequent JSONL frames independently parseable", async env => {
      await withStoreRpc(env, ["--no-session"], async rpc => {
        rpc.send({ type: "switch_session", id: "bad-switch", sessionPath: "" });
        rpc.send({ type: "get_state", id: "after-error" });
        const bad = await rpc.waitForResponse("bad-switch");
        const good = await rpc.waitForResponse("after-error");
        assert(bad.success === false && /requires.*sessionPath/i.test(String(bad.error)) &&
          good.success === true && (good.data as RpcRow).sessionFile === null, JSON.stringify({ bad, good }));
      });
      return "the failing command's frame did not consume or corrupt the following request";
    });

    await runScenario("[#21003] A valid caller-supplied ID replaces the generated ID before the first write", async env => {
      const id = "my-session";
      mock.setTurns([{ text: "First response" }]);
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session-id", id], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(state.sessionId === id && typeof state.sessionFile === "string", JSON.stringify(state));
        await settledPrompt(rpc, "First question");
        assert(readSession(state.sessionFile).header.id === id, "generated ID replaced the requested ID in the header");
      });
      await withStoreRpc(env, ["--session-dir", env.sessionsDir, "--session-id", id], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionId === id, "explicit ID changed on reopen");
        assertConversation(await conversation(rpc), [["user", "First question"], ["assistant", "First response"]]);
      });
      assert(jsonlFiles(env).length === 1, "explicit ID created another transcript on reopen");
      return "creation, persistence, and lookup all used the caller's supplied ID";
    });

    async function batch14Import(write: (input: string) => void, see: (text: string) => Promise<void>, source: string) {
      write(`/import "${source}"\r`);
      await see("Import Session");
      write("\r");
    }

    await runScenario("[#21550] Import with a missing session cwd leaves no copy and can be retried after the directory is restored", async env => {
      const sourceDir = join(env.root, "import");
      const missing = join(env.root, "renamed-away");
      const source = batch13SessionFile(env, sourceDir, "orphan", "Imported question", { cwd: missing });
      const before = readSession(source).raw;
      const destination = join(env.sessionsDir, "orphan.jsonl");
      await withParityTui(env, [...cliArgs("s9-oai", "mock-model"), "--session-dir", env.sessionsDir], async (write, see) => {
        await see("s9-oai/mock-model");
        await batch14Import(write, see, source);
        await see("Session working directory does not exist");
        assert(!existsSync(destination) && walkFiles(env.sessionsDir, ".jsonl").length === 0, "failed import left a copied transcript");
      });
      mkdirSync(missing);
      await withParityTui(env, [...cliArgs("s9-oai", "mock-model"), "--session-dir", env.sessionsDir], async (write, see) => {
        await see("s9-oai/mock-model");
        await batch14Import(write, see, source);
        await see("Imported session copy");
      });
      assert(readSession(source).raw === before && readSession(destination).raw === before && walkFiles(env.sessionsDir, ".jsonl").length === 1,
        "retry used a suffixed destination or altered the original transcript");
      return "the failed attempt left no residue, and retry copied exactly one transcript at the intended name";
    });

    await runScenario("[#21551] Import preserves the stored session when a different transcript has the same filename", async env => {
      const stored = batch13SessionFile(env, env.sessionsDir, "collision", "Stored question");
      const source = batch13SessionFile(env, join(env.root, "import"), "collision", "Imported question");
      const storedRaw = readSession(stored).raw;
      const imported = readSession(source);
      writeBatch14Session(source, { ...imported.header, id: "imported" }, imported.entries);
      const sourceRaw = readSession(source).raw;
      await withParityTui(env, [...cliArgs("s9-oai", "mock-model"), "--session-dir", env.sessionsDir], async (write, see) => {
        await see("s9-oai/mock-model");
        await batch14Import(write, see, source);
        await see("Imported session copy");
      });
      const destination = join(env.sessionsDir, "collision-1.jsonl");
      assert(readSession(stored).raw === storedRaw && readSession(source).raw === sourceRaw &&
        readSession(destination).raw === sourceRaw && walkFiles(env.sessionsDir, ".jsonl").length === 2, "import overwrote the stored session");
      return "the incoming transcript was stored under a new filename and both original files retained their bytes";
    });

    await runScenario("[#21340] A length-truncated tool call is retained as context for natural continuation without executing it", async env => {
      const marker = join(env.cwd, "ran");
      const ext = fixture(env.root, "truncated-tool.mjs", `
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerTool({
          name: "partial_tool", label: "Partial tool", description: "Records execution",
          parameters: { type: "object", properties: { value: { type: "string" } } },
          execute: async () => {
            writeFileSync(${JSON.stringify(marker)}, "executed");
            return { content: [{ type: "text", text: "Executed" }] };
          },
        });
      `);
      const path = restoredTranscript(env, []);
      mock.setTurns([
        { toolCalls: [{ id: "partial", name: "partial_tool", arguments: { value: "partial" } }], finishReason: "length" },
        { text: "Completed natural continuation" },
      ]);
      await withStoreRpc(env, ["--session", path, "--extension", ext, "--tools", "partial_tool"], rpc => settledPrompt(rpc, "Start"));
      const entries = readSession(path).entries;
      assert(mock.requests.length === 2 && !existsSync(marker) && requestMessagesJson(mock.requests[1]).includes("may be truncated") &&
        !entries.some(row => row.type === "context_edit") && entryMessageText(entries.at(-1)!) === "Completed natural continuation",
        JSON.stringify({ ran: existsSync(marker), requests: mock.requests.length, entries: entries.map(row => [row.id, row.type]) }));
      return "the continuation received the partial-attempt hint without tool execution or a recovery edit";
    }, { settingsObj: { autoCompact: false } });

    await runScenario("[#21344] A saved replacement of a partial assistant is omitted using its original source ID", async env => {
      const reply = restoredAssistant("original partial", 100, 1);
      const path = restoredTranscript(env, [
        user("Original input"), { ...reply, message: { ...reply.message, stopReason: "length" } },
        savedEdit("e2", "edited partial"),
      ]);
      mock.setTurns([{ text: "New answer" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Next prompt");
        const edits = (await savedRows(rpc)).filter(row => row.type === "context_edit" && row.targetId === "e2");
        assert(edits.length === 2 && edits.at(-1)?.replacement === null, JSON.stringify(edits));
        const messages = await conversation(rpc);
        assert(!messages.some(row => contentText(row.content) === "edited partial"), JSON.stringify(messages));
      });
      assert(mock.requests.length === 1 && !requestMessagesJson(mock.requests[0]).includes("edited partial"), "the edited partial reached the provider");
      return "the live recovery appended an omission against the stored assistant ID and removed the replacement from context";
    }, { settingsObj: { autoCompact: false } });

    await runScenario("[#21348] A failed recovery compaction keeps the saved omission and does not retry generation", async env => {
      const path = restoredTranscript(env, []);
      mock.setTurns([
        { text: "Partial response", finishReason: "length", usage: { input: 80, output: 4 } },
        { httpStatus: 400, httpBody: '{"error":{"message":"summary failed"}}' },
        { text: "Must not retry" },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Pending input " + "x".repeat(5000));
        const rows = await savedRows(rpc);
        const partial = rows.find(row => entryMessageText(row) === "Partial response");
        assert(partial && rows.some(row => row.type === "context_edit" && row.targetId === partial.id && row.replacement === null) &&
          compactions(rows).length === 0 && !(await conversation(rpc)).some(row => contentText(row.content) === "Partial response"), JSON.stringify(rows.map(row => [row.id, row.type])));
      });
      assert(mock.requests.length === 2 && compactions(readSession(path).entries).length === 0, "failed recovery retried or wrote a handoff");
      return "the partial response was preserved on disk and omitted from context after the failed summary";
    }, { settingsObj: { retry: { enabled: false, maxRetries: 0 } } });

    function batch14CachedReply(text: string, read: number, written: number, timestamp: number, options: {
      model?: string; input?: number;
    } = {}) {
      const reply = restoredAssistant(text);
      const input = options.input ?? 0;
      const cacheRead = read * 0.3 / 1_000_000;
      const cacheWrite = written * 3.75 / 1_000_000;
      return { ...reply, message: {
        ...reply.message, model: options.model ?? reply.message.model, timestamp,
        usage: { input, cacheRead: read, cacheWrite: written, output: 10, totalTokens: input + read + written + 10,
          cost: { input: 0, output: 0, cacheRead, cacheWrite, total: cacheRead + cacheWrite } },
      } };
    }

    async function batch14CacheWaste(env: IsolatedEnv, messages: RpcRow[], count: number, missed: number, cost: number) {
      const config = defaultModelsConfig(mock.origin);
      for (const model of config.providers["s9-oai"].models) {
        Object.assign(model, { cost: { input: 0, output: 0, cacheRead: 0.3, cacheWrite: 3.75 } });
      }
      writeFileSync(env.modelsJsonPath, JSON.stringify(config));
      const path = restoredTranscript(env, messages);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const stats = await sessionCommand(rpc, "get_session_stats");
        const waste = stats.cacheWaste as RpcRow;
        assert(waste?.missCount === count && waste.missedTokens === missed && typeof waste.missedCost === "number" &&
          Math.abs(waste.missedCost - cost) < 0.000_01, JSON.stringify(waste));
      });
    }

    const batch14CacheStart = batch14CachedReply("First reply", 0, 100_000, 0);

    const batch14CacheHit = batch14CachedReply("Cached reply", 100_000, 5000, 60_000);

    const batch14CacheMiss = batch14CachedReply("Third reply", 0, 110_000, 120_000);

    await runScenario("[#19263] Session stats distinguish a cache hit from a subsequent full miss and price the rebilled tokens", async env => {
      await batch14CacheWaste(env, [batch14CacheStart, batch14CacheHit, batch14CacheMiss], 1, 105_000, 0.36225);
      return "the full miss charged the 105,000-token shared prefix at write price minus cache-read price";
    });

    await runScenario("[#19264] Session cache stats report zero waste when the previous prefix is fully cached", async env => {
      await batch14CacheWaste(env, [batch14CacheStart, batch14CacheHit], 0, 0, 0);
      return "writing a new suffix did not count as a miss on the fully cached prefix";
    });

    await runScenario("[#19265] Cache waste accounting starts over at a compaction boundary", async env => {
      const postReset = batch14CachedReply("After compaction", 0, 20_000, 120_000);
      await batch14CacheWaste(env, [batch14CacheStart, postReset], 1, 20_000, 0.069);
      await batch14CacheWaste(env, [batch14CacheStart, savedCompaction("Checkpoint", "e1"), postReset], 0, 0, 0);
      return "the first request after the handoff was not compared with the previously billed prefix";
    });

    await runScenario("[#19266] A model switch still counts cache misses from a previously billed prefix", async env => {
      const switched = batch14CachedReply("Different model", 0, 100_000, 60_000, { model: "alt-model" });
      await batch14CacheWaste(env, [batch14CacheStart, switched], 1, 100_000, 0.345);
      return "changing models did not erase the previous 100,000-token prefix from waste accounting";
    });

    await runScenario("[#19267] A provider that reports no cache activity contributes no session cache waste", async env => {
      await batch14CacheWaste(env, [
        batch14CachedReply("First response", 0, 0, 0, { input: 100_000 }),
        batch14CachedReply("Second response", 0, 0, 60_000, { input: 110_000 }),
      ], 0, 0, 0);
      return "ordinary prompt tokens alone did not produce an apparent cache miss";
    });

    await runScenario("[#19270] The reopened transcript identifies a cache miss caused by a model switch", async env => {
      const path = restoredTranscript(env, [
        batch14CacheStart, batch14CacheHit, batch14CachedReply("New model reply", 0, 110_000, 120_000, { model: "alt-model" }),
      ]);
      await withParityTui(env, batch13TuiFlags(path), async (_write, see) => {
        await see("Cache miss: 105k tokens re-billed (model changed)");
      });
      return "the transcript's cache notice classified the miss as a model change";
    });

    function batch14CacheUsage(kind: string) {
      return { type: "usage", kind, provider: "s9-oai", model: "mock-model", usage: {
        input: 0, output: 0, cacheRead: 100_000, cacheWrite: 0, totalTokens: 100_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      } };
    }

    await runScenario("[#19271] Only a saved cache_warm usage entry refreshes the cache miss reference time", async env => {
      for (const [kind, expected] of [["cache_warm", "prefix miss"], ["custom_operation", "idle > 5m"]]) {
        const path = restoredTranscript(env, [
          batch14CacheStart, batch14CacheUsage(kind), batch14CachedReply("Late reply", 0, 110_000, 600_000),
        ]);
        const saved = readSession(path);
        saved.entries[1].timestamp = new Date(500_000).toISOString();
        writeBatch14Session(path, saved.header, saved.entries);
        await withParityTui(env, batch13TuiFlags(path), async (_write, see) => {
          await see(`Cache miss: 100k tokens re-billed (${expected})`);
        });
      }
      return "only a warm write within the cache interval prevented an idle-expiration diagnosis";
    });

    await runScenario("[#19274] A transcript's first provider response does not report a cache miss", async env => {
      const path = restoredTranscript(env, [user("First question"), batch14CacheStart]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        const stats = await sessionCommand(rpc, "get_session_stats");
        assert(stats.assistantMessages === 1 && Bun.deepEquals(stats.cacheWaste, { missedTokens: 0, missedCost: 0, missCount: 0 }) &&
          (stats.tokens as RpcRow).cacheWrite === 100_000, JSON.stringify(stats));
      });
      await withParityTui(env, batch13TuiFlags(path), async (_write, see, output) => {
        await see("First reply");
        assert(!output().includes("Cache miss:"), Bun.stripANSI(output()).slice(-1800));
      });
      return "the initial cache write appeared in session usage without a miss or waste notice";
    });

    await runScenario("[#21144] Session sharing reports a missing temp directory and keeps the session usable", async env => {
      const path = compactableHistory(env);
      const missing = join(env.root, "missing-parent", "tmp");
      env.env.TMPDIR = missing;
      const before = readSession(path).raw;
      await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
        await see("s9-oai/mock-model");
        write("/share\r");
        await see("Failed to export session: ENOENT");
        write("/tree\r");
        await see("Session Tree");
        write("\x03");
      });
      assert(!existsSync(missing) && readSession(path).raw === before && mock.requests.length === 0, "failed sharing changed the session");
      return "the tempfile error was visible and the editor could still open the same session tree";
    });

    await runScenario("[#21145] Forcing Radius session sharing reports missing credentials before uploading", async env => {
      const path = compactableHistory(env);
      const before = readSession(path).raw;
      batch14Settings(env, { sessionShareDestination: "radius" });
      env.env.TMPDIR = env.root;
      await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
        await see("s9-oai/mock-model");
        write("/share\r");
        await see("Radius authentication is not configured");
      });
      assert(readSession(path).raw === before && !readdirSync(env.root).some(file => file.startsWith("pi-share-")),
        "the failed upload changed the source or leaked an export");
      return "the requested destination reported its own login requirement and cleaned the temporary export";
    });

    await runScenario("[#19834] Interactive compaction renders the kept transcript before the latest summary cost", async env => {
      const path = restoredTranscript(env, [
        user("Removed first question"), restoredAssistant("Removed first reply"),
        user("Kept first question"), restoredAssistant("Kept first reply"),
        user("Kept second question"), restoredAssistant("Kept second reply"),
      ]);
      batch14Settings(env, { notices: { compactionCosts: true } });
      mock.setTurns([{ text: "Terminal handoff", usage: { input: 100, output: 10, total: 110 } }]);
      await withParityTui(env, batch13TuiFlags(path), async (write, see, output) => {
        await see("s9-oai/mock-model");
        const offset = output().length;
        write("/compact\r");
        await see("110 tokens billed");
        const screen = Bun.stripANSI(output().slice(offset));
        assert(/Kept first question[\s\S]*Kept second reply[\s\S]*\[compaction\][\s\S]*110 tokens billed/.test(screen) &&
          !screen.includes("Removed first question"), screen.slice(-2200));
      });
      const row = compactions(readSession(path).entries)[0];
      assert(mock.requests.length === 1 && row?.firstKeptEntryId === "e3" &&
        (row.usage as RpcRow)?.totalTokens === 110, JSON.stringify(row));
      return "the live transcript displayed the kept turns, the fresh handoff, and its actual billed cost in order";
    });

    await runScenario("[#22108] The terminal exposes the tree search cursor only while the search can take input", async env => {
      const path = compactableHistory(env);
      await withParityTui(env, batch13TuiFlags(path), async (write, see, output) => {
        await see("s9-oai/mock-model");
        let offset = output().length;
        write("/tree\r");
        await see("Search tree entries...");
        await waitUntil(() => output().slice(offset).includes("\x1b[?25h"), 2500, "visible tree cursor");
        offset = output().length;
        write("Earlier answer\r");
        await see("Switch without summary");
        const raw = output().slice(offset);
        assert(raw.includes("\x1b[?25l") && raw.lastIndexOf("\x1b[?25l") > raw.lastIndexOf("\x1b[?25h"),
          JSON.stringify(raw.slice(-1200)));
        write("\r");
        await see("Switched branch leaf to e2");
      });
      return "the search input showed a cursor and the following confirmation hid it";
    });

    function batch14OscLink(url: string, text: string, end = "\x1b\\") {
      return `\x1b]8;;${url}${end}${text}\x1b]8;;${end}`;
    }

    await runScenario("[case-19544] Exported tool output renders OSC 8 links using both terminal terminators", async env => {
      const https = batch14OscLink("https://example.com/a?b=1&c=2", "\x1b[4mdocs\x1b[24m");
      const mail = batch14OscLink("mailto:me@example.com", "mail", "\x07");
      const html = await exportRestoredHtml(env, historyWithTool(`see ${https}.\n${mail}`));
      assert(html.includes('see <a href="https://example.com/a?b=1&amp;c=2"><span style="text-decoration:underline">docs</span></a>.') &&
        html.includes('<a href="mailto:me@example.com">mail</a>'), "exported tool result lost a hyperlink or its underline");
      return "both OSC terminators became escaped HTML anchors in the standalone transcript";
    });

    await runScenario("[case-19545] Export closes an unterminated styled hyperlink at the end of its tool-result line", async env => {
      const html = await exportRestoredHtml(env, historyWithTool("\x1b[31mred \x1b]8;;https://example.com\x1b\\link\nNext line"));
      const expected = '<span style="color:#800000">red </span><a href="https://example.com"><span style="color:#800000">link</span></a>';
      assert(html.includes(expected) && html.includes('</a></div><div class="ansi-line">Next line</div>'),
        "the hyperlink or its style crossed into the next line");
      return "the colored text was nested correctly and the next line was outside the anchor";
    });

    await runScenario("[case-19557] HTML export and the provider use the same stored system instruction text", async env => {
      const system = systemInstruction("Initial instructions", {
        sections: { rules: "Keep the answer concise.", project_context: "Workspace rules." },
      });
      const path = restoredTranscript(env, [system, user("Question"), restoredAssistant("Answer")]);
      const out = join(env.root, "system.html");
      mock.setTurns([{ text: "Followed instructions" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "export_html", { outputPath: out });
        await settledPrompt(rpc, "Continue");
      });
      assert(mock.requests.length === 1, JSON.stringify(mock.requests.length));
      const text = providerSystemMessages(mock.requests[0]).map(row => String(row.content)).join("\n");
      const html = readFileSync(out, "utf8").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
      const expected = /Initial instructions[\s\S]*Keep the answer concise\.[\s\S]*Workspace rules\./;
      assert(expected.test(text) && expected.test(html.match(/<article class="msg system"[\s\S]*?<\/article>/)?.[0] ?? ""), JSON.stringify(text));
      return "the generated transcript and the provider request used the same instruction content and section order";
    });

    await runScenario("[case-22016] A saved bash tool result references the full spill file when only line count is exceeded", async env => {
      const path = restoredTranscript(env, []);
      mock.setTurns([{ toolCalls: [{ id: "line-limit", name: "bash", arguments: { command: "seq 3000" } }] }, { text: "Done" }]);
      let fullPath: string | undefined;
      try {
        await withStoreRpc(env, ["--session", path, "--tools", "bash"], async rpc => {
          await settledPrompt(rpc, "Run a line-heavy command");
          const event = rpc.transcript.find(row => row.type === "tool_execution_end" && row.toolCallId === "line-limit");
          const result = event?.result as RpcRow;
          const details = result?.details as RpcRow;
          const truncation = details?.truncation as RpcRow;
          const tool = entriesOfRole(readSession(path).entries, "toolResult")[0];
          const text = contentText((tool?.message as RpcRow)?.content);
          fullPath = text.match(/Full output: (\/tmp\/pi-bash-[a-z0-9]+\.log)\]/)?.[1];
          assert(fullPath && mock.requests.length === 2 && details?.fullOutputPath === fullPath &&
            truncation?.truncated === true && truncation.truncatedBy === "lines" && text.includes("Showing lines 1001-3000 of 3000"),
            JSON.stringify({ details, summary: text.slice(-200) }));
          assert(readFileSync(fullPath, "utf8") === Array.from({ length: 3000 }, (_, i) => String(i + 1)).join("\n") + "\n",
            "the spill file omitted part of the shell output");
        });
      } finally {
        if (fullPath) rmSync(fullPath, { force: true });
      }
      return "both the live tool event and stored result pointed to the full output before cleanup";
    });

    function batch14ResumeReports(output: string) {
      return [...output.matchAll(/\x1b\]7577;([^\x1b]*?)\x1b\\/g)].map(match => {
        const fields = new Map(match[1].split(":").map(field => {
          const eq = field.indexOf("=");
          return [field.slice(0, eq), field.slice(eq + 1)];
        }));
        const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
        return { argv: fields.get("argv")?.split(",").map(decode), cwd: fields.has("cwd") ? decode(fields.get("cwd")!) : undefined,
          clear: fields.get("clear") === "1" };
      });
    }

    await runScenario("[#19742] A terminal resume report keeps the caller's resource flags in their original form", async env => {
      const path = compactableHistory(env);
      env.env.OSC7577_TOKEN = "local-resume-test";
      const extension = fixture(env.cwd, "resume.mjs", "export default () => {};");
      const flags = ["-t", "read", "-e", "./resume.mjs"];
      await withParityTui(env, ["--session", path, ...flags], async (_write, see, output) => {
        await see("s9-oai/mock-model");
        const report = batch14ResumeReports(output()).find(row => row.argv);
        assert(report?.cwd === env.cwd && Bun.deepEquals(report.argv?.slice(1), ["--session", path, ...flags]) &&
          existsSync(extension), JSON.stringify(report));
      });
      return "the reported resume argv retained the typed flag spellings and resolved them from the recorded cwd";
    });

    await runScenario("[#19741] A live in-memory conversation has no terminal resume command even after a completed turn", async env => {
      env.env.OSC7577_TOKEN = "local-resume-test";
      mock.setTurns([{ text: ["Memory reply"] }]);
      const output = await withParityTui(env, ["--no-session", ...cliArgs("s9-oai", "mock-model", noTools())], async (write, see, capture) => {
        await see("s9-oai/mock-model");
        write("Temporary turn\r");
        await see("Memory reply");
        return capture;
      });
      assert(mock.requests.length === 1 && jsonlFiles(env).length === 0 &&
        batch14ResumeReports(output()).every(row => row.argv === undefined) && !Bun.stripANSI(output()).includes("To resume this session"),
        "an in-memory turn produced a persisted resume action");
      return "the real provider answered but the terminal and the filesystem exposed no resume destination";
    });

    await runScenario("[#19737] A session file outside the lookup directory remains resumable by its absolute path", async env => {
      const path = batch13SessionFile(env, join(env.root, "other-storage"), "outside", "External transcript");
      env.env.OSC7577_TOKEN = "local-resume-test";
      const external = await withParityTui(env, ["--session", path, "--session-dir", env.sessionsDir], async (_write, see, output) => {
        await see("External transcript");
        const report = batch14ResumeReports(output()).find(row => row.argv);
        assert(report?.cwd === env.cwd && Bun.deepEquals(report.argv?.slice(1), ["--session", path]), JSON.stringify(report));
        return report.argv!.slice(1);
      });
      await withStoreRpc(env, [...external, "--session-dir", env.sessionsDir], async rpc => {
        assert((await sessionCommand(rpc, "get_state")).sessionFile === path, "resume argument used the session search directory");
        assert((await conversation(rpc)).some(row => contentText(row.content) === "External transcript"), "external content was not restored");
      });
      return "the advertised absolute path reopened the original transcript from outside the search directory";
    });

    await runScenario("[#19269] A persisted cache miss reports both idle expiration and the rebilled amount", async env => {
      const missed = batch14CachedReply("Late miss", 0, 110_000, 600_000);
      const history = [batch14CacheStart, batch14CacheHit, missed];
      await batch14CacheWaste(env, history, 1, 105_000, 0.36225);
      const path = restoredTranscript(env, history);
      await withParityTui(env, batch13TuiFlags(path), async (_write, see) => {
        await see("Cache miss: 105k tokens re-billed (idle > 5m)");
      });
      return "the nine-minute gap was diagnosed as idle expiration and charged exactly the missed prefix";
    });

    await runScenario("[#19273] A healthy response after an earlier miss leaves the stored cache waste unchanged", async env => {
      const previous = [batch14CacheStart, batch14CacheHit, batch14CacheMiss];
      const healthy = batch14CachedReply("Healthy response", 110_000, 2000, 180_000);
      await batch14CacheWaste(env, previous, 1, 105_000, 0.36225);
      await batch14CacheWaste(env, [...previous, healthy], 1, 105_000, 0.36225);
      return "the fully cached response did not add a miss to a transcript that already recorded one";
    });

    await runScenario("[#18983] An error response compacts only when the last successful usage put the session over its threshold", async env => {
      for (const [usage, compact] of [[100, false], [112_000, true]] as const) {
        const path = restoredTranscript(env, [user("Earlier question"), restoredAssistant("Prior successful response", usage, 1)]);
        const start = mock.requests.length;
        mock.setTurns([nonRetryableFailure, ...(compact ? [{ text: "Last successful usage handoff" }] : [])]);
        await withStoreRpc(env, ["--session", path], async rpc => {
          await settledPrompt(rpc, "Current question " + "x".repeat(80_000));
          const starts = rpc.transcript.filter(row => row.type === "compaction_start");
          assert(starts.length === Number(compact) && (!compact || starts[0].reason === "threshold"), JSON.stringify(starts));
        });
        const rows = readSession(path).entries;
        const results = compactions(rows);
        const latest = entriesOfRole(rows, "assistant").at(-1)?.message as RpcRow;
        assert(latest?.stopReason === "error" && results.length === Number(compact) &&
          (!compact || results[0].summary === "Last successful usage handoff") && mock.requests.length - start === 1 + Number(compact),
          JSON.stringify({ usage, latest, results }));
      }
      return "the same terminal provider error produced a saved handoff only with above-threshold prior usage";
    });

    await runScenario("[#19011] A transient retry preserves an existing session's history and reopens with the successful response", async env => {
      const path = compactableHistory(env);
      const original = readSession(path).raw;
      mock.setTurns([retryableFailure, { text: "Recovered reply" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Retry this question");
        const starts = rpc.transcript.filter(row => row.type === "auto_retry_start");
        const ends = rpc.transcript.filter(row => row.type === "auto_retry_end");
        assert(starts.length === 1 && starts[0].attempt === 1 && ends.length === 1 && ends[0].success === true &&
          (await sessionCommand(rpc, "get_state")).isStreaming === false, JSON.stringify({ starts, ends }));
      });
      const saved = readSession(path);
      assert(mock.requests.length === 2 && mock.requests.every(req => Bun.deepEquals(requestUserTexts(req),
        ["Earlier question", "Recent question", "Retry this question"])) && saved.raw.startsWith(original),
        "retry did not share the saved user prefix");
      await withStoreRpc(env, ["--session", path], async rpc => {
        assert(entryMessageText((await savedRows(rpc)).at(-1)!) === "Recovered reply", "recovering response did not survive reopening");
      });
      return "the retry reused the original branch and persisted the successful response through restart";
    }, { settingsObj: liveRetries });

    await runScenario("[#19012] Exhausting a session retry budget leaves the transcript available for a subsequent run", async env => {
      const path = compactableHistory(env);
      mock.setTurns([retryableFailure, retryableFailure, retryableFailure]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await settledPrompt(rpc, "Request that exhausts retries");
        const signals = rpc.transcript.filter(row => row.type === "auto_retry_start" || row.type === "auto_retry_end");
        assert(Bun.deepEquals(signals.map(row => [row.type, row.attempt, row.success]), [
          ["auto_retry_start", 1, undefined], ["auto_retry_start", 2, undefined], ["auto_retry_end", 2, false],
        ]) && (await sessionCommand(rpc, "get_state")).isStreaming === false && mock.requests.length === 3, JSON.stringify(signals));
      });
      mock.setTurns([{ text: "Recovered in a new turn" }]);
      await withStoreRpc(env, ["--session", path], rpc => settledPrompt(rpc, "Continue after reopening"));
      const rows = readSession(path).entries;
      assert(mock.requests.length === 4 && entriesOfRole(rows, "user").filter(row =>
        entryMessageText(row) === "Request that exhausts retries").length === 1 &&
        entryMessageText(rows.at(-1)!) === "Recovered in a new turn", "the retry exhaustion left an unusable transcript");
      return "the configured budget ended in one terminal failure and a new process could continue the recorded session";
    }, { settingsObj: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0 } } } });

    await runScenario("[#19014] Delayed assistant message_end hooks do not settle a retried prompt early", async env => {
      const path = compactableHistory(env);
      const observed = join(env.root, "assistant-end");
      const ext = fixture(env.root, "delayed-message-end.mjs", `
        import { appendFileSync } from "node:fs";
        export default pi => pi.on("message_end", async event => {
          if (event.message.role !== "assistant") return;
          await new Promise(resolve => setTimeout(resolve, 40));
          appendFileSync(${JSON.stringify(observed)}, event.message.stopReason + "\\n");
        });
      `);
      mock.setTurns([retryableFailure, { text: "Recovered after hooks" }]);
      await withStoreRpc(env, ["--session", path, "--extension", ext], async rpc => {
        await settledPrompt(rpc, "Retry with delayed hooks");
        assert(mock.requests.length === 2 && readFileSync(observed, "utf8").trimEnd().endsWith("stop") &&
          (await sessionCommand(rpc, "get_state")).isStreaming === false &&
          rpc.transcript.filter(row => row.type === "agent_settled").length === 1, JSON.stringify(rpc.transcript.slice(-6)));
      });
      assert(entryMessageText(readSession(path).entries.at(-1)!) === "Recovered after hooks", "recovery was not saved");
      return "the delayed extension finished on the successful retry before the prompt settled";
    }, { settingsObj: liveRetries });

    await runScenario("[#19399] Automatic compaction counts context-visible custom messages toward the keep budget", async env => {
      for (const [length, compact] of [[4000, false], [90_000, true]] as const) {
        const message = "Custom workspace context " + "x".repeat(length);
        const path = restoredTranscript(env, [
          user("Old question"), restoredAssistant("Old answer"),
          { type: "custom_message", customType: "workspace", content: message, display: true },
        ]);
        const start = mock.requests.length;
        mock.setTurns([{ text: "Recent answer", usage: { input: 115_000, output: 1 } },
          ...(compact ? [{ text: "Custom boundary handoff" }] : [])]);
        await withStoreRpc(env, ["--session", path], async rpc => {
          await settledPrompt(rpc, "Latest question");
          const summaries = compactions(await savedRows(rpc));
          assert(summaries.length === Number(compact) && (!compact || summaries[0].firstKeptEntryId === "e3") &&
            (await conversation(rpc)).some(row => contentText(row.content) === message), JSON.stringify(summaries));
        });
        const requests = mock.requests.slice(start);
        assert(requests.length === 1 + Number(compact) && requestMessagesJson(requests[0]).includes("Custom workspace context") &&
          (!compact || !requestMessagesJson(requests[1]).includes("Custom workspace context")), JSON.stringify({ length, count: requests.length }));
      }
      return "the larger custom entry caused a cut at its own ID and stayed in the retained context";
    });

    await runScenario("[#19400] Compaction keeps a tool call with its oversized trailing result at the latest valid cut", async env => {
      const large = "Large tool result " + "x".repeat(8000);
      const exchange = historyWithTool(large);
      const path = restoredTranscript(env, [user("Old history"), restoredAssistant("Old answer"), ...exchange]);
      mock.setTurns([{ text: "Summarized earlier context" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 1 });
        const records = await savedRows(rpc);
        const summary = compactions(records)[0];
        assert(summary?.firstKeptEntryId === "e4" && summary.summary === "Summarized earlier context", JSON.stringify(summary));
        const messages = await conversation(rpc);
        assert(messages.some(row => row.role === "assistant" && (row.content as RpcRow[]).some(block => block.type === "toolCall")) &&
          messages.some(row => row.role === "toolResult" && contentText(row.content).includes(large)), JSON.stringify(messages.map(row => row.role)));
      });
      assert(mock.requests.length === 1, JSON.stringify(mock.requests.length));
      const transcript = requestUserTexts(mock.requests[0]).join("\n");
      assert(/Old history[\s\S]*Old answer/.test(transcript) && transcript.includes(entryMessageText(exchange[0])) &&
        !transcript.includes("Large tool result"), transcript);
      return "the keep point moved back to the assistant tool call, leaving the full pair out of the summary input";
    });

    // Live E2E Batch 15: saved session boundaries, tree projections, and compaction.
    await runScenario("[#20977] A missing stored cwd stops noninteractive resume before dispatch", async env => {
      const missing = join(env.root, "missing-project");
      const path = batch13SessionFile(env, env.sessionsDir, "missing-cwd", "Prior question", { cwd: missing });
      const before = readSession(path).raw;
      const result = await batchCommand(env, [...sessionArgs(path), "--print", "Continue"]);
      assert(result.code !== 0 && result.signal === null && result.stderr.includes("Stored session working directory does not exist") &&
        result.stderr.includes(missing) && result.stderr.includes(path) && result.stderr.includes(env.cwd), JSON.stringify(result));
      assert(mock.requests.length === 0 && readSession(path).raw === before, "startup used the invalid session");
      return "startup reported the missing directory, session file and fallback cwd before contacting the model";
    });

    await runScenario("[#21006] Invalid explicit session IDs are rejected before a transcript is created", async env => {
      for (const id of ["", "-abc", "abc-", "_abc", "abc_", ".abc", "abc.", "abc/def", "abc\\def", "abc def"]) {
        const result = await batchCommand(env, [...COMMON_FLAGS, "--session-dir", env.sessionsDir, "--session-id", id, "--print", "hello"]);
        assert(result.code !== 0 && result.signal === null && /Session id must be non-empty, contain only alphanumeric characters/i.test(result.stderr), JSON.stringify(result));
      }
      assert(jsonlFiles(env).length === 0 && mock.requests.length === 0, "invalid identifier reached the session writer or provider");
      return "empty and path-like identifiers were rejected at startup";
    });

    async function batch15Replacement(env: IsolatedEnv, command: string, reason: string) {
      const note = fixture(env.root, "start-once.mjs", `
        export default pi => {
          let sequence = 0;
          pi.on("session_start", event => pi.appendEntry("start-marker", { marker: event.reason + ":" + sequence++ }));
        };
      `);
      const source = compactableHistory(env);
      const rpc = new RpcClient(bin, [...COMMON_FLAGS.filter(flag => flag !== "--no-extensions"),
        "--mode", "rpc", "--session", source, "--session-dir", env.sessionsDir, "--extension", note], env);
      try {
        await sessionCommand(rpc, "get_state");
        const offset = rpc.transcript.length;
        const fields = command === "switch_session"
          ? { sessionPath: batch13SessionFile(env, env.sessionsDir, "replacement", "Resumed prompt") }
          : command === "fork" ? { entryId: "e3" } : {};
        await sessionCommand(rpc, command, fields);
        const stream = rpc.transcript.slice(offset).filter(row => row.type === "entry_appended").map(row => row.entry as RpcRow);
        const marks = (rows: RpcRow[]) => rows.filter(row => row.customType === "start-marker").map(row => (row.data as RpcRow).marker);
        assert(Bun.deepEquals(marks(stream), [reason + ":1"]), JSON.stringify(stream));
        const saved = marks(await savedRows(rpc));
        assert(saved.filter(mark => mark !== "startup:0").length === 1 && saved.includes(reason + ":1"), JSON.stringify(saved));
      } finally {
        assert(await rpc.closeWithEscalation() === 0, rpc.stderr);
      }
    }

    await runScenario("[#21576] RPC new_session runs session_start exactly once and streams its appended entry", async env => {
      await batch15Replacement(env, "new_session", "new");
      return "the new transcript and its RPC stream each received one extension marker";
    });

    await runScenario("[#21577] RPC switch_session runs session_start exactly once after opening the destination", async env => {
      await batch15Replacement(env, "switch_session", "resume");
      return "the resumed transcript and its RPC stream each received one extension marker";
    });

    await runScenario("[#21578] RPC fork runs session_start exactly once and streams its appended entry", async env => {
      await batch15Replacement(env, "fork", "fork");
      return "the forked transcript and its RPC stream each received one extension marker";
    });

    await runScenario("[#21579] RPC clone runs session_start exactly once and streams its appended entry", async env => {
      await batch15Replacement(env, "clone", "fork");
      return "the cloned transcript and its RPC stream each received one extension marker";
    });

    await runScenario("[#21653] An RPC rename delivers session_info_changed to an extension", async env => {
      const note = fixture(env.root, "renamed.mjs", `
        import { appendFileSync } from "node:fs";
        export default pi => pi.on("session_info_changed", event => {
          appendFileSync(${JSON.stringify(join(env.root, "seen.jsonl"))}, JSON.stringify(event) + "\\n");
        });
      `);
      const path = compactableHistory(env);
      const marked = await withStoreRpc(env, ["--session", path, "--extension", note], async rpc => {
        await sessionCommand(rpc, "set_session_name", { name: "Renamed session" });
        return rpc.waitFor(row => row.type === "session_info_changed", "rename event");
      });
      const events = parseJsonLines(readFileSync(join(env.root, "seen.jsonl"), "utf8"));
      assert(Bun.deepEquals(events, [marked]) && readSession(path).entries.at(-1)?.name === "Renamed session",
        JSON.stringify({ events, marked }));
      return "the extension observed the same rename event as the RPC client";
    });

    await runScenario("[#21695] Extension-supplied session names cannot contain line breaks", async env => {
      const note = fixture(env.root, "name.mjs", `
        export default pi => pi.on("session_start", () => pi.setSessionName("Hello\\nWorld\\r\\nTest"));
      `);
      const path = compactableHistory(env);
      await withStoreRpc(env, ["--session", path, "--extension", note], async rpc => {
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionName === "string" && /^Hello ?World ?Test$/.test(state.sessionName), JSON.stringify(state));
      });
      const saved = readSession(path).entries.at(-1)!;
      assert(saved.type === "session_info" && typeof saved.name === "string" && /^Hello ?World ?Test$/.test(saved.name), JSON.stringify(saved));
      return "both the live name and its JSONL metadata stayed on one line";
    });

    await runScenario("[#21615] Sibling navigation prepares only the abandoned branch for summarization", async env => {
      for (const target of ["SiblingQuestion", "SiblingReply"]) {
        const path = restoredTranscript(env, [
          user("SharedQuestion"), restoredAssistant("SharedReply"), user("SiblingQuestion"), restoredAssistant("SiblingReply"),
          { ...user("AbandonedQuestion"), parentId: "e2" }, restoredAssistant("AbandonedReply"),
        ]);
        const recorded = join(env.root, "tree.json");
        const log = fixture(env.root, "tree-observer.mjs", `
          import { writeFileSync } from "node:fs";
          export default pi => pi.on("session_before_tree", event => {
            writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(event.preparation));
          });
        `);
        mock.setTurns([{ text: treeHandoff }]);
        await withParityTui(env, [...batch13TuiFlags(path), "--extension", log], async (write, see) => {
          await openSummaryChoice(write, see, target);
          write("\x1b[B\r");
          await see("Switched branch leaf to " + (target === "SiblingReply" ? "e4" : "e3"));
          if (target === "SiblingQuestion") write("\x15");
        });
        const preparation = JSON.parse(readFileSync(recorded, "utf8"));
        const summaries = branchSummaryRows(path);
        assert(preparation.commonAncestorId === "e2" && Bun.deepEquals(preparation.entriesToSummarize.map((row: RpcRow) => row.id), ["e5", "e6"]) &&
          summaries.length === 1 && summaries[0].fromId === "e6" && summaries[0].parentId === (target === "SiblingReply" ? "e4" : "e2") &&
          summaries[0].summary === treeHandoff, JSON.stringify({ preparation, summaries }));
      }
      assert(mock.requests.length === 2, JSON.stringify(mock.requests.length));
      return "the preflight hook reported the same abandoned suffix and common ancestor for both sibling targets";
    });

    await runScenario("[#19374] A split compaction keeps its old checkpoint without requesting an empty history summary", async env => {
      const path = batch14SplitHistory(env, "previous checkpoint");
      mock.setTurns([{ text: "Turn prefix handoff" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 1 });
        const [, row] = compactions(await savedRows(rpc));
        assert(row?.firstKeptEntryId === "e3" && row.summary.includes("previous checkpoint") && row.summary.includes("Turn prefix handoff"),
          JSON.stringify(row));
      });
      const wire = requestUserTexts(mock.requests[0]).join("\n");
      assert(mock.requests.length === 1 && wire.includes("# Conversation\n[User]: Split turn question") &&
        wire.includes("# Instructions\nThe messages above are earlier context from an ongoing conversation"), wire);
      return "the single call summarized the current turn's prefix and carried forward the prior summary";
    });

    await runScenario("[#19384] Both split-turn summaries contribute to recorded compaction usage", async env => {
      const path = compactableHistory(env);
      mock.setTurns([
        { text: "History handoff", usage: { input: 10, output: 4, total: 14 } },
        { text: "Current turn handoff", usage: { input: 20, output: 6, total: 26 } },
      ]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 1 });
        const [row] = compactions(await savedRows(rpc));
        const usage = row?.usage as RpcRow;
        assert(row?.firstKeptEntryId === "e4" && row.summary.includes("History handoff") && row.summary.includes("Current turn handoff") &&
          usage?.input === 30 && usage.output === 10 && usage.totalTokens === 40, JSON.stringify(row));
      });
      assert(mock.requests.length === 2 && requestMessagesJson(mock.requests[0]).includes("Earlier question") &&
        requestMessagesJson(mock.requests[1]).includes("Recent question"), JSON.stringify(mock.requests.map(requestUserTexts)));
      return "the stored handoff combined the text and billed tokens of two distinct provider calls";
    });

    await runScenario("[#19398] An assistant cut point splits a turn between its question and answer", async env => {
      const path = batch14SplitHistory(env);
      mock.setTurns([{ text: "Question prefix handoff" }]);
      await withStoreRpc(env, ["--session", path], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 1 });
        const [row] = compactions(await savedRows(rpc));
        assert(row?.firstKeptEntryId === "e2" && row.summary.includes("Question prefix handoff"), JSON.stringify(row));
        const context = await conversation(rpc);
        assert(transcriptTexts(context).at(-1)?.[1] === "Kept assistant suffix", JSON.stringify(context));
      });
      const wire = requestMessagesJson(mock.requests[0]);
      assert(mock.requests.length === 1 && wire.includes("Split turn question") && !wire.includes("Kept assistant suffix"), wire);
      return "the prefix request summarized the user question while the actual assistant row was retained";
    });

    await runScenario("[#21385] RPC compact rejects an empty model selection", async env => {
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: {} }));
      writeFileSync(join(env.agentDir, "auth.json"), "{}");
      const path = compactableHistory(env);
      const before = readSession(path).raw;
      await withStoreRpc(env, ["--session", path], async rpc => {
        await rejectedSessionCommand(rpc, "compact", {}, /No model selected/i);
      });
      assert(mock.requests.length === 0 && readSession(path).raw === before, "missing model changed the transcript");
      return "the error returned on the RPC command and no summary was attempted";
    });

    await runScenario("[#21386] RPC compact reports missing auth for the selected provider", async env => {
      const models = defaultModelsConfig(mock.origin);
      delete models.providers["s9-oai"].apiKey;
      writeFileSync(env.modelsJsonPath, JSON.stringify(models));
      writeFileSync(join(env.agentDir, "auth.json"), "{}");
      const path = compactableHistory(env);
      const before = readSession(path).raw;
      await withStoreRpc(env, ["--session", path, "--provider", "s9-oai", "--model", "mock-model"], async rpc => {
        await rejectedSessionCommand(rpc, "compact", {}, /No API key found for s9-oai/i);
      });
      assert(mock.requests.length === 0 && readSession(path).raw === before, "unauthenticated compaction changed the transcript");
      return "the command reported the configured provider without writing a partial handoff";
    });


    await runScenario("[#21814] A live response blocks tree navigation before the active leaf can change", async env => {
      const path = compactableHistory(env);
      const gate = makeGate();
      mock.setTurns([{ text: "Held reply", hold: gate.hold }]);
      await withParityTui(env, batch13TuiFlags(path), async (write, see, output) => {
        await see("s9-oai/mock-model");
        try {
          write("New question\r");
          await waitUntil(() => mock.requests.length === 1 && entryMessageText(readSession(path).entries.at(-1)!) === "New question",
            4000, "active turn persisted");
          const before = readSession(path).raw;
          const offset = output().length;
          write("/tree\r");
          await see("Wait for the current response to finish before navigating the session tree.");
          assert(!output().slice(offset).includes("Search tree entries...") && readSession(path).raw === before,
            "navigation changed the active transcript");
        } finally {
          gate.release();
        }
        await waitUntil(() => entryMessageText(readSession(path).entries.at(-1)!) === "Held reply", 4000, "answer persisted");
      });
      const rows = readSession(path).entries;
      assert(mock.requests.length === 1 && rows.at(-1)?.parentId === rows.at(-2)?.id && entryMessageText(rows.at(-2)!) === "New question",
        JSON.stringify(rows.slice(-2)));
      return "the rejected navigation left the held reply attached to its own user turn";
    });

    await runScenario("[#19838] Esc aborts an interactive response and settles the saved turn", async env => {
      const path = compactableHistory(env);
      const gate = makeGate();
      mock.setTurns([{ text: ["Partial", " should not arrive"], hold: gate.hold }, { text: "After the abort" }]);
      await withParityTui(env, batch13TuiFlags(path), async (write, see) => {
        await see("s9-oai/mock-model");
        try {
          write("Interrupt this\r");
          await see("Partial");
          write("\x1b");
          await waitUntil(() => (readSession(path).entries.at(-1)?.message as RpcRow)?.stopReason === "aborted",
            4000, "aborted assistant row");
        } finally {
          gate.release();
        }
        write("Try again\r");
        await waitUntil(() => entryMessageText(readSession(path).entries.at(-1)!) === "After the abort", 4000, "subsequent response");
      });
      const rows = readSession(path).entries;
      const stopped = rows.find(row => (row.message as RpcRow | undefined)?.stopReason === "aborted");
      assert(stopped && entryMessageText(stopped).includes("Partial") && !entryMessageText(stopped).includes("should not arrive") &&
        mock.requests.length === 2, JSON.stringify(stopped));
      return "the editor abort interrupted its live response and a later prompt completed";
    });


    await runScenario("[#21313] A custom message and live tool exchange persist in conversation order", async env => {
      const extension = fixture(env.root, "custom-before-prompt.mjs", `
        export default pi => {
          pi.on("session_start", () => pi.sendMessage({ customType: "note", content: "Custom before turn", display: true }));
          pi.registerTool({
            name: "echo", label: "Echo", description: "Echo text",
            parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
            execute: async (_id, args) => ({ content: [{ type: "text", text: "echo:" + args.text }], details: args }),
          });
        };
      `);
      const path = restoredTranscript(env, []);
      mock.setTurns([{ toolCalls: [{ id: "echo-one", name: "echo", arguments: { text: "hello" } }] }, { text: "done" }]);
      await withStoreRpc(env, ["--session", path, "--extension", extension], async rpc => {
        await settledPrompt(rpc, "start");
        const rows = await savedRows(rpc);
        assert(Bun.deepEquals(rows.map(row => row.type), ["custom_message", "message", "message", "message", "message", "message"]) &&
          rows[0].customType === "note", JSON.stringify(rows.map(row => [row.type, entryRole(row)])));
        const roles = rows.map(row => row.type === "custom_message" ? "custom" : entryRole(row));
        assert(Bun.deepEquals(roles, ["custom", "system", "user", "assistant", "toolResult", "assistant"]) &&
          contentText((rows[4].message as RpcRow).content) === "echo:hello", JSON.stringify(roles));
      });
      const wire = requestMessagesJson(mock.requests[1]);
      assert(mock.requests.length === 2 && /Custom before turn[\s\S]*start[\s\S]*echo:hello/.test(wire), wire);
      return "the durable rows and tool continuation both preserved the order of custom context and the result";
    });








    await runScenario("[#21893] A completed live prompt persists both user and assistant entries", async env => {
      mock.setTurns([{ text: "persisted" }]);
      const path = await withStoreRpc(env, ["--session-dir", env.sessionsDir], async rpc => {
        await settledPrompt(rpc, "hi");
        const state = await sessionCommand(rpc, "get_state");
        assert(typeof state.sessionFile === "string", JSON.stringify(state));
        return state.sessionFile;
      });
      const entries = readSession(path).entries;
      const userRow = entries.find(row => entryRole(row) === "user");
      const answerRow = entries.find(row => entryRole(row) === "assistant");
      assert(userRow && answerRow && entryMessageText(userRow) === "hi" && entryMessageText(answerRow) === "persisted" &&
        answerRow.parentId === userRow.id && mock.requests.length === 1, JSON.stringify(entries));
      await withStoreRpc(env, ["--session", path], async rpc => {
        assertConversation(await conversation(rpc), [["user", "hi"], ["assistant", "persisted"]]);
      });
      return "the linked JSONL rows survived closing and reopening the compiled process";
    });


    await runScenario("[#20890] Explicit RPC steering and follow-up acknowledge transformed text in their queues", async env => {
      const extension = fixture(env.root, "queue-input.mjs", `
        export default pi => pi.on("input", event => {
          if (event.text === "A") return { action: "transform", text: "B" };
        });
      `);
      for (const command of ["steer", "follow_up"]) {
        await withStoreRpc(env, ["--no-session", "--extension", extension], async rpc => {
          const reply = await sessionCommand(rpc, command, { message: "A" });
          const update = await rpc.waitFor(row => row.type === "queue_update", "transformed queue", 2500);
          assert(reply.disposition === "queued" && Bun.deepEquals(update.steering, command === "steer" ? ["B"] : []) &&
            Bun.deepEquals(update.followUp, command === "follow_up" ? ["B"] : []), JSON.stringify({ reply, update }));
        });
      }
      assert(mock.requests.length === 0, "submitting to an idle queue contacted the model");
      return "both idle commands queued the transformed text in the corresponding list";
    });

    await runScenario("[#21661] A signaled interactive shutdown emits no terminal resume hint", async env => {
      const path = compactableHistory(env);
      const before = readSession(path).raw;
      const log = join(env.root, "shutdown.jsonl");
      const ext = fixture(env.root, "shutdown.mjs", `
        import { appendFileSync } from "node:fs";
        export default pi => pi.on("session_shutdown", event => appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + "\\n"));
      `);
      let output = "";
      const decoder = new TextDecoder();
      const child = Bun.spawn([bin, ...batch13TuiFlags(path), "--extension", ext, "--mode", "tui", "--offline"], {
        cwd: env.cwd, env: env.env,
        terminal: { cols: 110, rows: 32, data(_, bytes) { output += decoder.decode(bytes, { stream: true }); } },
      });
      try {
        await waitUntil(() => output.includes("s9-oai/mock-model"), 4000, "interactive session");
        child.kill("SIGTERM");
        await waitUntil(() => child.exitCode !== null || child.signalCode !== null, 5000, "signal shutdown");
        assert(child.signalCode === null && existsSync(log) && parseJsonLines(readFileSync(log, "utf8")).length === 1 &&
          !Bun.stripANSI(output).includes("To resume this session:") && readSession(path).raw === before, JSON.stringify({ code: child.exitCode, signal: child.signalCode }));
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child.exited;
        child.terminal.close();
      }
      return "the signal allowed exactly one extension cleanup and produced no resume text";
    });

    await runScenario("[#21801] A context hook slicing from the summary keeps the request prompt and tool loadout", async env => {
      const log = join(env.root, "context.json");
      const ext = fixture(env.root, "slice-context.mjs", `
        import { writeFileSync } from "node:fs";
        export default pi => pi.on("context", event => {
          writeFileSync(${JSON.stringify(log)}, JSON.stringify(event.messages));
          const start = event.messages.findIndex(message => JSON.stringify(message.content).includes("[Compaction Summary]"));
          if (start >= 0) return { messages: event.messages.slice(start) };
        });
      `);
      const path = restoredTranscript(env, [
        systemInstruction("Saved prompt"), user("Earlier request"), restoredAssistant("Earlier reply"),
        user("Kept question"), restoredAssistant("Kept reply"), savedCompaction("Saved summary", "e4"),
      ]);
      mock.setTurns([{ text: "Continued" }]);
      await withStoreRpc(env, ["--session", path, "--extension", ext, "--tools", "read,grep"], rpc => settledPrompt(rpc, "third"));
      const seen = JSON.parse(readFileSync(log, "utf8")) as RpcRow[];
      const system = providerSystemMessages(mock.requests[0]);
      assert(seen.some(row => contentText(row.content).includes("[Compaction Summary]\nSaved summary")) && !seen.some(row => row.role === "system") &&
        mock.requests.length === 1 && system.length === 1 && String(system[0].content).includes("Saved prompt") &&
        Bun.deepEquals(providerToolNames(mock.requests[0]), ["grep", "read"]), JSON.stringify({ roles: seen.map(row => row.role), system }));
      return "the hook received conversation context while the provider retained its original system prompt and tools";
    });

    await runScenario("[#19268] Replaying a cache miss attaches its usage notice to the correct assistant", async env => {
      const path = restoredTranscript(env, [
        user("First request"), batch14CacheStart,
        user("Cached request"), batch14CacheHit,
        user("Missed request"), batch14CacheMiss,
      ]);
      await withParityTui(env, batch13TuiFlags(path), async (_write, see, output) => {
        await see("105k tokens re-billed");
        const transcript = Bun.stripANSI(output());
        assert(/First reply[\s\S]*Cached reply[\s\S]*Third reply[\s\S]*105k tokens re-billed/.test(transcript) &&
          (transcript.match(/Cache miss:/g) ?? []).length === 1, transcript);
      });
      return "only the assistant from the full miss was followed by a rebilled-prefix notice";
    });


    await runScenario("[#19372] Split summarization uses fresh routing sessions with prompt caching disabled", async env => {
      const provider = defaultModelsConfig(mock.origin).providers["s9-oai"];
      const models = provider.models.map(model => ({
        ...model, compat: { promptCacheKeyMode: "enabled", supportsLongCacheRetention: true },
      }));
      writeFileSync(env.modelsJsonPath, JSON.stringify({ providers: { opencode: { ...provider, models } } }));
      env.env.PI_CACHE_RETENTION = "long";
      const path = compactableHistory(env);
      mock.setTurns([{ text: "First summary" }, { text: "Second summary" }]);
      await withStoreRpc(env, ["--session", path, "--provider", "opencode", "--model", "mock-model"], async rpc => {
        await sessionCommand(rpc, "compact", { keepTail: 1 });
      });
      const ids = mock.requests.map(request => request.headers["x-opencode-session"]);
      assert(ids.length === 2 && ids.every(id => typeof id === "string" && id.length > 0) && ids[0] !== ids[1] &&
        mock.requests.every(request => !Object.hasOwn(request.body, "prompt_cache_key") && !Object.hasOwn(request.body, "prompt_cache_retention")),
        JSON.stringify({ ids, requests: mock.requests.map(request => request.body) }));
      return "the loopback endpoint saw separate routing headers and no prompt cache fields";
    });

    await runScenario("[#20896] Stdin EOF allows an RPC shutdown already started by SIGTERM to finish", async env => {
      const ready = join(env.root, "disposing");
      const release = join(env.root, "release");
      const done = join(env.root, "disposed");
      const note = fixture(env.root, "slow-shutdown.mjs", `
        import { appendFileSync, existsSync, writeFileSync } from "node:fs";
        export default pi => pi.on("session_shutdown", async () => {
          appendFileSync(${JSON.stringify(ready)}, "start\\n");
          const deadline = Date.now() + 3000;
          while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          if (existsSync(${JSON.stringify(release)})) writeFileSync(${JSON.stringify(done)}, "complete");
        });
      `);
      const child = Bun.spawn([bin, ...COMMON_FLAGS, "--extension", note, "--mode", "rpc", "--no-session"], {
        cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      const stderr = new Response(child.stderr).text();
      const stdout = child.stdout.getReader();
      try {
        child.stdin.write('{"id":"ready","type":"get_state"}\n');
        child.stdin.flush();
        const first = await Promise.race([stdout.read(), Bun.sleep(4000).then(() => undefined)]);
        assert(first?.value && new TextDecoder().decode(first.value).includes('"id":"ready"'), "RPC child did not acknowledge startup");
        child.kill("SIGTERM");
        await waitUntil(() => existsSync(ready), 2500, "shutdown handler started");
        child.stdin.end();
        assert(child.exitCode === null && child.signalCode === null && !existsSync(done), "process exited before disposal finished");
        writeFileSync(release, "");
        await waitUntil(() => child.exitCode !== null || child.signalCode !== null, 3500, "shutdown complete");
        assert(child.exitCode === 143 && child.signalCode === null && readFileSync(ready, "utf8") === "start\n" &&
          readFileSync(done, "utf8") === "complete", await stderr);
      } finally {
        writeFileSync(release, "");
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child.exited;
        await stdout.cancel();
        await stderr;
      }
      return "the real signal won over EOF and extension disposal completed exactly once";
    });

    await runScenario("[#21652] A name set by an extension emits session_info_changed on JSONL", async env => {
      const note = fixture(env.root, "extension-name.mjs", `
        export default pi => pi.on("session_start", () => pi.setSessionName("Named by extension"));
      `);
      const path = compactableHistory(env);
      await withStoreRpc(env, ["--session", path, "--extension", note], async rpc => {
        const event = await rpc.waitFor(row => row.type === "session_info_changed", "extension's name event", 2500);
        const state = await sessionCommand(rpc, "get_state");
        const info = (await savedRows(rpc)).filter(row => row.type === "session_info");
        assert(event.name === "Named by extension" && state.sessionName === event.name && info.length === 1 &&
          info[0].name === event.name && rpc.transcript.filter(row => row.type === "session_info_changed").length === 1,
          JSON.stringify({ event, info }));
      });
      assert(readSession(path).entries.at(-1)?.name === "Named by extension", "extension's name did not persist");
      return "the extension's single rename event agreed with RPC state and the stored metadata";
    });

    await runScenario("v0139.durable.sqlite-wal-replay-restores-context", async (env) => {
      const dbPath = join(env.root, "durable-session.sqlite");
      mock.reset();
      mock.setTurns([
        { text: "Acknowledged DURABLE_TOKEN_V0139." },
        { text: "The token was DURABLE_TOKEN_V0139." },
      ]);
      const turn1 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--durable", dbPath, "Remember DURABLE_TOKEN_V0139 for later."]),
        env,
      );
      assert(turn1.code === 0, JSON.stringify(turn1));
      assert(existsSync(dbPath), "durable sqlite file was not created");

      const turn2 = await runMito(
        bin,
        cliArgs("s9-oai", "mock-model", [...noTools(), "--print", "--no-session", "--durable", dbPath, "What token did I give you?"]),
        env,
      );
      assert(turn2.code === 0, JSON.stringify(turn2));
      assert(mock.requests.length >= 2, `expected 2 mock LLM requests, got ${mock.requests.length}`);
      const secondReq = JSON.stringify(mock.requests[mock.requests.length - 1].body);
      assert(secondReq.includes("DURABLE_TOKEN_V0139"), `turn 2 request missed replayed context: ${secondReq}`);
      return "SQLite WAL durable replay restored turn 1 context into turn 2 despite --no-session";
    });

  } finally {
    mock.stop();
  }

  console.log("\n=== mito Sessions/Compaction/Settings Live-Binary E2E Summary ===");
  const nameWidth = Math.max(...results.map((r) => r.name.length), 10);
  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    console.log(`  [${status}] ${r.name.padEnd(nameWidth)}  ${String(r.ms).padStart(5)}ms  ${r.detail}`);
  }
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nTotal: ${results.length - failed}/${results.length} passed`);
  if (matched === 0) {
    console.error(`Error: --filter "${filter}" matched 0 scenarios.`);
    process.exit(1);
  }
  if (failed > 0) process.exit(1);
}

await main();
