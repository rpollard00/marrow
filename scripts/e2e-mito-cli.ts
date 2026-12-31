#!/usr/bin/env bun
/** Run against a compiled binary with bun scripts/e2e-mito-cli.ts --bin /path/to/mito. */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  async close() {
    if (this.#child.exitCode === null) this.#child.kill("SIGKILL");
    await Promise.all([this.#child.exited, this.#stderr, this.#output]);
  }
}

type Fixture = {
  rpc: Rpc;
  session: string;
  requests: string[];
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
      session,
      requests: [],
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

console.log(`mito CLI/RPC: ${passed} passed, ${failed} failed`);
if (failed || !passed) process.exitCode = 1;
