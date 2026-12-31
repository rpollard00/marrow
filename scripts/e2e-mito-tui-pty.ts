#!/usr/bin/env bun
// MITO_BIN=/absolute/path/to/mito bun scripts/e2e-mito-tui-pty.ts
// Keep the original suite as an independent, mandatory gate. These additional
// probes use tmux's terminal emulator for cell assertions and Bun's Linux PTY
// for raw protocol assertions that a multiplexer would otherwise intercept.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

type Turn = string | { name: string, args: Record<string, unknown> };
type Options = {
  env?: Record<string, string>;
  theme?: string;
  mermaid?: string;
  turns?: Turn[];
  sessions?: boolean;
  widgets?: boolean;
  resumeAlias?: boolean;
  clipboard?: Record<string, string>;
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
    XDG_RUNTIME_DIR: root, TERM: "xterm-256color", LANG: "C.UTF-8", PI_OFFLINE: "1", ...opts.env,
  };
  const cmd = [bin, "--provider", "local", "--model", "probe", "--no-approve", "--session-dir", sessions];
  writeFileSync(join(agent, "settings.json"), JSON.stringify({
    quietStartup: false, theme: opts.theme ?? "dark", markdown: { mermaid: opts.mermaid ?? "streaming" },
  }));
  writeFileSync(join(root, "sample.txt"), "TOP-SECRET-ROW\ntwo\nthree\nfour\nfive\nsix\nEND-OF-FILE\n");
  for (const [name, body] of Object.entries(opts.clipboard ?? {})) {
    writeFileSync(join(root, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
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
        { type: "session_info", id: "bcd23456", parentId: "abc12345", timestamp, name: id },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
    }
  }
  if (opts.resumeAlias) {
    const alias = join(root, "alias");
    symlinkSync(sessions, alias);
    cmd.push("--session", join(alias, "iris.jsonl"));
  }
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      const turn = opts.turns?.[calls++] ?? "Turn complete";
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
    models: [{ id: "probe", name: "Probe", input: ["text", "image"], contextWindow: 128000, maxTokens: 4096 }],
  } } }));
  return { root, sessions, env, cmd, calls: () => calls, stop: () => server.stop(true) };
}

type Fixture = ReturnType<typeof fixture>;
async function run(name: string, opts: Options, fn: (f: Fixture) => Promise<void>) {
  if (filter && !name.includes(filter)) return;
  const root = mkdtempSync(join(tmpdir(), "mtui-"));
  try {
    const f = fixture(root, opts);
    try { await fn(f); } finally { f.stop(); }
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
    row: (text: string) => {
      const row = read().split("\n").findIndex(line => line.includes(text));
      assert(row >= 0, "missing row " + text);
      return row + 1;
    },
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

const direct = (name: string, opts: Options, fn: (p: {
  raw: () => string, send: (text: string) => void, see: (text: string) => Promise<string>,
  quit: () => Promise<void>,
}) => Promise<void>) => run(name, opts, async f => {
  let raw = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(f.cmd, {
    cwd: f.root, env: f.env,
    terminal: { cols: 100, rows: 32, data(_, data) { raw += decoder.decode(data, { stream: true }); } },
  });
  const term = proc.terminal!;
  const see = (text: string) => until(() => raw, text);
  try {
    await see("local/probe");
    await fn({ raw: () => raw, send: text => term.write(text), see, quit: async () => {
      term.write("/quit\r");
      await see(csi + "?1049l");
      assert.equal(await proc.exited, 0);
    } });
  } finally {
    if (proc.exitCode === null) proc.kill(9);
    await proc.exited;
    term.close();
  }
});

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

assert(passed + failed > 0, "filter matched no tests");
console.log("[e2e-mito-tui-pty] " + passed + " passed, " + failed + " failed, 0 skipped (" + (passed + failed) + " total)");
if (failed) process.exitCode = 1;
