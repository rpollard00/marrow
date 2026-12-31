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

import { dlopen, FFIType } from "bun:ffi";
import { deepStrictEqual } from "node:assert";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { deflateSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ToolCallSpec {
  id: string;
  name: string;
  args: Record<string, unknown> | string | null;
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

const STREAM_MAX_LINES = 2000;
const STREAM_MAX_BYTES = 51_200;

function streamSplitLinesForCounting(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

function streamFormatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function streamTruncateHead(content: string, maxLines = STREAM_MAX_LINES, maxBytes = STREAM_MAX_BYTES) {
  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = streamSplitLinesForCounting(content);
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null as "lines" | "bytes" | null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      firstLineExceedsLimit: false,
    };
  }
  const firstLineBytes = Buffer.byteLength(lines[0] ?? "", "utf-8");
  if (firstLineBytes > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes" as "lines" | "bytes" | null,
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      firstLineExceedsLimit: true,
    };
  }
  const kept: string[] = [];
  let outputBytesCount = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, "utf-8") + (i > 0 ? 1 : 0);
    if (outputBytesCount + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    kept.push(line);
    outputBytesCount += lineBytes;
  }
  if (kept.length >= maxLines && outputBytesCount <= maxBytes) truncatedBy = "lines";
  const outputContent = kept.join("\n");
  return {
    content: outputContent,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes: Buffer.byteLength(outputContent, "utf-8"),
    firstLineExceedsLimit: false,
  };
}

function streamReferenceRead(
  textContent: string,
  path: string,
  offset: number | undefined,
  limit: number | undefined,
): { text: string } | { error: string } {
  const allLines = textContent.split("\n");
  const totalFileLines = allLines.length;
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  const startLineDisplay = startLine + 1;
  if (startLine >= allLines.length) {
    return { error: `Offset ${offset} is beyond end of file (${allLines.length} lines total)` };
  }
  let selectedContent: string;
  let userLimitedLines: number | undefined;
  if (limit !== undefined) {
    const endLine = Math.min(startLine + limit, allLines.length);
    selectedContent = allLines.slice(startLine, endLine).join("\n");
    userLimitedLines = endLine - startLine;
  } else {
    selectedContent = allLines.slice(startLine).join("\n");
  }
  const truncation = streamTruncateHead(selectedContent);
  let outputText: string;
  if (truncation.firstLineExceedsLimit) {
    const firstLineSize = streamFormatSize(Buffer.byteLength(allLines[startLine], "utf-8"));
    outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${streamFormatSize(STREAM_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${STREAM_MAX_BYTES}]`;
  } else if (truncation.truncated) {
    const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
    const nextOffset = endLineDisplay + 1;
    outputText = truncation.content;
    if (truncation.truncatedBy === "lines") {
      outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
    } else {
      outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${streamFormatSize(STREAM_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
    }
  } else if (userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length) {
    const remaining = allLines.length - (startLine + userLimitedLines);
    const nextOffset = startLine + userLimitedLines + 1;
    outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
  } else {
    outputText = truncation.content;
  }
  return { text: outputText };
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
  // Real valid RFC 9649 VP8L lossless WebP (solid opaque red, 1-symbol Huffman codes).
  let bits = 0;
  let nbits = 0;
  const body: number[] = [0x2f];
  const write = (val: number, n: number): void => {
    bits |= (val & ((1 << n) - 1)) << nbits;
    nbits += n;
    while (nbits >= 8) {
      body.push(bits & 0xff);
      bits >>>= 8;
      nbits -= 8;
    }
  };
  write(width - 1, 14);
  write(height - 1, 14);
  write(0, 1); // alpha_is_used = 0
  write(0, 3); // version = 0
  write(0, 1); // no transforms
  write(0, 1); // no color cache
  write(0, 1); // no meta huffman
  for (const sym of [0, 255, 0, 255, 0]) {
    write(1, 1); // simple code
    write(0, 1); // 1 symbol
    write(1, 1); // 8-bit symbol
    write(sym, 8);
  }
  if (nbits > 0) body.push(bits & 0xff);
  const pad = body.length % 2 === 1 ? [0x00] : [];
  const riffSize = 4 + 8 + body.length + pad.length;
  const out = new Uint8Array(8 + riffSize);
  const dv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, riffSize, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  dv.setUint32(16, body.length, true);
  out.set(body, 20);
  if (pad.length > 0) out[20 + body.length] = 0;
  return out;
}

function createHeaderOnlyPng(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const c1 = pngChunk("IHDR", ihdr);
  const out = new Uint8Array(8 + c1.length);
  out.set(PNG_MAGIC, 0);
  out.set(c1, 8);
  return out;
}

function createAdam7Png(width: number, height: number): Uint8Array {
  // Minimal valid Adam7-interlaced PNG; 1x1 RGB has one pixel in pass 1 and no data in passes 2-7.
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[12] = 1; // Adam7 interlace
  const raw = new Uint8Array([0x00, 0xff, 0x00, 0x00]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", new Uint8Array(deflateSync(raw)));
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(8 + c1.length + c2.length + c3.length);
  out.set(PNG_MAGIC, 0);
  out.set(c1, 8);
  out.set(c2, 8 + c1.length);
  out.set(c3, 8 + c1.length + c2.length);
  return out;
}

function createMinimalProgressiveJpeg(width: number, height: number): Uint8Array {
  // Real valid ITU-T.81 grayscale progressive JPEG (DQT + SOF2 + DHT DC/AC + DC SOS + AC SOS + EOI).
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const scanLen = Math.max(1, Math.ceil(blocks / 8));
  const scanBytes = new Array<number>(scanLen).fill(0x00);
  // Pad unused trailing bits of last byte with 1s per JPEG spec (MSB-first 0 bits for DC=0 / EOB).
  const rem = blocks % 8;
  if (rem !== 0) {
    scanBytes[scanLen - 1] = (1 << (8 - rem)) - 1;
  }
  const dqt = [0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array<number>(64).fill(16)];
  const sof2 = [
    0xff, 0xc2, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ];
  const dhtDc = [0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, ...new Array<number>(15).fill(0), 0x00];
  const dhtAc = [0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, ...new Array<number>(15).fill(0), 0x00];
  const sosDc = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, ...scanBytes];
  const sosAc = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x00, ...scanBytes];
  return new Uint8Array([0xff, 0xd8, ...dqt, ...sof2, ...dhtDc, ...dhtAc, ...sosDc, ...sosAc, 0xff, 0xd9]);
}

function createVp8xOnlyWebp(width: number, height: number): Uint8Array {
  const payload = new Uint8Array(10);
  const w = width - 1;
  const h = height - 1;
  payload[4] = w & 0xff;
  payload[5] = (w >> 8) & 0xff;
  payload[6] = (w >> 16) & 0xff;
  payload[7] = h & 0xff;
  payload[8] = (h >> 8) & 0xff;
  payload[9] = (h >> 16) & 0xff;
  const riffSize = 4 + 8 + payload.length;
  const out = new Uint8Array(12 + 8 + payload.length);
  const dv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  dv.setUint32(4, riffSize, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8);
  out.set([0x56, 0x50, 0x38, 0x58], 12);
  dv.setUint32(16, payload.length, true);
  out.set(payload, 20);
  return out;
}

function createEmptySubblockGif(width: number, height: number): Uint8Array {
  // GIF89a image descriptor + LZW min code followed immediately by zero-length terminator and trailer.
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    width & 0xff, (width >> 8) & 0xff,
    height & 0xff, (height >> 8) & 0xff,
    0x80, 0x00, 0x00,
    0xff, 0x00, 0x00,
    0x00, 0x00, 0xff,
    0x2c, 0x00, 0x00, 0x00, 0x00,
    width & 0xff, (width >> 8) & 0xff,
    height & 0xff, (height >> 8) & 0xff,
    0x00,
    0x02,
    0x00,
    0x3b,
  ]);
}

function createCorruptJpegHeader(width: number, height: number): Uint8Array {
  // SOI + plausible SOF0 frame header with no scan data / EOI.
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ]);
}

function createCorruptGifHeader(width: number, height: number): Uint8Array {
  // GIF89a + logical screen descriptor claiming a global color table that is missing.
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    width & 0xff, (width >> 8) & 0xff,
    height & 0xff, (height >> 8) & 0xff,
    0x80, 0x00, 0x00,
  ]);
}

function createNoiseRgbPng(width: number, height: number): Uint8Array {
  const stride = width * 3;
  const raw = new Uint8Array(height * (stride + 1));
  let seed = 1;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      const r = seed & 0xff;
      const g = (seed >>> 8) & 0xff;
      const b = (seed >>> 16) & 0xff;
      const p = rowStart + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = new Uint8Array(deflateSync(raw, { level: 6 }));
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

function jpegApp1Segment(payload: Uint8Array): Uint8Array {
  const segment = new Uint8Array(payload.length + 4);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  segment[2] = ((payload.length + 2) >> 8) & 0xff;
  segment[3] = (payload.length + 2) & 0xff;
  segment.set(payload, 4);
  return segment;
}

function createJpegWithExifOrientation(
  width: number,
  height: number,
  orientation: number,
  xmpBefore: boolean,
): Uint8Array {
  const jpeg = createMinimalBaselineJpeg(width, height);
  const xmpText = "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"/>";
  const xmpPayload = new TextEncoder().encode(xmpText);
  const xmpSeg = jpegApp1Segment(xmpPayload);

  const tiff = new Uint8Array(26);
  const tv = new DataView(tiff.buffer);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  tiff[2] = 0x2a;
  tiff[3] = 0x00;
  tv.setUint32(4, 8, true);
  tv.setUint16(8, 1, true);
  tv.setUint16(10, 0x0112, true);
  tv.setUint16(12, 3, true);
  tv.setUint32(14, 1, true);
  tv.setUint16(18, orientation, true);
  const exifPayload = new Uint8Array(6 + tiff.length);
  exifPayload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0);
  exifPayload.set(tiff, 6);
  const exifSeg = jpegApp1Segment(exifPayload);

  if (xmpBefore) {
    return Buffer.concat([jpeg.slice(0, 2), xmpSeg, exifSeg, jpeg.slice(2)]);
  }
  return Buffer.concat([jpeg.slice(0, 2), exifSeg, xmpSeg, jpeg.slice(2)]);
}

async function runCliPrompt(
  bin: string,
  env: IsolatedEnv,
  mock: ReturnType<typeof createMockOpenAIServer>,
  extraArgs: string[],
): Promise<{ code: number; stdout: string; stderr: string; requests: CapturedRequest[] }> {
  mock.reset();
  mock.setTurns([{ text: "OK" }]);
  const proc = Bun.spawn(
    [bin, "--provider", "local", "--model", "mock-model", "--tools", "all", "--no-session", "--print", ...extraArgs],
    { cwd: env.cwd, env: env.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 20_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const requests = mock.requests.map((r) => ({ body: r.body, messages: r.messages }));
  for (const m of requests) {
    for (const msg of m.messages) {
      const txt = extractMessageText(msg.content);
      for (const hit of txt.matchAll(/\/tmp\/pi-bash-[0-9a-zA-Z_-]+\.log/g)) {
        spillFilesToClean.add(hit[0]);
      }
    }
  }
  return { code, stdout, stderr, requests };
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

// The dev shell can exec Bun as PID 1. In that case we inherit orphaned
// descendants and must reap them ourselves before checking for ESRCH.
// WNOHANG never waits for a live process. Only collect the specific test PID.
const initLibc = process.pid === 1 && process.platform === "linux"
  ? dlopen("libc.so.6", {
      waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    })
  : undefined;

function isProcGone(pid: number): boolean {
  initLibc?.symbols.waitpid(pid, null, 1);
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
  options: { timeoutMs?: number; mode?: "print" | "json"; laterToolRounds?: ToolCallSpec[][] } = {},
  extraArgs: string[] = [],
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
  const toolRounds = [calls, ...(options.laterToolRounds ?? [])];
  mock.setTurns([...toolRounds.map(toolCalls => ({ toolCalls })), { text: "OK" }]);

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
  cliArgs.push(...extraArgs);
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
  let forceKill: ReturnType<typeof setTimeout> | undefined;
  const signalChild = (signal: "SIGTERM" | "SIGKILL") => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      proc.kill(signal);
    } catch {
      // The child may have exited before Bun recorded its status.
    }
  };
  const terminate = () => {
    if (forceKill !== undefined || proc.exitCode !== null || proc.signalCode !== null) return;
    forceKill = setTimeout(() => signalChild("SIGKILL"), 2_000);
    signalChild("SIGTERM");
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  let stdout: string;
  let stderr: string;
  let code: number;
  try {
    [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
  } finally {
    clearTimeout(timer);
    terminate();
    await proc.exited.finally(() => clearTimeout(forceKill));
  }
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
  for (const tc of toolRounds.flat()) {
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


async function runRpcAbortToolScenario(
  bin: string,
  env: IsolatedEnv,
  mock: ReturnType<typeof createMockOpenAIServer>,
  toolCall: ToolCallSpec,
  afterStart: number | (() => Promise<void>) | {
    beforeAbort: (pid: number) => Promise<void>;
    afterAbort: () => void;
    afterEnd?: (pid: number) => void | Promise<void>;
  },
): Promise<{ toolEnd: Record<string, unknown>; text: string; abortMs: number }> {
  mock.reset();
  mock.setTurns([{ toolCalls: [toolCall] }, { text: "AFTER_ABORT" }]);
  const proc = Bun.spawn(
    [bin, "--provider", "local", "--model", "mock-model", "--tools", "all", "--no-session", "--mode", "rpc"],
    { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  const lines: string[] = [];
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
  })();
  try {
    proc.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "run-abort-tool" }) + "\n");
    const startDeadline = performance.now() + 8000;
    let sawStart = false;
    while (performance.now() < startDeadline) {
      sawStart = lines.some(
        (l) => l.includes('"type":"tool_execution_start"') && l.includes(`"toolCallId":"${toolCall.id}"`),
      );
      if (sawStart) break;
      await new Promise((res) => setTimeout(res, 2));
    }
    assert(sawStart, `tool_execution_start for ${toolCall.name} never arrived (${lines.length} lines)`);
    if (typeof afterStart === "number") {
      if (afterStart > 0) {
        await new Promise((res) => setTimeout(res, afterStart));
      }
    } else if (typeof afterStart === "function") {
      await afterStart();
    } else {
      await afterStart.beforeAbort(proc.pid);
    }
    const tAbort = performance.now();
    proc.stdin.write(JSON.stringify({ id: "ab1", type: "abort" }) + "\n");
    if (typeof afterStart === "object") {
      await waitForFixture(() => lines.some((line) =>
        line.includes('"id":"ab1"') && line.includes('"success":true')
      ), "abort acknowledgement");
      assert(!lines.some((line) => line.includes('"type":"tool_execution_end"')),
        "tool settled before its pending filesystem operation");
      afterStart.afterAbort();
    }
    const endDeadline = performance.now() + 8000;
    while (performance.now() < endDeadline) {
      if (lines.some((l) => l.includes('"type":"agent_end"'))) break;
      await new Promise((res) => setTimeout(res, 15));
    }
    if (typeof afterStart === "object" && afterStart.afterEnd) {
      assert(lines.some((line) => line.includes('"type":"agent_end"')), "aborted turn did not settle");
      await afterStart.afterEnd(proc.pid);
    }
    const abortMs = Math.round(performance.now() - tAbort);
    proc.stdin.end();
    await Promise.race([readerPromise, new Promise((res) => setTimeout(res, 3000))]);
    const events = lines.map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
    const toolEnd = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === toolCall.id);
    assert(toolEnd, `missing tool_execution_end for ${toolCall.id} (${lines.length} lines)`);
    const resObj = toolEnd.result as Record<string, unknown> | undefined;
    const text = extractMessageText(resObj?.content);
    return { toolEnd, text, abortMs };
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      const forceKill = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, 1000);
      await proc.exited.finally(() => clearTimeout(forceKill));
    }
    await proc.exited;
  }
}

async function waitForFixture(ready: () => boolean, name: string, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (ready()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${name}`);
}

// Pause one real filesystem operation so another process can act at a known
// point in the tool call. The fixture still delegates each operation to libc.
function pauseFileOperation(
  env: IsolatedEnv,
  operation: "open" | "rename" | "pread" | "lookup",
  target: string,
  readyTimeoutMs?: number,
  waitForRenameBeforeFollowing?: string,
) {
  const source = join(env.cwd, "pause-io.c");
  const library = join(env.cwd, "pause-io.so");
  const started = join(env.cwd, "io-started");
  const release = join(env.cwd, "release-io");
  const laterRead = join(env.cwd, "later-read");
  writeFileSync(source, String.raw`
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int is_target(const char *path) {
    const char *target = getenv("MITO_TEST_IO_TARGET");
    const char *base = strrchr(path, '/');
    if (target == NULL) return 0;
    if (target[0] == '/') return strcmp(path, target) == 0;
    return strcmp(base == NULL ? path : base + 1, target) == 0;
}

static int wait_for_release(void) {
    int fd = open(getenv("MITO_TEST_IO_STARTED"), O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0)
        return errno == EEXIST ? 0 : -1;
    close(fd);

    // Allow up to 30 seconds for the test to release a stuck operation.
    for (int i = 0; i < 15000; i++) {
        if (access(getenv("MITO_TEST_IO_RELEASE"), F_OK) == 0)
            return 0;
        usleep(2000);
    }
    errno = ETIMEDOUT;
    return -1;
}

int open(const char *path, int flags, ...) {
    int (*real_open)(const char *, int, ...) = dlsym(RTLD_NEXT, "open");
    if ((flags & O_CREAT) || (flags & O_TMPFILE) == O_TMPFILE) {
        va_list args;
        va_start(args, flags);
        mode_t mode = va_arg(args, mode_t);
        va_end(args);
        return real_open(path, flags, mode);
    }
    const char *kind = getenv("MITO_TEST_IO_KIND");
    if (kind != NULL && strcmp(kind, "open") == 0 && is_target(path) && wait_for_release() != 0)
        return -1;
    return real_open(path, flags);
}

static int pause_rename(const char *to) {
    const char *kind = getenv("MITO_TEST_IO_KIND");
    return kind != NULL && strcmp(kind, "rename") == 0 && is_target(to) ? wait_for_release() : 0;
}

int rename(const char *from, const char *to) {
    int (*real_rename)(const char *, const char *) = dlsym(RTLD_NEXT, "rename");
    return pause_rename(to) == 0 ? real_rename(from, to) : -1;
}

int renameat(int from_fd, const char *from, int to_fd, const char *to) {
    int (*real_renameat)(int, const char *, int, const char *) = dlsym(RTLD_NEXT, "renameat");
    return pause_rename(to) == 0 ? real_renameat(from_fd, from, to_fd, to) : -1;
}

static int pause_lookup(const char *path) {
    const char *kind = getenv("MITO_TEST_IO_KIND");
    return kind != NULL && strcmp(kind, "lookup") == 0 && is_target(path) ? wait_for_release() : 0;
}

int stat(const char *path, struct stat *buf) {
    int (*real_stat)(const char *, struct stat *) = dlsym(RTLD_NEXT, "stat");
    return pause_lookup(path) == 0 ? real_stat(path, buf) : -1;
}

int lstat(const char *path, struct stat *buf) {
    int (*real_lstat)(const char *, struct stat *) = dlsym(RTLD_NEXT, "lstat");
    return pause_lookup(path) == 0 ? real_lstat(path, buf) : -1;
}

int fstatat(int dirfd, const char *path, struct stat *buf, int flags) {
    int (*real_fstatat)(int, const char *, struct stat *, int) = dlsym(RTLD_NEXT, "fstatat");
    return pause_lookup(path) == 0 ? real_fstatat(dirfd, path, buf, flags) : -1;
}

int access(const char *path, int mode) {
    int (*real_access)(const char *, int) = dlsym(RTLD_NEXT, "access");
    return pause_lookup(path) == 0 ? real_access(path, mode) : -1;
}

ssize_t readlink(const char *path, char *buf, size_t size) {
    ssize_t (*real_readlink)(const char *, char *, size_t) = dlsym(RTLD_NEXT, "readlink");
    const char *alias = getenv("MITO_TEST_IO_WAITING_ALIAS");
    if (alias != NULL && strcmp(alias, path) == 0) {
        const char *started = getenv("MITO_TEST_IO_STARTED");
        // The alias mutation has entered canonicalization. Wait for the first
        // mutation to reach its rename before resolving the competing spelling.
        for (int i = 0; access(started, F_OK) != 0; i++) {
            if (i >= 7500) { errno = ETIMEDOUT; return -1; }
            usleep(2000);
        }
    }
    return real_readlink(path, buf, size);
}

ssize_t pread(int fd, void *buf, size_t size, off_t offset) {
    ssize_t (*real_pread)(int, void *, size_t, off_t) = dlsym(RTLD_NEXT, "pread");
    const char *kind = getenv("MITO_TEST_IO_KIND");
    if (offset >= 65536 && kind != NULL && strcmp(kind, "pread") == 0) {
        char link[64], file[4096];
        snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
        ssize_t length = readlink(link, file, sizeof(file) - 1);
        if (length >= 0) {
            file[length] = '\0';
            if (is_target(file)) {
                if (offset == 65536 && wait_for_release() != 0)
                    return -1;
                if (offset > 65536) {
                    int marker = open(getenv("MITO_TEST_IO_LATER_READ"), O_WRONLY | O_CREAT, 0600);
                    if (marker >= 0)
                        close(marker);
                }
            }
        }
    }
    return real_pread(fd, buf, size, offset);
}
`);
  const build = Bun.spawnSync(["clang", "-shared", "-fPIC", source, "-o", library, "-ldl"]);
  assert(build.exitCode === 0, build.stderr.toString());
  env.env.LD_PRELOAD = library;
  env.env.MITO_TEST_IO_KIND = operation;
  env.env.MITO_TEST_IO_TARGET = target;
  env.env.MITO_TEST_IO_STARTED = started;
  env.env.MITO_TEST_IO_RELEASE = release;
  env.env.MITO_TEST_IO_LATER_READ = laterRead;
  if (waitForRenameBeforeFollowing) env.env.MITO_TEST_IO_WAITING_ALIAS = waitForRenameBeforeFollowing;
  return {
    beforeAbort: () => waitForFixture(() => existsSync(started), operation, readyTimeoutMs),
    afterAbort: () => writeFileSync(release, ""),
    assertNoLaterRead: () => assert(!existsSync(laterRead), "read consumed another chunk after cancellation"),
  };
}

function assertFileClosed(pid: number, path: string): void {
  const descriptors = `/proc/${pid}/fd`;
  for (const fd of readdirSync(descriptors)) {
    try {
      assert(readlinkSync(join(descriptors, fd)) !== path, "aborted read leaked its file descriptor");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

async function capturePreparedEdit(
  bin: string,
  env: IsolatedEnv,
  mock: ReturnType<typeof createMockOpenAIServer>,
  args: Record<string, unknown>,
): Promise<unknown> {
  const extension = join(env.cwd, "observe-edit.js");
  const captured = join(env.cwd, "prepared-edit.json");
  writeFileSync(extension, `
    import { writeFileSync } from "node:fs";
    export default function (pi) {
      pi.on("tool_call", (event) => {
        if (event.toolCallId === "observe_edit" && event.toolName === "edit") {
          writeFileSync(${JSON.stringify(captured)}, JSON.stringify(event.input));
          return { block: true, reason: "Observed prepared edit" };
        }
      });
    }
  `);
  env.env.PI_BUN_BIN = process.execPath;
  const result = await runToolCalls(
    bin, env, mock, [{ id: "observe_edit", name: "edit", args }],
    { mode: "json" }, ["--approve", "-e", extension],
  );
  const { event } = getToolEndDetails(result.jsonEvents, "observe_edit");
  assert(event.isError === true && result.toolTextById.get("observe_edit") === "Observed prepared edit",
    result.toolTextById.get("observe_edit") ?? "missing observation");
  return JSON.parse(readFileSync(captured, "utf8"));
}

async function runShortUserBash(bin: string, env: IsolatedEnv): Promise<unknown> {
  const proc = Bun.spawn(
    [bin, "--provider", "local", "--model", "mock-model", "--no-session", "--mode", "rpc"],
    { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const watchdog = setTimeout(() => proc.kill("SIGKILL"), 20_000);
  try {
    proc.stdin.write(JSON.stringify({ id: "user-bash", type: "bash", command: "echo done" }) + "\n");
    let pending = "";
    let response: Record<string, unknown> | undefined;
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === "response" && event.id === "user-bash") {
          assert(response === undefined, "duplicate user Bash response");
          response = event;
          proc.stdin.end();
        }
      }
    }
    assert(await proc.exited === 0 && response?.success === true, JSON.stringify(response));
    return response.data;
  } finally {
    clearTimeout(watchdog);
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
  }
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

async function stopFixtureProcess(pidPath: string): Promise<void> {
  if (!existsSync(pidPath)) return;
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    if (readlinkSync(`/proc/${pid}/cwd`) !== join(pidPath, "..")) return;
    process.kill(pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "ENOENT") throw error;
    return;
  }
  assert(await waitForProcessExit(pid), `fixture process ${pid} survived cleanup`);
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
      writeFileSync(join(env.cwd, "@sample.txt"), "hello-at", "utf8");
      writeFileSync(join(env.cwd, "sample.txt"), "wrong sibling", "utf8");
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
      const nulOut = r.toolTextById.get("r_nul") ?? "";
      const utf8Out = r.toolTextById.get("r_utf8") ?? "";
      assert(!/binary/i.test(nulOut), `NUL file should decode as text, got: ${JSON.stringify(nulOut)}`);
      assert(nulOut === "\u0001\u0002\u0000\u0003", `NUL text decode mismatch: ${JSON.stringify(nulOut)}`);
      assert(!/binary/i.test(utf8Out), `invalid UTF-8 should decode as text, got: ${JSON.stringify(utf8Out)}`);
      assert(utf8Out === "\uFFFD\uFFFD\uFFFD\uFFFD", `invalid UTF-8 replacement mismatch: ${JSON.stringify(utf8Out)}`);
      return "non-image NUL & invalid UTF-8 decoded as text matching upstream Pi";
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
      writeFileSync(join(env.cwd, "corrupt.png"), createHeaderOnlyPng(10, 10).slice(0, 16));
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

    await runScenario("read.image_oversized_gif_resized", async (env) => {
      writeFileSync(join(env.cwd, "big.gif"), createMinimalGif89a(3000, 3000));
      const r = await runToolCalls(bin, env, mock, [{ id: "ri_bgif", name: "read", args: { path: "big.gif" } }], { mode: "json" });
      const out = r.toolTextById.get("ri_bgif") ?? "";
      assert(
        out.includes("Read image file big.gif [image/png]")
          && out.includes("original 3000x3000, displayed at 2000x2000")
          && out.includes("Multiply coordinates by 1.50"),
        `unexpected oversized GIF output: ${out}`,
      );
      assert(countImageBlocks(r.allMessages) === 1, "oversized GIF must emit resized image block on wire");
      const pngPayloads = findImagePayloads(r.allMessages, "image/png");
      assert(pngPayloads.length === 1, "oversized GIF must emit PNG image block on wire");
      const raw = Buffer.from(pngPayloads[0], "base64");
      assertPngMagic(raw, "resized big.gif");
      return "oversized 3000x3000 GIF decoded and Lanczos3-resized to 2000x2000 PNG";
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
      assert(out.includes("Command timed out after 0.35 seconds"), `timeout text mismatch: ${out.slice(-160)}`);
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

    // =========================================================================
    // PARITY P2: READ/WRITE/EDIT/BASH/GREP/FIND/LS DEEP EDGE CASES (24 scenarios)
    // =========================================================================

    await runScenario("read.offset_zero_limit_zero_edges", async (env) => {
      writeFileSync(join(env.cwd, "edge.txt"), "L1\nL2\nL3\nL4\nL5", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_off0", name: "read", args: { path: "edge.txt", offset: 0 } },
        { id: "r_lim0", name: "read", args: { path: "edge.txt", limit: 0 } },
        { id: "r_last", name: "read", args: { path: "edge.txt", offset: 5, limit: 10 } },
        { id: "r_beyond", name: "read", args: { path: "edge.txt", offset: 6 } },
      ]);
      assert(r.toolTextById.get("r_off0") === "L1\nL2\nL3\nL4\nL5", `offset=0 mismatch: ${JSON.stringify(r.toolTextById.get("r_off0"))}`);
      assert(
        r.toolTextById.get("r_lim0") === "\n\n[5 more lines in file. Use offset=1 to continue.]",
        `limit=0 mismatch: ${JSON.stringify(r.toolTextById.get("r_lim0"))}`,
      );
      assert(r.toolTextById.get("r_last") === "L5", `last-line slice mismatch: ${JSON.stringify(r.toolTextById.get("r_last"))}`);
      assert((r.toolTextById.get("r_beyond") ?? "").includes("Offset 6 is beyond end of file (5 lines total)"), `offset past EOF mismatch: ${r.toolTextById.get("r_beyond")}`);
      return "offset=0, limit=0, exact last line, offset past EOF exact";
    });

    await runScenario("read.huge_line_offset_continuation", async (env) => {
      writeFileSync(join(env.cwd, "huge.txt"), `${"A".repeat(60_000)}\nsecond line\nthird line`, "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "r_h1", name: "read", args: { path: "huge.txt", offset: 1, limit: 1 } },
          { id: "r_h2", name: "read", args: { path: "huge.txt", offset: 2 } },
        ],
        { mode: "json" },
      );
      const h1 = r.toolTextById.get("r_h1") ?? "";
      assert(h1.includes("Line 1 is 58.6KB, exceeds 50.0KB limit"), `huge line notice mismatch: ${h1}`);
      assert(h1.includes("sed -n '1p' huge.txt | head -c 51200"), `sed guidance mismatch: ${h1}`);
      const { details: h1Details } = getToolEndDetails(r.jsonEvents, "r_h1");
      const h1Tr = h1Details?.truncation as Record<string, unknown> | undefined;
      assert(h1Tr && h1Tr.firstLineExceedsLimit === true && h1Tr.totalLines === 1 && h1Tr.totalBytes === 60000, `huge line details mismatch: ${JSON.stringify(h1Tr)}`);
      assert(r.toolTextById.get("r_h2") === "second line\nthird line", `offset past huge line mismatch: ${JSON.stringify(r.toolTextById.get("r_h2"))}`);
      return "huge line notice + firstLineExceedsLimit details + offset=2 after huge line OK";
    });

    await runScenario("read.binary_nul_past_head_probe", async (env) => {
      const lateNul = Buffer.concat([
        Buffer.alloc(5000, 0x61),
        Buffer.from([0x00]),
        Buffer.from("tail", "utf8"),
      ]);
      writeFileSync(join(env.cwd, "late.bin"), lateNul);
      const r = await runToolCalls(bin, env, mock, [{ id: "r_late", name: "read", args: { path: "late.bin" } }]);
      const out = r.toolTextById.get("r_late") ?? "";
      assert(!/binary/i.test(out), `late NUL file should decode as text: ${out}`);
      assert(Buffer.byteLength(out, "utf8") === 5005, `late NUL decoded byte length mismatch: ${Buffer.byteLength(out, "utf8")}`);
      assert(out.charCodeAt(5000) === 0, "late NUL was not preserved in decoded text");
      assert(out.endsWith("tail"), `late NUL tail missing: ${JSON.stringify(out.slice(-16))}`);
      return "late NUL past 4096-byte head probe decoded as text matching upstream Pi";
    });

    await runScenario("write.symlink_target_preserved", async (env) => {
      const target = join(env.cwd, "real.txt");
      const link = join(env.cwd, "alias.txt");
      writeFileSync(target, "old-target\n", "utf8");
      symlinkSync("real.txt", link);
      const r = await runToolCalls(bin, env, mock, [
        { id: "w_sym", name: "write", args: { path: "alias.txt", content: "new-via-link\n" } },
      ]);
      assert((r.toolTextById.get("w_sym") ?? "").includes("Successfully wrote"), `symlink write failed: ${r.toolTextById.get("w_sym")}`);
      assert(readFileSync(target, "utf8") === "new-via-link\n", "symlink target content mismatch");
      const st = lstatSync(link);
      assert(st.isSymbolicLink(), "write replaced symlink with regular file");
      assert(readlinkSync(link) === "real.txt", "symlink target changed");
      return "write followed symlink, updated target, preserved link";
    });

    await runScenario("write.readonly_parent_eacces", async (env) => {
      if (process.getuid?.() === 0) {
        throw new SkipScenarioError("running as uid 0 (root bypasses 0555 EACCES)");
      }
      const dir = join(env.cwd, "ro_parent");
      mkdirSync(dir);
      chmodSync(dir, 0o555);
      try {
        const r = await runToolCalls(bin, env, mock, [
          { id: "w_ro", name: "write", args: { path: "ro_parent/new.txt", content: "denied" } },
        ]);
        const out = r.toolTextById.get("w_ro") ?? "";
        assert(out.includes("EACCES"), `expected EACCES for read-only parent: ${out}`);
        assert(!existsSync(join(dir, "new.txt")), "file unexpectedly created in read-only dir");
        return "read-only parent EACCES reported";
      } finally {
        chmodSync(dir, 0o755);
      }
    });

    await runScenario("write.utf8_bom_crlf_exact_bytes", async (env) => {
      const p = join(env.cwd, "bomcrlf.txt");
      const content = "\uFEFFline1\r\ncafé 🚀 日本語\nline3\n";
      const r = await runToolCalls(bin, env, mock, [
        { id: "w_u1", name: "write", args: { path: "bomcrlf.txt", content } },
        { id: "w_u2", name: "write", args: { path: "bomcrlf.txt", content: "plain ascii\n" } },
      ]);
      assert((r.toolTextById.get("w_u1") ?? "").includes("Successfully wrote"), "BOM/CRLF write failed");
      assert((r.toolTextById.get("w_u2") ?? "").includes("Successfully wrote"), "overwrite ASCII failed");
      assert(readFileSync(p).equals(Buffer.from("plain ascii\n", "utf8")), "overwrite did not replace UTF-8 bytes exactly");
      // Separate file retains exact BOM/CRLF/multibyte bytes as written.
      const p2 = join(env.cwd, "bomcrlf2.txt");
      const r2 = await runToolCalls(bin, env, mock, [
        { id: "w_u3", name: "write", args: { path: "bomcrlf2.txt", content } },
      ]);
      assert((r2.toolTextById.get("w_u3") ?? "").includes("Successfully wrote"), "BOM/CRLF second write failed");
      assert(readFileSync(p2).equals(Buffer.from(content, "utf8")), "BOM/CRLF/UTF-8 bytes altered on write");
      return "UTF-8 BOM/CRLF/multibyte exact bytes written and cleanly replaced";
    });

    await runScenario("edit.fuzzy_circled_digit_match", async (env) => {
      const p = join(env.cwd, "circled.txt");
      writeFileSync(p, "title \u2460\ncount \u2461\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e_circ", name: "edit", args: { path: "circled.txt", edits: [{ oldText: "title 1", newText: "title ONE" }] } },
      ]);
      assert((r.toolTextById.get("e_circ") ?? "").includes("Successfully replaced 1 block(s)"), `circled edit failed: ${r.toolTextById.get("e_circ")}`);
      assert(readFileSync(p, "utf8") === "title ONE\ncount \u2461\n", `circled edit content mismatch: ${JSON.stringify(readFileSync(p, "utf8"))}`);
      return "title ① matched by title 1 and untouched ② preserved";
    });

    await runScenario("edit.fuzzy_nfkc_superscript_fullwidth_nfd_chinese", async (env) => {
      writeFileSync(join(env.cwd, "sup.txt"), "area 5m\u00B2\n", "utf8");
      writeFileSync(join(env.cwd, "fw.txt"), "\uFF21\uFF22\uFF23\uFF11\uFF12\uFF13\ncafe\u0301\n", "utf8");
      writeFileSync(join(env.cwd, "zh.txt"), "你好\uFF0C世界\n你好\uFF08世界\uFF09\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e_sup", name: "edit", args: { path: "sup.txt", edits: [{ oldText: "area 5m2", newText: "area 5m^2" }] } },
        { id: "e_fw", name: "edit", args: { path: "fw.txt", edits: [{ oldText: "ABC123\ncafé", newText: "XYZ789\ncoffee" }] } },
        { id: "e_zh", name: "edit", args: { path: "zh.txt", edits: [{ oldText: "你好,世界\n你好(世界)", newText: "你好，pi\n你好(pi)" }] } },
      ]);
      assert((r.toolTextById.get("e_sup") ?? "").includes("Successfully replaced"), `superscript edit failed: ${r.toolTextById.get("e_sup")}`);
      assert(readFileSync(join(env.cwd, "sup.txt"), "utf8") === "area 5m^2\n", "superscript normalization mismatch");
      assert((r.toolTextById.get("e_fw") ?? "").includes("Successfully replaced"), `fullwidth/NFD edit failed: ${r.toolTextById.get("e_fw")}`);
      assert(readFileSync(join(env.cwd, "fw.txt"), "utf8") === "XYZ789\ncoffee\n", "fullwidth/NFD normalization mismatch");
      assert((r.toolTextById.get("e_zh") ?? "").includes("Successfully replaced"), `Chinese punctuation edit failed: ${r.toolTextById.get("e_zh")}`);
      assert(readFileSync(join(env.cwd, "zh.txt"), "utf8") === "你好，pi\n你好(pi)\n", "Chinese punctuation normalization mismatch");
      return "superscript ², fullwidth ABC123, NFD café, Chinese fullwidth punctuation normalized";
    });

    await runScenario("edit.fuzzy_nfkc_duplicate_detection", async (env) => {
      const c = join(env.cwd, "dupcirc.txt");
      const s = join(env.cwd, "dupsup.txt");
      writeFileSync(c, "title \u2460\ntitle 1\n", "utf8");
      writeFileSync(s, "x\u00B2\nx2\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "e_dc", name: "edit", args: { path: "dupcirc.txt", edits: [{ oldText: "title 1", newText: "X" }] } },
        { id: "e_ds", name: "edit", args: { path: "dupsup.txt", edits: [{ oldText: "x2", newText: "Y" }] } },
      ]);
      assert((r.toolTextById.get("e_dc") ?? "").includes("Found 2 occurrences"), `circled duplicate not detected: ${r.toolTextById.get("e_dc")}`);
      assert((r.toolTextById.get("e_ds") ?? "").includes("Found 2 occurrences"), `superscript duplicate not detected: ${r.toolTextById.get("e_ds")}`);
      assert(readFileSync(c, "utf8") === "title \u2460\ntitle 1\n", "circled duplicate file mutated");
      assert(readFileSync(s, "utf8") === "x\u00B2\nx2\n", "superscript duplicate file mutated");
      return "NFKC-equivalent duplicates detected for circled and superscript forms";
    });

    await runScenario("edit.crlf_bom_out_of_order_multi", async (env) => {
      const p = join(env.cwd, "crlfmulti.txt");
      writeFileSync(p, "\uFEFFalpha\r\nbeta\r\ngamma\r\ndelta\r\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e_crlf",
          name: "edit",
          args: {
            path: "crlfmulti.txt",
            edits: [
              { oldText: "delta", newText: "D1\nD2" },
              { oldText: "alpha", newText: "ALPHA" },
              { oldText: "beta", newText: "BETA" },
            ],
          },
        },
      ]);
      assert((r.toolTextById.get("e_crlf") ?? "").includes("Successfully replaced 3 block(s)"), `CRLF out-of-order edit failed: ${r.toolTextById.get("e_crlf")}`);
      const bytes = readFileSync(p);
      assert(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, "BOM lost in out-of-order multi edit");
      assert(
        bytes.toString("utf8") === "\uFEFFALPHA\r\nBETA\r\ngamma\r\nD1\r\nD2\r\n",
        `CRLF out-of-order content mismatch: ${JSON.stringify(bytes.toString("utf8"))}`,
      );
      return "out-of-order multi-edit preserved BOM + CRLF and adapted inserted lines";
    });

    await runScenario("edit.overlap_out_of_order_atomic", async (env) => {
      const p = join(env.cwd, "ovorder.txt");
      const orig = "a\nb\nc\nd\n";
      writeFileSync(p, orig, "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e_ovo",
          name: "edit",
          args: {
            path: "ovorder.txt",
            edits: [
              { oldText: "c\nd\n", newText: "CD\n" },
              { oldText: "b\nc\n", newText: "BC\n" },
            ],
          },
        },
      ]);
      const out = r.toolTextById.get("e_ovo") ?? "";
      assert(out.includes("overlap") && out.includes("edits[1]") && out.includes("edits[0]"), `out-of-order overlap error mismatch: ${out}`);
      assert(readFileSync(p, "utf8") === orig, "file mutated on out-of-order overlap");
      return "overlap detected regardless of input order and left file untouched";
    });

    await runScenario("edit.multi_edit_mixed_exact_fuzzy", async (env) => {
      const p = join(env.cwd, "mixfuzzy.txt");
      writeFileSync(p, "const a = 'exact';\nconsole.log(\u2018hi\u2019);\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e_mix",
          name: "edit",
          args: {
            path: "mixfuzzy.txt",
            edits: [
              { oldText: "const a = 'exact';", newText: "const a = 'changed';" },
              { oldText: "console.log('hi');", newText: "console.log('bye');" },
            ],
          },
        },
      ]);
      assert((r.toolTextById.get("e_mix") ?? "").includes("Successfully replaced 2 block(s)"), `mixed exact/fuzzy multi-edit failed: ${r.toolTextById.get("e_mix")}`);
      assert(readFileSync(p, "utf8") === "const a = 'changed';\nconsole.log('bye');\n", `mixed exact/fuzzy content mismatch: ${JSON.stringify(readFileSync(p, "utf8"))}`);
      return "multi-edit mixed exact + fuzzy matched both blocks in one call";
    });

    await runScenario("edit.parallel_same_file_aliases_no_lost_updates", async (env) => {
      mkdirSync(join(env.cwd, "sub"));
      const p = join(env.cwd, "shared.txt");
      writeFileSync(p, Array.from({ length: 8 }, (_, i) => `slot-${i}=OLD`).join("\n") + "\n", "utf8");
      const calls: ToolCallSpec[] = [];
      for (let i = 0; i < 8; i++) {
        const relPath = i % 2 === 0 ? "shared.txt" : "sub/../shared.txt";
        calls.push({
          id: `e_par_${i}`,
          name: "edit",
          args: { path: relPath, edits: [{ oldText: `slot-${i}=OLD`, newText: `slot-${i}=DONE` }] },
        });
      }
      const r = await runToolCalls(bin, env, mock, calls);
      for (let i = 0; i < 8; i++) {
        assert((r.toolTextById.get(`e_par_${i}`) ?? "").includes("Successfully replaced 1 block(s)"), `edit ${i} failed: ${r.toolTextById.get(`e_par_${i}`)}`);
      }
      const after = readFileSync(p, "utf8");
      for (let i = 0; i < 8; i++) {
        assert(after.includes(`slot-${i}=DONE`), `lost update for slot-${i}: ${after}`);
        assert(!after.includes(`slot-${i}=OLD`), `stale old value for slot-${i}: ${after}`);
      }
      return "8 same-file edit calls (direct + sub/../ alias) applied with zero lost updates";
    });

    await runScenario("write.parallel_same_file_aliases_serialized", async (env) => {
      mkdirSync(join(env.cwd, "sub"));
      const p = join(env.cwd, "wshared.txt");
      const calls: ToolCallSpec[] = [];
      for (let i = 0; i < 6; i++) {
        const relPath = i % 2 === 0 ? "wshared.txt" : "sub/../wshared.txt";
        calls.push({ id: `w_par_${i}`, name: "write", args: { path: relPath, content: `version-${i}\n` } });
      }
      const r = await runToolCalls(bin, env, mock, calls);
      for (let i = 0; i < 6; i++) {
        assert((r.toolTextById.get(`w_par_${i}`) ?? "").includes("Successfully wrote"), `write ${i} failed: ${r.toolTextById.get(`w_par_${i}`)}`);
      }
      const after = readFileSync(p, "utf8");
      assert(/^version-[0-5]\n$/.test(after), `write calls interleaved/corrupted same file: ${JSON.stringify(after)}`);
      return `6 same-file write calls serialized cleanly to ${JSON.stringify(after)}`;
    });

    await runScenario("edit_write.same_file_batch_combined", async (env) => {
      const p = join(env.cwd, "combo.txt");
      writeFileSync(p, "slot-0=OLD\nslot-1=OLD\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "c_e0", name: "edit", args: { path: "combo.txt", edits: [{ oldText: "slot-0=OLD", newText: "slot-0=DONE" }] } },
        { id: "c_w", name: "write", args: { path: "combo.txt", content: "slot-0=DONE\nslot-1=OLD\nslot-2=NEW\n" } },
        { id: "c_e1", name: "edit", args: { path: "combo.txt", edits: [{ oldText: "slot-1=OLD", newText: "slot-1=DONE" }] } },
        { id: "c_e2", name: "edit", args: { path: "combo.txt", edits: [{ oldText: "slot-2=NEW", newText: "slot-2=FINAL" }] } },
      ]);
      assert((r.toolTextById.get("c_e0") ?? "").includes("Successfully replaced"), "combo edit0 failed");
      assert((r.toolTextById.get("c_w") ?? "").includes("Successfully wrote"), "combo write failed");
      assert((r.toolTextById.get("c_e1") ?? "").includes("Successfully replaced"), "combo edit1 failed");
      assert((r.toolTextById.get("c_e2") ?? "").includes("Successfully replaced"), "combo edit2 failed");
      assert(readFileSync(p, "utf8") === "slot-0=DONE\nslot-1=DONE\nslot-2=FINAL\n", `combo final mismatch: ${JSON.stringify(readFileSync(p, "utf8"))}`);
      return "mixed edit/write same-file batch produced deterministic serialized result";
    });

    await runScenario("bash.details_totalbytes_utf8_and_invalid", async (env) => {
      const validCmd = "python3 -c \"import sys; sys.stdout.buffer.write((b'\\xf0\\x9f\\x98\\x80\\n') * 2500)\"";
      const mixedCmd = "python3 -c \"import sys; sys.stdout.buffer.write((b'\\xe2\\x82\\xac\\xff\\n') * 2500)\"";
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "b_tb_valid", name: "bash", args: { command: validCmd } },
          { id: "b_tb_mixed", name: "bash", args: { command: mixedCmd } },
        ],
        { mode: "json", timeoutMs: 30_000 },
      );
      const vDet = getToolEndDetails(r.jsonEvents, "b_tb_valid").details;
      const vTr = vDet?.truncation as Record<string, unknown> | undefined;
      assert(vTr && vTr.totalLines === 2500 && vTr.totalBytes === 12500, `multibyte UTF-8 totalBytes mismatch: ${JSON.stringify(vTr)}`);
      const fpV = vDet?.fullOutputPath;
      assert(typeof fpV === "string" && existsSync(fpV), `multibyte spill missing: ${String(fpV)}`);
      spillFilesToClean.add(fpV);
      const mDet = getToolEndDetails(r.jsonEvents, "b_tb_mixed").details;
      const mTr = mDet?.truncation as Record<string, unknown> | undefined;
      assert(mTr && mTr.totalLines === 2500 && mTr.totalBytes === 17500, `mixed invalid UTF-8 totalBytes mismatch (expected 2500*7=17500): ${JSON.stringify(mTr)}`);
      const fpM = mDet?.fullOutputPath;
      assert(typeof fpM === "string" && existsSync(fpM), `mixed invalid spill missing: ${String(fpM)}`);
      spillFilesToClean.add(fpM);
      assert((r.toolTextById.get("b_tb_mixed") ?? "").includes("Showing lines 501-2500 of 2500"), `mixed output notice mismatch: ${r.toolTextById.get("b_tb_mixed")}`);
      return "bash details.totalBytes uses decoded UTF-8 bytes (emoji 12500, invalid-expanded 17500)";
    });

    await runScenario("bash.details_invalid_utf8_expansion_bytecap", async (env) => {
      const cmd = "python3 -c \"import sys; sys.stdout.buffer.write(bytes([0xff]) * 40000)\"";
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [{ id: "b_expand", name: "bash", args: { command: cmd } }],
        { mode: "json", timeoutMs: 30_000 },
      );
      const { details } = getToolEndDetails(r.jsonEvents, "b_expand");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      assert(tr && tr.truncated === true && tr.truncatedBy === "bytes", `expected byte truncation from decoded expansion: ${JSON.stringify(tr)}`);
      assert(tr.totalBytes === 120000 && tr.totalLines === 1, `decoded expansion totals mismatch: ${JSON.stringify(tr)}`);
      assert(tr.lastLinePartial === true, `expected partial last line: ${JSON.stringify(tr)}`);
      const fp = details?.fullOutputPath;
      assert(typeof fp === "string" && existsSync(fp), `expansion spill missing: ${String(fp)}`);
      spillFilesToClean.add(fp);
      const out = r.toolTextById.get("b_expand") ?? "";
      assert(out.includes("Showing last 50.0KB of line 1."), `expansion notice mismatch: ${out.slice(-160)}`);
      return "raw 40KB invalid bytes -> 120KB decoded totalBytes triggers byte-cap spill";
    });

    await runScenario("grep.regex_brace_quantifiers", async (env) => {
      writeFileSync(
        join(env.cwd, "q.txt"),
        ["aa", "aaa", "aaaa", "a", "b", "bb", "bbb", "c", "ccc", "cccc", "abab", "ababab"].join("\n"),
        "utf8",
      );
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "g_brace_lazy", name: "grep", args: { pattern: "^a{2,3}?$", path: "q.txt" } },
          { id: "g_brace_exact", name: "grep", args: { pattern: "^b{2}$", path: "q.txt" } },
          { id: "g_brace_open", name: "grep", args: { pattern: "^c{2,}$", path: "q.txt" } },
          { id: "g_brace_group", name: "grep", args: { pattern: "^(ab){2,3}?$", path: "q.txt" } },
        ],
        { mode: "json" },
      );
      assert(
        r.toolTextById.get("g_brace_lazy") === "q.txt:1: aa\nq.txt:2: aaa",
        `a{2,3}? mismatch: ${JSON.stringify(r.toolTextById.get("g_brace_lazy"))}`,
      );
      assert(r.toolTextById.get("g_brace_exact") === "q.txt:6: bb", `b{2} mismatch: ${JSON.stringify(r.toolTextById.get("g_brace_exact"))}`);
      assert(
        r.toolTextById.get("g_brace_open") === "q.txt:9: ccc\nq.txt:10: cccc",
        `c{2,} mismatch: ${JSON.stringify(r.toolTextById.get("g_brace_open"))}`,
      );
      assert(
        r.toolTextById.get("g_brace_group") === "q.txt:11: abab\nq.txt:12: ababab",
        `(ab){2,3}? mismatch: ${JSON.stringify(r.toolTextById.get("g_brace_group"))}`,
      );
      return "brace quantifiers {2,3}?, {2}, {2,} and grouped {2,3}? match/exclude correctly";
    });

    await runScenario("grep.regex_hex_escape_valid_and_invalid", async (env) => {
      writeFileSync(join(env.cwd, "hex.txt"), "A is 0x41\nB is 0x42\n", "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "g_hex41", name: "grep", args: { pattern: "\\x41", path: "hex.txt" } },
          { id: "g_hex42", name: "grep", args: { pattern: "\\x42", path: "hex.txt" } },
          { id: "g_hex_bare", name: "grep", args: { pattern: "\\x", path: "hex.txt" } },
          { id: "g_hex_short", name: "grep", args: { pattern: "\\x4", path: "hex.txt" } },
          { id: "g_hex_bad", name: "grep", args: { pattern: "\\x4G", path: "hex.txt" } },
        ],
        { mode: "json" },
      );
      assert(r.toolTextById.get("g_hex41") === "hex.txt:1: A is 0x41", `\\x41 mismatch: ${JSON.stringify(r.toolTextById.get("g_hex41"))}`);
      assert(r.toolTextById.get("g_hex42") === "hex.txt:2: B is 0x42", `\\x42 mismatch: ${JSON.stringify(r.toolTextById.get("g_hex42"))}`);
      for (const id of ["g_hex_bare", "g_hex_short", "g_hex_bad"]) {
        const { event } = getToolEndDetails(r.jsonEvents, id);
        assert(event.isError === true, `${id}: expected isError=true`);
        assert((r.toolTextById.get(id) ?? "").includes("regex parse error"), `${id}: missing regex parse error: ${r.toolTextById.get(id)}`);
      }
      return "\\x41/\\x42 match hex bytes; bare \\x, \\x4, \\x4G rejected";
    });

    await runScenario("read.image_corrupt_png_plausible_header_omitted", async (env) => {
      writeFileSync(join(env.cwd, "header-only.png"), createHeaderOnlyPng(10, 10));
      const r = await runToolCalls(bin, env, mock, [{ id: "ri_hp", name: "read", args: { path: "header-only.png" } }], { mode: "json" });
      const out = r.toolTextById.get("ri_hp") ?? "";
      assert(out.includes("Read image file header-only.png [image/png]") && out.includes("[Image omitted:"), `corrupt header PNG not omitted: ${out}`);
      assert(countImageBlocks(r.allMessages) === 0, "header-only PNG emitted image block on wire");
      const { event } = getToolEndDetails(r.jsonEvents, "ri_hp");
      const resultContent = (event.result as Record<string, unknown> | undefined)?.content;
      assert(
        !Array.isArray(resultContent) || !resultContent.some((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "image"),
        "corrupt header PNG tool_execution_end contained image block",
      );
      return "plausible-header corrupt PNG rejected before fast path";
    });

    await runScenario("read.image_corrupt_jpeg_plausible_header_omitted", async (env) => {
      writeFileSync(join(env.cwd, "header-only.jpg"), createCorruptJpegHeader(10, 10));
      const r = await runToolCalls(bin, env, mock, [{ id: "ri_hj", name: "read", args: { path: "header-only.jpg" } }], { mode: "json" });
      const out = r.toolTextById.get("ri_hj") ?? "";
      assert(out.includes("Read image file header-only.jpg [image/jpeg]") && out.includes("[Image omitted:"), `corrupt header JPEG not omitted: ${out}`);
      assert(countImageBlocks(r.allMessages) === 0, "header-only JPEG emitted image block on wire");
      const { event } = getToolEndDetails(r.jsonEvents, "ri_hj");
      const resultContent = (event.result as Record<string, unknown> | undefined)?.content;
      assert(
        !Array.isArray(resultContent) || !resultContent.some((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "image"),
        "corrupt header JPEG tool_execution_end contained image block",
      );
      return "plausible-header corrupt JPEG rejected before fast path";
    });

    await runScenario("read.image_corrupt_gif_and_webp_plausible_headers_omitted", async (env) => {
      writeFileSync(join(env.cwd, "header-only.gif"), createCorruptGifHeader(10, 10));
      const truncatedWebp = createMinimalWebpVp8l(4, 3).slice(0, 25);
      writeFileSync(join(env.cwd, "truncated.webp"), truncatedWebp);
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "ri_hg", name: "read", args: { path: "header-only.gif" } },
          { id: "ri_hw", name: "read", args: { path: "truncated.webp" } },
        ],
        { mode: "json" },
      );
      const gifOut = r.toolTextById.get("ri_hg") ?? "";
      const webpOut = r.toolTextById.get("ri_hw") ?? "";
      assert(gifOut.includes("Read image file header-only.gif [image/gif]") && gifOut.includes("[Image omitted:"), `corrupt GIF not omitted: ${gifOut}`);
      assert(webpOut.includes("Read image file truncated.webp [image/webp]") && webpOut.includes("[Image omitted:"), `corrupt WebP not omitted: ${webpOut}`);
      assert(countImageBlocks(r.allMessages) === 0, "corrupt GIF/WebP emitted image block on wire");
      for (const id of ["ri_hg", "ri_hw"]) {
        const { event } = getToolEndDetails(r.jsonEvents, id);
        const resultContent = (event.result as Record<string, unknown> | undefined)?.content;
        assert(
          !Array.isArray(resultContent) || !resultContent.some((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "image"),
          `${id}: corrupt image tool_execution_end contained image block`,
        );
      }
      return "plausible-header corrupt GIF and truncated WebP rejected before fast path";
    });

    await runScenario("find.gitignore_negation_deep_hidden_and_limit_details", async (env) => {
      mkdirSync(join(env.cwd, "deep/sub"), { recursive: true });
      writeFileSync(join(env.cwd, ".gitignore"), "*.txt\n", "utf8");
      writeFileSync(join(env.cwd, "deep/sub/.gitignore"), "!important.txt\n!.hidden.txt\n", "utf8");
      writeFileSync(join(env.cwd, "deep/sub/important.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "deep/sub/drop.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "deep/sub/.hidden.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "deep/sub/.hidden"), "", "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "f_neg", name: "find", args: { pattern: "*.txt" } },
          { id: "f_hid", name: "find", args: { pattern: "**/.hidden" } },
          { id: "f_lim", name: "find", args: { pattern: "*.txt", limit: 1 } },
        ],
        { mode: "json" },
      );
      const negLines = (r.toolTextById.get("f_neg") ?? "").split("\n").filter((l) => l.length > 0).sort();
      assert(
        JSON.stringify(negLines) === JSON.stringify(["deep/sub/.hidden.txt", "deep/sub/important.txt"]),
        `deep negation mismatch: ${JSON.stringify(negLines)}`,
      );
      assert(r.toolTextById.get("f_hid") === "deep/sub/.hidden", `hidden dotfile find mismatch: ${JSON.stringify(r.toolTextById.get("f_hid"))}`);
      const limDet = getToolEndDetails(r.jsonEvents, "f_lim").details;
      assert(limDet?.resultLimitReached === 1, `find limit details mismatch: ${JSON.stringify(limDet)}`);
      return "deep nested .gitignore negation re-included files + hidden dotfile found + limit metadata verified";
    });

    await runScenario("ls.hidden_dotfiles_entry_limit_details", async (env) => {
      const dir = join(env.cwd, "ldot");
      mkdirSync(dir);
      writeFileSync(join(dir, ".alpha"), "", "utf8");
      writeFileSync(join(dir, ".hidden"), "", "utf8");
      mkdirSync(join(dir, "adir"));
      writeFileSync(join(dir, "Beta.txt"), "", "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "l_dot_lim", name: "ls", args: { path: "ldot", limit: 2 } },
          { id: "l_dot_all", name: "ls", args: { path: "ldot", limit: 4 } },
        ],
        { mode: "json" },
      );
      assert(
        r.toolTextById.get("l_dot_lim") === ".alpha\n.hidden\n\n[2 entries limit reached. Use limit=4 for more]",
        `ls hidden+limit mismatch: ${JSON.stringify(r.toolTextById.get("l_dot_lim"))}`,
      );
      assert(
        r.toolTextById.get("l_dot_all") === ".alpha\n.hidden\nadir/\nBeta.txt",
        `ls hidden sort mismatch: ${JSON.stringify(r.toolTextById.get("l_dot_all"))}`,
      );
      const limDet = getToolEndDetails(r.jsonEvents, "l_dot_lim").details;
      assert(limDet?.entryLimitReached === 2 && !limDet?.truncation, `ls hidden limit details mismatch: ${JSON.stringify(limDet)}`);
      const allDet = getToolEndDetails(r.jsonEvents, "l_dot_all").details;
      assert(!allDet || allDet.entryLimitReached === undefined, `ls exact limit unexpectedly reported metadata: ${JSON.stringify(allDet)}`);
      return "ls dotfiles sorted first, directory slash, entryLimitReached=2 metadata exact";
    });

    await runScenario("grep.regex_redos_quantifier_zero_width_class_hex_reversed_brace", async (env) => {
      writeFileSync(join(env.cwd, "redos.txt"), `${"a".repeat(24)}b`, "utf8");
      writeFileSync(join(env.cwd, "q65.txt"), "a".repeat(65), "utf8");
      writeFileSync(join(env.cwd, "zw.txt"), "a\n", "utf8");
      writeFileSync(join(env.cwd, "cls.txt"), "A\nx\n4\n1\n", "utf8");
      const redosPattern = `^${"a{0,1}".repeat(24)}$`;
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "g_rd", name: "grep", args: { pattern: redosPattern, path: "redos.txt" } },
          { id: "g_65", name: "grep", args: { pattern: "^(a){65,}$", path: "q65.txt" } },
          { id: "g_zw", name: "grep", args: { pattern: "^(a?){2}$", path: "zw.txt" } },
          { id: "g_cls", name: "grep", args: { pattern: "[\\x41]", path: "cls.txt" } },
          { id: "g_rev", name: "grep", args: { pattern: "a{2,1}", path: "cls.txt" } },
        ],
        { mode: "json" },
      );
      assert(r.toolTextById.get("g_rd") === "No matches found", `ReDoS pattern mismatch: ${JSON.stringify(r.toolTextById.get("g_rd"))}`);
      assert((r.toolTextById.get("g_65") ?? "").startsWith("q65.txt:1: aaaaaaaaaa"), `65+ group quantifier mismatch: ${JSON.stringify(r.toolTextById.get("g_65"))}`);
      assert(r.toolTextById.get("g_zw") === "zw.txt:1: a", `zero-width group mismatch: ${JSON.stringify(r.toolTextById.get("g_zw"))}`);
      assert(r.toolTextById.get("g_cls") === "cls.txt:1: A", `class hex escape mismatch: ${JSON.stringify(r.toolTextById.get("g_cls"))}`);
      const revEvent = getToolEndDetails(r.jsonEvents, "g_rev").event;
      assert(revEvent.isError === true, "reversed brace range must error");
      assert((r.toolTextById.get("g_rev") ?? "").includes("regex parse error"), `reversed brace parse error missing: ${r.toolTextById.get("g_rev")}`);
      return "ReDoS bounded + 65+ group + zero-width group + [\\x41] + a{2,1} rejection";
    });

    await runScenario("edit.fuzzy_nfkc_subscript_duplicate", async (env) => {
      writeFileSync(join(env.cwd, "dup.txt"), "H\u2093\nHx\n", "utf8");
      const r1 = await runToolCalls(bin, env, mock, [
        { id: "e_sub_dup", name: "edit", args: { path: "dup.txt", edits: [{ oldText: "Hx", newText: "Z" }] } },
      ]);
      assert(/Found 2 occurrences/.test(r1.toolTextById.get("e_sub_dup") ?? ""), `subscript duplicate not detected: ${r1.toolTextById.get("e_sub_dup")}`);

      writeFileSync(join(env.cwd, "one.txt"), "H\u2093\n", "utf8");
      const r2 = await runToolCalls(bin, env, mock, [
        { id: "e_sub_one", name: "edit", args: { path: "one.txt", edits: [{ oldText: "Hx", newText: "Z" }] } },
      ]);
      assert((r2.toolTextById.get("e_sub_one") ?? "").includes("Successfully replaced"), `subscript edit failed: ${r2.toolTextById.get("e_sub_one")}`);
      assert(readFileSync(join(env.cwd, "one.txt"), "utf8") === "Z\n", "subscript edit content mismatch");
      return "Hₓ normalizes to Hx: duplicate detection + single edit OK";
    });

    await runScenario("bash.utf8_maximal_subpart_boundary", async (env) => {
      const command = "head -c 51196 /dev/zero | tr '\\0' 'a'; printf '\\342\\202'";
      const r = await runToolCalls(bin, env, mock, [
        { id: "b_u8", name: "bash", args: { command } },
      ]);
      const out = r.toolTextById.get("b_u8") ?? "";
      assert(!out.includes("Full output"), `unexpected spill notice: ${out.slice(-200)}`);
      assert(!out.includes("limit)"), `unexpected truncation notice: ${out.slice(-200)}`);
      assert(out.length === 51197, `decoded string length mismatch: ${out.length}`);
      assert(Buffer.byteLength(out, "utf8") === 51199, `decoded byte length mismatch: ${Buffer.byteLength(out, "utf8")}`);
      assert(out.endsWith("\uFFFD"), "incomplete E2 82 should decode to one U+FFFD at EOF");
      return "51196 ASCII + incomplete E2 82 => 51199 decoded bytes with no spill/truncation";
    });

    await runScenario("read.image_adam7_png_and_progressive_jpeg_accepted", async (env) => {
      const adam7 = Buffer.from(createAdam7Png(1, 1));
      const progressive = Buffer.from(createMinimalProgressiveJpeg(10, 10));
      writeFileSync(join(env.cwd, "adam7.png"), adam7);
      writeFileSync(join(env.cwd, "progressive.jpg"), progressive);
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "ri_adam7", name: "read", args: { path: "adam7.png" } },
          { id: "ri_prog", name: "read", args: { path: "progressive.jpg" } },
        ],
        { mode: "json" },
      );
      const pngOut = r.toolTextById.get("ri_adam7") ?? "";
      const jpgOut = r.toolTextById.get("ri_prog") ?? "";
      assert(pngOut.includes("Read image file adam7.png [image/png]") && !pngOut.includes("[Image omitted:"), `valid Adam7 PNG rejected: ${pngOut}`);
      assert(jpgOut.includes("Read image file progressive.jpg [image/jpeg]") && !jpgOut.includes("[Image omitted:"), `valid progressive JPEG rejected: ${jpgOut}`);
      const pngPayloads = findImagePayloads(r.allMessages, "image/png");
      const jpgPayloads = findImagePayloads(r.allMessages, "image/jpeg");
      assert(pngPayloads.length === 1 && Buffer.from(pngPayloads[0], "base64").equals(adam7), `Adam7 PNG payload mismatch: ${pngPayloads.length}`);
      assert(jpgPayloads.length === 1 && Buffer.from(jpgPayloads[0], "base64").equals(progressive), `progressive JPEG payload mismatch: ${jpgPayloads.length}`);
      return "valid Adam7 PNG + progressive SOF2 JPEG accepted untouched on fast path";
    });

    await runScenario("read.image_vp8x_only_webp_and_empty_subblock_gif_omitted", async (env) => {
      writeFileSync(join(env.cwd, "vp8x-only.webp"), createVp8xOnlyWebp(10, 10));
      writeFileSync(join(env.cwd, "empty-subblocks.gif"), createEmptySubblockGif(10, 10));
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "ri_vp8x", name: "read", args: { path: "vp8x-only.webp" } },
          { id: "ri_egif", name: "read", args: { path: "empty-subblocks.gif" } },
        ],
        { mode: "json" },
      );
      const webpOut = r.toolTextById.get("ri_vp8x") ?? "";
      const gifOut = r.toolTextById.get("ri_egif") ?? "";
      assert(webpOut.includes("Read image file vp8x-only.webp [image/webp]") && webpOut.includes("[Image omitted:"), `VP8X-only WebP not omitted: ${webpOut}`);
      assert(gifOut.includes("Read image file empty-subblocks.gif [image/gif]") && gifOut.includes("[Image omitted:"), `empty-subblock GIF not omitted: ${gifOut}`);
      assert(countImageBlocks(r.allMessages) === 0, "corrupt VP8X-only WebP / empty-subblock GIF emitted image block on wire");
      return "VP8X-only WebP and zero-data-subblock GIF rejected";
    });

    // =========================================================================
    // PARITY P3: LIVE TOOL EDGE CASES + LIVE ABORT WIRING (24 scenarios)
    // =========================================================================

    await runScenario("read.negative_fractional_ranges", async (env) => {
      writeFileSync(join(env.cwd, "four.txt"), "one\ntwo\nthree\nfour", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_neg_lim", name: "read", args: { path: "four.txt", limit: -1 } },
        { id: "r_frac_off", name: "read", args: { path: "four.txt", offset: 2.5, limit: 1 } },
        { id: "r_frac_lim", name: "read", args: { path: "four.txt", offset: 1, limit: 1.5 } },
        { id: "r_neg_off", name: "read", args: { path: "four.txt", offset: -2, limit: 2 } },
      ]);
      assert(
        r.toolTextById.get("r_neg_lim") === "one\ntwo\nthree\n\n[5 more lines in file. Use offset=0 to continue.]",
        `limit -1 mismatch: ${JSON.stringify(r.toolTextById.get("r_neg_lim"))}`,
      );
      // The upstream read-streaming reference slices at integer indices and
      // computes continuation notices from the original fractional bounds.
      assert(
        r.toolTextById.get("r_frac_off") === "two\n\n[1.5 more lines in file. Use offset=3.5 to continue.]",
        `offset 2.5 mismatch: ${JSON.stringify(r.toolTextById.get("r_frac_off"))}`,
      );
      assert(
        r.toolTextById.get("r_frac_lim") === "one\n\n[2.5 more lines in file. Use offset=2.5 to continue.]",
        `limit 1.5 mismatch: ${JSON.stringify(r.toolTextById.get("r_frac_lim"))}`,
      );
      assert(
        r.toolTextById.get("r_neg_off") === "one\ntwo\n\n[2 more lines in file. Use offset=3 to continue.]",
        `offset -2 mismatch: ${JSON.stringify(r.toolTextById.get("r_neg_off"))}`,
      );
      return "negative and fractional ranges preserved slice output and continuation bounds";
    });

    await runScenario("read.negative_sub_one_limit_empty_selection", async (env) => {
      writeFileSync(join(env.cwd, "four.txt"), "one\ntwo\nthree\nfour", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_neg_half", name: "read", args: { path: "four.txt", offset: 1, limit: -0.5 } },
        { id: "r_neg_off_half", name: "read", args: { path: "four.txt", offset: 2, limit: -1.5 } },
        { id: "r_huge_off", name: "read", args: { path: "four.txt", offset: 1e30 } },
      ]);
      assert(
        r.toolTextById.get("r_neg_half") === "\n\n[4.5 more lines in file. Use offset=0.5 to continue.]",
        `offset=1 limit=-0.5 mismatch: ${JSON.stringify(r.toolTextById.get("r_neg_half"))}`,
      );
      assert(
        r.toolTextById.get("r_neg_off_half") === "\n\n[4.5 more lines in file. Use offset=0.5 to continue.]",
        `offset=2 limit=-1.5 mismatch: ${JSON.stringify(r.toolTextById.get("r_neg_off_half"))}`,
      );
      const huge = r.toolTextById.get("r_huge_off") ?? "";
      assert(huge.includes("is beyond end of file (4 lines total)"), `huge offset must fail cleanly: ${JSON.stringify(huge)}`);
      return "negative fractional bounds selected no lines and retained their continuation; huge offsets failed cleanly";
    });

    await runScenario("read.empty_file_limit_fractional", async (env) => {
      writeFileSync(join(env.cwd, "empty.txt"), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_e1", name: "read", args: { path: "empty.txt", offset: 1 } },
        { id: "r_e2", name: "read", args: { path: "empty.txt", offset: 2 } },
        { id: "r_e0", name: "read", args: { path: "empty.txt", limit: 0 } },
        { id: "r_e15", name: "read", args: { path: "empty.txt", offset: 1.5 } },
      ]);
      const e1 = r.toolTextById.get("r_e1") ?? "";
      assert(e1 === "" || e1 === "(no tool output)", `empty offset1 mismatch: ${JSON.stringify(e1)}`);
      assert(
        (r.toolTextById.get("r_e2") ?? "").includes("Offset 2 is beyond end of file (1 lines total)"),
        `empty offset2 mismatch: ${JSON.stringify(r.toolTextById.get("r_e2"))}`,
      );
      assert(
        r.toolTextById.get("r_e0") === "\n\n[1 more lines in file. Use offset=1 to continue.]",
        `empty limit0 mismatch: ${JSON.stringify(r.toolTextById.get("r_e0"))}`,
      );
      const e15 = r.toolTextById.get("r_e15") ?? "";
      assert(e15 === "" || e15 === "(no tool output)", `empty offset1.5 mismatch: ${JSON.stringify(e15)}`);
      return "empty file offset/limit matches split(\"\\n\") reference";
    });

    await runScenario("read.crlf_bom_chunk_offset_boundary", async (env) => {
      const lines: string[] = [];
      for (let i = 1; i <= 2500; i++) lines.push(`L${i}:${"é".repeat(30)}`);
      const content = `\uFEFF${lines.join("\r\n")}`;
      writeFileSync(join(env.cwd, "big.txt"), content, "utf8");
      assert(Buffer.byteLength(content, "utf8") > 128 * 1024, "fixture must exceed two 64KB chunks");
      const r = await runToolCalls(bin, env, mock, [
        { id: "r_b1", name: "read", args: { path: "big.txt", offset: 1, limit: 1 } },
        { id: "r_b2", name: "read", args: { path: "big.txt", offset: 1799, limit: 2 } },
        { id: "r_b3", name: "read", args: { path: "big.txt", offset: 2500, limit: 1 } },
      ]);
      assert(
        r.toolTextById.get("r_b1") ===
          `\uFEFFL1:${"é".repeat(30)}\r\n\n[2499 more lines in file. Use offset=2 to continue.]`,
        `BOM line mismatch: ${JSON.stringify(r.toolTextById.get("r_b1"))}`,
      );
      assert(
        r.toolTextById.get("r_b2") ===
          `L1799:${"é".repeat(30)}\r\nL1800:${"é".repeat(30)}\r\n\n[700 more lines in file. Use offset=1801 to continue.]`,
        `chunk boundary mismatch: ${JSON.stringify(r.toolTextById.get("r_b2"))}`,
      );
      assert(
        r.toolTextById.get("r_b3") === `L2500:${"é".repeat(30)}`,
        `last line mismatch: ${JSON.stringify(r.toolTextById.get("r_b3"))}`,
      );
      return "BOM + CRLF + multibyte offsets across 64KB chunk boundary exact";
    });

    await runScenario("write.parent_component_is_file_error", async (env) => {
      writeFileSync(join(env.cwd, "blocker"), "keep-me\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "w_pf", name: "write", args: { path: "blocker/child.txt", content: "nope" } },
      ]);
      const out = r.toolTextById.get("w_pf") ?? "";
      assert(out.includes("Failed to create parent directory") || out.includes("ENOTDIR"), `expected parent dir failure: ${out}`);
      assert(readFileSync(join(env.cwd, "blocker"), "utf8") === "keep-me\n", "blocker file was modified");
      assert(!existsSync(join(env.cwd, "blocker", "child.txt")), "child file unexpectedly created");
      return "regular-file parent component rejected cleanly";
    });

    await runScenario("write.overwrite_preserves_mode", async (env) => {
      const p = join(env.cwd, "mode.txt");
      writeFileSync(p, "old\n", "utf8");
      chmodSync(p, 0o640);
      const r = await runToolCalls(bin, env, mock, [
        { id: "w_mode", name: "write", args: { path: "mode.txt", content: "new-content\n" } },
      ]);
      assert((r.toolTextById.get("w_mode") ?? "").includes("Successfully wrote"), "write failed");
      assert(readFileSync(p, "utf8") === "new-content\n", "content mismatch");
      assert((lstatSync(p).mode & 0o777) === 0o640, `file mode changed: ${(lstatSync(p).mode & 0o777).toString(8)}`);
      return "overwriting existing file preserves 0640 mode";
    });

    await runScenario("write.unicode_path_and_content", async (env) => {
      const rel = "dir/会議\u3000ノート.txt";
      const content = "\uFEFFcafé 🚀 日本語\r\nline 2\n";
      const r = await runToolCalls(bin, env, mock, [
        { id: "w_u", name: "write", args: { path: rel, content } },
      ]);
      assert((r.toolTextById.get("w_u") ?? "").includes(`Successfully wrote to ${rel}`), `unicode write msg: ${r.toolTextById.get("w_u")}`);
      assert(readFileSync(join(env.cwd, rel)).equals(Buffer.from(content, "utf8")), "unicode path/content bytes mismatch");
      return "U+3000 path + BOM/emoji/CRLF content exact bytes";
    });

    await runScenario("edit.crlf_multi_hunk_patch_details", async (env) => {
      const p = join(env.cwd, "win.txt");
      const lines = Array.from({ length: 40 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}`);
      lines[1] = "alpha";
      lines[34] = "omega";
      const orig = `\uFEFF${lines.join("\r\n")}\r\n`;
      writeFileSync(p, orig, "utf8");
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          {
            id: "e_crlf_hunks",
            name: "edit",
            args: {
              path: "win.txt",
              edits: [
                { oldText: "omega", newText: "OMEGA" },
                { oldText: "alpha", newText: "ALPHA" },
              ],
            },
          },
        ],
        { mode: "json" },
      );
      assert((r.toolTextById.get("e_crlf_hunks") ?? "").includes("Successfully replaced 2 block(s)"), "CRLF multi-hunk edit failed");
      const bytes = readFileSync(p);
      assert(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, "BOM lost");
      const text = bytes.toString("utf8");
      assert(text.includes("\uFEFFline-01\r\nALPHA\r\n"), "CRLF first hunk mismatch");
      assert(text.includes("line-34\r\nOMEGA\r\nline-36"), "CRLF second hunk mismatch");
      const { event, details } = getToolEndDetails(r.jsonEvents, "e_crlf_hunks");
      assert(event.isError === false, "edit unexpectedly errored");
      const diff = typeof details?.diff === "string" ? details.diff : "";
      const patch = typeof details?.patch === "string" ? details.patch : "";
      assert(details?.firstChangedLine === 2, `firstChangedLine mismatch: ${JSON.stringify(details?.firstChangedLine)}`);
      assert(diff.includes("ALPHA") && diff.includes("OMEGA") && diff.includes("..."), `CRLF diff mismatch: ${diff}`);
      assert((patch.match(/^@@/gm) ?? []).length >= 2, `expected two patch hunks: ${patch}`);
      return "CRLF+BOM multi-hunk diff/patch metadata and bytes preserved";
    });

    await runScenario("edit.fuzzy_nbsp_dash_multiline_edits", async (env) => {
      const p = join(env.cwd, "fuzzy.txt");
      writeFileSync(p, "keep\nrange 1\u20132\u00A0units\n\u201Cquote\u201D line\nend\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e_nbsp",
          name: "edit",
          args: {
            path: "fuzzy.txt",
            edits: [
              { oldText: "range 1-2 units", newText: "RANGE 1-2 units" },
              { oldText: '\"quote\" line', newText: "replaced quote line" },
            ],
          },
        },
      ]);
      assert((r.toolTextById.get("e_nbsp") ?? "").includes("Successfully replaced 2 block(s)"), `fuzzy multi edit failed: ${r.toolTextById.get("e_nbsp")}`);
      assert(
        readFileSync(p, "utf8") === "keep\nRANGE 1-2 units\nreplaced quote line\nend\n",
        `fuzzy multi edit content mismatch: ${JSON.stringify(readFileSync(p, "utf8"))}`,
      );
      return "NBSP, en-dash, smart quotes matched across multi-edit";
    });

    await runScenario("edit.stringified_edits_and_snake_case", async (env) => {
      const p = join(env.cwd, "legacy.txt");
      writeFileSync(p, "a\nb\nc\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "e_str",
          name: "edit",
          args: { path: "legacy.txt", edits: JSON.stringify([{ oldText: "a", newText: "A" }]) },
        },
        {
          id: "e_snake",
          name: "edit",
          args: { path: "legacy.txt", old_string: "b", new_string: "B" },
        },
      ]);
      assert((r.toolTextById.get("e_str") ?? "").includes("Successfully replaced 1 block(s)"), `stringified edits failed: ${r.toolTextById.get("e_str")}`);
      assert((r.toolTextById.get("e_snake") ?? "").includes("Successfully replaced 1 block(s)"), `snake_case legacy failed: ${r.toolTextById.get("e_snake")}`);
      assert(readFileSync(p, "utf8") === "A\nB\nc\n", `legacy combined mismatch: ${JSON.stringify(readFileSync(p, "utf8"))}`);
      return "stringified edits JSON + old_string/new_string legacy accepted";
    });

    await runScenario("bash.timeout_validation_and_null_default", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "b_null", name: "bash", args: { command: "printf ok", timeout: null } },
        { id: "b_neg", name: "bash", args: { command: "echo hi", timeout: -1 } },
        { id: "b_str", name: "bash", args: { command: "echo hi", timeout: "fast" } },
        { id: "b_bool_false", name: "bash", args: { command: "echo hi", timeout: false } },
        { id: "b_bool_true", name: "bash", args: { command: "printf hi", timeout: true } },
      ]);
      assert(r.toolTextById.get("b_null") === "ok", `null timeout mismatch: ${JSON.stringify(r.toolTextById.get("b_null"))}`);
      assert(/greater than 0|timeout/i.test(r.toolTextById.get("b_neg") ?? ""), `negative timeout not rejected: ${r.toolTextById.get("b_neg")}`);
      assert((r.toolTextById.get("b_str") ?? "").includes("timeout"), `string timeout not rejected: ${r.toolTextById.get("b_str")}`);
      // The published number schema coerces booleans (false -> 0 rejected, true -> 1s);
      // raw boolean timeout rejection is covered by Blood unit tests (ToolExecutor).
      assert((r.toolTextById.get("b_bool_false") ?? "").includes("timeout"), `bool false timeout not rejected: ${r.toolTextById.get("b_bool_false")}`);
      assert(r.toolTextById.get("b_bool_true") === "hi", `bool true timeout mismatch: ${JSON.stringify(r.toolTextById.get("b_bool_true"))}`);
      return "timeout null falls back; negative/string rejected; boolean schema-coerced";
    });

    await runScenario("bash.env_special_chars_and_utf8_output", async (env) => {
      env.env.MARROW_E2E_UTF8 = "café ' \" $HOME 😀";
      const r = await runToolCalls(bin, env, mock, [
        { id: "b_spec", name: "bash", args: { command: "printf '%s' \"$MARROW_E2E_UTF8\"" } },
      ]);
      assert(r.toolTextById.get("b_spec") === env.env.MARROW_E2E_UTF8, `special env mismatch: ${JSON.stringify(r.toolTextById.get("b_spec"))}`);
      return "quotes/dollar/emoji env value preserved verbatim";
    });

    await runScenario("bash.large_output_multibyte_tail_window", async (env) => {
      const cmd = "python3 -c \"import sys; sys.stdout.write(''.join(f'L{i}:€\\n' for i in range(1, 2101)))\"";
      const r = await runToolCalls(bin, env, mock, [{ id: "b_mb", name: "bash", args: { command: cmd } }], {
        mode: "json",
        timeoutMs: 30_000,
      });
      const out = r.toolTextById.get("b_mb") ?? "";
      assert(out.includes("Showing lines 101-2100 of 2100"), `line window notice mismatch: ${out.slice(-160)}`);
      const { details } = getToolEndDetails(r.jsonEvents, "b_mb");
      const fp = details?.fullOutputPath;
      assert(typeof fp === "string" && existsSync(fp), `spill missing: ${String(fp)}`);
      spillFilesToClean.add(fp);
      const spilled = readFileSync(fp, "utf8");
      assert(spilled.startsWith("L1:€\n") && spilled.endsWith("L2100:€\n"), "multibyte spill incomplete");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      assert(tr && tr.totalLines === 2100 && tr.truncatedBy === "lines", `multibyte details mismatch: ${JSON.stringify(tr)}`);
      return "2100-line multibyte output spills full bytes, tail shows 101-2100";
    });

    await runScenario("grep.literal_unicode_ignore_case", async (env) => {
      writeFileSync(
        join(env.cwd, "u.txt"),
        "Café au lait\nCAFÉ NOIR\ncafé glacé\nПРИВЕТ мир\nC++ code\n",
        "utf8",
      );
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_ic1", name: "grep", args: { pattern: "café", path: "u.txt", literal: true, ignoreCase: true } },
        { id: "g_ic2", name: "grep", args: { pattern: "привет", path: "u.txt", literal: true, ignoreCase: true } },
        { id: "g_ic3", name: "grep", args: { pattern: "C++", path: "u.txt", literal: true, ignoreCase: true } },
        { id: "g_cs", name: "grep", args: { pattern: "café", path: "u.txt", literal: true } },
      ]);
      assert(
        r.toolTextById.get("g_ic1") === "u.txt:1: Café au lait\nu.txt:2: CAFÉ NOIR\nu.txt:3: café glacé",
        `literal unicode fold mismatch: ${JSON.stringify(r.toolTextById.get("g_ic1"))}`,
      );
      assert(r.toolTextById.get("g_ic2") === "u.txt:4: ПРИВЕТ мир", `cyrillic literal fold mismatch: ${JSON.stringify(r.toolTextById.get("g_ic2"))}`);
      assert(r.toolTextById.get("g_ic3") === "u.txt:5: C++ code", `literal metachar ignoreCase mismatch: ${JSON.stringify(r.toolTextById.get("g_ic3"))}`);
      assert(r.toolTextById.get("g_cs") === "u.txt:3: café glacé", `case-sensitive literal mismatch: ${JSON.stringify(r.toolTextById.get("g_cs"))}`);
      return "literal ignoreCase folds Latin/Cyrillic Unicode and escapes regex meta";
    });

    await runScenario("grep.literal_metacharacters_exact", async (env) => {
      writeFileSync(join(env.cwd, "meta.txt"), "a+b[1].*? end\nplain a+b end\n$^|{}()\\d\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_m1", name: "grep", args: { pattern: "a+b[1].*?", path: "meta.txt", literal: true } },
        { id: "g_m2", name: "grep", args: { pattern: "$^|{}()\\d", path: "meta.txt", literal: true } },
        { id: "g_re", name: "grep", args: { pattern: "a\\+b\\[1\\]\\.\\*\\?", path: "meta.txt" } },
      ]);
      assert(r.toolTextById.get("g_m1") === "meta.txt:1: a+b[1].*? end", `literal meta1 mismatch: ${JSON.stringify(r.toolTextById.get("g_m1"))}`);
      assert(r.toolTextById.get("g_m2") === "meta.txt:3: $^|{}()\\d", `literal meta2 mismatch: ${JSON.stringify(r.toolTextById.get("g_m2"))}`);
      assert(r.toolTextById.get("g_re") === "meta.txt:1: a+b[1].*? end", `escaped regex mismatch: ${JSON.stringify(r.toolTextById.get("g_re"))}`);
      return "literal metacharacters match exact bytes; equivalent escaped regex works";
    });

    await runScenario("grep.context_multiple_files_crlf", async (env) => {
      writeFileSync(join(env.cwd, "a.txt"), "pre1\r\nhit1\r\npost1\r\nend\r\n", "utf8");
      writeFileSync(join(env.cwd, "b.txt"), "hit2\r\nlast\r\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_ctx2", name: "grep", args: { pattern: "hit", context: 1 } },
      ]);
      const out = r.toolTextById.get("g_ctx2") ?? "";
      assert(
        out ===
          "a.txt-1- pre1\na.txt:2: hit1\na.txt-3- post1\nb.txt:1: hit2\nb.txt-2- last",
        `multi-file CRLF context mismatch: ${JSON.stringify(out)}`,
      );
      assert(out.includes("hit1$") === false && !out.includes("\r"), "CRLF leaked into context output");
      return "multi-file context lines preserve order, strip CRLF, include trailing context";
    });

    await runScenario("grep.ignore_case_regex_unicode_cyrillic_greek", async (env) => {
      writeFileSync(
        join(env.cwd, "uni.txt"),
        "ПРИВЕТ мир\nпривет мир\nΑΛΦΑ beta\nαλφα beta\nÉCOLE\nécole\n",
        "utf8",
      );
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_ru_ic", name: "grep", args: { pattern: "привет", path: "uni.txt", ignoreCase: true } },
        { id: "g_gr_ic", name: "grep", args: { pattern: "αλφα", path: "uni.txt", ignoreCase: true } },
        { id: "g_fr_ic", name: "grep", args: { pattern: "école", path: "uni.txt", ignoreCase: true } },
        { id: "g_ru_cs", name: "grep", args: { pattern: "привет", path: "uni.txt" } },
      ]);
      assert(
        r.toolTextById.get("g_ru_ic") === "uni.txt:1: ПРИВЕТ мир\nuni.txt:2: привет мир",
        `cyrillic regex icase mismatch: ${JSON.stringify(r.toolTextById.get("g_ru_ic"))}`,
      );
      assert(
        r.toolTextById.get("g_gr_ic") === "uni.txt:3: ΑΛΦΑ beta\nuni.txt:4: αλφα beta",
        `greek regex icase mismatch: ${JSON.stringify(r.toolTextById.get("g_gr_ic"))}`,
      );
      assert(
        r.toolTextById.get("g_fr_ic") === "uni.txt:5: ÉCOLE\nuni.txt:6: école",
        `latin accent regex icase mismatch: ${JSON.stringify(r.toolTextById.get("g_fr_ic"))}`,
      );
      assert(r.toolTextById.get("g_ru_cs") === "uni.txt:2: привет мир", `case-sensitive cyrillic mismatch: ${JSON.stringify(r.toolTextById.get("g_ru_cs"))}`);
      return "regex ignoreCase folds Cyrillic/Greek/Latin accents; default case-sensitive";
    });

    await runScenario("grep.glob_brace_negation_charclass", async (env) => {
      for (const f of ["a.ts", "b.tsx", "c.js", "d.md", "e1.txt", "e2.txt", "eA.txt"]) {
        writeFileSync(join(env.cwd, f), "hit\n", "utf8");
      }
      const r = await runToolCalls(bin, env, mock, [
        { id: "g_br", name: "grep", args: { pattern: "hit", glob: "*.{ts,js}" } },
        { id: "g_cls", name: "grep", args: { pattern: "hit", glob: "e[0-9].txt" } },
        { id: "g_neg", name: "grep", args: { pattern: "hit", glob: "!*.js" } },
      ]);
      const br = (r.toolTextById.get("g_br") ?? "").split("\n").sort();
      assert(JSON.stringify(br) === JSON.stringify(["a.ts:1: hit", "c.js:1: hit"]), `brace glob mismatch: ${JSON.stringify(br)}`);
      const cls = (r.toolTextById.get("g_cls") ?? "").split("\n").sort();
      assert(JSON.stringify(cls) === JSON.stringify(["e1.txt:1: hit", "e2.txt:1: hit"]), `charclass glob mismatch: ${JSON.stringify(cls)}`);
      const neg = r.toolTextById.get("g_neg") ?? "";
      assert(!neg.includes("c.js") && neg.includes("a.ts") && neg.includes("d.md"), `negated glob mismatch: ${neg}`);
      return "brace, char-class, and !negated grep globs verified";
    });

    await runScenario("grep.max_line_truncation_utf8_boundary", async (env) => {
      const longLine = `${"a".repeat(498)}é😀tail`;
      writeFileSync(join(env.cwd, "long.txt"), `${longLine}\n`, "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "g_ml", name: "grep", args: { pattern: "^a", path: "long.txt" } }], { mode: "json" });
      const out = r.toolTextById.get("g_ml") ?? "";
      assert(out.includes("é... [truncated]") && !out.includes("😀"), `500-char unicode truncation mismatch: ${JSON.stringify(out)}`);
      assert(!out.includes("\uFFFD"), "unicode truncation produced replacement char");
      assert(out.includes("Some lines truncated to 500 chars"), `missing truncation notice: ${out.slice(-120)}`);
      const { details } = getToolEndDetails(r.jsonEvents, "g_ml");
      assert(details?.linesTruncated === true, `linesTruncated details missing: ${JSON.stringify(details)}`);
      return "500-char line cap keeps multibyte boundary and records linesTruncated";
    });

    await runScenario("find.brace_charclass_escaped_hidden", async (env) => {
      for (const f of [".env", "a[1].txt", "a1.txt", "b.ts", "c.js", "d.md"]) {
        writeFileSync(join(env.cwd, f), "", "utf8");
      }
      const r = await runToolCalls(bin, env, mock, [
        { id: "f_br", name: "find", args: { pattern: "*.{ts,js}" } },
        { id: "f_hid", name: "find", args: { pattern: "**/.*" } },
        { id: "f_esc", name: "find", args: { pattern: "a\\[1\\].txt" } },
      ]);
      const br = (r.toolTextById.get("f_br") ?? "").split("\n").sort();
      assert(JSON.stringify(br) === JSON.stringify(["b.ts", "c.js"]), `find brace mismatch: ${JSON.stringify(br)}`);
      assert(r.toolTextById.get("f_hid") === ".env", `hidden find mismatch: ${JSON.stringify(r.toolTextById.get("f_hid"))}`);
      assert(r.toolTextById.get("f_esc") === "a[1].txt", `escaped bracket find mismatch: ${JSON.stringify(r.toolTextById.get("f_esc"))}`);
      return "brace, hidden dotfile, and escaped bracket globs verified";
    });

    await runScenario("find.negated_gitignore_deep_hidden", async (env) => {
      mkdirSync(join(env.cwd, "sub"), { recursive: true });
      mkdirSync(join(env.cwd, ".secret"), { recursive: true });
      writeFileSync(join(env.cwd, ".gitignore"), "*.log\n", "utf8");
      writeFileSync(join(env.cwd, "sub/.gitignore"), "!keep.log\n", "utf8");
      writeFileSync(join(env.cwd, "root.log"), "", "utf8");
      writeFileSync(join(env.cwd, "sub/drop.log"), "", "utf8");
      writeFileSync(join(env.cwd, "sub/keep.log"), "", "utf8");
      writeFileSync(join(env.cwd, ".secret/hidden.log"), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "f_neg", name: "find", args: { pattern: "**/*.log" } }]);
      assert(r.toolTextById.get("f_neg") === "sub/keep.log", `negated gitignore mismatch: ${JSON.stringify(r.toolTextById.get("f_neg"))}`);
      return "deep .gitignore negation re-included only sub/keep.log";
    });

    await runScenario("ls.dangling_symlink_skipped", async (env) => {
      writeFileSync(join(env.cwd, ".a"), "", "utf8");
      writeFileSync(join(env.cwd, "real.txt"), "", "utf8");
      mkdirSync(join(env.cwd, "dir"));
      symlinkSync("missing_target", join(env.cwd, "broken"));
      symlinkSync(join(env.cwd, "dir"), join(env.cwd, "linkdir"));
      const r = await runToolCalls(bin, env, mock, [{ id: "l_dang", name: "ls", args: {} }]);
      const lines = (r.toolTextById.get("l_dang") ?? "").split("\n");
      assert(
        JSON.stringify(lines) === JSON.stringify([".a", "dir/", "linkdir/", "real.txt"]),
        `dangling symlink mismatch: ${JSON.stringify(lines)}`,
      );
      return "dangling symlink skipped; valid dir link keeps trailing slash";
    });

    await runScenario("ls.unicode_names_sorted", async (env) => {
      mkdirSync(join(env.cwd, "会議　dir"));
      writeFileSync(join(env.cwd, "Äpfel.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "café.txt"), "", "utf8");
      writeFileSync(join(env.cwd, ".hidden"), "", "utf8");
      const r = await runToolCalls(bin, env, mock, [{ id: "l_uni", name: "ls", args: {} }]);
      const lines = (r.toolTextById.get("l_uni") ?? "").split("\n");
      assert(lines.includes(".hidden"), "hidden dotfile missing");
      assert(lines.includes("Äpfel.txt") && lines.includes("café.txt"), "unicode file names missing");
      assert(lines.includes("会議　dir/"), "unicode directory slash missing");
      return "unicode and dotfile entries listed with directory slash";
    });

    await runScenario("grep.abort_signal_rpc", async (env) => {
      const rg = Bun.which("rg");
      assert(rg, "ripgrep is required");
      const fifo = join(env.cwd, "pending.txt");
      const made = Bun.spawnSync(["mkfifo", fifo], { timeout: 3000 });
      assert(made.exitCode === 0, made.stderr.toString());
      const pidPath = join(env.cwd, "rg.pid");
      const managedBin = join(env.agentDir, "bin");
      mkdirSync(managedBin);
      env.env.RG_EXECUTABLE = realpathSync(rg);
      env.env.RG_PID_PATH = pidPath;
      writeFileSync(join(managedBin, "rg"),
        '#!/bin/sh\nset -eu\nprintf "%s\\n" "$$" > "$RG_PID_PATH"\nexec "$RG_EXECUTABLE" "$@"\n',
        { mode: 0o700 });
      let rgPid = 0;
      try {
        const { toolEnd, text, abortMs } = await runRpcAbortToolScenario(
          bin,
          env,
          mock,
          { id: "g_ab", name: "grep", args: { pattern: "needle", path: "pending.txt" } },
          async () => {
            // With no writer, the real rg stays blocked opening the FIFO.
            await waitForFixture(() => {
              if (!existsSync(pidPath)) return false;
              rgPid = Number(readFileSync(pidPath, "utf8").trim());
              if (!Number.isSafeInteger(rgPid) || rgPid <= 1) return false;
              try {
                return readlinkSync(`/proc/${rgPid}/exe`) === env.env.RG_EXECUTABLE;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
                throw error;
              }
            }, "ripgrep to start");
          },
        );
        assert(toolEnd.isError === true && text.includes("Operation aborted"), `expected grep Operation aborted, got: ${text.slice(-200)}`);
        assert(abortMs < 5000, `grep abort took too long: ${abortMs}ms`);
        assert(await waitForProcessExit(rgPid), "ripgrep survived the RPC abort");
        return `RPC abort cancelled blocked ripgrep in ${abortMs}ms`;
      } finally {
        await stopFixtureProcess(pidPath);
      }
    });

    await runScenario("find.abort_signal_rpc", async (env) => {
      const many = join(env.cwd, "many_find");
      mkdirSync(many);
      for (let i = 0; i < 40000; i++) writeFileSync(join(many, `f${i}.txt`), "");
      const { toolEnd, text, abortMs } = await runRpcAbortToolScenario(
        bin,
        env,
        mock,
        { id: "f_ab", name: "find", args: { pattern: "*.txt", path: "many_find", limit: 1000000 } },
        2,
      );
      assert(toolEnd.isError === true && text.includes("Operation aborted"), `expected find Operation aborted, got: ${text.slice(-200)}`);
      assert(abortMs < 5000, `find abort took too long: ${abortMs}ms`);
      return `RPC abort cancelled live find mid-walk in ${abortMs}ms`;
    });

    // Upstream tools.test.ts and file-mutation-queue.test.ts. Each case uses a
    // fresh process and inspects both the result event and on-disk state.
    const invoke = async (env: IsolatedEnv, name: string, args: ToolCallSpec["args"]) => {
      const r = await runToolCalls(bin, env, mock, [{ id: "p4", name, args }], { mode: "json" });
      const { event, details } = getToolEndDetails(r.jsonEvents, "p4");
      return { event, details, text: r.toolTextById.get("p4")!, messages: r.allMessages };
    };

    await runScenario("grep.emoji_exactly_at_limit", async (env) => {
      const prefix = "a".repeat(498) + "😀";
      writeFileSync(join(env.cwd, "emoji.txt"), prefix + "\n" + prefix + "tail\n");
      const { text, details } = await invoke(env, "grep", { path: "emoji.txt", pattern: "^a" });
      assert(text.startsWith("emoji.txt:1: " + prefix + "\nemoji.txt:2: " + prefix + "... [truncated]\n"), text);
      assert(details?.linesTruncated === true, "missing truncation details");
      return "exact fit intact with only the overlong line marked";
    });

    await runScenario("read.quad_space_nfd_before_plain", async (env) => {
      for (const quad of ["\u2000", "\u2001"]) {
        const path = "Å café" + quad + "notes";
        writeFileSync(join(env.cwd, path.normalize("NFD")), "canonical");
        writeFileSync(join(env.cwd, "Å café notes"), "plain");
        const { text } = await invoke(env, "read", { path });
        assert(text === "canonical", "wrong spelling for " + JSON.stringify(path));
      }
      return "both canonical quad-space variants win over plain-space fallback";
    });

    await runScenario("edit.file_url_fallback_preserves_suffix", async (env) => {
      const file = join(env.cwd, "café 10\u202fAM.txt");
      writeFileSync(file, "before");
      const path = pathToFileURL(file.replace("\u202f", " ")).href + "?view=a b#page 2";
      const expected = pathToFileURL(file).href + "?view=a%20b#page%202";
      const { text, details } = await invoke(env, "edit", { path, edits: [{ oldText: "before", newText: "after" }] });
      assert(text.includes(expected) && String(details?.patch).includes(expected), text);
      assert(readFileSync(file, "utf8") === "after", "did not edit decoded path");
      return expected;
    });

    await runScenario("edit.public_schema_and_legacy_execution", async (env) => {
      const path = "legacy.txt";
      writeFileSync(join(env.cwd, path), "before\n");
      const { text, event } = await invoke(env, "edit", { path, oldText: "before", newText: "after" });
      const tools = mock.requests[0].body.tools as Array<{
        function: { name: string; parameters: { properties: Record<string, unknown> } };
      }>;
      const props = tools.find(t => t.function?.name === "edit")?.function.parameters.properties;
      assert(props && "edits" in props && "path" in props && !("oldText" in props) && !("newText" in props), JSON.stringify(props));
      assert(!event.isError && text === "Successfully replaced 1 block(s) in legacy.txt.", text);
      assert(readFileSync(join(env.cwd, path), "utf8") === "after\n", "legacy replacement was lost");
      return "wire schema exposes edits while legacy arguments still execute";
    });

    await runScenario("edit.non_object_arguments", async (env) => {
      const target = join(env.cwd, "unchanged.txt");
      writeFileSync(target, "before");
      const r = await runToolCalls(bin, env, mock, [
        { id: "str_arg", name: "edit", args: "garbage" },
        { id: "null_arg", name: "edit", args: null },
      ], { mode: "json" });
      for (const id of ["str_arg", "null_arg"]) {
        assert(getToolEndDetails(r.jsonEvents, id).event.isError === true, id + " must fail validation");
      }
      assert(readFileSync(target, "utf8") === "before", "invalid edit changed the file");
      return "non-object arguments rejected before mutation";
    });

    await runScenario("read.continuation_after_append", async (env) => {
      // The Blood snapshot test controls appends within a single read.
      const path = join(env.cwd, "growing.txt");
      writeFileSync(path, "head\nsecond");
      const { text: first } = await invoke(env, "read", { path, limit: 1 });
      assert(first === "head\n\n[1 more lines in file. Use offset=2 to continue.]", first);

      appendFileSync(path, "\nadded");
      const { text: continued } = await invoke(env, "read", { path, offset: 2 });
      assert(continued === "second\nadded", continued);
      return "a continuation opens the file again and sees the new line";
    });

    await runScenario("read.ignores_append_after_stream_open", async (env) => {
      const path = "append-during-read.txt";
      const file = join(env.cwd, path);
      writeFileSync(file, "head\n" + "x".repeat(200_000));
      const gate = pauseFileOperation(env, "pread", path);
      const running = invoke(env, "read", { path, limit: 1 });
      await Promise.all([running, (async () => {
        try {
          await gate.beforeAbort();
          appendFileSync(file, "\nadded");
        } finally {
          gate.afterAbort();
        }
      })()]);
      const { event, text } = await running;
      assert(event.isError === false && text === "head\n\n[1 more lines in file. Use offset=2 to continue.]", text);
      return "stream read stopped at the size observed when the file was opened";
    });

    await runScenario("read.stream_whole_and_slice", async (env) => {
      const path = "rows.txt";
      const rows = Array.from({ length: 3000 }, (_, i) => i + " " + "w".repeat(i % 40));
      writeFileSync(join(env.cwd, path), rows.join("\n"));
      const result = await runToolCalls(bin, env, mock, [
        { id: "whole", name: "read", args: { path } },
        { id: "window", name: "read", args: { path, offset: 1500, limit: 10 } },
      ]);
      const whole = rows.slice(0, 2000).join("\n") + "\n\n[Showing lines 1-2000 of 3000. Use offset=2001 to continue.]";
      const slice = rows.slice(1499, 1509).join("\n") + "\n\n[1491 more lines in file. Use offset=1510 to continue.]";
      assert(result.toolTextById.get("whole") === whole, "stream differs from first 2000 lines");
      assert(result.toolTextById.get("window") === slice, "stream differs from 10-line window");
      return "both ranges and continuation offsets match the full file";
    });

    await runScenario("read.image_gif87a_magic_preserves_input", async (env) => {
      const input = createMinimalGif89a(2, 2);
      input[4] = 0x37;
      const path = join(env.cwd, "gif.data");
      writeFileSync(path, input);
      const { text, messages } = await invoke(env, "read", { path });
      const payloads = findImagePayloads(messages, "image/gif");
      assert(text.includes("[image/gif]") && payloads.length === 1, text);
      assert(Buffer.from(payloads[0], "base64").equals(input) && readFileSync(path).equals(input), "GIF bytes changed");
      return "GIF87a signature recognized without an extension";
    });

    await runScenario("read.image_bmp_converted_before_resizing", async (env) => {
      const width = 2400;
      const bmp = Buffer.alloc(54 + width * 3);
      bmp.set(createTinyBmp1x1Red24bpp());
      bmp.writeUInt32LE(bmp.length, 2);
      bmp.writeUInt32LE(width, 18);
      bmp.writeUInt32LE(width * 3, 34);
      const path = join(env.cwd, "wide.data");
      writeFileSync(path, bmp);
      const { text, messages } = await invoke(env, "read", { path });
      assert(text.includes("converted from image/bmp") && text.includes("displayed at 2000x1"), text);
      const payloads = ["image/png", "image/jpeg"].flatMap(type => findImagePayloads(messages, type));
      assert(payloads.length === 1 && readFileSync(path).equals(bmp), "input changed or missing image");
      const dims = parseImageDimsFromBytes(Buffer.from(payloads[0], "base64"));
      assert(dims?.width === 2000 && dims.height === 1, JSON.stringify(dims));
      return "BMP converted and resized without modifying its source";
    });

    await runScenario("read.oriented_jpeg_to_png", async (env) => {
      const source = createJpegWithExifOrientation(2400, 12, 6, false);
      const path = join(env.cwd, "rotated.jpg");
      writeFileSync(path, source);
      const { text, messages, event } = await invoke(env, "read", { path });
      const pngs = findImagePayloads(messages, "image/png");
      assert(pngs.length === 1 && text.includes("original 12x2400, displayed at 10x2000"), text);
      const png = Buffer.from(pngs[0], "base64");
      assertPngMagic(png, "oriented JPEG");
      const dims = parseImageDimsFromBytes(png);
      assert(dims?.width === 10 && dims.height === 2000, JSON.stringify(dims));
      const blocks = (event.result as { content: Array<{ type: string }> }).content;
      assert(blocks.map(b => b.type).join(",") === "text,image", "attachment order changed");
      assert(readFileSync(path).equals(source), "original JPEG changed");
      return "EXIF rotation precedes PNG encoding and source bytes remain intact";
    });

    await runScenario("read.disabled_resize_retains_undecodable_png", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ images: { autoResize: false } }));
      const bytes = createHeaderOnlyPng(10, 10).slice(0, 16);
      writeFileSync(join(env.cwd, "partial.png"), bytes);
      const { messages, text } = await invoke(env, "read", { path: "partial.png" });
      const pngs = findImagePayloads(messages, "image/png");
      assert(pngs.length === 1 && Buffer.from(pngs[0], "base64").equals(bytes), text);
      return "autoResize=false kept the original incomplete image bytes";
    });

    await runScenario("grep.context_without_read_hook", async (env) => {
      writeFileSync(join(env.cwd, "file.txt"), "before\nneedle\nafter\n");
      const { text, event } = await invoke(env, "grep", { pattern: "needle", context: 1 });
      assert(!event.isError && text === "file.txt-1- before\nfile.txt:2: needle\nfile.txt-3- after", text);
      return text;
    });

    await runScenario("bash.abort_after_discarded_chunk", async (env) => {
      const first = "error: missing build dependency".padEnd(65535, "x") + "\n";
      const last = "remaining build output".padEnd(45055, "y") + "\n";
      writeFileSync(join(env.cwd, "build.log"), first + last);
      const { toolEnd, text } = await runRpcAbortToolScenario(bin, env, mock,
        { id: "abort_chunk", name: "bash", args: { command: "cat build.log; sleep 30" } }, 300);
      const spill = extractSpillPath(text);
      const result = toolEnd.result as { details?: { truncation?: { totalBytes: number } } };
      assert(toolEnd.isError && text.includes("Command aborted") && text.startsWith(last), text.slice(-180));
      assert(result.details?.truncation?.totalBytes === first.length + last.length, JSON.stringify(result.details));
      assert(readFileSync(spill, "utf8") === first + last, "aborted log was not flushed");
      return "discarded prefix reported with the entire spill available on cancellation";
    });

    await runScenario("bash.external_signal_preserves_output", async (env) => {
      const command = "printf before; (sleep 0.05; kill -TERM $$) & wait";
      const { text, event, details } = await invoke(env, "bash", { command });
      assert(event.isError === true && text.startsWith("before") && text.includes("Command exited with code 143"), text);
      assert(!details?.truncation && !details?.fullOutputPath, "short output marked truncated");
      const killed = await invoke(env, "bash", { command: "kill -KILL $$" });
      assert(killed.event.isError === true && killed.text === "(no output)\n\nCommand exited with code 137", killed.text);
      assert(!killed.details?.truncation && !killed.details?.fullOutputPath, "SIGKILL output marked truncated");
      return "externally delivered SIGTERM and SIGKILL reported as 128 plus the signal number";
    });

    for (const name of ["read", "edit", "grep", "find", "ls"]) {
      await runScenario(name + ".literal_at_missing", async (env) => {
        const isDir = name === "find" || name === "ls";
        const sibling = join(env.cwd, "types");
        if (isDir) mkdirSync(sibling);
        const file = isDir ? join(sibling, "test.txt") : sibling;
        writeFileSync(file, "private sibling");
        const args = name === "edit" ? { edits: [{ oldText: "private", newText: "changed" }] }
          : name === "grep" ? { pattern: "private" } : name === "find" ? { pattern: "*" } : {};
        const { event, text } = await invoke(env, name, { path: "@types", ...args });
        assert(event.isError === true && text.includes("@types") && !text.includes("private sibling"), text);
        assert(readFileSync(file, "utf8") === "private sibling", "unprefixed sibling changed");
        return text;
      });

      await runScenario(name + ".dangling_link_blocks_fallback", async (env) => {
        const directory = name === "find" || name === "ls";
        const sibling = join(env.cwd, "a b");
        if (directory) mkdirSync(sibling);
        const file = directory ? join(sibling, "match.txt") : sibling;
        writeFileSync(file, "private sibling");
        const path = "a\u3000b";
        symlinkSync("absent", join(env.cwd, path));
        const args = name === "edit" ? { path, edits: [{ oldText: "private", newText: "wrong" }] }
          : name === "grep" ? { path, pattern: "private" }
          : name === "find" ? { path, pattern: "*.txt" } : { path };
        const { event, text } = await invoke(env, name, args);
        assert(event.isError === true && text.includes("ENOENT") && text.includes(path), text);
        assert(readFileSync(file, "utf8") === "private sibling", "touched a different spelling");
        return text;
      });
    }

    for (const [label, name] of [
      ["fragment", "hash#one?"], ["percent", "literal%20space"], ["backslash", "a\\b"],
      ["tab", "before\tafter"], ["plus", "a+b"], ["unicode", "会議\u3000資料"],
    ]) {
      await runScenario("edit.file_url_" + label, async (env) => {
        const target = join(env.cwd, name);
        const path = pathToFileURL(target).href;
        writeFileSync(target, "before");
        const { event, details, text } = await invoke(env, "edit", { path, edits: [{ oldText: "before", newText: "after" }] });
        assert(event.isError === false && text.includes(path), text);
        assert(String(details?.patch).includes(path) && readFileSync(target, "utf8") === "after", "wrong target or patch");
        return path;
      });
    }

    await runScenario("write.encoded_separator_rejected", async (env) => {
      const path = pathToFileURL(env.cwd).href + "%2Ftarget";
      const { event, text } = await invoke(env, "write", { path, content: "unexpected" });
      assert(event.isError === true && text.includes("Invalid file URL"), text);
      assert(!existsSync(join(env.cwd, "target")) && !existsSync(join(env.cwd, "file:")), "invalid URL created a path");
      return text;
    });

    await runScenario("read.file_url_query_and_fragment", async (env) => {
      writeFileSync(join(env.cwd, "a#b"), "named file");
      const path = "file://LOCALHOST" + env.cwd + "/a%23b?view=1#section";
      const { text } = await invoke(env, "read", { path });
      assert(text === "named file", text);
      return text;
    });

    for (const name of ["grep", "find", "ls"]) {
      await runScenario(name + ".unicode_space_folder_fallback", async (env) => {
        mkdirSync(join(env.cwd, "project files"));
        writeFileSync(join(env.cwd, "project files", "nested.txt"), "needle");
        const path = "project\u00a0files";
        const args = name === "grep" ? { path, pattern: "needle" } : name === "find" ? { path, pattern: "*.txt" } : { path };
        const { event, text } = await invoke(env, name, args);
        const expected = name === "grep" ? "nested.txt:1: needle" : "nested.txt";
        assert(event.isError === false && text === expected, text);
        return text;
      });
    }

    await runScenario("read.long_line_200mb", async (env) => {
      const path = "sparse.txt";
      writeFileSync(join(env.cwd, path), "");
      truncateSync(join(env.cwd, path), 200 * 1024 * 1024);
      const { details, text } = await invoke(env, "read", { path });
      const tr = details?.truncation as Record<string, unknown>;
      assert(tr?.totalBytes === 200 * 1024 * 1024 && tr.totalLines === 1 && tr.outputBytes === 0, JSON.stringify(tr));
      assert(text.includes("Line 1 is 200.0MB") && text.includes("head -c 51200"), text);
      return text;
    });

    await runScenario("edit.file_url_fallback_patch", async (env) => {
      const file = join(env.cwd, "shot#1 10\u202fAM.png");
      writeFileSync(file, "before");
      const path = pathToFileURL(file.replace("\u202f", " ")).href;
      const actual = pathToFileURL(file).href;
      const { text, details } = await invoke(env, "edit", { path, edits: [{ oldText: "before", newText: "after" }] });
      assert(text.includes(actual) && String(details?.patch).includes(actual), text + JSON.stringify(details));
      assert(readFileSync(file, "utf8") === "after", "fallback file unchanged");
      return actual;
    });

    await runScenario("write.spaces_are_significant", async (env) => {
      writeFileSync(join(env.cwd, "name"), "sibling");
      const { event, text } = await invoke(env, "write", { path: " name ", content: "exact" });
      assert(!event.isError && readFileSync(join(env.cwd, " name "), "utf8") === "exact", text);
      assert(readFileSync(join(env.cwd, "name"), "utf8") === "sibling", "overwrote trimmed name");
      return text;
    });

    await runScenario("read.trailing_space_wins", async (env) => {
      writeFileSync(join(env.cwd, "name"), "sibling");
      writeFileSync(join(env.cwd, "name "), "exact");
      const { text } = await invoke(env, "read", { path: "name " });
      assert(text === "exact", text);
      return text;
    });

    await runScenario("edit_write.fallback_then_create", async (env) => {
      const shot = "shot 9\u202fPM.txt";
      const path = "shot 9 PM.txt";
      writeFileSync(join(env.cwd, shot), "before");
      const r = await runToolCalls(bin, env, mock, [
        { id: "change", name: "edit", args: { path, edits: [{ oldText: "before", newText: "after" }] } },
        { id: "create", name: "write", args: { path, content: "new" } },
      ]);
      assert(r.toolTextById.get("change")?.includes(shot), "missing actual spelling");
      assert(readFileSync(join(env.cwd, shot), "utf8") === "after", "fallback edit lost");
      assert(readFileSync(join(env.cwd, path), "utf8") === "new", "write did not create literal spelling");
      return "both spellings retained";
    });

    await runScenario("edit_write.recover_after_error_on_alias", async (env) => {
      writeFileSync(join(env.cwd, "target"), "start");
      symlinkSync("target", join(env.cwd, "alias"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "bad", name: "edit", args: { path: "alias", edits: [{ oldText: "absent", newText: "bad" }] } },
        { id: "reset", name: "write", args: { path: "target", content: "ready" } },
        { id: "finish", name: "edit", args: { path: "alias", edits: [{ oldText: "ready", newText: "done" }] } },
      ], { mode: "json" });
      for (const id of ["bad", "reset", "finish"]) {
        assert(getToolEndDetails(r.jsonEvents, id).event.isError === (id === "bad"), id + " unexpected outcome");
      }
      assert(readlinkSync(join(env.cwd, "alias")) === "target", "alias replaced");
      assert(readFileSync(join(env.cwd, "target"), "utf8") === "done", "wrong mutation order");
      return "failed edit released the shared lock";
    });

    await runScenario("write_edit.missing_parent_alias", async (env) => {
      mkdirSync(join(env.cwd, "real"));
      symlinkSync("real", join(env.cwd, "link"));
      const r = await runToolCalls(bin, env, mock, [
        { id: "create", name: "write", args: { path: "link/new/sub/file", content: "one" } },
        { id: "edit", name: "edit", args: { path: "real/new/sub/file", edits: [{ oldText: "one", newText: "two" }] } },
      ]);
      assert(r.toolTextById.get("edit")?.includes("Successfully replaced"), "edit missed creation");
      assert(readFileSync(join(env.cwd, "link/new/sub/file"), "utf8") === "two", "alias content mismatch");
      return "created through symlinked ancestor and edited directly";
    });

    await runScenario("read.offset_past_large_line", async (env) => {
      const path = "skip.txt";
      writeFileSync(join(env.cwd, path), "x".repeat(4 * 1024 * 1024) + "\nselected\nend");
      const { text } = await invoke(env, "read", { path, offset: 2, limit: 1 });
      assert(text === "selected\n\n[1 more lines in file. Use offset=3 to continue.]", text);
      return text;
    });

    await runScenario("read.long_selected_line_totals", async (env) => {
      const path = "long.txt";
      const line = "🙂".repeat(150_000);
      writeFileSync(join(env.cwd, path), "skip\n" + line + "\nnext\nignore");
      const { details, text } = await invoke(env, "read", { path, offset: 2, limit: 2 });
      const tr = details?.truncation as Record<string, unknown>;
      assert(tr?.totalBytes === 600_005 && tr.totalLines === 2 && tr.firstLineExceedsLimit, JSON.stringify(tr));
      assert(text.includes("Line 2 is 585.9KB") && !text.includes("ignore"), text);
      return text;
    });

    await runScenario("read.byte_cap_newline_ends_chunk", async (env) => {
      const path = "boundary.txt";
      const line = "a".repeat(51_200);
      writeFileSync(join(env.cwd, path), "x".repeat(14_334) + "\n" + line + "\nb");
      const { details, text } = await invoke(env, "read", { path, offset: 2 });
      const tr = details?.truncation as Record<string, unknown>;
      assert(tr?.truncatedBy === "bytes" && tr.totalBytes === 51_202 && tr.outputBytes === 51_200, JSON.stringify(tr));
      assert(text === line + "\n\n[Showing lines 2-2 of 3 (50.0KB limit). Use offset=3 to continue.]", text.slice(-120));
      return "byte limit and continuation preserved across the 64KB chunk boundary";
    });

    await runScenario("read.multibyte_straddles_byte_cap", async (env) => {
      const path = "straddle.txt";
      const body = "keep\n" + "a".repeat(51_194) + "🙂\n" + "b".repeat(130_000);
      writeFileSync(join(env.cwd, path), body);
      const { details, text } = await invoke(env, "read", { path });
      const tr = details?.truncation as Record<string, unknown>;
      assert(tr?.totalBytes === Buffer.byteLength(body) && tr.totalLines === 3 && tr.outputBytes === 4, JSON.stringify(tr));
      assert(text.startsWith("keep\n\n[Showing lines 1-1 of 3") && text.includes("offset=2"), text.slice(-200));
      return text;
    });

    await runScenario("read.abort_mid_stream_rpc", async (env) => {
      const path = "large.txt";
      writeFileSync(join(env.cwd, path), "");
      truncateSync(join(env.cwd, path), 200 * 1024 * 1024);
      const { toolEnd, text, abortMs } = await runRpcAbortToolScenario(bin, env, mock,
        { id: "cancel_read", name: "read", args: { path } }, 5);
      assert(toolEnd.isError === true && text.includes("Operation aborted") && abortMs < 5000, text);
      return "cancelled streaming read in " + abortMs + "ms";
    });

    await runScenario("read.abort_during_pending_chunk_rpc", async (env) => {
      const path = "large.txt";
      const file = join(env.cwd, path);
      writeFileSync(file, "");
      truncateSync(file, 200 * 1024 * 1024);
      const gate = pauseFileOperation(env, "pread", path);
      const { toolEnd, text, abortMs } = await runRpcAbortToolScenario(bin, env, mock,
        { id: "cancel_read", name: "read", args: { path } }, {
          ...gate,
          afterEnd: (pid) => assertFileClosed(pid, file),
        });
      gate.assertNoLaterRead();
      assert(toolEnd.isError === true && text.includes("Operation aborted") && abortMs < 5000, text);
      return "cancelled streaming read in " + abortMs + "ms";
    });

    await runScenario("read.abort_while_opening_file", async (env) => {
      const fifo = "read-pipe";
      const created = Bun.spawnSync(["mkfifo", join(env.cwd, fifo)]);
      assert(created.exitCode === 0, created.stderr.toString());
      const rejected = await invoke(env, "read", { path: fifo });
      assert(rejected.event.isError === true, rejected.text);
      deepStrictEqual(rejected.text, "Cannot read FIFO as file: read-pipe");

      const path = "abort-on-open.txt";
      const file = join(env.cwd, path);
      writeFileSync(file, "line\n");
      const gate = pauseFileOperation(env, "open", file);
      const { toolEnd, text } = await runRpcAbortToolScenario(
        bin, env, mock, { id: "cancel_open", name: "read", args: { path } }, {
          ...gate,
          afterEnd: async (pid) => {
            // Upstream waits for errors that might surface after the read rejects.
            await Bun.sleep(20);
            assertFileClosed(pid, file);
          },
        },
      );
      assert(toolEnd.isError === true && text === "Operation aborted", text);
      return "the writerless FIFO was rejected and abort during regular-file open settled cleanly";
    });

    for (const name of ["write", "edit"]) {
      await runScenario(`${name}.abort_during_atomic_write`, async (env) => {
        const path = "mito-abort-target.txt";
        const file = join(env.cwd, path);
        writeFileSync(file, "before\n");
        const args = name === "write"
          ? { path, content: "after\n" }
          : { path, edits: [{ oldText: "before", newText: "after" }] };
        const { toolEnd, text } = await runRpcAbortToolScenario(
          bin, env, mock, { id: "cancel_mutation", name, args }, pauseFileOperation(env, "rename", path),
        );
        assert(toolEnd.isError === true && text === "Operation aborted", text);
        assert(readFileSync(file, "utf8") === "after\n", "in-flight write did not settle");
        return "atomic write settled before the abort result";
      });
    }

    // The image signature only identifies a candidate. Verify what actually
    // reaches the next model request, including the decoded payload size.
    for (const [label, input, mime] of [
      ["portrait_png", createSolidRgbPng(69, 3000, 10, 20, 30), "image/png"],
      ["portrait_jpeg", createMinimalBaselineJpeg(77, 2500), "image/jpeg"],
      ["thin_panorama", createSolidRgbPng(5000, 1, 30, 40, 50), "image/png"],
    ] as const) {
      await runScenario("read.resize_" + label, async (env) => {
        const orig = parseImageDimsFromBytes(input)!;
        const scale = Math.min(2000 / orig.width, 2000 / orig.height);
        const w = Math.max(1, Math.round(orig.width * scale));
        const h = Math.max(1, Math.round(orig.height * scale));
        const path = "picture.bin";
        writeFileSync(join(env.cwd, path), input);
        const { messages, text } = await invoke(env, "read", { path });
        const payloads = ["image/png", "image/jpeg"].flatMap((type) => findImagePayloads(messages, type));
        assert(payloads.length === 1 && payloads[0].length < 4_718_592, "wrong attachment count or size");
        const dims = parseImageDimsFromBytes(Buffer.from(payloads[0], "base64"));
        assert(dims?.width === w && dims.height === h, JSON.stringify(dims));
        assert(text.includes("displayed at " + w + "x" + h + ". Multiply coordinates by " + (orig.width / w).toFixed(2)), text);
        return mime + " " + text;
      });
    }

    for (const [label, bytes, mime] of [
      ["exact_width", createSolidRgbPng(2000, 5, 10, 20, 30), "image/png"],
      ["exact_height", createMinimalBaselineJpeg(5, 2000), "image/jpeg"],
    ] as const) {
      await runScenario("read.image_" + label, async (env) => {
        const path = "no-extension";
        writeFileSync(join(env.cwd, path), bytes);
        const { text, messages } = await invoke(env, "read", { path });
        assert(text === "Read image file " + path + " [" + mime + "]", text);
        const images = findImagePayloads(messages, mime);
        assert(images.length === 1 && images[0] === Buffer.from(bytes).toString("base64"), "changed in-bounds image bytes");
        return text;
      });
    }

    const png = createSolidRgbPng(2, 3, 1, 2, 3);
    const animated = Buffer.concat([png.slice(0, 33), pngChunk("acTL", Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 0)), png.slice(33)]);
    for (const [label, bytes] of [
      ["bare_png_signature", Buffer.concat([PNG_MAGIC, Uint8Array.of(0, 0)])],
      ["jpeg_ls", Buffer.from([0xff, 0xd8, 0xff, 0xf7, 0x41])],
      ["animated_png", animated],
    ] as const) {
      await runScenario("read.unsupported_" + label, async (env) => {
        const path = "sniff.png";
        writeFileSync(join(env.cwd, path), bytes);
        const { text, messages } = await invoke(env, "read", { path });
        assert(text === bytes.toString("utf8"), "expected ordinary file decoding, got " + JSON.stringify(text));
        assert(countImageBlocks(messages) === 0, "unexpected inline image");
        return "ordinary UTF-8 read without an attachment";
      });
    }

    await runScenario("bash.timeout_ignoring_term_descendant", async (env) => {
      const command = "(trap '' TERM; exec sleep 30) & echo $! > child.pid; wait";
      const { event, text } = await invoke(env, "bash", { command, timeout: 0.35 });
      const child = Number(readFileSync(join(env.cwd, "child.pid"), "utf8").trim());
      assert(child > 0 && await waitForProcessExit(child), "descendant survived timeout");
      assert(event.isError === true && text === "Command timed out after 0.35 seconds", text);
      return text;
    });

    await runScenario("bash.timeout_after_successful_shell_exit", async (env) => {
      const command = "(while true; do echo active; sleep 0.02; done) & exit 0";
      const { event, text } = await invoke(env, "bash", { command, timeout: 0.5 });
      assert(event.isError === true && text.includes("active") && text.includes("The shell exited with code 0"), text);
      return text.slice(-160);
    });

    await runScenario("bash.flush_incomplete_utf8_at_eof", async (env) => {
      const { text } = await invoke(env, "bash", { command: "printf 'end\\360\\237\\230'" });
      assert(text === "end\uFFFD", JSON.stringify(text));
      return text;
    });

    await runScenario("bash.flush_incomplete_utf8_on_both_streams_at_eof", async (env) => {
      const { text, event, details } = await invoke(env, "bash", {
        command: "printf 'end\\342'; printf '\\360\\237\\230' >&2",
      });
      assert(event.isError === false && text === "end\uFFFD\uFFFD", JSON.stringify(text));
      assert(!details?.truncation && !details?.fullOutputPath, JSON.stringify(details));
      return text;
    });

    await runScenario("bash.closed_pipes_exit_status", async (env) => {
      const { event, text } = await invoke(env, "bash", { command: "printf ready; exec >&- 2>&-; sleep 0.05; exit 17" });
      assert(event.isError === true && text === "ready\n\nCommand exited with code 17", text);
      return text;
    });

    await runScenario("bash.abort_spilled_output_rpc", async (env) => {
      const command = "seq 1 2600; sleep 30";
      const { toolEnd, text } = await runRpcAbortToolScenario(bin, env, mock,
        { id: "cancel_spill", name: "bash", args: { command } }, 250);
      const path = extractSpillPath(text);
      assert(toolEnd.isError === true && text.includes("Command aborted") && path, text.slice(-180));
      const spill = readFileSync(path, "utf8");
      assert(spill === Array.from({ length: 2600 }, (_, i) => i + 1).join("\n") + "\n", "incomplete abort spill");
      return "saved all 2600 lines before cancellation";
    });

    // =========================================================================
    // WIRE CLOSURE: FILE MUTATION QUEUE, IMAGES, EDIT, BASH, FIND/GREP/READ
    // =========================================================================

    await runScenario("edit_write.unicode_space_alias_request_order", async (env) => {
      const plain = join(env.cwd, "meeting notes.md");
      writeFileSync(plain, "before", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "uq_edit",
          name: "edit",
          args: { path: "meeting\u3000notes.md", edits: [{ oldText: "before", newText: "after" }] },
        },
        { id: "uq_write", name: "write", args: { path: "meeting notes.md", content: "before replacement" } },
      ]);
      const editOut = r.toolTextById.get("uq_edit") ?? "";
      assert(editOut.includes("Successfully replaced 1 block(s) in meeting notes.md."), `edit spelling mismatch: ${editOut}`);
      assert((r.toolTextById.get("uq_write") ?? "").includes("Successfully wrote"), "write failed");
      assert(readFileSync(plain, "utf8") === "before replacement", "later write did not win request order");
      return "unicode spelling edit queued before later plain-space write";
    });

    await runScenario("edit_write.unicode_space_alias_reverse_order", async (env) => {
      const plain = join(env.cwd, "meeting notes.md");
      const r = await runToolCalls(bin, env, mock, [
        { id: "uq_w", name: "write", args: { path: "meeting notes.md", content: "seed\n" } },
        {
          id: "uq_e",
          name: "edit",
          args: { path: "meeting\u3000notes.md", edits: [{ oldText: "seed", newText: "updated" }] },
        },
      ]);
      assert((r.toolTextById.get("uq_e") ?? "").includes("Successfully replaced 1 block(s)"), `unicode edit after write failed: ${r.toolTextById.get("uq_e")}`);
      assert(readFileSync(plain, "utf8") === "updated\n", "edit did not follow created plain-space file");
      return "plain-space write then unicode-space alias edit resolved same file";
    });

    await runScenario("mutqueue.symlink_alias_error_then_write_then_edit", async (env) => {
      writeFileSync(join(env.cwd, "target"), "v1", "utf8");
      symlinkSync("target", join(env.cwd, "alias"));
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [
          { id: "mq_ok1", name: "edit", args: { path: "alias", edits: [{ oldText: "v1", newText: "v2" }] } },
          { id: "mq_bad", name: "edit", args: { path: "alias", edits: [{ oldText: "absent", newText: "x" }] } },
          { id: "mq_w", name: "write", args: { path: "target", content: "v3" } },
          { id: "mq_ok2", name: "edit", args: { path: "alias", edits: [{ oldText: "v3", newText: "v4" }] } },
        ],
        { mode: "json" },
      );
      assert(getToolEndDetails(r.jsonEvents, "mq_ok1").event.isError === false, "initial alias edit failed");
      assert(getToolEndDetails(r.jsonEvents, "mq_bad").event.isError === true, "bad alias edit unexpectedly succeeded");
      assert(getToolEndDetails(r.jsonEvents, "mq_ok2").event.isError === false, "follow-up alias edit failed");
      assert(readlinkSync(join(env.cwd, "alias")) === "target", "alias symlink replaced");
      assert(readFileSync(join(env.cwd, "target"), "utf8") === "v4", "queue state corrupted after failed edit");
      return "failed alias edit did not wedge shared queue; symlink stayed a symlink";
    });

    await runScenario("mutqueue.link_loop_extra_spelling_unused", async (env) => {
      const cjk = "meeting\u3000notes.md";
      writeFileSync(join(env.cwd, cjk), "before", "utf8");
      symlinkSync("meeting notes.md", join(env.cwd, "meeting notes.md"));
      const { event, text } = await invoke(env, "edit", {
        path: cjk,
        edits: [{ oldText: "before", newText: "after" }],
      });
      assert(event.isError === false && text.includes("Successfully replaced 1 block(s)"), text);
      assert(readFileSync(join(env.cwd, cjk), "utf8") === "after", "file not edited");
      return "unresolvable link-loop spelling did not fail the edit";
    });

    await runScenario("mutqueue.too_long_variant_spelling_unused", async (env) => {
      const name = "a".repeat(250) + " AM.x";
      writeFileSync(join(env.cwd, name), "before", "utf8");
      const { event, text } = await invoke(env, "edit", {
        path: name,
        edits: [{ oldText: "before", newText: "after" }],
      });
      assert(event.isError === false && text.includes("Successfully replaced 1 block(s)"), text);
      assert(readFileSync(join(env.cwd, name), "utf8") === "after", "long-name file not edited");
      return "too-long narrow-NBSP variant spelling did not fail the edit";
    });

    await runScenario("mutqueue.failed_edit_then_valid_edit_releases_lock", async (env) => {
      const p = join(env.cwd, "queue.txt");
      writeFileSync(p, "alpha\nbeta\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "mq_fail", name: "edit", args: { path: "queue.txt", edits: [{ oldText: "missing", newText: "x" }] } },
        { id: "mq_good", name: "edit", args: { path: "queue.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] } },
        { id: "mq_w", name: "write", args: { path: "queue.txt", content: "alpha\nbeta\ngamma\n" } },
        { id: "mq_final", name: "edit", args: { path: "queue.txt", edits: [{ oldText: "beta", newText: "BETA" }] } },
      ]);
      assert(!(r.toolTextById.get("mq_fail") ?? "").includes("Successfully"), "bad edit reported success");
      assert((r.toolTextById.get("mq_final") ?? "").includes("Successfully replaced"), "queue wedged after failures");
      assert(readFileSync(p, "utf8") === "alpha\nBETA\ngamma\n", "final content mismatch");
      return "failed edit released path queue for later write/edit";
    });

    await runScenario("read.image_jpeg_named_png_magic_wins", async (env) => {
      const jpeg = createMinimalBaselineJpeg(4, 4);
      writeFileSync(join(env.cwd, "photo.png"), jpeg);
      const { text, messages } = await invoke(env, "read", { path: "photo.png" });
      assert(text === "Read image file photo.png [image/jpeg]", text);
      const payloads = findImagePayloads(messages, "image/jpeg");
      assert(payloads.length === 1 && Buffer.from(payloads[0], "base64").equals(jpeg), "JPEG payload mismatch");
      assert(countImageBlocks(messages) === 1, "expected single image block");
      return "JPEG magic overrode .png extension";
    });

    await runScenario("read.image_webp_named_txt_magic_wins", async (env) => {
      const webp = createMinimalWebpVp8l(4, 3);
      writeFileSync(join(env.cwd, "notes.txt"), webp);
      const { text, messages } = await invoke(env, "read", { path: "notes.txt" });
      assert(text === "Read image file notes.txt [image/webp]", text);
      const payloads = findImagePayloads(messages, "image/webp");
      assert(payloads.length === 1 && Buffer.from(payloads[0], "base64").equals(webp), "WebP payload mismatch");
      return "WebP magic overrode .txt extension";
    });

    await runScenario("read.image_exif_orientation_xmp_resized", async (env) => {
      const jpeg = createJpegWithExifOrientation(2400, 1600, 6, true);
      writeFileSync(join(env.cwd, "oriented.jpg"), jpeg);
      const { text, messages } = await invoke(env, "read", { path: "oriented.jpg" });
      assert(
        text.includes("original 1600x2400, displayed at 1333x2000") && text.includes("Multiply coordinates by 1.20"),
        `orientation/dimension note mismatch: ${text}`,
      );
      const payloads = ["image/jpeg", "image/png"].flatMap((m) => findImagePayloads(messages, m));
      assert(payloads.length === 1, `expected one resized image payload, got ${payloads.length}`);
      const dims = parseImageDimsFromBytes(Buffer.from(payloads[0], "base64"));
      assert(dims?.width === 1333 && dims.height === 2000, `resized orientation dims wrong: ${JSON.stringify(dims)}`);
      return "EXIF orientation after XMP APP1 rotated dims before resize";
    });

    await runScenario("read.image_auto_resize_disabled_png_raw", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify({ images: { autoResize: false } }),
        "utf8",
      );
      const png = createSolidRgbPng(2400, 1200, 10, 20, 30);
      writeFileSync(join(env.cwd, "wide.png"), png);
      const { text, messages } = await invoke(env, "read", { path: "wide.png" });
      assert(text === "Read image file wide.png [image/png]", text);
      const payloads = findImagePayloads(messages, "image/png");
      assert(
        payloads.length === 1 && payloads[0] === Buffer.from(png).toString("base64"),
        "autoResize=false must keep oversized PNG bytes untouched",
      );
      return "images.autoResize=false kept 2400x1200 PNG raw with no resize note";
    });

    await runScenario("read.image_auto_resize_disabled_bmp_converts", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify({ images: { autoResize: false } }),
        "utf8",
      );
      writeFileSync(join(env.cwd, "dot.bmp"), createTinyBmp1x1Red24bpp());
      const { text, messages } = await invoke(env, "read", { path: "dot.bmp" });
      assert(
        text === "Read image file dot.bmp [image/png]\n[Image converted from image/bmp to image/png.]",
        text,
      );
      const payloads = findImagePayloads(messages, "image/png");
      assert(payloads.length === 1 && Buffer.from(payloads[0], "base64")[0] === 0x89, "BMP did not convert to PNG");
      return "images.autoResize=false still converted BMP to inline PNG";
    });

    await runScenario("read.image_noise_byte_limit_picks_jpeg", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify({ images: { autoResize: true } }),
        "utf8",
      );
      const noise = createNoiseRgbPng(1800, 1200);
      writeFileSync(join(env.cwd, "noise.png"), noise);
      const { text, messages } = await invoke(env, "read", { path: "noise.png" });
      assert(
        text.includes("Read image file noise.png [image/jpeg]")
          && text.includes("original 1800x1200, displayed at 1800x1200")
          && text.includes("Multiply coordinates by 1.00"),
        `expected JPEG fallback + dimension note, got: ${text}`,
      );
      const jpegs = findImagePayloads(messages, "image/jpeg");
      assert(jpegs.length === 1 && jpegs[0].length < 4_718_592, "noise image must pick smaller JPEG under maxBytes");
      const dims = parseImageDimsFromBytes(Buffer.from(jpegs[0], "base64"));
      assert(dims?.width === 1800 && dims.height === 1200, `JPEG dims wrong: ${JSON.stringify(dims)}`);
      return `byte-limit resize chose ${jpegs[0].length}B base64 JPEG`;
    });

    await runScenario("read.image_corrupt_truncated_png_omitted", async (env) => {
      const png = createSolidRgbPng(20, 20, 5, 6, 7);
      writeFileSync(join(env.cwd, "trunc.png"), png.slice(0, png.length - 12));
      const { event, text, messages } = await invoke(env, "read", { path: "trunc.png" });
      assert(event.isError === false, "corrupt image should be text note, not tool error");
      assert(text.includes("Read image file trunc.png [image/png]") && text.includes("[Image omitted:"), text);
      assert(countImageBlocks(messages) === 0, "truncated PNG leaked an image block");
      return "truncated PNG omitted without attachment";
    });

    await runScenario("cli.at_file_broken_image_omitted", async (env) => {
      const broken = join(env.cwd, "broken.png");
      writeFileSync(broken, Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from([0, 0, 0, 0])]));
      const res = await runCliPrompt(bin, env, mock, [`@${broken}`]);
      assert(res.code === 0, `mito exited ${res.code}: ${res.stderr}`);
      assert(res.requests.length >= 1, "no model request sent");
      const userText = res.requests[0].messages.map((m) => extractMessageText(m.content)).join("\n");
      assert(userText.includes("Image omitted"), `missing Image omitted note: ${userText}`);
      const imgBlocks = res.requests.flatMap((r) => r.messages).reduce((acc, m) => acc + countImageBlocks([m]), 0);
      assert(imgBlocks === 0, "broken @file image attached despite omission");
      return "@file broken PNG omitted with text note only";
    });

    await runScenario("cli.at_file_auto_resize_disabled_defers_raw", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify({ images: { autoResize: false } }),
        "utf8",
      );
      const png = createSolidRgbPng(2400, 1200, 1, 2, 3);
      const file = join(env.cwd, "wide.png");
      writeFileSync(file, png);
      const res = await runCliPrompt(bin, env, mock, [`@${file}`]);
      assert(res.code === 0, `mito exited ${res.code}: ${res.stderr}`);
      const first = res.requests[0];
      assert(first, "no first request");
      const payloads = first.messages.flatMap((m) => findImagePayloads([m], "image/png"));
      assert(
        payloads.length === 1 && payloads[0] === Buffer.from(png).toString("base64"),
        "autoResize=false @file did not attach raw PNG bytes",
      );
      const allText = first.messages.map((m) => extractMessageText(m.content)).join("\n");
      assert(!allText.includes("displayed at") && !allText.includes("Image omitted"), allText);
      return "@file autoResize=false attached raw 2400x1200 PNG";
    });

    await runScenario("cli.at_file_text_and_image_blocks", async (env) => {
      writeFileSync(
        join(env.agentDir, "settings.json"),
        JSON.stringify({ images: { autoResize: false } }),
        "utf8",
      );
      const note = join(env.cwd, "note.txt");
      writeFileSync(note, "hello @file", "utf8");
      const png = Buffer.from(TINY_1X1_PNG_B64, "base64");
      const image = join(env.cwd, "tiny.png");
      writeFileSync(image, png);
      const res = await runCliPrompt(bin, env, mock, [`@${note}`, `@${image}`]);
      assert(res.code === 0, `mito exited ${res.code}: ${res.stderr}`);
      const first = res.requests[0];
      const allText = first.messages.map((m) => extractMessageText(m.content)).join("\n");
      assert(allText.includes(`<file name="${note}">`) && allText.includes("hello @file"), allText);
      const payloads = first.messages.flatMap((m) => findImagePayloads([m], "image/png"));
      assert(payloads.length === 1 && payloads[0] === TINY_1X1_PNG_B64, "tiny image attachment mismatch");
      return "@file combined text block and raw image block";
    });

    await runScenario("edit.legacy_append_top_level_to_edits", async (env) => {
      const p = join(env.cwd, "legacy-append.txt");
      writeFileSync(p, "a\nb\nc\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "leg_append",
          name: "edit",
          args: {
            path: "legacy-append.txt",
            edits: [{ oldText: "a", newText: "A" }],
            oldText: "b",
            newText: "B",
          },
        },
      ]);
      assert(
        (r.toolTextById.get("leg_append") ?? "").includes("Successfully replaced 2 block(s)"),
        r.toolTextById.get("leg_append"),
      );
      assert(readFileSync(p, "utf8") === "A\nB\nc\n", "legacy append result mismatch");
      return "top-level legacy oldText/newText appended to edits[]";
    });

    await runScenario("edit.stringified_edits_invalid_json_unchanged", async (env) => {
      const p = join(env.cwd, "bad-json.txt");
      writeFileSync(p, "keep\n", "utf8");
      const { event, text } = await invoke(env, "edit", { path: "bad-json.txt", edits: "not json" });
      assert(event.isError === true && /edits/i.test(text), text);
      assert(readFileSync(p, "utf8") === "keep\n", "invalid stringified edits mutated file");
      return "invalid stringified edits JSON rejected without mutation";
    });

    await runScenario("edit.no_change_messages_single_and_multi", async (env) => {
      const p = join(env.cwd, "noop.txt");
      writeFileSync(p, "a\nb\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "noop1",
          name: "edit",
          args: { path: "noop.txt", edits: [{ oldText: "a", newText: "a" }] },
        },
        {
          id: "noop2",
          name: "edit",
          args: {
            path: "noop.txt",
            edits: [
              { oldText: "a", newText: "a" },
              { oldText: "b", newText: "b" },
            ],
          },
        },
      ]);
      assert(
        r.toolTextById.get("noop1") ===
          "No changes made to noop.txt. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.",
        r.toolTextById.get("noop1"),
      );
      assert(
        r.toolTextById.get("noop2") ===
          "No changes made to noop.txt. The replacements produced identical content.",
        r.toolTextById.get("noop2"),
      );
      assert(readFileSync(p, "utf8") === "a\nb\n", "no-op edit mutated file");
      return "single/multi no-op edit messages match upstream";
    });

    await runScenario("edit.empty_edits_error_message", async (env) => {
      const p = join(env.cwd, "empty-edits.txt");
      writeFileSync(p, "hello\n", "utf8");
      const { event, text } = await invoke(env, "edit", { path: "empty-edits.txt", edits: [] });
      assert(
        event.isError === true
          && text === "Edit tool input is invalid. edits must contain at least one replacement.",
        text,
      );
      assert(readFileSync(p, "utf8") === "hello\n", "empty edits mutated file");
      return text;
    });

    await runScenario("edit.fuzzy_ligature_ellipsis_match", async (env) => {
      const p = join(env.cwd, "ligature.txt");
      writeFileSync(p, "note \uFB01le\u2026\nkeep \u201Craw\u201D\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "lig",
          name: "edit",
          args: { path: "ligature.txt", edits: [{ oldText: "note file...", newText: "note updated" }] },
        },
      ]);
      assert((r.toolTextById.get("lig") ?? "").includes("Successfully replaced 1 block(s)"), r.toolTextById.get("lig"));
      assert(
        readFileSync(p, "utf8") === "note updated\nkeep \u201Craw\u201D\n",
        JSON.stringify(readFileSync(p, "utf8")),
      );
      return "NFKC ligature/ellipsis fuzzy match preserved untouched line bytes";
    });

    await runScenario("edit.fuzzy_crlf_preserve_endings", async (env) => {
      const p = join(env.cwd, "fuzzy-crlf.txt");
      writeFileSync(p, "\uFEFFkeep \u201Cx\u201D\r\nlet s = \u201Chi\u2014there\u201D\u00A0  \r\nend \u2018ok\u2019\r\n", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        {
          id: "fcrlf",
          name: "edit",
          args: {
            path: "fuzzy-crlf.txt",
            edits: [{ oldText: 'let s = "hi-there"', newText: 'let s = "a\nb"' }],
          },
        },
      ]);
      assert((r.toolTextById.get("fcrlf") ?? "").includes("Successfully replaced 1 block(s)"), r.toolTextById.get("fcrlf"));
      assert(
        readFileSync(p, "utf8") === "\uFEFFkeep \u201Cx\u201D\r\nlet s = \"a\r\nb\"\r\nend \u2018ok\u2019\r\n",
        JSON.stringify(readFileSync(p, "utf8")),
      );
      return "fuzzy match inserted CRLF and kept BOM/untouched CRLF lines";
    });

    await runScenario("edit.error_result_has_no_diff_details", async (env) => {
      writeFileSync(join(env.cwd, "err.txt"), "a\n", "utf8");
      const { event, details, text } = await invoke(env, "edit", {
        path: "err.txt",
        edits: [{ oldText: "missing", newText: "x" }],
      });
      assert(event.isError === true && text.includes("Could not find"), text);
      assert(details === undefined || details.diff === undefined, JSON.stringify(details));
      return "failed edit omitted diff details";
    });

    await runScenario("bash.timeout_shell_exit_code_and_elapsed", async (env) => {
      const script = join(env.cwd, "tick.py");
      writeFileSync(
        script,
        "import time\nfor _ in range(100):\n    print('tick', flush=True)\n    time.sleep(0.02)\n",
        "utf8",
      );
      const { event, text } = await invoke(env, "bash", {
        command: "python3 tick.py & sleep 0.2; echo boom >&2; exit 3",
        timeout: 1,
      });
      assert(event.isError === true && text.includes("boom"), text.slice(-220));
      const m = text.match(
        /Command timed out after 1 seconds\. The shell exited with code 3 after ([\d.]+) seconds, but background processes it started kept writing output until the timeout\.$/,
      );
      assert(m && Number(m[1]) >= 0.2, `missing shell exit code/elapsed message: ${text.slice(-220)}`);
      return text.slice(-160);
    });

    await runScenario("bash.timeout_plain_message_shell_running", async (env) => {
      const { event, text } = await invoke(env, "bash", { command: "echo started; sleep 30", timeout: 0.3 });
      assert(event.isError === true, "expected timeout error");
      assert(text.startsWith("started") && text.endsWith("Command timed out after 0.3 seconds"), text);
      assert(!text.includes("The shell exited with code"), text);
      return text.slice(-80);
    });

    await runScenario("bash.grace_rearms_post_exit_ticks", async (env) => {
      const script = join(env.cwd, "post_exit.py");
      writeFileSync(
        script,
        "import time\nfor i in range(1, 7):\n    time.sleep(0.05)\n    print(f'TICK{i}', flush=True)\n",
        "utf8",
      );
      const { event, text } = await invoke(env, "bash", {
        command: "python3 post_exit.py & echo HEAD; exit 0",
        timeout: 5,
      });
      assert(event.isError === false, text);
      assert(text.includes("HEAD") && text.includes("TICK6"), `post-exit output truncated: ${text}`);
      return "captured TICK1..TICK6 past shell exit";
    });

    await runScenario("bash.grace_releases_quiet_held_stdout", async (env) => {
      const t0 = performance.now();
      const { event, text } = await invoke(env, "bash", {
        command: "(sleep 1.5) & echo DONE; exit 0",
        timeout: 5,
      });
      const elapsed = performance.now() - t0;
      assert(event.isError === false && text.trim() === "DONE", text);
      assert(elapsed < 900, `quiet descendant held stdio too long: ${elapsed}ms`);
      return `released after grace in ${Math.round(elapsed)}ms`;
    });

    await runScenario("bash.nested_process_tree_killed_on_timeout", async (env) => {
      const pidFile = join(env.cwd, "nested.pid");
      let child = 0;
      try {
        const { event, text } = await invoke(env, "bash", {
          command: `sh -c '(trap "" TERM; sleep 30) & echo $! > ${JSON.stringify(pidFile)}; wait' & wait`,
          timeout: 0.35,
        });
        assert(event.isError === true && text.includes("Command timed out after 0.35 seconds"), text);
        child = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
        assert(Number.isInteger(child) && child > 0 && await waitForProcessExit(child), `nested child ${child} survived`);
        return `nested descendant PID ${child} killed`;
      } finally {
        if (child > 0) {
          try {
            process.kill(child, "SIGKILL");
          } catch {
            // gone
          }
        }
      }
    });

    await runScenario("bash.timeout_after_shell_exit_kills_background_group", async (env) => {
      const pidFile = join(env.cwd, "writer.pid");
      let child = 0;
      try {
        const { event, text } = await invoke(env, "bash", {
          command: `sh -c 'echo $$ > ${JSON.stringify(pidFile)}; while true; do echo active; sleep 0.02; done' & exit 0`,
          timeout: 0.45,
        });
        assert(event.isError === true && text.includes("active"), text.slice(-200));
        assert(text.includes("The shell exited with code 0"), text.slice(-200));
        child = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
        assert(Number.isInteger(child) && child > 0 && await waitForProcessExit(child), `background writer ${child} survived`);
        return `background writer PID ${child} killed after timeout`;
      } finally {
        if (child > 0) {
          try {
            process.kill(child, "SIGKILL");
          } catch {
            // gone
          }
        }
      }
    });

    await runScenario("bash.truncation_10164_tail_last_chunk_exact", async (env) => {
      const cmd = `python3 -c "import sys; sys.stdout.write('error: missing build dependency'.ljust(65536, 'x') + '\\n' + 'remaining build output'.ljust(45056, 'y') + '\\n')"`;
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [{ id: "b_tail", name: "bash", args: { command: cmd } }],
        { mode: "json", timeoutMs: 30_000 },
      );
      const out = r.toolTextById.get("b_tail") ?? "";
      const last = "remaining build output".padEnd(45056, "y");
      assert(out.startsWith(last + "\n\n"), `tail content mismatch: ${out.slice(0, 80)}`);
      assert(out.includes("[Showing lines 2-2 of 2 (50.0KB limit). Full output: "), out.slice(-180));
      const { details } = getToolEndDetails(r.jsonEvents, "b_tail");
      const fp = details?.fullOutputPath;
      assert(typeof fp === "string" && existsSync(fp), `missing spill: ${String(fp)}`);
      spillFilesToClean.add(fp);
      const first = "error: missing build dependency".padEnd(65536, "x");
      assert(readFileSync(fp, "utf8") === `${first}\n${last}\n`, "spill content not byte-exact");
      const tr = details?.truncation as Record<string, unknown> | undefined;
      assert(tr && tr.totalBytes === 65536 + 1 + 45056 + 1 && tr.outputLines === 1, JSON.stringify(tr));
      return "10164 discarded first 64KB line reported exactly with full spill";
    });

    await runScenario("bash.no_truncation_short_and_partial_utf8_cap", async (env) => {
      const cmd = `python3 -c "import sys; sys.stdout.buffer.write(b'a' * 51196 + b'\\xe2\\x82')"`;
      const r = await runToolCalls(
        bin,
        env,
        mock,
        [{ id: "b_cap", name: "bash", args: { command: cmd } }],
        { mode: "json" },
      );
      const { event, details } = getToolEndDetails(r.jsonEvents, "b_cap");
      const text = r.toolTextById.get("b_cap") ?? "";
      assert(event.isError === false, text);
      assert(
        text.length === 51197 && Buffer.byteLength(text, "utf8") === 51199,
        `expected 51196 ASCII + one U+FFFD = 51197 chars / 51199 bytes, got ${text.length}/${Buffer.byteLength(text, "utf8")}`,
      );
      assert(!text.includes("[Showing") && details?.fullOutputPath === undefined, "short-enough output marked truncated");
      return "51199 decoded bytes under 50KB cap left untruncated";
    });

    await runScenario("bash.short_output_with_newline_has_no_truncation", async (env) => {
      const { event, text, details } = await invoke(env, "bash", { command: "echo done" });
      assert(event.isError === false && text === "done\n", JSON.stringify(text));
      assert(!details?.truncation && !details?.fullOutputPath, JSON.stringify(details));
      return "short stdout, including its newline, passed through without a spill";
    });

    await runScenario("rpc_bash.short_result_has_no_truncation", async (env) => {
      const proc = Bun.spawn(
        [bin, "--provider", "local", "--model", "mock-model", "--no-session", "--mode", "rpc"],
        { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
      );
      const timer = setTimeout(() => proc.kill("SIGKILL"), 8000);
      try {
        proc.stdin.write(JSON.stringify({ id: "short-bash", type: "bash", command: "echo done" }) + "\n");
        let pending = "";
        let sawResult = false;
        for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            const response = JSON.parse(line);
            if (response.type !== "response" || response.id !== "short-bash") continue;
            assert(response.success === true, line);
            const { output, exitCode, cancelled, truncated, fullOutputPath } = response.data;
            assert(output === "done\n" && exitCode === 0 && cancelled === false, line);
            assert(truncated === false && fullOutputPath === undefined, line);
            sawResult = true;
            proc.stdin.end();
          }
        }
        assert(sawResult && await proc.exited === 0, "short RPC bash result was missing or RPC failed to shut down");
        return "short user-shell output passed through without a spill";
      } finally {
        clearTimeout(timer);
        proc.kill("SIGKILL");
        await proc.exited;
      }
    });

    await runScenario("find.absolute_pattern_under_root_stripped", async (env) => {
      mkdirSync(join(env.cwd, "src", "sub"), { recursive: true });
      writeFileSync(join(env.cwd, "src", "a.txt"), "", "utf8");
      writeFileSync(join(env.cwd, "src", "sub", "b.txt"), "", "utf8");
      const pattern = `${env.cwd}/src/**/*.txt`;
      const { event, text } = await invoke(env, "find", { pattern, path: env.cwd });
      assert(event.isError === false, text);
      const lines = text.split("\n").sort();
      assert(
        lines.length === 2 && lines[0] === "src/a.txt" && lines[1] === "src/sub/b.txt",
        `expected root-relative results, got ${JSON.stringify(lines)}`,
      );
      return "absolute pattern under root relativized cleanly";
    });

    await runScenario("find.trailing_slash_path_single_slash", async (env) => {
      mkdirSync(join(env.cwd, "sub", "inner"), { recursive: true });
      writeFileSync(join(env.cwd, "sub", "inner", "leaf.txt"), "", "utf8");
      const { event, text } = await invoke(env, "find", { pattern: "*", path: "sub/" });
      assert(event.isError === false, text);
      const lines = text.split("\n").sort();
      assert(lines.includes("inner/") && lines.includes("inner/leaf.txt"), JSON.stringify(lines));
      assert(!lines.some((l) => l.includes("//")), `double slash leaked: ${JSON.stringify(lines)}`);
      return "trailing-slash search root emitted single trailing slash on dirs";
    });

    await runScenario("find.path_not_directory_error", async (env) => {
      writeFileSync(join(env.cwd, "plain.txt"), "x", "utf8");
      const { event, text } = await invoke(env, "find", { pattern: "*", path: "plain.txt" });
      assert(event.isError === true && text === "Not a directory: plain.txt", text);
      return text;
    });

    await runScenario("grep.utf16be_bom_context_live", async (env) => {
      const text = "before\nneedle\nafter\n";
      const bytes: number[] = [0xfe, 0xff];
      for (let i = 0; i < text.length; i++) {
        bytes.push(0, text.charCodeAt(i));
      }
      writeFileSync(join(env.cwd, "u16be.txt"), Buffer.from(bytes));
      const { event, text: out } = await invoke(env, "grep", {
        pattern: "needle",
        path: "u16be.txt",
        context: 1,
      });
      assert(event.isError === false, out);
      assert(out === "u16be.txt-1- before\nu16be.txt:2: needle\nu16be.txt-3- after", out);
      return "UTF-16BE BOM decoded with context lines";
    });

    await runScenario("grep.lone_cr_context_live", async (env) => {
      writeFileSync(join(env.cwd, "crctx.txt"), "before\rprogress\nneedle\nafter", "utf8");
      const { event, text } = await invoke(env, "grep", {
        pattern: "needle",
        path: "crctx.txt",
        context: 1,
      });
      assert(event.isError === false, text);
      assert(text === "crctx.txt-1- before\rprogress\ncrctx.txt:2: needle\ncrctx.txt-3- after", JSON.stringify(text));
      return "lone CR inside context line preserved";
    });

    await runScenario("read.chunk_split_multibyte_char_exact", async (env) => {
      const path = "split-emoji.txt";
      writeFileSync(
        join(env.cwd, path),
        "x".repeat(65534) + "\n" + "\u{1F600}hello\n" + "tail\n",
        "utf8",
      );
      const { event, text } = await invoke(env, "read", { path, offset: 2, limit: 1 });
      assert(event.isError === false, text);
      assert(
        text === "\u{1F600}hello\n\n[2 more lines in file. Use offset=3 to continue.]",
        JSON.stringify(text),
      );
      return "4-byte emoji split across 64KB read chunk decoded exactly";
    });

    await runScenario("read.chunk_split_invalid_utf8_replacement", async (env) => {
      const path = "split-bad-utf8.txt";
      const prefix = Buffer.from("x".repeat(65534) + "\n", "utf8");
      const body = Buffer.concat([Buffer.from([0xe2, 0x82, 0xac]), Buffer.from("end\n", "utf8")]);
      writeFileSync(join(env.cwd, path), Buffer.concat([prefix, body]));
      const { event, text } = await invoke(env, "read", { path, offset: 2, limit: 1 });
      assert(event.isError === false, text);
      assert(
        text === "\u20acend\n\n[1 more lines in file. Use offset=3 to continue.]",
        JSON.stringify(text),
      );
      return "3-byte euro split across 64KB chunk boundary decoded to single scalar";
    });

    await runScenario("read.offset_zero_and_huge_limit_clamp", async (env) => {
      writeFileSync(join(env.cwd, "three.txt"), "one\ntwo\nthree", "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "rz", name: "read", args: { path: "three.txt", offset: 0, limit: 100 } },
        { id: "rh", name: "read", args: { path: "three.txt", offset: 1, limit: 1e30 } },
      ]);
      assert(r.toolTextById.get("rz") === "one\ntwo\nthree", JSON.stringify(r.toolTextById.get("rz")));
      assert(r.toolTextById.get("rh") === "one\ntwo\nthree", JSON.stringify(r.toolTextById.get("rh")));
      return "offset=0 and saturating huge limit clamp match whole-file range";
    });


    // =========================================================================
    // FINAL REACHABILITY: 6104 FIND ROOT, READ STREAMING MATRIX, 5208 LATE BASH
    // =========================================================================

    const streamLines = (count: number, make: (i: number) => string): string =>
      Array.from({ length: count }, (_, i) => make(i)).join("\n");
    const fiftyKbOfLines = `${streamLines(512, () => "y".repeat(99))}y`;
    const streamTextCases: Array<[string, string]> = [
      ["empty", ""],
      ["no_trailing_newline", "alpha\nbeta\ngamma"],
      ["trailing_newline", "alpha\nbeta\n"],
      ["crlf", "alpha\r\nbeta\r\n\r\ngamma\r\n"],
      ["bom_multibyte", "\uFEFFé€😀\nñ\u{10348}字\n😀😀😀"],
      ["lines_2001", streamLines(2001, (i) => `line ${i}`)],
      ["lines_2001_empty_more", `${streamLines(2001, (i) => `line ${i}`)}\n\nmore`],
      ["first_line_over_50kb", `${"é".repeat(STREAM_MAX_BYTES / 2 + 1)}\nsecond`],
      ["line_over_50kb_after_short", `a\nb\n${"z".repeat(60 * 1024)}\nc`],
      ["exact_50kb_trailing_newline", `${fiftyKbOfLines}\n`],
      ["exact_50kb_empty_more", `${fiftyKbOfLines}\n\nmore`],
      ["multibyte_over_50kb", streamLines(700, (i) => `${i} ${"€😀".repeat(13)}`)],
    ];
    for (const [label, text] of streamTextCases) {
      await runScenario(`read.streaming_matrix_${label}`, async (env) => {
        const path = "subject.txt";
        writeFileSync(join(env.cwd, path), Buffer.from(text, "utf-8"));
        const total = text.split("\n").length;
        const offsets: Array<number | undefined> = [undefined, 2, 3, total, total + 1];
        const limits: Array<number | undefined> = [undefined, 0, 1, total];
        const specs: Array<{ id: string; offset: number | undefined; limit: number | undefined }> = [];
        for (const offset of offsets) {
          for (const limit of limits) {
            specs.push({ id: `s_${specs.length}`, offset, limit });
          }
        }
        const calls: ToolCallSpec[] = specs.map((spec) => {
          const args: Record<string, unknown> = { path };
          if (spec.offset !== undefined) args.offset = spec.offset;
          if (spec.limit !== undefined) args.limit = spec.limit;
          return { id: spec.id, name: "read", args };
        });
        const r = await runToolCalls(bin, env, mock, calls, { timeoutMs: 30_000 });
        for (const spec of specs) {
          const expected = streamReferenceRead(text, path, spec.offset, spec.limit);
          const expectedText = "error" in expected ? expected.error : expected.text;
          const actual = r.toolTextById.get(spec.id) ?? "";
          const normalizedActual = expectedText === "" && actual === "(no tool output)" ? "" : actual;
          assert(
            normalizedActual === expectedText,
            `${label} offset=${spec.offset} limit=${spec.limit}: expected ${JSON.stringify(expectedText)}, got ${JSON.stringify(actual)}`,
          );
        }
        return `${label}: ${specs.length} streaming offsets/limits match upstream reference`;
      });
    }

    await runScenario("read.streaming_details_key_order", async (env) => {
      writeFileSync(join(env.cwd, "order.txt"), streamLines(2001, (i) => `line ${i}`), "utf8");
      const r = await runToolCalls(bin, env, mock, [
        { id: "ord", name: "read", args: { path: "order.txt", offset: 1 } },
      ], { mode: "json" });
      const stdoutLine = r.stdout.split("\n").find((l) => l.includes("tool_execution_end") && l.includes("\"truncation\"")) ?? "";
      assert(stdoutLine.length > 0, "missing truncation JSON event");
      const keys = [
        "\"content\":",
        "\"truncated\":",
        "\"truncatedBy\":",
        "\"totalLines\":",
        "\"totalBytes\":",
        "\"outputLines\":",
        "\"outputBytes\":",
        "\"lastLinePartial\":",
        "\"firstLineExceedsLimit\":",
        "\"maxLines\":",
        "\"maxBytes\":",
      ];
      let prev = -1;
      for (const key of keys) {
        const idx = stdoutLine.indexOf(key);
        assert(idx > prev, `truncation key order mismatch at ${key} (idx=${idx}, prev=${prev})`);
        prev = idx;
      }
      return "truncation details serialize in upstream key order";
    });

    await runScenario("read.streaming_invalid_utf8_maximal_subparts", async (env) => {
      const raw = Buffer.concat([
        Buffer.from("aé€😀\n😀b\u{10348}\n", "utf-8"),
        Buffer.from([0x61, 0xc3, 0x0a, 0xe2, 0x82, 0x0a, 0xff, 0xfe, 0x80, 0xf0, 0x9f, 0x98, 0x0a, 0xed, 0xa0, 0x80]),
      ]);
      const path = "invalid-utf8.bin";
      writeFileSync(join(env.cwd, path), raw);
      const expected = streamReferenceRead(raw.toString("utf-8"), path, undefined, undefined);
      const { text } = await invoke(env, "read", { path });
      assert("text" in expected && text === expected.text, `invalid UTF-8 decode mismatch: ${JSON.stringify(text)}`);
      return "invalid UTF-8 replaced like Buffer.toString";
    });

    await runScenario("find.6104_posix_root_file_first_segment", async (env) => {
      const { event, text } = await invoke(env, "find", { pattern: "etc/passwd", path: "/", limit: 1 });
      assert(event.isError === false && text === "etc/passwd", text);
      return "root search preserved first path segment";
    });

    await runScenario("find.6104_posix_root_dir_single_trailing_slash", async (env) => {
      const { event, text } = await invoke(env, "find", { pattern: "etc", path: "/", limit: 1 });
      const firstLine = text.split("\n")[0] ?? "";
      assert(event.isError === false && firstLine === "etc/", text);
      assert(!firstLine.includes("//"), `double slash leaked: ${firstLine}`);
      return "root directory result has one trailing slash";
    });

    await runScenario("find.6104_root_glob_file_and_directory", async (env) => {
      const { event, text } = await invoke(env, "find", { pattern: "{etc,etc/passwd}", path: "/", limit: 2 });
      assert(event.isError === false && text.split("\n").sort().join("\n") === "etc/\netc/passwd", text);
      return "one glob relative to / returned a directory and its file";
    });

    await runScenario("find.6104_posix_backslash_filename_preserved", async (env) => {
      const name = "file\\";
      writeFileSync(join(env.cwd, name), "x", "utf8");
      const { event, text } = await invoke(env, "find", { pattern: name });
      assert(event.isError === false && text === name, JSON.stringify(text));
      return "backslash in POSIX filename preserved";
    });

    await runScenario("find.6104_sibling_prefix_absolute_pattern_not_stripped", async (env) => {
      mkdirSync(join(env.cwd, "models", "2"), { recursive: true });
      writeFileSync(join(env.cwd, "models", "2", "file.txt"), "wrong");
      mkdirSync(join(env.cwd, "models2"), { recursive: true });
      writeFileSync(join(env.cwd, "models2", "file.txt"), "right");
      const { event, text } = await invoke(env, "find", {
        pattern: `${env.cwd}/models2/file.txt`,
        path: "models",
      });
      assert(event.isError === false && text === "No files found matching pattern", text);
      return "shared-prefix sibling search path did not strip prefix";
    });

    await runScenario("find.6104_symlink_root_canonical_absolute_pattern", async (env) => {
      mkdirSync(join(env.cwd, "real", "sub"), { recursive: true });
      writeFileSync(join(env.cwd, "real", "sub", "leaf.txt"), "leaf");
      symlinkSync("real", join(env.cwd, "link"));
      const { event, text } = await invoke(env, "find", {
        pattern: `${env.cwd}/real/sub/*.txt`,
        path: "link",
      });
      assert(event.isError === false && text === "sub/leaf.txt", text);
      return "canonical absolute pattern stripped through symlinked search root";
    });

    await runScenario("find.6104_escaped_metachar_absolute_pattern", async (env) => {
      mkdirSync(join(env.cwd, "a[b]"), { recursive: true });
      writeFileSync(join(env.cwd, "a[b]", "x.txt"), "x");
      const pattern = `${env.cwd}/a\\[b\\]/*.txt`;
      const { event, text } = await invoke(env, "find", { pattern });
      assert(event.isError === false && text === "a[b]/x.txt", text);
      return "escaped glob metacharacters in absolute pattern matched";
    });

    await runScenario("find.6104_relative_escaped_backslash_name", async (env) => {
      const name = "AI\\Models\\TextGen\\gemma4";
      writeFileSync(join(env.cwd, name), "x");
      const { event, text } = await invoke(env, "find", { pattern: "AI\\\\Models\\\\TextGen\\\\gemma4" });
      assert(event.isError === false && text === name, JSON.stringify(text));
      return "relative custom glob preserved literal backslash path";
    });

    await runScenario("find.6104_nested_absolute_pattern_prefix", async (env) => {
      mkdirSync(join(env.cwd, "deep", "a", "b"), { recursive: true });
      writeFileSync(join(env.cwd, "deep", "a", "b", "leaf.txt"), "leaf");
      const { event, text } = await invoke(env, "find", {
        pattern: `${env.cwd}/deep/a/b/*.txt`,
        path: env.cwd,
      });
      assert(event.isError === false && text === "deep/a/b/leaf.txt", text);
      return "deeper absolute pattern under search root kept relative path";
    });

    await runScenario("bash.late_output_after_operations_resolve_ignored", async (env) => {
      const t0 = performance.now();
      const command = "(sleep 0.25; echo late) & echo before; exit 0";
      const { event, text } = await invoke(env, "bash", { command });
      const elapsed = Math.round(performance.now() - t0);
      assert(event.isError === false && text.trim() === "before", JSON.stringify(text));
      assert(elapsed < 1000, `bash waited for late callback: ${elapsed}ms`);
      return `late callback ignored; resolved in ${elapsed}ms`;
    });

    await runScenario("bash.background_output_within_grace_captured", async (env) => {
      const command = "(sleep 0.03; echo tick) & echo head; exit 0";
      const { event, text } = await invoke(env, "bash", { command });
      assert(event.isError === false && text.includes("head") && text.includes("tick"), JSON.stringify(text));
      assert(text.indexOf("head") < text.indexOf("tick"), text);
      return "post-exit output during grace captured";
    });

    await runScenario("bash.late_output_after_timeout_resolution_ignored", async (env) => {
      const command = "(sleep 0.4; echo late) & echo start; sleep 10";
      const { event, text } = await invoke(env, "bash", { command, timeout: 0.2 });
      assert(event.isError === true, text);
      assert(text.includes("start") && text.includes("Command timed out after 0.2 seconds"), text);
      assert(!text.includes("late"), `late output leaked: ${text}`);
      return "timeout result never includes late background output";
    });

    await runScenario("read.image_resized_dimension_hint_once", async (env) => {
      const path = "wide.png";
      writeFileSync(join(env.cwd, path), createSolidRgbPng(2100, 12, 1, 2, 3));
      const { text, messages } = await invoke(env, "read", { path });
      const hits = (text.match(/displayed at/g) ?? []).length;
      assert(hits === 1, `dimension hint repeated ${hits} times: ${text}`);
      assert(text.includes("displayed at 2000x11"), text);
      const payloads = [...findImagePayloads(messages, "image/png"), ...findImagePayloads(messages, "image/jpeg")];
      assert(payloads.length === 1, `expected one processed image payload, got ${payloads.length}`);
      return "resized image normalized once with one dimension hint";
    });

    await runScenario("read.image_bmp_conversion_hint_once", async (env) => {
      const path = "tiny.bmp";
      writeFileSync(join(env.cwd, path), createTinyBmp1x1Red24bpp());
      const { text, messages } = await invoke(env, "read", { path });
      assert(text === "Read image file tiny.bmp [image/png]\n[Image converted from image/bmp to image/png.]", text);
      const hits = (text.match(/Image converted/g) ?? []).length;
      assert(hits === 1, `conversion hint repeated ${hits} times: ${text}`);
      assert(findImagePayloads(messages, "image/png").length === 1, "expected one converted PNG payload");
      return "BMP conversion hint emitted exactly once";
    });

    await runScenario("mutqueue.same_path_edit_then_write_request_order", async (env) => {
      const path = "same.txt";
      const target = join(env.cwd, path);
      writeFileSync(target, "before");
      const r = await runToolCalls(bin, env, mock, [
        { id: "queue_edit", name: "edit", args: { path, edits: [{ oldText: "before", newText: "after" }] } },
        { id: "queue_write", name: "write", args: { path, content: "before replacement" } },
      ], { mode: "json" });
      for (const id of ["queue_edit", "queue_write"]) {
        assert(getToolEndDetails(r.jsonEvents, id).event.isError === false, r.toolTextById.get(id) ?? id);
      }
      assert(readFileSync(target, "utf8") === "before replacement", "the later write lost request order");
      return "same-spelling edit completed before the later write";
    });

    await runScenario("mutqueue.edit_batch_preserves_both_changes_through_alias", async (env) => {
      const target = join(env.cwd, "target");
      const alias = join(env.cwd, "alias");
      writeFileSync(target, "alpha\nbeta\n");
      symlinkSync("target", alias);
      const r = await runToolCalls(bin, env, mock, [
        { id: "queue_alpha", name: "edit", args: { path: "target", edits: [{ oldText: "alpha", newText: "ALPHA" }] } },
        { id: "queue_beta", name: "edit", args: { path: "alias", edits: [{ oldText: "beta", newText: "BETA" }] } },
      ], { mode: "json" });
      for (const id of ["queue_alpha", "queue_beta"]) {
        assert(getToolEndDetails(r.jsonEvents, id).event.isError === false, r.toolTextById.get(id) ?? id);
      }
      assert(readFileSync(target, "utf8") === "ALPHA\nBETA\n", "a same-file edit was lost");
      assert(readlinkSync(alias) === "target", "the edit replaced the symlink");
      return "both edits survived and the alias still points to the target";
    });

    await runScenario("bash.linux_timeout_kills_group_without_sigterm", async (env) => {
      const { event, text } = await invoke(env, "bash", {
        command: "(trap 'echo TERM > signalled; exit' TERM; echo ready; sleep 10) & echo $! > group-child.pid; wait",
        timeout: 0.5,
      });
      assert(event.isError === true && text.startsWith("ready\n") && text.endsWith("Command timed out after 0.5 seconds"), text);
      assert(!existsSync(join(env.cwd, "signalled")), "timed-out group received SIGTERM");
      const child = Number(readFileSync(join(env.cwd, "group-child.pid"), "utf8").trim());
      assert(Number.isInteger(child) && child > 0 && await waitForProcessExit(child), `group child ${child} survived`);
      return "SIGKILL reached the group without running a TERM handler";
    });

    await runScenario("read.baseline_jpeg_converts_to_png_at_dimension_limit", async (env) => {
      const jpeg = createMinimalBaselineJpeg(2001, 8);
      const path = join(env.cwd, "wide.jpg");
      writeFileSync(path, jpeg);
      const { event, text, messages } = await invoke(env, "read", { path: "wide.jpg" });
      assert(event.isError === false && text.includes("[image/png]"), text);
      const pngs = findImagePayloads(messages, "image/png");
      assert(pngs.length === 1, `expected one converted PNG payload, got ${pngs.length}`);
      const png = Buffer.from(pngs[0], "base64");
      assertPngMagic(png, "baseline JPEG conversion");
      const dims = parseImageDimsFromBytes(png);
      assert(dims?.width === 2000 && dims.height === 8, JSON.stringify(dims));
      assert(readFileSync(path).equals(jpeg), "original JPEG changed");
      return "baseline JPEG decoded and transmitted as a valid PNG";
    });

    await runScenario("[#19242] rpc_bash.short_output_is_not_truncated", async (env) => {
      deepStrictEqual(await runShortUserBash(bin, env), {
        output: "done\n",
        exitCode: 0,
        cancelled: false,
        truncated: false,
      });
      return "user Bash returned its full output without a spill path";
    });

    await runScenario("[#19515] edit.public_parameters_omit_legacy_fields", async (env) => {
      const { code, stderr, requests } = await runCliPrompt(bin, env, mock, ["inspect tool schema"]);
      assert(code === 0 && requests.length === 1, stderr || "missing provider request");
      const tools = requests[0].body.tools as Array<{
        function: { name: string; parameters: { properties: Record<string, unknown> } };
      }>;
      const props = tools.find((tool) => tool.function?.name === "edit")?.function.parameters.properties;
      assert(props && "path" in props && "edits" in props, "missing edit tool schema");
      assert(!("oldText" in props) && !("newText" in props), JSON.stringify(props));
      return "the provider received an edit schema without top-level legacy fields";
    });

    await runScenario("[#19516] edit.prepares_top_level_legacy_replacement", async (env) => {
      const path = "file.txt";
      const replacement = { oldText: "before", newText: "after" };
      const actual = await capturePreparedEdit(bin, env, mock, { path, ...replacement });
      deepStrictEqual(actual, { path, edits: [replacement] });
      return "the extension received one canonical edit and no legacy fields";
    });

    await runScenario("[#19517] edit.prepares_legacy_replacement_after_existing_edits", async (env) => {
      const path = "file.txt";
      const first = { oldText: "a", newText: "b" };
      const legacy = { oldText: "c", newText: "d" };
      const actual = await capturePreparedEdit(bin, env, mock, { path, edits: [first], ...legacy });
      deepStrictEqual(actual, { path, edits: [first, legacy] });
      return "the extension received both replacements in order and no legacy fields";
    });

    await runScenario("[#19520] edit.executes_prepared_legacy_replacement", async (env) => {
      const path = "legacy.txt";
      const target = join(env.cwd, path);
      writeFileSync(target, "before\n");
      const { event } = await invoke(env, "edit", { path, oldText: "before", newText: "after" });
      assert(event.isError === false, JSON.stringify(event));
      deepStrictEqual((event.result as Record<string, unknown>).content, [
        { type: "text", text: "Successfully replaced 1 block(s) in legacy.txt." },
      ]);
      assert(readFileSync(target, "utf8") === "after\n", "prepared edit did not update the file exactly");
      return "the legacy edit produced the expected result block and file contents";
    });

    await runScenario("[#19521] edit.prepares_stringified_edits_as_an_array", async (env) => {
      const path = "file.txt";
      const edits = [{ oldText: "a", newText: "b" }];
      const actual = await capturePreparedEdit(bin, env, mock, { path, edits: JSON.stringify(edits) });
      deepStrictEqual(actual, { path, edits });
      return "the extension received the parsed array";
    });

    await runScenario("[#19522] edit.leaves_invalid_edits_string_unchanged_before_validation", async (env) => {
      const args = { path: "file.txt", edits: "not json" };
      const target = join(env.cwd, args.path);
      writeFileSync(target, "before\n");
      const { event, text } = await invoke(env, "edit", args);
      const marker = "\n\nReceived arguments:\n";
      const start = text.indexOf(marker);
      assert(event.isError === true && start >= 0 && text.startsWith('Validation failed for tool "edit":'), text);
      deepStrictEqual(JSON.parse(text.slice(start + marker.length)), args);
      assert(readFileSync(target, "utf8") === "before\n", "invalid input changed the file");
      return "validation received the unchanged string and rejected the edit";
    });

    await runScenario("[#19538] bash.signal_delivered_by_command_reports_128_plus_signal", async (env) => {
      for (const [signal, exitCode] of [["KILL", 137], ["TERM", 143]] as const) {
        const { event, text, details } = await invoke(env, "bash", { command: `kill -${signal} $$` });
        assert(
          event.isError === true && text === `(no output)\n\nCommand exited with code ${exitCode}`,
          `SIG${signal}: ${text}`,
        );
        assert(details?.truncation === undefined && details?.fullOutputPath === undefined, JSON.stringify(details));
      }
      return "SIGKILL and SIGTERM produced exit codes 137 and 143";
    });

    await runScenario("[#19681] mutqueue.parallel_edits_preserve_both_replacements", async (env) => {
      const path = "parallel-edit.txt";
      const target = join(env.cwd, path);
      const disjoint = join(env.cwd, "disjoint.txt");
      writeFileSync(target, "alpha\nbeta\ngamma\n");
      const fixtureTimeoutMs = 15_000;
      const pause = pauseFileOperation(env, "rename", path, fixtureTimeoutMs);
      const result = runToolCalls(bin, env, mock, [{
        id: "parallel_edits",
        name: "codemode",
        args: { code: `
          const results = await Promise.all([
            tools.edit({ path: ${JSON.stringify(path)}, edits: [{ oldText: "alpha", newText: "ALPHA" }] }),
            tools.edit({ path: ${JSON.stringify(path)}, edits: [{ oldText: "beta", newText: "BETA" }] }),
            tools.write({ path: "disjoint.txt", content: "finished" }),
          ]);
          return results;
        ` },
      }], { mode: "json", timeoutMs: 45_000 }, ["--codemode"]);
      // Observe failures immediately while the fixture is waiting for the first rename.
      void result.catch(() => {});
      try {
        await Promise.race([pause.beforeAbort(), result.then(() => {
          throw new Error("the batch settled before the first edit reached its rename");
        })]);
        await waitForFixture(
          () => existsSync(disjoint) && readFileSync(disjoint, "utf8") === "finished",
          "parallel write",
          fixtureTimeoutMs,
        );
      } finally {
        pause.afterAbort();
        await result.catch(() => {});
      }
      const outcome = await result;
      const { event } = getToolEndDetails(outcome.jsonEvents, "parallel_edits");
      const text = outcome.toolTextById.get("parallel_edits") ?? "";
      assert(event.isError === false && text.match(/Successfully replaced 1 block\(s\)/g)?.length === 2, text);
      assert(readFileSync(target, "utf8") === "ALPHA\nBETA\ngamma\n", "a parallel edit was lost");
      return "concurrent built-in edits kept both changes while a separate mutation completed";
    });

    await runScenario("[#19687] mutqueue.unused_unresolvable_spellings_do_not_block_edit", async (env) => {
      const loop = join(env.cwd, "meeting notes.md");
      symlinkSync("meeting notes.md", loop);
      const tooLongAlias = `${"a".repeat(250)} AM.x`;
      for (const path of ["meeting\u3000notes.md", tooLongAlias]) {
        const target = join(env.cwd, path);
        writeFileSync(target, "before");
        const { event, text } = await invoke(env, "edit", {
          path, edits: [{ oldText: "before", newText: "after" }],
        });
        assert(event.isError === false, text);
        assert(readFileSync(target, "utf8") === "after", `edit did not update ${path}`);
      }
      assert(readlinkSync(loop) === "meeting notes.md", "edit altered the unused symlink loop");
      return "a symlink loop and a path component exceeding NAME_MAX were irrelevant to the edits";
    });

    await runScenario("[#19518] edit.preserves_prepared_modern_input", async (env) => {
      const args = { path: "file.txt", edits: [{ oldText: "a", newText: "b" }] };
      deepStrictEqual(await capturePreparedEdit(bin, env, mock, args), args);
      return "the tool_call hook received the modern argument object unchanged";
    });

    // Hold the first real write at its rename while a separate write records
    // that the codemode batch can make progress on another path.
    const checkMutationOrder = async (
      env: IsolatedEnv, second?: { path: string; tool: "edit" | "write" },
    ) => {
      const path = "ordered.txt";
      const target = join(env.cwd, path);
      const other = join(env.cwd, "other.txt");
      const original = "before\nkept\n";
      writeFileSync(target, original);
      const alias = second && second.path !== path ? join(env.cwd, second.path) : undefined;
      if (alias) symlinkSync(path, alias);
      const gate = pauseFileOperation(env, "rename", path, 15_000, alias);
      const competingCall = second?.tool === "edit"
        ? `tools.edit({ path: ${JSON.stringify(second.path)}, edits: [{ oldText: "kept", newText: "second" }] }),`
        : second?.tool === "write"
          ? `tools.write({ path: ${JSON.stringify(second.path)}, content: "second\\n" }),`
          : "";
      const running = runToolCalls(bin, env, mock, [{
        id: "ordered_mutations",
        name: "codemode",
        args: { code: `
          return await Promise.all([
            tools.edit({ path: "ordered.txt", edits: [{ oldText: "before", newText: "first" }] }),
            ${competingCall}
            tools.write({ path: "other.txt", content: "done" }),
          ]);
        ` },
      }], { mode: "json", timeoutMs: 45_000 }, ["--codemode"]);
      void running.catch(() => {});
      try {
        await gate.beforeAbort();
        await waitForFixture(() => existsSync(other) && readFileSync(other, "utf8") === "done",
          "disjoint mutation", 15_000);
        assert(readFileSync(target, "utf8") === original, "same-file mutation bypassed the held rename");
      } finally {
        gate.afterAbort();
        await running.catch(() => {});
      }
      const outcome = await running;
      const { event } = getToolEndDetails(outcome.jsonEvents, "ordered_mutations");
      const text = outcome.toolTextById.get("ordered_mutations") ?? "";
      assert(event.isError === false, text);
      const expected = second?.tool === "write" ? "second\n" : second ? "first\nsecond\n" : "first\nkept\n";
      assert(readFileSync(target, "utf8") === expected, text);
      if (alias) assert(readlinkSync(alias) === path, "symlink replaced");
    };

    await runScenario("[#19677] mutqueue.same_file_serializes_concurrent_operations", async (env) => {
      await checkMutationOrder(env, { path: "ordered.txt", tool: "edit" });
      return "the concurrent same-file edits serialized and both replacements survived";
    });

    await runScenario("[#19678] mutqueue.disjoint_mutation_completes_while_another_is_held", async (env) => {
      await checkMutationOrder(env);
      return "the disjoint write completed before the held rename was released";
    });

    await runScenario("[#19679] mutqueue.symlink_alias_waits_for_target", async (env) => {
      await checkMutationOrder(env, { path: "alias.txt", tool: "edit" });
      return "the edit through the symlink waited for the target edit and preserved the link";
    });

    await runScenario("[#19682] mutqueue.edit_and_write_share_queue", async (env) => {
      await checkMutationOrder(env, { path: "alias.txt", tool: "write" });
      return "the write followed the edit of the same file";
    });

    await runScenario("[#19685] mutqueue.edit_lookup_keeps_request_order", async (env) => {
      for (const path of ["meeting notes.md", "meeting\u3000notes.md"]) {
        const name = "meeting notes.md";
        const target = join(env.cwd, name);
        writeFileSync(target, "before");
        const result = await runToolCalls(bin, env, mock, [
          { id: "edit_first", name: "edit", args: { path, edits: [{ oldText: "before", newText: "after" }] } },
          { id: "write_second", name: "write", args: { path: name, content: "before replacement" } },
        ], { mode: "json" });
        for (const id of ["edit_first", "write_second"]) {
          assert(getToolEndDetails(result.jsonEvents, id).event.isError === false, result.toolTextById.get(id) ?? id);
        }
        assert(readFileSync(target, "utf8") === "before replacement", path);
      }
      return "both literal and alternate-spelling edits completed before the later write";
    });

    await runScenario("[#19786] read.recognizes_complete_gif_signatures_without_suffixes", async (env) => {
      for (const version of ["87a", "89a"]) {
        const image = Buffer.from(createMinimalGif89a(2, 2));
        image.write(version, 3, "ascii");
        const path = `gif-${version}`;
        writeFileSync(join(env.cwd, path), image);
        const { event, text, messages } = await invoke(env, "read", { path });
        assert(event.isError === false && text === `Read image file ${path} [image/gif]`, text);
        deepStrictEqual(findImagePayloads(messages, "image/gif"), [image.toString("base64")]);
      }
      return "both GIF signatures produced GIF attachments";
    });

    const checkBmpRead = async (env: IsolatedEnv, autoResize: boolean, width: number) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ images: { autoResize } }));
      const bmp = Buffer.alloc(54 + width * 3 + ((4 - (width * 3) % 4) % 4));
      bmp.set(createTinyBmp1x1Red24bpp());
      bmp.writeUInt32LE(bmp.length, 2);
      bmp.writeInt32LE(width, 18);
      bmp.writeUInt32LE(bmp.length - 54, 34);
      const path = "unnamed-image";
      writeFileSync(join(env.cwd, path), bmp);
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false && text.startsWith(`Read image file ${path} [image/png]\n[Image converted from image/bmp to image/png.]`), text);
      const pngs = findImagePayloads(messages, "image/png");
      assert(pngs.length === 1, text);
      const png = Buffer.from(pngs[0], "base64");
      assertPngMagic(png, "BMP attachment");
      deepStrictEqual(parseImageDimsFromBytes(png), { width: autoResize ? Math.min(width, 2000) : width, height: 1 });
      assert(readFileSync(join(env.cwd, path)).equals(bmp), "source BMP changed");
      return text;
    };

    await runScenario("[#19787] read.detects_bmp_without_a_filename_extension", async (env) => {
      await checkBmpRead(env, true, 1);
      return "BMP magic triggered a PNG attachment";
    });

    await runScenario("[#19788] read.converts_bmp_with_auto_resize_disabled", async (env) => {
      const text = await checkBmpRead(env, false, 2400);
      assert(!text.includes("Multiply coordinates"), text);
      return "conversion preserved the oversized BMP dimensions with autoResize disabled";
    });

    await runScenario("[#19789] read.converts_bmp_before_resizing", async (env) => {
      const text = await checkBmpRead(env, true, 2400);
      assert(text.endsWith("[Image: original 2400x1, displayed at 2000x1. Multiply coordinates by 1.20 to map to original image.]"), text);
      return "the converted image was resized and reported the original dimensions";
    });

    await runScenario("[#19790] read.png_conversion_preserves_original_bytes", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ images: { autoResize: false } }));
      const path = "already-png";
      const png = Buffer.from(createSolidRgbPng(2, 2, 30, 60, 90));
      writeFileSync(join(env.cwd, path), png);
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false && text === `Read image file ${path} [image/png]`, text);
      deepStrictEqual(findImagePayloads(messages, "image/png"), [png.toString("base64")]);
      return "the PNG conversion path passed through the existing PNG";
    });

    await runScenario("[#19795] read.keeps_image_within_default_limits", async (env) => {
      const path = "small.png";
      const png = Buffer.from(createSolidRgbPng(2, 2, 50, 90, 130));
      writeFileSync(join(env.cwd, path), png);
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false && text === `Read image file ${path} [image/png]`, text);
      deepStrictEqual(findImagePayloads(messages, "image/png"), [png.toString("base64")]);
      return "the original PNG bytes reached the provider without a dimension note";
    });

    await runScenario("[#19796] read.resizes_to_both_default_dimension_limits", async (env) => {
      const path = "tall.png";
      writeFileSync(join(env.cwd, path), createSolidRgbPng(40, 2400, 50, 90, 130));
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false && text.includes("original 40x2400, displayed at 33x2000"), text);
      const images = ["image/png", "image/jpeg"].flatMap(mime => findImagePayloads(messages, mime));
      assert(images.length === 1, text);
      deepStrictEqual(parseImageDimsFromBytes(Buffer.from(images[0], "base64")), { width: 33, height: 2000 });
      return "the PNG was reduced proportionally to the height limit";
    });

    await runScenario("[#19800] read.keeps_jpeg_within_default_limits", async (env) => {
      const path = "small.jpg";
      const jpeg = Buffer.from(createMinimalBaselineJpeg(2, 2));
      writeFileSync(join(env.cwd, path), jpeg);
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false && text === `Read image file ${path} [image/jpeg]`, text);
      deepStrictEqual(findImagePayloads(messages, "image/jpeg"), [jpeg.toString("base64")]);
      return "a valid small JPEG was passed through as JPEG";
    });

    await runScenario("[#19803] read.omits_attachment_when_image_cannot_be_resized", async (env) => {
      const path = "unresizable.png";
      // Valid signature and IHDR without any pixel data. Neither decoder can
      // make an inline attachment from this input.
      writeFileSync(join(env.cwd, path), createSolidRgbPng(2, 2, 12, 34, 56).slice(0, 33));
      const { event, messages } = await invoke(env, "read", { path });
      assert(event.isError === false, JSON.stringify(event));
      deepStrictEqual((event.result as { content: unknown[] }).content, [{
        type: "text",
        text: `Read image file ${path} [image/png]\n[Image omitted: could not be resized below the inline image size limit.]`,
      }]);
      assert(countImageBlocks(messages) === 0, "unresizable image was forwarded");
      return "the result contained the upstream omission notice as its only block";
    });

    await runScenario("[#20780] read.stream_matches_whole_file_across_ranges", async (env) => {
      const path = "read-matrix.txt";
      const body = "short\r\n" + "é".repeat(33_000) + "\nalpha\n\nomega\n";
      writeFileSync(join(env.cwd, path), body);
      const calls: ToolCallSpec[] = [];
      for (const offset of [undefined, 2, 3, 6, 7]) {
        for (const limit of [undefined, 0, 1, 6]) {
          calls.push({ id: `range_${calls.length}`, name: "read", args: { path, offset, limit } });
        }
      }
      const result = await runToolCalls(bin, env, mock, calls, { mode: "json" });
      for (const call of calls) {
        const args = call.args as { offset?: number; limit?: number };
        const expected = streamReferenceRead(body, path, args.offset, args.limit);
        const { event, details } = getToolEndDetails(result.jsonEvents, call.id);
        const content = (event.result as { content: unknown[] }).content;
        const error = "error" in expected;
        assert(event.isError === error, JSON.stringify(event));
        deepStrictEqual(content, [{ type: "text", text: error ? expected.error : expected.text }]);
        if (!error) {
          const start = Math.max(0, (args.offset ?? 1) - 1);
          const end = args.limit === undefined ? undefined : start + args.limit;
          const truncation = streamTruncateHead(body.split("\n").slice(start, end).join("\n"));
          deepStrictEqual(details, truncation.truncated ? {
            truncation: { ...truncation, lastLinePartial: false, maxLines: STREAM_MAX_LINES, maxBytes: STREAM_MAX_BYTES },
          } : undefined);
        }
      }
      return "ranges crossing a chunk boundary matched the whole-file reference, including errors and details";
    });

    await runScenario("[#20781] read.serializes_truncation_details_in_upstream_order", async (env) => {
      const path = "rows.txt";
      const lines = Array.from({ length: 2001 }, (_, i) => `line ${i}`);
      const source = lines.join("\n");
      const content = lines.slice(0, 2000).join("\n");
      writeFileSync(join(env.cwd, path), source);
      const { event, details } = await invoke(env, "read", { path, offset: 1 });
      assert(event.isError === false, JSON.stringify(event));
      assert(JSON.stringify(details) === JSON.stringify({ truncation: {
        content,
        truncated: true,
        truncatedBy: "lines",
        totalLines: 2001,
        totalBytes: Buffer.byteLength(source),
        outputLines: 2000,
        outputBytes: Buffer.byteLength(content),
        lastLinePartial: false,
        firstLineExceedsLimit: false,
        maxLines: 2000,
        maxBytes: 51200,
      } }), "truncation key order or value changed");
      return "the JSON result retained every upstream truncation field in order";
    });

    await runScenario("[#20782] read.decodes_valid_and_malformed_utf8_across_chunks", async (env) => {
      const path = "split.txt";
      const prefix = "a".repeat(65534) + "\n";
      const raw = Buffer.concat([
        Buffer.from(prefix + "é€😀\n"),
        Buffer.from([0x61, 0xc3, 0x0a, 0xe2, 0x82, 0x0a, 0xff, 0xfe, 0x80, 0xf0, 0x9f, 0x98, 0x0a, 0xed, 0xa0, 0x80]),
      ]);
      writeFileSync(join(env.cwd, path), raw);
      const { event, text } = await invoke(env, "read", { path, offset: 2 });
      assert(event.isError === false && text === raw.subarray(prefix.length).toString("utf8"), JSON.stringify(text));
      return "a split UTF-8 character and malformed sequences decoded like Buffer.toString";
    });

    await runScenario("[#20784] read.default_stream_reads_ranges_and_rejects_directories", async (env) => {
      const path = "local.txt";
      const rows = Array.from({ length: 3000 }, (_, i) => `${i} ${"w".repeat(i % 40)}`);
      writeFileSync(join(env.cwd, path), rows.join("\n"));
      const result = await runToolCalls(bin, env, mock, [
        { id: "whole_file", name: "read", args: { path } },
        { id: "window", name: "read", args: { path, offset: 1500, limit: 10 } },
        { id: "directory", name: "read", args: { path: env.cwd } },
      ], { mode: "json" });
      assert(result.toolTextById.get("whole_file") === rows.slice(0, 2000).join("\n") +
        "\n\n[Showing lines 1-2000 of 3000. Use offset=2001 to continue.]", "whole file differs");
      assert(result.toolTextById.get("window") === rows.slice(1499, 1509).join("\n") +
        "\n\n[1491 more lines in file. Use offset=1510 to continue.]", "window differs");
      assert(getToolEndDetails(result.jsonEvents, "directory").event.isError === true &&
        result.toolTextById.get("directory")?.includes("EISDIR"), "directory did not report EISDIR");
      return "the local stream returned the expected whole-file and range output";
    });

    await runScenario("[#20785] read.snapshots_size_before_a_concurrent_append", async (env) => {
      const path = "growing.txt";
      const file = join(env.cwd, path);
      writeFileSync(file, "head\n" + "x".repeat(200_000));
      const gate = pauseFileOperation(env, "pread", path);
      const running = invoke(env, "read", { path, limit: 1 });
      void running.catch(() => {});
      try {
        await gate.beforeAbort();
        appendFileSync(file, "\nadded");
      } finally {
        gate.afterAbort();
        await running.catch(() => {});
      }
      const { event, text } = await running;
      assert(event.isError === false && text === "head\n\n[1 more lines in file. Use offset=2 to continue.]", text);
      const next = await invoke(env, "read", { path, offset: 3 });
      assert(next.event.isError === false && next.text === "added", next.text);
      return "the first read used the opened size and a later read saw the append";
    });

    await runScenario("[#21590] bash.uses_plain_timeout_while_shell_is_running", async (env) => {
      // exec keeps the timed-out process in the shell's own PID.
      const { event, text, details } = await invoke(env, "bash", {
        command: "echo started; exec sleep 30",
        timeout: 0.3,
      });
      assert(event.isError === true && text === "started\n\n\nCommand timed out after 0.3 seconds", JSON.stringify(text));
      assert(details?.truncation === undefined && details?.fullOutputPath === undefined, JSON.stringify(details));
      return "the running shell's timeout used the upstream plain message";
    });

    await runScenario("[#19686] mutqueue.disjoint_write_completes_during_edit_lookup", async (env) => {
      const editPath = "meeting\u3000notes.md";
      const target = join(env.cwd, "meeting notes.md");
      const other = join(env.cwd, "other.md");
      writeFileSync(target, "before");
      const gate = pauseFileOperation(env, "lookup", join(env.cwd, editPath), 15_000);
      const running = runToolCalls(bin, env, mock, [{
        id: "disjoint_lookup",
        name: "codemode",
        args: { code: `
          return await Promise.all([
            tools.edit({ path: ${JSON.stringify(editPath)}, edits: [{ oldText: "before", newText: "after" }] }),
            tools.write({ path: "other.md", content: "other" }),
          ]);
        ` },
      }], { mode: "json", timeoutMs: 45_000 }, ["--codemode"]);
      void running.catch(() => {});
      try {
        await gate.beforeAbort();
        await waitForFixture(() => existsSync(other) && readFileSync(other, "utf8") === "other",
          "disjoint write during edit lookup", 15_000);
        assert(readFileSync(target, "utf8") === "before", "edit completed while lookup was held");
      } finally {
        gate.afterAbort();
        await running.catch(() => {});
      }
      assert(readFileSync(target, "utf8") === "after", (await running).toolTextById.get("disjoint_lookup") ?? "");
      return "a write to another file completed before the edit's path lookup returned";
    });

    await runScenario("[#19689] find.observes_abort_during_git_ancestor_lookup", async (env) => {
      const path = join(env.cwd, "search");
      mkdirSync(path);
      writeFileSync(join(path, "match.ts"), "const found = true;");
      const gate = pauseFileOperation(env, "lookup", join(path, ".git"), 10_000);
      try {
        const { toolEnd, text } = await runRpcAbortToolScenario(bin, env, mock,
          { id: "find_lookup", name: "find", args: { path, pattern: "*.ts" } }, gate);
        assert(toolEnd.isError === true && text === "Operation aborted", text);
      } finally {
        gate.afterAbort();
      }
      return "find stopped when its pending .git lookup returned";
    });

    await runScenario("[#19779] grep.observes_abort_during_path_lookup", async (env) => {
      for (const path of ["missing.txt", "meeting\u3000notes"]) {
        const gate = pauseFileOperation(env, "lookup", join(env.cwd, path), 10_000);
        rmSync(join(env.cwd, "io-started"), { force: true });
        rmSync(join(env.cwd, "release-io"), { force: true });
        try {
          const { toolEnd, text } = await runRpcAbortToolScenario(bin, env, mock,
            { id: "grep_lookup", name: "grep", args: { path, pattern: "a" } }, gate);
          assert(toolEnd.isError === true && text === "Operation aborted", text);
        } finally {
          gate.afterAbort();
        }
      }
      return "aborts during either a single path probe or alternate spelling lookup took precedence over ENOENT";
    });

    await runScenario("[#19797] read.reduces_images_over_the_encoded_byte_limit", async (env) => {
      const path = "large.png";
      const png = Buffer.from(createNoiseRgbPng(1800, 1200));
      assert(png.toString("base64").length >= 4_718_592, "source fixture fits without resizing");
      writeFileSync(join(env.cwd, path), png);
      const { event, text, messages } = await invoke(env, "read", { path });
      const images = ["image/png", "image/jpeg"].flatMap(mime => findImagePayloads(messages, mime));
      assert(event.isError === false && images.length === 1 && images[0].length < 4_718_592, text);
      assert(Buffer.from(images[0], "base64").length < png.length, "image was not reduced");
      return "an image within the dimension limits was reduced to fit the base64 budget";
    });

    await runScenario("[#21237] bash.linux_timeout_sends_kill_to_the_entire_group", async (env) => {
      const pidPath = join(env.cwd, "child.pid");
      const fifo = Bun.spawnSync(["mkfifo", join(env.cwd, "idle")]);
      assert(fifo.exitCode === 0, fifo.stderr.toString());
      try {
        const { event, text } = await invoke(env, "bash", {
          command: "bash -c 'trap \"echo TERM > signalled\" TERM; echo ready > child.ready; exec 3<>idle; read -r -u 3' & echo $! > child.pid; wait",
          timeout: 2,
        });
        assert(event.isError === true && text === "Command timed out after 2 seconds", text);
        assert(existsSync(join(env.cwd, "child.ready")) && !existsSync(join(env.cwd, "signalled")), "child did not reach its blocking read or received SIGTERM");
        const pid = Number(readFileSync(pidPath, "utf8").trim());
        assert(Number.isSafeInteger(pid) && pid > 1 && await waitForProcessExit(pid), "child survived the group kill");
      } finally {
        await stopFixtureProcess(pidPath);
      }
      return "the descendant was killed without running its SIGTERM handler";
    });

    await runScenario("[#21589] bash.timeout_reports_shell_exit_while_background_output_is_active", async (env) => {
      const pidPath = join(env.cwd, "ticker.pid");
      writeFileSync(join(env.cwd, "ticker.py"), "import time\nwhile True:\n    print('tick', flush=True)\n    time.sleep(0.02)\n");
      try {
        const { event, text } = await invoke(env, "bash", {
          command: "python3 ticker.py & echo $! > ticker.pid; sleep 0.2; echo boom >&2; exit 3",
          timeout: 2,
        });
        assert(event.isError === true && text.includes("boom\n") && text.includes("tick\n"), text);
        const timing = text.match(/Command timed out after 2 seconds\. The shell exited with code 3 after ([\d.]+) seconds, but background processes it started kept writing output until the timeout\.$/);
        assert(timing && Number(timing[1]) >= 0.2, text);
      } finally {
        await stopFixtureProcess(pidPath);
      }
      return "the error retained the shell's exit code and elapsed run time";
    });

    await runScenario("[#21677] bash.releases_quiet_held_stdio_before_its_owner_exits", async (env) => {
      const pidPath = join(env.cwd, "quiet.pid");
      try {
        const { event, text } = await invoke(env, "bash", {
          command: "sleep 30 & echo $! > quiet.pid; echo DONE; exit 0",
          timeout: 5,
        });
        assert(event.isError === false && text === "DONE\n", text);
        const pid = Number(readFileSync(pidPath, "utf8").trim());
        assert(Number.isSafeInteger(pid) && pid > 1, "invalid quiet child PID");
        process.kill(pid, 0);
      } finally {
        await stopFixtureProcess(pidPath);
      }
      return "the tool returned successfully while the quiet pipe owner was still alive";
    });

    await runScenario("[#21704] find.posix_root_preserves_first_segment_and_directory_slash", async (env) => {
      const child = join(env.cwd, "root-search-result");
      mkdirSync(child);
      const { event, text } = await invoke(env, "find", { pattern: child, path: "/", limit: 2 });
      assert(event.isError === false && text === child.slice(1) + "/", JSON.stringify(text));
      return "the absolute directory was reported relative to root with one trailing slash";
    });

    // Pi's path-glob and spelling regressions against the compiled tools.
    const seedPaths = (root: string, paths: Record<string, string>) => {
      for (const [path, content] of Object.entries(paths)) {
        const file = join(root, path);
        mkdirSync(resolve(file, ".."), { recursive: true });
        writeFileSync(file, content);
      }
    };
    const expectFind = async (env: IsolatedEnv, path: string, pattern: string, expected: string[]) => {
      const { event, text } = await invoke(env, "find", { path, pattern });
      assert(event.isError === false, text);
      deepStrictEqual(text === "No files found matching pattern" ? [] : text.split("\n").sort(), expected);
    };
    const expectRead = async (env: IsolatedEnv, path: string, expected: string) => {
      const { event, text } = await invoke(env, "read", { path });
      assert(event.isError === false && text === expected, JSON.stringify({ path, text }));
    };
    const sourceTree = { "src/a.ts": "", "lib/b.ts": "", "test/c.ts": "", "pkg/src/d.ts": "" };
    const specTree = {
      "src/direct.spec.ts": "",
      "src/foo/bar/example.spec.ts": "",
      "some/parent/child/test.spec.ts": "",
      "some/parent/child/file.ext": "",
    };

    await runScenario("[#21597] find.ancestor_names_cannot_satisfy_relative_globs", async (env) => {
      seedPaths(join(env.cwd, "src/app"), sourceTree);
      await expectFind(env, "src/app", "src/**/*.ts", ["src/a.ts"]);
      await expectFind(env, "src/app", "app/**/*.ts", []);
      return "only directories below the search root satisfied the relative patterns";
    });

    await runScenario("[#21598] find.anchored_relative_and_absolute_globs", async (env) => {
      const root = join(env.cwd, "src/app");
      seedPaths(root, { ...sourceTree, "lib/nested/deeper.ts": "", "pkg/src/nested/e.ts": "" });
      await expectFind(env, root, "src/*.ts", ["src/a.ts"]);
      await expectFind(env, root, "./src/*.ts", ["src/a.ts"]);
      await expectFind(env, root, "pkg/src/*.ts", ["pkg/src/d.ts"]);
      await expectFind(env, root, "**/src/*.ts", ["pkg/src/d.ts", "src/a.ts"]);
      await expectFind(env, root, "**/src/**/*.ts", ["pkg/src/d.ts", "pkg/src/nested/e.ts", "src/a.ts"]);
      await expectFind(env, root, "*.ts", [
        "lib/b.ts", "lib/nested/deeper.ts", "pkg/src/d.ts", "pkg/src/nested/e.ts", "src/a.ts", "test/c.ts",
      ]);
      await expectFind(env, root, join(root, "lib/*.ts"), ["lib/b.ts"]);
      await expectFind(env, join(root, "lib"), join(root, "lib/*.ts"), ["b.ts"]);
      await expectFind(env, join(root, "lib"), join(root, "l?b/*.ts"), ["b.ts"]);
      return "relative and absolute paths stayed anchored, while basename and globstar patterns reached deeper files";
    });

    await runScenario("[#21599] find.relative_glob_with_metacharacters_in_search_directory", async (env) => {
      const path = "w*?[1]{x,y}/src";
      seedPaths(join(env.cwd, path), sourceTree);
      seedPaths(join(env.cwd, "waax1x/src"), { "src/decoy.ts": "" });
      await expectFind(env, path, "src/*.ts", ["src/a.ts"]);
      return "the search directory's metacharacters were treated as literal filename bytes";
    });

    await runScenario("[#21600] find.relative_smart_case_under_uppercase_directory", async (env) => {
      seedPaths(join(env.cwd, "Upper"), { "src/A.ts": "", "src/b.ts": "" });
      await expectFind(env, "Upper", "src/a.ts", ["src/A.ts"]);
      await expectFind(env, "Upper", "src/B.ts", []);
      await expectFind(env, "Upper", join(env.cwd, "Upper/src/a.ts"), []);
      return "only the relative pattern controlled smart case";
    });

    await runScenario("[#21601] find.relative_path_glob_through_a_symlinked_root", async (env) => {
      seedPaths(join(env.cwd, "src/app"), sourceTree);
      symlinkSync("app", join(env.cwd, "src/link"));
      await expectFind(env, "src/link", "src/**/*.ts", ["src/a.ts"]);
      await expectFind(env, "src/link", join(env.cwd, "src/link/src/*.ts"), ["src/a.ts"]);
      await expectFind(env, "src/link", join(env.cwd, "src/app/src/*.ts"), ["src/a.ts"]);
      return "the symlink target was searched and results stayed relative to the selected root";
    });

    await runScenario("[#21633] find.basename_glob_matches_at_every_depth", async (env) => {
      seedPaths(env.cwd, specTree);
      await expectFind(env, ".", "*.spec.ts", [
        "some/parent/child/test.spec.ts", "src/direct.spec.ts", "src/foo/bar/example.spec.ts",
      ]);
      return "the basename pattern reached both subtrees at different depths";
    });

    await runScenario("[#21634] find.trailing_globstar_excludes_its_parent", async (env) => {
      seedPaths(env.cwd, { ...specTree, "some/parent/child/sub/leaf": "" });
      await expectFind(env, ".", "some/parent/child/**", [
        "some/parent/child/file.ext", "some/parent/child/sub/", "some/parent/child/sub/leaf",
        "some/parent/child/test.spec.ts",
      ]);
      return "the trailing globstar matched descendants with the directory suffix intact";
    });

    await runScenario("[#21635] find.leading_globstar_matches_path_segments_at_multiple_depths", async (env) => {
      seedPaths(env.cwd, { ...specTree, "parent/child/top.txt": "", "some/parent/other/no.txt": "" });
      await expectFind(env, ".", "**/parent/child/*", [
        "parent/child/top.txt", "some/parent/child/file.ext", "some/parent/child/test.spec.ts",
      ]);
      return "the leading globstar consumed zero or more directory components";
    });

    await runScenario("[#21636] find.middle_globstar_matches_direct_and_nested_files", async (env) => {
      seedPaths(env.cwd, specTree);
      await expectFind(env, ".", "src/**/*.spec.ts", ["src/direct.spec.ts", "src/foo/bar/example.spec.ts"]);
      return "a globstar inside the pattern reached both direct and nested spec files";
    });

    await runScenario("[#21637] find.single_star_stays_within_one_directory_component", async (env) => {
      seedPaths(env.cwd, specTree);
      await expectFind(env, ".", "src/*.spec.ts", ["src/direct.spec.ts"]);
      await expectFind(env, ".", "src/**.spec.ts", ["src/direct.spec.ts"]);
      await expectFind(env, ".", "src/***/example.spec.ts", []);
      return "only a whole double-star segment can cross directories";
    });

    await runScenario("[#21639] find.braces_and_negated_classes_in_path_globs", async (env) => {
      seedPaths(env.cwd, { ...specTree, "src/a&b (1).ts": "", "src/x&b (1).ts": "" });
      await expectFind(env, ".", "{src,some}/**/[et]*.spec.ts", [
        "some/parent/child/test.spec.ts", "src/foo/bar/example.spec.ts",
      ]);
      await expectFind(env, ".", "src/[!x]&b (1).ts", ["src/a&b (1).ts"]);
      return "brace alternatives, character classes, and literal shell punctuation each matched the intended paths";
    });

    await runScenario("[#21640] find.path_glob_counts_one_result_past_the_limit", async (env) => {
      seedPaths(env.cwd, specTree);
      const { event, text, details } = await invoke(env, "find", { pattern: "src/**/*.spec.ts", limit: 1 });
      const [match] = text.split("\n");
      assert(event.isError === false && details?.resultLimitReached === 1, text);
      assert(["src/direct.spec.ts", "src/foo/bar/example.spec.ts"].includes(match), text);
      assert(text === `${match}\n\n[1 results limit reached. Use limit=2 for more, or refine pattern]`, text);
      const exact = await invoke(env, "find", { pattern: "src/**/*.spec.ts", limit: 2 });
      assert(exact.event.isError === false && exact.details?.resultLimitReached === undefined, exact.text);
      deepStrictEqual(exact.text.split("\n").sort(), ["src/direct.spec.ts", "src/foo/bar/example.spec.ts"]);
      return "overflow reported a structured limit notice, and exactly two matches had no notice";
    });

    await runScenario("[#21641] find.posix_backslash_escapes_a_literal_star_in_a_path", async (env) => {
      seedPaths(env.cwd, { "src/*.ts": "", "src/other.ts": "" });
      await expectFind(env, ".", String.raw`src/\*.ts`, ["src/*.ts"]);
      return "the escaped star matched the filename containing a star";
    });

    await runScenario("[#21643] find.deep_gitignore_rules_stay_inside_their_subtrees", async (env) => {
      seedPaths(env.cwd, {
        "a/.gitignore": "ignored.txt\n",
        "a/deep/.gitignore": "secret.txt\n",
        "a/ignored.txt": "", "a/kept.txt": "",
        "a/deep/ignored.txt": "", "a/deep/secret.txt": "", "a/deep/kept.txt": "",
        "b/ignored.txt": "", "b/secret.txt": "", "b/kept.txt": "", "root.txt": "",
      });
      await expectFind(env, ".", "**/*.txt", [
        "a/deep/kept.txt", "a/kept.txt", "b/ignored.txt", "b/kept.txt", "b/secret.txt", "root.txt",
      ]);
      return "both ignore files applied under a/ while b/ retained its identically named files";
    });

    await runScenario("[#20530] read.home_relative_path_uses_the_isolated_home", async (env) => {
      seedPaths(env.home, { "Documents/file.txt": "from home" });
      seedPaths(env.cwd, { "~/Documents/file.txt": "from cwd" });
      await expectRead(env, "~/Documents/file.txt", "from home");
      return "tilde and slash selected the file below HOME";
    });

    await runScenario("[#20536] write.tilde_prefixed_filename_is_relative_to_cwd", async (env) => {
      const path = "~draft.md";
      seedPaths(env.home, { [path]: "home copy" });
      const { event, text } = await invoke(env, "write", { path, content: "cwd copy" });
      assert(event.isError === false, text);
      assert(readFileSync(join(env.cwd, path), "utf8") === "cwd copy", text);
      assert(readFileSync(join(env.home, path), "utf8") === "home copy", text);
      return "the write kept the leading tilde and used the working directory";
    });

    await runScenario("[#20546] read.normalized_space_is_tried_with_curly_apostrophe", async (env) => {
      seedPaths(env.cwd, { "Capture d’écran 2024-01-01.png": "plain space, curly quote" });
      await expectRead(env, "Capture d'écran\u00a02024-01-01.png", "plain space, curly quote");
      return "a single lookup combined the space and apostrophe fallbacks";
    });

    await runScenario("read.spelling_priority_follows_files_removed_from_disk", async (env) => {
      const requested = "d'é\u3000 AM.txt";
      const spellings = [
        requested, "d'é\u3000\u202fAM.txt", "d'e\u0301\u3000 AM.txt", "d’é\u3000 AM.txt", "d’e\u0301\u3000 AM.txt",
        "d'é  AM.txt", "d'é \u202fAM.txt", "d'e\u0301  AM.txt", "d’é  AM.txt", "d’e\u0301  AM.txt",
      ];
      seedPaths(env.cwd, Object.fromEntries(spellings.map((name, i) => [name, `candidate ${i}`])));
      for (const [i, name] of spellings.entries()) {
        await expectRead(env, requested, `candidate ${i}`);
        rmSync(join(env.cwd, name));
      }
      const { event, text } = await invoke(env, "read", { path: requested });
      assert(event.isError === true && text.includes("ENOENT") && text.includes(requested), text);
      return "each successive read chose the first spelling still on disk";
    });

    await runScenario("[#20553] read.spelling_fallback_preserves_the_working_directory_and_home", async (env) => {
      const cwd = join(env.cwd, "O'Brien café 10 AM.d");
      const home = join(env.home, "O'Brien café 10 AM.d");
      env.env.HOME = home;
      const exactHome = "plan\u00a0b.md";
      seedPaths(cwd, { "plan.md": "cwd" });
      seedPaths(home, { [exactHome]: "exact home", "plan b.md": "plain-space home" });
      const alternateBases = (path: string) => [
        path.replace("'", "’"), path.normalize("NFD"), path.replace(" AM", "\u202fAM"),
      ];
      for (const path of alternateBases(cwd)) {
        seedPaths(path, { "plan.md": "unexpected cwd" });
      }
      for (const path of alternateBases(home)) {
        seedPaths(path, { [exactHome]: "unexpected home" });
      }
      const workEnv = { ...env, cwd };
      await expectRead(workEnv, "plan.md", "cwd");
      await expectRead(workEnv, `~/${exactHome}`, "exact home");
      rmSync(join(home, exactHome));
      await expectRead(workEnv, `~/${exactHome}`, "plain-space home");
      rmSync(join(cwd, "plan.md"));
      rmSync(join(home, "plan b.md"));
      for (const path of ["plan.md", `~/${exactHome}`]) {
        const { event, text } = await invoke(workEnv, "read", { path });
        assert(event.isError === true && text.includes("ENOENT"), text);
      }
      return "the working directory and home kept their literal names even with matching files in variant directories";
    });

    await runScenario("[#20555] read.exact_directory_and_dangling_link_win_over_file_siblings", async (env) => {
      mkdirSync(join(env.cwd, "a\u00a0b"));
      symlinkSync("missing", join(env.cwd, "c\u00a0d"));
      seedPaths(env.cwd, { "a b": "plain file", "c d": "plain file" });
      for (const [path, code] of [["a\u00a0b", "EISDIR"], ["c\u00a0d", "ENOENT"]]) {
        const { event, text } = await invoke(env, "read", { path });
        assert(event.isError === true && text.includes(code) && text.includes(path), text);
      }
      return "entries found by lstat kept precedence, including the dangling link";
    });

    await runScenario("[#20558] read.file_url_fallback_uses_decoded_path_with_exact_precedence", async (env) => {
      const exact = "café 10 AM.txt";
      const nfd = exact.normalize("NFD");
      const narrow = exact.replace(" AM", "\u202fAM");
      const url = pathToFileURL(join(env.cwd, exact)).href;
      seedPaths(env.cwd, { [exact]: "exact URL target", [nfd]: "NFD URL target", [narrow]: "narrow space target" });
      await expectRead(env, url, "exact URL target");
      rmSync(join(env.cwd, exact));
      await expectRead(env, url, "narrow space target");
      rmSync(join(env.cwd, narrow));
      await expectRead(env, url, "NFD URL target");
      return "one URL selected the exact path first, followed by the narrow-space and NFD spellings";
    });

    await runScenario("[#20559] read.all_spelling_misses_report_the_first_path", async (env) => {
      const path = "a\u00a0b";
      const { event, text } = await invoke(env, "read", { path });
      assert(event.isError === true && text.includes("ENOENT") && text.includes(path) && !text.includes("a b"), text);
      return "the error kept the exact requested spelling when every spelling was absent";
    });

    await runScenario("[#20529] ls.bare_tilde_lists_the_isolated_home", async (env) => {
      const home = join(env.home, "test-home");
      seedPaths(home, { "home-marker": "" });
      seedPaths(env.cwd, { "~/cwd-marker": "" });
      env.env.HOME = home;
      const { event, text } = await invoke(env, "ls", { path: "~" });
      assert(event.isError === false && text === "home-marker", text);
      return "bare tilde selected HOME";
    });

    await runScenario("[#20531] read.keeps_tilde_prefixed_filenames_literal", async (env) => {
      seedPaths(env.cwd, { "~draft.md": "literal" });
      seedPaths(env.home, { "draft.md": "home decoy" });
      await expectRead(env, "~draft.md", "literal");
      return "a tilde without a following slash stayed in the filename";
    });

    await runScenario("[#20532] read.keeps_a_leading_at_sign", async (env) => {
      seedPaths(env.cwd, { "@types/global.d.ts": "literal", "types/global.d.ts": "decoy" });
      await expectRead(env, "@types/global.d.ts", "literal");
      return "the leading at sign stayed in the directory name";
    });

    await runScenario("[#20533] read.keeps_unicode_spaces_as_written", async (env) => {
      seedPaths(env.cwd, {
        "file\u00a0name.txt": "no-break space", "file name.txt": "decoy",
        "会議\u3000メモ.md": "ideographic space", "会議 メモ.md": "decoy",
      });
      await expectRead(env, "file\u00a0name.txt", "no-break space");
      await expectRead(env, "会議\u3000メモ.md", "ideographic space");
      return "both names retained their original space characters";
    });

    await runScenario("[#20534] write.resolves_an_absolute_path_without_cwd", async (env) => {
      const path = join(env.root, "absolute/path/file.txt");
      const { event, text } = await invoke(env, "write", { path, content: "outside cwd" });
      assert(event.isError === false, text);
      assert(readFileSync(path, "utf8") === "outside cwd", text);
      assert(readdirSync(env.cwd).length === 0, "absolute write created a working-tree entry");
      return "the file was written at its absolute destination";
    });

    await runScenario("[#20535] write.resolves_a_relative_path_against_cwd", async (env) => {
      seedPaths(env.root, { "relative/file.txt": "outside cwd" });
      const path = "relative/file.txt";
      const { event, text } = await invoke(env, "write", { path, content: "inside cwd" });
      assert(event.isError === false, text);
      assert(readFileSync(join(env.cwd, path), "utf8") === "inside cwd", text);
      assert(readFileSync(join(env.root, path), "utf8") === "outside cwd", "write changed the parent directory copy");
      return "the relative destination was resolved against the working directory";
    });

    await runScenario("[#20537] write.resolves_at_prefixed_paths_inside_the_named_directory", async (env) => {
      const path = "@types/global.d.ts";
      seedPaths(env.cwd, { "types/global.d.ts": "decoy" });
      const { event, text } = await invoke(env, "write", { path, content: "target" });
      assert(event.isError === false, text);
      assert(readFileSync(join(env.cwd, path), "utf8") === "target", text);
      assert(readFileSync(join(env.cwd, "types/global.d.ts"), "utf8") === "decoy", "write changed the directory without @");
      return "the resolved destination retained the @types component";
    });

    await runScenario("[#20538] write.resolves_unicode_spaces_in_destinations_as_written", async (env) => {
      seedPaths(env.cwd, { "会議 メモ.md": "decoy", "my notes.md": "decoy" });
      for (const [path, plain] of [["会議\u3000メモ.md", "会議 メモ.md"], ["my\u00a0notes.md", "my notes.md"]]) {
        const { event, text } = await invoke(env, "write", { path, content: "exact" });
        assert(event.isError === false, text);
        assert(readFileSync(join(env.cwd, path), "utf8") === "exact", text);
        assert(readFileSync(join(env.cwd, plain), "utf8") === "decoy", text);
      }
      return "write used both literal Unicode spellings as destinations";
    });

    await runScenario("[#20540] read.finds_a_decomposed_filename_from_nfc", async (env) => {
      const nfc = "fileé.txt";
      const nfd = nfc.normalize("NFD");
      assert(nfd !== nfc && !Buffer.from(nfd).equals(Buffer.from(nfc)), "fixture spellings must differ");
      seedPaths(env.cwd, { [nfd]: "decomposed" });
      await expectRead(env, nfc, "decomposed");
      return "the composed request found the decomposed accented filename";
    });

    await runScenario("[#20541] read.finds_a_curly_apostrophe_from_a_straight_one", async (env) => {
      seedPaths(env.cwd, { "Capture d’cran.txt": "curly" });
      await expectRead(env, "Capture d'cran.txt", "curly");
      return "the straight apostrophe selected the curly-apostrophe filename";
    });

    await runScenario("[#20542] read.finds_a_curly_apostrophe_next_to_an_nfc_accent", async (env) => {
      seedPaths(env.cwd, { "Capture d’écran.txt": "curly with accent" });
      await expectRead(env, "Capture d'écran.txt", "curly with accent");
      return "the apostrophe fallback kept the adjacent composed accent";
    });

    await runScenario("[#20543] read.finds_a_screenshot_with_a_narrow_space_before_am", async (env) => {
      seedPaths(env.cwd, { "Screenshot 2024-01-01 at 10.00.00\u202fAM.png": "screenshot fixture" });
      await expectRead(env, "Screenshot 2024-01-01 at 10.00.00 AM.png", "screenshot fixture");
      return "the ordinary space in the request fell back to a narrow no-break space";
    });

    await runScenario("[#20544] read.prefers_all_three_written_space_spellings_over_plain_siblings", async (env) => {
      for (const [path, plain] of [
        ["会議\u3000メモ.md", "会議 メモ.md"],
        ["my\u00a0notes.md", "my notes.md"],
        ["Screenshot 2024-01-01 at 10.00.00\u202fAM.png", "Screenshot 2024-01-01 at 10.00.00 AM.png"],
      ]) {
        seedPaths(env.cwd, { [path]: "exact", [plain]: "sibling" });
        await expectRead(env, path, "exact");
      }
      return "ideographic, no-break, and narrow no-break spaces all kept exact precedence";
    });

    await runScenario("[#20545] read.finds_plain_spaces_from_no_break_and_ideographic_spaces", async (env) => {
      seedPaths(env.cwd, { "my notes.md": "notes", "会議 メモ.md": "memo" });
      await expectRead(env, "my\u00a0notes.md", "notes");
      await expectRead(env, "会議\u3000メモ.md", "memo");
      return "both Unicode space requests found their plain-space files";
    });

    await runScenario("[#20547] read.reports_the_original_path_when_no_spelling_exists", async (env) => {
      for (const [path, plain] of [["会議\u3000メモ.md", "会議 メモ.md"], ["my\u00a0notes.md", "my notes.md"]]) {
        const { event, text } = await invoke(env, "read", { path });
        assert(event.isError === true && text.includes("ENOENT") && text.includes(path) && !text.includes(plain), text);
      }
      return "both missing paths kept their original space characters in the error";
    });

    await runScenario("[#20549] read.finds_a_screenshot_with_a_narrow_space_before_lowercase_am", async (env) => {
      seedPaths(env.cwd, { "Screenshot 2024-01-01 at 10.00.00\u202fam.png": "lowercase screenshot" });
      await expectRead(env, "Screenshot 2024-01-01 at 10.00.00 am.png", "lowercase screenshot");
      return "the screenshot fallback recognized a lowercase meridiem";
    });

    await runScenario("[#20551] read.chooses_the_first_remaining_spelling_for_every_unicode_space", async (env) => {
      const codes = [0xa0, ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), 0x202f, 0x205f, 0x3000];
      for (const code of codes) {
        const space = String.fromCodePoint(code);
        const forms = (gap: string) => [
          `10 AM.d'é${gap}memo`,
          `10\u202fAM.d'é${gap}memo`,
          `10 AM.d'e\u0301${gap.normalize("NFD")}memo`,
          `10 AM.d’é${gap}memo`,
          `10 AM.d’e\u0301${gap.normalize("NFD")}memo`,
        ];
        const names = [...new Set([...forms(space), ...forms(" ")])];
        const [requested] = names;
        seedPaths(env.cwd, Object.fromEntries(names.map(name => [name, name])));
        for (const name of names) {
          await expectRead(env, requested, name);
          rmSync(join(env.cwd, name));
        }
        const { event, text } = await invoke(env, "read", { path: requested });
        assert(event.isError === true && text.includes("ENOENT") && text.includes(requested), text);
      }
      return "the actual files were selected in order for all fifteen Unicode spaces";
    });

    await runScenario("[#20575] read.resolves_an_absolute_file_url_from_another_directory", async (env) => {
      const path = "file with spaces.txt";
      seedPaths(env.root, { [path]: "URL target" });
      seedPaths(env.cwd, { [path]: "cwd decoy" });
      await expectRead(env, pathToFileURL(join(env.root, path)).href, "URL target");
      return "the percent-encoded absolute file URL resolved outside the working directory";
    });

    await runScenario("[#20576] read.rejects_a_malformed_file_url", async (env) => {
      const url = "file:///%E0%A4%A";
      const { event, text } = await invoke(env, "read", { path: url });
      assert(event.isError === true && text.includes("Invalid file URL") && text.includes(url), text);
      return "the malformed encoded path was rejected as a file URL";
    });

    await runScenario("[#20577] read.keeps_literal_percent_sequences_in_absolute_paths", async (env) => {
      const files = { "report%2026.md": "literal space escape", "foo%2Fbar": "literal slash escape", "malformed%A.md": "literal malformed escape" };
      seedPaths(env.root, { ...files, "report 26.md": "decoy", "foo/bar": "decoy" });
      for (const [name, content] of Object.entries(files)) await expectRead(env, join(env.root, name), content);
      return "ordinary POSIX paths kept both valid and malformed percent sequences as filename bytes";
    });

    await runScenario("[#21642] find.scopes_gitignore_rules_to_one_sibling_directory", async (env) => {
      seedPaths(env.cwd, {
        "a/.gitignore": "ignored.txt\n", "a/ignored.txt": "", "a/kept.txt": "",
        "b/ignored.txt": "", "b/kept.txt": "", "root.txt": "",
      });
      await expectFind(env, ".", "**/*.txt", ["a/kept.txt", "b/ignored.txt", "b/kept.txt", "root.txt"]);
      return "the nested ignore file applied only inside a/";
    });

    await runScenario("[#21703] find.keeps_the_first_path_segment_for_a_file_found_from_root", async (env) => {
      const name = "root-search-file.txt";
      seedPaths(env.cwd, { [name]: "" });
      const path = join(env.cwd, name);
      await expectFind(env, "/", path, [path.slice(1)]);
      return "the result removed the leading slash and preserved the whole first segment";
    });

    await runScenario("[#21705] find.keeps_a_trailing_backslash_in_a_posix_filename", async (env) => {
      const name = "file\\";
      seedPaths(env.cwd, { [name]: "" });
      await expectFind(env, env.cwd, "file*", [name]);
      return "the file's final backslash was preserved as a filename character";
    });

    await runScenario("[#19512] edit.emits_an_applicable_patch_for_a_150000_line_replacement", async (env) => {
      const path = "f.txt";
      const original = "a\nb\n";
      const newText = "x\n".repeat(150_000);
      const expected = `${newText}b\n`;
      seedPaths(env.cwd, { [path]: original });
      const { event, text, details } = await invoke(env, "edit", { path, edits: [{ oldText: "a\n", newText }] });
      const patch = details?.patch;
      assert(event.isError === false && typeof patch === "string" && patch.length > 0, text);
      assert(readFileSync(join(env.cwd, path), "utf8") === expected, "the replacement on disk differs from the requested content");

      const patchDir = join(env.root, "patch-check");
      seedPaths(patchDir, { [path]: original });
      const applied = Bun.spawnSync(["git", "apply", "-"], {
        cwd: patchDir,
        env: env.env,
        stdin: Buffer.from(patch),
      });
      assert(applied.exitCode === 0, applied.stderr.toString());
      assert(readFileSync(join(patchDir, path), "utf8") === expected, "the emitted patch did not reproduce the replacement");
      return "the emitted patch reproduced all 150,000 inserted lines on a fresh copy";
    });

    await runScenario("file_tools.keep_whitespace_only_filenames", async (env) => {
      const path = " \t ";
      const wrote = await invoke(env, "write", { path, content: "before" });
      assert(wrote.event.isError === false, wrote.text);
      await expectRead(env, path, "before");
      const edited = await invoke(env, "edit", { path, edits: [{ oldText: "before", newText: "after" }] });
      assert(edited.event.isError === false, edited.text);
      assert(readFileSync(join(env.cwd, path), "utf8") === "after", "edit missed the whitespace-only filename");
      deepStrictEqual(readdirSync(env.cwd), [path]);
      return "write, read, and edit operated on the same literal filename";
    });

    await runScenario("[#22026] grep.preserves_a_lone_cr_with_or_without_context", async (env) => {
      const path = "mixed-cr.txt";
      seedPaths(env.cwd, { [path]: "one\rtwo needle\r\nnext\r\n" });
      for (const context of [undefined, 1]) {
        const { event, text } = await invoke(env, "grep", { path, pattern: "needle", context });
        assert(event.isError === false, text);
        deepStrictEqual(text, "mixed-cr.txt:1: one\rtwo needle" + (context ? "\nmixed-cr.txt-2- next" : ""));
      }
      return "both searches retained the embedded CR and stripped CRLF terminators";
    });

    await runScenario("grep.matches_ripgrep_line_anchors_with_a_utf8_bom_and_crlf", async (env) => {
      const path = "lines.txt";
      seedPaths(env.cwd, { [path]: "\uFEFFneedle\nneedle\r\nneedle\n" });
      const lf = await invoke(env, "grep", { path, pattern: "^needle$" });
      assert(lf.event.isError === false, lf.text);
      deepStrictEqual(lf.text, "lines.txt:1: needle\nlines.txt:3: needle");
      const crlf = await invoke(env, "grep", { path, pattern: "^needle\\r$" });
      assert(crlf.event.isError === false, crlf.text);
      deepStrictEqual(crlf.text, "lines.txt:2: needle");
      return "the BOM was consumed and CR participated in matching before being stripped from display";
    });

    await runScenario("[#22027] grep.requires_an_extra_match_for_the_limit_notice", async (env) => {
      const path = "exact-limit.txt";
      const pattern = "match";
      const notice = "[1 matches limit reached. Use limit=2 for more, or refine pattern]";
      seedPaths(env.cwd, { [path]: "match one\nx\nmatch two\ny" });
      for (const context of [0, 1]) {
        const exact = await invoke(env, "grep", { path, pattern, context, limit: 2 });
        assert(exact.event.isError === false && !exact.text.includes("limit reached"), exact.text);
        deepStrictEqual(exact.details?.matchLimitReached, undefined);
        const over = await invoke(env, "grep", { path, pattern, context, limit: 1 });
        assert(over.event.isError === false && over.text.includes(notice), over.text);
        deepStrictEqual(over.details?.matchLimitReached, 1);
      }
      const fractional = await invoke(env, "grep", { path, pattern, limit: 1.5 });
      assert(fractional.event.isError === false && fractional.text.includes(notice), fractional.text);
      return "exact, exceeded, and fractional limits produced upstream notices and metadata";
    });

    await runScenario("[#22028] grep.ignores_the_user_ripgrep_config", async (env) => {
      env.env.RIPGREP_CONFIG_PATH = join(env.root, "rg-config");
      writeFileSync(env.env.RIPGREP_CONFIG_PATH, "--fixed-strings\n");
      seedPaths(env.cwd, { "fixture.txt": "aXb\na.b\n" });
      const { event, text } = await invoke(env, "grep", { path: "fixture.txt", pattern: "a.b", literal: false });
      assert(event.isError === false && text.includes("fixture.txt:1: aXb") && text.includes("fixture.txt:2: a.b"), text);
      return "the regex matched both lines with a fixed-string config in the child environment";
    });

    await runScenario("[#22029] grep.anchors_folder_globs_under_real_and_symlinked_roots", async (env) => {
      seedPaths(env.cwd, { "repo/migrations/main/a.js": "hello\n", "repo/nested/migrations/main/b.js": "hello\n" });
      const repo = join(env.cwd, "repo");
      const link = join(env.cwd, "repo-link");
      symlinkSync(repo, link);
      const direct = "migrations/main/a.js:1: hello";
      const nested = "nested/migrations/main/b.js:1: hello";
      for (const path of [repo, link]) {
        for (const [glob, expected] of [
          ["migrations/main/*.js", direct],
          ["**/migrations/main/*.js", [direct, nested]],
          ["./migrations/main/*.js", direct],
          ["!./migrations/**", nested],
        ] as const) {
          const { event, text } = await invoke(env, "grep", { path, pattern: "hello", glob });
          assert(event.isError === false, text);
          deepStrictEqual(typeof expected === "string" ? text : text.split("\n").sort(), expected);
        }
      }
      return "anchored, any-depth, dot-slash, and negated globs agreed under both roots";
    });

    await runScenario("[#22035] find.strips_repeated_dot_slashes_and_preserves_basename_matching", async (env) => {
      seedPaths(env.cwd, { "src/a.ts": "a", "package.json": "{}" });
      for (const pattern of ["./src/*.ts", "./src/**/*.ts", "././src/*.ts"]) {
        await expectFind(env, env.cwd, pattern, ["src/a.ts"]);
      }
      seedPaths(env.cwd, { "src/b.json": "{}" });
      await expectFind(env, env.cwd, "./*.json", ["package.json", "src/b.json"]);
      return "relative path patterns and recursive basename patterns both survived the prefix stripping";
    });

    await runScenario("[#22036] find.requires_an_extra_result_for_the_limit_notice", async (env) => {
      seedPaths(env.cwd, { "a.txt": "a.txt", "b.txt": "b.txt", "c.txt": "c.txt" });
      const args = { path: env.cwd, pattern: "*.txt" };
      const exact = await invoke(env, "find", { ...args, limit: 3 });
      assert(exact.event.isError === false, exact.text);
      deepStrictEqual(exact.text.split("\n").sort(), ["a.txt", "b.txt", "c.txt"]);
      deepStrictEqual(exact.details, undefined);
      const over = await invoke(env, "find", { ...args, limit: 2 });
      assert(over.event.isError === false, over.text);
      const [listing, notice] = over.text.split("\n\n");
      deepStrictEqual(listing.split("\n").length, 2);
      deepStrictEqual(notice, "[2 results limit reached. Use limit=4 for more, or refine pattern]");
      deepStrictEqual(over.details, { resultLimitReached: 2 });
      return "the exact limit omitted details and an extra result triggered the notice";
    });

    await runScenario("[#22037] find.clamps_small_limits_and_floors_fractional_limits", async (env) => {
      seedPaths(env.cwd, { "a.txt": "a.txt", "b.txt": "b.txt", "c.txt": "c.txt" });
      for (const limit of [0, -5, 0.5, 1.9]) {
        const { event, text, details } = await invoke(env, "find", { path: env.cwd, pattern: "*.txt", limit });
        assert(event.isError === false, text);
        const [listing, notice] = text.split("\n\n");
        deepStrictEqual(listing.split("\n").length, 1);
        deepStrictEqual(notice, "[1 results limit reached. Use limit=2 for more, or refine pattern]");
        deepStrictEqual(details, { resultLimitReached: 1 });
      }
      return "all four inputs returned one entry with the same notice and details";
    });

    await runScenario("[#22038] find.reports_full_truncation_totals_for_a_byte_capped_listing", async (env) => {
      const names = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(193)}.txt`);
      seedPaths(env.cwd, Object.fromEntries(names.map((name) => [name, ""])));
      const { event, text, details } = await invoke(env, "find", { path: env.cwd, pattern: "*.txt" });
      assert(event.isError === false, text);
      const truncation = details?.truncation as { content?: string } | undefined;
      const expected = streamTruncateHead(names.join("\n"), Number.MAX_SAFE_INTEGER);
      deepStrictEqual(truncation, {
        ...expected,
        content: truncation?.content,
        lastLinePartial: false,
        maxLines: Number.MAX_SAFE_INTEGER,
        maxBytes: STREAM_MAX_BYTES,
      });
      deepStrictEqual(truncation?.content?.split("\n").length, expected.outputLines);
      deepStrictEqual(details?.resultLimitReached, undefined);
      assert(text.endsWith("\n\n[50.0KB limit reached]"), text.slice(-120));
      return "full totals and retained line counts agreed at the byte limit";
    });

    await runScenario("[#22041] ls.clamps_small_limits_and_floors_fractional_limits", async (env) => {
      seedPaths(env.cwd, { "a.txt": "a.txt", "b.txt": "b.txt", "c.txt": "c.txt" });
      for (const limit of [0, -5, 0.5, 1.9]) {
        const { event, text, details } = await invoke(env, "ls", { path: env.cwd, limit });
        assert(event.isError === false, text);
        deepStrictEqual(text, "a.txt\n\n[1 entries limit reached. Use limit=2 for more]");
        deepStrictEqual(details, { entryLimitReached: 1 });
      }
      return "all four inputs returned the first entry and identical metadata";
    });

    await runScenario("[#22042] ls.omits_limit_details_when_the_entry_count_equals_the_limit", async (env) => {
      seedPaths(env.cwd, { "a.txt": "a.txt", "b.txt": "b.txt", "c.txt": "c.txt" });
      const { event, text, details } = await invoke(env, "ls", { path: env.cwd, limit: 3 });
      assert(event.isError === false, text);
      deepStrictEqual(text, "a.txt\nb.txt\nc.txt");
      deepStrictEqual(details, undefined);
      return "the complete three-entry listing had no limit notice or metadata";
    });

    const assertAppliedPatch = (env: IsolatedEnv, path: string, patch: unknown, before: string, after: string) => {
      assert(typeof patch === "string" && patch.length > 0, "expected a unified patch");
      const dir = join(env.root, "patch-check");
      seedPaths(dir, { [path]: before });
      const applied = Bun.spawnSync(["git", "apply", "-"], { cwd: dir, env: env.env, stdin: Buffer.from(patch) });
      assert(applied.exitCode === 0, applied.stderr.toString());
      deepStrictEqual(readFileSync(join(dir, path), "utf8"), after);
    };

    await runScenario("[#22084] edit.keeps_a_nearby_line_equal_to_the_fuzzy_replacement", async (env) => {
      const path = "fuzzy-preserve-duplicate-line.txt";
      const original = ["replace me" + " ".repeat(3), "after" + " ".repeat(3), ""].join("\n");
      const expected = ["after", "after" + " ".repeat(3), ""].join("\n");
      seedPaths(env.cwd, { [path]: original });
      const { event, text, details } = await invoke(env, "edit", { path, edits: [{ oldText: "replace me\n", newText: "after\n" }] });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), expected);
      assertAppliedPatch(env, path, details?.patch, original, expected);
      return "the untouched line kept its spaces on disk and after applying the patch";
    });

    await runScenario("[#22085] edit.fuzzy_multi_edit_preserves_untouched_lines_in_the_file_and_patch", async (env) => {
      const path = "fuzzy-preserve-multi.txt";
      const before = "keep before\u0020\u0020";
      const middle = "keep middle\u0020\u0020\u0020";
      const after = "keep after\u0020\u0020";
      const original = [before, "first target\u0020\u0020", "first after", middle, "second target\u0020\u0020", "second after", after, ""].join("\n");
      const expected = [before, "FIRST", "FIRST2", middle, "SECOND", "SECOND2", after, ""].join("\n");
      seedPaths(env.cwd, { [path]: original });
      const { event, text, details } = await invoke(env, "edit", { path, edits: [
        { oldText: "first target\nfirst after", newText: "FIRST\nFIRST2" },
        { oldText: "second target\nsecond after", newText: "SECOND\nSECOND2" },
      ] });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), expected);
      assertAppliedPatch(env, path, details?.patch, original, expected);
      return "both fuzzy replacements preserved all untouched whitespace on disk and in the patch";
    });

    const assertWrittenEdit = async (
      env: IsolatedEnv, path: string, original: string, edits: { oldText: string; newText: string }[], expected: string,
    ) => {
      seedPaths(env.cwd, { [path]: original });
      const { event, text } = await invoke(env, "edit", { path, edits });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(join(env.cwd, path)), Buffer.from(expected));
    };

    await runScenario("[#22094] edit.keeps_crlf_when_the_first_line_ends_with_lf", async (env) => {
      await assertWrittenEdit(env, "mixed-lf-first.txt", "a\nb\r\nX = 1\r\n",
        [{ oldText: "X = 1", newText: "X = 2" }], "a\nb\r\nX = 2\r\n");
      return "the edited CRLF line kept its terminator";
    });

    await runScenario("[#22095] edit.keeps_lf_when_the_first_line_ends_with_crlf", async (env) => {
      await assertWrittenEdit(env, "mixed-crlf-first.txt", "a\r\nb\nc",
        [{ oldText: "c", newText: "C" }], "a\r\nb\nC");
      return "both original terminators survived an edit to the unterminated last line";
    });

    await runScenario("[#22096] edit.keeps_an_untouched_lone_cr", async (env) => {
      await assertWrittenEdit(env, "lone-cr.txt", "a\rb\nX = 1\n",
        [{ oldText: "X = 1", newText: "X = 2" }], "a\rb\nX = 2\n");
      return "the lone CR was preserved in the file bytes";
    });

    await runScenario("[#22097] edit.uses_each_replaced_lines_ending_for_its_insertions", async (env) => {
      await assertWrittenEdit(env, "mixed-multi.txt", "lf1\nlf2\ncr1\r\ncr2\r\n", [
        { oldText: "lf1\n", newText: "A\nB\n" },
        { oldText: "cr1\n", newText: "C\nD\n" },
      ], "A\nB\nlf2\nC\r\nD\r\ncr2\r\n");
      return "the two replacements inserted LF and CRLF respectively";
    });

    await runScenario("[#22098] edit.preserves_mixed_endings_when_fuzzy_matching_widens_to_a_line", async (env) => {
      await assertWrittenEdit(env, "mixed-fuzzy.txt", "a\r\nfoo   \r\nb\n",
        [{ oldText: "foo\n", newText: "FOO\n" }], "a\r\nFOO\r\nb\n");
      return "widening the fuzzy span preserved the surrounding LF and CRLF bytes";
    });

    await runScenario("[#22099] edit.keeps_two_line_breaks_when_a_splice_joins_cr_and_lf", async (env) => {
      for (const [index, { newText, written, diffed }] of [
        { newText: "\nB", written: "a\r\n\nB\nc", diffed: "a\n\nB\nc" },
        { newText: "", written: "a\r\n\nc", diffed: "a\n\nc" },
      ].entries()) {
        const path = `cr-seam-${index}.txt`;
        seedPaths(env.cwd, { [path]: "a\rb\nc" });
        const { event, text, details } = await invoke(env, "edit", { path, edits: [{ oldText: "b", newText }] });
        assert(event.isError === false, text);
        deepStrictEqual(readFileSync(join(env.cwd, path)), Buffer.from(written));
        assertAppliedPatch(env, path, details?.patch, "a\nb\nc", diffed);
      }
      return "insertion and deletion both kept two line breaks in the file and the normalized patch";
    });

    await runScenario("[#19801] read.omits_the_dimension_note_for_an_unchanged_image", async (env) => {
      const path = "square.png";
      const png = Buffer.from(createSolidRgbPng(100, 100, 10, 20, 30));
      writeFileSync(join(env.cwd, path), png);
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      deepStrictEqual(text, "Read image file square.png [image/png]");
      deepStrictEqual(findImagePayloads(messages, "image/png"), [png.toString("base64")]);
      return "the unchanged 100×100 image reached the provider without a dimension note";
    });

    await runScenario("[#19802] read.formats_the_dimensions_and_two_decimal_coordinate_scale", async (env) => {
      const path = "landscape.png";
      // Use the same two-to-one reduction as the formatter test, at the CLI's default limits.
      writeFileSync(join(env.cwd, path), createSolidRgbPng(4000, 2000, 10, 20, 30));
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      deepStrictEqual(text.split("\n").slice(1), [
        "[Image: original 4000x2000, displayed at 2000x1000. Multiply coordinates by 2.00 to map to original image.]",
      ]);
      const images = ["image/png", "image/jpeg"].flatMap(mime => findImagePayloads(messages, mime));
      deepStrictEqual(images.length, 1);
      deepStrictEqual(parseImageDimsFromBytes(Buffer.from(images[0], "base64")), { width: 2000, height: 1000 });
      return "the note reported both sizes and the 2.00 scale of the emitted attachment";
    });
    // Pi 1.12.0 coding-agent/test/tools.test.ts.
    await runScenario("[#21977] read.returns_a_png_block_for_a_bmp_on_disk", async (env) => {
      const path = join(env.cwd, "image.bmp");
      writeFileSync(path, createTinyBmp1x1Red24bpp());
      const { event, text, messages } = await invoke(env, "read", { path });
      deepStrictEqual(event.isError, false);
      const blocks = (event.result as { content: Array<{ type: string; mimeType?: string; data?: string }> }).content;
      deepStrictEqual(blocks[0]?.type, "text");
      deepStrictEqual(text, `Read image file ${path} [image/png]\n[Image converted from image/bmp to image/png.]`);
      const image = blocks.find((block) => block.type === "image");
      assert(image?.mimeType === "image/png" && typeof image.data === "string", "missing PNG image block");
      deepStrictEqual(parseImageDimsFromBytes(Buffer.from(image.data, "base64")), { width: 1, height: 1 });
      deepStrictEqual(findImagePayloads(messages, "image/png"), [image.data]);
      return "the result block and provider request carried the same converted PNG";
    });

    await runScenario("[#21978] read.returns_text_from_a_non_image_png_path", async (env) => {
      const path = join(env.cwd, "not-an-image.png");
      const content = "definitely not a png";
      writeFileSync(path, content);
      const { event, messages } = await invoke(env, "read", { path });
      deepStrictEqual(event.isError, false);
      deepStrictEqual((event.result as { content: unknown[] }).content, [{ type: "text", text: content }]);
      deepStrictEqual(countImageBlocks(messages), 0);
      return "the result and provider request contained no image";
    });

    await runScenario("[#21979] write.returns_an_absolute_destination_without_details", async (env) => {
      const path = join(env.cwd, "write-test.txt");
      const { event, text, details } = await invoke(env, "write", { path, content: "Test content" });
      deepStrictEqual(event.isError, false);
      deepStrictEqual(text, `Successfully wrote to ${path}`);
      deepStrictEqual(details, undefined);
      deepStrictEqual(readFileSync(path, "utf8"), "Test content");
      return "the response named the absolute path and omitted tool details";
    });

    await runScenario("[#21981] edit.returns_a_patch_for_an_unterminated_line", async (env) => {
      const path = "edit-test.txt";
      const original = "Hello, world!";
      const expected = "Hello, testing!";
      seedPaths(env.cwd, { [path]: original });
      const { event, text, details } = await invoke(env, "edit", {
        path, edits: [{ oldText: "world", newText: "testing" }],
      });
      assert(event.isError === false && text.includes("Successfully replaced"), text);
      const diff = details?.diff;
      const patch = details?.patch;
      assert(typeof diff === "string" && diff.includes("testing"), String(diff));
      assert(typeof patch === "string", "missing patch");
      for (const part of ["--- ", "+++ ", "@@", "-Hello, world!", "+Hello, testing!"]) {
        assert(patch.includes(part), patch);
      }
      assertAppliedPatch(env, path, patch, original, expected);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), expected);
      return "the reported unified patch applied cleanly to the original file";
    });

    await runScenario("[#21983] edit.names_the_missing_absolute_path_and_enoent", async (env) => {
      const path = join(env.cwd, "missing.txt");
      const { event, text } = await invoke(env, "edit", { path, edits: [{ oldText: "hello", newText: "world" }] });
      deepStrictEqual(event.isError, true);
      deepStrictEqual(text, `Could not edit file: ${path}. Error code: ENOENT.`);
      assert(!existsSync(path), "edit created the missing file");
      return "the error named the requested absolute path and ENOENT";
    });

    await runScenario("[#21985] edit.reports_both_disjoint_replacements_in_its_diff", async (env) => {
      const path = join(env.cwd, "edit-multi.txt");
      writeFileSync(path, "alpha\nbeta\ngamma\ndelta\n");
      const { event, text, details } = await invoke(env, "edit", { path, edits: [
        { oldText: "alpha\n", newText: "ALPHA\n" },
        { oldText: "gamma\n", newText: "GAMMA\n" },
      ] });
      assert(event.isError === false && text.includes("Successfully replaced 2 block(s)"), text);
      assert(typeof details?.diff === "string" && details.diff.includes("ALPHA") && details.diff.includes("GAMMA"),
        String(details?.diff));
      deepStrictEqual(readFileSync(path, "utf8"), "ALPHA\nbeta\nGAMMA\ndelta\n");
      return "the diff and the file both contain the two requested edits";
    });

    await runScenario("[#21990] edit.leaves_every_block_unchanged_when_one_is_missing", async (env) => {
      const path = join(env.cwd, "edit-no-partial.txt");
      const original = "alpha\nbeta\ngamma\n";
      writeFileSync(path, original);
      const { event, text } = await invoke(env, "edit", { path, edits: [
        { oldText: "alpha\n", newText: "ALPHA\n" },
        { oldText: "missing\n", newText: "MISSING\n" },
      ] });
      assert(event.isError === true && /Could not find/.test(text), text);
      deepStrictEqual(readFileSync(path, "utf8"), original);
      return "the missing block rejected the call before either edit reached disk";
    });

    await runScenario("[#22083] edit.matches_smart_quotes_and_nbsp_in_the_same_call", async (env) => {
      await assertWrittenEdit(env, "fuzzy-multi.txt", "console.log(\u2018hello\u2019);\nhello\u00A0world\n", [
        { oldText: "console.log('hello');\n", newText: "console.log('world');\n" },
        { oldText: "hello world\n", newText: "hello universe\n" },
      ], "console.log('world');\nhello universe\n");
      return "both fuzzy replacements produced the expected file bytes";
    });

    await runScenario("[#22089] edit.counts_duplicates_across_lf_and_crlf", async (env) => {
      const path = join(env.cwd, "mixed-endings.txt");
      const original = "hello\r\nworld\r\n---\r\nhello\nworld\n";
      writeFileSync(path, original);
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "hello\nworld\n", newText: "replaced\n" }],
      });
      assert(event.isError === true && /Found 2 occurrences/.test(text), text);
      deepStrictEqual(readFileSync(path, "utf8"), original);
      return "both newline forms counted toward ambiguity";
    });

    await runScenario("[#22092] edit.normalizes_inserted_line_breaks_to_crlf", async (env) => {
      await assertWrittenEdit(env, "crlf-bytes.txt", "first\r\nsecond\r\nthird",
        [{ oldText: "second\nthird", newText: "2a\r\n2b\nthird!" }], "first\r\n2a\r\n2b\r\nthird!");
      return "inserted CRLF and LF both became CRLF";
    });

    await runScenario("[#22093] edit.normalizes_inserted_line_breaks_to_lf", async (env) => {
      await assertWrittenEdit(env, "lf-bytes.txt", "first\nsecond\nthird",
        [{ oldText: "second\nthird", newText: "2a\r\n2b\nthird!" }], "first\n2a\n2b\nthird!");
      return "inserted CRLF and LF both became LF";
    });

    await runScenario("[#22019] grep.limits_matches_but_preserves_both_context_lines", async (env) => {
      const path = join(env.cwd, "context.txt");
      writeFileSync(path, ["before", "match one", "after", "middle", "match two", "after two"].join("\n"));
      const { event, text, details } = await invoke(env, "grep", { pattern: "match", path, limit: 1, context: 1 });
      deepStrictEqual(event.isError, false);
      deepStrictEqual(text, "context.txt-1- before\ncontext.txt:2: match one\ncontext.txt-3- after\n\n"
        + "[1 matches limit reached. Use limit=2 for more, or refine pattern]");
      deepStrictEqual(details, { matchLimitReached: 1 });
      return "only the first match and its surrounding lines were listed";
    });

    await runScenario("[#22021] grep.prints_a_further_match_as_trailing_context", async (env) => {
      const path = join(env.cwd, "rg-context.txt");
      writeFileSync(path, ["a", "match one", "b", "match two", "match three", "c", "match four"].join("\n"));
      const { event, text } = await invoke(env, "grep", { pattern: "match", path, context: 1, limit: 2 });
      deepStrictEqual(event.isError, false);
      deepStrictEqual(text.split("\n\n")[0], [
        "rg-context.txt-1- a", "rg-context.txt:2: match one", "rg-context.txt-3- b",
        "rg-context.txt:4: match two", "rg-context.txt-5- match three",
      ].join("\n"));
      return "overlapping context appeared once and the third match used a context prefix";
    });

    await runScenario("[#22022] grep.counts_matches_after_the_output_byte_cap", async (env) => {
      const path = join(env.cwd, "byte-cap.txt");
      writeFileSync(path, Array(200).fill(`match ${"x".repeat(400)}`).join("\n"));
      const { event, text, details } = await invoke(env, "grep", { pattern: "match", path, limit: 150 });
      assert(event.isError === false && text.includes("150 matches limit reached")
        && text.includes("50.0KB limit reached"), text.slice(-300));
      deepStrictEqual(details?.matchLimitReached, 150);
      deepStrictEqual((details?.truncation as { totalLines?: number })?.totalLines, 150);
      return "the cap shortened the output while the reported totals reached the match limit";
    });

    await runScenario("[#22025] grep.decodes_utf16le_matches_and_context", async (env) => {
      const path = join(env.cwd, "utf16.txt");
      writeFileSync(path, Buffer.from("\uFEFFbefore\nneedle 中文\nafter\n", "utf16le"));
      const { event, text } = await invoke(env, "grep", { pattern: "needle", path, context: 1 });
      deepStrictEqual(event.isError, false);
      deepStrictEqual(text, "utf16.txt-1- before\nutf16.txt:2: needle 中文\nutf16.txt-3- after");
      return "all three numbered rows were decoded from UTF-16LE";
    });

    await runScenario("grep.replaces_invalid_utf16_in_matches_and_context", async (env) => {
      const path = join(env.cwd, "broken.txt");
      for (const bigEndian of [false, true]) {
        const bytes = Buffer.from("\uFEFFbefore\nneedle \uD800A\uDC00😀\nafter ", "utf16le");
        if (bigEndian) bytes.swap16();
        writeFileSync(path, Buffer.concat([bytes, Buffer.from([0xff])]));
        const { event, text } = await invoke(env, "grep", { pattern: "needle", path, context: 1 });
        deepStrictEqual(event.isError, false);
        deepStrictEqual(text, "broken.txt-1- before\nbroken.txt:2: needle �A�😀\nbroken.txt-3- after �");
      }
      return "both BOM byte orders returned the match with ripgrep-compatible replacement characters";
    });

    // Pi 1.12.0 coding-agent/test/package-command-paths.test.ts.
    const packageCommand = async (env: IsolatedEnv, ...args: string[]) => {
      const child = Bun.spawn([bin, ...args], {
        cwd: env.cwd, env: env.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const signal = (name: "SIGTERM" | "SIGKILL") => {
        if (child.exitCode === null && child.signalCode === null) child.kill(name);
      };
      const terminate = () => {
        if (killTimer !== undefined || child.exitCode !== null || child.signalCode !== null) return;
        killTimer = setTimeout(() => signal("SIGKILL"), 2_000);
        signal("SIGTERM");
      };
      const watchdog = setTimeout(() => {
        timedOut = true;
        terminate();
      }, 15_000);
      try {
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
        ]);
        assert(!timedOut, `mito ${args.join(" ")} timed out: ${stderr}`);
        return { stdout, stderr, code };
      } finally {
        clearTimeout(watchdog);
        terminate();
        await child.exited.finally(() => clearTimeout(killTimer));
      }
    };

    const readPackageSources = (env: IsolatedEnv): string[] | undefined =>
      JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8")).packages;

    await runScenario("[#20328] install.resolves_the_stored_package_relative_to_global_settings", async (env) => {
      const relative = "./packages/local-package";
      const directory = join(env.cwd, relative);
      mkdirSync(directory, { recursive: true });
      const { code, stderr } = await packageCommand(env, "install", relative);
      assert(code === 0, stderr);
      const sources = readPackageSources(env);
      assert(sources?.length === 1, JSON.stringify(sources));
      deepStrictEqual(realpathSync(join(env.agentDir, sources[0])), realpathSync(directory));
      return "the single stored entry resolved from the global settings directory";
    });

    await runScenario("[#20329] remove.accepts_a_trailing_slash_on_a_local_package", async (env) => {
      const directory = join(env.root, "local-package");
      mkdirSync(directory);
      const source = directory + "/";
      const installed = await packageCommand(env, "install", source);
      assert(installed.code === 0, installed.stderr);
      deepStrictEqual(readPackageSources(env)?.length, 1);
      const removed = await packageCommand(env, "remove", source);
      assert(removed.code === 0, removed.stderr);
      deepStrictEqual(readPackageSources(env) ?? [], []);
      return "install added one entry and remove deleted it using the same slash-terminated path";
    });

    await runScenario("[#20337] update.warns_when_npm_keeps_the_older_installed_version", async (env) => {
      const installed = join(env.agentDir, "npm", "node_modules", "fake-package", "package.json");
      const npm = join(env.root, "fake-stale-npm.cjs");
      seedPaths(env.agentDir, {
        "npm/node_modules/fake-package/package.json": JSON.stringify({ name: "fake-package", version: "1.2.0" }),
      });
      writeFileSync(npm, 'if (process.argv.includes("view")) console.log(JSON.stringify("1.3.0"));');
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({
        packages: ["npm:fake-package"], npmCommand: [process.execPath, npm],
      }));
      const { stdout, stderr, code } = await packageCommand(env, "update", "--extensions");
      assert(code === 0, stderr);
      assert((stdout + stderr).includes("npm:fake-package is still 1.2.0 (registry reports 1.3.0)"), stdout + stderr);
      assert(stdout.includes("No packages were updated, see the warnings above"), stdout);
      assert(!stdout.includes("up to date"), stdout);
      deepStrictEqual(JSON.parse(readFileSync(installed, "utf8")).version, "1.2.0");
      return "the update reported the installed and registry versions and omitted a success claim";
    });

    await runScenario("[#20339] update.uses_saved_trust_to_update_project_packages", async (env) => {
      const record = join(env.root, "trusted-project-update.json");
      const npm = join(env.root, "fake-trusted-project-npm.cjs");
      writeFileSync(npm, `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));`);
      writeFileSync(join(env.agentDir, "trust.json"), JSON.stringify({ [realpathSync(env.cwd)]: true }));
      seedPaths(env.cwd, { ".pi/settings.json": JSON.stringify({
        packages: ["npm:fake-package"], npmCommand: [process.execPath, npm],
      }) });
      const { code, stderr } = await packageCommand(env, "update", "--extensions");
      assert(code === 0, stderr);
      assert(existsSync(record), "update did not use the trusted project's npm command");
      return "the remembered trust decision allowed the project's configured npm executable to run";
    });

    const gitFixture = (env: IsolatedEnv, cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd,
        env: { ...env.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      assert(result.exitCode === 0, result.stderr.toString());
      return result.stdout.toString().trim();
    };

    // Keep the original URL in the real checkout's config, while Git routes
    // transport to an isolated origin. A second commit distinguishes the ref from HEAD.
    for (const [name, source, transport, ref] of [
      ["[#19763] install.git_https_url", "https://github.com/user/repo", "https://github.com/user/repo"],
      ["[#19764] install.git_ssh_url", "ssh://git@github.com/user/repo", "ssh://git@github.com/user/repo"],
      ["[#19765] install.git_https_url_with_ref", "https://github.com/user/repo@v1.0.0", "https://github.com/user/repo", "v1.0.0"],
      ["[#19766] install.git_scp_shorthand", "git:git@github.com:user/repo", "git@github.com:user/repo"],
      ["[#19767] install.git_host_path_shorthand", "git:github.com/user/repo", "https://github.com/user/repo"],
      ["[#19768] install.git_scp_shorthand_with_ref", "git:git@github.com:user/repo@v1.0.0", "git@github.com:user/repo", "v1.0.0"],
    ] as const) {
      await runScenario(name, async (env) => {
        const origin = join(env.root, "origin");
        mkdirSync(origin);
        gitFixture(env, origin, "init", "-q", "-b", "main");
        gitFixture(env, origin, "config", "user.name", "Tool Parity");
        gitFixture(env, origin, "config", "user.email", "parity@example.test");
        gitFixture(env, origin, "commit", "-q", "--allow-empty", "-m", "tagged");
        gitFixture(env, origin, "tag", "v1.0.0");
        gitFixture(env, origin, "commit", "-q", "--allow-empty", "-m", "latest");
        const wanted = gitFixture(env, origin, "rev-parse", ref ?? "HEAD");
        const trace = join(env.root, "git-trace.jsonl");

        Object.assign(env.env, {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ALLOW_PROTOCOL: "file",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "url." + pathToFileURL(origin).href + ".insteadOf",
          GIT_CONFIG_VALUE_0: transport,
          GIT_TRACE2_EVENT: trace,
        });
        const { code, stderr } = await packageCommand(env, "install", source);
        assert(code === 0, stderr);
        if (ref) {
          const commands = readFileSync(trace, "utf8").trim().split("\n")
            .map((line) => JSON.parse(line)).filter((event) => event.event === "start");
          assert(commands.some(({ argv }) => argv?.slice(1).join(" ") === "fetch origin " + ref),
            "Git did not receive the parsed ref: " + JSON.stringify(commands));
        }
        delete env.env.GIT_TRACE2_EVENT;
        const checkout = join(env.agentDir, "packages", "git", "git_github.com_user_repo");
        deepStrictEqual(gitFixture(env, checkout, "config", "--local", "--get", "remote.origin.url"), transport);
        deepStrictEqual(gitFixture(env, checkout, "rev-parse", "HEAD"), wanted);
        deepStrictEqual(readPackageSources(env), [source]);
        return "the parsed host and path selected the checkout, with the expected transport and revision";
      });
    }

    for (const [name, source] of [
      ["[#19770] install.treats_unprefixed_scp_as_local", "git@github.com:user/repo"],
      ["[#19771] install.treats_unprefixed_host_path_as_local", "github.com/user/repo"],
      ["[#19772] install.treats_owner_repo_shorthand_as_local", "user/repo"],
    ] as const) {
      await runScenario(name, async (env) => {
        const local = join(env.cwd, source);
        mkdirSync(local, { recursive: true });
        env.env.GIT_ALLOW_PROTOCOL = "file";
        const { code, stderr } = await packageCommand(env, "install", source);
        assert(code === 0, stderr);
        const sources = readPackageSources(env);
        assert(sources?.length === 1, JSON.stringify(sources));
        deepStrictEqual(realpathSync(join(env.agentDir, sources[0])), realpathSync(local));
        assert(!existsSync(join(env.agentDir, "packages", "git")), "install created a managed Git checkout");
        return "the spelling installed from the existing local directory";
      });
    }

    await runScenario("[#22043] read_and_edit.prefer_the_written_ideographic_space", async (env) => {
      const path = "会議\u3000メモ.md";
      const sibling = "会議 メモ.md";
      seedPaths(env.cwd, { [path]: "before: real", [sibling]: "before: sibling" });
      await expectRead(env, path, "before: real");
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "before", newText: "after" }],
      });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "after: real");
      deepStrictEqual(readFileSync(join(env.cwd, sibling), "utf8"), "before: sibling");
      return "read and edit selected the U+3000 filename even with a plain-space sibling";
    });

    await runScenario("[#22044] write.preserves_ideographic_and_no_break_spaces", async (env) => {
      for (const [path, plain] of [["会議\u3000メモ.md", "会議 メモ.md"], ["my\u00a0notes.md", "my notes.md"]]) {
        const { event, text } = await invoke(env, "write", { path, content: "written" });
        assert(event.isError === false, text);
        deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "written");
        assert(!existsSync(join(env.cwd, plain)), "write created " + plain);
      }
      return "both Unicode space spellings were created verbatim";
    });

    await runScenario("[#22045] edit_and_write.use_different_rules_for_a_screenshot_spelling", async (env) => {
      const screenshot = "Screenshot 2024-01-01 at 10.00.00\u202fAM.txt";
      const path = screenshot.replace("\u202f", " ");
      seedPaths(env.cwd, { [screenshot]: "before: shot" });
      const edit = await invoke(env, "edit", { path, edits: [{ oldText: "before", newText: "after" }] });
      assert(edit.event.isError === false, edit.text);
      deepStrictEqual(readFileSync(join(env.cwd, screenshot), "utf8"), "after: shot");
      const write = await invoke(env, "write", { path, content: "new" });
      assert(write.event.isError === false, write.text);
      deepStrictEqual(readFileSync(join(env.cwd, screenshot), "utf8"), "after: shot");
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "new");
      return "edit found the narrow-space screenshot and write created the supplied plain-space spelling";
    });

    await runScenario("[#22046] ls.lists_a_directory_named_with_an_ideographic_space", async (env) => {
      const path = "会議\u3000資料";
      seedPaths(env.cwd, { [path + "/a.txt"]: "a" });
      const { event, text } = await invoke(env, "ls", { path });
      assert(event.isError === false, text);
      deepStrictEqual(text, "a.txt");
      return "ls returned the single entry from the U+3000 directory";
    });

    await runScenario("[#22047] grep_and_find.resolve_a_directory_typed_with_nbsp", async (env) => {
      seedPaths(env.cwd, { "my dir/a.txt": "needle" });
      const path = "my\u00a0dir";
      const grep = await invoke(env, "grep", { path, pattern: "needle" });
      const find = await invoke(env, "find", { path, pattern: "*.txt" });
      assert(grep.event.isError === false && grep.text.includes("a.txt:1: needle"), grep.text);
      assert(find.event.isError === false, find.text);
      deepStrictEqual(find.text, "a.txt");
      return "both tools found a.txt under the plain-space directory";
    });

    await runScenario("[#22056] edit.resolves_literal_percent_names_from_file_urls", async (env) => {
      for (const path of ["100%.md", "100%\u3000done.md"]) {
        seedPaths(env.cwd, { [path]: "before" });
        const target = join(env.cwd, path);
        const { event, text } = await invoke(env, "edit", {
          path: pathToFileURL(target).href, edits: [{ oldText: "before", newText: "after" }],
        });
        assert(event.isError === false, text);
        deepStrictEqual(readFileSync(target, "utf8"), "after");
      }
      return "both file URLs addressed names containing a literal percent sign";
    });

    await runScenario("[#22057] read.finds_a_narrow_space_screenshot_through_a_file_url", async (env) => {
      seedPaths(env.cwd, { "10\u202fAM.txt": "needle" });
      await expectRead(env, pathToFileURL(join(env.cwd, "10 AM.txt")).href, "needle");
      return "the plain-space URL resolved the narrow-space screenshot";
    });

    await runScenario("[#22060] edit.names_the_resolved_spelling_in_its_message_and_patch", async (env) => {
      const path = "meeting\u3000notes.md";
      const actual = "meeting notes.md";
      seedPaths(env.cwd, { [actual]: "before" });
      const { event, text, details } = await invoke(env, "edit", {
        path, edits: [{ oldText: "before", newText: "after" }],
      });
      assert(event.isError === false, text);
      deepStrictEqual(text, "Successfully replaced 1 block(s) in meeting notes.md.");
      assert(typeof details?.patch === "string" && details.patch.includes(actual) && !details.patch.includes(path),
        JSON.stringify(details));
      deepStrictEqual(readFileSync(join(env.cwd, actual), "utf8"), "after");
      return "the result and patch identified the file that was changed";
    });

    await runScenario("[#22073] edit.matches_a_multiline_block_with_trailing_whitespace", async (env) => {
      const path = "trailing-ws.txt";
      seedPaths(env.cwd, { [path]: "line one   \nline two  \nline three\n" });
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "line one\nline two\n", newText: "replaced\n" }],
      });
      assert(event.isError === false && text.includes("Successfully replaced"), text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "replaced\nline three\n");
      return "a single replacement consumed both lines and their trailing spaces";
    });

    await runScenario("grep.searches_malformed_utf8_before_decoding_output", async (env) => {
      const path = "malformed.txt";
      writeFileSync(join(env.cwd, path), Buffer.concat([
        Buffer.from("before "), Buffer.from([0xff]),
        Buffer.from("\nneedle "), Buffer.from([0xe2, 0x82]), Buffer.from("\r\nafter �\n"),
      ]));
      const match = await invoke(env, "grep", { path, pattern: "needle", context: 1 });
      assert(match.event.isError === false, match.text);
      deepStrictEqual(match.text, "malformed.txt-1- before �\nmalformed.txt:2: needle �\nmalformed.txt-3- after �");
      const replacement = await invoke(env, "grep", { path, pattern: "�", literal: true });
      assert(replacement.event.isError === false, replacement.text);
      deepStrictEqual(replacement.text, "malformed.txt:3: after �");
      return "context rendered malformed bytes as U+FFFD while literal search matched the encoded character only";
    });

    await runScenario("[#19510] edit.matches_the_full_diff_for_distinct_lines", async (env) => {
      const path = "distinct.txt";
      const lines = Array.from({ length: 25 }, (_, i) => "line " + (i + 1));
      const before = lines.join("\n") + "\n";
      const after = before.replace("line 6\n", "first change\n").replace("line 20\n", "second change\n");
      seedPaths(env.cwd, { [path]: before });
      const { event, text, details } = await invoke(env, "edit", { path, edits: [
        { oldText: "line 6\n", newText: "first change\n" },
        { oldText: "line 20\n", newText: "second change\n" },
      ] });
      assert(event.isError === false, text);
      const unchanged = (start: number, end: number) => lines.slice(start - 1, end).map((line, i) =>
        " " + String(start + i).padStart(2) + " " + line);
      deepStrictEqual(details?.diff, [
        "    ...", ...unchanged(2, 5), "- 6 line 6", "+ 6 first change", ...unchanged(7, 10),
        "    ...", ...unchanged(16, 19), "-20 line 20", "+20 second change", ...unchanged(21, 24), "    ...",
      ].join("\n"));
      deepStrictEqual(details?.firstChangedLine, 6);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), after);
      assertAppliedPatch(env, path, details?.patch, before, after);
      return "both changes retained four lines of context and the patch reproduced the result";
    });

    await runScenario("[#19511] edit.returns_an_applicable_patch_with_repeated_lines", async (env) => {
      const path = "repeated.txt";
      const block = "same\n}\n\n";
      const before = block.repeat(12) + "middle\n" + block.repeat(12) + "end\n";
      const after = before.replace("middle\n", block).replace("end\n", "last\n");
      seedPaths(env.cwd, { [path]: before });
      const { event, text, details } = await invoke(env, "edit", { path, edits: [
        { oldText: "middle\n", newText: block }, { oldText: "end\n", newText: "last\n" },
      ] });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), after);
      assertAppliedPatch(env, path, details?.patch, before, after);
      return "a patch applied cleanly even when the inserted block repeated its surrounding context";
    });

    await runScenario("[#19791] read.encodes_a_resized_jpeg_as_png", async (env) => {
      writeFileSync(join(env.cwd, "gray.jpg"), createMinimalBaselineJpeg(2100, 16));
      const { event, text, messages } = await invoke(env, "read", { path: "gray.jpg" });
      const pngs = findImagePayloads(messages, "image/png");
      assert(event.isError === false && text.includes("[image/png]") && pngs.length === 1, text);
      const png = Buffer.from(pngs[0], "base64");
      assertPngMagic(png, "resized grayscale JPEG");
      deepStrictEqual(parseImageDimsFromBytes(png), { width: 2000, height: 15 });
      return "the model received a PNG with the expected magic bytes and dimensions";
    });

    await runScenario("[#19792] read.honors_exif_after_xmp_before_applying_a_height_cap", async (env) => {
      writeFileSync(join(env.cwd, "portrait.jpg"), createJpegWithExifOrientation(2200, 5, 6, true));
      const { event, text, messages } = await invoke(env, "read", { path: "portrait.jpg" });
      const pngs = findImagePayloads(messages, "image/png");
      assert(event.isError === false && pngs.length === 1 && text.includes("original 5x2200, displayed at 5x2000"), text);
      deepStrictEqual(parseImageDimsFromBytes(Buffer.from(pngs[0], "base64")), { width: 5, height: 2000 });
      return "the EXIF orientation changed which axis crossed the inline image limit";
    });

    await runScenario("[#19794] read.can_return_the_original_bytes_after_a_resize", async (env) => {
      const path = "input.png";
      const original = Buffer.from(createSolidRgbPng(2160, 16, 22, 44, 66));
      writeFileSync(join(env.cwd, path), original);
      const resized = await invoke(env, "read", { path });
      assert(resized.event.isError === false && resized.text.includes("displayed at 2000x15"), resized.text);
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ images: { autoResize: false } }));
      const unchanged = await invoke(env, "read", { path });
      assert(unchanged.event.isError === false, unchanged.text);
      deepStrictEqual(findImagePayloads(unchanged.messages, "image/png"), [original.toString("base64")]);
      deepStrictEqual(readFileSync(join(env.cwd, path)), original);
      return "resizing left the source available byte for byte on a subsequent read";
    });

    await runScenario("[#19799] read.keeps_a_resized_photo_in_the_smaller_jpeg_format", async (env) => {
      writeFileSync(join(env.cwd, "noise.png"), createNoiseRgbPng(2100, 120));
      const source = await invoke(env, "read", { path: "noise.png" });
      const originals = findImagePayloads(source.messages, "image/jpeg");
      assert(source.event.isError === false && originals.length === 1, source.text);
      const original = Buffer.from(originals[0], "base64");
      // Legal APP1 segments push the JPEG above the inline cap without increasing its pixel count.
      const padding = jpegApp1Segment(Buffer.alloc(65_000, 0x61));
      const padded = Buffer.concat([original.subarray(0, 2), ...Array(56).fill(padding), original.subarray(2)]);
      writeFileSync(join(env.cwd, "photo.jpg"), padded);
      const resized = await invoke(env, "read", { path: "photo.jpg" });
      const jpegs = findImagePayloads(resized.messages, "image/jpeg");
      assert(resized.event.isError === false && jpegs.length === 1 && jpegs[0].length < originals[0].length * 2, resized.text);
      assert(resized.text.includes("displayed at 2000x114"), resized.text);
      deepStrictEqual(parseImageDimsFromBytes(Buffer.from(jpegs[0], "base64")), { width: 2000, height: 114 });
      return "re-encoding to fit the inline cap selected JPEG even though a PNG would also fit";
    });

    await runScenario("[#20539] read.resolves_an_existing_relative_path_from_the_workspace", async (env) => {
      const path = "nested/test-file.txt";
      seedPaths(env.cwd, { [path]: "workspace copy" });
      seedPaths(env.home, { [path]: "home copy" });
      await expectRead(env, "./" + path, "workspace copy");
      return "the requested relative path resolved against the working directory";
    });

    await runScenario("[#20550] read.tries_distinct_spelling_variants_in_order", async (env) => {
      const path = "d'é\u3000AM.txt";
      const plain = "d'é AM.txt";
      const variants = [path, path.normalize("NFD"), path.replace("'", "’"),
        path.normalize("NFD").replace("'", "’"), plain, "d'é\u202fAM.txt",
        plain.normalize("NFD"), plain.replace("'", "’"), plain.normalize("NFD").replace("'", "’")];
      seedPaths(env.cwd, Object.fromEntries(variants.map((variant, i) => [variant, String(i)])));
      for (const [i, variant] of variants.entries()) {
        await expectRead(env, path, String(i));
        rmSync(join(env.cwd, variant));
      }
      const missing = await invoke(env, "read", { path });
      assert(missing.event.isError === true && missing.text.includes(path) && missing.text.includes("ENOENT"), missing.text);
      return "each successful spelling took precedence over all remaining entries";
    });

    await runScenario("[#20554] read.opens_a_single_spelling_without_an_extra_path_probe", async (env) => {
      const path = "single.txt";
      seedPaths(env.cwd, { [path]: "single spelling" });
      const gate = pauseFileOperation(env, "lookup", join(env.cwd, path));
      gate.afterAbort();
      await expectRead(env, path, "single spelling");
      assert(!existsSync(join(env.cwd, "io-started")), "read probed the single path before opening it");
      return "the read used the open descriptor without a preliminary pathname lookup";
    });

    await runScenario("[#20556] read.stops_on_enotdir_in_a_fallback_spelling", async (env) => {
      const dir = "d'é\u00a0docs";
      const blocker = dir.normalize("NFD");
      const later = dir.replace("\u00a0", " ");
      seedPaths(env.cwd, { [blocker]: "not a directory", [later + "/entry"]: "too late" });
      const { event, text } = await invoke(env, "read", { path: dir + "/entry" });
      assert(event.isError === true && text.includes(blocker + "/entry") && text.includes("ENOTDIR"), text);
      return "lookup stopped at the decomposed spelling with a file where a directory was expected";
    });

    await runScenario("[#20560] read.cancels_between_spelling_probes", async (env) => {
      const path = "café\u00a0notes.txt";
      seedPaths(env.cwd, { [path.normalize("NFD")]: "must not open" });
      const gate = pauseFileOperation(env, "lookup", join(env.cwd, path));
      try {
        const { toolEnd, text } = await runRpcAbortToolScenario(bin, env, mock,
          { id: "cancel_spelling", name: "read", args: { path } }, gate);
        assert(toolEnd.isError === true && text === "Operation aborted", text);
      } finally {
        gate.afterAbort();
      }
      return "cancellation after the first lookup prevented use of the available fallback";
    });

    await runScenario("[#21676] bash.drains_ordered_stdout_and_stderr_after_the_shell_exits", async (env) => {
      const pidPath = join(env.cwd, "drain.pid");
      try {
        const { event, text } = await invoke(env, "bash", {
          command: "echo head; bash -c 'for i in 1 2 3 4 5 6; do sleep .04; echo output-$i; echo error-$i >&2; done' & echo $! > drain.pid; exit 0",
          timeout: 5,
        });
        assert(event.isError === false, text);
        deepStrictEqual(text, "head\n" + Array.from({ length: 6 }, (_, i) =>
          "output-" + (i + 1) + "\nerror-" + (i + 1) + "\n").join(""));
      } finally {
        await stopFixtureProcess(pidPath);
      }
      return "the shell exited before the descendant finished and the tool collected each pipe write";
    });

    await runScenario("[#20319] bash.keeps_the_output_tail_when_the_spill_cannot_be_saved", async (env) => {
      const source = join(env.cwd, "fail-spill.c");
      const library = join(env.cwd, "fail-spill.so");
      const attempted = join(env.cwd, "attempted-spill");
      writeFileSync(source, String.raw`
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int reject_spill(const char *operation, const char *path) {
    const char prefix[] = "/tmp/pi-bash-";
    const char *selected = getenv("MITO_TEST_SPILL_OPERATION");
    if (strncmp(path, prefix, sizeof(prefix) - 1) != 0 ||
        selected == NULL || strcmp(selected, operation) != 0)
        return 0;
    FILE *marker = fopen(getenv("MITO_TEST_SPILL_ATTEMPT"), "w");
    if (marker != NULL) {
        fputs(path, marker);
        fclose(marker);
    }
    errno = EACCES;
    return 1;
}

int open(const char *path, int flags, ...) {
    int (*real_open)(const char *, int, ...) = dlsym(RTLD_NEXT, "open");
    if ((flags & O_CREAT) == 0 && (flags & O_TMPFILE) != O_TMPFILE) return real_open(path, flags);
    va_list args;
    va_start(args, flags);
    int mode = va_arg(args, int);
    va_end(args);
    return reject_spill("open", path) ? -1 : real_open(path, flags, mode);
}

int openat(int dir, const char *path, int flags, ...) {
    int (*real_openat)(int, const char *, int, ...) = dlsym(RTLD_NEXT, "openat");
    if ((flags & O_CREAT) == 0 && (flags & O_TMPFILE) != O_TMPFILE) return real_openat(dir, path, flags);
    va_list args;
    va_start(args, flags);
    int mode = va_arg(args, int);
    va_end(args);
    return reject_spill("open", path) ? -1 : real_openat(dir, path, flags, mode);
}

ssize_t write(int fd, const void *data, size_t size) {
    ssize_t (*real_write)(int, const void *, size_t) = dlsym(RTLD_NEXT, "write");
    char link[64], path[4096];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t len = readlink(link, path, sizeof(path) - 1);
    if (len >= 0) {
        path[len] = '\0';
        if (reject_spill("write", path)) return -1;
    }
    return real_write(fd, data, size);
}
`);
      const build = Bun.spawnSync(["clang", "-shared", "-fPIC", source, "-o", library, "-ldl"]);
      assert(build.exitCode === 0, build.stderr.toString());
      env.env.LD_PRELOAD = library;
      env.env.MITO_TEST_SPILL_ATTEMPT = attempted;
      for (const operation of ["open", "write"]) {
        env.env.MITO_TEST_SPILL_OPERATION = operation;
        rmSync(attempted, { force: true });
        try {
          const { event, text, details } = await invoke(env, "bash", { command: "seq 300000" });
          assert(event.isError === false && text.includes("\n299999\n300000\n"), text.slice(-200));
          deepStrictEqual(details?.fullOutputPath, undefined);
          assert(String(details?.fullOutputError).includes("EACCES"),
            operation + " failure reported " + String(details?.fullOutputError));
          const truncation = details?.truncation as Record<string, unknown> | undefined;
          assert(truncation?.truncated === true && truncation.totalLines === 300000, "missing truncation totals");
          assert(text.includes("Could not save the full output:") && text.includes("EACCES"), text.slice(-200));
          const path = readFileSync(attempted, "utf8");
          assert(!existsSync(path), "a failed spill left a partial log at " + path);
        } finally {
          if (existsSync(attempted)) {
            const path = readFileSync(attempted, "utf8");
            if (/^\/tmp\/pi-bash-[0-9a-f]+\.log$/.test(path)) rmSync(path, { force: true });
          }
        }
      }
      return "open and write failures preserved the tail, reported EACCES, and left no partial log";
    });

    await runScenario("[#22125] grep.drops_an_emoji_that_straddles_the_utf16_line_limit", async (env) => {
      const prefix = "a".repeat(499);
      seedPaths(env.cwd, { "split.txt": "before\n" + prefix + "😀tail\nafter\n" });
      const { event, text, details } = await invoke(env, "grep", { path: "split.txt", pattern: "^a{499}", context: 1 });
      assert(event.isError === false && details?.linesTruncated === true, text);
      deepStrictEqual(text.split("\n").slice(0, 3), ["split.txt-1- before",
        "split.txt:2: " + prefix + "... [truncated]", "split.txt-3- after"]);
      return "one remaining UTF-16 code unit left the entire emoji out of the match";
    });

    await runScenario("[#22126] grep.keeps_an_emoji_ending_at_the_utf16_line_limit", async (env) => {
      const prefix = "文".repeat(498) + "😀";
      seedPaths(env.cwd, { "exact.txt": prefix + "tail\n" });
      const { event, text, details } = await invoke(env, "grep", { path: "exact.txt", pattern: "tail", literal: true });
      assert(event.isError === false && details?.linesTruncated === true, text);
      deepStrictEqual(text.split("\n")[0], "exact.txt:1: " + prefix + "... [truncated]");
      return "all 500 UTF-16 units fit even with multibyte characters";
    });

    await runScenario("[#21974] read.reports_exact_line_truncation_details", async (env) => {
      const path = "numbered.txt";
      const lines = Array.from({ length: 2401 }, (_, i) => "row " + (i + 1));
      seedPaths(env.cwd, { [path]: lines.join("\n") });
      const { event, text, details } = await invoke(env, "read", { path });
      assert(event.isError === false, text.slice(-140));
      deepStrictEqual(details?.truncation, {
        ...streamTruncateHead(lines.join("\n")),
        lastLinePartial: false,
        maxLines: STREAM_MAX_LINES,
        maxBytes: STREAM_MAX_BYTES,
      });
      deepStrictEqual(text, lines.slice(0, 2000).join("\n") +
        "\n\n[Showing lines 1-2000 of 2401. Use offset=2001 to continue.]");
      return "the returned rows and structured line counts agree";
    });

    await runScenario("[#21980] write.creates_missing_parents_under_an_existing_directory", async (env) => {
      seedPaths(env.cwd, { "existing/keep.txt": "keep\n" });
      const path = join(env.cwd, "existing", ".new directory", "nested", "file.txt");
      const content = "new content café\n";
      const { event, text } = await invoke(env, "write", { path, content });
      assert(event.isError === false && text.includes("Successfully wrote"), text);
      deepStrictEqual(readFileSync(path), Buffer.from(content));
      deepStrictEqual(readFileSync(join(env.cwd, "existing", "keep.txt"), "utf8"), "keep\n");
      return "write created both absent parents and preserved the existing sibling";
    });

    await runScenario("[#21988] edit.rejects_an_empty_replacement_list_without_touching_file_bytes", async (env) => {
      const path = "empty-list.txt";
      const original = "\uFEFFhello\r\nworld\r\n";
      seedPaths(env.cwd, { [path]: original });
      const { event, text } = await invoke(env, "edit", { path, edits: [] });
      assert(event.isError === true && /edits must contain at least one replacement/i.test(text), text);
      deepStrictEqual(readFileSync(join(env.cwd, path)), Buffer.from(original));
      return "the empty list returned an error and preserved the BOM and line endings";
    });

    await runScenario("[#21989] edit.rejects_overlapping_regions_in_reverse_request_order", async (env) => {
      const path = "overlap.txt";
      const original = "one\ntwo\nthree\nfour\n";
      seedPaths(env.cwd, { [path]: original });
      const { event, text } = await invoke(env, "edit", { path, edits: [
        { oldText: "four", newText: "FOUR" },
        { oldText: "two\nthree\n", newText: "TWO\nTHREE\n" },
        { oldText: "one\ntwo\n", newText: "ONE\nTWO\n" },
      ] });
      assert(event.isError === true && /overlap/i.test(text), text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), original);
      return "overlap detection rejected the whole edit, including the independent replacement";
    });

    await runScenario("[#22011] bash.excludes_the_final_newline_from_truncated_line_totals", async (env) => {
      const { event, text, details } = await invoke(env, "bash", { command: "seq -f 'row-%04g' 4000" });
      assert(event.isError === false, text.slice(-160));
      deepStrictEqual(text.split("\n\n")[0].split("\n"), Array.from({ length: 2000 }, (_, i) => "row-" + (2001 + i)));
      const truncation = details?.truncation as Record<string, unknown> | undefined;
      deepStrictEqual(truncation?.totalLines, 4000);
      deepStrictEqual(truncation?.outputLines, 2000);
      assert(text.includes("[Showing lines 2001-4000 of 4000. Full output: "), text.slice(-160));
      return "exactly 2,000 of 4,000 output rows were retained";
    });

    await runScenario("[#22012] bash.keeps_the_tail_of_a_long_final_line_after_a_short_line", async (env) => {
      const path = "long-last.txt";
      const body = "a short first row\n" + "y".repeat(219_000) + "END\n";
      seedPaths(env.cwd, { [path]: body });
      const { event, text, details } = await invoke(env, "bash", { command: "cat " + path });
      assert(event.isError === false, text.slice(-160));
      const truncation = details?.truncation as Record<string, unknown> | undefined;
      deepStrictEqual(truncation?.lastLinePartial, true);
      deepStrictEqual(truncation?.totalLines, 2);
      const spill = details?.fullOutputPath;
      assert(typeof spill === "string" && existsSync(spill), text.slice(-160));
      deepStrictEqual(readFileSync(spill), Buffer.from(body));
      assert(/^y+END\n/.test(text) && text.includes("[Showing last 50.0KB of line 2. Full output: "), text.slice(-160));
      return "the visible result kept the end of line 2 and the spill retained both complete rows";
    });

    await runScenario("[#22013] bash.decodes_a_utf8_character_written_in_three_chunks", async (env) => {
      const { event, text } = await invoke(env, "bash", {
        command: String.raw`printf 'before \342'; sleep .1; printf '\202'; sleep .1; printf '\254 after\n'`,
      });
      assert(event.isError === false, text);
      deepStrictEqual(text, "before € after\n");
      return "the three writes produced one intact euro character";
    });

    await runScenario("[#22018] grep.reports_the_basename_for_an_absolute_single_file_search", async (env) => {
      seedPaths(env.cwd, { "nested/one space.txt": "first\nmatch line\nlast", "nested/sibling.txt": "match" });
      const { event, text } = await invoke(env, "grep", { path: join(env.cwd, "nested", "one space.txt"), pattern: "match" });
      assert(event.isError === false, text);
      deepStrictEqual(text, "one space.txt:2: match line");
      return "the match used the requested file's basename and line number";
    });

    await runScenario("[#22020] grep.keeps_lone_cr_context_aligned_with_read", async (env) => {
      const path = "progress.txt";
      const original = "first\r\nbefore\rprogress\rstill here\nneedle\nafter\nlast";
      seedPaths(env.cwd, { [path]: original });
      const { event, text } = await invoke(env, "grep", { path, pattern: "needle", context: 1 });
      assert(event.isError === false, text);
      deepStrictEqual(text, "progress.txt-2- before\rprogress\rstill here\nprogress.txt:3: needle\nprogress.txt-4- after");
      await expectRead(env, path, original);
      return "lone CRs stayed in one context row while CRLF advanced the line number once";
    });

    await runScenario("[#22023] grep.reports_an_extra_match_after_exactly_50_kib_of_utf8", async (env) => {
      const path = "x";
      const rows = [...Array(103).fill("é".repeat(245)), "éééx"];
      const listing = rows.map((row, i) => "x:" + (i + 1) + ": " + row).join("\n");
      deepStrictEqual(Buffer.byteLength(listing), STREAM_MAX_BYTES);
      const args = { path, pattern: "é", literal: true, limit: 1000 };
      seedPaths(env.cwd, { [path]: rows.join("\n") });
      const exact = await invoke(env, "grep", args);
      assert(exact.event.isError === false && exact.text === listing, exact.text.slice(-140));
      deepStrictEqual(exact.details, undefined);
      seedPaths(env.cwd, { [path]: [...rows, "extra é"].join("\n") });
      const over = await invoke(env, "grep", args);
      assert(over.event.isError === false && over.text === listing + "\n\n[50.0KB limit reached]", over.text.slice(-140));
      const truncation = over.details?.truncation as Record<string, unknown> | undefined;
      deepStrictEqual(truncation?.outputBytes, STREAM_MAX_BYTES);
      deepStrictEqual(truncation?.totalLines, 105);
      return "one more UTF-8 match made the exact byte cap report truncation";
    });

    await runScenario("[#22024] grep.accepts_huge_context_without_duplicating_rows", async (env) => {
      const path = "huge-context.txt";
      seedPaths(env.cwd, { [path]: "before\nneedle first\nbetween\nneedle second\nafter" });
      const { event, text, details } = await invoke(env, "grep", { path, pattern: "needle", context: 1e30 });
      assert(event.isError === false, text);
      deepStrictEqual(text, ["huge-context.txt-1- before", "huge-context.txt:2: needle first",
        "huge-context.txt-3- between", "huge-context.txt:4: needle second", "huge-context.txt-5- after"].join("\n"));
      deepStrictEqual(details, undefined);
      return "all five rows appeared once with the two matches marked";
    });

    await runScenario("[#22031] find.includes_unignored_hidden_files_with_a_recursive_glob", async (env) => {
      seedPaths(env.cwd, { ".secret/deep/hidden.txt": "", ".root.txt": "", "visible.txt": "",
        ".secret/deep/other.log": "" });
      await expectFind(env, env.cwd, "**/*.txt", [".root.txt", ".secret/deep/hidden.txt", "visible.txt"]);
      return "both a root dotfile and a file under a hidden directory matched";
    });

    await runScenario("[#22032] find.respects_gitignore_and_its_negated_exception", async (env) => {
      seedPaths(env.cwd, { ".gitignore": "*.txt\n!keep.txt\n", "ignored.txt": "",
        "sub/ignore-me.txt": "", "sub/keep.txt": "", "root.log": "" });
      await expectFind(env, env.cwd, "**/*.txt", ["sub/keep.txt"]);
      return "root and nested ignored files were omitted while the exception matched";
    });

    await runScenario("[#22033] find.surfaces_the_error_for_a_nested_malformed_glob", async (env) => {
      seedPaths(env.cwd, { "src/[.txt": "" });
      const { event, text } = await invoke(env, "find", { path: env.cwd, pattern: "src/[.txt" });
      assert(event.isError === true && /error parsing glob/i.test(text), text);
      return "the malformed character class surfaced as a tool error";
    });

    await runScenario("[#22034] find.matches_a_filename_that_looks_like_a_flag", async (env) => {
      seedPaths(env.cwd, { "help-notes.txt": "" });
      await expectFind(env, env.cwd, "--help", []);
      seedPaths(env.cwd, { "nested/--help": "" });
      await expectFind(env, env.cwd, "--help", ["nested/--help"]);
      return "the pattern matched only the file with that literal basename";
    });

    await runScenario("[#22040] ls.lists_dotfiles_and_marks_hidden_directories", async (env) => {
      seedPaths(env.cwd, { ".hidden-dir/child.txt": "", ".hidden-file": "", "visible.txt": "" });
      const { event, text, details } = await invoke(env, "ls", { path: env.cwd });
      assert(event.isError === false, text);
      deepStrictEqual(text.split("\n").sort(), [".hidden-dir/", ".hidden-file", "visible.txt"]);
      deepStrictEqual(details, undefined);
      return "the hidden directory had a trailing slash and the hidden file did not";
    });

    await runScenario("[#22080] edit.replaces_the_exact_text_without_normalizing_adjacent_bytes", async (env) => {
      const path = "exact-preferred.txt";
      const original = "const y = ‘other’;  \nconst x = 'exact'; // ‘keep’  \n";
      const expected = "const y = ‘other’;  \nconst x = 'changed'; // ‘keep’  \n";
      seedPaths(env.cwd, { [path]: original });
      const { event, text, details } = await invoke(env, "edit", {
        path, edits: [{ oldText: "const x = 'exact';", newText: "const x = 'changed';" }],
      });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), expected);
      assertAppliedPatch(env, path, details?.patch, original, expected);
      return "the exact replacement preserved nearby smart quotes and trailing spaces";
    });

    await runScenario("[#22091] edit.preserves_bom_and_crlf_across_multiple_edits", async (env) => {
      await assertWrittenEdit(env, "bom-crlf.txt", "\uFEFFfirst\r\nsecond\r\nthird\r\nfourth\r\n",
        [{ oldText: "fourth\n", newText: "FOURTH\n" }, { oldText: "second\n", newText: "SECOND\n" }],
        "\uFEFFfirst\r\nSECOND\r\nthird\r\nFOURTH\r\n");
      return "two reverse-ordered replacements preserved the BOM and every CRLF terminator";
    });

    await runScenario("[#22101] edit.patches_and_disk_content_agree_across_mixed_line_endings", async (env) => {
      const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
      let index = 0;
      for (const first of ["\n", "\r\n", "\r"]) {
        for (const last of ["\n", "\r\n", "\r"]) {
          const path = "mixed-" + index++ + ".txt";
          const original = "left" + first + "middle" + last + "right";
          const newText = index % 2 === 0 ? "a\rb\nc" : "\n";
          seedPaths(env.cwd, { [path]: original });
          const { event, text, details } = await invoke(env, "edit", {
            path, edits: [{ oldText: "middle", newText }],
          });
          assert(event.isError === false, text);
          const expected = "left\n" + normalize(newText) + "\nright";
          deepStrictEqual(normalize(readFileSync(join(env.cwd, path), "utf8")), expected);
          assertAppliedPatch(env, path, details?.patch, normalize(original), expected);
        }
      }
      return "all nine line-ending pairs produced the same normalized disk and patch contents";
    });

    // Batch 11: Pi 1.12.0 coding-agent/test/tools.test.ts.
    await runScenario("[#21967] read.reports_a_missing_file_in_an_existing_directory", async (env) => {
      const path = join(env.cwd, "nested", "missing.txt");
      seedPaths(env.cwd, { "nested/sibling.txt": "sibling" });
      const { event, text } = await invoke(env, "read", { path });
      assert(event.isError === true && /ENOENT|not found/i.test(text), text);
      return "the missing absolute path returned a file-not-found error";
    });

    await runScenario("[#21969] read.stops_at_the_last_complete_line_below_the_byte_cap", async (env) => {
      const path = join(env.cwd, "wide.txt");
      const rows = Array.from({ length: 500 }, (_, i) => "Line " + (i + 1) + ": " + "é".repeat(100));
      writeFileSync(path, rows.join("\n"));
      const { event, text } = await invoke(env, "read", { path });
      assert(event.isError === false, text.slice(-160));
      deepStrictEqual(text, rows.slice(0, 243).join("\n") +
        "\n\n[Showing lines 1-243 of 500 (50.0KB limit). Use offset=244 to continue.]");
      return "the UTF-8 byte cap retained 243 complete lines and gave the next offset";
    });

    const numberedReadRows = Array.from({ length: 100 }, (_, i) => "Line " + (i + 1));

    await runScenario("[#21970] read.returns_the_rest_of_the_file_from_an_offset", async (env) => {
      const path = join(env.cwd, "offset.txt");
      writeFileSync(path, numberedReadRows.join("\n"));
      const { event, text, details } = await invoke(env, "read", { path, offset: 51 });
      assert(event.isError === false, text);
      deepStrictEqual(text, numberedReadRows.slice(50).join("\n"));
      deepStrictEqual(details, undefined);
      return "offset 51 returned lines 51 through 100 without a continuation notice";
    });

    await runScenario("[#21971] read.reports_the_lines_remaining_after_a_limit_alone", async (env) => {
      const path = join(env.cwd, "limit.txt");
      writeFileSync(path, numberedReadRows.join("\n"));
      const { event, text } = await invoke(env, "read", { path, limit: 10 });
      assert(event.isError === false, text);
      deepStrictEqual(text, numberedReadRows.slice(0, 10).join("\n") +
        "\n\n[90 more lines in file. Use offset=11 to continue.]");
      return "limit 10 returned the first ten lines and reported 90 more";
    });

    await runScenario("[#21972] read.reports_the_lines_remaining_after_offset_and_limit", async (env) => {
      const path = join(env.cwd, "offset-limit.txt");
      writeFileSync(path, numberedReadRows.join("\n"));
      const { event, text } = await invoke(env, "read", { path, offset: 41, limit: 20 });
      assert(event.isError === false, text);
      deepStrictEqual(text, numberedReadRows.slice(40, 60).join("\n") +
        "\n\n[40 more lines in file. Use offset=61 to continue.]");
      return "the 20-line window began at line 41 and gave offset 61";
    });

    await runScenario("[#21973] read.reports_the_requested_offset_and_total_past_eof", async (env) => {
      const path = join(env.cwd, "short.txt");
      writeFileSync(path, "Line 1\nLine 2\nLine 3");
      const { event, text } = await invoke(env, "read", { path, offset: 100 });
      assert(event.isError === true && /Offset 100 is beyond end of file \(3 lines total\)/.test(text), text);
      return "the past-EOF error named both the requested offset and the actual line count";
    });

    await runScenario("[#21975] read.uses_png_magic_for_both_image_result_paths", async (env) => {
      const path = join(env.cwd, "attachment.txt");
      writeFileSync(path, Buffer.from(TINY_1X1_PNG_B64, "base64"));
      const { event, text, messages } = await invoke(env, "read", { path });
      const note = "Read image file " + path + " [image/png]";
      const image = { type: "image", mimeType: "image/png", data: TINY_1X1_PNG_B64 };
      assert(event.isError === false, text);
      deepStrictEqual((event.result as { content: unknown[] }).content, [{ type: "text", text: note }, image]);
      deepStrictEqual(findImagePayloads(messages, "image/png"), [image.data]);

      const id = "programmatic-image";
      const result = await runToolCalls(bin, env, mock, [{
        id, name: "codemode", args: { code: "text(JSON.stringify(await tools.read(" + JSON.stringify({ path }) + ")));" },
      }], { mode: "json" }, ["--codemode"]);
      const { event: programmatic } = getToolEndDetails(result.jsonEvents, id);
      const output = result.toolTextById.get(id)!;
      assert(programmatic.isError === false, output);
      const blocks = (programmatic.result as { content: Array<{ type: string; text: string }> }).content;
      deepStrictEqual(blocks.length, 2);
      deepStrictEqual(blocks[1].type, "text");
      deepStrictEqual(JSON.parse(blocks[1].text), { ...image, note });
      return "the result block and codemode value agreed on MIME, bytes and the image note";
    });

    await runScenario("[#22049] read.reports_permission_denial_on_the_exact_spelling", async (env) => {
      const path = "notes 10.00 AM.md";
      const sibling = "notes 10.00\u202FAM.md";
      seedPaths(env.cwd, { [path]: "exact", [sibling]: "accessible sibling" });
      chmodSync(join(env.cwd, path), 0o200);
      const { event, text } = await invoke(env, "read", { path });
      assert(event.isError === true && /EACCES/.test(text), text);
      assert(!text.includes("accessible sibling"), text);
      return "the unreadable exact spelling surfaced EACCES despite the readable alternative";
    });

    await runScenario("[#21982] edit.rejects_a_missing_replacement_without_changing_the_file", async (env) => {
      const path = join(env.cwd, "greeting.txt");
      const original = "Hello, world!";
      writeFileSync(path, original);
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "nonexistent", newText: "testing" }],
      });
      assert(event.isError === true && /Could not find the exact text/.test(text), text);
      deepStrictEqual(readFileSync(path, "utf8"), original);
      return "the exact-text error left the original greeting intact";
    });

    await runScenario("[#21984] edit.counts_all_three_matches_on_one_line", async (env) => {
      const path = join(env.cwd, "duplicates.txt");
      const original = "foo, foo; foo\n";
      writeFileSync(path, original);
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "foo", newText: "bar" }],
      });
      assert(event.isError === true && /Found 3 occurrences/.test(text), text);
      deepStrictEqual(readFileSync(path, "utf8"), original);
      return "the ambiguity error counted all three matches and left the file intact";
    });

    await runScenario("[#21986] edit.collapses_large_unchanged_gaps_in_the_display_diff", async (env) => {
      const path = join(env.cwd, "separate-hunks.txt");
      const rows = Array.from({ length: 620 }, (_, i) => "row " + (i + 1));
      const original = rows.join("\n") + "\n";
      writeFileSync(path, original);
      const edits = [
        { oldText: "row 80\n", newText: "first change\ninserted line\n" },
        { oldText: "row 302\nrow 303\n", newText: "middle change\n" },
        { oldText: "row 609\n", newText: "last change\n" },
      ];
      const { event, text, details } = await invoke(env, "edit", { path, edits });
      assert(event.isError === false, text);
      const diff = details?.diff;
      assert(typeof diff === "string", "missing display diff");
      for (const line of ["first change", "inserted line", "middle change", "last change"]) {
        assert(diff.includes(line), diff);
      }
      assert(diff.includes("...") && !diff.includes("row 250") && diff.split("\n").length < 50, diff);
      const expected = original.replace("row 80\n", edits[0].newText)
        .replace("row 302\nrow 303\n", edits[1].newText).replace("row 609\n", edits[2].newText);
      deepStrictEqual(readFileSync(path, "utf8"), expected);
      return "the compact diff showed all three replacements and elided the unchanged rows";
    });

    await runScenario("[#21987] edit.matches_against_the_original_before_introducing_duplicates", async (env) => {
      const path = join(env.cwd, "original-matches.txt");
      writeFileSync(path, "foo\nbar\nbaz\n");
      const { event, text } = await invoke(env, "edit", { path, edits: [
        { oldText: "foo\n", newText: "foo bar\n" },
        { oldText: "bar\n", newText: "BAR\n" },
      ] });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(path, "utf8"), "foo bar\nBAR\nbaz\n");
      return "the second edit selected the original match after the first introduced another";
    });

    await runScenario("[#21991] edit.reports_eacces_for_an_absolute_read_only_target", async (env) => {
      const path = join(env.cwd, "read-only.txt");
      writeFileSync(path, "hello\n");
      chmodSync(path, 0o444);
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "hello", newText: "world" }],
      });
      assert(event.isError === true && text.includes("Could not edit file: " + path + ". Error code: EACCES."), text);
      deepStrictEqual(readFileSync(path, "utf8"), "hello\n");
      return "the EACCES error named the absolute target and the file stayed intact";
    });

    await runScenario("[#22087] edit.keeps_crlf_when_replacing_a_line_with_lf_input", async (env) => {
      const path = join(env.cwd, "crlf.txt");
      writeFileSync(path, "first\r\nsecond\r\nthird\r\n");
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "second\n", newText: "REPLACED\n" }],
      });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(path), Buffer.from("first\r\nREPLACED\r\nthird\r\n"));
      return "both the edited and untouched lines kept their CRLF terminators";
    });

    await runScenario("[#22090] edit.keeps_utf8_bom_at_the_start_of_a_crlf_file", async (env) => {
      const path = join(env.cwd, "bom.txt");
      writeFileSync(path, "\uFEFFfirst\r\nsecond\r\nthird\r\n");
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "second\n", newText: "REPLACED\n" }],
      });
      assert(event.isError === false, text);
      deepStrictEqual(readFileSync(path), Buffer.from("\uFEFFfirst\r\nREPLACED\r\nthird\r\n"));
      return "the single replacement preserved both the UTF-8 BOM and CRLF";
    });

    await runScenario("[#21995] bash.returns_short_stdout_without_truncation_details", async (env) => {
      const { event, text, details } = await invoke(env, "bash", { command: "echo 'test output'" });
      assert(event.isError === false, text);
      deepStrictEqual(text, "test output\n");
      deepStrictEqual(details, undefined);
      return "a successful echo returned its complete stdout without extra details";
    });

    await runScenario("[#21999] bash.honors_a_fifty_millisecond_timeout", async (env) => {
      const { event, text } = await invoke(env, "bash", { command: "exec sleep 5", timeout: 0.05 });
      assert(event.isError === true && /timed out after 0\.05 seconds/i.test(text), text);
      return "the running command returned an error for the requested fractional timeout";
    });

    await runScenario("[#22009] bash.runs_with_settings_that_omit_the_command_prefix", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), "{}");
      const { event, text } = await invoke(env, "bash", { command: "echo no-prefix" });
      assert(event.isError === false, text);
      deepStrictEqual(text.trim(), "no-prefix");
      return "the command executed normally with no configured prefix";
    });

    // --cwd supplies the tool context independently of the process launch directory.
    const invokeInWorkspace = async (env: IsolatedEnv, cwd: string, name: string, args: ToolCallSpec["args"]) => {
      const id = "workspace-tool";
      const result = await runToolCalls(bin, env, mock, [{ id, name, args }], { mode: "json" }, ["--cwd", cwd]);
      const { event } = getToolEndDetails(result.jsonEvents, id);
      const text = result.toolTextById.get(id)!;
      assert(event.isError === false, text);
      return text;
    };

    await runScenario("[#22066] read.prefers_the_context_directory_to_the_launch_directory", async (env) => {
      const cwd = join(env.cwd, "project");
      seedPaths(env.cwd, { "cwd.txt": "launch directory", "project/cwd.txt": "context directory" });
      deepStrictEqual(await invokeInWorkspace(env, cwd, "read", { path: "cwd.txt" }), "context directory");
      return "the relative read used the configured project despite the launch directory's same-named file";
    });

    await runScenario("[#22067] write.resolves_a_relative_destination_in_the_context_directory", async (env) => {
      const cwd = join(env.cwd, "project");
      const path = "created.txt";
      seedPaths(env.cwd, { [path]: "launch directory", "project/keep.txt": "existing" });
      const content = "written via the tool context";
      await invokeInWorkspace(env, cwd, "write", { path, content });
      deepStrictEqual(readFileSync(join(cwd, path), "utf8"), content);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "launch directory");
      return "write created the file in the configured project and left the launch copy untouched";
    });

    await runScenario("[#22068] edit.resolves_a_relative_target_in_the_context_directory", async (env) => {
      const cwd = join(env.cwd, "project");
      const path = "target.txt";
      seedPaths(env.cwd, { [path]: "old text", "project/target.txt": "old text" });
      await invokeInWorkspace(env, cwd, "edit", { path, edits: [{ oldText: "old text", newText: "new text" }] });
      deepStrictEqual(readFileSync(join(cwd, path), "utf8"), "new text");
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "old text");
      return "only the copy under the configured project was edited";
    });

    await runScenario("[#22069] grep.searches_the_context_directory_when_path_is_omitted", async (env) => {
      const cwd = join(env.cwd, "project");
      seedPaths(env.cwd, { "launch.txt": "needle in launch directory", "project/context.txt": "needle in context" });
      deepStrictEqual(await invokeInWorkspace(env, cwd, "grep", { pattern: "needle" }), "context.txt:1: needle in context");
      return "the match path was relative to the configured project and the launch file was outside the search";
    });

    await runScenario("[#22070] find.searches_the_context_directory_when_path_is_omitted", async (env) => {
      const cwd = join(env.cwd, "project");
      seedPaths(env.cwd, { "target.txt": "", "project/target.txt": "" });
      deepStrictEqual(await invokeInWorkspace(env, cwd, "find", { pattern: "target.txt" }), "target.txt");
      return "find listed one match relative to the configured project";
    });

    await runScenario("[#22071] ls.lists_the_context_directory_when_path_is_omitted", async (env) => {
      const cwd = join(env.cwd, "project");
      seedPaths(env.cwd, { "launch.txt": "", "project/context.txt": "" });
      deepStrictEqual(await invokeInWorkspace(env, cwd, "ls", {}), "context.txt");
      return "the default listing contained only the configured project's entry";
    });

    await runScenario("[#22072] bash.runs_in_the_context_directory", async (env) => {
      const cwd = join(env.cwd, "project");
      mkdirSync(cwd);
      deepStrictEqual(await invokeInWorkspace(env, cwd, "bash", { command: "pwd" }), realpathSync(cwd) + "\n");
      return "pwd returned the configured project as the shell's working directory";
    });

    // Batch 12: Pi 1.12.0 tool, image, user Bash, and find root regressions.
    const invokeProgrammaticTool = async (env: IsolatedEnv, code: string) => {
      const id = "batch12-codemode";
      const result = await runToolCalls(bin, env, mock, [{ id, name: "codemode", args: { code } }],
        { mode: "json" }, ["--codemode"]);
      const { event } = getToolEndDetails(result.jsonEvents, id);
      assert(event.isError === false, result.toolTextById.get(id)!);
      const blocks = (event.result as { content: Array<{ type: string; text: string }> }).content;
      deepStrictEqual(blocks.at(-1)?.type, "text");
      return JSON.parse(blocks.at(-1)!.text);
    };

    await runScenario("[#21966] read.returns_the_same_untruncated_text_to_both_tool_consumers", async (env) => {
      const path = join(env.cwd, "test.txt");
      const content = "Hello, world!\nLine 2\nLine 3";
      writeFileSync(path, content);
      const { event, text, details } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      deepStrictEqual(text, content);
      deepStrictEqual(details, undefined);
      deepStrictEqual(await invokeProgrammaticTool(env,
        "text(JSON.stringify(await tools.read(" + JSON.stringify({ path }) + ")));"), content);
      return "the model text and programmatic value matched the complete file";
    });

    await runScenario("[#21968] read.truncates_at_the_line_limit_and_exposes_the_next_offset", async (env) => {
      const path = "large.txt";
      const lines = Array.from({ length: 2500 }, (_, i) => "Line " + (i + 1));
      writeFileSync(join(env.cwd, path), lines.join("\n"));
      const first = await invoke(env, "read", { path });
      assert(first.event.isError === false, first.text.slice(-180));
      deepStrictEqual(first.text, lines.slice(0, 2000).join("\n") +
        "\n\n[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]");
      const next = await invoke(env, "read", { path, offset: 2001 });
      assert(next.event.isError === false, next.text.slice(-180));
      deepStrictEqual(next.text, lines.slice(2000).join("\n"));
      return "the 2,000-line result and its continuation covered all 2,500 lines exactly once";
    });

    await runScenario("[#21950] read.keeps_in_limit_image_bytes_and_text", async (env) => {
      const path = "pixel.png";
      writeFileSync(join(env.cwd, path), Buffer.from(TINY_1X1_PNG_B64, "base64"));
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      deepStrictEqual((event.result as { content: unknown[] }).content, [
        { type: "text", text: "Read image file pixel.png [image/png]" },
        { type: "image", data: TINY_1X1_PNG_B64, mimeType: "image/png" },
      ]);
      deepStrictEqual(findImagePayloads(messages, "image/png"), [TINY_1X1_PNG_B64]);
      return "the original PNG and its note passed through in order";
    });

    await runScenario("[#21951] read.resizes_an_oversized_image_and_reports_original_dimensions", async (env) => {
      const path = "tall.png";
      writeFileSync(join(env.cwd, path), createSolidRgbPng(2400, 4800, 40, 80, 120));
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false && text.includes("original 2400x4800"), text);
      const payloads = findImagePayloads(messages, "image/png");
      deepStrictEqual(payloads.length, 1);
      deepStrictEqual(parseImageDimsFromBytes(Buffer.from(payloads[0], "base64")), { width: 1000, height: 2000 });
      return "the attachment fit the image cap and the note named its original dimensions";
    });

    await runScenario("[#21952] read.keeps_oversized_png_bytes_when_auto_resize_is_disabled", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ images: { autoResize: false } }));
      const path = "oversized.png";
      const png = createSolidRgbPng(2400, 4800, 61, 101, 141);
      writeFileSync(join(env.cwd, path), png);
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      deepStrictEqual(text, "Read image file oversized.png [image/png]");
      deepStrictEqual(findImagePayloads(messages, "image/png"), [Buffer.from(png).toString("base64")]);
      return "the oversized PNG reached the model byte for byte";
    });

    await runScenario("[#21953] read.converts_bmp_to_png_even_without_auto_resize", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ images: { autoResize: false } }));
      const path = "pixel.bmp";
      writeFileSync(join(env.cwd, path), createTinyBmp1x1Red24bpp());
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      deepStrictEqual(text, "Read image file pixel.bmp [image/png]\n[Image converted from image/bmp to image/png.]");
      const payloads = findImagePayloads(messages, "image/png");
      deepStrictEqual(payloads.length, 1);
      const png = Buffer.from(payloads[0], "base64");
      assertPngMagic(png, path);
      deepStrictEqual(parseImageDimsFromBytes(png), { width: 1, height: 1 });
      return "the unsupported input format was converted without changing its dimensions";
    });

    const checkEditBytes = async (env: IsolatedEnv, original: string, oldText: string, newText: string, expected: string) => {
      const path = join(env.cwd, "edit.txt");
      writeFileSync(path, original);
      const { event, text } = await invoke(env, "edit", { path, edits: [{ oldText, newText }] });
      assert(event.isError === false && text.includes("Successfully replaced"), text);
      deepStrictEqual(readFileSync(path), Buffer.from(expected));
      return "the tool reported a replacement and persisted the exact expected bytes";
    };

    await runScenario("[#22074] edit.matches_ascii_punctuation_against_fullwidth_punctuation", async (env) => {
      return checkEditBytes(env, "你好，世界\n你好（世界）\n", "你好,世界\n你好(世界)\n",
        "你好，pi\n你好(pi)\n", "你好，pi\n你好(pi)\n");
    });

    await runScenario("[#22075] edit.matches_width_variants_and_decomposed_accents_together", async (env) => {
      return checkEditBytes(env, "ＡＢＣ１２３\ncafe\u0301\n", "ABC123\ncafé\n", "XYZ789\ncoffee\n", "XYZ789\ncoffee\n");
    });

    await runScenario("[#22076] edit.matches_ascii_single_quotes_against_curly_single_quotes", async (env) => {
      return checkEditBytes(env, "console.log(‘hello’);\n", "console.log('hello');",
        "console.log('world');", "console.log('world');\n");
    });

    await runScenario("[#22077] edit.matches_ascii_double_quotes_against_curly_double_quotes", async (env) => {
      return checkEditBytes(env, "const msg = “Hello World”;\n", 'const msg = "Hello World";',
        'const msg = "Goodbye";', 'const msg = "Goodbye";\n');
    });

    await runScenario("[#22078] edit.matches_hyphens_against_en_and_em_dashes", async (env) => {
      return checkEditBytes(env, "range: 1–5\nbreak—here\n", "range: 1-5\nbreak-here",
        "range: 10-50\nbreak--here", "range: 10-50\nbreak--here\n");
    });

    await runScenario("[#22079] edit.matches_a_plain_space_against_a_nonbreaking_space", async (env) => {
      return checkEditBytes(env, "hello\u00a0world\n", "hello world", "hello universe", "hello universe\n");
    });

    await runScenario("[#22081] edit.reports_missing_text_after_trying_fuzzy_matching", async (env) => {
      const path = join(env.cwd, "no-match.txt");
      const original = "completely different content\n";
      writeFileSync(path, original);
      const { event, text } = await invoke(env, "edit", {
        path, edits: [{ oldText: "this does not exist", newText: "replacement" }],
      });
      assert(event.isError === true && /Could not find the exact text/.test(text), text);
      deepStrictEqual(readFileSync(path, "utf8"), original);
      return "the rejection preserved the original bytes";
    });

    await runScenario("[#22082] edit.counts_duplicate_matches_after_whitespace_normalization", async (env) => {
      const path = join(env.cwd, "fuzzy-dups.txt");
      const original = "hello world   \nhello world\n";
      writeFileSync(path, original);
      const { event, text } = await invoke(env, "edit", { path, edits: [{ oldText: "hello world", newText: "replaced" }] });
      assert(event.isError === true && /Found 2 occurrences/.test(text), text);
      deepStrictEqual(readFileSync(path, "utf8"), original);
      return "both matching lines were counted and neither was modified";
    });

    await runScenario("[#22088] edit.keeps_lf_endings_in_an_lf_file", async (env) => {
      return checkEditBytes(env, "first\nsecond\nthird\n", "second\n", "REPLACED\n", "first\nREPLACED\nthird\n");
    });

    await runScenario("[#22052] search.reports_a_dangling_exact_spelling_for_ls_find_and_grep", async (env) => {
      const path = "my\u3000dir";
      seedPaths(env.cwd, { "my dir/needle.txt": "needle" });
      symlinkSync("missing", join(env.cwd, path));
      env.env.PI_OFFLINE = "1";
      for (const { name, args } of [
        { name: "ls", args: { path } },
        { name: "find", args: { path, pattern: "*.txt" } },
        { name: "grep", args: { path, pattern: "needle" } },
      ]) {
        const { event, text } = await invoke(env, name, args);
        assert(event.isError === true && !text.includes("needle.txt"), name + ": " + text);
      }
      return "all three search tools rejected the dangling exact path";
    });

    await runScenario("[#22053] search.reports_permission_denial_in_the_exact_parent_for_ls_and_find", async (env) => {
      const dir = "my\u3000dir";
      const denied = join(env.cwd, dir);
      const path = dir + "/sub";
      seedPaths(env.cwd, { [path + "/other.txt"]: "other", "my dir/sub/needle.txt": "needle" });
      env.env.PI_OFFLINE = "1";
      chmodSync(denied, 0o000);
      try {
        for (const { name, args } of [
          { name: "ls", args: { path } },
          { name: "find", args: { path, pattern: "*.txt" } },
        ]) {
          const { event, text } = await invoke(env, name, args);
          assert(event.isError === true && /EACCES/.test(text) && !text.includes("needle.txt"), name + ": " + text);
        }
      } finally {
        chmodSync(denied, 0o700);
      }
      return "permission denial took precedence over the accessible alternate spelling";
    });

    await runScenario("[#22054] edit.stops_on_enotdir_without_writing_to_an_alternate_spelling", async (env) => {
      for (const [spelled, alternate] of [
        ["my\u3000dir", "my dir"],
        ["meeting\u00a0notes", "meeting notes"],
      ]) {
        const blocker = await invoke(env, "write", { path: spelled, content: "a file" });
        assert(blocker.event.isError === false, blocker.text);
        const path = alternate + "/file.md";
        const written = await invoke(env, "write", { path, content: "before" });
        assert(written.event.isError === false, written.text);

        const rejected = await invoke(env, "edit", {
          path: spelled + "/file.md", edits: [{ oldText: "before", newText: "after" }],
        });
        assert(rejected.event.isError === true && rejected.text.includes("ENOTDIR"), rejected.text);
        deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "before");
        deepStrictEqual(readFileSync(join(env.cwd, spelled), "utf8"), "a file");
      }
      return "both writes preserved their exact spelling and each edit stopped at its non-directory parent";
    });

    await runScenario("[#22059] edit.keeps_the_exact_spelling_of_the_working_directory", async (env) => {
      const cwd = join(env.cwd, "O'Brien");
      const other = join(env.cwd, "O’Brien", "plan.md");
      mkdirSync(cwd);
      seedPaths(env.cwd, { "O’Brien/plan.md": "before" });
      const id = "cwd-spelling";
      const result = await runToolCalls(bin, env, mock, [{
        id, name: "edit", args: { path: "plan.md", edits: [{ oldText: "before", newText: "after" }] },
      }], { mode: "json" }, ["--cwd", cwd]);
      const { event } = getToolEndDetails(result.jsonEvents, id);
      const text = result.toolTextById.get(id)!;
      assert(event.isError === true && text.includes("ENOENT"), text);
      deepStrictEqual(readFileSync(other, "utf8"), "before");
      return "the relative edit failed in its own cwd and left the alternate directory untouched";
    });

    const installSearchFixture = (env: IsolatedEnv, name: "fd" | "rg", script: string) => {
      const managed = join(env.agentDir, "bin");
      mkdirSync(managed, { recursive: true });
      writeFileSync(join(managed, name), "#!/bin/sh\nset -eu\n" + script, { mode: 0o700 });
      env.env.PI_OFFLINE = "1";
    };

    const findManagedPath = async (env: IsolatedEnv, root: string, results: string[], expected: string) => {
      installSearchFixture(env, "fd", 'printf "%s\\000" "$FD_FIRST" "$FD_SECOND"\n');
      env.env.FD_FIRST = results[0];
      env.env.FD_SECOND = results[1] ?? "";
      const { event, text } = await invoke(env, "find", { path: root, pattern: "**" });
      assert(event.isError === false, text);
      deepStrictEqual(text, expected);
      return "the managed tool's absolute paths were formatted relative to the search directory";
    };

    await runScenario("[#21706] find.relativizes_a_managed_file_outside_the_search_prefix", async (env) => {
      seedPaths(env.root, { "workspace/project/keep": "", "results/file.txt": "" });
      return findManagedPath(env, join(env.cwd, "project"), [join(env.root, "results", "file.txt")], "../../results/file.txt");
    });

    await runScenario("[#21707] find.keeps_the_trailing_slash_when_relativizing_an_external_directory", async (env) => {
      seedPaths(env.root, { "workspace/project/keep": "", "results/dir/keep": "" });
      return findManagedPath(env, join(env.cwd, "project"), [join(env.root, "results", "dir") + "/"], "../../results/dir/");
    });

    await runScenario("[#21708] find.relativizes_managed_directory_and_file_results_against_root", async (env) => {
      const dir = join(env.cwd, "project");
      seedPaths(env.cwd, { "project/file.txt": "" });
      return findManagedPath(env, "/", [dir + "/", join(dir, "file.txt")], dir.slice(1) + "/\n" + dir.slice(1) + "/file.txt");
    });

    await runScenario("[#22030] grep.passes_a_flag_like_pattern_to_managed_rg_as_search_text", async (env) => {
      const rg = Bun.which("rg");
      assert(rg, "ripgrep is required for this managed-tool scenario");
      const marker = join(env.root, "ran-preprocessor");
      const log = join(env.root, "rg-arguments");
      const preprocessor = join(env.root, "preprocess");
      writeFileSync(preprocessor, '#!/bin/sh\n: > "$PREPROCESS_MARKER"\ncat "$1"\n', { mode: 0o700 });
      env.env.ACTUAL_RG = rg;
      env.env.PREPROCESS_MARKER = marker;
      env.env.RG_ARGUMENT_LOG = log;
      installSearchFixture(env, "rg", 'printf "%s\\n" "$@" > "$RG_ARGUMENT_LOG"\nexec "$ACTUAL_RG" "$@"\n');
      seedPaths(env.cwd, { "target.txt": "target\n" });
      const pattern = "--pre=" + preprocessor;
      const { event, text } = await invoke(env, "grep", { path: env.cwd, pattern });
      assert(event.isError === false && text.includes("No matches found"), text);
      assert(!existsSync(marker), "the preprocessor ran");
      deepStrictEqual(readFileSync(log, "utf8").trimEnd().split("\n").slice(-3), ["--", pattern, "."]);
      return "the managed grep treated the option-like argument as a pattern";
    });

    const invokeUserBash = async (env: IsolatedEnv, command: string, session?: string) => {
      const cli = [bin, "--provider", "local", "--model", "mock-model", "--mode", "rpc"];
      cli.push(...(session ? ["--session", session] : ["--no-session"]));
      const proc = Bun.spawn(cli, { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
      const isRunning = () => proc.exitCode === null && proc.signalCode === null;
      let timedOut = false;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      const signal = (name: "SIGTERM" | "SIGKILL") => {
        if (!isRunning()) return;
        try {
          proc.kill(name);
        } catch {
          // The child may exit before Bun records its status.
        }
      };
      const terminate = () => {
        if (!isRunning() || forceKill !== undefined) return;
        forceKill = setTimeout(() => signal("SIGKILL"), 2_000);
        signal("SIGTERM");
      };
      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, 10_000);
      let response: Record<string, unknown> | undefined;
      try {
        proc.stdin.write(JSON.stringify({ id: "user-bash", type: "bash", command }) + "\n");
        proc.stdin.flush();
        let pending = "";
        for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            const event = JSON.parse(line) as Record<string, unknown>;
            if (event.type !== "response" || event.id !== "user-bash") continue;
            assert(response === undefined, "duplicate Bash response");
            response = event;
            proc.stdin.end();
          }
        }
        deepStrictEqual(await proc.exited, 0);
        assert(!timedOut, "user Bash RPC timed out");
          assert(response?.success === true, JSON.stringify(response));
        return response.data as Record<string, unknown>;
      } finally {
        clearTimeout(timer);
        terminate();
        await proc.exited.finally(() => clearTimeout(forceKill));
      }
    };

    await runScenario("[#22015] rpc_bash.sanitizes_color_and_crlf_in_local_shell_output", async (env) => {
      const result = await invokeUserBash(env, String.raw`printf '\033[31mred\033[0m\r\n'`);
      deepStrictEqual(result.exitCode, 0);
      deepStrictEqual(result.output, "red\n");
      return "the result kept the printable text and one LF";
    });

    await runScenario("[#21309] rpc_bash.executes_and_records_the_user_command", async (env) => {
      const session = join(env.root, "user-bash.jsonl");
      const result = await invokeUserBash(env, "printf 'hello'", session);
      deepStrictEqual(result.output, "hello");
      const entries = readFileSync(session, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const last = entries.filter((entry) => entry.type === "message").at(-1);
      deepStrictEqual(last?.message?.role, "bashExecution");
      deepStrictEqual(last?.message?.output, "hello");
      return "the shell output was returned and recorded as the latest Bash execution";
    });


    // Batch 13. Exercise Pi's durable tools and coding-agent contracts through
    // Mito's local tools. Each parameter from the spelling fixtures gets its
    // own process and working directory. A family shares its upstream ID.
    const batch13Cjk = "会議\u3000メモ.md";
    const batch13Nbsp = "my\u00a0notes.md";
    const batch13Shot = "Screenshot 2024-01-01 at 10.00.00\u202fAM.png";
    const batch13Plain = (path: string) => path.replace(/[\u00a0\u202f\u3000]/g, " ");
    const batch13Edit = async (env: IsolatedEnv, path: string, oldText = "before", newText = "after") => {
      const result = await invoke(env, "edit", { path, edits: [{ oldText, newText }] });
      assert(result.event.isError === false, result.text);
      return result;
    };
    const batch13EditExact = async (env: IsolatedEnv, path: string) => {
      const plain = batch13Plain(path);
      seedPaths(env.cwd, { [path]: "before: real", [plain]: "before: sibling" });
      await expectRead(env, path, "before: real");
      await batch13Edit(env, path);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "after: real");
      deepStrictEqual(readFileSync(join(env.cwd, plain), "utf8"), "before: sibling");
      return "read and edit selected the exact spelling beside its plain-space sibling";
    };

    await runScenario("[#23926] batch13.edit_exact_ideographic_space", async (env) => {
      return batch13EditExact(env, batch13Cjk);
    });

    await runScenario("batch13.edit_exact_no_break_space", async (env) => {
      return batch13EditExact(env, batch13Nbsp);
    });

    await runScenario("batch13.edit_exact_narrow_no_break_space", async (env) => {
      return batch13EditExact(env, batch13Shot);
    });

    const batch13ReadOnlySpelling = async (env: IsolatedEnv, path: string) => {
      seedPaths(env.cwd, { [path]: "only" });
      await expectRead(env, path, "only");
      return "read found the exact Unicode spelling without a sibling";
    };

    await runScenario("[#23927] batch13.read_ideographic_space_without_sibling", async (env) => {
      return batch13ReadOnlySpelling(env, batch13Cjk);
    });

    await runScenario("batch13.read_no_break_space_without_sibling", async (env) => {
      return batch13ReadOnlySpelling(env, batch13Nbsp);
    });

    await runScenario("batch13.read_narrow_no_break_space_without_sibling", async (env) => {
      return batch13ReadOnlySpelling(env, batch13Shot);
    });

    await runScenario("[#23928] batch13.read_reports_the_requested_missing_path", async (env) => {
      const { event, text } = await invoke(env, "read", { path: batch13Cjk });
      assert(event.isError === true && text.includes("ENOENT") && text.includes(batch13Cjk), text);
      assert(!text.includes(batch13Plain(batch13Cjk)), text);
      return "the failure named the original path";
    });

    await runScenario("[#23929] batch13.read_and_edit_screenshot_through_plain_space", async (env) => {
      const plain = batch13Plain(batch13Shot);
      seedPaths(env.cwd, { [batch13Shot]: "before: shot" });
      await expectRead(env, plain, "before: shot");
      await batch13Edit(env, plain);
      deepStrictEqual(readdirSync(env.cwd), [batch13Shot]);
      deepStrictEqual(readFileSync(join(env.cwd, batch13Shot), "utf8"), "after: shot");
      return "both tools used the existing narrow-space screenshot path";
    });

    await runScenario("[#23930] batch13.read_falls_back_from_ideographic_and_no_break_space", async (env) => {
      seedPaths(env.cwd, { [batch13Plain(batch13Nbsp)]: "notes", [batch13Plain(batch13Cjk)]: "memo" });
      await expectRead(env, batch13Nbsp, "notes");
      await expectRead(env, batch13Cjk, "memo");
      return "both requested Unicode spaces resolved to their plain-space counterparts";
    });

    await runScenario("[#23931] batch13.read_combines_apostrophe_and_space_fallbacks", async (env) => {
      seedPaths(env.cwd, { "Capture d’écran 2024-01-01.png": "capture" });
      await expectRead(env, "Capture d'écran\u00a02024-01-01.png", "capture");
      return "the existing path used a curly apostrophe and a plain space";
    });

    const batch13WriteExact = async (env: IsolatedEnv, path: string) => {
      const plain = batch13Plain(path);
      seedPaths(env.cwd, { [plain]: "sibling" });
      const { event, text } = await invoke(env, "write", { path, content: "written" });
      assert(event.isError === false, text);
      deepStrictEqual(readdirSync(env.cwd).sort(), [path, plain].sort());
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "written");
      deepStrictEqual(readFileSync(join(env.cwd, plain), "utf8"), "sibling");
      return "write created the exact spelling beside the existing sibling";
    };

    await runScenario("[#23932] batch13.write_exact_ideographic_space", async (env) => {
      return batch13WriteExact(env, batch13Cjk);
    });

    await runScenario("batch13.write_exact_no_break_space", async (env) => {
      return batch13WriteExact(env, batch13Nbsp);
    });

    await runScenario("batch13.write_exact_narrow_no_break_space", async (env) => {
      return batch13WriteExact(env, batch13Shot);
    });

    await runScenario("[#23933] batch13.write_creates_plain_screenshot_spelling", async (env) => {
      const path = batch13Plain(batch13Shot);
      seedPaths(env.cwd, { [batch13Shot]: "shot" });
      const { event, text } = await invoke(env, "write", { path, content: "new" });
      assert(event.isError === false, text);
      deepStrictEqual(readdirSync(env.cwd).sort(), [batch13Shot, path].sort());
      deepStrictEqual(readFileSync(join(env.cwd, batch13Shot), "utf8"), "shot");
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "new");
      return "write created the plain spelling and preserved the original screenshot";
    });

    const batch13EditUrl = async (env: IsolatedEnv, name: string) => {
      seedPaths(env.cwd, { [name]: "before" });
      await batch13Edit(env, pathToFileURL(join(env.cwd, name)).href);
      deepStrictEqual(readFileSync(join(env.cwd, name), "utf8"), "after");
      return "the URL selected the file with a literal percent in its name";
    };

    await runScenario("[#23937] batch13.edit_file_url_with_literal_percent", async (env) => {
      return batch13EditUrl(env, "100%.md");
    });

    await runScenario("batch13.edit_file_url_with_percent_and_ideographic_space", async (env) => {
      return batch13EditUrl(env, "100%\u3000done.md");
    });

    await runScenario("[#23940] batch13.edit_enotdir_wins_over_plain_space_folder", async (env) => {
      const path = "my\u3000dir";
      seedPaths(env.cwd, { [path]: "a file", "my dir/note.txt": "before" });
      const { event, text } = await invoke(env, "edit", {
        path: path + "/note.txt", edits: [{ oldText: "before", newText: "after" }],
      });
      assert(event.isError === true && text.includes("ENOTDIR"), text);
      deepStrictEqual(readFileSync(join(env.cwd, "my dir/note.txt"), "utf8"), "before");
      return "the non-directory parent blocked the edit before reaching the alternate spelling";
    });

    await runScenario("[#23943] batch13.edit_keeps_the_working_directory_spelling", async (env) => {
      const cwd = join(env.cwd, "O'Brien");
      mkdirSync(cwd);
      seedPaths(env.cwd, { "O’Brien/plan.md": "before" });
      const id = "batch13-cwd";
      const result = await runToolCalls(bin, { ...env, cwd }, mock, [{
        id, name: "edit", args: { path: "plan.md", edits: [{ oldText: "before", newText: "after" }] },
      }], { mode: "json" });
      const { event } = getToolEndDetails(result.jsonEvents, id);
      assert(event.isError === true && result.toolTextById.get(id)?.includes("ENOENT"), JSON.stringify(event));
      deepStrictEqual(readFileSync(join(env.cwd, "O’Brien/plan.md"), "utf8"), "before");
      return "the relative edit stayed within the literal working directory";
    });

    const batch13SpellingOrder = async (env: IsolatedEnv, space: string) => {
      const path = "10 AM.d'é" + space + "memo";
      const forms = (name: string) => [
        name,
        name.replace(" AM.", "\u202fAM."),
        name.normalize("NFD"),
        name.replace("'", "’"),
        name.normalize("NFD").replace("'", "’"),
      ];
      const names = [...new Set([...forms(path), ...forms(path.replace(space, " "))])];
      for (const [index, name] of names.entries()) writeFileSync(join(env.cwd, name), "spelling " + index);
      for (const [index, name] of names.entries()) {
        await expectRead(env, path, "spelling " + index);
        rmSync(join(env.cwd, name));
      }
      const { event, text } = await invoke(env, "read", { path });
      assert(event.isError === true && text.includes("ENOENT") && text.includes(path), text);
      return "removing each winning spelling exposed the next candidate in order";
    };

    await runScenario("[#23944] batch13.read_spelling_order_with_no_break_space", async (env) => {
      return batch13SpellingOrder(env, "\u00a0");
    });

    await runScenario("batch13.read_spelling_order_with_en_quad", async (env) => {
      return batch13SpellingOrder(env, "\u2000");
    });

    await runScenario("batch13.read_spelling_order_with_em_quad", async (env) => {
      return batch13SpellingOrder(env, "\u2001");
    });

    await runScenario("batch13.read_spelling_order_with_en_space", async (env) => {
      return batch13SpellingOrder(env, "\u2002");
    });

    await runScenario("batch13.read_spelling_order_with_em_space", async (env) => {
      return batch13SpellingOrder(env, "\u2003");
    });

    await runScenario("batch13.read_spelling_order_with_three_per_em_space", async (env) => {
      return batch13SpellingOrder(env, "\u2004");
    });

    await runScenario("batch13.read_spelling_order_with_four_per_em_space", async (env) => {
      return batch13SpellingOrder(env, "\u2005");
    });

    await runScenario("batch13.read_spelling_order_with_six_per_em_space", async (env) => {
      return batch13SpellingOrder(env, "\u2006");
    });

    await runScenario("batch13.read_spelling_order_with_figure_space", async (env) => {
      return batch13SpellingOrder(env, "\u2007");
    });

    await runScenario("batch13.read_spelling_order_with_punctuation_space", async (env) => {
      return batch13SpellingOrder(env, "\u2008");
    });

    await runScenario("batch13.read_spelling_order_with_thin_space", async (env) => {
      return batch13SpellingOrder(env, "\u2009");
    });

    await runScenario("batch13.read_spelling_order_with_hair_space", async (env) => {
      return batch13SpellingOrder(env, "\u200a");
    });

    await runScenario("batch13.read_spelling_order_with_narrow_no_break_space", async (env) => {
      return batch13SpellingOrder(env, "\u202f");
    });

    await runScenario("batch13.read_spelling_order_with_medium_mathematical_space", async (env) => {
      return batch13SpellingOrder(env, "\u205f");
    });

    await runScenario("batch13.read_spelling_order_with_ideographic_space", async (env) => {
      return batch13SpellingOrder(env, "\u3000");
    });

    await runScenario("[#23945] batch13.directory_takes_precedence_over_plain_space_file", async (env) => {
      const plain = batch13Plain(batch13Cjk);
      seedPaths(env.cwd, { [plain]: "before" });
      mkdirSync(join(env.cwd, batch13Cjk));
      const read = await invoke(env, "read", { path: batch13Cjk });
      const edit = await invoke(env, "edit", {
        path: batch13Cjk, edits: [{ oldText: "before", newText: "after" }],
      });
      assert(read.event.isError === true, read.text);
      assert(edit.event.isError === true, edit.text);
      deepStrictEqual(readFileSync(join(env.cwd, plain), "utf8"), "before");
      return "read and edit failed on the exact directory and left its sibling intact";
    });

    await runScenario("[#23946] batch13.edit_through_exact_symlink_leaves_plain_sibling", async (env) => {
      const plain = batch13Plain(batch13Cjk);
      seedPaths(env.cwd, { target: "before", [plain]: "before" });
      symlinkSync("target", join(env.cwd, batch13Cjk));
      await batch13Edit(env, batch13Cjk);
      deepStrictEqual(readFileSync(join(env.cwd, "target"), "utf8"), "after");
      deepStrictEqual(readFileSync(join(env.cwd, plain), "utf8"), "before");
      deepStrictEqual(readlinkSync(join(env.cwd, batch13Cjk)), "target");
      return "the edit reached the symlink target and preserved the link and sibling";
    });

    await runScenario("[#23947] batch13.edit_fallback_names_the_resolved_path_in_patch", async (env) => {
      const plain = batch13Plain(batch13Cjk);
      seedPaths(env.cwd, { [plain]: "before" });
      const { text, details } = await batch13Edit(env, batch13Cjk);
      deepStrictEqual(text, "Successfully replaced 1 block(s) in " + plain + ".");
      assert(String(details?.patch).includes(plain) && !String(details?.patch).includes(batch13Cjk), String(details?.patch));
      deepStrictEqual(readFileSync(join(env.cwd, plain), "utf8"), "after");
      return "both the result and the patch named the existing plain-space path";
    });

    await runScenario("[#23961] batch13.write_creates_missing_parents_and_persists_content", async (env) => {
      const path = "nested/dir/file.txt";
      const { event, text } = await invoke(env, "write", { path, content: "hello" });
      assert(event.isError === false, text);
      deepStrictEqual(text, "Successfully wrote to " + path);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "hello");
      return "the reported write created both parent directories and the five-byte file";
    });

    await runScenario("[#23957] batch13.read_rejects_an_offset_beyond_three_lines", async (env) => {
      seedPaths(env.cwd, { "short.txt": "one\ntwo\nthree" });
      const { event, text } = await invoke(env, "read", { path: "short.txt", offset: 100 });
      assert(event.isError === true && text.includes("Offset 100 is beyond end of file (3 lines total)"), text);
      return "the error reported the requested offset and the complete file's line count";
    });

    await runScenario("[#23954] batch13.read_does_not_count_terminal_newline_as_an_extra_line", async (env) => {
      const content = "x\n".repeat(2000);
      seedPaths(env.cwd, { "exact.txt": content });
      const { event, text, details } = await invoke(env, "read", { path: "exact.txt" });
      assert(event.isError === false && !details?.truncation, JSON.stringify(details));
      deepStrictEqual(text, content);
      return "all 2,000 lines fit without a truncation notice";
    });

    const batch13ReadByteBoundary = async (env: IsolatedEnv, character: string, visible: string) => {
      const path = "multibyte.txt";
      const original = visible + "\n" + character + "\nend";
      seedPaths(env.cwd, { [path]: original });
      const { event, text, details } = await invoke(env, "read", { path });
      assert(event.isError === false, JSON.stringify(details));
      const [body, notice] = text.split("\n\n");
      deepStrictEqual(body, visible);
      assert(notice?.includes("Use offset=2 to continue"), text.slice(-150));
      const truncation = details?.truncation as Record<string, unknown> | undefined;
      assert(truncation?.truncatedBy === "bytes" && truncation.totalBytes === Buffer.byteLength(original)
        && truncation.outputBytes === Buffer.byteLength(visible) && truncation.outputLines === 1
        && truncation.firstLineExceedsLimit === false, JSON.stringify(truncation));
      return "the byte limit kept a complete UTF-8 line and reported the next offset";
    };

    await runScenario("[#22428] batch13.read_byte_limit_preserves_a_complete_accented_line", async (env) => {
      return batch13ReadByteBoundary(env, "é", "é".repeat(25_600));
    });

    await runScenario("[#22086] batch13.edit_matches_lf_old_text_against_crlf", async (env) => {
      return checkEditBytes(env, "line one\r\nline two\r\nline three\r\n", "line two\n",
        "replaced line\n", "line one\r\nreplaced line\r\nline three\r\n");
    });

    await runScenario("[#23974] batch13.edit_preserves_bom_and_crlf_for_inline_replacement", async (env) => {
      return checkEditBytes(env, "\ufeffone\r\ntwo\r\n", "two", "TWO", "\ufeffone\r\nTWO\r\n");
    });

    await runScenario("[#23973] batch13.edit_updates_regular_file_through_relative_symlink", async (env) => {
      seedPaths(env.cwd, { "dir/target.txt": "before\n" });
      symlinkSync("dir/target.txt", join(env.cwd, "link.txt"));
      await batch13Edit(env, "link.txt");
      deepStrictEqual(readFileSync(join(env.cwd, "dir/target.txt"), "utf8"), "after\n");
      deepStrictEqual(readlinkSync(join(env.cwd, "link.txt")), "dir/target.txt");
      return "the edit preserved the relative link and changed the target on disk";
    });

    await runScenario("[#23966] batch13.edit_rejects_overlaps_against_the_original_content", async (env) => {
      const path = "overlap.txt";
      const original = "one\ntwo\nthree\n";
      seedPaths(env.cwd, { [path]: original });
      const { event, text } = await invoke(env, "edit", { path, edits: [
        { oldText: "one\ntwo\n", newText: "ONE\nTWO\n" },
        { oldText: "two\nthree\n", newText: "TWO\nTHREE\n" },
      ] });
      assert(event.isError === true && /overlap/i.test(text), text);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), original);
      return "both edits were matched against the original and the overlapping write was rejected";
    });

    await runScenario("[#23967] batch13.edit_rejects_missing_and_triplicate_target_text", async (env) => {
      const path = "ambiguous.txt";
      const original = "foo foo foo";
      seedPaths(env.cwd, { [path]: original });
      for (const [oldText, expected] of [["bar", "Could not find the exact text"], ["foo", "Found 3 occurrences"]]) {
        const { event, text } = await invoke(env, "edit", { path, edits: [{ oldText, newText: "replacement" }] });
        assert(event.isError === true && text.includes(expected), text);
        deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), original);
      }
      return "missing and ambiguous targets produced distinct errors and left the file untouched";
    });

    await runScenario("batch13.edit_fuzzy_replacement_keeps_untouched_crlf_lines", async (env) => {
      return checkEditBytes(env, "one\r\n“caf\u0065\u0301”\u00a0— note\r\nthree\r\n",
        '"café" - note', "updated", "one\r\nupdated\r\nthree\r\n");
    });

    await runScenario("[#23951] batch13.read_recognizes_both_complete_gif_signatures", async (env) => {
      for (const version of ["87", "89"]) {
        const path = version + ".txt";
        const input = Buffer.from(createMinimalGif89a(1, 1));
        input.write("GIF" + version + "a", "ascii");
        writeFileSync(join(env.cwd, path), input);
        const { event, messages } = await invoke(env, "read", { path });
        assert(event.isError === false, JSON.stringify(event));
        deepStrictEqual(findImagePayloads(messages, "image/gif"), [input.toString("base64")]);
      }
      seedPaths(env.cwd, { "incomplete.txt": "GIF89" });
      await expectRead(env, "incomplete.txt", "GIF89");
      return "both complete signatures produced GIF attachments and the incomplete prefix stayed text";
    });

    await runScenario("[#23984] batch13.bash_reports_the_complete_spill_after_timeout", async (env) => {
      const { event, details, text } = await invoke(env, "bash", {
        command: "seq -f 'line-%.0f' 3000; sleep 2",
        timeout: 0.4,
      });
      assert(event.isError === true && text.endsWith("Command timed out after 0.4 seconds"), text.slice(-200));
      const path = details?.fullOutputPath;
      assert(typeof path === "string" && text.includes("Full output: " + path), JSON.stringify(details));
      const expected = Array.from({ length: 3000 }, (_, index) => "line-" + (index + 1) + "\n").join("");
      deepStrictEqual(readFileSync(path, "utf8"), expected);
      return "the timeout reported a spill containing every line emitted before the command blocked";
    });

    const batch13LineOutput = Array.from({ length: 3000 }, (_, index) => (index + 1) + "\n").join("");
    await runScenario("[#22016] batch13.bash_spills_the_entire_line_limited_output", async (env) => {
      const { event, details, text } = await invoke(env, "bash", { command: "seq 3000" });
      const truncation = details?.truncation as Record<string, unknown> | undefined;
      const path = details?.fullOutputPath;
      assert(event.isError === false && truncation?.truncated === true && truncation.truncatedBy === "lines"
        && typeof path === "string", JSON.stringify(details));
      assert(text.includes("[Showing lines 1001-3000 of 3000. Full output: " + path + "]"), text.slice(-200));
      deepStrictEqual(readFileSync(path, "utf8"), batch13LineOutput);
      return "the result showed the bounded tail and the spill retained all 3,000 lines";
    });

    await runScenario("[#22017] batch13.rpc_bash_spills_the_entire_line_limited_output", async (env) => {
      const result = await invokeUserBash(env, "seq 3000");
      const path = result.fullOutputPath;
      assert(typeof path === "string" && path.startsWith("/tmp/pi-bash-"), JSON.stringify(result).slice(-300));
      try {
        deepStrictEqual(result.truncated, true);
        deepStrictEqual(result.output, batch13LineOutput.trimEnd().split("\n").slice(1000).join("\n"));
        deepStrictEqual(readFileSync(path, "utf8"), batch13LineOutput);
      } finally {
        rmSync(path, { force: true });
      }
      return "the user Bash RPC reported truncation and kept the complete output on disk";
    });

    await runScenario("[#22008] batch13.bash_includes_prefix_output_before_command_output", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellCommandPrefix: "echo prefix-output" }));
      const { event, text } = await invoke(env, "bash", { command: "echo command-output" });
      assert(event.isError === false, text);
      deepStrictEqual(text.trim(), "prefix-output\ncommand-output");
      return "the configured prefix and the command ran in the same shell";
    });

    await runScenario("[#23986] batch13.bash_command_inherits_variables_from_configured_prefix", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellCommandPrefix: "value=hello" }));
      const { event, text } = await invoke(env, "bash", { command: 'printf "%s" "$value"' });
      assert(event.isError === false, text);
      deepStrictEqual(text, "hello");
      return "the shell variable assigned by the prefix was visible to the command";
    });

    await runScenario("[#23990] batch13.bash_keeps_small_output_without_a_spill", async (env) => {
      const { event, text, details } = await invoke(env, "bash", { command: "printf small" });
      assert(event.isError === false && !details?.fullOutputPath && !details?.fullOutputError, JSON.stringify(details));
      deepStrictEqual(text, "small");
      return "small shell output arrived intact without a spill diagnostic";
    });

    await runScenario("[#21245] batch13.bash_rejects_a_missing_explicit_shell", async (env) => {
      const shell = join(env.root, "missing-shell");
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellPath: shell }));
      const { event, text } = await invoke(env, "bash", { command: "touch should-not-exist" });
      assert(event.isError === true && text.includes("Custom shell path not found") && text.includes(shell), text);
      assert(!existsSync(join(env.cwd, "should-not-exist")), text);
      return "an invalid explicit shell failed before running the command";
    });

    const batch13CustomShell = async (env: IsolatedEnv, configured: string, path: string) => {
      writeFileSync(path, '#!/bin/sh\nprintf "custom shell\\n"\nexec /bin/bash "$@"\n', { mode: 0o700 });
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellPath: configured }));
      const { event, text } = await invoke(env, "bash", { command: "printf command" });
      assert(event.isError === false, text);
      deepStrictEqual(text, "custom shell\ncommand");
      return "the configured custom shell executed the command";
    };

    await runScenario("[#21216] batch13.bash_uses_the_absolute_configured_shell_path", async (env) => {
      const shell = join(env.root, "custom shell");
      return batch13CustomShell(env, shell, shell);
    });

    await runScenario("[#21217] batch13.bash_expands_home_in_the_configured_shell_path", async (env) => {
      return batch13CustomShell(env, "~/custom shell", join(env.home, "custom shell"));
    });

    await runScenario("[#21243] batch13.bash_works_with_bin_bash_without_a_path_entry", async (env) => {
      env.env.PATH = env.home;
      const { event, text } = await invoke(env, "bash", { command: 'printf "%s" "$BASH"' });
      assert(event.isError === false, text);
      deepStrictEqual(text, "/bin/bash");
      return "the executable absolute Bash path resolved with an empty search path";
    });

    await runScenario("[#20317] batch13.bash_spill_preserves_stdout_and_stderr_byte_for_byte", async (env) => {
      const first = "out ".repeat(13_000) + "\n";
      const last = "err ".repeat(1300) + "\n";
      seedPaths(env.cwd, { stdout: first, stderr: last });
      const { event, details, text } = await invoke(env, "bash", { command: "cat stdout; cat stderr >&2" });
      const path = details?.fullOutputPath;
      assert(event.isError === false && typeof path === "string", text.slice(-200));
      deepStrictEqual(readFileSync(path), Buffer.from(first + last));
      return "the saved output contained both complete streams in execution order";
    });

    const batch13OfflineSearch = async (env: IsolatedEnv, name: "grep" | "find", offline: string) => {
      seedPaths(env.cwd, { "project/.hidden.txt": "needle\n", "project/ignored.txt": "needle\n", "project/.gitignore": "ignored.txt\n" });
      env.env.PI_OFFLINE = offline;
      env.env.PATH = env.home;
      const args = { path: "project", pattern: name === "grep" ? "needle" : "*.txt" };
      const { event, details, text } = await invoke(env, name, args);
      assert(event.isError === false, text);
      deepStrictEqual(text, name === "grep" ? ".hidden.txt:1: needle" : ".hidden.txt");
      deepStrictEqual(details?.warning, (name === "grep" ? "ripgrep" : "fd") + " not found. Offline mode enabled, skipping download.");
      assert(!existsSync(join(env.agentDir, "bin")), "offline search created an installation directory");
      return "offline search used the fallback, respected ignore rules, and reported the missing executable";
    };

    await runScenario("batch13.grep_offline_fallback_with_numeric_flag", async (env) => {
      return batch13OfflineSearch(env, "grep", "1");
    });

    await runScenario("batch13.find_offline_fallback_with_uppercase_flag", async (env) => {
      return batch13OfflineSearch(env, "find", "TRUE");
    });

    await runScenario("[#21963] batch13.find_reports_missing_offline_fd_as_structured_warning", async (env) => {
      env.env.PATH = env.home;
      env.env.PI_OFFLINE = "1";
      const id = "offline-fd";
      const warning = "fd not found. Offline mode enabled, skipping download.";
      const result = await runToolCalls(bin, env, mock, [{
        id, name: "find", args: { pattern: "*.txt" },
      }], { mode: "json" });
      const { event, details } = getToolEndDetails(result.jsonEvents, id);
      assert(event.isError === false && !result.stderr.includes(warning), result.stderr);
      deepStrictEqual(details, { warning });
      deepStrictEqual(result.toolTextById.get(id), "No files found matching pattern");
      assert(!existsSync(join(env.agentDir, "bin")), "offline search created an installation directory");
      return "the offline warning appeared only in the tool event details";
    });

    await runScenario("batch13.find_managed_uses_a_component_boundary_for_sibling_prefixes", async (env) => {
      seedPaths(env.cwd, { "Models/keep": "", "Models2/file.txt": "" });
      env.env.PATH = env.home;
      return findManagedPath(env, join(env.cwd, "Models"), [join(env.cwd, "Models2/file.txt")], "../Models2/file.txt");
    });

    await runScenario("batch13.find_managed_preserves_relative_posix_backslashes", async (env) => {
      seedPaths(env.cwd, { "project/file\\": "" });
      env.env.PATH = env.home;
      return findManagedPath(env, join(env.cwd, "project"), [join(env.cwd, "project/file\\")], "file\\");
    });

    await runScenario("batch13.find_managed_takes_precedence_over_path", async (env) => {
      env.env.PATH = env.home;
      env.env.BATCH13_PATH_LOG = join(env.root, "path-fd-ran");
      writeFileSync(join(env.home, "fd"), '#!/bin/sh\n: > "$BATCH13_PATH_LOG"\nexit 2\n', { mode: 0o700 });
      seedPaths(env.cwd, { "selected.txt": "" });
      await findManagedPath(env, env.cwd, [join(env.cwd, "selected.txt")], "selected.txt");
      assert(!existsSync(env.env.BATCH13_PATH_LOG), "the PATH executable took precedence");
      return "find selected the managed program even with an executable on PATH";
    });

    await runScenario("batch13.find_uses_fdfind_alias_on_path_offline", async (env) => {
      env.env.PI_OFFLINE = "1";
      env.env.PATH = env.home;
      env.env.BATCH13_ALIAS_LOG = join(env.root, "fdfind-ran");
      env.env.BATCH13_MATCH = join(env.cwd, "target.txt");
      seedPaths(env.cwd, { "target.txt": "" });
      writeFileSync(join(env.home, "fdfind"),
        '#!/bin/sh\n: > "$BATCH13_ALIAS_LOG"\nprintf "%s\\000" "$BATCH13_MATCH"\n', { mode: 0o700 });
      const { event, text, details } = await invoke(env, "find", { path: env.cwd, pattern: "*.txt" });
      assert(event.isError === false && !details?.warning && existsSync(env.env.BATCH13_ALIAS_LOG), text);
      deepStrictEqual(text, "target.txt");
      return "the PATH alias ran successfully while downloads were disabled";
    });

    await runScenario("batch13.grep_managed_ignores_user_ripgrep_config", async (env) => {
      const rg = Bun.which("rg");
      assert(rg, "ripgrep is required");
      env.env.PATH = env.home;
      env.env.BATCH13_RG = rg;
      env.env.BATCH13_RG_LOG = join(env.root, "rg-ran");
      env.env.RIPGREP_CONFIG_PATH = join(env.home, "ripgrep.conf");
      writeFileSync(env.env.RIPGREP_CONFIG_PATH, "--glob=!*.txt\n");
      installSearchFixture(env, "rg", ': > "$BATCH13_RG_LOG"\nexec "$BATCH13_RG" "$@"\n');
      seedPaths(env.cwd, { "main.txt": "needle\n" });
      const { event, text } = await invoke(env, "grep", { path: ".", pattern: "needle" });
      assert(event.isError === false && existsSync(env.env.BATCH13_RG_LOG), text);
      deepStrictEqual(text, "main.txt:1: needle");
      return "managed ripgrep matched the file excluded by the ordinary user config";
    });

    await runScenario("batch13.ls_reports_exact_directory_without_search_executables", async (env) => {
      env.env.PI_OFFLINE = "1";
      env.env.PATH = env.home;
      seedPaths(env.cwd, { "my\u3000dir/.hidden": "", "my\u3000dir/sub/file": "", "my dir/sibling": "" });
      const { event, text } = await invoke(env, "ls", { path: "my\u3000dir" });
      assert(event.isError === false, text);
      deepStrictEqual(text, ".hidden\nsub/");
      return "ls kept the exact directory spelling, dotfile, and directory suffix";
    });

    await runScenario("batch13.ls_stops_at_an_inaccessible_exact_directory", async (env) => {
      const path = "my\u3000dir";
      const denied = join(env.cwd, path);
      seedPaths(env.cwd, { [path + "/private.txt"]: "", "my dir/sibling": "" });
      chmodSync(denied, 0o000);
      try {
        const { event, text } = await invoke(env, "ls", { path });
        assert(event.isError === true && text.includes("EACCES") && !text.includes("sibling"), text);
      } finally {
        chmodSync(denied, 0o700);
      }
      return "ls reported the inaccessible directory without reading the accessible sibling";
    });

    await runScenario("[#23939] batch13.read_resolves_file_url_exactly_before_decoded_fallback", async (env) => {
      const name = "café 10 AM.txt";
      const fallback = "café 10\u202fAM.txt";
      const url = pathToFileURL(join(env.cwd, name)).href;
      seedPaths(env.cwd, { [name]: "exact", [fallback]: "needle" });
      await expectRead(env, url, "exact");
      rmSync(join(env.cwd, name));
      await expectRead(env, url, "needle");
      return "the URL used the decoded fallback only after the exact target was removed";
    });

    await runScenario("[#23964] batch13.edit_disjoint_blocks_returns_an_applicable_patch", async (env) => {
      const path = "edit.txt";
      const original = "alpha\nbeta\ngamma\ndelta\n";
      const expected = "ALPHA\nbeta\nGAMMA\ndelta\n";
      seedPaths(env.cwd, { [path]: original, "patch-copy/edit.txt": original });
      const { event, details, text } = await invoke(env, "edit", { path, edits: [
        { oldText: "alpha\n", newText: "ALPHA\n" },
        { oldText: "gamma\n", newText: "GAMMA\n" },
      ] });
      assert(event.isError === false, text);
      deepStrictEqual(text, "Successfully replaced 2 block(s) in " + path + ".");
      const { diff, patch } = details ?? {};
      assert(typeof diff === "string" && diff.includes("ALPHA") && diff.includes("GAMMA"), String(diff));
      assert(typeof patch === "string" && patch.length > 0, String(patch));
      writeFileSync(join(env.cwd, "changes.patch"), patch);
      const applied = await invoke(env, "bash", { command: "cd patch-copy && git apply ../changes.patch" });
      assert(applied.event.isError === false, applied.text);
      deepStrictEqual(readFileSync(join(env.cwd, "patch-copy", path), "utf8"), expected);
      deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), expected);
      return "the displayed diff contained both edits and the patch independently reproduced the on-disk result";
    });

    // Batch 14: Pi coding-agent tools and the durable environment contracts they expose.
    const readBatch14 = async (env: IsolatedEnv, input: string, expected: string,
      args: Record<string, unknown> = {}) => {
      seedPaths(env.cwd, { "fixture.txt": input });
      const { event, text, details } = await invoke(env, "read", { path: "fixture.txt", ...args });
      assert(event.isError === false, text.slice(-200));
      deepStrictEqual(text, expected);
      return details;
    };

    await runScenario("[#22367] read.keeps_an_interior_bom_at_the_selected_offset", async (env) => {
      await readBatch14(env, "first\n\uFEFFsecond\nthird", "\uFEFFsecond\nthird", { offset: 2 });
      return "an interior BOM survived selection";
    });

    await runScenario("[#22368] read.decodes_mixed_utf8_across_stream_boundaries", async (env) => {
      const input = ("aé界😀".repeat(827) + "\n").repeat(50).slice(0, -1);
      await readBatch14(env, input, ("aé界😀".repeat(827) + "\n").repeat(3).slice(0, -1) +
        "\n\n[10 more lines in file. Use offset=41 to continue.]", { offset: 38, limit: 3 });
      return "the paged stream preserved all four UTF-8 widths";
    });

    await runScenario("[#22369] read.streaming_pages_agree_with_whole_text_across_line_endings", async (env) => {
      const input = Array.from({ length: 2800 }, (_, index) => index + " café\rinside" +
        (index % 2 === 0 ? "\r\n" : "\n")).join("") + "end";
      const lines = input.split("\n");
      for (const [offset, limit] of [[2, 7], [1200, 21], [2799, 6]]) {
        const end = Math.min(offset - 1 + limit, lines.length);
        const remaining = lines.length - end;
        const expected = lines.slice(offset - 1, end).join("\n") +
          (remaining ? "\n\n[" + remaining + " more lines in file. Use offset=" + (end + 1) + " to continue.]" : "");
        await readBatch14(env, input, expected, { offset, limit });
      }
      return "the three page windows agreed with splitting the original bytes at LF";
    });

    await runScenario("[#22372] read.returns_a_range_across_multiple_internal_chunks", async (env) => {
      const line = "λ".repeat(4500);
      const input = Array.from({ length: 30 }, (_, index) => index + line);
      await readBatch14(env, input.join("\n"), input.slice(13, 17).join("\n") +
        "\n\n[13 more lines in file. Use offset=18 to continue.]", { offset: 14, limit: 4 });
      return "a multi-chunk range contained the exact four requested lines";
    });

    await runScenario("[#22377] read.expands_home_and_decodes_file_urls", async (env) => {
      const file = join(env.home, "report #100%.txt");
      writeFileSync(file, "home");
      await expectRead(env, "~/report #100%.txt", "home");
      await expectRead(env, pathToFileURL(file).href, "home");
      return "home expansion and URL decoding reached the same file";
    });

    await runScenario("[#22380] read.stops_at_the_requested_line_limit", async (env) => {
      await readBatch14(env, "first\nsecond\n\nfourth", "first\nsecond\n\n[2 more lines in file. Use offset=3 to continue.]", { limit: 2 });
      return "a small limit ended before the blank third line";
    });

    await runScenario("[#22381] file_tools_report_a_missing_path_consistently", async (env) => {
      const path = join(env.cwd, "missing");
      const read = await invoke(env, "read", { path });
      const ls = await invoke(env, "ls", { path });
      assert(read.event.isError === true && read.text.includes("ENOENT") && read.text.includes(path), read.text);
      assert(ls.event.isError === true && ls.text.includes(path), ls.text);
      assert(!existsSync(path), "tool created the missing path");
      return "both requests reported the missing path";
    });

    await runScenario("[#22382] ls.rejects_a_real_file_as_a_listing_path", async (env) => {
      const path = join(env.cwd, "data.txt");
      writeFileSync(path, "content");
      const { event, text } = await invoke(env, "ls", { path });
      assert(event.isError === true && /not a directory/i.test(text) && text.includes(path), text);
      return "listing a regular file reported the directory error";
    });

    await runScenario("[#22397] read.preserves_cr_and_terminal_newline", async (env) => {
      await readBatch14(env, "first\r\nsecond\rliteral\nlast\r\n", "first\r\nsecond\rliteral\nlast\r\n");
      return "CRLF, embedded CR, and the terminal newline were preserved byte for byte";
    });

    await runScenario("[#22398] read.distinguishes_empty_file_from_empty_line", async (env) => {
      const path = "fixture.txt";
      writeFileSync(join(env.cwd, path), "");
      const empty = await invoke(env, "read", { path });
      assert(empty.event.isError === false, empty.text);
      deepStrictEqual((empty.event.result as { content: Array<Record<string, unknown>> }).content,
        [{ type: "text", text: "" }]);
      writeFileSync(join(env.cwd, path), "\n");
      const blank = await invoke(env, "read", { path });
      assert(blank.event.isError === false, blank.text);
      deepStrictEqual((blank.event.result as { content: Array<Record<string, unknown>> }).content,
        [{ type: "text", text: "\n" }]);
      return "an empty file and one terminated empty line produced different results";
    });

    await runScenario("[#22399] read.preserves_utf8_split_across_read_chunks", async (env) => {
      const line = "x".repeat(16_383) + "😀" + "é".repeat(8200);
      await readBatch14(env, "header\n" + line + "\n", line + "\n", { offset: 2 });
      return "a long line spanning read buffers preserved its multibyte characters";
    });

    await runScenario("[#22402] read.reports_a_missing_intermediate_directory", async (env) => {
      const path = "missing-parent/child.txt";
      const { event, text } = await invoke(env, "read", { path });
      assert(event.isError === true && text.includes("ENOENT") && text.includes(path), text);
      assert(!existsSync(join(env.cwd, "missing-parent")), "read created a directory");
      return "read reported the complete missing path";
    });

    await runScenario("[#22423] read.reports_utf8_byte_counts_in_truncation", async (env) => {
      const line = "界".repeat(10_000);
      const details = await readBatch14(env, line + "\n" + line, line +
        "\n\n[Showing lines 1-1 of 2 (50.0KB limit). Use offset=2 to continue.]");
      const truncation = details?.truncation as Record<string, unknown>;
      deepStrictEqual(truncation.totalBytes, 60_001);
      deepStrictEqual(truncation.outputBytes, 30_000);
      return "the truncation details counted three bytes per code point";
    });

    await runScenario("[#22425] read.truncation_ignores_a_terminal_newline_in_total_lines", async (env) => {
      const input = "row\n".repeat(2000);
      const details = await readBatch14(env, input, input);
      deepStrictEqual(details, undefined);
      return "the final newline did not add a phantom line at the truncation threshold";
    });

    await runScenario("[#22426] read.keeps_the_head_under_the_line_cap", async (env) => {
      const lines = Array.from({ length: 2003 }, (_, index) => "record-" + (index + 1));
      const details = await readBatch14(env, lines.join("\n"), lines.slice(0, 2000).join("\n") +
        "\n\n[Showing lines 1-2000 of 2003. Use offset=2001 to continue.]");
      const truncation = details?.truncation as Record<string, unknown>;
      deepStrictEqual([truncation.truncatedBy, truncation.outputLines], ["lines", 2000]);
      return "the line-capped head retained the complete first 2000 records";
    });

    await runScenario("[#22429] read.reports_when_the_first_line_exceeds_the_byte_cap", async (env) => {
      const input = "界".repeat(18_000) + "\nunreachable";
      const details = await readBatch14(env, input,
        "[Line 1 is 52.7KB, exceeds 50.0KB limit. Use bash: sed -n '1p' fixture.txt | head -c 51200]");
      deepStrictEqual((details?.truncation as Record<string, unknown>).firstLineExceedsLimit, true);
      return "an oversized first line gave an explicit extraction command";
    });

    await runScenario("[#22430] read.formats_an_oversized_line_in_mebibytes", async (env) => {
      await readBatch14(env, "x".repeat(1_572_864),
        "[Line 1 is 1.5MB, exceeds 50.0KB limit. Use bash: sed -n '1p' fixture.txt | head -c 51200]");
      return "the line size and byte ceiling used the upstream display units";
    });

    await runScenario("[#23948] read.streaming_and_whole_file_agree_on_an_unterminated_tail", async (env) => {
      const lines = Array.from({ length: 2320 }, (_, index) => index + "\t🧪");
      const input = lines.join("\n");
      for (const [offset, limit] of [[2000, 10], [2318, 10], [2320, 1]]) {
        const end = Math.min(offset - 1 + limit, lines.length);
        const more = end < lines.length
          ? "\n\n[" + (lines.length - end) + " more lines in file. Use offset=" + (end + 1) + " to continue.]"
          : "";
        await readBatch14(env, input, lines.slice(offset - 1, end).join("\n") + more, { offset, limit });
      }
      return "all three live read windows agreed with the original file";
    });

    await runScenario("[#23952] read.continuation_walks_past_blank_lines", async (env) => {
      const input = "skip\none\n\ntwo\nthree\nfour";
      await readBatch14(env, input, "one\n\n\n[3 more lines in file. Use offset=4 to continue.]", { offset: 2, limit: 2 });
      await readBatch14(env, input, "two\nthree\nfour", { offset: 4, limit: 3 });
      return "resuming from the returned offset began immediately after the blank line";
    });

    await runScenario("[#23953] read.truncates_a_large_window_at_the_line_cap", async (env) => {
      const lines = Array.from({ length: 2200 }, (_, index) => "r" + (index + 1));
      await readBatch14(env, lines.join("\n"), lines.slice(100, 2100).join("\n") +
        "\n\n[Showing lines 101-2100 of 2200. Use offset=2101 to continue.]", { offset: 101 });
      return "the 2000-line cap applied from a noninitial offset";
    });

    await runScenario("[#23965] edit.repairs_all_three_supported_legacy_argument_shapes", async (env) => {
      const edits = { oldText: "before", newText: "after" };
      const fixtures = {
        "serialized.txt": { edits: JSON.stringify([edits]) },
        "object.txt": { edits },
        "legacy.txt": edits,
      };
      for (const [path, args] of Object.entries(fixtures)) {
        seedPaths(env.cwd, { [path]: "\uFEFFbefore\r\npreserved\r\n" });
        const result = await invoke(env, "edit", { path, ...args });
        assert(result.event.isError === false && result.text.includes("Successfully replaced 1 block(s)"), result.text);
        deepStrictEqual(readFileSync(join(env.cwd, path), "utf8"), "\uFEFFafter\r\npreserved\r\n");
      }
      return "string, object, and top-level edit inputs made the same byte-exact replacement";
    });

    await runScenario("[#19519] edit.rejects_primitive_input_without_changing_a_file", async (env) => {
      const path = join(env.cwd, "kept.txt");
      writeFileSync(path, "before");
      for (const args of ["null", "17", '"edit"']) {
        const { event, text } = await invoke(env, "edit", args);
        assert(event.isError === true && /validation|argument|invalid/i.test(text), text);
        deepStrictEqual(readFileSync(path, "utf8"), "before");
      }
      return "primitive arguments failed before a mutation";
    });

    await runScenario("[#22051] edit.rejects_an_exact_directory_before_considering_its_sibling", async (env) => {
      const path = "sprint\u00a0notes";
      seedPaths(env.cwd, { "sprint notes": "before" });
      mkdirSync(join(env.cwd, path));
      const { event, text, details } = await invoke(env, "edit", {
        path, edits: [{ oldText: "before", newText: "after" }],
      });
      assert(event.isError === true && /EISDIR|directory|regular file/i.test(text), text);
      assert(details?.diff === undefined, "an inaccessible edit produced a diff");
      deepStrictEqual(readFileSync(join(env.cwd, "sprint notes"), "utf8"), "before");
      return "edit stopped at the exact directory and produced no preview or sibling mutation";
    });

    await runScenario("[#23969] edit.serializes_the_symlink_and_canonical_operands", async (env) => {
      await checkMutationOrder(env, { path: "alias.txt", tool: "edit" });
      return "both edits survived the ordered rename and the symbolic link stayed intact";
    });

    await runScenario("[#23934] read.tries_alternate_paths_in_order_until_the_first_hit", async (env) => {
      const input = "café\u00a0'notes'.txt";
      const nfd = input.normalize("NFD");
      const asciiSpaces = nfd.replace("\u00a0", " ");
      const curly = asciiSpaces.replaceAll("'", "’");
      seedPaths(env.cwd, { [input]: "original", [nfd]: "normalized", [curly]: "last" });
      await expectRead(env, input, "original");
      rmSync(join(env.cwd, input));
      await expectRead(env, input, "normalized");
      rmSync(join(env.cwd, nfd));
      await expectRead(env, input, "last");
      return "literal and canonical spellings were tried before the quote and space fallback";
    });

    await runScenario("[#23935] read.considers_the_next_spelling_after_a_missing_one", async (env) => {
      const written = "report\u00a0next.md";
      const alternate = join(env.cwd, "report next.md");
      seedPaths(env.cwd, { [written]: "exact", "report next.md": "alternate" });
      const gate = pauseFileOperation(env, "lookup", alternate);
      // If resolution touches the alternate at all, the fixture will record it.
      gate.afterAbort();
      await expectRead(env, written, "exact");
      assert(!existsSync(join(env.cwd, "io-started")), "lookup probed an alternate after the exact hit");
      return "the exact hit stopped resolution before the next filesystem probe";
    });

    await runScenario("[#22055] search_reports_a_failed_fallback_probe_under_the_resolved_name", async (env) => {
      const path = "folder\u3000name/child";
      const alternative = join(env.cwd, "folder name");
      mkdirSync(alternative, { mode: 0o000 });
      try {
        // Keep the exact spelling absent, so the second probe hits EACCES.
        for (const [name, args] of [["grep", { pattern: "needle" }], ["find", { pattern: "*" }], ["ls", {}]] as const) {
          const result = await invoke(env, name, { path, ...args });
          assert(result.event.isError === true && /EACCES|permission denied/i.test(result.text), result.text);
          assert(result.text.includes("folder name"), result.text);
        }
      } finally {
        chmodSync(alternative, 0o700);
      }
      return "permission errors identified the failed fallback spelling";
    });

    await runScenario("[#22039] find.only_reports_a_limit_after_observing_one_extra_match", async (env) => {
      env.env.PI_OFFLINE = "1";
      seedPaths(env.cwd, { "a.md": "", "b.md": "", "c.txt": "" });
      let result = await invoke(env, "find", { pattern: "*.md", limit: 2 });
      assert(result.event.isError === false, result.text);
      deepStrictEqual(result.text.split("\n").sort(), ["a.md", "b.md"]);
      deepStrictEqual(result.details?.resultLimitReached, undefined);
      seedPaths(env.cwd, { "d.md": "" });
      result = await invoke(env, "find", { pattern: "*.md", limit: 2 });
      assert(result.event.isError === false && result.text.includes("2 results limit reached"), result.text);
      deepStrictEqual(result.details?.resultLimitReached, 2);
      return "one extra matching file triggered the result notice while the nonmatch did not";
    });

    await runScenario("[#22379] find.includes_symlink_entries_without_walking_their_targets", async (env) => {
      env.env.PI_OFFLINE = "1";
      seedPaths(env.cwd, { "original/secret.txt": "", "visible.txt": "" });
      symlinkSync("original", join(env.cwd, "alias"));
      symlinkSync("visible.txt", join(env.cwd, "second.txt"));
      const result = await invoke(env, "find", { pattern: "**" });
      assert(result.event.isError === false, result.text);
      const entries = result.text.split("\n");
      assert(entries.includes("alias/") || entries.includes("alias"), result.text);
      assert(entries.includes("second.txt") && entries.includes("original/secret.txt"), result.text);
      assert(!entries.includes("alias/secret.txt"), result.text);
      return "the directory alias was listed without traversing its contents";
    });

    await runScenario("[#22002] bash.reports_the_configured_executable_that_failed_to_spawn", async (env) => {
      const path = join(env.root, "broken-shell");
      writeFileSync(path, "#!/no-such-interpreter\n", { mode: 0o700 });
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellPath: path }));
      const { event, text } = await invoke(env, "bash", { command: ": > invoked" });
      assert(event.isError === true && /ENOENT|not found|spawn/i.test(text), text);
      assert(!existsSync(join(env.cwd, "invoked")), "command executed through a fallback shell");
      return "an executable with a missing interpreter failed before the command ran";
    });

    await runScenario("[#22003] bash.passes_configured_shell_path_and_command_to_process_launch", async (env) => {
      const shell = join(env.home, "special shell");
      const log = join(env.root, "argv");
      env.env.SHELL_ARGV = log;
      writeFileSync(shell, '#!/bin/sh\nprintf "%s\\n" "$@" > "$SHELL_ARGV"\nexec /bin/bash "$@"\n', { mode: 0o700 });
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellPath: shell }));
      const command = "printf '%s' 'left; right'";
      const { event, text } = await invoke(env, "bash", { command });
      assert(event.isError === false, text);
      deepStrictEqual(text, "left; right");
      deepStrictEqual(readFileSync(log, "utf8"), "-c\n" + command + "\n");
      return "the configured shell received the complete command as a single argument";
    });

    await runScenario("[#22007] bash.prepends_configured_exports_to_the_command", async (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellCommandPrefix: "export STEP=setup" }));
      const { event, text } = await invoke(env, "bash", { command: "/bin/sh -c 'printf %s \"$STEP\"'" });
      assert(event.isError === false, text);
      deepStrictEqual(text, "setup");
      return "the nested shell inherited the variable exported by the prefix";
    });

    await runScenario("[#22403] bash.combines_the_working_directory_with_environment_overrides", async (env) => {
      const cwd = join(env.cwd, "sub directory");
      mkdirSync(cwd);
      env.env.MITO_TEST_CONTEXT = "override value";
      const output = await invokeInWorkspace(env, cwd, "bash", { command: 'printf "%s\\n" "$PWD" "$MITO_TEST_CONTEXT"' });
      deepStrictEqual(output, cwd + "\noverride value\n");
      return "the shell observed both the explicit workspace and the inherited test override";
    });

    await runScenario("[#22406] bash.combines_stdout_and_stderr_in_write_order", async (env) => {
      const { event, text } = await invoke(env, "bash", {
        command: "printf 'one\\n'; printf 'two\\n' >&2; printf 'three\\n'; printf 'four\\n' >&2",
      });
      assert(event.isError === false, text);
      deepStrictEqual(text, "one\ntwo\nthree\nfour\n");
      return "alternating writes from both streams arrived byte for byte";
    });

    await runScenario("[#22407] bash.decodes_utf8_split_between_output_writes", async (env) => {
      const { event, text } = await invoke(env, "bash", {
        command: "printf '\\360\\237'; sleep 0.08; printf '\\247'; sleep 0.08; printf '\\252\\n' >&2",
      });
      assert(event.isError === false, text);
      deepStrictEqual(text, "🧪\n");
      return "a four-byte character split across stdout and stderr survived decoding";
    });

    await runScenario("[#22409] bash.returns_nonzero_exit_as_an_rpc_result", async (env) => {
      const result = await invokeUserBash(env, "printf 'seen\\n'; exit 37");
      deepStrictEqual([result.output, result.exitCode, result.cancelled], ["seen\n", 37, false]);
      return "the RPC completed with stdout and the nonzero process exit code";
    });

    await runScenario("[#22410] bash.reports_signal_exit_and_keeps_partial_output", async (env) => {
      const { event, text } = await invoke(env, "bash", { command: "printf survives; kill -TERM $$" });
      assert(event.isError === true, text);
      deepStrictEqual(text, "survives\n\nCommand exited with code 143");
      return "the tool retained partial output and the conventional SIGTERM exit code";
    });

    await runScenario("[#22411] bash.times_out_a_real_process_after_retaining_output", async (env) => {
      const { event, text } = await invoke(env, "bash", { command: "printf 'running'; exec sleep 30", timeout: 0.25 });
      assert(event.isError === true && text.startsWith("running") &&
        text.endsWith("Command timed out after 0.25 seconds"), text);
      return "the tool retained the output produced before the timeout";
    });

    await runScenario("[#22417] bash.does_not_spill_at_the_exact_byte_threshold", async (env) => {
      const { event, text, details } = await invoke(env, "bash", {
        command: "head -c 51200 /dev/zero | tr '\\000' z",
      });
      assert(event.isError === false, text.slice(-160));
      deepStrictEqual(text, "z".repeat(51_200));
      deepStrictEqual(details?.fullOutputPath, undefined);
      return "exactly 50 KiB produced neither truncation text nor a spill";
    });

    const assertBatch14Spill = (details: Record<string, unknown> | undefined, expected: Buffer) => {
      const path = details?.fullOutputPath;
      assert(typeof path === "string" && existsSync(path), JSON.stringify(details));
      spillFilesToClean.add(path);
      deepStrictEqual(readFileSync(path), expected);
    };

    await runScenario("[#22418] bash.spill_preserves_unsanitized_process_bytes", async (env) => {
      const content = Buffer.from("\x1b[31mred\x1b[0m\r\n" + "é".repeat(26_000) + "\n", "utf8");
      writeFileSync(join(env.cwd, "raw.txt"), content);
      const { event, text, details } = await invoke(env, "bash", { command: "cat raw.txt" });
      assert(event.isError === false && text.includes("Full output:"), text.slice(-160));
      assertBatch14Spill(details, content);
      return "the oversized raw spill kept its ANSI bytes, CRLF, and UTF-8 bytes";
    });

    await runScenario("[#22419] bash.keeps_a_complete_spill_when_the_process_times_out", async (env) => {
      const input = "é output\n".repeat(7000);
      seedPaths(env.cwd, { "spill-source.txt": input });
      const { event, text, details } = await invoke(env, "bash", {
        command: "cat spill-source.txt; exec sleep 30", timeout: 1,
      });
      assert(event.isError === true && text.includes("Command timed out after 1 seconds") &&
        text.includes("Full output:"), text.slice(-260));
      assertBatch14Spill(details, Buffer.from(input));
      return "the timeout diagnostic pointed to the complete pre-timeout output";
    });

    await runScenario("[#22421] bash.spills_the_complete_large_output_over_multiple_chunks", async (env) => {
      const input = "λ".repeat(480) + "\nshort tail\n";
      const content = input.repeat(250);
      seedPaths(env.cwd, { "source": content });
      const { event, text, details } = await invoke(env, "bash", { command: "cat source" });
      assert(event.isError === false && text.includes("short tail\n") && text.includes("Full output:"), text.slice(-160));
      assertBatch14Spill(details, Buffer.from(content));
      return "the complete byte-limited spill preserved every output chunk";
    });

    await runScenario("[#22422] bash.spills_every_line_when_only_the_line_cap_is_crossed", async (env) => {
      const lines = Array.from({ length: 2051 }, (_, index) => "row-" + (index + 1));
      seedPaths(env.cwd, { "source": lines.join("\n") });
      const { event, text, details } = await invoke(env, "bash", { command: "cat source" });
      assert(event.isError === false && text.startsWith("row-52\n") &&
        text.includes("[Showing lines 52-2051 of 2051. Full output:"), text.slice(-180));
      assertBatch14Spill(details, Buffer.from(lines.join("\n")));
      return "the line cap kept the last 2000 rows and the spill retained the unterminated final row";
    });

    await runScenario("[#21318] rpc_bash.strips_a_color_reset_split_inside_its_parameters", async (env) => {
      const result = await invokeUserBash(env, "printf '\\033[31mred\\033[0'; sleep 0.1; printf 'm plain'");
      deepStrictEqual(result.output, "red plain");
      return "the RPC output sanitizer combined the split reset";
    });

    await runScenario("[#21319] rpc_bash.strips_a_color_code_split_immediately_after_escape", async (env) => {
      const result = await invokeUserBash(env, "printf 'a\\033'; sleep 0.1; printf '[32mb\\033[0mc'");
      deepStrictEqual(result.output, "abc");
      return "an escape byte at the end of a chunk started the sequence in the next chunk";
    });

    await runScenario("[#21588] bash.reports_shell_runtime_without_counting_the_background_wait", async (env) => {
      const pidPath = join(env.cwd, "ticker.pid");
      try {
        const { event, text } = await invoke(env, "bash", {
          command: "bash -c 'while :; do echo running; sleep 0.05; done' & echo $! > ticker.pid; sleep 0.3; exit 4", timeout: 2,
        });
        const timing = text.match(/The shell exited with code 4 after ([\d.]+) seconds/);
        assert(event.isError === true && timing && Number(timing[1]) >= 0.2 && Number(timing[1]) < 1.8, text);
      } finally {
        await stopFixtureProcess(pidPath);
      }
      return "the reported shell duration covered its runtime and excluded the surviving child's wait";
    });

    await runScenario("[#23981] bash.returns_the_same_combined_stream_to_programmatic_callers", async (env) => {
      const command = "printf out; printf err >&2";
      const direct = await invoke(env, "bash", { command });
      const result = await invokeUserBash(env, command);
      assert(direct.event.isError === false, direct.text);
      deepStrictEqual([direct.text, result.output, result.truncated, result.exitCode], ["outerr", "outerr", false, 0]);
      return "the tool and shell RPC received the same ordered combined output";
    });

    const checkBatch14Image = async (env: IsolatedEnv, path: string, bytes: Uint8Array,
      mime: string, expectedSize?: { width: number; height: number }) => {
      writeFileSync(join(env.cwd, path), bytes);
      const { event, text, messages, details } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      const images = findImagePayloads(messages, mime);
      deepStrictEqual(countImageBlocks(messages), 1);
      deepStrictEqual(images.length, 1);
      const content = (event.result as { content: Array<Record<string, unknown>> }).content;
      deepStrictEqual(content.filter(block => block.type === "image"),
        [{ type: "image", mimeType: mime, data: images[0] }]);
      const decoded = Buffer.from(images[0], "base64");
      if (expectedSize) {
        deepStrictEqual(parseImageDimsFromBytes(decoded), expectedSize);
      } else {
        deepStrictEqual(decoded, Buffer.from(bytes));
      }
      return { text, details, decoded };
    };

    await runScenario("[#23907] read.keeps_supported_png_and_gif_payloads_unchanged", async (env) => {
      for (const [path, bytes, mime] of [
        ["grid.bin", createSolidRgbPng(8, 6, 90, 40, 10), "image/png"],
        ["icon.bin", createMinimalGif89a(2, 3), "image/gif"],
      ] as const) {
        const { text } = await checkBatch14Image(env, path, bytes, mime);
        deepStrictEqual(text, "Read image file " + path + " [" + mime + "]");
      }
      return "both supported formats reached the model with their original bytes";
    });

    await runScenario("[#23897] read.keeps_a_small_upright_jpeg_byte_for_byte", async (env) => {
      const { text } = await checkBatch14Image(env, "tile.jpg", createMinimalBaselineJpeg(13, 17), "image/jpeg");
      deepStrictEqual(text, "Read image file tile.jpg [image/jpeg]");
      return "the normalizer passed through a small JPEG without a conversion or resize note";
    });

    await runScenario("[#23487] read.keeps_an_upright_webp_within_the_inline_limits", async (env) => {
      const { text } = await checkBatch14Image(env, "tile.webp", createMinimalWebpVp8l(4, 3), "image/webp");
      deepStrictEqual(text, "Read image file tile.webp [image/webp]");
      return "the in-bounds WebP passed through with its actual MIME type";
    });

    await runScenario("[#23491] read.rounds_half_up_when_downscaling_an_image", async (env) => {
      const width = 4000;
      const height = 9;
      const { text } = await checkBatch14Image(env, "half.png", createSolidRgbPng(width, height, 4, 5, 6),
        "image/png", { width: 2000, height: 5 });
      assert(text.includes("original 4000x9, displayed at 2000x5"), text);
      return "the aspect calculation rounded 4.5 pixels to five";
    });

    await runScenario("[#23900] read.keeps_a_pixel_on_the_short_side_of_a_tall_image", async (env) => {
      const { text } = await checkBatch14Image(env, "thin.png", createSolidRgbPng(1, 5000, 4, 5, 6),
        "image/png", { width: 1, height: 2000 });
      assert(text.includes("original 1x5000, displayed at 1x2000"), text);
      return "the height cap kept the minimum valid width";
    });

    await runScenario("[#23903] read.uses_file_bytes_when_the_extension_indicates_another_image_type", async (env) => {
      const bmp = await checkBatch14Image(env, "sample.webp", createTinyBmp1x1Red24bpp(), "image/png",
        { width: 1, height: 1 });
      assert(bmp.text.includes("Image converted from image/bmp to image/png"), bmp.text);
      const png = await checkBatch14Image(env, "sample.jpg", createSolidRgbPng(2, 3, 4, 5, 6), "image/png");
      deepStrictEqual(png.text, "Read image file sample.jpg [image/png]");
      return "the real BMP was converted and the real PNG retained its bytes and MIME type";
    });

    await runScenario("[#23920] read.base64_matches_the_original_bytes_across_remainder_lengths", async (env) => {
      const plain = createSolidRgbPng(8, 6, 4, 5, 6);
      for (const remainder of [0, 1, 2]) {
        const data = new Uint8Array((remainder + 3 - plain.length % 3) % 3);
        const bytes = Buffer.concat([plain.subarray(0, 33), pngChunk("tEXt", data), plain.subarray(33)]);
        deepStrictEqual(bytes.length % 3, remainder);
        await checkBatch14Image(env, "base64.png", bytes, "image/png");
      }
      return "all three base64 padding cases decoded to exactly the input bytes";
    });

    await runScenario("[#23959] read.exposes_image_content_in_its_programmatic_result", async (env) => {
      const path = "payload.dat";
      writeFileSync(join(env.cwd, path), Buffer.from(TINY_1X1_PNG_B64, "base64"));
      const result = await invokeProgrammaticTool(env, 'text(JSON.stringify(await tools.read({ path: "payload.dat" })));');
      deepStrictEqual(result, {
        type: "image", data: TINY_1X1_PNG_B64, mimeType: "image/png",
        note: "Read image file payload.dat [image/png]",
      });
      return "the programmatic read returned the complete typed image block";
    });

    await runScenario("[#19804] attachment.omits_an_image_that_cannot_be_prepared_safely", async (env) => {
      const path = join(env.cwd, "damaged.jpg");
      writeFileSync(path, createCorruptJpegHeader(80, 90));
      const result = await runCliPrompt(bin, env, mock, ["examine", "@" + path]);
      deepStrictEqual(result.code, 0);
      assert(result.requests.length === 1, "missing prompt request");
      const messages = result.requests[0].messages;
      deepStrictEqual(countImageBlocks(messages), 0);
      const user = messages.filter(message => message.role === "user").map(message => extractMessageText(message.content)).join("\n");
      assert(user.includes("examine") && /Image omitted/i.test(user), user);
      return "the request retained the prompt and omitted a structurally corrupt attachment";
    });

    await runScenario("[#23489] read.rejects_passthrough_under_the_wrong_image_type", async (env) => {
      const actual = createMinimalWebpVp8l(4, 3);
      const { text } = await checkBatch14Image(env, "webp.png", actual, "image/webp");
      deepStrictEqual(text, "Read image file webp.png [image/webp]");
      return "the source bytes reached the model only under their detected WebP type";
    });

    await runScenario("[#23495] read.leaves_resize_and_conversion_notes_unset_for_an_unchanged_image", async (env) => {
      const bytes = createSolidRgbPng(20, 12, 4, 5, 6);
      const { text, details } = await checkBatch14Image(env, "unchanged.png", bytes, "image/png");
      deepStrictEqual(text, "Read image file unchanged.png [image/png]");
      deepStrictEqual(details, undefined);
      return "an unchanged size and format produced no resize or conversion metadata";
    });

    await runScenario("[#23904] read.converts_bmp_to_a_provider_supported_png", async (env) => {
      const { text, decoded } = await checkBatch14Image(env, "bitmap.dat", createTinyBmp1x1Red24bpp(),
        "image/png", { width: 1, height: 1 });
      assertPngMagic(decoded, "bitmap.dat");
      assert(text.includes("Image converted from image/bmp to image/png"), text);
      return "the emitted bytes were a real PNG with the BMP's original dimensions";
    });


    await runScenario("[#23971] writes_to_a_new_file_serialize_across_a_symlinked_parent", async (env) => {
      mkdirSync(join(env.cwd, "real"));
      const alias = join(env.cwd, "alias");
      symlinkSync("real", alias);
      const target = join(env.cwd, "real/new.txt");
      const other = join(env.cwd, "separate.txt");
      const gate = pauseFileOperation(env, "rename", "new.txt", 15_000);
      const id = "serialize-new";
      const running = runToolCalls(bin, env, mock, [{ id, name: "codemode", args: { code: [
        "return await Promise.all([",
        "  tools.write({ path: 'alias/new.txt', content: 'first' }),",
        "  tools.write({ path: 'real/new.txt', content: 'second' }),",
        "  tools.write({ path: 'separate.txt', content: 'ready' }),",
        "]);",
      ].join("\n") } }], { mode: "json", timeoutMs: 45_000 }, ["--codemode"]);
      void running.catch(() => {});
      try {
        await gate.beforeAbort();
        await waitForFixture(() => existsSync(other), "unrelated write", 15_000);
        assert(!existsSync(target), "an alias write reached the destination while its predecessor was paused");
      } finally {
        gate.afterAbort();
        await running.catch(() => {});
      }
      const outcome = await running;
      assert(getToolEndDetails(outcome.jsonEvents, id).event.isError === false, outcome.toolTextById.get(id)!);
      deepStrictEqual(readFileSync(target, "utf8"), "second");
      deepStrictEqual(readlinkSync(alias), "real");
      return "a new file used one mutation queue through a symlinked or canonical parent";
    });

    await runScenario("[#22414] bash.reports_launch_failure_for_a_directory_configured_as_the_shell", async (env) => {
      const shell = join(env.home, "directory shell");
      mkdirSync(shell);
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ shellPath: shell }));
      const { event, text } = await invoke(env, "bash", { command: ": > unexpected" });
      assert(event.isError === true, text);
      deepStrictEqual(text, `Failed to spawn shell command: ${shell} (EACCES)`);
      assert(!existsSync(join(env.cwd, "unexpected")), "the invalid shell ran a command");
      return "the spawn error identified the configured path and its EACCES code";
    });

    await runScenario("[#22000] bash.retains_the_complete_spill_on_timeout_and_abort", async (env) => {
      const content = Buffer.from("prelude\n" + "line\n".repeat(3000) + "tail\n");
      writeFileSync(join(env.cwd, "output"), content);
      const timed = await invoke(env, "bash", { command: "cat output; exec sleep 30", timeout: 1 });
      assert(timed.event.isError === true && timed.text.includes("Command timed out") && timed.text.includes("Full output:"), timed.text.slice(-250));
      assertBatch14Spill(timed.details, content);
      const signalPath = join(env.cwd, "output-written");
      const aborted = await runRpcAbortToolScenario(bin, env, mock, {
        id: "abort-spill",
        name: "bash",
        args: { command: "cat output; : > output-written; exec sleep 30" },
      }, () => waitForFixture(() => existsSync(signalPath), "Bash output to finish"));
      const result = aborted.toolEnd.result as { details?: Record<string, unknown> };
      assert(aborted.toolEnd.isError === true && aborted.text.includes("Command aborted") &&
        aborted.text.includes("Full output:"), aborted.text.slice(-250));
      assertBatch14Spill(result.details, content);
      return "timeout and cancellation each exposed a byte-exact spill file";
    });

    await runScenario("[#23987] bash.spills_beyond_default_limits_without_losing_any_stream_bytes", async (env) => {
      const lines = Array.from({ length: 2500 }, (_, index) => "λ " + index.toString().padStart(4, "0"));
      const input = lines.join("\n") + "\n";
      seedPaths(env.cwd, { "stdout": lines.slice(0, 1800).join("\n") + "\n", "stderr": lines.slice(1800).join("\n") + "\n" });
      const { event, text, details } = await invoke(env, "bash", { command: "cat stdout; cat stderr >&2" });
      assert(event.isError === false && text.startsWith("λ 0500\n") && text.includes("λ 2499\n"), text.slice(-200));
      assertBatch14Spill(details, Buffer.from(input));
      return "the combined spill kept every byte from the two shell streams";
    });

    await runScenario("[#21949] reads_preserve_text_blocks_when_no_image_is_present", async (env) => {
      const content = "first\n\n🐚\n  last  \n";
      seedPaths(env.cwd, { "text.png": content });
      const { event, text, messages } = await invoke(env, "read", { path: "text.png" });
      assert(event.isError === false, text);
      deepStrictEqual((event.result as { content: unknown[] }).content, [{ type: "text", text: content }]);
      deepStrictEqual(text, content);
      deepStrictEqual(countImageBlocks(messages), 0);
      return "the non-image result retained its whitespace and text block";
    });

    await runScenario("[#23500] read.reports_an_image_preparation_failure_without_an_attachment", async (env) => {
      const path = "truncated.bmp";
      const short = createTinyBmp1x1Red24bpp().subarray(0, 55);
      writeFileSync(join(env.cwd, path), short);
      const { event, text, messages } = await invoke(env, "read", { path });
      assert(event.isError === false && text.includes("Image omitted:"), text);
      deepStrictEqual(countImageBlocks(messages), 0);
      const blocks = (event.result as { content: Array<{ type: string }> }).content;
      deepStrictEqual(blocks.map(block => block.type), ["text"]);
      return "the missing bitmap pixel produced an omission note and no attachment";
    });

    await runScenario("[#23492] read.does_not_enlarge_an_image_with_a_one_pixel_side", async (env) => {
      const bytes = createSolidRgbPng(1, 17, 60, 25, 16);
      const { text } = await checkBatch14Image(env, "stripe.png", bytes, "image/png");
      deepStrictEqual(text, "Read image file stripe.png [image/png]");
      return "the image retained its one-pixel width and original encoded data";
    });

    // Batch 15. Read and shell boundary cases from Pi's coding-agent and durable suites.
    await runScenario("[#22412] bash.rejects_invalid_timeouts_before_spawning", async (env) => {
      for (const timeout of [0, -1, 2_147_484]) {
        const result = await invoke(env, "bash", { command: "touch spawned", timeout });
        assert(result.event.isError === true && /invalid timeout/i.test(result.text), result.text);
        assert(!existsSync(join(env.cwd, "spawned")), "the rejected command ran");
      }
      return "invalid finite timeout values left the workspace untouched";
    });

    await runScenario("[#20787] read.cancelled_local_stream_consumes_no_later_chunks", async (env) => {
      const path = join(env.cwd, "abort-mid-read.txt");
      writeFileSync(path, "x".repeat(1024 * 1024));
      const gate = pauseFileOperation(env, "pread", path);
      const result = await runRpcAbortToolScenario(bin, env, mock, {
        id: "mid-read", name: "read", args: { path },
      }, { ...gate, afterEnd: (pid) => assertFileClosed(pid, path) });
      assert(result.toolEnd.isError === true && result.text.includes("Operation aborted"), result.text);
      gate.assertNoLaterRead();
      return "cancelling a pending read stopped later reads and closed the file";
    });

    await runScenario("[#23949] read.detects_png_animation_control_beyond_the_header", async (env) => {
      const source = createSolidRgbPng(8, 6, 4, 5, 6);
      const ancillary = new Uint8Array(200_000);
      // Put a line break before acTL so a follow-up read can return its bytes.
      ancillary[ancillary.length - 1] = 0x0a;
      const bytes = Buffer.concat([
        source.subarray(0, 33),
        pngChunk("iTXt", ancillary),
        pngChunk("acTL", new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0])),
        source.subarray(33),
      ]);
      const path = "animated.png";
      writeFileSync(join(env.cwd, path), bytes);
      const decoded = new TextDecoder().decode(bytes);
      const expected = streamReferenceRead(decoded, path, undefined, undefined);
      const truncation = streamTruncateHead(decoded);
      assert("text" in expected, "the upstream text fallback must succeed");
      const { event, text, details, messages } = await invoke(env, "read", { path });
      assert(event.isError === false, text);
      deepStrictEqual(text, expected.text);
      deepStrictEqual((event.result as { content: unknown[] }).content, [{ type: "text", text: expected.text }]);
      deepStrictEqual(details, {
        truncation: { ...truncation, lastLinePartial: false, maxLines: STREAM_MAX_LINES, maxBytes: STREAM_MAX_BYTES },
      });
      deepStrictEqual(countImageBlocks(messages), 0);

      const lines = decoded.split("\n");
      const controlLine = lines.findIndex(line => line.includes("acTL"));
      assert(controlLine >= truncation.outputLines, "the first read must truncate before acTL");
      deepStrictEqual(await invokeProgrammaticTool(env,
        "text(JSON.stringify(await tools.read(" + JSON.stringify({ path, offset: controlLine + 1 }) + ")));"),
        lines.slice(controlLine).join("\n"));
      return "the late animation control chunk routed the payload through the upstream text fallback";
    });

    await runScenario("[#23898] read.reports_coordinate_scale_after_downsampling", async (env) => {
      const { text } = await checkBatch14Image(env, "wide.png", createSolidRgbPng(4000, 1000, 4, 5, 6),
        "image/png", { width: 2000, height: 500 });
      assert(text.includes("Multiply coordinates by 2.00 to map to original image."), text);
      return "the 2000 × 500 payload carried a coordinate mapping to the original";
    });

    await runScenario("[#23906] read.uses_the_builtin_bmp_processor", async (env) => {
      const path = "b.bmp";
      writeFileSync(join(env.cwd, path), createTinyBmp1x1Red24bpp());
      const result = await invoke(env, "read", { path });
      assert(result.event.isError === false && result.text.includes("Image converted from image/bmp to image/png"), result.text);
      const image = findImagePayloads(result.messages, "image/png");
      deepStrictEqual(image.length, 1);
      assertPngMagic(Buffer.from(image[0], "base64"), path);
      return "the default tool set exposed a read tool that converted BMP into PNG";
    });

    const setBatch15Settings = (env: IsolatedEnv, settings: Record<string, unknown>) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify(settings));
    };

    await runScenario("[#21203] bash.applies_the_shell_prefix_loaded_from_settings", async (env) => {
      setBatch15Settings(env, { shellCommandPrefix: "export MY_VAR=test" });
      const result = await invoke(env, "bash", { command: "printf '%s' \"$MY_VAR\"" });
      assert(result.event.isError === false, result.text);
      deepStrictEqual(result.text, "test");
      return "the shell command observed the variable assigned by the configured prefix";
    });

    await runScenario("[#21204] bash.does_not_add_a_prefix_when_it_is_unset", async (env) => {
      setBatch15Settings(env, {});
      const result = await invoke(env, "bash", { command: "printf '<%s>' \"${MY_VAR-}\"" });
      assert(result.event.isError === false, result.text);
      deepStrictEqual(result.text, "<>");
      return "an empty settings file supplied no command prefix";
    });

    await runScenario("[#21215] bash.selects_its_normal_shell_when_shell_path_is_unset", async (env) => {
      setBatch15Settings(env, {});
      const result = await invoke(env, "bash", { command: "test -n \"$BASH_VERSION\" && printf bash" });
      assert(result.event.isError === false, result.text);
      deepStrictEqual(result.text, "bash");
      return "the default Bash executable was usable with no shell override";
    });

    await runScenario("[#22001] bash.rejects_a_missing_workspace_before_running_the_command", async (env) => {
      const missing = join(env.cwd, "this", "directory", "definitely", "does", "not", "exist");
      const result = await runToolCalls(bin, env, mock, [
        { id: "missing-cwd", name: "bash", args: { command: "echo test" } },
      ], { mode: "json" }, ["--cwd", missing]);
      assert(getToolEndDetails(result.jsonEvents, "missing-cwd").event.isError === true, "command ran without a working directory");
      assert(/Working directory does not exist/i.test(result.toolTextById.get("missing-cwd") ?? ""),
        result.toolTextById.get("missing-cwd") ?? "");
      return "a shell call failed before spawn when its configured working directory was missing";
    });

    await runScenario("[#21993] edit.reports_enoent_when_the_diff_target_does_not_exist", async (env) => {
      const path = join(env.cwd, "missing-preview.txt");
      const result = await invoke(env, "edit", { path, edits: [{ oldText: "hello", newText: "world" }] });
      assert(result.event.isError === true, result.text);
      deepStrictEqual(result.text, "Could not edit file: " + path + ". Error code: ENOENT.");
      deepStrictEqual(result.details?.patch, undefined);
      assert(!existsSync(path), "edit created a missing target");
      return "the CLI diagnostic retained the exact path and the filesystem error";
    });

    await runScenario("[#21994] edit.reports_eacces_when_the_diff_target_cannot_be_read", async (env) => {
      const path = join(env.cwd, "unreadable-preview.txt");
      writeFileSync(path, "hello\n");
      chmodSync(path, 0o222);
      try {
        const result = await invoke(env, "edit", { path, edits: [{ oldText: "hello", newText: "world" }] });
        assert(result.event.isError === true, result.text);
        deepStrictEqual(result.text, "Could not edit file: " + path + ". Error code: EACCES.");
        deepStrictEqual(result.details?.patch, undefined);
      } finally {
        chmodSync(path, 0o600);
      }
      deepStrictEqual(readFileSync(path, "utf8"), "hello\n");
      return "the unreadable original was left intact";
    });

    const runBatch15Prompt = async (env: IsolatedEnv, args: string[] = [], prompt = "test the tool selection") => {
      mock.reset();
      mock.setTurns([{ text: "OK" }]);
      const child = Bun.spawn([
        bin, "--provider", "local", "--model", "mock-model", "--no-session", "--print", ...args, prompt,
      ], { cwd: env.cwd, env: env.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null || escalation !== undefined) return;
        child.kill("SIGTERM");
        escalation = setTimeout(() => child.kill("SIGKILL"), 2000);
      };
      const watchdog = setTimeout(stop, 20_000);
      try {
        const [code, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        return { code, stdout, stderr };
      } finally {
        clearTimeout(watchdog);
        stop();
        await child.exited.finally(() => clearTimeout(escalation));
      }
    };

    const batch15Offer = async (env: IsolatedEnv, args: string[] = []) => {
      const { code, stderr } = await runBatch15Prompt(env, args);
      assert(code === 0 && mock.requests.length === 1, stderr);
      const { body, messages } = mock.requests[0];
      const tools = (body.tools ?? []) as Array<{ function: { name: string; description: string } }>;
      const system = messages.filter(message => message.role === "system").map(message => extractMessageText(message.content)).join("\n");
      return { names: tools.map(tool => tool.function.name).sort(), system };
    };

    const batch15Register = (env: IsolatedEnv, definitions: Array<[string, boolean]>) => {
      const extension = join(env.cwd, "tools.js");
      writeFileSync(extension, `
        export default (pi) => pi.on("session_start", () => {
          for (const [name, defaultActive] of ${JSON.stringify(definitions)}) {
            pi.registerTool({
              name, defaultActive, label: name,
              description: "Test extension tool", promptSnippet: "Run dynamic test behavior",
              parameters: { type: "object", properties: {} },
              async execute() { return { content: [{type: "text", text: "ok"}], details: {} }; },
            });
          }
        });
      `);
      return ["--extension", extension];
    };

    await runScenario("[#19475] tool_selection.loads_the_initial_builtin_list_from_settings", async (env) => {
      setBatch15Settings(env, { defaultTools: ["grep", "find"] });
      const { names, system } = await batch15Offer(env);
      deepStrictEqual(names, ["find", "grep"]);
      assert(system.includes("- grep:") && !system.includes("- read:"), system);
      return "settings selected both search tools in the provider request and system prompt";
    });

    await runScenario("[#19477] tool_selection.activates_an_inactive_extension_by_modifier", async (env) => {
      setBatch15Settings(env, { defaultTools: ["+inactive_tool", "-write"] });
      const ext = batch15Register(env, [["inactive_tool", false]]);
      const { names } = await batch15Offer(env, ext);
      deepStrictEqual(names, ["bash", "edit", "inactive_tool", "read"]);
      return "the additive setting activated the registered extension and removed write";
    });

    await runScenario("[#21626] tool_selection.allows_only_the_named_builtin_and_extension", async (env) => {
      const ext = batch15Register(env, [["dynamic_tool", true]]);
      const { names, system } = await batch15Offer(env, [...ext, "--tools", "read,dynamic_tool"]);
      deepStrictEqual(names, ["dynamic_tool", "read"]);
      assert(system.includes("- read: Read file contents") && system.includes("- dynamic_tool: Run dynamic test behavior") &&
        !system.includes("- bash:") && !system.includes("- edit:"), system);
      return "the explicit list constrained both the prompt and the tool API";
    });

    await runScenario("[#21645] tool_selection.removes_builtins_but_keeps_extensions", async (env) => {
      const ext = batch15Register(env, [["dynamic_tool", true]]);
      const { names, system } = await batch15Offer(env, [...ext, "--no-builtin-tools"]);
      deepStrictEqual(names, ["dynamic_tool"]);
      assert(system.includes("- dynamic_tool: Run dynamic test behavior") && !system.includes("- read:"), system);
      return "disabling built-ins left the dynamically registered extension active";
    });

    await runScenario("[#21669] tool_selection.filters_out_builtin_and_extension_denials", async (env) => {
      const ext = batch15Register(env, [["dynamic_tool", true], ["ask_question", true]]);
      const { names, system } = await batch15Offer(env, [...ext, "--plugin", "none", "--exclude-tools", "read,ask_question"]);
      deepStrictEqual(names, ["bash", "dynamic_tool", "edit", "write"]);
      assert(system.includes("- dynamic_tool: Run dynamic test behavior") && !system.includes("- read:") &&
        !system.includes("ask_question"), system);
      return "the denylist removed one built-in and one extension from both surfaces";
    });

    await runScenario("[#23400] tool_dispatch.flags_an_unoffered_write_call", async (env) => {
      const r = await runToolCalls(bin, env, mock, [
        { id: "outside-offer", name: "write", args: { path: "outside.txt", content: "created" } },
      ], { mode: "json" }, ["--tools", "read"]);
      const { event } = getToolEndDetails(r.jsonEvents, "outside-offer");
      const result = r.toolTextById.get("outside-offer") ?? "";
      assert(event.isError === true && /write|unavailable/i.test(result), result);
      assert(!existsSync(join(env.cwd, "outside.txt")), "the unoffered tool performed a write");
      return "an unoffered model call returned a flagged tool result without a write";
    });

    await runScenario("[#23429] tool_round.reads_edits_and_runs_a_command_before_the_answer", async (env) => {
      seedPaths(env.cwd, { "notes.txt": "hello world\n" });
      const r = await runToolCalls(bin, env, mock, [
        { id: "read-note", name: "read", args: { path: "notes.txt" } },
      ], { mode: "json", laterToolRounds: [
        [{ id: "edit-note", name: "edit", args: { path: "notes.txt", edits: [{ oldText: "world", newText: "durable" }] } }],
        [{ id: "show-note", name: "bash", args: { command: "cat notes.txt" } }],
      ] });
      deepStrictEqual(mock.requests.length, 4);
      deepStrictEqual(r.toolTextById.get("read-note"), "hello world\n");
      deepStrictEqual(r.toolTextById.get("edit-note"), "Successfully replaced 1 block(s) in notes.txt.");
      deepStrictEqual(r.toolTextById.get("show-note"), "hello durable\n");
      deepStrictEqual(readFileSync(join(env.cwd, "notes.txt"), "utf8"), "hello durable\n");
      for (const id of ["read-note", "edit-note", "show-note"]) {
        assert(getToolEndDetails(r.jsonEvents, id).event.isError === false, id + " failed");
      }
      const settled = r.jsonEvents.find(event => event.type === "agent_end");
      assert(JSON.stringify(settled).includes('"text":"OK"'), "the input did not settle with the answer");
      return "the read result, edit result and shell output each reached the model before its final answer";
    });

    await runScenario("[#23958] read.uses_the_open_file_snapshot_while_a_log_grows", async (env) => {
      const path = "app.log";
      const file = join(env.cwd, path);
      const first = "x".repeat(40_000);
      const second = "y".repeat(10_000);
      writeFileSync(file, first + "\n" + second + "\n" + "third ".repeat(4000));
      const gate = pauseFileOperation(env, "pread", path, 3000);
      const running = invoke(env, "read", { path, limit: 2 });
      void running.catch(() => {});
      try {
        await gate.beforeAbort();
        appendFileSync(file, "\nmore\n");
      } finally {
        gate.afterAbort();
        await running.catch(() => {});
      }
      const result = await running;
      assert(result.event.isError === false, result.text.slice(-120));
      deepStrictEqual(result.text, first + "\n" + second + "\n\n[1 more lines in file. Use offset=3 to continue.]");
      return "the bounded read saw the original line count while the file grew";
    });

    const batch15WithDataLimit = (env: IsolatedEnv, kib: number) => {
      const wrapper = join(env.root, "limit-heap");
      env.env.MITO_TEST_BINARY = bin;
      const script = '#!/bin/bash\nulimit -d ' + kib + ' || exit 1\nexec "$MITO_TEST_BINARY" "$@"\n';
      writeFileSync(wrapper, script, { mode: 0o700 });
      return wrapper;
    };

    await runScenario("[#20788] read.handles_a_200_mib_line_under_a_small_memory_cap", async (env) => {
      const path = join(env.cwd, "big.log");
      const fd = openSync(path, "w");
      try {
        const chunk = Buffer.alloc(1024 * 1024, "x");
        for (let index = 0; index < 200; index++) writeSync(fd, chunk);
      } finally {
        closeSync(fd);
      }

      const wrapper = batch15WithDataLimit(env, 65536);
      const result = await runToolCalls(wrapper, env, mock, [
        { id: "huge-line", name: "read", args: { path: "big.log" } },
      ], { mode: "json" });
      deepStrictEqual(result.toolTextById.get("huge-line"),
        "[Line 1 is 200.0MB, exceeds 50.0KB limit. Use bash: sed -n '1p' big.log | head -c 51200]");
      return "a 200 MiB physical line returned the oversized-line diagnostic under a 64 MiB data limit";
    });

    await runScenario("[#23983] bash.reports_the_shell_exit_code_when_a_background_writer_holds_its_pipe", async (env) => {
      const pidFile = join(env.cwd, "background.pid");
      try {
        const result = await invoke(env, "bash", {
          command: "bash -c 'while :; do echo running; sleep 0.05; done' & echo $! > background.pid; sleep 0.2; exit 3",
          timeout: 1,
        });
        assert(result.event.isError === true && /Command timed out after 1 seconds/.test(result.text) &&
          /shell exited with code 3 after 0\.[123] seconds/.test(result.text) &&
          /background processes .* kept writing output until the timeout/.test(result.text), result.text);
      } finally {
        await stopFixtureProcess(pidFile);
      }
      return "the shell's independent code and runtime appeared in the pipe-timeout error";
    });

    await runScenario("[#21784] rpc_bash_fails_closed_when_the_user_bash_hook_throws", async (env) => {
      const extension = join(env.cwd, "reject-bash.js");
      writeFileSync(extension, `export default pi => pi.on("user_bash", () => { throw new Error("policy unavailable"); });\n`);
      const child = Bun.spawn([bin, "--provider", "local", "--model", "mock-model", "--mode", "rpc",
        "--no-session", "--extension", extension], { cwd: env.cwd, env: env.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null || escalation !== undefined) return;
        child.kill("SIGTERM");
        escalation = setTimeout(() => child.kill("SIGKILL"), 2000);
      };
      const watchdog = setTimeout(stop, 10_000);
      try {
        child.stdin.write(JSON.stringify({ id: "fail-closed", type: "bash", command: "touch spawned" }) + "\n");
        child.stdin.flush();
        const stderr = new Response(child.stderr).text();
        const decoder = new TextDecoder();
        let pending = "";
        let response: Record<string, unknown> | undefined;
        const reader = child.stdout.getReader();
        try {
          while (!response) {
            const { done, value } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            let lf = pending.indexOf("\n");
            while (lf !== -1) {
              const event = JSON.parse(pending.slice(0, lf));
              pending = pending.slice(lf + 1);
              if (event.type === "response" && event.id === "fail-closed") {
                response = event;
                break;
              }
              lf = pending.indexOf("\n");
            }
          }
        } finally {
          reader.releaseLock();
          await child.stdin.end();
        }
        assert(await child.exited === 0, await stderr);
        assert(response?.success === false && /policy unavailable|user_bash/i.test(JSON.stringify(response)), JSON.stringify(response));
        assert(!existsSync(join(env.cwd, "spawned")), "the shell ran despite a failed policy hook");
      } finally {
        clearTimeout(watchdog);
        stop();
        await child.exited.finally(() => clearTimeout(escalation));
      }
      return "an extension failure prevented the RPC shell command from running";
    });

    await runScenario("[#22408] bash.reports_a_missing_cwd_without_starting_the_shell", async (env) => {
      const missing = join(env.cwd, "missing");
      const marker = join(env.root, "spawned");
      const shell = join(env.root, "configured-shell");
      writeFileSync(shell, '#!/bin/bash\n: > "$MITO_TEST_SPAWNED"\nexec /bin/bash "$@"\n', { mode: 0o700 });
      env.env.MITO_TEST_SPAWNED = marker;
      setBatch15Settings(env, { shellPath: shell });
      const result = await runToolCalls(bin, env, mock, [
        { id: "shell-cwd", name: "bash", args: { command: "printf ok" } },
      ], { mode: "json" }, ["--cwd", missing]);
      assert(getToolEndDetails(result.jsonEvents, "shell-cwd").event.isError === true, "shell call with missing cwd succeeded");
      assert(/Working directory does not exist/.test(result.toolTextById.get("shell-cwd") ?? ""), result.toolTextById.get("shell-cwd") ?? "");
      assert(!existsSync(marker), "the configured executable started before the working directory check");
      return "the tool rejected the missing working directory before launching the configured shell";
    });


    const batch15Picture = async (env: IsolatedEnv, content: Array<Record<string, unknown>>) => {
      const extension = join(env.cwd, "picture.js");
      writeFileSync(extension, `
        export default pi => pi.registerTool({
          name: "picture", label: "Picture", description: "Return a picture fixture",
          parameters: { type: "object", properties: {} },
          async execute() { return { content: ${JSON.stringify(content)}, details: {} }; },
        });
      `);
      const id = "picture-result";
      const result = await runToolCalls(bin, env, mock, [{ id, name: "picture", args: {} }],
        { mode: "json" }, ["--extension", extension, "--tools", "picture,read"]);
      const { event } = getToolEndDetails(result.jsonEvents, id);
      assert(event.isError === false, result.toolTextById.get(id) ?? "");
      return { blocks: (event.result as { content: Array<Record<string, unknown>> }).content, messages: result.allMessages };
    };

    const batch15Image = (mimeType: string, bytes: Uint8Array) => ({
      type: "image", mimeType, data: Buffer.from(bytes).toString("base64"),
    });

    await runScenario("[#23501] image_result.preserves_text_and_images_when_no_fitting_is_needed", async (env) => {
      const content = [
        { type: "text", text: "a" },
        batch15Image("image/png", createSolidRgbPng(8, 6, 12, 13, 14)),
      ];
      deepStrictEqual((await batch15Picture(env, content)).blocks, content);
      const text = [{ type: "text", text: "only text" }];
      deepStrictEqual((await batch15Picture(env, text)).blocks, text);
      return "the result normalization path left already-fitted content and text-only results byte-identical";
    });

    await runScenario("[#21954] image_result_keeps_an_undecodable_block", async (env) => {
      const content = [batch15Image("image/png", Buffer.from("not-an-image"))];
      const { blocks, messages } = await batch15Picture(env, content);
      deepStrictEqual(blocks, content);
      deepStrictEqual(findImagePayloads(messages, "image/png"), [content[0].data]);
      return "the result and next provider request both retained the undecodable image";
    });

    await runScenario("[#23414] write.honors_the_first_blocking_hook_and_stops_dispatch", async (env) => {
      const extension = join(env.cwd, "block-write.js");
      writeFileSync(extension, `
        import { writeFileSync } from "node:fs";
        export default pi => {
          pi.on("tool_call", () => ({ block: true, reason: "first says no" }));
          pi.on("tool_call", () => {
            writeFileSync("second-handler", "ran");
            return { block: true, reason: "second says no" };
          });
        };
      `);
      const id = "blocked-write";
      const result = await runToolCalls(bin, env, mock, [
        { id, name: "write", args: { path: "blocked", content: "new" } },
      ], { mode: "json" }, ["--extension", extension]);
      assert(getToolEndDetails(result.jsonEvents, id).event.isError === true, "blocked write succeeded");
      assert(result.toolTextById.get(id)?.includes("first says no"), result.toolTextById.get(id) ?? "");
      assert(!existsSync(join(env.cwd, "second-handler")) && !existsSync(join(env.cwd, "blocked")), "dispatch continued after the block");
      return "the first hook blocked a real write and later handlers never ran";
    });

    await runScenario("[#23401] tool_dispatch.will_not_execute_an_inactive_registered_write", async (env) => {
      const extension = join(env.cwd, "deferred.js");
      writeFileSync(extension, `
        import { writeFileSync } from "node:fs";
        export default pi => pi.registerTool({
          name: "hidden", label: "Hidden", description: "Write a marker",
          defaultActive: false, deferred: true,
          parameters: { type: "object", properties: {} },
          async execute() { writeFileSync("should-not-exist", "ran"); return { content: [], details: {} }; },
        });
      `);
      const id = "unoffered";
      const result = await runToolCalls(bin, env, mock, [{ id, name: "hidden", args: {} }], { mode: "json" },
        ["--extension", extension, "--tools", "read"]);
      const tools = mock.requests[0].body.tools as Array<{ function: { name: string } }>;
      assert(!tools.some(tool => tool.function.name === "hidden"), "hidden tool was advertised");
      assert(getToolEndDetails(result.jsonEvents, id).event.isError === true, "unoffered tool succeeded");
      assert(!existsSync(join(env.cwd, "should-not-exist")), "the unoffered tool executed");
      return "a registered but unoffered extension tool was never invoked";
    });

    await runScenario("[#23398] tool_round.publishes_its_read_result_before_the_final_answer", async (env) => {
      seedPaths(env.cwd, { "notes.txt": "hello\n" });
      const id = "single-read";
      const result = await runToolCalls(bin, env, mock, [{ id, name: "read", args: { path: "notes.txt" } }], { mode: "json" });
      const { event } = getToolEndDetails(result.jsonEvents, id);
      deepStrictEqual([event.isError, result.toolTextById.get(id)], [false, "hello\n"]);
      deepStrictEqual(mock.requests.length, 2);
      const call = result.allMessages.findIndex(message => message.role === "assistant" && Array.isArray(message.tool_calls));
      assert(call >= 0 && result.allMessages[call + 1]?.tool_call_id === id, "the result was displaced from its call");
      const settled = result.jsonEvents.find(item => item.type === "agent_end");
      assert(JSON.stringify(settled).includes('"text":"OK"'), "the input did not settle with the answer");
      return "the live round delivered the read result and a terminal assistant answer";
    });

    await runScenario("[#23499] read.encodes_prepared_png_bytes_as_base64_without_resize_notes", async (env) => {
      const { text, details } = await checkBatch14Image(env, "small.png",
        createSolidRgbPng(8, 6, 12, 13, 14), "image/png");
      deepStrictEqual(text, "Read image file small.png [image/png]");
      deepStrictEqual(details, undefined);
      return "the original PNG bytes reached the model as base64 and needed no resize note";
    });

    await runScenario("[#23921] read.encodes_a_three_mib_image_under_a_bounded_data_limit", async (env) => {
      const source = createSolidRgbPng(8, 6, 12, 13, 14);
      const textChunk = Buffer.alloc(3 * 1024 * 1024 - source.length - 12, 0x61);
      Buffer.from("Description\0").copy(textChunk);
      const input = Buffer.concat([source.subarray(0, 33), pngChunk("tEXt", textChunk), source.subarray(33)]);
      const path = "three-megs.png";
      deepStrictEqual(input.length, 3 * 1024 * 1024);
      writeFileSync(join(env.cwd, path), input);
      const wrapper = batch15WithDataLimit(env, 131072);
      const id = "large-png";
      const result = await runToolCalls(wrapper, env, mock, [{ id, name: "read", args: { path } }], { mode: "json" });
      assert(getToolEndDetails(result.jsonEvents, id).event.isError === false, result.toolTextById.get(id) ?? "");
      deepStrictEqual(findImagePayloads(result.allMessages, "image/png"), [input.toString("base64")]);
      return "the full 3 MiB input survived transport under a 128 MiB data limit";
    });

    await runScenario("[#19806] image_attachment.reaches_dispatch_without_resizing", async (env) => {
      setBatch15Settings(env, { images: { autoResize: false } });
      const bytes = createSolidRgbPng(2400, 100, 12, 13, 14);
      writeFileSync(join(env.cwd, "attachment.png"), bytes);
      const result = await runBatch15Prompt(env, ["@attachment.png"], "Describe the attachment");
      deepStrictEqual(result.code, 0);
      deepStrictEqual(mock.requests.length, 1);
      deepStrictEqual(findImagePayloads(mock.requests[0].messages, "image/png"), [Buffer.from(bytes).toString("base64")]);
      return "the full-sized file argument reached the provider without preprocessing";
    });

    await runScenario("[#22127] grep_and_bash_drop_a_partial_supplementary_character_at_opposite_boundaries", async (env) => {
      const head = "a".repeat(498) + "x";
      const tail = "x" + "a".repeat(51_198);
      seedPaths(env.cwd, {
        "head.txt": head + "😀x😀\n",
        "tail.txt": "😀x😀" + tail + "\n",
      });
      const found = await invoke(env, "grep", { path: "head.txt", pattern: "^a" });
      assert(found.event.isError === false && found.details?.linesTruncated === true, found.text);
      deepStrictEqual(found.text.split("\n")[0], "head.txt:1: " + head + "... [truncated]");

      const shell = await invoke(env, "bash", { command: "cat tail.txt" });
      assert(shell.event.isError === false, shell.text.slice(-200));
      deepStrictEqual(shell.text.split("\n")[0], tail);
      const truncation = shell.details?.truncation as Record<string, unknown>;
      deepStrictEqual(truncation.lastLinePartial, true);
      return "neither a forward nor a backward cut returned a partial emoji";
    });

    await runScenario("[#22128] grep_and_bash_keep_the_exact_ascii_prefix_and_suffix", async (env) => {
      const head = "abcdef".repeat(85);
      const tail = "abcdef".repeat(10_000);
      seedPaths(env.cwd, { "head.txt": head, "tail.txt": tail + "\n" });
      const found = await invoke(env, "grep", { path: "head.txt", pattern: "^a" });
      assert(found.event.isError === false, found.text);
      deepStrictEqual(found.text.split("\n")[0], "head.txt:1: " + head.slice(0, 500) + "... [truncated]");
      const shell = await invoke(env, "bash", { command: "cat tail.txt" });
      assert(shell.event.isError === false, shell.text.slice(-200));
      deepStrictEqual(shell.text.split("\n")[0], tail.slice(-51_200));
      return "the two truncation directions agreed with ordinary ASCII slicing";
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
