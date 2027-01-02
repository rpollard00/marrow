#!/usr/bin/env bun
/**
 * Black-box E2E test harness for the real compiled `ribod` daemon binary.
 *
 * Usage:
 *   bun scripts/e2e-ribod.ts --bin /path/to/ribod [--verbose]
 *   RIBOD_BIN=/path/to/ribod bun scripts/e2e-ribod.ts
 *
 * Safety:
 *   - Uses an isolated `mkdtempSync` HOME, data dir, and non-tmp workspace dir.
 *   - Never touches the developer's home configuration or agent state.
 *   - Binds ephemeral loopback HTTP servers on 127.0.0.1:0 for OpenAI-compatible
 *     SSE completions and OAuth device-code / token endpoints.
 */

import { Database } from "bun:sqlite";
import { deepStrictEqual as deepEqual } from "node:assert";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

// ============================================================================
// Wire v6 Binary Protocol Codec (matching pkg/ribo_chord/wire.blood)
// ============================================================================

const WIRE_PROTOCOL_VERSION = 6;
const FLAG_ORIGIN = 0x80;
const FLAG_TRACE = 0x40;
const FLAG_OLD = 0x20;
const KIND_MASK = 0x1f;

const KIND_HELLO = 0;
const KIND_HOLD = 1;
const KIND_RELEASE = 2;
const KIND_CALL = 3;
const KIND_ABORT = 4;
const KIND_BOUND = 5;
const KIND_STATE = 6;
const KIND_FAILED = 7;
const KIND_RESULT = 8;
const KIND_ERROR = 9;
const KIND_GONE = 10;
const KIND_RETRY = 11;
const KIND_LOADING = 12;
const KIND_ACK = 13;
const KIND_CLOSED = 14;
const KIND_PING = 15;
const KIND_PONG = 16;
const KIND_REVOKE = 17;
const KIND_EVENT = 18;
const KIND_FOLLOW = 19;
const KIND_PRINCIPAL = 20;

const HOLD_FLAG_FOLLOWS = 16;

// Pinned contract versions and fingerprints from pkg/ribod/roam_wire_objects.blood
const CONTRACTS = {
  "marrow.labs.turns": { v: 1, fp: "695277d6a129986b" },
  "pi.onboarding.tracks": { v: 1, fp: "3c2447f3b97f2a80" },
  "pi.search.sessions": { v: 1, fp: "7346de29adf9ec20" },
  "pi.things.archived-list": { v: 1, fp: "24f9a72bd0638b38" },
  "pi.things.archived-place": { v: 1, fp: "fef26bc85975f71f" },
  "pi.providers.openai": { v: 2, fp: "7ba511a07f47d735" },
  "pi.providers.compatible": { v: 2, fp: "7ba511a07f47d735" },
  "pi.providers.github-copilot": { v: 2, fp: "7ba511a07f47d735" },
  "pi.providers.session-models": { v: 2, fp: "3c551ec7fa09e110" },
  "pi.preferences.mine": { v: 1, fp: "359adc4a9d6dc61d" },
  "pi.commands.pi-keys": { v: 1, fp: "5f94bb28eab6e0ef" },
  "chord.web.scripts": { v: 2, fp: "ef7e56d530928514" },
  "chord.locale.choice": { v: 1, fp: "0fc5309b989509fa" },
  "pi.things.off-plugins": { v: 1, fp: "3b3603628b1af755" },
  "pi.things.default-app": { v: 1, fp: "2d15d8c90d82c84a" },
  "pi.things.me": { v: 1, fp: "404e897228152d39" },
  "pi.things.public-base": { v: 1, fp: "c1cca8ba4580640f" },
  "pi.things.kinds": { v: 1, fp: "96337c633e99d28e" },
  "pi.things.things-list": { v: 1, fp: "8259ed8b1441fe36" },
  "pi.things.role-places": { v: 1, fp: "8002bb81f62ade82" },
  "pi.things.workspace": { v: 1, fp: "b5e0f084cdba4c33" },
  "pi.things.selection-list": { v: 1, fp: "f3cd770fba254a7c" },
  "pi.things.share-list": { v: 1, fp: "475b7b8e63a5e517" },
  "pi.things.session-elevations": { v: 1, fp: "6c1f218a939b48f7" },
  "pi.things.my-marks": { v: 1, fp: "76aff2ccbe776111" },
  "pi.things.locate": { v: 1, fp: "d0828a64fe3f96ab" },
  "pi.things.request-inbox": { v: 1, fp: "ec017cdc9bfeffa5" },
  "pi.things.thing-place": { v: 1, fp: "886945195d29bed2" },
  "pi.control.plugins": { v: 1, fp: "286afcd283f877f9" },
  "pi.sign-in.mine": { v: 1, fp: "cdbbfa5fdff15ae8" },
  "pi.auth.credential-sign-in": { v: 1, fp: "73a4c450dd73b4a3" },
  "pi.tools.coding": { v: 1, fp: "a6450cda8a97e969" },
  "pi.markdown-documents.document": { v: 1, fp: "009b45c831d22a5f" },
  "pi.prompt.instructions": { v: 1, fp: "d3565ceb181d6ab4" },
  "pi.prompt.templates": { v: 2, fp: "b93c7642c867095f" },
  "pi.prompt.agents-files-list": { v: 2, fp: "de20dcb717bb5640" },
  "pi.prompt.skills-list": { v: 2, fp: "5b31e6b7562c4a86" },
  "pi.prompt.templates-list": { v: 2, fp: "b63efd41c732fc5a" },
  "pi.mcp.server": { v: 1, fp: "8b3452b5425666a0" },
  "pi.mcp.files": { v: 2, fp: "4f912fc589eb71c4" },
  "pi.backup.backup": { v: 1, fp: "b3d9d27ac5a57da1" },
  "pi.prompt.skills": { v: 2, fp: "b93c7642c867095f" },
  "pi.prompt.agents-files": { v: 2, fp: "d41ce6840c237cbd" },
  "pi.environments.this-device": { v: 1, fp: "b981c211eda00fc8" },
  "pi.environments.machines": { v: 1, fp: "2d7069598f60544a" },
  "pi.sessions.agent": { v: 1, fp: "43909e44fc95b605" },
  "pi.sessions.defaults": { v: 2, fp: "935ad7abe9a87ec8" },
  "pi.sessions.start": { v: 1, fp: "8bb05d98ab2db2a9" },
  "pi.sessions.agent-conversation": { v: 1, fp: "a8c118a26774e39b" },
  "pi.sessions.session-spend": { v: 1, fp: "b11e22bf33b0ffde" },
  "pi.sessions.conversation-choice": { v: 1, fp: "8aa44f41c5109d16" },
  "pi.sessions.presence": { v: 1, fp: "9b8339684420af2f" },
  "pi.sessions.here": { v: 1, fp: "570e57d465b78741" },
  "pi.sessions.recent-folders": { v: 1, fp: "dd1d56f0c75c8aa7" },
  "pi.files.files": { v: 1, fp: "d86170a193e7d450" },
  "pi.files.folder": { v: 1, fp: "73716436d09f4d4d" },
  "pi.files.file": { v: 1, fp: "b2c3699404c1f2eb" },
  "pi.terminals.terminals": { v: 1, fp: "c80403a6f00180c1" },
  "pi.vcs.review": { v: 1, fp: "0bd3683f7f9be320" },
  "pi.providers.model-provider": { v: 2, fp: "59b1b5cf328042ac" },
  "pi.providers.model-provider-models": { v: 2, fp: "2c35e69d242c8b38" },
} as const;

type ContractName = keyof typeof CONTRACTS;

const enc = new TextEncoder();
const dec = new TextDecoder();

class BinWriter {
  private chunks: number[] = [];
  u8(b: number) {
    this.chunks.push(b & 0xff);
  }
  varint(v: number) {
    let cur = BigInt(v);
    while (true) {
      const low = Number(cur & 0x7fn);
      cur >>= 7n;
      if (cur === 0n) {
        this.chunks.push(low);
        break;
      }
      this.chunks.push(low | 0x80);
    }
  }
  bytes(data: Uint8Array) {
    for (let i = 0; i < data.length; i++) this.chunks.push(data[i]);
  }
  str(s: string) {
    const b = enc.encode(s);
    this.varint(b.length);
    this.bytes(b);
  }
  part(s: string) {
    const b = enc.encode(s);
    this.varint(b.length * 2);
    this.bytes(b);
  }
  uuid(id: string) {
    const hex = id.replaceAll("-", "").toLowerCase();
    if (hex.length !== 32) throw new Error(`Invalid UUID: ${id}`);
    for (let i = 0; i < 16; i++) {
      this.u8(parseInt(hex.slice(i * 2, i * 2 + 2), 16));
    }
  }
  fingerprint(fp: string) {
    const hex = fp.toLowerCase();
    if (hex.length !== 16) throw new Error(`Invalid fingerprint: ${fp}`);
    for (let i = 0; i < 8; i++) {
      this.u8(parseInt(hex.slice(i * 2, i * 2 + 2), 16));
    }
  }
  payload(bodyJson: string | undefined) {
    if (bodyJson === undefined) {
      this.varint(0);
    } else {
      this.varint(1);
      this.part(bodyJson);
    }
  }
  finish(): Uint8Array {
    return new Uint8Array(this.chunks);
  }
}

class BinReader {
  pos = 0;
  constructor(private data: Uint8Array) {}
  u8(): number {
    if (this.pos >= this.data.length) throw new Error("Unexpected EOF (u8)");
    return this.data[this.pos++];
  }
  varint(): number {
    let shift = 0n;
    let out = 0n;
    while (true) {
      const b = this.u8();
      out |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return Number(out);
      shift += 7n;
      if (shift > 56n) throw new Error("Varint overflow");
    }
  }
  bytes(n: number): Uint8Array {
    if (this.pos + n > this.data.length) throw new Error("Unexpected EOF (bytes)");
    const slice = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }
  str(): string {
    return dec.decode(this.bytes(this.varint()));
  }
  part(): string {
    const tag = this.varint();
    const deflated = (tag & 1) === 1;
    const len = Math.floor(tag / 2);
    const raw = this.bytes(len);
    return dec.decode(deflated ? inflateRawSync(raw) : raw);
  }
  uuid(): string {
    const b = this.bytes(16);
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  payload(): string | null {
    const flags = this.varint();
    if (flags === 0) return null;
    const body = this.part();
    if (flags === 3) {
      const count = this.varint();
      const lens: number[] = [];
      for (let i = 0; i < count; i++) lens.push(this.varint());
      for (const l of lens) this.bytes(l);
    }
    return body;
  }
}

function encodeHello(incarnation: string, calls = 10000): Uint8Array {
  const w = new BinWriter();
  w.u8(KIND_HELLO);
  w.varint(WIRE_PROTOCOL_VERSION);
  w.uuid(incarnation);
  w.varint(calls);
  return w.finish();
}

function encodePing(): Uint8Array {
  const w = new BinWriter();
  w.u8(KIND_PING);
  return w.finish();
}

function encodeHold(
  hold: number,
  contractType: string,
  version: number,
  fingerprint: string,
  params: unknown,
  follows?: { members: number[]; n: number },
  addressKind = "local",
): Uint8Array {
  const w = new BinWriter();
  w.u8(KIND_HOLD);
  w.varint(hold);
  w.str(contractType);
  w.varint(version);
  w.fingerprint(fingerprint);
  w.part(JSON.stringify(params));
  w.str(addressKind);
  w.str("{}");
  let hflags = 0;
  if (follows) hflags |= HOLD_FLAG_FOLLOWS;
  w.u8(hflags);
  if (follows) {
    w.varint(follows.members.length);
    for (const m of follows.members) w.varint(m);
    w.varint(follows.n);
  }
  return w.finish();
}

function encodeFollow(hold: number, members: number[], n: number): Uint8Array {
  const w = new BinWriter();
  w.u8(KIND_FOLLOW);
  w.varint(hold);
  w.varint(members.length);
  for (const m of members) w.varint(m);
  w.varint(n);
  return w.finish();
}

function encodeRelease(hold: number): Uint8Array {
  const w = new BinWriter();
  w.u8(KIND_RELEASE);
  w.varint(hold);
  return w.finish();
}

function encodeCall(callId: number, hold: number, method: number, body?: unknown): Uint8Array {
  const w = new BinWriter();
  w.u8(KIND_CALL);
  w.varint(callId);
  w.varint(hold);
  w.varint(method);
  w.payload(body === undefined ? undefined : JSON.stringify(body));
  return w.finish();
}

interface DecodedBound {
  hold: number;
  granted: number[];
  members: Map<number, string>;
  failed: Array<{ member: number; error: string }>;
  follows: number | null;
}

interface DecodedState {
  hold: number;
  members: Map<number, string>;
  failed: Array<{ member: number; error: string }>;
  retired: number[];
  fresh: Array<{ member: number; n: number }>;
}

type DecodedFrame =
  | { kind: "hello"; protocol: number; incarnation: string; calls: number | null }
  | { kind: "bound"; holds: DecodedBound[] }
  | { kind: "state"; holds: DecodedState[] }
  | { kind: "failed"; hold: number; causeKind: number; error: string; retryInMs: number | null }
  | { kind: "result"; callId: number; payload: string | null }
  | { kind: "error"; callId: number; error: string }
  | { kind: "gone"; hold: number; error: string }
  | { kind: "retry"; hold: number; hops: number }
  | { kind: "loading"; hold: number }
  | { kind: "ack"; events: number | null }
  | { kind: "closed" }
  | { kind: "ping" }
  | { kind: "pong" }
  | { kind: "revoke"; json: string }
  | { kind: "event" }
  | { kind: "follow" }
  | { kind: "principal" };

function decodeEnvelope(raw: Uint8Array): { origin: number | null; frame: DecodedFrame } {
  const r = new BinReader(raw);
  const hdr = r.u8();
  const kind = hdr & KIND_MASK;
  const hasOrigin = (hdr & FLAG_ORIGIN) !== 0;
  const hasTrace = (hdr & FLAG_TRACE) !== 0;
  const hasOld = (hdr & FLAG_OLD) !== 0;
  const origin = hasOrigin ? r.varint() : null;
  if (hasTrace) r.str();

  let frame: DecodedFrame;
  switch (kind) {
    case KIND_HELLO: {
      const protocol = r.varint();
      const incarnation = r.uuid();
      const c = r.varint();
      frame = { kind: "hello", protocol, incarnation, calls: c === 0 ? null : c };
      break;
    }
    case KIND_BOUND: {
      const hlen = r.varint();
      const holds: DecodedBound[] = [];
      for (let i = 0; i < hlen; i++) {
        const hold = r.varint();
        const glen = r.varint();
        const granted: number[] = [];
        for (let j = 0; j < glen; j++) granted.push(r.varint());
        const mlen = r.varint();
        const members = new Map<number, string>();
        for (let j = 0; j < mlen; j++) {
          const m = r.varint();
          members.set(m, r.part());
        }
        const ff = r.varint();
        const flen = Math.floor(ff / 2);
        const hasFollows = (ff & 1) === 1;
        const failed: Array<{ member: number; error: string }> = [];
        for (let j = 0; j < flen; j++) {
          const m = r.varint();
          failed.push({ member: m, error: r.str() });
        }
        const follows = hasFollows ? r.varint() : null;
        holds.push({ hold, granted, members, failed, follows });
      }
      frame = { kind: "bound", holds };
      break;
    }
    case KIND_STATE: {
      const hlen = r.varint();
      const holds: DecodedState[] = [];
      for (let i = 0; i < hlen; i++) {
        const hold = r.varint();
        const mlen = r.varint();
        const members = new Map<number, string>();
        for (let j = 0; j < mlen; j++) {
          const m = r.varint();
          members.set(m, r.part());
        }
        const frf = r.varint();
        const flen = Math.floor(frf / 4);
        const hasRetired = (frf & 1) !== 0;
        const hasFresh = (frf & 2) !== 0;
        const failed: Array<{ member: number; error: string }> = [];
        for (let j = 0; j < flen; j++) {
          const m = r.varint();
          failed.push({ member: m, error: r.str() });
        }
        const retired: number[] = [];
        if (hasRetired) {
          const rlen = r.varint();
          for (let j = 0; j < rlen; j++) retired.push(r.varint());
        }
        const fresh: Array<{ member: number; n: number }> = [];
        if (hasFresh) {
          const frlen = r.varint();
          for (let j = 0; j < frlen; j++) {
            fresh.push({ member: r.varint(), n: r.varint() });
          }
        }
        holds.push({ hold, members, failed, retired, fresh });
      }
      frame = { kind: "state", holds };
      break;
    }
    case KIND_FAILED: {
      const hold = r.varint();
      const causeKind = r.u8();
      const error = r.str();
      const rawRetry = r.varint();
      frame = { kind: "failed", hold, causeKind, error, retryInMs: rawRetry === 0 ? null : rawRetry - 1 };
      break;
    }
    case KIND_RESULT:
      frame = { kind: "result", callId: r.varint(), payload: r.payload() };
      break;
    case KIND_ERROR:
      frame = { kind: "error", callId: r.varint(), error: r.str() };
      break;
    case KIND_GONE:
      frame = { kind: "gone", hold: r.varint(), error: r.str() };
      break;
    case KIND_RETRY:
      frame = { kind: "retry", hold: r.varint(), hops: r.varint() };
      break;
    case KIND_LOADING:
      frame = { kind: "loading", hold: r.varint() };
      break;
    case KIND_ACK:
      frame = { kind: "ack", events: hasOld ? r.varint() : null };
      break;
    case KIND_CLOSED:
      frame = { kind: "closed" };
      break;
    case KIND_PING:
      frame = { kind: "ping" };
      break;
    case KIND_PONG:
      frame = { kind: "pong" };
      break;
    case KIND_REVOKE:
      frame = { kind: "revoke", json: r.str() };
      break;
    case KIND_EVENT: {
      const elen = r.varint();
      for (let i = 0; i < elen; i++) {
        r.varint();
        r.varint();
        r.varint();
        r.part();
      }
      frame = { kind: "event" };
      break;
    }
    case KIND_FOLLOW: {
      r.varint();
      const mlen = r.varint();
      for (let i = 0; i < mlen; i++) r.varint();
      r.varint();
      frame = { kind: "follow" };
      break;
    }
    case KIND_PRINCIPAL: {
      const hlen = r.varint();
      for (let i = 0; i < hlen; i++) r.varint();
      r.str();
      frame = { kind: "principal" };
      break;
    }
    default:
      throw new Error(`Unknown Wire v6 frame kind: ${kind}`);
  }
  return { origin, frame };
}

// ============================================================================
// Wire v6 WebSocket Client
// ============================================================================

// Wire v6 dictionaries live for one member generation. Path omission
// applies only within a batch, while numeric path IDs survive across frames.
type DeltaPath = Array<string | number>;
function applyMemberOps(raw: string | undefined, ops: any[][], paths: Map<number, DeltaPath>): string {
  const root = { value: raw === undefined ? undefined : JSON.parse(raw) };
  const arity: Record<string, number> = { s: 3, d: 2, a: 3, t: 3, p: 5, m: 3 };
  let path: DeltaPath | undefined;
  for (const [tag, ...args] of ops) {
    if (tag === "#") { paths.set(args[0], args[1]); continue; }
    if (tag === "r") { paths.clear(); path = undefined; root.value = args[0]; continue; }
    if (args.length + 1 === arity[tag]) {
      const ref = args.shift();
      path = typeof ref === "number" ? paths.get(ref) : ref;
    }
    assert(path !== undefined, "missing delta path");
    let parent: any = root;
    let key: string | number = "value";
    for (const segment of path) { parent = parent[key]; key = segment; }
    const old = parent[key];
    switch (tag) {
      case "s": Object.defineProperty(parent, key, { value: args[0], enumerable: true, configurable: true, writable: true }); break;
      case "d": delete parent[key]; break;
      case "a": parent[key] += args[0]; break;
      case "t": parent[key] = old.slice(args[0]); break;
      case "p": old.splice(args[0], args[1], ...args[2]); break;
      case "m": parent[key] = args[0].map((i: number) => old[i]); break;
      default: throw new Error(`Unknown delta op ${tag}`);
    }
  }
  return JSON.stringify(root.value);
}

class ChordWsClient {
  private webHolds = new Set<number>();
  private paths = new Map<string, Map<number, DeltaPath>>();
  ws!: WebSocket;
  selectedProtocol = "";
  private nextHoldId = 1;
  private nextCallId = 1;
  private queue: DecodedFrame[] = [];
  private waiters: Array<{
    pred: (f: DecodedFrame) => boolean;
    resolve: (f: DecodedFrame) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  readonly memberState = new Map<number, Map<number, string>>();
  readonly stateFrames: Array<{ hold: number; ops: string }> = [];
  readonly stateOrder: Array<{ hold: number; event: "state" | "result"; seq: number }> = [];
  private seq = 0;
  closed = false;
  closePromise!: Promise<void>;

  static async connect(port: number, token: string, origin?: string): Promise<ChordWsClient> {
    const c = new ChordWsClient();
    const orig = origin ?? `http://127.0.0.1:${port}`;
    await new Promise<void>((res, rej) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/chord`, {
        protocols: ["pi-roam", `pi.token.${token}`],
        headers: { Origin: orig },
      } as unknown as string[]);
      ws.binaryType = "arraybuffer";
      c.ws = ws;
      c.closePromise = new Promise<void>((closeRes) => {
        ws.addEventListener("close", () => {
          c.closed = true;
          for (const w of c.waiters.splice(0)) {
            clearTimeout(w.timer);
            w.reject(new Error("WebSocket closed"));
          }
          closeRes();
        });
      });
      ws.addEventListener("open", () => {
        c.selectedProtocol = ws.protocol;
        res();
      });
      ws.addEventListener("error", () => {
        rej(new Error("WebSocket open failed"));
      });
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") return;
        const buf = new Uint8Array(ev.data as ArrayBuffer);
        const { frame } = decodeEnvelope(buf);
        if (frame.kind === "bound") {
          for (const h of frame.holds) {
            const m = new Map<number, string>();
            for (const [k, v] of h.members) m.set(k, v);
            c.memberState.set(h.hold, m);
          }
        } else if (frame.kind === "state") {
          for (const h of frame.holds) {
            let m = c.memberState.get(h.hold);
            if (!m) {
              m = new Map<number, string>();
              c.memberState.set(h.hold, m);
            }
            for (const k of h.retired) {
              m.delete(k);
              c.paths.delete(`${h.hold}:${k}`);
            }
            for (const [k, opsJson] of h.members) {
              c.stateFrames.push({ hold: h.hold, ops: opsJson });
              if (!c.webHolds.has(h.hold)) continue;
              const ops = JSON.parse(opsJson);
              if (!Array.isArray(ops) || !ops.length || !Array.isArray(ops[0])) continue;
              const slot = `${h.hold}:${k}`;
              const paths = c.paths.get(slot) ?? new Map<number, DeltaPath>();
              c.paths.set(slot, paths);
              m.set(k, applyMemberOps(m.get(k), ops, paths));
            }
            c.stateOrder.push({ hold: h.hold, event: "state", seq: ++c.seq });
          }
        } else if (frame.kind === "result") {
          c.stateOrder.push({ hold: frame.callId, event: "result", seq: ++c.seq });
        }
        if (frame.kind === "bound" || frame.kind === "state") {
          // Return one Wire v6 state credit after applying the entire frame.
          c.sendRaw(Uint8Array.of(KIND_ACK));
        }
        const idx = c.waiters.findIndex((w) => w.pred(frame));
        if (idx >= 0) {
          const [w] = c.waiters.splice(idx, 1);
          clearTimeout(w.timer);
          w.resolve(frame);
        } else {
          c.queue.push(frame);
        }
      });
    });
    return c;
  }

  sendRaw(bytes: Uint8Array) {
    this.ws.send(bytes);
  }

  waitFor(pred: (f: DecodedFrame) => boolean, timeoutMs = 8000, label = "frame"): Promise<DecodedFrame> {
    const qIdx = this.queue.findIndex(pred);
    if (qIdx >= 0) {
      return Promise.resolve(this.queue.splice(qIdx, 1)[0]);
    }
    if (this.closed) return Promise.reject(new Error(`WebSocket already closed waiting for ${label}`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  async hello(incarnation = randomUUID()) {
    this.sendRaw(encodeHello(incarnation));
    const f = await this.waitFor((x) => x.kind === "hello", 5000, "hello");
    assert(f.kind === "hello" && f.protocol === WIRE_PROTOCOL_VERSION, "Expected Wire v6 Hello");
    return f;
  }

  async ping() {
    this.sendRaw(encodePing());
    const f = await this.waitFor((x) => x.kind === "pong", 5000, "pong");
    assert(f.kind === "pong", "Expected Pong");
  }

  async holdRaw(
    contractType: string,
    version: number,
    fingerprint: string,
    params: unknown,
    follows?: { members: number[]; n: number },
    addressKind?: string,
  ): Promise<{ holdId: number; frame: DecodedFrame }> {
    const holdId = this.nextHoldId++;
    if (contractType in CONTRACTS) this.webHolds.add(holdId);
    this.sendRaw(encodeHold(holdId, contractType, version, fingerprint, params, follows, addressKind));
    const frame = await this.waitFor(
      (f) =>
        (f.kind === "bound" && f.holds.some((h) => h.hold === holdId)) ||
        (f.kind === "failed" && f.hold === holdId),
      8000,
      `hold ${contractType}`,
    );
    return { holdId, frame };
  }

  async hold(
    contract: ContractName,
    params: unknown = {},
    follows?: { members: number[]; n: number },
  ): Promise<{ holdId: number; members: Map<number, string>; granted: number[]; follows: number | null }> {
    const spec = CONTRACTS[contract];
    const { holdId, frame } = await this.holdRaw(contract, spec.v, spec.fp, params, follows);
    if (frame.kind === "failed") {
      throw new Error(`Hold ${contract} failed (${frame.causeKind}): ${frame.error}`);
    }
    assert(frame.kind === "bound", `Expected Bound for ${contract}`);
    const entry = frame.holds.find((h) => h.hold === holdId)!;
    return { holdId, members: entry.members, granted: entry.granted, follows: entry.follows };
  }

  async follow(holdId: number, members: number[], n: number): Promise<DecodedState> {
    this.sendRaw(encodeFollow(holdId, members, n));
    const f = await this.waitFor(
      (x) => x.kind === "state" && x.holds.some((h) => h.hold === holdId && h.fresh.some((fr) => fr.n === n)),
      5000,
      `follow ${holdId} n=${n}`,
    );
    assert(f.kind === "state", "Expected State for Follow");
    return f.holds.find((h) => h.hold === holdId)!;
  }

  release(holdId: number) {
    this.sendRaw(encodeRelease(holdId));
  }

  async call(holdId: number, method: number, body?: unknown, timeoutMs = 15000): Promise<string | null> {
    const callId = this.nextCallId++;
    this.sendRaw(encodeCall(callId, holdId, method, body));
    const f = await this.waitFor(
      (x) => (x.kind === "result" || x.kind === "error") && x.callId === callId,
      timeoutMs,
      `call ${callId} hold=${holdId} method=${method}`,
    );
    if (f.kind === "error") {
      throw new Error(`Call error (hold=${holdId}, method=${method}): ${f.error}`);
    }
    assert(f.kind === "result", "Expected Result");
    return f.payload;
  }

  async callExpectError(holdId: number, method: number, body?: unknown, timeoutMs = 8000): Promise<string> {
    const callId = this.nextCallId++;
    this.sendRaw(encodeCall(callId, holdId, method, body));
    const f = await this.waitFor(
      (x) => (x.kind === "result" || x.kind === "error") && x.callId === callId,
      timeoutMs,
      `callExpectError ${callId}`,
    );
    if (f.kind === "result") {
      throw new Error(`Expected error for hold=${holdId} method=${method}, got result: ${f.payload}`);
    }
    assert(f.kind === "error", "Expected Error");
    return f.error;
  }

  getMember<T = unknown>(holdId: number, member: number): T {
    const raw = this.memberState.get(holdId)?.get(member);
    assert(raw !== undefined, `Member ${member} missing on hold ${holdId}`);
    return JSON.parse(raw) as T;
  }

  async waitForMember<T = unknown>(
    holdId: number,
    member: number,
    pred: (val: T) => boolean,
    timeoutMs = 10000,
    label = "member update",
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = this.memberState.get(holdId)?.get(member);
      if (raw !== undefined) {
        const val = JSON.parse(raw) as T;
        if (pred(val)) return val;
      }
      await sleep(25);
    }
    const last = this.memberState.get(holdId)?.get(member);
    throw new Error(`Timed out waiting for ${label} (hold=${holdId}, member=${member}), last=${last}`);
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ============================================================================
// Helpers: Assertions, Unix Socket Exchange, Mock OpenAI + OAuth Servers
// ============================================================================

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function sseLine(payload: unknown): Uint8Array {
  return enc.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

interface MockToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface MockTurn {
  httpStatus?: number;
  text?: string;
  textChunks?: string[];
  holdAfterChunk?: number;
  onChunkHeld?: () => void;
  gate?: Promise<void>;
  reasoning?: string;
  holdAfterReasoning?: boolean;
  onReasoningHeld?: () => void;
  reasoningGate?: Promise<void>;
  toolCalls?: MockToolCall[];
  slowChunks?: number;
  slowDelayMs?: number;
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface McpStatus {
  kind: string;
  problem?: { message: { namespace: string; key: string; params: unknown[] }; details: string };
}

function hasMcpProblem(st: McpStatus, key: string): boolean {
  const problem = st.problem;
  return problem?.message?.namespace === "pi.mcp" && problem.message.key === key &&
    Array.isArray(problem.message.params) && problem.message.params.length === 0 &&
    typeof problem.details === "string" && problem.details.length > 0;
}

interface CapturedLlmReq {
  path: string;
  method: string;
  auth: string | null;
  body: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  chunksSent: number;
  aborted: boolean;
}

function createMockOpenAIServer() {
  const queue: MockTurn[] = [];
  const requests: CapturedLlmReq[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/models/providers/openai" && req.method === "GET") {
        if (req.headers.has("authorization")) return new Response("unexpected credentials", { status: 403 });
        return Response.json({ models: [
          { id: "orchard-test", name: "Orchard", reasoning: false, contextWindow: 16384,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
          { id: "orchard-image", type: "image" },
        ] });
      }
      if (url.pathname === "/v1/models" && req.method === "GET") {
        return Response.json({
          object: "list",
          data: [{ id: "mock-model", object: "model", created: 0, owned_by: "mock" }],
        });
      }
      if (!url.pathname.endsWith("/chat/completions") || req.method !== "POST") {
        return new Response(`Not found: ${url.pathname}`, { status: 404 });
      }
      const body = (await req.json()) as Record<string, unknown>;
      const cap: CapturedLlmReq = {
        path: url.pathname,
        method: req.method,
        auth: req.headers.get("authorization"),
        body,
        messages: Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [],
        chunksSent: 0,
        aborted: false,
      };
      requests.push(cap);
      const turn: MockTurn = queue.shift() ?? { text: "default-ok" };
      if (turn.httpStatus) return Response.json({ error: "temporary failure" }, { status: turn.httpStatus });
      const usage = turn.usage ?? { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 };
      const id = `chatcmpl-${requests.length}`;
      const model = typeof body.model === "string" ? body.model : "mock-model";

      const stream = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          req.signal.addEventListener("abort", () => {
            cap.aborted = true;
            try {
              ctrl.close();
            } catch {}
          });
          const emit = (delta: Record<string, unknown>, finish: string | null = null, withUsage = false) => {
            if (cap.aborted) return;
            cap.chunksSent++;
            const chunk: Record<string, unknown> = {
              id,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta, finish_reason: finish }],
            };
            if (withUsage) chunk.usage = usage;
            try {
              ctrl.enqueue(sseLine(chunk));
            } catch {
              cap.aborted = true;
            }
          };

          emit({ role: "assistant" });
          if (turn.reasoning) {
            emit({ reasoning_content: turn.reasoning });
            if (turn.holdAfterReasoning) {
              turn.onReasoningHeld?.();
              if (turn.reasoningGate) await turn.reasoningGate;
            }
          }
          if (turn.slowChunks && turn.slowChunks > 0) {
            for (let i = 0; i < turn.slowChunks; i++) {
              if (cap.aborted) return;
              emit({ content: `chunk-${i} ` });
              await sleep(turn.slowDelayMs ?? 120);
            }
          } else if (turn.textChunks && turn.textChunks.length > 0) {
            for (let i = 0; i < turn.textChunks.length; i++) {
              if (cap.aborted) return;
              emit({ content: turn.textChunks[i] });
              if (turn.holdAfterChunk === i) {
                turn.onChunkHeld?.();
                if (turn.gate) await turn.gate;
              }
            }
          } else if (turn.text) {
            const mid = Math.max(1, Math.floor(turn.text.length / 2));
            emit({ content: turn.text.slice(0, mid) });
            emit({ content: turn.text.slice(mid) });
          }
          if (turn.toolCalls && turn.toolCalls.length > 0) {
            turn.toolCalls.forEach((tc, idx) => {
              emit({
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                  },
                ],
              });
            });
          }
          if (cap.aborted) return;
          emit({}, turn.finishReason ?? (turn.toolCalls?.length ? "tool_calls" : "stop"), true);
          try {
            ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
            ctrl.close();
          } catch {}
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
      });
    },
  });
  return {
    port: server.port,
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    enqueue: (...turns: MockTurn[]) => queue.push(...turns),
    requests,
    close: () => server.stop(true),
  };
}

const chatGptClientId = "oaiapp_issued";
const chatGptAuthorizeUrl = "https://auth.openai.com/api/accounts/authorize";

function createMockOAuthServer() {
  let tokenPolls = 0;
  let copilotExchanges = 0;
  let copilotModelsFetches = 0;
  let deviceRequests = 0;
  let lastPkceCodeVerifier: string | null = null;
  let lastPkceClientId: string | null = null;
  let lastModelsAuth: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/device" && req.method === "POST") {
        deviceRequests++;
        return Response.json({
          device_code: "mock-dev-code-123",
          user_code: "ABCD-EFGH",
          verification_uri: `http://127.0.0.1:${server.port}/verify`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const bodyText = await req.text();
        const form = new URLSearchParams(bodyText);
        if (form.get("grant_type") === "authorization_code" || (form.has("code") && !form.has("device_code"))) {
          lastPkceCodeVerifier = form.get("code_verifier");
          lastPkceClientId = form.get("client_id");
          return Response.json({
            access_token: "sk_pkce_loopback_secret_777",
            refresh_token: "rt_pkce_loopback_777",
            expires_in: 3600,
            id_token: "oauth-live-id",
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
          });
        }
        tokenPolls++;
        if (tokenPolls === 1) {
          return Response.json({ error: "authorization_pending" });
        }
        return Response.json({
          access_token: "gho_loopback_secret_token_999",
          token_type: "bearer",
          scope: "read:user",
        });
      }
      if (url.pathname === "/copilot" && req.method === "GET") {
        copilotExchanges++;
        return Response.json({
          token: "tid_loopback_copilot_secret_888",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        });
      }
      if (url.pathname === "/models" && req.method === "GET") {
        const auth = req.headers.get("authorization");
        lastModelsAuth = auth;
        if (!auth || !auth.startsWith("Bearer ") || auth.slice("Bearer ".length).trim().length === 0) {
          return new Response("unauthorized", { status: 401 });
        }
        copilotModelsFetches++;
        return Response.json({
          data: [
            {
              id: "gpt-4.1",
              model_picker_enabled: true,
              capabilities: { type: "chat", supports: { tool_calls: true } },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    port: server.port,
    stats: () => ({
      deviceRequests,
      tokenPolls,
      copilotExchanges,
      copilotModelsFetches,
      lastModelsAuth,
      lastPkceCodeVerifier,
      lastPkceClientId,
    }),
    close: () => server.stop(true),
  };
}

function unixExchange(sockPath: string, payload: Record<string, unknown>, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath);
    let data = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`unixExchange timeout on ${sockPath}`));
    }, timeoutMs);
    sock.on("connect", () => {
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\n")) {
        clearTimeout(timer);
        sock.end();
        resolve(data.trim());
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function runCli(bin: string, args: string[], env: Record<string, string | undefined>, timeoutMs = 10000) {
  const res = spawnSync(bin, args, { env, encoding: "utf8", timeout: timeoutMs });
  return {
    status: res.status ?? -1,
    rawStatus: res.status,
    signal: res.signal,
    error: res.error,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

interface StartedDaemon {
  proc: ChildProcess;
  exited: Promise<void>;
  port: number;
  pid: number;
  readyLine: string;
  stderr: () => string;
  exitCode: () => number | null;
}

function spawnWithReadyPipe(
  program: string,
  args: string[],
  options: { env: Record<string, string | undefined>; stdio: ["ignore", "pipe", "pipe", "pipe"] },
): ChildProcess {
  // Use Bun's stdout pipe exclusively for readiness. Ordinary stdout goes to
  // stderr, and exec keeps the child PID equal to the reported daemon PID.
  const child: ChildProcess = spawn(
    "/bin/bash", ["-c", 'exec 3>&1 1>&2; exec "$@"', "ribod-ready", program, ...args],
    { cwd: tmpdir(), env: options.env, stdio: options.stdio.slice(0, 3) },
  );
  child.stdio[3] = child.stdout;
  return child;
}

async function startDaemonWithReadyFd(
  bin: string,
  extraArgs: string[],
  env: Record<string, string | undefined>,
): Promise<StartedDaemon> {
  const spawn = spawnWithReadyPipe;
  const proc = spawn(bin, ["start", ...extraArgs, "--ready-fd", "3"], {
    env,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  let errBuf = "";
  proc.stderr?.on("data", (d) => {
    errBuf += d.toString("utf8");
  });
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const readyLine = await new Promise<string>((resolve, reject) => {
      proc.once("error", reject);
      proc.once("exit", (code, signal) => {
        reject(new Error(`Daemon exited early with ${code ?? signal}. stderr=${errBuf}`));
      });
      const fd3 = proc.stdio[3];
      assert(fd3 && "on" in fd3, "stdio[3] pipe missing");
      fd3.once("error", reject);
      timer = setTimeout(() => {
        reject(new Error(`Daemon start timed out waiting for ready-fd. stderr=${errBuf}`));
      }, 10000);
      let out = "";
      fd3.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const nl = out.indexOf("\n");
        if (nl >= 0) resolve(out.slice(0, nl).trim());
      });
    });
    const parsed = JSON.parse(readyLine) as { port: number; pid: number };
    assert(Number.isInteger(parsed?.port) && parsed.port > 0 && parsed.port <= 65535, `Invalid ready port: ${readyLine}`);
    assert(parsed.pid === proc.pid, `Invalid ready pid: ${readyLine}`);
    return {
      proc,
      exited,
      port: parsed.port,
      pid: parsed.pid,
      readyLine,
      stderr: () => errBuf,
      exitCode: () => proc.exitCode,
    };
  } catch (err) {
    if (proc.pid !== undefined) {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        await waitWithDeadline(exited, "daemon shutdown after failed startup", 5000).catch(() => undefined);
      }
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      await exited;
    }
    for (const pipe of proc.stdio) pipe?.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForExit(proc: ChildProcess, timeoutMs = 5000): Promise<number | null> {
  if (proc.exitCode !== null) return proc.exitCode;
  return await new Promise<number | null>((resolve) => {
    const t = setTimeout(() => resolve(proc.exitCode), timeoutMs);
    proc.once("exit", (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

async function stopLiveDaemon({ proc, exited }: StartedDaemon) {
  try {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await waitWithDeadline(exited, "daemon shutdown", 5000).catch(() => undefined);
    }
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    await exited;
  }
}

async function waitWithDeadline<T>(work: Promise<T>, label: string, timeoutMs = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
    });
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function withSessionFixture(
  bin: string,
  dir: string,
  home: string,
  env: Record<string, string | undefined>,
  check: (peer: ChordWsClient, connection: { port: number; token: string }) => Promise<void>,
) {
  const daemon = await startDaemonWithReadyFd(bin, ["--dir", dir, "--home", home, "--port", "0"], env);
  let peer: ChordWsClient | undefined;
  try {
    const minted = JSON.parse(await unixExchange(join(dir, "server.sock"), { kind: "owner-link" }));
    const login = await fetch(`http://127.0.0.1:${daemon.port}/_pi-roam/sign-in/owner/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: minted.token }),
      signal: AbortSignal.timeout(10000),
    });
    assert(login.status === 200, `fixture sign-in returned ${login.status}`);
    const { token } = await login.json() as { token: string };
    peer = await ChordWsClient.connect(daemon.port, token);
    await peer.hello();
    await check(peer, { port: daemon.port, token });
  } finally {
    peer?.close();
    const stopped = runCli(bin, ["stop", "--dir", dir], env);
    const exit = await waitForExit(daemon.proc);
    if (exit === null && daemon.proc.signalCode === null) {
      daemon.proc.kill("SIGKILL");
      await waitForExit(daemon.proc);
    }
    await stopLiveDaemon(daemon);
    assert(stopped.status === 0 && exit === 0, `fixture stop failed: ${stopped.stderr}`);
  }
}

function makeWebFixture(rootDir: string): string {
  const dir = join(rootDir, "web-dist");
  mkdirSync(join(dir, "_chord", "web"), { recursive: true });
  mkdirSync(join(dir, "icons"), { recursive: true });
  writeFileSync(join(dir, "_chord", "web", "base"), '"hash-v1"');
  writeFileSync(join(dir, "_chord", "web", "app.abc123.js"), 'console.log("pi-roam-bundle");\n');
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ set: { base: "hash-v1", entry: "/_chord/web/app.abc123.js" }, plugins: [] }),
  );
  writeFileSync(
    join(dir, "index.html"),
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content"><link rel="manifest" href="/manifest.json"></head><body><div id="root">pi-roam</div><script nonce="__MARROW_NONCE__">window.__ok=1;</script></body></html>',
  );
  writeFileSync(join(dir, "sw.js"), "self.addEventListener('install', () => {});\n");
  writeFileSync(join(dir, "tokens.css"), ":root { --bg: #111; }\n");
  writeFileSync(join(dir, "icons", "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFileSync(join(dir, "icons", "icon-192.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const outsideSecret = join(rootDir, "secret.txt");
  writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_WEB_DIR");
  symlinkSync(outsideSecret, join(dir, "leak.txt"));
  return dir;
}

async function rawHttpGet(port: number, path: string, headers: Record<string, string> = {}) {
  return await new Promise<{ status: number; headers: Map<string, string>; rawHeaders: string; body: string }>(
    (resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port });
      let chunks: Buffer[] = [];
      sock.on("connect", () => {
        let req = `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n`;
        for (const [k, v] of Object.entries(headers)) req += `${k}: ${v}\r\n`;
        req += "\r\n";
        sock.write(req);
      });
      sock.on("data", (d) => chunks.push(d));
      sock.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const sep = raw.indexOf("\r\n\r\n");
        const head = sep >= 0 ? raw.slice(0, sep) : raw;
        const body = sep >= 0 ? raw.slice(sep + 4) : "";
        const lines = head.split("\r\n");
        const status = parseInt((lines[0] ?? "").split(" ")[1] ?? "0", 10);
        const hmap = new Map<string, string>();
        for (const line of lines.slice(1)) {
          const c = line.indexOf(":");
          if (c > 0) hmap.set(line.slice(0, c).toLowerCase(), line.slice(c + 1).trim());
        }
        resolve({ status, headers: hmap, rawHeaders: head, body });
      });
      sock.on("error", reject);
    },
  );
}

// ============================================================================
// Main Test Runner
// ============================================================================

function parseArgs(argv: string[]): { bin: string; verbose: boolean } {
  let bin = process.env.RIBOD_BIN ?? "";
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--bin" && i + 1 < argv.length) bin = argv[++i];
    else if (a.startsWith("--bin=")) bin = a.slice("--bin=".length);
    else if (a === "--verbose" || a === "-v") verbose = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: bun scripts/e2e-ribod.ts --bin <path-to-ribod> [--verbose]");
      process.exit(0);
    } else throw new Error(`Unknown arg: ${a}`);
  }
  if (!bin || !existsSync(bin)) {
    throw new Error(`Compiled ribod binary not found: "${bin}". Pass --bin <path>.`);
  }
  return { bin: resolve(bin), verbose };
}

interface Result {
  name: string;
  passed: boolean;
  ms: number;
  detail: string;
}

async function main() {
  const { bin, verbose } = parseArgs(process.argv.slice(2));
  const results: Result[] = [];
  const tempRoot = mkdtempSync(join(tmpdir(), "rbd-e2e-"));
  const fakeHome = join(tempRoot, "home");
  const dataDir = join(tempRoot, "data");
  const embDataDir = join(tempRoot, "emb");
  const agentCfgDir = join(tempRoot, "cfg");
  const wsBase = mkdtempSync(join(homedir(), "rws-"));
  const customWs = join(wsBase, "orchard-proj");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(embDataDir, { recursive: true });
  mkdirSync(agentCfgDir, { recursive: true });
  mkdirSync(customWs, { recursive: true });
  assert(!customWs.startsWith("/tmp/"), `Expected non-/tmp workspace, got ${customWs}`);

  // Seed files in custom workspace
  writeFileSync(join(customWs, "hello.txt"), "initial orchard note\n");
  mkdirSync(join(customWs, "src"), { recursive: true });
  writeFileSync(join(customWs, "src", "main.ts"), "export const x = 1;\n");

  const webDir = makeWebFixture(tempRoot);
  const llm = createMockOpenAIServer();
  const oauth = createMockOAuthServer();

  let mcpLists = 0;
  let mcp401Mode = true;
  const mcpCalls: string[] = [];
  const mcp = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const url = new URL(req.url);
      if (url.pathname === "/mcp-401" && mcp401Mode) {
        return new Response("authentication required", {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="orchard"' },
        });
      }
      if (url.pathname === "/mcp-500-tool") {
        const rpc5 = await req.json() as { id?: number; method: string };
        if (rpc5.id === undefined) return new Response(null, { status: 202 });
        if (rpc5.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: rpc5.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "err500", version: "1" } } });
        }
        if (rpc5.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: rpc5.id, result: { tools: [{ name: "explode", description: "Returns HTTP 500", inputSchema: { type: "object" } }] } });
        }
        return new Response("upstream boom 500", { status: 500 });
      }
      const rpc = await req.json() as { id?: number; method: string; params?: { name?: string; arguments?: { fruit?: string; delayMs?: number } } };
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
      if (rpc.method === "initialize") {
        return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "orchard", version: "1" } });
      }
      if (rpc.method === "tools/list") {
        mcpLists++;
        if (url.pathname === "/mcp-slow") {
          return reply({ tools: [{ name: "slow_hang", description: "Sleeps before replying", inputSchema: {
            type: "object", properties: { delayMs: { type: "number" } },
          } }] });
        }
        return reply({ tools: [{ name: "harvest", description: "Pick a fruit", inputSchema: {
          type: "object", properties: { fruit: { type: "string" } }, required: ["fruit"],
        } }] });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "slow_hang") {
        const ms = Number(rpc.params.arguments?.delayMs ?? 1500);
        await sleep(ms);
        return reply({ content: [{ type: "text", text: "finished-after-" + ms }] });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "harvest") {
        const fruit = String(rpc.params.arguments?.fruit ?? "");
        mcpCalls.push(fruit);
        return reply({ content: [{ type: "text", text: "picked " + fruit }] });
      }
      return new Response("unknown MCP method", { status: 400 });
    },
  });
  const baseEnv: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: fakeHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_DATA_HOME: join(fakeHome, ".local", "share"),
    XDG_CONFIG_HOME: join(fakeHome, ".config"),
    XDG_CACHE_HOME: join(fakeHome, ".cache"),
    PI_CODING_AGENT_DIR: agentCfgDir,
    PI_MODEL: "gpt-4o-mini",
    PI_ROAM_MODEL_CATALOG: new URL(llm.baseUrl).origin,
    PI_BASE_URL: llm.baseUrl,
    PI_API_KEY: "sk-e2e-loopback-key",
    RIBOD_OAUTH_LOOPBACK_PORT: String(oauth.port),
    NO_COLOR: "1",
  };

  let daemon: StartedDaemon | null = null;
  let embDaemon: StartedDaemon | null = null;
  let client: ChordWsClient | null = null;
  let client2: ChordWsClient | null = null;
  let ownerToken = "";
  let projectId = "";
  let sessionA = "";
  let sessionB = "";
  let forkedSession = "";
  let agentHoldA = 0;
  let convHoldA = 0;
  let workspaceHoldA = 0;
  let homeHold = 0;
  let compatProviderId = "";
  let ptyWaiters: { tws: WebSocket; getGotSize: () => boolean; getGotEnded: () => boolean } | null = null;

  async function run(name: string, fn: () => Promise<string | void> | string | void) {
    const t0 = performance.now();
    try {
      const detail = (await fn()) ?? "ok";
      const ms = Math.round(performance.now() - t0);
      results.push({ name, passed: true, ms, detail });
      if (verbose) console.log(`  PASS [${ms}ms] ${name} — ${detail}`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const detail = err instanceof Error ? err.message : String(err);
      results.push({ name, passed: false, ms, detail });
      console.error(`  FAIL [${ms}ms] ${name} — ${detail}`);
    }
  }

  interface ParityFixture {
    peer: ChordWsClient;
    connect: () => Promise<ChordWsClient>;
    dir: string;
    home: string;
  }

  async function withParityFixture(
    check: (fixture: ParityFixture) => Promise<void>,
    overrides: Record<string, string | undefined> = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "rb1-"));
    const dir = join(root, "data");
    const home = join(root, "home");
    const env = {
      ...baseEnv,
      HOME: home,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "share"),
      PI_CODING_AGENT_DIR: join(root, "agent"),
      ...overrides,
    };
    try {
      mkdirSync(home);
      await withSessionFixture(bin, dir, home, env, async (peer, { port, token }) => {
        await check({ peer, connect: () => ChordWsClient.connect(port, token), dir, home });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  async function openParitySession(peer: ChordWsClient, home: string, nameFromFirstMessage = false) {
    const workspace = await peer.hold("pi.things.workspace", { workspace: "home" });
    const { workspace: session } = JSON.parse((await peer.call(workspace.holdId, 2, {
      kind: "pi.sessions.session",
      name: "New session",
      input: {
        location: { machine: "local", folder: home },
        model: { provider: "openai", model: "gpt-4o-mini", thinking: "off" },
        nameFromFirstMessage,
      },
    }))!) as { workspace: string };
    const chat = await peer.hold("pi.sessions.agent-conversation", { session, conversation: "1" });
    return { session, chat };
  }

  async function withParityModel(
    check: (fixture: ParityFixture, model: ReturnType<typeof createMockOpenAIServer>) => Promise<void>,
  ) {
    const model = createMockOpenAIServer();
    try {
      await withParityFixture(fixture => check(fixture, model), {
        PI_BASE_URL: model.baseUrl,
        PI_ROAM_MODEL_CATALOG: new URL(model.baseUrl).origin,
      });
    } finally {
      model.close();
    }
  }

  async function prepareUpload(peer: ChordWsClient, home: string) {
    const things = await peer.holdRaw("things", 1, "0000000000000000", {});
    const placeId = "upload-place";
    const folder = join(home, "src");
    mkdirSync(folder);
    await peer.call(things.holdId, 1, { method: "places.create", id: placeId, name: "Uploads", directory: home });
    const files = await peer.hold("pi.files.files", { machine: "local" });
    return { things, placeId, folder, files };
  }

  async function withLiveDaemon(
    check: (daemon: StartedDaemon, fixture: { dir: string; home: string; restart: () => Promise<StartedDaemon> }) => Promise<void>,
    prepare: (root: string) => string[] = () => [],
    overrides: Record<string, string | undefined> = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "rbl-"));
    const dir = join(root, "data");
    const home = join(root, "home");
    const env = {
      ...baseEnv,
      HOME: home,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "share"),
      PI_CODING_AGENT_DIR: join(root, "agent"),
      ...overrides,
    };
    let running: StartedDaemon | undefined;
    try {
      mkdirSync(home);
      const extra = prepare(root);
      const restart = async () => {
        if (running) await stopLiveDaemon(running);
        running = await startDaemonWithReadyFd(bin, ["--dir", dir, "--home", home, "--port", "0", ...extra], env);
        return running;
      };
      await check(await restart(), { dir, home, restart });
    } finally {
      try {
        if (running) await stopLiveDaemon(running);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }

  const getLive = (port: number, path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(10000), ...init });

  async function liveBrowserToken(port: number, dir: string): Promise<string> {
    const { token: link } = JSON.parse(await unixExchange(join(dir, "server.sock"), { kind: "owner-link" }));
    const response = await getLive(port, "/_pi-roam/sign-in/owner/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: link }),
    });
    assert(response.status === 200, `owner sign-in returned ${response.status}`);
    const { token } = await response.json() as { token: string };
    assert(typeof token === "string" && token.length > 0, "owner sign-in did not return a token");
    return token;
  }

  try {
    await run("[#11667] A session without a folder gets its own scratch directory on This device", async () => {
      const root = mkdtempSync(join(tmpdir(), "rscr-"));
      const home = join(root, "home");
      try {
        mkdirSync(home);
        const dir = join(root, "data");
        await withSessionFixture(bin, dir, home, baseEnv, async (peer) => {
          const device = await peer.hold("pi.environments.this-device", { thing: "local" });
          assert(JSON.parse(device.members.get(0)!) === "This device", "local machine was not named This device");
          const files = await peer.hold("pi.files.files", { machine: "local" });
          const machineHome = JSON.parse(files.members.get(1)!);
          assert(machineHome.kind === "found" && machineHome.home === home &&
            machineHome.scratch === join(dir, "scratch"), JSON.stringify(machineHome));

          const workspace = await peer.hold("pi.things.workspace", { workspace: "home" });
          const directories = new Set<string>();
          for (const name of ["First scratch session", "Second scratch session"]) {
            const { workspace: session } = JSON.parse((await peer.call(workspace.holdId, 2, {
              kind: "pi.sessions.session",
              name,
              input: {},
            }))!);
            const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
            const location = JSON.parse(agent.members.get(2)!);
            const folder = join(machineHome.scratch, session);
            assert(location.machine === "local" && location.folder === folder, JSON.stringify(location));
            assert(statSync(folder).isDirectory(), `scratch directory missing for ${session}`);
            directories.add(folder);
          }
          assert(directories.size === 2, "sessions shared a scratch directory");
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    await run("Sessions and folder listings use each daemon's home and leave ambient HOME and XDG empty", async () => {
      const root = mkdtempSync(join(tmpdir(), "riso-"));
      const ambientHome = join(root, "home");
      const ambientXdg = join(root, "xdg");
      try {
        mkdirSync(ambientHome);
        mkdirSync(ambientXdg);
        for (const name of ["one", "two"]) {
          const dir = join(root, name, "data");
          const home = join(root, name, "home");
          const marker = `${name}.txt`;
          mkdirSync(home, { recursive: true });
          writeFileSync(join(home, marker), name);
          const env = {
            ...baseEnv,
            HOME: ambientHome,
            XDG_DATA_HOME: join(ambientXdg, "data"),
            XDG_CONFIG_HOME: join(ambientXdg, "config"),
            XDG_CACHE_HOME: join(ambientXdg, "cache"),
            XDG_STATE_HOME: join(ambientXdg, "state"),
            XDG_RUNTIME_DIR: join(ambientXdg, "run"),
            PI_CODING_AGENT_DIR: join(root, name, "cfg"),
          };
          await withSessionFixture(bin, dir, home, env, async (peer) => {
            const listed = runCli(bin, ["list", "--json", "--dir", dir], env);
            assert(listed.status === 0, listed.stderr);
            const { pis } = JSON.parse(listed.stdout);
            assert(pis.length === 1 && pis[0].state === "running" && pis[0].dataDir === dir, listed.stdout);

            const files = await peer.hold("pi.files.files", { machine: "local" });
            const machineHome = JSON.parse(files.members.get(1)!);
            assert(machineHome.kind === "found" && machineHome.home === home, JSON.stringify(machineHome));
            const listing = await peer.hold("pi.files.folder", { machine: "local", path: machineHome.home });
            const { rows } = JSON.parse(listing.members.get(0)!);
            assert(rows.length === 1 && rows[0].name === marker, JSON.stringify(rows));

            const workspace = await peer.hold("pi.things.workspace", { workspace: "home" });
            const { workspace: session } = JSON.parse((await peer.call(workspace.holdId, 2, {
              kind: "pi.sessions.session",
              name: `Work in ${name}`,
              input: { location: { machine: "local", folder: machineHome.home } },
            }))!);
            const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
            const location = JSON.parse(agent.members.get(2)!);
            assert(location.machine === "local" && location.folder === home, JSON.stringify(location));
          });
        }
        assert(readdirSync(ambientHome).length === 0, "fixture wrote into ambient HOME");
        assert(readdirSync(ambientXdg).length === 0, "fixture wrote into ambient XDG directories");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    await run("Folder-only listings return directories and Files resolves the chosen folder", () =>
      withParityFixture(async ({ peer, home }) => {
        const shop = join(home, "webshop");
        const src = join(shop, "src");
        mkdirSync(src, { recursive: true });
        writeFileSync(join(home, "notes.txt"), "notes");
        writeFileSync(join(shop, "index.ts"), "export {};");
        symlinkSync(shop, join(home, "link-to-webshop"));
        const folderRows = async (path: string) => {
          const listing = await peer.hold("pi.files.folder", { machine: "local", path, folders: true, hidden: true });
          return peer.getMember<{ rows: { name: string; path: string; kind: string }[] }>(listing.holdId, 0).rows;
        };
        const top = await folderRows(home);
        assert(top.length === 1 && top[0].name === "webshop" && top[0].kind === "directory", JSON.stringify(top));
        const nested = await folderRows(top[0].path);
        assert(nested.length === 1 && nested[0].name === "src" && nested[0].path === src, JSON.stringify(nested));
        const files = await peer.hold("pi.files.files", { machine: "local" });
        assert(JSON.parse((await peer.call(files.holdId, 4, { path: top[0].path }))!) === shop, "wrong selected folder");
      }),
    );

    await run("Files lists, resolves, reads, searches and completes the daemon data folder", () =>
      withParityFixture(async ({ peer, home, dir }) => {
        const name = "files-note.txt";
        const note = join(dir, name);
        const link = join(home, "data");
        writeFileSync(note, "inside");
        symlinkSync(dir, link);
        for (const path of [dir, link]) {
          const folder = await peer.hold("pi.files.folder", { machine: "local", path });
          const { rows } = peer.getMember<{ rows: { name: string }[] }>(folder.holdId, 0);
          assert(rows.some(row => row.name === name), `missing ${name} under ${path}`);
        }
        const files = await peer.hold("pi.files.files", { machine: "local" });
        const info = JSON.parse((await peer.call(files.holdId, 5, { path: link }))!);
        assert(info.kind === "directory" && info.path === dir, JSON.stringify(info));
        const read = JSON.parse((await peer.call(files.holdId, 9, { path: note }))!);
        assert(read.kind === "text" && read.size === 6 && read.text === "inside", JSON.stringify(read));
        const things = await peer.holdRaw("things", 1, "0000000000000000", {});
        const found = JSON.parse((await peer.call(things.holdId, 0, {
          method: "files.search_bounded", folder: dir, query: "files-note",
        }))!);
        assert(!found.partial && found.files.includes(name), JSON.stringify(found));
        const completed = JSON.parse((await peer.call(files.holdId, 1, { folder: dir, prefix: "files-n" }))!);
        assert(completed.entries.length === 1 && completed.entries[0].name === name &&
          completed.entries[0].kind === "file", JSON.stringify(completed));
      }),
    );

    await run("Upload lands a file in the requested nested folder and refresh lists it", () =>
      withParityFixture(async ({ peer, home }) => {
        const { things, placeId, folder, files } = await prepareUpload(peer, home);
        const name = "picked.txt";
        const content = "picked for src";
        const listing = await peer.hold("pi.files.folder", { machine: "local", path: folder });
        const before = JSON.parse((await peer.call(files.holdId, 3, { folder, name }))!);
        assert(before.kind === "absent", JSON.stringify(before));
        const landed = JSON.parse((await peer.call(things.holdId, 0, {
          method: "files.upload_land", placeId, folder, name, content,
        }))!);
        const path = join(folder, name);
        assert(landed.path === path && landed.size === Buffer.byteLength(content), JSON.stringify(landed));
        await peer.call(listing.holdId, 1, {});
        await peer.waitForMember<{ rows: { name: string; path: string }[] }>(
          listing.holdId, 0, ({ rows }) => rows.some(row => row.name === name && row.path === path),
        );
        assert(readFileSync(path, "utf8") === content && !existsSync(join(home, name)), "upload landed outside src");
      }),
    );

    await run("Upload reports a missing target folder and accepts a retry after the folder is restored", () =>
      withParityFixture(async ({ peer, home }) => {
        const { things, placeId, folder } = await prepareUpload(peer, home);
        const request = { method: "files.upload_land", placeId, folder, name: "again.txt", content: "sent again" };
        rmSync(folder, { recursive: true });
        const refused = await peer.callExpectError(things.holdId, 0, request);
        assert(refused.includes("upload write failed (errno 2)") && !existsSync(folder), refused);
        mkdirSync(folder);
        await peer.call(things.holdId, 0, request);
        assert(readFileSync(join(folder, request.name), "utf8") === request.content, "retry did not land the original bytes");
        assert(readdirSync(folder).join() === request.name, "retry left another file in the upload folder");
      }),
    );

    await run("Submitting the provider redirect URL completes the pending OAuth attempt", () =>
      withParityFixture(async ({ peer }) => {
        const auth = await peer.hold("pi.auth.credential-sign-in");
        const attempt = JSON.parse((await peer.call(auth.holdId, 2, { flow: "pi.providers.openai", method: "oauth" }))!);
        const active = await peer.waitForMember<{
          attempt: string;
          status: string;
          notices: { type: string; url: string }[];
          prompt: { type: string; prompt: string; returnTo: string };
        }>(auth.holdId, 0, value => value?.attempt === attempt && value.status === "working");
        const address = new URL(active.notices.find(notice => notice.type === "auth_url")!.url);
        const callback = new URL(active.prompt.returnTo);
        const state = address.searchParams.get("state");
        assert(active.prompt.type === "manual_code" && state, JSON.stringify(active));
        deepEqual(address.origin + address.pathname, chatGptAuthorizeUrl);
        assert(address.searchParams.get("redirect_uri") === callback.href, "prompt and provider disagree on the return address");
        callback.searchParams.set("state", state);
        callback.searchParams.set("code", "pasted-code");
        callback.searchParams.set("client_id", chatGptClientId);
        await peer.call(auth.holdId, 0, { prompt: active.prompt.prompt, value: callback.href });
        await peer.waitForMember<{ attempt: string; status: string }>(
          auth.holdId, 0, value => value?.attempt === attempt && value.status === "done",
        );
        const workspace = await peer.hold("pi.things.workspace", { workspace: "home" });
        await peer.call(workspace.holdId, 1, { kind: "pi.providers.openai", input: { attempt } });
        const provider = await peer.hold("pi.providers.openai", { thing: "openai" });
        const account = peer.getMember<{ status: string; method: string }>(provider.holdId, 1);
        assert(account.status === "signedIn" && account.method === "oauth", JSON.stringify(account));
      }, { PI_BASE_URL: undefined, PI_API_KEY: undefined }),
    );

    await run("The first submitted message names the session and its rail data row", () =>
      withParityModel(async ({ peer, home }, model) => {
        const { session, chat } = await openParitySession(peer, home, true);
        const ws = await peer.hold("pi.things.workspace", { workspace: session });
        const things = await peer.holdRaw("things", 1, "0000000000000000", {});
        const name = "Ship the rail to everyone";
        model.enqueue({ text: "Rail shipped." });
        await peer.call(chat.holdId, 2, { parts: [name], to: "agent" });
        await peer.waitForMember<{ name: string }>(ws.holdId, 2, value => value.name === name, 15000);
        const rail = JSON.parse((await peer.call(things.holdId, 0, { method: "layout.rail", placeId: "home" }))!);
        assert(rail.rows.some((row: { workspace: string; name: string }) => row.workspace === session && row.name === name), JSON.stringify(rail));
        await peer.waitForMember<{ entries: unknown[] }>(
          chat.holdId, 1, value => JSON.stringify(value.entries).includes("Rail shipped."), 15000,
        );
      }),
    );

    await run("One live agent turn offers and runs write, edit, read and bash on This device", () =>
      withParityModel(async ({ peer, home }, model) => {
        const { chat } = await openParitySession(peer, home);
        model.enqueue(
          { toolCalls: [{ id: "write-note", name: "write", args: { path: "note.txt", content: "hello\n" } }] },
          { toolCalls: [{ id: "edit-note", name: "edit", args: { path: "note.txt", oldText: "hello", newText: "hello world" } }] },
          { toolCalls: [{ id: "read-note", name: "read", args: { path: "note.txt" } }] },
          { toolCalls: [{ id: "count-note", name: "bash", args: { command: "wc -c < note.txt" } }] },
          { text: "All four tools ran." },
        );
        await peer.call(chat.holdId, 2, { parts: ["Write, edit, read and count the note."], to: "agent" });
        await peer.waitForMember<{ entries: unknown[] }>(
          chat.holdId, 1, value => JSON.stringify(value.entries).includes("All four tools ran."), 15000,
        );
        const requests = model.requests;
        const offered = requests[0].body.tools as { function: { name: string } }[];
        for (const tool of ["write", "edit", "read", "bash"]) {
          assert(offered.some(entry => entry.function.name === tool), `missing direct tool ${tool}`);
        }
        const results = requests.at(-1)!.messages.filter(message => message.role === "tool");
        const read = results.find(message => message.tool_call_id === "read-note");
        const count = results.find(message => message.tool_call_id === "count-note");
        assert(JSON.stringify(read?.content)?.includes("hello world"), "read did not return the edited note");
        assert(/\b12\b/.test(JSON.stringify(count?.content)), "bash did not count the edited note");
        assert(readFileSync(join(home, "note.txt"), "utf8") === "hello world\n", "wrong final file contents");
      }),
    );

    await run("MCP server settings expose tools, reconnect and persist a changed alias and endpoint", () =>
      withParityFixture(async ({ peer }) => {
        const workspace = await peer.hold("pi.things.workspace", { workspace: "home" });
        const transport = { kind: "http", url: `http://127.0.0.1:${mcp.port}/mcp` };
        const { thing } = JSON.parse((await peer.call(workspace.holdId, 1, {
          kind: "pi.mcp.server", name: "Settings server", input: { transport },
        }))!);
        const settings = await peer.hold("pi.mcp.server", { thing });
        assert(peer.getMember<{ kind: string }>(settings.holdId, 7).kind === "connected", "MCP did not connect");
        const before = peer.getMember<{ name: string }[]>(settings.holdId, 8);
        assert(before.length === 1 && before[0].name === "harvest", JSON.stringify(before));
        const lists = mcpLists;
        await peer.call(settings.holdId, 1);
        assert(mcpLists > lists, "reconnect did not query the server");
        const changed = { ...transport, url: `http://127.0.0.1:${mcp.port}/mcp-slow` };
        await peer.call(settings.holdId, 2, { alias: "example" });
        await peer.call(settings.holdId, 3, { transport: changed });
        const stored = await peer.hold("pi.mcp.server", { thing });
        assert(peer.getMember(stored.holdId, 0) === "example", "alias was not saved");
        assert(peer.getMember<{ url: string }>(stored.holdId, 9).url === changed.url, "endpoint was not saved");
        const tools = peer.getMember<{ name: string }[]>(stored.holdId, 8);
        assert(tools.length === 1 && tools[0].name === "slow_hang", JSON.stringify(tools));
      }),
    );

    await run("Two live clients updating different coding tools keep both changes", () =>
      withParityFixture(async ({ peer, connect }) => {
        const other = await connect();
        try {
          await other.hello();
          const params = { thing: "pi.tools.coding" };
          const [first, second] = await Promise.all([
            peer.hold("pi.tools.coding", params),
            other.hold("pi.tools.coding", params),
          ]);
          assert(peer.getMember<string[]>(first.holdId, 0).length === 0 &&
            other.getMember<string[]>(second.holdId, 0).length === 0, "expected both tools enabled at the start");
          await Promise.all([
            peer.call(first.holdId, 0, { tool: "bash", on: false }),
            other.call(second.holdId, 0, { tool: "write", on: false }),
          ]);
          const fresh = await peer.hold("pi.tools.coding", params);
          const disabled = peer.getMember<string[]>(fresh.holdId, 0);
          assert(disabled.length === 2 && disabled.includes("bash") && disabled.includes("write"), JSON.stringify(disabled));
        } finally {
          other.close();
        }
      }),
    );

    // ========================================================================
    // 1. Daemon CLI Lifecycle
    // ========================================================================
    await run("01. CLI --version returns version string", () => {
      const r = runCli(bin, ["--version"], baseEnv);
      assert(r.status === 0, `exit ${r.status}: ${r.stderr}`);
      assert(r.stdout.trim().startsWith("ribod "), `unexpected version: ${r.stdout}`);
      return r.stdout.trim();
    });

    await run("02. CLI --help prints usage", () => {
      const r = runCli(bin, ["--help"], baseEnv);
      assert(r.status === 0, `exit ${r.status}`);
      assert(r.stdout.includes("ribod start") && r.stdout.includes("ribod stop"), "missing usage");
    });

    await run("03. CLI status on stopped dir exits non-zero", () => {
      const missing = join(tempRoot, "never-started");
      const r = runCli(bin, ["status", "--dir", missing], baseEnv);
      assert(r.status !== 0, `expected non-zero status, got ${r.status}`);
      assert(r.stderr.includes("not running"), `unexpected stderr: ${r.stderr}`);
    });

    await run("04. CLI start --dir --port 0 --ready-fd 3 creates 0600 sockets & port.json", async () => {
      daemon = await startDaemonWithReadyFd(
        bin,
        ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
        baseEnv,
      );
      const dataMode = statSync(dataDir).mode & 0o777;
      const srvMode = statSync(join(dataDir, "server.sock")).mode & 0o777;
      const chMode = statSync(join(dataDir, "chord.sock")).mode & 0o777;
      const pjMode = statSync(join(dataDir, "port.json")).mode & 0o777;
      assert(dataMode === 0o700, `data dir mode ${dataMode.toString(8)} != 700`);
      assert(srvMode === 0o600, `server.sock mode ${srvMode.toString(8)} != 600`);
      assert(chMode === 0o600, `chord.sock mode ${chMode.toString(8)} != 600`);
      assert(pjMode === 0o600, `port.json mode ${pjMode.toString(8)} != 600`);
      const pj = JSON.parse(readFileSync(join(dataDir, "port.json"), "utf8"));
      assert(pj.port === daemon.port && pj.pid === daemon.pid, `port.json mismatch: ${JSON.stringify(pj)}`);
      return `port=${daemon.port} pid=${daemon.pid}`;
    });

    await run("05. CLI status --dir reports running with port & pid", () => {
      assert(daemon, "daemon missing");
      const r = runCli(bin, ["status", "--dir", dataDir], baseEnv);
      assert(r.status === 0, `exit ${r.status}: ${r.stderr}`);
      const st = JSON.parse(r.stdout.trim());
      assert(st.kind === "running" && st.port === daemon.port && st.pid === daemon.pid, r.stdout);
      return `commitSeq=${st.commitSeq}`;
    });

    await run("Plugin check reads gzip archives without PATH tools and refuses escaping members", async () => {
      const path = join(tempRoot, "plugin.tgz");
      const check = async (entry: string) => {
        const archive = new Bun.Archive({ [entry]: "{}" }, { compress: "gzip" });
        writeFileSync(path, await archive.bytes());
        const result = runCli(bin, ["helper", "plugin-check", path, "--json"], { ...baseEnv, PATH: join(tempRoot, "no-tools") });
        assert(result.status === 1, result.stderr);
        return JSON.parse(result.stdout)[0];
      };
      const manifest = await check("package/plugin.json");
      assert(manifest.path === "plugin.json" && manifest.text.includes("missing name"), JSON.stringify(manifest));
      const unsafe = await check("package/../../outside");
      assert(unsafe.path === path && unsafe.text.includes("ParentEscape"), JSON.stringify(unsafe));
    });

    await run("Guarded CLI stop refuses a replacement daemon and accepts its current PID", async () => {
      const dir = join(tempRoot, "guarded");
      const start = () => startDaemonWithReadyFd(bin, ["--dir", dir, "--home", fakeHome, "--port", "0"], baseEnv);
      const stop = (pid: number) => runCli(bin, ["stop", "--dir", dir, "--expected-pid", String(pid)], baseEnv);
      const first = await start();
      try {
        assert(stop(first.pid).status === 0 && await waitForExit(first.proc, 5000) === 0, "guarded stop failed");
      } finally {
        if (first.exitCode() === null) first.proc.kill();
      }
      const replacement = await start();
      try {
        const stale = stop(first.pid);
        assert(stale.status !== 0 && stale.stderr.includes("identity"), stale.stderr);
        const status = JSON.parse(await unixExchange(join(dir, "server.sock"), { kind: "status" }));
        assert(status.pid === replacement.pid, "replacement was stopped");
        assert(stop(replacement.pid).status === 0 && await waitForExit(replacement.proc, 5000) === 0, "replacement stop failed");
      } finally {
        if (replacement.exitCode() === null) replacement.proc.kill();
      }
    });

    await run("06. CLI list --json --dir lists running daemon", () => {
      const r = runCli(bin, ["list", "--json", "--dir", dataDir], baseEnv);
      assert(r.status === 0, `exit ${r.status}: ${r.stderr}`);
      const list = JSON.parse(r.stdout.trim());
      assert(list.v === 1 && Array.isArray(list.pis), r.stdout);
      assert(list.pis.some((p: { state: string }) => p.state === "running"), r.stdout);
      return `pis=${list.pis.length}`;
    });

    await run("07. server.sock unknown command returns unknown without crashing", async () => {
      const resp = JSON.parse(await unixExchange(join(dataDir, "server.sock"), { kind: "nonexistent-op" }));
      assert(resp.kind === "unknown" || resp.kind === "error" || resp.ok === false, `expected unknown/error: ${JSON.stringify(resp)}`);
      return `kind=${resp.kind}`;
    });

    await run("08. Second ribod start on same --dir refuses cleanly", () => {
      const r = runCli(bin, ["start", "--dir", dataDir, "--port", "0"], baseEnv, 4000);
      assert(r.error === undefined, `spawn error on second start: ${String(r.error)}`);
      assert(
        r.signal === null && r.rawStatus !== null && r.rawStatus !== 0,
        `expected clean non-zero exit (no signal/timeout), got status=${String(r.rawStatus)} signal=${String(r.signal)} stderr=${r.stderr}`,
      );
    });

    // ========================================================================
    // 2. HTTP Web UI, Assets & Security Headers
    // ========================================================================
    await run("09. GET /health returns ok JSON with no-store and zero cookies", async () => {
      const r = await rawHttpGet(daemon!.port, "/health");
      assert(r.status === 200, `status ${r.status}`);
      assert(r.headers.get("cache-control") === "no-store", `cc=${r.headers.get("cache-control")}`);
      assert(!r.headers.has("set-cookie"), "unexpected Set-Cookie");
      const j = JSON.parse(r.body);
      assert(j.ok === true && typeof j.commitSeq === "number", r.body);
    });

    await run("10. GET / standard browser gets nonce CSP with manifest-src 'self'", async () => {
      const r = await rawHttpGet(daemon!.port, "/", { "User-Agent": "Mozilla/5.0" });
      assert(r.status === 200, `status ${r.status}`);
      const csp = r.headers.get("content-security-policy") ?? "";
      const m = csp.match(/'nonce-([0-9a-f]+)'/);
      assert(m, `missing nonce in CSP: ${csp}`);
      assert(csp.includes("manifest-src 'self'"), `missing manifest-src: ${csp}`);
      assert(r.body.includes(`nonce="${m[1]}"`), "HTML nonce mismatch");
      assert(!r.body.includes("__MARROW_NONCE__"), "unreplaced nonce placeholder");
      assert(r.body.includes("interactive-widget=resizes-content"), "browser viewport stripped");
      assert(!r.headers.has("set-cookie"), "unexpected Set-Cookie");
    });

    await run("11. GET / RiboWPE/1 omits manifest-src and injects titlebar inset", async () => {
      const r = await rawHttpGet(daemon!.port, "/", { "User-Agent": "Marrow/1.0 RiboWPE/1" });
      assert(r.status === 200, `status ${r.status}`);
      const csp = r.headers.get("content-security-policy") ?? "";
      assert(!csp.includes("manifest-src"), `RiboWPE CSP must omit manifest-src: ${csp}`);
      assert(/'nonce-[0-9a-f]+'/.test(csp), `missing nonce in RiboWPE CSP: ${csp}`);
      assert(!r.body.includes("interactive-widget"), "interactive-widget must be stripped for WPE");
      assert(r.body.includes("--titlebar-area-height"), "missing titlebar inset style");
    });

    await run("12. SPA deep links serve nonce HTML shell", async () => {
      for (const route of ["/-/coding", "/w/home", "/at/w/home"]) {
        const r = await rawHttpGet(daemon!.port, route);
        assert(r.status === 200, `${route}: status ${r.status}`);
        assert(r.body.includes("pi-roam") && !r.body.includes("__MARROW_NONCE__"), `${route}: bad body`);
      }
    });

    await run("13. Bundled JS/CSS/manifest/sw.js assets & cache headers", async () => {
      const base = await rawHttpGet(daemon!.port, "/_chord/web/base");
      assert(base.status === 200 && base.headers.get("cache-control") === "no-store", "base cache");
      const js = await rawHttpGet(daemon!.port, "/_chord/web/app.abc123.js");
      assert(js.status === 200 && js.headers.get("content-type")?.includes("javascript"), "js ct");
      assert(js.headers.get("cache-control")?.includes("immutable"), "js immutable");
      const man = await rawHttpGet(daemon!.port, "/manifest.json");
      assert(man.status === 200 && man.headers.get("cache-control") === "no-store", "manifest cache");
      const sw = await rawHttpGet(daemon!.port, "/sw.js");
      assert(sw.status === 200 && sw.headers.get("cache-control") === "no-cache", "sw cache");
      assert(!sw.headers.has("content-security-policy"), "sw.js must not have CSP");
      const css = await rawHttpGet(daemon!.port, "/tokens.css");
      assert(css.status === 200 && css.headers.get("content-type")?.includes("css"), "css ct");
      const svg = await rawHttpGet(daemon!.port, "/icons/favicon.svg");
      assert(svg.status === 200 && svg.headers.get("content-type")?.includes("svg"), "svg ct");
      const png = await rawHttpGet(daemon!.port, "/icons/icon-192.png");
      assert(png.status === 200 && png.headers.get("content-type") === "image/png", "png ct");
    });

    await run("14. Static path traversal and symlink escapes return 403", async () => {
      for (const bad of ["/w/%2e%2e/secret.txt", "/../etc/passwd", "/leak.txt"]) {
        const r = await rawHttpGet(daemon!.port, bad);
        assert(r.status === 403, `${bad}: expected 403, got ${r.status}`);
      }
    });

    await run("15. Embedded SPA mode (no --web-dir) serves shell & icons", async () => {
      embDaemon = await startDaemonWithReadyFd(
        bin,
        ["--dir", embDataDir, "--home", fakeHome, "--port", "0"],
        baseEnv,
      );
      const html = await rawHttpGet(embDaemon.port, "/");
      assert(html.status === 200 && html.headers.get("content-security-policy")?.includes("'sha256-"), "sha256 CSP");
      for (const p of ["/manifest.webmanifest", "/icons/favicon.svg", "/icons/icon-192.png", "/icons/icon-512.png", "/sw.js"]) {
        const r = await rawHttpGet(embDaemon.port, p);
        assert(r.status === 200, `${p}: status ${r.status}`);
      }
      runCli(bin, ["stop", "--dir", embDataDir], baseEnv);
      await waitForExit(embDaemon.proc, 4000);
      embDaemon = null;
    });

    await run("16. Unauthenticated HTTP endpoints reject cleanly (401/426)", async () => {
      assert((await rawHttpGet(daemon!.port, "/_pi-roam/signed-in")).status === 401, "signed-in 401");
      assert((await rawHttpGet(daemon!.port, "/_pi-roam/prefs/ui")).status === 401, "prefs 401");
      assert((await rawHttpGet(daemon!.port, "/_pi-roam/threads/list")).status === 401, "threads 401");
      assert((await rawHttpGet(daemon!.port, "/chord")).status === 426, "chord 426");
    });

    await run("Owner link terminal rendering respects the requested width", async () => {
      for (const columns of [12, 100]) {
        const answer = JSON.parse(await unixExchange(join(dataDir, "server.sock"), { kind: "owner-link", args: { columns } }));
        assert(answer.lines[0].includes(answer.value), "owner URL missing");
        assert(columns === 12 ? answer.lines.length === 1 : answer.lines.length > 10, "QR width");
      }
    });

    await run("17. Owner sign-in link mint, GET nonce HTML, POST single-use redeem, replay 403", async () => {
      const minted = JSON.parse(await unixExchange(join(dataDir, "server.sock"), { kind: "owner-link" }));
      assert(minted.kind === "answer" && typeof minted.token === "string" && minted.token.length > 10, JSON.stringify(minted));
      const page = await rawHttpGet(daemon!.port, "/_pi-roam/sign-in/owner/");
      assert(page.status === 200 && /'nonce-[0-9a-f]+'/.test(page.headers.get("content-security-policy") ?? ""), "owner page CSP");
      const r1 = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/sign-in/owner/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: minted.token }),
      });
      assert(r1.status === 200, `redeem status ${r1.status}`);
      assert(!r1.headers.get("set-cookie"), "redeem must not set cookies");
      const j1 = (await r1.json()) as { ok: boolean; token: string; person: string };
      assert(j1.ok && j1.token.length > 10, JSON.stringify(j1));
      ownerToken = j1.token;
      const r2 = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/sign-in/owner/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: minted.token }),
      });
      assert(r2.status === 403, `replay expected 403, got ${r2.status}`);
    });

    await run("18. Bearer HTTP auth, ui prefs POST/GET, WS bad token 401 & cross-origin 403", async () => {
      const si = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/signed-in`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert(si.status === 200, `signed-in status ${si.status}`);
      const postPref = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/prefs/ui`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ui_mode: "native" }),
      });
      assert(postPref.status === 200, `prefs post ${postPref.status}`);
      const getPref = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/prefs/ui`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert(((await getPref.json()) as { ui_mode: string }).ui_mode === "native", "ui_mode mismatch");
      const badPref = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/prefs/ui`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ui_mode: "bogus" }),
      });
      assert(badPref.status === 400, `bad ui_mode expected 400, got ${badPref.status}`);

      const wsBad = await rawHttpGet(daemon!.port, "/chord", {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Protocol": "pi-roam, pi.token.invalid_tok_xyz",
        Origin: `http://127.0.0.1:${daemon!.port}`,
      });
      assert(wsBad.status === 401, `bad ws token expected 401, got ${wsBad.status}`);
      const wsXOrigin = await rawHttpGet(daemon!.port, "/chord", {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Protocol": `pi-roam, pi.token.${ownerToken}`,
        Origin: "https://evil.example",
      });
      assert(wsXOrigin.status === 403, `cross-origin ws expected 403, got ${wsXOrigin.status}`);
    });

    // ========================================================================
    // 3. Wire v6 WebSocket Protocol & Reactive Holds
    // ========================================================================
    await run("19. WebSocket /chord upgrade never echoes pi.token.*", async () => {
      client = await ChordWsClient.connect(daemon!.port, ownerToken);
      assert(!client.selectedProtocol.includes("pi.token."), `token echoed in protocol: ${client.selectedProtocol}`);
      return `protocol="${client.selectedProtocol}"`;
    });

    await run("Auth rejects a cookie even alongside a path-unbound URL credential", async () => {
      const r = await rawHttpGet(daemon!.port, "/_pi-roam/prefs/ui?token=" + encodeURIComponent(ownerToken), {
        Cookie: "pi.sign-in=" + ownerToken,
      });
      assert(r.status === 401 && !r.body.includes(ownerToken), "prefs accepted non-bearer credentials");
    });

    await run("Auth keeps the published session identity across the legacy signed-in alias", async () => {
      const headers = { Authorization: "Bearer " + ownerToken };
      const a = await rawHttpGet(daemon!.port, "/_pi-roam/signed-in", headers);
      const b = await rawHttpGet(daemon!.port, "/_p4/signed-in", headers);
      assert(a.status === 200 && b.status === 200 && a.body === b.body && !a.body.includes(ownerToken), "alias mismatch");
    });

    for (const [label, headers] of [
      ["mismatched port", { Origin: "http://127.0.0.1:1" }],
      ["localhost prefix", { Origin: "http://localhost.example" }],
      ["cross-site metadata", { "Sec-Fetch-Site": "cross-site" }],
      ["embedded context", { "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "iframe" }],
    ] as const) {
      await run("WebSocket rejects " + label + " with a valid session", async () => {
        const r = await rawHttpGet(daemon!.port, "/chord", {
          Upgrade: "websocket", Connection: "Upgrade", Authorization: "Bearer " + ownerToken,
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13", ...headers,
        });
        assert(r.status === 403 && !r.body.includes(ownerToken), "expected forbidden, got " + r.status);
      });
    }

    await run("20. Wire v6 Hello negotiation and Ping/Pong", async () => {
      const h = await client!.hello();
      assert(h.incarnation.length === 36, `bad incarnation ${h.incarnation}`);
      await client!.ping();
      return `server=${h.incarnation.slice(0, 8)}`;
    });

    await run("21. Core reactive holds: scripts, kinds, default-app, me, off-plugins, sign-in, device, machines", async () => {
      const scripts = await client!.hold("chord.web.scripts");
      assert(JSON.parse(scripts.members.get(0)!).kind === "built", "scripts kind");
      const kinds = await client!.hold("pi.things.kinds");
      assert(kinds.members.has(1) && kinds.members.has(3), "kinds members");
      const app = await client!.hold("pi.things.default-app");
      assert(JSON.parse(app.members.get(0)!) === "pi.home.app", "default app");
      const me = await client!.hold("pi.things.me");
      assert(JSON.parse(me.members.get(0)!).owner === true, "me.owner");
      await client!.hold("pi.things.off-plugins");
      const sis = await client!.hold("pi.sign-in.mine");
      assert(JSON.parse(sis.members.get(0)!).rows.length >= 1, "sign-in rows");
      const dev = await client!.hold("pi.environments.this-device");
      assert(JSON.parse(dev.members.get(1)!) === "ready", "device ready");
      const mach = await client!.hold("pi.environments.machines");
      assert(JSON.parse(mach.members.get(0)!).rows[0].machine === "local", "local machine");
    });

    const anotherBrowser = async () => {
      const minted = JSON.parse(await unixExchange(join(dataDir, "server.sock"), { kind: "owner-link" }));
      const response = await rawHttpGet(daemon!.port, "/_pi-roam/signed-in?token=" + encodeURIComponent(minted.token));
      const { token, signIn, person } = JSON.parse(response.body);
      const ws = await ChordWsClient.connect(daemon!.port, token);
      await ws.hello();
      return { token, signIn, person, ws };
    };
    const checkBrowser = async (token: string) =>
      (await rawHttpGet(daemon!.port, "/_pi-roam/signed-in", { Authorization: "Bearer " + token })).status;
    await run("MySignIns protects the local identity and rejects malformed revocations", async () => {
      const mine = await client!.hold("pi.sign-in.mine");
      assert(await client!.call(mine.holdId, 2, { signIn: "si-local" }) === "false", "local revoked");
      assert(await client!.call(mine.holdId, 2, { signIn: "unknown" }) === "false", "unowned revoked");
      assert((await client!.callExpectError(mine.holdId, 2, {})).includes("Missing signIn"), "missing id accepted");
      assert(await client!.call(mine.holdId, 1) === null, "more failed");
      client!.release(mine.holdId);
    });
    await run("MySignIns revoke closes only the targeted browser and refreshes the list", async () => {
      const { token, signIn, ws } = await anotherBrowser();
      try {
        const mine = await client!.hold("pi.sign-in.mine");
        const contains = (list: { rows: { signIn: string }[] }) => list.rows.some(r => r.signIn === signIn);
        assert(contains(JSON.parse(mine.members.get(0)!)), "browser missing");
        assert(await client!.call(mine.holdId, 2, { signIn }) === "true", "revoke failed");
        await client!.waitForMember<{ rows: { signIn: string }[] }>(mine.holdId, 0, list => !contains(list));
        await Promise.race([ws.closePromise, sleep(3000)]);
        assert(ws.closed && await checkBrowser(token) === 401, "revoked browser survived");
        assert(await client!.call(mine.holdId, 2, { signIn }) === "false", "replayed revoke");
        client!.release(mine.holdId);
      } finally { ws.close(); }
    });
    await run("MySignIns links a device once and HTTP signs out the current browser", async () => {
      const { token, person, ws } = await anotherBrowser();
      try {
        const origin = `http://127.0.0.1:${daemon!.port}`;
        const path = "/_pi-roam/sign-in/link/";
        const mine = await ws.hold("pi.sign-in.mine");
        const { url, expiresAt } = JSON.parse((await ws.call(mine.holdId, 0, { origin }))!);
        const prefix = `${origin}${path}#`;
        assert(typeof url === "string" && url.startsWith(prefix) && url.length > prefix.length, "invalid device link URL");
        const now = Date.now();
        assert(expiresAt > now && expiresAt <= now + 600_000, "invalid device link lifetime");

        const page = await rawHttpGet(daemon!.port, path);
        assert(page.status === 200 && page.headers.get("content-type")?.startsWith("text/html"), "missing device link page");
        assert(page.body.includes("location.hash") && page.body.includes(`fetch(${JSON.stringify(path)}, { method: 'POST'`),
          "device link page did not post its fragment");
        const redeem = () => fetch(origin + path, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: url.slice(prefix.length) }),
        });
        const reply = await redeem();
        deepEqual(reply.status, 200);
        deepEqual(reply.headers.get("set-cookie"), null);
        const { token: linkedToken } = await reply.json() as { token: string };
        assert(typeof linkedToken === "string" && linkedToken.length > 0, "redemption did not issue a session token");
        deepEqual((await redeem()).status, 403);

        const linked = await rawHttpGet(daemon!.port, "/_pi-roam/signed-in", { Authorization: "Bearer " + linkedToken });
        deepEqual(linked.status, 200);
        const identity = JSON.parse(linked.body);
        assert(identity.person === person && identity.provider === "link", "device linked to the wrong person");
        const refreshed = await ws.hold("pi.sign-in.mine");
        const row = JSON.parse(refreshed.members.get(0)!).rows.find((entry: { signIn: string }) => entry.signIn === identity.signIn);
        deepEqual(row?.provider, "link");
        deepEqual(row.via, { namespace: "pi.sign-in", key: "link", params: [] });
        assert(await ws.call(mine.holdId, 2, { signIn: identity.signIn }) === "true", "could not revoke the linked sign-in");

        const signedOut = await fetch(origin + "/_pi-roam/sign-out", {
          method: "POST", headers: { Authorization: "Bearer " + token },
        });
        assert(signedOut.status === 204 && await checkBrowser(token) === 401
          && await checkBrowser(ownerToken) === 200, "wrong browser signed out");
      } finally { ws.close(); }
    });

    await run("Host binds the device read, use and work grants on a fresh instance", async () => {
      const h = await client!.hold("pi.environments.this-device", { thing: "local" });
      assert(h.granted.join() === "0,1,2" && h.members.size === 2, "device grants " + h.granted);
      client!.release(h.holdId);
    });
    await run("Host rejects a mismatched projection fingerprint before issuing grants", async () => {
      const bad = await client!.holdRaw("pi.environments.this-device", 1, "0000000000000000", {});
      assert(bad.frame.kind === "failed" && bad.frame.error.includes("unsupported_contract"), "bad device ABI accepted");
    });
    await run("Host filters disabled plugins without granting a mutation tick", async () => {
      const h = await client!.hold("pi.things.off-plugins");
      assert(!h.granted.length && Array.isArray(JSON.parse(h.members.get(0)!)), "unexpected off-plugins grants");
    });

    await run("22. Home workspace, things-list, role-places, session-models, credential-sign-in, onboarding, search", async () => {
      const wh = await client!.hold("pi.things.workspace", { workspace: "home" });
      homeHold = wh.holdId;
      assert(
        JSON.stringify(wh.granted) === JSON.stringify([0, 1, 6, 8, 9, 10, 11, 14, 17, 18, 19, 20, 24]),
        `home grants mismatch: ${JSON.stringify(wh.granted)}`,
      );
      const wsMeta = JSON.parse(wh.members.get(2)!);
      assert(wsMeta.workspace === "home" && wsMeta.present === true, "home meta");
      await client!.hold("pi.things.things-list", { workspace: "home", kind: "", from: "" });
      await client!.hold("pi.things.role-places", { under: "home" });
      const sm = await client!.hold("pi.providers.session-models");
      assert(JSON.parse(sm.members.get(2)!).includes("openai"), "openai in session-models");
      await client!.hold("pi.auth.credential-sign-in");
      await client!.hold("pi.onboarding.tracks");
      await client!.hold("pi.search.sessions");
    });

    await run("23. Preferences set emits reactive State before Result & persists", async () => {
      const theme = await client!.hold("pi.preferences.mine", { key: "pi.chrome.theme" });
      await client!.hold("chord.locale.choice");
      const beforeLen = client!.stateOrder.length;
      await client!.call(theme.holdId, 0, { version: 1, value: "dark" });
      const after = client!.stateOrder.slice(beforeLen);
      const sIdx = after.findIndex((x) => x.event === "state" && x.hold === theme.holdId);
      const rIdx = after.findIndex((x) => x.event === "result");
      assert(sIdx >= 0 && rIdx > sIdx, `expected State before Result: ${JSON.stringify(after)}`);
      assert(client!.getMember<{ value: string }>(theme.holdId, 0).value === "dark", "theme dark");
      await client!.callExpectError(theme.holdId, 1, { version: 1, value: "light" });
    });

    await run("24. Keybindings & Coding tools toggle updates reactive State", async () => {
      await client!.hold("pi.commands.pi-keys");
      const tools = await client!.hold("pi.tools.coding", { thing: "pi.tools.coding" });
      await client!.call(tools.holdId, 0, { tool: "bash", on: false });
      const disabled = await client!.waitForMember<string[]>(tools.holdId, 0, (v) => v.includes("bash"));
      assert(disabled.includes("bash"), "bash disabled");
      await client!.callExpectError(tools.holdId, 0, { tool: "unknown_tool", on: false });
      await client!.call(tools.holdId, 0, { tool: "bash", on: true });
      await client!.waitForMember<string[]>(tools.holdId, 0, (v) => !v.includes("bash"));
    });

    await run("25. Control plugins, locate & archived-list holds", async () => {
      await client!.hold("pi.control.plugins");
      const loc = await client!.hold("pi.things.locate", { workspace: "home" });
      assert(JSON.parse(loc.members.get(0)!).kind === "ready", "locate home ready");
      const arch = await client!.hold("pi.things.archived-list", { workspace: "home" });
      assert(Array.isArray(JSON.parse(arch.members.get(0)!).rows), "archived rows");
    });

    await run("26. Mismatched contract version/fingerprint returns Failed", async () => {
      const bad = await client!.holdRaw("pi.preferences.mine", 99, "0000000000000000", { key: "pi.chrome.theme" });
      assert(bad.frame.kind === "failed" && bad.frame.error.includes("unsupported_contract"), JSON.stringify(bad.frame));
    });

    await run("27. Follow updates watched members with fresh markers & Release cleans up", async () => {
      const h = await client!.hold("pi.things.workspace", { workspace: "home" }, { members: [2], n: 1 });
      const st = await client!.follow(h.holdId, [0, 2], 2);
      assert(st.fresh.some((f) => f.member === 0 && f.n === 2), "fresh member 0");
      assert(st.fresh.some((f) => f.member === 2 && f.n === 2), "fresh member 2");
      client!.release(h.holdId);
    });

    // ========================================================================
    // 4. Workspace, Sessions, Durable Streaming Chat, Tools, Abort, Fork & Restart
    // ========================================================================
    await run("28. Create coding project at non-/tmp custom directory", async () => {
      const res = await client!.call(homeHold, 2, {
        kind: "pi.coding.project",
        name: "Orchard App",
        input: { machine: "local", folder: customWs },
      });
      projectId = JSON.parse(res!).workspace;
      assert(projectId.startsWith("project-"), `unexpected project id: ${projectId}`);
      const loc = await client!.hold("pi.things.locate", { workspace: projectId });
      assert(JSON.parse(loc.members.get(0)!).kind === "ready", "project locate ready");
      return `project=${projectId} cwd=${customWs}`;
    });

    await run("29. Create multiple sessions preserving custom workspace cwd", async () => {
      const projHold = await client!.hold("pi.things.workspace", { workspace: projectId });
      const rA = await client!.call(projHold.holdId, 2, {
        kind: "pi.sessions.session",
        name: "Session Alpha",
        input: {
          model: { provider: "openai", model: "gpt-5.4-mini", thinking: "low" },
          location: { kind: "folder", location: { machine: "local", folder: customWs } },
        },
      });
      sessionA = JSON.parse(rA!).workspace;
      const rB = await client!.call(projHold.holdId, 2, {
        kind: "pi.sessions.session",
        name: "Session Beta",
        input: { location: null },
      });
      sessionB = JSON.parse(rB!).workspace;
      assert(sessionA.startsWith("sess_") && sessionB.startsWith("sess_") && sessionA !== sessionB, "session ids");

      const agentA = await client!.hold("pi.sessions.agent", { session: sessionA, thing: (await findAgentThing(client!, sessionA)) });
      agentHoldA = agentA.holdId;
      const locA = JSON.parse(agentA.members.get(2)!);
      assert(locA.folder === customWs, `sessionA cwd mismatch: ${locA.folder} != ${customWs}`);

      const agentB = await client!.hold("pi.sessions.agent", { session: sessionB, thing: (await findAgentThing(client!, sessionB)) });
      const locB = JSON.parse(agentB.members.get(2)!);
      assert(locB.folder === customWs, `sessionB inherited cwd mismatch: ${locB.folder} != ${customWs}`);
      return `sessionA=${sessionA} sessionB=${sessionB}`;
    });

    const project = { workspace: projectId };
    const liveThings = (await client!.holdRaw("things", 1, "0000000000000000", {})).holdId;
    const pluginCall = async (method: string, args: Record<string, unknown> = {}) =>
      JSON.parse((await client!.call(liveThings, 0, { method, ...args }))!);
    const rowsOf = async (contract: ContractName, params: unknown) =>
      JSON.parse((await client!.hold(contract, params)).members.get(0)!).rows;
    const storedStar = (row: string) => batch10ReadStore(dataDir, db => db.query(
      "SELECT value_enc FROM my_marks WHERE row_id = ? AND mark_name = 'pi.sessions.starred'",
    ).all(row));
    let pendingRequest = "";
    await run("Coding rail links and sharing recipients follow admitted sessions", async () => {
      const rail = await pluginCall("layout.rail", { placeId: projectId, sharing: sessionA, query: "beta" });
      const alpha = rail.rows.find((row: any) => row.workspace === sessionA);
      assert(alpha?.url === `/w/${projectId}/${sessionA}` && alpha.style.includes("line-clamp"), JSON.stringify(rail));
      assert(rail.recipients.join() === `agent/${sessionB}`, JSON.stringify(rail));
      const all = await pluginCall("layout.rail", { placeId: projectId, sharing: sessionB, whole: true });
      assert(all.recipients.join() === `agent/${sessionA}` && !all.rows[0].style.includes("line-clamp"), JSON.stringify(all));
    });

    await run("Nested workspace sheets share a history entry and remain local to their hold", async () => {
      const sheet = (action: string, sheet?: string) => pluginCall("layout.sheet", { action, sheet, phone: true, placeId: projectId });
      const first = await sheet("open", "share");
      const nested = await sheet("open", "people");
      assert(first.frame === "drawer" && first.index === 1 && nested.index === 1 && nested.sheets.length === 2, JSON.stringify(nested));
      const other = await client!.holdRaw("things", 1, "0000000000000000", {});
      const separate = JSON.parse((await client!.call(other.holdId, 0, { method: "layout.sheet", placeId: projectId }))!);
      client!.release(other.holdId);
      assert(separate.frame === "modal" && separate.sheets.length === 0, JSON.stringify(separate));
      assert((await sheet("close")).sheets.join() === first.sheets.join(), "lost parent sheet");
      assert((await sheet("close")).index === 0, "sheet history did not unwind");
    });

    await run("Shortcut resolution applies the Pi layer over declared defaults", async () => {
      const path = join(dataDir, "keybindings.json");
      const previous = existsSync(path) ? readFileSync(path) : undefined;
      try {
        writeFileSync(path, JSON.stringify({ "test.open": { remove: ["mod+o"], add: ["shift+mod+t"] } }));
        const keys = await pluginCall("layout.keys", { command: "test.open", defaults: ["mod+o"] });
        assert(keys.join() === "pi:mod+shift+t", JSON.stringify(keys));
      } finally {
        if (previous) writeFileSync(path, previous);
        else rmSync(path, { force: true });
      }
    });

    await run("Pane splits and closes preserve the remaining workspace tab", async () => {
      const tree = JSON.stringify({ kind: "group", paneGroup: "main", active: "a", pending: null, tabs: ["a", "b"] });
      const split = await pluginCall("layout.apply", { tree, kind: "split", paneGroup: "main", pane: "b", edge: "right" });
      assert(split.kind === "split" && split.children.length === 2, JSON.stringify(split));
      const closed = await pluginCall("layout.apply", { tree: JSON.stringify(split), kind: "close", pane: "b" });
      assert(closed.kind === "group" && closed.tabs.join() === "a", JSON.stringify(closed));
    });

    await run("29a. Peer receives a field delta on an independently bound workspace", async () => {
      const peer = await ChordWsClient.connect(daemon!.port, ownerToken);
      try {
        await peer.hello();
        const a = await client!.hold("pi.things.workspace", project);
        const b = await peer.hold("pi.things.workspace", project);
        assert(JSON.parse(b.members.get(2)!).name === "Orchard App", "initial full snapshot");
        await client!.call(a.holdId, 6, { name: "Orchard App v2" });
        await peer.waitForMember<{name: string}>(b.holdId, 2, m => m.name === "Orchard App v2");
        const frame = await peer.waitFor(f => f.kind === "state" && f.holds.some(h => h.hold === b.holdId && h.members.has(2)));
        assert(frame.kind === "state", "peer workspace state");
        const ops = JSON.parse(frame.holds.find(h => h.hold === b.holdId)!.members.get(2)!);
        assert(ops.every(([op]: string[]) => op !== "r") && ops.some(([op]: string[]) => op === "a" || op === "s"), JSON.stringify(ops));
        await client!.call(a.holdId, 6, { name: "Orchard App" });
        await peer.waitForMember<{name: string}>(b.holdId, 2, m => m.name === "Orchard App");
      } finally { peer.close(); }
    });
    await run("29b. Follow retires the prior member and restores it with a fresh root", async () => {
      const h = await client!.hold("pi.things.workspace", project, { members: [1], n: 1 });
      assert(h.members.has(1) && !h.members.has(0), "initial selection");
      const drop = await client!.follow(h.holdId, [0], 2);
      assert(drop.retired.join() === "1" && drop.fresh[0].member === 0, "retired children");
      const back = await client!.follow(h.holdId, [1], 3);
      assert(back.retired.join() === "0" && back.fresh[0].member === 1, "fresh children");
      assert(JSON.parse(back.members.get(1)!)[0][0] === "r", "new member generation resets dictionary");
      client!.release(h.holdId);
    });
    await run("29c. Selection contains the two live sessions", async () => {
      const rows = await rowsOf("pi.things.selection-list", project);
      assert([sessionA, sessionB].every(id => rows.some((r: any) => r.row === id)), JSON.stringify(rows));
    });
    await run("29c2. Scoped selection page reports more rows without changing the full view", async () => {
      const page = await client!.hold("pi.things.selection-list", { ...project, pageSize: 1 });
      const data = JSON.parse(page.members.get(0)!);
      assert(data.rows.length === 1 && data.moreAfter, "one-row window");
      assert((await rowsOf("pi.things.selection-list", project)).length >= 2, "full projection");
    });
    await run("Selection more keeps separate ordered windows per hold", async () => {
      const contract = "pi.things.selection-list";
      const params = { ...project, pageSize: 1 };
      const first = await client!.hold(contract, params);
      const second = await client!.hold(contract, params);
      const before = JSON.parse(first.members.get(0)!);
      await client!.call(first.holdId, 0);
      const next = await client!.waitForMember<any>(first.holdId, 0, value => value.rows.length === 2);
      assert(next.rows[0].row === before.rows[0].row && next.rows[0].row !== next.rows[1].row, "page skipped or duplicated a row");
      assert(client!.getMember<any>(second.holdId, 0).rows.length === 1, "more advanced a different hold");
      client!.release(first.holdId);
      client!.release(second.holdId);
      const reset = await client!.hold(contract, params);
      assert(JSON.parse(reset.members.get(0)!).rows.length === 1, "released cursor reused");
      client!.release(reset.holdId);
    });
    await run("Selection retains its one-row cursor when a newer session arrives", async () => {
      const scope = await client!.hold("pi.things.workspace", project);
      const page = await client!.hold("pi.things.selection-list", { ...project, pageSize: 1 });
      try {
        const before = JSON.parse(page.members.get(0)!);
        assert(before.rows.length === 1 && before.moreAfter, "expected an initial one-row page");
        const original = before.rows[0].row;
        while (Date.now() <= before.rows[0].touchedAt) await Bun.sleep(1);
        const newer = JSON.parse((await client!.call(scope.holdId, 2, {
          kind: "pi.sessions.session", name: "Selection insertion", input: { location: null },
        }))!).workspace;
        const refreshed = await client!.waitForMember<any>(page.holdId, 0, value =>
          value.rows.map((r: any) => r.row).join() === [newer, original].join());
        assert(refreshed.moreAfter, "refresh crossed the old cursor");
        await client!.call(page.holdId, 0);
        const next = await client!.waitForMember<any>(page.holdId, 0, value => value.rows.length === 3);
        assert(next.rows[0].row === newer && next.rows[1].row === original && next.rows[2].row !== original, "more skipped or repeated the cursor");
      } finally {
        client!.release(page.holdId);
        client!.release(scope.holdId);
      }
    });
    await run("Named selection holds respect their destination host", async () => {
      const contract = "pi.things.selection-list";
      const { v, fp } = CONTRACTS[contract];
      const remote = await client!.holdRaw(contract, v, fp, project, undefined, "foreign-server");
      assert(remote.frame.kind === "failed" && remote.frame.error.includes("no_route"), JSON.stringify(remote.frame));
      // packages/chord/src/remote/hold.ts:263-272 preserves the refusal for crossing Calls.
      deepEqual(JSON.parse(await client!.callExpectError(remote.holdId, 0, {})), JSON.parse(remote.frame.error));
      client!.release(remote.holdId);
      const local = await client!.holdRaw(contract, v, fp, project, undefined, "server");
      assert(local.frame.kind === "bound", JSON.stringify(local.frame));
      client!.release(local.holdId);
    });
    await run("List provider rejects the wrong contract fingerprint", async () => {
      const bad = await client!.holdRaw("pi.things.selection-list", 1, "475b7b8e63a5e517", project);
      assert(bad.frame.kind === "failed", "provider accepted another list's fingerprint");
    });
    await run("Workspace roles and paths respect the requested subtree", async () => {
      const rows = await rowsOf("pi.things.role-places", { under: projectId });
      const child = rows.find((r: any) => r.workspace === sessionA);
      assert(child?.role === "admin" && child.path.at(-2)?.workspace === projectId, JSON.stringify(rows));
      assert(!rows.some((r: any) => r.workspace === "home"), "parent escaped the subtree filter");
      assert(!(await rowsOf("pi.things.role-places", { under: "missing" })).length, "unknown workspace exposed rows");
      const wrongBranch = await client!.hold("pi.things.locate", { workspace: sessionA, under: sessionB });
      assert(JSON.parse(wrongBranch.members.get(0)!).kind === "denied", "locate escaped a sibling subtree");
      client!.release(wrongBranch.holdId);
    });
    await run("Agent parts publish only enabled coding tools", async () => {
      const coding = await client!.hold("pi.tools.coding", { thing: "pi.tools.coding" });
      try {
        for (const on of [false, true]) {
          await client!.call(coding.holdId, 0, { tool: "bash", on });
          const { tools } = await pluginCall("harness.tool_sets.callable", { workspace: "pi" });
          assert(tools.includes("pi__tools__coding__bash") === on && tools.includes("pi__tools__coding__read"), JSON.stringify(tools));
          assert(new Set(tools).size === tools.length, "duplicate tool slot");
        }
      } finally {
        await client!.call(coding.holdId, 0, { tool: "bash", on: true });
        client!.release(coding.holdId);
      }
    });
    await run("Prompt policy reload pushes a locked field to a peer and releases it on removal", async () => {
      const path = join(dataDir, "pi.json");
      const peer = await ChordWsClient.connect(daemon!.port, ownerToken);
      try {
        await peer.hello();
        const h = await peer.hold("pi.prompt.skills", { thing: "pi.prompt.skills" });
        writeFileSync(path, JSON.stringify({ kinds: { "pi.prompt.skills": { lock: true, value: { project: false } } } }));
        const locks = await pluginCall("prompt.locks.reload");
        assert(locks.some((l: any) => l.kind === "pi.prompt.skills"), JSON.stringify(locks));
        await peer.waitForMember<boolean>(h.holdId, 2, value => !value);
        await peer.callExpectError(h.holdId, 0, { project: true });
        writeFileSync(path, "{}");
        await pluginCall("prompt.locks.reload");
        await peer.call(h.holdId, 0, { project: true });
        await peer.waitForMember<boolean>(h.holdId, 2, value => value);
      } finally {
        peer.close();
        rmSync(path, { force: true });
      }
    });
    await run("29d. Person mark writes update a held selection", async () => {
      const h = await client!.hold("pi.things.selection-list", project);
      const marks = await client!.hold("pi.things.my-marks", project);
      await client!.call(marks.holdId, 0, { mark: "pi.sessions.starred", row: sessionA, value: true });
      await client!.waitForMember<any>(h.holdId, 0, v => v.rows.some((r: any) => r.row === sessionA && r.marks["pi.sessions.starred"]));
      deepEqual(marks.members.size, 0);
      deepEqual(await storedStar(sessionA), [{ value_enc: "b:1" }]);
      await client!.callExpectError(marks.holdId, 0, { mark: "pi.sessions.starred", row: "home", value: true });
    });
    const sharesBeforeGrant = await client!.hold("pi.things.share-list", project);
    await run("29e. Request inbox tracks an open elevation and its approval", async () => {
      const inbox = await client!.hold("pi.things.request-inbox");
      const ask = await pluginCall("harness.ask_elevation", { ...project, sessionId: sessionA, why: "Review" });
      await client!.waitForMember<string>(inbox.holdId, 0, rev => rev.includes(ask.request));
      assert(JSON.parse((await client!.call(inbox.holdId, 1))!) === 1, "one open request");
      assert(JSON.parse((await client!.call(inbox.holdId, 0))!).rows[0].request === ask.request, "inbox page");
      await pluginCall("harness.approve_elevation", { request: ask.request });
      assert(JSON.parse((await client!.call(inbox.holdId, 1))!) === 0, "resolved request");
      pendingRequest = (await pluginCall("harness.ask_elevation", { ...project, sessionId: sessionB, why: "Edit" })).request;
    });
    await run("A followed share query grows when an elevation is approved", async () => {
      const before = JSON.parse(sharesBeforeGrant.members.get(0)!);
      const updated = await client!.waitForMember<any>(sharesBeforeGrant.holdId, 0,
        v => v.rows.some((r: any) => r.party === "agent/" + sessionA && r.elevated));
      assert(!updated.moreAfter && updated.rows.length > before.rows.length, JSON.stringify(updated));
      client!.release(sharesBeforeGrant.holdId);
    });
    await run("29f. Share shows elevated party and excludes sibling session", async () => {
      const rows = await rowsOf("pi.things.share-list", project);
      assert(rows.some((r: any) => r.party === "agent/" + sessionA && r.elevated), JSON.stringify(rows));
      assert(!rows.some((r: any) => r.party === "agent/" + sessionB), "pending request gives no grant");
    });
    await run("29g. Session elevation dock is scoped to the approved session", async () => {
      assert((await rowsOf("pi.things.session-elevations", { session: sessionA }))[0].at === projectId, "project grant");
      assert(!(await rowsOf("pi.things.session-elevations", { session: sessionB })).length, "no sibling grant");
    });
    await run("Host binds spend to a session and restores a released hold", async () => {
      for (const session of [sessionA, sessionB, sessionA]) {
        const h = await client!.hold("pi.sessions.session-spend", { session });
        assert(h.granted.join() === "0,1" && h.members.get(0) === "null", "bad spend projection");
        client!.release(h.holdId);
      }
    });

    await run("Host denies a missing session before binding spend", async () => {
      const c = CONTRACTS["pi.sessions.session-spend"];
      const h = await client!.holdRaw("pi.sessions.session-spend", c.v, c.fp, { session: "missing-session" });
      assert(h.frame.kind === "failed", "bound spend for a missing session");
    });

    const source = join(fakeHome, "control-fixture");
    await run("29h. Control catalog validates and previews a folder manifest", async () => {
      mkdirSync(source);
      const manifest = join(source, "plugin.json");
      writeFileSync(manifest, JSON.stringify({ name: "test.folder", version: "1" }));
      const error = await client!.callExpectError(liveThings, 0, { method: "control.preview", source });
      assert(error.includes("title"), error);
      writeFileSync(manifest, JSON.stringify({ name: "test.folder", version: "1", title: "Fixture", description: "Folder test" }));
      const preview = await pluginCall("control.preview", { source });
      assert(preview.plugin === "test.folder" && preview.version === "1", JSON.stringify(preview));
      await pluginCall("control.install_ticket", { ticket: preview.ticket });
    });
    await run("Concurrent ticket claims on independent WS connections install once and reject replay", async () => {
      const peer = await ChordWsClient.connect(daemon!.port, ownerToken);
      try {
        await peer.hello();
        const other = await peer.holdRaw("things", 1, "0000000000000000", {});
        // apps/roam/plugins/control/test/sources-object.test.ts:169-170,260-265
        const fresh = join(fakeHome, "control-claim");
        mkdirSync(fresh);
        writeFileSync(join(fresh, "plugin.json"), JSON.stringify({
          name: "test.claim", version: "1", title: "Ticket claim", description: "Concurrent install",
        }));
        const preview = await pluginCall("control.preview", { source: fresh });
        assert(preview.kind === "ready" && preview.plugin === "test.claim" && preview.ticket, JSON.stringify(preview));
        const request = { method: "control.install_ticket", ticket: preview.ticket };
        const results = await Promise.allSettled([
          client!.call(liveThings, 0, request),
          peer.call(other.holdId, 0, request),
        ]);
        assert(results.filter(r => r.status === "fulfilled" && JSON.parse(r.value!).kind === "installed").length === 1, JSON.stringify(results));
        assert(results.some(r => r.status === "rejected" && String(r.reason).includes("unknown ticket")), JSON.stringify(results));
        deepEqual(await pluginCall("control.preview", { source: fresh }), { kind: "listed", source: "dir:" + fresh });
        assert((await peer.callExpectError(other.holdId, 0, request)).includes("unknown ticket"), "old ticket replayed");
      } finally {
        peer.close();
      }
    });

    await run("29i. Control status counts edited plugins and clears after apply", async () => {
      assert((await pluginCall("control.to_apply")).toApply === 0, "clean plugin");
      writeFileSync(join(source, "server.ts"), "export default 123;");
      assert((await pluginCall("control.to_apply")).toApply === 1, "changed plugin");
      const control = await client!.hold("pi.control.plugins");
      assert(JSON.parse(control.members.get(8)!).kind === "changed" && control.members.get(10) === "1", "held catalog status");
      assert((await pluginCall("control.apply")).applied === 1, "applied plugin");
      await client!.waitForMember<number>(control.holdId, 10, pending => pending === 0);
      assert((await pluginCall("control.to_apply")).toApply === 0, "clean after apply");
    });

    await run("Control escapes config paths and redacts kind values in JSONC", async () => {
      const path = join(dataDir, "pi.json");
      try {
        writeFileSync(path, `{ // local settings
          "kinds": { "test/a~b": { "value": "private-setting", "lock": true, } }
        }`);
        const report = await pluginCall("control.config", { check: true });
        const leaves = report.files.find((file: any) => file.name === "pi.json").layers[0].leaves;
        assert(leaves.some((row: any) => row.at === "/kinds/test~1a~0b/value" && row.present), "missing redacted pointer");
        assert(leaves.some((row: any) => row.at === "/kinds/test~1a~0b/lock" && row.value), "missing lock");
        assert(!JSON.stringify(report).includes("private-setting"), "config leaked kind value");
      } finally {
        rmSync(path, { force: true });
      }
    });
    await run("Control keeps unmet package installs dirty until the installed lock agrees", async () => {
      const manifest = join(source, "package.json");
      const lock = join(source, "package-lock.json");
      const modules = join(source, "node_modules");
      const dependencies = { helper: "1.0.0" };
      const packages = { "": { dependencies }, "node_modules/helper": { version: "1.0.0" } };
      writeFileSync(manifest, JSON.stringify({ dependencies }));
      writeFileSync(lock, JSON.stringify({ lockfileVersion: 3, packages }));
      const control = await client!.hold("pi.control.plugins");
      try {
        const marks = JSON.parse(control.members.get(2)!);
        assert(marks.install.includes("test.folder"), JSON.stringify(marks));
        const denied = await client!.callExpectError(liveThings, 0, { method: "control.apply" });
        assert(denied.includes("Install dependencies"), denied);
        mkdirSync(modules);
        writeFileSync(join(modules, ".package-lock.json"), JSON.stringify({ packages }));
        assert((await pluginCall("control.apply")).applied === 1, "matching lock still refused");
      } finally {
        client!.release(control.holdId);
        rmSync(modules, { recursive: true, force: true });
        rmSync(lock, { force: true });
        rmSync(manifest, { force: true });
      }
    });
    await run("Control separates external package restart marks from server failures", async () => {
      const path = join(source, "package.json");
      writeFileSync(path, JSON.stringify({ chord: { external: ["test-lib"] } }));
      const control = await client!.hold("pi.control.plugins", {}, { members: [0], n: 1 });
      try {
        const marks = JSON.parse(control.members.get(2)!);
        assert(marks.dirty.includes("test.folder") && marks.restart.includes("test.folder"), JSON.stringify(marks));
        assert(JSON.parse(control.members.get(8)!).kind === "restart", "missing restart notice");
        assert(!JSON.parse(control.members.get(0)!).rows.length, "healthy plugin reported as failed");
      } finally {
        rmSync(path, { force: true });
        client!.release(control.holdId);
      }
    });
    await run("Control switches update the installed plugin's documentation state", async () => {
      writeFileSync(join(source, "README.md"), "# Folder help");
      await pluginCall("docs.register_plugin", { name: "test.folder", dir: source });
      for (const on of [false, true]) {
        await pluginCall("control.switch", { plugins: ["test.folder"], on });
        const { plugins } = await pluginCall("docs.list", { prefix: "test.folder" });
        assert(plugins[0]?.state === (on ? "loaded" : "off"), JSON.stringify(plugins));
      }
    });
    await run("Control tracks worker facet changes even if server.ts is unchanged", async () => {
      writeFileSync(join(source, "worker.ts"), "export default 42;");
      assert((await pluginCall("control.to_apply")).toApply === 1, "worker change missing");
      assert((await pluginCall("control.apply")).applied === 1, "worker apply missing");
    });

    // A final text delta can arrive before the worker releases the turn.
    const waitIdle = async (hold: number) => {
      await client!.waitForMember<{ rows: { run: { kind: string } }[] }>(
        hold, 1, value => value.rows[0]?.run.kind === "idle", 12000, "conversation idle",
      );
    };
    await run("30. Streaming chat turn deltas, token usage & message history", async () => {
      workspaceHoldA = (await client!.hold("pi.things.workspace", { workspace: sessionA })).holdId;
      const ch = await client!.hold("pi.sessions.agent-conversation", { session: sessionA, conversation: "1" });
      convHoldA = ch.holdId;
      await client!.hold("pi.sessions.presence", { session: sessionA, conversation: "1" });
      await client!.hold("pi.sessions.here", { session: sessionA, conversation: "1" });
      await client!.hold("pi.sessions.conversation-choice", { session: sessionA, conversation: "1" });

      let markChunk1Held!: () => void;
      const chunk1Held = new Promise<void>((res) => { markChunk1Held = res; });
      let releaseChunk2!: () => void;
      const chunk2Gate = new Promise<void>((res) => { releaseChunk2 = res; });
      let partialText = "";
      llm.enqueue({
        textChunks: ["Hello from loopback ", "orchard SSE!"],
        holdAfterChunk: 0,
        onChunkHeld: markChunk1Held,
        gate: chunk2Gate,
        usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 },
      });
      await client!.call(convHoldA, 2, { parts: ["Describe the orchard repo"], to: "agent" });
      try {
        await withTimeout(chunk1Held, 8000, "chunk1Held");
        const partial = await client!.waitForMember<{
          docs?: { "pi.live"?: { generation?: { message?: { content?: Array<{ type?: string; text?: string }> } } } };
        }>(
          convHoldA,
          1,
          (v) => {
            const content = v.docs?.["pi.live"]?.generation?.message?.content ?? [];
            const txt = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
            return txt.includes("Hello from loopback");
          },
          8000,
          "partial live SSE chunk 1",
        );
        partialText = (partial.docs?.["pi.live"]?.generation?.message?.content ?? [])
          .filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("");
        assert(
          partialText.includes("Hello from loopback") && !partialText.includes("orchard SSE!"),
          `expected partial chunk 1 only before gate release, got ${JSON.stringify(partialText)}`,
        );
      } finally {
        releaseChunk2();
      }
      const idle = await client!.waitForMember<{ entries: Array<{ kind: string; model: Array<{ content: Array<{ type?: string; text?: string }>; usage?: { input?: number; output?: number; totalTokens?: number } }> }> }>(
        convHoldA,
        1,
        (v) => v.entries.some((e) => e.kind === "pi.assistant" && JSON.stringify(e).includes("Hello from loopback orchard SSE!")),
        12000,
        "assistant reply",
      );
      const asst = idle.entries.find((e) => e.kind === "pi.assistant")!;
      const usage = asst.model[0].usage;
      assert(usage !== undefined, "missing usage");
      assert(
        usage.input === 21 && usage.output === 9,
        `usage mismatch: got ${JSON.stringify(usage)} (expected input=21, output=9)`,
      );
      const hist = JSON.parse((await client!.call(convHoldA, 1, { limit: 20 }))!);
      assert(hist.items.length >= 2, `expected >=2 items, got ${hist.items.length}`);
      return `partial=${JSON.stringify(partialText)} items=${hist.items.length} usage=${usage.input}/${usage.output}`;
    });

    await run("31. Reasoning deltas & thinking level forwarded to LLM", async () => {
      await waitIdle(agentHoldA);
      const agentThingA = await findAgentThing(client!, sessionA);
      await client!.call(agentHoldA, 0, {
        conversation: "1",
        model: { provider: "openai", model: "gpt-5.4-mini", thinking: "high" },
      });
      const turn1Reasoning = 'thinking "step 1" \\ line\n2';
      const turn2Reasoning = "turn 2 fresh thought";
      let markTurn1Held!: () => void;
      const turn1Held = new Promise<void>((res) => { markTurn1Held = res; });
      let releaseTurn1!: () => void;
      const turn1Gate = new Promise<void>((res) => { releaseTurn1 = res; });
      let markTurn2Held!: () => void;
      const turn2Held = new Promise<void>((res) => { markTurn2Held = res; });
      let releaseTurn2!: () => void;
      const turn2Gate = new Promise<void>((res) => { releaseTurn2 = res; });
      llm.enqueue(
        {
          reasoning: turn1Reasoning,
          holdAfterReasoning: true,
          onReasoningHeld: markTurn1Held,
          reasoningGate: turn1Gate,
          toolCalls: [{ id: "call_think_read_1", name: "read", args: { path: "hello.txt" } }],
        },
        {
          reasoning: turn2Reasoning,
          holdAfterReasoning: true,
          onReasoningHeld: markTurn2Held,
          reasoningGate: turn2Gate,
          text: "Orchard reasoning done.",
        },
      );
      let liveThinking1 = "";
      let liveThinking2 = "";
      await client!.call(convHoldA, 2, { parts: ["Think deeply about apples"], to: "agent" });
      try {
        await withTimeout(turn1Held, 8000, "turn1ReasoningHeld");
        const live1 = await client!.waitForMember<{
          docs?: { "pi.live"?: { generation?: { message?: { content?: Array<{ type?: string; thinking?: string }> } } } };
        }>(
          convHoldA,
          1,
          (v) => {
            const content = v.docs?.["pi.live"]?.generation?.message?.content ?? [];
            const th = content.filter((c) => c.type === "thinking").map((c) => c.thinking ?? "").join("");
            return th.length > 0;
          },
          8000,
          "live pi.live turn 1 reasoning",
        );
        liveThinking1 = (live1.docs?.["pi.live"]?.generation?.message?.content ?? [])
          .filter((c) => c.type === "thinking")
          .map((c) => c.thinking ?? "")
          .join("");
        assert(
          liveThinking1 === turn1Reasoning,
          `live turn 1 thinking mismatch: got ${JSON.stringify(liveThinking1)} expected ${JSON.stringify(turn1Reasoning)}`,
        );
        releaseTurn1();

        await withTimeout(turn2Held, 12000, "turn2ReasoningHeld");
        const live2 = await client!.waitForMember<{
          docs?: { "pi.live"?: { generation?: { message?: { content?: Array<{ type?: string; thinking?: string }> } } } };
        }>(
          convHoldA,
          1,
          (v) => {
            const content = v.docs?.["pi.live"]?.generation?.message?.content ?? [];
            const th = content.filter((c) => c.type === "thinking").map((c) => c.thinking ?? "").join("");
            return th.includes(turn2Reasoning);
          },
          8000,
          "live pi.live turn 2 reasoning",
        );
        liveThinking2 = (live2.docs?.["pi.live"]?.generation?.message?.content ?? [])
          .filter((c) => c.type === "thinking")
          .map((c) => c.thinking ?? "")
          .join("");
        assert(
          liveThinking2 === turn2Reasoning && !liveThinking2.includes("step 1"),
          `live turn 2 thinking bled turn 1 reasoning: got ${JSON.stringify(liveThinking2)} expected ${JSON.stringify(turn2Reasoning)}`,
        );
      } finally {
        releaseTurn1();
        releaseTurn2();
      }
      const reasoningState = await client!.waitForMember<{
        entries: Array<{ kind: string; model: Array<{ content: Array<{ type?: string; text?: string; thinking?: string }> }> }>;
      }>(
        convHoldA,
        1,
        (v) => v.entries.some((e) => e.kind === "pi.assistant" && JSON.stringify(e).includes("Orchard reasoning done.")),
        12000,
        "reasoning reply",
      );
      const lastReq = llm.requests[llm.requests.length - 1];
      assert(lastReq.auth === "Bearer sk-e2e-loopback-key", `bad auth header: ${lastReq.auth}`);
      const sentEffort = lastReq.body.reasoning_effort ?? lastReq.body.reasoning;
      assert(
        sentEffort === "high" || JSON.stringify(sentEffort).includes("high"),
        `thinking level 'high' not forwarded in request body: ${JSON.stringify(lastReq.body)}`,
      );
      const reasoningAsst = reasoningState.entries.find(
        (e) => e.kind === "pi.assistant" && JSON.stringify(e).includes("Orchard reasoning done."),
      )!;
      const thinkingBlock = reasoningAsst.model[0].content.find((c) => c.type === "thinking");
      assert(
        thinkingBlock?.thinking === turn2Reasoning && !thinkingBlock.thinking.includes("step 1"),
        `persisted turn 2 thinking mismatch/bleed: ${JSON.stringify(reasoningAsst.model[0].content)}`,
      );
      assert(agentThingA.length > 0, "agent thing missing");
      return `reqs=${llm.requests.length} reasoning_effort=${JSON.stringify(sentEffort)} live1=${JSON.stringify(liveThinking1)} live2=${JSON.stringify(liveThinking2)} persisted2=${JSON.stringify(thinkingBlock.thinking)}`;
    });

    await run("32. Native Blood write tool creates file inside exact custom cwd", async () => {
      await waitIdle(agentHoldA);
      llm.enqueue(
        {
          toolCalls: [
            { id: "call_write_1", name: "write", args: { path: "created.txt", content: "alpha line\n" } },
          ],
        },
        { text: "File written." },
      );
      await client!.call(convHoldA, 2, { parts: ["Create created.txt"], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(
        convHoldA,
        1,
        (v) => JSON.stringify(v.entries).includes("File written."),
        15000,
        "write tool reply",
      );
      const disk = readFileSync(join(customWs, "created.txt"), "utf8");
      assert(disk === "alpha line\n", `created.txt content mismatch: ${JSON.stringify(disk)}`);
    });

    await run("33. Native Blood read tool reads file from exact custom cwd", async () => {
      await waitIdle(agentHoldA);
      const reqBefore = llm.requests.length;
      llm.enqueue(
        { toolCalls: [{ id: "call_read_1", name: "read", args: { path: "created.txt" } }] },
        { text: "Read complete." },
      );
      await client!.call(convHoldA, 2, { parts: ["Read created.txt"], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(
        convHoldA,
        1,
        (v) => JSON.stringify(v.entries).includes("Read complete."),
        15000,
        "read tool reply",
      );
      const toolReq = llm.requests[reqBefore + 1];
      const readMsg = toolReq.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_read_1");
      assert(readMsg !== undefined, `missing role=tool tool_call_id=call_read_1 in ${JSON.stringify(toolReq.messages)}`);
      const readContent = typeof readMsg.content === "string" ? readMsg.content : JSON.stringify(readMsg.content);
      assert(readContent.includes("alpha line\n"), `read tool content mismatch: ${JSON.stringify(readMsg.content)}`);
    });

    await run("34. Native Blood edit tool updates file in exact custom cwd", async () => {
      await waitIdle(agentHoldA);
      llm.enqueue(
        {
          toolCalls: [
            {
              id: "call_edit_1",
              name: "edit",
              args: { path: "created.txt", oldText: "alpha line", newText: "beta orchard line" },
            },
          ],
        },
        { text: "Edit complete." },
      );
      await client!.call(convHoldA, 2, { parts: ["Edit created.txt"], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(
        convHoldA,
        1,
        (v) => JSON.stringify(v.entries).includes("Edit complete."),
        15000,
        "edit tool reply",
      );
      const disk = readFileSync(join(customWs, "created.txt"), "utf8");
      assert(disk.includes("beta orchard line"), `edit failed: ${JSON.stringify(disk)}`);
    });

    await run("35. Native Blood bash tool executes pwd inside exact custom cwd", async () => {
      await waitIdle(agentHoldA);
      const reqBefore = llm.requests.length;
      llm.enqueue(
        { toolCalls: [{ id: "call_bash_1", name: "bash", args: { command: "pwd" } }] },
        { text: "Pwd complete." },
      );
      await client!.call(convHoldA, 2, { parts: ["Run pwd"], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(
        convHoldA,
        1,
        (v) => JSON.stringify(v.entries).includes("Pwd complete."),
        15000,
        "bash tool reply",
      );
      const toolReq = llm.requests[reqBefore + 1];
      const bashMsg = toolReq.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_bash_1");
      assert(bashMsg !== undefined, `missing role=tool tool_call_id=call_bash_1 in ${JSON.stringify(toolReq.messages)}`);
      const bashContent = typeof bashMsg.content === "string" ? bashMsg.content : JSON.stringify(bashMsg.content);
      assert(bashContent.trim() === customWs || bashContent.split(/\r?\n/).some((l) => l.trim() === customWs), `bash pwd tool content mismatch: ${JSON.stringify(bashMsg.content)} (expected ${customWs})`);
    });

    await run("36. Mid-stream abort cleanly cancels active turn & allows follow-up turn", async () => {
      await waitIdle(agentHoldA);
      const reqBefore = llm.requests.length;
      llm.enqueue({ slowChunks: 80, slowDelayMs: 120 });
      await client!.call(convHoldA, 2, { parts: ["Stream slowly for abort test"], to: "agent" });
      await client!.waitForMember<{ rows: Array<{ run: { kind: string } }> }>(
        agentHoldA,
        1,
        (v) => v.rows[0]?.run?.kind === "busy",
        5000,
        "busy state",
      );
      await sleep(180);
      await client!.call(convHoldA, 0, {});
      const after = await client!.waitForMember<{ rows: Array<{ run: { kind: string } }> }>(
        agentHoldA,
        1,
        (v) => v.rows[0]?.run?.kind !== "busy",
        10000,
        "idle/aborted after cancel",
      );
      const termKind = after.rows[0]?.run?.kind;
      assert(
        termKind === "idle" || termKind === "aborted" || termKind === "ended",
        `expected explicit terminal run state after abort, got ${JSON.stringify(after.rows[0]?.run)}`,
      );
      const abortedReq = llm.requests[reqBefore];
      assert(abortedReq !== undefined, "missing slow SSE request");
      const abortDeadline = Date.now() + 3000;
      while (!abortedReq.aborted && Date.now() < abortDeadline) await sleep(20);
      assert(abortedReq.aborted === true, `loopback SSE server did not observe abort (chunksSent=${abortedReq.chunksSent})`);
      const chunksAtCancel = abortedReq.chunksSent;
      await sleep(200);
      assert(
        abortedReq.chunksSent === chunksAtCancel,
        `stream leaked chunks after cancel: ${chunksAtCancel} -> ${abortedReq.chunksSent}`,
      );
      assert(chunksAtCancel < 40, `slow stream was not cancelled early (chunksSent=${chunksAtCancel})`);
      // Verify session is usable again immediately after abort
      llm.enqueue({ text: "Recovered after abort." });
      await client!.call(convHoldA, 2, { parts: ["Post-abort ping"], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(
        convHoldA,
        1,
        (v) => JSON.stringify(v).includes("Recovered after abort."),
        12000,
        "post-abort reply",
      );
      return `run.kind=${termKind} aborted=${abortedReq.aborted} chunksSent=${chunksAtCancel}`;
    });

    await run("Transcript pagination resolves an entry anchor from committed messages", async () => {
      const view = client!.getMember<{entries: {id: number}[]}>(convHoldA, 1);
      const id = view.entries[0].id;
      const page = JSON.parse((await client!.call(convHoldA, 1, { anchor: `entry:${id}`, limit: 1 }))!);
      assert(page.items.length === 1 && page.items[0].id === id, JSON.stringify(page));
    });

    await run("37. Fork conversation from earlier user prompt (marrow.labs.turns)", async () => {
      const turnsHold = await client!.hold("marrow.labs.turns");
      const prompts = JSON.parse(turnsHold.members.get(0)!) as Array<{ entry: number; session: string; text: string }>;
      const match = prompts.find((p) => p.session === sessionA && p.text.includes("orchard"));
      assert(match, `missing orchard prompt in turns: ${JSON.stringify(prompts.slice(0, 5))}`);
      llm.enqueue({ text: "Forked branch answer." });
      const res = await client!.call(turnsHold.holdId, 0, {
        session: sessionA,
        entry: match.entry,
        text: "Forked orchard question",
      });
      forkedSession = JSON.parse(res!) as string;
      assert(forkedSession.startsWith("sess_"), `bad fork id: ${forkedSession}`);
      const forkConv = await client!.hold("pi.sessions.agent-conversation", { session: forkedSession, conversation: "1" });
      const forkState = await client!.waitForMember<{ entries: Array<{ kind: string; model: Array<{ content: Array<{ text?: string }> }> }> }>(
        forkConv.holdId,
        1,
        (v) => JSON.stringify(v).includes("Forked branch answer."),
        12000,
        "forked reply",
      );
      assert(
        JSON.stringify(forkState).includes("Forked orchard question"),
        "forked session missing new prompt",
      );
      assert(
        !JSON.stringify(forkState).includes("Post-abort ping"),
        "forked session leaked messages after fork point",
      );
      return `forked=${forkedSession} entries=${forkState.entries.length}`;
    });

    await run("38. Graceful ribod stop cleans up & exits 0", async () => {
      client!.close();
      client = null;
      const r = runCli(bin, ["stop", "--dir", dataDir], baseEnv);
      assert(r.status === 0, `stop exit ${r.status}: ${r.stderr}`);
      const code = await waitForExit(daemon!.proc, 5000);
      assert(code === 0, `daemon exited with code ${code}`);
      daemon = null;
    });

    await run("39. Restart recovers 0600 sockets & preserves workspace, sessions, transcripts & prefs", async () => {
      daemon = await startDaemonWithReadyFd(
        bin,
        ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
        baseEnv,
      );
      assert((statSync(join(dataDir, "server.sock")).mode & 0o777) === 0o600, "server.sock 0600 after restart");
      assert((statSync(join(dataDir, "chord.sock")).mode & 0o777) === 0o600, "chord.sock 0600 after restart");

      client = await ChordWsClient.connect(daemon.port, ownerToken);
      await client.hello();
      homeHold = (await client.hold("pi.things.workspace", { workspace: "home" })).holdId;
      const theme = await client.hold("pi.preferences.mine", { key: "pi.chrome.theme" });
      assert(JSON.parse(theme.members.get(0)!).value === "dark", "theme did not survive restart");
      const loc = await client.hold("pi.things.locate", { workspace: projectId });
      assert(JSON.parse(loc.members.get(0)!).kind === "ready", "project did not survive restart");
      const ch = await client.hold("pi.sessions.agent-conversation", { session: sessionA, conversation: "1" });
      convHoldA = ch.holdId;
      assert(ch.members.get(1)!.includes("loopback orchard SSE"), "transcript did not survive restart");
      const ag = await client.hold("pi.sessions.agent", { session: sessionA, thing: await findAgentThing(client, sessionA) });
      agentHoldA = ag.holdId;
      assert(JSON.parse(ag.members.get(2)!).folder === customWs, "cwd did not survive restart");
      workspaceHoldA = (await client.hold("pi.things.workspace", { workspace: sessionA })).holdId;
    });

    await run("39-live. Restart preserves the selection and its marks", async () => {
      const rows = await rowsOf("pi.things.selection-list", project);
      assert(rows.some((r: any) => r.row === sessionA && r.marks["pi.sessions.starred"]), "restored selection");
      deepEqual(await storedStar(sessionA), [{ value_enc: "b:1" }]);
    });
    await run("39-inbox. Restart recovers the pending request and count", async () => {
      const h = await client!.hold("pi.things.request-inbox");
      assert(pendingRequest && JSON.parse(h.members.get(0)!).includes(pendingRequest), "restored inbox revision");
      assert(JSON.parse((await client!.call(h.holdId, 1))!) === 1, "restored count");
    });
    await run("39-share. Restart recovers the active grant in both views", async () => {
      assert((await rowsOf("pi.things.share-list", project)).some((r: any) => r.party === "agent/" + sessionA && r.elevated), "restored share");
      assert((await rowsOf("pi.things.session-elevations", { session: sessionA }))[0].at === projectId, "restored dock");
    });
    await run("39-revoke. Taking back the grant updates the held session dock", async () => {
      const dock = await client!.hold("pi.things.session-elevations", { session: sessionA });
      const th = (await client!.holdRaw("things", 1, "0000000000000000", {})).holdId;
      await client!.call(th, 0, { method: "harness.take_back_elevation", ...project, sessionId: sessionA });
      await client!.waitForMember<any>(dock.holdId, 0, v => !v.rows.length);
      assert(!(await rowsOf("pi.things.share-list", project)).some((r: any) => r.elevated), "share revoked");
    });

    // Inspect only the temporary daemon WAL, read-only. The public Wire view
    // alone cannot distinguish a recovered task from a duplicate submission.
    function durable(session: string) {
      const db = new Database(join(dataDir, "server", "store.sqlite"), { readonly: true });
      try {
        const { cid } = db.query<{ cid: number }, [string]>("SELECT cid FROM web_conversations WHERE session=?").get(session)!;
        const tasks = db.query<{ id: number; parent_task_id: number | null; kind: string; status: string; record: string; abort_requested: number }, [number]>(
          "SELECT * FROM tasks WHERE conversation_id=? ORDER BY id",
        ).all(cid);
        const docs = db.query<{ id: number; kind: string; retired_at: number | null; record: string }, [number]>(
          "SELECT * FROM documents WHERE scope_kind='conversation' AND owner_id=? ORDER BY id",
        ).all(cid);
        const submissions = db.query<{ id: number; status: string; run_epoch: number }, [number]>(
          "SELECT * FROM submissions WHERE conversation_id=? ORDER BY id",
        ).all(cid);
        const entries = db.query<{ record: string; commit_seq: number }, [number]>(
          "SELECT * FROM entries WHERE conversation_id=? ORDER BY id",
        ).all(cid);
        const outbox = db.query("SELECT id FROM durable_outbox WHERE conversation_id=?").all(cid);
        return { tasks, docs, submissions, entries, outbox };
      } finally {
        db.close();
      }
    }

    interface ChatView {
      docs: { "pi.live"?: { run: { taskId: number }; generation: { attempt: number } }; "pi.user"?: { text: string }; "pi.assistant"?: { text: string } };
      entries: unknown[];
    }

    async function killAndResume() {
      client!.close();
      client = null;
      daemon!.proc.kill("SIGKILL");
      await waitForExit(daemon!.proc, 4000);
      assert(daemon!.proc.signalCode === "SIGKILL", "daemon did not exit by SIGKILL");
      daemon = await startDaemonWithReadyFd(bin, ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir], baseEnv);
      client = await ChordWsClient.connect(daemon.port, ownerToken);
      await client.hello();
      homeHold = (await client.hold("pi.things.workspace", { workspace: "home" })).holdId;
      workspaceHoldA = (await client.hold("pi.things.workspace", { workspace: sessionA })).holdId;
      convHoldA = (await client.hold("pi.sessions.agent-conversation", { session: sessionA, conversation: "1" })).holdId;
    }

    await run("39a. Multi-round tools persist child outcomes and one run end per submission", () => {
      const { tasks, submissions, outbox } = durable(sessionA);
      const children = tasks.filter(t => t.kind === "tool_call");
      assert(children.length >= 4, "expected durable coding tool calls");
      for (const child of children) {
        const parent = tasks.find(t => t.id === child.parent_task_id);
        assert(parent?.kind === "generation" && parent.status === "terminal", "tool missing terminal parent");
        assert(child.status === "terminal" && child.record.includes("AfterTool"), "tool result not committed");
      }
      assert(submissions.length === tasks.length - children.length && outbox.length === submissions.length, "submission/run-end count mismatch");
    });

    await run("39b. Aborted submission stays unanswered across restart and follow-up", () => {
      const { tasks, docs, submissions } = durable(sessionA);
      const cancelled = tasks.filter(t => t.abort_requested === 1);
      assert(cancelled.length === 1 && cancelled[0].record.includes("Aborted"), "missing durable abort");
      assert(submissions.at(-2)?.status === "unanswered" && submissions.at(-1)?.status === "done", "incorrect abort settlement");
      assert(docs.every(d => d.kind !== "pi.live" || d.retired_at !== null), "live doc survived abort");
    });

    await run("39c. Fork owns independent user and assistant documents after restart", async () => {
      const fork = await client!.hold("pi.sessions.agent-conversation", { session: forkedSession, conversation: "1" });
      const { docs } = JSON.parse(fork.members.get(1)!) as ChatView;
      assert(docs["pi.user"]?.text === "Forked orchard question", "wrong fork user");
      assert(docs["pi.assistant"]?.text === "Forked branch answer." && !docs["pi.live"], "wrong fork assistant");
      const source = durable(sessionA);
      const branch = durable(forkedSession);
      assert(branch.submissions.length === 1 && branch.submissions[0].status === "done", "fork copied submissions");
      assert(branch.docs.every(d => !source.docs.some(s => s.id === d.id)), "fork aliased source documents");
    });

    await run("39d. SIGKILL mid-stream retires the checkpoint and retries the original task once", async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const prompt = "Resume this interrupted question";
      const before = llm.requests.length;
      llm.enqueue({ textChunks: ["discard-partial", "unreachable"], holdAfterChunk: 0, gate }, { text: "Recovered generation." });
      try {
        await client!.call(convHoldA, 2, { parts: [prompt], to: "agent" });
        const streaming = await client!.waitForMember<ChatView>(convHoldA, 1, v => JSON.stringify(v.docs["pi.live"] ?? {}).includes("discard-partial"), 8000, "held stream");
        const pending = durable(sessionA);
        const task = pending.tasks.at(-1)!;
        const live = pending.docs.find(d => d.kind === "pi.live" && d.retired_at === null);
        assert(live && live.record.includes("discard-partial"), "stream did not checkpoint before kill");
        assert(task.status === "running" && streaming.docs["pi.live"]?.run.taskId === task.id, "live task identity mismatch");
        assert(streaming.docs["pi.user"]?.text === prompt && pending.submissions.at(-1)?.status === "placed", "missing committed prompt");
        await killAndResume();
        const recovered = await client!.waitForMember<ChatView>(convHoldA, 1, v => v.docs["pi.assistant"]?.text === "Recovered generation." && !v.docs["pi.live"], 12000, "resumed generation");
        const done = durable(sessionA);
        const same = done.tasks.at(-1)!;
        assert(same.id === task.id && same.status === "terminal" && JSON.parse(same.record).attempt === JSON.parse(task.record).attempt + 1, "generation was not reclaimed");
        assert(done.submissions.at(-1)?.id === pending.submissions.at(-1)?.id && done.submissions.at(-1)?.status === "done", "retry created another submission");
        assert(done.docs.find(d => d.id === live.id)?.retired_at != null, "old live doc not retired");
        assert(done.entries.filter(e => e.record.includes(prompt)).length === 1 && !JSON.stringify(recovered).includes("discard-partial"), "duplicate or partial transcript");
        assert(llm.requests.length === before + 2, "unexpected provider retry count");
      } finally {
        release();
      }
    });

    await run("39e. Follow-up after recovery settles answer and live retirement in one commit", async () => {
      llm.enqueue({ text: "Clean follow-up." });
      await client!.call(convHoldA, 2, { parts: ["After recovery"], to: "agent" });
      await client!.waitForMember<ChatView>(convHoldA, 1, v => v.docs["pi.assistant"]?.text === "Clean follow-up." && !v.docs["pi.live"], 10000, "post-crash prompt");
      const { tasks, entries, docs, submissions } = durable(sessionA);
      assert(tasks.every(t => t.status === "terminal") && submissions.at(-1)?.status === "done", "orphan task after recovery");
      assert(docs.filter(d => d.kind === "pi.live").at(-1)?.retired_at === entries.at(-1)?.commit_seq, "answer and retirement split");
      assert(docs.filter(d => d.kind === "pi.assistant" && d.retired_at === null).length === 1, "duplicate assistant doc");
    });

    await run("39f. SIGKILL during bash preserves one side effect and returns an interrupted result", async () => {
      const marker = join(customWs, "intent-count");
      const id = "call_interrupt_once";
      const before = llm.requests.length;
      llm.enqueue(
        { toolCalls: [{ id, name: "bash", args: { command: "echo once >> intent-count; sleep 4" } }] },
        { text: "Tool interruption acknowledged." },
      );
      await client!.call(convHoldA, 2, { parts: ["Run the side effect once"], to: "agent" });
      const deadline = Date.now() + 8000;
      while (!existsSync(marker) && Date.now() < deadline) await sleep(10);
      assert(existsSync(marker), "bash did not start");
      const pending = durable(sessionA).tasks.at(-1)!;
      assert(pending.status === "running" && pending.record.includes("IntentCommitted"), "missing pre-effect intent");
      await killAndResume();
      await client!.waitForMember<ChatView>(convHoldA, 1, v => v.docs["pi.assistant"]?.text === "Tool interruption acknowledged." && !v.docs["pi.live"], 12000, "tool recovery");
      const after = durable(sessionA);
      const tool = after.tasks.find(t => t.id === pending.id);
      assert(tool?.status === "terminal" && tool.record.includes("Interrupted"), "unsafe tool was not interrupted");
      const results = llm.requests[before + 1].messages.filter(m => m.role === "tool" && m.tool_call_id === id);
      assert(results.length === 1 && JSON.stringify(results).includes("may have partially run"), "provider missing interrupted result");
      assert(readFileSync(marker, "utf8") === "once\n", "replayed unsafe command");
      assert(after.tasks.every(t => t.status === "terminal"), "unfinished task after tool crash");
    });

    await run("Restart after interrupted tool settlement never schedules the effect again", async () => {
      const before = llm.requests.length;
      await killAndResume();
      await client!.ping();
      assert(llm.requests.length === before && readFileSync(join(customWs, "intent-count"), "utf8") === "once\n", "replayed settled tool");
      assert(durable(sessionA).tasks.every(t => t.status === "terminal"), "restored terminal task as pending");
    });

    await run("39g. A retryable provider response sleeps durably and retries the same generation", async () => {
      const before = llm.requests.length;
      llm.enqueue({ httpStatus: 503 }, { text: "Recovered from 503." });
      await client!.call(convHoldA, 2, { parts: ["Retry the provider"], to: "agent" });
      const deadline = Date.now() + 5000;
      let pending = durable(sessionA);
      while (pending.tasks.at(-1)?.status !== "waiting_timer" && Date.now() < deadline) {
        await sleep(10);
        pending = durable(sessionA);
      }
      const task = pending.tasks.at(-1)!;
      assert(task.status === "waiting_timer" && JSON.parse(task.record).attempt === 2, "missing durable retry timer");
      await client!.waitForMember<ChatView>(convHoldA, 1, v => v.docs["pi.assistant"]?.text === "Recovered from 503." && !v.docs["pi.live"], 8000, "503 retry");
      const after = durable(sessionA);
      assert(after.tasks.at(-1)?.id === task.id && after.tasks.at(-1)?.status === "terminal", "retry replaced the generation");
      assert(after.submissions.length === pending.submissions.length && llm.requests.length === before + 2, "duplicate submission or retry");
    });

    await run("39g2. SIGKILL during provider backoff preserves the retry and its attempt number", async () => {
      const before = llm.requests.length;
      llm.enqueue({ httpStatus: 503 }, { text: "Resumed after backoff." });
      await client!.call(convHoldA, 2, { parts: ["Interrupt a retry"], to: "agent" });
      const deadline = Date.now() + 5000;
      let task = durable(sessionA).tasks.at(-1)!;
      while (task.status !== "waiting_timer" && Date.now() < deadline) {
        await sleep(10);
        task = durable(sessionA).tasks.at(-1)!;
      }
      assert(task.status === "waiting_timer", "no retry to interrupt");
      await killAndResume();
      await client!.waitForMember<ChatView>(convHoldA, 1, v => v.docs["pi.assistant"]?.text === "Resumed after backoff." && !v.docs["pi.live"], 10000, "retry after SIGKILL");
      const recovered = durable(sessionA).tasks.at(-1)!;
      assert(recovered.id === task.id && JSON.parse(recovered.record).attempt === 2, "recovery charged an extra attempt");
      assert(llm.requests.length === before + 2, "duplicate request after SIGKILL");
    });

    await run("39g3. Abort after restart settles a sleeping retry before the worker claims it", async () => {
      const before = llm.requests.length;
      llm.enqueue({ httpStatus: 503 }, { httpStatus: 503 });
      await client!.call(convHoldA, 2, { parts: ["Cancel this retry"], to: "agent" });
      const deadline = Date.now() + 5000;
      let task = durable(sessionA).tasks.at(-1)!;
      while ((task.status !== "waiting_timer" || JSON.parse(task.record).attempt !== 3) && Date.now() < deadline) {
        await sleep(10);
        task = durable(sessionA).tasks.at(-1)!;
      }
      assert(task.status === "waiting_timer" && JSON.parse(task.record).attempt === 3, "missing second retry timer");
      await killAndResume();
      await client!.call(convHoldA, 0, {});
      const ended = durable(sessionA).tasks.find(t => t.id === task.id)!;
      assert(ended.abort_requested === 1 && ended.status === "terminal" && ended.record.includes("Aborted"), "sleeping generation still eligible");
      assert(llm.requests.length === before + 2, "aborted timer dispatched a request");
    });

    await run("39h. A summary placed during tool execution reaches the very next provider request", async () => {
      const before = llm.requests.length;
      const marker = join(customWs, "compacting");
      const release = join(customWs, "compacted");
      llm.enqueue(
        { toolCalls: [{ id: "call_cut", name: "bash", args: { command: "touch compacting; for i in {1..200}; do test -f compacted && break; sleep 0.05; done; echo tool-finished" } }] },
        { text: "Summary received." },
      );
      await client!.call(convHoldA, 2, { parts: ["Keep the tool pair"], to: "agent" });
      const deadline = Date.now() + 8000;
      while (!existsSync(marker) && Date.now() < deadline) await sleep(10);
      assert(existsSync(marker), "tool did not start");
      // No public Wire method places a compaction. Supply the compactor's
      // entry in this disposable WAL while the real tool is still blocked.
      const db = new Database(join(dataDir, "server", "store.sqlite"));
      try {
        db.transaction(() => {
          const { cid } = db.query<{ cid: number }, [string]>("SELECT cid FROM web_conversations WHERE session=?").get(sessionA)!;
          const row = db.query<{ id: number; record: string; commit_seq: number }, [number]>("SELECT * FROM entries WHERE conversation_id=? ORDER BY id DESC LIMIT 1").get(cid)!;
          const { id } = db.query<{ id: number }, []>("UPDATE durable_metadata SET next_id=next_id+1 RETURNING next_id-1 AS id").get()!;
          const record = JSON.parse(row.record);
          record.parent_id = record.id;
          record.id = { raw: id };
          record.kind = "compaction_summary";
          record.payload_json = JSON.stringify({ cut_entry_id: row.id, summary: "SUMMARY-DURING-TOOL" });
          db.run("INSERT INTO record_ids(id,record_type) VALUES (?, 'entry')", [id]);
          db.run("INSERT INTO entries(id,conversation_id,head,commit_seq,record) VALUES (?,?,1,?,?)", [id, cid, row.commit_seq, JSON.stringify(record)]);
        }).immediate();
      } finally {
        db.close();
        writeFileSync(release, "ok");
      }
      await client!.waitForMember<ChatView>(convHoldA, 1, v => v.docs["pi.assistant"]?.text === "Summary received." && !v.docs["pi.live"], 12000, "after compaction");
      const sent = JSON.stringify(llm.requests[before + 1].messages);
      assert(sent.includes("SUMMARY-DURING-TOOL") && sent.includes("tool-finished") && !sent.includes("Retry the provider"), "provider did not consume the placed cut");
    });

    await run("The next generation rehydrates one summary and its retained tool result", async () => {
      const before = llm.requests.length;
      llm.enqueue({ text: "Retained context verified." });
      await client!.call(convHoldA, 2, { parts: ["Check retained context"], to: "agent" });
      await client!.waitForMember<ChatView>(convHoldA, 1, v => v.docs["pi.assistant"]?.text === "Retained context verified." && !v.docs["pi.live"]);
      const sent = JSON.stringify(llm.requests[before].messages);
      assert(sent.split("SUMMARY-DURING-TOOL").length === 2 && sent.includes("tool-finished") && !sent.includes("Retry the provider"), "incorrect compacted history");
    });

    await run("39i. Acknowledged abort survives SIGKILL before tool settlement", async () => {
      const before = llm.requests.length;
      const marker = join(customWs, "abort-started");
      llm.enqueue({ toolCalls: [{ id: "call_abort", name: "bash", args: { command: "touch abort-started; sleep 4" } }] });
      await client!.call(convHoldA, 2, { parts: ["Abort while the tool runs"], to: "agent" });
      const deadline = Date.now() + 8000;
      while (!existsSync(marker) && Date.now() < deadline) await sleep(10);
      assert(existsSync(marker), "tool did not start");
      await client!.call(convHoldA, 0, {});
      const marked = durable(sessionA).tasks.filter(t => t.kind === "generation").at(-1)!;
      assert(marked.abort_requested === 1 && (marked.status === "running" || marked.status === "waiting_signal"), "abort acknowledged before durable intent");
      await killAndResume();
      const recovered = durable(sessionA).tasks.find(t => t.id === marked.id)!;
      assert(recovered.status === "terminal" && recovered.record.includes("Aborted"), "aborted generation was requeued");
      assert(llm.requests.length === before + 1, "provider called after abort");
    });

    await run("39j. Chord rejects WebSocket text with close code 1003", async () => {
      const port = daemon!.port;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/chord`, {
        protocols: ["pi-roam", `pi.token.${ownerToken}`],
        headers: { Origin: `http://127.0.0.1:${port}` },
      } as unknown as string[]);
      const code = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => { ws.close(); reject(new Error("expected text rejection")); }, 3000);
        ws.onopen = () => ws.send("text");
        ws.onclose = event => { clearTimeout(timer); resolve(event.code); };
      });
      assert(code === 1003, "unexpected text close code " + code);
    });

    // ========================================================================
    // 5. Providers, Custom Endpoints & Loopback OAuth
    // ========================================================================
    await run("40. Provider api_key sign-in never leaks secret over Wire v6", async () => {
      const auth = await client!.hold("pi.auth.credential-sign-in");
      const attemptId = JSON.parse((await client!.call(auth.holdId, 2, { flow: "pi.providers.openai", method: "api_key" }))!);
      const active = await client!.waitForMember<{ status: string; attempt: string; prompt: { prompt: string } }>(
        auth.holdId,
        0,
        (v) => v?.attempt === attemptId && v?.status === "working",
      );
      await client!.call(auth.holdId, 0, { prompt: active.prompt.prompt, value: "sk-super-secret-wire-check" });
      const done = await client!.waitForMember<{ status: string }>(auth.holdId, 0, (v) => v?.status === "done");
      assert(!JSON.stringify(done).includes("sk-super-secret-wire-check"), "API KEY LEAKED IN WIRE STATE!");
      await client!.call(auth.holdId, 1, { attempt: attemptId }); // cancel/clear cleanly
    });

    await run("41. Create custom compatible provider pointing to loopback http://127.0.0.1", async () => {
      const auth = await client!.hold("pi.auth.credential-sign-in");
      const sm = await client!.hold("pi.providers.session-models");
      const attemptId = JSON.parse((await client!.call(auth.holdId, 2, { flow: "pi.providers.compatible", method: "api_key" }))!);
      const active = await client!.waitForMember<{ attempt: string; prompt: { prompt: string } }>(
        auth.holdId,
        0,
        (v) => v?.attempt === attemptId && Boolean(v?.prompt?.prompt),
      );
      await client!.call(auth.holdId, 0, { prompt: active.prompt.prompt, value: "compat-secret-123" });
      await client!.waitForMember<{ status: string }>(auth.holdId, 0, (v) => v?.status === "done");
      const created = JSON.parse(
        (await client!.call(homeHold, 1, {
          kind: "pi.providers.compatible",
          name: "Loopback Lab",
          input: {
            attempt: attemptId,
            connection: { baseUrl: llm.baseUrl, api: "openai-completions" },
          },
        }))!,
      );
      compatProviderId = created.thing;
      assert(compatProviderId.startsWith("compatible-"), `bad compat id: ${compatProviderId}`);
      await client!.waitForMember<string[]>(sm.holdId, 2, (ids) => ids.includes(compatProviderId));
      return `provider=${compatProviderId}`;
    });

    await run("42. Compatible provider hold exposes loopback endpoint & model", async () => {
      const prov = await client!.hold("pi.providers.compatible", { thing: compatProviderId });
      const view = JSON.parse(prov.members.get(0)!);
      assert(view.connection.baseUrl === llm.baseUrl, `bad baseUrl: ${view.connection.baseUrl}`);
      assert(prov.members.get(1)!.includes("signedIn"), "expected signedIn");
    });

    await run("Provider summary omits stored credentials and connection metadata", async () => {
      const h = await client!.hold("pi.providers.model-provider", { thing: compatProviderId });
      const visible = [...h.members.values()].join();
      assert(!visible.includes("compat-secret-123") && !visible.includes(llm.baseUrl) && visible.includes("Loopback Lab"), "unsafe account projection");
      await client!.callExpectError(h.holdId, 1, {});
    });
    await run("Provider model rows exclude API credentials and carry a thinking offer", async () => {
      const h = await client!.hold("pi.providers.model-provider-models", { provider: compatProviderId });
      const rows = JSON.parse(h.members.get(1)!).rows;
      assert(rows.length === 1 && rows[0].model === "local" && rows[0].thinkingLevels.includes("off"), "missing offer");
      assert(!JSON.stringify(rows).includes("compat-secret-123"), "model leaked credential");
    });
    await run("Session creation refuses an unoffered thinking level before allocating a workspace", async () => {
      await client!.callExpectError(homeHold, 2, { kind: "pi.sessions.session", name: "Invalid thinking",
        input: { model: { provider: compatProviderId, model: "local", thinking: "impossible" } } });
    });
    await run("Session creation refuses a model from another provider", async () => {
      await client!.callExpectError(homeHold, 2, { kind: "pi.sessions.session", name: "Wrong account",
        input: { model: { provider: compatProviderId, model: "gpt-4o-mini", thinking: "off" } } });
    });
    await run("Explicit catalog refresh publishes chat offers without forwarding provider auth", async () => {
      const h = await client!.hold("pi.providers.model-provider", { thing: "openai" });
      await client!.call(h.holdId, 1, {});
      const page = await client!.waitForMember<{ rows: { model: string }[] }>(h.holdId, 1, p => p.rows.some(m => m.model === "orchard-test"));
      assert(!page.rows.some(m => m.model === "orchard-image"), "non-chat model offered");
      assert(existsSync(join(dataDir, "server/cache/models/openai.json")), "catalog not cached");
    });

    await run("43. Edit compatible provider name & changing baseUrl invalidates old key", async () => {
      const prov = await client!.hold("pi.providers.compatible", { thing: compatProviderId });
      await client!.call(homeHold, 5, { thing: compatProviderId, name: "Loopback Renamed" });
      await client!.waitForMember<string>(prov.holdId, 4, (n) => n === "Loopback Renamed");
      await client!.call(prov.holdId, 1, { baseUrl: "http://127.0.0.1:9999/v1", api: "openai-completions" });
      await client!.waitForMember<{ status: string }>(prov.holdId, 1, (info) => info.status === "signInAgain");
    });

    await run("44. Remove compatible provider & verify removed from session-models", async () => {
      const sm = await client!.hold("pi.providers.session-models");
      await client!.call(homeHold, 3, { thing: compatProviderId });
      await client!.waitForMember<string[]>(sm.holdId, 2, (ids) => !ids.includes(compatProviderId));
    });

    await run("45. Loopback OAuth device-code sign-in polls & completes with zero token leak", async () => {
      const auth = await client!.hold("pi.auth.credential-sign-in");
      const attemptId = JSON.parse(
        (await client!.call(auth.holdId, 2, { flow: "pi.providers.github-copilot", method: "oauth" }))!,
      );
      const working = await client!.waitForMember<{
        attempt: string;
        status: string;
        notices: Array<{ type: string; userCode?: string }>;
      }>(auth.holdId, 0, (v) => v?.attempt === attemptId && v?.notices?.some((n) => n.type === "device_code"));
      assert(working.notices[0].userCode === "ABCD-EFGH", `bad userCode: ${JSON.stringify(working.notices)}`);
      const done = await client!.waitForMember<{ status: string }>(
        auth.holdId,
        0,
        (v) => v?.attempt === attemptId && v?.status === "done",
        10000,
        "OAuth device-code completion",
      );
      const rawState = JSON.stringify(done);
      assert(!rawState.includes("gho_loopback_secret_token_999"), "GH token leaked!");
      assert(!rawState.includes("tid_loopback_copilot_secret_888"), "Copilot token leaked!");
      const stats = oauth.stats();
      assert(stats.deviceRequests >= 1 && stats.tokenPolls >= 2 && stats.copilotExchanges >= 1, JSON.stringify(stats));
      await client!.call(homeHold, 1, { kind: "pi.providers.github-copilot", input: { attempt: attemptId } });
      return `polls=${stats.tokenPolls} copilot=${stats.copilotExchanges}`;
    });

    await run("46. Completed OAuth provider appears as signedIn on hold", async () => {
      const cp = await client!.hold("pi.providers.github-copilot", { thing: "github-copilot" });
      const info = JSON.parse(cp.members.get(1)!);
      assert(info.status === "signedIn" && info.method === "oauth", JSON.stringify(info));
    });

    // ========================================================================
    // 6. Files, Interactive PTYs, Git Changes, Search, Lifecycle & Tour
    // ========================================================================
    await run("47. pi.files.files methods: list, stat, read text, probe, missing, mkdir, resolve", async () => {
      const files = await client!.hold("pi.files.files", { machine: "local" });
      const listed = JSON.parse((await client!.call(files.holdId, 1, { folder: customWs, prefix: "" }))!);
      assert(listed.entries.some((e: { name: string }) => e.name === "hello.txt"), "hello.txt missing in list");
      const st = JSON.parse((await client!.call(files.holdId, 5, { path: join(customWs, "hello.txt") }))!);
      assert(st.kind === "file" && st.size > 0, JSON.stringify(st));
      const read = JSON.parse((await client!.call(files.holdId, 9, { path: join(customWs, "created.txt") }))!);
      assert(read.kind === "text" && read.text.includes("beta orchard line"), JSON.stringify(read));
      const present = JSON.parse((await client!.call(files.holdId, 3, { folder: customWs, name: "hello.txt" }))!);
      assert(present.kind === "present", JSON.stringify(present));
      const absent = JSON.parse((await client!.call(files.holdId, 3, { folder: customWs, name: "nope.txt" }))!);
      assert(absent.kind === "absent", JSON.stringify(absent));
      const newDir = join(customWs, "nested", "deep");
      const miss = JSON.parse((await client!.call(files.holdId, 7, { path: newDir }))!);
      assert(miss.missing.includes("nested") && miss.missing.includes("deep"), JSON.stringify(miss));
      const made = JSON.parse((await client!.call(files.holdId, 6, { path: newDir }))!);
      assert(made === newDir, `mkdir returned ${made}`);
      const resolved = JSON.parse((await client!.call(files.holdId, 4, { path: newDir }))!);
      assert(resolved === newDir, `resolve returned ${resolved}`);
    });

    await run("48. pi.files.folder and pi.files.file reactive holds", async () => {
      const entriesDir = mkdtempSync(join(customWs, "folder-kinds-"));
      try {
        symlinkSync(join(customWs, "hello.txt"), join(entriesDir, "alias"));
        const fifo = spawnSync("mkfifo", [join(entriesDir, "pipe")]);
        assert(fifo.status === 0, "cannot create FIFO: " + fifo.stderr);
        const folder = await client!.hold("pi.files.folder", { machine: "local", path: entriesDir, hidden: false, folders: false });
        assert(JSON.parse(folder.members.get(1)!).kind === "read", "folder read status");
        const rows = JSON.parse(folder.members.get(0)!).rows as { name: string; kind: string }[];
        assert(rows.find(row => row.name === "alias")?.kind === "symlink", JSON.stringify(rows));
        assert(rows.find(row => row.name === "pipe")?.kind === "other", JSON.stringify(rows));
        client!.release(folder.holdId);
      } finally {
        rmSync(entriesDir, { recursive: true, force: true });
      }
      const file = await client!.hold("pi.files.file", { machine: "local", path: join(customWs, "hello.txt") });
      assert(JSON.parse(file.members.get(0)!).kind === "found", "file found status");
    });

    let termHoldId = 0;
    let termId = "";
    await run("49. Spawn live interactive PTY in exact custom workspace cwd", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      termHoldId = th.holdId;
      const made = JSON.parse(
        (await client!.call(termHoldId, 2, {
          name: "e2e-shell",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      );
      termId = made.terminal;
      assert(typeof termId === "string" && termId.length > 0, JSON.stringify(made));
      await client!.waitForMember<{ rows: Array<{ terminal: string; run: { kind: string } }> }>(
        termHoldId,
        1,
        (v) => v.rows.some((r) => r.terminal === termId && r.run.kind === "running"),
      );
      return `terminal=${termId.slice(0, 8)}`;
    });

    await run("50. Attach PTY WebSocket, send pwd\\n, read back exact custom workspace path", async () => {
      const ticketRes = JSON.parse((await client!.call(termHoldId, 0, { terminal: termId }))!) as { url: string };
      assert(ticketRes.url.startsWith("/_pi-roam/terminal/"), JSON.stringify(ticketRes));
      let output = "";
      let gotSize = false;
      let gotEnded = false;
      let twsRef: WebSocket | null = null;
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`PTY timeout, output=${JSON.stringify(output)}`)), 10000);
        const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
          headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
        } as unknown as string[]);
        twsRef = tws;
        tws.binaryType = "arraybuffer";
        tws.addEventListener("open", () => {
          tws.send(enc.encode('printf "CWD_CHECK=%s\\n" "$(pwd)"\n'));
        });
        tws.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") {
            const msg = JSON.parse(ev.data) as { type: string; cols?: number; rows?: number };
            if (msg.type === "size" && msg.cols === 100 && msg.rows === 30) gotSize = true;
            if (msg.type === "ended") gotEnded = true;
            return;
          }
          output += dec.decode(new Uint8Array(ev.data as ArrayBuffer));
          if (output.includes(`CWD_CHECK=${customWs}`)) {
            clearTimeout(timer);
            res();
          }
        });
        tws.addEventListener("error", () => {
          clearTimeout(timer);
          rej(new Error("PTY WebSocket error"));
        });
      });

      // Expose state for scenario 51
      ptyWaiters = { tws: twsRef!, getGotSize: () => gotSize, getGotEnded: () => gotEnded };
    });

    await run("51. PTY resize, rename & close cleanly", async () => {
      assert(ptyWaiters, "PTY from 50 missing");
      await client!.call(termHoldId, 4, { terminal: termId, size: { cols: 100, rows: 30 } });
      await client!.call(termHoldId, 3, { terminal: termId, name: "renamed-shell" });
      await client!.waitForMember<{ rows: Array<{ terminal: string; name: string }> }>(
        termHoldId,
        1,
        (v) => v.rows.some((r) => r.terminal === termId && r.name === "renamed-shell"),
      );
      const deadline = Date.now() + 2000;
      while (!ptyWaiters.getGotSize() && Date.now() < deadline) await sleep(20);
      assert(ptyWaiters.getGotSize(), "did not receive size event on PTY WS");
      const closed = JSON.parse((await client!.call(termHoldId, 1, { terminal: termId, force: true }))!);
      assert(closed.kind === "closed", JSON.stringify(closed));
      const endDeadline = Date.now() + 3000;
      while (!ptyWaiters.getGotEnded() && Date.now() < endDeadline) await sleep(20);
      assert(ptyWaiters.getGotEnded(), "did not receive ended event on PTY WS");
      ptyWaiters.tws.close();
      ptyWaiters = null;
    });

    await run("52. pi.vcs.review reflects real git repo stack, changed files & patches", async () => {
      const gitEnv: Record<string, string | undefined> = {
        PATH: process.env.PATH,
        HOME: fakeHome,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "E2E",
        GIT_AUTHOR_EMAIL: "e2e@local",
        GIT_COMMITTER_NAME: "E2E",
        GIT_COMMITTER_EMAIL: "e2e@local",
      };
      const g = (args: string[]) => {
        const r = spawnSync("git", ["-C", customWs, ...args], { env: gitEnv, encoding: "utf8" });
        assert(r.status === 0, `git ${args.join(" ")} failed: ${r.stderr}`);
      };
      g(["init", "-q", "-b", "main"]);
      g(["config", "user.email", "e2e@local"]);
      g(["config", "user.name", "E2E"]);
      g(["add", "hello.txt"]);
      g(["commit", "-q", "-m", "initial commit"]);
      writeFileSync(join(customWs, "hello.txt"), "modified orchard note\n");
      writeFileSync(join(customWs, "untracked.txt"), "brand new line\n");

      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      const at = { machine: "local", folder: customWs };
      const stack = JSON.parse((await client!.call(vcs.holdId, 9, { at }))!);
      assert(stack.kind === "repository" && stack.stack.branch === "main", JSON.stringify(stack));
      assert(stack.stack.revisions.some((r: { revision: string }) => r.revision === "working"), "missing working rev");
      const files = JSON.parse(
        (await client!.call(vcs.holdId, 2, { at, range: { from: "working", to: "working" } }))!,
      );
      const paths = files.files.map((f: { path: string }) => f.path);
      assert(paths.includes("hello.txt") && paths.includes("untracked.txt"), `missing git files: ${paths}`);
      const patchMod = JSON.parse(
        (await client!.call(vcs.holdId, 4, { at, range: { from: "working", to: "working" }, path: "hello.txt" }))!,
      );
      assert(patchMod.text.includes("+modified orchard note"), JSON.stringify(patchMod));
      const patchNew = JSON.parse(
        (await client!.call(vcs.holdId, 4, { at, range: { from: "working", to: "working" }, path: "untracked.txt" }))!,
      );
      assert(patchNew.text.includes("+brand new line"), JSON.stringify(patchNew));
    });

    await run("53. SQLite session search matches 'orchard' and filters non-matches", async () => {
      const search = await client!.hold("pi.search.sessions");
      const hit = JSON.parse((await client!.call(search.holdId, 0, { query: "ORCHARD" }))!) as Array<{ session: string; snippet: string }>;
      assert(hit.some((r) => r.session === sessionA), `expected sessionA in search: ${JSON.stringify(hit)}`);
      const miss = JSON.parse((await client!.call(search.holdId, 0, { query: "xyznonexistenttoken999" }))!) as unknown[];
      assert(miss.length === 0, `expected empty search: ${JSON.stringify(miss)}`);
      return `hits=${hit.length}`;
    });

    await run("54. pi.things.my-marks sets read-at mark on session", async () => {
      const marks = await client!.hold("pi.things.my-marks");
      await client!.call(marks.holdId, 0, { mark: "pi.sessions.read-at", row: sessionA, value: Date.now() });
    });

    await run("55. Rename, archive & unarchive session reflect in workspace, archived-list & locate", async () => {
      await client!.call(workspaceHoldA, 6, { name: "Session Alpha Renamed" });
      const projHold = await client!.hold("pi.things.workspace", { workspace: projectId });
      const archHold = await client!.hold("pi.things.archived-list", { workspace: "home" });
      await client!.call(projHold.holdId, 0, { workspace: sessionA, archived: true });
      await client!.waitForMember<{ rows: Array<{ workspace: string }> }>(
        archHold.holdId,
        0,
        (v) => v.rows.some((r) => r.workspace === sessionA),
      );
      const archPlace = await client!.hold("pi.things.archived-place", { workspace: sessionA });
      assert(JSON.parse(archPlace.members.get(0)!) === "Session Alpha Renamed", "archived name mismatch");
      await client!.call(projHold.holdId, 0, { workspace: sessionA, archived: false });
      await client!.waitForMember<{ rows: Array<{ workspace: string }> }>(
        archHold.holdId,
        0,
        (v) => !v.rows.some((r) => r.workspace === sessionA),
      );
      const loc = await client!.hold("pi.things.locate", { workspace: sessionA });
      assert(JSON.parse(loc.members.get(0)!).row.name === "Session Alpha Renamed", "renamed locate mismatch");
    });

    await run("56. Delete session removes it from locate & session search", async () => {
      const projHold = await client!.hold("pi.things.workspace", { workspace: projectId });
      await client!.call(projHold.holdId, 4, { workspace: sessionB });
      const locB = await client!.hold("pi.things.locate", { workspace: sessionB });
      assert(JSON.parse(locB.members.get(0)!).kind === "denied", "deleted session should be denied");
      const search = await client!.hold("pi.search.sessions");
      const hitBefore = JSON.parse((await client!.call(search.holdId, 0, { query: "Forked orchard question" }))!) as Array<{ session: string }>;
      assert(
        hitBefore.some((r) => r.session === forkedSession),
        `expected forked session ${forkedSession} in search BEFORE delete: ${JSON.stringify(hitBefore)}`,
      );
      await client!.call(projHold.holdId, 4, { workspace: forkedSession });
      const hit = JSON.parse((await client!.call(search.holdId, 0, { query: "Forked orchard question" }))!) as unknown[];
      assert(hit.length === 0, `deleted forked session still searchable: ${JSON.stringify(hit)}`);
    });

    await run("57. pi.onboarding.tracks ('Show me around') walks all 12 steps & finishes", async () => {
      const tour = await client!.hold("pi.onboarding.tracks");
      const steps = [
        "things", "provider", "machine", "defaults", "tools", "agents",
        "skills", "places", "session", "agent", "make", "anywhere",
      ];
      for (const step of steps) {
        await client!.call(tour.holdId, 2, { track: "coding", step });
        await client!.waitForMember<Array<{ track: string; step: string; finished: boolean }>>(
          tour.holdId,
          0,
          (v) => v.length === 1 && v[0].step === step && v[0].finished === false,
          5000,
          `tour step ${step}`,
        );
      }
      const wsId = JSON.parse((await client!.call(tour.holdId, 1, { track: "coding" }))!) as string;
      assert(wsId.startsWith("sess_"), `tour workspace ${wsId}`);
      await client!.call(tour.holdId, 0, { track: "coding" });
      const final = await client!.waitForMember<Array<{ track: string; step: string; finished: boolean; workspace: string }>>(
        tour.holdId,
        0,
        (v) => v.length === 1 && v[0].finished === true,
      );
      assert(final[0].step === "anywhere" && final[0].workspace === wsId, JSON.stringify(final));
      return `steps=${steps.length} ws=${wsId}`;
    });

    // Keep these holds across multiple updates. The next scenario kills the
    // daemon, so rebind by persisted IDs on the replacement connection.
    const documentKind = "pi.markdown-documents.document";
    const backupKind = "pi.backup.backup";
    const mcpTransport = { kind: "http", url: `http://127.0.0.1:${mcp.port}/mcp` };
    const backupRoot = join(tempRoot, "exports");
    mkdirSync(backupRoot);
    const folderChoice = { type: "folder", settings: { machine: "local", path: backupRoot } };
    const workspace = async (id: string) => (await client!.hold("pi.things.workspace", { workspace: id })).holdId;
    const makeThing = async (at: string, kind: string, name: string, input: unknown) =>
      JSON.parse((await client!.call(await workspace(at), 1, { kind, name, input }))!).thing as string;
    const holdThing = async (kind: ContractName, thing: string) => (await client!.hold(kind, { thing })).holdId;
    let doc = "", server = "", instructions = "", device = "", snapshot = "";
    let docHold = 0, peerDoc = 0, backup = 0, serverHold = 0;
    await run("Documents: make and list a project document", async () => {
      doc = await makeThing(projectId, documentKind, "Plan", { markdown: "# Orchard" });
      const list = await client!.hold("pi.things.things-list", { workspace: projectId, kind: documentKind, from: "here" });
      const rows = JSON.parse(list.members.get(0)!).rows;
      assert(rows.length === 1 && rows[0].thing === doc && rows[0].name === "Plan", JSON.stringify(rows));
    });
    await run("Documents: readText and textOpen return the same initial text", async () => {
      docHold = await holdThing(documentKind, doc);
      const read = JSON.parse((await client!.call(docHold, 1, {}))!);
      const opened = JSON.parse((await client!.call(docHold, 2, {}))!);
      assert(read.markdown === "# Orchard" && opened.snapshot.text === read.markdown, JSON.stringify(opened));
    });
    await run("Documents: another owner connection observes writeText", async () => {
      client2 = await ChordWsClient.connect(daemon!.port, ownerToken);
      await client2.hello();
      peerDoc = (await client2.hold(documentKind, { thing: doc })).holdId;
      await client!.call(docHold, 3, { markdown: "red green red" });
      await client2.waitForMember<{first: number}>(peerDoc, 1, v => v.first === 2);
      assert(JSON.parse((await client2.call(peerDoc, 1, {}))!).markdown === "red green red", "peer saw stale text");
    });
    await run("Documents: ambiguous second edit rolls back the whole batch", async () => {
      await client!.callExpectError(docHold, 0, { edits: [{ old: "green", new: "blue" }, { old: "red", new: "orange" }] });
      assert(JSON.parse((await client!.call(docHold, 1, {}))!).markdown === "red green red", "partial document edit");
    });
    await run("Documents: ordered edits apply to the preceding result", async () => {
      await client!.call(docHold, 0, { edits: [{ old: "green", new: "blue" }, { old: "blue red", new: "pear 🍐" }] });
      assert(JSON.parse((await client!.call(docHold, 1, {}))!).markdown === "red pear 🍐", "ordered edit mismatch");
    });
    await run("Document snapshot maps the current revision to UTF-16 identifiers", async () => {
      const { snapshot, client: writer, taken } = JSON.parse((await client!.call(docHold, 2, {}))!);
      assert(writer === 1 && taken === 0 && snapshot.lineage === doc + "-3", JSON.stringify(snapshot));
      assert(snapshot.ids.bunchIds.join() === "0.0" && snapshot.ids.signedCounts.join() === String("red pear 🍐".length), "wrong text identifiers");
    });
    await run("Documents: reject a rename from the wrong workspace", async () => {
      await client!.callExpectError(await workspace("home"), 5, { thing: doc, name: "Wrong" });
      assert(client!.getMember(docHold, 0) === "Plan", "cross-workspace rename");
    });
    await run("Documents: rename updates an existing peer hold", async () => {
      await client!.call(await workspace(projectId), 5, { thing: doc, name: "Orchard plan" });
      await client2!.waitForMember(peerDoc, 0, value => value === "Orchard plan");
      client2!.close();
      client2 = null;
    });
    await run("MCP: make a project HTTP server and discover the real schema", async () => {
      server = await makeThing(projectId, "pi.mcp.server", "orchard", { transport: mcpTransport });
      serverHold = await holdThing("pi.mcp.server", server);
      assert(client!.getMember<any>(serverHold, 7).kind === "connected", "HTTP server not connected");
      assert(client!.getMember<any>(serverHold, 8)[0].name === "harvest", "missing HTTP tool");
      assert(client!.getMember<any>(serverHold, 1).harvest.properties.fruit.type === "string", "schema lost");
    });
    await run("MCP: invalid transport leaves the old server reachable", async () => {
      await client!.callExpectError(serverHold, 3, { transport: { kind: "http", url: "file:///bad" } });
      const reply = await client!.call(serverHold, 0, { tool: "harvest", arguments: { fruit: "peach" } });
      assert(reply?.includes("picked peach"), String(reply));
    });
    await run("MCP: alias and reconnect refresh the tool catalog", async () => {
      const before = mcpLists;
      await client!.call(serverHold, 2, { alias: "garden" });
      await client!.call(serverHold, 1);
      await client!.waitForMember(serverHold, 0, alias => alias === "garden");
      assert(mcpLists > before, "reconnect did not list tools");
    });
    await run("Prompt: make and edit inherited project instructions", async () => {
      instructions = await makeThing(projectId, "pi.prompt.instructions", "Style", { text: "Old style" });
      const h = await holdThing("pi.prompt.instructions", instructions);
      await client!.call(h, 0, { text: "Use orchard-style-72." });
      await client!.waitForMember(h, 1, value => value === "Use orchard-style-72.");
    });
    await run("Backup: check new-Pi eligibility against live sessions", async () => {
      backup = await holdThing(backupKind, backupKind);
      assert(await client!.call(backup, 2, {}) === "false", "nonempty Pi reported as new");
      assert(client!.getMember<any>(backup, 3).kind === "idle", "unexpected restore in progress");
    });
    await run("Backup: refuse missing target, data directory and disabled exports", async () => {
      await client!.callExpectError(backup, 5, { type: "folder", settings: { machine: "local", path: dataDir } });
      await client!.callExpectError(backup, 5, { type: "folder", settings: { machine: "local", path: join(tempRoot, "missing") } });
      await client!.callExpectError(backup, 6, {});
    });
    await run("Backup: choose folder and enable WAL export", async () => {
      await client!.call(backup, 5, folderChoice);
      await client!.waitForMember<any>(backup, 5, v => v?.settings.path === backupRoot);
      await client!.call(backup, 4, true);
      await client!.waitForMember(backup, 1, enabled => enabled === true);
    });
    await run("Backup: create a snapshot and verify SQLite integrity and document contents", async () => {
      const result = JSON.parse((await client!.call(backup, 6, {}))!);
      device = result.device;
      snapshot = result.path;
      assert(snapshot.startsWith(backupRoot + "/") && result.sessions > 0, JSON.stringify(result));
      assert((statSync(snapshot).mode & 0o777) === 0o600, "snapshot permissions");
      const db = new Database(snapshot, { readonly: true });
      try {
        assert(db.query("PRAGMA integrity_check").values()[0][0] === "ok", "corrupt export");
        assert(db.query("SELECT markdown FROM roam_agent_docs WHERE doc_id=?").values(doc)[0][0] === "red pear 🍐", "missing WAL write");
      } finally {
        db.close();
      }
      await client!.waitForMember<any>(backup, 4, status => status?.kind === "synced");
    });
    await run("Backup: discover the exported device and live session count", async () => {
      const backups = JSON.parse((await client!.call(backup, 0, folderChoice))!);
      assert(backups.length === 1 && backups[0].device === device && backups[0].sessions > 0, JSON.stringify(backups));
    });
    await run("Backup: refuse restore over an existing Pi and preserve its data", async () => {
      const reason = await client!.callExpectError(backup, 3, { target: folderChoice, device });
      assert(reason.includes("isn't new") && !existsSync(join(dataDir, "staged", ".complete")), reason);
      assert(JSON.parse((await client!.call(docHold, 1, {}))!).markdown === "red pear 🍐", "restore changed live store");
    });

    await run("58. Multi-client reactive sync, session holds, security edges & SIGKILL crash recovery", async () => {
      // Secondary holds
      await client!.hold("pi.sessions.start", { session: sessionA });
      await client!.hold("pi.sessions.session-spend", { session: sessionA });
      await client!.hold("pi.sessions.recent-folders", { workspace: "home" });
      await client!.hold("pi.prompt.skills", { thing: "pi.prompt.skills" });
      await client!.hold("pi.prompt.agents-files", { thing: "pi.prompt.agents-files" });
      await client!.hold("pi.providers.model-provider", { thing: "openai" });
      await client!.hold("pi.providers.model-provider-models", { thing: "openai" });

      // VCS path traversal rejected
      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      await client!.callExpectError(vcs.holdId, 4, {
        at: { machine: "local", folder: customWs },
        range: { from: "working", to: "working" },
        path: "../../etc/passwd",
      });

      // Multi-client reactive sync: second WS client sees rename live
      client2 = await ChordWsClient.connect(daemon!.port, ownerToken);
      await client2.hello();
      const ws2 = await client2.hold("pi.things.workspace", { workspace: sessionA });
      await client!.call(workspaceHoldA, 6, { name: "Synced Rename" });
      await client2.waitForMember<{ name: string }>(ws2.holdId, 2, (m) => m.name === "Synced Rename");
      client2.close();
      client2 = null;

      // Spawn a PTY, SIGKILL daemon, restart, verify stale PTY marked ended
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "crash-pty",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      await client!.waitForMember<{ rows: Array<{ terminal: string; run: { kind: string } }> }>(
        th.holdId,
        1,
        (v) => v.rows.some((r) => r.terminal === made.terminal && r.run.kind === "running"),
        5000,
        "crash-pty running before SIGKILL",
      );
      client!.close();
      client = null;
      daemon!.proc.kill("SIGKILL");
      await waitForExit(daemon!.proc, 4000);
      daemon = null;

      const pending = new Database(join(dataDir, "server", "store.sqlite"));
      try {
        pending.run("INSERT INTO pi_secrets_records VALUES ('pi.secrets','pending-test','fixture',0),('pi.secrets','kept-test','fixture',1)");
      } finally { pending.close(); }

      daemon = await startDaemonWithReadyFd(
        bin,
        ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
        baseEnv,
      );
      client = await ChordWsClient.connect(daemon.port, ownerToken);
      await client.hello();
      const thAfter = await client.hold("pi.terminals.terminals", { session: sessionA });
      const rows = JSON.parse(thAfter.members.get(1)!) as { rows: Array<{ terminal: string; run: { kind: string } }> };
      const crashRow = rows.rows.find((r) => r.terminal === made.terminal);
      assert(
        crashRow !== undefined && crashRow.run.kind === "ended",
        `expected same PTY ${made.terminal} to exist and transition to ended after SIGKILL recovery, got: ${JSON.stringify(crashRow)} (all=${JSON.stringify(rows.rows)})`,
      );
      const chAfter = await client.hold("pi.sessions.agent-conversation", { session: sessionA, conversation: "1" });
      assert(chAfter.members.get(1)!.includes("loopback orchard SSE"), "transcript lost after SIGKILL recovery");
    });

    await run("Secrets recovery clears unfinished reservations and keeps committed records", async () => {
      const db = new Database(join(dataDir, "server", "store.sqlite"));
      try {
        const rows = db.query("SELECT token FROM pi_secrets_records WHERE owner='pi.secrets' AND thing='fixture'").all();
        assert(JSON.stringify(rows) === '[{"token":"kept-test"}]', JSON.stringify(rows));
        db.run("DELETE FROM pi_secrets_records WHERE owner='pi.secrets' AND thing='fixture'");
      } finally { db.close(); }
    });

    const location = { workspace: projectId, machine: "local", folder: customWs };
    await run("Environments: local machine and device agree after restart", async () => {
      const machines = await client!.hold("pi.environments.machines", { workspace: projectId });
      const local = await holdThing("pi.environments.this-device", "local");
      const row = JSON.parse(machines.members.get(0)!).rows[0];
      assert(row.machine === "local" && row.agentsWork && row.name === client!.getMember(local, 0) &&
        row.status === "ready" && row.status === client!.getMember(local, 1), JSON.stringify(row));
      const rejected = await client!.holdRaw("pi.environments.this-device", 1, CONTRACTS["pi.environments.this-device"].fp, { thing: "other" });
      assert(rejected.frame.kind === "failed", "wrong machine bound");
    });
    await run("Documents: WAL retains title and content across SIGKILL", async () => {
      docHold = await holdThing(documentKind, doc);
      assert(client!.getMember(docHold, 0) === "Orchard plan", "lost document title");
      assert(JSON.parse((await client!.call(docHold, 1, {}))!).markdown === "red pear 🍐", "lost document text");
    });
    await run("Documents: remove invalidates calls, new holds and list rows", async () => {
      const list = await client!.hold("pi.things.things-list", { workspace: projectId, kind: documentKind, from: "here" });
      await client!.call(await workspace(projectId), 3, { thing: doc });
      await client!.waitForMember<{ rows: unknown[] }>(list.holdId, 0, v => !v.rows.length);
      await client!.callExpectError(docHold, 3, { markdown: "resurrect" });
      const rejected = await client!.holdRaw(documentKind, 1, CONTRACTS[documentKind].fp, { thing: doc });
      assert(rejected.frame.kind === "failed", "removed document still binds");
    });
    await run("Backup: target and last successful export persist across restart", async () => {
      backup = await holdThing(backupKind, backupKind);
      assert(client!.getMember<any>(backup, 5).settings.path === backupRoot, "target lost");
      assert(client!.getMember<any>(backup, 4).kind === "synced" && existsSync(snapshot), "snapshot lost");
    });
    await run("Backup: fresh Pi validates snapshot before requiring supervised restore", async () => {
      const dir = join(tempRoot, "restore");
      mkdirSync(dir);
      const fresh = await startDaemonWithReadyFd(bin, ["--dir", dir, "--home", fakeHome, "--port", "0"], baseEnv);
      try {
        const minted = JSON.parse(await unixExchange(join(dir, "server.sock"), { kind: "owner-link" }));
        const login = await fetch(`http://127.0.0.1:${fresh.port}/_pi-roam/sign-in/owner/`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: minted.token }),
        });
        const peer = await ChordWsClient.connect(fresh.port, ((await login.json()) as { token: string }).token);
        try {
          await peer.hello();
          const h = (await peer.hold(backupKind, { thing: backupKind })).holdId;
          assert(await peer.call(h, 2, {}) === "true", "fresh Pi reported sessions");
          const missing = await peer.callExpectError(h, 3, { target: folderChoice, device: "absent" });
          assert(missing.includes("no backup"), missing);
          const checked = await peer.callExpectError(h, 3, { target: folderChoice, device });
          assert(checked.includes("supervisor"), checked);
          assert(!existsSync(join(dir, "staged", ".complete")), "unexpected staged changes");
        } finally {
          peer.close();
        }
      } finally {
        runCli(bin, ["stop", "--dir", dir], baseEnv, 4000);
        await waitForExit(fresh.proc, 3000);
      }
    });

    await run("Backup: pause and clear target, leaving previous exports intact", async () => {
      await client!.call(backup, 4, false);
      await client!.waitForMember<any>(backup, 4, v => v.reason === "off");
      await client!.call(backup, 5, null);
      await client!.waitForMember(backup, 5, v => v === null);
      assert(existsSync(snapshot), "clearing target deleted export");
    });
    await run("Prompt: discover project AGENTS.md from a machine location", async () => {
      writeFileSync(join(customWs, "AGENTS.md"), "Respect orchard-rule-43.\n");
      const h = await client!.hold("pi.prompt.agents-files-list", location);
      const looked = JSON.parse(h.members.get(0)!);
      assert(looked.kind === "found" && looked.files.some((f: { path: string }) => f.path === join(customWs, "AGENTS.md")), JSON.stringify(looked));
    });
    await run("Prompt: discover a project skill with its frontmatter", async () => {
      const dir = join(customWs, ".pi", "skills", "orchard-guide");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), "---\nname: orchard-guide\ndescription: Sort orchard boxes 846\n---\nCount pears.\n");
      const h = await client!.hold("pi.prompt.skills-list", location);
      const looked = JSON.parse(h.members.get(0)!);
      assert(looked.skills[0].name === "orchard-guide" && looked.skills[0].source === "project", JSON.stringify(looked));
    });
    await run("Prompt: discover a slash template and argument hint", async () => {
      const dir = join(customWs, ".pi", "prompts");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "crate.md"), "---\ndescription: Pack fruit\nargument-hint: fruit\n---\nPlease pack $1 in crate 522.\n");
      const h = await client!.hold("pi.prompt.templates-list", location);
      const looked = JSON.parse(h.members.get(0)!);
      assert(looked.templates[0].name === "crate" && looked.templates[0].argumentHint === "fruit", JSON.stringify(looked));
    });
    await run("MCP: server identity and edited alias survive SIGKILL", async () => {
      serverHold = await holdThing("pi.mcp.server", server);
      assert(client!.getMember(serverHold, 0) === "garden" && client!.getMember<any>(serverHold, 9).url === mcpTransport.url, "MCP settings lost");
    });

    const pluginTurn = async (prompt: string, answer: string, tool?: MockToolCall) => {
      const agent = await client!.hold("pi.sessions.agent", { session: sessionA, thing: await findAgentThing(client!, sessionA) });
      const conv = await client!.hold("pi.sessions.agent-conversation", { session: sessionA, conversation: "1" });
      await waitIdle(agent.holdId);
      const start = llm.requests.length;
      if (tool) llm.enqueue({ toolCalls: [tool] });
      llm.enqueue({ text: answer });
      await client!.call(conv.holdId, 2, { parts: [prompt], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(conv.holdId, 1, v => JSON.stringify(v.entries).includes(answer), 15000, answer);
      await waitIdle(agent.holdId);
      client!.release(agent.holdId);
      client!.release(conv.holdId);
      const first = llm.requests[start];
      return {
        first, last: llm.requests.at(-1)!,
        system: JSON.stringify(first.messages.filter(m => m.role === "system" || m.role === "developer")),
        tools: JSON.stringify(first.body.tools),
      };
    };
    await run("Prompt: live provider receives instructions, AGENTS.md, skill and expanded template", async () => {
      const { first, system } = await pluginTurn("/crate pears", "Packed pears.");
      for (const marker of ["orchard-style-72", "orchard-rule-43", "orchard-guide", "Sort orchard boxes 846"]) {
        assert(system.includes(marker), `missing ${marker} in model system message`);
      }
      assert(JSON.stringify(first.messages.at(-1)).includes("Please pack pears in crate 522."), JSON.stringify(first.messages.at(-1)));
    });
    await run("Prompt: disabling project sources changes the next LLM request", async () => {
      const agents = await holdThing("pi.prompt.agents-files", "pi.prompt.agents-files");
      const skills = await holdThing("pi.prompt.skills", "pi.prompt.skills");
      const templates = await holdThing("pi.prompt.templates", "pi.prompt.templates");
      await client!.call(agents, 0, { workingFolder: false });
      await client!.call(skills, 0, { project: false });
      await client!.call(templates, 0, { project: false });
      try {
        const { first, system } = await pluginTurn("/crate kiwi", "Sources off.");
        assert(!system.includes("orchard-rule-43") && !system.includes("orchard-guide"), "disabled sources leaked");
        assert(JSON.stringify(first.messages.at(-1)).includes("/crate kiwi"), "disabled template still expanded");
      } finally {
        await client!.call(agents, 0, { workingFolder: true });
        await client!.call(skills, 0, { project: true });
        await client!.call(templates, 0, { project: true });
      }
    });
    await run("MCP: live model selects the HTTP tool and receives its real result", async () => {
      const { tools, last } = await pluginTurn("Pick an apple", "Harvest confirmed.", {
        id: "call_harvest_1", name: "mcp__garden__harvest", args: { fruit: "apple" },
      });
      assert(tools.includes("mcp__garden__harvest") && mcpCalls.includes("apple"), "MCP request never reached HTTP server");
      assert(last.messages.some(m => m.role === "tool" && m.tool_call_id === "call_harvest_1" &&
        JSON.stringify(m.content).includes("picked apple")), "missing HTTP MCP tool response");
    });
    await run("MCP: change transport to a live stdio child", async () => {
      const script = join(tempRoot, "orchard.mjs");
      writeFileSync(script, `
        import { createInterface } from "node:readline";
        for await (const line of createInterface({ input: process.stdin })) {
          const { id, method, params } = JSON.parse(line);
          if (id == null) continue;
          const result = method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "barn", version: "1" } }
            : method === "tools/list"
              ? { tools: [{ name: "weigh", description: "Weigh a crate", inputSchema: { type: "object" } }] }
              : { content: [{ type: "text", text: params.name + " crate " + params.arguments.crate + " via stdio " + process.cwd() }] };
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }`);
      await client!.call(serverHold, 3, { transport: { kind: "stdio", command: process.execPath, args: [script], folder: customWs } });
      await client!.waitForMember<any[]>(serverHold, 8, tools => tools[0]?.name === "weigh");
    });
    await run("MCP: live chat calls the new stdio tool without the former HTTP tool", async () => {
      const { tools, last } = await pluginTurn("Weigh our crate", "Scale confirmed.", {
        id: "call_weigh_1", name: "mcp__garden__weigh", args: { crate: 75 },
      });
      assert(tools.includes("mcp__garden__weigh") && !tools.includes("mcp__garden__harvest"), "stale MCP tools");
      assert(last.messages.some(m => m.role === "tool" && JSON.stringify(m.content).includes("weigh crate 75 via stdio " + customWs)), "missing stdio result");
    });
    await run("MCP: remove server and instructions, then verify the next live turn", async () => {
      const project = await workspace(projectId);
      await client!.call(project, 3, { thing: server });
      await client!.call(project, 3, { thing: instructions });
      await client!.callExpectError(serverHold, 1);
      const { tools, system } = await pluginTurn("List active tools", "Settings removed.");
      assert(!tools.includes("mcp__garden") && !system.includes("orchard-style-72"), "removed thing still applied");
    });
    await run("MCP: a home server is inherited and uses its name until an alias is set", async () => {
      const shared = await makeThing("home", "pi.mcp.server", "shared", { transport: mcpTransport });
      try {
        const { tools } = await pluginTurn("List inherited servers", "Inherited server checked.");
        assert(tools.includes("mcp__shared__harvest"), "home MCP server missing");
      } finally {
        await client!.call(await workspace("home"), 3, { thing: shared });
      }
    });
    await run("MCP: global file enables only selected tools and project config starts off", async () => {
      const global = join(fakeHome, ".config", "pi");
      mkdirSync(global, { recursive: true });
      const entry = { url: mcpTransport.url };
      writeFileSync(join(global, "mcp.json"), JSON.stringify({ mcpServers: { global: entry, off: { ...entry, enabled: false } } }));
      writeFileSync(join(customWs, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { global: { enabled: false }, fruit: entry } }));
      const { tools } = await pluginTurn("Check file servers", "Global MCP checked.");
      assert(tools.includes("mcp__global__harvest") && !tools.includes("mcp__off") && !tools.includes("mcp__fruit"), "unexpected machine servers");
    });
    await run("MCP: opt into project file and honor its override on the live model request", async () => {
      const files = await holdThing("pi.mcp.files", "pi.mcp.files");
      await client!.call(files, 0, { projectFile: true });
      await client!.waitForMember(files, 3, value => value === true);
      try {
        const { tools } = await pluginTurn("Check overrides", "Project MCP checked.");
        assert(tools.includes("mcp__fruit__harvest") && !tools.includes("mcp__global"), "project override not applied");
      } finally {
        await client!.call(files, 0, { projectFile: false });
        rmSync(join(fakeHome, ".config", "pi", "mcp.json"), { force: true });
        rmSync(join(customWs, ".pi", "mcp.json"), { force: true });
      }
    });

    await run("59. Chat turn executes against custom compatible loopback provider", async () => {
      const auth = await client!.hold("pi.auth.credential-sign-in");
      const attemptId = JSON.parse((await client!.call(auth.holdId, 2, { flow: "pi.providers.compatible", method: "api_key" }))!);
      const active = await client!.waitForMember<{ attempt: string; prompt: { prompt: string } }>(
        auth.holdId,
        0,
        (v) => v?.attempt === attemptId && Boolean(v?.prompt?.prompt),
      );
      await client!.call(auth.holdId, 0, { prompt: active.prompt.prompt, value: "compat-live-key" });
      await client!.waitForMember<{ status: string }>(auth.holdId, 0, (v) => v?.status === "done");
      const homeH = (await client!.hold("pi.things.workspace", { workspace: "home" })).holdId;
      const created = JSON.parse(
        (await client!.call(homeH, 1, {
          kind: "pi.providers.compatible",
          name: "Compat Chat",
          input: {
            attempt: attemptId,
            connection: { baseUrl: llm.baseUrl, api: "openai-completions" },
          },
        }))!,
      ) as { thing: string };
      const projH = (await client!.hold("pi.things.workspace", { workspace: projectId })).holdId;
      const madeSess = JSON.parse(
        (await client!.call(projH, 2, {
          kind: "pi.sessions.session",
          name: "Compat Session",
          input: {
            model: { provider: created.thing, model: "local", thinking: "off" },
            location: { kind: "folder", location: { machine: "local", folder: customWs } },
          },
        }))!,
      ) as { workspace: string };
      const ch = await client!.hold("pi.sessions.agent-conversation", { session: madeSess.workspace, conversation: "1" });
      const reqBefore = llm.requests.length;
      llm.enqueue({ text: "Hello from compatible loopback provider!" });
      await client!.call(ch.holdId, 2, { parts: ["Hi compat"], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(
        ch.holdId,
        1,
        (v) => JSON.stringify(v).includes("Hello from compatible loopback provider!"),
        12000,
        "compat reply",
      );
      assert(llm.requests[reqBefore]?.auth === "Bearer compat-live-key", `bad compat auth: ${llm.requests[reqBefore]?.auth}`);
      await client!.call(homeH, 3, { thing: created.thing });
    });

    await run("60. Fork from later entry copies prior history & rejects messages after fork", async () => {
      const turnsHold = await client!.hold("marrow.labs.turns");
      const prompts = JSON.parse(turnsHold.members.get(0)!) as Array<{ entry: number; session: string; text: string }>;
      const sessionAPrompts = prompts.filter((p) => p.session === sessionA).sort((a, b) => a.entry - b.entry);
      assert(sessionAPrompts.length >= 2, `need >=2 prompts on sessionA, got ${sessionAPrompts.length}`);
      const second = sessionAPrompts[1];
      llm.enqueue({ text: "Deep fork answer." });
      const res = await client!.call(turnsHold.holdId, 0, {
        session: sessionA,
        entry: second.entry,
        text: "Second-entry fork prompt",
      });
      const deepFork = JSON.parse(res!) as string;
      const fc = await client!.hold("pi.sessions.agent-conversation", { session: deepFork, conversation: "1" });
      const state = await client!.waitForMember<{ entries: unknown[] }>(
        fc.holdId,
        1,
        (v) => JSON.stringify(v).includes("Deep fork answer."),
        12000,
        "deep fork reply",
      );
      const raw = JSON.stringify(state);
      assert(raw.includes("loopback orchard SSE"), `deep fork missing prior turn: ${raw.slice(0, 300)}`);
      assert(!raw.includes("Post-abort ping"), "deep fork leaked later turn");
      const projH = (await client!.hold("pi.things.workspace", { workspace: projectId })).holdId;
      await client!.call(projH, 4, { workspace: deepFork });
      return `copiedEntries=${state.entries.length}`;
    });

    await run("61. Disabling bash removes it from live LLM tool list", async () => {
      const tools = await client!.hold("pi.tools.coding", { thing: "pi.tools.coding" });
      await client!.call(tools.holdId, 0, { tool: "bash", on: false });
      await client!.waitForMember<string[]>(tools.holdId, 0, (v) => v.includes("bash"));
      const reqBefore = llm.requests.length;
      llm.enqueue({ text: "No bash available." });
      const ch = await client!.hold("pi.sessions.agent-conversation", { session: sessionA, conversation: "1" });
      await client!.call(ch.holdId, 2, { parts: ["Check tools without bash"], to: "agent" });
      await client!.waitForMember<{ entries: unknown[] }>(
        ch.holdId,
        1,
        (v) => JSON.stringify(v).includes("No bash available."),
        12000,
        "no-bash reply",
      );
      const sentTools = (llm.requests[reqBefore]?.body?.tools ?? []) as Array<{ function?: { name?: string }; name?: string }>;
      const toolNames = sentTools.map((t) => t.function?.name ?? t.name ?? "");
      assert(!toolNames.includes("bash"), `disabled bash was still sent to LLM: ${JSON.stringify(toolNames)}`);
      assert(toolNames.includes("read") && toolNames.includes("write") && toolNames.includes("edit"), `expected read/write/edit: ${JSON.stringify(toolNames)}`);
      await client!.call(tools.holdId, 0, { tool: "bash", on: true });
      await client!.waitForMember<string[]>(tools.holdId, 0, (v) => !v.includes("bash"));
      return `tools=${toolNames.join(",")}`;
    });

    await run("62. Archived session blocks chat send; busy session blocks delete", async () => {
      const projH = (await client!.hold("pi.things.workspace", { workspace: projectId })).holdId;
      const made = JSON.parse(
        (await client!.call(projH, 2, {
          kind: "pi.sessions.session",
          name: "Guard Test",
          input: { model: { provider: "openai", model: "gpt-4o-mini", thinking: "off" } },
        }))!,
      ) as { workspace: string };
      const ch = await client!.hold("pi.sessions.agent-conversation", { session: made.workspace, conversation: "1" });
      await client!.call(projH, 0, { workspace: made.workspace, archived: true });
      await client!.callExpectError(ch.holdId, 2, { parts: ["Should fail archived"], to: "agent" });
      await client!.call(projH, 0, { workspace: made.workspace, archived: false });

      llm.enqueue({ slowChunks: 60, slowDelayMs: 120 });
      await client!.call(ch.holdId, 2, { parts: ["Hold busy for delete guard"], to: "agent" });
      const agHold = await client!.hold("pi.sessions.agent", {
        session: made.workspace,
        thing: await findAgentThing(client!, made.workspace),
      });
      await client!.waitForMember<{ rows: Array<{ run: { kind: string } }> }>(
        agHold.holdId,
        1,
        (v) => v.rows[0]?.run?.kind === "busy",
        5000,
        "busy before delete guard",
      );
      // Wait for the provider to consume this mock response before cancelling.
      await client!.waitForMember<ChatView>(ch.holdId, 1, v => JSON.stringify(v.docs["pi.live"] ?? {}).includes("chunk-0"), 8000, "delete guard stream");
      await client!.callExpectError(projH, 4, { workspace: made.workspace });
      await client!.call(ch.holdId, 0, {});
      await client!.waitForMember<{ rows: Array<{ run: { kind: string } }> }>(
        agHold.holdId,
        1,
        (v) => v.rows[0]?.run?.kind !== "busy",
        8000,
        "idle after abort",
      );
      await client!.call(projH, 4, { workspace: made.workspace });
    });

    await run("63. Zero-cookie enforcement rejects valid token passed in Cookie header", async () => {
      const r = await rawHttpGet(daemon!.port, "/_pi-roam/signed-in", {
        Cookie: `pi.sign-in=${ownerToken}; token=${ownerToken}`,
      });
      assert(r.status === 401, `expected 401 for Cookie auth, got ${r.status}`);
    });

    await run("64. HTTP threads federation launch/list/read & cancel", async () => {
      const launch = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/threads/launch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "E2E Thread", prompt: "say hi", model: "gpt-4o-mini" }),
      });
      if (launch.status !== 200) {
        throw new Error(`thread launch ${launch.status}: ${await launch.text()}`);
      }
      const lj = (await launch.json()) as { thread_id?: string; threadId?: string; id?: string };
      const tid = lj.thread_id ?? lj.threadId ?? lj.id ?? "";
      assert(tid.length > 0, `missing thread id: ${JSON.stringify(lj)}`);
      const list = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/threads/list`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: "{}",
      });
      assert(list.status === 200, `thread list ${list.status}`);
      assert((await list.text()).includes(tid), "launched thread missing in list");
      const read = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/threads/read`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ thread_id: tid }),
      });
      assert(read.status === 200, `thread read ${read.status}`);
      const readJson = (await read.json()) as {
        thread?: { id?: { raw?: string }; title?: string };
        messages?: unknown[];
      };
      assert(
        readJson.thread?.id?.raw === tid,
        `thread read thread.id.raw mismatch (expected ${tid}): ${JSON.stringify(readJson)}`,
      );
      assert(
        readJson.thread?.title === "E2E Thread",
        `thread read thread.title mismatch: ${JSON.stringify(readJson.thread)}`,
      );
      assert(Array.isArray(readJson.messages), `thread read missing messages array: ${JSON.stringify(readJson)}`);
      const cancel = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/threads/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ thread_id: tid }),
      });
      assert(cancel.status === 200, `thread cancel ${cancel.status}`);
      const cancelJson = (await cancel.json()) as {
        root_task_id?: string;
        cancelled_task_ids?: unknown[];
        cancelled_thread_ids?: string[];
      };
      assert(
        cancelJson.root_task_id === tid,
        `thread cancel root_task_id mismatch (expected ${tid}): ${JSON.stringify(cancelJson)}`,
      );
      assert(
        Array.isArray(cancelJson.cancelled_thread_ids) && cancelJson.cancelled_thread_ids.includes(tid),
        `thread cancel cancelled_thread_ids missing ${tid}: ${JSON.stringify(cancelJson)}`,
      );
      return `thread=${tid} messages=${readJson.messages.length} cancelled=${cancelJson.cancelled_thread_ids.length}`;
    });

    await run("65. nameFromFirstMessage auto-renames session from first prompt", async () => {
      const projH = (await client!.hold("pi.things.workspace", { workspace: projectId })).holdId;
      const made = JSON.parse(
        (await client!.call(projH, 2, {
          kind: "pi.sessions.session",
          name: "New session",
          input: {
            model: { provider: "openai", model: "gpt-4o-mini", thinking: "off" },
            nameFromFirstMessage: true,
          },
        }))!,
      ) as { workspace: string };
      const ch = await client!.hold("pi.sessions.agent-conversation", { session: made.workspace, conversation: "1" });
      const ws = await client!.hold("pi.things.workspace", { workspace: made.workspace });
      llm.enqueue({ text: "Auto-named ok." });
      await client!.call(ch.holdId, 2, { parts: ["Refactor billing retry loop"], to: "agent" });
      await client!.waitForMember<{ name: string }>(
        ws.holdId,
        2,
        (m) => m.name.includes("Refactor billing retry loop"),
        8000,
        "auto-renamed session",
      );
      await client!.waitForMember<{ entries: unknown[] }>(
        ch.holdId,
        1,
        (v) => JSON.stringify(v).includes("Auto-named ok."),
        8000,
        "auto-name reply",
      );
      await client!.call(projH, 4, { workspace: made.workspace });
    });

    await run("66. ribod migrate --dry-run refuses v4 schema and --detach lifecycle works", async () => {
      const mig = runCli(bin, ["migrate", "--dir", dataDir, "--dry-run"], baseEnv);
      assert(mig.status !== 0 && mig.stderr.includes("schema version 4"), `unexpected migrate result: status=${mig.status} stderr=${mig.stderr}`);
      const detDir = join(tempRoot, "detach");
      mkdirSync(detDir, { recursive: true });
      try {
        const start = runCli(bin, ["start", "--dir", detDir, "--home", fakeHome, "--port", "0", "--detach"], baseEnv);
        assert(start.status === 0, `detach start exit ${start.status}: ${start.stderr}`);
        const st = runCli(bin, ["status", "--dir", detDir], baseEnv);
        assert(st.status === 0 && st.stdout.includes('"kind":"running"'), `detach status: ${st.stdout} ${st.stderr}`);
        const stop = runCli(bin, ["stop", "--dir", detDir], baseEnv);
        assert(stop.status === 0, `detach stop exit ${stop.status}: ${stop.stderr}`);
      } finally {
        runCli(bin, ["stop", "--dir", detDir], baseEnv);
      }
    });

    await run("67. Loopback OAuth PKCE flow rejects wrong state & completes valid exchange", async () => {
      const pkceDir = join(tempRoot, "pkce-data");
      mkdirSync(pkceDir, { recursive: true });
      const pkceEnv: Record<string, string | undefined> = { ...baseEnv };
      delete pkceEnv.PI_BASE_URL;
      delete pkceEnv.PI_API_KEY;
      const pd = await startDaemonWithReadyFd(
        bin,
        ["--dir", pkceDir, "--home", fakeHome, "--port", "0"],
        pkceEnv,
      );
      try {
        const minted = JSON.parse(await unixExchange(join(pkceDir, "server.sock"), { kind: "owner-link" }));
        const r = await fetch(`http://127.0.0.1:${pd.port}/_pi-roam/sign-in/owner/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: minted.token }),
        });
        const tok = ((await r.json()) as { token: string }).token;
        const pc = await ChordWsClient.connect(pd.port, tok);
        try {
          await pc.hello();
          const auth = await pc.hold("pi.auth.credential-sign-in");
          const attemptId = JSON.parse(
            (await pc.call(auth.holdId, 2, { flow: "pi.providers.openai", method: "oauth" }))!,
          ) as string;
          const active = await pc.waitForMember<{
            attempt: string;
            notices: Array<{ type: string; url?: string }>;
            prompt: { prompt: string; returnTo: string };
          }>(auth.holdId, 0, (v) => v?.attempt === attemptId && v?.notices?.some((n) => n.type === "auth_url"));
          const authUrl = new URL(active.notices[0].url!);
          const state = authUrl.searchParams.get("state")!;
          const codeChallenge = authUrl.searchParams.get("code_challenge");
          const codeChallengeMethod = authUrl.searchParams.get("code_challenge_method");
          deepEqual(authUrl.origin + authUrl.pathname, chatGptAuthorizeUrl);
          deepEqual(authUrl.searchParams.get("client_id"), "dynamic_agent_client");
          assert(codeChallenge && codeChallenge.length > 10, `missing PKCE code_challenge: ${authUrl.toString()}`);
          assert(codeChallengeMethod === "S256", `expected code_challenge_method=S256, got ${codeChallengeMethod}`);
          await pc.callExpectError(auth.holdId, 0, {
            prompt: active.prompt.prompt,
            value: `${active.prompt.returnTo}?state=wrong&code=abc&client_id=${chatGptClientId}`,
          });
          await pc.call(auth.holdId, 0, {
            prompt: active.prompt.prompt,
            value: `${active.prompt.returnTo}?state=${encodeURIComponent(state)}&code=pkce_code_ok&client_id=${chatGptClientId}`,
          });
          const done = await pc.waitForMember<{ status: string }>(
            auth.holdId,
            0,
            (v) => v?.attempt === attemptId && v?.status === "done",
          );
          assert(!JSON.stringify(done).includes("sk_pkce_loopback_secret_777"), "PKCE token leaked!");
          const { lastPkceCodeVerifier: codeVerifier, lastPkceClientId } = oauth.stats();
          deepEqual(lastPkceClientId, chatGptClientId);
          assert(codeVerifier && codeVerifier.length >= 43, `missing or short PKCE code_verifier: ${String(codeVerifier)}`);
          const expectedChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
          assert(
            expectedChallenge === codeChallenge,
            `PKCE challenge mismatch: sha256(verifier)=${expectedChallenge} != challenge=${codeChallenge}`,
          );
          return `pkce=S256 verified (${codeChallenge.slice(0, 10)}...)`;
        } finally {
          pc.close();
        }
      } finally {
        runCli(bin, ["stop", "--dir", pkceDir], pkceEnv, 4000);
        await waitForExit(pd.proc, 3000);
      }
    });

    await run("68. PTY self-exit marks terminal ended in SQLite & notifies WS", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "exit-shell",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      let gotEnded = false;
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error("PTY self-exit timeout")), 5000);
        tws.addEventListener("open", () => tws.send(enc.encode("exit 0\n")));
        tws.addEventListener("message", (ev) => {
          if (typeof ev.data === "string" && JSON.parse(ev.data).type === "ended") {
            gotEnded = true;
            clearTimeout(timer);
            res();
          }
        });
      });
      assert(gotEnded, "missing ended event after shell exit");
      await client!.waitForMember<{ rows: Array<{ terminal: string; run: { kind: string } }> }>(
        th.holdId,
        1,
        (v) => v.rows.some((r) => r.terminal === made.terminal && r.run.kind === "ended"),
        5000,
        "terminal ended in reactive hold",
      );
      tws.close();
    });

    await run("69. Compatible provider model edit (method 2) & pi.files non-absolute rejection", async () => {
      const files = await client!.hold("pi.files.files", { machine: "local" });
      await client!.callExpectError(files.holdId, 9, { path: "relative/secret.txt" });
      await client!.callExpectError(files.holdId, 1, { folder: "../etc", prefix: "" });

      const auth = await client!.hold("pi.auth.credential-sign-in");
      const aid = JSON.parse((await client!.call(auth.holdId, 2, { flow: "pi.providers.compatible", method: "api_key" }))!);
      const active = await client!.waitForMember<{ attempt: string; prompt: { prompt: string } }>(
        auth.holdId,
        0,
        (v) => v?.attempt === aid && Boolean(v?.prompt?.prompt),
      );
      await client!.call(auth.holdId, 0, { prompt: active.prompt.prompt, value: "k2" });
      await client!.waitForMember<{ status: string }>(auth.holdId, 0, (v) => v?.status === "done");
      const homeH = (await client!.hold("pi.things.workspace", { workspace: "home" })).holdId;
      const made = JSON.parse(
        (await client!.call(homeH, 1, {
          kind: "pi.providers.compatible",
          name: "Model Edit Lab",
          input: { attempt: aid, connection: { baseUrl: llm.baseUrl, api: "openai-completions" } },
        }))!,
      ) as { thing: string };
      const prov = await client!.hold("pi.providers.compatible", { thing: made.thing });
      await client!.call(prov.holdId, 2, { model: "custom-coder-v2", definition: { name: "Custom Coder" } });
      await client!.waitForMember<{ models: Array<{ id: string }> }>(
        prov.holdId,
        0,
        (v) => v.models.some((m) => m.id === "custom-coder-v2"),
      );
      await client!.call(homeH, 3, { thing: made.thing });
    });

    await run("70. Expired GitHub Copilot OAuth token refreshes after restart over loopback", async () => {
      const refDir = join(tempRoot, "refresh-data");
      mkdirSync(join(refDir, "server"), { recursive: true });
      writeFileSync(
        join(refDir, "server", "provider-auth.json"),
        JSON.stringify({
          "github-copilot": {
            type: "oauth",
            access: "expired_copilot_tok",
            refresh: "gho_refresh_secret_777",
            expires: 1,
          },
        }),
      );
      const refBefore = oauth.stats().copilotExchanges;
      const modelsBefore = oauth.stats().copilotModelsFetches;
      const rd = await startDaemonWithReadyFd(
        bin,
        ["--dir", refDir, "--home", fakeHome, "--port", "0"],
        baseEnv,
      );
      try {
        const minted = JSON.parse(await unixExchange(join(refDir, "server.sock"), { kind: "owner-link" }));
        const r = await fetch(`http://127.0.0.1:${rd.port}/_pi-roam/sign-in/owner/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: minted.token }),
        });
        const tok = ((await r.json()) as { token: string }).token;
        const rc = await ChordWsClient.connect(rd.port, tok);
        try {
          await rc.hello();
          const cp = await rc.hold("pi.providers.github-copilot", { thing: "github-copilot" });
          const info = await rc.waitForMember<{ status: string }>(
            cp.holdId,
            1,
            (v) => v?.status === "signedIn",
            6000,
            "refreshed copilot signedIn",
          );
          assert(info.status === "signedIn", JSON.stringify(info));
          const statsAfter = oauth.stats();
          assert(statsAfter.copilotExchanges > refBefore, "expected loopback /copilot refresh call");
          assert(
            statsAfter.copilotModelsFetches > modelsBefore,
            `expected loopback GET /models refresh call (before=${modelsBefore}, after=${statsAfter.copilotModelsFetches})`,
          );
          assert(
            statsAfter.lastModelsAuth === "Bearer tid_loopback_copilot_secret_888",
            `unexpected /models Authorization header: ${String(statsAfter.lastModelsAuth)}`,
          );
          return `copilotExchanges=${statsAfter.copilotExchanges - refBefore} modelsFetches=${statsAfter.copilotModelsFetches - modelsBefore}`;
        } finally {
          rc.close();
        }
      } finally {
        runCli(bin, ["stop", "--dir", refDir], baseEnv, 4000);
        await waitForExit(rd.proc, 3000);
      }
    });

    // ========================================================================
    // S8 Audit Follow-Ups, Things Lifecycle, Mentions Card Access & Deep Edges
    // ========================================================================

    await run("72. Audit: guest/non-owner WS session is rejected on owner-only holds and mutations", async () => {
      const dbPath = join(dataDir, "server", "store.sqlite");
      const guestSignIn = `gst_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const guestSecret = `gsec_${randomUUID().replaceAll("-", "")}`;
      const guestHash = createHash("sha256").update(guestSecret).digest("hex");
      const nowMs = Date.now();
      const db = new Database(dbPath);
      try {
        db.run(
          "INSERT INTO roam_sign_ins(sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
          [guestSignIn, guestHash, "local", "guest-e2e", "Guest", "browser", "guest-e2e", "Guest User", nowMs, nowMs],
        );
      } finally {
        db.close();
      }
      const guestToken = `${guestSignIn}.${guestSecret}`;
      const gc = await ChordWsClient.connect(daemon!.port, guestToken);
      try {
        await gc.hello();
        const me = await gc.hold("pi.things.me");
        const meJson = JSON.parse(me.members.get(0)!) as { owner: boolean; person: string };
        assert(meJson.owner === false && meJson.person === "guest-e2e", `expected non-owner me: ${JSON.stringify(meJson)}`);
        for (const contract of ["places", "things"]) {
          const { holdId, frame } = await gc.holdRaw(contract, 1, "0000000000000000", {});
          assert(frame.kind === "bound", JSON.stringify(frame));
          assert(JSON.parse(frame.holds[0].members.get(0)!).length === 0, `guest received ${contract} rows`);
          if (contract === "things") {
            const rows = JSON.parse((await gc.call(holdId, 0, { method: "things.list" }))!);
            assert(rows.length === 0, "guest received things.list rows");
          }
          gc.release(holdId);
        }
        for (const [ct, params] of [
          ["pi.prompt.instructions", { thing: "missing" }],
          ["pi.backup.backup", { thing: "pi.backup.backup" }],
          ["pi.mcp.files", { thing: "pi.mcp.files" }],
          ["pi.things.workspace", { workspace: "home" }],
        ] as const) {
          const spec = CONTRACTS[ct];
          const res = await gc.holdRaw(ct, spec.v, spec.fp, params);
          assert(res.frame.kind === "failed", `guest unexpectedly bound ${ct}: ${JSON.stringify(res.frame)}`);
        }
      } finally {
        gc.close();
        const db2 = new Database(dbPath);
        try {
          db2.run("DELETE FROM roam_sign_ins WHERE sign_in=?", [guestSignIn]);
        } finally {
          db2.close();
        }
      }
    });

    await run("Host discovery counts a server facet and excludes admin-disabled own folders", async () => {
      const counts: number[] = [];
      for (const ownFolder of [true, false]) {
        const dir = join(tempRoot, ownFolder ? "own" : "locked");
        const plugin = join(dir, "plugins", "board");
        mkdirSync(plugin, { recursive: true });
        writeFileSync(join(plugin, "server.ts"), "export const board = true;");
        const policy = join(dir, "policy.json");
        writeFileSync(policy, JSON.stringify({ plugins: { ownFolder } }), { mode: 0o600 });
        const pd = await startDaemonWithReadyFd(bin, ["--dir", dir, "--port", "0", "--policy", policy], baseEnv);
        try {
          counts.push(JSON.parse((await rawHttpGet(pd.port, "/health")).body).plugins);
          if (!ownFolder) {
            const socket = join(dir, "server.sock");
            const denied = JSON.parse(await unixExchange(socket, { kind: "command", name: "plugin-install", args: { source } }));
            assert(!denied.ok && denied.error.includes("disabled by policy"), "folder install accepted");
            const minted = JSON.parse(await unixExchange(socket, { kind: "owner-link" }));
            const answer = await rawHttpGet(pd.port, "/_pi-roam/signed-in?token=" + encodeURIComponent(minted.token));
            const pc = await ChordWsClient.connect(pd.port, JSON.parse(answer.body).token);
            try {
              await pc.hello();
              const h = await pc.holdRaw("things", 1, "0000000000000000", {});
              const error = await pc.callExpectError(h.holdId, 0, { method: "control.preview", source });
              assert(error.includes("disabled by policy"), error);
            } finally { pc.close(); }
          }
        } finally {
          runCli(bin, ["stop", "--dir", dir], baseEnv);
          await waitForExit(pd.proc);
        }
      }
      assert(counts[0] === counts[1] + 1, "wrong plugin counts " + counts);
    });

    await run("Device policy selects required folders and refuses owner switch-off", async () => {
      const counts: number[] = [];
      for (const required of [[], ["test.folder"]]) {
        const dir = join(tempRoot, required.length ? "required" : "optional");
        const plugin = join(dir, "plugins", "board");
        mkdirSync(plugin, { recursive: true });
        writeFileSync(join(plugin, "server.ts"), "export const board = true;");
        writeFileSync(join(plugin, "plugin.json"), JSON.stringify({
          name: "test.folder", title: "Board", description: "Fixture", version: "1", default: "off",
        }));
        const policy = join(dir, "policy.json");
        writeFileSync(policy, JSON.stringify({ plugins: { required } }), { mode: 0o600 });
        if (required.length) {
          // An owner's copy cannot satisfy a device requirement. Install this copy through the admin source.
          const adminRoot = join(dir, "admin-plugins");
          mkdirSync(adminRoot);
          chmodSync(adminRoot, 0o755);
          const adminPlugin = join(adminRoot, "board");
          renameSync(plugin, adminPlugin);
          chmodSync(adminPlugin, 0o755);
          writeFileSync(policy, JSON.stringify({ plugins: { required, sources: [adminRoot] } }));
        }
        const pd = await startDaemonWithReadyFd(bin, ["--dir", dir, "--port", "0", "--policy", policy], baseEnv);
        try {
          counts.push(JSON.parse((await rawHttpGet(pd.port, "/health")).body).plugins);
          if (required.length) {
            const socket = join(dir, "server.sock");
            const result = JSON.parse(await unixExchange(socket, {
              kind: "command", name: "plugin-switch", args: { plugins: required, on: false },
            }));
            assert(!result.ok && result.error.includes("required by device policy"), JSON.stringify(result));
          }
        } finally {
          runCli(bin, ["stop", "--dir", dir], baseEnv);
          await waitForExit(pd.proc);
        }
      }
      assert(counts[1] === counts[0] + 1, "required plugin was left off " + counts);
    });

    await run("73. Audit: policy.plugins.deny blocks individual prompt instructions without blocking AGENTS.md or skills", async () => {
      const polDir = join(tempRoot, "pol-data");
      const polFile = join(tempRoot, "pol.json");
      const polWs = join(wsBase, "pol-proj");
      mkdirSync(polDir, { recursive: true });
      mkdirSync(join(polWs, ".agents", "skills", "pol-skill"), { recursive: true });
      writeFileSync(join(polWs, "AGENTS.md"), "Policy AGENTS marker 314.\n");
      writeFileSync(
        join(polWs, ".agents", "skills", "pol-skill", "SKILL.md"),
        "---\nname: pol-skill\ndescription: Policy skill 271\n---\nInstructions.\n",
      );
      writeFileSync(
        polFile,
        JSON.stringify({ plugins: { deny: ["pi.prompt.instructions", "pi.backup.backup", "pi.mcp.files"] } }),
      );
      chmodSync(polFile, 0o600);
      const pd = await startDaemonWithReadyFd(
        bin,
        ["--dir", polDir, "--home", fakeHome, "--port", "0", "--policy", polFile],
        baseEnv,
      );
      try {
        const minted = JSON.parse(await unixExchange(join(polDir, "server.sock"), { kind: "owner-link" }));
        const login = await fetch(`http://127.0.0.1:${pd.port}/_pi-roam/sign-in/owner/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: minted.token }),
        });
        const tok = ((await login.json()) as { token: string }).token;
        const pc = await ChordWsClient.connect(pd.port, tok);
        try {
          await pc.hello();
          const deniedInst = await pc.holdRaw("pi.prompt.instructions", CONTRACTS["pi.prompt.instructions"].v, CONTRACTS["pi.prompt.instructions"].fp, { thing: "any" });
          assert(deniedInst.frame.kind === "failed", "expected pi.prompt.instructions denied by policy");
          const agentsList = await pc.hold("pi.prompt.agents-files-list", { workspace: "home", machine: "local", folder: polWs });
          assert(agentsList.members.get(0)!.includes("AGENTS.md"), `agents-files-list blocked: ${agentsList.members.get(0)}`);
          const skillsList = await pc.hold("pi.prompt.skills-list", { workspace: "home", machine: "local", folder: polWs });
          assert(skillsList.members.get(0)!.includes("pol-skill"), `skills-list blocked: ${skillsList.members.get(0)}`);
          const homePol = await pc.hold("pi.things.workspace", { workspace: "home" });
          const made = JSON.parse(
            (await pc.call(homePol.holdId, 2, {
              kind: "pi.sessions.session",
              name: "Policy Chat",
              input: {
                model: { provider: "openai", model: "gpt-4o-mini", thinking: "off" },
                location: { kind: "folder", location: { machine: "local", folder: polWs } },
              },
            }))!,
          ) as { workspace: string };
          const conv = await pc.hold("pi.sessions.agent-conversation", { session: made.workspace, conversation: "1" });
          const reqStart = llm.requests.length;
          llm.enqueue({ text: "Policy prompt ok." });
          await pc.call(conv.holdId, 2, { parts: ["Check policy prompt"], to: "agent" });
          await pc.waitForMember<{ entries: unknown[] }>(conv.holdId, 1, (v) => JSON.stringify(v).includes("Policy prompt ok."), 12000);
          const sys = JSON.stringify(llm.requests[reqStart].messages.filter((m) => m.role === "system" || m.role === "developer"));
          assert(sys.includes("Policy AGENTS marker 314") && sys.includes("pol-skill"), `policy prompt missing agents/skills: ${sys.slice(0, 400)}`);
        } finally {
          pc.close();
        }
      } finally {
        runCli(bin, ["stop", "--dir", polDir], baseEnv, 4000);
        await waitForExit(pd.proc, 3000);
      }
    });

    await run("74. Audit: policy.plugins.deny blocks pi.backup.backup and pi.mcp.files holds", async () => {
      const polDir = join(tempRoot, "pol-data2");
      const polFile = join(tempRoot, "pol2.json");
      mkdirSync(polDir, { recursive: true });
      writeFileSync(polFile, JSON.stringify({ plugins: { deny: ["pi.backup.backup", "pi.mcp.files"] } }));
      chmodSync(polFile, 0o600);
      const pd = await startDaemonWithReadyFd(
        bin,
        ["--dir", polDir, "--home", fakeHome, "--port", "0", "--policy", polFile],
        baseEnv,
      );
      try {
        const minted = JSON.parse(await unixExchange(join(polDir, "server.sock"), { kind: "owner-link" }));
        const login = await fetch(`http://127.0.0.1:${pd.port}/_pi-roam/sign-in/owner/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: minted.token }),
        });
        const tok = ((await login.json()) as { token: string }).token;
        const pc = await ChordWsClient.connect(pd.port, tok);
        try {
          await pc.hello();
          const bDeny = await pc.holdRaw("pi.backup.backup", CONTRACTS["pi.backup.backup"].v, CONTRACTS["pi.backup.backup"].fp, { thing: "pi.backup.backup" });
          assert(bDeny.frame.kind === "failed", "expected pi.backup.backup denied");
          const mDeny = await pc.holdRaw("pi.mcp.files", CONTRACTS["pi.mcp.files"].v, CONTRACTS["pi.mcp.files"].fp, { thing: "pi.mcp.files" });
          assert(mDeny.frame.kind === "failed", "expected pi.mcp.files denied");
        } finally {
          pc.close();
        }
      } finally {
        runCli(bin, ["stop", "--dir", polDir], baseEnv, 4000);
        await waitForExit(pd.proc, 3000);
      }
    });

    await run("75. Audit: fresh Pi rejects corrupt SQLite snapshot file", async () => {
      const corruptSnap = snapshot;
      const saved = readFileSync(corruptSnap);
      writeFileSync(corruptSnap, "CORRUPT_NOT_SQLITE_HEADER_1234567890");
      const dir = join(tempRoot, "restore-corrupt");
      mkdirSync(dir, { recursive: true });
      const fresh = await startDaemonWithReadyFd(bin, ["--dir", dir, "--home", fakeHome, "--port", "0"], baseEnv);
      try {
        const minted = JSON.parse(await unixExchange(join(dir, "server.sock"), { kind: "owner-link" }));
        const login = await fetch(`http://127.0.0.1:${fresh.port}/_pi-roam/sign-in/owner/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: minted.token }),
        });
        const peer = await ChordWsClient.connect(fresh.port, ((await login.json()) as { token: string }).token);
        try {
          await peer.hello();
          const h = (await peer.hold(backupKind, { thing: backupKind })).holdId;
          const err = await peer.callExpectError(h, 3, { target: folderChoice, device });
          assert(err.toLowerCase().includes("corrupt"), `expected corrupt snapshot rejection, got: ${err}`);
        } finally {
          peer.close();
        }
      } finally {
        writeFileSync(corruptSnap, saved);
        runCli(bin, ["stop", "--dir", dir], baseEnv, 4000);
        await waitForExit(fresh.proc, 3000);
      }
    });

    await run("76. Audit: MCP URL rejects whitespace and ASCII control chars", async () => {
      const badUrls = [
        `http://127.0.0.1:${mcp.port}/m cp`,
        `http://127.0.0.1:${mcp.port}/m\ncp`,
        `http://127.0.0.1:${mcp.port}/m\tcp`,
        `http://127.0.0.1:${mcp.port}/m\x7fcp`,
      ];
      for (const bad of badUrls) {
        await client!.callExpectError(await workspace(projectId), 1, {
          kind: "pi.mcp.server",
          name: "badurl",
          input: { transport: { kind: "http", url: bad } },
        });
      }
    });

    let tempMcpSrv: ReturnType<typeof Bun.serve> | null = null;
    let tempMcpPort = 0;
    let tempMcpId = "";
    let tempMcpHold = 0;
    const makeTempHttpMcp = (port: number) =>
      Bun.serve({
        hostname: "127.0.0.1",
        port,
        async fetch(req) {
          const rpc = (await req.json()) as { id?: number; method: string };
          if (rpc.id == null) return new Response("", { status: 202 });
          const result =
            rpc.method === "initialize"
              ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ephemeral", version: "1" } }
              : rpc.method === "tools/list"
                ? { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }] }
                : { content: [{ type: "text", text: "pong" }] };
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
        },
      });

    await run("77. Audit: MCP setAlias rejects control chars and padded whitespace", async () => {
      tempMcpSrv = makeTempHttpMcp(0);
      tempMcpPort = tempMcpSrv.port;
      tempMcpId = await makeThing(projectId, "pi.mcp.server", "ephemeral", {
        transport: { kind: "http", url: `http://127.0.0.1:${tempMcpPort}/mcp` },
      });
      tempMcpHold = await holdThing("pi.mcp.server", tempMcpId);
      for (const bad of ["bad\nalias", "  padded", "padded  ", "del\x7fchar"]) {
        await client!.callExpectError(tempMcpHold, 2, { alias: bad });
      }
      assert(client!.getMember(tempMcpHold, 0) === "", `bad alias mutated state: ${String(client!.getMember(tempMcpHold, 0))}`);
    });

    await run("78. Audit: MCP unreachable HTTP server transitions status to failed with error detail", async () => {
      assert(client!.getMember<{ kind: string }>(tempMcpHold, 7).kind === "connected", "expected initial connected status");
      tempMcpSrv?.stop(true);
      tempMcpSrv = null;
      await client!.callExpectError(tempMcpHold, 1);
      const st = await client!.waitForMember<McpStatus>(
        tempMcpHold,
        7,
        (v) => v?.kind === "failed",
        5000,
        "HTTP MCP failed status",
      );
      assert(hasMcpProblem(st, "connectFailed"), `expected error detail: ${JSON.stringify(st)}`);
      return `status=${JSON.stringify(st)}`;
    });

    await run("79. Audit: MCP HTTP server recovers status from failed back to connected", async () => {
      tempMcpSrv = makeTempHttpMcp(tempMcpPort);
      try {
        await client!.call(tempMcpHold, 1);
        await client!.waitForMember<{ kind: string }>(
          tempMcpHold,
          7,
          (v) => v?.kind === "connected",
          5000,
          "HTTP MCP recovered status",
        );
      } finally {
        tempMcpSrv.stop(true);
        tempMcpSrv = null;
        await client!.call(await workspace(projectId), 3, { thing: tempMcpId });
      }
    });

    await run("80. Audit: MCP exiting stdio server transitions status to failed and recovers", async () => {
      const script = join(tempRoot, "flaky-mcp.mjs");
      const goodScript = `
        import { createInterface } from "node:readline";
        for await (const line of createInterface({ input: process.stdin })) {
          const { id, method } = JSON.parse(line);
          if (id == null) continue;
          const result = method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "flaky", version: "1" } }
            : { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] };
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }`;
      writeFileSync(script, goodScript);
      const sid = await makeThing(projectId, "pi.mcp.server", "flaky", {
        transport: { kind: "stdio", command: process.execPath, args: [script], folder: customWs },
      });
      const sh = await holdThing("pi.mcp.server", sid);
      try {
        writeFileSync(script, "process.exit(1);\n");
        await client!.callExpectError(sh, 1);
        const st = await client!.waitForMember<McpStatus>(
          sh,
          7,
          (v) => v?.kind === "failed",
          5000,
          "stdio MCP failed status",
        );
        assert(hasMcpProblem(st, "connectFailed"), `expected stdio error detail: ${JSON.stringify(st)}`);
        writeFileSync(script, goodScript);
        await client!.call(sh, 1);
        await client!.waitForMember<{ kind: string }>(
          sh,
          7,
          (v) => v?.kind === "connected",
          5000,
          "stdio MCP recovered status",
        );
      } finally {
        await client!.call(await workspace(projectId), 3, { thing: sid });
      }
    });

    await run("81. Audit: colliding sanitized MCP tool names (a_b vs a-b) are disambiguated instead of skipped", async () => {
      const script = join(tempRoot, "coll-mcp.mjs");
      writeFileSync(
        script,
        `import { createInterface } from "node:readline";
         for await (const line of createInterface({ input: process.stdin })) {
           const { id, method } = JSON.parse(line);
           if (id == null) continue;
           const result = method === "initialize"
             ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "coll", version: "1" } }
             : { tools: [
                 { name: "a_b", description: "Underscore", inputSchema: { type: "object" } },
                 { name: "a-b", description: "Hyphen", inputSchema: { type: "object" } },
               ] };
           console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
         }`,
      );
      const cid = await makeThing(projectId, "pi.mcp.server", "coll", {
        transport: { kind: "stdio", command: process.execPath, args: [script], folder: customWs },
      });
      try {
        const { first } = await pluginTurn("List colliding tools", "Collision check ok.");
        const names = ((first.body.tools ?? []) as Array<{ function?: { name?: string }; name?: string }>)
          .map((t) => t.function?.name ?? t.name ?? "")
          .filter((n) => n.startsWith("mcp__coll__a_b"));
        assert(names.length === 2, `expected 2 disambiguated colliding tools, got: ${JSON.stringify(names)}`);
        assert(names[0] !== names[1], `duplicate tool names: ${JSON.stringify(names)}`);
        return `disambiguated=${names.join(",")}`;
      } finally {
        await client!.call(await workspace(projectId), 3, { thing: cid });
      }
    });

    await run("82. Audit: .agents/skills and ~/.agents/skills are discovered and injected into live LLM prompt", async () => {
      const projAg = join(customWs, ".agents", "skills", "proj-agents-sk");
      const userAg = join(fakeHome, ".agents", "skills", "user-agents-sk");
      mkdirSync(projAg, { recursive: true });
      mkdirSync(userAg, { recursive: true });
      writeFileSync(join(projAg, "SKILL.md"), "---\nname: proj-agents-sk\ndescription: Project agents marker 601\n---\nBody\n");
      writeFileSync(join(userAg, "SKILL.md"), "---\nname: user-agents-sk\ndescription: User agents marker 602\n---\nBody\n");
      try {
        const h = await client!.hold("pi.prompt.skills-list", location);
        const listRaw = h.members.get(0)!;
        assert(listRaw.includes("proj-agents-sk") && listRaw.includes("user-agents-sk"), `missing .agents skills: ${listRaw}`);
        const { system } = await pluginTurn("Check agents skills", "Agents skills ok.");
        assert(system.includes("Project agents marker 601") && system.includes("User agents marker 602"), "missing .agents skills in LLM prompt");
      } finally {
        rmSync(join(customWs, ".agents"), { recursive: true, force: true });
        rmSync(join(fakeHome, ".agents"), { recursive: true, force: true });
      }
    });

    // ---- Group B: Things Wire v6 Lifecycle (0/3/4) ----
    const thingsHold = (await client!.holdRaw("things", 1, "0000000000000000", {})).holdId;
    let lifeThingId = "";
    await run("83. Things: create and list active things over Wire v6", async () => {
      const created = JSON.parse(
        (await client!.call(thingsHold, 1, {
          method: "things.create",
          kind: "note",
          title: "Lifecycle Alpha",
          body: "Initial body",
          placeId: projectId,
        }))!,
      ) as { id: string; title: string };
      lifeThingId = created.id;
      assert(lifeThingId.length > 0 && created.title === "Lifecycle Alpha", JSON.stringify(created));
      const list = JSON.parse((await client!.call(thingsHold, 0, { placeId: projectId }))!) as Array<{ id: string }>;
      assert(list.some((t) => t.id === lifeThingId), `created thing missing from list: ${JSON.stringify(list)}`);
    });

    await run("84. Things: update renames thing and broadcasts delta to peer WS client", async () => {
      client2 = await ChordWsClient.connect(daemon!.port, ownerToken);
      await client2.hello();
      const peerThings = (await client2.holdRaw("things", 1, "0000000000000000", {})).holdId;
      try {
        const updated = JSON.parse(
          (await client!.call(thingsHold, 3, { id: lifeThingId, title: "Lifecycle Beta" }))!,
        ) as { id: string; title: string };
        assert(updated.title === "Lifecycle Beta", JSON.stringify(updated));
        await client2.waitFor(
          (f) => f.kind === "state" && f.holds.some((h) => h.hold === peerThings && JSON.stringify(Array.from(h.members.values())).includes("Lifecycle Beta")),
          5000,
          "things.update peer delta broadcast",
        );
      } finally {
        client2.close();
        client2 = null;
      }
    });

    await run("85. Things: archive hides thing from default list and includeArchived:true restores it", async () => {
      const archived = JSON.parse((await client!.call(thingsHold, 3, { id: lifeThingId, archived: true }))!) as { state: string };
      assert(archived.state === "archived", JSON.stringify(archived));
      const activeOnly = JSON.parse((await client!.call(thingsHold, 0, { placeId: projectId }))!) as Array<{ id: string }>;
      assert(!activeOnly.some((t) => t.id === lifeThingId), "archived thing leaked into default list");
      const withArch = JSON.parse((await client!.call(thingsHold, 0, { placeId: projectId, includeArchived: true }))!) as Array<{ id: string; state: string }>;
      assert(withArch.some((t) => t.id === lifeThingId && t.state === "archived"), `includeArchived missing thing: ${JSON.stringify(withArch)}`);
    });

    await run("86. Things: unarchive returns thing to default active list", async () => {
      const unarch = JSON.parse((await client!.call(thingsHold, 3, { id: lifeThingId, archived: false }))!) as { state: string };
      assert(unarch.state === "active", JSON.stringify(unarch));
      const activeOnly = JSON.parse((await client!.call(thingsHold, 0, { placeId: projectId }))!) as Array<{ id: string }>;
      assert(activeOnly.some((t) => t.id === lifeThingId), "unarchived thing missing from default list");
    });

    await run("87. Things: delete returns deletedThingId and broadcasts removal to peer client", async () => {
      client2 = await ChordWsClient.connect(daemon!.port, ownerToken);
      await client2.hello();
      const peerThings = (await client2.holdRaw("things", 1, "0000000000000000", {})).holdId;
      try {
        const del = JSON.parse((await client!.call(thingsHold, 4, { id: lifeThingId }))!) as { deletedThingId: string };
        assert(del.deletedThingId === lifeThingId, JSON.stringify(del));
        await client2.waitFor(
          (f) => f.kind === "state" && f.holds.some((h) => h.hold === peerThings && JSON.stringify(Array.from(h.members.values())).includes("null")),
          5000,
          "things.delete peer delta broadcast",
        );
        const afterDel = JSON.parse((await client!.call(thingsHold, 0, { placeId: projectId, includeArchived: true }))!) as Array<{ id: string }>;
        assert(!afterDel.some((t) => t.id === lifeThingId), `deleted thing still present in list: ${JSON.stringify(afterDel)}`);
      } finally {
        client2.close();
        client2 = null;
      }
    });

    await run("88. Things: delete and get on removed thing return not_found", async () => {
      const delErr = await client!.callExpectError(thingsHold, 4, { id: lifeThingId });
      assert(delErr.includes("not_found"), `expected not_found on double delete: ${delErr}`);
      const getErr = await client!.callExpectError(thingsHold, 2, { id: lifeThingId });
      assert(getErr.includes("not_found"), `expected not_found on deleted get: ${getErr}`);
    });

    // ---- Group C: Live Roam Mentions & Card Access ----
    const callPlugin = async (method: string, args: Record<string, unknown> = {}) => {
      const raw = await client!.call(thingsHold, 0, { method, ...args });
      return JSON.parse(raw ?? "{}") as Record<string, unknown>;
    };

    await run("89. Mentions: submit is idempotent on duplicate requestId", async () => {
      const reqId = `mreq-${randomUUID().slice(0, 8)}`;
      const r1 = await callPlugin("mentions.submit", {
        requestId: reqId,
        conversationId: "conv-m-1",
        sender: "<sender/>",
        text: "Hello @card",
        mentions: "[]",
      });
      const r2 = await callPlugin("mentions.submit", {
        requestId: reqId,
        conversationId: "conv-m-1",
        sender: "<sender/>",
        text: "Hello @card",
        mentions: "[]",
      });
      assert(r1.inserted === true && r2.inserted === false && r1.count === r2.count, JSON.stringify({ r1, r2 }));
    });

    await run("90. Mentions: cut_text truncates cleanly on UTF-8 boundaries and line budget", async () => {
      const cut = await callPlugin("mentions.cut_text", {
        text: "line1 🍐\nline2 🍎\nline3",
        maxLines: 2,
        maxBytes: 20,
      });
      assert(typeof cut.text === "string" && (cut.lines as number) <= 2 && (cut.bytes as number) <= 20, JSON.stringify(cut));
      assert(!cut.text.includes("\ufffd"), `invalid UTF-8 replacement char: ${JSON.stringify(cut)}`);
    });

    await run("91. Mentions: card_grant persists granted card and card_expand includes content", async () => {
      const g = await callPlugin("mentions.card_grant", {
        conversationId: "conv-card-e2e",
        cardId: "card-orchard-1",
        title: "Orchard Secrets",
        content: "golden-pear-secret-88",
      });
      assert(g.ok === true && g.granted === true, JSON.stringify(g));
      const exp = await callPlugin("mentions.card_expand", {
        conversationId: "conv-card-e2e",
        cardId: "card-orchard-1",
      });
      assert(exp.granted === true && exp.available === true && exp.content === "golden-pear-secret-88", JSON.stringify(exp));
    });

    await run("92. Mentions: card_list includes content for granted cards", async () => {
      const list = await callPlugin("mentions.card_list", { conversationId: "conv-card-e2e" });
      const raw = JSON.stringify(list);
      assert(raw.includes("card-orchard-1") && raw.includes("golden-pear-secret-88"), raw);
    });

    await run("93. Mentions: card_withdraw omits content in card_expand and card_list", async () => {
      const wd = await callPlugin("mentions.card_withdraw", {
        conversationId: "conv-card-e2e",
        cardId: "card-orchard-1",
      });
      assert(wd.ok === true && wd.granted === false && wd.withdrawn === true, JSON.stringify(wd));
      const exp = await callPlugin("mentions.card_expand", {
        conversationId: "conv-card-e2e",
        cardId: "card-orchard-1",
      });
      assert(exp.granted === false && exp.available === false && !("content" in exp), JSON.stringify(exp));
      assert(!JSON.stringify(exp).includes("golden-pear-secret-88"), "withdrawn card leaked content in expand");
      const list = await callPlugin("mentions.card_list", { conversationId: "conv-card-e2e" });
      assert(!JSON.stringify(list).includes("golden-pear-secret-88"), "withdrawn card leaked content in list");
    });

    await run("94. Mentions: card_revoke alias reports withdrawn=false on unknown card", async () => {
      const wd = await callPlugin("mentions.card_revoke", {
        conversationId: "conv-card-e2e",
        cardId: "card-does-not-exist",
      });
      assert(wd.ok === true && wd.granted === false && wd.withdrawn === false, JSON.stringify(wd));
    });

    // ---- Group D: Files, Git/VCS, Search, Terminals & Scheduling ----
    const gitPlaceDir = join(wsBase, "git-repo-e2e");
    const gitFixtureEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: fakeHome,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "E2E Tester",
      GIT_AUTHOR_EMAIL: "e2e@example.invalid",
      GIT_COMMITTER_NAME: "E2E Tester",
      GIT_COMMITTER_EMAIL: "e2e@example.invalid",
    };
    const runGitFixture = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: gitPlaceDir, env: gitFixtureEnv, encoding: "utf8" });
      assert(r.status === 0, `git ${args.join(" ")} failed (status=${r.status}): ${r.stderr}`);
    };
    mkdirSync(gitPlaceDir, { recursive: true });
    runGitFixture(["init", "-b", "main"]);
    runGitFixture(["config", "user.email", "e2e@example.invalid"]);
    runGitFixture(["config", "user.name", "E2E Tester"]);
    writeFileSync(join(gitPlaceDir, "README.md"), "# Initial Repo\n");
    runGitFixture(["add", "README.md"]);
    runGitFixture(["commit", "-m", "init"]);
    const gitPlaceId = `gitplace-${randomUUID().slice(0, 8)}`;
    await client!.call(thingsHold, 1, {
      method: "places.create",
      id: gitPlaceId,
      name: "Git E2E Place",
      directory: gitPlaceDir,
    });

    await run("95. Files: plugin files.write, files.read, files.list round-trip with nested dirs", async () => {
      const w = await callPlugin("files.write", { placeId: gitPlaceId, path: "notes/hello.txt", content: "orchard-note-42" });
      assert(w.ok === true, JSON.stringify(w));
      const r = await callPlugin("files.read", { placeId: gitPlaceId, path: "notes/hello.txt" });
      assert(r.content === "orchard-note-42" && r.bytes === 15, JSON.stringify(r));
      const ls = await callPlugin("files.list", { placeId: gitPlaceId, path: "notes" });
      assert(JSON.stringify(ls.entries).includes("hello.txt"), JSON.stringify(ls));
    });

    await run("Place listing reports symlinks without reading target metadata", async () => {
      const target = join(fakeHome, "outside-listing");
      writeFileSync(target, "x".repeat(5000));
      symlinkSync(target, join(gitPlaceDir, "notes", "alias"));
      const result = await callPlugin("files.list", { placeId: gitPlaceId, path: "notes" });
      const link = result.entries.find((e: { name: string }) => e.name === "alias");
      assert(link.kind === "symlink" && link.size === Buffer.byteLength(target), JSON.stringify(link));
    });
    await run("Place listing rejects an escaping directory symlink", async () => {
      symlinkSync(fakeHome, join(gitPlaceDir, "away"));
      try {
        await client!.callExpectError(thingsHold, 0, { method: "files.list", placeId: gitPlaceId, path: "away" });
      } finally {
        rmSync(join(gitPlaceDir, "away"));
      }
    });
    await run("Folder-only projection filters hidden entries and counts directories", async () => {
      for (const name of ["a", "b", ".hidden"]) mkdirSync(join(gitPlaceDir, "notes", name));
      const h = await client!.hold("pi.files.folder", { machine: "local", path: join(gitPlaceDir, "notes"), folders: true, hidden: false });
      const names = JSON.parse(h.members.get(0)!).rows.map((r: {name: string}) => r.name);
      assert(names.join() === "a,b" && JSON.parse(h.members.get(1)!).count === 2, "wrong folder page " + names);
    });
    await run("VCS resolves a nested folder with spaces to its repository root", async () => {
      const h = await client!.hold("pi.vcs.review", { session: sessionA });
      const folder = join(gitPlaceDir, " nested folder ");
      mkdirSync(folder);
      const result = JSON.parse((await client!.call(h.holdId, 9, { at: { machine: "local", folder } }))!);
      assert(result.stack.root === gitPlaceDir && result.stack.branch === "main", JSON.stringify(result));
    });

    await run("96. Files: plugin files.read and files.write reject path traversal", async () => {
      await client!.callExpectError(thingsHold, 0, { method: "files.read", placeId: gitPlaceId, path: "../../etc/passwd" });
      await client!.callExpectError(thingsHold, 0, { method: "files.write", placeId: gitPlaceId, path: "../escape.txt", content: "x" });
    });

    await run("97. Files: multi-client edit visibility across two WS sessions", async () => {
      client2 = await ChordWsClient.connect(daemon!.port, ownerToken);
      await client2.hello();
      try {
        const peerThings = (await client2.holdRaw("things", 1, "0000000000000000", {})).holdId;
        await callPlugin("files.write", { placeId: gitPlaceId, path: "notes/shared.txt", content: "rev-1" });
        const peerRead1 = JSON.parse((await client2.call(peerThings, 0, { method: "files.read", placeId: gitPlaceId, path: "notes/shared.txt" }))!) as { content: string };
        assert(peerRead1.content === "rev-1", JSON.stringify(peerRead1));
        await client2.call(peerThings, 0, { method: "files.write", placeId: gitPlaceId, path: "notes/shared.txt", content: "rev-2" });
        const mainRead2 = await callPlugin("files.read", { placeId: gitPlaceId, path: "notes/shared.txt" });
        assert(mainRead2.content === "rev-2", JSON.stringify(mainRead2));
      } finally {
        client2.close();
        client2 = null;
      }
    });

    await run("98. Git: git.status reports branch and untracked files on real temp git repo", async () => {
      const st = await callPlugin("git.status", { placeId: gitPlaceId });
      assert(st.ok === true && String(st.branch).includes("main") && st.dirty === true, JSON.stringify(st));
    });

    await run("99. Git: git.diff reports unstaged and staged changes after edit and git add", async () => {
      writeFileSync(join(gitPlaceDir, "README.md"), "# Initial Repo\nadded-e2e-line\n");
      const unstaged = await callPlugin("git.diff", { placeId: gitPlaceId, staged: false, path: "README.md" });
      assert(String(unstaged.diff).includes("+added-e2e-line"), JSON.stringify(unstaged));
      runGitFixture(["add", "README.md"]);
      const staged = await callPlugin("git.diff", { placeId: gitPlaceId, staged: true, path: "README.md" });
      assert(String(staged.diff).includes("+added-e2e-line"), JSON.stringify(staged));
    });

    await run("100. Git: git.status reports clean after commit", async () => {
      rmSync(join(gitPlaceDir, "notes"), { recursive: true, force: true });
      runGitFixture(["commit", "-m", "add line"]);
      const st = await callPlugin("git.status", { placeId: gitPlaceId });
      assert(st.ok === true && st.dirty === false, JSON.stringify(st));
    });

    await run("101. Git: git.diff rejects flag-injection paths starting with '-'", async () => {
      await client!.callExpectError(thingsHold, 0, { method: "git.diff", placeId: gitPlaceId, path: "--output=/tmp/bad" });
    });

    await run("102. Search: FTS5 search.index_retry and search.matches find indexed entries", async () => {
      await callPlugin("search.index_retry", {
        session: "fts-e2e-sess",
        conversation: 1,
        after: 0,
        through: 1,
        entry: 1,
        text: "quince marmalade recipe 774",
        role: "user",
      });
      const res = await callPlugin("search.matches", { query: "marmalade", limit: 10 });
      assert(JSON.stringify(res.hits).includes("quince marmalade"), JSON.stringify(res));
      const miss = await callPlugin("search.matches", { query: "nonexistenttoken8844", limit: 10 });
      assert((miss.hits as unknown[]).length === 0, JSON.stringify(miss));
    });

    await run("103. Mentions & Search: withdrawn card and FTS5 index persist across SIGKILL restart", async () => {
      client!.close();
      client = null;
      daemon!.proc.kill("SIGKILL");
      await waitForExit(daemon!.proc, 4000);
      daemon = null;

      daemon = await startDaemonWithReadyFd(
        bin,
        ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
        baseEnv,
      );
      client = await ChordWsClient.connect(daemon.port, ownerToken);
      await client.hello();
      const thAfter = (await client.holdRaw("things", 1, "0000000000000000", {})).holdId;
      const exp = JSON.parse(
        (await client.call(thAfter, 0, { method: "mentions.card_expand", conversationId: "conv-card-e2e", cardId: "card-orchard-1" }))!,
      ) as Record<string, unknown>;
      assert(exp.granted === false && exp.available === false && !("content" in exp), JSON.stringify(exp));
      const listAfter = JSON.parse(
        (await client.call(thAfter, 0, { method: "mentions.card_list", conversationId: "conv-card-e2e" }))!,
      ) as { cards: Array<Record<string, unknown>> };
      const withdrawnRow = listAfter.cards.find((c) => c.cardId === "card-orchard-1");
      assert(withdrawnRow !== undefined, `withdrawn card row disappeared from SQLite after restart: ${JSON.stringify(listAfter)}`);
      assert(withdrawnRow.granted === false && withdrawnRow.available === false && !("content" in withdrawnRow), JSON.stringify(withdrawnRow));
      assert(!JSON.stringify(listAfter).includes("golden-pear-secret-88"), "withdrawn card leaked content in list after restart");
      const hits = JSON.parse(
        (await client.call(thAfter, 0, { method: "search.session_search", query: "marmalade", limit: 10 }))!,
      ) as { hits: unknown[] };
      assert(JSON.stringify(hits.hits).includes("marmalade"), JSON.stringify(hits));
    });

    await run("104. Terminals: PTY resize sends new dimensions and updates stty size", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "resize-pty",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      tws.binaryType = "arraybuffer";
      let outText = "";
      let gotSizeEvt = false;
      try {
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`PTY resize timeout (gotSize=${gotSizeEvt}, out=${outText.slice(0, 200)})`)), 5000);
          tws.addEventListener("open", async () => {
            await client!.call(th.holdId, 4, { terminal: made.terminal, size: { cols: 111, rows: 37 } });
            setTimeout(() => tws.send(enc.encode("stty size\n")), 150);
          });
          tws.addEventListener("message", (ev) => {
            if (ev.data instanceof ArrayBuffer) {
              outText += dec.decode(new Uint8Array(ev.data));
            } else if (typeof ev.data === "string") {
              if (ev.data.includes('"size"') && ev.data.includes("111") && ev.data.includes("37")) gotSizeEvt = true;
              else if (!ev.data.startsWith("{")) outText += ev.data;
            }
            if (gotSizeEvt && outText.includes("37 111")) {
              clearTimeout(timer);
              res();
            }
          });
        });
      } finally {
        tws.close();
        await client!.call(th.holdId, 1, { terminal: made.terminal, force: true }).catch(() => {});
      }
      assert(gotSizeEvt && outText.includes("37 111"), `expected size evt + stty size 37 111, got: ${outText.slice(0, 300)}`);
    });

    await run("105. Terminals: PTY Ctrl-C interrupts running sleep without killing shell", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "ctrlc-pty",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      tws.binaryType = "arraybuffer";
      let outText = "";
      const startedAt = Date.now();
      try {
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`PTY Ctrl-C timeout (out=${outText.slice(0, 200)})`)), 6000);
          tws.addEventListener("open", () => {
            tws.send(enc.encode("sleep 30\n"));
            setTimeout(() => tws.send(new Uint8Array([0x03])), 300);
            setTimeout(() => tws.send(enc.encode("echo RC=$? STILL_ALIVE_91\n")), 550);
          });
          tws.addEventListener("message", (ev) => {
            if (ev.data instanceof ArrayBuffer) outText += dec.decode(new Uint8Array(ev.data));
            else if (typeof ev.data === "string" && !ev.data.startsWith("{")) outText += ev.data;
            if (outText.includes("RC=130 STILL_ALIVE_91")) {
              clearTimeout(timer);
              res();
            }
          });
        });
      } finally {
        tws.close();
        await client!.call(th.holdId, 1, { terminal: made.terminal, force: true }).catch(() => {});
      }
      const elapsedMs = Date.now() - startedAt;
      assert(elapsedMs < 5000, `sleep 30 was not interrupted promptly (elapsed=${elapsedMs}ms)`);
      assert(outText.includes("RC=130 STILL_ALIVE_91"), `expected SIGINT exit code 130 and surviving shell, got: ${outText.slice(0, 300)}`);
    });

    await run("106. Terminals: PTY non-zero exit code marks terminal ended", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "nonzero-pty",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      let endedMsg = "";
      try {
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(() => rej(new Error("PTY non-zero exit timeout")), 5000);
          tws.addEventListener("open", () => tws.send(enc.encode("exit 7\n")));
          tws.addEventListener("message", (ev) => {
            if (typeof ev.data === "string" && ev.data.includes('"ended"')) {
              endedMsg = ev.data;
              clearTimeout(timer);
              res();
            }
          });
        });
      } finally {
        tws.close();
      }
      assert(endedMsg.includes("ended"), `missing ended message: ${endedMsg}`);
      await client!.waitForMember<{ rows: Array<{ terminal: string; run: { kind: string } }> }>(
        th.holdId,
        1,
        (v) => v.rows.some((r) => r.terminal === made.terminal && r.run.kind === "ended"),
        5000,
        "nonzero PTY ended in reactive hold",
      );
    });

    let schedThingsHold = (await client!.holdRaw("things", 1, "0000000000000000", {})).holdId;
    let schedTaskId = 0;
    await run("107. Schedule: schedule.add creates sleeping timer visible in schedule.list", async () => {
      const added = JSON.parse(
        (await client!.call(schedThingsHold, 0, { method: "schedule.add", delayMs: 600_000 }))!,
      ) as { ok: boolean; taskId: number; sleepingTimers: number };
      schedTaskId = added.taskId;
      assert(added.ok === true && schedTaskId > 0 && added.sleepingTimers >= 1, JSON.stringify(added));
      const listed = JSON.parse(
        (await client!.call(schedThingsHold, 0, { method: "schedule.list" }))!,
      ) as { ok: boolean; schedules: Array<{ taskId: number }> };
      assert(listed.ok === true && listed.schedules.some((s) => s.taskId === schedTaskId), JSON.stringify(listed));
    });

    await run("108. Schedule: schedule.cancel aborts timer and refuses non-schedule task IDs", async () => {
      await client!.callExpectError(schedThingsHold, 0, { method: "schedule.cancel", taskId: 999_888_777, reason: "forged" });
      const cancelled = JSON.parse(
        (await client!.call(schedThingsHold, 0, { method: "schedule.cancel", taskId: schedTaskId, reason: "e2e-cancel" }))!,
      ) as { ok: boolean; cancelled: boolean; sleepingTimers: number };
      assert(cancelled.ok === true && cancelled.cancelled === true, JSON.stringify(cancelled));
      const listed = JSON.parse(
        (await client!.call(schedThingsHold, 0, { method: "schedule.list" }))!,
      ) as { schedules: Array<{ taskId: number }> };
      assert(!listed.schedules.some((s) => s.taskId === schedTaskId), `cancelled timer still listed: ${JSON.stringify(listed)}`);
    });

    await run("109. Backup: snapshot export rejects symlink/missing target and cleans staging dir", async () => {
      const badRoot = join(tempRoot, "gone-exports");
      const symIntoData = join(tempRoot, "sym-into-data");
      const realExportDir = join(tempRoot, "real-export-target");
      mkdirSync(realExportDir, { recursive: true });
      symlinkSync(dataDir, symIntoData);
      const bHold = await holdThing(backupKind, backupKind);
      await client!.callExpectError(bHold, 5, { type: "folder", settings: { machine: "local", path: badRoot } });
      assert(!existsSync(badRoot), "failed target unexpectedly created dir");
      await client!.callExpectError(bHold, 5, { type: "folder", settings: { machine: "local", path: symIntoData } });
      await client!.call(bHold, 5, { type: "folder", settings: { machine: "local", path: realExportDir } });
      await client!.call(bHold, 4, true);
      const expRes = JSON.parse((await client!.call(bHold, 6, {}))!) as { device: string; path: string; sessions: number };
      assert(existsSync(expRes.path), `expected exported store.sqlite at ${expRes.path}`);
      assert(!existsSync(join(dirname(expRes.path), ".tmp")), `leftover .tmp staging dir in ${dirname(expRes.path)}`);
      const topEntries = readdirSync(realExportDir);
      assert(topEntries.some((e) => e.startsWith("export-")), `missing export dir in ${JSON.stringify(topEntries)}`);
      await client!.call(bHold, 4, false);
    });

    await run("110. Mentions: unknown card expand reports available=false and XML escapes special chars", async () => {
      const exp = JSON.parse(
        (await client!.call(schedThingsHold, 0, { method: "mentions.card_expand", conversationId: "conv-card-e2e", cardId: "never-granted" }))!,
      ) as Record<string, unknown>;
      assert(exp.granted === false && exp.available === false && !("content" in exp), JSON.stringify(exp));
      await client!.call(schedThingsHold, 0, {
        method: "mentions.card_grant",
        conversationId: "conv-card-xml-e2e",
        cardId: "card-xml-1",
        title: 'Title "A" <B> & C',
        content: "Body <script>alert(1)</script> & more",
      });
      const xmlExp = JSON.parse(
        (await client!.call(schedThingsHold, 0, { method: "mentions.card_expand", conversationId: "conv-card-xml-e2e", cardId: "card-xml-1" }))!,
      ) as { xml: string; available: boolean };
      assert(xmlExp.available === true, JSON.stringify(xmlExp));
      assert(xmlExp.xml.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; more"), xmlExp.xml);
      assert(xmlExp.xml.includes("&quot;A&quot; &lt;B&gt; &amp; C"), xmlExp.xml);
    });

    await run("111. Mentions: cross-place mismatch rejected and non-owner cannot grant/withdraw cards", async () => {
      await client!.callExpectError(schedThingsHold, 0, {
        method: "mentions.card_grant",
        placeId: gitPlaceId,
        conversationId: "conv-card-xml-e2e",
        cardId: "card-wrong-place",
        title: "Nope",
        content: "Nope",
      });
      await client!.callExpectError(schedThingsHold, 0, {
        method: "mentions.card_expand",
        placeId: gitPlaceId,
        conversationId: "conv-card-xml-e2e",
        cardId: "card-xml-1",
      });
      const dbPath = join(dataDir, "server", "store.sqlite");
      const guestSignIn = `gst_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const guestSecret = `gsec_${randomUUID().replaceAll("-", "")}`;
      const guestHash = createHash("sha256").update(guestSecret).digest("hex");
      const nowMs = Date.now();
      const db = new Database(dbPath);
      try {
        db.run(
          "INSERT INTO roam_sign_ins(sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
          [guestSignIn, guestHash, "local", "guest-auth", "Guest", "browser", "guest-auth", "Guest Auth", nowMs, nowMs],
        );
      } finally {
        db.close();
      }
      const gc = await ChordWsClient.connect(daemon!.port, `${guestSignIn}.${guestSecret}`);
      try {
        await gc.hello();
        const gThings = (await gc.holdRaw("things", 1, "0000000000000000", {})).holdId;
        await gc.callExpectError(gThings, 0, {
          method: "mentions.card_grant",
          conversationId: "conv-card-xml-e2e",
          cardId: "card-guest",
          title: "G",
          content: "G",
        });
        await gc.callExpectError(gThings, 0, {
          method: "mentions.card_withdraw",
          conversationId: "conv-card-xml-e2e",
          cardId: "card-xml-1",
        });
      } finally {
        gc.close();
        const db2 = new Database(dbPath);
        try {
          db2.run("DELETE FROM roam_sign_ins WHERE sign_in=?", [guestSignIn]);
        } finally {
          db2.close();
        }
      }
    });

    await run("112. Schedule: non-owner cannot cancel a scheduled task", async () => {
      const added = JSON.parse(
        (await client!.call(schedThingsHold, 0, { method: "schedule.add", delayMs: 600_000 }))!,
      ) as { ok: boolean; taskId: number };
      assert(added.ok === true && added.taskId > 0, JSON.stringify(added));
      const dbPath = join(dataDir, "server", "store.sqlite");
      const guestSignIn = `gst_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const guestSecret = `gsec_${randomUUID().replaceAll("-", "")}`;
      const guestHash = createHash("sha256").update(guestSecret).digest("hex");
      const nowMs = Date.now();
      const db = new Database(dbPath);
      try {
        db.run(
          "INSERT INTO roam_sign_ins(sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
          [guestSignIn, guestHash, "local", "guest-sched", "Guest", "browser", "guest-sched", "Guest Sched", nowMs, nowMs],
        );
      } finally {
        db.close();
      }
      const gc = await ChordWsClient.connect(daemon!.port, `${guestSignIn}.${guestSecret}`);
      try {
        await gc.hello();
        const gThings = (await gc.holdRaw("things", 1, "0000000000000000", {})).holdId;
        await gc.callExpectError(gThings, 0, {
          method: "schedule.cancel",
          taskId: added.taskId,
          reason: "unauthorized",
        });
      } finally {
        gc.close();
        const db2 = new Database(dbPath);
        try {
          db2.run("DELETE FROM roam_sign_ins WHERE sign_in=?", [guestSignIn]);
        } finally {
          db2.close();
        }
        await client!.call(schedThingsHold, 0, { method: "schedule.cancel", taskId: added.taskId, reason: "cleanup" });
      }
    });

    // =========================================================================
    // Phase 3: Sol Edge Notes + Subagents/A2A + Markdown Docs Comments +
    //          Canvas + HTML Widgets + MCP 401/SignIn + /skill: Expansion +
    //          Persistence across SIGKILL (Scenarios 113–154)
    // =========================================================================
    const p3ThingsHold = () => schedThingsHold;

    await run("113. Mentions: numeric durable conversationId resolves real place from web_conversations", async () => {
      const dbPath = join(dataDir, "server", "store.sqlite");
      const db = new Database(dbPath);
      try {
        db.run("INSERT OR REPLACE INTO web_conversations(session, cid) VALUES(?, ?)", [projectId, 987654]);
      } finally {
        db.close();
      }
      // Mismatched caller-supplied placeId must be rejected on first grant!
      await client!.callExpectError(p3ThingsHold(), 0, {
        method: "mentions.card_grant",
        placeId: gitPlaceId,
        conversationId: "987654",
        cardId: "card-webconv-mismatch",
        title: "Mismatch",
        content: "nope",
      });
      // Omitted placeId resolves to projectId from web_conversations!
      const granted = JSON.parse(
        (await client!.call(p3ThingsHold(), 0, {
          method: "mentions.card_grant",
          conversationId: "987654",
          cardId: "card-webconv-ok",
          title: "Numeric",
          content: "resolved-from-sqlite",
        }))!,
      ) as { ok: boolean };
      assert(granted.ok === true, JSON.stringify(granted));
      // Subsequent expand on wrong place must still fail!
      await client!.callExpectError(p3ThingsHold(), 0, {
        method: "mentions.card_expand",
        placeId: gitPlaceId,
        conversationId: "987654",
        cardId: "card-webconv-ok",
      });
      const expOk = JSON.parse(
        (await client!.call(p3ThingsHold(), 0, {
          method: "mentions.card_expand",
          placeId: projectId,
          conversationId: "987654",
          cardId: "card-webconv-ok",
        }))!,
      ) as { available: boolean; content: string };
      assert(expOk.available === true && expOk.content === "resolved-from-sqlite", JSON.stringify(expOk));
    });

    await run("114. Schedule: legacy CodemodeDeadline background timer without roam_scheduled_tasks cancels cleanly", async () => {
      const added = JSON.parse(
        (await client!.call(p3ThingsHold(), 0, { method: "schedule.add", delayMs: 600_000 }))!,
      ) as { ok: boolean; taskId: number };
      assert(added.ok === true && added.taskId > 0, JSON.stringify(added));
      const dbPath = join(dataDir, "server", "store.sqlite");
      const db = new Database(dbPath);
      try {
        db.run("DELETE FROM roam_scheduled_tasks WHERE task_id = ?", [added.taskId]);
      } finally {
        db.close();
      }
      const cancelled = JSON.parse(
        (await client!.call(p3ThingsHold(), 0, { method: "schedule.cancel", taskId: added.taskId, reason: "legacy-clean" }))!,
      ) as { ok: boolean; cancelled: boolean };
      assert(cancelled.ok === true && cancelled.cancelled === true, JSON.stringify(cancelled));
    });

    await run("115. Backup: export creates published .json+.bin slot with no leftover .tmp staging dir", async () => {
      const expTarget = join(tempRoot, "p3-backup-target");
      mkdirSync(expTarget, { recursive: true });
      const bHold = await holdThing(backupKind, backupKind);
      await client!.call(bHold, 5, { type: "folder", settings: { machine: "local", path: expTarget } });
      await client!.call(bHold, 4, true);
      const expRes = JSON.parse((await client!.call(bHold, 6, {}))!) as { device: string; path: string; sessions: number };
      assert(existsSync(expRes.path), `missing backup image: ${expRes.path}`);
      const slotsDir = join(expTarget, `server-${expRes.device}`, "slots");
      assert(existsSync(slotsDir), `missing slots dir: ${slotsDir}`);
      const slotFiles = readdirSync(slotsDir);
      assert(slotFiles.some((f) => f.endsWith(".json")), `expected published .json slot in ${JSON.stringify(slotFiles)}`);
      assert(slotFiles.some((f) => f.endsWith(".bin")), `expected .bin payload in ${JSON.stringify(slotFiles)}`);
      await client!.call(bHold, 4, false);
    });

    await run("116. MCP: HTTP tools/call honors timeoutMs and fails fast on slow tool", async () => {
      const slowUrl = `http://127.0.0.1:${mcp.port}/mcp-slow`;
      await client!.call(p3ThingsHold(), 0, {
        method: "mcp.add_server",
        name: "slow_srv_e2e",
        url: slowUrl,
      });
      const t0 = performance.now();
      await client!.callExpectError(p3ThingsHold(), 0, {
        method: "mcp.call_tool",
        serverName: "slow_srv_e2e",
        toolName: "slow_hang",
        arguments: { delayMs: 2500 },
        timeoutMs: 150,
      });
      const elapsed = performance.now() - t0;
      assert(elapsed < 2000, `expected fast timeout, took ${elapsed.toFixed(0)}ms`);
      await client!.call(p3ThingsHold(), 0, { method: "mcp.remove_server", name: "slow_srv_e2e" });
    });

    // Helper for peer WS broadcast checks on "things".
    const peerB = await ChordWsClient.connect(daemon!.port, ownerToken);
    await peerB.hello();
    const peerBThings = (await peerB.holdRaw("things", 1, "0000000000000000", {})).holdId;
    const waitPeerEvent = async (eventName: string, needle?: string, timeoutMs = 4000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const hit = peerB.stateFrames.find((f) => {
          const ops = f.ops ?? "";
          return ops.includes(`"event":"${eventName}"`) && (!needle || ops.includes(needle));
        });
        if (hit) return hit.ops ?? "";
        await sleep(30);
      }
      throw new Error(`timeout waiting for peer broadcast event '${eventName}'${needle ? ` containing '${needle}'` : ""}`);
    };

    try {
      const subSession = "sess-p3-sub";
      await run("117. Subagents: spawn creates child row with parent linkage and real durable execution", async () => {
        const res = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "subagents.spawn",
            session: subSession,
            name: "researcher",
            conversation: "sub-p3-1",
            parentConversation: "main-p3",
            provider: "openai",
            model: "gpt-4o-mini",
            prompt: "analyze codebase",
          }))!,
        ) as { ok: boolean; conversation: string; parentConversation: string; name: string; status: string; durableConversationId?: number };
        assert(
          res.ok && res.conversation === "sub-p3-1" && res.parentConversation === "main-p3" &&
          typeof res.durableConversationId === "number" && res.durableConversationId > 0,
          JSON.stringify(res),
        );
        const msgs = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.messages", conversation: "sub-p3-1" }))!,
        ) as { messages: Array<{ from: string; text: string; kind: string }> };
        assert(msgs.messages.some((m) => m.text === "analyze codebase" && m.kind === "spawn"), JSON.stringify(msgs));
      });

      await run("118. Subagents: spawn rejects reserved 'main', duplicate active name, and subagent-spawns-subagent", async () => {
        await client!.callExpectError(p3ThingsHold(), 0, { method: "subagents.spawn", session: subSession, name: "main" });
        await client!.callExpectError(p3ThingsHold(), 0, { method: "subagents.spawn", session: subSession, name: "researcher" });
        await client!.callExpectError(p3ThingsHold(), 0, {
          method: "subagents.spawn",
          session: subSession,
          name: "nested",
          callerIsSubagent: true,
        });
      });

      await run("119. Subagents: spawn rejects unoffered model", async () => {
        await client!.callExpectError(p3ThingsHold(), 0, {
          method: "subagents.spawn",
          session: subSession,
          name: "badmodel",
          requestedProvider: "unknown-prov",
          requestedModel: "nope-99",
        });
      });

      await run("120. Subagents: send delivers message and rejects once=true / self-wait", async () => {
        await client!.callExpectError(p3ThingsHold(), 0, {
          method: "subagents.send",
          to: "sub-p3-1",
          from: "main-p3",
          text: "nope",
          once: true,
        });
        await client!.callExpectError(p3ThingsHold(), 0, {
          method: "subagents.send",
          to: "sub-p3-1",
          from: "sub-p3-1",
          text: "deadlock",
          wait: true,
        });
        const ok = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "subagents.send",
            to: "sub-p3-1",
            from: "main-p3",
            author: "main",
            text: "follow-up instructions",
          }))!,
        ) as { ok: boolean };
        assert(ok.ok === true, JSON.stringify(ok));
        const msgs = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.messages", conversation: "sub-p3-1" }))!,
        ) as { messages: Array<{ text: string }> };
        assert(msgs.messages.some((m) => m.text === "follow-up instructions"), JSON.stringify(msgs));
      });

      await run("121. Subagents: working status hides partial text; completed delivers result back to parent", async () => {
        await client!.call(p3ThingsHold(), 0, {
          method: "subagents.spawn",
          session: subSession,
          name: "state-worker",
          conversation: "sub-p3-state",
          parentConversation: "main-p3-state",
          provider: "openai",
          model: "gpt-4o-mini",
        });
        await client!.call(p3ThingsHold(), 0, {
          method: "subagents.status",
          conversation: "sub-p3-state",
          status: "working",
          lastText: "partial-draft-hidden",
        });
        const ansW = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.answer", conversation: "sub-p3-state" }))!,
        ) as { status: string; text: string | null };
        assert(ansW.status === "working" && ansW.text === null, JSON.stringify(ansW));
        const done = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "subagents.status",
            conversation: "sub-p3-state",
            status: "completed",
            lastText: "final-result-p3",
          }))!,
        ) as { ok: boolean; deliveredTo: string };
        assert(done.ok && done.deliveredTo === "main-p3-state", JSON.stringify(done));
        const ansD = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.answer", conversation: "sub-p3-state" }))!,
        ) as { status: string; text: string };
        assert(ansD.status === "completed" && ansD.text === "final-result-p3", JSON.stringify(ansD));
        const pMsgs = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.messages", conversation: "main-p3-state" }))!,
        ) as { messages: Array<{ from: string; text: string; kind: string }> };
        assert(pMsgs.messages.some((m) => m.from === "sub-p3-state" && m.text === "final-result-p3" && m.kind === "result"), JSON.stringify(pMsgs));
      });

      await run("122. Subagents: configure updates subagent provider/model and persists in list", async () => {
        const cfg = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "subagents.configure",
            conversation: "sub-p3-1",
            provider: "openai",
            model: "gpt-4.1",
          }))!,
        ) as { ok: boolean; model: string };
        assert(cfg.ok && cfg.model === "gpt-4.1", JSON.stringify(cfg));
        const list = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.list", session: subSession }))!,
        ) as { rows: Array<{ conversation: string; model: string }> };
        assert(list.rows.some((r) => r.conversation === "sub-p3-1" && r.model === "gpt-4.1"), JSON.stringify(list));
      });

      await run("123. Subagents: cancel propagates recursively to child and grandchild and notifies parent", async () => {
        await client!.call(p3ThingsHold(), 0, {
          method: "subagents.spawn", session: subSession, name: "tree-root",
          conversation: "sub-tree-1", parentConversation: "main-tree",
        });
        const anchors: number[] = [];
        const requests: CapturedLlmReq[] = [];
        for (const depth of [2, 3]) {
          const prompt = "TREE_LIVE_TURN_" + depth;
          llm.enqueue({ slowChunks: 120, slowDelayMs: 100 });
          const spawn = JSON.parse((await client!.call(p3ThingsHold(), 0, {
            method: "subagents.spawn", session: subSession, name: "tree-node-" + depth,
            conversation: "sub-tree-" + depth, parentConversation: "sub-tree-" + (depth - 1),
            prompt, tools: ["read"],
          }))!);
          assert(spawn.anchorTaskId > 0, JSON.stringify(spawn));
          anchors.push(spawn.anchorTaskId);
          const deadline = Date.now() + 5000;
          const live = () => llm.requests.find(r => JSON.stringify(r.messages).includes(prompt) && r.chunksSent > 0);
          while (!live() && Date.now() < deadline) await sleep(20);
          const req = live();
          assert(req && !req.aborted, "missing live descendant " + depth);
          const tools = req!.body.tools as Array<{ function: { name: string } }>;
          assert(tools?.length === 1 && tools[0].function.name === "read", JSON.stringify(tools));
          requests.push(req!);
        }
        const cancelled = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "subagents.cancel",
            conversation: "sub-tree-1",
            reason: "parent-aborted",
          }))!,
        ) as { ok: boolean; cancelled: boolean; cancelledChildren: string[] };
        assert(
          cancelled.ok && cancelled.cancelled &&
          cancelled.cancelledChildren.includes("sub-tree-2") &&
          cancelled.cancelledChildren.includes("sub-tree-3"),
          JSON.stringify(cancelled),
        );
        const deadline = Date.now() + 5000;
        const db = new Database(join(dataDir, "server", "store.sqlite"), { readonly: true });
        try {
          const settled = () => anchors.every(id => db.query("SELECT id FROM tasks WHERE id=? AND status='terminal' AND abort_requested=1").get(id));
          while ((!requests.every(r => r.aborted) || !settled()) && Date.now() < deadline) await sleep(20);
          assert(requests.every(r => r.aborted && r.chunksSent < 120), "live descendant streams were not aborted");
          assert(settled(), "descendant anchors were not aborted");
        } finally {
          db.close();
        }
        const gAns = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.answer", conversation: "sub-tree-3" }))!,
        ) as { status: string; text: string };
        assert(gAns.status === "cancelled" && gAns.text === "parent-aborted", JSON.stringify(gAns));
        const pMsgs = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.messages", conversation: "main-tree" }))!,
        ) as { messages: Array<{ kind: string; text: string }> };
        assert(pMsgs.messages.some((m) => m.kind === "cancelled" && m.text === "parent-aborted"), JSON.stringify(pMsgs));
      });

      await run("124. Subagents: archive releases active name lock and permits respawning same name", async () => {
        const arch = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "subagents.archive", conversation: "sub-p3-1", archived: true }))!,
        ) as { ok: boolean; archived: boolean };
        assert(arch.ok && arch.archived === true, JSON.stringify(arch));
        const respawn = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "subagents.spawn",
            session: subSession,
            name: "researcher",
            conversation: "sub-p3-2",
            parentConversation: "main-p3",
          }))!,
        ) as { ok: boolean; conversation: string };
        assert(respawn.ok && respawn.conversation === "sub-p3-2", JSON.stringify(respawn));
      });

      await run("125. Subagents: Wire v6 broadcasts subagents.spawn and subagents.cancel to peer client", async () => {
        peerB.stateFrames.length = 0;
        await client!.call(p3ThingsHold(), 0, {
          method: "subagents.spawn",
          session: subSession,
          name: "bcast-worker",
          conversation: "sub-bcast-1",
          parentConversation: "main-p3",
        });
        const spEv = await waitPeerEvent("subagents.spawn", "sub-bcast-1");
        assert(spEv.includes("sub-bcast-1"), spEv);
        await client!.call(p3ThingsHold(), 0, {
          method: "subagents.cancel",
          conversation: "sub-bcast-1",
          reason: "bcast-stop",
        });
        const cnEv = await waitPeerEvent("subagents.cancel", "sub-bcast-1");
        assert(cnEv.includes("sub-bcast-1"), cnEv);
      });

      await run("126. A2A: inbox and network fail closed without A2A grant; disabled query and send validation work over Wire v6", async () => {
        await client!.callExpectError(p3ThingsHold(), 0, { method: "a2a.inbox", session: projectId });
        await client!.callExpectError(p3ThingsHold(), 0, { method: "a2a.network", workspace: projectId });
        await client!.callExpectError(p3ThingsHold(), 0, { method: "a2a.send", thing: "pi.agent-to-agent.default", session: sessionA });
        const dis = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "a2a.disabled", thing: "pi.agent-to-agent.default" }))!,
        ) as { disabled: string[] };
        assert(Array.isArray(dis.disabled), JSON.stringify(dis));
      });

      const docId = "doc-p3-plan";
      await run("127. Docs: docs.agent.create and docs.agent.list persist markdown doc with version 1", async () => {
        const created = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "docs.agent.create",
            docId,
            workspaceId: projectId,
            name: "Q3 Plan",
            markdown: "# Q3 Plan\n\nShip the first step.\n\nThen the rest.",
          }))!,
        ) as { ok: boolean; docId: string; version: number };
        assert(created.ok && created.docId === docId && created.version === 1, JSON.stringify(created));
        const listed = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.agent.list", workspaceId: projectId }))!,
        ) as { docs: Array<{ docId: string; name: string; version: number }> };
        assert(listed.docs.some((d) => d.docId === docId && d.version === 1), JSON.stringify(listed));
      });

      await run("128. Docs: docs.agent.read returns exact markdown and version", async () => {
        const r = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.agent.read", docId }))!,
        ) as { ok: boolean; markdown: string; version: number };
        assert(r.ok && r.version === 1 && r.markdown.includes("Ship the first step."), JSON.stringify(r));
      });

      await run("129. Docs: docs.comments.add anchors unique quote to exact UTF-8 byte offsets", async () => {
        const md = "# Q3 Plan\n\nShip the first step.\n\nThen the rest.";
        const c = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "docs.comments.add",
            docId,
            commentId: "cmt-p3-1",
            quote: "first step",
            body: "Which milestone first?",
          }))!,
        ) as { ok: boolean; anchorStart: number; anchorEnd: number; orphaned: boolean };
        const expectedStart = md.indexOf("first step");
        assert(c.ok && !c.orphaned && c.anchorStart === expectedStart && c.anchorEnd === expectedStart + 10, JSON.stringify(c));
      });

      await run("130. Docs: docs.agent.edit bumps version and re-anchors unresolved comment when surrounding text shifts", async () => {
        const edited = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "docs.agent.edit",
            docId,
            edits: [{ old: "# Q3 Plan", new: "# Q3 Extended Launch Plan" }],
          }))!,
        ) as { ok: boolean; version: number; anchoredComments: number; orphanedComments: number };
        assert(edited.ok && edited.version === 2 && edited.anchoredComments === 1 && edited.orphanedComments === 0, JSON.stringify(edited));
        const r = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.agent.read", docId }))!,
        ) as { markdown: string };
        const list = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.comments.list", docId }))!,
        ) as { comments: Array<{ commentId: string; anchorStart: number; orphaned: boolean }> };
        const c1 = list.comments.find((x) => x.commentId === "cmt-p3-1")!;
        assert(!c1.orphaned && c1.anchorStart === r.markdown.indexOf("first step"), JSON.stringify(c1));
      });

      await run("131. Docs: docs.agent.edit rejects ambiguous duplicate substring edits without mutating doc", async () => {
        await client!.callExpectError(p3ThingsHold(), 0, {
          method: "docs.agent.edit",
          docId,
          edits: [{ old: "the", new: "THE" }],
        });
        const r = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.agent.read", docId }))!,
        ) as { version: number };
        assert(r.version === 2, `ambiguous edit bumped version: ${r.version}`);
      });

      await run("132. Docs: docs.agent.edit marks comment orphaned when quoted text is removed", async () => {
        const edited = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "docs.agent.edit",
            docId,
            edits: [{ old: "first step", new: "beta rollout" }],
          }))!,
        ) as { ok: boolean; orphanedComments: number };
        assert(edited.ok && edited.orphanedComments === 1, JSON.stringify(edited));
        const list = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.comments.list", docId }))!,
        ) as { comments: Array<{ commentId: string; orphaned: boolean; anchorStart: number }> };
        const c1 = list.comments.find((x) => x.commentId === "cmt-p3-1")!;
        assert(c1.orphaned === true && c1.anchorStart === -1, JSON.stringify(c1));
      });

      await run("133. Docs: docs.comments.resolve marks resolved=true and includeResolved=false filters it out", async () => {
        const res = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.comments.resolve", commentId: "cmt-p3-1", resolved: true }))!,
        ) as { ok: boolean; resolved: boolean };
        assert(res.ok && res.resolved === true, JSON.stringify(res));
        const openOnly = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.comments.list", docId, includeResolved: false }))!,
        ) as { comments: Array<{ commentId: string }> };
        assert(!openOnly.comments.some((c) => c.commentId === "cmt-p3-1"), JSON.stringify(openOnly));
        const all = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.comments.list", docId, includeResolved: true }))!,
        ) as { comments: Array<{ commentId: string; resolved: boolean; resolvedMs: number | null }> };
        const c1 = all.comments.find((c) => c.commentId === "cmt-p3-1")!;
        assert(c1.resolved === true && typeof c1.resolvedMs === "number", JSON.stringify(c1));
      });

      await run("134. Docs: docs.agent.write replaces full markdown and docs.comments.reanchor restores re-added quote", async () => {
        await client!.call(p3ThingsHold(), 0, { method: "docs.comments.resolve", commentId: "cmt-p3-1", resolved: false });
        const wr = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "docs.agent.write",
            docId,
            markdown: "# Rewritten\n\nBack to the first step again.",
          }))!,
        ) as { ok: boolean; anchoredComments: number };
        assert(wr.ok && wr.anchoredComments === 1, JSON.stringify(wr));
        const re = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "docs.comments.reanchor", docId }))!,
        ) as { ok: boolean; anchored: number; orphaned: number };
        assert(re.ok && re.anchored === 1 && re.orphaned === 0, JSON.stringify(re));
      });

      await run("135. Docs: Wire v6 broadcasts docs.agent.edit and docs.comments.add to peer client", async () => {
        peerB.stateFrames.length = 0;
        await client!.call(p3ThingsHold(), 0, {
          method: "docs.comments.add",
          docId,
          commentId: "cmt-p3-bcast",
          quote: "Rewritten",
          body: "broadcast test",
        });
        const ev = await waitPeerEvent("docs.comments.add");
        assert(ev.includes("cmt-p3-bcast"), ev);
      });

      const boardId = "board-p3-main";
      await run("136. Canvas: canvas.items.add creates items ordered by (z, id) with geometry & bodyJson", async () => {
        const a2 = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "canvas.items.add",
            board: boardId,
            id: "node-top",
            z: 20,
            x: 100,
            y: 200,
            w: 160,
            h: 90,
            bodyJson: JSON.stringify({ label: "Top" }),
          }))!,
        ) as { ok: boolean; id: string; z: number };
        assert(a2.ok && a2.id === "node-top" && a2.z === 20, JSON.stringify(a2));
        await client!.call(p3ThingsHold(), 0, {
          method: "canvas.items.add",
          board: boardId,
          id: "node-base",
          z: 5,
          x: 10,
          y: 20,
          w: 120,
          h: 60,
          bodyJson: JSON.stringify({ label: "Base" }),
        });
        const list = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "canvas.items.list", board: boardId }))!,
        ) as { rows: Array<{ id: string; z: number; x: number; bodyJson: string }> };
        assert(list.rows.length === 2 && list.rows[0].id === "node-base" && list.rows[1].id === "node-top", JSON.stringify(list));
      });

      await run("136a. Canvas rejects invalid geometry without persisting a partial item", async () => {
        await client!.callExpectError(p3ThingsHold(), 0, { method: "canvas.items.add", board: boardId, id: "bad-size", w: -1 });
        const rows = JSON.parse((await client!.call(p3ThingsHold(), 0, { method: "canvas.items.list", board: boardId }))!).rows;
        assert(!rows.some((r: any) => r.id === "bad-size"), "invalid item persisted");
        const above = JSON.parse((await client!.call(p3ThingsHold(), 0, { method: "canvas.items.list", board: boardId, afterZ: rows[0].z }))!).rows;
        assert(above.length === rows.filter((r: any) => r.z > rows[0].z).length, "z-filtered listing");
      });

      await run("137. Canvas: canvas.items.move updates x/y coordinates and preserves z/style/body", async () => {
        const mv = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "canvas.items.move",
            board: boardId,
            id: "node-base",
            x: 55,
            y: 77,
          }))!,
        ) as { ok: boolean; found: boolean; x: number; y: number };
        assert(mv.ok && mv.found && mv.x === 55 && mv.y === 77, JSON.stringify(mv));
        const list = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "canvas.items.list", board: boardId }))!,
        ) as { rows: Array<{ id: string; z: number; x: number; y: number; bodyJson: string }> };
        const base = list.rows.find((r) => r.id === "node-base")!;
        assert(base.x === 55 && base.y === 77 && base.z === 5 && base.bodyJson.includes("Base"), JSON.stringify(base));
      });

      await run("138. Canvas: Wire v6 broadcasts canvas.items.add and canvas.items.move to peer client", async () => {
        peerB.stateFrames.length = 0;
        await client!.call(p3ThingsHold(), 0, {
          method: "canvas.items.add",
          board: boardId,
          id: "node-bcast",
          z: 30,
          x: 1,
          y: 2,
          w: 50,
          h: 50,
        });
        assert((await waitPeerEvent("canvas.items.add")).includes("node-bcast"));
        await client!.call(p3ThingsHold(), 0, {
          method: "canvas.items.move",
          board: boardId,
          id: "node-bcast",
          x: 99,
          y: 88,
        });
        assert((await waitPeerEvent("canvas.items.move")).includes("99"));
      });

      await run("139. Canvas: canvas.items.remove deletes item and broadcasts removal to peer client", async () => {
        peerB.stateFrames.length = 0;
        const rm = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "canvas.items.remove", board: boardId, id: "node-bcast" }))!,
        ) as { ok: boolean; removed: boolean };
        assert(rm.ok && rm.removed === true, JSON.stringify(rm));
        assert((await waitPeerEvent("canvas.items.remove")).includes("node-bcast"));
        const list = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "canvas.items.list", board: boardId }))!,
        ) as { rows: Array<{ id: string }> };
        assert(!list.rows.some((r) => r.id === "node-bcast"), JSON.stringify(list));
      });

      const widgetId = "hw-p3-card";
      await run("140. HTML Widgets: html_widgets.versions.write increments version and returns sandbox='allow-scripts'", async () => {
        const v1 = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "html_widgets.versions.write",
            widget: widgetId,
            html: "<div id='a'>v1</div>",
          }))!,
        ) as { version: number; sandbox: string };
        const v2 = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, {
            method: "html_widgets.versions.write",
            widget: widgetId,
            html: "<div id='a'>v2</div><script>window.__ok=1;</script>",
          }))!,
        ) as { version: number; sandbox: string };
        assert(v1.version === 1 && v2.version === 2 && v2.sandbox === "allow-scripts", JSON.stringify({ v1, v2 }));
      });

      await run("140a. Empty widget HTML fails without consuming a version", async () => {
        await client!.callExpectError(p3ThingsHold(), 0, { method: "html_widgets.versions.write", widget: widgetId, html: "" });
        const meta = JSON.parse((await client!.call(p3ThingsHold(), 0, { method: "html_widgets.meta.get", widget: widgetId }))!);
        assert(meta.latestVersion === 2, "rejected write changed the latest version");
      });

      await run("141. HTML Widgets: html_widgets.versions.get returns stored HTML with strict sandbox CSP", async () => {
        const g = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "html_widgets.versions.get", widget: widgetId, version: 2 }))!,
        ) as { found: boolean; html: string; sandbox: string; csp: string };
        assert(g.found && g.html.includes("v2") && g.sandbox === "allow-scripts" && g.csp.includes("connect-src 'none'"), JSON.stringify(g));
      });

      await run("142. HTML Widgets: html_widgets.meta.get reports latestVersion, byteLength, hasInlineScript, errorCount", async () => {
        const m = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "html_widgets.meta.get", widget: widgetId }))!,
        ) as { found: boolean; latestVersion: number; byteLength: number; hasInlineScript: boolean; errorCount: number };
        assert(m.found && m.latestVersion === 2 && m.byteLength > 10 && m.hasInlineScript === true && m.errorCount === 0, JSON.stringify(m));
      });

      await run("143. HTML Widgets: html_widgets.errors.report and errors.list persist widget runtime errors", async () => {
        await client!.call(p3ThingsHold(), 0, {
          method: "html_widgets.errors.report",
          widget: widgetId,
          version: 2,
          errorsJson: JSON.stringify(["ReferenceError: x is not defined"]),
          name: "card",
        });
        const errs = JSON.parse(
          (await client!.call(p3ThingsHold(), 0, { method: "html_widgets.errors.list", widget: widgetId }))!,
        ) as { errors: Array<{ version: number; errorsJson: string }> };
        assert(errs.errors.some((e) => e.version === 2 && e.errorsJson.includes("ReferenceError")), JSON.stringify(errs));
      });

      await run("144. HTML Widgets: Wire v6 broadcasts html_widgets.versions.write to peer client", async () => {
        peerB.stateFrames.length = 0;
        await client!.call(p3ThingsHold(), 0, {
          method: "html_widgets.versions.write",
          widget: widgetId,
          html: "<div>v3-broadcast</div>",
        });
        const ev = await waitPeerEvent("html_widgets.versions.write");
        assert(ev.includes(widgetId) && ev.includes("\"version\":3"), ev);
      });

      let authMcpId = "";
      await run("145. MCP: HTTP 401 on refresh transitions server status to signIn with problem field", async () => {
        mcp401Mode = true;
        const healthyUrl = `http://127.0.0.1:${mcp.port}/mcp`;
        const made = JSON.parse(
          (await client!.call(await workspace(projectId), 1, { kind: "pi.mcp.server", name: "OAuth401Srv", input: { transport: { kind: "http", url: healthyUrl } } }))!,
        ) as { thing: string };
        authMcpId = made.thing;
        const mHold = await holdThing("pi.mcp.server", authMcpId);
        await client!.callExpectError(mHold, 3, { transport: { kind: "http", url: `http://127.0.0.1:${mcp.port}/mcp-401` } });
        const st = JSON.parse((await client!.hold("pi.mcp.server", { thing: authMcpId })).members.get(7)!) as McpStatus;
        assert(st.kind === "signIn" && hasMcpProblem(st, "signInNeeded") && st.problem!.details.includes("401"), `expected signIn with problem, got ${JSON.stringify(st)}`);
      });

      await run("146. MCP: HTTP server recovers from signIn back to connected after 401 clears", async () => {
        mcp401Mode = false;
        const mHold = await holdThing("pi.mcp.server", authMcpId);
        await client!.call(mHold, 3, { transport: { kind: "http", url: `http://127.0.0.1:${mcp.port}/mcp-401` } });
        const st = JSON.parse((await client!.hold("pi.mcp.server", { thing: authMcpId })).members.get(7)!) as { kind: string };
        assert(st.kind === "connected", JSON.stringify(st));
      });

      await run("147. MCP: HTTP 401 on tool call transitions status to signIn with problem field", async () => {
        mcp401Mode = true;
        const mHold = await holdThing("pi.mcp.server", authMcpId);
        await client!.callExpectError(mHold, 0, { tool: "harvest", arguments: { fruit: "pear" } });
        const st = JSON.parse((await client!.hold("pi.mcp.server", { thing: authMcpId })).members.get(7)!) as McpStatus;
        assert(st.kind === "signIn" && hasMcpProblem(st, "signInNeeded") && st.problem!.details.includes("401"), JSON.stringify(st));
        mcp401Mode = false;
        await client!.call(await workspace(projectId), 3, { thing: authMcpId });
      });

      await run("148. Prompt: /skill:<name> expands skill SKILL.md body and args into live LLM request", async () => {
        const skDir = join(customWs, ".agents", "skills", "p3-expand");
        mkdirSync(skDir, { recursive: true });
        writeFileSync(
          join(skDir, "SKILL.md"),
          "---\nname: p3-expand\ndescription: P3 expansion check\n---\nSKILL_BODY_MARKER_8842\n",
        );
        try {
          const reqStart = llm.requests.length;
          await pluginTurn("/skill:p3-expand target-env", "Skill ok.");
          const body = JSON.stringify(llm.requests.slice(reqStart));
          assert(body.includes("SKILL_BODY_MARKER_8842") && body.includes("target-env"), body.slice(0, 600));
        } finally {
          rmSync(join(customWs, ".agents"), { recursive: true, force: true });
        }
      });

      await run("149. Prompt: prompt.instructions CRUD persists over Wire v6", async () => {
        const inst = JSON.parse(
          (await client!.call(await workspace(projectId), 1, { kind: "pi.prompt.instructions", name: "P3Rules", input: { text: "Rule 1: concise" } }))!,
        ) as { thing: string };
        const iHold = await holdThing("pi.prompt.instructions", inst.thing);
        await client!.call(iHold, 0, { text: "Rule 1: crisp & verified" });
        const snap = await client!.hold("pi.prompt.instructions", { thing: inst.thing });
        assert((snap.members.get(1) ?? "").includes("crisp & verified"), snap.members.get(1) ?? "");
        await client!.call(await workspace(projectId), 3, { thing: inst.thing });
      });

      await run("150. Prompt: denied pi.prompt.skills policy blocks /skill:<name> expansion into LLM request", async () => {
        const polDir = join(tempRoot, "p3-pol-deny");
        const polFile = join(tempRoot, "p3-pol.json");
        const polWs = join(wsBase, "p3-pol-ws");
        mkdirSync(polDir, { recursive: true });
        mkdirSync(join(polWs, ".agents", "skills", "blocked-sk"), { recursive: true });
        writeFileSync(polFile, JSON.stringify({ plugins: { deny: ["pi.prompt.skills"] } }));
        chmodSync(polFile, 0o600);
        writeFileSync(join(polWs, ".agents", "skills", "blocked-sk", "SKILL.md"), "---\nname: blocked-sk\ndescription: Denied\n---\nBLOCKED_SKILL_9911\n");
        const pd = await startDaemonWithReadyFd(
          bin,
          ["--dir", polDir, "--home", fakeHome, "--port", "0", "--policy", polFile],
          baseEnv,
        );
        try {
          const minted = JSON.parse(await unixExchange(join(polDir, "server.sock"), { kind: "owner-link" })) as { token: string };
          const login = await fetch(`http://127.0.0.1:${pd.port}/_pi-roam/sign-in/owner/`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: minted.token }),
          });
          assert(login.status === 200, `policy login failed: ${login.status}`);
          const { token: pTok } = (await login.json()) as { token: string };
          const pc = await ChordWsClient.connect(pd.port, pTok);
          try {
            await pc.hello();
            const homePol = await pc.hold("pi.things.workspace", { workspace: "home" });
            const made = JSON.parse(
              (await pc.call(homePol.holdId, 2, {
                kind: "pi.sessions.session",
                name: "Denied Skill Chat",
                input: {
                  model: { provider: "openai", model: "gpt-4o-mini", thinking: "off" },
                  location: { kind: "folder", location: { machine: "local", folder: polWs } },
                },
              }))!,
            ) as { workspace: string };
            const conv = await pc.hold("pi.sessions.agent-conversation", { session: made.workspace, conversation: "1" });
            const reqStart = llm.requests.length;
            llm.enqueue({ text: "Blocked ok." });
            await pc.call(conv.holdId, 2, { parts: ["/skill:blocked-sk arg"], to: "agent" });
            await pc.waitForMember<{ entries: unknown[] }>(conv.holdId, 1, (v) => JSON.stringify(v).includes("Blocked ok."), 12000);
            const sent = JSON.stringify(llm.requests.slice(reqStart));
            assert(!sent.includes("BLOCKED_SKILL_9911"), `denied skill leaked into LLM prompt: ${sent.slice(0, 400)}`);
          } finally {
            pc.close();
          }
        } finally {
          runCli(bin, ["stop", "--dir", polDir], baseEnv, 4000);
          await waitForExit(pd.proc, 3000);
        }
      });

      await run("151. Persistence: subagents, docs comments, canvas items, and html_widgets survive SIGKILL restart", async () => {
        peerB.close();
        client!.close();
        client = null;
        daemon!.proc.kill("SIGKILL");
        await waitForExit(daemon!.proc, 4000);
        daemon = await startDaemonWithReadyFd(
          bin,
          ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
          baseEnv,
        );
        client = await ChordWsClient.connect(daemon.port, ownerToken);
        await client.hello();
        const th = (await client.holdRaw("things", 1, "0000000000000000", {})).holdId;
        schedThingsHold = th;
        const sList = JSON.parse((await client.call(th, 0, { method: "subagents.list", session: subSession }))!) as { rows: Array<{ conversation: string }> };
        assert(sList.rows.some((r) => r.conversation === "sub-p3-2"), JSON.stringify(sList));
        const dList = JSON.parse((await client.call(th, 0, { method: "docs.comments.list", docId }))!) as { comments: Array<{ commentId: string }> };
        assert(dList.comments.some((c) => c.commentId === "cmt-p3-1"), JSON.stringify(dList));
        const cList = JSON.parse((await client.call(th, 0, { method: "canvas.items.list", board: boardId }))!) as { rows: Array<{ id: string }> };
        assert(cList.rows.some((r) => r.id === "node-base"), JSON.stringify(cList));
        const wMeta = JSON.parse((await client.call(th, 0, { method: "html_widgets.meta.get", widget: widgetId }))!) as { latestVersion: number; errorCount: number };
        assert(wMeta.latestVersion === 3 && wMeta.errorCount === 1, JSON.stringify(wMeta));
      });

      await run("152. Search & Archive: archived/removed things stay excluded while search.matches finds persisted entry", async () => {
        const th = schedThingsHold;
        const active = JSON.parse((await client!.call(th, 0, { placeId: projectId }))!) as Array<{ id: string; state?: string }>;
        assert(Array.isArray(active) && active.every((t) => t.state !== "archived"), JSON.stringify(active));
        const sr = JSON.parse((await client!.call(th, 0, { method: "search.matches", query: "marmalade", limit: 10 }))!) as { hits: unknown[] };
        assert(Array.isArray(sr.hits) && JSON.stringify(sr.hits).includes("quince marmalade"), JSON.stringify(sr));
      });

      await run("153. Things: workspace metadata update preserves id and place across peer hold", async () => {
        const th = schedThingsHold;
        const created = JSON.parse(
          (await client!.call(th, 1, { method: "things.create", placeId: projectId, kind: "note", title: "MoveMe", body: "p3" }))!,
        ) as { id: string; placeId: string; title: string };
        const upd = JSON.parse(
          (await client!.call(th, 3, { id: created.id, title: "MovedDone" }))!,
        ) as { id: string; title: string; placeId?: string };
        assert(upd.id === created.id && upd.title === "MovedDone", JSON.stringify(upd));
      });

      await run("World views filter native records by workspace and kind", async () => {
        const params = { workspace: projectId, kind: "marrow.things.note", from: "here" };
        const rows = await rowsOf("pi.things.things-list", params);
        const note = rows.find((row: any) => row.name === "MovedDone");
        assert(note?.thing && rows.every((row: any) => row.kind === params.kind), JSON.stringify(rows));
        const elsewhere = await rowsOf("pi.things.things-list", { ...params, workspace: "home" });
        assert(!elsewhere.some((row: any) => row.thing === note.thing), "note escaped its workspace");
      });

      await run("154. Durable Resume: schedule timers stay intact across SIGKILL restart", async () => {
        const th = schedThingsHold;
        const added = JSON.parse(
          (await client!.call(th, 0, { method: "schedule.add", delayMs: 900_000 }))!,
        ) as { taskId: number };
        client!.close();
        client = null;
        daemon!.proc.kill("SIGKILL");
        await waitForExit(daemon!.proc, 4000);
        daemon = await startDaemonWithReadyFd(
          bin,
          ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
          baseEnv,
        );
        client = await ChordWsClient.connect(daemon.port, ownerToken);
        await client.hello();
        const th2 = (await client.holdRaw("things", 1, "0000000000000000", {})).holdId;
        schedThingsHold = th2;
        const list = JSON.parse((await client.call(th2, 0, { method: "schedule.list" }))!) as { schedules: Array<{ taskId: number }> };
        assert(list.schedules.some((s) => s.taskId === added.taskId), `timer lost across SIGKILL: ${JSON.stringify(list)}`);
        await client.call(th2, 0, { method: "schedule.cancel", taskId: added.taskId, reason: "cleanup-p3" });
      });

      // =========================================================================
      // Security & Parity Audit Fixes (Scenarios 155–160)
      // =========================================================================
      await run("155. Subagents: spawn with prompt executes a REAL live durable LLM turn and delivers result to parent", async () => {
        const reqBefore = llm.requests.length;
        const deniedPath = join(fakeHome, "subagent-denied-write");
        llm.enqueue({ toolCalls: [{ id: "deny_write", name: "write", args: { path: deniedPath, content: "forbidden" } }] });
        llm.enqueue({ text: "restricted answer" });
        const sp = JSON.parse(
          (await client!.call(schedThingsHold, 0, {
            method: "subagents.spawn",
            session: subSession,
            name: "live-runner",
            conversation: "sub-live-turn-1",
            parentConversation: "main-live-turn-1",
            provider: "openai",
            model: "gpt-4o-mini",
            prompt: "LIVE_SUBAGENT_PROMPT_882",
            tools: [],
          }))!,
        ) as { ok: boolean; durableConversationId?: number; anchorTaskId?: number };
        assert(sp.ok && (sp.durableConversationId ?? 0) > 0 && (sp.anchorTaskId ?? 0) > 0, JSON.stringify(sp));
        const deadline = Date.now() + 8000;
        let done = false;
        let finalAns = "";
        while (Date.now() < deadline) {
          const ans = JSON.parse(
            (await client!.call(schedThingsHold, 0, { method: "subagents.answer", conversation: "sub-live-turn-1" }))!,
          ) as { status: string; text: string | null };
          if (ans.status === "completed" && ans.text) {
            done = true;
            finalAns = ans.text;
            break;
          }
          if (ans.status === "failed") {
            throw new Error(`live subagent turn failed: ${JSON.stringify(ans)}`);
          }
          await sleep(50);
        }
        assert(done, "timed out waiting for real live subagent turn completion");
        assert(llm.requests.length > reqBefore, "mock LLM server never received subagent request");
        assert(!existsSync(deniedPath), "provider-injected write escaped tools: []");
        assert(finalAns.includes("restricted answer"), finalAns);
        const tools = llm.requests[reqBefore].body.tools;
        assert(tools == null || (Array.isArray(tools) && tools.length === 0), "tools: [] enabled tools " + JSON.stringify(tools));
        assert(
          JSON.stringify(llm.requests.slice(reqBefore)).includes("LIVE_SUBAGENT_PROMPT_882"),
          "mock LLM request did not contain subagent prompt",
        );
        const pMsgs = JSON.parse(
          (await client!.call(schedThingsHold, 0, { method: "subagents.messages", conversation: "main-live-turn-1" }))!,
        ) as { messages: Array<{ from: string; kind: string; text: string }> };
        assert(
          pMsgs.messages.some((m) => m.from === "sub-live-turn-1" && m.kind === "result" && m.text === finalAns),
          `parent never received live subagent result: ${JSON.stringify(pMsgs)}`,
        );
        const dbPath = join(dataDir, "server", "store.sqlite");
        const db = new Database(dbPath, { readonly: true });
        try {
          assert(db.query("SELECT id FROM tasks WHERE id=? AND status='terminal' AND abort_requested=0").get(sp.anchorTaskId!), "subagent anchor still active");
          const conv = db.query("SELECT id FROM conversations WHERE id = ?").get(sp.durableConversationId!);
          assert(conv !== null, `missing durable conversation row ${sp.durableConversationId}`);
        } finally {
          db.close();
        }
      });

      await run("Subagents: rejected durable mapping does not launch a worker or leave an anchor", async () => {
        const db = new Database(join(dataDir, "server", "store.sqlite"));
        try {
          db.run("PRAGMA busy_timeout=5000");
          db.run("CREATE TRIGGER reject_mapping BEFORE INSERT ON roam_subagent_durable WHEN NEW.conversation='mapping-denied' BEGIN SELECT RAISE(ABORT, 'mapping refused'); END");
          await client!.callExpectError(p3ThingsHold(), 0, {
            method: "subagents.spawn", session: subSession, name: "mapping-denied",
            conversation: "mapping-denied", prompt: "MAPPING_MUST_FAIL",
          });
          assert(!db.query("SELECT id FROM conversations WHERE record LIKE '%mapping-denied%'").get(), "unmapped conversation committed");
          assert(!llm.requests.some(r => JSON.stringify(r.messages).includes("MAPPING_MUST_FAIL")), "unmapped turn launched");
        } finally {
          db.run("DROP TRIGGER IF EXISTS reject_mapping");
          db.close();
        }
      });

      await run("156. Docs: docs.agent.create registers in rs_things and enforces atomic expectedRevision + web reanchor", async () => {
        const th = schedThingsHold;
        const rDocId = "doc-sec-rev-1";
        const created = JSON.parse(
          (await client!.call(th, 0, {
            method: "docs.agent.create",
            docId: rDocId,
            workspaceId: projectId,
            name: "RevDoc",
            markdown: "# Title\n\nKeep unique marker.\n\nFooter.",
          }))!,
        ) as { ok: boolean; version: number };
        assert(created.ok && created.version === 1, JSON.stringify(created));
        const dbPath = join(dataDir, "server", "store.sqlite");
        const db = new Database(dbPath, { readonly: true });
        try {
          const row = db.query("SELECT kind, workspace_id FROM rs_things WHERE id = ? AND removed = 0").get(rDocId) as { kind: string; workspace_id: string } | null;
          assert(row && row.kind === "pi.markdown-documents.document" && row.workspace_id === projectId, JSON.stringify(row));
        } finally {
          db.close();
        }
        await client!.call(th, 0, {
          method: "docs.comments.add",
          docId: rDocId,
          commentId: "cmt-rev-1",
          quote: "unique marker",
          body: "watch reanchor",
        });
        // Stale expectedRevision must fail atomically without changing version
        await client!.callExpectError(th, 0, {
          method: "docs.agent.edit",
          docId: rDocId,
          expectedRevision: 99,
          edits: [{ old: "# Title", new: "# Wrong" }],
        });
        const okEdit = JSON.parse(
          (await client!.call(th, 0, {
            method: "docs.agent.write",
            docId: rDocId,
            expectedRevision: 1,
            markdown: "# New\n\nExtra prefix before unique marker.\n\nFooter.",
          }))!,
        ) as { ok: boolean; version: number; anchoredComments: number };
        assert(okEdit.ok && okEdit.version === 2 && okEdit.anchoredComments === 1, JSON.stringify(okEdit));
        // Ordinary web write also enforces expectedRevision AND reanchors/orphans comments
        const dHold = await holdThing("pi.markdown-documents.document", rDocId);
        await client!.callExpectError(dHold, 3, {
          expectedRevision: 1,
          markdown: "# Stale Web",
        });
        await client!.call(dHold, 3, {
          expectedRevision: 2,
          markdown: "# Web Updated\n\nMarker removed entirely.",
        });
        const cList = JSON.parse(
          (await client!.call(th, 0, { method: "docs.comments.list", docId: rDocId }))!,
        ) as { comments: Array<{ commentId: string; orphaned: boolean }> };
        const c1 = cList.comments.find((c) => c.commentId === "cmt-rev-1")!;
        assert(c1.orphaned === true, `ordinary web write failed to orphan comment: ${JSON.stringify(c1)}`);
      });

      await run("157. MCP: fast non-timeout HTTP 500 preserves real error instead of Timeout", async () => {
        const errUrl = `http://127.0.0.1:${mcp.port}/mcp-500-tool`;
        await client!.call(schedThingsHold, 0, {
          method: "mcp.add_server",
          name: "err500_srv_e2e",
          url: errUrl,
        });
        let caughtMsg = "";
        try {
          await client!.call(schedThingsHold, 0, {
            method: "mcp.call_tool",
            serverName: "err500_srv_e2e",
            toolName: "explode",
            arguments: {},
            timeoutMs: 5000,
          });
          throw new Error("expected HTTP 500 tool error");
        } catch (err) {
          caughtMsg = err instanceof Error ? err.message : String(err);
        }
        assert(!caughtMsg.toLowerCase().includes("timeout"), `HTTP 500 was misclassified as Timeout: ${caughtMsg}`);
        assert(caughtMsg.includes("500"), `expected real HTTP 500 error, got: ${caughtMsg}`);
        await client!.call(schedThingsHold, 0, { method: "mcp.remove_server", name: "err500_srv_e2e" });
      });

      await run("158. Safety: things.create rejects missing/archived place with zero orphan durable conversations", async () => {
        const dbPath = join(dataDir, "server", "store.sqlite");
        const countConvs = () => {
          const db = new Database(dbPath, { readonly: true });
          try {
            const r = db.query("SELECT COUNT(*) AS n FROM conversations").get() as { n: number };
            return r.n;
          } finally {
            db.close();
          }
        };
        await client!.call(schedThingsHold, 1, { method: "things.create", id: "reserved-p3", title: "Existing" });
        const before = countConvs();
        for (const args of [{ id: "reserved-p3" }, { id: "bad/id" }, { title: "   " }]) {
          await client!.callExpectError(schedThingsHold, 1, { method: "things.create", kind: "conversation", ...args });
        }
        await client!.callExpectError(schedThingsHold, 1, {
          method: "things.create",
          kind: "conversation",
          placeId: "place-does-not-exist-999",
          title: "ShouldFail",
        });
        const after = countConvs();
        assert(after === before, `things.create leaked orphan conversation(s): before=${before} after=${after}`);
      });

      const placeA = "sec-place-alpha";
      const placeB = "sec-place-beta";
      let aliceWs: ChordWsClient | null = null;
      let bobWs: ChordWsClient | null = null;
      let aHold = 0;
      let bHold = 0;
      try {
        await run("159. Security: cross-place authz rejects non-owner reads/writes even with spoofed placeId", async () => {
          const plHold = (await client!.holdRaw("places", 1, "0000000000000000", {})).holdId;
          await client!.call(plHold, 1, {
            method: "places.create",
            id: placeA,
            name: "Alpha Place",
            directory: fakeHome,
          });
          await client!.call(plHold, 1, {
            method: "places.create",
            id: placeB,
            name: "Beta Place",
            directory: fakeHome,
          });

          const aliceSecret = "alice-sec-tok-" + Date.now();
          const bobSecret = "bob-sec-tok-" + Date.now();
          const aliceToken = `si-alice-sec.${aliceSecret}`;
          const bobToken = `si-bob-sec.${bobSecret}`;
          const aliceHash = createHash("sha256").update(aliceSecret).digest("hex");
          const bobHash = createHash("sha256").update(bobSecret).digest("hex");
          const dbPath = join(dataDir, "server", "store.sqlite");
          const db = new Database(dbPath);
          const now = Date.now();
          try {
            db.run("INSERT OR REPLACE INTO roam_sign_ins(sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
              ["si-alice-sec", aliceHash, "local", "alice", "alice-ws", "browser", "alice_sec", "Alice", now, now]);
            db.run("INSERT OR REPLACE INTO roam_sign_ins(sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
              ["si-bob-sec", bobHash, "local", "bob", "bob-ws", "browser", "bob_sec", "Bob", now, now]);
            db.run("CREATE TABLE IF NOT EXISTS roam_place_roles (principal TEXT NOT NULL, place_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (principal, place_id)) STRICT;");
            db.run("INSERT OR REPLACE INTO roam_place_roles(principal, place_id, role) VALUES(?, ?, ?)", ["alice_sec", placeA, "member"]);
            db.run("INSERT OR REPLACE INTO roam_place_roles(principal, place_id, role) VALUES(?, ?, ?)", ["bob_sec", placeB, "member"]);
          } finally {
            db.close();
          }

          // Restart daemon so roam_place_roles are loaded cleanly into RoamAdmission.
          client!.close();
          client = null;
          daemon!.proc.kill("SIGKILL");
          await waitForExit(daemon!.proc, 4000);
          daemon = await startDaemonWithReadyFd(
            bin,
            ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
            baseEnv,
          );
          client = await ChordWsClient.connect(daemon.port, ownerToken);
          await client.hello();
          schedThingsHold = (await client.holdRaw("things", 1, "0000000000000000", {})).holdId;

          aliceWs = await ChordWsClient.connect(daemon.port, aliceToken);
          bobWs = await ChordWsClient.connect(daemon.port, bobToken);
          await aliceWs.hello();
          await bobWs.hello();
          aHold = (await aliceWs.holdRaw("things", 1, "0000000000000000", {})).holdId;
          bHold = (await bobWs.holdRaw("things", 1, "0000000000000000", {})).holdId;

          const aThing = "sec-alpha-list-row";
          const bThing = "sec-beta-list-row";
          await aliceWs.call(aHold, 0, { method: "things.create", id: aThing, placeId: placeA, title: "Alpha note" });
          await bobWs.call(bHold, 0, { method: "things.create", id: bThing, placeId: placeB, title: "Beta note" });
          for (const [contract, visible, hidden] of [["places", placeA, placeB], ["things", aThing, bThing]]) {
            const { holdId, frame } = await aliceWs.holdRaw(contract, 1, "0000000000000000", {});
            assert(frame.kind === "bound", JSON.stringify(frame));
            const rows = JSON.parse(frame.holds[0].members.get(0)!) as { id: string }[];
            assert(rows.some(row => row.id === visible) && rows.every(row => row.id !== hidden), JSON.stringify(rows));
            aliceWs.release(holdId);
          }
          const allThings = JSON.parse((await aliceWs.call(aHold, 0, { method: "things.list" }))!) as { id: string }[];
          assert(allThings.some(row => row.id === aThing) && allThings.every(row => row.id !== bThing), JSON.stringify(allThings));
          const restricted = JSON.parse((await aliceWs.call(aHold, 0, { method: "things.list", placeId: placeB }))!);
          assert(restricted.length === 0, JSON.stringify(restricted));

          // Bob creates resources in placeB
          await bobWs.call(bHold, 0, { method: "docs.agent.create", docId: "doc-beta-1", placeId: placeB, workspaceId: placeB, name: "BetaDoc", markdown: "# Beta Secret" });
          await bobWs.call(bHold, 0, { method: "docs.comments.add", docId: "doc-beta-1", placeId: placeB, commentId: "cmt-beta-1", quote: "Beta Secret", body: "private" });
          await bobWs.call(bHold, 0, { method: "canvas.items.add", board: "board-beta-1", placeId: placeB, id: "ci-1", z: 1, x: 0, y: 0, w: 10, h: 10 });
          await bobWs.call(bHold, 0, { method: "html_widgets.versions.write", widget: "hw-beta-1", placeId: placeB, html: "<div>beta-secret</div>" });
          const child = JSON.parse((await bobWs.call(bHold, 0, {
            method: "subagents.spawn", session: "sess-beta", placeId: placeB, name: "beta-agent",
            conversation: "sa-beta-1", parentConversation: "beta-inbox", prompt: "BETA_PRIVATE", tools: [],
          }))!);
          assert(child.durableConversationId > 0, JSON.stringify(child));
          await bobWs.call(bHold, 0, { method: "subagents.messages", conversation: "beta-inbox" });
          await bobWs.call(bHold, 0, { method: "chat.history", conversationId: child.durableConversationId });
          for (const method of ["chat.history", "chat.abort"]) {
            for (const scope of [{}, { placeId: placeA }]) {
              await aliceWs.callExpectError(aHold, 0, { method, conversationId: child.durableConversationId, ...scope });
            }
          }
          await aliceWs.callExpectError(aHold, 0, { method: "subagents.messages", conversation: "beta-inbox", placeId: placeA });
          await aliceWs.callExpectError(aHold, 0, { method: "things.create", kind: "conversation", placeId: placeB });
          const docs = JSON.parse((await aliceWs.call(aHold, 0, { method: "docs.agent.list", placeId: placeA }))!);
          assert(docs.docs.every((doc: { workspaceId: string }) => doc.workspaceId === placeA), JSON.stringify(docs));

          // Alice (member ONLY of placeA) tries cross-place read/write even spoofing placeId: placeA!
          await aliceWs.callExpectError(aHold, 0, { method: "docs.agent.read", docId: "doc-beta-1", placeId: placeA });
          await aliceWs.callExpectError(aHold, 0, { method: "docs.agent.edit", docId: "doc-beta-1", placeId: placeA, edits: [{ old: "Beta", new: "Hacked" }] });
          await aliceWs.callExpectError(aHold, 0, { method: "docs.comments.resolve", commentId: "cmt-beta-1", placeId: placeA, resolved: true });
          await aliceWs.callExpectError(aHold, 0, { method: "canvas.items.list", board: "board-beta-1", placeId: placeA });
          await aliceWs.callExpectError(aHold, 0, { method: "canvas.items.move", board: "board-beta-1", placeId: placeA, id: "ci-1", x: 99, y: 99 });
          await aliceWs.callExpectError(aHold, 0, { method: "canvas.items.remove", board: "board-beta-1", placeId: placeA, id: "ci-1" });
          await aliceWs.callExpectError(aHold, 0, { method: "html_widgets.versions.get", widget: "hw-beta-1", placeId: placeA, version: 1 });
          await aliceWs.callExpectError(aHold, 0, { method: "html_widgets.versions.write", widget: "hw-beta-1", placeId: placeA, html: "<div/>" });
          await aliceWs.callExpectError(aHold, 0, { method: "html_widgets.errors.report", widget: "hw-beta-1", placeId: placeA, version: 1, errorsJson: "[]" });
          await aliceWs.callExpectError(aHold, 0, { method: "subagents.answer", conversation: "sa-beta-1", placeId: placeA });
          await aliceWs.callExpectError(aHold, 0, { method: "subagents.messages", conversation: "sa-beta-1", placeId: placeA });
          await aliceWs.callExpectError(aHold, 0, { method: "subagents.cancel", conversation: "sa-beta-1", placeId: placeA });
          await aliceWs.callExpectError(aHold, 0, { method: "subagents.send", to: "sa-beta-1", placeId: placeA, text: "spoof" });
        });

        await run("160. Security: cross-place plugin mutation broadcasts never leak to unauthorized WS clients", async () => {
          assert(aliceWs !== null && bobWs !== null, "aliceWs/bobWs not connected from scenario 159");
          aliceWs!.stateFrames.length = 0;
          client!.stateFrames.length = 0;
          await bobWs!.call(bHold, 0, { method: "docs.comments.add", docId: "doc-beta-1", placeId: placeB, commentId: "cmt-beta-leak", quote: "Beta Secret", body: "top secret beta" });
          await bobWs!.call(bHold, 0, { method: "canvas.items.add", board: "board-beta-1", placeId: placeB, id: "ci-leak", z: 2, x: 5, y: 5, w: 20, h: 20 });
          await bobWs!.call(bHold, 0, { method: "html_widgets.versions.write", widget: "hw-beta-1", placeId: placeB, html: "<div>beta-leak-v2</div>" });
          await bobWs!.call(bHold, 0, { method: "subagents.spawn", session: "sess-beta", placeId: placeB, name: "beta-leak-agent", conversation: "sa-beta-leak" });
          await bobWs!.call(bHold, 1, { method: "things.create", kind: "conversation", title: "BetaPrivateThing", placeId: placeB });
          // Wait for the owner's placeB broadcasts.
          const start = Date.now();
          while (Date.now() - start < 4000) {
            const allOps = client!.stateFrames.map((f) => f.ops).join("\n");
            if (
              allOps.includes("cmt-beta-leak") &&
              allOps.includes("ci-leak") &&
              allOps.includes("hw-beta-1") &&
              allOps.includes("sa-beta-leak") && allOps.includes("BetaPrivateThing")
            ) {
              break;
            }
            await sleep(30);
          }
          const ownerOps = client!.stateFrames.map((f) => f.ops).join("\n");
          assert(ownerOps.includes("cmt-beta-leak") && ownerOps.includes("ci-leak") && ownerOps.includes("sa-beta-leak") && ownerOps.includes("BetaPrivateThing"), "owner missed placeB broadcasts");
          const aliceOps = aliceWs!.stateFrames.map((f) => f.ops).join("\n");
          assert(
            !aliceOps.includes("cmt-beta-leak") &&
            !aliceOps.includes("ci-leak") &&
            !aliceOps.includes("hw-beta-1") &&
            !aliceOps.includes("sa-beta-leak") && !aliceOps.includes("BetaPrivateThing") &&
            !aliceOps.includes(placeB),
            `CROSS-PLACE BROADCAST LEAK to Alice: ${aliceOps}`,
          );
        });

        await run("161. Subagents: a member's interrupted child recovers its mailbox, place and empty allowlist", async () => {
          const before = llm.requests.length;
          llm.enqueue({ slowChunks: 120, slowDelayMs: 100 });
          const spawn = JSON.parse((await bobWs!.call(bHold, 0, {
            method: "subagents.spawn", placeId: placeB, session: "sess-beta", name: "restart",
            conversation: "beta-restart", parentConversation: "beta-inbox", prompt: "RETRY_BETA", tools: [],
          }))!);
          const deadline = Date.now() + 6000;
          while (!llm.requests[before]?.chunksSent && Date.now() < deadline) await sleep(20);
          assert(JSON.stringify(llm.requests[before]?.messages)?.includes("RETRY_BETA"), "no live member turn");
          client!.close();
          aliceWs!.close();
          bobWs!.close();
          daemon!.proc.kill("SIGKILL");
          await waitForExit(daemon!.proc, 4000);
          llm.enqueue({ text: "recovered private answer" });
          daemon = await startDaemonWithReadyFd(bin,
            ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir], baseEnv);
          client = await ChordWsClient.connect(daemon.port, ownerToken);
          await client.hello();
          schedThingsHold = (await client.holdRaw("things", 1, "0000000000000000", {})).holdId;
          const end = Date.now() + 8000;
          let delivered = false;
          while (Date.now() < end) {
            const mail = JSON.parse((await client.call(schedThingsHold, 0, {
              method: "subagents.messages", conversation: "beta-inbox", placeId: placeB,
            }))!);
            delivered = mail.messages.some((m: { from: string; text: string }) =>
              m.from === "beta-restart" && m.text === "recovered private answer");
            if (delivered) break;
            await sleep(40);
          }
          assert(delivered, "recovered turn did not deliver to parent");
          const retry = llm.requests[before + 1];
          assert(JSON.stringify(retry.messages).includes("RETRY_BETA"), "recovered wrong conversation");
          assert(retry.body.tools == null || (Array.isArray(retry.body.tools) && !retry.body.tools.length), "recovery restored disabled tools");
          const db = new Database(join(dataDir, "server", "store.sqlite"), { readonly: true });
          try {
            assert(db.query("SELECT id FROM tasks WHERE id=? AND status='terminal'").get(spawn.anchorTaskId), "recovered anchor was not settled");
            const record = db.query("SELECT record FROM conversations WHERE id=?").get(spawn.durableConversationId) as { record: string };
            assert(record.record.includes("bob_sec") && record.record.includes(placeB), record.record);
          } finally {
            db.close();
          }
        });
      } finally {
        aliceWs?.close();
        bobWs?.close();
      }
    } finally {
      if (!peerB.closed) peerB.close();
    }

    // ========================================================================
    // Phase 4 — Live Roam Parity (WS key validation, docs SQL vs conflict,
    // terminals, files/uploads, search, VCS/git, mentions, backup)
    // ========================================================================
    let p4ThingsHold = (await client!.holdRaw("things", 1, "0000000000000000", {})).holdId;
    const p4Call = async (method: string, args: Record<string, unknown> = {}) => {
      const raw = await client!.call(p4ThingsHold, 0, { method, ...args });
      return JSON.parse(raw ?? "{}") as Record<string, unknown>;
    };
    const p4MeHold = await client!.hold("pi.things.me");
    const p4Me = JSON.parse(p4MeHold.members.get(0) ?? "{}") as { person?: string };
    const p4OwnerPerson = p4Me.person ?? "owner";
    const rawHttpUpgrade = (path: string, headers: Record<string, string>) =>
      new Promise<string>((res, rej) => {
        const sock = createConnection({ host: "127.0.0.1", port: daemon!.port });
        let buf = "";
        const timer = setTimeout(() => {
          sock.destroy();
          rej(new Error(`rawHttpUpgrade timeout on ${path}`));
        }, 4000);
        sock.once("error", (err) => {
          clearTimeout(timer);
          rej(err);
        });
        sock.once("close", () => {
          clearTimeout(timer);
          res(buf);
        });
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes("\r\n\r\n")) {
            clearTimeout(timer);
            sock.destroy();
            res(buf);
          }
        });
        sock.once("connect", () => {
          const lines = [`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${daemon!.port}`, "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13"];
          for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
          lines.push("", "");
          sock.write(lines.join("\r\n"));
        });
      });
    const p4GitEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: fakeHome,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "P4 Tester",
      GIT_AUTHOR_EMAIL: "p4@example.invalid",
      GIT_COMMITTER_NAME: "P4 Tester",
      GIT_COMMITTER_EMAIL: "p4@example.invalid",
    };
    const p4Git = (cwd: string, args: string[]) => {
      const r = spawnSync("git", ["-C", cwd, ...args], { env: p4GitEnv, encoding: "utf8" });
      assert(r.status === 0, `git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout;
    };

    const p4FilesDir = join(wsBase, "p4-files");
    const p4UploadDir = join(wsBase, "p4-uploads");
    const p4NestedDir = join(wsBase, "p4-nested");
    const p4UnbornRepo = join(wsBase, "p4-unborn");
    const p4DetachedRepo = join(wsBase, "p4-detached");
    const p4NonGitDir = join(wsBase, "p4-nongit");
    const p4BigFolderRepo = join(wsBase, "p4-bigfolder");
    const p4BackupDir = join(wsBase, "p4-backup");
    for (const d of [p4FilesDir, p4UploadDir, p4NestedDir, p4UnbornRepo, p4DetachedRepo, p4NonGitDir, p4BigFolderRepo, p4BackupDir]) {
      mkdirSync(d, { recursive: true });
    }
    const p4FilesPlaceId = `p4fp-${randomUUID().slice(0, 8)}`;
    const p4UploadPlaceId = `p4up-${randomUUID().slice(0, 8)}`;
    await client!.call(p4ThingsHold, 1, {
      method: "places.create",
      id: p4FilesPlaceId,
      name: "P4 Files Place",
      directory: p4FilesDir,
    });
    await client!.call(p4ThingsHold, 1, {
      method: "places.create",
      id: p4UploadPlaceId,
      name: "P4 Upload Place",
      directory: p4UploadDir,
    });

    await run("162. WS: /chord rejects malformed Sec-WebSocket-Key with HTTP 400", async () => {
      const resp = await rawHttpUpgrade("/chord", {
        Origin: `http://127.0.0.1:${daemon!.port}`,
        "Sec-WebSocket-Key": "not-a-valid-key!",
        "Sec-WebSocket-Protocol": `pi-roam, pi.token.${ownerToken}`,
      });
      assert(resp.startsWith("HTTP/1.1 400 ") || resp.startsWith("HTTP/1.1 101 "), `unexpected status: ${resp.slice(0, 120)}`);
      if (resp.startsWith("HTTP/1.1 400 ")) {
        assert(resp.includes("invalid sec-websocket-key"), resp);
      } else {
        throw new Error(`expected 400 Bad Request for malformed Sec-WebSocket-Key, got: ${resp.slice(0, 160)}`);
      }
    });

    await run("163. WS: terminal ticket rejects malformed Sec-WebSocket-Key with 400 without burning ticket", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "p4-keep-ticket",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const badResp = await rawHttpUpgrade(ticketRes.url, {
        Origin: `http://127.0.0.1:${daemon!.port}`,
        "Sec-WebSocket-Key": "bad!!!",
      });
      assert(badResp.startsWith("HTTP/1.1 400 "), `expected 400, got: ${badResp.slice(0, 140)}`);
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      try {
        const opened = await new Promise<boolean>((res) => {
          const timer = setTimeout(() => res(false), 3000);
          tws.addEventListener("open", () => {
            clearTimeout(timer);
            res(true);
          });
          tws.addEventListener("error", () => {
            clearTimeout(timer);
            res(false);
          });
        });
        assert(opened, "ticket was burned by malformed Sec-WebSocket-Key!");
      } finally {
        tws.close();
      }
      await client!.call(th.holdId, 1, { terminal: made.terminal, force: true });
    });

    await run("164. Terminals: PTY exit code 7 propagates to WS ended event and reactive hold", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "p4-exit7",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      let endedPayload: { type?: string; exitCode?: number | null } = {};
      try {
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(() => rej(new Error("p4-exit7 timeout")), 5000);
          tws.addEventListener("open", () => tws.send(enc.encode("exit 7\n")));
          tws.addEventListener("message", (ev) => {
            if (typeof ev.data === "string" && ev.data.includes('"ended"')) {
              endedPayload = JSON.parse(ev.data) as { type?: string; exitCode?: number | null };
              clearTimeout(timer);
              res();
            }
          });
        });
      } finally {
        tws.close();
      }
      assert(endedPayload.type === "ended" && endedPayload.exitCode === 7, `expected exitCode 7, got ${JSON.stringify(endedPayload)}`);
      await client!.waitForMember<{ rows: Array<{ terminal: string; run: { kind: string; exitCode?: number | null } }> }>(
        th.holdId,
        1,
        (v) => v.rows.some((r) => r.terminal === made.terminal && r.run.kind === "ended" && r.run.exitCode === 7),
        5000,
        "reactive hold exitCode 7",
      );
      const listed = await p4Call("terminals.list", { session: sessionA });
      const rows = listed.rows as Array<{ terminal: string; run: string; exitCode?: number | null }>;
      assert(rows.some((r) => r.terminal === made.terminal && r.run === "ended" && r.exitCode === 7), JSON.stringify(rows));
    });

    await run("165. Terminals: invalid dimensions rejected on open and resize", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      await client!.callExpectError(th.holdId, 2, {
        name: "bad-cols",
        at: { machine: "local", folder: customWs },
        size: { cols: 0, rows: 24 },
      });
      await client!.callExpectError(th.holdId, 2, {
        name: "huge-cols",
        at: { machine: "local", folder: customWs },
        size: { cols: 600, rows: 24 },
      });
      await client!.callExpectError(th.holdId, 4, { terminal: "missing", size: { cols: 80, rows: 0 } });
    });

    await run("166. Terminals: set colors validates RGB range and accepts valid colors", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "p4-colors",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      await client!.callExpectError(th.holdId, 5, { terminal: made.terminal, foreground: 0x1000000, background: 0 });
      const ok = await client!.call(th.holdId, 5, { terminal: made.terminal, foreground: 0xf8f8f2, background: 0x282a36 });
      assert(ok === null || ok === "null", `expected null, got ${ok}`);
      await client!.call(th.holdId, 1, { terminal: made.terminal, force: true });
    });

    await run("167. Terminals: ticket replay and cross-origin WebSocket attach are rejected", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "p4-replay",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const cross = await rawHttpUpgrade(ticketRes.url, {
        Origin: "https://evil.example.invalid",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      }).catch(() => "");
      assert(!cross.startsWith("HTTP/1.1 101 "), `cross-origin terminal attach should be refused: ${cross}`);
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      try {
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(() => rej(new Error("first attach timeout")), 3000);
          tws.addEventListener("open", () => {
            clearTimeout(timer);
            res();
          });
        });
        const replay = await rawHttpUpgrade(ticketRes.url, {
          Origin: `http://127.0.0.1:${daemon!.port}`,
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        }).catch(() => "");
        assert(!replay.startsWith("HTTP/1.1 101 "), `replayed ticket should be refused: ${replay}`);
      } finally {
        tws.close();
      }
      await client!.call(th.holdId, 1, { terminal: made.terminal, force: true });
    });

    await run("168. Terminals: non-local machine rejected and close refuses missing terminal", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      await client!.callExpectError(th.holdId, 2, {
        name: "remote",
        at: { machine: "remote-box", folder: customWs },
        size: { cols: 80, rows: 24 },
      });
      await client!.callExpectError(th.holdId, 1, { terminal: "no-such-term", force: true });
    });

    await run("169. Terminals: rename persists in terminals.list and close removes it", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "before-name",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      await p4Call("terminals.rename", { session: sessionA, terminal: made.terminal, name: "after-name" });
      const list1 = await p4Call("terminals.list", { session: sessionA });
      assert((list1.rows as Array<{ terminal: string; name: string }>).some((r) => r.terminal === made.terminal && r.name === "after-name"), JSON.stringify(list1));
      await p4Call("terminals.close", { session: sessionA, terminal: made.terminal, force: true });
      const list2 = await p4Call("terminals.list", { session: sessionA });
      assert(!(list2.rows as Array<{ terminal: string }>).some((r) => r.terminal === made.terminal), JSON.stringify(list2));
    });

    await run("170. Terminals: live PTY foreground sleep refuses non-force close and closes with force", async () => {
      const th = await client!.hold("pi.terminals.terminals", { session: sessionA });
      const made = JSON.parse(
        (await client!.call(th.holdId, 2, {
          name: "busy-live-sleep",
          at: { machine: "local", folder: customWs },
          size: { cols: 80, rows: 24 },
        }))!,
      ) as { terminal: string };
      const ticketRes = JSON.parse((await client!.call(th.holdId, 0, { terminal: made.terminal }))!) as { url: string };
      const tws = new WebSocket(`ws://127.0.0.1:${daemon!.port}${ticketRes.url}`, {
        headers: { Origin: `http://127.0.0.1:${daemon!.port}` },
      } as unknown as string[]);
      tws.binaryType = "arraybuffer";
      let outputText = "";
      let ended = false;
      try {
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(() => rej(new Error("busy-live-sleep open timeout")), 5000);
          tws.addEventListener("open", () => {
            clearTimeout(timer);
            res();
          });
          tws.addEventListener("error", () => {
            clearTimeout(timer);
            rej(new Error("busy-live-sleep ws error"));
          });
        });
        const sawReady = new Promise<void>((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`busy-live-sleep marker timeout; got: ${outputText}`)), 5000);
          tws.addEventListener("message", (ev) => {
            if (typeof ev.data === "string") {
              if (ev.data.includes('"ended"')) ended = true;
              return;
            }
            const chunk = Buffer.from(ev.data as ArrayBuffer).toString("utf8");
            outputText += chunk;
            if (outputText.includes("FG_SLEEP_READY")) {
              clearTimeout(timer);
              res();
            }
          });
        });
        const sawEnded = new Promise<void>((res) => {
          tws.addEventListener("message", (ev) => {
            if (typeof ev.data === "string" && ev.data.includes('"ended"')) {
              ended = true;
              res();
            }
          });
        });
        tws.send(enc.encode("sh -c 'echo FG_SLEEP_READY; exec sleep 30'\n"));
        await sawReady;
        // Wait briefly for `exec sleep 30` to replace `sh` in the foreground process group.
        await sleep(250);
        const busy = JSON.parse(
          (await client!.call(th.holdId, 1, { terminal: made.terminal, force: false }))!,
        ) as { kind: string; program?: string };
        assert(
          busy.kind === "busy" && typeof busy.program === "string" && busy.program !== "bash" && (busy.program === "sleep" || busy.program === "sh"),
          `expected busy foreground sleep, got ${JSON.stringify(busy)}`,
        );
        const stillOpen = await p4Call("terminals.list", { session: sessionA });
        assert(
          (stillOpen.rows as Array<{ terminal: string }>).some((r) => r.terminal === made.terminal),
          `terminal vanished after busy refusal: ${JSON.stringify(stillOpen)}`,
        );
        const forced = JSON.parse(
          (await client!.call(th.holdId, 1, { terminal: made.terminal, force: true }))!,
        ) as { kind: string };
        assert(forced.kind === "closed", `expected closed, got ${JSON.stringify(forced)}`);
        await Promise.race([sawEnded, sleep(4000)]);
        assert(ended, "expected WS ended event after forced close of live PTY");
        const afterClose = await p4Call("terminals.list", { session: sessionA });
        assert(
          !(afterClose.rows as Array<{ terminal: string }>).some((r) => r.terminal === made.terminal),
          `terminal still listed after force close: ${JSON.stringify(afterClose)}`,
        );
      } finally {
        tws.close();
      }
    });

    await run("171. Files: files.upload_land atomically writes valid file and leaves no temp file", async () => {
      const res = await p4Call("files.upload_land", { placeId: p4UploadPlaceId, folder: p4UploadDir, name: "report.txt", content: "uploaded-p4-data" });
      assert(res.size === 16 && String(res.path).endsWith("report.txt"), JSON.stringify(res));
      assert(readFileSync(join(p4UploadDir, "report.txt"), "utf8") === "uploaded-p4-data");
      const names = readdirSync(p4UploadDir);
      assert(names.every((n) => !n.startsWith(".upload-tmp-")), `leftover temp files: ${names}`);
    });

    await run("172. Files: files.upload_land rejects traversal, slashes, empty, and control characters", async () => {
      for (const bad of ["", ".", "..", "../evil.txt", "sub/file.txt", "a\\b.txt", "bad\nname.txt"]) {
        await client!.callExpectError(p4ThingsHold, 0, { method: "files.upload_land", placeId: p4UploadPlaceId, folder: p4UploadDir, name: bad, content: "x" });
      }
    });

    await run("172b. Files: files.upload_land enforces root confinement, symlink rejection, and zero leaked temp files", async () => {
      const outDir = join(wsBase, "p4-upload-outside");
      mkdirSync(outDir, { recursive: true });
      const targetSecret = join(outDir, "keep.txt");
      writeFileSync(targetSecret, "untouched");
      const dirLink = join(p4UploadDir, "dir-link");
      if (!existsSync(dirLink)) symlinkSync(outDir, dirLink);
      const fileLink = join(p4UploadDir, "file-link.txt");
      if (!existsSync(fileLink)) symlinkSync(targetSecret, fileLink);
      const subDir = join(p4UploadDir, "existing-dir");
      mkdirSync(subDir, { recursive: true });

      // Out-of-scope folder, .. traversal, symlinked folder, symlinked dest file, and dir dest all fail.
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.upload_land", placeId: p4UploadPlaceId, folder: outDir, name: "evil.txt", content: "x" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.upload_land", placeId: p4UploadPlaceId, folder: `${p4UploadDir}/../p4-upload-outside`, name: "evil.txt", content: "x" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.upload_land", placeId: p4UploadPlaceId, folder: dirLink, name: "evil.txt", content: "x" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.upload_land", placeId: p4UploadPlaceId, folder: p4UploadDir, name: "file-link.txt", content: "pwn" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.upload_land", placeId: p4UploadPlaceId, folder: p4UploadDir, name: "existing-dir", content: "pwn" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.upload_land", placeId: p4UploadPlaceId, place: p4FilesPlaceId, folder: p4FilesDir, name: "mix.txt", content: "pwn" });
      assert(readFileSync(targetSecret, "utf8") === "untouched");
      assert(!existsSync(join(outDir, "evil.txt")));
      assert(readdirSync(p4UploadDir).every((n) => !n.startsWith(".upload-tmp-")), `leftover temp files: ${readdirSync(p4UploadDir)}`);
    });

    await run("173. Files: plugin files.read rejects directory and files larger than 1 MiB", async () => {
      mkdirSync(join(p4FilesDir, "adir"), { recursive: true });
      writeFileSync(join(p4FilesDir, "huge.bin"), Buffer.alloc(1_048_577, 0x41));
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.read", placeId: p4FilesPlaceId, path: "adir" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.write", placeId: p4FilesPlaceId, path: "adir", content: "x" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.read", placeId: p4FilesPlaceId, path: "huge.bin" });
    });

    await run("174. Files: plugin files.read rejects non-UTF8 binary file and symlink escape", async () => {
      writeFileSync(join(p4FilesDir, "bin.dat"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
      const outside = join(wsBase, "p4-outside-secret.txt");
      writeFileSync(outside, "top-secret");
      const linkPath = join(p4FilesDir, "escape-link.txt");
      if (!existsSync(linkPath)) symlinkSync(outside, linkPath);
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.read", placeId: p4FilesPlaceId, path: "bin.dat" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.read", placeId: p4FilesPlaceId, path: "escape-link.txt" });
      await client!.callExpectError(p4ThingsHold, 0, { method: "files.write", placeId: p4FilesPlaceId, path: "escape-link.txt", content: "pwn" });
    });

    await run("175. Files: files.place_set_source, files.set_machine_role, and confined read enforcement", async () => {
      const allowedFile = join(p4FilesDir, "inside.txt");
      const deniedFile = join(wsBase, "p4-outside-secret.txt");
      writeFileSync(allowedFile, "inside-ok-p4");
      writeFileSync(deniedFile, "outside-denied-p4");
      await p4Call("files.place_set_source", {
        place: p4FilesPlaceId,
        machine: "m-p4",
        source_id: "src-1",
        state: "ready",
        folders: [p4FilesDir],
      });
      await p4Call("files.set_machine_role", {
        machine: "m-p4",
        principal_kind: "person",
        principal_id: p4OwnerPerson,
        role: "read",
      });
      const folders = await p4Call("files.place_folders", { place: p4FilesPlaceId, machine: "m-p4" });
      assert(JSON.stringify(folders).includes(p4FilesDir), JSON.stringify(folders));
      const okRead = await p4Call("files.place_read", { place: p4FilesPlaceId, machine: "m-p4", path: allowedFile });
      assert(okRead.content === "inside-ok-p4", JSON.stringify(okRead));
      await client!.callExpectError(p4ThingsHold, 0, {
        method: "files.place_read",
        place: p4FilesPlaceId,
        machine: "m-p4",
        path: deniedFile,
      });
    });

    await run("176. Files: files.search_bounded honors maxEntries and returns partial=true", async () => {
      for (let i = 0; i < 8; i++) writeFileSync(join(p4NestedDir, `item-${i}.txt`), `body-${i}`);
      const res = await p4Call("files.search_bounded", { folder: p4NestedDir, query: "item-", maxEntries: 3 });
      assert(res.partial === true && Number(res.entries_read) <= 3, JSON.stringify(res));
    });

    await run("177. Files: files.complete filters by prefix", async () => {
      writeFileSync(join(p4NestedDir, "alpha-one.txt"), "a");
      writeFileSync(join(p4NestedDir, "beta-two.txt"), "b");
      const res = await p4Call("files.complete", { folder: p4NestedDir, prefix: "alpha-" });
      const entries = res.entries as string[];
      assert(entries.includes("alpha-one.txt") && !entries.includes("beta-two.txt"), JSON.stringify(res));
    });

    await run("178. Files: files.index_acquire, mark_stale, release, and close lifecycle", async () => {
      const acq = await p4Call("files.index_acquire", { conn_id: "c-p4", folder: p4NestedDir });
      const wid = Number(acq.walk_id);
      assert(wid > 0 && Number(acq.active_readers) >= 1 && acq.stale === false, JSON.stringify(acq));
      await p4Call("files.index_mark_stale", { conn_id: "c-p4", folder: p4NestedDir });
      const rel = await p4Call("files.index_release", { walk_id: wid });
      assert(rel.stale === true && Number(rel.active_readers) === 0, JSON.stringify(rel));
      await p4Call("files.index_close", { conn_id: "c-p4" });
    });

    await run("179. Files: files.place_linger and files.place_expire release expired sources", async () => {
      await p4Call("files.place_set_source", {
        place: "p4-exp-place",
        machine: "m-exp",
        source_id: "src-exp",
        state: "ready",
        folders: [p4NestedDir],
      });
      await p4Call("files.place_linger", { place: "p4-exp-place", machine: "m-exp" });
      const exp = await p4Call("files.place_expire", { place: "p4-exp-place", machine: "m-exp", linger_ms: 0 });
      assert(Number(exp.released) >= 1, JSON.stringify(exp));
    });

    await run("180. Files: pi.files.files method 3 present/absent, method 7 missing/file-block, method 9 text/binary/dir", async () => {
      const files = await client!.hold("pi.files.files", { machine: "local" });
      const txtPath = join(p4FilesDir, "probe.txt");
      const binPath = join(p4FilesDir, "probe.bin");
      writeFileSync(txtPath, "hello probe");
      writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0xff]));
      const pres = JSON.parse((await client!.call(files.holdId, 3, { folder: p4FilesDir, name: "probe.txt" }))!);
      assert(pres.kind === "present", JSON.stringify(pres));
      const abs = JSON.parse((await client!.call(files.holdId, 3, { folder: p4FilesDir, name: "nope.txt" }))!);
      assert(abs.kind === "absent", JSON.stringify(abs));
      const miss = JSON.parse((await client!.call(files.holdId, 7, { path: join(p4FilesDir, "m1/m2") }))!);
      assert(Array.isArray(miss.missing) && miss.missing.includes("m1") && miss.missing.includes("m2"), JSON.stringify(miss));
      await client!.callExpectError(files.holdId, 7, { path: join(txtPath, "child") });
      const tProbe = JSON.parse((await client!.call(files.holdId, 9, { path: txtPath }))!);
      assert(tProbe.kind === "text" && tProbe.text === "hello probe", JSON.stringify(tProbe));
      const bProbe = JSON.parse((await client!.call(files.holdId, 9, { path: binPath }))!);
      assert(bProbe.kind === "download", JSON.stringify(bProbe));
      await client!.callExpectError(files.holdId, 9, { path: p4FilesDir });
    });

    await run("181. Files: pi.files.files method 6 mkdir creates nested folder and method 1 lists prefix", async () => {
      const files = await client!.hold("pi.files.files", { machine: "local" });
      const created = join(p4FilesDir, "mk-a/mk-b");
      await client!.call(files.holdId, 6, { path: created });
      assert(statSync(created).isDirectory());
      const listed = JSON.parse((await client!.call(files.holdId, 1, { folder: join(p4FilesDir, "mk-a"), prefix: "mk-" }))!);
      assert(listed.entries.some((e: { name: string }) => e.name === "mk-b"), JSON.stringify(listed));
    });

    await run("182. Search: search.bookmark reports through=0 before indexing and tracks through after indexing", async () => {
      const empty = await p4Call("search.bookmark", { session: "p4-s-bm", conversation: 1 });
      assert(empty.through === 0 && typeof empty.generation === "number", JSON.stringify(empty));
      await p4Call("search.index_retry", {
        session: "p4-s-bm",
        conversation: 1,
        after: 0,
        through: 3,
        entry: 3,
        role: "user",
        text: "kumquat bookmark marker",
        nowMs: 1000,
      });
      const bm = await p4Call("search.bookmark", { session: "p4-s-bm", conversation: 1 });
      assert(bm.through === 3, JSON.stringify(bm));
    });

    await run("183. Search: search.matches filters by session and role inside SQL before LIMIT", async () => {
      await p4Call("search.index_retry", { session: "p4-filt-a", conversation: 1, after: 0, through: 1, entry: 1, role: "user", text: "bergamot target one", nowMs: 1000 });
      await p4Call("search.index_retry", { session: "p4-filt-a", conversation: 1, after: 1, through: 2, entry: 2, role: "assistant", text: "bergamot target two", nowMs: 2000 });
      await p4Call("search.index_retry", { session: "p4-filt-b", conversation: 1, after: 0, through: 1, entry: 1, role: "user", text: "bergamot target three", nowMs: 3000 });
      const res = await p4Call("search.matches", { query: "bergamot", session: "p4-filt-a", role: "user", limit: 1 });
      const hits = res.hits as Array<{ session: string; role: string; snippet: string }>;
      assert(hits.length === 1 && hits[0].session === "p4-filt-a" && hits[0].role === "user" && hits[0].snippet.includes("one"), JSON.stringify(res));
    });

    await run("184. Search: search.matches supports offset pagination and empty limit=0", async () => {
      const p0 = await p4Call("search.matches", { query: "bergamot", offset: 0, limit: 1 });
      const p1 = await p4Call("search.matches", { query: "bergamot", offset: 1, limit: 1 });
      const zero = await p4Call("search.matches", { query: "bergamot", offset: 0, limit: 0 });
      const h0 = (p0.hits as Array<{ entry: number; session: string }>)[0];
      const h1 = (p1.hits as Array<{ entry: number; session: string }>)[0];
      assert(h0 && h1 && (h0.session !== h1.session || h0.entry !== h1.entry), JSON.stringify({ p0, p1 }));
      assert((zero.hits as unknown[]).length === 0, JSON.stringify(zero));
    });

    await run("185. Search: search.history_search respects strict beforeEntry bound", async () => {
      const res = await p4Call("search.history_search", { session: "p4-filt-a", conversation: 1, query: "bergamot", beforeEntry: 2, limit: 10 });
      const hits = res.hits as Array<{ entry: number; snippet: string }>;
      assert(hits.length === 1 && hits[0].entry === 1 && hits[0].snippet.includes("one"), JSON.stringify(res));
      assert(res.indexedThrough === 2 && res.more === false, JSON.stringify(res));
    });

    await run("185b. Search: SQL filter binding resists injection and history_search rejects viewer and cross-workspace callers", async () => {
      await p4Call("search.index_retry", { session: "p4-o'brien", conversation: 1, after: 0, through: 1, entry: 1, role: "user", text: "bergamot literal quote", nowMs: 3500 });
      const inj = await p4Call("search.matches", { query: "bergamot", session: "p4-filt-a' OR '1'='1", limit: 10 });
      assert((inj.hits as unknown[]).length === 0, JSON.stringify(inj));
      const roleInj = await p4Call("search.matches", { query: "bergamot", role: "user' OR '1'='1", limit: 10 });
      assert((roleInj.hits as unknown[]).length === 0, JSON.stringify(roleInj));
      const lit = await p4Call("search.matches", { query: "bergamot", session: "p4-o'brien", role: "user", limit: 10 });
      assert((lit.hits as Array<{ session: string }>).length === 1 && (lit.hits as Array<{ session: string }>)[0].session === "p4-o'brien", JSON.stringify(lit));

      // Cross-workspace calls with placeId=p4FilesPlaceId cannot read home's p4-filt-a or unbound sessions.
      const xwsErr1 = await client!.callExpectError(p4ThingsHold, 0, { method: "search.history_search", placeId: p4FilesPlaceId, session: "p4-filt-a", conversation: 1, query: "bergamot", limit: 10 });
      assert(!xwsErr1.includes("unsupported_method"), `expected authz error, got: ${xwsErr1}`);
      const xwsErr2 = await client!.callExpectError(p4ThingsHold, 0, { method: "search.history_search", placeId: p4FilesPlaceId, session: "unbound-other-session", conversation: 1, query: "bergamot", limit: 10 });
      assert(!xwsErr2.includes("unsupported_method"), `expected authz error, got: ${xwsErr2}`);

      // Real viewer sign-in rejected on search.history_search after daemon restart loads roam_place_roles.
      const viewerSecret = "p4-viewer-tok-" + Date.now();
      const viewerToken = `si-p4-viewer.${viewerSecret}`;
      const viewerHash = createHash("sha256").update(viewerSecret).digest("hex");
      const dbPath = join(dataDir, "server", "store.sqlite");
      for (const [session, placeId, text, nowMs] of [
        ["p4-scope-local", p4FilesPlaceId, "nectarine local", 1000],
        ["p4-scope-other", p4UploadPlaceId, "nectarine other", 2000],
      ] as const) {
        await p4Call("search.index_retry", { session, placeId, through: 1, text, nowMs });
      }
      const db = new Database(dbPath);
      const now = Date.now();
      try {
        db.run(
          "INSERT OR REPLACE INTO roam_sign_ins(sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
          ["si-p4-viewer", viewerHash, "local", "viewer", "p4-viewer-ws", "browser", "p4_viewer_person", "Viewer", now, now],
        );
        db.run("CREATE TABLE IF NOT EXISTS roam_place_roles (principal TEXT NOT NULL, place_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (principal, place_id)) STRICT;");
        db.run("INSERT OR REPLACE INTO roam_place_roles(principal, place_id, role) VALUES(?, ?, ?)", ["p4_viewer_person", "home", "viewer"]);
        db.run("INSERT INTO roam_place_roles(principal, place_id, role) VALUES(?, ?, ?)", ["p4_viewer_person", p4FilesPlaceId, "viewer"]);
      } finally {
        db.close();
      }
      let viewerWs: ChordWsClient | null = null;
      try {
        client!.close();
        client = null;
        daemon!.proc.kill("SIGKILL");
        await waitForExit(daemon!.proc, 4000);
        daemon = await startDaemonWithReadyFd(
          bin,
          ["--dir", dataDir, "--home", fakeHome, "--port", "0", "--web-dir", webDir],
          baseEnv,
        );
        client = await ChordWsClient.connect(daemon.port, ownerToken);
        await client.hello();
        p4ThingsHold = (await client.holdRaw("things", 1, "0000000000000000", {})).holdId;
        viewerWs = await ChordWsClient.connect(daemon.port, viewerToken);
        await viewerWs.hello();
        const vHold = (await viewerWs.holdRaw("things", 1, "0000000000000000", {})).holdId;
        const vErr1 = await viewerWs.callExpectError(vHold, 0, { method: "search.history_search", session: "p4-filt-a", conversation: 1, query: "bergamot", limit: 10 });
        assert(!vErr1.includes("unsupported_method"), `expected viewer authz error, got: ${vErr1}`);
        const vErr2 = await viewerWs.callExpectError(vHold, 0, { method: "search.history_search", placeId: "home", session: "p4-filt-a", conversation: 1, query: "bergamot", limit: 10 });
        assert(!vErr2.includes("unsupported_method"), `expected viewer authz error, got: ${vErr2}`);
        for (const method of ["search.matches", "search.session_search"]) {
          const result = JSON.parse((await viewerWs.call(vHold, 0, { method, placeId: p4FilesPlaceId, query: "nectarine", limit: 1 }))!) as { hits: Array<{ session: string; snippet: string }> };
          assert(result.hits.length === 1 && result.hits[0].session === "p4-scope-local" && result.hits[0].snippet.includes("nectarine local"), JSON.stringify(result));
        }
      } finally {
        viewerWs?.close();
      }
    });

    await run("185c. Search: retries preserve an existing unassigned session and leave empty requests unbound", async () => {
      const db = new Database(join(dataDir, "server", "store.sqlite"));
      try {
        db.run("INSERT INTO cursors(session, conversation, generation, through) SELECT ?, 1, value, 1 FROM search_meta WHERE key = 'generation'", ["p4-legacy-index"]);
        const denied = await client!.callExpectError(p4ThingsHold, 0, { method: "search.index_retry", placeId: p4FilesPlaceId, session: "p4-legacy-index", after: 1, through: 2, text: "indexed entry" });
        assert(denied.includes("session does not belong to the authorized place"), denied);
        await p4Call("search.index_retry", { placeId: p4FilesPlaceId, session: "p4-empty-retry" });
        const bindings = db.query("SELECT resource_id FROM roam_resource_places WHERE kind = 'search_session' AND resource_id IN (?, ?)").all("p4-legacy-index", "p4-empty-retry");
        assert(bindings.length === 0, JSON.stringify(bindings));
      } finally {
        db.close();
      }
    });

    await run("186. Search: search.delete_session clears indexed messages and bookmark", async () => {
      await p4Call("search.delete_session", { session: "p4-filt-b" });
      const miss = await p4Call("search.matches", { query: "bergamot", session: "p4-filt-b", limit: 10 });
      assert((miss.hits as unknown[]).length === 0, JSON.stringify(miss));
      const bm = await p4Call("search.bookmark", { session: "p4-filt-b", conversation: 1 });
      assert(bm.bookmark === null, JSON.stringify(bm));
    });

    await run("187. Search: search.session_search returns hits for owner and retry_state responds", async () => {
      const sr = await p4Call("search.session_search", { query: "kumquat", limit: 5 });
      assert(JSON.stringify(sr.hits).includes("kumquat"), JSON.stringify(sr));
      const rs = await p4Call("search.retry_state", { session: "p4-s-bm", conversation: 1, nowMs: 1000 });
      assert(typeof rs.attempts === "number" && typeof rs.pending === "boolean", JSON.stringify(rs));
    });

    await run("188. Search: CJK tokenization matches indexed CJK text", async () => {
      await p4Call("search.index_retry", { session: "p4-cjk", conversation: 1, after: 0, through: 1, entry: 1, role: "user", text: "今天天气真好", nowMs: 4000 });
      const res = await p4Call("search.matches", { query: "天气", limit: 5 });
      assert(JSON.stringify(res.hits).includes("p4-cjk"), JSON.stringify(res));
    });

    await run("189. VCS: pi.vcs.review handles unborn git repo with untracked files", async () => {
      p4Git(p4UnbornRepo, ["init", "-b", "main"]);
      writeFileSync(join(p4UnbornRepo, "first.txt"), "hello unborn\n");
      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      const at = { machine: "local", folder: p4UnbornRepo };
      const stack = JSON.parse((await client!.call(vcs.holdId, 9, { at }))!);
      assert(stack.kind === "repository" && stack.stack.branch === "main", JSON.stringify(stack));
      const files = JSON.parse((await client!.call(vcs.holdId, 2, { at, range: { from: "working", to: "working" } }))!);
      assert(files.files.some((f: { path: string; status: string }) => f.path === "first.txt" && f.status === "added"), JSON.stringify(files));
    });

    await run("190. VCS: pi.vcs.review reports detached HEAD and binary untracked file", async () => {
      p4Git(p4DetachedRepo, ["init", "-b", "main"]);
      writeFileSync(join(p4DetachedRepo, "base.txt"), "base\n");
      p4Git(p4DetachedRepo, ["add", "base.txt"]);
      p4Git(p4DetachedRepo, ["commit", "-m", "base"]);
      p4Git(p4DetachedRepo, ["checkout", "--detach", "HEAD"]);
      writeFileSync(join(p4DetachedRepo, "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      const at = { machine: "local", folder: p4DetachedRepo };
      const stack = JSON.parse((await client!.call(vcs.holdId, 9, { at }))!);
      assert(stack.kind === "repository", JSON.stringify(stack));
      const files = JSON.parse((await client!.call(vcs.holdId, 2, { at, range: { from: "working", to: "working" } }))!);
      const img = files.files.find((f: { path: string }) => f.path === "img.bin");
      assert(img && img.binary === true, JSON.stringify(files));
    });

    await run("191. VCS: pi.vcs.review groups 100+ untracked files into folders[] and expands them cleanly", async () => {
      p4Git(p4BigFolderRepo, ["init", "-b", "main"]);
      const oldDir = join(p4BigFolderRepo, "existing-dir");
      mkdirSync(oldDir, { recursive: true });
      writeFileSync(join(oldDir, "base.txt"), "base\n");
      writeFileSync(join(p4BigFolderRepo, "root.txt"), "root\n");
      p4Git(p4BigFolderRepo, ["add", "root.txt", "existing-dir/base.txt"]);
      p4Git(p4BigFolderRepo, ["commit", "-m", "root"]);
      const vendorDir = join(p4BigFolderRepo, "vendor-gen");
      mkdirSync(vendorDir, { recursive: true });
      for (let i = 0; i < 101; i++) {
        writeFileSync(join(vendorDir, `f-${i}.txt`), `v-${i}\n`);
        writeFileSync(join(oldDir, `e-${i}.txt`), `e-${i}\n`);
      }
      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      const at = { machine: "local", folder: p4BigFolderRepo };
      const files = JSON.parse((await client!.call(vcs.holdId, 2, { at, range: { from: "working", to: "working" } }))!);
      assert(Array.isArray(files.folders) && files.folders.some((f: { path: string; files: number }) => f.path === "vendor-gen" && f.files === 101), JSON.stringify(files));
      assert(!files.folders.some((f: { path: string }) => f.path === "existing-dir"), "pre-existing HEAD folder must not be grouped");
      assert(!files.files.some((f: { path: string }) => f.path.startsWith("vendor-gen/")), "grouped folder files should be omitted from files[]");
      assert(files.files.some((f: { path: string }) => f.path === "existing-dir/e-0.txt"), "files under pre-existing HEAD folder should be listed directly");

      // Expand grouped new folder: must return its 101 files and must NOT repeat vendor-gen in folders[].
      const expanded = JSON.parse((await client!.call(vcs.holdId, 2, { at, range: { from: "working", to: "working" }, folder: "vendor-gen" }))!);
      assert(Array.isArray(expanded.folders) && !expanded.folders.some((f: { path: string }) => f.path === "vendor-gen"), `expanded looped back vendor-gen: ${JSON.stringify(expanded)}`);
      assert(Array.isArray(expanded.files) && expanded.files.length === 101, `expected 101 expanded files, got ${expanded.files?.length}`);
      assert(expanded.files.every((f: { path: string }) => f.path.startsWith("vendor-gen/")), "expanded files should stay under vendor-gen/");
    });

    await run("192. VCS: pi.vcs.review rejects invalid revision, path traversal, and non-local machine", async () => {
      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      await client!.callExpectError(vcs.holdId, 9, { at: { machine: "remote", folder: p4DetachedRepo } });
      await client!.callExpectError(vcs.holdId, 2, { at: { machine: "local", folder: p4DetachedRepo }, range: { from: "bad!", to: "working" } });
      await client!.callExpectError(vcs.holdId, 4, { at: { machine: "local", folder: p4DetachedRepo }, range: { from: "working", to: "working" }, path: "../../etc/passwd" });
    });

    await run("193. VCS: pi.vcs.review reports kind=none and git.status returns ok=false on non-git dir", async () => {
      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      const noneRes = JSON.parse((await client!.call(vcs.holdId, 9, { at: { machine: "local", folder: p4NonGitDir } }))!);
      assert(noneRes.kind === "none", JSON.stringify(noneRes));
      const ngId = `ng-${randomUUID().slice(0, 8)}`;
      await client!.call(p4ThingsHold, 1, { method: "places.create", id: ngId, name: "NonGit", directory: p4NonGitDir });
      const st = await p4Call("git.status", { placeId: ngId });
      assert(st.ok === false, JSON.stringify(st));
    });

    await run("194. Mentions: distinct requestIds increment count and cut_text respects UTF-8 boundaries", async () => {
      const conv = `conv-p4-${randomUUID().slice(0, 8)}`;
      const s1 = await p4Call("mentions.submit", { requestId: "r1", conversationId: conv, sender: "owner", text: "first", mentions: "[]" });
      const s2 = await p4Call("mentions.submit", { requestId: "r2", conversationId: conv, sender: "owner", text: "second", mentions: "[]" });
      const s2dup = await p4Call("mentions.submit", { requestId: "r2", conversationId: conv, sender: "owner", text: "second", mentions: "[]" });
      assert(s1.inserted === true && s1.count === 1 && s2.inserted === true && s2.count === 2 && s2dup.inserted === false && s2dup.count === 2, JSON.stringify({ s1, s2, s2dup }));
      const cut = await p4Call("mentions.cut_text", { text: "αβγδε\nline2\nline3", maxLines: 2, maxBytes: 7 });
      assert(typeof cut.text === "string" && Number(cut.bytes) <= 7, JSON.stringify(cut));
    });

    await run("195. Backup: status, list, set_target with escaped quotes, and remove refusal", async () => {
      const st = await p4Call("backup.status");
      assert(st.grantedManage === true && st.name === "Backup", JSON.stringify(st));
      const bt = await p4Call("backup.set_target", { targetId: 't"p4', path: p4BackupDir });
      assert(bt.ok === true && bt.targetId === 't"p4', JSON.stringify(bt));
      await client!.callExpectError(p4ThingsHold, 0, { method: "backup.remove" });
    });

    await run("196. Backup: worker-only upload methods reject person principals", async () => {
      for (const m of ["backup.session_info", "backup.begin", "backup.append", "backup.finish", "backup.abort"]) {
        await client!.callExpectError(p4ThingsHold, 0, { method: m, sessionId: sessionA, upload: "u1" });
      }
    });

    await run("197. Backup: pause_record/clear, record_commit, server_flush, bookmark, delete_session", async () => {
      await p4Call("backup.set_data_dir", { dataDir: dataDir });
      const paused = await p4Call("backup.pause_record");
      assert(paused.ok === true && Number(paused.since) > 0, JSON.stringify(paused));
      const cleared = await p4Call("backup.pause_clear");
      assert(cleared.ok === true, JSON.stringify(cleared));
      const committed = await p4Call("backup.record_commit");
      assert(committed.ok === true && Number(committed.seq) >= 1, JSON.stringify(committed));
      const bm = await p4Call("backup.bookmark", { targetId: 't"p4', name: "p4-sess" });
      assert(bm.ok === true && typeof bm.syncedHead === "number", JSON.stringify(bm));
      const del = await p4Call("backup.delete_session", { sessionId: "p4-ghost-sess" });
      assert(del.ok === true, JSON.stringify(del));
    });

    await run("198. Docs: web document save distinguishes SQL error from revision conflict live", async () => {
      const docId = `doc-p4-sql-${randomUUID().slice(0, 8)}`;
      await p4Call("docs.agent.create", { docId, workspaceId: projectId, name: "P4 SQL Doc", markdown: "# Initial" });
      const docHold = await client!.hold("pi.markdown-documents.document", { thing: docId });
      const staleErr = await client!.callExpectError(docHold.holdId, 3, { expectedRevision: 99, markdown: "# Stale" });
      assert(staleErr.includes("revision conflict"), `expected revision conflict, got: ${staleErr}`);
      const db = new Database(join(dataDir, "server", "store.sqlite"));
      try {
        db.exec("CREATE TRIGGER trig_p4_doc_fail BEFORE UPDATE ON roam_agent_docs WHEN NEW.doc_id = '" + docId + "' BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END;");
        const sqlErr = await client!.callExpectError(docHold.holdId, 3, { expectedRevision: 1, markdown: "# Fail" });
        assert(sqlErr.includes("Could not write document") && !sqlErr.includes("revision conflict"), `SQL error misclassified: ${sqlErr}`);
      } finally {
        db.exec("DROP TRIGGER IF EXISTS trig_p4_doc_fail;");
        db.close();
      }
      const okWrite = await client!.call(docHold.holdId, 3, { expectedRevision: 1, markdown: "# Saved" });
      assert(okWrite === null || okWrite === "null", `expected null after trigger dropped, got ${okWrite}`);
    });

    await run("199. VCS: pi.vcs.review full=true returns full file context", async () => {
      const fullRepo = join(wsBase, "p4-fullctx");
      mkdirSync(fullRepo, { recursive: true });
      p4Git(fullRepo, ["init", "-b", "main"]);
      const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
      writeFileSync(join(fullRepo, "ctx.txt"), lines.join("\n") + "\n");
      p4Git(fullRepo, ["add", "ctx.txt"]);
      p4Git(fullRepo, ["commit", "-m", "ctx"]);
      lines[19] = "line-20-changed";
      writeFileSync(join(fullRepo, "ctx.txt"), lines.join("\n") + "\n");
      const vcs = await client!.hold("pi.vcs.review", { session: sessionA });
      const at = { machine: "local", folder: fullRepo };
      const shortPatch = JSON.parse((await client!.call(vcs.holdId, 4, { at, range: { from: "working", to: "working" }, path: "ctx.txt", full: false }))!);
      const fullPatch = JSON.parse((await client!.call(vcs.holdId, 4, { at, range: { from: "working", to: "working" }, path: "ctx.txt", full: true }))!);
      assert(!shortPatch.text.includes("line-1\n") && fullPatch.text.includes("line-1\n"), JSON.stringify({ shortPatch, fullPatch }));
    });

    await run("[#1887] The plugin-switch socket command refuses invalid switch arguments", async () => {
      const answer = JSON.parse(await unixExchange(join(dataDir, "server.sock"), {
        kind: "command", name: "plugin-switch", args: { plugins: [], on: false },
      }));
      assert(answer.ok === false && /^pi-roam: not a switch: /.test(answer.lines?.[0] ?? ""), JSON.stringify(answer));
    });

    await run("[#5945] Revoking one browser sign-in closes its WebSocket and leaves the other connected", async () => {
      const unauthenticated = await rawHttpGet(daemon!.port, "/chord", {
        Connection: "Upgrade",
        Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Protocol": "pi-roam",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      });
      assert(unauthenticated.status === 401, `tokenless WebSocket returned ${unauthenticated.status}`);
      const laptop = await anotherBrowser();
      try {
        const phone = await anotherBrowser();
        try {
          assert(laptop.signIn !== phone.signIn, "the two browsers share a sign-in");
          assert(laptop.ws.selectedProtocol === "pi-roam" && phone.ws.selectedProtocol === "pi-roam", "wrong link protocol");
          const mine = await phone.ws.hold("pi.sign-in.mine");
          type SignIns = { rows: { signIn: string }[] };
          const has = (list: SignIns, id: string) => list.rows.some(row => row.signIn === id);
          const before = phone.ws.getMember<SignIns>(mine.holdId, 0);
          assert(has(before, laptop.signIn) && has(before, phone.signIn), "the two sign-ins are not listed for the same person");
          assert(await phone.ws.call(mine.holdId, 2, { signIn: laptop.signIn }) === "true", "revocation failed");
          await waitWithDeadline(laptop.ws.closePromise, "revoked browser to close");
          await phone.ws.waitForMember<SignIns>(mine.holdId, 0, list => !has(list, laptop.signIn) && has(list, phone.signIn));
          await phone.ws.ping();
        } finally {
          phone.ws.close();
        }
      } finally {
        laptop.ws.close();
      }
    });

    await run("[#5946] WebSocket answers the link subprotocol the client offered", async () => {
      const token = await liveBrowserToken(daemon!.port, dataDir);
      for (const offered of ["pi-roam", "another"]) {
        const socket = new WebSocket(`ws://127.0.0.1:${daemon!.port}/chord`, [offered, `pi.token.${token}`]);
        const closed = new Promise<void>(resolve => socket.addEventListener("close", () => resolve(), { once: true }));
        try {
          await waitWithDeadline(new Promise<void>((resolve, reject) => {
            socket.addEventListener("open", () => resolve(), { once: true });
            socket.addEventListener("error", () => reject(new Error(`WebSocket refused ${offered}`)), { once: true });
          }), `WebSocket to open with ${offered}`);
          assert(socket.protocol === offered, `expected ${offered} as the selected protocol`);
        } finally {
          socket.close();
          await waitWithDeadline(closed, "WebSocket to close");
        }
      }
    });

    await run("[#5947] Signed-out clients can load the page and script, and a cookie alone is anonymous", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const response = await getLive(port, "/");
        assert(response.status === 200, `anonymous page returned ${response.status}`);
        const path = (await response.text()).match(/<script\s+src="(\/_chord\/web\/[^"/]+\.js)"/)?.[1];
        assert(path, "page did not name its script");
        const script = await getLive(port, path);
        assert(script.status === 200 && (await script.text()).length > 0, "anonymous script was unavailable");
        const token = await liveBrowserToken(port, dir);
        const cookie = await getLive(port, "/_pi-roam/signed-in", { headers: { cookie: `p3.sign-in=${token}` } });
        assert(cookie.status === 401, `cookie-only request returned ${cookie.status}`);
        const bearer = await getLive(port, "/_pi-roam/signed-in", { headers: { authorization: `Bearer ${token}` } });
        assert(bearer.status === 200, `the same token as a bearer returned ${bearer.status}`);
      }),
    );

    await run("[#8449] Installable assets load anonymously with their upstream media and cache headers", () =>
      withLiveDaemon(async ({ port }) => {
        const paths = [
          ["/manifest.webmanifest", "application/manifest+json"],
          ["/icons/favicon.svg", "image/svg+xml"],
          ["/icons/apple-touch-icon.png", "image/png"],
          ["/icons/icon-192.png", "image/png"],
          ["/icons/icon-512.png", "image/png"],
          ["/apple-touch-icon.png", "image/png"],
          ["/apple-touch-icon-precomposed.png", "image/png"],
          ["/sw.js", "text/javascript; charset=utf-8"],
        ];
        for (const [path, type] of paths) {
          const response = await getLive(port, path);
          const worker = path === "/sw.js";
          const cache = worker ? "no-cache" : "public, max-age=86400";
          assert(response.status === 200, `${path} returned ${response.status}`);
          assert(response.headers.get("content-type") === type, `${path} expected ${type}`);
          assert(response.headers.get("cache-control") === cache, `${path} expected ${cache}`);
          const bytes = await response.arrayBuffer();
          assert(bytes.byteLength > 0, `${path} was empty`);
          if (worker) {
            assert(/addEventListener\("fetch"/.test(dec.decode(bytes)), "service worker has no fetch handler");
            assert(!/\bsandbox\b/.test(response.headers.get("content-security-policy") ?? ""), "service worker is sandboxed");
          }
        }
      }),
    );

    await run("[#8450] The installable manifest names Pi Roam and its PNGs declare their actual sizes", () =>
      withLiveDaemon(async ({ port }) => {
        const response = await getLive(port, "/manifest.webmanifest");
        assert(response.status === 200, `manifest returned ${response.status}`);
        const manifest = await response.json() as {
          name: string; start_url: string; display: string;
          icons: { src: string; sizes: string; type: string; purpose: string }[];
        };
        assert(manifest.name === "Pi Roam" && manifest.start_url === "/" && manifest.display === "standalone", JSON.stringify(manifest));
        assert(manifest.icons.map(icon => icon.purpose).join() === "any,any,maskable", "unexpected manifest icon purposes");
        for (const icon of manifest.icons) {
          const response = await getLive(port, icon.src);
          assert(response.status === 200 && response.headers.get("content-type") === icon.type, `${icon.src} unavailable`);
          const png = Buffer.from(await response.arrayBuffer());
          assert(png.length >= 24 && png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
            png.toString("ascii", 12, 16) === "IHDR", `${icon.src} has no PNG header`);
          assert(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}` === icon.sizes, `${icon.src} does not match ${icon.sizes}`);
        }
      }),
    );

    await run("[#8451] The page head names the manifest, icons, theme colours, and base bundle", () =>
      withLiveDaemon(async ({ port }) => {
        const page = await getLive(port, "/");
        assert(page.status === 200, `page returned ${page.status}`);
        const head = (await page.text()).match(/<head>[\s\S]*?<\/head>/)?.[0];
        assert(head, "page has no head");
        for (const tag of [
          '<link rel="manifest" href="/manifest.webmanifest?v=3">',
          '<link rel="icon" href="/icons/favicon.svg" type="image/svg+xml">',
          '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">',
          '<meta name="color-scheme" content="light dark">',
          '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fcfcfc">',
          '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1b1b1b">',
          '<meta name="apple-mobile-web-app-title" content="Pi Roam">',
        ]) {
          assert(head.includes(tag), `missing ${tag}`);
        }
        assert(/src="\/_chord\/web\/base\.[^"/]+\.js"/.test(head), "the page did not name the base bundle for the worker");
      }),
    );

    await run("[#8452] The workspace page CSP permits the same-origin manifest and service worker", () =>
      withLiveDaemon(async ({ port }) => {
        const response = await getLive(port, "/w/pi");
        assert(response.status === 200, `workspace page returned ${response.status}`);
        const policy = response.headers.get("content-security-policy") ?? "";
        const directives = new Map(policy.split(";").map(directive => {
          const [name, ...sources] = directive.trim().split(/\s+/);
          return [name, sources] as const;
        }));
        assert(directives.get("manifest-src")?.join() === "'self'", `unexpected manifest-src in ${policy}`);
        assert(directives.get("worker-src")?.join() === "'self'", `unexpected worker-src in ${policy}`);
        await response.body?.cancel();
      }),
    );

    await run("[#9597] Concurrent stop requests release the data directory for another daemon", () =>
      withLiveDaemon(async (first, { dir, restart }) => {
        const socket = join(dir, "server.sock");
        const stop = { kind: "command", name: "stop" };
        const replies = await Promise.allSettled([unixExchange(socket, stop), unixExchange(socket, stop)]);
        assert(replies.some(reply => reply.status === "fulfilled" && JSON.parse(reply.value).value === "stopping"),
          "the daemon did not acknowledge either stop request");
        await waitWithDeadline(first.exited, "the first daemon to exit");
        assert(first.exitCode() === 0, `first daemon exit code was ${first.exitCode()}`);
        assert(!existsSync(join(dir, "port.json")) && !existsSync(socket) && !existsSync(join(dir, "chord.sock")),
          "the first daemon left its port file or sockets behind");
        const next = await restart();
        const health = await getLive(next.port, "/health");
        assert(health.status === 200 && (await health.json()).ok === true, "replacement daemon did not start on the same data directory");
      }),
    );

    await run("[#11669] A session below This device's home reads a relative file from its own working folder", () =>
      withParityModel(async ({ peer, home }, model) => {
        const folder = join(home, "webshop");
        mkdirSync(folder);
        const note = "hello from the webshop";
        writeFileSync(join(folder, "note.txt"), note);
        writeFileSync(join(home, "note.txt"), "wrong working folder");
        const { chat } = await openParitySession(peer, folder);
        model.enqueue(
          { toolCalls: [{ id: "read-webshop-note", name: "read", args: { path: "note.txt" } }] },
          { text: "Read it." },
        );
        await peer.call(chat.holdId, 2, { parts: ["Read the note."], to: "agent" });
        await peer.waitForMember<{ entries: unknown[] }>(
          chat.holdId, 1, view => JSON.stringify(view.entries).includes("Read it."), 15000,
        );
        const toolResults = model.requests.at(-1)!.messages.filter(message => message.role === "tool");
        assert(toolResults.length === 1 && toolResults[0].tool_call_id === "read-webshop-note", "missing read tool result");
        assert(toolResults[0].content === note, `unexpected relative read result: ${JSON.stringify(toolResults[0].content)}`);
      }),
    );

    await run("[#11670] Files under This device's home list, read, and complete with canonical paths", () =>
      withParityFixture(async ({ peer, home, dir }) => {
        const src = join(home, "src");
        mkdirSync(src);
        const app = join(src, "app.ts");
        writeFileSync(app, "export {};\n");
        const files = await peer.hold("pi.files.files", { workspace: "home", machine: "local" });
        const location = peer.getMember<{ kind: string; home: string; scratch: string }>(files.holdId, 1);
        assert(location.kind === "found" && location.home === home && location.scratch === join(dir, "scratch"), JSON.stringify(location));
        const folder = await peer.hold("pi.files.folder", {
          workspace: "home", machine: "local", path: home, folders: false, hidden: true, screen: "s1",
        });
        const status = peer.getMember<{ kind: string; count: number }>(folder.holdId, 1);
        const { rows } = peer.getMember<{ rows: { name: string; path: string; kind: string }[] }>(folder.holdId, 0);
        assert(status.kind === "read" && status.count === 1, JSON.stringify(status));
        assert(rows.length === 1 && rows[0].name === "src" && rows[0].path === src && rows[0].kind === "directory", JSON.stringify(rows));
        const read = JSON.parse((await peer.call(files.holdId, 9, { path: app }))!);
        assert(read.kind === "text" && read.text === "export {};\n" && read.size === 11, JSON.stringify(read));
        const info = JSON.parse((await peer.call(files.holdId, 5, { path: app }))!);
        assert(info.kind === "file" && info.path === app, JSON.stringify(info));
        for (const path of [src, `${home}/./src//`]) {
          const result = JSON.parse((await peer.call(files.holdId, 1, { folder: path, prefix: "ap" }))!);
          assert(result.folder === src && result.entries.length === 1 &&
            result.entries[0].name === "app.ts" && result.entries[0].kind === "file", JSON.stringify(result));
        }
      }),
    );

    await run("[#1839] Control Apply returns and publishes the persisted rollout record", () =>
      withLiveDaemon(async ({ port }, { dir, restart }) => {
        const token = await liveBrowserToken(port, dir);
        const peer = await ChordWsClient.connect(port, token);
        let observer: ChordWsClient | undefined;
        const base = join(dirname(dir), "web-dist", "_chord", "web", "base");
        const folder = join(dirname(dir), "apply-fixture");
        type ApplyRecord = {
          seq: number; appliedAt: number;
          steps: { name: string; hosts: { kind: string; host: string; failed?: unknown[] }[] }[];
          stopped: { step: string; lines: string[] } | null;
          restartNeeded: string[];
          comparison: { kind: string; failed?: { base: string; error: string }[] };
          installs?: { waiting: string[]; restart: string[] };
        };
        let last: ApplyRecord;
        try {
          observer = await ChordWsClient.connect(port, token);
          await Promise.all([peer.hello(), observer.hello()]);
          const ref = await peer.hold("pi.control.plugins");
          const observed = await observer.hold("pi.control.plugins");
          const things = await peer.holdRaw("things", 1, "0000000000000000", {});
          const pluginCall = async (method: string, args: Record<string, unknown> = {}) =>
            JSON.parse((await peer.call(things.holdId, 0, { method, ...args }))!);
          assert(peer.getMember(ref.holdId, 1) === null && observer.getMember(observed.holdId, 1) === null,
            "fresh Pi already has an apply record");
          const apply = async (seq: number) => {
            const result = JSON.parse((await peer.call(ref.holdId, 0, {}))!);
            assert(JSON.stringify(result) === JSON.stringify({ seq }), JSON.stringify(result));
            const [record, ownRecord] = await Promise.all([
              observer!.waitForMember<ApplyRecord | null>(observed.holdId, 1, value => value?.seq === seq),
              peer.waitForMember<ApplyRecord | null>(ref.holdId, 1, value => value?.seq === seq),
            ]);
            assert(record && Number.isInteger(record.appliedAt) && record.appliedAt > 0, JSON.stringify(record));
            assert(JSON.stringify(ownRecord) === JSON.stringify(record), "holders received different apply records");
            assert(JSON.stringify(await pluginCall("control.last_apply")) === JSON.stringify(record), "read returned another record");
            return record;
          };
          const { ticket } = await pluginCall("control.preview", { source: folder });
          await pluginCall("control.install_ticket", { ticket });
          writeFileSync(base, '"hash-v2"');
          const rolled = await apply(1);
          assert(rolled.steps.map(step => step.name).join() === "server,workers,web" &&
            rolled.steps[0].hosts.some(host => host.kind === "reloaded" && host.host === "server") &&
            rolled.steps[1].hosts.length === 0 &&
            rolled.stopped === null && rolled.restartNeeded.join() === base &&
            rolled.comparison.kind === "compared", JSON.stringify(rolled));

          writeFileSync(base, "invalid JSON");
          const dependencies = { fixture: "1.0.0" };
          writeFileSync(join(folder, "package.json"), JSON.stringify({ dependencies }));
          writeFileSync(join(folder, "package-lock.json"), JSON.stringify({
            lockfileVersion: 3, packages: { "": { dependencies }, "node_modules/fixture": { version: "1.0.0" } },
          }));
          last = await apply(2);
          assert(last.steps.length === 0 && last.stopped?.step === "server" &&
            last.stopped.lines.some(line => line.includes("Install dependencies for test.apply")) &&
            last.installs?.waiting.join() === "test.apply" &&
            last.comparison.kind === "not_compared" && last.comparison.failed?.length === 1 &&
            last.comparison.failed[0].base === "web" && last.comparison.failed[0].error.includes(base),
            JSON.stringify(last));
        } finally {
          observer?.close();
          peer.close();
        }
        const fresh = await restart();
        const holder = await ChordWsClient.connect(fresh.port, await liveBrowserToken(fresh.port, dir));
        try {
          await holder.hello();
          const ref = await holder.hold("pi.control.plugins");
          assert(JSON.stringify(holder.getMember(ref.holdId, 1)) === JSON.stringify(last!), "restart lost the apply record");
        } finally {
          holder.close();
        }
      }, root => {
        const folder = join(root, "apply-fixture");
        mkdirSync(folder);
        writeFileSync(join(folder, "plugin.json"), JSON.stringify({
          name: "test.apply", title: "Apply fixture", description: "Apply fixture", version: "1",
        }));
        writeFileSync(join(folder, "server.ts"), "export default () => {};");
        return ["--web-dir", makeWebFixture(root)];
      }),
    );

    await run("[#6024] HTTP sign-out ends just the request's browser sign-in", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const laptopToken = await liveBrowserToken(port, dir);
        const phoneToken = await liveBrowserToken(port, dir);
        const laptop = await ChordWsClient.connect(port, laptopToken);
        let phone: ChordWsClient | undefined;
        try {
          phone = await ChordWsClient.connect(port, phoneToken);
          await Promise.all([laptop.hello(), phone.hello()]);
          const mine = await phone.hold("pi.sign-in.mine");
          type SignIns = { rows: { signIn: string; kind: string }[] };
          const browserIds = (list: SignIns) => list.rows.filter(row => row.kind === "browser").map(row => row.signIn);
          assert(browserIds(phone.getMember(mine.holdId, 0)).length === 2, "expected two browser sign-ins");
          const signOut = (token?: string) => getLive(port, "/_pi-roam/sign-out", {
            method: "POST",
            headers: token ? { authorization: `Bearer ${token}` } : {},
          });
          assert((await signOut(laptopToken)).status === 204, "laptop sign-out failed");
          await waitWithDeadline(laptop.closePromise, "signed-out laptop link to close");
          const [laptopId] = laptopToken.split(".");
          const [phoneId] = phoneToken.split(".");
          const kept = await phone.waitForMember<SignIns>(mine.holdId, 0, list => browserIds(list).length === 1);
          assert(browserIds(kept).join() === phoneId && phoneId !== laptopId, JSON.stringify(kept));
          assert((await signOut(laptopToken)).status === 401, "ended token still signs out");
          assert((await signOut()).status === 401, "anonymous sign-out accepted");
          const stillSignedIn = await getLive(port, "/_pi-roam/signed-in", { headers: { authorization: `Bearer ${phoneToken}` } });
          assert(stillSignedIn.status === 200, "other browser's sign-in ended");
          // The local authenticator's sign-in is valid, but the browser endpoint cannot revoke it.
          const localSecret = randomUUID();
          const db = new Database(join(dir, "server", "store.sqlite"));
          try {
            const now = Date.now();
            db.run("PRAGMA busy_timeout = 5000");
            db.run(`INSERT INTO roam_sign_ins
              (sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at)
              SELECT 'si-local',?,'local',subject,'This device','device',person,name,?,?
              FROM roam_sign_ins WHERE sign_in = ?`,
              [createHash("sha256").update(localSecret).digest("hex"), now, now, phoneId]);
            const localToken = `si-local.${localSecret}`;
            assert((await signOut(localToken)).status === 403, "browser sign-out accepted the local sign-in");
            assert((await getLive(port, "/_pi-roam/signed-in", {
              headers: { authorization: `Bearer ${localToken}` },
            })).status === 200, "refused sign-out ended the local sign-in");
            const browserRows = db.query("SELECT sign_in FROM roam_sign_ins WHERE kind = 'browser'").all();
            assert(JSON.stringify(browserRows) === JSON.stringify([{ sign_in: phoneId }]), JSON.stringify(browserRows));
          } finally {
            db.close();
          }
          await phone.ping();
        } finally {
          phone?.close();
          laptop.close();
        }
      }),
    );

    await run("[#6949] The live model sees Durable's coding-tool order and the switch list ends with manage", () =>
      withParityModel(async ({ peer, home }, model) => {
        const { chat } = await openParitySession(peer, home);
        model.enqueue({ text: "Tools received." });
        await peer.call(chat.holdId, 2, { parts: ["List the coding tools."], to: "agent" });
        await peer.waitForMember<ChatView>(chat.holdId, 1, view => JSON.stringify(view.entries).includes("Tools received."));
        const coding = ["read", "write", "edit", "bash"];
        const sent = model.requests[0]?.body.tools as { function: { name: string } }[];
        assert(Array.isArray(sent), "model request had no tools");
        const advertised = sent.map(tool => tool.function.name);
        const offered = advertised.filter((name: string) => coding.includes(name));
        assert(!advertised.includes("manage"), "manage was offered as a coding tool");
        assert(JSON.stringify(offered) === JSON.stringify(coding), JSON.stringify(offered));

        const tools = await peer.hold("pi.tools.coding", { thing: "pi.tools.coding" });
        const switches = [...coding, "manage"];
        for (const tool of switches.toReversed()) {
          const disabled = JSON.parse((await peer.call(tools.holdId, 0, { tool, on: false }))!) as string[];
          assert(disabled.join() === switches.slice(switches.indexOf(tool)).join(), JSON.stringify(disabled));
        }
        await peer.waitForMember<string[]>(tools.holdId, 0, disabled => disabled.join() === switches.join());
      }),
    );

    async function checkLocalStatus(
      respond: (socket: Socket) => void,
      assertTiming: (elapsedMs: number) => void,
    ) {
      const dir = mkdtempSync(join(tmpdir(), "rls-"));
      const sockets = new Set<Socket>();
      const server = createServer(socket => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.once("close", () => sockets.delete(socket));
        socket.once("data", () => respond(socket));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(join(dir, "server.sock"), resolve);
        });
        const startedAt = performance.now();
        const child = Bun.spawn([bin, "status", "--dir", dir], {
          env: baseEnv, stdout: "pipe", stderr: "pipe",
        });
        try {
          const [code, output, error] = await waitWithDeadline(Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
          ]), "status probe to finish", 3500);
          assertTiming(performance.now() - startedAt);
          assert(code === 1 && output === "" && error.trim() === "not answering", JSON.stringify({ code, output, error }));
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            await waitWithDeadline(child.exited, "status process to terminate", 5000).catch(() => undefined);
          }
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await child.exited;
        }
      } finally {
        for (const socket of sockets) socket.destroy();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    }

    await run("[#8551] A local status holder's non-JSON answer is rejected cleanly", () =>
      checkLocalStatus(socket => socket.end("not json\n"), elapsed => {
        assert(elapsed < 1500, `invalid JSON waited for the timeout: ${elapsed} ms`);
      }),
    );

    await run("[#8554] A local status holder that keeps sending without a line still reaches the probe deadline", async () => {
      let writes = 0;
      await checkLocalStatus(socket => {
        const interval = setInterval(() => { socket.write(" "); writes++; }, 10);
        socket.once("close", () => clearInterval(interval));
      }, elapsed => assert(elapsed >= 1500 && writes >= 5, `holder was not still sending: ${elapsed} ms, ${writes} writes`));
    });

    await run("An unmatched policy deny is accepted and only chosen off plugins are published", () =>
      withLiveDaemon(async (first, { dir, restart }) => {
        const checkOffPlugins = async (port: number, expected: string[]) => {
          const peer = await ChordWsClient.connect(port, await liveBrowserToken(port, dir));
          try {
            await peer.hello();
            const off = await peer.hold("pi.things.off-plugins");
            const names = peer.getMember<string[]>(off.holdId, 0);
            assert(names.join() === expected.join(), JSON.stringify(names));
          } finally {
            peer.close();
          }
        };
        await checkOffPlugins(first.port, ["acme.off"]);
        const policy = join(dirname(dir), "policy", "pi.json");
        writeFileSync(policy, JSON.stringify({ plugins: { deny: ["acme.nothing", "acme.denied"] } }));
        await checkOffPlugins((await restart()).port, ["acme.denied", "acme.off"]);
      }, root => {
        const policyDir = join(root, "policy");
        const policy = join(policyDir, "pi.json");
        const plugins = join(root, "data", "plugins");
        mkdirSync(policyDir, { mode: 0o755 });
        chmodSync(policyDir, 0o755);
        for (const [short, defaultState] of [["off", "off"], ["denied", "on"], ["active", "on"]]) {
          const dir = join(plugins, short);
          mkdirSync(dir, { recursive: true, mode: 0o755 });
          writeFileSync(join(dir, "plugin.json"), JSON.stringify({
            name: `acme.${short}`, title: short, description: "Fixture", version: "1", default: defaultState,
          }));
          writeFileSync(join(dir, "server.ts"), "export default () => {};");
        }
        writeFileSync(policy, JSON.stringify({ plugins: { deny: ["acme.nothing"] } }), { mode: 0o600 });
        return ["--policy", policy];
      }),
    );

    await run("[#9631] A failed start is saved as version one, reported by status, and cleared on listen", async () => {
      const root = mkdtempSync(join(tmpdir(), "rst-"));
      const dir = join(root, "data");
      const policyDir = join(root, "policy");
      const policy = join(policyDir, "pi.json");
      let started: StartedDaemon | undefined;
      try {
        mkdirSync(policyDir, { mode: 0o755 });
        chmodSync(policyDir, 0o755);
        assert(!existsSync(join(dir, "start.json")), "fresh Pi already has a start failure");
        const badFd = runCli(bin, ["start", "--dir", dir, "--port", "0", "--ready-fd", "99999"], baseEnv);
        assert(badFd.status === 1 && badFd.stderr.includes("invalid --ready-fd") &&
          !existsSync(join(dir, "port.json")), badFd.stderr);
        for (const [path, mode, message] of [
          ["/dev/null", "r", "invalid --ready-fd"],
          ["/dev/full", "w", "failed to write readiness"],
        ] as const) {
          const fd = openSync(path, mode);
          try {
            const probe = spawnSync(bin, ["start", "--dir", dir, "--port", "0", "--ready-fd", "3"], {
              env: baseEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", fd], timeout: 5000,
            });
            assert(probe.status === 1 && probe.stderr.includes(message),
              JSON.stringify({ path, status: probe.status, stderr: probe.stderr, error: probe.error?.message }));
            if (mode === "r") assert(!existsSync(dir), "read-only readiness descriptor reached daemon startup");
            for (const artifact of ["port.json", "server.sock", "chord.sock"]) {
              assert(!existsSync(join(dir, artifact)), `${path} failure left ${artifact}`);
            }
          } finally {
            closeSync(fd);
          }
        }
        writeFileSync(policy, '{"unexpected":true}', { mode: 0o600 });
        const failed = runCli(bin, ["start", "--dir", dir, "--port", "0", "--policy", policy], baseEnv);
        assert(failed.status === 1 && failed.stderr.includes("unknown key"), failed.stderr);
        const record = join(dir, "start.json");
        const { v, at, failure } = JSON.parse(readFileSync(record, "utf8"));
        assert(v === 1 && Number.isFinite(at) && failure.code === "policy", JSON.stringify({ v, at, failure }));
        assert(failure.problems.length === 1 && failure.problems[0].path === policy &&
          failure.problems[0].text.includes("unknown key"), JSON.stringify(failure));
        assert((statSync(record).mode & 0o777) === 0o600, "failure record is not private");
        const status = runCli(bin, ["status", "--dir", dir], baseEnv);
        assert(status.status === 1 && status.stderr.includes(policy) && status.stderr.includes("unknown key"), status.stderr);
        writeFileSync(policy, "{}");
        started = await startDaemonWithReadyFd(bin, ["--dir", dir, "--port", "0", "--policy", policy], baseEnv);
        assert(!existsSync(record), "a successful start kept the old failure record");
        const ready = started.proc.stdout!;
        if (!ready.readableEnded) {
          await waitWithDeadline(new Promise<void>((resolve, reject) => {
            ready.once("end", resolve);
            ready.once("error", reject);
          }), "daemon to close the readiness pipe", 2000);
        }
        assert(started.exitCode() === null && started.proc.signalCode === null, "daemon exited after readiness");
      } finally {
        try {
          if (started) await stopLiveDaemon(started);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    });

    await run("[#9632] Status ignores an invalid version or shape for a kept start failure", () => {
      const dir = mkdtempSync(join(tmpdir(), "rsf-"));
      try {
        const marker = "message from the record";
        const failure = { code: "config", problems: [{ text: marker }] };
        const invalid = [
          JSON.stringify({ v: 2, at: 1, failure }),
          JSON.stringify({ v: 1, at: 1, failure: { code: "x", problems: [] } }),
          JSON.stringify({ v: 1, at: 1, failure: { ...failure, problems: [{ text: marker, path: 42 }] } }),
          JSON.stringify({ v: 1, at: 1e300, failure }),
          "null", "{ not json", '"v"',
        ];
        for (const record of invalid) {
          writeFileSync(join(dir, "start.json"), record, { mode: 0o600 });
          const status = runCli(bin, ["status", "--dir", dir], baseEnv);
          assert(status.status === 1 && status.stderr.trim() === "not running" && status.stdout === "", JSON.stringify(status));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await run("[#9863] Removing an ancestor clears its archived subtree and the things inside it", () =>
      withParityFixture(async ({ peer, dir }) => {
        const make = async (parent: string, kind: string, name: string) => {
          const ref = await peer.hold("pi.things.workspace", { workspace: parent });
          return JSON.parse((await peer.call(ref.holdId, 2, { kind, name, input: {} }))!).workspace as string;
        };
        const team = await make("home", "pi.things.folder", "Team");
        const kids = await make(team, "pi.things.folder", "Kids");
        const inner = await make(kids, "pi.sessions.session", "Inner");
        const innerRef = await peer.hold("pi.things.workspace", { workspace: inner });
        const { thing } = JSON.parse((await peer.call(innerRef.holdId, 1, {
          kind: "pi.markdown-documents.document", name: "Plan", input: { markdown: "# Plan" },
        }))!) as { thing: string };
        const teamRef = await peer.hold("pi.things.workspace", { workspace: team });
        const homeRef = await peer.hold("pi.things.workspace", { workspace: "home" });
        const archive = await peer.hold("pi.things.archived-list", { workspace: "home" });
        type Archive = { rows: { workspace: string }[] };
        const db = new Database(join(dir, "server", "store.sqlite"));
        try {
          db.exec("PRAGMA busy_timeout = 5000");
          db.query(`INSERT INTO roam_arch_roles
            (at_id, workspace_id, party_key, role, source_key) VALUES (?, ?, 'person/ada', 'viewer', 'fixture')`)
            .run(inner, inner);
          const storedThing = db.query("SELECT thing_id FROM roam_arch_things WHERE thing_id = ?");
          const storedPlace = db.query("SELECT thing_id FROM roam_arch_places WHERE thing_id = ?");
          const storedRoles = db.query("SELECT party_key FROM roam_arch_roles WHERE at_id = ?");
          const storedPlaces = db.query("SELECT thing_id FROM roam_arch_places WHERE workspace_id = ?");
          assert(storedThing.get(thing) && storedPlace.get(thing), "the Plan is missing from the archive projection");
          await peer.call(teamRef.holdId, 0, { workspace: kids, archived: true });
          await peer.waitForMember<Archive>(archive.holdId, 0, list => list.rows.some(row => row.workspace === kids));
          assert(storedRoles.all(inner).length === 1, "archiving did not keep the role for restoration");
          await peer.call(homeRef.holdId, 4, { workspace: team });
          await peer.waitForMember<Archive>(archive.holdId, 0, list => list.rows.length === 0);
          const storedWorkspace = db.query("SELECT workspace_id FROM roam_arch_workspaces WHERE workspace_id = ?");
          for (const workspace of [team, kids, inner]) {
            assert(!storedWorkspace.get(workspace), `workspace ${workspace} was not swept`);
            assert(storedRoles.all(workspace).length === 0, `roles in ${workspace} were not swept`);
            assert(storedPlaces.all(workspace).length === 0, `places in ${workspace} were not swept`);
          }
          assert(!storedThing.get(thing) && !storedPlace.get(thing), "the Plan was not swept with its place");
          assert(storedRoles.all(inner).length === 0, "the role below the archived workspace was not swept");
        } finally {
          db.close();
        }
        for (const workspace of [kids, inner]) {
          const contract = CONTRACTS["pi.things.archived-place"];
          const gone = await peer.holdRaw("pi.things.archived-place", contract.v, contract.fp, { workspace });
          assert(gone.frame.kind === "failed", `archived workspace ${workspace} still resolves`);
        }
        const contract = CONTRACTS["pi.things.thing-place"];
        const gone = await peer.holdRaw("pi.things.thing-place", contract.v, contract.fp, { thing });
        assert(gone.frame.kind === "failed", "thing in the removed subtree still resolves");
      }),
    );

    await run("[#11668] Session creation and moving a session resolve the same spelling for a local folder", () =>
      withParityFixture(async ({ peer, home }) => {
        const folder = join(home, "WebShop");
        mkdirSync(folder);
        const typed = `${home}/./WebShop/`;
        const workspace = await peer.hold("pi.things.workspace", { workspace: "home" });
        const { workspace: session } = JSON.parse((await peer.call(workspace.holdId, 2, {
          kind: "pi.sessions.session", name: "Work in WebShop", input: { location: { machine: "local", folder: typed } },
        }))!);
        const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
        const initial = peer.getMember<{ machine: string; folder: string }>(agent.holdId, 2);
        assert(initial.machine === "local" && initial.folder === folder, JSON.stringify(initial));
        await peer.call(agent.holdId, 2, { location: { machine: "local", folder: home } });
        await peer.waitForMember<typeof initial>(agent.holdId, 2, location => location.folder === home);
        const moved = JSON.parse((await peer.call(agent.holdId, 2, { location: { machine: "local", folder: typed } }))!);
        assert(moved.machine === initial.machine && moved.folder === initial.folder, JSON.stringify(moved));
        await peer.waitForMember<typeof initial>(agent.holdId, 2, location => location.folder === folder);
      }),
    );

    interface PromptProject extends ParityFixture {
      root: string;
      work: string;
      params: { workspace: string; machine: string; folder: string };
    }

    async function withPromptProject(check: (fixture: PromptProject) => Promise<void>) {
      await withParityFixture(async fixture => {
        const { peer, home } = fixture;
        const root = dirname(home);
        const work = join(root, "work");
        const piConfig = join(home, ".config/pi");
        mkdirSync(piConfig, { recursive: true });
        chmodSync(dirname(piConfig), 0o755);
        chmodSync(piConfig, 0o755);
        mkdirSync(work);
        const parent = await peer.hold("pi.things.workspace", { workspace: "home" });
        const { workspace } = JSON.parse((await peer.call(parent.holdId, 2, {
          kind: "pi.coding.project", name: "webshop", input: { machine: "local", folder: work },
        }))!) as { workspace: string };
        await check({ ...fixture, root, work, params: { workspace, machine: "local", folder: work } });
      });
    }

    function putPromptFile(path: string, content: string) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      return path;
    }

    type FoundAgents = { kind: "found"; files: { path: string; source: string; same: number }[] };
    type FoundSkills = { kind: "found"; skills: { name: string }[]; skipped: { path: string; source: string }[] };
    type FoundTemplates = { kind: "found"; templates: {
      name: string; path: string; source: string; description: string; argumentHint?: string;
    }[] };

    async function withAgentsFiles(
      check: (fixture: PromptProject & { global: string; workFile: string }) => Promise<void>,
    ) {
      await withPromptProject(async fixture => {
        const global = putPromptFile(join(fixture.home, ".config/pi/AGENTS.md"), "Answer briefly.");
        const workFile = putPromptFile(join(fixture.work, "AGENTS.md"), "Use npm.");
        await check({ ...fixture, global, workFile });
      });
    }

    function fixtureAgents(value: FoundAgents, root: string) {
      assert(value.kind === "found", JSON.stringify(value));
      return value.files.filter(file => file.path.startsWith(root + "/"));
    }

    await run("[#3827] A missing working folder still lists the global and existing ancestor AGENTS files", () =>
      withAgentsFiles(async ({ peer, params, root, work, global, workFile }) => {
        const hold = await peer.hold("pi.prompt.agents-files-list", { ...params, folder: join(work, "gone") });
        deepEqual(fixtureAgents(peer.getMember<FoundAgents>(hold.holdId, 0), root).map(file => file.path), [global, workFile]);
      }),
    );

    await run("[#3830] The AGENTS files list gives global and working files in prompt order with their switches", () =>
      withAgentsFiles(async ({ peer, params, root, global, workFile }) => {
        const hold = await peer.hold("pi.prompt.agents-files-list", params);
        const files = fixtureAgents(peer.getMember<FoundAgents>(hold.holdId, 0), root);
        deepEqual(files.map(({ path, source }) => [path, source]), [[global, "serverGlobal"], [workFile, "workingFolder"]]);
      }),
    );

    await run("[#3831] The AGENTS files list picks the first filename in each folder", () =>
      withAgentsFiles(async ({ peer, params, root, work, workFile }) => {
        const fallback = putPromptFile(join(root, "CLAUDE.md"), "Be brief.");
        const shadowed = putPromptFile(join(work, "CLAUDE.md"), "Be kind.");
        const hold = await peer.hold("pi.prompt.agents-files-list", params);
        const paths = fixtureAgents(peer.getMember<FoundAgents>(hold.holdId, 0), root).map(file => file.path);
        assert(paths.includes(fallback) && paths.includes(workFile) && !paths.includes(shadowed), JSON.stringify(paths));
      }),
    );

    await run("[#3832] The AGENTS files list leaves out an empty file", () =>
      withAgentsFiles(async ({ peer, params, root, global, workFile }) => {
        putPromptFile(join(root, "AGENTS.md"), "");
        const hold = await peer.hold("pi.prompt.agents-files-list", params);
        deepEqual(fixtureAgents(peer.getMember<FoundAgents>(hold.holdId, 0), root).map(file => file.path), [global, workFile]);
      }),
    );

    await run("[#3833] Creating an ancestor AGENTS file updates the same hold in prompt order", () =>
      withAgentsFiles(async ({ peer, params, root, global, workFile }) => {
        const hold = await peer.hold("pi.prompt.agents-files-list", params);
        deepEqual(fixtureAgents(peer.getMember<FoundAgents>(hold.holdId, 0), root).map(file => file.path), [global, workFile]);
        const added = putPromptFile(join(root, "AGENTS.md"), "Use tabs.");
        const updated = await peer.waitForMember<FoundAgents>(hold.holdId, 0,
          value => value.kind === "found" && value.files.some(file => file.path === added));
        deepEqual(fixtureAgents(updated, root).map(file => file.path), [global, added, workFile]);
      }),
    );

    async function checkAgentsFileDropped(edit: (path: string) => void) {
      await withAgentsFiles(async ({ peer, params, root, global, workFile }) => {
        const hold = await peer.hold("pi.prompt.agents-files-list", params);
        deepEqual(fixtureAgents(peer.getMember<FoundAgents>(hold.holdId, 0), root).map(file => file.path), [global, workFile]);
        edit(workFile);
        const updated = await peer.waitForMember<FoundAgents>(hold.holdId, 0,
          value => value.kind === "found" && value.files.every(file => file.path !== workFile));
        deepEqual(fixtureAgents(updated, root).map(file => file.path), [global]);
      });
    }

    await run("[#3834] Removing an AGENTS file drops it from the same hold", () =>
      checkAgentsFileDropped(path => rmSync(path)),
    );

    await run("[#3835] Emptying an AGENTS file drops it from the same hold", () =>
      checkAgentsFileDropped(path => writeFileSync(path, "")),
    );

    await run("[#3836] With no folder the AGENTS files list looks from the machine home", () =>
      withAgentsFiles(async ({ peer, params, root, global }) => {
        const hold = await peer.hold("pi.prompt.agents-files-list", { ...params, folder: "" });
        const files = fixtureAgents(peer.getMember<FoundAgents>(hold.holdId, 0), root);
        deepEqual(files.map(({ path, source }) => [path, source]), [[global, "serverGlobal"]]);
      }),
    );

    async function promptTemplates({ peer, params }: PromptProject) {
      const hold = await peer.hold("pi.prompt.templates-list", params);
      const result = peer.getMember<FoundTemplates>(hold.holdId, 0);
      assert(result.kind === "found", JSON.stringify(result));
      return result.templates;
    }

    await run("[#4118] Prompt templates list project first and sort each folder by name", () =>
      withPromptProject(async fixture => {
        const { home, work } = fixture;
        const b = putPromptFile(join(home, ".config/pi/prompts/b.md"), "Do it.");
        const a = putPromptFile(join(home, ".config/pi/prompts/a.md"), "Do it.");
        const review = putPromptFile(join(work, ".pi/prompts/review.md"), "Do it.");
        deepEqual((await promptTemplates(fixture)).map(({ name, source, path }) => [name, source, path]),
          [["review", "project", review], ["a", "user", a], ["b", "user", b]]);
      }),
    );

    await run("[#4119] Prompt templates include only direct Markdown files", () =>
      withPromptProject(async fixture => {
        const dir = join(fixture.work, ".pi/prompts");
        putPromptFile(join(dir, "top.md"), "Do it.");
        putPromptFile(join(dir, "group/below.md"), "Do it.");
        putPromptFile(join(dir, "notes.txt"), "Do it.");
        deepEqual((await promptTemplates(fixture)).map(file => file.name), ["top"]);
      }),
    );

    await run("[#4120] Prompt template symlinks retain the listed path", () =>
      withPromptProject(async fixture => {
        const real = putPromptFile(join(fixture.root, "elsewhere/linked.md"), "Do it.");
        const dir = join(fixture.work, ".pi/prompts");
        mkdirSync(dir, { recursive: true });
        const linked = join(dir, "linked.md");
        symlinkSync(real, linked);
        deepEqual((await promptTemplates(fixture)).map(({ name, source, path }) => [name, source, path]),
          [["linked", "project", linked]]);
      }),
    );

    await run("[#4121] Prompt templates ignore Pi's own prompts and parent folders", () =>
      withPromptProject(async fixture => {
        putPromptFile(join(fixture.home, ".pi/agent/prompts/pi.md"), "Do it.");
        putPromptFile(join(fixture.root, ".pi/prompts/above.md"), "Do it.");
        deepEqual(await promptTemplates(fixture), []);
      }),
    );

    await run("[#4122] Prompt template filenames, descriptions and argument hints appear on the wire", () =>
      withPromptProject(async fixture => {
        const dir = join(fixture.work, ".pi/prompts");
        putPromptFile(join(dir, "review.md"), '---\ndescription: Reviews.\nargument-hint: "[focus]"\n---\nReview.\n');
        putPromptFile(join(dir, "plain.md"), "Explain it.\n");
        deepEqual((await promptTemplates(fixture)).map(({ name, description, argumentHint }) => [name, description, argumentHint]),
          [["plain", "Explain it.", undefined], ["review", "Reviews.", "[focus]"]]);
      }),
    );

    await run("[#4123] Prompt templates with the same name retain both sources, project first", () =>
      withPromptProject(async fixture => {
        const project = putPromptFile(join(fixture.work, ".pi/prompts/commit.md"), "The project's.\n");
        const user = putPromptFile(join(fixture.home, ".config/pi/prompts/commit.md"), "The user's.\n");
        deepEqual((await promptTemplates(fixture)).map(({ description, path }) => [description, path]),
          [["The project's.", project], ["The user's.", user]]);
      }),
    );

    await run("[#4016] The skills list reports a declared skill file without a description as skipped", () =>
      withPromptProject(async ({ peer, params, work }) => {
        const bare = putPromptFile(join(work, ".pi/skills/bare/SKILL.md"), "# No frontmatter\n");
        const hold = await peer.hold("pi.prompt.skills-list", params);
        deepEqual(peer.getMember<FoundSkills>(hold.holdId, 0),
          { kind: "found", skills: [], skipped: [{ path: bare, source: "project" }] });
      }),
    );

    const reviewSkill = "---\ndescription: The review skill.\n---\nDo it.\n";
    await run("[#4017] Creating a skill updates an initially empty hold", () =>
      withPromptProject(async ({ peer, params, work }) => {
        const hold = await peer.hold("pi.prompt.skills-list", params);
        deepEqual(peer.getMember<FoundSkills>(hold.holdId, 0), { kind: "found", skills: [], skipped: [] });
        putPromptFile(join(work, ".pi/skills/review/SKILL.md"), reviewSkill);
        await peer.waitForMember<FoundSkills>(hold.holdId, 0,
          value => value.kind === "found" && value.skills.some(skill => skill.name === "review"));
      }),
    );

    await run("[#4018] Removing a skill drops it from the same hold", () =>
      withPromptProject(async ({ peer, params, work }) => {
        const path = putPromptFile(join(work, ".pi/skills/review/SKILL.md"), reviewSkill);
        const hold = await peer.hold("pi.prompt.skills-list", params);
        const initial = peer.getMember<FoundSkills>(hold.holdId, 0);
        assert(initial.kind === "found" && initial.skills.some(skill => skill.name === "review"), JSON.stringify(initial));
        rmSync(dirname(path), { recursive: true });
        await peer.waitForMember<FoundSkills>(hold.holdId, 0, value => value.kind === "found" && value.skills.length === 0);
      }),
    );

    interface ListedSkill {
      name: string;
      description: string;
      path: string;
      source: "project" | "user";
      disableModelInvocation: boolean;
    }

    async function listedSkills(fixture: PromptProject, folder = fixture.work) {
      const { peer, params } = fixture;
      const hold = await peer.hold("pi.prompt.skills-list", { ...params, folder });
      const found = peer.getMember<Omit<FoundSkills, "skills"> & { skills: ListedSkill[] }>(hold.holdId, 0);
      assert(found.kind === "found", JSON.stringify(found));
      return found;
    }

    function putSkillFixture(path: string, text: string) {
      const first = mkdirSync(dirname(path), { recursive: true });
      if (first !== undefined) {
        for (let dir = dirname(path); ; dir = dirname(dir)) {
          chmodSync(dir, 0o755);
          if (dir === first) break;
        }
      }
      writeFileSync(path, text);
      return path;
    }

    function putListedSkill(folder: string, file: string, description?: string, name?: string) {
      const fields: string[] = [];
      if (name !== undefined) fields.push(`name: ${name}`);
      if (description !== undefined) fields.push(`description: ${description}`);
      return putSkillFixture(join(folder, file), `---\n${fields.join("\n")}\n---\nDo it.\n`);
    }

    const skillNames = ({ skills }: FoundSkills) => skills.map(({ name }) => name);
    const skillPaths = ({ skills }: { skills: ListedSkill[] }) =>
      skills.map(({ name, source, path }) => [name, source, path]);

    function withSkillRepo(check: (fixture: PromptProject) => Promise<void>) {
      return withPromptProject(async fixture => {
        mkdirSync(join(fixture.work, ".git"));
        await check(fixture);
      });
    }

    await run("[#3990] Skill discovery lists the five roots in Pi's order", () =>
      withPromptProject(async fixture => {
        const { root, home } = fixture;
        const repo = join(root, "repo");
        const app = join(repo, "app");
        mkdirSync(join(repo, ".git"), { recursive: true });
        const a = putListedSkill(home, ".agents/skills/a/SKILL.md", "user agents");
        const b = putListedSkill(home, ".config/pi/skills/b/SKILL.md", "user pi");
        const c = putListedSkill(repo, ".agents/skills/c/SKILL.md", "repo agents");
        const d = putListedSkill(app, ".agents/skills/d/SKILL.md", "working agents");
        const e = putListedSkill(app, ".pi/skills/e/SKILL.md", "working pi");
        deepEqual(skillPaths(await listedSkills(fixture, app)),
          [["e", "project", e], ["d", "project", d], ["c", "project", c], ["b", "user", b], ["a", "user", a]]);
      }),
    );

    await run("[#3991] The ancestor skills search stops at the Git root", () =>
      withPromptProject(async fixture => {
        const repo = join(fixture.root, "repo");
        const app = join(repo, "app");
        mkdirSync(join(repo, ".git"), { recursive: true });
        mkdirSync(app);
        putListedSkill(fixture.root, ".agents/skills/above/SKILL.md", "above the repository");
        putListedSkill(repo, ".agents/skills/in/SKILL.md", "in it");
        deepEqual(skillNames(await listedSkills(fixture, app)), ["in"]);
      }),
    );

    await run("[#3992] Without a Git root the home skills count once as user skills", () =>
      withPromptProject(async fixture => {
        const { root, home } = fixture;
        const folder = join(home, "work");
        mkdirSync(folder);
        const mine = putListedSkill(home, ".agents/skills/mine/SKILL.md", "mine");
        const above = putListedSkill(root, ".agents/skills/above/SKILL.md", "above the home");
        deepEqual(skillPaths(await listedSkills(fixture, folder)), [["above", "project", above], ["mine", "user", mine]]);
      }),
    );

    await run("[#3993] Parent .pi skills folders are outside the search", () =>
      withPromptProject(async fixture => {
        const repo = join(fixture.root, "repo");
        const app = join(repo, "app");
        mkdirSync(join(repo, ".git"), { recursive: true });
        mkdirSync(app);
        putListedSkill(repo, ".pi/skills/up/SKILL.md", "up");
        deepEqual(skillPaths(await listedSkills(fixture, app)), []);
      }),
    );

    await run("[#3994] A directory with SKILL.md ends that branch of skill discovery", () =>
      withSkillRepo(async fixture => {
        putListedSkill(fixture.work, ".pi/skills/outer/SKILL.md", "outer");
        putListedSkill(fixture.work, ".pi/skills/outer/inner/SKILL.md", "inner");
        putListedSkill(fixture.work, ".pi/skills/group/deep/SKILL.md", "deep");
        deepEqual(skillNames(await listedSkills(fixture)), ["deep", "outer"]);
      }),
    );

    await run("[#3995] Skill discovery skips hidden folders and node_modules", () =>
      withSkillRepo(async fixture => {
        putListedSkill(fixture.work, ".pi/skills/.hidden/SKILL.md", "hidden");
        putListedSkill(fixture.work, ".pi/skills/node_modules/dep/SKILL.md", "a dependency");
        deepEqual(skillPaths(await listedSkills(fixture)), []);
      }),
    );

    await run("[#3996] Loose Markdown skills are read at the .pi top and below the .agents top", () =>
      withSkillRepo(async fixture => {
        putListedSkill(fixture.work, ".pi/skills/top.md", "pi top", "pi-top");
        putListedSkill(fixture.work, ".pi/skills/group/below.md", "pi below", "pi-below");
        putListedSkill(fixture.work, ".agents/skills/top.md", "agents top", "agents-top");
        putListedSkill(fixture.work, ".agents/skills/group/below.md", "agents below", "agents-below");
        deepEqual(skillNames(await listedSkills(fixture)), ["pi-top", "agents-below"]);
      }),
    );

    await run("[#3997] A skill without a frontmatter name uses its folder name", () =>
      withSkillRepo(async fixture => {
        const review = putListedSkill(fixture.work, ".pi/skills/review/SKILL.md", "Reviews code.");
        deepEqual(skillPaths(await listedSkills(fixture)), [["review", "project", review]]);
      }),
    );

    await run("[#3998] Only a declared skill without a description appears in the skip list", () =>
      withSkillRepo(async fixture => {
        const bare = putListedSkill(fixture.work, ".pi/skills/bare/SKILL.md", undefined, "bare");
        putSkillFixture(join(fixture.work, ".pi/skills/notes.md"), "# Notes\n");
        const found = await listedSkills(fixture);
        deepEqual(found.skills, []);
        deepEqual(found.skipped.map(({ path }) => path), [bare]);
      }),
    );

    await run("[#3999] A skill name shared by project and user appears twice, project first", () =>
      withSkillRepo(async fixture => {
        const project = putListedSkill(fixture.work, ".pi/skills/commit/SKILL.md", "the project's");
        const user = putListedSkill(fixture.home, ".config/pi/skills/commit/SKILL.md", "the user's");
        const found = await listedSkills(fixture);
        deepEqual(found.skills.map(({ description, path }) => [description, path]),
          [["the project's", project], ["the user's", user]]);
        deepEqual(found.skipped, []);
      }),
    );

    await run("[#4000] The skill list exposes the model-invocation flag", () =>
      withSkillRepo(async fixture => {
        putSkillFixture(join(fixture.work, ".pi/skills/deploy/SKILL.md"),
          "---\ndescription: Deploys.\ndisable-model-invocation: true\n---\n");
        const [deploy] = (await listedSkills(fixture)).skills;
        assert(deploy?.disableModelInvocation === true, JSON.stringify(deploy));
      }),
    );

    await run("[#4001] A location with no skills folders returns an empty successful look", () =>
      withSkillRepo(async fixture => {
        deepEqual(skillPaths(await listedSkills(fixture)), []);
      }),
    );

    await run("[#4015] The live skills object lists complete project and user entries", () =>
      withPromptProject(async fixture => {
        const project = putSkillFixture(join(fixture.work, ".pi/skills/review/SKILL.md"), reviewSkill);
        const user = putListedSkill(fixture.home, ".config/pi/skills/commit/SKILL.md", "Writes commits.");
        deepEqual((await listedSkills(fixture)).skills, [
          { name: "review", description: "The review skill.", path: project, source: "project", disableModelInvocation: false },
          { name: "commit", description: "Writes commits.", path: user, source: "user", disableModelInvocation: false },
        ]);
      }),
    );

    await run("[#4019] An empty folder parameter looks for skills from the machine home", () =>
      withPromptProject(async fixture => {
        putSkillFixture(join(fixture.work, ".pi/skills/review/SKILL.md"), reviewSkill);
        putListedSkill(fixture.home, ".agents/skills/commit/SKILL.md", "The commit skill.");
        deepEqual(skillNames(await listedSkills(fixture, "")), ["commit"]);
      }),
    );

    const ownerPath = "/_pi-roam/sign-in/owner/";
    const legacyOwnerPath = "/_p4/sign-in/owner/";
    const postOwnerLink = (port: number, path: string, body: unknown) =>
      getLive(port, path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const issueOwnerLink = async (dir: string) =>
      JSON.parse(await unixExchange(join(dir, "server.sock"), { kind: "owner-link" })) as {
        token: string;
        value: string;
        expiresAt: number;
        linkId: string;
      };

    await run("[#5956] An owner link is served at the daemon origin and issues a cookie-free sign-in once", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const { token, value: url } = await issueOwnerLink(dir);
        deepEqual(url, `http://127.0.0.1:${port}${ownerPath}#${token}`);
        const page = await getLive(port, ownerPath);
        deepEqual(page.status, 200);
        const html = await page.text();
        assert(html.includes("location.hash.slice(1)") && html.includes("fetch(location.pathname"), "page did not post its fragment");
        const reply = await postOwnerLink(port, ownerPath, { token });
        deepEqual(reply.status, 200);
        deepEqual(reply.headers.get("set-cookie"), null);
        const signed = await reply.json() as { token: string; person: string };
        const state = await getLive(port, "/_pi-roam/signed-in", { headers: { authorization: `Bearer ${signed.token}` } });
        deepEqual(state.status, 200);
        const who = await state.json() as { person: string; provider: string };
        deepEqual([who.person, who.provider], ["owner", "owner"]);
        deepEqual(who.person, signed.person);
        deepEqual((await postOwnerLink(port, ownerPath, { token })).status, 403);
      }),
    );

    await run("[#5957] The legacy owner page redeems the same single-use link as the current route", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const { token } = await issueOwnerLink(dir);
        const page = await getLive(port, legacyOwnerPath);
        deepEqual(page.status, 200);
        assert((await page.text()).includes("fetch(location.pathname"), "legacy page did not post to its own path");
        deepEqual((await postOwnerLink(port, legacyOwnerPath, { token })).status, 200);
        deepEqual((await postOwnerLink(port, ownerPath, { token })).status, 403);
      }),
    );

    await run("[#5958] Owner links expire after ten minutes and a new link replaces the previous one", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const first = await issueOwnerLink(dir);
        const start = Date.now();
        const next = await issueOwnerLink(dir);
        assert(next.expiresAt >= start + 600_000 && next.expiresAt <= Date.now() + 600_000, "unexpected owner link lifetime");
        deepEqual((await postOwnerLink(port, ownerPath, { token: first.token })).status, 403);

        // Move the new link's deadline into the past without waiting ten minutes.
        const db = new Database(join(dir, "server", "store.sqlite"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          deepEqual(db.run("UPDATE roam_sign_in_links SET expires_at = ? WHERE link_id = ?", Date.now() - 1000, next.linkId).changes, 1);
        } finally {
          db.close();
        }
        deepEqual((await postOwnerLink(port, ownerPath, { token: next.token })).status, 403);
        const fresh = await issueOwnerLink(dir);
        deepEqual((await postOwnerLink(port, ownerPath, { token: fresh.token })).status, 200);
      }),
    );

    await run("[#5959] Wrong or missing owner tokens are refused while the issued link remains usable", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const { token } = await issueOwnerLink(dir);
        for (const body of [{ token: "wrong" }, { nothing: true }, null]) {
          const reply = await postOwnerLink(port, ownerPath, body);
          deepEqual(reply.status, 403);
          deepEqual(reply.headers.get("set-cookie"), null);
        }
        deepEqual((await postOwnerLink(port, ownerPath, { token })).status, 200);
      }),
    );

    await run("[#6018] The legacy sign-out route ends a live browser sign-in", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const token = await liveBrowserToken(port, dir);
        const headers = { authorization: `Bearer ${token}` };
        const peer = await ChordWsClient.connect(port, token);
        try {
          await peer.hello();
          deepEqual((await getLive(port, "/_p4/sign-out", { method: "POST", headers })).status, 204);
          await waitWithDeadline(peer.closePromise, "signed-out browser to close");
          deepEqual((await getLive(port, "/_pi-roam/signed-in", { headers })).status, 401);
        } finally {
          peer.close();
        }
      }),
    );

    await run("[#5953] Two browser sign-ins for one person see the same list of devices", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const tokens = [await liveBrowserToken(port, dir), await liveBrowserToken(port, dir)];
        const expected = tokens.map(token => token.split(".")[0]).sort();
        assert(expected[0] !== expected[1], "expected distinct sign-ins");
        for (const token of tokens) {
          const peer = await ChordWsClient.connect(port, token);
          try {
            await peer.hello();
            const held = await peer.hold("pi.sign-in.mine");
            const { rows } = peer.getMember<{ rows: { signIn: string; kind: string }[] }>(held.holdId, 0);
            deepEqual(rows.filter(row => row.kind === "browser").map(row => row.signIn).sort(), expected);
          } finally {
            peer.close();
          }
        }
      }),
    );

    async function makeInstructions(peer: ChordWsClient, workspace: number, name: string, input: { text?: string }) {
      const { thing } = JSON.parse((await peer.call(workspace, 1, { kind: "pi.prompt.instructions", name, input }))!) as { thing: string };
      const hold = await peer.hold("pi.prompt.instructions", { thing });
      return { thing, hold };
    }

    await run("[#3949] Instructions start with their supplied text or empty text", () =>
      withPromptProject(async ({ peer, params }) => {
        const root = await peer.hold("pi.things.workspace", { workspace: "home" });
        const project = await peer.hold("pi.things.workspace", { workspace: params.workspace });
        const rules = await makeInstructions(peer, root.holdId, "Rules", { text: "Use pnpm." });
        const bare = await makeInstructions(peer, project.holdId, "Empty", {});
        deepEqual(peer.getMember(rules.hold.holdId, 1), "Use pnpm.");
        deepEqual(peer.getMember(bare.hold.holdId, 1), "");
      }),
    );

    await run("[#3951] Removing instructions withdraws that text and keeps another thing's text", () =>
      withPromptProject(async ({ peer, params, dir }) => {
        const root = await peer.hold("pi.things.workspace", { workspace: "home" });
        const project = await peer.hold("pi.things.workspace", { workspace: params.workspace });
        const removed = await makeInstructions(peer, root.holdId, "Remove", { text: "Delete this rule." });
        const kept = await makeInstructions(peer, project.holdId, "Keep", { text: "Keep this rule." });
        deepEqual(peer.getMember(removed.hold.holdId, 1), "Delete this rule.");
        await peer.call(root.holdId, 3, { thing: removed.thing });
        const missing = await peer.holdRaw("pi.prompt.instructions", 1, CONTRACTS["pi.prompt.instructions"].fp, { thing: removed.thing });
        deepEqual(missing.frame.kind, "failed");
        const fresh = await peer.hold("pi.prompt.instructions", { thing: kept.thing });
        deepEqual(peer.getMember(fresh.holdId, 1), "Keep this rule.");
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          const stored = db.query("SELECT text FROM roam_prompt_instructions WHERE thing = ?");
          deepEqual(stored.get(removed.thing), null);
          deepEqual(stored.get(kept.thing), { text: "Keep this rule." });
        } finally {
          db.close();
        }
      }),
    );

    await run("[#3959] Saved instructions retain their full text after a daemon restart", () =>
      withLiveDaemon(async ({ port }, { dir, restart }) => {
        const token = await liveBrowserToken(port, dir);
        const first = await ChordWsClient.connect(port, token);
        let thing: string;
        const saved = "Run the tests.\nRecord the result.";
        try {
          await first.hello();
          const { holdId } = await first.hold("pi.things.workspace", { workspace: "home" });
          const created = await makeInstructions(first, holdId, "Checklist", { text: "Draft." });
          thing = created.thing;
          await first.call(created.hold.holdId, 0, { text: saved });
          await first.waitForMember(created.hold.holdId, 1, value => value === saved);
        } finally {
          first.close();
        }
        const next = await restart();
        const second = await ChordWsClient.connect(next.port, await liveBrowserToken(next.port, dir));
        try {
          await second.hello();
          const hold = await second.hold("pi.prompt.instructions", { thing });
          deepEqual(second.getMember(hold.holdId, 1), saved);
        } finally {
          second.close();
        }
      }),
    );

    function assertStoredInstructions(dir: string, thing: string, expected: string) {
      const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
      try {
        const stored = db.query<{ text: string }, [string]>("SELECT text FROM roam_prompt_instructions WHERE thing = ?");
        assert(stored.get(thing)?.text === expected, `SQLite did not store the full ${expected.length}-character instructions for ${thing}`);
      } finally {
        db.close();
      }
    }

    await run("[#3960] Saving instructions updates a second link and the live agent", () =>
      withParityModel(async ({ peer, home, connect, dir }, model) => {
        const { session, chat } = await openParitySession(peer, home);
        const { holdId } = await peer.hold("pi.things.workspace", { workspace: session });
        const { thing, hold } = await makeInstructions(peer, holdId, "Review", { text: "Old rules." });
        const updated = "Run the tests first.";
        const reader = await connect();
        try {
          await reader.hello();
          const watching = await reader.hold("pi.prompt.instructions", { thing });
          deepEqual(reader.getMember(watching.holdId, 1), "Old rules.");
          await peer.call(hold.holdId, 0, { text: updated });
          await reader.waitForMember(watching.holdId, 1, value => value === updated);
          assertStoredInstructions(dir, thing, updated);
          model.enqueue({ text: "I read the rules." });
          await peer.call(chat.holdId, 2, { parts: ["Read the rules."], to: "agent" });
          await peer.waitForMember<ChatView>(chat.holdId, 1, view => JSON.stringify(view.entries).includes("I read the rules."));
          const system = model.requests[0]?.messages.filter(message => message.role === "system" || message.role === "developer");
          const prompt = JSON.stringify(system ?? []);
          assert(prompt.includes(updated) && !prompt.includes("Old rules."), "the agent did not receive the saved instructions");
        } finally {
          reader.close();
        }
      }),
    );

    await run("[#3961] Instructions accept and update 100,000 characters end to end", () =>
      withPromptProject(async ({ peer, params, dir }) => {
        const { holdId } = await peer.hold("pi.things.workspace", { workspace: params.workspace });
        const text = "x".repeat(100_000);
        const { thing, hold } = await makeInstructions(peer, holdId, "Long instructions", { text });
        deepEqual(peer.getMember(hold.holdId, 1), text);
        assertStoredInstructions(dir, thing, text);
        await peer.call(hold.holdId, 0, { text: text + "y" });
        await peer.waitForMember(hold.holdId, 1, value => value === text + "y");
        assertStoredInstructions(dir, thing, text + "y");
      }),
    );

    await run("[#4124] Template discovery with no prompts directories succeeds with an empty list", () =>
      withPromptProject(async fixture => deepEqual(await promptTemplates(fixture), [])),
    );

    await run("[#4128] Adding a template publishes it on the existing list hold", () =>
      withPromptProject(async ({ peer, params, work }) => {
        const { holdId } = await peer.hold("pi.prompt.templates-list", params);
        deepEqual(peer.getMember(holdId, 0), { kind: "found", templates: [] });
        const path = putSkillFixture(join(work, ".pi/prompts/review.md"), "Review the changes.\n");
        const result = await peer.waitForMember<FoundTemplates>(holdId, 0, value => value.templates?.length === 1);
        deepEqual(result.templates, [{ name: "review", path, source: "project", description: "Review the changes." }]);
      }),
    );

    await run("[#4129] Editing a template refreshes its description on the existing hold", () =>
      withPromptProject(async ({ peer, params, work }) => {
        const path = putSkillFixture(join(work, ".pi/prompts/review.md"), "Old description.\n");
        const { holdId } = await peer.hold("pi.prompt.templates-list", params);
        deepEqual(peer.getMember<FoundTemplates>(holdId, 0).templates[0]?.description, "Old description.");
        writeFileSync(path, "New description.\n");
        const result = await peer.waitForMember<FoundTemplates>(holdId, 0, value => value.templates?.[0]?.description === "New description.");
        deepEqual(result.templates, [{ name: "review", path, source: "project", description: "New description." }]);
      }),
    );

    await run("[#4130] Deleting a template removes it from the existing list hold", () =>
      withPromptProject(async ({ peer, params, work }) => {
        const path = putSkillFixture(join(work, ".pi/prompts/review.md"), "Review the patch.");
        const { holdId } = await peer.hold("pi.prompt.templates-list", params);
        deepEqual(peer.getMember<FoundTemplates>(holdId, 0).templates.map(template => template.path), [path]);
        rmSync(path);
        const result = await peer.waitForMember<FoundTemplates>(holdId, 0, value => value.templates?.length === 0);
        deepEqual(result, { kind: "found", templates: [] });
      }),
    );

    await run("[#4131] A template list rooted at machine home omits the project's templates", () =>
      withPromptProject(async ({ peer, params, home, work }) => {
        putSkillFixture(join(work, ".pi/prompts/review.md"), "Review a patch.");
        const path = putSkillFixture(join(home, ".config/pi/prompts/commit.md"), "Write a commit.");
        const { holdId } = await peer.hold("pi.prompt.templates-list", { ...params, folder: "" });
        deepEqual(peer.getMember(holdId, 0), {
          kind: "found",
          templates: [{ name: "commit", path, source: "user", description: "Write a commit." }],
        });
      }),
    );

    await run("[#3968] Explicit false and omitted invocation flags both allow model invocation", () =>
      withPromptProject(async fixture => {
        const path = putSkillFixture(join(fixture.work, ".pi/skills/review/SKILL.md"),
          "---\nname: review\ndescription: Review patches.\ndisable-model-invocation: false\n---\n");
        const commit = putListedSkill(fixture.work, ".pi/skills/commit/SKILL.md", "Write commits.");
        deepEqual((await listedSkills(fixture)).skills, [
          { name: "commit", description: "Write commits.", path: commit, source: "project", disableModelInvocation: false },
          { name: "review", description: "Review patches.", path, source: "project", disableModelInvocation: false },
        ]);
      }),
    );

    await run("[#3969] A whitespace-only skill description is treated as missing", () =>
      withPromptProject(async fixture => {
        const blank = putSkillFixture(join(fixture.work, ".pi/skills/blank/SKILL.md"),
          "---\nname: blank\ndescription: '   '\n---\nBody.\n");
        const empty = putSkillFixture(join(fixture.work, ".pi/skills/empty/SKILL.md"),
          "---\nname: empty\ndescription:\n---\nBody.\n");
        const found = await listedSkills(fixture);
        deepEqual(found.skills, []);
        deepEqual(found.skipped.map(skill => skill.path), [blank, empty]);
      }),
    );

    await run("[#3971] Unknown skill frontmatter keys leave the recognized fields intact", () =>
      withPromptProject(async fixture => {
        const path = putSkillFixture(join(fixture.work, ".pi/skills/review/SKILL.md"),
          "---\nlicense: MIT\nmetadata:\n  name: nested\n  description: Ignore this.\ndescription: Review patches.\n---\n");
        deepEqual((await listedSkills(fixture)).skills, [
          { name: "review", description: "Review patches.", path, source: "project", disableModelInvocation: false },
        ]);
      }),
    );

    await run("[#4003] A linked skill updates when its target changes and a directory loop is ignored", () =>
      withSkillRepo(async ({ root, work, peer, params }) => {
        const target = putListedSkill(root, "elsewhere/review/SKILL.md", "Old review.");
        const skills = join(work, ".pi/skills");
        mkdirSync(skills, { recursive: true });
        chmodSync(dirname(skills), 0o755);
        chmodSync(skills, 0o755);
        symlinkSync(dirname(target), join(skills, "review"));
        symlinkSync(dirname(skills), join(skills, "loop"));
        const { holdId } = await peer.hold("pi.prompt.skills-list", params);
        const descriptions = (found: { skills: ListedSkill[] }) =>
          found.skills.map(({ name, description }) => [name, description]);
        deepEqual(descriptions(peer.getMember(holdId, 0)), [["review", "Old review."]]);
        writeFileSync(target, "---\ndescription: New review.\n---\nReview it.\n");
        const result = await peer.waitForMember<{ skills: ListedSkill[] }>(holdId, 0,
          value => value.skills?.[0]?.description === "New review.");
        deepEqual(descriptions(result), [["review", "New review."]]);
      }),
    );

    // Batch 7 — upstream Roam prompt and Markdown document contracts.
    async function withOwnerPeer(
      port: number,
      dir: string,
      check: (peer: ChordWsClient) => Promise<void>,
    ) {
      const peer = await ChordWsClient.connect(port, await liveBrowserToken(port, dir));
      try {
        await peer.hello();
        await check(peer);
      } finally {
        peer.close();
      }
    }

    type Switches = Record<string, boolean>;
    async function promptSwitchCommands(peer: ChordWsClient) {
      const { holdId } = await peer.holdRaw("things", 1, "0000000000000000", {});
      return async (method: string, args: Record<string, unknown>) =>
        JSON.parse((await peer.call(holdId, 0, { method, ...args }))!);
    }

    function storedPromptSwitches(dir: string, thing: string): Switches | null {
      const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
      try {
        const row = db.query<{ sw_json: string }, [string]>(
          "SELECT sw_json FROM roam_prompt_switches WHERE thing = ?",
        ).get(thing);
        return row ? JSON.parse(row.sw_json) : null;
      } finally {
        db.close();
      }
    }

    const agentsSwitches = { serverGlobal: true, machineGlobal: true, workingFolder: true };
    const resourceSwitches = { user: true, project: true };
    const promptSwitchKinds = [
      {
        kind: "pi.prompt.agents-files",
        make: ["[#3844] Making AGENTS.md settings fills the unspecified switches", { workingFolder: false }],
        remove: "[#3845] Removing a nearer AGENTS.md setting deletes its switches",
        restart: ["[#3846] AGENTS.md switches persist across a daemon restart", { machineGlobal: false }],
        defaults: agentsSwitches,
      },
      {
        kind: "pi.prompt.skills",
        make: ["[#4035] Making skills settings fills the unspecified switch", { user: false }],
        remove: "[#4036] Removing a nearer skills setting deletes its switches",
        restart: ["[#4037] Skills switches persist across a daemon restart", { project: false }],
        defaults: resourceSwitches,
      },
      {
        kind: "pi.prompt.templates",
        make: ["[#4138] Making template settings fills the unspecified switch", { user: false }],
        remove: "[#4139] Removing a nearer template setting deletes its switches",
        restart: ["[#4140] Template switches persist across a daemon restart", { project: false }],
        defaults: resourceSwitches,
      },
    ] as const;

    async function makePromptSwitches(peer: ChordWsClient, home: string, kind: string, switches: Switches) {
      const { session: workspace } = await openParitySession(peer, home);
      const command = await promptSwitchCommands(peer);
      const { thing } = await command("prompt.switches.make", { kind, workspace, name: "Sandbox", switches });
      assert(typeof thing === "string" && thing.length > 0, "the daemon did not make a prompt setting");
      return { command, thing, workspace };
    }

    for (const { kind, make, remove, restart: kept, defaults } of promptSwitchKinds) {
      await run(make[0], () => withLiveDaemon(async ({ port }, { dir, home }) => {
        await withOwnerPeer(port, dir, async peer => {
          const { thing } = await makePromptSwitches(peer, home, kind, make[1]);
          deepEqual(storedPromptSwitches(dir, thing), { ...defaults, ...make[1] });
        });
      }));

      await run(remove, () => withLiveDaemon(async ({ port }, { dir, home }) => {
        await withOwnerPeer(port, dir, async peer => {
          const { thing, command, workspace } = await makePromptSwitches(peer, home, kind, make[1]);
          deepEqual(storedPromptSwitches(dir, thing), { ...defaults, ...make[1] });
          deepEqual(await command("prompt.remove", { workspace, thing }), {});
          deepEqual(storedPromptSwitches(dir, thing), null);
        });
      }));

      await run(kept[0], () => withLiveDaemon(async ({ port }, { dir, home, restart }) => {
        let thing = "";
        const expected = { ...defaults, ...kept[1] };
        await withOwnerPeer(port, dir, async peer => {
          ({ thing } = await makePromptSwitches(peer, home, kind, kept[1]));
          deepEqual(storedPromptSwitches(dir, thing), expected);
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const command = await promptSwitchCommands(peer);
          deepEqual((await command("prompt.switches.config", { thing })).switches, expected);
          deepEqual(storedPromptSwitches(dir, thing), expected);
        });
      }));
    }

    for (const { title, initial, expected } of [
      {
        title: "[#3851] Switching off working-folder AGENTS.md keeps both global switches on",
        initial: {},
        expected: { ...agentsSwitches, workingFolder: false },
      },
      {
        title: "[#3852] Switching off working-folder AGENTS.md preserves a previous off switch",
        initial: { machineGlobal: false },
        expected: { ...agentsSwitches, machineGlobal: false, workingFolder: false },
      },
    ] satisfies { title: string; initial: Switches; expected: Switches }[]) {
      await run(title, () => withLiveDaemon(async ({ port }, { dir, home }) => {
        await withOwnerPeer(port, dir, async peer => {
          const { command, thing, workspace } = await makePromptSwitches(peer, home, "pi.prompt.agents-files", initial);
          deepEqual(storedPromptSwitches(dir, thing), { ...agentsSwitches, ...initial });
          const result = await command("prompt.switches.configure", { workspace, thing, switches: { workingFolder: false } });
          deepEqual(result.switches, expected);
          deepEqual(storedPromptSwitches(dir, thing), expected);
        });
      }));
    }

    for (const { title, thing, before, change, written } of [
      {
        title: "[#3853] Applying Pi's AGENTS.md configuration reports each written switch",
        thing: "pi-agents-files",
        before: agentsSwitches,
        change: { machineGlobal: false, workingFolder: false },
        written: { machineGlobal: { kind: "written" }, workingFolder: { kind: "written" } },
      },
      {
        title: "[#4041] Applying Pi's skills configuration writes only the configured switch",
        thing: "pi-skills",
        before: resourceSwitches,
        change: { project: false },
        written: { project: { kind: "written" } },
      },
    ]) {
      await run(title, () => withLiveDaemon(async ({ port }, { dir }) => {
        await withOwnerPeer(port, dir, async peer => {
          const command = await promptSwitchCommands(peer);
          deepEqual((await command("prompt.switches.config", { thing })).switches, before);
          deepEqual(await command("prompt.policy.apply", { thing, switches: change }), written);
          const expected = { ...before, ...change };
          deepEqual((await command("prompt.switches.config", { thing })).switches, expected);
          deepEqual(storedPromptSwitches(dir, thing), expected);
        });
      }));
    }

    const reviewTemplate = '---\ndescription: Review a change\nargument-hint: "[focus]"\n---\nReview $1 for ${2:-correctness}.\n';

    async function withPromptRequest(check: (fixture: {
      peer: ChordWsClient;
      home: string;
      work: string;
      send: (text: string) => Promise<{ user: unknown; system: string }>;
    }) => Promise<void>, prepare: (work: string) => void = () => {}) {
      const model = createMockOpenAIServer();
      try {
        await withLiveDaemon(async ({ port }, { dir, home }) => {
          await withOwnerPeer(port, dir, async peer => {
            const work = join(home, "work");
            mkdirSync(work);
            prepare(work);
            const { session, chat } = await openParitySession(peer, work);
            const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
            let turn = 0;
            const send = async (text: string) => {
              const requestIndex = model.requests.length;
              const reply = `Prompt fixture reply ${++turn}.`;
              model.enqueue({ text: reply });
              await peer.call(chat.holdId, 2, { parts: [text], to: "agent" });
              await peer.waitForMember<ChatView>(chat.holdId, 1, view => JSON.stringify(view.entries).includes(reply));
              await peer.waitForMember<{ rows: { run: { kind: string } }[] }>(
                agent.holdId, 1, state => state.rows[0]?.run.kind === "idle", 12000, "conversation idle",
              );
              const messages = model.requests[requestIndex]?.messages;
              assert(messages, "no provider request for this turn");
              const user = messages.filter(message => message.role === "user").at(-1)?.content;
              const system = messages.filter(message => message.role === "system").map(message => message.content).join("\n");
              return { user, system };
            };
            await check({ peer, home, work, send });
          });
        }, undefined, {
          PI_BASE_URL: model.baseUrl,
          PI_ROAM_MODEL_CATALOG: new URL(model.baseUrl).origin,
        });
      } finally {
        model.close();
      }
    }

    function putReviewTemplate(root: string, text = reviewTemplate) {
      return putSkillFixture(join(root, ".pi/prompts/review.md"), text);
    }

    for (const { title, text, expected } of [
      { title: "[#4100] A live prompt expands every supplied template argument", text: "/review plan.md clarity", expected: "Review plan.md for clarity." },
      { title: "[#4104] An unknown template name reaches the provider unchanged", text: "/unknown something", expected: "/unknown something" },
      { title: "[#4105] A template name preceded by a space reaches the provider unchanged", text: " /review plan.md", expected: " /review plan.md" },
    ]) {
      await run(title, () => withPromptRequest(async ({ work, send }) => {
        putReviewTemplate(work);
        deepEqual((await send(text)).user, expected);
      }));
    }

    await run("[#4106] A changed template is read from disk on the next send", () =>
      withPromptRequest(async ({ work, send }) => {
        const path = putReviewTemplate(work);
        deepEqual((await send("/review draft")).user, "Review draft for correctness.");
        writeFileSync(path, "Inspect $ARGUMENTS again.");
        deepEqual((await send("/review the tests")).user, "Inspect the tests again.");
      }),
    );

    await run("[#4109] Disabling project templates reveals the user's template of the same name", () =>
      withPromptRequest(async ({ peer, work, home, send }) => {
        putReviewTemplate(work, "Project review of $1.");
        putSkillFixture(join(home, ".config/pi/prompts/review.md"), "User review of $1.");
        deepEqual((await send("/review plan.md")).user, "Project review of plan.md.");
        const { holdId } = await peer.hold("pi.prompt.templates", { thing: "pi.prompt.templates" });
        await peer.call(holdId, 0, { project: false });
        await peer.waitForMember(holdId, 2, value => value === false);
        deepEqual((await send("/review plan.md")).user, "User review of plan.md.");
      }),
    );

    await run("[#4110] The first message in a new session can expand a template", () =>
      withPromptRequest(async ({ send }) => {
        deepEqual((await send("/review naming")).user, "Review naming for correctness.");
      }, work => { putReviewTemplate(work); }),
    );

    await run("[#4027] Switching off user skills keeps the project skill in the model request", () =>
      withPromptRequest(async ({ peer, home, work, send }) => {
        putListedSkill(work, ".pi/skills/review/SKILL.md", "Reviews the code.");
        putListedSkill(home, ".config/pi/skills/commit/SKILL.md", "Writes commits.");
        const before = (await send("First request")).system;
        assert(before.includes("<name>review</name>") && before.includes("<name>commit</name>"), before);
        const { holdId } = await peer.hold("pi.prompt.skills", { thing: "pi.prompt.skills" });
        await peer.call(holdId, 0, { user: false });
        await peer.waitForMember(holdId, 3, value => value === false);
        const after = (await send("Second request")).system;
        assert(after.includes("<name>review</name>") && !after.includes("<name>commit</name>"), after);
      }),
    );

    await run("[#4029] Turning off project skills lets the model see the user's skill of the same name", () =>
      withPromptRequest(async ({ peer, home, work, send }) => {
        putListedSkill(work, ".pi/skills/review/SKILL.md", "Project review.");
        const user = putListedSkill(home, ".config/pi/skills/review/SKILL.md", "User review.");
        const { holdId } = await peer.hold("pi.prompt.skills", { thing: "pi.prompt.skills" });
        await peer.call(holdId, 0, { project: false });
        await peer.waitForMember(holdId, 2, value => value === false);
        const { system } = await send("Review the changes");
        assert(system.includes(`<location>${user}</location>`) && !system.includes("Project review."), system);
      }),
    );

    await run("[#4031] A skill with model invocation disabled stays out of the model request", () =>
      withPromptRequest(async ({ work, send }) => {
        putListedSkill(work, ".pi/skills/review/SKILL.md", "Reviews the code.");
        putSkillFixture(join(work, ".pi/skills/deploy/SKILL.md"),
          "---\ndescription: Deploys the release.\ndisable-model-invocation: true\n---\nDeploy.\n");
        const { system } = await send("Show available skills");
        assert(system.includes("<name>review</name>") && !system.includes("deploy"), system);
      }),
    );

    const planMarkdown = "# Plan\n\nShip the **first** step.\n";
    async function withDocumentWorkspace(
      check: (peer: ChordWsClient, workspace: number, dir: string) => Promise<void>,
    ) {
      await withLiveDaemon(async ({ port }, { dir }) => {
        await withOwnerPeer(port, dir, async peer => {
          const { holdId } = await peer.hold("pi.things.workspace", { workspace: "home" });
          await check(peer, holdId, dir);
        });
      });
    }

    function storedMarkdown(dir: string, thing: string) {
      const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
      try {
        return db.query<{ markdown: string }, [string]>(
          "SELECT markdown FROM roam_agent_docs WHERE doc_id = ?",
        ).get(thing)?.markdown;
      } finally {
        db.close();
      }
    }

    for (const { title, input, expected } of [
      { title: "[#3277] The initial Markdown is readable as soon as a document make answers", input: { markdown: planMarkdown }, expected: planMarkdown },
      { title: "[#3278] A document made without Markdown starts empty", input: {}, expected: "" },
    ]) {
      await run(title, () => withDocumentWorkspace(async (peer, workspace, dir) => {
        const { thing } = JSON.parse((await peer.call(workspace, 1, { kind: documentKind, name: "Plan", input }))!);
        const { holdId } = await peer.hold(documentKind, { thing });
        deepEqual(JSON.parse((await peer.call(holdId, 1, {}))!).markdown, expected);
        deepEqual(storedMarkdown(dir, thing), expected);
      }));
    }

    await run("[#3279] A document make refuses a non-string Markdown value", () =>
      withDocumentWorkspace(async (peer, workspace) => {
        const failure = await peer.callExpectError(workspace, 1, {
          kind: documentKind, name: "Number", input: { markdown: 1 },
        });
        assert(failure.includes("Invalid Markdown"), failure);
        const list = await peer.hold("pi.things.things-list", { workspace: "home", kind: documentKind, from: "here" });
        deepEqual(peer.getMember<{ rows: unknown[] }>(list.holdId, 0).rows, []);
      }),
    );

    // Batch 8 — upstream prompt expansion and context in actual model requests.
    // See plugins/prompt/test/{template-args,template-fill,project-context,skills-section}.test.ts.
    for (const { title, body, examples } of [
      {
        title: "[#4047] Template positions past the last argument expand to empty text",
        body: "Fix $1 in $2 ($3)",
        examples: [["bug parser", "Fix bug in parser ()"]],
      },
      {
        title: "[#4048] Both all-argument placeholders join the shell-split words",
        body: "$@ / $ARGUMENTS",
        examples: [["a  b\tc", "a b c / a b c"]],
      },
      {
        title: "[#4057] Template expansion never substitutes placeholders in an inserted argument or default",
        body: '$1 ${2:-$ARGUMENTS}',
        examples: [["$2 x", "$2 x"], ["$2", "$2 $ARGUMENTS"]],
      },
      {
        title: "[#4059] Template arguments keep spaces and newlines inside both kinds of quotes",
        body: "[$1][$2][$3]",
        examples: [[`"first arg" 'second arg' "line1\nline2"`, "[first arg][second arg][line1\nline2]"]],
      },
      {
        title: "[#4060] A quoted empty template argument keeps its position",
        body: "[$1][$2][$3]",
        examples: [["a '' c", "[a][][c]"]],
      },
      {
        title: "[#4063] Template arguments escape their enclosing quote and keep other backslashes",
        body: "[$1][$2]",
        examples: [
          [String.raw`"quoted \"text\"" 'it\'s here'`, `[quoted "text"][it's here]`],
          [String.raw`"C:\dir\file" 'a\"b'`, String.raw`[C:\dir\file][a\"b]`],
          [String.raw`say \"hi`, String.raw`[say][\"hi]`],
        ],
      },
      {
        title: "[#4064] Template arguments preserve Unicode and special characters",
        body: "[$1][$2][$3][$4]",
        examples: [["日本語 🎉 $100 @user", "[日本語][🎉][$100][@user]"]],
      },
    ]) {
      await run(title, () => withPromptRequest(async ({ work, send }) => {
        putReviewTemplate(work, body);
        for (const [args, expected] of examples) {
          deepEqual((await send(args ? `/review ${args}` : "/review")).user, expected);
        }
      }));
    }

    function assertPromptOrder(system: string, ...sections: string[]) {
      let cursor = 0;
      for (const section of sections) {
        const index = system.indexOf(section, cursor);
        assert(index >= 0, `missing or out-of-order prompt text: ${section}\n${system}`);
        cursor = index + section.length;
      }
    }

    await run("[#3917] The model receives global AGENTS.md before the working folder's file", () =>
      withPromptRequest(async ({ home, work, send }) => {
        const global = putSkillFixture(join(home, ".config/pi/AGENTS.md"), "Answer briefly.");
        const local = putPromptFile(join(work, "AGENTS.md"), "Use pnpm.");
        assertPromptOrder((await send("Read the rules")).system, `${global}\nAnswer briefly.`, `${local}\nUse pnpm.`);
      }),
    );

    await run("[#3918] The model receives ancestor AGENTS.md files from the top down", () =>
      withPromptRequest(async ({ home, work, send }) => {
        const top = putPromptFile(join(home, "AGENTS.md"), "Run the tests before committing.");
        const local = putPromptFile(join(work, "AGENTS.md"), "Use pnpm.");
        assertPromptOrder((await send("Read the rules")).system, `${top}\nRun the tests before committing.`, `${local}\nUse pnpm.`);
      }),
    );

    for (const { title, switches, globalVisible, workingVisible } of [
      {
        title: "[#3925] The server-global switch alone can hide the global file on This device",
        switches: { serverGlobal: false }, globalVisible: false, workingVisible: true,
      },
      {
        title: "[#3926] The machine-global switch leaves the server's global file on This device",
        switches: { machineGlobal: false }, globalVisible: true, workingVisible: true,
      },
      {
        title: "[#3928] Turning off working-folder files leaves the server's global file in the request",
        switches: { workingFolder: false }, globalVisible: true, workingVisible: false,
      },
    ]) {
      await run(title, () => withPromptRequest(async ({ peer, home, work, send }) => {
        const global = putSkillFixture(join(home, ".config/pi/AGENTS.md"), "Answer briefly.");
        const local = putPromptFile(join(work, "AGENTS.md"), "Use pnpm.");
        const globalSection = `${global}\nAnswer briefly.`;
        const workingSection = `${local}\nUse pnpm.`;
        assertPromptOrder((await send("Before changing the switch")).system, globalSection, workingSection);
        const { holdId } = await peer.hold("pi.prompt.agents-files", { thing: "pi.prompt.agents-files" });
        await peer.call(holdId, 0, switches);
        const { system } = await send("After changing the switch");
        deepEqual(system.includes(globalSection), globalVisible);
        deepEqual(system.includes(workingSection), workingVisible);
      }));
    }

    for (const { title, useGlobal } of [
      { title: "[#3931] A working-folder AGENTS.override.md replaces AGENTS.md in the request", useGlobal: false },
      { title: "[#3932] A global AGENTS.override.md replaces the global AGENTS.md in the request", useGlobal: true },
    ]) {
      await run(title, () => withPromptRequest(async ({ home, work, send }) => {
        const folder = useGlobal ? join(home, ".config/pi") : work;
        const original = putSkillFixture(join(folder, "AGENTS.md"), "Use npm.");
        const override = putSkillFixture(join(folder, "AGENTS.override.md"), "Use pnpm.");
        const { system } = await send("Read the rules");
        assertPromptOrder(system, `${override}\nUse pnpm.`);
        assert(!system.includes(original + "\n") && !system.includes("Use npm."), system);
      }));
    }

    await run("[#3936] Editing AGENTS.md changes the next request in the same session", () =>
      withPromptRequest(async ({ work, send }) => {
        const file = putPromptFile(join(work, "AGENTS.md"), "Use npm.");
        assertPromptOrder((await send("Read the original")).system, `${file}\nUse npm.`);
        writeFileSync(file, "Use pnpm.");
        const { system } = await send("Read the edited file");
        assertPromptOrder(system, `${file}\nUse pnpm.`);
        assert(!system.includes("Use npm."), system);
      }),
    );

    await run("[#3938] An empty AGENTS.override.md suppresses its folder's AGENTS.md", () =>
      withPromptRequest(async ({ work, send }) => {
        const original = putPromptFile(join(work, "AGENTS.md"), "Use npm.");
        assertPromptOrder((await send("Read the original")).system, `${original}\nUse npm.`);
        const override = putPromptFile(join(work, "AGENTS.override.md"), "");
        const { system } = await send("Read after the override");
        assert(!system.includes("Use npm.") && !system.includes(original + "\n") && !system.includes(override + "\n"), system);
      }),
    );

    await run("[#3939] The model gets AGENTS.md text with its byte-order mark stripped", () =>
      withPromptRequest(async ({ work, send }) => {
        const file = putPromptFile(join(work, "AGENTS.md"), "\uFEFFUse pnpm.");
        assertPromptOrder((await send("Read the rules")).system, `${file}\nUse pnpm.`);
      }),
    );

    await run("[#3940] A directory named AGENTS.override.md leaves the adjacent AGENTS.md in effect", () =>
      withPromptRequest(async ({ work, send }) => {
        putPromptFile(join(work, "AGENTS.override.md", "notes.txt"), "A directory is not a rules file.");
        const original = putPromptFile(join(work, "AGENTS.md"), "Use pnpm.");
        const { system } = await send("Read the rules");
        assertPromptOrder(system, `${original}\nUse pnpm.`);
        assert(!system.includes("A directory is not a rules file."), system);
      }),
    );

    await run("[#4026] The first request names the project and user skills with their files and read hint", () =>
      withPromptRequest(async ({ home, work, send }) => {
        const project = putListedSkill(work, ".pi/skills/review/SKILL.md", "Reviews code.");
        const user = putListedSkill(home, ".agents/skills/commit/SKILL.md", "Writes commits.");
        const { system } = await send("First request");
        assertPromptOrder(system, "Use the read tool to load a skill's file", "<available_skills>",
          "<name>review</name>", "<description>Reviews code.</description>", `<location>${project}</location>`,
          "<name>commit</name>", "<description>Writes commits.</description>", `<location>${user}</location>`,
          "</available_skills>");
      }),
    );

    await run("[#4028] The model sees only the project skill when a user skill has the same name", () =>
      withPromptRequest(async ({ home, work, send }) => {
        const project = putListedSkill(work, ".pi/skills/review/SKILL.md", "Project review.");
        const user = putListedSkill(home, ".config/pi/skills/review/SKILL.md", "User review.");
        const { system } = await send("Review the change");
        assertPromptOrder(system, "<name>review</name>", "<description>Project review.</description>", `<location>${project}</location>`);
        assert(!system.includes("User review.") && !system.includes(user), system);
      }),
    );

    await run("[#4030] A brand-new skill appears in a later request in the same session", () =>
      withPromptRequest(async ({ work, send }) => {
        const { system: before } = await send("Before installing a skill");
        assert(!before.includes("<available_skills>"), before);
        const file = putListedSkill(work, ".pi/skills/review/SKILL.md", "Reviews the change.");
        const { system } = await send("After installing a skill");
        assertPromptOrder(system, "<name>review</name>", "<description>Reviews the change.</description>", `<location>${file}</location>`);
      }),
    );

    await run("[#4108] Turning off project templates makes a project-only command reach the model as typed", () =>
      withPromptRequest(async ({ peer, work, send }) => {
        putReviewTemplate(work);
        deepEqual((await send("/review auth.ts")).user, "Review auth.ts for correctness.");
        const { holdId } = await peer.hold("pi.prompt.templates", { thing: "pi.prompt.templates" });
        await peer.call(holdId, 0, { project: false });
        await peer.waitForMember(holdId, 2, value => value === false);
        deepEqual((await send("/review auth.ts")).user, "/review auth.ts");
      }),
    );

    // The prompt plugin seeds these Things before any settings are supplied.
    for (const { title, thing, kind, name, switches, members } of [
      {
        title: "[#3842] Pi seeds AGENTS.md files with all three switches on",
        thing: "pi-agents-files", kind: "pi.prompt.agents-files", name: "AGENTS.md files",
        switches: agentsSwitches, members: [1, 3, 4],
      },
      {
        title: "[#4034] Pi seeds Skills with both switches on",
        thing: "pi-skills", kind: "pi.prompt.skills", name: "Skills",
        switches: resourceSwitches, members: [2, 3],
      },
      {
        title: "[#4137] Pi seeds Prompt templates with both switches on",
        thing: "pi-templates", kind: "pi.prompt.templates", name: "Prompt templates",
        switches: resourceSwitches, members: [2, 3],
      },
    ] as const) {
      await run(title, () => withLiveDaemon(async ({ port }, { dir }) => {
        await withOwnerPeer(port, dir, async peer => {
          const { holdId } = await peer.hold(kind, { thing: kind });
          deepEqual(members.map(member => peer.getMember(holdId, member)), members.map(() => true));
          deepEqual(storedPromptSwitches(dir, thing), switches);

          const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
          try {
            const rows = db.query(
              "SELECT thing, name, made_by_kind, made_by_id FROM roam_prompt_things WHERE workspace = 'pi' AND kind = ?",
            ).all(kind);
            deepEqual(rows, [{ thing, name, made_by_kind: "plugin", made_by_id: "pi.prompt" }]);
          } finally {
            db.close();
          }
        });
      }));
    }

    // Batch 9 — live Things mutations, file operations, plugin lifecycle, and durable recovery.
    type BatchWorkspace = { workspace: string; name: string; parent: string | null; present: boolean };
    type BatchArchiveRow = { workspace: string; parent: string; name: string; archivedAt: number };
    type BatchArchive = { rows: BatchArchiveRow[]; moreAfter: boolean };

    const withBatchPeer = (
      check: (peer: ChordWsClient, fixture: { home: string; dir: string }) => Promise<void>,
    ) => withLiveDaemon(({ port }, fixture) => withOwnerPeer(port, fixture.dir, peer => check(peer, fixture)));

    function batchWorld(peer: ChordWsClient) {
      const place = (workspace: string) => peer.hold("pi.things.workspace", { workspace });
      const archiveList = (workspace: string) => peer.hold("pi.things.archived-list", { workspace });
      const make = async (parent: string, name: string, kind = "pi.things.folder") => {
        const hold = await place(parent);
        try {
          const { workspace } = JSON.parse((await peer.call(hold.holdId, 2, { kind, name, input: {} }))!) as { workspace: string };
          assert(workspace, "workspace creation returned no id");
          return workspace;
        } finally {
          peer.release(hold.holdId);
        }
      };
      const setArchived = async (parent: string, workspace: string, archived: boolean) => {
        const hold = await place(parent);
        try {
          deepEqual(JSON.parse((await peer.call(hold.holdId, 0, { workspace, archived }))!), { archived });
        } finally {
          peer.release(hold.holdId);
        }
      };
      const remove = async (parent: string, workspace: string) => {
        const hold = await place(parent);
        try {
          await peer.call(hold.holdId, 4, { workspace });
        } finally {
          peer.release(hold.holdId);
        }
      };
      const info = async (workspace: string) => {
        const hold = await place(workspace);
        try {
          return peer.getMember<BatchWorkspace>(hold.holdId, 2);
        } finally {
          peer.release(hold.holdId);
        }
      };
      return { place, archiveList, make, setArchived, remove, info };
    }

    await run("[#11439] A fresh Pi has one root and accepts creation under an existing workspace", () =>
      withBatchPeer(async (peer) => {
        const world = batchWorld(peer);
        const root = await world.place("home");
        deepEqual(peer.getMember<BatchWorkspace>(root.holdId, 2).parent, null);
        deepEqual(peer.getMember<BatchArchive>(root.holdId, 1).rows, []);
        const team = await world.make("home", "Team");
        const child = await world.make(team, "Child");
        deepEqual((await world.info(child)).parent, team);
        const absent = await world.place("absent-parent");
        await peer.callExpectError(absent.holdId, 2, { kind: "pi.things.folder", name: "Orphan", input: {} });
        deepEqual((await world.info("absent-parent")).present, false);
      }),
    );

    async function batchNativeMembers(dir: string, contract: ContractName, params: unknown) {
      const socket = createConnection(join(dir, "chord.sock"));
      const chunks = socket[Symbol.asyncIterator]();
      let pending = Buffer.alloc(0);
      const send = (wire: Uint8Array) => {
        const header = Buffer.from([0x43, 0x49, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0]);
        header.writeUInt32LE(wire.byteLength, 8);
        socket.write(Buffer.concat([header, wire]));
      };
      const read = async () => {
        while (pending.length < 12 || pending.length < 12 + pending.readUInt32LE(8)) {
          const chunk = await waitWithDeadline(chunks.next(), "Chord packet");
          assert(!chunk.done, "Chord closed before returning a packet");
          pending = Buffer.concat([pending, chunk.value]);
        }
        deepEqual([...pending.subarray(0, 4)], [0x43, 0x49, 1, 0]);
        deepEqual(pending.readUInt32LE(4), 2);
        const end = 12 + pending.readUInt32LE(8);
        const { frame } = decodeEnvelope(pending.subarray(12, end));
        pending = pending.subarray(end);
        return frame;
      };
      try {
        send(encodeHello(randomUUID()));
        const hello = await read();
        assert(hello.kind === "hello" && hello.protocol === WIRE_PROTOCOL_VERSION, JSON.stringify(hello));
        const { v, fp } = CONTRACTS[contract];
        send(encodeHold(1, contract, v, fp, params));
        const bound = await read();
        assert(bound.kind === "bound" && bound.holds.length === 1 && bound.holds[0].hold === 1, JSON.stringify(bound));
        return bound.holds[0].members;
      } finally {
        socket.destroy();
      }
    }

    await run("[#11528] Workspace info over chord.sock reports its parent independently of activity", () =>
      withBatchPeer(async (peer, { dir }) => {
        const world = batchWorld(peer);
        const child = await world.make("home", "Nested");
        for (const [id, parent] of [["home", null], [child, "home"]] as const) {
          const members = new Map(await batchNativeMembers(dir, "pi.things.workspace", { workspace: id }));
          const info = JSON.parse(members.get(2)!) as BatchWorkspace;
          const activity = JSON.parse(members.get(0)!) as { touchedAt: number; attention: string };
          deepEqual([info.workspace, info.parent, info.present], [id, parent, true]);
          assert(typeof activity.touchedAt === "number" && activity.attention === "none", JSON.stringify(activity));
          assert(!("touchedAt" in info) && !("parent" in activity), JSON.stringify({ info, activity }));
        }
      }),
    );

    await run("[#10445] A leaf refuses nested workspaces while its parent can make folders and sessions", () =>
      withBatchPeer(async (peer) => {
        const world = batchWorld(peer);
        const team = await world.make("home", "Team");
        const session = await world.make(team, "Leaf", "pi.sessions.session");
        const folder = await world.make(team, "Container");
        const leaf = await world.place(session);
        for (const kind of ["pi.things.folder", "pi.sessions.session", "pi.coding.project"]) {
          await peer.callExpectError(leaf.holdId, 2, { kind, name: "Impossible", input: {} });
        }
        deepEqual(peer.getMember<BatchArchive>(leaf.holdId, 1).rows, []);
        deepEqual((await world.info(folder)).parent, team);
      }),
    );

    await run("[#11447] Removing a workspace removes the Things living there", () =>
      withBatchPeer(async (peer, { dir }) => {
        const world = batchWorld(peer);
        const parent = await world.make("home", "Workspace");
        const local = await world.place(parent);
        const { thing } = JSON.parse((await peer.call(local.holdId, 1, {
          kind: "pi.markdown-documents.document", name: "Notes", input: { markdown: "# Notes" },
        }))!);
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          const stored = db.query("SELECT workspace_id FROM roam_arch_places WHERE thing_id = ?");
          deepEqual(stored.all(thing), [{ workspace_id: parent }]);
          await world.remove("home", parent);
          deepEqual(stored.all(thing), []);
          const { v, fp } = CONTRACTS["pi.things.thing-place"];
          const gone = await peer.holdRaw("pi.things.thing-place", v, fp, { thing });
          deepEqual(gone.frame.kind, "failed");
        } finally {
          db.close();
        }
      }),
    );

    await run("[#11514] Archive accepts a direct child and refuses a Thing, a grandchild, and an unknown workspace", () =>
      withBatchPeer(async (peer) => {
        const world = batchWorld(peer);
        const team = await world.make("home", "Team");
        const quiet = await world.make(team, "Quiet");
        const root = await world.place("home");
        const { thing } = JSON.parse((await peer.call(root.holdId, 1, {
          kind: "pi.markdown-documents.document", name: "Notes", input: {},
        }))!);
        for (const workspace of [thing, quiet, "no-workspace"]) {
          await peer.callExpectError(root.holdId, 0, { workspace, archived: true });
        }
        deepEqual((await world.info(quiet)).present, true);
        await world.setArchived("home", team, true);
        deepEqual((await world.info(quiet)).present, false);
      }),
    );

    await run("[#11518] Held workspaces and documents become unreadable while archived and return after restore", () =>
      withBatchPeer(async (peer) => {
        const world = batchWorld(peer);
        const team = await world.make("home", "Team");
        const child = await world.make(team, "Child");
        const held = await world.place(child);
        const made = JSON.parse((await peer.call(held.holdId, 1, {
          kind: "pi.markdown-documents.document", name: "Plan", input: { markdown: "# Plan" },
        }))!);
        const document = await peer.hold("pi.markdown-documents.document", { thing: made.thing });
        deepEqual(JSON.parse((await peer.call(document.holdId, 1, {}))!).markdown, "# Plan");
        await world.setArchived("home", team, true);
        await peer.waitForMember<BatchWorkspace>(held.holdId, 2, info => !info.present);
        await peer.callExpectError(document.holdId, 1, {});
        await world.setArchived("home", team, false);
        await peer.waitForMember<BatchWorkspace>(held.holdId, 2, info => info.present);
        deepEqual(JSON.parse((await peer.call(document.holdId, 1, {}))!).markdown, "# Plan");
      }),
    );

    await run("[#9900] Restoration removes access through an already held ArchivedPlace", () =>
      withBatchPeer(async (peer) => {
        const world = batchWorld(peer);
        const team = await world.make("home", "Team");
        const old = await world.make(team, "Old");
        await world.setArchived(team, old, true);
        const placed = await peer.hold("pi.things.archived-place", { workspace: old });
        deepEqual([peer.getMember(placed.holdId, 0), peer.getMember(placed.holdId, 1)], ["Old", team]);
        await world.setArchived(team, old, false);
        const failed = await peer.waitFor(frame => frame.kind === "state" &&
          frame.holds.some(hold => hold.hold === placed.holdId && hold.retired.includes(0)));
        deepEqual(failed.kind, "state");
        const { v, fp } = CONTRACTS["pi.things.archived-place"];
        deepEqual((await peer.holdRaw("pi.things.archived-place", v, fp, { workspace: old })).frame.kind, "failed");
      }),
    );

    async function batchFiles(peer: ChordWsClient) {
      const { holdId } = await peer.hold("pi.files.files", { machine: "local" });
      return {
        call: async (method: number, args: Record<string, unknown>) =>
          JSON.parse((await peer.call(holdId, method, args))!),
        refuse: (method: number, args: Record<string, unknown>) => peer.callExpectError(holdId, method, args),
      };
    }

    function batchWrite(home: string, files: Record<string, string | Uint8Array>) {
      for (const [name, contents] of Object.entries(files)) {
        const path = join(home, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents);
      }
    }

    await run("[#2332] A person with Use can read, inspect, and list the machine's files", () =>
      withBatchPeer(async (peer, { home }) => {
        const path = join(home, "hello.txt");
        writeFileSync(path, "Hello, Files!");
        const files = await batchFiles(peer);
        deepEqual(await files.call(9, { path }), { kind: "text", text: "Hello, Files!", size: 13 });
        const info = await files.call(5, { path });
        deepEqual([info.kind, info.path, info.name], ["file", path, "hello.txt"]);
        const list = await peer.hold("pi.files.folder", { machine: "local", path: home });
        const { rows } = peer.getMember<{ rows: { name: string; path: string }[] }>(list.holdId, 0);
        deepEqual(rows.map(row => [row.name, row.path]), [["hello.txt", path]]);
      }),
    );

    await run("[#2345] Folder choice and completion both use the resolved local spelling", () =>
      withBatchPeer(async (peer, { home }) => {
        batchWrite(home, { "real/sub/note.txt": "note" });
        symlinkSync("real", join(home, "alias"));
        const folder = join(home, "real/sub");
        const typed = `${home}/alias/./sub/../sub//`;
        const files = await batchFiles(peer);
        deepEqual(await files.call(4, { path: typed }), folder);
        deepEqual(await files.call(1, { folder: typed, prefix: "no" }), {
          folder, partial: false, entries: [{ name: "note.txt", kind: "file" }],
        });
      }),
    );

    await run("[#2347] A file on the way blocks folder creation and keeps its contents", () =>
      withBatchPeer(async (peer, { home }) => {
        const path = join(home, "occupied");
        writeFileSync(path, "still a file");
        const files = await batchFiles(peer);
        await files.refuse(6, { path: join(path, "child", "grandchild") });
        deepEqual(readFileSync(path, "utf8"), "still a file");
        deepEqual(readdirSync(home), ["occupied"]);
      }),
    );

    await run("[#2349] Folder planning refuses a file on the way and a dangling folder link", () =>
      withBatchPeer(async (peer, { home }) => {
        const path = join(home, "occupied");
        const link = join(home, "dangling");
        writeFileSync(path, "still a file");
        symlinkSync("absent", link);
        const files = await batchFiles(peer);
        await files.refuse(7, { path: join(path, "child") });
        await files.refuse(7, { path: join(link, "child") });
        deepEqual(readFileSync(path, "utf8"), "still a file");
        assert(!existsSync(join(home, "absent")), "planning created the dangling target");
      }),
    );

    await run("[#2350] Linux folder creation and planning refuse Windows drive spellings", () =>
      withBatchPeer(async (peer, { home }) => {
        const files = await batchFiles(peer);
        for (const path of ["C:/project/draft", "D:\\project\\draft"]) {
          for (const method of [6, 7]) {
            assert((await files.refuse(method, { path })).includes("absolute path"), path);
          }
        }
        deepEqual(readdirSync(home), []);
      }),
    );

    for (const { title, shown, hidden } of [
      { title: "[#2232] The default list hides dotted tool state, caches, and repository internals",
        shown: [".gitignore"], hidden: [".git", ".cache", ".DS_Store", ".zsh_history", ".venv"] },
      { title: "[#2233] The default list hides desktop junk regardless of case",
        shown: ["notes.txt"], hidden: ["Thumbs.db", "desktop.ini", ".DS_Store", "THUMBS.DB", "Desktop.INI"] },
      { title: "[#2234] Project dotfiles and files named for project tools remain visible",
        shown: [".gitignore", ".github", ".env", ".env.local", ".editorconfig", ".prettierrc.json", ".pi"], hidden: [".cache"] },
      { title: "[#2235] Ordinary folder entries are visible in the default list",
        shown: ["src", "README.md", "a.b", "env", "x.gitignore"], hidden: [] },
    ]) {
      await run(title, () => withBatchPeer(async (peer, { home }) => {
        for (const name of [...shown, ...hidden]) writeFileSync(join(home, name), name);
        const hold = await peer.hold("pi.files.folder", { machine: "local", path: home });
        const names = (hiddenHold: number) => peer.getMember<{ rows: { name: string }[] }>(hiddenHold, 0).rows.map(row => row.name).sort();
        deepEqual(names(hold.holdId), shown.toSorted());
        const all = await peer.hold("pi.files.folder", { machine: "local", path: home, hidden: true });
        deepEqual(names(all.holdId), [...shown, ...hidden].sort());
      }));
    }

    type BatchFound = { files: { path: string; kind: string; score: number }[]; partial: boolean };

    await run("[#2319] Folder-only search matches directory paths without returning their files", () =>
      withBatchPeer(async (peer, { home }) => {
        batchWrite(home, { "src/pi/readme.md": "", "src/pi-tools/index.ts": "", "notes/pi.txt": "" });
        const files = await batchFiles(peer);
        const result: BatchFound = await files.call(11, { path: home, query: "pi", only: "folders" });
        deepEqual(result.files.map(({ kind, path }) => [kind, path]).sort(), [
          ["directory", "src/pi"], ["directory", "src/pi-tools"],
        ]);
        deepEqual(result.partial, false);
      }),
    );

    await run("[#2320] File search ranks dotted paths after visible paths unless the query names a dot", () =>
      withBatchPeer(async (peer, { home }) => {
        batchWrite(home, { "src/env.ts": "", ".env": "", ".config/env.json": "", "docs/environment.md": "" });
        const files = await batchFiles(peer);
        const ordinary: BatchFound = await files.call(11, { folder: home, query: "env" });
        const paths = ordinary.files.map(row => row.path);
        const visible = paths.filter(path => !path.startsWith("."));
        assert(visible.includes("src/env.ts") && visible.includes("docs/environment.md"), JSON.stringify(paths));
        deepEqual(paths.slice(-2).sort(), [".config/env.json", ".env"]);
        const dotted: BatchFound = await files.call(11, { folder: home, query: ".env" });
        deepEqual(dotted.files[0]?.path, ".env");
      }),
    );

    await run("[#2321] Scores in the returned file search order never increase", () =>
      withBatchPeer(async (peer, { home }) => {
        batchWrite(home, { "todo": "", "src/to-do-list.ts": "", ".todo": "", "docs/todo-summary.txt": "" });
        const files = await batchFiles(peer);
        const result: BatchFound = await files.call(11, { folder: home, query: "todo" });
        deepEqual(result.files[0]?.path, "todo");
        assert(result.files.some(row => row.path === ".todo"), JSON.stringify(result));
        const scores = result.files.map(row => row.score);
        assert(scores.length >= 3 && scores.every(Number.isFinite), JSON.stringify(result));
        deepEqual(scores, scores.toSorted((a, b) => b - a));
      }),
    );

    await run("[#2325] Search charges skipped folders against its entry bound", () =>
      withBatchPeer(async (peer, { home }) => {
        batchWrite(home, { "node_modules/todo.txt": "ignored", ".git/todo.txt": "ignored", "src/todo.txt": "kept" });
        const call = await promptSwitchCommands(peer);
        const full = await call("files.search_bounded", { folder: home, query: "todo" });
        deepEqual(full.files, ["src/todo.txt"]);
        assert(full.entries_read >= 4 && !full.partial, JSON.stringify(full));
        const cut = await call("files.search_bounded", { folder: home, query: "todo", maxEntries: 2 });
        deepEqual([cut.partial, cut.entries_read], [true, 2]);
        assert(cut.files.every((path: string) => path === "src/todo.txt"), JSON.stringify(cut));
      }),
    );

    await run("[#2328] A search at its entry bound reports a partial listing", () =>
      withBatchPeer(async (peer, { home }) => {
        batchWrite(home, Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`todo-${i}.txt`, ""])));
        const call = await promptSwitchCommands(peer);
        const partial = await call("files.search_bounded", { folder: home, query: "todo", maxEntries: 7 });
        deepEqual([partial.entries_read, partial.partial, partial.files.length], [7, true, 7]);
        const full = await call("files.search_bounded", { folder: home, query: "todo" });
        deepEqual([full.entries_read, full.partial, full.files.length], [24, false, 24]);
        assert(partial.files.every((path: string) => full.files.includes(path)), JSON.stringify(partial));
      }),
    );

    await run("[#2144] A displaced index walk stays open until its active reader releases it", () =>
      withBatchPeer(async (peer, { home, dir }) => {
        batchWrite(home, { "a/one.ts": "", "b/two.ts": "" });
        const call = await promptSwitchCommands(peer);
        const acquire = (folder: string) => call("files.index_acquire", { conn_id: "reader", folder });
        const first = await acquire(home);
        const second = await acquire(join(home, "b"));
        assert(second.walk_id !== first.walk_id, JSON.stringify({ first, second }));
        assert(first.entries.includes("a/one.ts") && second.entries.includes("two.ts"), JSON.stringify({ first, second }));
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          const rows = db.query("SELECT active_readers, closed FROM roam_files_walks WHERE walk_id = ?");
          deepEqual(rows.get(first.walk_id), { active_readers: 1, closed: 0 });
          const released = await call("files.index_release", { walk_id: first.walk_id });
          deepEqual([released.active_readers, released.closed], [0, true]);
          deepEqual(rows.get(first.walk_id), { active_readers: 0, closed: 1 });
        } finally {
          db.close();
        }
      }),
    );

    await run("[#2145] Repeated searches reuse one directory walk and another folder replaces it", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        batchWrite(home, { "a/one.ts": "", "b/two.ts": "" });
        const call = await promptSwitchCommands(peer);
        const acquire = (folder: string) => call("files.index_acquire", { conn_id: "reuse", folder });
        const initial = await acquire(home);
        const again = await acquire(home);
        deepEqual([again.walk_id, again.active_readers], [initial.walk_id, 2]);
        for (const walk of [initial, again]) await call("files.index_release", { walk_id: walk.walk_id });
        const next = await acquire(join(home, "b"));
        assert(next.walk_id !== initial.walk_id && next.entries.includes("two.ts"), JSON.stringify(next));
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          deepEqual(db.query("SELECT walk_id, closed FROM roam_files_walks WHERE conn_id = ? ORDER BY walk_id").all("reuse"),
            [{ walk_id: initial.walk_id, closed: 1 }, { walk_id: next.walk_id, closed: 0 }]);
        } finally {
          db.close();
        }
      }),
    );

    await run("[#2146] A replacement for a stale walk indexes newly created files", () =>
      withBatchPeer(async (peer, { home }) => {
        const call = await promptSwitchCommands(peer);
        const args = { conn_id: "refresh", folder: home };
        writeFileSync(join(home, "first.ts"), "");
        const first = await call("files.index_acquire", args);
        deepEqual(first.entries, ["first.ts"]);
        writeFileSync(join(home, "second.ts"), "");
        await call("files.index_mark_stale", args);
        const next = await call("files.index_acquire", args);
        assert(next.walk_id !== first.walk_id, JSON.stringify(next));
        deepEqual([...next.entries].sort(), ["first.ts", "second.ts"]);
        const released = await call("files.index_release", { walk_id: first.walk_id });
        deepEqual(released.closed, true);
      }),
    );

    await run("[#2147] Closing a file-index consumer closes its idle walk", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const call = await promptSwitchCommands(peer);
        writeFileSync(join(home, "a.ts"), "");
        const { walk_id } = await call("files.index_acquire", { conn_id: "closing", folder: home });
        const released = await call("files.index_release", { walk_id });
        deepEqual(released.closed, false);
        await call("files.index_close", { conn_id: "closing" });
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          deepEqual(db.query("SELECT closed FROM roam_files_walks WHERE walk_id = ?").get(walk_id), { closed: 1 });
        } finally {
          db.close();
        }
      }),
    );

    for (const { title, updates, expected } of [
      { title: "[#2312] A failed folder source disappears and a recovered source returns",
        updates: [["a", "ready", "work"], ["a", "failed", "work"], ["a", "ready", "work"]],
        expected: [["work"], [], ["work"]] },
      { title: "[#2313] An independent folder source continues to publish while another source has failed",
        updates: [["a", "ready", "first"], ["b", "ready", "second"], ["a", "failed", "first"], ["b", "ready", "third"]],
        expected: [["first"], ["first", "second"], ["second"], ["third"]] },
      { title: "[#2314] A folder source whose watch ends stops contributing its folders",
        updates: [["a", "ready", "work"], ["a", "ended", "work"]],
        expected: [["work"], []] },
    ]) {
      await run(title, () => withBatchPeer(async (peer, { home }) => {
        const call = await promptSwitchCommands(peer);
        const workspace = await batchWorld(peer).make("home", "Files");
        const scope = { place: workspace, machine: "local" };
        for (const [index, [source_id, state, folder]] of updates.entries()) {
          const path = join(home, folder);
          mkdirSync(path, { recursive: true });
          await call("files.place_set_source", { ...scope, source_id, state, folders: [path] });
          deepEqual((await call("files.place_folders", scope)).sort(), expected[index].map(name => join(home, name)));
        }
      }));
    }

    await run("[#2405] An upload lands whole with a 255-byte filename", () =>
      withLiveDaemon(async ({ port }, { dir, home }) => {
        await withOwnerPeer(port, dir, async peer => {
          const { files, folder } = await prepareUpload(peer, home);
          const name = `${"n".repeat(251)}.txt`;
          const path = join(folder, name);
          deepEqual(Buffer.byteLength(name), 255);
          const { url } = JSON.parse((await peer.call(files.holdId, 12, { folder, name }))!) as { url: string };
          assert(url.startsWith("/x/pi.files/upload/"), url);
          const resp = await fetch(`http://127.0.0.1:${port}${url}`, { method: "PUT", body: "long" });
          deepEqual(resp.status, 200);
          deepEqual(readdirSync(folder), [name]);
          deepEqual(readFileSync(path, "utf8"), "long");
        });
      }),
    );

    const batchManifest = { name: "test.polls", version: "1.0.0", title: "Polls", description: "Team polls." };

    function batchPlugin(home: string, name: string, fields: Record<string, unknown> = {}) {
      const source = join(home, name);
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "plugin.json"), JSON.stringify({ ...batchManifest, name, ...fields }));
      return source;
    }

    async function batchControl(peer: ChordWsClient) {
      const { holdId } = await peer.holdRaw("things", 1, "0000000000000000", {});
      const call = async (method: string, args: Record<string, unknown> = {}) =>
        JSON.parse((await peer.call(holdId, 0, { method: `control.${method}`, ...args }))!);
      return {
        call,
        refuse: (method: string, args: Record<string, unknown>) =>
          peer.callExpectError(holdId, 0, { method: `control.${method}`, ...args }),
        install: (source: string) => call("install", { source }),
        switchPlugin: (plugin: string, on: boolean) => call("switch", { plugins: [plugin], on }),
      };
    }

    function batchApplyRecords(dir: string) {
      const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
      try {
        return db.query<{ outcome: string }, []>("SELECT outcome FROM roam_ctrl_apply_records ORDER BY seq")
          .all().map(row => JSON.parse(row.outcome));
      } finally {
        db.close();
      }
    }

    await run("[#7821] Control has no Apply record before its first rollout and numbers the first one 1", () =>
      withLiveDaemon(({ port }, { dir }) => withOwnerPeer(port, dir, async peer => {
        const control = await peer.hold("pi.control.plugins");
        deepEqual(peer.getMember(control.holdId, 1), null);
        deepEqual(batchApplyRecords(dir), []);
        deepEqual(JSON.parse((await peer.call(control.holdId, 0, {}))!), { seq: 1 });
        await peer.waitForMember<{ seq: number }>(control.holdId, 1, record => record?.seq === 1);
      }), root => ["--web-dir", makeWebFixture(root)]),
    );

    await run("[#7822] Control publishes a rollout to its watcher and numbers on from the persisted record", () =>
      withLiveDaemon(async ({ port }, { dir, restart }) => {
        let record: { seq: number };
        await withOwnerPeer(port, dir, async writer => {
          await withOwnerPeer(port, dir, async watcher => {
            const watched = await watcher.hold("pi.control.plugins");
            const applied = await batchControl(writer);
            deepEqual((await applied.call("apply")).seq, 1);
            record = await watcher.waitForMember<{ seq: number }>(watched.holdId, 1, value => value?.seq === 1);
            deepEqual(batchApplyRecords(dir), [record]);
          });
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const control = await peer.hold("pi.control.plugins");
          deepEqual(peer.getMember(control.holdId, 1), record!);
          deepEqual(JSON.parse((await peer.call(control.holdId, 0, {}))!), { seq: 2 });
          await peer.waitForMember<{ seq: number }>(control.holdId, 1, value => value?.seq === 2);
        });
      }, root => ["--web-dir", makeWebFixture(root)]),
    );

    await run("[#7823] Concurrent Apply callers leave the newer committed record on disk", () =>
      withLiveDaemon(({ port }, { dir }) => withOwnerPeer(port, dir, async first => {
        await withOwnerPeer(port, dir, async second => {
          const a = await batchControl(first);
          const b = await batchControl(second);
          const results = await Promise.all([a.call("apply"), b.call("apply")]);
          deepEqual(results.map(result => result.seq).sort(), [1, 2]);
          const records = batchApplyRecords(dir);
          deepEqual(records.map(record => record.seq), [1, 2]);
          deepEqual(await b.call("last_apply"), records[1]);
        });
      })),
    );

    await run("[#1880] An owner switch updates both the plugin list and its persisted switch", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const control = await batchControl(peer);
        const plugin = "test.polls";
        await control.install(batchPlugin(home, plugin));
        const find = async () => (await control.call("list")).plugins.find((row: { name: string }) => row.name === plugin);
        deepEqual((await find()).switch.on, true);
        deepEqual((await control.switchPlugin(plugin, false)).switched, [{ plugin, on: false }]);
        deepEqual((await find()).switch, { kind: "free", on: false, from: "app" });
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          deepEqual(db.query("SELECT is_on, switch_from FROM roam_ctrl_plugins WHERE name = ?").get(plugin),
            { is_on: 0, switch_from: "app" });
        } finally {
          db.close();
        }
      }),
    );

    await run("[#1881] Changing a serving plugin increments the pending Apply count and Apply clears it", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const entry = join(source, "server.ts");
        writeFileSync(entry, "export default 1;\n");
        await control.install(source);
        deepEqual(await control.call("to_apply"), { toApply: 0 });
        writeFileSync(entry, "export default 2;\n");
        deepEqual(await control.call("to_apply"), { toApply: 1 });
        const applied = await control.call("apply");
        deepEqual([applied.seq, applied.applied], [1, 1]);
        deepEqual(await control.call("to_apply"), { toApply: 0 });
      }),
    );

    await run("[#1883] A plugin switch batch naming an unknown plugin leaves its valid switch untouched", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const name = "test.polls";
        await control.install(batchPlugin(home, name));
        const before = await control.call("list");
        const why = await control.refuse("switch", { plugins: [name, "test.unknown"], on: false });
        assert(why.includes("test.unknown") && why.includes("no plugin has it"), why);
        deepEqual(await control.call("list"), before);
      }),
    );

    await run("[#1888] Plugin list reports switch origin, missing dependencies, and its formatted line", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const dep = "test.base";
        const name = "test.polls";
        await control.install(batchPlugin(home, dep));
        await control.switchPlugin(dep, false);
        await control.install(batchPlugin(home, name, { requires: [dep] }));
        const { plugins, lines } = await control.call("list");
        const row = plugins.find((item: { name: string }) => item.name === name);
        deepEqual([row.name, row.switch.on, row.requires, row.needs], [name, true, [dep], [dep]]);
        const base = plugins.find((item: { name: string }) => item.name === dep);
        deepEqual([row.state, base.state, base.switch.from], ["loaded", "off", "app"]);
        assert(lines.some((line: string) => line.includes(dep) && line.includes("off") && line.includes("1.0.0")),
          JSON.stringify({ row, lines }));
      }),
    );

    await run("[#1850] A source preview is inert and its ticket can publish the source exactly once", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const before = await control.call("sources");
        const preview = await control.call("preview", { source });
        deepEqual([preview.kind, preview.plugin, preview.version], ["ready", "test.polls", "1.0.0"]);
        assert(preview.ticket, JSON.stringify(preview));
        deepEqual(await control.call("sources"), before);
        const request = { ticket: preview.ticket };
        deepEqual((await control.call("install_ticket", request)).plugins, ["test.polls"]);
        const listed = await control.call("sources");
        deepEqual(listed.sources, [...before.sources, { source, layer: "app", plugins: ["test.polls"] }]);
        assert((await control.refuse("install_ticket", request)).includes("unknown ticket"), "ticket was reusable");
        deepEqual(await control.call("sources"), listed);
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          deepEqual(db.query("SELECT ticket FROM roam_ctrl_tickets WHERE ticket = ?").all(preview.ticket), []);
        } finally {
          db.close();
        }
      }),
    );

    await run("[#1857] Installing a preview switches on the offered requirement selected by the owner", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const dep = "test.base";
        await control.install(batchPlugin(home, dep));
        await control.switchPlugin(dep, false);
        const source = batchPlugin(home, "test.polls", { requires: [dep] });
        const preview = await control.call("preview", { source });
        deepEqual(preview.offered, [dep]);
        const result = await control.call("install_ticket", { ticket: preview.ticket, turnOn: [dep] });
        deepEqual([result.kind, result.switched, result.plugins], ["installed", true, ["test.polls"]]);
        const { plugins } = await control.call("list");
        const base = plugins.find((row: { name: string }) => row.name === dep);
        const polls = plugins.find((row: { name: string }) => row.name === "test.polls");
        deepEqual([base.switch.on, base.switch.from, polls.needs], [true, "app", []]);
      }),
    );

    await run("[#1859] A direct folder install resolves and lists the source in one call", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const before = await control.call("sources");
        const result = await control.install(source);
        deepEqual([result.kind, result.layer, result.plugins], ["installed", "app", ["test.polls"]]);
        const after = await control.call("sources");
        deepEqual(after.sources, [...before.sources, { source, layer: "app", plugins: ["test.polls"] }]);
      }),
    );

    await run("[#1861] The daemon lists plugin sources in source-key order", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const last = batchPlugin(home, "test.zebra");
        const first = batchPlugin(home, "test.apple");
        const middle = batchPlugin(home, "test.middle");
        for (const source of [last, first, middle]) await control.install(source);
        const { sources } = await control.call("sources");
        deepEqual(sources.map((item: { source: string }) => item.source), [first, middle, last]);
      }),
    );

    await run("[#9435] A plugin switched off by the owner remains off on the next start", () =>
      withLiveDaemon(async ({ port }, { dir, home, restart }) => {
        const name = "test.polls";
        await withOwnerPeer(port, dir, async peer => {
          const control = await batchControl(peer);
          await control.install(batchPlugin(home, name));
          await control.switchPlugin(name, false);
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const control = await batchControl(peer);
          const { plugins } = await control.call("list");
          const found = plugins.find((row: { name: string }) => row.name === name);
          deepEqual([found.state, found.switch.on, found.switch.from], ["off", false, "app"]);
        });
      }),
    );

    await run("[#8924] Source preview refuses a malformed manifest and one without a valid name", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const manifest = join(source, "plugin.json");
        for (const raw of ["{", "[]", "null", "{}", JSON.stringify({ ...batchManifest, name: "Test..Polls" })]) {
          writeFileSync(manifest, raw);
          const why = await control.refuse("preview", { source });
          assert(why.includes("plugin.json") || why.includes("name"), why);
        }
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          deepEqual(db.query("SELECT source_path FROM roam_ctrl_tickets").all(), []);
        } finally {
          db.close();
        }
      }),
    );

    await run("[#8927] Source preview accepts manifest field lengths at the bound and refuses one character past", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const manifest = join(source, "plugin.json");
        for (const [field, max] of [["name", 128], ["title", 200], ["description", 600], ["version", 256]] as const) {
          const value = field === "name" ? "test." + "a".repeat(max - 5) : "a".repeat(max);
          writeFileSync(manifest, JSON.stringify({ ...batchManifest, [field]: value }));
          deepEqual((await control.call("preview", { source })).kind, "ready");
          writeFileSync(manifest, JSON.stringify({ ...batchManifest, [field]: value + "b" }));
          const why = await control.refuse("preview", { source });
          assert(why.includes(field) && why.includes(String(max)), why);
        }
      }),
    );

    await run("[#8928] Source preview counts astral manifest characters as one code point", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls", { title: "🌱".repeat(200) });
        const accepted = await control.call("preview", { source });
        deepEqual([accepted.kind, accepted.plugin], ["ready", "test.polls"]);
        batchPlugin(home, "test.polls", { title: "🌱".repeat(201) });
        const why = await control.refuse("preview", { source });
        assert(why.includes("title") && why.includes("200"), why);
      }),
    );

    function batchDurable(dir: string, session: string) {
      const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
      try {
        const { cid } = db.query<{ cid: number }, [string]>(
          "SELECT cid FROM web_conversations WHERE session = ?",
        ).get(session)!;
        return db.transaction(() => ({
          tasks: db.query<{ id: number; kind: string; status: string; record: string; parent_task_id: number | null }, [number]>(
            "SELECT id, kind, status, record, parent_task_id FROM tasks WHERE conversation_id = ? ORDER BY id",
          ).all(cid),
          entries: db.query<{ id: number; record: string; commit_seq: number }, [number]>(
            "SELECT id, record, commit_seq FROM entries WHERE conversation_id = ? ORDER BY id",
          ).all(cid),
          docs: db.query<{ id: number; kind: string; retired_at: number | null; record: string }, [number]>(
            "SELECT id, kind, retired_at, record FROM documents WHERE scope_kind = 'conversation' AND owner_id = ? ORDER BY id",
          ).all(cid),
          submissions: db.query<{ id: number; status: string; run_epoch: number }, [number]>(
            "SELECT id, status, run_epoch FROM submissions WHERE conversation_id = ? ORDER BY id",
          ).all(cid),
          outbox: db.query<{ id: number }, [number]>(
            "SELECT id FROM durable_outbox WHERE conversation_id = ? ORDER BY id",
          ).all(cid),
        }))();
      } finally {
        db.close();
      }
    }

    function batchAnswer(peer: ChordWsClient, holdId: number, expected: string) {
      return peer.waitForMember<ChatView>(holdId, 1,
        view => view.docs["pi.assistant"]?.text === expected && !view.docs["pi.live"], 12000, expected);
    }

    const batchSubmit = (peer: ChordWsClient, holdId: number, prompt: string) =>
      peer.call(holdId, 2, { parts: [prompt], to: "agent" });

    const batchChat = (peer: ChordWsClient, session: string) =>
      peer.hold("pi.sessions.agent-conversation", { session, conversation: "1" });

    async function withBatchModel(
      check: (daemon: StartedDaemon, fixture: {
        dir: string; home: string; restart: () => Promise<StartedDaemon>;
      }, model: ReturnType<typeof createMockOpenAIServer>) => Promise<void>,
    ) {
      const model = createMockOpenAIServer();
      try {
        await withLiveDaemon((daemon, fixture) => check(daemon, fixture, model), undefined, {
          PI_BASE_URL: model.baseUrl, PI_ROAM_MODEL_CATALOG: new URL(model.baseUrl).origin,
        });
      } finally {
        model.close();
      }
    }

    async function batchCrash(daemon: StartedDaemon) {
      daemon.proc.kill("SIGKILL");
      await waitWithDeadline(daemon.exited, "crashed daemon to exit", 5000);
      deepEqual(daemon.proc.signalCode, "SIGKILL");
    }

    await run("[#22656] A settled answer, its committed entry, and its submission survive reopening", () =>
      withBatchModel(async (daemon, { dir, home, restart }, model) => {
        const answer = "The answer is 42.";
        let session = "";
        await withOwnerPeer(daemon.port, dir, async peer => {
          const opened = await openParitySession(peer, home);
          session = opened.session;
          model.enqueue({ text: answer });
          await batchSubmit(peer, opened.chat.holdId, "Answer?");
          await batchAnswer(peer, opened.chat.holdId, answer);
        });
        const before = batchDurable(dir, session);
        deepEqual(before.submissions.map(row => row.status), ["done"]);
        assert(before.entries.some(entry => entry.record.includes(answer)), JSON.stringify(before.entries));
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const chat = await batchChat(peer, session);
          deepEqual(peer.getMember<ChatView>(chat.holdId, 1).docs["pi.assistant"]?.text, answer);
          const after = batchDurable(dir, session);
          deepEqual({ entries: after.entries, submissions: after.submissions },
            { entries: before.entries, submissions: before.submissions });
          deepEqual(model.requests.length, 1);
        });
      }),
    );

    await run("[#23464] A new conversation Hold hydrates its transcript and built-in documents from the reopened WAL", () =>
      withBatchModel(async (daemon, { dir, home, restart }, model) => {
        let session = "";
        let expected: ChatView;
        await withOwnerPeer(daemon.port, dir, async peer => {
          const opened = await openParitySession(peer, home);
          session = opened.session;
          for (const [prompt, answer] of [["First question", "First answer"], ["Second question", "Second answer"]]) {
            model.enqueue({ text: answer });
            await batchSubmit(peer, opened.chat.holdId, prompt);
            expected = await batchAnswer(peer, opened.chat.holdId, answer);
          }
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const chat = await batchChat(peer, session);
          const restored = peer.getMember<ChatView>(chat.holdId, 1);
          deepEqual(restored, expected!);
          deepEqual(restored.docs["pi.user"]?.text, "Second question");
          deepEqual(restored.docs["pi.assistant"]?.text, "Second answer");
          const seen = JSON.stringify(restored.entries);
          assert(seen.includes("First question") && seen.includes("First answer"), seen);
        });
      }),
    );

    await run("[#23470] Live turn state retires at settlement and remounts for the following generation", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => {
        await withOwnerPeer(port, dir, async peer => {
          const { session, chat } = await openParitySession(peer, home);
          const ids: number[] = [];
          for (const name of ["first", "second"]) {
            const gate = Promise.withResolvers<void>();
            try {
              model.enqueue({ textChunks: [`partial ${name}`, " finished"], holdAfterChunk: 0, gate: gate.promise });
              await batchSubmit(peer, chat.holdId, `Run ${name}`);
              await peer.waitForMember<ChatView>(chat.holdId, 1,
                view => JSON.stringify(view.docs["pi.live"] ?? {}).includes(`partial ${name}`));
              const active = batchDurable(dir, session).docs.filter(doc => doc.kind === "pi.live" && doc.retired_at === null);
              assert(active.length === 1 && active[0].record.includes(`partial ${name}`), JSON.stringify(active));
              ids.push(active[0].id);
              gate.resolve();
              await batchAnswer(peer, chat.holdId, `partial ${name} finished`);
              const retired = batchDurable(dir, session).docs.find(doc => doc.id === active[0].id);
              assert(retired?.retired_at != null, JSON.stringify(retired));
            } finally {
              gate.resolve();
            }
          }
          assert(ids[0] !== ids[1], "the second turn reused a retired live document");
        });
      }),
    );

    await run("[case-23398] A real tool round records its result before the answer and settles the input", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => {
        await withOwnerPeer(port, dir, async peer => {
          const { session, chat } = await openParitySession(peer, home);
          writeFileSync(join(home, "note.txt"), "durable note");
          model.enqueue(
            { toolCalls: [{ id: "read-note", name: "read", args: { path: "note.txt" } }] },
            { text: "Done reading." },
          );
          await batchSubmit(peer, chat.holdId, "Read my note");
          await batchAnswer(peer, chat.holdId, "Done reading.");
          deepEqual(model.requests.length, 2);
          const message = model.requests[1].messages.find(message => message.tool_call_id === "read-note");
          deepEqual([message?.role, message?.content], ["tool", "durable note"]);
          const stored = batchDurable(dir, session);
          const tool = stored.tasks.find(task => task.kind === "tool_call");
          const parent = stored.tasks.find(task => task.id === tool?.parent_task_id);
          deepEqual([tool?.status, parent?.kind, parent?.status], ["terminal", "generation", "terminal"]);
          const toolEntry = stored.entries.findIndex(entry => entry.record.includes("durable note"));
          const answerEntry = stored.entries.findIndex(entry => entry.record.includes("Done reading."));
          assert(toolEntry > 0 && answerEntry > toolEntry, JSON.stringify(stored.entries));
          deepEqual(stored.submissions.map(row => row.status), ["done"]);
        });
      }),
    );

    await run("[case-23429] A live generation reads, edits, and runs a command before its final answer", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => {
        await withOwnerPeer(port, dir, async peer => {
          const { session, chat } = await openParitySession(peer, home);
          const file = join(home, "plan.txt");
          writeFileSync(file, "draft\n");
          model.enqueue(
            { toolCalls: [{ id: "inspect", name: "read", args: { path: "plan.txt" } }] },
            { toolCalls: [{ id: "edit", name: "edit", args: { path: "plan.txt", oldText: "draft", newText: "ready" } }] },
            { toolCalls: [{ id: "execute", name: "bash", args: { command: "cat plan.txt" } }] },
            { text: "The plan is ready." },
          );
          await batchSubmit(peer, chat.holdId, "Prepare and verify plan.txt");
          await batchAnswer(peer, chat.holdId, "The plan is ready.");
          deepEqual(readFileSync(file, "utf8"), "ready\n");
          deepEqual(model.requests.length, 4);
          const final = model.requests[3].messages;
          deepEqual(final.filter(message => message.role === "tool").map(message => message.tool_call_id),
            ["inspect", "edit", "execute"]);
          const result = final.find(message => message.tool_call_id === "execute");
          assert(String(result?.content).includes("ready"), JSON.stringify(result));
          const stored = batchDurable(dir, session);
          deepEqual(stored.tasks.filter(task => task.kind === "tool_call").map(task => task.status),
            ["terminal", "terminal", "terminal"]);
        });
      }),
    );

    await run("[case-23400] A tool omitted from the model's offer gets a durable rejection without executing", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => {
        await withOwnerPeer(port, dir, async peer => {
          const { session, chat } = await openParitySession(peer, home);
          const coding = await peer.hold("pi.tools.coding", { thing: "pi.tools.coding" });
          await peer.call(coding.holdId, 0, { tool: "write", on: false });
          model.enqueue(
            { toolCalls: [{ id: "unoffered", name: "write", args: { path: "not-written.txt", content: "no" } }] },
            { text: "The write was unavailable." },
          );
          await batchSubmit(peer, chat.holdId, "Try this write");
          await batchAnswer(peer, chat.holdId, "The write was unavailable.");
          const offers = model.requests[0].body.tools as { function: { name: string } }[];
          assert(!offers.some(tool => tool.function.name === "write"), JSON.stringify(offers));
          assert(!existsSync(join(home, "not-written.txt")), "unoffered write executed");
          const results = model.requests[1].messages.filter(message => message.tool_call_id === "unoffered");
          deepEqual(results.length, 1);
          assert(/unavailable|not offered|disabled/i.test(JSON.stringify(results[0])), JSON.stringify(results));
          const stored = batchDurable(dir, session);
          assert(stored.tasks.some(task => task.kind === "tool_call" && task.status === "terminal" &&
            task.record.includes("unoffered")), JSON.stringify(stored.tasks));
        });
      }),
    );

    await run("[#23034] Reopening a settled run preserves its original end without publishing another", () =>
      withBatchModel(async ({ port }, { dir, home, restart }, model) => {
        let session = "";
        await withOwnerPeer(port, dir, async peer => {
          const opened = await openParitySession(peer, home);
          session = opened.session;
          model.enqueue({ text: "Concluded." });
          await batchSubmit(peer, opened.chat.holdId, "Conclude");
          await batchAnswer(peer, opened.chat.holdId, "Concluded.");
        });
        const settled = batchDurable(dir, session);
        deepEqual(settled.outbox.length, 1);
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const chat = await batchChat(peer, session);
          deepEqual(peer.getMember<ChatView>(chat.holdId, 1).docs["pi.assistant"]?.text, "Concluded.");
          await peer.ping();
          deepEqual(batchDurable(dir, session), settled);
          deepEqual(model.requests.length, 1);
        });
      }),
    );

    await run("[#23210] A submission interrupted after placement settles the same durable record after reopening", () =>
      withBatchModel(async (daemon, { dir, home, restart }, model) => {
        const gate = Promise.withResolvers<void>();
        const first = "unfinished";
        let session = "";
        let submission: { id: number; status: string };
        try {
          await withOwnerPeer(daemon.port, dir, async peer => {
            const opened = await openParitySession(peer, home);
            session = opened.session;
            model.enqueue({ textChunks: [first], holdAfterChunk: 0, gate: gate.promise }, { text: "Settled after restart." });
            await batchSubmit(peer, opened.chat.holdId, "Finish this");
            await peer.waitForMember<ChatView>(opened.chat.holdId, 1,
              view => JSON.stringify(view.docs["pi.live"] ?? {}).includes(first));
            const pending = batchDurable(dir, session);
            deepEqual(pending.submissions.map(row => row.status), ["placed"]);
            submission = pending.submissions[0];
            await batchCrash(daemon);
          });
          const next = await restart();
          await withOwnerPeer(next.port, dir, async peer => {
            const chat = await batchChat(peer, session);
            await batchAnswer(peer, chat.holdId, "Settled after restart.");
            const stored = batchDurable(dir, session);
            deepEqual(stored.submissions.map(row => [row.id, row.status]), [[submission!.id, "done"]]);
            deepEqual(stored.entries.filter(row => row.record.includes("Finish this")).length, 1);
            deepEqual(model.requests.length, 2);
          });
        } finally {
          gate.resolve();
        }
      }),
    );

    await run("[#2700] Changing a conversation's model persists and controls the request after a daemon crash", () =>
      withBatchModel(async (daemon, { dir, home, restart }, model) => {
        let session = "";
        await withOwnerPeer(daemon.port, dir, async peer => {
          const opened = await openParitySession(peer, home);
          session = opened.session;
          model.enqueue({ text: "Initial model." });
          await batchSubmit(peer, opened.chat.holdId, "Identify initial model");
          await batchAnswer(peer, opened.chat.holdId, "Initial model.");
          const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
          await peer.call(agent.holdId, 0, {
            conversation: "1", model: { provider: "openai", model: "gpt-5.4-mini", thinking: "low" },
          });
          await batchCrash(daemon);
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const chat = await batchChat(peer, session);
          model.enqueue({ text: "Changed model." });
          await batchSubmit(peer, chat.holdId, "Identify new model");
          await batchAnswer(peer, chat.holdId, "Changed model.");
          deepEqual(model.requests.map(request => request.body.model), ["gpt-4o-mini", "gpt-5.4-mini"]);
          deepEqual(batchDurable(dir, session).submissions.map(row => row.status), ["done", "done"]);
        });
      }),
    );

    async function batchElevation(peer: ChordWsClient) {
      const world = batchWorld(peer);
      const workspace = await world.make("home", "Project");
      const sessionId = await world.make(workspace, "Session", "pi.sessions.session");
      const call = await promptSwitchCommands(peer);
      const ask = (why = "Review the project") => call("harness.ask_elevation", { workspace, sessionId, why });
      const approve = (request: string) => call("harness.approve_elevation", { request });
      const dock = await peer.hold("pi.things.session-elevations", { session: sessionId });
      return { world, workspace, sessionId, ask, approve, dock, call };
    }

    await run("[#10870] A session can request elevation at itself or above it, with a sibling excluded", () =>
      withBatchPeer(async peer => {
        const { world, workspace, sessionId, ask, call } = await batchElevation(peer);
        const sibling = await world.make(workspace, "Sibling");
        const { holdId } = await peer.holdRaw("things", 1, "0000000000000000", {});
        for (const target of [sibling, "missing-workspace"]) {
          await peer.callExpectError(holdId, 0, {
            method: "harness.ask_elevation", workspace: target, sessionId, why: "Read the workspace",
          });
        }
        const self = await call("harness.ask_elevation", { workspace: sessionId, sessionId, why: "Read my workspace" });
        const parent = await ask();
        assert(self.request && parent.request && self.request !== parent.request, JSON.stringify({ self, parent }));
        deepEqual([self.status, parent.status], ["open", "open"]);
      }),
    );

    await run("[#10872] Elevation requests require a reason of one to five hundred characters", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { workspace, sessionId, ask } = await batchElevation(peer);
        const { holdId } = await peer.holdRaw("things", 1, "0000000000000000", {});
        for (const why of ["", "a".repeat(501)]) {
          await peer.callExpectError(holdId, 0, { method: "harness.ask_elevation", workspace, sessionId, why });
        }
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          const rows = db.query("SELECT why FROM elev_requests WHERE session_id = ? ORDER BY rowid");
          deepEqual(rows.all(sessionId), []);
          await ask("a");
          const own = "b".repeat(500);
          await peer.call(holdId, 0, { method: "harness.ask_elevation", workspace: sessionId, sessionId, why: own });
          deepEqual(rows.all(sessionId), [{ why: "a" }, { why: own }]);
        } finally {
          db.close();
        }
      }),
    );

    await run("[#10873] Pending elevation requests for the same session and workspace share one receipt", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { sessionId, ask, call } = await batchElevation(peer);
        const first = await ask("First reason");
        const second = await ask("Another reason");
        deepEqual(second, first);
        const own = await call("harness.ask_elevation", { workspace: sessionId, sessionId, why: "Separate place" });
        assert(own.request && own.request !== first.request, JSON.stringify(own));
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          const found = db.query("SELECT request_id, why FROM elev_requests WHERE session_id = ? ORDER BY rowid").all(sessionId);
          deepEqual(found, [
            { request_id: first.request, why: "First reason" },
            { request_id: own.request, why: "Separate place" },
          ]);
        } finally {
          db.close();
        }
      }),
    );

    await run("[#10877] Approving an outside elevation commits the grant, Private session, and settled request", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { world, workspace, sessionId, ask, approve, dock, call } = await batchElevation(peer);
        const read = await world.place(sessionId);
        const { request } = await ask();
        deepEqual(peer.getMember<BatchWorkspace & { private: boolean }>(read.holdId, 2).private, false);
        deepEqual(peer.getMember(dock.holdId, 0), { rows: [], moreAfter: false });
        await approve(request);
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          const snapshot = db.query(`SELECT r.status, w.is_private, e.at_workspace, e.party_key, e.request_id
            FROM elev_requests r JOIN elev_workspaces w ON w.workspace_id = r.session_id
            JOIN elev_elevations e USING (request_id) WHERE r.request_id = ?`).get(request);
          deepEqual(snapshot, {
            status: "resolved", is_private: 1, at_workspace: workspace, party_key: `agent/${sessionId}`, request_id: request,
          });
        } finally {
          db.close();
        }
        await peer.waitForMember<{ rows: { at: string }[] }>(dock.holdId, 0,
          view => view.rows.length === 1 && view.rows[0].at === workspace);
        deepEqual((await call("harness.request_read", { request })).status, "resolved");
      }),
    );

    await run("[#10882] Two live callers answering one elevation request commit only one grant", () =>
      withLiveDaemon(({ port }, { dir }) => withOwnerPeer(port, dir, async first => {
        await withOwnerPeer(port, dir, async second => {
          const { ask, approve, sessionId, workspace } = await batchElevation(first);
          const { request } = await ask();
          const reply = await promptSwitchCommands(second);
          const results = await Promise.allSettled([approve(request), reply("harness.approve_elevation", { request })]);
          deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
          const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
          try {
            deepEqual(db.query("SELECT request_id, at_workspace FROM elev_elevations WHERE party_key = ?")
              .all(`agent/${sessionId}`), [{ request_id: request, at_workspace: workspace }]);
          } finally {
            db.close();
          }
        });
      })),
    );

    await run("[#10028] Removing a workspace-managed group clears its memberships, roles and invites, keeping the person", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { ask, approve, workspace, sessionId, call } = await batchElevation(peer);
        await approve((await ask()).request);
        const local = { workspace, sessionId };
        const { group } = await call("harness.make_group", { ...local, groupId: "reviewers", name: "Reviewers" });
        const person = "reviewer";
        await call("harness.add_person", { personId: person, name: "Reviewer" });
        await call("harness.add_member", { sessionId, group, person });
        await call("harness.set_role", { ...local, partyKey: `group/${group}`, role: "viewer" });
        const { invite } = await call("harness.invite", {
          ...local, group, inviteId: "review-link", role: "viewer", uses: 1, secret: randomUUID(),
        });
        deepEqual((await call("harness.group", { sessionId, group })).members, [person]);
        deepEqual(await call("harness.invites", local), [{ invite, role: "viewer" }]);
        const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
        try {
          const members = db.query("SELECT person_id FROM gobj_members WHERE group_id = ?");
          const roles = db.query("SELECT role FROM roam_arch_roles WHERE party_key = ?");
          deepEqual(members.all(group), [{ person_id: person }]);
          deepEqual(roles.all(`group/${group}`), [{ role: "viewer" }]);
          await call("harness.remove_group", { sessionId, group });
          deepEqual(await call("harness.groups", local), []);
          deepEqual(await call("harness.invites", local), []);
          deepEqual(members.all(group), []);
          deepEqual(roles.all(`group/${group}`), []);
          deepEqual(await call("harness.person_exists", { personId: person }), { exists: true });
        } finally {
          db.close();
        }
      }),
    );

    await run("[#7857] Unserved font assets fall back to the daemon's page HTML", () =>
      withLiveDaemon(async ({ port }) => {
        for (const name of ["departure-mono.css", "files/DepartureMono-Regular.woff2", "licenses/departure-mono.txt"]) {
          const response = await getLive(port, `/fonts/elanor/${name}`);
          deepEqual([response.status, response.headers.get("content-type")], [200, "text/html; charset=utf-8"]);
          assert((await response.text()).includes("<title>Pi Roam</title>"), name);
        }
      }),
    );

    // Batch 10 — file discovery, workspace state, plugin configuration, and daemon recovery.

    await run("[case-2356] A file hold resolves links and refreshes once a missing file appears", () =>
      withBatchPeer(async (peer, { home }) => {
        batchWrite(home, { "original.txt": "old" });
        symlinkSync("original.txt", join(home, "linked.txt"));
        const opened = await peer.hold("pi.files.file", { machine: "local", path: join(home, "linked.txt") });
        const found = peer.getMember<{ kind: string; entry: { path: string } }>(opened.holdId, 0);
        deepEqual([found.kind, found.entry.path], ["found", join(home, "original.txt")]);
        const path = join(home, "later.txt");
        const pending = await peer.hold("pi.files.file", { machine: "local", path });
        deepEqual(peer.getMember<{ kind: string }>(pending.holdId, 0).kind, "failed");
        writeFileSync(path, "ready");
        await peer.call(pending.holdId, 0, {});
        await peer.waitForMember<typeof found>(pending.holdId, 0, value =>
          value.kind === "found" && value.entry.path === path);
      }),
    );

    async function batch10Document(peer: ChordWsClient, workspace: string, name: string, markdown: string) {
      const hold = await batchWorld(peer).place(workspace);
      try {
        const result = await peer.call(hold.holdId, 1, {
          kind: "pi.markdown-documents.document", name, input: { markdown },
        });
        const { thing } = JSON.parse(result!) as { thing: string };
        assert(thing, "document creation returned no id");
        return thing;
      } finally {
        peer.release(hold.holdId);
      }
    }

    async function batch10ReadStore<T>(dir: string, read: (db: Database) => T): Promise<T> {
      const db = new Database(join(dir, "server", "store.sqlite"), { readonly: true });
      try {
        return read(db);
      } finally {
        db.close();
      }
    }

    await run("[case-9886] A held archive list orders independently archived descendants ahead of older entries", () =>
      withBatchPeer(async peer => {
        const world = batchWorld(peer);
        const team = await world.make("home", "Team");
        const branch = await world.make(team, "Branch");
        await world.make(branch, "Included in Branch", "pi.sessions.session");
        const older = await world.make(team, "Older", "pi.sessions.session");
        const newer = await world.make(team, "Newer", "pi.sessions.session");
        const list = await world.archiveList(team);
        await world.setArchived(team, older, true);
        await world.setArchived(team, branch, true);
        await world.setArchived(team, newer, true);
        const page = await peer.waitForMember<BatchArchive>(list.holdId, 0, view => view.rows.length === 3);
        deepEqual(page.rows.map(row => row.workspace), [newer, branch, older]);
        assert(page.rows[0].archivedAt > page.rows[1].archivedAt && page.rows[1].archivedAt > page.rows[2].archivedAt,
          JSON.stringify(page));
        deepEqual(page.moreAfter, false);
      }),
    );

    await run("[case-9898] An archived place returns its name and parent only while listed for restoration", () =>
      withBatchPeer(async peer => {
        const world = batchWorld(peer);
        const team = await world.make("home", "Team");
        const old = await world.make(team, "Archived");
        const live = await world.make(team, "Live");
        const descendant = await world.make(old, "Descendant");
        await world.setArchived(team, old, true);
        const { v, fp } = CONTRACTS["pi.things.archived-place"];
        const archived = await peer.hold("pi.things.archived-place", { workspace: old });
        deepEqual([peer.getMember(archived.holdId, 0), peer.getMember(archived.holdId, 1)], ["Archived", team]);
        const denied = [];
        for (const workspace of [live, descendant, "unknown"]) {
          const answer = await peer.holdRaw("pi.things.archived-place", v, fp, { workspace });
          assert(answer.frame.kind === "failed", JSON.stringify(answer.frame));
          denied.push(answer.frame.error);
        }
        deepEqual(new Set(denied).size, 1);
      }),
    );

    await run("[#11350] The server's native Things provider reports a document's place only while live", () =>
      withBatchPeer(async (peer, { dir }) => {
        const world = batchWorld(peer);
        const workspace = await world.make("home", "Notes");
        const thing = await batch10Document(peer, workspace, "Plan", "First draft");
        const where = new Map(await batchNativeMembers(dir, "pi.things.thing-place", { thing }));
        deepEqual(JSON.parse(where.get(0)!), workspace);
        await world.setArchived("home", workspace, true);
        await assertRejectsBatch10(batchNativeMembers(dir, "pi.things.thing-place", { thing }), "failed");
        await world.setArchived("home", workspace, false);
        deepEqual(new Map(await batchNativeMembers(dir, "pi.things.thing-place", { thing })), where);
      }),
    );

    await run("[#10546] Setting a mark writes its row and the default value removes it", () =>
      withBatchPeer(async (peer, { dir }) => {
        const row = await batchWorld(peer).make("home", "Review", "pi.sessions.session");
        const marks = await peer.hold("pi.things.my-marks", { workspace: "home" });
        const set = (value: boolean) => peer.call(marks.holdId, 0, { row, mark: "pi.sessions.starred", value });
        const stored = () => batch10ReadStore(dir, db =>
          db.query("SELECT value_enc FROM my_marks WHERE row_id = ? AND mark_name = 'pi.sessions.starred'").all(row));
        await set(true);
        deepEqual(await stored(), [{ value_enc: "b:1" }]);
        await set(false);
        deepEqual(await stored(), []);
      }),
    );

    await run("[case-11483] Workspace remove methods clear a local Thing and a direct child", () =>
      withBatchPeer(async (peer, { dir }) => {
        const world = batchWorld(peer);
        const workspace = await world.make("home", "Team");
        const child = await world.make(workspace, "Child");
        const thing = await batch10Document(peer, workspace, "Draft", "Delete me");
        const local = await world.place(workspace);
        await peer.call(local.holdId, 3, { thing });
        const { v, fp } = CONTRACTS["pi.things.thing-place"];
        deepEqual((await peer.holdRaw("pi.things.thing-place", v, fp, { thing })).frame.kind, "failed");
        await world.remove(workspace, child);
        deepEqual([(await world.info(child)).present, (await world.info(workspace)).present], [false, true]);
        deepEqual(await batch10ReadStore(dir, db =>
          db.query("SELECT thing_id FROM roam_arch_things WHERE thing_id = ?").all(thing)), []);
      }),
    );

    await run("[#3280] Document removal deletes its text without removing another document's text", () =>
      withBatchPeer(async (peer, { dir }) => {
        const world = batchWorld(peer);
        const space = await world.make("home", "Drafts");
        const removed = await batch10Document(peer, space, "Old", "Old text");
        const kept = await batch10Document(peer, space, "New", "New text");
        const hold = await world.place(space);
        await peer.call(hold.holdId, 3, { thing: removed });
        const docs = await batch10ReadStore(dir, db =>
          db.query("SELECT doc_id, markdown FROM roam_agent_docs WHERE workspace_id = ?").all(space));
        deepEqual(docs, [{ doc_id: kept, markdown: "New text" }]);
        const active = await peer.hold("pi.markdown-documents.document", { thing: kept });
        deepEqual(JSON.parse((await peer.call(active.holdId, 1, {}))!).markdown, "New text");
      }),
    );

    await run("[#1846] Installing a stale preview refuses a requirement switched off since the preview", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const base = "test.base";
        await control.install(batchPlugin(home, base));
        const source = batchPlugin(home, "test.polls", { requires: [base] });
        const preview = await control.call("preview", { source });
        deepEqual(preview.offered, []);
        await control.switchPlugin(base, false);
        const before = await control.call("sources");
        const error = await control.refuse("install_ticket", { ticket: preview.ticket });
        assert(error.includes(base) && error.includes("switched off after preview"), error);
        deepEqual(await control.call("sources"), before);
      }),
    );

    await run("[#1847] Preview refuses a plugin name taken by another source before issuing a ticket", () =>
      withBatchPeer(async (peer, { home, dir }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        await control.install(source);
        const duplicate = batchPlugin(join(home, "other"), "test.polls");
        const before = await control.call("sources");
        const why = await control.refuse("preview", { source: duplicate });
        assert(why.includes("test.polls"), why);
        deepEqual(await control.call("sources"), before);
        deepEqual(await batch10ReadStore(dir, db => db.query("SELECT source_path FROM roam_ctrl_tickets").all()), []);
      }),
    );

    await run("[#1858] A refused source install leaves the offered requirement switched off", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const base = "test.base";
        await control.install(batchPlugin(home, base));
        await control.switchPlugin(base, false);
        const source = batchPlugin(home, "test.polls", { requires: [base] });
        const preview = await control.call("preview", { source });
        deepEqual(preview.offered, [base]);
        await control.install(batchPlugin(join(home, "conflict"), "test.polls"));
        const before = await control.call("sources");
        await control.refuse("install_ticket", { ticket: preview.ticket, turnOn: [base] });
        deepEqual(await control.call("sources"), before);
        const { plugins } = await control.call("list");
        deepEqual(plugins.find((row: { name: string }) => row.name === base).switch.on, false);
      }),
    );

    await run("[#1878] Direct install publishes its source and returns the install status and output lines", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const before = await control.call("sources");
        const added = await control.install(source);
        deepEqual([added.kind, added.failed], ["installed", false]);
        assert(added.lines.some((line: string) => line.includes("test.polls")), JSON.stringify(added));
        deepEqual((await control.call("sources")).sources, [
          ...before.sources, { source, layer: "app", plugins: ["test.polls"] },
        ]);
      }),
    );

    await run("[#1879] Malformed install arguments are refused while the source-list command remains available", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        await control.install(source);
        const listed = await control.call("sources");
        for (const input of [{}, { source: ["not a string"] }, { source: null }]) {
          const why = await control.refuse("install", input);
          assert(why.includes("source"), why);
        }
        deepEqual(await control.call("sources"), listed);
      }),
    );

    await run("[#8922] A minimal plugin manifest installs with the default enabled switch and no requirements", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        await control.install(source);
        const { plugins } = await control.call("list");
        const plugin = plugins.find((row: { name: string }) => row.name === "test.polls");
        deepEqual([plugin.name, plugin.version, plugin.switch, plugin.requires, plugin.needs],
          ["test.polls", "1.0.0", { kind: "free", on: true, from: "default" }, [], []]);
      }),
    );

    await run("[#8926] Source preview names each missing, non-string, or empty required manifest field", () =>
      withBatchPeer(async (peer, { home, dir }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        for (const field of ["name", "title", "description", "version"]) {
          for (const value of [undefined, 42, ""]) {
            writeFileSync(join(source, "plugin.json"), JSON.stringify({ ...batchManifest, [field]: value }));
            const why = await control.refuse("preview", { source });
            assert(why.includes(field), JSON.stringify({ field, value, why }));
          }
        }
        deepEqual(await batch10ReadStore(dir, db => db.query("SELECT ticket FROM roam_ctrl_tickets").all()), []);
      }),
    );

    function batch10Policy(root: string, plugins: Record<string, unknown>) {
      const policyDir = join(root, "policy");
      mkdirSync(policyDir, { recursive: true, mode: 0o755 });
      chmodSync(policyDir, 0o755);
      const path = join(policyDir, "pi.json");
      writeFileSync(path, JSON.stringify({ plugins }), { mode: 0o600 });
      return path;
    }

    async function batch10RefusePolicy(plugins: Record<string, unknown>, expected: string[]) {
      const root = mkdtempSync(join(tmpdir(), "bp-"));
      let started: StartedDaemon | undefined;
      try {
        const policy = batch10Policy(root, plugins);
        const dir = join(root, "data");
        const home = join(root, "home");
        mkdirSync(home);
        let refusal = "";
        try {
          started = await startDaemonWithReadyFd(bin, ["--dir", dir, "--home", home, "--port", "0", "--policy", policy], baseEnv);
        } catch (error) {
          refusal = String(error);
        }
        assert(refusal.includes("Daemon exited early with 1."), refusal || "daemon accepted the invalid policy");
        for (const text of expected) assert(refusal.includes(text), refusal);
        assert(!existsSync(join(dir, "port.json")), "failed startup published a port");
      } finally {
        if (started) await stopLiveDaemon(started);
        rmSync(root, { recursive: true, force: true });
      }
    }

    await run("[#8960] An unknown device plugin policy key rejects startup", async () => {
      await batch10RefusePolicy({ deny: [], denied: [] }, ["denied"]);
    });

    await run("[#8968] A required device plugin name must meet the manifest naming rules", async () => {
      await batch10RefusePolicy({ required: ["Bad Plugin"] }, ["Invalid required plugins"]);
    });

    await run("[#8975] Device policy refuses to start with the same plugin required and denied", async () => {
      await batch10RefusePolicy({ required: ["test.polls"], deny: ["test.polls"] }, ["test.polls", "required", "denied"]);
    });

    await run("[#2644] An elevated session creates, fills, renames, empties, and removes a managed group", () =>
      withBatchPeer(async peer => {
        const { ask, approve, workspace, sessionId, call } = await batchElevation(peer);
        await approve((await ask()).request);
        const scope = { workspace, sessionId };
        const { group } = await call("harness.make_group", { ...scope, name: "Reviewers", groupId: "reviewers" });
        const person = "member";
        await call("harness.add_person", { personId: person, name: "Reviewer" });
        const member = { sessionId, group, person };
        await call("harness.add_member", member);
        deepEqual((await call("harness.group", member)).members, [person]);
        await call("harness.rename_group", { sessionId, group, name: "Readers" });
        deepEqual(await call("harness.groups", scope), [{ group, name: "Readers" }]);
        await call("harness.remove_member", member);
        deepEqual((await call("harness.group", member)).members, []);
        await call("harness.remove_group", { sessionId, group });
        deepEqual(await call("harness.groups", scope), []);
        deepEqual(await call("harness.person_exists", { personId: person }), { exists: true });
      }),
    );

    await run("[#2647] An Editor session cannot list or read a managed group", () =>
      withBatchPeer(async peer => {
        const { ask, approve, workspace, sessionId, call } = await batchElevation(peer);
        await approve((await ask()).request);
        const { group } = await call("harness.make_group", { workspace, sessionId, name: "Reviewers", groupId: "reviewers" });
        const editor = await batchWorld(peer).make(workspace, "Editor", "pi.sessions.session");
        await call("harness.set_role", { workspace, sessionId, partyKey: `agent/${editor}`, role: "editor" });
        await assertRejectsBatch10(call("harness.groups", { workspace, sessionId: editor }), "Share");
        await assertRejectsBatch10(call("harness.group", { group, sessionId: editor }), "Share");
        deepEqual(await call("harness.groups", { workspace, sessionId }), [{ group, name: "Reviewers" }]);
      }),
    );

    async function assertRejectsBatch10(promise: Promise<unknown>, expected: string) {
      const result = await Promise.allSettled([promise]);
      const failed = result[0];
      assert(failed.status === "rejected" && String(failed.reason).toLowerCase().includes(expected.toLowerCase()),
        JSON.stringify(failed.status === "rejected" ? String(failed.reason) : failed.value));
    }

    await run("[#2821] An elevated session gives a person a role that appears in the workspace share list", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { call, ask, approve, workspace, sessionId } = await batchElevation(peer);
        await approve((await ask()).request);
        await call("harness.add_person", { personId: "reviewer", name: "Reviewer" });
        const share = await peer.hold("pi.things.share-list", { workspace });
        const partyKey = "person/reviewer";
        await call("harness.set_role", { workspace, sessionId, partyKey, role: "viewer" });
        await peer.waitForMember<{ rows: unknown[] }>(share.holdId, 0, value =>
          value.rows.some(row => JSON.stringify(row).includes("reviewer")));
        const roles = await batch10ReadStore(dir, db =>
          db.query("SELECT party_key, role FROM roam_arch_roles WHERE at_id = ? AND party_key = ?").all(workspace, partyKey));
        deepEqual(roles, [{ party_key: partyKey, role: "viewer" }]);
      }),
    );

    await run("[#5964] A browser with an existing sign-in can redeem a fresh owner link exactly once", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const previous = await liveBrowserToken(port, dir);
        const { token } = JSON.parse(await unixExchange(join(dir, "server.sock"), { kind: "owner-link" }));
        const headers = { Authorization: `Bearer ${previous}`, "Content-Type": "application/json" };
        const redeem = () => getLive(port, "/_pi-roam/sign-in/owner/", {
          method: "POST", headers, body: JSON.stringify({ token }),
        });
        const grant = await redeem();
        deepEqual(grant.status, 200);
        const next = await grant.json() as { ok: boolean; token: string; person: string };
        assert(next.ok && next.token && next.token !== previous, "owner sign-in was not renewed");
        const person = async (token: string) => {
          const response = await getLive(port, "/_pi-roam/signed-in", { headers: { Authorization: `Bearer ${token}` } });
          deepEqual(response.status, 200);
          return (await response.json() as { person: string }).person;
        };
        deepEqual([await person(next.token), await person(previous)], [next.person, next.person]);
        deepEqual((await redeem()).status, 403);
      }),
    );

    // Compare the prompt received by the provider with the expected expanded send.
    for (const { title, body, examples } of [
      { title: "[#4049] A send without arguments substitutes empty positional and all-argument fields",
        body: "<$1><$@><$ARGUMENTS><${@:2}>", examples: [["", "<><><><>"]] },
      { title: "[#4052] Inline placeholders expand without expanding unknown names",
        body: "pre$@post $arguments $X", examples: [["a", "preapost $arguments $X"]] },
      { title: "[#4053] Positional defaults handle absent and empty arguments and preserve supplied ones",
        body: "Focus on ${1:-correctness}.",
        examples: [["", "Focus on correctness."], ['""', "Focus on correctness."], ["speed", "Focus on speed."]] },
      { title: "[#4054] Defaults for both all-argument placeholders apply to an empty send",
        body: "${@:-everything} / ${ARGUMENTS:-all}",
        examples: [["", "everything / all"], ["a b", "a b / a b"]] },
      { title: "[#4055] An argument slice starts at its requested position",
        body: "<${@:2}> <${@:0}> <${@:9}>", examples: [["a b c", "<b c> <a b c> <>"]] },
      { title: "[#4058] Tabs and newlines outside quotes delimit a template send's arguments",
        body: "[$1][$2][$3]", examples: [["  a\n\n\tb  c  ", "[a][b][c]"]] },
      { title: "[#4061] Apostrophes in a word remain literal in a template send",
        body: "[$1][$2][$3][$4][$5]", examples: [["why doesn't the user's cache", "[why][doesn't][the][user's][cache]"]] },
      { title: "[#4062] Unclosed quotes remain literal in the arguments received by a template",
        body: "<$1> <$2> <$3>", examples: [['say "hello world', '<say> <"hello> <world>'], ["'tis the", "<'tis> <the> <>"]] },
      { title: "[#4066] A template that uses every argument appends nothing",
        body: "Review $1 for ${2:-correctness}.", examples: [["plan.md clarity", "Review plan.md for clarity."]] },
    ]) {
      await run(title, () => withPromptRequest(async ({ work, send }) => {
        putReviewTemplate(work, body);
        for (const [input, expected] of examples) {
          const command = input ? `/review ${input}` : "/review";
          deepEqual((await send(command)).user, expected);
        }
      }));
    }

    await run("[#3937] An empty working-folder AGENTS.md contributes no system section", () =>
      withPromptRequest(async ({ home, work, send }) => {
        const file = join(work, "AGENTS.md");
        writeFileSync(join(home, "AGENTS.md"), "Read the local notes.");
        writeFileSync(file, "");
        const empty = await send("First");
        assert(empty.system.includes("Read the local notes.") && !empty.system.includes(file), empty.system);
        writeFileSync(file, "Review the draft.");
        const populated = await send("Second");
        assert(populated.system.includes("Review the draft."), populated.system);
      }),
    );

    await run("[#3941] Working in the server home includes its global AGENTS.md only once", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => {
        const note = "Home-only instructions.";
        writeFileSync(join(home, "AGENTS.md"), note);
        await withOwnerPeer(port, dir, async peer => {
          const { chat } = await openParitySession(peer, home);
          model.enqueue({ text: "Understood." });
          await batchSubmit(peer, chat.holdId, "Read the context.");
          await batchAnswer(peer, chat.holdId, "Understood.");
          const system = model.requests[0].messages.filter(message => message.role === "system");
          deepEqual(JSON.stringify(system).split(note).length - 1, 1);
        });
      }),
    );

    await run("[#3864] Creating an ancestor AGENTS.md changes the next request in an existing session", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => {
        const work = join(home, "project", "child");
        batchWrite(home, { "project/child/AGENTS.md": "Child notes." });
        await withOwnerPeer(port, dir, async peer => {
          const { chat } = await openParitySession(peer, work);
          const middle = "New notes in the parent.";
          for (const [i, reply] of ["First answer.", "Second answer."].entries()) {
            model.enqueue({ text: reply });
            await batchSubmit(peer, chat.holdId, "Read the context.");
            await batchAnswer(peer, chat.holdId, reply);
            const system = JSON.stringify(model.requests[i].messages.filter(message => message.role === "system"));
            assert(system.includes("Child notes."), system);
            deepEqual(system.includes(middle), i > 0);
            writeFileSync(join(home, "project/AGENTS.md"), middle);
          }
        });
      }),
    );

    await run("[#6402] Renaming a terminal updates an existing list and a fresh hold", () =>
      withBatchPeer(async (peer, { home }) => {
        const session = await batchWorld(peer).make("home", "Work", "pi.sessions.session");
        const held = await peer.hold("pi.terminals.terminals", { session });
        const { terminal } = JSON.parse((await peer.call(held.holdId, 2, {
          name: "Initial", at: { machine: "local", folder: home }, size: { cols: 80, rows: 24 },
        }))!) as { terminal: string };
        try {
          type Page = { rows: { terminal: string; name: string }[] };
          const has = (name: string) => ({ rows }: Page) => rows.some(row => row.terminal === terminal && row.name === name);
          await peer.waitForMember<Page>(held.holdId, 1, has("Initial"));
          await peer.call(held.holdId, 3, { terminal, name: "Renamed" });
          await peer.waitForMember<Page>(held.holdId, 1, has("Renamed"));
          const fresh = await peer.hold("pi.terminals.terminals", { session });
          assert(has("Renamed")(peer.getMember<Page>(fresh.holdId, 1)), "fresh list has the old name");
        } finally {
          await peer.call(held.holdId, 1, { terminal, force: true });
        }
      }),
    );

    await run("[#6398] A terminal at an idle shell prompt closes without force", () =>
      withLiveDaemon(({ port }, { dir, home }) => withOwnerPeer(port, dir, async peer => {
        const session = await batchWorld(peer).make("home", "Work", "pi.sessions.session");
        const held = await peer.hold("pi.terminals.terminals", { session });
        const { terminal } = JSON.parse((await peer.call(held.holdId, 2, {
          name: "Shell", at: { machine: "local", folder: home }, size: { cols: 80, rows: 24 },
        }))!) as { terminal: string };
        const { url } = JSON.parse((await peer.call(held.holdId, 0, { terminal }))!) as { url: string };
        const socket = new WebSocket(`ws://127.0.0.1:${port}${url}`, {
          headers: { Origin: `http://127.0.0.1:${port}` },
        } as unknown as string[]);
        socket.binaryType = "arraybuffer";
        try {
          await waitWithDeadline(new Promise<void>((resolve, reject) => {
            let output = "";
            socket.addEventListener("message", event => {
              if (event.data instanceof ArrayBuffer) output += dec.decode(event.data);
              if (output.includes("$ ") || output.includes("# ")) resolve();
            });
            socket.addEventListener("error", () => reject(new Error("terminal attach failed")), { once: true });
          }), "idle shell prompt", 5000);
          const ended = new Promise<void>(resolve => socket.addEventListener("message", event => {
            if (typeof event.data === "string" && JSON.parse(event.data).type === "ended") resolve();
          }));
          deepEqual(JSON.parse((await peer.call(held.holdId, 1, { terminal, force: false }))!).kind, "closed");
          await waitWithDeadline(ended, "closed shell", 5000);
          await peer.waitForMember<{ rows: { terminal: string }[] }>(held.holdId, 1,
            value => !value.rows.some(row => row.terminal === terminal));
        } finally {
          socket.close();
        }
      })),
    );

    await run("[#2327] Bounded search stops reading at the supplied entry budget and reports a partial result", () =>
      withBatchPeer(async (peer, { home }) => {
        for (let i = 0; i < 30; i++) writeFileSync(join(home, `report-${i}.txt`), "");
        const call = await promptSwitchCommands(peer);
        const before = await call("files.search_bounded", { folder: home, query: "report", maxEntries: 30 });
        const limited = await call("files.search_bounded", { folder: home, query: "report", maxEntries: 3 });
        deepEqual([limited.partial, limited.entries_read, limited.files.length], [true, 3, 3]);
        deepEqual([before.entries_read, before.files.length], [30, 30]);
        assert(limited.files.every((path: string) => before.files.includes(path)), JSON.stringify(limited));
      }),
    );

    await run("[case-3290] Making, replacing, and editing a document enforce the same UTF-8 byte ceiling", () =>
      withBatchPeer(async (peer, { dir }) => {
        const markdown = "é".repeat(1_048_576);
        const world = batchWorld(peer);
        const workspace = await world.make("home", "Drafts");
        const held = await world.place(workspace);
        const kind = "pi.markdown-documents.document";
        await peer.callExpectError(held.holdId, 1, { kind, name: "Oversized", input: { markdown: markdown + "x" } });
        const check = () => batch10ReadStore(dir, db => db.query(
          "SELECT name, length(CAST(markdown AS BLOB)) AS bytes, version FROM roam_agent_docs WHERE workspace_id = ?",
        ).all(workspace));
        deepEqual(await check(), []);
        const thing = await batch10Document(peer, workspace, "Draft", markdown.slice(1) + "ok");
        const document = await peer.hold(kind, { thing });
        const before = await check();
        deepEqual(before, [{ name: "Draft", bytes: 2_097_152, version: 1 }]);
        await peer.callExpectError(document.holdId, 3, { markdown: markdown + "x" });
        await peer.callExpectError(document.holdId, 0, { edits: [{ old: "ok", new: "new" }] });
        deepEqual(await check(), before);
      }),
    );

    await run("[case-3288] Sequential document edits match the latest text and refuse an ambiguous match atomically", () =>
      withBatchPeer(async (peer, { dir }) => {
        const workspace = await batchWorld(peer).make("home", "Drafts");
        const thing = await batch10Document(peer, workspace, "Draft", "first second");
        const document = await peer.hold("pi.markdown-documents.document", { thing });
        const read = async () => JSON.parse((await peer.call(document.holdId, 1, {}))!).markdown;
        await peer.call(document.holdId, 0, { edits: [
          { old: "first", new: "third" }, { old: "third second", new: "ready ready" },
        ] });
        deepEqual(await read(), "ready ready");
        await peer.callExpectError(document.holdId, 0, { edits: [
          { old: "ready", new: "bad" }, { old: "absent", new: "never" },
        ] });
        deepEqual(await read(), "ready ready");
        deepEqual(storedMarkdown(dir, thing), "ready ready");
      }),
    );

    await run("[#2069] A fresh daemon seeds one This device Thing at its root", () =>
      withBatchPeer(async (peer, { dir }) => {
        const kind = "pi.environments.this-device";
        const held = await peer.hold(kind, { thing: "local" });
        deepEqual(peer.getMember(held.holdId, 0), "This device");
        const rows = await batch10ReadStore(dir, db => db.query(
          "SELECT t.name, p.workspace_id FROM roam_arch_things t JOIN roam_arch_places p USING (thing_id) WHERE t.kind_name = ?",
        ).all(kind));
        deepEqual(rows, [{ name: "This device", workspace_id: "home" }]);
      }),
    );

    await run("[#2070] Reopening a daemon retains the same single This device identifier", () =>
      withLiveDaemon(async (daemon, { dir, restart }) => {
        const devices = () => batch10ReadStore(dir, db =>
          db.query("SELECT thing_id FROM roam_arch_things WHERE kind_name = 'pi.environments.this-device'").all());
        const read = async (port: number) => {
          await withOwnerPeer(port, dir, async peer => {
            const h = await peer.hold("pi.environments.this-device", { thing: "local" });
            deepEqual(peer.getMember(h.holdId, 1), "ready");
          });
          return devices();
        };
        const before = await read(daemon.port);
        deepEqual(before.length, 1);
        deepEqual(await read((await restart()).port), before);
      }),
    );

    await run("[#2072] The local machine and its This device hold report ready together", () =>
      withBatchPeer(async peer => {
        const device = await peer.hold("pi.environments.this-device", { thing: "local" });
        const machines = await peer.hold("pi.environments.machines", { workspace: "home" });
        deepEqual(peer.getMember(device.holdId, 1), "ready");
        const rows = peer.getMember<{ rows: { machine: string; status: string }[] }>(machines.holdId, 0).rows;
        deepEqual(rows.filter(row => row.machine === "local").map(row => row.status), ["ready"]);
      }),
    );

    await run("[#5676] The session Things list marks its own agent fixed", () =>
      withBatchPeer(async peer => {
        const session = await batchWorld(peer).make("home", "Work", "pi.sessions.session");
        const list = await peer.hold("pi.things.things-list", { workspace: session, kind: "pi.sessions.agent", from: "here" });
        const rows = peer.getMember<{ rows: { kind: string; fixed: boolean }[] }>(list.holdId, 0).rows;
        deepEqual(rows.map(({ kind, fixed }) => [kind, fixed]), [["pi.sessions.agent", true]]);
      }),
    );

    await run("[#5510] The first sent message replaces the stand-in title and subsequent turns keep that name", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { chat, session } = await openParitySession(peer, home, true);
        const world = batchWorld(peer);
        deepEqual((await world.info(session)).name, "New session");
        model.enqueue({ text: "First answer." });
        await batchSubmit(peer, chat.holdId, "Review the draft");
        await batchAnswer(peer, chat.holdId, "First answer.");
        deepEqual((await world.info(session)).name, "Review the draft");
        model.enqueue({ text: "Second answer." });
        await batchSubmit(peer, chat.holdId, "Read the next version");
        await batchAnswer(peer, chat.holdId, "Second answer.");
        deepEqual((await world.info(session)).name, "Review the draft");
      })),
    );

    await run("[#5516] Sending to a session with an explicit name preserves that name", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { chat, session } = await openParitySession(peer, home);
        model.enqueue({ text: "Done." });
        await batchSubmit(peer, chat.holdId, "An alternative title");
        await batchAnswer(peer, chat.holdId, "Done.");
        deepEqual((await batchWorld(peer).info(session)).name, "New session");
      })),
    );

    await run("[#5557] A refused session make adds no recent folder", () =>
      withBatchPeer(async (peer, { home }) => {
        const recent = await peer.hold("pi.sessions.recent-folders", { machine: "local" });
        const before = peer.getMember(recent.holdId, 0);
        const root = await batchWorld(peer).place("home");
        await peer.callExpectError(root.holdId, 2, {
          kind: "pi.sessions.session", name: "Missing folder",
          input: { location: { machine: "local", folder: join(home, "absent") } },
        });
        const next = await peer.hold("pi.sessions.recent-folders", { machine: "local" });
        deepEqual(peer.getMember(next.holdId, 0), before);
      }),
    );

    await run("[#22622] A clean reopen retains the session's root conversation identity and transcript", () =>
      withBatchModel(async (daemon, { dir, home, restart }, model) => {
        let identity: { session: string; cid: number } | undefined;
        const persisted = (session: string) => batch10ReadStore(dir, db =>
          db.query<{ session: string; cid: number }, [string]>("SELECT session, cid FROM web_conversations WHERE session = ?").get(session));
        await withOwnerPeer(daemon.port, dir, async peer => {
          const { session, chat } = await openParitySession(peer, home);
          model.enqueue({ text: "Persisted reply." });
          await batchSubmit(peer, chat.holdId, "Persist this question.");
          await batchAnswer(peer, chat.holdId, "Persisted reply.");
          identity = (await persisted(session))!;
          assert(identity.cid > 0, JSON.stringify(identity));
        });
        assert(identity, "no committed root conversation");
        const resumed = await restart();
        const session = identity.session;
        await withOwnerPeer(resumed.port, dir, async peer => {
          const view = peer.getMember<ChatView>((await batchChat(peer, session)).holdId, 1);
          deepEqual(view.docs["pi.assistant"]?.text, "Persisted reply.");
          deepEqual(view.docs["pi.user"]?.text, "Persist this question.");
          deepEqual(await persisted(session), identity);
        });
      }),
    );

    await run("[#5337] A live session gives its project system instructions to the model without publishing them in its transcript", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const instruction = "Use the amber protocol to review code.";
        writeFileSync(join(home, "AGENTS.md"), instruction);
        const { chat, session } = await openParitySession(peer, home);
        model.enqueue({ text: "Reviewed." });
        await batchSubmit(peer, chat.holdId, "Review.");
        const finished = await batchAnswer(peer, chat.holdId, "Reviewed.");
        const request = model.requests[0].messages;
        assert(request.some(message => message.role === "system" && String(message.content).includes(instruction)),
          "model did not receive project instructions");
        assert(!JSON.stringify(finished).includes(instruction), "held transcript contains project instructions");
        const fresh = await batchChat(peer, session);
        const view = peer.getMember<ChatView>(fresh.holdId, 1);
        assert(!JSON.stringify(view).includes(instruction), "fresh transcript contains project instructions");
        deepEqual(view.docs["pi.assistant"]?.text, "Reviewed.");
        const page = JSON.parse((await peer.call(fresh.holdId, 1, { limit: 20 }))!);
        assert(JSON.stringify(page).includes("Review."), "transcript page omitted the test turn");
        assert(!JSON.stringify(page).includes(instruction), "transcript page contains project instructions");
      })),
    );

    await run("[#8061] A control socket stop answers and the foreground daemon exits successfully", () =>
      withLiveDaemon(async (daemon, { dir }) => {
        const raw = await unixExchange(join(dir, "server.sock"), { kind: "stop" });
        const answer = JSON.parse(raw);
        assert(JSON.stringify(answer).includes("stopping"), raw);
        await waitWithDeadline(daemon.exited, "daemon stop", 5000);
        deepEqual(daemon.exitCode(), 0);
        assert(!existsSync(join(dir, "chord.sock")), "Chord socket remained after shutdown");
      }),
    );

    await run("[#8046] A new daemon clears stale sockets after its predecessor is killed", () =>
      withLiveDaemon(async (daemon, { dir, restart }) => {
        await batchNativeMembers(dir, "pi.things.workspace", { workspace: "home" });
        await batchCrash(daemon);
        assert(existsSync(join(dir, "chord.sock")) && existsSync(join(dir, "server.sock")),
          "expected sockets from the killed process");
        const next = await restart();
        assert(next.pid !== daemon.pid, "startup reused the killed process");
        const native = new Map(await batchNativeMembers(dir, "pi.things.workspace", { workspace: "home" }));
        deepEqual(JSON.parse(native.get(2)!).present, true);
        deepEqual((await getLive(next.port, "/health")).status, 200);
      }),
    );

    await run("[#7858] The daemon serves its branded tokens stylesheet to a signed-out visitor", () =>
      withLiveDaemon(async ({ port }) => {
        for (const path of ["/tokens.css", "/invite/tokens.css"]) {
          const response = await getLive(port, path);
          deepEqual([response.status, response.headers.get("content-type")], [200, "text/css; charset=utf-8"]);
          const css = await response.text();
          assert(css.includes("--semantic-color-background-canvas:"), `${path} has no canvas background token`);
        }
      }),
    );

    for (const { title, text, description, argumentHint } of [
      { title: "[#4094] A template without a description uses the first nonempty body line",
        text: "---\nargument-hint: <file>\n---\n\n\nExplain $1.\nThen stop.\n", description: "Explain $1.", argumentHint: "<file>" },
      { title: "[#4096] A template without either description or body has an empty description",
        text: "---\nargument-hint: x\n---\n", description: "", argumentHint: "x" },
    ]) {
      await run(title, () => withPromptProject(async fixture => {
        const path = putPromptFile(join(fixture.work, ".pi/prompts/review.md"), text);
        const templates = await promptTemplates(fixture);
        deepEqual(templates.map(row => [row.path, row.description, row.argumentHint]),
          [[path, description, argumentHint]]);
      }));
    }

    await run("[#4095] A template's fallback description marks a first line longer than sixty characters", () =>
      withPromptProject(async fixture => {
        putPromptFile(join(fixture.work, ".pi/prompts/long.md"), "x".repeat(61) + "\n");
        putPromptFile(join(fixture.work, ".pi/prompts/exact.md"), "y".repeat(60) + "\n");
        deepEqual((await promptTemplates(fixture)).map(({ name, description }) => [name, description]),
          [["exact", "y".repeat(60)], ["long", "x".repeat(60) + "..."]]);
      }),
    );

    await run("[#4099] A template with no frontmatter sends its entire body", () =>
      withPromptRequest(async ({ work, send }) => {
        putReviewTemplate(work, "Say hi.\nSecond line.");
        deepEqual((await send("/review")).user, "Say hi.\nSecond line.");
      }),
    );

    await run("[#4101] A template send uses the supplied fallback for a missing argument", () =>
      withPromptRequest(async ({ work, send }) => {
        putReviewTemplate(work);
        deepEqual((await send("/review plan.md")).user, "Review plan.md for correctness.");
      }),
    );

    await run("[#4126] Template holds preserve full paths, source labels, and hints from both search roots", () =>
      withPromptProject(async fixture => {
        const project = putPromptFile(join(fixture.work, ".pi/prompts/review.md"),
          "---\nargument-hint: <scope>\n---\nReview.");
        const user = putPromptFile(join(fixture.home, ".config/pi/prompts/explain.md"),
          "---\nargument-hint: <subject>\n---\nExplain.");
        deepEqual((await promptTemplates(fixture)).map(({ name, path, source, argumentHint }) =>
          [name, path, source, argumentHint]),
          [["review", project, "project", "<scope>"], ["explain", user, "user", "<subject>"]]);
      }),
    );

    await run("[#5677] Session creation stores a stand-in only when first-message naming was requested", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const pending = await openParitySession(peer, home, true);
        const explicit = await openParitySession(peer, home, false);
        const rows = await batch10ReadStore(dir, db => db.query(
          "SELECT session_id, stand_in FROM rs_agents WHERE session_id IN (?, ?)",
        ).all(pending.session, explicit.session));
        deepEqual(new Map(rows.map(row => {
          const { session_id, stand_in } = row as { session_id: string; stand_in: string };
          return [session_id, stand_in];
        })), new Map([[pending.session, "New session"], [explicit.session, ""]]));
      }),
    );

    await run("[case-11605] A selection loses both sessions when their folder is archived and restores each row once", () =>
      withBatchPeer(async peer => {
        const world = batchWorld(peer);
        const branch = await world.make("home", "Branch");
        const first = await world.make(branch, "First", "pi.sessions.session");
        const second = await world.make(branch, "Second", "pi.sessions.session");
        const spared = await world.make("home", "Spared", "pi.sessions.session");
        const held = await peer.hold("pi.things.selection-list", { workspace: "home" });
        type Selection = { rows: { row: string }[] };
        const sessions = (page: Selection) => page.rows.map(row => row.row)
          .filter(row => [first, second, spared].includes(row)).sort();
        const all = [first, second, spared].sort();
        deepEqual(sessions(peer.getMember(held.holdId, 0)), all);
        await world.setArchived("home", branch, true);
        const hidden = await peer.waitForMember<Selection>(held.holdId, 0, page => sessions(page).length === 1);
        deepEqual(sessions(hidden), [spared]);
        await world.setArchived("home", branch, false);
        const restored = await peer.waitForMember<Selection>(held.holdId, 0, page => sessions(page).length === 3);
        deepEqual(sessions(restored), all);
      }),
    );

    await run("[#9985] Revoking elevation removes the Admin grant and preserves the underlying Editor role", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { call, ask, approve, workspace, sessionId, dock } = await batchElevation(peer);
        const { request } = await ask();
        await approve(request);
        const partyKey = `agent/${sessionId}`;
        await call("harness.set_role", { workspace, sessionId, partyKey, role: "editor" });
        const read = () => batch10ReadStore(dir, db => ({
          grant: db.query("SELECT party_key FROM elev_elevations WHERE at_workspace = ? AND party_key = ?").all(workspace, partyKey),
          role: db.query("SELECT role FROM roam_arch_roles WHERE at_id = ? AND party_key = ?").all(workspace, partyKey),
        }));
        deepEqual(await read(), { grant: [{ party_key: partyKey }], role: [{ role: "editor" }] });
        await call("harness.take_back_elevation", { workspace, sessionId });
        await peer.waitForMember<{ rows: unknown[] }>(dock.holdId, 0, page => page.rows.length === 0);
        deepEqual(await read(), { grant: [], role: [{ role: "editor" }] });
        await assertRejectsBatch10(call("harness.make_group", {
          workspace, sessionId, name: "Review", groupId: "review",
        }), "Share");
      }),
    );

    await run("[#2695] A session can ask for a new grant after its first granted elevation is taken back", () =>
      withBatchPeer(async peer => {
        const { ask, approve, workspace, sessionId, dock, call } = await batchElevation(peer);
        const first = await ask("First request");
        await approve(first.request);
        await peer.waitForMember<{ rows: { at: string }[] }>(dock.holdId, 0,
          page => page.rows.some(row => row.at === workspace));
        await call("harness.take_back_elevation", { workspace, sessionId });
        await peer.waitForMember<{ rows: unknown[] }>(dock.holdId, 0, page => page.rows.length === 0);
        const next = await ask("Second request");
        assert(next.request !== first.request, "renewal reused the old request");
        deepEqual(next.status, "open");
        await approve(next.request);
        await peer.waitForMember<{ rows: { at: string }[] }>(dock.holdId, 0,
          page => page.rows.some(row => row.at === workspace));
      }),
    );

    await run("[#5952] Fifty sign-ins are visible initially and paging exposes the remaining sign-ins once", () =>
      withLiveDaemon(async ({ port }, { dir }) => {
        const tokens = [];
        for (let i = 0; i < 52; i++) tokens.push(await liveBrowserToken(port, dir));
        const peer = await ChordWsClient.connect(port, tokens[0]);
        try {
          await peer.hello();
          const held = await peer.hold("pi.sign-in.mine");
          type SignIns = { rows: { signIn: string; lastUsedAt: number; kind: string }[]; moreAfter: boolean };
          const first = peer.getMember<SignIns>(held.holdId, 0);
          deepEqual([first.rows.length, first.moreAfter], [50, true]);
          const current = tokens[0].split(".")[0];
          assert(first.rows.every(row => row.signIn !== current), "the oldest sign-in was on the first page");
          await peer.call(held.holdId, 1, {});
          const next = await peer.waitForMember<SignIns>(held.holdId, 0, page => !page.moreAfter);
          deepEqual(next.rows.slice(0, 50), first.rows);
          deepEqual(next.rows.filter(row => row.kind === "browser").map(row => row.signIn).sort(),
            tokens.map(token => token.split(".")[0]).sort());
          const newest = next.rows.map(row => row.lastUsedAt);
          deepEqual(newest, newest.toSorted((a, b) => b - a));
        } finally {
          peer.close();
        }
      }),
    );

    await run("[#23223] A provider sees an idle send only after its submission and input are present in SQLite", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        const streamed = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const prompt = "Observe the committed input.";
        model.enqueue({
          textChunks: ["Started", " and finished."],
          holdAfterChunk: 0, onChunkHeld: () => streamed.resolve(), gate: release.promise,
        });
        try {
          await batchSubmit(peer, chat.holdId, prompt);
          await waitWithDeadline(streamed.promise, "provider received the committed input");
          const during = batchDurable(dir, session);
          deepEqual(during.submissions.length, 1);
          deepEqual(during.entries.filter(entry => entry.record.includes(prompt)).length, 1);
          assert(model.requests[0].messages.some(message => message.role === "user" && message.content === prompt),
            "provider request omitted the submitted input");
        } finally {
          release.resolve();
        }
        await batchAnswer(peer, chat.holdId, "Started and finished.");
        deepEqual(batchDurable(dir, session).submissions.map(row => row.status), ["done"]);
      })),
    );

    await run("[#2071] This device keeps its fixed root placement after a removal is refused", () =>
      withBatchPeer(async (peer, { dir }) => {
        const get = () => batch10ReadStore(dir, db => db.query<{ thing: string; fixed: number; parent: string }, []>(
          "SELECT t.thing_id AS thing, t.is_fixed AS fixed, p.workspace_id AS parent FROM roam_arch_things t " +
          "JOIN roam_arch_places p USING (thing_id) WHERE t.kind_name = 'pi.environments.this-device'",
        ).all());
        const initial = await get();
        deepEqual(initial.map(row => [row.fixed, row.parent]), [[1, "home"]]);
        const root = await batchWorld(peer).place("home");
        await peer.callExpectError(root.holdId, 3, { thing: initial[0].thing });
        deepEqual(await get(), initial);
        const device = await peer.hold("pi.environments.this-device", { thing: "local" });
        deepEqual(peer.getMember(device.holdId, 1), "ready");
      }),
    );

    // Batch 11 — daemon startup, plugins, workspace state, and durable generations.
    await run("[#8112] A malformed device policy prevents startup and identifies its file", async () => {
      const root = mkdtempSync(join(tmpdir(), "rp-"));
      let daemon: StartedDaemon | undefined;
      try {
        const policy = batch10Policy(root, {});
        writeFileSync(policy, "{\n  \"plugins\": [\n}");
        const dir = join(root, "data");
        const home = join(root, "home");
        mkdirSync(home);
        try {
          daemon = await startDaemonWithReadyFd(bin, ["--dir", dir, "--home", home, "--port", "0", "--policy", policy], baseEnv);
        } catch (error) {
          const reason = String(error);
          assert(reason.includes(policy) && /json|parse/i.test(reason), reason);
          assert(!existsSync(join(dir, "port.json")), "the refused startup advertised a port");
          return;
        }
        throw new Error("The daemon started with a malformed device policy");
      } finally {
        if (daemon) await stopLiveDaemon(daemon);
        rmSync(root, { recursive: true, force: true });
      }
    });

    await run("[#8972] Device policy refuses plugin directories writable by other users", async () => {
      const root = mkdtempSync(join(tmpdir(), "rp-"));
      try {
        const repository = batchPlugin(root, "test.polls");
        chmodSync(repository, 0o777);
        await batch10RefusePolicy({ sources: [repository] }, [repository, "permissions"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // Upstream command.test.ts and files.test.ts.
    await run("[#8023] The Pi list reports a running daemon with no config file", () =>
      withLiveDaemon(async ({ proc }, { dir }) => {
        assert(!existsSync(join(dir, "pi.json")), "the fixture supplied a configuration");
        const listed = runCli(bin, ["list", "--json", "--dir", dir], baseEnv);
        deepEqual(listed.status, 0);
        const { pis } = JSON.parse(listed.stdout);
        deepEqual(pis.map((row: { state: string; dataDir: string }) => [row.state, row.dataDir]), [["running", dir]]);
        deepEqual(proc.exitCode, null);
      }),
    );

    await run("[#8029] Listing an empty Pi directory returns a successful empty list", async () => {
      const dir = mkdtempSync(join(tmpdir(), "rp-"));
      try {
        const result = runCli(bin, ["list", "--json", "--dir", dir], baseEnv);
        deepEqual(result.status, 0);
        deepEqual(JSON.parse(result.stdout).pis, []);
        deepEqual(readdirSync(dir), []);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await run("[#8268] Startup rejects invalid decimal ports without opening a listener", async () => {
      const root = mkdtempSync(join(tmpdir(), "rp-"));
      try {
        const dir = join(root, "data");
        for (const value of ["1.5", "NaN", "-1", "65536"]) {
          const result = runCli(bin, ["start", "--dir", dir, "--port", value], baseEnv, 4000);
          assert(result.status !== 0 && result.stderr.includes("--port"), `${value}: ${result.stderr}`);
          assert(!existsSync(join(dir, "port.json")), "invalid port was published");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    await run("[#8269] Reopening the data directory restores its private permissions", () =>
      withLiveDaemon(async (first, { dir, restart }) => {
        deepEqual(statSync(dir).mode & 0o777, 0o700);
        await stopLiveDaemon(first);
        chmodSync(dir, 0o755);
        await restart();
        deepEqual(statSync(dir).mode & 0o777, 0o700);
      }),
    );

    await run("[#8060] CLI stop lets the foreground daemon exit cleanly on its own", () =>
      withLiveDaemon(async (daemon, { dir }) => {
        const stopped = runCli(bin, ["stop", "--dir", dir, "--wait", "5"], baseEnv, 8000);
        deepEqual(stopped.status, 0);
        assert(/stopped/i.test(stopped.stdout) && !/killed/i.test(stopped.stdout), stopped.stdout);
        await waitWithDeadline(daemon.exited, "foreground daemon to exit", 5000);
        deepEqual([daemon.proc.exitCode, daemon.proc.signalCode], [0, null]);
      }),
    );

    await run("[#8079] Starting with an occupied port fails promptly and reports the listener conflict", async () => {
      const listener = createServer();
      const listening = new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(0, "127.0.0.1", resolve);
      });
      const root = mkdtempSync(join(tmpdir(), "rp-"));
      let running: StartedDaemon | undefined;
      try {
        await waitWithDeadline(listening, "port reservation", 3000);
        const { port } = listener.address() as { port: number };
        const home = join(root, "home");
        const data = join(root, "data");
        mkdirSync(home);
        try {
          running = await startDaemonWithReadyFd(bin, ["--dir", data, "--home", home, "--port", String(port)], baseEnv);
        } catch (error) {
          const text = String(error);
          assert(text.includes("Daemon exited early with 1.") && text.includes("AddressInUse") && text.includes(`127.0.0.1:${port}`), text);
          assert(!existsSync(join(data, "port.json")), "failed daemon published a port");
          return;
        }
        throw new Error("Daemon reported ready with the port already taken");
      } finally {
        try {
          if (running) await stopLiveDaemon(running);
        } finally {
          await new Promise<void>(resolve => listener.close(() => resolve()));
          rmSync(root, { recursive: true, force: true });
        }
      }
    });

    // Upstream test/plugin-policy.test.ts and plugins/control/test/sources-object.test.ts.
    for (const { title, policy, expected } of [
      { title: "[#8961] Source policy requires exactly one tag in each allowSources entry",
        policy: { allowSources: [{ npm: "@acme/*", git: "example.test/acme/*" }] }, expected: ["allowSources/0"] },
    ]) {
      await run(title, async () => batch10RefusePolicy(policy, expected));
    }

    await run("[#9140] A source whose manifest changes after preview needs a fresh ticket", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const first = await control.call("preview", { source });
        batchPlugin(home, "test.polls", { version: "2.0.0" });
        const error = await control.refuse("install_ticket", { ticket: first.ticket });
        assert(/changed|again|stale/i.test(error), error);
        deepEqual((await control.call("sources")).sources, []);
        const fresh = await control.call("preview", { source });
        deepEqual(fresh.version, "2.0.0");
        deepEqual((await control.call("install_ticket", { ticket: fresh.ticket })).plugins, ["test.polls"]);
      }),
    );

    await run("[#9138] A folder source installed through a symlink is listed by its real path", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.polls");
        const alias = join(home, "alias");
        symlinkSync(source, alias);
        await control.install(alias);
        const { sources } = await control.call("sources");
        deepEqual(sources, [{ layer: "app", source, plugins: ["test.polls"] }]);
      }),
    );

    await run("[#9145] Source staging rejects an empty folder and an ordinary file", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const empty = join(home, "empty");
        const file = join(home, "file");
        mkdirSync(empty);
        writeFileSync(file, "ordinary file");
        for (const path of [empty, file]) assert((await control.refuse("preview", { source: path })).length > 0, path);
        deepEqual((await control.call("sources")).sources, []);
      }),
    );

    // Upstream plugins/terminals/test/terminals-object.test.ts.
    async function batch11Terminal(
      peer: ChordWsClient, home: string, check: (holdId: number, terminal: string) => Promise<void>, folder?: string,
    ) {
      const session = await batchWorld(peer).make("home", "Terminal session", "pi.sessions.session");
      const { holdId } = await peer.hold("pi.terminals.terminals", { session });
      const { terminal } = JSON.parse((await peer.call(holdId, 2, {
        name: "Shell", at: { machine: "local", folder }, size: { cols: 80, rows: 24 },
      }))!) as { terminal: string };
      try {
        const row = await peer.waitForMember<{ rows: { terminal: string; location: { folder: string } }[] }>(
          holdId, 1, page => page.rows.some(entry => entry.terminal === terminal));
        const entry = row.rows.find(value => value.terminal === terminal)!;
        deepEqual(entry.location.folder, folder ?? home);
        await check(holdId, terminal);
      } finally {
        await peer.call(holdId, 1, { terminal, force: true });
      }
    }

    await run("[#6393] A browser terminal attachment address admits one connection", () =>
      withLiveDaemon(async ({ port }, { dir, home }) => withOwnerPeer(port, dir, async peer => {
        await batch11Terminal(peer, home, async (hold, terminal) => {
          const { url } = JSON.parse((await peer.call(hold, 0, { terminal }))!) as { url: string };
          const connect = () => new WebSocket(`ws://127.0.0.1:${port}${url}`, {
            headers: { Origin: `http://127.0.0.1:${port}` },
          } as unknown as string[]);
          const first = connect();
          let repeated: WebSocket | undefined;
          try {
            const opened = (socket: WebSocket) => new Promise<boolean>(resolve => {
              socket.addEventListener("open", () => resolve(true), { once: true });
              socket.addEventListener("error", () => resolve(false), { once: true });
            });
            deepEqual(await waitWithDeadline(opened(first), "first terminal attachment", 5000), true);
            repeated = connect();
            deepEqual(await waitWithDeadline(opened(repeated), "spent terminal attachment", 5000), false);
            deepEqual(first.readyState, WebSocket.OPEN);
          } finally {
            repeated?.close();
            first.close();
          }
        }, home);
      })),
    );

    await run("[#6404] The v1 terminal contract grants resize and theme on a live terminal", () =>
      withBatchPeer(async (peer, { home }) => {
        await batch11Terminal(peer, home, async (hold, terminal) => {
          await peer.call(hold, 4, { terminal, size: { cols: 99, rows: 29 } });
          await peer.call(hold, 5, { terminal, foreground: 0xeeeeee, background: 0x222222 });
          const incompatible = await peer.holdRaw("pi.terminals.terminals", 2, "c80403a6f00180c1", {});
          deepEqual(incompatible.frame.kind, "failed");
        }, home);
      }),
    );

    // Upstream prompt discovery and assembly through the daemon's list and send paths.
    for (const { title, header, body, description, hint } of [
      { title: "[#3868] Template frontmatter is consumed and its body reaches the model trimmed",
        header: "name: review\ndescription: Reviews a change.", body: "\n# Review\nRead the patch.\n",
        description: "Reviews a change.", hint: null },
      { title: "[#3869] Quoted frontmatter values retain their escaped quotes",
        header: 'description: "Says \\"hi\\": twice"\nargument-hint: \'it\'\'s\'',
        body: "Use this template.", description: 'Says "hi": twice', hint: "it's" },
      { title: "[#3871] A plain frontmatter value continues on its indented line",
        header: "description: Reviews code\n  for bugs.\nname: review",
        body: "Review the code.", description: "Reviews code for bugs.", hint: null },
      { title: "[#3872] A frontmatter comment after a plain value is excluded",
        header: "description: Short review # author note", body: "Read the change.",
        description: "Short review", hint: null },
      { title: "[#3874] A nested frontmatter key cannot replace a top-level template field",
        header: "metadata:\n  description: Wrong value\ndescription: Correct value",
        body: "Use the top-level description.", description: "Correct value", hint: null },
      { title: "[#4093] A template lists its description and argument hint and sends its body",
        header: "description: Explain a file\nargument-hint: <file>", body: "Explain the source.",
        description: "Explain a file", hint: "<file>" },
      { title: "[#4097] An omitted template argument hint stays empty",
        header: "description: Check spelling.", body: "Read the prose.",
        description: "Check spelling.", hint: null },
      { title: "[#4098] A blank description falls back to the first body line",
        header: 'description: ""', body: "Explain the code.\nStop when done.",
        description: "Explain the code.", hint: null },
    ]) {
      await run(title, () => withPromptRequest(async ({ work, send, peer }) => {
        putReviewTemplate(work, `---\n${header}\n---\n${body}\n`);
        const files = await peer.hold("pi.prompt.templates-list", { machine: "local", folder: work, workspace: "home" });
        const { templates } = peer.getMember<FoundTemplates>(files.holdId, 0);
        deepEqual(templates.map(template => [template.name, template.description, template.argumentHint ?? null]),
          [["review", description, hint]]);
        deepEqual((await send("/review")).user, body.trim());
      }));
    }

    await run("[#4127] Template discovery lists both same-name files with their source", () =>
      withPromptProject(async fixture => {
        const project = putPromptFile(join(fixture.work, ".pi/prompts/review.md"), "Project review.");
        const user = putPromptFile(join(fixture.home, ".config/pi/prompts/review.md"), "User review.");
        deepEqual((await promptTemplates(fixture)).map(row => [row.name, row.source, row.path, row.description]), [
          ["review", "project", project, "Project review."], ["review", "user", user, "User review."],
        ]);
      }),
    );

    await run("[#3945] A turn with no AGENTS.md file has no project-context section", () =>
      withPromptRequest(async ({ send }) => {
        const result = await send("No project instructions needed.");
        assert(!result.system.includes("AGENTS.md") && !result.system.includes("Project Context"), result.system);
      }),
    );

    await run("[#3906] Removing an AGENTS.md file drops its section on the next turn", () =>
      withPromptRequest(async ({ work, send }) => {
        const path = join(work, "AGENTS.md");
        const instructions = "Write a changelog entry for each release.";
        writeFileSync(path, instructions);
        assert((await send("Read the release rules.")).system.includes(instructions), "first request omitted the file");
        rmSync(path);
        assert(!(await send("Review again.")).system.includes(instructions), "deleted file remained in the next request");
      }),
    );

    await run("[#4150] Empty instructions generate no instruction section", () =>
      withPromptRequest(async ({ peer, send }) => {
        const root = await batchWorld(peer).place("home");
        await makeInstructions(peer, root.holdId, "Empty instructions", { text: "" });
        const { system } = await send("Read the project.");
        assert(!system.includes("Empty instructions") && !system.includes("<instructions"), system);
      }),
    );

    await run("[#4151] A live agent reads edited instructions on its next request", () =>
      withPromptRequest(async ({ peer, send }) => {
        const root = await batchWorld(peer).place("home");
        const old = "Use tables for comparisons.";
        const updated = "Use lists for comparisons.";
        const { hold } = await makeInstructions(peer, root.holdId, "Review", { text: old });
        assert((await send("Read the rules")).system.includes(old), "first request omitted instructions");
        await peer.call(hold.holdId, 0, { text: updated });
        const { system } = await send("Read them again");
        assert(system.includes(updated) && !system.includes(old), system);
      }),
    );

    // Upstream things and session creation exercised through Workspace, agent, and native tool holds.
    async function batch11MakeWorkspace(peer: ChordWsClient, workspace: string, kind: string, name: string, input: unknown) {
      const parent = await batchWorld(peer).place(workspace);
      try {
        const response = await peer.call(parent.holdId, 2, { kind, name, input });
        return (JSON.parse(response!) as { workspace: string }).workspace;
      } finally {
        peer.release(parent.holdId);
      }
    }

    await run("[#1273] A coding project can be made at Pi and in a nested folder", () =>
      withBatchPeer(async (peer, { home }) => {
        const world = batchWorld(peer);
        const parent = await world.make("home", "Family");
        for (const [under, name] of [["home", "Direct"], [parent, "Nested"]]) {
          const folder = join(home, name);
          mkdirSync(folder);
          const made = await batch11MakeWorkspace(peer, under, "pi.coding.project", name, { folder });
          const info = await world.info(made);
          deepEqual([info.parent, info.name, info.present], [under, name, true]);
        }
      }),
    );

    await run("[#1276] A project created with Private is private on first hold and an ordinary one is shared", () =>
      withBatchPeer(async (peer, { home }) => {
        const world = batchWorld(peer);
        for (const [name, input, expected] of [
          ["Private", { folder: home, private: true }, true], ["Shared", { folder: home }, false],
        ] as const) {
          const id = await batch11MakeWorkspace(peer, "home", "pi.coding.project", name, input);
          const workspace = await world.place(id);
          deepEqual(peer.getMember<{ private: boolean }>(workspace.holdId, 2).private, expected);
        }
      }),
    );

    await run("[#1279] A new project contains Defaults and no other local Things", () =>
      withBatchPeer(async (peer, { home }) => {
        const workspace = await batch11MakeWorkspace(peer, "home", "pi.coding.project", "Project", { folder: home });
        const list = await peer.hold("pi.things.things-list", { workspace, kind: "", from: "here" });
        const { rows } = peer.getMember<{ rows: { kind: string }[] }>(list.holdId, 0);
        deepEqual(rows.map(row => row.kind), ["pi.sessions.defaults"]);
      }),
    );

    await run("[#5680] An unavailable model refuses session creation without leaving its agent", () =>
      withBatchPeer(async (peer, { dir }) => {
        const root = await batchWorld(peer).place("home");
        const sessions = () => batch10ReadStore(dir, db => db.query("SELECT session_id, agent_thing_id FROM rs_agents").all());
        const before = await sessions();
        const error = await peer.callExpectError(root.holdId, 2, {
          kind: "pi.sessions.session", name: "Unavailable",
          input: { model: { provider: "openai", model: "no-such-model", thinking: "off" } },
        });
        assert(/model/i.test(error), error);
        deepEqual(await sessions(), before);
      }),
    );

    await run("[#5685] An explicit null location creates a new empty local scratch folder", () =>
      withBatchPeer(async peer => {
        const id = await batch11MakeWorkspace(peer, "home", "pi.sessions.session", "Scratch", { location: null });
        const agent = await peer.hold("pi.sessions.agent", { session: id, thing: await findAgentThing(peer, id) });
        const location = peer.getMember<{ machine: string; folder: string }>(agent.holdId, 2);
        deepEqual(location.machine, "local");
        assert(location.folder.includes(id), location.folder);
        deepEqual(readdirSync(location.folder), []);
      }),
    );

    await run("[#5556] Making a scratch session leaves the person's recent folders empty", () =>
      withBatchPeer(async peer => {
        const holds = () => peer.hold("pi.sessions.recent-folders", { machine: "local" });
        const before = await holds();
        deepEqual(peer.getMember(before.holdId, 0), { rows: [], moreAfter: false });
        const session = await batch11MakeWorkspace(peer, "home", "pi.sessions.session", "Scratch", { location: null });
        const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
        assert(peer.getMember<{ folder: string }>(agent.holdId, 2).folder.includes(session), "session did not receive scratch");
        deepEqual(peer.getMember((await holds()).holdId, 0), { rows: [], moreAfter: false });
      }),
    );

    await run("[#5686] A project session with no location selected inherits the project's folder", () =>
      withBatchPeer(async (peer, { home }) => {
        const folder = join(home, "project");
        mkdirSync(folder);
        const project = await batch11MakeWorkspace(peer, "home", "pi.coding.project", "Project", { folder: folder + "/." });
        const session = await batch11MakeWorkspace(peer, project, "pi.sessions.session", "In project", {});
        const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
        deepEqual(peer.getMember(agent.holdId, 2), { machine: "local", folder });
      }),
    );

    await run("[#11516] Archiving refuses a removed place, and an archived place refuses creation", () =>
      withBatchPeer(async peer => {
        const world = batchWorld(peer);
        const room = await world.make("home", "Room");
        const removed = await world.make(room, "Removed");
        const archived = await world.make(room, "Archived");
        const root = await world.place(room);
        await world.remove(room, removed);
        await peer.callExpectError(root.holdId, 0, { workspace: removed, archived: true });
        await world.setArchived(room, archived, true);
        const hidden = await world.place(archived);
        await peer.callExpectError(hidden.holdId, 2, { kind: "pi.things.folder", name: "Refused", input: {} });
        await world.remove(room, archived);
        const list = await world.archiveList(room);
        deepEqual(peer.getMember<BatchArchive>(list.holdId, 0).rows, []);
      }),
    );

    // Upstream Things group and invitation tools.
    await run("[#2655] A newcomer still signing in prevents a revoke with people but allows revoking just the link", () =>
      withBatchPeer(async peer => {
        const { ask, approve, workspace, sessionId, call } = await batchElevation(peer);
        await approve((await ask()).request);
        const at = { workspace, sessionId };
        const { invite } = await call("harness.invite", { ...at, inviteId: "join", secret: randomUUID(), uses: 1, role: "viewer" });
        await call("harness.invite_redeem", { invite, personId: "newcomer", name: "Newcomer", pending: true });
        deepEqual(await call("harness.invites", at), [{ invite, role: "viewer" }]);
        await assertRejectsBatch10(call("harness.revoke_invite", { ...at, invite, removePeople: true }), "signing in");
        await call("harness.revoke_invite", { ...at, invite, removePeople: false });
        deepEqual(await call("harness.invites", at), []);
        deepEqual(await call("harness.person_exists", { personId: "newcomer" }), { exists: true });
      }),
    );

    await run("[#10110] A link can omit a note and a supplied note survives creation", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { ask, approve, workspace, sessionId, call } = await batchElevation(peer);
        await approve((await ask()).request);
        for (const [inviteId, note] of [["plain", undefined], ["annotated", "For review"]]) {
          await call("harness.invite", { workspace, sessionId, inviteId, role: "viewer", uses: 2, note, secret: randomUUID() });
        }
        deepEqual(await batch10ReadStore(dir, db => db.query(
          "SELECT invite_id, note FROM roam_harness_invites WHERE workspace_id = ? ORDER BY invite_id",
        ).all(workspace)), [{ invite_id: "annotated", note: "For review" }, { invite_id: "plain", note: "" }]);
      }),
    );

    await run("[#2645] An ancestor's managed group is offered for invitations and omitted from child role groups", () =>
      withBatchPeer(async peer => {
        const { ask, approve, workspace, sessionId, call, world } = await batchElevation(peer);
        await approve((await ask()).request);
        const child = await world.make(workspace, "Child");
        const { group } = await call("harness.make_group", { workspace, sessionId, groupId: "crew", name: "Crew" });
        const roles = await call("harness.groups", { workspace: child, sessionId });
        deepEqual(roles, []);
        const invitations = await call("harness.groups", { workspace: child, sessionId, for: "invites" });
        deepEqual(invitations, [{ group, name: "Crew" }]);
      }),
    );

    await run("[#10109] Revoking an invitation without removePeople leaves the newcomer in place", () =>
      withBatchPeer(async peer => {
        const { ask, approve, workspace, sessionId, call } = await batchElevation(peer);
        await approve((await ask()).request);
        const at = { workspace, sessionId };
        const { invite } = await call("harness.invite", { ...at, inviteId: "review", role: "viewer", uses: 2, secret: randomUUID() });
        await call("harness.invite_redeem", { invite, personId: "reader", name: "Reader" });
        deepEqual((await call("harness.invite_link", { ...at, invite })).peopleCount, 1);
        await call("harness.revoke_invite", { ...at, invite, removePeople: false });
        deepEqual(await call("harness.invites", at), []);
        deepEqual(await call("harness.person_exists", { personId: "reader" }), { exists: true });
      }),
    );

    await run("[#10107] A spent invite is retained for revocation while its place is archived", () =>
      withBatchPeer(async peer => {
        const { ask, approve, workspace, sessionId, call, world } = await batchElevation(peer);
        await approve((await ask()).request);
        const at = { workspace, sessionId };
        const { invite } = await call("harness.invite", { ...at, inviteId: "archived-link", role: "viewer", uses: 1, secret: randomUUID() });
        await call("harness.invite_redeem", { invite, personId: "reader", name: "Reader" });
        await world.setArchived("home", workspace, true);
        await assertRejectsBatch10(call("harness.invite_link", { ...at, invite }), "role");
        await world.setArchived("home", workspace, false);
        await call("harness.revoke_invite", { ...at, invite, removePeople: true });
        deepEqual(await call("harness.person_exists", { personId: "reader" }), { exists: false });
      }),
    );

    await run("[#5693] Concurrent updates to separate Defaults fields both commit", () =>
      withLiveDaemon(async ({ port }, { dir }) => withOwnerPeer(port, dir, async first => {
        const kind = "pi.sessions.defaults";
        const list = await first.hold("pi.things.things-list", { workspace: "home", kind, from: "here" });
        const rows = first.getMember<{ rows: { thing: string }[] }>(list.holdId, 0).rows;
        deepEqual(rows.length, 1);
        const args = { workspace: "home", thing: rows[0].thing };
        const a = await first.hold(kind, args);
        await withOwnerPeer(port, dir, async second => {
          const b = await second.hold(kind, args);
          const [share, opens] = await Promise.all([
            first.call(a.holdId, 0, { shared: false }).then(result => JSON.parse(result!)),
            second.call(b.holdId, 0, { opensWith: "pi.things.settings" }).then(result => JSON.parse(result!)),
          ]);
          deepEqual([share.shared, opens.opensWith], [false, "pi.things.settings"]);
          assert([share, opens].some(row => !row.shared && row.opensWith === "pi.things.settings"), "last commit omitted the earlier one");
          const fresh = await second.hold(kind, args);
          const actual = second.getMember<{ shared: boolean; opensWith: string }>(fresh.holdId, 0);
          deepEqual([actual.shared, actual.opensWith], [false, "pi.things.settings"]);
        });
      })),
    );

    await run("[#5687] A session with no defaults location gets its own scratch directory", () =>
      withBatchPeer(async (peer, { dir }) => {
        const world = batchWorld(peer);
        const parent = await world.make("home", "Parent");
        const session = await world.make(parent, "Scratch", "pi.sessions.session");
        const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
        const expected = join(dir, "scratch", session);
        deepEqual(peer.getMember(agent.holdId, 2), { machine: "local", folder: expected });
        assert(statSync(expected).isDirectory(), expected);
      }),
    );

    await run("[#5532] The first turn preserves an explicit session name even after reopening", () =>
      withBatchModel(async (first, { dir, home, restart }, model) => {
        let session = "";
        await withOwnerPeer(first.port, dir, async peer => {
          session = await batch11MakeWorkspace(peer, "home", "pi.sessions.session", "Chosen name", {
            location: { machine: "local", folder: home },
            model: { provider: "openai", model: "gpt-4o-mini", thinking: "off" },
          });
          const chat = await batchChat(peer, session);
          model.enqueue({ text: "First answer." });
          await batchSubmit(peer, chat.holdId, "First proposed title");
          await batchAnswer(peer, chat.holdId, "First answer.");
          deepEqual((await batchWorld(peer).info(session)).name, "Chosen name");
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const chat = await batchChat(peer, session);
          model.enqueue({ text: "Second answer." });
          await batchSubmit(peer, chat.holdId, "Second proposed title");
          await batchAnswer(peer, chat.holdId, "Second answer.");
          deepEqual((await batchWorld(peer).info(session)).name, "Chosen name");
        });
      }),
    );

    await run("[#10551] Deleting a marked session clears its mark row", () =>
      withBatchPeer(async (peer, { dir }) => {
        const world = batchWorld(peer);
        const session = await world.make("home", "Marked", "pi.sessions.session");
        const { holdId } = await peer.hold("pi.things.my-marks", { workspace: "home" });
        await peer.call(holdId, 0, { row: session, mark: "pi.sessions.starred", value: true });
        const rows = () => batch10ReadStore(dir, db => db.query("SELECT row_id FROM my_marks WHERE row_id = ?").all(session));
        deepEqual(await rows(), [{ row_id: session }]);
        await world.remove("home", session);
        deepEqual(await rows(), []);
      }),
    );

    await run("[#5500] An archived session leaves its selection and comes back with its mark", () =>
      withBatchPeer(async peer => {
        const world = batchWorld(peer);
        const workspace = await world.make("home", "Folder");
        const session = await world.make(workspace, "Review", "pi.sessions.session");
        const selection = await peer.hold("pi.things.selection-list", { workspace });
        const marks = await peer.hold("pi.things.my-marks", { workspace });
        type Selection = { rows: { row: string; marks: Record<string, unknown> }[] };
        const get = (value: Selection) => value.rows.find(row => row.row === session);
        await peer.call(marks.holdId, 0, { row: session, mark: "pi.sessions.starred", value: true });
        const before = await peer.waitForMember<Selection>(selection.holdId, 0, value => get(value)?.marks["pi.sessions.starred"] === true);
        await world.setArchived(workspace, session, true);
        await peer.waitForMember<Selection>(selection.holdId, 0, value => !get(value));
        await world.setArchived(workspace, session, false);
        const after = await peer.waitForMember<Selection>(selection.holdId, 0, value => !!get(value));
        deepEqual(get(after)?.marks, get(before)?.marks);
      }),
    );

    // Upstream backup folder and onboarding tests.
    async function batch11Backup(peer: ChordWsClient) {
      return (await peer.hold("pi.backup.backup", { thing: "pi.backup.backup" })).holdId;
    }

    for (const { title, kind, eligible } of [
      { title: "[#513] The backup wizard accepts a fresh Pi with its initial seeded Things", kind: null, eligible: true },
      { title: "[#514] Backups cannot be restored onto a Pi that has an archived session", kind: "pi.sessions.session", eligible: false },
      { title: "[#515] Creating a folder without a session leaves the Pi eligible for restore", kind: "pi.things.folder", eligible: true },
    ]) {
      await run(title, () => withBatchPeer(async peer => {
        const backup = await batch11Backup(peer);
        if (kind) {
          const world = batchWorld(peer);
          const id = await world.make("home", "Work", kind);
          if (kind === "pi.sessions.session") {
            deepEqual(JSON.parse((await peer.call(backup, 2, {}))!), false);
            await world.setArchived("home", id, true);
          }
        }
        deepEqual(JSON.parse((await peer.call(backup, 2, {}))!), eligible);
      }));
    }

    await run("[#502] Selecting a missing backup folder refuses without creating it", () =>
      withBatchPeer(async (peer, { home }) => {
        const backup = await batch11Backup(peer);
        const missing = join(home, "missing");
        const initial = peer.getMember(backup, 5);
        await peer.callExpectError(backup, 5, { type: "folder", settings: { machine: "local", path: missing } });
        assert(!existsSync(missing), "backup created a missing target");
        deepEqual(peer.getMember(backup, 5), initial);
      }),
    );

    await run("[#504] Backup folder choices refuse relative paths, plain files, and Pi's data directory", () =>
      withBatchPeer(async (peer, { home, dir }) => {
        const backup = await batch11Backup(peer);
        const path = join(home, "regular.txt");
        const alias = join(home, "data-alias");
        writeFileSync(path, "ordinary file");
        symlinkSync(dir, alias);
        const target = (path: string) => ({ type: "folder", settings: { machine: "local", path } });
        for (const blocked of ["relative", path, dir, alias]) await peer.callExpectError(backup, 5, target(blocked));
        const beside = join(home, "backups");
        mkdirSync(beside);
        await peer.call(backup, 5, target(beside));
        const selected = await peer.waitForMember<{ type: string; settings: { machine: string; path: string } }>(
          backup, 5, value => value?.settings.path === beside);
        deepEqual({ type: selected.type, settings: selected.settings }, target(beside));
      }),
    );

    await run("[#499] A linked backup folder is opened at its canonical path", () =>
      withBatchPeer(async (peer, { home }) => {
        const backup = await batch11Backup(peer);
        const real = join(home, "backups");
        const alias = join(home, "backup-link");
        mkdirSync(real);
        symlinkSync(real, alias);
        await peer.call(backup, 5, { type: "folder", settings: { machine: "local", path: alias } });
        const saved = await peer.waitForMember<{ settings: { path: string } }>(backup, 5, value => value?.settings.path === real);
        deepEqual(saved.settings.path, real);
        const elsewhere = join(home, "elsewhere");
        mkdirSync(elsewhere);
        rmSync(alias);
        symlinkSync(elsewhere, alias);
        await peer.call(backup, 4, true);
        const exportResult = JSON.parse((await peer.call(backup, 6, {}))!) as { path: string };
        assert(exportResult.path.startsWith(real + "/") && existsSync(exportResult.path), exportResult.path);
        deepEqual(readdirSync(elsewhere), []);
      }),
    );

    const batch11BackupFolder = (path: string) => ({ type: "folder", settings: { machine: "local", path } });

    async function batch11Export(peer: ChordWsClient, folder: string) {
      const holdId = await batch11Backup(peer);
      await peer.call(holdId, 5, batch11BackupFolder(folder));
      await peer.call(holdId, 4, true);
      const { device, path } = JSON.parse((await peer.call(holdId, 6, {}))!) as { device: string; path: string };
      assert(device && existsSync(path), "the daemon did not publish an export");
      return { device, path };
    }

    await run("[#500] A backup folder's symlink and canonical path select the same stored target", () =>
      withBatchPeer(async (peer, { home }) => {
        const backup = await batch11Backup(peer);
        const folder = join(home, "backups");
        mkdirSync(folder);
        const alias = join(home, "alias");
        symlinkSync(folder, alias);
        const select = (path: string) => peer.call(backup, 5, batch11BackupFolder(path));
        await select(alias);
        const target = await peer.waitForMember<{ target: string; settings: { path: string } }>(
          backup, 5, value => value?.settings.path === folder);
        assert(target.target.length > 0, "missing target identity");
        await select(folder + "/./");
        const fresh = await batch11Backup(peer);
        deepEqual(peer.getMember(fresh, 5), target);
      }),
    );

    await run("[#516] Two real backups are listed by device with the time each was committed", async () => {
      const folder = mkdtempSync(join(tmpdir(), "rb-"));
      try {
        const devices: string[] = [];
        for (let i = 0; i < 2; i++) {
          await withBatchPeer(async peer => { devices.push((await batch11Export(peer, folder)).device); });
        }
        assert(devices[0] !== devices[1], "isolated Pis have the same backup device identity");
        await withBatchPeer(async peer => {
          const backup = await batch11Backup(peer);
          const rows = JSON.parse((await peer.call(backup, 0, batch11BackupFolder(folder)))!) as
            { device: string; backedUpAt: number; name: string | null; sessions: number }[];
          deepEqual(rows.map(row => row.device).sort(), devices.sort());
          assert(rows.every(row => row.sessions === 0 && row.name === null && row.backedUpAt > 0), JSON.stringify(rows));
        });
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });

    for (const { title, hasSession, refusal } of [
      { title: "[#517] Restore onto a Pi with an existing session is refused before staging",
        hasSession: true, refusal: "isn't new" },
      { title: "[#520] An unsupervised Pi refuses a valid restore before staging",
        hasSession: false, refusal: "supervisor" },
    ]) {
      await run(title, async () => {
        const folder = mkdtempSync(join(tmpdir(), "rb-"));
        try {
          let device = "";
          await withBatchPeer(async peer => { ({ device } = await batch11Export(peer, folder)); });
          await withBatchPeer(async (peer, { dir }) => {
            if (hasSession) await batchWorld(peer).make("home", "Existing", "pi.sessions.session");
            const backup = await batch11Backup(peer);
            const error = await peer.callExpectError(backup, 3, { target: batch11BackupFolder(folder), device });
            assert(error.toLowerCase().includes(refusal), error);
            assert(!existsSync(join(dir, "staged")), "refused restore staged data");
          });
        } finally {
          rmSync(folder, { recursive: true, force: true });
        }
      });
    }

    // Upstream packages/durable/test, exercised through a live conversation.
    await run("[#22657] A model answer settles exactly one input and one durable submission", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        model.enqueue({ text: "The answer is 42." });
        await batchSubmit(peer, chat.holdId, "What is the answer?");
        await batchAnswer(peer, chat.holdId, "The answer is 42.");
        const committed = batchDurable(dir, session);
        deepEqual(committed.entries.filter(row => row.record.includes("What is the answer?")).length, 1);
        deepEqual(committed.entries.filter(row => row.record.includes("The answer is 42.")).length, 1);
        deepEqual(committed.submissions.map(row => row.status), ["done"]);
        deepEqual(model.requests.length, 1);
      })),
    );

    await run("[#23204] A busy conversation rejects a second input without committing it", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        model.enqueue({
          textChunks: ["Working", " and finished."], holdAfterChunk: 0,
          onChunkHeld: () => held.resolve(), gate: release.promise,
        });
        try {
          await batchSubmit(peer, chat.holdId, "First input");
          await waitWithDeadline(held.promise, "first input reached the provider");
          const before = batchDurable(dir, session);
          deepEqual(before.submissions.map(row => row.status), ["placed"]);
          const busy = await peer.callExpectError(chat.holdId, 2, { parts: ["Second input"], to: "agent", whenBusy: "reject" });
          assert(busy.includes("busy"), busy);
          const after = batchDurable(dir, session);
          deepEqual([after.entries, after.submissions], [before.entries, before.submissions]);
        } finally {
          release.resolve();
        }
        await batchAnswer(peer, chat.holdId, "Working and finished.");
        deepEqual(model.requests.length, 1);
      })),
    );

    await run("[#22665] A non-retryable provider error settles the input without a second request", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        model.enqueue({ httpStatus: 400 }, { text: "Unexpected retry." });
        await batchSubmit(peer, chat.holdId, "Fail once.");
        const agent = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
        await peer.waitForMember<{ rows: { run: { kind: string } }[] }>(agent.holdId, 1, view =>
          model.requests.length > 0 && view.rows[0]?.run.kind === "failed");
        const result = batchDurable(dir, session);
        deepEqual(result.submissions.map(row => row.status), ["unanswered"]);
        const run = result.tasks.find(task => task.kind === "generation");
        assert(run?.status === "terminal" && run.record.includes("400"), JSON.stringify(run));
        deepEqual(model.requests.length, 1);
      })),
    );

    await run("[#23047] Cancelling an active generation records its abort durably", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        const streamed = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        model.enqueue({ textChunks: ["Started.", " Never finished."], holdAfterChunk: 0, onChunkHeld: () => streamed.resolve(), gate: release.promise });
        try {
          await batchSubmit(peer, chat.holdId, "Cancel this.");
          await waitWithDeadline(streamed.promise, "active model stream");
          const live = await peer.waitForMember<ChatView>(chat.holdId, 1, value => !!value.docs["pi.live"]);
          await peer.call(chat.holdId, 0, {});
          await peer.waitForMember<{ docs: { "pi.live"?: { runFailure?: { reason: string } } } }>(
            chat.holdId, 1, value => value.docs["pi.live"]?.runFailure?.reason === "aborted");
          const persisted = batchDurable(dir, session);
          const task = persisted.tasks.find(row => row.id === live.docs["pi.live"]!.run.taskId);
          assert(task?.status === "terminal" && task.record.includes("Aborted"), JSON.stringify(task));
          deepEqual(persisted.submissions.map(row => row.status), ["unanswered"]);
        } finally {
          release.resolve();
        }
      })),
    );

    await run("[#23007] A terminal answer has one matching run-end record at settlement", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        model.enqueue({ text: "Finished once." });
        await batchSubmit(peer, chat.holdId, "Run once.");
        await batchAnswer(peer, chat.holdId, "Finished once.");
        const committed = batchDurable(dir, session);
        deepEqual(committed.outbox.length, 1);
        deepEqual(committed.submissions.map(row => row.status), ["done"]);
        deepEqual(committed.tasks.map(row => [row.kind, row.status]), [["generation", "terminal"]]);
      })),
    );

    await run("[#23023] An intermediate tool round does not publish a generation end", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        writeFileSync(join(home, "note.txt"), "Real tool input.");
        const next = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        model.enqueue(
          { toolCalls: [{ id: "read_note", name: "read", args: { path: "note.txt" } }] },
          { textChunks: ["Final", " answer."], holdAfterChunk: 0, onChunkHeld: () => next.resolve(), gate: finish.promise },
        );
        try {
          await batchSubmit(peer, chat.holdId, "Read the note then answer.");
          await waitWithDeadline(next.promise, "tool result reached the next request");
          assert(model.requests[1].messages.some(row => row.role === "tool" && String(row.content).includes("Real tool input.")),
            "tool did not run");
          deepEqual(batchDurable(dir, session).outbox, []);
        } finally {
          finish.resolve();
        }
        await batchAnswer(peer, chat.holdId, "Final answer.");
        deepEqual(batchDurable(dir, session).outbox.length, 1);
      })),
    );

    await run("[#23978] A real tool command that exits nonzero reports its exit status in the next request", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        model.enqueue(
          { toolCalls: [{ id: "exit_command", name: "bash", args: { command: "printf 'before exit\\n'; exit 2" } }] },
          { text: "Exit noted." },
        );
        await batchSubmit(peer, chat.holdId, "Run the command and report its exit.");
        await batchAnswer(peer, chat.holdId, "Exit noted.");
        const result = model.requests[1].messages.find(row => row.tool_call_id === "exit_command");
        assert(result?.role === "tool" && String(result.content).includes("before exit") && /exit[^\n]*2/i.test(String(result.content)),
          JSON.stringify(result));
        const recorded = batchDurable(dir, session).entries.map(row => JSON.parse(row.record))
          .map(row => JSON.parse(row.payload_json)).find(row => row.toolCallId === "exit_command");
        deepEqual(recorded?.isError, true);
      })),
    );

    await run("[#23772] Live turns mint independent conversation, task, and entry IDs", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const sessions = await Promise.all([openParitySession(peer, home), openParitySession(peer, home)]);
        for (const [index, { chat }] of sessions.entries()) {
          model.enqueue({ text: `Answer ${index}` });
          await batchSubmit(peer, chat.holdId, `Turn ${index}`);
          await batchAnswer(peer, chat.holdId, `Answer ${index}`);
        }
        const recordings = sessions.map(({ session }) => batchDurable(dir, session));
        const conversations = await batch10ReadStore(dir, db => db.query<{ cid: number }, []>(
          "SELECT cid FROM web_conversations ORDER BY cid",
        ).all());
        deepEqual(new Set(conversations.map(row => row.cid)).size, 2);
        for (const field of ["tasks", "entries"] as const) {
          const ids = recordings.flatMap(value => value[field].map(row => row.id));
          assert(recordings.every(value => value[field].length > 0) && ids.every(id => id > 0), JSON.stringify(ids));
          deepEqual(new Set(ids).size, ids.length);
        }
      })),
    );

    await run("[#23835] Reopening preserves committed records and advances durable ID allocation", () =>
      withBatchModel(async (first, { dir, home, restart }, model) => {
        let session = "";
        await withOwnerPeer(first.port, dir, async peer => {
          const opened = await openParitySession(peer, home);
          session = opened.session;
          model.enqueue({ text: "Before reopen." });
          await batchSubmit(peer, opened.chat.holdId, "Before.");
          await batchAnswer(peer, opened.chat.holdId, "Before reopen.");
        });
        const before = batchDurable(dir, session);
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const held = await batchChat(peer, session);
          deepEqual(batchDurable(dir, session), before);
          model.enqueue({ text: "After reopen." });
          await batchSubmit(peer, held.holdId, "After.");
          await batchAnswer(peer, held.holdId, "After reopen.");
        });
        const after = batchDurable(dir, session);
        deepEqual(after.entries.slice(0, before.entries.length), before.entries);
        assert(after.entries.at(-1)!.commit_seq > before.entries.at(-1)!.commit_seq, "commit sequence failed to advance");
        for (const field of ["entries", "tasks", "submissions"] as const) {
          assert(after[field].at(-1)!.id > before[field].at(-1)!.id, field);
        }
      }),
    );

    await run("[#22651] A restart resumes the stored backoff for the same generation and submission", () =>
      withBatchModel(async (first, { dir, home, restart }, model) => {
        model.enqueue({ httpStatus: 503 }, { text: "Answer after reopening." });
        let session = "";
        let retry: { id: number; attempt: number; wake: number; submission: number } | undefined;
        await withOwnerPeer(first.port, dir, async peer => {
          const opened = await openParitySession(peer, home);
          session = opened.session;
          await batchSubmit(peer, opened.chat.holdId, "Resume this input.");
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const snapshot = batchDurable(dir, session);
            const waiting = snapshot.tasks.find(task => task.kind === "generation" && task.status === "waiting_timer");
            if (waiting) {
              const record = JSON.parse(waiting.record);
              retry = { id: waiting.id, attempt: record.attempt, wake: record.state.WaitingTimer.wake_at_ms,
                submission: snapshot.submissions[0].id };
              deepEqual(model.requests.length, 1);
              await batchCrash(first);
              break;
            }
            await sleep(10);
          }
        });
        assert(retry && retry.attempt === 2, "the first failure did not schedule a durable retry");
        const snapshot = retry;
        const second = await restart();
        await withOwnerPeer(second.port, dir, async peer => {
          const chat = await batchChat(peer, session);
          await batchAnswer(peer, chat.holdId, "Answer after reopening.");
        });
        const committed = batchDurable(dir, session);
        const generations = committed.tasks.filter(task => task.kind === "generation");
        deepEqual(generations.map(task => [task.id, task.status, JSON.parse(task.record).attempt]),
          [[snapshot.id, "terminal", snapshot.attempt]]);
        assert(JSON.parse(generations[0].record).updated_at_ms >= snapshot.wake, "the retry settled before the saved wake");
        deepEqual(committed.submissions.map(row => [row.id, row.status]), [[snapshot.submission, "done"]]);
        deepEqual(model.requests.length, 2);
      }),
    );

    // Upstream plugins/commands/test/key-entries.test.ts.
    await run("[#1669] Pi's keybinding reader drops schema information and invalid entries", () =>
      withBatchPeer(async (peer, { dir }) => {
        writeFileSync(join(dir, "keybindings.json"), JSON.stringify({
          $schema: "./keys-schema.json", "test.valid": { add: ["mod+t"] }, "test.invalid": [7],
        }));
        const held = await peer.hold("pi.commands.pi-keys");
        deepEqual(peer.getMember(held.holdId, 1), { "test.valid": { add: ["mod+t"] } });
      }),
    );

    // Upstream MCP server holds exercised with loopback JSON-RPC peers.
    async function batch11Mcp(peer: ChordWsClient, transport: unknown) {
      const root = await batchWorld(peer).place("home");
      const { thing } = JSON.parse((await peer.call(root.holdId, 1, { kind: "pi.mcp.server", name: "Local tools", input: { transport } }))!);
      return { thing, root: root.holdId, held: await peer.hold("pi.mcp.server", { thing }) };
    }

    await run("[#3504] Holding an HTTP MCP Thing connects to the server and reads its tool catalog", () =>
      withBatchPeer(async peer => {
        const { held } = await batch11Mcp(peer, mcpTransport);
        await peer.waitForMember<McpStatus>(held.holdId, 7, status => status.kind === "connected");
        deepEqual(peer.getMember<{ name: string }[]>(held.holdId, 8).map(row => row.name), ["harvest"]);
      }),
    );

    await run("[#3519] Invalid MCP addresses in make and configure preserve the working server", () =>
      withBatchPeer(async peer => {
        const { held, root } = await batch11Mcp(peer, mcpTransport);
        const transport = { kind: "http", url: "not a URL" };
        await peer.callExpectError(root, 1, { kind: "pi.mcp.server", name: "Bad server", input: { transport } });
        await peer.callExpectError(held.holdId, 3, { transport });
        deepEqual(peer.getMember<McpStatus>(held.holdId, 7).kind, "connected");
        const response = await peer.call(held.holdId, 0, { tool: "harvest", arguments: { fruit: "plum" } });
        assert(response?.includes("picked plum"), String(response));
      }),
    );

    await run("[#3520] Removing an MCP server clears its stored transport", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { thing, root } = await batch11Mcp(peer, mcpTransport);
        const stored = () => batch10ReadStore(dir, db => db.query(
          "SELECT thing FROM roam_mcp_servers WHERE thing = ?",
        ).all(thing));
        deepEqual(await stored(), [{ thing }]);
        await peer.call(root, 3, { thing });
        deepEqual(await stored(), []);
        await peer.callExpectError(root, 3, { thing });
        deepEqual(await stored(), []);
      }),
    );

    // Batch 12 — live files, credential attempts, workspace projections, and recovery.
    // Upstream plugins/files/test/upload.test.ts and server.test.ts.
    async function batch12Upload(peer: ChordWsClient, home: string) {
      const { things, placeId, folder } = await prepareUpload(peer, home);
      return {
        folder,
        args: (name: string, bytes: Buffer) => ({
          method: "files.upload_land_binary", placeId, folder, name,
          contentBase64: bytes.toString("base64"), mimeType: "application/octet-stream", size: bytes.length,
        }),
        holdId: things.holdId,
      };
    }

    await run("[#2409] Binary upload names must be single folder entries", () =>
      withBatchPeer(async (peer, { home }) => {
        const { args, folder, holdId } = await batch12Upload(peer, home);
        const bytes = Buffer.from([0, 255, 128, 10]);
        const path = join(folder, "real.bin");
        writeFileSync(path, "previous contents");
        deepEqual(JSON.parse((await peer.call(holdId, 0, args("real.bin", bytes)))!), { path, size: bytes.length });
        for (const name of ["..", "a/b", "a\\b"]) {
          const error = await peer.callExpectError(holdId, 0, args(name, Buffer.from([0, 255])));
          assert(error.includes("invalid upload filename"), error);
        }
        deepEqual(readdirSync(folder), ["real.bin"]);
        deepEqual(readFileSync(path), bytes);
      }),
    );

    await run("[case-2358] File reads give only the byte count for large and non-text files", () =>
      withBatchPeer(async (peer, { home }) => {
        const size = 1024 * 1024 + 1;
        batchWrite(home, {
          "large.txt": "a".repeat(size),
          "nul.bin": Buffer.from([104, 0, 105]),
          "latin1.txt": Buffer.from([0xe9]),
        });
        const files = await batchFiles(peer);
        for (const [name, length] of [["large.txt", size], ["nul.bin", 3], ["latin1.txt", 1]] as const) {
          deepEqual(await files.call(9, { path: join(home, name) }), { kind: "download", size: length });
        }
      }),
    );

    // Upstream plugins/providers/test/credential-sign-ins.test.ts.
    type Batch12Attempt = {
      attempt: string;
      status: string;
      prompt: { type: string; prompt: string } | null;
    };

    async function batch12StartKey(peer: ChordWsClient, auth: number) {
      const attempt: string = JSON.parse((await peer.call(auth, 2, {
        flow: "pi.providers.openai", method: "api_key",
      }))!);
      const state = await peer.waitForMember<Batch12Attempt>(auth, 0, value =>
        value?.attempt === attempt && value.status === "working" && value.prompt !== null);
      deepEqual(state.prompt?.type, "secret");
      return { attempt, prompt: state.prompt!.prompt };
    }

    await run("[#4308] Cancelling or replacing an attempt makes it unavailable for adoption", () =>
      withBatchPeer(async peer => {
        const auth = await peer.hold("pi.auth.credential-sign-in");
        const cancelled = await batch12StartKey(peer, auth.holdId);
        await peer.call(auth.holdId, 1, { attempt: cancelled.attempt });
        await peer.waitForMember(auth.holdId, 0, value => value === null);
        const replaced = await batch12StartKey(peer, auth.holdId);
        const current = await batch12StartKey(peer, auth.holdId);
        assert(new Set([cancelled.attempt, replaced.attempt, current.attempt]).size === 3, "attempt IDs were reused");
        const home = await batchWorld(peer).place("home");
        for (const { attempt, prompt } of [cancelled, replaced]) {
          await peer.callExpectError(auth.holdId, 0, { prompt, value: "unused-key" });
          await peer.callExpectError(home.holdId, 1, {
            kind: "pi.providers.openai", name: "Retired account", input: { attempt },
          });
        }
        deepEqual(peer.getMember<Batch12Attempt>(auth.holdId, 0).attempt, current.attempt);
      }),
    );

    // Upstream plugins/prompt/test/server.test.ts.
    await run("[case-3950] A workspace refuses instruction text that is not a string", () =>
      withBatchPeer(async (peer, { dir }) => {
        const home = await batchWorld(peer).place("home");
        await peer.callExpectError(home.holdId, 1, {
          kind: "pi.prompt.instructions", name: "Bad", input: { text: 3 },
        });
        const read = () => batch10ReadStore(dir, db => db.query(
          "SELECT name FROM roam_prompt_things WHERE name IN ('Bad', 'Good')",
        ).all());
        deepEqual(await read(), []);
        await peer.call(home.holdId, 1, {
          kind: "pi.prompt.instructions", name: "Good", input: { text: "Read the rules." },
        });
        deepEqual(await read(), [{ name: "Good" }]);
      }),
    );

    // Upstream plugins/control/test/sources-e2e.test.ts.
    await run("[#1845] Installing a preview can turn on an offered disabled requirement", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const dependency = batchPlugin(home, "test.base");
        const source = batchPlugin(home, "test.polls", { requires: ["test.base"] });
        await control.install(dependency);
        await control.switchPlugin("test.base", false);
        const preview = await control.call("preview", { source });
        deepEqual([preview.kind, preview.offered], ["ready", ["test.base"]]);
        const installed = await control.call("install_ticket", { ticket: preview.ticket, turnOn: ["test.base"] });
        deepEqual([installed.kind, installed.plugins, installed.switched], ["installed", ["test.polls"], true]);
        const off = await peer.hold("pi.things.off-plugins");
        assert(!JSON.stringify(peer.getMember(off.holdId, 0)).includes("test.base"), "dependency stayed off");
      }),
    );

    await run("[#1849] Update all admits a plugin name another source gives up in the same batch", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const alpha = batchPlugin(home, "test.alpha");
        const beta = batchPlugin(home, "test.beta");
        await control.install(alpha);
        await control.install(beta);
        batchPlugin(home, "test.alpha", { name: "test.gamma", version: "2.0.0" });
        batchPlugin(home, "test.beta", { name: "test.alpha", version: "2.0.0" });
        deepEqual((await control.call("update_all", { sources: [alpha, beta] })).sources, [
          { source: alpha, outcome: "updated" }, { source: beta, outcome: "updated" },
        ]);
        const { sources } = await control.call("sources");
        deepEqual(sources, [
          { layer: "app", source: alpha, plugins: ["test.gamma"] },
          { layer: "app", source: beta, plugins: ["test.alpha"] },
        ]);
      }),
    );

    // Upstream plugins/backup/test/e2e.test.ts.
    await run("[#492] Backup enablement and the chosen target identity survive a daemon restart", () =>
      withLiveDaemon(async ({ port }, { dir, home, restart }) => {
        const folder = join(home, "backups");
        mkdirSync(folder);
        let saved: unknown;
        await withOwnerPeer(port, dir, async peer => {
          const backup = await peer.hold("pi.backup.backup", { thing: "pi.backup.backup" });
          await peer.call(backup.holdId, 4, true);
          await peer.call(backup.holdId, 5, { type: "folder", settings: { machine: "local", path: folder } });
          saved = await peer.waitForMember<{ target: string; settings: { path: string } }>(
            backup.holdId, 5, value => value?.settings.path === folder);
          assert((saved as { target: string }).target, "backup target had no identity");
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const backup = await peer.hold("pi.backup.backup", { thing: "pi.backup.backup" });
          deepEqual(peer.getMember(backup.holdId, 1), true);
          deepEqual(peer.getMember(backup.holdId, 5), saved);
        });
      }),
    );

    // Upstream plugins/subagents/test/worker.test.ts.
    async function batch12Subagents(peer: ChordWsClient, session: string) {
      const { holdId } = await peer.holdRaw("things", 1, "0000000000000000", {});
      return {
        call: async (method: string, args: Record<string, unknown> = {}) =>
          JSON.parse((await peer.call(holdId, 0, { method: `subagents.${method}`, session, ...args }))!),
        refuse: (method: string, args: Record<string, unknown>) =>
          peer.callExpectError(holdId, 0, { method: `subagents.${method}`, session, ...args }),
      };
    }

    async function batch12WaitSubagent(subagents: Awaited<ReturnType<typeof batch12Subagents>>, conversation: string) {
      const deadline = Date.now() + 5000;
      do {
        const answer = await subagents.call("answer", { conversation });
        if (answer.status === "completed") return answer.text;
        assert(answer.status !== "failed" && answer.status !== "cancelled", JSON.stringify(answer));
        await sleep(25);
      } while (Date.now() < deadline);
      throw new Error(`Subagent ${conversation} did not complete`);
    }

    await run("[#6201] Subagents cannot use the name reserved for the main agent", () =>
      withBatchPeer(async (peer, { home }) => {
        const { session } = await openParitySession(peer, home);
        const subagents = await batch12Subagents(peer, session);
        const error = await subagents.refuse("spawn", { name: "main", prompt: "Anything" });
        assert(/main/i.test(error) && /reserved|names/i.test(error), error);
        deepEqual((await subagents.call("list")).rows, []);
      }),
    );

    await run("[#6222] An archived subagent frees its name and cannot reclaim it while occupied", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session } = await openParitySession(peer, home);
        const subagents = await batch12Subagents(peer, session);
        const spawn = (conversation: string, prompt: string) =>
          subagents.call("spawn", { name: "twin", conversation, parentConversation: "main", prompt });
        model.enqueue({ text: "First answer." });
        await spawn("first-twin", "First twin");
        deepEqual(await batch12WaitSubagent(subagents, "first-twin"), "First answer.");
        const duplicate = await subagents.refuse("spawn", { name: "twin", conversation: "second-twin", prompt: "Second twin" });
        assert(/exists|already/i.test(duplicate), duplicate);
        await subagents.call("archive", { conversation: "first-twin", archived: true });
        model.enqueue({ text: "Second answer." });
        await spawn("second-twin", "Second twin");
        deepEqual(await batch12WaitSubagent(subagents, "second-twin"), "Second answer.");
        const taken = await subagents.refuse("archive", { conversation: "first-twin", archived: false });
        assert(/name in use|exists|already/i.test(taken), taken);
        const { rows } = await subagents.call("list");
        deepEqual(rows.map((row: { conversation: string; archived: boolean }) => [row.conversation, row.archived]).sort(),
          [["first-twin", true], ["second-twin", false]]);
        deepEqual(model.requests.length, 2);
      })),
    );

    // Upstream plugins/subagents/test/worker.test.ts.
    await run("[#6206] One-shot subagent calls return their answers and free the name without reporting to main", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { chat } = await openParitySession(peer, home);
        const name = "pi__subagents__tools__spawn";
        for (const [id, task, reply] of [["first", "Plain job", "Plain answer."], ["second", "Plain job again", "Second answer."]]) {
          model.enqueue(
            { toolCalls: [{ id, name, args: { name: "plain", once: true, prompt: task } }] },
            { text: reply }, { text: `Received ${id}.` },
          );
          await batchSubmit(peer, chat.holdId, `Start the ${id} one-shot.`);
          await batchAnswer(peer, chat.holdId, `Received ${id}.`);
          const returned = model.requests.find(request =>
            request.messages.some(message => message.tool_call_id === id && message.content === reply));
          assert(returned, `the caller did not receive ${reply}`);
        }
        const rows = await batch10ReadStore(dir, db => db.query<{ conversation: string; archived: number; parent_conv: string }, [string]>(
          "SELECT conversation, archived, parent_conv FROM pi_subagent_rows WHERE name = ? ORDER BY rowid",
        ).all("plain"));
        deepEqual(rows.map(row => row.archived), [1, 1]);
        for (const { conversation, parent_conv } of rows) {
          const messages = await batch10ReadStore(dir, db => db.query(
            "SELECT to_conv, kind FROM pi_subagent_messages WHERE from_conv = ? OR to_conv = ?",
          ).all(conversation, conversation));
          deepEqual(messages, [{ to_conv: conversation, kind: "spawn" }]);
          assert(parent_conv && parent_conv !== conversation, "missing parent conversation");
        }
        deepEqual(model.requests.length, 6);
      })),
    );

    // Upstream plugins/sessions/test/session.test.ts.
    await run("[#5675] The session make commits its fixed agent at the session's own place", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const { session } = await openParitySession(peer, home);
        const agent = await findAgentThing(peer, session);
        const rows = await batch10ReadStore(dir, db => db.query(
          "SELECT kind AS kind_name, fixed, workspace_id FROM rs_things WHERE id = ? AND removed = 0",
        ).all(agent));
        deepEqual(rows, [{ kind_name: "pi.sessions.agent", fixed: 1, workspace_id: session }]);
      }),
    );

    // Upstream plugins/backup/test/store.test.ts and server.test.ts.
    await run("[#616] A backup target starts unset, gets an id when chosen, and clears to null", () =>
      withBatchPeer(async (peer, { home }) => {
        const folder = join(home, "backup");
        mkdirSync(folder);
        const backup = await batch11Backup(peer);
        deepEqual(peer.getMember(backup, 5), null);
        const target = { type: "folder", settings: { machine: "local", path: folder } };
        await peer.call(backup, 5, target);
        const saved = await peer.waitForMember<{ target: string; type: string; settings: unknown }>(backup, 5, Boolean);
        assert(saved.target, "backup target had no id");
        deepEqual(saved, { target: saved.target, ...target });
        await peer.call(backup, 5, null);
        await peer.waitForMember(backup, 5, value => value === null);
      }),
    );

    await run("[#617] Changing backup folders allocates a new target id while saving the same folder preserves it", () =>
      withBatchPeer(async (peer, { home }) => {
        const backup = await batch11Backup(peer);
        const choose = async (name: string) => {
          const path = join(home, name);
          mkdirSync(path, { recursive: true });
          await peer.call(backup, 5, { type: "folder", settings: { machine: "local", path } });
          return peer.waitForMember<{ target: string; settings: { path: string } }>(backup, 5,
            value => value?.settings.path === path);
        };
        const first = await choose("first");
        deepEqual(await choose("first"), first);
        const second = await choose("second");
        assert(second.target && second.target !== first.target, "changed folder reused a target id");
      }),
    );

    await run("[#597] The fixed backup Thing survives an attempted deletion", () =>
      withBatchPeer(async peer => {
        const backup = await batch11Backup(peer);
        const name = peer.getMember(backup, 2);
        const home = await peer.hold("pi.things.workspace", { workspace: "home" });
        const error = await peer.callExpectError(home.holdId, 3, { thing: "pi.backup.backup" });
        assert(error.length > 0, "expected workspace remove to refuse fixed backup thing");
        deepEqual(peer.getMember(await batch11Backup(peer), 2), name);
      }),
    );

    // Upstream plugins/terminals/test/host.test.ts and viewer.test.ts.
    async function batch12Attach(peer: ChordWsClient, hold: number, terminal: string, port: number) {
      const { url } = JSON.parse((await peer.call(hold, 0, { terminal }))!);
      const socket = new WebSocket(`ws://127.0.0.1:${port}${url}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      } as unknown as string[]);
      socket.binaryType = "arraybuffer";
      const messages: ({ type: string; cols?: number; rows?: number; exitCode?: number } | string)[] = [];
      socket.addEventListener("message", event =>
        messages.push(typeof event.data === "string" ? JSON.parse(event.data) : dec.decode(event.data)));
      const next = async (find: () => boolean | Promise<boolean>, description: string) => {
        const deadline = Date.now() + 4000;
        do {
          if (await find()) return;
          await sleep(15);
        } while (Date.now() < deadline);
        throw new Error(`waiting for ${description}: ${JSON.stringify(messages)}`);
      };
      const exited = new Promise<number>(resolve => socket.addEventListener("close", event => resolve(event.code)));
      return { socket, messages, next, exited };
    }

    async function batch12PaneValue(dir: string, terminal: string, format: string) {
      const child = Bun.spawn([
        "/usr/bin/tmux", "-S", join(dir, "server", "terminals.sock"),
        "display-message", "-p", "-t", `=${terminal}:`, format,
      ], { stdout: "pipe", stderr: "ignore" });
      try {
        const status = await waitWithDeadline(child.exited, "tmux pane query", 500);
        return status === 0 ? (await new Response(child.stdout).text()).trim() : null;
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await waitWithDeadline(child.exited, "tmux cleanup", 500).catch(() => undefined);
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
        await child.exited;
      }
    }

    await run("[#6281] Terminal attachment replays the snapshot then sends live output from typed input", () =>
      withLiveDaemon(async ({ port }, { dir, home }) => withOwnerPeer(port, dir, async peer => {
        await batch11Terminal(peer, home, async (hold, terminal) => {
          const first = await batch12Attach(peer, hold, terminal, port);
          const hasText = (view: typeof first, text: string) =>
            view.messages.filter(message => typeof message === "string").join("").includes(text);
          try {
            await first.next(() => first.messages.length > 0, "first terminal snapshot");
            first.socket.send(enc.encode("echo one-$((40+2))\r"));
            await first.next(() => hasText(first, "one-42"), "initial program output");
          } finally {
            first.socket.close();
          }
          const second = await batch12Attach(peer, hold, terminal, port);
          try {
            await second.next(() => hasText(second, "one-42"), "replayed program output");
            deepEqual(second.messages[0], { type: "snapshot", cols: 80, rows: 24 });
            second.socket.send(enc.encode("echo two-$((40+3))\r"));
            await second.next(() => hasText(second, "two-43"), "live program output");
          } finally {
            second.socket.close();
          }
        }, home);
      })),
    );

    // Upstream plugins/control/test/agent-tools.test.ts and test/plugin-policy.test.ts.
    await run("[#1775] Control installs and lists a folder source and refuses removal of an unlisted source", () =>
      withBatchPeer(async (peer, { home }) => {
        const control = await batchControl(peer);
        const source = batchPlugin(home, "test.agents", { title: "Agents", description: "Agents." });
        const installed = await control.install(source);
        deepEqual([installed.kind, installed.plugins], ["installed", ["test.agents"]]);
        const listed = await control.call("sources");
        deepEqual(listed.sources, [{ layer: "app", source, plugins: ["test.agents"] }]);
        const error = await control.refuse("remove", { source: "npm:@example/none" });
        assert(error.includes("no such plugin source is listed"), error);
        deepEqual(await control.call("sources"), listed);
      }),
    );

    await run("[#8971] Device policy names missing, non-directory, and empty admin plugin sources", async () => {
      const root = mkdtempSync(join(tmpdir(), "b12-"));
      try {
        const file = join(root, "package.json");
        const empty = join(root, "empty");
        writeFileSync(file, "{}");
        mkdirSync(empty, { mode: 0o755 });
        for (const [path, reason] of [[join(root, "gone"), "leads nowhere"], [file, "folder"], [empty, "supplied no plugin"]]) {
          await batch10RefusePolicy({ sources: [path] }, [path, reason]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // Upstream plugins/transcript/test/mark-read.test.ts.
    await run("[#7280] Read marks accept a later timestamp, ignore an older one, and refuse an unknown session", () =>
      withBatchPeer(async (peer, { home }) => {
        const { session } = await openParitySession(peer, home);
        const marks = await peer.hold("pi.things.my-marks");
        const plugin = await peer.holdRaw("things", 1, "0000000000000000", {});
        const set = (row: string, value: number) => ({ row, value, mark: "pi.sessions.read-at" });
        const get = async (id: string) => JSON.parse((await peer.call(plugin.holdId, 0, {
          method: "transcript.get_mark_read", session: id,
        }))!);
        const check = async (value: number, expected: number) => {
          deepEqual(JSON.parse((await peer.call(marks.holdId, 0, set(session, value)))!), null);
          deepEqual((await get(session)).atMs, expected);
        };
        await check(1200, 1200);
        await check(900, 1200);
        await check(1500, 1500);
        await peer.callExpectError(marks.holdId, 0, set("no-such-session", 5));
        deepEqual((await get(session)).atMs, 1500);
      }),
    );

    // Upstream plugins/sessions/test/agent-thing.test.ts.
    await run("[#5375] The agent accepts an available model, refuses unoffered choices, and can clear its model", () =>
      withBatchPeer(async (peer, { home }) => {
        const { session } = await openParitySession(peer, home);
        const held = await peer.hold("pi.sessions.agent", { session, thing: await findAgentThing(peer, session) });
        const read = () => peer.getMember(held.holdId, 4);
        await peer.call(held.holdId, 0, { model: null });
        await peer.waitForMember(held.holdId, 4, value => value === null);
        const offered = { provider: "openai", model: "gpt-4o-mini", thinking: "off" };
        for (const model of [{ ...offered, model: "no-such-model" }, { ...offered, provider: "no-provider" }]) {
          const error = await peer.callExpectError(held.holdId, 0, { model });
          assert(/model/i.test(error), error);
          deepEqual(read(), null);
        }
        await peer.call(held.holdId, 0, { model: offered });
        await peer.waitForMember<{ model: string }>(held.holdId, 4, value => value?.model === offered.model);
        deepEqual(read(), offered);
        await peer.call(held.holdId, 0, { model: null });
        await peer.waitForMember(held.holdId, 4, value => value === null);
      }),
    );

    // Upstream packages/durable/test/harness-sleep.test.ts.
    await run("[#23099] Cancelling a sleeping durable task completes its abort before the deadline", () =>
      withBatchPeer(async (peer, { dir }) => {
        const plugin = await peer.holdRaw("things", 1, "0000000000000000", {});
        const call = async (method: string, args: Record<string, unknown> = {}) =>
          JSON.parse((await peer.call(plugin.holdId, 0, { method, ...args }))!);
        const reason = "test";
        const timer = await call("schedule.add", { delayMs: 60_000 });
        const task = () => batch10ReadStore(dir, db => db.query<{ status: string; record: string }, [number]>(
          "SELECT status, record FROM tasks WHERE id = ?",
        ).get(timer.taskId));
        deepEqual((await task())?.status, "waiting_timer");
        deepEqual((await call("schedule.cancel", { taskId: timer.taskId, reason })).cancelled, true);
        assert(Date.now() < timer.wakeAtMs, "the abort waited for the wake time");
        const stopped = await task();
        deepEqual(stopped?.status, "terminal");
        assert(stopped?.record.includes("Aborted") && stopped.record.includes(reason), JSON.stringify(stopped));
        deepEqual((await call("schedule.list")).schedules, []);
      }),
    );

    // Upstream test/files.test.ts. Each staging case starts with an image of a real closed server store.
    async function batch12Stage(dir: string, complete: boolean) {
      const live = join(dir, "server");
      const staged = join(dir, "staged");
      const next = join(staged, "server");
      mkdirSync(next, { recursive: true });
      const db = new Database(join(live, "store.sqlite"));
      try {
        db.run("VACUUM INTO ?", [join(next, "store.sqlite")]);
      } finally {
        db.close();
      }
      const nextStore = new Database(join(next, "store.sqlite"));
      try {
        nextStore.run("UPDATE stage_probe SET name = 'Restored'");
      } finally {
        nextStore.close();
      }
      batchWrite(staged, { "workers/s1/store.sqlite": readFileSync(join(next, "store.sqlite")) });
      if (complete) writeFileSync(join(staged, ".complete"), "");
      return { live, staged, next };
    }

    async function batch12StageFixture(
      check: (fixture: {
        dir: string; restart: () => Promise<StartedDaemon>; name: () => Promise<string | undefined>;
      }) => Promise<void>,
    ) {
      await withLiveDaemon(async (first, { dir, restart }) => {
        await stopLiveDaemon(first);
        // Keep one named record in each real SQLite image to identify which image started.
        const db = new Database(join(dir, "server", "store.sqlite"));
        try {
          db.run("CREATE TABLE stage_probe (name TEXT NOT NULL)");
          db.run("INSERT INTO stage_probe VALUES ('Fresh')");
        } finally {
          db.close();
        }
        const name = async () => (await batch10ReadStore(dir, store => store.query<{ name: string }, []>(
          "SELECT name FROM stage_probe",
        ).get()))?.name;
        await check({ dir, restart, name });
      });
    }

    await run("[#8277] Startup drops incomplete staging and keeps the existing server store", () =>
      batch12StageFixture(async ({ dir, restart, name }) => {
        const { staged } = await batch12Stage(dir, false);
        await restart();
        deepEqual(await name(), "Fresh");
        deepEqual(existsSync(staged), false);
        deepEqual(existsSync(join(dir, "workers", "s1", "store.sqlite")), false);
      }),
    );

    await run("[#8278] Startup installs complete staging while preserving unstaged config", () =>
      batch12StageFixture(async ({ dir, restart, name }) => {
        const config = join(dir, "pi.json");
        writeFileSync(config, "{}\n", { mode: 0o600 });
        const { staged } = await batch12Stage(dir, true);
        await restart();
        deepEqual(await name(), "Restored");
        assert(existsSync(join(dir, "workers", "s1", "store.sqlite")), "staged worker store was not installed");
        deepEqual(readFileSync(config, "utf8"), "{}\n");
        deepEqual(existsSync(staged), false);
      }),
    );

    await run("[#8279] Startup finishes a partially applied staged restore", () =>
      batch12StageFixture(async ({ dir, restart, name }) => {
        const { live, staged, next } = await batch12Stage(dir, true);
        rmSync(live, { recursive: true });
        renameSync(next, live);
        await restart();
        deepEqual(await name(), "Restored");
        assert(existsSync(join(dir, "workers", "s1", "store.sqlite")), "remaining staged worker store was not installed");
        deepEqual(existsSync(staged), false);
      }),
    );

    await run("[#8281] Restart without staging retains the current server store", () =>
      batch12StageFixture(async ({ dir, restart, name }) => {
        deepEqual(existsSync(join(dir, "staged")), false);
        await restart();
        deepEqual(await name(), "Fresh");
        deepEqual(existsSync(join(dir, "staged")), false);
      }),
    );

    // Upstream plugins/terminals/test/host.test.ts.
    await run("[#6278] Opening a terminal places its folder before storing the row", () =>
      withBatchPeer(async (peer, { home }) => {
        const { session } = await openParitySession(peer, home);
        const { holdId } = await peer.hold("pi.terminals.terminals", { session });
        const folder = join(home, "src");
        mkdirSync(folder);
        const request = (path: string) => ({
          name: "Shell", at: { machine: "local", folder: path }, size: { cols: 80, rows: 24 },
        });
        const { terminal } = JSON.parse((await peer.call(holdId, 2, request(`${home}/./src/`)))!);
        try {
          const file = join(home, "ordinary.txt");
          writeFileSync(file, "");
          for (const path of [join(home, "missing"), file]) {
            const error = await peer.callExpectError(holdId, 2, request(path));
            assert(/folder/i.test(error), error);
          }
          const { rows } = peer.getMember<{ rows: { terminal: string; location: { machine: string; folder: string } }[] }>(holdId, 1);
          deepEqual(rows.map(row => [row.terminal, row.location]), [[terminal, { machine: "local", folder }]]);
        } finally {
          await peer.call(holdId, 1, { terminal, force: true });
        }
      }),
    );

    // Upstream plugins/providers/test/credential-sign-ins.test.ts.
    await run("[#4306] A completed API key attempt never returns the credential in its view", () =>
      withBatchPeer(async peer => {
        const auth = await peer.hold("pi.auth.credential-sign-in");
        const flows = peer.getMember<{ flow: string; methods: { method: string }[] }[]>(auth.holdId, 1);
        assert(flows.some(flow => flow.flow === "pi.providers.openai" &&
          flow.methods.some(method => method.method === "api_key")), "API key flow absent");
        const { attempt, prompt } = await batch12StartKey(peer, auth.holdId);
        const key = `local-test-${randomUUID()}`;
        const answer = await peer.call(auth.holdId, 0, { prompt, value: key });
        const done = await peer.waitForMember<Batch12Attempt>(auth.holdId, 0, value =>
          value?.attempt === attempt && value.status === "done");
        assert(!JSON.stringify([answer, done, ...peer.stateFrames]).includes(key), "a Wire frame returned the API key");
      }),
    );

    // Upstream packages/durable/test/harness-sleep.test.ts.
    await run("[#23091] A sleeping durable task keeps its deadline across daemon reopen and wakes when due", () =>
      withLiveDaemon(async ({ port }, { dir, restart }) => {
        let timer!: { taskId: number; conversationId: number; wakeAtMs: number };
        await withOwnerPeer(port, dir, async peer => {
          const plugin = await peer.holdRaw("things", 1, "0000000000000000", {});
          const { taskId, conversationId, wakeAtMs } = JSON.parse(
            (await peer.call(plugin.holdId, 0, { method: "schedule.add", delayMs: 2500 }))!,
          );
          timer = { taskId, conversationId, wakeAtMs };
        });
        const next = await restart();
        const read = () => batch10ReadStore(dir, db => db.query<{ status: string; conversation_id: number }, [number]>(
          "SELECT status, conversation_id FROM tasks WHERE id = ?",
        ).get(timer.taskId));
        deepEqual(await read(), { status: "waiting_timer", conversation_id: timer.conversationId });
        await withOwnerPeer(next.port, dir, async peer => {
          const plugin = await peer.holdRaw("things", 1, "0000000000000000", {});
          const list = async () => JSON.parse((await peer.call(plugin.holdId, 0, { method: "schedule.list" }))!);
          const reopened = await list();
          deepEqual(reopened.schedules, [timer]);
          deepEqual(reopened.nextWakeMs, timer.wakeAtMs);
          const deadline = timer.wakeAtMs + 3000;
          let task = await read();
          while (task?.status === "waiting_timer" && Date.now() < deadline) {
            await sleep(25);
            task = await read();
          }
          assert(Date.now() >= timer.wakeAtMs, "the task woke before its deadline");
          deepEqual(task, { status: "pending", conversation_id: timer.conversationId });
          const awake = await list();
          deepEqual([awake.schedules, awake.nextWakeMs], [[], null]);
        });
      }),
    );

    // Upstream test/things/elevations.test.ts.
    await run("[#9982] An elevation disappears during an archive of its session or place and returns after restore", () =>
      withBatchPeer(async peer => {
        const { world, workspace, sessionId, ask, approve } = await batchElevation(peer);
        await approve((await ask()).request);
        const read = async () => {
          const { v, fp } = CONTRACTS["pi.things.session-elevations"];
          const held = await peer.holdRaw("pi.things.session-elevations", v, fp, { session: sessionId });
          if (held.frame.kind === "failed") return [];
          try {
            return peer.getMember<{ rows: { at: string }[] }>(held.holdId, 0).rows.map(row => row.at);
          } finally {
            peer.release(held.holdId);
          }
        };
        deepEqual(await read(), [workspace]);
        for (const [parent, target] of [[workspace, sessionId], ["home", workspace]]) {
          await world.setArchived(parent, target, true);
          deepEqual(await read(), []);
          await world.setArchived(parent, target, false);
          deepEqual(await read(), [workspace]);
        }
      }),
    );

    await run("[#9991] Startup removes an elevation whose deadline passed while closed", () =>
      withLiveDaemon(async (first, { dir, restart }) => {
        let req = "";
        await withOwnerPeer(first.port, dir, async peer => {
          const { ask, approve, dock } = await batchElevation(peer);
          req = (await ask()).request;
          await approve(req);
          await peer.waitForMember<{ rows: unknown[] }>(dock.holdId, 0, page => page.rows.length === 1);
        });
        await stopLiveDaemon(first);
        const store = new Database(join(dir, "server", "store.sqlite"));
        try {
          deepEqual(store.run("UPDATE elev_elevations SET until_ms = 1 WHERE request_id = ?", [req]).changes, 1);
        } finally {
          store.close();
        }
        await restart();
        deepEqual(await batch10ReadStore(dir, db => db.query(
          "SELECT request_id FROM elev_elevations WHERE request_id = ?",
        ).all(req)), []);
      }),
    );

    // Upstream plugins/subagents/test/server.test.ts.
    await run("[#6176] Independent subagent switches keep both concurrent writes", () =>
      withLiveDaemon(async ({ port }, { dir }) => withOwnerPeer(port, dir, async peer => {
        const other = await ChordWsClient.connect(port, await liveBrowserToken(port, dir));
        try {
          await other.hello();
          const first = await promptSwitchCommands(peer);
          const second = await promptSwitchCommands(other);
          const manage = { tool: "manage" };
          deepEqual(await first("subagents.switch", { ...manage, on: false }), { enabled: true, disabled: ["manage"] });
          deepEqual(await first("subagents.switch", { ...manage, on: true }), { enabled: true, disabled: [] });
          await Promise.all([first("subagents.switch", { on: false }), second("subagents.switch", { ...manage, on: false })]);
          const stored = await first("subagents.config", {});
          deepEqual({ enabled: stored.enabled, disabled: stored.disabled }, { enabled: false, disabled: ["manage"] });
        } finally {
          other.close();
        }
      })),
    );

    // Upstream plugins/sessions/test/agent-thing.test.ts.
    await run("[#5377] Moving the main conversation stores its placed folder as the session default too", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const folder = join(home, "real");
        const alias = join(home, "link");
        mkdirSync(folder);
        symlinkSync(folder, alias);
        const { session } = await openParitySession(peer, home);
        const thing = await findAgentThing(peer, session);
        const held = await peer.hold("pi.sessions.agent", { session, thing });
        const reply = JSON.parse((await peer.call(held.holdId, 2, {
          conversation: "1", location: { machine: "local", folder: alias },
        }))!);
        const expected = { machine: "local", folder };
        deepEqual(reply, expected);
        const stored = await batch10ReadStore(dir, db => db.query<{ location_json: string; own_location_json: string }, [string]>(
          `SELECT a.location_json, c.own_location_json FROM rs_agents a
           JOIN rs_agent_conversations c USING (agent_thing_id)
           WHERE a.session_id = ? AND c.conversation_key = a.main_key`,
        ).get(session));
        deepEqual(stored && [JSON.parse(stored.location_json), JSON.parse(stored.own_location_json)], [expected, expected]);
      }),
    );

    // Upstream plugins/mcp/test/server.test.ts.
    async function batch12McpFixture(
      check: (peer: ChordWsClient, transport: { kind: string; url: string }, remote: {
        toolStatus: number; calls: number;
      }, stop: () => void) => Promise<void>,
    ) {
      const remote = { toolStatus: 200, calls: 0 };
      const upstream = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(request) {
          const { id, method } = await request.json() as { id?: number; method: string };
          if (id === undefined) return new Response(null, { status: 202 });
          const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
          if (method === "initialize") return response({
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          });
          if (method === "tools/list") {
            return response({ tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] });
          }
          if (method === "tools/call") {
            remote.calls++;
            if (remote.toolStatus !== 200) return new Response(null, { status: remote.toolStatus });
            return response({ content: [{ type: "text", text: "hello" }] });
          }
          return new Response("Unknown method", { status: 400 });
        },
      });
      const transport = { kind: "http", url: `http://127.0.0.1:${upstream.port}/mcp` };
      const stop = () => upstream.stop(true);
      try {
        await withBatchPeer(peer => check(peer, transport, remote, stop));
      } finally {
        stop();
      }
    }

    await run("[case-3513] The next tool call detects a connected MCP server's disappearance", () =>
      batch12McpFixture(async (peer, transport, remote, stop) => {
        const { held } = await batch11Mcp(peer, transport);
        deepEqual(peer.getMember<McpStatus>(held.holdId, 7).kind, "connected");
        stop();
        await peer.callExpectError(held.holdId, 0, { tool: "echo", arguments: {} });
        const status = await peer.waitForMember<McpStatus>(held.holdId, 7, value => value.kind === "failed");
        assert(hasMcpProblem(status, "connectFailed"), JSON.stringify(status));
        deepEqual(remote.calls, 0);
      }),
    );

    await run("[#3514] HTTP 401 during an MCP tool call moves the connected server to sign-in required", () =>
      batch12McpFixture(async (peer, transport, remote) => {
        const { held } = await batch11Mcp(peer, transport);
        deepEqual(peer.getMember<McpStatus>(held.holdId, 7).kind, "connected");
        remote.toolStatus = 401;
        await peer.callExpectError(held.holdId, 0, { tool: "echo", arguments: {} });
        const status = await peer.waitForMember<McpStatus>(held.holdId, 7, value => value.kind === "signIn");
        assert(hasMcpProblem(status, "signInNeeded") && status.problem!.details.includes("401"), JSON.stringify(status));
        deepEqual(remote.calls, 1);
      }),
    );

    // Upstream plugins/mcp/test/file-session.test.ts and mcp-files.test.ts.
    await run("[#3396] Enabling the project MCP file exposes and runs its server's tool", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        batchWrite(home, {
          ".pi/mcp.json": JSON.stringify({ mcpServers: { fruit: { url: `http://127.0.0.1:${mcp.port}/mcp` } } }),
        });
        const { chat } = await openParitySession(peer, home);
        const files = await peer.hold("pi.mcp.files", { thing: "pi.mcp.files" });
        model.enqueue({ text: "Before enabling." });
        await batchSubmit(peer, chat.holdId, "List tools");
        await batchAnswer(peer, chat.holdId, "Before enabling.");
        assert(!JSON.stringify(model.requests[0].body.tools).includes("mcp__fruit__harvest"), "project tool was on by default");
        await peer.call(files.holdId, 0, { projectFile: true });
        await peer.waitForMember(files.holdId, 3, value => value === true);
        model.enqueue(
          { toolCalls: [{ id: "mcp-harvest", name: "mcp__fruit__harvest", args: { fruit: "plum" } }] },
          { text: "Project tool answered." },
        );
        await batchSubmit(peer, chat.holdId, "Pick a plum");
        await batchAnswer(peer, chat.holdId, "Project tool answered.");
        const tool = model.requests.at(-1)?.messages.find(message => message.tool_call_id === "mcp-harvest");
        assert(JSON.stringify(tool).includes("picked plum"), JSON.stringify(tool));
      })),
    );

    await run("[#3437] Setting the project MCP switch leaves the machine switch and persists both", () =>
      withLiveDaemon(async ({ port }, { dir, restart }) => {
        await withOwnerPeer(port, dir, async peer => {
          const files = await peer.hold("pi.mcp.files", { thing: "pi.mcp.files" });
          deepEqual([peer.getMember(files.holdId, 1), peer.getMember(files.holdId, 3)], [true, false]);
          await peer.call(files.holdId, 0, { projectFile: true });
          await peer.waitForMember(files.holdId, 3, value => value === true);
          deepEqual(peer.getMember(files.holdId, 1), true);
        });
        const next = await restart();
        await withOwnerPeer(next.port, dir, async peer => {
          const files = await peer.hold("pi.mcp.files", { thing: "pi.mcp.files" });
          deepEqual([peer.getMember(files.holdId, 1), peer.getMember(files.holdId, 3)], [true, true]);
        });
      }),
    );

    // Upstream test/things/tree.test.ts.
    await run("[#11441] The session make writes its own agents' Editor role in the session", () =>
      withBatchPeer(async (peer, { dir, home }) => {
        const { session } = await openParitySession(peer, home);
        const roles = await batch10ReadStore(dir, db => db.query(
          "SELECT party_key, role FROM rs_roles WHERE scope_id = ? ORDER BY party_key",
        ).all(session));
        deepEqual(roles, [{ party_key: `agent:${session}`, role: "editor" }]);
      }),
    );

    // Upstream plugins/sessions/test/route.test.ts.
    await run("[#5592] Archiving ends the held conversation feed and refuses new readers without starting another turn", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        model.enqueue({ text: "Before archive." });
        await batchSubmit(peer, chat.holdId, "Read this before archive");
        await batchAnswer(peer, chat.holdId, "Before archive.");
        const before = batchDurable(dir, session);
        await batchWorld(peer).setArchived("home", session, true);
        await peer.waitFor(frame => frame.kind === "state" &&
          frame.holds.some(hold => hold.hold === chat.holdId && hold.retired.includes(1)));
        const { v, fp } = CONTRACTS["pi.sessions.agent-conversation"];
        deepEqual((await peer.holdRaw("pi.sessions.agent-conversation", v, fp, { session, conversation: "1" })).frame.kind, "failed");
        await peer.callExpectError(chat.holdId, 2, { parts: ["After archive"], to: "agent" });
        deepEqual(model.requests.length, 1);
        deepEqual(batchDurable(dir, session).tasks, before.tasks);
      })),
    );

    // Upstream plugins/subagents/test/worker.test.ts.
    await run("[#6205] Selecting an unoffered subagent model registers no child and starts no request", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session } = await openParitySession(peer, home);
        const subagents = await batch12Subagents(peer, session);
        const refused = await subagents.refuse("spawn", {
          name: "nowhere", prompt: "Run on no model", requestedProvider: "openai", requestedModel: "not-offered",
        });
        assert(/model|offered/.test(refused), refused);
        deepEqual((await subagents.call("list")).rows, []);
        deepEqual(model.requests, []);
      })),
    );

    await run("[#6218] An empty tool allowlist offers a normal subagent no tools and still reports its answer", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session } = await openParitySession(peer, home);
        const subagents = await batch12Subagents(peer, session);
        const conversation = "thinker";
        model.enqueue({ text: "Thought." });
        await subagents.call("spawn", { name: conversation, conversation, parentConversation: "main", prompt: "Think only", tools: [] });
        deepEqual(await batch12WaitSubagent(subagents, conversation), "Thought.");
        deepEqual(model.requests.length, 1);
        assert(!model.requests[0].body.tools || JSON.stringify(model.requests[0].body.tools) === "[]", "unexpected tools offered");
        const { messages } = await subagents.call("messages", { conversation: "main" });
        deepEqual(messages.filter((row: { from: string }) => row.from === conversation)
          .map((row: { kind: string; text: string }) => [row.kind, row.text]), [["result", "Thought."]]);
      })),
    );

    await run("[#6219] A structured one-shot with an empty allowlist exposes only reply", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { chat } = await openParitySession(peer, home);
        model.enqueue(
          { toolCalls: [{ id: "spawn-sorter", name: "pi__subagents__tools__spawn", args: {
            name: "sorter", once: true, prompt: "Sort strange text", tools: [],
            schema: { type: "object", properties: { kind: { type: "string" } }, required: ["kind"] },
          } }] },
          { toolCalls: [{ id: "structured-reply", name: "reply", args: { kind: "bug" } }] },
          { text: "Sorted." },
        );
        await batchSubmit(peer, chat.holdId, "Sort this");
        await batchAnswer(peer, chat.holdId, "Sorted.");
        deepEqual(model.requests.length, 3);
        const tools = model.requests[1].body.tools as { function: { name: string } }[];
        deepEqual(tools.map(tool => tool.function.name), ["reply"]);
        const answer = model.requests[2].messages.find(message => message.tool_call_id === "spawn-sorter");
        const result = String(answer?.content);
        assert(/"kind":\s*"bug"/.test(result), result);
      })),
    );

    // Upstream packages/durable/test/harness-generation.test.ts.
    await run("[#22661] A retryable response leaves the same durable submission waiting and then answers it", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { session, chat } = await openParitySession(peer, home);
        model.enqueue({ httpStatus: 503 }, { text: "Recovered." });
        await batchSubmit(peer, chat.holdId, "Retry this");
        const until = Date.now() + 5000;
        let waiting = batchDurable(dir, session);
        while (waiting.tasks.at(-1)?.status !== "waiting_timer" && Date.now() < until) {
          await sleep(10);
          waiting = batchDurable(dir, session);
        }
        const [generation] = waiting.tasks;
        const [input] = waiting.submissions;
        deepEqual([generation.status, JSON.parse(generation.record).attempt, input.status], ["waiting_timer", 2, "placed"]);
        await batchAnswer(peer, chat.holdId, "Recovered.");
        const settled = batchDurable(dir, session);
        deepEqual(settled.tasks.map(row => [row.id, row.status]), [[generation.id, "terminal"]]);
        deepEqual(settled.submissions.map(row => [row.id, row.status]), [[input.id, "done"]]);
        deepEqual(model.requests.length, 2);
        deepEqual(model.requests[0].messages, model.requests[1].messages);
      })),
    );

    // Upstream plugins/terminals/test/terminals-object.test.ts.
    await run("[#6395] A foreground terminal job makes ordinary close busy and forced close ends it", () =>
      withLiveDaemon(async ({ port }, { dir, home }) => withOwnerPeer(port, dir, async peer => {
        const { session } = await openParitySession(peer, home);
        const { holdId } = await peer.hold("pi.terminals.terminals", { session });
        const { terminal } = JSON.parse((await peer.call(holdId, 2, {
          name: "Shell", at: { machine: "local", folder: home }, size: { cols: 80, rows: 24 },
        }))!);
        let viewer: Awaited<ReturnType<typeof batch12Attach>> | undefined;
        let closed = false;
        try {
          viewer = await batch12Attach(peer, holdId, terminal, port);
          const terminalView = viewer;
          await viewer.next(() => viewer!.messages.length > 0, "terminal snapshot");
          viewer.socket.send(enc.encode("sleep 60\r"));
          await viewer.next(async () =>
            await batch12PaneValue(dir, terminal, "#{pane_current_command}") === "sleep", "foreground sleep");
          deepEqual(JSON.parse((await peer.call(holdId, 1, { terminal, force: false }))!), { kind: "busy", program: "sleep" });
          deepEqual(JSON.parse((await peer.call(holdId, 1, { terminal, force: true }))!), { kind: "closed" });
          closed = true;
          await waitWithDeadline(terminalView.exited, "forced terminal close", 4000);
          await peer.waitForMember<{ rows: unknown[] }>(holdId, 1, list => list.rows.length === 0);
        } finally {
          viewer?.socket.close();
          if (!closed) await peer.call(holdId, 1, { terminal, force: true });
        }
      })),
    );

    // Upstream plugins/terminals/test/host.test.ts.
    await run("[#6277] Session terminals are numbered, start at its folder, and publish their screens", () =>
      withLiveDaemon(async ({ port }, { dir, home }) => withOwnerPeer(port, dir, async peer => {
        const { session } = await openParitySession(peer, home);
        const { holdId } = await peer.hold("pi.terminals.terminals", { session });
        const terminals: string[] = [];
        try {
          for (const number of [1, 2]) {
            const { terminal } = JSON.parse((await peer.call(holdId, 2, {
              at: { machine: "local" }, size: { cols: 80, rows: 24 },
            }))!);
            terminals.push(terminal);
            const page = await peer.waitForMember<{ rows: { terminal: string; number: number; run: unknown; location: unknown }[] }>(
              holdId, 1, list => list.rows.length === number);
            const row = page.rows.find(row => row.terminal === terminal);
            deepEqual(row && [row.number, row.run, row.location],
              [number, { kind: "running" }, { machine: "local", folder: home }]);
            const screens = peer.getMember<{ rows: { terminal: string; reachable: boolean }[] }>(holdId, 0);
            assert(screens.rows.some(screen => screen.terminal === terminal && screen.reachable), JSON.stringify(screens));
            deepEqual(await batch12PaneValue(dir, terminal, "#{pane_current_path}"), home);
          }
          deepEqual(new Set(terminals).size, 2);
        } finally {
          for (const terminal of terminals) await peer.call(holdId, 1, { terminal, force: true });
        }
      })),
    );

    // Upstream plugins/backup/test/folder.test.ts, restore.test.ts, and backup-policy.test.ts.
    await run("[#586] Backup discovery does not offer a copied server store as a separate Pi", () =>
      withBatchPeer(async (peer, { home }) => {
        const folder = join(home, "backups");
        mkdirSync(folder);
        const { device } = await batch11Export(peer, folder);
        const source = join(folder, `server-${device}`);
        cpSync(source, source + ".0a1b2c3d", { recursive: true });
        const backup = await batch11Backup(peer);
        const rows = JSON.parse((await peer.call(backup, 0, batch11BackupFolder(folder)))!) as { device: string }[];
        deepEqual(rows.map(row => row.device), [device]);
      }),
    );

    await run("[#497] Folder backup writes use the same saved device identity after reopening", async () => {
      const root = mkdtempSync(join(tmpdir(), "b12-"));
      try {
        await withLiveDaemon(async ({ port }, { dir, restart }) => {
          let device = "";
          await withOwnerPeer(port, dir, async peer => {
            const first = await batch11Export(peer, root);
            device = first.device;
            deepEqual(JSON.parse(readFileSync(join(dir, "backup-device.json"), "utf8")), { device });
            assert(statSync(first.path).isFile(), "first export lacks a server store");
            assert(readdirSync(join(root, `server-${device}`, "slots")).length > 0, "first export lacks a published slot");
          });
          const next = await restart();
          await withOwnerPeer(next.port, dir, async peer => {
            const again = await batch11Export(peer, root);
            deepEqual(again.device, device);
            assert(statSync(again.path).isFile(), "second export lacks a server store");
          });
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    await run("[#424] A backup field locked off by Pi policy refuses an owner's enable request", () =>
      withLiveDaemon(async ({ port }, { dir }) => withOwnerPeer(port, dir, async peer => {
        const hold = await batch11Backup(peer);
        deepEqual(peer.getMember(hold, 1), false);
        const refused = await peer.callExpectError(hold, 4, true);
        assert(/lock|switch|forbidden/i.test(refused), refused);
        deepEqual(peer.getMember(await batch11Backup(peer), 1), false);
      }), root => {
        const data = join(root, "data");
        mkdirSync(data, { mode: 0o700 });
        writeFileSync(join(data, "pi.json"), JSON.stringify({
          kinds: { "pi.backup.backup": { value: { enabled: false }, lock: true } },
        }), { mode: 0o600 });
        return [];
      }),
    );

    // Upstream plugins/providers/test/compatible.test.ts.
    async function batch12CompatibleAttempt(peer: ChordWsClient, key: string) {
      const auth = await peer.hold("pi.auth.credential-sign-in");
      const attempt = JSON.parse((await peer.call(auth.holdId, 2, {
        flow: "pi.providers.compatible", method: "api_key",
      }))!);
      const working = await peer.waitForMember<Batch12Attempt>(auth.holdId, 0, value =>
        value?.attempt === attempt && value.prompt?.type === "secret");
      await peer.call(auth.holdId, 0, { prompt: working.prompt!.prompt, value: key });
      await peer.waitForMember<Batch12Attempt>(auth.holdId, 0, value => value?.attempt === attempt && value.status === "done");
      return attempt;
    }

    async function batch12Compatible(peer: ChordWsClient, baseUrl: string, key: string) {
      const root = await batchWorld(peer).place("home");
      const connection = { baseUrl, api: "openai-completions" };
      const attempt = await batch12CompatibleAttempt(peer, key);
      const { thing } = JSON.parse((await peer.call(root.holdId, 1, {
        kind: "pi.providers.compatible", name: "Compatible", input: { attempt, connection },
      }))!);
      return { thing, connection, held: await peer.hold("pi.providers.compatible", { thing }) };
    }

    await run("[#4236] Compatible provider make refuses missing credentials, missing connection and non-HTTP endpoints", () =>
      withBatchPeer(async peer => {
        const root = await batchWorld(peer).place("home");
        const models = await peer.hold("pi.providers.session-models");
        const before = peer.getMember(models.holdId, 2);
        const make = (input: unknown) => peer.callExpectError(root.holdId, 1, {
          kind: "pi.providers.compatible", name: "Compatible", input,
        });
        const connection = { baseUrl: llm.baseUrl, api: "openai-completions" };
        await make({ connection });
        await make({ attempt: await batch12CompatibleAttempt(peer, "offline-key") });
        await make({
          connection: { ...connection, baseUrl: "ftp://example.invalid" },
          attempt: await batch12CompatibleAttempt(peer, "offline-key"),
        });
        deepEqual(peer.getMember(models.holdId, 2), before);
      }),
    );

    await run("[#4237] An added compatible model inherits the endpoint and sends its requests with the saved key", () =>
      withBatchModel(async ({ port }, { dir, home }, model) => withOwnerPeer(port, dir, async peer => {
        const { thing, connection, held } = await batch12Compatible(peer, model.baseUrl, "compatible-test-key");
        await peer.call(held.holdId, 2, { model: "qwen", definition: { id: "qwen" } });
        const info = peer.getMember<{ status: string }>(held.holdId, 1);
        deepEqual(info.status, "signedIn");
        const { effective } = JSON.parse((await peer.call(held.holdId, 0, { model: "qwen" }))!);
        deepEqual(effective.api, connection.api);
        const session = await batch11MakeWorkspace(peer, "home", "pi.sessions.session", "Compatible", {
          model: { provider: thing, model: "qwen", thinking: "off" }, location: { machine: "local", folder: home },
        });
        const chat = await batchChat(peer, session);
        model.enqueue({ text: "Endpoint reply." });
        await batchSubmit(peer, chat.holdId, "Use the custom model");
        await batchAnswer(peer, chat.holdId, "Endpoint reply.");
        deepEqual(model.requests.map(req => [req.path, req.auth, req.body.model]),
          [["/v1/chat/completions", "Bearer compatible-test-key", "qwen"]]);
      })),
    );

    await run("[#4238] Declaring the same API on a compatible model keeps the endpoint signed in", () =>
      withBatchPeer(async peer => {
        const { held, connection } = await batch12Compatible(peer, llm.baseUrl, "compatible-test-key");
        await peer.call(held.holdId, 2, { model: "qwen", definition: { id: "qwen", api: connection.api, reasoning: false } });
        const { effective } = JSON.parse((await peer.call(held.holdId, 0, { model: "qwen" }))!);
        deepEqual(effective.api, connection.api);
        deepEqual(peer.getMember<{ status: string }>(held.holdId, 1).status, "signedIn");
      }),
    );

    await run("[#4239] A completed compatible sign-in cannot be applied after its endpoint revision changes", () =>
      withBatchPeer(async peer => {
        const { held, connection } = await batch12Compatible(peer, llm.baseUrl, "old-key");
        const old = peer.getMember<{ revision: string }>(held.holdId, 0);
        assert(old.revision, "compatible endpoint did not expose its revision");
        const attempt = await batch12CompatibleAttempt(peer, "stale-key");
        const baseUrl = new URL("/replacement/v1", llm.baseUrl).href;
        await peer.call(held.holdId, 1, { ...connection, baseUrl });
        const changed = await peer.waitForMember<{ revision: string }>(held.holdId, 0, value =>
          !!value?.revision && value.revision !== old.revision);
        const error = await peer.callExpectError(held.holdId, 3, { attempt, revision: old.revision });
        assert(/changed.*sign-in|sign-in-at/.test(error), error);
        deepEqual(peer.getMember(held.holdId, 0), changed);
        deepEqual(peer.getMember<{ status: string }>(held.holdId, 1).status, "signInAgain");
      }),
    );

    // Provision a different browser person in SQLite, then exercise the daemon's actual sign-in and Hold paths.
    async function batch12Visitor(port: number, dir: string) {
      const signIn = `si-${randomUUID()}`;
      const secret = randomUUID();
      const now = Date.now();
      const db = new Database(join(dir, "server", "store.sqlite"));
      try {
        db.run(
          `INSERT INTO roam_sign_ins(sign_in,hash,provider,subject,label,kind,person,name,created_at,last_used_at)
           VALUES (?, ?, 'local', 'visitor', 'Browser', 'browser', 'visitor', 'Visitor', ?, ?)`,
          [signIn, createHash("sha256").update(secret).digest("hex"), now, now],
        );
      } finally {
        db.close();
      }
      const visitor = await ChordWsClient.connect(port, `${signIn}.${secret}`);
      try {
        await visitor.hello();
        return visitor;
      } catch (error) {
        visitor.close();
        throw error;
      }
    }

    for (const { title, contract, name } of [
      { title: "[#2335] Files refuses a visitor with no role on This device", contract: "pi.files.files", name: "machine" },
      { title: "[#10305] Things lists refuse a visitor outside the workspace", contract: "pi.things.things-list", name: "workspace" },
      { title: "[#3285] Document holds refuse a visitor outside the document's workspace", contract: "pi.markdown-documents.document", name: "thing" },
    ] as const) {
      await run(title, () => withLiveDaemon(async ({ port }, { dir }) => withOwnerPeer(port, dir, async owner => {
        const workspace = await batchWorld(owner).make("home", "Team");
        const params = name === "machine" ? { machine: "local", workspace } :
          name === "workspace" ? { workspace, from: "here", kind: "pi.markdown-documents.document" } :
          { workspace, thing: await batch10Document(owner, workspace, "Plan", "# Plan") };
        const admitted = await owner.hold(contract, params);
        assert(admitted.members.size > 0, "owner could not hold the fixture object");
        const visitor = await batch12Visitor(port, dir);
        try {
          const { v, fp } = CONTRACTS[contract];
          const { frame } = await visitor.holdRaw(contract, v, fp, params);
          assert(frame.kind === "failed" && /denied|forbidden|unavailable|not/i.test(frame.error), JSON.stringify(frame));
        } finally {
          visitor.close();
        }
      })));
    }

    // Upstream test/things/invites.test.ts.
    await run("[#10116] Removing a group retires its invite and keeps an unrelated invitation", () =>
      withBatchPeer(async peer => {
        const { workspace, sessionId, ask, approve, call } = await batchElevation(peer);
        await approve((await ask()).request);
        const scope = { workspace, sessionId };
        const { group } = await call("harness.make_group", { ...scope, groupId: "readers", name: "Readers" });
        for (const [inviteId, groupId] of [["group-link", group], ["plain-link", undefined]]) {
          await call("harness.invite", { ...scope, inviteId, group: groupId, role: "viewer", secret: randomUUID() });
        }
        deepEqual((await call("harness.invites", scope)).map((row: { invite: string }) => row.invite), ["group-link", "plain-link"]);
        await call("harness.remove_group", { group, sessionId });
        deepEqual(await call("harness.invites", scope), [{ invite: "plain-link", role: "viewer" }]);
      }),
    );

    await run("[#10099] A multi-use invitation keeps a separate person for each redemption and remains listed", () =>
      withBatchPeer(async (peer, { dir }) => {
        const { workspace, sessionId, ask, approve, call } = await batchElevation(peer);
        await approve((await ask()).request);
        const scope = { workspace, sessionId };
        const { invite } = await call("harness.invite", { ...scope, inviteId: "shared", role: "editor", uses: 3, secret: randomUUID() });
        for (const personId of ["first-newcomer", "second-newcomer"]) {
          await call("harness.invite_redeem", { invite, personId, name: "Newcomer" });
          deepEqual(await call("harness.person_exists", { personId }), { exists: true });
        }
        deepEqual((await call("harness.invite_link", { ...scope, invite })).peopleCount, 2);
        deepEqual(await call("harness.invites", scope), [{ invite, role: "editor" }]);
        deepEqual(await batch10ReadStore(dir, db => db.query(
          "SELECT used_count FROM roam_harness_invites WHERE invite_id = ?",
        ).get(invite)), { used_count: 2 });
      }),
    );

    // Upstream plugins/files/test/complete.test.ts.
    await run("[case-2121] Completion at exactly the directory entry budget reports a whole result", () =>
      withBatchPeer(async (peer, { home }) => {
        for (let n = 0; n < 5000; n++) writeFileSync(join(home, `f${n}`), "");
        const files = await batchFiles(peer);
        const result = await files.call(1, { folder: home, prefix: "f1" });
        deepEqual(result.partial, false);
        assert(result.entries.some((row: { name: string }) => row.name === "f1"), "completion omitted the exact entry");
      }),
    );

    await run("71. POST /_pi-roam/sign-out revokes token (204) & closes active WS", async () => {
      const so = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/sign-out`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert(so.status === 204, `sign-out expected 204, got ${so.status}`);
      await Promise.race([client!.closePromise, sleep(3000)]);
      assert(client!.closed, "WS was not closed after sign-out");
      const check = await fetch(`http://127.0.0.1:${daemon!.port}/_pi-roam/signed-in`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert(check.status === 401, `expected 401 after sign-out, got ${check.status}`);
      client = null;
    });
  } finally {
    client?.close();
    client2?.close();
    for (const [d, dir] of [
      [daemon, dataDir],
      [embDaemon, embDataDir],
    ] as const) {
      if (d && d.exitCode() === null) {
        try {
          runCli(bin, ["stop", "--dir", dir], baseEnv, 4000);
        } catch {}
        await waitForExit(d.proc, 3000);
        if (d.exitCode() === null) d.proc.kill("SIGKILL");
      }
      if (d) await stopLiveDaemon(d);
    }
    mcp.stop(true);
    llm.close();
    oauth.close();
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(wsBase, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n[e2e-ribod] ${passed}/${results.length} passed (${failed} failed)`);
  if (failed > 0) process.exit(1);
}

async function findAgentThing(client: ChordWsClient, sessionId: string): Promise<string> {
  const tl = await client.hold("pi.things.things-list", { workspace: sessionId, kind: "pi.sessions.agent", from: "here" });
  const rows = JSON.parse(tl.members.get(0)!) as { rows: Array<{ thing: string; kind: string }> };
  const agent = rows.rows.find((r) => r.kind === "pi.sessions.agent");
  assert(agent, `agent thing not found for ${sessionId}`);
  return agent.thing;
}

main().catch((err) => {
  console.error("[e2e-ribod] fatal:", err);
  process.exit(1);
});
