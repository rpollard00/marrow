#!/usr/bin/env bun
// Build the shipping bundle with scripts/build-roam-web.sh. In bloodpie-demo:latest,
// with Bun on PATH, build and run the smoke suite with:
//
//   umask 0002
//   mkdir -p build/roam-e2e-bin
//   ./scripts/compile-shaders.sh
//   blood build pkg/ribod --release -o build/roam-e2e-bin/ribod
//   blood build pkg/ribo --release -o build/roam-e2e-bin/ribo
//   VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json dbus-run-session -- bun run scripts/e2e-roam-real-bundle.ts
//
// RIBO_BIN, RIBOD_BIN and PI_ROAM_WEB_DIR accept paths to release outputs.
import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join, resolve } from "node:path";
import { dlopen, type Pointer } from "bun:ffi";
import { inflateRawSync } from "node:zlib";

const repo = resolve(import.meta.dir, "..");
const waitMs = 12_000;

async function within<T>(promise: Promise<T>, label: string, ms = waitMs): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + waitMs;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(60);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

class Process {
  readonly child: ChildProcess;
  readonly exited: Promise<string>;
  stdout = "";
  stderr = "";
  status?: string;

  constructor(readonly label: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string, input?: Uint8Array) {
    this.child = spawn(argv[0], argv.slice(1), { env, cwd, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    this.child.stdout!.on("data", chunk => { this.stdout += chunk; });
    this.child.stderr!.on("data", chunk => { this.stderr += chunk; });
    this.exited = new Promise(done => {
      this.child.once("error", error => { this.status = String(error); done(this.status); });
      this.child.once("close", (code, signal) => { this.status = String(code ?? signal); done(this.status); });
    });
    if (input) {
      this.child.stdin!.on("error", error => { this.stderr += String(error); });
      this.child.stdin!.end(input);
    }
  }

  async stop() {
    if (this.status === undefined) {
      this.child.kill("SIGTERM");
      try {
        await within(this.exited, `${this.label} shutdown`, 2_000);
      } catch {
        this.child.kill("SIGKILL");
      }
    }
    await this.exited;
  }

  assertAlive() {
    equal(this.status, undefined, `${this.label} exited (${this.status}): ${this.stderr}`);
  }
}

async function loopbackPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((done, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", done);
  });
  const address = listener.address();
  ok(address && typeof address !== "string");
  await new Promise<void>((done, reject) => listener.close(error => error ? reject(error) : done()));
  return address.port;
}

type Contract = readonly [name: string, version: number, fingerprint: string];
const workspace: Contract = ["pi.things.workspace", 1, "b5e0f084cdba4c33"];
const signIns: Contract = ["pi.sign-in.mine", 1, "cdbbfa5fdff15ae8"];
const credentials: Contract = ["pi.auth.credential-sign-in", 1, "73a4c450dd73b4a3"];
const openai: Contract = ["pi.providers.openai", 2, "7ba511a07f47d735"];
const conversation: Contract = ["pi.sessions.agent-conversation", 1, "a8c118a26774e39b"];

// Wire v6 framing, as in e2e-ribo-chord.ts. The only routed hold here uses
// AgentConversation.hostAddress and its session address from the pinned bundle.
const wire = {
  hello: 0, hold: 1, release: 2, call: 3, bound: 5, state: 6, failed: 7,
  result: 8, error: 9, retry: 11, ack: 13, ping: 15, pong: 16,
};

function uint(value: number): Buffer {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push(value % 128 + 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function utf8(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint(bytes.length), bytes]);
}

function jsonPart(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value));
  return Buffer.concat([uint(bytes.length * 2), bytes]);
}

class Reader {
  private offset = 0;

  constructor(private readonly bytes: Buffer) {}

  raw(size: number): Buffer {
    ok(size <= this.bytes.length - this.offset, "Truncated Wire v6 frame");
    const start = this.offset;
    this.offset += size;
    return this.bytes.subarray(start, this.offset);
  }

  uint(): number {
    let value = 0;
    for (let index = 0; index < 8; index++) {
      const byte = this.raw(1)[0];
      value += (byte & 127) * 128 ** index;
      ok(Number.isSafeInteger(value), "Invalid Wire v6 varint");
      if (byte < 128) return value;
    }
    throw new Error("Unterminated Wire v6 varint");
  }

  text(): string { return this.raw(this.uint()).toString(); }

  json(): unknown {
    const tag = this.uint();
    const raw = this.raw(Math.floor(tag / 2));
    return JSON.parse((tag % 2 ? inflateRawSync(raw) : raw).toString());
  }
}

async function openSocket(url: string, protocols?: string[], headers?: Record<string, string>): Promise<WebSocket> {
  const socket = new WebSocket(url, { protocols, headers } as unknown as string[]);
  try {
    await within(new Promise<void>((done, reject) => {
      socket.addEventListener("open", () => done(), { once: true });
      socket.addEventListener("error", () => reject(new Error(`WebSocket upgrade failed at ${new URL(url).pathname}`)), { once: true });
    }), "WebSocket upgrade");
  } catch (error) {
    socket.close();
    throw error;
  }
  return socket;
}

type Bound = { id: number; members: Map<number, unknown> };

class Chord {
  private nextHold = 0;
  private nextCall = 0;
  private frames: Reader[] = [];
  private received = Promise.withResolvers<void>();
  private closed?: string;

  private constructor(private readonly socket: WebSocket) {
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", ({ data }) => {
      this.frames.push(new Reader(Buffer.from(data as ArrayBuffer)));
      this.received.resolve();
      this.received = Promise.withResolvers<void>();
    });
    socket.addEventListener("close", ({ code, reason }) => {
      this.closed = `/chord closed (${code}) ${reason}`;
      this.received.resolve();
    });
  }

  static async connect(origin: string, token: string): Promise<Chord> {
    const socket = await openSocket(origin.replace(/^http/, "ws") + "/chord",
      ["pi-roam", `pi.token.${token}`], { Origin: origin });
    const peer = new Chord(socket);
    try {
      equal(socket.protocol, "pi-roam");
      peer.send(wire.hello, uint(6), Buffer.from(randomUUID().replaceAll("-", ""), "hex"), uint(16));
      await peer.reply("Wire v6 Hello", (kind, frame) => {
        if (kind !== wire.hello) return;
        equal(frame.uint(), 6);
        return true;
      });
      return peer;
    } catch (error) {
      peer.close();
      throw error;
    }
  }

  close() { this.socket.close(1000); }

  private send(kind: number, ...fields: Uint8Array[]) {
    this.socket.send(Buffer.concat([Buffer.of(kind), ...fields]));
  }

  private async reply<T>(label: string, accept: (kind: number, frame: Reader) => T | undefined): Promise<T> {
    const deadline = performance.now() + waitMs;
    while (performance.now() < deadline) {
      const frame = this.frames.shift();
      if (!frame) {
        ok(!this.closed, this.closed);
        await within(this.received.promise, label, deadline - performance.now());
        continue;
      }
      const kind = frame.uint();
      if (kind === wire.ping) this.send(wire.pong);
      if (kind === wire.bound || kind === wire.state) this.send(wire.ack);
      const value = accept(kind, frame);
      if (value !== undefined) return value;
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async hold(contract: Contract, params: object = {}, address = "server", route: object = {}): Promise<Bound> {
    const id = ++this.nextHold;
    const [name, version, fingerprint] = contract;
    this.send(wire.hold, uint(id), utf8(name), uint(version), Buffer.from(fingerprint, "hex"), jsonPart(params),
      utf8(address), utf8(JSON.stringify(route)), uint(0));
    return this.reply(`Bound for ${name} at ${address}`, (kind, frame) => {
      if (kind === wire.failed) {
        const hold = frame.uint();
        const cause = frame.uint();
        throw new Error(`${name} Hold at ${address} ${JSON.stringify(route)} failed (hold ${hold}, cause ${cause}): ${frame.text()}`);
      }
      if (kind === wire.retry) throw new Error(`${name} Hold at ${address} requested retry`);
      if (kind !== wire.bound) return;
      equal(frame.uint(), 1, `${name} bound batch size`);
      equal(frame.uint(), id, `${name} bound hold`);
      const grants = frame.uint();
      for (let index = 0; index < grants; index++) frame.uint();
      const count = frame.uint();
      const members = new Map<number, unknown>();
      for (let index = 0; index < count; index++) members.set(frame.uint(), frame.json());
      const flags = frame.uint();
      for (let index = 0; index < Math.floor(flags / 2); index++) {
        const member = frame.uint();
        throw new Error(`${name} bound with failed member ${member}: ${frame.text()}`);
      }
      return { id, members };
    });
  }

  release(hold: Bound) { this.send(wire.release, uint(hold.id)); }

  async call<T>(hold: Bound, method: number, label: string, body: unknown): Promise<T> {
    const id = ++this.nextCall;
    this.send(wire.call, uint(id), uint(hold.id), uint(method), uint(1), jsonPart(body));
    const { result } = await this.reply(label, (kind, frame) => {
      if (kind !== wire.result && kind !== wire.error) return;
      equal(frame.uint(), id, label);
      if (kind === wire.error) throw new Error(`${label}: ${frame.text()}`);
      return { result: frame.uint() & 1 ? frame.json() : undefined };
    });
    return result as T;
  }
}

async function http(url: string | URL, init?: RequestInit) {
  return fetch(url, { redirect: "manual", signal: AbortSignal.timeout(waitMs), ...init });
}

async function responseText(response: Response, status: number, label: string): Promise<string> {
  const text = await response.text();
  equal(response.status, status, `${label}: HTTP ${response.status} ${text.slice(0, 500)}`);
  return text;
}

// Inspect the shipping page through WPE's loopback GLib inspector.
// WebKit's GLib SocketConnection uses a length/flags header and a GVariant body.
const glib = dlopen("libglib-2.0.so.0", {
  g_variant_new_from_data: { args: ["cstring", "ptr", "usize", "bool", "ptr", "ptr"], returns: "ptr" },
  g_variant_get_child_value: { args: ["ptr", "usize"], returns: "ptr" },
  g_variant_n_children: { args: ["ptr"], returns: "usize" },
  g_variant_get_uint64: { args: ["ptr"], returns: "u64" },
  g_variant_get_string: { args: ["ptr", "ptr"], returns: "cstring" },
  g_variant_unref: { args: ["ptr"], returns: "void" },
}).symbols;

function variantChild<T>(variant: Pointer, index: number, read: (child: Pointer) => T): T {
  const child = glib.g_variant_get_child_value(variant, index);
  ok(child, "Missing inspector variant child");
  try {
    return read(child);
  } finally {
    glib.g_variant_unref(child);
  }
}

function webTarget(body: Buffer, origin: string): Buffer | undefined {
  const variant = glib.g_variant_new_from_data(Buffer.from("(ta(tsssb))\0"), body, body.length, false, null, null);
  ok(variant, "Missing inspector target list");
  try {
    const connection = variantChild(variant, 0, glib.g_variant_get_uint64);
    return variantChild(variant, 1, targets => {
      for (let index = 0; index < Number(glib.g_variant_n_children(targets)); index++) {
        const id = variantChild(targets, index, target => {
          const type = variantChild(target, 1, item => String(glib.g_variant_get_string(item, null)));
          const url = variantChild(target, 3, item => String(glib.g_variant_get_string(item, null)));
          if (type === "WebPage" && url.startsWith(origin + "/")) {
            return variantChild(target, 0, glib.g_variant_get_uint64);
          }
        });
        if (id !== undefined) {
          const ids = Buffer.alloc(16);
          ids.writeBigUInt64LE(BigInt(connection));
          ids.writeBigUInt64LE(BigInt(id), 8);
          return ids;
        }
      }
    });
  } finally {
    glib.g_variant_unref(variant);
  }
}

type InspectorMessage = {
  id?: number;
  method?: string;
  params?: Record<string, any>;
  result?: Record<string, any>;
  error?: { message: string };
};

class WebView {
  private readonly attached = Promise.withResolvers<void>();
  private readonly pending = new Map<number, (reply: InspectorMessage) => void>();
  private readonly socket;
  private nextId = 0;
  private ids?: Buffer;
  private target?: string;
  private buffered = Buffer.alloc(0);
  private fault?: Error;
  readonly events: InspectorMessage[] = [];

  constructor(port: number, origin: string) {
    this.socket = createConnection({ port, host: "127.0.0.1" });
    this.socket.on("connect", () => this.send("SetupInspectorClient", Buffer.of(0)));
    this.socket.on("error", error => { this.fault = error; });
    this.socket.on("data", (bytes: Buffer) => {
      try {
        this.buffered = Buffer.concat([this.buffered, bytes]);
        while (this.buffered.length >= 5) {
          const size = this.buffered.readUInt32BE();
          if (this.buffered.length < size + 5) break;
          const end = this.buffered.indexOf(0, 5);
          ok(end > 5 && end < size + 5, "Invalid WPE inspector message name");
          const event = this.buffered.toString("utf8", 5, end);
          const body = this.buffered.subarray(end + 1, size + 5);
          this.buffered = this.buffered.subarray(size + 5);
          if (event === "SetTargetList" && !this.ids) {
            this.ids = webTarget(body, origin);
            if (this.ids) this.send("Setup", this.ids);
          } else if (event === "SendMessageToFrontend" && this.ids?.equals(body.subarray(0, 16))) {
            const nul = body.indexOf(0, 16);
            ok(nul > 16, "Invalid WPE inspector JSON payload");
            this.dispatch(JSON.parse(body.toString("utf8", 16, nul)));
          }
        }
      } catch (error) {
        this.fault = error as Error;
      }
    });
  }

  close() { this.socket.destroy(); }

  private send(name: string, body: Buffer) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(Buffer.byteLength(name) + 1 + body.length);
    header[4] = 1;
    this.socket.write(Buffer.concat([header, Buffer.from(name + "\0"), body]));
  }

  private dispatch(message: InspectorMessage) {
    if (message.method === "Target.targetCreated" && message.params?.targetInfo.type === "page") {
      this.target = message.params.targetInfo.targetId;
      this.attached.resolve();
    } else if (message.method === "Target.dispatchMessageFromTarget") {
      this.dispatch(JSON.parse(message.params!.message));
    } else if (message.id !== undefined) {
      this.pending.get(message.id)?.(message);
    } else {
      this.events.push(message);
    }
  }

  async command(method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> {
    try {
      await within(this.attached.promise, "shipping page in WPE Remote Inspector");
      if (this.fault) throw this.fault;
      const id = ++this.nextId;
      const reply = Promise.withResolvers<InspectorMessage>();
      this.pending.set(id, reply.resolve);
      try {
        const message = JSON.stringify({ id, method, params });
        const outer = JSON.stringify({
          id: ++this.nextId, method: "Target.sendMessageToTarget", params: { targetId: this.target, message },
        });
        this.send("SendMessageToBackend", Buffer.concat([this.ids!, Buffer.from(outer + "\0")]));
        const received = await within(reply.promise, `WPE ${method}`);
        ok(!received.error, `WPE ${method}: ${received.error?.message}`);
        return received.result ?? {};
      } finally {
        this.pending.delete(id);
      }
    } catch (error) {
      throw this.fault ?? error;
    }
  }

  async evaluate<T>(expression: string, emulateUserGesture = false): Promise<T> {
    const reply = await this.command("Runtime.evaluate", { expression, returnByValue: true, emulateUserGesture });
    ok(!reply.wasThrown, `WPE evaluation threw: ${reply.result?.description}`);
    return reply.result.value as T;
  }

  async visible(selector: string): Promise<boolean> {
    return this.evaluate<boolean>(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      return !!node?.getClientRects().length;
    })()`);
  }

  async click(selector: string) {
    await this.until(selector, async () => await this.visible(selector) ? true : undefined);
    await this.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`, true);
  }

  async clickText(label: string) {
    await this.until(label, async () => this.evaluate<true | undefined>(`(() => {
      const control = [...document.querySelectorAll("button, a")].find(node =>
        node.getClientRects().length && node.textContent.trim() === ${JSON.stringify(label)});
      if (!control || control.matches(":disabled")) return;
      control.click();
      return true;
    })()`, true));
  }

  async until<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
    try {
      return await waitFor(label, read);
    } catch (error) {
      const ui = await this.evaluate<{ path: string; text: string }>(
        "({ path: location.pathname, text: document.body?.innerText?.slice(0, 950) })");
      throw new Error(`${error}; WPE at ${ui.path}: ${ui.text}`);
    }
  }
}

function localServices() {
  const exchanges: URLSearchParams[] = [];
  const prompts: string[] = [];
  const answer = "The local model answered the Roam smoke test.";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/token") {
        const form = new URLSearchParams(await request.text());
        exchanges.push(form);
        return Response.json({
          access_token: "roam-smoke-access", refresh_token: "roam-smoke-refresh", id_token: "roam-smoke-id",
          expires_in: 3600, scope: "chatgpt.tokens.use.direct",
        });
      }
      if (request.method === "POST" && path === "/v1/chat/completions") {
        prompts.push(await request.text());
        const chunk = (delta: object, finishReason: string | null) => ({
          id: "roam-smoke", object: "chat.completion.chunk", created: 1, model: "local",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });
        const events = [chunk({ role: "assistant" }, null), chunk({ content: answer }, null), chunk({}, "stop")];
        const sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("Unexpected mock request", { status: 404 });
    },
  });
  return { server, exchanges, prompts, answer };
}

async function connectable(port: number): Promise<true | undefined> {
  return new Promise(resolve => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(undefined); });
  });
}

async function main() {
  equal(process.umask(), 0o002, "Run under umask 0002");
  ok(process.env.DBUS_SESSION_BUS_ADDRESS, "Run under dbus-run-session");
  const ribo = resolve(process.env.RIBO_BIN ?? join(repo, "build/roam-e2e-bin/ribo"));
  const ribod = resolve(process.env.RIBOD_BIN ?? join(repo, "build/roam-e2e-bin/ribod"));
  const webDir = resolve(process.env.PI_ROAM_WEB_DIR ?? join(repo, "build/roam-web"));
  for (const binary of [ribo, ribod]) ok(existsSync(binary), `Missing release binary ${binary}`);
  const manifest = JSON.parse(readFileSync(join(webDir, "manifest.json"), "utf8")) as {
    set: { base: string; combined: string; plugins: { name: string }[] };
  };
  ok(manifest.set.plugins.some(plugin => plugin.name === "marrow-labs"), "Expected the shipping bundle manifest");
  const root = mkdtempSync("/tmp/roam-e2e-");
  const children: Process[] = [];
  const start = (label: string, args: string[], env: NodeJS.ProcessEnv, input?: Uint8Array) => {
    const child = new Process(label, args, env, root, input);
    children.push(child);
    return child;
  };
  const services = localServices();
  const openLog = join(root, "opened-url");
  const displaySocket = join(root, "run", "wayland-0");
  const dataDir = join(root, "data", "pi", "pis", "default");
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(root, "bin")}:${process.env.PATH}`,
    HOME: join(root, "home"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_RUNTIME_DIR: join(root, "run"),
    XDG_STATE_HOME: join(root, "state"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    PI_OFFLINE: "1",
    NO_COLOR: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: process.env.WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS,
    VK_DRIVER_FILES: process.env.VK_DRIVER_FILES,
    ROAM_E2E_OPEN_LOG: openLog,
    RIBOD_OAUTH_LOOPBACK_PORT: String(services.server.port),
  };
  let page: WebView | undefined;
  let peer: Chord | undefined;
  try {
    for (const key of ["HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
      "XDG_STATE_HOME", "PI_CODING_AGENT_DIR"]) mkdirSync(env[key]!, { mode: 0o700 });
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "xdg-open"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$ROAM_E2E_OPEN_LOG"\n', { mode: 0o755 });
    const daemon = start("ribod", [ribod, "start", "--dir", dataDir, "--home", env.HOME!, "--port", "0", "--web-dir", webDir], env);
    const cage = start("Cage", ["cage", "-d"], {
      ...env, WLR_BACKENDS: "headless", WLR_HEADLESS_OUTPUTS: "1", WLR_RENDERER: "pixman",
      WLR_LIBINPUT_NO_DEVICES: "1",
    });
    const portFile = join(dataDir, "port.json");
    const origin = await waitFor("ribod port.json", () => {
      daemon.assertAlive();
      if (existsSync(portFile)) return JSON.parse(readFileSync(portFile, "utf8")).origin as string;
    });
    await waitFor("Cage Wayland display", () => {
      cage.assertAlive();
      return existsSync(displaySocket) && statSync(displaySocket).isSocket() ? true : undefined;
    });
    const inspectorPort = await loopbackPort();
    const desktopEnv = { ...env, WAYLAND_DISPLAY: displaySocket };
    // Keep a virtual keyboard on Cage's otherwise empty headless seat.
    const keyboard = start("Wayland keyboard", ["wtype", "-s", "600000"], desktopEnv);
    const desktop = start("ribo", [ribo, "--dir", dataDir, "--ui", "webview", "--shm", "--no-update-check"], {
      ...desktopEnv, WEBKIT_INSPECTOR_SERVER: `127.0.0.1:${inspectorPort}`,
    });
    await waitFor("ribo WPE Inspector listener", () => {
      desktop.assertAlive();
      return connectable(inspectorPort);
    });
    page = new WebView(inspectorPort, origin);
    await page.command("Console.enable");
    await page.command("Network.enable");
    let passed = 0;
    let failed = 0;
    const view = page;
    async function scenario(name: string, body: () => Promise<void>) {
      try {
        desktop.assertAlive();
        daemon.assertAlive();
        await body();
        console.log(`PASS ${name}`);
        passed++;
      } catch (error) {
        console.error(`FAIL ${name}\n  ${error}`);
        failed++;
      }
    }

    async function ownerPeer() {
      if (peer) return peer;
      const token = await view.until("owner-link sign-in in WebKit storage", async () =>
        (await view.evaluate<string | null>("localStorage.getItem('pi.sign-in')")) || undefined);
      peer = await Chord.connect(origin, token);
      return peer;
    }

    async function utility(args: string[]) {
      const child = start(args[0], args, desktopEnv);
      equal(await within(child.exited, args[0]), "0", child.stderr);
    }

    async function makeSession(name: string, model?: { provider: string; model: string; thinking: string }) {
      const chord = await ownerPeer();
      const home = await chord.hold(workspace, { workspace: "home" });
      try {
        const result = await chord.call<{ workspace: string }>(home, 2, "workspace.spawn session", {
          kind: "pi.sessions.session", name, input: { location: { machine: "local", folder: env.HOME }, model },
        });
        ok(result.workspace, "No session ID returned");
        return result.workspace;
      } finally {
        chord.release(home);
      }
    }

    const baseScript = `/_chord/web/base.${manifest.set.base}.js`;
    const chordUrl = origin.replace(/^http/, "ws") + "/chord";
    await scenario("Fresh owner-link sign-in and shipping UI on Wire v6 /chord", async () => {
      await view.until("the real account control", async () => await view.visible("[data-account]") ? true : undefined);
      equal(await view.evaluate("document.title"), "Pi Roam");
      const actual = await view.evaluate<string[]>("Array.from(document.scripts, script => new URL(script.src, location.href).pathname)");
      ok(actual.includes(baseScript) && actual.includes(manifest.set.combined), "WPE did not load the pinned base and facets");
      for (const asset of [baseScript, manifest.set.combined]) {
        const response = await http(origin + asset);
        equal(response.status, 200, asset);
        ok(Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(webDir, asset))), `Wrong bytes for ${asset}`);
      }
      const token = await view.evaluate<string>("sessionStorage.getItem('pi-roam.page-sign-in')");
      ok(token, "The booted page has no owner-link sign-in");
      const signedIn = await http(origin + "/_pi-roam/signed-in", { headers: { Authorization: `Bearer ${token}` } });
      const identity = JSON.parse(await responseText(signedIn, 200, "owner-link session"));
      equal(identity.person, "owner");

      await view.until("browser /chord upgrade and Wire v6 Hello", () => {
        const request = view.events.find(event => event.method === "Network.webSocketCreated" && event.params?.url === chordUrl);
        const id = request?.params?.requestId as string | undefined;
        if (!id) return;
        const handshake = view.events.find(event => event.method === "Network.webSocketHandshakeResponseReceived" &&
          event.params?.requestId === id && event.params.response.status === 101);
        const greeting = view.events.find(event => event.method === "Network.webSocketFrameReceived" &&
          event.params?.requestId === id && event.params.response.opcode === 2);
        if (!handshake || !greeting) return;
        const bytes = Buffer.from(greeting.params!.response.payloadData, "base64");
        deepStrictEqual([...bytes.subarray(0, 2)], [wire.hello, 6], "WPE received a Wire v6 Hello");
        return id;
      });
      await ownerPeer();
    });

    await scenario("OpenAI sign-in opened by WPE, loopback callback and signed-in provider", async () => {
      const chord = await ownerPeer();
      const readProvider = async () => {
        const held = await chord.hold(openai, { thing: "openai" });
        chord.release(held);
        return held.members.get(1) as { status: string; method?: string } | null;
      };
      await view.clickText("OpenAI");
      await view.clickText("Sign in with ChatGPT");

      const address = await view.until("OpenAI authorize URL in the bundle", async () =>
        (await view.evaluate<string | null>(
          "document.querySelector('[data-providers-open]')?.getAttribute('href') ?? null")) || undefined);
      // Some hosts use the attempt's real link after the browser refuses the automatic popup.
      if (!existsSync(openLog)) await view.click("[data-providers-open]");
      const opened = await waitFor("xdg-open invoked by Ribo for the real OAuth link", () =>
        existsSync(openLog) && readFileSync(openLog, "utf8").trim().split("\n")[0] || undefined);
      equal(opened, address);
      const authorize = new URL(opened);
      equal(authorize.origin + authorize.pathname, "https://auth.openai.com/api/accounts/authorize");
      const query = authorize.searchParams;
      equal(query.get("agent_name_hint"), "Pi");
      match(query.get("ext_agent_host_id") ?? "", /^urn:uuid:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
      equal(query.get("resource"), "https://api.openai.com/v1");
      match(query.get("nonce") ?? "", /^[A-Za-z0-9_-]{43}$/);
      match(query.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
      equal(query.get("code_challenge_method"), "S256");
      const state = query.get("state");
      ok(state, "Missing OAuth state");
      const redirect = "http://127.0.0.1:1455/auth/callback";
      equal(query.get("redirect_uri"), redirect);
      const callback = new URL(redirect);
      callback.search = new URLSearchParams({ code: "roam-smoke-code", state, client_id: "issued-client-123" }).toString();
      const response = await http(callback);
      match(response.headers.get("content-type") ?? "", /text\/html/i);
      match(await responseText(response, 200, "ChatGPT authorization callback"), /Signed in to ChatGPT/i);
      const form = await waitFor("local token-exchange POST", () => services.exchanges[0]);
      equal(form.get("client_id"), "issued-client-123");
      equal(form.get("code"), "roam-smoke-code");
      equal(form.get("grant_type"), "authorization_code");
      equal(form.get("redirect_uri"), redirect);
      const info = await waitFor("pi.providers.openai signed-in state", async () => {
        const value = await readProvider();
        return value?.status === "signedIn" ? value : undefined;
      });
      equal(info.method, "oauth");
    });

    const linkPath = "/_pi-roam/sign-in/link/";
    type SignIn = { signIn: string; provider: string };
    await scenario("Account device link, redemption without cookies, replay rejection and live sign-in list", async () => {
      const chord = await ownerPeer();
      const getRows = async () => {
        const hold = await chord.hold(signIns);
        chord.release(hold);
        return (hold.members.get(0) as { rows: SignIn[] }).rows;
      };
      const old = await getRows();
      await view.click("[data-account]");
      await view.click('[data-me-section="another-device"]');
      await view.click("[data-device-link-make]");
      const link = new URL(await view.until("MySignIns.linkDevice URL in the sign-in panel", async () =>
        (await view.evaluate<string | null>("document.querySelector('[data-device-link-url]')?.value ?? null")) || undefined));
      equal(link.origin + link.pathname, origin + linkPath);
      ok(link.hash.length > 1, "Missing one-time token in the link fragment");
      const token = link.hash.slice(1);
      const html = await responseText(await http(origin + linkPath), 200, "device link page");
      match(html, /location\.hash/);
      match(html, /method:\s*["']POST["']/);
      const css = await http(origin + linkPath + "link.css");
      match(css.headers.get("content-type") ?? "", /^text\/css/);
      ok((await responseText(css, 200, "device link stylesheet")).length > 0);
      const redeem = () => http(origin + linkPath, {
        method: "POST", headers: { "content-type": "application/json", Origin: origin },
        body: JSON.stringify({ token }),
      });
      const reply = await redeem();
      equal(reply.headers.get("set-cookie"), null, "Device-link redemption set a cookie");
      const issued = JSON.parse(await responseText(reply, 200, "redeem device link"));
      equal(issued.redirect, "/");
      ok(typeof issued.token === "string" && issued.token !== token);
      await responseText(await redeem(), 403, "replay redeemed device link");
      const id = issued.token.split(".")[0];
      ok(!old.some(row => row.signIn === id), "Device sign-in existed before redemption");
      ok(await waitFor("new link row in MySignIns.list", async () =>
        (await getRows()).find(row => row.signIn === id && row.provider === "link")));
    });

    await scenario("Shipping terminal viewer sends JSON acknowledgment and keeps streaming shell output", async () => {
      const session = await makeSession("Roam smoke terminal");
      const from = view.events.length;
      await view.evaluate(`location.href = ${JSON.stringify(`/w/home/${session}/-/~side/pi.terminals.pane?app=pi.coding.app`)}`);
      await view.click("[data-terminals-new]");
      const created = await view.until("terminal viewer WebSocket", () => view.events.slice(from).find(event =>
        event.method === "Network.webSocketCreated" && event.params?.url.startsWith(origin.replace(/^http/, "ws") + "/_pi-roam/terminal/")));
      const id = created.params!.requestId;
      const frames = () => view.events.slice(from).filter(event => event.params?.requestId === id);
      function assertViewerOpen() {
        const close = frames().find(event => event.params?.response?.opcode === 8);
        if (close) {
          const bytes = Buffer.from(close.params!.response.payloadData, "base64");
          throw new Error(`Terminal WebSocket sent a close frame (${bytes.length >= 2 ? bytes.readUInt16BE() : "no code"})`);
        }
        ok(!frames().some(event => event.method === "Network.webSocketClosed"), "Terminal WebSocket closed");
      }
      const acknowledged = await view.until("terminal snapshot followed by browser JSON ack", () => {
        assertViewerOpen();
        let snapshotSeen = false;
        for (const event of frames()) {
          const frame = event.params?.response;
          if (frame?.opcode !== 1) continue;
          const body = JSON.parse(frame.payloadData);
          if (event.method === "Network.webSocketFrameReceived" && body.type === "snapshot") snapshotSeen = true;
          if (snapshotSeen && event.method === "Network.webSocketFrameSent" && body.type === "ack" && body.bytes > 0) return event;
        }
      });
      await view.until("editable terminal input", async () => await view.evaluate<boolean>(
        "document.querySelector('[data-terminal-input]')?.readOnly === false") ? true : undefined);
      // Enter a shell line through the shipping terminal's own input handlers.
      // Its echo cannot contain the marker that printf assembles.
      const command = "printf 'ROAM_%s_TERMINAL\\n' LIVE";
      await view.evaluate(`(() => {
        const input = document.querySelector("[data-terminal-input]");
        input.value = ${JSON.stringify(command)};
        input.dispatchEvent(new InputEvent("input", { inputType: "insertText", bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      })()`);
      await view.until("shell output on the same WebSocket after the ack", () => {
        assertViewerOpen();
        const output = frames().slice(frames().indexOf(acknowledged) + 1).flatMap(event =>
          event.method === "Network.webSocketFrameReceived" && event.params?.response.opcode === 2
            ? [Buffer.from(event.params.response.payloadData, "base64")] : []);
        return Buffer.concat(output).includes("ROAM_LIVE_TERMINAL") ? true : undefined;
      });
      await view.until("shell output rendered in the viewer", async () => await view.evaluate<boolean>(
        "document.querySelector('[data-terminal-screen]')?.textContent.includes('ROAM_LIVE_TERMINAL') === true") ? true : undefined);

      equal(await view.evaluate("document.querySelector('[data-terminal]').dataset.terminalState"), "connected");
    });

    await scenario("Standalone session-addressed AgentConversation hold, entries and submit", async () => {
      const chord = await ownerPeer();
      const auth = await chord.hold(credentials);
      const attempt = await chord.call<string>(auth, 2, "start local model sign-in", { flow: "pi.providers.compatible", method: "api_key" });
      chord.release(auth);
      const active = await chord.hold(credentials);
      const snapshot = active.members.get(0) as { attempt: string; prompt?: { prompt: string } };
      equal(snapshot.attempt, attempt);
      ok(snapshot.prompt?.prompt, "Missing compatible endpoint key prompt");
      await chord.call(active, 0, "set local endpoint key", { prompt: snapshot.prompt.prompt, value: "roam-smoke-model-key" });
      chord.release(active);
      const home = await chord.hold(workspace, { workspace: "home" });
      const provider = await chord.call<{ thing: string }>(home, 1, "make compatible local provider", {
        kind: "pi.providers.compatible", name: "Roam smoke model",
        input: { attempt, connection: { baseUrl: services.server.url.origin + "/v1", api: "openai-completions" } },
      });
      chord.release(home);
      const session = await makeSession("Roam smoke conversation", { provider: provider.thing, model: "local", thinking: "off" });
      const from = view.events.length;
      await view.evaluate(`location.href = ${JSON.stringify(`/w/home/${session}?app=pi.coding.app`)}`);
      await view.until("bundle sends the standalone conversation's session-addressed Hold", () => {
        for (const event of view.events.slice(from)) {
          if (event.method !== "Network.webSocketFrameSent" || event.params?.response.opcode !== 2) continue;
          const frame = new Reader(Buffer.from(event.params.response.payloadData, "base64"));
          if (frame.uint() !== wire.hold) continue;
          frame.uint(); // Hold ID.
          if (frame.text() !== conversation[0]) continue;
          equal(frame.uint(), conversation[1]);
          equal(frame.raw(8).toString("hex"), conversation[2]);
          deepStrictEqual(frame.json(), { session, conversation: "1" });
          equal(frame.text(), "session");
          deepStrictEqual(JSON.parse(frame.text()), { session });
          return true;
        }
      });
      const held = await chord.hold(conversation, { session, conversation: "1" }, "session", { session });
      try {
        const entries = () => chord.call<{ items: unknown[]; more: boolean }>(held, 1, "AgentConversation.entries", { limit: 10 });
        deepStrictEqual(await entries(), { items: [], more: false });
        const prompt = "Reply from the local test model.";
        await chord.call(held, 2, "AgentConversation.submit", {
          parts: [prompt], whenBusy: "steer", to: "agent", requestId: randomUUID(),
        });
        ok(await waitFor("model receiving the submitted conversation turn", () =>
          services.prompts.find(body => body.includes(prompt))));
        const stored = await waitFor("persisted user and assistant entries", async () => {
          const result = await entries();
          return JSON.stringify(result.items).includes(services.answer) ? result.items : undefined;
        });
        ok(JSON.stringify(stored).includes(prompt), "Missing submitted user entry");
        await view.until("assistant reply rendered in the shipping transcript", async () =>
          await view.evaluate<boolean>(`document.querySelector("[data-transcript]")?.textContent
            .includes(${JSON.stringify(services.answer)}) === true`) ? true : undefined);
      } finally {
        chord.release(held);
      }
    });

    await scenario("Wayland PNG screenshot paste reaches the shipping WPE composer", async () => {
      const session = await makeSession("Roam smoke screenshot");
      const composer = `[data-coding-session="${session}"] [data-message][contenteditable]`;
      await view.evaluate(`location.href = ${JSON.stringify(`/w/home/${session}?app=pi.coding.app`)}`);
      await view.until("session composer", async () => await view.visible(composer) ? true : undefined);
      const png = join(root, "clip.png");
      await utility(["grim", png]);
      const bytes = readFileSync(png);
      equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      await view.evaluate(`(() => {
        const field = document.querySelector(${JSON.stringify(composer)});
        field.focus();
        field.addEventListener("paste", async event => {
          const image = [...event.clipboardData.files].find(file => file.type === "image/png");
          if (!image) return;
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await image.arrayBuffer()));
          window.roamSmokePaste = {
            trusted: event.isTrusted,
            sha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""),
          };
        }, { once: true, capture: true });
      })()`);
      const clipboard = start("wl-copy", ["wl-copy", "--foreground", "--type", "image/png"], {
        ...desktopEnv, WAYLAND_DEBUG: "client",
      }, bytes);
      try {
        keyboard.assertAlive();
        await waitFor("wl-copy selection", () => {
          clipboard.assertAlive();
          return clipboard.stderr.includes(".set_selection(") ? true : undefined;
        });
        await utility(["wtype", "-s", "150", "-M", "ctrl", "-k", "v", "-m", "ctrl"]);
        const pasted = await view.until("trusted PNG paste event", async () => await view.evaluate<{
          trusted: boolean; sha256: string;
        } | undefined>("window.roamSmokePaste"));
        equal(pasted.trusted, true);
        equal(pasted.sha256, createHash("sha256").update(bytes).digest("hex"), "Pasted screenshot bytes differ");
        const outcome = await view.until("pasted screenshot attached as a file mention", async () =>
          view.evaluate<{ error?: string; file?: string } | undefined>(`(() => {
            const composer = document.querySelector(${JSON.stringify(composer)});
            const notice = composer.closest("[data-composer]")?.querySelector("[data-upload-failed]");
            if (notice) {
              const copy = notice.cloneNode(true);
              copy.querySelectorAll("button").forEach(button => button.remove());
              return { error: copy.textContent.trim() };
            }
            const name = composer.querySelector('[data-mention-type="pi.files.file"] [data-file-chip="name"]')?.textContent;
            if (name) return { file: name };
          })()`));
        ok(!outcome.error, `Clipboard PNG reached WPE byte for byte, but uploading it via pi.files.files.attach failed: ${outcome.error}`);
        equal(outcome.file, "image.png");
      } finally {
        await clipboard.stop();
      }
    });

    const consoleErrors = view.events.flatMap(event => {
      if (event.method !== "Console.messageAdded") return [];
      const message = event.params?.message;
      return message?.level === "error" && message.source !== "network" ? [message.text] : [];
    });
    const nativeErrors = (desktop.stdout + desktop.stderr).split("\n")
      .filter(line => /uncaught|unhandled promise|schema(?: validation)? error|binding error/i.test(line));
    const errors = [...new Set([...consoleErrors, ...nativeErrors])];
    if (errors.length) {
      console.error("WPE browser errors:\n" + errors.join("\n"));
      failed++;
    }
    console.log(`${passed} passed, ${failed} failed, 0 skipped`);
    if (failed) process.exitCode = 1;
  } finally {
    page?.close();
    peer?.close();
    for (const child of children.reverse()) await child.stop();
    await services.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
