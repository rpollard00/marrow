#!/usr/bin/env bun
// Run from the workspace with Blood on PATH against a compiled daemon with RIBOD_BIN=/path/to/ribod bun run scripts/e2e-ribo-chord.ts.
import { deepStrictEqual as eq, ok, rejects } from "node:assert/strict";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync } from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { randomBytes, randomUUID } from "node:crypto";

const IPC = { hello: 1, wire: 2, ping: 5, pong: 6 } as const;
const W = { hello: 0, hold: 1, release: 2, call: 3, abort: 4, bound: 5, state: 6,
  failed: 7, result: 8, error: 9, gone: 10, retry: 11, ack: 13, ping: 15,
  pong: 16, revoke: 17, event: 18, follow: 19, principal: 20 } as const;
const WORKSPACE = ["pi.things.workspace", 1, "b5e0f084cdba4c33"] as const;
const PREF = ["pi.preferences.mine", 1, "359adc4a9d6dc61d"] as const;
const PLACES = ["places", 1, "0000000000000000"] as const;
type Contract = readonly [string, number, string];

function v(n: number): Buffer {
  const bytes = [];
  while (n >= 128) {
    bytes.push(n % 128 + 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...bytes, n]);
}

function text(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([v(bytes.length), bytes]);
}

function part(value: unknown, deflated = false): Buffer {
  return rawPart(JSON.stringify(value), deflated);
}

function rawPart(value: string, deflated = false): Buffer {
  const json = Buffer.from(value);
  const bytes = deflated ? deflateRawSync(json) : json;
  return Buffer.concat([v(bytes.length * 2 + Number(deflated)), bytes]);
}

function wire(kind: number, ...parts: Uint8Array[]): Buffer {
  return Buffer.concat([Buffer.of(kind), ...parts]);
}

function hello(version = 6): Buffer {
  const uuid = Buffer.from(randomUUID().replaceAll("-", ""), "hex");
  return wire(W.hello, v(version), uuid, v(20));
}

function hold(id: number, [name, version, fp]: Contract, params: unknown = {}, follows?: number[],
  kind = "local", deflated = false): Buffer {
  return wire(W.hold, v(id), text(name), v(version), Buffer.from(fp, "hex"), part(params, deflated),
    text(kind), text("{}"), follows ? wire(16, v(follows.length), ...follows.map(v), v(1)) : Buffer.of(0));
}

function follow(id: number, n: number, members: number[]): Buffer {
  return wire(W.follow, v(id), v(members.length), ...members.map(v), v(n));
}

function call(id: number, binding: number, method: number, body?: unknown, deflated = false): Buffer {
  return wire(W.call, v(id), v(binding), v(method), body === undefined ? v(0) : wire(1, part(body, deflated)));
}

function ipc(type: number, body: Uint8Array): Buffer {
  const header = Buffer.from([0x43, 0x49, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  header.writeUInt32LE(type, 4);
  header.writeUInt32LE(body.length, 8);
  return Buffer.concat([header, body]);
}

class Reader {
  offset = 0;
  compressedParts = 0;
  constructor(readonly bytes: Buffer) {}
  raw(n: number): Buffer {
    ok(n <= this.bytes.length - this.offset, "truncated daemon reply");
    const start = this.offset;
    this.offset += n;
    return this.bytes.subarray(start, this.offset);
  }
  uint(): number {
    let value = 0;
    for (let i = 0; i < 8; i++) {
      const byte = this.raw(1)[0];
      value += (byte & 127) * 128 ** i;
      ok(Number.isSafeInteger(value), "invalid daemon varint");
      if (byte < 128) return value;
    }
    throw new Error("unterminated daemon varint");
  }
  list<T>(read: () => T, count = this.uint()): T[] {
    ok(count <= this.bytes.length - this.offset, "truncated daemon list");
    return Array.from({ length: count }, read);
  }
  text(): string { return this.raw(this.uint()).toString("utf8"); }
  jsonPart(): unknown {
    const tag = this.uint();
    const bytes = this.raw(Math.floor(tag / 2));
    if (tag % 2) this.compressedParts++;
    return JSON.parse((tag % 2 ? inflateRawSync(bytes) : bytes).toString("utf8"));
  }
  done() { eq(this.offset, this.bytes.length, "trailing bytes in daemon reply"); }
}

function decodeBound(r: Reader) {
  const id = r.uint();
  const grants = r.list(() => r.uint());
  const members = new Map(r.list(() => [r.uint(), r.jsonPart()] as const));
  const flags = r.uint();
  const failures = r.list(() => [r.uint(), JSON.parse(r.text())], Math.floor(flags / 2));
  const follows = flags & 1 ? r.uint() : undefined;
  return { id, grants, members, failures, follows };
}

function decodeState(r: Reader) {
  const id = r.uint();
  const start = r.compressedParts;
  const members = new Map(r.list(() => [r.uint(), r.jsonPart()] as const));
  const flags = r.uint();
  const failures = r.list(() => [r.uint(), JSON.parse(r.text())], Math.floor(flags / 4));
  const retired = flags & 1 ? r.list(() => r.uint()) : [];
  const fresh = flags & 2 ? r.list(() => [r.uint(), r.uint()]) : [];
  return { id, members, failures, retired, fresh, compressed: r.compressedParts - start };
}

type Packet = { type: number; body: Buffer };
class Inbox {
  private queue: Packet[] = [];
  private wake = Promise.withResolvers<void>();
  closed = false;
  push(packet: Packet) { this.queue.push(packet); this.signal(); }
  close() { this.closed = true; this.signal(); }
  private signal() { this.wake.resolve(); this.wake = Promise.withResolvers(); }
  async read(): Promise<Packet> {
    while (this.queue.length === 0) {
      ok(!this.closed, "connection closed before daemon reply");
      await within(this.wake.promise, "daemon reply");
    }
    return this.queue.shift()!;
  }
}

async function within<T>(promise: Promise<T>, label: string, ms = 4_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function reapChild(
  child: { exitCode: number | null; signalCode: unknown; kill(signal: "SIGTERM" | "SIGKILL"): unknown },
  exited: Promise<unknown>,
) {
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      try {
        await within(exited, "child SIGTERM", 2_000);
      } catch {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    }
  } finally {
    await exited;
  }
}

class Peer {
  constructor(readonly inbox: Inbox, readonly send: (body: Buffer) => void,
    readonly close: () => void, readonly ended: Promise<unknown>) {}
  async frame(kind: number): Promise<Reader> {
    const packet = await this.inbox.read();
    eq(packet.type, IPC.wire);
    const r = new Reader(packet.body);
    eq(r.raw(1)[0], kind, "unexpected Wire v6 reply");
    return r;
  }
  async greet() {
    this.send(hello());
    const r = await this.frame(W.hello);
    eq(r.uint(), 6);
    const incarnation = r.raw(16).toString("hex");
    ok(r.uint() > 0, "peer did not advertise a call window");
    r.done();
    return incarnation;
  }
  async ping() {
    this.send(wire(W.ping));
    (await this.frame(W.pong)).done();
  }
  async bound(id: number) {
    const r = await this.frame(W.bound);
    eq(r.uint(), 1);
    const entry = decodeBound(r);
    r.done();
    eq(entry.id, id);
    this.send(wire(W.ack));
    return { ...entry, compressed: r.compressedParts };
  }
  async states() {
    const r = await this.frame(W.state);
    const entries = r.list(() => decodeState(r));
    r.done();
    this.send(wire(W.ack));
    return entries;
  }
  async result(id: number) {
    const r = await this.frame(W.result);
    eq(r.uint(), id);
    const flags = r.uint();
    ok(flags === 0 || flags === 1);
    const body = flags ? r.jsonPart() : undefined;
    r.done();
    return { body, compressed: r.compressedParts };
  }
  async error(id: number) {
    const r = await this.frame(W.error);
    eq(r.uint(), id);
    const error = JSON.parse(r.text());
    r.done();
    return error;
  }
}

async function unix(path: string, answerHeartbeats = false) {
  const socket = createConnection(path);
  const inbox = new Inbox();
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 12) {
      eq([...pending.subarray(0, 4)], [0x43, 0x49, 1, 0]);
      const size = pending.readUInt32LE(8);
      if (pending.length < 12 + size) break;
      const type = pending.readUInt32LE(4);
      const body = pending.subarray(12, 12 + size);
      // A cold Blood build for a second WAL writer can outlast the idle interval.
      // packages/chord/test/link/channel.test.ts:171-185,239-249
      if (answerHeartbeats && type === IPC.wire && body.equals(wire(W.ping))) {
        socket.write(ipc(IPC.wire, wire(W.pong)));
      } else {
        inbox.push({ type, body });
      }
      pending = pending.subarray(12 + size);
    }
  });
  socket.on("error", () => socket.destroy());
  const ended = new Promise<void>((res) => socket.once("close", () => { inbox.close(); res(); }));
  try {
    await within(once(socket, "connect"), "Unix socket connect");
  } catch (error) {
    socket.destroy();
    throw error;
  }
  const write = (data: Buffer) => { socket.write(data); };
  return Object.assign(new Peer(inbox, (body) => write(ipc(IPC.wire, body)), () => socket.destroy(), ended), { write });
}

async function websocket(port: number, token: string) {
  const origin = `http://127.0.0.1:${port}`;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`, {
    protocols: ["pi-roam", `pi.token.${token}`],
    headers: { Origin: origin },
  } as unknown as string[]);
  socket.binaryType = "arraybuffer";
  const inbox = new Inbox();
  socket.addEventListener("message", (event) => {
    inbox.push({ type: IPC.wire, body: Buffer.from(event.data as ArrayBuffer) });
  });
  const ended = new Promise<number>((res) => socket.addEventListener("close", event => {
    inbox.close();
    res(event.code);
  }, { once: true }));
  try {
    await within(new Promise<void>((res, rej) => {
      socket.addEventListener("open", () => res(), { once: true });
      socket.addEventListener("error", () => rej(new Error("WebSocket upgrade rejected")), { once: true });
    }), "WebSocket upgrade");
    eq(socket.protocol, "pi-roam");
  } catch (error) {
    socket.close();
    throw error;
  }
  return new Peer(inbox, (body) => socket.send(body), () => socket.close(1000), ended);
}

async function upgradeHeaders(port: number, protocols: string, origin = `http://127.0.0.1:${port}`) {
  const socket = createConnection({ host: "127.0.0.1", port });
  try {
    return await within(new Promise<string[]>((res, rej) => {
      let pending = "";
      socket.on("error", rej);
      socket.on("end", () => rej(new Error("upgrade ended before response headers")));
      socket.on("connect", () => socket.write([
        "GET /chord HTTP/1.1", `Host: 127.0.0.1:${port}`, `Origin: ${origin}`,
        "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        `Sec-WebSocket-Protocol: ${protocols}`, "", "",
      ].join("\r\n")));
      socket.on("data", chunk => {
        pending += chunk.toString();
        const end = pending.indexOf("\r\n\r\n");
        if (end !== -1) res(pending.slice(0, end).toLowerCase().split("\r\n"));
      });
    }), "WebSocket response headers");
  } finally {
    socket.destroy();
  }
}

// Use a fresh socket for sign-in and sign-out across daemon restarts. These are
// single-response HTTP/1.1 exchanges (apps/roam/test/boot.test.ts:70-76,134-141).
async function authPost(port: number, path: string, header: string, body: string, status: number) {
  const socket = createConnection({ host: "127.0.0.1", port });
  try {
    const response = await within(new Promise<string>((resolve, reject) => {
      let raw = "";
      socket.on("error", reject);
      socket.on("data", chunk => { raw += chunk.toString("latin1"); });
      socket.on("end", () => resolve(raw));
      socket.on("connect", () => socket.write([
        `POST /_pi-roam/${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, header,
        `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close", "", body,
      ].join("\r\n")));
    }), `POST ${path}`);
    const split = response.indexOf("\r\n\r\n");
    ok(split > 0);
    const head = response.slice(0, split);
    eq(head.split(" ")[1], String(status));
    const data = Buffer.from(response.slice(split + 4), "latin1");
    eq(data.length, Number(/^content-length: (\d+)$/im.exec(head)?.[1]));
    return data.toString();
  } finally {
    socket.destroy();
  }
}

async function ownerToken(port: number, commandSocket: string): Promise<string> {
  const socket = createConnection(commandSocket);
  try {
    const link = await within(new Promise<string>((res, rej) => {
      let data = "";
      socket.on("error", rej);
      socket.on("connect", () => socket.write('{"kind":"owner-link"}\n'));
      socket.on("data", (chunk) => {
        data += chunk.toString();
        if (data.includes("\n")) res(data.split("\n")[0]);
      });
    }), "owner link");
    const reply = JSON.parse(link);
    ok(typeof reply.token === "string");
    const session = JSON.parse(await authPost(port, "sign-in/owner/", "Content-Type: application/json",
      JSON.stringify({ token: reply.token }), 200));
    ok(session.token);
    return session.token;
  } finally {
    socket.destroy();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--help") {
    console.log("Usage: bun run scripts/e2e-ribo-chord.ts [--bin /path/to/ribod]");
    return;
  }
  const bin = args[0] === "--bin" && args.length === 2 ? args[1] : !args.length ? process.env.RIBOD_BIN : undefined;
  ok(bin, "Pass --bin /path/to/ribod or set RIBOD_BIN");
  const root = mkdtempSync(join(tmpdir(), "rchord-"));
  const dirs = Object.fromEntries(["home", "data", "cfg", "cache", "config", "share", "run"].map((key) => {
    const path = join(root, key);
    mkdirSync(path, { mode: 0o700 });
    return [key, path];
  }));
  const path = join(dirs.data, "chord.sock");
  const env = { PATH: process.env.PATH, HOME: dirs.home, PI_CODING_AGENT_DIR: dirs.cfg,
    XDG_DATA_HOME: dirs.share, XDG_CONFIG_HOME: dirs.config, XDG_CACHE_HOME: dirs.cache,
    XDG_RUNTIME_DIR: dirs.run, PI_OFFLINE: "1" };
  let daemon: ReturnType<typeof spawn> | undefined;
  let port = 0;
  let token = "";
  const peers = new Set<Peer>();
  let passed = 0;
  let failed = 0;

  async function start() {
    const child = spawn(resolve(bin!), ["start", "--dir", dirs.data, "--home", dirs.home,
      "--port", "0", "--ready-fd", "3"], { env, stdio: ["ignore", "ignore", "pipe", "pipe"] });
    daemon = child;
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    const ready = await within(new Promise<string>((res, rej) => {
      let data = "";
      child.once("error", rej);
      child.once("exit", (code, signal) => rej(new Error(`ribod exited (${code ?? signal})\n${stderr}`)));
      child.stdio[3]!.on("data", (chunk: Buffer) => {
        data += chunk.toString();
        if (data.includes("\n")) res(data.split("\n")[0]);
      });
    }), "daemon ready fd", 12_000);
    port = JSON.parse(ready).port;
    ok(port > 0);
  }
  async function stop() {
    const child = daemon;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    await reapChild(child, once(child, "exit"));
  }
  async function local(greet = true, { answerHeartbeats = false } = {}) {
    const peer = await unix(path, answerHeartbeats);
    peers.add(peer);
    if (greet) await peer.greet();
    return peer;
  }
  async function web(greet = true) {
    const peer = await websocket(port, token);
    peers.add(peer);
    if (greet) await peer.greet();
    return peer;
  }
  async function run(name: string, test: () => Promise<void> | void) {
    try {
      await test();
      passed++;
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${name}`, error);
    } finally {
      for (const peer of peers) peer.close();
      peers.clear();
    }
  }
  async function runBloodTest(test: string, label: string, timeout = 180_000) {
    const proc = spawn("blood", ["test", "pkg/ribo_chord", "-k", test, "--timeout", "60"], {
      env: { ...process.env, BLOOD_NO_VERDICT_CACHE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    for (const stream of [proc.stdout, proc.stderr]) stream.on("data", chunk => { log += chunk; });
    const exited = once(proc, "exit");
    try {
      const [status] = await within(exited, label, timeout);
      eq(status, 0, log || label);
    } finally {
      await reapChild(proc, exited);
    }
  }
  async function writeWal(test: string) {
    const writer = Bun.spawn(["blood", "test", "pkg/ribo_chord", "-k", test], {
      env: { ...process.env, MARROW_CHORD_E2E_DIR: dirs.data, BLOOD_NO_VERDICT_CACHE: "1" },
      stdout: "inherit", stderr: "inherit",
    });
    try {
      eq(await within(writer.exited, "second WAL writer", 180_000), 0);
    } finally {
      await reapChild(writer, writer.exited);
    }
  }

  try {
    await start();
    token = await ownerToken(port, join(dirs.data, "server.sock"));
    await run("chord.sock has mode 0600", () => eq(statSync(path).mode & 0o777, 0o600));
    await run("IPC capabilities intersect with the daemon's supported bits", async () => {
      const c = await local(false);
      c.write(ipc(IPC.hello, Buffer.of(0x81, 0x18, 0xff)));
      eq(await c.inbox.read(), { type: IPC.hello, body: Buffer.of(0x81, 7) });
      await c.greet();
    });
    await run("IPC Ping preserves a 64-bit sequence number", async () => {
      const c = await local(false);
      const body = Buffer.from("811bffffffffffffffff", "hex");
      c.write(ipc(IPC.ping, body));
      eq(await c.inbox.read(), { type: IPC.pong, body });
    });
    await run("Unix and WebSocket handshakes advertise the same daemon incarnation", async () => {
      const [a, b] = await Promise.all([local(false), web(false)]);
      const [localId, webId] = await Promise.all([a.greet(), b.greet()]);
      eq(localId, webId);
    });
    await run("Unix Wire v6 Ping/Pong", async () => { await (await local()).ping(); });
    await run("WebSocket Wire v6 Ping/Pong", async () => { await (await web()).ping(); });
    await run("unsupported Unix Wire version closes the connection", async () => {
      const c = await local(false);
      c.send(hello(5));
      await within(c.ended, "version rejection");
    });
    await run("unsupported WebSocket Wire version closes the connection", async () => {
      const c = await web(false);
      c.send(hello(5));
      eq(await within(c.ended, "version rejection"), 1002);
    });
    await run("WebSocket selects the first offered non-credential subprotocol without echoing the credential", async () => {
      const [status, ...headers] = await upgradeHeaders(port, `pi.token.${token}, other, pi-roam`);
      ok(status.startsWith("http/1.1 101 "));
      eq(headers.filter(header => header.startsWith("sec-websocket-protocol:")), ["sec-websocket-protocol: other"]);
      ok(!headers.some(header => header.includes("pi.token.")));
    });
    await run("WebSocket accepts a token-only offer with no selected subprotocol", async () => {
      const [status, ...headers] = await upgradeHeaders(port, `pi.token.${token}`);
      ok(status.startsWith("http/1.1 101 "));
      ok(!headers.some(header => header.startsWith("sec-websocket-protocol:")));
    });
    await run("WebSocket rejects an authenticated upgrade from an unrelated origin", async () => {
      const [status, ...headers] = await upgradeHeaders(port, `pi-roam, pi.token.${token}`, "http://example.invalid");
      ok(status.startsWith("http/1.1 403 "));
      ok(!headers.some(header => header.startsWith("sec-websocket-protocol:")));
      await (await web()).ping();
    });
    await run("WebSocket echoes a clean application close code", async () => {
      const c = await web();
      c.close();
      eq(await within(c.ended, "WebSocket close handshake"), 1000);
    });
    await run("Unix IPC reassembles a split header and body", async () => {
      const c = await local();
      const first = ipc(IPC.wire, wire(W.ping));
      const second = ipc(IPC.ping, Buffer.of(0x81, 1));
      c.write(Buffer.concat([first, second.subarray(0, 5)]));
      (await c.frame(W.pong)).done();
      c.write(second.subarray(5, 13));
      await Bun.sleep(20);
      c.write(second.subarray(13));
      eq(await c.inbox.read(), { type: IPC.pong, body: Buffer.of(0x81, 1) });
    });
    await run("Unix IPC delivers coalesced frames in order", async () => {
      const c = await local(false);
      c.write(Buffer.concat([ipc(IPC.ping, Buffer.of(0x81, 9)), ipc(IPC.ping, Buffer.of(0x81, 8))]));
      eq((await c.inbox.read()).body, Buffer.of(0x81, 9));
      eq((await c.inbox.read()).body, Buffer.of(0x81, 8));
    });

    // link/ipc.test.ts — ordered binary messages and a disconnect mid-send.
    // Exercise the native Unix header and CBOR checks before Wire dispatch.
    const header = (kind: number, flags: number, length: number) => {
      const bytes = ipc(kind, Buffer.alloc(0));
      bytes[3] = flags;
      bytes.writeUInt32LE(length, 8);
      return bytes;
    };
    for (const [name, frame] of [
      ["unknown IPC type before its body arrives", header(7, 0, 4096)],
      ["reserved IPC flag", header(IPC.wire, 2, 1)],
      ["missing descriptor promised by IPC flags", header(3, 1, 32)],
      ["IPC frame above the 16 MiB limit", header(IPC.wire, 0, 2 ** 24 + 1)],
      ["negative CBOR capability mask", ipc(IPC.hello, Buffer.of(0x81, 0x20))],
      ["truncated CBOR uint64", ipc(IPC.ping, Buffer.of(0x81, 0x1b, 1))],
      ["indefinite CBOR ping tuple", ipc(IPC.ping, Buffer.of(0x9f, 1, 0xff))],
      ["bad IPC header", Buffer.alloc(12)],
      ["unknown IPC type", ipc(39, Buffer.of(0))],
      ["trailing CBOR bytes", ipc(IPC.ping, Buffer.of(0x81, 0, 0))],
      ["unknown Wire frame", ipc(IPC.wire, Buffer.of(31))],
      ["trailing Wire bytes", ipc(IPC.wire, Buffer.of(W.ping, 0))],
      ["truncated Wire list", ipc(IPC.wire, wire(W.follow, v(1), v(2), v(0)))],
      ["oversized Wire hold type", ipc(IPC.wire, hold(1, ["x".repeat(257), 1, PLACES[2]]))],
    ] as const) {
      await run(`${name} closes only its Unix connection`, async () => {
        const [bad, good] = await Promise.all([local(false), local()]);
        bad.write(frame);
        await within(bad.ended, "malformed frame rejection");
        await good.ping();
      });
    }

    for (const kind of ["hello", "ping", "pong"] as const) {
      for (const length of [1, 19]) {
        await run(`Unix IPC rejects impossible ${kind} length ${length} before the body arrives`, async () => {
          const [bad, sibling] = await Promise.all([local(false), local()]);
          bad.write(header(IPC[kind], 0, length));
          await within(bad.ended, "control header rejection");
          await sibling.ping();
        });
      }
    }
    await run("Unix IPC accepts the widest definite CBOR tuple and sequence", async () => {
      const c = await local(false);
      const tuple = Buffer.from("9b00000000000000011bffffffffffffffff", "hex");
      c.write(ipc(IPC.ping, tuple));
      eq(await c.inbox.read(), { type: IPC.pong, body: Buffer.from("811bffffffffffffffff", "hex") });
      await c.greet();
    });
    // remote/host-link.ts rejects relay origins on direct child links. In
    // particular, never drop the origin and reuse the direct binding's ID.
    for (const [name, frame] of [
      ["Hold", hold(2, PLACES)],
      ["Call", call(1, 1, 0)],
      ["Release", wire(W.release, v(1))],
    ] as const) {
      await run(`Unix IPC rejects a relay ${name} on a direct connection`, async () => {
        const [c, sibling] = await Promise.all([local(), local()]);
        for (const peer of [c, sibling]) peer.send(hold(1, PLACES));
        const [, snapshot] = await Promise.all([c.bound(1), sibling.bound(1)]);
        c.send(wire(frame[0] | 128, v(7), frame.subarray(1)));
        await within(c.ended, "direct link origin rejection");
        sibling.send(call(1, 1, 0));
        eq((await sibling.result(1)).body, snapshot.members.get(0));
      });
    }

    await run("truncated Wire payload closes only its WebSocket connection", async () => {
      const [bad, good] = await Promise.all([web(), web()]);
      bad.send(wire(W.call, v(1), v(1), v(0), v(1), v(4), Buffer.of(0x7b)));
      eq(await within(bad.ended, "malformed WebSocket frame rejection"), 1002);
      await good.ping();
    });

    for (const [name, contract, open] of [
      ["Unix rejects contract version mismatch", [WORKSPACE[0], 99, WORKSPACE[2]], local],
      ["WebSocket rejects contract fingerprint mismatch", [WORKSPACE[0], 1, "0000000000000000"], web],
    ] as const) {
      await run(name, async () => {
        const c = await open();
        c.send(hold(1, contract, { workspace: "home" }));
        const r = await c.frame(W.failed);
        eq(r.uint(), 1);
        eq(r.uint(), 1);
        eq(JSON.parse(r.text()).code, "unsupported_contract");
        eq(r.uint(), 0);
        r.done();
        await c.ping();
      });
    }

    await run("parallel Unix and WebSocket holds bind independently", async () => {
      const [a, b, c] = await Promise.all([local(), local(), web()]);
      for (const peer of [a, b, c]) peer.send(hold(1, WORKSPACE, { workspace: "home" }));
      const bounds = await Promise.all([a.bound(1), b.bound(1), c.bound(1)]);
      for (const binding of bounds) {
        eq(binding.members.get(0), bounds[0].members.get(0));
        ok(binding.grants.includes(6));
      }
    });
    await run("duplicate hold IDs fail without dropping the original binding", async () => {
      const c = await local();
      c.send(hold(1, PLACES));
      await c.bound(1);
      c.send(hold(1, PLACES));
      const r = await c.frame(W.failed);
      eq(r.uint(), 1);
      eq(r.uint(), 1);
      eq(JSON.parse(r.text()).code, "duplicate_hold");
      eq(r.uint(), 0);
      r.done();
      c.send(call(1, 1, 0));
      ok(Array.isArray((await c.result(1)).body));
    });
    await run("releasing one hold leaves its sibling callable and frees the released ID", async () => {
      const c = await local();
      for (const id of [1, 2]) c.send(hold(id, PLACES));
      await c.bound(1);
      await c.bound(2);
      c.send(wire(W.release, v(1)));
      c.send(call(1, 1, 0));
      // packages/chord/src/remote/provider.ts:774-775 ignores the released Hold.
      await c.ping();
      c.send(call(2, 2, 0));
      ok(Array.isArray((await c.result(2)).body));
      c.send(hold(1, PLACES));
      await c.bound(1);
    });
    await run("initial Follow selects watched workspace members", async () => {
      const c = await web();
      c.send(hold(1, WORKSPACE, { workspace: "home" }, [2]));
      const b = await c.bound(1);
      eq(b.follows, 1);
      ok(b.members.has(2));
      ok(!b.members.has(0));
    });
    await run("Follow publishes fresh and retired members before the next Pong", async () => {
      const c = await local();
      c.send(hold(1, WORKSPACE, { workspace: "home" }, [0]));
      await c.bound(1);
      c.send(follow(1, 2, [2]));
      c.send(wire(W.ping));
      const [state] = await c.states();
      eq(state.id, 1);
      eq(state.retired, [0]);
      eq(state.fresh, [[2, 2]]);
      eq((state.members.get(2) as unknown[][])[0][0], "r");
      (await c.frame(W.pong)).done();
    });
    await run("older Follow generations cannot overwrite a newer watch on mutation", async () => {
      const c = await web();
      c.send(hold(1, WORKSPACE, { workspace: "home" }, []));
      await c.bound(1);
      c.send(call(1, 1, 2, { kind: "pi.things.folder", name: "Before" }));
      const { workspace } = (await c.result(1)).body as { workspace: string };
      ok(workspace);
      c.send(wire(W.release, v(1)));
      c.send(hold(2, WORKSPACE, { workspace }, [0]));
      await c.bound(2);
      c.send(follow(2, 3, [2]));
      eq((await c.states())[0].fresh, [[2, 3]]);
      c.send(follow(2, 2, [0]));
      await c.ping();
      c.send(call(2, 2, 6, { name: "After" }));
      await c.result(2);
      const [changed] = await c.states();
      eq(changed.id, 2);
      eq([...changed.members.keys()], [2]);
      const [[op, workspaceState]] = changed.members.get(2) as [[string, { name: string }]];
      eq(op, "r");
      eq(workspaceState.name, "After");
      c.send(follow(2, 4, [0]));
      eq((await c.states())[0].retired, [2]);
    });
    await run("preference deltas precede the mutation result and update both holds", async () => {
      const c = await local();
      for (const id of [1, 2]) c.send(hold(id, PREF, { key: "pi.chrome.theme" }));
      await c.bound(1);
      await c.bound(2);
      c.send(call(1, 1, 0, { version: 1, value: "dark" }));
      const states = await c.states();
      eq(states.map((s) => s.id), [1, 2]);
      for (const state of states) eq(state.members.get(0), [["r", { version: 1, value: "dark" }]]);
      await c.result(1);
    });
    // A place name is capped at 200 characters. Carry the compressible data in
    // the persisted directory field so both the request and replies stay large.
    const paddedDirectory = (value: string, count: number) =>
      dirs.home + "/" + value.repeat(count);
    await run("daemon inflates a compressed request larger than 16 KiB decoded", async () => {
      const c = await local();
      const name = "Compressed place";
      const directory = paddedDirectory("text", 8_000);
      c.send(hold(1, PLACES));
      await c.bound(1);
      c.send(call(1, 1, 1, { id: "wire-compressed", name, directory }, true));
      const [state] = await c.states();
      const reply = await c.result(1);
      eq(reply.compressed, 1);
      eq(state.compressed, 1);
      eq((reply.body as { name: string }).name, name);
      eq((reply.body as { directory: string }).directory, directory);
      eq(state.members.get(0), [["r", reply.body]]);
    });
    await run("daemon receives an uncompressed Unix Wire frame larger than 256 KiB", async () => {
      const c = await local();
      c.send(hold(1, PLACES));
      await c.bound(1);
      c.send(call(1, 1, 0, { padding: "x".repeat(300_000) }));
      ok(Array.isArray((await c.result(1)).body));
      await c.ping();
    });
    await run("one places mutation fans out to Unix and WebSocket watchers", async () => {
      const [a, b, c] = await Promise.all([local(), local(), web()]);
      for (const peer of [a, b, c]) peer.send(hold(1, PLACES));
      await Promise.all([a.bound(1), b.bound(1), c.bound(1)]);
      a.send(call(1, 1, 1, { id: "wire-persisted", name: "Wire persisted", directory: dirs.home }));
      const deltas = await Promise.all([a.states(), b.states(), c.states()]);
      const { body } = await a.result(1);
      for (const [state] of deltas) eq(state.members.get(0), [["r", body]]);
    });
    await run("released watchers receive no broadcast after their Pong fence", async () => {
      const [a, b] = await Promise.all([local(), web()]);
      for (const peer of [a, b]) peer.send(hold(1, PLACES));
      await Promise.all([a.bound(1), b.bound(1)]);
      b.send(wire(W.release, v(1)));
      await b.ping();
      a.send(call(1, 1, 1, { id: "wire-unwatched", name: "Unwatched", directory: dirs.home }));
      await a.states();
      await a.result(1);
      await b.ping();
    });
    for (const [transport, open] of [["Unix", local], ["WebSocket", web]] as const) {
      const principal = (json: string) => wire(W.principal, v(1), v(1), text(json));
      const withHoldPrincipal = (json: string) =>
        wire(W.hold, hold(1, PLACES).subarray(1, -1), v(1), text(json));
      // link/message.test.ts — unknown kinds and flags, safe varints, optional
      // Hold fields and bounded lists. link/values.test.ts — strict UTF-8 JSON
      // where a value is owned. link/websocket.test.ts — isolate a bad peer.
      const holdFlags = (flags: number, ...fields: Buffer[]) =>
        wire(W.hold, hold(9, PLACES).subarray(1, -1), Buffer.of(flags), ...fields);
      const holdPart = (params: Buffer) => wire(W.hold, v(9), text(PLACES[0]), v(1),
        Buffer.from(PLACES[2], "hex"), params, text("local"), text("{}"), v(0));
      const plugin = text('{"kind":"plugin","code":"busy","message":"later","details":{"retry":1}}');
      const chord = text('{"kind":"chord","error":{"code":"too_large","reason":"part","message":"large"}}');
      const badMember = text('{"kind":"plugin","message":"missing code"}');
      for (const [label, frame] of [
        ["Error without a tagged failure", wire(W.error, v(1), text("{}"))],
        ["Error with unknown kind", wire(W.error, v(1), text('{"kind":"other","error":null}'))],
        ["Error with plugin code shadowed by a number", wire(W.error, v(1),
          text('{"kind":"plugin","code":"ok","message":"m","co\\u0064e":1}'))],
        ["Gone with a non-string plugin message", wire(W.gone, v(1), text('{"kind":"plugin","code":"c","message":[]}'))],
        ["Gone with a stack outside plugin details", wire(W.gone, v(1),
          text('{"kind":"plugin","code":"c","message":"m","stack":"private"}'))],
        ["Failed missing its Chord error", wire(W.failed, v(1), v(0), text('{"kind":"chord"}'), v(1))],
        ["Failed mixing Chord and plugin fields", wire(W.failed, v(1), v(3),
          text('{"kind":"chord","error":{},"code":"forbidden"}'), v(0))],
        ["Bound with a malformed second failed member", wire(W.bound, v(1), v(1), v(0), v(0),
          v(5), v(0), plugin, v(1), badMember, v(2))],
        ["State with a malformed failure on a later hold", wire(W.state, v(2),
          v(1), v(0), v(4), v(0), chord, v(2), v(0), v(4), v(1), badMember)],
        ["State with a null failure and a fresh generation", wire(W.state, v(1), v(1), v(0),
          v(6), v(1), text("null"), v(1), v(1), v(2))],
        ["Principal shadowed by a numeric kind", principal('{"kind":"person","kind":42}')],
        ["Hold principal shadowed by an escaped kind", withHoldPrincipal('{"kind":"person","k\\u0069nd":null}')],
        ["unknown Wire kind after Hello", wire(21)],
        ["unknown high Hold flag", holdFlags(128)],
        ["Hold chain longer than 32", holdFlags(4, v(33), Buffer.alloc(33 * 16))],
        ["truncated incarnation on Hold", holdFlags(2, Buffer.alloc(15))],
        ["invalid JSON Hold parameters", holdPart(rawPart("["))],
        ["invalid deflated Hold parameters", holdPart(rawPart("not JSON", true))],
        ["invalid UTF-8 Hold parameters", holdPart(wire(6, Buffer.of(34, 255, 34)))],
        ["unsafe eighth byte of a call ID", wire(W.call, v(2 ** 53), v(1), v(0), v(0))],
        ["unterminated Follow generation", wire(W.follow, v(1), v(0), Buffer.alloc(8, 128))],
        ["impossible Bound grant count", wire(W.bound, v(1), v(1), v(Number.MAX_SAFE_INTEGER), v(0), v(0))],
        ["State missing a fresh generation", wire(W.state, v(1), v(1), v(0), v(2), v(1), v(0))],
        ["Result with reserved payload bits", wire(W.result, v(1), v(5), part({}))],
        ["invalid UTF-8 in a Wire error string", wire(W.error, v(1), v(3), Buffer.of(34, 255, 34))],
        ["plain malformed call JSON", wire(W.call, v(1), v(1), v(0), v(1), rawPart('{"id":'))],
        ["deflated malformed call JSON", wire(W.call, v(1), v(1), v(0), v(1), rawPart('{"id":', true))],
        ["non-object Principal", principal("null")],
        ["Principal without a kind", principal('{"person":"owner"}')],
        ["non-string Principal kind", principal('{"kind":42}')],
        ["invalid principal on Hold", withHoldPrincipal("[]")],
        ["Retry with no hops remaining", wire(W.retry, v(1), v(0))],
        ["Retry with too many hops", wire(W.retry, v(1), v(17))],
      ] as const) {
        await run(`${transport} closes on ${label}`, async () => {
          const [bad, good] = await Promise.all([open(), open()]);
          bad.send(hold(1, PLACES));
          await bad.bound(1);
          bad.send(frame);
          const close = await within(bad.ended, "protocol rejection");
          if (transport === "WebSocket") eq(close, 1002);
          await good.ping();
        });
      }
      await run(`${transport} keeps the last escaped plugin fields and opaque Chord payloads`, async () => {
        const c = await open();
        c.send(wire(W.error, v(99), text('{"kind":0,"kind":"plugin","code":[],"co\\u0064e":"c","message":""}')));
        c.send(wire(W.gone, v(99), text('{"kind":"chord","error":null}')));
        await c.ping();
      });
      await run(`${transport} reads member failures beside Follow, retirement and fresh fields`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        const snapshot = await c.bound(1);
        c.send(wire(W.bound, v(1), v(99), v(0), v(0), v(5), v(0), plugin, v(1), chord, v(128)));
        c.send(wire(W.state, v(1), v(99), v(0), v(7), v(0), chord, v(1), v(1), v(1), v(0), v(129)));
        c.send(call(1, 1, 0));
        eq((await c.result(1)).body, snapshot.members.get(0));
      });
      await run(`${transport} retires each duplicated Hold index once on an empty Follow`, async () => {
        const c = await open();
        c.send(hold(1, WORKSPACE, { workspace: "home" }, [1, 0, 1, 0]));
        const snapshot = await c.bound(1);
        ok(snapshot.members.has(0) && snapshot.members.has(1));
        c.send(follow(1, 2, []));
        const [state] = await c.states();
        eq(state.retired, [0, 1]);
        eq(state.fresh, []);
        eq(state.members.size, 0);
        await c.ping();
      });
      await run(`${transport} starts repeated Follow members once in binding order`, async () => {
        const c = await open();
        c.send(hold(1, WORKSPACE, { workspace: "home" }, []));
        const before = await c.bound(1);
        ok(!before.members.has(0) && !before.members.has(1));
        c.send(follow(1, 128, [1, 1, 0, 1]));
        const [state] = await c.states();
        eq([...state.members.keys()], [0, 1]);
        eq(state.fresh, [[0, 128], [1, 128]]);
        c.send(follow(1, 129, []));
        eq((await c.states())[0].retired, [0, 1]);
      });
      await run(`${transport} rebind with all Hold flags preserves a maximum chain and Follow generation boundary`, async () => {
        const c = await open();
        const base = hold(1, WORKSPACE, { workspace: "home" });
        c.send(wire(W.hold, base.subarray(1, -1), v(63), text('{"kind":"person","person":"peer"}'),
          randomBytes(16), v(32), randomBytes(32 * 16), v(0), v(2), v(1), v(1), v(Number.MAX_SAFE_INTEGER)));
        const initial = await c.bound(1);
        eq(initial.follows, Number.MAX_SAFE_INTEGER);
        ok(initial.members.has(1) && !initial.members.has(0));
        c.send(follow(1, Number.MAX_SAFE_INTEGER - 1, [0]));
        await c.ping();
        c.send(wire(W.release, v(1)));
        c.send(hold(1, WORKSPACE, { workspace: "home" }, [0]));
        const rebound = await c.bound(1);
        eq(rebound.follows, 1);
        ok(rebound.members.has(0) && !rebound.members.has(1));
      });
      await run(`${transport} exposes a native missing-place failure as a Wire plugin error`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-missing" }));
        eq(await c.error(1), { kind: "plugin", code: "not_found", message: "place not found: wire-missing" });
        await c.ping();
      });
      await run(`${transport} uses final duplicate properties for Hold, Principal and Call trace`, async () => {
        const c = await open();
        c.send(withHoldPrincipal('{"kind":false,"kind":"person"}'));
        await c.bound(1);
        c.send(principal('{"kind":{},"kind":"owner"}'));
        c.send(wire(W.call | 64, text('{"id":null,"id":"ok"}'),
          call(1, 1, 0, { method: "places.get", id: "wire-persisted" }).subarray(1)));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
      });
      // remote/consumer.test.ts — a reply crossing cancellation and stale
      // bound/state after release. remote/remote-object.test.ts — sibling
      // references survive a release. remote/hold.test.ts — re-follow fences.
      await run(`${transport} late Abort does not cancel a reused call ID`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        const get = call(7, 1, 0, { method: "places.get", id: "wire-persisted" });
        c.send(get);
        c.send(wire(W.abort, v(7)));
        const original = await c.result(7);
        await c.ping();
        c.send(get);
        eq(await c.result(7), original);
      });
      await run(`${transport} stale Follow, State and Event after release leave the sibling unchanged`, async () => {
        const c = await open();
        for (const id of [1, 2]) c.send(hold(id, WORKSPACE, { workspace: "home" }, [2]));
        await c.bound(1);
        const sibling = await c.bound(2);
        c.send(wire(W.release, v(1)));
        c.send(follow(1, 9, [0]));
        c.send(wire(W.state, v(1), v(1), v(1), v(2), part([["r", null]]), v(0)));
        c.send(wire(W.event, v(1), v(1), v(2), v(1), part({ stale: true }, true)));
        await c.ping();
        c.send(follow(2, 2, [2]));
        const [state] = await c.states();
        eq(state.id, 2);
        eq(state.members.get(2), [["r", sibling.members.get(2)]]);
      });
      await run(`${transport} re-follow after an empty set ignores a duplicate generation`, async () => {
        const c = await open();
        c.send(hold(1, WORKSPACE, { workspace: "home" }, [0, 1]));
        const first = await c.bound(1);
        c.send(follow(1, 2, []));
        const [empty] = await c.states();
        eq(empty.retired, [0, 1]);
        eq(empty.members.size, 0);
        c.send(follow(1, 2, [0]));
        c.send(follow(1, 3, [1]));
        const [fresh] = await c.states();
        eq(fresh.fresh, [[1, 3]]);
        eq(fresh.retired, []);
        eq(fresh.members.get(1), [["r", first.members.get(1)]]);
        await c.ping();
      });
      await run(`${transport} a re-held ID starts a new Follow generation after release`, async () => {
        const c = await open();
        c.send(hold(1, WORKSPACE, { workspace: "home" }, [1]));
        await c.bound(1);
        c.send(follow(1, Number.MAX_SAFE_INTEGER, [2]));
        eq((await c.states())[0].fresh, [[2, Number.MAX_SAFE_INTEGER]]);
        c.send(wire(W.release, v(1)));
        c.send(hold(1, WORKSPACE, { workspace: "home" }, [0]));
        eq((await c.bound(1)).follows, 1);
        c.send(follow(1, 2, [1]));
        const [state] = await c.states();
        eq(state.retired, [0]);
        eq(state.fresh, [[1, 2]]);
      });
      await run(`${transport} accepts a principal record with extension fields`, async () => {
        const c = await open();
        c.send(withHoldPrincipal('{"kind":"person","person":"unrecognized","extension":true}'));
        await c.bound(1);
        c.send(principal('{"kind":"person","person":"unrecognized"}'));
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-persisted" }));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
        await c.ping();
      });
      await run(`${transport} ignores peer Revoke control on a direct link`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(wire(W.revoke, text('{"kind":"person","person":"owner"}')));
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-persisted" }));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
      });
      await run(`${transport} interprets an old-marked call against its current stable binding`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        const args = { method: "places.get", id: "wire-persisted" };
        c.send(wire(W.call | 32, call(1, 1, 0, args).subarray(1)));
        c.send(call(2, 1, 0, args));
        eq((await c.result(1)).body, (await c.result(2)).body);
      });
      await run(`${transport} accepts Failed retry milliseconds and Gone envelopes as Wire input`, async () => {
        const c = await open();
        const error = text('{"kind":"plugin","code":"offline","message":"Peer unavailable"}');
        for (const retry of [0, 1, 501, Number.MAX_SAFE_INTEGER]) {
          c.send(wire(W.failed, v(1), v(0), error, v(retry)));
        }
        c.send(wire(W.gone, v(1), error));
        await c.ping();
      });
      await run(`${transport} handles a burst of completed calls and reuses a released hold ID`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        const ids = Array.from({ length: 64 }, (_, index) => index + 1);
        for (const id of ids) c.send(call(id, 1, 0, { method: "places.get", id: "wire-persisted" }));
        c.send(wire(W.release, v(1)));
        c.send(call(65, 1, 0));
        c.send(hold(1, PLACES));
        for (const id of ids) eq(((await c.result(id)).body as { id: string }).id, "wire-persisted");
        // packages/chord/src/remote/provider.ts:774-775 ignores Call 65 after Release.
        // The next frame must be the new Bound, with no intervening Error.
        await c.bound(1);
        c.send(call(66, 1, 0, { method: "places.get", id: "wire-persisted" }));
        eq(((await c.result(66)).body as { id: string }).id, "wire-persisted");
      });
      await run(`${transport} restores a multi-member Follow snapshot on a replacement link`, async () => {
        const first = await open();
        first.send(hold(1, WORKSPACE, { workspace: "home" }, [0, 1]));
        const before = await first.bound(1);
        eq([...before.members.keys()].sort(), [0, 1, 2, 3]);
        eq(before.follows, 1);
        first.close();
        await within(first.ended, "old link close");
        const second = await open();
        second.send(hold(1, WORKSPACE, { workspace: "home" }, [0, 1]));
        eq(await second.bound(1), before);
        second.send(follow(1, 2, [1]));
        const [change] = await second.states();
        eq(change.retired, [0]);
        eq([...change.members.keys()], [1]);
        eq(change.fresh, [[1, 2]]);
      });
      await run(`${transport} rejects a zero-byte Wire message`, async () => {
        const c = await open();
        c.send(Buffer.alloc(0));
        await within(c.ended, "empty message rejection");
      });
      await run(`${transport} opens deflated Hold parameters`, async () => {
        const c = await open();
        c.send(hold(1, WORKSPACE, { workspace: "home" }, [2], "local", true));
        eq(((await c.bound(1)).members.get(2) as { workspace: string }).workspace, "home");
      });
      await run(`${transport} accepts opaque compressed Event, Bound, State and segmented Result slots`, async () => {
        const c = await open();
        const blob = "印".repeat(6000);
        c.send(wire(W.event, v(1), v(1), v(2), v(3), part(blob, true)));
        c.send(wire(W.bound, v(1), v(1), v(0), v(1), v(2), part(blob, true), v(0)));
        c.send(wire(W.state, v(1), v(1), v(1), v(2), part([["r", blob]], true), v(0)));
        c.send(wire(W.result, v(5), v(3), part(blob, true), v(1), v(2), Buffer.of(7, 8)));
        await c.ping();
      });
      await run(`${transport} compresses a large snapshot and list result identically`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        const b = await c.bound(1);
        eq(b.compressed, 1);
        c.send(call(1, 1, 0));
        const reply = await c.result(1);
        eq(reply.compressed, 1);
        eq(reply.body, b.members.get(0));
      });
      await run(`${transport} returns a JSON Error for deflated invalid arguments`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(call(1, 1, 1, { name: "", padding: "x".repeat(20_000) }, true));
        ok(JSON.stringify(await c.error(1)).includes("invalid_arg"));
        await c.ping();
      });
      await run(`${transport} fences pipelined calls and answers every Ping`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        for (const id of [127, 128, 16383, 16384, Number.MAX_SAFE_INTEGER]) {
          c.send(call(id, 1, 0, { method: "places.get", id: "wire-persisted" }));
          c.send(wire(W.ping));
        }
        for (const id of [127, 128, 16383, 16384, Number.MAX_SAFE_INTEGER]) {
          eq(((await c.result(id)).body as { id: string }).id, "wire-persisted");
          (await c.frame(W.pong)).done();
        }
      });
      await run(`${transport} accepts a 256-code-point type and address kind`, async () => {
        const c = await open();
        c.send(hold(1, ["🍊".repeat(256), 1, PLACES[2]], {}, undefined, "界".repeat(256)));
        await c.bound(1);
        await c.ping();
      });

      // link/values.test.ts — segmented `$bytes` validation on endpoint decode
      // vs plain non-segmented JSON where `$bytes` is ordinary data.
      const segFrame = (kind: number, id: number, json: string, segs: Buffer[], deflated = false) => {
        const prefix = kind === W.call ? wire(W.call, v(id), v(1), v(0)) : wire(W.result, v(id));
        return wire(prefix[0], prefix.subarray(1), v(3), rawPart(json, deflated),
          v(segs.length), ...segs.map(s => v(s.length)), ...segs);
      };
      for (const [label, frame] of [
        ["segmented Call with $bytes index past segments", segFrame(W.call, 1, '{"a":[{"$bytes":1}]}', [Buffer.of(1)])],
        ["segmented Call with zero segments and $bytes:0", segFrame(W.call, 1, '{"$bytes":0}', [])],
        ["segmented Call with string $bytes index", segFrame(W.call, 1, '{"a":[{"$bytes":"0"}]}', [Buffer.of(1)])],
        ["segmented Call with float $bytes index", segFrame(W.call, 1, '{"$bytes":1.5}', [Buffer.of(1), Buffer.of(2)])],
        ["segmented Call with negative $bytes index", segFrame(W.call, 1, '{"$bytes":-1}', [Buffer.of(1)])],
        ["segmented Call with bool $bytes index", segFrame(W.call, 1, '{"$bytes":true}', [Buffer.of(1)])],
        ["segmented Call with null $bytes index", segFrame(W.call, 1, '{"$bytes":null}', [Buffer.of(1)])],
        ["segmented Call with sibling key next to $bytes", segFrame(W.call, 1, '{"a":[{"$bytes":0,"x":1}]}', [Buffer.of(1)])],
        ["segmented Call with escaped $bytes and sibling key", segFrame(W.call, 1, '{"\\u0024bytes":0,"x":1}', [Buffer.of(1)])],
        ["segmented Call where final duplicate $bytes is malformed", segFrame(W.call, 1, '{"$bytes":0,"$bytes":"bad"}', [Buffer.of(1)])],
        ["segmented Call with out-of-bounds $bytes under __proto__", segFrame(W.call, 1, '{"__proto__":{"$bytes":1}}', [Buffer.of(1)])],
        ["deflated segmented Call with nested malformed $bytes", segFrame(W.call, 1, '{"a":[{"b":{"$bytes":2}}]}', [Buffer.of(1)], true)],
      ] as const) {
        await run(`${transport} closes on ${label}`, async () => {
          const [bad, good] = await Promise.all([open(), open()]);
          bad.send(hold(1, PLACES));
          await bad.bound(1);
          bad.send(frame);
          const close = await within(bad.ended, label);
          if (transport === "WebSocket") eq(close, 1002);
          await good.ping();
        });
      }
      await run(`${transport} ignores unmatched malformed segmented Results while Ping and Call succeed`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        // Unmatched segmented Results stay lazy: wire decode never validates
        // them when no call owns the reply.
        c.send(segFrame(W.result, 5, '{"a":[{"$bytes":1}]}', [Buffer.of(1)]));
        c.send(segFrame(W.result, 6, '{"$bytes":0}', []));
        c.send(segFrame(W.result, 7, `{"deep":${"[".repeat(512)}0${"]".repeat(512)}}`, [Buffer.of(1)]));
        c.send(segFrame(W.result, 8, '{"\\ud800":{"$bytes":1},"\\ud801":0}', [Buffer.of(1)]));
        await c.ping();
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-persisted" }));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
      });
      await run(`${transport} ignores unmatched oversized segmented Result while Ping and Call succeed`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        // Compressed payload expanding beyond 64 MiB must not be inflated or rejected.
        const bigDeflated = deflateRawSync(Buffer.alloc(64 * 1024 * 1024 + 1, 32));
        c.send(wire(W.result, v(9), v(3), v(bigDeflated.length * 2 + 1), bigDeflated, v(1), v(1), Buffer.of(0)));
        await c.ping();
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-persisted" }));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
      });
      await run(`${transport} accepts plain non-segmented Call with literal $bytes keys`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-persisted", $bytes: 0, extra: true }));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
        c.send(call(2, 1, 0, { method: "places.get", id: "wire-persisted", meta: { $bytes: "literal" } }));
        eq(((await c.result(2)).body as { id: string }).id, "wire-persisted");
      });
      await run(`${transport} accepts valid segmented Call with duplicate final key, shadowed key, __proto__, and empty segs`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(segFrame(W.call, 1,
          '{"method":"places.get","id":"wire-persisted","a":{"$bytes":99},"a":1,"b":{"$bytes":"bad","$bytes":0},"__proto__":{"$bytes":0}}',
          [Buffer.of(9, 8)]));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
        c.send(segFrame(W.call, 2, '{"method":"places.get","id":"wire-persisted"}', []));
        eq(((await c.result(2)).body as { id: string }).id, "wire-persisted");
        c.send(segFrame(W.result, 9, '{"blob":{"$bytes":0}}', [Buffer.of(1, 2)]));
        await c.ping();
      });

      await run(`${transport} accepts exact JSON integer spellings for segmented $bytes indexes`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(segFrame(W.call, 1,
          '{"method":"places.get","id":"wire-persisted","a":{"$bytes":0.0},"b":{"$bytes":-0},"c":{"$bytes":1e0},"d":{"$bytes":1.0e+0}}',
          [Buffer.of(1), Buffer.of(2)]));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
        c.send(segFrame(W.result, 9, '{"a":{"$bytes":0.0},"b":{"$bytes":-0},"c":{"$bytes":1e0}}',
          [Buffer.of(1), Buffer.of(2)]));
        await c.ping();
      });
      await run(`${transport} accepts segmented JSON nesting depth 200`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        const deep = `{"method":"places.get","id":"wire-persisted","deep":${"[".repeat(199)}0${"]".repeat(199)}}`;
        c.send(segFrame(W.call, 1, deep, []));
        eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
        await c.ping();
      });
      await run(`${transport} rejects segmented JSON nesting depth 513`, async () => {
        const [bad, good] = await Promise.all([open(), open()]);
        bad.send(hold(1, PLACES));
        await bad.bound(1);
        const deep = `{"method":"places.get","id":"wire-persisted","deep":${"[".repeat(512)}0${"]".repeat(512)}}`;
        bad.send(segFrame(W.call, 1, deep, [Buffer.of(1)]));
        const close = await within(bad.ended, "depth 513 rejection");
        if (transport === "WebSocket") eq(close, 1002);
        await good.ping();
      });
      await run(`${transport} rejects malformed $bytes under distinct unpaired surrogate keys`, async () => {
        const [bad, good] = await Promise.all([open(), open()]);
        bad.send(hold(1, PLACES));
        await bad.bound(1);
        bad.send(segFrame(W.call, 1, '{"method":"places.get","id":"wire-persisted","\\ud800":{"$bytes":1},"\\ud801":0}',
          [Buffer.of(1)]));
        const close = await within(bad.ended, "surrogate key rejection");
        if (transport === "WebSocket") eq(close, 1002);
        await good.ping();
      });

      // remote/consumer.test.ts — error recovery without dropping the hold,
      // release isolation, and rehold on replacement link.
      await run(`${transport} recovers from call errors without closing the hold`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(call(1, 1, 0, { method: "places.get", id: "does-not-exist" }));
        const err = await c.error(1);
        ok(err && typeof err === "object");
        c.send(call(2, 1, 0, { method: "places.get", id: "wire-persisted" }));
        eq(((await c.result(2)).body as { id: string }).id, "wire-persisted");
        await c.ping();
      });
      await run(`${transport} ignores Calls on a released Hold while its sibling keeps receiving deltas`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        c.send(hold(2, PLACES));
        await c.bound(1);
        await c.bound(2);
        c.send(wire(W.release, v(1)));
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-persisted" }));
        // packages/chord/src/remote/provider.ts:774-775
        await c.ping();
        c.send(call(2, 2, 1, { id: `iso-${transport.toLowerCase()}`, name: "Isolated", directory: dirs.home }));
        const [st] = await c.states();
        eq(st.id, 2);
        eq(st.members.get(0), [["r", (await c.result(2)).body]]);
      });

      // data/failure.test.ts & state/framed.test.ts & host/cached-member.test.ts
      await run(`${transport} accepts all four Failed cause kinds and rejects unknown kind 4`, async () => {
        const c = await open();
        const errJson = text('{"kind":"plugin","code":"unavailable","message":"temporarily down"}');
        for (const kind of [0, 1, 2, 3]) {
          c.send(wire(W.failed, v(1), v(kind), errJson, v(0)));
        }
        await c.ping();
        c.send(wire(W.failed, v(1), v(4), errJson, v(0)));
        const close = await within(c.ended, "unknown fail cause rejection");
        if (transport === "WebSocket") eq(close, 1002);
      });
      await run(`${transport} compresses large nested State delta and Result byte-exact`, async () => {
        const c = await open();
        const pad = "Nested frame";
        const directory = paddedDirectory("nested-frame-", 1500);
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(call(1, 1, 1, { id: `big-${transport.toLowerCase()}`, name: pad, directory }));
        const [st] = await c.states();
        const res = await c.result(1);
        eq(st.compressed, 1);
        eq(res.compressed, 1);
        eq((res.body as { name: string }).name, pad);
        eq((res.body as { directory: string }).directory, directory);
        eq(st.members.get(0), [["r", res.body]]);
      });
      await run(`${transport} rejects malformed Bound error JSON and truncated State part`, async () => {
        const [bad1, bad2, good] = await Promise.all([open(), open(), open()]);
        bad1.send(wire(W.bound, v(1), v(1), v(0), v(0), v(2), v(0), text("{")));
        const c1 = await within(bad1.ended, "malformed Bound error_json");
        if (transport === "WebSocket") eq(c1, 1002);
        bad2.send(wire(W.state, v(1), v(1), v(1), v(0), v(20), Buffer.of(0x7b)));
        const c2 = await within(bad2.ended, "truncated State ops part");
        if (transport === "WebSocket") eq(c2, 1002);
        await good.ping();
      });
      await run(`${transport} swaps Follow sets cleanly across fresh, retired, and empty transitions`, async () => {
        const c = await open();
        c.send(hold(1, WORKSPACE, { workspace: "home" }, [0]));
        await c.bound(1);
        c.send(follow(1, 2, [0, 2]));
        const [s2] = await c.states();
        eq(s2.retired, []);
        eq(s2.fresh, [[0, 2], [2, 2]]);
        c.send(follow(1, 3, [2]));
        const [s3] = await c.states();
        eq(s3.retired, [0]);
        eq(s3.fresh, [[2, 3]]);
        c.send(follow(1, 4, []));
        const [s4] = await c.states();
        eq(s4.retired, [2]);
        eq(s4.fresh, []);
        c.send(follow(1, 5, [0, 2]));
        const [s5] = await c.states();
        eq(s5.retired, []);
        eq(s5.fresh, [[0, 5], [2, 5]]);
      });
      await run(`${transport} replays consecutive mutations in identical commit order`, async () => {
        const [w, obs] = await Promise.all([open(), open()]);
        w.send(hold(1, PLACES));
        obs.send(hold(1, PLACES));
        await w.bound(1);
        await obs.bound(1);
        const prefix = `seq-${transport.toLowerCase()}`;
        const ids = [`${prefix}-1`, `${prefix}-2`, `${prefix}-3`];
        for (let i = 0; i < ids.length; i++) {
          w.send(call(i + 1, 1, 1, { id: ids[i], name: `Seq ${i}`, directory: dirs.home }));
        }
        const seen: string[] = [];
        for (let i = 0; i < ids.length; i++) {
          const [st] = await obs.states();
          const [[op, row]] = st.members.get(0) as [[string, { id: string }]];
          eq(op, "r");
          seen.push(row.id);
          await w.states();
          await w.result(i + 1);
        }
        eq(seen, ids);
      });
    }

    // link/ipc.test.ts — header FD flag mismatch, half-close, and ordered burst.
    await run("Unix IPC rejects unexpected HAS_FD on Ping before reading payload", async () => {
      const [bad, good] = await Promise.all([local(false), local()]);
      const hdr = ipc(IPC.ping, Buffer.alloc(0));
      hdr[3] = 1;
      hdr.writeUInt32LE(4096, 8);
      bad.write(hdr);
      await within(bad.ended, "HAS_FD mismatch rejection");
      await good.ping();
    });
    for (const [label, partial] of [
      ["mid-header half-close", ipc(IPC.wire, wire(W.ping)).subarray(0, 5)],
      ["mid-payload half-close", ipc(IPC.wire, call(1, 1, 0, { pad: "x".repeat(64) })).subarray(0, 20)],
    ] as const) {
      await run(`Unix IPC closes cleanly on ${label} without affecting sibling`, async () => {
        const good = await local();
        let done!: () => void;
        const closed = new Promise<void>(res => { done = res; });
        const sock = await Bun.connect({
          unix: path,
          socket: {
            data() {},
            end() { done(); },
            close() { done(); },
            error() { done(); },
          },
        });
        sock.write(partial);
        sock.flush();
        sock.shutdown();
        await within(closed, label);
        sock.end();
        await good.ping();
      });
    }
    await run("Unix IPC answers a complete Wire Ping sent right before half-close", async () => {
      const chunks: Buffer[] = [];
      let done!: () => void;
      const closed = new Promise<void>(res => { done = res; });
      const sock = await Bun.connect({
        unix: path,
        socket: {
          data(_s, chunk) { chunks.push(Buffer.from(chunk)); },
          end() { done(); },
          close() { done(); },
          error() { done(); },
        },
      });
      sock.write(Buffer.concat([ipc(IPC.wire, hello()), ipc(IPC.wire, wire(W.ping))]));
      sock.flush();
      sock.shutdown();
      await within(closed, "clean half-close completion");
      sock.end();
      const data = Buffer.concat(chunks);
      ok(data.length >= 13, `expected >= 13 bytes, got ${data.length} (${data.toString("hex")})`);
      const replies: number[] = [];
      let off = 0;
      while (off + 12 <= data.length) {
        eq([...data.subarray(off, off + 4)], [0x43, 0x49, 1, 0]);
        eq(data.readUInt32LE(off + 4), IPC.wire);
        const len = data.readUInt32LE(off + 8);
        ok(off + 12 + len <= data.length);
        replies.push(data[off + 12]);
        off += 12 + len;
      }
      eq(off, data.length);
      eq(replies, [W.hello, W.pong]);
    });
    await run("Unix IPC preserves sequence order across a 32-frame Ping burst", async () => {
      const c = await local(false);
      const encodePing = (i: number) => i < 24 ? Buffer.of(0x81, i) : Buffer.of(0x81, 0x18, i);
      const batch = Buffer.concat(Array.from({ length: 32 }, (_, i) => ipc(IPC.ping, encodePing(i))));
      c.write(batch);
      for (let i = 0; i < 32; i++) {
        eq(await c.inbox.read(), { type: IPC.pong, body: encodePing(i) });
      }
    });

    // link/websocket.test.ts — missing credential, subprotocol negotiation,
    // and fragmented binary WebSocket continuation frames.
    await run("WebSocket rejects upgrade missing pi.token credential", async () => {
      const [status, ...headers] = await upgradeHeaders(port, "pi-roam");
      ok(status.startsWith("http/1.1 401 ") || status.startsWith("http/1.1 403 "));
      ok(!headers.some(h => h.startsWith("sec-websocket-protocol:")));
      await (await web()).ping();
    });
    await run("WebSocket selects the first offered application subprotocol when the credential comes last", async () => {
      const [status, ...headers] = await upgradeHeaders(port, `custom, pi-roam, pi.token.${token}`);
      ok(status.startsWith("http/1.1 101 "));
      eq(headers.filter(h => h.startsWith("sec-websocket-protocol:")), ["sec-websocket-protocol: custom"]);
      ok(!headers.some(h => h.includes("pi.token.")));
    });
    await run("WebSocket reassembles fragmented binary continuation frames for Hello and Ping", async () => {
      const socket = createConnection({ host: "127.0.0.1", port });
      const maskFrame = (opcode: number, fin: boolean, payload: Buffer) => {
        const mask = randomBytes(4);
        const hdr = Buffer.alloc(payload.length < 126 ? 6 : 8);
        hdr[0] = (fin ? 0x80 : 0) | opcode;
        if (payload.length < 126) {
          hdr[1] = 0x80 | payload.length;
          mask.copy(hdr, 2);
        } else {
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(payload.length, 2);
          mask.copy(hdr, 4);
        }
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
        return Buffer.concat([hdr, masked]);
      };
      try {
        await within(new Promise<void>((res, rej) => {
          let pending = "";
          socket.on("error", rej);
          socket.on("connect", () => socket.write([
            "GET /chord HTTP/1.1", `Host: 127.0.0.1:${port}`, `Origin: http://127.0.0.1:${port}`,
            "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
            `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
            `Sec-WebSocket-Protocol: pi-roam, pi.token.${token}`, "", "",
          ].join("\r\n")));
          const onData = (chunk: Buffer) => {
            pending += chunk.toString("latin1");
            if (pending.includes("\r\n\r\n")) {
              ok(pending.startsWith("HTTP/1.1 101 "));
              socket.off("data", onData);
              res();
            }
          };
          socket.on("data", onData);
        }), "raw WS upgrade");
        const hi = hello();
        const mid = Math.floor(hi.length / 2);
        const replyBuf = new Promise<Buffer>((res, rej) => {
          let acc = Buffer.alloc(0);
          socket.on("error", rej);
          socket.on("data", (chunk) => {
            acc = Buffer.concat([acc, chunk]);
            if (acc.length >= 2) {
              const len = acc[1] & 0x7f;
              if (acc.length >= 2 + len) res(acc.subarray(2, 2 + len));
            }
          });
        });
        socket.write(maskFrame(0x2, false, hi.subarray(0, mid)));
        await Bun.sleep(10);
        socket.write(maskFrame(0x0, true, hi.subarray(mid)));
        const reply = await within(replyBuf, "fragmented WS Hello reply");
        eq(reply[0], W.hello);
      } finally {
        socket.destroy();
      }
    });
    const traceCall = (trace: unknown) => wire(W.call | 64, text(JSON.stringify(trace)), v(7), v(1), v(0), v(0));
    for (const [name, bad] of [
      ["257-code-point address kind", hold(1, PLACES, {}, undefined, "🍊".repeat(257))],
      ["257-code-point type", hold(1, ["界".repeat(257), 1, PLACES[2]])],
      ["origin on link-local Ping", wire(W.ping | 128, v(1))],
      ["zero origin on Ack", wire(W.ack | 128, v(0))],
      ["Closed without an origin", wire(14)],
      ["unknown Hold flags", Buffer.concat([hold(1, PLACES).subarray(0, -1), Buffer.of(64)])],
      ["zero contract version", hold(1, [PLACES[0], 0, PLACES[2]])],
      ["zero event Ack count", wire(W.ack | 32, v(0))],
      ["zero origin", wire(W.hold | 128, v(0), hold(1, PLACES).subarray(1))],
      ["invalid old-work flag", wire(W.ping | 32)],
      ["trace on Abort", wire(4 | 64, text("{}"), v(1))],
      ["nine trace keys", traceCall(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i, "v"])))],
      ["trace key over 256 bytes", traceCall({ ["k".repeat(257)]: "v" })],
      ["trace array", traceCall(["k"])],
      ["trace key containing a space", traceCall({ "a b": "v" })],
      ["trace control character", traceCall({ k: "a\x1b[2J" })],
      ["non-ASCII trace value", traceCall({ k: "é" })],
      ["oversized trace field", traceCall({ k: "x".repeat(257) })],
      ["non-string trace field", traceCall({ k: 1 })],
      ["unsafe integer", wire(W.release, v(2 ** 53))],
      ["nine-byte varint", wire(W.release, Buffer.alloc(8, 128), v(0))],
      ["malformed JSON error", wire(W.error, v(1), text("{"))],
      ["unknown failure cause", wire(W.failed, v(1), v(4), text("{}"), v(0))],
      ["segment length beyond frame", wire(W.call, v(1), v(1), v(0), v(3), part({}), v(1), v(2), v(7))],
      ["invalid payload flags", wire(W.call, v(1), v(1), v(0), v(2))],
      ["corrupt raw deflate", wire(W.call, v(1), v(1), v(0), v(1), v(3), Buffer.of(255))],
      ["invalid UTF-8 call", wire(W.call, v(1), v(1), v(0), v(1), v(2), Buffer.of(255))],
      ["truncated Event", wire(W.event, v(1), v(0), v(0), v(1), v(11), v(0))],
    ] as const) {
      await run(`reject ${name} on Unix and WebSocket`, async () => {
        const links = await Promise.all([local(), web()]);
        // packages/chord/src/remote/provider.ts:774-775 opens arguments only for a known Hold.
        if ((bad[0] & 31) === W.call) {
          for (const c of links) c.send(hold(1, PLACES));
          await Promise.all(links.map(c => c.bound(1)));
        }
        for (const c of links) c.send(bad);
        const [, code] = await within(Promise.all(links.map(c => c.ended)), name);
        eq(code, 1002);
        await (await local()).ping();
      });
    }
    await run("Unix refuses a second Hello on the same link", async () => {
      const c = await local();
      c.send(hello());
      await within(c.ended, "second Hello rejection");
    });
    await run("bounded trace and binary segments beside deflated call arguments", async () => {
      const c = await web();
      c.send(hold(1, PLACES));
      await c.bound(1);
      const trace = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [String(i).repeat(256), "v".repeat(256)]));
      c.send(wire(W.call | 64, text(JSON.stringify(trace)), v(7), v(1), v(0), v(3),
        part({ method: "places.get", id: "wire-persisted", blob: { $bytes: 0 } }, true),
        v(2), v(4), v(2), Buffer.of(0, 1, 2, 255, 7, 8)));
      eq(((await c.result(7)).body as { id: string }).id, "wire-persisted");
    });
    await run("a compressed call expanding beyond 64 MiB never executes with default arguments", async () => {
      const c = await local();
      c.send(hold(1, PLACES));
      await c.bound(1);
      const data = deflateRawSync(Buffer.alloc(64 * 1024 * 1024 + 1, 32));
      c.send(wire(W.call, v(1), v(1), v(0), v(1), v(data.length * 2 + 1), data));
      await within(c.ended, "decoded limit", 15_000);
      await rejects(c.inbox.read(), /connection closed/);
      await (await web()).ping();
    });
    await run("Unix receives a fragmented 512 KiB call followed immediately by Ping", async () => {
      const c = await local();
      c.send(hold(1, PLACES));
      await c.bound(1);
      const bytes = ipc(IPC.wire, call(1, 1, 0, { padding: "x".repeat(524288), method: "places.get", id: "wire-persisted" }));
      for (let i = 0; i < bytes.length; i += 65537) {
        c.write(bytes.subarray(i, i + 65537));
        await Bun.sleep(2);
      }
      c.send(wire(W.ping));
      eq(((await c.result(1)).body as { id: string }).id, "wire-persisted");
      (await c.frame(W.pong)).done();
    });
    await run("a missing parent refuses the live-key guard without broadcasting or occupying the child key", async () => {
      const [a, b] = await Promise.all([local(), web()]);
      for (const c of [a, b]) c.send(hold(1, PLACES));
      await Promise.all([a.bound(1), b.bound(1)]);
      const child = { id: "guard-child", name: "Child", directory: dirs.home };
      a.send(call(1, 1, 1, { ...child, parentId: "no-such-parent" }));
      ok(JSON.stringify(await a.error(1)).includes("places_error"));
      await b.ping();
      a.send(call(2, 1, 1, { ...child, parentId: "home" }));
      const [[own], [remote]] = await Promise.all([a.states(), b.states()]);
      eq(own.members, remote.members);
      eq(own.members.get(0), [["r", (await a.result(2)).body]]);
    });
    await run("competing Unix and WebSocket creates converge on one winner and one key conflict", async () => {
      const [a, b, observer] = await Promise.all([local(), web(), local()]);
      const clients = [a, b, observer];
      for (const c of clients) c.send(hold(1, PLACES));
      await Promise.all(clients.map(c => c.bound(1)));
      const id = "race-key";
      const proposals = ["First", "Second"];
      for (const [i, c] of [a, b].entries()) c.send(call(7, 1, 1, { id, name: proposals[i], directory: dirs.home }));
      const [change] = await observer.states();
      const [[op, winner]] = change.members.get(0) as [[string, { id: string; name: string }]];
      eq(op, "r");
      eq(winner.id, id);
      const index = proposals.indexOf(winner.name);
      ok(index >= 0);
      const won = clients[index], lost = clients[1 - index];
      eq((await won.states())[0].members, change.members);
      eq((await won.result(7)).body, winner);
      // The broadcast can arrive before or after the competing call's error.
      const replies = [await lost.inbox.read(), await lost.inbox.read()];
      eq(replies.map(p => p.body[0]).sort(), [W.state, W.error]);
      for (const packet of replies) {
        const r = new Reader(packet.body);
        if (r.uint() === W.state) {
          eq(r.uint(), 1);
          eq(decodeState(r).members, change.members);
          lost.send(wire(W.ack));
        } else {
          eq(r.uint(), 7);
          ok(JSON.stringify(JSON.parse(r.text())).includes("AlreadyExists"));
        }
        r.done();
      }
      for (const c of clients) {
        c.send(call(8, 1, 0));
        const rows = (await c.result(8)).body as Array<{ id: string }>;
        eq(rows.filter(row => row.id === id), [winner]);
        await c.ping();
      }
    });
    await run("concurrent releases leave only sibling holds subscribed to the next commit", async () => {
      const clients = await Promise.all([local(), web(), local(), web()]);
      await Promise.all(clients.map(async c => {
        c.send(hold(1, PLACES));
        c.send(hold(2, PLACES));
        await c.bound(1);
        await c.bound(2);
        c.send(wire(W.release, v(1)));
        await c.ping();
      }));
      const origin = clients[0];
      origin.send(call(1, 2, 1, { id: "sibling-key", name: "Sibling" }));
      const changes = await Promise.all(clients.map(c => c.states()));
      const { body } = await origin.result(1);
      for (const entries of changes) {
        eq(entries.map(e => e.id), [2]);
        eq(entries[0].members.get(0), [["r", body]]);
      }
      await Promise.all(clients.map(c => c.ping()));
    });
    await run("Unix and WebSocket observers see the same order across concurrent commits", async () => {
      const [a, b, unixReader, wsReader] = await Promise.all([local(), web(), local(), web()]);
      for (const c of [a, b, unixReader, wsReader]) c.send(hold(1, PLACES));
      await Promise.all([a, b, unixReader, wsReader].map(c => c.bound(1)));
      const ids = ["ordered-unix", "ordered-web"];
      a.send(call(1, 1, 1, { id: ids[0], name: "Unix writer" }));
      b.send(call(1, 1, 1, { id: ids[1], name: "Web writer" }));
      async function sequence(reader: Peer) {
        const seen = [];
        for (let i = 0; i < ids.length; i++) {
          const [entry] = await reader.states();
          const [[op, row]] = entry.members.get(0) as [[string, { id: string }]];
          eq(op, "r");
          seen.push(row.id);
        }
        await reader.ping();
        return seen;
      }
      const [unixOrder, webOrder] = await Promise.all([sequence(unixReader), sequence(wsReader)]);
      eq(unixOrder, webOrder);
      eq([...unixOrder].sort(), ids);
    });
    await run("rapid reconnects discard partial IPC frames and abandoned holds", async () => {
      const survivor = await local();
      for (let i = 0; i < 4; i++) {
        await Promise.all(Array.from({ length: 8 }, async (_, j) => {
          const c = await local();
          c.send(hold(1, WORKSPACE, { workspace: "home" }));
          if (j % 2) await c.bound(1);
          c.write(ipc(IPC.wire, call(1, 1, 6, { name: "interrupted" })).subarray(0, 15));
          c.close();
          await within(c.ended, "abandoned connection");
        }));
        await survivor.ping();
      }
      const fresh = await local();
      fresh.send(hold(1, PLACES));
      await fresh.bound(1);
      await fresh.ping();
    });
    await run("both Unix endpoints answer crossed Wire Pings after an idle interval", async () => {
      const c = await local();
      await Bun.sleep(15_100);
      // Wake the receive pump with our own Ping while its liveness probe is due.
      c.send(wire(W.ping));
      (await c.frame(W.ping)).done();
      c.send(wire(W.pong));
      (await c.frame(W.pong)).done();
      await c.ping();
    });
    // delta.test.ts / state-diff.test.ts — sparse path definitions, nested
    // deletions, root replacement and splice beyond the tail during replay.
    await run("Unix and WebSocket clients replay a second WAL writer's seven-op commit and stale guard refusal", async () => {
      const clients = await Promise.all([local(true, { answerHeartbeats: true }), web()]);
      for (const c of clients) {
        c.send(hold(1, PLACES));
        const rows = (await c.bound(1)).members.get(0) as Array<{ id: string }>;
        ok(!rows.some(row => row.id === "wal-patch"));
      }
      await writeWal("ChordStore replays all seven");
      for (const c of clients) {
        c.send(call(1, 1, 0, { method: "places.get", id: "wal-patch" }));
        const row = (await c.result(1)).body as { name: string; pinned: boolean };
        eq(row.name, "WAL replay");
        eq(row.pinned, true);
      }
      // The daemon handle predates that writer. Its next commit must refresh
      // both counters before allocating a new document and outbox entry.
      clients[0].send(call(2, 1, 1, { id: "after-wal", name: "Next allocation" }));
      const [a, b] = await Promise.all(clients.map(c => c.states()));
      eq(a, b);
      eq(a[0].members.get(0), [["r", (await clients[0].result(2)).body]]);
    });
    await run("Live readers see a second WAL writer's replacement bases after a rolled-back series", async () => {
      const clients = await Promise.all([local(true, { answerHeartbeats: true }), web()]);
      for (const c of clients) c.send(hold(1, PLACES));
      await Promise.all(clients.map(c => c.bound(1)));
      await writeWal("ChordStore prunes superseded bases");
      await Promise.all(clients.map(async c => {
        for (const [i, history] of ["none", "latest", "rewindable"].entries()) {
          const id = `wal-base-${history}`;
          c.send(call(i + 1, 1, 0, { method: "places.get", id }));
          const row = (await c.result(i + 1)).body as { id: string; name: string };
          eq(row.id, id);
          eq(row.name, "Rebased");
        }
      }));
    });
    // store/engine.test.ts — a retired address takes a new incarnation.
    // store/store.test.ts — retire before create. store/outbox.test.ts — read
    // consecutive pages after reopening the second writer on the daemon WAL.
    await run("retirement and same-key recreation reach both live transports", async () => {
      const clients = await Promise.all([local(true, { answerHeartbeats: true }), web()]);
      for (const c of clients) c.send(hold(1, PLACES));
      await Promise.all(clients.map(c => c.bound(1)));
      await writeWal("ChordStore retires by history");
      for (const c of clients) {
        c.send(call(1, 1, 0));
        const rows = (await c.result(1)).body as Array<{ id: string; name: string }>;
        for (const history of ["none", "latest", "rewindable"]) {
          eq(rows.filter(row => row.id === `wal-retire-${history}`).map(row => row.name), ["New"]);
        }
      }
    });
    await run("restart closes existing links and new holds restore committed state", async () => {
      const c = await local(false);
      const before = await c.greet();
      await stop();
      await within(c.ended, "old link closing");
      await start();
      const [a, b] = await Promise.all([local(false), web(false)]);
      const [newLocal, newWeb] = await Promise.all([a.greet(), b.greet()]);
      ok(newLocal !== before);
      eq(newLocal, newWeb);
      for (const peer of [a, b]) peer.send(hold(1, PLACES));
      const states = await Promise.all([a.bound(1), b.bound(1)]);
      for (const state of states) {
        const rows = state.members.get(0) as Array<{ id: string }>;
        for (const id of ["wire-persisted", "wal-patch", "wal-base-latest", "wal-retire-none", "wal-retire-latest", "wal-retire-rewindable"]) {
          ok(rows.some(row => row.id === id), `missing ${id} after reopening WAL`);
        }
      }
    });
    // sqlite/migrations.test.ts — preserve records across a pending migration,
    // then skip it on the next open. Only edit the stopped fixture's database.
    await run("ribod upgrades a v2 store and preserves its outbox and patch history", async () => {
      await stop();
      const dbPath = join(dirs.data, "server", "store.sqlite");
      const old = new Database(dbPath, { readwrite: true });
      const history = (db: Database) => ({
        meta: db.query("SELECT * FROM chord_meta").get() as { last_seq: number; next_id: number },
        outbox: db.query("SELECT * FROM chord_outbox ORDER BY seq").all(),
        revisions: db.query("SELECT * FROM chord_revisions ORDER BY document_id, seq").all(),
      });
      let before: ReturnType<typeof history>;
      try {
        before = history(old);
        ok(before.outbox.length > 0 && before.revisions.length > 0);
        eq(old.query("SELECT id FROM chord_documents WHERE host IS NOT NULL").all(), []);
        old.exec(`BEGIN IMMEDIATE;
          DROP INDEX chord_documents_host;
          ALTER TABLE chord_documents DROP COLUMN host;
          UPDATE chord_store_schema SET version = 2;
          COMMIT;`);
      } finally {
        old.close();
      }
      await start();
      const current = new Database(dbPath, { readonly: true });
      try {
        eq(current.query("SELECT version FROM chord_store_schema").get(), { version: 4 });
        eq(current.query("SELECT id FROM chord_documents WHERE host IS NOT NULL").all(), []);
        // Each daemon start registers its two tables in one new commit.
        const after = history(current);
        const seq = before.meta.last_seq + 1;
        eq(after.meta, { ...before.meta, last_seq: seq });
        eq(after.revisions, before.revisions);
        eq(after.outbox, [...before.outbox, { seq, format: 1, next_id: before.meta.next_id,
          writes: JSON.stringify(["table:places", "table:things"]) }]);
      } finally {
        current.close();
      }
      const c = await web();
      c.send(hold(1, PLACES));
      const rows = (await c.bound(1)).members.get(0) as Array<{ id: string; name: string }>;
      eq(rows.find(row => row.id === "wal-patch")?.name, "WAL replay");
    });
    await run("LocalPi fences late Bound and State across release, socket masking and restart", async () => {
      const probe = spawn("blood", ["test", "pkg/ribo_client", "-k", "LocalPi rejects masked", "--timeout", "60"], {
        env: { ...process.env, MARROW_CHORD_E2E_DIR: dirs.data, BLOOD_NO_VERDICT_CACHE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      for (const stream of [probe.stdout, probe.stderr]) stream.on("data", chunk => { log += chunk; });
      const finished = once(probe, "exit");
      const marker = (name: string) => join(dirs.data, name);
      async function waitFor(name: string, timeout = 15_000) {
        const deadline = Date.now() + timeout;
        while (!existsSync(marker(name))) {
          ok(probe.exitCode === null && probe.signalCode === null && Date.now() < deadline, `waiting for ${name}\n${log}`);
          await Bun.sleep(20);
        }
      }
      const parked = marker("original.sock");
      try {
        await waitFor("connected-0", 180_000);
        const before = await (await local(false)).greet();
        eq(readFileSync(marker("connected-0"), "utf8").replaceAll("-", ""), before);
        const control = await unix(marker("probe.sock"));
        peers.add(control);
        async function advance(seq: number) {
          const body = Buffer.of(0x81, seq);
          control.write(ipc(IPC.ping, body));
          eq(await control.inbox.read(), { type: IPC.pong, body });
        }
        renameSync(path, parked);
        try {
          writeFileSync(path, "");
          await advance(1);
          rmSync(path);
          symlinkSync(parked, path);
          await advance(2);
        } finally {
          rmSync(path, { force: true });
          renameSync(parked, path);
        }
        await stop();
        await start();
        await advance(3);
        const [status] = await within(finished, "native client reconnect", 15_000);
        eq(status, 0, log);
        const after = await (await web(false)).greet();
        ok(before !== after);
        eq(readFileSync(marker("connected-1"), "utf8").replaceAll("-", ""), after);
      } finally {
        await reapChild(probe, finished);
      }
    });
    await run("matched flags-3 zero-segment Result with $bytes:0 on a non-byte method is rejected cleanly", async () => {
      await runBloodTest("R31 consumer rejects matched zero-segment flags-3 Result",
        "matched zero-segment segmented Result rejection");
    });
    // The runner owns a same-UID chord.sock connection. The worker carries
    // origins over a separate authenticated WebSocket, as Unix IPC is direct.
    async function command(name: string) {
      const socket = createConnection(join(dirs.data, "server.sock"));
      try {
        await within(once(socket, "connect"), "command connect");
        socket.write(JSON.stringify({ kind: "command", name }) + "\n");
        let answer = "";
        while (!answer.includes("\n")) {
          const [chunk] = await within(once(socket, "data"), name);
          answer += chunk.toString();
        }
        return JSON.parse(answer.split("\n")[0]);
      } finally {
        socket.destroy();
      }
    }
    async function rejectedUnixFrame(frame: Buffer, greeted = true) {
      const peer = await local(greeted);
      peer.write(Buffer.concat([ipc(IPC.wire, frame), ipc(IPC.wire, hold(937, PLACES))]));
      await within(peer.ended, "protocol rejection");
      await rejects(peer.inbox.read(), /connection closed/);
    }
    const ticketContract: Contract = ["chord.relay.ticket", 1, PLACES[2]];
    const relayDb = new Database(join(dirs.data, "server/store.sqlite"));
    relayDb.run("PRAGMA busy_timeout=4000");
    function seedSession(session: string, admitted = true) {
      relayDb.run("INSERT INTO rs_workspaces(id,kind,name,parent_id) VALUES(?,'pi.sessions.session',?,'home')", [session, session]);
      relayDb.run("INSERT INTO rs_agents(agent_thing_id,session_id) VALUES(?,?)", [`agent-${session}`, session]);
      setAccess(session, admitted);
    }
    function setAccess(session: string, admitted: boolean) {
      relayDb.run("INSERT OR REPLACE INTO rs_roles(scope_id,party_key,role) VALUES(?,'person:owner',?)",
        [`agent-${session}`, admitted ? "viewer" : "none"]);
    }
    async function issueTicket(session?: string) {
      const runner = await local();
      runner.send(hold(1, ticketContract, session ? { kind: "worker", session } : { kind: "parent" }));
      const ticket = (await runner.bound(1)).members.get(0);
      ok(typeof ticket === "string" && ticket.length >= 32);
      return ticket;
    }
    async function attach(ticket: string, callWindow = 20) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`, {
        protocols: ["pi-roam", `pi.token.${token}`],
        headers: { Origin: `http://127.0.0.1:${port}`, "X-Pi-Relay-Ticket": ticket },
      } as unknown as string[]);
      socket.binaryType = "arraybuffer";
      const inbox = new Inbox();
      socket.onmessage = event => inbox.push({ type: IPC.wire, body: Buffer.from(event.data as ArrayBuffer) });
      const ended = new Promise<void>(done => { socket.onclose = () => { inbox.close(); done(); }; });
      const peer = new Peer(inbox, body => socket.send(body), () => socket.close(), ended);
      peers.add(peer);
      await within(new Promise<void>((done, fail) => {
        socket.onopen = () => done();
        socket.onerror = () => fail(new Error("peer rejected"));
      }), "worker registration");
      const incarnation = randomUUID();
      peer.send(wire(W.hello, v(6), Buffer.from(incarnation.replaceAll("-", ""), "hex"), v(callWindow)));
      const reply = await peer.frame(W.hello);
      eq(reply.uint(), 6);
      reply.raw(16);
      ok(reply.uint() > 0);
      reply.done();
      return Object.assign(peer, { incarnation });
    }
    const worker = async (session: string) => attach(await issueTicket(session));
    const routed = (id: number, session: string, version = 1) => wire(W.hold, v(id), text("probe"), v(version),
      Buffer.from(PLACES[2], "hex"), part({ session }), text("session"), text(JSON.stringify({ session })), v(0));
    const upstream = (origin: number, frame: Buffer) => wire(frame[0] | 128, v(origin), frame.subarray(1));
    const snapshot = (id: number, value: unknown) => wire(W.bound, v(1), v(id), v(0), v(1), v(0), part(value), v(0));
    async function receivedHold(peer: Peer, session: string, id = 1, kind = "person", version = 1) {
      const r = await peer.frame(W.hold | 128);
      const origin = r.uint();
      ok(origin > 0);
      eq(r.uint(), id);
      eq(r.text(), "probe");
      eq(r.uint(), version);
      eq(r.raw(8), Buffer.alloc(8));
      eq(r.jsonPart(), { session });
      eq(r.text(), "session");
      eq(JSON.parse(r.text()), { session });
      eq(r.uint() & 31, 11);
      eq(JSON.parse(r.text()), kind === "server" ? { kind } : { kind, person: "owner" });
      r.raw(16);
      eq(r.uint(), 64 * 1024 * 1024);
      r.done();
      return origin;
    }
    async function credit(peer: Peer, origin: number) {
      const frame = await peer.frame(W.ack | 128);
      eq(frame.uint(), origin);
      frame.done();
    }
    async function bindPeer(page: Peer, target: Peer, session: string, id = 1) {
      page.send(routed(id, session));
      const origin = await receivedHold(target, session, id);
      target.send(upstream(origin, snapshot(id, "live")));
      eq((await page.bound(id)).members.get(0), "live");
      await credit(target, origin);
      return origin;
    }
    async function failedHold(peer: Peer, id: number, cause: number, code: string) {
      const r = await peer.frame(W.failed);
      eq([r.uint(), r.uint(), JSON.parse(r.text()).code, r.uint()], [id, cause, code, 0]);
      r.done();
    }
    try {
      // Raw Wire v6 peers exercise remote/relay.test.ts without decoding parts at the relay.
      const stateEntry = (id: number, value: unknown, generation?: number, member = 0) =>
        wire(id, v(1), v(member), part([["r", value]]),
          generation === undefined ? v(0) : wire(2, v(1), v(member), v(generation)));
      const eventsFrame = (...entries: [number, number][]) =>
        wire(W.event, v(entries.length), ...entries.map(([id, y]) => wire(id, v(0), v(1), part({ y }))));
      const eventAck = (count: number) => wire(W.ack | 32, v(count));
      const expectWire = async (peer: Peer, body: Buffer) => eq(await peer.inbox.read(), { type: IPC.wire, body });
      async function expectEvents(page: Peer, entries: [number, number][]) {
        const r = await page.frame(W.event);
        eq(r.list(() => [r.uint(), r.uint(), r.uint(), r.jsonPart()]),
          entries.map(([id, y]) => [id, 0, 1, { y }]));
        r.done();
      }
      async function placeWriter(page: Peer) {
        const writer = await local();
        writer.send(hold(1, PLACES));
        await writer.bound(1);
        const update = async (id: string) => {
          writer.send(call(1, 1, 1, { id, name: id }));
          await writer.states();
          return (await writer.result(1)).body;
        };
        page.send(hold(1, PLACES));
        const r = await page.frame(W.bound);
        eq(r.list(() => decodeBound(r).id), [1]);
        r.done();
        return update;
      }
      async function expectPlace(page: Peer, value: unknown) {
        const r = await page.frame(W.state);
        eq(r.list(() => {
          const entry = decodeState(r);
          return [entry.id, entry.members.get(0)];
        }), [[1, [["r", value]]]]);
        r.done();
      }
      // Hold flags are encoded after the address. Decode the canonical request that ribod sent.
      async function readRoutedHold(peer: Peer, id: number) {
        const r = await peer.frame(W.hold | 128);
        const origin = r.uint();
        eq([r.uint(), r.text(), r.uint()], [id, "probe", 1]);
        r.raw(8);
        r.jsonPart();
        eq(r.text(), "session");
        r.text();
        const flags = r.uint();
        eq(flags & ~48, 11);
        r.text();
        r.raw(16);
        eq(r.uint(), 64 * 1024 * 1024);
        const follows = flags & 16 ? { members: r.list(() => r.uint()), n: r.uint() } : undefined;
        r.done();
        return { origin, rebind: Boolean(flags & 32), follows };
      }
      const routedWithFlags = (id: number, session: string, flags: number, ...fields: Buffer[]) =>
        Buffer.concat([routed(id, session).subarray(0, -1), v(flags), ...fields]);

      await run("[#17622] an unrelated link cannot answer a routed origin", async () => {
        seedSession("origin-fence");
        const [page, other, target] = await Promise.all([web(), web(), worker("origin-fence")]);
        page.send(routed(1, "origin-fence"));
        const origin = await receivedHold(target, "origin-fence");
        other.send(upstream(origin, snapshot(1, "wrong")));
        await other.ping();
        await page.ping();
        target.send(upstream(origin, snapshot(1, "right")));
        eq((await page.bound(1)).members.get(0), "right");
        await credit(target, origin);
      });
      await run("[#17624] a worker's Bound and three States pass before any downstream credit", async () => {
        seedSession("credit-burst");
        const [page, target] = await Promise.all([web(), worker("credit-burst")]);
        page.send(routed(1, "credit-burst"));
        const origin = await receivedHold(target, "credit-burst");
        target.send(upstream(origin, snapshot(1, 0)));
        for (const n of [1, 2, 3]) target.send(upstream(origin, wire(W.state, v(1), stateEntry(1, n))));
        await expectWire(page, snapshot(1, 0));
        for (const n of [1, 2, 3]) await expectWire(page, wire(W.state, v(1), stateEntry(1, n)));
        await target.ping();
        for (let n = 0; n < 4; n++) {
          page.send(wire(W.ack));
          await credit(target, origin);
        }
        await target.ping();
      });
      await run("[#17625] downstream ACKs return only to the two workers in send order", async () => {
        seedSession("credit-first");
        seedSession("credit-second");
        const [page, first, second] = await Promise.all([web(), worker("credit-first"), worker("credit-second")]);
        page.send(routed(1, "credit-first"));
        const origin = await receivedHold(first, "credit-first");
        page.send(routed(2, "credit-second"));
        eq(await receivedHold(second, "credit-second", 2), origin);
        first.send(upstream(origin, snapshot(1, 1)));
        await expectWire(page, snapshot(1, 1));
        second.send(upstream(origin, snapshot(2, 2)));
        await expectWire(page, snapshot(2, 2));
        await Promise.all([first.ping(), second.ping()]);
        page.send(wire(W.ack));
        await credit(first, origin);
        await second.ping();
        page.send(wire(W.ack));
        await credit(second, origin);
        await first.ping();
      });
      await run("[#17629] a routed rebind leaves local state queued until a first Bound", async () => {
        seedSession("first-bound");
        const [page, target] = await Promise.all([web(), worker("first-bound")]);
        const update = await placeWriter(page);
        await expectPlace(page, await update("rebind-window-one"));
        page.send(routedWithFlags(2, "first-bound", 32));
        const { origin, rebind } = await readRoutedHold(target, 2);
        ok(rebind);
        const queued = await update("rebind-window-two");
        await page.ping();

        target.send(upstream(origin, snapshot(2, 10)));
        await expectWire(page, snapshot(2, 10));
        await page.ping();
        page.send(routed(3, "first-bound"));
        eq(await receivedHold(target, "first-bound", 3), origin);
        target.send(upstream(origin, snapshot(3, 11)));
        await expectPlace(page, queued);
        await expectWire(page, snapshot(3, 11));
      });
      await run("[#17632] a stale Bound cannot spend a replacement worker's first answer", async () => {
        seedSession("stale-first");
        seedSession("fresh-first");
        const [page, first, second] = await Promise.all([web(), worker("stale-first"), worker("fresh-first")]);
        const update = await placeWriter(page);
        page.send(routed(2, "stale-first"));
        const origin = await receivedHold(first, "stale-first", 2);
        first.send(upstream(origin, snapshot(2, "sibling")));
        await expectWire(page, snapshot(2, "sibling"));
        await expectPlace(page, await update("stale-window-one"));
        const queued = await update("stale-window-two");
        await page.ping();
        page.send(routed(3, "stale-first"));
        eq(await receivedHold(first, "stale-first", 3), origin);
        page.send(wire(W.release, v(3)));
        await expectWire(first, upstream(origin, wire(W.release, v(3))));
        page.send(routed(3, "fresh-first"));
        eq(await receivedHold(second, "fresh-first", 3), origin);
        first.send(upstream(origin, snapshot(3, "stale")));
        await expectWire(page, wire(W.bound, v(0)));
        second.send(upstream(origin, snapshot(3, queued)));
        await expectPlace(page, queued);
        await expectWire(page, snapshot(3, queued));
      });
      await run("[#17633] a worker Result follows the queued local commit and preserves credit order", async () => {
        seedSession("result-after-state");
        const [page, target] = await Promise.all([web(), worker("result-after-state")]);
        const update = await placeWriter(page);
        page.send(routed(2, "result-after-state"));
        const origin = await receivedHold(target, "result-after-state", 2);
        target.send(upstream(origin, snapshot(2, 0)));
        await expectWire(page, snapshot(2, 0));
        await expectPlace(page, await update("result-window-one"));
        const queued = await update("result-window-two");
        await page.ping();
        const request = call(10, 2, 0, { text: "x" });
        page.send(request);
        await expectWire(target, upstream(origin, request));
        target.send(upstream(origin, wire(W.result, v(10), v(1), part(1))));
        await expectPlace(page, queued);
        eq((await page.result(10)).body, 1);
        page.send(wire(W.ack));
        await page.ping();
        await target.ping();
        page.send(wire(W.ack));
        await credit(target, origin);
        for (let n = 0; n < 2; n++) page.send(wire(W.ack));
        await page.ping();
        for (const n of [3, 4]) await expectPlace(page, await update(`result-window-${n}`));
        const last = await update("result-window-five");
        await page.ping();
        page.send(wire(W.ack));
        await expectPlace(page, last);
        await target.ping();
      });
      await run("[#17648] closing a downstream sends one Closed to each worker with no release or abort", async () => {
        seedSession("closed-bound");
        seedSession("closed-waiting");
        const [page, first, second] = await Promise.all([web(), worker("closed-bound"), worker("closed-waiting")]);
        const origin = await bindPeer(page, first, "closed-bound");
        page.send(routed(2, "closed-waiting"));
        eq(await receivedHold(second, "closed-waiting", 2), origin);
        page.send(call(1, 1, 0));
        await expectWire(first, upstream(origin, call(1, 1, 0)));
        page.close();
        for (const target of [first, second]) {
          await expectWire(target, upstream(origin, wire(14)));
          await target.ping();
        }
      });
      await run("[#17654] the relay stamps its own decoded limit onto a client's Hold", async () => {
        seedSession("limit-stamp");
        const [page, target] = await Promise.all([web(), worker("limit-stamp")]);
        page.send(routedWithFlags(1, "limit-stamp", 8, v(1_000_000_000)));
        const origin = await receivedHold(target, "limit-stamp");
        target.send(upstream(origin, snapshot(1, 1)));
        eq((await page.bound(1)).members.get(0), 1);
        await credit(target, origin);
      });
      await run("[#17656] a deflated worker State reaches the downstream byte for byte", async () => {
        seedSession("deflated-state");
        const [page, target] = await Promise.all([web(), worker("deflated-state")]);
        const origin = await bindPeer(page, target, "deflated-state");
        const notes = [{ text: "lorem ipsum ".repeat(3000) }];
        const request = call(1, 1, 0, notes[0]);
        page.send(request);
        await expectWire(target, upstream(origin, request));
        const body = wire(W.state, v(1), v(1), v(1), v(0), part([["r", notes]], true), v(0));
        target.send(upstream(origin, body));
        target.send(upstream(origin, wire(W.result, v(1), v(1), part(1))));
        const forwarded = await page.inbox.read();
        eq(forwarded, { type: IPC.wire, body });
        const r = new Reader(forwarded.body.subarray(1));
        eq(r.list(() => decodeState(r).members.get(0)), [[["r", notes]]]);
        eq(r.compressedParts, 1);
        r.done();
        eq((await page.result(1)).body, 1);
        page.send(wire(W.ack));
        await credit(target, origin);
      });
      await run("[#17660] ordered worker events travel immediately and are credited only by the downstream", async () => {
        seedSession("event-forward");
        const [page, target] = await Promise.all([web(), worker("event-forward")]);
        const origin = await bindPeer(page, target, "event-forward");
        target.send(upstream(origin, eventsFrame([1, 1], [1, 2])));
        await expectEvents(page, [[1, 1], [1, 2]]);
        await target.ping();
        page.send(eventAck(1));
        await expectWire(target, upstream(origin, eventAck(1)));
        await target.ping();
      });
      await run("[#17662] mixed and fully filtered events retain their worker tickets across Release", async () => {
        seedSession("event-filter");
        const [page, target] = await Promise.all([web(), worker("event-filter")]);
        const origin = await bindPeer(page, target, "event-filter");
        eq(await bindPeer(page, target, "event-filter", 2), origin);
        page.send(wire(W.release, v(2)));
        await expectWire(target, upstream(origin, wire(W.release, v(2))));
        target.send(upstream(origin, eventsFrame([1, 1], [2, 2])));
        target.send(upstream(origin, eventsFrame([2, 3])));
        await expectEvents(page, [[1, 1]]);
        await expectEvents(page, []);
        await target.ping();
        page.send(eventAck(2));
        await expectWire(target, upstream(origin, eventAck(2)));
        await target.ping();
      });
      await run("[#17663] an empty forwarded Event cannot credit an earlier unconsumed Event", async () => {
        seedSession("event-credit-order");
        const [page, target] = await Promise.all([web(), worker("event-credit-order")]);
        const origin = await bindPeer(page, target, "event-credit-order");
        eq(await bindPeer(page, target, "event-credit-order", 2), origin);
        page.send(wire(W.release, v(2)));
        await expectWire(target, upstream(origin, wire(W.release, v(2))));
        target.send(upstream(origin, eventsFrame([1, 1])));
        target.send(upstream(origin, eventsFrame([2, 2])));
        await expectEvents(page, [[1, 1]]);
        await expectEvents(page, []);
        await target.ping();
        for (let n = 0; n < 2; n++) {
          page.send(eventAck(1));
          await expectWire(target, upstream(origin, eventAck(1)));
          await target.ping();
        }
      });
      await run("[#17664] an event ACK from the old worker never credits its replacement", async () => {
        const session = "event-replace";
        seedSession(session);
        const [page, first] = await Promise.all([web(), worker(session)]);
        const origin = await bindPeer(page, first, session);
        first.send(upstream(origin, eventsFrame([1, 1])));
        await expectEvents(page, [[1, 1]]);
        const second = await worker(session);
        first.close();
        await within(first.ended, "old event worker closing");
        await expectWire(page, wire(12, v(1)));
        eq(await receivedHold(second, session), origin);
        second.send(upstream(origin, snapshot(1, 2)));
        eq((await page.bound(1)).members.get(0), 2);
        await credit(second, origin);
        second.send(upstream(origin, eventsFrame([1, 2])));
        await expectEvents(page, [[1, 2]]);
        page.send(eventAck(1));
        await page.ping();
        await second.ping();
        page.send(eventAck(1));
        await expectWire(second, upstream(origin, eventAck(1)));
        await second.ping();
      });
      await run("[#17666] downstream close drops event tickets and discards events of the old origin", async () => {
        seedSession("event-close");
        const [page, target] = await Promise.all([web(), worker("event-close")]);
        const origin = await bindPeer(page, target, "event-close");
        target.send(upstream(origin, eventsFrame([1, 1])));
        await expectEvents(page, [[1, 1]]);
        page.close();
        await expectWire(target, upstream(origin, wire(14)));
        target.send(upstream(origin, eventsFrame([1, 2])));
        await target.ping();
        const next = await web();
        ok(await bindPeer(next, target, "event-close") !== origin);
        await next.ping();
      });
      await run("[#17669] re-holding on the next worker preserves the latest downstream Follow", async () => {
        const session = "follow-replace";
        seedSession(session);
        const [page, first] = await Promise.all([web(), worker(session)]);
        page.send(routedWithFlags(1, session, 16, v(1), v(0), v(1)));
        const { origin, rebind, follows } = await readRoutedHold(first, 1);
        eq({ rebind, follows }, { rebind: false, follows: { members: [0], n: 1 } });
        first.send(upstream(origin, snapshot(1, 0)));
        await page.bound(1);
        await credit(first, origin);
        const next = follow(1, 2, [1, 2]);
        page.send(next);
        await expectWire(first, upstream(origin, next));
        const second = await worker(session);
        first.close();
        await within(first.ended, "old follow worker closing");
        await expectWire(page, wire(12, v(1)));
        eq(await readRoutedHold(second, 1), { origin, rebind: true, follows: { members: [1, 2], n: 2 } });
        second.send(upstream(origin, snapshot(1, 2)));
        eq((await page.bound(1)).members.get(0), 2);
        await credit(second, origin);
      });
      await run("[#17670] a fresh start from the new worker uses the latest set and rejects the abandoned start", async () => {
        const session = "follow-fence";
        seedSession(session);
        const [page, first] = await Promise.all([web(), worker(session)]);
        const origin = await bindPeer(page, first, session);
        for (const [n, members] of [[1, [0]], [2, []], [3, [0]], [4, [0, 1]]] as const) {
          const message = follow(1, n, [...members]);
          page.send(message);
          await expectWire(first, upstream(origin, message));
        }
        first.send(upstream(origin, wire(W.state, v(1), stateEntry(1, 10, 1))));
        const [abandoned] = await page.states();
        eq([abandoned.members.size, abandoned.fresh], [0, []]);
        await credit(first, origin);
        const second = await worker(session);
        first.close();
        await within(first.ended, "old watch worker closing");
        await expectWire(page, wire(12, v(1)));
        eq(await readRoutedHold(second, 1), { origin, rebind: true, follows: { members: [0, 1], n: 4 } });
        second.send(upstream(origin, wire(W.bound, v(1), v(1), v(0), v(0), v(1), v(4))));
        eq((await page.bound(1)).follows, 4);
        await credit(second, origin);
        for (const [member, value] of [[0, 30], [1, 40]]) {
          second.send(upstream(origin, wire(W.state, v(1), stateEntry(1, value, 4, member))));
          const [started] = await page.states();
          eq([started.fresh, started.members.get(member)], [[[member, 4]], [["r", value]]]);
          await credit(second, origin);
        }
      });
      await run("Relay roles require a live single-use same-UID ticket", async () => {
        const c = await web();
        c.send(hold(1, ticketContract, { kind: "parent" }));
        await failedHold(c, 1, 3, "forbidden");
        const ticket = await issueTicket("single");
        const peer = await attach(ticket);
        await rejects(attach(ticket), /peer rejected/);
        await peer.ping();
      });
      await run("#11687 a parked runner receives its start ticket only for an admitted session hold", async () => {
        const session = "ondemand";
        seedSession(session, false);
        const [runner, page] = await Promise.all([local(), web()]);
        runner.send(hold(1, ticketContract, { kind: "worker", session, whenNeeded: true }));
        await runner.ping();
        page.send(routed(1, session));
        await failedHold(page, 1, 3, "forbidden");
        await runner.ping();
        setAccess(session, true);
        page.send(routed(1, session));
        const ticket = (await runner.bound(1)).members.get(0);
        ok(typeof ticket === "string");
        const target = await attach(ticket);
        const origin = await receivedHold(target, session);
        target.send(upstream(origin, snapshot(1, "started")));
        eq((await page.bound(1)).members.get(0), "started");
        await credit(target, origin);
      });
      await run("#11693 an idle timeout survives reload and waits for the last worker hold", async () => {
        const session = "idle";
        seedSession(session);
        const [runner, page] = await Promise.all([local(), web()]);
        const idleMs = 2_000;
        runner.send(hold(1, ticketContract, { kind: "worker", session, idleMs, whenNeeded: true }));
        await runner.ping();
        page.send(routed(1, session));
        const ticket = (await runner.bound(1)).members.get(0);
        ok(typeof ticket === "string");
        const target = await attach(ticket);
        const origin = await receivedHold(target, session);
        target.send(upstream(origin, snapshot(1, "live")));
        eq((await page.bound(1)).members.get(0), "live");
        await credit(target, origin);
        eq((await command("apply")).value, "applied");
        await Bun.sleep(idleMs + 100);
        await target.ping();
        page.send(wire(W.release, v(1)));
        eq((await target.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
        await within(target.ended, "worker idle close");
        await runner.ping();
        eq((relayDb.query("SELECT incarnation FROM rs_agents WHERE session_id=?").get(session) as { incarnation: string }).incarnation, "");
      });
      await run("Session admission precedes worker resolution", async () => {
        seedSession("missing", false);
        const c = await web();
        c.send(routed(1, "missing"));
        await failedHold(c, 1, 3, "forbidden");
        setAccess("missing", true);
        c.send(routed(1, "missing"));
        await failedHold(c, 1, 2, "no_route");
        await bindPeer(c, await worker("missing"), "missing");
      });
      await run("#11688 live SessionAccess revokes held routes and admits the same caller again", async () => {
        seedSession("revoked");
        const [page, target] = await Promise.all([web(), worker("revoked")]);
        const origin = await bindPeer(page, target, "revoked");
        page.send(call(1, 1, 0));
        eq((await target.inbox.read()).body, upstream(origin, call(1, 1, 0)));
        setAccess("revoked", false);
        ok(JSON.stringify(await page.error(1)).includes("revoked"));
        await failedHold(page, 1, 3, "forbidden");
        eq((await target.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
        // packages/chord/src/remote/provider.ts:269-275,550-558 retires the idle origin.
        await expectWire(target, upstream(origin, wire(14)));
        target.send(upstream(origin, wire(W.result, v(1), v(1), part("late"))));
        await target.ping();
        page.send(routed(1, "revoked"));
        await failedHold(page, 1, 3, "forbidden");
        setAccess("revoked", true);
        ok(await bindPeer(page, target, "revoked") !== origin);
      });
      await run("#11694 concurrent links for one caller share a single session admission read", async () => {
        seedSession("counted");
        const [a, b, target, stats] = await Promise.all([web(), web(), worker("counted"), local()]);
        async function reads() {
          stats.send(hold(1, ["chord.relay.status", 1, PLACES[2]]));
          const value = (await stats.bound(1)).members.get(0) as { accessReads: number };
          stats.send(wire(W.release, v(1)));
          return value.accessReads;
        }
        const before = await reads();
        const first = await bindPeer(a, target, "counted");
        eq(await reads(), before + 1);
        const second = await bindPeer(b, target, "counted");
        ok(first !== second);
        eq(await reads(), before + 1);
      });
      await run("#11689 a worker cannot reach another session's worker", async () => {
        seedSession("observer");
        seedSession("sibling");
        const [a, b] = await Promise.all([worker("observer"), worker("sibling")]);
        a.send(routed(1, "sibling"));
        await failedHold(a, 1, 3, "forbidden");
        await b.ping();
      });
      await run("#11690 authenticated server holds bypass person admission and preserve old calls", async () => {
        seedSession("serverOnly", false);
        const [server, target] = await Promise.all([attach(await issueTicket()), worker("serverOnly")]);
        server.send(routed(1, "serverOnly"));
        const origin = await receivedHold(target, "serverOnly", 1, "server");
        target.send(upstream(origin, snapshot(1, 42)));
        eq((await server.bound(1)).members.get(0), 42);
        await credit(target, origin);
        const old = wire(W.call | 32, v(7), v(1), v(2), v(1), part({ op: "finish" }, true));
        server.send(old);
        eq((await target.inbox.read()).body, upstream(origin, old));
        target.send(upstream(origin, wire(W.result, v(7), v(1), part("done"))));
        eq((await server.result(7)).body, "done");
      });
      await run("#11691 greeted worker incarnation fences reports until its link closes", async () => {
        seedSession("fenced");
        const current = () => (relayDb.query("SELECT incarnation FROM rs_agents WHERE session_id='fenced'").get() as { incarnation: string }).incarnation;
        eq(current(), "");
        const peer = await worker("fenced");
        eq(current(), peer.incarnation);
        peer.close();
        await within(peer.ended, "worker close");
        await (await local()).ping();
        eq(current(), "");
      });
      await run("Relay strips browser old, preserves segmented bytes and fences sibling results", async () => {
        seedSession("routeA");
        seedSession("routeB");
        const [a, b, page] = await Promise.all([worker("routeA"), worker("routeB"), web()]);
        const origin = await bindPeer(page, a, "routeA");
        eq(await bindPeer(page, b, "routeB", 2), origin);
        const request = wire(W.call, v(77), v(1), v(2), v(3), part({ data: { $bytes: 0 } }, true), v(1), v(3), Buffer.of(0, 255, 4));
        page.send(wire(W.call | 32, request.subarray(1)));
        eq((await a.inbox.read()).body, upstream(origin, request));
        b.send(upstream(origin, wire(W.result, v(77), v(1), part("wrong"))));
        await b.ping();
        a.send(upstream(origin, wire(W.result, v(77), v(1), part("right"))));
        eq((await page.result(77)).body, "right");
        page.close();
        for (const peer of [a, b]) eq((await peer.inbox.read()).body, upstream(origin, wire(14)));
      });
      await run("Opaque routed calls and Abort reach only the bound worker", async () => {
        seedSession("opaque");
        const [page, target] = await Promise.all([web(), worker("opaque")]);
        const origin = await bindPeer(page, target, "opaque");
        // Invalid DEFLATE belongs to the endpoint decoder, never the relay.
        const request = wire(W.call, v(17), v(1), v(0), v(1), v(3), Buffer.of(255));
        const cancel = wire(W.abort, v(17));
        page.send(request);
        eq((await target.inbox.read()).body, upstream(origin, request));
        page.send(cancel);
        eq((await target.inbox.read()).body, upstream(origin, cancel));
        target.send(upstream(origin, wire(W.error, v(17), text(JSON.stringify({ kind: "plugin", code: "aborted", message: "Canceled" })))));
        eq((await page.error(17)).code, "aborted");
      });
      await run("ACK releases queued local state while a worker is still binding", async () => {
        seedSession("ackflush");
        const [page, writer, target] = await Promise.all([web(), local(), worker("ackflush")]);
        writer.send(hold(1, PLACES));
        await writer.bound(1);
        for (const id of [1, 2]) {
          page.send(hold(id, id === 1 ? PLACES : ["threads", 1, PLACES[2]]));
          const r = await page.frame(W.bound);
          eq(r.list(() => decodeBound(r).id), [id]);
          r.done();
        }
        page.send(routed(3, "ackflush"));
        await receivedHold(target, "ackflush", 3);
        writer.send(call(1, 1, 1, { id: "ack-flush", name: "ACK" }));
        await writer.states();
        const { body } = await writer.result(1);
        await page.ping();
        page.send(wire(W.ack));
        const [state] = await page.states();
        eq(state.members.get(0), [["r", body]]);
        await target.ping();
      });
      await run("Queued local commit precedes first worker answer and returns credit in actual send order", async () => {
        seedSession("flush");
        const [page, writer, target] = await Promise.all([web(), local(), worker("flush")]);
        writer.send(hold(1, PLACES));
        await writer.bound(1);
        for (const id of [1, 2]) {
          page.send(hold(id, id === 1 ? PLACES : ["threads", 1, PLACES[2]]));
          const r = await page.frame(W.bound);
          eq(r.list(() => decodeBound(r).id), [id]);
          r.done();
        }
        page.send(routed(3, "flush"));
        const origin = await receivedHold(target, "flush", 3);
        writer.send(call(1, 1, 1, { id: "relay-flush", name: "Relay" }));
        await writer.states();
        const { body } = await writer.result(1);
        await page.ping();
        target.send(upstream(origin, snapshot(3, 42)));
        const state = await page.frame(W.state);
        eq(state.list(() => decodeState(state).members.get(0)), [[["r", body]]]);
        state.done();
        const answer = await page.frame(W.bound);
        eq(answer.list(() => decodeBound(answer).members.get(0)), [42]);
        answer.done();
        for (let n = 0; n < 3; n++) page.send(wire(W.ack));
        await page.ping();
        await target.ping();
        page.send(wire(W.ack));
        await credit(target, origin);
      });
      await run("#18566 Control apply moves held reload state twice and retains the server's running call count", async () => {
        seedSession("count");
        const [page, target, observer] = await Promise.all([web(), worker("count"), local()]);
        const origin = await bindPeer(page, target, "count");
        const stats: Contract = ["chord.relay.status", 1, PLACES[2]];
        type Status = { revision: number; applying: boolean; runningEntries: number };
        page.send(call(21, 1, 0));
        eq((await target.inbox.read()).body, upstream(origin, call(21, 1, 0)));
        observer.send(hold(1, stats));
        const before = (await observer.bound(1)).members.get(0) as Status;
        eq(before.runningEntries, 2);
        eq(before.applying, false);
        const admin = await web();
        admin.send(hold(9, ["things", 1, PLACES[2]]));
        await admin.bound(9);
        const source = join(dirs.home, "relay-plugin");
        mkdirSync(source);
        chmodSync(source, 0o755);
        writeFileSync(join(source, "plugin.json"), JSON.stringify({ name: "relay.board", version: "1",
          title: "Board", description: "Relay fixture" }));
        admin.send(call(1, 9, 0, { method: "control.preview", source }));
        const { ticket } = (await admin.result(1)).body as { ticket: string };
        admin.send(call(2, 9, 0, { method: "control.install_ticket", ticket }));
        await admin.result(2);
        writeFileSync(join(source, "server.ts"), "export default 42;");
        admin.send(call(3, 9, 0, { method: "control.apply" }));
        eq(((await admin.result(3)).body as { applied: number }).applied, 1);
        for (const applying of [true, false]) {
          const [state] = await observer.states();
          eq(state.id, 1);
          const [[op, status]] = state.members.get(0) as [string, Status][];
          eq([op, status.revision, status.applying, status.runningEntries],
            ["r", before.revision + (applying ? 1 : 2), applying, 2]);
        }
        target.send(upstream(origin, wire(W.result, v(21), v(0))));
        await page.result(21);
        observer.send(wire(W.release, v(1)));
        observer.send(hold(1, stats));
        eq(((await observer.bound(1)).members.get(0) as Status).runningEntries, 0);
      });
      await run("#11183 a held kind registry follows plugin removal and return across apply", async () => {
        const [page, admin] = await Promise.all([web(), web()]);
        admin.send(hold(1, ["things", 1, PLACES[2]]));
        await admin.bound(1);
        const kinds: Contract = ["pi.things.kinds", 1, "96337c633e99d28e"];
        page.send(hold(1, kinds));
        const initial = (await page.bound(1)).members.get(1) as Record<string, { plugin: string; implements: string }>;
        eq(initial["pi.providers.openai"].implements, "pi.providers.model-provider");
        eq(initial["pi.ssh.host"].implements, "");
        // #9920 A call that spans all four applies stays counted and settles
        // against the original owner when the last kind returns.
        seedSession("kindReload");
        const [target, stats] = await Promise.all([worker("kindReload"), local()]);
        const origin = await bindPeer(page, target, "kindReload", 2);
        page.send(call(81, 2, 0));
        eq((await target.inbox.read()).body, upstream(origin, call(81, 2, 0)));
        async function running() {
          stats.send(hold(1, ["chord.relay.status", 1, PLACES[2]]));
          const status = (await stats.bound(1)).members.get(0) as { runningEntries: number };
          stats.send(wire(W.release, v(1)));
          await stats.ping();
          return status.runningEntries;
        }
        eq(await running(), 2);
        let id = 1;
        for (const key of ["pi.providers.openai", "pi.ssh.host"]) {
          const plugin = initial[key].plugin;
          relayDb.run("INSERT OR IGNORE INTO roam_ctrl_plugins(name,origin,version) VALUES(?,'builtin','1')", [plugin]);
          for (const on of [false, true]) {
            admin.send(call(id, 1, 0, { method: "control.switch", plugins: [plugin], on }));
            await admin.result(id++);
            await page.ping();
            eq((await command("apply")).value, "applied");
            const [change] = await page.states();
            eq(change.id, 1);
            const ops = change.members.get(1);
            ok(Array.isArray(ops) && ops.length > 0);
            if (on) {
              const path = ops.find(([op, , parts]) => op === "#" && parts[0] === key);
              ok(path);
              eq(ops.find(([op, index]) => op === "s" && index === path[1])?.[2], initial[key]);
            } else {
              ok(ops.some(([op, path]) => op === "d" && path[0] === key));
            }
            const other = await web();
            other.send(hold(1, kinds));
            const current = (await other.bound(1)).members.get(1) as typeof initial;
            eq(current[key], on ? initial[key] : undefined);
            other.close();
            eq(await running(), 2);
          }
        }
        target.send(upstream(origin, wire(W.result, v(81), v(0))));
        await page.result(81);
        eq(await running(), 0);
      });
      // An authenticated server is both an upstream for a page and a
      // downstream for its worker. Only the server link is replaced here.
      await run("#17107 a server rebind over the same worker emits loading once", async () => {
        const session = "summary";
        seedSession(session, false);
        const [page, target, first] = await Promise.all([web(), worker(session), attach(await issueTicket())]);
        page.send(hold(1, ["summary", 1, PLACES[2]], { session }, undefined, "parent"));
        async function serve(server: Peer, code: string) {
          const held = await server.frame(W.hold | 128);
          const origin = held.uint();
          eq([held.uint(), held.text(), held.uint()], [1, "summary", 1]);
          held.raw(8);
          const params = held.jsonPart() as { session: string };
          eq(params.session, session);
          eq(held.text(), "parent");
          server.send(routed(2, params.session));
          const sub = await receivedHold(target, session, 2, "server");
          target.send(upstream(sub, snapshot(2, 42)));
          const count = (await server.bound(2)).members.get(0);
          await credit(target, sub);
          server.send(upstream(origin, snapshot(1, code + "(" + count + ")")));
          eq((await page.bound(1)).members.get(0), code + "(42)");
          await credit(server, origin);
          return { origin, sub };
        }
        const old = await serve(first, "s1");
        const next = await attach(await issueTicket());
        const loading = await page.frame(12);
        eq(loading.uint(), 1);
        loading.done();
        eq((await first.inbox.read()).body, upstream(old.origin, wire(W.release, v(1))));
        eq((await target.inbox.read()).body, upstream(old.sub, wire(14)));
        await first.ping();
        first.close();
        const current = await serve(next, "s2");
        eq(current.origin, old.origin);
        ok(current.sub !== old.sub);
        await page.ping();
      });
      await run("Trusted old work completes during drain before a queued browser call and snapshot", async () => {
        const session = "oldWork";
        seedSession(session);
        const [page, server, first] = await Promise.all([web(), attach(await issueTicket()), worker(session)]);
        const origin = await bindPeer(page, first, session);
        server.send(routed(1, session));
        const sub = await receivedHold(first, session, 1, "server");
        first.send(upstream(sub, snapshot(1, "v1")));
        await server.bound(1);
        await credit(first, sub);
        page.send(call(1, 1, 0));
        eq((await first.inbox.read()).body, upstream(origin, call(1, 1, 0)));
        const next = await worker(session);
        page.send(call(2, 1, 1, 1));
        const old = wire(W.call | 32, call(4, 1, 2, 10).subarray(1));
        server.send(old);
        eq((await first.inbox.read()).body, upstream(sub, old));
        first.send(upstream(origin, wire(W.state, v(1), v(1), v(1), v(0), part([["r", "v1:12"]]), v(0))));
        eq((await page.states())[0].members.get(0), [["r", "v1:12"]]);
        await credit(first, origin);
        first.send(upstream(origin, wire(W.result, v(1), v(1), part(12))));
        eq((await page.result(1)).body, 12);
        await page.ping();
        await next.ping();
        first.send(upstream(sub, wire(W.result, v(4), v(0))));
        await server.result(4);
        for (const p of [page, server]) eq((await p.frame(12)).uint(), 1);
        for (let i = 0; i < 2; i++) {
          const held = await next.frame(W.hold | 128);
          const dst = held.uint();
          ok(dst === origin || dst === sub);
          if (dst === origin) {
            eq((await next.inbox.read()).body, upstream(origin, call(2, 1, 1, 1)));
            next.send(upstream(origin, snapshot(1, "v2:13")));
            next.send(upstream(origin, wire(W.result, v(2), v(1), part(13))));
          }
        }
        eq((await page.bound(1)).members.get(0), "v2:13");
        eq((await page.result(2)).body, 13);
      });
      // A versioned endpoint fixture owns the contract conversion. The relay
      // has to preserve the old page's ABI and origin through replacement.
      for (const placement of ["worker", "parent"]) {
        for (const native of [false, true]) {
          await run(`#17099 ${native ? "#17108" : "#17106"} Wire fixture ${placement} drain preserves v1 calls through a v2 endpoint with ${native ? "SQLite" : "pure state"}`, async () => {
            const session = placement + (native ? "Native" : "Pure");
            seedSession(session);
            const connect = async () => attach(await issueTicket(placement === "worker" ? session : undefined));
            const [page, first] = await Promise.all([web(), connect()]);
            page.send(placement === "worker" ? routed(1, session)
              : hold(1, ["probe", 1, PLACES[2]], { session }, undefined, "parent"));
            async function acceptV1(peer: Peer) {
              const r = await peer.frame(W.hold | 128);
              const id = r.uint();
              eq([r.uint(), r.text(), r.uint(), r.raw(8), r.jsonPart(), r.text()],
                [1, "probe", 1, Buffer.alloc(8), { session }, placement === "parent" ? "parent" : "session"]);
              return id;
            }
            const origin = await acceptV1(first);
            const file = join(dirs.home, session + ".sqlite");
            let store = native ? new Database(file) : undefined;
            store?.run("CREATE TABLE entries(n INTEGER)");
            const entries: number[] = [];
            function add({ n }: { n: number }) {
              if (store) {
                store.run("INSERT INTO entries VALUES(?)", [n]);
                return (store.query("SELECT SUM(n) AS total FROM entries").get() as {total: number}).total;
              }
              entries.push(n);
              return entries.reduce((sum, value) => sum + value, 0);
            }
            try {
              first.send(upstream(origin, snapshot(1, "v1:" + add({ n: 2 }))));
              eq((await page.bound(1)).members.get(0), "v1:2");
              await credit(first, origin);
              page.send(call(1, 1, 0));
              eq((await first.inbox.read()).body, upstream(origin, call(1, 1, 0)));
              const second = await connect();
              page.send(call(2, 1, 1, 1));
              await page.ping();
              await second.ping();
              if (native) {
                first.send(upstream(origin, wire(W.state, v(1), v(1), v(1), v(0), part([["r", "v1:" + add({ n: 10 })]]), v(0))));
                eq((await page.states())[0].members.get(0), [["r", "v1:12"]]);
                await credit(first, origin);
              }
              first.send(upstream(origin, wire(W.result, v(1), v(1), part("v1:running"))));
              eq((await page.result(1)).body, "v1:running");
              eq((await page.frame(12)).uint(), 1);
              eq((await first.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
              store?.close();
              store = native ? new Database(file, { readwrite: true }) : undefined;
              eq(await acceptV1(second), origin);
              const r = await second.frame(W.call | 128);
              eq([r.uint(), r.uint(), r.uint(), r.uint(), r.uint()], [origin, 2, 1, 1, 1]);
              const arg = r.jsonPart();
              ok(typeof arg === "number");
              r.done();
              const reply = { text: "v2:" + add({ n: arg }), code: "v2" };
              second.send(upstream(origin, snapshot(1, reply.text)));
              second.send(upstream(origin, wire(W.result, v(2), v(1), part(reply.text))));
              const expected = native ? "v2:13" : "v2:3";
              eq((await page.bound(1)).members.get(0), expected);
              eq((await page.result(2)).body, expected);
              await credit(second, origin);
            } finally {
              store?.close();
            }
          });
        }
      }
      // The worker fixture owns the running job and the finish callback.
      // Its only retirement signal is the Release sent by the live daemon.
      for (const native of [false, true]) {
        await run(`#17105 Wire fixture Worker job crosses the relay restart boundary (${native ? "SQLite" : "memory"})`, async () => {
          const session = native ? "jobsNative" : "jobsPure";
          seedSession(session);
          const [page, first] = await Promise.all([web(), worker(session)]);
          const origin = await bindPeer(page, first, session);
          const file = join(dirs.home, session + ".sqlite");
          let db = native ? new Database(file) : undefined;
          const abort = new AbortController();
          try {
            db?.run("CREATE TABLE outcomes (outcome TEXT)");
            page.send(call(1, 1, 0, "start"));
            eq((await first.inbox.read()).body, upstream(origin, call(1, 1, 0, "start")));
            const job = new Promise<string>(resolve => {
              abort.signal.addEventListener("abort", () => resolve("aborted:" + abort.signal.reason), { once: true });
            });
            first.send(upstream(origin, wire(W.result, v(1), v(0))));
            await page.result(1);
            const successor = await worker(session);
            eq((await first.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
            abort.abort("reload");
            const outcome = await job;
            db?.run("INSERT INTO outcomes VALUES(?)", [outcome]);
            db?.close();
            eq((await page.frame(12)).uint(), 1);
            eq(await receivedHold(successor, session), origin);
            db = native ? new Database(file, { readonly: true }) : undefined;
            const record = db ? (db.query("SELECT outcome FROM outcomes").get() as { outcome: string }).outcome : outcome;
            const finish = (result: string) => "v2-finish(" + result + ")";
            first.send(upstream(origin, snapshot(1, ["old finish"])));
            await first.ping();
            successor.send(upstream(origin, snapshot(1, [finish(record)])));
            eq((await page.bound(1)).members.get(0), ["v2-finish(aborted:reload)"]);
            await credit(successor, origin);
          } finally {
            abort.abort();
            db?.close();
          }
        });
      }
      // Both worker incarnations are external Wire peers. The daemon owns
      // the gate, pending call attribution, rebind and consumer ordering.
      await run("#17110 a late page waits through drain and binds only to the successor", async () => {
        seedSession("drain");
        const [first, page] = await Promise.all([worker("drain"), web()]);
        const origin = await bindPeer(page, first, "drain");
        const slow = call(10, 1, 0, "running");
        page.send(slow);
        eq((await first.inbox.read()).body, upstream(origin, slow));
        const second = await worker("drain");
        const late = await web();
        late.send(routed(1, "drain"));
        late.send(call(8, 1, 2));
        // An untrusted old flag cannot bypass the committed restart.
        page.send(wire(W.call | 32, call(11, 1, 1).subarray(1)));
        await Promise.all([late.ping(), page.ping()]);
        await Promise.all([first.ping(), second.ping()]);
        first.send(upstream(origin, wire(W.result, v(10), v(1), part("running"))));
        eq((await page.result(10)).body, "running");
        const loading = await page.frame(12);
        eq(loading.uint(), 1);
        loading.done();
        eq((await first.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
        for (let i = 0; i < 2; i++) {
          const dest = await receivedHold(second, "drain");
          const recipient = dest === origin ? page : late;
          const id = dest === origin ? 11 : 8;
          eq((await second.inbox.read()).body, upstream(dest, call(id, 1, dest === origin ? 1 : 2)));
          second.send(upstream(dest, snapshot(1, "v2:12")));
          second.send(upstream(dest, wire(W.result, v(id), v(1), part("v2"))));
          eq((await recipient.bound(1)).members.get(0), "v2:12");
          eq((await recipient.result(id)).body, "v2");
        }
        first.close();
        await within(first.ended, "old link retired");
        eq((relayDb.query("SELECT incarnation FROM rs_agents WHERE session_id='drain'").get() as {incarnation: string}).incarnation,
          second.incarnation);
      });
      for (const code of ["unavailable", "contract_mismatch"]) {
        await run(`${code === "unavailable" ? "#17101" : "#17100"} Wire fixture Worker rebind preserves a held reference through ${code} and restores a fresh snapshot`, async () => {
          const session = code;
          seedSession(session);
          const [page, first] = await Promise.all([web(), worker(session)]);
          let origin = await bindPeer(page, first, session);
          const replacement = await worker(session);
          const loading = await page.frame(12);
          eq(loading.uint(), 1);
          loading.done();
          eq(await receivedHold(replacement, session), origin);
          const failure = text(JSON.stringify({ kind: "plugin", code, message: "waiting for compatible code" }));
          replacement.send(upstream(origin, wire(W.failed, v(1), v(2), failure, v(0))));
          await failedHold(page, 1, 2, code);
          page.send(call(55, 1, 0));
          eq((await page.error(55)).code, code);
          await replacement.ping();
          if (code === "contract_mismatch") {
            page.send(wire(W.release, v(1)));
            eq((await replacement.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
            // packages/chord/src/remote/provider.ts:550-558 never reuses an idle origin.
            await expectWire(replacement, upstream(origin, wire(14)));
            page.send(routed(1, session, 2));
            const fresh = await receivedHold(replacement, session, 1, "person", 2);
            ok(fresh !== origin);
            origin = fresh;
          }
          replacement.send(upstream(origin, snapshot(1, "fresh")));
          eq((await page.bound(1)).members.get(0), "fresh");
          await credit(replacement, origin);
        });
      }
      await run("A released old hold cannot consume a sibling's credit for a filtered Bound", async () => {
        seedSession("credit");
        const [page, target] = await Promise.all([web(), worker("credit")]);
        // packages/chord/test/remote/relay.test.ts:559-626,700-726 keeps a sibling live.
        seedSession("credit-sibling");
        const sibling = await worker("credit-sibling");
        const origin = await bindPeer(page, target, "credit", 2);
        page.send(routed(1, "credit"));
        eq(await receivedHold(target, "credit"), origin);
        eq(await bindPeer(page, sibling, "credit-sibling", 3), origin);
        sibling.send(upstream(origin, wire(W.state, v(1), stateEntry(3, "active"))));
        await expectWire(page, wire(W.state, v(1), stateEntry(3, "active")));
        page.send(wire(W.release, v(1)));
        eq((await target.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
        target.send(upstream(origin, snapshot(1, "stale")));
        const empty = await page.frame(W.bound);
        eq(empty.uint(), 0);
        empty.done();
        page.send(wire(W.ack));
        await credit(sibling, origin);
        await target.ping();
        page.send(wire(W.ack));
        await credit(target, origin);
        await sibling.ping();
      });
      await run("A disconnected worker settles its pending call and leaves sibling routes live", async () => {
        seedSession("leaving");
        seedSession("staying");
        const [a, b, page] = await Promise.all([worker("leaving"), worker("staying"), web()]);
        const origin = await bindPeer(page, a, "leaving");
        await bindPeer(page, b, "staying", 2);
        page.send(call(8, 1, 2));
        eq((await a.inbox.read()).body, upstream(origin, call(8, 1, 2)));
        a.close();
        ok(JSON.stringify(await page.error(8)).includes("disconnected"));
        await failedHold(page, 1, 2, "unavailable");
        page.send(follow(2, 7, [0]));
        eq((await b.inbox.read()).body, upstream(origin, follow(2, 7, [0])));
        page.send(wire(W.release, v(2)));
        eq((await b.inbox.read()).body, upstream(origin, wire(W.release, v(2))));
      });
      // Batch 3 uses raw endpoints so that routing and byte preservation are
      // measured through ribod without a client codec normalizing the frames.
      await run("[#17618] relay preserves Hold and Call ids and forwards Retry with its hop budget", async () => {
        const session = "batchIds";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        const origin = await bindPeer(page, target, session, 300);
        const request = call(16_384, 300, 7, { text: "keep ids" });
        page.send(request);
        await expectWire(target, upstream(origin, request));
        const reply = wire(W.result, v(16_384), v(1), part("done"));
        target.send(upstream(origin, reply));
        await expectWire(page, reply);
        const retry = wire(W.retry, v(300), v(5));
        page.send(retry);
        await expectWire(target, upstream(origin, retry));
      });
      await run("[#17619] only a trusted downstream retains a Call's old-work flag", async () => {
        const session = "batchOld";
        seedSession(session);
        const [page, server, target] = await Promise.all([web(), attach(await issueTicket()), worker(session)]);
        const browserOrigin = await bindPeer(page, target, session);
        server.send(routed(1, session));
        const serverOrigin = await receivedHold(target, session, 1, "server");
        target.send(upstream(serverOrigin, snapshot(1, "server")));
        await server.bound(1);
        await credit(target, serverOrigin);
        const plain = call(1, 1, 1, "old work");
        const old = wire(W.call | 32, plain.subarray(1));
        page.send(old);
        await expectWire(target, upstream(browserOrigin, plain));
        server.send(old);
        await expectWire(target, upstream(serverOrigin, old));
        for (const [endpoint, origin] of [[page, browserOrigin], [server, serverOrigin]] as const) {
          target.send(upstream(origin, wire(W.result, v(1), v(1), part(origin))));
          eq((await endpoint.result(1)).body, origin);
        }
      });
      await run("[#17620] a replacement downstream receives a new origin while the other tab stays live", async () => {
        const session = "batchOrigins";
        seedSession(session);
        const [a, b, target] = await Promise.all([web(), web(), worker(session)]);
        const first = await bindPeer(a, target, session);
        const second = await bindPeer(b, target, session);
        ok(first !== second);
        b.close();
        await expectWire(target, upstream(second, wire(14)));
        const c = await web();
        const third = await bindPeer(c, target, session);
        ok(third !== first && third !== second);
        target.send(upstream(second, snapshot(1, "closed tab")));
        await target.ping();
        await Promise.all([a.ping(), c.ping()]);
      });
      await run("[#17621] relay filters mixed worker entries and returns credit to their sender", async () => {
        seedSession("batchFilterA");
        seedSession("batchFilterB");
        const [page, a, b] = await Promise.all([web(), worker("batchFilterA"), worker("batchFilterB")]);
        const origin = await bindPeer(page, a, "batchFilterA");
        eq(await bindPeer(page, b, "batchFilterB", 2), origin);
        const request = call(7, 1, 0);
        page.send(request);
        await expectWire(a, upstream(origin, request));
        b.send(upstream(origin, wire(W.state, v(2), stateEntry(1, "wrong"), stateEntry(2, "own"))));
        b.send(upstream(origin, wire(12, v(1))));
        b.send(upstream(origin, wire(W.result, v(7), v(1), part("wrong"))));
        b.send(upstream(origin, wire(W.gone, v(1), text('{"kind":"plugin","code":"unavailable","message":"ended"}'))));
        b.send(upstream(origin, snapshot(1, "wrong")));
        await expectWire(page, wire(W.state, v(1), stateEntry(2, "own")));
        await expectWire(page, wire(W.bound, v(0)));
        for (let i = 0; i < 2; i++) {
          page.send(wire(W.ack));
          await credit(b, origin);
        }
        await a.ping();
        a.send(upstream(origin, wire(W.result, v(7), v(1), part("right"))));
        eq((await page.result(7)).body, "right");
      });
      await run("[#17623] relay preserves opaque Hold, Bound, State, Call and Result payload bytes", async () => {
        const session = "batchJson";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        const opaquePart = (marker: number) => {
          const bytes = Buffer.of(0xff, marker);
          return Buffer.concat([v(bytes.length * 2), bytes]);
        };
        const params = opaquePart(1);
        page.send(wire(W.hold, v(1), text("probe"), v(1), Buffer.alloc(8), params,
          text("session"), text('{"session":"batchJson"}'), v(0)));
        const r = await target.frame(W.hold | 128);
        const origin = r.uint();
        eq([r.uint(), r.text(), r.uint()], [1, "probe", 1]);
        r.raw(8);
        eq(r.raw(params.length), params);
        const bound = wire(W.bound, v(1), v(1), v(0), v(1), v(0), opaquePart(2), v(0));
        target.send(upstream(origin, bound));
        await expectWire(page, bound);
        const state = wire(W.state, v(1), v(1), v(1), v(0), opaquePart(3), v(0));
        target.send(upstream(origin, state));
        await expectWire(page, state);
        const request = wire(W.call, v(1), v(1), v(0), v(1), opaquePart(4));
        page.send(request);
        await expectWire(target, upstream(origin, request));
        const reply = wire(W.result, v(1), v(1), opaquePart(5));
        target.send(upstream(origin, reply));
        await expectWire(page, reply);
      });
      await run("[#17630] a filtered first Bound credits its worker without bypassing the local State window", async () => {
        const session = "batchFilteredBound";
        seedSession(session);
        const [page, writer, target] = await Promise.all([web(), local(), worker(session)]);
        writer.send(hold(1, PLACES));
        await writer.bound(1);
        for (const [id, contract] of [[1, PLACES], [2, ["threads", 1, PLACES[2]]]] as const) {
          page.send(hold(id, contract));
          const r = await page.frame(W.bound);
          eq(r.list(() => decodeBound(r).id), [id]);
          r.done();
        }
        page.send(routed(3, session));
        const origin = await receivedHold(target, session, 3);
        writer.send(call(1, 1, 1, { id: "filtered-bound-window", name: "Window" }));
        await writer.states();
        const { body } = await writer.result(1);
        await page.ping();
        page.send(wire(W.release, v(3)));
        await expectWire(target, upstream(origin, wire(W.release, v(3))));
        target.send(upstream(origin, snapshot(3, "released")));
        await expectWire(page, wire(W.bound, v(0)));
        await page.ping();
        page.send(wire(W.ack));
        await expectPlace(page, body);
        await target.ping();
        page.send(wire(W.ack));
        await target.ping();
        page.send(wire(W.ack));
        await credit(target, origin);
      });
      await run("release cancels a parked Hold and only releases a sent Hold upstream", async () => {
        const session = "batchParked";
        seedSession(session);
        const [runner, page] = await Promise.all([local(), web()]);
        runner.send(hold(1, ticketContract, { kind: "worker", session, whenNeeded: true }));
        await runner.ping();
        page.send(routed(1, session));
        const ticket = (await runner.bound(1)).members.get(0);
        ok(typeof ticket === "string");
        page.send(wire(W.release, v(1)));
        await page.ping();
        const target = await attach(ticket);
        await target.ping();
        page.send(routed(2, session));
        const origin = await receivedHold(target, session, 2);
        target.send(upstream(origin, snapshot(2, "active")));
        eq((await page.bound(2)).members.get(0), "active");
        await credit(target, origin);
        page.send(wire(W.release, v(2)));
        await expectWire(target, upstream(origin, wire(W.release, v(2))));
        // packages/chord/test/remote/relay.test.ts:1092-1126 drops crossing messages.
        await expectWire(target, upstream(origin, wire(14)));
        target.send(upstream(origin, snapshot(2, "late")));
        await target.ping();
        await page.ping();
      });
      await run("[#15720] two tabs of the same person retain distinct incarnations at the worker", async () => {
        const session = "batchTabs";
        seedSession(session);
        const [a, b, target] = await Promise.all([web(false), web(false), worker(session)]);
        const incarnations = [Buffer.from("0192f5e27c3a7def8abc0123456789ab", "hex"),
          Buffer.from("0192f5e27c3a7def8abc0123456789ac", "hex")];
        for (const [i, page] of [a, b].entries()) {
          page.send(wire(W.hello, v(6), incarnations[i], v(20)));
          const response = await page.frame(W.hello);
          eq(response.uint(), 6);
          response.raw(16);
          ok(response.uint() > 0);
          response.done();
          page.send(routed(1, session));
          const r = await target.frame(W.hold | 128);
          const origin = r.uint();
          eq([r.uint(), r.text(), r.uint()], [1, "probe", 1]);
          r.raw(8);
          eq(r.jsonPart(), { session });
          eq([r.text(), JSON.parse(r.text())], ["session", { session }]);
          eq(r.uint(), 11);
          eq(JSON.parse(r.text()), { kind: "person", person: "owner" });
          eq(r.raw(16), incarnations[i]);
          eq(r.uint(), 64 * 1024 * 1024);
          r.done();
          target.send(upstream(origin, snapshot(1, i)));
          eq((await page.bound(1)).members.get(0), i);
          await credit(target, origin);
        }
      });
      await run("[#16320] all six routed Wire payload slots preserve raw DEFLATE", async () => {
        const session = "batchDeflate";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        const params = part({ session }, true);
        page.send(wire(W.hold, v(1), text("probe"), v(1), Buffer.alloc(8), params,
          text("session"), text(JSON.stringify({ session })), v(0)));
        const r = await target.frame(W.hold | 128);
        const origin = r.uint();
        eq([r.uint(), r.text(), r.uint()], [1, "probe", 1]);
        r.raw(8);
        eq(r.raw(params.length), params);
        const frames = [
          wire(W.bound, v(1), v(1), v(0), v(1), v(0), part("bound", true), v(0)),
          wire(W.state, v(1), v(1), v(1), v(0), part([["r", "state"]], true), v(0)),
          wire(W.event, v(1), v(1), v(0), v(500), part({ y: 1 }, true)),
        ];
        for (const frame of frames) {
          target.send(upstream(origin, frame));
          await expectWire(page, frame);
        }
        const request = call(1, 1, 0, { args: "deflated" }, true);
        page.send(request);
        await expectWire(target, upstream(origin, request));
        const reply = wire(W.result, v(1), v(1), part("result", true));
        target.send(upstream(origin, reply));
        await expectWire(page, reply);
      });
      await run("[#16322] differently sized binary segments stay in order through both relay directions", async () => {
        const session = "batchSegments";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        const origin = await bindPeer(page, target, session);
        const args = part({ data: { $bytes: 0 }, thumbnails: [{ $bytes: 1 }, { $bytes: 2 }] });
        const segments = [Buffer.alloc(1024, 7), Buffer.of(1, 2), Buffer.of(255)];
        const tail = Buffer.concat([v(segments.length), ...segments.map(s => v(s.length)), ...segments]);
        const request = wire(W.call, v(1), v(1), v(0), v(3), args, tail);
        page.send(request);
        await expectWire(target, upstream(origin, request));
        const reply = wire(W.result, v(1), v(3), args, tail);
        target.send(upstream(origin, reply));
        await expectWire(page, reply);
      });
      await run("[#16328] a leading U+FEFF survives a routed contract name, argument key and result", async () => {
        const session = "batchBom";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        page.send(wire(W.hold, v(1), text("\uFEFFprobe"), v(1), Buffer.alloc(8),
          part({ "\uFEFFkey": "\uFEFFvalue" }), text("session"), text(JSON.stringify({ session })), v(0)));
        const r = await target.frame(W.hold | 128);
        const origin = r.uint();
        eq([r.uint(), r.text(), r.uint()], [1, "\uFEFFprobe", 1]);
        r.raw(8);
        eq(r.jsonPart(), { "\uFEFFkey": "\uFEFFvalue" });
        target.send(upstream(origin, snapshot(1, "bound")));
        await page.bound(1);
        await credit(target, origin);
        page.send(call(1, 1, 0));
        await expectWire(target, upstream(origin, call(1, 1, 0)));
        target.send(upstream(origin, wire(W.result, v(1), v(1), part("\uFEFF"))));
        eq((await page.result(1)).body, "\uFEFF");
      });
      await run("[#16337] the routed Call trace comes immediately after the origin", async () => {
        const session = "batchTrace";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        const origin = await bindPeer(page, target, session);
        const fields = call(130, 1, 2, { input: "trace" }).subarray(1);
        const carrier = text('{"a":"b"}');
        page.send(wire(W.call | 64, carrier, fields));
        await expectWire(target, wire(W.call | 128 | 64, v(origin), carrier, fields));
        target.send(upstream(origin, wire(W.result, v(130), v(0))));
        eq((await page.result(130)).body, undefined);
      });
      async function batch4Route(session: string, id = 1) {
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        return { page, target, origin: await bindPeer(page, target, session, id) };
      }
      await run("[#16321] a routed Result preserves its original JSON bytes", async () => {
        const { page, target, origin } = await batch4Route("batch4RawResult");
        page.send(call(1, 1, 0));
        await expectWire(target, upstream(origin, call(1, 1, 0)));
        const result = wire(W.result, v(1), v(1), rawPart(' { "n" : 1 } '));
        target.send(upstream(origin, result));
        await expectWire(page, result);
      });
      await run("[#16325] trace carriers retain their maximum fields and reject invalid shapes and bytes", async () => {
        const { page, target, origin } = await batch4Route("batch4Carrier");
        const largest = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [String(i).repeat(256), "v".repeat(256)]));
        for (const [index, carrier] of [largest, { k: "a=1, b=2" }].entries()) {
          const fields = call(index, 1, 0).subarray(1);
          const trace = text(JSON.stringify(carrier));
          page.send(wire(W.call | 64, trace, fields));
          await expectWire(target, wire(W.call | 128 | 64, v(origin), trace, fields));
          target.send(upstream(origin, wire(W.result, v(index), v(0))));
          await page.result(index);
        }
        for (const carrier of [{ ...largest, nine: "x" }, { ["k".repeat(257)]: "v" },
          { k: "v".repeat(257) }, { k: 1 }, ["k"], { k: "a\u001b[2J" }, { "k\u0007": "v" }, { "a b": "v" }, { k: "é" }]) {
          await rejectedUnixFrame(wire(W.call | 64, text(JSON.stringify(carrier)), call(1, 1, 0).subarray(1)));
        }
        await rejectedUnixFrame(wire(W.abort | 64, text('{"k":"v"}'), v(0)));
        await page.ping();
      });
      await run("[#16326] a routed Call carries a trace and a raw byte segment together", async () => {
        const { page, target, origin } = await batch4Route("batch4TracedSegment");
        const trace = text('{"a":"b"}');
        const payload = wire(3, part({ data: { $bytes: 0 } }), v(1), v(3), Buffer.of(1, 2, 3));
        const fields = Buffer.concat([v(0), v(1), v(0), payload]);
        page.send(wire(W.call | 64, trace, fields));
        await expectWire(target, wire(W.call | 128 | 64, v(origin), trace, fields));
      });
      await run("[#16331] all four Failed causes preserve their byte and an unknown cause closes the worker", async () => {
        const { page, target, origin } = await batch4Route("batch4FailureKind");
        const error = text('{"kind":"chord","error":{"code":"unavailable","message":"m"}}');
        for (const cause of [0, 1, 2, 3]) {
          const frame = wire(W.failed, v(1), Buffer.of(cause), error, v(0));
          target.send(upstream(origin, frame));
          await expectWire(page, frame);
        }
        target.send(upstream(origin, wire(W.failed, v(1), Buffer.of(4), error, v(0))));
        await within(target.ended, "unknown failure cause");
        await rejects(target.inbox.read(), /connection closed/);
      });
      await run("[#16332] State packs the failure count and writes retirements before fresh members", async () => {
        const { page, target, origin } = await batch4Route("batch4StateFlags");
        const error = text('{"kind":"chord","error":{"code":"unavailable","message":"m"}}');
        for (const [flags, tail] of [[0, []], [1, [1, 3]], [2, [1, 2, 5]], [3, [1, 3, 1, 2, 5]],
          [7, [0, error, 1, 3, 1, 2, 5]]] as const) {
          const state = wire(W.state, v(1), v(1), v(0), v(flags),
            ...tail.map(field => typeof field === "number" ? v(field) : field));
          target.send(upstream(origin, state));
          await expectWire(page, state);
          page.send(wire(W.ack));
          await credit(target, origin);
        }
      });
      await run("[#16333] routed Result parts keep the doubled length and DEFLATE bit", async () => {
        const { page, target, origin } = await batch4Route("batch4PartTag");
        const compressed = deflateRawSync(Buffer.from("12"));
        for (const [id, tag, bytes] of [[1, 4, Buffer.from("12")], [2, compressed.length * 2 + 1, compressed]] as const) {
          page.send(call(id, 1, 0));
          await expectWire(target, upstream(origin, call(id, 1, 0)));
          target.send(upstream(origin, wire(W.result, v(id), v(1), v(tag), bytes)));
          const result = await page.frame(W.result);
          eq([result.uint(), result.uint(), result.uint()], [id, 1, tag]);
          eq(result.raw(bytes.length), bytes);
          result.done();
        }
      });
      await run("[#16334] the relay does not parse a malformed JSON part in a matching Result", async () => {
        const { page, target, origin } = await batch4Route("batch4OpaqueResult");
        page.send(call(1, 1, 0));
        await expectWire(target, upstream(origin, call(1, 1, 0)));
        const result = wire(W.result, v(1), v(1), rawPart("{not json"));
        target.send(upstream(origin, result));
        await expectWire(page, result);
        await Promise.all([page.ping(), target.ping()]);
      });
      await run("[#16338] the old-work bit survives a trusted Call and is invalid on Release", async () => {
        const session = "batch4OldCall";
        seedSession(session);
        const [caller, target] = await Promise.all([attach(await issueTicket()), worker(session)]);
        caller.send(routed(1, session));
        const origin = await receivedHold(target, session, 1, "server");
        target.send(upstream(origin, snapshot(1, "bound")));
        await caller.bound(1);
        await credit(target, origin);
        const old = wire(W.call | 32, call(1, 1, 0).subarray(1));
        caller.send(old);
        await expectWire(target, upstream(origin, old));
        target.send(upstream(origin, wire(W.result, v(1), v(0))));
        await caller.result(1);
        caller.send(wire(W.release | 32, v(1)));
        await within(caller.ended, "old-work flag on Release");
        await rejects(caller.inbox.read(), /connection closed/);
      });
      await run("[#16353] routed Retry and Loading preserve their kinds and Failed distinguishes zero delay from absent", async () => {
        const { page, target, origin } = await batch4Route("batch4RetryDelay", 300);
        const retry = Buffer.of(11, 0xac, 0x02, 16);
        page.send(retry);
        await expectWire(target, wire(11 | 128, v(origin), retry.subarray(1)));
        const loading = Buffer.of(12, 0xac, 0x02);
        target.send(upstream(origin, loading));
        await expectWire(page, loading);
        const cause = text('{"kind":"chord","error":{"code":"released","message":""}}');
        for (const retryDelay of [0, 1]) {
          const frame = wire(W.failed, v(300), v(1), cause, v(retryDelay));
          target.send(upstream(origin, frame));
          await expectWire(page, frame);
        }
      });
      await run("[#16372] routed Hold strings survive each multibyte length around the first varint boundary", async () => {
        const session = "batch4Utf8Length";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        for (const [index, size] of [0, 1, 41, 42, 43].entries()) {
          const name = "€".repeat(size);
          const fingerprint = Buffer.from("0123456789abcdef", "hex");
          const address = JSON.stringify({ session });
          page.send(wire(W.hold, v(index), text(name), v(1), fingerprint, part(name), text("session"), text(address), v(0)));
          const r = await target.frame(W.hold | 128);
          const origin = r.uint();
          eq([r.uint(), r.uint(), r.raw(size * 3), r.uint(), r.raw(8)], [index, size * 3, Buffer.from(name), 1, fingerprint]);
          eq([r.jsonPart(), r.text(), r.text()], [name, "session", address]);
          target.send(upstream(origin, snapshot(index, name)));
          eq((await page.bound(index)).members.get(0), name);
          await credit(target, origin);
        }
      });
      // Drive the relay with raw downstream and worker peers. Ping/Pong
      // fences prove a frame was processed before checking for extra traffic.
      const routedResult = (id: number, value: unknown) => wire(W.result, v(id), v(1), part(value));

      await run("[#17505] one route carries equal call IDs in both directions", async () => {
        const session = "b5-bidirectional";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        const origin = await bindPeer(page, target, session);
        target.send(hold(1, PLACES));
        const own = await target.bound(1);
        page.send(call(81, 1, 0, "downstream"));
        await expectWire(target, upstream(origin, call(81, 1, 0, "downstream")));
        target.send(call(81, 1, 0));
        eq((await target.result(81)).body, own.members.get(0));
        target.send(upstream(origin, routedResult(81, "worker")));
        eq((await page.result(81)).body, "worker");
      });
      await run("[#17508] a relay stamps the downstream identity on a Hold", async () => {
        const session = "b5-identity";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        page.send(routedWithFlags(1, session, 1, text('{"kind":"server"}')));
        const origin = await receivedHold(target, session);
        target.send(upstream(origin, snapshot(1, "owner route")));
        eq((await page.bound(1)).members.get(0), "owner route");
        await credit(target, origin);
      });
      await run("[#17514] two links of the same owner retain their own incarnations upstream", async () => {
        const session = "b5-equal-principals";
        seedSession(session);
        const [first, second, target] = await Promise.all([web(false), web(false), worker(session)]);
        const origins = [];
        for (const [peer, suffix] of [[first, "ab"], [second, "ac"]] as const) {
          const incarnation = Buffer.from("0192f5e27c3a7def8abc0123456789" + suffix, "hex");
          peer.send(wire(W.hello, v(6), incarnation, v(20)));
          const greeting = await peer.frame(W.hello);
          eq(greeting.uint(), 6);
          greeting.raw(16);
          ok(greeting.uint() > 0);
          greeting.done();
          peer.send(routed(1, session));
          const forwarded = await target.frame(W.hold | 128);
          const origin = forwarded.uint();
          ok(origin > 0);
          origins.push(origin);
          eq([forwarded.uint(), forwarded.text(), forwarded.uint(), forwarded.raw(8)], [1, "probe", 1, Buffer.alloc(8)]);
          eq(forwarded.jsonPart(), { session });
          eq([forwarded.text(), JSON.parse(forwarded.text()), forwarded.uint()], ["session", { session }, 11]);
          eq(JSON.parse(forwarded.text()), { kind: "person", person: "owner" });
          eq(forwarded.raw(16), incarnation);
          eq(forwarded.uint(), 64 * 1024 * 1024);
          forwarded.done();
          target.send(upstream(origin, snapshot(1, suffix)));
          eq((await peer.bound(1)).members.get(0), suffix);
          await credit(target, origin);
        }
        ok(origins[0] !== origins[1]);
      });
      await run("[#17583] routed Holds and Calls are indexed by both origin and ID", async () => {
        const session = "b5-origin-ids";
        seedSession(session);
        const [a, b, target] = await Promise.all([web(), web(), worker(session)]);
        const aOrigin = await bindPeer(a, target, session, 130);
        const bOrigin = await bindPeer(b, target, session, 130);
        ok(aOrigin !== bOrigin);
        for (const [page, origin, value] of [[a, aOrigin, "a"], [b, bOrigin, "b"]] as const) {
          page.send(call(136, 130, 0, value));
          await expectWire(target, upstream(origin, call(136, 130, 0, value)));
        }
        target.send(upstream(bOrigin, routedResult(136, "b")));
        target.send(upstream(aOrigin, routedResult(136, "a")));
        eq((await a.result(136)).body, "a");
        eq((await b.result(136)).body, "b");
      });
      await run("[#17587] Closed tears down only the origin that owned the outstanding Call", async () => {
        const session = "b5-close-origin";
        seedSession(session);
        const [a, b, target] = await Promise.all([web(), web(), worker(session)]);
        const aOrigin = await bindPeer(a, target, session);
        const bOrigin = await bindPeer(b, target, session);
        for (const [page, origin] of [[a, aOrigin], [b, bOrigin]] as const) {
          page.send(call(2, 1, 0));
          await expectWire(target, upstream(origin, call(2, 1, 0)));
        }
        a.close();
        await expectWire(target, upstream(aOrigin, wire(14)));
        target.send(upstream(aOrigin, routedResult(2, "closed")));
        target.send(upstream(bOrigin, routedResult(2, "live")));
        eq((await b.result(2)).body, "live");
        await b.ping();
      });
      await run("[#17647] Release cancels an unsent Hold and forwards once for a sent Hold", async () => {
        const session = "b5-release-crossing";
        seedSession(session);
        const [runner, page] = await Promise.all([local(), web()]);
        runner.send(hold(1, ticketContract, { kind: "worker", session, whenNeeded: true }));
        await runner.ping();
        page.send(routed(1, session));
        const ticket = (await runner.bound(1)).members.get(0);
        ok(typeof ticket === "string");
        page.send(wire(W.release, v(1)));
        await page.ping();
        const target = await attach(ticket);
        await target.ping();
        const origin = await bindPeer(page, target, session, 2);
        page.send(wire(W.release, v(2)));
        await expectWire(target, upstream(origin, wire(W.release, v(2))));
        // packages/chord/test/remote/relay.test.ts:1116-1126
        await expectWire(target, upstream(origin, wire(14)));
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(2, "late"))));
        await target.ping();
        await page.ping();
      });
      await run("[#17405] a plain JSON Call and Result preserve a literal $bytes field", async () => {
        const session = "b5-json-bytes-key";
        seedSession(session);
        const [page, target] = await Promise.all([web(), worker(session)]);
        const origin = await bindPeer(page, target, session);
        const value = { nested: [{ $bytes: 0 }] };
        page.send(call(3, 1, 0, value));
        const request = await target.frame(W.call | 128);
        eq([request.uint(), request.uint(), request.uint(), request.uint(), request.uint()], [origin, 3, 1, 0, 1]);
        eq(request.jsonPart(), value);
        request.done();
        target.send(upstream(origin, routedResult(3, value)));
        eq((await page.result(3)).body, value);
        const owned = await local();
        const params = { key: "pi.commands.keys" };
        owned.send(hold(1, PREF, params));
        await owned.bound(1);
        const saved = { version: 1, value: { "acme.open": { add: [{ key: "mod+k", args: value }] } } };
        owned.send(call(1, 1, 0, saved));
        const [state] = await owned.states();
        eq(state.members.get(0), [["r", saved]]);
        await owned.result(1);
        const fresh = await local();
        fresh.send(hold(1, PREF, params));
        eq((await fresh.bound(1)).members.get(0), saved);
      });
      await run("[#16330] routed Wire fields keep their compact varint and fixed-width layout", async () => {
        const session = "b5-wire-layout";
        seedSession(session);
        const [page, target] = await Promise.all([web(false), worker(session)]);
        const incarnation = Buffer.from("0192f5e27c3a7def8abc0123456789ab", "hex");
        page.send(wire(W.hello, v(6), incarnation, v(20)));
        const response = await page.frame(W.hello);
        eq(response.uint(), 6);
        eq(response.raw(16).length, 16);
        ok(response.uint() > 0);
        response.done();
        const id = 16_385;
        const fingerprint = Buffer.from("0123456789abcdef", "hex");
        const request = wire(W.hold, v(id), text("probe"), v(129), fingerprint, part({ session }),
          text("session"), text(JSON.stringify({ session })), v(0));
        page.send(request);
        const received = await target.frame(W.hold | 128);
        ok(received.uint() > 0);
        eq(received.raw(3), Buffer.of(0x81, 0x80, 0x01));
        eq(received.text(), "probe");
        eq(received.raw(2), Buffer.of(0x81, 0x01));
        eq(received.raw(8), fingerprint);
        eq(received.jsonPart(), { session });
        eq(received.text(), "session");
        eq(JSON.parse(received.text()), { session });
        eq(received.uint(), 11);
        eq(JSON.parse(received.text()), { kind: "person", person: "owner" });
        eq(received.raw(16), incarnation);
        eq(received.uint(), 64 * 1024 * 1024);
        received.done();
      });
      await run("[#17504] a worker route carries the daemon's session Hold and the worker's local Hold", async () => {
        const session = "b5-duplex-holds";
        seedSession(session);
        const [server, target] = await Promise.all([attach(await issueTicket()), worker(session)]);
        server.send(routed(1, session));
        const origin = await receivedHold(target, session, 1, "server");
        target.send(hold(1, PLACES));
        const localBinding = await target.bound(1);
        ok(Array.isArray(localBinding.members.get(0)));
        target.send(upstream(origin, snapshot(1, { places: localBinding.members.get(0) })));
        eq((await server.bound(1)).members.get(0), { places: localBinding.members.get(0) });
        await credit(target, origin);
        await target.ping();
      });
      await run("[#17510] a server-originated session Hold uses the server principal and link incarnation", async () => {
        const session = "b5-server-hold";
        seedSession(session);
        const [server, target] = await Promise.all([attach(await issueTicket()), worker(session)]);
        server.send(routed(1, session));
        const request = await target.frame(W.hold | 128);
        const origin = request.uint();
        ok(origin > 0);
        eq([request.uint(), request.text(), request.uint(), request.raw(8)], [1, "probe", 1, Buffer.alloc(8)]);
        eq(request.jsonPart(), { session });
        eq([request.text(), JSON.parse(request.text()), request.uint()], ["session", { session }, 11]);
        eq(JSON.parse(request.text()), { kind: "server" });
        eq(request.raw(16).toString("hex"), server.incarnation.replaceAll("-", ""));
        eq(request.uint(), 64 * 1024 * 1024);
        request.done();
        target.send(upstream(origin, snapshot(1, "server object")));
        eq((await server.bound(1)).members.get(0), "server object");
        await credit(target, origin);
      });
      await run("[#17516] trusted and untrusted downstream peers receive the worker's method grant", async () => {
        const session = "b5-route-trust";
        seedSession(session);
        const [page, server, target] = await Promise.all([web(), attach(await issueTicket()), worker(session)]);
        for (const [peer, kind] of [[page, "person"], [server, "server"]] as const) {
          peer.send(routed(1, session));
          const origin = await receivedHold(target, session, 1, kind);
          target.send(upstream(origin, wire(W.bound, v(1), v(1), v(2), v(0), v(2), v(1), v(0), part("live"), v(0))));
          const binding = await peer.bound(1);
          eq([binding.grants, binding.members.get(0)], [[0, 2], "live"]);
          await credit(target, origin);
          peer.send(call(1, 1, 2));
          await expectWire(target, upstream(origin, call(1, 1, 2)));
          target.send(upstream(origin, routedResult(1, kind)));
          eq((await peer.result(1)).body, kind);
        }
      });
      await run("[#15183] two downstream Holds of one key get separate upstream lifetimes", async () => {
        const session = "b5-shared-key";
        seedSession(session);
        const [a, b, target] = await Promise.all([web(), web(), worker(session)]);
        const aOrigin = await bindPeer(a, target, session, 1);
        const bOrigin = await bindPeer(b, target, session, 1);
        ok(aOrigin !== bOrigin);
        a.close();
        await expectWire(target, upstream(aOrigin, wire(14)));
        target.send(upstream(bOrigin, wire(W.state, v(1), stateEntry(1, "still bound"))));
        const [remaining] = await b.states();
        eq(remaining.members.get(0), [["r", "still bound"]]);
        await credit(target, bOrigin);
        b.close();
        await expectWire(target, upstream(bOrigin, wire(14)));
      });
      // Mega-Batch 6: worker traffic observed from a native Unix consumer.
      async function unixRoute(session: string) {
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        return { page, target, origin: await bindPeer(page, target, session), session };
      }
      const failureFrame = (id: number, cause: number, value: object, delay?: number) =>
        wire(W.failed, v(id), v(cause), text(JSON.stringify(value)), v(delay === undefined ? 0 : delay + 1));
      const pluginError = (code: string, message: string) => ({ kind: "plugin", code, message });
      const errorFrame = (id: number, value: object) => wire(W.error, v(id), text(JSON.stringify(value)));
      async function routedCall(page: Peer, target: Peer, origin: number, id: number, holdId = 1, method = 0) {
        const request = call(id, holdId, method);
        page.send(request);
        await expectWire(target, upstream(origin, request));
      }
      await run("[#16304] a routed ChordError retains its structured code, reason and message", async () => {
        const { page, target, origin } = await unixRoute("b6ChordError");
        await routedCall(page, target, origin, 129);
        const error = { kind: "chord", error: { code: "invalid", reason: "args", message: "bad" } };
        target.send(upstream(origin, errorFrame(129, error)));
        eq(await page.error(129), error);
        await page.ping();
      });
      await run("[#16305] a routed PluginError preserves optional details and leaves the link usable", async () => {
        const { page, target, origin } = await unixRoute("b6PluginError");
        const quota = { ...pluginError("quota", "too many notes"), details: { limit: 3 } };
        for (const [id, value] of [[1, quota], [2, pluginError("quota", "try later")]] as const) {
          await routedCall(page, target, origin, id);
          target.send(upstream(origin, errorFrame(id, value)));
          eq(await page.error(id), value);
        }
        await routedCall(page, target, origin, 3);
        target.send(upstream(origin, routedResult(3, "settled")));
        eq((await page.result(3)).body, "settled");
      });
      await run("[#17434] routed member failure stays in the State header and recovers on the same Hold", async () => {
        const { page, target, origin } = await unixRoute("b6MemberError");
        const error = pluginError("unavailable", "source unavailable");
        target.send(upstream(origin, wire(W.state, v(1), v(1), v(1), v(1), part([["r", "sibling"]]),
          v(4), v(0), text(JSON.stringify(error)))));
        const [failed] = await page.states();
        eq([failed.id, [...failed.members], failed.failures], [1, [[1, [["r", "sibling"]]]], [[0, error]]]);
        await credit(target, origin);
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(1, "healed"))));
        const [healed] = await page.states();
        eq([healed.id, [...healed.members], healed.failures], [1, [[0, [["r", "healed"]]]], []]);
        await credit(target, origin);
      });
      await run("[#17437] a Hold of a transiently failed provider receives the failure as its first outcome", async () => {
        const session = "b6Transient";
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        const error = pluginError("unavailable", "retrying");
        for (const id of [1, 2]) {
          page.send(routed(id, session));
          const origin = await receivedHold(target, session, id);
          const frame = failureFrame(id, 0, error, 40);
          target.send(upstream(origin, frame));
          await expectWire(page, frame);
        }
        await page.ping();
      });
      await run("[#17438] closing a Unix consumer releases its origin and a new consumer binds independently", async () => {
        const { page, target, origin, session } = await unixRoute("b6CloseOrigin");
        page.close();
        await within(page.ended, "bound Unix link close");
        await expectWire(target, upstream(origin, wire(14)));
        const next = await local();
        const replacement = await bindPeer(next, target, session);
        ok(replacement !== origin);
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(1, "old origin"))));
        await target.ping();
        await next.ping();
      });
      await run("[#17440] closing a Unix consumer with an unanswered Hold cleans up the pending origin", async () => {
        const session = "b6PendingOrigin";
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        page.send(routed(1, session));
        const pending = await receivedHold(target, session);
        page.close();
        await within(page.ended, "pending Unix link close");
        await expectWire(target, upstream(pending, wire(14)));
        const next = await local();
        const live = await bindPeer(next, target, session);
        ok(live !== pending);
        target.send(upstream(pending, snapshot(1, "obsolete")));
        await target.ping();
        await next.ping();
      });
      await run("[#17446] a waiting refusal can Retry on the same Hold and closes with its origin", async () => {
        const session = "b6RetryWaiting";
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        page.send(routed(1, session));
        const origin = await receivedHold(target, session);
        const failed = failureFrame(1, 2, pluginError("unavailable", "waiting for activation"));
        target.send(upstream(origin, failed));
        await expectWire(page, failed);
        const retry = wire(W.retry, v(1), v(4));
        page.send(retry);
        await expectWire(target, upstream(origin, retry));
        target.send(upstream(origin, wire(12, v(1))));
        await expectWire(page, wire(12, v(1)));
        target.send(upstream(origin, failed));
        await expectWire(page, failed);
        page.close();
        await expectWire(target, upstream(origin, wire(14)));
        await target.ping();
      });
      await run("[#17456] a dropped worker contract version refuses the held version until it is served again", async () => {
        const { page, target, origin } = await unixRoute("b6Version");
        const mismatch = failureFrame(1, 1, pluginError("contract_mismatch", "version retired"));
        target.send(upstream(origin, mismatch));
        await expectWire(page, mismatch);
        page.send(call(1, 1, 0));
        eq(await page.error(1), pluginError("contract_mismatch", "version retired"));
        await target.ping();
        target.send(upstream(origin, wire(12, v(1))));
        await expectWire(page, wire(12, v(1)));
        target.send(upstream(origin, snapshot(1, "version restored")));
        eq((await page.bound(1)).members.get(0), "version restored");
        await credit(target, origin);
        await routedCall(page, target, origin, 2);
        target.send(upstream(origin, routedResult(2, "restored call")));
        eq((await page.result(2)).body, "restored call");
      });
      await run("[#17463] the Unix consumer sees worker reload Loading and the successor Bound", async () => {
        const { page, target, origin, session } = await unixRoute("b6ReloadBound");
        const successor = await worker(session);
        target.close();
        await expectWire(page, wire(12, v(1)));
        const rebound = await readRoutedHold(successor, 1);
        eq(rebound, { origin, rebind: true, follows: undefined });
        successor.send(upstream(origin, snapshot(1, "successor")));
        eq((await page.bound(1)).members.get(0), "successor");
        await credit(successor, origin);
        await page.ping();
      });
      await run("[#17484] a Call crossing worker removal receives its unavailable cause", async () => {
        const { page, target, origin } = await unixRoute("b6RemovedCause");
        const error = pluginError("unavailable", "provider removed");
        const failed = failureFrame(1, 1, error);
        target.send(upstream(origin, failed));
        await expectWire(page, failed);
        page.send(call(9, 1, 0));
        eq(await page.error(9), error);
        await target.ping();
        await page.ping();
      });
      await run("[#17485] a Call crossing a version refusal receives contract_mismatch", async () => {
        const { page, target, origin } = await unixRoute("b6MismatchCause");
        const error = pluginError("contract_mismatch", "worker no longer serves v1");
        const failed = failureFrame(1, 1, error);
        target.send(upstream(origin, failed));
        await expectWire(page, failed);
        page.send(call(9, 1, 0));
        eq(await page.error(9), error);
        await target.ping();
        await page.ping();
      });
      await run("[#17507] an authenticated server and a Unix subscriber return their worker credits independently", async () => {
        const { page, target, origin, session } = await unixRoute("b6IndependentCredits");
        const server = await attach(await issueTicket());
        server.send(routed(1, session));
        const serverOrigin = await receivedHold(target, session, 1, "server");
        ok(serverOrigin !== origin);
        target.send(upstream(serverOrigin, snapshot(1, "server")));
        eq((await server.bound(1)).members.get(0), "server");
        await credit(target, serverOrigin);
        for (const dest of [origin, serverOrigin]) {
          target.send(upstream(dest, wire(W.state, v(1), stateEntry(1, dest))));
        }
        for (const [peer, dest] of [[server, serverOrigin], [page, origin]] as const) {
          const frame = await peer.frame(W.state);
          eq(frame.list(() => decodeState(frame).members.get(0)), [[["r", dest]]]);
          frame.done();
          peer.send(wire(W.ack));
          await credit(target, dest);
        }
      });
      await run("[#17658] Unix receives routed answers as opaque parts even when it cannot decode them", async () => {
        const { page, target, origin } = await unixRoute("b6OpaqueAnswer");
        await routedCall(page, target, origin, 134);
        const response = wire(W.result, v(134), v(1), rawPart("{"));
        target.send(upstream(origin, response));
        await expectWire(page, response);
        await routedCall(page, target, origin, 135);
        target.send(upstream(origin, routedResult(135, "valid")));
        eq((await page.result(135)).body, "valid");
      });
      await run("[#17659] ordered worker replies preserve deflation through the native Unix relay", async () => {
        const { page, target, origin } = await unixRoute("b6DeflatedOrder");
        for (const [id, compressed] of [[1, true], [2, false], [3, true]] as const) {
          const frame = wire(W.state, v(1), v(1), v(1), v(0), part([["r", { id }]], compressed), v(0));
          target.send(upstream(origin, frame));
        }
        for (const [id, compressed] of [[1, 1], [2, 0], [3, 1]]) {
          const [state] = await page.states();
          eq([state.id, state.compressed, state.members.get(0)], [1, compressed, [["r", { id }]]]);
          await credit(target, origin);
        }
        await page.ping();
      });
      await run("[#17661] a Unix event Ack spanning two workers returns each credit to its sender", async () => {
        const { page, target, origin } = await unixRoute("b6EventsA");
        const session = "b6EventsB";
        seedSession(session);
        const sibling = await worker(session);
        eq(await bindPeer(page, sibling, session, 2), origin);
        for (const [sender, id, stamp] of [[target, 1, 127], [sibling, 2, 128], [target, 1, 129]] as const) {
          const event = wire(W.event, v(1), v(id), v(0), v(stamp), part({ id, stamp }));
          sender.send(upstream(origin, event));
          await expectWire(page, event);
        }
        for (const sender of [target, sibling]) await sender.ping();
        page.send(eventAck(3));
        await expectWire(target, upstream(origin, eventAck(2)));
        await expectWire(sibling, upstream(origin, eventAck(1)));
        await page.ping();
      });
      await run("[#17675] retirement crosses the Unix link with member ops and on its own", async () => {
        const { page, target, origin } = await unixRoute("b6RetiredMember");
        for (const withOps of [true, false]) {
          const value = withOps ? wire(1, v(0), part([["r", "changed"]])) : v(0);
          const response = wire(W.state, v(1), v(1), value, v(1), v(1), v(0));
          target.send(upstream(origin, response));
          const [state] = await page.states();
          eq([state.id, state.retired, [...state.members]], [1, [0], withOps ? [[0, [["r", "changed"]]]] : []]);
          await credit(target, origin);
        }
      });
      await run("[#17699] retrying a broken routed Hold keeps its ID and sends only Retry", async () => {
        const { page, target, origin } = await unixRoute("b6RetryBroken");
        const frame = failureFrame(1, 1, pluginError("unavailable", "broken"));
        target.send(upstream(origin, frame));
        await expectWire(page, frame);
        page.send(wire(W.retry, v(1), v(16)));
        await expectWire(target, upstream(origin, wire(W.retry, v(1), v(16))));
        await target.ping();
        target.send(upstream(origin, snapshot(1, "recovered")));
        eq((await page.bound(1)).members.get(0), "recovered");
        await credit(target, origin);
      });
      await run("[#17627] Unix receives followed rows in the first Bound of each routed Hold with no Ack", async () => {
        const session = "b6FirstBounds";
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        for (const id of [10, 11, 12]) {
          const plain = routed(id, session);
          page.send(Buffer.concat([plain.subarray(0, -1), wire(16, v(1), v(0), v(id))]));
          const { origin, rebind, follows } = await readRoutedHold(target, id);
          eq([rebind, follows], [false, { members: [0], n: id }]);
          const rows = { rows: [{ name: `Page ${id}` }], moreAfter: false };
          target.send(upstream(origin, wire(W.bound, v(1), v(id), v(0), v(1), v(0), part(rows), v(1), v(id))));
          const bound = await unackedBound(page, id);
          eq([bound.follows, bound.members.get(0)], [id, rows]);
        }
        await target.ping();
        await page.ping();
      });
      async function unixBackpressure(session: string) {
        const route = await unixRoute(session);
        const writer = await unixPlaces();
        route.page.send(hold(10, PLACES));
        await unackedBound(route.page, 10);
        route.page.send(hold(11, ["threads", 1, PLACES[2]]));
        await unackedBound(route.page, 11);
        return { ...route, writer };
      }
      await run("[#17628] a first worker Bound flushes older local State before its own snapshot", async () => {
        const { page, target, origin, writer, session } = await unixBackpressure("b6WaitingState");
        const row = await putPlace(writer, "b6-waiting-state", "Queued");
        await page.ping();
        page.send(routed(2, session));
        eq(await receivedHold(target, session, 2), origin);
        target.send(upstream(origin, snapshot(2, "worker bound")));
        eq((await unackedState(page)).map(state => [state.id, state.members.get(0)]), [[10, [["r", row]]]]);
        eq((await unackedBound(page, 2)).members.get(0), "worker bound");
        for (let n = 0; n < 3; n++) page.send(wire(W.ack));
        await page.ping();
        await target.ping();
        page.send(wire(W.ack));
        await credit(target, origin);
      });
      await run("[#17565] surplus Unix Acks do not bank credits against later States", async () => {
        const { page } = await unixRoute("b6NoBankedCredit");
        const writer = await unixPlaces();
        for (let n = 0; n < 3; n++) page.send(wire(W.ack));
        page.send(hold(10, PLACES));
        await unackedBound(page, 10);
        page.send(hold(11, ["threads", 1, PLACES[2]]));
        await unackedBound(page, 11);
        const row = await putPlace(writer, "b6-no-banked-credit", "Waiting");
        await page.ping();
        page.send(wire(W.ack));
        eq((await unackedState(page)).map(state => [state.id, state.members.get(0)]), [[10, [["r", row]]]]);
        await page.ping();
      });
      await run("[#17570] the initial Bound and the State it forces both consume credit", async () => {
        const { page, writer } = await unixBackpressure("b6BoundCredit");
        const waiting = await putPlace(writer, "b6-bound-waiting", "Waiting");
        await page.ping();
        page.send(hold(12, ["threads", 1, PLACES[2]]));
        eq((await unackedState(page)).map(state => [state.id, state.members.get(0)]), [[10, [["r", waiting]]]]);
        await unackedBound(page, 12);
        const next = await putPlace(writer, "b6-bound-next", "Next");
        for (let n = 0; n < 2; n++) {
          page.send(wire(W.ack));
          await page.ping();
        }
        page.send(wire(W.ack));
        eq((await unackedState(page)).map(state => [state.id, state.members.get(0)]), [[10, [["r", next]]]]);
        await page.ping();
      });
      await run("[#17626] backpressure folds five real commits into a State carrying both Holds", async () => {
        const { page } = await unixRoute("b6AtomicFold");
        const writer = await unixPlaces();
        for (const id of [10, 11]) {
          page.send(hold(id, PLACES));
          await unackedBound(page, id);
        }
        let latest: PlaceRow | undefined;
        for (let n = 1; n <= 5; n++) latest = await putPlace(writer, `b6-fold-${n}`, `Commit ${n}`, n);
        await page.ping();
        page.send(wire(W.ack));
        const state = await unackedState(page);
        eq(state.map(entry => [entry.id, entry.members.get(0)]), [[10, [["r", latest]]], [11, [["r", latest]]]]);
        await page.ping();
      });
      await run("[#17457] an unavailable routed type rebinds on the same ID once the worker serves it again", async () => {
        const { page, target, origin } = await unixRoute("b6ReturnType");
        const unavailable = failureFrame(1, 1, pluginError("unavailable", "not served"));
        target.send(upstream(origin, unavailable));
        await expectWire(page, unavailable);
        target.send(upstream(origin, wire(12, v(1))));
        await expectWire(page, wire(12, v(1)));
        target.send(upstream(origin, snapshot(1, { served: true })));
        eq((await page.bound(1)).members.get(0), { served: true });
        await credit(target, origin);
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(1, { served: true, value: 42 }))));
        eq((await page.states())[0].members.get(0), [["r", { served: true, value: 42 }]]);
        await credit(target, origin);
      });
      await run("[#17392] a segmented Call and its Result preserve each binary segment over Unix", async () => {
        const { page, target, origin } = await unixRoute("b6Segments");
        const head = Buffer.of(0, 255, 10, 0);
        const tail = Buffer.from(Array.from({ length: 130 }, (_, i) => i));
        const payload = wire(3, part({ head: { $bytes: 0 }, tail: { $bytes: 1 } }),
          v(2), v(head.length), v(tail.length), head, tail);
        const request = wire(W.call, v(290), v(1), v(0), payload);
        page.send(request);
        await expectWire(target, upstream(origin, request));
        target.send(upstream(origin, wire(W.result, v(290), payload)));
        const result = await page.frame(W.result);
        eq([result.uint(), result.uint(), result.jsonPart()], [290, 3, { head: { $bytes: 0 }, tail: { $bytes: 1 } }]);
        eq(result.list(() => result.uint()), [head.length, tail.length]);
        eq(result.raw(head.length), head);
        eq(result.raw(tail.length), tail);
        result.done();
        await page.ping();
      });
      await run("[#17403] a mixed multi-hold State reports its failure and both updates in one frame", async () => {
        const { page, target, origin, session } = await unixRoute("b6MultiHold");
        eq(await bindPeer(page, target, session, 2), origin);
        const failed = pluginError("unavailable", "member source");
        const state = wire(W.state, v(2),
          v(1), v(1), v(0), part([["r", "first value"]]), v(4), v(1), text(JSON.stringify(failed)),
          stateEntry(2, "second value"));
        target.send(upstream(origin, state));
        const entries = await page.states();
        eq(entries.map(entry => [entry.id, [...entry.members], entry.failures]),
          [[1, [[0, [["r", "first value"]]]], [[1, failed]]], [2, [[0, [["r", "second value"]]]], []]]);
        await credit(target, origin);
        await page.ping();
      });
      await run("[#17571] a first Bound cannot show a commit ahead of the waiting State of an older Hold", async () => {
        const { page, writer } = await unixBackpressure("b6SnapshotFence");
        const row = await putPlace(writer, "b6-snapshot-fence", "Committed");
        await page.ping();
        page.send(hold(12, PLACES));
        eq((await unackedState(page)).map(state => [state.id, state.members.get(0)]), [[10, [["r", row]]]]);
        const snapshot = (await unackedBound(page, 12)).members.get(0) as PlaceRow[];
        eq(snapshot.filter(place => place.id === row.id), [row]);
        await page.ping();
      });
      // Mega-Batch 7: the Unix side of relay lifecycle, credits and Wire parts.
      await run("[#16369] routed contract strings use minimal byte-length prefixes", async () => {
        const { page, target, origin, session } = await unixRoute("b7MinimalStrings");
        const address = JSON.stringify({ session });
        const names = ["x".repeat(127), "x".repeat(128), "é".repeat(64), "界".repeat(85)];
        for (const [index, name] of names.entries()) {
          const id = index + 2;
          // Send an address that actually routes to the registered worker.
          page.send(wire(W.hold, v(id), text(name), v(1), Buffer.alloc(8), part({ session }),
            text("session"), text(address), v(0)));
          const frame = await target.frame(W.hold | 128);
          eq([frame.uint(), frame.uint()], [origin, id]);
          const encodedName = Buffer.from(name);
          const prefix = v(encodedName.length);
          eq(frame.raw(prefix.length), prefix);
          eq(frame.raw(encodedName.length), encodedName);
          target.send(upstream(origin, snapshot(id, name)));
          eq((await page.bound(id)).members.get(0), name);
          await credit(target, origin);
        }
      });
      await run("[#16396] a Unix Call opens a UTF-8 JSON part at its native provider", async () => {
        const peer = await local();
        peer.send(hold(1, PLACES));
        await peer.bound(1);
        const name = "café ☕ 日本語";
        peer.send(wire(W.call, v(2), v(1), v(1), v(1),
          rawPart(' { "id": "b7-utf8", "name": "' + name + '" } ')));
        const [state] = await peer.states();
        const { body } = await peer.result(2);
        eq((body as { name: string }).name, name);
        eq(state.members.get(0), [["r", body]]);
      });
      await run("[#17454] a recovered routed member returns a root replacement without its old failure", async () => {
        const { page, target, origin } = await unixRoute("b7RecoveredMember");
        const error = pluginError("unavailable", "source paused");
        target.send(upstream(origin, wire(W.state, v(1), v(1), v(0), v(4), v(0), text(JSON.stringify(error)))));
        const [failed] = await page.states();
        eq([failed.failures, [...failed.members]], [[[0, error]], []]);
        await credit(target, origin);
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(1, "ready"))));
        const [state] = await page.states();
        eq([state.failures, [...state.members]], [[], [[0, [["r", "ready"]]]]]);
        await credit(target, origin);
      });
      await run("[#17557] releasing an unanswered routed Hold prevents its late Bound from resurrecting it", async () => {
        const session = "b7ReleasePending";
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        page.send(routed(1, session));
        const origin = await receivedHold(target, session);
        const release = wire(W.release, v(1));
        page.send(release);
        await expectWire(target, upstream(origin, release));
        // packages/chord/test/remote/relay.test.ts:1116-1126, src/remote/provider.ts:550-558
        await expectWire(target, upstream(origin, wire(14)));
        target.send(upstream(origin, snapshot(1, "discarded")));
        await target.ping();
        await page.ping();
        ok(await bindPeer(page, target, session) !== origin);
      });
      await run("[#17564] a third unacknowledged local State waits and folds to the newest value", async () => {
        const { page } = await unixRoute("b7ProviderWindow");
        const writer = await unixPlaces();
        page.send(hold(10, PLACES));
        await unackedBound(page, 10);
        const row = await putPlace(writer, "b7-provider-window-1", "First");
        eq((await unackedState(page))[0].members.get(0), [["r", row]]);
        await putPlace(writer, "b7-provider-window-2", "Second", 2);
        const latest = await putPlace(writer, "b7-provider-window-3", "Third", 3);
        await page.ping();
        page.send(wire(W.ack));
        eq((await page.states())[0].members.get(0), [["r", latest]]);
        await page.ping();
      });
      await run("[#17567] five native Holds receive first Bounds without acknowledgements", async () => {
        const page = await local();
        for (const id of [1, 2, 127, 128, 129]) {
          page.send(hold(id, PLACES));
          const bound = await unackedBound(page, id);
          ok(Array.isArray(bound.members.get(0)));
        }
        for (let i = 0; i < 5; i++) page.send(wire(W.ack));
        await page.ping();
      });
      await run("[#17584] a stalled Unix watcher does not use a second origin's State credits", async () => {
        const { page: stalled } = await unixRoute("b7StalledOrigin");
        const [live, writer] = await Promise.all([local(), unixPlaces()]);
        for (const peer of [stalled, live]) peer.send(hold(10, PLACES));
        await unackedBound(stalled, 10);
        await live.bound(10);
        let newest: PlaceRow | undefined;
        for (let i = 0; i < 5; i++) {
          newest = await putPlace(writer, "b7-window-" + i, "Change " + i, i + 1);
          eq((await live.states())[0].members.get(0), [["r", newest]]);
          if (i === 0) eq((await unackedState(stalled))[0].members.get(0), [["r", newest]]);
        }
        await stalled.ping();
        stalled.send(wire(W.ack));
        eq((await stalled.states())[0].members.get(0), [["r", newest]]);
      });
      await run("[#17614] event credits remain separate from State credits on the Unix relay", async () => {
        const { page, target, origin } = await unixRoute("b7SplitCredits");
        page.send(hold(10, PLACES));
        await unackedBound(page, 10);
        page.send(hold(11, PLACES));
        await unackedBound(page, 11);
        const writer = await unixPlaces();
        const row = await putPlace(writer, "b7-split-credit", "Parked state");
        target.send(upstream(origin, eventsFrame([1, 33])));
        await expectEvents(page, [[1, 33]]);
        page.send(eventAck(1));
        await expectWire(target, upstream(origin, eventAck(1)));
        await page.ping();
        page.send(wire(W.ack));
        eq((await page.states())[0].members.get(0), [["r", row]]);
      });
      await run("[#17657] the Unix relay leaves raw-deflated Call and Result parts byte-for-byte intact", async () => {
        const { page, target, origin } = await unixRoute("b7RawDeflate");
        const request = call(1, 1, 0, { text: "μ".repeat(9000) }, true);
        page.send(request);
        await expectWire(target, upstream(origin, request));
        const result = wire(W.result, v(1), v(1), rawPart(' { "unicode": "μ" } ', true));
        target.send(upstream(origin, result));
        await expectWire(page, result);
        await page.ping();
      });
      await run("[#17696] Calls from a disconnected Unix peer never reach its replacement connection", async () => {
        const { page, target, origin, session } = await unixRoute("b7DisconnectedCall");
        await routedCall(page, target, origin, 40);
        page.close();
        await expectWire(target, upstream(origin, wire(14)));
        const fresh = await local();
        const next = await bindPeer(fresh, target, session);
        ok(next !== origin);
        await routedCall(fresh, target, next, 40);
        target.send(upstream(origin, routedResult(40, "from the closed peer")));
        await target.ping();
        await fresh.ping();
        target.send(upstream(next, routedResult(40, "from the fresh peer")));
        eq((await fresh.result(40)).body, "from the fresh peer");
      });

      await run("[#17563] a Hold for an admitted session with no worker waits for a route", async () => {
        const session = "b7NoWorker";
        seedSession(session);
        const page = await local();
        page.send(routed(1, session));
        await failedHold(page, 1, 2, "no_route");
        const target = await worker(session);
        const origin = await bindPeer(page, target, session, 2);
        ok(origin > 0);
      });
      await run("[#17415] the Unix relay drops an opaque deflated answer after its Call's Hold is released", async () => {
        const { page, target, origin, session } = await unixRoute("b7DroppedPart");
        await routedCall(page, target, origin, 23);
        const release = wire(W.release, v(1));
        page.send(release);
        await expectWire(target, upstream(origin, release));
        // packages/chord/src/remote/provider.ts:269-275,550-558
        await expectWire(target, upstream(origin, wire(14)));
        target.send(upstream(origin, wire(W.result, v(23), v(1), v(3), Buffer.of(255))));
        await target.ping();
        await page.ping();
        ok(await bindPeer(page, target, session, 2) !== origin);
      });

      // Batch 8: Unix relay outcomes from the Chord remote suites.
      await run("[#17436] a first Bound reports a member already failed before the Hold", async () => {
        const session = "b8BoundFailure";
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        page.send(routed(1, session));
        const origin = await receivedHold(target, session);
        const failure = pluginError("unavailable", "source failed");
        const frame = wire(W.bound, v(1), v(1), v(1), v(0), v(1),
          v(1), part("healthy"), v(2), v(0), text(JSON.stringify(failure)));
        target.send(upstream(origin, frame));
        const bound = await page.bound(1);
        eq([bound.grants, [...bound.members], bound.failures], [[0], [[1, "healthy"]], [[0, failure]]]);
        await credit(target, origin);
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(1, "healed"))));
        const [healed] = await page.states();
        eq([healed.id, healed.failures, healed.members.get(0)], [1, [], [["r", "healed"]]]);
        await credit(target, origin);
      });
      await run("[#17469] a routed rebind carries the new member failure and can heal on that binding", async () => {
        const { page, target, origin } = await unixRoute("b8RebindFailure");
        const failure = pluginError("unavailable", "successor source failed");
        target.send(upstream(origin, wire(12, v(1))));
        await expectWire(page, wire(12, v(1)));
        target.send(upstream(origin,
          wire(W.bound, v(1), v(1), v(0), v(0), v(2), v(0), text(JSON.stringify(failure)))));
        const rebound = await page.bound(1);
        eq([...rebound.members], []);
        eq(rebound.failures, [[0, failure]]);
        await credit(target, origin);
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(1, "healed"))));
        const [state] = await page.states();
        eq([state.id, state.failures, [...state.members]], [1, [], [[0, [["r", "healed"]]]]]);
        await credit(target, origin);
      });
      await run("[#17588] first Bounds can carry constants, member failures and an empty grant together", async () => {
        const session = "b8MixedBound";
        seedSession(session);
        const [page, target] = await Promise.all([local(), worker(session)]);
        page.send(routed(1, session));
        page.send(routed(2, session));
        const origin = await receivedHold(target, session, 1);
        eq(await receivedHold(target, session, 2), origin);
        const failure = pluginError("unavailable", "watched member failed");
        const frame = wire(W.bound, v(2),
          v(1), v(1), v(0), v(1), v(0), part("constant"), v(2), v(1), text(JSON.stringify(failure)),
          v(2), v(0), v(0), v(0));
        target.send(upstream(origin, frame));
        const reader = await page.frame(W.bound);
        const [first, second] = reader.list(() => decodeBound(reader));
        reader.done();
        eq([first.id, first.grants, [...first.members], first.failures], [1, [0], [[0, "constant"]], [[1, failure]]]);
        eq([second.id, second.grants, [...second.members], second.failures], [2, [], [], []]);
        page.send(wire(W.ack));
        await credit(target, origin);
      });
      await run("[#17486] a forwarded Call survives the worker's Loading and receives the result after rebind", async () => {
        const { page, target, origin } = await unixRoute("b8WorkerReloadCall");
        await routedCall(page, target, origin, 4);
        const loading = wire(12, v(1));
        target.send(upstream(origin, loading));
        await expectWire(page, loading);
        target.send(upstream(origin, snapshot(1, "successor")));
        eq((await page.bound(1)).members.get(0), "successor");
        await credit(target, origin);
        target.send(upstream(origin, routedResult(4, 2)));
        eq((await page.result(4)).body, 2);
      });
      await run("[#17487] dropping a Unix consumer during Loading ends its pending worker origin", async () => {
        const { page, target, origin, session } = await unixRoute("b8ClosedDuringReload");
        await routedCall(page, target, origin, 8);
        target.send(upstream(origin, wire(12, v(1))));
        await expectWire(page, wire(12, v(1)));
        page.close();
        await within(page.ended, "consumer closed during Loading");
        await expectWire(target, upstream(origin, wire(14)));
        const next = await local();
        const current = await bindPeer(next, target, session);
        ok(current !== origin);
        target.send(upstream(origin, routedResult(8, "discarded")));
        await target.ping();
        await next.ping();
      });
      await run("[#17547] aborting a forwarded Call drops its late Result and preserves the binding", async () => {
        const { page, target, origin } = await unixRoute("b8LateCancelledResult");
        await routedCall(page, target, origin, 12);
        page.send(wire(W.abort, v(12)));
        await expectWire(target, upstream(origin, wire(W.abort, v(12))));
        target.send(upstream(origin, routedResult(12, "cancelled")));
        await target.ping();
        await routedCall(page, target, origin, 13);
        target.send(upstream(origin, routedResult(13, "live")));
        eq((await page.result(13)).body, "live");
      });
      await run("[#17579] a native Call sends waiting State from both Holds before its Result", async () => {
        const { page } = await unixRoute("b8WindowAnswer");
        const writer = await unixPlaces();
        for (const id of [10, 11]) {
          page.send(hold(id, PLACES));
          await unackedBound(page, id);
        }
        const row = await putPlace(writer, "b8-window-answer", "Both watchers");
        await page.ping();
        page.send(call(1, 10, 0, { method: "places.get", id: row.id }));
        const waiting = await unackedState(page);
        eq(waiting.map(state => [state.id, state.members.get(0)]), [[10, [["r", row]]], [11, [["r", row]]]]);
        eq((await page.result(1)).body, row);
        for (let i = 0; i < 3; i++) page.send(wire(W.ack));
        await page.ping();
      });
      // Chord remote/relay.test.ts: open workers with their advertised Call credit.
      async function windowRoute(session: string, calls = 2) {
        seedSession(session);
        const [page, target] = await Promise.all([local(), issueTicket(session).then(ticket => attach(ticket, calls))]);
        return { page, target, origin: await bindPeer(page, target, session), session };
      }
      async function sendWindowCalls(page: Peer, target: Peer, origin: number, count: number) {
        for (let id = 0; id < count; id++) page.send(call(id, 1, 0));
        await page.ping();
        for (const id of [0, 1]) await expectWire(target, upstream(origin, call(id, 1, 0)));
        await target.ping();
      }
      await run("[#17634] the relay drains Calls in order as a Result and Error free worker credit", async () => {
        const { page, target, origin } = await windowRoute("b8ResultCredit");
        await sendWindowCalls(page, target, origin, 5);
        target.send(upstream(origin, routedResult(0, "done")));
        eq((await page.result(0)).body, "done");
        await expectWire(target, upstream(origin, call(2, 1, 0)));
        const error = pluginError("unavailable", "worker declined");
        target.send(upstream(origin, errorFrame(1, error)));
        eq(await page.error(1), error);
        await expectWire(target, upstream(origin, call(3, 1, 0)));
        await target.ping();
        target.send(upstream(origin, routedResult(2, "next")));
        eq((await page.result(2)).body, "next");
        await expectWire(target, upstream(origin, call(4, 1, 0)));
      });
      await run("[#17636] Abort removes a waiting Call and a forwarded Call frees its slot", async () => {
        const { page, target, origin } = await windowRoute("b8CancelCredit");
        await sendWindowCalls(page, target, origin, 4);
        page.send(wire(W.abort, v(2)));
        page.send(wire(W.abort, v(0)));
        await expectWire(target, upstream(origin, wire(W.abort, v(0))));
        await expectWire(target, upstream(origin, call(3, 1, 0)));
        await target.ping();
        target.send(upstream(origin, routedResult(3, "survived")));
        eq((await page.result(3)).body, "survived");
      });
      await run("[#17638] a disconnected Unix consumer has no queued Calls sent and sends one Closed upstream", async () => {
        const { page, target, origin } = await windowRoute("b8ClosedCredit");
        await sendWindowCalls(page, target, origin, 3);
        page.close();
        await expectWire(target, upstream(origin, wire(14)));
        await target.ping();
      });
      // Mega-Batch 9: remote/relay.test.ts through the Unix worker route.
      await run("[#17649] the relay forwards Gone and forgets the worker route for that Hold", async () => {
        const { page, target, origin, session } = await unixRoute("b9Gone");
        const error = { kind: "chord", error: { code: "unavailable", message: "revoked" } };
        const gone = wire(W.gone, v(1), text(JSON.stringify(error)));
        target.send(upstream(origin, gone));
        await expectWire(page, gone);
        page.send(call(9, 1, 0));
        await page.ping();
        await target.ping();
        eq(await bindPeer(page, target, session), origin);
        await routedCall(page, target, origin, 10);
        target.send(upstream(origin, routedResult(10, "fresh route")));
        eq((await page.result(10)).body, "fresh route");
      });
      await run("[#17550] reusing an in-flight routed Call ID closes the sending Unix connection", async () => {
        const { page, target, origin } = await unixRoute("b9DuplicateCall");
        await routedCall(page, target, origin, 12);
        page.send(call(12, 1, 0));
        await within(page.ended, "duplicate live Call rejection");
        await expectWire(target, upstream(origin, wire(14)));
        await target.ping();
      });
      await run("[#17540] the Unix owner's Workspace Hold has the owner grant and initial snapshot", async () => {
        const localOwner = await local();
        const browserOwner = await web();
        const request = hold(1, WORKSPACE, { workspace: "home" }, [1]);
        for (const peer of [localOwner, browserOwner]) peer.send(request);
        const [native, browser] = await Promise.all([localOwner.bound(1), browserOwner.bound(1)]);
        eq(native.members, browser.members);
        eq(native.grants, browser.grants);
        ok(native.grants.includes(1) && native.grants.includes(6));
        eq(native.failures, []);
        eq(native.follows, 1);
      });

    } finally {
      relayDb.close();
    }
    await run("[#16279] a second Unix Hello closes the link before a pipelined Hold", async () => {
      const [bad, good] = await Promise.all([local(), local()]);
      bad.write(Buffer.concat([ipc(IPC.wire, hello()), ipc(IPC.wire, hold(300, PLACES))]));
      await within(bad.ended, "second Unix Hello");
      await rejects(bad.inbox.read(), /connection closed/);
      good.send(hold(300, PLACES));
      await good.bound(300);
    });
    await run("[#16281] protocol 3 is refused on trusted Unix and untrusted WebSocket links", async () => {
      const [trusted, untrusted] = await Promise.all([local(false), web(false)]);
      trusted.send(hello(3));
      untrusted.send(hello(3));
      const [, code] = await within(Promise.all([trusted.ended, untrusted.ended]), "protocol 3 rejection");
      eq(code, 1002);
      await (await web()).ping();
    });
    await run("concurrent Unix and WebSocket Ping bursts each receive one Pong per Ping", async () => {
      const [a, b] = await Promise.all([local(), web()]);
      await Promise.all([a, b].map(async peer => {
        for (let i = 0; i < 8; i++) peer.send(wire(W.ping));
        for (let i = 0; i < 8; i++) (await peer.frame(W.pong)).done();
        peer.send(hold(1, PLACES));
        await peer.bound(1);
      }));
    });
    await run("[#16323] invalid frame boundaries close the link after an earlier valid frame", async () => {
      for (const frame of [Buffer.alloc(0), Buffer.of(31), wire(W.ping, v(0))]) {
        const peer = await web();
        await peer.ping();
        peer.send(frame);
        eq(await within(peer.ended, "invalid frame boundary"), 1002);
      }
      await (await web()).ping();
    });
    await run("[#16352] a Hold containing invalid UTF-8 in a required string closes only that link", async () => {
      const [bad, good] = await Promise.all([web(), web()]);
      bad.send(wire(W.hold, v(1), v(2), Buffer.of(0xc3, 0x28), v(1), Buffer.alloc(8),
        part({}), text("local"), text("{}"), v(0)));
      eq(await within(bad.ended, "invalid contract UTF-8"), 1002);
      good.send(hold(1, PLACES));
      await good.bound(1);
    });
    async function runCommand(args: string[]) {
      const child = Bun.spawn([resolve(bin!), ...args], { env, stdout: "pipe", stderr: "pipe" });
      try {
        const [code, stdout, stderr] = await within(Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]), `ribod ${args[0]}`);
        return { code, stdout, stderr };
      } finally {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            try {
              await within(child.exited, "command SIGTERM", 2_000);
            } catch {
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            }
          }
        } finally {
          await child.exited;
        }
      }
    }
    await run("[#8031] ribod refuses unrecognized commands and flags without interrupting its live instance", async () => {
      for (const args of [["bogus"], ["status", "--port", "1"], ["status", "--json"]]) {
        const { code, stdout, stderr } = await runCommand(args);
        eq(code, 2, stdout + stderr);
      }
      await (await local()).ping();
    });
    await run("[#8044] a second server cannot claim the first daemon's data directory", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      const { code, stdout, stderr } = await runCommand([
        "start", "--dir", dirs.data, "--home", dirs.home, "--port", "0",
      ]);
      eq(code, 1, stdout + stderr);
      ok((stdout + stderr).includes("server.sock"), stdout + stderr);
      await peer.ping();
      await (await local()).ping();
    });
    // Batch 4 checks the Chord binary link through the daemon's Unix provider.
    await run("[#16280] the next protocol version is refused during Hello", async () => {
      await rejectedUnixFrame(hello(7), false);
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
    });
    await run("[#16282] an unknown Error tag closes a greeted link", async () => {
      await rejectedUnixFrame(wire(W.error, v(1), text('{"kind":"nope"}')));
      await (await local()).ping();
    });
    await run("[#16324] link-local Ping, zero-origin Ack and originless Closed are refused", async () => {
      for (const frame of [wire(W.ping | 128, v(1)), wire(W.ack | 128, v(0)), wire(14)]) {
        await rejectedUnixFrame(frame);
      }
      await (await local()).ping();
    });
    await run("[#16327] the Hold type and address kind each allow 256 code points", async () => {
      const type = "字".repeat(256);
      const kind = "界".repeat(256);
      const accepted = await local();
      accepted.send(hold(1, [type, 1, PLACES[2]], {}, undefined, kind));
      await accepted.bound(1);
      await accepted.ping();
      await rejectedUnixFrame(hold(1, [type + "字", 1, PLACES[2]], {}, undefined, kind));
      await rejectedUnixFrame(hold(1, [type, 1, PLACES[2]], {}, undefined, kind + "界"));
    });
    await run("[#16335] unsafe Wire integers and string lengths past the frame are refused", async () => {
      await rejectedUnixFrame(wire(W.release, Buffer.alloc(8, 0xff), Buffer.of(0x7f)));
      await rejectedUnixFrame(wire(W.hold, v(0), v(9), Buffer.of(0x61)));
    });
    await run("[#16336] a State count cannot take more than eight varint bytes", async () => {
      await rejectedUnixFrame(wire(W.state, Buffer.alloc(150, 0x80), v(0)));
    });
    await run("[#16339] a reserved Hold flag closes the link after a normal Hold binds", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      const valid = hold(2, PLACES);
      peer.send(Buffer.concat([valid.subarray(0, -1), v(64)]));
      await within(peer.ended, "unknown Hold flag");
      await rejects(peer.inbox.read(), /connection closed/);
    });
    await run("[#16377] native result parts above 16 KiB use raw DEFLATE", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      for (const [id, size, compressed] of [[1, 5_400, 0], [2, 16_385, 1]]) {
        const name = "x";
        const directory = "/" + "x".repeat(size - 100);
        peer.send(call(id, 1, 1, { id: `b8c${id}`, name, directory }));
        await peer.states();
        const reply = await peer.frame(W.result);
        eq([reply.uint(), reply.uint()], [id, 1]);
        const start = reply.offset;
        const tag = reply.uint();
        eq(tag % 2, compressed);
        if (compressed) ok(Math.floor(tag / 2) < 200);
        reply.offset = start;
        const body = reply.jsonPart() as { name: string; directory: string };
        eq(body.name, name);
        eq(body.directory, directory);
        reply.done();
      }
    });
    await run("[#16378] native result compression measures UTF-8 bytes", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      for (const [id, char, compressed] of [[1, "x", 0], [2, "界", 1]] as const) {
        const name = char.repeat(100);
        const directory = paddedDirectory(char, 6_000);
        peer.send(call(id, 1, 1, { id: `batch4-utf8-${id}`, name, directory }));
        await peer.states();
        const result = await peer.result(id);
        eq(result.compressed, compressed);
        eq((result.body as { name: string }).name, name);
        eq((result.body as { directory: string }).directory, directory);
      }
    });
    await run("[#16381] the provider opens a raw-deflated argument within the decoded limit", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      const name = "Deflated arguments";
      const directory = paddedDirectory("x", 99_000);
      const request = call(1, 1, 1, { id: "batch4-inflated", name, directory }, true);
      ok(request.length < 1_000);
      peer.send(request);
      const [state] = await peer.states();
      const { body } = await peer.result(1);
      eq((body as { name: string }).name, name);
      eq((body as { directory: string }).directory, directory);
      eq(state.members.get(0), [["r", body]]);
    });
    await run("[#16385] a corrupt raw DEFLATE argument is a protocol error", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      peer.send(wire(W.call, v(1), v(1), v(0), v(1), v(7), Buffer.of(255, 255, 255)));
      await within(peer.ended, "corrupt raw DEFLATE");
      await rejects(peer.inbox.read(), /connection closed/);
      await (await local()).ping();
    });
    await run("[#16397] owned parts reject both invalid JSON and invalid UTF-8", async () => {
      for (const args of [rawPart("{"), wire(6, Buffer.of(0x22, 0xff, 0x22))]) {
        const peer = await local();
        peer.send(hold(1, PLACES));
        await peer.bound(1);
        peer.send(wire(W.call, v(1), v(1), v(0), v(1), args));
        await within(peer.ended, "invalid owned part");
        await rejects(peer.inbox.read(), /connection closed/);
      }
    });
    await run("[#17551] an undecodable binary message closes a bound provider link", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      peer.send(Buffer.of(0xff, 0xff));
      await within(peer.ended, "undecodable message on bound link");
      await rejects(peer.inbox.read(), /connection closed/);
    });
    await run("[#17555] each observer gets one State and the survivor keeps updating", async () => {
      const [a, b, writer] = await Promise.all([local(), local(), local()]);
      for (const peer of [a, b, writer]) {
        peer.send(hold(1, PLACES));
        await peer.bound(1);
      }
      async function put(id: string) {
        writer.send(call(1, 1, 1, { id, name: id }));
        await writer.states();
        return (await writer.result(1)).body;
      }
      const first = await put("batch4-observer-first");
      for (const peer of [a, b]) {
        const [entry, ...rest] = await peer.states();
        eq(rest, []);
        eq(entry.members.get(0), [["r", first]]);
        await peer.ping();
      }
      a.close();
      await within(a.ended, "departing observer");
      const second = await put("batch4-observer-second");
      const [entry, ...rest] = await b.states();
      eq(rest, []);
      eq(entry.members.get(0), [["r", second]]);
      await b.ping();
    });
    await run("[#17561] a commit concurrent with a new Hold is counted exactly once", async () => {
      const [reader, writer] = await Promise.all([local(), local()]);
      writer.send(hold(1, PLACES));
      await writer.bound(1);
      const id = "batch4-binding-race";
      reader.send(hold(1, PLACES));
      writer.send(call(1, 1, 1, { id, name: id }));
      const bound = await reader.bound(1);
      await writer.states();
      const { body } = await writer.result(1);
      reader.send(wire(W.ping));
      let seen = (bound.members.get(0) as { id: string }[]).filter(value => value.id === id);
      for (;;) {
        const packet = await reader.inbox.read();
        eq(packet.type, IPC.wire);
        if (packet.body.equals(wire(W.pong))) break;
        const r = new Reader(packet.body);
        eq(r.raw(1)[0], W.state);
        const entries = r.list(() => decodeState(r));
        r.done();
        eq(entries.map(entry => entry.id), [1]);
        const ops = entries[0].members.get(0) as [["r", { id: string }]];
        seen = seen.concat(ops.map(([, value]) => value));
      }
      eq(seen, [body]);
    });
    await run("[#16367] a JSON-text Hello cannot greet a binary Chord link", async () => {
      const peer = await local(false);
      peer.send(Buffer.from('["h",6,"0192f5e27c3a7def8abc0123456789ab",20]'));
      await within(peer.ended, "text codec refusal");
      await rejects(peer.inbox.read(), /connection closed/);
      await (await local()).ping();
    });
    await run("[#16388] a plain zlib stream is refused where Wire requires raw DEFLATE", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      const zlib = Buffer.from("789cabae0500017500f9", "hex");
      peer.send(wire(W.call, v(1), v(1), v(0), v(1), v(zlib.length * 2 + 1), zlib));
      await within(peer.ended, "non-raw DEFLATE refusal");
      await rejects(peer.inbox.read(), /connection closed/);
    });
    await run("[#17445] Retry is silent for a live or an unknown local Hold", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      const snapshot = (await peer.bound(1)).members.get(0);
      for (const id of [1, 999]) peer.send(wire(W.retry, v(id), v(16)));
      await peer.ping();
      peer.send(call(2, 1, 0));
      eq((await peer.result(2)).body, snapshot);
    });
    await run("[#17494] a workspace Bound echoes the generation and carries the requested child list", async () => {
      const workspace = await createWorkspace("home", "Batch 5 follow generation");
      const child = await createWorkspace(workspace, "Watched child");
      const peer = await web();
      const request = hold(1, WORKSPACE, { workspace }, [1]);
      peer.send(Buffer.concat([request.subarray(0, -1), v(4)]));
      const bound = await peer.bound(1);
      eq(bound.follows, 4);
      const list = bound.members.get(1) as { rows: { workspace: string }[] };
      eq(list.rows.map(row => row.workspace), [child]);
      ok(bound.members.has(2));
      ok(!bound.members.has(0));
      await peer.ping();
    });
    await run("[#17498] three workspace Holds carry their followed child lists without awaiting ACK", async () => {
      const fixtures = [];
      for (const id of [11, 12, 13]) {
        const workspace = await createWorkspace("home", `Batch 5 followed workspace ${id}`);
        const child = await createWorkspace(workspace, `Child ${id}`);
        fixtures.push({ id, workspace, child });
      }
      const peer = await web();
      for (const { id, workspace, child } of fixtures) {
        peer.send(hold(id, WORKSPACE, { workspace }, [1]));
        const response = await peer.frame(W.bound);
        const entries = response.list(() => decodeBound(response));
        response.done();
        eq(entries.map(entry => [entry.id, entry.follows]), [[id, 1]]);
        const list = entries[0].members.get(1) as { rows: { workspace: string }[] };
        eq(list.rows.map(row => row.workspace), [child]);
      }
      await peer.ping();
    });
    await run("[#17581] a no-op Call does not emit State through a full window", async () => {
      const peer = await local();
      const writer = await local();
      for (const link of [peer, writer]) link.send(hold(1, PLACES));
      const bound = await peer.frame(W.bound);
      eq(bound.list(() => decodeBound(bound).id), [1]);
      bound.done();
      await writer.bound(1);
      writer.send(call(1, 1, 1, { id: "b5-full-window", name: "full window" }));
      await writer.states();
      const { body } = await writer.result(1);
      const state = await peer.frame(W.state);
      eq(state.list(() => decodeState(state).members.get(0)), [[["r", body]]]);
      state.done();
      peer.send(call(2, 1, 1, { id: "b5-full-window-invalid", name: "" }));
      eq((await peer.error(2)).code, "invalid_arg");
      await peer.ping();
    });
    await run("[#17582] a mutating Call emits exactly one State before its Result", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      for (const id of [1, 2, 3]) {
        const name = `Batch 5 commit ${id}`;
        peer.send(call(id, 1, 1, { id: `b5-one-commit-${id}`, name }));
        peer.send(wire(W.ping));
        const states = await peer.states();
        const { body } = await peer.result(id);
        eq((body as { name: string }).name, name);
        eq(states.map(state => [state.id, state.members.get(0)]), [[1, [["r", body]]]]);
        (await peer.frame(W.pong)).done();
      }
    });
    // Authenticate browser peers with owner links minted by this test daemon.
    const signInsContract: Contract = ["pi.sign-in.mine", 1, "cdbbfa5fdff15ae8"];
    const meContract: Contract = ["pi.things.me", 1, "404e897228152d39"];
    async function newOwnerSignIn() {
      return ownerToken(port, join(dirs.data, "server.sock"));
    }
    async function signedPeer(credential: string) {
      const peer = await websocket(port, credential);
      peers.add(peer);
      await peer.greet();
      return peer;
    }
    function authRequest(route: string, headers: Record<string, string> = {}, method = "GET") {
      return fetch(`http://127.0.0.1:${port}/_pi-roam/${route}`, {
        headers: { ...headers, Connection: "close" }, method, signal: AbortSignal.timeout(8_000),
      });
    }
    const bearer = (credential: string) => ({ Authorization: `Bearer ${credential}` });
    const signInId = (credential: string) => credential.split(".")[0];
    async function signInRows(peer: Peer, id = 1) {
      peer.send(hold(id, signInsContract));
      const { rows } = (await peer.bound(id)).members.get(0) as { rows: { signIn: string; lastUsedAt: number }[] };
      return rows;
    }
    await run("[#5987] a browser token authenticates HTTP and Chord while a cookie alone is refused", async () => {
      const credential = await newOwnerSignIn();
      const response = await authRequest("signed-in", bearer(credential));
      eq(response.status, 200);
      eq(response.headers.get("set-cookie"), null);
      const identity = await response.json() as { person: string; signIn: string };
      eq([identity.person, identity.signIn], ["owner", signInId(credential)]);
      const peer = await signedPeer(credential);
      peer.send(hold(1, meContract));
      eq(((await peer.bound(1)).members.get(0) as { person: string }).person, identity.person);
      for (const headers of [{}, { cookie: "p4-sign-in=" + credential }, bearer(signInId(credential) + ".wrong")]) {
        eq((await authRequest("signed-in", headers)).status, 401);
      }
      await peer.ping();
    });
    await run("[#5995] concurrent use of a browser sign-in touches its timestamp once per minute", async () => {
      const credential = await newOwnerSignIn();
      const id = signInId(credential);
      const audit = new Database(join(dirs.data, "server/store.sqlite"));
      try {
        audit.run("PRAGMA busy_timeout=4000");
        eq(audit.run("UPDATE roam_sign_ins SET last_used_at = ? WHERE sign_in = ?", [Date.now() - 60_001, id]).changes, 1);
        audit.exec("CREATE TABLE b5_sign_in_touches (sign_in TEXT NOT NULL)");
        audit.exec("CREATE TRIGGER b5_sign_in_touch AFTER UPDATE OF last_used_at ON roam_sign_ins BEGIN INSERT INTO b5_sign_in_touches VALUES (NEW.sign_in); END");
        try {
          const before = Date.now();
          const responses = await Promise.all(Array.from({ length: 32 }, () => authRequest("signed-in", bearer(credential))));
          for (const response of responses) {
            eq(response.status, 200);
            eq((await response.json() as { signIn: string }).signIn, id);
          }
          const touched = () => (audit.query("SELECT count(*) AS n FROM b5_sign_in_touches WHERE sign_in = ?").get(id) as { n: number }).n;
          eq(touched(), 1);
          const row = (await signInRows(await signedPeer(credential))).find(row => row.signIn === id);
          ok(row && row.lastUsedAt >= before && row.lastUsedAt <= Date.now());
          eq(touched(), 1);
        } finally {
          audit.exec("DROP TRIGGER b5_sign_in_touch; DROP TABLE b5_sign_in_touches");
        }
      } finally {
        audit.close();
      }
    });
    await run("[#5996] authenticating an idle sign-in retires it and removes it from Chord", async () => {
      const credential = await newOwnerSignIn();
      const id = signInId(credential);
      const watcher = await web();
      ok((await signInRows(watcher)).some(row => row.signIn === id));
      const db = new Database(join(dirs.data, "server/store.sqlite"));
      try {
        db.run("PRAGMA busy_timeout=4000");
        eq(db.run("UPDATE roam_sign_ins SET last_used_at = ? WHERE sign_in = ?", [Date.now() - 401 * 86_400_000, id]).changes, 1);
        eq((await authRequest("signed-in", bearer(credential))).status, 401);
        eq(db.query("SELECT sign_in FROM roam_sign_ins WHERE sign_in = ?").get(id), null);
        ok(!(await signInRows(await web())).some(row => row.signIn === id));
        await rejects(websocket(port, credential), /upgrade rejected/);
      } finally {
        db.close();
      }
    });
    await run("[#6002] MySignIns orders browsers by latest use and then by descending ID", async () => {
      const credentials = [];
      for (let n = 0; n < 6; n++) credentials.push(await newOwnerSignIn());
      const peer = await web();
      const ids = credentials.map(signInId);
      const at = Date.now();
      const db = new Database(join(dirs.data, "server/store.sqlite"));
      try {
        db.run("PRAGMA busy_timeout=4000");
        db.transaction(() => {
          for (const [n, id] of ids.entries()) {
            eq(db.run("UPDATE roam_sign_ins SET last_used_at = ? WHERE sign_in = ?", [at + (n === 5 ? 1 : 0), id]).changes, 1);
          }
        })();
        const rows = (await signInRows(peer)).filter(row => ids.includes(row.signIn));
        eq(rows.map(row => [row.signIn, row.lastUsedAt]), [
          [ids[5], at + 1],
          ...ids.slice(0, 5).sort().reverse().map(id => [id, at]),
        ]);
      } finally {
        db.close();
      }
    });
    await run("[#6017] signing out a browser closes its Chord link and removes its own sign-in", async () => {
      const credential = await newOwnerSignIn();
      const peer = await signedPeer(credential);
      const id = signInId(credential);
      ok((await signInRows(peer)).some(row => row.signIn === id));
      eq((await authRequest("sign-out", bearer(credential), "POST")).status, 204);
      eq(await within(peer.ended, "signed-out browser link"), 4401);
      eq((await authRequest("signed-in", bearer(credential))).status, 401);
      ok(!(await signInRows(await web())).some(row => row.signIn === id));
    });
    await run("[#8536] signing out closes every Chord link for that browser and leaves the other browser usable", async () => {
      const credential = await newOwnerSignIn();
      const other = await newOwnerSignIn();
      const [a, b, c] = await Promise.all([signedPeer(credential), signedPeer(credential), signedPeer(other)]);
      for (const peer of [a, b, c]) {
        peer.send(hold(1, meContract));
        eq(((await peer.bound(1)).members.get(0) as { person: string }).person, "owner");
      }
      eq((await authRequest("sign-out", bearer(credential), "POST")).status, 204);
      eq(await Promise.all([within(a.ended, "first sign-in link"), within(b.ended, "second sign-in link")]), [4401, 4401]);
      const rows = await signInRows(c, 2);
      ok(!rows.some(row => row.signIn === signInId(credential)));
      ok(rows.some(row => row.signIn === signInId(other)));
      await c.ping();
      await rejects(websocket(port, credential), /upgrade rejected/);
    });
    // The Files contract uses the real daemon home and directory reader.
    const filesContract: Contract = ["pi.files.files", 1, "d86170a193e7d450"];
    const folderContract: Contract = ["pi.files.folder", 1, "73716436d09f4d4d"];
    type FolderPage = { rows: { name: string; kind: string; path: string }[]; moreAfter: boolean };
    type FolderStatus = { kind: string; count?: number; message?: { key: string } };
    async function filesPeer() {
      const peer = await local();
      peer.send(hold(1, filesContract, { workspace: "home", machine: "local" }));
      eq((await peer.bound(1)).members.get(0), { kind: "use" });
      return peer;
    }
    async function folderView(peer: Peer, id: number, path: string, options = {}) {
      peer.send(hold(id, folderContract, { workspace: "home", machine: "local", path, ...options }, [0, 1]));
      const snapshot = (await peer.bound(id)).members;
      return { page: snapshot.get(0) as FolderPage, status: snapshot.get(1) as FolderStatus };
    }
    async function callMethod(peer: Peer, id: number, method: number, args: object) {
      peer.send(call(id, 1, method, args));
      return (await peer.result(id)).body;
    }
    function fileFixture(name: string) {
      return mkdtempSync(join(dirs.home, name));
    }
    await run("[#2341] the daemon data directory supports listing, reading, searching and completion through an alias", async () => {
      const fixture = fileFixture("data-");
      const note = join(dirs.data, "b5-files-note.txt");
      try {
        const peer = await filesPeer();
        const alias = join(fixture, "data");
        writeFileSync(note, "inside");
        symlinkSync(dirs.data, alias);
        for (const [id, path] of [[2, dirs.data], [3, alias]] as const) {
          const { page } = await folderView(peer, id, path);
          ok(page.rows.some(row => row.name === "b5-files-note.txt"));
        }
        const entry = await callMethod(peer, 1, 5, { path: alias }) as { path: string };
        eq(entry.path, dirs.data);
        eq(await callMethod(peer, 2, 9, { path: note }), { kind: "text", text: "inside", size: 6 });
        const found = await callMethod(peer, 3, 11, { folder: dirs.data, query: "b5-files-note" }) as { files: { path: string }[] };
        ok(found.files.some(row => row.path === "b5-files-note.txt"));
        const complete = await callMethod(peer, 4, 1, { folder: dirs.data, prefix: "b5-files-n" }) as { entries: unknown[] };
        eq(complete.entries, [{ name: "b5-files-note.txt", kind: "file" }]);
      } finally {
        rmSync(note, { force: true });
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2342] the daemon data directory appears in a folder-only view of its parent", async () => {
      const peer = await filesPeer();
      const { page, status } = await folderView(peer, 2, root, { folders: true, hidden: true });
      eq(status, { kind: "read", count: Object.keys(dirs).length });
      ok(page.rows.some(row => row.path === dirs.data && row.kind === "directory"));
      eq(page.moreAfter, false);
    });
    await run("[#2344] file search returns the best match relative to the selected folder", async () => {
      const fixture = fileFixture("search-");
      try {
        mkdirSync(join(fixture, "src"));
        writeFileSync(join(fixture, "src", "deploy.ts"), "");
        writeFileSync(join(fixture, "notes.md"), "");
        const reply = await callMethod(await filesPeer(), 1, 11, { folder: fixture, query: "deploy" }) as
          { partial: boolean; files: { path: string; kind: string }[] };
        eq(reply.files.map(row => [row.path, row.kind]), [["src/deploy.ts", "file"]]);
        eq(reply.partial, false);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2346] makeFolder resolves aliases, creates missing ancestors and preserves existing contents", async () => {
      const fixture = fileFixture("make-");
      try {
        const src = join(fixture, "src");
        mkdirSync(src);
        writeFileSync(join(src, "app.ts"), "keep");
        symlinkSync(src, join(fixture, "linked"));
        const peer = await filesPeer();
        eq(await callMethod(peer, 1, 6, { path: fixture + "/linked/a/b/" }), join(src, "a", "b"));
        ok(statSync(join(src, "a", "b")).isDirectory());
        eq(await callMethod(peer, 2, 6, { path: src }), src);
        eq(readFileSync(join(src, "app.ts"), "utf8"), "keep");
        eq((await folderView(peer, 2, src)).page.rows.map(row => row.name), ["a", "app.ts"]);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2348] nearestFolder reports missing components after alias resolution and normalization", async () => {
      const fixture = fileFixture("nearest-");
      try {
        const src = join(fixture, "src");
        mkdirSync(src);
        symlinkSync(src, join(fixture, "linked"));
        const peer = await filesPeer();
        for (const [id, path, missing] of [
          [1, fixture + "/linked/a/b/", ["a", "b"]],
          [2, src, []],
          [3, fixture + "/new/..", []],
        ] as const) {
          eq(await callMethod(peer, id, 7, { path }), { missing });
        }
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2352] folder entries are ordered by kind and name and the picker lists directories only", async () => {
      const fixture = fileFixture("order-");
      try {
        for (const name of ["b", "Z"]) mkdirSync(join(fixture, name));
        for (const name of ["a.txt", "C.txt"]) writeFileSync(join(fixture, name), "");
        symlinkSync(join(fixture, "b"), join(fixture, "link"));
        const peer = await filesPeer();
        const { page, status } = await folderView(peer, 2, fixture);
        eq(status, { kind: "read", count: 5 });
        eq(page.rows.map(row => [row.name, row.kind]),
          [["Z", "directory"], ["b", "directory"], ["C.txt", "file"], ["a.txt", "file"], ["link", "symlink"]]);
        eq(page.moreAfter, false);
        const picker = await folderView(peer, 3, fixture, { folders: true, hidden: false });
        eq(picker.page.rows.map(row => row.name), ["Z", "b"]);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2353] the default file list hides machine dotfiles and keeps project dotfiles", async () => {
      const fixture = fileFixture("hidden-");
      try {
        for (const name of [".git", ".github", "src"]) mkdirSync(join(fixture, name));
        for (const name of [".DS_Store", ".env.local", ".gitignore", ".zsh_history", "Thumbs.db", "a.txt"]) {
          writeFileSync(join(fixture, name), "");
        }
        const peer = await filesPeer();
        const shown = await folderView(peer, 2, fixture);
        eq(shown.status, { kind: "read", count: 5 });
        eq(shown.page.rows.map(row => row.name), [".github", "src", ".env.local", ".gitignore", "a.txt"]);
        const all = await folderView(peer, 3, fixture, { hidden: true });
        eq(all.page.rows.map(row => row.name),
          [".git", ".github", "src", ".DS_Store", ".env.local", ".gitignore", ".zsh_history", "Thumbs.db", "a.txt"]);
        const picker = await folderView(peer, 4, fixture, { folders: true, hidden: false });
        eq(picker.page.rows.map(row => row.name), [".github", "src"]);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2354] More uses the original directory snapshot and Refresh reads the new file", async () => {
      const fixture = fileFixture("pages-");
      try {
        mkdirSync(join(fixture, "zz"));
        const original = ["zz", ...Array.from({ length: 210 }, (_, i) => "f" + String(i).padStart(4, "0"))];
        for (const name of original.slice(1)) writeFileSync(join(fixture, name), "");
        const peer = await filesPeer();
        const { page } = await folderView(peer, 2, fixture);
        eq(page.rows.map(row => row.name), original.slice(0, 200));
        eq(page.moreAfter, true);
        writeFileSync(join(fixture, "f9999"), "");
        for (const [id, method, expected] of [[1, 0, original], [2, 1, [...original, "f9999"]]] as const) {
          peer.send(call(id, 2, method, {}));
          await peer.result(id);
          const [state] = await peer.states();
          eq(state.id, 2);
          const ops = state.members.get(0) as unknown[][];
          const start = id === 1 ? 200 : original.length;
          if (id === 2) eq(ops.shift(), ["#", 0, ["rows"]]);
          const [splice, path, index, count, added] = ops.shift()!;
          eq([splice, path, index, count], ["p", id === 1 ? ["rows"] : 0, start, 0]);
          eq((added as FolderPage["rows"]).map(row => row.name), expected.slice(start));
          eq(ops, id === 1 ? [["s", ["moreAfter"], false]] : []);
        }
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2355] a failed folder read includes the reason and Refresh recovers the same Hold", async () => {
      const fixture = fileFixture("refresh-");
      try {
        const file = join(fixture, "a.txt");
        writeFileSync(file, "");
        const peer = await filesPeer();
        const onFile = await folderView(peer, 2, file);
        eq(onFile.status.kind, "failed");
        eq(onFile.status.message?.key, "notFolder");
        eq(onFile.page.rows, []);
        const later = join(fixture, "later");
        const missing = await folderView(peer, 3, later);
        eq(missing.status.kind, "failed");
        mkdirSync(later);
        writeFileSync(join(later, "b.txt"), "");
        peer.send(call(1, 3, 1, {}));
        await peer.result(1);
        const [state] = await peer.states();
        eq(state.id, 3);
        eq(state.members.get(1), [["r", { kind: "read", count: 1 }]]);
        const [[op, path, index, count, rows], ...extra] = state.members.get(0) as unknown[][];
        eq(extra, []);
        eq([op, path, index, count], ["p", ["rows"], 0, 0]);
        eq((rows as FolderPage["rows"]).map(row => row.name), ["b.txt"]);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2357] file read returns exact UTF-8 text at the one-mebibyte boundary", async () => {
      const fixture = fileFixture("read-limit-");
      try {
        const path = join(fixture, "full.txt");
        const value = "é".repeat(512 * 1024);
        writeFileSync(path, value);
        eq(await callMethod(await filesPeer(), 1, 9, { path }), { kind: "text", text: value, size: 1024 * 1024 });
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    await run("[#2359] file info and text read follow a symlink to the same entry", async () => {
      const fixture = fileFixture("file-link-");
      try {
        const path = join(fixture, "a.txt");
        const alias = join(fixture, "link");
        writeFileSync(path, "hello");
        symlinkSync(path, alias);
        const peer = await filesPeer();
        eq(await callMethod(peer, 1, 5, { path: alias }), await callMethod(peer, 2, 5, { path }));
        eq(await callMethod(peer, 3, 9, { path: alias }), { kind: "text", text: "hello", size: 5 });
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    const archiveList: Contract = ["pi.things.archived-list", 1, "24f9a72bd0638b38"];
    type ArchiveRow = { workspace: string; name: string; parent: string; archivedAt: number };
    type ArchivePage = { rows: ArchiveRow[]; moreAfter: boolean };
    async function workspacePeer(workspace: string) {
      const peer = await local();
      peer.send(hold(1, WORKSPACE, { workspace }, []));
      await peer.bound(1);
      return peer;
    }
    async function createWorkspace(parent: string, name: string, kind = "pi.things.folder") {
      const peer = await workspacePeer(parent);
      try {
        const result = await callMethod(peer, 1, 2, { kind, name, input: {} }) as { workspace: string };
        ok(result.workspace);
        return result.workspace;
      } finally {
        peer.close();
        await within(peer.ended, "workspace creator close");
      }
    }
    async function changeWorkspace(parent: string, workspace: string, archived?: boolean) {
      const peer = await workspacePeer(parent);
      try {
        const result = await callMethod(peer, 1, archived === undefined ? 4 : 0,
          archived === undefined ? { workspace } : { workspace, archived });
        eq(result, archived === undefined ? undefined : { archived });
      } finally {
        peer.close();
        await within(peer.ended, "workspace editor close");
      }
    }
    async function heldArchive(workspace: string) {
      const peer = await local();
      peer.send(hold(1, archiveList, { workspace }));
      const { members } = await peer.bound(1);
      return { peer, page: members.get(0) as ArchivePage };
    }
    async function applyListChange<T>(peer: Peer, previous: { rows: T[]; moreAfter: boolean }, member = 0) {
      const [state, ...others] = await peer.states();
      eq(others, []);
      eq(state.id, 1);
      const next = { rows: previous.rows.slice(), moreAfter: previous.moreAfter };
      const ops = state.members.get(member) as (
        ["r", typeof next] | ["p", string[], number, number, T[]] | ["s", string[], boolean]
      )[];
      ok(ops.length > 0);
      for (const op of ops) {
        switch (op[0]) {
          case "r": next.rows = op[1].rows.slice(); next.moreAfter = op[1].moreAfter; break;
          case "p": eq(op[1], ["rows"]); next.rows.splice(op[2], op[3], ...op[4]); break;
          case "s": eq(op[1], ["moreAfter"]); next.moreAfter = op[2]; break;
          default: throw new Error("unexpected list delta: " + JSON.stringify(op));
        }
      }
      return next;
    }

    await run("[#9881] deleting an archived workspace removes it from an already held archive list", async () => {
      const parent = await createWorkspace("home", "Batch 5 deletion");
      const child = await createWorkspace(parent, "B");
      await changeWorkspace(parent, child, true);
      const { peer, page } = await heldArchive(parent);
      eq(page.rows.map(row => [row.workspace, row.name]), [[child, "B"]]);
      await changeWorkspace(parent, child);
      eq((await applyListChange(peer, page)).rows, []);
      await peer.ping();
    });
    await run("[#9889] archive paging returns the newest 50 rows and More returns the remaining five", async () => {
      const team = await createWorkspace("home", "Batch 5 archive paging");
      const mono = await createWorkspace(team, "Mono");
      const expected = [];
      for (let n = 0; n < 55; n++) {
        const name = "S" + n;
        const session = await createWorkspace(mono, name, "pi.sessions.session");
        await changeWorkspace(mono, session, true);
        expected.unshift(name);
      }
      const { peer, page } = await heldArchive(team);
      eq(page.rows.map(row => row.name), expected.slice(0, 50));
      eq(page.moreAfter, true);
      await callMethod(peer, 1, 0, {});
      const next = await applyListChange(peer, page);
      eq(next.rows.map(row => row.name), expected);
      eq(next.moreAfter, false);
    });
    await run("[#17490] a followed child list is rehydrated after reconnect and keeps updating", async () => {
      const workspace = await createWorkspace("home", "Batch 5 follow reconnect");
      type Child = { workspace: string; name: string };
      async function watchChildren() {
        const peer = await local();
        peer.send(hold(1, WORKSPACE, { workspace }, [1]));
        const bound = await peer.bound(1);
        eq(bound.follows, 1);
        return { peer, page: bound.members.get(1) as { rows: Child[]; moreAfter: boolean } };
      }
      const initial = await watchChildren();
      eq(initial.page.rows, []);
      initial.peer.close();
      await within(initial.peer.ended, "first workspace link close");
      const first = await createWorkspace(workspace, "First child");
      const next = await watchChildren();
      eq(next.page.rows.map(row => [row.workspace, row.name]), [[first, "First child"]]);
      const second = await createWorkspace(workspace, "Second child");
      const changed = await applyListChange(next.peer, next.page, 1);
      eq(changed.rows.map(row => [row.workspace, row.name]), [[first, "First child"], [second, "Second child"]]);
      await next.peer.ping();
    });
    await run("[#17400] a folder snapshot separates its members and each refresh carries both changes in one State", async () => {
      const fixture = fileFixture("snapshot-delta-");
      try {
        const peer = await local();
        peer.send(hold(1, folderContract, { workspace: "home", machine: "local", path: fixture }, [0, 1]));
        const snapshot = await peer.bound(1);
        eq(snapshot.failures, []);
        eq([...snapshot.members], [[0, { rows: [], moreAfter: false }], [1, { kind: "read", count: 0 }]]);
        writeFileSync(join(fixture, "a.txt"), "");
        await callMethod(peer, 1, 1, {});
        const states = await peer.states();
        eq(states.map(state => [state.id, state.failures]), [[1, []]]);
        const [{ members }] = states;
        eq([...members.keys()].sort(), [0, 1]);
        const [[op, path, at, removed, inserted], ...extra] = members.get(0) as unknown[][];
        eq(extra, []);
        eq([op, path, at, removed], ["p", ["rows"], 0, 0]);
        eq((inserted as FolderPage["rows"]).map(row => [row.name, row.kind]), [["a.txt", "file"]]);
        eq(members.get(1), [["s", ["count"], 1]]);
        await peer.ping();
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
    const keyContract: Contract = ["pi.commands.pi-keys", 1, "5f94bb28eab6e0ef"];
    async function keyBindings(peer: Peer) {
      peer.send(hold(1, keyContract));
      return (await peer.bound(1)).members;
    }
    await run("[#1672] PiKeys preserves command IDs, key spelling and binding arguments", async () => {
      const path = join(dirs.data, "keybindings.json");
      const keys = {
        "pi.terminals.new-terminal": { add: ["mod+t"], remove: ["mod+shift+t"] },
        "pi.sessions.open": { add: [{ key: "mod+1", args: { session: "s1" } }] },
        "acme.tools.run": { add: [{ key: "shift+mod+r" }] },
        "no.such.command": { remove: ["mod+0"] },
      };
      try {
        writeFileSync(path, JSON.stringify(keys));
        eq((await keyBindings(await local())).get(1), keys);
      } finally {
        rmSync(path, { force: true });
      }
    });
    await run("[#1676] an empty keybindings file publishes no command changes", async () => {
      const path = join(dirs.data, "keybindings.json");
      try {
        writeFileSync(path, "{}");
        eq((await keyBindings(await local())).get(1), {});
      } finally {
        rmSync(path, { force: true });
      }
    });
    const tourContract: Contract = ["pi.onboarding.tracks", 1, "3c2447f3b97f2a80"];
    async function tourPeer() {
      const peer = await local();
      peer.send(hold(1, tourContract, {}, []));
      await peer.bound(1);
      return peer;
    }
    async function tourCall(peer: Peer, id: number, method: number, args: object) {
      peer.send(call(id, 1, method, args));
      for (;;) {
        const packet = await peer.inbox.read();
        eq(packet.type, IPC.wire);
        const reader = new Reader(packet.body);
        const kind = reader.raw(1)[0];
        if (kind === W.result) {
          eq(reader.uint(), id);
          const flags = reader.uint();
          ok(flags === 0 || flags === 1);
          const value = flags ? reader.jsonPart() : undefined;
          reader.done();
          return value;
        }
        eq(kind, W.state);
        const states = reader.list(() => decodeState(reader));
        eq(states.map(state => state.id), [1]);
        reader.done();
        peer.send(wire(W.ack));
      }
    }
    async function tourRows() {
      const peer = await local();
      peer.send(hold(1, tourContract));
      return (await peer.bound(1)).members.get(0);
    }
    async function withNewTour(scenario: () => Promise<void>) {
      const db = new Database(join(dirs.data, "server/store.sqlite"));
      try {
        db.run("PRAGMA busy_timeout=4000");
        eq(db.query("SELECT person FROM web_tour WHERE person='owner'").get(), null);
        try {
          await scenario();
        } finally {
          db.run("DELETE FROM web_tour WHERE person='owner'");
        }
      } finally {
        db.close();
      }
    }
    await run("[#3729] onboarding persists both the reached step and completion", () => withNewTour(async () => {
      const peer = await tourPeer();
      eq(await tourRows(), []);
      await tourCall(peer, 1, 2, { track: "coding", step: "anywhere" });
      await tourCall(peer, 2, 0, { track: "coding" });
      eq(await tourRows(), [{ track: "coding", workspace: null, step: "anywhere", finished: true }]);
    }));
    await run("[#3730] opening a live onboarding track returns the same session in the root workspace", () => withNewTour(async () => {
      const peer = await tourPeer();
      const first = await tourCall(peer, 1, 1, { track: "coding" });
      ok(typeof first === "string" && first.length > 0);
      eq(await tourCall(peer, 2, 1, { track: "coding" }), first);
      const child = await local();
      child.send(hold(1, WORKSPACE, { workspace: first }, []));
      const info = (await child.bound(1)).members.get(2) as { present: boolean; parent: string };
      eq([info.present, info.parent], [true, "home"]);
      eq(await tourRows(), [{ track: "coding", workspace: first, step: "things", finished: false }]);
    }));
    await run("[#3731] two concurrent onboarding opens allocate one session", () => withNewTour(async () => {
      const [a, b] = await Promise.all([tourPeer(), tourPeer()]);
      const opened = await Promise.all([a, b].map(peer => tourCall(peer, 1, 1, { track: "coding" })));
      ok(typeof opened[0] === "string" && opened[0].length > 0);
      eq(opened[0], opened[1]);
      eq(await tourRows(), [{ track: "coding", workspace: opened[0], step: "things", finished: false }]);
    }));
    await run("[#3732] an archived or deleted onboarding session is replaced without losing progress", () => withNewTour(async () => {
      const peer = await tourPeer();
      await tourCall(peer, 1, 2, { track: "coding", step: "make" });
      const first = await tourCall(peer, 2, 1, { track: "coding" });
      ok(typeof first === "string");
      await changeWorkspace("home", first, true);
      const second = await tourCall(peer, 3, 1, { track: "coding" });
      ok(typeof second === "string" && second !== first);
      await changeWorkspace("home", second);
      const third = await tourCall(peer, 4, 1, { track: "coding" });
      ok(typeof third === "string" && third !== first && third !== second);
      eq(await tourRows(), [{ track: "coding", workspace: third, step: "make", finished: false }]);
    }));

    type SearchHit = { session: string; conversation: number; entry: number; role: string; snippet: string };
    async function searchPeer() {
      const peer = await local();
      peer.send(hold(1, ["things", 1, PLACES[2]]));
      await peer.bound(1);
      let id = 0;
      const invoke = (method: string, args: object) => callMethod(peer, ++id, 0, { method, ...args });
      const bookmark = (session: string, conversation = 1) =>
        invoke("search.bookmark", { session, conversation }) as Promise<{ generation: number; through: number }>;
      const index = (session: string, after: number, through: number, text: string, entry = through, conversation = 1) =>
        invoke("search.index_retry", { session, conversation, after, through, entry, text, role: "user" }) as
          Promise<{ generation: number; through: number }>;
      const matches = async (session: string, query: string, limit = 10) =>
        (await invoke("search.matches", { session, query, limit }) as { hits: SearchHit[] }).hits;
      return { bookmark, index, matches };
    }
    await run("[#5165] gap and overlapping search scans leave one indexed hit and the correct bookmark", async () => {
      const { bookmark, index, matches } = await searchPeer();
      const session = "b5-search-overlap";
      const value = "the zircon compass is here";
      const start = await bookmark(session);
      eq(start.through, 0);
      eq(await index(session, 1, 3, value, 2), start);
      eq(await matches(session, "zircon compass"), []);
      eq((await index(session, 0, 3, value, 2)).through, 3);
      eq((await index(session, 0, 3, value, 2)).through, 3);
      eq((await index(session, 0, 4, value, 2)).through, 4);
      eq((await bookmark(session)).through, 4);
      eq((await matches(session, "zircon compass")).map(row => [row.session, row.entry, row.snippet]),
        [[session, 2, value]]);
    });
    await run("[#5167] search matches punctuated terms as phrases and treats operators as query text", async () => {
      const { index, matches } = await searchPeer();
      const session = "b5-search-punctuation";
      await index(session, 0, 2, "Open auth.ts before editing");
      await index(session, 2, 3, "Use auth in the ts build");
      eq((await matches(session, "auth.ts")).map(row => row.entry), [2]);
      eq((await matches(session, "auth ts")).map(row => row.entry).sort(), [2, 3]);
      eq(await matches(session, '"*'), []);
      eq(await matches(session, "auth OR unseen"), []);
    });
    await run("[#5171] a NUL in the search query separates terms", async () => {
      const { index, matches } = await searchPeer();
      const session = "b5-search-nul";
      const value = "remember the zircon compass";
      await index(session, 0, 2, value);
      const good = await matches(session, "zircon compass");
      eq(good.map(row => row.snippet), [value]);
      eq(await matches(session, "zircon\0compass"), good);
      eq(await matches(session, "zircon\0unseen"), []);
    });
    await run("[#5172] search returns a complete short snippet even when the first match is late", async () => {
      const { index, matches } = await searchPeer();
      const session = "b5-search-snippet";
      const value = "When preparing for the next expedition, remember to pack the zircon compass and spare batteries.";
      await index(session, 0, 2, value);
      eq((await matches(session, "zircon compass")).map(row => row.snippet), [value]);
    });
    const instructions: Contract = ["pi.prompt.instructions", 1, "d3565ceb181d6ab4"];
    async function createThing(contract: Contract, name: string, input: object) {
      const workspace = await workspacePeer("home");
      try {
        const made = await callMethod(workspace, 1, 1, { kind: contract[0], name, input }) as { thing: string };
        ok(made.thing);
        return made.thing;
      } finally {
        workspace.close();
        await within(workspace.ended, "thing creator close");
      }
    }
    async function thingPeer(contract: Contract, thing: string) {
      const peer = await local();
      peer.send(hold(1, contract, { thing }));
      return { peer, bound: await peer.bound(1) };
    }
    await run("[#3957] the owner can read and edit an instructions thing without an explicit role row", async () => {
      const thing = await createThing(instructions, "Batch 5 owner instructions", { text: "Before" });
      const { peer, bound } = await thingPeer(instructions, thing);
      eq(bound.grants, [0, 1, 2, 3]);
      eq(bound.members.get(1), "Before");
      await callMethod(peer, 1, 0, { text: "After" });
      eq((await thingPeer(instructions, thing)).bound.members.get(1), "After");
    });
    await run("[#3962] an open instructions Hold remains live and editable after apply", async () => {
      const thing = await createThing(instructions, "Batch 5 reload instructions", { text: "Before" });
      const { peer, bound } = await thingPeer(instructions, thing);
      eq(bound.members.get(1), "Before");
      eq((await command("apply")).value, "applied");
      await peer.ping();
      await callMethod(peer, 1, 0, { text: "After" });
      const [state] = await peer.states();
      eq([state.id, state.members.get(1)], [1, [["r", "After"]]]);
      await peer.ping();
    });
    // Mega-Batch 6: native Wire v6 provider and subscriber behavior.
    type PlaceRow = { id: string; name: string };
    async function unixPlaces() {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      return peer;
    }
    async function putPlace(peer: Peer, id: string, name: string, callId = 1, directory?: string) {
      peer.send(call(callId, 1, 1, { id, name, directory }));
      const changes = await peer.states();
      const { body } = await peer.result(callId);
      const row = body as PlaceRow;
      eq([row.id, row.name], [id, name]);
      eq(changes.map(state => [state.id, state.members.get(0)]), [[1, [["r", row]]]]);
      return row;
    }
    async function unackedBound(peer: Peer, id: number) {
      const r = await peer.frame(W.bound);
      eq(r.uint(), 1);
      const entry = decodeBound(r);
      eq(entry.id, id);
      r.done();
      return entry;
    }
    async function unackedState(peer: Peer) {
      const r = await peer.frame(W.state);
      const entries = r.list(() => decodeState(r));
      r.done();
      return entries;
    }
    function applyWindowOps<T extends object>(
      previous: { rows: T[]; moreAfter: boolean }, ops: unknown[][], paths: Map<number, string[]>,
    ) {
      ok(ops.length > 0);
      const page = { rows: previous.rows.slice(), moreAfter: previous.moreAfter };
      for (const [op, path, at, removed, inserted] of ops) {
        if (op === "#") {
          paths.set(path as number, at as string[]);
        } else if (op === "p") {
          eq(typeof path === "number" ? paths.get(path) : path, ["rows"]);
          page.rows.splice(at as number, removed as number, ...inserted as T[]);
        } else if (op === "s") {
          const fields = (typeof path === "number" ? paths.get(path) : path) as (string | number)[];
          ok(Array.isArray(fields));
          if (fields[0] === "moreAfter") {
            eq(fields, ["moreAfter"]);
            ok(typeof at === "boolean");
            page.moreAfter = at;
          } else {
            const [collection, index, field] = fields;
            eq([collection, fields.length], ["rows", 3]);
            ok(typeof index === "number" && page.rows[index] !== undefined);
            ok(typeof field === "string" && Object.hasOwn(page.rows[index], field));
            page.rows[index] = { ...page.rows[index], [field]: at };
          }
        } else if (op === "r") {
          const root = path as typeof page;
          page.rows = root.rows.slice();
          page.moreAfter = root.moreAfter;
        } else {
          throw new Error("Unexpected list delta " + JSON.stringify(op));
        }
      }
      return page;
    }
    async function replayList<T extends object>(
      peer: Peer, previous: { rows: T[]; moreAfter: boolean }, member = 0, paths = new Map<number, string[]>(),
    ) {
      const states = await peer.states();
      eq(states.map(state => state.id), [1]);
      return applyWindowOps(previous, states[0].members.get(member) as unknown[][], paths);
    }
    async function childrenWatch(workspace: string, members: number[] = [1]) {
      const peer = await local();
      peer.send(hold(1, WORKSPACE, { workspace }, members));
      const bound = await peer.bound(1);
      eq(bound.follows, 1);
      return { peer, bound, page: bound.members.get(1) as { rows: { workspace: string; name: string }[]; moreAfter: boolean } };
    }
    await run("[#16307] a malformed ChordError envelope closes only the sending link", async () => {
      const survivor = await unixPlaces();
      for (const error of [
        { kind: "chord", error: { code: "nope", message: "bad" } },
        { kind: "chord", error: { code: "released", message: 2 } },
      ]) {
        await rejectedUnixFrame(wire(W.error, v(1), text(JSON.stringify(error))));
      }
      await survivor.ping();
    });
    await run("[#16341] queued replies retain their own payloads across later encodes", async () => {
      const c = await unixPlaces();
      const a = await putPlace(c, "b6-buffer-a", "Earlier");
      const name = "Later";
      const directory = paddedDirectory("Later", 4_000);
      c.send(call(1, 1, 1, { id: "b6-buffer-b", name, directory }));
      const [state] = await c.states();
      const b = (await c.result(1)).body as PlaceRow & { directory: string };
      eq([b.id, b.name, b.directory], ["b6-buffer-b", name, directory]);
      eq([state.id, state.members.get(0)], [1, [["r", b]]]);
      const requests = [a.id, b.id, a.id, b.id];
      c.write(Buffer.concat(requests.map((id, n) => ipc(IPC.wire, call(n, 1, 0, { method: "places.get", id })))));
      const results = [];
      for (const n of requests.keys()) results.push(await c.result(n));
      eq(results, [
        { body: a, compressed: 0 }, { body: b, compressed: 1 },
        { body: a, compressed: 0 }, { body: b, compressed: 1 },
      ]);
      await c.ping();
    });
    await run("[#16343] Unix replies distinguish a missing payload from a present JSON part", async () => {
      const c = await unixPlaces();
      const row = await putPlace(c, "b6-options", "Payload");
      c.send(call(127, 1, 0, { method: "places.get", id: row.id }));
      c.send(hold(2, PREF, { key: "pi.chrome.theme" }));
      c.send(call(128, 2, 0, { version: 1, value: "light" }));
      const present = await c.frame(W.result);
      eq([present.uint(), present.uint(), present.jsonPart()], [127, 1, row]);
      present.done();
      await c.bound(2);
      const [changed] = await c.states();
      eq(changed.members.get(0), [["r", { version: 1, value: "light" }]]);
      const absent = await c.frame(W.result);
      eq([absent.uint(), absent.uint()], [128, 0]);
      absent.done();
    });
    await run("[#16368] Unix mutations preserve strings across encoder buffer growth", async () => {
      const c = await unixPlaces();
      for (const n of [1_023, 1_024, 1_025, 4_095, 4_096, 4_097]) {
        const directory = paddedDirectory("a", n - 2) + "界!";
        const row = await putPlace(c, `b6-grow-${n}`, "Buffer growth", n, directory);
        eq((row as PlaceRow & { directory: string }).directory, directory);
        c.send(call(n, 1, 0, { method: "places.get", id: row.id }));
        eq((await c.result(n)).body, row);
      }
    });
    await run("[#17433] a folder refresh updates only the changed member when its count is unchanged", async () => {
      const dir = fileFixture("b6-enc-");
      writeFileSync(join(dir, "before"), "");
      const c = await local();
      const { page, status } = await folderView(c, 1, dir);
      eq(page.rows.map(row => row.name), ["before"]);
      eq(status, { kind: "read", count: 1 });
      renameSync(join(dir, "before"), join(dir, "after"));
      await callMethod(c, 1, 1, {});
      const [state] = await c.states();
      eq([state.id, [...state.members.keys()], state.failures], [1, [0], []]);
      const refreshed = applyWindowOps(page, state.members.get(0) as unknown[][], new Map());
      eq(refreshed.rows.map(row => [row.name, row.kind, row.path]), [["after", "file", join(dir, "after")]]);
      eq(refreshed.moreAfter, false);
      await c.ping();
    });
    await run("[#17448] a reconnected Unix consumer re-holds the current persisted value", async () => {
      const first = await unixPlaces();
      const row = await putPlace(first, "b6-resume", "Before disconnect");
      first.close();
      await within(first.ended, "first link close");
      const writer = await unixPlaces();
      const next = await putPlace(writer, "b6-resume-gap", "While disconnected");
      const resumed = await local();
      resumed.send(hold(130, PLACES));
      const rows = (await resumed.bound(130)).members.get(0) as PlaceRow[];
      eq(rows.filter(place => [row.id, next.id].includes(place.id)).sort((a, b) => a.id.localeCompare(b.id)), [row, next]);
      const final = await putPlace(writer, "b6-resume-new", "After reconnect");
      const [state] = await resumed.states();
      eq([state.id, state.members.get(0)], [130, [["r", final]]]);
    });
    await run("[#17450] a Follow retirement travels in the State header with its replacement member", async () => {
      const { peer } = await childrenWatch("home", [0]);
      peer.send(follow(1, 9, [1]));
      const [state] = await peer.states();
      eq([state.id, state.retired, state.fresh, [...state.members.keys()]], [1, [0], [[1, 9]], [1]]);
      await peer.ping();
    });
    await run("[#17488] an unwatched child list skips intermediate commits and starts from current rows", async () => {
      const parent = await createWorkspace("home", "Batch 6 cold list");
      const { peer, bound } = await childrenWatch(parent, []);
      ok(!bound.members.has(1));
      const gone = await createWorkspace(parent, "Transient");
      await changeWorkspace(parent, gone);
      const live = await createWorkspace(parent, "Current");
      await peer.ping();
      peer.send(follow(1, 2, [1]));
      const [state] = await peer.states();
      const [[op, page]] = state.members.get(1) as [["r", { rows: { workspace: string }[] }]];
      eq([op, state.fresh, page.rows.map(row => row.workspace)], ["r", [[1, 2]], [live]]);
    });
    await run("[#17489] refollow starts at the newest generation and older requests cannot overwrite it", async () => {
      const parent = await createWorkspace("home", "Batch 6 refollow");
      const { peer, page } = await childrenWatch(parent);
      eq(page.rows, []);
      peer.send(follow(1, 2, []));
      eq((await peer.states())[0].retired, [1]);
      const child = await createWorkspace(parent, "While unwatched");
      await peer.ping();
      peer.send(follow(1, 3, [1]));
      const [state] = await peer.states();
      const [[op, current]] = state.members.get(1) as [["r", typeof page]];
      eq([op, state.fresh, current.rows.map(row => row.workspace)], ["r", [[1, 3]], [child]]);
      peer.send(follow(1, 2, []));
      await peer.ping();
      await createWorkspace(parent, "After restoring watch");
      eq((await replayList(peer, current, 1)).rows.map(row => row.name),
        ["While unwatched", "After restoring watch"]);
    });
    await run("[#17545] a refused Call argument leaves its provider and watchers usable", async () => {
      const [writer, observer] = await Promise.all([unixPlaces(), unixPlaces()]);
      writer.send(call(1, 1, 1, { id: "b6-arg", name: "" }));
      eq(await writer.error(1), { kind: "plugin", code: "invalid_arg", message: "places.create requires non-empty 'name'" });
      await observer.ping();
      const row = await putPlace(writer, "b6-arg", "Valid", 2);
      const [state] = await observer.states();
      eq(state.members.get(0), [["r", row]]);
      await observer.ping();
    });
    await run("[#17548] unknown Release, Retry and Abort IDs do not disturb a live binding", async () => {
      const peer = await unixPlaces();
      peer.write(Buffer.concat([wire(W.release, v(100)), wire(W.retry, v(101), v(4)), wire(W.abort, v(102))]
        .map(frame => ipc(IPC.wire, frame))));
      await peer.ping();
      const row = await putPlace(peer, "b6-unknown", "Still live");
      peer.send(call(2, 1, 0, { method: "places.get", id: row.id }));
      eq((await peer.result(2)).body, row);
    });
    // Real workspace subscriptions expose persisted admission and archive changes.
    async function workspaceInfo(workspace: string) {
      const { peer, bound } = await childrenWatch(workspace, []);
      return { peer, value: bound.members.get(2) as {
        workspace: string; name: string; parent: string | null; present: boolean; kind: string;
      }, makes: bound.members.get(3) as string[] };
    }
    async function refusal(peer: Peer, id: number, method: number, body: object) {
      peer.send(call(id, 1, method, body));
      const error = await peer.error(id);
      eq([error.kind, error.code], ["plugin", "invalid_request"]);
      ok(typeof error.message === "string" && error.message.length > 0);
      return error.message as string;
    }
    await run("[case-11483] removing a direct child workspace updates the held children", async () => {
      const root = await createWorkspace("home", "Batch 6 removal");
      const middle = await createWorkspace(root, "Middle");
      const leaf = await createWorkspace(middle, "Leaf");
      const { peer, page } = await childrenWatch(root);
      eq(page.rows.map(row => row.workspace), [middle]);
      const writer = await workspacePeer(root);
      eq(await callMethod(writer, 1, 4, { workspace: middle }), undefined);
      eq((await replayList(peer, page, 1)).rows, []);
      eq((await workspaceInfo(leaf)).value.present, false);
    });
    await run("[case-11514] Archive refuses a target outside the held parent's direct children", async () => {
      const root = await createWorkspace("home", "Batch 6 wrong parent");
      const middle = await createWorkspace(root, "Direct child");
      const leaf = await createWorkspace(middle, "Grandchild");
      const writer = await workspacePeer(root);
      await refusal(writer, 1, 0, { workspace: leaf, archived: true });
      eq((await workspaceInfo(leaf)).value.present, true);
      await changeWorkspace(middle, leaf, true);
      eq((await workspaceInfo(leaf)).value.present, false);
    });
    await run("[case-11518] a live children Hold loses an archived child and sees its restore", async () => {
      const root = await createWorkspace("home", "Batch 6 archive visibility");
      const a = await createWorkspace(root, "A");
      const b = await createWorkspace(root, "B");
      const { peer, page } = await childrenWatch(root);
      eq(page.rows.map(row => row.workspace), [a, b]);
      await changeWorkspace(root, a, true);
      const paths = new Map<number, string[]>();
      const archived = await replayList(peer, page, 1, paths);
      eq(archived.rows.map(row => row.workspace), [b]);
      await changeWorkspace(root, a, false);
      eq((await replayList(peer, archived, 1, paths)).rows.map(row => row.workspace), [a, b]);
      await peer.ping();
    });
    await run("[#11525] a held workspace lists just its present direct children", async () => {
      const root = await createWorkspace("home", "Batch 6 own children");
      const child = await createWorkspace(root, "Direct");
      await createWorkspace(child, "Nested");
      await createWorkspace("home", "Batch 6 unrelated");
      const { page, peer } = await childrenWatch(root);
      eq(page.rows.map(row => [row.workspace, row.name]), [[child, "Direct"]]);
      eq(page.moreAfter, false);
      await peer.ping();
    });
    await run("[#11527] a workspace Hold with no followed children releases cleanly", async () => {
      const root = await createWorkspace("home", "Batch 6 unwatched");
      const { peer, bound } = await childrenWatch(root, []);
      ok(!bound.members.has(1));
      peer.send(wire(W.release, v(1)));
      await peer.ping();
      const child = await createWorkspace(root, "After Release");
      await peer.ping();
      peer.send(hold(1, WORKSPACE, { workspace: root }, [1]));
      const current = (await peer.bound(1)).members.get(1) as { rows: { workspace: string }[] };
      eq(current.rows.map(row => row.workspace), [child]);
    });
    await run("[case-11528] workspace info exposes its parent separately from its activity", async () => {
      const root = await createWorkspace("home", "Batch 6 metadata");
      const child = await createWorkspace(root, "Child metadata");
      const home = await childrenWatch("home", [0]);
      eq((home.bound.members.get(2) as { parent: unknown }).parent, null);
      const { bound } = await childrenWatch(child, [0]);
      const info = bound.members.get(2) as { workspace: string; parent: string; name: string };
      eq([info.workspace, info.parent, info.name], [child, root, "Child metadata"]);
      const activity = bound.members.get(0) as { attention: string; touchedAt: number };
      eq(activity.attention, "none");
      ok(Number.isSafeInteger(activity.touchedAt));
      ok(!Object.hasOwn(activity, "parent") && !Object.hasOwn(info, "touchedAt"));
    });
    await run("[case-10445] a session's make offers omit workspace kinds and its held Call refuses them", async () => {
      const root = await createWorkspace("home", "Batch 6 leaf offers");
      const session = await createWorkspace(root, "Session leaf", "pi.sessions.session");
      const leaf = await workspaceInfo(session);
      eq(leaf.value.kind, "pi.sessions.session");
      ok(!leaf.makes.includes("pi.things.folder"));
      await refusal(leaf.peer, 1, 2, { kind: "pi.things.folder", name: "In a leaf", input: {} });
      eq((await childrenWatch(session)).page.rows, []);
      ok((await workspaceInfo(root)).makes.includes("pi.things.folder"));
    });
    await run("[#9859] restoring a parent preserves the independently archived child", async () => {
      const root = await createWorkspace("home", "Batch 6 archive parent");
      const parent = await createWorkspace(root, "Parent");
      const earlier = await createWorkspace(parent, "Earlier archive");
      const live = await createWorkspace(parent, "Live at parent archive");
      await changeWorkspace(parent, earlier, true);
      const previous = (await heldArchive(parent)).page.rows;
      eq(previous.map(row => row.workspace), [earlier]);
      await changeWorkspace(root, parent, true);
      await changeWorkspace(root, parent, false);
      eq((await heldArchive(parent)).page.rows, previous);
      eq((await childrenWatch(parent)).page.rows.map(row => row.workspace), [live]);
    });
    await run("[#9880] an unrelated workspace commit leaves the held archive unchanged", async () => {
      const root = await createWorkspace("home", "Batch 6 scoped archive");
      const child = await createWorkspace(root, "Inside");
      const other = await createWorkspace("home", "Batch 6 outside archive");
      const outside = await createWorkspace(other, "Outside");
      const { peer, page } = await heldArchive(root);
      eq(page.rows, []);
      await changeWorkspace(other, outside, true);
      await peer.ping();
      await changeWorkspace(root, child, true);
      const next = await replayList(peer, page);
      eq(next.rows.map(row => row.workspace), [child]);
      await peer.ping();
    });
    await run("[#9884] archiving and restoring emit one coherent delta each to the open archive list", async () => {
      const root = await createWorkspace("home", "Batch 6 archive changes");
      const child = await createWorkspace(root, "Archived");
      const { peer, page } = await heldArchive(root);
      await changeWorkspace(root, child, true);
      const paths = new Map<number, string[]>();
      const next = await replayList(peer, page, 0, paths);
      eq(next.rows.map(row => [row.workspace, row.parent]), [[child, root]]);
      await peer.ping();
      await changeWorkspace(root, child, false);
      eq((await replayList(peer, next, 0, paths)).rows, []);
      await peer.ping();
    });
    await run("[case-9886] the archive list includes nested archived roots newest first", async () => {
      const root = await createWorkspace("home", "Batch 6 newest archive");
      const parent = await createWorkspace(root, "Parent");
      const nested = await createWorkspace(parent, "Earlier nested");
      const recent = await createWorkspace(root, "Recent direct");
      await changeWorkspace(parent, nested, true);
      await changeWorkspace(root, recent, true);
      const { page } = await heldArchive(root);
      eq(page.rows.map(row => [row.workspace, row.parent]), [[recent, root], [nested, parent]]);
      ok(page.rows[0].archivedAt >= page.rows[1].archivedAt);
      eq(page.moreAfter, false);
    });
    const archivedPlaceContract: Contract = ["pi.things.archived-place", 1, "fef26bc85975f71f"];
    await run("[case-9898] ArchivedPlace gives parent and name only for a visible archived row", async () => {
      const root = await createWorkspace("home", "Batch 6 archived place");
      const archived = await createWorkspace(root, "Archived");
      const live = await createWorkspace(root, "Live");
      await changeWorkspace(root, archived, true);
      eq((await heldArchive(root)).page.rows.map(row => row.workspace), [archived]);
      const peer = await local();
      peer.send(hold(1, archivedPlaceContract, { workspace: archived }));
      eq([...(await peer.bound(1)).members.values()], ["Archived", root]);
      for (const workspace of [live, "b6-no-workspace"]) {
        peer.send(hold(2, archivedPlaceContract, { workspace }));
        await failedHold(peer, 2, 3, "unavailable");
      }
      await peer.ping();
    });
    // The Files provider consumes real paths and returns its results over Unix.
    await run("[case-2332] a Files Hold with Use lists, inspects, and reads its folder", async () => {
      const dir = fileFixture("b6-use-");
      const path = join(dir, "note.txt");
      writeFileSync(path, "read me");
      const peer = await filesPeer();
      const { page } = await folderView(peer, 2, dir);
      eq(page.rows.map(row => [row.name, row.kind, row.path]), [["note.txt", "file", path]]);
      const stat = await callMethod(peer, 1, 5, { path }) as { path: string; kind: string };
      eq([stat.path, stat.kind], [path, "file"]);
      eq(await callMethod(peer, 2, 9, { path }), { kind: "text", text: "read me", size: 7 });
    });
    await run("[case-2345] folder and completion Calls resolve a typed path through its symlink", async () => {
      const dir = fileFixture("b6-path-");
      const target = join(dir, "target");
      mkdirSync(join(target, "sub"), { recursive: true });
      writeFileSync(join(target, "note.txt"), "");
      const alias = join(dir, "alias");
      symlinkSync(target, alias);
      const peer = await filesPeer();
      eq(await callMethod(peer, 1, 4, { path: alias + "/sub/.." }), target);
      eq(await callMethod(peer, 2, 1, { folder: alias + "/sub/../", prefix: "no" }),
        { folder: target, partial: false, entries: [{ name: "note.txt", kind: "file" }] });
    });
    await run("[case-2347] making a folder through an existing file fails without mutating it", async () => {
      const dir = fileFixture("b6-make-");
      const path = join(dir, "block");
      writeFileSync(path, "unchanged");
      const peer = await filesPeer();
      await refusal(peer, 1, 6, { path: path + "/missing/child" });
      eq(readFileSync(path, "utf8"), "unchanged");
      eq((await folderView(peer, 2, dir)).page.rows.map(row => row.name), ["block"]);
    });
    await run("[case-2349] nearest-folder refuses a file or dangling symlink on the path", async () => {
      const dir = fileFixture("b6-near-");
      const path = join(dir, "block");
      const dangling = join(dir, "dangling");
      writeFileSync(path, "keep");
      symlinkSync(join(dir, "target-absent"), dangling);
      const peer = await filesPeer();
      await refusal(peer, 1, 7, { path: path + "/child" });
      await refusal(peer, 2, 7, { path: dangling + "/child" });
      eq(await callMethod(peer, 3, 7, { path: dir + "/future/child" }), { missing: ["future", "child"] });
    });
    await run("[case-2350] make and nearest-folder refuse a Windows drive spelling on Unix", async () => {
      const peer = await filesPeer();
      for (const [id, method] of [[1, 6], [2, 7]]) {
        eq(await refusal(peer, id, method, { path: "Q:\\b6-example\\nested" }), "An absolute path is required");
      }
      await peer.ping();
    });
    await run("[#2351] file entry and named lookup resolve an alias to the same file identity", async () => {
      const dir = fileFixture("b6-alias");
      mkdirSync(join(dir, "items"));
      const path = join(dir, "items", "original");
      writeFileSync(path, "same file");
      const alias = join(dir, "alias");
      symlinkSync(path, alias);
      const peer = await filesPeer();
      const expected = await callMethod(peer, 1, 5, { path }) as { path: string };
      eq(expected.path, path);
      eq(await callMethod(peer, 2, 5, { path: alias }), expected);
      eq(await callMethod(peer, 3, 3, { path: dir, name: "alias" }), { kind: "present", entry: expected });
    });
    type FileMatch = { path: string; kind: string; score: number };
    async function findFiles(folder: string, query: string, only?: "folders") {
      const peer = await filesPeer();
      return await callMethod(peer, 1, 11, { folder, query, only }) as { partial: boolean; files: FileMatch[] };
    }
    await run("[#2322] file search prunes node_modules while matching a project file", async () => {
      const dir = fileFixture("b6-deps-");
      for (const folder of ["node_modules", "src"]) {
        mkdirSync(join(dir, folder));
        writeFileSync(join(dir, folder, "magnet.ts"), "");
      }
      const { files, partial } = await findFiles(dir, "magnet");
      eq(files.map(file => [file.path, file.kind]), [["src/magnet.ts", "file"]]);
      eq(partial, false);
    });
    await run("[#2323] a fresh Unix search finds nested fixtures directly on disk", async () => {
      const dir = fileFixture("b6-disk-");
      const { files: before } = await findFiles(dir, "zircon");
      eq(before, []);
      mkdirSync(join(dir, "nested", "deep"), { recursive: true });
      writeFileSync(join(dir, "nested", "deep", "zircon.txt"), "");
      const { files: after, partial } = await findFiles(dir, "zircon");
      eq(after.map(file => [file.path, file.kind]), [["nested/deep/zircon.txt", "file"]]);
      eq(partial, false);
    });
    await run("[#2140] a dotted query restores the dotted match to the top of file search", async () => {
      const dir = fileFixture("b6-dots-");
      for (const name of [".fixture", "fixture"]) writeFileSync(join(dir, name), "");
      eq((await findFiles(dir, "fixture")).files.map(file => file.path), ["fixture", ".fixture"]);
      eq((await findFiles(dir, ".fixture")).files.map(file => file.path), [".fixture", "fixture"]);
    });
    await run("[#2141] folder search includes matching ancestor folders in shallow-first order", async () => {
      const dir = fileFixture("b6-find-");
      mkdirSync(join(dir, "sample", "nested"), { recursive: true });
      writeFileSync(join(dir, "sample", "nested", "sample.md"), "");
      const { files } = await findFiles(dir, "sample", "folders");
      eq(files.map(file => [file.path, file.kind]), [["sample", "directory"], ["sample/nested", "directory"]]);
    });
    await run("[#2143] the File search Wire reply carries non-increasing relevance scores", async () => {
      const dir = fileFixture("b6-rank-");
      mkdirSync(join(dir, "nest"));
      for (const path of ["hit", "hit-exact.md", "nest/a-hit.txt"]) writeFileSync(join(dir, path), "");
      const { files, partial } = await findFiles(dir, "hit");
      eq(partial, false);
      eq(files.map(file => file.path).sort(), ["hit", "hit-exact.md", "nest/a-hit.txt"]);
      const scores = files.map(file => file.score);
      ok(scores.every(Number.isFinite));
      eq(scores, [...scores].sort((a, b) => b - a));
      ok(scores[0] > scores[2]);
    });
    await run("[#17552] one preferences commit reaches three Holds in one State frame", async () => {
      const peer = await local();
      const ids = [1, 130, 240];
      for (const id of ids) {
        peer.send(hold(id, PREF, { key: "pi.chrome.theme" }));
        await peer.bound(id);
      }
      const value = { version: 1, value: "dark" };
      peer.send(call(1, 1, 0, value));
      eq((await peer.states()).map(state => [state.id, [...state.members]]),
        ids.map(id => [id, [[0, [["r", value]]]]]));
      eq((await peer.result(1)).body, undefined);
      await peer.ping();
    });
    // Mega-Batch 7: native provider snapshots, projection deltas and Unix framing.
    function pipeline(peer: Awaited<ReturnType<typeof local>>, ...frames: Buffer[]) {
      peer.write(Buffer.concat(frames.map(frame => ipc(IPC.wire, frame))));
    }
    await run("[#16277] the first Unix Wire answer advertises the daemon incarnation and version six", async () => {
      const [a, b] = await Promise.all([local(false), local(false)]);
      pipeline(a, hello(), hold(128, PLACES));
      pipeline(b, hello(), hold(129, PLACES));
      const [first, second] = await Promise.all([a.frame(W.hello), b.frame(W.hello)]);
      eq([first.uint(), second.uint()], [6, 6]);
      const incarnation = first.raw(16);
      ok(incarnation.some(byte => byte !== 0));
      eq(second.raw(16), incarnation);
      eq(first.uint(), second.uint());
      first.done();
      second.done();
      await Promise.all([a.bound(128), b.bound(129)]);
    });
    await run("[#16308] split and coalesced Unix messages are delivered in order across the handshake", async () => {
      const peer = await local(false);
      const greeting = ipc(IPC.wire, hello());
      const request = ipc(IPC.wire, hold(153, PLACES));
      peer.write(greeting.subarray(0, 5));
      peer.write(Buffer.concat([greeting.subarray(5), request.subarray(0, 15)]));
      peer.write(Buffer.concat([request.subarray(15), ipc(IPC.wire, wire(W.ping))]));
      const reply = await peer.frame(W.hello);
      eq(reply.uint(), 6);
      reply.raw(16);
      reply.uint();
      reply.done();
      await peer.bound(153);
      (await peer.frame(W.pong)).done();
    });
    await run("[#16364] a Hold without its address has no provider and ends the incomplete Wire exchange", async () => {
      const incomplete = wire(W.hold, v(1), text(PLACES[0]), v(PLACES[1]), Buffer.alloc(8), part({}));
      await rejectedUnixFrame(incomplete);
      await unixPlaces();
    });
    await run("[#16365] Retry accepts only an explicit hop budget from one through sixteen", async () => {
      const peer = await local();
      for (const hops of [1, 16]) peer.send(wire(W.retry, v(1), v(hops)));
      await peer.ping();
      for (const budget of [Buffer.alloc(0), v(0), v(17)]) {
        await rejectedUnixFrame(wire(W.retry, v(1), budget));
      }
    });
    await run("[#17590] an authenticated browser announces the default call window beside an active Unix connection", async () => {
      const [browser, native] = await Promise.all([web(false), local(false)]);
      const incarnation = await native.greet();
      browser.send(hello());
      const frame = await browser.frame(W.hello);
      eq(frame.uint(), 6);
      eq(frame.raw(16).toString("hex"), incarnation);
      eq(frame.uint(), 10_000);
      frame.done();
      await native.ping();
    });

    const rolesContract: Contract = ["pi.things.role-places", 1, "8002bb81f62ade82"];
    const locateContract: Contract = ["pi.things.locate", 1, "d0828a64fe3f96ab"];
    const thingsListContract: Contract = ["pi.things.things-list", 1, "8259ed8b1441fe36"];
    const documentContract: Contract = ["pi.markdown-documents.document", 1, "009b45c831d22a5f"];
    const fileContract: Contract = ["pi.files.file", 1, "b2c3699404c1f2eb"];
    async function readMember<T>(contract: Contract, params: object, member = 0) {
      const peer = await local();
      peer.send(hold(1, contract, params));
      const bound = await peer.bound(1);
      ok(bound.members.has(member));
      return { peer, value: bound.members.get(member) as T };
    }
    type RoleRow = { workspace: string; name: string; kind: string; role: string;
      path: { workspace: string; name: string }[];
      activity?: { madeAt: number; touchedAt: number; attention: string } };
    async function rolePlaces(under: string, params = {}) {
      return readMember<{ rows: RoleRow[]; moreAfter: boolean }>(rolesContract, { under, ...params });
    }
    type Location = { kind: string; placement: string; path: { workspace: string; name: string; present: boolean }[];
      row: { workspace: string; name: string; thing?: string } };
    async function locate(workspace: string, params = {}) {
      return readMember<Location>(locateContract, { workspace, ...params });
    }
    async function renameWorkspace(workspace: string, name: string) {
      const peer = await workspacePeer(workspace);
      peer.send(call(1, 1, 6, { name }));
      eq((await peer.result(1)).body, undefined);
    }
    await run("[#11529] the empty workspace key binds Pi's canonical workspace identity", async () => {
      const [alias, canonical] = await Promise.all([workspaceInfo(""), workspaceInfo("home")]);
      eq(alias.value, canonical.value);
      eq([alias.value.workspace, alias.value.kind, alias.value.parent, alias.value.present],
        ["home", "pi.things.pi", null, true]);
    });
    await run("[#11540] removing an ancestor clears the descendant's live path in the same mutation", async () => {
      const root = await createWorkspace("home", "Batch 7 removed path");
      const child = await createWorkspace(root, "Nested");
      const leaf = await createWorkspace(child, "Leaf");
      const { peer, value } = await locate(leaf);
      eq(value.path.slice(-3).map(step => step.workspace), [root, child, leaf]);
      await changeWorkspace(root, child);
      const [state] = await peer.states();
      eq(state.members.get(0), [["r", { kind: "denied" }]]);
      eq((await locate(leaf)).value, { kind: "denied" });
    });
    await run("[#11013] RolePlaces filters its subtree by workspace kind", async () => {
      const root = await createWorkspace("home", "Batch 7 kind filter");
      const nested = await createWorkspace(root, "Plain folder");
      const a = await createWorkspace(root, "Session one", "pi.sessions.session");
      const b = await createWorkspace(nested, "Session two", "pi.sessions.session");
      const { value } = await rolePlaces(root, { kind: "pi.sessions.session" });
      eq(value.rows.map(row => row.workspace), [a, b].sort());
      eq(value.rows.map(row => row.kind), ["pi.sessions.session", "pi.sessions.session"]);
    });
    await run("[#11014] RolePlaces makes filters out a session leaf even with inherited access", async () => {
      const root = await createWorkspace("home", "Batch 7 make filter");
      const folder = await createWorkspace(root, "Folder");
      await createWorkspace(root, "Session leaf", "pi.sessions.session");
      const { value } = await rolePlaces(root, { makes: "pi.things.folder" });
      eq(value.rows.map(row => row.workspace).sort(), [root, folder].sort());
      eq(value.rows.map(row => row.kind), ["pi.things.folder", "pi.things.folder"]);
    });
    await run("[#11019] renaming a held RolePlaces branch patches the descendant path and leaves the sibling unchanged", async () => {
      const root = await createWorkspace("home", "Batch 7 rename path");
      const branch = await createWorkspace(root, "Before");
      const leaf = await createWorkspace(branch, "Leaf");
      const sibling = await createWorkspace(root, "Elsewhere");
      const { peer, value } = await rolePlaces(root);
      await renameWorkspace(branch, "After");
      const after = await replayList(peer, value);
      eq(after.rows.find(row => row.workspace === sibling), value.rows.find(row => row.workspace === sibling));
      eq(after.rows.find(row => row.workspace === leaf)?.path.slice(-3).map(step => [step.workspace, step.name]),
        [[root, "Batch 7 rename path"], [branch, "After"], [leaf, "Leaf"]]);
      eq(after, (await rolePlaces(root)).value);
    });
    await run("[#11025] a held activity-enabled RolePlaces watches changes to the row's timestamps", async () => {
      const root = await createWorkspace("home", "Batch 7 activity");
      const { peer, value } = await rolePlaces(root, { activity: true });
      eq(value.rows.length, 1);
      const before = value.rows[0].activity!;
      eq(before.attention, "none");
      ok(before.madeAt > 0 && before.touchedAt >= before.madeAt);
      await Bun.sleep(5);
      await renameWorkspace(root, "Renamed with activity");
      const [state] = await peer.states();
      ok(JSON.stringify(state.members.get(0)).includes("touchedAt"));
      const updated = (await rolePlaces(root, { activity: true })).value.rows[0].activity!;
      eq([updated.madeAt, updated.attention], [before.madeAt, "none"]);
      ok(updated.touchedAt > before.touchedAt);
    });
    await run("[#11026] a RolePlaces view without activity leaves activity out of each projected row", async () => {
      const root = await createWorkspace("home", "Batch 7 no activity");
      await createWorkspace(root, "Nested");
      const { value } = await rolePlaces(root);
      eq(value.rows.length, 2);
      ok(value.rows.every(row => !Object.hasOwn(row, "activity")));
      const withActivity = (await rolePlaces(root, { activity: true })).value;
      eq(withActivity.rows.map(({ activity, ...row }) => row), value.rows);
      ok(withActivity.rows.every(row => row.activity?.attention === "none"));
    });
    await run("[case-11605] archiving a folder removes its sessions together from a held RolePlaces view", async () => {
      const root = await createWorkspace("home", "Batch 7 session view");
      const folder = await createWorkspace(root, "Archivable folder");
      const sessions = await Promise.all(["First", "Second"].map(name => createWorkspace(folder, name, "pi.sessions.session")));
      const { peer, value } = await rolePlaces(root, { kind: "pi.sessions.session" });
      eq(value.rows.map(row => row.workspace).sort(), sessions.sort());
      await changeWorkspace(root, folder, true);
      const paths = new Map<number, string[]>();
      const archived = await replayList(peer, value, 0, paths);
      eq(archived.rows, []);
      await changeWorkspace(root, folder, false);
      eq((await replayList(peer, archived, 0, paths)).rows, value.rows);
    });
    await run("[#9890] ArchiveList reports the archived root and does not list descendants as independent archives", async () => {
      const root = await createWorkspace("home", "Batch 7 archive forest");
      const parent = await createWorkspace(root, "Archived root");
      const branch = await createWorkspace(parent, "Branch");
      await createWorkspace(branch, "Leaf", "pi.sessions.session");
      await changeWorkspace(root, parent, true);
      const { page } = await heldArchive(root);
      eq(page.rows.map(row => [row.workspace, row.parent]), [[parent, root]]);
      eq(page.moreAfter, false);
    });
    await run("[#10389] Locate attaches the workspace placement tag to the returned row", async () => {
      const root = await createWorkspace("home", "Batch 7 located");
      const child = await createWorkspace(root, "Located child");
      const { value } = await locate(child);
      eq([value.kind, value.placement, value.row.workspace, value.row.name], ["ready", "workspace", child, "Located child"]);
      eq(value.path.slice(-2).map(step => [step.workspace, step.present]), [[root, true], [child, true]]);
    });
    await run("[#10397] a held Locate refreshes on rename and loses its row when the workspace goes away", async () => {
      const root = await createWorkspace("home", "Batch 7 locate parent");
      const child = await createWorkspace(root, "Old name");
      const { peer } = await locate(child);
      await renameWorkspace(child, "Current name");
      const [renamed] = await peer.states();
      eq(renamed.id, 1);
      ok(JSON.stringify(renamed.members.get(0)).includes("Current name"));
      const fresh = await locate(child);
      eq(fresh.value.row.name, "Current name");
      await changeWorkspace(root, child);
      const [gone] = await peer.states();
      eq(gone.members.get(0), [["r", { kind: "denied" }]]);
    });
    await run("[#10306] a ThingsList for the empty workspace key lists the root's things", async () => {
      const thing = await createThing(instructions, "Batch 7 root instructions", { text: "Root content" });
      const options = { kind: instructions[0], from: "here" };
      type Rows = { rows: { thing: string; name: string }[] };
      const [alias, canonical] = await Promise.all(["", "home"].map(workspace =>
        readMember<Rows>(thingsListContract, { workspace, ...options })));
      eq(alias.value, canonical.value);
      eq(alias.value.rows.filter(row => row.thing === thing).map(row => row.name), ["Batch 7 root instructions"]);
    });
    await run("[#11374] typed Make returns distinct workspace and thing identities consumed by later Holds", async () => {
      const [workspace, thing] = await Promise.all([
        createWorkspace("home", "Batch 7 typed workspace"),
        createThing(instructions, "Batch 7 typed instructions", { text: "typed data" }),
      ]);
      eq((await workspaceInfo(workspace)).value.name, "Batch 7 typed workspace");
      eq((await thingPeer(instructions, thing)).bound.members.get(1), "typed data");
    });

    await run("[case-2356] a held folder alias resolves its target after the missing directory is created", async () => {
      const dir = fileFixture("b7flnk-");
      const target = join(dir, "target");
      const alias = join(dir, "alias");
      symlinkSync(target, alias);
      const peer = await local();
      const { page, status } = await folderView(peer, 1, alias);
      eq([page.rows, status.kind], [[], "failed"]);
      mkdirSync(target);
      writeFileSync(join(target, "found.md"), "new");
      await peer.ping();
      peer.send(call(2, 1, 1));
      await peer.result(2);
      const [state] = await peer.states();
      eq(state.id, 1);
      const patch = state.members.get(0) as unknown[][];
      eq(applyWindowOps(page, patch, new Map()).rows.map(row => [row.name, row.path]),
        [["found.md", join(target, "found.md")]]);
    });
    async function mimeTypes(names: string[]) {
      const dir = fileFixture("b7mime-");
      const peer = await local();
      const mime: (string | undefined)[] = [];
      for (const [i, name] of names.entries()) {
        const path = join(dir, name);
        writeFileSync(path, "");
        peer.send(hold(i + 1, fileContract, { path, workspace: "home", machine: "local" }));
        const { members } = await peer.bound(i + 1);
        const info = members.get(0) as { kind: string; entry: { name: string; mimeType?: string } };
        eq([info.kind, info.entry.name], ["found", name]);
        mime.push(info.entry.mimeType);
      }
      return mime;
    }
    await run("[#2207] File Holds give picture MIME types for mixed-case extensions", async () => {
      eq(await mimeTypes(["photo.JpEg", "image.PNG", "picture.WeBp"]), ["image/jpeg", "image/png", "image/webp"]);
    });
    await run("[#2208] File Holds distinguish audio and video extensions", async () => {
      eq(await mimeTypes(["sound.mp3", "movie.mp4"]), ["audio/mpeg", "video/mp4"]);
    });
    await run("[#2211] a dotfile named like an extension has no media type", async () => {
      eq(await mimeTypes([".png", ".mp4"]), [undefined, undefined]);
    });
    await run("[#2212] a File Hold uses only the last extension", async () => {
      eq(await mimeTypes(["note.png.Mp4", "photo.jpg.backup"]), ["video/mp4", undefined]);
    });
    await run("[#2213] an uppercase HTML extension is typed by a File Hold", async () => {
      eq(await mimeTypes(["index.HTML", "other.HtM"]), ["text/html", "text/html"]);
    });

    async function makeDocument(name: string, markdown?: string) {
      const thing = await createThing(documentContract, name, markdown === undefined ? {} : { markdown });
      return { thing, ...(await thingPeer(documentContract, thing)) };
    }
    async function editDocument(peer: Peer, id: number, edits: { old: string; new: string }[]) {
      eq(await callMethod(peer, id, 0, { edits }), undefined);
      const [state] = await peer.states();
      eq(state.id, 1);
      ok(state.members.size > 0);
    }
    // apps/roam/plugins/markdown-documents/test/server.test.ts:191-220,235-247
    async function documentRefusal(peer: Peer, id: number, method: number, body: object,
      key: "tooLarge" | "textNotUnique" | "textNotFound", markdown?: string) {
      peer.send(call(id, 1, method, body));
      const error = await peer.error(id);
      eq([error.kind, error.code], ["plugin", "invalid"]);
      eq(error.details.message, {
        namespace: key === "tooLarge" ? "pi.markdown-documents" : "pi.things", key, params: [],
      });
      if (key === "tooLarge") {
        ok(markdown);
        const bytes = Buffer.byteLength(markdown);
        eq(error.message, `markdown-documents: the document is ${(bytes / 1024 / 1024).toFixed(1)} MiB (${bytes} bytes of UTF-8); at most 2 MiB`);
      } else {
        ok(typeof error.message === "string" && error.message.length > 0);
      }
    }
    await run("[case-3290] document Make, replacement and edit enforce the two-MiB UTF-8 bound", async () => {
      const value = "界".repeat(Math.floor((2 * 1024 * 1024) / 3));
      const workspace = await workspacePeer("home");
      for (const [i, markdown] of [value + "界", value + "😀"].entries()) {
        await documentRefusal(workspace, i + 1, 1, { kind: documentContract[0], name: "Too large", input: { markdown } }, "tooLarge", markdown);
      }
      const { peer } = await makeDocument("Batch 7 bounded doc", "replace-me");
      const markdown = value + "界";
      await documentRefusal(peer, 1, 3, { markdown }, "tooLarge", markdown);
      await documentRefusal(peer, 2, 0, { edits: [{ old: "replace-me", new: markdown }] }, "tooLarge", markdown);
      eq(await callMethod(peer, 3, 1, {}), { markdown: "replace-me" });
    });
    await run("[case-3288] a document edit applies exact matches in order and rejects a batch atomically", async () => {
      const { peer } = await makeDocument("Batch 7 edit order", "alpha beta alpha");
      await editDocument(peer, 1, [{ old: "beta", new: "middle" }, { old: "alpha middle", new: "first" }]);
      eq(await callMethod(peer, 2, 1, {}), { markdown: "first alpha" });
      await documentRefusal(peer, 3, 0, { edits: [{ old: "first", new: "changed" }, { old: "absent", new: "never" }] }, "textNotFound");
      eq(await callMethod(peer, 4, 1, {}), { markdown: "first alpha" });
    });
    await run("[#3308] a document made without Markdown opens with empty text", async () => {
      const { peer } = await makeDocument("Batch 7 empty document");
      eq(await callMethod(peer, 1, 1, {}), { markdown: "" });
    });
    await run("[#3309] a second editor's disjoint edit preserves the first editor's committed change", async () => {
      const { thing, peer } = await makeDocument("Batch 7 disjoint edits", "one and two");
      const second = (await thingPeer(documentContract, thing)).peer;
      eq(await callMethod(second, 1, 1, {}), { markdown: "one and two" });
      await editDocument(peer, 1, [{ old: "one", new: "first" }]);
      eq((await second.states())[0].id, 1);
      await editDocument(second, 2, [{ old: "two", new: "second" }]);
      eq((await peer.states())[0].id, 1);
      eq(await callMethod(peer, 2, 1, {}), { markdown: "first and second" });
    });
    await run("[#3310] concurrent edits from separate Unix clients both persist", async () => {
      const { thing, peer } = await makeDocument("Batch 7 concurrent edits", "left and right");
      const second = (await thingPeer(documentContract, thing)).peer;
      peer.send(call(1, 1, 0, { edits: [{ old: "left", new: "west" }] }));
      second.send(call(1, 1, 0, { edits: [{ old: "right", new: "east" }] }));
      await Promise.all([peer, second].map(async editor => {
        // Either commit can reach this observer before its own Result.
        for (let i = 0; i < 3; i++) {
          const packet = await editor.inbox.read();
          eq(packet.type, IPC.wire);
          const frame = new Reader(packet.body);
          if (frame.raw(1)[0] === W.result) {
            eq([frame.uint(), frame.uint()], [1, 0]);
            frame.done();
            return;
          }
          eq(packet.body[0], W.state);
          eq(frame.list(() => decodeState(frame).id), [1]);
          frame.done();
          editor.send(wire(W.ack));
        }
        throw new Error("missing edit Result after both document States");
      }));
      const fresh = (await thingPeer(documentContract, thing)).peer;
      eq(await callMethod(fresh, 2, 1, {}), { markdown: "west and east" });
    });
    await run("[#3311] an ambiguous document edit is refused and leaves the original text", async () => {
      const { peer } = await makeDocument("Batch 7 ambiguous edit", "same and same");
      await documentRefusal(peer, 1, 0, { edits: [{ old: "same", new: "different" }] }, "textNotUnique");
      eq(await callMethod(peer, 2, 1, {}), { markdown: "same and same" });
    });
    await run("[#11408] the first text open returns the document's make input", async () => {
      const markdown = "# Title\n\nText from Make 😀";
      const { peer } = await makeDocument("Batch 7 initial text", markdown);
      const value = await callMethod(peer, 1, 2, {}) as { snapshot: { text: string; ids: { signedCounts: number[] } } };
      eq([value.snapshot.text, value.snapshot.ids.signedCounts], [markdown, [markdown.length]]);
    });
    await run("[#5168] indexed CJK words match inside a sentence and preserve the original excerpt", async () => {
      const { index, matches } = await searchPeer();
      const value = "前に東京へ行った。上海和首尔也在计划中。";
      await index("b7-cjk", 0, 1, value);
      for (const term of ["東京", "上海", "首尔"]) {
        eq((await matches("b7-cjk", term)).map(row => row.snippet), [value]);
      }
    });
    await run("[#5169] inserting whitespace or punctuation between CJK characters prevents a contiguous match", async () => {
      const { index, matches } = await searchPeer();
      await index("b7-cjk-gap", 0, 1, "東 京 と 東、京");
      eq(await matches("b7-cjk-gap", "東京"), []);
      await index("b7-cjk-gap", 1, 2, "東京駅を出発した");
      eq((await matches("b7-cjk-gap", "東京")).map(row => row.entry), [2]);
    });
    await run("[#5174] independent conversation scans retain separate bookmarks and exact hit targets", async () => {
      const { index, bookmark, matches } = await searchPeer();
      const session = "b7-conversations";
      for (const [conversation, entry] of [[1, 4], [2, 7], [3, 9]]) {
        eq((await index(session, 0, entry, "zircon pendulum", entry, conversation)).through, entry);
      }
      eq(await Promise.all([1, 2, 3].map(async id => (await bookmark(session, id)).through)), [4, 7, 9]);
      const hits = await matches(session, "zircon");
      eq(hits.map(row => [row.conversation, row.entry]).sort(), [[1, 4], [2, 7], [3, 9]]);
    });

    // VCS Calls use a small real repository and the daemon's Git backend.
    const reviewContract: Contract = ["pi.vcs.review", 1, "0bd3683f7f9be320"];
    async function gitFixtureCommand(folder: string, ...args: string[]) {
      const child = Bun.spawn(["git", "-C", folder, ...args], { env, stdout: "pipe", stderr: "pipe" });
      try {
        const [code, stdout, stderr] = await within(Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]), "Git fixture command");
        eq(code, 0, stderr);
        return stdout.trim();
      } finally {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            try {
              await within(child.exited, "Git fixture SIGTERM", 2_000);
            } catch {
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            }
          }
        } finally {
          await child.exited;
        }
      }
    }
    async function reviewPeer() {
      return (await readMember(reviewContract, { workspace: "home" })).peer;
    }
    async function repoFixture() {
      const dir = fileFixture("b7git-");
      const git = (...args: string[]) => gitFixtureCommand(dir, ...args);
      await git("init", "-b", "main");
      await git("config", "user.email", "fixture@example.invalid");
      await git("config", "user.name", "Fixture Author");
      writeFileSync(join(dir, "base.txt"), "original\n");
      await git("add", ".");
      await git("commit", "-m", "Initial revision");
      return { dir, git, initial: await git("rev-parse", "HEAD") };
    }
    type Changes = { cut: boolean; folders: { path: string; files: number }[];
      files: { path: string; status: string; additions: number; deletions: number; binary: boolean }[] };
    function repoAt(folder: string) { return { machine: "local", folder }; }
    const working = { from: "working", to: "working" };
    async function changedFiles(peer: Peer, callId: number, dir: string, folder?: string) {
      return await callMethod(peer, callId, 2, { at: repoAt(dir), range: working, folder }) as Changes;
    }
    async function stackAt(peer: Peer, callId: number, dir: string) {
      return await callMethod(peer, callId, 9, { at: repoAt(dir) }) as {
        kind: string; stack?: { root: string; branch: string; backend: string;
          revisions: { revision: string; kind: string; title: string; author: string }[] };
      };
    }
    function makeGitFiles(dir: string, folder: string, count: number) {
      mkdirSync(join(dir, folder), { recursive: true });
      for (let i = 0; i < count; i++) writeFileSync(join(dir, folder, "file-" + i), "new\n");
    }
    await run("[#2418] a VCS Call resolves a nested working folder to its repository root", async () => {
      const { dir } = await repoFixture();
      const inside = join(dir, "src", "deep");
      mkdirSync(inside, { recursive: true });
      const peer = await reviewPeer();
      const result = await stackAt(peer, 1, inside);
      eq([result.kind, result.stack?.root], ["repository", dir]);
      eq(await stackAt(peer, 2, fileFixture("b7none")), { kind: "none" });
    });
    await run("[#2420] a working-tree range lists tracked changes and untracked files with their counts", async () => {
      const { dir } = await repoFixture();
      writeFileSync(join(dir, "base.txt"), "changed\n");
      writeFileSync(join(dir, "draft.txt"), "a\nb");
      const { files, folders, cut } = await changedFiles(await reviewPeer(), 1, dir);
      eq([folders, cut], [[], false]);
      eq(files.map(row => [row.path, row.status, row.additions, row.deletions]),
        [["base.txt", "modified", 1, 1], ["draft.txt", "added", 2, 0]]);
    });
    await run("[#2421] a committed VCS patch compares the selected commit with its parent", async () => {
      const { dir, git } = await repoFixture();
      writeFileSync(join(dir, "base.txt"), "second\n");
      await git("commit", "-am", "Second revision");
      const second = await git("rev-parse", "HEAD");
      writeFileSync(join(dir, "base.txt"), "uncommitted\n");
      const value = await callMethod(await reviewPeer(), 1, 4,
        { at: repoAt(dir), range: { from: second, to: second }, path: "base.txt" }) as { text: string; cut: boolean };
      ok(value.text.includes("\n-original\n+second\n"));
      ok(!value.text.includes("uncommitted"));
      eq(value.cut, false);
    });
    await run("[#2422] working patches compare tracked edits to HEAD and new files to an empty side", async () => {
      const { dir, git } = await repoFixture();
      writeFileSync(join(dir, "base.txt"), "landed\n");
      await git("commit", "-am", "Earlier revision");
      writeFileSync(join(dir, "base.txt"), "current\n");
      writeFileSync(join(dir, "draft.txt"), "draft\n");
      const peer = await reviewPeer();
      const patch = (id: number, path: string) => callMethod(peer, id, 4,
        { at: repoAt(dir), range: working, path }) as Promise<{ text: string; cut: boolean }>;
      const tracked = await patch(1, "base.txt");
      ok(tracked.text.includes("\n-landed\n+current\n"));
      ok(!tracked.text.includes("-original"));
      const added = await patch(2, "draft.txt");
      ok(added.text.includes("\n--- /dev/null\n+++ b/draft.txt\n"));
      ok(added.text.includes("\n+draft\n"));
      eq([tracked.cut, added.cut], [false, false]);
    });
    await run("[#2423] a VCS folder entry expands to the untracked files it groups", async () => {
      const { dir } = await repoFixture();
      makeGitFiles(dir, "generated", 100);
      const peer = await reviewPeer();
      const grouped = await changedFiles(peer, 1, dir);
      eq(grouped.folders, [{ path: "generated", files: 100 }]);
      eq(grouped.files, []);
      const expanded = await changedFiles(peer, 2, dir, "generated");
      eq(expanded.folders, []);
      eq(expanded.files.map(row => row.path).sort(),
        Array.from({ length: 100 }, (_, i) => "generated/file-" + i).sort());
    });
    await run("[#2424] a VCS range with a missing commit receives a typed Error", async () => {
      const { dir, initial } = await repoFixture();
      const peer = await reviewPeer();
      await refusal(peer, 1, 2, { at: repoAt(dir), range: { from: initial, to: "1".repeat(40) } });
      await peer.ping();
    });
    await run("[#2431] VCS does not collapse a folder containing a tracked modification", async () => {
      const { dir, git } = await repoFixture();
      mkdirSync(join(dir, "mixed"));
      const tracked = join(dir, "mixed", "tracked");
      writeFileSync(tracked, "before\n");
      await git("add", ".");
      await git("commit", "-m", "Track mixed folder");
      writeFileSync(tracked, "after\n");
      makeGitFiles(dir, "mixed", 100);
      const result = await changedFiles(await reviewPeer(), 1, dir);
      eq(result.folders, []);
      eq(result.files.length, 101);
      eq(result.files.find(row => row.path === "mixed/tracked")?.status, "modified");
    });
    await run("[#2432] a scoped VCS range groups only folders below the requested path", async () => {
      const { dir } = await repoFixture();
      makeGitFiles(dir, "root/inside", 100);
      makeGitFiles(dir, "root-other/outside", 100);
      const result = await changedFiles(await reviewPeer(), 1, dir, "root");
      eq(result.folders, [{ path: "root/inside", files: 100 }]);
      eq(result.files, []);
    });
    await run("[#2433] grouped VCS changes suppress only the grouped file rows", async () => {
      const { dir } = await repoFixture();
      makeGitFiles(dir, "generated", 100);
      writeFileSync(join(dir, "separate.txt"), "alone\n");
      const result = await changedFiles(await reviewPeer(), 1, dir);
      eq(result.folders, [{ path: "generated", files: 100 }]);
      eq(result.files.map(row => [row.path, row.status]), [["separate.txt", "added"]]);
    });
    await run("[#2434] a chain of folders is represented by its innermost VCS group", async () => {
      const { dir } = await repoFixture();
      makeGitFiles(dir, "outer/middle/inner", 100);
      const result = await changedFiles(await reviewPeer(), 1, dir);
      eq(result.folders, [{ path: "outer/middle/inner", files: 100 }]);
      eq(result.files, []);
    });
    await run("[#2435] VCS folder scope does not match a sibling with the same prefix", async () => {
      const { dir } = await repoFixture();
      makeGitFiles(dir, "build", 1);
      makeGitFiles(dir, "builder", 1);
      const result = await changedFiles(await reviewPeer(), 1, dir, "build");
      eq(result.files.map(row => row.path), ["build/file-0"]);
      eq(result.folders, []);
    });
    await run("[#7640] one VCS Hold serves the repository stack, the working files and an exact patch", async () => {
      const { dir, initial } = await repoFixture();
      writeFileSync(join(dir, "base.txt"), "edited\n");
      const peer = await reviewPeer();
      const { kind, stack } = await stackAt(peer, 1, dir);
      eq([kind, stack?.root, stack?.backend, stack?.branch], ["repository", dir, "git", "main"]);
      eq(stack?.revisions.map(row => [row.revision, row.title]), [["working", ""], [initial, "Initial revision"]]);
      eq((await changedFiles(peer, 2, dir)).files.map(file => file.path), ["base.txt"]);
      const patch = await callMethod(peer, 3, 4,
        { at: repoAt(dir), range: working, path: "base.txt" }) as { text: string; cut: boolean };
      ok(patch.text.includes("\n-original\n+edited\n"));
      eq(patch.cut, false);
    });
    await run("[#7641] a VCS Hold returns none for a real folder outside a repository", async () => {
      const peer = await reviewPeer();
      const outside = fileFixture("b7out-");
      writeFileSync(join(outside, "file"), "ordinary file");
      eq(await stackAt(peer, 1, outside), { kind: "none" });
      await peer.ping();
    });

    await run("[#14329] a deeply equal workspace view emits no State after an unrelated commit", async () => {
      const root = await createWorkspace("home", "Batch 7 unchanged view");
      const outside = await createWorkspace("home", "Batch 7 independent view");
      await createWorkspace(root, "Existing");
      const { peer, page } = await childrenWatch(root);
      await createWorkspace(outside, "Unrelated child");
      await peer.ping();
      eq((await childrenWatch(root)).page, page);
    });
    await run("[#14324] a children view uses splices for insertion, removal and shifted survivors", async () => {
      const root = await createWorkspace("home", "Batch 7 splices");
      const first = await createWorkspace(root, "First");
      const second = await createWorkspace(root, "Second");
      const { peer, page } = await childrenWatch(root);
      const third = await createWorkspace(root, "Third");
      const [afterInsert] = await peer.states();
      const insert = afterInsert.members.get(1) as unknown[][];
      ok(insert.some(op => op[0] === "p"));
      const paths = new Map<number, string[]>();
      const appended = applyWindowOps(page, insert, paths);
      eq(appended.rows.map(row => row.workspace), [first, second, third]);
      await changeWorkspace(root, first);
      const [afterRemove] = await peer.states();
      const remove = afterRemove.members.get(1) as unknown[][];
      ok(remove.some(op => op[0] === "p" && op[2] === 0 && op[3] === 1));
      eq(applyWindowOps(appended, remove, paths).rows.map(row => row.workspace), [second, third]);
    });
    await run("[#15662] a first folder page preserves its last row and exact moreAfter boundary", async () => {
      const atLimit = fileFixture("b7page-");
      for (let i = 0; i < 200; i++) writeFileSync(join(atLimit, "note-" + String(i).padStart(3, "0")), "");
      const peer = await local();
      const full = (await folderView(peer, 1, atLimit)).page;
      eq([full.rows.length, full.rows.at(-1)?.name, full.moreAfter], [200, "note-199", false]);
      writeFileSync(join(atLimit, "note-200"), "");
      const cut = (await folderView(peer, 2, atLimit)).page;
      eq(cut.rows, full.rows);
      eq(cut.moreAfter, true);
    });
    await run("[#15692] Refresh on an unchanged folder sends no list splice", async () => {
      const dir = fileFixture("b7same-");
      writeFileSync(join(dir, "same.txt"), "");
      const peer = await local();
      const view = await folderView(peer, 1, dir);
      eq(view.page.rows.map(row => row.name), ["same.txt"]);
      eq(await callMethod(peer, 1, 1, {}), undefined);
      await peer.ping();
    });
    await run("[#5173] a hit beyond a long token remains visible in the bounded snippet", async () => {
      const { index, matches } = await searchPeer();
      const session = "b7-long-token";
      await index(session, 0, 1, "x".repeat(3000) + " fern grotto");
      const [hit, ...extra] = await matches(session, "fern grotto");
      eq(extra, []);
      eq(hit.entry, 1);
      ok(hit.snippet.includes("fern grotto") && hit.snippet.length < 3000);
    });
    await run("[#5176] deleting a search session purges all scans and rejects late history", async () => {
      const { index, matches } = await searchPeer();
      const session = "b7-purged-search";
      for (const conversation of [1, 2]) await index(session, 0, 1, "granite arch", 1, conversation);
      eq((await matches(session, "granite")).length, 2);
      const peer = await local();
      peer.send(hold(1, ["things", 1, PLACES[2]]));
      await peer.bound(1);
      eq(await callMethod(peer, 1, 0, { method: "search.delete_session", session }), { ok: true });
      eq(await matches(session, "granite"), []);
      for (const [i, conversation] of [1, 2, 3].entries()) {
        eq(await callMethod(peer, i + 2, 0, { method: "search.index_retry", session, conversation,
          after: 0, through: 1, entry: 1, role: "user", text: "granite arch" }), { bookmark: null });
      }
      eq(await matches(session, "granite"), []);
    });
    await run("[#3818] a preference Hold reads the declared version and refuses bad versions and values", async () => {
      const { peer, value } = await readMember<{ version: number; value: string }>(PREF, { key: "pi.chrome.theme" });
      eq(value.version, 1);
      for (const [i, input] of [{ version: 2, value: "light" }, { version: 1, value: { unexpected: true } }].entries()) {
        peer.send(call(i + 1, 1, 0, input));
        const error = await peer.error(i + 1);
        ok(typeof error.code === "string");
      }
      await peer.ping();
      eq((await readMember(PREF, { key: "pi.chrome.theme" })).value, value);
    });

    // Batch 8: live Unix provider snapshots, Calls and State.
    await run("[#17389] a newly held workspace is hydrated and immediately callable under the Unix owner grant", async () => {
      const workspace = await createWorkspace("home", "Batch 8 hydrated");
      const peer = await local();
      peer.send(hold(1, WORKSPACE, { workspace }, [1]));
      const bound = await peer.bound(1);
      eq(bound.members.get(1), { rows: [], moreAfter: false });
      eq((bound.members.get(2) as { name: string }).name, "Batch 8 hydrated");
      ok(bound.grants.includes(6));
      eq(await callMethod(peer, 1, 6, { name: "Renamed" }), undefined);
      const [state] = await peer.states();
      const ops = state.members.get(2) as unknown[][];
      ok(ops.some(op => op[0] === "s" && JSON.stringify(op[1]) === '["name"]' && op[2] === "Renamed"));
      eq((await workspaceInfo(workspace)).value.name, "Renamed");
    });
    await run("[#17390] a directory refresh delivers its rows and count in one State entry", async () => {
      const dir = fileFixture("b8batch");
      writeFileSync(join(dir, "first"), "");
      const peer = await local();
      const { page, status } = await folderView(peer, 1, dir);
      eq(status, { kind: "read", count: 1 });
      writeFileSync(join(dir, "last"), "");
      eq(await callMethod(peer, 1, 1, {}), undefined);
      const [state, ...extra] = await peer.states();
      eq(extra, []);
      eq([...state.members.keys()].sort(), [0, 1]);
      eq(state.members.get(1), [["s", ["count"], 2]]);
      const next = applyWindowOps(page, state.members.get(0) as unknown[][], new Map());
      eq(next.rows.map(row => row.name), ["first", "last"]);
      await peer.ping();
    });
    await run("[#15217] Apply preserves a folder Hold's expanded page", async () => {
      const dir = fileFixture("b8pgap-");
      const names = Array.from({ length: 210 }, (_, n) => "entry-" + String(n).padStart(3, "0"));
      for (const name of names) writeFileSync(join(dir, name), "");
      const peer = await local();
      const first = (await folderView(peer, 1, dir)).page;
      eq([first.rows.map(row => row.name), first.moreAfter], [names.slice(0, 200), true]);
      await callMethod(peer, 1, 0, {});
      const expanded = await replayList(peer, first);
      eq([expanded.rows.map(row => row.name), expanded.moreAfter], [names, false]);
      eq((await command("apply")).value, "applied");
      await peer.ping();
      // Refresh after Apply must append into the expanded window.
      writeFileSync(join(dir, "z-last"), "");
      eq(await callMethod(peer, 2, 1, {}), undefined);
      const next = await replayList(peer, expanded, 0);
      eq([next.rows.map(row => row.name), next.moreAfter], [[...names, "z-last"], false]);
    });
    await run("[#11009] RolePlaces projects the selected root and its live subtree only", async () => {
      const top = await createWorkspace("home", "Batch 8 ancestor");
      const root = await createWorkspace(top, "Selected");
      const leaf = await createWorkspace(root, "Descendant");
      await createWorkspace(top, "Sibling");
      const result = (await rolePlaces(root)).value;
      eq(result.rows.map(row => row.workspace).sort(), [root, leaf].sort());
      eq(result.rows.find(row => row.workspace === leaf)?.path.slice(-3).map(row => row.workspace), [top, root, leaf]);
      eq(result.moreAfter, false);
    });
    await run("[#3289] an open document Hold still receives a text edit after Apply", async () => {
      const { thing, peer } = await makeDocument("Batch 8 live reload", "# Plan\n\nFirst step\n");
      eq((await command("apply")).value, "applied");
      await peer.ping();
      await editDocument(peer, 1, [{ old: "First", new: "Reloaded" }]);
      eq(await callMethod(peer, 2, 1, {}), { markdown: "# Plan\n\nReloaded step\n" });
      eq(await callMethod((await thingPeer(documentContract, thing)).peer, 1, 1, {}),
        { markdown: "# Plan\n\nReloaded step\n" });
    });
    await run("[#5189] live Apply preserves search hits and scan bookmarks", async () => {
      const session = "b8-search-apply";
      const text = "purple field notebook";
      const search = await searchPeer();
      const cursor = await search.index(session, 0, 1, text);
      const hits = await search.matches(session, "field notebook");
      eq(hits.map(hit => [hit.entry, hit.snippet]), [[1, text]]);
      eq((await command("apply")).value, "applied");
      eq(await search.bookmark(session), cursor);
      eq(await search.matches(session, "field notebook"), hits);
      eq(await (await searchPeer()).matches(session, "field notebook"), hits);
    });
    await run("[#5197] a lost index reply resumes at the stored bookmark without a duplicate hit", async () => {
      const session = "b8-search-lost-reply";
      const writer = await local();
      writer.send(hold(1, ["things", 1, PLACES[2]]));
      await writer.bound(1);
      const args = { method: "search.index_retry", session, after: 0, through: 1, entry: 1,
        conversation: 1, text: "jasmine window", role: "user" };
      writer.send(call(1, 1, 0, args));
      const observer = await searchPeer();
      const deadline = Date.now() + 4_000;
      while ((await observer.bookmark(session)).through === 0) {
        ok(Date.now() < deadline, "index commit with an unread reply");
        await Bun.sleep(10);
      }
      writer.close();
      await within(writer.ended, "lost search reply");
      const reader = await searchPeer();
      eq((await reader.bookmark(session)).through, 1);
      eq((await reader.index(session, 0, 1, args.text)).through, 1);
      eq((await reader.matches(session, "jasmine window")).map(hit => [hit.entry, hit.snippet]), [[1, args.text]]);
    });
    await run("[#2428] tracked and untracked VCS changes are merged in path order", async () => {
      const { dir } = await repoFixture();
      writeFileSync(join(dir, "z-last.txt"), "new\n");
      writeFileSync(join(dir, "base.txt"), "changed\n");
      writeFileSync(join(dir, "a-first.txt"), "new\n");
      const { files, folders, cut } = await changedFiles(await reviewPeer(), 1, dir);
      eq([files.map(row => [row.path, row.status, row.additions, row.deletions]), folders, cut],
        [[["a-first.txt", "added", 1, 0], ["base.txt", "modified", 1, 1], ["z-last.txt", "added", 1, 0]], [], false]);
    });
    await run("[#17928] a held preference starts at its snapshot and receives each subsequent committed value", async () => {
      const watch = await readMember<{ version: number; value: string }>(PREF, { key: "pi.chrome.theme" });
      const writer = await readMember<typeof watch.value>(PREF, { key: "pi.chrome.theme" });
      eq(writer.value, watch.value);
      const choices = watch.value.value === "dark" ? ["light", "dark"] : ["dark", "light"];
      const paths = new Map<number, unknown>();
      for (const [id, value] of choices.entries()) {
        const expected = { version: 1, value };
        writer.peer.send(call(id, 1, 0, expected));
        const [change] = await watch.peer.states();
        eq([change.id, [...change.members.keys()]], [1, [0]]);
        const edits = [];
        for (const [verb, path, next] of change.members.get(0) as [string, number | string[], unknown][]) {
          if (verb === "#") paths.set(path as number, next);
          else edits.push([verb, typeof path === "number" ? paths.get(path) : path, next]);
        }
        eq(edits, [["s", ["value"], value]]);
        eq((await writer.peer.states())[0].members.get(0), [["r", expected]]);
        eq((await writer.peer.result(id)).body, undefined);
      }
      await watch.peer.ping();
    });
    await run("[#14330] a reconstructed children array carries a narrow update for its renamed row", async () => {
      const root = await createWorkspace("home", "Batch 8 leaf edit");
      const first = await createWorkspace(root, "Before");
      const second = await createWorkspace(root, "Unaffected");
      const { peer, page } = await childrenWatch(root);
      const firstIndex = page.rows.findIndex(row => row.workspace === first);
      ok(firstIndex >= 0);
      await renameWorkspace(first, "After");
      const [state] = await peer.states();
      const ops = state.members.get(1) as unknown[][];
      ok(ops.some(op => op[0] === "s" && JSON.stringify(op[1]) === JSON.stringify(["rows", firstIndex, "name"])
        && op[2] === "After"));
      ok(ops.every(op => op[0] === "s" || op[0] === "#"));
      const paths = new Map<unknown, unknown[]>(ops.filter(([op]) => op === "#")
        .map(([, id, path]) => [id, path as unknown[]]));
      for (const [verb, path] of ops) {
        if (verb === "#") continue;
        const fields = typeof path === "number" ? paths.get(path) : path;
        ok(Array.isArray(fields));
        eq(fields.slice(0, 2), ["rows", firstIndex]);
      }
      const next = (await childrenWatch(root)).page;
      eq(next.rows[firstIndex].name, "After");
      eq(next.rows.find(row => row.workspace === second), page.rows.find(row => row.workspace === second));
    });
    await run("[#2425] VCS Stack yields real Git commit metadata newest first", async () => {
      const { dir, git, initial } = await repoFixture();
      writeFileSync(join(dir, "base.txt"), "second version\n");
      await git("commit", "-am", "Later revision");
      const next = await git("rev-parse", "HEAD");
      writeFileSync(join(dir, "base.txt"), "working version\n");
      const { stack } = await stackAt(await reviewPeer(), 1, dir);
      eq(stack?.revisions.filter(row => row.kind === "commit").map(row => [row.revision, row.author, row.title]),
        [[next, "Fixture Author", "Later revision"], [initial, "Fixture Author", "Initial revision"]]);
    });
    await run("[#2426] a committed rename retains both the old and new paths in VCS Files", async () => {
      const { dir, git } = await repoFixture();
      await git("mv", "base.txt", "moved.txt");
      await git("commit", "-m", "Rename base");
      const revision = await git("rev-parse", "HEAD");
      const { files } = await callMethod(await reviewPeer(), 1, 2, {
        at: repoAt(dir), range: { from: revision, to: revision },
      }) as Changes;
      eq(files, [{ path: "moved.txt", previous: "base.txt", status: "renamed", additions: 0, deletions: 0, binary: false }]);
    });
    await run("[#2427] VCS numstats attach rename counts to the new path and distinguish binary additions", async () => {
      const { dir, git } = await repoFixture();
      writeFileSync(join(dir, "base.txt"), "one\ntwo\nthree\nfour\nfive\n");
      await git("commit", "-am", "Text to rename");
      await git("mv", "base.txt", "moved.txt");
      writeFileSync(join(dir, "moved.txt"), "one\ntwo\nthree\nfour\nchanged\n");
      writeFileSync(join(dir, "image.bin"), Buffer.of(0, 1, 2, 3));
      await git("add", "-A");
      await git("commit", "-m", "Rename and add binary");
      const revision = await git("rev-parse", "HEAD");
      const { files } = await callMethod(await reviewPeer(), 1, 2, {
        at: repoAt(dir), range: { from: revision, to: revision },
      }) as Changes;
      eq(files.map(file => [file.path, file.binary, file.additions, file.deletions]),
        [["image.bin", true, 0, 0], ["moved.txt", false, 1, 1]]);
    });
    // Roam files/search.test.ts and files/server.test.ts through the Unix Files contract.
    await run("[#2318] Unix file search returns the best relative file and folder matches within its result limit", async () => {
      const dir = fileFixture("b8find-");
      mkdirSync(join(dir, "source"));
      mkdirSync(join(dir, "config"));
      writeFileSync(join(dir, "source", "config.ts"), "");
      writeFileSync(join(dir, "other.md"), "");
      const match = await findFiles(dir, "config");
      eq(match.files.map(row => [row.path, row.kind]), [["config", "directory"], ["source/config.ts", "file"]]);
      eq(match.partial, false);
      for (let i = 0; i < 25; i++) writeFileSync(join(dir, "config-" + i), "");
      eq((await findFiles(dir, "config")).files.length, 20);
    });
    await run("[#2358] Unix file content reports only the size of oversized text and of binary files", async () => {
      const dir = fileFixture("b8read-");
      const peer = await filesPeer();
      const big = join(dir, "too-big.txt");
      const binary = join(dir, "binary");
      const latin1 = join(dir, "latin1.txt");
      writeFileSync(big, "x".repeat(1024 * 1024 + 1));
      writeFileSync(binary, Buffer.of(104, 0, 105));
      writeFileSync(latin1, Buffer.of(0xe9));
      eq(await callMethod(peer, 1, 9, { path: big }), { kind: "download", size: 1024 * 1024 + 1 });
      eq(await callMethod(peer, 2, 9, { path: binary }), { kind: "download", size: 3 });
      eq(await callMethod(peer, 3, 9, { path: latin1 }), { kind: "download", size: 1 });
    });
    await run("[#11535] a present workspace binds as present with callable methods", async () => {
      const root = await createWorkspace("home", "Batch 8 present");
      const { peer, bound } = await childrenWatch(root);
      const info = bound.members.get(2) as { workspace: string; present: boolean };
      eq([info.workspace, info.present], [root, true]);
      ok(bound.grants.includes(6));
      eq(await callMethod(peer, 1, 6, { name: "Still present" }), undefined);
      eq((await workspaceInfo(root)).value.name, "Still present");
    });
    // Chord list and delta tests through live folder snapshots and native State ops.
    const numberedFolder = (prefix: string, count: number) => {
      const dir = fileFixture(prefix);
      const names = Array.from({ length: count }, (_, i) => "row-" + String(i).padStart(4, "0"));
      for (const name of names) writeFileSync(join(dir, name), "");
      return { dir, names };
    };
    async function folderWindow(dir: string) {
      const peer = await local();
      const { page, status } = await folderView(peer, 1, dir);
      const paths = new Map<number, string[]>();
      async function update(id: number, method: number, before: FolderPage) {
        eq(await callMethod(peer, id, method, {}), undefined);
        const [state, ...extra] = await peer.states();
        eq([state.id, state.failures, extra], [1, [], []]);
        const ops = state.members.get(0) as unknown[][];
        return { page: applyWindowOps(before, ops, paths), ops, state };
      }
      return { peer, page, status, update };
    }
    await run("[#15195] inserting and removing a contiguous run each use one list splice", async () => {
      const { dir, names } = numberedFolder("b8splice", 3);
      const view = await folderWindow(dir);
      writeFileSync(join(dir, "a"), "");
      writeFileSync(join(dir, "b"), "");
      const inserted = await view.update(1, 1, view.page);
      eq(inserted.page.rows.map(row => row.name), ["a", "b", ...names]);
      eq(inserted.ops.filter(op => op[0] !== "#").map(op => [op[0], op[2], op[3]]), [["p", 0, 0]]);
      rmSync(join(dir, "a"));
      rmSync(join(dir, "b"));
      const removed = await view.update(2, 1, inserted.page);
      eq(removed.page, view.page);
      eq(removed.ops.filter(op => op[0] !== "#").map(op => [op[0], op[2], op[3], op[4]]), [["p", 0, 2, []]]);
    });
    await run("[#15196] an in-place file change emits a row diff and an equal refresh emits nothing", async () => {
      const { dir, names } = numberedFolder("b8delta-", 2);
      const view = await folderWindow(dir);
      writeFileSync(join(dir, names[1]), "larger");
      const changed = await view.update(1, 1, view.page);
      eq(changed.page, (await folderView(await local(), 1, dir)).page);
      eq(changed.page.rows[0], view.page.rows[0]);
      ok(changed.ops.every(op => op[0] === "s" || op[0] === "#"));
      eq(await callMethod(view.peer, 2, 1, {}), undefined);
      await view.peer.ping();
    });
    await run("[#15205] refreshing a whole folder delivers every row added in one State", async () => {
      const { dir, names } = numberedFolder("b8bulk-", 2);
      const view = await folderWindow(dir);
      const additions = Array.from({ length: 60 }, (_, i) => "new-" + String(i).padStart(2, "0"));
      for (const file of additions) writeFileSync(join(dir, file), "");
      const change = await view.update(1, 1, view.page);
      eq(change.page.rows.map(row => row.name), [...additions, ...names]);
      eq(change.page.moreAfter, false);
      await view.peer.ping();
    });
    await run("[#15522] a folder window changes moreAfter when rows cross the page boundary", async () => {
      const { dir, names } = numberedFolder("b8edge-", 200);
      const view = await folderWindow(dir);
      eq(view.page.moreAfter, false);
      const last = join(dir, "z-last");
      writeFileSync(last, "");
      const grew = await view.update(1, 1, view.page);
      eq([grew.page.rows.map(row => row.name), grew.page.moreAfter], [names, true]);
      rmSync(last);
      const shrank = await view.update(2, 1, grew.page);
      eq(shrank.page, view.page);
    });
    await run("[#15523] More extends a refreshed folder with its current next page", async () => {
      const { dir, names } = numberedFolder("b8more-", 203);
      const view = await folderWindow(dir);
      eq(view.page.rows.map(row => row.name), names.slice(0, 200));
      rmSync(join(dir, names.at(-1)!));
      writeFileSync(join(dir, "z-last"), "");
      eq(await callMethod(view.peer, 1, 1, {}), undefined);
      await view.peer.ping();
      const next = await view.update(2, 0, view.page);
      eq([next.page.rows.map(row => row.name), next.page.moreAfter], [[...names.slice(0, -1), "z-last"], false]);
    });
    await run("[#15528] two Unix folder viewers keep independent paging windows", async () => {
      const { dir, names } = numberedFolder("b8pair-", 203);
      const [a, b] = await Promise.all([folderWindow(dir), folderWindow(dir)]);
      eq(a.page, b.page);
      eq((await a.update(1, 0, a.page)).page.rows.map(row => row.name), names);
      await b.peer.ping();
      const next = await b.update(1, 0, b.page);
      eq([next.page.rows.map(row => row.name), next.page.moreAfter], [names, false]);
      await a.peer.ping();
    });
    await run("[#15570] a change behind two folder windows keeps their row members quiet", async () => {
      const { dir, names } = numberedFolder("b8clip-", 204);
      const [a, b] = await Promise.all([folderWindow(dir), folderWindow(dir)]);
      renameSync(join(dir, names.at(-1)!), join(dir, "z-last"));
      for (const view of [a, b]) {
        eq(await callMethod(view.peer, 1, 1, {}), undefined);
        await view.peer.ping();
      }
      eq((await folderView(await local(), 1, dir)).page, a.page);
      eq((await a.update(2, 0, a.page)).page.rows.map(row => row.name), [...names.slice(0, -1), "z-last"]);
    });
    await run("[#14334] one directory refresh combines a removal, append and a retained row edit", async () => {
      const { dir, names } = numberedFolder("b8mix-", 6);
      const view = await folderWindow(dir);
      rmSync(join(dir, names[1]));
      writeFileSync(join(dir, names[3]), "changed");
      writeFileSync(join(dir, "z-last"), "");
      const { page, ops } = await view.update(1, 1, view.page);
      eq(page, (await folderView(await local(), 1, dir)).page);
      eq(page.rows.map(row => row.name), [...names.filter((_, i) => i !== 1), "z-last"]);
      eq(ops.filter(op => op[0] === "p").map(op => op[3]).sort(), [0, 1]);
      ok(ops.some(op => op[0] === "s"));
    });
    await run("[#14336] appending, popping and removing from a long held directory use bounded splices", async () => {
      const { dir, names } = numberedFolder("b8long-", 199);
      const view = await folderWindow(dir);
      const last = join(dir, "z-last");
      writeFileSync(last, "");
      const appended = await view.update(1, 1, view.page);
      eq(appended.page.rows.map(row => row.name), [...names, "z-last"]);
      rmSync(last);
      const popped = await view.update(2, 1, appended.page);
      eq(popped.page, view.page);
      rmSync(join(dir, names[90]));
      const removed = await view.update(3, 1, popped.page);
      eq(removed.page.rows.map(row => row.name), names.filter((_, i) => i !== 90));
      for (const [step, edit] of [[appended, [199, 0]], [popped, [199, 1]], [removed, [90, 1]]] as const) {
        eq(step.ops.filter(op => op[0] !== "#").map(op => [op[0], op[2], op[3]]), [["p", ...edit]]);
      }
    });
    await run("[#14338] a refreshed large directory sends only leaf edits for one retained row", async () => {
      const { dir, names } = numberedFolder("b8leaf-", 197);
      const view = await folderWindow(dir);
      writeFileSync(join(dir, names[150]), "changed");
      const change = await view.update(1, 1, view.page);
      eq(change.page, (await folderView(await local(), 1, dir)).page);
      eq(change.page.rows.filter((row, i) => JSON.stringify(row) !== JSON.stringify(view.page.rows[i])).map(row => row.name),
        [names[150]]);
      ok(change.ops.length <= 4 && change.ops.every(op => op[0] === "#" || op[0] === "s"));
    });
    // Git patch fixtures use the daemon's VCS provider and the real Git backend.
    async function workingPatch(dir: string, path: string, peer?: Peer, id = 1) {
      const reply = await callMethod(peer ?? await reviewPeer(), id, 4, { at: repoAt(dir), range: working, path });
      return reply as { text: string; cut: boolean };
    }
    await run("[#7632] VCS Patch retains both no-newline markers from Git", async () => {
      const { dir, git } = await repoFixture();
      writeFileSync(join(dir, "base.txt"), "old without newline");
      await git("commit", "-am", "No newline");
      writeFileSync(join(dir, "base.txt"), "new without newline");
      const { text, cut } = await workingPatch(dir, "base.txt");
      eq(cut, false);
      ok(text.endsWith("-old without newline\n\\ No newline at end of file\n" +
        "+new without newline\n\\ No newline at end of file\n"), text);
    });
    await run("[#7634] an unchanged file produces an empty VCS Patch", async () => {
      const { dir } = await repoFixture();
      eq(await workingPatch(dir, "base.txt"), { text: "", cut: false });
    });
    await run("[#2430] VCS lists deep all-new directories without grouping an adjacent changed directory", async () => {
      const { dir, git } = await repoFixture();
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "tracked.txt"), "old\n");
      await git("add", ".");
      await git("commit", "-m", "Track source");
      makeGitFiles(dir, "eval/out/run1", 100);
      makeGitFiles(dir, "src/new", 3);
      writeFileSync(join(dir, "src", "tracked.txt"), "edited\n");
      const reply = await changedFiles(await reviewPeer(), 1, dir);
      eq(reply.folders, [{ path: "eval/out/run1", files: 100 }]);
      eq(reply.files.map(file => [file.path, file.status]), [
        ["src/new/file-0", "added"], ["src/new/file-1", "added"], ["src/new/file-2", "added"], ["src/tracked.txt", "modified"],
      ]);
    });
    await run("[#2176] a POSIX Files Call reads a literal backslash in an entry name", async () => {
      const dir = fileFixture("b8path-");
      const name = "C:\\x";
      writeFileSync(join(dir, name), "literal name");
      const peer = await filesPeer();
      const found = await callMethod(peer, 1, 3, { path: dir, name }) as { kind: string; entry: { path: string } };
      eq([found.kind, found.entry.path], ["present", join(dir, name)]);
      eq(await callMethod(peer, 2, 9, { path: found.entry.path }), { kind: "text", text: "literal name", size: 12 });
    });
    await run("[#2190] a missing named file with no recursive match yields no candidate", async () => {
      const dir = fileFixture("b8none-");
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "present.ts"), "");
      const peer = await filesPeer();
      eq(await callMethod(peer, 1, 3, { path: dir, name: "absent.ts" }), { kind: "absent" });
      eq((await findFiles(dir, "absent.ts")).files, []);
      eq((await findFiles(dir, "present.ts")).files.map(file => file.path), ["src/present.ts"]);
    });
    await run("[case-2327] a real directory search reports when it reaches the entry budget", async () => {
      const { dir } = numberedFolder("b8cap-", 20_001);
      const result = await findFiles(dir, "row");
      eq(result.partial, true);
      eq(result.files.length, 20);
      ok(result.files.every(row => row.kind === "file" && row.path.startsWith("row-")));
    });
    await run("[#3950] an Instructions Make refuses non-text input without adding a list entry", async () => {
      const root = await createWorkspace("home", "Batch 8 instructions schema");
      const options = { workspace: root, kind: instructions[0], from: "here" };
      const before = await readMember(thingsListContract, options);
      await refusal(await workspacePeer(root), 1, 1, { kind: instructions[0], name: "Invalid", input: { text: 10 } });
      await before.peer.ping();
      eq((await readMember(thingsListContract, options)).value, before.value);
    });
    await run("[#11520] archive views omit archived rows below a removed parent", async () => {
      const root = await createWorkspace("home", "Batch 8 cut archive");
      const parent = await createWorkspace(root, "Parent");
      const child = await createWorkspace(parent, "Archived child");
      await changeWorkspace(parent, child, true);
      const watch = await heldArchive(root);
      eq(watch.page.rows.map(row => row.workspace), [child]);
      await changeWorkspace(root, parent);
      eq((await applyListChange(watch.peer, watch.page)).rows, []);
      eq((await heldArchive(root)).page.rows, []);
    });
    await run("[#11606] removing the scope of a held RolePlaces view clears its rows in one State", async () => {
      const root = await createWorkspace("home", "Batch 8 cut view");
      const child = await createWorkspace(root, "Child");
      const watch = await rolePlaces(root);
      eq(watch.value.rows.map(row => row.workspace).sort(), [root, child].sort());
      await changeWorkspace("home", root);
      const next = await replayList(watch.peer, watch.value);
      eq(next, { rows: [], moreAfter: false });
      await watch.peer.ping();
    });
    await run("[#11531] releasing a followed Workspace detaches its children list from later commits", async () => {
      const first = await createWorkspace("home", "Batch 8 detach");
      const second = await createWorkspace("home", "Batch 8 survivor");
      const watch = await childrenWatch(first);
      watch.peer.send(hold(2, WORKSPACE, { workspace: second }, [1]));
      eq((await watch.peer.bound(2)).members.get(1), { rows: [], moreAfter: false });
      watch.peer.send(wire(W.release, v(1)));
      await watch.peer.ping();
      await createWorkspace(first, "No subscriber");
      const child = await createWorkspace(second, "Still watched");
      const [state, ...extra] = await watch.peer.states();
      eq([state.id, extra], [2, []]);
      const next = applyWindowOps(watch.page, state.members.get(1) as unknown[][], new Map());
      eq(next.rows.map(row => row.workspace), [child]);
      await watch.peer.ping();
    });
    await run("[#17932] a constant Files member stays quiet while its folder rows change", async () => {
      const dir = fileFixture("b8const-");
      const access = await filesPeer();
      const view = await folderWindow(dir);
      writeFileSync(join(dir, "new.txt"), "new");
      eq((await view.update(1, 1, view.page)).page.rows.map(row => row.name), ["new.txt"]);
      await access.ping();
      await (await filesPeer()).ping();
    });
    await run("[#16319] a provider round-trips a Wire payload with UTF-8 arguments and its exact State", async () => {
      const peer = await unixPlaces();
      const row = await putPlace(peer, "b8-wire-value", "Crème 松 ⛰");
      peer.send(call(128, 1, 0, { method: "places.get", id: row.id }));
      eq(await peer.result(128), { body: row, compressed: 0 });
      await peer.ping();
    });
    // Roam placed-folder.test.ts: ask the Unix Files provider to resolve the real path.
    await run("[#8795] a folder Call normalizes dot segments and repeated separators", async () => {
      const dir = fileFixture("b8norm-");
      const work = join(dir, "work");
      const target = join(work, "p4");
      mkdirSync(target, { recursive: true });
      mkdirSync(join(work, "x"));
      const peer = await filesPeer();
      for (const [i, path] of [work + "/./p4/", dir + "//work/x/../p4", target].entries()) {
        eq(await callMethod(peer, i + 1, 4, { path }), target);
      }
    });
    await run("[#8797] a placed folder keeps CJK names and their ideographic space", async () => {
      const dir = join(fileFixture("b8cjk-"), "文書", "議事録　12月");
      mkdirSync(dir, { recursive: true });
      eq(await callMethod(await filesPeer(), 1, 4, { path: dir }), dir);
    });
    await run("[#8798] folder placement refuses a missing path, regular file and relative spelling", async () => {
      const dir = fileFixture("b8bad-");
      const file = join(dir, "file.txt");
      writeFileSync(file, "file");
      const peer = await filesPeer();
      for (const [i, path] of [join(dir, "missing"), file, "relative/path"].entries()) {
        await refusal(peer, i + 1, 4, { path });
      }
      eq(await callMethod(peer, 4, 4, { path: dir }), dir);
    });
    await run("[#8802] Linux folder placement preserves normalization and width distinctions", async () => {
      const dir = fileFixture("b8utf-");
      const names = ["한글".normalize("NFC"), "한글".normalize("NFD"), "Ａ", "A"];
      const peer = await filesPeer();
      for (const [i, name] of names.entries()) {
        const path = join(dir, name);
        mkdirSync(path);
        eq(await callMethod(peer, i + 1, 4, { path }), path);
      }
    });
    await run("[#17586] an unknown native Hold ignores its Call before processing the next bound Call", async () => {
      const peer = await unixPlaces();
      const saved = await putPlace(peer, "batch8-unknown-hold", "Known place");
      peer.send(call(9, 123, 0, { method: "places.get", id: saved.id }));
      peer.send(call(10, 1, 0, { method: "places.get", id: saved.id }));
      eq((await peer.result(10)).body, saved);
      await peer.ping();
    });
    await run("[#17600] compressed arguments on unknown and released Holds do not reach the provider", async () => {
      const peer = await unixPlaces();
      const pending = { id: "b8-discarded-compressed", name: "Must never be created" };
      // packages/chord/test/remote/provider.test.ts:1450-1461. WebSocket delivers
      // opaque arguments to the provider even when their DEFLATE stream is corrupt.
      const provider = await web();
      const corrupt = (id: number) => wire(W.call, v(id), v(10), v(1), v(1), v(7), Buffer.of(255, 255, 255));
      provider.send(corrupt(1));
      await provider.ping();
      provider.send(hold(10, [WORKSPACE[0], 1, PLACES[2]], { workspace: "home" }));
      const failed = await provider.frame(W.failed);
      eq([failed.uint(), failed.uint()], [10, 1]);
      const refusal = JSON.parse(failed.text());
      eq(refusal.code, "unsupported_contract");
      eq(failed.uint(), 0);
      failed.done();
      provider.send(corrupt(2));
      eq(await provider.error(2), refusal);
      provider.send(wire(W.release, v(10)));
      provider.send(corrupt(3));
      await provider.ping();
      peer.send(call(1, 10, 1, pending, true));
      await peer.ping();
      peer.send(wire(W.release, v(1)));
      peer.send(call(2, 1, 1, pending, true));
      await peer.ping();
      peer.send(hold(1, PLACES));
      const bound = await peer.bound(1);
      const rows = bound.members.get(0) as PlaceRow[];
      ok(!rows.some(row => row.id === pending.id));
    });
    await run("[#11602] a live sessions view drops a removed branch and retains its sibling", async () => {
      const root = await createWorkspace("home", "Batch 8 sessions view");
      const branch = await createWorkspace(root, "Branch");
      const removed = await createWorkspace(branch, "Removed session", "pi.sessions.session");
      const kept = await createWorkspace(root, "Kept session", "pi.sessions.session");
      const watch = await rolePlaces(root, { kind: "pi.sessions.session" });
      eq(watch.value.rows.map(row => row.workspace).sort(), [removed, kept].sort());
      await changeWorkspace(root, branch);
      eq((await replayList(watch.peer, watch.value)).rows.map(row => row.workspace), [kept]);
      await watch.peer.ping();
    });
    await run("[#11590] tied names in RolePlaces have a stable ID order after a rename", async () => {
      const root = await createWorkspace("home", "Batch 8 equal names");
      const a = await createWorkspace(root, "Tied", "pi.sessions.session");
      const b = await createWorkspace(root, "Other", "pi.sessions.session");
      await renameWorkspace(b, "Tied");
      const view = (await rolePlaces(root, { kind: "pi.sessions.session" })).value;
      eq(view.rows.map(row => [row.workspace, row.name]), [a, b].sort().map(id => [id, "Tied"]));
    });
    await run("[#10444] a Make through a workspace below a removed parent cannot add a child", async () => {
      const root = await createWorkspace("home", "Batch 8 removed parent");
      const child = await createWorkspace(root, "Descendant");
      const editor = await workspacePeer(child);
      await changeWorkspace("home", root);
      eq((await editor.states())[0].id, 1);
      await refusal(editor, 1, 1, { kind: documentContract[0], name: "Must not be made", input: {} });
      eq((await locate(child)).value, { kind: "denied" });
    });
    await run("[#10435] a Make whose input fails its schema leaves the scoped Things list unchanged", async () => {
      const root = await createWorkspace("home", "Batch 8 document validation");
      const options = { workspace: root, kind: documentContract[0], from: "here" };
      const reader = await readMember(thingsListContract, options);
      const writer = await workspacePeer(root);
      await refusal(writer, 1, 1, { kind: documentContract[0], name: "Invalid input", input: { markdown: 42 } });
      await reader.peer.ping();
      eq((await readMember(thingsListContract, options)).value, reader.value);
    });

    // Mega-Batch 9: Chord provider acknowledgements, follows and binary parts.
    await run("[#16278] Unix Wire traffic before Hello closes the connection without binding", async () => {
      const peer = await local(false);
      peer.send(hold(1, PLACES));
      await within(peer.ended, "ungreeted Unix Wire connection");
      await rejects(peer.inbox.read(), /connection closed/);
    });
    await run("[#17497] a followed cold list sends its snapshot at the next State slot", async () => {
      const root = await createWorkspace("home", "Batch 9 cold window");
      const child = await createWorkspace(root, "Already there");
      const peer = await local();
      peer.send(hold(1, WORKSPACE, { workspace: root }, []));
      ok(!(await unackedBound(peer, 1)).members.has(1));
      peer.send(hold(2, PLACES));
      await unackedBound(peer, 2);
      peer.send(follow(1, 2, [1]));
      await peer.ping();
      peer.send(wire(W.ack));
      const [state] = await peer.states();
      const [[op, page]] = state.members.get(1) as [[string, { rows: { workspace: string }[] }]];
      eq([state.id, state.fresh, op, page.rows.map(row => row.workspace)], [1, [[1, 2]], "r", [child]]);
      await peer.ping();
    });
    await run("[#16371] long ASCII, multibyte, emoji and leading BOM strings survive native Results", async () => {
      const strings = [
        "x".repeat(10_000), "€".repeat(10_000), "😀".repeat(5_000),
        "a".repeat(4093) + "😀€", "\uFEFF" + "y".repeat(5000),
      ];
      for (const markdown of strings) {
        const { peer } = await makeDocument("Batch 9 Wire text", markdown);
        eq(await callMethod(peer, 1, 1, {}), { markdown });
        await peer.ping();
      }
    });
    await run("[#17520] native JSON parts are inflated at the provider and emitted compressed", async () => {
      const peer = await unixPlaces();
      const directory = paddedDirectory("€", 6_000);
      peer.send(call(2, 1, 1, { id: "b9-compressed", name: "Large JSON", directory }, true));
      const [state] = await peer.states();
      const reply = await peer.result(2);
      eq([reply.compressed, state.compressed], [1, 1]);
      eq((reply.body as { directory: string }).directory, directory);
      eq(state.members.get(0), [["r", reply.body]]);
      peer.send(call(3, 1, 0, { method: "places.get", id: "b9-compressed" }));
      eq(await peer.result(3), reply);
    });
    // Files completion boundary from apps/roam/plugins/files/test/complete.test.ts.
    await run("[#2121] completion at the exact directory entry limit is whole", async () => {
      const { dir } = numberedFolder("b9limit-", 4999);
      writeFileSync(join(dir, "f1"), "");
      eq(await callMethod(await filesPeer(), 1, 1, { folder: dir, prefix: "f1" }),
        { folder: dir, partial: false, entries: [{ name: "f1", kind: "file" }] });
    });

    // Chord ordered-list and immutable diff cases against real Files holds.
    function expandRepeatedSplicePaths(ops: unknown[][]) {
      let previous: unknown;
      return ops.map(op => {
        if (op[0] === "p" && op.length === 4) {
          ok(previous !== undefined, "splice omitted its initial path");
          return ["p", previous, ...op.slice(1)];
        }
        previous = op[0] === "p" ? op[1] : undefined;
        return op;
      });
    }
    async function refreshSplices(view: Awaited<ReturnType<typeof folderWindow>>) {
      eq(await callMethod(view.peer, 1, 1, {}), undefined);
      const [state, ...rest] = await view.peer.states();
      eq([state.id, state.failures, rest], [1, [], []]);
      const ops = expandRepeatedSplicePaths(state.members.get(0) as unknown[][]);
      for (const op of ops) eq(op.slice(0, 2), ["p", ["rows"]]);
      return { page: applyWindowOps(view.page, ops, new Map()), ops };
    }
    await run("[#15524] two pipelined More Calls each expand a native folder page", async () => {
      const { dir, names } = numberedFolder("b9more-", 610);
      const { peer, page } = await folderWindow(dir);
      eq([page.rows.map(row => row.name), page.moreAfter], [names.slice(0, 200), true]);
      for (const id of [1, 2]) peer.send(call(id, 1, 0, {}));
      const paths = new Map<number, string[]>();
      const answered = new Set<number>();
      let expanded = page;
      while (answered.size < 2 || expanded.rows.length < 600) {
        const packet = await peer.inbox.read();
        eq(packet.type, IPC.wire);
        const reply = new Reader(packet.body);
        const kind = reply.uint();
        if (kind === W.result) {
          const id = reply.uint();
          ok((id === 1 || id === 2) && !answered.has(id));
          answered.add(id);
          eq(reply.uint(), 0);
        } else {
          eq(kind, W.state);
          const [state, ...extra] = reply.list(() => decodeState(reply));
          eq([state.id, state.failures, extra], [1, [], []]);
          expanded = applyWindowOps(expanded, state.members.get(0) as unknown[][], paths);
          peer.send(wire(W.ack));
        }
        reply.done();
      }
      eq([expanded.rows.map(row => row.name), expanded.moreAfter], [names.slice(0, 600), true]);
      await peer.ping();
    });
    await run("[#15675] a native folder with no end admits new rows at both ends", async () => {
      const dir = fileFixture("b9whole");
      for (const name of ["b", "d"]) writeFileSync(join(dir, name), "");
      const view = await folderWindow(dir);
      eq([view.page.rows.map(row => row.name), view.page.moreAfter], [["b", "d"], false]);
      for (const name of ["z", "a"]) writeFileSync(join(dir, name), "");
      const { page } = await refreshSplices(view);
      eq([page.rows.map(row => row.name), page.moreAfter], [["a", "b", "d", "z"], false]);
      await view.peer.ping();
    });
    await run("[#15684] More on an exhausted folder leaves its value quiet and later rows join", async () => {
      const { dir, names } = numberedFolder("b9done-", 4);
      const view = await folderWindow(dir);
      eq(view.page.moreAfter, false);
      eq(await callMethod(view.peer, 1, 0, {}), undefined);
      await view.peer.ping();
      writeFileSync(join(dir, "z"), "");
      const { page } = await view.update(2, 1, view.page);
      eq([page.rows.map(row => row.name), page.moreAfter], [[...names, "z"], false]);
    });
    await run("[#14331] a native listing emits payload-free splices for scattered removals", async () => {
      const { dir, names } = numberedFolder("b9drops", 7);
      const view = await folderWindow(dir);
      for (const i of [1, 3, 5]) rmSync(join(dir, names[i]));
      const { page, ops } = await refreshSplices(view);
      eq(page.rows.map(row => row.name), names.filter((_, i) => i % 2 === 0));
      eq(ops.map(op => op.slice(0, 1).concat(op.slice(2))),
        [["p", 1, 1, []], ["p", 2, 1, []], ["p", 3, 1, []]]);
    });
    await run("[#14325] a fixed-length folder update sends one removal and one append splice", async () => {
      const { dir, names } = numberedFolder("b9queue", 5);
      const view = await folderWindow(dir);
      rmSync(join(dir, names[0]));
      writeFileSync(join(dir, "z"), "");
      const { page, ops } = await refreshSplices(view);
      eq(page.rows.map(row => row.name), [...names.slice(1), "z"]);
      eq(ops.map(op => [op[0], op[2], op[3], (op[4] as FolderPage["rows"]).map(row => row.name)]),
        [["p", 0, 1, []], ["p", 4, 0, ["z"]]]);
    });
    await run("[#15521] one folder refresh delivers both a splice and a retained row's leaf diff", async () => {
      const dir = fileFixture("b9mixed");
      for (const name of ["b", "d", "f"]) writeFileSync(join(dir, name), "");
      const view = await folderWindow(dir);
      writeFileSync(join(dir, "a"), "");
      writeFileSync(join(dir, "d"), "updated");
      const { page, ops } = await view.update(1, 1, view.page);
      eq(page.rows.map(row => row.name), ["a", "b", "d", "f"]);
      const splices = ops.filter(op => op[0] === "p");
      eq(splices.map(op => [op[2], op[3], (op[4] as FolderPage["rows"]).map(row => row.name)]), [[0, 0, ["a"]]]);
      const dictionary = new Map(ops.filter(op => op[0] === "#").map(op => [op[1], op[2]]));
      ok(ops.some(op => op[0] === "s" && op[2] === 7 &&
        JSON.stringify(dictionary.get(op[1]) ?? op[1]) === '["rows",2,"size"]'));
      await view.peer.ping();
    });

    await run("[#18626] a personal preference survives a full daemon restart and re-Hold", async () => {
      const peer = await local();
      const key = { key: "pi.chrome.theme" };
      peer.send(hold(1, PREF, key));
      const initial = (await peer.bound(1)).members.get(0) as { value: string };
      const value = { version: 1, value: initial.value === "dark" ? "light" : "dark" };
      peer.send(call(1, 1, 0, value));
      eq((await peer.states())[0].members.get(0), [["r", value]]);
      await peer.result(1);
      peer.close();
      await within(peer.ended, "preference reader disconnect");
      await stop();
      await start();
      token = await ownerToken(port, join(dirs.data, "server.sock"));
      const next = await local();
      next.send(hold(1, PREF, key));
      eq((await next.bound(1)).members.get(0), value);
      await next.ping();
    });
    await run("[#9807] a thing ID can only bind under its own kind's Wire contract", async () => {
      const { thing } = await makeDocument("Batch 9 kind");
      const wrong = await local();
      wrong.send(hold(1, instructions, { thing }));
      const failed = await wrong.frame(W.failed);
      eq(failed.uint(), 1);
      eq(failed.uint(), 3);
      const error = JSON.parse(failed.text());
      ok(typeof error.message === "string" && error.message.length > 0);
      eq(failed.uint(), 0);
      failed.done();
      wrong.send(hold(2, documentContract, { thing }));
      const right = await wrong.bound(2);
      ok(right.grants.length > 0);
      eq(right.members.get(0), "Batch 9 kind");
    });

    const terminals: Contract = ["pi.terminals.terminals", 1, "c80403a6f00180c1"];
    async function terminalPeer(session: string) {
      const peer = await local();
      peer.send(hold(1, terminals, { session }));
      const bound = await peer.bound(1);
      eq(bound.members.get(1), { rows: [], moreAfter: false });
      return peer;
    }
    type TerminalRow = {
      terminal: string; name: string; number: number; openedAt: number;
    };
    async function terminalOpen(peer: Peer, id: number, name: string) {
      const result = await callMethod(peer, id, 2, {
        name, at: { machine: "local", folder: dirs.home }, size: { cols: 80, rows: 24 },
      }) as { terminal: string };
      ok(result.terminal.length > 0);
      return result.terminal;
    }
    async function terminalPage(peer: Peer, previous: { rows: TerminalRow[]; moreAfter: boolean },
      paths = new Map<number, string[]>()) {
      const [state] = await peer.states();
      eq(state.id, 1);
      return applyWindowOps(previous, expandRepeatedSplicePaths(state.members.get(1) as unknown[][]), paths);
    }
    await run("[#6358] native terminals reuse the lowest free number and list in opening order per session", async () => {
      const session = await createWorkspace("home", "Batch 9 terminals", "pi.sessions.session");
      const otherSession = await createWorkspace("home", "Batch 9 other terminals", "pi.sessions.session");
      const peer = await terminalPeer(session);
      const other = await terminalPeer(otherSession);
      const active = new Map<Peer, string[]>();
      active.set(peer, []);
      active.set(other, []);
      let id = 0;
      const open = async (owner: Peer, name: string) => {
        const terminal = await terminalOpen(owner, ++id, name);
        active.get(owner)!.push(terminal);
        return terminal;
      };
      let page = { rows: [] as TerminalRow[], moreAfter: false };
      const paths = new Map<number, string[]>();
      try {
        const a = await open(peer, "First");
        page = await terminalPage(peer, page, paths);
        const b = await open(peer, "Second");
        page = await terminalPage(peer, page, paths);
        eq(page.rows.map(row => [row.terminal, row.number, row.name]), [[a, 1, "First"], [b, 2, "Second"]]);
        ok(page.rows[1].openedAt > page.rows[0].openedAt);
        eq(await callMethod(peer, ++id, 1, { terminal: a, force: true }), { kind: "closed" });
        active.get(peer)!.shift();
        page = await terminalPage(peer, page, paths);
        const c = await open(peer, "Third");
        page = await terminalPage(peer, page, paths);
        eq(page.rows.map(row => [row.terminal, row.number]), [[b, 2], [c, 1]]);
        const d = await open(other, "Other session");
        const separate = await terminalPage(other, { rows: [], moreAfter: false });
        eq(separate.rows.map(row => [row.terminal, row.number]), [[d, 1]]);
      } finally {
        for (const [owner, held] of active) {
          for (const terminal of held) {
            eq(await callMethod(owner, ++id, 1, { terminal, force: true }), { kind: "closed" });
            await owner.states();
          }
        }
      }
    });
    await run("[#6360] a native terminal cannot be renamed through a different session", async () => {
      const first = await createWorkspace("home", "Batch 9 terminal owner", "pi.sessions.session");
      const second = await createWorkspace("home", "Batch 9 other owner", "pi.sessions.session");
      const peer = await terminalPeer(first);
      const other = await terminalPeer(second);
      const terminal = await terminalOpen(peer, 1, "Original name");
      try {
        const before = await terminalPage(peer, { rows: [], moreAfter: false });
        eq(before.rows.map(row => [row.terminal, row.name]), [[terminal, "Original name"]]);
        other.send(call(2, 1, 3, { terminal, name: "Changed name" }));
        const error = await other.error(2);
        eq([error.kind, error.message], ["plugin", "Terminal unavailable"]);
        await peer.ping();
        await other.ping();
      } finally {
        eq(await callMethod(peer, 3, 1, { terminal, force: true }), { kind: "closed" });
        await peer.states();
      }
    });
    await run("[case-6402] a held Unix terminal list sees its row renamed in place", async () => {
      const session = await createWorkspace("home", "Batch 9 terminal rename", "pi.sessions.session");
      const peer = await terminalPeer(session);
      const terminal = await terminalOpen(peer, 1, "Original");
      const paths = new Map<number, string[]>();
      try {
        const before = await terminalPage(peer, { rows: [], moreAfter: false }, paths);
        eq(before.rows.map(row => [row.terminal, row.name]), [[terminal, "Original"]]);
        eq(await callMethod(peer, 2, 3, { terminal, name: "server" }), undefined);
        const after = await terminalPage(peer, before, paths);
        eq(after.rows, before.rows.map(row => ({ ...row, name: "server" })));
        await peer.ping();
      } finally {
        eq(await callMethod(peer, 3, 1, { terminal, force: true }), { kind: "closed" });
        await peer.states();
      }
    });
    // Search database contracts exercised through the daemon's native Things calls.
    async function indexHistory(peer: Peer, id: number, session: string, query: string, options = {}) {
      return await callMethod(peer, id, 0, { method: "search.history_search", session, query, ...options }) as {
        hits: SearchHit[]; more: boolean; indexedThrough: number;
      };
    }
    await run("[#5177] native history search applies transcript and entry bounds before ranking and limiting", async () => {
      const writer = await searchPeer();
      const session = "b9-history";
      const strong = "needle ".repeat(20);
      await writer.index("b9-other-history", 0, 5, strong);
      await writer.index(session, 0, 6, strong, 6, 2);
      await writer.index(session, 0, 3, "needle here");
      await writer.index(session, 3, 4, "needle two");
      await writer.index(session, 4, 50, strong);
      const peer = await local();
      peer.send(hold(1, ["things", 1, PLACES[2]]));
      await peer.bound(1);
      const bounds = { conversation: 1, beforeEntry: 50 };
      const first = await indexHistory(peer, 1, session, "needl*", { ...bounds, limit: 1 });
      eq([first.hits.map(hit => [hit.entry, hit.role, hit.snippet]), first.more, first.indexedThrough],
        [[[4, "user", "needle two"]], true, 50]);
      const all = await indexHistory(peer, 2, session, "needl*", { ...bounds, limit: 20 });
      eq(all.hits.map(hit => hit.entry), [4, 3]);
      eq(await indexHistory(peer, 3, session, "...", bounds), { hits: [], more: false, indexedThrough: 50 });
    });
    await run("[#5180] native history queries require all terms and handle phrases and prefixes literally", async () => {
      const { index } = await searchPeer();
      const session = "b9-query";
      for (const [i, value] of [
        "tx draft next diff ts R6", "compaction reload exact phrase other",
        "compaction only exact broken phrase other", "a OR b NEAR c", "a b c",
      ].entries()) {
        eq((await index(session, i, i + 1, value)).through, i + 1);
      }
      const peer = await local();
      peer.send(hold(1, ["things", 1, PLACES[2]]));
      await peer.bound(1);
      for (const [i, [query, entries]] of ([
        ["tx.draft", [1]], ["next/diff.ts R6", [1]], ["compac* reload", [2]],
        ['"exact phrase" other', [2]], ['a OR b NEAR( "c', [4]], ["  ... --- ", []],
      ] as const).entries()) {
        eq((await indexHistory(peer, i + 1, session, query)).hits.map(hit => hit.entry), entries);
      }
    });
    await run("[#15671] a native directory stays quiet on equal refresh and sends a retained row's own diff", async () => {
      const { dir, names } = numberedFolder("b9equal", 3);
      const view = await folderWindow(dir);
      eq(await callMethod(view.peer, 1, 1, {}), undefined);
      await view.peer.ping();
      writeFileSync(join(dir, names[1]), "changed");
      const { page, ops, state } = await view.update(2, 1, view.page);
      eq([...state.members.keys()], [0]);
      eq(page.rows.map(row => row.name), names);
      const dictionary = new Map(ops.filter(op => op[0] === "#").map(op => [op[1], op[2]]));
      const edits = ops.filter(op => op[0] !== "#").map(op => [op[0], dictionary.get(op[1]) ?? op[1], op[2]]);
      ok(edits.some(([op, path, value]) => op === "s" && JSON.stringify(path) === '["rows",1,"size"]' && value === 7));
      ok(edits.every(([op, path]) => op === "s" &&
        Array.isArray(path) && path[0] === "rows" && path[1] === 1 &&
        (path[2] === "size" || path[2] === "modified")));
    });
    await run("[#15683] native More moves its page end until exhausted and a later append joins", async () => {
      const { dir, names } = numberedFolder("b9page-", 407);
      const view = await folderWindow(dir);
      const first = await view.update(1, 0, view.page);
      eq([first.page.rows.map(row => row.name), first.page.moreAfter], [names.slice(0, 400), true]);
      const second = await view.update(2, 0, first.page);
      eq([second.page.rows.map(row => row.name), second.page.moreAfter], [names, false]);
      writeFileSync(join(dir, "z"), "");
      const third = await view.update(3, 1, second.page);
      eq([third.page.rows.map(row => row.name), third.page.moreAfter], [[...names, "z"], false]);
      await view.peer.ping();
    });
    await run("invalid browser credentials cannot open a mutation channel", async () => {
      await rejects(websocket(port, "invalid"), /upgrade rejected/);
      await (await web()).ping();
    });
    await run("revoked credentials close an existing browser mutation channel", async () => {
      const c = await web();
      c.send(hold(1, WORKSPACE, { workspace: "home" }));
      await c.bound(1);
      eq(await authPost(port, "sign-out", `Authorization: Bearer ${token}`, "", 204), "");
      eq(await within(c.ended, "revoked link closing"), 4401);
      await rejects(websocket(port, token), /upgrade rejected/);
    });
    await run("#11692 server commands still apply and stop after live reload", async () => {
      const observer = await local();
      observer.send(hold(1, ["chord.relay.status", 1, PLACES[2]]));
      await observer.bound(1);
      for (let n = 0; n < 2; n++) {
        eq((await command("apply")).value, "applied");
        for (const applying of [true, false]) {
          const [state] = await observer.states();
          const [[, status]] = state.members.get(0) as [string, { applying: boolean }][];
          eq(status.applying, applying);
        }
      }
      const ended = once(daemon!, "exit");
      eq((await command("stop")).value, "stopping");
      eq((await within(ended, "graceful stop"))[0], 0);
    });
  } finally {
    try {
      try {
        for (const peer of peers) peer.close();
      } finally {
        await stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    console.log(`${passed} passed, ${failed} failed, 0 skipped`);
    if (failed) process.exitCode = 1;
  }
}

await main();
