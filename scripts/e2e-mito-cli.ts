#!/usr/bin/env bun
/** Run against a compiled binary with bun scripts/e2e-mito-cli.ts --bin /path/to/mito. */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

  constructor(bin: string, root: string, env: Record<string, string>, session: string) {
    this.#child = Bun.spawn(
      [bin, "--mode", "rpc", "--provider", "cli-test", "--model", "fixture", "--tools", "none", "--session", session],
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
  const root = mkdtempSync(join(tmpdir(), "mito-cli-"));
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
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ ...settings, defaultTools: ["switch_tools"], excludeTools: ["write"] }));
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
  const settingsPath = join(fixture.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ ...settings, defaultTools: ["before_switch"] }));
  extend(fixture, `
    export default function(pi) {
      const parameters = { type: "object", properties: {} };
      for (const name of ["before_switch", "after_switch"]) {
        pi.registerTool({
          name, label: name, description: name, parameters,
          execute: async () => ({ content: [{ type: "text", text: name + " executed" }], details: {} }),
        });
      }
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

console.log(`mito CLI/RPC: ${passed} passed, ${failed} failed`);
if (failed || !passed) process.exitCode = 1;
