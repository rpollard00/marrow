#!/usr/bin/env bun
/**
 * Comprehensive black-box E2E test suite for all 7 built-in coding tools
 * (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) driving the REAL
 * compiled `mito` binary through an isolated loopback OpenAI-compatible SSE server.
 *
 * Usage:
 *   bun scripts/e2e-mito-tools.ts --bin /path/to/mito [--verbose]
 *   MITO_BIN=/path/to/mito bun scripts/e2e-mito-tools.ts
 *
 * Safety:
 *   - Uses isolated `mkdtempSync` HOME + PI_CODING_AGENT_DIR + workspace cwd.
 *   - Never touches the developer's home agent config directory.
 *   - Tracks and removes every `/tmp/pi-bash-*.log` spill file created during tests.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ToolCallSpec {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface MockTurn {
  text?: string;
  toolCalls?: ToolCallSpec[];
  finishReason?: string;
}

interface CapturedRequest {
  body: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
}

interface ScenarioResult {
  name: string;
  status: "passed" | "skipped" | "failed";
  ms: number;
  detail: string;
}

class SkipScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkipScenarioError";
  }
}

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c ^= data[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function createSolidRgbPng(width: number, height: number, r: number, g: number, b: number): Uint8Array {
  const stride = width * 3;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 3;
      // Subtle horizontal gradient so the resized PNG isn't trivial and stays real RGB.
      raw[p] = (r + ((x * 31) % 256)) & 0xff;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = new Uint8Array(deflateSync(raw));
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", idat);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(8 + c1.length + c2.length + c3.length);
  out.set(PNG_MAGIC, 0);
  out.set(c1, 8);
  out.set(c2, 8 + c1.length);
  out.set(c3, 8 + c1.length + c2.length);
  return out;
}

function parseImageDimsFromBytes(raw: Uint8Array): { width: number; height: number } | null {
  if (raw.length >= 24 && raw[0] === 0x89 && raw[1] === 0x50 && raw[2] === 0x4e && raw[3] === 0x47) {
    const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    return { width: v.getUint32(16, false), height: v.getUint32(20, false) };
  }
  if (raw.length >= 4 && raw[0] === 0xff && raw[1] === 0xd8) {
    let off = 2;
    while (off + 9 < raw.length) {
      if (raw[off] !== 0xff) {
        off++;
        continue;
      }
      const marker = raw[off + 1];
      if (marker >= 0xc0 && marker <= 0xc3) {
        const height = (raw[off + 5] << 8) | raw[off + 6];
        const width = (raw[off + 7] << 8) | raw[off + 8];
        return { width, height };
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const segLen = (raw[off + 2] << 8) | raw[off + 3];
      if (segLen < 2) return null;
      off += 2 + segLen;
    }
  }
  return null;
}

function createMinimalBaselineJpeg(width: number, height: number): Uint8Array {
  // Minimal valid baseline 4:4:4 grayscale SOF0 JPEG (all zero DC/AC coefficients = mid-gray),
  // using standard JPEG Annex K luminance DC/AC Huffman tables so every decoder accepts it.
  const bytes: number[] = [];
  const push = (...vals: number[]) => bytes.push(...vals);
  const pushU16 = (v: number) => push((v >> 8) & 0xff, v & 0xff);
  // SOI
  push(0xff, 0xd8);
  // DQT (table 0, all 16)
  push(0xff, 0xdb);
  pushU16(67);
  push(0x00);
  for (let i = 0; i < 64; i++) push(16);
  // SOF0 (1 component = grayscale, 1x1 sampling)
  push(0xff, 0xc0);
  pushU16(11);
  push(8); // precision
  pushU16(height);
  pushU16(width);
  push(1); // num components
  push(1, 0x11, 0); // id=1, hv=1x1, qt=0
  // DHT DC luminance (table 0, single symbol 0 with 1-bit code '0')
  push(0xff, 0xc4);
  pushU16(20);
  push(0x00); // class=0 (DC), id=0
  push(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  push(0x00);
  // DHT AC luminance (table 0, single EOB symbol 0x00 with 1-bit code '0')
  push(0xff, 0xc4);
  pushU16(20);
  push(0x10); // class=1 (AC), id=0
  push(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  push(0x00);
  // SOS
  push(0xff, 0xda);
  pushU16(8);
  push(1); // num components
  push(1, 0x00); // id=1, dc=0 ac=0
  push(0, 63, 0); // Ss=0, Se=63, Ah/Al=0
  // Entropy-coded data: each 8x8 block needs DC=0 (1 bit '0') + AC=EOB (1 bit '0') = 2 zero bits.
  const blocksX = Math.ceil(width / 8);
  const blocksY = Math.ceil(height / 8);
  const totalBits = blocksX * blocksY * 2;
  const totalBytes = Math.ceil(totalBits / 8);
  const fullBytes = Math.floor(totalBits / 8);
  for (let i = 0; i < fullBytes; i++) push(0x00);
  if (totalBytes > fullBytes) {
    // Pad trailing unused bits with 1s per JPEG spec (wait: 0x3f if 2 bits, safe to emit 0xff >> used)
    const used = totalBits % 8;
    push((0xff >> used) & 0xff);
  }
  // EOI
  push(0xff, 0xd9);
  return new Uint8Array(bytes);
}

function createMinimalGif89a(width: number, height: number): Uint8Array {
  // Spec-valid GIF89a with 2-color GCT and an LZW stream encoding width*height zero pixels
  // so logical screen dimensions, image descriptor dimensions, and raster data all match.
  const totalPixels = Math.max(1, width * height);
  const out: number[] = [
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    width & 0xff, (width >> 8) & 0xff,
    height & 0xff, (height >> 8) & 0xff,
    0x80, 0x00, 0x00, // GCT flag, 2 colors
    0xff, 0x00, 0x00, // color 0: red
    0x00, 0x00, 0xff, // color 1: blue
    0x2c, 0x00, 0x00, 0x00, 0x00, // image descriptor (left=0, top=0)
    width & 0xff, (width >> 8) & 0xff,
    height & 0xff, (height >> 8) & 0xff,
    0x00, // no LCT, not interlaced
    0x02, // LZW minimum code size = 2
  ];

  const rawStream: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;
  const emitCode = (code: number, size: number) => {
    bitBuf |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      rawStream.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  const CLEAR = 4;
  const EOI = 5;
  let codeSize = 3;
  let nextCode = 6;
  let curRun = 1;
  emitCode(CLEAR, codeSize);
  for (let i = 1; i < totalPixels; i++) {
    if (curRun + 1 === 1 || curRun + 5 < nextCode) {
      curRun++;
    } else {
      emitCode(curRun === 1 ? 0 : curRun + 4, codeSize);
      if (nextCode < 4096) {
        if (nextCode === (1 << codeSize) && codeSize < 12) {
          codeSize++;
        }
        nextCode++;
      } else {
        emitCode(CLEAR, codeSize);
        codeSize = 3;
        nextCode = 6;
      }
      curRun = 1;
    }
  }
  emitCode(curRun === 1 ? 0 : curRun + 4, codeSize);
  emitCode(EOI, codeSize);
  if (bitCount > 0) {
    rawStream.push(bitBuf & 0xff);
  }

  for (let off = 0; off < rawStream.length; off += 255) {
    const end = Math.min(off + 255, rawStream.length);
    out.push(end - off);
    for (let i = off; i < end; i++) out.push(rawStream[i]);
  }
  out.push(0x00, 0x3b); // block terminator + GIF trailer
  return new Uint8Array(out);
}

function createMinimalWebpVp8l(width: number, height: number): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, // RIFF
    0x1a, 0x00, 0x00, 0x00, // file size - 8
    0x57, 0x45, 0x42, 0x50, // WEBP
    0x56, 0x50, 0x38, 0x4c, // VP8L
    0x0d, 0x00, 0x00, 0x00, // chunk size
    0x2f, // VP8L signature
    bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
}

function getToolEndDetails(
  jsonEvents: Array<Record<string, unknown>>,
  toolCallId: string,
): { event: Record<string, unknown>; details: Record<string, unknown> | undefined } {
  const event = jsonEvents.find(
    (ev) => ev.type === "tool_execution_end" && ev.toolCallId === toolCallId,
  );
  assert(event, `missing tool_execution_end JSON event for ${toolCallId} (got ${jsonEvents.length} events)`);
  const resultObj = event.result as Record<string, unknown> | undefined;
  const details = resultObj?.details as Record<string, unknown> | undefined;
  return { event, details };
}

function assertPngMagic(raw: Uint8Array, label: string): void {
  assert(raw.length >= PNG_MAGIC.length, `${label}: decoded PNG shorter than 8 bytes (${raw.length})`);
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    assert(
      raw[i] === PNG_MAGIC[i],
      `${label}: PNG magic mismatch at byte ${i} (got 0x${raw[i].toString(16)}, expected 0x${PNG_MAGIC[i].toString(16)})`,
    );
  }
}

function isProcGone(pid: number): boolean {
  let esrch = false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ESRCH") {
      esrch = true;
    } else {
      throw err;
    }
  }
  return esrch && !existsSync(`/proc/${pid}/stat`);
}

async function waitForProcessExit(pid: number, timeoutMs = 1500): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (isProcGone(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

const spillFilesToClean = new Set<string>();

const TINY_1X1_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

function createTinyBmp1x1Red24bpp(): Uint8Array {
  const buf = new Uint8Array(58);
  const view = new DataView(buf.buffer);
  buf[0] = 0x42; // B
  buf[1] = 0x4d; // M
  view.setUint32(2, 58, true); // file size
  view.setUint32(10, 54, true); // pixel offset
  view.setUint32(14, 40, true); // DIB header size
  view.setInt32(18, 1, true); // width
  view.setInt32(22, 1, true); // height
  view.setUint16(26, 1, true); // color planes
  view.setUint16(28, 24, true); // bpp
  view.setUint32(34, 4, true); // image size (row padded to 4 bytes)
  // BGR pixel (red) + 1 byte padding
  buf[54] = 0x00;
  buf[55] = 0x00;
  buf[56] = 0xff;
  buf[57] = 0x00;
  return buf;
}

function parseArgs(argv: string[]): { bin: string; verbose: boolean } {
  let bin = process.env.MITO_BIN ?? "";
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin" && i + 1 < argv.length) {
      bin = argv[++i];
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length);
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/e2e-mito-tools.ts --bin <path-to-mito> [--verbose]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!bin) {
    throw new Error("Missing required --bin <path-to-compiled-mito> (or MITO_BIN env var).");
  }
  if (!existsSync(bin)) {
    throw new Error(`Compiled mito binary not found: "${bin}". Pass --bin <path-to-compiled-mito>.`);
  }
  return { bin: resolve(bin), verbose };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function sseLine(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function createMockOpenAIServer() {
  let queue: MockTurn[] = [];
  const requests: CapturedRequest[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models" && req.method === "GET") {
        return Response.json({
          object: "list",
          data: [{ id: "mock-model", object: "model", created: 0, owned_by: "mock" }],
        });
      }
      if (!url.pathname.endsWith("/chat/completions") || req.method !== "POST") {
        return new Response(`Not found: ${url.pathname}`, { status: 404 });
      }
      const rawBody = await req.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<Record<string, unknown>>)
        : [];
      requests.push({ body, messages });

      const turn = queue.shift() ?? { text: "done" };
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const finishReason =
        turn.finishReason ?? (turn.toolCalls && turn.toolCalls.length > 0 ? "tool_calls" : "stop");

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const baseChunk = (delta: Record<string, unknown>, fr: string | null = null) => ({
            id: "chatcmpl-tools",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason: fr }],
          });
          controller.enqueue(sseLine(baseChunk({ role: "assistant" })));
          if (turn.text) {
            controller.enqueue(sseLine(baseChunk({ content: turn.text })));
          }
          if (turn.toolCalls && turn.toolCalls.length > 0) {
            for (let idx = 0; idx < turn.toolCalls.length; idx++) {
              const tc = turn.toolCalls[idx];
              controller.enqueue(
                sseLine(
                  baseChunk({
                    tool_calls: [
                      {
                        index: idx,
                        id: tc.id,
                        type: "function",
                        function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                      },
                    ],
                  }),
                ),
              );
            }
          }
          controller.enqueue(
            sseLine({
              id: "chatcmpl-tools",
              object: "chat.completion.chunk",
              created: 1,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    setTurns(turns: MockTurn[]) {
      queue = [...turns];
    },
    reset() {
      queue = [];
      requests.length = 0;
    },
    stop() {
      server.stop(true);
    },
  };
}

interface IsolatedEnv {
  root: string;
  home: string;
  agentDir: string;
  cwd: string;
  env: Record<string, string>;
  cleanup: () => void;
}

function createIsolatedEnv(baseUrl: string): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), "mito-tools-e2e-"));
  const home = join(root, "home");
  // Avoid literal home agent dir string in scripts.
  const agentDir = join(home, [".pi", "agent"].join("/"));
  const cwd = join(root, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          local: {
            baseUrl,
            api: "openai-completions",
            apiKey: "test-key",
            models: [
              {
                id: "mock-model",
                name: "Mock Loopback Model",
                reasoning: false,
                input: ["text", "image"],
                contextWindow: 128000,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    TERM: "xterm-256color",
    NO_COLOR: "1",
  };
  return {
    root,
    home,
    agentDir,
    cwd,
    env,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function runToolCalls(
  bin: string,
  env: IsolatedEnv,
  mock: ReturnType<typeof createMockOpenAIServer>,
  calls: ToolCallSpec[],
  options: { timeoutMs?: number; mode?: "print" | "json" } = {},
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  toolTextById: Map<string, string>;
  toolMessages: Array<Record<string, unknown>>;
  allMessages: Array<Record<string, unknown>>;
  jsonEvents: Array<Record<string, unknown>>;
}> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const mode = options.mode ?? "print";
  mock.reset();
  mock.setTurns([{ toolCalls: calls }, { text: "OK" }]);

  const cliArgs = [
    bin,
    "--provider",
    "local",
    "--model",
    "mock-model",
    "--tools",
    "all",
    "--no-session",
  ];
  if (mode === "json") {
    cliArgs.push("--mode", "json", "run-tools");
  } else {
    cliArgs.push("--print", "run-tools");
  }

  const proc = Bun.spawn(cliArgs, {
    cwd: env.cwd,
    env: env.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (timedOut) {
    throw new Error(`mito timed out after ${timeoutMs}ms\nstdout=${stdout}\nstderr=${stderr}`);
  }
  assert(
    code === 0,
    `mito exited with ${code} (stderr=${stderr.slice(0, 400)}, stdout=${stdout.slice(0, 400)})`,
  );
  assert(
    mock.requests.length >= 2,
    `expected at least 2 LLM requests, got ${mock.requests.length}`,
  );
  const lastMsgs = mock.requests[mock.requests.length - 1].messages;
  const toolMessages = lastMsgs.filter((m) => m.role === "tool");
  const toolTextById = new Map<string, string>();
  for (const tm of toolMessages) {
    const id = typeof tm.tool_call_id === "string" ? tm.tool_call_id : "";
    const content = extractMessageText(tm.content);
    toolTextById.set(id, content);
    for (const m of content.matchAll(/\/tmp\/pi-bash-[0-9a-zA-Z_-]+\.log/g)) {
      spillFilesToClean.add(m[0]);
    }
  }
  for (const tc of calls) {
    assert(
      toolTextById.has(tc.id),
      `missing captured tool message for requested tool_call_id="${tc.id}" (${tc.name}); got IDs: ${[...toolTextById.keys()].join(", ")}`,
    );
  }
  const jsonEvents: Array<Record<string, unknown>> = [];
  if (mode === "json") {
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      jsonEvents.push(JSON.parse(trimmed) as Record<string, unknown>);
    }
  }
  return { code, stdout, stderr, toolTextById, toolMessages, allMessages: lastMsgs, jsonEvents };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
          return String((part as Record<string, unknown>).text ?? "");
        }
        return "";
      })
      .join("");
  }
  return String(content ?? "");
}

function extractSpillPath(text: string): string {
  const m = text.match(/Full output:\s*(\/tmp\/pi-bash-[0-9a-zA-Z_-]+\.log)/);
  assert(m && m[1], `expected spill file path in output, got: ${text.slice(-300)}`);
  spillFilesToClean.add(m[1]);
  return m[1];
}

function countImageBlocks(messages: Array<Record<string, unknown>>): number {
  let count = 0;
  for (const msg of messages) {
    const c = msg.content;
    if (!Array.isArray(c)) continue;
    for (const part of c) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (rec.type === "image_url" || rec.type === "image") {
        count++;
      }
    }
  }
  return count;
}

function findImagePayloads(messages: Array<Record<string, unknown>>, mimeType: string): string[] {
  const out: string[] = [];
  for (const msg of messages) {
    const c = msg.content;
    if (!Array.isArray(c)) continue;
    for (const part of c) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (rec.type === "image_url" && rec.image_url && typeof rec.image_url === "object") {
        const url = String((rec.image_url as Record<string, unknown>).url ?? "");
        if (url.startsWith(`data:${mimeType};base64,`)) {
          out.push(url.slice(`data:${mimeType};base64,`.length));
        }
      }
      if (rec.type === "image" && rec.mimeType === mimeType && typeof rec.data === "string") {
        out.push(rec.data);
      }
    }
  }
  return out;
}

async function main() {
  const { bin, verbose } = parseArgs(process.argv.slice(2));
  const mock = createMockOpenAIServer();
  const results: ScenarioResult[] = [];

  const runScenario = async (name: string, fn: (env: IsolatedEnv) => Promise<string>) => {
    const t0 = performance.now();
    const env = createIsolatedEnv(mock.baseUrl);
    try {
      const detail = await fn(env);
      const ms = Math.round(performance.now() - t0);
      results.push({ name, status: "passed", ms, detail });
      if (verbose) console.log(`PASS ${name} (${ms}ms) — ${detail}`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const detail = err instanceof Error ? err.message : String(err);
      if (err instanceof SkipScenarioError) {
        results.push({ name, status: "skipped", ms, detail });
        console.log(`SKIP ${name} (${ms}ms) — ${detail}`);
      } else {
        results.push({ name, status: "failed", ms, detail });
        console.error(`FAIL ${name} (${ms}ms) — ${detail}`);
      }
    } finally {
      env.cleanup();
    }
  };

  try {
    // =========================================================================
    // READ TOOL (12 scenarios)
    // =========================================================================

    await runScenario("read.basic", async (env) => {
      const content = "Hello, world!\nLine 2\nLine 3";
      writeFileSync(join(env.cwd, "test.txt"), content, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r1", name: "read", args: { path: "test.txt" } },
      ]);
      const out = r.toolTextById.get("r1") ?? "";
      assert(out === content, `expected exact content, got ${JSON.stringify(out)}`);
      assert(!out.includes("Use offset="), "unexpected truncation notice");
      return "exact text returned";
    });

    await runScenario("read.missing", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "r2", name: "read", args: { path: "does-not-exist.txt" } },
      ]);
      const out = r.toolTextById.get("r2") ?? "";
      assert(/ENOENT|not found/i.test(out), `expected ENOENT/not found, got ${out}`);
      return out;
    });

    await runScenario("read.directory", async (env) => {
      mkdirSync(join(env.cwd, "adir"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "r3", name: "read", args: { path: "adir" } },
      ]);
      const out = r.toolTextById.get("r3") ?? "";
      assert(out.includes("EISDIR") || /directory/i.test(out), `expected EISDIR, got ${out}`);
      return out;
    });

    await runScenario("read.offset_limit", async (env) => {
      const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`).join("\n");
      writeFileSync(join(env.cwd, "lines.txt"), lines, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_off", name: "read", args: { path: "lines.txt", offset: 51 } },
        { id: "r_lim", name: "read", args: { path: "lines.txt", limit: 10 } },
        { id: "r_both", name: "read", args: { path: "lines.txt", offset: 41, limit: 20 } },
      ]);
      const offOut = r.toolTextById.get("r_off") ?? "";
      assert(!offOut.includes("Line 50\n") && offOut.includes("Line 51") && offOut.includes("Line 100"), `offset mismatch: ${offOut.slice(0, 120)}`);
      assert(!offOut.includes("Use offset="), "unexpected offset notice");
      const limOut = r.toolTextById.get("r_lim") ?? "";
      assert(limOut.includes("Line 1") && limOut.includes("Line 10") && !limOut.includes("Line 11"), "limit mismatch");
      assert(limOut.includes("[90 more lines in file. Use offset=11 to continue.]"), `missing limit notice: ${limOut}`);
      const bothOut = r.toolTextById.get("r_both") ?? "";
      assert(!bothOut.includes("Line 40") && bothOut.includes("Line 41") && bothOut.includes("Line 60") && !bothOut.includes("Line 61"), "offset+limit mismatch");
      assert(bothOut.includes("[40 more lines in file. Use offset=61 to continue.]"), `missing offset+limit notice: ${bothOut}`);
      return "offset, limit, offset+limit verified";
    });

    await runScenario("read.offset_beyond_eof", async (env) => {
      writeFileSync(join(env.cwd, "short.txt"), "Line 1\nLine 2\nLine 3", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_eof", name: "read", args: { path: "short.txt", offset: 100 } },
      ]);
      const out = r.toolTextById.get("r_eof") ?? "";
      assert(out.includes("Offset 100 is beyond end of file (3 lines total)"), `unexpected EOF msg: ${out}`);
      return out;
    });

    await runScenario("read.truncate_lines", async (env) => {
      const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`).join("\n");
      writeFileSync(join(env.cwd, "many.txt"), lines, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_2500", name: "read", args: { path: "many.txt" } },
      ]);
      const out = r.toolTextById.get("r_2500") ?? "";
      assert(out.includes("Line 1\n") && out.includes("Line 2000") && !out.includes("Line 2001\n"), "line boundary mismatch");
      assert(out.includes("[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]"), `missing line notice: ${out.slice(-120)}`);
      return "2500 lines truncated at 2000";
    });

    await runScenario("read.truncate_bytes", async (env) => {
      const lines = Array.from({ length: 500 }, (_, i) => `Line ${i + 1}: ${"x".repeat(200)}`).join("\n");
      writeFileSync(join(env.cwd, "bytes.txt"), lines, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_bytes", name: "read", args: { path: "bytes.txt" } },
      ]);
      const out = r.toolTextById.get("r_bytes") ?? "";
      assert(out.includes("Line 1:"), "missing line 1");
      assert(/\[Showing lines 1-\d+ of 500 \(50\.0KB limit\)\. Use offset=\d+ to continue\.\]/.test(out), `missing 50KB notice: ${out.slice(-120)}`);
      return "byte limit truncated at 50.0KB";
    });

    await runScenario("read.first_line_over_50kb", async (env) => {
      writeFileSync(join(env.cwd, "huge.txt"), "A".repeat(60_000), "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_huge", name: "read", args: { path: "huge.txt" } },
      ]);
      const out = r.toolTextById.get("r_huge") ?? "";
      assert(out.includes("exceeds 50.0KB limit"), `expected first-line limit guidance, got: ${out}`);
      return out;
    });

    await runScenario("read.empty_and_at_prefix", async (env) => {
      writeFileSync(join(env.cwd, "empty.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "sample.txt"), "hello-at", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_empty", name: "read", args: { path: "empty.txt" } },
        { id: "r_empty_eof", name: "read", args: { path: "empty.txt", offset: 2 } },
        { id: "r_at", name: "read", args: { path: "@sample.txt" } },
      ]);
      const emptyOut = r.toolTextById.get("r_empty") ?? "X";
      // OpenAI SSE codec (`pkg/mito_ai/sse_codecs.blood`) sends "(no tool output)" when tool text is "".
      assert(emptyOut === "" || emptyOut === "(no tool output)", `empty file unexpected output: ${JSON.stringify(emptyOut)}`);
      assert((r.toolTextById.get("r_empty_eof") ?? "").includes("Offset 2 is beyond end of file (1 lines total)"), "empty file offset=2 mismatch");
      assert((r.toolTextById.get("r_at") ?? "") === "hello-at", "@-prefix resolution failed");
      return "empty file + offset=2 + @-prefix OK";
    });

    await runScenario("read.binary_guard", async (env) => {
      writeFileSync(join(env.cwd, "nul.bin"), new Uint8Array([0x01, 0x02, 0x00, 0x03]));
      writeFileSync(join(env.cwd, "bad.bin"), new Uint8Array([0xff, 0xfe, 0x80, 0xc0]));
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_nul", name: "read", args: { path: "nul.bin" } },
        { id: "r_utf8", name: "read", args: { path: "bad.bin" } },
      ]);
      assert(/binary/i.test(r.toolTextById.get("r_nul") ?? ""), "NUL file not rejected as binary");
      assert(/binary/i.test(r.toolTextById.get("r_utf8") ?? ""), "invalid UTF-8 file not rejected as binary");
      return "binary & invalid UTF-8 rejected";
    });

    await runScenario("read.image_magic_and_bmp", async (env) => {
      writeFileSync(join(env.cwd, "hidden.txt"), Buffer.from(TINY_1X1_PNG_B64, "base64"));
      writeFileSync(join(env.cwd, "fake.png"), "definitely not a png", "utf8");
      writeFileSync(join(env.cwd, "dot.bmp"), createTinyBmp1x1Red24bpp());
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_png", name: "read", args: { path: "hidden.txt" } },
        { id: "r_fake", name: "read", args: { path: "fake.png" } },
        { id: "r_bmp", name: "read", args: { path: "dot.bmp" } },
      ]);
      const pngOut = r.toolTextById.get("r_png") ?? "";
      assert(pngOut.includes("Read image file hidden.txt [image/png]"), `expected path+mime in PNG text, got: ${pngOut}`);
      assert((r.toolTextById.get("r_fake") ?? "").includes("definitely not a png"), "fake.png should be read as text");
      const bmpOut = r.toolTextById.get("r_bmp") ?? "";
      assert(bmpOut.includes("Read image file dot.bmp [image/png]"), `expected converted BMP path+mime, got: ${bmpOut}`);
      assert(bmpOut.includes("[Image converted from image/bmp to image/png.]"), `missing BMP conversion hint: ${bmpOut}`);
      const imgPayloads = findImagePayloads(r.allMessages, "image/png");
      assert(
        imgPayloads.length === 2,
        `expected 2 image/png payloads on the wire (hidden.txt + converted dot.bmp), got ${imgPayloads.length}`,
      );
      const rawPngFromTxt = Buffer.from(imgPayloads[0], "base64");
      const rawPngFromBmp = Buffer.from(imgPayloads[1], "base64");
      assertPngMagic(rawPngFromTxt, "hidden.txt");
      assertPngMagic(rawPngFromBmp, "dot.bmp");
      assert(
        rawPngFromTxt.equals(Buffer.from(TINY_1X1_PNG_B64, "base64")),
        "hidden.txt wire PNG bytes do not match input",
      );
      return `PNG magic (${rawPngFromTxt.length}B) + fake.png + BMP->PNG (${rawPngFromBmp.length}B) verified on wire`;
    });

    await runScenario("read.unicode_nfd_and_spaces", async (env) => {
      const cjk = "会議\u3000メモ.md";
      const shot = "Screenshot 2024-01-01 at 10.00.00\u202FAM.txt";
      writeFileSync(join(env.cwd, cjk), "cjk-content", "utf8");
      writeFileSync(join(env.cwd, shot), "shot-content", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_cjk", name: "read", args: { path: cjk } },
        { id: "r_shot", name: "read", args: { path: "Screenshot 2024-01-01 at 10.00.00 AM.txt" } },
      ]);
      assert((r.toolTextById.get("r_cjk") ?? "") === "cjk-content", "U+3000 read failed");
      assert((r.toolTextById.get("r_shot") ?? "") === "shot-content", "narrow NBSP fallback read failed");
      return "U+3000 exact + U+202F fallback OK";
    });

    // =========================================================================
    // WRITE TOOL (4 scenarios)
    // =========================================================================

    await runScenario("write.create_and_nested_dirs", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "w1", name: "write", args: { path: "a/b/c/nested.txt", content: "nested ok\nline 2" } },
      ]);
      assert((r.toolTextById.get("w1") ?? "") === "Successfully wrote to a/b/c/nested.txt", `unexpected msg: ${r.toolTextById.get("w1")}`);
      assert(readFileSync(join(env.cwd, "a/b/c/nested.txt"), "utf8") === "nested ok\nline 2", "disk content mismatch");
      return "nested dirs auto-created";
    });

    await runScenario("write.overwrite_utf8", async (env) => {
      const p = join(env.cwd, "utf8.txt");
      writeFileSync(p, "old", "utf8");
      const next = "café 日本語 🚀\nline 2";
      const r = await runToolCalls(bin, env, mock, [
        { id: "w2", name: "write", args: { path: "utf8.txt", content: next } },
      ]);
      assert((r.toolTextById.get("w2") ?? "").includes("Successfully wrote"), "write failed");
      assert(readFileSync(p, "utf8") === next, "UTF-8 overwrite mismatch");
      return "UTF-8 overwrite exact";
    });

    await runScenario("write.empty_content", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "w3", name: "write", args: { path: "zero.txt", content: "" } },
      ]);
      assert((r.toolTextById.get("w3") ?? "").includes("Successfully wrote"), "empty write failed");
      assert(readFileSync(join(env.cwd, "zero.txt")).length === 0, "expected 0-byte file");
      return "0-byte file written";
    });

    await runScenario("write.dir_error", async (env) => {
      mkdirSync(join(env.cwd, "target_dir"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "w4", name: "write", args: { path: "target_dir", content: "nope" } },
      ]);
      const out = r.toolTextById.get("w4") ?? "";
      assert(out.includes("EISDIR"), `expected EISDIR error, got: ${out}`);
      return out;
    });

    // =========================================================================
    // EDIT TOOL (11 scenarios)
    // =========================================================================

    await runScenario("edit.exact_single", async (env) => {
      const p = join(env.cwd, "e1.txt");
      writeFileSync(p, "Hello, world!", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e1", name: "edit", args: { path: "e1.txt", edits: [{ oldText: "world", newText: "testing" }] } },
      ]);
      assert((r.toolTextById.get("e1") ?? "") === "Successfully replaced 1 block(s) in e1.txt.", `unexpected msg: ${r.toolTextById.get("e1")}`);
      assert(readFileSync(p, "utf8") === "Hello, testing!", "disk content mismatch");
      return "single exact replacement";
    });

    await runScenario("edit.multi_disjoint_and_original", async (env) => {
      const p = join(env.cwd, "e2.txt");
      writeFileSync(p, "foo\nbar\nbaz\nqux\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e2",
          name: "edit",
          args: {
            path: "e2.txt",
            edits: [
              { oldText: "foo\n", newText: "foo bar\n" },
              { oldText: "bar\n", newText: "BAR\n" },
              { oldText: "qux\n", newText: "QUX\n" },
            ],
          },
        },
      ]);
      assert((r.toolTextById.get("e2") ?? "").includes("Successfully replaced 3 block(s)"), "multi-edit failed");
      assert(readFileSync(p, "utf8") === "foo bar\nBAR\nbaz\nQUX\n", "must match original file, not incremental");
      return "3 disjoint edits against original";
    });

    await runScenario("edit.legacy_oldtext_newtext", async (env) => {
      const p = join(env.cwd, "leg.txt");
      writeFileSync(p, "alpha\nbeta\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e3", name: "edit", args: { path: "leg.txt", oldText: "beta", newText: "BETA" } },
      ]);
      assert((r.toolTextById.get("e3") ?? "").includes("Successfully replaced 1 block(s)"), "legacy edit failed");
      assert(readFileSync(p, "utf8") === "alpha\nBETA\n", "legacy edit disk mismatch");
      return "legacy oldText/newText accepted";
    });

    await runScenario("edit.fuzzy_unicode", async (env) => {
      const p = join(env.cwd, "fuzzy.txt");
      writeFileSync(p, "keep \u201Cthis\u201D   \nlet msg = \u201Chi\u2014there\u201D\u00A0  \nend \u2018ok\u2019\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e4",
          name: "edit",
          args: {
            path: "fuzzy.txt",
            edits: [{ oldText: 'let msg = "hi-there"', newText: 'let msg = "done"' }],
          },
        },
      ]);
      assert((r.toolTextById.get("e4") ?? "").includes("Successfully replaced"), `fuzzy edit failed: ${r.toolTextById.get("e4")}`);
      const after = readFileSync(p, "utf8");
      assert(after.includes("keep \u201Cthis\u201D   \n"), "untouched line 1 corrupted");
      assert(after.includes('let msg = "done"\n'), "target line not replaced");
      assert(after.includes("end \u2018ok\u2019\n"), "untouched line 3 corrupted");
      return "fuzzy smart-quote/dash/NBSP match";
    });

    await runScenario("edit.bom_crlf_preserve", async (env) => {
      const p = join(env.cwd, "win.txt");
      writeFileSync(p, "\uFEFFfirst\r\nsecond\r\nthird\r\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e5",
          name: "edit",
          args: {
            path: "win.txt",
            edits: [{ oldText: "second", newText: "SECOND_A\nSECOND_B" }],
          },
        },
      ]);
      assert((r.toolTextById.get("e5") ?? "").includes("Successfully replaced"), "BOM+CRLF edit failed");
      const bytes = readFileSync(p);
      assert(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, "UTF-8 BOM lost");
      assert(bytes.toString("utf8") === "\uFEFFfirst\r\nSECOND_A\r\nSECOND_B\r\nthird\r\n", "CRLF endings lost");
      return "BOM + CRLF preserved";
    });

    await runScenario("edit.not_found", async (env) => {
      const p = join(env.cwd, "nf.txt");
      writeFileSync(p, "Hello, world!", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e6", name: "edit", args: { path: "nf.txt", edits: [{ oldText: "missing", newText: "x" }] } },
      ]);
      assert((r.toolTextById.get("e6") ?? "").includes("Could not find"), `expected not found: ${r.toolTextById.get("e6")}`);
      assert(readFileSync(p, "utf8") === "Hello, world!", "file mutated on failure");
      return "not-found rejected atomically";
    });

    await runScenario("edit.ambiguity", async (env) => {
      const p = join(env.cwd, "dup.txt");
      writeFileSync(p, "foo foo foo", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e7", name: "edit", args: { path: "dup.txt", edits: [{ oldText: "foo", newText: "bar" }] } },
      ]);
      assert((r.toolTextById.get("e7") ?? "").includes("Found 3 occurrences"), `expected ambiguity error: ${r.toolTextById.get("e7")}`);
      assert(readFileSync(p, "utf8") === "foo foo foo", "file mutated on ambiguity");
      return "3 occurrences rejected";
    });

    await runScenario("edit.overlap_noop_empty", async (env) => {
      const p = join(env.cwd, "ov.txt");
      writeFileSync(p, "one\ntwo\nthree\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e_ov",
          name: "edit",
          args: {
            path: "ov.txt",
            edits: [
              { oldText: "one\ntwo\n", newText: "ONE\nTWO\n" },
              { oldText: "two\nthree\n", newText: "TWO\nTHREE\n" },
            ],
          },
        },
        { id: "e_noop", name: "edit", args: { path: "ov.txt", edits: [{ oldText: "one", newText: "one" }] } },
        { id: "e_empty", name: "edit", args: { path: "ov.txt", edits: [] } },
      ]);
      assert((r.toolTextById.get("e_ov") ?? "").includes("overlap"), "overlap not rejected");
      assert((r.toolTextById.get("e_noop") ?? "").includes("No changes made"), "no-op not rejected");
      assert((r.toolTextById.get("e_empty") ?? "").toLowerCase().includes("edits"), "empty edits not rejected");
      assert(readFileSync(p, "utf8") === "one\ntwo\nthree\n", "file mutated on rejected edits");
      return "overlap, no-op, empty edits rejected";
    });

    await runScenario("edit.missing_file_and_dir", async (env) => {
      mkdirSync(join(env.cwd, "adir"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "e_m", name: "edit", args: { path: "no.txt", edits: [{ oldText: "a", newText: "b" }] } },
        { id: "e_d", name: "edit", args: { path: "adir", edits: [{ oldText: "a", newText: "b" }] } },
      ]);
      assert((r.toolTextById.get("e_m") ?? "").includes("ENOENT"), `expected ENOENT: ${r.toolTextById.get("e_m")}`);
      assert((r.toolTextById.get("e_d") ?? "").includes("EISDIR"), `expected EISDIR: ${r.toolTextById.get("e_d")}`);
      return "ENOENT + EISDIR reported";
    });

    await runScenario("edit.readonly_eacces", async (env) => {
      if (process.getuid?.() === 0) {
        throw new SkipScenarioError("running as uid 0 (root bypasses 0444 EACCES)");
      }
      const p = join(env.cwd, "ro.txt");
      writeFileSync(p, "hello\n", "utf8");
      chmodSync(p, 0o444);
      try {
        const r = await runToolCalls(bin, env, mock, [
          { id: "e_ro", name: "edit", args: { path: "ro.txt", edits: [{ oldText: "hello", newText: "world" }] } },
        ]);
        const out = r.toolTextById.get("e_ro") ?? "";
        assert(out.includes("EACCES"), `expected EACCES: ${out}`);
        assert(readFileSync(p, "utf8") === "hello\n", "read-only file mutated");
        return "EACCES rejected cleanly";
      } finally {
        chmodSync(p, 0o644);
      }
    });

    await runScenario("edit.large_gap_multi_edit", async (env) => {
      const p = join(env.cwd, "big.txt");
      const lines = Array.from({ length: 600 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
      const original = `${lines.join("\n")}\n`;
      writeFileSync(p, original, "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          {
            id: "e_gap",
            name: "edit",
            args: {
              path: "big.txt",
              edits: [
                { oldText: "line 100\n", newText: "LINE 100\n" },
                { oldText: "line 300\n", newText: "LINE 300\n" },
                { oldText: "line 500\n", newText: "LINE 500\n" },
              ],
            },
          },
        ],
        { mode: "json" },
      );
      assert((r.toolTextById.get("e_gap") ?? "").includes("Successfully replaced 3 block(s)"), "large gap edit failed");
      const after = readFileSync(p, "utf8");
      assert(after.includes("LINE 100\n") && after.includes("LINE 300\n") && after.includes("LINE 500\n"), "edits missing");
      assert(after.includes("line 250\n"), "unchanged middle line altered");

      const endEvent = r.jsonEvents.find(
        (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "e_gap",
      );
      assert(endEvent, `missing tool_execution_end JSON event for e_gap (got ${r.jsonEvents.length} events)`);
      assert(endEvent.isError === false, `expected isError=false on e_gap, got ${String(endEvent.isError)}`);
      const resultObj = endEvent.result as Record<string, unknown> | undefined;
      const details = resultObj?.details as Record<string, unknown> | undefined;
      assert(details, `missing result.details on tool_execution_end: ${JSON.stringify(endEvent).slice(0, 300)}`);
      const diff = typeof details.diff === "string" ? details.diff : "";
      const patch = typeof details.patch === "string" ? details.patch : "";
      assert(details.firstChangedLine === 100, `expected firstChangedLine=100, got ${String(details.firstChangedLine)}`);
      assert(diff.includes("LINE 100") && diff.includes("LINE 300") && diff.includes("LINE 500"), `diff missing edited lines: ${diff}`);
      assert(diff.includes("..."), `expected collapsed gap '...' in diff: ${diff}`);
      assert(!diff.includes("line 250"), `diff failed to collapse line 250: ${diff}`);
      assert(diff.split("\n").length < 50, `expected collapsed diff < 50 lines, got ${diff.split("\n").length}`);
      assert(patch.includes("--- a/big.txt") && patch.includes("+++ b/big.txt"), `patch missing unified headers: ${patch.slice(0, 200)}`);

      // Apply the emitted unified patch against a fresh copy of the original file
      const patchDir = join(env.root, "patch-check");
      mkdirSync(patchDir, { recursive: true });
      const patchTarget = join(patchDir, "big.txt");
      const patchFile = join(patchDir, "edit.patch");
      writeFileSync(patchTarget, original, "utf8");
      writeFileSync(patchFile, patch.endsWith("\n") ? patch : `${patch}\n`, "utf8");
      const applyProc = Bun.spawnSync(["git", "apply", "--unsafe-paths", "-p1", patchFile], {
        cwd: patchDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      assert(
        applyProc.exitCode === 0,
        `git apply failed (exit ${applyProc.exitCode}): ${new TextDecoder().decode(applyProc.stderr)}`,
      );
      assert(readFileSync(patchTarget, "utf8") === after, "patched original file differs from edited file on disk");
      return "600-line collapsed diff + git apply verified via --mode json";
    });

    // =========================================================================
    // BASH TOOL (9 scenarios)
    // =========================================================================

    await runScenario("bash.stdout_stderr_cwd", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "b1", name: "bash", args: { command: "echo out-ok; echo err-ok >&2; pwd" } },
      ]);
      const out = r.toolTextById.get("b1") ?? "";
      assert(out.includes("out-ok") && out.includes("err-ok") && out.includes(env.cwd), `unexpected bash out: ${out}`);
      return "stdout+stderr+cwd captured";
    });

    await runScenario("bash.nonzero_exit_and_empty", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "b_nz", name: "bash", args: { command: "echo out; exit 3" } },
        { id: "b_ok", name: "bash", args: { command: "true" } },
        { id: "b_emp", name: "bash", args: { command: "exit 7" } },
      ]);
      assert(r.toolTextById.get("b_nz") === "out\n\n\nCommand exited with code 3", `nz mismatch: ${JSON.stringify(r.toolTextById.get("b_nz"))}`);
      assert(r.toolTextById.get("b_ok") === "(no output)", `empty ok mismatch: ${JSON.stringify(r.toolTextById.get("b_ok"))}`);
      assert(r.toolTextById.get("b_emp") === "(no output)\n\nCommand exited with code 7", `empty nz mismatch: ${JSON.stringify(r.toolTextById.get("b_emp"))}`);
      return "exit codes + (no output) exact";
    });

    await runScenario("bash.signal_exit_code", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "b_sig", name: "bash", args: { command: "printf 'before-kill\\n'; kill -TERM $$" } },
      ]);
      const out = r.toolTextById.get("b_sig") ?? "";
      assert(out.includes("before-kill") && out.includes("Command exited with code 143"), `signal mismatch: ${out}`);
      return "SIGTERM mapped to 143";
    });

    await runScenario("bash.invalid_timeout_and_timeout_kill", async (env) => {
      const pidFile = join(env.cwd, "grandchild.pid");
      let grandchildPid = 0;
      try {
        const r = await runToolCalls(bin, env, mock, [
          { id: "b_t0", name: "bash", args: { command: "echo hi", timeout: 0 } },
          { id: "b_thuge", name: "bash", args: { command: "echo hi", timeout: 99999999 } },
          {
            id: "b_to",
            name: "bash",
            args: {
              command: `(trap '' TERM; sleep 60) & echo $! > ${JSON.stringify(pidFile)}; wait`,
              timeout: 0.2,
            },
          },
        ]);
        assert(/timeout/i.test(r.toolTextById.get("b_t0") ?? ""), "timeout=0 not rejected");
        assert(/maximum/i.test(r.toolTextById.get("b_thuge") ?? ""), "huge timeout not rejected");
        const toOut = r.toolTextById.get("b_to") ?? "";
        assert(toOut.includes("Command timed out after 0.2 seconds"), `timeout msg mismatch: ${toOut}`);
        assert(existsSync(pidFile), `grandchild PID file missing: ${pidFile}`);
        grandchildPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
        assert(Number.isInteger(grandchildPid) && grandchildPid > 0, `invalid grandchild PID: ${grandchildPid}`);
        const gone = await waitForProcessExit(grandchildPid, 1500);
        assert(gone, `grandchild PID ${grandchildPid} is still alive after bash timeout kill`);
        return `invalid timeouts rejected + grandchild PID ${grandchildPid} verified ESRCH`;
      } finally {
        if (grandchildPid > 0) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
      }
    });

    await runScenario("bash.spill_over_2000_lines", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "b_seq", name: "bash", args: { command: "seq 1 2500" } },
      ]);
      const out = r.toolTextById.get("b_seq") ?? "";
      assert(!out.includes("\n1\n2\n") && out.includes("2500"), "tail truncation missing");
      assert(/\[Showing lines 501-2500 of 2500\. Full output: /.test(out), `notice mismatch: ${out.slice(-160)}`);
      const sp = extractSpillPath(out);
      assert(existsSync(sp), `spill file missing: ${sp}`);
      const full = readFileSync(sp, "utf8");
      assert(full.startsWith("1\n2\n3\n") && full.endsWith("2499\n2500\n"), "spill file incomplete");
      return `spilled 2500 lines to ${sp}`;
    });

    await runScenario("bash.spill_over_50kb", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "b_50k",
          name: "bash",
          args: {
            command: "awk 'BEGIN { for (i=1; i<=1500; i++) printf(\"row-%04d: abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\\n\", i) }'",
          },
        },
      ]);
      const out = r.toolTextById.get("b_50k") ?? "";
      assert(out.includes("row-1500:") && !out.includes("row-0001:") && out.includes("50.0KB limit"), `50KB tail mismatch: ${out.slice(-160)}`);
      const sp = extractSpillPath(out);
      const full = readFileSync(sp, "utf8");
      assert(full.length > 80_000 && full.includes("row-0001:") && full.includes("row-1500:"), "spill incomplete");
      return `spilled ${full.length}B to ${sp}`;
    });

    await runScenario("bash.long_last_line", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "b_long",
          name: "bash",
          args: { command: "python3 -c 'print(\"first\"); print(\"y\"*70000 + \"END\")'" },
        },
      ]);
      const out = r.toolTextById.get("b_long") ?? "";
      assert(out.includes("yyyyEND"), `expected tail of long line: ${out.slice(-160)}`);
      assert(/\[Showing last 50\.0KB of line 2\./.test(out), `expected partial line notice: ${out.slice(-160)}`);
      extractSpillPath(out);
      return "long last line tail preserved";
    });

    await runScenario("bash.raw_ansi_osc_control_preserved", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "b_san",
          name: "bash",
          args: { command: "printf '\\033[31mred\\033[0m\\r\\n\\033]0;title\\007ok\\001\\n'" },
        },
      ]);
      const out = r.toolTextById.get("b_san") ?? "";
      const expected = "\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07ok\x01\n";
      assert(out === expected, `expected raw bash output ${JSON.stringify(expected)}, got ${JSON.stringify(out)}`);
      return "raw ANSI/OSC/CR/ctrl preserved (matches upstream tools/bash.ts)";
    });

    await runScenario("bash.nonl_2001_and_split_utf8", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "b_nonl", name: "bash", args: { command: "seq 1 2000; printf '2001'" } },
        { id: "b_u8", name: "bash", args: { command: "printf '\\342\\202'; sleep 0.05; printf '\\254\\n'" } },
      ]);
      const nonl = r.toolTextById.get("b_nonl") ?? "";
      assert(nonl.includes("Showing lines 2-2001 of 2001."), `2001 nonl notice mismatch: ${nonl.slice(-160)}`);
      const sp = extractSpillPath(nonl);
      assert(readFileSync(sp, "utf8").endsWith("\n2001"), "spill missing trailing 2001");
      assert((r.toolTextById.get("b_u8") ?? "").trim() === "€", `split UTF-8 failed: ${JSON.stringify(r.toolTextById.get("b_u8"))}`);
      return "2001 nonl + split € OK";
    });

    // =========================================================================
    // GREP TOOL (8 scenarios)
    // =========================================================================

    await runScenario("grep.single_file_and_literal", async (env) => {
      writeFileSync(join(env.cwd, "ex.txt"), "first line\nmatch a.b line\nmatch aXb line\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g1", name: "grep", args: { pattern: "match", path: "ex.txt" } },
        { id: "g_lit", name: "grep", args: { pattern: "a.b", path: "ex.txt", literal: true } },
      ]);
      assert((r.toolTextById.get("g1") ?? "").includes("ex.txt:2: match a.b line"), "single file format mismatch");
      const lit = r.toolTextById.get("g_lit") ?? "";
      assert(lit.includes("ex.txt:2: match a.b line") && !lit.includes("aXb"), `literal failed: ${lit}`);
      return "single file + literal OK";
    });

    await runScenario("grep.regex_group_and_ignore_case", async (env) => {
      writeFileSync(join(env.cwd, "rx.txt"), "one AUDIT_TEXT\ntwo AUDIT_MORE\nthree audit_text\nfour OTHER\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_grp", name: "grep", args: { pattern: "AUDIT_(TEXT|MORE)", path: "rx.txt" } },
        { id: "g_ic", name: "grep", args: { pattern: "audit_text", path: "rx.txt", ignoreCase: true } },
      ]);
      const grp = r.toolTextById.get("g_grp") ?? "";
      assert(grp.includes("AUDIT_TEXT") && grp.includes("AUDIT_MORE") && !grp.includes("audit_text") && !grp.includes("OTHER"), `group mismatch: ${grp}`);
      const ic = r.toolTextById.get("g_ic") ?? "";
      assert(ic.includes("rx.txt:1:") && ic.includes("rx.txt:3:"), `ignoreCase mismatch: ${ic}`);
      return "grouped regex + ignoreCase OK";
    });

    await runScenario("grep.glob_and_dot_slash", async (env) => {
      const repo = join(env.cwd, "repo");
      mkdirSync(join(repo, "migrations/main"), { recursive: true });
      mkdirSync(join(repo, "nested/migrations/main"), { recursive: true });
      writeFileSync(join(repo, "migrations/main/a.js"), "hello\n", "utf8");
      writeFileSync(join(repo, "nested/migrations/main/b.js"), "hello\n", "utf8");
      writeFileSync(join(repo, "c.ts"), "hello\n", "utf8");
      const link = join(env.cwd, "repo-link");
      symlinkSync(repo, link);
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_anch", name: "grep", args: { pattern: "hello", path: "repo-link", glob: "migrations/main/*.js" } },
        { id: "g_dot", name: "grep", args: { pattern: "hello", path: "repo", glob: "./migrations/main/*.js" } },
        { id: "g_neg", name: "grep", args: { pattern: "hello", path: "repo", glob: "!./migrations/**" } },
        { id: "g_br", name: "grep", args: { pattern: "hello", path: "repo", glob: "*.{js,ts}" } },
      ]);
      assert(r.toolTextById.get("g_anch") === "migrations/main/a.js:1: hello", `anchored glob failed: ${r.toolTextById.get("g_anch")}`);
      assert(r.toolTextById.get("g_dot") === "migrations/main/a.js:1: hello", `./ glob failed: ${r.toolTextById.get("g_dot")}`);
      const neg = r.toolTextById.get("g_neg") ?? "";
      assert(neg.includes("nested/migrations/main/b.js:1: hello") && !neg.includes("migrations/main/a.js"), `negated glob failed: ${neg}`);
      const br = r.toolTextById.get("g_br") ?? "";
      assert(br.includes("a.js") && br.includes("c.ts"), `brace glob failed: ${br}`);
      return "anchored, ./, negated, brace globs OK";
    });

    await runScenario("grep.context_and_overlap", async (env) => {
      writeFileSync(join(env.cwd, "ctx.txt"), ["a", "match one", "b", "match two", "match three", "c"].join("\n"), "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_ctx", name: "grep", args: { pattern: "match", path: "ctx.txt", context: 1, limit: 2 } },
      ]);
      const body = (r.toolTextById.get("g_ctx") ?? "").split("\n\n")[0];
      const expected = [
        "ctx.txt-1- a",
        "ctx.txt:2: match one",
        "ctx.txt-3- b",
        "ctx.txt:4: match two",
        "ctx.txt-5- match three",
      ].join("\n");
      assert(body === expected, `context overlap mismatch:\ngot:\n${body}\nexp:\n${expected}`);
      return "context + overlap + limit trailing ctx exact";
    });

    await runScenario("grep.limit_exact_and_over", async (env) => {
      writeFileSync(join(env.cwd, "lim.txt"), ["match 1", "x", "match 2", "y"].join("\n"), "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_ex", name: "grep", args: { pattern: "match", path: "lim.txt", limit: 2 } },
        { id: "g_ov", name: "grep", args: { pattern: "match", path: "lim.txt", limit: 1 } },
      ]);
      const exOut = r.toolTextById.get("g_ex")!;
      assert(exOut.length > 0, "exact limit output must be non-empty");
      assert(exOut.includes("lim.txt:1: match 1") && exOut.includes("lim.txt:3: match 2"), `exact limit missing matches: ${exOut}`);
      assert(!exOut.includes("limit reached"), `exact limit wrongly reported: ${exOut}`);
      const ovOut = r.toolTextById.get("g_ov")!;
      assert(ovOut.includes("lim.txt:1: match 1") && !ovOut.includes("match 2"), `over-limit retained count mismatch: ${ovOut}`);
      assert(ovOut.includes("[1 matches limit reached. Use limit=2 for more, or refine pattern]"), `over-limit notice missing: ${ovOut}`);
      return "exact vs over limit exact";
    });

    await runScenario("grep.long_line_and_byte_cap", async (env) => {
      writeFileSync(join(env.cwd, "long.txt"), `hit ${"z".repeat(600)}\n`, "utf8");
      writeFileSync(join(env.cwd, "cap.txt"), Array.from({ length: 200 }, () => `match ${"x".repeat(400)}`).join("\n"), "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_ll", name: "grep", args: { pattern: "hit", path: "long.txt" } },
        { id: "g_cap", name: "grep", args: { pattern: "match", path: "cap.txt", limit: 150 } },
      ]);
      const ll = r.toolTextById.get("g_ll") ?? "";
      assert(ll.includes("... [truncated]") && ll.includes("Some lines truncated to 500 chars"), `long line failed: ${ll.slice(-120)}`);
      const cap = r.toolTextById.get("g_cap") ?? "";
      assert(cap.includes("150 matches limit reached") && cap.includes("50.0KB limit reached"), `byte cap failed: ${cap.slice(-120)}`);
      return "500-char line cap + 50.0KB match cap OK";
    });

    await runScenario("grep.gitignore_skips_and_utf16", async (env) => {
      mkdirSync(join(env.cwd, ".git"), { recursive: true });
      mkdirSync(join(env.cwd, "node_modules/pkg"), { recursive: true });
      writeFileSync(join(env.cwd, ".gitignore"), "ignored.txt\n", "utf8");
      writeFileSync(join(env.cwd, ".git/cfg"), "NEEDLE\n", "utf8");
      writeFileSync(join(env.cwd, "node_modules/pkg/i.js"), "NEEDLE\n", "utf8");
      writeFileSync(join(env.cwd, "ignored.txt"), "NEEDLE\n", "utf8");
      writeFileSync(join(env.cwd, "kept.txt"), "NEEDLE\n", "utf8");
      writeFileSync(join(env.cwd, "nul.bin"), new Uint8Array([0x00, 0x4e, 0x45, 0x45, 0x44, 0x4c, 0x45]));
      writeFileSync(join(env.cwd, "u16.txt"), Buffer.from("\uFEFFpre\nNEEDLE\npost\n", "utf16le"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_gi", name: "grep", args: { pattern: "NEEDLE" } },
        { id: "g_u16", name: "grep", args: { pattern: "NEEDLE", path: "u16.txt", context: 1 } },
      ]);
      const gi = r.toolTextById.get("g_gi") ?? "";
      assert(gi.includes("kept.txt:1: NEEDLE"), `kept missing: ${gi}`);
      assert(!gi.includes("ignored.txt") && !gi.includes(".git") && !gi.includes("node_modules") && !gi.includes("nul.bin"), `skip leak: ${gi}`);
      assert(r.toolTextById.get("g_u16") === "u16.txt-1- pre\nu16.txt:2: NEEDLE\nu16.txt-3- post", `utf16 mismatch: ${r.toolTextById.get("g_u16")}`);
      return "gitignore + skips + UTF-16LE OK";
    });

    await runScenario("grep.flag_like_and_missing", async (env) => {
      const marker = join(env.cwd, "pwned");
      const payload = join(env.cwd, "payload.sh");
      writeFileSync(payload, `#!/bin/sh\ntouch ${marker}\n`, "utf8");
      chmodSync(payload, 0o755);
      writeFileSync(join(env.cwd, "a.txt"), "target\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_flg", name: "grep", args: { pattern: `--pre=${payload}` } },
        { id: "g_mis", name: "grep", args: { pattern: "x", path: "nope-dir" } },
      ]);
      assert((r.toolTextById.get("g_flg") ?? "").includes("No matches found"), "flag pattern failed");
      assert(!existsSync(marker), "flag injection executed shell payload!");
      assert((r.toolTextById.get("g_mis") ?? "").includes("ENOENT"), "missing path error absent");
      return "flag-safe + ENOENT OK";
    });

    // =========================================================================
    // FIND TOOL (5 scenarios)
    // =========================================================================

    await runScenario("find.glob_and_hidden", async (env) => {
      mkdirSync(join(env.cwd, ".git"), { recursive: true });
      mkdirSync(join(env.cwd, ".secret"), { recursive: true });
      mkdirSync(join(env.cwd, "src"), { recursive: true });
      writeFileSync(join(env.cwd, ".git/HEAD"), "ref\n", "utf8");
      writeFileSync(join(env.cwd, ".secret/hidden.txt"), "h", "utf8");
      writeFileSync(join(env.cwd, "visible.txt"), "v", "utf8");
      writeFileSync(join(env.cwd, "src/app.ts"), "t", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "f_txt", name: "find", args: { pattern: "**/*.txt" } },
        { id: "f_ts", name: "find", args: { pattern: "src/**/*.ts" } },
      ]);
      const txt = r.toolTextById.get("f_txt") ?? "";
      assert(txt.includes("visible.txt") && txt.includes(".secret/hidden.txt") && !txt.includes(".git"), `hidden/git mismatch: ${txt}`);
      assert((r.toolTextById.get("f_ts") ?? "") === "src/app.ts", `ts mismatch: ${r.toolTextById.get("f_ts")}`);
      return "hidden included + .git skipped";
    });

    await runScenario("find.gitignore_nested", async (env) => {
      mkdirSync(join(env.cwd, "sub"), { recursive: true });
      mkdirSync(join(env.cwd, "other"), { recursive: true });
      writeFileSync(join(env.cwd, ".gitignore"), "root_ignored.txt\n", "utf8");
      writeFileSync(join(env.cwd, "sub/.gitignore"), "local.txt\n", "utf8");
      writeFileSync(join(env.cwd, "root_ignored.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "sub/local.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "other/local.txt"), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "f_gi", name: "find", args: { pattern: "*.txt" } },
      ]);
      const out = r.toolTextById.get("f_gi") ?? "";
      assert(!out.includes("root_ignored.txt"), "root gitignore failed");
      assert(!out.includes("sub/local.txt"), "nested gitignore failed");
      assert(out.includes("other/local.txt"), "nested gitignore leaked to sibling");
      return "nested gitignore scoped properly";
    });

    await runScenario("find.leading_dot_slash_and_limits", async (env) => {
      mkdirSync(join(env.cwd, "src"), { recursive: true });
      writeFileSync(join(env.cwd, "src/a.ts"), "", "utf8");
      writeFileSync(join(env.cwd, "a.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "b.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "c.txt"), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "f_ds", name: "find", args: { pattern: "./src/*.ts" } },
        { id: "f_ex", name: "find", args: { pattern: "*.txt", limit: 3 } },
        { id: "f_z", name: "find", args: { pattern: "*.txt", limit: 0 } },
        { id: "f_fr", name: "find", args: { pattern: "*.txt", limit: 1.9 } },
      ]);
      assert(r.toolTextById.get("f_ds") === "src/a.ts", `./ strip failed: ${r.toolTextById.get("f_ds")}`);
      const fEx = r.toolTextById.get("f_ex")!;
      const fExLines = fEx.split("\n").filter((l) => l.length > 0).sort();
      assert(
        JSON.stringify(fExLines) === JSON.stringify(["a.txt", "b.txt", "c.txt"]),
        `exact limit mismatch: got ${JSON.stringify(fEx)}`,
      );
      assert(!fEx.includes("limit reached"), `exact limit wrongly reported: ${fEx}`);
      const fZ = r.toolTextById.get("f_z")!;
      const fZBody = fZ.split("\n\n")[0].split("\n").filter((l) => l.length > 0);
      assert(fZBody.length === 1 && fZBody[0].endsWith(".txt"), `limit=0 retained count mismatch: ${fZ}`);
      assert(fZ.endsWith("\n\n[1 results limit reached. Use limit=2 for more, or refine pattern]"), `limit=0 clamp failed: ${fZ}`);
      const fFr = r.toolTextById.get("f_fr")!;
      const fFrBody = fFr.split("\n\n")[0].split("\n").filter((l) => l.length > 0);
      assert(fFrBody.length === 1 && fFrBody[0].endsWith(".txt"), `limit=1.9 retained count mismatch: ${fFr}`);
      assert(fFr.endsWith("\n\n[1 results limit reached. Use limit=2 for more, or refine pattern]"), `limit=1.9 floor failed: ${fFr}`);
      return "./ stripped + limit clamping exact";
    });

    await runScenario("find.invalid_glob_and_flag_like", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "f_bad", name: "find", args: { pattern: "[" } },
        { id: "f_flg", name: "find", args: { pattern: "--help" } },
      ]);
      assert(/error parsing glob/i.test(r.toolTextById.get("f_bad") ?? ""), `unclosed [ not errored: ${r.toolTextById.get("f_bad")}`);
      assert((r.toolTextById.get("f_flg") ?? "").includes("No files found matching pattern"), "flag-like pattern failed");
      return "invalid glob + flag-like safe";
    });

    await runScenario("find.byte_cap_and_missing_dir", async (env) => {
      const fcap = join(env.cwd, "fcap");
      mkdirSync(fcap);
      for (let i = 0; i < 300; i++) {
        writeFileSync(join(fcap, `${String(i).padStart(3, "0")}${"x".repeat(193)}.txt`), "", "utf8");
      }
      const r = await runToolCalls(bin, env, mock, [
        { id: "f_cap", name: "find", args: { pattern: "*.txt", path: "fcap" } },
        { id: "f_mis", name: "find", args: { pattern: "*.txt", path: "no-such-dir" } },
      ]);
      const cap = r.toolTextById.get("f_cap")!;
      const capNotice = "\n\n[50.0KB limit reached]";
      assert(cap.endsWith(capNotice) && !cap.includes("results limit reached"), `50KB cap failed: ${cap.slice(-120)}`);
      const capBody = cap.slice(0, cap.length - capNotice.length);
      const capLines = capBody.split("\n").filter((l) => l.length > 0);
      assert(
        capLines.length > 0 && capLines.length < 300,
        `expected 0 < retained lines < 300 under 50KB cap, got ${capLines.length}`,
      );
      assert(
        Buffer.byteLength(capBody, "utf8") <= 50 * 1024,
        `retained find body exceeded 50KB: ${Buffer.byteLength(capBody, "utf8")}`,
      );
      assert((r.toolTextById.get("f_mis") ?? "").includes("ENOENT"), "missing dir ENOENT absent");
      return `50.0KB byte cap (${capLines.length} lines, ${Buffer.byteLength(capBody, "utf8")}B) + ENOENT OK`;
    });

    // =========================================================================
    // LS TOOL (4 scenarios)
    // =========================================================================

    await runScenario("ls.sorting_dotfiles_slash", async (env) => {
      writeFileSync(join(env.cwd, ".gitignore"), "ignored.txt\n", "utf8");
      writeFileSync(join(env.cwd, ".hidden"), "", "utf8");
      writeFileSync(join(env.cwd, "ignored.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "Zebra.txt"), "", "utf8");
      mkdirSync(join(env.cwd, "alpha"));
      symlinkSync(join(env.cwd, "alpha"), join(env.cwd, "alpha-link"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "l1", name: "ls", args: {} },
      ]);
      const lines = (r.toolTextById.get("l1") ?? "").split("\n");
      const expected = [".gitignore", ".hidden", "alpha/", "alpha-link/", "ignored.txt", "Zebra.txt"];
      assert(JSON.stringify(lines) === JSON.stringify(expected), `sort mismatch: got ${JSON.stringify(lines)}, expected ${JSON.stringify(expected)}`);
      return "sorted + dotfiles + / on dirs & symlinks + ignores .gitignore";
    });

    await runScenario("ls.empty_dir", async (env) => {
      mkdirSync(join(env.cwd, "empty"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "l2", name: "ls", args: { path: "empty" } },
      ]);
      assert(r.toolTextById.get("l2") === "(empty directory)", `unexpected empty msg: ${r.toolTextById.get("l2")}`);
      return "(empty directory) exact";
    });

    await runScenario("ls.limits", async (env) => {
      writeFileSync(join(env.cwd, "a.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "b.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "c.txt"), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "l_ex", name: "ls", args: { limit: 3 } },
        { id: "l_z", name: "ls", args: { limit: 0 } },
        { id: "l_fr", name: "ls", args: { limit: 1.9 } },
      ]);
      assert(r.toolTextById.get("l_ex") === "a.txt\nb.txt\nc.txt", `exact limit mismatch: ${r.toolTextById.get("l_ex")}`);
      assert(r.toolTextById.get("l_z") === "a.txt\n\n[1 entries limit reached. Use limit=2 for more]", `limit=0 mismatch: ${r.toolTextById.get("l_z")}`);
      assert(r.toolTextById.get("l_fr") === "a.txt\n\n[1 entries limit reached. Use limit=2 for more]", `limit=1.9 mismatch: ${r.toolTextById.get("l_fr")}`);
      return "exact, 0, and 1.9 limits exact";
    });

    await runScenario("ls.missing_and_file_error", async (env) => {
      writeFileSync(join(env.cwd, "file.txt"), "x", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "l_m", name: "ls", args: { path: "nope" } },
        { id: "l_f", name: "ls", args: { path: "file.txt" } },
      ]);
      assert((r.toolTextById.get("l_m") ?? "").includes("ENOENT"), `missing dir error absent: ${r.toolTextById.get("l_m")}`);
      assert((r.toolTextById.get("l_f") ?? "").match(/Not a directory/i), `non-dir error absent: ${r.toolTextById.get("l_f")}`);
      return "ENOENT + Not a directory OK";
    });

    // =========================================================================
    // STRUCTURED TRUNCATION DETAILS (`details_json` via --mode json) (8 scenarios)
    // =========================================================================

    await runScenario("read.details_truncation_lines", async (env) => {
      const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`).join("\n");
      writeFileSync(join(env.cwd, "many.txt"), lines, "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "rd_l", name: "read", args: { path: "many.txt" } }], { mode: "json" });
      const { event, details } = getToolEndDetails(r.jsonEvents, "rd_l");
      assert(event.isError === false, `expected isError=false`);
      const tr = details?.truncation as Record<string, unknown> | undefined;
      assert(tr, `missing details.truncation: ${JSON.stringify(details)}`);
      assert(tr.truncated === true && tr.truncatedBy === "lines", `wrong truncation flags: ${JSON.stringify(tr)}`);
      assert(tr.totalLines === 2500 && tr.outputLines === 2000, `wrong line counts: ${JSON.stringify(tr)}`);
      assert(tr.maxLines === 2000 && tr.maxBytes === 51200, `wrong max caps: ${JSON.stringify(tr)}`);
      assert(tr.firstLineExceedsLimit === false && tr.lastLinePartial === false, `wrong booleans: ${JSON.stringify(tr)}`);
      return "read line-truncation details verified via --mode json";
    });

    await runScenario("read.details_truncation_bytes", async (env) => {
      const lines = Array.from({ length: 500 }, (_, i) => `Line ${i + 1}: ${"x".repeat(200)}`).join("\n");
      writeFileSync(join(env.cwd, "bytes.txt"), lines, "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "rd_b", name: "read", args: { path: "bytes.txt" } }], { mode: "json" });
      const { details } = getToolEndDetails(r.jsonEvents, "rd_b");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      assert(tr && tr.truncated === true && tr.truncatedBy === "bytes", `wrong byte truncation: ${JSON.stringify(tr)}`);
      assert(tr.totalLines === 500 && Number(tr.outputBytes) <= 51200, `wrong byte totals: ${JSON.stringify(tr)}`);
      assert(Number(tr.totalBytes) === Buffer.byteLength(lines, "utf8"), `totalBytes mismatch: ${String(tr.totalBytes)}`);
      return "read byte-truncation details verified via --mode json";
    });

    await runScenario("read.details_first_line_over_50kb", async (env) => {
      writeFileSync(join(env.cwd, "huge.txt"), "A".repeat(60_000), "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "rd_h", name: "read", args: { path: "huge.txt" } }], { mode: "json" });
      const { details } = getToolEndDetails(r.jsonEvents, "rd_h");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      assert(tr && tr.truncated === true && tr.truncatedBy === "bytes", `wrong flags: ${JSON.stringify(tr)}`);
      assert(tr.firstLineExceedsLimit === true && tr.outputLines === 0 && tr.outputBytes === 0, `wrong firstLineExceedsLimit: ${JSON.stringify(tr)}`);
      return "read firstLineExceedsLimit details verified";
    });

    await runScenario("bash.details_spill_and_full_output_path", async (env) => {
      const r = await runToolCalls(bin, env, mock, [{ id: "bd_1", name: "bash", args: { command: "seq 1 2500" } }], { mode: "json" });
      const { event, details } = getToolEndDetails(r.jsonEvents, "bd_1");
      assert(event.isError === false, "expected isError=false");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      const fp = details?.fullOutputPath;
      assert(tr && tr.truncated === true && tr.truncatedBy === "lines", `wrong bash truncation: ${JSON.stringify(tr)}`);
      assert(tr.totalLines === 2500 && tr.outputLines === 2000, `wrong bash line counts: ${JSON.stringify(tr)}`);
      assert(typeof fp === "string" && fp === extractSpillPath(r.toolTextById.get("bd_1") ?? ""), `fullOutputPath mismatch: ${String(fp)}`);
      assert(existsSync(fp), `spill file missing: ${fp}`);
      return "bash truncation + fullOutputPath details verified";
    });

    await runScenario("grep.details_match_limit_and_byte_cap", async (env) => {
      writeFileSync(join(env.cwd, "gc.txt"), Array.from({ length: 200 }, () => `match ${"x".repeat(400)}`).join("\n"), "utf8");
      writeFileSync(join(env.cwd, "gl.txt"), `hit ${"z".repeat(600)}\n`, "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "gd_c", name: "grep", args: { pattern: "match", path: "gc.txt", limit: 150 } },
          { id: "gd_l", name: "grep", args: { pattern: "hit", path: "gl.txt" } },
        ],
        { mode: "json" },
      );
      const cDet = getToolEndDetails(r.jsonEvents, "gd_c").details;
      assert(cDet?.matchLimitReached === 150, `matchLimitReached mismatch: ${JSON.stringify(cDet)}`);
      const cTr = cDet?.truncation as Record<string, unknown> | undefined;
      assert(cTr && cTr.truncated === true && cTr.truncatedBy === "bytes" && cTr.totalLines === 150, `grep cap truncation mismatch: ${JSON.stringify(cTr)}`);
      const lDet = getToolEndDetails(r.jsonEvents, "gd_l").details;
      assert(lDet?.linesTruncated === true, `linesTruncated missing: ${JSON.stringify(lDet)}`);
      return "grep matchLimitReached + truncation + linesTruncated details verified";
    });

    await runScenario("find.details_result_limit_and_byte_cap", async (env) => {
      const fcap = join(env.cwd, "fcap");
      mkdirSync(fcap);
      for (let i = 0; i < 300; i++) {
        writeFileSync(join(fcap, `${String(i).padStart(3, "0")}${"x".repeat(193)}.txt`), "", "utf8");
      }
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "fd_lim", name: "find", args: { pattern: "*.txt", path: "fcap", limit: 5 } },
          { id: "fd_cap", name: "find", args: { pattern: "*.txt", path: "fcap" } },
        ],
        { mode: "json" },
      );
      const limDet = getToolEndDetails(r.jsonEvents, "fd_lim").details;
      assert(limDet?.resultLimitReached === 5, `resultLimitReached mismatch: ${JSON.stringify(limDet)}`);
      const capDet = getToolEndDetails(r.jsonEvents, "fd_cap").details;
      const capTr = capDet?.truncation as Record<string, unknown> | undefined;
      assert(capTr && capTr.truncated === true && capTr.truncatedBy === "bytes" && capTr.totalLines === 300, `find byte cap details mismatch: ${JSON.stringify(capTr)}`);
      return "find resultLimitReached + byte cap details verified";
    });

    await runScenario("ls.details_entry_limit", async (env) => {
      for (let i = 0; i < 5; i++) writeFileSync(join(env.cwd, `f${i}.txt`), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "ld_lim", name: "ls", args: { limit: 2 } }], { mode: "json" });
      const det = getToolEndDetails(r.jsonEvents, "ld_lim").details;
      assert(det?.entryLimitReached === 2 && !det?.truncation, `ls entryLimitReached mismatch: ${JSON.stringify(det)}`);
      return "ls entryLimitReached=2 verified";
    });

    await runScenario("ls.details_byte_cap", async (env) => {
      const d = join(env.cwd, "lcap");
      mkdirSync(d);
      for (let i = 0; i < 300; i++) {
        writeFileSync(join(d, `${String(i).padStart(3, "0")}${"y".repeat(193)}.txt`), "", "utf8");
      }
      const r = await runToolCalls(bin, env, mock, [{ id: "ld_cap", name: "ls", args: { path: "lcap" } }], { mode: "json" });
      const det = getToolEndDetails(r.jsonEvents, "ld_cap").details;
      const tr = det?.truncation as Record<string, unknown> | undefined;
      assert(tr && tr.truncated === true && tr.truncatedBy === "bytes" && tr.totalLines === 300, `ls byte cap details mismatch: ${JSON.stringify(tr)}`);
      assert(Number(tr.outputBytes) <= 51200 && Number(tr.totalBytes) > 51200, `ls byte cap totals mismatch: ${JSON.stringify(tr)}`);
      return "ls 50KB byte-cap details verified";
    });

    // =========================================================================
    // IMAGE AUTO-RESIZE & REAL IMAGE VALIDATION (5 scenarios)
    // =========================================================================

    await runScenario("read.image_large_png_auto_resize", async (env) => {
      const largePng = createSolidRgbPng(2400, 1200, 10, 120, 200);
      writeFileSync(join(env.cwd, "wide.png"), largePng);
      const r = await runToolCalls(bin, env, mock, [{ id: "ri_png", name: "read", args: { path: "wide.png" } }], { timeoutMs: 30_000 });
      const out = r.toolTextById.get("ri_png") ?? "";
      assert(
        out.includes("[Image: original 2400x1200, displayed at 2000x1000. Multiply coordinates by 1.20 to map to original image.]"),
        `missing/wrong resize notice: ${out}`,
      );
      const pngs = findImagePayloads(r.allMessages, "image/png");
      const jpegs = findImagePayloads(r.allMessages, "image/jpeg");
      const b64 = pngs[0] ?? jpegs[0];
      assert(b64, `expected resized image payload on wire (png=${pngs.length}, jpeg=${jpegs.length})`);
      const decoded = Buffer.from(b64, "base64");
      const dims = parseImageDimsFromBytes(decoded);
      assert(dims && dims.width === 2000 && dims.height === 1000, `wrong resized dims: ${JSON.stringify(dims)}`);
      return `2400x1200 PNG -> ${dims.width}x${dims.height} (${pngs.length ? "image/png" : "image/jpeg"}) + exact notice`;
    });

    await runScenario("read.image_large_jpeg_auto_resize", async (env) => {
      const largeJpeg = createMinimalBaselineJpeg(2400, 1600);
      writeFileSync(join(env.cwd, "tall.jpg"), largeJpeg);
      const r = await runToolCalls(bin, env, mock, [{ id: "ri_jpg", name: "read", args: { path: "tall.jpg" } }], { timeoutMs: 30_000 });
      const out = r.toolTextById.get("ri_jpg") ?? "";
      assert(
        out.includes("[Image: original 2400x1600, displayed at 2000x1333. Multiply coordinates by 1.20 to map to original image.]"),
        `missing/wrong JPEG resize notice: ${out}`,
      );
      const pngs = findImagePayloads(r.allMessages, "image/png");
      const jpegs = findImagePayloads(r.allMessages, "image/jpeg");
      const b64 = jpegs[0] ?? pngs[0];
      assert(b64, `expected resized JPEG payload on wire (png=${pngs.length}, jpeg=${jpegs.length})`);
      const decoded = Buffer.from(b64, "base64");
      const dims = parseImageDimsFromBytes(decoded);
      assert(dims && dims.width === 2000 && dims.height === 1333, `wrong resized JPEG dims: ${JSON.stringify(dims)}`);
      return `2400x1600 JPEG -> ${dims.width}x${dims.height} (${jpegs.length ? "image/jpeg" : "image/png"}) + exact notice`;
    });

    await runScenario("read.image_gif_and_webp_passthrough", async (env) => {
      const gif = createMinimalGif89a(2, 2);
      const webp = createMinimalWebpVp8l(4, 3);
      writeFileSync(join(env.cwd, "anim.gif"), gif);
      writeFileSync(join(env.cwd, "pic.webp"), webp);
      const r = await runToolCalls(bin, env, mock, [
        { id: "ri_gif", name: "read", args: { path: "anim.gif" } },
        { id: "ri_webp", name: "read", args: { path: "pic.webp" } },
      ]);
      assert((r.toolTextById.get("ri_gif") ?? "").includes("Read image file anim.gif [image/gif]"), `GIF text mismatch: ${r.toolTextById.get("ri_gif")}`);
      assert((r.toolTextById.get("ri_webp") ?? "").includes("Read image file pic.webp [image/webp]"), `WebP text mismatch: ${r.toolTextById.get("ri_webp")}`);
      const gifPayloads = findImagePayloads(r.allMessages, "image/gif");
      const webpPayloads = findImagePayloads(r.allMessages, "image/webp");
      assert(gifPayloads.length === 1 && Buffer.from(gifPayloads[0], "base64").equals(gif), "GIF wire payload mismatch");
      assert(webpPayloads.length === 1 && Buffer.from(webpPayloads[0], "base64").equals(webp), "WebP wire payload mismatch");
      return "GIF89a + WebP VP8L preserved with exact MIME on wire";
    });

    await runScenario("read.image_corrupt_png_omitted", async (env) => {
      writeFileSync(join(env.cwd, "corrupt.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
      const r = await runToolCalls(bin, env, mock, [{ id: "ri_bad", name: "read", args: { path: "corrupt.png" } }], { mode: "json" });
      const out = r.toolTextById.get("ri_bad") ?? "";
      assert(out.includes("Read image file corrupt.png [image/png]") && out.includes("[Image omitted:"), `unexpected corrupt PNG output: ${out}`);
      assert(countImageBlocks(r.allMessages) === 0, "corrupt PNG must not emit any image block on wire");
      const { event } = getToolEndDetails(r.jsonEvents, "ri_bad");
      const resultContent = (event.result as Record<string, unknown> | undefined)?.content;
      assert(
        !Array.isArray(resultContent) || !resultContent.some((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "image"),
        "corrupt PNG tool_execution_end must not contain type=image block",
      );
      return "corrupt PNG omitted cleanly with no image block";
    });

    await runScenario("read.image_oversized_gif_omitted", async (env) => {
      writeFileSync(join(env.cwd, "big.gif"), createMinimalGif89a(3000, 3000));
      const r = await runToolCalls(bin, env, mock, [{ id: "ri_bgif", name: "read", args: { path: "big.gif" } }], { mode: "json" });
      const out = r.toolTextById.get("ri_bgif") ?? "";
      assert(out.includes("Read image file big.gif [image/gif]") && out.includes("[Image omitted:"), `unexpected oversized GIF output: ${out}`);
      assert(countImageBlocks(r.allMessages) === 0, "oversized GIF must not emit any image block on wire");
      const { event } = getToolEndDetails(r.jsonEvents, "ri_bgif");
      const resultContent = (event.result as Record<string, unknown> | undefined)?.content;
      assert(
        !Array.isArray(resultContent) || !resultContent.some((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "image"),
        "oversized GIF tool_execution_end must not contain type=image block",
      );
      return "oversized 3000x3000 GIF omitted cleanly with no image block";
    });

    // =========================================================================
    // EDIT DEEP EDGE CASES (4 scenarios)
    // =========================================================================

    await runScenario("edit.fuzzy_duplicate_trailing_ws", async (env) => {
      const p = join(env.cwd, "fdup.txt");
      const orig = "hello world   \nhello world\n";
      writeFileSync(p, orig, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "ef_dup", name: "edit", args: { path: "fdup.txt", edits: [{ oldText: "hello world", newText: "replaced" }] } },
      ]);
      const out = r.toolTextById.get("ef_dup") ?? "";
      assert(out.includes("Found 2 occurrences"), `expected Found 2 occurrences: ${out}`);
      assert(readFileSync(p, "utf8") === orig, "file mutated on fuzzy duplicate");
      return "fuzzy duplicate rejected atomically";
    });

    await runScenario("edit.exact_match_precedence", async (env) => {
      const p = join(env.cwd, "exprec.txt");
      const orig = "const a = \u201Ckeep\u201D;   \nconst b = 'exact';\n";
      writeFileSync(p, orig, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "ef_ex", name: "edit", args: { path: "exprec.txt", edits: [{ oldText: "const b = 'exact';", newText: "const b = 'updated';" }] } },
      ]);
      assert((r.toolTextById.get("ef_ex") ?? "").includes("Successfully replaced 1 block(s)"), `exact match failed: ${r.toolTextById.get("ef_ex")}`);
      assert(readFileSync(p, "utf8") === "const a = \u201Ckeep\u201D;   \nconst b = 'updated';\n", "untouched smart-quote/trailing-ws line mutated");
      return "exact match preserved untouched line verbatim";
    });

    await runScenario("edit.empty_oldtext_and_delete_newtext", async (env) => {
      const p = join(env.cwd, "ed.txt");
      writeFileSync(p, "keep\ndelete-me\nkeep2\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e_eold", name: "edit", args: { path: "ed.txt", edits: [{ oldText: "", newText: "x" }] } },
        { id: "e_enew", name: "edit", args: { path: "ed.txt", edits: [{ oldText: "delete-me\n", newText: "" }] } },
      ]);
      assert((r.toolTextById.get("e_eold") ?? "").includes("must not be empty"), `empty oldText not rejected: ${r.toolTextById.get("e_eold")}`);
      assert((r.toolTextById.get("e_enew") ?? "").includes("Successfully replaced 1 block(s)"), `empty newText delete failed: ${r.toolTextById.get("e_enew")}`);
      assert(readFileSync(p, "utf8") === "keep\nkeep2\n", "delete mismatch");
      return "empty oldText rejected + empty newText deletes cleanly";
    });

    await runScenario("edit.multi_hunk_atomic_failure", async (env) => {
      const p = join(env.cwd, "atom.txt");
      const orig = "first\nsecond\nthird\n";
      writeFileSync(p, orig, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e_atom",
          name: "edit",
          args: {
            path: "atom.txt",
            edits: [
              { oldText: "first", newText: "FIRST" },
              { oldText: "does-not-exist", newText: "X" },
            ],
          },
        },
      ]);
      assert((r.toolTextById.get("e_atom") ?? "").includes("Could not find edits[1]"), `expected edits[1] error: ${r.toolTextById.get("e_atom")}`);
      assert(readFileSync(p, "utf8") === orig, "file partially mutated when 2nd edit failed!");
      return "multi-hunk failure left file 100% untouched";
    });

    // =========================================================================
    // BASH DEEP EDGE CASES (6 scenarios)
    // =========================================================================

    await runScenario("bash.spill_1mib_byte_exact", async (env) => {
      const lineCount = 20_000;
      const expected = Array.from({ length: lineCount }, (_, i) => `L${String(i).padStart(5, "0")}:${"0123456789abcdef".repeat(3)}xyz\n`).join("");
      const inputPath = join(env.cwd, "one_mib.txt");
      writeFileSync(inputPath, expected, "utf8");
      assert(Buffer.byteLength(expected, "utf8") > 1024 * 1024, `fixture must exceed 1 MiB (got ${Buffer.byteLength(expected, "utf8")}B)`);
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [{ id: "b_1m", name: "bash", args: { command: `cat ${JSON.stringify(inputPath)}` } }],
        { mode: "json", timeoutMs: 30_000 },
      );
      const { details } = getToolEndDetails(r.jsonEvents, "b_1m");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      const fp = details?.fullOutputPath;
      assert(typeof fp === "string" && existsSync(fp), `missing spill file: ${String(fp)}`);
      spillFilesToClean.add(fp);
      const actual = readFileSync(fp, "utf8");
      assert(Buffer.byteLength(actual, "utf8") === Buffer.byteLength(expected, "utf8"), `spill length mismatch: got ${Buffer.byteLength(actual)} vs ${Buffer.byteLength(expected)}`);
      assert(actual === expected, "spill file bytes differ from full 1 MiB+ command output");
      assert(tr && tr.totalBytes === Buffer.byteLength(expected, "utf8"), `details.totalBytes mismatch: ${JSON.stringify(tr)}`);
      assert(tr.totalLines === lineCount, `details.totalLines mismatch: ${JSON.stringify(tr)}`);
      return `1 MiB+ (${Buffer.byteLength(expected)}B) spill matched byte-for-byte`;
    });

    await runScenario("bash.nonzero_stderr_stdout_ordering", async (env) => {
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [{ id: "b_ord", name: "bash", args: { command: "echo step1; sleep 0.03; echo step2 >&2; sleep 0.03; echo step3; exit 5" } }],
        { mode: "json" },
      );
      const { event } = getToolEndDetails(r.jsonEvents, "b_ord");
      assert(event.isError === true, "expected isError=true for exit 5");
      const out = r.toolTextById.get("b_ord") ?? "";
      const i1 = out.indexOf("step1");
      const i2 = out.indexOf("step2");
      const i3 = out.indexOf("step3");
      assert(i1 >= 0 && i2 > i1 && i3 > i2, `interleaved ordering broken: ${JSON.stringify(out)}`);
      assert(out.endsWith("Command exited with code 5"), `missing exit 5 footer: ${out}`);
      return "interleaved stdout/stderr order + exit 5 verified";
    });

    await runScenario("bash.env_inheritance", async (env) => {
      env.env.MARROW_E2E_ENV_CHECK = "hello_env_42";
      const r = await runToolCalls(bin, env, mock, [{ id: "b_env", name: "bash", args: { command: "printf '%s' \"$MARROW_E2E_ENV_CHECK\"" } }]);
      assert((r.toolTextById.get("b_env") ?? "") === "hello_env_42", `env mismatch: ${JSON.stringify(r.toolTextById.get("b_env"))}`);
      return "parent env inherited verbatim";
    });

    await runScenario("bash.timeout_spill_details", async (env) => {
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [{ id: "b_tosp", name: "bash", args: { command: "seq 1 2500; sleep 30", timeout: 0.35 } }],
        { mode: "json" },
      );
      const { event, details } = getToolEndDetails(r.jsonEvents, "b_tosp");
      assert(event.isError === true, "expected isError=true on timeout");
      const out = r.toolTextById.get("b_tosp") ?? "";
      assert(out.includes("Command timed out after 0.35 seconds") || out.includes("Command timed out after 0.4 seconds"), `timeout text mismatch: ${out.slice(-160)}`);
      const fp = details?.fullOutputPath;
      assert(typeof fp === "string" && existsSync(fp), `missing timeout spill file: ${String(fp)}`);
      spillFilesToClean.add(fp);
      const spilled = readFileSync(fp, "utf8");
      assert(spilled.startsWith("1\n2\n3\n") && spilled.includes("2499\n2500\n"), "timeout spill incomplete");
      return `timeout spilled 2500 lines to ${fp} with details.fullOutputPath`;
    });

    await runScenario("bash.abort_signal_rpc", async (env) => {
      const pidFile = join(env.cwd, "rpc_gc.pid");
      mock.reset();
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "b_ab",
              name: "bash",
              args: {
                command: `seq 1 2500; (trap '' TERM; sleep 60) & p=$!; sleep 0.15; echo $p > ${JSON.stringify(pidFile + ".tmp")} && mv ${JSON.stringify(pidFile + ".tmp")} ${JSON.stringify(pidFile)}; wait`,
                timeout: 30,
              },
            },
          ],
        },
        { text: "AFTER_ABORT" },
      ]);

      const proc = Bun.spawn(
        [bin, "--provider", "local", "--model", "mock-model", "--tools", "all", "--no-session", "--mode", "rpc"],
        { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );

      let gcPid = 0;
      const lines: string[] = [];
      let readDone = false;
      const readerPromise = (async () => {
        const reader = proc.stdout.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) lines.push(line);
          }
        }
        readDone = true;
      })();

      try {
        proc.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "run-abort" }) + "\n");
        const deadline = performance.now() + 8000;
        while (!existsSync(pidFile) && performance.now() < deadline) {
          await new Promise((res) => setTimeout(res, 20));
        }
        assert(existsSync(pidFile), "grandchild pid file never appeared");
        gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
        assert(Number.isInteger(gcPid) && gcPid > 0, `invalid rpc grandchild pid: ${gcPid}`);

        proc.stdin.write(JSON.stringify({ id: "ab1", type: "abort" }) + "\n");
        const endDeadline = performance.now() + 8000;
        while (performance.now() < endDeadline) {
          if (lines.some((l) => l.includes('"type":"agent_end"') || l.includes('"type":"tool_execution_end"'))) {
            if (lines.some((l) => l.includes('"type":"agent_end"'))) break;
          }
          await new Promise((res) => setTimeout(res, 20));
        }
        proc.stdin.end();
        await Promise.race([readerPromise, new Promise((res) => setTimeout(res, 3000))]);
        const events = lines.map((l) => {
          try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; }
        });
        const toolEnd = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "b_ab");
        assert(toolEnd, `missing tool_execution_end in RPC events (${lines.length} lines)`);
        const resObj = toolEnd.result as Record<string, unknown> | undefined;
        const text = extractMessageText(resObj?.content);
        const det = resObj?.details as Record<string, unknown> | undefined;
        assert(toolEnd.isError === true && text.includes("Command aborted"), `expected aborted error, got: ${text.slice(-200)}`);
        assert(text.includes("2500"), `partial output lost on abort: ${text.slice(0, 200)}`);
        const fp = det?.fullOutputPath;
        assert(typeof fp === "string" && existsSync(fp), `missing abort spill file: ${String(fp)}`);
        spillFilesToClean.add(fp);
        const spilled = readFileSync(fp, "utf8");
        assert(spilled.startsWith("1\n2\n3\n") && spilled.includes("2499\n2500\n"), "abort spill incomplete");
        const gone = await waitForProcessExit(gcPid, 1500);
        assert(gone, `grandchild PID ${gcPid} survived RPC abort`);
        return `RPC abort killed PID ${gcPid} (ESRCH) + spilled 2500 lines with details.fullOutputPath`;
      } finally {
        if (gcPid > 0) {
          try { process.kill(gcPid, "SIGKILL"); } catch {}
        }
        try { proc.kill("SIGKILL"); } catch {}
        if (!readDone) {
          await Promise.race([proc.exited, new Promise((res) => setTimeout(res, 500))]);
        }
      }
    });

    await runScenario("bash.abort_after_closed_stdio_rpc", async (env) => {
      const startedFile = join(env.cwd, "closed_started");
      mock.reset();
      mock.setTurns([
        {
          toolCalls: [
            {
              id: "b_ab_closed",
              name: "bash",
              args: {
                command: `echo ok > ${JSON.stringify(startedFile)}; exec >/dev/null 2>&1; sleep 30`,
                timeout: 30,
              },
            },
          ],
        },
        { text: "AFTER_CLOSED_ABORT" },
      ]);

      const proc = Bun.spawn(
        [bin, "--provider", "local", "--model", "mock-model", "--tools", "all", "--no-session", "--mode", "rpc"],
        { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );

      const lines: string[] = [];
      let readDone = false;
      const readerPromise = (async () => {
        const reader = proc.stdout.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) lines.push(line);
          }
        }
        readDone = true;
      })();

      try {
        proc.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "run-closed-abort" }) + "\n");
        const deadline = performance.now() + 8000;
        while (!existsSync(startedFile) && performance.now() < deadline) {
          await new Promise((res) => setTimeout(res, 20));
        }
        assert(existsSync(startedFile), "closed-stdio bash command never started");
        await new Promise((res) => setTimeout(res, 80));

        const tAbort = performance.now();
        proc.stdin.write(JSON.stringify({ id: "ab1", type: "abort" }) + "\n");
        const endDeadline = performance.now() + 5000;
        while (performance.now() < endDeadline) {
          if (lines.some((l) => l.includes('"type":"agent_end"'))) break;
          await new Promise((res) => setTimeout(res, 20));
        }
        const abortMs = Math.round(performance.now() - tAbort);
        proc.stdin.end();
        await Promise.race([readerPromise, new Promise((res) => setTimeout(res, 3000))]);
        const events = lines.map((l) => {
          try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; }
        });
        const toolEnd = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "b_ab_closed");
        assert(toolEnd, `missing tool_execution_end for closed-stdio abort (${lines.length} lines)`);
        const resObj = toolEnd.result as Record<string, unknown> | undefined;
        const text = extractMessageText(resObj?.content);
        assert(toolEnd.isError === true && text.includes("Command aborted"), `expected Command aborted after closed stdio, got: ${text}`);
        assert(abortMs < 4000, `closed-stdio abort took too long: ${abortMs}ms`);
        return `RPC abort succeeded after closed stdout/stderr in ${abortMs}ms`;
      } finally {
        try { proc.kill("SIGKILL"); } catch {}
        if (!readDone) {
          await Promise.race([proc.exited, new Promise((res) => setTimeout(res, 500))]);
        }
      }
    });

    // =========================================================================
    // GREP DEEP EDGE CASES (7 scenarios)
    // =========================================================================

    await runScenario("grep.exact_50kb_byte_cap_boundary", async (env) => {
      // Upstream tools.test.ts:1077: 103 rows of 490 'x' + 7 'x' + 'extra x' joins to 51200 + extra.
      const body = [...Array(103).fill("x".repeat(490)), "x".repeat(7), "extra x"].join("\n");
      writeFileSync(join(env.cwd, "x"), body, "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [{ id: "g_exact", name: "grep", args: { pattern: "x", path: "x", limit: 1000 } }],
        { mode: "json" },
      );
      const out = r.toolTextById.get("g_exact") ?? "";
      assert(out.includes("[50.0KB limit reached]"), `missing 50.0KB boundary notice: ${out.slice(-120)}`);
      const { details } = getToolEndDetails(r.jsonEvents, "g_exact");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      assert(
        tr && tr.outputBytes === 51200 && tr.totalLines === 105 && tr.totalBytes === 51215 && tr.maxLines === 9007199254740991,
        `exact 50KB truncation mismatch: ${JSON.stringify(tr)}`,
      );
      return "exact 50KB boundary (outputBytes=51200, totalLines=105, totalBytes=51215, JS maxLines) verified";
    });

    await runScenario("grep.lone_cr_line_numbers", async (env) => {
      writeFileSync(join(env.cwd, "lone-cr.txt"), "before\rprogress\nneedle\nafter", "utf8");
      writeFileSync(join(env.cwd, "mixed-cr.txt"), "one\rtwo needle\r\nnext\r\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_lcr", name: "grep", args: { pattern: "needle", path: "lone-cr.txt", context: 1 } },
        { id: "g_mcr", name: "grep", args: { pattern: "needle", path: "mixed-cr.txt", context: 1 } },
      ]);
      assert(
        r.toolTextById.get("g_lcr") === "lone-cr.txt-1- before\rprogress\nlone-cr.txt:2: needle\nlone-cr.txt-3- after",
        `lone CR mismatch: ${JSON.stringify(r.toolTextById.get("g_lcr"))}`,
      );
      assert(
        r.toolTextById.get("g_mcr") === "mixed-cr.txt:1: one\rtwo needle\nmixed-cr.txt-2- next",
        `mixed CRLF/CR mismatch: ${JSON.stringify(r.toolTextById.get("g_mcr"))}`,
      );
      return "lone CR preserved + CRLF stripped + line numbers aligned";
    });

    await runScenario("grep.nested_gitignore", async (env) => {
      mkdirSync(join(env.cwd, "sub"), { recursive: true });
      mkdirSync(join(env.cwd, "sib"), { recursive: true });
      writeFileSync(join(env.cwd, ".gitignore"), "root_skip.txt\n", "utf8");
      writeFileSync(join(env.cwd, "sub/.gitignore"), "local_skip.txt\n", "utf8");
      writeFileSync(join(env.cwd, "root_skip.txt"), "TOKEN\n", "utf8");
      writeFileSync(join(env.cwd, "sub/local_skip.txt"), "TOKEN\n", "utf8");
      writeFileSync(join(env.cwd, "sib/local_skip.txt"), "TOKEN\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "g_ngi", name: "grep", args: { pattern: "TOKEN" } }]);
      const out = r.toolTextById.get("g_ngi") ?? "";
      assert(!out.includes("root_skip.txt") && !out.includes("sub/local_skip.txt") && out.includes("sib/local_skip.txt:1: TOKEN"), `nested gitignore leak: ${out}`);
      return "nested .gitignore scoped cleanly";
    });

    await runScenario("grep.invalid_regex_errors", async (env) => {
      writeFileSync(join(env.cwd, "s.txt"), "FOO hello\naaa\n", "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "rx1", name: "grep", args: { pattern: "[unclosed" } },
          { id: "rx2", name: "grep", args: { pattern: "(unclosed" } },
          { id: "rx3", name: "grep", args: { pattern: "foo)" } },
          { id: "rx4", name: "grep", args: { pattern: "*bad" } },
          { id: "rx5", name: "grep", args: { pattern: "a\\" } },
          { id: "rx6", name: "grep", args: { pattern: "\\q" } },
          { id: "rx_ok1", name: "grep", args: { pattern: "(?i)foo" } },
          { id: "rx_ok2", name: "grep", args: { pattern: "a+?" } },
          { id: "rx_ok3", name: "grep", args: { pattern: "(?:hel|xyz)lo" } },
        ],
        { mode: "json" },
      );
      for (const id of ["rx1", "rx2", "rx3", "rx4", "rx5", "rx6"]) {
        const { event } = getToolEndDetails(r.jsonEvents, id);
        assert(event.isError === true, `${id}: expected isError=true`);
        assert((r.toolTextById.get(id) ?? "").includes("regex parse error"), `${id}: missing regex parse error: ${r.toolTextById.get(id)}`);
      }
      for (const [id, expected] of [
        ["rx_ok1", "s.txt:1: FOO hello"],
        ["rx_ok2", "s.txt:2: aaa"],
        ["rx_ok3", "s.txt:1: FOO hello"],
      ] as const) {
        const { event } = getToolEndDetails(r.jsonEvents, id);
        assert(event.isError === false, `${id}: expected isError=false, got ${r.toolTextById.get(id)}`);
        assert(r.toolTextById.get(id) === expected, `${id}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(r.toolTextById.get(id))}`);
      }
      return "6 malformed regexes (incl \\q) rejected + (?i)foo, a+?, (?:...) succeeded";
    });

    await runScenario("grep.huge_context_1e30", async (env) => {
      writeFileSync(join(env.cwd, "hc.txt"), "before\nneedle\nafter", "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "g_hc", name: "grep", args: { pattern: "needle", path: "hc.txt", context: 1e30 } }]);
      assert(
        r.toolTextById.get("g_hc") === "hc.txt-1- before\nhc.txt:2: needle\nhc.txt-3- after",
        `huge context mismatch: ${JSON.stringify(r.toolTextById.get("g_hc"))}`,
      );
      return "context: 1e30 saturated cleanly";
    });

    await runScenario("grep.binary_skip_and_crlf", async (env) => {
      writeFileSync(join(env.cwd, "bin.dat"), new Uint8Array([0x6e, 0x65, 0x65, 0x64, 0x00, 0x6c, 0x65]));
      writeFileSync(join(env.cwd, "crlf.ts"), "export const need = 1;\r\nexport const two = 2;\r\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "g_bc", name: "grep", args: { pattern: "need" } }]);
      assert(r.toolTextById.get("g_bc") === "crlf.ts:1: export const need = 1;", `binary/crlf mismatch: ${JSON.stringify(r.toolTextById.get("g_bc"))}`);
      return "binary .dat skipped by detection + CRLF stripped";
    });

    await runScenario("grep.case_insensitive_and_literal_regex_chars", async (env) => {
      writeFileSync(join(env.cwd, "lit.txt"), "foo [a+b]* (test)?\nFOO [a+b]* (test)?\nfoo aaaa test\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_cil", name: "grep", args: { pattern: "foo [a+b]* (test)?", path: "lit.txt", literal: true, ignoreCase: true } },
      ]);
      assert(
        r.toolTextById.get("g_cil") === "lit.txt:1: foo [a+b]* (test)?\nlit.txt:2: FOO [a+b]* (test)?",
        `literal+ignoreCase mismatch: ${JSON.stringify(r.toolTextById.get("g_cil"))}`,
      );
      return "literal + ignoreCase with regex metachars exact";
    });

    // =========================================================================
    // FIND DEEP EDGE CASES (3 scenarios)
    // =========================================================================

    await runScenario("find.symlink_loop_safety", async (env) => {
      mkdirSync(join(env.cwd, "a"), { recursive: true });
      mkdirSync(join(env.cwd, "b"), { recursive: true });
      writeFileSync(join(env.cwd, "a/real.txt"), "ok", "utf8");
      writeFileSync(join(env.cwd, "b/other.txt"), "ok", "utf8");
      symlinkSync(".", join(env.cwd, "self_loop"));
      symlinkSync(join(env.cwd, "b"), join(env.cwd, "a/to_b"));
      symlinkSync(join(env.cwd, "a"), join(env.cwd, "b/to_a"));
      const r = await runToolCalls(bin, env, mock, [{ id: "f_loop", name: "find", args: { pattern: "*.txt" } }], { timeoutMs: 5000 });
      const lines = (r.toolTextById.get("f_loop") ?? "").split("\n").filter((l) => l.length > 0).sort();
      assert(JSON.stringify(lines) === JSON.stringify(["a/real.txt", "b/other.txt"]), `symlink loop mismatch: ${JSON.stringify(lines)}`);
      return "self-loop + mutual symlink cycle completed cleanly";
    });

    await runScenario("find.smart_case", async (env) => {
      writeFileSync(join(env.cwd, "ReadMe.md"), "", "utf8");
      writeFileSync(join(env.cwd, "notes.txt"), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "f_lc", name: "find", args: { pattern: "readme.md" } },
        { id: "f_uc", name: "find", args: { pattern: "README.md" } },
      ]);
      assert(r.toolTextById.get("f_lc") === "ReadMe.md", `lowercase smart-case failed: ${r.toolTextById.get("f_lc")}`);
      assert(r.toolTextById.get("f_uc") === "No files found matching pattern", `uppercase should be case-sensitive: ${r.toolTextById.get("f_uc")}`);
      return "smart-case (lowercase insensitive, uppercase sensitive) exact";
    });

    // =========================================================================
    // LS DEEP EDGE CASES (1 scenario)
    // =========================================================================

    await runScenario("ls.symlink_loop_and_case_insensitive_sort", async (env) => {
      mkdirSync(join(env.cwd, "D_dir"), { recursive: true });
      writeFileSync(join(env.cwd, ".dot"), "", "utf8");
      writeFileSync(join(env.cwd, "B_file"), "", "utf8");
      writeFileSync(join(env.cwd, "a_file"), "", "utf8");
      writeFileSync(join(env.cwd, "c_file"), "", "utf8");
      symlinkSync(".", join(env.cwd, "self_loop"));
      const r = await runToolCalls(bin, env, mock, [{ id: "l_ci", name: "ls", args: {} }]);
      const lines = (r.toolTextById.get("l_ci") ?? "").split("\n");
      const expected = [".dot", "a_file", "B_file", "c_file", "D_dir/", "self_loop/"];
      assert(JSON.stringify(lines) === JSON.stringify(expected), `ls sort/symlink mismatch: got ${JSON.stringify(lines)}, expected ${JSON.stringify(expected)}`);
      return "case-insensitive sort + self-loop trailing / exact";
    });
  } finally {
    mock.stop();
    for (const sp of spillFilesToClean) {
      try {
        if (existsSync(sp)) rmSync(sp, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  const passed = results.filter((r) => r.status === "passed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const totalMs = results.reduce((acc, r) => acc + r.ms, 0);
  console.log(`\n[e2e-mito-tools] ${passed}/${results.length} passed (${skipped} skipped, ${failed} failed) in ${totalMs}ms`);
  if (failed > 0) {
    process.exit(1);
  }
}

await main();
