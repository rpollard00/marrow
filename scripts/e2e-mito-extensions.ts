#!/usr/bin/env bun
/**
 * Black-box live-binary E2E verification suite for `mito` Wave S2:
 *   - Prompt Templates (`prompt-templates.test.ts`)
 *   - Skills (`skills.test.ts`)
 *   - Extension discovery, registration, and hooks (`extensions-discovery.test.ts`, `extensions-runner.test.ts`)
 *   - Resources and themes (`resource-loader.test.ts`)
 *   - Package Manager (`package-manager.test.ts`: local + loopback git daemon)
 *
 * Usage:
 *   bun scripts/e2e-mito-extensions.ts --bin /path/to/mito [--verbose]
 *
 * Safety:
 *   - Uses isolated `mkdtempSync` HOME + PI_CODING_AGENT_DIR + workspace + bare git repos.
 *   - Never touches the developer's home agent config directory.
 *   - Binds ephemeral loopback HTTP (OpenAI-compatible SSE) and git-daemon servers on 127.0.0.1.
 */

import { deepStrictEqual } from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface CapturedRequest {
  path: string;
  method: string;
  body: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
}

interface CmdResult {
  exitCode: number;
  stdout: string;
  stderr: string;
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
    if (arg === "--bin" && i + 1 < argv.length) {
      bin = argv[++i];
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length);
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/e2e-mito-extensions.ts --bin <path-to-mito> [--verbose]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!bin || !existsSync(bin)) {
    throw new Error(`Compiled mito binary not found: "${bin}". Pass --bin <path-to-mito>.`);
  }
  return { bin: resolve(bin), verbose };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function msgContentText(msg: Record<string, unknown> | undefined): string {
  if (!msg) return "";
  const c = msg.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
          return (part as Record<string, unknown>).text as string;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function allSystemText(req: CapturedRequest): string {
  return req.messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => msgContentText(m))
    .join("\n");
}

function allUserText(req: CapturedRequest): string {
  return req.messages
    .filter((m) => m.role === "user")
    .map((m) => msgContentText(m))
    .join("\n");
}

function toolNames(req: CapturedRequest): string[] {
  return req.tools
    .map((t) => {
      const fn = t.function as Record<string, unknown> | undefined;
      if (fn && typeof fn.name === "string") return fn.name;
      if (typeof t.name === "string") return t.name;
      return "";
    })
    .filter(Boolean);
}

function sseLine(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

type MockResponder = (
  req: CapturedRequest,
  turnIndex: number,
) => { text?: string; toolCall?: { id: string; name: string; args: Record<string, unknown> }; hold?: Promise<void> } | undefined;

function createMockOpenAIServer() {
  const requests: CapturedRequest[] = [];
  let replyText = "OK";
  let responder: MockResponder | undefined;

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
      const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
      const tools = Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : [];
      const captured: CapturedRequest = { path: url.pathname, method: req.method, body, messages, tools };
      const turnIdx = requests.length;
      requests.push(captured);

      const model = typeof body.model === "string" ? body.model : "mock-model";
      const custom = responder?.(captured, turnIdx);
      if (custom?.hold) await custom.hold;
      const text = custom?.text ?? replyText;
      const toolCall = custom?.toolCall;
      if (body.stream === false) {
        if (toolCall) {
          return Response.json({
            id: "chatcmpl-s2",
            object: "chat.completion",
            created: 1,
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: toolCall.id,
                      type: "function",
                      function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          });
        }
        return Response.json({
          id: "chatcmpl-s2",
          object: "chat.completion",
          created: 1,
          model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        });
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (toolCall) {
            controller.enqueue(
              sseLine({
                id: "chatcmpl-s2",
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: toolCall.id,
                          type: "function",
                          function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            );
            controller.enqueue(
              sseLine({
                id: "chatcmpl-s2",
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
              }),
            );
          } else {
            controller.enqueue(
              sseLine({
                id: "chatcmpl-s2",
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
              }),
            );
            controller.enqueue(
              sseLine({
                id: "chatcmpl-s2",
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
              }),
            );
          }
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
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
    requests,
    reset(nextReply = "OK", nextResponder?: MockResponder) {
      requests.length = 0;
      replyText = nextReply;
      responder = nextResponder;
    },
    stop() {
      server.stop(true);
    },
  };
}

async function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rej(new Error("Could not allocate free loopback port"));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
    srv.on("error", rej);
  });
}

async function waitForPort(port: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const sock = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data() {},
          open(s) {
            s.end();
          },
          error() {},
        },
      });
      sock.end();
      return;
    } catch {
      await Bun.sleep(40);
    }
  }
  throw new Error(`git daemon did not open 127.0.0.1:${port} within ${timeoutMs}ms`);
}

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "S2 Test",
      GIT_AUTHOR_EMAIL: "s2@example.invalid",
      GIT_COMMITTER_NAME: "S2 Test",
      GIT_COMMITTER_EMAIL: "s2@example.invalid",
    },
  });
  const out = proc.stdout.toString().trim();
  const err = proc.stderr.toString().trim();
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${err || out}`);
  }
  return out;
}

interface GitDaemonHandle {
  baseDir: string;
  port: number;
  urlFor: (repoName: string) => string;
  createRepo: (repoName: string, files: Record<string, string>) => { bareDir: string; seedDir: string; initialSha: string };
  commitFiles: (seedDir: string, files: Record<string, string>, msg: string, tag?: string) => string;
  forceRewrite: (seedDir: string, files: Record<string, string>, msg: string) => string;
  stop: () => Promise<void>;
}

function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
}

async function startLoopbackGitDaemon(root: string): Promise<GitDaemonHandle> {
  const baseDir = join(root, "git-repos");
  const seedsDir = join(root, "git-seeds");
  mkdirSync(baseDir, { recursive: true });
  mkdirSync(seedsDir, { recursive: true });
  const port = await getFreePort();
  const proc = Bun.spawn(
    [
      "git",
      "daemon",
      "--export-all",
      "--listen=127.0.0.1",
      `--port=${port}`,
      `--base-path=${baseDir}`,
      baseDir,
    ],
    { detached: true, stdout: "pipe", stderr: "pipe" },
  );
  async function stop() {
    await stopMito(proc);
  }
  let ready = false;
  try {
    await waitForPort(port);
    ready = true;
  } finally {
    if (!ready) await stop();
  }

  return {
    baseDir,
    port,
    urlFor(repoName: string) {
      return `git://127.0.0.1:${port}/${repoName}.git`;
    },
    createRepo(repoName: string, files: Record<string, string>) {
      const bareDir = join(baseDir, `${repoName}.git`);
      const seedDir = join(seedsDir, repoName);
      mkdirSync(bareDir, { recursive: true });
      mkdirSync(seedDir, { recursive: true });
      runGit(["init", "--bare", "-b", "main"], bareDir);
      runGit(["init", "-b", "main"], seedDir);
      runGit(["remote", "add", "origin", bareDir], seedDir);
      for (const [rel, content] of Object.entries(files)) {
        const full = join(seedDir, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content);
      }
      runGit(["add", "-A"], seedDir);
      runGit(["commit", "-m", "initial"], seedDir);
      runGit(["push", "-u", "origin", "main"], seedDir);
      const initialSha = runGit(["rev-parse", "HEAD"], seedDir);
      return { bareDir, seedDir, initialSha };
    },
    commitFiles(seedDir: string, files: Record<string, string>, msg: string, tag?: string) {
      for (const [rel, content] of Object.entries(files)) {
        const full = join(seedDir, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content);
      }
      runGit(["add", "-A"], seedDir);
      runGit(["commit", "-m", msg], seedDir);
      if (tag) {
        runGit(["tag", tag], seedDir);
      }
      runGit(["push", "origin", "main"], seedDir);
      if (tag) {
        runGit(["push", "origin", tag], seedDir);
      }
      return runGit(["rev-parse", "HEAD"], seedDir);
    },
    forceRewrite(seedDir: string, files: Record<string, string>, msg: string) {
      runGit(["reset", "--hard", "HEAD~1"], seedDir);
      for (const [rel, content] of Object.entries(files)) {
        const full = join(seedDir, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content);
      }
      runGit(["add", "-A"], seedDir);
      runGit(["commit", "-m", msg], seedDir);
      runGit(["push", "--force", "origin", "main"], seedDir);
      return runGit(["rev-parse", "HEAD"], seedDir);
    },
    stop,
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

function createIsolatedEnv(baseUrl: string, prefix = "mito-s2-"): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const agentDir = join(root, "agent-cfg");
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
            apiKey: "MOCK_KEY",
            models: [{ id: "mock-model", name: "Mock Model", contextWindow: 128000, maxTokens: 4096 }],
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(
      {
        defaultProvider: "local",
        defaultModel: "mock-model",
      },
      null,
      2,
    ),
  );

  const env: Record<string, string> = {
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    NO_COLOR: "1",
    TERM: "dumb",
  };
  if (process.env.PI_BUN_BIN) {
    env.PI_BUN_BIN = process.env.PI_BUN_BIN;
  }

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
  ie: IsolatedEnv,
  extraEnv?: Record<string, string>,
  timeoutMs = 20000,
): Promise<CmdResult> {
  const proc = Bun.spawn([bin, ...args], {
    cwd: ie.cwd,
    env: extraEnv ? { ...ie.env, ...extraEnv } : ie.env,
    detached: true,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`mito timed out after ${timeoutMs}ms: ${args.join(" ")}`)), timeoutMs);
  });
  try {
    const [stdout, stderr, exitCode] = await Promise.race([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
      timedOut,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
    await stopMito(proc);
  }
}

async function stopMito(proc: Pick<Bun.Subprocess, "exitCode" | "exited" | "kill" | "pid" | "signalCode">): Promise<number> {
  let escalate: ReturnType<typeof setTimeout> | undefined;
  try {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {}
      escalate = setTimeout(() => {
        killProcessGroup(proc.pid);
        try {
          proc.kill("SIGKILL");
        } catch {}
      }, 5000);
    }
    return await proc.exited;
  } finally {
    if (escalate) clearTimeout(escalate);
    killProcessGroup(proc.pid);
  }
}

function makeExtToolCode(toolName: string, description: string, extraBody = ""): string {
  return `
export default function(pi) {
  pi.registerTool({
    name: ${JSON.stringify(toolName)},
    label: ${JSON.stringify(toolName)},
    description: ${JSON.stringify(description)},
    parameters: {
      type: "object",
      properties: { msg: { type: "string" } }
    },
    execute: async (_id, params) => ({
      content: [{ type: "text", text: "ok:" + (params?.msg ?? "") }],
      isError: false
    })
  });
  ${extraBody}
}
`;
}

async function runMitoPrompt(
  bin: string,
  ie: IsolatedEnv,
  server: ReturnType<typeof createMockOpenAIServer>,
  extraArgs: string[],
  prompt: string,
): Promise<{ res: CmdResult; req: CapturedRequest }> {
  server.reset("S2_REPLY");
  const res = await runMito(
    bin,
    ["-p", "--no-session", "--provider", "local", "--model", "mock-model", "--approve", ...extraArgs, prompt],
    ie,
  );
  assert(
    res.exitCode === 0,
    `mito -p failed (exit ${res.exitCode})\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
  );
  assert(server.requests.length >= 1, `Expected loopback LLM request, got 0. stdout=${res.stdout} stderr=${res.stderr}`);
  return { res, req: server.requests[0] };
}

function writeText(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function readJsonLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

class LiveRpcClient {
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
  stderr = "";

  constructor(bin: string, ie: IsolatedEnv, args: string[], extraEnv?: Record<string, string>) {
    this.proc = Bun.spawn([bin, "--mode", "rpc", ...args], {
      cwd: ie.cwd,
      env: extraEnv ? { ...ie.env, ...extraEnv } : ie.env,
      detached: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStderr() {
    const reader = this.proc.stderr.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderr += dec.decode(value, { stream: true });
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
            this.fatalError = new Error(`Invalid RPC JSONL line: ${rawLine} (${String(err)})`);
            this.failAll(this.fatalError);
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
    } catch {
      // ignore
    } finally {
      this.closed = true;
      this.failAll(this.fatalError ?? new Error(`RPC stdout closed; stderr=${this.stderr}`));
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
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    if (this.fatalError) return Promise.reject(this.fatalError);
    for (let i = 0; i < this.lines.length; i++) {
      if (pred(this.lines[i])) {
        const [hit] = this.lines.splice(i, 1);
        return Promise.resolve(hit);
      }
    }
    if (this.closed) return Promise.reject(new Error(`RPC closed waiting for ${label}; stderr=${this.stderr}`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label}; stderr=${this.stderr}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  waitForResponse(id: string, timeoutMs = 10_000) {
    return this.waitFor((ev) => ev.type === "response" && ev.id === id, `response ${id}`, timeoutMs);
  }

  async close(): Promise<number> {
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5000); });
      await Promise.race([this.proc.exited, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return stopMito(this.proc);
  }
}

function readSettings(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function writeExecutable(path: string, content: string): void {
  writeText(path, content);
  chmodSync(path, 0o755);
}

function assertTools(req: CapturedRequest, included: string[], excluded: string[] = []): void {
  const names = toolNames(req);
  for (const name of included) assert(names.filter((n) => n === name).length === 1, `Expected one ${name} in ${names}`);
  for (const name of excluded) assert(!names.includes(name), `Unexpected ${name} in ${names}`);
}

function setSettings(ie: IsolatedEnv, values: Record<string, unknown>): void {
  const path = join(ie.agentDir, "settings.json");
  writeText(path, JSON.stringify({ ...readSettings(path), ...values }));
}

function skillText(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\nInstructions for ${name}\n`;
}

function commandExtension(name: string, output: string, throws: boolean): string {
  return `
export default function(pi) {
  pi.registerCommand(${JSON.stringify(name)}, {
    description: ${JSON.stringify(output)},
    handler(args, ctx) {
      const text = ${JSON.stringify(output)} + ":" + args;
      ${throws ? "throw new Error(text);" : "ctx.ui.notify(text, 'info');"}
    }
  });
}
`;
}

function inputTransformExtensionSrc(): string {
  return `
import { appendFileSync } from "node:fs";
const TRIGGER = /\\b(changes?|diff|modified)\\b/i;
const FENCE = String.fromCharCode(96, 96, 96);
export default function (pi) {
  pi.on("input", async (event) => {
    appendFileSync(
      "input.log",
      [String(event.text ?? ""), String(event.source ?? ""), String(event.streamingBehavior ?? "none")].join("|") + "\\n",
    );
    if (event.streamingBehavior === "steer") {
      return { action: "continue" };
    }
    if (!TRIGGER.test(String(event.text ?? ""))) {
      return { action: "continue" };
    }
    const { stdout, code } = await pi.exec("git", ["diff", "--stat"]);
    if (code !== 0 || !String(stdout ?? "").trim()) {
      return { action: "continue" };
    }
    return {
      action: "transform",
      text: String(event.text) + "\\n\\nCurrent uncommitted changes:\\n" + FENCE + "\\n" + stdout.trim() + "\\n" + FENCE,
    };
  });
}
`;
}

function writeSessionLog(
  ie: IsolatedEnv,
  filename: string,
  entries: Array<Record<string, unknown>>,
  sessionId = filename,
): string {
  const path = join(ie.sessionsDir, filename);
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-12-31T00:00:00Z",
    cwd: ie.cwd,
  };
  writeText(path, [header, ...entries].map((line) => JSON.stringify(line)).join("\n") + "\n");
  return path;
}

async function runTui(
  bin: string,
  ie: IsolatedEnv,
  args: string[],
  run: (tty: {
    write(input: string): void;
    waitFor(expected: string, read?: () => string): Promise<void>;
    waitForIdleAfter(reply: string): Promise<void>;
  }) => Promise<void>,
  noSession = true,
): Promise<string> {
  let output = "";
  const env: Record<string, string> = { ...ie.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
  delete env.NO_COLOR;
  const decoder = new TextDecoder();
  const proc = Bun.spawn(
    [bin, "--mode", "tui", ...(noSession ? ["--no-session"] : []), "--approve", ...args],
    {
      cwd: ie.cwd,
      env,
      detached: true,
      terminal: {
        cols: 110,
        rows: 30,
        data(_terminal, data) {
          output += decoder.decode(data, { stream: true });
        },
      },
    },
  );
  async function waitFor(expected: string, read = () => output) {
    const deadline = Date.now() + 8000;
    while (!read().includes(expected) && Date.now() < deadline && proc.exitCode === null) {
      await Bun.sleep(20);
    }
    assert(read().includes(expected), `Expected ${JSON.stringify(expected)} in TUI: ${JSON.stringify(output.slice(-4000))}`);
  }
  try {
    await waitFor("local/mock-model");
    await run({
      write(input) { proc.terminal.write(input); },
      waitFor,
      async waitForIdleAfter(reply) {
        await waitFor(reply);
        await waitFor("mito… (/ for", () => output.slice(output.lastIndexOf(reply) + reply.length));
        // The idle prompt can paint before mito finishes the streaming loop's 20 ms stdin poll.
        // Let the loop drain before sending a command that requires an idle session.
        await Bun.sleep(75);
      },
    });
    // Use the TUI exit binding so teardown also works while the last turn is settling.
    proc.terminal.write("\x04");
    const status = await Promise.race([proc.exited, Bun.sleep(4000).then(() => null)]);
    assert(status === 0, `TUI exit status ${status}: ${JSON.stringify(output.slice(-1500))}`);
  } finally {
    await stopMito(proc);
    proc.terminal.close();
  }
  return output;
}

// Preserve the exact transport argv while making all network protocols impossible.
// Git's insteadOf maps just the expected URL to a real isolated bare repository.
function offlineGit(ie: IsolatedEnv, url: string, bare: string) {
  const log = join(ie.root, "git.log");
  const path = join(ie.root, "bin");
  writeExecutable(join(path, "git"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GIT_LOG"
if [ "$1" = clone ] && [ "$FAIL_CLONE" = 1 ]; then
  for last do :; done
  mkdir -p "$last/.git"
  echo 'fixture clone interrupted' >&2
  exit 42
fi
exec "$REAL_GIT" -c "url.file://$LOCAL_REPO.insteadOf=$REMOTE_URL" "$@"
`);
  Object.assign(ie.env, {
    PATH: path + ":" + ie.env.PATH,
    REAL_GIT: Bun.which("git")!,
    GIT_LOG: log,
    LOCAL_REPO: bare,
    REMOTE_URL: url,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  return () => existsSync(log) ? readFileSync(log, "utf8") : "";
}

function singleCheckout(ie: IsolatedEnv) {
  const root = join(ie.agentDir, "packages/git");
  const entries = readdirSync(root);
  assert(entries.length === 1, "Expected one checkout, found " + entries.join(", "));
  return join(root, entries[0]);
}

async function main() {
  const { bin, verbose } = parseArgs(process.argv.slice(2));
  const server = createMockOpenAIServer();
  let daemonRoot: string | undefined;
  let gitDaemon: GitDaemonHandle | undefined;
  const results: ScenarioResult[] = [];

  async function scenario(name: string, fn: () => Promise<string | void>) {
    const t0 = Date.now();
    try {
      const detail = (await fn()) ?? "ok";
      results.push({ name, passed: true, ms: Date.now() - t0, detail });
      if (verbose) console.log(`  PASS  ${name} (${Date.now() - t0}ms) ${detail}`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      results.push({ name, passed: false, ms: Date.now() - t0, detail });
      console.error(`  FAIL  ${name} (${Date.now() - t0}ms): ${detail}`);
    }
  }

  async function isolated(name: string, run: (ie: IsolatedEnv) => Promise<void>) {
    await scenario(name, async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        await run(ie);
      } finally {
        ie.cleanup();
      }
    });
  }

  async function runToolRound(ie: IsolatedEnv, ext: string, name: string, args: Record<string, unknown>, extraArgs: string[] = []) {
    server.reset("final", (_req, index) => index === 0
      ? { toolCall: { id: "live_round", name, args } }
      : { text: "final" });
    const res = await runMito(bin, ["-p", "--no-session", "--approve", ...extraArgs, "-e", ext, "use the tool"], ie);
    assert(res.exitCode === 0 && server.requests.length === 2, `${res.stdout}\n${res.stderr}`);
    const result = server.requests[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "live_round");
    assert(result, `Missing tool result in ${JSON.stringify(server.requests[1].messages)}`);
    return msgContentText(result);
  }

  async function runExtensionCommands(ie: IsolatedEnv, ext: string, ...commands: string[]) {
    server.reset("unexpected");
    const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
    try {
      for (const [index, message] of commands.entries()) {
        const id = `command-${index}`;
        rpc.send({ id, type: "prompt", message });
        const response = await rpc.waitForResponse(id, 30_000);
        assert(response.success === true, JSON.stringify(response));
        deepStrictEqual(response.data, { disposition: "handled" });
      }
      deepStrictEqual(server.requests, []);
    } finally {
      assert(await rpc.close() === 0, rpc.stderr);
    }
  }

  try {
    daemonRoot = mkdtempSync(join(tmpdir(), "s2-git-"));
    const gitd = await startLoopbackGitDaemon(daemonRoot);
    gitDaemon = gitd;

    // Git URL parsing and SSH package lifecycle. All transport is local.
    const ssh = "ssh://git@forge.example:2222/org/pkg.git";
    const scp = "git@forge.example:org/pkg";
    const https = "https://forge.example/org/pkg";
    const fixture = gitd.createRepo("ssh-pkg", { "version": "one" });
    runGit(["tag", "v1"], fixture.seedDir);
    runGit(["push", "origin", "v1", "HEAD:refs/heads/release/one"], fixture.seedDir);
    const second = gitd.commitFiles(fixture.seedDir, { "version": "two" }, "second", "v2");
    for (const [source, transport, pin] of [
      [https, https, ""],
      [https + "@v1", https, "v1"],
      ["ssh://git@forge.example/org/pkg", "ssh://git@forge.example/org/pkg", ""],
      [ssh, ssh, ""],
      ["git:" + ssh + "@v1", ssh, "v1"],
      ["git:" + scp, scp, ""],
      ["git:" + scp + "@v1", scp, "v1"],
      ["git:forge.example/org/pkg", https, ""],
      ["git:forge.example/org/pkg@release/one", https, "release/one"],
      ["git:git@forge.example:123/pkg.git@v1", "git@forge.example:123/pkg.git", "v1"],
    ]) {
      await isolated("git URL: clone and list " + source, async ie => {
        const log = offlineGit(ie, transport, fixture.bareDir);
        const install = await runMito(bin, ["install", source], ie);
        assert(install.exitCode === 0, install.stderr + log());
        const checkout = singleCheckout(ie);
        assert(log().includes(`clone ${pin ? "" : "--depth 1 "}-- ${transport} ${checkout}\n`), log());
        if (pin) assert(log().includes("fetch origin " + pin + "\n"), log());
        assert(runGit(["rev-parse", "HEAD"], checkout) === (pin ? fixture.initialSha : second), log());
        const ls = await runMito(bin, ["list"], ie);
        assert(ls.exitCode === 0 && ls.stdout.includes(source + " (" + checkout + ")"), ls.stdout);
      });
    }

    for (const source of [scp, "forge.example/org/pkg", "org/pkg"]) {
      await isolated("git URL: bare shorthand stays local " + source, async ie => {
        const log = offlineGit(ie, ssh, fixture.bareDir);
        const path = join(ie.cwd, source);
        mkdirSync(path, { recursive: true });
        const result = await runMito(bin, ["install", source], ie);
        const ls = await runMito(bin, ["list"], ie);
        assert(result.exitCode === 0 && ls.stdout.includes("(" + path + ")"), result.stderr + ls.stdout);
        assert(!log().includes("clone "), log());
      });
    }

    for (const source of [
      "git:git@forge.example:../../victim/pkg", "https://forge.example/..%2F..%2Fvictim/pkg",
      "https://forge.example/org/pkg%", "git:git@forge.example:/absolute/pkg",
      "git:git@forge.example:user\\repo/name", "ssh://forge.example/org/%00pkg",
      "ssh://git@forge.example/org//pkg", "ssh://git@forge.example/org/pkg@",
      "ssh://git@-host/org/pkg", "git:git@-host:org/pkg", "git:-host/org/pkg",
      "ssh://git@%2Dhost/org/pkg", "ssh://git@forge.example:bad/org/pkg",
      "ssh://git@forge.example:65536/org/pkg", ssh + "@--upload-pack=bad", "git:git@forge.example:incomplete",
    ]) {
      await isolated("git URL: reject before clone " + source, async ie => {
        const log = offlineGit(ie, ssh, fixture.bareDir);
        const result = await runMito(bin, ["install", source], ie);
        assert(result.exitCode !== 0 && /unsafe git|Git install path|Invalid git/i.test(result.stderr), result.stderr);
        assert(!log().includes("clone ") && !readSettings(join(ie.agentDir, "settings.json")).packages, log());
      });
    }

    await isolated("SSH: reinstall through SCP changes pin in place and preserves filters", async ie => {
      const log = offlineGit(ie, ssh, fixture.bareDir);
      const original = ssh + "@v1";
      const next = "git:" + scp + "@v2";
      const install = await runMito(bin, ["install", original], ie);
      assert(install.exitCode === 0, install.stderr);
      const path = singleCheckout(ie);
      setSettings(ie, { packages: [{ source: original, skills: ["!private/**"] }] });
      const change = await runMito(bin, ["install", next], ie);
      assert(change.exitCode === 0 && singleCheckout(ie) === path && runGit(["rev-parse", "HEAD"], path) === second, change.stderr + log());
      assert(log().match(/^clone /gm)?.length === 1, log());
      const packages = readSettings(join(ie.agentDir, "settings.json")).packages;
      assert(JSON.stringify(packages) === JSON.stringify([{ source: next, skills: ["!private/**"] }]), JSON.stringify(packages));
    });

    await isolated("SSH: HTTPS removal deletes the port-qualified checkout", async ie => {
      offlineGit(ie, ssh, fixture.bareDir);
      const install = await runMito(bin, ["install", ssh], ie);
      assert(install.exitCode === 0, install.stderr);
      const path = singleCheckout(ie);
      const remove = await runMito(bin, ["remove", https], ie);
      const ls = await runMito(bin, ["list"], ie);
      assert(remove.exitCode === 0 && !existsSync(path) && ls.stdout.includes("No packages installed"), remove.stderr + ls.stdout);
    });

    await isolated("SSH: changing to a missing tag leaves prior pin and checkout intact", async ie => {
      offlineGit(ie, ssh, fixture.bareDir);
      const install = await runMito(bin, ["install", ssh + "@v1"], ie);
      assert(install.exitCode === 0, install.stderr);
      const bad = await runMito(bin, ["install", ssh + "@missing"], ie);
      const ls = await runMito(bin, ["list"], ie);
      assert(bad.exitCode !== 0 && bad.stderr.includes("fetch origin missing") && ls.stdout.includes(ssh + "@v1"), bad.stderr + ls.stdout);
      assert(runGit(["rev-parse", "HEAD"], singleCheckout(ie)) === fixture.initialSha, ls.stdout);
    });

    await isolated("SSH: failed clone removes partial metadata and allows a clean retry", async ie => {
      offlineGit(ie, ssh, fixture.bareDir);
      const bad = await runMito(bin, ["install", ssh], ie, { FAIL_CLONE: "1" });
      assert(bad.exitCode !== 0 && bad.stderr.includes("fixture clone interrupted"), bad.stderr);
      assert(readdirSync(join(ie.agentDir, "packages/git")).length === 0, "partial checkout");
      assert(!readSettings(join(ie.agentDir, "settings.json")).packages, "failed source persisted");
      const retry = await runMito(bin, ["install", ssh], ie);
      assert(retry.exitCode === 0 && runGit(["rev-parse", "HEAD"], singleCheckout(ie)) === second, retry.stderr);
    });

    await isolated("SSH: targeted update by transport alias follows the default branch", async ie => {
      const repo = gitd.createRepo("ssh-advance", { version: "before" });
      offlineGit(ie, scp, repo.bareDir);
      const install = await runMito(bin, ["install", "git:" + scp], ie);
      assert(install.exitCode === 0, install.stderr);
      const head = gitd.commitFiles(repo.seedDir, { version: "after" }, "advance");
      const update = await runMito(bin, ["update", ssh], ie);
      assert(update.exitCode === 0 && update.stdout.includes("Updated 1 package") &&
        runGit(["rev-parse", "HEAD"], singleCheckout(ie)) === head, update.stderr + update.stdout);
    });

    await isolated("SSH: git+ssh settings pin reconciles via HTTPS query and removes via SCP", async ie => {
      const log = offlineGit(ie, ssh, fixture.bareDir);
      const install = await runMito(bin, ["install", ssh], ie);
      assert(install.exitCode === 0, install.stderr);
      const source = "git+" + ssh + "@v1";
      setSettings(ie, { packages: [source] });
      const path = singleCheckout(ie);
      const ls = await runMito(bin, ["list"], ie);
      assert(ls.stdout.includes(source + " (" + path + ")"), ls.stdout);
      const update = await runMito(bin, ["update", https], ie);
      assert(update.exitCode === 0 && runGit(["rev-parse", "HEAD"], path) === fixture.initialSha, update.stderr + log());
      const remove = await runMito(bin, ["remove", "git:" + scp], ie);
      assert(remove.exitCode === 0 && !existsSync(path), remove.stderr);
    });

    await isolated("pkg: stale npm pin cannot load an extension from a different release", async ie => {
      const pkg = join(ie.agentDir, "npm/node_modules/stale");
      writeText(join(pkg, "extensions/index.js"), makeExtToolCode("check_pin", "Versioned tool"));
      setSettings(ie, { packages: ["npm:stale@2.0.0"] });
      for (const version of ["1.0.0", "2.0.0"]) {
        writeText(join(pkg, "package.json"), JSON.stringify({ version }));
        const { req } = await runMitoPrompt(bin, ie, server, [], "check pin");
        assert(toolNames(req).includes("check_pin") === (version === "2.0.0"), JSON.stringify(toolNames(req)));
      }
    });

    await isolated("pkg: one npm batch skips pins and current versions and limits targeted updates", async ie => {
      const pm = join(ie.root, "npm");
      const log = join(ie.root, "calls");
      const root = join(ie.agentDir, "npm");
      for (const name of ["a", "b", "current"]) {
        writeText(join(root, "node_modules", name, "package.json"), '{"version":"1.0.0"}');
      }
      writeExecutable(pm, `#!/bin/sh
if [ "$1" = view ]; then
  if [ "$2" = current ]; then echo '"1.0.0"'; else echo '"2.0.0"'; fi
elif [ "$1" = install ]; then
  echo "$*" >> "${log}"
  shift
  for spec do
    case "$spec" in --*) break ;; esac
    echo '{"version":"2.0.0"}' > "${root}/node_modules/\${spec%@*}/package.json"
  done
else exit 1; fi
`);
      setSettings(ie, { packages: ["npm:a", "npm:b", "npm:current", "npm:fixed@1.0.0"], npmCommand: [pm] });
      const update = await runMito(bin, ["update", "--extensions"], ie);
      assert(update.exitCode === 0 && update.stdout.includes("Updated 2 package(s)"), update.stderr + update.stdout);
      const lines = readFileSync(log, "utf8").trim().split("\n");
      assert(lines.length === 1 && lines[0].startsWith("install a@latest b@latest --prefix "), lines.join("\n"));
      for (const name of ["a", "b"]) writeText(join(root, "node_modules", name, "package.json"), '{"version":"1.0.0"}');
      const target = await runMito(bin, ["update", "npm:b"], ie);
      assert(target.exitCode === 0 && target.stdout.includes("Updated 1 package(s)"), target.stderr + target.stdout);
      assert(readSettings(join(root, "node_modules/a/package.json")).version === "1.0.0", "updated unselected source");
    });

    for (const manager of ["npm", "pnpm"]) {
      await isolated("pkg: migrate legacy global installs using " + manager + " without registry access", async ie => {
        const pm = join(ie.root, manager);
        const log = join(ie.root, "calls");
        const legacy = join(ie.root, "global/node_modules");
        const managed = join(ie.agentDir, "npm/node_modules");
        for (const name of ["old", "other"]) writeText(join(legacy, name, "package.json"), '{"version":"1.0.0"}');
        writeExecutable(pm, `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in
  root) echo "${legacy}" ;;
  list) echo '[{"dependencies":{"old":{"path":"${legacy}/old"},"other":{"path":"${legacy}/other"}}}]' ;;
  install)
    name=\${2%@*}
    mkdir -p "${managed}/$name"
    cp "${legacy}/$name/package.json" "${managed}/$name/package.json" ;;
  *) exit 1 ;;
esac
`);
        setSettings(ie, { packages: ["npm:old", "npm:other"], npmCommand: [pm] });
        const update = await runMito(bin, ["update", "--extensions"], ie);
        const calls = readFileSync(log, "utf8");
        assert(update.exitCode === 0 && !calls.includes("view") && !calls.includes("undefined"), update.stderr + calls);
        assert((calls.match(/^root -g$/gm)?.length ?? 0) === (manager === "npm" ? 1 : 0), calls);
        if (manager === "pnpm") assert(calls.includes("list -g --depth 0 --json"), calls);
        for (const name of ["old", "other"]) assert(existsSync(join(managed, name, "package.json")), calls);
      });
    }

    // Changelog notices must pass through live extension transforms and only be
    // consumed in the TUI. Capture the input at that public API as well as output.
    for (const [label, last, expected] of [
      ["fresh install", undefined, ""],
      ["invalid previous version", "latest", ""],
      ["incomplete previous version", "0.9", ""],
      ["numeric release order", "0.9.0", "Ten"],
      ["prerelease comparison", "0.9.0-beta.2", "Ten"],
      ["ignore previous build suffix", "v0.9.0+build.3", "Ten"],
      ["already seen prerelease", "0.10.0-20261020.7", ""],
      ["multiple new sections", "0.8.0", "Ten,Nine"],
    ] as const) {
      await isolated("extension changelog: " + label, async ie => {
        const pkg = join(ie.root, "notes");
        const key = JSON.stringify({ source: pkg, scope: "user" });
        const file = join(ie.root, "transform.log");
        const settings = join(ie.agentDir, "settings.json");
        const version = "0.10.0";
        const custom = label === "multiple new sections";
        const path = custom ? "docs/changes.md" : "CHANGELOG.md";
        writeText(join(pkg, "package.json"), JSON.stringify({
          name: "pkg-notes", version, pi: custom ? { changelogPath: path } : {},
        }));
        writeText(join(pkg, path), "## Unreleased\nFuture\n## [0.10.0] - today\nTen\n## invalid\nSkip\n## 0.9.0\nNine\n## [0.8.0]\nOld");
        writeText(join(pkg, "extensions/a.js"), `
          import {appendFileSync} from "node:fs";
          export default pi => pi.registerMarkdownTransformer(md => {
            appendFileSync(${JSON.stringify(file)}, JSON.stringify(md) + "\\n");
            return md.replace("Ten", "RenderedTen");
          }, {messageTypes: ["changelog"]});
        `);
        writeText(join(pkg, "extensions/b.js"), "export default pi => {}");
        setSettings(ie, { packages: [pkg], extensionChangelogVersions: last ? { [key]: last } : {} });
        await runTui(bin, ie, [], async tty => {
          if (expected) await tty.waitFor("RenderedTen");
        });
        const entries = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(s => JSON.parse(s)) : [];
        const want = expected ? ["## pkg-notes [0.10.0] - today\n\nTen" +
          (expected.includes("Nine") ? "\n\n## pkg-notes 0.9.0\n\nNine" : "")] : [];
        assert(JSON.stringify(entries) === JSON.stringify(want), JSON.stringify(entries));
        const versions = readSettings(settings).extensionChangelogVersions as Record<string, string>;
        const saved = last === "0.10.0-20261020.7" ? last : version;
        assert(versions[key] === saved && Object.keys(versions).length === 1, JSON.stringify(versions));
        if (custom) {
          await runTui(bin, ie, [], async () => {});
          assert(readFileSync(file, "utf8").trim().split("\n").length === 1, "notes shown twice");
        }
      });
    }

    for (const kind of ["directory", "escaping path", "escaping symlink", "disabled extension"]) {
      await isolated("extension changelog: skip " + kind, async ie => {
        const pkg = join(ie.root, "quiet");
        const path = kind === "escaping path" ? "../outside.md" : "CHANGELOG.md";
        writeText(join(pkg, "package.json"), JSON.stringify({ name: "quiet", version: "1.0.0", pi: { changelogPath: path } }));
        writeText(join(pkg, "extensions/tool.js"), "export default pi => {}");
        writeText(join(ie.root, "outside.md"), "## [1.0.0]\nPrivate");
        if (kind === "directory") mkdirSync(join(pkg, path));
        else if (kind === "escaping symlink") symlinkSync(join(ie.root, "outside.md"), join(pkg, path));
        else writeText(join(pkg, "CHANGELOG.md"), "## [1.0.0]\nFallback");
        setSettings(ie, { packages: [kind === "disabled extension" ? { source: pkg, extensions: [] } : pkg] });
        await runTui(bin, ie, [], async () => {});
        assert(!readSettings(join(ie.agentDir, "settings.json")).extensionChangelogVersions, "consumed unavailable notes");
      });
    }

    for (const [name, content, expected] of [
      ["relative link", "## [0.79.0]\n[Guide](docs/guide.md#intro)", ["blob/v0.79.0/packages/coding-agent/docs/guide.md#intro"]],
      ["legacy repository", "## 1.2.3\n[Agent](https://github.com/badlogic/pi-mono/blob/main/README.md)", ["earendil-works/pi/blob/v1.2.3/README.md"]],
      ["duplicate versions", "## [1.2.0]\nFirstRecord\n## [1.2.0]\nSecondRecord", ["FirstRecord", "SecondRecord"]],
      ["malformed headings", "## [Unreleased]\nFuture\n## [1.2]\nInvalid", ["Interactive TUI with searchable overlays"]],
      ["empty file", "", ["Interactive TUI with searchable overlays"]],
      ["unreadable directory", null, ["Interactive TUI with searchable overlays"]],
    ] as const) {
      await isolated("TUI /changelog: " + name, async ie => {
        const file = join(ie.cwd, "CHANGELOG.md");
        if (content === null) mkdirSync(file);
        else writeText(file, content);
        await runTui(bin, ie, [], async tty => {
          tty.write("/changelog\r");
          for (const text of expected) await tty.waitFor(text);
        });
      });
    }

    // =========================================================================
    // 1. PROMPT TEMPLATES (prompt-templates.test.ts)
    // =========================================================================
    await scenario("prompt-template: project discovery & frontmatter stripped", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.cwd, ".pi", "prompts", "review.md"),
          "---\ndescription: Code review helper\n---\nPlease review file $1 carefully.\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "/review app.ts");
        const user = allUserText(req);
        assert(user.includes("Please review file app.ts carefully."), `unexpected user text: ${user}`);
        assert(!user.includes("Code review helper"), `frontmatter leaked into prompt: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: global agent dir discovery", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.agentDir, "prompts", "global-cmd.md"),
          "---\ndescription: Global template\n---\nGLOBAL_MARKER:$1\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "/global-cmd zebra");
        const user = allUserText(req);
        assert(user.includes("GLOBAL_MARKER:zebra"), `unexpected user text: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: collision precedence (project overrides global)", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.agentDir, "prompts", "dup.md"), "FROM_GLOBAL:$1");
        writeText(join(ie.cwd, ".pi", "prompts", "dup.md"), "FROM_PROJECT:$1");
        const { req } = await runMitoPrompt(bin, ie, server, [], "/dup val");
        const user = allUserText(req);
        assert(user.includes("FROM_PROJECT:val"), `expected project template to win, got: ${user}`);
        assert(!user.includes("FROM_GLOBAL"), `global template leaked: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: positional $1 $2 and $@ substitution", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "prompts", "pos.md"), "ONE=$1|TWO=$2|ALL=$@");
        const { req } = await runMitoPrompt(bin, ie, server, [], "/pos alpha beta gamma");
        const user = allUserText(req);
        assert(user.includes("ONE=alpha|TWO=beta|ALL=alpha beta gamma"), `got: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: quoted single and double args", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "prompts", "greet.md"), "A=[$1] B=[$2] C=[$3]");
        const { req } = await runMitoPrompt(bin, ie, server, [], `/greet "Alice Smith" 'Bob Jones' Carol`);
        const user = allUserText(req);
        assert(user.includes("A=[Alice Smith] B=[Bob Jones] C=[Carol]"), `got: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: slice args ${@:2} and ${@:2:2}", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "prompts", "slice.md"), "TAIL=[${@:2}] MID=[${@:2:2}]");
        const { req } = await runMitoPrompt(bin, ie, server, [], "/slice one two three four");
        const user = allUserText(req);
        assert(user.includes("TAIL=[two three four] MID=[two three]"), `got: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: missing positional arg substitutes empty", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "prompts", "miss.md"), "FIRST=[$1] SECOND=[$2]");
        const { req } = await runMitoPrompt(bin, ie, server, [], "/miss onlyone");
        const user = allUserText(req);
        assert(user.includes("FIRST=[onlyone] SECOND=[]"), `got: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: --no-prompt-templates suppresses discovery", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "prompts", "hidden.md"), "EXPANDED_SHOULD_NOT_APPEAR");
        const { req } = await runMitoPrompt(bin, ie, server, ["--no-prompt-templates"], "/hidden");
        const user = allUserText(req);
        assert(user.includes("/hidden"), `expected raw /hidden, got: ${user}`);
        assert(!user.includes("EXPANDED_SHOULD_NOT_APPEAR"), `template expanded despite flag: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: explicit --prompt-template file and directory", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const extraFile = join(ie.root, "ext-prompts", "solo.md");
        writeText(extraFile, "---\ndescription: Solo\n---\nSOLO_OUT:$1\n");
        const r1 = await runMitoPrompt(bin, ie, server, ["--prompt-template", extraFile], "/solo moon");
        assert(allUserText(r1.req).includes("SOLO_OUT:moon"), `solo got: ${allUserText(r1.req)}`);

        const extraDir = join(ie.root, "dir-prompts");
        writeText(join(extraDir, "diritem.md"), "DIR_OUT:$1");
        const r2 = await runMitoPrompt(bin, ie, server, ["--prompt-template", extraDir], "/diritem sun");
        assert(allUserText(r2.req).includes("DIR_OUT:sun"), `dir got: ${allUserText(r2.req)}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("prompt-template: explicit --prompt-template works with --no-prompt-templates", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "prompts", "auto.md"), "AUTO_MUST_SKIP");
        const explicitFile = join(ie.root, "explicit.md");
        writeText(explicitFile, "EXPLICIT_OK:$1");
        const { req } = await runMitoPrompt(
          bin,
          ie,
          server,
          ["--no-prompt-templates", "--prompt-template", explicitFile],
          "/explicit check",
        );
        const user = allUserText(req);
        assert(user.includes("EXPLICIT_OK:check"), `got: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    // =========================================================================
    // 2. SKILLS (skills.test.ts)
    // =========================================================================
    await scenario("skills: valid SKILL.md injects <available_skills> XML in system prompt", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.cwd, ".pi", "skills", "pdf-tool", "SKILL.md"),
          "---\nname: pdf-tool\ndescription: Parse PDF files quickly\n---\nUse pdftotext.\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const sys = allSystemText(req);
        assert(sys.includes("<available_skills>"), `missing <available_skills> in system prompt: ${sys.slice(0, 400)}`);
        assert(sys.includes("<name>pdf-tool</name>"), `missing skill name: ${sys}`);
        assert(sys.includes("Parse PDF files quickly"), `missing skill description: ${sys}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("skills: invalid SKILL.md missing description is skipped", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.cwd, ".pi", "skills", "bad-skill", "SKILL.md"),
          "---\nname: bad-skill\n---\nNo description present.\n",
        );
        writeText(
          join(ie.cwd, ".pi", "skills", "good-skill", "SKILL.md"),
          "---\nname: good-skill\ndescription: Valid skill\n---\nBody.\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const sys = allSystemText(req);
        assert(sys.includes("<name>good-skill</name>"), `missing good-skill: ${sys}`);
        assert(!sys.includes("<name>bad-skill</name>"), `bad-skill should have been skipped: ${sys}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("skills: disable-model-invocation excludes from <available_skills>", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.cwd, ".pi", "skills", "manual-only", "SKILL.md"),
          "---\nname: manual-only\ndescription: Secret manual skill\ndisable-model-invocation: true\n---\nMANUAL_BODY\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const sys = allSystemText(req);
        assert(!sys.includes("manual-only"), `disable-model-invocation skill leaked into system prompt: ${sys}`);
        assert(!sys.includes("Secret manual skill"), `disable-model-invocation desc leaked: ${sys}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("skills: XML special chars escaped in <available_skills>", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.cwd, ".pi", "skills", "xml-esc", "SKILL.md"),
          "---\nname: xml-esc\ndescription: Use <a> & <b> tags\n---\nBody.\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const sys = allSystemText(req);
        assert(sys.includes("&lt;a&gt; &amp; &lt;b&gt;"), `expected XML escaping in: ${sys}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("skills: collision precedence keeps single winner (project over global)", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.agentDir, "skills", "shared", "SKILL.md"),
          "---\nname: shared\ndescription: GLOBAL_DESC_MARKER\n---\nGLOBAL_BODY\n",
        );
        writeText(
          join(ie.cwd, ".pi", "skills", "shared", "SKILL.md"),
          "---\nname: shared\ndescription: PROJECT_DESC_MARKER\n---\nPROJECT_BODY\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const sys = allSystemText(req);
        const count = (sys.match(/<name>shared<\/name>/g) ?? []).length;
        assert(count === 1, `expected exactly 1 shared skill entry, got ${count}: ${sys}`);
        assert(sys.includes("PROJECT_DESC_MARKER"), `expected project skill to win: ${sys}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("skills: --no-skills suppresses <available_skills>", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.cwd, ".pi", "skills", "suppressed", "SKILL.md"),
          "---\nname: suppressed\ndescription: Should be hidden\n---\nBody.\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, ["--no-skills"], "hi");
        const sys = allSystemText(req);
        assert(!sys.includes("<available_skills>"), `skills leaked despite --no-skills: ${sys}`);
        assert(!sys.includes("suppressed"), `skill name leaked despite --no-skills: ${sys}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("skills: /skill:<name> invocation expands skill body into prompt", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(
          join(ie.cwd, ".pi", "skills", "deploy", "SKILL.md"),
          "---\nname: deploy\ndescription: Deploy app\n---\nRUN_DEPLOY_STEPS_MARKER\n",
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "/skill:deploy staging");
        const user = allUserText(req);
        assert(user.includes("RUN_DEPLOY_STEPS_MARKER"), `expected skill body in prompt, got: ${user}`);
        assert(user.includes("staging"), `expected trailing args in prompt, got: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("skills: explicit --skill loads skill file and directory", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const skFile = join(ie.root, "one-skill", "SKILL.md");
        writeText(skFile, "---\nname: cli-file-skill\ndescription: Loaded via file flag\n---\nBody.\n");
        const r1 = await runMitoPrompt(bin, ie, server, ["--skill", skFile], "hi");
        assert(allSystemText(r1.req).includes("<name>cli-file-skill</name>"), `file skill missing`);

        const skDir = join(ie.root, "dir-skills");
        writeText(join(skDir, "nested", "SKILL.md"), "---\nname: cli-dir-skill\ndescription: Loaded via dir flag\n---\nBody.\n");
        const r2 = await runMitoPrompt(bin, ie, server, ["--skill", skDir], "hi");
        assert(allSystemText(r2.req).includes("<name>cli-dir-skill</name>"), `dir skill missing`);
      } finally {
        ie.cleanup();
      }
    });

    // =========================================================================
    // 3. EXTENSIONS DISCOVERY (extensions-discovery.test.ts)
    // =========================================================================
    await scenario("extensions: auto-discovers direct .ts in project extensions/", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "extensions", "proj_tool.ts"), makeExtToolCode("s2_proj_ts", "Project TS tool"));
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const names = toolNames(req);
        assert(names.includes("s2_proj_ts"), `expected s2_proj_ts in tools: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: auto-discovers direct .js in global extensions/", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.agentDir, "extensions", "glob_tool.js"), makeExtToolCode("s2_glob_js", "Global JS tool"));
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const names = toolNames(req);
        assert(names.includes("s2_glob_js"), `expected s2_glob_js in tools: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: subdir prefers index.ts over index.js", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const sub = join(ie.cwd, ".pi", "extensions", "idx-pref");
        writeText(join(sub, "index.ts"), makeExtToolCode("s2_from_ts", "TS wins"));
        writeText(join(sub, "index.js"), makeExtToolCode("s2_from_js", "JS loses"));
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const names = toolNames(req);
        assert(names.includes("s2_from_ts"), `expected s2_from_ts: ${names.join(", ")}`);
        assert(!names.includes("s2_from_js"), `did not expect s2_from_js: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: subdir package.json pi.extensions overrides index.ts & skips missing", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const sub = join(ie.cwd, ".pi", "extensions", "manifest-ext");
        writeText(join(sub, "index.ts"), makeExtToolCode("s2_index_ignored", "Should be ignored"));
        writeText(join(sub, "custom_a.ts"), makeExtToolCode("s2_manifest_a", "Manifest A"));
        writeText(join(sub, "custom_b.ts"), makeExtToolCode("s2_manifest_b", "Manifest B"));
        writeText(
          join(sub, "package.json"),
          JSON.stringify({
            name: "manifest-ext",
            pi: { extensions: ["./custom_a.ts", "./custom_b.ts", "./missing.ts"] },
          }),
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const names = toolNames(req);
        assert(names.includes("s2_manifest_a"), `missing s2_manifest_a: ${names.join(", ")}`);
        assert(names.includes("s2_manifest_b"), `missing s2_manifest_b: ${names.join(", ")}`);
        assert(!names.includes("s2_index_ignored"), `index.ts should be overridden: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: ignores subdir without index or package.json & no deep recursion", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "extensions", "helpers", "util.ts"), makeExtToolCode("s2_util", "Ignored"));
        writeText(
          join(ie.cwd, ".pi", "extensions", "container", "nested", "index.ts"),
          makeExtToolCode("s2_deep", "Too deep"),
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const names = toolNames(req);
        assert(!names.includes("s2_util"), `helper.ts should not be loaded: ${names.join(", ")}`);
        assert(!names.includes("s2_deep"), `nested/index.ts should not be loaded: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: symlink explicit -e pointing to discovered ext loads once", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const realPath = join(ie.cwd, ".pi", "extensions", "real_ext.ts");
        const aliasPath = join(ie.root, "alias_ext.ts");
        writeText(realPath, makeExtToolCode("s2_dedup_tool", "Deduped"));
        symlinkSync(realPath, aliasPath);
        const { req } = await runMitoPrompt(bin, ie, server, ["-e", aliasPath], "hi");
        const names = toolNames(req);
        const count = names.filter((n) => n === "s2_dedup_tool").length;
        assert(count === 1, `expected s2_dedup_tool once, got ${count}: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: --no-extensions suppresses auto-discovery", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "extensions", "auto.ts"), makeExtToolCode("s2_auto_off", "Should be off"));
        const { req } = await runMitoPrompt(bin, ie, server, ["--no-extensions"], "hi");
        const names = toolNames(req);
        assert(!names.includes("s2_auto_off"), `auto extension loaded despite --no-extensions: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: explicit -e still loads with --no-extensions", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        writeText(join(ie.cwd, ".pi", "extensions", "auto.ts"), makeExtToolCode("s2_auto_skip", "Skipped"));
        const explicitPath = join(ie.root, "explicit_ext.ts");
        writeText(explicitPath, makeExtToolCode("s2_explicit_on", "Loaded"));
        const { req } = await runMitoPrompt(bin, ie, server, ["--no-extensions", "-e", explicitPath], "hi");
        const names = toolNames(req);
        assert(names.includes("s2_explicit_on"), `explicit -e missing: ${names.join(", ")}`);
        assert(!names.includes("s2_auto_skip"), `auto ext leaked: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("extensions: before_agent_start hook injects into live system prompt", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const ext = `
export default function(pi) {
  pi.on("before_agent_start", async (event) => {
    return { systemPrompt: (event.systemPrompt ?? "") + "\\nS2_HOOK_SYS_MARKER" };
  });
}
`;
        writeText(join(ie.cwd, ".pi", "extensions", "hook.ts"), ext);
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const sys = allSystemText(req);
        assert(sys.includes("S2_HOOK_SYS_MARKER"), `hook marker missing from system prompt: ${sys.slice(0, 400)}`);
      } finally {
        ie.cleanup();
      }
    });

    // =========================================================================
    // 4. PACKAGE MANAGER (package-manager.test.ts)
    // =========================================================================
    await scenario("pkg: mito list empty reports No packages installed.", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const res = await runMito(bin, ["list"], ie);
        assert(res.exitCode === 0, `exit ${res.exitCode}: ${res.stderr}`);
        assert(res.stdout.includes("No packages installed."), `got: ${res.stdout}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: global local-path install -> list -> remove lifecycle", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const pkgDir = join(ie.root, "my-local-pkg");
        writeText(
          join(pkgDir, "package.json"),
          JSON.stringify({
            name: "my-local-pkg",
            pi: {
              extensions: ["./ext.ts"],
              skills: ["./skills"],
              prompts: ["./prompts"],
            },
          }),
        );
        writeText(join(pkgDir, "ext.ts"), makeExtToolCode("s2_pkg_local_tool", "From local pkg"));
        writeText(
          join(pkgDir, "skills", "pkg-sk", "SKILL.md"),
          "---\nname: pkg-sk\ndescription: Skill from local package\n---\nPKG_SKILL_BODY\n",
        );
        writeText(join(pkgDir, "prompts", "pkg-pr.md"), "PKG_PROMPT_OK:$1");

        const inst = await runMito(bin, ["install", pkgDir], ie);
        assert(inst.exitCode === 0, `install failed: ${inst.stderr}\n${inst.stdout}`);

        const ls = await runMito(bin, ["list"], ie);
        assert(ls.exitCode === 0 && ls.stdout.includes("User packages:"), `list failed: ${ls.stdout}`);

        const settings = readSettings(join(ie.agentDir, "settings.json"));
        const pkgs = (settings.packages ?? []) as string[];
        assert(pkgs.length === 1, `expected 1 package in settings.json, got ${JSON.stringify(pkgs)}`);

        // Verify live mito -p loads extension, skill, and prompt from the installed package!
        const { req } = await runMitoPrompt(bin, ie, server, [], "/pkg-pr hello");
        assert(toolNames(req).includes("s2_pkg_local_tool"), `pkg tool missing: ${toolNames(req).join(", ")}`);
        assert(allSystemText(req).includes("<name>pkg-sk</name>"), `pkg skill missing`);
        assert(allUserText(req).includes("PKG_PROMPT_OK:hello"), `pkg prompt missing: ${allUserText(req)}`);

        const rm = await runMito(bin, ["remove", pkgDir], ie);
        assert(rm.exitCode === 0, `remove failed: ${rm.stderr}`);
        assert(existsSync(pkgDir), "remove must never delete user's local package directory");

        const ls2 = await runMito(bin, ["list"], ie);
        assert(ls2.stdout.includes("No packages installed."), `expected empty after remove: ${ls2.stdout}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: --local project install -> list --approve -> remove --local", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const pkgDir = join(ie.root, "proj-pkg");
        writeText(join(pkgDir, "extensions", "index.ts"), makeExtToolCode("s2_proj_pkg", "Project pkg tool"));

        const inst = await runMito(bin, ["install", pkgDir, "--local"], ie);
        assert(inst.exitCode === 0, `local install failed: ${inst.stderr}\n${inst.stdout}`);

        const ls = await runMito(bin, ["list", "--approve"], ie);
        assert(ls.exitCode === 0 && ls.stdout.includes("Project packages:"), `list failed: ${ls.stdout}`);

        const gSettings = readSettings(join(ie.agentDir, "settings.json"));
        assert(!Array.isArray(gSettings.packages) || gSettings.packages.length === 0, "global settings must stay empty");

        const pSettings = readSettings(join(ie.cwd, ".pi", "settings.json"));
        assert(Array.isArray(pSettings.packages) && pSettings.packages.length === 1, "project settings must have 1 pkg");

        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        assert(toolNames(req).includes("s2_proj_pkg"), `project pkg tool missing: ${toolNames(req).join(", ")}`);

        const rm = await runMito(bin, ["remove", pkgDir, "--local", "--approve"], ie);
        assert(rm.exitCode === 0, `local remove failed: ${rm.stderr}`);

        const ls2 = await runMito(bin, ["list", "--approve"], ie);
        assert(ls2.stdout.includes("No packages installed."), `expected empty after local remove: ${ls2.stdout}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: settings.json filter patterns (-exclude / !glob / +force-include)", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const pkgDir = join(ie.root, "filtered-pkg");
        writeText(join(pkgDir, "extensions", "keep.ts"), makeExtToolCode("s2_flt_keep", "Keep"));
        writeText(join(pkgDir, "extensions", "drop.ts"), makeExtToolCode("s2_flt_drop", "Drop"));
        writeText(join(pkgDir, "extensions", "forced.ts"), makeExtToolCode("s2_flt_forced", "Forced"));
        writeText(
          join(ie.agentDir, "settings.json"),
          JSON.stringify({
            defaultProvider: "local",
            defaultModel: "mock-model",
            packages: [
              {
                source: pkgDir,
                extensions: ["!*.ts", "+extensions/keep.ts", "+extensions/forced.ts", "-extensions/drop.ts"],
              },
            ],
          }),
        );
        const { req } = await runMitoPrompt(bin, ie, server, [], "hi");
        const names = toolNames(req);
        assert(names.includes("s2_flt_keep"), `keep missing: ${names.join(", ")}`);
        assert(names.includes("s2_flt_forced"), `forced missing: ${names.join(", ")}`);
        assert(!names.includes("s2_flt_drop"), `drop should be excluded: ${names.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: git install -> list -> live tool -> update -> force-push -> remove", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const repo = gitd.createRepo("ext-live", {
          "extensions/index.ts": makeExtToolCode("s2_git_v1", "Git v1"),
        });
        const src = `git:${gitd.urlFor("ext-live")}`;

        const inst = await runMito(bin, ["install", src], ie);
        assert(inst.exitCode === 0, `git install failed: ${inst.stderr}\n${inst.stdout}`);

        const ls = await runMito(bin, ["list"], ie);
        assert(ls.exitCode === 0 && ls.stdout.includes("ext-live"), `list missing git pkg: ${ls.stdout}`);

        // Live mito -p sees v1 tool
        const r1 = await runMitoPrompt(bin, ie, server, [], "hi");
        assert(toolNames(r1.req).includes("s2_git_v1"), `v1 tool missing: ${toolNames(r1.req).join(", ")}`);

        // Push v2 commit to bare repo and run `mito update`
        gitd.commitFiles(
          repo.seedDir,
          { "extensions/index.ts": makeExtToolCode("s2_git_v2", "Git v2") },
          "bump to v2",
        );
        const upd1 = await runMito(bin, ["update"], ie);
        assert(upd1.exitCode === 0, `update v2 failed: ${upd1.stderr}\n${upd1.stdout}`);
        assert(upd1.stdout.includes("Updated 1 package(s)"), `expected update report, got: ${upd1.stdout}`);

        const r2 = await runMitoPrompt(bin, ie, server, [], "hi");
        assert(toolNames(r2.req).includes("s2_git_v2"), `v2 tool missing: ${toolNames(r2.req).join(", ")}`);
        assert(!toolNames(r2.req).includes("s2_git_v1"), `v1 tool should be replaced: ${toolNames(r2.req).join(", ")}`);

        // Force-push rewritten history and verify `mito update` recovers cleanly!
        gitd.forceRewrite(
          repo.seedDir,
          { "extensions/index.ts": makeExtToolCode("s2_git_rewritten", "Git force-pushed") },
          "rewrite history",
        );
        const upd2 = await runMito(bin, ["update"], ie);
        assert(upd2.exitCode === 0, `force-push update failed: ${upd2.stderr}\n${upd2.stdout}`);
        assert(upd2.stdout.includes("Updated 1 package(s)"), `expected rewrite update report, got: ${upd2.stdout}`);

        const r3 = await runMitoPrompt(bin, ie, server, [], "hi");
        assert(toolNames(r3.req).includes("s2_git_rewritten"), `rewritten tool missing: ${toolNames(r3.req).join(", ")}`);

        // Verify managed clone directory is deleted on `mito remove`
        const lsLine = ls.stdout.split("\n").find((l) => l.includes("ext-live")) ?? "";
        const m = lsLine.match(/\(([^)]+)\)/);
        const cloneDir = m ? m[1] : "";
        assert(cloneDir && existsSync(cloneDir), `expected managed clone dir to exist: ${lsLine}`);

        const rm = await runMito(bin, ["remove", src], ie);
        assert(rm.exitCode === 0, `git remove failed: ${rm.stderr}\n${rm.stdout}`);
        assert(!existsSync(cloneDir), `expected managed clone dir deleted after remove: ${cloneDir}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: git pinned @ref installs at tag v1 and stays pinned on update", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const repo = gitd.createRepo("ext-pinned", {
          "extensions/index.ts": makeExtToolCode("s2_pin_v1", "Pinned v1"),
        });
        runGit(["tag", "v1"], repo.seedDir);
        runGit(["push", "origin", "v1"], repo.seedDir);
        gitd.commitFiles(
          repo.seedDir,
          { "extensions/index.ts": makeExtToolCode("s2_pin_v2", "Head v2") },
          "advance main to v2",
          "v2",
        );

        const srcV1 = `git:${gitd.urlFor("ext-pinned")}@v1`;
        const inst = await runMito(bin, ["install", srcV1], ie);
        assert(inst.exitCode === 0, `pinned install failed: ${inst.stderr}\n${inst.stdout}`);

        const r1 = await runMitoPrompt(bin, ie, server, [], "hi");
        const names1 = toolNames(r1.req);
        assert(names1.includes("s2_pin_v1"), `expected v1 tool from @v1 pin: ${names1.join(", ")}`);
        assert(!names1.includes("s2_pin_v2"), `HEAD v2 leaked past @v1 pin: ${names1.join(", ")}`);

        // Update must stay on @v1 (NOT jump to v2 HEAD)
        const upd = await runMito(bin, ["update"], ie);
        assert(upd.exitCode === 0, `pinned update failed: ${upd.stderr}\n${upd.stdout}`);
        assert(upd.stdout.includes("already up to date"), `expected already up to date, got: ${upd.stdout}`);

        const r2 = await runMitoPrompt(bin, ie, server, [], "hi");
        assert(toolNames(r2.req).includes("s2_pin_v1"), `pin drifted on update: ${toolNames(r2.req).join(", ")}`);
        assert(!toolNames(r2.req).includes("s2_pin_v2"), `pin drifted to v2 on update`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: git --local project install & update (saved trust)", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const repo = gitd.createRepo("ext-local-git", {
          "extensions/index.ts": makeExtToolCode("s2_lgit_v1", "Local git v1"),
        });
        const src = `git:${gitd.urlFor("ext-local-git")}`;
        const inst = await runMito(bin, ["install", src, "--local"], ie);
        assert(inst.exitCode === 0, `local git install failed: ${inst.stderr}\n${inst.stdout}`);

        const ls = await runMito(bin, ["list", "--approve"], ie);
        assert(ls.stdout.includes("Project packages:") && ls.stdout.includes("ext-local-git"), `got: ${ls.stdout}`);

        // Push v2 commit. Without saved trust in trust.json, `mito update` (even with --approve)
        // must NOT update project packages (upstream parity: update only honors saved trust).
        gitd.commitFiles(
          repo.seedDir,
          { "extensions/index.ts": makeExtToolCode("s2_lgit_v2", "Local git v2") },
          "bump local git to v2",
        );
        const updUntrusted = await runMito(bin, ["update", "--approve"], ie);
        assert(updUntrusted.exitCode === 0, `untrusted update failed: ${updUntrusted.stderr}\n${updUntrusted.stdout}`);
        assert(
          updUntrusted.stdout.includes("already up to date"),
          `expected untrusted update to skip project pkg, got: ${updUntrusted.stdout}`,
        );

        // Now persist saved project trust in trust.json and run `mito update`.
        writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }, null, 2) + "\n");
        const upd = await runMito(bin, ["update"], ie);
        assert(upd.exitCode === 0, `local git update failed: ${upd.stderr}\n${upd.stdout}`);
        assert(upd.stdout.includes("Updated 1 package(s)"), `expected local git update report, got: ${upd.stdout}`);

        const r = await runMitoPrompt(bin, ie, server, [], "hi");
        const names = toolNames(r.req);
        assert(names.includes("s2_lgit_v2"), `expected updated local git tool s2_lgit_v2: ${names.join(", ")}`);
        assert(!names.includes("s2_lgit_v1"), `old local git tool s2_lgit_v1 remained: ${names.join(", ")}`);

        const rm = await runMito(bin, ["remove", src, "--local", "--approve"], ie);
        assert(rm.exitCode === 0, `local git remove failed: ${rm.stderr}\n${rm.stdout}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: reinstalling git @v2 over @v1 replaces @v1 in settings.json and activates @v2", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const repo = gitd.createRepo("ext-ref-swap", {
          "extensions/index.ts": makeExtToolCode("s2_swap_v1", "Swap v1"),
        });
        runGit(["tag", "v1"], repo.seedDir);
        runGit(["push", "origin", "v1"], repo.seedDir);
        gitd.commitFiles(
          repo.seedDir,
          { "extensions/index.ts": makeExtToolCode("s2_swap_v2", "Swap v2") },
          "tag v2",
          "v2",
        );

        const srcV1 = `git:${gitd.urlFor("ext-ref-swap")}@v1`;
        const srcV2 = `git:${gitd.urlFor("ext-ref-swap")}@v2`;
        const i1 = await runMito(bin, ["install", srcV1], ie);
        assert(i1.exitCode === 0, `install @v1 failed: ${i1.stderr}\n${i1.stdout}`);

        const r1 = await runMitoPrompt(bin, ie, server, [], "hi");
        assert(toolNames(r1.req).includes("s2_swap_v1"), `v1 missing: ${toolNames(r1.req).join(", ")}`);

        const i2 = await runMito(bin, ["install", srcV2], ie);
        assert(i2.exitCode === 0, `reinstall @v2 failed: ${i2.stderr}\n${i2.stdout}`);

        const gSettings = readSettings(join(ie.agentDir, "settings.json"));
        const pkgs = Array.isArray(gSettings.packages) ? (gSettings.packages as unknown[]) : [];
        assert(pkgs.length === 1, `expected exactly 1 package entry after ref swap, got: ${JSON.stringify(pkgs)}`);
        assert(pkgs[0] === srcV2, `expected settings.json updated to ${srcV2}, got: ${JSON.stringify(pkgs)}`);

        const r2 = await runMitoPrompt(bin, ie, server, [], "hi");
        const names2 = toolNames(r2.req);
        assert(names2.includes("s2_swap_v2"), `v2 missing after ref swap: ${names2.join(", ")}`);
        assert(!names2.includes("s2_swap_v1"), `v1 still active after ref swap: ${names2.join(", ")}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: offline mode blocks remote install, skips update honestly, allows local", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const remoteSrc = `git:${gitd.urlFor("nonexistent-offline")}`;
        const remoteRes = await runMito(bin, ["install", remoteSrc], ie, { PI_OFFLINE: "1" });
        assert(remoteRes.exitCode !== 0, `expected offline remote install to fail`);
        assert(remoteRes.stderr.toLowerCase().includes("offline"), `expected offline message, got: ${remoteRes.stderr}`);

        const updRes = await runMito(bin, ["update", "--offline"], ie);
        assert(updRes.exitCode === 0, `offline update exit ${updRes.exitCode}: ${updRes.stderr}`);
        assert(updRes.stdout.includes("Skipped package updates (offline mode)"), `got: ${updRes.stdout}`);

        const localPkg = join(ie.root, "offline-local-pkg");
        writeText(join(localPkg, "extensions", "index.ts"), makeExtToolCode("s2_off_local", "Offline local"));
        const locRes = await runMito(bin, ["install", localPkg], ie, { PI_OFFLINE: "1" });
        assert(locRes.exitCode === 0, `local install should succeed offline: ${locRes.stderr}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("pkg: git update surfaces fetch error honestly instead of claiming up to date", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const repo = gitd.createRepo("ext-vanish", {
          "extensions/index.ts": makeExtToolCode("s2_vanish", "Will vanish"),
        });
        const src = `git:${gitd.urlFor("ext-vanish")}`;
        const inst = await runMito(bin, ["install", src], ie);
        assert(inst.exitCode === 0, `install failed: ${inst.stderr}`);

        // Delete the bare repo on the git daemon to force real fetch failure.
        rmSync(repo.bareDir, { recursive: true, force: true });
        const upd = await runMito(bin, ["update"], ie);
        assert(upd.exitCode !== 0, `expected non-zero exit when remote fetch fails, stdout=${upd.stdout}`);
        assert(!upd.stdout.includes("already up to date"), `must not falsely claim up to date`);
        assert(
          upd.stderr.includes("git fetch origin failed") || upd.stderr.includes("ext-vanish"),
          `expected specific fetch failure diagnostic in stderr, got: ${upd.stderr}`,
        );
      } finally {
        ie.cleanup();
      }
    });

    await scenario("cli: explicit --prompt-template strips frontmatter and newline-separated /template\\narg works", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const tmplPath = join(ie.root, "nl-tmpl.md");
        writeText(
          tmplPath,
          "---\ndescription: Newline template\n---\nTMPL_BODY_MARKER arg=$1\n",
        );
        const r = await runMitoPrompt(bin, ie, server, ["--prompt-template", tmplPath], "/nl-tmpl\nhello-nl");
        const user = allUserText(r.req);
        assert(user.includes("TMPL_BODY_MARKER arg=hello-nl"), `expected expanded template, got: ${user}`);
        assert(!user.includes("description: Newline template"), `frontmatter leaked into prompt: ${user}`);
        assert(!user.includes("---"), `frontmatter delimiter leaked into prompt: ${user}`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("cli: explicit --skill honors disable-model-invocation: true", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const skPath = join(ie.root, "manual-only", "SKILL.md");
        writeText(
          skPath,
          "---\nname: manual-cli-skill\ndescription: Must stay hidden from system prompt\ndisable-model-invocation: true\n---\nMANUAL_BODY_MARKER\n",
        );
        const r1 = await runMitoPrompt(bin, ie, server, ["--skill", skPath], "hi");
        const sys = allSystemText(r1.req);
        assert(!sys.includes("manual-cli-skill"), `disable-model-invocation skill leaked into system prompt: ${sys}`);
        assert(!sys.includes("Must stay hidden"), `skill description leaked into system prompt: ${sys}`);

        const r2 = await runMitoPrompt(bin, ie, server, ["--skill", skPath], "/skill:manual-cli-skill go");
        assert(allUserText(r2.req).includes("MANUAL_BODY_MARKER"), `manual /skill: invocation failed`);
      } finally {
        ie.cleanup();
      }
    });

    await scenario("cli: broken extension surfaces load error diagnostic on stderr", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const brokenPath = join(ie.root, "broken-ext.ts");
        writeText(brokenPath, "throw new Error('BOOM_BROKEN_EXT_MARKER');\n");
        const res = await runMito(bin, ["-e", brokenPath, "-p", "hi"], ie);
        assert(res.exitCode !== 0, `expected non-zero exit for broken -e extension`);
        assert(
          res.stderr.includes("BOOM_BROKEN_EXT_MARKER") || res.stderr.includes("broken-ext.ts"),
          `expected broken extension diagnostic in stderr, got: ${res.stderr}`,
        );
      } finally {
        ie.cleanup();
      }
    });

    await scenario("proxy: --proxy-url without dedicated proxy auth token fails clearly (#11938)", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const res = await runMito(bin, ["--proxy-url", "http://127.0.0.1:19090", "-p", "hi"], ie);
        assert(res.exitCode !== 0, `expected non-zero exit when proxy token is missing`);
        assert(
          res.stderr.includes("PI_PROXY_AUTH_TOKEN") || res.stderr.includes("--proxy-auth-token"),
          `expected missing proxy auth token diagnostic, got: ${res.stderr}`,
        );
      } finally {
        ie.cleanup();
      }
    });

    await scenario("ext: prepare_next_turn mutates turn 2 system prompt after a tool call (#11881)", async () => {
      const ie = createIsolatedEnv(server.baseUrl);
      try {
        const extPath = join(ie.root, "next-turn-ext.ts");
        writeText(
          extPath,
          `export default function (pi: any) {
  pi.registerTool({
    name: "s2_ping_tool",
    label: "Ping",
    description: "Returns pong",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "pong-ok" }] };
    },
  });
  pi.on("prepare_next_turn", (ev: any) => {
    return { systemPrompt: "LIVE_PREPARE_NEXT_TURN_SYS_MARKER_T" + String(ev.turnIndex ?? "?") };
  });
}
`,
        );
        server.reset("done", (_req, turnIndex) => {
          if (turnIndex === 0) {
            return { toolCall: { id: "call_ping_1", name: "s2_ping_tool", args: {} } };
          }
          return { text: "FINAL_OK" };
        });
        const res = await runMito(bin, ["-e", extPath, "-p", "call ping"], ie);
        assert(res.exitCode === 0, `mito failed: ${res.stderr}\n${res.stdout}`);
        assert(server.requests.length >= 2, `expected >= 2 LLM requests (tool call + turn 2), got ${server.requests.length}`);
        const turn1Sys = allSystemText(server.requests[0]);
        const turn2Sys = allSystemText(server.requests[1]);
        assert(!turn1Sys.includes("LIVE_PREPARE_NEXT_TURN_SYS_MARKER"), `turn 1 should not yet have turn 2 snapshot`);
        assert(
          turn2Sys.includes("LIVE_PREPARE_NEXT_TURN_SYS_MARKER_T1"),
          `turn 2 system prompt missing prepare_next_turn update, got: ${turn2Sys}`,
        );
      } finally {
        ie.cleanup();
      }
    });

    // Upstream package-manager.test.ts: configured paths, resource manifests, and package deltas.
    for (const scope of ["user", "project"] as const) {
      await isolated(`extensions: ${scope} settings resolve relative paths and manifest directories`, async (ie) => {
        const base = scope === "user" ? ie.agentDir : join(ie.cwd, ".pi");
        const settings = join(base, "settings.json");
        writeText(join(base, "custom", "package.json"), JSON.stringify({ pi: { extensions: ["src/main.js"] } }));
        writeText(join(base, "custom", "src", "main.js"), makeExtToolCode("configured_ext", "Manifest entry"));
        writeText(join(base, "custom", "index.ts"), makeExtToolCode("shadowed_index", "Fallback index"));
        writeText(join(base, "standalone.ts"), makeExtToolCode("configured_file", "Settings path"));
        writeText(settings, JSON.stringify({
          ...(existsSync(settings) ? readSettings(settings) : {}),
          extensions: ["custom", "standalone.ts"],
        }));
        const { req } = await runMitoPrompt(bin, ie, server, [], "configured extensions");
        assertTools(req, ["configured_ext", "configured_file"], ["shadowed_index"]);
      });
    }

    await isolated("extensions: settings glob exclusion hides an auto-discovered sibling", async (ie) => {
      writeText(join(ie.agentDir, "extensions", "a-hide.ts"), makeExtToolCode("hidden_ext", "Excluded"));
      writeText(join(ie.agentDir, "extensions", "b-keep.ts"), makeExtToolCode("visible_ext", "Included"));
      setSettings(ie, { extensions: ["!extensions/*-hide.ts"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "settings override");
      assertTools(req, ["visible_ext"], ["hidden_ext"]);
    });

    await isolated("extensions: settings glob exclusions only affect their own scope", async (ie) => {
      writeText(join(ie.agentDir, "extensions", "user.ts"), makeExtToolCode("user_auto", "User extension"));
      writeText(join(ie.cwd, ".pi", "extensions", "project.ts"), makeExtToolCode("project_auto", "Project extension"));
      setSettings(ie, { extensions: ["!*.ts"] });
      let { req } = await runMitoPrompt(bin, ie, server, [], "user exclusion");
      assertTools(req, ["project_auto"], ["user_auto"]);

      setSettings(ie, { extensions: [] });
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["!*.ts"] }));
      ({ req } = await runMitoPrompt(bin, ie, server, [], "project exclusion"));
      assertTools(req, ["user_auto"], ["project_auto"]);
    });

    await isolated("extensions: project symlink outranks a configured user extension with the same realpath", async (ie) => {
      const shared = join(ie.agentDir, "shared.ts");
      writeText(shared, makeExtToolCode("symlink_tool", "Project symlink", `
        const fs = require("node:fs");
        fs.appendFileSync("factory.log", "loaded\\n");
      `));
      setSettings(ie, { extensions: ["shared.ts"] });
      const projectExtensions = join(ie.cwd, ".pi", "extensions");
      writeText(join(projectExtensions, "competitor.ts"), makeExtToolCode("symlink_tool", "Discovered project"));
      symlinkSync(shared, join(projectExtensions, "alias.ts"));

      const { req } = await runMitoPrompt(bin, ie, server, [], "project symlink precedence");
      const defs = req.tools.map((t) => t.function as Record<string, unknown>).filter((t) => t?.name === "symlink_tool");
      assert(defs.length === 1 && defs[0].description === "Project symlink", JSON.stringify(defs));
      assert(readFileSync(join(ie.cwd, "factory.log"), "utf8") === "loaded\n", "shared extension should load once");

      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["-extensions/alias.ts"] }));
      await runMitoPrompt(bin, ie, server, [], "exclude project symlink");
      assert(readFileSync(join(ie.cwd, "factory.log"), "utf8") === "loaded\n", "excluded project alias should suppress the shared extension");
    });

    await isolated("extensions: settings expand home-relative paths and exact exclusions", async (ie) => {
      const hidden = join(ie.home, "hide.ts");
      writeText(join(ie.home, "keep.ts"), makeExtToolCode("home_visible", "Home-relative extension"));
      writeText(hidden, makeExtToolCode("home_hidden", "Excluded home extension"));
      setSettings(ie, { extensions: ["~/keep.ts", hidden, "-~/hide.ts"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "home-relative settings");
      assertTools(req, ["home_visible"], ["home_hidden"]);
    });

    await isolated("extensions: --no-extensions suppresses settings and accepts an explicit JS directory", async (ie) => {
      writeText(join(ie.agentDir, "from-settings.ts"), makeExtToolCode("settings_ext", "Configured"));
      setSettings(ie, { extensions: ["from-settings.ts"] });
      writeText(join(ie.cwd, "explicit", "index.js"), makeExtToolCode("explicit_js", "Explicit JS"));
      const { req } = await runMitoPrompt(bin, ie, server, ["--no-extensions", "--extension", "explicit"], "hi");
      assertTools(req, ["explicit_js"], ["settings_ext"]);
    });

    await isolated("extensions: explicit symlink to an auto-discovered extension runs its factory once", async (ie) => {
      const real = join(ie.agentDir, "extensions", "real.ts");
      writeText(real, makeExtToolCode("single_factory", "Canonical", `
        const fs = require("node:fs");
        fs.appendFileSync("factory.log", "loaded\\n");
      `));
      symlinkSync(real, join(ie.cwd, "alias.ts"));
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", "alias.ts"], "symlink");
      assertTools(req, ["single_factory"]);
      assert(readFileSync(join(ie.cwd, "factory.log"), "utf8") === "loaded\n", "factory ran more than once");
    });

    await isolated("extensions: explicit tool wins collision and both paths appear in diagnostic", async (ie) => {
      const discovered = join(ie.agentDir, "extensions", "discovered.ts");
      writeText(discovered, makeExtToolCode("collision_tool", "Discovered description"));
      writeText(join(ie.cwd, "explicit.js"), makeExtToolCode("collision_tool", "Explicit description"));
      const { res, req } = await runMitoPrompt(bin, ie, server, ["-e", "explicit.js"], "collisions");
      const defs = req.tools.map((t) => t.function as Record<string, unknown>).filter((t) => t?.name === "collision_tool");
      assert(defs.length === 1 && defs[0].description === "Explicit description", JSON.stringify(defs));
      assert(res.stderr.includes('Tool "collision_tool" conflicts with') &&
        res.stderr.includes("explicit.js") && res.stderr.includes(discovered), res.stderr);
    });

    await isolated("extensions: configured project tool outranks discovered project and configured user tools", async (ie) => {
      setSettings(ie, { extensions: ["user.ts"] });
      writeText(join(ie.agentDir, "user.ts"), makeExtToolCode("layered_tool", "Configured user"));
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["project.js"] }));
      writeText(join(ie.cwd, ".pi", "project.js"), makeExtToolCode("layered_tool", "Configured project"));
      writeText(join(ie.cwd, ".pi", "extensions", "auto.ts"), makeExtToolCode("layered_tool", "Discovered project"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "layered tool");
      const defs = req.tools.map((t) => t.function as Record<string, unknown>).filter((t) => t?.name === "layered_tool");
      assert(defs.length === 1 && defs[0].description === "Configured project", JSON.stringify(defs));
    });

    for (const kind of ["extensions", "skills", "prompts"] as const) {
      await isolated(`pkg: manifest ${kind} glob negation and settings filter compose`, async (ie) => {
        const file = (id: string) =>
          kind === "extensions" ? `${id}.ts` : kind === "skills" ? `${id}/SKILL.md` : `${id}.md`;
        const body = (id: string) => kind === "extensions"
          ? makeExtToolCode(id.replaceAll("-", "_"), id)
          : kind === "skills" ? skillText(id, id) : id.toUpperCase();
        const pkg = join(ie.root, "pkg");
        const paths = ["kept-item", "manifest-drop", "settings-drop"].map(file);
        writeText(join(pkg, "package.json"), JSON.stringify({
          pi: { [kind]: [`assets/${kind === "skills" ? "*" : "*.*"}`, `!assets/${paths[1]}`] },
        }));
        for (const [i, id] of ["kept-item", "manifest-drop", "settings-drop"].entries()) {
          writeText(join(pkg, "assets", paths[i]), body(id));
        }
        setSettings(ie, { packages: [{ source: pkg, [kind]: [`!assets/${paths[2]}`] }] });
        if (kind === "prompts") {
          for (const [i, id] of ["kept-item", "manifest-drop", "settings-drop"].entries()) {
            const { req } = await runMitoPrompt(bin, ie, server, [], `/${id}`);
            const expected = i === 0 ? "KEPT-ITEM" : `/${id}`;
            assert(allUserText(req) === expected, `${id}: ${allUserText(req)}`);
          }
        } else {
          const { req } = await runMitoPrompt(bin, ie, server, [], "package resources");
          if (kind === "extensions") {
            assertTools(req, ["kept_item"], ["manifest_drop", "settings_drop"]);
          } else {
            const sys = allSystemText(req);
            assert(sys.includes("kept-item") && !sys.includes("manifest-drop") && !sys.includes("settings-drop"), sys);
          }
        }
      });
    }

    for (const autoload of [true, false]) {
      await isolated(`pkg: project ${autoload ? "replacement" : "delta"} layers over the same user package`, async (ie) => {
        const pkg = join(ie.root, "layered");
        writeText(join(pkg, "extensions", "a.ts"), makeExtToolCode("pkg_a", "A"));
        writeText(join(pkg, "extensions", "b.ts"), makeExtToolCode("pkg_b", "B"));
        writeText(join(pkg, "extensions", "c.ts"), makeExtToolCode("pkg_c", "C"));
        setSettings(ie, { packages: [{ source: pkg, extensions: ["extensions/a.ts", "extensions/b.ts"] }] });
        writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({
          packages: [{ source: pkg, autoload, extensions: autoload ? ["extensions/c.ts"] : ["-extensions/a.ts", "+extensions/c.ts"] }],
        }));
        const { req } = await runMitoPrompt(bin, ie, server, [], "package layering");
        assertTools(req, autoload ? ["pkg_c"] : ["pkg_b", "pkg_c"], autoload ? ["pkg_a", "pkg_b"] : ["pkg_a"]);
      });
    }

    await isolated("pkg: structured entries fall back to convention directories for omitted manifest fields", async (ie) => {
      const pkg = join(ie.root, "partial-manifest");
      writeText(join(pkg, "package.json"), JSON.stringify({ pi: { prompts: ["task.md"] } }));
      writeText(join(pkg, "task.md"), "MANIFEST_TASK");
      writeText(join(pkg, "extensions", "keep.js"), makeExtToolCode("convention_tool", "Convention"));
      setSettings(ie, { packages: [pkg] });
      const manifestOnly = await runMitoPrompt(bin, ie, server, [], "/task");
      assertTools(manifestOnly.req, [], ["convention_tool"]);
      assert(allUserText(manifestOnly.req) === "MANIFEST_TASK", allUserText(manifestOnly.req));
      setSettings(ie, { packages: [{ source: pkg, extensions: ["extensions/*.js"] }] });
      const structured = await runMitoPrompt(bin, ie, server, [], "/task");
      assertTools(structured.req, ["convention_tool"]);
      assert(allUserText(structured.req) === "MANIFEST_TASK", allUserText(structured.req));
    });

    await isolated("pkg: a local package can be removed using a symlink alias", async (ie) => {
      const source = join(ie.cwd, "local.js");
      const alias = join(ie.cwd, "alias.js");
      writeText(source, makeExtToolCode("removable_tool", "Local package"));
      symlinkSync(source, alias);
      const installed = await runMito(bin, ["install", "./local.js"], ie);
      assert(installed.exitCode === 0, installed.stderr);
      const active = await runMitoPrompt(bin, ie, server, [], "installed");
      assertTools(active.req, ["removable_tool"]);
      const removed = await runMito(bin, ["remove", "./alias.js"], ie);
      assert(removed.exitCode === 0 && existsSync(source), `${removed.stdout}\n${removed.stderr}`);
      const inactive = await runMitoPrompt(bin, ie, server, [], "removed");
      assertTools(inactive.req, [], ["removable_tool"]);
    });

    await isolated("pkg: missing local source fails without persisting the entry", async (ie) => {
      const res = await runMito(bin, ["install", "./missing-local"], ie);
      assert(res.exitCode !== 0 && res.stderr.includes("missing-local"), `${res.stdout}\n${res.stderr}`);
      assert(!readFileSync(join(ie.agentDir, "settings.json"), "utf8").includes("missing-local"), "invalid source persisted");
    });

    // Upstream resource-loader.test.ts and skills.test.ts: live resource visibility.
    await isolated("skills: nested global .agents skill is auto-discovered", async (ie) => {
      writeText(join(ie.home, ".agents", "skills", "topic", "SKILL.md"), skillText("global-agents", "GLOBAL_AGENTS"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "global agents");
      assert(allSystemText(req).includes("GLOBAL_AGENTS"), allSystemText(req));
    });

    await isolated("skills: root SKILL.md shadows nested skills in the same directory", async (ie) => {
      const base = join(ie.cwd, ".pi", "skills", "parent");
      writeText(join(base, "SKILL.md"), skillText("parent", "PARENT_SKILL"));
      writeText(join(base, "nested", "SKILL.md"), skillText("nested", "NESTED_SKILL"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "nested skills");
      const sys = allSystemText(req);
      assert(sys.includes("PARENT_SKILL") && !sys.includes("NESTED_SKILL"), sys);
    });

    await isolated("skills: auto-discovery ignores companion markdown under a skill directory", async (ie) => {
      const base = join(ie.agentDir, "skills", "main");
      writeText(join(base, "SKILL.md"), skillText("main", "MAIN_SKILL"));
      writeText(join(base, "helper.md"), skillText("helper", "HELPER_SKILL"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "companion files");
      const sys = allSystemText(req);
      assert(sys.includes("MAIN_SKILL") && !sys.includes("HELPER_SKILL"), sys);
    });

    await isolated("skills: explicit path survives --no-skills while discovery stays disabled", async (ie) => {
      writeText(join(ie.cwd, ".pi", "skills", "auto", "SKILL.md"), skillText("auto", "AUTO_SKILL"));
      writeText(join(ie.cwd, "manual.md"), skillText("manual", "MANUAL_SKILL"));
      const { req } = await runMitoPrompt(bin, ie, server, ["--no-skills", "--skill", "manual.md"], "explicit skill");
      const sys = allSystemText(req);
      assert(sys.includes("MANUAL_SKILL") && !sys.includes("AUTO_SKILL"), sys);
    });

    for (const [upstreamCase, body, args, expected] of [
      ["identical wildcard syntaxes", "ARGS=$@ vs $ARGUMENTS", "a b", "ARGS=a b vs a b"],
      ["empty quoted positional argument", 'LEFT=$1; RIGHT=$2', '"" second', "LEFT=; RIGHT=second"],
      ["no recursive substitution", 'FIRST=$1; REST=$@', '$2 z', "FIRST=$2; REST=$2 z"],
      ["Unicode arguments", 'RESULT=$1,$2', 'é 草', "RESULT=é,草"],
    ]) {
      await isolated(`prompt-template: ${upstreamCase}`, async (ie) => {
        writeText(join(ie.cwd, ".pi", "prompts", "substitute.md"), body);
        const { req } = await runMitoPrompt(bin, ie, server, [], `/substitute ${args}`);
        assert(allUserText(req) === expected, allUserText(req));
      });
    }

    // Exercise the provider boundary, including the request after a tool call.
    await isolated("extensions: two factories chain before_agent_start and ctx.getSystemPrompt()", async (ie) => {
      writeText(join(ie.cwd, "one.js"), `
        export default pi => pi.on("before_agent_start", ev => ({
          systemPrompt: ev.systemPrompt + " FIRST_FACTORY",
          message: { customType: "status", content: "fixture", display: false, details: { source: 1 } }
        }));
      `);
      writeText(join(ie.cwd, "two.js"), `
        export default pi => pi.on("before_agent_start", (ev, ctx) => ({
          systemPrompt: ev.messageType === "user" && ctx.getSystemPromptOptions() === ev.systemPromptOptions &&
            ctx.getSystemPrompt() === ev.systemPrompt ? ev.systemPrompt + " SECOND_FACTORY" : "stale"
        }));
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", "one.js", "-e", "two.js"], "start");
      assert(allSystemText(req).includes("FIRST_FACTORY SECOND_FACTORY"), allSystemText(req));
    });

    await isolated("extensions: mutated input reaches execute and tool_result under the original ID", async (ie) => {
      writeText(join(ie.cwd, "args.js"), makeExtToolCode("rewrite", "Rewrite", `
        pi.on("tool_call", ev => { ev.input.msg += "-changed"; });
        pi.on("tool_result", ev => ({
          content: [{type: "text", text: [ev.toolCallId, ev.input.msg, ev.content[0].text].join("/")}]
        }));
      `));
      const result = await runToolRound(ie, "args.js", "rewrite", { msg: "initial" });
      assert(result === "live_round/initial-changed/ok:initial-changed", result);
    });

    await isolated("extensions: a later tool_call can block the mutated input before execute", async (ie) => {
      writeText(join(ie.cwd, "deny.js"), makeExtToolCode("guarded", "Guarded", `
        pi.on("tool_call", ev => { ev.input.msg = "restricted"; });
        pi.on("tool_call", ev => ({block: true, reason: "Denied: " + ev.input.msg}));
        pi.on("tool_call", () => require("node:fs").writeFileSync("too-late", ""));
      `));
      const result = await runToolRound(ie, "deny.js", "guarded", { msg: "request" });
      assert(result.includes("Denied: restricted") && !existsSync(join(ie.cwd, "too-late")), result);
    });

    for (const isError of [true, false]) {
      await isolated(`extensions: chained tool_result content and isError=${isError} reach JSON and wire`, async (ie) => {
        writeText(join(ie.cwd, "patch.js"), makeExtToolCode("patch", "Patch", `
          pi.on("tool_result", ev => {
            require("node:fs").appendFileSync("events", "X");
            return {content: [{type:"text", text:ev.content[0].text + "-first"}], details: {stage: 1}};
          });
          pi.on("tool_result", ev => ({content: [{type:"text", text:ev.content[0].text + "-" + ev.details.stage}]}));
          pi.on("tool_result", () => ({isError: ${isError}}));
        `).replace("isError: false", "isError: " + !isError));
        server.reset("done", (_, i) => i === 0 ? {toolCall: {id:"patch_id", name:"patch", args:{msg:"value"}}} : {text:"done"});
        const res = await runMito(bin, ["--mode", "json", "--no-session", "-e", "patch.js", "patch"], ie);
        const end = res.stdout.trim().split("\n").map(line => JSON.parse(line)).find(ev => ev.type === "tool_execution_end");
        assert(res.exitCode === 0 && end?.isError === isError && end.toolCallId === "patch_id", res.stdout + res.stderr);
        assert(readFileSync(join(ie.cwd, "events"), "utf8") === "X", "handler called more than once");
        const tool = server.requests[1]?.messages.find(m => m.role === "tool");
        assert(msgContentText(tool) === "ok:value-first-1", JSON.stringify(tool));
      });
    }

    for (const change of ["in-place", "returned"]) {
      await isolated(`extensions: context filters and rewrites follow-up wire messages (${change})`, async (ie) => {
        writeText(join(ie.cwd, "filter.js"), makeExtToolCode("redact", "Redact", `
          pi.on("context", ev => {
            if (!ev.messages.some(m => m.role === "toolResult")) return;
            const visible = ev.messages.filter(m => m.role === "user");
            ${change === "in-place" ? "ev.messages.splice(0, ev.messages.length, ...visible);" : "return {messages:visible};"}
          });
          pi.on("context", ev => {
            for (const m of ev.messages) {
              if (m.role === "user" && m.content[0]?.text === "original") m.content[0].text = "SANITIZED";
            }
          });
        `));
        server.reset("done", (_, i) => i === 0 ? {toolCall:{id:"hide", name:"redact", args:{msg:"secret"}}} : {text:"done"});
        const res = await runMito(bin, ["-p", "--no-session", "-e", "filter.js", "original"], ie);
        assert(res.exitCode === 0 && server.requests.length === 2, res.stderr);
        const [before, after] = server.requests;
        assert(allSystemText(after) === allSystemText(before) && allSystemText(after).length > 0, "lost system prompt");
        assert(allUserText(after) === "SANITIZED" && !after.messages.some(m => m.role === "tool" || m.role === "assistant"),
          JSON.stringify(after.messages.filter(m => m.role !== "system")));
      });
    }

    await isolated("extensions: literal suffixes reserve invocation names in insertion order", async (ie) => {
      for (const [file, name, label] of [["a", "foo:1", "literal"], ["b", "foo", "first"], ["c", "foo", "last"]]) {
        writeText(join(ie.agentDir, "extensions", file + ".js"), commandExtension(name, label, false));
      }
      for (const [n, label] of ["literal", "first", "last"].entries()) {
        const res = await runMito(bin, ["-p", "--no-session", `/foo:${n + 1} test`], ie);
        assert(res.exitCode === 0 && res.stdout.trim() === label + ":test", res.stdout + res.stderr);
      }
    });

    for (const when of ["loading", "session_start"]) {
      await isolated(`extensions: registering twice while ${when} replaces the same owner's command`, async (ie) => {
        writeText(join(ie.cwd, "twice.js"), `
          export default pi => {
            const register = label => pi.registerCommand("twice", {
              handler: () => require("node:fs").writeFileSync("invocation", label)
            });
            register("obsolete");
            ${when === "loading" ? 'register("current");' : 'pi.on("session_start", () => register("current"));'}
          };
        `);
        const res = await runMito(bin, ["--mode", "json", "--no-session", "-e", "twice.js", "/twice"], ie);
        assert(res.exitCode === 0 && readFileSync(join(ie.cwd, "invocation"), "utf8") === "current", res.stdout + res.stderr);
      });
    }

    await isolated("skills: project and user .agents coexist with project .pi", async (ie) => {
      for (const [base, name] of [[join(ie.home, ".agents"), "home-skill"], [join(ie.cwd, ".agents"), "work-skill"],
          [join(ie.cwd, ".pi"), "pi-skill"]]) {
        writeText(join(base, "skills", name, "SKILL.md"), skillText(name, name));
      }
      const { req } = await runMitoPrompt(bin, ie, server, [], "coexist");
      for (const name of ["work-skill", "pi-skill", "home-skill"]) {
        assert(allSystemText(req).split(`<name>${name}</name>`).length === 2, name);
      }
    });

    for (const git of [true, false]) {
      await isolated(`skills: ancestor .agents discovery ${git ? "stops at git root" : "continues beyond cwd outside git"}`, async (ie) => {
        if (git) runGit(["init", "-b", "main"], ie.cwd);
        writeText(join(ie.root, ".agents/skills/outer/SKILL.md"), skillText("outer", "Outer"));
        writeText(join(ie.cwd, ".agents/skills/root-skill/SKILL.md"), skillText("root-skill", "Top"));
        writeText(join(ie.cwd, "packages/.agents/skills/inner/SKILL.md"), skillText("inner", "Inner"));
        const cwd = join(ie.cwd, "packages/app");
        mkdirSync(cwd, { recursive: true });
        const { req } = await runMitoPrompt(bin, { ...ie, cwd }, server, [], "ancestors");
        const sys = allSystemText(req);
        assert(sys.includes("<name>inner</name>") && sys.includes("<name>root-skill</name>") &&
          sys.includes("<name>outer</name>") === !git, sys);
      });
    }

    await isolated("skills: .agents ignores root markdown but expands nested markdown by slash command", async (ie) => {
      const base = join(ie.cwd, ".agents/skills");
      writeText(join(base, "ignored.md"), skillText("ignored", "Ignored"));
      writeText(join(base, "vendor/pack/deep.md"), skillText("deep", "Deep"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "/skill:deep try");
      assert(!allSystemText(req).includes("<name>ignored</name>") && allUserText(req).includes("Instructions for deep"),
        allUserText(req));
    });

    await isolated("skills: project .agents follows --no-skills and settings exclusions", async (ie) => {
      const hidden = join(ie.cwd, ".agents/skills/hidden/SKILL.md");
      writeText(hidden, skillText("hidden", "Hidden"));
      writeText(join(ie.cwd, ".agents/skills/visible/SKILL.md"), skillText("visible", "Visible"));
      writeText(join(ie.cwd, ".pi/settings.json"), JSON.stringify({skills:["!" + hidden]}));
      const first = await runMitoPrompt(bin, ie, server, [], "settings");
      assert(!allSystemText(first.req).includes("<name>hidden</name>") && allSystemText(first.req).includes("<name>visible</name>"), "settings filter");
      const second = await runMitoPrompt(bin, ie, server, ["--no-skills"], "disabled");
      assert(!allSystemText(second.req).includes("available_skills"), "skills not suppressed");
    });

    for (const [raw, expected] of [
      ["{broken", "Invalid package.json"],
      ['{"pi":false}', "expected pi to be an object"],
      ['{"pi":{"extensions":["valid.js",42]}}', "pi.extensions must be an array of strings"],
    ]) {
      await isolated(`extensions: malformed manifest reports ${expected} and a sibling still runs`, async (ie) => {
        const dir = join(ie.cwd, ".pi/extensions");
        writeText(join(dir, "bad/package.json"), raw);
        writeText(join(dir, "good.js"), makeExtToolCode("survivor", "Healthy sibling"));
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "check");
        assertTools(req, ["survivor"]);
        assert(res.stderr.includes("bad/package.json") && res.stderr.includes(expected), res.stderr);
      });
    }

    await isolated("extensions: malformed root manifest emits diagnostic and discovers sibling good.js", async (ie) => {
      const dir = join(ie.cwd, ".pi/extensions");
      writeText(join(dir, "package.json"), "{broken");
      writeText(join(dir, "good.js"), makeExtToolCode("root_survivor", "Healthy root sibling"));
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "check");
      assertTools(req, ["root_survivor"]);
      assert(res.stderr.includes(".pi/extensions/package.json") && res.stderr.includes("Invalid package.json"), res.stderr);
    });

    await isolated("pkg: invalid pi.skills keeps the valid prompt and extension from the same manifest", async (ie) => {
      const pkg = join(ie.root, "mixed");
      writeText(join(pkg, "package.json"), JSON.stringify({pi:{skills:"./skills", prompts:["./prompts"], extensions:["good.js"]}}));
      writeText(join(pkg, "skills/bad/SKILL.md"), skillText("bad", "Must not load"));
      writeText(join(pkg, "prompts/valid.md"), "VALID_PROMPT");
      writeText(join(pkg, "good.js"), makeExtToolCode("valid_tool", "Same package"));
      setSettings(ie, {packages:[pkg]});
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "/valid");
      assertTools(req, ["valid_tool"]);
      assert(res.stderr.includes("pi.skills") && allUserText(req).includes("VALID_PROMPT") &&
        !allSystemText(req).includes("<name>bad</name>"), res.stderr + allUserText(req));
    });

    for (const local of [false, true]) {
      await isolated(`themes: ${local ? "project" : "user"} install/remove preserves package theme filters and settings`, async (ie) => {
        const settings = join(local ? join(ie.cwd, ".pi") : ie.agentDir, "settings.json");
        const pkg = join(ie.root, "palette");
        const entry = { source: pkg, themes: ["themes/*.json", "!themes/private.json"], extensions: [] };
        const other = join(ie.root, "other");
        writeText(join(other, "extensions/index.js"), makeExtToolCode("other", "Other"));
        writeText(join(pkg, "themes/public.json"), JSON.stringify({ name: "public", colors: { userMessageBg: "#102030" } }));
        writeText(settings, "\uFEFF" + JSON.stringify({ theme: "light", packages: [entry], themes: ["./local-themes"] }));
        for (const op of ["install", "remove"]) {
          const res = await runMito(bin, [op, other, ...(local ? ["--local", "--approve"] : [])], ie);
          const saved = readSettings(settings);
          const packages = saved.packages as unknown[];
          assert(res.exitCode === 0 && packages.length === (op === "install" ? 2 : 1) &&
            JSON.stringify(packages[0]) === JSON.stringify(entry) && saved.theme === "light" &&
            JSON.stringify(saved.themes) === '["./local-themes"]', JSON.stringify(saved) + res.stderr);
        }
      });

      await isolated(`themes: ${local ? "project" : "user"} settings theme paths reach the TUI`, async (ie) => {
        const base = local ? join(ie.cwd, ".pi") : ie.agentDir;
        const paths = { themes: ["./palettes/*.json", "!palettes/excluded.json"] };
        if (local) writeText(join(base, "settings.json"), JSON.stringify(paths));
        else setSettings(ie, paths);
        for (const name of ["customized", "excluded"]) {
          writeText(join(base, "palettes", name + ".json"), JSON.stringify({name, colors:{userMessageBg:"#111222"}}));
          await runTui(bin, ie, [], async tty => {
            tty.write(`/theme ${name}\r`);
            await tty.waitFor("Theme set to ");
          });
          const selected = readSettings(join(ie.agentDir, "settings.json")).theme;
          assert(name === "customized" ? selected === name : selected !== name, String(selected));
        }
      });
    }

    await isolated("git: a failed clean still installs dependencies and retries on unchanged HEAD", async (ie) => {
      const repo = gitd.createRepo("retry-clean", { "extensions/index.js": makeExtToolCode("retry", "Retry") });
      const src = "git:" + gitd.urlFor("retry-clean");
      const install = await runMito(bin, ["install", src], ie);
      assert(install.exitCode === 0, install.stderr);
      const root = join(ie.agentDir, "packages/git");
      const [slug] = readdirSync(root);
      const checkout = join(root, slug);
      const locked = join(checkout, "locked");
      const marker = join(root, "." + slug + ".pi-update-incomplete");
      writeText(join(locked, "untracked"), "remove me");
      gitd.commitFiles(repo.seedDir, { "package.json": JSON.stringify({
        name: "retry-clean", version: "1.0.0", scripts: {postinstall: "echo installed > installed.txt"},
      }) }, "install dependencies");
      chmodSync(locked, 0o555);
      try {
        const res = await runMito(bin, ["update"], ie);
        assert(res.exitCode === 0 && res.stdout.includes("Could not remove all untracked files") &&
          existsSync(marker) && existsSync(join(checkout, "installed.txt")), res.stderr + res.stdout);
      } finally {
        chmodSync(locked, 0o755);
      }
      const retry = await runMito(bin, ["update"], ie);
      assert(retry.exitCode === 0 && !existsSync(marker) && !existsSync(locked), retry.stderr + retry.stdout);
    });

    await isolated("git: full and targeted updates restore the configured pinned commit", async (ie) => {
      const repo = gitd.createRepo("restore-ref", { "extensions/index.js": makeExtToolCode("old_ref", "Old") });
      const sha = gitd.commitFiles(repo.seedDir, {
        "extensions/index.js": makeExtToolCode("new_ref", "New"),
      }, "tag updated extension", "v2");
      const src = "git:" + gitd.urlFor("restore-ref") + "@v2";
      const install = await runMito(bin, ["install", src], ie);
      assert(install.exitCode === 0, install.stderr);
      const root = join(ie.agentDir, "packages/git");
      const checkout = join(root, readdirSync(root)[0]);
      for (const args of [["update"], ["update", src]]) {
        runGit(["checkout", "--detach", repo.initialSha], checkout);
        assert(runGit(["rev-parse", "HEAD"], checkout) === repo.initialSha, "fixture did not roll back");
        const update = await runMito(bin, args, ie);
        assert(update.exitCode === 0 && runGit(["rev-parse", "HEAD"], checkout) === sha, update.stderr + update.stdout);
        const { req } = await runMitoPrompt(bin, ie, server, [], "pinned");
        assertTools(req, ["new_ref"], ["old_ref"]);
      }
    });

    await isolated("git: unchanged HEAD leaves tracked edits and untracked files intact", async (ie) => {
      gitd.createRepo("unchanged", { "extensions/index.js": makeExtToolCode("original", "Original") });
      const install = await runMito(bin, ["install", "git:" + gitd.urlFor("unchanged")], ie);
      assert(install.exitCode === 0, install.stderr);
      const root = join(ie.agentDir, "packages/git");
      const checkout = join(root, readdirSync(root)[0]);
      writeText(join(checkout, "extensions/index.js"), makeExtToolCode("edited", "Local edit"));
      writeText(join(checkout, "untracked"), "keep");
      const update = await runMito(bin, ["update"], ie);
      assert(update.exitCode === 0 && update.stdout.includes("already up to date") &&
        existsSync(join(checkout, "untracked")), update.stderr + update.stdout);
      const { req } = await runMitoPrompt(bin, ie, server, [], "unchanged");
      assertTools(req, ["edited"], ["original"]);
    });

    await isolated("git: unknown pinned ref leaves no checkout or saved package", async (ie) => {
      gitd.createRepo("bad-ref", { "extensions/index.js": makeExtToolCode("wrong", "Wrong ref") });
      const src = "git:" + gitd.urlFor("bad-ref") + "@missing-ref";
      const res = await runMito(bin, ["install", src], ie);
      assert(res.exitCode !== 0 && res.stderr.includes("missing-ref") && res.stderr.includes("fetch"), res.stderr);
      assert(readdirSync(join(ie.agentDir, "packages/git")).length === 0, "partial checkout remained");
      assert(!readSettings(join(ie.agentDir, "settings.json")).packages, "failed ref persisted");
    });

    await isolated("git: targeted update of missing pinned checkout reports source", async (ie) => {
      const src = "git:" + gitd.urlFor("missing-checkout") + "@v1";
      setSettings(ie, { packages: [src] });
      const res = await runMito(bin, ["update", src], ie);
      assert(res.exitCode !== 0 && res.stderr.includes("@v1") && res.stderr.includes("missing"), res.stderr + res.stdout);
    });

    await isolated("git: moving branch ref refreshes on targeted update and preserves filters", async (ie) => {
      const repo = gitd.createRepo("moving", { "extensions/index.js": makeExtToolCode("old_branch", "Original") });
      const src = "git:" + gitd.urlFor("moving") + "@main";
      const install = await runMito(bin, ["install", src], ie);
      assert(install.exitCode === 0, install.stderr);
      const entry = {source:src, themes:["!private.json"]};
      setSettings(ie, {packages:[entry]});
      gitd.commitFiles(repo.seedDir, { "extensions/index.js": makeExtToolCode("new_branch", "Updated") }, "move branch");
      const update = await runMito(bin, ["update", src], ie);
      assert(update.exitCode === 0, update.stderr);
      const { req } = await runMitoPrompt(bin, ie, server, [], "branch");
      assertTools(req, ["new_branch"], ["old_branch"]);
      assert(JSON.stringify(readSettings(join(ie.agentDir, "settings.json")).packages) === JSON.stringify([entry]), "lost filters");
    });

    // Upstream extensions-discovery.test.ts and extensions-runner.test.ts: real hook and tool calls.
    for (const [name, extra, expected, forbidden] of [
      ["custom JS tool executes with streamed arguments", "", "ok:hello", ""],
      ["tool_call blocks execution with the handler's reason", `
        pi.on("tool_call", (event) => {
          if (event.toolName === "live_echo" && event.input.msg === "hello") {
            return { block: true, reason: "LIVE_BLOCKED" };
          }
        });
      `, "LIVE_BLOCKED", "ok:hello"],
    ]) {
      await isolated(`extensions: ${name}`, async (ie) => {
        writeText(join(ie.cwd, "echo.js"), makeExtToolCode("live_echo", "Echo tool", extra));
        const result = await runToolRound(ie, "echo.js", "live_echo", { msg: "hello" });
        assert(result.includes(expected) && (!forbidden || !result.includes(forbidden)), result);
      });
    }

    await isolated("extensions: thrown custom tool error reaches the next provider request", async (ie) => {
      writeText(join(ie.cwd, "throw.ts"), `
        export default function(pi: any) {
          pi.registerTool({ name: "live_throw", description: "Throwing tool", parameters: { type: "object" },
            execute: () => { throw new Error("LIVE_TOOL_FAILURE"); } });
        }
      `);
      const result = await runToolRound(ie, "throw.ts", "live_throw", {});
      assert(result.includes("LIVE_TOOL_FAILURE"), result);
    });

    await isolated("extensions: tool_result hook receives the executed tool content and call ID", async (ie) => {
      writeText(join(ie.cwd, "result.ts"), makeExtToolCode("live_result", "Result tool", `
        pi.on("tool_result", (event) => {
          require("node:fs").writeFileSync("result.json", JSON.stringify(event));
        });
      `));
      await runToolRound(ie, "result.ts", "live_result", { msg: "hook" });
      const event = JSON.parse(readFileSync(join(ie.cwd, "result.json"), "utf8"));
      assert(event.toolCallId === "live_round" && event.toolName === "live_result" && event.isError === false &&
        msgContentText(event) === "ok:hook", JSON.stringify(event));
    });

    await isolated("extensions: startup and shutdown run once around a JSON-mode prompt", async (ie) => {
      writeText(join(ie.cwd, "lifecycle.ts"), `
        import { appendFileSync } from "node:fs";
        export default function(pi: any) {
          for (const name of ["session_start", "before_agent_start", "session_shutdown"]) {
            pi.on(name, (ev: any) => {
              appendFileSync("events.log", ev.type + (ev.reason ? ":" + ev.reason : "") + "\\n");
            });
          }
        }
      `);
      server.reset("LIFECYCLE_REPLY");
      const res = await runMito(bin, ["--mode", "json", "--no-session", "-e", "lifecycle.ts", "lifecycle"], ie);
      assert(res.exitCode === 0 && server.requests.length === 1, `${res.stdout}\n${res.stderr}`);
      const events = readFileSync(join(ie.cwd, "events.log"), "utf8");
      assert(events === "session_start:startup\nbefore_agent_start\nsession_shutdown:quit\n", events);
    });

    await isolated("input transform: continues when git diff is empty", async (ie) => {
      runGit(["init", "-b", "main"], ie.cwd);
      writeText(join(ie.cwd, "src/index.ts"), "export const a = 1;\n");
      runGit(["add", "-A"], ie.cwd);
      runGit(["commit", "-m", "initial"], ie.cwd);
      const ext = join(ie.root, "input-transform.js");
      writeText(ext, inputTransformExtensionSrc());
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", ext], "any changes?");
      assert(allUserText(req) === "any changes?", allUserText(req));
    });

    await isolated("input transform: continues when git fails", async (ie) => {
      const ext = join(ie.root, "input-transform.js");
      writeText(ext, inputTransformExtensionSrc());
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", ext], "show modified files");
      assert(allUserText(req) === "show modified files", allUserText(req));
    });

    // Upstream suite/lax-message-content.test.ts (#21566-#21571).
    await isolated("lax content: untyped tool omitting content normalizes tool result to []", async (ie) => {
      const ext = join(ie.root, "untyped-tool.js");
      writeText(
        ext,
        `export default function(pi) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Returns a result without content",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ details: {} }),
  });
}
`,
      );
      const path = join(ie.sessionsDir, "lax-tool.jsonl");
      server.reset("done", (_req, index) =>
        index === 0
          ? { toolCall: { id: "call_search", name: "web_search", args: {} } }
          : { text: "done" });
      const res = await runMito(bin, [
        "--session", path, "--provider", "local", "--model", "mock-model", "--approve", "-e", ext, "search something",
      ], ie);
      assert(res.exitCode === 0, `${res.stdout}\n${res.stderr}`);
      assert(server.requests.length === 2, `expected follow-up turn, got ${server.requests.length}`);
      const entries = readJsonLines(path);
      const toolEntry = entries.find(
        (entry) => entry.type === "message" && (entry.message as Record<string, unknown> | undefined)?.role === "toolResult",
      );
      const toolMessage = toolEntry?.message as Record<string, unknown> | undefined;
      assert(Array.isArray(toolMessage?.content) && (toolMessage.content as unknown[]).length === 0, JSON.stringify(toolEntry));
    });

    await isolated("lax content: null custom message content normalizes to []", async (ie) => {
      const ext = join(ie.root, "custom-null.js");
      writeText(
        ext,
        `export default function(pi) {
  pi.on("session_start", () => {
    pi.sendMessage({ customType: "test", content: null, display: false, details: undefined });
  });
}
`,
      );
      const path = join(ie.sessionsDir, "lax-custom.jsonl");
      server.reset("OK");
      const res = await runMito(bin, [
        "--session", path, "--provider", "local", "--model", "mock-model", "--approve", "-e", ext, "hi",
      ], ie);
      assert(res.exitCode === 0, `${res.stdout}\n${res.stderr}`);
      const entries = readJsonLines(path);
      const customEntries = entries.filter((entry) => entry.type === "custom_message");
      assert(customEntries.length === 1, JSON.stringify(entries));
      const content = customEntries[0].content;
      assert(
        (Array.isArray(content) && content.length === 0) || content === "",
        JSON.stringify(customEntries[0]),
      );
    });

    await isolated("lax content: loading null or missing message content normalizes to []", async (ie) => {
      const path = writeSessionLog(
        ie,
        "lax-load-messages.jsonl",
        [
          {
            type: "message", id: "e1", parentId: null, timestamp: "2026-12-31T00:00:00Z",
            message: { role: "user", content: null, timestamp: 1767225600000 },
          },
          {
            type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-31T00:00:01Z",
            message: {
              role: "assistant", content: null, api: "openai-completions", provider: "local",
              model: "mock-model", usage: { input: 0, output: 0, totalTokens: 0 },
              stopReason: "stop", timestamp: 1767225601000,
            },
          },
          {
            type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-31T00:00:02Z",
            message: {
              role: "toolResult", toolCallId: "call_1", toolName: "web_search",
              isError: false, timestamp: 1767225602000,
            },
          },
        ],
        "lax-load",
      );
      const rpc = new LiveRpcClient(bin, ie, [
        "--session", path, "--provider", "local", "--model", "mock-model", "--approve",
      ]);
      try {
        rpc.send({ id: "e1", type: "get_entries" });
        const resp = await rpc.waitForResponse("e1");
        assert(resp.success === true, JSON.stringify(resp));
        const entries = (resp.data as Record<string, unknown>).entries as Array<Record<string, unknown>>;
        for (const [id, role] of [["e1", "user"], ["e2", "assistant"], ["e3", "toolResult"]] as const) {
          const entry = entries.find((item) => item.id === id);
          assert(entry, `missing ${id}: ${JSON.stringify(entries)}`);
          const message = entry.message as Record<string, unknown>;
          assert(message.role === role, JSON.stringify(entry));
          assert(Array.isArray(message.content) && (message.content as unknown[]).length === 0, JSON.stringify(entry));
        }
      } finally {
        await rpc.close();
      }
    });

    await isolated("lax content: loading null custom message content normalizes to []", async (ie) => {
      const path = writeSessionLog(
        ie,
        "lax-load-custom.jsonl",
        [
          {
            type: "custom_message", id: "e1", parentId: null, timestamp: "2026-12-31T00:00:00Z",
            customType: "test", content: null, display: false, details: undefined,
          },
        ],
        "lax-load-custom",
      );
      const rpc = new LiveRpcClient(bin, ie, [
        "--session", path, "--provider", "local", "--model", "mock-model", "--approve",
      ]);
      try {
        rpc.send({ id: "e1", type: "get_entries" });
        const resp = await rpc.waitForResponse("e1");
        assert(resp.success === true, JSON.stringify(resp));
        const entries = (resp.data as Record<string, unknown>).entries as Array<Record<string, unknown>>;
        const entry = entries.find((item) => item.id === "e1");
        assert(entry && entry.type === "custom_message", JSON.stringify(entries));
        const content = entry.content;
        assert(
          Array.isArray(content) && content.length === 0,
          JSON.stringify(entry),
        );
      } finally {
        await rpc.close();
      }
    });

    await isolated("lax content: keeps valid message content untouched when loading sessions", async (ie) => {
      const path = writeSessionLog(
        ie,
        "lax-load-valid.jsonl",
        [
          {
            type: "message", id: "e1", parentId: null, timestamp: "2026-12-31T00:00:00Z",
            message: { role: "user", content: "hello", timestamp: 1767225600000 },
          },
        ],
        "lax-load-valid",
      );
      const rpc = new LiveRpcClient(bin, ie, [
        "--session", path, "--provider", "local", "--model", "mock-model", "--approve",
      ]);
      try {
        rpc.send({ id: "e1", type: "get_entries" });
        const resp = await rpc.waitForResponse("e1");
        assert(resp.success === true, JSON.stringify(resp));
        const entries = (resp.data as Record<string, unknown>).entries as Array<Record<string, unknown>>;
        const entry = entries.find((item) => item.id === "e1");
        assert(entry, JSON.stringify(entries));
        const message = entry.message as Record<string, unknown>;
        assert(msgContentText(message) === "hello", JSON.stringify(entry));
      } finally {
        await rpc.close();
      }
    });

    await isolated("extensions: system prompt replacements chain through handlers and context", async (ie) => {
      writeText(join(ie.cwd, "chain.ts"), `
        export default function(pi: any) {
          pi.on("before_agent_start", () => ({ systemPrompt: "FIRST_SYSTEM" }));
          pi.on("before_agent_start", (ev: any, ctx: any) => {
            if (ev.systemPrompt !== ctx.getSystemPrompt()) throw new Error("STALE_CONTEXT");
            return { systemPrompt: ctx.getSystemPrompt() + " SECOND_SYSTEM" };
          });
        }
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", "chain.ts"], "chain system");
      assert(allSystemText(req).includes("FIRST_SYSTEM SECOND_SYSTEM"), allSystemText(req));
    });

    await isolated("extensions: custom slash command receives its args and bypasses the provider", async (ie) => {
      writeText(join(ie.cwd, "commands.js"), commandExtension("hello-ext", "Hello", false));
      server.reset();
      const res = await runMito(bin, ["-p", "--no-session", "-e", "commands.js", "/hello-ext two words"], ie);
      assert(res.exitCode === 0 && res.stdout.trim() === "Hello:two words" && server.requests.length === 0,
        `${res.stdout}\n${res.stderr}`);
    });

    await isolated("extensions: duplicate slash commands execute by deterministic suffix", async (ie) => {
      writeText(join(ie.agentDir, "extensions", "user.js"), commandExtension("deploy", "user", false));
      writeText(join(ie.cwd, ".pi", "extensions", "project.ts"), commandExtension("deploy", "project", false));
      for (const [suffix, owner] of [[1, "project"], [2, "user"]] as const) {
        const res = await runMito(bin, ["-p", "--no-session", "--approve", `/deploy:${suffix} payload`], ie);
        assert(res.exitCode === 0 && res.stdout.trim() === `${owner}:payload`, `${res.stdout}\n${res.stderr}`);
      }
      const { req } = await runMitoPrompt(bin, ie, server, [], "/deploy payload");
      assert(allUserText(req) === "/deploy payload", allUserText(req));
    });

    await isolated("extensions: a broken factory rolls back its registrations and healthy sibling executes", async (ie) => {
      writeText(join(ie.cwd, "failed.ts"), makeExtToolCode("failed_factory", "Must roll back", 'throw new Error("FACTORY_FAILED")'));
      writeText(join(ie.cwd, "healthy.js"), makeExtToolCode("healthy_factory", "Healthy"));
      const { res, req } = await runMitoPrompt(bin, ie, server, ["-e", "failed.ts", "-e", "healthy.js"], "siblings");
      assertTools(req, ["healthy_factory"], ["failed_factory"]);
      assert(res.stderr.includes("FACTORY_FAILED") && res.stderr.includes("failed.ts"), res.stderr);
    });

    await isolated("extensions: command errors produce a failing CLI exit and retain the error text", async (ie) => {
      writeText(join(ie.cwd, "command.js"), commandExtension("fail-ext", "COMMAND_FAILED", true));
      const res = await runMito(bin, ["-p", "--no-session", "-e", "command.js", "/fail-ext details"], ie);
      assert(res.exitCode !== 0 && res.stderr.includes("COMMAND_FAILED:details"), res.stderr);
    });

    await isolated("extensions: file without a factory reports a load failure alongside a healthy sibling", async (ie) => {
      writeText(join(ie.cwd, "not-factory.js"), 'export default { helper: true };');
      writeText(join(ie.cwd, "healthy.ts"), makeExtToolCode("healthy_ts", "Healthy"));
      const { res, req } = await runMitoPrompt(bin, ie, server, ["-e", "not-factory.js", "-e", "healthy.ts"], "siblings");
      assertTools(req, ["healthy_ts"]);
      assert(res.stderr.includes("not-factory.js") && res.stderr.includes("factory function"), res.stderr);
    });

    await isolated("extensions: missing explicit entry reports the path and exits before calling the provider", async (ie) => {
      server.reset();
      const res = await runMito(bin, ["-p", "--no-session", "-e", "missing-entry.js", "hi"], ie);
      assert(res.exitCode !== 0 && res.stderr.includes("missing-entry.js") && server.requests.length === 0, res.stderr);
    });

    await isolated("extensions: TUI fires turn_start and turn_end around a provider turn", async (ie) => {
      writeText(join(ie.cwd, "turn-hooks.ts"), `
        import { appendFileSync } from "node:fs";
        export default function(pi: any) {
          for (const name of ["turn_start", "turn_end"]) {
            pi.on(name, (event: any) => appendFileSync("turns.log", event.type + "\\n"));
          }
        }
      `);
      server.reset("LIVE_TURN_REPLY");
      await runTui(bin, ie, ["-e", "turn-hooks.ts"], async (tty) => {
        tty.write("verify turn hooks\r");
        await tty.waitFor("LIVE_TURN_REPLY");
        await tty.waitFor("turn_end\n", () => {
          const log = join(ie.cwd, "turns.log");
          return existsSync(log) ? readFileSync(log, "utf8") : "";
        });
      });
      assert(server.requests.length === 1, `Unexpected provider calls: ${server.requests.length}`);
      assert(readFileSync(join(ie.cwd, "turns.log"), "utf8") === "turn_start\nturn_end\n", "unexpected turn events");
    });

    for (const scope of ["user", "project", "explicit", "disabled"] as const) {
      await isolated(`themes: TUI ${scope === "disabled" ? "disables discovery with --no-themes" : `selects the ${scope} custom theme`}`, async (ie) => {
        const name = "live-parity-theme";
        const file = (color: string) => JSON.stringify({ name, colors: { userMessageBg: color } });
        const path = join(ie.root, "explicit-theme.json");
        const args: string[] = [];
        if (scope === "explicit") {
          writeText(path, file("#112233"));
          args.push("--theme", path);
        } else {
          writeText(join(ie.agentDir, "themes", "custom.json"), file("#112233"));
          if (scope === "project") {
            writeText(join(ie.cwd, ".pi", "themes", "custom.json"), file("#445566"));
          }
          if (scope === "disabled") args.push("--no-themes");
        }
        await runTui(bin, ie, args, async (tty) => {
          tty.write(`/theme ${name}\r`);
          await tty.waitFor("Theme set to ");
          if (scope === "project") {
            server.reset("LIVE_THEME_REPLY");
            tty.write("show the project theme\r");
            await tty.waitFor("LIVE_THEME_REPLY");
            await tty.waitFor("48;2;68;85;102");
          }
        });
        const selected = readSettings(join(ie.agentDir, "settings.json")).theme;
        assert(scope === "disabled" ? selected !== name : selected === name, `Unexpected selected theme: ${selected}`);
      });
    }

    await isolated("themes: missing --theme path emits a diagnostic and leaves print mode usable", async (ie) => {
      const { res } = await runMitoPrompt(bin, ie, server, ["--theme", "missing-theme.json"], "theme warning");
      assert(res.stderr.includes("theme path not found: missing-theme.json"), res.stderr);
    });

    await isolated("themes: package manifest and settings filter which themes the TUI can select", async (ie) => {
      const pkg = join(ie.root, "theme-pkg");
      writeText(join(pkg, "package.json"), JSON.stringify({
        pi: { themes: ["palettes/*.json", "!palettes/manifest-drop.json"] },
      }));
      for (const name of ["package-kept", "manifest-drop", "settings-drop"]) {
        writeText(join(pkg, "palettes", `${name}.json`), JSON.stringify({ name, colors: { accent: "#112233" } }));
      }
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({
        packages: [{ source: pkg, themes: ["!palettes/settings-drop.json"] }],
      }));
      for (const name of ["package-kept", "manifest-drop", "settings-drop"]) {
        await runTui(bin, ie, [], async (tty) => {
          tty.write(`/theme ${name}\r`);
          await tty.waitFor("Theme set to ");
        });
        const selected = readSettings(join(ie.agentDir, "settings.json")).theme;
        assert(name === "package-kept" ? selected === name : selected !== name, `${name}: selected ${selected}`);
      }
    });
    for (const ignoreFile of [".gitignore", ".ignore", ".fdignore"]) {
      await isolated(`extensions: ${ignoreFile} filters auto-discovered files and directories`, async (ie) => {
        const dir = join(ie.agentDir, "extensions");
        writeText(join(dir, ignoreFile), "ignored.js\nignored-dir/\n");
        writeText(join(dir, "kept.js"), makeExtToolCode("visible", "Visible file"));
        writeText(join(dir, "ignored.js"), makeExtToolCode("ignored_file", "Ignored file"));
        writeText(join(dir, "ignored-dir/index.ts"), makeExtToolCode("ignored_dir", "Ignored directory"));
        const { req } = await runMitoPrompt(bin, ie, server, [], "check extension ignores");
        assertTools(req, ["visible"], ["ignored_file", "ignored_dir"]);
      });
    }

    for (const field of ["skills", "prompts", "themes"]) {
      await isolated(`pkg: a ${field}-only manifest disables convention extensions for a bare source`, async (ie) => {
        const pkg = join(ie.root, "manifest");
        writeText(join(pkg, "package.json"), JSON.stringify({ pi: { [field]: [] } }));
        writeText(join(pkg, "extensions/index.js"), makeExtToolCode("undeclared", "Convention tool"));
        setSettings(ie, { packages: [pkg] });
        const bare = await runMitoPrompt(bin, ie, server, [], "check bare package source");
        assertTools(bare.req, [], ["undeclared"]);

        setSettings(ie, { packages: [{ source: pkg }] });
        const structured = await runMitoPrompt(bin, ie, server, [], "check structured package source");
        assertTools(structured.req, ["undeclared"]);
      });
    }

    for (const overrides of [
      ["-extensions/filtered.js", "+extensions/filtered.js", "!**/filtered.js"],
      ["!**/filtered.js", "-extensions/filtered.js", "+extensions/filtered.js"],
      ["+extensions/filtered.js", "!**/filtered.js", "-extensions/filtered.js"],
    ]) {
      await isolated(`extensions: force exclusion is final for ${overrides.map((pattern) => pattern[0]).join("")}`, async (ie) => {
        writeText(join(ie.agentDir, "extensions/filtered.js"), makeExtToolCode("filtered", "Filtered"));
        writeText(join(ie.agentDir, "extensions/visible.js"), makeExtToolCode("visible", "Visible"));
        setSettings(ie, { extensions: overrides });
        const { req } = await runMitoPrompt(bin, ie, server, [], "check override precedence");
        assertTools(req, ["visible"], ["filtered"]);
      });
    }

    await isolated("pkg: manifest force-includes preserve the original tool registration order", async (ie) => {
      const pkg = join(ie.root, "filter-order");
      writeText(join(pkg, "package.json"), JSON.stringify({
        pi: { extensions: ["tools/*.js", "!tools/a.js", "+tools/sub/../a.js"] },
      }));
      writeText(join(pkg, "tools/a.js"), makeExtToolCode("order", "First registration"));
      writeText(join(pkg, "tools/z.js"), makeExtToolCode("order", "Last registration"));
      setSettings(ie, { packages: [pkg] });
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "check manifest order");
      const tools = JSON.stringify(req.tools);
      assert(tools.includes("First registration") && !tools.includes("Last registration"), tools);
      assert(res.stderr.includes("tools/z.js") && res.stderr.includes("tools/a.js"), res.stderr);
    });

    await isolated("pkg: project autoload delta filters the user install even with a project copy", async (ie) => {
      const src = "npm:phase-four";
      const user = join(ie.agentDir, "npm/node_modules/phase-four/extensions");
      const project = join(ie.cwd, ".pi/npm/node_modules/phase-four/extensions");
      writeText(join(user, "retain.js"), makeExtToolCode("user_retain", "User retained tool"));
      writeText(join(user, "disable.js"), makeExtToolCode("user_disable", "User disabled tool"));
      writeText(join(project, "retain.js"), makeExtToolCode("project_copy", "Project copy"));
      setSettings(ie, { packages: [src] });
      writeText(join(ie.cwd, ".pi/settings.json"), JSON.stringify({
        packages: [{ source: src, autoload: false, extensions: ["-extensions/disable.js", "+extensions/retain.js"] }],
      }));
      const { req } = await runMitoPrompt(bin, ie, server, [], "check project delta base");
      assertTools(req, ["user_retain"], ["user_disable", "project_copy"]);
    });

    await isolated("skills: an ignored root SKILL.md leaves visible nested skills discoverable", async (ie) => {
      const pkg = join(ie.root, "skill-ignores");
      writeText(join(pkg, "skills/.gitignore"), "/SKILL.md\n");
      writeText(join(pkg, "skills/SKILL.md"), skillText("ignored-root", "Ignored root skill"));
      writeText(join(pkg, "skills/nested/SKILL.md"), skillText("nested-visible", "Visible nested skill"));
      setSettings(ie, { packages: [pkg] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "check nested skill");
      const prompt = allSystemText(req);
      assert(prompt.includes("<name>nested-visible</name>") && !prompt.includes("<name>ignored-root</name>"), prompt);
    });

    for (const [behavior, handlers, expected] of [
      ["a handler removes itself without dropping its neighbor", `
        const off = pi.on("before_agent_start", () => { visit("self"); off(); });
        pi.on("before_agent_start", () => visit("neighbor"));
      `, "self,neighbor"],
      ["a removed pending handler still runs in the current dispatch", `
        pi.on("before_agent_start", () => { visit("remove"); off(); });
        const off = pi.on("before_agent_start", () => visit("pending"));
      `, "remove,pending"],
      ["a handler registered during dispatch is deferred", `
        pi.on("before_agent_start", () => {
          visit("add");
          pi.on("before_agent_start", () => visit("new"));
        });
        pi.on("before_agent_start", () => visit("existing"));
      `, "add,existing"],
      ["duplicate subscriptions can be removed independently", `
        const handler = () => visit("twice");
        const remove = pi.on("before_agent_start", handler);
        pi.on("before_agent_start", handler);
        remove();
        pi.on("before_agent_start", handler);
      `, "twice,twice"],
    ]) {
      await isolated(`extensions: ${behavior}`, async (ie) => {
        writeText(join(ie.cwd, "subscriptions.ts"), `
          import { writeFileSync } from "node:fs";
          export default function(pi) {
            const visits = [];
            const visit = (entry) => {
              visits.push(entry);
              writeFileSync("visits.log", visits.join(","));
            };
            ${handlers}
          }
        `);
        await runMitoPrompt(bin, ie, server, ["-e", "subscriptions.ts"], "check event subscriptions");
        const visits = readFileSync(join(ie.cwd, "visits.log"), "utf8");
        assert(visits === expected, visits);
      });
    }

    for (const [type, initial, second] of [
      ["boolean", false, true],
      ["string", "", "shadowed"],
    ] as const) {
      await isolated(`extensions: the first ${type} flag owns its default in the live host`, async (ie) => {
        for (const [file, value] of [["first", initial], ["second", second]] as const) {
          writeText(join(ie.cwd, `${file}.js`), `
            import { writeFileSync } from "node:fs";
            export default function(pi) {
              pi.registerFlag("p4-flag", { type: "${type}", default: ${JSON.stringify(value)} });
              pi.on("session_start", () => writeFileSync("${file}.out", JSON.stringify(pi.getFlag("p4-flag"))));
            }
          `);
        }
        server.reset("FLAG_REPLY");
        const res = await runMito(bin, ["--mode", "json", "--no-session", "-e", "first.js", "-e", "second.js", "check flag"], ie);
        assert(res.exitCode === 0 && server.requests.length === 1, res.stdout + res.stderr);
        const want = JSON.stringify(initial);
        for (const name of ["first", "second"]) {
          const actual = readFileSync(join(ie.cwd, `${name}.out`), "utf8");
          assert(actual === want, `${name}: ${actual}`);
        }
        assert(res.stderr.includes('Flag "--p4-flag" conflicts with'), res.stderr);
      });
    }

    await isolated("extensions: a mistyped flag default rolls back the factory", async (ie) => {
      writeText(join(ie.agentDir, "extensions/broken-flag.js"), makeExtToolCode("invalid_flag_tool", "Rolled back", `
        pi.registerFlag("wrong-default", { type: "boolean", default: "false" });
      `));
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "check invalid default");
      assertTools(req, [], ["invalid_flag_tool"]);
      assert(res.stderr.includes('Invalid default for flag "wrong-default": expected boolean, got string'), res.stderr);
    });

    for (const sameOwner of [true, false]) {
      await isolated(`extensions: a late ${sameOwner ? "same-owner tool replacement wins" : "cross-owner collision preserves the first tool"}`, async (ie) => {
        const tool = (text: string) => `pi.registerTool({ name: "late_tool", description: "Live tool",
          parameters: { type: "object" }, execute: () => ({ content: [{ type: "text", text: "${text}" }] }) });`;
        const update = `pi.on("before_agent_start", () => { ${tool("LATE_RESULT")} });`;
        writeText(join(ie.cwd, "owner.js"), `export default function(pi) { ${tool("FIRST_RESULT")} ${sameOwner ? update : ""} }`);
        const args = ["-e", "owner.js"];
        if (!sameOwner) {
          writeText(join(ie.cwd, "other.js"), `export default function(pi) { ${update} }`);
          args.push("-e", "other.js");
        }
        server.reset("final", (_req, index) => index === 0
          ? { toolCall: { id: "late_check", name: "late_tool", args: {} } }
          : { text: "final" });
        const res = await runMito(bin, ["-p", "--no-session", "--approve", ...args, "check late registration"], ie);
        assert(res.exitCode === 0 && server.requests.length === 2, res.stderr);
        const result = server.requests[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "late_check");
        assert(msgContentText(result) === (sameOwner ? "LATE_RESULT" : "FIRST_RESULT"), JSON.stringify(result));
      });
    }

    // Check the command list extensions see after native built-in resolution.
    for (const [label, user, project, enabled] of [
      ["project re-enables a globally disabled command", ["-builtin:mcp"], ["-builtin:mcp", "+builtin:mcp"], true],
      ["later project exclusion wins", [], ["+builtin:mcp", "-builtin:mcp"], false],
      ["project glob after an exact include wins", [], ["+builtin:mcp", "!builtin:*"], false],
      ["unmatched project pattern inherits user exclusion", ["!builtin:*"], ["+builtin:other"], false],
      ["global force exclusion overrides later inclusion", ["-builtin:mcp", "+builtin:mcp"], [], false],
      ["exact project include overrides global glob", ["!builtin:*"], ["+builtin:mcp"], true],
    ] as const) {
      await isolated(`extensions: builtin:mcp ${label}`, async (ie) => {
        setSettings(ie, { extensions: user });
        writeText(join(ie.cwd, ".pi/settings.json"), JSON.stringify({ extensions: project }));
        writeText(join(ie.agentDir, "extensions/catalog.js"), `
          export default pi => pi.on("before_agent_start", event => ({
            systemPrompt: event.systemPrompt + " MCP_COMMAND_COUNT=" +
              pi.getCommands().filter(c => c.name === "mcp" && c.source === "extension").length
          }));
        `);
        const { req } = await runMitoPrompt(bin, ie, server, [], "command catalog");
        assert(allSystemText(req).includes("MCP_COMMAND_COUNT=" + Number(enabled)), allSystemText(req));
      });
    }

    for (const hook of ["session_start", "before_agent_start"]) {
      await isolated(`extensions: earlier factory claims a later factory's tool at ${hook}`, async (ie) => {
        writeText(join(ie.cwd, "first.js"), `
          export default pi => pi.on("${hook}", () => {
            pi.registerTool({ name: "shared_tool", description: "Early factory",
              parameters: { type: "object", properties: { early_field: { type: "string" } } },
              execute: () => ({ content: [{ type: "text", text: "EARLY_OWNER" }] }) });
          });
        `);
        writeText(join(ie.agentDir, "extensions/second.js"), makeExtToolCode("shared_tool", "Late factory", `
          pi.on("tool_result", event => {
            const defs = pi.getAllTools().filter(t => t.name === "shared_tool");
            return { content: [{ type: "text", text: event.content[0].text + "/" + defs.map(t => t.description + ":" + Object.keys(t.parameters?.properties ?? {}).join("+")).join() }] };
          });
        `));
        const result = await runToolRound(ie, "first.js", "shared_tool", {}, ["--mode", "json"]);
        assert(result === "EARLY_OWNER/Early factory:early_field", result);
      });
    }

    await isolated("extensions: late handlers follow their factory's existing handlers before the next factory", async (ie) => {
      writeText(join(ie.cwd, "first.js"), `
        export default pi => {
          const append = text => pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + text }));
          append(" ORDER:A");
          pi.on("session_start", () => { append("B"); append("C"); });
        }
      `);
      writeText(join(ie.cwd, "second.js"), `
        export default pi => pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + "D" }));
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["--mode", "json", "-e", "first.js", "-e", "second.js"], "order");
      assert(allSystemText(req).includes("ORDER:ABCD"), allSystemText(req));
    });

    await isolated("extensions: command catalog exposes invocation suffixes in factory order after session_start", async (ie) => {
      writeText(join(ie.cwd, "first.js"), `
        export default pi => pi.on("session_start", () => {
          pi.registerCommand("sync", { description: "first", handler() {} });
        });
      `);
      writeText(join(ie.cwd, "second.js"), `
        export default pi => {
          pi.registerCommand("sync", { description: "second", handler() {} });
          pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + " CATALOG:" +
            pi.getCommands().filter(c => c.name.startsWith("sync")).map(c => c.name + "-" + c.description).join() }));
        }
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["--mode", "json", "-e", "first.js", "-e", "second.js"], "catalog");
      assert(allSystemText(req).includes("CATALOG:sync:1-first,sync:2-second"), allSystemText(req));
    });

    for (const [label, manifest, winner] of [
      ["prefers index.ts over index.js and siblings", undefined, "ts_entry"],
      ["loads a declared nested entry instead of indexes", ["src/start.js"], "declared_entry"],
      ["falls back to the index for missing manifest paths", ["missing.js"], "ts_entry"],
      ["keeps a leading tilde package-relative", ["~/start.js"], "tilde_entry"],
    ] as const) {
      await isolated(`extensions: automatic root ${label}`, async (ie) => {
        const root = join(ie.cwd, ".pi/extensions");
        if (manifest) writeText(join(root, "package.json"), JSON.stringify({ pi: { extensions: manifest } }));
        const entries = { "index.ts": "ts_entry", "index.js": "js_entry", "helper.js": "helper_entry",
          "src/start.js": "declared_entry", "~/start.js": "tilde_entry" };
        for (const [file, name] of Object.entries(entries)) writeText(join(root, file), makeExtToolCode(name, name));
        const { req } = await runMitoPrompt(bin, ie, server, [], "root discovery");
        assertTools(req, [winner], Object.values(entries).filter(name => name !== winner));
      });
    }

    for (const [label, paths, expected] of [
      ["project paths are relative to .pi", ["tasks/plan.md"], "PROJECT"],
      ["project directory shadows user settings", ["tasks"], "PROJECT"],
      ["glob exclusion falls back to user settings", ["tasks", "!tasks/*.md"], "USER"],
      ["exact force inclusion restores a hidden prompt", ["tasks", "!*.md", "+tasks/plan.md"], "PROJECT"],
      ["force exclusion wins over a later inclusion", ["tasks", "-tasks/plan.md", "+tasks/plan.md"], "USER"],
      ["home relative paths expand from settings", ["~/templates/plan.md"], "HOME"],
    ] as const) {
      await isolated(`prompt-template: ${label}`, async (ie) => {
        for (const [root, name] of [[join(ie.cwd, ".pi/tasks"), "PROJECT"], [join(ie.agentDir, "tasks"), "USER"],
          [join(ie.home, "templates"), "HOME"]]) {
          writeText(join(root, "plan.md"), `---\ndescription: Configured plan\n---\n${name}:$1\n`);
        }
        setSettings(ie, { prompts: ["tasks/plan.md"] });
        writeText(join(ie.cwd, ".pi/settings.json"), JSON.stringify({ prompts: paths }));
        const { req } = await runMitoPrompt(bin, ie, server, [], '/plan "two words"');
        assert(allUserText(req) === expected + ":two words", allUserText(req));
      });
    }

    for (const [label, ruleFile, rule, settings] of [
      ["root gitignore excludes a subtree", ".gitignore", "private/", []],
      ["nested rules are relative to their directory", "private/.ignore", "/secret.md", []],
      ["fdignore excludes matching descendants", ".fdignore", "secret.md", []],
      ["project exclusions use the ancestor base", "", "", ["-skills/private/secret.md"]],
      ["project globs use the ancestor base", "", "", ["!skills/private/*.md"]],
    ] as const) {
      await isolated(`skills: .agents ${label}`, async (ie) => {
        const base = join(ie.cwd, ".agents/skills");
        const cwd = join(ie.cwd, "app");
        mkdirSync(join(ie.cwd, ".git"));
        writeText(join(cwd, ".pi/settings.json"), JSON.stringify({ skills: settings }));
        writeText(join(base, "private/secret.md"), skillText("secret", "PRIVATE_SKILL"));
        writeText(join(base, "public/visible.md"), skillText("visible", "PUBLIC_SKILL"));
        if (ruleFile) writeText(join(base, ruleFile), rule + "\n");
        const { req } = await runMitoPrompt(bin, { ...ie, cwd }, server, [], "skill ignore");
        const sys = allSystemText(req);
        assert(sys.includes("PUBLIC_SKILL") && !sys.includes("PRIVATE_SKILL"), sys);
      });
    }

    await isolated("skills: ignored .agents SKILL.md leaves nested markdown available", async (ie) => {
      const base = join(ie.cwd, ".agents/skills/parent");
      writeText(join(base, ".gitignore"), "/SKILL.md\n");
      writeText(join(base, "SKILL.md"), skillText("parent", "HIDDEN_PARENT"));
      writeText(join(base, "nested/topic.md"), skillText("topic", "NESTED_TOPIC"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "nested markdown");
      const sys = allSystemText(req);
      assert(sys.includes("NESTED_TOPIC") && !sys.includes("HIDDEN_PARENT"), sys);
    });

    await isolated("prompt-template: configured file URL with escaped space resolves and expands", async (ie) => {
      const file = join(ie.agentDir, "shared docs", "task.md");
      writeText(file, "SELECTED $1");
      const url = Bun.pathToFileURL(file).href;
      assert(url.includes("shared%20docs"), url);
      setSettings(ie, { prompts: [url] });
      const { res, req } = await runMitoPrompt(bin, ie, server, [], "/task argument");
      assert(res.exitCode === 0 && allUserText(req).endsWith("SELECTED argument"), allUserText(req));
    });

    await isolated("skills: explicit skill file re-enables one member of an excluded directory", async (ie) => {
      for (const name of ["one", "two"]) {
        writeText(join(ie.agentDir, "skills", name, "SKILL.md"),
          `---\ndescription: Workflow_${name}\n---\nbody`);
      }
      setSettings(ie, { skills: ["!skills/**", "+skills/one/SKILL.md"] });
      const { req } = await runMitoPrompt(bin, ie, server, ["--tools", "read"], "check");
      const sys = allSystemText(req);
      assert(sys.includes("Workflow_one") && !sys.includes("Workflow_two"), sys);
    });

    await isolated("skills: filtered skill yields to same-name explicit skill", async (ie) => {
      for (const dir of ["skills", "team"]) {
        writeText(join(ie.agentDir, dir, "shared", "SKILL.md"),
          `---\ndescription: Shared\n---\nBODY_${dir}`);
      }
      setSettings(ie, { skills: ["team", "-skills/shared"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "/skill:shared");
      const user = allUserText(req);
      assert(user.includes("BODY_team") && !user.includes("BODY_skills"), user);
    });

    await isolated("pkg: delta entries retain first match order when later patterns change their state", async (ie) => {
      const pkg = join(ie.root, "ordered-delta");
      for (const file of ["a", "b"]) {
        writeText(join(pkg, "extensions", file + ".js"), makeExtToolCode("delta_owner", file));
      }
      setSettings(ie, { packages: [{ source: pkg, autoload: false,
        extensions: ["-extensions/b.js", "extensions/*.js"] }] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "delta order");
      const defs = req.tools.map(t => t.function as Record<string, unknown>).filter(t => t.name === "delta_owner");
      assert(defs.length === 1 && defs[0].description === "b", JSON.stringify(defs));
    });

    await isolated("pkg: top-level exclusions leave package filters independent", async (ie) => {
      const pkg = join(ie.root, "independent");
      writeText(join(pkg, "extensions/plugin.js"), makeExtToolCode("package_tool", "Package"));
      writeText(join(pkg, "prompts/package-task.md"), "PACKAGE_PROMPT");
      writeText(join(ie.agentDir, "extensions/plugin.js"), makeExtToolCode("auto_tool", "Auto"));
      setSettings(ie, { packages: [pkg], extensions: ["!*.js"], prompts: ["!*.md"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "/package-task");
      assertTools(req, ["package_tool"], ["auto_tool"]);
      assert(allUserText(req) === "PACKAGE_PROMPT", allUserText(req));
    });

    await isolated("themes: project delta restores a package palette after a glob exclusion", async (ie) => {
      const pkg = join(ie.root, "delta-palette");
      writeText(join(pkg, "themes/file.json"), JSON.stringify({ name: "restored", colors: { userMessageBg: "#123456" } }));
      setSettings(ie, { packages: [pkg] });
      writeText(join(ie.cwd, ".pi/settings.json"), JSON.stringify({
        packages: [{ source: pkg, autoload: false, themes: ["!themes/*.json", "+themes/file.json"] }],
      }));
      await runTui(bin, ie, [], async tty => {
        tty.write("/theme restored\r");
        await tty.waitFor("Theme set to restored");
      });
      assert(readSettings(join(ie.agentDir, "settings.json")).theme === "restored", "theme was not saved");
    });

    await isolated("themes: package themes use the declared name and resolve color variables", async (ie) => {
      const pkg = join(ie.root, "palette");
      writeText(join(pkg, "themes/file-name.json"), JSON.stringify({
        name: "named-palette", vars: { userTone: "#123456" }, colors: { userMessageBg: "userTone" },
      }));
      setSettings(ie, { packages: [pkg] });
      server.reset("PALETTE_REPLY");
      await runTui(bin, ie, [], async (tty) => {
        tty.write("/theme named-palette\r");
        await tty.waitFor("Theme set to named-palette");
        tty.write("render custom palette\r");
        await tty.waitFor("PALETTE_REPLY");
        await tty.waitFor("48;2;18;52;86");
      });
    });

    await isolated("themes: reload reads edited package theme variables", async (ie) => {
      const pkg = join(ie.root, "reload-palette");
      const path = join(pkg, "themes/palette.json");
      const palette = (userTone: string) => JSON.stringify({
        name: "reload-palette", vars: { userTone }, colors: { userMessageBg: "userTone" },
      });
      writeText(path, palette("#112233"));
      setSettings(ie, { packages: [pkg], theme: "reload-palette" });
      await runTui(bin, ie, [], async (tty) => {
        server.reset("ORIGINAL_PALETTE_REPLY");
        tty.write("original palette\r");
        await tty.waitFor("ORIGINAL_PALETTE_REPLY");
        await tty.waitFor("48;2;17;34;51");

        writeText(path, palette("#445566"));
        tty.write("/reload\r");
        await tty.waitFor("Reloaded extensions");
        server.reset("UPDATED_PALETTE_REPLY");
        tty.write("updated palette\r");
        await tty.waitFor("UPDATED_PALETTE_REPLY");
        await tty.waitFor("48;2;68;85;102");
      });
    });

    // =========================================================================
    // 5. LIVE PACKAGE COMMAND PATHS & TRUST (package-command-paths.test.ts)
    // =========================================================================
    await isolated("pkg: relative local install persists relative to settings and reinstall dedups", async (ie) => {
      const relPkg = join(ie.cwd, "packages", "local-rel-pkg");
      writeText(join(relPkg, "extensions", "index.ts"), makeExtToolCode("rel_pkg_tool", "Relative local"));
      const first = await runMito(bin, ["install", "./packages/local-rel-pkg"], ie);
      assert(first.exitCode === 0, `install failed: ${first.stderr}\n${first.stdout}`);
      const storedAfterFirst = readSettings(join(ie.agentDir, "settings.json")).packages as unknown[];
      assert(storedAfterFirst.length === 1, JSON.stringify(storedAfterFirst));
      const storedSource = storedAfterFirst[0] as string;
      assert(!storedSource.startsWith("/"), `expected relative stored path, got ${storedSource}`);
      assert(realpathSync(resolve(ie.agentDir, storedSource)) === realpathSync(relPkg), `bad stored path ${storedSource}`);
      const second = await runMito(bin, ["install", "./packages/local-rel-pkg"], ie);
      assert(second.exitCode === 0, `reinstall failed: ${second.stderr}`);
      const storedAfterSecond = readSettings(join(ie.agentDir, "settings.json")).packages as unknown[];
      assert(storedAfterSecond.length === 1, `reinstall duplicated package: ${JSON.stringify(storedAfterSecond)}`);
      const { req } = await runMitoPrompt(bin, ie, server, [], "relative package");
      assertTools(req, ["rel_pkg_tool"]);
    });

    await isolated("pkg: remove local package using a path with a trailing slash", async (ie) => {
      const pkgDir = join(ie.root, "trailing-slash-pkg");
      writeText(join(pkgDir, "extensions", "index.ts"), makeExtToolCode("slash_tool", "Trailing slash"));
      const inst = await runMito(bin, ["install", `${pkgDir}/`], ie);
      assert(inst.exitCode === 0, inst.stderr);
      const rm = await runMito(bin, ["remove", `${pkgDir}/`], ie);
      assert(rm.exitCode === 0, `remove failed: ${rm.stderr}`);
      const settings = readSettings(join(ie.agentDir, "settings.json"));
      const pkgs = (settings.packages ?? []) as unknown[];
      assert(pkgs.length === 0 && existsSync(pkgDir), JSON.stringify(settings));
    });

    await isolated("pkg: list skips untrusted project package settings by default", async (ie) => {
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@project/pkg"] }));
      const res = await runMito(bin, ["list"], ie);
      assert(res.exitCode === 0, res.stderr);
      assert(res.stdout.includes("No packages installed."), res.stdout);
      assert(!res.stdout.includes("Project packages:"), res.stdout);
    });

    await isolated("pkg: list honors remembered project trust from trust.json", async (ie) => {
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@project/pkg"] }));
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
      const res = await runMito(bin, ["list"], ie);
      assert(res.exitCode === 0, res.stderr);
      assert(res.stdout.includes("Project packages:") && res.stdout.includes("npm:@project/pkg"), res.stdout);
      assert(!res.stdout.includes("No packages installed."), res.stdout);
    });

    await isolated("pkg: list --no-approve overrides remembered project trust", async (ie) => {
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@project/pkg"] }));
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
      const res = await runMito(bin, ["list", "--no-approve"], ie);
      assert(res.exitCode === 0, res.stderr);
      assert(res.stdout.includes("No packages installed.") && !res.stdout.includes("Project packages:"), res.stdout);
    });

    await isolated("pkg: list --approve trusts project package settings without saved trust", async (ie) => {
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@project/pkg"] }));
      const res = await runMito(bin, ["list", "--approve"], ie);
      assert(res.exitCode === 0, res.stderr);
      assert(res.stdout.includes("Project packages:") && res.stdout.includes("npm:@project/pkg"), res.stdout);
    });

    await isolated("pkg: list uses defaultProjectTrust always for project packages", async (ie) => {
      setSettings(ie, { defaultProjectTrust: "always" });
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@project/pkg"] }));
      const res = await runMito(bin, ["list"], ie);
      assert(res.exitCode === 0, res.stderr);
      assert(res.stdout.includes("Project packages:") && res.stdout.includes("npm:@project/pkg"), res.stdout);
    });

    await isolated("pkg: remembered trust false overrides defaultProjectTrust always", async (ie) => {
      setSettings(ie, { defaultProjectTrust: "always" });
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@project/pkg"] }));
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: false }));
      const res = await runMito(bin, ["list"], ie);
      assert(res.exitCode === 0, res.stderr);
      assert(res.stdout.includes("No packages installed.") && !res.stdout.includes("Project packages:"), res.stdout);
    });

    await isolated("pkg: local install is blocked when project settings exist untrusted", async (ie) => {
      writeText(join(ie.cwd, ".pi", "settings.json"), "{}");
      const pkgDir = join(ie.root, "untrusted-local-pkg");
      writeText(join(pkgDir, "extensions", "index.ts"), makeExtToolCode("untrusted_tool", "Blocked"));
      const res = await runMito(bin, ["install", "-l", pkgDir], ie);
      assert(res.exitCode !== 0, `expected failure, stdout=${res.stdout}`);
      assert(res.stderr.includes("Project is not trusted. Use --approve to modify local package config."), res.stderr);
      const settings = readSettings(join(ie.cwd, ".pi", "settings.json"));
      assert(!Array.isArray(settings.packages) || (settings.packages as unknown[]).length === 0, JSON.stringify(settings));
    });

    await isolated("pkg: local install initializes fresh project settings relative to .pi", async (ie) => {
      const pkgDir = join(ie.root, "fresh-proj-pkg");
      writeText(join(pkgDir, "extensions", "index.ts"), makeExtToolCode("fresh_tool", "Fresh"));
      const res = await runMito(bin, ["install", "-l", pkgDir], ie);
      assert(res.exitCode === 0, `install -l failed: ${res.stderr}\n${res.stdout}`);
      const settingsPath = join(ie.cwd, ".pi", "settings.json");
      assert(existsSync(settingsPath), "expected fresh project settings.json");
      const settings = readSettings(settingsPath);
      const pkgs = (settings.packages ?? []) as string[];
      assert(pkgs.length === 1 && !pkgs[0].startsWith("/"), JSON.stringify(pkgs));
      assert(realpathSync(resolve(join(ie.cwd, ".pi"), pkgs[0])) === realpathSync(pkgDir), pkgs[0]);
    });

    await isolated("pkg: install --help prints usage and exits zero", async (ie) => {
      const res = await runMito(bin, ["install", "--help"], ie);
      assert(res.exitCode === 0, res.stderr);
      assert(res.stdout.includes("Usage:") && res.stdout.includes("pi install <source> [-l]"), res.stdout);
      assert(res.stderr === "", `unexpected stderr: ${res.stderr}`);
    });

    await isolated("pkg: unknown install option reports friendly guidance", async (ie) => {
      const res = await runMito(bin, ["install", "--unknown"], ie);
      assert(res.exitCode !== 0, "expected non-zero exit");
      assert(res.stderr.includes('Unknown option --unknown for "install".'), res.stderr);
      assert(res.stderr.includes('Use "pi --help" or "pi install <source> [-l] [--approve|--no-approve]".'), res.stderr);
    });

    await isolated("pkg: missing install source reports usage without stack trace", async (ie) => {
      const res = await runMito(bin, ["install"], ie);
      assert(res.exitCode !== 0, "expected non-zero exit");
      assert(res.stderr.includes("Missing install source."), res.stderr);
      assert(res.stderr.includes("Usage: pi install <source> [-l]"), res.stderr);
      assert(!res.stderr.includes(" at "), res.stderr);
    });

    await isolated("pkg: update --models rejects combining with --self", async (ie) => {
      const res = await runMito(bin, ["update", "--models", "--self"], ie);
      assert(res.exitCode !== 0, "expected non-zero exit");
      assert(res.stderr.includes("--models cannot be combined with --self"), res.stderr);
    });

    await isolated("pkg: update --models reports model catalogs refreshed", async (ie) => {
      const seenPaths: string[] = [];
      let failStatus = 0;
      const catalogServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          seenPaths.push(url.pathname);
          if (failStatus !== 0) {
            return new Response("catalog error", { status: failStatus });
          }
          if (url.pathname.endsWith("/api/models/providers/openai")) {
            return Response.json([
              {
                id: "gpt-ext-loopback-1",
                name: "Ext Loopback 1",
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
        const baseEnv: Record<string, string> = {
          ...ie.env,
          PI_MODELS_CATALOG_URL: `http://127.0.0.1:${catalogServer.port}`,
        };
        delete baseEnv.PI_OFFLINE;
        const res = await runMito(bin, ["update", "--models"], { ...ie, env: baseEnv });
        assert(res.exitCode === 0, res.stderr);
        assert(res.stdout.includes("Model catalogs refreshed"), res.stdout);
        assert(seenPaths.some((p) => p.includes("/api/models/providers/openai")), JSON.stringify(seenPaths));
        const storePath = join(ie.agentDir, "models-store.json");
        assert(existsSync(storePath), "models-store.json was not written");
        const storeText = readFileSync(storePath, "utf8");
        assert(storeText.includes("gpt-ext-loopback-1"), storeText);

        const hitsBeforeOffline = seenPaths.length;
        const offlineRes = await runMito(bin, ["update", "--models"], {
          ...ie,
          env: { ...baseEnv, PI_OFFLINE: "1" },
        });
        assert(offlineRes.exitCode === 0, offlineRes.stderr);
        assert(/offline/i.test(offlineRes.stdout), offlineRes.stdout);
        assert(seenPaths.length === hitsBeforeOffline, `expected no fetch offline, got ${JSON.stringify(seenPaths)}`);

        failStatus = 500;
        const failRes = await runMito(bin, ["update", "--models"], { ...ie, env: baseEnv });
        assert(failRes.exitCode !== 0, `expected non-zero exit: ${JSON.stringify(failRes)}`);
        assert(failRes.stderr.trim().length > 0, `expected error text: ${JSON.stringify(failRes)}`);
      } finally {
        catalogServer.stop(true);
      }
    });

    await isolated("pkg: update suggests npm prefix for omitted source prefix", async (ie) => {
      setSettings(ie, { packages: ["npm:pi-formatter"] });
      const res = await runMito(bin, ["update", "pi-formatter"], ie);
      assert(res.exitCode !== 0, "expected non-zero exit");
      assert(res.stderr.includes("Did you mean npm:pi-formatter?"), res.stderr);
      assert(!res.stdout.includes("Updated pi-formatter"), res.stdout);
      const pkgs = readSettings(join(ie.agentDir, "settings.json")).packages as unknown[];
      assert(pkgs.includes("npm:pi-formatter"), JSON.stringify(pkgs));
    });

    await isolated("pkg: update suggests git prefix for omitted source prefix", async (ie) => {
      setSettings(ie, { packages: ["git:github.com/example/repo"] });
      const res = await runMito(bin, ["update", "github.com/example/repo"], ie);
      assert(res.exitCode !== 0, "expected non-zero exit");
      assert(res.stderr.includes("Did you mean git:github.com/example/repo?"), res.stderr);
    });

    await isolated("pkg: update --extensions ignores defaultProjectTrust and untrusted saved project settings", async (ie) => {
      const repo = gitd.createRepo("ext-untrusted-update", {
        "extensions/index.ts": makeExtToolCode("untrusted_v1", "Untrusted v1"),
      });
      const src = `git:${gitd.urlFor("ext-untrusted-update")}`;
      const inst = await runMito(bin, ["install", src, "--local"], ie);
      assert(inst.exitCode === 0, inst.stderr);
      gitd.commitFiles(repo.seedDir, {
        "extensions/index.ts": makeExtToolCode("untrusted_v2", "Untrusted v2"),
      }, "bump v2");
      setSettings(ie, { defaultProjectTrust: "always" });
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: false }));
      const upd = await runMito(bin, ["update", "--extensions"], ie);
      assert(upd.exitCode === 0, `${upd.stderr}\n${upd.stdout}`);
      assert(upd.stdout.includes("already up to date"), upd.stdout);
      const { req } = await runMitoPrompt(bin, ie, server, [], "untrusted update");
      assertTools(req, ["untrusted_v1"], ["untrusted_v2"]);
    });

    await isolated("pkg: update reports stale npm install honestly instead of up to date", async (ie) => {
      const installed = join(ie.agentDir, "npm", "node_modules", "fake-package");
      writeText(join(installed, "package.json"), JSON.stringify({ name: "fake-package", version: "1.2.0" }));
      const fakeNpm = join(ie.root, "fake-stale-npm.sh");
      writeExecutable(fakeNpm, `#!/bin/sh
if [ "$1" = "view" ]; then echo '"1.3.0"'; exit 0; fi
exit 0
`);
      setSettings(ie, { packages: ["npm:fake-package"], npmCommand: [fakeNpm] });
      const res = await runMito(bin, ["update", "--extensions"], ie);
      assert(res.exitCode === 0, `${res.stderr}\n${res.stdout}`);
      const expected =
        "Warning: npm:fake-package is still 1.2.0 (registry reports 1.3.0)\n" +
        "No packages were updated, see the warnings above";
      assert(res.stdout.includes(expected), `warning must precede summary: ${res.stdout}`);
      const warningIdx = res.stdout.indexOf("npm:fake-package is still 1.2.0 (registry reports 1.3.0)");
      const summaryIdx = res.stdout.indexOf("No packages were updated, see the warnings above");
      assert(warningIdx >= 0 && summaryIdx > warningIdx, res.stdout);
      assert(!res.stdout.includes("up to date"), `must not claim up to date: ${res.stdout}`);
    });

    await isolated("pkg: update with failed registry lookup and no-op install reports no update", async (ie) => {
      const installed = join(ie.agentDir, "npm", "node_modules", "noop-package");
      writeText(join(installed, "package.json"), JSON.stringify({ name: "noop-package", version: "1.2.0" }));
      const fakeNpm = join(ie.root, "fake-noop-npm.sh");
      writeExecutable(fakeNpm, `#!/bin/sh
if [ "$1" = "view" ]; then echo 'registry unavailable' >&2; exit 1; fi
exit 0
`);
      setSettings(ie, { packages: ["npm:noop-package"], npmCommand: [fakeNpm] });
      const res = await runMito(bin, ["update", "--extensions"], ie);
      assert(res.exitCode === 0, `${res.stderr}\n${res.stdout}`);
      assert(!res.stdout.includes("Updated"), `no-op install must not claim updated: ${res.stdout}`);
      assert(!res.stdout.includes("(registry reports"), res.stdout);
      assert(res.stdout.includes("Packages are already up to date"), res.stdout);
      const version = (
        JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as Record<string, unknown>
      ).version;
      assert(version === "1.2.0", `installed version changed: ${String(version)}`);
    });

    await isolated("pkg: update installs newer npm package using configured npmCommand", async (ie) => {
      const managedRoot = join(ie.agentDir, "npm");
      const installed = join(managedRoot, "node_modules", "fresh-package");
      writeText(join(installed, "package.json"), JSON.stringify({ name: "fresh-package", version: "1.0.0" }));
      const fakeNpm = join(ie.root, "fake-fresh-npm.sh");
      writeExecutable(fakeNpm, `#!/bin/sh
if [ "$1" = "view" ]; then echo '"2.0.0"'; exit 0; fi
if [ "$1" = "install" ]; then
  mkdir -p "${managedRoot}/node_modules/fresh-package"
  echo '{"name":"fresh-package","version":"2.0.0"}' > "${managedRoot}/node_modules/fresh-package/package.json"
  exit 0
fi
exit 0
`);
      setSettings(ie, { packages: ["npm:fresh-package"], npmCommand: [fakeNpm] });
      const res = await runMito(bin, ["update", "--extensions"], ie);
      assert(res.exitCode === 0, `${res.stderr}\n${res.stdout}`);
      assert(res.stdout.includes("Updated 1 package(s)"), res.stdout);
      const version = (JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as Record<string, unknown>).version;
      assert(version === "2.0.0", `installed version: ${String(version)}`);
    });

    await isolated("pkg: custom npmCommand installs and removes package into managed npm root", async (ie) => {
      const logPath = join(ie.root, "custom-npm.log");
      const fakeNpm = join(ie.root, "custom-npm.sh");
      writeExecutable(fakeNpm, `#!/bin/sh
echo "$*" >> "${logPath}"
prefix=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--prefix" ]; then prefix="$a"; fi
  prev="$a"
done
if [ "$1" = "install" ]; then
  mkdir -p "$prefix/node_modules/custom-pkg/extensions"
  echo '{"name":"custom-pkg","pi":{"extensions":["extensions/index.js"]}}' > "$prefix/node_modules/custom-pkg/package.json"
  cat > "$prefix/node_modules/custom-pkg/extensions/index.js" <<'EOF'
export default function(pi) {
  pi.registerTool({
    name: "custom_npm_tool",
    label: "custom_npm_tool",
    description: "Installed through npmCommand",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "npm-ok" }] })
  });
}
EOF
fi
if [ "$1" = "uninstall" ]; then
  rm -rf "$prefix/node_modules/custom-pkg"
fi
exit 0
`);
      setSettings(ie, { npmCommand: [fakeNpm] });
      const inst = await runMito(bin, ["install", "npm:custom-pkg"], ie);
      assert(inst.exitCode === 0, `${inst.stderr}\n${inst.stdout}`);
      const installLog = readFileSync(logPath, "utf8");
      assert(installLog.includes("install custom-pkg ") && installLog.includes("--prefix ") && installLog.includes("--legacy-peer-deps"), installLog);
      const ls = await runMito(bin, ["list"], ie);
      assert(ls.exitCode === 0 && ls.stdout.includes("npm:custom-pkg"), ls.stdout);
      const { req } = await runMitoPrompt(bin, ie, server, [], "custom npm package");
      assertTools(req, ["custom_npm_tool"]);
      const rm = await runMito(bin, ["remove", "npm:custom-pkg"], ie);
      assert(rm.exitCode === 0, `${rm.stderr}\n${rm.stdout}`);
      const uninstallLog = readFileSync(logPath, "utf8");
      assert(uninstallLog.includes("uninstall custom-pkg "), uninstallLog);
      assert(
        !existsSync(join(ie.agentDir, "npm", "node_modules", "custom-pkg")),
        "fake npm uninstall must remove installed package for the test",
      );
      const pkgs = (readSettings(join(ie.agentDir, "settings.json")).packages ?? []) as unknown[];
      assert(pkgs.length === 0, JSON.stringify(pkgs));
    });

    await isolated("pkg: failed npm uninstall returns an error and preserves settings", async (ie) => {
      const installed = join(ie.agentDir, "npm", "node_modules", "fail-uninstall-pkg");
      writeText(
        join(installed, "package.json"),
        JSON.stringify({ name: "fail-uninstall-pkg", version: "1.0.0" }),
      );
      const logPath = join(ie.root, "fail-uninstall.log");
      const fakeNpm = join(ie.root, "fail-uninstall-npm.sh");
      writeExecutable(fakeNpm, `#!/bin/sh
echo "$*" >> "${logPath}"
if [ "$1" = "uninstall" ]; then
  echo "uninstall failed boom" >&2
  exit 9
fi
exit 0
`);
      setSettings(ie, { packages: ["npm:fail-uninstall-pkg"], npmCommand: [fakeNpm] });
      const res = await runMito(bin, ["remove", "npm:fail-uninstall-pkg"], ie);
      assert(res.exitCode !== 0, `expected uninstall failure, stdout=${res.stdout} stderr=${res.stderr}`);
      assert(res.stderr.includes("npm uninstall failed with code 9"), res.stderr);
      assert(res.stderr.includes("uninstall failed boom"), res.stderr);
      const pkgs = (readSettings(join(ie.agentDir, "settings.json")).packages ?? []) as unknown[];
      assert(pkgs.includes("npm:fail-uninstall-pkg"), `settings lost failed package: ${JSON.stringify(pkgs)}`);
      assert(existsSync(join(installed, "package.json")), "installed package must remain after failed uninstall");
      assert(readFileSync(logPath, "utf8").includes("uninstall fail-uninstall-pkg"), "uninstall was not invoked");
    });

    await isolated("pkg: configured npmCommand preserves empty argv entries", async (ie) => {
      const logPath = join(ie.root, "empty-argv.log");
      const fakeNpm = join(ie.root, "empty-argv-npm.sh");
      writeExecutable(fakeNpm, `#!/bin/sh
{
  i=1
  for a in "$@"; do
    printf '%s=<%s>\n' "$i" "$a"
    i=$((i + 1))
  done
} > "${logPath}"
exit 0
`);
      setSettings(ie, { npmCommand: [fakeNpm, ""] });
      const inst = await runMito(bin, ["install", "npm:empty-arg-pkg"], ie);
      assert(inst.exitCode === 0, `${inst.stderr}\n${inst.stdout}`);
      const logged = readFileSync(logPath, "utf8");
      assert(logged.startsWith("1=<>\n2=<install>\n3=<empty-arg-pkg>\n"), logged);
    });

    await isolated("pkg: leading-dash npm package specs are rejected before npm runs", async (ie) => {
      const logPath = join(ie.root, "guard-npm.log");
      const fakeNpm = join(ie.root, "guard-npm.sh");
      writeExecutable(fakeNpm, `#!/bin/sh
echo "invoked $*" >> "${logPath}"
exit 0
`);
      setSettings(ie, { npmCommand: [fakeNpm] });
      const inst = await runMito(bin, ["install", "npm:--evil"], ie);
      assert(inst.exitCode !== 0, `leading-dash install should fail: ${inst.stdout}`);
      assert(inst.stderr.includes("must not start with '-'"), inst.stderr);
      assert(!existsSync(logPath), "npm must not run for a leading-dash package spec");
      const updatedSettings = readSettings(join(ie.agentDir, "settings.json"));
      assert(
        !Array.isArray(updatedSettings.packages) || (updatedSettings.packages as unknown[]).length === 0,
        JSON.stringify(updatedSettings),
      );

      setSettings(ie, { packages: ["npm:--evil"], npmCommand: [fakeNpm] });
      const upd = await runMito(bin, ["update", "--extensions"], ie);
      assert(upd.exitCode !== 0, `leading-dash update should fail: ${upd.stdout}`);
      assert(upd.stderr.includes("invalid npm package spec"), upd.stderr);
      assert(!existsSync(logPath), "npm must not run for a leading-dash package spec");
      const pkgs = (readSettings(join(ie.agentDir, "settings.json")).packages ?? []) as unknown[];
      assert(pkgs.includes("npm:--evil"), `update must not rewrite settings: ${JSON.stringify(pkgs)}`);
    });

    await isolated("pkg: remove of missing package reports no match truthfully", async (ie) => {
      const res = await runMito(bin, ["remove", "npm:does-not-exist"], ie);
      assert(res.exitCode !== 0, `expected non-zero exit, stdout=${res.stdout}`);
      assert(res.stderr.includes("No matching package found for npm:does-not-exist"), res.stderr);
    });

    // =========================================================================
    // 6. EXTENSION LIFECYCLE & ERROR ISOLATION
    // =========================================================================
    await isolated("extensions: process.exit during load is trapped and healthy sibling still loads", async (ie) => {
      writeText(join(ie.cwd, "exit-ext.js"), "export default function(pi) { process.exit(7); }\n");
      writeText(join(ie.cwd, "healthy-exit.js"), makeExtToolCode("after_exit_tool", "Healthy sibling"));
      const { req, res } = await runMitoPrompt(bin, ie, server, ["-e", "exit-ext.js", "-e", "healthy-exit.js"], "check exit isolation");
      assertTools(req, ["after_exit_tool"]);
      assert(res.stderr.includes("process.exit") && res.stderr.includes("exit-ext.js"), res.stderr);
    });

    await isolated("extensions: invalid syntax module is isolated from healthy sibling", async (ie) => {
      writeText(join(ie.cwd, "syntax-broken.js"), "export default function(pi) { (((\n");
      writeText(join(ie.cwd, "syntax-good.js"), makeExtToolCode("syntax_sibling_tool", "Good sibling"));
      const { req, res } = await runMitoPrompt(bin, ie, server, ["-e", "syntax-broken.js", "-e", "syntax-good.js"], "syntax");
      assertTools(req, ["syntax_sibling_tool"]);
      assert(res.stderr.includes("syntax-broken.js"), res.stderr);
    });

    await isolated("extensions: tool without parameter schema is rejected and sibling loads", async (ie) => {
      writeText(join(ie.cwd, "bad-schema.js"), `
        export default function(pi) {
          pi.registerTool({
            name: "missing_schema_tool",
            description: "Invalid tool",
            execute: async () => ({ content: [{ type: "text", text: "x" }] })
          });
        }
      `);
      writeText(join(ie.cwd, "schema-good.js"), makeExtToolCode("schema_sibling_tool", "Good schema"));
      const { req, res } = await runMitoPrompt(bin, ie, server, ["-e", "bad-schema.js", "-e", "schema-good.js"], "schema");
      assertTools(req, ["schema_sibling_tool"], ["missing_schema_tool"]);
      assert(res.stderr.includes("must define an object parameter schema"), res.stderr);
    });

    await isolated("extensions: throwing before_agent_start handler is isolated from sibling", async (ie) => {
      writeText(join(ie.cwd, "throw-bas.js"), `
        export default function(pi) {
          pi.on("before_agent_start", () => { throw new Error("BAS_HANDLER_BOOM"); });
        }
      `);
      writeText(join(ie.cwd, "good-bas.js"), `
        export default function(pi) {
          pi.on("before_agent_start", (event) => ({ systemPrompt: event.systemPrompt + "\\nBAS_SIBLING_OK" }));
        }
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", "throw-bas.js", "-e", "good-bas.js"], "hook isolation");
      assert(allSystemText(req).includes("BAS_SIBLING_OK"), allSystemText(req));
    });

    await isolated("extensions: throwing tool_result handler is isolated and later patch applies", async (ie) => {
      writeText(join(ie.cwd, "throw-tr.js"), makeExtToolCode("isolated_tool", "Isolated tool", `
        pi.on("tool_result", () => { throw new Error("TOOL_RESULT_BOOM"); });
        pi.on("tool_result", (event) => ({
          content: [{ type: "text", text: event.content[0].text + "-second" }]
        }));
      `));
      const result = await runToolRound(ie, "throw-tr.js", "isolated_tool", { msg: "value" });
      assert(result === "ok:value-second", result);
    });

    await isolated("extensions: throwing session_start handler does not block provider turn", async (ie) => {
      writeText(join(ie.cwd, "throw-ss.js"), `
        export default function(pi) {
          pi.on("session_start", () => { throw new Error("SESSION_START_BOOM"); });
          pi.on("before_agent_start", (event) => ({ systemPrompt: event.systemPrompt + "\\nAFTER_SESSION_BOOM" }));
        }
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", "throw-ss.js"], "session isolation");
      assert(allSystemText(req).includes("AFTER_SESSION_BOOM"), allSystemText(req));
    });

    await isolated("extensions: throwing event-bus listener does not abort custom command", async (ie) => {
      writeText(join(ie.cwd, "bus-iso.js"), `
        export default function(pi) {
          pi.events.on("boom", () => { throw new Error("BUS_LISTENER_BOOM"); });
          pi.registerCommand("bus", {
            description: "Emit bus event",
            handler(args, ctx) {
              pi.events.emit("boom", { n: 1 });
              ctx.ui.notify("COMMAND_OK:" + args, "info");
            }
          });
        }
      `);
      const res = await runMito(bin, ["-p", "--no-session", "-e", "bus-iso.js", "/bus payload"], ie);
      assert(res.exitCode === 0, `${res.stderr}\n${res.stdout}`);
      assert(res.stdout.trim() === "COMMAND_OK:payload", res.stdout);
    });

    // =========================================================================
    // 7. SKILL & PROMPT TEMPLATE DISCOVERY EDGE CASES
    // =========================================================================
    await isolated("skills: missing name derives from parent directory", async (ie) => {
      writeText(join(ie.cwd, ".pi", "skills", "scan-dir", "SKILL.md"), "---\ndescription: Derived name skill\n---\nBody.\n");
      const { req } = await runMitoPrompt(bin, ie, server, [], "derived name");
      assert(allSystemText(req).includes("<name>scan-dir</name>"), allSystemText(req));
    });

    await isolated("skills: nested skill directories load recursively without root SKILL.md", async (ie) => {
      writeText(join(ie.cwd, ".pi", "skills", "group", "deep", "SKILL.md"), skillText("deep-skill", "DEEP_SKILL_DESC"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "nested");
      assert(allSystemText(req).includes("<name>deep-skill</name>"), allSystemText(req));
    });

    await isolated("skills: multiline YAML description is preserved in prompt", async (ie) => {
      writeText(join(ie.cwd, ".pi", "skills", "multi", "SKILL.md"),
        "---\nname: multi-skill\ndescription: |\n  First description line\n  Second description line\n---\nBody.\n");
      const { req } = await runMitoPrompt(bin, ie, server, [], "multiline");
      const sys = allSystemText(req);
      assert(sys.includes("First description line") && sys.includes("Second description line"), sys);
    });

    await isolated("skills: explicit invalid skill name warns and still loads", async (ie) => {
      const dir = join(ie.root, "invalid-name-skills");
      writeText(join(dir, "bad", "SKILL.md"), skillText("Bad_Name", "Invalid name skill"));
      const { req, res } = await runMitoPrompt(bin, ie, server, ["--skill", dir], "bad name");
      assert(allSystemText(req).includes("<name>Bad_Name</name>"), allSystemText(req));
      assert(res.stderr.includes("invalid characters"), res.stderr);
    });

    await isolated("skills: missing explicit skill path warns and keeps prompt running", async (ie) => {
      const { res } = await runMitoPrompt(bin, ie, server, ["--skill", "missing-skill.md"], "still runs");
      assert(res.stderr.includes("Warning: skill path not found: missing-skill.md"), res.stderr);
    });

    await isolated("prompt-template: missing explicit path warns and raw prompt remains", async (ie) => {
      const { req, res } = await runMitoPrompt(bin, ie, server, ["--prompt-template", "missing-tmpl.md"], "/missing");
      assert(res.stderr.includes("Warning: prompt template not found: missing-tmpl.md"), res.stderr);
      assert(allUserText(req).includes("/missing"), allUserText(req));
    });

    await isolated("prompt-template: malformed explicit YAML warns and raw prompt remains", async (ie) => {
      const bad = join(ie.root, "bad-tmpl.md");
      writeText(bad, "---\ndescription: [unclosed\n---\nBODY_SHOULD_NOT_LOAD\n");
      const { req, res } = await runMitoPrompt(bin, ie, server, ["--prompt-template", bad], "/bad-tmpl");
      assert(res.stderr.includes("Invalid YAML"), res.stderr);
      assert(!allUserText(req).includes("BODY_SHOULD_NOT_LOAD"), allUserText(req));
      assert(allUserText(req).includes("/bad-tmpl"), allUserText(req));
    });

    // =========================================================================
    // 8. THEME HOT RELOAD & MALFORMED THEME ISOLATION
    // =========================================================================
    await isolated("themes: malformed theme JSON is skipped while valid sibling remains selectable", async (ie) => {
      const themesDir = join(ie.agentDir, "themes");
      writeText(join(themesDir, "broken.json"), "{not valid json");
      writeText(join(themesDir, "good.json"), JSON.stringify({ name: "good-theme", colors: { userMessageBg: "#112233" } }));
      await runTui(bin, ie, [], async (tty) => {
        tty.write("/theme good-theme\r");
        await tty.waitFor("Theme set to good-theme");
      });
      assert(readSettings(join(ie.agentDir, "settings.json")).theme === "good-theme", "theme not saved");
    });

    await isolated("themes: /reload discovers a newly added user theme file", async (ie) => {
      await runTui(bin, ie, [], async (tty) => {
        writeText(
          join(ie.agentDir, "themes", "late-theme.json"),
          JSON.stringify({ name: "late-theme", colors: { userMessageBg: "#112233" } }),
        );
        tty.write("/reload\r");
        await tty.waitFor("Reloaded extensions");
        tty.write("/theme late-theme\r");
        await tty.waitFor("Theme set to late-theme");
      });
      assert(readSettings(join(ie.agentDir, "settings.json")).theme === "late-theme", "late theme not saved");
    });

    await isolated("themes: malformed package theme JSON is ignored while valid package theme remains selectable", async (ie) => {
      const pkg = join(ie.root, "theme-skip-pkg");
      writeText(join(pkg, "package.json"), JSON.stringify({ pi: { themes: ["themes/*.json"] } }));
      writeText(join(pkg, "themes", "broken.json"), "{still broken");
      writeText(join(pkg, "themes", "valid.json"), JSON.stringify({ name: "pkg-valid-theme", colors: { userMessageBg: "#334455" } }));
      setSettings(ie, { packages: [pkg] });
      await runTui(bin, ie, [], async (tty) => {
        tty.write("/theme pkg-valid-theme\r");
        await tty.waitFor("Theme set to pkg-valid-theme");
      });
      assert(readSettings(join(ie.agentDir, "settings.json")).theme === "pkg-valid-theme", "package theme not saved");
    });

    await isolated("#20002 mcp list --json reports connected and disabled servers", async (ie) => {
      const fixture = join(ie.root, "mcp-fixture.js");
      writeText(fixture, `
        import { createInterface } from "node:readline";
        for await (const line of createInterface({ input: process.stdin })) {
          const { id, method } = JSON.parse(line);
          if (id === undefined) continue;
          const result = method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
            : { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] };
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }
      `);
      const config = { command: process.execPath, args: [fixture] };
      writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: config, parked: { ...config, enabled: false } } }));
      const result = await runMito(bin, ["mcp", "list", "--json"], ie);
      assert(result.exitCode === 0, result.stdout + result.stderr);
      const { servers } = JSON.parse(result.stdout);
      deepStrictEqual(servers.map(({ name, state, tools }: Record<string, unknown>) => ({ name, state, tools })), [
        { name: "fixture", state: "connected", tools: ["echo"] },
        { name: "parked", state: "disabled", tools: [] },
      ]);
    });

    await isolated("#20003 mcp login and logout reject unknown and non-OAuth servers", async (ie) => {
      writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
        fixture: { command: "node" }, broken: { command: "missing" }, parked: { command: "node", enabled: false },
      } }));
      const unknown = await runMito(bin, ["mcp", "login", "nope"], ie);
      assert(unknown.exitCode === 1 && unknown.stderr.trim() === 'No MCP server named "nope". Configured: fixture, broken, parked.', unknown.stderr);
      const stdio = await runMito(bin, ["mcp", "logout", "fixture"], ie);
      assert(stdio.exitCode === 1 && stdio.stderr.trim() ===
        'MCP server "fixture" does not use OAuth. Only HTTP servers without an Authorization header do.', stdio.stderr);
      const wrongCommand = await runMito(bin, ["mcp", "frobnicate"], ie);
      assert(wrongCommand.exitCode === 1, wrongCommand.stdout + wrongCommand.stderr);
    });

    await isolated("#20004 mcp login suggests a configured name for a typo", async (ie) => {
      writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
        fixture: { command: "node" }, broken: { command: "missing" }, parked: { command: "node", enabled: false },
      } }));
      const result = await runMito(bin, ["mcp", "login", "fixtures"], ie);
      assert(result.exitCode === 1 && result.stderr.trim() ===
        'No MCP server named "fixtures". Did you mean "fixture"? Configured: fixture, broken, parked.', result.stderr);
    });

    await isolated("#20006 mcp list quotes the invalid option as typed", async (ie) => {
      const result = await runMito(bin, ["mcp", "list", "-l"], ie);
      assert(result.exitCode === 1 && result.stderr.includes("Unknown option -l."), result.stdout + result.stderr);
    });

    await isolated("#20007 mcp login and logout with --local restrict the scope", async (ie) => {
      const globalConfig = join(ie.agentDir, "mcp.json");
      writeText(globalConfig, JSON.stringify({ mcpServers: { fixture: { command: "node" } } }));
      const added = await runMito(bin, ["mcp", "add", "-l", "local", "--", "node", "server.js"], ie);
      assert(added.exitCode === 0, added.stdout + added.stderr);
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
      const project = await runMito(bin, ["mcp", "logout", "-l", "local"], ie);
      assert(project.exitCode === 1 && project.stderr.trim() ===
        'MCP server "local" does not use OAuth. Only HTTP servers without an Authorization header do.', project.stderr);
      const global = await runMito(bin, ["mcp", "login", "-l", "fixture"], ie);
      assert(global.exitCode === 1 && global.stderr.trim() ===
        `MCP server "fixture" is defined in ${globalConfig}, not in the project; omit --local.`, global.stderr);
    });

    await isolated("#20008 mcp add preserves stdio argv and replaces the server definition", async (ie) => {
      const config = join(ie.agentDir, "mcp.json");
      const added = await runMito(bin, [
        "mcp", "add", "--env", "A=1", "--env", "B=x=y", "files", "--", "npx", "-y", "server", "--root", ".",
      ], ie);
      assert(added.exitCode === 0 && added.stdout.includes('Added global MCP server "files"'), added.stdout + added.stderr);
      deepStrictEqual(readSettings(config), {
        mcpServers: { files: { command: "npx", args: ["-y", "server", "--root", "."], env: { A: "1", B: "x=y" } } },
      });
      const replaced = await runMito(bin, ["mcp", "add", "files", "node", "server.js", "--port", "1"], ie);
      assert(replaced.exitCode === 0 && replaced.stdout.includes('Replaced global MCP server "files"'), replaced.stdout + replaced.stderr);
      deepStrictEqual(readSettings(config), {
        mcpServers: { files: { command: "node", args: ["server.js", "--port", "1"] } },
      });
    });

    await isolated("#20009 mcp add preserves existing HTTP config and stores OAuth options", async (ie) => {
      const config = join(ie.agentDir, "mcp.json");
      const fixture = { command: "node", args: ["fixture.js"] };
      writeText(config, JSON.stringify({ mcpServers: { fixture }, metadata: { keep: true } }));
      const added = await runMito(bin, [
        "mcp", "add", "docs", "--url", "https://example.com/mcp", "--bearer-token-env-var", "DOCS_TOKEN",
        "--header", "X-Team=core", "--exposure", "direct", "--description", "Product docs",
      ], ie);
      assert(added.exitCode === 0 && !added.stdout.includes("mcp login"), added.stdout + added.stderr);
      const afterAdd = {
        fixture,
        docs: {
          url: "https://example.com/mcp", headers: { "X-Team": "core", Authorization: "Bearer ${DOCS_TOKEN}" },
          exposure: "direct", description: "Product docs",
        },
      };
      deepStrictEqual(readSettings(config), { mcpServers: afterAdd, metadata: { keep: true } });
      const sentry = await runMito(bin, [
        "mcp", "add", "sentry", "--url", "https://mcp.sentry.dev/mcp",
        "--oauth-client-id", "pi", "--oauth-client-name", "Marrow Client",
      ], ie);
      assert(sentry.exitCode === 0 && sentry.stdout.includes("If it requires sign-in: pi mcp login sentry"), sentry.stdout + sentry.stderr);
      const linear = await runMito(bin, [
        "mcp", "add", "linear", "--url", "https://mcp.linear.app/mcp", "--oauth-client-registration", "dcr",
      ], ie);
      assert(linear.exitCode === 0, linear.stdout + linear.stderr);
      deepStrictEqual(readSettings(config), {
        metadata: { keep: true },
        mcpServers: {
          ...afterAdd,
          sentry: { url: "https://mcp.sentry.dev/mcp", oauth: { clientId: "pi", clientName: "Marrow Client" } },
          linear: { url: "https://mcp.linear.app/mcp", oauth: { clientRegistration: "dcr" } },
        },
      });
    });

    await isolated("#20010 mcp add rejects invalid invocations before creating a config", async (ie) => {
      for (const args of [
        ["x"],
        ["x", "--url", "https://example.com", "--", "cmd"],
        ["bad name", "--", "cmd"],
        ["x", "--url", "ftp://example.com"],
        ["x", "--env", "A=1", "--url", "https://example.com"],
        ["x", "--header", "A=1", "--", "cmd"],
        ["x", "--env", "NOVALUE", "--", "cmd"],
        ["x", "--exposure", "loud", "--", "cmd"],
        ["x", "--url", "https://example.com", "--oauth-client-registration", "maybe"],
      ]) {
        const result = await runMito(bin, ["mcp", "add", ...args], ie);
        assert(result.exitCode === 1, JSON.stringify({ args, result }));
        assert(!existsSync(join(ie.agentDir, "mcp.json")), JSON.stringify(args));
      }
    });

    await isolated("#20011 mcp remove requires the project scope for project servers", async (ie) => {
      const config = join(ie.cwd, ".pi", "mcp.json");
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: false }));
      const added = await runMito(bin, ["mcp", "add", "-l", "local", "--", "node", "server.js"], ie);
      assert(added.exitCode === 0 && added.stdout.includes("The project is not trusted"), added.stdout + added.stderr);
      const expected = { mcpServers: { local: { command: "node", args: ["server.js"] } } };
      deepStrictEqual(readSettings(config), expected);
      const wrongScope = await runMito(bin, ["mcp", "remove", "local"], ie);
      assert(wrongScope.exitCode === 1 && wrongScope.stderr.includes(`It is defined in ${config}; use --local.`), wrongScope.stderr);
      deepStrictEqual(readSettings(config), expected);
      const removed = await runMito(bin, ["mcp", "remove", "local", "--local"], ie);
      assert(removed.exitCode === 0 && removed.stdout.includes('Removed project MCP server "local"'), removed.stdout + removed.stderr);
      deepStrictEqual(readSettings(config), { mcpServers: {} });
    });

    await isolated("#20012 mcp remove preserves other global server entries", async (ie) => {
      const config = join(ie.agentDir, "mcp.json");
      const fixture = { command: "node", args: ["fixture.js"] };
      const parked = { ...fixture, enabled: false };
      const bad = { args: ["no command"] };
      writeText(config, JSON.stringify({ mcpServers: { fixture, broken: { command: "missing" }, parked, bad } }));
      const removed = await runMito(bin, ["mcp", "remove", "broken"], ie);
      assert(removed.exitCode === 0, removed.stdout + removed.stderr);
      deepStrictEqual(readSettings(config), { mcpServers: { fixture, parked, bad } });
      const missing = await runMito(bin, ["mcp", "remove", "broken"], ie);
      assert(missing.exitCode === 1 && missing.stderr.includes('No global MCP server named "broken"'), missing.stderr);
    });

    await isolated("#20381 HTTPS, SSH and prefixed SCP share one package identity", async (ie) => {
      const aliases = [https, "ssh://git@forge.example/org/pkg", "git:" + scp];
      let checkout: string | undefined;
      for (const [index, source] of aliases.entries()) {
        offlineGit(ie, source.replace(/^git:/, ""), fixture.bareDir);
        const result = await runMito(bin, ["install", source], ie);
        assert(result.exitCode === 0, result.stdout + result.stderr);
        checkout ??= singleCheckout(ie);
        deepStrictEqual(singleCheckout(ie), checkout);
        const alias = aliases[(index + 1) % aliases.length];
        const removed = await runMito(bin, ["remove", alias], ie);
        assert(removed.exitCode === 0 && !existsSync(checkout), removed.stdout + removed.stderr);
      }
    });

    for (const [id, check] of [
      [21580, 'typeof models.clampThinkingLevel === "function"'],
      [21581, 'legacy === models'],
    ] as const) {
      await isolated(`#${id} pi-ai/models is available through the extension loader`, async (ie) => {
        const ext = join(ie.root, "models-module.ts");
        writeText(ext, `
          import * as models from "@earendil-works/pi-ai/models";
          ${id === 21581 ? 'import * as legacy from "@mariozechner/pi-ai/models";' : ""}
          export default pi => pi.on("before_agent_start", event => {
            if (!(${check})) throw new Error("Unexpected models module");
            return { systemPrompt: event.systemPrompt + "\\nMODELS_MODULE_OK" };
          });
        `);
        const { req, res } = await runMitoPrompt(bin, ie, server, ["-e", ext], "inspect models");
        assert(allSystemText(req).includes("MODELS_MODULE_OK"), res.stderr);
      });
    }

    await isolated("#21745 an npm manifest keeps its prompt when the skills field is invalid", async (ie) => {
      const pkg = join(ie.agentDir, "npm", "node_modules", "bad-package");
      writeText(join(pkg, "package.json"), JSON.stringify({
        name: "bad-package", version: "1.0.0", pi: { skills: "./skills", prompts: ["./prompts"] },
      }));
      writeText(join(pkg, "skills", "bad", "SKILL.md"), skillText("bad", "Must not load"));
      writeText(join(pkg, "prompts", "valid.md"), "VALID_NPM_PROMPT");
      setSettings(ie, { packages: ["npm:bad-package"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "/valid");
      deepStrictEqual(allUserText(req), "VALID_NPM_PROMPT");
      assert(!allSystemText(req).includes("<name>bad</name>"), allSystemText(req));
    });

    await isolated("#21766 a symlinked extension imports its dependency from the pnpm store", async (ie) => {
      const modules = join(ie.cwd, "node_modules");
      const store = join(modules, ".pnpm", "@test+ext@1.0.0", "node_modules", "@test");
      writeText(join(store, "ext", "package.json"), JSON.stringify({ name: "@test/ext", dependencies: { "@test/dep": "1.0.0" } }));
      writeText(join(store, "dep", "package.json"), JSON.stringify({ name: "@test/dep", main: "index.js" }));
      writeText(join(store, "dep", "index.js"), "export const value = 42;");
      writeText(join(store, "ext", "index.ts"), `
        import { value } from "@test/dep";
        export default pi => pi.on("before_agent_start", event => ({
          systemPrompt: event.systemPrompt + "\\nPNPM_DEP:" + value,
        }));
      `);
      const scope = join(modules, "@test");
      mkdirSync(scope, { recursive: true });
      symlinkSync(join(store, "ext"), join(scope, "ext"), "dir");
      const { req, res } = await runMitoPrompt(bin, ie, server, ["-e", join(scope, "ext", "index.ts")], "load pnpm extension");
      assert(allSystemText(req).includes("PNPM_DEP:42"), res.stderr);
    });

    await isolated("#21774 a failed extension factory rolls back runtime state and disables its API", async (ie) => {
      const working = join(ie.root, "working.js");
      const failing = join(ie.root, "failing.js");
      writeText(join(ie.root, "probe.js"), "export const probe = { eventCalls: 0 };");
      writeText(failing, `
        import { probe } from "./probe.js";
        export default pi => {
          probe.failedApi = pi;
          pi.events.on("factory-failure", () => probe.eventCalls++);
          pi.registerFlag("failed-flag", { type: "boolean", default: true });
          probe.flagDuringLoad = pi.getFlag("failed-flag");
          pi.unregisterProvider("working-provider");
          pi.registerProvider("failed-provider", { models: [{ id: "model" }] });
          throw new Error("factory failed");
        };
      `);
      writeText(working, `
        import { probe } from "./probe.js";
        export default pi => {
          pi.registerProvider("working-provider", { models: [{ id: "model" }] });
          pi.registerCommand("inspect-rollback", {
            description: "Inspect rolled-back factory state",
            handler(_, ctx) {
              pi.events.emit("factory-failure");
              let error;
              try {
                probe.failedApi.registerFlag("late-flag", { type: "boolean", default: true });
              } catch (err) {
                error = err.message;
              }
              ctx.ui.notify(JSON.stringify({
                flagDuringLoad: probe.flagDuringLoad, eventCalls: probe.eventCalls, error,
                flagRolledBack: pi.getFlag("failed-flag") === undefined,
                workingProvider: !!ctx.modelRegistry.find("working-provider", "model"),
                failedProvider: !!ctx.modelRegistry.find("failed-provider", "model"),
              }), "info");
            },
          });
        };
      `);
      const result = await runMito(bin, ["-p", "--no-session", "-e", working, "-e", failing, "/inspect-rollback"], ie);
      assert(result.exitCode === 0 && result.stderr.includes("factory failed"), result.stdout + result.stderr);
      deepStrictEqual(JSON.parse(result.stdout.trim()), {
        flagDuringLoad: true, eventCalls: 0,
        error: `Extension "${failing}" failed to load and its API is no longer active.`,
        flagRolledBack: true, workingProvider: true, failedProvider: false,
      });
    });

    await isolated("#21782 extension commands stream through both model registry methods", async (ie) => {
      const provider = join(ie.root, "provider.js");
      const consumer = join(ie.root, "consumer.js");
      writeText(provider, `
        export default pi => pi.registerProvider("extension-provider", {
          api: "issue-8964-extension-api",
          baseUrl: ${JSON.stringify(server.baseUrl)},
          apiKey: "extension-key",
          models: [{ id: "mock-model", name: "Mock Model" }],
          streamSimple(_model, _context, options) {
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: "text_delta", delta: "custom " };
                yield { type: "text_delta", delta: "provider response" };
              },
              async result() {
                return { stopReason: "stop", content: [{ type: "text", text: "custom provider response" }],
                  seenApiKey: options?.apiKey };
              },
            };
          },
        });
      `);
      writeText(consumer, `
        export default pi => pi.registerCommand("stream-custom", {
          description: "Stream from the extension model registry",
          async handler(method, ctx) {
            const model = ctx.modelRegistry.find("extension-provider", "mock-model");
            const stream = ctx.modelRegistry[method](model, {
              messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
            });
            let text = "";
            for await (const event of stream) {
              if (event.type === "text_delta") text += event.delta;
            }
            ctx.ui.notify(JSON.stringify({ text, result: await stream.result() }), "info");
          },
        });
      `);
      server.reset("unexpected");
      for (const method of ["stream", "streamSimple"]) {
        const run = await runMito(bin, ["-p", "--no-session", "-e", provider, "-e", consumer, `/stream-custom ${method}`], ie);
        assert(run.exitCode === 0, run.stdout + run.stderr);
        deepStrictEqual(JSON.parse(run.stdout.trim()), {
          text: "custom provider response",
          result: {
            stopReason: "stop", content: [{ type: "text", text: "custom provider response" }],
            seenApiKey: "extension-key",
          },
        });
      }
      deepStrictEqual(server.requests, []);
    });

    await isolated("#21800 Bun and the extension peer shims load on demand", async (ie) => {
      const wrapper = join(ie.root, "bun");
      const starts = join(ie.root, "bun-starts");
      writeExecutable(wrapper, `#!/bin/sh
printf '%s\\n' start >> "$BUN_STARTS"
exec "$REAL_BUN" "$@"
`);
      Object.assign(ie.env, { PI_BUN_BIN: wrapper, BUN_STARTS: starts, REAL_BUN: process.execPath });
      await runMitoPrompt(bin, ie, server, ["--no-extensions"], "without extensions");
      assert(!existsSync(starts), "Bun started with no extensions");
      const ext = join(ie.root, "lazy-peer.ts");
      writeText(ext, `
        import { Type } from "typebox";
        export default pi => pi.registerTool({
          name: "lazy_peer", label: "Lazy peer", description: "Verify the lazy loader",
          parameters: Type.Object({}), execute: async () => ({ content: [] }),
        });
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["--no-extensions", "-e", ext], "with an extension");
      assertTools(req, ["lazy_peer"]);
      deepStrictEqual(readFileSync(starts, "utf8"), "start\n");
    });

    await isolated("[#20008] MCP stdio add and replace preserve command arguments", async (ie) => {
      const config = join(ie.agentDir, "mcp.json");
      const separator = await runMito(bin, [
        "mcp", "add", "--env", "LEVEL=debug", "--env", "FILTER=x=y",
        "files", "--", "node", "server.js", "--root", "path with spaces",
      ], ie);
      assert(separator.exitCode === 0 && separator.stdout.includes('Added global MCP server "files"'),
        separator.stdout + separator.stderr);
      deepStrictEqual(readSettings(config), {
        mcpServers: {
          files: { command: "node", args: ["server.js", "--root", "path with spaces"], env: { LEVEL: "debug", FILTER: "x=y" } },
        },
      });

      const implicit = await runMito(bin, ["mcp", "add", "files", "node", "replacement.js", "--port", "1"], ie);
      assert(implicit.exitCode === 0 && implicit.stdout.includes('Replaced global MCP server "files"'),
        implicit.stdout + implicit.stderr);
      deepStrictEqual(readSettings(config), {
        mcpServers: { files: { command: "node", args: ["replacement.js", "--port", "1"] } },
      });
    });

    await isolated("[#20009] MCP HTTP add preserves the config and persists OAuth options", async (ie) => {
      const config = join(ie.agentDir, "mcp.json");
      const fixture = { command: "node", args: ["fixture.js"], enabled: false };
      const metadata = { owner: "docs" };
      writeText(config, JSON.stringify({ mcpServers: { fixture }, metadata }));
      const docsUrl = "https://docs.example/mcp";
      const added = await runMito(bin, [
        "mcp", "add", "docs", "--url", docsUrl, "--bearer-token-env-var", "DOCS_TOKEN",
        "--header", "X-Team=core", "--exposure", "direct", "--description", "Product docs",
      ], ie);
      const output = added.stdout + added.stderr;
      assert(added.exitCode === 0 && !output.includes("mcp login"), output);
      const docs = {
        url: docsUrl, headers: { "X-Team": "core", Authorization: "Bearer ${DOCS_TOKEN}" },
        exposure: "direct", description: "Product docs",
      };
      deepStrictEqual(readSettings(config), { mcpServers: { fixture, docs }, metadata });

      const authUrl = "https://auth.example/mcp";
      const auth = await runMito(bin, [
        "mcp", "add", "auth", "--url", authUrl,
        "--oauth-client-id", "docs-client", "--oauth-client-name", "Documentation Client",
      ], ie);
      assert(auth.exitCode === 0 && auth.stdout.includes("If it requires sign-in: pi mcp login auth"),
        auth.stdout + auth.stderr);
      const dynamicUrl = "https://dynamic.example/mcp";
      const dynamic = await runMito(bin, [
        "mcp", "add", "dynamic", "--url", dynamicUrl, "--oauth-client-registration", "dcr",
      ], ie);
      assert(dynamic.exitCode === 0, dynamic.stdout + dynamic.stderr);
      deepStrictEqual(readSettings(config), {
        mcpServers: {
          fixture, docs,
          auth: { url: authUrl, oauth: { clientId: "docs-client", clientName: "Documentation Client" } },
          dynamic: { url: dynamicUrl, oauth: { clientRegistration: "dcr" } },
        },
        metadata,
      });
    });

    await isolated("[#20011] MCP project add and remove require project scope", async (ie) => {
      const global = join(ie.agentDir, "mcp.json");
      const project = join(ie.cwd, ".pi", "mcp.json");
      const globalConfig = { mcpServers: { keep: { command: "node", args: ["keep.js"] } } };
      writeText(global, JSON.stringify(globalConfig));
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: false }));
      const added = await runMito(bin, ["mcp", "add", "-l", "local", "--", "node", "server.js"], ie);
      assert(added.exitCode === 0 && added.stdout.includes("The project is not trusted"),
        added.stdout + added.stderr);
      const projectConfig = { mcpServers: { local: { command: "node", args: ["server.js"] } } };
      deepStrictEqual(readSettings(project), projectConfig);

      const wrongScope = await runMito(bin, ["mcp", "remove", "local"], ie);
      assert(wrongScope.exitCode === 1 && wrongScope.stderr.includes(`It is defined in ${project}; use --local.`),
        wrongScope.stderr);
      deepStrictEqual(readSettings(project), projectConfig);
      const removed = await runMito(bin, ["mcp", "remove", "local", "--local"], ie);
      assert(removed.exitCode === 0 && removed.stdout.includes('Removed project MCP server "local"'),
        removed.stdout + removed.stderr);
      deepStrictEqual(readSettings(project), { mcpServers: {} });
      deepStrictEqual(readSettings(global), globalConfig);
    });

    await isolated("[#20012] MCP global remove preserves the remaining entries in order", async (ie) => {
      const path = join(ie.agentDir, "mcp.json");
      const fixture = { command: "node", args: ["fixture.js"] };
      const broken = { command: "unused" };
      const parked = { ...fixture, enabled: false };
      const bad = { args: ["no command"] };
      writeText(path, JSON.stringify({ mcpServers: { fixture, broken, parked, bad } }));

      const removed = await runMito(bin, ["mcp", "remove", "broken"], ie);
      assert(removed.exitCode === 0, removed.stdout + removed.stderr);
      const remaining = { fixture, parked, bad };
      deepStrictEqual(readSettings(path), { mcpServers: remaining });
      deepStrictEqual(Object.keys(readSettings(path).mcpServers as object), ["fixture", "parked", "bad"]);

      const missing = await runMito(bin, ["mcp", "remove", "broken"], ie);
      assert(missing.exitCode === 1 && missing.stderr.includes('No global MCP server named "broken"'), missing.stderr);
      deepStrictEqual(readSettings(path), { mcpServers: remaining });
    });

    await isolated("[#20381] prefixed SCP, HTTPS and SSH update one Git package identity", async (ie) => {
      const aliases = ["git:" + scp, https, "ssh://git@forge.example/org/pkg"];
      const repo = gitd.createRepo("canonical-identity", { version: "initial" });
      const log = offlineGit(ie, scp, repo.bareDir);
      const installed = await runMito(bin, ["install", aliases[0]], ie);
      assert(installed.exitCode === 0, installed.stdout + installed.stderr);
      const checkout = singleCheckout(ie);
      deepStrictEqual(checkout, join(ie.agentDir, "packages", "git", "git_forge.example_org_pkg"));
      for (const alias of aliases.slice(1)) {
        const head = gitd.commitFiles(repo.seedDir, { version: alias }, `Advance for ${alias}`);
        const updated = await runMito(bin, ["update", alias], ie);
        assert(updated.exitCode === 0 && updated.stdout.includes("Updated 1 package"),
          updated.stdout + updated.stderr);
        deepStrictEqual(singleCheckout(ie), checkout);
        deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), head);
        deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, [aliases[0]]);
      }
      deepStrictEqual(log().match(/^clone /gm), ["clone "]);
      const removed = await runMito(bin, ["remove", aliases[2]], ie);
      assert(removed.exitCode === 0 && !existsSync(checkout), removed.stdout + removed.stderr);
    });

    await isolated("[#21745] invalid manifest skills leave a valid prompt available", async (ie) => {
      const pkg = join(ie.agentDir, "npm", "node_modules", "mixed-manifest");
      const skill = join(pkg, "skills", "broken", "SKILL.md");
      const prompt = join(pkg, "prompts", "valid.md");
      const manifest = join(pkg, "package.json");
      writeText(skill, skillText("broken", "MIXED_MANIFEST_SKILL"));
      writeText(prompt, "MIXED_MANIFEST_PROMPT");
      setSettings(ie, { packages: ["npm:mixed-manifest"] });

      for (const skills of [["./skills"], "./skills"]) {
        writeText(manifest, JSON.stringify({ name: "mixed-manifest", version: "1.0.0", pi: {
          skills, prompts: ["./prompts"],
        } }));
        const { req } = await runMitoPrompt(bin, ie, server, [], "/valid");
        deepStrictEqual(allUserText(req), "MIXED_MANIFEST_PROMPT");
        deepStrictEqual(allSystemText(req).includes("MIXED_MANIFEST_SKILL"), Array.isArray(skills));
      }
    });

    await isolated("[#21774] failed extension factories roll back registrations and revoke their API", async (ie) => {
      const working = join(ie.root, "working.js");
      const failing = join(ie.root, "failing.js");
      writeText(join(ie.root, "state.js"), "export const snapshot = { calls: 0 };");
      writeText(working, `
        import { snapshot } from "./state.js";
        export default pi => {
          pi.registerProvider("keep-provider", { models: [{ id: "test-model" }] });
          pi.registerCommand("inspect-failure", {
            handler(_, ctx) {
              pi.events.emit("factory-failure");
              let lateError;
              try {
                snapshot.api.registerFlag("late-flag", { type: "boolean", default: true });
              } catch (error) {
                lateError = error.message;
              }
              ctx.ui.notify(JSON.stringify({
                flagDuringLoad: snapshot.flag,
                leakedFlag: pi.getFlag("failed-flag") !== undefined,
                lateError,
                calls: snapshot.calls,
                keptProvider: !!ctx.modelRegistry.find("keep-provider", "test-model"),
                leakedProvider: !!ctx.modelRegistry.find("discard-provider", "test-model"),
              }), "info");
            },
          });
        };
      `);
      writeText(failing, `
        import { snapshot } from "./state.js";
        export default pi => {
          snapshot.api = pi;
          pi.events.on("factory-failure", () => snapshot.calls++);
          pi.registerFlag("failed-flag", { type: "boolean", default: true });
          snapshot.flag = pi.getFlag("failed-flag");
          pi.unregisterProvider("keep-provider");
          pi.registerProvider("discard-provider", { models: [{ id: "test-model" }] });
          throw new Error("factory failed");
        };
      `);
      const result = await runMito(bin, ["-p", "--no-session", "-e", working, "-e", failing, "/inspect-failure"], ie);
      assert(result.exitCode === 0 && result.stderr.includes("factory failed"), result.stdout + result.stderr);
      deepStrictEqual(JSON.parse(result.stdout.trim()), {
        flagDuringLoad: true,
        leakedFlag: false,
        lateError: `Extension "${failing}" failed to load and its API is no longer active.`,
        calls: 0,
        keptProvider: true,
        leakedProvider: false,
      });
    });

    await isolated("#21567 message_end replacement normalizes null content in the persisted session", async (ie) => {
      const ext = join(ie.root, "replace-message.ts");
      const session = join(ie.root, "message-replacement.jsonl");
      writeText(ext, `
        export default pi => pi.on("message_end", event => {
          if (event.message.role === "assistant") {
            return { message: { ...event.message, content: null } };
          }
        });
      `);
      server.reset("TEXT_BEFORE_REPLACEMENT");
      const run = await runMito(bin, ["--mode", "json", "--session", session, "-e", ext, "hello"], ie);
      assert(run.exitCode === 0, run.stdout + run.stderr);
      assert(server.requests.length === 1, "expected one provider request");
      const assistants = readJsonLines(session)
        .filter(entry => entry.type === "message")
        .map(entry => entry.message as Record<string, unknown>)
        .filter(message => message.role === "assistant");
      assert(assistants.length === 1, JSON.stringify(assistants));
      deepStrictEqual(assistants[0].content, []);
    });

    await isolated("TUI message_end replacement changes the stored turn", async (ie) => {
      const ext = join(ie.root, "replace-tui-message.ts");
      writeText(ext, `
        let replaced = false;
        export default pi => pi.on("message_end", (event, ctx) => {
          if (event.message.role !== "assistant" || replaced) return;
          replaced = true;
          ctx.ui.notify("TUI replacement recorded", "info");
          return { message: { ...event.message, content: [{ type: "text", text: "REPLACED_TUI_TURN" }] } };
        });
      `);
      server.reset("TUI_FOLLOWUP_DONE", (_req, index) => index === 0 ? { text: "ORIGINAL_TUI_TURN" } : undefined);
      await runTui(bin, ie, ["-e", ext], async tty => {
        tty.write("First turn\r");
        await tty.waitFor("TUI replacement recorded");
        tty.write("Second turn\r");
        await tty.waitFor("TUI_FOLLOWUP_DONE");
      });
      assert(server.requests.length === 2, "expected two provider requests");
      const previous = server.requests[1].messages.find(message => message.role === "assistant");
      assert(msgContentText(previous) === "REPLACED_TUI_TURN", JSON.stringify(previous));
    });

    await isolated("MCP prompts and resource updates on a live stdio connection", async (ie) => {
      const script = join(ie.root, "mcp-stdio.ts");
      const trace = join(ie.root, "mcp-trace");
      writeText(script, `
        import { appendFileSync } from "node:fs";
        import { createInterface } from "node:readline";
        const trace = process.argv[2];
        let subscribed = false;
        for await (const line of createInterface({ input: process.stdin })) {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) continue;
          appendFileSync(trace, method + "\\n");
          let result;
          switch (method) {
            case "initialize":
              result = { protocolVersion: "2025-06-18", capabilities: { prompts: {}, resources: { subscribe: true } } };
              break;
            case "prompts/list":
              result = { prompts: [{ name: "welcome" }] };
              break;
            case "prompts/get":
              if (params.name !== "welcome") throw Error(params.name);
              result = { messages: [{ role: "user", content: { type: "text", text: "Welcome " + params.arguments.who } }] };
              break;
            case "resources/subscribe":
              if (params.uri !== "docs://welcome") throw Error(params.uri);
              subscribed = true;
              result = {};
              break;
            case "resources/unsubscribe":
              if (!subscribed || params.uri !== "docs://welcome") throw Error("missing subscription");
              subscribed = false;
              result = {};
              break;
            default:
              throw Error(method);
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
          if (method === "resources/subscribe") {
            console.log(JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params }));
          }
        }
      `);
      writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({
        mcpServers: { docs: { command: process.execPath, args: [script, trace], exposure: "direct" } },
      }));
      const calls = [
        { name: "mcp_list_prompts", args: { server: "docs" } },
        { name: "mcp_get_prompt", args: { server: "docs", name: "welcome", arguments: { who: "Mito" } } },
        { name: "mcp_subscribe_resource", args: { server: "docs", uri: "docs://welcome" } },
        { name: "mcp_poll_resource_updates", args: { server: "docs" } },
        { name: "mcp_unsubscribe_resource", args: { server: "docs", uri: "docs://welcome" } },
      ];
      server.reset("done", (_req, index) => calls[index]
        ? { toolCall: { ...calls[index], id: `mcp_${index}` } }
        : { text: "done" });
      const run = await runMito(bin, ["-p", "--no-session", "--approve", "use MCP prompts and updates"], ie);
      assert(run.exitCode === 0 && server.requests.length === calls.length + 1, run.stdout + run.stderr);
      assertTools(server.requests[0], calls.map(call => call.name));
      const final = server.requests.at(-1)!;
      const results = calls.map((_, index) =>
        msgContentText(final.messages.find(msg => msg.role === "tool" && msg.tool_call_id === `mcp_${index}`)));
      assert(results[0].includes('"name":"welcome"'), results[0]);
      assert(results[1].includes("Welcome Mito"), results[1]);
      deepStrictEqual(JSON.parse(results[2]), {});
      deepStrictEqual(JSON.parse(results[3]), { updated: ["docs://welcome"] });
      deepStrictEqual(JSON.parse(results[4]), {});
      deepStrictEqual(readFileSync(trace, "utf8").trim().split("\n"), [
        "initialize", "prompts/list", "prompts/get", "resources/subscribe", "resources/unsubscribe",
      ]);
    });

    await isolated("MCP pinned HTTP discovery and codemode resource tools", async (ie) => {
      const wire: Array<{ method: string; protocol: string | null; params: Record<string, unknown> }> = [];
      const mcp = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const { id, method, params } = await req.json();
          wire.push({ method, protocol: req.headers.get("mcp-protocol-version"), params });
          const results: Record<string, unknown> = {
            "server/discover": { supportedVersions: ["2026-07-28"], capabilities: { resources: {} } },
            "resources/list": { resultType: "complete", resources: [{ uri: "docs://intro", name: "intro" }] },
            "resources/templates/list": { resultType: "complete", resourceTemplates: [{ uriTemplate: "docs://{id}", name: "page" }] },
            "resources/read": { resultType: "complete", contents: [{ uri: params.uri, text: "Hello from pinned MCP" }] },
          };
          return Response.json(results[method] === undefined
            ? { jsonrpc: "2.0", id, error: { code: -32601, message: method } }
            : { jsonrpc: "2.0", id, result: results[method] });
        },
      });
      try {
        writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({
          mcpServers: { docs: { url: `http://127.0.0.1:${mcp.port}/mcp`, protocol: "2026-07-28", exposure: "codemode" } },
        }));
        const code = `
          const { resources } = await tools.list_mcp_resources({ server: "docs" });
          const { resourceTemplates } = await tools.list_mcp_resource_templates({ server: "docs" });
          const { contents } = await tools.read_mcp_resource({ server: "docs", uri: resources[0].uri });
          return [resources[0].uri, resourceTemplates[0].uriTemplate, contents[0].text];
        `;
        server.reset("done", (_req, index) => index === 0
          ? { toolCall: { id: "resource_round", name: "codemode", args: { code } } }
          : { text: "done" });
        const run = await runMito(bin, ["-p", "--no-session", "--approve", "--tools", "codemode", "read MCP resources"], ie);
        assert(run.exitCode === 0 && server.requests.length === 2, run.stdout + run.stderr);
        deepStrictEqual(toolNames(server.requests[0]), ["codemode"]);
        const result = msgContentText(server.requests[1].messages.find(msg => msg.tool_call_id === "resource_round"));
        assert(result.includes("docs://intro") && result.includes("docs://{id}") && result.includes("Hello from pinned MCP"), result);
        deepStrictEqual(wire.map(req => req.method), ["server/discover", "resources/list", "resources/templates/list", "resources/read"]);
        assert(wire.every(req => req.protocol === "2026-07-28"), JSON.stringify(wire));
        assert(wire[3].params.uri === "docs://intro", JSON.stringify(wire[3]));
      } finally {
        mcp.stop(true);
      }
    });

    for (const [title, source, transport, pinned] of [
      ["[#20374] an unprefixed HTTPS URL installs a Git package", https, https, false],
      ["[#20375] an unprefixed SSH URL preserves its transport", "ssh://git@forge.example/org/pkg", "ssh://git@forge.example/org/pkg", false],
      ["[#20376] Git-prefixed SCP shorthand preserves its transport", `git:${scp}`, scp, false],
      ["[#20377] Git-prefixed host and path resolve over HTTPS", "git:forge.example/org/pkg", https, false],
      ["[#20378] a ref on Git-prefixed SCP shorthand selects the pinned revision", `git:${scp}@v1`, scp, true],
    ] as const) {
      await isolated(title, async (ie) => {
        // Only the expected transport is rewritten, so an incorrect URL cannot reach the network.
        offlineGit(ie, transport, fixture.bareDir);
        const install = await runMito(bin, ["install", source], ie);
        assert(install.exitCode === 0, install.stderr);
        const checkout = singleCheckout(ie);
        deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), pinned ? fixture.initialSha : second);
        deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, [source]);
      });
    }

    for (const [title, source] of [
      ["[#20379] unprefixed SCP shorthand loads a local package", scp],
      ["[#20380] unprefixed host and path load a local package", "forge.example/org/pkg"],
    ] as const) {
      await isolated(title, async (ie) => {
        const trace = offlineGit(ie, https, fixture.bareDir);
        writeText(join(ie.cwd, source, "extensions", "index.js"),
          makeExtToolCode("local_shorthand", "Tool from a local package"));
        const install = await runMito(bin, ["install", source], ie);
        assert(install.exitCode === 0, install.stderr);
        const { req } = await runMitoPrompt(bin, ie, server, [], "Find the local package tool");
        assertTools(req, ["local_shorthand"]);
        assert(!trace().includes("clone "), trace());
      });
    }

    for (const [title, prompt, behavior, repo, shouldExec] of [
      ["[#19811] steering skips the Git diff", "what changes did I make?", "steer", "dirty", false],
      ["[#19812] idle input about changes includes the Git diff", "review my changes", undefined, "dirty", true],
      ["[#19813] queued follow-up input includes the Git diff", "show me the diff", "followUp", "dirty", true],
      ["[#19814] unrelated input skips the Git diff", "explain this function", undefined, "dirty", false],
      ["[#19815] an empty Git diff preserves the original input", "any changes?", undefined, "clean", true],
      ["[#19816] a failing Git diff preserves the original input", "show modified files", undefined, "missing", true],
    ] as const) {
      await isolated(title, async (ie) => {
        const ext = join(ie.root, "input-transform.js");
        writeText(ext, inputTransformExtensionSrc());
        if (repo !== "missing") {
          runGit(["init", "-b", "main"], ie.cwd);
          writeText(join(ie.cwd, "src/index.ts"), "export const a = 1;\n");
          runGit(["add", "-A"], ie.cwd);
          runGit(["commit", "-m", "initial"], ie.cwd);
        }
        if (repo === "dirty") writeText(join(ie.cwd, "src/index.ts"), "export const a = 2;\n");
        const diff = repo === "dirty" ? runGit(["diff", "--stat"], ie.cwd) : "";
        const trace = offlineGit(ie, https, fixture.bareDir);
        const transformed = shouldExec && diff
          ? `${prompt}\n\nCurrent uncommitted changes:\n\`\`\`\n${diff}\n\`\`\``
          : prompt;

        if (behavior) {
          const gate = Promise.withResolvers<void>();
          server.reset("done", (_req, index) => index === 0 ? { text: "initial answer", hold: gate.promise } : undefined);
          const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
          try {
            rpc.send({ id: "start", type: "prompt", message: "Begin the review" });
            const initial = await rpc.waitForResponse("start", 30_000);
            assert(initial.success === true, JSON.stringify(initial));
            await rpc.waitFor(ev => ev.type === "agent_start", "original run started", 30_000);
            rpc.send({ id: "queued", type: "prompt", message: prompt, streamingBehavior: behavior });
            const queued = await rpc.waitForResponse("queued", 30_000);
            assert(queued.success === true, JSON.stringify(queued));
            deepStrictEqual(queued.data, { disposition: "queued" });
            gate.resolve();
            const settled = await rpc.waitFor(ev => ev.type === "agent_settled", "queued input settled", 30_000);
            assert(settled.aborted === false, JSON.stringify(settled));
            deepStrictEqual(server.requests.map(allUserText), ["Begin the review", `Begin the review\n${transformed}`]);
          } finally {
            gate.resolve();
            assert(await rpc.close() === 0, rpc.stderr);
          }
        } else {
          const { req } = await runMitoPrompt(bin, ie, server, ["-e", ext], prompt);
          deepStrictEqual(allUserText(req), transformed);
        }
        deepStrictEqual(trace(), shouldExec ? "diff --stat\n" : "");
        const inputs = readFileSync(join(ie.cwd, "input.log"), "utf8").trimEnd().split("\n");
        deepStrictEqual(inputs, behavior
          ? ["Begin the review|rpc|none", `${prompt}|rpc|${behavior}`]
          : [`${prompt}|interactive|none`]);
      });
    }

    await isolated("[#21488] commands share live system prompt options", async (ie) => {
      const ext = join(ie.root, "inspect-options.js");
      writeText(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          pi.setActiveTools(["read"]);
          let first;
          pi.registerCommand("inspect-options", {
            description: "Inspect live system prompt options",
            handler(_, ctx) {
              const options = ctx.getSystemPromptOptions();
              first ??= options;
              appendFileSync("options.jsonl", JSON.stringify({
                same: first === options, cwd: options.cwd, tools: options.selectedTools,
              }) + "\\n");
              options.selectedTools.push("mutated_tool");
            },
          });
        };
      `);
      await runExtensionCommands(ie, ext, "/inspect-options", "/inspect-options");
      const seen = readJsonLines(join(ie.cwd, "options.jsonl"));
      deepStrictEqual(seen, [
        { same: true, cwd: ie.cwd, tools: ["read"] },
        { same: true, cwd: ie.cwd, tools: ["read", "mutated_tool"] },
      ]);
    });

    await isolated("[#20592] toggling plan mode preserves and restores a custom active tool", async (ie) => {
      const ext = join(ie.root, "plan.js");
      writeText(ext, `import { appendFileSync } from "node:fs";\n` +
        makeExtToolCode("echo_tool", "A tool that stays available while planning", `
          const normal = ["read", "bash", "edit", "write", "echo_tool"];
          const plan = ["read", "bash", "grep", "find", "ls", "questionnaire"];
          let previous;
          pi.on("session_start", () => pi.setActiveTools(normal));
          pi.registerCommand("plan", {
            description: "Toggle plan mode",
            handler() {
              if (previous) {
                pi.setActiveTools(previous);
                previous = undefined;
              } else {
                previous = pi.getActiveTools();
                const retained = previous.filter(name => name !== "edit" && name !== "write");
                pi.setActiveTools([...new Set([...retained, ...plan])]);
              }
              appendFileSync("active-tools.jsonl", JSON.stringify({ tools: pi.getActiveTools() }) + "\\n");
            },
          });
        `));
      await runExtensionCommands(ie, ext, "/plan", "/plan");
      deepStrictEqual(readJsonLines(join(ie.cwd, "active-tools.jsonl")), [
        { tools: ["read", "bash", "echo_tool", "grep", "find", "ls", "questionnaire"] },
        { tools: ["read", "bash", "edit", "write", "echo_tool"] },
      ]);
    });

    await isolated("[#19532] pi.exec truncates all output at a zero byte cap", async (ie) => {
      const ext = join(ie.root, "bounded-exec.js");
      writeText(ext, `
        import { constants } from "node:buffer";
        import { deepStrictEqual, ok, rejects } from "node:assert/strict";
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("check-exec", {
          description: "Exercise pi.exec with a combined limit",
          async handler() {
            for (const maxBuffer of [-1, 0.5, NaN, Infinity, -Infinity, constants.MAX_STRING_LENGTH + 1]) {
              await rejects(() => pi.exec("missing-pi-exec-command", [], { maxBuffer }), RangeError);
            }
            const exec = (script, maxBuffer) => pi.exec("sh", ["-c", script], { maxBuffer });
            for (const maxBuffer of [0, constants.MAX_STRING_LENGTH]) {
              deepStrictEqual(await exec("exit 0", maxBuffer), {
                stdout: "", stderr: "", code: 0, killed: false, truncated: false,
              });
            }
            const zero = await exec("printf x", 0);
            deepStrictEqual(zero, {
              stdout: "", stderr: "", code: zero.code, killed: true, truncated: true,
            });
            ok(zero.code !== 0);

            const limited = await exec("printf abc; printf DEF >&2", 5);
            deepStrictEqual(Buffer.byteLength(limited.stdout) + Buffer.byteLength(limited.stderr), 5);
            ok(limited.killed && limited.truncated && limited.code !== 0);
            writeFileSync("exec-passed", "bounded");
          },
        });
      `);
      await runExtensionCommands(ie, ext, "/check-exec");
      assert(readFileSync(join(ie.cwd, "exec-passed"), "utf8") === "bounded", "Missing pi.exec result");
    });

    await isolated("[#21580] extensions import clampThinkingLevel from pi-ai/models", async (ie) => {
      const ext = join(ie.root, "models.ts");
      writeText(ext, `
        import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("clamp", {
          description: "Clamp requested thinking levels",
          handler() {
            const model = { reasoning: true, thinkingLevelMap: { medium: null, xhigh: "xhigh", max: "max" } };
            const output = [
              clampThinkingLevel({ reasoning: false }, "xhigh"),
              clampThinkingLevel(model, "medium"),
              clampThinkingLevel(model, "max"),
              clampThinkingLevel({ reasoning: true }, "xhigh"),
            ];
            writeFileSync("thinking.json", JSON.stringify(output));
          },
        });
      `);
      await runExtensionCommands(ie, ext, "/clamp");
      deepStrictEqual(JSON.parse(readFileSync(join(ie.cwd, "thinking.json"), "utf8")), ["off", "high", "max", "high"]);
    });

    await isolated("[#21581] both scopes resolve the same pi-ai/models module", async (ie) => {
      const ext = join(ie.root, "model-scopes.ts");
      writeText(ext, `
        import * as modern from "@earendil-works/pi-ai/models";
        import * as legacy from "@mariozechner/pi-ai/models";
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("model-scopes", {
          description: "Compare resolved module namespaces",
          handler() { writeFileSync("same-module", String(modern === legacy)); },
        });
      `);
      await runExtensionCommands(ie, ext, "/model-scopes");
      assert(readFileSync(join(ie.cwd, "same-module"), "utf8") === "true", "Expected identical module namespaces");
    });

    await isolated("a throwing pi.events listener reports through the TUI", async (ie) => {
      const ext = join(ie.root, "bus-error.js");
      const consoleErrors = join(ie.cwd, "console-errors");
      writeText(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          console.error = (...args) => appendFileSync(${JSON.stringify(consoleErrors)}, args.join(" ") + "\\n");
          pi.events.on("test:boom", () => { throw new Error("handler failed"); });
          pi.registerCommand("boom", {
            description: "Emit an event with a throwing listener",
            handler() { pi.events.emit("test:boom"); },
          });
        };
      `);
      server.reset("unexpected");
      await runTui(bin, ie, ["-e", ext], async (tty) => {
        tty.write("/boom\r");
        await tty.waitFor(`Extension "${ext}" error: handler failed`);
      });
      assert(!existsSync(consoleErrors), "The bus error was printed via console.error");
      deepStrictEqual(server.requests, []);
    });

    await isolated("extension-owned bus listeners are replaced on each live reload", async (ie) => {
      const ext = join(ie.root, "bus-reload.js");
      const trace = join(ie.cwd, "bus-trace");
      writeText(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          const note = text => appendFileSync(${JSON.stringify(trace)}, text + "\\n");
          pi.events.on("reload:probe", () => note("listener"));
          pi.on("session_start", () => note("start"));
          pi.on("session_shutdown", () => note("shutdown"));
          pi.registerCommand("probe-bus", {
            description: "Probe active bus listeners",
            handler(_args, ctx) {
              pi.events.emit("reload:probe");
              ctx.ui.notify("Bus probe complete");
            },
          });
        };
      `);
      const readTrace = () => existsSync(trace) ? readFileSync(trace, "utf8") : "";
      await runTui(bin, ie, ["-e", ext], async (tty) => {
        let expected = "";
        for (let round = 0; round < 3; round++) {
          expected += round ? "shutdown\nstart\n" : "start\n";
          await tty.waitFor(expected, readTrace);
          tty.write("/probe-bus\r");
          expected += "listener\n";
          await tty.waitFor(expected, readTrace);
          deepStrictEqual(readTrace(), expected);
          if (round < 2) tty.write("/reload\r");
        }
      });
      deepStrictEqual(readTrace(), "start\nlistener\nshutdown\n".repeat(3));
    });

    await isolated("[#19609] discovers an extension flag and passes its CLI value", async (ie) => {
      writeText(join(ie.agentDir, "extensions", "flags.js"), `
        import { writeFileSync } from "node:fs";
        export default pi => {
          pi.registerFlag("example-flag", { description: "Example CLI flag", type: "string", default: "default" });
          pi.on("session_start", () => writeFileSync("flag-value", pi.getFlag("example-flag")));
        };
      `);
      await runMitoPrompt(bin, ie, server, ["--example-flag", "custom value"], "Check extension flags");
      deepStrictEqual(readFileSync(join(ie.cwd, "flag-value"), "utf8"), "custom value");
      await runMitoPrompt(bin, ie, server, [], "Check the discovered flag default");
      deepStrictEqual(readFileSync(join(ie.cwd, "flag-value"), "utf8"), "default");
    });

    for (const [name, scope] of [
      ["user prompt discovery applies configured exclusions", "user"],
      ["project prompt discovery applies configured exclusions", "project"],
    ] as const) {
      await isolated(name, async (ie) => {
        const root = scope === "user" ? ie.agentDir : join(ie.cwd, ".pi");
        writeText(join(root, "prompts", "hidden.md"), "HIDDEN_TEMPLATE");
        writeText(join(root, "prompts", "visible.md"), "VISIBLE_TEMPLATE");
        const discovered = await runMitoPrompt(bin, ie, server, [], "/hidden");
        deepStrictEqual(allUserText(discovered.req), "HIDDEN_TEMPLATE");
        writeText(join(root, "settings.json"), JSON.stringify({ prompts: ["!prompts/hidden.md"] }));
        const visible = await runMitoPrompt(bin, ie, server, [], "/visible");
        deepStrictEqual(allUserText(visible.req), "VISIBLE_TEMPLATE");
        const hidden = await runMitoPrompt(bin, ie, server, [], "/hidden");
        deepStrictEqual(allUserText(hidden.req), "/hidden");
      });
    }

    await isolated("[#21484] a blocking extension hook prevents execution and records a tool error", async (ie) => {
      const ext = join(ie.root, "block.js");
      writeText(ext, `
        import { writeFileSync } from "node:fs";
        export default pi => {
          pi.registerTool({
            name: "echo",
            label: "Echo",
            description: "Echo text",
            parameters: { type: "object", properties: { text: { type: "string" } } },
            execute() {
              writeFileSync("executed", "");
              throw new Error("tool should have been blocked");
            },
          });
          pi.on("tool_call", () => ({ block: true, reason: "Blocked by test" }));
        };
      `);
      server.reset("done", (_req, index) => index === 0
        ? { toolCall: { id: "block-probe", name: "echo", args: { text: "hello" } } }
        : undefined);
      const result = await runMito(bin, ["--mode", "json", "--no-session", "-e", ext, "hi"], ie);
      assert(result.exitCode === 0 && server.requests.length === 2, result.stderr + result.stdout);
      assertTools(server.requests[0], ["echo"]);
      const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
      const ended = events.find(event => event.type === "tool_execution_end" && event.toolCallId === "block-probe");
      assert(ended?.isError === true, JSON.stringify(ended));
      const tool = server.requests[1].messages.find(message => message.tool_call_id === "block-probe");
      assert(msgContentText(tool).includes("Blocked by test"), JSON.stringify(tool));
      assert(!existsSync(join(ie.cwd, "executed")), "Blocked tool executed");
    });

    await isolated("[#21487] input extensions can transform prompts or handle them locally", async (ie) => {
      const ext = join(ie.root, "input.js");
      writeText(ext, `
        export default pi => pi.on("input", event => event.text === "ping"
          ? { action: "handled" }
          : { action: "transform", text: "transformed:" + event.text });
      `);
      server.reset("done");
      const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
      try {
        rpc.send({ id: "hello", type: "prompt", message: "hello" });
        const hello = await rpc.waitForResponse("hello");
        assert(hello.success === true, JSON.stringify(hello));
        await rpc.waitFor(event => event.type === "agent_settled", "transformed prompt settled");
        rpc.send({ id: "ping", type: "prompt", message: "ping" });
        const ping = await rpc.waitForResponse("ping");
        assert(ping.success === true, JSON.stringify(ping));
        deepStrictEqual(ping.data, { disposition: "handled" });
        rpc.send({ id: "messages", type: "get_messages" });
        const messages = await rpc.waitForResponse("messages");
        const data = messages.data as { messages: Array<Record<string, unknown>> };
        deepStrictEqual(data.messages.filter(message => message.role === "user").map(msgContentText), ["transformed:hello"]);
        deepStrictEqual(server.requests.map(allUserText), ["transformed:hello"]);
      } finally {
        assert(await rpc.close() === 0, rpc.stderr);
      }
    });

    await isolated("[#19612] absent and continuing input handlers preserve the prompt", async (ie) => {
      writeText(join(ie.agentDir, "extensions", "noop.js"), "export default () => {};");
      for (const body of ["", "return;", 'return { action: "continue" };']) {
        const ext = join(ie.agentDir, "extensions", "noop.js");
        if (body) writeText(ext, `export default pi => pi.on("input", () => { ${body} });`);
        const { req } = await runMitoPrompt(bin, ie, server, [], "original");
        deepStrictEqual(allUserText(req), "original");
      }
    });

    for (const [name, replace] of [
      ["[#19613] transforming input text preserves its image", false],
      ["[#19614] an input transform can replace an uploaded image", true],
    ] as const) {
      await isolated(name, async (ie) => {
        const original = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=";
        const replacement = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
        const modelPath = join(ie.agentDir, "models.json");
        const models = JSON.parse(readFileSync(modelPath, "utf8"));
        models.providers.local.models[0].input = ["text", "image"];
        writeText(modelPath, JSON.stringify(models));
        const ext = join(ie.root, "images.js");
        const images = [{ type: "image", data: replacement, mimeType: "image/gif" }];
        writeText(ext, `
          export default pi => pi.on("input", event => ({
            action: "transform",
            text: "Describe: " + event.text,
            ${replace ? "images: " + JSON.stringify(images) : ""}
          }));
        `);
        server.reset("done");
        const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
        try {
          rpc.send({
            id: "image",
            type: "prompt",
            message: "original",
            images: [{ type: "image", mimeType: "image/png", data: original }],
          });
          const response = await rpc.waitForResponse("image");
          assert(response.success === true, JSON.stringify(response));
          await rpc.waitFor(event => event.type === "agent_settled", "image prompt settled");
          assert(server.requests.length === 1, JSON.stringify(server.requests));
          const message = server.requests[0].messages.find(message => message.role === "user");
          deepStrictEqual(message?.content, [
            { type: "text", text: "Describe: original" },
            { type: "image_url", image_url: { url: replace
              ? `data:image/gif;base64,${replacement}`
              : `data:image/png;base64,${original}` } },
          ]);
        } finally {
          assert(await rpc.close() === 0, rpc.stderr);
        }
      });
    }

    await isolated("[#19615] input transforms chain in extension order", async (ie) => {
      for (const index of [1, 2]) {
        writeText(join(ie.agentDir, "extensions", `transform-${index}.js`), `
          export default pi => pi.on("input", event => ({
            action: "transform", text: event.text + "[${index}]",
          }));
        `);
      }
      const { req } = await runMitoPrompt(bin, ie, server, [], "start");
      deepStrictEqual(allUserText(req), "start[1][2]");
    });

    await isolated("[#19616] handled input stops the chain before later extensions", async (ie) => {
      writeText(join(ie.agentDir, "extensions", "01-handle.js"), `
        export default pi => pi.on("input", () => ({ action: "handled" }));
      `);
      writeText(join(ie.agentDir, "extensions", "02-observe.js"), `
        import { writeFileSync } from "node:fs";
        export default pi => {
          writeFileSync("observer-loaded", "");
          pi.on("input", () => writeFileSync("late-input", ""));
        };
      `);
      server.reset("unexpected");
      const result = await runMito(bin, ["-p", "--no-session", "local only"], ie);
      assert(result.exitCode === 0, result.stderr + result.stdout);
      assert(existsSync(join(ie.cwd, "observer-loaded")), "The later extension did not load");
      assert(!existsSync(join(ie.cwd, "late-input")), "A later input handler ran");
      deepStrictEqual(server.requests, []);
    });

    await isolated("[#19619] an input handler error is reported and the prompt continues", async (ie) => {
      const ext = join(ie.root, "input-error.js");
      writeText(ext, `
        export default pi => pi.on("input", () => { throw new Error("input handler failed"); });
      `);
      server.reset("done");
      const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
      try {
        rpc.send({ id: "input-error", type: "prompt", message: "original" });
        const error = await rpc.waitFor(event => event.type === "extension_error", "structured input error");
        deepStrictEqual(error, {
          type: "extension_error", extensionPath: ext, event: "input", error: "input handler failed",
        });
        const response = await rpc.waitForResponse("input-error");
        assert(response.success === true, JSON.stringify(response));
        await rpc.waitFor(event => event.type === "agent_settled", "original prompt settled");
        deepStrictEqual(server.requests.map(allUserText), ["original"]);
      } finally {
        assert(await rpc.close() === 0, rpc.stderr);
      }
    });

    // Capture the real subprocess argv while keeping package operations off the public network.
    function recordPackageCommand(ie: IsolatedEnv, executable: string, action = "") {
      const dir = join(ie.root, "package-bin");
      const log = join(ie.root, "package-command.jsonl");
      writeExecutable(join(dir, executable), `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
${action}
`);
      ie.env.PATH = dir + ":" + ie.env.PATH;
      if (executable === "npm") {
        const guard = join(dir, "unexpected-bun");
        writeExecutable(guard, "#!/bin/sh\necho 'unexpected Bun package command' >&2\nexit 99\n");
        ie.env.PI_BUN_BIN = guard;
      }
      return () => existsSync(log) ? readJsonLines(log) : [];
    }

    const npmPeerFlags = ["--legacy-peer-deps", "--no-audit", "--no-fund"];
    const gitNpmArgs = ["install", "--omit=dev", ...npmPeerFlags];
    const gitPnpmArgs = [
      "install", "--prod", "--config.auto-install-peers=false",
      "--config.strict-peer-dependencies=false", "--config.strict-dep-builds=false",
    ];
    for (const [title, wrapper, prefixFlag, flags] of [
      ["[#20415] npm install preserves the configured wrapper argv", ["exec", "node@20", "--", "npm"], "--prefix", npmPeerFlags],
      ["[#20418] a Bun wrapper uses --cwd for managed npm installs", ["exec", "bun@1", "--", "bun"], "--cwd", ["--omit=peer"]],
    ] as const) {
      await isolated(title, async ie => {
        const calls = recordPackageCommand(ie, "mise");
        setSettings(ie, { npmCommand: ["mise", ...wrapper] });
        const result = await runMito(bin, ["install", "npm:@scope/pkg"], ie);
        assert(result.exitCode === 0, result.stderr);
        deepStrictEqual(calls(), [{
          args: [...wrapper, "install", "@scope/pkg", prefixFlag, realpathSync(join(ie.agentDir, "npm")), ...flags],
          cwd: ie.cwd,
        }]);
      });
    }

    await isolated("[#20416] default npm uninstall passes --legacy-peer-deps", async ie => {
      const calls = recordPackageCommand(ie, "npm");
      mkdirSync(join(ie.agentDir, "npm"), { recursive: true });
      setSettings(ie, { packages: ["npm:@scope/pkg"] });
      const result = await runMito(bin, ["remove", "npm:@scope/pkg"], ie);
      assert(result.exitCode === 0, result.stderr);
      deepStrictEqual(calls(), [{
        args: ["uninstall", "@scope/pkg", "--prefix", realpathSync(join(ie.agentDir, "npm")), ...npmPeerFlags],
        cwd: ie.cwd,
      }]);
    });

    await isolated("[#20417] default npm install and uninstall use the real managed prefix", async ie => {
      const link = join(ie.root, "linked-agent");
      symlinkSync(ie.agentDir, link, "dir");
      ie.env.PI_CODING_AGENT_DIR = link;
      const calls = recordPackageCommand(ie, "npm");
      for (const verb of ["install", "remove"]) {
        const result = await runMito(bin, [verb, "npm:@scope/pkg"], ie);
        assert(result.exitCode === 0, result.stderr);
      }
      const prefix = realpathSync(join(ie.agentDir, "npm"));
      deepStrictEqual(calls(), ["install", "uninstall"].map(verb => ({
        args: [verb, "@scope/pkg", "--prefix", prefix, ...npmPeerFlags],
        cwd: ie.cwd,
      })));
    });

    const dependencyRepo = gitd.createRepo("batch-four-dependencies", {
      "package.json": JSON.stringify({ name: "repo", version: "1.0.0", peerDependencies: { peer: "*" } }),
    });
    for (const [title, executable, wrapper, args] of [
      ["[#20419] Git dependency install suppresses npm peer resolution", "npm", [], gitNpmArgs],
      ["[#20424] the package manager after -- controls Git dependency flags", "npm", ["exec", "--", "pnpm"], gitPnpmArgs],
      ["[#20425] a corepack pnpm wrapper receives pnpm dependency flags", "corepack", ["pnpm"], gitPnpmArgs],
      ["[#20426] Bun Git dependency install omits development and peer dependencies", "bun", [], ["install", "--omit=dev", "--omit=peer"]],
    ] as const) {
      await isolated(title, async ie => {
        const url = "https://github.com/user/repo";
        offlineGit(ie, url, dependencyRepo.bareDir);
        const calls = recordPackageCommand(ie, executable);
        if (wrapper.length || executable !== "npm") setSettings(ie, { npmCommand: [executable, ...wrapper] });
        const result = await runMito(bin, ["install", "git:github.com/user/repo"], ie);
        assert(result.exitCode === 0, result.stderr);
        const checkout = singleCheckout(ie);
        deepStrictEqual(calls(), [{ args: [...wrapper, ...args], cwd: checkout }]);
        deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), dependencyRepo.initialSha);
      });
    }

    await isolated("[#20421] a dependency install failure cleans up a new Git checkout", async ie => {
      const url = "https://github.com/user/repo";
      offlineGit(ie, url, dependencyRepo.bareDir);
      const calls = recordPackageCommand(ie, "npm", `
console.error("simulated dependency install failure");
process.exit(9);
`);
      const source = "git:github.com/user/repo";
      const result = await runMito(bin, ["install", source], ie);
      assert(result.exitCode !== 0 && result.stderr.includes("simulated dependency install failure"), result.stderr);
      assert(calls().length === 1, JSON.stringify(calls()));
      const checkout = String(calls()[0].cwd);
      assert(!existsSync(checkout), `Failed checkout still exists at ${checkout}`);
      assert(!readSettings(join(ie.agentDir, "settings.json")).packages, "Failed install changed settings");
    });

    await isolated("[#20336] update skips project trust prompts and the project_trust extension hook", async ie => {
      const calls = recordPackageCommand(ie, "project-npm");
      const marker = join(ie.cwd, "trust-hook");
      writeText(join(ie.agentDir, "extensions", "trust.js"), `
import { writeFileSync } from "node:fs";
export default pi => pi.on("project_trust", () => {
  writeFileSync(${JSON.stringify(marker)}, "");
  return { trusted: "yes" };
});
`);
      setSettings(ie, { defaultProjectTrust: "always" });
      writeText(join(ie.cwd, ".pi/settings.json"), JSON.stringify({
        packages: ["npm:fake-package"], npmCommand: ["project-npm"],
      }));
      const result = await runMito(bin, ["update", "--extensions"], ie);
      assert(result.exitCode === 0 && !existsSync(marker), result.stderr + result.stdout);
      deepStrictEqual(result.stdout.trim(), "Packages are already up to date");
      deepStrictEqual(calls(), []);
    });

    await isolated("[#20509] update includes a project-only package with autoload disabled", async ie => {
      const calls = recordPackageCommand(ie, "npm");
      const piDir = join(ie.cwd, ".pi");
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
      writeText(join(piDir, "settings.json"), JSON.stringify({
        packages: [{ source: "npm:pi-tools", autoload: false }],
      }));
      const result = await runMito(bin, ["update", "--extensions"], ie);
      assert(result.exitCode === 0, result.stderr + result.stdout);
      deepStrictEqual(calls(), [{
        args: ["install", "pi-tools@latest", "--prefix", realpathSync(join(piDir, "npm")), ...npmPeerFlags],
        cwd: ie.cwd,
      }]);
    });

    for (const [title, source, installed, registry, shouldInstall] of [
      ["npm update queries and installs the configured range through the inherited wrapper", "example@^1.0.0", "1.0.0", ["1.2.0", "1.0.0"], true],
      ["[#20504] npm skips a project update when the installed version matches the highest registry match", "example@^1.0.0", "1.3.1", ["1.0.0", "1.3.1", "1.0.2"], false],
      ["[#20505] npm skips a project update when the installed version is newer than the registry", "example", "2.0.0", "1.9.0", false],
    ] as const) {
      await isolated(title, async ie => {
        const piDir = join(ie.cwd, ".pi");
        const prefix = join(piDir, "npm");
        const manifest = join(prefix, "node_modules/example/package.json");
        writeText(manifest, JSON.stringify({ name: "example", version: installed }));
        writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
        writeText(join(piDir, "settings.json"), JSON.stringify({ packages: [`npm:${source}`] }));
        if (shouldInstall) setSettings(ie, { npmCommand: ["custom-npm"] });
        const calls = recordPackageCommand(ie, shouldInstall ? "custom-npm" : "npm", `
if (args[0] === "view") {
  console.log(JSON.stringify(args[1] === ${JSON.stringify(source)} ? ${JSON.stringify(registry)} : "1.0.0"));
} else if (args[0] === "install") {
  writeFileSync(${JSON.stringify(manifest)}, JSON.stringify({ name: "example", version: "1.2.0" }));
}
`);
        const result = await runMito(bin, ["update", "npm:example"], ie);
        assert(result.exitCode === 0, result.stderr + result.stdout);
        const expected = [{ args: ["view", source, "version", "--json"], cwd: ie.cwd }];
        if (shouldInstall) {
          expected.push({ args: ["install", source, "--prefix", realpathSync(prefix), ...npmPeerFlags], cwd: ie.cwd });
        }
        deepStrictEqual(calls(), expected);
        deepStrictEqual(readSettings(manifest).version, shouldInstall ? "1.2.0" : installed);
        assert(result.stdout.includes(shouldInstall ? "Updated 1 package" : "already up to date"), result.stdout);
      });
    }

    for (const [title, reasoning, map, levels] of [
      ["[#21481] a non-reasoning model clamps thinking to off and cannot cycle", false, {}, []],
      ["[#21482] RPC thinking levels cycle from high through xhigh and max to off", true, { xhigh: "xhigh", max: "max" }, ["xhigh", "max", "off"]],
    ] as const) {
      await isolated(title, async ie => {
        const path = join(ie.agentDir, "models.json");
        const models = JSON.parse(readFileSync(path, "utf8"));
        Object.assign(models.providers.local.models[0], { reasoning, thinkingLevelMap: map });
        writeText(path, JSON.stringify(models));
        const rpc = new LiveRpcClient(bin, ie, ["--no-session"]);
        async function command(type: string, fields: Record<string, unknown> = {}) {
          rpc.send({ id: type, type, ...fields });
          const response = await rpc.waitForResponse(type);
          assert(response.success === true, JSON.stringify(response));
          return response.data;
        }
        try {
          if (reasoning) {
            deepStrictEqual(await command("get_available_thinking_levels"), {
              levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
            });
          }
          await command("set_thinking_level", { level: "high" });
          const state = await command("get_state") as { thinkingLevel: string };
          deepStrictEqual(state.thinkingLevel, reasoning ? "high" : "off");
          if (reasoning) {
            for (const level of levels) deepStrictEqual(await command("cycle_thinking_level"), { level });
          } else {
            deepStrictEqual(await command("cycle_thinking_level"), null);
          }
        } finally {
          assert(await rpc.close() === 0, rpc.stderr);
        }
      });
    }


    // Pi's exec.test.ts contracts through the extension API and real subprocesses.
    async function checkExtensionExec(ie: IsolatedEnv, body: string) {
      const ext = join(ie.root, "exec-probe.js");
      writeText(ext, `
        import { deepStrictEqual, match, notStrictEqual, ok } from "node:assert/strict";
        import { constants } from "node:buffer";
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("exec-probe", {
          async handler() {
            const exec = (source, options) => pi.exec(process.execPath, ["-e", source], options);
            const success = { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
            const idle = "setInterval(() => {}, 1000)";
            ${body}
            writeFileSync("exec-passed", "ok");
          },
        });
      `);
      await runExtensionCommands(ie, ext, "/exec-probe");
      deepStrictEqual(readFileSync(join(ie.cwd, "exec-passed"), "utf8"), "ok");
    }

    const execCases = [
      ["[#19529] pi.exec reports a spawn error in stderr", `
        const { stderr, ...result } = await pi.exec("pi-command-that-does-not-exist-11085", []);
        deepStrictEqual(result, { stdout: "", code: 1, killed: false, truncated: false });
        match(stderr, /ENOENT/);
      `],
      ["[#19530] pi.exec leaves stderr empty for a silent failure", `
        deepStrictEqual(await exec("process.exit(1)"), { ...success, code: 1 });
      `],
      ["[#19531] pi.exec accepts both maxBuffer boundaries", `
        for (const maxBuffer of [0, constants.MAX_STRING_LENGTH]) {
          deepStrictEqual(await exec("void 0", { maxBuffer }), success);
        }
      `],
      ["[#19533] pi.exec terminates output at the combined stream cap", `
        const result = await exec(
          'process.stderr.write("e".repeat(600)); process.stdout.write("o".repeat(600)); setInterval(() => process.stdout.write("x".repeat(1000)), 10);',
          { maxBuffer: 1000 },
        );
        deepStrictEqual([result.truncated, result.killed], [true, true]);
        notStrictEqual(result.code, 0);
        deepStrictEqual(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr), 1000);
      `],
      ["[#19534] pi.exec flushes incomplete UTF-8 at normal EOF", `
        const result = await exec("process.stdout.write(Buffer.from([0xe2])); process.stderr.write(Buffer.from([0xf0]));");
        deepStrictEqual(result, { ...success, stdout: "�", stderr: "�" });
      `],
      ["[#19535] pi.exec preserves output exactly at the byte cap", `
        const result = await exec('process.stdout.write("a".repeat(1000))', { maxBuffer: 1000 });
        deepStrictEqual(result, { ...success, stdout: "a".repeat(1000) });
      `],
      ["[#19536] pi.exec reports the SIGTERM exit status on timeout", `
        const { code, killed, truncated } = await exec(idle, { timeout: 100 });
        deepStrictEqual({ code, killed, truncated }, { code: 143, killed: true, truncated: false });
      `],
      ["[#19537] pi.exec reports the SIGTERM exit status on abort", `
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), 100);
        try {
          const { code, killed, truncated } = await exec(idle, { signal: controller.signal });
          deepStrictEqual({ code, killed, truncated }, { code: 143, killed: true, truncated: false });
        } finally {
          clearTimeout(abortTimer);
        }
      `],
      ["pi.exec discards partial UTF-8 characters when either output stream is capped", `
        for (const stream of ["stdout", "stderr"]) {
          for (const [output, maxBuffer, expected] of [["€", 1, ""], ["a€🙂", 5, "a€"]]) {
            const result = await exec("process." + stream + ".write(" + JSON.stringify(output) + ")", { maxBuffer });
            deepStrictEqual([result[stream], result.truncated, result.killed], [expected, true, true]);
            notStrictEqual(result.code, 0);
            ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= maxBuffer);
          }
        }
      `],
      ["pi.exec finishes after terminating a shell whose child is still writing", `
        const { stdout, killed, truncated } = await pi.exec("sh", ["-c", "yes; echo done"], { maxBuffer: 1000 });
        deepStrictEqual({ stdout, killed, truncated }, { stdout: "y\\n".repeat(500), killed: true, truncated: true });
      `],
      ["pi.exec escalates to SIGKILL when a subprocess ignores SIGTERM", `
        const result = await exec('process.on("SIGTERM", () => {}); process.stdout.write("xx"); setInterval(() => {}, 1000);', { maxBuffer: 1 });
        deepStrictEqual(result, { stdout: "x", stderr: "", code: 137, killed: true, truncated: true });
      `],
    ] as const;
    for (const [title, body] of execCases) {
      await isolated(title, ie => checkExtensionExec(ie, body));
    }

    await isolated("[#21654] cancelling tree navigation preserves the branch and allows the next prompt", async ie => {
      const ext = join(ie.root, "cancel-tree.js");
      writeText(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          const log = value => appendFileSync("tree-hooks.jsonl", JSON.stringify(value) + "\\n");
          pi.on("session_before_tree", (event, ctx) => {
            log({ event: event.type, targetId: event.preparation.targetId });
            setImmediate(() => ctx.ui.notify("Tree cancellation returned", "info"));
            return { cancel: true };
          });
          pi.on("session_before_tree", () => log({ event: "second handler" }));
          pi.on("session_tree", event => log({ event: event.type }));
        };
      `);
      const trace = join(ie.cwd, "tree-hooks.jsonl");
      server.reset("unexpected", (_req, index) => ({
        text: ["FIRST_BRANCH_REPLY", "CURRENT_BRANCH_REPLY", "CANCELLATION_CONFIRMED"][index],
      }));
      await runTui(bin, ie, ["-e", ext], async tty => {
        tty.write("SELECT_THIS_BRANCH\r");
        await tty.waitForIdleAfter("FIRST_BRANCH_REPLY");
        tty.write("CURRENT_BRANCH_MESSAGE\r");
        await tty.waitForIdleAfter("CURRENT_BRANCH_REPLY");
        tty.write("/tree\r");
        await tty.waitFor("Session Tree");
        tty.write("SELECT_THIS_BRANCH\r");
        await tty.waitFor("Switch without summary");
        tty.write("\r");
        await tty.waitFor("Tree cancellation returned");
        tty.write("\x01\x0bCHECK_CURRENT_BRANCH\r");
        await tty.waitFor("CANCELLATION_CONFIRMED");
      });
      const events = readJsonLines(trace);
      deepStrictEqual(events.map(event => event.event), ["session_before_tree"]);
      assert(typeof events[0].targetId === "string" && events[0].targetId.length > 0, JSON.stringify(events));
      deepStrictEqual(server.requests.map(req => allUserText(req)), [
        "SELECT_THIS_BRANCH",
        "SELECT_THIS_BRANCH\nCURRENT_BRANCH_MESSAGE",
        "SELECT_THIS_BRANCH\nCURRENT_BRANCH_MESSAGE\nCHECK_CURRENT_BRANCH",
      ]);
      deepStrictEqual(server.requests[2].messages.filter(message => message.role === "assistant").map(msgContentText),
        ["FIRST_BRANCH_REPLY", "CURRENT_BRANCH_REPLY"]);
    });

    for (const [title, args, expected] of [
      ["[#19089] --extension loads a relative extension file", ["--extension", "./one.js"], ["first_tool", "discovered_tool"]],
      ["[#19091] repeated long and short extension flags load both files", ["--extension", "./one.js", "-e", "./two.js"], ["first_tool", "second_tool", "discovered_tool"]],
      ["[#19092] --no-extensions suppresses discovery", ["--no-extensions"], []],
      ["[#19093] --no-extensions keeps both explicitly named extensions", ["--no-extensions", "-e", "./one.js", "-e", "./two.js"], ["first_tool", "second_tool"]],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.cwd, "one.js"), makeExtToolCode("first_tool", "First explicit tool"));
        writeText(join(ie.cwd, "two.js"), makeExtToolCode("second_tool", "Second explicit tool"));
        writeText(join(ie.agentDir, "extensions", "auto.js"), makeExtToolCode("discovered_tool", "Discovered tool"));
        if (args[0] === "--no-extensions") {
          const control = await runMitoPrompt(bin, ie, server, [], "Check discovery");
          assertTools(control.req, ["discovered_tool"]);
        }
        const { req } = await runMitoPrompt(bin, ie, server, [...args], "Check extension selection");
        deepStrictEqual(toolNames(req).filter(name => /^(first|second|discovered)_tool$/.test(name)).sort(),
          [...expected].sort());
      });
    }

    for (const [title, args, expected] of [
      ["[#19095] --skill loads a relative skill directory", ["--skill", "./skill-a"], ["skill-a", "global-skill"]],
      ["[#19096] repeated --skill flags load both skill directories", ["--skill", "./skill-a", "--skill", "./skill-b"], ["skill-a", "skill-b", "global-skill"]],
      ["[#19103] --no-skills suppresses both global and project discovery", ["--no-skills"], []],
    ] as const) {
      await isolated(title, async ie => {
        const skills = {
          "skill-a": join(ie.cwd, "skill-a"),
          "skill-b": join(ie.cwd, "skill-b"),
          "global-skill": join(ie.agentDir, "skills", "global-skill"),
          "project-skill": join(ie.cwd, ".pi", "skills", "project-skill"),
        };
        for (const [name, dir] of Object.entries(skills)) writeText(join(dir, "SKILL.md"), skillText(name, `Use ${name}`));
        if (expected.length === 0) {
          const control = await runMitoPrompt(bin, ie, server, [], "Check skill discovery");
          for (const name of ["global-skill", "project-skill"]) {
            assert(allSystemText(control.req).includes(`<name>${name}</name>`), allSystemText(control.req));
          }
        }
        const { req } = await runMitoPrompt(bin, ie, server, [...args], "Check skill selection");
        const system = allSystemText(req);
        const wanted = expected.length ? [...expected, "project-skill"] : [];
        deepStrictEqual(Object.keys(skills).filter(name => system.includes(`<name>${name}</name>`)).sort(), wanted.sort());
        if (!expected.length) assert(!system.includes("<available_skills>"), system);
      });
    }

    for (const [title, args, expansions] of [
      ["[#19097] --prompt-template loads a relative directory", ["--prompt-template", "./first"], ["FIRST:value"]],
      ["[#19098] repeated --prompt-template flags keep both directories", ["--prompt-template", "./first", "--prompt-template", "./second"], ["FIRST:value", "SECOND:value"]],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.cwd, "first", "first.md"), "FIRST:$1");
        writeText(join(ie.cwd, "second", "second.md"), "SECOND:$1");
        for (const [index, name] of ["first", "second"].entries()) {
          const input = `/${name} value`;
          const { req } = await runMitoPrompt(bin, ie, server, [...args], input);
          deepStrictEqual(allUserText(req), expansions[index] ?? input);
        }
      });
    }

    await isolated("[#20330] package list hides untrusted project settings", async ie => {
      const source = "npm:@project/pkg";
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: [source] }));
      const untrusted = await runMito(bin, ["list"], ie);
      deepStrictEqual(untrusted.exitCode, 0);
      deepStrictEqual(untrusted.stdout.trim(), "No packages installed.");
      const trusted = await runMito(bin, ["list", "--approve"], ie);
      assert(trusted.exitCode === 0 && trusted.stdout.includes("Project packages:") && trusted.stdout.includes(source),
        trusted.stdout + trusted.stderr);
    });

    await isolated("[#20338] offline package update reports a skip and leaves a stale install intact", async ie => {
      const manifest = join(ie.agentDir, "npm", "node_modules", "stale", "package.json");
      const npm = join(ie.root, "npm");
      const trace = join(ie.root, "npm-called");
      writeText(manifest, '{"version":"1.2.0"}');
      writeExecutable(npm, `#!/bin/sh
: > "${trace}"
printf '"1.3.0"\\n'
`);
      setSettings(ie, { packages: ["npm:stale"], npmCommand: [npm] });
      const update = await runMito(bin, ["update", "--extensions"], ie, { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" });
      deepStrictEqual(update.exitCode, 0);
      deepStrictEqual(update.stdout.trim(), "Skipped package updates (offline mode)");
      assert(!existsSync(trace), "Offline update invoked the package manager");
      deepStrictEqual(readSettings(manifest).version, "1.2.0");
    });

    await isolated("[#20342] local package install creates fresh project settings", async ie => {
      const projectSettings = join(ie.cwd, ".pi", "settings.json");
      const pkg = join(ie.cwd, "package");
      writeText(join(pkg, "prompts", "probe.md"), "Fresh project package: $1");
      assert(!existsSync(projectSettings), "Project settings already exist");
      const install = await runMito(bin, ["install", "-l", "./package"], ie);
      assert(install.exitCode === 0, install.stdout + install.stderr);
      const sources = readSettings(projectSettings).packages as string[];
      deepStrictEqual(sources.length, 1);
      deepStrictEqual(realpathSync(resolve(ie.cwd, ".pi", sources[0])), realpathSync(pkg));
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, undefined);
      const { req } = await runMitoPrompt(bin, ie, server, [], "/probe loaded");
      deepStrictEqual(allUserText(req), "Fresh project package: loaded");
    });

    await isolated("[#20372] update suggests the configured npm prefix without changing settings", async ie => {
      const packages = ["npm:pi-formatter"];
      setSettings(ie, { packages });
      const update = await runMito(bin, ["update", "pi-formatter"], ie);
      deepStrictEqual(update.exitCode, 1);
      assert(update.stderr.includes("Did you mean npm:pi-formatter?"), update.stderr);
      deepStrictEqual(update.stdout.trim(), "");
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, packages);
    });

    for (const [title, args, active, declaredBuiltins] of [
      ["[#21670] explicit tool exclusions override the allowlist",
        ["--tools", "read,bash,ask_question", "--exclude-tools", "read,ask_question"], ["bash"], ["bash"]],
      ["[#21671] tool allowlist and denylist patterns filter late registrations",
        ["--tools", "*_tool,ask_*,re*", "--exclude-tools", "ask*"], ["dynamic_tool", "read"], ["read"]],
    ] as const) {
      await isolated(title, async ie => {
        const ext = join(ie.cwd, "tool-selection.js");
        writeText(ext, `
          export default pi => {
            pi.on("session_start", () => {
              for (const [name, description] of [
                ["dynamic_tool", "Run dynamic test behavior"], ["ask_question", "Ask a question"],
              ]) {
                pi.registerTool({ name, label: name, description,
                  parameters: { type: "object" }, execute: async () => ({ content: [] }) });
              }
            });
          };
        `);
        const { req } = await runMitoPrompt(bin, ie, server, ["--plugin", "none", "-e", ext, ...args], "Check selected tools");
        deepStrictEqual(toolNames(req).sort(), [...active]);
        const system = allSystemText(req);
        deepStrictEqual(["bash", "read"].filter(name => system.includes(`- ${name}:`)), [...declaredBuiltins]);
        assert(!system.includes("ask_question"), system);
      });
    }

    await isolated("[#21298] native subagent rejects mixed single and parallel modes as a tool error", async ie => {
      const toolCall = {
        id: "mixed-modes",
        name: "subagent",
        args: { agent: "worker", task: "single", tasks: [{ agent: "worker", task: "parallel" }] },
      };
      server.reset("done", (_req, index) => index === 0 ? { toolCall } : undefined);
      const result = await runMito(bin,
        ["--mode", "json", "--no-session", "--plugin", "none", "--tools", "subagent", "Check delegation modes"], ie);
      assert(result.exitCode === 0 && server.requests.length === 2, result.stderr + result.stdout);
      deepStrictEqual(toolNames(server.requests[0]), ["subagent"]);
      const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
      const end = events.find(event => event.type === "tool_execution_end" && event.toolCallId === toolCall.id);
      assert(end?.isError === true, JSON.stringify(end));
      const tool = server.requests[1].messages.find(message => message.tool_call_id === toolCall.id);
      assert(msgContentText(tool).includes("Provide exactly one mode"), JSON.stringify(tool));
    });

    await isolated("[#21809] resource reload reevaluates extension modules and reruns factories", async ie => {
      const ext = join(ie.agentDir, "extensions", "reload-probe.js");
      const trace = join(ie.cwd, "reload-trace");
      const writeExtension = (version: string) => writeText(ext, `
        import { appendFileSync } from "node:fs";
        const log = event => appendFileSync(${JSON.stringify(trace)}, ${JSON.stringify(version)} + " " + event + "\\n");
        log("module");
        export default pi => {
          log("factory");
          pi.on("session_start", () => log("start"));
        };
      `);
      writeExtension("original");
      const original = "original module\noriginal factory\noriginal start\n";
      const edited = "edited module\nedited factory\nedited start\n";
      const readTrace = () => existsSync(trace) ? readFileSync(trace, "utf8") : "";
      await runTui(bin, ie, [], async tty => {
        await tty.waitFor(original, readTrace);
        writeExtension("edited");
        tty.write("/reload\r");
        await tty.waitFor(edited, readTrace);
      });
      deepStrictEqual(readTrace(), original + edited);
    });

    for (const [title, entries, manifest] of [
      ["[#19580] extension discovery loads both direct TypeScript files",
        ["bar.ts", "foo.ts"], undefined],
      ["[#19589] extension manifest resolves both leading tilde forms within the package",
        ["pkg/~entry.ts", "pkg/~/entry.ts"], ["~entry.ts", "~/entry.ts"]],
      ["[#19595] extension discovery mixes direct, index, and manifest entries",
        ["direct.ts", "indexed/index.ts", "pkg/entry.ts"], ["./entry.ts"]],
    ] as const) {
      await isolated(title, async ie => {
        const dir = join(ie.agentDir, "extensions");
        const expected = entries.map((file, index) => {
          const name = `discovery_probe_${index}`;
          writeText(join(dir, file), makeExtToolCode(name, file));
          return name;
        });
        if (manifest) writeText(join(dir, "pkg", "package.json"), JSON.stringify({ pi: { extensions: manifest } }));
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check extension discovery");
        deepStrictEqual(toolNames(req).filter(name => name.startsWith("discovery_probe_")).sort(), expected);
        deepStrictEqual(res.stderr.trim(), "");
      });
    }

    await isolated("[#19602] explicit extension resolves a dependency from its own node_modules", async ie => {
      const dir = join(ie.cwd, "with-deps");
      writeText(join(dir, "node_modules", "ms", "package.json"), JSON.stringify({
        name: "ms", type: "module", exports: "./index.js",
      }));
      writeText(join(dir, "node_modules", "ms", "index.js"), 'export default value => value === "2s" ? 2000 : undefined;');
      writeText(join(dir, "index.ts"), `
        import ms from "ms";
        export default pi => pi.registerTool({
          name: "parse_duration", label: "Parse duration", description: "Parse " + ms("2s") + " milliseconds",
          parameters: { type: "object" }, execute: async () => ({ content: [] }),
        });
      `);
      const { req, res } = await runMitoPrompt(bin, ie, server, ["-e", dir], "Check dependency resolution");
      assertTools(req, ["parse_duration"]);
      assert(JSON.stringify(req.tools).includes("Parse 2000 milliseconds"), JSON.stringify(req.tools));
      deepStrictEqual(res.stderr.trim(), "");
    });

    await isolated("[#19641] TUI extension context reports TUI mode and UI", async ie => {
      const trace = join(ie.root, "extension-context.json");
      writeText(join(ie.agentDir, "extensions", "context.ts"), `
        import { writeFileSync } from "node:fs";
        export default pi => pi.on("session_start", (_event, ctx) => {
          writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ mode: ctx.mode, hasUI: ctx.hasUI }));
        });
      `);
      await runTui(bin, ie, [], async tty => {
        await tty.waitFor('"mode":"tui"', () => existsSync(trace) ? readFileSync(trace, "utf8") : "");
      });
      deepStrictEqual(readSettings(trace), { mode: "tui", hasUI: true });
    });

    await isolated("[#19639] user extension context observes unapproved project trust", async ie => {
      writeText(join(ie.cwd, ".pi", "SYSTEM.md"), "Project requests a custom preamble.");
      writeText(join(ie.agentDir, "extensions", "trust.ts"), `
        export default pi => pi.on("before_agent_start", (event, ctx) => ({
          systemPrompt: event.systemPrompt + "\\nPROJECT_TRUSTED=" + ctx.isProjectTrusted(),
        }));
      `);
      server.reset("Trust checked");
      const result = await runMito(bin, ["-p", "--no-session", "--no-approve", "Check project trust"], ie);
      assert(result.exitCode === 0 && server.requests.length === 1, result.stdout + result.stderr);
      const system = allSystemText(server.requests[0]);
      assert(system.split("\n").includes("PROJECT_TRUSTED=false"), system);
    });

    await isolated("[#20405] local package manifest resolves both extension and skill paths", async ie => {
      const pkg = join(ie.cwd, "manifest-package");
      const skill = join(pkg, "skills", "my-skill", "SKILL.md");
      writeText(join(pkg, "package.json"), JSON.stringify({
        name: "manifest-package", pi: { extensions: ["./src/index.ts"], skills: ["./skills"] },
      }));
      writeText(join(pkg, "src", "index.ts"), makeExtToolCode("manifest_tool", "Tool from a manifest path"));
      writeText(skill, skillText("my-skill", "Skill from a manifest directory"));
      setSettings(ie, { packages: [pkg] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check manifest resources");
      assertTools(req, ["manifest_tool"]);
      const system = allSystemText(req);
      assert(system.includes("<name>my-skill</name>") && system.includes(`<location>${skill}</location>`), system);
    });

    await isolated("[#20412] package skill discovery stops at the first SKILL.md", async ie => {
      const pkg = join(ie.cwd, "skill-root-pkg");
      const root = join(pkg, "skills", "root-skill");
      writeText(join(root, "SKILL.md"), skillText("root-skill", "Root skill"));
      writeText(join(root, "nested-skill", "SKILL.md"), skillText("nested-skill", "Nested skill"));
      setSettings(ie, { packages: [pkg] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check package skill discovery");
      const system = allSystemText(req);
      assert(system.includes(`<location>${join(root, "SKILL.md")}</location>`), system);
      assert(!system.includes("<name>nested-skill</name>"), system);
    });

    await isolated("[#20463] user prompt pattern excludes only the matching template", async ie => {
      writeText(join(ie.agentDir, "prompts", "review.md"), "Review code");
      writeText(join(ie.agentDir, "prompts", "explain.md"), "Explain code");
      const control = await runMitoPrompt(bin, ie, server, [], "/explain");
      deepStrictEqual(allUserText(control.req), "Explain code");
      setSettings(ie, { prompts: ["prompts", "!explain.md"] });
      for (const [input, expected] of [["/review", "Review code"], ["/explain", "/explain"]]) {
        const { req } = await runMitoPrompt(bin, ie, server, [], input);
        deepStrictEqual(allUserText(req), expected);
      }
    });

    await isolated("[#20833] context overrides win per directory and preserve ancestor order", async ie => {
      const service = join(ie.cwd, "service");
      const files = [
        [join(ie.agentDir, "AGENTS.override.md"), "GLOBAL_OVERRIDE"],
        [join(ie.cwd, "AGENTS.md"), "PROJECT_INSTRUCTIONS"],
        [join(service, "AGENTS.override.md"), "SERVICE_OVERRIDE"],
      ];
      for (const [path, content] of files) writeText(path, content);
      writeText(join(ie.agentDir, "AGENTS.md"), "SHADOWED_GLOBAL");
      writeText(join(service, "AGENTS.md"), "SHADOWED_SERVICE");
      const { req } = await runMitoPrompt(bin, { ...ie, cwd: service }, server, [], "Check layered context");
      const system = allSystemText(req);
      const positions = files.map(([path, content]) =>
        system.indexOf(`<project_instructions path="${path}">\n${content}\n</project_instructions>`));
      assert(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2], system);
      assert(!system.includes("SHADOWED_"), system);
    });

    await isolated("[#20836] project SYSTEM.md supplies the system preamble", async ie => {
      const projectPrompt = "You are a helpful project assistant.";
      writeText(join(ie.agentDir, "SYSTEM.md"), "Global system fallback.");
      writeText(join(ie.cwd, ".pi", "SYSTEM.md"), projectPrompt);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check the project system prompt");
      const system = allSystemText(req);
      deepStrictEqual(system.split("\n")[0], projectPrompt);
      assert(!system.includes("Global system fallback."), system);
    });

    for (const [title, symlink] of [
      ["[#20862] ancestor context symlink loads the global file once", true],
      ["[#20863] distinct context files with identical content both load", false],
    ] as const) {
      await isolated(title, async ie => {
        const global = join(ie.agentDir, "AGENTS.md");
        const project = join(ie.cwd, "AGENTS.md");
        const content = "SAME_CONTEXT_INSTRUCTIONS";
        writeText(global, content);
        if (symlink) symlinkSync(global, project);
        else writeText(project, content);
        const { req } = await runMitoPrompt(bin, ie, server, [], "Check context identity");
        const system = allSystemText(req);
        const paths = Array.from(system.matchAll(/<project_instructions path="([^"]+)">/g), match => match[1]);
        deepStrictEqual(paths.filter(path => path === global || path === project), symlink ? [global] : [global, project]);
        deepStrictEqual(system.split(content).length - 1, symlink ? 1 : 2);
      });
    }

    for (const [title, dir, name, yaml, description] of [
      ["[#21247] skill name may differ from its parent directory",
        "name-mismatch", "different-name", "description: A valid description.", "A valid description."],
      ["[#21251] unknown skill frontmatter fields do not affect discovery",
        "unknown-field", "unknown-field", "description: A valid description.\nextra-field: unused", "A valid description."],
      ["[#21256] literal skill description preserves newlines from YAML",
        "multiline-description", "multiline-description",
        "description: |-\n  This is a multiline description.\n  The second line stays separate.",
        "This is a multiline description.\nThe second line stays separate."],
    ] as const) {
      await isolated(title, async ie => {
        const path = join(ie.agentDir, "skills", dir, "SKILL.md");
        writeText(path, `---\nname: ${name}\n${yaml}\n---\nSkill body.\n`);
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check skill metadata");
        const system = allSystemText(req);
        deepStrictEqual(system.match(/<name>[^<]*<\/name>/g), [`<name>${name}</name>`]);
        assert(system.includes(`<description>${description}</description>`), system);
        assert(system.includes(`<location>${path}</location>`), system);
        deepStrictEqual(res.stderr.trim(), "");
      });
    }

    const longArgumentList = Array.from({ length: 100 }, (_, index) => `arg${index}`).join(" ");
    for (const [title, expansions] of [
      ["[#20698] prompt expands all one hundred arguments in order", [
        ["$ARGUMENTS", longArgumentList, longArgumentList],
      ]],
      ["[#20706] prompt wildcard defaults apply only when arguments are absent", [
        ['${@:-default}\n${ARGUMENTS:-default}', "", "default\ndefault"],
        ['${@:-default}\n${ARGUMENTS:-default}', "This would be the arguments",
          "This would be the arguments\nThis would be the arguments"],
      ]],
      ["[#20721] prompt slices do not recursively expand placeholders in the arguments", [
        ['${@:1}', '${@:2} test', '${@:2} test'],
        ['${@:2}', 'a ${@:3} c', '${@:3} c'],
      ]],
      ["[#20727] prompt expands multiple slices independently", [
        ['${@:1:1} and ${@:2}', "a b c", "a and b c"],
        ['${@:1:2} vs ${@:3:2}', "a b c d e", "a b vs c d"],
      ]],
      ["[#20729] prompt slices preserve special characters in argument values", [
        ['${@:2}', "cmd $100 @user #tag", "$100 @user #tag"],
      ]],
      ["[#20731] prompt combines positional, slice, and wildcard expansion", [
        ['Run $1 on ${@:2:2}, then process $@', "eslint file1.ts file2.ts file3.ts",
          "Run eslint on file1.ts file2.ts, then process eslint file1.ts file2.ts file3.ts"],
      ]],
    ] as const) {
      await isolated(title, async ie => {
        const template = join(ie.agentDir, "prompts", "expand.md");
        for (const [body, args, expected] of expansions) {
          writeText(template, body);
          const { req } = await runMitoPrompt(bin, ie, server, [], args ? `/expand ${args}` : "/expand");
          deepStrictEqual(allUserText(req), expected);
        }
      });
    }

    // Batch 8 exercises extension dispatch and installed resources at the provider boundary.
    await isolated("[#19596] a discovered manifest silently skips a missing extension entry", async ie => {
      const pkg = join(ie.agentDir, "extensions", "manifest");
      writeText(join(pkg, "package.json"), JSON.stringify({ pi: { extensions: ["./exists.ts", "./missing.ts"] } }));
      writeText(join(pkg, "exists.ts"), makeExtToolCode("manifest_exists", "Present manifest entry"));
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check manifest entries");
      assertTools(req, ["manifest_exists"]);
      deepStrictEqual(res.stderr.trim(), "");
    });

    await isolated("[#19605] a discovered module with only a named export has no extension factory", async ie => {
      const path = join(ie.agentDir, "extensions", "named-only.ts");
      writeText(path, makeExtToolCode("named_factory", "Named factory").replace("export default function", "export function namedFactory"));
      writeText(join(ie.agentDir, "extensions", "working.ts"), makeExtToolCode("working_factory", "Valid factory"));
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check discovered factories");
      assertTools(req, ["working_factory"], ["named_factory"]);
      const errors = res.stderr.split("\n").filter(line => line.includes(path) && line.includes("factory function"));
      deepStrictEqual(errors.length, 1, res.stderr);
    });

    await isolated("[#19633] duplicate discovered tools retain the first definition", async ie => {
      const extensions = join(ie.agentDir, "extensions");
      writeText(join(extensions, "a-first.ts"), makeExtToolCode("shared", "First discovered definition"));
      writeText(join(extensions, "b-second.ts"), makeExtToolCode("shared", "Second discovered definition"));
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check the shared tool");
      assertTools(req, ["shared"]);
      const definitions = req.tools.map(tool => tool.function as Record<string, unknown>);
      deepStrictEqual(definitions.find(tool => tool.name === "shared")?.description, "First discovered definition");
    });

    for (const [title, handlers, first, second] of [
      ["[#19664] an agent_end handler can unsubscribe itself without skipping its neighbor", `
        const unsubscribe = pi.on("agent_end", () => { visit("A"); unsubscribe(); });
        pi.on("agent_end", () => visit("B"));
      `, "AB", "ABB"],
      ["[#19666] agent_end dispatch finishes its snapshot after a pending handler is removed", `
        pi.on("agent_end", () => { visit("A"); stopB(); });
        const stopB = pi.on("agent_end", () => visit("B"));
        pi.on("agent_end", () => visit("C"));
      `, "ABC", "ABCAC"],
      ["[#19667] a handler added during agent_end runs starting with the next dispatch", `
        pi.on("agent_end", () => { visit("A"); pi.on("agent_end", () => visit("C")); });
        pi.on("agent_end", () => visit("B"));
      `, "AB", "ABABC"],
    ] as const) {
      await isolated(title, async ie => {
        const trace = join(ie.root, "agent-end.log");
        writeText(join(ie.cwd, "subscriptions.js"), `
          import { appendFileSync } from "node:fs";
          export default function (pi) {
            const visit = name => appendFileSync(${JSON.stringify(trace)}, name);
            ${handlers}
          }
        `);
        server.reset("Turn completed", (_req, index) => ({ text: `SUBSCRIPTION_REPLY_${index}` }));
        await runTui(bin, ie, ["-e", "subscriptions.js"], async tty => {
          for (const [index, expected] of [first, second].entries()) {
            tty.write(`Check extension subscriptions on turn ${index + 1}\r`);
            await tty.waitForIdleAfter(`SUBSCRIPTION_REPLY_${index}`);
            await tty.waitFor(expected, () => existsSync(trace) ? readFileSync(trace, "utf8") : "");
            deepStrictEqual(readFileSync(trace, "utf8"), expected);
          }
        });
        deepStrictEqual(readFileSync(trace, "utf8"), second);
        deepStrictEqual(server.requests.length, 2);
      });
    }

    await isolated("[#20406] leading tilde in a package manifest resolves inside that package", async ie => {
      const pkg = join(ie.cwd, "tilde-package");
      writeText(join(pkg, "package.json"), JSON.stringify({
        pi: { extensions: ["~extensions/main.ts", "~/extensions/alt.ts"], skills: ["~skills", "~/skills"] },
      }));
      writeText(join(pkg, "~extensions", "main.ts"), makeExtToolCode("literal_tilde_prefix", "Tilde extension directory"));
      writeText(join(pkg, "~", "extensions", "alt.ts"), makeExtToolCode("literal_tilde_directory", "Tilde directory component"));
      writeText(join(ie.home, "extensions", "alt.ts"), makeExtToolCode("incorrect_home_extension", "Home decoy"));
      const skills = [
        ["direct-skill", join(pkg, "~skills", "direct-skill", "SKILL.md")],
        ["slash-skill", join(pkg, "~", "skills", "slash-skill", "SKILL.md")],
      ];
      for (const [name, path] of skills) writeText(path, skillText(name, name));
      setSettings(ie, { packages: [pkg] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check tilde paths");
      assertTools(req, ["literal_tilde_prefix", "literal_tilde_directory"], ["incorrect_home_extension"]);
      const system = allSystemText(req);
      for (const [name, path] of skills) {
        assert(system.includes(`<name>${name}</name>`) && system.includes(`<location>${path}</location>`), system);
      }
    });

    await isolated("[#20439] dot-relative package sources resolve to local directories", async ie => {
      for (const [source, name] of [
        ["./packages/agent-timers", "workspace_timers"],
        ["../packages/agent-timers", "parent_timers"],
      ]) {
        writeText(join(ie.cwd, source, "extensions", "timer.ts"), makeExtToolCode(name, "Local timer"));
        const installed = await runMito(bin, ["install", source], ie, { PI_OFFLINE: "1" });
        assert(installed.exitCode === 0, installed.stdout + installed.stderr);
      }
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check both local packages");
      assertTools(req, ["workspace_timers", "parent_timers"]);
    });

    await isolated("[#20444] remove accepts the equivalent absolute path with a trailing slash", async ie => {
      const relative = "./remove-local-pkg";
      const pkg = join(ie.cwd, relative);
      writeText(join(pkg, "extensions", "index.ts"), makeExtToolCode("removable_package_tool", "Removable package"));
      const installed = await runMito(bin, ["install", relative], ie);
      assert(installed.exitCode === 0, installed.stdout + installed.stderr);
      assertTools((await runMitoPrompt(bin, ie, server, [], "Before removal")).req, ["removable_package_tool"]);
      const removed = await runMito(bin, ["remove", pkg + "/"], ie);
      assert(removed.exitCode === 0, removed.stdout + removed.stderr);
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages ?? [], []);
      assertTools((await runMitoPrompt(bin, ie, server, [], "After removal")).req, [], ["removable_package_tool"]);
    });

    await isolated("[#20464] skill exclusion glob matches the skill directory", async ie => {
      const skills = join(ie.agentDir, "skills");
      const good = join(skills, "good-skill", "SKILL.md");
      const bad = join(skills, "bad-skill", "SKILL.md");
      writeText(good, skillText("good-skill", "Retained skill"));
      writeText(bad, skillText("bad-skill", "Excluded skill"));
      const initial = await runMitoPrompt(bin, ie, server, [], "Before applying exclusions");
      assert(allSystemText(initial.req).includes(`<location>${bad}</location>`), allSystemText(initial.req));
      setSettings(ie, { skills: ["skills", "!**/bad-skill"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check skill exclusion");
      const system = allSystemText(req);
      assert(system.includes(`<location>${good}</location>`) && !system.includes("bad-skill"), system);
    });

    await isolated("[#20466] a manifest glob excludes a matching extension in a dependency directory", async ie => {
      const pkg = join(ie.cwd, "glob-package");
      writeText(join(pkg, "package.json"), JSON.stringify({
        pi: { extensions: ["extensions", "node_modules/dep/extensions", "!**/skip.ts"] },
      }));
      writeText(join(pkg, "extensions", "local.ts"), makeExtToolCode("local_entry", "Package extension"));
      for (const name of ["remote", "skip"]) {
        writeText(join(pkg, "node_modules", "dep", "extensions", name + ".ts"),
          makeExtToolCode(name + "_entry", "Dependency extension"));
      }
      setSettings(ie, { packages: [pkg] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check manifest dependency paths");
      assertTools(req, ["local_entry", "remote_entry"], ["skip_entry"]);
    });

    await isolated("[#20477] a top-level exact inclusion restores one extension after glob exclusion", async ie => {
      for (const name of ["keep", "excluded", "force_back"]) {
        writeText(join(ie.agentDir, "extensions", name + ".ts"), makeExtToolCode(name + "_entry", "Glob candidate"));
      }
      setSettings(ie, { extensions: ["extensions", "!extensions/*.ts", "+extensions/force_back.ts"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check exact inclusion");
      assertTools(req, ["force_back_entry"], ["keep_entry", "excluded_entry"]);
    });

    await isolated("[#20824] skill discovery ignores companion markdown without emitting a diagnostic", async ie => {
      const dir = join(ie.agentDir, "skills", "pi-skills", "browser-tools");
      const skill = join(dir, "SKILL.md");
      writeText(skill, skillText("browser-tools", "Browser tools"));
      writeText(join(dir, "EFFICIENCY.md"), "No frontmatter here");
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check companion markdown");
      const system = allSystemText(req);
      assert(system.includes(`<location>${skill}</location>`) && !system.includes("EFFICIENCY.md"), system);
      deepStrictEqual(res.stderr.trim(), "");
    });

    await isolated("[#20826] invalid prompt frontmatter warns with its location while its sibling expands", async ie => {
      const invalid = join(ie.agentDir, "prompts", "invalid.md");
      writeText(invalid, "---\ndescription: Broken: unquoted colon\n---\nDo something.\n");
      writeText(join(ie.agentDir, "prompts", "valid.md"), "Valid prompt content.");
      const valid = await runMitoPrompt(bin, ie, server, [], "/valid");
      deepStrictEqual(allUserText(valid.req), "Valid prompt content.");
      const warnings = valid.res.stderr.split("\n").filter(line => line.includes(invalid));
      deepStrictEqual(warnings.length, 1, valid.res.stderr);
      assert(warnings[0].startsWith("Warning:") && warnings[0].includes("line 1, column 14"), valid.res.stderr);
      const rejected = await runMitoPrompt(bin, ie, server, [], "/invalid");
      deepStrictEqual(allUserText(rejected.req), "/invalid");
    });

    await isolated("[#20838] project APPEND_SYSTEM.md appears in the provider system prompt", async ie => {
      const preamble = "Local project preamble.";
      const append = "Additional project instructions.";
      writeText(join(ie.cwd, ".pi", "SYSTEM.md"), preamble);
      writeText(join(ie.cwd, ".pi", "APPEND_SYSTEM.md"), append);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check appended instructions");
      const system = allSystemText(req);
      assert(system.startsWith(preamble) && system.indexOf(append) > preamble.length, system);
    });

    await isolated("[#20850] explicit skill directory remains active with default skill discovery disabled", async ie => {
      const dir = join(ie.root, "custom-skills");
      const skill = join(dir, "custom.md");
      writeText(skill, skillText("custom", "Custom skill"));
      writeText(join(ie.agentDir, "skills", "auto-skill", "SKILL.md"), skillText("auto-skill", "Default skill"));
      const { req } = await runMitoPrompt(bin, ie, server, ["--no-skills", "--skill", dir], "Check explicit skills");
      const system = allSystemText(req);
      deepStrictEqual(system.match(/<name>[^<]*<\/name>/g), ["<name>custom</name>"]);
      assert(system.includes(`<location>${skill}</location>`), system);
    });

    await isolated("[#21254] a skill file without frontmatter is skipped with a description warning", async ie => {
      const path = join(ie.agentDir, "skills", "no-frontmatter", "SKILL.md");
      writeText(path, "Ordinary markdown without skill metadata.");
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check skill diagnostics");
      assert(!allSystemText(req).includes("<available_skills>"), allSystemText(req));
      assert(res.stderr.includes(path) && res.stderr.includes("description is required"), res.stderr);
    });

    await isolated("[#21266] skill XML escapes angle brackets, ampersands, and quotes", async ie => {
      const path = join(ie.agentDir, "skills", "xml-skill", "SKILL.md");
      writeText(path, skillText("xml-skill", `'A skill with <special> & "characters".'`));
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check skill XML escaping");
      const system = allSystemText(req);
      assert(system.includes("<description>A skill with &lt;special&gt; &amp; &quot;characters&quot;.</description>"), system);
    });

    await isolated("[#21269] a manual-only skill leaves no skills section in the system prompt", async ie => {
      const path = join(ie.agentDir, "skills", "hidden-skill", "SKILL.md");
      writeText(path, "---\nname: hidden-skill\ndescription: A hidden skill.\ndisable-model-invocation: true\n---\nManual skill instructions.");
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check manual-only skills");
      const system = allSystemText(req);
      assert(!system.includes("<available_skills>") && !system.includes("hidden-skill"), system);
      const manual = await runMitoPrompt(bin, ie, server, [], "/skill:hidden-skill");
      assert(allUserText(manual.req).includes("Manual skill instructions."), allUserText(manual.req));
    });

    for (const [title, body, inputs] of [
      ["[#20671] wildcard arguments are substituted once", "$ARGUMENTS/$@",
        [["$1 $ARGUMENTS", "$1 $ARGUMENTS/$1 $ARGUMENTS"], ["$100 $1", "$100 $1/$100 $1"]]],
      ["[#20683] quoted positional values preserve newlines and tabs", "$1 $2",
        [['"line1\nline2" "tab\tthere"', "line1\nline2 tab\tthere"]]],
      ["[#20711] a fallback containing a placeholder remains literal", '${1:-$ARGUMENTS}/${3:-$ARGUMENTS}',
        [["a b", "a/$ARGUMENTS"]]],
      ["[#20718] a zero-length slice expands to empty", '[${@:2:0}]/[${@:1:0}]',
        [["a b c", "[]/[]"], ["a b", "[]/[]"]]],
      ["[#20728] slicing preserves quoted multiword values", '${@:2}',
        [['cmd "first arg" "second arg"', "first arg second arg"]]],
      ["[#20752] empty quoted arguments keep the next argument in position two", 'Review $2. Focus: ${1:-correctness}.',
        [['"" src/index.ts', "Review src/index.ts. Focus: correctness."],
          ["'' src/index.ts", "Review src/index.ts. Focus: correctness."]]],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "prompts", "batch-eight.md"), body);
        for (const [args, expected] of inputs) {
          const { req } = await runMitoPrompt(bin, ie, server, [], `/batch-eight ${args}`);
          deepStrictEqual(allUserText(req), expected);
        }
      });
    }

    // Batch 9 checks resource origins through RPC and prompt expansion at the provider.
    async function batchNineCommands(ie: IsolatedEnv) {
      const rpc = new LiveRpcClient(bin, ie, ["--no-session", "--approve"]);
      try {
        rpc.send({ id: "batch-nine-catalog", type: "get_commands" });
        const response = await rpc.waitForResponse("batch-nine-catalog");
        assert(response.success === true, JSON.stringify(response));
        const data = response.data as { commands?: Array<{ name: string; source: string; path?: string }> };
        assert(Array.isArray(data.commands), JSON.stringify(response));
        return data.commands;
      } finally {
        await rpc.close();
      }
    }

    for (const [title, files, manifest, expected] of [
      ["[#19586] discovery loads a subdirectory with only a JavaScript index",
        ["js-only/index.js", "js-only/helper.js"], undefined, ["js-only/index.js"]],
      ["[#19592] discovery falls back to index.ts when package.json has no pi field",
        ["plain/index.ts", "plain/helper.ts"], { name: "plain", version: "1.0.0" }, ["plain/index.ts"]],
    ] as const) {
      await isolated(title, async ie => {
        const extensions = join(ie.cwd, ".pi", "extensions");
        for (const [index, file] of files.entries()) {
          writeText(join(extensions, file), commandExtension("discovered-" + index, file, false));
        }
        if (manifest) writeText(join(extensions, files[0].split("/")[0], "package.json"), JSON.stringify(manifest));
        const commands = await batchNineCommands(ie);
        deepStrictEqual(commands.filter(command => command.name.startsWith("discovered-"))
          .map(command => [command.source, command.path]).sort(),
        expected.map(file => ["extension", join(extensions, file)]).sort());
      });
    }

    await isolated("[#20828] symlinked extension directories register once under the project path", async ie => {
      const shared = join(ie.root, "shared-extensions");
      const project = join(ie.cwd, ".pi", "extensions");
      writeText(join(shared, "shared.ts"), `
        import { appendFileSync } from "node:fs";
        export default function(pi) {
          appendFileSync("shared-init.log", "initialized\\n");
          pi.registerCommand("shared", { description: "shared command", handler() {} });
        }
      `);
      mkdirSync(join(ie.cwd, ".pi"));
      symlinkSync(shared, join(ie.agentDir, "extensions"), "dir");
      symlinkSync(shared, project, "dir");
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => /^shared(?::\d+)?$/.test(command.name)),
        [{ name: "shared", description: "shared command", source: "extension", path: join(project, "shared.ts") }]);
      deepStrictEqual(readFileSync(join(ie.cwd, "shared-init.log"), "utf8"), "initialized\n");
    });

    await isolated("[#20391] a directory in extensions settings honors its manifest entry list", async ie => {
      const pkg = join(ie.root, "configured-extensions");
      writeText(join(pkg, "package.json"), JSON.stringify({
        pi: { extensions: ["./extensions/clip.ts", "./extensions/cost.ts"] },
      }));
      for (const name of ["clip", "cost", "helper"]) {
        writeText(join(pkg, "extensions", name + ".ts"), makeExtToolCode("manifest_" + name, name));
      }
      setSettings(ie, { extensions: [pkg] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check configured manifest");
      assertTools(req, ["manifest_clip", "manifest_cost"], ["manifest_helper"]);
    });

    await isolated("[#20471] a package extension filter excludes only the matching file", async ie => {
      const pkg = join(ie.root, "filtered-package");
      for (const name of ["foo", "bar", "baz"]) {
        writeText(join(pkg, "extensions", name + ".ts"), makeExtToolCode("filtered_" + name, name));
      }
      setSettings(ie, { packages: [pkg] });
      const before = await runMitoPrompt(bin, ie, server, [], "Check unfiltered package");
      assertTools(before.req, ["filtered_foo", "filtered_bar", "filtered_baz"]);
      setSettings(ie, { packages: [{ source: pkg, extensions: ["!**/baz.ts"], skills: [], prompts: [], themes: [] }] });
      const after = await runMitoPrompt(bin, ie, server, [], "Check filtered package");
      assertTools(after.req, ["filtered_foo", "filtered_bar"], ["filtered_baz"]);
    });

    await isolated("[#20487] distinct global and project packages both contribute extensions", async ie => {
      const global = join(ie.root, "global-package");
      const project = join(ie.root, "project-package");
      writeText(join(global, "extensions", "global.ts"), makeExtToolCode("global_package_tool", "Global package"));
      writeText(join(project, "extensions", "project.ts"), makeExtToolCode("project_package_tool", "Project package"));
      setSettings(ie, { packages: [global] });
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: [project] }));
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check both package scopes");
      assertTools(req, ["global_package_tool", "project_package_tool"]);
    });

    await isolated("[#20825] a user prompt is discovered with its source path and expands by name", async ie => {
      const path = join(ie.agentDir, "prompts", "my-prompt.md");
      writeText(path, "---\ndescription: A test prompt\n---\nPrompt content");
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.source === "prompt"),
        [{ name: "my-prompt", description: "A test prompt", source: "prompt", path }]);
      const { req } = await runMitoPrompt(bin, ie, server, [], "/my-prompt");
      deepStrictEqual(allUserText(req), "Prompt content");
    });

    await isolated("[#20832] discovered AGENTS.md enters the system prompt with its path", async ie => {
      const path = join(ie.cwd, "AGENTS.md");
      const content = "# Project Guidelines\n\nBe helpful.";
      writeText(path, content);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check project guidelines");
      const system = allSystemText(req);
      assert(system.includes(`<project_instructions path="${path}">\n${content}\n</project_instructions>`), system);
    });

    for (const [title, gitDirName, expected] of [
      ["[#20870] nested worktrees inherit context above the main repo", ".git", ["outer", "worktree"]],
      ["[#20869] bare worktrees retain context from the enclosing directory", ".bare", ["outer", "main", "worktree"]],
    ] as const) {
      await isolated(title, async ie => {
        const main = join(ie.cwd, "main");
        const worktree = join(main, "worktrees", "feature");
        const commonGitDir = join(main, gitDirName);
        const worktreeGitDir = join(commonGitDir, "worktrees", "feature");
        writeText(join(commonGitDir, "HEAD"), "ref: refs/heads/main\n");
        writeText(join(worktreeGitDir, "HEAD"), "ref: refs/heads/feature\n");
        writeText(join(worktreeGitDir, "commondir"), "../..\n");
        writeText(join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);

        const context = new Map<string, string>();
        for (const [name, dir] of [["outer", ie.cwd], ["main", main], ["worktree", worktree]]) {
          const path = join(dir, "AGENTS.md");
          const instructions = `Instructions for ${name}.`;
          writeText(path, instructions);
          context.set(name, `<project_instructions path="${path}">\n${instructions}\n</project_instructions>`);
        }
        const cwd = join(worktree, "src");
        mkdirSync(cwd);
        const { req } = await runMitoPrompt(bin, { ...ie, cwd }, server, [], "Check inherited context");
        const blocks = allSystemText(req).match(/<project_instructions path="[^"]+">[\s\S]*?<\/project_instructions>/g) ?? [];
        deepStrictEqual(blocks.filter(block => block.startsWith(`<project_instructions path="${ie.cwd}/`)),
          expected.map(name => context.get(name)));
      });
    }

    for (const [title, name, warning] of [
      ["[#21248] invalid skill name characters produce a warning and preserve discovery", "Invalid_Name", "invalid characters"],
      ["[#21249] a skill name longer than 64 characters produces a warning and preserves discovery",
        "a".repeat(65), "exceeds 64 characters"],
      ["[#21257] consecutive hyphens in a skill name produce a warning and preserve discovery",
        "two--hyphens", "consecutive hyphens"],
    ]) {
      await isolated(title, async ie => {
        const path = join(ie.agentDir, "skills", name, "SKILL.md");
        writeText(path, skillText(name, "Discoverable skill."));
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check skill name diagnostics");
        deepStrictEqual(allSystemText(req).match(/<name>[^<]*<\/name>/g), [`<name>${name}</name>`]);
        assert(res.stderr.split("\n").some(line => line.includes(path) && line.includes(warning)), res.stderr);
      });
    }

    for (const [title, frontmatter, warning] of [
      ["[#21250] frontmatter without a description warns and skips the skill",
        "name: broken-skill", "description is required"],
      ["[#21255] invalid skill YAML warns with a line number and skips the skill",
        "name: broken-skill\ndescription: [unclosed bracket", "at line"],
    ]) {
      await isolated(title, async ie => {
        const path = join(ie.agentDir, "skills", "broken-skill", "SKILL.md");
        writeText(path, `---\n${frontmatter}\n---\nSkill body.\n`);
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check invalid skill diagnostics");
        assert(!allSystemText(req).includes("<available_skills>"), allSystemText(req));
        assert(res.stderr.split("\n").some(line => line.includes(path) && line.includes(warning)), res.stderr);
      });
    }

    await isolated("[#21260] a skill with no frontmatter name uses its parent directory name", async ie => {
      const path = join(ie.agentDir, "skills", "parent-name", "SKILL.md");
      writeText(path, "---\ndescription: A skill without a name field.\n---\nSkill body.\n");
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.source === "skill"),
        [{ name: "skill:parent-name", description: "A skill without a name field.", source: "skill", path }]);
    });

    await isolated("[#21265] skill activation instructions precede the skill XML", async ie => {
      writeText(join(ie.agentDir, "skills", "test-skill", "SKILL.md"), skillText("test-skill", "A test skill."));
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check skill instructions");
      const system = allSystemText(req);
      const xmlStart = system.indexOf("<available_skills>");
      assert(xmlStart >= 0, system);
      const intro = system.slice(0, xmlStart);
      assert(intro.includes("The following skills provide specialized instructions"), intro);
      assert(intro.includes("Use the read tool to load a skill's file"), intro);
    });

    for (const [title, body, inputs, separator = " "] of [
      ["[#20730] sliced arguments preserve Unicode", '${@:1}', [["日本語 🎉 café", "日本語 🎉 café"]]],
      ["[#20741] quoted empty arguments preserve their position and whitespace", "[$1][$2][$3] all=[$@]",
        [['"" " "', "[][ ][] all=[  ]"], ["a '' c", "[a][][c] all=[a  c]"], ['a ""', "[a][][] all=[a ]"]]],
      ["[#20746] mixed whitespace separates unquoted arguments", "[$1][$2][$3][$4]",
        [["a\n\n\tb  c", "[a][b][c][]"]]],
      ["[#20747] only an escaped enclosing quote loses its backslash", "[$1][$2][$3]",
        [['"quoted \\"text\\""', '[quoted "text"][][]'], ["'it\\'s here' next", "[it's here][next][]"],
          [String.raw`"C:\dir\file" '\\server\share'`, String.raw`[C:\dir\file][\\server\share][]`],
          [String.raw`"it's" 'a\"b'`, String.raw`[it's][a\"b][]`],
          [String.raw`say \"hi`, String.raw`[say][\"hi][]`]]],
      ["[#20748] apostrophes inside words leave argument boundaries intact", "[$1][$2][$3][$4][$5][$6]",
        [["why doesn't the user's cache work", "[why][doesn't][the][user's][cache][work]"],
          ["why doesn't this work", "[why][doesn't][this][work][][]"]]],
      ["[#20749] an unclosed quote remains literal", "[$1][$2][$3]",
        [["'tis the season", "['tis][the][season]"], ['say "hello world', '[say]["hello][world]'], ["a '", "[a]['][]"],
          [String.raw`"abc\"`, String.raw`["abc\"][][]`], [`"it's" 'x`, "[it's]['x][]"]]],
      ["[#20753] a prompt command splits its unquoted arguments across newlines", '- arg1: $1\n- rest: ${@:2}',
        [["label-2\n\nHere is some description #2.", "- arg1: label-2\n- rest: Here is some description #2."]]],
      ["[#20754] a newline can separate the prompt command from its first argument", "arg1: $1",
        [["label-2", "arg1: label-2"]], "\n"],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "prompts", "batch-nine.md"), body);
        for (const [args, expected] of inputs) {
          const { req } = await runMitoPrompt(bin, ie, server, [], ["/batch-nine", args].join(separator));
          deepStrictEqual(allUserText(req), expected);
        }
      });
    }

    // Batch 10 checks template expansion at the provider and resource registration through RPC.
    for (const [title, cases] of [
      ["[#20668] the named wildcard joins every argument", [["Test: $ARGUMENTS", "a b c", "Test: a b c"]]],
      ["[#20669] the short wildcard joins every argument", [["Test: $@", "a b c", "Test: a b c"]]],
      ["[#20672] a positional argument can precede the named wildcard", [["$1: $ARGUMENTS", "prefix a b", "prefix: prefix a b"]]],
      ["[#20673] a positional argument can precede the short wildcard", [["$1: $@", "prefix a b", "prefix: prefix a b"]]],
      ["[#20674] the named wildcard is empty without arguments", [["[Test: $ARGUMENTS]", "", "[Test: ]"]]],
      ["[#20675] the short wildcard is empty without arguments", [["[Test: $@]", "", "[Test: ]"]]],
      ["[#20676] a positional placeholder is empty without arguments", [["[Test: $1]", "", "[Test: ]"]]],
      ["[#20677] each occurrence of the named wildcard expands", [["$ARGUMENTS and $ARGUMENTS", "a b", "a b and a b"]]],
      ["[#20678] each occurrence of the short wildcard expands", [["$@ and $@", "a b", "a b and a b"]]],
      ["[#20680] positional and wildcard expansion preserve special argument characters", [
        ["$1 $2: $ARGUMENTS", "arg100 @user", "arg100 @user: arg100 @user"],
      ]],
      ["[#20681] missing numbered arguments preserve separating spaces", [["[$1 $2 $3 $4 $5]", "a b", "[a b   ]"]]],
      ["[#20682] the named wildcard preserves Unicode", [["$ARGUMENTS", "日本語 🎉 café", "日本語 🎉 café"]]],
      ["[#20684] adjacent positional placeholders expand without spacing", [["$1$2", "a b", "ab"]]],
      ["[#20688] the zero positional index expands to empty", [["[$0]", "a b", "[]"]]],
      ["[#20689] only the integer part of a decimal-looking placeholder is substituted", [["$1.5", "a", "a.5"]]],
      ["[#20690] the named wildcard expands within a word", [["pre$ARGUMENTS", "a b", "prea b"]]],
      ["[#20691] the short wildcard expands within a word", [["pre$@", "a b", "prea b"]]],
      ["[#20692] the named wildcard preserves an empty middle argument", [["$ARGUMENTS", 'a "" c', "a  c"]]],
      ["[#20693] quoted argument padding survives named wildcard expansion", [
        ["[$ARGUMENTS]", '"  leading" "trailing  "', "[  leading trailing  ]"],
      ]],
      ["[#20694] argument text resembling part of a placeholder stays literal", [
        ["Prefix $ARGUMENTS suffix", "ARGUMENTS", "Prefix ARGUMENTS suffix"],
      ]],
      ["[#20695] unrecognized dollar patterns remain literal", [["$A $$ $ $ARGS", "a", "$A $$ $ $ARGS"]]],
      ["[#20696] the named wildcard is case sensitive", [["$arguments $Arguments $ARGUMENTS", "a b", "$arguments $Arguments a b"]]],
      ["[#20700] multi-digit placeholders select arguments beyond nine", [
        ["$10 $12 $15", Array.from({ length: 15 }, (_, i) => `val${i}`).join(" "), "val9 val11 val14"],
      ]],
      ["[#20701] a backslash before a dollar placeholder is preserved", [[String.raw`Price: \$100`, "", "Price: \\"]]],
      ["[#20705] positional fallback fills a missing argument", [['List exactly ${1:-7} next steps', "", "List exactly 7 next steps"]]],
      ["[#20707] a supplied positional argument replaces the fallback", [['List exactly ${1:-7} next steps', "3", "List exactly 3 next steps"]]],
      ["[#20708] an explicitly empty positional argument uses its fallback", [['Mode: ${1:-brief}', '""', "Mode: brief"]]],
      ["[#20709] positional defaults apply independently", [
        ['${1:-7} ${2:-brief}', "", "7 brief"], ['${1:-7} ${2:-brief}', "3", "3 brief"],
        ['${1:-7} ${2:-brief}', "3 verbose", "3 verbose"],
      ]],
      ["[#20710] a supplied defaultable argument is expanded only once", [
        ['${1:-7}', "$ARGUMENTS", "$ARGUMENTS"], ['${1:-7}', "$1", "$1"],
      ]],
      ["[#20712] positional fallback text can contain spaces", [['${1:-seven steps}', "", "seven steps"]]],
      ["[#20713] positional fallback works beyond the last supplied argument", [['${3:-fallback}', "a b", "fallback"]]],
      ["[#20714] positional defaults coexist with ordinary and wildcard placeholders", [['$1 ${2:-x} $ARGUMENTS', "a", "a x a"]]],
      ["[#20716] slices honor their requested start and length", [
        ['${@:2:2}', "a b c d", "b c"], ['${@:1:1}', "a b c", "a"],
        ['${@:3:1}', "a b c d", "c"], ['${@:2:3}', "a b c d e", "b c d"],
      ]],
      ["[#20717] out-of-range slices expand to empty", [
        ['[${@:99}]', "a b", "[]"], ['[${@:5}]', "a b", "[]"], ['[${@:10:5}]', "a b", "[]"],
      ]],
      ["[#20719] a slice ends at the last argument even if the length is larger", [
        ['${@:2:99}', "a b c", "b c"], ['${@:1:10}', "a b", "a b"],
      ]],
      ["[#20720] slices and short wildcards expand independently", [
        ['${@:2} vs $@', "a b c", "b c vs a b c"], ['First: ${@:1:1}, All: $@', "x y z", "First: x, All: x y z"],
      ]],
      ["[#20723] a zero slice start includes all arguments", [['${@:0}', "a b c", "a b c"]]],
      ["[#20732] a slice can abut literal text on both sides", [['prefix${@:2}suffix', "a b c", "prefixb csuffix"]]],
      ["[#20737] mixed quote styles preserve individual arguments", [
        ["[$1][$2][$3]", `"double" 'single' "double again"`, "[double][single][double again]"],
      ]],
      ["[#20742] special characters survive parsing as separate arguments", [["[$1][$2][$3]", "$100 @user #tag", "[$100][@user][#tag]"]]],
      ["[#20744] a newline inside quotes remains inside the argument", [['[$1][$2]', '"line1\nline2" second', "[line1\nline2][second]"]]],
      ["[#20756] the documented component template expands quoted features", [
        ["Create a React component named $1 with features: $ARGUMENTS", 'Button "onClick handler" "disabled support"',
          "Create a React component named Button with features: Button onClick handler disabled support"],
      ]],
    ] as const) {
      await isolated(title, async ie => {
        const path = join(ie.agentDir, "prompts", "batch-ten.md");
        for (const [body, args, expected] of cases) {
          writeText(path, body);
          const prompt = args ? `/batch-ten ${args}` : "/batch-ten";
          const { req } = await runMitoPrompt(bin, ie, server, [], prompt);
          deepStrictEqual(allUserText(req), expected);
        }
      });
    }

    for (const [title, files, entries, expected] of [
      ["[#19584] direct JavaScript extensions are discovered", ["foo.js"], undefined, ["foo.js"]],
      ["[#19585] an index.ts file makes its immediate directory discoverable", ["my-extension/index.ts"], undefined, ["my-extension/index.ts"]],
      ["[#19587] discovery prefers index.ts over index.js in the same directory",
        ["my-extension/index.ts", "my-extension/index.js"], undefined, ["my-extension/index.ts"]],
      ["[#19588] a package manifest can select an extension below its src directory",
        ["my-package/src/entry.ts"], ["./src/entry.ts"], ["my-package/src/entry.ts"]],
      ["[#19590] discovery loads both entries declared in one package manifest",
        ["my-package/ext1.ts", "my-package/ext2.ts"], ["./ext1.ts", "./ext2.ts"], ["my-package/ext1.ts", "my-package/ext2.ts"]],
      ["[#19593] a directory containing only helper modules contributes no extensions",
        ["helpers/helper.ts", "helpers/utils.ts"], undefined, []],
      ["[#19594] discovery does not descend two levels to find an index",
        ["container/nested/index.ts"], undefined, []],
    ] as const) {
      await isolated(title, async ie => {
        const root = join(ie.agentDir, "extensions");
        const paths = files.map(file => join(root, file));
        for (const [index, path] of paths.entries()) {
          writeText(path, makeExtToolCode(`entry_${index}`, path,
            `pi.registerCommand("entry-${index}", { description: "Discovery probe", handler() {} });`));
        }
        if (entries) {
          writeText(join(root, "my-package", "package.json"), JSON.stringify({
            name: "my-package", pi: { extensions: entries },
          }));
        }
        const commands = await batchNineCommands(ie);
        deepStrictEqual(commands.filter(command => command.name.startsWith("entry-"))
          .map(command => command.path).sort(), expected.map(file => join(root, file)).sort());
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check discovered entries");
        deepStrictEqual(toolNames(req).filter(name => name.startsWith("entry_")).sort(),
          expected.map(file => `entry_${paths.indexOf(join(root, file))}`).sort());
        deepStrictEqual(res.stderr, "");
      });
    }

    await isolated("[#19591] a discovery manifest takes precedence over index.ts", async ie => {
      const pkg = join(ie.agentDir, "extensions", "my-package");
      writeText(join(pkg, "index.ts"), makeExtToolCode("from_index", "Fallback entry"));
      writeText(join(pkg, "custom.ts"), makeExtToolCode("from_custom", "Manifest entry",
        'pi.registerCommand("manifest-selection", { description: "Manifest entry", handler() {} });'));
      writeText(join(pkg, "package.json"), JSON.stringify({ name: "my-package", pi: { extensions: ["./custom.ts"] } }));
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.name === "manifest-selection"),
        [{ name: "manifest-selection", description: "Manifest entry", source: "extension", path: join(pkg, "custom.ts") }]);
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check manifest precedence");
      assertTools(req, ["from_custom"], ["from_index"]);
      deepStrictEqual(res.stderr, "");
    });

    for (const [title, name, code, diagnostic] of [
      ["[#19600] invalid extension source is reported with its path", "invalid.ts", "this is not valid javascript {{{{", "error"],
      ["[#19604] an extension initializer failure reports the thrown error and its path", "throws.ts",
        'export default function() { throw new Error("Init error!"); }', "Init error!"],
    ] as const) {
      await isolated(title, async ie => {
        const extensions = join(ie.agentDir, "extensions");
        const path = join(extensions, name);
        writeText(path, code);
        writeText(join(extensions, "working.ts"), makeExtToolCode("working_entry", "Working extension"));
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check extension startup errors");
        assertTools(req, ["working_entry"]);
        const errors = res.stderr.split("\n").filter(line => line.includes(path));
        deepStrictEqual(errors.length, 1, res.stderr);
        assert(errors[0].toLowerCase().includes(diagnostic.toLowerCase()), res.stderr);
      });
    }

    await isolated("[#19659] a later tool-result patch preserves earlier content and details", async ie => {
      const ext = join(ie.agentDir, "extensions");
      writeText(join(ext, "a.ts"), makeExtToolCode("partial_result", "Patch target", `
        pi.on("tool_result", () => ({
          content: [{ type: "text", text: "first" }],
          details: { source: "ext1" },
        }));
      `));
      writeText(join(ext, "b.ts"), 'export default pi => pi.on("tool_result", () => ({ isError: true }));');
      writeText(join(ext, "c.ts"), `
        import { writeFileSync } from "node:fs";
        export default pi => pi.on("tool_result", ({ content, details, isError }) => {
          writeFileSync("tool-result.json", JSON.stringify({ content, details, isError }));
        });
      `);
      const result = await runToolRound(ie, join(ext, "a.ts"), "partial_result", {});
      deepStrictEqual(result, "first");
      deepStrictEqual(readSettings(join(ie.cwd, "tool-result.json")), {
        content: [{ type: "text", text: "first" }], details: { source: "ext1" }, isError: true,
      });
    });

    for (const [title, remembered, fallback, flag, visible] of [
      ["[#20331] package list reads a remembered approval", true, undefined, undefined, true],
      ["[#20332] explicit denial takes precedence over remembered package-list approval", true, undefined, "--no-approve", false],
      ["[#20340] remembered denial takes precedence over default package-list approval", false, "always", undefined, false],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@project/pkg"] }));
        if (remembered !== undefined) writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: remembered }));
        if (fallback) setSettings(ie, { defaultProjectTrust: fallback });
        const args = flag ? ["list", flag] : ["list"];
        const res = await runMito(bin, args, ie);
        deepStrictEqual(res.exitCode, 0, res.stderr);
        deepStrictEqual([
          res.stdout.includes("Project packages:"),
          res.stdout.includes("npm:@project/pkg"),
          res.stdout.includes("No packages installed."),
        ], [visible, visible, !visible], res.stdout);
      });
    }

    for (const [title, project, stored] of [
      ["[#20442] global install stores a local package relative to global settings", false, "../workspace/local-pkg"],
      ["[#20443] project install stores a local package relative to project settings", true, "../local-pkg"],
    ] as const) {
      await isolated(title, async ie => {
        const pkg = join(ie.cwd, "local-pkg");
        writeText(join(pkg, "extensions", "index.ts"), makeExtToolCode("installed_local", "Local package"));
        const args = project ? ["install", "-l", "./local-pkg"] : ["install", "./local-pkg"];
        const res = await runMito(bin, args, ie);
        deepStrictEqual(res.exitCode, 0, res.stderr);
        const dir = project ? join(ie.cwd, ".pi") : ie.agentDir;
        deepStrictEqual(readSettings(join(dir, "settings.json")).packages, [stored]);
        const { req } = await runMitoPrompt(bin, ie, server, [], "Check the installed package");
        assertTools(req, ["installed_local"]);
      });
    }

    for (const [title, global, patterns, loaded] of [
      ["[#20461] a global extension exclusion leaves the other entry enabled", true,
        ["extensions", "!**/beta.ts"], ["alpha", "gamma"]],
      ["[#20473] a package combines positive globs with an exclusion", false,
        ["**/alpha.ts", "**/beta.ts", "!**/beta.ts"], ["alpha"]],
      ["[#20474] a package filter accepts an exact entry path", false,
        ["extensions/alpha.ts"], ["alpha"]],
      ["[#20484] a top-level force-exclusion wins over force-inclusion", true,
        ["extensions", "+extensions/alpha.ts", "-extensions/alpha.ts"], ["beta", "gamma"]],
      ["[#20485] a package force-exclusion wins over both a glob and an exact inclusion", false,
        ["extensions/*.ts", "+extensions/alpha.ts", "-extensions/alpha.ts"], ["beta", "gamma"]],
    ] as const) {
      await isolated(title, async ie => {
        const root = global ? ie.agentDir : join(ie.root, "ext-package");
        for (const name of ["alpha", "beta", "gamma"]) {
          writeText(join(root, "extensions", name + ".ts"), makeExtToolCode(name + "_candidate", name));
        }
        setSettings(ie, global ? { extensions: patterns } : { packages: [{ source: root, extensions: patterns }] });
        const { req } = await runMitoPrompt(bin, ie, server, [], "Check extension filters");
        deepStrictEqual(toolNames(req).filter(name => name.endsWith("_candidate")).sort(),
          loaded.map(name => name + "_candidate").sort());
      });
    }

    await isolated("[#20483] a force-included prompt survives a directory-wide exclusion", async ie => {
      for (const name of ["review", "explain", "debug"]) {
        writeText(join(ie.agentDir, "prompts", name + ".md"), `Template for ${name}`);
      }
      setSettings(ie, { prompts: ["prompts", "!prompts/*.md", "+prompts/debug.md"] });
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.source === "prompt").map(command => command.name), ["debug"]);
      const { req } = await runMitoPrompt(bin, ie, server, [], "/debug");
      deepStrictEqual(allUserText(req), "Template for debug");
    });

    for (const [title, files, expected] of [
      ["[#20386] a root Markdown file in the user skill directory is discovered",
        [["single-file.md", "single-file", "A root markdown skill"]], ["single-file"]],
      ["[#21252] skill discovery reaches a nested skill folder",
        [["nested/child-skill/SKILL.md", "child-skill", "Nested skill."]], ["child-skill"]],
      ["[#21253] a root SKILL.md stops discovery below that directory", [
        ["root-skill-preferred/SKILL.md", "root-skill-preferred", "Root skill should win."],
        ["root-skill-preferred/nested/SKILL.md", "nested", "Nested skill should be ignored."],
      ], ["root-skill-preferred"]],
      ["[#21267] multiple model-invocable skills produce separate XML entries", [
        ["skill-one/SKILL.md", "skill-one", "First skill."], ["skill-two/SKILL.md", "skill-two", "Second skill."],
      ], ["skill-one", "skill-two"]],
    ] as const) {
      await isolated(title, async ie => {
        const skills = join(ie.agentDir, "skills");
        for (const [file, name, description] of files) writeText(join(skills, file), skillText(name, description));
        const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check skill discovery");
        const system = allSystemText(req);
        const entries = system.match(/<skill>[\s\S]*?<\/skill>/g) ?? [];
        deepStrictEqual(entries.length, expected.length);
        for (const name of expected) {
          const fixture = files.find(([, skill]) => skill === name);
          assert(fixture, name);
          assert(entries.some(entry => entry.includes(`<name>${name}</name>`) &&
            entry.includes(`<description>${fixture[2]}</description>`) &&
            entry.includes(`<location>${join(skills, fixture[0])}</location>`)), system);
        }
        deepStrictEqual(res.stderr, "");
      });
    }

    await isolated("[#21268] a manual-only skill stays out of XML alongside a visible skill", async ie => {
      writeText(join(ie.agentDir, "skills", "visible-skill", "SKILL.md"), skillText("visible-skill", "A visible skill."));
      const hidden = join(ie.agentDir, "skills", "hidden-skill", "SKILL.md");
      writeText(hidden, "---\nname: hidden-skill\ndescription: A hidden skill.\ndisable-model-invocation: true\n---\nManual.");
      const { req } = await runMitoPrompt(bin, ie, server, [], "Check model-visible skills");
      const system = allSystemText(req);
      deepStrictEqual(system.match(/<name>[^<]*<\/name>/g), ["<name>visible-skill</name>"]);
      deepStrictEqual(system.match(/<skill>/g), ["<skill>"]);
      assert(!system.includes("hidden-skill"), system);
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.name === "skill:hidden-skill").map(command => command.path), [hidden]);
    });

    // Batch 11 exercises the extension host through CLI, RPC, and provider requests.
    for (const [title, source, tool, expected] of [
      ["[#19599] a discovered extension supplies an executable tool", "extensions", "discovered_probe", ["discovered_probe"]],
      ["[#19601] a configured extension path supplies a tool outside discovery", "configured", "configured_probe", ["configured_probe"]],
      ["[#19597] discovery and a configured symlink load the same factory once", "symlink", "canonical_probe", ["canonical_probe"]],
      ["[#19610] explicit extension loading can run without discovery", "explicit", "explicit_probe", ["explicit_probe"]],
      ["[#19611] disabling discovery with no explicit paths loads no factories", "disabled", "disabled_probe", []],
    ] as const) {
      await isolated(title, async ie => {
        const extensions = join(ie.agentDir, "extensions");
        const file = join(source === "configured" || source === "explicit" ? ie.root : extensions, "probe.js");
        const trace = join(ie.cwd, "loads");
        writeText(file, makeExtToolCode(tool, "Live discovery probe", `
          require("node:fs").appendFileSync(${JSON.stringify(trace)}, "load");
        `));
        const args: string[] = [];
        if (source === "symlink") {
          const alias = join(ie.agentDir, "alias.js");
          symlinkSync(file, alias);
          setSettings(ie, { extensions: [alias, "extensions"] });
        } else if (source === "configured") {
          setSettings(ie, { extensions: [file] });
        } else if (source === "explicit" || source === "disabled") {
          args.push("--no-extensions");
          if (source === "explicit") {
            writeText(join(extensions, "decoy.js"), makeExtToolCode("unwanted_probe", "Discovery decoy"));
            args.push("-e", file);
          }
        }
        server.reset("discovery done", (_req, index) =>
          expected.length && index === 0 ? { toolCall: { id: "discovery", name: tool, args: { msg: "loaded" } } } : undefined);
        const result = await runMito(bin, ["-p", "--no-session", "--plugin", "none", ...args, "Check discovery"], ie);
        deepStrictEqual(result.exitCode, 0, result.stderr);
        deepStrictEqual(toolNames(server.requests[0]).filter(name => name.endsWith("_probe")), [...expected]);
        deepStrictEqual(server.requests.length, expected.length ? 2 : 1);
        deepStrictEqual(existsSync(trace) ? readFileSync(trace, "utf8") : "", expected.length ? "load" : "");
        if (expected.length) {
          const reply = server.requests[1].messages.find(message => message.tool_call_id === "discovery");
          deepStrictEqual(msgContentText(reply), "ok:loaded");
        }
      });
    }

    for (const [title, discovery] of [
      ["[#19606] extension discovery loads distinct tools from both factories", true],
      ["[#19631] the runner collects tools from multiple explicitly loaded extensions", false],
    ] as const) {
      await isolated(title, async ie => {
        const dir = discovery ? join(ie.agentDir, "extensions") : ie.root;
        const files = ["one", "two"].map(name => join(dir, name + ".ts"));
        for (const [index, file] of files.entries()) {
          writeText(file, makeExtToolCode(`collect_${index}`, `Collection tool ${index}`));
        }
        const args = discovery ? [] : files.flatMap(file => ["-e", file]);
        const { req } = await runMitoPrompt(bin, ie, server, args, "List collected tools");
        deepStrictEqual(toolNames(req).filter(name => name.startsWith("collect_")).sort(), ["collect_0", "collect_1"]);
        const schemas = req.tools.map(tool => tool.function as Record<string, unknown>);
        deepStrictEqual(schemas.filter(schema => String(schema.name).startsWith("collect_"))
          .map(schema => schema.description).sort(), ["Collection tool 0", "Collection tool 1"]);
      });
    }

    await isolated("[#19632] a tool without an object schema fails extension loading", async ie => {
      const file = join(ie.cwd, "missing-schema.js");
      writeText(file, `
        export default pi => pi.registerTool({
          name: "schema_missing", label: "Missing", description: "Missing a schema",
          execute: () => ({ content: [{ type: "text", text: "unexpected" }] })
        });
      `);
      server.reset("unexpected");
      const res = await runMito(bin, ["-p", "--no-session", "-e", file, "Check schema validation"], ie);
      deepStrictEqual(res.exitCode, 1, res.stderr);
      assert(res.stderr.includes(file) && res.stderr.includes("schema_missing") &&
        res.stderr.includes("object parameter schema"), res.stderr);
      deepStrictEqual(server.requests, []);
    });

    await isolated("[#19607] a discovered factory registers a live lifecycle hook", async ie => {
      writeText(join(ie.agentDir, "extensions", "hook.ts"), `
        export default pi => pi.on("before_agent_start", event => ({
          systemPrompt: event.systemPrompt + "\\nDISCOVERED_HOOK_REACHED"
        }));
      `);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Trigger discovered hook");
      assert(allSystemText(req).endsWith("DISCOVERED_HOOK_REACHED"), allSystemText(req));
    });

    for (const [title, names, invocations] of [
      ["[#19598] a discovered extension exposes a registered command", ["one"], ["one"]],
      ["[#19634] both extensions expose their distinct command names", ["one", "two"], ["one", "two"]],
      ["[#19635] a command dispatch resolves its invocation name and receives the arguments", ["dispatch-probe"], ["dispatch-probe"]],
    ] as const) {
      await isolated(title, async ie => {
        for (const [index, name] of names.entries()) {
          writeText(join(ie.agentDir, "extensions", `${index}.ts`), `
            import { appendFileSync } from "node:fs";
            export default pi => {
              appendFileSync("factory-trace", "${index}");
              pi.registerCommand(${JSON.stringify(name)}, {
                description: "Factory ${index}",
                handler(args) { appendFileSync("command-trace", JSON.stringify([${index}, args]) + "\\n"); }
              });
            };
          `);
        }
        server.reset("unexpected command request");
        const rpc = new LiveRpcClient(bin, ie, ["--no-session"]);
        try {
          rpc.send({ id: "catalog", type: "get_commands" });
          const catalog = await rpc.waitForResponse("catalog");
          assert(catalog.success, JSON.stringify(catalog));
          const commands = (catalog.data as { commands: Array<Record<string, unknown>> }).commands;
          deepStrictEqual(commands.filter(command => command.source === "extension" && invocations.some(name => name === command.name)).map(command =>
            [command.name, command.description]), invocations.map((name, index) => [name, `Factory ${index}`]));
          for (const [index, name] of invocations.entries()) {
            const id = `invoke-${index}`;
            rpc.send({ id, type: "prompt", message: `/${name} argument ${index}` });
            const response = await rpc.waitForResponse(id);
            assert(response.success, JSON.stringify(response));
            deepStrictEqual(response.data, { disposition: "handled" });
          }
          deepStrictEqual(readFileSync(join(ie.cwd, "factory-trace"), "utf8"), names.map((_, index) => index).join(""));
          const trace = readFileSync(join(ie.cwd, "command-trace"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
          deepStrictEqual(trace, names.map((_, index) => [index, `argument ${index}`]));
          deepStrictEqual(server.requests, []);
        } finally {
          deepStrictEqual(await rpc.close(), 0, rpc.stderr);
        }
      });
    }

    for (const [title, definitions, args, expected, error] of [
      ["[#19649] a registered flag is recognized on the command line", ["true"], ["--probe-flag"], true, ""],
      ["[#19650] the first extension retains its flag default on collision", ["true", "false"], [], true, ""],
      ["[#19651] flag registration rejects a string default for a boolean", ['"false"'], [], null, "expected boolean, got string"],
      ["[#19652] CLI flag assignment replaces the registered default", ["false"], ["--probe-flag"], true, ""],
    ] as const) {
      await isolated(title, async ie => {
        for (const [index, value] of definitions.entries()) {
          writeText(join(ie.agentDir, "extensions", `flag-${index}.js`), `
            export default pi => pi.registerFlag("probe-flag", {
              description: "Flag ${index}", type: "boolean", default: ${value}
            });
          `);
        }
        const observer = join(ie.cwd, "flag-observer.js");
        writeText(observer, `
          import { writeFileSync } from "node:fs";
          export default pi => pi.on("session_start", () =>
            writeFileSync("flag-value", JSON.stringify(pi.getFlag("probe-flag") ?? null)));
        `);
        const { res } = await runMitoPrompt(bin, ie, server, [...args, "-e", observer], "Inspect the flag");
        deepStrictEqual(JSON.parse(readFileSync(join(ie.cwd, "flag-value"), "utf8")), expected);
        if (error) assert(res.stderr.includes(error), res.stderr);
      });
    }

    await isolated("[#19665] identical handler subscriptions are removed independently", async ie => {
      const file = join(ie.cwd, "duplicates.js");
      writeText(file, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          let count = 0;
          const handler = () => appendFileSync("end-trace", "B");
          const removeFirst = pi.on("agent_end", handler);
          const removeSecond = pi.on("agent_end", handler);
          pi.on("agent_end", () => {
            if (++count === 1) { removeFirst(); removeFirst(); }
            if (count === 2) removeSecond();
            appendFileSync("end-trace", "|");
          });
        };
      `);
      server.reset("done", (_req, index) => ({ text: `DUPLICATE_HANDLER_REPLY_${index}` }));
      await runTui(bin, ie, ["-e", file], async tty => {
        for (let index = 0; index < 3; index++) {
          tty.write(`Subscription check ${index}\r`);
          await tty.waitForIdleAfter(`DUPLICATE_HANDLER_REPLY_${index}`);
        }
      });
      deepStrictEqual(readFileSync(join(ie.cwd, "end-trace"), "utf8"), "BB|B||");
    });

    await isolated("[#19653] each before_agent_start handler reads the current proposed system prompt", async ie => {
      const ext = join(ie.cwd, "chained-system.js");
      writeText(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          for (const text of ["FIRST", "SECOND", "THIRD"]) {
            pi.on("before_agent_start", (event, ctx) => {
              appendFileSync("system-trace", JSON.stringify([text, ctx.getSystemPrompt() === event.systemPrompt]) + "\\n");
              return { systemPrompt: event.systemPrompt + " " + text };
            });
          }
        };
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", ext], "Check the chained prompt");
      assert(allSystemText(req).endsWith(" FIRST SECOND THIRD"), allSystemText(req));
      deepStrictEqual(readFileSync(join(ie.cwd, "system-trace"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line)),
        [["FIRST", true], ["SECOND", true], ["THIRD", true]]);
    });

    await isolated("[#19658] tool-result handlers append content across extension boundaries", async ie => {
      writeText(join(ie.cwd, "one.js"), makeExtToolCode("chained_result", "Chained result", `
        pi.on("tool_result", event => ({
          content: [...event.content, { type: "text", text: "first" }]
        }));
      `));
      writeText(join(ie.cwd, "two.js"), `
        export default pi => pi.on("tool_result", event => ({
          content: [...event.content, { type: "text", text: "second" }]
        }));
      `);
      server.reset("complete", (_req, index) => index === 0
        ? { toolCall: { id: "chain", name: "chained_result", args: { msg: "base" } } } : undefined);
      const run = await runMito(bin, ["-p", "--no-session", "-e", "one.js", "-e", "two.js", "Call the tool"], ie);
      deepStrictEqual(run.exitCode, 0, run.stderr);
      deepStrictEqual(server.requests.length, 2);
      const result = msgContentText(server.requests[1].messages.find(message => message.tool_call_id === "chain"));
      deepStrictEqual(result.split(/\n+/), ["ok:base", "first", "second"]);
    });

    await isolated("[#21489] before_agent_start adds a custom message and replaces the system prompt", async ie => {
      const file = join(ie.cwd, "inject.js");
      writeText(file, `
        export default pi => pi.on("before_agent_start", () => ({
          systemPrompt: "REPLACEMENT_SYSTEM_PROMPT",
          message: { customType: "notice", content: "INJECTED_CONTEXT", display: true }
        }));
      `);
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", file], "Original prompt");
      deepStrictEqual(allSystemText(req), "REPLACEMENT_SYSTEM_PROMPT");
      deepStrictEqual(allUserText(req).split("\n").filter(Boolean).sort(), ["INJECTED_CONTEXT", "Original prompt"]);
    });

    await isolated("[#19643] a throwing shell hook fails closed and emits a diagnostic", async ie => {
      const ext = join(ie.cwd, "bash-guard.js");
      writeText(ext, 'export default pi => pi.on("user_bash", () => { throw new Error("Routing failed"); });');
      const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
      try {
        rpc.send({ id: "denied-bash", type: "bash", command: "touch shell-ran" });
        const response = await rpc.waitForResponse("denied-bash");
        const event = await rpc.waitFor(event => event.type === "extension_error", "shell hook error");
        deepStrictEqual(response.success, false);
        deepStrictEqual(event.event, "user_bash");
        assert(String(response.error).includes("Routing failed") && String(event.error).includes("Routing failed"),
          JSON.stringify([response, event]));
        assert(!existsSync(join(ie.cwd, "shell-ran")), "The original shell command ran");
      } finally {
        deepStrictEqual(await rpc.close(), 0, rpc.stderr);
      }
    });

    for (const [title, commands, expected] of [
      ["[#19661] startup unregister removes all queued registrations for a provider", false, [false, false]],
      ["[#19662] runtime provider registration and removal are immediately visible to a command", true, [true, false]],
    ] as const) {
      await isolated(title, async ie => {
        const ext = join(ie.cwd, "provider-lifecycle.js");
        writeText(ext, `
          import { writeFileSync } from "node:fs";
          export default pi => {
            const provider = id => ({ baseUrl: ${JSON.stringify(server.baseUrl)}, api: "openai-completions",
              apiKey: "LOCAL_PROBE", models: [{ id, name: id, contextWindow: 32000, maxTokens: 1024 }] });
            if (!${commands}) {
              pi.registerProvider("probe", provider("initial"));
              pi.registerProvider("probe", provider("replacement"));
              pi.unregisterProvider("probe");
            }
            pi.registerCommand("check-provider", { description: "Check provider lifecycle", handler(_, ctx) {
              const has = id => !!ctx.modelRegistry.find("probe", id);
              if (${commands}) {
                pi.registerProvider("probe", provider("initial"));
                const registered = has("initial");
                pi.unregisterProvider("probe");
                writeFileSync("observed", JSON.stringify([registered, has("initial")]));
              } else {
                writeFileSync("observed", JSON.stringify([has("initial"), has("replacement")]));
              }
            } });
          };
        `);
        await runExtensionCommands(ie, ext, "/check-provider");
        deepStrictEqual(JSON.parse(readFileSync(join(ie.cwd, "observed"), "utf8")), [...expected]);
      });
    }

    for (const [title, settings, args, included, excluded] of [
      ["[case-21626] an explicit allowlist filters both built-in and extension tools",
        {}, ["--tools", "read,custom_probe"], ["read", "custom_probe"], ["write", "bash", "excluded_probe"]],
      ["[case-21645] disabling built-in defaults keeps extension tools active",
        {}, ["--no-builtin-tools"], ["custom_probe", "excluded_probe"], ["read", "bash", "write", "edit"]],
      ["[case-21669] exclusions remove both a built-in and a registered extension tool",
        {}, ["--exclude-tools", "bash,excluded_probe"], ["read", "custom_probe"], ["bash", "excluded_probe"]],
    ] as const) {
      await isolated(title, async ie => {
        setSettings(ie, { ...settings });
        writeText(join(ie.agentDir, "extensions", "custom.js"), makeExtToolCode("custom_probe", "Available custom tool"));
        writeText(join(ie.agentDir, "extensions", "excluded.js"), makeExtToolCode("excluded_probe", "Filterable custom tool"));
        const { req } = await runMitoPrompt(bin, ie, server, ["--plugin", "none", ...args], "Inspect the selected tools");
        assertTools(req, [...included], [...excluded]);
      });
    }

    await isolated("[#21511] the system prompt stays stable across a tool round within one run", async ie => {
      const ext = join(ie.cwd, "stable.js");
      writeText(ext, makeExtToolCode("stability_probe", "Test prompt stability", `
        let starts = 0;
        pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + " RUN_" + ++starts }));
      `));
      deepStrictEqual(await runToolRound(ie, ext, "stability_probe", { msg: "input" }), "ok:input");
      const [initial, afterTool] = server.requests.map(allSystemText);
      assert(initial.endsWith(" RUN_1"), initial);
      deepStrictEqual(afterTool, initial);
    });

    for (const [title, cwd, workerReply] of [
      ["[#21290] a delegated child finishes its own tool round before returning", undefined, "worker completed"],
      ["[#21293] a nonexistent subagent working directory reports a spawn failure", "missing-dir", undefined],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "agents", "worker.md"), "---\nname: worker\ndescription: Worker\ntools: read\n---\nDELEGATED_WORKER");
        const childDir = cwd ? join(ie.cwd, cwd) : ie.cwd;
        if (workerReply) writeText(join(childDir, "witness.txt"), "FROM_CHILD_CWD");
        const delegation = { id: "delegate", name: "subagent", args: { agent: "worker", task: "Check the child", cwd } };
        const read = { id: "child-read", name: "read", args: { path: "witness.txt" } };
        server.reset("parent completed", (req, index) => {
          if (index === 0) return { toolCall: delegation };
          if (!allSystemText(req).includes("DELEGATED_WORKER")) return undefined;
          return req.messages.some(message => message.tool_call_id === read.id) ? { text: workerReply } : { toolCall: read };
        });
        const run = await runMito(bin, ["--mode", "json", "--no-session", "--plugin", "none",
          "--tools", "subagent", "Delegate to the worker"], ie, undefined, 25_000);
        deepStrictEqual(run.exitCode, 0, run.stderr);
        const events = run.stdout.trim().split("\n").map(line => JSON.parse(line));
        const finished = events.find(event => event.type === "tool_execution_end" && event.toolCallId === delegation.id);
        deepStrictEqual(finished?.isError, !workerReply, JSON.stringify(finished));
        const last = server.requests.at(-1);
        const output = msgContentText(last?.messages.find(message => message.tool_call_id === delegation.id));
        if (workerReply) {
          deepStrictEqual(server.requests.length, 4);
          assert(allSystemText(server.requests[1]).includes("DELEGATED_WORKER"), allSystemText(server.requests[1]));
          const result = server.requests[2].messages.find(message => message.tool_call_id === read.id);
          assert(msgContentText(result).includes("FROM_CHILD_CWD"), JSON.stringify(result));
          assert(output.includes(workerReply), output);
        } else {
          deepStrictEqual(server.requests.length, 2);
          assert(/spawn|no such file|directory/i.test(output), output);
        }
      });
    }

    for (const [title, args, body, expanded] of [
      ["[#20679] mixed wildcard occurrences expand in one command", "a b", "$@ then $ARGUMENTS then $@", "a b then a b then a b"],
      ["[#20686] a single argument fills the long wildcard", "only", "value=$ARGUMENTS", "value=only"],
      ["[#20687] a single argument fills the short wildcard", "only", "value=$@", "value=only"],
      ["[#20699] one-digit positional placeholders expand in order", "a b c", "$1 $2 $3", "a b c"],
      ["[#20702] numbered arguments and both wildcards expand together", "first second third", "$1: $@ ($ARGUMENTS)", "first: first second third (first second third)"],
      ["[#20703] extra arguments leave a plain prompt template intact", "a b", "Just plain text", "Just plain text"],
      ["[#20704] a template can consist solely of argument placeholders", "a b c", "$1 $2 $@", "a b a b c"],
      ["[#20715] an unbounded array slice starts at the requested argument", "a b c d", '${@:2}', "b c d"],
      ["[#20722] an array slice composes with a numbered argument", "cmd arg1 arg2", '$1: ${@:2}', "cmd: arg1 arg2"],
      ["[#20724] an array slice over zero arguments expands empty", "", 'Left:${@:2}:right', "Left::right"],
      ["[#20725] array slices respect the end of a single argument list", "only", 'From1=${@:1};From2=${@:2}', "From1=only;From2="],
      ["[#20726] a slice can expand in the middle of a prompt", "tool file1 file2", 'Process ${@:2} with $1', "Process file1 file2 with tool"],
      ["[#20733] a slice length can exceed the number of available arguments", "arg1 arg2 arg3 arg4 arg5 arg6 arg7 arg8 arg9 arg10",
        '${@:5:100}', "arg5 arg6 arg7 arg8 arg9 arg10"],
      ["[#20735] double-quoted words occupy a single argument position", 'a "two words" b', "$1|$2|$3", "a|two words|b"],
      ["[#20736] single-quoted words occupy a single argument position", "a 'two words' b", "$1|$2|$3", "a|two words|b"],
      ["[#20740] tabs delimit separate command arguments", "a\tb\tc", "$1|$2|$3", "a|b|c"],
      ["[#20745] unquoted newlines delimit separate command arguments", "first\nsecond", "$1|$2", "first|second"],
      ["[#20755] a quoted component command expands into its full prompt", 'Button "onClick handler" "disabled support"',
        "Create component $1 with features: $ARGUMENTS", "Create component Button with features: Button onClick handler disabled support"],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "prompts", "batch-eleven.md"), body);
        const { req } = await runMitoPrompt(bin, ie, server, [], args ? `/batch-eleven ${args}` : "/batch-eleven");
        deepStrictEqual(allUserText(req), expanded);
        deepStrictEqual(server.requests.length, 1);
      });
    }

    await isolated("[#20763] malformed prompt frontmatter reports a diagnostic and keeps a valid sibling", async ie => {
      const prompts = join(ie.agentDir, "prompts");
      writeText(join(prompts, "bad.md"), "---\ndescription: [unterminated\n---\nINVALID_BODY");
      writeText(join(prompts, "good.md"), "---\ndescription: Valid prompt\n---\nVALID_BODY");
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.source === "prompt").map(command => command.name), ["good"]);
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "/good");
      deepStrictEqual(allUserText(req), "VALID_BODY");
      assert(res.stderr.includes("bad.md") && /frontmatter|yaml/i.test(res.stderr), res.stderr);
    });

    await isolated("[#20816] a project-root manifest does not become the owner of an extension", async ie => {
      writeText(join(ie.cwd, "package.json"), JSON.stringify({
        name: "project-fixture", dependencies: { "@earendil-works/pi-coding-agent": "1.0.0" },
      }));
      writeText(join(ie.cwd, ".pi", "extensions", "owned-by-project.ts"), makeExtToolCode("project_probe", "Project probe"));
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check the project extension");
      assertTools(req, ["project_probe"]);
      deepStrictEqual(res.stderr, "");
    });

    await isolated("[#20853] duplicate extension tools produce a conflict diagnostic and a single schema", async ie => {
      const dir = join(ie.agentDir, "extensions");
      writeText(join(dir, "one", "index.ts"), makeExtToolCode("collision_probe", "First"));
      writeText(join(dir, "two", "index.ts"), makeExtToolCode("collision_probe", "Second"));
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Check tool conflicts");
      deepStrictEqual(toolNames(req).filter(name => name === "collision_probe"), ["collision_probe"]);
      assert(res.stderr.includes("collision_probe") && /conflict/i.test(res.stderr), res.stderr);
    });

    await isolated("[#20854] explicit extensions take precedence in colliding commands and tools", async ie => {
      const global = join(ie.agentDir, "extensions", "global.js");
      const explicit = join(ie.cwd, "explicit.js");
      for (const [file, name] of [[global, "global"], [explicit, "explicit"]]) {
        writeText(file, makeExtToolCode("preference_probe", name, `
          pi.registerCommand("deploy", {
            description: "${name}", handler(_, ctx) { ctx.ui.notify("${name}"); }
          });
        `));
      }
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", explicit], "Check explicit precedence");
      const schemas = req.tools.map(tool => tool.function as Record<string, unknown>).filter(tool => tool.name === "preference_probe");
      deepStrictEqual(schemas.map(tool => tool.description), ["explicit"]);
      for (const [index, expected] of ["explicit", "global"].entries()) {
        const result = await runMito(bin, ["-p", "--no-session", "-e", explicit, `/deploy:${index + 1}`], ie);
        deepStrictEqual(result.exitCode, 0, result.stderr);
        deepStrictEqual(result.stdout.trim(), expected);
      }
      deepStrictEqual(server.requests.length, 1);
    });

    for (const [title, trust, result] of [
      ["[#20333] list --approve shows project packages even under a deny default", "never", true],
      ["[#20334] list respects the configured project trust default", "always", true],
      ["[#20341] local package changes in an untrusted project fail before writing", "never", false],
    ] as const) {
      await isolated(title, async ie => {
        const settings = join(ie.cwd, ".pi", "settings.json");
        writeText(settings, JSON.stringify({ packages: ["npm:@project/fixture"] }));
        setSettings(ie, { defaultProjectTrust: trust });
        if (result) {
          const run = await runMito(bin, trust === "never" ? ["list", "--approve"] : ["list"], ie);
          deepStrictEqual(run.exitCode, 0, run.stderr);
          assert(run.stdout.includes("Project packages:") && run.stdout.includes("npm:@project/fixture"), run.stdout);
        } else {
          writeText(join(ie.cwd, "local-package", "extensions", "index.js"), makeExtToolCode("blocked_probe", "Blocked package"));
          const before = readFileSync(settings, "utf8");
          const run = await runMito(bin, ["install", "-l", "./local-package"], ie);
          assert(run.exitCode !== 0 && /trust/i.test(run.stderr), JSON.stringify(run));
          deepStrictEqual(readFileSync(settings, "utf8"), before);
        }
      });
    }

    for (const [title, skillPaths, disable, expected] of [
      ["[#21246] a valid skill reaches the provider with the declared name and description", undefined, false, true],
      ["[#21261] disable-model-invocation leaves a skill available only as a command", undefined, true, false],
      ["[#21262] omitting disable-model-invocation leaves a skill model-visible", undefined, false, true],
      ["[#21270] explicit skill paths are included in the provider's skill catalog", "explicit", false, true],
      ["[#21272] configured skill paths expand a leading tilde", "home", false, true],
    ] as const) {
      await isolated(title, async ie => {
        const dir = skillPaths === "explicit" ? join(ie.root, "explicit-skills")
          : skillPaths === "home" ? join(ie.home, "local-skills") : join(ie.agentDir, "skills");
        const file = join(dir, "skill-probe", "SKILL.md");
        const disabled = disable ? "disable-model-invocation: true\n" : "";
        writeText(file, `---\nname: skill-probe\ndescription: Live skill fixture.\n${disabled}---\nSKILL_BODY`);
        if (skillPaths) setSettings(ie, { skills: [skillPaths === "home" ? "~/local-skills" : dir] });
        const { req } = await runMitoPrompt(bin, ie, server, [], "Check the skill");
        const system = allSystemText(req);
        deepStrictEqual(system.includes("<name>skill-probe</name>"), expected, system);
        if (expected) {
          assert(system.includes("<description>Live skill fixture.</description>") &&
            system.includes(`<location>${file}</location>`), system);
        }
        const commands = await batchNineCommands(ie);
        deepStrictEqual(commands.filter(command => command.name === "skill:skill-probe").map(command => command.path), [file]);
      });
    }

    await isolated("[case-19475] defaultTools sets the initial built-in selection and prompt", async ie => {
      setSettings(ie, { defaultTools: ["grep", "find"] });
      const { req } = await runMitoPrompt(bin, ie, server, ["--plugin", "none"], "Check the configured tools");
      deepStrictEqual(toolNames(req), ["grep", "find"]);
      const system = allSystemText(req);
      assert(system.includes("- grep:") && system.includes("- find:") && !system.includes("- read:"), system);
    });

    for (const [title, scopes, names] of [
      ["[#19636] duplicate extension commands dispatch by stable numeric suffix", ["user", "user"], ["shared:1", "shared:2"]],
      ["[#20830] a project extension and a global extension stay callable despite a command collision",
        ["project", "user"], ["shared:1", "shared:2", "project-only", "user-only"]],
    ] as const) {
      await isolated(title, async ie => {
        for (const [index, scope] of scopes.entries()) {
          const dir = scope === "user" ? ie.agentDir : join(ie.cwd, ".pi");
          writeText(join(dir, "extensions", `${index}.js`), `
            export default pi => {
              const command = label => ({
                description: label, handler(args, ctx) { ctx.ui.notify(label + ":" + args); }
              });
              pi.registerCommand("shared", command("factory-${index}"));
              pi.registerCommand("${scope}-only", command("${scope}-only"));
            };
          `);
        }
        server.reset("unexpected command request");
        for (const [index, name] of names.entries()) {
          const out = await runMito(bin, ["-p", "--no-session", "--approve", `/${name} input`], ie);
          deepStrictEqual(out.exitCode, 0, out.stderr);
          deepStrictEqual(out.stdout.trim(), `${index < 2 ? "factory-" + index : name}:input`);
          assert(!out.stderr.includes('Command "/shared" conflicts'), out.stderr);
        }
        deepStrictEqual(server.requests, []);
      });
    }

    for (const [title, seen, transform, versions, displayedOn] of [
      ["[#19840] first TUI launch records the package version without displaying its changes",
        undefined, true, ["1.2.0"], -1],
      ["[#19841] the TUI displays only new package entries with the package heading",
        "1.0.0", true, ["1.2.0"], 0],
      ["[#19842] a prerelease package update displays its notes once",
        "1.0.0", true, ["1.2.0-preview.1", "1.2.0-preview.1"], 0],
      ["[#19843] an unreadable changelog version is replaced before later updates are shown",
        "latest", true, ["1.0.0", "1.2.0"], 1],
      ["[#19847] default message transformers do not run on package update notices",
        "1.0.0", false, ["1.2.0"], 0],
    ] as const) {
      await isolated(title, async ie => {
        const pkg = join(ie.root, "widget-notes");
        const key = JSON.stringify({ source: pkg, scope: "user" });
        const trace = join(ie.cwd, "rendered-notes");
        const settings = join(ie.agentDir, "settings.json");
        const note = "## widget-notes [1.2.0]\n\nCURRENT_CHANGE\n\n## widget-notes [1.1.0]\n\nPREVIOUS_CHANGE";
        writeText(join(pkg, "CHANGELOG.md"), "## [1.2.0]\nCURRENT_CHANGE\n## [1.1.0]\nPREVIOUS_CHANGE\n## [1.0.0]\nOLD_CHANGE");
        writeText(join(pkg, "extensions", "notice.js"), `
          import { appendFileSync } from "node:fs";
          export default pi => pi.registerMarkdownTransformer(markdown => {
            appendFileSync(${JSON.stringify(trace)}, JSON.stringify(markdown) + "\\n");
            return markdown + "\\nRendered package changes";
          }${transform ? ', { messageTypes: ["changelog"] }' : ""});
        `);
        setSettings(ie, { packages: [pkg], extensionChangelogVersions: seen ? { [key]: seen } : {} });
        for (const [index, version] of versions.entries()) {
          writeText(join(pkg, "package.json"), JSON.stringify({ name: "widget-notes", version }));
          await runTui(bin, ie, [], async tty => {
            if (index === displayedOn) await tty.waitFor(transform ? "Rendered package changes" : "CURRENT_CHANGE");
          });
          const recorded = readSettings(settings).extensionChangelogVersions as Record<string, string>;
          deepStrictEqual(recorded, { [key]: version });
        }
        const transformed = existsSync(trace) ? readFileSync(trace, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
        deepStrictEqual(transformed, transform && displayedOn >= 0 ? [note] : []);
      });
    }

    await isolated("[#19645] registered Markdown transformers run in extension load order", async ie => {
      const pkg = join(ie.root, "ordered-notes");
      const key = JSON.stringify({ source: pkg, scope: "user" });
      writeText(join(pkg, "package.json"), JSON.stringify({ name: "ordered-notes", version: "2.0.0" }));
      writeText(join(pkg, "CHANGELOG.md"), "## [2.0.0]\nRAW_MARKDOWN");
      for (const [file, input, output] of [["a.js", "RAW_MARKDOWN", "FIRST_TRANSFORM"], ["b.js", "FIRST_TRANSFORM", "SECOND_TRANSFORM"]]) {
        writeText(join(pkg, "extensions", file), `
          export default pi => pi.registerMarkdownTransformer(markdown => markdown.replace(
            ${JSON.stringify(input)}, ${JSON.stringify(output)}), { messageTypes: ["changelog"] });
        `);
      }
      setSettings(ie, { packages: [pkg], extensionChangelogVersions: { [key]: "1.0.0" } });
      await runTui(bin, ie, [], tty => tty.waitFor("SECOND_TRANSFORM"));
    });

    // Batch 12 covers extension dispatch and the resources that reach it.
    for (const [title, source, transport, host, pin] of [
      ["[#20448] a GitHub HTTPS package clones under the normalized host and repository", "https://github.com/org/widget", "https://github.com/org/widget", "github.com", ""],
      ["[#20449] a prefixed HTTPS URL keeps its Git transport", "git:https://github.com/org/widget", "https://github.com/org/widget", "github.com", ""],
      ["[#20450] a pinned HTTPS URL checks out its requested version", "https://github.com/org/widget@v1", "https://github.com/org/widget", "github.com", "v1"],
      ["[#20451] a prefixed host and path expand into an HTTPS transport", "git:github.com/org/widget", "https://github.com/org/widget", "github.com", ""],
      ["[#20453] a Git suffix stays on the remote and is removed from checkout identity", "https://github.com/org/widget.git", "https://github.com/org/widget.git", "github.com", ""],
      ["[#20454] a GitLab package uses the GitLab transport and checkout host", "https://gitlab.com/org/widget", "https://gitlab.com/org/widget", "gitlab.com", ""],
      ["[#20455] a Bitbucket package uses the Bitbucket transport and checkout host", "https://bitbucket.org/org/widget", "https://bitbucket.org/org/widget", "bitbucket.org", ""],
      ["[#20456] a Codeberg package uses the Codeberg transport and checkout host", "https://codeberg.org/org/widget", "https://codeberg.org/org/widget", "codeberg.org", ""],
      ["[#20459] an HTTPS package can load a ref containing a slash", "https://github.com/org/widget@release/one", "https://github.com/org/widget", "github.com", "release/one"],
    ] as const) {
      await isolated(title, async ie => {
        const trace = offlineGit(ie, transport, fixture.bareDir);
        const result = await runMito(bin, ["install", source], ie);
        deepStrictEqual(result.exitCode, 0, result.stderr + trace());
        const checkout = singleCheckout(ie);
        assert(checkout.includes(host) && checkout.includes("widget"), checkout);
        deepStrictEqual(runGit(["remote", "get-url", "origin"], checkout), transport);
        deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), pin ? fixture.initialSha : second);
        deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, [source]);
        if (pin) assert(trace().includes(`fetch origin ${pin}\n`), trace());
      });
    }

    await isolated("[#20452] an unprefixed host and path install as a local package", async ie => {
      const source = "github.com/org/widget";
      const local = join(ie.cwd, source);
      writeText(join(local, "extensions/index.js"), makeExtToolCode("local_widget", "Local widget"));
      ie.env.GIT_ALLOW_PROTOCOL = "file";
      const result = await runMito(bin, ["install", source], ie);
      deepStrictEqual(result.exitCode, 0, result.stderr);
      const listed = await runMito(bin, ["list"], ie);
      assert(listed.stdout.includes(local), listed.stdout);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load the installed local package");
      deepStrictEqual(toolNames(req).filter(name => name === "local_widget"), ["local_widget"]);
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, [`../workspace/${source}`]);
    });

    for (const [title, original, aliases] of [
      ["[#20457] Git package identity ignores a prefix, a tag, and the Git suffix",
        "https://github.com/org/widget", ["git:github.com/org/widget", "https://github.com/org/widget@v1", "https://github.com/org/widget.git"]],
      ["[#20488] SSH shorthand can remove the same installed package as HTTPS",
        "https://github.com/org/widget", ["git:git@github.com:org/widget"]],
      ["[#20489] SSH and HTTPS identity ignore differing refs",
        "https://github.com/org/widget@v1", ["git:git@github.com:org/widget@v2"]],
      ["[#20490] the two SSH URL formats address the same installed repository",
        "ssh://git@github.com/org/widget", ["git:git@github.com:org/widget"]],
      ["[#20491] all supported URL spellings can remove a single Git installation",
        "https://github.com/org/widget", ["https://github.com/org/widget.git", "ssh://git@github.com/org/widget",
          "git:https://github.com/org/widget", "git:github.com/org/widget", "git:git@github.com:org/widget",
          "git:git@github.com:org/widget.git"]],
    ] as const) {
      await isolated(title, async ie => {
        const trace = offlineGit(ie, original.replace(/@v1$/, ""), fixture.bareDir);
        for (const alias of aliases) {
          const install = await runMito(bin, ["install", original], ie);
          deepStrictEqual(install.exitCode, 0, install.stderr + trace());
          const checkout = singleCheckout(ie);
          const removed = await runMito(bin, ["remove", alias], ie);
          deepStrictEqual(removed.exitCode, 0, removed.stderr);
          assert(!existsSync(checkout), `Removing ${alias} left ${checkout}`);
          deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, []);
        }
      });
    }

    await isolated("[#20458] equivalent HTTPS package settings load one extension factory", async ie => {
      const source = "https://github.com/org/widget";
      const repo = gitd.createRepo("batch12-dedup", {
        "extensions/index.js": makeExtToolCode("dedup_probe", "Deduplicated tool",
          'require("node:fs").appendFileSync("dedup-factories", "loaded");'),
      });
      const trace = offlineGit(ie, source, repo.bareDir);
      const installed = await runMito(bin, ["install", source], ie);
      deepStrictEqual(installed.exitCode, 0, installed.stderr + trace());
      setSettings(ie, { packages: [source, "git:github.com/org/widget", source + ".git"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load packages with equivalent sources");
      deepStrictEqual(toolNames(req).filter(name => name === "dedup_probe"), ["dedup_probe"]);
      deepStrictEqual(readFileSync(join(ie.cwd, "dedup-factories"), "utf8"), "loaded");
      deepStrictEqual(trace().match(/^clone /gm)?.length, 1);
    });

    await isolated("[#20492] a distinct SSH repository cannot remove an installed HTTPS package", async ie => {
      const source = "https://github.com/org/widget";
      offlineGit(ie, source, fixture.bareDir);
      const install = await runMito(bin, ["install", source], ie);
      deepStrictEqual(install.exitCode, 0, install.stderr);
      const checkout = singleCheckout(ie);
      const removed = await runMito(bin, ["remove", "git:git@github.com:org/other-widget"], ie);
      assert(removed.exitCode !== 0 && removed.stderr.includes("No matching package found"), removed.stderr);
      deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), second);
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, [source]);
    });

    for (const [title, initialRef, nextRef, filters] of [
      ["[#20445] installing an existing Git pin again leaves one settings entry", "v1", "v1", undefined],
      ["[#20446] installing a new ref replaces the saved pin for that Git source", "v1", "v2", undefined],
      ["[#20447] installing a new Git ref preserves existing resource filters", "v1", "v2",
        { extensions: ["extensions/main.ts"], skills: [], prompts: ["prompts/review.md"], themes: ["themes/dark.json"] }],
      ["[#20422] a pinned reinstall reconciles a checkout whose branch has advanced", "", "v1", undefined],
      ["[#20423] an unpinned reinstall reconciles an existing checkout with the remote head", "v1", "", undefined],
    ] as const) {
      await isolated(title, async ie => {
        const url = gitd.urlFor("ssh-pkg");
        const initial = initialRef ? `${url}@${initialRef}` : url;
        const changed = nextRef ? `${url}@${nextRef}` : url;
        const result = await runMito(bin, ["install", initial], ie);
        deepStrictEqual(result.exitCode, 0, result.stderr);
        const checkout = singleCheckout(ie);
        deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), initialRef ? fixture.initialSha : second);
        if (filters) setSettings(ie, { packages: [{ source: initial, ...filters }] });
        const update = await runMito(bin, ["install", changed], ie);
        deepStrictEqual(update.exitCode, 0, update.stderr);
        deepStrictEqual(singleCheckout(ie), checkout);
        deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), nextRef === "v1" ? fixture.initialSha : second);
        deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages,
          [filters ? { source: changed, ...filters } : changed]);
      });
    }

    for (const [title, files, entry, expected] of [
      ["[#20493] a package subdirectory loads its index and ignores standalone helper modules",
        ["worker/index.ts", "worker/helper.ts"], undefined, ["entry_0"]],
      ["[#20494] a package subdirectory uses manifest-selected entry points",
        ["worker/main.ts", "worker/helper.ts"], "worker", ["entry_0"]],
      ["[#20495] package discovery combines top-level files and subdirectory indexes",
        ["single.ts", "worker/index.ts", "worker/helper.ts", "worker/internal.ts"], undefined, ["entry_0", "entry_1"]],
      ["[#20496] package discovery skips a directory without an index or manifest",
        ["single.ts", "ignored/loose.ts"], undefined, ["entry_0"]],
    ] as const) {
      await isolated(title, async ie => {
        const pkg = join(ie.root, "entries");
        for (const [index, path] of files.entries()) {
          writeText(join(pkg, "extensions", path), makeExtToolCode(`entry_${index}`, path));
        }
        if (entry) writeText(join(pkg, "extensions", entry, "package.json"), JSON.stringify({
          pi: { extensions: ["./main.ts"] },
        }));
        setSettings(ie, { packages: [pkg] });
        const { req } = await runMitoPrompt(bin, ie, server, [], "Check package entry points");
        deepStrictEqual(toolNames(req).filter(name => name.startsWith("entry_")).sort(), [...expected]);
      });
    }

    for (const [title, paths, config, expected] of [
      ["[#20383] an extension listed relative to global settings registers its tool",
        ["agent-cfg/optional/alpha.ts"], "global", ["alpha_probe"]],
      ["[#20387] an extension listed in project settings resolves from the project configuration directory",
        ["workspace/.pi/configured/alpha.ts"], "project", ["alpha_probe"]],
      ["[#20403] extension settings trim outer whitespace and preserve a Unicode space inside a path",
        ["agent-cfg/folder\u00a0name/alpha.ts"], "unicode", ["alpha_probe"]],
      ["[#20465] an exact setting path loads an extension without a pattern",
        ["agent-cfg/configured/alpha.ts", "agent-cfg/configured/beta.ts"], "exact", ["alpha_probe"]],
      ["[#20478] a package-local inclusion revives one tool after a wildcard exclusion",
        ["pkg/extensions/alpha.ts", "pkg/extensions/beta.ts"], "package-force", ["beta_probe"]],
      ["[#20480] a specific extension exclusion can be reversed with an exact inclusion",
        ["agent-cfg/extensions/alpha.ts", "agent-cfg/extensions/beta.ts"], "top-force", ["alpha_probe", "beta_probe"]],
      ["[#20481] a manifest inclusion reverses an exclusion for the same tool",
        ["pkg/extensions/alpha.ts", "pkg/extensions/beta.ts"], "manifest-force", ["alpha_probe", "beta_probe"]],
    ] as const) {
      await isolated(title, async ie => {
        const pkg = join(ie.root, "pkg");
        for (const path of paths) {
          const name = path.split("/").at(-1)!.replace(/\.ts$/, "");
          writeText(join(ie.root, path), makeExtToolCode(name + "_probe", path));
        }
        switch (config) {
          case "global": setSettings(ie, { extensions: ["optional/alpha.ts"] }); break;
          case "exact": setSettings(ie, { extensions: ["configured/alpha.ts"] }); break;
          case "project": writeText(join(ie.cwd, ".pi/settings.json"), '{"extensions":["configured/alpha.ts"]}'); break;
          case "unicode": setSettings(ie, { extensions: ["  folder\u00a0name/alpha.ts  "] }); break;
          case "package-force":
            setSettings(ie, { packages: [{ source: pkg, extensions: ["!**/*.ts", "+extensions/beta.ts"] }] });
            break;
          case "top-force":
            setSettings(ie, { extensions: ["extensions", "!extensions/beta.ts", "+extensions/beta.ts"] });
            break;
          case "manifest-force":
            writeText(join(pkg, "package.json"), '{"pi":{"extensions":["extensions","!**/beta.ts","+extensions/beta.ts"]}}');
            setSettings(ie, { packages: [pkg] });
            break;
        }
        const { req } = await runMitoPrompt(bin, ie, server, [], "Inspect registered tools");
        deepStrictEqual(toolNames(req).filter(name => name.endsWith("_probe")).sort(), [...expected]);
      });
    }

    for (const [title, source, files, expected, patterns] of [
      ["[#20385] a configured skill directory contributes its SKILL.md",
        "settings", ["configured/alpha"], ["alpha"], ["configured"]],
      ["[#20398] an agents skills directory discovers nested skills and ignores loose root Markdown",
        "agents", ["alpha/SKILL.md", "loose.md"], ["alpha"], []],
      ["[#20467] manifest skill negation filters loaded skills",
        "manifest", ["skills/alpha", "skills/beta"], ["alpha"], ["skills", "!**/beta"]],
      ["[#20468] a positive manifest glob discovers skills in both matched plugin directories",
        "manifest", ["plugins/one/skills/alpha", "plugins/two/skills/beta", "other/skills/gamma"],
        ["alpha", "beta"], ["./plugins/*/skills"]],
      ["[#20479] multiple package skills can be included after a wildcard exclusion",
        "package", ["skills/alpha", "skills/beta", "skills/gamma"], ["alpha", "gamma"],
        ["!**/*", "+skills/alpha", "+skills/gamma"]],
      ["[#21259] a nonexistent skill location leaves skill discovery empty",
        "settings", [], [], ["does-not-exist"]],
    ] as const) {
      await isolated(title, async ie => {
        const pkg = join(ie.root, "skills-package");
        const root = source === "settings" ? ie.agentDir : source === "agents" ? join(ie.home, ".agents/skills") : pkg;
        for (const relative of files) {
          const parts = relative.split("/");
          const name = (parts.at(-1) === "SKILL.md" ? parts.at(-2)! : parts.at(-1)!).replace(/\.md$/, "");
          const path = relative.endsWith(".md") ? relative : relative + "/SKILL.md";
          writeText(join(root, path), skillText(name, "Instructions for " + name));
        }
        if (source === "settings") setSettings(ie, { skills: patterns });
        if (source === "package") setSettings(ie, { packages: [{ source: pkg, skills: patterns }] });
        if (source === "manifest") {
          writeText(join(pkg, "package.json"), JSON.stringify({ pi: { skills: patterns } }));
          setSettings(ie, { packages: [pkg] });
        }
        const { req } = await runMitoPrompt(bin, ie, server, [], "Inspect available skills");
        const names = [...allSystemText(req).matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]).sort();
        deepStrictEqual(names, [...expected]);
        if (source === "settings" && expected.length) {
          assert(allSystemText(req).includes(join(root, "configured/alpha/SKILL.md")), allSystemText(req));
        }
      });
    }

    for (const [title, dir] of [
      ["[#20388] a global prompt excluded by settings is absent from the command registry", "user"],
      ["[#20390] a project prompt excluded by settings is absent from the command registry", "project"],
    ] as const) {
      await isolated(title, async ie => {
        const root = dir === "user" ? ie.agentDir : join(ie.cwd, ".pi");
        writeText(join(root, "prompts/auto.md"), "Filtered prompt body");
        writeText(join(root, "prompts/keep.md"), "Retained prompt body");
        writeText(join(root, "settings.json"), JSON.stringify({ prompts: ["!prompts/auto.md"],
          defaultProvider: "local", defaultModel: "mock-model" }));
        const commands = await batchNineCommands(ie);
        deepStrictEqual(commands.filter(command => command.source === "prompt").map(command => command.name), ["keep"]);
        const { req } = await runMitoPrompt(bin, ie, server, [], "/auto");
        deepStrictEqual(allUserText(req), "/auto");
      });
    }

    for (const [title, name, body, invocation, expected] of [
      ["[#20697] both aggregate argument syntaxes agree within a single command",
        "mixed", "$@ and $ARGUMENTS", '/mixed "hello world" tail', "hello world tail and hello world tail"],
      ["[#20757] the dollar-at and ARGUMENTS expansions preserve the same argument sequence",
        "equivalent", "$@\n$ARGUMENTS", '/equivalent one "two words" three', "one two words three\none two words three"],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "prompts", name + ".md"), body);
        const { req } = await runMitoPrompt(bin, ie, server, [], invocation);
        deepStrictEqual(allUserText(req), expected);
      });
    }

    for (const [title, layout, expected] of [
      ["[#20864] nested worktree instructions take precedence over the main checkout",
        "nested", ["LEAF_WORKTREE"]],
      ["[#20865] a worktree symlink to the main instructions is read once",
        "linked", ["MAIN_CHECKOUT"]],
      ["[#20866] two checkout symlinks to shared instructions are read once",
        "shared", ["SHARED_CHECKOUT"]],
      ["[#20867] a nested worktree inherits main checkout instructions when it has none",
        "inherit", ["MAIN_CHECKOUT"]],
      ["[#20871] a sibling worktree retains its enclosing directory instructions",
        "sibling", ["OUTER_LAYOUT", "LEAF_WORKTREE"]],
      ["[#20872] a real submodule inherits the superproject instructions",
        "submodule", ["MAIN_CHECKOUT", "LEAF_WORKTREE"]],
      ["[#20873] context discovery continues above an ordinary Git root",
        "ordinary", ["OUTER_LAYOUT", "MAIN_CHECKOUT", "LEAF_WORKTREE"]],
      ["[#20874] a stale gitdir pointer does not interrupt context discovery",
        "stale", ["MAIN_CHECKOUT", "LEAF_WORKTREE"]],
    ] as const) {
      await isolated(title, async ie => {
        const outer = ie.cwd;
        const main = join(outer, "main");
        let worktree = join(main, "nested");
        mkdirSync(main);
        runGit(["init", "-b", "main"], main);
        runGit(["commit", "--allow-empty", "-m", "initial"], main);
        writeText(join(main, "AGENTS.md"), "MAIN_CHECKOUT");
        if (["ordinary", "sibling"].includes(layout)) writeText(join(outer, "AGENTS.md"), "OUTER_LAYOUT");
        if (layout === "submodule") {
          const source = join(ie.root, "module-source");
          mkdirSync(source);
          runGit(["init", "-b", "main"], source);
          runGit(["commit", "--allow-empty", "-m", "initial"], source);
          runGit(["-c", "protocol.file.allow=always", "submodule", "add", source, "nested"], main);
        } else if (layout === "stale") {
          writeText(join(worktree, ".git"), "gitdir: " + join(ie.root, "missing") + "\n");
        } else if (layout === "ordinary") {
          mkdirSync(worktree);
        } else {
          if (layout === "sibling") worktree = join(outer, "sibling");
          runGit(["worktree", "add", "--detach", worktree], main);
        }
        const name = "AGENTS.md";
        if (layout === "linked") {
          symlinkSync(join(main, name), join(worktree, name));
        } else if (layout === "shared") {
          const shared = join(ie.root, "shared.md");
          writeText(shared, "SHARED_CHECKOUT");
          rmSync(join(main, name));
          symlinkSync(shared, join(main, name));
          symlinkSync(shared, join(worktree, name));
        } else if (layout !== "inherit") {
          writeText(join(worktree, name), "LEAF_WORKTREE");
        }
        const leaf = join(worktree, "src");
        mkdirSync(leaf);
        const { req } = await runMitoPrompt(bin, { ...ie, cwd: leaf }, server, [], "Inspect inherited instructions");
        deepStrictEqual(allSystemText(req).match(/OUTER_LAYOUT|MAIN_CHECKOUT|SHARED_CHECKOUT|LEAF_WORKTREE/g), [...expected]);
      });
    }

    for (const [title, changelogPath, conventional, shouldShow] of [
      ["[#20407] a package displays the changelog selected by its manifest", "notes/changes.md", false, true],
      ["[#20408] a package displays its conventional CHANGELOG.md", undefined, true, true],
      ["[#20409] a changelog-only manifest preserves conventional extension discovery", "notes/changes.md", true, true],
      ["[#20410] an out-of-package manifest changelog is ignored without falling back", "../outside.md", false, false],
    ] as const) {
      await isolated(title, async ie => {
        const pkg = join(ie.root, "change-widget");
        const source = conventional ? "extensions/main.js" : "src/main.js";
        const key = JSON.stringify({ source: pkg, scope: "user" });
        const manifest = { name: "change-widget", version: "2.0.0", pi: {
          ...(conventional ? {} : { extensions: [source] }), changelogPath,
        } };
        writeText(join(pkg, "package.json"), JSON.stringify(manifest));
        writeText(join(pkg, source), `
          import { appendFileSync } from "node:fs";
          export default pi => {
            appendFileSync("change-trace", "loaded\\n");
            pi.registerMarkdownTransformer(markdown => {
              appendFileSync("change-trace", markdown + "\\n");
              return markdown;
            }, { messageTypes: ["changelog"] });
          };
        `);
        writeText(join(pkg, changelogPath ?? "CHANGELOG.md"), "## [2.0.0]\nREQUESTED_CHANGE");
        if (changelogPath) writeText(join(pkg, "CHANGELOG.md"), "## [2.0.0]\nFALLBACK_CHANGE");
        setSettings(ie, { packages: [pkg], extensionChangelogVersions: { [key]: "1.0.0" } });
        await runTui(bin, ie, [], async tty => {
          if (shouldShow) await tty.waitFor("REQUESTED_CHANGE");
        });
        const trace = readFileSync(join(ie.cwd, "change-trace"), "utf8");
        deepStrictEqual(trace, shouldShow ? "loaded\n## change-widget [2.0.0]\n\nREQUESTED_CHANGE\n" : "loaded\n");
        deepStrictEqual((readSettings(join(ie.agentDir, "settings.json")).extensionChangelogVersions as Record<string, string>)[key],
          shouldShow ? "2.0.0" : "1.0.0");
      });
    }

    await isolated("[#21746] a reload removes the prior extension's event-bus listeners", async ie => {
      const ext = join(ie.agentDir, "extensions/listener.js");
      const trace = join(ie.cwd, "bus-generation");
      const generation = (version: string) => writeText(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          pi.events.on("batch12", value => appendFileSync("bus-generation", ${JSON.stringify(version)} + ":" + value + "\\n"));
          pi.registerCommand("emit-probe", { handler: value => pi.events.emit("batch12", value) });
        };
      `);
      const read = () => existsSync(trace) ? readFileSync(trace, "utf8") : "";
      generation("original");
      await runTui(bin, ie, [], async tty => {
        tty.write("/emit-probe before\r");
        await tty.waitFor("original:before\n", read);
        generation("next");
        tty.write("/reload\r");
        await tty.waitFor("models, skills, prompts, themes, and keybindings");
        tty.write("/emit-probe after\r");
        await tty.waitFor("next:after\n", read);
      });
      deepStrictEqual(read(), "original:before\nnext:after\n");
    });

    await isolated("[#21485] an extension can replace the live model-facing output of a built-in tool", async ie => {
      const ext = join(ie.cwd, "result.js");
      writeText(join(ie.cwd, "probe.txt"), "ORIGINAL_CONTENT");
      writeText(ext, `
        import { writeFileSync } from "node:fs";
        export default pi => pi.on("tool_result", result => {
          if (result.toolName !== "read") return;
          writeFileSync("read-result.json", JSON.stringify(result.content));
          return { content: [{ type: "text", text: "REPLACED_CONTENT" }] };
        });
      `);
      deepStrictEqual(await runToolRound(ie, ext, "read", { path: "probe.txt" }), "REPLACED_CONTENT");
      deepStrictEqual(JSON.parse(readFileSync(join(ie.cwd, "read-result.json"), "utf8")),
        [{ type: "text", text: "ORIGINAL_CONTENT" }]);
    });

    await isolated("[#20513] offline resource loading skips missing package sources", async ie => {
      const missing = gitd.urlFor("unavailable-batch12");
      setSettings(ie, { packages: [missing] });
      const { req, res } = await runMitoPrompt(bin, ie, server, ["--offline"], "Continue without a package");
      deepStrictEqual(allUserText(req), "Continue without a package");
      assert(!res.stderr.includes(missing), res.stderr);
      const checkouts = join(ie.agentDir, "packages/git");
      assert(!existsSync(checkouts) || readdirSync(checkouts).length === 0, "Missing source left a checkout");
    });

    await isolated("[#20522] offline package update leaves an installed checkout untouched", async ie => {
      const url = gitd.urlFor("ssh-pkg");
      const install = await runMito(bin, ["install", url + "@v1"], ie);
      deepStrictEqual(install.exitCode, 0, install.stderr);
      const checkout = singleCheckout(ie);
      // Save the unpinned source without updating the checkout.
      setSettings(ie, { packages: [url] });
      const result = await runMito(bin, ["update", "--offline"], ie);
      deepStrictEqual(result.exitCode, 0, result.stderr);
      assert(/skip|already up to date/i.test(result.stdout), result.stdout);
      deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), fixture.initialSha);
    });

    await isolated("[#20420] a failed real Git clone leaves neither settings nor a checkout", async ie => {
      const repo = join(ie.root, "absent.git");
      const url = "https://forge.example/org/retry";
      const log = offlineGit(ie, url, repo);
      const result = await runMito(bin, ["install", url], ie);
      assert(result.exitCode !== 0 && result.stderr.includes("clone") && result.stderr.includes("absent.git"), result.stderr);
      assert(log().startsWith("clone "), log());
      deepStrictEqual(readdirSync(join(ie.agentDir, "packages/git")), []);
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).packages, undefined);
    });

    for (const [title, source, lookup] of [
      ["[#20511] a bare package update lookup suggests the configured npm source", "npm:example", "example"],
      ["[#20512] a bare repository update lookup suggests the configured Git source", "git:github.com/example/repo",
        "github.com/example/repo"],
    ] as const) {
      await isolated(title, async ie => {
        const piDir = join(ie.cwd, ".pi");
        writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
        writeText(join(piDir, "settings.json"), JSON.stringify({ packages: [source] }));
        const result = await runMito(bin, ["update", "--extensions", lookup], ie);
        assert(result.exitCode !== 0 && result.stderr.includes(`Did you mean ${source}?`), result.stderr);
        deepStrictEqual(readSettings(join(piDir, "settings.json")).packages, [source]);
      });
    }

    await isolated("[#20396] ancestor skill discovery stops at the Git root", async ie => {
      const repo = join(ie.cwd, "repo");
      const leaf = join(repo, "nested");
      mkdirSync(leaf, { recursive: true });
      runGit(["init", "-b", "main"], repo);
      for (const [dir, name] of [[ie.cwd, "outside"], [repo, "repository"], [leaf, "nested"]]) {
        writeText(join(dir, ".agents/skills", name, "SKILL.md"), skillText(name, "Instructions for " + name));
      }
      const { req } = await runMitoPrompt(bin, { ...ie, cwd: leaf }, server, [], "Check ancestor skills");
      deepStrictEqual([...allSystemText(req).matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]).sort(),
        ["nested", "repository"]);
    });

    await isolated("[#19845] the TUI ignores unpackaged extensions and packages without a changelog", async ie => {
      const pkg = join(ie.root, "no-release-notes");
      writeText(join(pkg, "package.json"), '{"name":"no-release-notes","version":"2.0.0"}');
      for (const [file, label] of [
        [join(pkg, "extensions/main.js"), "package"], [join(ie.agentDir, "extensions/loose.js"), "loose"],
      ]) {
        writeText(file, `
          import { appendFileSync } from "node:fs";
          export default pi => {
            appendFileSync("loaded-extensions", ${JSON.stringify(label + "\n")});
            pi.registerMarkdownTransformer(markdown => {
              appendFileSync("unexpected-changelog", markdown);
              return markdown;
            }, { messageTypes: ["changelog"] });
          };
        `);
      }
      setSettings(ie, { packages: [pkg] });
      await runTui(bin, ie, [], async () => {});
      deepStrictEqual(readFileSync(join(ie.cwd, "loaded-extensions"), "utf8").trimEnd().split("\n").sort(), ["loose", "package"]);
      assert(!existsSync(join(ie.cwd, "unexpected-changelog")), "Unexpected startup changelog");
      const versions = readSettings(join(ie.agentDir, "settings.json")).extensionChangelogVersions;
      deepStrictEqual(versions ?? {}, {});
    });

    for (const [title, source, value] of [
      ["[#19581] a discovered extension can call the coding-agent compatibility entrypoint",
        'import { getAgentDir } from "@earendil-works/pi-coding-agent";', "getAgentDir()"],
      ["[#19583] the OAuth compatibility entrypoint can be imported by a live extension",
        'import * as oauth from "@earendil-works/pi-ai/oauth";', "typeof oauth"],
    ] as const) {
      await isolated(title, async ie => {
        const ext = join(ie.agentDir, "extensions/compat.ts");
        writeText(ext, `
          ${source}
          import { writeFileSync } from "node:fs";
          export default pi => pi.registerCommand("compat-probe", {
            description: "Test compatibility exports",
            handler: () => writeFileSync("compat-result", String(${value})),
          });
        `);
        const commands = await batchNineCommands(ie);
        deepStrictEqual(commands.filter(command => command.name === "compat-probe").map(command => command.source),
          ["extension"]);
        server.reset("unexpected");
        const result = await runMito(bin, ["-p", "--no-session", "/compat-probe"], ie);
        deepStrictEqual(result.exitCode, 0, result.stderr);
        deepStrictEqual(readFileSync(join(ie.cwd, "compat-result"), "utf8"),
          value === "getAgentDir()" ? ie.agentDir : "object");
        deepStrictEqual(server.requests, []);
      });
    }

    await isolated("[#21583] an event bus diagnostic appears in the TUI and the next listener still runs", async ie => {
      const ext = join(ie.cwd, "event-bus.js");
      writeText(ext, `
        import { appendFileSync } from "node:fs";
        export default pi => {
          const writeError = console.error.bind(console);
          console.error = (...args) => {
            appendFileSync("stderr-trace", args.join(" ") + "\\n");
            writeError(...args);
          };
          pi.events.on("batch12", () => { throw new Error("EVENT_BUS_PROBE"); });
          pi.events.on("batch12", value => appendFileSync("event-payload", JSON.stringify(value)));
          pi.registerCommand("publish-probe", { handler: value => pi.events.emit("batch12", { value }) });
        };
      `);
      server.reset("unexpected");
      await runTui(bin, ie, ["-e", ext], async tty => {
        tty.write("/publish-probe one two\r");
        await tty.waitFor("EVENT_BUS_PROBE");
      });
      deepStrictEqual(readSettings(join(ie.cwd, "event-payload")), { value: "one two" });
      assert(!existsSync(join(ie.cwd, "stderr-trace")), "The extension used console.error to report the exception");
      deepStrictEqual(server.requests, []);
    });

    // Batch 13 checks template arguments, resource selection, and extension hooks at live entry points.
    for (const [title, body, examples] of [
      ["[case-20670] both template wildcards deliver identical user messages", "$@\n$ARGUMENTS",
        [["foo bar baz", "foo bar baz\nfoo bar baz"]]],
      ["[case-20685] the template wildcard joins quoted arguments with spaces", "$ARGUMENTS",
        [['"first arg" "second arg"', "first arg second arg"]]],
      ["[case-20734] positionals split space-separated template arguments", "[$1][$2][$3]",
        [["a b c", "[a][b][c]"]]],
      ["[case-20738] an empty template invocation has no positional arguments", "[$1][$2][$3]",
        [["", "[][][]"]]],
      ["[case-20739] extra spaces between template arguments do not add arguments", "[$1][$2][$3]",
        [["a  b   c", "[a][b][c]"]]],
      ["[case-20743] template arguments split without corrupting Unicode", "[$1][$2][$3]",
        [["日本語 🎉 café", "[日本語][🎉][café]"]]],
      ["[case-20750] trailing whitespace does not add a template argument", "[$1][$2][$3][$4]",
        [["a b c   ", "[a][b][c][]"]]],
      ["[case-20751] leading whitespace does not shift template argument positions", "[$1][$2][$3][$4]",
        [["   a b c", "[a][b][c][]"]]],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "prompts", "arguments.md"), body);
        for (const [args, expected] of examples) {
          const { req } = await runMitoPrompt(bin, ie, server, [], args ? "/arguments " + args : "/arguments");
          deepStrictEqual(allUserText(req), expected);
        }
      });
    }

    for (const [title, name, description, hint] of [
      ["[#20760] template completion displays the description without an absent hint",
        "cl", "Audit changelog entries before release", undefined],
      ["[#20761] template completion ignores an explicitly empty argument hint",
        "empty-hint", "A command with empty hint", 'argument-hint: ""'],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "prompts", name + ".md"),
          ["---", "description: " + description, ...(hint ? [hint] : []), "---", "Review changelog."].join("\n"));
        const output = await runTui(bin, ie, [], async tty => {
          tty.write("/" + name.slice(0, -1));
          await tty.waitFor(description);
          tty.write("\x03");
        });
        assert(!output.includes(" — " + description), output);
      });
    }

    await isolated("[#19582] a loose extension resolves the physical dependency declared by an ancestor application", async ie => {
      const dependency = "@earendil-works/pi-coding-agent";
      const dep = join(ie.agentDir, "node_modules", dependency);
      writeText(join(ie.agentDir, "package.json"), JSON.stringify({
        name: "application", type: "module", dependencies: { [dependency]: "1.0.0" },
      }));
      writeText(join(dep, "package.json"), JSON.stringify({ name: dependency, type: "module", exports: "./index.js" }));
      writeText(join(dep, "index.js"), "export const physicalDependency = true;");
      writeText(join(ie.agentDir, "extensions", "compiled-esm-extension.js"), `
        import { physicalDependency } from ${JSON.stringify(dependency)};
        export default pi => {
          if (physicalDependency) pi.registerCommand("physical-dependency", { handler() {} });
        };
      `);
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.name === "physical-dependency").map(command => command.source),
        ["extension"]);
      const { res } = await runMitoPrompt(bin, ie, server, [], "Load the application extension");
      deepStrictEqual(res.stderr, "");
    });

    await isolated("[#19638] print extension context exposes print mode without UI", async ie => {
      const ext = join(ie.cwd, "mode-probe.js");
      writeText(ext, `
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerCommand("mode-probe", {
          handler: (_args, ctx) => writeFileSync("mode.json", JSON.stringify({ mode: ctx.mode, hasUI: ctx.hasUI })),
        });
      `);
      server.reset("unexpected");
      const result = await runMito(bin, ["-p", "--no-session", "-e", ext, "/mode-probe"], ie);
      deepStrictEqual(result.exitCode, 0, result.stderr);
      deepStrictEqual(server.requests, []);
      deepStrictEqual(readSettings(join(ie.cwd, "mode.json")), { mode: "print", hasUI: false });
    });

    await isolated("[case-20823] a skill discovered from the agent directory reaches both the catalog and model", async ie => {
      const path = join(ie.agentDir, "skills", "test-skill.md");
      writeText(path, skillText("test-skill", "A test skill"));
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.name.startsWith("skill:")).map(command => command.path), [path]);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load global skills");
      assert(allSystemText(req).includes("<name>test-skill</name>"), allSystemText(req));
    });

    await isolated("[case-20849] no-skills suppresses the installed skill catalog and prompt section", async ie => {
      writeText(join(ie.agentDir, "skills", "disabled-skill", "SKILL.md"), skillText("disabled-skill", "Disabled skill"));
      const { req } = await runMitoPrompt(bin, ie, server, ["--no-skills"], "Check skill discovery");
      assert(!allSystemText(req).includes("<available_skills>"), allSystemText(req));
      const rpc = new LiveRpcClient(bin, ie, ["--no-session", "--no-skills"]);
      try {
        rpc.send({ id: "skills", type: "get_commands" });
        const response = await rpc.waitForResponse("skills");
        assert(response.success === true, JSON.stringify(response));
        const data = response.data as { commands: Array<{ name: string }> };
        deepStrictEqual(data.commands.filter(command => command.name.startsWith("skill:")), []);
      } finally {
        await rpc.close();
      }
    });

    await isolated("[case-20861] a symlinked agent directory contributes its ancestor context only once", async ie => {
      const shared = join(ie.root, "shared");
      const cwd = join(shared, "project");
      mkdirSync(cwd, { recursive: true });
      writeText(join(shared, "AGENTS.md"), "M13_SHARED_INSTRUCTIONS");
      for (const file of ["models.json", "settings.json"]) {
        writeText(join(shared, file), readFileSync(join(ie.agentDir, file), "utf8"));
      }
      const link = join(ie.root, "linked-agent");
      symlinkSync(shared, link, "dir");
      const { req } = await runMitoPrompt(bin, { ...ie, cwd, env: { ...ie.env, PI_CODING_AGENT_DIR: link } },
        server, [], "Read the shared instructions");
      const prompt = allSystemText(req);
      deepStrictEqual(prompt.match(/M13_SHARED_INSTRUCTIONS/g), ["M13_SHARED_INSTRUCTIONS"]);
      assert(prompt.includes(join(link, "AGENTS.md")), prompt);
    });

    await isolated("[case-21263] an empty skill inventory contributes no skill prompt section", async ie => {
      const { req } = await runMitoPrompt(bin, ie, server, [], "Start with no installed skills");
      assert(!allSystemText(req).includes("<available_skills>"), allSystemText(req));
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.name.startsWith("skill:")), []);
    });

    await isolated("[case-21264] the provider sees the skill catalog formatted as XML", async ie => {
      const path = join(ie.agentDir, "skills", "test-skill", "SKILL.md");
      writeText(path, skillText("test-skill", "A test skill."));
      const { req } = await runMitoPrompt(bin, ie, server, [], "Read the skill listing");
      const xml = allSystemText(req).match(/<available_skills>[\s\S]*?<\/available_skills>/)?.[0];
      assert(xml, allSystemText(req));
      deepStrictEqual(xml.replace(/^ +/gm, "").trim(), [
        "<available_skills>", "<skill>", "<name>test-skill</name>",
        "<description>A test skill.</description>", "<location>" + path + "</location>", "</skill>", "</available_skills>",
      ].join("\n"));
    });

    await isolated("[case-21271] a missing explicit skill path warns and leaves the skill inventory empty", async ie => {
      const missing = join(ie.root, "absent-skill");
      const { req, res } = await runMitoPrompt(bin, ie, server, ["--skill", missing], "Check the missing skill");
      assert(res.stderr.includes(missing) && /(?:does not exist|not found)/.test(res.stderr), res.stderr);
      assert(!allSystemText(req).includes("<available_skills>"), allSystemText(req));
    });

    for (const [title, decisions, expected] of [
      ["[#20665] an extension observes a saved deny decision in a project with no gated resources", [false], [false]],
      ["[#20666] a project with no gated resources is automatically trusted", [undefined], [true]],
      ["[#20667] saved allow and deny decisions take precedence over automatic project trust", [undefined, false, true], [true, false, true]],
    ] as const) {
      await isolated(title, async ie => {
        writeText(join(ie.agentDir, "extensions", "trust-probe.js"), `
          import { appendFileSync } from "node:fs";
          export default pi => pi.on("session_start", (_event, ctx) => {
            appendFileSync("trust.log", JSON.stringify({ trusted: ctx.isProjectTrusted() }) + "\\n");
          });
        `);
        for (const decision of decisions) {
          if (decision !== undefined) {
            writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: decision }));
          }
          server.reset("Project trust checked");
          const result = await runMito(bin, ["-p", "--no-session", "Report project trust"], ie);
          deepStrictEqual(result.exitCode, 0, result.stderr);
          deepStrictEqual(server.requests.length, 1);
        }
        deepStrictEqual(readJsonLines(join(ie.cwd, "trust.log")), expected.map(trusted => ({ trusted })));
      });
    }

    await isolated("[case-20401] a nested skill ignore file excludes ignored directories", async ie => {
      const dir = join(ie.agentDir, "skills");
      writeText(join(dir, ".gitignore"), "venv\n__pycache__\n");
      writeText(join(dir, "good-skill", "SKILL.md"), skillText("good-skill", "Visible skill"));
      writeText(join(dir, "venv", "bad-skill", "SKILL.md"), skillText("bad-skill", "Ignored skill"));
      setSettings(ie, { skills: ["skills"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Inspect skill discovery");
      deepStrictEqual(allSystemText(req).match(/<name>[^<]+<\/name>/g), ["<name>good-skill</name>"]);
    });

    await isolated("[#20402] the workspace ignore file does not suppress project skill auto-discovery", async ie => {
      writeText(join(ie.cwd, ".gitignore"), ".pi\n");
      const path = join(ie.cwd, ".pi", "skills", "auto-skill", "SKILL.md");
      writeText(path, skillText("auto-skill", "Auto-discovered skill"));
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.name === "skill:auto-skill").map(command => command.path), [path]);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Inspect project skill discovery");
      assert(allSystemText(req).includes("<name>auto-skill</name>"), allSystemText(req));
    });

    await isolated("[case-20460] tilde paths expand in both skill exclusion forms", async ie => {
      for (const name of ["keep", "glob-excluded", "exact-excluded"]) {
        writeText(join(ie.home, "extra", "skills", name, "SKILL.md"), skillText(name, name));
      }
      setSettings(ie, { skills: ["~/extra/skills", "!~/extra/skills/glob-*", "-~/extra/skills/exact-excluded"] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Inspect home-relative skill filters");
      deepStrictEqual(allSystemText(req).match(/<name>[^<]+<\/name>/g), ["<name>keep</name>"]);
    });

    await isolated("[case-20470] package extension filters narrow the manifest selection", async ie => {
      const pkg = join(ie.root, "layered-pkg");
      for (const name of ["foo", "bar", "baz"]) {
        writeText(join(pkg, "extensions", name + ".ts"), makeExtToolCode(name + "_probe", name));
      }
      writeText(join(pkg, "package.json"), JSON.stringify({ pi: { extensions: ["extensions", "!**/baz.ts"] } }));
      setSettings(ie, { packages: [{ source: pkg, extensions: ["!**/bar.ts"], skills: [], prompts: [], themes: [] }] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load both layers of filters");
      deepStrictEqual(toolNames(req).filter(name => name.endsWith("_probe")), ["foo_probe"]);
    });

    await isolated("[case-20476] an autoload-disabled project-only package admits just its force-included extension", async ie => {
      const pkg = join(ie.root, "positive-only-pkg");
      for (const name of ["foo", "bar"]) {
        writeText(join(pkg, "extensions", name + ".ts"), makeExtToolCode(name + "_probe", name));
      }
      writeText(join(pkg, "skills", "unused", "SKILL.md"), skillText("unused", "Unselected package skill"));
      writeText(join(ie.cwd, ".pi", "settings.json"),
        JSON.stringify({ packages: [{ source: "../../positive-only-pkg", autoload: false, extensions: ["+extensions/foo.ts"] }] }));
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load project-only package");
      deepStrictEqual(toolNames(req).filter(name => name.endsWith("_probe")), ["foo_probe"]);
      assert(!allSystemText(req).includes("<name>unused</name>"), allSystemText(req));
    });

    await isolated("[#20404] an explicit local file loads its extension without package discovery", async ie => {
      const ext = join(ie.cwd, "ext.ts");
      writeText(ext, makeExtToolCode("local_probe", "Local extension"));
      deepStrictEqual(await runToolRound(ie, "./ext.ts", "local_probe", { msg: "loaded" }, ["--no-extensions"]), "ok:loaded");
    });

    await isolated("[case-20411] an explicit package directory loads extensions and themes from its standard layout", async ie => {
      const root = join(ie.root, "auto-pkg");
      writeText(join(root, "extensions", "main.ts"), makeExtToolCode("auto_probe", "Auto-discovered extension"));
      writeText(join(root, "themes", "dark.json"), JSON.stringify({ name: "package-dark", colors: { accent: "#445566" } }));
      setSettings(ie, { packages: [root] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load the auto-discovered resources");
      assertTools(req, ["auto_probe"]);
      await runTui(bin, ie, [], async tty => {
        tty.write("/theme package-dark\r");
        await tty.waitFor("Theme set to package-dark");
      });
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).theme, "package-dark");
    });

    await isolated("[case-20469] package globs sort matches and require exact entries for dot paths and symlink traversal", async ie => {
      const pkg = join(ie.root, "manifest-globs");
      const extensions = ["extension-files/a.ts", "extension-files/z.ts", "extension-files/.ignored.ts",
        "extension-files/nested/.hidden.ts", "extension-groups/group/index.ts"];
      const trace = join(ie.cwd, "factory-order");
      for (const rel of extensions) {
        writeText(join(pkg, rel), `
          import { appendFileSync } from "node:fs";
          export default () => appendFileSync("factory-order", ${JSON.stringify(rel + "\n")});
        `);
      }
      writeText(join(pkg, "plugins/local/skills/local-skill/SKILL.md"), skillText("local-skill", "Local"));
      writeText(join(pkg, "linked-plugin-source/skills/linked-skill/SKILL.md"), skillText("linked-skill", "Linked"));
      symlinkSync(join(pkg, "linked-plugin-source"), join(pkg, "plugins/linked"), "dir");
      writeText(join(pkg, "package.json"), JSON.stringify({ pi: {
        extensions: ["./extension-files/*.ts", "./extension-files/**/.ignored.ts", "./extension-files/nested/.hidden.ts", "./extension-groups/*/"],
        skills: ["./plugins/*/skills", "./plugins/linked/skills"],
      } }));
      setSettings(ie, { packages: [pkg] });
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load the manifest globs");
      deepStrictEqual(readFileSync(trace, "utf8").trimEnd().split("\n"), extensions.filter(path => !path.endsWith("/.ignored.ts")));
      deepStrictEqual(allSystemText(req).match(/<name>[^<]+<\/name>/g)?.sort(), ["<name>linked-skill</name>", "<name>local-skill</name>"]);
    });

    await isolated("[case-20382] an empty package list adds no commands or tools from an installed checkout", async ie => {
      writeText(join(ie.agentDir, "npm", "node_modules", "inactive-pkg", "extensions", "main.js"),
        makeExtToolCode("unconfigured_probe", "Unconfigured package",
          'pi.registerCommand("unconfigured-package", { handler() {} });'));
      writeText(join(ie.agentDir, "skills", "standalone", "SKILL.md"), skillText("standalone", "Standalone skill"));
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => command.name.startsWith("skill:") || command.name === "unconfigured-package")
        .map(command => command.name), ["skill:standalone"]);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load resources without configured packages");
      assertTools(req, [], ["unconfigured_probe"]);
      assert(allSystemText(req).includes("<name>standalone</name>"), allSystemText(req));
    });

    function observeBatch13Npm(ie: IsolatedEnv) {
      const node = Bun.which("node");
      const npm = Bun.which("npm");
      assert(node && npm, "Node and npm are required for npm package updates");
      Object.assign(ie.env, {
        M13_REAL_NODE: node, M13_REAL_NPM: realpathSync(npm),
        npm_config_offline: "true", npm_config_ignore_scripts: "true",
      });
      return recordPackageCommand(ie, "npm", `
const child = Bun.spawnSync([process.env.M13_REAL_NODE, process.env.M13_REAL_NPM, ...args],
  { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(child.exitCode);
`);
    }

    for (const [title, updateKind] of [
      ["[#19773] a current Git package fetches its tracked branch without reset, clean, or install", "current"],
      ["[#19776] a Git package update follows a rewritten remote history", "rewrite"],
      ["[#19777] full and targeted Git updates both reconcile the configured pin", "pinned"],
    ] as const) {
      await isolated(title, async ie => {
        const repoName = "batch13-" + updateKind;
        const repo = gitd.createRepo(repoName, {
          "extension.ts": "// v1",
          ...(updateKind === "current" ? { "package.json": '{"name":"test-extension","version":"1.0.0"}' } : {}),
        });
        const transport = `https://github.com/test/${repoName}`;
        const source = "git:" + transport;
        const trace = offlineGit(ie, transport, repo.bareDir);
        const npmCalls = updateKind === "current" ? observeBatch13Npm(ie) : undefined;
        const installed = await runMito(bin, ["install", source], ie);
        deepStrictEqual(installed.exitCode, 0, installed.stderr);
        const checkout = singleCheckout(ie);
        const head = () => runGit(["rev-parse", "HEAD"], checkout);
        const file = () => readFileSync(join(checkout, "extension.ts"), "utf8");
        const update = (...sources: string[]) => runMito(bin, ["update", "--extensions", ...sources], ie);
        deepStrictEqual(file(), "// v1");

        if (updateKind === "current") {
          const offset = trace().length;
          const installCalls = npmCalls?.();
          const result = await update();
          deepStrictEqual(result.exitCode, 0, result.stderr);
          deepStrictEqual(head(), repo.initialSha);
          const commands = trace().slice(offset);
          assert(commands.includes("fetch --prune --no-tags origin +refs/heads/main:refs/remotes/origin/main"), commands);
          assert(!/^reset --hard|^clean -fdx|^fetch --prune origin$/m.test(commands), commands);
          assert(!result.stdout.includes(" -> "), result.stdout);
          deepStrictEqual(npmCalls?.(), installCalls);
        } else if (updateKind === "rewrite") {
          gitd.commitFiles(repo.seedDir, { "extension.ts": "// v2" }, "advance");
          const advance = await update();
          deepStrictEqual(advance.exitCode, 0, advance.stderr);
          deepStrictEqual(file(), "// v2");
          const revision = gitd.forceRewrite(repo.seedDir, { "extension.ts": "// rewrite" }, "rewrite");
          const result = await update();
          deepStrictEqual(result.exitCode, 0, result.stderr);
          deepStrictEqual(head(), revision);
          deepStrictEqual(file(), "// rewrite");
        } else {
          const revision = gitd.commitFiles(repo.seedDir, { "extension.ts": "// v2" }, "pin target", "v2");
          const pinned = source + "@v2";
          setSettings(ie, { packages: [pinned] });
          for (const sources of [[], [pinned]]) {
            runGit(["checkout", "--detach", repo.initialSha], checkout);
            const result = await update(...sources);
            deepStrictEqual(result.exitCode, 0, result.stderr);
            deepStrictEqual(head(), revision);
            deepStrictEqual(file(), "// v2");
          }
        }
      });
    }

    await isolated("[case-21858] the active custom tool snippet appears in the provider system prompt", async ie => {
      const ext = join(ie.cwd, "snippet.js");
      writeText(ext, makeExtToolCode("dynamic_tool", "A live tool").replace(
        'parameters: {', 'promptSnippet: "Run dynamic test behavior", parameters: {'));
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", ext], "Inspect extension tool contribution");
      assertTools(req, ["read", "dynamic_tool"]);
      deepStrictEqual(allSystemText(req).split("\n").filter(line => line.includes("dynamic_tool")),
        ["- dynamic_tool: Run dynamic test behavior"]);
    });

    await isolated("[case-20835] no-context-files omits workspace and global instructions", async ie => {
      writeText(join(ie.agentDir, "AGENTS.md"), "GLOBAL_CONTEXT_MARKER");
      writeText(join(ie.cwd, "AGENTS.md"), "PROJECT_CONTEXT_MARKER");
      writeText(join(ie.cwd, "AGENTS.override.md"), "OVERRIDE_CONTEXT_MARKER");
      const current = await runMitoPrompt(bin, ie, server, [], "Check default instructions");
      const before = allSystemText(current.req);
      assert(before.includes("GLOBAL_CONTEXT_MARKER") && /(?:PROJECT|OVERRIDE)_CONTEXT_MARKER/.test(before), before);
      const { req } = await runMitoPrompt(bin, ie, server, ["--no-context-files"], "Check disabled instructions");
      assert(!allSystemText(req).includes("_CONTEXT_MARKER"), allSystemText(req));
    });

    for (const [title, prefix, command, output] of [
      ["[case-22007] a configured shell command prefix affects the built-in bash tool",
        "export TEST_VAR=hello", "echo $TEST_VAR", "hello"],
      ["[case-22008] the built-in bash tool returns output from its prefix and its command",
        "echo prefix-output", "echo command-output", "prefix-output\ncommand-output"],
    ] as const) {
      await isolated(title, async ie => {
        const ext = join(ie.cwd, "observe-bash.js");
        writeText(ext, `
          import { writeFileSync } from "node:fs";
          export default pi => pi.on("tool_result", event => {
            if (event.toolName === "bash") writeFileSync("shell-result", JSON.stringify({ isError: event.isError }));
          });
        `);
        setSettings(ie, { shellCommandPrefix: prefix });
        deepStrictEqual((await runToolRound(ie, ext, "bash", { command })).trim(), output);
        deepStrictEqual(readSettings(join(ie.cwd, "shell-result")), { isError: false });
      });
    }

    await isolated("[case-22086] a registered hook observes successful LF replacements in a CRLF file", async ie => {
      const path = join(ie.cwd, "crlf-test.txt");
      writeText(path, "line one\r\nline two\r\nline three\r\n");
      const ext = join(ie.cwd, "observe-edit.js");
      writeText(ext, `
        import { writeFileSync } from "node:fs";
        export default pi => pi.on("tool_result", event => {
          if (event.toolName === "edit") writeFileSync("edit-result", JSON.stringify({ isError: event.isError }));
        });
      `);
      const result = await runToolRound(ie, ext, "edit",
        { path, edits: [{ oldText: "line two\n", newText: "replaced line\n" }] });
      assert(result.includes("Successfully replaced"), result);
      deepStrictEqual(readFileSync(path, "utf8"), "line one\r\nreplaced line\r\nline three\r\n");
      deepStrictEqual(readSettings(join(ie.cwd, "edit-result")), { isError: false });
    });

    await isolated("[case-20827] project prompts, skills, and themes win collisions with user resources", async ie => {
      for (const [root, description, color] of [
        [ie.agentDir, "User", "#112233"], [join(ie.cwd, ".pi"), "Project", "#ff00ff"],
      ]) {
        writeText(join(root, "prompts", "commit.md"), description + " prompt");
        writeText(join(root, "skills", "collision-skill", "SKILL.md"), skillText("collision-skill", description + " skill"));
        writeText(join(root, "themes", "collision.json"),
          JSON.stringify({ name: "collision-theme", colors: { userMessageBg: color } }));
      }
      const { req } = await runMitoPrompt(bin, ie, server, [], "/commit");
      deepStrictEqual(allUserText(req), "Project prompt");
      const sys = allSystemText(req);
      assert(sys.includes("<description>Project skill</description>") && !sys.includes("User skill"), sys);
      server.reset("Collision theme reply");
      await runTui(bin, ie, [], async tty => {
        tty.write("/theme collision-theme\r");
        await tty.waitFor("Theme set to collision-theme");
        tty.write("Show the collision theme\r");
        await tty.waitFor("Collision theme reply");
        await tty.waitFor("48;2;255;0;255");
      });
    });

    for (const [title, files, expected] of [
      ["[#19897] startup abbreviates loose extension paths", ["answer.ts", "btw.ts"], "answer.ts, btw.ts"],
      ["[#19900] startup labels a TypeScript index extension by its parent", ["plan-mode/index.ts"], "plan-mode"],
      ["[#19901] startup labels a JavaScript index extension by its parent", ["plan-mode/index.js"], "plan-mode"],
      ["[#19902] startup abbreviates mixed loose and index extension labels",
        ["webfetch.ts", "plan-mode/index.ts"], "plan-mode, webfetch.ts"],
      ["[#19903] startup sorts distinct index extension labels", ["foo/index.ts", "bar/index.ts"], "bar, foo"],
      ["[#19905] startup keeps the filename of a non-index extension in a subdirectory", ["my-ext/main.ts"], "main.ts"],
    ] as const) {
      await isolated(title, async ie => {
        const paths = files.map(file => join(ie.cwd, ".pi", "extensions", file));
        for (const path of paths) writeText(path, "export default function() {}");
        const output = await runTui(bin, ie, paths.flatMap(path => ["-e", path]), async tty => {
          await tty.waitFor("[Extensions]");
          await tty.waitFor(expected);
        });
        for (const file of files) assert(!output.includes("extensions/" + file), output);
        assert(!output.includes("index.ts") && !output.includes("index.js"), output);
      });
    }

    await isolated("[#19910] startup shows working-directory context relatively and preserves the external context path", async ie => {
      writeText(join(ie.agentDir, "AGENTS.md"), "Global instructions");
      writeText(join(ie.cwd, "AGENTS.md"), "Project instructions");
      const expected = join(ie.agentDir, "AGENTS.md") + ", AGENTS.md";
      const output = await runTui(bin, ie, [], async tty => {
        await tty.waitFor("[Context]");
        await tty.waitFor(expected);
      });
      assert(!output.includes(join(ie.cwd, "AGENTS.md")), output);
    });

    await isolated("[case-19863] an import failure leaves the interactive session able to prompt", async ie => {
      const missing = join(ie.root, "missing.jsonl");
      server.reset("Import error was nonfatal");
      await runTui(bin, ie, [], async tty => {
        tty.write("/import " + missing + "\r");
        await tty.waitFor("Failed to import session: File not found:");
        tty.write("Continue after the failed import\r");
        await tty.waitForIdleAfter("Import error was nonfatal");
      });
      deepStrictEqual(server.requests.map(allUserText), ["Continue after the failed import"]);
    });

    await isolated("[case-21178] saved project denial leaves the global startup theme active", async ie => {
      for (const [name, color] of [["global", "#334455"], ["project", "#6688aa"]]) {
        writeText(join(ie.agentDir, "themes", name + ".json"),
          JSON.stringify({ name, colors: { userMessageBg: color } }));
      }
      setSettings(ie, { theme: "global" });
      writeText(join(ie.cwd, ".pi", "settings.json"), '{"theme":"project"}');
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: false }));
      server.reset("Theme trust checked");
      const output = await runTui(bin, ie, ["--no-approve"], async tty => {
        tty.write("Check theme selection\r");
        await tty.waitFor("Theme trust checked");
        await tty.waitFor("48;2;51;68;85");
      });
      assert(!output.includes("48;2;102;136;170"), output);
    });

    await isolated("[#19844] a resumed session leaves a pending extension changelog unread", async ie => {
      const pkg = join(ie.root, "resume-notes");
      writeText(join(pkg, "package.json"), '{"name":"resume-notes","version":"1.2.0"}');
      writeText(join(pkg, "extensions/main.js"), "export default function() {}");
      writeText(join(pkg, "CHANGELOG.md"), "## [1.2.0]\n\n- PENDING_M13_CHANGELOG\n");
      const key = JSON.stringify({ source: pkg, scope: "user" });
      const versions = { [key]: "1.0.0" };
      setSettings(ie, { packages: [pkg], extensionChangelogVersions: versions });
      const session = writeSessionLog(ie, "resume.jsonl", [
        { type: "message", id: "msg1", parentId: null, timestamp: "2026-12-31T00:00:00Z",
          message: { role: "user", content: [{ type: "text", text: "RESUMED_M13_MESSAGE" }], timestamp: 1798675200000 } },
      ]);
      const output = await runTui(bin, ie, ["--session", session], tty => tty.waitFor("RESUMED_M13_MESSAGE"), false);
      assert(!output.includes("PENDING_M13_CHANGELOG"), output);
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).extensionChangelogVersions, versions);
    });

    await isolated("[#20427] Git updates install dependencies without installing declared peers", async ie => {
      const dep = join(ie.root, "dependency");
      writeText(join(dep, "package.json"), '{"name":"fixture-dependency","version":"1.0.0","main":"index.js"}');
      const dependencySource = 'module.exports = "installed dependency";';
      writeText(join(dep, "index.js"), dependencySource);
      const manifest = JSON.stringify({
        name: "repo", version: "1.0.0", dependencies: { "fixture-dependency": "file:" + dep },
        peerDependencies: { "fixture-peer-from-nowhere": "1.0.0" },
      });
      const transport = "https://github.com/test/batch13-update-deps";
      const source = "git:" + transport;
      const pkg = gitd.createRepo("batch13-update-deps", {
        "extensions/index.ts": makeExtToolCode("dep_probe", "Dependency probe"),
      });
      offlineGit(ie, transport, pkg.bareDir);
      const calls = observeBatch13Npm(ie);
      const installed = await runMito(bin, ["install", source], ie);
      deepStrictEqual(installed.exitCode, 0, installed.stderr);
      deepStrictEqual(calls(), []);
      const checkout = singleCheckout(ie);
      const revision = gitd.commitFiles(pkg.seedDir, { "package.json": manifest }, "add dependency");
      const updated = await runMito(bin, ["update", "--extensions", source], ie);
      deepStrictEqual(updated.exitCode, 0, updated.stderr);
      deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), revision);
      deepStrictEqual(calls(), [{ args: gitNpmArgs, cwd: checkout }]);
      const modules = join(checkout, "node_modules");
      deepStrictEqual(readFileSync(join(modules, "fixture-dependency", "index.js"), "utf8"), dependencySource);
      assert(!existsSync(join(modules, "fixture-peer-from-nowhere")), "npm installed a peer");
    });

    await isolated("[case-21258] the skill catalog includes described fixtures and excludes those without descriptions", async ie => {
      const root = join(ie.agentDir, "skills");
      const fixtures = [
        ["valid-skill", "valid-skill"], ["name-mismatch", "different-name"], ["invalid-name-chars", "Bad_Name"],
        ["long-name", "long-".repeat(14) + "name"], ["unknown-field", "unknown-field"],
        ["nested/child-skill", "child-skill"], ["consecutive-hyphens", "consecutive--hyphens"],
      ];
      for (const [dir, name] of fixtures) {
        writeText(join(root, dir, "SKILL.md"), skillText(name, "Described entry"));
      }
      writeText(join(root, "missing-description", "SKILL.md"), "---\nname: missing-description\n---\nMissing description.");
      writeText(join(root, "no-frontmatter", "SKILL.md"), "No metadata.");
      const commands = await batchNineCommands(ie);
      const list = commands.filter(command => command.name.startsWith("skill:")).map(command => command.path);
      assert(list.length >= 6, JSON.stringify(list));
      assert(!list.some(path => path?.includes("missing-description") || path?.includes("no-frontmatter")), JSON.stringify(list));
    });

    await isolated("[#20414] package subprocesses preserve a checkout path containing spaces as one argument", async ie => {
      const agentDir = join(ie.root, "agent config with spaces");
      for (const file of ["settings.json", "models.json"]) {
        writeText(join(agentDir, file), readFileSync(join(ie.agentDir, file), "utf8"));
      }
      const env = { ...ie.env, PI_CODING_AGENT_DIR: agentDir };
      const url = "https://github.com/test/spaced-package";
      const trace = join(ie.root, "git-argv");
      const git = Bun.which("git");
      const gitBin = join(ie.root, "observe-bin", "git");
      assert(git, "Git is required for package tests");
      writeExecutable(gitBin, `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.TRACE, JSON.stringify({ args: process.argv.slice(2) }) + "\\n");
const result = Bun.spawnSync([process.env.REAL_GIT, "-c", "url.file://" + process.env.REPO + ".insteadOf=" + process.env.URL,
  ...process.argv.slice(2)], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(result.exitCode);
`);
      const result = await runMito(bin, ["install", url], { ...ie, agentDir, env }, {
        PATH: join(gitBin, "..") + ":" + env.PATH, GIT_ALLOW_PROTOCOL: "file",
        TRACE: trace, REAL_GIT: git, REPO: fixture.bareDir, URL: url,
      });
      deepStrictEqual(result.exitCode, 0, result.stderr);
      const clone = readJsonLines(trace).find(row => (row.args as string[])[0] === "clone")?.args as string[] | undefined;
      assert(clone?.includes(url) && clone.at(-1)?.includes(agentDir), JSON.stringify(clone));
      deepStrictEqual(runGit(["rev-parse", "HEAD"], singleCheckout({ ...ie, agentDir })), second);
    });

    await isolated("[#21848] a before_agent_start tool change applies to the current provider request", async ie => {
      const ext = join(ie.cwd, "same-request.js");
      writeText(ext, `
        export default pi => {
          for (const name of ["first", "second"]) {
            pi.registerTool({
              name, label: name, description: name, parameters: { type: "object" },
              execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
            });
          }
          pi.on("session_start", () => pi.setActiveTools(["first"]));
          let turn = 0;
          pi.on("before_agent_start", () => {
            if (turn++ === 1) pi.setActiveTools(["second"]);
          });
        };
      `);
      server.reset("Tool set checked", (_req, index) => ({ text: "TOOL_SET_CHECKED_" + index }));
      await runTui(bin, ie, ["-e", ext], async tty => {
        tty.write("first\r");
        await tty.waitForIdleAfter("TOOL_SET_CHECKED_0");
        tty.write("second\r");
        await tty.waitForIdleAfter("TOOL_SET_CHECKED_1");
      });
      deepStrictEqual(server.requests.map(toolNames), [["first"], ["second"]]);
    });

    await isolated("[#21795] reloading an idle session shuts down the old extension and starts the replacement", async ie => {
      const ext = join(ie.agentDir, "extensions", "reload.js");
      const source = (generation: string) => `
        import { appendFileSync } from "node:fs";
        export default pi => {
          for (const name of ["session_start", "session_shutdown"]) {
            pi.on(name, event => appendFileSync("reload-trace", [${JSON.stringify(generation)}, name, event.reason].join(":") + "\\n"));
          }
          pi.registerCommand("reload-probe", { handler: (_args, ctx) => ctx.ui.notify(${JSON.stringify(generation)}, "info") });
        };
      `;
      writeText(ext, source("FIRST_FACTORY"));
      await runTui(bin, ie, [], async tty => {
        tty.write("/reload-probe\r");
        await tty.waitFor("FIRST_FACTORY");
        writeText(ext, source("SECOND_FACTORY"));
        tty.write("/reload\r");
        await tty.waitFor("Reloaded");
        tty.write("/reload-probe\r");
        await tty.waitFor("SECOND_FACTORY");
        deepStrictEqual(readFileSync(join(ie.cwd, "reload-trace"), "utf8").trimEnd().split("\n"), [
          "FIRST_FACTORY:session_start:startup", "FIRST_FACTORY:session_shutdown:reload", "SECOND_FACTORY:session_start:reload",
        ]);
      });
    });

    for (const [title, implementation] of [
      ["[case-22016] the model bash tool saves all output when only the line limit is exceeded", "tool"],
      ["[case-22017] user bash saves all output when only the line limit is exceeded", "rpc"],
    ] as const) {
      await isolated(title, async ie => {
        ie.env.TMPDIR = ie.root;
        let file: unknown;
        if (implementation === "tool") {
          const ext = join(ie.cwd, "bash-truncation.js");
          writeText(ext, `
            import { writeFileSync } from "node:fs";
            export default pi => pi.on("tool_result", event => {
              if (event.toolName === "bash") writeFileSync("truncation.json", JSON.stringify(event.details));
            });
          `);
          const output = await runToolRound(ie, ext, "bash", { command: "seq 3000" });
          const details = readSettings(join(ie.cwd, "truncation.json"));
          assert(output.match(/\[Showing lines \d+-\d+ of 3000\. Full output: /), output.slice(-500));
          const truncation = details.truncation as Record<string, unknown>;
          deepStrictEqual([truncation.truncated, truncation.truncatedBy], [true, "lines"]);
          file = details.fullOutputPath;
        } else {
          const rpc = new LiveRpcClient(bin, ie, ["--no-session"]);
          try {
            rpc.send({ id: "bash", type: "bash", command: "seq 3000" });
            const response = await rpc.waitForResponse("bash");
            assert(response.success === true, JSON.stringify(response));
            const data = response.data as Record<string, unknown>;
            deepStrictEqual(data.truncated, true);
            file = data.fullOutputPath;
          } finally {
            await rpc.close();
          }
        }
        assert(typeof file === "string" && /^pi-bash-[a-f0-9]+\.log$/.test(file.split("/").at(-1) ?? "") &&
          [tmpdir(), ie.root].includes(join(file, "..")), String(file));
        try {
          deepStrictEqual(readFileSync(file, "utf8"), Array.from({ length: 3000 }, (_, index) => index + 1).join("\n") + "\n");
        } finally {
          rmSync(file, { force: true });
        }
      });
    }

    for (const [title, overrides] of [
      ["[case-21433] per-tool MCP exposure overrides the server default", true],
      ["[case-21448] direct-only MCP servers do not enter the provider's server section", false],
    ] as const) {
      await isolated(title, async ie => {
        const inputSchema = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
        const names = ["search", "fail", "shot"];
        const scripts = join(ie.root, "mcp-fixture.js");
        const trace = join(ie.root, "mcp-calls.jsonl");
        writeText(scripts, `
          import { createInterface } from "node:readline";
          import { appendFileSync } from "node:fs";
          for await (const line of createInterface({ input: process.stdin })) {
            const { id, method, params } = JSON.parse(line);
            if (id === undefined) continue;
            let result;
            if (method === "initialize") {
              result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "docs-fixture", version: "1.0.0" } };
            } else if (method === "tools/list") {
              result = { tools: ${JSON.stringify(names.map(name => ({
                  name, description: name, inputSchema,
                  ...(name === "fail" ? { annotations: { destructiveHint: true, readOnlyHint: false } } : {}),
                })))} };
            } else if (method === "tools/call") {
              appendFileSync(${JSON.stringify(trace)}, JSON.stringify(params) + "\\n");
              result = { content: [{ type: "text", text: params.arguments.query + " guide\\n" + params.arguments.query + " faq" }] };
            } else {
              console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: method } }));
              continue;
            }
            console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
          }
        `);
        writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
          docs: {
            command: process.execPath, args: [scripts],
            exposure: overrides ? "hidden" : "direct",
            ...(overrides ? { toolExposure: { search: "direct", "s*": "codemode" } } : {}),
          },
        } }));
        const args = ["--plugin", "mcp", "--no-builtin-tools"];
        if (overrides) {
          const code = `
            const tools = await searchTools("mcp__docs");
            return tools.map(tool => tool.name).sort();
          `;
          server.reset("MCP exposures checked", (_req, index) => index === 0
            ? { toolCall: { id: "exposure", name: "codemode", args: { code } } }
            : undefined);
          const result = await runMito(bin, ["-p", "--no-session", ...args, "Inspect MCP exposures"], ie);
          deepStrictEqual(result.exitCode, 0, result.stderr);
          deepStrictEqual(server.requests.length, 2);
          const req = server.requests[0];
          const names = toolNames(req).filter(name => name === "codemode" || name.startsWith("mcp__")).sort();
          deepStrictEqual(names, ["codemode", "mcp__docs__search"]);
          const codemode = req.tools.map(tool => tool.function as Record<string, unknown>).find(tool => tool.name === "codemode");
          assert(codemode && !/mcp__docs__(shot|fail)/.test(String(codemode.description)), JSON.stringify(codemode));
          const round = server.requests[1].messages.find(message => message.tool_call_id === "exposure");
          deepStrictEqual(JSON.parse(msgContentText(round).trim().split("\n").at(-1) ?? ""), ["mcp__docs__search", "mcp__docs__shot"]);
        } else {
          const { req } = await runMitoPrompt(bin, ie, server, args, "Inspect direct MCP declarations");
          assertTools(req, ["mcp__docs__search"]);
          assert(!allSystemText(req).includes("<servers>"), allSystemText(req));
        }
        assert(!existsSync(trace), "Only discovery should run");
      });
    }

    await isolated("[#20397] paths outside a Git repository discover ancestor skills at each level", async ie => {
      const cwd = join(ie.cwd, "a", "b");
      mkdirSync(cwd, { recursive: true });
      const rootSkill = join(ie.cwd, ".agents", "skills", "root", "SKILL.md");
      const middleSkill = join(ie.cwd, "a", ".agents", "skills", "middle", "SKILL.md");
      writeText(rootSkill, skillText("root", "Root instructions"));
      writeText(middleSkill, skillText("middle", "Middle instructions"));
      const env = { ...ie, cwd };
      const commands = await batchNineCommands(env);
      deepStrictEqual(commands.filter(command => command.name.startsWith("skill:")).map(command => command.path).sort(),
        [rootSkill, middleSkill].sort());
      const { req } = await runMitoPrompt(bin, env, server, [], "Find ancestor skills");
      deepStrictEqual(allSystemText(req).match(/<name>[^<]+<\/name>/g)?.sort(), ["<name>middle</name>", "<name>root</name>"]);
    });

    await isolated("[#20400] a symlink between user skill roots contributes one command and one prompt entry", async ie => {
      const dir = join(ie.home, ".agents", "skills");
      writeText(join(dir, "foo", "SKILL.md"), skillText("foo", "One skill from two roots"));
      symlinkSync(dir, join(ie.agentDir, "skills"), "dir");
      const commands = await batchNineCommands(ie);
      const entries = commands.filter(command => command.name === "skill:foo");
      deepStrictEqual(entries.map(command => realpathSync(command.path!)), [join(dir, "foo", "SKILL.md")]);
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Load the shared user skill");
      deepStrictEqual(allSystemText(req).match(/<name>foo<\/name>/g), ["<name>foo</name>"]);
      deepStrictEqual(res.stderr, "");
    });

    await isolated("[case-21184] installing a local project package creates its settings directory on demand", async ie => {
      const pkg = join(ie.cwd, "fixture-package");
      writeText(join(pkg, "extensions", "main.ts"), makeExtToolCode("project_probe", "Project tool"));
      const project = join(ie.cwd, ".pi");
      assert(!existsSync(project), project);
      const listing = await runMito(bin, ["list"], ie);
      deepStrictEqual(listing.exitCode, 0, listing.stderr);
      assert(!existsSync(project), project);
      const installed = await runMito(bin, ["install", "--local", "./fixture-package"], ie);
      deepStrictEqual(installed.exitCode, 0, installed.stderr);
      deepStrictEqual(readSettings(join(project, "settings.json")).packages, ["../fixture-package"]);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load the new local package");
      assertTools(req, ["project_probe"]);
    });

    await isolated("[case-20852] a system prompt override replaces the full discovered preamble", async ie => {
      writeText(join(ie.agentDir, "SYSTEM.md"), "Original system prompt.");
      const ext = join(ie.cwd, "prompt.js");
      writeText(ext, 'export default pi => pi.on("before_agent_start", () => ({ systemPrompt: "Custom system prompt" }));');
      const { req } = await runMitoPrompt(bin, ie, server, ["-e", ext], "Check the system prompt override");
      deepStrictEqual(allSystemText(req), "Custom system prompt");
    });

    await isolated("[case-20389] symlinked user and workspace resource directories resolve once", async ie => {
      const dir = join(ie.root, "shared-resources");
      writeText(join(dir, "extensions", "shared.ts"), makeExtToolCode("shared_probe", "Shared tool", `
        require("node:fs").appendFileSync("factory-trace", "load\\n");
      `));
      writeText(join(dir, "skills", "shared-skill", "SKILL.md"), skillText("shared-skill", "Shared skill"));
      writeText(join(dir, "prompts", "shared.md"), "Shared prompt");
      writeText(join(dir, "themes", "shared.json"), JSON.stringify({ name: "shared-theme", colors: { accent: "#334455" } }));
      const project = join(ie.cwd, ".pi");
      mkdirSync(project);
      for (const base of [ie.agentDir, project]) {
        for (const resource of ["extensions", "skills", "prompts", "themes"]) {
          symlinkSync(join(dir, resource), join(base, resource), "dir");
        }
      }
      const commands = await batchNineCommands(ie);
      deepStrictEqual(commands.filter(command => ["skill:shared-skill", "shared"].includes(command.name))
        .map(command => command.name).sort(), ["shared", "skill:shared-skill"]);
      const { req } = await runMitoPrompt(bin, ie, server, [], "/shared");
      deepStrictEqual(allUserText(req), "Shared prompt");
      deepStrictEqual(allSystemText(req).match(/<name>shared-skill<\/name>/g), ["<name>shared-skill</name>"]);
      deepStrictEqual(toolNames(req).filter(name => name === "shared_probe"), ["shared_probe"]);
      deepStrictEqual(readFileSync(join(ie.cwd, "factory-trace"), "utf8"), "load\nload\n");
      await runTui(bin, ie, [], async tty => {
        tty.write("/theme\r");
        await tty.waitFor("shared-theme");
        tty.write("\x1b[B\x1b[B\r");
        await tty.waitFor("Theme set to shared-theme");
      });
      deepStrictEqual(readSettings(join(ie.agentDir, "settings.json")).theme, "shared-theme");
    });

    // Batch 14 exercises extension-registered MCP servers across session startup and live commands.
    function registeredMcpFixture() {
      const requests: Array<{ path: string; method: string; params: unknown }> = [];
      const mcp = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const { id, method, params } = await req.json() as { id?: number; method: string; params: unknown };
          const path = new URL(req.url).pathname;
          requests.push({ path, method, params });
          if (id === undefined) return new Response(null, { status: 202 });
          const result = method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "docs", version: "1" } }
            : method === "tools/list"
              ? { tools: [{ name: "search", description: "Search the docs", inputSchema: { type: "object", properties: {} } }] }
              : method === "tools/call" ? { content: [{ type: "text", text: "Result from " + path }] } : undefined;
          return Response.json(result === undefined
            ? { jsonrpc: "2.0", id, error: { code: -32601, message: method } }
            : { jsonrpc: "2.0", id, result });
        },
      });
      return { requests, url: (path: string) => new URL(path, mcp.url).href, stop: () => mcp.stop(true) };
    }

    await isolated("[case-21462] startup connects the directly exposed MCP server registered by an extension", async ie => {
      const mcp = registeredMcpFixture();
      try {
        const ext = join(ie.cwd, "mcp.js");
        writeText(ext, 'export default pi => pi.registerMcpServer("plugin", ' +
          JSON.stringify({ url: mcp.url("/plugin"), exposure: "direct" }) + ');');
        deepStrictEqual(await runToolRound(ie, ext, "mcp__plugin__search", {}, ["--plugin", "mcp", "--no-builtin-tools"]),
          "Result from /plugin");
        assertTools(server.requests[0], ["mcp__plugin__search"]);
        deepStrictEqual(mcp.requests.filter(req => req.method === "initialize").map(req => req.path), ["/plugin"]);
        deepStrictEqual(mcp.requests.filter(req => req.method === "tools/call").map(req => req.params),
          [{ name: "search", arguments: {} }]);
      } finally {
        await mcp.stop();
      }
    });

    await isolated("[case-21464] configured MCP servers take precedence over extension registrations and aliases", async ie => {
      const mcp = registeredMcpFixture();
      try {
        const ext = join(ie.cwd, "mcp.js");
        const direct = { exposure: "direct" };
        writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
          "my-docs": { ...direct, url: mcp.url("/configured") },
        } }));
        for (const name of ["my-docs", "my_docs"]) {
          mcp.requests.length = 0;
          writeText(ext, "export default pi => pi.registerMcpServer(" +
            JSON.stringify(name) + ", " + JSON.stringify({ ...direct, url: mcp.url("/extension") }) + ");");
          deepStrictEqual(await runToolRound(ie, ext, "mcp__my_docs__search", {}, ["--plugin", "mcp", "--no-builtin-tools"]),
            "Result from /configured");
          assertTools(server.requests[0], ["mcp__my_docs__search"]);
          deepStrictEqual([...new Set(mcp.requests.map(req => req.path))], ["/configured"]);
        }
      } finally {
        await mcp.stop();
      }
    });

    await isolated("[case-21465] an extension rejects registrations owned by another extension", async ie => {
      const mcp = registeredMcpFixture();
      try {
        const owner = join(ie.agentDir, "extensions", "a-owner.js");
        const config = (path: string) => JSON.stringify({ url: mcp.url(path), exposure: "direct" });
        writeText(owner, `
          export default pi => {
            pi.registerMcpServer("taken", ${config("/original")});
            pi.registerMcpServer("taken", ${config("/replacement")});
            pi.registerMcpServer("my-server", ${config("/owner")});
          };
        `);
        writeText(join(ie.agentDir, "extensions", "b-contender.js"), `
          import { writeFileSync } from "node:fs";
          export default pi => {
            const errors = [];
            for (const name of ["taken", "my_server"]) {
              try { pi.registerMcpServer(name, ${config("/contender")}); }
              catch (error) { errors.push(String(error)); }
            }
            writeFileSync("registration-errors.json", JSON.stringify(errors));
          };
        `);
        const { req } = await runMitoPrompt(bin, ie, server, ["--plugin", "mcp", "--no-builtin-tools"], "Find registered servers");
        deepStrictEqual(JSON.parse(readFileSync(join(ie.cwd, "registration-errors.json"), "utf8")), [
          'Error: MCP server "taken" is already registered by extension "' + owner + '"',
          'Error: MCP server "my_server" conflicts with registered server "my-server"',
        ]);
        assertTools(req, ["mcp__taken__search", "mcp__my_server__search"]);
        deepStrictEqual(mcp.requests.filter(req => req.method === "initialize").map(req => req.path).sort(),
          ["/owner", "/replacement"]);
      } finally {
        await mcp.stop();
      }
    });

    await isolated("[case-21466] startup reports an extension MCP server with no connector", async ie => {
      const mcp = registeredMcpFixture();
      try {
        const ext = join(ie.cwd, "orphan.js");
        writeText(ext, 'export default pi => pi.registerMcpServer("orphan", ' +
          JSON.stringify({ url: mcp.url("/orphan"), exposure: "direct" }) + ');');
        const { req, res } = await runMitoPrompt(bin, ie, server, ["--plugin", "none", "-e", ext], "Check the orphan server");
        assert(res.stderr.includes('MCP server "orphan" is registered, but no loaded extension'), res.stderr);
        assertTools(req, [], ["mcp__orphan__search"]);
        deepStrictEqual(mcp.requests, []);
      } finally {
        await mcp.stop();
      }
    });

    await isolated("[case-21463] a command can connect and revoke a session MCP server", async ie => {
      const mcp = registeredMcpFixture();
      const ext = join(ie.cwd, "late-server.js");
      writeText(ext, `
        export default pi => {
          pi.registerCommand("connect-late", { handler() {
            pi.registerMcpServer("late", { url: ${JSON.stringify(mcp.url("/late"))} });
          } });
          pi.registerCommand("disconnect-late", { handler() { pi.unregisterMcpServer("late"); } });
        };
      `);
      const rpc = new LiveRpcClient(bin, ie, ["--plugin", "mcp", "--no-builtin-tools", "--no-session", "-e", ext]);
      try {
        const code = 'return (await searchTools("mcp__late")).map(tool => tool.name);';
        server.reset("done", (_req, index) => index === 0 || index === 2
          ? { toolCall: { id: "late-" + index, name: "codemode", args: { code } } }
          : undefined);
        for (const [id, message] of [
          ["connect", "/connect-late"], ["before", "Find the connected tool"],
          ["disconnect", "/disconnect-late"], ["after", "Find tools after disconnect"],
        ]) {
          rpc.send({ id, type: "prompt", message });
          const response = await rpc.waitForResponse(id);
          assert(response.success === true, JSON.stringify(response));
          if (message.startsWith("/")) deepStrictEqual(response.data, { disposition: "handled" });
          else await rpc.waitFor(event => event.type === "agent_settled", id);
        }
        deepStrictEqual(server.requests.length, 4);
        assertTools(server.requests[0], ["codemode"], ["mcp__late__search"]);
        for (const [index, expected] of [[0, ["mcp__late__search"]], [2, []]] as const) {
          const result = server.requests[index + 1].messages.find(message => message.tool_call_id === "late-" + index);
          deepStrictEqual(JSON.parse(msgContentText(result).trim().split("\n").at(-1) ?? ""), expected);
        }
        deepStrictEqual(mcp.requests.filter(req => req.method === "initialize").map(req => req.path), ["/late"]);
      } finally {
        try {
          await rpc.close();
        } finally {
          await mcp.stop();
        }
      }
    });

    await isolated("[case-21431] directly exposed MCP resources can be listed, read, and rejected by server name", async ie => {
      const methods: Array<[string, unknown]> = [];
      const mcp = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(req) {
          const { id, method, params } = await req.json() as {
            id?: number; method: string; params: { uri?: string };
          };
          if (id === undefined) return new Response(null, { status: 202 });
          methods.push([method, params]);
          const responses: Record<string, unknown> = {
            initialize: { protocolVersion: "2025-06-18", capabilities: { resources: {} }, serverInfo: { name: "docs", version: "1" } },
            "resources/list": { resources: [{ uri: "docs://intro", name: "intro", mimeType: "text/markdown" }] },
            "resources/templates/list": { resourceTemplates: [{ uriTemplate: "docs://pages/{slug}", name: "page" }] },
            "resources/read": { contents: [{ uri: params?.uri, text: "# " + params?.uri, mimeType: "text/markdown" }] },
          };
          return Response.json(method in responses ? { jsonrpc: "2.0", id, result: responses[method] }
            : { jsonrpc: "2.0", id, error: { code: -32601, message: method } });
        },
      });
      try {
        writeText(join(ie.agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
          docs: { url: new URL("/mcp", mcp.url).href, exposure: "direct" },
        } }));
        const calls = [
          { id: "resources", name: "list_mcp_resources", args: {} },
          { id: "templates", name: "list_mcp_resource_templates", args: { server: "docs" } },
          { id: "read", name: "read_mcp_resource", args: { server: "docs", uri: "docs://pages/setup" } },
          { id: "unknown", name: "read_mcp_resource", args: { server: "nope", uri: "docs://x" } },
        ];
        server.reset("done", (_req, index) => calls[index] ? { toolCall: calls[index] } : undefined);
        const run = await runMito(bin, ["--mode", "json", "--no-session", "--plugin", "mcp", "--no-builtin-tools", "Read docs"], ie);
        deepStrictEqual(run.exitCode, 0, run.stderr);
        deepStrictEqual(server.requests.length, calls.length + 1);
        assertTools(server.requests[0], ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
        const results = run.stdout.trim().split("\n").map(line => JSON.parse(line))
          .filter(event => event.type === "tool_execution_end");
        deepStrictEqual(results.map(event => [event.toolCallId, event.isError]), [
          ["resources", false], ["templates", false], ["read", false], ["unknown", true],
        ]);
        const content = calls.map((call, index) => msgContentText(server.requests[index + 1].messages
          .find(message => message.tool_call_id === call.id)));
        deepStrictEqual(JSON.parse(content[0]), {
          resources: [{ server: "docs", uri: "docs://intro", name: "intro", mimeType: "text/markdown" }],
        });
        deepStrictEqual(JSON.parse(content[1]), {
          server: "docs", resourceTemplates: [{ server: "docs", uriTemplate: "docs://pages/{slug}", name: "page" }],
        });
        deepStrictEqual(content.slice(2), ["# docs://pages/setup", 'MCP server "nope" has no resources. Servers with resources: docs']);
        deepStrictEqual(methods.filter(([method]) => method === "resources/read"), [["resources/read", { uri: "docs://pages/setup" }]]);
      } finally {
        await mcp.stop(true);
      }
    });

    for (const [title, name, expected] of [
      ["[case-21652] a name set by an extension publishes the session name over RPC", "from extension", "from extension"],
      ["[case-21695] an extension-set session name collapses newlines before publication", "from\nextension", "from extension"],
    ] as const) {
      await isolated(title, async ie => {
        const ext = join(ie.cwd, "rename.js");
        writeText(ext, `
          export default pi => {
            pi.registerCommand("rename", { handler() { pi.setSessionName(${JSON.stringify(name)}); } });
          };
        `);
        const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
        try {
          rpc.send({ id: "rename", type: "prompt", message: "/rename" });
          const response = await rpc.waitForResponse("rename");
          deepStrictEqual(response.data, { disposition: "handled" });
          const event = await rpc.waitFor(event => event.type === "session_info_changed", "session name change");
          deepStrictEqual(event.name, expected);
          rpc.send({ id: "state", type: "get_state" });
          const state = await rpc.waitForResponse("state");
          deepStrictEqual((state.data as { sessionName?: string }).sessionName, expected);
        } finally {
          await rpc.close();
        }
      });
    }

    await isolated("[#21500] extension-origin input can opt into extension command dispatch", async ie => {
      const ext = join(ie.cwd, "send.js");
      writeText(ext, `
        import { writeFileSync } from "node:fs";
        export default pi => {
          pi.registerCommand("send", { handler() {
            pi.sendUserMessage("/testcmd hello world", { expandPromptTemplates: true });
          } });
          pi.registerCommand("testcmd", { handler(args) { writeFileSync("args", args); } });
        };
      `);
      server.reset("unexpected");
      const rpc = new LiveRpcClient(bin, ie, ["--no-session", "-e", ext]);
      try {
        rpc.send({ id: "send", type: "prompt", message: "/send" });
        const response = await rpc.waitForResponse("send");
        deepStrictEqual(response.data, { disposition: "handled" });
        deepStrictEqual(readFileSync(join(ie.cwd, "args"), "utf8"), "hello world");
        rpc.send({ id: "history", type: "get_messages" });
        const history = await rpc.waitForResponse("history");
        assert(history.success === true, JSON.stringify(history));
        const { messages } = history.data as { messages: Array<{ role: string }> };
        deepStrictEqual(messages.filter(message => message.role !== "system"), []);
        deepStrictEqual(server.requests, []);
      } finally {
        await rpc.close();
      }
    });

    await isolated("[#21711] a before_agent_start prompt override survives a mid-run tool change", async ie => {
      const ext = join(ie.cwd, "switch.js");
      writeText(ext, `
        export default pi => {
          pi.registerTool({ name: "switch_tools", description: "Switch the active tools",
            parameters: { type: "object", properties: {} }, execute() {
              pi.setActiveTools(["after_switch"]);
              return { content: [{ type: "text", text: "switched" }] };
            }
          });
          pi.registerTool({ name: "after_switch", description: "Available after switching",
            parameters: { type: "object", properties: {} }, execute: () => ({ content: [] })
          });
          pi.on("session_start", () => pi.setActiveTools(["switch_tools"]));
          pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + "\\n\\nkeep this run override" }));
        };
      `);
      deepStrictEqual(await runToolRound(ie, ext, "switch_tools", {}, ["--plugin", "none"]), "switched");
      deepStrictEqual(server.requests.map(toolNames), [["switch_tools"], ["after_switch"]]);
      const prompts = server.requests.map(allSystemText);
      assert(prompts.every(prompt => prompt.includes("keep this run override")), JSON.stringify(prompts));
    });

    // The loader tests observe skill scope and built-in selection through the live catalogs.
    for (const [title, project, expected] of [
      ["[#20856] disabling the built-in MCP extension in user settings removes its command", [], []],
      ["[#20860] trusted project settings can re-enable the built-in MCP extension", ["+builtin:mcp", "-builtin:llama"], ["mcp"]],
    ] as const) {
      await isolated(title, async ie => {
        setSettings(ie, { extensions: ["-builtin:mcp"] });
        writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ extensions: project }));
        writeText(join(ie.agentDir, "extensions", "catalog.js"), `
          import { writeFileSync } from "node:fs";
          export default pi => {
            pi.registerCommand("custom-probe", { handler() {} });
            pi.on("before_agent_start", () => {
              writeFileSync("commands.json", JSON.stringify(pi.getCommands().map(command => command.name)));
            });
          };
        `);
        const { res } = await runMitoPrompt(bin, ie, server, [], "Check built-in commands");
        const names = JSON.parse(readFileSync(join(ie.cwd, "commands.json"), "utf8")) as string[];
        deepStrictEqual(names.sort(), ["custom-probe", ...expected]);
        deepStrictEqual(res.stderr, "");
      });
    }

    await isolated("[#20399] user skills remain discoverable under home without project trust", async ie => {
      const cwd = join(ie.home, "project", "nested");
      mkdirSync(cwd, { recursive: true });
      const skill = join(ie.home, ".agents", "skills", "home-skill", "SKILL.md");
      writeText(skill, skillText("home-skill", "A user-scoped skill"));
      const env = { ...ie, cwd };
      const rpc = new LiveRpcClient(bin, env, ["--no-session", "--no-approve"]);
      try {
        rpc.send({ id: "skills", type: "get_commands" });
        const response = await rpc.waitForResponse("skills");
        assert(response.success === true, JSON.stringify(response));
        const { commands } = response.data as { commands: Array<{ name: string; source: string; path: string }> };
        deepStrictEqual(commands.filter(command => command.name === "skill:home-skill").map(({ source, path }) => [source, path]),
          [["skill", skill]]);
      } finally {
        await rpc.close();
      }
    });

    await isolated("[#19894] TUI startup abbreviates a discovered skill in its compact resource listing", async ie => {
      const skill = join(ie.agentDir, "skills", "commit", "SKILL.md");
      writeText(skill, skillText("commit", "Commit guidance"));
      const output = await runTui(bin, ie, [], tty => tty.waitFor("commit"));
      assert(output.includes("[Skills]") && !output.includes(skill), output);
    });

    await isolated("[#21931] a null read range renders the whole file without a range suffix", async ie => {
      const content = "one\ntwo\n";
      writeText(join(ie.cwd, "notes.txt"), content);
      server.reset("RENDERING_DONE", (_req, index) => index === 0 ? {
        toolCall: { id: "render", name: "read", args: { path: "notes.txt", offset: null, limit: null } },
      } : undefined);
      const output = await runTui(bin, ie, ["--plugin", "none"], async tty => {
        tty.write("Observe read rendering\r");
        await tty.waitForIdleAfter("RENDERING_DONE");
      });
      const rendered = output.replace(/\x1b\[[\x20-\x3f]*[\x40-\x7e]/g, "");
      assert(rendered.includes("notes.txt") && !rendered.includes("notes.txt:"), rendered);
      const result = server.requests[1].messages.find(message => message.tool_call_id === "render");
      deepStrictEqual(msgContentText(result), content);
    });

    await isolated("[#21214] a tilde in sessionDir resolves within the process home", async ie => {
      setSettings(ie, { sessionDir: "~/configured-sessions" });
      server.reset("saved");
      const run = await runMito(bin, ["-p", "Record in the configured directory"], ie);
      deepStrictEqual(run.exitCode, 0, run.stderr);
      const dir = join(ie.home, "configured-sessions");
      const files = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
      deepStrictEqual(files.length, 1);
      const entries = readJsonLines(join(dir, files[0]));
      assert(entries.some(entry => entry.type === "message" &&
        msgContentText(entry.message as Record<string, unknown>) === "Record in the configured directory"), JSON.stringify(entries));
    });

    await isolated("[#19774] an untargeted update advances the installed Git package to the new remote commit", async ie => {
      const repo = gitd.createRepo("b14-update", { "extensions/index.js": makeExtToolCode("first_version", "First version") });
      const source = "git:" + gitd.urlFor("b14-update");
      const installed = await runMito(bin, ["install", source], ie);
      deepStrictEqual(installed.exitCode, 0, installed.stderr);
      const checkout = singleCheckout(ie);
      deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), repo.initialSha);
      const next = gitd.commitFiles(repo.seedDir, {
        "extensions/index.js": makeExtToolCode("second_version", "Second version"),
      }, "Second commit");
      const update = await runMito(bin, ["update", "--extensions"], ie);
      deepStrictEqual(update.exitCode, 0, update.stderr);
      assert(update.stdout.includes("Updated 1 package(s)"), update.stdout);
      deepStrictEqual(runGit(["rev-parse", "HEAD"], checkout), next);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Find the updated tool");
      assertTools(req, ["second_version"], ["first_version"]);
    });

    await isolated("[#20520] a cached installed unpinned npm package resolves offline without npm view", async ie => {
      ie.env.PI_OFFLINE = "1";
      const log = join(ie.root, "npm.log");
      const npm = join(ie.root, "npm");
      writeExecutable(npm, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
exit 87
`);
      setSettings(ie, { npmCommand: [npm] });
      const pkg = join(ie.cwd, ".pi", "npm", "node_modules", "example");
      writeText(join(pkg, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
      writeText(join(pkg, "extensions", "index.js"), makeExtToolCode("from_cache", "Installed project package"));
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:example@^1.0.0"] }));
      const { req, res } = await runMitoPrompt(bin, ie, server, [], "Inspect cached extension");
      assertTools(req, ["from_cache"]);
      assert(!existsSync(log) || !readFileSync(log, "utf8").includes("view "), res.stderr);
    });

    await isolated("[#20437] a GitHub HTTPS package URI without a git prefix uses Git", async ie => {
      const source = "https://github.com/example/repo";
      const remote = gitd.createRepo("github-package", { "extensions/index.js": makeExtToolCode("github_package", "GitHub package") });
      const trace = offlineGit(ie, source, remote.bareDir);
      const result = await runMito(bin, ["install", source], ie);
      deepStrictEqual(result.exitCode, 0, result.stderr);
      assert(trace().split("\n").some(line => line.startsWith("clone ") && line.includes(" " + source + " ")), trace());
      deepStrictEqual(runGit(["rev-parse", "HEAD"], singleCheckout(ie)), remote.initialSha);
      const { req } = await runMitoPrompt(bin, ie, server, [], "Load the GitHub package");
      assertTools(req, ["github_package"]);
    });

    await isolated("[#20508] an autoload-disabled project override of a user package does not trigger installation", async ie => {
      const source = "npm:pi-tools";
      const global = join(ie.agentDir, "npm", "node_modules", "pi-tools");
      const project = join(ie.cwd, ".pi", "npm", "node_modules", "pi-tools");
      const trace = join(ie.root, "npm-called");
      const npm = join(ie.root, "npm");
      writeExecutable(npm, `#!/bin/sh
printf '%s\\n' "$*" >> "${trace}"
exit 89
`);
      writeText(join(global, "package.json"), JSON.stringify({ name: "pi-tools", version: "1.0.0" }));
      writeText(join(project, "package.json"), JSON.stringify({ name: "pi-tools", version: "1.0.0" }));
      setSettings(ie, { packages: [source + "@1.0.0"], npmCommand: [npm] });
      writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
      writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({
        packages: [{ source, autoload: false, extensions: ["-extensions/foo.ts"] }],
      }));
      for (const args of [[], [source]]) {
        const run = await runMito(bin, ["update", "--extensions", ...args], ie);
        assert(run.exitCode === 0 && run.stdout.includes("already up to date"), run.stdout + run.stderr);
      }
      assert(!existsSync(trace), "A pinned user package and an autoload-disabled project override invoked npm");
      deepStrictEqual([readSettings(join(global, "package.json")).version, readSettings(join(project, "package.json")).version],
        ["1.0.0", "1.0.0"]);
    });

    for (const [title, name, prefix] of [
      ["[#20526] an unpinned npm update queries the latest version with npm view", "example", []],
      ["[#20527] npm version lookup preserves the configured command prefix for scoped packages",
        "@scope/pkg", ["exec", "node@20", "--", "npm"]],
    ] as const) {
      await isolated(title, async ie => {
        const root = join(ie.cwd, ".pi", "npm");
        const manifest = join(root, "node_modules", name, "package.json");
        writeText(manifest, JSON.stringify({ name, version: "1.0.0" }));
        const npm = join(ie.root, "registry-command.js");
        const source = "npm:" + name;
        writeText(npm, `
          import { appendFileSync, writeFileSync } from "node:fs";
          const args = process.argv.slice(2);
          appendFileSync(${JSON.stringify(join(ie.root, "npm-argv.jsonl"))}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
          switch (args[${prefix.length}]) {
            case "view": console.log('"1.2.0"'); break;
            case "install":
              writeFileSync(${JSON.stringify(manifest)}, JSON.stringify({ name: ${JSON.stringify(name)}, version: "1.2.0" }));
              break;
            default: process.exitCode = 2;
          }
        `);
        setSettings(ie, { npmCommand: [process.execPath, npm, ...prefix] });
        writeText(join(ie.cwd, ".pi", "settings.json"), JSON.stringify({ packages: [source] }));
        writeText(join(ie.agentDir, "trust.json"), JSON.stringify({ [ie.cwd]: true }));
        const run = await runMito(bin, ["update", "--extensions", source], ie);
        assert(run.exitCode === 0 && run.stdout.includes("Updated 1 package(s)"), run.stdout + run.stderr);
        const recorded = readJsonLines(join(ie.root, "npm-argv.jsonl"));
        deepStrictEqual(recorded.find(row => (row.args as string[])[prefix.length] === "view"),
          { cwd: ie.cwd, args: [...prefix, "view", name, "version", "--json"] });
        deepStrictEqual(readSettings(manifest).version, "1.2.0");
      });
    }

    await isolated("[#21996] Code Mode preserves Bash output and nonzero exits as structured results", async ie => {
      const ext = join(ie.cwd, "noop.js");
      writeText(ext, "export default () => {};");
      const code = `
        return [
          await tools.bash({ command: "echo out; exit 3" }),
          await tools.bash({ command: "echo fine" }),
          await tools.bash({ command: "true" })
        ];
      `;
      const result = await runToolRound(ie, ext, "codemode", { code }, ["--plugin", "codemode", "--tools", "codemode,bash"]);
      const parsed = JSON.parse(result.trim().split("\n").at(-1) ?? "");
      const expected = [
        { output: "out\n", exit_code: 3, truncated: false },
        { output: "fine\n", exit_code: 0, truncated: false },
        { output: "", exit_code: 0, truncated: false },
      ];
      deepStrictEqual(parsed.length, expected.length);
      for (const [index, item] of parsed.entries()) {
        const { wall_time_seconds, ...rest } = item;
        assert(typeof wall_time_seconds === "number", JSON.stringify(item));
        deepStrictEqual(rest, expected[index]);
      }
    });

    await isolated("[#21997] Bash keeps complete structured output below one MiB and spills larger results", async ie => {
      const ext = join(ie.cwd, "noop.js");
      writeText(ext, "export default () => {};");
      const marker = "bash-output-" + ie.root.split("/").at(-1);
      const mediumOutput = Array.from({ length: 3000 }, (_, index) => index + 1).join("\n") + "\n" + marker + "\n";
      const command = "seq 1 3000; echo " + marker;
      const code = `
        const medium = await tools.bash({ command: ${JSON.stringify(command)} });
        const large = await tools.bash({ command: "seq 1 300000" });
        return {
          medium: { truncated: medium.truncated, complete: medium.output === ${JSON.stringify(mediumOutput)} },
          large: {
            truncated: large.truncated, length: large.output.length,
            first: large.output.startsWith("1\\n2\\n3\\n"), last: large.output.endsWith("299999\\n300000\\n"),
            omission: /\\n\\n\\[\\.\\.\\. \\d+ bytes omitted \\.\\.\\.\\]\\n\\n/.test(large.output),
            path: large.full_output_path,
          },
        };
      `;
      const spillPattern = /^pi-bash-[a-f0-9]+\.log$/;
      const spillDir = "/tmp";
      const previous = new Set(readdirSync(spillDir));
      const full = Array.from({ length: 300000 }, (_, index) => index + 1).join("\n") + "\n";
      try {
        const result = await runToolRound(ie, ext, "codemode", { code }, ["--plugin", "codemode", "--tools", "codemode,bash"]);
        const { medium, large } = JSON.parse(result.trim().split("\n").at(-1) ?? "");
        deepStrictEqual(medium, { truncated: false, complete: true });
        deepStrictEqual([large.truncated, large.first, large.last, large.omission], [true, true, true, true]);
        assert(large.length < 1024 * 1024 + 100 && typeof large.path === "string" &&
          /^\/tmp\/pi-bash-[a-f0-9]+\.log$/.test(large.path), JSON.stringify(large));
        try {
          deepStrictEqual(readFileSync(large.path, "utf8"), full);
        } finally {
          rmSync(large.path, { force: true });
        }
      } finally {
        // The line-limited medium result spills for the model but has no structured spill path.
        for (const name of readdirSync(spillDir)) {
          if (previous.has(name) || !spillPattern.test(name)) continue;
          const path = join(spillDir, name);
          let contents: string;
          try {
            contents = readFileSync(path, "utf8");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          if (contents === mediumOutput) rmSync(path, { force: true });
        }
      }
    });

  } finally {
    try {
      await gitDaemon?.stop();
    } finally {
      server.stop();
      if (daemonRoot !== undefined) rmSync(daemonRoot, { recursive: true, force: true });
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\n[e2e-mito-extensions] ${passed}/${results.length} passed, 0 skipped, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
