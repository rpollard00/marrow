#!/usr/bin/env bun
// Build the shipping bundle with scripts/build-roam-web.sh. In bloodpie-demo:latest,
// with Bun on PATH, build and run the live suite with:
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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

  constructor(readonly label: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string, input?: Uint8Array | "pipe") {
    this.child = spawn(argv[0], argv.slice(1), { env, cwd, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    this.child.stdout!.on("data", chunk => { this.stdout += chunk; });
    this.child.stderr!.on("data", chunk => { this.stderr += chunk; });
    this.exited = new Promise(done => {
      this.child.once("error", error => { this.status = String(error); done(this.status); });
      this.child.once("close", (code, signal) => { this.status = String(code ?? signal); done(this.status); });
    });
    if (input) {
      this.child.stdin!.on("error", error => { this.stderr += String(error); });
      if (input !== "pipe") this.child.stdin!.end(input);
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
const htmlWidget: Contract = ["pi.html-widgets.widget", 1, "3ee853fe939ce839"];
const shownThings: Contract = ["pi.harness.shown-things", 1, "5cc5a91055a0056d"];
const canvasBoard: Contract = ["pi.canvas.board", 1, "b4805a0cd94eb10b"];
const sessionAgent: Contract = ["pi.sessions.agent", 1, "43909e44fc95b605"];
const thingsList: Contract = ["pi.things.things-list", 1, "8259ed8b1441fe36"];
const portsForwardsOn: Contract = ["pi.ports.forwards-on", 2, "796bba120b1e3471"];
const secretsRecovery: Contract = ["pi.secrets.recovery", 1, "8cdfd1f1d8162f76"];
const secretsVaultSettings: Contract = ["pi.secrets.vault-settings", 1, "59c0291a4a3bfea5"];
const publicAddress: Contract = ["pi.public-address.address", 2, "d78d1d92f92ca1ad"];
const sshConfigHosts: Contract = ["pi.ssh.config-hosts", 1, "4b6f88ad66195d18"];
const sshHost: Contract = ["pi.ssh.host", 1, "3fde50844a8aaeb3"];
const sshTargets: Contract = ["pi.ssh.targets", 1, "b5d39674238b5e27"];
const environmentsMachines: Contract = ["pi.environments.machines", 1, "2d7069598f60544a"];
const a2aMessages: Contract = ["pi.agent-to-agent.messages", 1, "b12330a4990480f1"];
const a2aInbox: Contract = ["pi.agent-to-agent.inbox", 1, "372a9e89cc6aee38"];
const modelTools: Contract = ["pi.model-tools.tools", 1, "6859211213a85467"];
const docsTools: Contract = ["pi.docs.tools", 1, "c82a29c64465757d"];
const searchSessions: Contract = ["pi.search.sessions", 1, "7346de29adf9ec20"];
const sessionTools: Contract = ["pi.sessions.session-tools", 1, "9911e500c03def53"];
const terminalsTools: Contract = ["pi.terminals.tools", 1, "8f7a2e52b490c0f9"];
const vcsTools: Contract = ["pi.vcs.tools", 1, "3e5dd615398a7318"];
const modelProvider: Contract = ["pi.providers.model-provider", 2, "59b1b5cf328042ac"];
const modelProviderPromptCache: Contract = ["pi.providers.model-provider-prompt-cache", 1, "9c8d797e4122ae4b"];
const sessionsPresence: Contract = ["pi.sessions.presence", 1, "9b8339684420af2f"];
const sessionsHere: Contract = ["pi.sessions.here", 1, "570e57d465b78741"];
const thingsPerson: Contract = ["pi.things.person", 1, "670dee83cca2940a"];
const sessionDebug: Contract = ["pi.debug.session-debug", 1, "4694d5ac5992a327"];
const backupContract: Contract = ["pi.backup.backup", 1, "b3d9d27ac5a57da1"];
const controlPlugins: Contract = ["pi.control.plugins", 1, "286afcd283f877f9"];

// Wire v6 framing, as in e2e-ribo-chord.ts. The only routed hold here uses
// AgentConversation.hostAddress and its session address from the pinned bundle.
const wire = {
  hello: 0, hold: 1, release: 2, call: 3, bound: 5, state: 6, failed: 7,
  result: 8, error: 9, retry: 11, ack: 13, ping: 15, pong: 16, event: 18,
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

type Bound = { id: number; contract: string; members: Map<number, unknown> };

class Chord {
  private nextHold = 0;
  private nextCall = 0;
  private frames: Reader[] = [];
  private received = Promise.withResolvers<void>();
  private closed?: string;
  readonly eventLog: { hold: number; member: number; at: number; value: unknown }[] = [];

  private constructor(private readonly socket: { send(bytes: Buffer): void; close(code: number): void }) {}

  private receive(bytes: Buffer) {
    const peek = new Reader(bytes);
    if (bytes.length > 0 && peek.uint() === wire.event) {
      const count = peek.uint();
      for (let index = 0; index < count; index++) {
        this.eventLog.push({
          hold: peek.uint(),
          member: peek.uint(),
          at: peek.uint(),
          value: peek.json(),
        });
      }
      return;
    }
    this.frames.push(new Reader(bytes));
    this.received.resolve();
    this.received = Promise.withResolvers<void>();
  }

  private disconnect(reason: string) {
    this.closed = reason;
    this.received.resolve();
  }

  static async connect(origin: string, token: string): Promise<Chord> {
    const socket = await openSocket(origin.replace(/^http/, "ws") + "/chord",
      ["pi-roam", `pi.token.${token}`], { Origin: origin });
    const peer = new Chord(socket);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", ({ data }) => peer.receive(Buffer.from(data as ArrayBuffer)));
    socket.addEventListener("close", ({ code, reason }) => peer.disconnect(`/chord closed (${code}) ${reason}`));
    try {
      equal(socket.protocol, "pi-roam");
      await peer.greet();
      return peer;
    } catch (error) {
      peer.close();
      throw error;
    }
  }

  static async local(path: string) {
    const socket = createConnection(path);
    const peer = new Chord({
      send(bytes) {
        const header = Buffer.from([0x43, 0x49, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0]);
        header.writeUInt32LE(bytes.length, 8);
        socket.write(Buffer.concat([header, bytes]));
      },
      close: () => socket.destroy(),
    });
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 12) {
        const end = 12 + pending.readUInt32LE(8);
        if (pending.length < end) return;
        if (pending.readUInt32LE(4) === 2) peer.receive(pending.subarray(12, end));
        pending = pending.subarray(end);
      }
    });
    socket.on("error", error => peer.disconnect(String(error)));
    socket.on("close", () => peer.disconnect(`${path} closed`));
    try {
      await peer.greet();
      return peer;
    } catch (error) {
      peer.close();
      throw error;
    }
  }

  private async greet() {
    this.send(wire.hello, uint(6), Buffer.from(randomUUID().replaceAll("-", ""), "hex"), uint(16));
    await this.reply("Wire v6 Hello", (kind, frame) => {
      if (kind !== wire.hello) return;
      equal(frame.uint(), 6);
      return true;
    });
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
      return { id, contract: name, members };
    });
  }

  release(hold: Bound) { this.send(wire.release, uint(hold.id)); }

  call<T>(hold: Bound, method: number, label: string, body: unknown): Promise<T> {
    // Preserve the original scenarios' fixture indexes across the addition
    // of Workspace.Share and AgentConversation.image to the sorted wire methods.
    let slot = method;
    if (hold.contract === workspace[0] && (method === 1 || method === 2)) slot += 3;
    if (hold.contract === conversation[0] && method === 2) slot = 3;
    return this.callSlot(hold, slot, label, body);
  }

  async callSlot<T>(hold: Bound, slot: number, label: string, body: unknown): Promise<T> {
    const id = ++this.nextCall;
    this.send(wire.call, uint(id), uint(hold.id), uint(slot), uint(1), jsonPart(body));
    const { result } = await this.reply(label, (kind, frame) => {
      if (kind !== wire.result && kind !== wire.error) return;
      equal(frame.uint(), id, label);
      if (kind === wire.error) throw new Error(`${label}: ${frame.text()}`);
      const flags = frame.uint();
      const result = flags & 1 ? frame.json() : undefined;
      if (flags === 3) {
        deepStrictEqual(result, { "$bytes": 0 }, `${label} segment reference`);
        equal(frame.uint(), 1, `${label} segment count`);
        return { result: frame.raw(frame.uint()) };
      }
      return { result };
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

type ExecutionContext = { id: number; origin?: string; type?: string; name?: string; frameId?: string; auxData?: { isDefault?: boolean; frameId?: string } };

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
  readonly contexts = new Map<number, ExecutionContext>();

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
      if (message.method === "Runtime.executionContextCreated" && message.params?.context) {
        const ctx = message.params.context as ExecutionContext;
        this.contexts.set(ctx.id, ctx);
      } else if (message.method === "Runtime.executionContextDestroyed" && typeof message.params?.executionContextId === "number") {
        this.contexts.delete(message.params.executionContextId);
      } else if (message.method === "Runtime.executionContextsCleared") {
        this.contexts.clear();
      }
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

  async evaluateInContext<T>(contextId: number, expression: string, emulateUserGesture = false): Promise<T> {
    const reply = await this.command("Runtime.evaluate", {
      contextId, expression, returnByValue: true, emulateUserGesture,
    });
    ok(!reply.wasThrown, `WPE context ${contextId} evaluation threw: ${reply.result?.description}`);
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
        "({ path: location.pathname + location.search, text: document.body?.innerText?.slice(-2200) })");
      throw new Error(`${error}; WPE at ${ui.path}: ${ui.text}`);
    }
  }
}

// The same wlroots pointer protocol used by e2e-ribo-shell.ts. One client keeps
// the seat and pointer focus alive between clicks, including hover-only controls.
const pointerSource = String.raw`
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <wayland-client.h>

static const struct wl_message pointer_requests[] = {
    { "motion", "uff", NULL }, { "motion_absolute", "uuuuu", NULL },
    { "button", "uuu", NULL }, { "axis", "uuf", NULL }, { "frame", "", NULL }
};
static const struct wl_interface pointer_interface = {
    "zwlr_virtual_pointer_v1", 1, 5, pointer_requests, 0, NULL
};
static const struct wl_interface *create_types[] = { &wl_seat_interface, &pointer_interface };
static const struct wl_message manager_requests[] = {
    { "create_virtual_pointer", "?on", create_types }
};
static const struct wl_interface manager_interface = {
    "zwlr_virtual_pointer_manager_v1", 1, 1, manager_requests, 0, NULL
};

static void global(void *data, struct wl_registry *registry, uint32_t name,
                   const char *interface, uint32_t version) {
    struct wl_proxy **manager = data;
    if (strcmp(interface, manager_interface.name) == 0)
        *manager = wl_registry_bind(registry, name, &manager_interface, 1);
}
static void removed(void *data, struct wl_registry *registry, uint32_t name) {}

static uint32_t now_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint32_t)(now.tv_sec * 1000 + now.tv_nsec / 1000000);
}

static void settle(struct wl_display *display, struct wl_proxy *pointer) {
    wl_proxy_marshal_flags(pointer, 4, NULL, 1, 0);
    wl_display_roundtrip(display);
    struct timespec pause = { .tv_nsec = 45000000 };
    nanosleep(&pause, NULL);
}

static int pointer_loop(void) {
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) return 2;
    struct wl_registry *registry = wl_display_get_registry(display);
    struct wl_proxy *manager = NULL;
    const struct wl_registry_listener listener = { global, removed };
    wl_registry_add_listener(registry, &listener, &manager);
    if (wl_display_roundtrip(display) < 0 || !manager) return 3;
    struct wl_proxy *pointer = wl_proxy_marshal_flags(manager, 0, &pointer_interface, 1, 0, NULL, NULL);
    settle(display, pointer);
    uint32_t x, y, button;
    while (scanf("%u %u %u", &x, &y, &button) == 3) {
        wl_proxy_marshal_flags(pointer, 1, NULL, 1, 0, now_ms(), x, y, 1280u, 720u);
        settle(display, pointer);
        if (button) {
            wl_proxy_marshal_flags(pointer, 2, NULL, 1, 0, now_ms(), button, 1u);
            settle(display, pointer);
            wl_proxy_marshal_flags(pointer, 2, NULL, 1, 0, now_ms(), button, 0u);
            settle(display, pointer);
        }
        puts("clicked");
    }
    wl_proxy_destroy(pointer);
    wl_proxy_destroy(manager);
    wl_registry_destroy(registry);
    wl_display_disconnect(display);
    return 0;
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    return pointer_loop();
}
`;

type StartProcess = (label: string, args: string[], env: NodeJS.ProcessEnv, input?: Uint8Array | "pipe") => Process;

class Wayland {
  private pointer?: Process;

  constructor(private readonly root: string, private readonly env: NodeJS.ProcessEnv,
    private readonly start: StartProcess, private readonly view: WebView) {}

  async command(args: string[]) {
    const process = this.start(args[0], args, this.env);
    equal(await within(process.exited, args.join(" ")), "0", process.stderr);
    return process.stdout;
  }

  private async pointerEvent(x: number, y: number, button: number) {
    if (!this.pointer) {
      const source = join(this.root, "pointer.c");
      const binary = join(this.root, "pointer");
      writeFileSync(source, pointerSource);
      await this.command(["cc", source, "-o", binary, "-lwayland-client"]);
      this.pointer = this.start("Wayland pointer", [binary], this.env, "pipe");
    }
    const offset = this.pointer.stdout.length;
    this.pointer.child.stdin!.write(`${x} ${y} ${button}\n`);
    await waitFor(`Wayland pointer at ${x},${y}`, () => {
      this.pointer!.assertAlive();
      return this.pointer!.stdout.length > offset ? true : undefined;
    });
  }

  screenClick(x: number, y: number) { return this.pointerEvent(x, y, 272); }

  private async control(selector: string, label?: string, shadow?: string) {
    return this.view.until(label ?? selector, () => this.view.evaluate<{ x: number; y: number } | undefined>(`(() => {
      const name = ${JSON.stringify(label ?? null)};
      const nested = ${JSON.stringify(shadow ?? null)};
      for (const host of document.querySelectorAll(${JSON.stringify(selector)})) {
        const node = nested ? host.shadowRoot?.querySelector(nested) : host;
        if (!node) continue;
        if (node.matches(":disabled, [aria-disabled=true]") || !node.getClientRects().length
          || getComputedStyle(node).visibility !== "visible") continue;
        if (name !== null && ![node.innerText?.trim(), node.getAttribute("aria-label"), node.getAttribute("title")].includes(name)) continue;
        const before = node.getBoundingClientRect();
        if (before.top < 0 || before.bottom > innerHeight) node.scrollIntoView({ block: "center" });
        let box = node.getBoundingClientRect();
        let x = Math.round(box.left + box.width / 2), y = Math.round(box.top + box.height / 2);
        const root = nested ? host.shadowRoot : document;
        let hit = root.elementFromPoint(x, y);
        if (hit && !node.contains(hit)) {
          node.scrollIntoView({ block: "center" });
          box = node.getBoundingClientRect();
          x = Math.round(box.left + box.width / 2);
          y = Math.round(box.top + box.height / 2);
          hit = root.elementFromPoint(x, y);
        }
        if (hit && node.contains(hit)) return { x, y: y + 720 - innerHeight };
      }
    })()`));
  }

  async click(selector: string, label?: string) {
    const { x, y } = await this.control(selector, label);
    await this.screenClick(x, y);
  }

  async clickShadow(selector: string, shadow: string) {
    const { x, y } = await this.control(selector, undefined, shadow);
    await this.screenClick(x, y);
  }

  async contextClick(selector: string) {
    const { x, y } = await this.control(selector);
    await this.pointerEvent(x, y, 273);
  }

  async hover(selector: string, label?: string) {
    const { x, y } = await this.control(selector, label);
    await this.pointerEvent(x, y, 0);
  }

  text(label: string, scope = "body") {
    return this.click(`:is(${scope}) :is(button, a, [role=option], [role=menuitem], [role=menuitemradio], [role=tab], [role=treeitem], label)`, label);
  }

  async keys(...args: string[]) {
    await this.command(["wtype", "-d", "8", ...args]);
    await Bun.sleep(80);
  }
  key(key: string) { return this.keys("-k", key); }
  shortcut(modifier: string, key: string) { return this.keys("-M", modifier, "-k", key, "-m", modifier); }
  type(text: string) { return this.keys(text, "-s", "120"); }

  async fill(selector: string, text: string) {
    await this.click(selector);
    await this.shortcut("ctrl", "a");
    await this.type(text);
  }

  async paste(mime: string, bytes: Uint8Array) {
    const clipboard = this.start("wl-copy", ["wl-copy", "--foreground", "--type", mime], {
      ...this.env, WAYLAND_DEBUG: "client",
    }, bytes);
    try {
      await waitFor("Wayland clipboard selection", () => {
        clipboard.assertAlive();
        return clipboard.stderr.includes(".set_selection(") ? true : undefined;
      });
      await this.shortcut("ctrl", "v");
      await waitFor("application reads the clipboard", () =>
        clipboard.stderr.includes(".send(") ? true : undefined);
    } finally {
      await clipboard.stop();
    }
  }

  async screenshot(name: string, region?: string) {
    const path = join(this.root, name);
    await this.command(["grim", "-t", "ppm", ...(region ? ["-g", region] : []), path]);
    return readFileSync(path);
  }
}

async function visibleText(view: WebView, selector: string, expected: string) {
  await view.until(`${selector} shows ${JSON.stringify(expected)}`, () => view.evaluate<true | undefined>(`(
    [...document.querySelectorAll(${JSON.stringify(selector)})].some(node =>
      node.getClientRects().length && node.innerText?.includes(${JSON.stringify(expected)})) || undefined
  )`));
}

function consoleMessages(view: WebView, from: number): string[] {
  return view.events.slice(from).flatMap(event => event.method === "Console.messageAdded"
    ? [String(event.params?.message?.text ?? "")] : []);
}

const keithWidgetHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 12px; font-family: sans-serif; background: #fff; color: #111; }
  button { display: block; width: 100%; height: 48px; margin-bottom: 10px; font-size: 16px; }
  #count { font-size: 20px; font-weight: bold; margin-bottom: 10px; }
</style>
</head>
<body>
  <div id="title">Keith Widget Live</div>
  <div id="count">Count: 0</div>
  <button id="add" type="button">Add</button>
  <button id="send" type="button">Send</button>
  <script>
    const countEl = document.getElementById("count");
    let current = 0;
    pi.state.watch((state) => {
      current = state && typeof state.count === "number" ? state.count : 0;
      countEl.textContent = "Count: " + current;
    });
    document.getElementById("add").addEventListener("click", () => {
      pi.state.change((draft) => {
        draft.count = (typeof draft.count === "number" ? draft.count : 0) + 1;
      });
    });
    document.getElementById("send").addEventListener("click", () => {
      pi.send({ action: "report", count: current });
    });
  </script>
</body>
</html>`;

function localServices() {
  const exchanges: URLSearchParams[] = [];
  const prompts: string[] = [];
  const answer = "The local model answered the Roam smoke test.";
  const responses: {
    model: string;
    tools?: { type?: string; name?: string; description?: string; parameters?: Record<string, unknown> }[];
    input: {
      type?: string; role?: string; call_id?: string; name?: string; arguments?: string; output?: unknown;
      content?: { type: string; image_url?: string }[];
    }[];
  }[] = [];
  const refreshes: string[] = [];
  const finishHeldTurn = Promise.withResolvers<void>();
  const finishWidgetTurn = Promise.withResolvers<void>();
  let createdWidgetId = "";
  let createdCanvasBoardId = "";
  let createdMarkdownDocId = "";
  let spawnedSubagentOutput = "";
  let multiTurnTargetWidgetId = "";
  let multiTurnFramesOutput = "";
  let multiTurnRunOutput = "";
  let f06OverflowSent = false;
  const heldText = "The local provider is holding this turn open.";
  const responsesAnswer = "The local Responses turn finished.";
  const catalog = [
    { id: "o4-mini", name: "o4-mini", reasoning: true },
    { id: "gpt-4.1", name: "GPT-4.1", reasoning: false },
    { id: "roam-catalog-test", name: "Roam catalog test model", reasoning: false },
  ].map(model => ({
    ...model, input: ["text", "image"], contextWindow: 200000, maxTokens: 8192,
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
  }));
  const sse = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
  const sseHeaders = { "content-type": "text/event-stream" };
  const complete = { type: "response.completed", response: {
    id: "roam-response", status: "completed", usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 },
  } };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/api/models/providers/openai") {
        refreshes.push(request.url);
        return Response.json(catalog);
      }
      if (request.method === "POST" && path === "/mcp") {
        const rpc = await request.json() as { id?: number; method: string; params?: { protocolVersion: string } };
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (rpc.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {
            protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} },
            serverInfo: { name: "Roam e2e MCP", version: "1.0.0" },
          } });
        }
        if (rpc.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [] } });
      }
      if (request.method === "POST" && path === "/v1/responses") {
        const body = await request.json() as typeof responses[number];
        responses.push(body);
        const latest = JSON.stringify(body.input.findLast(item => item.role === "user"));
        const delta = (text: string) => ({ type: "response.output_text.delta", delta: text });
        if (latest?.includes("Roam hold this turn")) {
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(Buffer.from(sse(delta(heldText))));
              await finishHeldTurn.promise;
              controller.enqueue(Buffer.from(sse(delta(responsesAnswer)) + sse(complete)));
              controller.close();
            },
          }), { headers: sseHeaders });
        }
        for (const status of [401, 500]) {
          if (latest?.includes(`Roam exercise HTTP ${status}`)) {
            return Response.json({ error: { message: `Roam provider HTTP ${status}` } }, { status });
          }
        }
        if (latest?.includes("Roam exercise SSE failure")) {
          const failure = { type: "response.failed", response: { error: { message: "Roam provider SSE failure" } } };
          return new Response(sse(delta("Partial provider answer.")) + sse(failure), { headers: sseHeaders });
        }
        const toolCallSse = (itemId: string, callId: string, name: string, args: object, outputIndex = 0) => {
          const argsJson = JSON.stringify(args);
          return sse({
            type: "response.output_item.added", output_index: outputIndex,
            item: { type: "function_call", id: itemId, call_id: callId, name, arguments: "" },
          }) + sse({
            type: "response.function_call_arguments.delta", output_index: outputIndex, item_id: itemId, delta: argsJson,
          }) + sse({
            type: "response.output_item.done", output_index: outputIndex,
            item: { type: "function_call", id: itemId, call_id: callId, name, arguments: argsJson },
          });
        };
        if (latest?.includes("Roam stream flicker check")) {
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(Buffer.from(sse({ type: "response.created", response: { id: "roam-stream-flicker" } })));
              for (let i = 1; i <= 28; i++) {
                controller.enqueue(Buffer.from(sse(delta(`Chunk${String(i).padStart(2, "0")} `))));
                await Bun.sleep(50);
              }
              controller.enqueue(Buffer.from(sse(delta("STREAM_FLICKER_DONE.")) + sse(complete)));
              controller.close();
            },
          }), { headers: sseHeaders });
        }
        if (latest?.includes("Roam two-step tool turn")) {
          const toolOutputs = body.input.filter(item => item.type === "function_call_output").length;
          if (toolOutputs === 0) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-two-step-1" } })
              + sse(delta("STEP1_UNIQUE_TEXT"))
              + toolCallSse("fc_step1", "call_step1", "bash", { command: "sleep 1.1 && echo STEP1_OK" }, 1)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          if (toolOutputs === 1) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-two-step-2" } })
              + toolCallSse("fc_step2", "call_step2", "bash", { command: "sleep 0.6 && echo STEP2_OK" }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          return new Response(
            sse({ type: "response.created", response: { id: "roam-two-step-3" } })
            + sse(delta("STEP2_FINAL_ANSWER"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam eighteen tool rounds")) {
          const toolOutputs = body.input.filter(item => item.type === "function_call_output").length;
          if (toolOutputs < 18) {
            return new Response(
              sse({ type: "response.created", response: { id: `roam-18-${toolOutputs}` } })
              + toolCallSse(`fc_r${toolOutputs}`, `call_r${toolOutputs}`, "bash", { command: "echo ok" }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          return new Response(
            sse({ type: "response.created", response: { id: "roam-18-final" } })
            + sse(delta("EIGHTEEN_TURNS_DONE"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam Keith live widget")) {
          const toolOutputs = body.input.filter(item => item.type === "function_call_output");
          if (toolOutputs.length === 0) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-keith-1" } })
              + toolCallSse("fc_keith_make", "call_keith_make", "pi__html_widgets__widget__make", {
                name: "Keith Counter",
                html: keithWidgetHtml,
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          if (toolOutputs.length === 1) {
            const rawOutput = toolOutputs[0].output;
            const text = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
            const matchId = text.match(/"widget"\s*:\s*"([^"]+)"/);
            if (matchId) createdWidgetId = matchId[1];
            return new Response(
              sse({ type: "response.created", response: { id: "roam-keith-2" } })
              + toolCallSse("fc_keith_open", "call_keith_open", "pi__things__workspace__open", {
                thing: createdWidgetId,
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(Buffer.from(sse({ type: "response.created", response: { id: "roam-keith-3" } })));
              await finishWidgetTurn.promise;
              controller.enqueue(Buffer.from(sse(delta("KEITH_WIDGET_OPENED")) + sse(complete)));
              controller.close();
            },
          }), { headers: sseHeaders });
        }
        if (latest?.includes("<widget-send ")) {
          return new Response(
            sse({ type: "response.created", response: { id: "roam-widget-send-ack" } })
            + sse(delta("WIDGET_SEND_ACK"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam Keith multiturn frames")) {
          const framesOut = body.input.find(item => item.type === "function_call_output" && item.call_id === "call_keith_frames");
          const runOut = body.input.find(item => item.type === "function_call_output" && item.call_id === "call_keith_run");
          const targetId = multiTurnTargetWidgetId || createdWidgetId;
          if (!framesOut) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-keith-mt-1" } })
              + toolCallSse("fc_keith_frames", "call_keith_frames", "pi__html_widgets__widget__frames", {
                widget: targetId,
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          if (!runOut) {
            const rawFrames = framesOut.output;
            multiTurnFramesOutput = typeof rawFrames === "string" ? rawFrames : JSON.stringify(rawFrames);
            let frameId = "";
            try {
              const parsed = JSON.parse(multiTurnFramesOutput) as { frames?: { frame?: string }[] };
              frameId = parsed.frames?.[0]?.frame ?? "";
            } catch {
              frameId = "";
            }
            return new Response(
              sse({ type: "response.created", response: { id: "roam-keith-mt-2" } })
              + toolCallSse("fc_keith_run", "call_keith_run", "pi__html_widgets__widget__run", {
                widget: targetId,
                frame: frameId,
                code: "return { title: document.getElementById('title')?.textContent ?? '', countText: document.getElementById('count')?.textContent ?? '', bumped: true };",
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          const rawRun = runOut.output;
          multiTurnRunOutput = typeof rawRun === "string" ? rawRun : JSON.stringify(rawRun);
          return new Response(
            sse({ type: "response.created", response: { id: "roam-keith-mt-3" } })
            + sse(delta("MULTITURN_WIDGET_RUN_DONE"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam F06 seed history")) {
          return new Response(
            sse({ type: "response.created", response: { id: "roam-f06-seed" } })
            + sse(delta("F06_SEED_ACK"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam F06 trigger overflow")) {
          if (!f06OverflowSent) {
            f06OverflowSent = true;
            return Response.json(
              { error: { message: "This model's maximum context length is 128000 tokens.", code: "context_length_exceeded" } },
              { status: 400 },
            );
          }
          return new Response(
            sse({ type: "response.created", response: { id: "roam-f06-retry" } })
            + sse(delta("F06_OVERFLOW_RECOVERED"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam F10 debug check")) {
          return new Response(
            sse({ type: "response.created", response: { id: "roam-f10-debug" } })
            + sse(delta("F10_DEBUG_ACK"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam F03 backup message")) {
          return new Response(
            sse({ type: "response.created", response: { id: "roam-f03-backup" } })
            + sse(delta("F03_BACKUP_ACK"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam Wave2 canvas board")) {
          const toolOutputs = body.input.filter(item => item.type === "function_call_output");
          if (toolOutputs.length === 0) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-w2-canvas-1" } })
              + toolCallSse("fc_w2_cmake", "call_w2_cmake", "pi__canvas__board__make", {
                name: "Wave2 Canvas",
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          if (toolOutputs.length === 1) {
            const rawOutput = toolOutputs[0].output;
            const text = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
            const matchId = text.match(/"board"\s*:\s*"([^"]+)"/);
            if (matchId) createdCanvasBoardId = matchId[1];
            return new Response(
              sse({ type: "response.created", response: { id: "roam-w2-canvas-2" } })
              + toolCallSse("fc_w2_cdraw", "call_w2_cdraw", "pi__canvas__board__draw", {
                board: createdCanvasBoardId,
                items: [
                  {
                    id: "w2rect",
                    kind: "rect",
                    x: 40,
                    y: 40,
                    w: 160,
                    h: 90,
                    rotation: 0,
                    style: { color: "blue", stroke: "medium", fill: "tint" },
                  },
                  {
                    id: "w2text",
                    kind: "text",
                    x: 60,
                    y: 60,
                    w: 180,
                    h: 40,
                    rotation: 0,
                    style: { color: "ink", stroke: "thin", fill: "none" },
                    text: "CANVAS_WAVE2_ITEM",
                    size: 20,
                  },
                ],
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          if (toolOutputs.length === 2) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-w2-canvas-3" } })
              + toolCallSse("fc_w2_copen", "call_w2_copen", "pi__things__workspace__open", {
                thing: createdCanvasBoardId,
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          return new Response(
            sse({ type: "response.created", response: { id: "roam-w2-canvas-4" } })
            + sse(delta("WAVE2_CANVAS_DONE"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam Wave2 subagent spawn")) {
          const toolOutputs = body.input.filter(item => item.type === "function_call_output");
          if (toolOutputs.length === 0) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-w2-sub-1" } })
              + toolCallSse("fc_w2_spawn", "call_w2_spawn", "pi__subagents__tools__spawn", {
                name: "scout",
                prompt: "WAVE2_SUBAGENT_TASK Report ready.",
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          const rawOutput = toolOutputs[0].output;
          spawnedSubagentOutput = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
          return new Response(
            sse({ type: "response.created", response: { id: "roam-w2-sub-2" } })
            + sse(delta("WAVE2_SUBAGENT_PARENT_DONE"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("WAVE2_SUBAGENT_TASK")) {
          return new Response(
            sse({ type: "response.created", response: { id: "roam-w2-sub-worker" } })
            + sse(delta("WAVE2_SUBAGENT_REPLY"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        if (latest?.includes("Roam Wave2 markdown toolset")) {
          const toolOutputs = body.input.filter(item => item.type === "function_call_output");
          if (toolOutputs.length === 0) {
            return new Response(
              sse({ type: "response.created", response: { id: "roam-w2-doc-1" } })
              + toolCallSse("fc_w2_dmake", "call_w2_dmake", "pi__markdown_documents__document__make", {
                name: "Wave2 Live Doc",
                markdown: "# Wave2\n\nMARROW_DOC_BODY",
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          if (toolOutputs.length === 1) {
            const rawOutput = toolOutputs[0].output;
            const text = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
            const matchId = text.match(/"document"\s*:\s*"([^"]+)"/);
            if (matchId) createdMarkdownDocId = matchId[1];
            return new Response(
              sse({ type: "response.created", response: { id: "roam-w2-doc-2" } })
              + toolCallSse("fc_w2_dopen", "call_w2_dopen", "pi__things__workspace__open", {
                thing: createdMarkdownDocId,
              }, 0)
              + sse(complete),
              { headers: sseHeaders },
            );
          }
          return new Response(
            sse({ type: "response.created", response: { id: "roam-w2-doc-3" } })
            + sse(delta("WAVE2_DOC_DONE"))
            + sse(complete),
            { headers: sseHeaders },
          );
        }
        return new Response(sse(delta(responsesAnswer)) + sse(complete), { headers: sseHeaders });
      }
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
  return {
    server, exchanges, prompts, answer, responses, refreshes,
    finishHeldTurn, finishWidgetTurn, getCreatedWidgetId: () => createdWidgetId,
    getCreatedCanvasBoardId: () => createdCanvasBoardId,
    getCreatedMarkdownDocId: () => createdMarkdownDocId,
    getSpawnedSubagentOutput: () => spawnedSubagentOutput,
    setMultiTurnTargetWidgetId: (id: string) => { multiTurnTargetWidgetId = id; },
    getMultiTurnFramesOutput: () => multiTurnFramesOutput,
    getMultiTurnRunOutput: () => multiTurnRunOutput,
    resetMultiTurnOutputs: () => { multiTurnFramesOutput = ""; multiTurnRunOutput = ""; },
    heldText, responsesAnswer,
  };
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
    assets?: string[];
  };
  ok(manifest.set.plugins.some(plugin => plugin.name === "marrow-labs"), "Expected the shipping bundle manifest");
  equal(manifest.set.plugins.length, 41, `Expected 41-facet Ribo bundle, got ${manifest.set.plugins.length}`);
  ok(!manifest.set.plugins.some(plugin => plugin.name === "radius"), "Unexpected radius facet in 41-facet bundle");
  const root = mkdtempSync("/tmp/roam-e2e-");
  const children: Process[] = [];
  const start: StartProcess = (label, args, env, input) => {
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
    PI_ROAM_MODEL_CATALOG: services.server.url.origin,
    MARROW_RIBOD_BIN: join(root, "bin", "ribod"),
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
    // The native switcher starts the same release daemon with its own args.
    // Keep the release web root explicit for both launches.
    symlinkSync(ribod, env.MARROW_RIBOD_BIN!);
    mkdirSync(join(env.HOME!, "build"));
    symlinkSync(webDir, join(env.HOME!, "build", "roam-web"), "dir");
    const daemonArgs = [ribod, "start", "--dir", dataDir, "--home", env.HOME!, "--port", "0", "--web-dir", webDir];
    const legacy = start("ribod legacy fixture", daemonArgs, env);
    const chordPath = join(dataDir, "chord.sock");
    await waitFor("legacy daemon socket", () => {
      legacy.assertAlive();
      return statSync(chordPath, { throwIfNoEntry: false })?.isSocket() ? true : undefined;
    });
    const native = await Chord.local(chordPath);
    try {
      const places = await native.hold(["places", 1, "0000000000000000"], {}, "local");
      const row = await native.call<{ id: string; parentId?: string }>(places, 1, "legacy places.create", {
        id: "roam-e2e-legacy", name: "Legacy Roam project", directory: env.HOME,
      });
      equal(row.id, "roam-e2e-legacy");
      ok(!row.parentId, "Legacy project must start without a parent");
    } finally {
      native.close();
      await legacy.stop();
    }
    const daemon = start("ribod", daemonArgs, env);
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
    await page.command("Runtime.enable");
    let passed = 0;
    let failed = 0;
    const view = page;
    const ui = new Wayland(root, desktopEnv, start, view);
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

    async function makeSession(name: string, model?: { provider: string; model: string; thinking: string },
      parent = "home", folder = env.HOME) {
      const chord = await ownerPeer();
      const home = await chord.hold(workspace, { workspace: parent });
      try {
        const result = await chord.call<{ workspace: string }>(home, 2, "workspace.spawn session", {
          kind: "pi.sessions.session", name, input: { location: { machine: "local", folder }, model },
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
      equal(await view.evaluate("document.title"), "Ribo");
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

    const coding = "?app=pi.coding.app";
    const sessionPath = (id: string, parent = "home") => `/w/home/${parent === "home" ? "" : parent + "/"}${id}${coding}`;
    const field = "[data-message][contenteditable]";
    const transcript = "[data-transcript]";
    const homeSettings = "/w/home/-/~settings" + coding;
    async function go(path: string) {
      const actual = await view.evaluate<string>("location.pathname + location.search");
      if (actual === path) return;
      await view.evaluate(`location.href = ${JSON.stringify(path)}`);
      await view.until(`navigate to ${path}`, async () =>
        await view.evaluate(`location.pathname + location.search === ${JSON.stringify(path)} &&
          document.getElementById('root')?.childElementCount > 0 && document.hasFocus()`) ? true : undefined);
    }
    const shown = (selector: string) => view.until(selector, async () => await view.visible(selector) ? true : undefined);
    const hidden = (selector: string) => view.until(`close ${selector}`, async () => !await view.visible(selector) ? true : undefined);
    const attr = (selector: string, key: string) => view.evaluate<string | null>(
      `document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(key)}) ?? null`);
    const reload = async (selector: string) => {
      const from = view.events.length;
      await ui.shortcut("ctrl", "r");
      await view.until("a new shipping document after reload", () => view.events.slice(from).find(event =>
        event.method === "Network.responseReceived" && event.params?.type === "Document"));
      await shown(selector);
    };
    const typeAndSend = async (text: string) => {
      await ui.click(field);
      await ui.type(text);
      await visibleText(view, field, text);
      await ui.click("[data-composer-send]");
    };
    const projectRow = (id: string) => `[data-coding-places] [data-coding-row="${id}"]`;
    const pinnedRow = (id: string) => `[data-coding-pinned-item="${id}"]`;
    const sessionComposer = (id: string) => `[data-coding-session="${id}"] ${field}`;
    let freshProject = "";

    await scenario("New project focuses a blinking caret and appears once outside Pinned", async () => {
      await go("/w/home" + coding);
      await ui.click("[data-coding-new-more]");
      await ui.click('[data-coding-new-entry="pi.coding.project"]');
      await ui.click("[data-things-make-name-open]");
      const input = "[data-things-make-name]";
      await shown(input);
      await ui.shortcut("ctrl", "a");
      await ui.key("BackSpace");
      equal(await view.evaluate(`document.activeElement.matches('${input}') && document.hasFocus()`), true);
      const region = await view.evaluate<string>(`(() => {
        const input = document.activeElement, box = input.getBoundingClientRect(), style = getComputedStyle(input);
        if (input.value !== "") throw new Error("Name field is not empty");
        const x = Math.floor(box.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)) - 2;
        const y = Math.floor(box.top) + 3 + 720 - innerHeight;
        return x + "," + y + " 8x" + (Math.floor(box.height) - 6);
      })()`);
      const frames: Buffer[] = [];
      const height = Number(region.split("x").at(-1));
      await view.until("vertical caret pixels blinking in the name field", async () => {
        const frame = (await ui.screenshot("caret.ppm", region)).subarray(-8 * height * 3);
        if (frames.some(sample => sample.equals(frame))) return;
        for (const earlier of frames) {
          const columns = Array.from({ length: 8 }, () => 0);
          for (let pixel = 0; pixel < 8 * height; pixel++) {
            const at = pixel * 3;
            if (!frame.subarray(at, at + 3).equals(earlier.subarray(at, at + 3))) columns[pixel % 8]++;
          }
          if (Math.max(...columns) >= 8 && columns.filter(count => count > 0).length <= 4) return true;
        }
        frames.push(frame);
      });
      await ui.type("Fresh Roam project");
      equal(await view.evaluate(`document.activeElement.value`), "Fresh Roam project");
      await ui.key("Return");
      await ui.click("[data-coding-project-make] [data-sessions-location]");
      await ui.click('[data-command-row="Home"]');
      await ui.click("[data-things-make-go]");
      freshProject = await view.until("new Home project in the rail", async () =>
        await view.evaluate<string | undefined>(`[...document.querySelectorAll("[data-coding-places] [data-coding-row]")]
          .find(row => row.innerText.trim() === "Fresh Roam project")?.dataset.codingRow`));
      await shown(projectRow(freshProject));
      equal(await view.evaluate(`document.querySelectorAll('[data-coding-row="${freshProject}"]').length`), 1);
      ok(!await view.visible(pinnedRow(freshProject)), "Created project also appeared in Pinned");
    });

    await scenario("A project session pins and unpins without pinning its project", async () => {
      ok(freshProject, "Expected the freshly created project");
      const session = await makeSession("Roam pin test", undefined, freshProject);
      await go(sessionPath(session, freshProject));
      await shown(sessionComposer(session));
      await ui.contextClick(projectRow(session));
      await ui.text("Pin", "[data-coding-context-menu]");
      await shown(pinnedRow(session));
      ok(!await view.visible(pinnedRow(freshProject)));
      await ui.contextClick(`${pinnedRow(session)} [data-coding-row]`);
      await ui.text("Unpin", "[data-coding-context-menu]");
      await hidden(pinnedRow(session));
      await shown(projectRow(session));
    });

    async function archiveRestoreDelete(project: string, name: string) {
      await go("/w/home" + coding);
      const row = projectRow(project);
      const archived = `[data-coding-archived-row="${project}"]`;
      await visibleText(view, row, name);
      await ui.contextClick(row);
      await ui.click('[data-coding-action="pi.coding.archive"]');
      await hidden(row);
      if (await attr("[data-coding-archive]", "data-coding-archive") !== "open") {
        await ui.click("[data-coding-archive-fold]");
      }
      await visibleText(view, archived, name);
      await ui.click(`[data-coding-restore-line="${project}"]`);
      if (await view.visible('[role="alertdialog"]')) await ui.text("Restore", '[role="alertdialog"]');
      await visibleText(view, row, name);
      await hidden(archived);
      await ui.contextClick(row);
      await ui.click('[data-coding-action="pi.coding.remove"]');
      await ui.text("Delete", "[data-coding-confirm]");
      await hidden(row);
      await reload("[data-coding-rail]");
      await visibleText(view, "[data-coding-places]", "Roam smoke screenshot");
      ok(!await view.visible(row), `Deleted project ${name} returned on reload`);
    }

    await scenario("Archive, restore and delete a fresh project", async () => {
      ok(freshProject, "Expected the freshly created project");
      await archiveRestoreDelete(freshProject, "Fresh Roam project");
    });
    await scenario("Archive, restore and delete a legacy top-level project", async () => {
      await archiveRestoreDelete("roam-e2e-legacy", "Legacy Roam project");
    });

    await scenario("+ New from chat opens an empty composer and the native Back returns", async () => {
      const session = await makeSession("Roam Back target");
      await go(sessionPath(session));
      await shown(sessionComposer(session));
      await ui.click("[data-coding-new]");
      await shown("[data-coding-start-composer] [data-message][data-empty]");
      await hidden(sessionComposer(session));
      await ui.screenClick(26, 24);
      await shown(sessionComposer(session));
    });

    async function makeProvider(flow: string, name: string, api: string) {
      const chord = await ownerPeer();
      const signIn = await chord.hold(credentials);
      const attempt = await chord.call<string>(signIn, 2, "start disposable provider sign-in", {
        flow: "pi.providers." + flow, method: "api_key",
      });
      chord.release(signIn);
      const current = await chord.hold(credentials);
      try {
        const state = current.members.get(0) as { attempt: string; prompt?: { prompt: string } };
        equal(state.attempt, attempt);
        ok(state.prompt?.prompt);
        await chord.call(current, 0, "set disposable provider key", { prompt: state.prompt.prompt, value: "roam-e2e-key" });
      } finally {
        chord.release(current);
      }
      const home = await chord.hold(workspace, { workspace: "home" });
      try {
        return (await chord.call<{ thing: string }>(home, 1, "make disposable provider", {
          kind: "pi.providers." + flow, name,
          input: { attempt, connection: { baseUrl: services.server.url.origin + "/v1", api } },
        })).thing;
      } finally {
        chord.release(home);
      }
    }

    let provider: Promise<string> | undefined;
    const responsesProvider = () => provider ??= makeProvider("openai", "Roam Responses fixture", "openai-responses");
    async function responsesSession(name: string) {
      const id = await makeSession(name, { provider: await responsesProvider(), model: "gpt-4.1", thinking: "off" });
      await go(sessionPath(id));
      await shown(sessionComposer(id));
      return id;
    }
    async function inspectConversation<T>(session: string, read: (chord: Chord, hold: Bound) => Promise<T>) {
      const chord = await ownerPeer();
      const hold = await chord.hold(conversation, { session, conversation: "1" }, "session", { session });
      try {
        return await read(chord, hold);
      } finally {
        chord.release(hold);
      }
    }

    await scenario("Busy Queue and Steer appear in pi.inbox and withdraw before the SSE turn finishes", async () => {
      const session = await responsesSession("Roam held streaming turn");
      const start = services.responses.length;
      try {
        await typeAndSend("Roam hold this turn");
        await waitFor("POST /v1/responses for held turn", () => services.responses[start]);
        await visibleText(view, transcript, services.heldText);
        for (const [mode, wireMode] of [["followUp", "followUp"], ["steer", "steer"]]) {
          const message = `Roam queued input ${mode}`;
          const row = `${transcript} [data-transcript-user="own"]:has([data-transcript-action="cancel"])`;
          await ui.click(field);
          await ui.type(message);
          await visibleText(view, field, message);
          await ui.contextClick("[data-composer-send]");
          await ui.click(`[data-composer-send-as="${mode}"]`);
          await visibleText(view, row, message);
          await inspectConversation(session, async (_chord, hold) => {
            const live = JSON.stringify([...hold.members.values()]);
            ok(live.includes('"pi.inbox"') && live.includes(message) && live.includes(`"mode":"${wireMode}"`), live);
          });
          await ui.hover(row);
          await ui.click(`${row} [data-transcript-action="cancel"]`);
          await view.until("withdrawn input disappears from the transcript", async () => await view.evaluate<boolean>(
            `!document.querySelector('[data-transcript]')?.innerText.includes(${JSON.stringify(message)})`) ? true : undefined);
          await inspectConversation(session, async (_chord, hold) => {
            ok(!JSON.stringify([...hold.members.values()]).includes(message), "Withdraw left the input in pi.inbox");
          });
          equal(services.responses.length, start + 1, "Withdrawn input was sent to the provider");
        }
      } finally {
        services.finishHeldTurn.resolve();
      }
      await visibleText(view, transcript, services.responsesAnswer);
    });

    let imageSession = "";
    await scenario("Wayland clipboard PNG goes to Responses and the transcript retrieves it as a Wire image segment", async () => {
      imageSession = await responsesSession("Roam attachment delivery");
      const before = services.responses.length;
      const capture = join(root, "delivery.png");
      await ui.command(["grim", "-g", "0,60 24x24", capture]);
      const png = readFileSync(capture);
      const base64 = png.toString("base64");
      await ui.click(field);
      await ui.type("Roam attachment delivery");
      await ui.paste("image/png", png);
      await visibleText(view, `${field} [data-file-chip="name"]`, "image.png");
      await ui.click("[data-composer-send]");
      const request = await waitFor("POST /v1/responses with the pasted image", () => services.responses[before]);
      const images = request.input.filter(item => item.role === "user")
        .flatMap(item => item.content ?? []).filter(part => part.type === "input_image");
      deepStrictEqual(images.map(part => part.image_url), [`data:image/png;base64,${base64}`]);
      await visibleText(view, transcript, services.responsesAnswer);
      await inspectConversation(imageSession, async (chord, hold) => {
        const entries = await chord.call<{ items: { model?: { content: { type: string; ref?: object }[] }[] }[] }>(
          hold, 1, "AgentConversation.entries", { limit: 10 });
        const image = entries.items.flatMap(entry => entry.model ?? []).flatMap(msg => msg.content)
          .find(part => part.type === "image");
        ok(image?.ref, "Transcript did not reference the image");
        ok(!JSON.stringify(entries).includes(base64), "Transcript embedded the image bytes");
        const bytes = await chord.callSlot<Buffer>(hold, 2, "AgentConversation.image", image.ref);
        ok(bytes.equals(png), "The image segment differs from the clipboard PNG");
      });
      // The transcript shows a file chip. Pi strips a mention's expansion
      // blocks from the reader's bubble, while the model and Wire see them.
      await visibleText(view, `${transcript} [data-file-chip="name"]`, "image.png");
    });

    for (const failure of ["HTTP 401", "HTTP 500", "SSE failure"]) {
      await scenario(`${failure} appears as a transcript error and survives reload`, async () => {
        const session = await responsesSession(`Roam provider ${failure}`);
        const from = services.responses.length;
        await typeAndSend(`Roam exercise ${failure}`);
        await waitFor(`POST /v1/responses for ${failure}`, () => services.responses[from]);
        await visibleText(view, transcript, `Roam provider ${failure}`);
        await reload(sessionComposer(session));
        await visibleText(view, transcript, `Roam provider ${failure}`);
      });
    }

    function browserFrames(from: number, direction: "Sent" | "Received") {
      const sockets = new Set(view.events.filter(event => event.method === "Network.webSocketCreated" &&
        event.params?.url === chordUrl).map(event => event.params!.requestId));
      return view.events.slice(from).flatMap(event => event.method === `Network.webSocketFrame${direction}` &&
        sockets.has(event.params?.requestId) && event.params?.response.opcode === 2
        ? [Buffer.from(event.params.response.payloadData, "base64")] : []);
    }
    async function sawContract(from: number, name: string) {
      await view.until(`shipping bundle holds ${name}`, () => browserFrames(from, "Sent").find(bytes => {
        const frame = new Reader(bytes);
        if (frame.uint() !== wire.hold) return false;
        frame.uint();
        return frame.text() === name;
      }));
    }
    async function noUiErrors(from: number, pattern: RegExp) {
      const body = await view.evaluate<string>("document.body.innerText");
      const wireErrors = browserFrames(from, "Received").flatMap(bytes => {
        const frame = new Reader(bytes);
        const kind = frame.uint();
        if (kind === wire.error) { frame.uint(); return [frame.text()]; }
        if (kind === wire.failed) { frame.uint(); frame.uint(); return [frame.text()]; }
        return [];
      });
      const errors = [...wireErrors, ...consoleMessages(view, from), body].filter(text => pattern.test(text));
      deepStrictEqual(errors, []);
    }

    await scenario("Streaming deltas keep one answer row and Markdown node without flicker remounts", async () => {
      const session = await responsesSession("Roam stream flicker");
      const fromEvents = view.events.length;
      const fromResponses = services.responses.length;
      const scope = `[data-coding-session="${session}"]`;
      await view.evaluate(`(() => {
        const root = document.querySelector(${JSON.stringify(scope)}) ?? document.body;
        const answerNodes = new Set();
        const markdownNodes = new Set();
        let removedAnswers = 0;
        let removedMarkdowns = 0;
        let arriveAnimations = 0;
        const recordNode = (node) => {
          if (!(node instanceof Element)) return;
          if (node.matches("[data-transcript-answer]")) answerNodes.add(node);
          if (node.matches("[data-transcript-markdown]")) markdownNodes.add(node);
          for (const el of node.querySelectorAll("[data-transcript-answer]")) answerNodes.add(el);
          for (const el of node.querySelectorAll("[data-transcript-markdown]")) markdownNodes.add(el);
        };
        const recordRemoved = (node) => {
          if (!(node instanceof Element)) return;
          if (node.matches("[data-transcript-answer]") || node.querySelector("[data-transcript-answer]")) removedAnswers++;
          if (node.matches("[data-transcript-markdown]") || node.querySelector("[data-transcript-markdown]")) removedMarkdowns++;
        };
        const onAnimationStart = (event) => {
          if (String(event.animationName || "").includes("text-reveal-module_arrive")) arriveAnimations++;
        };
        const observer = new MutationObserver((records) => {
          for (const rec of records) {
            for (const node of rec.addedNodes) recordNode(node);
            for (const node of rec.removedNodes) recordRemoved(node);
          }
        });
        observer.observe(root, { childList: true, subtree: true });
        root.addEventListener("animationstart", onAnimationStart, true);
        window.__roamFlickerTracker = {
          stop() {
            observer.disconnect();
            root.removeEventListener("animationstart", onAnimationStart, true);
            recordNode(root);
            return {
              distinctAnswers: answerNodes.size,
              distinctMarkdowns: markdownNodes.size,
              removedAnswers,
              removedMarkdowns,
              arriveAnimations,
            };
          },
        };
      })()`);
      await typeAndSend("Roam stream flicker check");
      await waitFor("POST /v1/responses for stream flicker", () => services.responses[fromResponses]);
      await visibleText(view, transcript, "STREAM_FLICKER_DONE.");
      await view.until("streaming answer settles as final", async () =>
        await view.evaluate<boolean>(`document.querySelector('[data-transcript-answer="final"]')?.innerText.includes("STREAM_FLICKER_DONE.") === true`) ? true : undefined);
      const stats = await view.evaluate<{
        distinctAnswers: number;
        distinctMarkdowns: number;
        removedAnswers: number;
        removedMarkdowns: number;
        arriveAnimations: number;
      }>("window.__roamFlickerTracker.stop()");
      equal(stats.distinctAnswers, 1, `Expected 1 streaming answer row identity, got ${JSON.stringify(stats)}`);
      equal(stats.distinctMarkdowns, 1, `Expected 1 streaming Markdown node identity, got ${JSON.stringify(stats)}`);
      equal(stats.removedAnswers, 0, `Expected 0 removed answer rows during streaming, got ${JSON.stringify(stats)}`);
      equal(stats.removedMarkdowns, 0, `Expected 0 removed Markdown nodes during streaming, got ${JSON.stringify(stats)}`);
      ok(stats.arriveAnimations <= 1, `Expected at most 1 TextReveal arrive animation start, got ${JSON.stringify(stats)}`);
      const committed = await view.evaluate<string>(`document.querySelector('[data-transcript-answer="final"]').innerText`);
      for (let i = 1; i <= 28; i++) {
        ok(committed.includes(`Chunk${String(i).padStart(2, "0")}`), `Missing Chunk${String(i).padStart(2, "0")} in committed answer`);
      }
      ok(committed.includes("STREAM_FLICKER_DONE."));
      const errors = view.events.slice(fromEvents).flatMap(event => {
        if (event.method !== "Console.messageAdded") return [];
        const message = event.params?.message;
        return message?.level === "error" && message.source !== "network" ? [String(message.text ?? "")] : [];
      });
      deepStrictEqual(errors, [], "Browser console errors during streaming");
    });

    await scenario("Multi-step tool turn avoids duplicate assistant text and shows non-zero step duration", async () => {
      await responsesSession("Roam two-step tool turn");
      const fromResponses = services.responses.length;
      const countInTranscript = (needle: string) => view.evaluate<number>(
        `(document.querySelector(${JSON.stringify(transcript)})?.innerText ?? "").split(${JSON.stringify(needle)}).length - 1`,
      );
      await typeAndSend("Roam two-step tool turn");
      await waitFor("Step 1 POST /v1/responses", () => services.responses[fromResponses]);
      await visibleText(view, transcript, "STEP1_UNIQUE_TEXT");
      await waitFor("Step 2 POST /v1/responses", () => services.responses[fromResponses + 1]);
      const midState = await view.until("Step 2 tool actively running in transcript", async () => {
        const state = await view.evaluate<{ working: boolean; running: boolean; step1Count: number }>(`(() => {
          const root = document.querySelector(${JSON.stringify(transcript)});
          const text = root?.innerText ?? "";
          return {
            working: !!root?.querySelector('[data-transcript-working], [data-status="running"]'),
            running: !!root?.querySelector('[data-transcript-step-row][data-status="running"], [data-transcript-working]'),
            step1Count: text.split("STEP1_UNIQUE_TEXT").length - 1,
          };
        })()`);
        if (state.running || state.working) return state;
      });
      equal(midState.step1Count, 1, `STEP1_UNIQUE_TEXT duplicated while Step 2 tool ran: ${JSON.stringify(midState)}`);
      await waitFor("Step 3 final POST /v1/responses", () => services.responses[fromResponses + 2]);
      await visibleText(view, transcript, "STEP2_FINAL_ANSWER");
      equal(await countInTranscript("STEP1_UNIQUE_TEXT"), 1, "STEP1_UNIQUE_TEXT must appear exactly once after completion");
      equal(await countInTranscript("STEP2_FINAL_ANSWER"), 1, "STEP2_FINAL_ANSWER must appear exactly once after completion");
      const activityTexts = await view.evaluate<string[]>(
        `[...document.querySelectorAll('[data-transcript-activity]')].map(el => el.innerText.trim())`,
      );
      ok(activityTexts.length > 0, "Expected at least one completed tool-step summary");
      ok(activityTexts.some(text => /\b[1-9]\d*(?:\.\d+)?s\b/.test(text) && !/\b0s\b/.test(text)),
        `Expected non-zero completed step duration (e.g. 1s or 2s), got ${JSON.stringify(activityTexts)}`);
    });

    await scenario("Default unlimited turns complete 18 consecutive tool rounds cleanly", async () => {
      await responsesSession("Roam eighteen tool rounds");
      const fromResponses = services.responses.length;
      await typeAndSend("Roam eighteen tool rounds");
      await within((async () => {
        while (true) {
          const count = services.responses.length - fromResponses;
          if (count >= 19) return;
          await Bun.sleep(100);
        }
      })(), "19 /v1/responses rounds for 18 tool calls", 60_000);
      await within((async () => {
        while (true) {
          const found = await view.evaluate<boolean>(
            `document.querySelector(${JSON.stringify(transcript)})?.innerText.includes("EIGHTEEN_TURNS_DONE") === true`,
          );
          if (found) return;
          await Bun.sleep(100);
        }
      })(), "EIGHTEEN_TURNS_DONE in transcript", 30_000);
      equal(services.responses.length - fromResponses, 19, "Expected exactly 18 tool rounds + 1 final answer");
      const bodyText = await view.evaluate<string>("document.body.innerText");
      ok(!/agent turn limit reached/i.test(bodyText), `Unexpected turn-limit error in UI: ${bodyText.slice(-500)}`);
      ok(!/the answer failed/i.test(bodyText), `Unexpected answer-failed banner in UI: ${bodyText.slice(-500)}`);
    });

    await scenario("Cost detail and Session info load on their session-addressed Chord contracts", async () => {
      ok(imageSession, "Expected the completed image session");
      const from = view.events.length;
      await go(sessionPath(imageSession));
      await ui.click('[data-figure="cost"]');
      await shown('[data-figure-detail="cost"] [data-figure-headline]');
      await sawContract(from, "pi.sessions.session-spend");
      await ui.key("Escape");
      await ui.click("[data-coding-add]");
      await ui.text("Session info", "[data-coding-add-menu]");
      await shown("[data-debug-pane]");
      await shown("[data-debug-conversation-row]");
      await sawContract(from, "pi.debug.session-debug");
      await noUiErrors(from, /No greeted upstream|unsupported_contract/i);
    });

    await scenario("New Markdown Document edits emoji and persists through reload", async () => {
      const from = view.events.length;
      const session = await makeSession("Roam Markdown document");
      await go(sessionPath(session));
      await shown(sessionComposer(session));
      await ui.click("[data-coding-add]");
      await shown("[data-coding-add-menu]");
      await ui.click("[data-coding-add-new]");
      await ui.click('[data-things-make="pi.markdown-documents.document"]');
      await shown("[data-markdown-documents-view]");
      await ui.click("[data-markdown-documents-edit]");
      const editor = "[data-markdown-documents-editing] [data-text-editor]";
      await ui.clickShadow(editor, ".cm-content");
      const editable = `document.querySelector('${editor}')?.shadowRoot`;
      equal(await view.evaluate(`${editable}?.activeElement?.matches('.cm-content')`), true, "Markdown editor has keyboard focus");
      await ui.type("Plan ");
      await ui.paste("text/plain;charset=utf-8", Buffer.from("😀"));
      await view.until("emoji in the live Markdown editor", async () => await view.evaluate<boolean>(
        `${editable}?.querySelector('.cm-content')?.textContent === 'Plan 😀'`) ? true : undefined);
      await ui.click("[data-markdown-documents-done]");
      await visibleText(view, "[data-markdown-documents-text]", "Plan 😀");
      await reload("[data-markdown-documents-view]");
      await visibleText(view, "[data-markdown-documents-text]", "Plan 😀");
      await noUiErrors(from, /cursors\.on|unsupported_contract|No greeted upstream/i);
    });

    await scenario("Changes Branch compares against origin/main's merge base and stamps review now", async () => {
      const folder = join(env.HOME!, "review-repo");
      mkdirSync(folder);
      const git = (...args: string[]) => ui.command(["git", "-C", folder, "-c", "user.name=Roam E2E",
        "-c", "user.email=roam@example.test", ...args]);
      await git("init", "-q", "-b", "main");
      writeFileSync(join(folder, "plan.md"), "Shared baseline\n");
      await git("add", "plan.md");
      await git("commit", "-qm", "Shared baseline");
      const base = (await git("rev-parse", "HEAD")).trim();
      await git("checkout", "-qb", "roam-topic");
      writeFileSync(join(folder, "plan.md"), "Shared baseline\nOne topic change\n");
      await git("commit", "-qam", "Topic for review");
      const topic = (await git("rev-parse", "HEAD")).trim();
      await git("checkout", "-q", "main");
      writeFileSync(join(folder, "main-only.md"), "Remote-only change\n");
      await git("add", "main-only.md");
      await git("commit", "-qm", "Main moved since branching");
      // A real remote-tracking ref. No network is needed for merge-base.
      await git("update-ref", "refs/remotes/origin/main", "HEAD");
      await git("checkout", "-q", "roam-topic");
      writeFileSync(join(folder, "working-notes.md"), "Uncommitted working notes\n");
      await git("add", "working-notes.md");
      equal((await git("merge-base", "HEAD", "origin/main")).trim(), base);
      const session = await makeSession("Roam git review", undefined, "home", folder);
      await go(sessionPath(session));
      await ui.click("[data-coding-add]");
      await ui.text("Changes", "[data-coding-add-menu]");
      await ui.click('[data-vcs-scope="branch"]');
      await visibleText(view, "[data-vcs-branch]", "origin/main");
      if (await attr("[data-vcs-navigator]", "aria-expanded") === "false") await ui.click("[data-vcs-navigator]");
      await visibleText(view, `[data-vcs-revision="${topic}"]`, "Topic for review");
      ok(!await view.visible(`[data-vcs-revision="${base}"]`), "Merge base appeared as a topic commit");
      ok(!await view.evaluate<boolean>("document.querySelector('[data-vcs-pane]').innerText.includes('No base branch found')"));
      const section = '[data-vcs-file="plan.md"]';
      if (!await view.visible(section)) {
        if (await attr("[data-vcs-navigator]", "aria-expanded") === "false") await ui.click("[data-vcs-navigator]");
        await ui.click('[data-vcs-tree-file="plan.md"]');
      }
      await visibleText(view, section, "One topic change");
      ok(!await view.visible('[data-vcs-file="main-only.md"]'), "The diff includes a change from main after the fork");
      await ui.click(`${section} [data-vcs-line="new:2"]`);
      await ui.type("Review this topic line");
      await ui.click("[data-vcs-comment-save]");
      await visibleText(view, "[data-vcs-comment]", "Review this topic line");
      await visibleText(view, "[data-vcs-thread]", "now");
      ok(!await view.evaluate<boolean>("document.querySelector('[data-vcs-thread]').innerText.includes('20,774d')"));
    });

    const settingsError = /unsupported_contract|is not a function|No greeted upstream/i;
    const setting = (id: string) => `:is([data-things-row="${id}"], [data-things-kind-item="${id}"])`;
    const settingGroup = (kind: string) => `[data-things-kind-group="${kind}"]`;
    async function openSetting(id: string, content: string, group?: string) {
      await go(homeSettings);
      await shown("[data-things-workspace-settings]");
      if (group) {
        const fold = settingGroup(group);
        await shown(`${fold}, ${setting(id)}`);
        if (await attr(fold, "aria-expanded") === "false" && !await view.visible(setting(id))) await ui.click(fold);
      }
      await ui.click(setting(id));
      await shown(content);
    }

    await scenario("Owner Profile saves the edited name across reload", async () => {
      const from = view.events.length;
      await go(homeSettings);
      await ui.click("[data-account]");
      await ui.click('[data-me-section="profile"]');
      await ui.fill("[data-me-name-field]", "Roam test owner");
      await ui.key("Return");
      await visibleText(view, "[data-account]", "Roam test owner");
      await reload("[data-me-name-field]");
      equal(await view.evaluate("document.querySelector('[data-me-name-field]').value"), "Roam test owner");
      await noUiErrors(from, settingsError);
    });

    await scenario("Preferences Light, Dark and System synchronize with the web theme", async () => {
      const from = view.events.length;
      await go(homeSettings);
      await ui.click("[data-account]");
      await ui.click('[data-me-section="preferences"]');
      const theme = '[data-preference-choice="pi.chrome.theme"]';
      await shown(theme);
      const systemDark = await view.evaluate<boolean>("matchMedia('(prefers-color-scheme: dark)').matches");
      for (const choice of ["Light", "Dark", "System"]) {
        const scheme = choice === "System" ? null : choice.toLowerCase();
        await ui.click(theme);
        await ui.click(`[data-pick-option="${choice.toLowerCase()}"]`);
        const dark = scheme === null ? systemDark : scheme === "dark";
        const assertScheme = () => view.until(`${choice} applied to WPE and the page`, async () =>
          await view.evaluate<boolean>(`document.documentElement.getAttribute('data-color-scheme') === ${JSON.stringify(scheme)} &&
            matchMedia('(prefers-color-scheme: dark)').matches === ${dark}`) ? true : undefined);
        await assertScheme();
        await reload(theme);
        await assertScheme();
        await visibleText(view, theme, choice);
      }
      await noUiErrors(from, settingsError);
    });

    await scenario("Provider Refresh models retrieves and persists the new model catalog", async () => {
      const from = view.events.length;
      await openSetting("openai", "[data-providers-settings]", "pi.providers.openai");
      const before = services.refreshes.length;
      const previous = await attr("[data-providers-models-refreshed]", "data-providers-models-refreshed");
      await ui.click("[data-providers-refresh-models]");
      await waitFor("provider refresh reaches loopback catalog", () => services.refreshes[before]);
      const refreshed = await view.until("provider refresh timestamp updates", async () => {
        const value = await attr("[data-providers-models-refreshed]", "data-providers-models-refreshed");
        return value && value !== previous && Math.abs(Date.now() - Number(value)) < 60_000 ? value : undefined;
      });
      await reload("[data-providers-models-refreshed]");
      equal(await attr("[data-providers-models-refreshed]", "data-providers-models-refreshed"), refreshed);
      await ui.click("[data-providers-models-open]");
      await visibleText(view, "[data-providers-models-list]", "Roam catalog test model");
      await noUiErrors(from, settingsError);
    });

    await scenario("Defaults switches from high thinking to non-reasoning GPT-4.1", async () => {
      const from = view.events.length;
      const defaults = "[data-sessions-defaults]";
      const model = `${defaults} [data-providers-model-trigger]`;
      const thinking = `${defaults} [data-providers-thinking]`;
      await openSetting("defaults", defaults);
      await ui.click(model);
      await ui.click('[data-providers-group="openai"] [data-providers-model="o4-mini"]');
      await shown(thinking);
      await ui.click(thinking);
      await ui.click('[data-providers-level="high"]');
      await visibleText(view, thinking, "high");
      await ui.click(model);
      await ui.click('[data-providers-group="openai"] [data-providers-model="gpt-4.1"]');
      await visibleText(view, model, "GPT-4.1");
      await hidden(thinking);
      await reload(defaults);
      await visibleText(view, model, "GPT-4.1");
      await hidden(thinking);
      await noUiErrors(from, /Model unavailable|unsupported_contract|is not a function/i);
    });

    async function deleteSetting(id: string, content: string, group?: string) {
      await openSetting(id, content, group);
      await ui.click("[data-things-delete]");
      await ui.click("[data-things-confirm-delete] [data-things-confirm-go]");
      await hidden("[data-things-confirm-delete]");
      await go(homeSettings);
      await reload(setting("defaults"));
      if (group && await attr(settingGroup(group), "aria-expanded") === "false") await ui.click(settingGroup(group));
      ok(!await view.visible(setting(id)), `Deleted item ${id} returned at Settings after reload`);
    }

    await scenario("Settings deletes a disposable model provider", async () => {
      const from = view.events.length;
      const disposable = await makeProvider("compatible", "Roam disposable provider", "openai-completions");
      await deleteSetting(disposable, "[data-providers-settings]", "pi.providers.compatible");
      await noUiErrors(from, settingsError);
    });

    await scenario("Settings deletes a disposable MCP server", async () => {
      const from = view.events.length;
      const chord = await ownerPeer();
      const home = await chord.hold(workspace, { workspace: "home" });
      let tool: { thing: string };
      try {
        tool = await chord.call(home, 1, "make disposable MCP server", {
          kind: "pi.mcp.server", name: "Roam disposable MCP",
          input: { transport: { kind: "http", url: services.server.url.origin + "/mcp" } },
        });
      } finally {
        chord.release(home);
      }
      ok(tool.thing, "No disposable MCP server ID");
      await deleteSetting(tool.thing, "[data-mcp-settings]");
      await noUiErrors(from, settingsError);
    });

    await scenario("Workspace Settings Opens with selection persists across reload", async () => {
      const from = view.events.length;
      await go(homeSettings);
      const opensWith = "[data-things-opens-with] button";
      await ui.click(opensWith);
      await ui.click('[data-pick-option="app pi.home.app"]');
      await visibleText(view, opensWith, "Home");
      await reload(opensWith);
      await visibleText(view, opensWith, "Home");
      await noUiErrors(from, settingsError);
      await ui.click(opensWith);
      await ui.click('[data-pick-option="app pi.coding.app"]');
      await visibleText(view, opensWith, "Coding");
    });

    await scenario("Coding Tools configure both output limits and reload their saved values", async () => {
      const from = view.events.length;
      await openSetting("pi.tools.coding", "[data-tools-limits]");
      const limits = [["lines", "5,000 lines"], ["bytes", "100 KB"]];
      for (const [key, value] of limits) {
        const control = `[data-tools-limit="${key}"] button`;
        await ui.click(control);
        await ui.text(value);
        await visibleText(view, control, value);
      }
      await reload("[data-tools-limits]");
      for (const [key, value] of limits) await visibleText(view, `[data-tools-limit="${key}"] button`, value);
      await noUiErrors(from, settingsError);
    });

    for (const [name, id] of [["Skills", "pi.prompt.skills"], ["Templates", "pi.prompt.templates"],
      ["AGENTS.md", "pi.prompt.agents-files"], ["MCP files", "pi.mcp.files"]]) {
      await scenario(`${name} saves Agents in here can change this`, async () => {
        const from = view.events.length;
        const manage = '[data-switch="manage"]';
        const checked = () => attr(manage, "aria-checked");
        await openSetting(id, manage);
        await visibleText(view, 'label:has([data-switch="manage"])', "Agents in here can change this");
        const before = await checked();
        ok(before === "true" || before === "false", "Manage switch has no checked state");
        const flipped = before === "true" ? "false" : "true";
        await ui.click(manage);
        await view.until("manage switch saves", async () => await checked() === flipped ? true : undefined);
        await reload(manage);
        equal(await checked(), flipped);
        await noUiErrors(from, settingsError);
      });
    }

    await scenario("Workspace Share loads the owner and share controls", async () => {
      const from = view.events.length;
      await go("/w/home" + coding);
      await ui.click('[data-coding-pi-settings="off"]');
      await shown('[data-things-share-row="person/owner"]');
      await shown("[data-things-invite-open]");
      await noUiErrors(from, settingsError);
    });

    for (const [name, selector, ready, contract] of [
      ["All People", "people", "Manage access and sign-ins for this Ribo.", "people"],
      ["All Groups", "groups", "No groups yet", "groups"],
      ["All Invite Links", "links", "No open invite links", "invite-links"],
    ]) {
      await scenario(`${name} opens without unsupported_contract errors`, async () => {
        const from = view.events.length;
        await go(homeSettings);
        await ui.click(`[data-things-all-${selector}-open]`);
        await visibleText(view, "[role=dialog]", ready);
        await sawContract(from, "pi.things.all-" + contract);
        await noUiErrors(from, settingsError);
        await ui.key("Escape");
        await hidden("[role=dialog]");
      });
    }

    for (const [name, id, content, contract] of [
      ["This device", "local", '[data-ports-machine="local"]', "pi.ports.forwards-on"],
      ["Backup", "pi.backup.backup", "[data-backup-settings]", "pi.backup.backup"],
    ]) {
      await scenario(`${name} opens without unsupported_contract errors`, async () => {
        const from = view.events.length;
        await openSetting(id, content);
        await sawContract(from, contract);
        await noUiErrors(from, settingsError);
      });
    }

    await scenario("Keyboard Shortcuts opens without unsupported_contract errors", async () => {
      const from = view.events.length;
      await go(homeSettings);
      await ui.click("[data-account]");
      await ui.click('[data-me-section="keys"]');
      await shown("[data-keys-editor] [data-keys-list]");
      await noUiErrors(from, settingsError);
    });

    await scenario("Plugins opens Marrow Labs details, excludes Radius, and completes Check updates", async () => {
      const from = view.events.length;
      await go(homeSettings);
      await ui.click("[data-chrome-plugins-row]");
      await shown("[data-chrome-plugins]");
      equal(await view.visible('[data-chrome-plugin="radius"]'), false, "Radius plugin must not be present in 41-facet bundle");
      equal(await view.evaluate(`document.querySelectorAll('[data-chrome-plugin]').length > 0`), true, "Expected plugin list rows");
      await ui.click('[data-chrome-plugin="marrow-labs"]');
      await shown('[data-chrome-plugin-view="marrow-labs"] [data-chrome-plugin-facts]');
      await noUiErrors(from, settingsError);
      await ui.click("[data-chrome-plugin-up]");
      await ui.click("[data-chrome-plugins-check] button");
      await visibleText(view, '[data-chrome-plugins-check=""]', "Checked ");
      await sawContract(from, "pi.control.plugins");
      await noUiErrors(from, settingsError);
    });

    const findWidgetFrameContext = async (needle: string) => {
      const checked: string[] = [];
      return view.until(`sandboxed widget iframe context containing ${JSON.stringify(needle)}`, async () => {
        // Also inspect WebKit's Page resource tree in case a child frame was created without an executionContextCreated origin field.
        let childFrames: string[] = [];
        try {
          const tree = await view.command("Page.getResourceTree");
          const kids = (tree.frameTree as { childFrames?: { frame?: { id?: string; url?: string } }[] } | undefined)?.childFrames ?? [];
          childFrames = kids.map(k => `${k.frame?.id}:${k.frame?.url ?? ""}`);
        } catch {
          // Ignore if Page.getResourceTree is unavailable.
        }
        for (const ctx of [...view.contexts.values()].reverse()) {
          if (ctx.type === "internal") continue;
          try {
            const reply = await view.command("Runtime.evaluate", {
              contextId: ctx.id,
              expression: `({ origin: self.origin, text: document.body?.innerText ?? "", ready: document.readyState })`,
              returnByValue: true,
            });
            const value = reply.result?.value as { origin?: string; text?: string; ready?: string } | undefined;
            if (!reply.wasThrown && value?.origin === "null" && value.text?.includes(needle)) {
              return { contextId: ctx.id, origin: value.origin, text: value.text };
            }
            const tag = `${ctx.id}(frame=${ctx.frameId ?? "?"},orig=${value?.origin ?? "?"},len=${value?.text?.length ?? 0})`;
            if (!checked.includes(tag) && checked.length < 16) checked.push(tag);
          } catch (error) {
            const tag = `${ctx.id}:err=${String(error).slice(0, 80)}`;
            if (!checked.includes(tag) && checked.length < 16) checked.push(tag);
          }
        }
        if (childFrames.length > 0 && checked.length < 16) {
          const frameInfo = `frames=[${childFrames.join(",")}]`;
          if (!checked.includes(frameInfo)) checked.push(frameInfo);
        }
        return undefined;
      }).catch(async error => {
        const frameNet = view.events.filter(ev =>
          (ev.method === "Network.responseReceived" || ev.method === "Network.loadingFailed")
          && JSON.stringify(ev.params ?? {}).includes("pi.html-widgets")).map(ev => JSON.stringify(ev));
        const consoleErrs = view.events.filter(ev => ev.method === "Console.messageAdded")
          .slice(-10).map(ev => JSON.stringify(ev.params?.message ?? {}));
        throw new Error(`${error}\n  contexts=[${checked.join("; ")}]\n  allCtx=${JSON.stringify([...view.contexts.values()])}\n  frameNet=${JSON.stringify(frameNet.slice(-6))}\n  console=${JSON.stringify(consoleErrs)}`);
      });
    };

    const clickInWidgetFrame = async (contextId: number, innerSelector: string) => {
      const frameBox = await view.evaluate<{ left: number; top: number; innerHeight: number }>(
        `(() => {
          const r = document.querySelector("iframe[data-html-widgets-frame]")?.getBoundingClientRect();
          if (!r || r.width === 0 || r.height === 0) throw new Error("Widget iframe not visible");
          return { left: r.left, top: r.top, innerHeight };
        })()`,
      );
      const innerBox = await view.evaluateInContext<{ x: number; y: number }>(
        contextId,
        `(() => {
          const el = document.querySelector(${JSON.stringify(innerSelector)});
          if (!el) throw new Error("Missing element inside widget iframe: " + ${JSON.stringify(innerSelector)});
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`,
      );
      const screenX = Math.round(frameBox.left + innerBox.x);
      const screenY = Math.round(frameBox.top + innerBox.y + 720 - frameBox.innerHeight);
      await ui.screenClick(screenX, screenY);
    };

    let keithSession = "";
    let keithWidgetId = "";

    await scenario("Keith live agent widget creation and split-pane open via ShownThings", async () => {
      const session = await responsesSession("Roam Keith live widget");
      keithSession = session;
      const fromEvents = view.events.length;
      const fromResponses = services.responses.length;
      const chord = await ownerPeer();
      const shownHold = await chord.hold(shownThings, { session }, "session", { session });
      const eventStart = chord.eventLog.length;
      try {
        await typeAndSend("Roam Keith live widget");
        const firstRequest = await waitFor("POST /v1/responses for Keith widget", () => services.responses[fromResponses]);
        const toolNames = (firstRequest.tools ?? []).map(tool => tool.name);
        ok(toolNames.includes("pi__html_widgets__widget__make"),
          `Model request missing pi__html_widgets__widget__make; tools=${JSON.stringify(toolNames)}`);
        ok(toolNames.includes("pi__things__workspace__open"),
          `Model request missing pi__things__workspace__open; tools=${JSON.stringify(toolNames)}`);
        const makeTool = firstRequest.tools!.find(tool => tool.name === "pi__html_widgets__widget__make");
        const openTool = firstRequest.tools!.find(tool => tool.name === "pi__things__workspace__open");
        const makeReq = (makeTool?.parameters as { required?: string[] } | undefined)?.required ?? [];
        const openReq = (openTool?.parameters as { required?: string[] } | undefined)?.required ?? [];
        ok(makeReq.includes("name") && makeReq.includes("html"), `Unexpected make required fields: ${JSON.stringify(makeReq)}`);
        ok(openReq.includes("thing"), `Unexpected open required fields: ${JSON.stringify(openReq)}`);

        await waitFor("open tool round POST /v1/responses", () => services.responses[fromResponses + 1]);
        await waitFor("held final round POST /v1/responses", () => services.responses[fromResponses + 2]);
        const widgetId = services.getCreatedWidgetId();
        ok(widgetId.length > 0, "Expected created widget ID from make tool output");
        keithWidgetId = widgetId;

        // While the final answer is STILL HELD, WPE must open the split pane from the live ShownThings event.
        await shown("[data-html-widgets-view] iframe[data-html-widgets-frame]");
        const shownEvent = await waitFor("Wire v6 ShownThings slot 0 event", () =>
          chord.eventLog.slice(eventStart).find(ev =>
            ev.hold === shownHold.id && ev.member === 0 && (ev.value as { thing?: string } | undefined)?.thing === widgetId));
        deepStrictEqual(shownEvent.value, { thing: widgetId });

        const layout = await view.evaluate<{
          transcriptVisible: boolean;
          iframeVisible: boolean;
          txRight: number;
          fxLeft: number;
          src: string;
          sandbox: string;
          referrerPolicy: string;
        }>(`(() => {
          const tx = document.querySelector(${JSON.stringify(transcript)});
          const frame = document.querySelector("iframe[data-html-widgets-frame]");
          const tr = tx?.getBoundingClientRect();
          const fr = frame?.getBoundingClientRect();
          return {
            transcriptVisible: !!tr && tr.width > 0 && tr.height > 0,
            iframeVisible: !!fr && fr.width > 0 && fr.height > 0,
            txRight: tr?.right ?? 0,
            fxLeft: fr?.left ?? 0,
            src: frame?.getAttribute("src") ?? "",
            sandbox: frame?.getAttribute("sandbox") ?? "",
            referrerPolicy: frame?.getAttribute("referrerpolicy") ?? "",
          };
        })()`);
        equal(layout.transcriptVisible, true, "Transcript must remain visible alongside widget split pane");
        equal(layout.iframeVisible, true, "Widget iframe must be visible in split pane");
        ok(layout.txRight <= layout.fxLeft + 12,
          `Expected side-by-side split pane layout (transcript right=${layout.txRight}, iframe left=${layout.fxLeft})`);
        match(layout.src, /^\/x\/pi\.html-widgets\/frame\/[^/]+\/[^/]+\/1\?pi-roam-token=[A-Za-z0-9_-]{43}$/);
        ok(layout.sandbox.includes("allow-scripts") && layout.sandbox.includes("allow-modals"),
          `Expected sandbox allow-scripts allow-modals, got ${JSON.stringify(layout.sandbox)}`);
        ok(!layout.sandbox.includes("allow-same-origin"),
          `Widget iframe must not have allow-same-origin, got ${JSON.stringify(layout.sandbox)}`);
        equal(layout.referrerPolicy, "no-referrer");

        const frameCtx = await findWidgetFrameContext("Keith Widget Live");
        equal(frameCtx.origin, "null");
        ok(frameCtx.text.includes("Count: 0"), `Expected initial Count: 0 in iframe, got ${JSON.stringify(frameCtx.text)}`);
      } finally {
        services.finishWidgetTurn.resolve();
        chord.release(shownHold);
      }

      await visibleText(view, transcript, "KEITH_WIDGET_OPENED");
      const errors = view.events.slice(fromEvents).flatMap(event => {
        if (event.method !== "Console.messageAdded") return [];
        const message = event.params?.message;
        return message?.level === "error" && message.source !== "network" ? [String(message.text ?? "")] : [];
      });
      deepStrictEqual(errors, [], "Browser console errors during Keith widget creation");
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Live widget pi.state persists across reload and pi.send triggers follow-up turn", async () => {
      ok(keithSession && keithWidgetId, "Expected Keith widget from previous scenario");
      const chord = await ownerPeer();
      const frameCtx = await findWidgetFrameContext("Keith Widget Live");
      await clickInWidgetFrame(frameCtx.contextId, "#add");
      await findWidgetFrameContext("Count: 1");
      await clickInWidgetFrame(frameCtx.contextId, "#add");
      await findWidgetFrameContext("Count: 2");

      const readWidgetState = async () => {
        const held = await chord.hold(htmlWidget, { workspace: keithSession, thing: keithWidgetId });
        chord.release(held);
        for (const value of held.members.values()) {
          if (value && typeof value === "object" && "revision" in value && "value" in value) {
            return value as { value: Record<string, unknown>; revision: number };
          }
        }
        throw new Error(`Missing widgetState in hold snapshot: ${JSON.stringify([...held.members.entries()])}`);
      };
      const beforeReload = await waitFor("Wire widgetState count=2 revision=2", async () => {
        const st = await readWidgetState();
        return st.value.count === 2 && st.revision === 2 ? st : undefined;
      });
      deepStrictEqual(beforeReload, { value: { count: 2 }, revision: 2 });

      await reload(sessionComposer(keithSession));
      const afterReload = await readWidgetState();
      deepStrictEqual(afterReload, { value: { count: 2 }, revision: 2 });

      if (!await view.visible("[data-html-widgets-view]")) {
        await ui.click("[data-coding-add]");
        await shown("[data-coding-add-menu]");
        const itemSelector = `[data-coding-add-thing="${keithWidgetId}"]`;
        if (await view.visible(itemSelector)) {
          await ui.click(itemSelector);
        } else {
          // If the widget is already listed as an open tab header, click its tab; otherwise fail with menu DOM.
          const openTab = await view.evaluate<boolean>(`(() => {
            const tab = [...document.querySelectorAll("button, [role=tab]")].find(el =>
              el.getClientRects().length && el.textContent?.trim() === "Keith Counter"
              && !el.closest("[data-coding-add-menu]"));
            if (!tab) return false;
            tab.click();
            return true;
          })()`, true);
          if (!openTab) {
            const menuHtml = await view.evaluate<string>(
              `document.querySelector("[data-coding-add-menu]")?.innerHTML ?? "<no menu>"`);
            throw new Error(`Widget ${keithWidgetId} missing from add menu and open tabs: ${menuHtml}`);
          }
          if (await view.visible("[data-coding-add-menu]")) await ui.key("Escape");
        }
      }
      await shown("[data-html-widgets-view] iframe[data-html-widgets-frame]");
      const reloadedCtx = await findWidgetFrameContext("Count: 2");
      equal(reloadedCtx.origin, "null");

      const beforeSend = services.responses.length;
      await clickInWidgetFrame(reloadedCtx.contextId, "#send");
      await shown("[data-html-widgets-send]");
      await visibleText(view, "[data-html-widgets-send]", "Keith Counter");
      const sendReq = await waitFor("follow-up POST /v1/responses for <widget-send>", () =>
        services.responses.slice(beforeSend).find(req =>
          JSON.stringify(req.input.findLast(item => item.role === "user")).includes("<widget-send ")));
      const userText = JSON.stringify(sendReq.input.findLast(item => item.role === "user"));
      ok(userText.includes(`widget=\\"${keithWidgetId}\\"`) || userText.includes(`widget="${keithWidgetId}"`),
        `Expected widget id in <widget-send> prompt, got ${userText}`);
      ok(userText.includes("count") && userText.includes("2"), `Expected JSON count=2 in <widget-send> prompt, got ${userText}`);
      await visibleText(view, transcript, "WIDGET_SEND_ACK");
    });

    await scenario("Human + New -> Widget opens live sandboxed iframe", async () => {
      const fromEvents = view.events.length;
      const session = await makeSession("Roam human widget make");
      await go(sessionPath(session));
      await shown(sessionComposer(session));
      await ui.click("[data-coding-add]");
      await shown("[data-coding-add-menu]");
      await ui.click("[data-coding-add-new]");
      await ui.click('[data-things-make="pi.html-widgets.widget"]');
      await shown("[data-html-widgets-make] textarea");
      await ui.click("[data-things-make-name-open]");
      const nameInput = "[data-things-make-name]";
      await shown(nameInput);
      await ui.shortcut("ctrl", "a");
      await ui.key("BackSpace");
      await ui.type("Manual Smoke Widget");
      await ui.key("Return");
      const manualHtml = "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><h1 id=\"manual\">Manual Widget Rendered</h1></body></html>";
      const htmlArea = "[data-html-widgets-make] textarea";
      await ui.click(htmlArea);
      await view.until("widget HTML textarea focused", async () =>
        await view.evaluate<boolean>(`document.activeElement?.matches(${JSON.stringify(htmlArea)}) === true`)
          ? true : undefined);
      await ui.paste("text/plain", Buffer.from(manualHtml));
      await view.until("HTML body entered into widget textarea", async () =>
        await view.evaluate<boolean>(
          `document.querySelector(${JSON.stringify(htmlArea)})?.value.includes("Manual Widget Rendered") === true`)
          ? true : undefined).catch(async error => {
        const diag = await view.evaluate<{ active: string; value: string; hasFocus: boolean }>(
          `({ active: document.activeElement?.tagName + ":" + (document.activeElement?.className ?? ""), value: document.querySelector(${JSON.stringify(htmlArea)})?.value ?? "<none>", hasFocus: document.hasFocus() })`);
        throw new Error(`${error}\n  textareaDiag=${JSON.stringify(diag)}`);
      });
      await ui.click("[data-things-make-go]");
      await shown("[data-html-widgets-view] iframe[data-html-widgets-frame]");
      const src = await attr("iframe[data-html-widgets-frame]", "src");
      match(src ?? "", /^\/x\/pi\.html-widgets\/frame\/[^/]+\/[^/]+\/1\?pi-roam-token=[A-Za-z0-9_-]{43}$/);
      const ctx = await findWidgetFrameContext("Manual Widget Rendered");
      equal(ctx.origin, "null");
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Desktop shell zoom and find-in-page shortcuts keep focus without GLib criticals", async () => {
      const session = await makeSession("Roam shell zoom and find");
      await go(sessionPath(session));
      await shown(sessionComposer(session));
      const stderrStart = desktop.stderr.length;
      const metrics = () => view.evaluate<{ innerWidth: number; dpr: number }>(
        "({ innerWidth: window.innerWidth, dpr: window.devicePixelRatio })");
      const base = await metrics();
      const baseShot = await ui.screenshot("shell-zoom-base.ppm", "0,48 1280x672");
      await ui.shortcut("ctrl", "equal");
      await ui.shortcut("ctrl", "equal");
      const zoomed = await view.until("Ctrl+= zooms the WPE page", async () => {
        const cur = await metrics();
        if (cur.innerWidth !== base.innerWidth || cur.dpr !== base.dpr) return { cur, changed: "metrics" };
        const shot = await ui.screenshot("shell-zoom-in.ppm", "0,48 1280x672");
        if (!shot.equals(baseShot)) return { cur, changed: "pixels" };
      });
      ok(zoomed, "Expected Ctrl+= to zoom WPE viewport");
      await ui.shortcut("ctrl", "0");
      await view.until("Ctrl+0 resets WPE zoom", async () => {
        const cur = await metrics();
        return cur.innerWidth === base.innerWidth && cur.dpr === base.dpr ? true : undefined;
      });

      await ui.click(field);
      const findRegion = "890,48 390x64";
      const beforeFind = await ui.screenshot("shell-find-before.ppm", findRegion);
      await ui.shortcut("ctrl", "f");
      const openedFind = await view.until("native find bar opens on Ctrl+F", async () => {
        const shot = await ui.screenshot("shell-find-open.ppm", findRegion);
        return !shot.equals(beforeFind) ? shot : undefined;
      });
      await ui.type("Roam");
      await view.until("native find bar accepts query text", async () => {
        const shot = await ui.screenshot("shell-find-typed.ppm", findRegion);
        return !shot.equals(openedFind) ? true : undefined;
      });
      await ui.key("Escape");
      await view.until("Escape closes native find bar", async () => {
        const shot = await ui.screenshot("shell-find-closed.ppm", findRegion);
        return shot.equals(beforeFind) ? true : undefined;
      });
      // Focus must return to WPE without clicking the composer again.
      await ui.type("AFTER_ESC");
      await visibleText(view, field, "AFTER_ESC");

      desktop.assertAlive();
      const addedStderr = desktop.stderr.slice(stderrStart);
      ok(!/(?:GLib|GObject|WebKit|Gtk)-CRITICAL|CRITICAL\s*\*\*/i.test(addedStderr),
        `Unexpected GLib/WebKit criticals:\n${addedStderr}`);
    });

    await scenario("Wave 2 live Canvas creation, agent drawing, and split-pane open", async () => {
      const session = await responsesSession("Roam Wave2 canvas board");
      const fromEvents = view.events.length;
      const fromResponses = services.responses.length;
      const chord = await ownerPeer();
      const shownHold = await chord.hold(shownThings, { session }, "session", { session });
      const eventStart = chord.eventLog.length;
      try {
        await typeAndSend("Roam Wave2 canvas board");
        const firstRequest = await waitFor("POST /v1/responses for Wave 2 canvas", () => services.responses[fromResponses]);
        const toolNames = (firstRequest.tools ?? []).map(tool => tool.name);
        ok(toolNames.includes("pi__canvas__board__make"),
          `Model request missing pi__canvas__board__make; tools=${JSON.stringify(toolNames)}`);
        ok(toolNames.includes("pi__canvas__board__draw"),
          `Model request missing pi__canvas__board__draw; tools=${JSON.stringify(toolNames)}`);
        ok(toolNames.includes("pi__things__workspace__open"),
          `Model request missing pi__things__workspace__open; tools=${JSON.stringify(toolNames)}`);

        await waitFor("canvas draw round POST /v1/responses", () => services.responses[fromResponses + 1]);
        await waitFor("canvas open round POST /v1/responses", () => services.responses[fromResponses + 2]);
        const boardId = services.getCreatedCanvasBoardId();
        ok(boardId.length > 0, "Expected created canvas board ID from make tool output");

        const shownEvent = await waitFor("Wire v6 ShownThings slot 0 event for canvas board", () =>
          chord.eventLog.slice(eventStart).find(ev =>
            ev.hold === shownHold.id && ev.member === 0 && (ev.value as { thing?: string } | undefined)?.thing === boardId));
        deepStrictEqual(shownEvent.value, { thing: boardId });

        await shown("[data-canvas]");
        await visibleText(view, transcript, "WAVE2_CANVAS_DONE");

        const layout = await view.evaluate<{ transcriptVisible: boolean; canvasVisible: boolean; txRight: number; cxLeft: number }>(`(() => {
          const tx = document.querySelector(${JSON.stringify(transcript)});
          const cv = document.querySelector("[data-canvas]");
          const tr = tx?.getBoundingClientRect();
          const cr = cv?.getBoundingClientRect();
          return {
            transcriptVisible: !!tr && tr.width > 0 && tr.height > 0,
            canvasVisible: !!cr && cr.width > 0 && cr.height > 0,
            txRight: tr?.right ?? 0,
            cxLeft: cr?.left ?? 0,
          };
        })()`);
        equal(layout.transcriptVisible, true, "Transcript must remain visible alongside canvas split pane");
        equal(layout.canvasVisible, true, "Canvas pane must be visible in split pane");
        ok(layout.txRight <= layout.cxLeft + 12,
          `Expected side-by-side split pane layout (transcript right=${layout.txRight}, canvas left=${layout.cxLeft})`);

        const readBoardItems = async () => {
          const held = await chord.hold(canvasBoard, { workspace: session, thing: boardId });
          chord.release(held);
          const itemsSlot = held.members.get(1) as { rows?: { id: string; body?: { kind?: string; text?: string } }[] } | undefined;
          ok(itemsSlot && Array.isArray(itemsSlot.rows), `Missing pi.canvas.board items slot 1: ${JSON.stringify([...held.members.entries()])}`);
          return itemsSlot.rows;
        };
        const beforeReload = await readBoardItems();
        ok(beforeReload.some(it => it.id === "w2rect" && it.body?.kind === "rect"),
          `Expected drawn rect w2rect on board, got ${JSON.stringify(beforeReload)}`);
        ok(beforeReload.some(it => it.id === "w2text" && it.body?.kind === "text" && it.body?.text === "CANVAS_WAVE2_ITEM"),
          `Expected drawn text w2text on board, got ${JSON.stringify(beforeReload)}`);

        await reload(sessionComposer(session));
        const afterReload = await readBoardItems();
        ok(afterReload.some(it => it.id === "w2rect") && afterReload.some(it => it.id === "w2text" && it.body?.text === "CANVAS_WAVE2_ITEM"),
          `Canvas items did not persist across reload: ${JSON.stringify(afterReload)}`);

        const consoleErrs = view.events.slice(fromEvents).flatMap(event => {
          if (event.method !== "Console.messageAdded") return [];
          const message = event.params?.message;
          return message?.level === "error" && message.source !== "network" ? [String(message.text ?? "")] : [];
        });
        deepStrictEqual(consoleErrs, [], "Browser console errors during Wave 2 canvas scenario");
        await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
      } finally {
        chord.release(shownHold);
      }
    });

    await scenario("Wave 2 multi-conversation subagents UI binds non-1 conversation", async () => {
      const session = await responsesSession("Roam Wave2 subagent spawn");
      const fromEvents = view.events.length;
      const fromResponses = services.responses.length;
      const chord = await ownerPeer();

      const listHold = await chord.hold(thingsList, { workspace: session, kind: "pi.sessions.agent", from: "here" });
      const wsThings = (listHold.members.get(0) as { rows?: { thing: string; kind: string }[] } | undefined)?.rows ?? [];
      chord.release(listHold);
      const agentThing = wsThings.find(row => row.kind === "pi.sessions.agent")?.thing;
      ok(agentThing, `Expected pi.sessions.agent thing in session ${session}, got ${JSON.stringify(wsThings)}`);

      await typeAndSend("Roam Wave2 subagent spawn");
      const firstRequest = await waitFor("POST /v1/responses for subagent spawn", () => services.responses[fromResponses]);
      const toolNames = (firstRequest.tools ?? []).map(tool => tool.name);
      ok(toolNames.includes("pi__subagents__tools__spawn"),
        `Model request missing pi__subagents__tools__spawn; tools=${JSON.stringify(toolNames)}`);
      await waitFor("subagent spawn parent follow-up round", () => services.responses[fromResponses + 1]);
      await visibleText(view, transcript, "WAVE2_SUBAGENT_PARENT_DONE");

      const subInfo = await waitFor("pi.sessions.agent publishes spawned subagent row", async () => {
        const held = await chord.hold(sessionAgent, { workspace: session, thing: agentThing });
        chord.release(held);
        const convs = (held.members.get(1) as { rows?: { conversation: string; name?: string }[] } | undefined)?.rows ?? [];
        const subs = (held.members.get(7) as { rows?: { conversation: string; name?: string }[] } | undefined)?.rows ?? [];
        const subRow = subs.find(r => r.conversation !== "1") ?? convs.find(r => r.conversation !== "1");
        if (subRow) return { subRow, convs, subs, members: [...held.members.entries()] };
      }).catch(error => {
        throw new Error(`${error}; spawnOutput=${services.getSpawnedSubagentOutput()}`);
      });

      const subConvId = subInfo.subRow.conversation;
      ok(subConvId && subConvId !== "1", `Expected non-"1" subagent conversation id, got ${JSON.stringify(subInfo.subRow)}`);
      ok(subInfo.convs.some(r => r.conversation === subConvId),
        `pi.sessions.agent conversations slot 1 missing ${subConvId}: ${JSON.stringify(subInfo.convs)}`);

      const subConvHold = await chord.hold(conversation, { session, conversation: subConvId }, "session", { session });
      try {
        const entries = await chord.call<{ items: unknown[]; more: boolean }>(
          subConvHold, 1, "Subagent AgentConversation.entries", { limit: 10 });
        ok(Array.isArray(entries.items), `Expected entries array for subagent conversation ${subConvId}`);
      } finally {
        chord.release(subConvHold);
      }

      const consoleErrs = view.events.slice(fromEvents).flatMap(event => {
        if (event.method !== "Console.messageAdded") return [];
        const message = event.params?.message;
        return message?.level === "error" && message.source !== "network" ? [String(message.text ?? "")] : [];
      });
      deepStrictEqual(consoleErrs, [], "Browser console errors during Wave 2 subagent scenario");
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Wave 2 Roam agent toolsets advertised and markdown doc opens in WPE", async () => {
      const session = await responsesSession("Roam Wave2 markdown toolset");
      const fromEvents = view.events.length;
      const fromResponses = services.responses.length;
      const chord = await ownerPeer();
      const shownHold = await chord.hold(shownThings, { session }, "session", { session });
      const eventStart = chord.eventLog.length;
      try {
        await typeAndSend("Roam Wave2 markdown toolset");
        const firstRequest = await waitFor("POST /v1/responses for Wave 2 toolsets", () => services.responses[fromResponses]);
        const toolNames = (firstRequest.tools ?? []).map(tool => tool.name);
        for (const required of [
          "pi__markdown_documents__document__make",
          "pi__terminals__tools__open",
          "pi__vcs__tools__comments",
          "pi__context__tools__search",
          "pi__ports__forwards__list",
        ]) {
          ok(toolNames.includes(required),
            `Model request missing Wave 2 tool ${required}; tools=${JSON.stringify(toolNames)}`);
        }

        await waitFor("markdown doc open round POST /v1/responses", () => services.responses[fromResponses + 1]);
        const docId = services.getCreatedMarkdownDocId();
        ok(docId.length > 0, "Expected created markdown document ID from make tool output");

        const shownEvent = await waitFor("Wire v6 ShownThings slot 0 event for markdown doc", () =>
          chord.eventLog.slice(eventStart).find(ev =>
            ev.hold === shownHold.id && ev.member === 0 && (ev.value as { thing?: string } | undefined)?.thing === docId));
        deepStrictEqual(shownEvent.value, { thing: docId });

        await shown("[data-markdown-documents-view]");
        await visibleText(view, "[data-markdown-documents-text]", "MARROW_DOC_BODY");
        await visibleText(view, transcript, "WAVE2_DOC_DONE");

        const consoleErrs = view.events.slice(fromEvents).flatMap(event => {
          if (event.method !== "Console.messageAdded") return [];
          const message = event.params?.message;
          return message?.level === "error" && message.source !== "network" ? [String(message.text ?? "")] : [];
        });
        deepStrictEqual(consoleErrs, [], "Browser console errors during Wave 2 markdown toolset scenario");
        await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
      } finally {
        chord.release(shownHold);
      }
    });

    await scenario("Wave 2 workspace @ file mention expands actual workspace file content", async () => {
      const wsDir = join(env.HOME!, "wave2-mention-ws");
      mkdirSync(wsDir, { recursive: true });
      const wsFile = join(wsDir, "workspace-secret.txt");
      const marker = "MARROW_WORKSPACE_MENTION_PAYLOAD_42";
      writeFileSync(wsFile, `Line one\n${marker}\n`);
      ok(!wsFile.includes(join(dataDir, "uploads")), "Workspace mention file must not be under $data/uploads/");

      const session = await makeSession("Roam Wave2 workspace mention",
        { provider: await responsesProvider(), model: "gpt-4.1", thinking: "off" }, "home", wsDir);
      const fromResponses = services.responses.length;
      const fromEvents = view.events.length;
      await inspectConversation(session, async (chord, hold) => {
        await chord.call(hold, 2, "AgentConversation.submit with workspace @ mention", {
          parts: [
            "Read ",
            {
              kind: "mention",
              type: "pi.files.file",
              label: "workspace-secret.txt",
              subject: { machine: "local", path: wsFile },
            },
          ],
          whenBusy: "steer",
          to: "agent",
          requestId: randomUUID(),
        });
      });

      const req = await waitFor("POST /v1/responses containing expanded workspace mention", () => services.responses[fromResponses]);
      const reqText = JSON.stringify(req.input);
      ok(reqText.includes(marker),
        `Expected workspace file content ${marker} in /v1/responses request, got: ${reqText.slice(0, 1200)}`);
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Wave 2 local port-forward HTTP reverse proxy serves auth 200 and rejects unauth 401", async () => {
      const fromEvents = view.events.length;
      const proxyBody = "MARROW_PORT_PROXY_OK";
      const upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/hello") {
            return new Response(proxyBody, { status: 200, headers: { "content-type": "text/plain" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      const chord = await ownerPeer();
      let forwardId = "";
      let fwdHold: Bound | undefined;
      try {
        fwdHold = await chord.hold(portsForwardsOn, { workspace: "home", machine: "local" });
        const statusSlot = fwdHold.members.get(1) as { kind?: string } | undefined;
        equal(statusSlot?.kind, "ready", `Expected ready port-forward carrier on local, got ${JSON.stringify(statusSlot)}`);

        const opened = await chord.callSlot<{
          forward: string; port: number; name: string; public: boolean; url: string; publicUrl: string | null;
        }>(fwdHold, 1, "pi.ports.forwards-on.open", {
          port: upstream.port, name: "wave2-proxy", public: false,
        });
        forwardId = opened.forward;
        match(forwardId, /^[a-z0-9]{1,24}$/, `Invalid ForwardId ${JSON.stringify(forwardId)}`);
        equal(opened.url, `${origin}/x/pi.ports/${forwardId}/`);
        equal(opened.public, false);
        equal(opened.publicUrl, null);

        const targetUrl = `${origin}/x/pi.ports/${forwardId}/hello`;
        const unauthResp = await http(targetUrl);
        await responseText(unauthResp, 401, "unauthenticated port-forward request");

        const token = await view.evaluate<string>("localStorage.getItem('pi.sign-in')");
        ok(token, "Expected owner sign-in token in WebKit storage");
        const authResp = await http(targetUrl, { headers: { Authorization: `Bearer ${token}` } });
        const authBody = await responseText(authResp, 200, "authenticated port-forward request");
        equal(authBody, proxyBody);

        await chord.callSlot(fwdHold, 0, "pi.ports.forwards-on.close", { forward: forwardId });
        forwardId = "";
        await noUiErrors(fromEvents, /unsupported_contract|No port forward carrier/i);
      } finally {
        if (fwdHold && forwardId) {
          try {
            await chord.callSlot(fwdHold, 0, "cleanup port forward", { forward: forwardId });
          } catch {
            // Ignore cleanup failure if already closed.
          }
        }
        if (fwdHold) chord.release(fwdHold);
        await upstream.stop(true);
      }
    });

    await scenario("Wave 3 Ribo branding, Mitosis hero lockup, and zero Radius or Pi Roam leaks", async () => {
      const fromEvents = view.events.length;
      await go("/w/home?app=pi.home.app");
      await shown("[data-home-app]");
      await shown("[data-home-hero]");
      const title = await view.evaluate<string>("document.title");
      ok(title.includes("Ribo"), `Expected document.title to contain Ribo, got ${JSON.stringify(title)}`);
      ok(!title.includes("Pi Roam"), `document.title leaked Pi Roam: ${JSON.stringify(title)}`);

      const webmanifest = JSON.parse(await responseText(await http(origin + "/manifest.webmanifest"), 200, "manifest.webmanifest")) as {
        name?: string; short_name?: string;
      };
      equal(webmanifest.name, "Ribo");
      equal(webmanifest.short_name, "Ribo");

      const liveManifest = JSON.parse(await responseText(await http(origin + "/manifest.json"), 200, "manifest.json")) as {
        set: { plugins: { name: string }[] };
        assets?: unknown[];
      };
      equal(liveManifest.set.plugins.length, 41, `Expected 41 plugins in /manifest.json, got ${liveManifest.set.plugins.length}`);
      ok(!liveManifest.set.plugins.some(p => p.name.toLowerCase().includes("radius")), "Radius plugin leaked into /manifest.json");
      const assetText = JSON.stringify(liveManifest.assets ?? []);
      ok(!/radius\.[0-9a-f]+\.js/i.test(assetText), "radius.*.js asset leaked into /manifest.json");

      const bodyText = await view.evaluate<string>("document.body?.innerText ?? ''");
      ok(!bodyText.includes("Pi Roam"), `Home body leaked Pi Roam: ${bodyText.slice(0, 600)}`);
      ok(!bodyText.includes("Sign in with Radius"), `Home body leaked Sign in with Radius: ${bodyText.slice(0, 600)}`);

      const heroInfo = await view.evaluate<{ label: string | null; hasGraphic: boolean; w: number; h: number }>(`(() => {
        const hero = document.querySelector("[data-home-hero]");
        const heading = hero?.querySelector("h1");
        const graphic = hero?.querySelector("svg, canvas");
        const rect = graphic?.getBoundingClientRect();
        return {
          label: heading?.getAttribute("aria-label") ?? null,
          hasGraphic: !!graphic,
          w: rect?.width ?? 0,
          h: rect?.height ?? 0,
        };
      })()`);
      equal(heroInfo.label, "Ribo", `Expected Ribo hero heading, got ${JSON.stringify(heroInfo)}`);
      ok(heroInfo.hasGraphic && heroInfo.w > 0 && heroInfo.h > 0, `Hero/Mitosis lockup did not render cleanly: ${JSON.stringify(heroInfo)}`);

      const consoleErrs = view.events.slice(fromEvents).flatMap(event => {
        if (event.method !== "Console.messageAdded") return [];
        const message = event.params?.message;
        return message?.level === "error" && message.source !== "network" ? [String(message.text ?? "")] : [];
      });
      deepStrictEqual(consoleErrs, [], "Browser console errors on Ribo Home hero");
    });

    await scenario("Wave 3 pi.secrets vault, pi.public-address.address, and guest invite HTTP redemption", async () => {
      const fromEvents = view.events.length;
      const chord = await ownerPeer();

      const recHold = await chord.hold(secretsRecovery);
      try {
        const recoveryKey = await chord.callSlot<string>(recHold, 0, "pi.secrets.recovery.recoveryKey", {});
        ok(typeof recoveryKey === "string" && recoveryKey.length >= 16, `Unexpected recovery key: ${JSON.stringify(recoveryKey)}`);
      } finally {
        chord.release(recHold);
      }

      const vaultHold = await chord.hold(secretsVaultSettings);
      try {
        const putRes = await chord.callSlot<{ stored: boolean }>(vaultHold, 0, "vault-settings put", {
          action: { kind: "put", thing: "w3-e2e-secret", token: "api_key", value: "w3-secret-payload-99" },
        });
        deepStrictEqual(putRes, { stored: true });
        const revRes = await chord.callSlot<{ value: string }>(vaultHold, 0, "vault-settings reveal", {
          action: { kind: "reveal", thing: "w3-e2e-secret", token: "api_key" },
        });
        deepStrictEqual(revRes, { value: "w3-secret-payload-99" });
        const invRes = await chord.callSlot<string>(vaultHold, 1, "vault-settings inventory", {});
        ok(invRes.includes("w3-e2e-secret"), `Vault inventory missing w3-e2e-secret: ${invRes}`);
        const delRes = await chord.callSlot<{ deleted: boolean }>(vaultHold, 0, "vault-settings delete", {
          action: { kind: "delete", thing: "w3-e2e-secret", token: "api_key" },
        });
        deepStrictEqual(delRes, { deleted: true });
      } finally {
        chord.release(vaultHold);
      }

      const paHold = await chord.hold(publicAddress, { workspace: "home", thing: "pi.public-address.address" });
      try {
        const added = await chord.callSlot<string[]>(paHold, 0, "public-address add", { add: ["ribo-e2e.example.com"] });
        ok(added.includes("ribo-e2e.example.com"), `Expected added host, got ${JSON.stringify(added)}`);
      } finally {
        chord.release(paHold);
      }
      const paCheck = await chord.hold(publicAddress, { workspace: "home", thing: "pi.public-address.address" });
      try {
        ok((paCheck.members.get(1) as string[]).includes("ribo-e2e.example.com"), "public-address host did not persist");
        const cleared = await chord.callSlot<string[]>(paCheck, 0, "public-address remove", { remove: ["ribo-e2e.example.com"] });
        deepStrictEqual(cleared, []);
      } finally {
        chord.release(paCheck);
      }

      const home = await chord.hold(workspace, { workspace: "home" });
      let inviteUrl = "";
      try {
        const created = await chord.callSlot<{ invite: string; url: string }>(home, 1, "workspace createInvite", {
          role: "member", uses: 1, expires: 604800000, note: "Wave 3 E2E guest invite",
        });
        ok(created.invite && created.url, `Invalid createInvite result: ${JSON.stringify(created)}`);
        inviteUrl = created.url;
      } finally {
        chord.release(home);
      }
      const hashAt = inviteUrl.indexOf("#");
      ok(hashAt > 0, `Invite URL missing fragment token: ${inviteUrl}`);
      const inviteToken = inviteUrl.slice(hashAt + 1);

      const inviteHtml = await responseText(await http(`${origin}/_pi-roam/invite/${inviteToken}`), 200, "GET /_pi-roam/invite/<token>");
      ok(inviteHtml.includes("Ribo"), "Invite HTML missing Ribo branding");
      ok(!inviteHtml.includes("Pi Roam"), "Invite HTML leaked Pi Roam branding");

      const redeemGuest = () => http(`${origin}/_pi-roam/invite/`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: origin },
        body: JSON.stringify({ token: inviteToken, name: "Wave3 Guest" }),
      });
      const redeemed = JSON.parse(await responseText(await redeemGuest(), 200, "POST /_pi-roam/invite/ guest redeem")) as {
        token: string; open: string;
      };
      ok(typeof redeemed.token === "string" && redeemed.token.length > 0, "Guest redeem missing token");
      ok(redeemed.open.startsWith("/w/"), `Guest redeem open path unexpected: ${redeemed.open}`);

      const guestWho = JSON.parse(await responseText(
        await http(`${origin}/_pi-roam/signed-in`, { headers: { Authorization: `Bearer ${redeemed.token}` } }),
        200,
        "guest signed-in check",
      )) as { person: string };
      ok(guestWho.person && guestWho.person !== "owner", `Expected distinct guest person, got ${JSON.stringify(guestWho)}`);

      const replayText = await responseText(await redeemGuest(), 403, "POST /_pi-roam/invite/ replay rejected");
      ok(replayText.includes("refused"), `Expected refused payload on replay, got ${replayText}`);

      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Wave 3 pi.ssh.* contracts and pi.environments.machines include local and SSH host", async () => {
      const fromEvents = view.events.length;
      const sshDir = join(env.HOME!, ".ssh");
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(join(sshDir, "config"), "Host wave3-e2e-alias\n  HostName 10.0.0.42\nHost *\n  User ignored\n");

      const chord = await ownerPeer();
      const cfgHold = await chord.hold(sshConfigHosts);
      try {
        const hosts = await chord.callSlot<{ alias: string }[]>(cfgHold, 0, "pi.ssh.config-hosts.list", {});
        ok(hosts.some(h => h.alias === "wave3-e2e-alias"), `Missing wave3-e2e-alias in SSH config hosts: ${JSON.stringify(hosts)}`);
      } finally {
        chord.release(cfgHold);
      }

      const home = await chord.hold(workspace, { workspace: "home" });
      let sshId = "";
      try {
        const created = await chord.call<{ thing: string }>(home, 1, "make SSH host", {
          kind: "pi.ssh.host",
          name: "Wave3 SSH Box",
          input: { address: { host: "127.0.0.1", port: 1, user: "dev" }, hostKeys: [], signIn: { kind: "system" } },
        });
        sshId = created.thing;
        ok(sshId.length > 0, "Expected created SSH host thing id");
      } finally {
        chord.release(home);
      }

      const hostHold = await chord.hold(sshHost, { workspace: "home", thing: sshId });
      let hostState = "";
      try {
        hostState = JSON.stringify([...hostHold.members.values()]);
      } finally {
        chord.release(hostHold);
      }

      const tgtHold = await chord.hold(sshTargets, { workspace: "home", machine: sshId });
      try {
        const target = await chord.callSlot<{ host: string; port: number; user?: string; signIn: string }>(
          tgtHold, 0, "pi.ssh.targets.target", { machine: sshId });
        deepStrictEqual(target, { host: "127.0.0.1", port: 1, user: "dev", signIn: "system" });
      } finally {
        chord.release(tgtHold);
      }

      const machHold = await chord.hold(environmentsMachines, { workspace: "home" });
      try {
        const machJson = JSON.stringify([...machHold.members.values()]);
        ok(machJson.includes('"local"'), `pi.environments.machines missing local: ${machJson}`);
        ok(machJson.includes(sshId) && machJson.includes("Wave3 SSH Box"),
          `pi.environments.machines missing SSH host ${sshId}: ${machJson}`);
      } finally {
        chord.release(machHold);
      }

      ok(hostState.includes("127.0.0.1") && hostState.includes("Wave3 SSH Box"),
        `Unexpected pi.ssh.host state (expected name "Wave3 SSH Box"): ${hostState}`);

      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Wave 3 pi.agent-to-agent, pi.model-tools, pi.docs Wire v6 and agent toolset discovery", async () => {
      const session = await responsesSession("Roam Wave3 toolsets");
      const fromEvents = view.events.length;
      const fromResponses = services.responses.length;
      const chord = await ownerPeer();

      const a2aHold = await chord.hold(a2aMessages, { workspace: "home", thing: "pi.agent-to-agent.messages" });
      try {
        const listed = await chord.callSlot<{ sessions: unknown[] }>(
          a2aHold, 1, "pi.agent-to-agent.messages.list", { fromSession: session });
        ok(Array.isArray(listed.sessions), `Expected sessions array from A2A list, got ${JSON.stringify(listed)}`);
      } finally {
        chord.release(a2aHold);
      }

      const inboxHold = await chord.hold(a2aInbox, { session });
      try {
        await chord.callSlot(inboxHold, 0, "pi.agent-to-agent.inbox.set", { inbox: "replies" });
      } finally {
        chord.release(inboxHold);
      }

      const mtHold = await chord.hold(modelTools, { workspace: "home", thing: "pi.model-tools.tools" });
      try {
        equal(mtHold.members.get(1), "Model tools");
      } finally {
        chord.release(mtHold);
      }

      const dtHold = await chord.hold(docsTools, { workspace: "home", thing: "pi.docs.tools" });
      try {
        equal(dtHold.members.get(1), "Documentation tools");
      } finally {
        chord.release(dtHold);
      }

      await typeAndSend("Wave 3 toolset discovery check");
      const req = await waitFor("POST /v1/responses for Wave 3 toolsets", () => services.responses[fromResponses]);
      const toolNames = (req.tools ?? []).map(t => t.name);
      for (const expectedTool of [
        "pi__docs__tools__list",
        "pi__docs__tools__read",
        "pi__model_tools__tools__models",
        "pi__model_tools__tools__classify",
        "pi__model_tools__tools__generate_images",
        "pi__agent_to_agent__messages__send",
        "pi__agent_to_agent__messages__answer",
        "pi__agent_to_agent__messages__stop",
        "pi__agent_to_agent__messages__list",
      ]) {
        ok(toolNames.includes(expectedTool), `Missing Wave 3 tool ${expectedTool}; tools=${JSON.stringify(toolNames)}`);
      }
      await visibleText(view, transcript, services.responsesAnswer);
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Wave 3 workspace attention badges and SQLite FTS5 pi.search.sessions", async () => {
      const fromEvents = view.events.length;
      const needle = "MARROW_FTS5_UNIQUE_NEEDLE_7788";
      const chord = await ownerPeer();
      const home = await chord.hold(workspace, { workspace: "home" });
      let projId = "";
      try {
        const proj = await chord.call<{ workspace: string }>(home, 2, "spawn attention project", {
          kind: "pi.coding.project", name: "Wave3 Attn Project", input: { folder: env.HOME },
        });
        projId = proj.workspace;
        ok(projId, "Expected Wave3 attention project id");
      } finally {
        chord.release(home);
      }

      const searchSession = await makeSession("Wave3 Search Attention",
        { provider: await responsesProvider(), model: "gpt-4.1", thinking: "off" }, projId);
      const fromSearchResp = services.responses.length;

      const readAttention = async (wsId: string) => {
        const wsHold = await chord.hold(workspace, { workspace: wsId });
        try {
          const activity = wsHold.members.get(0) as { attention?: string } | undefined;
          ok(activity && typeof activity.attention === "string", `Missing activity.attention for ${wsId}: ${JSON.stringify(activity)}`);
          return activity.attention;
        } finally {
          chord.release(wsHold);
        }
      };

      equal(await readAttention(projId), "none");
      equal(await readAttention(searchSession), "none");

      await inspectConversation(searchSession, async (c, hold) => {
        await c.call(hold, 2, "submit FTS5 search turn", {
          parts: [`Index this token please: ${needle}`],
          whenBusy: "steer",
          to: "agent",
          requestId: randomUUID(),
        });
      });
      await waitFor("POST /v1/responses for FTS5 needle turn", () => services.responses[fromSearchResp]);
      const waitingAttn = await waitFor("session attention becomes waiting on unread reply", async () => {
        const a = await readAttention(searchSession);
        return a === "waiting" ? a : undefined;
      });
      equal(waitingAttn, "waiting");
      equal(await readAttention(projId), "waiting");

      const searchHold = await chord.hold(searchSessions);
      try {
        const hits = await chord.callSlot<{ session: string; snippet: string; place?: { title?: string } }[]>(
          searchHold, 0, "pi.search.sessions.search", { query: needle, limit: 10 });
        ok(Array.isArray(hits) && hits.length > 0, `Expected FTS5 hits for ${needle}, got ${JSON.stringify(hits)}`);
        ok(hits.some(h => h.session === searchSession && h.place?.title === "Wave3 Search Attention"),
          `FTS5 hits missing session ${searchSession}: ${JSON.stringify(hits)}`);
      } finally {
        chord.release(searchHold);
      }

      await inspectConversation(searchSession, async (c, hold) => {
        await c.call(hold, 1, "mark unread turn seen via entries", { limit: 10 });
      });
      equal(await readAttention(searchSession), "none");
      equal(await readAttention(projId), "none");

      const errSession = await makeSession("Wave3 Error Attention",
        { provider: await responsesProvider(), model: "gpt-4.1", thinking: "off" }, projId);
      const fromErr = services.responses.length;
      await inspectConversation(errSession, async (c, hold) => {
        await c.call(hold, 2, "submit failing turn for error attention", {
          parts: ["Roam exercise HTTP 500"],
          whenBusy: "steer",
          to: "agent",
          requestId: randomUUID(),
        });
      });
      await waitFor("POST /v1/responses for error attention turn", () => services.responses[fromErr]);
      const errAttn = await waitFor("workspace attention becomes error", async () => {
        const a = await readAttention(errSession);
        return a === "error" ? a : undefined;
      });
      equal(errAttn, "error");
      equal(await readAttention(projId), "error");
      equal(await readAttention("home"), "error");

      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("Multi-turn Keith widget__frames and widget__run execute live in WPE iframe", async () => {
      ok(keithSession && keithWidgetId, "Expected Keith widget from earlier scenario");
      services.setMultiTurnTargetWidgetId(keithWidgetId);
      services.resetMultiTurnOutputs();
      await go(sessionPath(keithSession));
      await shown(sessionComposer(keithSession));
      if (!await view.visible("[data-html-widgets-view] iframe[data-html-widgets-frame]")) {
        await ui.click("[data-coding-add]");
        await shown("[data-coding-add-menu]");
        const itemSelector = `[data-coding-add-thing="${keithWidgetId}"]`;
        if (await view.visible(itemSelector)) {
          await ui.click(itemSelector);
        } else {
          await view.evaluate<boolean>(`(() => {
            const tab = [...document.querySelectorAll("button, [role=tab]")].find(el =>
              el.getClientRects().length && el.textContent?.trim() === "Keith Counter"
              && !el.closest("[data-coding-add-menu]"));
            if (!tab) return false;
            tab.click();
            return true;
          })()`);
          if (await view.visible("[data-coding-add-menu]")) await ui.key("Escape");
        }
      }
      await shown("[data-html-widgets-view] iframe[data-html-widgets-frame]");
      const frameCtx = await findWidgetFrameContext("Keith Widget Live");
      await clickInWidgetFrame(frameCtx.contextId, "#add");
      await findWidgetFrameContext("Count: 3");

      const fromEvents = view.events.length;
      const fromResponses = services.responses.length;
      await typeAndSend("Roam Keith multiturn frames");
      await waitFor("Turn 2 widget__frames request", () => services.responses[fromResponses]);
      await waitFor("Turn 2 widget__run request", () => services.responses[fromResponses + 1]);
      await waitFor("Turn 2 final response after widget__run", () => services.responses[fromResponses + 2]);
      await visibleText(view, transcript, "MULTITURN_WIDGET_RUN_DONE");

      const framesParsed = JSON.parse(services.getMultiTurnFramesOutput()) as {
        frames?: { frame: string; width: number; height: number; visible: boolean }[];
      };
      ok(Array.isArray(framesParsed.frames) && framesParsed.frames.length > 0,
        `Expected non-empty frames array, got ${services.getMultiTurnFramesOutput()}`);
      const liveFrame = framesParsed.frames[0];
      ok(typeof liveFrame.frame === "string" && liveFrame.frame.length > 0,
        `Expected real frame ID, got ${JSON.stringify(liveFrame)}`);
      ok(liveFrame.width > 0 && liveFrame.height > 0,
        `Expected positive frame dimensions, got ${JSON.stringify(liveFrame)}`);
      equal(liveFrame.visible, true, `Expected visible frame, got ${JSON.stringify(liveFrame)}`);

      const runParsed = JSON.parse(services.getMultiTurnRunOutput()) as {
        ok: boolean;
        value?: { title: string; countText: string; bumped: boolean };
        error?: string;
      };
      deepStrictEqual(runParsed, {
        ok: true,
        value: { title: "Keith Widget Live", countText: "Count: 3", bumped: true },
      }, `Unexpected widget__run result: ${services.getMultiTurnRunOutput()}`);
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("F06 live auto-compaction and HTTP 400 overflow retry commit compaction summary", async () => {
      const session = await responsesSession("Roam F06 overflow compaction");
      const fromEvents = view.events.length;
      const fromTurn1 = services.responses.length;
      const pad = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma ";
      await typeAndSend(`Roam F06 seed history ${pad.repeat(3)}`);
      await waitFor("F06 Turn 1 /v1/responses", () => services.responses[fromTurn1]);
      await visibleText(view, transcript, "F06_SEED_ACK");

      const fromTurn2 = services.responses.length;
      await typeAndSend("Roam F06 trigger overflow");
      await waitFor("F06 Turn 2 attempt 1 (HTTP 400)", () => services.responses[fromTurn2]);
      await waitFor("F06 Turn 2 retry (HTTP 200)", () => services.responses[fromTurn2 + 1]);
      await visibleText(view, transcript, "F06_OVERFLOW_RECOVERED");

      await inspectConversation(session, async (chord, hold) => {
        const entries = await chord.call<{ items: { kind?: string }[] }>(
          hold, 1, "F06 AgentConversation.entries", { limit: 50 });
        ok(entries.items.some(item => item.kind === "pi.compaction"),
          `Expected pi.compaction summary entry in transcript, got kinds=${JSON.stringify(entries.items.map(i => i.kind))}`);
      });
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("F08 persistent tool toggles suppress offered tools and prompt cache persists across reload", async () => {
      const fromEvents = view.events.length;
      const chord = await ownerPeer();
      const sessToolsHold = await chord.hold(sessionTools, { workspace: "home", thing: "pi.sessions.session-tools" });
      const termToolsHold = await chord.hold(terminalsTools, { workspace: "home", thing: "pi.terminals.tools" });
      const vcsToolsHold = await chord.hold(vcsTools, { workspace: "home", thing: "pi.vcs.tools" });
      const pcTiersHold = await chord.hold(modelProviderPromptCache, { provider: "openai" });
      const mpHold = await chord.hold(modelProvider, { thing: "openai" });
      try {
        const sDisabled = await chord.callSlot<string[]>(sessToolsHold, 0, "disable session archive", { tool: "archive", on: false });
        ok(sDisabled.includes("archive"), `Expected archive disabled, got ${JSON.stringify(sDisabled)}`);
        const tDisabled = await chord.callSlot<string[]>(termToolsHold, 0, "disable terminals open", { tool: "open", on: false });
        ok(tDisabled.includes("open"), `Expected open disabled, got ${JSON.stringify(tDisabled)}`);
        const vDisabled = await chord.callSlot<string[]>(vcsToolsHold, 0, "disable vcs comment", { tool: "comment", on: false });
        ok(vDisabled.includes("comment"), `Expected comment disabled, got ${JSON.stringify(vDisabled)}`);

        const tiers = pcTiersHold.members.get(0) as { retention: string; seconds: number }[] | undefined;
        ok(Array.isArray(tiers) && tiers.some(t => t.retention === "short" && t.seconds > 0),
          `Expected real prompt-cache tiers, got ${JSON.stringify(tiers)}`);
        const cacheUpdated = await chord.callSlot<{ retention: string; warm: boolean }>(
          mpHold, 1, "setPromptCache long warm", { retention: "long", warm: true });
        deepStrictEqual(cacheUpdated, { retention: "long", warm: true });

        await reload("[data-account]");

        const sessToolsCheck = await chord.hold(sessionTools, { workspace: "home", thing: "pi.sessions.session-tools" });
        const termToolsCheck = await chord.hold(terminalsTools, { workspace: "home", thing: "pi.terminals.tools" });
        const vcsToolsCheck = await chord.hold(vcsTools, { workspace: "home", thing: "pi.vcs.tools" });
        const mpCheck = await chord.hold(modelProvider, { thing: "openai" });
        try {
          ok((sessToolsCheck.members.get(0) as string[]).includes("archive"), "session-tools archive toggle did not persist");
          ok((termToolsCheck.members.get(0) as string[]).includes("open"), "terminals.tools open toggle did not persist");
          ok((vcsToolsCheck.members.get(0) as string[]).includes("comment"), "vcs.tools comment toggle did not persist");
          deepStrictEqual(mpCheck.members.get(4), { retention: "long", warm: true }, "provider prompt-cache setting did not persist");
        } finally {
          chord.release(sessToolsCheck);
          chord.release(termToolsCheck);
          chord.release(vcsToolsCheck);
          chord.release(mpCheck);
        }

        await responsesSession("Roam F08 disabled tools check");
        const fromResp = services.responses.length;
        await typeAndSend("Roam F08 tools check");
        const req = await waitFor("F08 /v1/responses tools check", () => services.responses[fromResp]);
        const toolNames = (req.tools ?? []).map(t => t.name);
        ok(!toolNames.includes("pi__terminals__tools__open"),
          `Disabled tool pi__terminals__tools__open still offered: ${JSON.stringify(toolNames)}`);
        ok(toolNames.includes("pi__terminals__tools__list"),
          `Enabled sibling pi__terminals__tools__list missing: ${JSON.stringify(toolNames)}`);
        ok(!toolNames.includes("pi__vcs__tools__comment"),
          `Disabled tool pi__vcs__tools__comment still offered: ${JSON.stringify(toolNames)}`);
        ok(toolNames.includes("pi__vcs__tools__comments"),
          `Enabled sibling pi__vcs__tools__comments missing: ${JSON.stringify(toolNames)}`);
        await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
      } finally {
        await chord.callSlot(sessToolsHold, 0, "re-enable session archive", { tool: "archive", on: true });
        await chord.callSlot(termToolsHold, 0, "re-enable terminals open", { tool: "open", on: true });
        await chord.callSlot(vcsToolsHold, 0, "re-enable vcs comment", { tool: "comment", on: true });
        await chord.callSlot(mpHold, 1, "reset prompt cache", { retention: "short", warm: false });
        chord.release(sessToolsHold);
        chord.release(termToolsHold);
        chord.release(vcsToolsHold);
        chord.release(pcTiersHold);
        chord.release(mpHold);
      }
    });

    await scenario("F07 live multi-user presence tracks renamed owner, 2nd peer, disconnect and revocation", async () => {
      const fromEvents = view.events.length;
      const session = await makeSession("Roam F07 Presence");
      const chord = await ownerPeer();

      const personHold = await chord.hold(thingsPerson, { person: "owner" });
      try {
        await chord.callSlot(personHold, 0, "rename owner to Reese Live", { name: "Reese Live" });
      } finally {
        chord.release(personHold);
      }

      const readPresence = async (c: Chord) => {
        const pHold = await c.hold(sessionsPresence, { session });
        const hHold = await c.hold(sessionsHere, { session });
        try {
          return {
            count: pHold.members.get(0) as number,
            first: pHold.members.get(1) as { person: string; name: string }[],
            here: (hHold.members.get(0) as { rows: { person: string; name: string }[] }).rows,
          };
        } finally {
          c.release(pHold);
          c.release(hHold);
        }
      };

      const ownerPresHold = await chord.hold(sessionsPresence, { session });
      let guestPeer: Chord | undefined;
      try {
        const solo = await readPresence(chord);
        equal(solo.count, 1, `Expected solo presence count 1, got ${JSON.stringify(solo)}`);
        ok(solo.first.some(p => p.name === "Reese Live") && !solo.first.some(p => p.name === "Owner"),
          `Expected renamed owner "Reese Live" (not "Owner") in presence: ${JSON.stringify(solo)}`);
        ok(solo.here.some(p => p.name === "Reese Live"),
          `Expected "Reese Live" in pi.sessions.here: ${JSON.stringify(solo)}`);

        const wsHold = await chord.hold(workspace, { workspace: session });
        let guestToken = "";
        let guestPerson = "";
        try {
          const invite = await chord.callSlot<{ url: string }>(wsHold, 1, "F07 createInvite", {
            role: "member", uses: 1, expires: 604800000, note: "F07 Presence peer",
          });
          const hashAt = invite.url.indexOf("#");
          ok(hashAt > 0, `Invite URL missing token fragment: ${invite.url}`);
          const redeemed = JSON.parse(await responseText(
            await http(`${origin}/_pi-roam/invite/`, {
              method: "POST",
              headers: { "content-type": "application/json", Origin: origin },
              body: JSON.stringify({ token: invite.url.slice(hashAt + 1), name: "Ada Presence" }),
            }),
            200,
            "F07 guest invite redeem",
          )) as { token: string };
          guestToken = redeemed.token;
          const who = JSON.parse(await responseText(
            await http(`${origin}/_pi-roam/signed-in`, { headers: { Authorization: `Bearer ${guestToken}` } }),
            200,
            "F07 guest signed-in",
          )) as { person: string };
          guestPerson = who.person;
        } finally {
          chord.release(wsHold);
        }

        guestPeer = await Chord.connect(origin, guestToken);
        const guestPresHold = await guestPeer.hold(sessionsPresence, { session });
        const joined = await waitFor("presence rises to 2 with both names", async () => {
          const snap = await readPresence(chord);
          return snap.count === 2 ? snap : undefined;
        });
        equal(joined.count, 2);
        ok(joined.first.some(p => p.name === "Reese Live") && joined.first.some(p => p.name === "Ada Presence"),
          `Expected both Reese Live and Ada Presence in presence: ${JSON.stringify(joined)}`);
        ok(joined.here.some(p => p.name === "Reese Live") && joined.here.some(p => p.name === "Ada Presence"),
          `Expected both Reese Live and Ada Presence in here: ${JSON.stringify(joined)}`);

        guestPeer.release(guestPresHold);
        guestPeer.close();
        guestPeer = undefined;
        const afterDrop = await waitFor("presence drops back to 1 after peer disconnect", async () => {
          const snap = await readPresence(chord);
          return snap.count === 1 ? snap : undefined;
        });
        equal(afterDrop.count, 1);
        ok(afterDrop.first.every(p => p.name !== "Ada Presence"),
          `Disconnected peer still in presence: ${JSON.stringify(afterDrop)}`);

        guestPeer = await Chord.connect(origin, guestToken);
        await guestPeer.hold(sessionsPresence, { session });
        await waitFor("presence rises back to 2 before revocation", async () => {
          const snap = await readPresence(chord);
          return snap.count === 2 ? snap : undefined;
        });
        const wsRevoke = await chord.hold(workspace, { workspace: session });
        try {
          await chord.callSlot(wsRevoke, 14, "F07 revoke guest role", {
            party: { kind: "person", person: guestPerson }, role: "none",
          });
        } finally {
          chord.release(wsRevoke);
        }
        const afterRevoke = await waitFor("presence drops to 1 immediately on revocation", async () => {
          const snap = await readPresence(chord);
          return snap.count === 1 ? snap : undefined;
        });
        equal(afterRevoke.count, 1);
        await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
      } finally {
        guestPeer?.close();
        chord.release(ownerPresHold);
      }
    });

    await scenario("F10 live pi.debug.session-debug returns non-empty prompt, tools, instructions and compaction", async () => {
      const debugDir = join(env.HOME!, "f10-debug-ws");
      mkdirSync(debugDir, { recursive: true });
      const instrMarker = "MARROW_F10_DEBUG_INSTRUCTION_XYZ";
      writeFileSync(join(debugDir, "AGENTS.md"), `${instrMarker}\n`);

      const session = await makeSession("Roam F10 debug inspector",
        { provider: await responsesProvider(), model: "gpt-4.1", thinking: "off" }, "home", debugDir);
      const chord = await ownerPeer();
      const wsList = await chord.hold(thingsList, { workspace: session, kind: "pi.sessions.agent", from: "here" });
      const rows = (wsList.members.get(0) as { rows?: { thing: string; kind: string }[] } | undefined)?.rows ?? [];
      chord.release(wsList);
      const agentThing = rows.find(r => r.kind === "pi.sessions.agent")?.thing;
      ok(agentThing, `Expected agent thing in F10 session ${session}`);
      const agHold = await chord.hold(sessionAgent, { workspace: session, thing: agentThing });
      try {
        await chord.callSlot(agHold, 2, "F10 setCompaction", {
          conversation: "1",
          compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
        });
      } finally {
        chord.release(agHold);
      }

      const fromEvents = view.events.length;
      await go(sessionPath(session));
      await shown(sessionComposer(session));
      await typeAndSend("Roam F10 debug check");
      await visibleText(view, transcript, "F10_DEBUG_ACK");

      await ui.click("[data-coding-add]");
      await ui.text("Session info", "[data-coding-add-menu]");
      await shown("[data-debug-pane]");
      await shown("[data-debug-conversation-row]");
      await ui.click("[data-debug-conversation-row]");

      const dbgHold = await chord.hold(sessionDebug, { session }, "session", { session });
      try {
        const detail = await chord.callSlot<{
          agent: { tools: string[]; callable: string[]; instructions: string | null; compaction: { reserveTokens?: number } | null; maxTurns: number | null };
          prompt: { content: string; tools: { name: string }[] };
        }>(dbgHold, 0, "F10 pi.debug.session-debug conversation detail", { conversation: "1" });
        ok(detail.prompt.content.includes(instrMarker),
          `prompt.content missing AGENTS.md marker: ${detail.prompt.content.slice(0, 300)}`);
        ok(detail.agent.instructions?.includes(instrMarker),
          `agent.instructions missing AGENTS.md marker: ${JSON.stringify(detail.agent.instructions)}`);
        ok(detail.agent.tools.includes("read") && detail.agent.callable.includes("read"),
          `agent.tools/callable missing read: ${JSON.stringify(detail.agent.tools)}`);
        ok(detail.prompt.tools.some(t => t.name === "read"),
          `prompt.tools missing read: ${JSON.stringify(detail.prompt.tools.map(t => t.name))}`);
        equal(detail.agent.compaction?.reserveTokens, 16384,
          `agent.compaction missing reserveTokens=16384: ${JSON.stringify(detail.agent.compaction)}`);
      } finally {
        chord.release(dbgHold);
      }
      await noUiErrors(fromEvents, /unsupported_contract|No greeted upstream/i);
    });

    await scenario("F03 supervised backup restore stages .complete and restart atomically recovers messages", async () => {
      const backupDir = join(root, "f03-backups");
      const unsupDir = join(root, "f03-unsup");
      const supDir = join(root, "f03-sup");
      mkdirSync(backupDir, { recursive: true });
      const sentinel = "F03_BACKUP_SECRET_MARKER_731";

      const srcSession = await responsesSession("Roam F03 backup source");
      await typeAndSend(`Roam F03 backup message ${sentinel}`);
      await visibleText(view, transcript, "F03_BACKUP_ACK");

      const chord = await ownerPeer();
      const bHold = await chord.hold(backupContract, { workspace: "home", thing: "pi.backup.backup" });
      let device = "";
      const target = { type: "folder", settings: { machine: "local", path: backupDir } };
      try {
        await chord.callSlot(bHold, 5, "F03 set backup target", target);
        await chord.callSlot(bHold, 4, "F03 enable backup", true);
        const exported = await chord.callSlot<{ device: string }>(bHold, 6, "F03 export backup", {});
        device = exported.device;
        ok(device.length > 0, "Expected non-empty backup device ID");
      } finally {
        chord.release(bHold);
      }

      const startTempDaemon = async (label: string, dir: string, extraArgs: string[]) => {
        const proc = start(label, [ribod, "start", "--dir", dir, "--home", env.HOME!, "--port", "0", "--web-dir", webDir, ...extraArgs], env);
        const pFile = join(dir, "port.json");
        const sock = join(dir, "chord.sock");
        const dOrigin = await waitFor(`${label} port.json`, () => {
          proc.assertAlive();
          if (existsSync(pFile) && statSync(sock, { throwIfNoEntry: false })?.isSocket()) {
            return JSON.parse(readFileSync(pFile, "utf8")).origin as string;
          }
        });
        return { proc, sock, origin: dOrigin };
      };

      const unsup = await startTempDaemon("f03-unsup-ribod", unsupDir, []);
      try {
        const uPeer = await Chord.local(unsup.sock);
        try {
          const ub = await uPeer.hold(backupContract, { workspace: "home", thing: "pi.backup.backup" }, "server");
          let errMsg = "";
          try {
            await uPeer.callSlot(ub, 3, "F03 unsupervised restore", { target, device });
          } catch (err) {
            errMsg = String(err);
          }
          ok(/supervisor/i.test(errMsg), `Expected notSupervised refusal, got: ${errMsg}`);
          ok(!existsSync(join(unsupDir, "staged")), "Unsupervised restore must not create staged/");
        } finally {
          uPeer.close();
        }
      } finally {
        await unsup.proc.stop();
      }

      const sup = await startTempDaemon("f03-sup-ribod", supDir, ["--supervised"]);
      try {
        const sPeer = await Chord.local(sup.sock);
        try {
          const sb = await sPeer.hold(backupContract, { workspace: "home", thing: "pi.backup.backup" }, "server");
          await sPeer.callSlot(sb, 3, "F03 supervised restore", { target, device });
          ok(existsSync(join(supDir, "staged", ".complete")), "Supervised restore did not create staged/.complete");
        } finally {
          sPeer.close();
        }
      } finally {
        await sup.proc.stop();
      }

      const restored = await startTempDaemon("f03-restored-ribod", supDir, ["--supervised"]);
      try {
        ok(!existsSync(join(supDir, "staged")), "staged/ was not swapped out on startup");
        const rPeer = await Chord.local(restored.sock);
        try {
          const conv = await rPeer.hold(conversation, { session: srcSession, conversation: "1" }, "session", { session: srcSession });
          const entries = await rPeer.call<{ items: unknown[] }>(conv, 1, "F03 restored entries", { limit: 20 });
          ok(JSON.stringify(entries.items).includes(sentinel),
            `Restored conversation missing sentinel ${sentinel}: ${JSON.stringify(entries.items).slice(0, 600)}`);
        } finally {
          rPeer.close();
        }
      } finally {
        await restored.proc.stop();
      }
    });

    await scenario("F04 git plugin update check detects remote commit and source update clears offer", async () => {
      const f04Dir = join(root, "f04-plugins");
      const bareRepo = join(f04Dir, "remote.git");
      const workRepo = join(f04Dir, "work");
      const gitSrc = join(f04Dir, "git-plugin");
      const daemonDir = join(f04Dir, "pi");
      mkdirSync(bareRepo, { recursive: true });
      mkdirSync(workRepo, { recursive: true });

      const git = (cwd: string, ...args: string[]) => ui.command([
        "git", "-C", cwd, "-c", "user.name=F04 E2E", "-c", "user.email=f04@marrow.local", ...args,
      ]);
      await git(bareRepo, "init", "--bare");
      await git(workRepo, "init");
      writeFileSync(join(workRepo, "plugin.json"), JSON.stringify({
        name: "sample.git", title: "Sample Git", version: "1.0.0", description: "v1",
      }));
      await git(workRepo, "add", "plugin.json");
      await git(workRepo, "commit", "-m", "initial v1");
      await git(workRepo, "remote", "add", "origin", bareRepo);
      const branch = (await git(workRepo, "symbolic-ref", "--short", "HEAD")).trim();
      await git(workRepo, "push", "-u", "origin", branch);
      await git(f04Dir, "clone", bareRepo, gitSrc);
      const oldCommit = (await git(gitSrc, "rev-parse", "HEAD")).trim();

      const f04Daemon = start("f04-ribod", [ribod, "start", "--dir", daemonDir, "--home", env.HOME!, "--port", "0", "--web-dir", webDir, "--supervised"], env);
      const pFile = join(daemonDir, "port.json");
      const ctrlSock = join(daemonDir, "server.sock");
      try {
        const f04Origin = await waitFor("f04-ribod port.json", () => {
          f04Daemon.assertAlive();
          if (existsSync(pFile) && statSync(ctrlSock, { throwIfNoEntry: false })?.isSocket()) {
            return JSON.parse(readFileSync(pFile, "utf8")).origin as string;
          }
        });
        const linkReply = await within(new Promise<string>((resolve, reject) => {
          const s = createConnection(ctrlSock);
          let buf = "";
          s.on("connect", () => s.write('{"kind":"owner-link"}\n'));
          s.on("data", chunk => {
            buf += chunk.toString("utf8");
            if (buf.includes("\n")) { s.end(); resolve(buf.trim()); }
          });
          s.on("error", reject);
        }), "f04 owner-link");
        const { token: linkToken } = JSON.parse(linkReply) as { token: string };
        const signed = JSON.parse(await responseText(
          await http(`${f04Origin}/_pi-roam/sign-in/owner/`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: linkToken }),
          }),
          200,
          "f04 owner sign-in",
        )) as { token: string };
        const fPeer = await Chord.connect(f04Origin, signed.token);
        try {
          const cp = await fPeer.hold(controlPlugins, {}, "server");
          const preview = await fPeer.callSlot<{ kind: string; ticket?: string; offered?: string[] }>(
            cp, 7, "F04 preview git plugin", { source: gitSrc });
          equal(preview.kind, "ready", `Expected ready preview for git plugin, got ${JSON.stringify(preview)}`);
          ok(preview.ticket, "Missing install ticket");
          await fPeer.callSlot(cp, 6, "F04 install git plugin", { ticket: preview.ticket, turnOn: preview.offered ?? [] });

          writeFileSync(join(workRepo, "plugin.json"), JSON.stringify({
            name: "sample.git", title: "Sample Git", version: "2.0.0", description: "v2",
          }));
          await git(workRepo, "add", "plugin.json");
          await git(workRepo, "commit", "-m", "bump to v2");
          await git(workRepo, "push", "origin", branch);
          const newCommit = (await git(workRepo, "rev-parse", "HEAD")).trim();
          ok(newCommit !== oldCommit, "Expected distinct v2 commit");

          const checked = await fPeer.callSlot<{
            source: string;
            update: { checkedAt: number; result: { kind: string; to?: { commit?: string } } } | null;
          }[]>(cp, 3, "F04 checkUpdates", {});
          const entry = checked.find(row => row.source.includes(gitSrc));
          ok(entry?.update?.result?.kind === "available" && entry.update.result.to?.commit === newCommit,
            `Expected remote update offer for ${newCommit}, got ${JSON.stringify(checked)}`);

          const updated = await fPeer.callSlot<{ kind: string }>(cp, 13, "F04 update git source", { source: gitSrc });
          equal(updated.kind, "changed", `Expected changed outcome, got ${JSON.stringify(updated)}`);
          equal((await git(gitSrc, "rev-parse", "HEAD")).trim(), newCommit);

          const rechecked = await fPeer.callSlot<{
            source: string;
            update: { checkedAt: number; result: { kind: string } } | null;
          }[]>(cp, 3, "F04 re-checkUpdates after update", {});
          const rowAfter = rechecked.find(r => r.source.includes(gitSrc));
          ok(rowAfter, `Missing git source row after update: ${JSON.stringify(rechecked)}`);
          ok(!rowAfter.update || rowAfter.update.result?.kind === "none",
            `Expected cleared update offer after update, got ${JSON.stringify(rowAfter)}`);
          fPeer.release(cp);
        } finally {
          fPeer.close();
        }
      } finally {
        await f04Daemon.stop();
      }
    });

    await scenario("Native Pi switcher Stop shows Start and reconnects to the shipping bundle", async () => {
      await go("/w/home" + coding);
      await shown("[data-coding-app]");
      const account = await view.evaluate<string>("document.querySelector('[data-account]').innerText");
      const initial = JSON.parse(readFileSync(portFile, "utf8")) as { pid: number };
      await ui.screenClick(151, 24);
      const stop = await ui.screenshot("switcher-stop.ppm", "373,89 53x28");
      await ui.screenClick(400, 103);
      equal(await within(daemon.exited, "native Stop shuts down ribod"), "0");
      await waitFor("the stopped Pi removes port.json", () => !existsSync(portFile) ? true : undefined);
      const stopped = await ui.screenshot("switcher-start.ppm", "373,89 53x28");
      ok(!stopped.equals(stop), "The switcher continued to show the running action");
      await ui.screenClick(400, 103);
      const restarted = await waitFor("native Start publishes a new daemon PID and origin", () => {
        if (!existsSync(portFile)) return;
        const port = JSON.parse(readFileSync(portFile, "utf8")) as { pid: number; origin: string };
        return port.pid > 1 && port.pid !== initial.pid && port.origin ? port : undefined;
      });
      const restartedBase = await http(restarted.origin + "/_chord/web/base");
      equal(JSON.parse(await responseText(restartedBase, 200, "restarted Pi shipping base")), manifest.set.base);
      desktop.assertAlive();
      view.close();
      const restartedPage = new WebView(inspectorPort, restarted.origin);
      page = restartedPage;
      await visibleText(restartedPage, "[data-account]", account);
      equal(await restartedPage.evaluate("document.title"), "Ribo");
      ok(await restartedPage.evaluate<boolean>(`[...document.scripts].some(script =>
          new URL(script.src, location.href).pathname === ${JSON.stringify(manifest.set.combined)})`),
        "Restarted Pi did not reconnect to the shipping facets");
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
    try {
      if (statSync(join(dataDir, "server.sock"), { throwIfNoEntry: false })?.isSocket()) {
        const stop = start("ribod cleanup", [ribod, "stop", "--dir", dataDir], env);
        await within(stop.exited, "stop detached Pi");
      }
    } finally {
      for (const child of children.reverse()) await child.stop();
      await services.server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }
}

await main();
