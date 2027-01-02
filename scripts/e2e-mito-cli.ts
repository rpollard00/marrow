#!/usr/bin/env bun
/** Run against a compiled binary with bun scripts/e2e-mito-cli.ts --bin /path/to/mito. */

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { readdirSync, renameSync, symlinkSync, utimesSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";

type Entry = { type: string; id: string; message?: { role: string; output?: string } };
type Frame = Record<string, unknown>;
type ResponseFrame<T> = Frame & { id: string; command: string; success: boolean; data: T };
type Predicate = (frame: Frame) => boolean;

class Rpc {
  readonly transcript: Frame[] = [];
  readonly rawLines: string[] = [];
  readonly #listeners = new Set<() => void>();
  readonly #child;
  readonly #output;
  readonly #stderr;
  #readError: unknown;
  #closed = false;
  #nextId = 0;

  constructor(bin: string, root: string, env: Record<string, string>, session: string, tools = "none") {
    this.#child = Bun.spawn(
      [bin, "--mode", "rpc", "--provider", "cli-test", "--model", "fixture", "--tools", tools, "--session", session],
      { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    this.#stderr = new Response(this.#child.stderr).text();
    this.#output = this.#read().catch((error) => {
      this.#readError = error;
    }).finally(() => {
      this.#closed = true;
      for (const notify of this.#listeners) notify();
    });
  }

  async #read() {
    let pending = "";
    for await (const chunk of this.#child.stdout.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        this.transcript.push(JSON.parse(line));
        this.rawLines.push(line);
        for (const notify of this.#listeners) notify();
      }
    }
    assert.equal(pending, "", "stdout ended with an unterminated JSONL record");
  }

  waitFor(predicate: Predicate, description: string, from = 0): Promise<Frame> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${description}`)), 30_000);
      const finish = (error: unknown, frame?: Frame) => {
        clearTimeout(timer);
        this.#listeners.delete(check);
        if (error) reject(error);
        else resolve(frame!);
      };
      const check = () => {
        const frame = this.transcript.slice(from).find(predicate);
        if (frame) finish(undefined, frame);
        else if (this.#closed) finish(this.#readError ?? new Error(`stdout ended before ${description}`));
      };
      this.#listeners.add(check);
      check();
    });
  }

  write(input: string) {
    this.#child.stdin.write(input);
    this.#child.stdin.flush();
  }

  async response<T>(type: string, params: Frame = {}): Promise<ResponseFrame<T>> {
    const id = String(++this.#nextId);
    this.write(JSON.stringify({ ...params, id, type }) + "\n");
    return await this.waitFor((frame) => frame.type === "response" && frame.id === id, type) as ResponseFrame<T>;
  }

  async command<T = unknown>(type: string, params: Frame = {}): Promise<T> {
    const response = await this.response<T>(type, params);
    assert.equal(response.command, type);
    assert.equal(response.success, true, JSON.stringify(response));
    return response.data;
  }

  async prompt(message = "Hello from the RPC client") {
    const from = this.transcript.length;
    assert.deepEqual(await this.command("prompt", { message }), { disposition: "started" });
    await this.waitFor((frame) => frame.type === "agent_settled", "agent_settled", from);
    await this.command("get_entries");
  }

  async finish() {
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), 30_000);
    try {
      const [code, stderr] = await Promise.all([this.#child.exited, this.#stderr, this.#output]);
      if (this.#readError) throw this.#readError;
      assert.equal(code, 0, stderr);
    } finally {
      clearTimeout(timer);
    }
  }

  async waitForExit() {
    await waitUntil(() => this.#closed, "RPC process exit");
    const [code, stderr] = await Promise.all([this.#child.exited, this.#stderr, this.#output]);
    if (this.#readError) throw this.#readError;
    assert.equal(code, 0, stderr);
  }

  async close() {
    if (this.#child.exitCode === null) this.#child.kill("SIGKILL");
    await Promise.all([this.#child.exited, this.#stderr, this.#output]);
  }

  async terminate() {
    await stopParityChild(this.#child);
    await Promise.all([this.#stderr, this.#output]);
  }
}

type Fixture = {
  root: string;
  agentDir: string;
  env: Record<string, string>;
  rpc: Rpc;
  session: string;
  requests: string[];
  requestHeaders: Headers[];
  reply: (body: string) => string | Response;
  hold: Promise<void> | undefined;
  promptTokens: number;
  resumePrint: () => Promise<void>;
};

const { values } = parseArgs({ options: { bin: { type: "string" }, filter: { type: "string" } } });
const binPath = values.bin ?? process.env.MITO_BIN;
if (!binPath) throw new Error("Pass --bin <compiled-mito> or set MITO_BIN");
const bin = resolve(binPath);
let passed = 0;
let failed = 0;

async function scenario(name: string, test: (fixture: Fixture) => Promise<void>) {
  if (values.filter && !name.includes(values.filter)) return;
  const root = mkdtempSync(join(tmpdir(), "mcli-"));
  let rpc: Rpc | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const home = join(root, "home");
    const agentDir = join(root, "agent");
    mkdirSync(home);
    mkdirSync(agentDir);
    const session = join(root, "session.jsonl");
    const env = {
      HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
      PI_BUN_BIN: process.execPath,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      NO_COLOR: "1",
    };
    const fixture: Omit<Fixture, "rpc"> = {
      root, agentDir, env,
      session,
      requests: [],
      requestHeaders: [],
      reply: () => "loopback reply",
      hold: undefined,
      promptTokens: 25,
      async resumePrint() {
        const child = Bun.spawn(
          [bin, "--print", "--provider", "cli-test", "--model", "fixture", "--tools", "none", "--session", session, "Resume"],
          { cwd: root, env, stdout: "ignore", stderr: "pipe", timeout: 30_000 },
        );
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        assert.equal(code, 0, stderr);
      },
    };
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
          return new Response(null, { status: 404 });
        }
        const body = await request.text();
        fixture.requests.push(body);
        fixture.requestHeaders.push(request.headers);
        await fixture.hold;
        const reply = fixture.reply(body);
        if (reply instanceof Response) return reply;
        const stream = [
          { choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: fixture.promptTokens, completion_tokens: 3, total_tokens: fixture.promptTokens + 3 } },
        ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
        return new Response(stream + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
      autoCompact: true,
      cacheWarming: "off",
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    }));
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        "cli-test": {
          api: "openai-completions", baseUrl: `${server.url.origin}/v1`, apiKey: "loopback-key",
          models: [{
            id: "fixture", name: "CLI fixture", reasoning: true, input: ["text"],
            contextWindow: 128_000, maxTokens: 4096,
          }],
        },
      },
    }));
    if ("cliTest" in test && typeof test.cliTest === "function") {
      await test.cliTest(fixture);
      passed++;
      console.log(`[PASS] ${name}`);
      return;
    }
    rpc = new Rpc(bin, root, env, session);
    const liveFixture = Object.assign(fixture, { rpc });
    await test(liveFixture);
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (error) {
    failed++;
    console.error(`[FAIL] ${name}\n${error instanceof Error ? error.stack : error}`);
    if (rpc) console.error(JSON.stringify(rpc.transcript.slice(-4)));
  } finally {
    try {
      await rpc?.close();
    } finally {
      try {
        await server?.stop(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
}

function entriesOnDisk(session: string): Entry[] {
  return readFileSync(session, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
}

const compactionEvents = (rpc: Rpc) => rpc.transcript.filter(
  (event) => event.type === "compaction_start" || event.type === "compaction_end",
);

await scenario("[#18993] manual compaction emits start and end with lifecycle fields", async ({ rpc }) => {
  await rpc.prompt();
  const result = await rpc.command("compact", { keepTail: 1 });
  const events = compactionEvents(rpc);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: "compaction_start", reason: "manual" });
  assert.deepEqual(events[1], { type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
  assert(rpc.transcript.some((event) => event.type === "message_end"));
});

await scenario("failed manual compaction omits result and exposes errorMessage", async (fixture) => {
  const { rpc } = fixture;
  await rpc.prompt();
  fixture.reply = () => Response.json({ error: { message: "summary unavailable" } }, { status: 400 });
  const response = await rpc.response("compact", { keepTail: 1 });
  assert.equal(response.success, false);
  const events = compactionEvents(rpc);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: "compaction_start", reason: "manual" });
  assert.deepEqual(events[1], {
    type: "compaction_end",
    reason: "manual",
    aborted: false,
    willRetry: false,
    errorMessage: `Compaction failed: ${response.error}`,
  });
});

await scenario("overflow compaction reports retry only after a successful summary", async (fixture) => {
  const { rpc, requests } = fixture;
  await rpc.command("set_auto_compaction", { enabled: true });
  for (const label of ["first", "second", "third"]) await rpc.prompt(`Remember the ${label} turn`);
  fixture.reply = () => {
    if (requests.length === 4) {
      return Response.json({ error: { message: "maximum context length exceeded: reduce the length of the messages", type: "invalid_request_error" } },
        { status: 400 });
    }
    return requests.length === 5 ? "overflow summary" : "overflow retry reply";
  };
  await rpc.prompt("Trigger overflow");
  const events = compactionEvents(rpc);
  assert.equal(requests.length, 6);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: "compaction_start", reason: "overflow" });
  const result = events[1].result as Frame;
  assert.equal(result.summary, "overflow summary");
  assert.equal(typeof result.firstKeptEntryId, "string");
  assert.equal(typeof result.tokensBefore, "number");
  assert(!("summary" in events[1]) && !("keptEntries" in events[1]) && !("errorMessage" in events[1]));
  assert.equal(events[1].reason, "overflow");
  assert.equal(events[1].aborted, false);
  assert.equal(events[1].willRetry, true);
});

await scenario("completed response over the context window compacts without retrying", async (fixture) => {
  const { rpc, requests } = fixture;
  for (const label of ["first", "second", "third"]) await rpc.prompt(`Remember the ${label} turn`);
  fixture.reply = () => {
    fixture.promptTokens = requests.length === 4 ? 128_001 : 25;
    return requests.length === 4 ? "completed response" : "completed overflow summary";
  };
  await rpc.prompt("Complete this turn " + "x".repeat(80_000));
  const events = compactionEvents(rpc);
  assert.equal(requests.length, 5);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: "compaction_start", reason: "overflow" });
  assert.equal(events[1].type, "compaction_end");
  assert.equal(events[1].reason, "overflow");
  assert.equal((events[1].result as Frame).summary, "completed overflow summary");
  assert.equal(events[1].aborted, false);
  assert.equal(events[1].willRetry, false);
});

await scenario("shell-only print resume retains the nonzero exit status in model context", async ({ rpc, requests, resumePrint }) => {
  const result = await rpc.command<{ exitCode: number }>("bash", { command: "printf shell-output; exit 17" });
  assert.equal(result.exitCode, 17);
  await rpc.finish();
  await resumePrint();
  assert.equal(requests.length, 1);
  const messages: Frame[] = JSON.parse(requests[0]).messages;
  const expected = "Ran `printf shell-output; exit 17`\n```\nshell-output\n```\n\nCommand exited with code 17";
  assert(messages.some(({ role, content }) => role === "user"
    && (content === expected || (Array.isArray(content) && content.some((part) => part.text === expected)))));
});

await scenario("[#21314] bash persists without emitting message_end", async ({ rpc, session }) => {
  await rpc.prompt();
  const from = rpc.transcript.length;
  await rpc.command("bash", { command: "printf '%s' 'recorded output'" });
  await rpc.command("get_state");
  assert(!rpc.transcript.slice(from).some((event) => event.type === "message_end"));
  const bash = entriesOnDisk(session).filter((entry) => entry.type === "message" && entry.message?.role === "bashExecution");
  assert.equal(bash.length, 1);
  assert.equal(bash[0].message?.output, "recorded output");
});

await scenario("bash completed during streaming is retained after the turn", async (fixture) => {
  const { rpc, session } = fixture;
  await rpc.prompt();
  const from = rpc.transcript.length;
  const gate = Promise.withResolvers<void>();
  fixture.hold = gate.promise;
  try {
    await rpc.command("prompt", { message: "Hold this turn open" });
    await rpc.waitFor((event) => event.type === "agent_start", "agent_start", from);
    await rpc.command("bash", { command: "printf during-streaming" });
    assert(!entriesOnDisk(session).some((entry) => entry.message?.role === "bashExecution"));
  } finally {
    gate.resolve();
  }
  await rpc.waitFor((event) => event.type === "agent_settled", "agent_settled", from);
  await rpc.finish();
  const bash = entriesOnDisk(session).filter((entry) => entry.type === "message" && entry.message?.role === "bashExecution");
  assert.equal(bash.length, 1);
  assert.equal(bash[0].message?.output, "during-streaming");
});

const separators = "a\u2028b\u2029c";

await scenario("[#20881] serializes raw Unicode separators in a JSONL response", async ({ rpc }) => {
  await rpc.prompt();
  await rpc.command("set_session_name", { name: separators });
  const state = await rpc.command<{ sessionName: string }>("get_state");
  assert.equal(state.sessionName, separators);
  assert(rpc.rawLines.some((line) => line.includes(separators)), "stdout escaped the Unicode separators");
});

await scenario("[#20882] splits input only on LF and preserves Unicode separators", async ({ rpc, requests }) => {
  await rpc.prompt(separators);
  assert.equal(requests.length, 1);
  const messages = JSON.parse(requests[0]).messages;
  assert(messages.some((message: { role: string; content: unknown }) => message.role === "user"
    && (message.content === separators || JSON.stringify(message.content).includes(separators))));
});

await scenario("[#20884] accepts multiple CRLF-delimited commands", async ({ rpc }) => {
  rpc.write('{"id":"first","type":"get_state"}\r\n{"id":"second","type":"get_state"}\r\n');
  await rpc.waitFor((frame) => frame.type === "response" && frame.id === "second", "second CRLF response");
  assert.deepEqual(rpc.transcript.filter((frame) => frame.type === "response").map((frame) => [frame.id, frame.success]),
    [["first", true], ["second", true]]);
});

await scenario("[#20885] processes the final command at EOF without LF", async ({ rpc }) => {
  rpc.write('{"id":"last","type":"get_state"}');
  await rpc.finish();
  assert.deepEqual(rpc.transcript.filter((frame) => frame.type === "response").map((frame) => [frame.id, frame.success]),
    [["last", true]]);
});

await scenario("[#20887] responds once when prompt preflight starts the turn", async ({ rpc }) => {
  await rpc.prompt();
  await rpc.finish();
  const responses = rpc.transcript.filter((frame) => frame.type === "response" && frame.command === "prompt");
  assert.deepEqual(responses, [{ id: "1", type: "response", command: "prompt", success: true, data: { disposition: "started" } }]);
});

await scenario("[#20889] responds once when prompt queues during streaming", async (fixture) => {
  const { rpc } = fixture;
  const gate = Promise.withResolvers<void>();
  fixture.hold = gate.promise;
  try {
    assert.deepEqual(await rpc.command("prompt", { message: "Start" }), { disposition: "started" });
    await rpc.waitFor((event) => event.type === "agent_start", "agent_start");
    assert.deepEqual(await rpc.command("prompt", { message: "Queue this", streamingBehavior: "followUp" }), { disposition: "queued" });
  } finally {
    gate.resolve();
  }
  await rpc.waitFor((event) => event.type === "agent_settled", "agent_settled");
  await rpc.finish();
  assert.equal(rpc.transcript.filter((frame) => frame.type === "response" && frame.id === "2").length, 1);
});

await scenario("[#20901] saves user and assistant messages to the session file", async ({ rpc, session }) => {
  await rpc.prompt();
  assert(rpc.transcript.filter((event) => event.type === "message_end").length >= 2);
  const [header, ...entries] = entriesOnDisk(session);
  assert.equal(header.type, "session");
  const roles = entries.filter((entry) => entry.type === "message").map((entry) => entry.message?.role);
  assert(roles.includes("user") && roles.includes("assistant"));
});

await scenario("[#20903] executes a shell command on the live RPC connection", async ({ rpc }) => {
  const result = await rpc.command<{ output: string; exitCode: number; cancelled: boolean }>("bash", { command: "echo hello" });
  assert.equal(result.output.trim(), "hello");
  assert.equal(result.exitCode, 0);
  assert.equal(result.cancelled, false);
});

await scenario("[#20904] records bash output as a session message", async ({ rpc, session }) => {
  await rpc.prompt();
  const marker = crypto.randomUUID();
  await rpc.command("bash", { command: `echo ${marker}` });
  await rpc.command("get_state");
  const bash = entriesOnDisk(session).filter((entry) => entry.type === "message" && entry.message?.role === "bashExecution");
  assert.equal(bash.length, 1);
  assert(bash[0].message?.output?.includes(marker));
});

await scenario("[#20905] passes bash output to the model on the next prompt", async (fixture) => {
  const marker = crypto.randomUUID();
  fixture.reply = (body) => body.includes(marker) ? marker : "missing bash output";
  // Compute the value on the shell side so finding it on the wire verifies the output.
  const middle = Math.floor(marker.length / 2);
  await fixture.rpc.command("bash", { command: `printf '%s%s' '${marker.slice(0, middle)}' '${marker.slice(middle)}'` });
  await fixture.rpc.prompt("What was the output of the shell command?");
  assert(fixture.requests[0].includes(marker));
  const assistant = fixture.rpc.transcript.find((event) => event.type === "message_end"
    && (event.message as { role: string })?.role === "assistant");
  assert(JSON.stringify(assistant).includes(marker));
});

await scenario("[#20907] cycles thinking and reports the new level in state", async ({ rpc }) => {
  const initial = await rpc.command<{ thinkingLevel: string }>("get_state");
  const cycled = await rpc.command<{ level: string }>("cycle_thinking_level");
  assert.notEqual(cycled.level, initial.thinkingLevel);
  assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, cycled.level);
});

await scenario("[#20908] exposes the supported thinking levels used by cycling", async ({ rpc }) => {
  const { levels } = await rpc.command<{ levels: string[] }>("get_available_thinking_levels");
  assert(levels.length > 0);
  const { thinkingLevel } = await rpc.command<{ thinkingLevel: string }>("get_state");
  assert(levels.includes(thinkingLevel));
  const cycled = await rpc.command<{ level: string } | null>("cycle_thinking_level");
  if (cycled) {
    assert(levels.includes(cycled.level));
    if (levels.length > 1) assert.notEqual(cycled.level, thinkingLevel);
  }
});

await scenario("[#20909] lists models with their catalog metadata", async ({ rpc }) => {
  const { models } = await rpc.command<{ models: Array<{ provider: string; id: string; contextWindow: number; reasoning: boolean }> }>("get_available_models");
  assert(models.some((model) => model.provider === "cli-test" && model.id === "fixture"));
  for (const model of models) {
    assert(model.provider && model.id && model.contextWindow > 0);
    assert.equal(typeof model.reasoning, "boolean");
  }
});

await scenario("[#20910] reports the live session file and message statistics", async ({ rpc, session }) => {
  await rpc.prompt();
  const stats = await rpc.command<{ sessionFile: string; sessionId: string; userMessages: number; assistantMessages: number }>("get_session_stats");
  assert.equal(stats.sessionFile, session);
  assert(stats.sessionId && stats.userMessages >= 1 && stats.assistantMessages >= 1);
});

await scenario("[#20912] exports the live session as HTML", async ({ rpc }) => {
  await rpc.prompt();
  const { path } = await rpc.command<{ path: string }>("export_html");
  assert(path.endsWith(".html"));
  assert(readFileSync(path, "utf8").includes("loopback reply"));
});

type Entries = { entries: Entry[]; leafId: string };
const ids = (entries: Entry[]) => entries.map((entry) => entry.id);

await scenario("[#20916] retains pre-compaction entries in append order", async ({ rpc }) => {
  await rpc.prompt();
  const before = await rpc.command<Entries>("get_entries");
  await rpc.command("compact", { keepTail: 1 });
  const after = await rpc.command<Entries>("get_entries");
  assert.deepEqual(ids(after.entries.slice(0, before.entries.length)), ids(before.entries));
  assert(after.entries.some((entry) => entry.type === "compaction"));
});

type CliFixture = Omit<Fixture, "rpc">;

function cliScenario(name: string, test: (fixture: CliFixture) => Promise<void>) {
  return scenario(name, Object.assign(test, { cliTest: test }));
}

const modelArgs = ["--provider", "cli-test", "--model", "fixture"];
const printArgs = ["--print", ...modelArgs, "--tools", "none", "--no-session"];

function spawnCli(fixture: CliFixture, args: string[], env: Record<string, string> = {}) {
  return Bun.spawn([bin, ...args], {
    cwd: fixture.root,
    env: { ...fixture.env, PI_OFFLINE: "1", ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
}

async function runCli(fixture: CliFixture, args: string[], input = "", env: Record<string, string> = {}) {
  const child = spawnCli(fixture, args, env);
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  try {
    if (input) child.stdin.write(input);
    child.stdin.end();
    const [code, out, err] = await Promise.all([child.exited, stdout, stderr]);
    return { code, stdout: out, stderr: err };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.all([child.exited, stdout, stderr]);
  }
}

function extend(fixture: CliFixture, source: string) {
  const dir = join(fixture.agentDir, "extensions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "live-test.ts"), source);
}

async function withExtensionRpc(fixture: CliFixture, test: (rpc: Rpc) => Promise<void>) {
  const rpc = new Rpc(bin, fixture.root, { ...fixture.env, PI_OFFLINE: "1" }, join(fixture.root, "extension-session.jsonl"));
  try {
    await test(rpc);
  } finally {
    await rpc.close();
  }
}

async function waitUntil(check: () => boolean, label: string) {
  const deadline = performance.now() + 25_000;
  while (!check()) {
    assert(performance.now() < deadline, `Timed out waiting for ${label}`);
    await Bun.sleep(20);
  }
}

async function withTui(fixture: CliFixture, test: (tui: {
  write: (data: string) => void;
  signal: (signal: "SIGTERM" | "SIGHUP") => void;
  waitFor: (token: string) => Promise<void>;
  exited: Promise<number>;
  output: () => string;
}) => Promise<void>, env: Record<string, string> = {}) {
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([bin, ...modelArgs, "--mode", "tui", "--tui-mode", "fullscreen", "--offline", "--session", join(fixture.root, "tui.jsonl")], {
    cwd: fixture.root,
    env: { ...fixture.env, TERM: "xterm-256color", ...env },
    timeout: 30_000,
    killSignal: "SIGKILL",
    terminal: {
      cols: 120,
      rows: 30,
      data(_, bytes) { output += decoder.decode(bytes, { stream: true }); },
    },
  });
  try {
    await test({
      write: (data) => { child.terminal!.write(data); },
      signal: (signal) => { child.kill(signal); },
      async waitFor(token) {
        await waitUntil(() => output.includes(token) || child.exitCode !== null, token);
        assert(output.includes(token), JSON.stringify(output.slice(-3000)));
      },
      exited: child.exited,
      output: () => output,
    });
  } finally {
    await stopParityChild(child);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    child.terminal?.close();
  }
}

function completion(delta: Frame, stop: string) {
  const stream = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: stop }] },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  return new Response(stream + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

await cliScenario("[#21490] reload emits shutdown with reason reload before the new start", async (fixture) => {
  const marker = join(fixture.root, "lifecycle");
  extend(fixture, `
    import { appendFileSync } from "node:fs";
    export default function(pi) {
      pi.on("session_start", (ev) => appendFileSync(${JSON.stringify(marker)}, "start:" + ev.reason + "\\n"));
      pi.on("session_shutdown", (ev) => appendFileSync(${JSON.stringify(marker)}, "shutdown:" + ev.reason + "\\n"));
    }
  `);
  await withTui(fixture, async (tui) => {
    await tui.waitFor("cli-test/fixture");
    tui.write("/reload\r");
    await waitUntil(() => existsSync(marker) && readFileSync(marker, "utf8").includes("start:reload\n"), "reload lifecycle");
    assert.equal(readFileSync(marker, "utf8"), "start:startup\nshutdown:reload\nstart:reload\n");
    tui.write("/quit\r");
    assert.equal(await tui.exited, 0);
  });
});

await cliScenario("[#21658] signal shutdown runs extension cleanup in raw mode and preserves the resume report", async (fixture) => {
  const marker = join(fixture.root, "shutdown");
  const release = join(fixture.root, "release-shutdown");
  const env = { OSC7577_TOKEN: "test-resume-token" };
  const resumeReport = /\x1b\]7577;[^\x1b]*:argv=/;
  const clearReport = /\x1b\]7577;[^\x1b]*:clear=1:/;
  extend(fixture, `
    import { existsSync, renameSync, writeFileSync } from "node:fs";
    import { execFileSync } from "node:child_process";
    export default function(pi) {
      pi.on("session_shutdown", async (ev) => {
        const flags = execFileSync("stty", ["-F", "/proc/" + process.ppid + "/fd/0", "-a"], { encoding: "utf8" });
        const marker = ${JSON.stringify(marker)};
        writeFileSync(marker + ".tmp", JSON.stringify({ reason: ev.reason, flags }));
        renameSync(marker + ".tmp", marker);
        while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(20);
      });
    }
  `);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    rmSync(marker, { force: true });
    rmSync(release, { force: true });
    await withTui(fixture, async (tui) => {
      await tui.waitFor("cli-test/fixture");
      assert.match(tui.output(), resumeReport);
      tui.signal(signal);
      try {
        await waitUntil(() => existsSync(marker), "extension shutdown hook");
        const { reason, flags } = JSON.parse(readFileSync(marker, "utf8"));
        assert.equal(reason, "quit");
        assert.match(flags, /(?:^|\s)-icanon(?:\s|;|$)/);
        assert(!tui.output().includes("\x1b[?1049l"), "alternate screen was restored during extension cleanup");
      } finally {
        writeFileSync(release, "");
      }
      assert.equal(await tui.exited, 0);
      await waitUntil(() => tui.output().includes("\x1b[?1049l"), "alternate-screen restore");
      assert.doesNotMatch(tui.output(), clearReport, signal);
    }, env);
  }
  await withTui(fixture, async (tui) => {
    await tui.waitFor("cli-test/fixture");
    assert.match(tui.output(), resumeReport);
    tui.write("/quit\r");
    assert.equal(await tui.exited, 0);
    await waitUntil(() => clearReport.test(tui.output()), "interactive resume clear");
  }, env);
});

await cliScenario("[#21709] a tool changes the advertised and executable tools in the same run", async (fixture) => {
  const afterParameters = { type: "object", properties: { message: { type: "string" } }, required: ["message"] };
  updateSettings(fixture, { excludeTools: ["write"] });
  extend(fixture, `
    export default function(pi) {
      const parameters = { type: "object", properties: {} };
      const result = { content: [{ type: "text", text: "switched" }], details: {} };
      pi.registerTool({
        name: "switch_tools", label: "Switch tools", description: "Switch the active tool set", parameters,
        execute: async () => {
          pi.setActiveTools(["after_switch", "ls", "write", "unregistered"]);
          return result;
        },
      });
      pi.registerTool({
        name: "after_switch", label: "After switch", description: "Available after switching",
        parameters: ${JSON.stringify(afterParameters)},
        execute: async (_id, { message }) => ({
          content: [{ type: "text", text: "after_switch received " + message }],
          details: {},
        }),
      });
      pi.on("session_start", () => pi.setActiveTools(["switch_tools"]));
    }
  `);
  fixture.reply = () => {
    switch (fixture.requests.length) {
      case 1:
        return completion({ tool_calls: [{ index: 0, id: "switch-call", type: "function", function: { name: "switch_tools", arguments: "{}" } }] }, "tool_calls");
      case 2:
        return completion({ tool_calls: [{ index: 0, id: "after-call", type: "function", function: { name: "after_switch", arguments: JSON.stringify({ message: "hello" }) } }] }, "tool_calls");
      default:
        return "done";
    }
  };
  const result = await runCli(fixture, ["--print", ...modelArgs, "--no-session", "Start"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "done");
  const tools = fixture.requests.map((body) => JSON.parse(body).tools.map((tool: { function: Frame }) => tool.function));
  assert.deepEqual(tools.map((defs) => defs.map((tool: Frame) => tool.name)), [["switch_tools"], ["after_switch", "ls"], ["after_switch", "ls"]]);
  assert.deepEqual(tools[1][0], { name: "after_switch", description: "Available after switching", parameters: afterParameters });
  assert.match(tools[1][1].description, /List directory contents/);
  assert.equal(tools[1][1].parameters.properties.path.type, "string");
  const afterResult = JSON.parse(fixture.requests[2]).messages.find(
    (message: Frame) => message.role === "tool" && message.tool_call_id === "after-call",
  );
  assert.equal(afterResult?.content, "after_switch received hello");
});

await cliScenario("prepare_next_turn refreshes the live tool set without a message_end handler", async (fixture) => {
  extend(fixture, `
    export default function(pi) {
      const parameters = { type: "object", properties: {} };
      for (const name of ["before_switch", "after_switch"]) {
        pi.registerTool({
          name, label: name, description: name, parameters,
          execute: async () => ({ content: [{ type: "text", text: name + " executed" }], details: {} }),
        });
      }
      pi.on("session_start", () => pi.setActiveTools(["before_switch"]));
      pi.on("prepare_next_turn", (ev) => {
        if (ev.turnIndex === 1) {
          pi.setActiveTools(["after_switch"]);
          return { systemPrompt: "Continue with the refreshed tool set." };
        }
      });
    }
  `);
  fixture.reply = () => {
    const name = ["before_switch", "after_switch"][fixture.requests.length - 1];
    if (!name) return "done";
    return completion({ tool_calls: [{ index: 0, id: name, type: "function", function: { name, arguments: "{}" } }] }, "tool_calls");
  };
  const result = await runCli(fixture, ["--print", ...modelArgs, "--no-session", "Start"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "done");
  const requests = fixture.requests.map((body) => JSON.parse(body));
  assert.deepEqual(requests.map((req) => req.tools.map((tool: { function: Frame }) => tool.function.name)),
    [["before_switch"], ["after_switch"], ["after_switch"]]);
  assert.equal(requests[1].messages.find((message: Frame) => message.role === "system")?.content,
    "Continue with the refreshed tool set.");
  const afterResult = requests[2].messages.find(
    (message: Frame) => message.role === "tool" && message.tool_call_id === "after_switch",
  );
  assert.equal(afterResult?.content, "after_switch executed");
});

function writeAuth(fixture: CliFixture, credentials: Frame) {
  writeFileSync(join(fixture.agentDir, "auth.json"), JSON.stringify(credentials));
}

await cliScenario("[#19157] auth check resolves provider/model shorthand and explicit provider", async (fixture) => {
  writeAuth(fixture, { openai: { type: "api_key", key: "test-key" } });
  for (const args of [["--model", "openai/gpt-5.5"], ["--provider", "openai", "--model", "gpt-5.5"]]) {
    const result = await runCli(fixture, ["auth", "check", "--json", ...args]);
    assert.equal(result.code, 0, result.stderr);
    const { provider, status, authType } = JSON.parse(result.stdout);
    assert.deepEqual({ provider, status, authType }, { provider: "openai", status: "ready", authType: "api_key" });
  }
});

const oauthCredential = { type: "oauth", access: "test-access", refresh: "test-refresh", expires: 9_999_999_999_999 };

async function withRefreshServer(test: (env: Record<string, string>, requests: URLSearchParams[]) => Promise<void>) {
  const requests: URLSearchParams[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/token") {
        return new Response(null, { status: 404 });
      }
      requests.push(new URLSearchParams(await request.text()));
      return Response.json({ access_token: "refreshed-access", refresh_token: "rotated-refresh", expires_in: 3600 });
    },
  });
  try {
    await test({ PI_OAUTH_TOKEN_URL: new URL("/token", server.url).href }, requests);
  } finally {
    await server.stop(true);
  }
}

await cliScenario("[#19158] auth check with --no-refresh reads an expired stored access token", async (fixture) => {
  writeAuth(fixture, { openai: { type: "api_key", key: "test-key" }, "openai-codex": { ...oauthCredential, expires: 1 } });
  const path = join(fixture.agentDir, "auth.json");
  const before = readFileSync(path, "utf8");
  await withRefreshServer(async (env, requests) => {
    const prefix = ["auth", "check", "--json", "--credentials", "--no-refresh", "--provider"];
    const apiKey = await runCli(fixture, [...prefix, "openai"], "", env);
    assert.equal(apiKey.code, 0, apiKey.stderr);
    assert.equal(JSON.parse(apiKey.stdout).credentials, "test-key");
    const token = await runCli(fixture, [...prefix, "openai-codex"], "", env);
    assert.equal(token.code, 0, token.stderr);
    assert.equal(JSON.parse(token.stdout).credentials, oauthCredential.access);
    assert.deepEqual(requests, []);
    assert.equal(readFileSync(path, "utf8"), before);
  });
});

await cliScenario("[#19159] auth check refreshes expired OAuth by default", async (fixture) => {
  writeAuth(fixture, { "openai-codex": { ...oauthCredential, expires: 1 } });
  await withRefreshServer(async (env, requests) => {
    const result = await runCli(fixture, ["auth", "check", "--json", "--provider", "openai-codex"], "", env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, "ready");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].get("grant_type"), "refresh_token");
    assert.equal(requests[0].get("refresh_token"), oauthCredential.refresh);
  });
});

await cliScenario("[#19160] auth check reports an unknown provider as not ready", async (fixture) => {
  const result = await runCli(fixture, ["auth", "check", "--json", "--provider", "not-installed"]);
  const { provider, status, reason } = JSON.parse(result.stdout);
  assert.deepEqual({ provider, status, reason }, { provider: "not-installed", status: "not_ready", reason: "provider_not_found" });
});

await cliScenario("[#19163] auth check leaves a missing auth file and agent directory absent", async (fixture) => {
  const missing = join(fixture.root, "missing-agent");
  const result = await runCli(fixture, ["auth", "check", "--json", "--provider", "openai"], "", {
    PI_CODING_AGENT_DIR: missing,
  });
  const { status, reason } = JSON.parse(result.stdout);
  assert.deepEqual({ status, reason }, { status: "not_ready", reason: "credentials_not_configured" });
  assert.equal(existsSync(join(missing, "auth.json")), false);
  assert.equal(existsSync(missing), false);
});

await cliScenario("[#19164] auth check accepts text and explicit JSON credential output", async (fixture) => {
  writeAuth(fixture, { openai: { type: "api_key", key: "live-key" } });
  const plain = await runCli(fixture, ["auth", "check", "--provider", "openai"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(plain.stdout.trim(), "ready");
  assert.doesNotMatch(plain.stdout, /live-key/);
  const json = await runCli(fixture, ["auth", "check", "--json", "--credentials", "--no-refresh", "--provider", "openai"]);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).credentials, "live-key");
});

await cliScenario("[#19188] auth logout requires exactly one provider", async (fixture) => {
  for (const args of [[], ["--api-key"], ["radius", "extra"]]) {
    const result = await runCli(fixture, ["auth", "logout", ...args]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Usage: .*auth logout <provider>/);
  }
});

await cliScenario("[#19189] auth logout deletes a stored account login", async (fixture) => {
  writeAuth(fixture, { radius: oauthCredential });
  const result = await runCli(fixture, ["auth", "logout", "radius"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Logged out of Radius\./);
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.agentDir, "auth.json"), "utf8")), {});
});

await cliScenario("[#19192] auth logout removes an unloaded extension provider by id", async (fixture) => {
  writeAuth(fixture, { "extension-provider": oauthCredential });
  const result = await runCli(fixture, ["auth", "logout", "extension-provider"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Logged out of extension-provider\./);
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.agentDir, "auth.json"), "utf8")), {});
});

await cliScenario("[#19195] auth logout rejects an unknown provider and lists stored providers", async (fixture) => {
  writeAuth(fixture, { radius: oauthCredential });
  const result = await runCli(fixture, ["auth", "logout", "nope"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Unknown provider "nope"\./);
  assert.match(result.stderr, /Stored credentials: radius/i);
});

await cliScenario("[#19462] auth print-api-key prints only the resolved stored key", async (fixture) => {
  writeAuth(fixture, { openai: { type: "api_key", key: "test-api-key" } });
  const result = await runCli(fixture, ["auth", "print-api-key", "--provider", "openai"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "test-api-key");
});

await cliScenario("[#19463] unqualified credential model lookup considers configured catalog matches", async (fixture) => {
  const path = join(fixture.agentDir, "models.json");
  const models = JSON.parse(readFileSync(path, "utf8"));
  models.providers.other = { ...models.providers["cli-test"], apiKey: "other-key", models: [{ id: "other-model" }] };
  writeFileSync(path, JSON.stringify(models));
  const result = await runCli(fixture, ["auth", "print-api-key", "--model", "fixture"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "loopback-key");
});

await cliScenario("[#19464] credential model shorthand finds a key supplied by the environment", async (fixture) => {
  const result = await runCli(fixture, ["auth", "print-api-key", "--model", "openai/gpt-5.5"], "", {
    OPENAI_API_KEY: "env-test-key",
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "env-test-key");
});

await cliScenario("[#19467] an unknown auth option exits with the command usage", async (fixture) => {
  const result = await runCli(fixture, ["auth", "check", "--provider", "openai-codex", "--credentails"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Unknown option --credentails for "auth check"/);
  assert.match(result.stderr, /auth check --provider <provider> \[--json\] \[--credentials\] \[--no-refresh\]/);
});

await cliScenario("[#19434] uppercase model keys and headers stay literal even when the env names exist", async (fixture) => {
  const path = join(fixture.agentDir, "models.json");
  const models = JSON.parse(readFileSync(path, "utf8"));
  const provider = models.providers["cli-test"];
  provider.apiKey = "CUSTOM_API_KEY";
  provider.headers = { "x-api-key": "HEADER_API_KEY", "x-literal": "literal" };
  provider.models[0].headers = { "x-model-key": "MODEL_API_KEY" };
  provider.modelOverrides = { alternate: { headers: { "x-override-key": "OVERRIDE_API_KEY" } } };
  writeFileSync(path, JSON.stringify(models));
  const env = Object.fromEntries(["CUSTOM_API_KEY", "HEADER_API_KEY", "MODEL_API_KEY", "OVERRIDE_API_KEY"]
    .map((name) => [name, `env-${name}`]));
  const result = await runCli(fixture, [...printArgs, "Start"], "", env);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), models);
  assert.equal(fixture.requestHeaders[0].get("authorization"), "Bearer CUSTOM_API_KEY");
  assert.equal(fixture.requestHeaders[0].get("x-api-key"), "HEADER_API_KEY");
  assert.equal(fixture.requestHeaders[0].get("x-model-key"), "MODEL_API_KEY");
  assert.equal(fixture.requestHeaders[0].get("x-literal"), "literal");
});

function userText(body: string): string[] {
  return JSON.parse(body).messages.filter((message: { role: string }) => message.role === "user")
    .map((message: { content: string | { text: string }[] }) => typeof message.content === "string"
      ? message.content : message.content.map((part) => part.text).join(""));
}

await cliScenario("[#19808] piped stdin and the first CLI message form one provider prompt", async (fixture) => {
  const result = await runCli(fixture, [...printArgs, "Summarize the text"], "README contents\n");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(fixture.requests.map(userText), [["README contents\nSummarize the text"]]);
});

await cliScenario("[#19809] piped stdin becomes the initial prompt without a CLI message", async (fixture) => {
  const result = await runCli(fixture, printArgs, "README contents");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(fixture.requests.map(userText), [["README contents"]]);
});

for (const [id, mode, args, input] of [
  ["[#20287]", "RPC", ["--mode", "rpc", "--no-session"], '{"id":"1","type":"get_state"}\n'],
  ["[#20288]", "--list-models", ["--list-models"], ""],
] as const) {
  await cliScenario(`${id} reports an invalid models.json once on stderr in ${mode}`, async (fixture) => {
    writeFileSync(join(fixture.agentDir, "models.json"), JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "test",
          models: [{ id: "local-model", contextWindow: "32000" }],
        },
      },
    }));
    const result = await runCli(fixture, [...args], input);
    assert.equal(result.stderr.match(/Warning: models\.json error:/g)?.length, 1, result.stderr);
    assert.equal(result.stderr.match(/contextWindow/g)?.length, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /models\.json error/);
  });
}

function shutdownMarker(fixture: CliFixture) {
  const path = join(fixture.root, "shutdown");
  extend(fixture, `
    import { appendFileSync } from "node:fs";
    export default function(pi) {
      pi.on("session_shutdown", (ev) => appendFileSync(${JSON.stringify(path)}, ev.reason + "\\n"));
    }
  `);
  return path;
}

for (const [id, mode] of [["[#20644]", "text"], ["[#20645]", "json"]] as const) {
  await cliScenario(`${id} ${mode} output mode emits one quit shutdown event`, async (fixture) => {
    const marker = shutdownMarker(fixture);
    const args = mode === "text" ? ["--print"] : ["--mode", "json"];
    const result = await runCli(fixture, [...args, ...modelArgs, "--tools", "none", "--no-session", "Say done"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /loopback reply/);
    assert.equal(readFileSync(marker, "utf8"), "quit\n");
  });
}

await cliScenario("[#20647] print mode warns and exits nonzero on a length-truncated response", async (fixture) => {
  fixture.reply = () => completion({ content: "partial text" }, "length");
  const result = await runCli(fixture, [...printArgs, "Start"]);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /truncated/i);
});

await cliScenario("[#20888] RPC reports both extension commands and intercepted inputs as handled", async (fixture) => {
  extend(fixture, `
    export default function(pi) {
      pi.registerCommand("handled", { handler: async () => {} });
      pi.on("input", (ev) => ev.text === "intercept me" ? { action: "handled" } : undefined);
    }
  `);
  await withExtensionRpc(fixture, async (rpc) => {
    for (const message of ["/handled", "intercept me"]) {
      const frame = await rpc.response("prompt", { message });
      assert.equal(frame.success, true, JSON.stringify(frame));
      assert.deepEqual(frame.data, { disposition: "handled" });
      assert.equal(rpc.transcript.filter((entry) => entry.type === "response" && entry.id === frame.id).length, 1);
    }
    await rpc.finish();
    assert.equal(rpc.transcript.filter((frame) => frame.type === "agent_start").length, 0);
    assert.deepEqual(fixture.requests, []);
  });
});

await cliScenario("[#20892] an idle extension can request RPC shutdown without further input", async (fixture) => {
  const trigger = join(fixture.root, "request-shutdown");
  const marker = join(fixture.root, "shutdown");
  extend(fixture, `
    import { existsSync, appendFileSync } from "node:fs";
    export default function(pi) {
      pi.on("session_start", (_ev, ctx) => {
        const watcher = setInterval(() => {
          if (!existsSync(${JSON.stringify(trigger)})) return;
          clearInterval(watcher);
          ctx.shutdown();
        }, 20);
      });
      pi.on("session_shutdown", (ev) => appendFileSync(${JSON.stringify(marker)}, ev.reason + "\\n"));
    }
  `);
  await withExtensionRpc(fixture, async (rpc) => {
    await rpc.command("get_state");
    writeFileSync(trigger, "");
    await rpc.waitForExit();
    assert.equal(readFileSync(marker, "utf8"), "quit\n");
  });
});

await cliScenario("[#20893] an extension command sends its RPC response before shutdown", async (fixture) => {
  const marker = join(fixture.root, "shutdown");
  const release = join(fixture.root, "release-shutdown");
  extend(fixture, `
    import { existsSync, writeFileSync } from "node:fs";
    export default function(pi) {
      pi.registerCommand("quit-now", { handler: async (_args, ctx) => ctx.shutdown() });
      pi.on("session_shutdown", async (ev) => {
        while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(20);
        writeFileSync(${JSON.stringify(marker)}, ev.reason);
      });
    }
  `);
  await withExtensionRpc(fixture, async (rpc) => {
    try {
      const data = await rpc.command("prompt", { message: "/quit-now" });
      assert.deepEqual(data, { disposition: "handled" });
      assert.equal(existsSync(marker), false);
    } finally {
      writeFileSync(release, "");
    }
    await rpc.waitForExit();
    assert.equal(readFileSync(marker, "utf8"), "quit");
  });
});

type ToolCall = { name: string; args: Frame };
type ToolEnd = { toolName: string; isError: boolean; result: { content: { type: string; text?: string }[] } };
type ModelRequest = { tools?: { function: { name: string; description: string } }[]; messages: { role: string; content: string }[] };

const emptyParameters = { type: "object", properties: {} };
const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function scriptCall(code: string): ToolCall {
  return { name: "codemode", args: { code } };
}

function mockTurns(fixture: CliFixture, ...turns: (ToolCall | string)[]) {
  const start = fixture.requests.length;
  fixture.reply = () => {
    const index = fixture.requests.length - start - 1;
    const turn = turns[index] ?? "done";
    if (typeof turn === "string") return turn;
    return completion({
      tool_calls: [{
        index: 0, id: "live-tool-" + (start + index), type: "function",
        function: { name: turn.name, arguments: JSON.stringify(turn.args) },
      }],
    }, "tool_calls");
  };
}

async function runToolJson(fixture: CliFixture, flags: string[], prompt = "go") {
  const child = spawnCli(fixture, ["--mode", "json", ...modelArgs, ...flags, prompt], { TMPDIR: fixture.root });
  const output = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const deadline = AbortSignal.timeout(35_000);
  let onTimeout: () => void = () => {};
  try {
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.race([
      output,
      new Promise<never>((_, reject) => {
        onTimeout = () => reject(new Error("Timed out waiting for mito JSON process"));
        deadline.addEventListener("abort", onTimeout, { once: true });
      }),
    ]);
    assert.equal(code, 0, stderr);
    const events = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const tools: ToolEnd[] = events.filter((event) => event.type === "tool_execution_end");
    return { tools, stderr };
  } finally {
    deadline.removeEventListener("abort", onTimeout);
    if (child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch { /* The process may have exited. */ }
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(1000).then(() => false),
      ]);
      if (!exited) {
        try { child.kill("SIGKILL"); } catch {}
      }
    }
    await child.exited;
  }
}

async function runScript(fixture: CliFixture, code: string, tools = "codemode") {
  mockTurns(fixture, scriptCall(code));
  const { tools: results } = await runToolJson(fixture, ["--tools", tools, "--no-session"]);
  const matches = results.filter((result) => result.toolName === "codemode");
  assert.equal(matches.length, 1, JSON.stringify(results));
  return matches[0];
}

function scriptOutput(result: ToolEnd, isError = false) {
  assert.equal(result.isError, isError, JSON.stringify(result.result));
  const [header, ...blocks] = result.result.content;
  assert.deepEqual(header, {
    type: "text",
    text: header?.text,
  });
  assert.match(header.text!, isError
    ? /^Script failed\nWall time \d+\.\d seconds\nOutput:\n$/
    : /^Script completed\nWall time \d+\.\d seconds\nOutput:\n$/);
  return blocks.map((block) => block.type === "text" ? block.text : `<${block.type}>`).join("\n");
}

function modelRequest(fixture: CliFixture, index = fixture.requests.length - 1): ModelRequest {
  assert(fixture.requests[index], `Missing provider request ${index}`);
  return JSON.parse(fixture.requests[index]);
}

function wireTools(request: ModelRequest) {
  return (request.tools ?? []).map((tool) => tool.function);
}

await cliScenario("[#21362] codemode emits numbered text items followed by console output in one block", async (fixture) => {
  const result = await runScript(fixture, 'text("one\\ntwo");\nconsole.log("a");\nconsole.log("b");\ntext("three\\n");\nreturn 4;');
  assert.equal(result.result.content.length, 2);
  assert.equal(scriptOutput(result), "==> text 1/3 <==\none\ntwo\n==> text 2/3 <==\nthree\n==> text 3/3 <==\n4\n<console_output>\na\nb\n</console_output>");
});

await cliScenario("[#21364] codemode enforces timeout_ms and rejects invalid options", async (fixture) => {
  const timedOut = await runScript(fixture, '// @options: {"timeout_ms": 200}\nwhile (true) {}');
  assert.match(scriptOutput(timedOut, true), /Script error:\nScript timed out/);
  for (const [code, expected] of [
    ['// @options: {"yield": 1}\ntext(1)', "@options only supports `max_output_tokens` and `timeout_ms`; got `yield`"],
    ['// count\n// @options: {"timeout_ms": 200}\nwhile (true) {}', "The // @options: line must be the first line of the input; found one on line 2"],
  ]) {
    const result = await runScript(fixture, code);
    assert.equal(result.isError, true);
    assert.deepEqual(result.result.content, [{ type: "text", text: expected }]);
  }
});

const increment = 'const next = (load("count") ?? 0) + 1;\nstore("count", next);\nreturn next;';

function persistedStore(session: string) {
  return entriesOnDisk(session).filter((entry) => entry.type === "custom" && (entry as Entry & { customType?: string }).customType === "codemode-store");
}

await cliScenario("[#21371] failed and read-only codemode scripts append no store entries", async (fixture) => {
  mockTurns(fixture, scriptCall('store("count", 5);\nthrow new Error("boom");'), scriptCall('return load("count") ?? "missing";'));
  const { tools } = await runToolJson(fixture, ["--tools", "codemode", "--session", fixture.session]);
  assert.equal(tools.length, 2);
  assert.match(scriptOutput(tools[0], true), /Error: boom/);
  assert.equal(scriptOutput(tools[1]), "missing");
  assert.deepEqual(persistedStore(fixture.session), []);
});

await cliScenario("[#21372] codemode runs from an empty store without a session", async (fixture) => {
  for (let i = 0; i < 2; i++) {
    assert.equal(scriptOutput(await runScript(fixture, increment)), "1");
  }
});

type DocsConfig = {
  exposure: "direct" | "codemode" | "deferred";
  resources?: boolean;
  toolExposure?: Record<string, string>;
  autoEnableCodemode?: boolean;
  beforeInitialize?: () => Promise<void>;
};

async function withDocs(
  fixture: CliFixture,
  config: DocsConfig,
  test: (traffic: { methods: string[]; calls: string[] }) => Promise<void>,
) {
  const methods: string[] = [];
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await request.json();
      methods.push(method);
      if (id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize":
          await config.beforeInitialize?.();
          return reply({
            protocolVersion: "2025-06-18", serverInfo: { name: "docs", version: "1.0.0" },
            capabilities: { tools: {}, ...(config.resources ? { resources: {} } : {}) },
          });
        case "tools/list":
          return reply({ tools: [
            { name: "search", description: "Search the docs.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
            { name: "fail", description: "Always fails.", inputSchema: emptyParameters, annotations: { title: "Fail", destructiveHint: true, readOnlyHint: false, idempotentHint: "yes" } },
            { name: "shot", description: "Returns an image.", inputSchema: emptyParameters },
          ] });
        case "tools/call": {
          const { name, arguments: args = {} } = params;
          calls.push(`${name}:${JSON.stringify(args)}`);
          if (name === "search") {
            const hits = [`${args.query} guide`, `${args.query} faq`];
            return reply({ content: [{ type: "text", text: hits.join("\n") }], structuredContent: { hits } });
          }
          if (name === "shot") return reply({ content: [{ type: "image", data: tinyPng, mimeType: "image/png" }] });
          return reply({ content: [{ type: "text", text: "server exploded" }], isError: true });
        }
        case "resources/list":
          return reply({ resources: [
            { uri: "docs://intro", name: "intro", mimeType: "text/markdown", _meta: { x: 1 } },
            { uri: "ui://docs/viewer", name: "viewer", mimeType: "text/html;profile=mcp-app" },
          ] });
        case "resources/templates/list":
          return reply({ resourceTemplates: [{ uriTemplate: "docs://pages/{slug}", name: "page" }] });
        case "resources/read":
          calls.push(`read:${params.uri}`);
          return reply({ contents: [{ uri: params.uri, mimeType: "text/markdown", text: `# ${params.uri}` }] });
        default:
          return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      }
    },
  });
  try {
    writeFileSync(join(fixture.agentDir, "mcp.json"), JSON.stringify({
      autoEnableCodemode: config.autoEnableCodemode,
      mcpServers: { docs: { url: server.url.href, exposure: config.exposure, toolExposure: config.toolExposure } },
    }));
    await test({ methods, calls });
  } finally {
    await server.stop(true);
  }
}

const searchTool = "mcp__docs__search";
const failTool = "mcp__docs__fail";
const shotTool = "mcp__docs__shot";
const resourceTools = ["list_mcp_resources", "read_mcp_resource"];

await cliScenario("[#21419] a non-MCP allowlist preserves codemode and deferred tools and their resources", async (fixture) => {
  for (const exposure of ["codemode", "deferred"] as const) {
    await withDocs(fixture, { exposure, resources: true }, async () => {
      const result = await runScript(fixture, "return ALL_TOOLS.map(tool => tool.name);", "read,codemode");
      assert.deepEqual(wireTools(modelRequest(fixture)).map(({ name }) => name).sort(), ["codemode", "read"]);
      const callable: string[] = JSON.parse(scriptOutput(result));
      for (const name of [searchTool, failTool, ...resourceTools]) assert(callable.includes(name), JSON.stringify(callable));
      assert(!callable.includes("bash"));
    });
  }
  await withDocs(fixture, { exposure: "codemode", toolExposure: { fail: "direct" } }, async ({ methods }) => {
    await runToolJson(fixture, ["--tools", "codemode", "--no-session"]);
    assert(methods.includes("tools/list"));
    assert.deepEqual(wireTools(modelRequest(fixture)).map(({ name }) => name), ["codemode"]);
  });
});

await cliScenario("[#21423] the MCP allowlist filters direct declarations and callable tools", async (fixture) => {
  await withDocs(fixture, { exposure: "codemode", resources: true, toolExposure: { shot: "direct" } }, async ({ calls }) => {
    const result = await runScript(fixture, `
      const names = ALL_TOOLS.map(tool => tool.name);
      try { await tools.read_mcp_resource({ server: "docs", uri: "docs://intro" }); } catch {}
      return names;
    `, "codemode,mcp__docs__s*");
    const declared = wireTools(modelRequest(fixture)).map(({ name }) => name).sort();
    assert.deepEqual(declared, ["codemode", shotTool]);
    const callable: string[] = JSON.parse(scriptOutput(result));
    assert(callable.includes(searchTool));
    assert(callable.includes(shotTool));
    for (const rejected of [failTool, ...resourceTools]) assert(!callable.includes(rejected), JSON.stringify(callable));
    assert.deepEqual(calls, []);
  });
});

await cliScenario("[#21424] --exclude-tools patterns remove matching MCP tools from discovery", async (fixture) => {
  await withDocs(fixture, { exposure: "codemode" }, async () => {
    mockTurns(fixture, scriptCall("return ALL_TOOLS.map(tool => tool.name);"));
    const { tools: [result] } = await runToolJson(fixture, ["--tools", "codemode", "--exclude-tools", "mcp__docs__f*", "--no-session"]);
    const callable: string[] = JSON.parse(scriptOutput(result));
    assert(callable.includes(searchTool));
    assert(!callable.includes(failTool));
  });
});

await cliScenario("[#21432] codemode can list and read resources without declaring resource tools to the model", async (fixture) => {
  await withDocs(fixture, { exposure: "codemode", resources: true }, async ({ calls }) => {
    mockTurns(fixture, scriptCall(`
      const listed = await tools.list_mcp_resources({ server: "docs" });
      const read = await tools.read_mcp_resource({ server: "docs", uri: listed.resources[0].uri });
      return { uris: listed.resources.map((r) => r.uri), text: read.contents[0].text };
    `));
    const { tools: [result] } = await runToolJson(fixture, ["--no-builtin-tools", "--no-session"]);
    assert.deepEqual(wireTools(modelRequest(fixture, 0)).map(({ name }) => name), ["codemode"]);
    assert.deepEqual(JSON.parse(scriptOutput(result)), { uris: ["docs://intro"], text: "# docs://intro" });
    assert.deepEqual(calls, ["read:docs://intro"]);
  });
});

await cliScenario("[#21436] autoEnableCodemode false keeps codemode inactive and warns about unreachable MCP tools", async (fixture) => {
  const warning = "MCP tools are only reachable from the codemode or tool_search tool, but neither is active (autoEnableCodemode is false); they cannot be called.";
  await withDocs(fixture, { exposure: "codemode", autoEnableCodemode: false }, async ({ methods }) => {
    const { stderr } = await runToolJson(fixture, ["--no-builtin-tools", "--no-session"]);
    assert(methods.includes("tools/list"));
    assert.deepEqual(wireTools(modelRequest(fixture)), []);
    assert(stderr.trim().split("\n").includes(warning), stderr);
  });
  await withDocs(fixture, { exposure: "direct", autoEnableCodemode: false }, async () => {
    const { stderr } = await runToolJson(fixture, ["--no-builtin-tools", "--no-session"]);
    assert(wireTools(modelRequest(fixture)).some(({ name }) => name === searchTool));
    assert(!stderr.includes(warning), stderr);
  });
});

await cliScenario("[#21459] codemode discovers tools with searchTools and describeTool and then calls the match", async (fixture) => {
  await withDocs(fixture, { exposure: "codemode" }, async ({ calls }) => {
    const result = await runScript(fixture, `
      const [match] = await searchTools("search the docs", { limit: 1 });
      const none = await searchTools("docs", { namespace: "mcp__other" });
      const declaration = await describeTool(match.name);
      const result = await tools[match.name]({ query: "found" });
      text(JSON.stringify({
        name: match.name,
        sameAsAllTools: ALL_TOOLS.find((tool) => tool.name === match.name).description === match.description,
        none: none.length,
        declared: declaration.includes("codemode tool declaration:"),
        missing: (await describeTool("nope")) === undefined,
        hits: result.structuredContent.hits,
      }));
    `);
    assert.deepEqual(JSON.parse(scriptOutput(result)), {
      name: searchTool, sameAsAllTools: true, none: 0, declared: true, missing: true, hits: ["found guide", "found faq"],
    });
    assert.deepEqual(calls, ['search:{"query":"found"}']);
  });
});

await cliScenario("[#21374] codemode folds valid persisted store deltas and ignores malformed entries", async (fixture) => {
  await runToolJson(fixture, ["--tools", "codemode", "--session", fixture.session]);
  const oldEntries = entriesOnDisk(fixture.session);
  let parentId = oldEntries.at(-1)!.id;
  const customEntries = [
    { data: { set: { a: 1, b: { c: 2 } }, delete: [] } },
    { data: { set: { a: 3 }, delete: ["b"] } },
    { data: { set: { z: 1 } } },
    { data: { set: { other: 1 }, delete: [] }, customType: "other-extension" },
  ].map((record, index) => {
    const id = `legacy-store-${index}`;
    const entry = { type: "custom", id, parentId, timestamp: "2025-01-01T00:00:00.000Z", customType: "codemode-store", ...record };
    parentId = id;
    return entry;
  });
  writeFileSync(fixture.session, [...oldEntries, ...customEntries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  mockTurns(fixture, scriptCall('return { a: load("a"), b: load("b"), z: load("z"), other: load("other") };'));
  const { tools: [result] } = await runToolJson(fixture, ["--tools", "codemode", "--session", fixture.session]);
  assert.deepEqual(JSON.parse(scriptOutput(result)), { a: 3 });
});

await cliScenario("[#21375] only the session-owned codemode tool advertises the models API", async (fixture) => {
  await runToolJson(fixture, ["--tools", "codemode", "--no-session"]);
  const builtIn = wireTools(modelRequest(fixture)).find(({ name }) => name === "codemode");
  assert(builtIn);
  assert.match(builtIn.description, /`models`: classifiers and image generation/);
  assert.match(builtIn.description, /codemode\.md/);
  extend(fixture, `
    export default function(pi) {
      pi.registerTool({
        name: "codemode", label: "codemode", description: "Extension-owned script tool",
        parameters: ${JSON.stringify(emptyParameters)},
        execute: async () => ({ content: [] }),
      });
    }
  `);
  await runToolJson(fixture, ["--tools", "codemode", "--no-session"]);
  const overridden = wireTools(modelRequest(fixture)).find(({ name }) => name === "codemode");
  assert.equal(overridden?.description, "Extension-owned script tool");
});

await cliScenario("[#21378] codemode notes generated images that the script omitted from its output", async (fixture) => {
  const authorization: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/image") return new Response(null, { status: 404 });
      authorization.push(request.headers.get("authorization"));
      return Response.json({ output: [{ type: "image", data: tinyPng, mimeType: "image/png" }] });
    },
  });
  try {
    const path = join(fixture.agentDir, "models.json");
    const catalog = JSON.parse(readFileSync(path, "utf8"));
    catalog.providers.scorer = {
      baseUrl: `${server.url.origin}/v1`, apiKey: "image-fixture-key",
      models: [{ type: "image", id: "painter", name: "Painter", api: "pi-image", input: ["text", "image"] }],
    };
    writeFileSync(path, JSON.stringify(catalog));
    const result = await runScript(fixture, `
      const [model] = await models.getAvailableOfType("image", "scorer");
      const generated = await models.generateImages(model, { input: [{ type: "text", text: "a fox" }] });
      return generated.stopReason;
    `);
    assert.equal(scriptOutput(result),
      "stop\nNote: models.generateImages() returned 1 image that the script did not show. Show each image block of result.output with image(block).");
    assert.deepEqual(authorization, ["Bearer image-fixture-key"]);
    assert(!result.result.content.some((block) => block.type === "image"));
  } finally {
    await server.stop(true);
  }
});

await cliScenario("[#21456] the first model request awaits direct MCP discovery", async (fixture) => {
  const initialized = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await withDocs(fixture, {
    exposure: "direct",
    beforeInitialize: () => {
      initialized.resolve();
      return release.promise;
    },
  }, async ({ methods }) => {
    const firstPrompt = runToolJson(fixture, ["--no-builtin-tools", "--no-session"]);
    try {
      await Promise.race([initialized.promise, firstPrompt]);
      assert.deepEqual(fixture.requests, []);
    } finally {
      release.resolve();
      await firstPrompt;
    }
    assert(methods.includes("tools/list"));
    assert(wireTools(modelRequest(fixture, 0)).some(({ name }) => name === searchTool));
  });
});

await cliScenario("[#21426] codemode-only MCP tools stay callable after navigating the session tree", async (fixture) => {
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ ...settings, defaultTools: ["codemode"] }));
  const session = join(fixture.root, "tui.jsonl");
  await withDocs(fixture, { exposure: "codemode" }, async ({ calls }) => {
    mockTurns(fixture, "RootReply");
    await runToolJson(fixture, ["--session", session], "FirstQuestion");
    const rootReply = entriesOnDisk(session).find((entry) => entry.message?.role === "assistant");
    assert(rootReply);

    mockTurns(fixture, "LaterReply");
    await runToolJson(fixture, ["--session", session], "SecondQuestion");
    mockTurns(fixture, scriptCall('return (await tools.mcp__docs__search({ query: "after" })).structuredContent.hits;'), "BranchReply");
    await withTui(fixture, async (tui) => {
      await tui.waitFor("cli-test/fixture");
      tui.write("/tree\r");
      await tui.waitFor("Session Tree");
      tui.write("RootReply\r");
      await tui.waitFor(`Switch to entry ${rootReply.id}`);
      tui.write("\r");
      await tui.waitFor(`Switched branch leaf to ${rootReply.id}`);
      tui.write("After navigation\r");
      await tui.waitFor("BranchReply");
      tui.write("\x04");
      assert.equal(await tui.exited, 0);
    });
    assert.deepEqual(calls, ['search:{"query":"after"}']);
    for (const request of fixture.requests) {
      assert.deepEqual(wireTools(JSON.parse(request)).map(({ name }) => name), ["codemode"]);
    }
    const branchTurn = modelRequest(fixture, 2);
    assert(!JSON.stringify(branchTurn.messages).includes("LaterReply"));
  });
});

async function stopParityChild(child: {
  exitCode: number | null;
  exited: Promise<number>;
  kill: (signal: "SIGTERM" | "SIGKILL") => void;
}) {
  if (child.exitCode !== null) {
    await child.exited;
    return;
  }
  try { child.kill("SIGTERM"); } catch { /* The process may have exited. */ }
  const timer = setTimeout(() => {
    try { child.kill("SIGKILL"); } catch { /* The process may have exited. */ }
  }, 1000);
  try {
    await child.exited;
  } finally {
    clearTimeout(timer);
  }
}

async function runParityCli(fixture: CliFixture, args: string[]) {
  const child = spawnCli(fixture, args);
  const output = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.race([
      output,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for mito to exit")), 25_000);
      }),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    await stopParityChild(child);
    await output;
  }
}

async function withParityRpc(fixture: CliFixture, test: (rpc: Rpc) => Promise<void>) {
  const rpc = new Rpc(bin, fixture.root, { ...fixture.env, PI_OFFLINE: "1" }, fixture.session);
  try {
    await test(rpc);
  } finally {
    await rpc.terminate();
  }
}

function updateSettings(fixture: CliFixture, changes: Frame) {
  const path = join(fixture.agentDir, "settings.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...changes }));
}

function wireSystemPrompt(fixture: CliFixture, index?: number) {
  return modelRequest(fixture, index).messages.find((message) => message.role === "system")?.content ?? "";
}

await cliScenario("[#21420] --no-tools initializes MCP and declares no tools", async (fixture) => {
  await withDocs(fixture, { exposure: "direct" }, async ({ methods, calls }) => {
    const search = { name: searchTool, args: { query: "found" } };
    mockTurns(fixture, search, "done");
    const { tools: [result] } = await runToolJson(fixture, ["--no-tools", "--no-session"]);
    assert.equal(methods.filter((method) => method === "initialize").length, 1);
    assert.deepEqual(wireTools(modelRequest(fixture, 0)), []);
    assert.equal(result.toolName, searchTool);
    assert.equal(result.isError, true);
    assert.deepEqual(calls, []);
  });
});

await cliScenario("[#21356] codemode only inlines hidden read guidelines even with a zero budget", async (fixture) => {
  updateSettings(fixture, { codemode: { mode: "only", inlineBudget: 0 } });
  writeFileSync(join(fixture.root, "note.txt"), "nested read");
  const result = await runScript(fixture, 'text(await api("read")); text(await tools.read({ path: "note.txt" }));', "read,codemode");
  const prompt = wireSystemPrompt(fixture, 0);
  const section = prompt.match(/<codemode>\n[\s\S]*?\n<\/codemode>/)?.[0];
  assert(section, prompt);
  assert(section.includes("### `read`"));
  const guideline = "Use read to examine files instead of cat or sed.";
  assert(section.includes("- " + guideline));
  assert(!prompt.replace(section, "").includes(guideline));
  assert(scriptOutput(result).includes("// - " + guideline));
  assert(scriptOutput(result).endsWith("\nnested read"));
  assert.deepEqual(wireTools(modelRequest(fixture, 0)).map(({ name }) => name), ["codemode"]);
});

await cliScenario("[#20914] get_entries returns only entries after a valid cursor", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    await rpc.prompt("Record a turn");
    const full = await rpc.command<{ entries: Entry[]; leafId: string }>("get_entries");
    assert(full.entries.length >= 2);
    assert(full.entries.every(({ id }) => id));
    assert.equal(full.leafId, full.entries.at(-1)?.id);
    const after = await rpc.command<typeof full>("get_entries", { since: full.entries[0].id });
    assert.deepEqual(after, { entries: full.entries.slice(1), leafId: full.leafId });
    const unknown = await rpc.response("get_entries", { since: "nonexistent-id" });
    assert.equal(unknown.success, false);
    assert.match(String(unknown.error), /Entry not found/);
  });
});

await cliScenario("setActiveTools makes a startup-hidden codemode tool directly callable on the next turn", async (fixture) => {
  updateSettings(fixture, { codemode: { mode: "only" } });
  writeFileSync(join(fixture.root, "note.txt"), "live active tool result");
  extend(fixture, `
    export default pi => {
      pi.on("tool_result", (event) => {
        if (event.toolName === "codemode" && !event.isError) pi.setActiveTools(["read"]);
      });
    };
  `);
  const read = { name: "read", args: { path: "note.txt" } };
  mockTurns(fixture, read, scriptCall('return "switch tools";'), read, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "read,codemode", "--no-session"]);

  assert.deepEqual(wireTools(modelRequest(fixture, 0)).map(({ name }) => name), ["codemode"]);
  assert.deepEqual(wireTools(modelRequest(fixture, 2)).map(({ name }) => name), ["read"]);
  assert.deepEqual(tools.map(({ toolName, isError }) => [toolName, isError]), [
    ["read", true], ["codemode", false], ["read", false],
  ]);
  assert.equal(tools[0].result.content[0].text, "Tool read not found");
  assert.deepEqual(tools[2].result.content, [{ type: "text", text: "live active tool result" }]);
});

for (const [id, mode] of [["[#20285]", "text"], ["[#20286]", "json"]] as const) {
  await cliScenario(`${id} warns about the invalid models.json once on stderr in ${mode} mode`, async (fixture) => {
    writeFileSync(join(fixture.agentDir, "models.json"), JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "test",
          models: [{ id: "local-model", contextWindow: "32000" }],
        },
      },
    }));
    const modeArgs = mode === "text" ? ["--print"] : ["--mode", "json"];
    const result = await runParityCli(fixture, [...modeArgs, "--model", "local/local-model", "hi"]);
    assert.equal(result.stderr.match(/Warning: models\.json error:/g)?.length, 1, result.stderr);
    assert.equal(result.stderr.match(/providers\.local\.models\.0\.contextWindow/g)?.length, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /models\.json error/);
  });
}

function registerAllowlistTools(fixture: CliFixture) {
  extend(fixture, `
    export default function(pi) {
      pi.on("session_start", () => {
        pi.registerTool({
          name: "dynamic_tool", label: "Dynamic tool", description: "Tool registered from session_start",
          promptSnippet: "Run dynamic test behavior", parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "dynamic result" }] }),
        });
      });
    }
  `);
}

async function runLateExtensionTool(fixture: CliFixture, flags: string[]) {
  const request = fixture.requests.length;
  mockTurns(fixture, { name: "dynamic_tool", args: {} }, "done");
  const { tools } = await runToolJson(fixture, [...flags, "--no-session"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].toolName, "dynamic_tool");
  return { result: tools[0], wire: wireTools(modelRequest(fixture, request)), prompt: wireSystemPrompt(fixture, request) };
}

await cliScenario("[#21627] an empty allowlist blocks a tool registered during session_start", async (fixture) => {
  registerAllowlistTools(fixture);
  const allowed = await runLateExtensionTool(fixture, ["--tools", "dynamic_tool"]);
  assert.deepEqual(allowed.wire.map(({ name }) => name), ["dynamic_tool"]);
  assert.equal(allowed.result.isError, false);
  assert.deepEqual(allowed.result.result.content, [{ type: "text", text: "dynamic result" }]);

  const denied = await runLateExtensionTool(fixture, ["--tools", ""]);
  assert.deepEqual(denied.wire, []);
  assert.match(denied.prompt, /<tools>\n\(none\)\n/);
  assert.doesNotMatch(denied.prompt, /dynamic_tool/);
  assert.equal(denied.result.isError, true);
  assert.equal(denied.result.result.content[0].text, "Tool dynamic_tool not found");
});

await cliScenario("[#21646] --no-builtin-tools keeps late extension tools active and --no-tools removes them", async (fixture) => {
  registerAllowlistTools(fixture);
  const builtinDisabled = await runLateExtensionTool(fixture, ["--no-builtin-tools"]);
  assert.deepEqual(builtinDisabled.wire.map(({ name }) => name), ["dynamic_tool"]);
  assert.doesNotMatch(builtinDisabled.prompt, /^- (read|bash):/m);
  assert.equal(builtinDisabled.result.isError, false);
  assert.deepEqual(builtinDisabled.result.result.content, [{ type: "text", text: "dynamic result" }]);

  const allDisabled = await runLateExtensionTool(fixture, ["--no-tools"]);
  assert.deepEqual(allDisabled.wire, []);
  assert.match(allDisabled.prompt, /<tools>\n\(none\)\n/);
  assert.equal(allDisabled.result.isError, true);
  assert.equal(allDisabled.result.result.content[0].text, "Tool dynamic_tool not found");
});

await cliScenario("[#21760] project provider retry count preserves the global timeout and delay cap", async (fixture) => {
  updateSettings(fixture, { retry: { enabled: false, provider: { timeoutMs: 1000, maxRetries: 0, maxRetryDelayMs: 40 } } });
  const project = join(fixture.root, ".pi");
  mkdirSync(project);
  writeFileSync(join(project, "settings.json"), JSON.stringify({ retry: { provider: { maxRetries: 2 } } }));
  fixture.reply = () => fixture.requests.length <= 2
    ? new Response("retry", { status: 429, headers: { "Retry-After-Ms": "10" } })
    : "recovered";
  const recovered = await runParityCli(fixture, [...printArgs, "--approve", "retry"]);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(recovered.stdout.trim(), "recovered");
  assert.equal(fixture.requests.length, 3);

  fixture.reply = () => new Response("over the cap", { status: 429, headers: { "Retry-After-Ms": "100" } });
  const capped = await runParityCli(fixture, [...printArgs, "--approve", "respect delay cap"]);
  assert.notEqual(capped.code, 0);
  assert.equal(fixture.requests.length, 4);

  // The Mistral HTTP adapter applies the provider timeout to its response headers.
  const modelsPath = join(fixture.agentDir, "models.json");
  const models = JSON.parse(readFileSync(modelsPath, "utf8"));
  models.providers["cli-test"].api = "mistral-conversations";
  writeFileSync(modelsPath, JSON.stringify(models));
  const release = Promise.withResolvers<void>();
  fixture.hold = release.promise;
  try {
    const timedOut = await runParityCli(fixture, [...printArgs, "--approve", "respect timeout"]);
    assert.equal(timedOut.code, 1, timedOut.stderr);
    assert.match(timedOut.stderr, /Mistral response headers timed out after 1000ms/);
    assert.equal(fixture.requests.length, 5);
  } finally {
    release.resolve();
  }
});

await cliScenario("[#21765] JSON toolcall_start includes the call id and tool name", async (fixture) => {
  mockTurns(fixture, { name: "write", args: { path: "output.txt", content: "x".repeat(100) } });
  const result = await runParityCli(fixture, ["--mode", "json", ...modelArgs, "--no-session", "--tools", "write", "write a file"]);
  assert.equal(result.code, 0, result.stderr);
  const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const update = events.find((event) => event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_start");
  assert(update);
  const start = events.find((event) => event.type === "message_start" && event.message?.role === "assistant");
  assert(start?.message.usage);
  assert.deepEqual(update, {
    type: "message_update",
    usage: start.message.usage,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "live-tool-0", toolName: "write" },
  });
  assert.equal(readFileSync(join(fixture.root, "output.txt"), "utf8"), "x".repeat(100));
});

await cliScenario("[#21575] RPC streams the extension entry from startup session_start once", async (fixture) => {
  const marker = join(fixture.root, "rpc-starts");
  extend(fixture, `
    import { appendFileSync } from "node:fs";
    export default pi => {
      let count = 0;
      pi.on("session_start", (event) => {
        const reason = event.reason + ":" + count++;
        appendFileSync(${JSON.stringify(marker)}, reason + "\\n");
        pi.appendEntry("start-marker", reason);
      });
    };
  `);
  await withParityRpc(fixture, async (rpc) => {
    const data = await rpc.command<{ entries: Entry[] }>("get_entries");
    const isMarker = (entry: Frame) => entry.type === "custom" && entry.customType === "start-marker";
    const markers = rpc.transcript.filter((entry) => entry.type === "entry_appended" && isMarker(entry.entry as Frame));
    assert.deepEqual(markers.map((event) => (event.entry as Frame).data), ["startup:0"]);
    assert.deepEqual(data.entries.filter(isMarker), markers.map((event) => event.entry));
    assert.equal(readFileSync(marker, "utf8"), "startup:0\n");
  });
});

await cliScenario("[#21572] JSON print mode streams session_start entries for startup and ctx.newSession()", async (fixture) => {
  extend(fixture, `
    export default pi => {
      pi.on("session_start", (event) => pi.appendEntry("start-marker", event.reason));
      pi.registerCommand("renew", {
        description: "Start a new session",
        handler: async (_args, ctx) => { await ctx.newSession(); },
      });
    };
  `);
  const result = await runParityCli(fixture, ["--mode", "json", ...modelArgs, "--no-session", "/renew"]);
  assert.equal(result.code, 0, result.stderr);
  const [header, ...events] = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(header.type, "session");
  const markers = events.filter((event) => event.type === "entry_appended" && event.entry?.customType === "start-marker");
  assert.deepEqual(markers.map(({ entry }) => [entry.type, entry.data]), [["custom", "startup"], ["custom", "new"]]);
});

function codemodeDetails(result: ToolEnd): { calls: { name: string }[]; fullOutputPath?: string } {
  return (result.result as ToolEnd["result"] & {
    details: { calls: { name: string }[]; fullOutputPath?: string };
  }).details;
}

function assertSavedPng(label: string, root: string) {
  const path = /^\[Image saved to (\S+\.png) \(image\/png, \d+B\)\]$/.exec(label)?.[1];
  assert(path && path.startsWith(root + "/"), label);
  assert.equal(readFileSync(path).toString("base64"), tinyPng);
}

await cliScenario("[#21363] codemode failures preserve partial output, console logs and completed calls", async (fixture) => {
  extend(fixture, `
    export default function(pi) {
      pi.registerTool({
        name: "echo", label: "Echo", description: "Echo text",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        execute: async (_id, args) => ({ content: [{ type: "text", text: args.text }] }),
      });
    }
  `);
  const result = await runScript(fixture, 'text("partial");\nconsole.log("log");\nawait tools.echo({ text: "x" });\nthrow new Error("boom");', "codemode,echo");
  const output = scriptOutput(result, true);
  assert.match(output, /^partial\n<console_output>\nlog\n<\/console_output>\nScript error:\nError: boom\n/);
  assert.match(output, /codemode\.js:4/);
  assert(output.includes("Tool calls made before the failure (they are not undone): echo (ok)"));
  assert.deepEqual(codemodeDetails(result).calls.map(({ name }) => name), ["echo"]);
});

await cliScenario("[#21366] codemode truncates text, spills full output and preserves the image", async (fixture) => {
  const result = await runScript(fixture,
    `// @options: {"max_output_tokens": 30}\nfor (let i = 0; i < 100; i++) text("row " + i);\nimage("data:image/png;base64,${tinyPng}");`);
  const path = codemodeDetails(result).fullOutputPath;
  assert(path && path.startsWith(fixture.root + "/"));
  const output = scriptOutput(result);
  assert.match(output, /^Warning: truncated output/);
  assert(output.includes("row 0\n"));
  assert(output.includes("tokens truncated"));
  assert(output.includes("row 99\n"));
  assert(!output.includes("row 50\n"));
  assert(output.includes(`[Full output: ${path} (read with offset/limit)]`));
  assertSavedPng(output.split("\n").at(-2)!, fixture.root);
  assert.deepEqual(result.result.content.at(-1), { type: "image", data: tinyPng, mimeType: "image/png" });
  assert.equal(readFileSync(path, "utf8"),
    Array.from({ length: 100 }, (_, i) => `==> text ${i + 1}/100 <==\nrow ${i}`).join("\n"));
  const small = await runScript(fixture, "return { ok: true };");
  assert.equal(codemodeDetails(small).fullOutputPath, undefined);
});

await cliScenario("[#21367] codemode formats 100,000 output items within the upstream time bound", async (fixture) => {
  const start = performance.now();
  const result = await runScript(fixture, 'for (let i = 0; i < 100000; i++) text("");');
  const elapsed = performance.now() - start;
  assert(scriptOutput(result).includes("==> text 100000/100000 <=="));
  assert(elapsed < 5000, `output formatting took ${elapsed} ms including CLI startup`);
});

await cliScenario("[#21425] codemode-only MCP tools are callable by scripts and hidden from model declarations", async (fixture) => {
  await withDocs(fixture, { exposure: "codemode" }, async ({ calls }) => {
    mockTurns(fixture, scriptCall(`
      const [a, b] = await Promise.allSettled([
        tools.mcp__docs__search({ query: "mcp" }),
        tools.mcp__docs__search({ query: "pi" }),
      ]);
      const failure = await tools.mcp__docs__fail({});
      const shot = await tools.mcp__docs__shot({});
      image(shot.content[0]);
      text(JSON.stringify({
        hits: [...a.value.structuredContent.hits, ...b.value.structuredContent.hits],
        failed: failure.isError,
        failure: failure.content[0].text,
        found: ALL_TOOLS.filter((tool) => tool.name.includes("search")).map((tool) => tool.name),
        callable: ALL_TOOLS.map((tool) => tool.name),
      }));
    `), "done");
    const { tools: results } = await runToolJson(fixture, ["--no-builtin-tools", "--no-session"], "search the docs");
    assert.equal(results.length, 1);
    const [result] = results;
    const tools = wireTools(modelRequest(fixture, 0));
    assert.deepEqual(tools.map(({ name }) => name), ["codemode"]);
    assert.doesNotMatch(tools[0].description, /mcp__docs|Shared MCP Types:/);
    assert.equal(result.isError, false);
    assert.equal(result.result.content.length, 4);
    const [header, saved, imageBlock, textBlock] = result.result.content;
    assert.match(header.text!, /^Script completed\nWall time \d+\.\d seconds\nOutput:\n$/);
    assertSavedPng(saved.text!, fixture.root);
    assert.deepEqual(imageBlock, { type: "image", data: tinyPng, mimeType: "image/png" });
    const { callable, ...details } = JSON.parse(textBlock.text!);
    assert.deepEqual(callable.slice().sort(), [searchTool, failTool, shotTool].sort());
    assert.deepEqual(details, {
      hits: ["mcp guide", "mcp faq", "pi guide", "pi faq"],
      failed: true, failure: "server exploded", found: [searchTool],
    });
    assert.deepEqual(calls, ['search:{"query":"mcp"}', 'search:{"query":"pi"}', "fail:{}", "shot:{}"]);
  });
});

function addFixtureModels(fixture: CliFixture, ...models: Frame[]) {
  const path = join(fixture.agentDir, "models.json");
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  const initial = catalog.providers["cli-test"].models[0];
  Object.assign(initial, models[0]);
  for (const model of models.slice(1)) catalog.providers["cli-test"].models.push({ ...initial, ...model });
  writeFileSync(path, JSON.stringify(catalog));
}

await cliScenario("[#21476] model switching applies the per-model override and restores the global default", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  updateSettings(fixture, { defaultThinkingLevel: "medium", modelThinkingLevels: { "cli-test/second": "low" } });
  await withParityRpc(fixture, async (rpc) => {
    await rpc.command("set_thinking_level", { level: "high" });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "high");
    await rpc.command("set_model", { provider: "cli-test", modelId: "second" });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "low");
    await rpc.command("set_model", { provider: "cli-test", modelId: "fixture" });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "medium");
  });
});

await cliScenario("[#21477] model switching retains session thinking without a configured default", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  await withParityRpc(fixture, async (rpc) => {
    await rpc.command("set_thinking_level", { level: "high" });
    await rpc.command("set_model", { provider: "cli-test", modelId: "second" });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "high");
  });
});

await cliScenario("[#21478] a per-model thinking override takes priority over the global default", async (fixture) => {
  addFixtureModels(fixture, { reasoning: false }, { id: "second", reasoning: true });
  updateSettings(fixture, { defaultThinkingLevel: "high", modelThinkingLevels: { "cli-test/second": "minimal" } });
  await withParityRpc(fixture, async (rpc) => {
    await rpc.command("set_model", { provider: "cli-test", modelId: "second" });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "minimal");
  });
});

await cliScenario("models without reasoning clamp thinking to off and cannot cycle", async (fixture) => {
  addFixtureModels(fixture, { reasoning: false });
  await withParityRpc(fixture, async (rpc) => {
    await rpc.command("set_thinking_level", { level: "high" });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "off");
    assert.equal(await rpc.command("cycle_thinking_level"), null);
  });
});

await cliScenario("thinking cycles through xhigh and max before wrapping to off", async (fixture) => {
  addFixtureModels(fixture, { thinkingLevelMap: { xhigh: "xhigh", max: "max" } });
  await withParityRpc(fixture, async (rpc) => {
    assert.deepEqual((await rpc.command<{ levels: string[] }>("get_available_thinking_levels")).levels,
      ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    await rpc.command("set_thinking_level", { level: "high" });
    for (const level of ["xhigh", "max", "off"]) {
      assert.equal((await rpc.command<{ level: string }>("cycle_thinking_level")).level, level);
    }
  });
});

async function withModelEndpoint(
  fixture: CliFixture,
  model: Frame,
  respond: (request: Request) => Response,
  test: (requests: string[]) => Promise<void>,
) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return respond(request);
    },
  });
  try {
    const path = join(fixture.agentDir, "models.json");
    const catalog = JSON.parse(readFileSync(path, "utf8"));
    catalog.providers.scorer = {
      baseUrl: server.url.origin + "/v1", apiKey: "scorer-fixture-key",
      models: [{ id: "test", name: "Scorer fixture", input: ["text"], ...model }],
    };
    writeFileSync(path, JSON.stringify(catalog));
    await test(requests);
  } finally {
    await server.stop(true);
  }
}

await cliScenario("[#12773] classifier option errors retain the decoded choice and score counts without HTTP requests", async (fixture) => {
  await withModelEndpoint(fixture, { type: "classifier", api: "llama-cpp-classify" },
    () => new Response(null, { status: 500 }), async (requests) => {
      const result = await runScript(fixture, `
        const model = await models.getModelOfType("classifier", "scorer", "test");
        const criteria = Object.fromEntries(Array.from({length: 63}, (_, i) => ["option" + i, ""]));
        const tooMany = await models.classify(model, {
          state: {}, questions: { pick: { type: "choice", instructions: "Pick", criteria } },
        });
        const tooFew = await models.classify(model, {
          state: {}, questions: { rate: { type: "score", instructions: "Rate", criteria: ["only"] } },
        });
        return [tooMany, tooFew];
      `);
      const [many, few] = JSON.parse(scriptOutput(result));
      assert.equal(many.stopReason, "error");
      assert.equal(few.stopReason, "error");
      assert.match(many.errorMessage, /A choice question needs 2 to 62 options, got 63/);
      assert.match(few.errorMessage, /A score question needs 2 to 10 levels, got 1/);
      assert.deepEqual(requests, []);
    });
});

const imageCostPrompt = `
  const model = await models.getModelOfType("image", "scorer", "test");
  const result = await models.generateImages(model, { input: [{ type: "text", text: "A compass rose" }] });
  return { stopReason: result.stopReason, usage: result.usage };
`;

function generatedUsage(result: ToolEnd) {
  const text = scriptOutput(result);
  return JSON.parse(text.split("\nNote: models.generateImages()")[0]);
}

await cliScenario("[#13208] OpenRouter image generation keeps reported cost and optional usage fields", async (fixture) => {
  await withModelEndpoint(fixture,
    { type: "image", api: "openrouter-chat-images", output: ["image", "text"],
      cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 } },
    () => Response.json({
      id: "gen-ok-1",
      usage: { prompt_tokens: 15, completion_tokens: 1290, cost: 0.042, is_byok: false, cost_details: null },
      choices: [{ finish_reason: "stop", message: { content: null, images: [{ image_url: "data:image/png;base64,ZmFrZS1wbmc=" }] } }],
    }), async (requests) => {
      const { stopReason, usage } = generatedUsage(await runScript(fixture, imageCostPrompt));
      assert.equal(stopReason, "stop");
      assert.equal(usage.cost.total, 0.042);
      assert.equal(usage.cost.totalFromProvider, true);
      assert.equal(usage.reasoning, 0);
      assert.equal(usage.imageOutput, undefined);
      assert.deepEqual(requests, ["/v1/chat/completions"]);
    });
});

await cliScenario("[#13270] Pi Image preserves provider-reported cost when token counts are absent", async (fixture) => {
  await withModelEndpoint(fixture, { type: "image", api: "pi-image" }, () => Response.json({
    output: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    usage: { cost: { input: 0, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.04, totalFromProvider: true } },
  }), async (requests) => {
    const { stopReason, usage } = generatedUsage(await runScript(fixture, imageCostPrompt));
    assert.equal(stopReason, "stop");
    assert.equal(usage.cost.total, 0.04);
    assert.equal(usage.cost.totalFromProvider, true);
    assert.deepEqual(requests, ["/v1/image"]);
  });
});

for (const [id, command] of [["[#21528]", "steer"], ["[#21529]", "follow_up"]]) {
  await cliScenario(`${id} ${command} rejects an extension command instead of queueing it`, async (fixture) => {
    extend(fixture, `
      export default function(pi) {
        pi.registerCommand("testcmd", { description: "Test command", handler: async () => {} });
      }
    `);
    await withParityRpc(fixture, async (rpc) => {
      const response = await rpc.response(command, { message: "/testcmd queued" });
      assert.equal(response.success, false);
      assert.equal(response.error,
        'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.');
      assert.equal((await rpc.command<{ pendingMessageCount: number }>("get_state")).pendingMessageCount, 0);
    });
  });
}

await cliScenario("[#22171] resumes a virtual selection registered during extension load", async (fixture) => {
  const seed = await runParityCli(fixture, ["--print", ...modelArgs, "--session", fixture.session, "hi"]);
  assert.equal(seed.code, 0, seed.stderr);
  const header = readFileSync(fixture.session, "utf8").split("\n", 1)[0];
  const entries = entriesOnDisk(fixture.session).slice(1);
  const selected = entries.find((entry) => entry.type === "model_change") as Entry & { provider: string; modelId: string };
  assert(selected);
  selected.provider = "late";
  selected.modelId = "auto";
  assert(entries.some((entry) => entry.message?.role === "assistant"));
  const transcript = [header, ...entries.map((entry) => JSON.stringify(entry))].join("\n") + "\n";
  writeFileSync(fixture.session, transcript);
  const catalog = JSON.parse(readFileSync(join(fixture.agentDir, "models.json"), "utf8")).providers["cli-test"];
  const physical = { ...catalog.models[0], provider: "cli-test", baseUrl: catalog.baseUrl, api: catalog.api };
  extend(fixture, `
    export default function(pi) {
      pi.registerVirtualModel({ provider: "late", id: "auto", name: "Late",
        route: () => ({ model: ${JSON.stringify(physical)}, thinkingLevel: "off" }),
      });
    }
  `);
  const run = await runParityCliWithInput(fixture, ["--mode", "rpc", "--session", fixture.session],
    '{"id":"state","type":"get_state"}\n');
  assert.equal(run.code, 0, run.stderr);
  const response = run.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((line) => line.id === "state");
  assert.equal(response?.success, true);
  assert.equal(response.data.model.provider, "late");
  assert.equal(response.data.model.id, "auto");
  assert.doesNotMatch(run.stderr, /no longer available|no model available|fall(?:ing)? back/i);
  assert.equal(readFileSync(fixture.session, "utf8"), transcript);
  mockTurns(fixture, "routed reply");
  const resumed = await runParityCli(fixture, ["--print", "--session", fixture.session, "again"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.stdout.trim(), "routed reply");
  assert.equal(JSON.parse(fixture.requests.at(-1)!).model, "fixture");
});

async function runParityCliWithInput(fixture: CliFixture, args: string[], input: string) {
  const child = spawnCli(fixture, args);
  const output = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  try {
    child.stdin.write(input);
    child.stdin.end();
    const [code, stdout, stderr] = await output;
    return { code, stdout, stderr };
  } finally {
    await stopParityChild(child);
    await output;
  }
}

await cliScenario("[#21624] skill collision diagnostics identify the losing package skill", async (fixture) => {
  const pkg = join(fixture.root, "fake-package-web-fetch");
  const winner = join(fixture.agentDir, "skills/web-fetch/SKILL.md");
  const loser = join(pkg, "skills/web-fetch/SKILL.md");
  for (const [path, description] of [[winner, "User web-fetch override"], [loser, "Package web-fetch skill"]]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `---\nname: web-fetch\ndescription: ${description}\n---\nSkill fixture\n`);
  }
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "fake-pkg-web-fetch", version: "1.0.0", pi: { skills: ["skills/web-fetch"] },
  }));
  updateSettings(fixture, { packages: [pkg] });
  const run = await runParityCli(fixture, ["--print", ...modelArgs, "--tools", "read", "--no-session", "go"]);
  assert.equal(run.code, 0, run.stderr);
  const diagnostics = run.stderr.split("\n").filter((line) => line.includes('Skill "web-fetch" collision:'));
  assert.deepEqual(diagnostics, [`Skill "web-fetch" collision: ${loser} (skipped, using ${winner})`]);
  assert.match(wireSystemPrompt(fixture, 0), /User web-fetch override/);
  assert.doesNotMatch(wireSystemPrompt(fixture, 0), /Package web-fetch skill/);
});

await cliScenario("[#19831] /clone reports an empty session and leaves its file unchanged", async (fixture) => {
  const session = join(fixture.root, "tui.jsonl");
  await withTui(fixture, async (tui) => {
    await tui.waitFor("cli-test/fixture");
    tui.write("/clone\r");
    await tui.waitFor("Nothing to clone yet");
    assert(!tui.output().includes("Cloned to new session"));
    assert.equal(existsSync(join(fixture.agentDir, "sessions")), false);
    assert.equal(existsSync(session), false);
    tui.write("first prompt\r");
    await tui.waitFor("loopback reply");
    tui.write("\x04");
    assert.equal(await tui.exited, 0);
  });
  assert(entriesOnDisk(session).some((entry) => entry.message?.role === "assistant"));
});

async function batch6SessionState(fixture: CliFixture, args: string[]) {
  const run = await runParityCliWithInput(fixture, ["--mode", "rpc", ...modelArgs, ...args],
    '{"type":"get_state","id":"state"}\n');
  assert.equal(run.code, 0, run.stderr);
  const state = run.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((frame) => frame.id === "state");
  assert.equal(state?.success, true, run.stdout);
  return state.data as { sessionFile: string; sessionId: string };
}

async function batch6SeedSession(fixture: CliFixture, cwd: string, directory: string, id: string) {
  mkdirSync(cwd, { recursive: true });
  const flags = ["--cwd", cwd, "--session-dir", directory, "--session-id", id];
  const run = await runParityCli(fixture, ["--print", ...modelArgs, ...flags, "seed " + id]);
  assert.equal(run.code, 0, run.stderr);
  const state = await batch6SessionState(fixture, flags);
  assert.equal(state.sessionId, id);
  return state.sessionFile;
}

await cliScenario("[#20983] exact session IDs do not reopen sessions from a different cwd in shared storage", async (fixture) => {
  const cwdA = join(fixture.root, "project-a");
  const cwdB = join(fixture.root, "project-b");
  const shared = join(fixture.root, "sessions");
  mkdirSync(cwdA);
  const foreign = await batch6SeedSession(fixture, cwdB, shared, "foreign-id");
  const flags = ["--session-dir", shared, "--session-id", "foreign-id"];
  const local = await batch6SessionState(fixture, ["--cwd", cwdA, ...flags]);
  assert.equal(local.sessionId, "foreign-id");
  assert.notEqual(local.sessionFile, foreign);
  assert.equal(existsSync(local.sessionFile), false);
  assert.equal((await batch6SessionState(fixture, ["--cwd", cwdB, ...flags])).sessionFile, foreign);
});

await cliScenario("[#20984] CLI fork rejects an already occupied session ID", async (fixture) => {
  const directory = join(fixture.root, "sessions");
  const source = await batch6SeedSession(fixture, fixture.root, directory, "source-id");
  const target = await batch6SeedSession(fixture, fixture.root, directory, "existing-id");
  const before = [source, target].map((path) => readFileSync(path, "utf8"));
  const run = await runParityCli(fixture, ["--print", ...modelArgs, "--session-dir", directory,
    "--fork", "source-id", "--session-id", "existing-id", "fork prompt"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Session already exists with id 'existing-id'/);
  assert.deepEqual([source, target].map((path) => readFileSync(path, "utf8")), before);
  assert.equal(fixture.requests.length, 2);
});

await cliScenario("CLI forks recover from a stale lockfile and reserve one target ID across a shared session directory", async (fixture) => {
  const directory = join(fixture.root, "sessions");
  const otherCwd = join(fixture.root, "other");
  mkdirSync(otherCwd);
  const source = await batch6SeedSession(fixture, fixture.root, directory, "source-id");
  const sourceBefore = readFileSync(source, "utf8");
  const lock = join(directory, ".fork-id.lock");
  const fork = (cwd: string, prompt: string) => runParityCli(fixture, ["--print", ...modelArgs,
    "--cwd", cwd, "--session-dir", directory, "--fork", "source-id", "--session-id", "shared-target", prompt]);

  writeFileSync(lock, "left by an interrupted fork", { flag: "wx" });
  const results = await Promise.all([fork(fixture.root, "first fork"), fork(otherCwd, "second fork")]);
  assert.deepEqual(results.map(({ code }) => code).sort(), [0, 1], JSON.stringify(results));
  assert.match(results.find(({ code }) => code === 1)!.stderr, /Session already exists with id 'shared-target'/);
  const files = readdirSync(directory);
  const targets = files.filter((name) => name.endsWith("_shared-target.jsonl"));
  assert.equal(targets.length, 1);
  assert.deepEqual(files.filter((name) => name.endsWith(".jsonl")).sort(), [basename(source), targets[0]].sort());
  assert.deepEqual(files.filter((name) => name.endsWith(".lock")).sort(),
    [basename(lock), basename(source) + ".lock", targets[0] + ".lock"].sort());
  assert.equal(readFileSync(lock, "utf8"), "left by an interrupted fork");
  const forked = join(directory, targets[0]);
  const [header] = entriesOnDisk(forked);
  assert.equal(header.id, "shared-target");
  assert.equal((header as Entry & { parentSession: string }).parentSession, source);
  const winner = results[0].code === 0 ? "first fork" : "second fork";
  const loser = results[0].code === 0 ? "second fork" : "first fork";
  const forkedText = readFileSync(forked, "utf8");
  assert(forkedText.includes("seed source-id") && forkedText.includes(winner) && !forkedText.includes(loser));
  assert.equal(readFileSync(source, "utf8"), sourceBefore);
  assert.equal(fixture.requests.length, 2);

  const renamed = join(directory, "renamed-fork.jsonl");
  renameSync(forked, renamed);
  const retry = await fork(results[0].code === 0 ? otherCwd : fixture.root, "retry fork");
  assert.equal(retry.code, 1);
  assert.match(retry.stderr, /Session already exists with id 'shared-target'/);
  assert.equal(readFileSync(renamed, "utf8"), forkedText);
  assert.deepEqual(readdirSync(directory).sort(),
    [basename(lock), basename(renamed), basename(source), basename(source) + ".lock", targets[0] + ".lock"].sort());
  assert.equal(fixture.requests.length, 2);
});

await cliScenario("[#21035] CLI continuation chooses the most recent file for each cwd in shared storage", async (fixture) => {
  const cwdA = join(fixture.root, "project-a");
  const cwdB = join(fixture.root, "project-b");
  const shared = join(fixture.root, "sessions");
  const a = await batch6SeedSession(fixture, cwdA, shared, "project-a");
  const olderA = await batch6SeedSession(fixture, cwdA, shared, "project-a-older");
  const b = await batch6SeedSession(fixture, cwdB, shared, "project-b");
  utimesSync(olderA, 100, 100);
  utimesSync(a, 200, 200);
  utimesSync(b, 300, 300);
  const flags = ["--continue", "--session-dir", shared];
  assert.equal((await batch6SessionState(fixture, ["--cwd", cwdA, ...flags])).sessionFile, a);
  assert.equal((await batch6SessionState(fixture, ["--cwd", cwdB, ...flags])).sessionFile, b);
});

async function batch6Rename(fixture: CliFixture, name: string, expected: string) {
  await withParityRpc(fixture, async (rpc) => {
    await rpc.prompt("persist this session");
    const from = rpc.transcript.length;
    await rpc.command("set_session_name", { name });
    const state = await rpc.command<{ sessionName: string }>("get_state");
    assert.equal(state.sessionName, expected);
    assert.deepEqual(rpc.transcript.slice(from).filter((frame) => frame.type === "session_info_changed")
      .map(({ name }) => name), [expected]);
    assert.deepEqual(entriesOnDisk(fixture.session).filter((entry) => entry.type === "session_info")
      .map((entry) => (entry as Entry & { name: string }).name), [expected]);
  });
}

await cliScenario("[#21651] RPC rename emits session_info_changed with the saved name", async (fixture) => {
  await batch6Rename(fixture, "hello world", "hello world");
});

await cliScenario("[#21694] RPC rename removes CR and LF from the saved name and event", async (fixture) => {
  await batch6Rename(fixture, "hello\nworld\r\nagain", "hello world again");
});

await cliScenario("[#21369] codemode read returns text and a showable image block", async (fixture) => {
  writeFileSync(join(fixture.root, "notes.txt"), "hello");
  writeFileSync(join(fixture.root, "pixel.png"), Buffer.from(tinyPng, "base64"));
  const result = await runScript(fixture,
    'text(await tools.read({ path: "notes.txt" }));\nconst shot = await tools.read({ path: "pixel.png" });\ntext(shot.note);\nimage(shot);',
    "codemode,read");
  const output = scriptOutput(result);
  const saved = output.split("\n").find((line) => line.startsWith("[Image saved to "));
  assert(saved);
  assertSavedPng(saved, fixture.root);
  assert.equal(output.replace(saved, "<saved>"),
    "==> text 1/2 <==\nhello\n==> text 2/2 <==\nRead image file pixel.png [image/png]\n<saved>\n<image>");
  assert.deepEqual(result.result.content.at(-1), { type: "image", data: tinyPng, mimeType: "image/png" });
});

await cliScenario("[#21040] explicitly passing the cwd's default session directory uses default storage", async (fixture) => {
  const implicit = await batch6SessionState(fixture, []);
  const directory = join(implicit.sessionFile, "..");
  const explicitFresh = await batch6SessionState(fixture, ["--session-dir", directory]);
  assert.equal(join(explicitFresh.sessionFile, ".."), directory);
  const other = join(fixture.root, "other");
  const stored = await batch6SeedSession(fixture, other, directory, "imported");
  const explicit = await batch6SessionState(fixture, ["--session-dir", directory, "--continue"]);
  assert.equal(join(explicit.sessionFile, ".."), directory);
  assert.equal(explicit.sessionFile, stored);
});

await cliScenario("[#21472] set_model saves the selected model and emits model_select to extensions", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  const events = join(fixture.root, "model-select.jsonl");
  extend(fixture, `
    import { appendFileSync } from "node:fs";
    export default pi => {
      pi.on("model_select", ({ previousModel, model, source }) => {
        appendFileSync(${JSON.stringify(events)}, JSON.stringify([previousModel?.id, model.id, source]) + "\\n");
      });
    };
  `);
  await withParityRpc(fixture, async (rpc) => {
    const before = await rpc.command<{ entries: Entry[] }>("get_entries");
    const state = await rpc.command<{ id: string }>("set_model", { provider: "cli-test", modelId: "second" });
    assert.equal(state.id, "second");
    assert.equal((await rpc.command<{ model: { id: string } }>("get_state")).model.id, "second");
    assert.deepEqual(readFileSync(events, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
      [["fixture", "second", "set"]]);
    const after = await rpc.command<{ entries: (Entry & { provider: string; modelId: string })[] }>("get_entries");
    assert.deepEqual(after.entries.slice(before.entries.length).filter((entry) => entry.type === "model_change")
      .map(({ provider, modelId }) => `${provider}/${modelId}`), ["cli-test/second"]);
    const settings = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8"));
    assert.equal(settings.defaultProvider, undefined);
    assert.equal(settings.defaultModel, undefined);
    await rpc.prompt("persist the selected model");
    const persisted = entriesOnDisk(fixture.session).filter((entry) => entry.type === "model_change")
      .map((entry) => (entry as Entry & { modelId: string }).modelId);
    assert.deepEqual(persisted, ["fixture", "second"]);
  });
});

await cliScenario("[#21473] RPC model and thinking defaults are saved only when requested", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  const settings = () => JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8"));
  await withParityRpc(fixture, async (rpc) => {
    const model = { provider: "cli-test", modelId: "second" };
    await rpc.command("set_model", model);
    assert.equal(settings().defaultProvider, undefined);
    assert.equal(settings().defaultModel, undefined);
    await rpc.command("set_thinking_level", { level: "low" });
    assert.equal(settings().defaultThinkingLevel, undefined);
    await rpc.command("set_model", { ...model, persist: true });
    assert.equal(settings().defaultProvider, "cli-test");
    assert.equal(settings().defaultModel, "second");
    await rpc.command("set_thinking_level", { level: "high", persist: true });
    assert.equal(settings().defaultThinkingLevel, "high");
  });
});

await cliScenario("[#21474] persisted thinking default retains the requested level after clamping", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    await rpc.command("set_thinking_level", { level: "max", persist: true });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "high");
    const settings = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8"));
    assert.equal(settings.defaultThinkingLevel, "max");
  });
});

await cliScenario("[#21508] prompt is rejected while a manual compaction request is in flight", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    await rpc.prompt("first");
    await rpc.prompt("second");
    const release = Promise.withResolvers<void>();
    fixture.hold = release.promise;
    fixture.reply = () => "manual compacted";
    const compaction = rpc.response("compact", { keepTail: 1 });
    try {
      await waitUntil(() => fixture.requests.length === 3, "manual compaction model request");
      const prompt = await rpc.response("prompt", { message: "third" });
      assert.equal(prompt.success, false);
      assert.equal(prompt.error, "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
    } finally {
      release.resolve();
      const response = await compaction;
      assert.equal(response.success, true, JSON.stringify(response));
    }
    assert.equal(fixture.requests.length, 3);
  });
});

await cliScenario("[#21509] RPC rejects a prompt without a selected model", async (fixture) => {
  writeFileSync(join(fixture.agentDir, "models.json"), "{}");
  const run = await runParityCliWithInput(fixture, ["--mode", "rpc", "--no-session"],
    '{"type":"prompt","id":"prompt","message":"hi"}\n');
  assert.equal(run.code, 0, run.stderr);
  const frames = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(frames.filter(({ type, id }) => type === "response" && id === "prompt"), [
    { id: "prompt", type: "response", command: "prompt", success: false, error: "No model selected." },
  ]);
  assert.equal(fixture.requests.length, 0);
});

await cliScenario("[#21510] RPC rejects a prompt when no key is configured for the selected model", async (fixture) => {
  const catalogPath = join(fixture.agentDir, "models.json");
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  delete catalog.providers["cli-test"].apiKey;
  writeFileSync(catalogPath, JSON.stringify(catalog));
  await withParityRpc(fixture, async (rpc) => {
    const { model } = await rpc.command<{ model: { provider: string; id: string } }>("get_state");
    assert.equal(model.id, "fixture");
    const response = await rpc.response("prompt", { message: "hi" });
    assert.equal(response.success, false);
    assert.equal(response.error, `No API key found for ${model.provider}.`);
    assert.equal(fixture.requests.length, 0);
  });
});

await cliScenario("[#20900] fresh RPC state reports the selected model and an idle empty session", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    const state = await rpc.command<{ model: { provider: string; id: string }; isStreaming: boolean; messageCount: number }>("get_state");
    assert.equal(state.model.provider, "cli-test");
    assert.equal(state.model.id, "fixture");
    assert.equal(state.isStreaming, false);
    assert.equal(state.messageCount, 0);
  });
});

await cliScenario("[#20902] manual RPC compaction persists one summary", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    await rpc.prompt("Say hello");
    fixture.reply = () => "hello conversation summary";
    const result = await rpc.command<{ summary: string; tokensBefore: number }>("compact", { keepTail: 1 });
    assert.equal(result.summary, "hello conversation summary");
    assert(result.tokensBefore > 0, JSON.stringify(result));
    const saved = entriesOnDisk(fixture.session).filter((entry) => entry.type === "compaction");
    assert.deepEqual(saved.map((entry) => (entry as Entry & { summary: string }).summary), [result.summary]);
  });
});

await cliScenario("[#20906] RPC state reports the explicitly set thinking level", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    await rpc.command("set_thinking_level", { level: "high" });
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "high");
  });
});

await cliScenario("[#20911] RPC new_session clears the previous conversation", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    const state = () => rpc.command<{ messageCount: number; sessionId: string }>("get_state");
    await rpc.prompt("Hello");
    const before = await state();
    assert(before.messageCount > 0);
    await rpc.command("new_session");
    const after = await state();
    assert.equal(after.messageCount, 0);
    assert.notEqual(after.sessionId, before.sessionId);
  });
});

await cliScenario("[#20913] last assistant text starts absent and updates after a reply", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    const lastText = () => rpc.command<{ text?: string }>("get_last_assistant_text");
    assert.equal((await lastText()).text, undefined);
    fixture.reply = () => "test123";
    await rpc.prompt("Reply with test123");
    assert.equal((await lastText()).text, "test123");
  });
});

await cliScenario("[#20915] RPC tree follows the entry chain and reports the same leaf", async (fixture) => {
  type Node = { entry: Entry; children: Node[] };
  await withParityRpc(fixture, async (rpc) => {
    await rpc.prompt("Reply with ok");
    const { entries, leafId } = await rpc.command<{ entries: Entry[]; leafId: string }>("get_entries");
    const tree = await rpc.command<{ tree: Node[]; leafId: string }>("get_tree");
    assert.equal(tree.leafId, leafId);
    assert.equal(tree.tree.length, 1);
    const chain: string[] = [];
    let nodes = tree.tree;
    while (nodes.length === 1) {
      chain.push(nodes[0].entry.id);
      nodes = nodes[0].children;
    }
    assert.equal(nodes.length, 0);
    assert.deepEqual(chain, entries.map((entry) => entry.id));
  });
});

await cliScenario("[#20917] setting the first session name updates RPC state and saves one session_info entry", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    const state = () => rpc.command<{ sessionName: string | null }>("get_state");
    assert.equal((await state()).sessionName, null);
    await rpc.prompt("Reply with ok");
    await rpc.command("set_session_name", { name: "my-test-session" });
    assert.equal((await state()).sessionName, "my-test-session");
    const saved = entriesOnDisk(fixture.session).filter((entry) => entry.type === "session_info");
    assert.deepEqual(saved.map((entry) => (entry as Entry & { name: string }).name), ["my-test-session"]);
  });
});

await cliScenario("[#20891] RPC clear_queue returns both drained queues and prevents another turn", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    const gate = Promise.withResolvers<void>();
    fixture.hold = gate.promise;
    try {
      assert.deepEqual(await rpc.command("prompt", { message: "Start" }), { disposition: "started" });
      await waitUntil(() => fixture.requests.length === 1, "initial provider request");
      for (const [streamingBehavior, message] of [["steer", "Change direction"], ["followUp", "Summarize when finished"]]) {
        assert.deepEqual(await rpc.command("prompt", { message, streamingBehavior }), { disposition: "queued" });
      }
      assert.deepEqual(await rpc.command("clear_queue"), {
        steering: ["Change direction"], followUp: ["Summarize when finished"],
      });
      assert.deepEqual(await rpc.command("clear_queue"), { steering: [], followUp: [] });
    } finally {
      gate.resolve();
    }
    await rpc.waitFor((frame) => frame.type === "agent_settled", "agent_settled");
    await rpc.finish();
    assert.equal(rpc.transcript.filter((frame) => frame.type === "agent_start").length, 1);
    assert.equal(fixture.requests.length, 1);
  });
});

await cliScenario("CLI rejects a non-session file and preserves its contents", async (fixture) => {
  const path = join(fixture.root, "not-a-session.log");
  const original = '{"type":"event","data":"not a session"}\n';
  writeFileSync(path, original);
  const run = await runParityCli(fixture, ["--session", path, "--print", ...modelArgs, "hi"]);
  assert.equal(run.code, 1, run.stderr);
  assert(run.stderr.includes(`Error: Session file is not a valid pi session: ${path}`), run.stderr);
  assert.doesNotMatch(run.stderr, /SessionManager\.open|^\s+at /m);
  assert.equal(readFileSync(path, "utf8"), original);
});

await cliScenario("plain help uses stdout when redirected", async (fixture) => {
  const run = await runParityCli(fixture, ["--help"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Usage:/);
  assert.equal(run.stderr, "");
  assert.equal(fixture.requests.length, 0);
});

await cliScenario("CLI saves a trimmed name before the selected session fails model validation", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => { await rpc.prompt("Seed the session"); });
  const run = await runParityCli(fixture, [
    "--session", fixture.session, "--name", "  CLI Named Session  ", "--model", "missing-model", "--print", "hi",
  ]);
  assert.equal(run.code, 1, run.stderr);
  const names = entriesOnDisk(fixture.session).filter((entry) => entry.type === "session_info")
    .map((entry) => (entry as Entry & { name: string }).name);
  assert.deepEqual(names, ["CLI Named Session"]);
  assert.equal(fixture.requests.length, 1);
});

async function runParityCliWithInputBounded(fixture: CliFixture, args: string[], input: string) {
  const child = spawnCli(fixture, args, { TMPDIR: fixture.root });
  const streams = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child.stdin.write(input);
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.race([
      Promise.all([
        child.exited,
        new Response(child.stdout.pipeThrough(new TransformStream(), { signal: streams.signal })).text(),
        new Response(child.stderr.pipeThrough(new TransformStream(), { signal: streams.signal })).text(),
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for mito RPC output and exit")), 25_000);
      }),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    try {
      await stopParityChild(child);
    } finally {
      streams.abort();
    }
  }
}

await cliScenario("RPC session switch writes the model fallback warning only to stderr", async (fixture) => {
  const saved = join(fixture.root, "old-session.jsonl");
  await withParityRpc(fixture, async (rpc) => { await rpc.prompt("Seed the session"); });
  const entries = entriesOnDisk(fixture.session).map((entry) => {
    if (entry.type === "model_change") {
      return { ...entry, provider: "gone", modelId: "missing-model" };
    }
    if (entry.type === "message" && entry.message?.role === "assistant") {
      return { ...entry, message: { ...entry.message, provider: "gone", model: "missing-model" } };
    }
    return entry;
  });
  writeFileSync(saved, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const input = JSON.stringify({ id: "switch", type: "switch_session", sessionPath: saved }) + "\n";
  const run = await runParityCliWithInputBounded(fixture, ["--mode", "rpc", ...modelArgs, "--no-session"], input);
  assert.equal(run.code, 0, run.stderr);
  const frames = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(frames.find((frame) => frame.id === "switch")?.success, true, run.stdout);
  assert.match(run.stderr, /Warning: Could not restore model gone\/missing-model\. Using cli-test\/fixture/);
  assert.doesNotMatch(run.stdout, /Could not restore model/);
});

await cliScenario("print mode reports provider failure and emits one quit shutdown", async (fixture) => {
  const marker = shutdownMarker(fixture);
  fixture.reply = () => Response.json({ error: { message: "provider failure" } }, { status: 400 });
  const run = await runParityCli(fixture, [...printArgs, "hello"]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /provider failure/);
  assert.equal(readFileSync(marker, "utf8"), "quit\n");
});

await cliScenario("[#21009] the custom CLI session ID is saved in the session header", async (fixture) => {
  const directory = join(fixture.root, "named-sessions");
  const id = "header-test-id";
  const session = await batch6SeedSession(fixture, fixture.root, directory, id);
  const [header] = entriesOnDisk(session);
  assert.equal(header.type, "session");
  assert.equal(header.id, id);
});

await cliScenario("[#21603] the last assistant text survives a subsequent provider error", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    fixture.reply = () => "Here is the answer.";
    await rpc.prompt("first question");
    const from = rpc.transcript.length;
    fixture.reply = () => Response.json({ error: { message: "invalid request" } }, { status: 400 });
    await rpc.prompt("second question");
    const error = await rpc.waitFor((frame) => {
      const message = frame.message as Frame | undefined;
      return frame.type === "message_end" && message?.role === "assistant" && message.stopReason === "error";
    }, "provider error", from);
    assert.match(String((error.message as Frame).errorMessage), /invalid request/);
    assert.equal((await rpc.command<{ text?: string }>("get_last_assistant_text")).text, "Here is the answer.");
  });
});

await cliScenario("[#21604] a successful assistant reply without text clears the last assistant text", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    fixture.reply = () => "Here is the answer.";
    await rpc.prompt("first question");
    const lastText = () => rpc.command<{ text?: string }>("get_last_assistant_text");
    assert.equal((await lastText()).text, "Here is the answer.");
    const from = rpc.transcript.length;
    fixture.reply = () => completion({}, "stop");
    await rpc.prompt("second question");
    const replies = rpc.transcript.slice(from).filter((frame) =>
      frame.type === "message_end" && (frame.message as Frame)?.role === "assistant");
    assert.deepEqual(replies.map((frame) => (frame.message as Frame).stopReason), ["stop"]);
    assert.equal((await lastText()).text, undefined);
  });
});

await cliScenario("CLI help does not create a session for a custom ID", async (fixture) => {
  const run = await runParityCli(fixture, ["--session-id", "read-only-help", "--help"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Usage:/);
  const sessions = join(fixture.agentDir, "sessions");
  const paths = existsSync(sessions) ? readdirSync(sessions, { recursive: true }) : [];
  assert(!paths.some((path) => path.endsWith(".jsonl")), JSON.stringify(paths));
});

await cliScenario("[#20992] a resumed request starts with the compaction summary before kept messages", async (fixture) => {
  await withParityRpc(fixture, async (rpc) => {
    fixture.reply = () => "response1";
    await rpc.prompt("first");
    fixture.reply = () => "response2";
    await rpc.prompt("second");
    fixture.reply = () => "Summary of the compacted conversation";
    const compaction = await rpc.command<{ summary: string }>("compact", { keepTail: 2 });
    assert.equal(compaction.summary, "Summary of the compacted conversation");
  });
  fixture.reply = () => "response3";
  const run = await runParityCli(fixture, ["--print", ...modelArgs, "--tools", "none", "--session", fixture.session, "third"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "response3");
  const { messages } = JSON.parse(fixture.requests.at(-1)!);
  const history = messages.filter((message: { role: string }) => message.role !== "system");
  assert.equal(history.length, 4, JSON.stringify(messages));
  assert.match(JSON.stringify(history[0].content), /Summary of the compacted conversation/);
  assert.deepEqual(history.slice(1), [
    { role: "user", content: "second" },
    { role: "assistant", content: "response2" },
    { role: "user", content: "third" },
  ]);
});

await cliScenario("[#21361] codemode emits only explicitly selected images, with a shared saved path", async (fixture) => {
  extend(fixture, `
    export default pi => {
      pi.registerTool({
        name: "screenshot", label: "Screenshot", description: "Capture an image",
        parameters: ${JSON.stringify(emptyParameters)},
        execute: async () => ({ content: [
          { type: "text", text: "captured" },
          { type: "image", data: ${JSON.stringify(tinyPng)}, mimeType: "image/png" },
        ] }),
      });
    };
  `);
  const result = await runScript(fixture, `
    text(await tools.screenshot({}));
    image("data:image/png;base64,${tinyPng}");
    image("data:image/png;base64,${tinyPng}");
    text("after");
  `, "codemode,screenshot");
  const lines = scriptOutput(result).split("\n");
  const path = lines[2];
  assertSavedPng(path, fixture.root);
  assert.deepEqual(lines, [
    "==> text 1/2 <==", "captured", path, "<image>", path, "<image>", "==> text 2/2 <==", "after",
  ]);
  const images = result.result.content.filter((block) => block.type === "image");
  assert.deepEqual(images, Array(2).fill({ type: "image", data: tinyPng, mimeType: "image/png" }));
});

// Batch 8: CLI operands, JSON deltas, RPC replacement, and compaction accounting.

async function withTimedRpc(fixture: CliFixture, test: (rpc: Rpc) => Promise<void>, tools = "none") {
  const env = { ...fixture.env, PI_OFFLINE: "1", TMPDIR: fixture.root };
  const rpc = new Rpc(bin, fixture.root, env, fixture.session, tools);
  let stopping: Promise<void> | undefined;
  const timer = setTimeout(() => {
    stopping = rpc.terminate();
    // Cleanup awaits this promise even when the deadline interrupts the test.
    void stopping.catch(() => {});
  }, 60_000);
  try {
    await test(rpc);
    assert.equal(stopping, undefined, "Timed out waiting for the RPC scenario");
  } finally {
    clearTimeout(timer);
    await (stopping ?? rpc.terminate());
  }
}

await cliScenario("-n persists the display name of the selected session", async (fixture) => {
  const run = await runParityCli(fixture, ["--print", ...modelArgs, "--session", fixture.session, "-n", "my-session", "hello"]);
  assert.equal(run.code, 0, run.stderr);
  const names = entriesOnDisk(fixture.session).filter((entry) => entry.type === "session_info");
  assert.deepEqual(names.map((entry) => (entry as Entry & { name: string }).name), ["my-session"]);
});

await cliScenario("--no-session keeps the prompt and response in memory", async (fixture) => {
  const run = await runParityCli(fixture, [...printArgs, "keep this in memory"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  assert.equal(fixture.requests.length, 1);
  assert.equal(existsSync(join(fixture.agentDir, "sessions")), false);
});

function flagCommand(fixture: CliFixture, type: "string" | "boolean") {
  const marker = join(fixture.root, "flag-value.json");
  extend(fixture, `
    import { writeFileSync } from "node:fs";
    export default pi => {
      pi.registerFlag("example", { type: ${JSON.stringify(type)} });
      pi.registerCommand("inspect-flag", {
        description: "Read the extension flag",
        handler: async args => {
          writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ value: pi.getFlag("example"), args }));
        },
      });
    };
  `);
  return marker;
}

await cliScenario("[#19134] a string extension flag consumes the following operand", async (fixture) => {
  const marker = flagCommand(fixture, "string");
  const run = await runParityCli(fixture, [...printArgs, "--example", "message", "/inspect-flag"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { value: "message", args: "" });
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#19135] a valueless extension flag reaches its command as true", async (fixture) => {
  const marker = flagCommand(fixture, "boolean");
  const run = await runParityCli(fixture, [...printArgs, "/inspect-flag", "--example"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { value: true, args: "" });
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#19136] a string extension flag accepts equals syntax", async (fixture) => {
  const marker = flagCommand(fixture, "string");
  const run = await runParityCli(fixture, [...printArgs, "--example=value", "/inspect-flag"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { value: "value", args: "" });
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#21686] an unknown RPC command preserves the request ID in its error", async (fixture) => {
  const run = await runParityCliWithInputBounded(fixture, ["--mode", "rpc", ...modelArgs, "--no-session"],
    '{"id":"test","type":"foobar"}\n');
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n").map((line) => JSON.parse(line)).filter((frame) => frame.type === "response"),
    [{ id: "test", type: "response", command: "foobar", success: false, error: "Unknown command: foobar" }]);
});

await cliScenario("[#20879] RPC clone creates a new session with the same transcript", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("clone this transcript");
    const before = await rpc.command<{ sessionId: string; sessionFile: string }>("get_state");
    const original = readFileSync(before.sessionFile, "utf8");
    const clone = await rpc.command<{ cancelled: boolean; sessionId: string; sessionFile: string }>("clone");
    assert.equal(clone.cancelled, false);
    assert.notEqual(clone.sessionId, before.sessionId);
    assert.notEqual(clone.sessionFile, before.sessionFile);
    assert.deepEqual(entriesOnDisk(clone.sessionFile).slice(1), entriesOnDisk(before.sessionFile).slice(1));
    assert.equal(readFileSync(before.sessionFile, "utf8"), original);
  });
});

type Batch8Stats = {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null };
};

await cliScenario("[#19023] RPC session stats report context usage alongside accumulated tokens", async (fixture) => {
  fixture.promptTokens = 197;
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("hello");
    const { tokens, contextUsage } = await rpc.command<Batch8Stats>("get_session_stats");
    assert.deepEqual(tokens, { input: 197, output: 3, cacheRead: 0, cacheWrite: 0, total: 200 });
    assert.deepEqual(contextUsage, { tokens: 200, contextWindow: 128_000, percent: (200 / 128_000) * 100 });
  });
});

async function compactWithUsage(fixture: CliFixture, rpc: Rpc) {
  fixture.promptTokens = 180;
  await rpc.prompt("first");
  fixture.promptTokens = 195;
  await rpc.prompt("second");
  fixture.promptTokens = 10;
  const result = await rpc.command<{ usage: Frame }>("compact", { keepTail: 2 });
  return result.usage;
}

await cliScenario("[#19024] RPC stats report unknown current context immediately after compaction", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await compactWithUsage(fixture, rpc);
    const { tokens, contextUsage } = await rpc.command<Batch8Stats>("get_session_stats");
    assert.equal(tokens.input, 180 + 195 + 10);
    assert.deepEqual(contextUsage, { tokens: null, contextWindow: 128_000, percent: null });
  });
});

await cliScenario("[#19025] RPC stats use post-compaction context usage while retaining historical totals", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await compactWithUsage(fixture, rpc);
    fixture.promptTokens = 22;
    await rpc.prompt("third");
    const { tokens, contextUsage } = await rpc.command<Batch8Stats>("get_session_stats");
    assert.equal(tokens.input, 180 + 195 + 10 + 22);
    assert.deepEqual(contextUsage, { tokens: 25, contextWindow: 128_000, percent: (25 / 128_000) * 100 });
  });
});

await cliScenario("[#19027] RPC session totals include the recorded manual-compaction usage", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const usage = await compactWithUsage(fixture, rpc);
    const expectedUsage = {
      input: 10, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 13,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    assert.deepEqual(usage, expectedUsage);
    const compacted = entriesOnDisk(fixture.session).filter((entry) => entry.type === "compaction");
    assert.deepEqual(compacted.map((entry) => (entry as Entry & { usage: Frame }).usage), [expectedUsage]);
    const stats = await rpc.command<Batch8Stats>("get_session_stats");
    assert.deepEqual(stats.tokens, { input: 385, output: 9, cacheRead: 0, cacheWrite: 0, total: 394 });
    assert.equal(stats.cost, 0);
  });
});

async function jsonTextRun(fixture: CliFixture, chunks: string[]) {
  fixture.reply = () => {
    const usage = { prompt_tokens: 25, completion_tokens: 3, total_tokens: 28 };
    const events = chunks.map((content) => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }));
    const end = {
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    };
    return new Response([...events, end].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const run = await runParityCli(fixture, ["--mode", "json", ...modelArgs, "--tools", "none", "--no-session", "respond"]);
  assert.equal(run.code, 0, run.stderr);
  const frames: Frame[] = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const updates = frames.filter((event) => event.type === "message_update");
  assert(updates.length > 0);
  for (const update of updates) {
    assert(!("message" in update));
    assert(!("partial" in (update.assistantMessageEvent as Frame)));
  }
  assert.equal(updates.map((update) => (update.assistantMessageEvent as Frame).delta ?? "").join(""), chunks.join(""));
  return updates;
}

await cliScenario("JSON delta-only updates grow linearly with streamed reply size", async (fixture) => {
  const measure = async (count: number) => {
    const updates = await jsonTextRun(fixture, Array(count).fill("x".repeat(100)));
    return updates.reduce((bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)), 0);
  };
  const small = await measure(20);
  const large = await measure(40);
  assert(large > small && large / small < 2.2, JSON.stringify({ small, large }));
});

await cliScenario("[#21586] resumed thinking clamps to the model without replacing the recorded higher level", async (fixture) => {
  addFixtureModels(fixture, { thinkingLevelMap: { xhigh: "xhigh" } });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.command("set_thinking_level", { level: "xhigh" });
    await rpc.prompt("before switching model capabilities");
  });
  addFixtureModels(fixture, { thinkingLevelMap: {} });
  await withTimedRpc(fixture, async (rpc) => {
    assert.equal((await rpc.command<{ thinkingLevel: string }>("get_state")).thinkingLevel, "high");
    await rpc.prompt("after switching model capabilities");
    const { entries } = await rpc.command<{ entries: Array<Entry & { thinkingLevel?: string }> }>("get_entries");
    assert.equal(entries.filter((entry) => entry.type === "thinking_level_change").at(-1)?.thinkingLevel, "xhigh");
  });
});

await cliScenario("--system-prompt supplies the provider system prompt", async (fixture) => {
  const run = await runParityCli(fixture, [...printArgs, "--system-prompt", "You are a helpful assistant", "hello"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(wireSystemPrompt(fixture), `You are a helpful assistant\n\n<cwd>\n${fixture.root}\n</cwd>`);
});

await cliScenario("--append-system-prompt retains the normal prompt and appends the given text", async (fixture) => {
  writeFileSync(join(fixture.agentDir, "SYSTEM.md"), "Fixture base instructions");
  const run = await runParityCli(fixture, [...printArgs, "--append-system-prompt", "Additional context", "hello"]);
  assert.equal(run.code, 0, run.stderr);
  const system = wireSystemPrompt(fixture);
  assert.equal(system, `Fixture base instructions\n\n<addendum>\nAdditional context\n</addendum>\n\n<cwd>\n${fixture.root}\n</cwd>`);
});

await cliScenario("the -xt shorthand excludes both named tools from the provider request", async (fixture) => {
  const run = await runParityCli(fixture, ["--print", ...modelArgs, "--no-session",
    "--tools", "read,bash,write", "-xt", "read,bash", "hello"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(wireTools(modelRequest(fixture)).map(({ name }) => name), ["write"]);
});

await cliScenario("[#21480] scoped model cycling enters the first or last scoped model from outside the scope", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" }, { id: "third" });
  for (const [models, commands, expected] of [
    ["second", [{ type: "cycle_model" }, { type: "cycle_model" }], ["second", null]],
    ["second,third", [
      { type: "cycle_model" }, { type: "set_model", provider: "cli-test", modelId: "fixture" },
      { type: "cycle_model", direction: "backward" },
    ], ["second", "third"]],
  ] as const) {
    const input = commands.map((command, index) => JSON.stringify({ ...command, id: String(index) })).join("\n") + "\n";
    const run = await runParityCliWithInputBounded(fixture, ["--mode", "rpc", ...modelArgs, "--no-session", "--models", models], input);
    assert.equal(run.code, 0, run.stderr);
    const results = run.stdout.trim().split("\n").map((line) => JSON.parse(line))
      .filter((frame) => frame.type === "response");
    assert.equal(results.length, commands.length);
    assert(results.every((frame) => frame.success), JSON.stringify(results));
    assert.deepEqual(results.filter((frame) => frame.command === "cycle_model").map((frame) => frame.data?.model.id ?? null), expected);
  }
});

await cliScenario("[#19069] --session resumes the explicit transcript through print mode", async (fixture) => {
  const args = ["--print", ...modelArgs, "--tools", "none", "--session", fixture.session];
  fixture.reply = () => "early answer";
  const first = await runParityCli(fixture, [...args, "early prompt"]);
  assert.equal(first.code, 0, first.stderr);
  fixture.reply = () => "later answer";
  const next = await runParityCli(fixture, [...args, "later prompt"]);
  assert.equal(next.code, 0, next.stderr);
  assert.equal(fixture.requests.length, 2);
  const resumed = modelRequest(fixture).messages.filter(({ role }) => role === "user" || role === "assistant");
  assert.deepEqual(resumed.map(({ content }) => content), ["early prompt", "early answer", "later prompt"]);
  assert.deepEqual(entriesOnDisk(fixture.session).filter((entry) => entry.type === "message"
    && (entry.message?.role === "user" || entry.message?.role === "assistant")).map((entry) => entry.message?.role),
    ["user", "assistant", "user", "assistant"]);
});

await cliScenario("[#21742] rejecting a prompt during manual compaction leaves the conversation and run events untouched", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("old user message");
    await rpc.prompt("keep this");
    const gate = Promise.withResolvers<void>();
    fixture.hold = gate.promise;
    fixture.reply = () => "manual compacted";
    const from = rpc.transcript.length;
    const compact = rpc.command<{ summary: string }>("compact", { keepTail: 1 });
    try {
      await waitUntil(() => fixture.requests.length === 3, "manual summary request");
      const response = await rpc.response("prompt", { message: "PROBE-7150" });
      assert.equal(response.success, false);
      assert.equal(response.data, undefined);
      assert.match(String(response.error), /compaction is in progress/);
    } finally {
      gate.resolve();
      assert.equal((await compact).summary, "manual compacted");
    }
    const entries = await rpc.command("get_entries");
    assert(!JSON.stringify(entries).includes("PROBE-7150"));
    assert(!readFileSync(fixture.session, "utf8").includes("PROBE-7150"));
    assert(!rpc.transcript.slice(from).some(({ type }) => type === "agent_start" || type === "agent_settled"));
    assert.equal(fixture.requests.length, 3);
  });
});

await cliScenario("[#19026] RPC session totals include branch-summary token usage and cost", async (fixture) => {
  const usage = {
    input: 10, output: 20, cacheRead: 30, cacheWrite: 40, totalTokens: 100,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
  };
  const timestamp = new Date().toISOString();
  writeFileSync(fixture.session, [
    { type: "session", version: 3, id: "branch-totals", timestamp, cwd: fixture.root },
    { type: "branch_summary", id: "summary", parentId: null, timestamp,
      fromId: "old-branch", summary: "summary", fromHook: false, usage },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  await withTimedRpc(fixture, async (rpc) => {
    const stats = await rpc.command<Batch8Stats>("get_session_stats");
    assert.deepEqual(stats.tokens, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 });
    assert.equal(stats.cost, 1);
  });
});

await cliScenario("[#19028] resumed cache-warming usage counts once without adding messages", async (fixture) => {
  const timestamp = new Date().toISOString();
  const usage = {
    input: 10, output: 0, cacheRead: 100, cacheWrite: 20, totalTokens: 130,
    cost: { input: 0.1, output: 0, cacheRead: 0.1, cacheWrite: 0.2, total: 0.4 },
  };
  writeFileSync(fixture.session, [
    { type: "session", version: 3, id: "cache-totals", timestamp, cwd: fixture.root },
    { type: "usage", id: "cache", parentId: null, timestamp, kind: "cache_warm",
      provider: "cli-test", model: "fixture", note: "extension override", usage },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  await withTimedRpc(fixture, async (rpc) => {
    const stats = () => rpc.command<Batch8Stats & { totalMessages: number; usageBreakdown: Frame[] }>("get_session_stats");
    const first = await stats();
    assert.deepEqual(first.tokens, { input: 10, output: 0, cacheRead: 100, cacheWrite: 20, total: 130 });
    assert.equal(first.cost, 0.4);
    assert.equal(first.totalMessages, 0);
    assert.deepEqual(first.usageBreakdown, [{ key: "cli-test/fixture", cost: 0.4, tokens: 130 }]);
    const { messages } = await rpc.command<{ messages: Frame[] }>("get_messages");
    assert.deepEqual(messages, []);
    const { entries } = await rpc.command<{ entries: Frame[] }>("get_entries");
    assert.deepEqual(entries.filter(({ type }) => type === "usage").map(({ kind, note }) => [kind, note]),
      [["cache_warm", "extension override"]]);
    assert.deepEqual(await stats(), first);
  });
});

await cliScenario("[#19075] --models ignores blank entries when resolving the model scope", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  const input = '{"id":"forward","type":"cycle_model"}\n{"id":"wrap","type":"cycle_model"}\n';
  const run = await runParityCliWithInputBounded(fixture, ["--mode", "rpc", ...modelArgs,
    "--no-session", "--models", "fixture, ,second,"], input);
  assert.equal(run.code, 0, run.stderr);
  const results = run.stdout.trim().split("\n").map((line) => JSON.parse(line)).filter((frame) => frame.type === "response");
  assert.equal(results.length, 2);
  assert(results.every((frame) => frame.success), JSON.stringify(results));
  assert.deepEqual(results.map((frame) => frame.data.model.id), ["second", "fixture"]);
});


// Batch 9: option effects, session lifecycle, and live model requests.

async function batch9Cli(
  fixture: CliFixture,
  args: string[],
  input = "",
  env: Record<string, string> = {},
) {
  const child = Bun.spawn([bin, ...args], {
    cwd: fixture.root,
    env: { ...fixture.env, TMPDIR: fixture.root, PI_OFFLINE: "1", ...env },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const streams = new AbortController();
  const read = (stream: ReadableStream<Uint8Array>) =>
    new Response(stream.pipeThrough(new TransformStream(), { signal: streams.signal })).text();
  const output = Promise.all([child.exited, read(child.stdout), read(child.stderr)]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (input) child.stdin.write(input);
    child.stdin.end();
    const [code, stdout, stderr] = await Promise.race([
      output,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for Mito CLI")), 25_000);
      }),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    try {
      await stopParityChild(child);
    } finally {
      streams.abort();
      await output.catch(() => {});
    }
  }
}

async function batch9Print(fixture: CliFixture, flags: string[], message = "hello") {
  const run = await batch9Cli(fixture, ["--print", ...modelArgs, "--no-session", ...flags, message]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  return wireTools(modelRequest(fixture)).map(({ name }) => name).sort();
}

async function batch9Version(fixture: CliFixture, flag: string) {
  const run = await batch9Cli(fixture, [flag]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout.trim(), /^mito \d+\.\d+\.\d+ \(pi 1\.12\.0 compat\)$/);
  assert.equal(run.stderr, "");
  assert.deepEqual(fixture.requests, []);
}

await cliScenario("[#19050] Batch 9 --version prints the CLI version", async (fixture) => {
  await batch9Version(fixture, "--version");
});

await cliScenario("[#19051] Batch 9 -v prints the CLI version", async (fixture) => {
  await batch9Version(fixture, "-v");
});

async function batch9Help(fixture: CliFixture, flag: string) {
  const run = await batch9Cli(fixture, [flag]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Usage:[\s\S]*--provider[\s\S]*--model/);
  assert.equal(run.stderr, "");
  assert.deepEqual(fixture.requests, []);
}

await cliScenario("[#19053] Batch 9 --help exits after printing available options", async (fixture) => {
  await batch9Help(fixture, "--help");
});

await cliScenario("[#19054] Batch 9 -h exits after printing available options", async (fixture) => {
  await batch9Help(fixture, "-h");
});

await cliScenario("Batch 9 -p prints the reply and exits", async (fixture) => {
  const run = await batch9Cli(fixture, ["-p", ...modelArgs, "--no-session", "Say hi."]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  assert.deepEqual(fixture.requests.map(userText), [["Say hi."]]);
});

await cliScenario("Batch 9 --continue sends the latest saved transcript on the next turn", async (fixture) => {
  const seed = await batch9Cli(fixture, ["--print", ...modelArgs, "previous turn"]);
  assert.equal(seed.code, 0, seed.stderr);
  const run = await batch9Cli(fixture, ["--print", "--continue", "next turn"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(fixture.requests.map(userText), [["previous turn"], ["previous turn", "next turn"]]);
  assert.deepEqual(modelRequest(fixture).messages.filter(({ role }) => role === "assistant"),
    [{ role: "assistant", content: "loopback reply" }]);
});

await cliScenario("[#19063] Batch 9 --provider resolves a model ID shared by two providers", async (fixture) => {
  const path = join(fixture.agentDir, "models.json");
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  catalog.providers.decoy = { ...catalog.providers["cli-test"], apiKey: "decoy-key" };
  writeFileSync(path, JSON.stringify(catalog));
  await batch9Print(fixture, []);
  assert.equal(fixture.requestHeaders[0].get("authorization"), "Bearer loopback-key");
  const run = await batch9Cli(fixture, ["-p", "--provider", "decoy", "--model", "fixture", "--no-session", "other"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(fixture.requestHeaders[1].get("authorization"), "Bearer decoy-key");
});

await cliScenario("[#19064] Batch 9 --model selects the explicit model over the configured default", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "explicit" });
  updateSettings(fixture, { defaultProvider: "cli-test", defaultModel: "fixture" });
  const run = await batch9Cli(fixture, ["-p", "--provider", "cli-test", "--model", "explicit", "--no-session", "choose"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(fixture.requests[0]).model, "explicit");
});

await cliScenario("[#19071] Batch 9 --fork continues a source transcript under a fresh ID", async (fixture) => {
  const original = await batch9Cli(fixture, ["-p", ...modelArgs, "--session-id", "1234abcd", "source"]);
  assert.equal(original.code, 0, original.stderr);
  const run = await batch9Cli(fixture, ["-p", ...modelArgs, "--fork", "1234abcd", "--session-id", "forked", "child"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(fixture.requests.map(userText), [["source"], ["source", "child"]]);
  const sessions = readdirSync(join(fixture.agentDir, "sessions"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".jsonl"));
  assert.equal(sessions.length, 2);
  const transcripts = sessions.map((file) => entriesOnDisk(join(fixture.agentDir, "sessions", file)));
  assert.deepEqual(transcripts.map(([header]) => header.id).sort(), ["1234abcd", "forked"]);
  assert.equal(transcripts.find(([header]) => header.id === "1234abcd")!
    .filter(({ message }) => message?.role === "user").length, 1);
});

async function batch9Responses<T>(fixture: CliFixture, flags: string[], commands: Frame[]) {
  const input = commands.map((command, id) => JSON.stringify({ ...command, id: String(id) }) + "\n").join("");
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, ...flags], input);
  assert.equal(run.code, 0, run.stderr);
  const responses: ResponseFrame<T>[] = run.stdout.trim().split("\n").map((line) => JSON.parse(line))
    .filter(({ type }) => type === "response");
  assert.deepEqual(responses.map(({ id, command }) => [id, command]),
    commands.map(({ type }, id) => [String(id), type]));
  return responses;
}

await cliScenario("[#19074] Batch 9 --models cycles through the comma-separated scope in order", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" }, { id: "third" }, { id: "outside" });
  const commands = Array.from({ length: 3 }, () => ({ type: "cycle_model" }));
  const replies = await batch9Responses<{ model: { id: string } }>(fixture, ["--no-session", "--models", "fixture,third,second"], commands);
  assert(replies.every(({ success }) => success), JSON.stringify(replies));
  assert.deepEqual(replies.map(({ data }) => data.model.id), ["third", "second", "fixture"]);
});

await cliScenario("Batch 9 invalid and empty output modes are rejected", async (fixture) => {
  for (const mode of ["yaml", ""]) {
    const run = await batch9Cli(fixture, ["--mode", mode, "--version"]);
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /invalid.*--mode|invalid mode/i);
    assert.match(run.stderr, /text.*json.*rpc/);
    assert.equal(run.stdout, "");
  }
});

await cliScenario("Batch 9 --mode reports a missing value before another option", async (fixture) => {
  const run = await batch9Cli(fixture, ["--mode", "--version"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /(?:--mode requires|missing value.*--mode)/i);
  assert.doesNotMatch(run.stderr, /invalid.*--version/i);
  assert.equal(run.stdout, "");
});

function batch9SessionNames(fixture: CliFixture) {
  return entriesOnDisk(fixture.session).filter(({ type }) => type === "session_info")
    .map((entry) => (entry as Entry & { name: string }).name);
}

await cliScenario("[#19081] Batch 9 --name persists the supplied display name", async (fixture) => {
  const run = await batch9Cli(fixture, ["-p", ...modelArgs, "--session", fixture.session, "--name", "my-session", "hello"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(batch9SessionNames(fixture), ["my-session"]);
  assert.deepEqual(fixture.requests.map(userText), [["hello"]]);
});

await cliScenario("[#19086] Batch 9 naming, printing, model selection, and a positional message work together", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  const run = await batch9Cli(fixture,
    ["--name", "named-run", "--print", "--provider", "cli-test", "--model", "second", "--session", fixture.session, "hello"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  assert.deepEqual(batch9SessionNames(fixture), ["named-run"]);
  assert.equal(JSON.parse(fixture.requests[0]).model, "second");
  assert.deepEqual(fixture.requests.map(userText), [["hello"]]);
});

await cliScenario("[#19088] Batch 9 the custom session ID works for non-persisting commands", async (fixture) => {
  const args = ["--session-id", "ephemeral-id"];
  const help = await batch9Cli(fixture, [...args, "--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);
  const models = await batch9Cli(fixture, [...args, "--list-models"]);
  assert.equal(models.code, 0, models.stderr);
  assert.match(models.stdout, /cli-test\s+fixture/);
  const [state] = await batch9Responses<{ sessionId: string }>(fixture, [...args, "--no-session"], [{ type: "get_state" }]);
  assert.equal(state.success, true, JSON.stringify(state));
  assert.equal(state.data.sessionId, "ephemeral-id");
  assert.equal(existsSync(join(fixture.agentDir, "sessions")), false);
});

await cliScenario("[#19090] Batch 9 -e loads a command from the explicit extension path", async (fixture) => {
  const path = join(fixture.root, "explicit.ts");
  const marker = join(fixture.root, "command-args");
  writeFileSync(path, `
    import { writeFileSync } from "node:fs";
    export default pi => pi.registerCommand("explicit-test", {
      handler: async args => writeFileSync(${JSON.stringify(marker)}, args),
    });
  `);
  const run = await batch9Cli(fixture, [...printArgs, "-e", "./explicit.ts", "/explicit-test argument"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(readFileSync(marker, "utf8"), "argument");
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#19094] Batch 9 --no-mcp prevents configured MCP discovery", async (fixture) => {
  await withDocs(fixture, { exposure: "direct" }, async ({ methods }) => {
    const tools = await batch9Print(fixture, ["--no-mcp", "--tools", "read"]);
    assert.deepEqual(tools, ["read"]);
    assert.deepEqual(methods, []);
    assert((await batch9Print(fixture, ["--no-builtin-tools"])).includes(searchTool));
    assert(methods.includes("initialize"));
  });
});

await cliScenario("Batch 9 --no-prompt-templates suppresses auto-discovered templates", async (fixture) => {
  const directory = join(fixture.agentDir, "prompts");
  mkdirSync(directory);
  writeFileSync(join(directory, "compose.md"), "Expand this template with $1.");
  const message = "/compose argument";
  await batch9Print(fixture, ["--no-prompt-templates"], message);
  await batch9Print(fixture, [], message);
  assert.deepEqual(fixture.requests.map(userText), [[message], ["Expand this template with argument."]]);
});

await cliScenario("[#19106] Batch 9 --no-context-files keeps repository instructions out of the prompt", async (fixture) => {
  writeFileSync(join(fixture.root, "AGENTS.md"), "BATCH9_CONTEXT_FIXTURE");
  await batch9Print(fixture, ["--approve", "--no-context-files"]);
  await batch9Print(fixture, ["--approve"]);
  assert.doesNotMatch(wireSystemPrompt(fixture, 0), /BATCH9_CONTEXT_FIXTURE/);
  assert.match(wireSystemPrompt(fixture, 1), /BATCH9_CONTEXT_FIXTURE/);
});

async function batch9Trust(fixture: CliFixture, flag: string, approved: boolean) {
  const directory = join(fixture.root, ".pi");
  mkdirSync(directory);
  writeFileSync(join(directory, "settings.json"), JSON.stringify({ defaultTools: ["read"] }));
  const trustBeforeOverride = !approved;
  writeFileSync(join(fixture.agentDir, "trust.json"), JSON.stringify({ [fixture.root]: trustBeforeOverride }));
  const defaults = await batch9Print(fixture, []);
  const overridden = await batch9Print(fixture, [flag]);
  const trusted = approved ? overridden : defaults;
  const untrusted = approved ? defaults : overridden;
  assert.deepEqual(trusted, ["read"]);
  assert(untrusted.includes("bash"), JSON.stringify(untrusted));
}

await cliScenario("[#19108] Batch 9 --approve enables project tool settings", async (fixture) => {
  await batch9Trust(fixture, "--approve", true);
});

await cliScenario("[#19109] Batch 9 -a enables project tool settings", async (fixture) => {
  await batch9Trust(fixture, "-a", true);
});

await cliScenario("[#19110] Batch 9 --no-approve suppresses project tool settings", async (fixture) => {
  await batch9Trust(fixture, "--no-approve", false);
});

await cliScenario("[#19111] Batch 9 -na suppresses project tool settings", async (fixture) => {
  await batch9Trust(fixture, "-na", false);
});

await cliScenario("[#19116] Batch 9 --tui-mode requires an operand", async (fixture) => {
  const run = await batch9Cli(fixture, ["--tui-mode"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /(?:--tui-mode requires|missing value.*--tui-mode)/i);
});

await cliScenario("[#19117] Batch 9 the old --ui-mode spelling remains available as an extension flag", async (fixture) => {
  const marker = join(fixture.root, "old-mode");
  extend(fixture, `
    import { writeFileSync } from "node:fs";
    export default pi => {
      pi.registerFlag("ui-mode", { type: "string" });
      pi.registerCommand("inspect-mode", {
        handler: async () => writeFileSync(${JSON.stringify(marker)}, pi.getFlag("ui-mode")),
      });
    };
  `);
  const run = await batch9Cli(fixture, [...printArgs, "--ui-mode", "fullscreen", "/inspect-mode"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(readFileSync(marker, "utf8"), "fullscreen");
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("Batch 9 --no-tools removes tools from the provider request", async (fixture) => {
  assert((await batch9Print(fixture, [])).includes("read"));
  assert.deepEqual(await batch9Print(fixture, ["--no-tools"]), []);
});

await cliScenario("[#19119] Batch 9 -nt removes tools from the provider request", async (fixture) => {
  assert((await batch9Print(fixture, [])).includes("read"));
  assert.deepEqual(await batch9Print(fixture, ["-nt"]), []);
});

async function batch9BuiltinTools(fixture: CliFixture, flag: string) {
  registerAllowlistTools(fixture);
  const defaults = await batch9Print(fixture, []);
  assert(defaults.includes("read"));
  assert(defaults.includes("dynamic_tool"));
  assert.deepEqual(await batch9Print(fixture, [flag]), ["dynamic_tool"]);
}

await cliScenario("[#19120] Batch 9 --no-builtin-tools preserves extension tools", async (fixture) => {
  await batch9BuiltinTools(fixture, "--no-builtin-tools");
});

await cliScenario("[#19121] Batch 9 -nbt preserves extension tools", async (fixture) => {
  await batch9BuiltinTools(fixture, "-nbt");
});

await cliScenario("[#19122] Batch 9 --tools selects the exact built-in list", async (fixture) => {
  assert.deepEqual(await batch9Print(fixture, ["--tools", "read,bash"]), ["bash", "read"]);
});

await cliScenario("Batch 9 -t selects the exact built-in list", async (fixture) => {
  assert.deepEqual(await batch9Print(fixture, ["-t", "read,bash"]), ["bash", "read"]);
});

await cliScenario("Batch 9 tool modifiers add and remove named tools without replacing the list", async (fixture) => {
  updateSettings(fixture, { defaultTools: ["read", "write"] });
  assert.deepEqual(await batch9Print(fixture, ["-t", "+codemode,-write"]), ["codemode", "read"]);
});

await cliScenario("[#19127] Batch 9 --exclude-tools removes both requested names", async (fixture) => {
  updateSettings(fixture, { defaultTools: ["read", "bash", "write"] });
  assert.deepEqual(await batch9Print(fixture, ["--exclude-tools", "read,bash"]), ["write"]);
});

await cliScenario("[#19129] Batch 9 an explicit tool list overrides --no-tools", async (fixture) => {
  assert.deepEqual(await batch9Print(fixture, ["--no-tools", "--tools", "read,bash"]), ["bash", "read"]);
});

await cliScenario("[#19130] Batch 9 --no-builtin-tools overrides built-ins in the explicit tool list", async (fixture) => {
  assert.deepEqual(await batch9Print(fixture, ["--no-builtin-tools", "--tools", "read,bash"]), []);
});

await cliScenario("[#19133] Batch 9 mixed file operands and prompt include the text and image", async (fixture) => {
  addFixtureModels(fixture, { input: ["text", "image"] });
  writeFileSync(join(fixture.root, "file.txt"), "BATCH9_ATTACHMENT");
  writeFileSync(join(fixture.root, "image.png"), Buffer.from(tinyPng, "base64"));
  const run = await batch9Cli(fixture, [...printArgs, "@file.txt", "explain this", "@image.png"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(fixture.requests.length, 1);
  const user = modelRequest(fixture).messages.find(({ role }) => role === "user");
  assert(Array.isArray(user?.content), JSON.stringify(user));
  const text = user.content.filter(({ type }) => type === "text").map(({ text }) => text).join("");
  assert.match(text, /BATCH9_ATTACHMENT[\s\S]*explain this/);
  assert.deepEqual(user.content.filter(({ type }) => type === "image_url"),
    [{ type: "image_url", image_url: { url: "data:image/png;base64," + tinyPng } }]);
});

await cliScenario("[#19137] Batch 9 provider, model, printing, thinking, file, and prompt options compose", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "explicit", compat: { supportsReasoningEffort: true } });
  writeFileSync(join(fixture.root, "prompt.md"), "BATCH9_MARKDOWN");
  const run = await batch9Cli(fixture, ["--provider", "cli-test", "--model", "explicit", "--print",
    "--thinking", "high", "--no-session", "@prompt.md", "Do the task"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  const request = JSON.parse(fixture.requests[0]);
  assert.equal(request.model, "explicit");
  assert.equal(request.reasoning_effort, "high");
  assert.match(userText(fixture.requests[0])[0], /BATCH9_MARKDOWN[\s\S]*Do the task/);
});

async function batch9Tui(fixture: CliFixture, args: string[], test: (terminal: {
  write: (input: string) => void;
  waitFor: (token: string) => Promise<void>;
  output: () => string;
}) => Promise<void>) {
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([bin, ...modelArgs, "--offline", ...args], {
    cwd: fixture.root,
    env: { ...fixture.env, TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "", TMPDIR: fixture.root },
    terminal: {
      cols: 120, rows: 30,
      data(_, bytes) { output += decoder.decode(bytes, { stream: true }); },
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        const terminal = {
          write: (input: string) => { child.terminal!.write(input); },
          async waitFor(token: string) {
            await waitUntil(() => output.includes(token) || child.exitCode !== null, token);
            assert(output.includes(token), JSON.stringify(output.slice(-3000)));
          },
          output: () => output,
        };
        await terminal.waitFor("\x1b[?2004h");
        await test(terminal);
        terminal.write("\x04");
        assert.equal(await child.exited, 0, output.slice(-3000));
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for Mito terminal")), 28_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    try {
      await stopParityChild(child);
    } finally {
      child.terminal?.close();
    }
  }
}

async function batch9ResumePicker(fixture: CliFixture, flag: string) {
  const seed = await batch9Cli(fixture, ["-p", ...modelArgs, "--name", "BATCH9_RESUME_PICKER", "previous message"]);
  assert.equal(seed.code, 0, seed.stderr);
  await batch9Tui(fixture, [flag], async (terminal) => {
    await terminal.waitFor("BATCH9_RESUME_PICKER");
    terminal.write("\r");
    await terminal.waitFor("previous message");
  });
  assert.equal(fixture.requests.length, 1);
}

await cliScenario("[#19061] Batch 9 --resume opens the picker and restores the selected transcript", async (fixture) => {
  await batch9ResumePicker(fixture, "--resume");
});

await cliScenario("[#19062] Batch 9 -r opens the picker and restores the selected transcript", async (fixture) => {
  await batch9ResumePicker(fixture, "-r");
});

function batch9Theme(path: string, name: string, color: string) {
  writeFileSync(path, JSON.stringify({ name, colors: { userMessageBg: color, accent: color } }));
  return path;
}

await cliScenario("[#19099] Batch 9 --theme makes an explicit theme selectable", async (fixture) => {
  const path = batch9Theme(join(fixture.root, "explicit.json"), "explicit-b9", "#112233");
  await batch9Tui(fixture, ["--no-session", "--theme", path], async (terminal) => {
    terminal.write("/theme explicit-b9\r");
    await terminal.waitFor("Theme set to explicit-b9");
  });
});

await cliScenario("[#19100] Batch 9 repeated --theme options load both themes", async (fixture) => {
  const dark = batch9Theme(join(fixture.root, "dark.json"), "dark-b9", "#112233");
  const light = batch9Theme(join(fixture.root, "light.json"), "light-b9", "#DDEEFF");
  await batch9Tui(fixture, ["--no-session", "--theme", dark, "--theme", light], async (terminal) => {
    for (const name of ["dark-b9", "light-b9"]) {
      terminal.write(`/theme ${name}\r`);
      await terminal.waitFor(`Theme set to ${name}`);
    }
  });
});

await cliScenario("[#19101] Batch 9 --use-theme applies the named theme at startup", async (fixture) => {
  const path = batch9Theme(join(fixture.root, "explicit.json"), "selected-b9", "#112233");
  await batch9Tui(fixture, ["--no-session", "--theme", path, "--use-theme", "selected-b9"], async (terminal) => {
    terminal.write("paint my message\r");
    await terminal.waitFor("loopback reply");
    assert.match(terminal.output(), /(?:38|48);2;17;34;51/);
  });
});

await cliScenario("[#19105] Batch 9 --no-themes suppresses auto-discovery but keeps the explicit theme", async (fixture) => {
  const directory = join(fixture.agentDir, "themes");
  mkdirSync(directory);
  batch9Theme(join(directory, "automatic.json"), "automatic-b9", "#112233");
  const explicit = batch9Theme(join(fixture.root, "explicit.json"), "explicit-b9", "#112233");
  await batch9Tui(fixture, ["--no-session", "--no-themes", "--theme", explicit], async (terminal) => {
    terminal.write("/theme explicit-b9\r");
    await terminal.waitFor("Theme set to explicit-b9");
    terminal.write("/theme automatic-b9\r");
    await terminal.waitFor("Theme set to dark");
    assert.doesNotMatch(terminal.output(), /Theme set to automatic-b9/);
  });
});

await cliScenario("[#19114] Batch 9 --tui-mode selects regular and fullscreen terminal layouts", async (fixture) => {
  for (const mode of ["regular", "fullscreen"]) {
    await batch9Tui(fixture, ["--no-session", "--tui-mode", mode], async (terminal) => {
      terminal.write(`test ${mode}\r`);
      await terminal.waitFor("loopback reply");
      assert.equal(terminal.output().includes("\x1b[?1049h"), mode === "fullscreen");
    });
  }
});

await cliScenario("[#19021] Batch 9 reload shuts down then starts the extension session", async (fixture) => {
  const path = join(fixture.root, "reload-events.jsonl");
  writeFileSync(path, "");
  extend(fixture, `
    import { appendFileSync } from "node:fs";
    export default pi => {
      for (const type of ["session_shutdown", "session_start"]) {
        pi.on(type, event => {
          appendFileSync(${JSON.stringify(path)}, JSON.stringify(event) + "\\n");
        });
      }
    };
  `);
  const events = () => readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await batch9Tui(fixture, ["--no-session"], async (terminal) => {
    await waitUntil(() => events().length >= 1, "startup lifecycle");
    terminal.write("/reload\r");
    await waitUntil(() => events().length >= 3, "reload lifecycle");
    assert.deepEqual(events(), [
      { type: "session_start", reason: "startup" },
      { type: "session_shutdown", reason: "reload" },
      { type: "session_start", reason: "reload" },
    ]);
  });
});

await cliScenario("[#21741] Batch 9 token-limited compaction output is rejected without writing a summary", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("first");
    await rpc.prompt("second");
    fixture.reply = () => completion({ content: "partial summary" }, "length");
    const response = await rpc.response("compact", { keepTail: 1 });
    assert.equal(response.success, false);
    assert.match(String(response.error), /token cap|token limit|truncated/i);
    assert.equal(entriesOnDisk(fixture.session).filter(({ type }) => type === "compaction").length, 0);
    assert.equal(fixture.requests.length, 3);
  });
});

await cliScenario("Batch 9 the configured agent directory is used without an override", async (fixture) => {
  const supplied = join(fixture.root, "configured-agent");
  renameSync(fixture.agentDir, supplied);
  const run = await batch9Cli(fixture, ["-p", ...modelArgs, "--session-id", "in-configured-dir", "hello"],
    "", { PI_CODING_AGENT_DIR: supplied });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  assert.equal(existsSync(fixture.agentDir), false);
  const sessions = readdirSync(join(supplied, "sessions"), { recursive: true, encoding: "utf8" });
  assert.equal(sessions.filter((file) => file.endsWith("_in-configured-dir.jsonl")).length, 1);
});

await cliScenario("[#19493] Batch 9 reopening a transcript with no loadout restores the default tools", async (fixture) => {
  const seed = await batch9Cli(fixture, ["-p", ...modelArgs, "--tools", "none", "--session", fixture.session, "hi"]);
  assert.equal(seed.code, 0, seed.stderr);
  assert(!entriesOnDisk(fixture.session).some(({ type }) => type === "tool_loadout"));
  extend(fixture, `
    export default pi => pi.registerTool({
      name: "active_tool", label: "Active Tool", description: "Active tool",
      parameters: ${JSON.stringify(emptyParameters)},
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
  `);
  const defaults = await batch9Print(fixture, ["--no-mcp"], "fresh");
  const builtins = ["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"];
  assert.deepEqual(defaults.filter((name) => builtins.includes(name) || name === "active_tool"),
    ["active_tool", "bash", "edit", "read", "write"]);
  const run = await batch9Cli(fixture, ["-p", ...modelArgs, "--no-mcp", "--session", fixture.session, "again"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(wireTools(modelRequest(fixture)).map(({ name }) => name).sort(), defaults);
  assert.deepEqual(fixture.requests.map(userText), [["hi"], ["fresh"], ["hi", "again"]]);
});

async function batch9Attachment(fixture: CliFixture, file: string) {
  const run = await batch9Cli(fixture, [...printArgs, "@" + file, "describe"]);
  assert.equal(run.code, 0, run.stderr);
  const { messages } = JSON.parse(fixture.requests.at(-1)!);
  const user = messages.find(({ role }: { role: string }) => role === "user");
  assert(user, JSON.stringify(messages));
  return typeof user.content === "string" ? [{ type: "text", text: user.content }] : user.content;
}

await cliScenario("[#19243] Batch 9 image blocking defaults off when sending an attachment", async (fixture) => {
  addFixtureModels(fixture, { input: ["text", "image"] });
  writeFileSync(join(fixture.root, "sample.png"), Buffer.from(tinyPng, "base64"));
  const content = await batch9Attachment(fixture, "sample.png");
  assert.deepEqual(content.filter(({ type }: Frame) => type === "image_url"),
    [{ type: "image_url", image_url: { url: "data:image/png;base64," + tinyPng } }]);
});

await cliScenario("[#19247] Batch 9 the read tool returns a PNG content block", async (fixture) => {
  addFixtureModels(fixture, { input: ["text", "image"] });
  writeFileSync(join(fixture.root, "sample.png"), Buffer.from(tinyPng, "base64"));
  mockTurns(fixture, { name: "read", args: { path: "sample.png" } }, "done");
  const run = await batch9Cli(fixture, ["--mode", "json", ...modelArgs, "--no-session", "--tools", "read", "inspect"]);
  assert.equal(run.code, 0, run.stderr);
  const frames = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const result = frames.find((event) => event.type === "tool_execution_end" && event.toolName === "read");
  assert.equal(result?.isError, false);
  assert.deepEqual(result.result.content.filter(({ type }: Frame) => type === "image"),
    [{ type: "image", data: tinyPng, mimeType: "image/png" }]);
  assert.equal(fixture.requests.length, 2);
  assert.match(result.result.content[0].text, /sample\.png.*image\/png/);
});

await cliScenario("[#19248] Batch 9 the read tool returns text without an image block", async (fixture) => {
  writeFileSync(join(fixture.root, "sample.txt"), "Hello, world!");
  mockTurns(fixture, { name: "read", args: { path: "sample.txt" } }, "done");
  const run = await batch9Cli(fixture, ["--mode", "json", ...modelArgs, "--no-session", "--tools", "read", "inspect"]);
  assert.equal(run.code, 0, run.stderr);
  const frames = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const result = frames.find((event) => event.type === "tool_execution_end" && event.toolName === "read");
  assert.equal(result?.isError, false);
  assert.deepEqual(result.result.content, [{ type: "text", text: "Hello, world!" }]);
});

await cliScenario("[#19251] Batch 9 CLI file expansion handles text without an image attachment", async (fixture) => {
  addFixtureModels(fixture, { input: ["text", "image"] });
  writeFileSync(join(fixture.root, "sample.txt"), "Hello, world!");
  const content = await batch9Attachment(fixture, "sample.txt");
  assert(content.every(({ type }: Frame) => type === "text"));
  assert.match(JSON.stringify(content), /Hello, world!/);
});

await cliScenario("[#21307] Batch 9 an idle bash command is already persisted when RPC returns", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const command = "printf hi";
    const result = await rpc.command<{ output: string; cancelled: boolean; exitCode: number }>("bash", { command });
    assert.equal(result.output, "hi");
    assert.equal(result.cancelled, false);
    assert.equal(result.exitCode, 0);
    const message = entriesOnDisk(fixture.session).at(-1)?.message;
    assert.equal(message?.role, "bashExecution");
    assert.equal(message.output, "hi");
    assert.deepEqual(fixture.requests, []);
  });
});

await cliScenario("[#21308] Batch 9 streaming bash results are deferred and become model context before the next turn", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const gate = Promise.withResolvers<void>();
    fixture.hold = gate.promise;
    try {
      await rpc.command("prompt", { message: "start" });
      await waitUntil(() => fixture.requests.length === 1, "first request");
      const reply = await rpc.command<{ output: string }>("bash", { command: "printf BATCH9_DEFERRED_SHELL" });
      assert.equal(reply.output, "BATCH9_DEFERRED_SHELL");
      assert(!entriesOnDisk(fixture.session).some(({ message }) => message?.role === "bashExecution"));
    } finally {
      gate.resolve();
    }
    await rpc.waitFor(({ type }) => type === "agent_settled", "first prompt settled");
    assert.equal(entriesOnDisk(fixture.session).filter(({ message }) => message?.role === "bashExecution").length, 1);
    await rpc.prompt("next turn");
    const messages = userText(fixture.requests[1]);
    assert.match(messages.at(-2)!, /BATCH9_DEFERRED_SHELL/);
    assert.equal(messages.at(-1), "next turn");
  });
});

await cliScenario("Batch 9 bash executes in the session cwd and records the result", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    writeFileSync(join(fixture.root, "shell-input.txt"), "hello");
    const result = await rpc.command<{ output: string; exitCode: number }>("bash", { command: "cat shell-input.txt" });
    assert.equal(result.output, "hello");
    assert.equal(result.exitCode, 0);
    const message = entriesOnDisk(fixture.session).at(-1)?.message;
    assert.equal(message?.role, "bashExecution");
    assert.equal(message.output, "hello");
  });
});

await cliScenario("[#21310] Batch 9 abort_bash cancels the running shell command", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const active = rpc.command<{ output: string; cancelled: boolean }>("bash", {
      command: "printf begun; touch shell-started; exec sleep 8",
    });
    void active.catch(() => {});
    await waitUntil(() => existsSync(join(fixture.root, "shell-started")), "shell command startup");
    await rpc.command("abort_bash");
    const result = await active;
    assert.equal(result.cancelled, true);
    const message = entriesOnDisk(fixture.session).at(-1)?.message as (Entry["message"] & { cancelled: boolean });
    assert.equal(message?.role, "bashExecution");
    assert.equal(message.cancelled, true);
    assert.equal((await rpc.command<{ output: string }>("bash", { command: "printf ready" })).output, "ready");
  });
});

await cliScenario("Batch 9 repeated compaction projects only the newest summary", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("first");
    await rpc.prompt("second");
    fixture.reply = () => "BATCH9_OLDER_SUMMARY";
    assert.equal((await rpc.command<{ summary: string }>("compact", { keepTail: 2 })).summary, "BATCH9_OLDER_SUMMARY");
    fixture.reply = () => "third reply";
    await rpc.prompt("third");
    fixture.reply = () => "BATCH9_NEWEST_SUMMARY";
    assert.equal((await rpc.command<{ summary: string }>("compact", { keepTail: 2 })).summary, "BATCH9_NEWEST_SUMMARY");
    fixture.reply = () => "final reply";
    await rpc.prompt("final");
  });
  const messages = modelRequest(fixture).messages.filter(({ role }) => role !== "system");
  assert.match(JSON.stringify(messages[0]), /BATCH9_NEWEST_SUMMARY/);
  assert.doesNotMatch(JSON.stringify(messages), /BATCH9_OLDER_SUMMARY/);
  assert.equal(messages.at(-1)?.content, "final");
  assert.equal(entriesOnDisk(fixture.session).filter(({ type }) => type === "compaction").length, 2);
});

await cliScenario("[#20886] Batch 9 prompt preflight rejection produces one failure response and no run", async (fixture) => {
  addFixtureModels(fixture, { apiKey: "" });
  const path = join(fixture.agentDir, "models.json");
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  delete catalog.providers["cli-test"].apiKey;
  writeFileSync(path, JSON.stringify(catalog));
  await withTimedRpc(fixture, async (rpc) => {
    const error = await rpc.response("prompt", { message: "preflight" });
    assert.equal(error.success, false);
    assert.match(String(error.error), /api key|credentials/i);
    await rpc.command("get_state");
    assert.deepEqual(rpc.transcript.filter(({ id, type }) => id === error.id && type === "response"), [error]);
    assert(!rpc.transcript.some(({ type }) => type === "agent_start"));
    assert.deepEqual(fixture.requests, []);
  });
});

type Batch9Provider = {
  api?: string;
  apiKey?: string;
  authHeader?: boolean;
  baseUrl?: string;
  headers?: Record<string, string>;
  models?: Frame[];
  modelOverrides?: Record<string, Frame>;
};

function batch9ConfigureModels(fixture: CliFixture, edit: (providers: Record<string, Batch9Provider>) => void) {
  const path = join(fixture.agentDir, "models.json");
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  edit(catalog.providers);
  writeFileSync(path, JSON.stringify(catalog));
}

await cliScenario("[#20088] Batch 9 a headers-only override attaches its header to built-in model requests", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = { headers: { "X-Request-Fixture": "configured" } };
  });
  // Use the loopback endpoint for the built-in catalog, without replacing its model entries.
  const loopback = JSON.parse(readFileSync(join(fixture.agentDir, "models.json"), "utf8")).providers["cli-test"].baseUrl;
  for (const model of ["gpt-oss-120b", "llama-3.3-70b"]) {
    const run = await batch9Cli(fixture,
      ["-p", "--provider", "cerebras", "--model", model, "--api-key", "local-key", "--base-url", loopback, "--no-session", "hello"]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requestHeaders.map((headers) => headers.get("x-request-fixture")), ["configured", "configured"]);
});

await cliScenario("[#20109] Batch 9 a configured custom model and a built-in model override coexist", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    const original = providers["cli-test"];
    providers.openrouter = {
      ...original,
      models: [{ ...original.models?.[0], id: "custom/router-test" }],
      modelOverrides: { "openai/gpt-4o": { name: "Renamed built-in" } },
    };
  });
  const [response] = await batch9Responses<{ models: { provider: string; id: string; name: string }[] }>(
    fixture, ["--no-session"], [{ type: "get_available_models" }],
  );
  assert.equal(response.success, true);
  const models = response.data.models.filter(({ provider }: Frame) => provider === "openrouter");
  assert(models.some(({ id }: Frame) => id === "custom/router-test"));
  assert(models.some(({ id, name }: Frame) => id === "openai/gpt-4o" && name === "Renamed built-in"));
});

function batch9AuthCommand(fixture: CliFixture) {
  const path = join(fixture.root, "auth-count");
  batch9ConfigureModels(fixture, (providers) => {
    providers["cli-test"].apiKey = `!printf 'call\\n' >> '${path}'; printf loopback-command-key`;
  });
  return () => existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : [];
}

await cliScenario("[#20158] Batch 9 command-backed credentials are resolved again by a second CLI process", async (fixture) => {
  const calls = batch9AuthCommand(fixture);
  for (const count of [1, 2]) {
    await batch9Print(fixture, []);
    assert.equal(calls().length, count);
    assert.equal(fixture.requestHeaders.at(-1)?.get("authorization"), "Bearer loopback-command-key");
  }
});

await cliScenario("[#20167] Batch 9 model availability listing leaves command-backed keys unevaluated", async (fixture) => {
  const calls = batch9AuthCommand(fixture);
  const run = await batch9Cli(fixture, ["--list-models"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /cli-test\s+fixture/);
  assert.deepEqual(calls(), []);
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#20170] Batch 9 a request resolves a command-backed key exactly once with authHeader enabled", async (fixture) => {
  const calls = batch9AuthCommand(fixture);
  batch9ConfigureModels(fixture, (providers) => {
    providers["cli-test"].authHeader = true;
  });
  await batch9Print(fixture, []);
  assert.deepEqual(calls(), ["call"]);
  assert.equal(fixture.requestHeaders[0].get("authorization"), "Bearer loopback-command-key");
});

await cliScenario("[#19250] Batch 9 CLI attachment expansion converts a BMP to PNG", async (fixture) => {
  const bmp = Buffer.alloc(58);
  bmp.write("BM", 0, "ascii");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(4, 34);
  bmp[56] = 0xff;
  addFixtureModels(fixture, { input: ["text", "image"] });
  writeFileSync(join(fixture.root, "red.bmp"), bmp);
  const content = await batch9Attachment(fixture, "red.bmp");
  assert.match(content.filter(({ type }: Frame) => type === "text").map(({ text }: Frame) => text).join(""),
    /Image converted from image\/bmp to image\/png/);
  const images = content.filter(({ type }: Frame) => type === "image_url");
  assert.equal(images.length, 1);
  const url: string = images[0].image_url.url;
  assert.match(url, /^data:image\/png;base64,/);
  assert.deepEqual(Buffer.from(url.split(",")[1], "base64").subarray(0, 8),
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
});

await cliScenario("[#21195] Batch 9 an unsupported tuiMode setting falls back to fullscreen", async (fixture) => {
  updateSettings(fixture, { tuiMode: "other" });
  await batch9Tui(fixture, ["--no-session"], async (terminal) => {
    assert(terminal.output().includes("\x1b[?1049h"));
  });
});

await cliScenario("[#21196] Batch 9 the legacy uiMode setting does not change the fullscreen default", async (fixture) => {
  updateSettings(fixture, { uiMode: "regular" });
  await batch9Tui(fixture, ["--no-session"], async (terminal) => {
    assert(terminal.output().includes("\x1b[?1049h"));
  });
});

await cliScenario("Batch 9 trusted project defaultTools replaces the global selection", async (fixture) => {
  updateSettings(fixture, { defaultTools: ["read", "bash"] });
  assert.deepEqual(await batch9Print(fixture, []), ["bash", "read"]);
  const project = join(fixture.root, ".pi");
  mkdirSync(project);
  writeFileSync(join(project, "settings.json"), JSON.stringify({ defaultTools: ["grep"] }));
  assert.deepEqual(await batch9Print(fixture, ["--approve"]), ["grep"]);
});

await cliScenario("[#20196] Batch 9 the xAI provider selects its current default model", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    const { baseUrl, api } = providers["cli-test"];
    providers.xai = { baseUrl, api, apiKey: "test-key" };
    delete providers["cli-test"];
  });
  const run = await batch9Cli(fixture, ["-p", "--no-session", "hello"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(fixture.requests[0]).model, "grok-4.7");
});

await cliScenario("[#20181] Batch 9 no available model produces an actionable CLI error", async (fixture) => {
  writeFileSync(join(fixture.agentDir, "models.json"), "{}");
  const run = await batch9Cli(fixture, ["-p", "--no-session", "hello"]);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /no (?:usable |available )?models?|no API credentials/i);
  assert.equal(run.stdout, "");
  assert.deepEqual(fixture.requests, []);
});

// Batch 10: CLI validation, resource and model resolution, and live RPC operations.

async function assertBatch10CliError(fixture: CliFixture, args: string[], diagnostic: RegExp) {
  const run = await batch9Cli(fixture, args);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, diagnostic);
  assert.deepEqual(fixture.requests, []);
}

await cliScenario("[#19102] Batch 10 requires a value after --use-theme", async (fixture) => {
  const run = await batch9Cli(fixture, ["--use-theme"]);
  assert.notEqual(run.code, 0);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /(?:missing value.*--use-theme|--use-theme requires a value)/i);
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#19166] Batch 10 auth login requires one provider and known options", async (fixture) => {
  for (const args of [[], ["--api-key"], ["--provider", "openai"], ["openai", "extra"]]) {
    await assertBatch10CliError(fixture, ["auth", "login", ...args], /Usage: .*auth login <provider>/i);
  }
});

await cliScenario("[#19167] Batch 10 auth login rejects conflicting sign-in flags", async (fixture) => {
  await assertBatch10CliError(fixture, ["auth", "login", "openai", "--api-key", "--no-browser"],
    /--no-browser only applies to account sign-in/i);
});

await cliScenario("[#19168] Batch 10 auth login identifies an unknown provider and lists supported providers", async (fixture) => {
  const run = await batch9Cli(fixture, ["auth", "login", "nope"]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /Unknown provider ["']?nope/i);
  assert.match(run.stderr, /openai/i);
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#19169] Batch 10 auth login requires an interactive terminal", async (fixture) => {
  await assertBatch10CliError(fixture, ["auth", "login", "openai"], /requires an interactive terminal/i);
});

await cliScenario("Batch 10 uses the configured default built-in tool list", async (fixture) => {
  updateSettings(fixture, { defaultTools: ["grep", "ls"] });
  const run = await batch9Cli(fixture, ["-p", ...modelArgs, "--no-session", "inspect"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(wireTools(modelRequest(fixture)).map(({ name }) => name).sort(), ["grep", "ls"]);
});

async function batch10SystemPrompt(fixture: CliFixture, flags: string[] = []) {
  const run = await batch9Cli(fixture, [...printArgs, ...flags, "inspect instructions"]);
  assert.equal(run.code, 0, run.stderr);
  return wireSystemPrompt(fixture);
}

await cliScenario("[#20834] Batch 10 ignores a directory named AGENTS.md and loads the parent instructions", async (fixture) => {
  const project = join(fixture.root, "project");
  mkdirSync(join(project, "AGENTS.md"), { recursive: true });
  writeFileSync(join(fixture.root, "AGENTS.md"), "parent context fixture");
  const prompt = await batch10SystemPrompt(fixture, ["--cwd", project]);
  assert.match(prompt, /parent context fixture/);
  assert.doesNotMatch(prompt, /project\/AGENTS\.md/);
});

await cliScenario("[#20835] Batch 10 skips both global and project context when context discovery is disabled", async (fixture) => {
  writeFileSync(join(fixture.agentDir, "AGENTS.md"), "global context fixture");
  writeFileSync(join(fixture.root, "AGENTS.md"), "project context fixture");
  const normal = await batch10SystemPrompt(fixture);
  assert.match(normal, /global context fixture/);
  assert.match(normal, /project context fixture/);
  assert.doesNotMatch(await batch10SystemPrompt(fixture, ["--no-context-files"]), /(?:global|project) context fixture/);
});

await cliScenario("[#20839] Batch 10 project SYSTEM.md supplies the trusted system prompt", async (fixture) => {
  const directory = join(fixture.root, ".pi");
  mkdirSync(directory);
  writeFileSync(join(directory, "SYSTEM.md"), "project system fixture");
  assert.match(await batch10SystemPrompt(fixture, ["--approve"]), /^project system fixture\n/);
  assert.doesNotMatch(await batch10SystemPrompt(fixture, ["--no-approve"]), /project system fixture/);
});

await cliScenario("[#20840] Batch 10 global SYSTEM.md supplies the system prompt", async (fixture) => {
  writeFileSync(join(fixture.agentDir, "SYSTEM.md"), "global system fixture");
  assert.match(await batch10SystemPrompt(fixture), /^global system fixture\n/);
});

await cliScenario("[#20842] Batch 10 a file-backed --system-prompt reads the selected file", async (fixture) => {
  const path = join(fixture.root, "instructions.txt");
  writeFileSync(path, "file-backed system fixture");
  const prompt = await batch10SystemPrompt(fixture, ["--system-prompt", path]);
  assert.match(prompt, /^file-backed system fixture\n/);
  assert(!prompt.includes(path));
});

await cliScenario("[#20843] Batch 10 global APPEND_SYSTEM.md supplies the system addendum", async (fixture) => {
  writeFileSync(join(fixture.agentDir, "SYSTEM.md"), "base fixture");
  writeFileSync(join(fixture.agentDir, "APPEND_SYSTEM.md"), "addendum fixture");
  assert.match(await batch10SystemPrompt(fixture), /^base fixture\n\n<addendum>\naddendum fixture\n<\/addendum>/);
});

await cliScenario("[#20845] Batch 10 a file-backed --append-system-prompt reads the selected file", async (fixture) => {
  const path = join(fixture.root, "addendum.txt");
  writeFileSync(path, "file-backed addendum fixture");
  const prompt = await batch10SystemPrompt(fixture, ["--append-system-prompt", path]);
  assert.match(prompt, /<addendum>\nfile-backed addendum fixture\n<\/addendum>/);
  assert(!prompt.includes(path));
});

function batch10Skill(fixture: CliFixture, text: string) {
  const directory = join(fixture.agentDir, "skills");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "check-it.md");
  writeFileSync(file, `---\nname: check-it\ndescription: ${text}\n---\nCheck the fixture.\n`);
  return file;
}

async function batch10Skills(fixture: CliFixture, flags: string[] = []) {
  const [response] = await batch9Responses<{ commands: { name: string; source: string; path: string; description: string }[] }>(
    fixture, ["--no-session", ...flags], [{ type: "get_commands" }],
  );
  assert.equal(response.success, true);
  return response.data.commands.filter(({ source }) => source === "skill");
}

await cliScenario("[#20823] Batch 10 includes a skill discovered in the configured agent directory", async (fixture) => {
  const path = batch10Skill(fixture, "global check fixture");
  assert.deepEqual(await batch10Skills(fixture), [
    { name: "skill:check-it", source: "skill", path, description: "global check fixture" },
  ]);
});

await cliScenario("[#20849] Batch 10 disables skill discovery with --no-skills", async (fixture) => {
  batch10Skill(fixture, "disabled check fixture");
  assert.deepEqual((await batch10Skills(fixture)).map(({ name }) => name), ["skill:check-it"]);
  assert.deepEqual(await batch10Skills(fixture, ["--no-skills"]), []);
});

await cliScenario("[#20837] Batch 10 suppresses project extensions when project trust is denied", async (fixture) => {
  const extension = join(fixture.root, "project-addon.ts");
  writeFileSync(extension, `export default pi => pi.registerCommand("project-only", { handler: async () => {} });`);
  updateSettings(fixture, { packages: [] });
  const projectSettings = join(fixture.root, ".pi");
  mkdirSync(projectSettings);
  writeFileSync(join(projectSettings, "settings.json"), JSON.stringify({ extensions: [extension] }));
  for (const [flag, expected] of [["--approve", true], ["--no-approve", false]] as const) {
    const [response] = await batch9Responses<{ commands: { name: string }[] }>(
      fixture, [flag, "--no-session"], [{ type: "get_commands" }],
    );
    assert.equal(response.success, true);
    assert.equal(response.data.commands.some(({ name }) => name === "project-only"), expected);
  }
});

type Batch10Model = { id: string; name: string; provider: string; cost: Frame };
type Batch10State = { sessionName: string; thinkingLevel: string; model: Batch10Model; isStreaming: boolean };

async function batch10Models(fixture: CliFixture, env: Record<string, string> = {}) {
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, "--no-session"],
    '{"type":"get_available_models","id":"models"}\n', env);
  assert.equal(run.code, 0, run.stderr);
  const frames = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(frames.length, 1, run.stdout);
  const [response] = frames;
  assert.equal(response.id, "models");
  assert.equal(response.command, "get_available_models");
  assert.equal(response.success, true, run.stdout);
  return { models: response.data.models as Batch10Model[], stderr: run.stderr };
}

const batch10ProviderModels = (models: Batch10Model[]) => models.filter(({ provider }) => provider === "cerebras");

await cliScenario("[#20085] Batch 10 a built-in base URL override preserves the provider's catalog", async (fixture) => {
  const env = { CEREBRAS_API_KEY: "local-catalog-key" };
  const before = batch10ProviderModels((await batch10Models(fixture, env)).models);
  assert(before.length > 1);
  batch9ConfigureModels(fixture, (providers) => { providers.cerebras = { baseUrl: providers["cli-test"].baseUrl }; });
  const after = batch10ProviderModels((await batch10Models(fixture, env)).models);
  assert.deepEqual(after.map(({ id }) => id).sort(), before.map(({ id }) => id).sort());
});

await cliScenario("[#20086] Batch 10 a built-in base URL override routes multiple models to the configured endpoint", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = { baseUrl: providers["cli-test"].baseUrl, apiKey: "redirect-key" };
  });
  for (const model of ["gpt-oss-120b", "llama-3.3-70b"]) {
    const run = await batch9Cli(fixture, ["-p", "--provider", "cerebras", "--model", model, "--no-session", model]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout.trim(), "loopback reply");
  }
  assert.deepEqual(fixture.requests.map((body) => JSON.parse(body).model), ["gpt-oss-120b", "llama-3.3-70b"]);
  assert.deepEqual(fixture.requestHeaders.map((headers) => headers.get("authorization")), ["Bearer redirect-key", "Bearer redirect-key"]);
});

await cliScenario("[#20090] Batch 10 overriding one provider's endpoint leaves the other provider untouched", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = { baseUrl: "http://127.0.0.1:1/v1", apiKey: "unrelated-key" };
  });
  const run = await batch9Cli(fixture, [...printArgs, "use fixture"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.requestHeaders[0].get("authorization"), "Bearer loopback-key");
});

await cliScenario("[#20123] Batch 10 a built-in model override works together with a provider endpoint override", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = {
      baseUrl: providers["cli-test"].baseUrl, apiKey: "redirect-key",
      modelOverrides: { "gpt-oss-120b": { name: "Proxied fixture" } },
    };
  });
  const models = batch10ProviderModels((await batch10Models(fixture)).models);
  assert.equal(models.find(({ id }) => id === "gpt-oss-120b")?.name, "Proxied fixture");
  assert(models.some(({ id, name }) => id === "llama-3.3-70b" && name !== "Proxied fixture"));
  for (const id of ["gpt-oss-120b", "llama-3.3-70b"]) {
    const run = await batch9Cli(fixture, ["-p", "--provider", "cerebras", "--model", id, "--no-session", id]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requests.map((body) => JSON.parse(body).model), ["gpt-oss-120b", "llama-3.3-70b"]);
});

await cliScenario("Batch 10 an override for an unknown model does not add a catalog entry", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = { apiKey: "fixture-key", modelOverrides: { "missing/fixture": { name: "phantom-model" } } };
  });
  const { models, stderr } = await batch10Models(fixture);
  const listed = batch10ProviderModels(models);
  assert(listed.some(({ id }) => id === "gpt-oss-120b"));
  assert(!listed.some(({ id, name }) => id === "missing/fixture" || name === "phantom-model"));
  assert.doesNotMatch(stderr, /models\.json error/);
});

await cliScenario("Batch 10 a partial cost override preserves the other built-in cost fields", async (fixture) => {
  const env = { CEREBRAS_API_KEY: "local-catalog-key" };
  const getModel = async () => (await batch10Models(fixture, env)).models
    .find(({ provider, id }) => provider === "cerebras" && id === "gpt-oss-120b");
  const original = await getModel();
  assert(original?.cost);
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = { modelOverrides: { "gpt-oss-120b": { cost: { input: 99 } } } };
  });
  assert.deepEqual((await getModel())?.cost, { ...original.cost, input: 99 });
});

await cliScenario("[#20126] Batch 10 built-in model headers travel on the actual model request", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = {
      baseUrl: providers["cli-test"].baseUrl, apiKey: "redirect-key",
      modelOverrides: { "gpt-oss-120b": { headers: { "X-Model-Fixture": "selected" } } },
    };
  });
  for (const id of ["gpt-oss-120b", "llama-3.3-70b"]) {
    const run = await batch9Cli(fixture, ["-p", "--provider", "cerebras", "--model", id, "--no-session", id]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requestHeaders.map((headers) => headers.get("x-model-fixture")), ["selected", null]);
});

await cliScenario("[#20176] Batch 10 ambiguous model scope includes each matching provider with a warning", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers["other-fixture"] = { ...providers["cli-test"], apiKey: "other-key" };
  });
  const input = '{"type":"cycle_model","id":"cycle"}\n';
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, "--models", "fixture", "--no-session"], input);
  assert.equal(run.code, 0, run.stderr);
  const [response] = run.stdout.trim().split("\n").map((line) => JSON.parse(line)).filter(({ type }) => type === "response");
  assert.equal(response.success, true);
  assert.equal(response.data.model.provider, "other-fixture");
  assert.match(run.stderr, /fixture.*matches several providers/i);
});

await cliScenario("[#20178] Batch 10 a bracketed model ID with a thinking suffix wins over glob interpretation", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "branch[1]" }, { id: "branch1" });
  const [cycled, state] = await batch9Responses<Batch10State>(
    fixture, ["--models", "cli-test/branch[1]:high", "--no-session"],
    [{ type: "cycle_model" }, { type: "get_state" }],
  );
  assert.equal(cycled.success, true);
  assert.equal(state.success, true);
  assert.equal(state.data.model.id, "branch[1]");
  assert.equal(state.data.thinkingLevel, "high");
});

await cliScenario("[#20204] Batch 10 persisting a default model leaves an unrestricted catalog unrestricted", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  const [set] = await batch9Responses(fixture, ["--no-session"], [
    { type: "set_model", provider: "cli-test", modelId: "second", persist: true },
  ]);
  assert.equal(set.success, true);
  const saved = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8"));
  assert.equal(saved.defaultModel, "second");
  assert.equal(saved.enabledModels, undefined);
});

await cliScenario("[#20205] Batch 10 a session-only model change leaves a saved scope unchanged", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  updateSettings(fixture, { enabledModels: ["cli-test/fixture"] });
  const [set, state, cycle] = await batch9Responses<Batch10State>(fixture, ["--no-session"], [
    { type: "set_model", provider: "cli-test", modelId: "second", persist: false },
    { type: "get_state" }, { type: "cycle_model" },
  ]);
  assert([set, state, cycle].every(({ success }) => success));
  assert.equal(state.data.model.id, "second");
  assert.equal(cycle.data.model.id, "fixture");
  const saved = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8"));
  assert.equal(saved.defaultModel, undefined);
  assert.deepEqual(saved.enabledModels, ["cli-test/fixture"]);
});

await cliScenario("Batch 10 reopening a session reads names appended after the assistant reply", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("original prompt");
    await rpc.command("set_session_name", { name: "first name" });
    await rpc.command("set_session_name", { name: "latest name" });
  });
  await withTimedRpc(fixture, async (rpc) => {
    assert.equal((await rpc.command<Batch10State>("get_state")).sessionName, "latest name");
    assert.deepEqual(await rpc.command("get_last_assistant_text"), { text: "loopback reply" });
  });
});

async function assertBatch10Expansion(fixture: CliFixture, template: string, args: string, expected: string) {
  const prompts = join(fixture.agentDir, "prompts");
  mkdirSync(prompts, { recursive: true });
  writeFileSync(join(prompts, "compose.md"), template);
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("/compose" + (args ? " " + args : ""));
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual(userText(fixture.requests[0]), [expected]);
  });
}

await cliScenario("[#20670] Batch 10 both all-argument template spellings expand identically", async (fixture) => {
  await assertBatch10Expansion(fixture, "Short: $@\nLong: $ARGUMENTS", "foo bar baz", "Short: foo bar baz\nLong: foo bar baz");
});

await cliScenario("[#20685] Batch 10 wildcard expansion retains spaces within quoted arguments", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: $ARGUMENTS; second: [$2]", '"first arg" "second arg"',
    "Args: first arg second arg; second: [second arg]");
});

await cliScenario("Batch 10 numbered placeholders preserve positional order", async (fixture) => {
  await assertBatch10Expansion(fixture, "Numbered: $1/$2/$3", "a b c", "Numbered: a/b/c");
});

await cliScenario("Batch 10 positional placeholders compose with both wildcard spellings", async (fixture) => {
  await assertBatch10Expansion(fixture, "$1: $@ ($ARGUMENTS)", "first second third",
    "first: first second third (first second third)");
});

await cliScenario("Batch 10 a template with no placeholders ignores unused arguments", async (fixture) => {
  await assertBatch10Expansion(fixture, "Just plain text", "extra tokens", "Just plain text");
});

await cliScenario("Batch 10 a template containing only placeholders expands to a prompt", async (fixture) => {
  await assertBatch10Expansion(fixture, "$1 $2 $@", "a b c", "a b a b c");
});

await cliScenario("Batch 10 template slices start at the requested one-based argument", async (fixture) => {
  await assertBatch10Expansion(fixture, 'From second: ${@:2}; from third: ${@:3}', "a b c d",
    "From second: b c d; from third: c d");
});

await cliScenario("Batch 10 a template slice composes with positional arguments", async (fixture) => {
  await assertBatch10Expansion(fixture, '$1: ${@:2}', "cmd arg1 arg2", "cmd: arg1 arg2");
});

await cliScenario("Batch 10 slicing an empty argument list produces an empty expansion", async (fixture) => {
  await assertBatch10Expansion(fixture, 'Slice=[${@:2}]', "", "Slice=[]");
});

await cliScenario("Batch 10 template slicing a single argument distinguishes present and missing indices", async (fixture) => {
  await assertBatch10Expansion(fixture, 'First=[${@:1}], second=[${@:2}]', "only", "First=[only], second=[]");
});

await cliScenario("Batch 10 a template can insert an argument slice in the middle of text", async (fixture) => {
  await assertBatch10Expansion(fixture, 'Process ${@:2} with $1', "tool file1 file2", "Process file1 file2 with tool");
});

await cliScenario("Batch 10 RPC template arguments split on ordinary spaces", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2><$3>", "a b c", "Args: <a><b><c>");
});

await cliScenario("[#20734] Batch 10 RPC template arguments recognize double quotes", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2>", '"first arg" second', "Args: <first arg><second>");
});

await cliScenario("Batch 10 RPC template arguments recognize single quotes", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2>", "'first arg' second", "Args: <first arg><second>");
});

await cliScenario("[#20739] Batch 10 repeated argument separators do not introduce empty positions", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2><$3>", "a  b   c", "Args: <a><b><c>");
});

await cliScenario("Batch 10 tab-separated template arguments retain their positions", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2><$3>", "a\tb\tc", "Args: <a><b><c>");
});

await cliScenario("[#20743] Batch 10 RPC template arguments retain Unicode text", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2><$3>", "日本語 🎉 café", "Args: <日本語><🎉><café>");
});

await cliScenario("Batch 10 template expansion parses quoting before substituting placeholders", async (fixture) => {
  await assertBatch10Expansion(fixture, "Create component $1 with features: $ARGUMENTS",
    'Button "onClick handler" "disabled support"', "Create component Button with features: Button onClick handler disabled support");
});

await cliScenario("[#21163] Batch 10 persisting a thinking preference preserves the saved model scope", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "second" });
  const scope = ["cli-test/fixture", "cli-test/second"];
  updateSettings(fixture, { enabledModels: scope });
  const [response] = await batch9Responses(fixture, ["--no-session"], [{ type: "set_thinking_level", level: "high", persist: true }]);
  assert.equal(response.success, true);
  const saved = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8"));
  assert.equal(saved.defaultThinkingLevel, "high");
  assert.deepEqual(saved.enabledModels, scope);
});

await cliScenario("[case-21204] Batch 10 user bash runs without an implicit shell prefix", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.command<{ output: string; exitCode: number }>("bash",
      { command: 'printf "%s" "${BATCH10_PREFIX-unset}"' });
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "unset");
  });
});

await cliScenario("Batch 10 shell output strips a color reset split inside parameters", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.command<{ output: string }>("bash", {
      command: "printf '\\033[31mERROR: file.py:1\\033[0'; sleep 0.05; printf 'm\\n'",
    });
    assert.equal(result.output, "ERROR: file.py:1\n");
    assert.equal(entriesOnDisk(fixture.session).at(-1)?.message?.output, result.output);
  });
});

await cliScenario("Batch 10 shell output strips a color sequence split immediately after ESC", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.command<{ output: string }>("bash", {
      command: "printf 'before\\033'; sleep 0.05; printf '[32mafter\\n'",
    });
    assert.equal(result.output, "beforeafter\n");
    assert.equal(entriesOnDisk(fixture.session).at(-1)?.message?.output, result.output);
  });
});

await cliScenario("[#20878] Batch 10 clear_queue drains an idle RPC steering and follow-up queue", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    assert.deepEqual(await rpc.command("steer", { message: "steer first" }), { disposition: "queued" });
    assert.deepEqual(await rpc.command("follow_up", { message: "follow after" }), { disposition: "queued" });
    assert.deepEqual(await rpc.command("clear_queue"), { steering: ["steer first"], followUp: ["follow after"] });
    assert.deepEqual(await rpc.command("clear_queue"), { steering: [], followUp: [] });
    assert.deepEqual(fixture.requests, []);
  });
});

await cliScenario("[#21764] Batch 10 JSON streams carry cumulative usage without snapshots", async (fixture) => {
  const updates = await jsonTextRun(fixture, ["partial", " response"]);
  for (const update of updates) {
    assert.deepEqual((update.usage as Frame).cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
    assert.equal(typeof (update.usage as Frame).totalTokens, "number");
  }
});

await cliScenario("Batch 10 the explicit allowlist admits only named built-in and extension tools", async (fixture) => {
  registerAllowlistTools(fixture);
  const tools = await batch9Print(fixture, ["--tools", "read,dynamic_tool"]);
  assert.deepEqual(tools, ["dynamic_tool", "read"]);
});

await cliScenario("Batch 10 aborting manual compaction leaves the session usable", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("original context");
    await rpc.prompt("keep this turn");
    const gate = Promise.withResolvers<void>();
    fixture.hold = gate.promise;
    const from = rpc.transcript.length;
    const compact = rpc.response("compact", { keepTail: 1 });
    void compact.catch(() => {});
    try {
      await waitUntil(() => fixture.requests.length === 3, "manual summary request");
      await rpc.command("abort");
      const result = await compact;
      assert.equal(result.success, false);
      assert.match(String(result.error), /abort|cancel/i);
    } finally {
      gate.resolve();
    }
    const event = await rpc.waitFor(({ type }) => type === "compaction_end", "aborted compaction", from);
    assert.equal(event.reason, "manual");
    assert.equal(event.aborted, true);
    assert.equal((await rpc.command<Batch10State>("get_state")).isStreaming, false);
    assert(!entriesOnDisk(fixture.session).some(({ type }) => type === "compaction"));
    await rpc.prompt("resume after abort");
    assert.equal(userText(fixture.requests.at(-1)!).at(-1), "resume after abort");
  });
});

await cliScenario("Batch 10 manual summarization does not retry when retries are disabled", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("original context");
    await rpc.prompt("keep this turn");
    fixture.reply = () => new Response("terminated", { status: 503 });
    const result = await rpc.response("compact", { keepTail: 1 });
    assert.equal(result.success, false);
    assert.match(String(result.error), /503|terminated/);
    assert.equal(fixture.requests.length, 3);
    assert(!entriesOnDisk(fixture.session).some(({ type }) => type === "compaction"));
    const [, end] = compactionEvents(rpc);
    assert.equal(end.willRetry, false);
    assert.equal(end.aborted, false);
  });
});

await cliScenario("Batch 10 manual summarization does not retry an insufficient-quota error", async (fixture) => {
  updateSettings(fixture, { retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 0 } } });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("original context");
    await rpc.prompt("keep this turn");
    fixture.reply = () => Response.json({ error: { message: "Insufficient quota", code: "insufficient_quota" } }, { status: 429 });
    const result = await rpc.response("compact", { keepTail: 1 });
    assert.equal(result.success, false);
    assert.match(String(result.error), /insufficient.quota/i);
    assert.equal(fixture.requests.length, 3);
    assert(!entriesOnDisk(fixture.session).some(({ type }) => type === "compaction"));
  });
});

function batch10RetrySettings(fixture: CliFixture, maxRetries: number, baseDelayMs = 10, maxAgentDelayMs = 20) {
  updateSettings(fixture, {
    retry: { enabled: true, maxRetries, baseDelayMs, maxAgentDelayMs, provider: { maxRetries: 0 } },
  });
}

function batch10RetryEvents(rpc: Rpc) {
  return rpc.transcript.filter(({ type }) => type === "auto_retry_start" || type === "auto_retry_end")
    .map(({ type, attempt, success }) => type === "auto_retry_start" ? ["start", attempt] : ["end", success]);
}

await cliScenario("[#21531] Batch 10 a transient model failure emits retry events and recovers", async (fixture) => {
  batch10RetrySettings(fixture, 2);
  fixture.reply = () => fixture.requests.length === 1 ? new Response("overloaded_error", { status: 503 }) : "recovered";
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("reply after retry");
    assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["end", true]]);
    assert.deepEqual(await rpc.command("get_last_assistant_text"), { text: "recovered" });
    assert.equal(fixture.requests.length, 2);
  });
});

await cliScenario("Batch 10 exhausting the agent retry budget emits a single failed end event", async (fixture) => {
  batch10RetrySettings(fixture, 2);
  fixture.reply = () => new Response("overloaded_error", { status: 503 });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("test retry budget");
    assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["start", 2], ["end", false]]);
    assert.equal(fixture.requests.length, 3);
    assert.equal((await rpc.command<Batch10State>("get_state")).isStreaming, false);
  });
});

await cliScenario("Batch 10 the agent retry delay is capped by configuration", async (fixture) => {
  batch10RetrySettings(fixture, 5, 1, 5);
  fixture.reply = () => fixture.requests.length <= 4 ? new Response("overloaded_error", { status: 503 }) : "recovered";
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("use the retry cap");
    const attempts = rpc.transcript.filter(({ type }) => type === "auto_retry_start");
    assert.deepEqual(attempts.map(({ delayMs }) => delayMs), [1, 2, 4, 5]);
    assert.equal(fixture.requests.length, 5);
    assert.deepEqual(await rpc.command("get_last_assistant_text"), { text: "recovered" });
  });
});

await cliScenario("[#21858] Batch 10 a selected extension tool contributes its prompt snippet", async (fixture) => {
  registerAllowlistTools(fixture);
  assert.deepEqual(await batch9Print(fixture, ["--tools", "read,dynamic_tool"]), ["dynamic_tool", "read"]);
  assert.match(wireSystemPrompt(fixture), /- dynamic_tool: Run dynamic test behavior/);
});

await cliScenario("[#21178] Batch 10 a saved project trust denial skips project settings", async (fixture) => {
  updateSettings(fixture, { defaultTools: ["grep"] });
  const project = join(fixture.root, ".pi");
  mkdirSync(project);
  writeFileSync(join(project, "settings.json"), JSON.stringify({ defaultTools: ["read"] }));
  const trust = join(fixture.agentDir, "trust.json");
  writeFileSync(trust, JSON.stringify({ [fixture.root]: false }));
  assert.deepEqual(await batch9Print(fixture, []), ["grep"]);
  writeFileSync(trust, JSON.stringify({ [fixture.root]: true }));
  assert.deepEqual(await batch9Print(fixture, []), ["read"]);
});


// Batch 11: CLI operands, model configuration, and RPC lifecycle.

await cliScenario("[#19810] Batch 11 stdin, file contents, and the first argument make one prompt", async (fixture) => {
  writeFileSync(join(fixture.root, "operand.txt"), "attached file content");
  const run = await batch9Cli(fixture, [...printArgs, "@operand.txt", "first argument"], "piped content\n");
  assert.equal(run.code, 0, run.stderr);
  assert.equal(fixture.requests.length, 1);
  const [prompt] = userText(fixture.requests[0]);
  assert.match(prompt, /piped content[\s\S]*attached file content[\s\S]*first argument/);
});

await cliScenario("[#21289] Batch 11 JSON mode routes help to stderr", async (fixture) => {
  const run = await batch9Cli(fixture, ["--mode", "json", "--help"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /Usage:/);
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#19480] Batch 11 tool modifiers apply after the configured tool selection", async (fixture) => {
  updateSettings(fixture, { defaultTools: ["read", "grep"] });
  assert.deepEqual(await batch9Print(fixture, ["--tools", "-grep,+ls"]), ["ls", "read"]);
});

await cliScenario("[#20183] Batch 11 an ambiguous unqualified model is rejected with both choices", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers["other-test"] = providers["cli-test"];
  });
  const run = await batch9Cli(fixture, ["--print", "--no-session", "--model", "fixture", "hello"]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /ambiguous/i);
  assert.match(run.stderr, /cli-test\/fixture/);
  assert.match(run.stderr, /other-test\/fixture/);
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#20191] Batch 11 the OpenAI provider default selects the current catalog model", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.openai = { apiKey: "local-key" };
    delete providers["cli-test"];
  });
  const run = await batch9Cli(fixture, ["--mode", "rpc", "--no-session"],
    '{"id":"state","type":"get_state"}\n');
  assert.equal(run.code, 0, run.stderr);
  const state = JSON.parse(run.stdout) as ResponseFrame<Batch10State>;
  assert.equal(state.success, true);
  assert.deepEqual([state.data.model.provider, state.data.model.id], ["openai", "gpt-6.2-sol"]);
});

await cliScenario("[#20091] Batch 11 a custom model and a built-in model share the overridden base URL", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    const local = providers["cli-test"];
    providers.cerebras = { baseUrl: local.baseUrl, apiKey: "local-key", models: [{ ...local.models![0], id: "additional" }] };
  });
  for (const id of ["gpt-oss-120b", "additional"]) {
    const run = await batch9Cli(fixture, ["--print", "--provider", "cerebras", "--model", id, "--no-session", "hello"]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requests.map((body) => JSON.parse(body).model), ["gpt-oss-120b", "additional"]);
});

await cliScenario("[#20098] Batch 11 a custom provider sharing a built-in name leaves another provider unchanged", async (fixture) => {
  const env = { CEREBRAS_API_KEY: "local-key", OPENROUTER_API_KEY: "other-local-key" };
  const before = (await batch10Models(fixture, env)).models.filter(({ provider }) => provider === "openrouter");
  assert(before.length > 0);
  batch9ConfigureModels(fixture, (providers) => {
    const local = providers["cli-test"];
    providers.cerebras = { ...local, models: [{ ...local.models![0], id: "additional" }] };
  });
  const after = (await batch10Models(fixture, env)).models;
  assert(after.some(({ provider, id }) => provider === "cerebras" && id === "additional"));
  assert.deepEqual(after.filter(({ provider }) => provider === "openrouter"), before);
});

await cliScenario("Batch 11 multiple overrides apply independently within one provider", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = {
      baseUrl: providers["cli-test"].baseUrl, apiKey: "local-key",
      modelOverrides: {
        "gpt-oss-120b": { name: "First override", headers: { "x-model-order": "first" } },
        "llama-3.3-70b": { name: "Second override", headers: { "x-model-order": "second" } },
      },
    };
  });
  const { models } = await batch10Models(fixture);
  const expected = [["gpt-oss-120b", "First override"], ["llama-3.3-70b", "Second override"]];
  for (const [id, name] of expected) {
    assert.equal(models.find((model) => model.provider === "cerebras" && model.id === id)?.name, name);
    const run = await batch9Cli(fixture, ["--print", "--provider", "cerebras", "--model", id, "--no-session", "hello"]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requestHeaders.map((headers) => headers.get("x-model-order")), ["first", "second"]);
});

await cliScenario("[#19427] Batch 11 models.json accepts a schema declaration alongside real providers", async (fixture) => {
  const path = join(fixture.agentDir, "models.json");
  writeFileSync(path, JSON.stringify({ $schema: "https://example.invalid/models.schema.json", ...JSON.parse(readFileSync(path, "utf8")) }));
  const { models, stderr } = await batch10Models(fixture);
  assert.equal(stderr, "");
  assert(models.some(({ provider, id }) => provider === "cli-test" && id === "fixture"));
  await batch9Print(fixture, ["--tools", "none"]);
  assert.equal(fixture.requestHeaders[0].get("authorization"), "Bearer loopback-key");
});

await cliScenario("[#20918] Batch 11 a CLI key overrides the stored credential without persisting", async (fixture) => {
  writeAuth(fixture, { "cli-test": { type: "api_key", key: "stored-key" } });
  const auth = join(fixture.agentDir, "auth.json");
  const before = readFileSync(auth, "utf8");
  const args = ["--print", ...modelArgs, "--no-session", "--tools", "none"];
  for (const flags of [["--api-key", "invocation-key"], []]) {
    const run = await batch9Cli(fixture, [...args, ...flags, "hello"]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requestHeaders.map((headers) => headers.get("authorization")), ["Bearer invocation-key", "Bearer stored-key"]);
  assert.equal(readFileSync(auth, "utf8"), before);
});

await cliScenario("[#19249] Batch 11 an image operand is sent alongside the CLI message", async (fixture) => {
  addFixtureModels(fixture, { input: ["text", "image"] });
  writeFileSync(join(fixture.root, "operand.png"), Buffer.from(tinyPng, "base64"));
  const content = await batch9Attachment(fixture, "operand.png");
  assert.deepEqual(content.filter(({ type }: Frame) => type === "image_url"), [
    { type: "image_url", image_url: { url: "data:image/png;base64," + tinyPng } },
  ]);
  assert(content.some(({ type, text }: Frame) => type === "text" && String(text).includes("describe")));
});

await cliScenario("[#20981] Batch 11 a session ID lookup uses the header despite a damaged tail", async (fixture) => {
  const directory = join(fixture.root, "sessions");
  const id = "recoverable-header";
  const path = await batch6SeedSession(fixture, fixture.root, directory, id);
  const text = readFileSync(path, "utf8");
  writeFileSync(path, text + '{"type":broken\n');
  const [response] = await batch9Responses<{ sessionId: string; sessionFile: string }>(fixture,
    ["--session-dir", directory, "--session", id], [{ type: "get_state" }]);
  assert.equal(response.success, true);
  assert.equal(response.data.sessionId, id);
  assert.equal(response.data.sessionFile, path);
  assert.equal(readFileSync(path, "utf8"), text + '{"type":broken\n');
});

await cliScenario("[#21717] Batch 11 automatic retries emit one final agent_settled event", async (fixture) => {
  batch10RetrySettings(fixture, 2);
  fixture.reply = () => fixture.requests.length === 1 ? new Response("overloaded_error", { status: 503 }) : "retry completed";
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("wait for the retry");
    const retryEnd = rpc.transcript.findIndex(({ type, success }) => type === "auto_retry_end" && success);
    const settled = rpc.transcript.filter(({ type }) => type === "agent_settled");
    assert.equal(settled.length, 1);
    assert(retryEnd >= 0 && retryEnd < rpc.transcript.indexOf(settled[0]));
    assert.equal(fixture.requests.length, 2);
  });
});

await cliScenario("[#19015] Batch 11 a broken provider connection retries the prompt", async (fixture) => {
  batch10RetrySettings(fixture, 1);
  const reply = await completion({ content: "retry after disconnect" }, "stop").text();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.once("end", () => {
      requests.push(body);
      if (requests.length === 1) {
        request.socket.destroy();
      } else {
        response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" }).end(reply);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    batch9ConfigureModels(fixture, (providers) => {
      providers["cli-test"].baseUrl = `http://127.0.0.1:${address.port}/v1`;
    });
    await withTimedRpc(fixture, async (rpc) => {
      await rpc.prompt("recover from transport error");
      assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["end", true]]);
      assert.deepEqual(await rpc.command("get_last_assistant_text"), { text: "retry after disconnect" });
      assert.deepEqual(requests.map(userText), [["recover from transport error"], ["recover from transport error"]]);
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});

await cliScenario("[#21533] Batch 11 abort during retry backoff finalizes the active retry state", async (fixture) => {
  batch10RetrySettings(fixture, 4, 8_000, 8_000);
  fixture.reply = () => new Response("overloaded_error", { status: 503 });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.command("prompt", { message: "retry then abort" });
    await rpc.waitFor(({ type }) => type === "auto_retry_start", "first retry");
    await rpc.command("abort");
    await rpc.waitFor(({ type }) => type === "agent_settled", "aborted retry settlement");
    assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["end", false]]);
    assert.equal(fixture.requests.length, 1);
    fixture.reply = () => "next turn works";
    await rpc.prompt("after retry abort");
    assert.deepEqual(await rpc.command("get_last_assistant_text"), { text: "next turn works" });
  });
});

await cliScenario("[#21311] Batch 11 an older bash completion leaves the newer shell abortable", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const older = rpc.command<{ cancelled: boolean }>("bash", {
      command: "touch older-started; for i in $(seq 1 160); do test -e release-older && exit 0; sleep .05; done; exit 40",
    });
    void older.catch(() => {});
    await waitUntil(() => existsSync(join(fixture.root, "older-started")), "older shell");
    const newer = rpc.command<{ cancelled: boolean }>("bash", { command: "touch newer-started; exec sleep 12" });
    void newer.catch(() => {});
    await waitUntil(() => existsSync(join(fixture.root, "newer-started")), "newer shell");
    writeFileSync(join(fixture.root, "release-older"), "");
    assert.equal((await older).cancelled, false);
    await rpc.command("abort_bash");
    assert.equal((await newer).cancelled, true);
  });
});

await cliScenario("Batch 11 the default shell supports Bash syntax", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.command<{ output: string; exitCode: number }>("bash", {
      command: "parts=(first second); printf '%s:%s' \"${parts[1]}\" \"${BASH_VERSION%%.*}\"",
    });
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /^second:[0-9]+$/);
  });
});

type Batch11LinkedEntry = Entry & { parentId: string | null; customType?: string; data?: Frame };

await cliScenario("[#19573] Batch 11 JSONL sharing appends presentation data without changing entry links", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("first export turn");
    await rpc.prompt("second export turn");
  });
  const before = readFileSync(fixture.session, "utf8");
  const path = join(fixture.root, "share.jsonl");
  const run = await batch9Cli(fixture, ["--export", fixture.session, path]);
  assert.equal(run.code, 0, run.stderr);
  const records = entriesOnDisk(path) as Batch11LinkedEntry[];
  assert.deepEqual(records.slice(0, -1).map(({ type, id, parentId }) => [type, id, parentId]),
    (entriesOnDisk(fixture.session) as Batch11LinkedEntry[]).map(({ type, id, parentId }) => [type, id, parentId]));
  const share = records.at(-1)!;
  assert.equal(share.type, "custom");
  assert.equal(share.customType, "pi.share");
  assert.equal(share.parentId, records.at(-2)?.id);
  assert(!records.slice(0, -1).some(({ id }) => id === share.id));
  assert.equal(typeof share.data?.systemPrompt, "string");
  assert(Array.isArray(share.data?.tools));
  assert.equal(readFileSync(fixture.session, "utf8"), before);
});

await cliScenario("Batch 11 concurrent live session exports keep their conversations isolated", async (fixture) => {
  const other = join(fixture.root, "other.jsonl");
  const sources = [fixture.session, other];
  const prompts = ["FIRST-SESSION-EXPORT", "SECOND-SESSION-EXPORT"];
  for (const [index, path] of sources.entries()) {
    const run = await batch9Cli(fixture, ["--print", ...modelArgs, "--tools", "none", "--session", path, prompts[index]]);
    assert.equal(run.code, 0, run.stderr);
  }
  const outputs = sources.map((_, index) => join(fixture.root, `share-${index}.jsonl`));
  const runs = await Promise.all(sources.map((path, index) => batch9Cli(fixture, ["--export", path, outputs[index]])));
  for (const [index, run] of runs.entries()) {
    assert.equal(run.code, 0, run.stderr);
    const exported = readFileSync(outputs[index], "utf8");
    assert(exported.includes(prompts[index]));
    assert(!exported.includes(prompts[1 - index]));
    assert.equal(entriesOnDisk(outputs[index])[0].id, entriesOnDisk(sources[index])[0].id);
  }
});

await cliScenario("Batch 11 a persisted session uses the custom identity in its filename and header", async (fixture) => {
  const dir = join(fixture.root, "sessions");
  const id = "persisted-id";
  const path = await batch6SeedSession(fixture, fixture.root, dir, id);
  assert.match(basename(path), /_persisted-id\.jsonl$/);
  assert.equal(entriesOnDisk(path)[0].id, id);
  assert(entriesOnDisk(path).some(({ message }) => message?.role === "assistant"));
});

await cliScenario("Batch 11 --fork writes a separate session with the requested new identity", async (fixture) => {
  const dir = join(fixture.root, "sessions");
  const source = await batch6SeedSession(fixture, fixture.root, dir, "fork-source");
  const run = await batch9Cli(fixture, ["--print", ...modelArgs, "--session-dir", dir,
    "--fork", source, "--session-id", "fork-destination", "continue a copy"]);
  assert.equal(run.code, 0, run.stderr);
  const copy = readdirSync(dir).find((file) => file.endsWith("_fork-destination.jsonl"));
  assert(copy, readdirSync(dir).join("\n"));
  assert.equal(entriesOnDisk(join(dir, copy))[0].id, "fork-destination");
  assert.equal(entriesOnDisk(source)[0].id, "fork-source");
});

await cliScenario("Batch 11 a CLI session fork copies all existing entries intact", async (fixture) => {
  const dir = join(fixture.root, "sessions");
  const source = await batch6SeedSession(fixture, fixture.root, dir, "fork-source");
  const original = readFileSync(source, "utf8");
  const entries = entriesOnDisk(source).slice(1);
  const run = await batch9Cli(fixture, ["--print", ...modelArgs, "--session-dir", dir,
    "--fork", source, "--session-id", "fork-copy", "new message only in copy"]);
  assert.equal(run.code, 0, run.stderr);
  const copy = readdirSync(dir).find((file) => file.endsWith("_fork-copy.jsonl"));
  assert(copy, readdirSync(dir).join("\n"));
  assert.deepEqual(entriesOnDisk(join(dir, copy)).slice(1, entries.length + 1), entries);
  assert.equal(readFileSync(source, "utf8"), original);
});

await cliScenario("Batch 11 a zero-byte session is initialized with a valid header before append", async (fixture) => {
  writeFileSync(fixture.session, "");
  await withTimedRpc(fixture, async (rpc) => {
    const state = await rpc.command<{ sessionId: string }>("get_state");
    await rpc.prompt("write to previously empty file");
    const [header, ...entries] = entriesOnDisk(fixture.session);
    assert.equal(header.type, "session");
    assert.equal(header.id, state.sessionId);
    assert(entries.some(({ message }) => message?.role === "user"));
  });
});

await cliScenario("Batch 11 a previously blank session can be opened after initialization", async (fixture) => {
  writeFileSync(fixture.session, "");
  const args = ["--print", ...modelArgs, "--tools", "none", "--session", fixture.session];
  for (const prompt of ["initialize the file", "reopen the file"]) {
    const run = await batch9Cli(fixture, [...args, prompt]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requests.map(userText), [["initialize the file"], ["initialize the file", "reopen the file"]]);
  assert.equal(entriesOnDisk(fixture.session).filter(({ type }) => type === "session").length, 1);
});

await cliScenario("[#21075] Batch 11 a v1 session is migrated to linked entries on resume", async (fixture) => {
  const stamp = "2026-01-02T00:00:00.000Z";
  const v1 = [
    { type: "session", version: 1, id: "legacy-test", timestamp: stamp, cwd: fixture.root },
    { type: "message", timestamp: stamp, message: { role: "user", content: "legacy prompt" } },
    { type: "message", timestamp: stamp, message: { role: "assistant", content: [{ type: "text", text: "legacy answer" }],
      provider: "cli-test", model: "fixture", stopReason: "stop" } },
  ];
  writeFileSync(fixture.session, v1.map((record) => JSON.stringify(record)).join("\n") + "\n");
  await withTimedRpc(fixture, async (rpc) => {
    const { entries } = await rpc.command<{ entries: Batch11LinkedEntry[] }>("get_entries");
    const history = entries.filter(({ type }) => type === "message");
    assert.equal(history.length, 2);
    assert(history.every(({ id }) => id));
    assert.equal(history[0].parentId, null);
    assert.equal(history[1].parentId, history[0].id);
    await rpc.prompt("current prompt");
    assert.deepEqual(userText(fixture.requests[0]), ["legacy prompt", "current prompt"]);
  });
});

await cliScenario("Batch 11 forking at a user message writes the branch before the command returns", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("parent turn");
    await rpc.prompt("edit this turn");
    const source = entriesOnDisk(fixture.session);
    const forkPoint = source.filter(({ message }) => message?.role === "user").at(-1)!;
    const fork = await rpc.command<{ cancelled: boolean; text: string }>("fork", { entryId: forkPoint.id });
    assert.deepEqual(fork, { cancelled: false, text: "edit this turn" });
    const { sessionFile } = await rpc.command<{ sessionFile: string }>("get_state");
    assert.notEqual(sessionFile, fixture.session);
    const records = entriesOnDisk(sessionFile);
    const forkIndex = source.indexOf(forkPoint);
    assert.deepEqual(records.slice(1), source.slice(1, forkIndex));
  });
});

await cliScenario("Batch 11 resuming a model change uses the saved provider and ID", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "saved-model" });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.command("set_model", { provider: "cli-test", modelId: "saved-model" });
    await rpc.prompt("persist the model");
  });
  const run = await batch9Cli(fixture, ["--print", "--tools", "none", "--session", fixture.session, "use the saved model"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(fixture.requests.map((body) => JSON.parse(body).model), ["saved-model", "saved-model"]);
});

await cliScenario("[#19405] Batch 11 the reopened session restores the saved model and thinking entries", async (fixture) => {
  addFixtureModels(fixture, {}, { id: "reasoning-model", compat: { supportsReasoningEffort: true } });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.command("set_model", { provider: "cli-test", modelId: "reasoning-model" });
    await rpc.command("set_thinking_level", { level: "high" });
    await rpc.prompt("save thinking level");
  });
  const run = await batch9Cli(fixture, ["--print", "--tools", "none", "--session", fixture.session, "continue reasoning"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(fixture.requests.map((body) => {
    const { model, reasoning_effort } = JSON.parse(body);
    return [model, reasoning_effort];
  }), [["reasoning-model", "high"], ["reasoning-model", "high"]]);
});

await cliScenario("Batch 11 an appended custom entry is linked into the live session tree", async (fixture) => {
  extend(fixture, `export default pi => pi.registerCommand("record-entry", {
    handler: async () => pi.appendEntry("batch11-note", { label: "metadata in tree" }),
  });`);
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("first turn");
    const before = await rpc.command<Entries>("get_entries");
    assert.deepEqual(await rpc.command("prompt", { message: "/record-entry" }), { disposition: "handled" });
    const after = await rpc.command<{ entries: Batch11LinkedEntry[]; leafId: string }>("get_entries");
    const added = after.entries.at(-1)!;
    assert.equal(added.type, "custom");
    assert.equal(added.customType, "batch11-note");
    assert.equal(added.parentId, before.leafId);
    assert.equal(after.leafId, added.id);
    const tree = await rpc.command("get_tree");
    assert.match(JSON.stringify(tree), /metadata in tree/);
  });
});

await cliScenario("Batch 11 compaction summarizes conversation separately from the system instructions", async (fixture) => {
  updateSettings(fixture, { compaction: { enabled: false } });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("UNIQUE-OLD-CONVERSATION");
    await rpc.prompt("UNIQUE-KEPT-CONVERSATION");
    await rpc.command("compact", { keepTail: 1, customInstructions: "UNIQUE-COMPACTION-INSTRUCTIONS" });
    const summary = fixture.requests.at(-1)!;
    assert(summary.includes("UNIQUE-OLD-CONVERSATION"));
    assert(summary.includes("UNIQUE-COMPACTION-INSTRUCTIONS"));
    assert(!summary.includes(wireSystemPrompt(fixture, 0)));
  });
});

await cliScenario("Batch 11 retained assistant usage does not become the active context estimate after compaction", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    fixture.promptTokens = 700;
    await rpc.prompt("older context");
    fixture.promptTokens = 900;
    await rpc.prompt("keep the second answer");
    fixture.promptTokens = 25;
    await rpc.command("compact", { keepTail: 2 });
    const { tokens, contextUsage } = await rpc.command<Batch8Stats>("get_session_stats");
    assert.equal(tokens.input, 1625);
    assert.equal(contextUsage.tokens, null);
    const state = await rpc.command<{ messages: Frame[] }>("get_messages");
    assert(state.messages.some(({ role, usage }) => role === "assistant" && (usage as Frame)?.input === 900));
  });
});

await cliScenario("[#20102] Batch 11 built-in model requests use provider-level streaming compatibility", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = {
      baseUrl: providers["cli-test"].baseUrl, apiKey: "local-key",
      ...{ compat: { supportsUsageInStreaming: false, supportsStrictMode: false } },
    };
  });
  const run = await batch9Cli(fixture, ["--print", "--provider", "cerebras", "--model", "gpt-oss-120b", "--tools", "read", "--no-session", "hello"]);
  assert.equal(run.code, 0, run.stderr);
  const request = JSON.parse(fixture.requests[0]);
  assert.notEqual(request.stream_options?.include_usage, true);
  assert.equal(request.tools[0].function.name, "read");
  assert.notEqual(request.tools[0].function.strict, true);
});

await cliScenario("[#20115] Batch 11 sampling parameters merge with a model's selected thinking override", async (fixture) => {
  addFixtureModels(fixture, {
    samplingParams: { temperature: 1, top_p: 0.95 },
    samplingParamsByThinkingLevel: { low: { temperature: 0.6, top_p: 0.9 } },
  });
  batch9ConfigureModels(fixture, (providers) => {
    providers["cli-test"].modelOverrides = { fixture: { samplingParamsByThinkingLevel: { low: { temperature: 0.5 } } } };
  });
  for (const thinking of ["off", "low"]) {
    await batch9Print(fixture, ["--tools", "none", "--thinking", thinking]);
  }
  assert.deepEqual(fixture.requests.map((body) => {
    const { temperature, top_p } = JSON.parse(body);
    return [temperature, top_p];
  }), [[1, 0.95], [0.5, 0.9]]);
});

async function batch11FailedKey(fixture: CliFixture, key: string) {
  batch9ConfigureModels(fixture, (providers) => { providers["cli-test"].apiKey = key; });
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.response("prompt", { message: "will not reach the provider" });
    assert.equal(result.success, false);
    assert.match(String(result.error), /no API key.*cli-test/i);
    assert.deepEqual(fixture.requests, []);
  });
}

await cliScenario("Batch 11 a failing credential command supplies no key", async (fixture) => {
  await batch11FailedKey(fixture, "!printf local-key; exit 8");
});

await cliScenario("Batch 11 an absent credential command supplies no key", async (fixture) => {
  await batch11FailedKey(fixture, "!" + join(fixture.root, "command-does-not-exist"));
});

await cliScenario("Batch 11 an empty successful credential command supplies no key", async (fixture) => {
  await batch11FailedKey(fixture, "!printf '   '");
});

await cliScenario("[#20159] Batch 11 two provider credential commands resolve independently", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers["cli-test"].apiKey = "!printf key-for-first";
    providers["second-test"] = { ...providers["cli-test"], apiKey: "!printf key-for-second" };
  });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("first provider");
    await rpc.command("set_model", { provider: "second-test", modelId: "fixture" });
    await rpc.prompt("second provider");
    assert.deepEqual(fixture.requestHeaders.map((headers) => headers.get("authorization")),
      ["Bearer key-for-first", "Bearer key-for-second"]);
  });
});

await cliScenario("[#20184] Batch 11 a command-line key cannot resolve an ambiguous provider from stored auth", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers["other-test"] = { ...providers["cli-test"] };
  });
  writeAuth(fixture, { "cli-test": { type: "api_key", key: "stored-cli-key" } });
  const run = await batch9Cli(fixture, ["--print", "--no-session", "--model", "fixture", "--api-key", "override-key", "hello"]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /ambiguous/i);
  assert.match(run.stderr, /cli-test\/fixture/);
  assert.match(run.stderr, /other-test\/fixture/);
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#20187] Batch 11 supported thinking suffixes reach a fallback model request", async (fixture) => {
  addFixtureModels(fixture, { compat: { supportsReasoningEffort: true }, thinkingLevelMap: { xhigh: "xhigh", max: "max" } });
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  for (const level of levels) {
    const run = await batch9Cli(fixture, ["--print", "--model", `fixture:${level}`, "--no-session", "--tools", "none", "hello"]);
    assert.equal(run.code, 0, run.stderr);
  }
  assert.deepEqual(fixture.requests.map((body) => JSON.parse(body).reasoning_effort), [undefined, ...levels.slice(1)]);
});

await cliScenario("Batch 11 the model's bash tool applies the configured command prefix", async (fixture) => {
  updateSettings(fixture, { shellCommandPrefix: "export BATCH11_PREFIX=present" });
  mockTurns(fixture, { name: "bash", args: { command: 'printf "%s" "${BATCH11_PREFIX-unset}"' } }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "bash", "--no-session"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].isError, false);
  assert.deepEqual(tools[0].result.content, [{ type: "text", text: "present" }]);
});

await cliScenario("Batch 11 both all-argument spellings preserve the same quoted operands", async (fixture) => {
  await assertBatch10Expansion(fixture, "First <$@> and second <$ARGUMENTS>", 'one "two words"', "First <one two words> and second <one two words>");
});

await cliScenario("[#20883] Batch 11 a malformed JSONL command does not consume the next valid line", async (fixture) => {
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, "--no-session"],
    '{"broken":\n{"id":"next","type":"get_state"}\n');
  assert.equal(run.code, 0, run.stderr);
  const frames = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(frames.filter(({ id }) => id === "next").length, 1);
  const state = frames.find(({ id }) => id === "next");
  assert.equal(state.command, "get_state");
  assert.equal(state.success, true);
  assert.equal(state.data.model.id, "fixture");
});

await cliScenario("[#19703] Batch 11 closing RPC stdin flushes all queued responses", async (fixture) => {
  const commands = Array.from({ length: 200 }, (_, index) => ({ id: `state-${index}`, type: "get_state" }));
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, "--no-session"],
    commands.map((command) => JSON.stringify(command) + "\n").join(""));
  assert.equal(run.code, 0, run.stderr);
  const frames = run.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(frames.map(({ id }) => id), commands.map(({ id }) => id));
  assert(frames.every(({ command, success, data }) => command === "get_state" && success && data.model.id === "fixture"));
});

function batch11File(root: string, relativePath: string, content: string) {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function batch11Command(root: string, file: string, name: string) {
  return batch11File(root, file, `export default pi => pi.registerCommand(${JSON.stringify(name)}, {
    description: "Fixture command",
    handler: async () => {},
  });\n`);
}

async function batch11Commands(fixture: CliFixture, flags: string[] = []) {
  const [response] = await batch9Responses<{ commands: { name: string; path?: string; source: string }[] }>(
    fixture, ["--no-session", ...flags], [{ type: "get_commands" }],
  );
  assert.equal(response.success, true, JSON.stringify(response));
  return response.data.commands;
}

function batch11SkillFile(root: string, file: string, name: string) {
  return batch11File(root, file, `---\nname: ${name}\ndescription: ${name} fixture description\n---\nSkill body\n`);
}

await cliScenario("Batch 11 an extension path in user settings resolves relative to the agent directory", async (fixture) => {
  const path = batch11Command(fixture.agentDir, "custom/command.ts", "configured-command");
  updateSettings(fixture, { extensions: ["custom/command.ts"] });
  const commands = await batch11Commands(fixture);
  assert.equal(commands.find(({ name }) => name === "configured-command")?.path, path);
});

await cliScenario("Batch 11 a skill path in user settings is reported as a command", async (fixture) => {
  const path = batch11SkillFile(fixture.agentDir, "custom/configured-skill/SKILL.md", "configured-skill");
  updateSettings(fixture, { skills: ["custom/configured-skill"] });
  assert.deepEqual((await batch10Skills(fixture)).map(({ name, path }) => [name, path]), [["skill:configured-skill", path]]);
});

await cliScenario("Batch 11 approved project extension paths resolve relative to project settings", async (fixture) => {
  const path = batch11Command(fixture.root, ".pi/custom/command.ts", "project-path-command");
  batch11File(fixture.root, ".pi/settings.json", JSON.stringify({ extensions: ["custom/command.ts"] }));
  const commands = await batch11Commands(fixture, ["--approve"]);
  assert.equal(commands.find(({ name }) => name === "project-path-command")?.path, path);
});

function batch11Package(fixture: CliFixture, manifest: Frame = {}, filters: Frame = {}) {
  const root = join(fixture.root, "package");
  batch11File(root, "package.json", JSON.stringify({ name: "batch11-local", pi: manifest }));
  updateSettings(fixture, { packages: [{ source: root, ...filters }] });
  return root;
}

await cliScenario("Batch 11 a changelog-only manifest still discovers package extensions", async (fixture) => {
  const root = batch11Package(fixture, { changelogPath: "changes.md" });
  batch11File(root, "changes.md", "# Local changes\n");
  const path = batch11Command(root, "extensions/local.ts", "changelog-package-command");
  const commands = await batch11Commands(fixture);
  assert.equal(commands.find(({ name }) => name === "changelog-package-command")?.path, path);
});

await cliScenario("[#20411] Batch 11 a local package auto-discovers extensions and skills from its resource layout", async (fixture) => {
  const root = join(fixture.root, "layout");
  updateSettings(fixture, { packages: [root] });
  const command = batch11Command(root, "extensions/local.ts", "layout-command");
  const skill = batch11SkillFile(root, "skills/layout-skill/SKILL.md", "layout-skill");
  const commands = await batch11Commands(fixture);
  assert.equal(commands.find(({ name }) => name === "layout-command")?.path, command);
  assert.equal(commands.find(({ name }) => name === "skill:layout-skill")?.path, skill);
});

await cliScenario("Batch 11 package skill glob exclusions remove only the matched skill", async (fixture) => {
  const root = batch11Package(fixture, { skills: ["skills", "!**/excluded-skill"] });
  batch11SkillFile(root, "skills/good-skill/SKILL.md", "good-skill");
  batch11SkillFile(root, "skills/excluded-skill/SKILL.md", "excluded-skill");
  assert.deepEqual((await batch10Skills(fixture)).map(({ name }) => name), ["skill:good-skill"]);
});

await cliScenario("Batch 11 positive package skill globs expand nested skill directories", async (fixture) => {
  const root = batch11Package(fixture, { skills: ["plugins/*/skills"] });
  batch11SkillFile(root, "plugins/first/skills/first-skill/SKILL.md", "first-skill");
  batch11SkillFile(root, "plugins/second/skills/second-skill/SKILL.md", "second-skill");
  batch11SkillFile(root, "hidden/skills/hidden-skill/SKILL.md", "hidden-skill");
  assert.deepEqual((await batch10Skills(fixture)).map(({ name }) => name).sort(), ["skill:first-skill", "skill:second-skill"]);
});

await cliScenario("[#20470] Batch 11 user filters further restrict the resources allowed by a manifest", async (fixture) => {
  const root = batch11Package(fixture, { skills: ["included"] }, { skills: ["**", "!**/user-excluded"] });
  batch11SkillFile(root, "included/chosen-skill/SKILL.md", "chosen-skill");
  batch11SkillFile(root, "included/user-excluded/SKILL.md", "user-excluded");
  batch11SkillFile(root, "skills/manifest-excluded/SKILL.md", "manifest-excluded");
  assert.deepEqual((await batch10Skills(fixture)).map(({ name }) => name), ["skill:chosen-skill"]);
});

await cliScenario("Batch 11 package filters can force-include multiple explicitly named skills", async (fixture) => {
  const root = batch11Package(fixture, { skills: ["skills"] }, {
    skills: ["!**", "+skills/first-skill/SKILL.md", "+skills/third-skill/SKILL.md"],
  });
  for (const name of ["first-skill", "second-skill", "third-skill"]) {
    batch11SkillFile(root, `skills/${name}/SKILL.md`, name);
  }
  assert.deepEqual((await batch10Skills(fixture)).map(({ name }) => name).sort(), ["skill:first-skill", "skill:third-skill"]);
});

await cliScenario("Batch 11 an extension subdirectory loads index.ts without launching its helper", async (fixture) => {
  const root = batch11Package(fixture);
  const path = batch11Command(root, "extensions/group/index.ts", "index-entry");
  batch11Command(root, "extensions/group/helper.ts", "helper-entry");
  const commands = await batch11Commands(fixture);
  assert.equal(commands.find(({ name }) => name === "index-entry")?.path, path);
  assert(!commands.some(({ name }) => name === "helper-entry"));
});

await cliScenario("Batch 11 a subdirectory manifest selects its extension entry point", async (fixture) => {
  const root = batch11Package(fixture);
  const path = batch11Command(root, "extensions/group/main.ts", "manifest-entry");
  batch11Command(root, "extensions/group/helper.ts", "helper-entry");
  batch11File(root, "extensions/group/package.json", JSON.stringify({ pi: { extensions: ["./main.ts"] } }));
  const commands = await batch11Commands(fixture);
  assert.equal(commands.find(({ name }) => name === "manifest-entry")?.path, path);
  assert(!commands.some(({ name }) => name === "helper-entry"));
});

await cliScenario("Batch 11 package discovery loads both top-level and grouped extension entry points", async (fixture) => {
  const root = batch11Package(fixture);
  const entries = [
    batch11Command(root, "extensions/top.ts", "top-entry"),
    batch11Command(root, "extensions/group/index.ts", "group-entry"),
  ];
  const commands = await batch11Commands(fixture);
  assert.deepEqual(["top-entry", "group-entry"].map((name) => commands.find((command) => command.name === name)?.path), entries);
});

await cliScenario("Batch 11 a directory without an extension entry point stays inactive", async (fixture) => {
  const root = batch11Package(fixture);
  batch11Command(root, "extensions/no-index/helper.ts", "unexpected-helper");
  batch11Command(root, "extensions/top.ts", "positive-control");
  const commands = await batch11Commands(fixture);
  assert(commands.some(({ name }) => name === "positive-control"));
  assert(!commands.some(({ name }) => name === "unexpected-helper"));
});

async function batch11Git(fixture: CliFixture, args: string[]) {
  const git = Bun.spawn(["git", ...args], {
    cwd: fixture.root,
    env: { ...fixture.env, GIT_CONFIG_NOSYSTEM: "1" },
    stdout: "ignore", stderr: "pipe", stdin: "ignore",
  });
  const error = new Response(git.stderr).text();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const code = await Promise.race([
      git.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for Git fixture setup")), 10_000);
      }),
    ]);
    assert.equal(code, 0, await error);
  } finally {
    clearTimeout(timer);
    await stopParityChild(git);
    await error;
  }
}

async function batch11Worktree(fixture: CliFixture, nested: boolean) {
  const outer = join(fixture.root, "outer");
  const main = join(outer, "main");
  const worktree = join(nested ? main : outer, "work");
  mkdirSync(main, { recursive: true });
  await batch11Git(fixture, ["-C", main, "init", "-q"]);
  await batch11Git(fixture, ["-C", main, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--allow-empty", "-qm", "Fixture root"]);
  await batch11Git(fixture, ["-C", main, "worktree", "add", "-qb", "fixture-worktree", worktree]);
  const cwd = join(worktree, "src");
  mkdirSync(cwd);
  return { outer, main, worktree, cwd };
}

async function batch11Context(fixture: CliFixture, cwd: string) {
  const run = await batch9Cli(fixture, [...printArgs, "--approve", "--cwd", cwd, "read the project context"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(fixture.requests.length, 1);
  return wireSystemPrompt(fixture);
}

await cliScenario("Batch 11 nested worktree context takes priority over the main checkout copy", async (fixture) => {
  const { main, worktree, cwd } = await batch11Worktree(fixture, true);
  batch11File(main, "AGENTS.md", "MAIN-CONTEXT");
  batch11File(worktree, "AGENTS.md", "WORKTREE-CONTEXT");
  const context = await batch11Context(fixture, cwd);
  assert.match(context, /WORKTREE-CONTEXT/);
  assert.doesNotMatch(context, /MAIN-CONTEXT/);
});

await cliScenario("Batch 11 a worktree context symlink to the main file is included once", async (fixture) => {
  const { main, worktree, cwd } = await batch11Worktree(fixture, true);
  const mainContext = batch11File(main, "AGENTS.md", "SHARED-CONTEXT");
  symlinkSync(mainContext, join(worktree, "AGENTS.md"));
  const context = await batch11Context(fixture, cwd);
  assert.equal(context.match(/SHARED-CONTEXT/g)?.length, 1);
  assert(context.includes(join(worktree, "AGENTS.md")), context);
});

await cliScenario("Batch 11 matching context symlinks in a worktree and main checkout are deduplicated", async (fixture) => {
  const { outer, main, worktree, cwd } = await batch11Worktree(fixture, true);
  const shared = batch11File(outer, "shared.md", "SHARED-SYMLINK-CONTEXT");
  symlinkSync(shared, join(main, "AGENTS.md"));
  symlinkSync(shared, join(worktree, "AGENTS.md"));
  const context = await batch11Context(fixture, cwd);
  assert.equal(context.match(/SHARED-SYMLINK-CONTEXT/g)?.length, 1);
  assert(context.includes(join(worktree, "AGENTS.md")), context);
});

await cliScenario("Batch 11 nested worktrees inherit the main context when they have no local copy", async (fixture) => {
  const { main, cwd } = await batch11Worktree(fixture, true);
  batch11File(main, "AGENTS.md", "INHERITED-MAIN-CONTEXT");
  assert.match(await batch11Context(fixture, cwd), /INHERITED-MAIN-CONTEXT/);
});

await cliScenario("Batch 11 a sibling worktree keeps its unrelated parent context", async (fixture) => {
  const { main, outer, worktree, cwd } = await batch11Worktree(fixture, false);
  batch11File(main, "AGENTS.md", "SIBLING-MAIN-CONTEXT");
  batch11File(outer, "AGENTS.md", "PARENT-CONTEXT");
  batch11File(worktree, "AGENTS.md", "SIBLING-WORKTREE-CONTEXT");
  const context = await batch11Context(fixture, cwd);
  assert.match(context, /PARENT-CONTEXT[\s\S]*SIBLING-WORKTREE-CONTEXT/);
  assert.doesNotMatch(context, /SIBLING-MAIN-CONTEXT/);
});

await cliScenario("Batch 11 an ordinary Git checkout preserves ancestor instructions", async (fixture) => {
  const outside = join(fixture.root, "outer");
  const repo = join(outside, "repo");
  const cwd = join(repo, "src");
  mkdirSync(cwd, { recursive: true });
  await batch11Git(fixture, ["-C", repo, "init", "-q"]);
  batch11File(outside, "AGENTS.md", "OUTSIDE-CONTEXT");
  batch11File(repo, "AGENTS.md", "REPO-CONTEXT");
  batch11File(cwd, "AGENTS.md", "LEAF-CONTEXT");
  assert.match(await batch11Context(fixture, cwd), /OUTSIDE-CONTEXT[\s\S]*REPO-CONTEXT[\s\S]*LEAF-CONTEXT/);
});

await cliScenario("Batch 11 stale gitdir metadata does not interrupt ancestor context loading", async (fixture) => {
  const repo = join(fixture.root, "repo");
  const cwd = join(repo, "src");
  mkdirSync(cwd, { recursive: true });
  batch11File(repo, ".git", `gitdir: ${join(fixture.root, "missing-gitdir")}\n`);
  batch11File(repo, "AGENTS.md", "STALE-GITDIR-CONTEXT");
  batch11File(cwd, "AGENTS.md", "LEAF-CONTEXT");
  assert.match(await batch11Context(fixture, cwd), /STALE-GITDIR-CONTEXT[\s\S]*LEAF-CONTEXT/);
});

// Batch 12: live CLI diagnostics, prompt templates, and session behavior.

await cliScenario("Batch 12 mixed all-argument substitutions expand within one line", async (fixture) => {
  await assertBatch10Expansion(fixture, "$@ and $ARGUMENTS", "a b", "a b and a b");
});

await cliScenario("Batch 12 the named wildcard substitutes a single operand", async (fixture) => {
  await assertBatch10Expansion(fixture, "Test: $ARGUMENTS", "only", "Test: only");
});

await cliScenario("Batch 12 the short wildcard substitutes a single operand", async (fixture) => {
  await assertBatch10Expansion(fixture, "Test: $@", "only", "Test: only");
});

await cliScenario("Batch 12 swapping wildcard spellings preserves the expansion", async (fixture) => {
  batch11File(fixture.agentDir, "prompts/short-first.md", "$@ and $ARGUMENTS");
  batch11File(fixture.agentDir, "prompts/long-first.md", "$ARGUMENTS and $@");
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("/short-first x y z");
    await rpc.prompt("/long-first x y z");
  });
  assert.deepEqual(fixture.requests.map((body) => userText(body).at(-1)), ["x y z and x y z", "x y z and x y z"]);
});

await cliScenario("Batch 12 a template command with no arguments leaves positions empty", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: [$1][$2][$@]", "", "Args: [][][]");
});

await cliScenario("Batch 12 newlines delimit unquoted template arguments", async (fixture) => {
  await assertBatch10Expansion(fixture, "$1 / $2 / $3 / $4 / $5 / $6", "label-2\n\nHere is some description #2.",
    "label-2 / Here / is / some / description / #2.");
});

await cliScenario("Batch 12 trailing command whitespace does not create an argument", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2><$3><$4>", "a b c   ", "Args: <a><b><c><>");
});

await cliScenario("Batch 12 leading argument whitespace does not create an argument", async (fixture) => {
  await assertBatch10Expansion(fixture, "Args: <$1><$2><$3>", "   a b c", "Args: <a><b><c>");
});

await cliScenario("Batch 12 invalid template frontmatter is diagnosed and valid siblings load", async (fixture) => {
  batch11File(fixture.agentDir, "prompts/invalid.md", "---\ndescription: Broken: unquoted colon\n---\nDo something.");
  batch11File(fixture.agentDir, "prompts/valid.md", "Valid prompt content.");
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, "--no-session"], '{"type":"get_commands","id":"commands"}\n');
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /invalid\.md/);
  assert.match(run.stderr, /line 1, column 14/);
  const response = run.stdout.trim().split("\n").map((line) => JSON.parse(line)).find(({ id }) => id === "commands");
  assert.equal(response?.success, true);
  const names = response.data.commands.map(({ name }: { name: string }) => name);
  assert(names.includes("valid"));
  assert(!names.includes("invalid"));
});

async function batch12Shell(fixture: CliFixture, path: string) {
  const shell = join(fixture.env.HOME, "bin", "session-shell");
  mkdirSync(dirname(shell));
  writeFileSync(shell, "#!/bin/sh\nprintf 'configured shell: '; exec /bin/bash \"$@\"\n", { mode: 0o755 });
  updateSettings(fixture, { shellPath: path });
  const { tools } = await runToolJson(fixture, ["--tools", "bash", "--no-session"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].isError, false);
  return tools[0].result.content;
}

await cliScenario("Batch 12 the configured absolute shell path runs the model command", async (fixture) => {
  mockTurns(fixture, { name: "bash", args: { command: "printf absolute" } }, "done");
  const content = await batch12Shell(fixture, join(fixture.env.HOME, "bin/session-shell"));
  assert.deepEqual(content, [{ type: "text", text: "configured shell: absolute" }]);
});

await cliScenario("Batch 12 the model uses a home-relative configured shell", async (fixture) => {
  mockTurns(fixture, { name: "bash", args: { command: "printf home" } }, "done");
  const content = await batch12Shell(fixture, "~/bin/session-shell");
  assert.deepEqual(content, [{ type: "text", text: "configured shell: home" }]);
});

await cliScenario("Batch 12 a missing configured shell is reported as an error", async (fixture) => {
  const path = join(fixture.root, "missing", "bash");
  updateSettings(fixture, { shellPath: path });
  mockTurns(fixture, { name: "bash", args: { command: "printf never-ran" } }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "bash", "--no-session"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].isError, true);
  assert.match(JSON.stringify(tools[0].result.content), /shell path not found/i);
  assert(JSON.stringify(tools[0].result.content).includes(path));
});

await cliScenario("Batch 12 RPC discovers a valid skill and its description", async (fixture) => {
  const path = batch11File(fixture.agentDir, "skills/valid-skill/SKILL.md",
    "---\nname: valid-skill\ndescription: A valid skill for testing purposes.\n---\nContent");
  assert.deepEqual(await batch10Skills(fixture), [{
    name: "skill:valid-skill", description: "A valid skill for testing purposes.", path, source: "skill",
  }]);
});

await cliScenario("Batch 12 RPC discovers every skill across a nested directory", async (fixture) => {
  const names = ["notes", "search", "review", "verify", "summary", "report"];
  for (const name of names) {
    batch11SkillFile(fixture.agentDir, `skills/group/${name}/SKILL.md`, name);
  }
  assert.deepEqual((await batch10Skills(fixture)).map(({ name }) => name).sort(),
    names.map((name) => `skill:${name}`).sort());
});

await cliScenario("Batch 12 an absent default skill directory yields no commands", async (fixture) => {
  assert(!existsSync(join(fixture.agentDir, "skills")));
  assert.deepEqual(await batch10Skills(fixture), []);
});

await cliScenario("Batch 12 disable-model-invocation hides the skill from the model and retains its command", async (fixture) => {
  const path = batch11File(fixture.agentDir, "skills/manual-only/SKILL.md",
    "---\nname: manual-only\ndescription: Manual only fixture.\ndisable-model-invocation: true\n---\nContent");
  assert.equal((await batch10Skills(fixture)).find(({ name }) => name === "skill:manual-only")?.path, path);
  const visible = batch10Skill(fixture, "Visible sibling");
  await batch9Print(fixture, ["--tools", "read"]);
  const prompt = wireSystemPrompt(fixture);
  assert(prompt.includes(`<location>${visible}</location>`));
  assert.doesNotMatch(prompt, /manual-only|Manual only fixture/);
});

await cliScenario("Batch 12 skills are available to the model by default", async (fixture) => {
  const path = batch10Skill(fixture, "Default model-visible skill");
  await batch9Print(fixture, ["--tools", "read"]);
  assert(wireSystemPrompt(fixture).includes(`<location>${path}</location>`));
});

await cliScenario("Batch 12 no discovered skills yields no skills XML", async (fixture) => {
  await batch9Print(fixture, ["--tools", "read"]);
  assert.doesNotMatch(wireSystemPrompt(fixture), /available_skills/);
});

await cliScenario("Batch 12 the provider receives skill names, descriptions and paths as XML", async (fixture) => {
  const path = batch10Skill(fixture, "A test skill.");
  await batch9Print(fixture, ["--tools", "read"]);
  const prompt = wireSystemPrompt(fixture);
  const skills = prompt.match(/<available_skills>([\s\S]+)<\/available_skills>/)?.[1];
  assert(skills);
  assert.match(skills, /<skill>[\s\S]*<name>check-it<\/name>[\s\S]*<description>A test skill\.<\/description>[\s\S]*<\/skill>/);
  assert(skills.includes(`<location>${path}</location>`));
});

await cliScenario("Batch 12 --skill loads a file outside the default resource directories", async (fixture) => {
  const path = batch11SkillFile(fixture.root, "explicit/custom/SKILL.md", "custom");
  assert.deepEqual(await batch10Skills(fixture), []);
  assert.deepEqual((await batch10Skills(fixture, ["--skill", dirname(path)])).map(({ name, path }) => [name, path]),
    [["skill:custom", path]]);
});

await cliScenario("Batch 12 a missing explicit skill path emits a warning", async (fixture) => {
  const path = join(fixture.root, "missing-skill");
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, "--no-session", "--skill", path],
    '{"type":"get_commands","id":"commands"}\n');
  assert.equal(run.code, 0, run.stderr);
  assert(run.stderr.includes(path));
  assert.match(run.stderr, /does not exist|not found/i);
  const response = run.stdout.trim().split("\n").map((line) => JSON.parse(line)).find(({ id }) => id === "commands");
  assert.equal(response?.success, true);
  assert.deepEqual(response.data.commands.filter(({ source }: { source: string }) => source === "skill"), []);
});

await cliScenario("Batch 12 explicit tilde and absolute skill paths resolve to the same resource", async (fixture) => {
  const path = batch11SkillFile(fixture.env.HOME, "custom-skills/home-skill/SKILL.md", "home-skill");
  const absolute = await batch10Skills(fixture, ["--skill", dirname(path)]);
  const relative = await batch10Skills(fixture, ["--skill", "~/custom-skills/home-skill"]);
  assert.deepEqual(absolute.map(({ name, path }) => [name, path]), [["skill:home-skill", path]]);
  assert.deepEqual(relative, absolute);
});

await cliScenario("Batch 12 skill scanning respects ignore rules", async (fixture) => {
  batch11File(fixture.agentDir, "skills/.gitignore", "venv\n__pycache__\n");
  const good = batch11SkillFile(fixture.agentDir, "skills/good-skill/SKILL.md", "good-skill");
  batch11SkillFile(fixture.agentDir, "skills/venv/bad-skill/SKILL.md", "bad-skill");
  updateSettings(fixture, { skills: ["skills"] });
  assert.deepEqual((await batch10Skills(fixture)).map(({ path }) => path), [good]);
});

await cliScenario("[case-20404] Batch 12 an explicit extension loads from its absolute local path", async (fixture) => {
  const path = batch11Command(fixture.root, "extension.ts", "explicit-local");
  const commands = await batch11Commands(fixture, ["--extension", path]);
  assert.equal(commands.find(({ name }) => name === "explicit-local")?.path, path);
});

await cliScenario("Batch 12 a symlinked agent directory shares a single ancestor context", async (fixture) => {
  const shared = join(fixture.root, "shared");
  const cwd = join(shared, "project");
  mkdirSync(cwd, { recursive: true });
  batch11File(shared, "AGENTS.md", "UNIQUE-SHARED-CONTEXT");
  for (const config of ["settings.json", "models.json"]) {
    symlinkSync(join(fixture.agentDir, config), join(shared, config));
  }
  const agent = join(fixture.root, "linked-agent");
  symlinkSync(shared, agent);
  const run = await batch9Cli(fixture, [...printArgs, "--approve", "--cwd", cwd, "inspect context"], "",
    { PI_CODING_AGENT_DIR: agent });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(wireSystemPrompt(fixture).match(/UNIQUE-SHARED-CONTEXT/g)?.length, 1);
  assert(wireSystemPrompt(fixture).includes(join(agent, "AGENTS.md")));
});

await cliScenario("[#19208] Batch 12 logging out one provider preserves other stored credentials", async (fixture) => {
  const credentials = {
    radius: oauthCredential,
    openai: { type: "api_key", key: "openai-key" },
    google: { type: "api_key", key: "google-key" },
  };
  writeAuth(fixture, credentials);
  const run = await batch9Cli(fixture, ["auth", "logout", "radius"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.agentDir, "auth.json"), "utf8")), {
    openai: credentials.openai, google: credentials.google,
  });
});

await cliScenario("[#19466] Batch 12 printing an expired OAuth credential refreshes it first", async (fixture) => {
  writeAuth(fixture, { "openai-codex": { ...oauthCredential, expires: 1 } });
  await withRefreshServer(async (env, requests) => {
    const run = await batch9Cli(fixture, ["auth", "print-bearer-token", "--provider", "openai-codex"], "", env);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout.trim(), "refreshed-access");
    assert.deepEqual(requests.map((request) => request.get("refresh_token")), ["test-refresh"]);
    const stored = JSON.parse(readFileSync(join(fixture.agentDir, "auth.json"), "utf8"));
    assert.equal(stored["openai-codex"].access, "refreshed-access");
  });
});

await cliScenario("[#20160] Batch 12 a failed key command runs again on the next credential lookup", async (fixture) => {
  const path = join(fixture.root, "failed-credential-calls");
  batch9ConfigureModels(fixture, (providers) => {
    providers["cli-test"].apiKey = `!printf 'attempt\\n' >> '${path}'; exit 1`;
  });
  for (const count of [1, 2]) {
    const run = await batch9Cli(fixture, ["auth", "print-api-key", "--provider", "cli-test"]);
    assert.notEqual(run.code, 0);
    assert.equal(run.stdout.trim(), "");
    assert.equal(readFileSync(path, "utf8"), "attempt\n".repeat(count));
  }
});

await cliScenario("[#20769] Batch 12 auth check avoids fuzzy matching partial provider IDs", async (fixture) => {
  writeAuth(fixture, { "openai-codex": oauthCredential });
  const run = await batch9Cli(fixture, ["auth", "check", "--json", "--provider", "openai-code"]);
  const { status, reason } = JSON.parse(run.stdout);
  assert.deepEqual({ status, reason }, { status: "not_ready", reason: "provider_not_found" });
});

await cliScenario("Batch 12 default and exact custom system prompts preserve their preamble", async (fixture) => {
  await batch9Print(fixture, []);
  assert(wireSystemPrompt(fixture).startsWith("You are a coding assistant running inside Mito, the terminal coding agent harness of the Marrow stack (mito, cyto, ribo, ribod)."));
  await batch9Print(fixture, ["--system-prompt", "You are Exact."]);
  assert(wireSystemPrompt(fixture).startsWith("You are Exact.\n\n"));
});

function batch12ExtensionTool(fixture: CliFixture, tool: string, defaultActive = true) {
  return batch11File(fixture.agentDir, `extensions/${tool}.ts`, `export default pi => pi.registerTool({
    name: "${tool}", label: "${tool}", description: "Fixture tool ${tool}",
    defaultActive: ${defaultActive},
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "${tool} ran" }] }),
  });`);
}

await cliScenario("Batch 12 different extensions register independently callable tools", async (fixture) => {
  batch12ExtensionTool(fixture, "tool_a");
  batch12ExtensionTool(fixture, "tool_b");
  mockTurns(fixture, { name: "tool_a", args: {} }, { name: "tool_b", args: {} }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "tool_a,tool_b", "--no-session"]);
  assert.deepEqual(tools.map(({ toolName, isError }) => [toolName, isError]), [["tool_a", false], ["tool_b", false]]);
  assert.deepEqual(tools.map(({ result }) => result.content[0]?.text), ["tool_a ran", "tool_b ran"]);
});

await cliScenario("Batch 12 explicit extension loading excludes undisclosed tools when discovery is disabled", async (fixture) => {
  batch12ExtensionTool(fixture, "discovered");
  const explicit = batch12ExtensionTool(fixture, "explicit");
  const tools = await batch9Print(fixture, ["--no-extensions", "-e", explicit, "--tools", "explicit,discovered"]);
  assert.deepEqual(tools, ["explicit"]);
});

await cliScenario("Batch 12 disabling discovery with no explicit paths loads no extension tools", async (fixture) => {
  batch12ExtensionTool(fixture, "discovered");
  assert.deepEqual(await batch9Print(fixture, ["--no-extensions", "--tools", "none"]), []);
});

await cliScenario("Batch 12 an extension tool without a parameter schema is rejected", async (fixture) => {
  extend(fixture, `export default pi => pi.registerTool({
    name: "noop", label: "No-op", description: "Do nothing",
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  });`);
  const run = await batch9Cli(fixture, [...printArgs, "hello"]);
  assert.match(run.stderr, /Tool "noop".*must define an object parameter schema/);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(wireTools(modelRequest(fixture)), []);
});

await cliScenario("Batch 12 RPC lists commands from both loaded extensions", async (fixture) => {
  const first = batch11Command(fixture.agentDir, "extensions/a.ts", "cmd-a");
  const second = batch11Command(fixture.agentDir, "extensions/b.ts", "cmd-b");
  const commands = (await batch11Commands(fixture)).filter(({ name }) => name.startsWith("cmd-"));
  assert.deepEqual(commands.map(({ name, path }) => [name, path]), [["cmd-a", first], ["cmd-b", second]]);
});

await cliScenario("[case-19638] Batch 12 extension contexts report print mode without a UI", async (fixture) => {
  const path = join(fixture.root, "extension-context.json");
  extend(fixture, `import { writeFileSync } from "node:fs";
    export default pi => pi.registerCommand("context-info", {
      handler: async (_args, ctx) => writeFileSync(${JSON.stringify(path)}, JSON.stringify({ mode: ctx.mode, hasUI: ctx.hasUI })),
    });`);
  const run = await batch9Cli(fixture, [...printArgs, "/context-info"]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { mode: "print", hasUI: false });
});

await cliScenario("Batch 12 a throwing user_bash hook prevents the shell from running", async (fixture) => {
  extend(fixture, `export default pi => pi.on("user_bash", () => { throw new Error("Routing failed"); });`);
  await withTimedRpc(fixture, async (rpc) => {
    const response = await rpc.response("bash", { command: "touch shell-was-run" });
    assert.equal(response.success, false);
    assert.match(String(response.error), /Routing failed/);
    assert(rpc.transcript.some(({ type, event, error }) =>
      type === "extension_error" && event === "user_bash" && String(error).includes("Routing failed")));
    assert(!existsSync(join(fixture.root, "shell-was-run")));
  });
});

await cliScenario("Batch 12 chained startup hooks see the preceding system prompt update", async (fixture) => {
  for (const [name, suffix] of [["a", "first"], ["b", "second"]]) {
    batch11File(fixture.agentDir, `extensions/${name}.ts`, `export default pi =>
      pi.on("before_agent_start", async (_event, ctx) => ({
        systemPrompt: ctx.getSystemPrompt() + ${JSON.stringify("\n" + suffix)},
      }));`);
  }
  await batch9Print(fixture, ["--system-prompt", "base"]);
  assert.match(wireSystemPrompt(fixture), /^base[\s\S]*\nfirst\nsecond$/);
});

await cliScenario("Batch 12 a tool modifier activates an otherwise inactive extension tool", async (fixture) => {
  batch12ExtensionTool(fixture, "inactive_tool", false);
  updateSettings(fixture, { defaultTools: ["read", "bash", "edit"] });
  assert.deepEqual(await batch9Print(fixture, []), ["bash", "edit", "read"]);
  assert.deepEqual(await batch9Print(fixture, ["--tools", "+inactive_tool"]), ["bash", "edit", "inactive_tool", "read"]);
});

await cliScenario("Batch 12 the bash result includes output from its prefix and the command", async (fixture) => {
  updateSettings(fixture, { shellCommandPrefix: "printf 'prefix-output\\n'" });
  mockTurns(fixture, { name: "bash", args: { command: "printf 'command-output\\n'" } }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "bash", "--no-session"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].isError, false);
  assert.equal(tools[0].result.content[0]?.text?.trim(), "prefix-output\ncommand-output");
});

await cliScenario("Batch 12 RPC bash saves full output when it exceeds the line limit", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.command<{ output: string; truncated: boolean; fullOutputPath: string }>("bash", {
      command: "seq 3000",
    });
    assert.equal(result.truncated, true);
    assert(result.fullOutputPath);
    assert.deepEqual(readFileSync(result.fullOutputPath, "utf8").trimEnd().split("\n"),
      Array.from({ length: 3000 }, (_, i) => String(i + 1)));
  });
});

await cliScenario("Batch 12 the model's bash tool writes the full output before returning its path", async (fixture) => {
  mockTurns(fixture, { name: "bash", args: { command: "seq 3000" } }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "bash", "--no-session"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].isError, false);
  const path = (tools[0].result as ToolEnd["result"] & { details?: { fullOutputPath: string } }).details?.fullOutputPath;
  assert(path);
  assert.deepEqual(readFileSync(path, "utf8").trimEnd().split("\n"), Array.from({ length: 3000 }, (_, i) => String(i + 1)));
});

await cliScenario("Batch 12 line-truncated bash results link to the complete output", async (fixture) => {
  mockTurns(fixture, { name: "bash", args: { command: "seq 3000" } }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "bash", "--no-session"]);
  assert.equal(tools.length, 1);
  const result = tools[0].result as ToolEnd["result"] & {
    details: { fullOutputPath: string; truncation: { truncated: boolean; truncatedBy: string } };
  };
  assert.equal(result.details.truncation.truncated, true);
  assert.equal(result.details.truncation.truncatedBy, "lines");
  assert.match(result.content[0]?.text ?? "", /\[Showing lines \d+-\d+ of 3000\. Full output: /);
  assert(result.content[0]?.text?.includes(result.details.fullOutputPath));
  const contents = readFileSync(result.details.fullOutputPath, "utf8");
  assert(contents.startsWith("1\n2\n3\n"));
  assert(contents.endsWith("2998\n2999\n3000\n"));
});

await cliScenario("Batch 12 the edit tool matches LF search text in a CRLF file", async (fixture) => {
  const path = batch11File(fixture.root, "crlf-test.txt", "line one\r\nline two\r\nline three\r\n");
  mockTurns(fixture, { name: "edit", args: { path, edits: [{ oldText: "line two\n", newText: "replaced line\n" }] } }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "edit", "--no-session"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].isError, false);
  assert.match(tools[0].result.content[0]?.text ?? "", /Successfully replaced/);
  assert.equal(readFileSync(path, "utf8"), "line one\r\nreplaced line\r\nline three\r\n");
});

await cliScenario("[#21526] Batch 12 queued input is removed from the pending count at delivery", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    const gate = Promise.withResolvers<void>();
    fixture.hold = gate.promise;
    try {
      await rpc.command("prompt", { message: "hold in first turn" });
      await waitUntil(() => fixture.requests.length === 1, "first provider request");
      await rpc.command("steer", { message: "queued" });
      assert.equal((await rpc.command<Frame>("get_state")).pendingMessageCount, 1);
    } finally {
      gate.resolve();
    }
    const start = await rpc.waitFor(({ type, message }) => type === "message_start"
      && (message as Frame)?.role === "user" && JSON.stringify(message).includes("queued"), "steering delivery");
    assert.equal((await rpc.command<Frame>("get_state")).pendingMessageCount, 0);
    assert.match(JSON.stringify(start.message), /queued/);
    await rpc.waitFor(({ type }) => type === "agent_settled", "settlement after steering");
    assert.deepEqual(userText(fixture.requests.at(-1)!), ["hold in first turn", "queued"]);
  });
});

await cliScenario("Batch 12 an auto-discovered extension command invokes its handler", async (fixture) => {
  const marker = join(fixture.root, "command-invoked");
  const path = batch11File(fixture.agentDir, "extensions/command.ts", `import { writeFileSync } from "node:fs";
    export default pi => pi.registerCommand("test", {
      handler: async (args) => writeFileSync(${JSON.stringify(marker)}, args),
    });`);
  await withTimedRpc(fixture, async (rpc) => {
    const { commands } = await rpc.command<{ commands: Frame[] }>("get_commands");
    assert.equal(commands.find(({ name }) => name === "test")?.path, path);
    assert.deepEqual(await rpc.command("prompt", { message: "/test operand" }), { disposition: "handled" });
    assert.equal(readFileSync(marker, "utf8"), "operand");
  });
});

await cliScenario("Batch 12 a discovered extension tool is advertised and callable", async (fixture) => {
  batch12ExtensionTool(fixture, "custom_tool");
  mockTurns(fixture, { name: "custom_tool", args: {} }, "done");
  const { tools } = await runToolJson(fixture, ["--tools", "custom_tool", "--no-session"]);
  assert.deepEqual(wireTools(modelRequest(fixture, 0)).map(({ name }) => name), ["custom_tool"]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].isError, false);
  assert.equal(tools[0].result.content[0]?.text, "custom_tool ran");
});

await cliScenario("Batch 12 the configured extension list loads a file outside default discovery", async (fixture) => {
  const path = batch11Command(fixture.root, "extra/my-ext.ts", "explicit-settings-extension");
  assert(!(await batch11Commands(fixture)).some(({ name }) => name === "explicit-settings-extension"));
  updateSettings(fixture, { extensions: [path] });
  assert.equal((await batch11Commands(fixture)).find(({ name }) => name === "explicit-settings-extension")?.path, path);
});

await cliScenario("Batch 12 a persisted print session emits only the response on piped stdout", async (fixture) => {
  const run = await batch9Cli(fixture, ["--print", ...modelArgs, "--session", fixture.session, "hello"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loopback reply");
  assert(existsSync(fixture.session));
});

await cliScenario("[#19739] Batch 12 an in-memory terminal session exits without a resume command", async (fixture) => {
  let output = () => "";
  await batch9Tui(fixture, ["--no-session"], async (terminal) => {
    output = terminal.output;
    terminal.write("hello\r");
    await terminal.waitFor("loopback reply");
  });
  assert.equal(fixture.requests.length, 1);
  assert.doesNotMatch(output(), /To resume this session:|--session-id\s/);
});

await cliScenario("[case-21661] Batch 12 a terminal shutdown signal leaves the resume hint unprinted", async (fixture) => {
  await withTui(fixture, async (tui) => {
    await tui.waitFor("cli-test/fixture");
    tui.write("persist this turn\r");
    await tui.waitFor("loopback reply");
    tui.signal("SIGTERM");
    assert.equal(await tui.exited, 0);
    assert.doesNotMatch(tui.output(), /To resume this session:/);
  });
  assert.equal(fixture.requests.length, 1);
});

await cliScenario("Batch 12 list --approve includes the project's configured packages", async (fixture) => {
  batch11File(fixture.root, ".pi/settings.json", JSON.stringify({ packages: ["npm:@project/pkg"] }));
  const run = await batch9Cli(fixture, ["list", "--approve"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Project packages:/);
  assert.match(run.stdout, /npm:@project\/pkg/);
  assert.doesNotMatch(run.stdout, /No packages installed/);
});

await cliScenario("Batch 12 list honors the default approval policy for project packages", async (fixture) => {
  batch11File(fixture.root, ".pi/settings.json", JSON.stringify({ packages: ["npm:@project/pkg"] }));
  updateSettings(fixture, { defaultProjectTrust: "always" });
  const run = await batch9Cli(fixture, ["list"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Project packages:/);
  assert.match(run.stdout, /npm:@project\/pkg/);
});

await cliScenario("Batch 12 an untrusted project cannot install into project settings", async (fixture) => {
  batch11File(fixture.root, "local-package/package.json", '{"name":"local-package"}');
  const settings = batch11File(fixture.root, ".pi/settings.json", "{}");
  const run = await batch9Cli(fixture, ["install", "-l", "./local-package", "--no-approve"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Project is not trusted.*--approve/);
  assert.equal(readFileSync(settings, "utf8"), "{}");
});

await cliScenario("Batch 12 --offline suppresses an explicit version lookup", async (fixture) => {
  const run = await batch9Cli(fixture, ["--offline", "version-check"], "", { PI_OFFLINE: "" });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout + run.stderr, /offline|skipp/i);
});

await cliScenario("Batch 12 offline resource discovery skips an uninstalled package and loads local prompts", async (fixture) => {
  updateSettings(fixture, { packages: ["npm:@example/not-installed"] });
  batch11File(fixture.agentDir, "prompts/local.md", "Local prompt.");
  const commands = await batch11Commands(fixture, ["--offline"]);
  assert(commands.some(({ name, source }) => name === "local" && source === "prompt"));
  assert(!existsSync(join(fixture.agentDir, "npm")));
});

await cliScenario("Batch 12 an offline extension update skips package checks", async (fixture) => {
  updateSettings(fixture, { packages: ["npm:@example/not-installed"] });
  const run = await batch9Cli(fixture, ["update", "--extensions", "--offline"], "", { PI_OFFLINE: "" });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout + run.stderr, /offline|skipp/i);
  assert(!existsSync(join(fixture.agentDir, "npm")));
});

await cliScenario("Batch 12 HTML export renders the same system instructions sent to the provider", async (fixture) => {
  const prompt = "Keep the exported summary concise.";
  const run = await batch9Cli(fixture, ["--print", ...modelArgs, "--tools", "none", "--system-prompt", prompt,
    "--session", fixture.session, "hello"]);
  assert.equal(run.code, 0, run.stderr);
  assert(wireSystemPrompt(fixture).startsWith(prompt));
  const path = join(fixture.root, "view.html");
  await withTimedRpc(fixture, async (rpc) => {
    assert.deepEqual(await rpc.command("export_html", { outputPath: path }), { path });
  });
  const html = readFileSync(path, "utf8");
  const article = html.match(/<article[^>]+data-role="system"[\s\S]*?<\/article>/)?.[0];
  assert(article, "The exported transcript has no rendered system message");
  assert(article.includes(prompt));
  assert(article.includes(wireSystemPrompt(fixture).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")));
});

await cliScenario("[case-21070] Batch 12 a complete in-memory RPC conversation leaves no session file", async (fixture) => {
  const input = '{"id":"prompt","type":"prompt","message":"temporary question"}\n';
  const run = await batch9Cli(fixture, ["--mode", "rpc", ...modelArgs, "--no-session"], input);
  assert.equal(run.code, 0, run.stderr);
  const events = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert(events.some(({ type, message }) => type === "message_end" && message?.role === "assistant"));
  assert.deepEqual(fixture.requests.map(userText), [["temporary question"]]);
  const paths = readdirSync(fixture.agentDir, { recursive: true }) as string[];
  assert.deepEqual(paths.filter((path) => path.endsWith(".jsonl")), []);
});

await cliScenario("Batch 12 opening an existing session uses the header's session identity", async (fixture) => {
  const cwd = join(fixture.root, "stored");
  mkdirSync(cwd);
  const header = { type: "session", id: "stored-session", cwd, version: 3, timestamp: "2026-01-02T00:00:00.000Z" };
  writeFileSync(fixture.session, JSON.stringify(header) + "\n");
  await withTimedRpc(fixture, async (rpc) => {
    const state = await rpc.command<Frame>("get_state");
    assert.equal(state.sessionId, "stored-session");
    assert.equal(state.sessionFile, fixture.session);
    await rpc.prompt("continue stored conversation");
  });
  assert.deepEqual(entriesOnDisk(fixture.session)[0], header);
});

await cliScenario("[#19644] Batch 12 a valid user_bash result override is returned without running the command", async (fixture) => {
  extend(fixture, `export default pi => pi.on("user_bash", () => ({
    result: { output: "handled", exitCode: 0, cancelled: false, truncated: false },
  }));`);
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.command("bash", { command: "touch shell-was-run" });
    assert.deepEqual(result, { output: "handled", exitCode: 0, cancelled: false, truncated: false });
    assert(!existsSync(join(fixture.root, "shell-was-run")));
  });
});

await cliScenario("Batch 12 a user-only session has no measured assistant token usage", async (fixture) => {
  const timestamp = "2026-01-02T00:00:00.000Z";
  const records = [
    { type: "session", version: 3, id: "before-assistant", timestamp, cwd: fixture.root },
    { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "Hello" } },
  ];
  writeFileSync(fixture.session, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  await withTimedRpc(fixture, async (rpc) => {
    const stats = await rpc.command<Batch8Stats & { assistantMessages: number; userMessages: number }>("get_session_stats");
    assert.equal(stats.userMessages, 1);
    assert.equal(stats.assistantMessages, 0);
    assert.equal(stats.tokens.input, 0);
    assert.equal(stats.tokens.output, 0);
  });
});

await cliScenario("[#19491] Batch 12 an explicit tool allowlist replaces a recorded loadout on resume", async (fixture) => {
  const args = ["--print", ...modelArgs, "--session", fixture.session];
  const first = await batch9Cli(fixture, [...args, "--tools", "read,bash", "first turn"]);
  assert.equal(first.code, 0, first.stderr);
  const second = await batch9Cli(fixture, [...args, "--tools", "read,write", "after resume"]);
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(wireTools(modelRequest(fixture, 0)).map(({ name }) => name).sort(), ["bash", "read"]);
  assert.deepEqual(wireTools(modelRequest(fixture, 1)).map(({ name }) => name).sort(), ["read", "write"]);
});

await cliScenario("Batch 12 later compaction summarizes turns retained at the previous cut", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("older turn summarized by first compaction");
    await rpc.prompt("turn originally kept by first compaction");
    fixture.reply = () => "FIRST COMPACTION SUMMARY";
    const first = await rpc.command<{ summary: string; firstKeptEntryId: string }>("compact", { keepTail: 2 });
    assert.equal(first.summary, "FIRST COMPACTION SUMMARY");
    const kept = entriesOnDisk(fixture.session).find(({ id }) => id === first.firstKeptEntryId);
    assert.match(JSON.stringify(kept?.message), /turn originally kept by first compaction/);
    fixture.reply = () => "recent answer";
    await rpc.prompt("new turn after compaction");
    fixture.reply = () => "SECOND COMPACTION SUMMARY";
    const second = await rpc.command<{ summary: string; firstKeptEntryId: string }>("compact", { keepTail: 2 });
    assert.equal(second.summary, "SECOND COMPACTION SUMMARY");
    assert.notEqual(second.firstKeptEntryId, first.firstKeptEntryId);
    const summaryInput = userText(fixture.requests.at(-1)!).join("\n");
    assert.match(summaryInput, /FIRST COMPACTION SUMMARY/);
    assert.match(summaryInput, /turn originally kept by first compaction/);
    assert.doesNotMatch(summaryInput, /older turn summarized by first compaction/);
  });
});

await cliScenario("Batch 12 compaction keeps all turns when they fit in the retention window", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("first");
    await rpc.prompt("second");
    const before = await rpc.command<Entries>("get_entries");
    const result = await rpc.response("compact", { keepTail: before.entries.length });
    assert.equal(result.success, false);
    assert.match(String(result.error), /nothing to compact|too small/i);
    assert.deepEqual(await rpc.command<Entries>("get_entries"), before);
    assert.deepEqual(fixture.requests.map(userText), [["first"], ["first", "second"]]);
  });
});

await cliScenario("[#21602] Batch 12 aborting a running tool preserves the last assistant answer", async (fixture) => {
  const started = join(fixture.root, "tool-started");
  mockTurns(fixture, "Here is the answer.", {
    name: "bash", args: { command: "touch tool-started; exec sleep 8", timeout: 10 },
  });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("first question");
    const from = rpc.transcript.length;
    await rpc.command("prompt", { message: "run the blocking tool" });
    await waitUntil(() => existsSync(started), "blocking tool to start");
    await rpc.command("abort");
    await rpc.waitFor(({ type }) => type === "agent_settled", "abort settlement", from);
    assert.deepEqual(await rpc.command("get_last_assistant_text"), { text: "Here is the answer." });
  }, "bash");
});

// Batch 13: live CLI diagnostics, request configuration, and RPC session events.

await cliScenario("[case-19011] Batch 13 retries a transient response and reports successful recovery", async (fixture) => {
  batch10RetrySettings(fixture, 2);
  fixture.reply = () => fixture.requests.length === 1 ? new Response("overloaded_error", { status: 503 }) : "recovered";
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("Test");
    assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["end", true]]);
    assert.equal(fixture.requests.length, 2);
    assert.equal((await rpc.command<Batch10State>("get_state")).isStreaming, false);
    assert.deepEqual(await rpc.command("get_last_assistant_text"), { text: "recovered" });
  });
});

await cliScenario("[case-19012] Batch 13 reports exhaustion after the configured number of retries", async (fixture) => {
  batch10RetrySettings(fixture, 2);
  fixture.reply = () => new Response("overloaded_error", { status: 503 });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("Test");
    assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["start", 2], ["end", false]]);
    assert.equal(fixture.requests.length, 3);
    assert.equal((await rpc.command<Batch10State>("get_state")).isStreaming, false);
  });
});

async function observeReplacementStart(fixture: CliFixture, command: string, reason: string) {
  extend(fixture, `export default pi => {
    pi.on("session_start", ({ reason }) => pi.appendEntry("replacement-start", reason));
  };`);
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.command("get_entries");
    let params: Frame = {};
    if (command !== "new_session") {
      await rpc.prompt("First turn");
      if (command === "switch_session") {
        await rpc.command("new_session");
        params = { sessionPath: fixture.session };
      } else if (command === "fork") {
        const entry = entriesOnDisk(fixture.session).find(({ message }) => message?.role === "user");
        assert(entry);
        params = { entryId: entry.id };
      }
    }
    const from = rpc.transcript.length;
    const result = await rpc.command<{ cancelled: boolean }>(command, params);
    assert.equal(result.cancelled, false);
    await rpc.command("get_entries");
    const markers = rpc.transcript.slice(from).filter(({ type, entry }) =>
      type === "entry_appended" && (entry as Frame).customType === "replacement-start",
    );
    assert.deepEqual(markers.map(({ entry }) => (entry as Frame).data), [reason]);
  });
}

await cliScenario("[case-21576] Batch 13 RPC new_session runs the start hook once", async (fixture) => {
  await observeReplacementStart(fixture, "new_session", "new");
});

await cliScenario("[case-21577] Batch 13 RPC switch_session runs the start hook once", async (fixture) => {
  await observeReplacementStart(fixture, "switch_session", "resume");
});

await cliScenario("[case-21578] Batch 13 RPC fork runs the start hook once", async (fixture) => {
  await observeReplacementStart(fixture, "fork", "fork");
});

await cliScenario("[case-21579] Batch 13 RPC clone runs the start hook once", async (fixture) => {
  await observeReplacementStart(fixture, "clone", "fork");
});

await cliScenario("[case-21652] Batch 13 an extension rename emits the new name to the RPC client", async (fixture) => {
  extend(fixture, `export default pi => pi.registerCommand("rename-fixture", {
    description: "Name the session",
    handler: async () => { pi.setSessionName("from extension"); },
  });`);
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.command("prompt", { message: "/rename-fixture" });
    await rpc.command("get_state");
    assert.deepEqual(rpc.transcript.filter(({ type }) => type === "session_info_changed").map(({ name }) => name),
      ["from extension"]);
    assert.equal((await rpc.command<Batch10State>("get_state")).sessionName, "from extension");
  });
});

await cliScenario("[case-21695] Batch 13 strips newlines from names assigned by extensions", async (fixture) => {
  extend(fixture, `export default pi => pi.registerCommand("rename-fixture", {
    description: "Name the session",
    handler: async () => { pi.setSessionName("first\\nsecond\\r\\nthird"); },
  });`);
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.command("prompt", { message: "/rename-fixture" });
    assert.equal((await rpc.command<Batch10State>("get_state")).sessionName, "first second third");
  });
});

await cliScenario("[#20112] Batch 13 renaming one built-in model leaves its sibling unchanged", async (fixture) => {
  const env = { CEREBRAS_API_KEY: "local-catalog-key" };
  const before = batch10ProviderModels((await batch10Models(fixture, env)).models);
  const selected = before.find(({ id }) => id === "gpt-oss-120b");
  assert(selected);
  batch9ConfigureModels(fixture, (providers) => {
    providers.cerebras = { modelOverrides: { [selected.id]: { name: "Custom model name" } } };
  });
  const after = batch10ProviderModels((await batch10Models(fixture, env)).models);
  assert.deepEqual(after.map(({ id, name }) => [id, name]),
    before.map(({ id, name }) => [id, id === selected.id ? "Custom model name" : name]));
});

await cliScenario("[#20164] Batch 13 an unset configured key keeps the provider unavailable", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers.unavailable = { ...providers["cli-test"], apiKey: "$MITO_E2E_MISSING_KEY" };
  });
  const unavailable = (await batch10Models(fixture)).models;
  assert(!unavailable.some(({ provider }) => provider === "unavailable"));
  const available = (await batch10Models(fixture, { MITO_E2E_MISSING_KEY: "local-key" })).models;
  assert(available.some(({ provider, id }) => provider === "unavailable" && id === "fixture"));
});

await cliScenario("[case-20890] Batch 13 acknowledges transformed steering and follow-up as queued", async (fixture) => {
  extend(fixture, `export default pi => {
    pi.on("input", ({ text }) => text === "A" ? { action: "transform", text: "B" } : undefined);
  };`);
  await withTimedRpc(fixture, async (rpc) => {
    for (const [command, expected] of [
      ["steer", { steering: ["B"], followUp: [] }],
      ["follow_up", { steering: [], followUp: ["B"] }],
    ] as const) {
      const from = rpc.transcript.length;
      assert.deepEqual(await rpc.command(command, { message: "A" }), { disposition: "queued" });
      const event = await rpc.waitFor(({ type }) => type === "queue_update", "transformed queue update", from);
      assert.deepEqual(event, { type: "queue_update", ...expected });
      await rpc.command("clear_queue");
    }
  });
});

await cliScenario("[case-21343] Batch 13 closes retry bookkeeping when the retried request fails permanently", async (fixture) => {
  batch10RetrySettings(fixture, 3);
  fixture.reply = () => fixture.requests.length === 1
    ? new Response("overloaded_error", { status: 503 })
    : Response.json({ error: { message: "Insufficient quota", code: "insufficient_quota" } }, { status: 429 });
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("retry once");
    assert.equal(fixture.requests.length, 2);
    assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["end", false]]);
    assert.equal((await rpc.command<Batch10State>("get_state")).isStreaming, false);
  });
});

await cliScenario("[#21346] Batch 13 retries the active turn before delivering a queued follow-up", async (fixture) => {
  batch10RetrySettings(fixture, 2);
  fixture.reply = () => fixture.requests.length === 1 ? new Response("overloaded_error", { status: 503 }) : "done";
  await withTimedRpc(fixture, async (rpc) => {
    const gate = Promise.withResolvers<void>();
    fixture.hold = gate.promise;
    try {
      assert.deepEqual(await rpc.command("prompt", { message: "active turn" }), { disposition: "started" });
      await waitUntil(() => fixture.requests.length === 1, "first provider request");
      assert.deepEqual(await rpc.command("follow_up", { message: "then follow up" }), { disposition: "queued" });
    } finally {
      gate.resolve();
    }
    await rpc.waitFor(({ type }) => type === "agent_settled", "both turns settle");
    assert.deepEqual(batch10RetryEvents(rpc), [["start", 1], ["end", true]]);
    assert.deepEqual(fixture.requests.map(userText), [
      ["active turn"], ["active turn"], ["active turn", "then follow up"],
    ]);
  });
});

await cliScenario("[#19017] Batch 13 reports each settings diagnostic only once across RPC replacements", async (fixture) => {
  const settings = join(fixture.agentDir, "settings.json");
  writeFileSync(settings, "{ invalid settings");
  const child = Bun.spawn([bin, ...modelArgs, "--mode", "rpc", "--session", fixture.session], {
    cwd: fixture.root, env: { ...fixture.env, TMPDIR: fixture.root, PI_OFFLINE: "1" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const output = new Response(child.stdout).text();
  const errors: string[] = [];
  const stderr = (async () => {
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) errors.push(chunk);
  })();
  const send = (id: string) => {
    child.stdin.write(JSON.stringify({ id, type: "new_session" }) + "\n");
    child.stdin.flush();
  };
  const deadline = setTimeout(() => void stopParityChild(child), 30_000);
  try {
    await waitUntil(() => errors.join("").includes("settings.json"), "startup settings diagnostic");
    writeFileSync(settings, JSON.stringify({ enabledModels: ["unmatched-local-model"] }));
    send("once");
    await waitUntil(() => errors.join("").includes("unmatched-local-model"), "new model diagnostic");
    send("twice");
    child.stdin.end();
    assert.equal(await child.exited, 0, errors.join(""));
    await stderr;
    const frames = (await output).trim().split("\n").map((line) => JSON.parse(line));
    for (const id of ["once", "twice"]) {
      assert.equal(frames.find((frame) => frame.id === id)?.success, true);
    }
    assert.equal(errors.join("").split("\n").filter((line) => line.includes("settings.json")).length, 1);
    assert.equal(errors.join("").split("\n").filter((line) => line.includes("unmatched-local-model")).length, 1);
  } finally {
    clearTimeout(deadline);
    await stopParityChild(child);
    await Promise.all([output, stderr]);
  }
});

await cliScenario("[case-20400] Batch 13 deduplicates a user skill directory linked to the home skills directory", async (fixture) => {
  const path = batch11SkillFile(fixture.env.HOME, ".agents/skills/local-skill/SKILL.md", "local-skill");
  symlinkSync(join(fixture.env.HOME, ".agents", "skills"), join(fixture.agentDir, "skills"));
  const commands = await batch10Skills(fixture);
  assert.deepEqual(commands.map(({ name }) => name), ["skill:local-skill"]);
  assert.equal(readFileSync(commands[0].path, "utf8"), readFileSync(path, "utf8"));
});

await cliScenario("[case-20402] Batch 13 a parent ignore rule does not hide project skills", async (fixture) => {
  writeFileSync(join(fixture.root, ".gitignore"), ".pi\n");
  const path = batch11SkillFile(fixture.root, ".pi/skills/auto-skill/SKILL.md", "auto-skill");
  assert.deepEqual((await batch10Skills(fixture, ["--approve"])).map(({ name, path }) => [name, path]),
    [["skill:auto-skill", path]]);
});

await cliScenario("[#21288] Batch 13 --list-models lists cached models without issuing a provider request", async (fixture) => {
  const catalog = JSON.parse(readFileSync(join(fixture.agentDir, "models.json"), "utf8"));
  const { baseUrl } = catalog.providers["cli-test"];
  extend(fixture, `export default pi => {
    const models = [{ ...${JSON.stringify(catalog.providers["cli-test"].models[0])}, id: "cached-model" }];
    pi.registerProvider("gateway-fixture", {
      api: "openai-completions", baseUrl: ${JSON.stringify(baseUrl)}, apiKey: "loopback-key", models,
      getDefaultModelId: () => "cached-model",
      async refreshModels({ allowNetwork }) {
        if (allowNetwork) console.error("unexpected model discovery");
        return models;
      },
    });
  };`);
  const result = await batch9Cli(fixture, ["--list-models"], "", { PI_OFFLINE: "0" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /gateway-fixture\s+cached-model/);
  assert.equal(result.stderr, "");
  assert.deepEqual(fixture.requests, []);
});

await cliScenario("[#19200] Batch 13 stored credential environment takes precedence in the live provider request", async (fixture) => {
  writeAuth(fixture, {
    "cli-test": { type: "api_key", key: "$SCOPED_KEY", env: { SCOPED_KEY: "scoped-value", REGION: "test-region" } },
  });
  const result = await batch9Cli(fixture, [...printArgs, "hello"], "", { SCOPED_KEY: "process-value" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fixture.requestHeaders[0]?.get("authorization"), "Bearer scoped-value");
});

await cliScenario("[case-21996] Batch 13 a failed model shell call reports its output and nonzero status", async (fixture) => {
  mockTurns(fixture, { name: "bash", args: { command: "printf partial-output; exit 17" } });
  const result = await batch9Cli(fixture, ["--mode", "json", ...modelArgs, "--tools", "bash", "--no-session", "run the command"]);
  assert.equal(result.code, 0, result.stderr);
  const frames = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const tool = frames.find(({ type }) => type === "tool_execution_end");
  assert.equal(tool?.isError, true);
  assert.match(tool.result.content[0].text, /partial-output[\s\S]*exited with code 17/i);
  assert.equal(tool.result.structuredContent?.exit_code, 17);
  assert.equal(tool.result.structuredContent?.output, "partial-output");
  assert.equal(tool.result.structuredContent?.truncated, false);
});

await cliScenario("[case-21386] Batch 13 manual compaction reports missing model auth", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => { await rpc.prompt("turn to summarize"); });
  batch9ConfigureModels(fixture, (providers) => { providers["cli-test"].apiKey = "$MITO_E2E_MISSING_KEY"; });
  await withTimedRpc(fixture, async (rpc) => {
    const result = await rpc.response("compact", { keepTail: 1 });
    assert.equal(result.success, false);
    assert.match(String(result.error), /no api key.*cli-test/i);
    assert(!entriesOnDisk(fixture.session).some(({ type }) => type === "compaction"));
  });
  assert.equal(fixture.requests.length, 1);
});

await cliScenario("[#20173] Batch 13 a failed configured authHeader command prevents provider dispatch", async (fixture) => {
  batch9ConfigureModels(fixture, (providers) => {
    providers["cli-test"].apiKey = "!exit 2";
    providers["cli-test"].authHeader = true;
  });
  await withTimedRpc(fixture, async (rpc) => {
    const response = await rpc.response("prompt", { message: "requires authorization" });
    assert.equal(response.success, false);
    assert.match(String(response.error), /api key|authheader/i);
    assert.deepEqual(fixture.requests, []);
  });
});

await cliScenario("[case-21003] Batch 13 a custom session ID appears in the persisted header and active RPC state", async (fixture) => {
  const id = "my-custom-session";
  const result = await batch9Cli(fixture, ["--print", ...modelArgs, "--session-id", id, "first turn"]);
  assert.equal(result.code, 0, result.stderr);
  const [state] = await batch9Responses<{ sessionId: string; sessionFile: string }>(fixture, ["--session", id], [{ type: "get_state" }]);
  assert.equal(state.success, true);
  assert.equal(state.data.sessionId, id);
  assert.equal(entriesOnDisk(state.data.sessionFile)[0].id, id);
});

await cliScenario("[case-21006] Batch 13 rejects invalid custom session IDs before dispatch", async (fixture) => {
  for (const id of ["", "-abc", "abc-", "_abc", "abc_", ".abc", "abc.", "abc/def", "abc\\def", "abc def"]) {
    const result = await batch9Cli(fixture, ["--print", ...modelArgs, "--session-id", id, "hello"]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /session.id/i);
  }
  assert.deepEqual(fixture.requests, []);
  assert(!existsSync(join(fixture.agentDir, "sessions")));
});

await cliScenario("[case-19379] Batch 13 a split-turn summary stopped at the token cap leaves the session uncompacted", async (fixture) => {
  await withTimedRpc(fixture, async (rpc) => {
    await rpc.prompt("turn to split");
    fixture.reply = () => completion({ content: "partial" }, "length");
    const before = await rpc.command<Entries>("get_entries");
    const response = await rpc.response("compact", { keepTail: 1 });
    assert.equal(response.success, false);
    assert.match(String(response.error), /token (?:cap|limit)/i);
    assert.deepEqual(await rpc.command<Entries>("get_entries"), before);
    assert.equal(fixture.requests.length, 2);
  });
});

await cliScenario("[case-21997] Batch 13 shell structured content retains the larger script output budget", async (fixture) => {
  for (const count of [3000, 300_000]) {
    mockTurns(fixture, { name: "bash", args: { command: `seq 1 ${count}` } });
    const result = await batch9Cli(fixture, ["--mode", "json", ...modelArgs, "--tools", "bash", "--no-session", "run command"]);
    assert.equal(result.code, 0, result.stderr);
    const frames = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    const tool = frames.find(({ type }) => type === "tool_execution_end");
    assert.equal(tool?.isError, false);
    const payload = tool.result.structuredContent;
    assert.equal(tool.result.details.truncation.truncated, true);
    assert.equal(payload.truncated, count > 3000);
    if (count === 3000) {
      assert.equal(payload.output, Array.from({ length: count }, (_, index) => `${index + 1}\n`).join(""));
    } else {
      assert(payload.output.startsWith("1\n2\n3\n"));
      assert(payload.output.endsWith("299999\n300000\n"));
      assert.match(payload.output, /\[\.\.\. \d+ bytes omitted \.\.\.\]/);
      assert(Buffer.byteLength(payload.output) < 1024 * 1024 + 100);
      assert.equal(payload.full_output_path, tool.result.details.fullOutputPath);
      assert(readFileSync(payload.full_output_path, "utf8").endsWith("300000\n"));
    }
  }
});

await cliScenario("[case-20896] Batch 13 SIGTERM shutdown finishes after stdin EOF", async (fixture) => {
  const entered = join(fixture.root, "shutdown-started");
  const release = join(fixture.root, "release-shutdown");
  const finished = join(fixture.root, "shutdown-finished");
  extend(fixture, `
    import { appendFileSync, existsSync, writeFileSync } from "node:fs";
    export default pi => pi.on("session_shutdown", async () => {
      appendFileSync(${JSON.stringify(entered)}, "started\\n");
      while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
      writeFileSync(${JSON.stringify(finished)}, "done");
    });
  `);
  const child = Bun.spawn([bin, ...modelArgs, "--mode", "rpc", "--no-session"], {
    cwd: fixture.root, env: { ...fixture.env, TMPDIR: fixture.root, PI_OFFLINE: "1" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const deadline = setTimeout(() => {
    writeFileSync(release, "");
    void stopParityChild(child);
  }, 8_000);
  try {
    child.stdin.write('{"type":"get_state","id":"ready"}\n');
    child.stdin.flush();
    let firstFrame = "";
    while (!firstFrame.includes("\n")) {
      const chunk = await reader.read();
      assert(!chunk.done, "RPC exited before startup");
      firstFrame += chunk.value;
    }
    assert.equal(JSON.parse(firstFrame.split("\n")[0]).id, "ready");
    child.kill("SIGTERM");
    await waitUntil(() => existsSync(entered) || child.exitCode !== null, "RPC shutdown hook");
    assert.equal(readFileSync(entered, "utf8"), "started\n");
    child.stdin.end();
    assert.equal(await Promise.race([child.exited.then(() => "exited"), Bun.sleep(50).then(() => "running")]), "running");
    writeFileSync(release, "");
    assert.equal(await child.exited, 143, await stderr);
    assert.equal(readFileSync(finished, "utf8"), "done");
    assert.equal(readFileSync(entered, "utf8"), "started\n");
  } finally {
    clearTimeout(deadline);
    writeFileSync(release, "");
    await stopParityChild(child);
    await reader.cancel();
    await stderr;
  }
});

await cliScenario("[case-21214] Batch 13 stores new transcripts in the home-relative configured session directory", async (fixture) => {
  updateSettings(fixture, { sessionDir: "~/sessions" });
  const result = await batch9Cli(fixture, ["--print", ...modelArgs, "--session-id", "home-relative", "hello"]);
  assert.equal(result.code, 0, result.stderr);
  const directory = join(fixture.env.HOME, "sessions");
  const filenames = readdirSync(directory).filter((name) => name.endsWith(".jsonl"));
  assert.equal(filenames.length, 1);
  const entries = entriesOnDisk(join(directory, filenames[0]));
  assert.equal(entries[0].id, "home-relative");
  assert.equal(entries.filter(({ message }) => message?.role === "user").length, 1);
  assert(!existsSync(join(fixture.agentDir, "sessions")));
});

await cliScenario("[case-21215] Batch 13 falls back to normal storage when sessionDir is unset", async (fixture) => {
  const result = await batch9Cli(fixture, ["--print", ...modelArgs, "--session-id", "default-storage", "hello"]);
  assert.equal(result.code, 0, result.stderr);
  const [state] = await batch9Responses<{ sessionFile: string }>(fixture, ["--session", "default-storage"], [{ type: "get_state" }]);
  assert.equal(state.success, true);
  assert(state.data.sessionFile.startsWith(join(fixture.agentDir, "sessions") + "/"));
  assert.equal(entriesOnDisk(state.data.sessionFile)[0].id, "default-storage");
});

await cliScenario("[#21772] Batch 13 reads BOM-prefixed prompt frontmatter and both settings scopes", async (fixture) => {
  addFixtureModels(fixture, { id: "bom-model" });
  batch11File(fixture.agentDir, "settings.json", '\uFEFF{"defaultModel":"bom-model"}');
  batch11File(fixture.root, ".pi/settings.json", '\uFEFF{"defaultProvider":"cli-test"}');
  const path = batch11File(fixture.agentDir, "prompts/demo.md", "\uFEFF---\nname: demo\ndescription: Test\n---\nBody");
  const commands = await batch11Commands(fixture);
  assert.deepEqual(commands.filter(({ name }) => name === "demo"),
    [{ name: "demo", path, description: "Test", source: "prompt" }]);
  const result = await batch9Cli(fixture, ["--print", "--approve", "--no-session", "/demo"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(fixture.requests[0]).model, "bom-model");
  assert.deepEqual(userText(fixture.requests[0]), ["Body"]);
});

await cliScenario("[case-21795] Batch 13 reload replaces an idle extension and fires its lifecycle hooks once", async (fixture) => {
  const log = join(fixture.root, "reload.log");
  const install = (version: string) => extend(fixture, `
    import { appendFileSync } from "node:fs";
    export default pi => {
      for (const type of ["session_start", "session_shutdown"]) {
        pi.on(type, ({ reason }) => appendFileSync(${JSON.stringify(log)},
          JSON.stringify({ version: ${JSON.stringify(version)}, type, reason }) + "\\n"));
      }
      pi.registerCommand("version-command", {
        handler: async (_args, ctx) => ctx.ui.notify(${JSON.stringify(version)}),
      });
    };
  `);
  install("VERSION-ONE");
  await withTui(fixture, async (terminal) => {
    await terminal.waitFor("cli-test/fixture");
    terminal.write("/version-command\r");
    await terminal.waitFor("VERSION-ONE");
    install("VERSION-TWO");
    terminal.write("/reload\r");
    await waitUntil(() => readFileSync(log, "utf8").includes('"reason":"reload"'), "reload lifecycle");
    terminal.write("/version-command\r");
    await terminal.waitFor("VERSION-TWO");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)), [
      { version: "VERSION-ONE", type: "session_start", reason: "startup" },
      { version: "VERSION-ONE", type: "session_shutdown", reason: "reload" },
      { version: "VERSION-TWO", type: "session_start", reason: "reload" },
    ]);
    terminal.write("/quit\r");
    assert.equal(await terminal.exited, 0);
  });
});

await cliScenario("v0139.rpc.extension-ui-request-response-roundtrip", async (fixture) => {
  const resultsFile = join(fixture.root, "ext-ui-results.json");
  extend(fixture, `
    import { writeFileSync } from "node:fs";
    export default (pi) => {
      pi.registerCommand("ui-dialog-test", {
        description: "Test bidirectional RPC extension UI dialogs",
        async handler(_args, ctx) {
          const confirmed = await ctx.ui.confirm("Confirm Action", "Proceed with probe?");
          const selected = await ctx.ui.select("Pick Option", ["alpha", "beta", "gamma"]);
          const typed = await ctx.ui.input("Enter Value", "default-hint");
          writeFileSync(${JSON.stringify(resultsFile)}, JSON.stringify({ confirmed, selected, typed }));
          ctx.ui.notify("DIALOG_PROBE_DONE", "info");
        },
      });
    };
  `);
  await withExtensionRpc(fixture, async (rpc) => {
    const promptReqId = "ui-cmd-1";
    rpc.write(JSON.stringify({ id: promptReqId, type: "prompt", message: "/ui-dialog-test" }) + "\n");

    const confirmReq = await rpc.waitFor(
      (f) => f.type === "extension_ui_request" && f.method === "confirm",
      "extension_ui_request confirm",
    );
    rpc.write(JSON.stringify({ type: "extension_ui_response", id: confirmReq.id, confirmed: true }) + "\n");

    const selectReq = await rpc.waitFor(
      (f) => f.type === "extension_ui_request" && f.method === "select",
      "extension_ui_request select",
    );
    assert.deepEqual(selectReq.options, ["alpha", "beta", "gamma"]);
    rpc.write(JSON.stringify({ type: "extension_ui_response", id: selectReq.id, value: "beta" }) + "\n");

    const inputReq = await rpc.waitFor(
      (f) => f.type === "extension_ui_request" && f.method === "input",
      "extension_ui_request input",
    );
    rpc.write(JSON.stringify({ type: "extension_ui_response", id: inputReq.id, value: "typed-val" }) + "\n");

    const resp = await rpc.waitFor(
      (f) => f.type === "response" && f.id === promptReqId,
      "prompt response after dialogs",
    );
    assert.equal(resp.success, true, JSON.stringify(resp));
    await waitUntil(() => existsSync(resultsFile), "ext-ui-results.json");
    assert.deepEqual(JSON.parse(readFileSync(resultsFile, "utf8")), {
      confirmed: true,
      selected: "beta",
      typed: "typed-val",
    });
  });
});

await cliScenario("v0139.rpc.bash-exclude-from-context", async (fixture) => {
  mockTurns(fixture, "After excluded bash");
  await withExtensionRpc(fixture, async (rpc) => {
    const bashResp = await rpc.response<{ output?: string; excludeFromContext?: boolean }>("bash", {
      command: "echo SECRET_EXCLUDED",
      excludeFromContext: true,
    });
    assert.equal(bashResp.success, true, JSON.stringify(bashResp));
    assert.equal(bashResp.data?.excludeFromContext, true, JSON.stringify(bashResp));
    assert(String(bashResp.data?.output ?? "").includes("SECRET_EXCLUDED"), JSON.stringify(bashResp));
    await rpc.prompt("What did you see?");
  });
  assert.equal(fixture.requests.length, 1);
  assert(!fixture.requests[0].includes("SECRET_EXCLUDED"), fixture.requests[0]);
});

await cliScenario("v0139.cli.verbose-overrides-quiet-startup", async (fixture) => {
  updateSettings(fixture, { quietStartup: true });
  const skillDir = join(fixture.agentDir, "skills", "quiet-probe");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: quiet-probe\ndescription: Quiet startup override probe\n---\nBody\n");
  extend(fixture, `
    export default (pi) => {
      pi.registerCommand("quiet-cmd", {
        description: "Marker command",
        handler: async (_a, ctx) => ctx.ui.notify("OK", "info"),
      });
    };
  `);
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn(
    [bin, ...modelArgs, "--mode", "tui", "--tui-mode", "fullscreen", "--offline", "--verbose", "--session", join(fixture.root, "verbose.jsonl")],
    {
      cwd: fixture.root,
      env: { ...fixture.env, TERM: "xterm-256color" },
      timeout: 30_000,
      killSignal: "SIGKILL",
      terminal: {
        cols: 120,
        rows: 36,
        data(_, bytes) { output += decoder.decode(bytes, { stream: true }); },
      },
    },
  );
  try {
    await waitUntil(() => output.includes("cli-test/fixture") || child.exitCode !== null, "verbose TUI startup");
    const plain = Bun.stripANSI(output);
    assert(
      plain.includes("quiet-probe") || plain.includes("[Skills]") || plain.includes("[Extensions]") || plain.includes("live-test"),
      `--verbose did not print startup resources with quietStartup:true:\n${plain.slice(0, 2500)}`,
    );
    child.terminal!.write("/quit\r");
    assert.equal(await child.exited, 0);
  } finally {
    await stopParityChild(child);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    child.terminal?.close();
  }
});

await cliScenario("v0139.cli.config-local-scope-toggle", async (fixture) => {
  const projPi = join(fixture.root, ".pi");
  mkdirSync(join(projPi, "extensions"), { recursive: true });
  mkdirSync(join(projPi, "skills", "proj-skill"), { recursive: true });
  mkdirSync(join(projPi, "prompts"), { recursive: true });
  mkdirSync(join(projPi, "themes"), { recursive: true });
  writeFileSync(join(projPi, "extensions", "proj-ext.ts"), "export default () => {};\n");
  writeFileSync(join(projPi, "skills", "proj-skill", "SKILL.md"), "---\nname: proj-skill\ndescription: Project skill\n---\nBody\n");
  writeFileSync(join(projPi, "prompts", "proj-prompt.md"), "---\ndescription: Project prompt\n---\nHello\n");
  writeFileSync(join(projPi, "themes", "proj-theme.json"), JSON.stringify({ name: "proj-theme", vars: {}, colors: {} }));
  writeFileSync(join(projPi, "settings.json"), JSON.stringify({}));

  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([bin, "config", "-l"], {
    cwd: fixture.root,
    env: { ...fixture.env, TERM: "xterm-256color" },
    timeout: 20_000,
    killSignal: "SIGKILL",
    terminal: {
      cols: 120,
      rows: 36,
      data(_, bytes) { output += decoder.decode(bytes, { stream: true }); },
    },
  });
  try {
    await waitUntil(() => Bun.stripANSI(output).includes("Project Resources"), "Project Resources screen");
    const initPlain = Bun.stripANSI(output);
    assert(initPlain.includes("Extensions"), initPlain);
    assert(initPlain.includes("Skills"), initPlain);
    assert(initPlain.includes("Prompts"), initPlain);
    assert(initPlain.includes("Themes"), initPlain);

    // Toggle first item (proj-ext.ts) in project scope and verify project settings.json updated
    child.terminal!.write(" ");
    await waitUntil(() => {
      const cfg = JSON.parse(readFileSync(join(projPi, "settings.json"), "utf8"));
      return Array.isArray(cfg.extensions) && cfg.extensions.length > 0;
    }, "project settings.json toggled");
    const projSettings = JSON.parse(readFileSync(join(projPi, "settings.json"), "utf8"));
    assert(Array.isArray(projSettings.extensions) && projSettings.extensions.some((e: string) => e.includes("proj-ext")), JSON.stringify(projSettings));

    // Switch to Global scope via Tab
    const beforeTab = output.length;
    child.terminal!.write("\t");
    await waitUntil(() => Bun.stripANSI(output.slice(beforeTab)).includes("Global Resources"), "Global Resources after Tab");

    // Exit cleanly
    child.terminal!.write("q");
    assert.equal(await child.exited, 0);
  } finally {
    await stopParityChild(child);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    child.terminal?.close();
  }
});

console.log(`mito CLI/RPC: ${passed} passed, ${failed} failed`);
if (failed || !passed) process.exitCode = 1;
