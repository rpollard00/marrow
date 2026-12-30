#!/usr/bin/env bun
/**
 * Black-box live-binary E2E verification suite for `mito` Wave S2:
 *   - Prompt Templates (`prompt-templates.test.ts`)
 *   - Skills (`skills.test.ts`)
 *   - Extensions Discovery (`extensions-discovery.test.ts`)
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

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
) => { text?: string; toolCall?: { id: string; name: string; args: Record<string, unknown> } } | undefined;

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
  stop: () => void;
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
    { stdout: "pipe", stderr: "pipe" },
  );
  await waitForPort(port);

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
    stop() {
      try {
        proc.kill();
      } catch {
        // ignore
      }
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
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, rej) => {
    timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      rej(new Error(`mito timed out after ${timeoutMs}ms: ${args.join(" ")}`));
    }, timeoutMs);
  });
  try {
    const [stdout, stderr, exitCode] = await Promise.race([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
      timedOut,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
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

function readSettings(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

async function main() {
  const { bin, verbose } = parseArgs(process.argv.slice(2));
  const server = createMockOpenAIServer();
  const daemonRoot = mkdtempSync(join(tmpdir(), "mito-s2-gitd-"));
  const gitd = await startLoopbackGitDaemon(daemonRoot);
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

  try {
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
  } finally {
    gitd.stop();
    server.stop();
    rmSync(daemonRoot, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\n[e2e-mito-extensions] ${passed}/${results.length} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
