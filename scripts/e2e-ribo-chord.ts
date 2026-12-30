#!/usr/bin/env bun
// Run against a compiled daemon with RIBOD_BIN=/path/to/ribod bun run scripts/e2e-ribo-chord.ts.
import { deepStrictEqual as eq, ok, rejects } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { randomUUID } from "node:crypto";

const IPC = { hello: 1, wire: 2, ping: 5, pong: 6 } as const;
const W = { hello: 0, hold: 1, release: 2, call: 3, bound: 5, state: 6,
  failed: 7, result: 8, error: 9, ack: 13, ping: 15, pong: 16, follow: 19 } as const;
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
  const json = Buffer.from(JSON.stringify(value));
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

function hold(id: number, [name, version, fp]: Contract, params: unknown = {}, follows?: number[]): Buffer {
  return wire(W.hold, v(id), text(name), v(version), Buffer.from(fp, "hex"), part(params),
    text("local"), text("{}"), follows ? wire(16, v(follows.length), ...follows.map(v), v(1)) : Buffer.of(0));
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
  const members = new Map(r.list(() => [r.uint(), r.jsonPart()] as const));
  const flags = r.uint();
  const failures = r.list(() => [r.uint(), JSON.parse(r.text())], Math.floor(flags / 4));
  const retired = flags & 1 ? r.list(() => r.uint()) : [];
  const fresh = flags & 2 ? r.list(() => [r.uint(), r.uint()]) : [];
  return { id, members, failures, retired, fresh };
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
  const ended = new Promise<void>((res) => socket.addEventListener("close", () => { inbox.close(); res(); }, { once: true }));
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
  return new Peer(inbox, (body) => socket.send(body), () => socket.close(), ended);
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
    if (!daemon?.pid || daemon.exitCode !== null || daemon.signalCode !== null) return;
    const ended = once(daemon, "exit");
    daemon.kill("SIGKILL");
    await within(ended, "daemon exit");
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
      await within(c.ended, "version rejection");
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

    for (const [name, frame] of [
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

    await run("truncated Wire payload closes only its WebSocket connection", async () => {
      const [bad, good] = await Promise.all([web(), web()]);
      bad.send(wire(W.call, v(1), v(1), v(0), v(1), v(4), Buffer.of(0x7b)));
      await within(bad.ended, "malformed WebSocket frame rejection");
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
    await run("older Follow generations cannot overwrite a newer watch", async () => {
      const c = await web();
      c.send(hold(1, WORKSPACE, { workspace: "home" }, [0]));
      await c.bound(1);
      c.send(follow(1, 3, [2]));
      await c.states();
      c.send(follow(1, 2, [0]));
      await c.ping();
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
        ok(rows.some((row) => row.id === "wire-persisted"));
      }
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
      await within(c.ended, "revoked link closing");
      await rejects(websocket(port, token), /upgrade rejected/);
    });
  } finally {
    for (const peer of peers) peer.close();
    await stop();
    rmSync(root, { recursive: true, force: true });
    console.log(`${passed} passed, ${failed} failed, 0 skipped`);
    if (failed) process.exitCode = 1;
  }
}

await main();
