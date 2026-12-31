#!/usr/bin/env bun
// MITO_BIN=/absolute/path/to/mito bun scripts/e2e-mito-tui-pty.ts
// Keep the original suite as an independent, mandatory gate. These additional
// probes use tmux's terminal emulator for cell assertions and Bun's Linux PTY
// for raw protocol assertions that a multiplexer would otherwise intercept.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import assert from "node:assert/strict";

const bin = resolve(process.env.MITO_BIN ?? "");
assert(process.env.MITO_BIN && existsSync(bin), "set MITO_BIN to a compiled mito binary");
const filter = process.argv[2];
let passed = 0, failed = 0;
if (!filter) {
  const original = Bun.spawn([process.execPath, join(import.meta.dir, "e2e-mito-tui.ts"), "--bin", bin],
    { stdout: "pipe", stderr: "inherit" });
  const output = await new Response(original.stdout).text();
  console.log(output.trim());
  const counts = output.match(/\[e2e-mito-tui\] (\d+) passed, (\d+) failed \((\d+) total\)/);
  assert(counts && Number(counts[1]) + Number(counts[2]) === Number(counts[3]), "missing original PTY results");
  passed += Number(counts[1]);
  failed += Number(counts[2]);
  assert.equal(await original.exited, failed ? 1 : 0);
}

type ChunkGate = { after: number; file: string };
type StreamTurn = {
  chunks: string[];
  gates?: ChunkGate[];
  finish?: "length";
  thinking?: boolean;
  usage?: Record<string, unknown>;
};
type Turn = string | { name: string, args: Record<string, unknown> } | StreamTurn;
type Options = {
  env?: Record<string, string>;
  theme?: string;
  mermaid?: string;
  turns?: Turn[];
  sessions?: boolean;
  mcp?: "stdio" | "many";
  models?: boolean;
  keys?: Record<string, string[]>;
  widgets?: boolean;
  resumeAlias?: boolean;
  clipboard?: Record<string, string>;
  files?: string[] | Record<string, string>;
  settings?: Record<string, unknown>;
  extraModels?: { id: string; name?: string }[];
  reasoning?: boolean;
  sessionNames?: Record<string, string>;
  args?: string[];
  onRequest?: (body: string) => void;
  probeCost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};
const esc = "\x1b";
const csi = esc + "[";
const mouse = (row: number, col = 4) => csi + "<0;" + col + ";" + row + "M" + csi + "<0;" + col + ";" + row + "m";
async function until(read: () => string, expected: string, absent = false) {
  const limit = performance.now() + 5000;
  for (;;) {
    const text = read();
    if (text.includes(expected) !== absent) return text;
    if (performance.now() > limit) throw Error("expected " + (absent ? "no " : "") + JSON.stringify(expected) + "\n" + text.slice(-3000));
    await Bun.sleep(30);
  }
}

function fixture(root: string, opts: Options) {
  const agent = join(root, "agent"), sessions = join(root, "records");
  mkdirSync(agent, { mode: 0o700 });
  mkdirSync(sessions);
  const env = {
    PATH: root + ":" + process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: agent,
    XDG_RUNTIME_DIR: root, TERM: "xterm-256color", LANG: "C.UTF-8", PI_OFFLINE: "1",
    // Only fixtures that exercise OSC 7501 opt into program status.
    PI_PROGRAM_STATUS: "0", ...opts.env,
  };
  const cmd = [bin, "--provider", "local", "--model", "probe", "--no-approve", "--session-dir", sessions];
  cmd.push(...(opts.args ?? []).map(arg => arg.replace("{root}", root)));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({
    quietStartup: false, theme: opts.theme ?? "dark", markdown: { mermaid: opts.mermaid ?? "streaming" },
    ...opts.settings,
  }));
  writeFileSync(join(root, "sample.txt"), "TOP-SECRET-ROW\ntwo\nthree\nfour\nfive\nsix\nEND-OF-FILE\n");
  const files = Array.isArray(opts.files) ? opts.files.map(name => [name, name]) : Object.entries(opts.files ?? {});
  for (const [name, contents] of files) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  for (const [name, body] of Object.entries(opts.clipboard ?? {})) {
    writeFileSync(join(root, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
  }
  if (opts.keys) writeFileSync(join(agent, "keybindings.json"), JSON.stringify(opts.keys));
  if (opts.mcp) {
    const server = join(root, "counter.mjs");
    writeFileSync(server, `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        let result = {};
        if (method === "initialize") result = {
          protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "counter", version: "1" },
        };
        if (method === "tools/list") result = { tools: [{
          name: "tally", description: "Count", inputSchema: { type: "object", properties: {} },
        }] };
        if (method === "tools/call") result = { content: [{ type: "text", text: "COUNTED-42" }] };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }
    `);
    const mcpServers = opts.mcp === "stdio"
      ? { counter: { command: process.execPath, args: [server], exposure: "direct" } }
      : Object.fromEntries(Array.from({ length: 15 }, (_, i) => [
        "srv" + String(i).padStart(2, "0"), { command: "false", enabled: false },
      ]));
    writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers }));
  }
  if (opts.widgets) {
    const source = join(agent, "widgets.ts");
    writeFileSync(source, `
      export default function (pi) {
        pi.on("session_start", (_, ctx) => {
          ctx.ui.setWidget("above", ["widget-one", "widget-two"]);
          ctx.ui.setWidget("below", ["widget-bottom"], { placement: "belowEditor" });
        });
      }
    `);
    cmd.push("--extension", source);
  }
  if (opts.sessions) {
    for (const id of ["orchid", "iris"]) {
      const timestamp = id === "orchid" ? "2026-01-02T12:00:00.000Z" : "2026-01-01T12:00:00.000Z";
      writeFileSync(join(sessions, id + ".jsonl"), [
        { type: "session", version: 3, id, timestamp, cwd: root },
        { type: "message", id: "abc12345", parentId: null, timestamp,
          message: { role: "user", content: [{ type: "text", text: id }], timestamp: Date.parse(timestamp) } },
        { type: "session_info", id: "bcd23456", parentId: "abc12345", timestamp, name: opts.sessionNames?.[id] ?? id },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
    }
  }
  if (opts.resumeAlias) {
    const alias = join(root, "alias");
    symlinkSync(sessions, alias);
    cmd.push("--session", join(alias, "iris.jsonl"));
  }
  let calls = 0;
  let sseGateError: Error | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (opts.onRequest) opts.onRequest(await request.text());
      const turn = opts.turns?.[calls++] ?? "Turn complete";
      if (typeof turn === "object" && "chunks" in turn) {
        const enc = new TextEncoder();
        const frames = [
          { delta: { role: "assistant" }, finish: null },
          ...turn.chunks.map(content => ({
            delta: turn.thinking ? { reasoning_content: content } : { content }, finish: null,
          })),
          { delta: {}, finish: turn.finish ?? "stop" },
        ];
        const stream = new ReadableStream({
          async start(controller) {
            for (let i = 0; i < frames.length; i++) {
              const f = frames[i];
              controller.enqueue(enc.encode("data: " + JSON.stringify({
                id: "chatcmpl-live", object: "chat.completion.chunk", model: "probe", created: 1700000000,
                choices: [{ index: 0, delta: f.delta, finish_reason: f.finish }],
                ...(f.finish && turn.usage ? { usage: turn.usage } : {}),
              }) + "\n\n"));
              const gate = turn.gates?.find(g => g.after + 1 === i);
              if (gate) {
                const path = join(root, gate.file);
                const limit = performance.now() + 5000;
                while (performance.now() < limit && !existsSync(path)) {
                  await Bun.sleep(15);
                }
                if (performance.now() >= limit) {
                  sseGateError = new Error("SSE gate " + gate.file + " was not released within 5 seconds");
                  controller.error(sseGateError);
                  return;
                }
              } else {
                await Bun.sleep(15);
              }
            }
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }
      const delta = typeof turn === "string" ? { content: turn } : {
        tool_calls: [{ index: 0, id: "tool_" + calls, type: "function",
          function: { name: turn.name, arguments: JSON.stringify(turn.args) } }],
      };
      const data = [{ role: "assistant" }, delta, {}].map((chunk, index) => "data: " + JSON.stringify({
        id: "chatcmpl-live", object: "chat.completion.chunk", model: "probe", created: 1700000000,
        choices: [{ index: 0, delta: chunk, finish_reason: index === 2 ? (typeof turn === "string" ? "stop" : "tool_calls") : null }],
      }) + "\n\n").join("");
      return new Response(data + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
    api: "openai-completions", apiKey: "local", baseUrl: "http://127.0.0.1:" + server.port + "/v1",
    models: [{ id: "probe", name: "Probe", input: ["text", "image"], contextWindow: 128000, maxTokens: 4096,
      ...(opts.reasoning ? { reasoning: true } : {}), ...(opts.probeCost ? { cost: opts.probeCost } : {}) },
      ...(opts.models ? ["amber", "azure", "plum"].map(id => ({
        id, name: id === "azure" ? "Ocean Blue" : id, contextWindow: 1000000, maxTokens: 4096,
      })) : []),
      ...(opts.extraModels ?? []).map(model => ({ contextWindow: 1000000, maxTokens: 4096, ...model }))],
  } } }));
  return {
    root, sessions, env, cmd, calls: () => calls, stop: () => server.stop(true),
    get sseGateError() { return sseGateError; },
  };
}

type Fixture = ReturnType<typeof fixture>;
async function run(name: string, opts: Options, fn: (f: Fixture) => Promise<void>) {
  if (filter && !name.includes(filter)) return;
  const root = mkdtempSync(join(tmpdir(), "mtui-"));
  try {
    const f = fixture(root, opts);
    try {
      await fn(f);
    } finally {
      f.stop();
      if (f.sseGateError) throw f.sseGateError;
    }
    passed++;
    console.log("[PASS]", name);
  } catch (err) {
    failed++;
    console.error("[FAIL]", name, err);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function screen(f: Fixture) {
  const tmux = (...args: string[]) => {
    const proc = Bun.spawnSync(["tmux", "-f", "/dev/null", "-S", join(f.root, "socket"), ...args],
      { cwd: f.root, env: f.env });
    assert.equal(proc.exitCode, 0, proc.stderr.toString());
    return proc.stdout.toString();
  };
  const read = () => tmux("capture-pane", "-p");
  return {
    start: () => tmux("new-session", "-d", "-x", "100", "-y", "36", ...f.cmd),
    stop: () => tmux("kill-server"),
    resize: (width: number, height: number) => tmux("resize-window", "-x", String(width), "-y", String(height)),
    send: (keys: string) => tmux("send-keys", "-H", ...Array.from(Buffer.from(keys), b => b.toString(16))),
    see: (text: string) => until(read, text), gone: (text: string) => until(read, text, true),
    cursorColumn: () => Number(tmux("display-message", "-p", "#{cursor_x}").trim()),
    cursorPosition: () => tmux("display-message", "-p", "#{cursor_y},#{cursor_x}").trim(),
    retainExitedPane: () => tmux("set-option", "remain-on-exit", "on"),
    panePid: () => Number(tmux("display-message", "-p", "#{pane_pid}").trim()),
    exitStatus: () => tmux("display-message", "-p", "#{?pane_dead,exited:#{pane_dead_status},running}").trim(),
    row: (text: string) => {
      const row = read().split("\n").findIndex(line => line.includes(text));
      assert(row >= 0, "missing row " + text);
      return row + 1;
    },
    history: () => tmux("capture-pane", "-p", "-S", "-"),
    styled: () => tmux("capture-pane", "-p", "-e"),
    read,
  };
}

const live = (name: string, fn: (s: ReturnType<typeof screen>, f: Fixture) => Promise<void>, opts: Options = {}) =>
  run(name, opts, async f => {
    const s = screen(f);
    s.start();
    try {
      await s.see("local/probe");
      await fn(s, f);
    } finally { s.stop(); }
  });

async function waitForPtyExit(proc: { pid: number; exited: Promise<number> }) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      proc.exited,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("PTY process " + proc.pid + " did not exit")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

type RawPty = {
  raw: () => string, send: (text: string) => void, see: (text: string) => Promise<string>,
  resize: (cols: number, rows: number) => void, quit: () => Promise<void>,
};

async function withPty(f: Fixture, fn: (p: RawPty) => Promise<void>, ready = "local/probe") {
  let raw = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(f.cmd, {
    cwd: f.root, env: f.env,
    terminal: { cols: 100, rows: 32, data(_, data) { raw += decoder.decode(data, { stream: true }); } },
  });
  const term = proc.terminal!;
  const see = (text: string) => until(() => raw, text);
  try {
    await see(ready);
    await fn({
      raw: () => raw,
      send: text => term.write(text),
      see,
      resize: (cols, rows) => term.resize(cols, rows),
      quit: async () => {
        term.write("/quit\r");
        await see(csi + "?1049l");
        assert.equal(await waitForPtyExit(proc), 0);
      },
    });
  } finally {
    try {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        try {
          await waitForPtyExit(proc);
        } catch {
          if (proc.exitCode === null) proc.kill("SIGKILL");
        }
      }
      await proc.exited;
    } finally {
      term.close();
    }
  }
}

const direct = (name: string, opts: Options, fn: (p: RawPty) => Promise<void>) =>
  run(name, opts, f => withPty(f, fn));

for (const [name, env, mode] of [
  ["direct", {}, "1003"], ["tmux", { TMUX: "test" }, "1002"], ["zellij", { ZELLIJ: "1" }, "1002"],
  ["screen", { STY: "test" }, "1002"], ["term-prefix", { TERM: "screen-256color" }, "1002"],
] as const) {
  await direct("mouse." + name, { env }, async p => {
    assert(p.raw().includes(csi + "?" + mode + "h"));
    assert(!p.raw().includes(csi + (mode === "1002" ? "?1003h" : "?1002h")));
    await p.quit();
    assert(p.raw().includes(csi + "?" + mode + "l"));
    assert(p.raw().includes(csi + "?1004h") && p.raw().includes(csi + "?1004l"));
  });
}

const query = esc + "]11;?\x07";
await direct("theme.system-probe", { theme: "system" }, async p => {
  await p.see(query);
  assert(p.raw().includes(esc + "]4;15;?\x07"));
  await p.quit();
  assert(p.raw().includes(csi + "?2031l"));
});
await direct("theme.explicit", { theme: "dark" }, async p => {
  p.send(csi + "?997;2nstatic");
  await p.see("static");
  assert(!p.raw().includes(query));
});
await direct("theme.pair-split-scheme", { theme: "light/dark", env: { COLORFGBG: "15;0" } }, async p => {
  await p.see(query);
  p.send(csi + "?997;");
  await Bun.sleep(45);
  p.send("2n");
  await until(() => p.raw().split(query).slice(2).join(""), csi + "?2026h");
});
await direct("theme.late-background", { theme: "light/dark", env: { COLORFGBG: "0;15" } }, async p => {
  const before = p.raw().length;
  p.send(esc + "]11;rgb:00/00/00" + esc);
  await Bun.sleep(35);
  p.send("\\");
  await until(() => p.raw().slice(before), csi + "?2026h");
});
await direct("theme.duplicate-background", { theme: "system" }, async p => {
  const reply = esc + "]11;rgb:ff/ff/ff\x07";
  const before = p.raw().length;
  p.send(reply);
  await until(() => p.raw().slice(before), csi + "?2026h");
  await Bun.sleep(60);
  const end = p.raw().length;
  p.send(reply);
  await Bun.sleep(90);
  assert.equal(p.raw().length, end);
});

for (const [name, markdown, expected, missing] of [
  ["reference", "[guide][docs]\n\n[docs]: https://example.org/docs", "guide", "[docs]"],
  ["shortcut", "[manual]\n\n[manual]: https://example.org/manual", "manual", "[manual]"],
  ["repeat", "1. alpha\n1. beta\n1. gamma", "3. gamma", "1. beta"],
  ["start", "7. first\n1. next", "8. next", "1. next"],
  ["fence-count", "1. after\n~~~\n1. verbatim\n~~~\n1. last", "2. last", "2. verbatim"],
  ["comment", "before\n\n<!-- hidden -->\n\nafter", "after", "hidden"],
  ["multiline", "before\n<!--\nsecret\n-->\nafter", "before", "secret"],
  ["literal", "~~~text\n<!-- literal -->\n~~~\n<!-- hidden -->", "<!-- literal -->", "hidden"],
  ["quoted-definition", "~~~\n[ref]: literal\n~~~\n[link][ref]\n\n[ref]: https://example.org", "[ref]: literal", "[link][ref]"],
  ["inline-reference", "`[id]` and [manual][id]\n\n[id]: https://example.org", "[id] and manual", "[manual][id]"],
  ["math-and-links", "[field][id] and \\(\\mathbb{R}^2\\)\n\n[id]: https://example.org", "ℝ²", "[id]"],
  ["large-number", "99999999999999999999999999. keep", "99999999999999999999999999. keep", "overflow"],
  ["embedded-kitty", "front" + esc + "_Ga=T;ZGF0YQ==" + esc + "\\back", "frontback", "ZGF0YQ"],
  ["embedded-iterm", "left" + esc + "]1337;File=inline=1:ZGF0YQ==\x07right", "leftright", "ZGF0YQ"],
] as const) {
  await live("markdown." + name, async (s, f) => {
    s.send("render\r");
    await s.see("Rendered tail");
    const grid = await s.see(expected);
    assert(!grid.includes(missing), grid);
    assert.equal(f.calls(), 1);
  }, { turns: [markdown + "\n\nRendered tail"] });
}

for (const mode of ["off", "final", "streaming"]) {
  await live("mermaid." + mode, async s => {
    s.send("diagram\r");
    await s.see("Diagram tail");
    const grid = await s.see(mode === "off" ? "graph LR" : "▶");
    assert.equal(grid.includes("A[Start]"), mode === "off", grid);
    assert(grid.includes("Finish"));
  }, { mermaid: mode, turns: ["~~~mermaid\ngraph LR\nA[Start] --> B[Finish]\n~~~\n\nDiagram tail"] });
}

const logo = "Radius extends your Pi";
await live("radius.local", async (s, f) => {
  s.send("/radius\r");
  const grid = await s.see(logo);
  assert(grid.includes("█") && grid.includes("Esc close"));
  assert.equal(f.calls(), 0);
});
await live("radius.non-capturing", async s => {
  s.send("/radius\r");
  await s.see(logo);
  s.send("draft");
  await s.see("> draft");
  s.send(esc);
  await s.gone(logo);
  await s.see("> draft");
});
await live("radius.selector-focus", async s => {
  s.send("/radius\r");
  await s.see(logo);
  s.send("\x0c");
  await s.see("Model Selector");
  s.send(esc);
  await s.gone("Model Selector");
  await s.see(logo);
  s.send("resumed");
  await s.see("> resumed");
});
await live("radius.welcome-click", async s => {
  s.send(mouse(2));
  await s.see(logo);
  s.send(mouse(2));
  await s.gone(logo);
});
await live("radius.resize", async s => {
  s.send("/radius\r");
  await s.see(logo);
  s.resize(40, 26);
  await until(() => String(s.read().split("\n").length), "27");
  await s.see("hand-picked");
  assert(s.read().includes(logo));
});
await live("radius.previous-turn", async s => {
  s.send("history\r");
  await s.see("Turn complete");
  s.send("/radius\r");
  await s.see(logo);
  await s.gone("Turn complete");
  s.send(esc);
  await s.see("Turn complete");
});
await live("radius.step", async s => {
  s.send("/radius\r");
  await s.see("Curated frontier");
  s.send(csi + "C" + csi + "C");
  await s.see("Memberships");
  s.send(csi + "D" + csi + "D");
  await s.see("Curated frontier");
});

const readTool = { name: "read", args: { path: "sample.txt" } };
for (const action of ["expand", "collapse", "drag", "resize", "wrong-row"]) {
  await live("tool." + action, async s => {
    s.send("read\r");
    await s.see("Turn complete");
    await s.see("read sample.txt");
    assert(!s.read().includes("END-OF-FILE"));
    if (action === "resize") {
      s.resize(60, 18);
      await Bun.sleep(180);
    }
    const row = s.row("read sample.txt");
    if (action === "drag" || action === "wrong-row") {
      s.send(action === "drag" ? csi + "<0;4;" + row + "M" + csi + "<0;5;" + row + "m" : mouse(s.row("Turn complete")));
      s.send("still focused");
      await s.see("> still focused");
      assert(!s.read().includes("END-OF-FILE"));
      return;
    }
    s.send(mouse(row));
    await s.see("END-OF-FILE");
    await s.see("TOP-SECRET-ROW");
    if (action === "collapse") {
      s.send(mouse(s.row("read sample.txt")));
      await s.gone("END-OF-FILE");
    }
  }, { turns: [readTool] });
}

for (const [name, keys, expected] of [
  ["path", "\x10", "Path: on"], ["search-delete", "orchid\x04", "Delete session"],
  ["empty-ctrl-backspace", csi + "127;5u", "Delete session"],
  ["edit-ctrl-backspace", "orchix" + csi + "127;5u", "> orchi"],
  ["cancel-delete", "iris\x04", "Delete session"], ["delete", "orchid\x04", "Delete session"],
  ["sort", "\x13", "Sort: Name"], ["named", "\x0e", "Filter: Named"],
] as const) {
  await live("picker." + name, async (s, f) => {
    s.send("/resume\r");
    await s.see("Resume Session");
    await s.see("orchid");
    s.send(keys);
    await s.see(expected);
    if (name === "path") await s.see("orchid.jsonl");
    if (name === "edit-ctrl-backspace") assert(!s.read().includes("Delete session"));
    if (name === "cancel-delete") {
      s.send(esc);
      await s.gone("Delete session");
      await s.see("> iris");
      assert(existsSync(join(f.sessions, "iris.jsonl")));
    }
    if (name === "delete") {
      s.send("\r");
      await s.see("No matching sessions");
      assert(!existsSync(join(f.sessions, "orchid.jsonl")));
      assert(existsSync(join(f.sessions, "iris.jsonl")));
    }
  }, { sessions: true });
}

for (const [name, env, clipboard, expected] of [
  ["wayland-text", { WAYLAND_DISPLAY: "test" }, { "wl-paste": 'if [ "$1" = --list-types ]; then echo text/plain; else printf "Wayland text"; fi' }, "> Wayland text"],
  ["x11-text", { DISPLAY: ":99" }, { xclip: 'case "$*" in *TARGETS*) echo text/plain;; *) printf "X11 text";; esac' }, "> X11 text"],
  ["wayland-image", { WAYLAND_DISPLAY: "test" }, { "wl-paste": 'if [ "$1" = --list-types ]; then echo image/png; else printf "\\211PNG\\r\\n\\032\\n"; fi' }, "Attached clipboard image"],
  ["x11-fallback", { WAYLAND_DISPLAY: "test", DISPLAY: ":99" }, { "wl-paste": "exit 1", xclip: 'case "$*" in *TARGETS*) echo image/png;; *) printf "\\211PNG\\r\\n\\032\\n";; esac' }, "Attached clipboard image"],
] as const) {
  await live("clipboard." + name, async s => {
    s.send("\x16");
    await s.see(expected);
  }, { env, clipboard });
}

await live("settings.mouse-filter", async s => {
  s.send("/settings\r");
  await s.see("Search settings");
  s.send("thme");
  await s.see("> thme");
  s.send(mouse(s.row("> thme"), 7) + "e");
  await s.see("> theme");
});

await live("picker.paste-edit", async s => {
  s.send("/resume\r");
  await s.see("Resume Session");
  s.send(csi + "200~orchd" + csi + "201~" + csi + "D" + "i");
  await s.see("> orchid");
  await s.see("→ orchid");
}, { sessions: true });

await live("picker.pointer-edit", async s => {
  s.send("/resume\r");
  await s.see("Resume Session");
  s.send("orchd");
  await s.see("> orchd");
  s.send(mouse(s.row("> orchd"), 9) + "i");
  await s.see("> orchid");
  await s.see("→ orchid");
}, { sessions: true });

await direct("picker.status-restore", { sessions: true, env: { PI_PROGRAM_STATUS: "1" } }, async p => {
  p.send("/resume\r");
  await p.see("Resume Session");
  p.send("iris\x04");
  await p.see("state=blocked:app=pi:kind=permission");
  const offset = p.raw().length;
  p.send(esc);
  await until(() => p.raw().slice(offset), "state=idle:app=pi");
});

await live("picker.active-alias", async (s, f) => {
  s.send("/resume\r");
  await s.see("Resume Session");
  s.send("iris\x04");
  await s.see("Cannot delete the currently active session");
  assert(!s.read().includes("Delete session"));
  assert(existsSync(join(f.sessions, "iris.jsonl")));
}, { sessions: true, resumeAlias: true });

await live("render.termux-height", async s => {
  s.send("termux draft");
  await s.see("> termux draft");
  for (const height of [16, 40]) {
    s.resize(100, height);
    await until(() => String(s.read().split("\n").length), String(height + 1));
    await s.see("local/probe");
    await s.see("> termux draft");
    assert.equal(s.read().split("termux draft").length, 2);
  }
}, { env: { TERMUX_VERSION: "test" } });

await live("widgets.reflow", async s => {
  await s.see("widget-one");
  await s.see("widget-bottom");
  s.send("kept");
  await s.see("> kept");
  s.resize(72, 24);
  await until(() => String(s.read().split("\n").length), "25");
  await s.see("widget-bottom");
  const rows = ["widget-one", "widget-two", "> kept", "widget-bottom"].map(text => s.row(text));
  assert(rows.every((row, i) => i === 0 || row > rows[i - 1]));
}, { widgets: true, env: { PI_BUN_BIN: process.execPath } });

type Screen = ReturnType<typeof screen>;
const up = csi + "A", down = csi + "B", left = csi + "D", right = csi + "C";
async function openMenu(s: Screen, command: string, title: string) {
  s.send(command + "\r");
  await s.see("── " + title + " ");
}

await live("manager.mcp.empty", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  await s.see("No MCP servers configured.");
  s.send("\r");
  s.send(esc);
  await s.gone("MCP servers");
  s.send("after-close");
  await s.see("> after-close");
});

await live("manager.mcp.connected", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  await s.see("→ counter  connected");
  s.send("\r");
  await s.see("MCP server: counter");
  await s.see("→ Session tools");
}, { mcp: "stdio" });

await live("manager.mcp.tool-history", async s => {
  s.send("count\r");
  await s.see("tallied");
  await openMenu(s, "/mcp", "MCP servers");
  s.send("\r\r");
  await s.see("Session tools: counter");
  assert(s.read().split("\n").some(row => row.trim().replaceAll("│", "").trim() === "tally"));
}, { mcp: "stdio", turns: [{ name: "mcp__counter__tally", args: {} }, "tallied"] });

await live("manager.mcp.empty-tools", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  s.send("\r\r");
  await s.see("No tools used in this session.");
  s.send(esc);
  await s.see("→ Session tools");
}, { mcp: "stdio" });

await live("manager.mcp.reconnect", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  s.send("\r" + down + "\r");
  await s.see("Restart mito to reconnect counter");
  s.send(esc);
  await s.see("→ Reconnect instructions");
}, { mcp: "stdio" });

await live("manager.mcp.disabled", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  await s.see("→ srv00  disabled");
  s.send("\r" + up + "\r");
  await s.see("Run /mcp enable srv00 to connect for this session.");
}, { mcp: "many" });

await live("manager.mcp.paging", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  assert(!s.read().includes("srv12"));
  s.send(csi + "6~");
  await s.see("→ srv12");
  assert(!s.read().includes("srv00"));
  s.send(csi + "5~");
  await s.see("→ srv00");
}, { mcp: "many" });

await live("manager.mcp.wrap-resize", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  s.send(up);
  await s.see("→ srv14");
  s.resize(46, 12);
  await until(() => String(s.read().split("\n").length), "13");
  await s.see("→ srv14");
  s.send(down);
  await s.see("→ srv00");
}, { mcp: "many" });

await live("manager.mcp.backstack", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  s.send(down + down + "\r");
  await s.see("MCP server: srv02");
  s.send(esc);
  await s.see("→ srv02");
  s.send("\x03");
  await s.gone("MCP servers");
  assert(!s.read().includes("again to exit"));
}, { mcp: "many" });

await live("manager.mcp.remap", async s => {
  await openMenu(s, "/mcp", "MCP servers");
  await s.see("ctrl+y open");
  s.send("\x0e\x19");
  await s.see("MCP server: srv01");
  s.send("\x07");
  await s.see("→ srv01");
}, { mcp: "many", keys: { "tui.select.down": ["ctrl+n"], "tui.select.confirm": ["ctrl+y"], "tui.select.cancel": ["ctrl+g"] } });

for (const [label, path, arg] of [
  ["quoted", "with spaces.jsonl", '"with spaces.jsonl"'],
  ["apostrophe", "john's.jsonl", "john's.jsonl"],
] as const) {
  await live("manager.import." + label, async (s, f) => {
    const original = readFileSync(join(f.sessions, "iris.jsonl"), "utf8");
    const source = join(f.root, path);
    writeFileSync(source, original);
    await openMenu(s, "/import " + arg, "Import Session");
    await s.see(path + "?");
    s.send("\r");
    await s.see("Imported session copy");
    assert.equal(readFileSync(source, "utf8"), original);
  }, { sessions: true });
}

await live("manager.import.missing", async s => {
  s.send('/import "not here.jsonl"\r');
  await s.see("File not found: not here.jsonl");
  s.send("still-editing");
  await s.see("> still-editing");
});

const importCmd = "/import records/iris.jsonl";
await live("manager.import.cancel", async s => {
  await openMenu(s, importCmd, "Import Session");
  s.send("N");
  await s.see("→ Cancel");
  s.send("\r");
  await s.gone("Import Session");
  assert(!s.read().includes("Imported session copy"));
}, { sessions: true });

await live("manager.import.toggle", async s => {
  await openMenu(s, importCmd, "Import Session");
  s.send("\t");
  await s.see("→ Cancel");
  s.send("Y");
  await s.see("→ Replace current session");
  s.send(right + "\r");
  await s.gone("Import Session");
  assert(!s.read().includes("Imported session copy"));
}, { sessions: true });

await live("manager.import.interrupt", async s => {
  await openMenu(s, importCmd, "Import Session");
  s.send("\x03");
  await s.gone("Import Session");
  s.send("draft");
  await s.see("> draft");
  assert(!s.read().includes("again to exit"));
}, { sessions: true });

await live("manager.import.remap", async s => {
  await openMenu(s, importCmd, "Import Session");
  await s.see("ctrl+y confirm");
  s.send("\r" + down);
  await s.see("→ Cancel");
  s.send(up + "\x19");
  await s.see("Imported session copy");
}, { sessions: true, keys: { "tui.select.confirm": ["ctrl+y"] } });

await live("manager.trust.session", async s => {
  await openMenu(s, "/trust", "Project Trust");
  s.send(down + down + "\r");
  await s.see("Trusted project for this session only");
});

await live("manager.trust.remap", async s => {
  await openMenu(s, "/trust", "Project Trust");
  s.send("\x10");
  await s.see("→   Do not trust");
  s.send("\x07");
  await s.gone("Project Trust");
  assert(!s.read().includes("Project marked as untrusted"));
}, { keys: { "tui.select.up": ["ctrl+p"], "tui.select.cancel": ["ctrl+g"] } });

await live("manager.delete.cancel", async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  s.send("iris\x04");
  await s.see("Delete session");
  s.send("\x07");
  await s.gone("Delete session");
  await s.see("> iris");
  assert(existsSync(join(f.sessions, "iris.jsonl")));
}, { sessions: true, keys: { "tui.select.cancel": ["ctrl+g"] } });

await live("manager.delete.confirm", async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  s.send("iris\x04");
  await s.see("ctrl+y confirm");
  s.send("\x19");
  await until(() => String(existsSync(join(f.sessions, "iris.jsonl"))), "false");
  assert(existsSync(join(f.sessions, "orchid.jsonl")));
}, { sessions: true, keys: { "tui.select.confirm": ["ctrl+y"] } });

await live("manager.model.name", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("Ocean");
  await s.see("Model Name: Ocean Blue");
  await s.see("→   azure [local] 1M");
  s.send("\r");
  await s.see("Switched model to local/azure");
}, { models: true });

await live("manager.model.continue", async s => {
  await openMenu(s, "/model azx", "Model Selector");
  await s.see("No matching models");
  s.send("\x7fure");
  await s.see("> azure");
  await s.see("→   azure");
}, { models: true });

await live("manager.model.middle", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("azre" + left + left + "u");
  await s.see("> azure");
  await s.see("→   azure");
}, { models: true });

await live("manager.model.delete-forward", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("xplum\x01" + csi + "3~");
  await s.see("> plum");
  await s.see("→   plum");
}, { models: true });

await live("manager.model.kill", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("junkamber\x01" + right.repeat(4) + "\x15");
  await s.see("> amber");
  await s.see("→   amber");
}, { models: true });

await live("manager.model.paste", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("amr" + left + csi + "200~be" + csi + "201~");
  await s.see("> amber");
  s.send("\x1f");
  await s.see("> amr");
}, { models: true });

await live("manager.model.mouse", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("zure");
  await s.see("> zure");
  s.send(mouse(s.row("> zure"), 5) + "a");
  await s.see("> azure");
  await s.see("→   azure");
}, { models: true });

await live("manager.model.selection", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("a" + down);
  await s.see("(2/");
  const selected = s.read().match(/→\s+(?:✓ )?(\S+) \[local\]/)?.[1];
  assert(selected);
  s.send(left + right + "\x05\r");
  await s.see("Switched model to local/" + selected);
}, { models: true });

await live("manager.model.save", async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  await s.see("ctrl+y default");
  s.send("plum\x19");
  await s.see("saved as default");
  const settings = JSON.parse(readFileSync(join(f.root, "agent", "settings.json"), "utf8"));
  assert.equal(settings.defaultModel, "plum");
}, { models: true, keys: { "app.models.save": ["ctrl+y"] } });

await live("manager.model.remap", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("amber\r");
  s.send("\x15plum\x19");
  await s.see("Switched model to local/plum");
  assert(!s.read().includes("Switched model to local/amber"));
}, { models: true, keys: { "tui.select.confirm": ["ctrl+y"] } });

await live("manager.rename.paste", async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  s.send("iris\x12");
  await s.see("Rename: iris");
  s.send("\x15" + csi + "200~東青" + csi + "201~" + left + "方");
  await s.see("Rename: 東方青");
  s.send("\r");
  await s.gone("Rename Session");
  await until(() => readFileSync(join(f.sessions, "iris.jsonl"), "utf8"), "東方青");
}, { sessions: true });

await live("manager.rename.eof", async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  s.send("iris\x12");
  await s.see("Rename: iris");
  s.send("\x15\x04");
  await s.see("── Resume Session (Current Folder)");
  await s.see("> iris");
  assert(!s.read().includes("Delete session"));
  assert(existsSync(join(f.sessions, "iris.jsonl")));
}, { sessions: true });

await live("manager.rename.remap", async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  s.send("iris\x12");
  await s.see("ctrl+y to save");
  s.send("-new\x19");
  await until(() => readFileSync(join(f.sessions, "iris.jsonl"), "utf8"), "iris-new");
}, { sessions: true, keys: { "tui.input.submit": ["ctrl+y"] } });

for (const [test, filter, selected] of [
  ["empty-labels", "\x0c", "assistant: second-reply"],
  ["ancestor", "\x15", "user: second-question"],
] as const) {
  await live("manager.tree." + test, async s => {
    s.send("first-question\r");
    await s.see("first-reply");
    s.send("second-question\r");
    await s.see("second-reply");
    await openMenu(s, "/tree", "Session Tree");
    await s.see("→ assistant: second-reply");
    s.send(filter);
    if (test === "empty-labels") {
      await s.see("No matching tree entries");
      s.send("\x04");
    }
    await s.see("→ " + selected);
  }, { turns: ["first-reply", "second-reply"] });
}

for (const [name, query, value] of [
  ["model-provider", "/model azureloc", "/model local/azure"],
  ["model-name", "/model ocean blue", "/model local/azure"],
  ["login-badge", "/login subscription github", "/login github-copilot"],
  ["login-custom", "/login api local", "/login local"],
] as const) {
  await live("manager.autocomplete." + name, async (s, f) => {
    s.send(query);
    await s.see("→ " + value.split(" ")[1]);
    s.send("\t");
    await s.see("> " + value);
    assert.equal(f.calls(), 0);
  }, { models: true });
}

await live("manager.settings.theme-marker", async s => {
  await openMenu(s, "/settings", "Settings");
  s.send("theme\r");
  await s.see("→ ✓ dark (current)");
  s.send(down);
  await s.gone("→ ✓ dark");
  await s.see("✓ dark (current)");
  s.send(esc);
  await s.gone("Theme Selector");
  await openMenu(s, "/theme", "Theme Selector");
  await s.see("→ ✓ dark (current)");
});

await live("manager.settings.remapped-paging", async s => {
  await openMenu(s, "/settings", "Settings");
  s.send("\x0e".repeat(5));
  await s.see("→ Notices");
  s.send("\x10".repeat(5));
  await s.see("→ Theme");
}, { keys: { "tui.select.pageDown": ["ctrl+n"], "tui.select.pageUp": ["ctrl+p"] } });

await live("manager.footer.wide-name", async s => {
  const name = "東京".repeat(16);
  s.send("/name " + name + "\r");
  await s.see("~ • " + name);
  s.resize(42, 17);
  await until(() => String(s.read().split("\n").length), "18");
  const rows = (await s.see("~ • 東京")).trimEnd().split("\n");
  assert(rows.at(-2)?.startsWith(" ~ • 東京"));
  assert(!rows.at(-2)?.includes(name));
  assert(rows.at(-1)?.includes("local/probe"));
  s.resize(100, 36);
  await s.see("~ • " + name);
});

const paste = (text: string) => csi + "200~" + text + csi + "201~";
const editorRows = (s: ReturnType<typeof screen>) =>
  s.read().split("\n").map(line => line.trim()).filter(line => line.startsWith("> "));

for (const [name, keys, expected] of [
  ["word-left-punctuation", "base::tail" + esc + "b!", "base::!tail"],
  ["word-left-unicode", "lead 東京" + csi + "1;5D!", "lead !東京"],
  ["word-right-whitespace", "a    beta gamma\x01" + esc + "f" + esc + "f!", "a    beta! gamma"],
  ["delete-word-back", "one two\x17!", "one !"],
  ["delete-word-forward", "one two\x01" + esc + "d!", "! two"],
  ["consecutive-kills", "one two\x17\x17\x19!", "one two!"],
  ["yank-pop", "first\x15second\x15\x19" + esc + "y!", "first!"],
  ["undo-kill", "some words\x17\x1f!", "some words!"],
  ["redo-kill", "some words\x17\x1f" + csi + "45;6u!", "some !"],
  ["word-across-newline", paste("first\nsecond") + "\x01" + esc + "b!", "first!"],
] as const) {
  await live("p8.editor." + name, async (s, f) => {
    s.send(keys);
    await until(() => editorRows(s).join("\n"), "> " + expected);
    assert.equal(f.calls(), 0);
  });
}

const drag = (row: number, col: number) => csi + "<32;" + col + ";" + row + "M";
const press = (row: number, col: number) => csi + "<0;" + col + ";" + row + "M";
const release = (row: number, col: number) => csi + "<0;" + col + ";" + row + "m";
const wheel = (button: number, row: number, col = 10) => csi + "<" + button + ";" + col + ";" + row + "M";

await live("p8.pointer.remapped-model-confirm", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("plum");
  await s.see("→   plum");
  s.send(mouse(s.row("→   plum"), 12));
  await s.see("Switched model to local/plum");
}, { models: true, keys: { "tui.select.confirm": ["ctrl+y"], "tui.select.down": ["enter"] } });

await live("p8.pointer.remapped-model-cancel", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send(mouse(1, 12));
  await s.gone("Model Selector");
  s.send("restored");
  await s.see("> restored");
}, { models: true, keys: { "tui.select.cancel": ["ctrl+y"], "tui.select.up": ["escape"] } });

await live("p8.pointer.remapped-settings-confirm", async s => {
  await openMenu(s, "/settings", "Settings");
  s.send("theme");
  await s.see("→ Theme");
  s.send(mouse(s.row("→ Theme"), 10));
  await s.see("Theme Selector");
}, { keys: { "tui.select.confirm": ["ctrl+y"] } });

await live("p8.pointer.remapped-settings-cancel", async s => {
  await openMenu(s, "/settings", "Settings");
  s.send(mouse(1, 10));
  await s.gone("Settings");
  s.send("settings-closed");
  await s.see("> settings-closed");
}, { keys: { "tui.select.cancel": ["ctrl+y"] } });

await live("p8.pointer.drag-back-does-not-confirm", async s => {
  await openMenu(s, "/model", "Model Selector");
  s.send("azure");
  await s.see("→   azure");
  const row = s.row("→   azure");
  s.send(press(row, 12) + drag(row, 16) + release(row, 12));
  s.send("loc");
  await s.see("> azureloc");
  assert(!s.read().includes("Switched model"));
}, { models: true });

for (const [name, report] of [
  ["wheel-release", row => wheel(65, row).slice(0, -1) + "m"],
  ["horizontal-wheel", row => wheel(66, row) + wheel(67, row)],
  ["malformed-button", row => csi + "<;10;" + row + "M" + release(row, 10)],
  ["extra-field", row => csi + "<0;10;" + row + ";2M" + release(row, 10)],
] satisfies [string, (row: number) => string][]) {
  await live("p8.pointer." + name, async s => {
    await openMenu(s, "/model", "Model Selector");
    s.send("local");
    const model = (await s.see("[local]")).match(/→\s+(?:✓ )?(\S+) \[local\]/)?.[1];
    assert(model);
    s.send(report(s.row("→")) + "\r");
    await s.see("Switched model to local/" + model);
  }, { models: true });
}

for (const [name, text, column, count, copied] of [
  ["word", "start middle end", 12, 2, "middle"],
  ["path", "path=a/b.txt end", 12, 2, "a/b.txt"],
  ["wide", "word: 東京/名 end", 11, 2, "東京/名"],
  ["emoji", "tag: 👩‍💻/file end", 10, 2, "👩‍💻/file"],
  ["line", "start middle end", 12, 3, "start middle end"],
  ["space", "left   right", 9, 2, "   "],
] as const) {
  await direct("p8.selection." + name, {}, async p => {
    p.send(text);
    await p.see(text);
    // The direct PTY uses 32 rows. A one-line draft sits above its border and two footer rows.
    p.send(mouse(29, column).repeat(count));
    await p.see(esc + "]52;c;" + Buffer.from(copied).toString("base64"));
  });
}

for (const [name, markdown, expected, missing] of [
  ["table-alignment", "| Axis | Value |\n| :--- | ---: |\n| wide | 42 |", "│ wide │    42 │", "| :---"],
  ["table-escape", "| A | B |\n| --- | --- |\n| a\\|b | two |", "a|b", "a\\|b"],
  ["table-quote", "> | City | Count |\n> | --- | ---: |\n> | 東京 | 6 |", "│ │ 東京", "| ---:"],
  ["table-wide-link", "| Link | Note |\n| --- | --- |\n| [東京](https://example.test) | done |", "│ 東京", "[東京]"],
  ["fenced-list", "4. first\n~~~text\n1. literal number\n~~~\n1. last", "5. last", "5. literal"],
  ["fence-length", "\`\`\`\`text\n\`\`\`\nfence contents\n\`\`\`\`", "fence contents", "\`\`\`\`text"],
  ["nested-bullet", "3. parent item\n   - child item\n1. next item", "4. next item", "1. next item"],
] as const) {
  await live("p8.markdown." + name, async (s, f) => {
    s.send("render\r");
    await s.see("Markdown rendering complete");
    const output = await s.see(expected);
    assert(!output.includes(missing), output);
    assert.equal(f.calls(), 1);
  }, { turns: [markdown + "\n\nMarkdown rendering complete"] });
}

for (const [name, env, clipboard, expected] of [
  ["mime-priority", { WAYLAND_DISPLAY: "probe" }, {
    "wl-paste": 'if [ "$1" = --list-types ]; then printf "image/jpeg\\nimage/png\\n"; elif [ "$2" = image/png ]; then printf PNG; fi',
  }, "Attached clipboard image (image/png, 3 bytes)"],
  ["mime-parameter", { WAYLAND_DISPLAY: "probe" }, {
    "wl-paste": 'if [ "$1" = --list-types ]; then echo "image/png;variant=test"; elif [ "$2" = "image/png;variant=test" ]; then printf PNG; fi',
  }, "Attached clipboard image (image/png, 3 bytes)"],
  ["wayland-transfer-failure", { WAYLAND_DISPLAY: "probe", DISPLAY: ":77" }, {
    "wl-paste": 'if [ "$1" = --list-types ]; then echo image/png; else exit 1; fi',
    xclip: 'case "$*" in *TARGETS*) echo image/jpeg;; *) printf JPG;; esac',
  }, "Attached clipboard image (image/jpeg, 3 bytes)"],
  ["x11-targets", { DISPLAY: ":77" }, {
    xclip: 'case "$*" in *TARGETS*) printf "UTF8_STRING\\nimage/webp\\n";; *image/webp*) printf WEBP;; esac',
  }, "Attached clipboard image (image/webp, 4 bytes)"],
] as const) {
  await live("p8.clipboard." + name, async s => {
    s.send("\x16");
    await s.see(expected);
  }, { env, clipboard });
}

const colorNotify = csi + "?2031";
await direct("p8.theme.preview-system-keeps-explicit-mode", { theme: "light" }, async p => {
  p.send("/theme\r");
  await p.see("Theme Selector");
  const before = p.raw().length;
  p.send(down);
  await until(() => p.raw().slice(before).replaceAll(/\x1b\[[0-9;]*m/g, ""), "→   system");
  assert(!p.raw().includes(colorNotify + "h"));
  p.send("\r");
  await p.see(colorNotify + "h");
  await p.see(query);
});
await direct("p8.theme.preview-light-keeps-system-watch", { theme: "system" }, async p => {
  await p.see(colorNotify + "h");
  p.send("/theme\r");
  await p.see("Theme Selector");
  const before = p.raw().length;
  p.send(up);
  await until(() => p.raw().slice(before).replaceAll(/\x1b\[[0-9;]*m/g, ""), "→   light");
  assert(!p.raw().includes(colorNotify + "l"));
  p.send(csi + "27u" + "restored");
  await p.see("restored");
  assert(!p.raw().includes(colorNotify + "l"));
});

await direct("p8.resize.synchronized-width-redraw", {}, async p => {
  p.send("resize draft");
  await p.see("resize draft");
  const before = p.raw().length;
  p.resize(54, 20);
  const render = await until(() => p.raw().slice(before), csi + "?2026l");
  assert(render.includes(csi + "?2026h"));
  assert(render.includes("resize draft"));
  assert(!render.includes(csi + "?1049"));
});

await live("p8.overlay.non-capturing-paste-after-selector-resize", async s => {
  s.send("/radius\r");
  await s.see(logo);
  s.send("draft\x0c");
  await s.see("Model Selector");
  s.resize(80, 26);
  s.send(esc);
  await s.gone("Model Selector");
  s.send(paste(" preserved"));
  await s.see("> draft preserved");
  await s.see(logo);
});

await live("p9.ansi.ris-and-single-byte-esc", async s => {
  s.send("run ansi\r");
  await s.see("ANSI-RIS-DONE");
  const out = await s.see("RIS=[done]");
  const body = out.split("\n").filter(l => l.trim().startsWith("RIS=")).join("\n");
  assert.equal(body.trim(), "RIS=[done] ESC=[ok:ok:ok:ok:ok:ok:ok:ok:ok:ok]", out);
}, {
  turns: [
    { name: "bash", args: { command: "printf 'RIS=[\\033cdone] ESC=[\\033gok:\\033hok:\\033iok:\\033jok:\\033kok:\\033lok:\\033mok:\\033rok:\\033sok:\\033tok]\\n'" } },
    "ANSI-RIS-DONE",
  ],
});

await live("p9.ansi.tool-output-sgr-osc-private-csi-keypad", async s => {
  s.send("run tool ansi\r");
  await s.see("ANSI-TOOL-DONE");
  const out = await s.see("SGR=aredlinkz");
  const lines = out.split("\n").map(l => l.trim());
  assert(lines.includes("SGR=aredlinkz"), out);
  assert(lines.includes("PRIV=step 1|ab|ab|ab|ab|ab"), out);
  assert(lines.includes("KEY=123 tests passed|42 files|10 items"), out);
}, {
  turns: [
    { name: "bash", args: { command: "printf 'SGR=a\\033[31mred\\033[0m\\033]8;;https://example.com\\007link\\033]8;;\\007z\\nPRIV=\\033[<35;59;1Mstep 1|a\\033[<0;10;20mb|a\\033[>0;276;0cb|a\\033[>cb|a\\033[=5hb|a\\302\\233<35;59;1Mb\\nKEY=\\033[?1h\\033=123 tests passed|\\033[?1l\\033>42 files|\\033<10 items\\n'" } },
    "ANSI-TOOL-DONE",
  ],
});

await live("p9.ansi.streaming-split-private-csi", async (s, f) => {
  // Use a script file so the bash tool-call preview never contains raw escape fragments.
  // The live observer paints Bash output at ToolExecutionEnd.
  writeFileSync(join(f.root, "emit.sh"), [
    "#!/bin/sh",
    "printf 'S1[\\033[<35;59'",
    "sleep 0.15",
    "printf ';1Mstep 1] S2[\\033[?2026h\\033]8;;https://example.com\\007link\\033]8;;\\007] S3[\\033=123 tests passed] S4[\\033cdone]\\n'",
  ].join("\n") + "\n", { mode: 0o700 });
  s.send("run split bash\r");
  await s.see("ANSI-SPLIT-DONE");
  const out = await s.see("S4[done]");
  const lines = out.split("\n").map(l => l.trim());
  assert(lines.includes("S1[step 1] S2[link] S3[123 tests passed] S4[done]"), out);
  for (const frag of ["35;59", "[<", "?2026", ";1M", "cdone", "https://example.com"]) {
    assert(!out.includes(frag), "final leak of " + JSON.stringify(frag) + "\n" + out);
  }
}, {
  turns: [
    { name: "bash", args: { command: "sh emit.sh" } },
    "ANSI-SPLIT-DONE",
  ],
});

await live("p9.ansi.streaming-split-sse-midstream", async (s, f) => {
  s.send("stream split ansi\r");
  const assertNoFragments = (pane: string) => {
    for (const frag of ["35;59", "[<", "?2026", ";1M", "cdone", "https://example.com"]) {
      assert(!pane.includes(frag), "SSE leak of " + JSON.stringify(frag) + "\n" + pane);
    }
  };
  for (const [prefix, next, gate] of [
    ["S1[", "step 1", ".sse-gate-1"],
    ["S2[", "S2[link]", ".sse-gate-2"],
    ["S2[link]", "S4[done]", ".sse-gate-3"],
  ]) {
    const mid = await s.see(prefix);
    assert(!mid.includes(next), mid);
    assertNoFragments(mid);
    writeFileSync(join(f.root, gate), "1");
  }
  const out = await s.see("S4[done]");
  assert(out.includes("S1[step 1] S2[link] S3[123 tests passed] S4[done]"), out);
  assertNoFragments(out);
}, {
  turns: [{
    chunks: [
      "S1[\x1b[<35;59",
      ";1Mstep 1] S2[\x1b[?2026",
      "h\x1b]8;;https://example.com",
      "\x07link\x1b]8;;\x07] S3[\x1b=",
      "123 tests passed] S4[\x1bc",
      "done]",
    ],
    gates: [
      { after: 0, file: ".sse-gate-1" },
      { after: 1, file: ".sse-gate-2" },
      { after: 3, file: ".sse-gate-3" },
    ],
  }],
});

await live("p9.compaction.empty-session-notice", async s => {
  s.send("/compact\r");
  await s.see("Nothing to compact (session too small)");
  s.send("still-interactive");
  await s.see("> still-interactive");
});

await live("p9.compaction.live-compact-expand-collapse", async (s, f) => {
  for (const label of ["alpha", "beta", "gamma"]) {
    s.send("msg " + label + "\r");
    await s.see("reply-" + label);
  }
  s.send("/compact\r");
  const collapsed = await s.see("[compaction] Compacted from");
  assert(!collapsed.includes("COMPACTED-SUMMARY-MARKER"), collapsed);
  s.send(mouse(s.row("[compaction] Compacted from")));
  await s.see("COMPACTED-SUMMARY-MARKER");
  s.send(mouse(s.row("[compaction] Compacted from")));
  await s.gone("COMPACTED-SUMMARY-MARKER");
  s.send("after compact\r");
  await s.see("POST-COMPACT-OK");
  assert(f.calls() >= 5);
}, {
  turns: ["reply-alpha", "reply-beta", "reply-gamma", "COMPACTED-SUMMARY-MARKER", "POST-COMPACT-OK"],
});

await live("p9.compaction.settings-auto-compact-toggle", async s => {
  await openMenu(s, "/settings", "Settings");
  s.send("auto-compact");
  await s.see("Auto-compact");
  const before = s.read();
  assert(before.includes("Auto-compact") && before.includes("true"), before);
  s.send("\r");
  await s.see("false");
  s.send(esc);
  await s.gone("Settings");
  s.send("after-settings");
  await s.see("> after-settings");
});

await run("terminal.lifecycle.selects-alternate-screen-only-in-fullscreen [#19926]", {}, async f => {
  for (const mode of ["regular", "fullscreen"]) {
    let raw = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn([...f.cmd, "--tui-mode", mode], {
      cwd: f.root, env: f.env,
      terminal: { cols: 100, rows: 32, data(_, bytes) { raw += decoder.decode(bytes, { stream: true }); } },
    });
    const term = proc.terminal!;
    try {
      await until(() => raw, "local/probe");
      const startup = raw;
      const fullscreen = mode === "fullscreen";
      assert.equal(startup.includes(csi + "?1049h"), fullscreen, mode);
      for (const sequence of ["?25l", "?2004h", ">1u"]) {
        assert(startup.includes(csi + sequence), mode + " missing startup " + sequence);
      }

      term.write("\x04"); // Ctrl+D on an empty prompt.
      await until(() => proc.exitCode === null ? "running" : "exited", "exited");
      assert.equal(await proc.exited, 0, mode);
      const cleanup = await until(() => raw.slice(startup.length),
        fullscreen ? csi + "?1049l" : csi + "0m" + csi + "?25h");
      const restores = ["<u", "?2004l", "?25h"];
      if (fullscreen) restores.push("?1049l");
      let offset = 0;
      for (const sequence of restores) {
        const at = cleanup.indexOf(csi + sequence, offset);
        assert(at >= 0, mode + " missing ordered cleanup " + sequence + " in " + JSON.stringify(cleanup));
        offset = at + csi.length + sequence.length;
      }
      assert.equal(raw.split(csi + "?1049h").length - 1, Number(fullscreen), mode);
      assert.equal(raw.split(csi + "?1049l").length - 1, Number(fullscreen), mode);
      assert.equal(raw.split(csi + ">1u").length - 1, 1, mode);
      assert.equal(raw.split(csi + "<u").length - 1, 1, mode);
    } finally {
      if (proc.exitCode === null) proc.kill(9);
      await proc.exited;
      term.close();
    }
  }
});

const liveEditor = (name: string, opts: Options, fn: (s: Screen, f: Fixture) => Promise<void>) =>
  run(name, opts, async f => {
    const s = screen(f);
    s.start();
    try {
      s.retainExitedPane();
      const pid = s.panePid();
      assert(Number.isInteger(pid) && pid > 0, "expected the mito pane PID");
      try {
        await s.see("local/probe");
        await fn(s, f);
        s.send("\x04"); // The scenario leaves the editor empty and focused.
        // tmux can mark the pane dead before it records the process exit status.
        assert.equal(await until(s.exitStatus, "exited:0"), "exited:0");
      } finally {
        if (s.exitStatus() === "running") {
          try {
            process.kill(pid, "SIGKILL");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
          }
          await until(s.exitStatus, "exited:");
        }
      }
    } finally { s.stop(); }
  });

await liveEditor("editor.history.explicit-binding-precedes-model-cycling [#19469]", {
  models: true,
  turns: ["History response"],
  keys: { "tui.editor.historyPrevious": ["ctrl+p"], "tui.editor.historyNext": ["ctrl+n"] },
}, async (s, f) => {
  s.send("previous prompt\r");
  await s.see("History response");
  s.send("draft");
  await s.see("> draft");
  s.send("\x10"); // Ctrl+P
  await until(() => editorRows(s).join("\n"), "> previous prompt");
  assert(s.read().includes("local/probe"));
  assert(!s.read().includes("Switched model"));
  s.send("\x0e"); // Ctrl+N
  await s.see("> draft");
  assert.equal(f.calls(), 1);
  s.send("\x03"); // Clear the draft before exiting.
  await s.gone("> draft");
});

const lineStart = "\x01", lineEnd = "\x05", killWord = "\x17", yank = "\x19";
const killStart = "\x15", killEnd = "\x0b", killNext = esc + "d", yankPop = esc + "y";
const undo = csi + "45;5u";

// The model selector's search uses the same single-line widget as the upstream Input tests.
// Each phase waits for the entire search field to match. Use the cursor column to distinguish
// trailing input spaces from the overlay's padding, and type a witness after no-op shortcuts.
const modelInputCases: [string, [keys: string, value: string][]][] = [
  ["ascii-backward-word-boundaries [#25063]", [
    ["foo.bar" + lineEnd + killWord, "foo."],
    [lineStart + killEnd + "foo:bar" + lineEnd + killWord, "foo:"],
  ]],
  ["unicode-backward-word-boundaries [#25064]", [
    ["你好世界。你好，世界" + lineEnd + killWord, "你好世界。你好，"],
    [killWord, "你好世界。你好"],
    [killWord, "你好世界。"],
    [killWord, "你好世界"],
    [killWord, "你好"],
    [killWord, ""],
  ]],
  ["yank-empty-ring [#25067]", [
    ["test", "test"],
    [lineEnd + yank + "!", "test!"],
  ]],
  ["yank-pop-single-entry [#25070]", [
    ["only", "only"],
    [lineEnd + killWord, ""],
    [yank, "only"],
    [yankPop + "!", "only!"],
  ]],
  ["typing-breaks-kill-accumulation [#25072]", [
    ["foo bar baz" + lineEnd + killWord, "foo bar "],
    ["x", "foo bar x"],
    [killWord, "foo bar "],
    [yank, "foo bar x"],
    [yankPop, "foo bar baz"],
  ]],
  ["typing-breaks-yank-pop-chain [#25073]", [
    ["first", "first"],
    [lineEnd + killWord, ""],
    ["second", "second"],
    [lineEnd + killWord, ""],
    [yank, "second"],
    ["x", "secondx"],
    [yankPop + "!", "secondx!"],
  ]],
  ["restores-killed-line-suffix [#25075]", [
    ["prefix|suffix" + lineStart + right.repeat(6) + killEnd, "prefix"],
    [yank, "prefix|suffix"],
  ]],
  ["forward-kills-accumulate [#25076]", [
    ["hello world test" + lineStart + killNext, " world test"],
    [killNext, " test"],
    [yank, "hello world test"],
  ]],
  ["ascii-forward-word-boundaries [#25077]", [
    ["foo.bar baz" + lineStart + killNext, ".bar baz"],
    [killNext, "bar baz"],
    [killNext, " baz"],
  ]],
  ["undo-backspace [#25084]", [
    ["hello\x7f", "hell"],
    [undo, "hello"],
  ]],
  ["undo-forward-delete [#25085]", [
    ["hello" + lineStart + right + csi + "3~", "hllo"],
    [undo, "hello"],
  ]],
  ["undo-backward-word-kill [#25086]", [
    ["hello world" + killWord, "hello "],
    [undo, "hello world"],
  ]],
  ["undo-kill-to-line-end [#25087]", [
    ["hello world" + lineStart + right.repeat(6) + killEnd, "hello "],
    [undo, "hello world"],
  ]],
  ["undo-kill-to-line-start [#25088]", [
    ["hello world" + lineStart + right.repeat(6) + killStart, "world"],
    [undo, "hello world"],
  ]],
  ["undo-yank [#25089]", [
    ["hello ", "hello "],
    [killWord, ""],
    [yank, "hello "],
    [undo, ""],
  ]],
  ["undo-forward-word-kill [#25091]", [
    ["hello world" + lineStart + killNext, " world"],
    [undo, "hello world"],
  ]],
  ["movement-breaks-typing-undo-group [#25092]", [
    ["abc" + lineStart + lineEnd + "de", "abcde"],
    [undo, "abc"],
    [undo, ""],
  ]],
];

for (const [name, steps] of modelInputCases) {
  await liveEditor("editor.model-search." + name, {
    keys: { "app.models.save": ["ctrl+s"] }, turns: [],
  }, async (s, f) => {
    await openMenu(s, "/model", "Model Selector");
    await s.see("Type to filter models...");
    for (const [keys, value] of steps) {
      s.send(keys);
      const expected = value === "" ? "Type to filter models..." : value.trimEnd();
      await until(() => {
        const pane = s.read();
        const rows = pane.split("\n");
        const heading = rows.findIndex(row => row.includes("Model Selector"));
        const field = heading >= 0 ? rows[heading + 2] : undefined;
        if (field?.startsWith("  > ") && field.slice(4).trimEnd() === expected &&
            (!value.endsWith(" ") || s.cursorColumn() === 4 + value.length)) return "matched search value";
        return "waiting for search value " + JSON.stringify(value) + "\n" + pane;
      }, "matched search value");
    }
    assert.equal(f.calls(), 0);
    s.send(esc);
    await s.gone("Model Selector");
  });
}

// These widths exclude the fullscreen composer's four gutter and padding cells.
for (const [name, width, chunks] of [
  ["space-at-margin [#24875]", 12, ["hello world ", "test"]],
  ["word-fits-next-row [#24877]", 12, ["      ", "aaaaaaaaaaaa"]],
  ["group-fits-next-row [#24878]", 30, ["Lorem ipsum dolor sit ", "amet,    consectetur"]],
  ["group-exactly-fills-next-row [#24879]", 30, ["Lorem ipsum dolor sit ", "amet," + " ".repeat(14) + "consectetur"]],
  ["word-and-spaces-overflow [#24880]", 30, ["Lorem ipsum dolor sit ", "amet," + " ".repeat(15), "consectetur"]],
  ["spaces-fill-wrapped-row [#24881]", 30, ["Lorem ipsum dolor sit ", "amet," + " ".repeat(25), "consectetur"]],
] as const) {
  await liveEditor("live-candidate.editor.wrap." + name, {}, async (s, f) => {
    s.resize(width + 4, 36);
    s.send(chunks.join(""));
    const expected = chunks.map((chunk, i) => ((i === 0 ? " > " : "   ") + chunk).trimEnd());
    await until(() => {
      const rows = s.read().split("\n");
      const bottomBorder = rows.length - 4;
      const editor = rows.slice(bottomBorder - expected.length, bottomBorder);
      return rows[bottomBorder] === "─".repeat(width + 4) &&
        editor.every((row, i) => row === expected[i]) ? "matched editor rows" : rows.join("\n");
    }, "matched editor rows");
    s.send("\x03");
    await s.see("Message mito");
    assert.equal(f.calls(), 0);
  });
}

await liveEditor("live-candidate.editor.centered-scroll-indicators [#24858]", {}, async (s, f) => {
  s.resize(40, 36);
  s.send(Array.from({ length: 20 }, (_, i) => "line " + i).join(csi + "13;2u"));
  await s.see("line 19");
  s.send(up.repeat(10));
  const top = "─".repeat(15) + " ↑ 2 more " + "─".repeat(15);
  const bottom = "─".repeat(14) + " ↓ 10 more " + "─".repeat(15);
  const grid = await s.see(bottom);
  assert(grid.split("\n").includes(top), grid);
  s.send("\x03");
  await s.see("Message mito");
  assert.equal(f.calls(), 0);
});

await liveEditor("live-candidate.editor.cursor-after-wide-cell [#24865]", {}, async (s, f) => {
  s.send("A✅B");
  await s.see("> A✅B");
  assert.equal(s.cursorColumn(), 7);
  s.send("!");
  await s.see("> A✅B!");
  s.send("\x03");
  await s.see("Message mito");
  assert.equal(f.calls(), 0);
});

await liveEditor("live-candidate.editor.migrates-legacy-keybindings [#19940]", {
  keys: { cursorUp: ["up", "ctrl+p"], expandTools: ["ctrl+x"] },
}, async (s, f) => {
  const keys = join(f.env.PI_CODING_AGENT_DIR, "keybindings.json");
  assert.deepEqual(JSON.parse(readFileSync(keys, "utf8")), {
    "tui.editor.cursorUp": ["up", "ctrl+p"], "app.tools.expand": ["ctrl+x"],
  });
  s.send(paste("first\nsecond") + up + "!");
  await s.see("> first!");
  s.send("\x03");
  await s.see("Message mito");
});

await liveEditor("live-candidate.editor.prefers-namespaced-keybinding [#19941]", {
  keys: { expandTools: ["ctrl+x"], "app.tools.expand": ["ctrl+y"] },
  turns: [{ name: "read", args: { path: "sample.txt" } }, "Read completed"],
}, async (s, f) => {
  assert.deepEqual(JSON.parse(readFileSync(join(f.env.PI_CODING_AGENT_DIR, "keybindings.json"), "utf8")), {
    "app.tools.expand": ["ctrl+y"],
  });
  s.send("read the sample\r");
  await s.see("Read completed");
  s.send("\x18!");
  const before = await s.see("> !");
  assert(!before.includes("END-OF-FILE"), before);
  s.send("\x19");
  await s.see("END-OF-FILE");
  s.send("\x03");
  await s.see("Message mito");
});

for (const [name, input, expected] of [
  ["raw-backspace [#25139]", "one two\x7f\x08!", "one t!"],
  ["kitty-cyrillic-base-layout [#25154]", "discard" + csi + "1089::99;5u" + "kept", "kept"],
  ["kitty-key-without-base-layout [#25157]", "discard" + csi + "99;5u" + "kept", "kept"],
  ["kitty-unsupported-modifiers [#25159]", "kept" + csi + "99;17u" + "!", "kept!"],
] as const) {
  await liveEditor("live-candidate.terminal.input." + name, {
    env: { WT_SESSION: "" },
  }, async (s, f) => {
    s.send(input);
    const output = await s.see("> " + expected);
    assert(editorRows(s).includes("> " + expected), output);
    assert.equal(f.calls(), 0);
    s.send("\x03");
    await s.see("Message mito");
  });
}

for (const [name, sequence, key] of [
  ["kitty-symbol-beats-base-layout [#25156]", csi + "47::91;5u", "ctrl+/"],
  ["kitty-uppercase-shift-binding [#25158]", csi + "69;2u", "shift+e"],
] as const) {
  await liveEditor("live-candidate.terminal.input." + name, {
    keys: { "app.model.select": [key] },
  }, async (s, f) => {
    s.send(csi + "?1u" + sequence);
    await s.see("Model Selector");
    s.send(esc);
    await s.gone("Model Selector");
    assert.equal(f.calls(), 0);
  });
}

await liveEditor("live-candidate.terminal.lone-escape-dispatch [#25487]", {
  turns: ["Escape then Enter handled"],
}, async (s, f) => {
  s.send("keep draft\x0c");
  await s.see("Model Selector");
  s.send(esc);
  await s.gone("Model Selector");
  await s.see("> keep draft");
  assert.equal(f.calls(), 0);
  s.send("\r");
  await s.see("Escape then Enter handled");
  assert.equal(f.calls(), 1);
});

await liveEditor("live-candidate.editor.selector-keeps-default-cursor-binding [#25100]", {
  keys: { "tui.select.up": ["up", "ctrl+p"], "tui.select.down": ["down", "ctrl+n"] },
  mcp: "many",
}, async (s, f) => {
  await openMenu(s, "/mcp", "MCP servers");
  await s.see("→ srv00");
  s.send("\x0e");
  await s.see("→ srv01");
  s.send("\x10");
  await s.see("→ srv00");
  s.send(esc);
  await s.gone("MCP servers");
  s.send(paste("first\nsecond") + up + "!");
  await s.see("> first!");
  s.send("\x03");
  await s.see("Message mito");
  assert.equal(f.calls(), 0);
});

await direct("live-candidate.terminal.color-query-batch [#25555]", {
  theme: "system", turns: ["REPLIES-CONSUMED"],
}, async p => {
  const palette = Array.from({ length: 16 }, (_, i) => esc + "]4;" + i);
  const queryBatch = esc + "]10;?\x07" + query + palette.map(slot => slot + ";?\x07").join("") + csi + "c";
  await p.see(queryBatch);
  p.send(esc + "]10;#ffffff\x07" + esc + "]11;rgb:0000/0000/0000" + esc + "\\" +
    palette.map(slot => slot + ";#000000\x07").join("") + csi + "?62;22c" + "color input");
  await until(() => p.raw().replaceAll(/\x1b\[[0-9;]*m/g, ""), "> color input" + csi + "K");
  p.send("\r");
  await p.see("REPLIES-CONSUMED");
  await p.quit();
});

const dockTranscript = Array.from({ length: 50 }, (_, i) => "viewport-row-" + i).join("\n\n");

await liveEditor("live-candidate.fullscreen.fixed-dock-while-scrolling [#25705]", {
  turns: [dockTranscript],
}, async (s, f) => {
  s.send("populate viewport\r");
  await s.see("viewport-row-49");
  s.send("draft remains in dock");
  const grid = await s.see("> draft remains in dock");
  const dock = grid.split("\n").slice(-6);
  s.send(wheel(64, s.row("local/probe")));
  await s.gone("viewport-row-49");
  assert.deepEqual(s.read().split("\n").slice(-6), dock);
  s.send(wheel(65, s.row("local/probe")));
  await s.see("viewport-row-49");
  assert.deepEqual(s.read().split("\n").slice(-6), dock);
  assert.equal(f.calls(), 1);
  s.send("\x03");
  await s.see("Message mito");
});

await liveEditor("live-candidate.fullscreen.focused-list-consumes-page-keys [#25772]", {
  turns: [dockTranscript], mcp: "many",
}, async (s, f) => {
  s.send("populate viewport\r");
  await s.see("viewport-row-49");
  await openMenu(s, "/mcp", "MCP servers");
  await s.see("→ srv00");
  const transcriptRows = () => s.read().split("\n").filter(row => row.includes("viewport-row-"));
  const before = transcriptRows();
  assert(before.length > 0);
  s.send(csi + "6~" + csi + "1;5H");
  await s.see("→ srv12");
  assert.deepEqual(transcriptRows(), before);
  s.send(esc);
  await s.gone("MCP servers");
  assert.equal(f.calls(), 1);
});

await direct("live-candidate.fullscreen.external-editor-transcript-and-draft [#19929]", {
  env: { VISUAL: "probe-editor" },
  clipboard: { "probe-editor": [
    'case "$(cat "$1")" in',
    '  "initial draft") printf "FIRST-EDIT" > "$1" ;;',
    '  "FIRST-EDIT") printf "second edit" > "$1" ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join("\n") },
  turns: [dockTranscript],
}, async p => {
  p.send("populate viewport\r");
  await p.see("viewport-row-49");
  p.send("initial draft");
  await p.see("initial draft");
  for (const draft of ["FIRST-EDIT", "second edit"]) {
    const before = p.raw().length;
    p.send("\x07");
    await until(() => p.raw().slice(before), draft);
    const output = p.raw().slice(before);
    const leave = output.indexOf(csi + "?1049l");
    const enter = output.indexOf(csi + "?1049h", leave + 1);
    assert(leave >= 0 && enter > leave && output.indexOf(draft, enter) > enter, output);
    assert.deepEqual(output.slice(0, leave).match(/viewport-row-\d+/g),
      Array.from({ length: 50 }, (_, i) => "viewport-row-" + i));
  }
  p.send("\x03");
  await p.quit();
});

await liveEditor("batch3.autocomplete.alt-enter-runs-slash-command [#19471]", {}, async (s, f) => {
  s.send("/set");
  await s.see("│ /settings ");
  s.send(esc + "\r");
  await s.see("Search settings...");
  assert.equal(f.calls(), 0);
  s.send(esc);
  await s.gone("Search settings...");
});

await liveEditor("batch3.autocomplete.alt-enter-completes-file-without-follow-up [#19472]", {}, async (s, f) => {
  s.send("check @sam");
  await s.see("→ @sample.txt");
  s.send(esc + "\r" + "next");
  await s.see("> check @sample.txt next");
  await s.gone("→ @sample.txt");
  assert.equal(f.calls(), 0);
  s.send("\x03");
  await s.see("Message mito");
});

// EditorAutocompleteController.debounce_ms is 20 ms. Allow another 150 ms for the PTY to render.
const autocompleteObservationMs = 20 + 150;

await liveEditor("batch3.autocomplete.path-after-cjk-punctuation-needs-tab [#24938]", {
  files: ["文档/说明.md"],
}, async (s, f) => {
  s.send("查看，./文档/说");
  await s.see("> 查看，./文档/说");
  await Bun.sleep(autocompleteObservationMs);
  const draft = s.read();
  assert.doesNotMatch(draft, /说明\.md|╭─ (?:files|suggestions)/);
  s.send("\t");
  await s.see("> 查看，./文档/说明.md");
  assert.equal(f.calls(), 0);
  s.send("\x03");
  await s.see("Message mito");
});

await liveEditor("batch3.autocomplete.cjk-directory-then-file [#24939]", {
  files: ["文档/说明.md"],
}, async (s, f) => {
  for (const separator of [" ", "\u3000", "\u00a0", "，", "。"]) {
    const prefix = "查看" + separator;
    s.send(prefix + "文\t");
    await s.see("> " + prefix + "文档/");
    s.send("说\t!");
    await s.see("> " + prefix + "文档/说明.md!");
    s.send("\x03");
    await s.see("Message mito");
  }
  assert.equal(f.calls(), 0);
});

await liveEditor("batch3.autocomplete.command-without-argument-completer [#24968]", {}, async (s, f) => {
  s.send("/hotk");
  await s.see("│ /hotkeys ");
  s.send("\tdraft");
  await s.see("> /hotkeys draft");
  await Bun.sleep(autocompleteObservationMs);
  const pane = s.read();
  assert(!pane.includes("╭─ suggestions"), pane);
  assert(!pane.includes("╭─ commands"), pane);
  assert.equal(f.calls(), 0);
  s.send("\x03");
  await s.see("Message mito");
});

await liveEditor("batch3.autocomplete.cjk-letters-and-plain-paths-do-not-trigger [#24937]", {
  files: ["文档/说明.md"],
}, async (s, f) => {
  for (const text of ["查看@sam", "张三@example.com", "查看，./文档/说", "文档/说"]) {
    s.send(text);
    await s.see("> " + text);
    await Bun.sleep(autocompleteObservationMs);
    const pane = s.read();
    assert(!pane.includes("╭─ files"), pane);
    assert(!pane.includes("╭─ suggestions"), pane);
    s.send("\x03");
    await s.see("Message mito");
  }
  s.send("查看 @sam");
  await s.see("→ @sample.txt");
  s.send("\x03");
  await s.see("Message mito");
  assert.equal(f.calls(), 0);
});

await liveEditor("batch3.fullscreen.autocomplete-returns-page-keys-to-transcript [#25773]", {
  turns: [dockTranscript],
}, async (s, f) => {
  s.send("populate viewport\r");
  await s.see("viewport-row-49");
  s.send(csi + "5~");
  await s.gone("viewport-row-49");
  s.send("/");
  await s.see("╭─ commands");
  const firstChoice = (pane: string) => pane.split("\n").find(row => row.includes("│ /"));
  const topRow = (pane: string) => pane.split("\n").find(row => row.includes("viewport-row-"));
  const before = s.read();
  const initialChoice = firstChoice(before);
  const initialTop = topRow(before);
  assert(initialTop, before);
  s.send(csi + "6~");
  const paged = await until(() => {
    const pane = s.read();
    return firstChoice(pane) !== initialChoice ? pane : "";
  }, "╭─ commands");
  assert.equal(topRow(paged), initialTop);
  s.send(esc);
  await s.gone("╭─ commands");
  s.send(csi + "5~");
  await until(() => {
    const pane = s.read();
    return topRow(pane) !== initialTop ? pane : "";
  }, "viewport-row-");
  s.send(csi + "1;5F");
  await s.see("viewport-row-49");
  assert.equal(f.calls(), 1);
  s.send("\x03");
  await s.see("Message mito");
});

await liveEditor("batch3.fullscreen.overlay-restores-entire-covered-viewport [#25818]", {
  models: true, turns: [dockTranscript],
}, async (s, f) => {
  s.send("populate viewport\r");
  const before = await s.see("viewport-row-49");
  const transcript = (pane: string) => pane.split("\n").filter(row => row.includes("viewport-row-"));
  await openMenu(s, "/model", "Model Selector");
  assert(transcript(s.read()).length < transcript(before).length);
  s.send(esc);
  await s.gone("Model Selector");
  assert.deepEqual(transcript(s.read()), transcript(before));
  assert.equal(f.calls(), 1);
});

await liveEditor("batch3.mouse.multiline-editor-click-sets-insertion-point [#25335]", {}, async (s, f) => {
  s.send(paste("hello\nworld"));
  await s.see("world");
  s.send(mouse(s.row("> hello"), 6) + "X");
  const pane = await s.see("> heXllo");
  assert(pane.includes("world"), pane);
  assert.equal(f.calls(), 0);
  s.send("\x03");
  await s.see("Message mito");
});

await liveEditor("batch3.keys.legacy-ctrl-c-and-ctrl-d [#25160]", {}, async (s, f) => {
  s.send("draft to discard");
  await s.see("> draft to discard");
  s.send("\x03");
  await s.see("Message mito");
  assert(!s.read().includes("draft to discard"));
  assert.equal(s.exitStatus(), "running");
  assert.equal(f.calls(), 0);
  // liveEditor sends legacy Ctrl+D and verifies the process exits cleanly.
});

await liveEditor("batch3.keys.rebinding-submit-keeps-selector-enter [#25099]", {
  models: true, keys: { "tui.input.submit": ["enter", "ctrl+enter"] }, turns: ["MODIFIED-ENTER-OK"],
}, async (s, f) => {
  s.send("submit with a modifier" + csi + "13;5u");
  await s.see("MODIFIED-ENTER-OK");
  await openMenu(s, "/model", "Model Selector");
  s.send("azure");
  await s.see("→   azure");
  s.send("\r");
  await s.see("Switched model to local/azure");
  await s.gone("Model Selector");
  assert.equal(f.calls(), 1);
});

await liveEditor("batch3.model.current-marker-stays-on-active-model [#20270]", { models: true }, async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  await s.see("→ ✓ probe [local]");
  s.send(down);
  const pane = await s.gone("→ ✓ probe [local]");
  assert(pane.includes("  ✓ probe [local]"), pane);
  assert.match(pane, /→   (?:amber|azure|plum) \[local\]/);
  s.send(esc);
  await s.gone("Model Selector");
  assert.equal(f.calls(), 0);
});

await liveEditor("batch3.model.prefilled-query-continues-at-end [#20277]", { models: true }, async (s, f) => {
  s.send(paste("/model az") + "\r");
  await s.see("Model Selector");
  await s.see("> az");
  s.send("ure");
  await s.see("> azure");
  s.send("\r");
  await s.see("Switched model to local/azure");
  assert.equal(f.calls(), 0);
});

const scopedModelTitle = "Scoped Models (Ctrl+P)";
const scopedModelIds = ["amber", "azure", "plum", "probe"];
const nonCurrentScopedModelIds = scopedModelIds.filter(id => id !== "probe");
async function seeScopedModelMarks(s: Screen, enabled: string[]) {
  await until(() => {
    const pane = s.read();
    const rows = pane.split("\n");
    const matches = scopedModelIds.every(id => {
      const markedId = (enabled.includes(id) ? "✓ " : "  ") + id + " ";
      return rows.some(row => row.startsWith("  → " + markedId) || row.startsWith("    " + markedId));
    });
    return matches ? "matched scoped model checkmarks" : pane;
  }, "matched scoped model checkmarks");
}

const scopedModelCases: [string, [keys: string, enabled: string[]][]][] = [
  ["enable-all [#20926]", [["\r", ["probe"]], ["\x01", scopedModelIds]]],
  ["disable-selected-after-enabling-all [#20927]", [["\x01", scopedModelIds], ["\r", nonCurrentScopedModelIds]]],
  ["enable-only-selected-after-clear [#20928]", [["\x01", scopedModelIds], ["\x18", []], ["\r", ["probe"]]]],
  ["restore-all-enabled-after-last-toggle [#20929]", [
    ["\x01", scopedModelIds], ["\r", nonCurrentScopedModelIds],
    [down.repeat(3) + "\r", scopedModelIds],
  ]],
];
for (const [name, steps] of scopedModelCases) {
  await liveEditor("batch3.scoped-models." + name, { models: true }, async (s, f) => {
    await openMenu(s, "/scoped-models", scopedModelTitle);
    await seeScopedModelMarks(s, []);
    await s.see("→   probe [local]");
    for (const [keys, enabled] of steps) {
      s.send(keys);
      await seeScopedModelMarks(s, enabled);
      if (enabled.length === scopedModelIds.length) await s.see("all enabled");
      else await s.gone("all enabled");
    }
    assert.equal(f.calls(), 0);
    s.send(esc);
    await s.gone(scopedModelTitle);
  });
}

await liveEditor("batch3.scoped-models.names-beside-ids [#20925]", { models: true }, async (s, f) => {
  await openMenu(s, "/scoped-models", scopedModelTitle);
  const pane = await s.see("azure (Ocean Blue) [local]");
  assert.match(pane, /amber \[local\]/);
  s.send(esc);
  await s.gone(scopedModelTitle);
  assert.equal(f.calls(), 0);
});

await liveEditor("batch3.scoped-models.cursor-key-preserves-selection [#20932]", { models: true }, async (s, f) => {
  await openMenu(s, "/scoped-models", scopedModelTitle);
  s.send("\x01");
  await s.see("all enabled");
  s.send("a");
  await s.see("→ ✓ amber [local]");
  s.send(down);
  await s.see("→ ✓ azure (Ocean Blue) [local]");
  s.send(left + "\r");
  const pane = await s.see("→   azure (Ocean Blue) [local]");
  assert(pane.includes("✓ amber [local]"), pane);
  s.send(esc);
  await s.gone(scopedModelTitle);
  assert.equal(f.calls(), 0);
});

await liveEditor("batch3.resume.interactive-picker-shows-rename-hint [#21121]", { sessions: true }, async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  await s.see("ctrl+r rename");
  s.send(esc);
  await s.gone("Resume Session");
  assert.equal(f.calls(), 0);
});

await liveEditor("batch3.mouse.click-toggles-settings-row [#25330]", {}, async (s, f) => {
  await openMenu(s, "/settings", "Settings");
  await s.see("→ Theme");
  const before = await s.see("Quiet startup");
  const row = s.row("Quiet startup");
  assert.match(before.split("\n")[row - 1], /Quiet startup\s+false/);
  s.send(mouse(row, 8));
  await until(() => s.read().split("\n")[row - 1].replace(/ +/g, " "), "→ Quiet startup true");
  await until(() => {
    const settings = JSON.parse(readFileSync(join(f.root, "agent", "settings.json"), "utf8"));
    return String(settings.quietStartup);
  }, "true");
  s.send(esc);
  await s.gone("── Settings ");
  assert.equal(f.calls(), 0);
});

const catalogPath = "accounts/fireworks/models/";
const rankingModels = [
  { id: "mistral-small-2603", name: "Mistral Small 4" },
  { id: "openai/gpt-oss-120b", name: "OpenAI: gpt-oss-120b" },
  { id: "gemini-3.1-flash-lite-image", name: "Nano Banana 2 Lite" },
  { id: "openrouter/o-p-u-s" },
  { id: "openrouter/opus-4.1" },
  { id: "opus-4-1" },
  { id: catalogPath + "deepseek-v4-flash-0731" },
  { id: catalogPath + "kimi-k3" },
  { id: "accounts/fireworks/routers/firerouter", name: "FireRouter" },
];
const modelRows = (pane: string) => pane.split("\n").filter(row => row.includes("[local]"));

await liveEditor("batch4.model.hides-redundant-display-name [#20265]", {
  extraModels: rankingModels,
}, async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  s.send("gpt-oss");
  const pane = await s.see("→   openai/gpt-oss-120b [local]");
  assert(!pane.includes("OpenAI: gpt-oss-120b"), pane);
  assert.equal(f.calls(), 0);
  s.send(esc);
  await s.gone("Model Selector");
});

for (const [name, query, id, label] of [
  ["shows-distinct-name [#20266]", "Nano Banana", "gemini-3.1-flash-lite-image", "Nano Banana 2 Lite"],
  ["requires-whole-single-character-token [#20267]", "Mistral Small 4", "mistral-small-2603", "Mistral Small 4"],
] as const) {
  await liveEditor("batch4.model." + name, { extraModels: rankingModels }, async (s, f) => {
    await openMenu(s, "/model", "Model Selector");
    s.send(query);
    await s.see("→   " + id + " [local]");
    await s.see("Model Name: " + label);
    s.send("\r");
    await s.see("Switched model to local/" + id);
    assert.equal(f.calls(), 0);
  });
}

await liveEditor("batch4.model.contiguous-query-outranks-scattered-characters [#20268]", {
  extraModels: rankingModels,
}, async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  s.send("opus");
  const pane = await s.see("openrouter/o-p-u-s [local]");
  assert.deepEqual(modelRows(pane).slice(0, 2).map(row => row.match(/\S+(?= \[local\])/u)?.[0]).sort(),
    ["openrouter/opus-4.1", "opus-4-1"]);
  s.send(esc);
  await s.gone("Model Selector");
  assert.equal(f.calls(), 0);
});

await liveEditor("batch4.model.query-outranks-shared-provider-prefix [#20269]", {
  extraModels: rankingModels,
}, async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  s.send("firerouter");
  await s.see("→   accounts/fireworks/routers/firerouter [local]");
  s.send("\r");
  await s.see("Switched model to local/accounts/fireworks/routers/firerouter");
  assert.equal(f.calls(), 0);
});

await liveEditor("batch4.scoped-models.search-selects-best-match-after-navigation [#20931]", {
  extraModels: [
    { id: "gpt-4o" }, { id: "gpt-4o-mini" }, { id: "gemini" },
  ],
}, async (s, f) => {
  await openMenu(s, "/scoped-models", scopedModelTitle);
  s.send("\x01");
  await s.see("all enabled");
  s.send(down.repeat(3));
  await s.see("→ ✓ gemini [local]");
  s.send("gpt-4o");
  await s.see("→ ✓ gpt-4o [local]");
  s.send("\r");
  const pane = await s.see("→   gpt-4o [local]");
  assert(pane.includes("✓ gpt-4o-mini [local]"), pane);
  assert.equal(f.calls(), 0);
  s.send(esc);
  await s.gone(scopedModelTitle);
});

for (const [name, draft, keys, confirm] of [
  ["ctrl-backspace-edits-search [#21111]", "orchix", csi + "127;5u", false],
  ["ctrl-d-confirms-delete-with-search [#21112]", "iris", "\x04", true],
  ["ctrl-backspace-confirms-delete-without-search [#21113]", "", csi + "127;5u", true],
] as const) {
  await liveEditor("batch4.resume." + name, { sessions: true }, async (s, f) => {
    await openMenu(s, "/resume", "Resume Session");
    await s.see("→ orchid");
    if (draft) {
      s.send(draft);
      await s.see("> " + draft);
    }
    s.send(keys);
    const target = draft === "iris" ? "iris" : "orchid";
    if (confirm) {
      const confirmation = await s.see("Delete session");
      assert(confirmation.split("\n").some(row => row.includes("Delete session") && row.includes(target)), confirmation);
      if (draft) {
        s.send(esc);
        await s.gone("Delete session");
        await s.see("> " + draft);
      } else {
        s.send("\r");
        await s.gone("→ orchid");
        await s.see("→ iris");
      }
    } else {
      const edited = await s.see("→ orchid");
      assert(!edited.includes("Delete session"), edited);
    }
    assert.equal(existsSync(join(f.sessions, "orchid.jsonl")), Boolean(draft));
    assert(existsSync(join(f.sessions, "iris.jsonl")));
    assert.equal(f.calls(), 0);
    s.send(esc);
    await s.gone("Resume Session");
  });
}

for (const [name, keys, submit, hint] of [
  ["rename-prefilled-name-with-enter [#21122]", undefined, "\r", "enter to save"],
  ["rename-hint-follows-input-submit-binding [#21123]", { "tui.input.submit": ["ctrl+s"] }, "\x13", "ctrl+s to save"],
] satisfies [string, Options["keys"], string, string][]) {
  await liveEditor("batch4.resume." + name, { sessions: true, keys }, async (s, f) => {
    await openMenu(s, "/resume", "Resume Session");
    s.send("iris");
    await s.see("→ iris");
    s.send("\x12");
    const pane = await s.see("Rename: iris");
    assert(pane.includes("Rename Session") && !pane.includes("Resume Session"), pane);
    assert(pane.toLowerCase().includes(hint), pane);
    s.send("X" + submit);
    await s.see("Resume Session");
    const renamed = await until(() => readFileSync(join(f.sessions, "iris.jsonl"), "utf8"), '"name":"irisX"');
    assert.equal(JSON.parse(renamed.trim().split("\n").at(-1)!).name, "irisX");
    assert.equal(f.calls(), 0);
    s.send(esc);
    await s.gone("Resume Session");
  });
}

for (const [name, preserve] of [
  ["query-resets-to-best-match-after-scrolling [#21139]", false],
  ["cursor-motion-preserves-filtered-selection [#21140]", true],
] as const) {
  await liveEditor("batch4.resume." + name, {
    sessions: true, sessionNames: { orchid: "fix login", iris: "fix logout" },
  }, async (s, f) => {
    await openMenu(s, "/resume", "Resume Session");
    await s.see("→ fix login");
    s.send(preserve ? "fix" + down : down);
    await s.see("→ fix logout");
    s.send(preserve ? left + "\r" : "fix\r");
    await s.gone("Resume Session");
    const selected = await s.see("~ • fix " + (preserve ? "logout" : "login"));
    assert(!selected.includes("~ • fix " + (preserve ? "login" : "logout")), selected);
    assert.equal(f.calls(), 0);
  });
}

const selectedSetting = (s: Screen) =>
  s.read().split("\n").find(row => row.trimStart().startsWith("→ "))?.trim().replaceAll(/ {2,}/g, " ") ?? "";

await liveEditor("batch4.settings.cycles-fullscreen-options [#21219]", {
  settings: { fullscreenWheelScrollLines: 7 },
}, async (s, f) => {
  for (const [label, values] of [
    ["Fullscreen exit output", ["transcript", "resume-hint", "transcript"]],
    ["Fullscreen scrollbar", ["auto", "always", "hidden", "auto"]],
    ["Fullscreen copy on select", ["true", "false", "true"]],
    ["Fullscreen wheel scrolling", ["7", "10", "auto", "1"]],
  ] as const) {
    await openMenu(s, "/settings", "Settings");
    s.send(label);
    for (const [index, value] of values.entries()) {
      if (index) s.send("\r");
      await until(() => selectedSetting(s) + "\n", "→ " + label + " " + value + "\n");
    }
    s.send(esc);
    await s.gone("── Settings ");
  }
  assert.equal(f.calls(), 0);
});

await liveEditor("batch4.settings.cycles-share-destinations [#21220]", {}, async (s, f) => {
  await openMenu(s, "/settings", "Settings");
  s.send("Share destination");
  for (const [index, value] of ["auto", "gist", "radius", "auto"].entries()) {
    if (index) s.send("\r");
    await until(() => selectedSetting(s) + "\n", "→ Share destination " + value + "\n");
  }
  assert.equal(f.calls(), 0);
  s.send(esc);
  await s.gone("── Settings ");
});

await liveEditor("batch4.thinking.current-marker-survives-navigation [#21920]", {
  reasoning: true, args: ["--thinking", "medium"],
}, async (s, f) => {
  await openMenu(s, "/thinking", "Thinking Level");
  await s.see("→ ✓ medium");
  s.send(down);
  const pane = await s.see("→   high");
  assert(pane.includes("  ✓ medium") && !pane.includes("→ ✓ high"), pane);
  s.send(esc);
  await s.gone("Thinking Level");
  assert.equal(f.calls(), 0);
});

await liveEditor("batch4.thinking.save-follows-configured-binding [#21921]", {
  reasoning: true, args: ["--thinking", "medium"], keys: { "app.thinking.save": ["ctrl+r"] },
}, async (s, f) => {
  await openMenu(s, "/thinking", "Thinking Level");
  await s.see("Ctrl+R to set as default");
  const settingsPath = join(f.root, "agent", "settings.json");
  s.send(down + "\x13");
  await s.see("→   high");
  assert(!readFileSync(settingsPath, "utf8").includes('"high"'));
  s.send("\x12");
  await until(() => {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    return String(settings.defaultThinkingLevel);
  }, "high");
  if (s.read().includes("Thinking Level")) {
    s.send(esc);
    await s.gone("Thinking Level");
  }
  assert.equal(f.calls(), 0);
});

await run("batch4.footer.abbreviates-home-and-descendants [#19716]", {
  files: ["project/fixture.txt"],
}, async f => {
  for (const [relative, footer] of [["", "~"], ["project", "~/project"]]) {
    const s = screen({ ...f, cmd: [...f.cmd, "--cwd", join(f.root, relative)] });
    s.start();
    try {
      await s.see("local/probe");
      const rows = s.read().trimEnd().split("\n");
      assert.equal(rows.at(-2)?.trim(), footer);
    } finally { s.stop(); }
  }
  assert.equal(f.calls(), 0);
});

await liveEditor("batch4.footer.updates-usage-when-a-turn-is-appended [#19721]", {
  probeCost: { input: 50000, output: 0, cacheRead: 0, cacheWrite: 0 },
  turns: ["USAGE-ONE", "USAGE-TWO"].map(text => ({
    chunks: [text], usage: { prompt_tokens: 10, completion_tokens: 1 },
  })),
}, async (s, f) => {
  s.send("usage sample one\r");
  await s.see("USAGE-ONE");
  const first = await s.see("$0.500");
  assert.match(first.trimEnd().split("\n").at(-1)!, /↑10 .*↓1 .*\$0\.500/);
  s.send("usage sample two\r");
  await s.see("USAGE-TWO");
  const second = await s.see("$1.000");
  assert.match(second.trimEnd().split("\n").at(-1)!, /↑20 .*↓2 .*\$1\.000/);
  assert.equal(f.calls(), 2);
});

await liveEditor("batch4.footer.displays-cache-hit-rate [#19722]", {
  turns: [{
    chunks: ["CACHE-USAGE"],
    usage: { prompt_tokens: 200, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 50 } },
  }],
}, async (s, f) => {
  s.send("cache usage sample\r");
  await s.see("CACHE-USAGE");
  const pane = await s.see("CH25.0%");
  assert.match(pane.trimEnd().split("\n").at(-1)!, /R50 W50 CH25\.0%/);
  assert.equal(f.calls(), 1);
});

await liveEditor("batch4.assistant.length-stop-uses-neutral-wording [#19144]", {
  reasoning: true, settings: { hideThinkingBlock: true, compaction: { enabled: false } },
  turns: [{ chunks: ["Unfinished reasoning"], thinking: true, finish: "length" }],
}, async (s, f) => {
  s.send("request a response\r");
  const pane = await s.see("Response was truncated before completion.");
  assert(pane.includes("Thinking...") && !pane.includes("Unfinished reasoning"), pane);
  assert.equal(f.calls(), 1);
});

await liveEditor("batch4.assistant.compaction-summary-toggles-on-click [#19351]", {
  turns: ["Reply one", "Reply two", "Reply three", "Hidden compaction details"],
}, async (s, f) => {
  const sessionFiles = new Bun.Glob("*.jsonl");
  for (const [i, reply] of ["Reply one", "Reply two", "Reply three"].entries()) {
    s.send("Prompt " + i + "\r");
    await s.see(reply);
    await until(() => {
      const paths = sessionFiles.scanSync({ cwd: f.sessions, absolute: true });
      return Array.from(paths, path => readFileSync(path, "utf8")).join("\n");
    }, JSON.stringify(reply));
    await s.see("> Message mito…");
  }
  s.send("/compact\r");
  const label = "[compaction] Compacted from";
  const pane = await s.see(label);
  assert(!pane.includes("Hidden compaction details"), pane);
  s.send(mouse(s.row(label)));
  await s.see("Hidden compaction details");
  s.send(mouse(s.row(label)));
  await s.gone("Hidden compaction details");
  assert.equal(f.calls(), 4);
});

const programStatus = (state: string) => esc + "]7501;state=" + state;
await direct("batch4.status.reports-idle-working-and-done [#20658]", {
  env: { PI_PROGRAM_STATUS: "1" }, turns: [{ chunks: ["STATUS-WORKING", "STATUS-FINISHED"] }],
}, async p => {
  await p.see(programStatus("idle:app=pi"));
  const start = p.raw().length;
  p.send("status probe\r");
  await p.see("STATUS-FINISHED");
  const statuses = await until(() => p.raw().slice(start), programStatus("done:app=pi"));
  assert.match(statuses, /\x1b\]7501;state=working:app=pi[\s\S]*\x1b\]7501;state=done:app=pi/);
  await p.quit();
});

await liveEditor("batch4.theme.uses-theme-name-from-file-content [#21912]", {
  files: { "agent/themes/different-file-name.json": JSON.stringify({
    name: "catalog-theme-label", colors: { text: "#aabbcc" },
  }) },
}, async (s, f) => {
  await openMenu(s, "/theme", "Theme Selector");
  const pane = await s.see("catalog-theme-label");
  assert(!pane.includes("different-file-name"), pane);
  s.send(esc);
  await s.gone("Theme Selector");
  assert.equal(f.calls(), 0);
});

await run("batch4.theme.uses-terminal-color-capability [#21907]", { theme: "dark" }, async f => {
  for (const [colorterm, foreground] of [["", "38;5;"], ["truecolor", "38;2;"]]) {
    let output = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn(f.cmd, {
      cwd: f.root, env: { ...f.env, COLORTERM: colorterm },
      terminal: { cols: 100, rows: 32, data(_, data) { output += decoder.decode(data, { stream: true }); } },
    });
    const term = proc.terminal!;
    try {
      const frame = await until(() => output, "local/probe");
      assert(frame.includes(foreground), JSON.stringify(frame));
      term.write("\x04");
      await until(() => proc.exitCode === null ? "running" : "exited after Ctrl-D", "exited after Ctrl-D");
      assert.equal(await proc.exited, 0);
    } finally {
      if (proc.exitCode === null) proc.kill(9);
      term.close();
      await proc.exited;
    }
  }
});

const sessionLogs = new Bun.Glob("*.jsonl");
function savedMessages(f: Fixture) {
  return Array.from(sessionLogs.scanSync({ cwd: f.sessions, absolute: true }), path => readFileSync(path, "utf8")).join("\n");
}

async function waitForReply(s: Screen, f: Fixture, reply: string, visible = reply) {
  await s.see(visible);
  await until(() => savedMessages(f), JSON.stringify(reply));
  return s.see("> Message mito…");
}

// Each scripted tool or clipboard helper reports observations through the live application.
const clipboardPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYfcAAAAASUVORK5CYII=";
const clipboardPng = "printf %s " + clipboardPngBase64 + " | base64 -d";
const clipboardEnv = { WAYLAND_DISPLAY: "", DISPLAY: ":77", WSL_DISTRO_NAME: "", TERMUX_VERSION: "" };
for (const [name, env, helper, body, expectedCalls, attached] of [
  ["command-image-stops-fallback [#19299]", { WAYLAND_DISPLAY: "probe" }, "wl-paste",
    'case "$1" in --list-types) echo image/png;; --type) ' + clipboardPng + ';; esac',
    ["--list-types", "--type image/png --no-newline"], true],
  ["failed-targets-do-not-request-an-image [#19300]", {}, "xclip",
    'case "$*" in *TARGETS*) exit 1;; esac',
    ["-selection clipboard -t TARGETS -o"], false],
  ["does-not-request-unadvertised-types [#19301]", {}, "xclip",
    'case "$*" in *TARGETS*) echo image/png;; *image/png*) exit 1;; *image/jpeg*) ' + clipboardPng + ';; esac',
    ["-selection clipboard -t TARGETS -o", "-selection clipboard -t image/png -o"], false],
  ["wayland-falls-back-to-x11 [#19302]", { WAYLAND_DISPLAY: "probe" }, "xclip",
    'case "$*" in *TARGETS*) echo image/png;; *image/png*) ' + clipboardPng + ';; esac',
    ["-selection clipboard -t TARGETS -o", "-selection clipboard -t image/png -o"], true],
  ["termux-does-not-probe-image-clipboard [#19305]", { TERMUX_VERSION: "0.119" }, "xclip",
    'case "$*" in *TARGETS*) echo image/png;; *image/png*) ' + clipboardPng + ';; esac',
    [], false],
] as const) {
  let requestBody = "";
  await liveEditor("batch5.clipboard." + name, {
    env: { ...clipboardEnv, ...env }, turns: ["Turn complete"],
    onRequest: body => { requestBody = body; },
    clipboard: {
      "wl-paste": 'printf "%s\\n" "$*" >> wayland.calls; exit 1',
      xclip: 'printf "%s\\n" "$*" >> x11.calls; exit 1',
      [helper]: 'printf "%s\\n" "$*" >> clipboard.calls\n' + body,
    },
  }, async (s, f) => {
    s.send("\x16");
    await s.see(attached ? "Attached clipboard image" : "No image found in clipboard");
    s.send("Clipboard probe\r");
    await waitForReply(s, f, "Turn complete");
    const callLog = join(f.root, "clipboard.calls");
    const calls = existsSync(callLog) ? readFileSync(callLog, "utf8").trimEnd().split("\n") : [];
    assert.deepEqual(calls.filter(args => args !== "-selection clipboard -out" && args !== "--no-newline --type text"), expectedCalls);
    assert.equal(requestBody.includes(clipboardPngBase64), attached, s.read());
    if (helper === "wl-paste") assert(!existsSync(join(f.root, "x11.calls")));
    if (env.WAYLAND_DISPLAY && helper === "xclip") {
      assert.equal(readFileSync(join(f.root, "wayland.calls"), "utf8"), "--list-types\n");
    }
    assert.equal(f.calls(), 1);
  });
}

for (const [name, body, expected] of [
  ["strips-ris [#19044]", "left\\033cright", "leftright"],
  ["strips-single-byte-esc [#19045]", "a\\033gb\\033hc\\033id\\033je\\033kf\\033lg\\033mh\\033ri\\033sj\\033tk", "abcdefghijk"],
  ["strips-sgr-and-osc8 [#19046]", "a\\033[31mred\\033[0m\\033]8;;https://example.test\\007link\\033]8;;\\007z", "aredlinkz"],
  ["strips-private-parameter-csi [#19047]", "a\\033[<35;59;1Mb\\033[>0;276;0cc\\033[>cd\\033[=5he\\302\\233<35;59;1Mf", "abcdef"],
  ["preserves-digits-after-keypad-switch [#19048]", "\\033[?1h\\033=123 tests | \\033[?1l\\033>42 files | \\033<10 items", "123 tests | 42 files | 10 items"],
] as const) {
  await liveEditor("batch5.ansi." + name, {
    files: { "emit.sh": "printf 'RESULT[" + body + "]\\n'\n" },
    turns: [{ name: "bash", args: { command: "sh emit.sh" } }, "ANSI command settled."],
  }, async (s, f) => {
    s.send("Check the command output\r");
    const pane = await waitForReply(s, f, "ANSI command settled.");
    assert(pane.split("\n").some(row => row.trim() === "RESULT[" + expected + "]"), pane);
    assert.equal(f.calls(), 2);
  });
}

await liveEditor("batch5.tool-expands-on-click [#21944]", {
  turns: [readTool, "Read finished."],
}, async (s, f) => {
  s.send("Inspect the fixture\r");
  const collapsed = await waitForReply(s, f, "Read finished.");
  assert(collapsed.includes("read sample.txt") && !collapsed.includes("END-OF-FILE"), collapsed);
  s.send(mouse(s.row("read sample.txt"), 4));
  const expanded = await s.see("END-OF-FILE");
  assert(expanded.includes("TOP-SECRET-ROW"), expanded);
});

await liveEditor("batch5.resume.active-across-symlink-aliases [#21118]", {
  sessions: true, resumeAlias: true,
}, async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  s.send("iris");
  await s.see("→ iris");
  s.send("\x04");
  const pane = await s.see("Cannot delete the currently active session");
  assert(!pane.includes("Delete session"), pane);
  assert(existsSync(join(f.sessions, "iris.jsonl")));
  s.send(esc);
  await s.gone("Resume Session");
});

let wslRequest = "";
await liveEditor("batch5.clipboard.wsl-powershell-path-and-fallback [#19303]", {
  env: { ...clipboardEnv, WSL_DISTRO_NAME: "Ubuntu" },
  clipboard: {
    xclip: "exit 1",
    wslpath: "test \"$1\" = -w || exit 1\nprintf '%s' \"$2\" > wsl-clipboard-path\nprintf \"C:\\\\Users\\\\O'Hare\\\\clip.png\\n\"",
    "powershell.exe": [
      'test "$1" = -NoProfile && test "$2" = -Command || exit 1',
      'test -z "${PI_WSL_CLIPBOARD_IMAGE_PATH+x}" || exit 1',
      'printf "%s" "$3" > powershell-script',
      clipboardPng + ' > "$(cat wsl-clipboard-path)"',
      "echo ok",
    ].join("\n"),
  },
  turns: ["Clipboard request finished."],
  onRequest: body => { wslRequest = body; },
}, async (s, f) => {
  s.send("\x16");
  await s.see("Attached clipboard image");
  s.send("Inspect the clipboard\r");
  await waitForReply(s, f, "Clipboard request finished.");
  assert(wslRequest.includes(clipboardPngBase64), s.read());
  const script = readFileSync(join(f.root, "powershell-script"), "utf8");
  assert(script.includes("$path = 'C:\\Users\\O''Hare\\clip.png'"), script);
});

for (const [name, widths] of [
  ["collapsed-preview-fits-smaller-width [#19237]", [80]],
  ["reflows-preview-across-widths [#19238]", [80, 60]],
] as const) {
  const line = "START-" + "abcdefghij".repeat(13) + "-END";
  await liveEditor("batch5.bash." + name, {
    files: { "width.sh": "printf '%s\\n' '" + line + "'\n" },
  }, async (s, f) => {
    s.send("!sh width.sh\r");
    const initial = await s.see("-END");
    await s.gone("Running...");
    const outputRows = (pane: string) => {
      const rows = pane.split("\n").map(row => row.trim().replace(/^· /, ""));
      return rows.slice(rows.findIndex(row => row.startsWith("START-")), rows.findIndex(row => row.endsWith("-END")) + 1);
    };
    assert.equal(outputRows(initial).join(""), line, initial);
    let prior = outputRows(initial);
    for (const width of widths) {
      s.resize(width, 36);
      await until(() => {
        const frame = s.read();
        const rows = outputRows(frame);
        return rows.join("") === line && rows[0].length < prior[0].length ? "reflowed" : frame;
      }, "reflowed");
      prior = outputRows(s.read());
      assert(prior.every(row => row.length <= width), prior.join("\n"));
    }
    assert.equal(f.calls(), 0);
  });
}

const terminalThemeOptions = {
  theme: "day-paint/night-paint",
  files: {
    "agent/themes/day-paint.json": JSON.stringify({ name: "day-paint", colors: { accent: "#123456" } }),
    "agent/themes/night-paint.json": JSON.stringify({ name: "night-paint", colors: { accent: "#654321" } }),
  },
};
const dayAccent = "38;2;18;52;86m";
const nightAccent = "38;2;101;67;33m";

async function checkTerminalAccent(p: RawPty, expected: string, reply = "", afterAccent?: () => Promise<void>) {
  const offset = p.raw().length;
  p.send(reply + "Theme sample");
  await until(() => p.raw().slice(offset).split(csi + "?2026l").slice(0, -1).join(""), "Theme sample");
  const beforeResize = p.raw().length;
  p.resize(99, 31);
  const redraw = await until(() => p.raw().slice(beforeResize), csi + "?2026l");
  assert(redraw.includes(expected) && redraw.includes("Theme sample"), JSON.stringify(redraw));
  p.send("\x03");
  await until(() => p.raw().slice(offset), "Message mito…");
  await afterAccent?.();
  await p.quit();
}

await run("batch5.theme.colorfgbg-classifies-last-field [#21904]", terminalThemeOptions, async f => {
  for (const [colorfgbg, accent] of [
    ["15;0", nightAccent], ["0;7;15", dayAccent], ["12;8", nightAccent],
    ["15;default", nightAccent], ["", nightAccent],
  ]) {
    await withPty({ ...f, env: { ...f.env, COLORTERM: "truecolor", COLORFGBG: colorfgbg } },
      p => checkTerminalAccent(p, accent));
  }
});

await run("batch5.theme.detection-priority [#21905]", terminalThemeOptions, async f => {
  for (const [colorfgbg, reply, accent] of [
    ["0;15", csi + "?997;2n" + esc + "]11;rgb:0808/0808/0808\x07", nightAccent],
    ["0;15", csi + "?997;1n", nightAccent],
    ["0;15", "", dayAccent], ["", "", nightAccent],
  ]) {
    await withPty({ ...f, env: { ...f.env, COLORTERM: "truecolor", COLORFGBG: colorfgbg } },
      p => checkTerminalAccent(p, accent, reply));
  }
});

await run("batch5.theme.readable-foreground-controls-mid-gray [#21906]", terminalThemeOptions, async f => {
  for (const [reply, accent] of [
    [esc + "]11;rgb:7676/7676/7676\x07", dayAccent],
    [esc + "]10;rgb:ffff/ffff/ffff\x07" + esc + "]11;rgb:7676/7676/7676\x07", nightAccent],
    [esc + "]10;rgb:ffff/ffff/ffff\x07" + esc + "]11;rgb:8080/8080/8080\x07", dayAccent],
  ]) {
    await withPty({ ...f, env: { ...f.env, COLORTERM: "truecolor", COLORFGBG: "" } },
      p => checkTerminalAccent(p, accent, reply));
  }
});

const permissionReport = (message: string) => programStatus("blocked:app=pi") +
  ":kind=permission:msg=" + Buffer.from(message).toString("base64") + esc + "\\";

await run("batch5.startup.trust-reports-blocked-permission [#21278]", {
  env: { PI_PROGRAM_STATUS: "1" },
  files: { ".pi/extensions/example.ts": "export default function () {}\n" },
}, async f => {
  await withPty({ ...f, cmd: f.cmd.filter(arg => arg !== "--no-approve") }, async p => {
    const offset = p.raw().length;
    p.send("\r");
    await until(() => p.raw().slice(offset), programStatus("idle:app=pi") + esc + "\\");
    await p.see("Message mito…");
    await p.quit();
  }, permissionReport("Trust project folder?"));
});

await run("batch5.startup.first-run-reports-blocked-permission [#21280]", {
  env: { PI_PROGRAM_STATUS: "1", PI_EXPERIMENTAL: "1", PI_CODING_AGENT_DIR: "" },
}, async f => {
  mkdirSync(join(f.root, ".pi", "agent"), { recursive: true });
  writeFileSync(join(f.root, ".pi", "agent", "models.json"), readFileSync(join(f.root, "agent", "models.json")));
  const blocked = permissionReport("Opt-in to anonymous usage data sharing?");
  await withPty(f, async p => {
    const offset = p.raw().length;
    p.send(esc);
    await until(() => p.raw().slice(offset), programStatus("idle:app=pi") + esc + "\\");
    await p.see("Message mito…");
    await p.quit();
  }, blocked);
});

await direct("batch5.theme.loads-oklch-accent [#21915]", {
  theme: "paint-probe", env: { COLORTERM: "truecolor" },
  files: { "agent/themes/paint-probe.json": JSON.stringify({ name: "paint-probe", colors: { accent: "oklch(62% 0.1 200)" }, vars: {} }) },
}, p => checkTerminalAccent(p, "38;2;28;152;158m"));

await direct("batch5.theme.loads-okhsl-accent-through-variable [#21916]", {
  theme: "paint-probe", env: { COLORTERM: "truecolor" },
  files: { "agent/themes/paint-probe.json": JSON.stringify({
    name: "paint-probe", colors: { accent: "brand", error: "okhsl(20 90% 60%)" },
    vars: { brand: "okhsl(250 60% 55%)" },
  }) },
}, async p => {
  await checkTerminalAccent(p, "38;2;78;136;194m", "", async () => {
    const offset = p.raw().length;
    const notice = "✕ Unknown command: /color-probe";
    p.send("/color-probe\r");
    const error = await until(() => p.raw().slice(offset), notice);
    assert(error.includes(";38;2;242;78;92m" + notice), JSON.stringify(error));
  });
});

await liveEditor("batch5.tool.unregistered-mcp-tool-header [#21573]", {
  turns: [{ name: "mcp__my_docs__search", args: { query: "pi" } }, "Tool request finished."],
}, async (s, f) => {
  s.send("Inspect the fixture\r");
  const pane = await waitForReply(s, f, "Tool request finished.");
  assert.equal(pane.split('my_docs/search query="pi"').length - 1, 1, pane);
});

await liveEditor("batch5.bash.remapped-interrupt-hint [#19240]", {
  keys: { "app.interrupt": ["ctrl+g"] },
  turns: [{ name: "bash", args: { command: "sh hold.sh" } }, "Shell settled."],
  files: { "hold.sh": 'while [ -d "$PWD" ] && [ ! -e release ]; do sleep 0.05; done\n' },
}, async (s, f) => {
  try {
    s.send("Run the shell probe\r");
    const running = await s.see("Running... (ctrl+g to cancel)");
    assert(!running.includes("escape to cancel"), running);
    s.send("\x07");
    await s.gone("Running... (ctrl+g to cancel)");
    await s.see("> Message mito…");
  } finally {
    writeFileSync(join(f.root, "release"), "");
  }
});

// Batch 6 keeps the tmux server as a child so every case can reap it, even on assertion failure.
async function withBatch6Pane(
  f: Fixture,
  test: (s: Screen, quit: () => Promise<string>) => Promise<void>,
) {
  const env = { TMPDIR: f.root, ...f.env };
  const s = screen({ ...f, env });
  const tmuxArgs = ["tmux", "-f", "/dev/null", "-S", join(f.root, "socket")];
  const proc = Bun.spawn([...tmuxArgs, "-D"], { cwd: f.root, env, stdout: "ignore", stderr: "inherit" });
  let panePid: number | undefined;
  const signalPane = (signal: NodeJS.Signals) => {
    if (panePid === undefined) return;
    try {
      process.kill(-panePid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  };
  const quit = async () => {
    if (s.exitStatus() === "running") s.send("\x04");
    assert.equal(await until(s.exitStatus, "exited:0"), "exited:0");
    return s.history();
  };
  try {
    await until(() => {
      const result = Bun.spawnSync([...tmuxArgs, "set-option", "-g", "remain-on-exit", "on"],
        { env, stdout: "ignore", stderr: "pipe" });
      return result.exitCode === 0 ? "server ready" : result.stderr.toString();
    }, "server ready");
    s.start();
    const pid = s.panePid();
    assert(Number.isInteger(pid) && pid > 0);
    panePid = pid;
    await s.see("> Message mito…");
    await test(s, quit);
    await quit();
  } finally {
    try {
      if (panePid !== undefined && s.exitStatus() === "running") {
        signalPane("SIGTERM");
        try {
          await until(s.exitStatus, "exited:");
        } catch {
          signalPane("SIGKILL");
          await until(s.exitStatus, "exited:");
        }
      }
    } finally {
      if (proc.exitCode === null) proc.kill("SIGTERM");
      try {
        await waitForPtyExit(proc);
      } catch {
        proc.kill("SIGKILL");
      } finally {
        await proc.exited;
      }
    }
  }
}

const batch6 = (name: string, opts: Options, test: (s: Screen, f: Fixture) => Promise<void>) =>
  run("batch6." + name, opts, f => withBatch6Pane(f, s => test(s, f)));

const sessionPaths = (f: Fixture) =>
  Array.from(sessionLogs.scanSync({ cwd: f.sessions, absolute: true })).sort();

async function batch6Reply(s: Screen, reply: string) {
  await s.see(reply);
  return s.see("> Message mito…");
}

async function jsonlRows(source: string | (() => string | undefined), ready: (rows: any[]) => boolean) {
  const limit = performance.now() + 5000;
  for (;;) {
    const path = typeof source === "string" ? source : source();
    let detail = "session log has not appeared";
    if (path) {
      let rows: any[] | undefined;
      try {
        const contents = readFileSync(path, "utf8").trim();
        rows = contents ? contents.split("\n").map(line => JSON.parse(line)) : [];
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (!(err instanceof SyntaxError) && !["ENOENT", "EAGAIN", "EINTR", "EBUSY", "ESTALE"].includes(code)) throw err;
        detail = String(err);
      }
      if (rows) {
        if (ready(rows)) return rows;
        detail = "expected entries missing from " + rows.length + " parsed rows";
      }
    }
    if (performance.now() >= limit) throw Error("Timed out waiting for JSONL rows: " + (path ? path + ": " : "") + detail);
    await Bun.sleep(30);
  }
}

const conversationRows = (rows: Awaited<ReturnType<typeof jsonlRows>>) =>
  rows.filter(row => row.type === "message" && row.message.role !== "system");

async function expectBatch6Exchange(f: Fixture, prompt: string, reply: string) {
  const rows = await jsonlRows(() => sessionPaths(f)[0], rows =>
    rows.some(row => row.message?.role === "user" && row.message.content[0]?.text === prompt) &&
    rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === reply));
  const paths = sessionPaths(f);
  assert.equal(paths.length, 1);
  assert.deepEqual(conversationRows(rows).map(row => [
    row.message.role, row.message.content[0].text,
  ]), [["user", prompt], ["assistant", reply]]);
}

const externalEditorCases = [
  ["private-prompt-directory [#19672]", "printf 'edited draft' > \"$1\"", "Loaded from external editor", "edited draft"],
  ["failed-edit-preserves-draft [#19673]", "printf 'discard this' > \"$1\"; exit 1",
    "External editor exited with code 1; prompt unchanged", "original draft"],
  ["empty-edit-clears-draft [#19674]", ": > \"$1\"", "Loaded from external editor", ""],
] as const;
for (const [name, edit, notice, expected] of externalEditorCases) {
  await batch6("external-editor." + name, {
    env: { VISUAL: "editor-probe" },
    clipboard: { "editor-probe": [
      'set -eu',
      'dir=${1%/*}',
      'printf "%s\n" "$1" > editor.path',
      'stat -c "%a" "$dir" > editor.mode',
      'ls -A "$dir" > editor.entries',
      'cat "$1" > editor.input',
      edit,
    ].join("\n") },
  }, async (s, f) => {
    s.send("original draft");
    await s.see("> original draft");
    s.send("\x07");
    await s.see(notice);
    assert.equal(readFileSync(join(f.root, "editor.input"), "utf8"), "original draft");
    assert.equal(readFileSync(join(f.root, "editor.entries"), "utf8").trim(), "prompt.md");
    const path = readFileSync(join(f.root, "editor.path"), "utf8").trim();
    assert.equal(dirname(dirname(path)), f.root);
    assert.match(path, /\/pi-editor-[^/]+\/prompt\.md$/);
    assert.equal(Number.parseInt(readFileSync(join(f.root, "editor.mode"), "utf8"), 8) & 0o077, 0);
    assert(!existsSync(dirname(path)), path);
    // An empty editor result must submit only the newly typed text.
    const submitted = expected || "fresh prompt after empty edit";
    s.resize(101, 36);
    await s.see(expected ? "> " + expected : "> Message mito…");
    s.send((expected ? "" : submitted) + "\r");
    await batch6Reply(s, "Turn complete");
    await expectBatch6Exchange(f, submitted, "Turn complete");
  });
}

for (const [name, env, ready, notice] of [
  ["reports-missing-temp-directory [#19675]", { VISUAL: "true", TMPDIR: "/proc/no-editor" },
    "prompt unchanged", /External editor failed: ENOENT [^\n]*; prompt unchanged$/m],
  ["reports-launch-failure [#19676]", { VISUAL: "pi-external-editor-does-not-exist" },
    "Failed to launch external editor:", /Failed to launch external editor: pi-external-editor-does-not-exist$/m],
] as const) {
  await batch6("external-editor." + name, { env }, async (s, f) => {
    s.resize(160, 36);
    s.send("original draft");
    await s.see("> original draft");
    s.send("\x07");
    const pane = await s.see(ready);
    assert.match(pane, notice);
    s.resize(161, 36);
    await s.see("> original draft");
    s.send("\r");
    await batch6Reply(s, "Turn complete");
    await expectBatch6Exchange(f, "original draft", "Turn complete");
  });
}

await batch6("clone.copies-through-the-active-leaf [#19830]", {
  turns: ["answer on inactive branch", "answer before clone", "answer on clone"],
}, async (s, f) => {
  s.send("question on inactive branch\r");
  await batch6Reply(s, "answer on inactive branch");
  await openMenu(s, "/tree", "Session Tree");
  s.send("\x15");
  await s.see("→ user: question on inactive branch");
  s.send("\r");
  await s.see("→ Switch without summary");
  s.send("\r");
  await s.see("Switched branch leaf to ");
  await s.see("> question on inactive branch");
  s.send("\x15");
  await s.see("> Message mito…");
  s.send("question before clone\r");
  await batch6Reply(s, "answer before clone");
  const before = await jsonlRows(() => sessionPaths(f)[0], rows =>
    rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === "answer before clone"));
  const [source] = sessionPaths(f);
  const original = readFileSync(source, "utf8");
  const messages = conversationRows(before);
  assert.deepEqual(messages.map(row => row.message.content[0].text), [
    "question on inactive branch", "answer on inactive branch", "question before clone", "answer before clone",
  ]);
  s.send("/clone\r");
  const pane = await s.see("Cloned to new session");
  assert(pane.includes("answer before clone") && pane.includes("> Message mito…"), pane);
  const [header, ...entries] = await jsonlRows(() => sessionPaths(f).find(path => path !== source), rows =>
    rows.some(row => row.id === messages[3].id));
  const paths = sessionPaths(f);
  assert.equal(paths.length, 2);
  const clone = paths.find(path => path !== source)!;
  assert.notEqual(header.id, before[0].id);
  assert.deepEqual(conversationRows(entries), messages.slice(2));
  s.send("question on clone\r");
  await batch6Reply(s, "answer on clone");
  const continued = conversationRows(await jsonlRows(clone, rows =>
    rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === "answer on clone")));
  assert.deepEqual(continued.map(row => row.message.content[0].text),
    ["question before clone", "answer before clone", "question on clone", "answer on clone"]);
  assert.equal(continued[2].parentId, messages[3].id);
  assert.equal(readFileSync(source, "utf8"), original);
});

await batch6("path-commands.require-a-complete-command-token [#19860]", { sessions: true }, async (s, f) => {
  const before = sessionPaths(f);
  for (const [command, arg] of [["/important", "records/iris.jsonl"], ["/exporter", "misparsed.html"]]) {
    s.send(paste(command + " " + arg) + "\r");
    const pane = await s.see("Unknown command: " + command);
    assert(!pane.includes("Import Session") && !pane.includes("Exported session"), pane);
    await s.see("> Message mito…");
  }
  assert(!existsSync(join(f.root, "misparsed.html")));
  const path = join(f.sessions, "iris.jsonl");
  s.send(paste("/import " + path) + "\r");
  await s.see("Import Session");
  await s.see("Replace current session with " + path + "?");
  s.send(esc);
  await s.gone("Import Session");
  assert.deepEqual(sessionPaths(f), before);
  assert.equal(f.calls(), 0);
});

for (const [name, path, arg] of [
  ["imports-quoted-path [#19861]", "spaced dir/transcript.jsonl", '"spaced dir/transcript.jsonl"'],
  ["imports-unquoted-apostrophe [#19862]", "john's/transcript.jsonl", "john's/transcript.jsonl"],
] as const) {
  await batch6("import." + name, { sessions: true, turns: ["reply after import"] }, async (s, f) => {
    s.resize(140, 36);
    const source = join(f.root, path);
    mkdirSync(dirname(source), { recursive: true });
    const data = readFileSync(join(f.sessions, "iris.jsonl"), "utf8").replaceAll('"iris"', '"imported-iris"');
    writeFileSync(source, data);
    const before = sessionPaths(f);
    s.send(paste("/import " + arg) + "\r");
    await s.see("Import Session");
    await s.see("Replace current session with " + source + "?");
    s.send("\r");
    const pane = await s.see("Imported session copy");
    assert(pane.includes("imported-iris"), pane);
    const copied = sessionPaths(f).filter(path => !before.includes(path));
    assert.equal(copied.length, 1);
    s.send("continue the imported chat\r");
    await batch6Reply(s, "reply after import");
    const messages = (await jsonlRows(copied[0], rows =>
      rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === "reply after import")))
      .filter(row => row.type === "message");
    assert.deepEqual(messages.map(row => row.message.content[0].text),
      ["imported-iris", "continue the imported chat", "reply after import"]);
    assert.equal(readFileSync(source, "utf8"), data);
  });
}

const batch6Scope = ["--models", "local/probe:high,local/azure"];
await run("batch6.startup.model-scope-in-fullscreen-header [#19864]", {
  models: true, reasoning: true, args: batch6Scope, settings: { fullscreenExitOutput: "resume-hint" },
}, f => withBatch6Pane(f, async (s, quit) => {
  const notice = "Model scope: probe:high, azure (Ctrl+P to cycle)";
  await s.see(notice);
  const history = await quit();
  assert(!history.includes("Model scope:"), history);
}));

await batch6("startup.quiet-hides-model-scope [#19865]", {
  models: true, reasoning: true, args: batch6Scope, settings: { quietStartup: true },
}, async s => {
  const pane = await s.see("local/probe");
  assert(!pane.includes("Model scope:") && !pane.includes("mito v"), pane);
});

await batch6("tree.reselecting-assistant-leaf-is-a-no-op [#19925]", {
  turns: ["still the current leaf"],
}, async (s, f) => {
  s.send("keep this question\r");
  await batch6Reply(s, "still the current leaf");
  await jsonlRows(() => sessionPaths(f)[0], rows =>
    rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === "still the current leaf"));
  const [path] = sessionPaths(f);
  const original = readFileSync(path, "utf8");
  await openMenu(s, "/tree", "Session Tree");
  await s.see("→ assistant: still the current leaf");
  s.send("\r");
  await s.see("→ Switch without summary");
  s.send("\r");
  const pane = await s.see("Already at this point");
  assert(!pane.includes("Session Tree"), pane);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(f.calls(), 1);
});

await run("batch6.tree.reselecting-user-leaf-restores-its-draft [#19924]", {
  sessions: true, args: ["--session", "{root}/records/iris.jsonl"], turns: ["tree draft resubmitted"],
}, async f => {
  const path = join(f.sessions, "iris.jsonl");
  // Set the fixture's active leaf before Mito opens the session.
  const [header, user] = await jsonlRows(path, rows => rows.length >= 2);
  writeFileSync(path, [header, user].map(row => JSON.stringify(row)).join("\n") + "\n");
  await withBatch6Pane(f, async s => {
    await openMenu(s, "/tree", "Session Tree");
    await s.see("→ user: iris •");
    s.send("\r");
    await s.see("→ Switch without summary");
    s.send("\r");
    await s.see("Switched branch leaf to " + user.id);
    const pane = await s.see("> iris");
    assert(!pane.includes("Already at this point"), pane);
    s.send("\r");
    await batch6Reply(s, "tree draft resubmitted");
    const messages = (await jsonlRows(path, rows =>
      rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === "tree draft resubmitted")))
      .filter(row => row.type === "message");
    assert.deepEqual(messages.map(row => row.message.content[0].text), ["iris", "iris", "tree draft resubmitted"]);
    assert.equal(messages[1].parentId, user.parentId);
    assert.equal(messages[2].parentId, messages[1].id);
    assert.equal(f.calls(), 1);
  });
});

for (const [name, options] of [
  ["legacy-file-path-keeps-read-heading [#21926]", { file_path: "sample.txt" }],
  ["builtin-read-renders-one-heading [#21930]", { path: "sample.txt" }],
] as const) {
  await batch6("tool." + name, {
    turns: [{ name: "read", args: options }, "Tool probe complete"],
  }, async (s, f) => {
    s.send("Read the fixture\r");
    const pane = await batch6Reply(s, "Tool probe complete");
    assert.match(pane, /\bread\s+sample\.txt\b/);
    const result = (await jsonlRows(() => sessionPaths(f)[0], rows =>
      rows.some(row => row.message?.role === "toolResult") &&
      rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === "Tool probe complete")))
      .find(row => row.message?.role === "toolResult");
    assert.equal(result.message.toolName, "read");
    // The upstream legacy case covers the header. The current tool schema still requires `path`.
    if ("path" in options) {
      assert.equal(pane.match(/\bread\b/g)?.length, 1, pane);
      assert.match(result.message.content[0].text, /TOP-SECRET-ROW/);
    }
  });
}

const alphaScope = ["local/alpha-2", "local/alpha-3", "local/alpha-1"];
const alphaModels = ["alpha-1", "alpha-2", "alpha-3", "beta-1"].map(id => ({ id }));
for (const [name, scope, first] of [
  ["all-search-selects-first-result [#21747]", false, "alpha-1"],
  ["scoped-search-selects-first-result [#21748]", true, "alpha-2"],
] as const) {
  await batch6("model." + name, {
    extraModels: alphaModels,
    args: ["--model", "alpha-1", ...(scope ? ["--models", alphaScope.join(",")] : [])],
  }, async s => {
    await openMenu(s, "/model", "Model Selector");
    await s.see("→ ✓ alpha-1");
    if (scope) {
      await s.see("Scope: [scoped]");
      assert.deepEqual(modelRows(s.read()).map(row => row.match(/alpha-\d(?= \[local\])/u)?.[0]),
        ["alpha-2", "alpha-3", "alpha-1"]);
    } else {
      s.send(down.repeat(2));
      await s.see("→   alpha-3");
      await s.see("beta-1 [local]");
    }
    s.send("alpha");
    const pane = await s.see("> alpha");
    const rows = modelRows(pane);
    assert.equal(rows.length, 3, pane);
    assert(rows[0].includes("→ ") && rows[0].includes(first + " [local]"), pane);
    assert(!pane.includes("beta-1 [local]"), pane);
    s.send(esc);
    await s.gone("Model Selector");
  });
}

await batch6("scoped-models.removes-unavailable-model-from-saved-scope [#21728]", {
  models: true, settings: { enabledModels: ["local/probe", "local/unavailable"] },
}, async (s, f) => {
  await openMenu(s, "/scoped-models", scopedModelTitle);
  const pane = await s.see("✓ unavailable [local] [unavailable]");
  assert(pane.includes("✓ probe [local]"), pane);
  const row = s.styled().split("\n").find(row => row.includes("unavailable [local] [unavailable]"));
  assert.match(row ?? "", /\x1b\[(?:\d+;)*9(?:;\d+)*m[^\n]*unavailable/);
  s.send("unavailable");
  await s.see("→ ✓ unavailable [local] [unavailable]");
  s.send("\r");
  await s.see("→   unavailable [local] [unavailable]");
  s.send("\x13");
  await s.see("Saved 1 scoped model(s)");
  const settings = JSON.parse(readFileSync(join(f.root, "agent", "settings.json"), "utf8"));
  assert.deepEqual(settings.enabledModels, ["local/probe"]);
});

await batch6("scoped-models.reorders-available-models-with-missing-entry [#21731]", {
  models: true, settings: { enabledModels: ["local/probe", "local/amber", "local/unavailable"] },
}, async (s, f) => {
  await openMenu(s, "/scoped-models", scopedModelTitle);
  await s.see("→ ✓ probe [local]");
  await s.see("✓ unavailable [local] [unavailable]");
  s.send(csi + "1;3B");
  await until(() => modelRows(s.read()).map(row => row.trim()).slice(0, 2).join("\n"),
    "✓ amber [local]\n→ ✓ probe [local]");
  const settingsPath = join(f.root, "agent", "settings.json");
  const before = readFileSync(settingsPath, "utf8");
  s.send(esc);
  await s.gone(scopedModelTitle);
  await openMenu(s, "/model", "Model Selector");
  const pane = await s.see("Scope: [scoped]");
  assert.deepEqual(modelRows(pane).map(row => row.match(/(?:amber|probe)(?= \[local\])/u)?.[0]), ["amber", "probe"]);
  s.send(esc);
  await s.gone("Model Selector");
  assert.equal(readFileSync(settingsPath, "utf8"), before);
});

await batch6("clipboard.writes-unicode-to-system-helper [#19292]", {
  env: clipboardEnv, turns: ["café 日本語"],
  clipboard: { xclip: 'cat > "$HOME/clipboard-result"' },
}, async (s, f) => {
  s.send("Prepare text to copy\r");
  await batch6Reply(s, "café 日本語");
  s.send("/copy\r");
  await s.see("Copied last agent message to clipboard");
  assert.equal(readFileSync(join(f.root, "clipboard-result"), "utf8"), "café 日本語");
});

await run("batch6.clipboard.successful-text-helper-stops-fallback [#19311]", {
  env: clipboardEnv,
  clipboard: {
    "wl-paste": 'case "$*" in --list-types) echo text/plain;; "--no-newline --type text") exec "$HOME/text-helper" wl-paste;; *) exit 1;; esac',
    xclip: 'case "$*" in *TARGETS*) echo text/plain;; "-selection clipboard -out") exec "$HOME/text-helper" xclip;; *) exit 1;; esac',
    xsel: 'test "$*" = "--clipboard --output" && exec "$HOME/text-helper" xsel',
    "text-helper": [
      'printf "%s\\n" "$1" >> "$HOME/text-helper.calls"',
      'test "$(cat "$HOME/text-helper.winner")" = "$1" || exit 1',
      'cat "$HOME/text-helper.input"',
    ].join("\n"),
  },
}, async f => {
  const callsPath = join(f.root, "text-helper.calls");
  for (const helpers of [["wl-paste"], ["xclip"], ["xclip", "xsel"]]) {
    const winner = helpers.at(-1)!;
    writeFileSync(join(f.root, "text-helper.winner"), winner);
    await withBatch6Pane({ ...f, env: { ...f.env, WAYLAND_DISPLAY: winner === "wl-paste" ? "probe" : "" } }, async s => {
      s.send("keep draft");
      await s.see("> keep draft");
      for (const clipboardText of ["", "clipboard text"]) {
        writeFileSync(callsPath, "");
        writeFileSync(join(f.root, "text-helper.input"), clipboardText);
        s.send("\x16");
        if (clipboardText) {
          await s.see("> keep draftclipboard text");
        } else {
          const pane = await s.see("No image found in clipboard");
          assert(pane.includes("> keep draft"), pane);
        }
        assert.deepEqual(readFileSync(callsPath, "utf8").trim().split("\n"), helpers);
      }
      s.send("\x03");
      await s.see("> Message mito…");
    });
  }
});

await batch6("clipboard.wayland-writer-requests-plain-text [#19320]", {
  env: { ...clipboardEnv, WAYLAND_DISPLAY: "probe" },
  turns: ["def foo"],
  clipboard: {
    "wl-copy": 'printf "%s\n" "$@" >> "$HOME/wl-copy.args"; cat > "$HOME/wl-copy.input"',
    xclip: 'touch "$HOME/unexpected-xclip"; exit 1',
    xsel: 'touch "$HOME/unexpected-xsel"; exit 1',
  },
}, async (s, f) => {
  s.send("Prepare a clipboard sample\r");
  await batch6Reply(s, "def foo");
  s.send("/copy\r");
  await s.see("Copied last agent message to clipboard");
  assert.deepEqual(readFileSync(join(f.root, "wl-copy.args"), "utf8").trim().split("\n"), ["-t", "text/plain"]);
  assert.equal(readFileSync(join(f.root, "wl-copy.input"), "utf8"), "def foo");
  assert(!existsSync(join(f.root, "unexpected-xclip")));
  assert(!existsSync(join(f.root, "unexpected-xsel")));
});

await batch6("trust.confirms-and-persists-selected-project [#22140]", {}, async (s, f) => {
  const path = join(f.root, "agent", "trust.json");
  assert(!existsSync(path));
  await openMenu(s, "/trust", "Project Trust");
  await s.see("Current session: untrusted");
  await s.see("→   Trust");
  s.send("\r");
  await s.see("Trusted project: " + f.root);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { [f.root]: true });
  await openMenu(s, "/trust", "Project Trust");
  await s.see("Current session: trusted");
  s.send(esc);
  await s.gone("Project Trust");
});

const settingsSchema = "https://pi.dev/schemas/settings.schema.json";
await batch6("settings.accepts-schema-and-preserves-extension-fields [#19428]", {
  theme: "light",
  settings: { $schema: settingsSchema, extensionSetting: { enabled: true } },
}, async (s, f) => {
  await openMenu(s, "/theme", "Theme Selector");
  await s.see("→ ✓ light (current)");
  s.send(esc);
  await s.gone("Theme Selector");
  await openMenu(s, "/settings", "Settings");
  s.send("Quiet startup");
  await until(() => selectedSetting(s), "→ Quiet startup false");
  s.send("\r");
  await until(() => selectedSetting(s), "→ Quiet startup true");
  const settings = JSON.parse(readFileSync(join(f.root, "agent", "settings.json"), "utf8"));
  assert.equal(settings.$schema, settingsSchema);
  assert.deepEqual(settings.extensionSetting, { enabled: true });
  assert.equal(settings.theme, "light");
  assert.equal(settings.quietStartup, true);
  s.send(esc);
  await s.gone("── Settings ");
});

await batch6("startup.invalid-settings-warning-remains-in-transcript [#21763]", {
  files: { "agent/settings.json": "{ broken json" }, turns: [dockTranscript],
}, async (s, f) => {
  const warning = "Warning: Invalid settings file";
  const startup = await s.see(warning);
  assert(startup.includes(join(f.root, "agent", "settings.json")) && startup.includes("Malformed settings.json"), startup);
  s.send("Proceed with fallback settings\r");
  await batch6Reply(s, "viewport-row-49");
  await s.gone(warning);
  s.send(csi + "1;5H");
  const pane = await s.see(warning);
  assert(pane.indexOf(warning) < pane.indexOf("Proceed with fallback settings"), pane);
});

const batch7 = (name: string, opts: Options, test: (s: Screen, f: Fixture) => Promise<void>) =>
  run("batch7." + name, opts, f => withBatch6Pane(f, s => test(s, f)));

await batch7("queue.restores-collapsed-draft-after-follow-up [#19869]", {
  turns: [
    { chunks: ["Initial turn complete"], usage: { prompt_tokens: 10, completion_tokens: 1 } },
    { chunks: ["Next turn streaming"], gates: [{ after: 0, file: "release" }] },
    { chunks: ["Restored draft received"], usage: { prompt_tokens: 20, completion_tokens: 2 } },
  ],
}, async (s, f) => {
  const draft = Array.from({ length: 12 }, (_, i) => "draft " + (i + 1)).join("\n");
  const secondDraft = draft.replaceAll("draft", "extra");
  const restored = "queued follow-up\n\n" + draft + "\n" + secondDraft;
  const expectUsage = async (input: number, output: number) => {
    const footer = "↑" + input + " ↓" + output + " ";
    await until(() => s.read().trimEnd().split("\n").at(-1) ?? "", footer);
  };
  s.send("start initial turn\r");
  await batch6Reply(s, "Initial turn complete");
  await expectUsage(10, 1);
  s.send("start next turn\r");
  try {
    await s.see("Next turn streaming");
    s.send("queued follow-up" + csi + "13;3u");
    await s.see("Queued (1): queued follow-up");
    s.send(csi + "27u");
    await s.see("Operation aborted");
  } finally {
    writeFileSync(join(f.root, "release"), "");
  }
  await s.see("> Message mito…");
  await expectUsage(10, 1);
  s.send(paste(draft) + csi + "13;2u" + paste(secondDraft));
  const collapsed = await s.see("[paste #2");
  assert(collapsed.includes("[paste #1") && !collapsed.includes("draft 12") && !collapsed.includes("extra 12"), collapsed);
  s.send(csi + "1;3A");
  await s.see("> queued follow-up");
  await s.gone("Queued (1):");
  s.send("\r");
  await batch6Reply(s, "Restored draft received");
  await expectUsage(30, 3);
  const rows = await jsonlRows(() => sessionPaths(f)[0], rows =>
    rows.some(row => row.message?.content[0]?.text === "Restored draft received"));
  assert.deepEqual(rows.filter(row => row.message?.role === "user").map(row => row.message.content[0].text),
    ["start initial turn", "start next turn", restored]);
  assert.equal(f.calls(), 3);
});

for (const [name, paths] of [
  ["quoted-operands [#19858]", ["nested/session.jsonl", "path with spaces/session.jsonl"]],
  ["literal-apostrophe [#19859]", ["john's/session.jsonl"]],
] as const) {
  await batch7("import." + name, { sessions: true }, async (s, f) => {
    s.resize(132, 36);
    for (const path of paths) {
      const source = join(f.root, path);
      mkdirSync(dirname(source), { recursive: true });
      const original = readFileSync(join(f.sessions, "iris.jsonl"), "utf8");
      writeFileSync(source, original);
      const operand = path.includes("'") ? path : '"' + path + '"';
      await openMenu(s, "/import " + operand, "Import Session");
      await s.see("Replace current session with " + source + "?");
      s.send("\r");
      await s.see("Imported session copy");
      assert.equal(readFileSync(source, "utf8"), original);
    }
    assert.equal(f.calls(), 0);
  });
}

const batch7Stamp = "2026-01-02T12:00:00.000Z";
function batch7Session(f: Fixture, entries: Record<string, unknown>[]) {
  writeFileSync(join(f.sessions, "iris.jsonl"), [
    { type: "session", version: 3, id: "iris", timestamp: batch7Stamp, cwd: f.root },
    ...entries.map(entry => ({ timestamp: batch7Stamp, ...entry })),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
}

function batch7Message(id: string, parentId: string | null, role: string, content: unknown[]) {
  return { type: "message", id, parentId, message: { role, content, timestamp: Date.parse(batch7Stamp) } };
}

const textBlock = (text: string) => ({ type: "text", text });
await run("batch7.read.string-ranges-in-card-tree-and-export [#20779]", {
  args: ["--session", "{root}/records/iris.jsonl"],
}, async f => {
  const ranges = [
    [25, 13, ":25-37"],
    [null, "13", ":1-13"],
    ["25", null, ":25"],
    [undefined, undefined, ""],
    ["abc", 13, ""],
    [25, "", ""],
    [25, "Infinity", ""],
    ["25", "13", ":25-37"],
  ] as const;
  let parent = "00000000";
  const entries: Record<string, unknown>[] = [batch7Message(parent, null, "user", [textBlock("read notes")])];
  for (const [index, [offset, limit]] of ranges.entries()) {
    const id = (index * 2 + 1).toString(16).padStart(8, "0");
    const resultId = (index * 2 + 2).toString(16).padStart(8, "0");
    entries.push(batch7Message(id, parent, "assistant", [
      { type: "toolCall", id, name: "read", arguments: { path: "notes-" + index + ".txt", offset, limit } },
    ]));
    const result = batch7Message(resultId, id, "toolResult", []);
    entries.push({ ...result, message: { ...result.message, toolName: "read", toolCallId: id, isError: false } });
    parent = resultId;
  }
  batch7Session(f, entries);
  await withBatch6Pane(f, async s => {
    await s.see("read notes-7.txt:25-37");
    await openMenu(s, "/tree", "Session Tree");
    await s.see("[read: notes-7.txt:25-37]");
    s.send(esc);
    await s.gone("Session Tree");
    s.send("/export out.html\r");
    await s.see("Exported session to " + join(f.root, "out.html"));
    const html = readFileSync(join(f.root, "out.html"), "utf8");
    for (const [index, [, , range]] of ranges.entries()) {
      const file = "notes-" + index + ".txt";
      assert(html.includes('<span class="tree-role-tool">[read: ' + file + range + ']</span>'), file);
      const suffix = range ? '<span class="line-numbers">' + range + '</span>' : "";
      assert(html.includes('<summary>Tool Call: read ' + file + suffix + '</summary>'), file);
    }
  });
});

async function waitBatch7File(path: string) {
  await until(() => existsSync(path) ? "ready" : "", "ready");
}

await batch7("tool.bash-shows-running-before-first-output", {
  files: { "gated.sh": "touch entered; while [ ! -f release ]; do sleep 0.02; done; echo BASH-RESULT" },
  turns: [{ name: "bash", args: { command: "sh gated.sh" } },
    "Shell result received"],
}, async (s, f) => {
  s.send("run gated tool\r");
  try {
    await waitBatch7File(join(f.root, "entered"));
    const pane = await s.see("Running...");
    assert(pane.includes("$ sh gated.sh") && !pane.includes("BASH-RESULT"), pane);
    assert.equal(f.calls(), 1);
  } finally {
    writeFileSync(join(f.root, "release"), "");
  }
  await batch6Reply(s, "Shell result received");
  const rows = await jsonlRows(() => sessionPaths(f)[0], rows =>
    rows.some(row => row.message?.content[0]?.text === "Shell result received"));
  assert(rows.some(row => row.message?.role === "toolResult" &&
    row.message.content.some((block: any) => block.text?.includes("BASH-RESULT"))));
});

await batch7("theme.missing-configured-theme-exports-with-fallback [#21683]", {
  theme: "missing-theme", turns: ["Fallback theme transcript"],
}, async (s, f) => {
  s.send("make export\r");
  await batch6Reply(s, "Fallback theme transcript");
  s.send("/export out.html\r");
  await s.see("Exported session to " + join(f.root, "out.html"));
  const html = readFileSync(join(f.root, "out.html"), "utf8");
  assert(html.includes("Fallback theme transcript"));
  assert(html.includes('<html lang="en" data-theme="dark">'));
  assert.equal(JSON.parse(readFileSync(join(f.root, "agent", "settings.json"), "utf8")).theme, "missing-theme");
});

await batch7("resume.rename-shortcut-matches-picker-configuration [#21120]", {
  sessions: true, sessionNames: { orchid: "Orchid session" },
}, async (s, f) => {
  await openMenu(s, "/resume", "Resume Session");
  await s.see("ctrl+r rename");
  await s.see("Orchid session");
  s.send(csi + "114;5u");
  await s.see("Rename Session");
  await s.see("Orchid session");
  s.send(esc);
  await s.gone("Rename Session");
  s.send(esc);
  await s.gone("Resume Session");
  assert.equal(f.calls(), 0);
});

await batch7("startup.diagnostic-includes-file-path [#21146]", {
  files: { "agent/settings.json": "{" },
}, async (s, f) => {
  s.resize(132, 36);
  const diagnostic = "Invalid settings file " + join(f.root, "agent", "settings.json") + ":";
  const pane = await s.see(diagnostic);
  assert.equal(pane.split("\n").filter(line => line.includes(diagnostic)).length, 1);
  assert.match(pane, /Warning: Invalid settings file/);
});

const batch7ResumeToken = "test-token-0123456789abcdef";
type Batch7ResumeTest = (read: () => string, pid: number, quit: () => Promise<void>, startedAt: number) => Promise<void>;
async function withBatch7Resume(f: Fixture, test: Batch7ResumeTest) {
  let raw = "";
  const decoder = new TextDecoder();
  const startedAt = Math.floor(Date.now() / 1000);
  const proc = Bun.spawn(f.cmd, {
    cwd: f.root, env: f.env,
    terminal: { cols: 100, rows: 32, data(_, data) { raw += decoder.decode(data, { stream: true }); } },
  });
  const term = proc.terminal!;
  try {
    await until(() => raw, "Message mito…");
    await test(() => raw, proc.pid, async () => {
      term.write("/quit\r");
      assert.equal(await waitForPtyExit(proc), 0);
      await until(() => raw, csi + "?1049l");
    }, startedAt);
  } finally {
    if (proc.exitCode === null) proc.kill("SIGTERM");
    try {
      await waitForPtyExit(proc);
    } catch {
      proc.kill("SIGKILL");
    } finally {
      await proc.exited;
      term.close();
    }
  }
}

const batch7Resume = (name: string, test: (f: Fixture) => Promise<void>) =>
  run("batch7.resume." + name, {
    sessions: true, env: { OSC7577_TOKEN: batch7ResumeToken },
  }, test);

const batch7ResumeCommand = (f: Fixture) => ({
  ...f, cmd: [...f.cmd, "--session", join(f.sessions, "iris.jsonl")],
});

function batch7ResumeReports(raw: string) {
  const reports = Array.from(raw.matchAll(/\x1b\]7577;([^\x1b]*):mac=([0-9a-f]{64})\x1b\\/g), ([, body, mac]) => {
    assert.equal(mac, new Bun.CryptoHasher("sha256").update(body + ":" + batch7ResumeToken).digest("hex"));
    return new Map(body.split(":").map(part => {
      const sep = part.indexOf("=");
      return [part.slice(0, sep), part.slice(sep + 1)];
    }));
  });
  assert.equal(reports.length, raw.split(esc + "]7577;").length - 1);
  return reports;
}

await batch7Resume("authenticates-session-command-pid-and-time [#20650]", async f => {
  await withBatch7Resume(batch7ResumeCommand(f), async (raw, pid, quit, startedAt) => {
    const reports = batch7ResumeReports(raw());
    assert.equal(reports.length, 1);
    const [report] = reports;
    assert.equal(report.get("pid"), String(pid));
    const time = Number(report.get("time"));
    assert(Number.isInteger(time) && time >= startedAt && time <= Math.floor(Date.now() / 1000), String(time));
    const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
    assert.equal(decode(report.get("cwd")!), f.root);
    assert.deepEqual(report.get("argv")!.split(",").map(decode), ["pi", "--session", join(f.sessions, "iris.jsonl"), "--no-approve"]);
    await quit();
  });
});

await batch7Resume("clears-on-quit-once [#20656]", async f => {
  await withBatch7Resume({ ...f, cmd: [...f.cmd, "--no-session"] }, async (raw, _pid, quit) => {
    await quit();
    assert(!raw().includes(esc + "]7577;"), raw());
  });
  await withBatch7Resume(batch7ResumeCommand(f), async (raw, pid, quit) => {
    const before = batch7ResumeReports(raw());
    assert.equal(before.length, 1);
    assert(before[0].has("argv"));
    const quittingAt = Math.floor(Date.now() / 1000);
    await quit();
    const after = batch7ResumeReports(raw());
    assert.equal(after.length, 2);
    assert.deepEqual(after[0], before[0]);
    assert.deepEqual([...after[1].keys()].sort(), ["clear", "pid", "time"]);
    assert.equal(after[1].get("clear"), "1");
    assert.equal(after[1].get("pid"), String(pid));
    const time = Number(after[1].get("time"));
    assert(Number.isInteger(time) && time >= quittingAt && time <= Math.floor(Date.now() / 1000), String(time));
  });
});

const batch7Settings = (f: Fixture) => join(f.root, "agent", "settings.json");
const getBatch7Settings = (f: Fixture) => JSON.parse(readFileSync(batch7Settings(f), "utf8"));

await batch7("settings.keeps-externally-removed-packages [#21149]", {
  settings: { packages: ["npm:pi-mcp-adapter"] },
}, async (s, f) => {
  writeFileSync(batch7Settings(f), JSON.stringify({ ...getBatch7Settings(f), packages: [] }));
  await openMenu(s, "/theme", "Theme Selector");
  await s.see("→ ✓ dark");
  s.send(down + "\r");
  await s.gone("Theme Selector");
  const saved = getBatch7Settings(f);
  assert.equal(saved.theme, "light");
  assert.deepEqual(saved.packages, []);
});

await batch7("settings.keeps-externally-replaced-extensions [#21150]", {
  reasoning: true, settings: { extensions: ["/old/extension.ts"], defaultThinkingLevel: "medium" },
}, async (s, f) => {
  writeFileSync(batch7Settings(f), JSON.stringify({ ...getBatch7Settings(f), extensions: ["/new/extension.ts"] }));
  await openMenu(s, "/thinking", "Thinking Level");
  await s.see("→ ✓ medium");
  s.send(down + "\x13");
  await until(() => String(getBatch7Settings(f).defaultThinkingLevel), "high");
  assert.deepEqual(getBatch7Settings(f).extensions, ["/new/extension.ts"]);
  if (s.read().includes("Thinking Level")) s.send(esc);
});

await run("batch7.settings.compaction-toggle-preserves-saved-per-model-overrides", {
  settings: { compaction: { modelOverrides: { "local/probe": { enabled: false, reserveTokens: 400000 } } } },
}, async f => {
  await withBatch6Pane(f, async s => {
    await openMenu(s, "/settings", "Settings");
    s.send("auto-compact");
    await until(() => selectedSetting(s), "→ Auto-compact true");
    s.send("\r");
    await until(() => selectedSetting(s), "→ Auto-compact false");
    s.send(esc);
    await s.gone("── Settings ");
  });
  const { compaction } = getBatch7Settings(f);
  assert.equal(compaction.enabled, false);
  assert.deepEqual(compaction.modelOverrides["local/probe"], { enabled: false, reserveTokens: 400000 });
  await withBatch6Pane(f, async s => {
    await openMenu(s, "/settings", "Settings");
    s.send("auto-compact");
    await until(() => selectedSetting(s), "→ Auto-compact false");
    s.send(esc);
    await s.gone("── Settings ");
  });
});

function enableBatch7MaxThinking(f: Fixture) {
  const path = join(f.root, "agent", "models.json");
  const models = JSON.parse(readFileSync(path, "utf8"));
  models.providers.local.models[0].thinkingLevelMap = { xhigh: "xhigh", max: "max" };
  writeFileSync(path, JSON.stringify(models));
}

await run("batch7.thinking.accepts-max-in-cli-and-settings [#19999]", { reasoning: true }, async f => {
  enableBatch7MaxThinking(f);
  writeFileSync(batch7Settings(f), JSON.stringify({ theme: "dark", defaultThinkingLevel: "high" }));
  for (const cli of [true, false]) {
    const cmd = cli ? [...f.cmd, "--thinking", "max"] : f.cmd;
    await withBatch6Pane({ ...f, cmd }, async s => {
      await s.see("local/probe · max");
      await openMenu(s, "/thinking", "Thinking Level");
      await s.see("→ ✓ max");
      if (cli) {
        s.send("\x13");
        await until(() => String(getBatch7Settings(f).defaultThinkingLevel), "max");
      }
      if (s.read().includes("Thinking Level")) s.send(esc);
      await s.gone("Thinking Level");
    });
  }
});

await run("batch7.theme.max-border-uses-legacy-xhigh-token [#20000]", {
  theme: "legacy", reasoning: true, env: { COLORTERM: "truecolor" },
  files: { "agent/themes/legacy.json": JSON.stringify({ name: "legacy", colors: { thinkingXhigh: "#654321" } }) },
}, async f => {
  enableBatch7MaxThinking(f);
  for (const level of ["xhigh", "max"]) {
    await withPty({ ...f, cmd: [...f.cmd, "--thinking", level] }, async p => {
      await p.see("38;2;101;67;33m────");
      await p.see("local/probe · " + level);
      await p.quit();
    });
  }
});

await batch7("tool.thinking-toggle-preserves-partial-bash-output [#21779]", {
  files: { "gated.sh": "echo FIRST-BASH-LINE; while [ ! -f release ]; do sleep 0.02; done; echo LAST-BASH-LINE" },
  turns: [{ name: "bash", args: { command: "sh gated.sh" } }, "Bash turn finished"],
}, async (s, f) => {
  s.send("run shell tool\r");
  try {
    const partial = await s.see("FIRST-BASH-LINE");
    assert(!partial.includes("LAST-BASH-LINE"), partial);
    s.send("\x14");
    const pane = await s.see("Thinking blocks: hidden");
    assert(pane.includes("FIRST-BASH-LINE") && !pane.includes("LAST-BASH-LINE"), pane);
    assert.equal(getBatch7Settings(f).hideThinkingBlock, true);
  } finally {
    writeFileSync(join(f.root, "release"), "");
  }
  await batch6Reply(s, "Bash turn finished");
  await s.see("LAST-BASH-LINE");
});

const batch7ReplayRequests: string[] = [];
await run("batch7.resume.replays-legacy-string-message-content [#21571]", {
  args: ["--session", "{root}/records/iris.jsonl"], turns: ["Replay complete"],
  onRequest: body => { batch7ReplayRequests.push(body); },
}, async f => {
  const content = '  hello\nfrom the old "session" — café  ';
  const followUp = "replay another turn";
  batch7Session(f, [{ ...batch7Message("abc12345", null, "user", []),
    message: { role: "user", content, timestamp: Date.parse(batch7Stamp) } }]);
  await withBatch6Pane(f, async s => {
    await s.see("hello");
    await s.see('from the old "session"');
    s.send(followUp + "\r");
    await batch6Reply(s, "Replay complete");
    assert.equal(batch7ReplayRequests.length, 1);
    const { messages } = JSON.parse(batch7ReplayRequests[0]);
    assert.deepEqual(messages.filter((message: { role: string }) => message.role === "user"), [
      { role: "user", content },
      { role: "user", content: followUp },
    ]);
    const rows = await jsonlRows(join(f.sessions, "iris.jsonl"), rows =>
      rows.some(row => row.message?.content[0]?.text === "Replay complete"));
    assert.equal(rows.find(row => row.id === "abc12345")?.message.content, content);
  });
});

await batch7("queue.allows-follow-up-while-streaming [#18996]", {
  turns: [{ chunks: ["Initial reply streaming"], gates: [{ after: 0, file: "release" }] }, "Second reply"],
}, async (s, f) => {
  s.send("First message\r");
  try {
    await s.see("Initial reply streaming");
    s.send("Queued message" + csi + "13;3u");
    await s.see("Queued (1): Queued message");
    assert.equal(f.calls(), 1);
  } finally {
    writeFileSync(join(f.root, "release"), "");
  }
  await batch6Reply(s, "Second reply");
  const rows = await jsonlRows(() => sessionPaths(f)[0], rows =>
    rows.some(row => row.message?.content[0]?.text === "Second reply"));
  assert.deepEqual(conversationRows(rows).map(row => row.message.content[0].text),
    ["First message", "Initial reply streaming", "Queued message", "Second reply"]);
  assert.equal(f.calls(), 2);
});

await batch7("clipboard.falls-back-from-wayland-to-x11 [#19314]", {
  env: { ...clipboardEnv, WAYLAND_DISPLAY: "probe", DISPLAY: ":1" },
  clipboard: {
    "wl-paste": 'printf "%s\\n" "$*" >> "$HOME/wayland.calls"; exit 127',
    xclip: 'test "$*" = "-selection clipboard -out" || exit 1; touch "$HOME/x11.text"; printf "X11 text"',
    xsel: 'touch "$HOME/unexpected-xsel"; exit 1',
  },
  turns: ["X11 paste received"],
}, async (s, f) => {
  s.send("\x16");
  await s.see("> X11 text");
  assert(readFileSync(join(f.root, "wayland.calls"), "utf8").split("\n").includes("--no-newline --type text"));
  assert(existsSync(join(f.root, "x11.text")));
  assert(!existsSync(join(f.root, "unexpected-xsel")));
  s.send("\r");
  await batch6Reply(s, "X11 paste received");
  await expectBatch6Exchange(f, "X11 text", "X11 paste received");
});

await batch7("edit.failed-edit-has-no-diff", {
  files: { "edit.txt": "line 0\nline 1\n" },
  turns: [{ name: "edit", args: { path: "edit.txt", edits: [{ oldText: "does not exist", newText: "replacement" }] } },
    "Edit failure acknowledged"],
}, async (s, f) => {
  s.send("\x0f");
  s.send("try editing\r");
  await batch6Reply(s, "Edit failure acknowledged");
  const pane = await s.see("Could not find");
  assert(!pane.includes("+1 ") && !pane.includes("-1 "), pane);
  assert.equal(readFileSync(join(f.root, "edit.txt"), "utf8"), "line 0\nline 1\n");
  assert.equal(f.calls(), 2);
});

// Reuse the reaped tmux PTY and a session log poll that tolerates missing or partial rows.
const batch8 = (name: string, opts: Options, test: (s: Screen, f: Fixture) => Promise<void>) =>
  run("batch8." + name, opts, f => withBatch6Pane(f, s => test(s, f)));

async function batch8Prompt(s: Screen, expected: string) {
  await until(() => {
    const rows = editorRows(s);
    const actual = rows.at(-1);
    const matches = expected === "" ? actual?.startsWith("> Message mito…") : actual === "> " + expected;
    return matches ? "matched prompt" : "waiting for " + JSON.stringify(expected) + "\n" + rows.join("\n");
  }, "matched prompt");
}

async function batch8Submit(s: Screen, prompt: string, reply: string) {
  s.send(prompt + "\r");
  await batch6Reply(s, reply);
}

async function batch8ExpectPrompts(f: Fixture, reply: string, expected: string[]) {
  const rows = await jsonlRows(() => sessionPaths(f)[0], rows =>
    rows.some(row => row.message?.role === "assistant" && row.message.content[0]?.text === reply));
  assert.deepEqual(conversationRows(rows).filter(row => row.message.role === "user")
    .map(row => row.message.content[0].text), expected);
}

await batch8("history.empty-up-keeps-prompt-empty [#24820]", { turns: ["Received draft"] }, async (s, f) => {
  s.send(up + "first draft");
  await batch8Prompt(s, "first draft");
  assert.equal(f.calls(), 0);
  await batch8Submit(s, "", "Received draft");
  await expectBatch6Exchange(f, "first draft", "Received draft");
});

await batch8("history.up-stops-at-oldest-entry [#24822]", {
  turns: ["Reply one", "Reply two", "Reply three"],
}, async (s, f) => {
  await batch8Submit(s, "first prompt", "Reply one");
  await batch8Submit(s, "second prompt", "Reply two");
  await batch8Submit(s, "third prompt", "Reply three");
  for (const prompt of ["third prompt", "second prompt", "first prompt", "!first prompt"]) {
    s.send(up + (prompt.startsWith("!") ? "!" : ""));
    await batch8Prompt(s, prompt);
  }
  assert.equal(f.calls(), 3);
  s.send("\x03");
  await batch8Prompt(s, "");
});

await batch8("history.down-restores-the-draft [#24824]", {
  turns: ["Reply one", "Reply two", "Reply three", "Received draft"],
}, async (s, f) => {
  const prompts = ["first prompt", "second prompt", "third prompt"];
  for (const [i, reply] of ["Reply one", "Reply two", "Reply three"].entries()) {
    await batch8Submit(s, prompts[i], reply);
  }
  s.send("original draft" + up.repeat(4));
  await batch8Prompt(s, "first prompt");
  for (const prompt of ["second prompt", "third prompt", "original draft"]) {
    s.send(down);
    await batch8Prompt(s, prompt);
  }
  await batch8Submit(s, "", "Received draft");
  await batch8ExpectPrompts(f, "Received draft", [...prompts, "original draft"]);
});

await batch8("history.typing-exits-browsing [#24825]", {
  turns: ["Old reply", "Edited reply"],
}, async (s, f) => {
  await batch8Submit(s, "old prompt", "Old reply");
  s.send(up);
  await batch8Prompt(s, "old prompt");
  s.send("x" + down + "!");
  await batch8Prompt(s, "x!old prompt");
  await batch8Submit(s, "", "Edited reply");
  await batch8ExpectPrompts(f, "Edited reply", ["old prompt", "x!old prompt"]);
});

const historyReplies = Array.from({ length: 105 }, (_, i) => "History reply " + String(i).padStart(3, "0"));
await batch8("history.retains-the-last-hundred-prompts [#24832]", {
  turns: historyReplies,
}, async (s, f) => {
  for (const [i, reply] of historyReplies.entries()) {
    await batch8Submit(s, "history prompt " + i, reply);
  }
  assert.equal(f.calls(), 105);
  s.send(up.repeat(100));
  await batch8Prompt(s, "history prompt 5");
  // The insert witnesses that the extra Up was processed and left the oldest entry in place.
  s.send(up + "!");
  await batch8Prompt(s, "!history prompt 5");
  s.send("\x03");
  await batch8Prompt(s, "");
});

await batch8("editor.shows-backslash-before-the-next-key [#24838]", {
  turns: ["Literal received"],
}, async (s, f) => {
  s.send("\\");
  await batch8Prompt(s, "\\");
  assert.equal(f.calls(), 0);
  await batch8Submit(s, "x", "Literal received");
  await expectBatch6Exchange(f, "\\x", "Literal received");
});

await batch8("editor.backslash-enter-inserts-a-newline [#24839]", {
  turns: ["Continuation received"],
}, async (s, f) => {
  // Follow the continuation with visible text, then add text to the first line using Up.
  s.send("\\\rsecond line" + up + "first line");
  await batch8Prompt(s, "first line");
  await s.see("second line");
  assert.equal(f.calls(), 0);
  await batch8Submit(s, "", "Continuation received");
  await expectBatch6Exchange(f, "first line\nsecond line", "Continuation received");
});

await batch8("editor.backslash-away-from-cursor-does-not-continue [#24841]", {
  turns: ["Literal received"],
}, async (s, f) => {
  await batch8Submit(s, "\\x", "Literal received");
  await expectBatch6Exchange(f, "\\x", "Literal received");
});

await batch8("editor.continuation-consumes-only-the-last-backslash [#24842]", {
  turns: ["Continuation received"],
}, async (s, f) => {
  s.send("prefix" + "\\".repeat(3) + "\rsecond line");
  await batch8Prompt(s, "prefix" + "\\".repeat(2));
  await s.see("second line");
  assert.equal(f.calls(), 0);
  await batch8Submit(s, "", "Continuation received");
  await expectBatch6Exchange(f, "prefix" + "\\".repeat(2) + "\nsecond line", "Continuation received");
});

const batch8EditorCases = [
  ["literal-ascii-umlauts-and-emoji [#24846]", "Hello äöü 😀", "Hello äöü 😀"],
  ["backspace-removes-one-umlaut [#24847]", "äöü\x7f", "äö"],
  ["backspace-removes-one-emoji [#24848]", "😀👍🎉\x7f", "😀👍"],
  ["preserves-umlauts-across-a-newline [#24851]", "äöü" + csi + "13;2u" + "ÄÖÜ", "äöü\nÄÖÜ"],
  ["ctrl-a-inserts-at-the-start [#24853]", "ab" + lineStart + "x", "xab"],
  ["paste-decodes-tmux-csi-u-newlines [#24923]", paste("line1" + csi + "106;5u" + "line2" + csi + "106;5u" + "line3"),
    "line1\nline2\nline3"],
] as const;
for (const [name, keys, expected] of batch8EditorCases) {
  await batch8("editor." + name, { turns: ["Edit received"] }, async (s, f) => {
    s.send(keys);
    const [firstLine, ...continuation] = expected.split("\n");
    await batch8Prompt(s, firstLine);
    for (const line of continuation) await s.see(line);
    assert.equal(f.calls(), 0);
    await batch8Submit(s, "", "Edit received");
    await expectBatch6Exchange(f, expected, "Edit received");
  });
}

await batch8("editor.no-op-kills-leave-previous-undo-intact [#24933]", {
  turns: ["Restored reply"],
}, async (s, f) => {
  s.send("hello");
  await batch8Prompt(s, "hello");
  s.send(killWord);
  await batch8Prompt(s, "");
  s.send(killWord.repeat(2) + undo);
  await batch8Prompt(s, "hello");
  await batch8Submit(s, "", "Restored reply");
  await expectBatch6Exchange(f, "hello", "Restored reply");
});

await batch8("editor.submit-clears-the-undo-stack [#24929]", {
  turns: ["First reply", "Second reply"],
}, async (s, f) => {
  await batch8Submit(s, "first draft", "First reply");
  s.send(undo + "new draft");
  await batch8Prompt(s, "new draft");
  await batch8Submit(s, "", "Second reply");
  await batch8ExpectPrompts(f, "Second reply", ["first draft", "new draft"]);
});

await batch8("history.undo-exits-browsing-and-restores-the-previous-edit [#24930]", {
  turns: ["First reply", "Restored reply"],
}, async (s, f) => {
  await batch8Submit(s, "old prompt", "First reply");
  s.send("draft" + killWord + up);
  await batch8Prompt(s, "old prompt");
  s.send(undo);
  await batch8Prompt(s, "");
  s.send(down + undo);
  await batch8Prompt(s, "draft");
  await batch8Submit(s, "", "Restored reply");
  await batch8ExpectPrompts(f, "Restored reply", ["old prompt", "draft"]);
});

await batch8("model.moves-by-one-page-using-remapped-keys [#20275]", {
  extraModels: Array.from({ length: 12 }, (_, i) => ({ id: "page-" + String(i).padStart(2, "0") })),
  turns: [],
  keys: { "tui.select.pageUp": ["alt+v"], "tui.select.pageDown": ["ctrl+v"] },
}, async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  s.send("page-");
  const first = await s.see("→   page-00 [local]");
  const shown = first.split("\n").filter(row => /page-\d\d \[local\]/.test(row)).length;
  assert(shown > 1 && shown < 11, first);
  s.send("\x16");
  await s.see("→   page-" + String(shown).padStart(2, "0") + " [local]");
  s.send("\x16");
  await s.see("→   page-11 [local]");
  const expected = "page-" + String(11 - shown).padStart(2, "0");
  s.send(esc + "v");
  await s.see("→   " + expected + " [local]");
  s.send("\r");
  await s.see("Switched model to local/" + expected);
  assert.equal(f.calls(), 0);
});

await batch8("model.cursor-only-keys-keep-the-filtered-selection [#20276]", {
  extraModels: ["alpha-1", "alpha-2", "alpha-3"].map(id => ({ id })),
  turns: [],
}, async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  s.send("alpha" + down.repeat(2));
  await s.see("→   alpha-3 [local]");
  const previousColumn = s.cursorColumn();
  s.send(left + csi + "H");
  await until(() => s.cursorColumn() < previousColumn ? "moved" : "waiting for search cursor", "moved");
  await s.see("→   alpha-3 [local]");
  s.send("\r");
  await s.see("Switched model to local/alpha-3");
  assert.equal(f.calls(), 0);
});

await batch8("model.saves-default-only-with-configured-key [#20278]", {
  models: true, keys: { "app.models.save": ["ctrl+r"] }, turns: [],
}, async (s, f) => {
  await openMenu(s, "/model", "Model Selector");
  s.send("plum");
  await s.see("ctrl+r default");
  await s.see("→   plum [local]");
  s.send("\x13\x7f");
  await until(() => s.read().split("\n").map(line => line.trim()).join("\n") + "\n", "> plu\n");
  assert.equal(getBatch7Settings(f).defaultModel, undefined);
  s.send("m");
  await s.see("> plum");
  s.send("\x12");
  await s.see("saved as default");
  assert.equal(getBatch7Settings(f).defaultModel, "plum");
  if (s.read().includes("Model Selector")) {
    s.send(esc);
    await s.gone("Model Selector");
  }
  assert.equal(f.calls(), 0);
});

await batch8("keys.invalid-json-reports-file-and-keeps-default-exit [#19949]", {
  files: { "agent/keybindings.json": '{"app.exit": ["ctrl+q"],}\n' }, turns: [],
}, async (s, f) => {
  const path = join(f.root, "agent", "keybindings.json");
  await s.see("Invalid keybindings file " + path);
  assert.equal(f.calls(), 0);
  // withBatch6Pane then requires Ctrl+D to exit the empty prompt with status 0.
});

await run("batch8.theme.initial-override-is-not-persisted [#21894]", { theme: "dark" }, async f => {
  const path = batch7Settings(f);
  const original = readFileSync(path, "utf8");
  await withBatch6Pane({ ...f, cmd: [...f.cmd, "--use-theme", "light"] }, async s => {
    await openMenu(s, "/theme", "Theme Selector");
    await s.see("→ ✓ light");
    s.send(esc);
    await s.gone("Theme Selector");
  });
  assert.equal(readFileSync(path, "utf8"), original);
  await withBatch6Pane(f, async s => {
    await openMenu(s, "/theme", "Theme Selector");
    await s.see("→ ✓ dark");
    s.send(esc);
    await s.gone("Theme Selector");
  });
});

const batch9 = (name: string, opts: Options, test: (s: Screen, f: Fixture) => Promise<void>) =>
  run("batch9." + name, opts, f => withBatch6Pane(f, s => test(s, f)));

type ComposerStep = [keys: string, text: string, cursor?: [row: number, cell: number]];

async function expectComposer(s: Screen, text: string, cursor?: [number, number]) {
  await until(() => {
    const pane = s.read();
    const rows = pane.split("\n");
    const first = rows.findLastIndex(row => row.startsWith(" >"));
    if (first < 0 || !/^─+$/.test(rows[first - 1] ?? "")) return pane;
    const bottom = rows.findIndex((row, i) => i > first && /^─+$/.test(row));
    if (bottom < 0) return pane;
    const rendered = rows.slice(first, bottom).map(row => row.slice(3)).join("\n");
    // tmux trims end-of-line blanks. A cursor assertion witnesses trailing spaces
    // where the upstream step leaves the cursor at the end of the draft.
    const matches = text === "" ? rendered.startsWith("Message mito…") :
      rendered === text.split("\n").map(row => row.trimEnd()).join("\n");
    const position = cursor && s.cursorPosition();
    if (matches && (!cursor || position === (first + cursor[0]) + "," + (3 + cursor[1]))) {
      return "composer matched";
    }
    return "composer " + JSON.stringify(rendered) + " at " + position + "\n" + pane;
  }, "composer matched");
}

const wordLeft = csi + "1;5D", wordRight = csi + "1;5C";
const stickyDraft = "1234567890\n\n1234567890";
const emptyMiddleDraft = "1111111111_111\n\n2222222222x222222222222";
const shortFirstLineDraft = "12345\n\n1234567890";
const shortMiddleRowsDraft = "1234567890\nab\ncd\nef\n1234567890";
const composerCases: [string, ComposerStep[]][] = [
  ["word-movement-stops-at-fullwidth-punctuation [#24856]", [
    ["你好，世界", "你好，世界", [0, 10]],
    ...[6, 4, 0].map((cell): ComposerStep => [wordLeft, "你好，世界", [0, cell]]),
    ...[4, 6, 10].map((cell): ComposerStep => [wordRight, "你好，世界", [0, cell]]),
  ]],
  ["word-movement-crosses-ascii-and-cjk-boundaries [#24857]", [
    ["hello你好，world世界", "hello你好，world世界", [0, 20]],
    ...[16, 11, 9, 5, 0].map((cell): ComposerStep => [wordLeft, "hello你好，world世界", [0, cell]]),
    ...[5, 9, 11, 16, 20].map((cell): ComposerStep => [wordRight, "hello你好，world世界", [0, cell]]),
  ]],
  ["yank-with-empty-ring-keeps-draft [#24893]", [
    ["test", "test"], [yank + "!", "test!"],
  ]],
  ["yank-pop-without-a-yank-keeps-draft [#24895]", [
    ["test" + killWord, ""], ["otherx", "otherx"], [yankPop + "!", "otherx!"],
  ]],
  ["yank-pop-with-one-entry-keeps-yanked-text [#24896]", [
    ["only" + killWord, ""], [yank, "only"], [yankPop + "!", "only!"],
  ]],
  ["kill-to-start-coalesces-lines-and-line-breaks [#24898]", [
    [paste("line1\nline2\nline3"), "line1\nline2\nline3"],
    [killStart, "line1\nline2\n"], [killStart, "line1\nline2"],
    [killStart, "line1\n"], [killStart, "line1"], [killStart, ""],
    [yank, "line1\nline2\nline3"],
  ]],
  ["typing-starts-a-new-kill-ring-entry [#24900]", [
    ["foo bar baz" + killWord, "foo bar ", [0, 8]],
    ["x", "foo bar x"], [killWord, "foo bar ", [0, 8]],
    [yank, "foo bar x"], [yankPop, "foo bar baz"],
  ]],
  ["backward-word-kills-coalesce-across-lines [#24903]", [
    [paste("1\n2\n3"), "1\n2\n3"], [killWord, "1\n2\n"],
    [killWord, "1\n2"], [killWord, "1\n"], [killWord, "1"], [killWord, ""],
    [yank, "1\n2\n3"],
  ]],
  ["kill-to-end-coalesces-a-newline-with-the-next-line [#24904]", [
    [paste("ab\ncd") + up + lineEnd, "ab\ncd", [0, 2]],
    [killEnd, "abcd"], [killEnd, "ab"], [yank, "ab\ncd"],
  ]],
  ["yank-inserts-at-the-cursor [#24905]", [
    ["word" + killWord, ""], ["hello world" + lineStart + right.repeat(6), "hello world", [0, 6]],
    [yank, "hello wordworld"],
  ]],
  ["yank-pop-replaces-only-the-yanked-span [#24906]", [
    ["FIRST" + killWord, ""], ["SECOND" + killWord, ""],
    ["hello world" + lineStart + right.repeat(6), "hello world", [0, 6]],
    [yank, "hello SECONDworld"], [yankPop, "hello FIRSTworld"],
  ]],
  ["forward-word-kill-removes-the-newline-at-line-end [#24909]", [
    [paste("line1\nline2") + up + lineEnd, "line1\nline2", [0, 5]],
    [killNext, "line1line2"], [yank, "line1\nline2"],
  ]],
  ["undo-groups-consecutive-word-characters [#24911]", [
    ["hello world", "hello world"], [undo, "hello"], [undo, ""],
  ]],
  ["shifted-backspace-and-delete-remove-characters [#24914]", [
    ["abcdef", "abcdef"], [csi + "27;2;127~", "abcde"], [csi + "127;2u", "abcd"],
    [csi + "H" + csi + "3;2~", "bcd"],
  ]],
  ["cursor-movement-starts-a-new-undo-unit [#24932]", [
    ["hello world", "hello world"], [left.repeat(5) + "lol", "hello lolworld"],
    [undo, "hello world", [0, 6]], ["|", "hello |world"],
  ]],
  ["down-restores-column-after-an-empty-line [#24984]", [
    [paste(emptyMiddleDraft) + up.repeat(2) + lineStart + right.repeat(10), emptyMiddleDraft, [0, 10]],
    [down, emptyMiddleDraft, [1, 0]], [down, emptyMiddleDraft, [2, 10]],
  ]],
  ["right-arrow-resets-the-preferred-column [#24986]", [
    [paste(stickyDraft) + up.repeat(2) + lineStart + right.repeat(5), stickyDraft, [0, 5]],
    [down.repeat(2), stickyDraft, [2, 5]], [right, stickyDraft, [2, 6]],
    [up.repeat(2), stickyDraft, [0, 6]],
  ]],
  ["typing-resets-the-preferred-column [#24987]", [
    [paste(stickyDraft) + lineStart + right.repeat(8) + up.repeat(2), stickyDraft, [0, 8]],
    ["X", "12345678X90\n\n1234567890", [0, 9]],
    [down.repeat(2), "12345678X90\n\n1234567890", [2, 9]],
  ]],
  ["line-start-resets-the-preferred-column-on-an-empty-line [#24989]", [
    [paste(stickyDraft) + lineStart + right.repeat(8) + up, stickyDraft, [1, 0]],
    [lineStart + up, stickyDraft, [0, 0]],
  ]],
  ["line-end-resets-the-preferred-column [#24990]", [
    [paste(shortFirstLineDraft) + lineStart + right.repeat(3) + up.repeat(2), shortFirstLineDraft, [0, 3]],
    [lineEnd, shortFirstLineDraft, [0, 5]], [down.repeat(2), shortFirstLineDraft, [2, 5]],
  ]],
  ["vertical-movement-keeps-the-column-through-several-short-lines [#24994]", [
    [paste(shortMiddleRowsDraft) + lineStart + right.repeat(7), shortMiddleRowsDraft, [4, 7]],
    ...[3, 2, 1, 0].map((row): ComposerStep => [up, shortMiddleRowsDraft, [row, row === 0 ? 7 : 2]]),
    ...[1, 2, 3, 4].map((row): ComposerStep => [down, shortMiddleRowsDraft, [row, row === 4 ? 7 : 2]]),
  ]],
];

for (const [name, steps] of composerCases) {
  await batch9("editor." + name, { turns: ["Edit received"] }, async (s, f) => {
    for (const [keys, expected, cursor] of steps) {
      s.send(keys);
      await expectComposer(s, expected, cursor);
    }
    assert.equal(f.calls(), 0);
    const expected = steps.at(-1)![1];
    if (expected) {
      await batch8Submit(s, "", "Edit received");
      await expectBatch6Exchange(f, expected, "Edit received");
    }
  });
}

await batch9("editor.empty-undo-leaves-an-empty-draft [#24910]", { turns: ["Edit received"] }, async (s, f) => {
  s.send(undo + "witness");
  await expectComposer(s, "witness", [0, 7]);
  assert.equal(f.calls(), 0);
  await batch8Submit(s, "", "Edit received");
  await expectBatch6Exchange(f, "witness", "Edit received");
});

await batch9("history.undo-restores-the-draft-from-before-multiple-up-presses [#24931]", {
  turns: ["First reply", "Second reply", "Third reply", "Restored reply"],
}, async (s, f) => {
  for (const [prompt, reply] of [["first", "First reply"], ["second", "Second reply"], ["third", "Third reply"]]) {
    await batch8Submit(s, prompt, reply);
  }
  s.send("current");
  await batch8Prompt(s, "current");
  s.send(killWord);
  await batch8Prompt(s, "");
  for (const prompt of ["third", "second", "first"]) {
    s.send(up);
    await batch8Prompt(s, prompt);
  }
  s.send(undo);
  await batch8Prompt(s, "");
  s.send(undo);
  await batch8Prompt(s, "current");
  await batch8Submit(s, "", "Restored reply");
  await batch8ExpectPrompts(f, "Restored reply", ["first", "second", "third", "current"]);
});

await batch9("autocomplete.backspacing-the-only-slash-dismisses-commands [#24960]", {}, async (s, f) => {
  s.send("/");
  await batch8Prompt(s, "/");
  await s.see("╭─ commands");
  s.send("\x7f");
  await batch8Prompt(s, "");
  await s.gone("╭─ commands");
  assert.equal(f.calls(), 0);
});

const batch10 = (name: string, opts: Options, test: (s: Screen, f: Fixture) => Promise<void>) =>
  run("batch10." + name, opts, f => withBatch6Pane(f, s => test(s, f)));

const jumpForward = "\x1d", jumpBackward = esc + jumpForward;
const jumpLine = "hello world", jumpLines = "abc\ndef\nghi";
// Pi 1.12.0 packages/tui/test/editor.test.ts
const batch10EditorCases: [string, ComposerStep[]][] = [
  ["jump-finds-first-occurrence-on-the-line [#24969]", [
    [jumpLine + lineStart, jumpLine, [0, 0]],
    [jumpForward + "o", jumpLine, [0, 4]],
  ]],
  ["jump-skips-the-occurrence-at-the-cursor [#24970]", [
    [jumpLine + lineStart + right.repeat(4), jumpLine, [0, 4]],
    [jumpForward + "o", jumpLine, [0, 7]],
  ]],
  ["jump-crosses-lines-forward [#24971]", [
    [paste(jumpLines) + up.repeat(2) + lineStart, jumpLines, [0, 0]],
    [jumpForward + "g", jumpLines, [2, 0]],
  ]],
  ["backward-jump-finds-the-nearest-occurrence [#24972]", [
    [jumpLine, jumpLine, [0, 11]],
    [jumpBackward + "o", jumpLine, [0, 7]],
  ]],
  ["jump-crosses-lines-backward [#24973]", [
    [paste(jumpLines), jumpLines, [2, 3]],
    [jumpBackward + "a", jumpLines, [0, 0]],
  ]],
  // The inserted bar proves a no-match jump was processed and the cursor stayed put.
  ["forward-jump-with-no-match-keeps-the-cursor [#24974]", [
    [jumpLine + lineStart, jumpLine, [0, 0]],
    [jumpForward + "z" + "|", "|hello world", [0, 1]],
  ]],
  ["backward-jump-with-no-match-keeps-the-cursor [#24975]", [
    [jumpLine, jumpLine, [0, 11]],
    [jumpBackward + "z" + "|", "hello world|", [0, 12]],
  ]],
  ["jump-matches-case [#24976]", [
    ["Hello World" + lineStart, "Hello World", [0, 0]],
    [jumpForward + "h" + "|", "|Hello World", [0, 1]],
    ["\x7f" + jumpForward + "W", "Hello World", [0, 6]],
  ]],
  ["repeating-the-forward-jump-binding-cancels-it [#24977]", [
    [jumpLine + lineStart, jumpLine, [0, 0]],
    [jumpForward.repeat(2) + "o", "ohello world", [0, 1]],
  ]],
  ["escape-cancels-a-pending-jump [#24978]", [
    [jumpLine + lineStart, jumpLine, [0, 0]],
    [jumpForward + csi + "27u" + "o", "ohello world", [0, 1]],
  ]],
  ["repeating-the-backward-jump-binding-cancels-it [#24979]", [
    [jumpLine, jumpLine, [0, 11]],
    [jumpBackward.repeat(2) + "o", "hello worldo", [0, 12]],
  ]],
  ["jump-finds-punctuation [#24980]", [
    ["foo(bar) = baz;" + lineStart, "foo(bar) = baz;", [0, 0]],
    [jumpForward + "(", "foo(bar) = baz;", [0, 3]],
    [jumpForward + "=", "foo(bar) = baz;", [0, 9]],
  ]],
  ["jump-on-an-empty-draft-consumes-the-target [#24981]", [
    [jumpForward + "x" + "|", "|", [0, 1]],
  ]],
  ["jump-starts-a-new-undo-unit [#24982]", [
    [jumpLine + lineStart + "x", "xhello world", [0, 1]],
    [jumpForward + "o" + "Y", "xhellYo world", [0, 6]],
    [undo, "xhello world", [0, 5]],
  ]],
  ["shifted-kitty-letter-inserts-text [#24844]", [
    [csi + "69;2u", "E", [0, 1]],
  ]],
  ["shifted-xterm-letter-inserts-text [#24845]", [
    [csi + "27;2;69~", "E", [0, 1]],
  ]],
  ["inserts-between-umlauts-after-left-arrow [#24849]", [
    ["äöü", "äöü", [0, 3]],
    [left.repeat(2) + "x", "äxöü", [0, 2]],
  ]],
  ["left-arrow-crosses-one-emoji-per-press [#24850]", [
    ["😀👍🎉", "😀👍🎉", [0, 6]],
    [left, "😀👍🎉", [0, 4]],
    [left + "x", "😀x👍🎉", [0, 3]],
  ]],
  ["undo-removes-spaces-one-at-a-time [#24912]", [
    ["hello  ", "hello  ", [0, 7]],
    [undo, "hello ", [0, 6]], [undo, "hello", [0, 5]], [undo, ""],
  ]],
  ["undo-restores-text-and-cursor-after-single-line-paste [#24921]", [
    [jumpLine + lineStart + right.repeat(5), jumpLine, [0, 5]],
    [paste("beep boop"), "hellobeep boop world", [0, 14]],
    [undo, jumpLine, [0, 5]], ["|", "hello| world", [0, 6]],
  ]],
  ["undo-restores-text-and-cursor-after-multiline-paste [#24924]", [
    [jumpLine + lineStart + right.repeat(5), jumpLine, [0, 5]],
    [paste("line1\nline2\nline3"), "helloline1\nline2\nline3 world", [2, 5]],
    [undo, jumpLine, [0, 5]], ["|", "hello| world", [0, 6]],
  ]],
];

for (const [name, steps] of batch10EditorCases) {
  await batch10("editor." + name, { turns: ["Draft received"] }, async (s, f) => {
    await expectComposer(s, "");
    for (const [keys, text, cursor] of steps) {
      s.send(keys);
      await expectComposer(s, text, cursor);
    }
    assert.equal(f.calls(), 0);
    const expected = steps.at(-1)![1];
    if (expected) {
      await batch8Submit(s, "", "Draft received");
      await expectBatch6Exchange(f, expected, "Draft received");
    }
  });
}

// Pi 1.12.0 packages/tui/test/autocomplete.test.ts
for (const [name, query, file] of [
  ["extension-in-attachment-query [#24755]", "@file.txt", "file.txt"],
  ["case-insensitive-attachment-query [#24758]", "@re", "README.md"],
]) {
  await run("batch10.autocomplete." + name, {
    files: ["project/" + file], turns: ["Unexpected submission"],
  }, async f => {
    // Keep generated agent state outside the workspace being searched.
    await withBatch6Pane({ ...f, root: join(f.root, "project") }, async s => {
      s.send(query);
      const pane = await s.see("→ @" + file);
      const rows = pane.split("\n").flatMap(row => {
        const match = row.match(/^ │ (?:→ |  )@(.+?) +│/);
        return match ? [match[1]] : [];
      });
      assert.deepEqual(rows, [file]);
      s.send("\t|");
      await expectComposer(s, "@" + file + " |");
      s.send(killStart);
      await expectComposer(s, "");
      assert.equal(f.calls(), 0);
    });
  });
}

for (const [name, query, file, files, cells] of [
  ["unprefixed-cjk-tab-completion [#24783]", "文档/说", "文档/说明.md", ["文档/说明.md"], 13],
  ["tab-keeps-the-relative-path-prefix [#24784]", "./up", "./update.sh", ["update.sh", "utils.ts"], 12],
] as const) {
  await batch10("autocomplete." + name, { files: [...files], turns: ["Unexpected submission"] }, async (s, f) => {
    s.send(query);
    await expectComposer(s, query);
    s.send("\t|");
    await expectComposer(s, file + "|", [0, cells]);
    s.send(killStart);
    await expectComposer(s, "");
    assert.equal(f.calls(), 0);
  });
}

const batch11 = (name: string, opts: Options, test: (s: Screen, f: Fixture) => Promise<void>) =>
  run("batch11." + name, opts, f => withBatch6Pane(f, s => test(s, f)));

// Pi 1.12.0 packages/tui/test/input.test.ts, through the model search field.
const batch11InputCases: [string, [keys: string, value: string, cell?: number][]][] = [
  ["kills-a-word-and-yanks-it-at-line-start [#25062]", [
    ["foo bar baz" + lineEnd + killWord, "foo bar ", 8], [lineStart + yank, "bazfoo bar ", 3],
  ]],
  ["kills-and-restores-the-prefix [#25065]", [
    ["hello world" + lineStart + right.repeat(6) + killStart, "world"], [yank, "hello world"],
  ]],
  ["kills-and-restores-the-whole-field [#25066]", [
    ["hello world" + lineStart + killEnd, ""], [yank, "hello world"],
  ]],
  ["cycles-through-three-kills-and-wraps [#25068]", [
    ["first" + killWord + "second" + killWord + "third" + killWord, ""],
    [yank, "third"], [yankPop, "second"], [yankPop, "first"], [yankPop, "third"],
  ]],
  ["ignores-yank-pop-without-a-yank [#25069]", [
    ["test" + killWord + "otherx", "otherx"], [yankPop + "|", "otherx|"], ["\x7f", "otherx"],
  ]],
  ["coalesces-three-consecutive-word-kills [#25071]", [
    ["one two three" + killWord.repeat(3), ""], [yank, "one two three"],
  ]],
  ["kills-forward-at-unicode-word-boundaries [#25078]", [
    ["你好世界。你好，世界" + lineStart, "你好世界。你好，世界", 0],
    ...["世界。你好，世界", "。你好，世界", "你好，世界", "，世界", "世界", ""]
      .map((value): [string, string, number] => [killNext, value, 0]),
  ]],
  ["yanks-into-the-middle-of-the-field [#25079]", [
    ["word" + killWord + "hello world" + lineStart + right.repeat(6), "hello world", 6],
    [yank, "hello wordworld", 10],
  ]],
  ["yank-pop-replaces-the-middle-span [#25080]", [
    ["FIRST" + killWord + "SECOND" + killWord + "hello world" + lineStart + right.repeat(6), "hello world", 6],
    [yank, "hello SECONDworld"], [yankPop, "hello FIRSTworld"],
  ]],
  ["undo-groups-typed-word-characters [#25082]", [
    ["hello world", "hello world"], [undo, "hello"], [undo, ""],
  ]],
  ["undo-removes-spaces-one-at-a-time [#25083]", [
    ["hello  ", "hello  ", 7], [undo, "hello ", 6], [undo, "hello", 5], [undo, ""],
  ]],
  ["undo-removes-a-whole-bracketed-paste [#25090]", [
    ["hello world" + lineStart + right.repeat(5), "hello world", 5],
    [paste("beep boop"), "hellobeep boop world", 14], [undo, "hello world", 5],
  ]],
  ["decodes-shifted-printable-input [#25093]", [
    [csi + "27;2;69~" + csi + "27;2;34~" + csi + "27;2;58~" + csi + "97:65;2u" +
      csi + "98u" + csi + "27;5;69~", 'E":Ab', 5],
  ]],
  ["deletes-with-shifted-backspace-and-delete [#25094]", [
    ["abcdef" + csi + "27;2;127~" + csi + "127;2u", "abcd"],
    [csi + "H" + csi + "3;2~", "bcd"],
  ]],
];

for (const [name, steps] of batch11InputCases) {
  await batch11("model-search." + name, { keys: { "app.models.save": ["ctrl+s"] } }, async (s, f) => {
    await openMenu(s, "/model", "Model Selector");
    await s.see("Type to filter models...");
    for (const [keys, value, cell] of steps) {
      s.send(keys);
      await until(() => {
        const pane = s.read(), rows = pane.split("\n");
        const field = rows[rows.findIndex(row => row.includes("Model Selector")) + 2];
        if (field?.startsWith("  > ") && field.slice(4).trimEnd() === (value.trimEnd() || "Type to filter models...") &&
            (cell === undefined || s.cursorColumn() === 4 + cell)) return "search field matched";
        return "waiting for search value " + JSON.stringify(value) + "\n" + pane;
      }, "search field matched");
    }
    s.send(esc);
    await s.gone("Model Selector");
    assert.equal(f.calls(), 0);
  });
}

for (const [name, initial, steps] of [
  ["rename-submits-a-trailing-backslash [#25052]", "seed", [[killStart + "hello\\", "hello\\"]]],
  ["rename-cursor-starts-after-the-prefilled-value [#25054]", "son", [["net", "sonnet"], ["\x7f", "sonne"]]],
] as const) {
  await batch11("input." + name, {
    sessions: true, sessionNames: { orchid: initial },
  }, async (s, f) => {
    await openMenu(s, "/resume", "Resume Session");
    await s.see("→ " + initial);
    s.send("\x12");
    await s.see("Rename: " + initial);
    for (const [keys, name] of steps) {
      s.send(keys);
      await until(() => s.read().split("\n").some(row => row.trim() === "Rename: " + name)
        ? "rename field matched" : s.read(), "rename field matched");
    }
    const expected = steps.at(-1)![1];
    s.send("\r");
    const path = join(f.sessions, "orchid.jsonl");
    await jsonlRows(path, rows => rows.some(row => row.type === "session_info" && row.name === expected));
    await s.see("Resume Session");
    s.send(esc);
    await s.gone("Resume Session");
    assert.equal(f.calls(), 0);
  });
}

// Pi 1.12.0 packages/tui/test/word-navigation.test.ts.
for (const [name, draft, key, cells] of [
  ["backward-across-a-colon [#25845]", "foo:bar", wordLeft, [4, 3, 0]],
  ["backward-across-path-separators [#25846]", "path/to/file", wordLeft, [8, 7, 5, 4, 0]],
  ["backward-at-the-first-cell [#25850]", "hello", wordLeft, [0]],
  ["forward-across-two-words [#25851]", "hello world", wordRight, [5, 11]],
  ["forward-across-a-colon [#25853]", "foo:bar", wordRight, [3, 4, 7]],
  ["forward-across-path-separators [#25854]", "path/to/file", wordRight, [4, 5, 7, 8, 12]],
  ["forward-across-a-run-of-punctuation [#25857]", "foo...bar", wordRight, [3, 6, 9]],
  ["forward-at-the-last-cell [#25858]", "hello", wordRight, [5]],
] as const) {
  await batch11("word-navigation." + name, {}, async (s, f) => {
    const atBoundary = cells.length === 1;
    const startCell = atBoundary ? cells[0] : key === wordRight ? 0 : draft.length;
    s.send(draft + (startCell === 0 ? lineStart : ""));
    await expectComposer(s, draft, [0, startCell]);
    let previous = startCell;
    for (const cell of cells) {
      if (cell === previous) {
        // A following insertion makes reaching the same cursor position observable.
        s.send(key + "|");
        await expectComposer(s, draft.slice(0, cell) + "|" + draft.slice(cell), [0, cell + 1]);
      } else {
        s.send(key);
        await expectComposer(s, draft, [0, cell]);
      }
      previous = cell;
    }
    assert.equal(f.calls(), 0);
    s.send("\x03");
    await expectComposer(s, "");
  });
}

// Pi 1.12.0 packages/tui/test/keys.test.ts. Map each expected key to a
// cursor action so accepted and rejected sequences are visible in the draft.
const modifyKey = (code: number, modifier: number) => csi + "27;" + modifier + ";" + code + "~";
for (const [name, binding, sequence, kitty] of [
  ["kitty-cyrillic-control-d [#25103]", "ctrl+d", csi + "1074::100;5u", true],
  ["kitty-shifted-key-field [#25111]", "shift+c", csi + "99:67:99;2u", true],
  ["kitty-shifted-base-and-repeat-fields [#25113]", "ctrl+shift+c", csi + "1089:1057:99;6:2u", true],
  ["kitty-symbol-beats-base-layout [#25115]", "ctrl+/", csi + "47::91;5u", true],
  ["xterm-control-c [#25118]", "ctrl+c", modifyKey(99, 5), false],
  ["xterm-control-d [#25119]", "ctrl+d", modifyKey(100, 5), false],
  ["xterm-escape [#25124]", "escape", modifyKey(27, 1), false],
  ["csi-u-control-alt-with-kitty-inactive [#25129]", "ctrl+alt+h", csi + "104;7u", false],
  ["xterm-control-alt-letter [#25130]", "ctrl+alt+h", modifyKey(104, 7), false],
] as const) {
  await batch11("keys." + name, {
    keys: {
      "tui.editor.cursorLeft": [binding],
      "tui.editor.cursorLineEnd": ["end", "ctrl+["],
      "app.clear": ["ctrl+u"],
      "app.interrupt": ["ctrl+g"],
      "app.exit": binding === "ctrl+d" ? ["ctrl+q"] : ["ctrl+d"],
    },
  }, async (s, f) => {
    s.send((kitty ? csi + "?1u" : csi + "?0u") + "abcd" + lineStart + right.repeat(2));
    await expectComposer(s, "abcd", [0, 2]);
    s.send(sequence + "|");
    await expectComposer(s, "a|bcd", [0, 2]);
    s.send(killStart);
    await expectComposer(s, "");
    assert.equal(f.calls(), 0);
    if (binding === "ctrl+d") s.send("/quit\r");
  });
}

// Pi 1.12.0 packages/tui/test/autocomplete.test.ts. Keep search fixtures
// in their own working directory so generated agent files cannot match.
type Batch11PathCase = {
  name: string;
  files?: string[];
  dirs?: string[];
  links?: [target: string, name: string][];
  queries: [query: string, labels: string[]][];
  ordered?: boolean;
  allowExtra?: boolean;
  forbiddenPrefix?: string;
};
const batch11PathCases: Batch11PathCase[] = [
  { name: "empty-attachment-query-lists-files-and-folders [#24747]", files: ["README.md"], dirs: ["src"],
    queries: [["@", ["@README.md", "@src/"]]] },
  { name: "regex-metacharacters-are-literal [#24756]", files: ["pages/[id].tsx", "pages/index.tsx", "pages/(group).ts"],
    queries: [["@pages/[", ["@pages/[id].tsx"]], ["@pages/(", ["@pages/(group).ts"]], ["@[id", ["@pages/[id].tsx"]]] },
  { name: "directories-rank-before-files [#24759]", dirs: ["src"], files: ["src.txt"], ordered: true,
    queries: [["@src", ["@src/", "@src.txt"]]] },
  { name: "nested-file-result-keeps-its-directory [#24760]", files: ["src/index.ts"],
    queries: [["@index", ["@src/index.ts"]]] },
  { name: "hidden-paths-are-found-but-dot-git-is-excluded [#24767]", dirs: [".git"],
    files: [".pi/config.json", ".github/workflows/ci.yml", ".git/config"], allowExtra: true, forbiddenPrefix: "@.git/",
    queries: [["@", ["@.pi/", "@.github/"]]] },
  { name: "fuzzy-search-descends-into-symlinked-directories [#24768]",
    files: ["dir/some_file.txt", "../outside/some_file.txt"], links: [["../outside", "symlinked_dir"]],
    queries: [["@some", ["@dir/some_file.txt", "@symlinked_dir/some_file.txt"]]] },
  { name: "symlinked-directory-matches-by-name [#24769]",
    files: ["../outside/nested/file.txt"], links: [["../outside", "symlinked_dir"]], allowExtra: true,
    queries: [["@symlinked", ["@symlinked_dir/"]]] },
  { name: "symlinked-file-matches-by-name [#24770]", files: ["original.txt"], links: [["original.txt", "link.txt"]],
    queries: [["@link", ["@link.txt"]]] },
  { name: "attachment-results-retain-cjk-and-inner-at-sign [#24752]", files: ["文档/说明.md", "文档@备份/说明.md"],
    queries: ["", "查看，"].flatMap(before => ["文档", "文档@备份"].map((dir): [string, string[]] =>
      [before + "@" + dir + "/说", ["@" + dir + "/说明.md"]])) },
];

function batch11MenuRows(pane: string) {
  return pane.split("\n").flatMap(row => {
    const match = row.match(/^ │ (?:→ |  )(.+?) *│$/);
    return match ? [match[1]] : [];
  });
}

for (const probe of batch11PathCases) {
  await run("batch11.autocomplete." + probe.name, {}, async f => {
    const project = join(f.root, "project");
    mkdirSync(project);
    for (const dir of probe.dirs ?? []) mkdirSync(join(project, dir), { recursive: true });
    for (const file of probe.files ?? []) {
      const path = join(project, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "path fixture");
    }
    for (const [target, name] of probe.links ?? []) symlinkSync(target, join(project, name));
    await withBatch6Pane({ ...f, cmd: ["env", "--chdir=" + project, ...f.cmd] }, async s => {
      for (const [query, items] of probe.queries) {
        s.send(query);
        await expectComposer(s, query);
        const pane = await until(() => {
          const pane = s.read(), actual = batch11MenuRows(pane);
          const matches = probe.ordered ? JSON.stringify(actual) === JSON.stringify(items) :
            items.every(item => actual.includes(item)) && (probe.allowExtra || actual.length === items.length);
          return matches ? "menu matched\n" + pane : "expected " + JSON.stringify(items) + "\n" + pane;
        }, "menu matched");
        const forbidden = probe.forbiddenPrefix;
        if (forbidden) {
          assert(!batch11MenuRows(pane).some(item => item === forbidden.slice(0, -1) || item.startsWith(forbidden)), pane);
        }
        s.send("\x03");
        await expectComposer(s, "");
      }
      assert.equal(f.calls(), 0);
    });
  });
}

for (const [name, files, completions] of [
  ["tab-after-opening-wrappers [#24780]", ["src/main.ts"],
    ["(", "[", "{", "<", "`", "((", "(`"].flatMap(wrapper => ["", "./"].map(prefix => [
      "see " + wrapper + prefix + "src/ma", "see " + wrapper + prefix + "src/main.ts",
    ]))],
  ["tab-after-wrapper-before-quoted-path [#24781]", ["my dir/main.ts"],
    [['see ("my dir/ma', 'see ("my dir/main.ts"']]],
  ["tab-keeps-paired-wrappers-in-path [#24782]", ["[slug]/page.tsx", "(group)/layout.tsx"],
    [["see [slug]/pa", "see [slug]/page.tsx"], ["see (group)/la", "see (group)/layout.tsx"],
      ["see ./[slug]/pa", "see ./[slug]/page.tsx"]]],
  ["tab-preserves-dot-slash-on-directories [#24785]", ["src/index.ts"], [["./sr", "./src/"]]],
] as const) {
  await batch11("autocomplete." + name, { files: [...files] }, async (s, f) => {
    for (const [query, result] of completions) {
      s.send(query);
      await expectComposer(s, query);
      s.send("\t|");
      await expectComposer(s, result + "|");
      s.send("\x03");
      await expectComposer(s, "");
    }
    assert.equal(f.calls(), 0);
  });
}

await batch11("autocomplete.pasted-token-does-not-open-completion [#24922]", { files: ["probe-path.txt"] }, async (s, f) => {
  s.send(paste("@probe"));
  await expectComposer(s, "@probe");
  await Bun.sleep(autocompleteObservationMs);
  assert.deepEqual(batch11MenuRows(s.read()), []);
  s.send("\x03");
  await expectComposer(s, "");
  s.send("@probe");
  await s.see("→ @probe-path.txt");
  s.send("\x03");
  await expectComposer(s, "");
  assert.equal(f.calls(), 0);
});

// Pi 1.12.0 packages/tui/test/markdown.test.ts. Compare transcript cells
// after the assistant turn completes, keeping indentation and blank rows.
const batch11MarkdownCases: [string, [source: string, expected: string[]][]][] = [
  ["simple-nesting [#25219]", [[
    "- Item 1\n  - Nested 1.1\n  - Nested 1.2\n- Item 2",
    ["- Item 1", "    - Nested 1.1", "    - Nested 1.2", "- Item 2"],
  ]]],
  ["mixed-nesting [#25224]", [[
    "1. Ordered item\n   - Unordered nested\n   - Another nested\n2. Second ordered\n   - More nested",
    ["1. Ordered item", "    - Unordered nested", "    - Another nested", "2. Second ordered", "    - More nested"],
  ]]],
  ["loose-list-keeps-paragraph-spacing [#25225]", [[
    "1. Lorem ipsum dolor sit amet.\n\n   Ut enim ad minim veniam.\n\n" +
      "2. Duis aute irure dolor.\n\n   Excepteur sint occaecat cupidatat.\n\n3. Beep boop",
    ["1. Lorem ipsum dolor sit amet.", "", "   Ut enim ad minim veniam.", "", "2. Duis aute irure dolor.",
      "", "   Excepteur sint occaecat cupidatat.", "", "3. Beep boop"],
  ]]],
  ["task-list-markers [#25226]", [["- [ ] beep\n- [x] boop", ["- [ ] beep", "- [x] boop"]]]],
  ["spaces-paragraphs-around-fences [#25280]", [
    ...["\n", "\n\n"].map((sep): [string, string[]] => [
      ["hello this is text", "```\ncode block\n```", "more text"].join(sep),
      ["hello this is text", "", "```", "  code block", "```", "", "more text"],
    ]),
  ]],
  ["one-blank-row-after-heading [#25284]", [["# Hello\n\nThis is a paragraph", ["Hello", "", "This is a paragraph"]]]],
  ["preserves-currency-and-shell-variables [#25258]", [
    ["Costs $5 and $10 or $8k–$12k; use `$x$`, $HOME, and ${PATH}.", ["Costs $5 and $10 or $8k–$12k; use $x$, $HOME, and ${PATH}."]],
    ["Paths: $HOME/$USER and $XDG_CONFIG_HOME/$APP_CONFIG", ["Paths: $HOME/$USER and $XDG_CONFIG_HOME/$APP_CONFIG"]],
  ]],
  ["unclosed-currency-keeps-following-markdown [#25259]", [
    ["Costs +$50 for **this** option.", ["Costs +$50 for this option."]],
    ["**A:** costs +$50 (once).\n**B:** next.", ["A: costs +$50 (once).", "B: next."]],
    ["**A:** costs $x + y\n**B:** next.", ["A: costs $x + y", "B: next."]],
  ]],
  ["keeps-unsupported-and-incomplete-math-literal [#25260]", [
    ["Unknown $x + \\unknown{y}$ after", ["Unknown $x + \\unknown{y}$ after"]],
    ["Streaming $\\mathbb{C}^3", ["Streaming $\\mathbb{C}^3"]],
  ]],
  ["shows-html-like-tags-in-prose [#25320]", [[
    "This is text with <thinking>hidden content</thinking> that should be visible",
    ["This is text with <thinking>hidden content</thinking> that should be visible"],
  ]]],
  ["shows-html-in-code-blocks [#25321]", [[
    "```html\n<div>Some HTML</div>\n```", ["```html", "  <div>Some HTML</div>", "```"],
  ]]],
  ["preserves-text-next-to-html-comments [#25326]", [
    ["with <tag> markers", ["with <tag> markers"]],
    ["<!-- c --> trailing text", ["trailing text"]],
    ["<div>\n<!-- c -->a</div>", ["<div>", "a</div>"]],
  ]],
];

for (const [name, examples] of batch11MarkdownCases) {
  const sampleStart = (index: number) => "Rendering sample " + (index + 1);
  const sampleEnd = (index: number) => "Finished sample " + (index + 1);
  await batch11("markdown." + name, {
    turns: examples.map(([source], index) => [sampleStart(index), source, sampleEnd(index)].join("\n\n")),
  }, async (s, f) => {
    for (const [index, [, expected]] of examples.entries()) {
      await batch8Submit(s, "Render sample " + (index + 1), sampleEnd(index));
      const pane = s.read(), lines = pane.split("\n");
      const first = lines.findIndex(line => line.trim() === sampleStart(index));
      const last = lines.findIndex(line => line.trim() === sampleEnd(index));
      assert(first >= 0 && last > first, pane);
      const gutter = lines[first].indexOf(sampleStart(index));
      assert.deepEqual(lines.slice(first + 1, last)
        .map(line => line.slice(gutter).trimEnd()), ["", ...expected, ""], pane);
    }
    assert.equal(f.calls(), examples.length);
  });
}

// Pi 1.12.0 packages/tui/test/editor.test.ts. Populate history through
// submitted turns and assert both the recalled text and cursor positions.
const batch11HistoryCases: [string, string[], ComposerStep[]][] = [
  ["up-moves-to-start-before-browsing [#24823]", ["prompt"], [
    ["draft" + left.repeat(2), "draft", [0, 3]], [up, "draft", [0, 0]],
    [up, "prompt"], [down, "draft", [0, 0]],
  ]],
  ["consecutive-duplicates-use-one-history-slot [#24828]", ["older", "same", "same", "same"], [
    [up, "same"], [up, "older"],
  ]],
  ["non-consecutive-duplicate-moves-to-most-recent [#24829]", ["first", "second", "first"], [
    [up, "first"], [up, "second"], [up + "!", "!second"],
  ]],
  ["up-moves-within-a-multiline-draft [#24831]", ["history item"], [
    [paste("line1\nline2"), "line1\nline2", [1, 5]], [up + "X", "line1X\nline2", [0, 6]],
  ]],
  ["up-recalls-a-multiline-entry-at-its-start [#24833]", ["older entry", "line1\nline2\nline3"], [
    [up, "line1\nline2\nline3", [0, 0]], [up, "older entry", [0, 0]],
  ]],
  ["down-recalls-a-multiline-entry-at-its-end [#24834]", ["older entry", "line1\nline2\nline3", "newer entry"], [
    [up.repeat(3), "older entry", [0, 0]], [down, "line1\nline2\nline3", [2, 5]], [down, "newer entry"],
  ]],
  ["opposite-arrows-move-inside-a-recalled-entry [#24835]", ["line1\nline2\nline3"], [
    [up, "line1\nline2\nline3", [0, 0]], [down, "line1\nline2\nline3", [1, 0]],
    [up, "line1\nline2\nline3", [0, 0]],
  ]],
];

for (const [name, history, steps] of batch11HistoryCases) {
  const replies = history.map((_, i) => "Recorded prompt " + (i + 1));
  await batch11("history." + name, { turns: replies }, async (s, f) => {
    for (const [index, prompt] of history.entries()) {
      await batch8Submit(s, paste(prompt), replies[index]);
    }
    for (const [keys, text, cursor] of steps) {
      s.send(keys);
      await expectComposer(s, text, cursor);
    }
    await batch8ExpectPrompts(f, replies.at(-1)!, history);
    assert.equal(f.calls(), history.length);
    s.send("\x03");
    await expectComposer(s, "");
  });
}

const batch11Paste = Array(20).fill("line").join("\n");
const batch11Marker = "[paste #1 +20 lines]";
for (const [name, steps] of [
  ["large-paste-collapses-to-a-marker [#25002]", [[paste(batch11Paste), batch11Marker, [0, batch11Marker.length]]]],
  ["word-movement-crosses-a-whole-marker [#25007]", [
    ["X " + paste(batch11Paste) + " Y" + lineStart, "X " + batch11Marker + " Y", [0, 0]],
    [wordRight, "X " + batch11Marker + " Y", [0, 1]],
    [wordRight, "X " + batch11Marker + " Y", [0, 2 + batch11Marker.length]],
  ]],
  ["undo-restores-a-deleted-marker [#25008]", [
    ["A" + paste(batch11Paste) + "B" + lineStart + right.repeat(2), "A" + batch11Marker + "B", [0, 1 + batch11Marker.length]],
    ["\x7f", "AB", [0, 1]], [undo, "A" + batch11Marker + "B"],
  ]],
] satisfies [string, ComposerStep[]][]) {
  await batch11("editor." + name, {}, async (s, f) => {
    for (const [keys, text, cursor] of steps) {
      s.send(keys);
      await expectComposer(s, text, cursor);
    }
    assert.equal(f.calls(), 0);
    s.send("\x03");
    await expectComposer(s, "");
  });
}

await batch11("editor.expands-large-pastes-with-dollar-tokens-literally [#25019]", { turns: ["Literal paste received"] }, async (s, f) => {
  const source = Array.from({ length: 10 }, (_, i) => "line " + (i + 1)).concat("tokens $1 $2 $& $$ $` $' end").join("\n");
  s.send(paste(source));
  await expectComposer(s, "[paste #1 +11 lines]");
  await batch8Submit(s, "", "Literal paste received");
  await expectBatch6Exchange(f, source, "Literal paste received");
});

assert(passed + failed > 0, "filter matched no tests");
console.log("[e2e-mito-tui-pty] " + passed + " passed, " + failed + " failed, 0 skipped (" + (passed + failed) + " total)");
if (failed) process.exitCode = 1;
