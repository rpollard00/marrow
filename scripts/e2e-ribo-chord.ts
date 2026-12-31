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

async function unix(path: string) {
  const socket = createConnection(path);
  const inbox = new Inbox();
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 12) {
      eq([...pending.subarray(0, 4)], [0x43, 0x49, 1, 0]);
      const size = pending.readUInt32LE(8);
      if (pending.length < 12 + size) break;
      inbox.push({ type: pending.readUInt32LE(4), body: pending.subarray(12, 12 + size) });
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
    const response = await fetch(`http://127.0.0.1:${port}/_pi-roam/sign-in/owner/`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: reply.token }), signal: AbortSignal.timeout(4_000),
    });
    eq(response.status, 200);
    const session = await response.json() as { token: string };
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
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    try {
      await within(exited, "graceful daemon exit", 2_000);
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await exited;
  }
  async function local(greet = true) {
    const peer = await unix(path);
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
    try {
      const [status] = await within(once(proc, "exit"), label, timeout);
      eq(status, 0, log || label);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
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
      if (writer.exitCode === null) {
        writer.kill();
        await within(writer.exited, "stopping WAL writer");
      }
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
      ok(JSON.stringify(await c.error(1)).includes("Unbound hold"));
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
    await run("daemon inflates a compressed request larger than 16 KiB decoded", async () => {
      const c = await local();
      const name = "text".repeat(8_000);
      c.send(hold(1, PLACES));
      await c.bound(1);
      c.send(call(1, 1, 1, { id: "wire-compressed", name, directory: dirs.home }, true));
      const [state] = await c.states();
      const reply = await c.result(1);
      eq(reply.compressed, 1);
      eq(state.compressed, 1);
      eq((reply.body as { name: string }).name, name);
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
        eq(await c.error(65), { kind: "plugin", code: "invalid_request", message: "Unbound hold" });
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
      await run(`${transport} isolates released hold errors while sibling keeps receiving deltas`, async () => {
        const c = await open();
        c.send(hold(1, PLACES));
        c.send(hold(2, PLACES));
        await c.bound(1);
        await c.bound(2);
        c.send(wire(W.release, v(1)));
        c.send(call(1, 1, 0, { method: "places.get", id: "wire-persisted" }));
        ok(JSON.stringify(await c.error(1)).includes("Unbound hold"));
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
        const pad = "nested-frame-".repeat(1500);
        c.send(hold(1, PLACES));
        await c.bound(1);
        c.send(call(1, 1, 1, { id: `big-${transport.toLowerCase()}`, name: pad, directory: dirs.home }));
        const [st] = await c.states();
        const res = await c.result(1);
        eq(st.compressed, 1);
        eq(res.compressed, 1);
        eq((res.body as { name: string }).name, pad);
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
      const clients = await Promise.all([local(), web()]);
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
      const clients = await Promise.all([local(), web()]);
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
      const clients = await Promise.all([local(), web()]);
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
        if (probe.exitCode === null && probe.signalCode === null) probe.kill();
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
    async function attach(ticket: string) {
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
      peer.send(wire(W.hello, v(6), Buffer.from(incarnation.replaceAll("-", ""), "hex"), v(20)));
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
        target.send(upstream(origin, wire(W.result, v(1), v(1), part("late"))));
        await target.ping();
        page.send(routed(1, "revoked"));
        await failedHold(page, 1, 3, "forbidden");
        setAccess("revoked", true);
        eq(await bindPeer(page, target, "revoked"), origin);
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
          const origin = await bindPeer(page, first, session);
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
            page.send(routed(1, session, 2));
            eq(await receivedHold(replacement, session, 1, "person", 2), origin);
          }
          replacement.send(upstream(origin, snapshot(1, "fresh")));
          eq((await page.bound(1)).members.get(0), "fresh");
          await credit(replacement, origin);
        });
      }
      await run("A released old hold cannot consume a sibling's credit for a filtered Bound", async () => {
        seedSession("credit");
        const [page, target] = await Promise.all([web(), worker("credit")]);
        const origin = await bindPeer(page, target, "credit");
        page.send(wire(W.release, v(1)));
        eq((await target.inbox.read()).body, upstream(origin, wire(W.release, v(1))));
        target.send(upstream(origin, snapshot(1, "stale")));
        const empty = await page.frame(W.bound);
        eq(empty.uint(), 0);
        empty.done();
        page.send(wire(W.ack));
        await credit(target, origin);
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
        target.send(upstream(origin, snapshot(2, "late")));
        await expectWire(page, wire(W.bound, v(0)));
        page.send(wire(W.ack));
        await credit(target, origin);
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
        target.send(upstream(origin, wire(W.state, v(1), stateEntry(2, "late"))));
        await expectWire(page, wire(W.state, v(0)));
        page.send(wire(W.ack));
        await credit(target, origin);
        await target.ping();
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
        const name = "x".repeat(size);
        peer.send(call(id, 1, 1, { id: `batch4-ascii-${id}`, name }));
        await peer.states();
        const reply = await peer.frame(W.result);
        eq([reply.uint(), reply.uint()], [id, 1]);
        const start = reply.offset;
        const tag = reply.uint();
        eq(tag % 2, compressed);
        if (compressed) ok(Math.floor(tag / 2) < 200);
        reply.offset = start;
        eq((reply.jsonPart() as { name: string }).name, name);
        reply.done();
      }
    });
    await run("[#16378] native result compression measures UTF-8 bytes", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      for (const [id, char, compressed] of [[1, "x", 0], [2, "界", 1]] as const) {
        const name = char.repeat(6_000);
        peer.send(call(id, 1, 1, { id: `batch4-utf8-${id}`, name }));
        await peer.states();
        const result = await peer.result(id);
        eq(result.compressed, compressed);
        eq((result.body as { name: string }).name, name);
      }
    });
    await run("[#16381] the provider opens a raw-deflated argument within the decoded limit", async () => {
      const peer = await local();
      peer.send(hold(1, PLACES));
      await peer.bound(1);
      const name = "x".repeat(99_000);
      const request = call(1, 1, 1, { id: "batch4-inflated", name }, true);
      ok(request.length < 1_000);
      peer.send(request);
      const [state] = await peer.states();
      const { body } = await peer.result(1);
      eq((body as { name: string }).name, name);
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
    await run("invalid browser credentials cannot open a mutation channel", async () => {
      await rejects(websocket(port, "invalid"), /upgrade rejected/);
      await (await web()).ping();
    });
    await run("revoked credentials close an existing browser mutation channel", async () => {
      const c = await web();
      c.send(hold(1, WORKSPACE, { workspace: "home" }));
      await c.bound(1);
      const response = await fetch(`http://127.0.0.1:${port}/_pi-roam/sign-out`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4_000),
      });
      eq(response.status, 204);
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
