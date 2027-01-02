#!/usr/bin/env bun
/**
 * Real-PTY black-box E2E verification suite for `pkg/mito_tui/` driving the
 * REAL compiled `mito` binary inside a real Linux PTY (`pty.openpty()` +
 * `termios` + `TIOCSWINSZ` / `SIGWINCH`) paired with a loopback OpenAI-compatible
 * SSE server.
 *
 * Usage:
 *   bun scripts/e2e-mito-tui.ts --bin /path/to/mito [--verbose] [--filter substr]
 *   MITO_BIN=/path/to/mito bun scripts/e2e-mito-tui.ts
 *
 * Safety:
 *   - Requires a compiled binary from `--bin <path>` or `MITO_BIN`.
 *   - Uses fresh isolated temp `HOME`, `PI_CODING_AGENT_DIR`, and workspace `cwd`.
 *   - Never touches the developer's home agent config directory.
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
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ScenarioResult {
  name: string;
  status: "passed" | "failed";
  ms: number;
  detail: string;
}

interface CapturedRequest {
  body: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  model: string;
  userText: string;
}

interface MockTurn {
  chunks?: string[];
  text?: string;
  chunkDelayMs?: number;
  beforeChunk?: (index: number) => Promise<void>;
  onChunkSent?: (index: number, chunk: string) => void;
  holdOpen?: boolean;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  finishReason?: string;
  aborted?: () => void;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function parseArgs(argv: string[]): { bin: string; verbose: boolean; filter: string } {
  let bin = process.env.MITO_BIN ?? "";
  let verbose = false;
  let filter = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin") {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith("--")) {
        console.error("Missing path after --bin");
        console.error("Usage: bun scripts/e2e-mito-tui.ts --bin /path/to/mito [--verbose] [--filter substr]");
        process.exit(2);
      }
      bin = argv[++i];
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--filter") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        console.error("Missing pattern after --filter");
        console.error("Usage: bun scripts/e2e-mito-tui.ts --bin /path/to/mito [--verbose] [--filter substr]");
        process.exit(2);
      }
      filter = argv[++i];
    } else {
      console.error(`Unknown argument: ${arg}`);
      console.error("Usage: bun scripts/e2e-mito-tui.ts --bin /path/to/mito [--verbose] [--filter substr]");
      process.exit(2);
    }
  }
  if (!bin) {
    console.error("Set MITO_BIN or pass --bin <path>.");
    console.error("Usage: bun scripts/e2e-mito-tui.ts --bin /path/to/mito [--verbose] [--filter substr]");
    process.exit(2);
  }
  const resolved = resolve(bin);
  if (!existsSync(resolved)) {
    console.error(`mito binary not found: ${resolved}`);
    process.exit(2);
  }
  return { bin: resolved, verbose, filter };
}

// ---------------------------------------------------------------------------
// Unicode Display Width Helper (matches terminal wcwidth semantics for CJK/emoji)
// ---------------------------------------------------------------------------

function charDisplayWidth(cp: number): number {
  if (cp < 32 || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x0483 && cp <= 0x0489) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    cp === 0x2614 ||
    cp === 0x2615 ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    cp === 0x26aa ||
    cp === 0x26ab ||
    cp === 0x26bd ||
    cp === 0x26be ||
    cp === 0x26c4 ||
    cp === 0x26c5 ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    cp === 0x26f2 ||
    cp === 0x26f3 ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    cp === 0x270a ||
    cp === 0x270b ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    cp === 0x2b1b ||
    cp === 0x2b1c ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemeWidth(cluster: string): number {
  if (/\uFE0F|\u20E3/u.test(cluster)) return 2;
  return Math.max(0, ...Array.from(cluster, (ch) => charDisplayWidth(ch.codePointAt(0)!)));
}

function strDisplayWidth(s: string): number {
  let w = 0;
  for (const { segment } of graphemes.segment(s)) w += graphemeWidth(segment);
  return w;
}

// ---------------------------------------------------------------------------
// Minimal Accurate VT100/xterm/DEC-2026 ANSI Screen Emulator
// ---------------------------------------------------------------------------

interface VtCell {
  ch: string;
  width: number; // 0 = continuation, 1 = narrow, 2 = wide
  bold: boolean;
  italic?: boolean;
  fg?: string;
  underline?: boolean;
  strike?: boolean;
  reverse?: boolean;
  link?: string;
  bg: string;
}

class VirtualTerminal {
  cols: number;
  rows: number;
  cx = 0;
  cy = 0;
  savedCx = 0;
  savedCy = 0;
  grid: VtCell[][];
  altScreen = false;
  bracketedPaste = false;
  cursorVisible = true;
  kittyKeyboardDepth = 0;
  malformedSequences = 0;
  syncFrames = 0;
  postResizeFrames = 0;
  postResizeBytes = 0;
  enteredAltCount = 0;
  leftAltCount = 0;
  rawLog = "";
  lastOutputAt = 0;
  overflowedCols = false;
  overflowCount = 0;
  private curBold = false;
  private curItalic = false;
  private curFg = "";
  private curUnderline = false;
  private curStrike = false;
  private curReverse = false;
  private curLink = "";
  private oscBuf = "";
  private curBg = "";
  private state: "ground" | "esc" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc" | "charset" = "ground";
  private csiBuf = "";
  private lastGlyph?: { x: number; y: number };
  private decoder = new TextDecoder("utf-8", { fatal: false });

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.grid = this.makeGrid(cols, rows);
  }

  private makeGrid(cols: number, rows: number): VtCell[][] {
    return Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ({ ch: " ", width: 1, bold: false, bg: "" })),
    );
  }

  resize(cols: number, rows: number): void {
    // Clear the grid completely so only a genuine post-SIGWINCH repaint from
    // the app can repopulate visible content.
    this.cols = cols;
    this.rows = rows;
    this.grid = this.makeGrid(cols, rows);
    this.cx = 0;
    this.cy = 0;
    this.savedCx = 0;
    this.savedCy = 0;
    this.lastGlyph = undefined;
    this.postResizeFrames = 0;
    this.postResizeBytes = 0;
  }

  feedBytes(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.lastOutputAt = performance.now();
    this.postResizeBytes += bytes.length;
    const text = this.decoder.decode(bytes, { stream: true });
    this.rawLog += text;
    if (this.rawLog.length > 512_000) {
      this.rawLog = this.rawLog.slice(this.rawLog.length - 256_000);
    }
    for (const ch of text) {
      this.processChar(ch);
    }
  }

  private putPrintable(ch: string): void {
    const cp = ch.codePointAt(0) ?? 0;
    const last = this.lastGlyph;
    if (last && cp >= 0x80) {
      const cell = this.grid[last.y][last.x];
      const joined = cell.ch + ch;
      const first = graphemes.segment(joined)[Symbol.iterator]().next().value;
      if (first?.segment === joined) {
        const width = graphemeWidth(joined);
        if (last.x + width > this.cols) {
          this.overflowCount++;
          this.overflowedCols = true;
          return;
        }
        if (width > cell.width) {
          const row = this.grid[last.y];
          if (row[last.x + 1].width === 2 && last.x + 2 < this.cols) {
            row[last.x + 2] = { ch: " ", width: 1, bold: false, bg: "" };
          }
          row[last.x + 1] = { ...cell, ch: "", width: 0 };
          this.cx += width - cell.width;
        }
        cell.ch = joined;
        cell.width = width;
        return;
      }
    }
    const w = charDisplayWidth(cp);
    if (w === 0) return;
    if (this.cx >= this.cols) {
      this.overflowCount++;
      this.overflowedCols = true;
      this.cx = 0;
      this.cy = Math.min(this.rows - 1, this.cy + 1);
    }
    if (w === 2 && this.cx + 1 >= this.cols) {
      this.overflowCount++;
      this.overflowedCols = true;
      this.grid[this.cy][this.cx] = { ch: " ", width: 1, bold: this.curBold, bg: this.curBg };
      this.cx = 0;
      this.cy = Math.min(this.rows - 1, this.cy + 1);
    }
    if (this.cy >= 0 && this.cy < this.rows && this.cx >= 0 && this.cx < this.cols) {
      const prev = this.grid[this.cy][this.cx];
      if (prev.width === 0 && this.cx > 0) {
        this.grid[this.cy][this.cx - 1] = { ch: " ", width: 1, bold: false, bg: "" };
      } else if (prev.width === 2 && this.cx + 1 < this.cols) {
        this.grid[this.cy][this.cx + 1] = { ch: " ", width: 1, bold: false, bg: "" };
      }
      this.grid[this.cy][this.cx] = {
        ch, width: w, bold: this.curBold, bg: this.curBg,
        italic: this.curItalic, fg: this.curFg, underline: this.curUnderline, strike: this.curStrike, reverse: this.curReverse, link: this.curLink,
      };
      this.lastGlyph = { x: this.cx, y: this.cy };
      if (w === 2 && this.cx + 1 < this.cols) {
        const nextCell = this.grid[this.cy][this.cx + 1];
        if (nextCell.width === 2 && this.cx + 2 < this.cols) {
          this.grid[this.cy][this.cx + 2] = { ch: " ", width: 1, bold: false, bg: "" };
        }
        this.grid[this.cy][this.cx + 1] = { ch: "", width: 0, bold: this.curBold, bg: this.curBg };
      }
    }
    this.cx += w;
    if (this.cx > this.cols) {
      this.overflowCount++;
      this.overflowedCols = true;
      this.cx = this.cols;
    }
  }

  private clearRowRange(y: number, x0: number, x1: number): void {
    if (y < 0 || y >= this.rows) return;
    const s = Math.max(0, x0);
    const e = Math.min(this.cols, x1);
    for (let x = s; x < e; x++) {
      this.grid[y][x] = { ch: " ", width: 1, bold: false, bg: this.curBg };
    }
  }

  private scrollUp(n: number): void {
    for (let i = 0; i < n; i++) {
      this.grid.shift();
      this.grid.push(Array.from({ length: this.cols }, () => ({ ch: " ", width: 1, bold: false, bg: "" })));
    }
  }

  private processChar(ch: string): void {
    const code = ch.charCodeAt(0);
    if (this.state === "ground") {
      if (code < 0x20 || code === 0x7f) this.lastGlyph = undefined;
      if (code === 0x1b) {
        this.state = "esc";
      } else if (code === 0x0d) {
        this.cx = 0;
      } else if (code === 0x0a || code === 0x0b || code === 0x0c) {
        if (this.cy >= this.rows - 1) {
          this.scrollUp(1);
        } else {
          this.cy++;
        }
      } else if (code === 0x08) {
        this.cx = Math.max(0, this.cx - 1);
      } else if (code === 0x09) {
        this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
      } else if (code >= 0x20 && code !== 0x7f) {
        this.putPrintable(ch);
      }
      return;
    }
    if (this.state === "esc") {
      if (ch === "[") {
        this.csiBuf = "";
        this.state = "csi";
      } else if (ch === "]") {
        this.oscBuf = "";
        this.state = "osc";
      } else if (ch === "P" || ch === "_" || ch === "^" || ch === "X") {
        this.state = "dcs";
      } else if (ch === "(" || ch === ")" || ch === "*" || ch === "+") {
        this.state = "charset";
      } else if (ch === "7") {
        this.savedCx = this.cx;
        this.savedCy = this.cy;
        this.state = "ground";
      } else if (ch === "8") {
        this.cx = this.savedCx;
        this.cy = this.savedCy;
        this.state = "ground";
      } else if (ch === "c") {
        this.grid = this.makeGrid(this.cols, this.rows);
        this.cx = 0;
        this.cy = 0;
        this.state = "ground";
      } else {
        this.state = "ground";
      }
      return;
    }
    if (this.state === "charset") {
      this.state = "ground";
      return;
    }
    if (this.state === "osc") {
      if (code === 0x07) this.finishOsc();
      else if (code === 0x1b) this.state = "osc_esc";
      else this.oscBuf += ch;
      return;
    }
    if (this.state === "osc_esc") {
      if (ch === "\\") this.finishOsc();
      else {
        this.malformedSequences++;
        this.state = "osc";
      }
      return;
    }
    if (this.state === "dcs") {
      if (code === 0x1b) this.state = "dcs_esc";
      return;
    }
    if (this.state === "dcs_esc") {
      if (ch !== "\\") this.malformedSequences++;
      this.state = ch === "\\" ? "ground" : "dcs";
      return;
    }
    if (this.state === "csi") {
      if (code >= 0x40 && code <= 0x7e) {
        this.dispatchCsi(this.csiBuf, ch);
        this.csiBuf = "";
        this.state = "ground";
      } else if (code >= 0x20 && code <= 0x3f) {
        this.csiBuf += ch;
      } else {
        this.malformedSequences++;
        this.state = code === 0x1b ? "esc" : "ground";
      }
    }
  }

  private dispatchCsi(rawParams: string, finalCh: string): void {
    if (rawParams.startsWith("?")) {
      const nums = rawParams
        .slice(1)
        .split(";")
        .map((p) => (p === "" ? 0 : parseInt(p, 10) || 0));
      if (finalCh === "h" || finalCh === "l") {
        const on = finalCh === "h";
        for (const n of nums) {
          if (n === 1049) {
            this.altScreen = on;
            if (on) {
              this.enteredAltCount++;
              this.grid = this.makeGrid(this.cols, this.rows);
              this.cx = 0;
              this.cy = 0;
            } else {
              this.leftAltCount++;
            }
          } else if (n === 2004) {
            this.bracketedPaste = on;
          } else if (n === 25) {
            this.cursorVisible = on;
          } else if (n === 2026 && on) {
            this.syncFrames++;
            this.postResizeFrames++;
          }
        }
      }
      return;
    }
    if (rawParams.startsWith(">") || rawParams.startsWith("<") || rawParams.startsWith("=")) {
      if (finalCh === "u" && rawParams.startsWith(">")) this.kittyKeyboardDepth++;
      if (finalCh === "u" && rawParams.startsWith("<")) this.kittyKeyboardDepth -= Number(rawParams.slice(1)) || 1;
      return;
    }
    const parts = rawParams === "" ? [] : rawParams.split(";").map((p) => (p === "" ? 0 : parseInt(p, 10) || 0));
    const p1 = parts[0] || 0;
    const p2 = parts[1] || 0;

    switch (finalCh) {
      case "H":
      case "f":
        this.cy = Math.max(0, Math.min(this.rows - 1, (p1 || 1) - 1));
        this.cx = Math.max(0, Math.min(this.cols - 1, (p2 || 1) - 1));
        break;
      case "A":
        this.cy = Math.max(0, this.cy - (p1 || 1));
        break;
      case "B":
        this.cy = Math.min(this.rows - 1, this.cy + (p1 || 1));
        break;
      case "C":
        this.cx = Math.min(this.cols - 1, this.cx + (p1 || 1));
        break;
      case "D":
        this.cx = Math.max(0, this.cx - (p1 || 1));
        break;
      case "G":
        this.cx = Math.max(0, Math.min(this.cols - 1, (p1 || 1) - 1));
        break;
      case "d":
        this.cy = Math.max(0, Math.min(this.rows - 1, (p1 || 1) - 1));
        break;
      case "J":
        if (p1 === 2 || p1 === 3) {
          this.grid = this.makeGrid(this.cols, this.rows);
        } else if (p1 === 0) {
          this.clearRowRange(this.cy, this.cx, this.cols);
          for (let r = this.cy + 1; r < this.rows; r++) this.clearRowRange(r, 0, this.cols);
        } else if (p1 === 1) {
          for (let r = 0; r < this.cy; r++) this.clearRowRange(r, 0, this.cols);
          this.clearRowRange(this.cy, 0, this.cx + 1);
        }
        break;
      case "K":
        if (p1 === 2) this.clearRowRange(this.cy, 0, this.cols);
        else if (p1 === 0) this.clearRowRange(this.cy, this.cx, this.cols);
        else if (p1 === 1) this.clearRowRange(this.cy, 0, this.cx + 1);
        break;
      case "s":
        this.savedCx = this.cx;
        this.savedCy = this.cy;
        break;
      case "u":
        this.cx = this.savedCx;
        this.cy = this.savedCy;
        break;
      case "X": {
        const count = p1 || 1;
        this.clearRowRange(this.cy, this.cx, this.cx + count);
        break;
      }
      case "S":
        this.scrollUp(p1 || 1);
        break;
      case "m":
        this.applySgr(parts);
        break;
      default:
        break;
    }
  }

  private finishOsc(): void {
    const hyperlink = /^8;[^;]*;(.*)$/.exec(this.oscBuf);
    if (hyperlink) this.curLink = hyperlink[1];
    this.state = "ground";
  }

  private applySgr(parts: number[]): void {
    if (parts.length === 0) {
      this.curBold = false;
      this.curItalic = false;
      this.curFg = "";
      this.curUnderline = false;
      this.curStrike = false;
      this.curReverse = false;
      this.curBg = "";
      return;
    }
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p === 0) {
        this.curBold = false;
        this.curItalic = false;
        this.curFg = "";
        this.curUnderline = false;
        this.curStrike = false;
        this.curReverse = false;
        this.curBg = "";
      } else if (p === 1) {
        this.curBold = true;
      } else if (p === 3 || p === 23) {
        this.curItalic = p === 3;
      } else if (p === 4 || p === 24) {
        this.curUnderline = p === 4;
      } else if (p === 7 || p === 27) {
        this.curReverse = p === 7;
      } else if (p === 9 || p === 29) {
        this.curStrike = p === 9;
      } else if (p === 22) {
        this.curBold = false;
      } else if (p === 49) {
        this.curBg = "";
      } else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) {
        this.curBg = `sgr:${p}`;
      } else if (p === 48 && i + 1 < parts.length) {
        if (parts[i + 1] === 5 && i + 2 < parts.length) {
          this.curBg = `256:${parts[i + 2]}`;
          i += 2;
        } else if (parts[i + 1] === 2 && i + 4 < parts.length) {
          this.curBg = `rgb:${parts[i + 2]},${parts[i + 3]},${parts[i + 4]}`;
          i += 4;
        }
      } else if (p === 39) {
        this.curFg = "";
      } else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) {
        this.curFg = `sgr:${p}`;
      } else if (p === 38 && i + 1 < parts.length) {
        if (parts[i + 1] === 5 && i + 2 < parts.length) {
          this.curFg = `256:${parts[i + 2]}`;
          i += 2;
        } else if (parts[i + 1] === 2 && i + 4 < parts.length) {
          this.curFg = `rgb:${parts[i + 2]},${parts[i + 3]},${parts[i + 4]}`;
          i += 4;
        }
      }
    }
  }

  lineText(y: number): string {
    if (y < 0 || y >= this.rows) return "";
    let out = "";
    for (const cell of this.grid[y]) {
      if (cell.width === 0) continue;
      out += cell.ch;
    }
    return out;
  }

  lines(): string[] {
    return Array.from({ length: this.rows }, (_, y) => this.lineText(y));
  }

  screenText(): string {
    return this.lines().map((l) => l.trimEnd()).join("\n");
  }

  maxTrimmedLineWidth(): number {
    let maxW = 0;
    for (const line of this.lines()) {
      const w = strDisplayWidth(line.trimEnd());
      if (w > maxW) maxW = w;
    }
    return maxW;
  }

  assertCleanFrame(): void {
    assert(this.overflowCount === 0, `terminal writes wrapped at the right edge ${this.overflowCount} times`);
    assert(this.maxTrimmedLineWidth() <= this.cols, `visible row exceeds ${this.cols} columns`);
    assert(this.state === "ground" && this.malformedSequences === 0, "malformed or unfinished ANSI escape sequence");
    assert(!this.rawLog.includes("\uFFFD"), "invalid UTF-8 in terminal output");
  }

  editorInputRowText(): string {
    const all = this.lines();
    const minRow = Math.max(0, all.length - 8);
    for (let y = all.length - 1; y >= minRow; y--) {
      const left = all[y].trimEnd().trimStart();
      if (left.startsWith("> ")) return left.slice(2);
      if (left === ">") return "";
    }
    return "";
  }

  tokenIsBold(token: string): boolean {
    for (let y = 0; y < this.rows; y++) {
      const row = this.grid[y];
      const text = this.lineText(y);
      const idx = text.indexOf(token);
      if (idx === -1) continue;
      // Map string index in lineText (skipping width=0 continuation cells) to cell.
      let col = 0;
      let strPos = 0;
      while (col < this.cols && strPos < idx) {
        if (row[col].width !== 0) strPos += row[col].ch.length;
        col++;
      }
      if (col < this.cols && row[col].bold) return true;
    }
    return false;
  }

  cellsHaveBold(y: number, start: number, width: number, bold: boolean): boolean {
    return this.grid[y].slice(start, start + width).every((cell) => cell.bold === bold);
  }
}

// ---------------------------------------------------------------------------
// Real Linux PTY Driver (inline Python 3 `pty.openpty()` + `termios` + `TIOCSWINSZ`)
// ---------------------------------------------------------------------------

const PTY_HELPER_PY = `
import base64, errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, threading, time

cfg = json.loads(sys.stdin.readline())
rows = int(cfg["rows"])
cols = int(cfg["cols"])
cmd = cfg["cmd"]
cwd = cfg["cwd"]
env = cfg["env"]

master_fd, slave_fd = pty.openpty()
original_termios = termios.tcgetattr(slave_fd)
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def preexec():
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)

proc = subprocess.Popen(
    cmd,
    cwd=cwd,
    env=env,
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    preexec_fn=preexec,
    close_fds=True,
)

out_lock = threading.Lock()
def emit(obj):
    line = json.dumps(obj, separators=(",", ":")) + "\\n"
    with out_lock:
        sys.stdout.write(line)
        sys.stdout.flush()

stop_flag = False
def terminate_helper(_signum, _frame):
    global stop_flag
    stop_flag = True
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass

signal.signal(signal.SIGTERM, terminate_helper)

def cmd_reader():
    global stop_flag
    while True:
        raw = sys.stdin.readline()
        if not raw:
            break
        raw = raw.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        t = msg.get("type")
        if t == "in":
            data = base64.b64decode(msg["b64"])
            view = memoryview(data)
            written = 0
            while written < len(data):
                try:
                    n = os.write(master_fd, view[written:])
                    written += n
                except OSError as e:
                    if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        time.sleep(0.005)
                        continue
                    break
        elif t == "resize":
            nr = int(msg["rows"])
            nc = int(msg["cols"])
            try:
                fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", nr, nc, 0, 0))
            except OSError:
                pass
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGWINCH)
            except Exception:
                try:
                    proc.send_signal(signal.SIGWINCH)
                except Exception:
                    pass
        elif t == "signal":
            try:
                proc.send_signal(int(msg["sig"]))
            except Exception:
                pass
        elif t == "termios":
            attrs = termios.tcgetattr(slave_fd)
            mask = termios.ICANON | termios.ECHO | termios.ISIG
            emit({"type": "termios", "raw": (attrs[3] & mask) == 0})
        elif t == "terminate":
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        elif t == "kill":
            stop_flag = True
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            break

t_in = threading.Thread(target=cmd_reader, daemon=True)
t_in.start()

try:
    deadline = time.monotonic() + 60
    while not stop_flag:
        if time.monotonic() >= deadline:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            break
        r, _, _ = select.select([master_fd], [], [], 0.02)
        if master_fd in r:
            try:
                chunk = os.read(master_fd, 16384)
            except OSError as e:
                if e.errno == errno.EIO:
                    break
                if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    continue
                break
            if not chunk:
                break
            emit({"type": "out", "b64": base64.b64encode(chunk).decode("ascii")})
        if proc.poll() is not None:
            # Drain any final bytes after process exit.
            for _ in range(10):
                r2, _, _ = select.select([master_fd], [], [], 0.01)
                if master_fd not in r2:
                    break
                try:
                    chunk = os.read(master_fd, 16384)
                except OSError:
                    break
                if not chunk:
                    break
                emit({"type": "out", "b64": base64.b64encode(chunk).decode("ascii")})
            break
finally:
    try:
        rc = proc.wait(timeout=0.3 if stop_flag else 2.0)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            proc.kill()
        except Exception:
            pass
        rc = proc.wait()
    restored = termios.tcgetattr(slave_fd) == original_termios
    os.close(slave_fd)
    os.close(master_fd)
    emit({"type": "exit", "code": rc, "termiosRestored": restored})
`;

class PtySession {
  readonly vt: VirtualTerminal;
  private proc: ReturnType<typeof Bun.spawn>;
  private exitResolve!: (code: number) => void;
  readonly exitPromise: Promise<number>;
  private closed = false;
  exitCode: number | null = null;
  termiosRestored = false;
  rawMode: boolean | undefined;
  private waiters: Array<() => void> = [];

  constructor(
    bin: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
    cols = 100,
    rows = 30,
  ) {
    this.vt = new VirtualTerminal(cols, rows);
    this.exitPromise = new Promise<number>((res) => {
      this.exitResolve = res;
    });
    this.proc = Bun.spawn(["python3", "-u", "-c", PTY_HELPER_PY], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    const initLine = JSON.stringify({ cmd: [bin, ...args], cwd, env, cols, rows }) + "\n";
    this.proc.stdin.write(initLine);
    this.proc.stdin.flush();
    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as {
            type: string; b64?: string; code?: number; raw?: boolean; termiosRestored?: boolean;
          };
          if (msg.type === "out" && msg.b64) {
            const raw = Uint8Array.from(Buffer.from(msg.b64, "base64"));
            this.vt.feedBytes(raw);
            this.wakeWaiters();
          } else if (msg.type === "exit") {
            this.termiosRestored = msg.termiosRestored === true;
            this.exitCode = typeof msg.code === "number" ? msg.code : -1;
            this.exitResolve(this.exitCode);
            this.wakeWaiters();
          } else if (msg.type === "termios") {
            this.rawMode = msg.raw;
            this.wakeWaiters();
          }
        }
      }
    } finally {
      if (this.exitCode === null) {
        this.exitCode = -1;
        this.exitResolve(-1);
        this.wakeWaiters();
      }
    }
  }

  private wakeWaiters(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) w();
  }

  private waitTick(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve();
      }, ms);
      const done = () => {
        clearTimeout(t);
        resolve();
      };
      this.waiters.push(done);
    });
  }

  async write(data: string | Uint8Array): Promise<void> {
    if (this.closed) return;
    const raw = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    this.proc.stdin.write(JSON.stringify({ type: "in", b64: raw.toString("base64") }) + "\n");
    this.proc.stdin.flush();
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (this.closed) return;
    this.vt.resize(cols, rows);
    this.proc.stdin.write(JSON.stringify({ type: "resize", cols, rows }) + "\n");
    this.proc.stdin.flush();
  }

  async assertRawMode(): Promise<void> {
    this.proc.stdin.write('{"type":"termios"}\n');
    this.proc.stdin.flush();
    await this.waitForPredicate(() => this.rawMode !== undefined, "PTY termios probe");
    assert(this.rawMode, "expected non-canonical input with echo and signals disabled");
  }

  async waitForText(needle: string, timeoutMs = 6000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (this.vt.screenText().includes(needle)) return;
      if (this.exitCode !== null) {
        throw new Error(
          `PTY exited (${this.exitCode}) before text ${JSON.stringify(needle)} appeared.\n--- SCREEN ---\n${this.vt.screenText()}`,
        );
      }
      await this.waitTick(Math.min(50, Math.max(5, deadline - performance.now())));
    }
    throw new Error(
      `Timed out waiting for text ${JSON.stringify(needle)} after ${timeoutMs}ms.\n--- SCREEN ---\n${this.vt.screenText()}`,
    );
  }

  async waitForNoText(needle: string, timeoutMs = 4000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (!this.vt.screenText().includes(needle)) return;
      await this.waitTick(Math.min(50, Math.max(5, deadline - performance.now())));
    }
    throw new Error(
      `Timed out waiting for text ${JSON.stringify(needle)} to disappear.\n--- SCREEN ---\n${this.vt.screenText()}`,
    );
  }

  async waitForPredicate(pred: () => boolean, label: string, timeoutMs = 6000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (pred()) return;
      if (this.exitCode !== null) {
        throw new Error(`PTY exited (${this.exitCode}) before ${label}.\n--- SCREEN ---\n${this.vt.screenText()}`);
      }
      await this.waitTick(Math.min(50, Math.max(5, deadline - performance.now())));
    }
    throw new Error(`Timed out waiting for ${label}.\n--- SCREEN ---\n${this.vt.screenText()}`);
  }

  async waitForIdlePrompt(): Promise<void> {
    await this.waitForPredicate(
      () => this.vt.editorInputRowText().startsWith("Message mito…"),
      "idle composer after the turn",
    );
    await this.waitForStable(80);
  }

  async waitForStable(idleMs = 120, timeoutMs = 2000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (this.vt.lastOutputAt > 0 && performance.now() - this.vt.lastOutputAt >= idleMs) return;
      await this.waitTick(25);
    }
  }

  async waitForExit(timeoutMs = 5000): Promise<number> {
    if (this.exitCode !== null) return this.exitCode;
    return await Promise.race([
      this.exitPromise,
      sleep(timeoutMs).then(() => {
        throw new Error(`Timed out waiting for PTY exit after ${timeoutMs}ms.\n--- SCREEN ---\n${this.vt.screenText()}`);
      }),
    ]);
  }

  async killAndClose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.exitCode === null) {
        this.proc.stdin.write('{"type":"terminate"}\n');
        this.proc.stdin.flush();
        await Promise.race([this.exitPromise, sleep(120)]);
      }
      if (this.exitCode === null) {
        this.proc.stdin.write(JSON.stringify({ type: "kill" }) + "\n");
        this.proc.stdin.flush();
      }
    } catch {
      // ignore
    }
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    await Promise.race([this.exitPromise, sleep(350)]);
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    } finally {
      try {
        if (await Promise.race([this.proc.exited, sleep(500).then(() => null)]) === null) {
          this.proc.kill("SIGKILL");
        }
      } finally {
        await this.proc.exited;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Loopback OpenAI-Compatible SSE Mock Server
// ---------------------------------------------------------------------------

function extractLastUserText(messages: Array<Record<string, unknown>>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const c = m.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
      return c
        .map((part) => {
          if (typeof part === "object" && part !== null && "text" in part) {
            return String((part as { text: unknown }).text ?? "");
          }
          return "";
        })
        .join("");
    }
  }
  return "";
}

function createMockOpenAIServer() {
  const queue: MockTurn[] = [];
  const requests: CapturedRequest[] = [];
  let reqWaiters: Array<() => void> = [];

  const wake = () => {
    const list = reqWaiters;
    reqWaiters = [];
    for (const w of list) w();
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
        const body = (await req.json()) as Record<string, unknown>;
        const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
        const captured: CapturedRequest = {
          body,
          messages,
          model: String(body.model ?? ""),
          userText: extractLastUserText(messages),
        };
        requests.push(captured);
        wake();

        const turn: MockTurn = queue.shift() ?? { text: `ECHO:${captured.userText}` };
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            const sendChunk = (obj: Record<string, unknown>) => {
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
              } catch {
                // stream already cancelled
              }
            };
            const base = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
              id: "chatcmpl-tui-mock",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: captured.model || "mock-model",
              choices: [{ index: 0, delta, finish_reason }],
            });

            sendChunk(base({ role: "assistant", content: "" }));

            if (turn.toolCalls && turn.toolCalls.length > 0) {
              for (let idx = 0; idx < turn.toolCalls.length; idx++) {
                const tc = turn.toolCalls[idx];
                sendChunk(
                  base({
                    tool_calls: [
                      {
                        index: idx,
                        id: tc.id,
                        type: "function",
                        function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                      },
                    ],
                  }),
                );
              }
              sendChunk(base({}, "tool_calls"));
              sendChunk({
                id: "chatcmpl-tui-mock",
                object: "chat.completion.chunk",
                created: 1700000000,
                model: captured.model || "mock-model",
                choices: [],
                usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
              });
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
              return;
            }

            const chunks = turn.chunks ?? (turn.text !== undefined ? [turn.text] : []);
            let markAbortedOnce = false;
            const notifyAborted = () => {
              if (!markAbortedOnce) {
                markAbortedOnce = true;
                turn.aborted?.();
              }
            };
            const sleepAbortable = (ms: number) =>
              new Promise<void>((resolve) => {
                if (req.signal.aborted) {
                  resolve();
                  return;
                }
                const onAbort = () => {
                  clearTimeout(t);
                  resolve();
                };
                const t = setTimeout(() => {
                  req.signal.removeEventListener("abort", onAbort);
                  resolve();
                }, ms);
                req.signal.addEventListener("abort", onAbort, { once: true });
              });
            for (let ci = 0; ci < chunks.length; ci++) {
              const c = chunks[ci];
              if (turn.beforeChunk) {
                await turn.beforeChunk(ci);
              }
              if (req.signal.aborted) {
                notifyAborted();
                try { controller.close(); } catch {}
                return;
              }
              sendChunk(base({ content: c }));
              turn.onChunkSent?.(ci, c);
              if (turn.chunkDelayMs && turn.chunkDelayMs > 0) {
                await sleepAbortable(turn.chunkDelayMs);
                if (req.signal.aborted) {
                  notifyAborted();
                  try { controller.close(); } catch {}
                  return;
                }
              }
            }

            if (turn.holdOpen) {
              await new Promise<void>((resolve) => {
                if (req.signal.aborted) {
                  notifyAborted();
                  resolve();
                  return;
                }
                req.signal.addEventListener(
                  "abort",
                  () => {
                    notifyAborted();
                    resolve();
                  },
                  { once: true },
                );
                // Safety cap so a hung test never stalls forever.
                setTimeout(resolve, 10_000);
              });
              try { controller.close(); } catch {}
              return;
            }

            sendChunk(base({}, turn.finishReason ?? "stop"));
            sendChunk({
              id: "chatcmpl-tui-mock",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: captured.model || "mock-model",
              choices: [],
              usage: { prompt_tokens: 55, completion_tokens: 24, total_tokens: 79 },
            });
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
          cancel() {
            turn.aborted?.();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    pushTurn(t: MockTurn) {
      queue.push(t);
    },
    clear() {
      queue.length = 0;
      requests.length = 0;
    },
    async waitForRequestCount(n: number, timeoutMs = 6000): Promise<CapturedRequest> {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        if (requests.length >= n) return requests[n - 1];
        await new Promise<void>((res) => {
          const t = setTimeout(() => {
            reqWaiters = reqWaiters.filter((w) => w !== done);
            res();
          }, 50);
          const done = () => {
            clearTimeout(t);
            res();
          };
          reqWaiters.push(done);
        });
      }
      throw new Error(`Timed out waiting for LLM request #${n} (got ${requests.length})`);
    },
    stop() {
      server.stop(true);
    },
  };
}

// ---------------------------------------------------------------------------
// Isolated Environment Helper (ZERO developer home config mutation)
// ---------------------------------------------------------------------------

interface IsolatedEnv {
  root: string;
  home: string;
  agentDir: string;
  cwd: string;
  env: Record<string, string>;
  cleanup: () => void;
}

function createIsolatedEnv(baseUrl: string): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), "mito-"));
  const home = join(root, "home");
  const agentDir = join(home, ["agent", "cfg"].join("-"));
  const cwd = join(root, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(join(cwd, "notes"), { recursive: true });
  mkdirSync(join(cwd, ".git"), { recursive: true });

  writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/tui-test\n", "utf8");
  writeFileSync(join(cwd, "README.md"), "# Marrow TUI Workspace\nHello from readme!\n", "utf8");
  writeFileSync(join(cwd, "alpha.txt"), "alpha one\n", "utf8");
  writeFileSync(join(cwd, "alpha_two.txt"), "alpha two\n", "utf8");
  writeFileSync(join(cwd, "beta.txt"), "beta file\n", "utf8");
  writeFileSync(join(cwd, "src", "main.blood"), "fn main() {}\n", "utf8");
  writeFileSync(join(cwd, "src", "math.blood"), "fn add(a: i64, b: i64) -> i64 { a + b }\n", "utf8");
  writeFileSync(join(cwd, "notes", "guide.md"), "Guide content\n", "utf8");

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
                name: "Mock Reasoning Model",
                reasoning: true,
                input: ["text"],
                contextWindow: 128000,
                maxTokens: 4096,
              },
              {
                id: "mock-fast",
                name: "Mock Fast Model",
                reasoning: false,
                input: ["text"],
                contextWindow: 64000,
                maxTokens: 2048,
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
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ quietStartup: false, theme: "dark", fullscreenWheelScrollLines: 3 }, null, 2),
    "utf8",
  );
  chmodSync(agentDir, 0o700);

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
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

async function launchMito(
  bin: string,
  env: IsolatedEnv,
  cols = 100,
  rows = 30,
  extraArgs: string[] = [],
): Promise<PtySession> {
  const sess = new PtySession(
    bin,
    ["--provider", "local", "--model", "mock-model",
      ...(extraArgs.includes("--no-approve") ? [] : ["--no-approve"]), ...extraArgs],
    env.cwd,
    env.env,
    cols,
    rows,
  );
  try {
    await sess.waitForText(cols < 30 ? "local/mock-mod" : "local/mock-model", 8000);
    await sess.waitForStable(80, 1000);
    return sess;
  } catch (err) {
    await sess.killAndClose();
    throw err;
  }
}

// Keystroke constants
const KEY = {
  ENTER: "\r",
  TAB: "\t",
  SHIFT_TAB: "\x1b[Z",
  SHIFT_ENTER: "\x1b[13;2u",
  ALT_ENTER: "\x1b\r",
  ESC: "\x1b",
  BS: "\x7f",
  DEL: "\x1b[3~",
  LEFT: "\x1b[D",
  RIGHT: "\x1b[C",
  UP: "\x1b[A",
  DOWN: "\x1b[B",
  HOME: "\x1b[H",
  END: "\x1b[F",
  PGUP: "\x1b[5~",
  PGDN: "\x1b[6~",
  CTRL_LEFT: "\x1b[1;5D",
  CTRL_RIGHT: "\x1b[1;5C",
  ALT_B: "\x1bb",
  ALT_F: "\x1bf",
  ALT_D: "\x1bd",
  ALT_Y: "\x1by",
  CTRL_A: "\x01",
  CTRL_C: "\x03",
  CTRL_D: "\x04",
  CTRL_E: "\x05",
  CTRL_J: "\n",
  CTRL_K: "\x0b",
  CTRL_L: "\x0c",
  CTRL_P: "\x10",
  CTRL_U: "\x15",
  CTRL_W: "\x17",
  CTRL_Y: "\x19",
  CTRL_UNDERSCORE: "\x1f",
  CTRL_MINUS_CSI_U: "\x1b[45;5u",
  CTRL_SHIFT_MINUS_CSI_U: "\x1b[45;6u",
  PASTE_START: "\x1b[200~",
  PASTE_END: "\x1b[201~",
};

// ---------------------------------------------------------------------------
// Real Interactive PTY Scenarios
// ---------------------------------------------------------------------------

async function main() {
  const { bin, verbose, filter } = parseArgs(process.argv.slice(2));
  const mock = createMockOpenAIServer();
  const results: ScenarioResult[] = [];

  const runScenario = async (
    name: string,
    fn: (env: IsolatedEnv) => Promise<string>,
  ) => {
    if (filter && !name.includes(filter)) return;
    mock.clear();
    const env = createIsolatedEnv(mock.baseUrl);
    const t0 = performance.now();
    try {
      const detail = await fn(env);
      const ms = Math.round(performance.now() - t0);
      results.push({ name, status: "passed", ms, detail });
      if (verbose) console.log(`[PASS] ${name} (${ms}ms) — ${detail}`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const detail = err instanceof Error ? err.message : String(err);
      results.push({ name, status: "failed", ms, detail });
      console.error(`[FAIL] ${name} (${ms}ms) — ${detail}`);
    } finally {
      env.cleanup();
    }
  };

  try {
    // 1. Boot, alt-screen, bracketed paste, footer, clean /quit restore
    await runScenario("boot.alt_screen_and_quit_restore", async (env) => {
      const s = await launchMito(bin, env);
      try {
        assert(s.vt.enteredAltCount >= 1, "expected alt-screen enter sequence (?1049h)");
        assert(s.vt.bracketedPaste, "expected bracketed paste enabled (?2004h)");
        assert(s.vt.syncFrames >= 1, "expected DEC 2026 sync frame (?2026h)");
        const screen = s.vt.screenText();
        assert(screen.includes("local/mock-model"), "missing model in footer");
        assert(screen.includes("tui-test"), "missing git branch in footer");
        await s.write("/quit" + KEY.ENTER);
        const rc = await s.waitForExit();
        assert(rc === 0, `expected exit code 0, got ${rc}`);
        assert(s.vt.leftAltCount >= 1, "expected alt-screen leave sequence (?1049l)");
        return "alt-screen, bracketed paste, DEC 2026, git branch, clean /quit OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 2. Single Ctrl+D on empty composer exits cleanly
    await runScenario("exit.ctrl_d_empty", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write(KEY.CTRL_D);
        const rc = await s.waitForExit();
        assert(rc === 0, `expected exit code 0, got ${rc}`);
        assert(s.vt.leftAltCount >= 1, "expected alt-screen restored");
        return "Ctrl+D exits cleanly on empty editor";
      } finally {
        await s.killAndClose();
      }
    });

    // 3. Double Ctrl+C exits idle empty composer; typing disarms
    await runScenario("exit.ctrl_c_double_tap_and_disarm", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write(KEY.CTRL_C);
        await s.waitForText("Press Ctrl+C again to exit");
        // Typing disarms Ctrl+C
        await s.write("x");
        await s.waitForNoText("Press Ctrl+C again to exit");
        // Ctrl+C clears "x" instead of exiting
        await s.write(KEY.CTRL_C);
        await sleep(120);
        assert(s.exitCode === null, "should not have exited while clearing text");
        // Two consecutive Ctrl+Cs exit
        await s.write(KEY.CTRL_C);
        await s.waitForText("Press Ctrl+C again to exit");
        await s.write(KEY.CTRL_C);
        const rc = await s.waitForExit();
        assert(rc === 0, `expected exit code 0, got ${rc}`);
        return "double Ctrl+C arm/disarm/exit OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 4. Basic text entry, Left/Right, Backspace, Delete
    await runScenario("editor.basic_typing_bs_del", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_BASIC" });
        await s.write("hXllo" + KEY.LEFT + KEY.LEFT + KEY.LEFT + KEY.LEFT + KEY.DEL + "e" + KEY.END + "Z" + KEY.BS + "!" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "hello!", `expected "hello!", got ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_BASIC");
        return "typing + arrows + Backspace + Delete -> hello!";
      } finally {
        await s.killAndClose();
      }
    });

    // 5. Ctrl+D deletes forward when editor is non-empty
    await runScenario("editor.ctrl_d_deletes_forward_nonempty", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_CTRLD" });
        await s.write("abXc" + KEY.LEFT + KEY.LEFT + KEY.CTRL_D + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "abc", `expected "abc", got ${JSON.stringify(req.userText)}`);
        assert(s.exitCode === null, "should stay running after non-empty Ctrl+D");
        await s.waitForText("ACK_CTRLD");
        return "Ctrl+D deletes forward when non-empty";
      } finally {
        await s.killAndClose();
      }
    });

    // 6. Home / End / Ctrl+A / Ctrl+E
    await runScenario("editor.home_end_ctrl_a_ctrl_e", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_HOME_END" });
        await s.write("mid");
        await s.write(KEY.HOME + "H-" + KEY.END + "-E");
        await s.write(KEY.CTRL_A + "A:" + KEY.CTRL_E + ":Z" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "A:H-mid-E:Z", `unexpected: ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_HOME_END");
        return "Home/End/Ctrl+A/Ctrl+E OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 7. Multi-line via Shift+Enter (CSI-u) and Ctrl+J
    await runScenario("editor.multiline_shift_enter_ctrl_j", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_MULTI" });
        await s.write("line1" + KEY.SHIFT_ENTER + "line2" + KEY.CTRL_J + "line3");
        await s.waitForText("line2");
        await s.waitForText("line3");
        assert(mock.requests.length === 0, "Shift+Enter / Ctrl+J must not submit");
        await s.write(KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "line1\nline2\nline3", `unexpected multiline: ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_MULTI");
        return "Shift+Enter + Ctrl+J multiline submit OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 8. Word navigation Ctrl+Left / Ctrl+Right
    await runScenario("editor.word_nav_ctrl_arrows", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_WORD_CTRL" });
        await s.write("one two.three four");
        await s.write(KEY.CTRL_LEFT + KEY.CTRL_LEFT + KEY.CTRL_LEFT + KEY.CTRL_LEFT + "X");
        await s.write(KEY.CTRL_RIGHT + KEY.CTRL_RIGHT + "Y" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "one Xtwo.Ythree four", `unexpected: ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_WORD_CTRL");
        return "Ctrl+Left / Ctrl+Right dotted word boundaries OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 9. Word navigation Alt+B / Alt+F
    await runScenario("editor.word_nav_alt_b_f", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_WORD_ALT" });
        await s.write("alpha beta gamma");
        await s.write(KEY.ALT_B + KEY.ALT_B + "1-" + KEY.ALT_F + "-2" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "alpha 1-beta-2 gamma", `unexpected: ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_WORD_ALT");
        return "Alt+B / Alt+F OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 10. Kill-ring Ctrl+W + Ctrl+Y
    await runScenario("editor.kill_ring_ctrl_w_y", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_KWY" });
        await s.write("first second");
        await s.write(KEY.CTRL_W + KEY.CTRL_A + KEY.CTRL_Y + " " + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "second first ", `unexpected: ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_KWY");
        return "Ctrl+W + Ctrl+Y OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 11. Kill-ring Ctrl+U / Ctrl+K + Ctrl+Y
    await runScenario("editor.kill_ring_ctrl_u_k_y", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_KUK" });
        await s.write("head tail");
        await s.write(KEY.CTRL_LEFT + KEY.CTRL_U); // kills "head "
        await s.write(KEY.CTRL_Y); // restores "head "
        await s.write(KEY.CTRL_K); // kills "tail"
        await s.write("NEW_" + KEY.CTRL_Y + KEY.ENTER); // -> "head NEW_tail"
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "head NEW_tail", `unexpected: ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_KUK");
        return "Ctrl+U / Ctrl+K / Ctrl+Y OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 12. Kill-ring Alt+D + Alt+Y yank-pop rotation
    await runScenario("editor.kill_ring_alt_d_and_alt_y", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_YPOP" });
        await s.write("aaa bbb");
        await s.write(KEY.CTRL_W); // kill "bbb" -> "aaa "
        await s.write(" "); // break kill chain -> "aaa  "
        await s.write(KEY.CTRL_A + KEY.ALT_D); // kill "aaa" -> "  "
        await s.write(KEY.CTRL_E + " " + KEY.CTRL_Y + KEY.ALT_Y + KEY.ENTER); // -> "   bbb"
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "   bbb", `expected exact "   bbb", got ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_YPOP");
        return "Alt+D + Alt+Y yank-pop rotation OK (exact whitespace)";
      } finally {
        await s.killAndClose();
      }
    });

    // 13. Undo via Ctrl+_ and CSI-u Ctrl+-
    await runScenario("editor.undo_ctrl_underscore_and_minus", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_UNDO" });
        await s.write("keep drop");
        await sleep(60);
        await s.write(KEY.CTRL_W); // deletes "drop"
        await s.write(KEY.CTRL_UNDERSCORE); // restores "drop"
        await s.write(" extra");
        await sleep(60);
        await s.write(KEY.CTRL_MINUS_CSI_U); // undoes the space and "extra" together
        await s.write(KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "keep drop", `expected exact "keep drop", got ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_UNDO");
        return "Ctrl+_ and CSI-u Ctrl+- undo OK (space grouped with the following word)";
      } finally {
        await s.killAndClose();
      }
    });

    // 14. Small multi-line bracketed paste does not auto-submit
    await runScenario("editor.bracketed_paste_small", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_PASTE_SM" });
        await s.write(KEY.PASTE_START + "p1\np2\np3" + KEY.PASTE_END);
        await s.waitForText("p3");
        assert(mock.requests.length === 0, "bracketed paste must not submit");
        await s.write(KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "p1\np2\np3", `unexpected paste: ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_PASTE_SM");
        return "small multiline bracketed paste OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 15. Large bracketed paste collapses to atomic marker, skips atomically, expands on submit
    await runScenario("editor.bracketed_paste_large_atomic", async (env) => {
      const s = await launchMito(bin, env);
      try {
        const lines = Array.from({ length: 14 }, (_, i) => `PLINE_${i + 1}`);
        const payload = lines.join("\n");
        mock.pushTurn({ text: "ACK_PASTE_LG" });
        await s.write("pre " + KEY.PASTE_START + payload + KEY.PASTE_END);
        await s.waitForText("[paste #1 +14 lines]");
        // Ctrl+Left skips entire paste marker atomically; inserting "!" goes before marker.
        await s.write(KEY.CTRL_LEFT + "! " + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        const expected = `pre ! ${payload}`;
        assert(
          req.userText === expected,
          `large paste mismatch:\nexpected: ${JSON.stringify(expected)}\ngot:      ${JSON.stringify(req.userText)}`,
        );
        await s.waitForText("ACK_PASTE_LG");
        return "large paste marker + atomic Ctrl+Left + exact 14-line expansion OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 16. History Up/Down and draft restore
    await runScenario("editor.history_up_down", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "R1" });
        await s.write("PROMPT_ONE" + KEY.ENTER);
        await mock.waitForRequestCount(1);
        await s.waitForText("R1");
        await s.waitForText("↑55");

        await s.waitForIdlePrompt();

        mock.pushTurn({ text: "R2" });
        await s.write("PROMPT_TWO" + KEY.ENTER);
        await mock.waitForRequestCount(2);
        await s.waitForText("R2");
        await s.waitForText("↑110");

        await s.waitForIdlePrompt();

        mock.pushTurn({ text: "R3" });
        await s.write("draftX");
        await s.waitForPredicate(
          () => s.vt.editorInputRowText() === "draftX",
          "editor row shows draftX",
        );
        await s.write(KEY.UP); // start of draftX
        await s.write(KEY.UP); // PROMPT_TWO
        await s.waitForPredicate(
          () => s.vt.editorInputRowText() === "PROMPT_TWO",
          "editor row shows PROMPT_TWO",
        );
        await s.write(KEY.UP); // PROMPT_ONE
        await s.waitForPredicate(
          () => s.vt.editorInputRowText() === "PROMPT_ONE",
          "editor row shows PROMPT_ONE",
        );
        await s.write(KEY.DOWN); // PROMPT_TWO
        await s.waitForPredicate(
          () => s.vt.editorInputRowText() === "PROMPT_TWO",
          "editor row returns to PROMPT_TWO",
        );
        await s.write(KEY.DOWN); // draftX restored
        await s.waitForPredicate(
          () => s.vt.editorInputRowText() === "draftX",
          "editor row restores draftX",
        );
        await s.write(KEY.UP + KEY.UP + KEY.ENTER); // resubmit PROMPT_ONE
        const req3 = await mock.waitForRequestCount(3);
        assert(req3.userText === "PROMPT_ONE", `expected PROMPT_ONE, got ${JSON.stringify(req3.userText)}`);
        await s.waitForText("R3");
        return "history Up/Down verified inside editor input row + draft restore + resubmit OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 17. Ctrl+C clears non-empty composer without exiting
    await runScenario("editor.ctrl_c_clears_nonempty", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_CLEAR" });
        await s.write("discard me" + KEY.CTRL_C);
        await sleep(100);
        assert(s.exitCode === null, "must not exit when clearing non-empty buffer");
        await s.write("fresh" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === "fresh", `expected "fresh", got ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_CLEAR");
        return "Ctrl+C clears non-empty editor cleanly";
      } finally {
        await s.killAndClose();
      }
    });

    // 18. Slash autocomplete popup renders and Tab completes
    await runScenario("autocomplete.slash_popup_and_tab", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/se");
        await s.waitForText("commands");
        await s.waitForText("/settings");
        await s.waitForText("/session");
        await s.write(KEY.TAB);
        await s.waitForPredicate(
          () => s.vt.lines().some((l) => l.includes("> /settings ")),
          "> /settings  with trailing space",
        );
        assert(s.vt.cx === 13, `expected cursor at col 13 after "/settings ", got ${s.vt.cx}`);
        assert(mock.requests.length === 0, "Tab must not submit");
        return "slash popup + Tab completion OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 19. Slash autocomplete Down + Enter submits the SECOND highlighted command (not first)
    await runScenario("autocomplete.slash_down_enter_submits", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/se");
        await s.waitForText("commands");
        await s.waitForText("/settings");
        await s.waitForText("/session");
        await s.waitForPredicate(
          () => s.vt.tokenIsBold("/settings") && !s.vt.tokenIsBold("/session"),
          "first slash item /settings highlighted (bold) initially",
        );
        await s.write(KEY.DOWN);
        await s.waitForPredicate(
          () => s.vt.tokenIsBold("/session") && !s.vt.tokenIsBold("/settings"),
          "second slash item /session highlighted (bold) after Down",
        );
        await s.write(KEY.ENTER);
        await s.waitForText("Session ID:");
        assert(
          !s.vt.screenText().includes("Type to search ·"),
          `Down+Enter executed /settings (first) instead of /session (second):\n${s.vt.screenText()}`,
        );
        assert(mock.requests.length === 0, "/session must execute locally");
        return "slash Down+Enter executed second command (/session), not first (/settings)";
      } finally {
        await s.killAndClose();
      }
    });

    // 20. Escape dismisses slash autocomplete without quitting
    await runScenario("autocomplete.slash_escape_dismisses", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/mo");
        await s.waitForText("commands");
        await s.write(KEY.ESC);
        await s.waitForNoText("╭─ commands");
        assert(s.exitCode === null, "Escape on popup must not exit");
        return "Escape dismisses slash popup";
      } finally {
        await s.killAndClose();
      }
    });

    // 21. @ fuzzy workspace file autocomplete popup & Enter completion
    await runScenario("autocomplete.at_file_fuzzy_and_enter", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({ text: "ACK_AT" });
        await s.write("inspect @mth");
        await s.waitForText("files");
        await s.waitForText("src/math.blood");
        await s.write(KEY.ENTER);
        await s.waitForText("@src/math.blood");
        assert(mock.requests.length === 0, "Enter on @file popup must complete, not submit");
        await s.write("now" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText.includes("@src/math.blood"), `expected @src/math.blood in ${JSON.stringify(req.userText)}`);
        await s.waitForText("ACK_AT");
        return "@ fuzzy popup + Enter completion OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 22. @ file autocomplete narrowing while typing + Tab completion
    await runScenario("autocomplete.at_file_narrow_and_tab", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("@alpha");
        await s.waitForText("alpha.txt");
        await s.waitForText("alpha_two.txt");
        await s.write("_");
        await s.waitForNoText("alpha.txt");
        await s.waitForText("alpha_two.txt");
        await s.write(KEY.TAB);
        await s.waitForText("@alpha_two.txt");
        return "@ narrowing + Tab completion OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 23. Tab-forced file completion (`force_mode`): Down, Up, Backspace, Delete, Escape, reopen+Enter accept
    await runScenario("autocomplete.tab_force_mode_nav_and_backspace", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("open src/ma");
        await s.write(KEY.TAB);
        await s.waitForText("files");
        await s.waitForText("src/main.blood");
        await s.waitForText("src/math.blood");
        await s.waitForPredicate(
          () => s.vt.screenText().includes("→ src/main.blood"),
          "initial force_mode highlight on src/main.blood",
        );
        // Down -> second item, Up -> back to first item, Down -> second item again
        await s.write(KEY.DOWN);
        await s.waitForPredicate(
          () => s.vt.screenText().includes("→ src/math.blood"),
          "Down highlights src/math.blood",
        );
        await s.write(KEY.UP);
        await s.waitForPredicate(
          () => s.vt.screenText().includes("→ src/main.blood"),
          "Up returns highlight to src/main.blood",
        );
        // Narrow to "src/mat" -> only math; then Backspace -> main reappears!
        await s.write("t");
        await s.waitForNoText("src/main.blood");
        await s.waitForText("src/math.blood");
        await s.write(KEY.BS);
        await s.waitForText("src/main.blood");
        // Narrow again with "t", move left before "t", forward Delete -> main reappears!
        await s.write("t");
        await s.waitForNoText("src/main.blood");
        await s.write(KEY.LEFT + KEY.DEL);
        await s.waitForText("src/main.blood");
        // Escape dismisses popup
        await s.write(KEY.ESC);
        await s.waitForNoText("╭─ files");
        // Re-open with Tab, Down to second item (src/math.blood), Enter accepts it!
        await s.write(KEY.TAB);
        await s.waitForText("╭─ files");
        await s.waitForText("src/math.blood");
        await s.write(KEY.DOWN);
        await s.waitForPredicate(
          () => s.vt.screenText().includes("→ src/math.blood"),
          "reopened force_mode Down highlights src/math.blood",
        );
        await s.write(KEY.ENTER);
        await s.waitForNoText("╭─ files");
        await s.waitForPredicate(
          () => s.vt.editorInputRowText().includes("open src/math.blood"),
          "Enter accepted forced suggestion src/math.blood into editor row",
        );
        assert(mock.requests.length === 0, "Enter on force_mode popup must complete, not submit");
        return "Tab force_mode Down/Up/BS/DEL/Escape/reopen+Down+Enter OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 24. Live SSE streaming reply rendering gated between chunks + usage footer update
    await runScenario("streaming.sse_live_reply", async (env) => {
      const s = await launchMito(bin, env);
      let gateTimer: ReturnType<typeof setTimeout> | undefined;
      let releaseChunk2!: () => void;
      const chunk2Gate = new Promise<void>((res) => {
        releaseChunk2 = res;
      });
      const release = () => {
        if (gateTimer) {
          clearTimeout(gateTimer);
          gateTimer = undefined;
        }
        releaseChunk2();
      };
      let chunk2Released = false;
      let chunk2Sent = false;
      try {
        mock.pushTurn({
          chunks: ["STREAM_PART_1 ", "STREAM_PART_2 ", "STREAM_FINAL_TOKEN"],
          beforeChunk: async (idx) => {
            if (idx === 1) {
              await Promise.race([
                chunk2Gate,
                new Promise<void>((res) => {
                  gateTimer = setTimeout(res, 4000);
                }),
              ]);
              chunk2Released = true;
            }
          },
          onChunkSent: (idx) => {
            if (idx === 1) chunk2Sent = true;
          },
        });
        await s.write("say hi" + KEY.ENTER);
        await s.waitForText("STREAM_PART_1");
        assert(!chunk2Sent, "chunk 2 must not be sent before STREAM_PART_1 is painted on PTY screen");
        assert(
          !s.vt.screenText().includes("STREAM_PART_2"),
          "STREAM_PART_2 must not be rendered before chunk 2 gate release",
        );
        release();
        await s.waitForText("STREAM_PART_2");
        await s.waitForText("STREAM_FINAL_TOKEN");
        assert(chunk2Released && chunk2Sent, "chunk 2 was not released and sent after gate open");
        await s.waitForText("↑55");
        await s.waitForText("↓24");
        return "gated live SSE chunk 1 painted before chunk 2 sent + usage stats OK";
      } finally {
        release();
        await s.killAndClose();
      }
    });

    // 25. Tool call display and exact role=tool + tool_call_id roundtrip
    await runScenario("streaming.tool_call_display", async (env) => {
      const s = await launchMito(bin, env);
      try {
        mock.pushTurn({
          toolCalls: [{ id: "tc_read_1", name: "read", args: { path: "README.md" } }],
        });
        mock.pushTurn({ text: "TOOL_DONE_OK" });
        await s.write("read readme" + KEY.ENTER);
        const req2 = await mock.waitForRequestCount(2, 8000);
        const toolMsgs = req2.messages.filter((m) => m.role === "tool");
        assert(
          toolMsgs.length === 1,
          `expected 1 role="tool" message in follow-up LLM request, got ${toolMsgs.length}: ${JSON.stringify(req2.messages)}`,
        );
        const toolMsg = toolMsgs[0];
        assert(
          toolMsg.tool_call_id === "tc_read_1",
          `expected tool_call_id "tc_read_1", got ${JSON.stringify(toolMsg.tool_call_id)}`,
        );
        const toolContent = typeof toolMsg.content === "string" ? toolMsg.content : JSON.stringify(toolMsg.content);
        assert(
          toolContent.includes("Hello from readme!"),
          `expected README.md content in tool response, got ${JSON.stringify(toolContent)}`,
        );
        await s.waitForText("TOOL_DONE_OK");
        const screen = s.vt.screenText();
        assert(screen.includes("README.md"), "expected README.md in tool display");
        return "tool call card + exact role=tool/tool_call_id=tc_read_1 payload OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 26. Ctrl+C mid-stream abort cancels server stream, stabilizes chunksSent, next turn works
    await runScenario("streaming.ctrl_c_abort_mid_stream", async (env) => {
      const s = await launchMito(bin, env);
      try {
        let aborted = false;
        let chunksSent = 0;
        mock.pushTurn({
          chunks: ["PARTIAL_ABORT_TEST ", ...Array.from({ length: 20 }, (_, i) => `A${i} `)],
          chunkDelayMs: 80,
          holdOpen: true,
          aborted: () => {
            aborted = true;
          },
          onChunkSent: () => {
            chunksSent++;
          },
        });
        await s.write("hang please" + KEY.ENTER);
        await s.waitForText("PARTIAL_ABORT_TEST");
        await s.write(KEY.CTRL_C);
        await s.waitForText("Operation aborted");
        await s.waitForPredicate(() => aborted, "server-side abort after Ctrl+C", 2000);
        const chunksAtAbort = chunksSent;
        await sleep(200);
        assert(aborted, "expected server-side aborted === true after Ctrl+C");
        assert(
          chunksSent === chunksAtAbort,
          `chunksSent kept advancing after Ctrl+C abort: ${chunksAtAbort} -> ${chunksSent}`,
        );
        await s.waitForStable(120, 1500);
        mock.pushTurn({ text: "AFTER_ABORT_OK" });
        await s.write("recover" + KEY.ENTER);
        await s.waitForText("AFTER_ABORT_OK");
        return `Ctrl+C aborted server stream (chunksSent stable at ${chunksAtAbort}) + recovery OK`;
      } finally {
        await s.killAndClose();
      }
    });

    // 27. Escape mid-stream abort cancels server stream and stabilizes chunksSent
    await runScenario("streaming.escape_abort_mid_stream", async (env) => {
      const s = await launchMito(bin, env);
      try {
        let aborted = false;
        let chunksSent = 0;
        mock.pushTurn({
          chunks: ["ESC_PARTIAL ", ...Array.from({ length: 20 }, (_, i) => `E${i} `)],
          chunkDelayMs: 80,
          holdOpen: true,
          aborted: () => {
            aborted = true;
          },
          onChunkSent: () => {
            chunksSent++;
          },
        });
        await s.write("hang esc" + KEY.ENTER);
        await s.waitForText("ESC_PARTIAL");
        await s.write(KEY.ESC);
        await s.waitForText("Operation aborted");
        await s.waitForPredicate(() => aborted, "server-side abort after Escape", 2000);
        const chunksAtAbort = chunksSent;
        await sleep(200);
        assert(aborted, "expected server-side aborted === true after Escape");
        assert(
          chunksSent === chunksAtAbort,
          `chunksSent kept advancing after Escape abort: ${chunksAtAbort} -> ${chunksSent}`,
        );
        assert(s.exitCode === null, "Escape abort must keep session alive");
        return `Escape aborted server stream (chunksSent stable at ${chunksAtAbort}) OK`;
      } finally {
        await s.killAndClose();
      }
    });

    // 28. /help and /hotkeys notices
    await runScenario("overlay.help_and_hotkeys", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/help" + KEY.ENTER);
        await s.waitForText("/model");
        await s.waitForText("/thinking");
        await s.write("/hotkeys" + KEY.ENTER);
        await s.waitForText("ctrl+c");
        await s.waitForText("shift+tab");
        assert(mock.requests.length === 0, "/help and /hotkeys must not call LLM");
        return "/help + /hotkeys rendered locally";
      } finally {
        await s.killAndClose();
      }
    });

    // 29. /model interactive selector switches active model & subsequent LLM request
    await runScenario("overlay.model_selector_switch", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/model" + KEY.ENTER);
        await s.waitForText("mock-model");
        await s.waitForText("mock-fast");
        await s.write(KEY.DOWN + KEY.ENTER);
        await s.waitForText("local/mock-fast");
        mock.pushTurn({ text: "FAST_OK" });
        await s.write("ping" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.model === "mock-fast", `expected model mock-fast, got ${JSON.stringify(req.model)}`);
        await s.waitForText("FAST_OK");
        return "/model overlay switched live model to mock-fast";
      } finally {
        await s.killAndClose();
      }
    });

    // 30. /thinking selector + Shift+Tab cycle verified on wire reasoning_effort
    await runScenario("overlay.thinking_selector_and_shift_tab", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/thinking" + KEY.ENTER);
        await s.waitForText("Thinking Level");
        // Select "low" (off -> minimal -> low) via Down, Down, Enter.
        await s.write(KEY.DOWN + KEY.DOWN + KEY.ENTER);
        await s.waitForText("local/mock-model · low");

        mock.pushTurn({ text: "THINK_BEFORE" });
        await s.write("turn before" + KEY.ENTER);
        const req1 = await mock.waitForRequestCount(1);
        await s.waitForText("THINK_BEFORE");
        await s.waitForText("↑55");
        await s.waitForIdlePrompt();
        const eff1 = req1.body.reasoning_effort;
        assert(
          eff1 === "low",
          `expected /thinking selection to send reasoning_effort="low", got ${JSON.stringify(eff1)}`,
        );

        await s.write(KEY.SHIFT_TAB);
        await s.waitForText("local/mock-model · medium");

        mock.pushTurn({ text: "THINK_AFTER" });
        await s.write("turn after" + KEY.ENTER);
        const req2 = await mock.waitForRequestCount(2);
        await s.waitForText("THINK_AFTER");
        await s.waitForText("↑110");
        const eff2 = req2.body.reasoning_effort;
        assert(
          eff2 === "medium",
          `expected Shift+Tab to send reasoning_effort="medium", got ${JSON.stringify(eff2)}`,
        );
        return `/thinking selector + Shift+Tab verified on wire reasoning_effort (${eff1} -> ${eff2})`;
      } finally {
        await s.killAndClose();
      }
    });

    // 31. /settings modal opens, filters cleanly with gap between long label & value, Escape closes
    await runScenario("overlay.settings_open_and_close", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/settings" + KEY.ENTER);
        await s.waitForText("Settings");
        await s.write("wheel");
        await s.waitForText("Fullscreen wheel scrolling  3");
        assert(
          !s.vt.screenText().includes("Fullscreen wheel scrolling3"),
          `Settings label/value overlap detected:\n${s.vt.screenText()}`,
        );
        await s.write(KEY.ESC);
        await sleep(80);
        await s.waitForNoText("Type to search ·");
        await s.write("/help" + KEY.ENTER);
        await s.waitForText("/settings");
        return "/settings overlay filter, column gap, Escape close OK";
      } finally {
        await s.killAndClose();
      }
    });

    // 32. Ctrl+P cycles between available models
    await runScenario("overlay.ctrl_p_model_cycle", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write(KEY.CTRL_P);
        await s.waitForText("local/mock-fast");
        await s.write(KEY.CTRL_P);
        await s.waitForText("local/mock-model");
        return "Ctrl+P cycled mock-model <-> mock-fast";
      } finally {
        await s.killAndClose();
      }
    });

    // 33. Terminal resize (SIGWINCH / TIOCSWINSZ) triggers genuine repaint, preserves anchor, zero overflow
    await runScenario("resize.sigwinch_preserves_anchor_and_bounds", async (env) => {
      const s = await launchMito(bin, env, 96, 26);
      try {
        const longReply = Array.from(
          { length: 28 },
          (_, i) => `ANCHOR_ROW_${String(i + 1).padStart(2, "0")}: The quick brown fox jumps over the lazy dog.`,
        ).join("\n");
        mock.pushTurn({ text: longReply });
        await s.write("generate" + KEY.ENTER);
        await s.waitForText("ANCHOR_ROW_28");

        // Scroll up so auto_follow is false and an upper row is anchored.
        await s.write(KEY.PGUP + KEY.PGUP);
        await s.waitForText("↑ 12 lines");
        const beforeResizeLines = s.vt.lines().map((l) => l.trim()).filter((l) => l.includes("ANCHOR_ROW_"));
        assert(beforeResizeLines.length > 0, "expected ANCHOR_ROW_ visible after PageUp");
        const topAnchorToken = beforeResizeLines[0].match(/ANCHOR_ROW_\d+/)?.[0] ?? "";
        assert(topAnchorToken !== "", `could not capture anchor token from ${beforeResizeLines[0]}`);
        await s.waitForStable(100, 800);

        // Shrink terminal width & height via real TIOCSWINSZ + SIGWINCH.
        // VirtualTerminal.resize() clears the grid, so anchor & prompt frame
        // can only reappear via a genuine post-SIGWINCH repaint.
        await s.resize(58, 22);
        await s.waitForPredicate(
          () =>
            s.vt.postResizeFrames > 0 &&
            s.vt.screenText().includes(topAnchorToken) &&
            s.vt.lines().some((l) => l.trimStart().startsWith(">")),
          `post-SIGWINCH repaint with ${topAnchorToken} and prompt frame at 58x22`,
          4000,
        );
        await s.waitForStable(150, 1500);
        const shrinkFrames = s.vt.postResizeFrames;
        assert(shrinkFrames > 0, `expected postResizeFrames > 0 after shrink resize, got ${shrinkFrames}`);
        assert(s.vt.postResizeBytes > 0, `expected postResizeBytes > 0 after shrink resize, got ${s.vt.postResizeBytes}`);
        assert(s.vt.overflowCount === 0, `column auto-wrap overflow detected after shrink resize: ${s.vt.overflowCount}`);
        assert(s.vt.maxTrimmedLineWidth() <= 58, `overflow after shrink resize: ${s.vt.maxTrimmedLineWidth()} > 58`);
        assert(
          s.vt.screenText().includes(topAnchorToken),
          `lost anchored item ${topAnchorToken} after resize 96x26 -> 58x22.\n${s.vt.screenText()}`,
        );

        // Grow back wider and verify genuine repaint + continued interactivity.
        await s.resize(110, 32);
        await s.waitForPredicate(
          () =>
            s.vt.postResizeFrames > 0 &&
            s.vt.screenText().includes(topAnchorToken) &&
            s.vt.lines().some((l) => l.trimStart().startsWith(">")),
          `post-SIGWINCH repaint with ${topAnchorToken} and prompt frame at 110x32`,
          4000,
        );
        await s.waitForStable(150, 1500);
        const growFrames = s.vt.postResizeFrames;
        assert(growFrames > 0, `expected postResizeFrames > 0 after grow resize, got ${growFrames}`);
        assert(s.vt.overflowCount === 0, `column auto-wrap overflow detected after grow resize: ${s.vt.overflowCount}`);
        assert(s.vt.maxTrimmedLineWidth() <= 110, `overflow after grow resize: ${s.vt.maxTrimmedLineWidth()} > 110`);
        mock.pushTurn({ text: "POST_RESIZE_OK" });
        await s.write("after resize" + KEY.ENTER);
        await s.waitForText("POST_RESIZE_OK");
        assert(s.vt.overflowCount === 0, `column auto-wrap overflow detected post-reply: ${s.vt.overflowCount}`);
        return `resize 96x26->58x22(${shrinkFrames}f)->110x32(${growFrames}f) kept ${topAnchorToken}, overflowCount=0`;
      } finally {
        await s.killAndClose();
      }
    });

    // 34. CJK & emoji wide-character width/wrapping without overflowing narrow columns
    await runScenario("unicode.cjk_emoji_width_no_overflow", async (env) => {
      const s = await launchMito(bin, env, 52, 24);
      try {
        const msg = "你好世界日本語テスト 🚀🔥✨ end";
        const reply = "REPLY_UTF8: こんにちは世界 🎉🎊 全角文字の幅テストが正常に折り返されること！";
        mock.pushTurn({ text: reply });
        await s.write(msg);
        await s.waitForText("你好世界");
        assert(s.vt.overflowCount === 0, `composer column overflow with CJK/emoji: overflowCount=${s.vt.overflowCount}`);
        assert(s.vt.maxTrimmedLineWidth() <= 52, `composer overflow with CJK/emoji: ${s.vt.maxTrimmedLineWidth()} > 52`);
        await s.write(KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.userText === msg, `UTF-8 corrupted: got ${JSON.stringify(req.userText)}`);
        await s.waitForText("REPLY_UTF8");
        await s.waitForText("折り返される");
        assert(s.vt.overflowCount === 0, `transcript column overflow with CJK/emoji: overflowCount=${s.vt.overflowCount}`);
        assert(s.vt.maxTrimmedLineWidth() <= 52, `transcript overflow with CJK/emoji: ${s.vt.maxTrimmedLineWidth()} > 52`);
        return "CJK + emoji exact UTF-8 roundtrip, overflowCount=0 at 52 cols";
      } finally {
        await s.killAndClose();
      }
    });

    // 35. Unknown slash command executes locally and NEVER calls LLM
    await runScenario("slash.unknown_never_sent_to_llm", async (env) => {
      const s = await launchMito(bin, env);
      try {
        await s.write("/nonexistent_cmd_xyz" + KEY.ENTER);
        await s.waitForText("Unknown command");
        await sleep(150);
        assert(mock.requests.length === 0, "unknown slash command must never reach LLM");
        return "unknown slash command stayed local";
      } finally {
        await s.killAndClose();
      }
    });

    const live = (
      name: string,
      exercise: (s: PtySession, env: IsolatedEnv) => Promise<void>,
      cols = 100,
      rows = 32,
      prepare?: (env: IsolatedEnv) => void,
    ) => runScenario(name, async (env) => {
      prepare?.(env);
      const s = await launchMito(bin, env, cols, rows);
      try {
        await exercise(s, env);
        await s.waitForStable(60);
        s.vt.assertCleanFrame();
        return `verified live PTY at ${s.vt.cols}×${s.vt.rows}`;
      } finally {
        await s.killAndClose();
      }
    });

    const draft = (s: PtySession, text: string, cursor?: number) =>
      s.waitForPredicate(
        () => {
          const row = s.vt.editorInputRowText();
          const matches = text === "" ? row.startsWith("Message mito…") : row === text;
          return matches && (cursor === undefined || s.vt.cx === cursor);
        },
        `draft ${JSON.stringify(text)}${cursor === undefined ? "" : ` at column ${cursor}`}`,
      );

    const selected = (s: PtySession, label: string) =>
      s.waitForPredicate(
        () => s.vt.lines().some((line) => {
          const content = line.trimStart().replace(/^│ /, "");
          return label.startsWith("/")
            ? content.startsWith(label + " ") && s.vt.tokenIsBold(label)
            : content.startsWith(`→ ${label}`);
        }),
        `selection of ${label}`,
      );

    const exactPrompt = async (s: PtySession, expected: string, index = 1) => {
      await s.write(KEY.ENTER);
      const req = await mock.waitForRequestCount(index);
      assert(req.userText === expected, `expected ${JSON.stringify(expected)} on wire, got ${JSON.stringify(req.userText)}`);
    };

    const reflow = async (s: PtySession, cols: number, rows: number, text: string) => {
      await s.waitForStable(80);
      await s.resize(cols, rows);
      await s.waitForPredicate(
        () => s.vt.postResizeFrames > 0 && s.vt.screenText().includes(text),
        `repaint containing ${text} after resize to ${cols}×${rows}`,
      );
      await s.waitForStable(60);
      s.vt.assertCleanFrame();
    };

    const assertOverlay = (s: PtySession, title: string, row: RegExp) => {
      const lines = s.vt.lines();
      const top = lines.findIndex((line) => line.startsWith(`── ${title} ─`));
      assert(top >= 0 && strDisplayWidth(lines[top].trimEnd()) === s.vt.cols, `incomplete ${title} header`);
      const bottom = lines.indexOf("─".repeat(s.vt.cols), top + 1);
      assert(bottom > top, `missing full-width ${title} bottom border`);
      const body = lines.slice(top + 1, bottom);
      assert(body.filter((line) => row.test(line)).length === 1, `expected one ${row} in ${title}:\n${body.join("\n")}`);
    };

    const quitAndVerify = async (s: PtySession) => {
      await s.waitForIdlePrompt();
      assert(s.vt.altScreen && s.vt.bracketedPaste, "expected alternate screen and bracketed paste active");
      assert(s.vt.kittyKeyboardDepth === 1, "expected one Kitty keyboard push");
      await s.assertRawMode();
      await s.write("/quit" + KEY.ENTER);
      assert(await s.waitForExit() === 0, "/quit must exit successfully");
      assert(s.termiosRestored, "exit did not restore the initial PTY termios");
      assert(!s.vt.altScreen && !s.vt.bracketedPaste && s.vt.cursorVisible, "exit did not restore terminal modes");
      assert(Number(s.vt.kittyKeyboardDepth) === 0, "exit did not balance the Kitty keyboard push");
      assert(s.vt.enteredAltCount === 1 && s.vt.leftAltCount === 1, "expected one alternate screen entry and exit");
      const kittyPop = s.vt.rawLog.lastIndexOf("\x1b[<u");
      assert(kittyPop >= 0 && kittyPop < s.vt.rawLog.lastIndexOf("\x1b[?1049l"), "Kitty mode must pop before leaving the alternate screen");
    };

    const makePages = (env: IsolatedEnv) => {
      for (let i = 0; i < 13; i++) {
        writeFileSync(join(env.cwd, "src", `page-${String(i).padStart(2, "0")}.txt`), "");
      }
    };

    await live("deep_completion.force_pages_and_clamps", async (s) => {
      await s.write("open src/page-" + KEY.TAB);
      await selected(s, "src/page-00.txt");
      await s.write(KEY.PGDN);
      await selected(s, "src/page-05.txt");
      assert(!s.vt.screenText().includes("src/page-00.txt"), "first completion should scroll out of view");
      await s.write(KEY.PGDN + KEY.PGDN);
      await selected(s, "src/page-12.txt");
      await s.write(KEY.PGUP);
      await selected(s, "src/page-07.txt");
      await s.write(KEY.PGUP + KEY.PGUP);
      await selected(s, "src/page-00.txt");
      await s.write(KEY.ENTER);
      await draft(s, "open src/page-00.txt");
      assert(mock.requests.length === 0, "selecting a file submitted the prompt");
    }, 80, 26, makePages);

    await live("deep_completion.slash_pages_and_tab", async (s) => {
      await s.write("/");
      await selected(s, "/settings");
      await s.write(KEY.PGDN);
      await selected(s, "/export");
      await s.write(KEY.PGDN);
      await selected(s, "/name");
      await s.write(KEY.PGUP);
      await selected(s, "/export");
      await s.write(KEY.TAB);
      await draft(s, "/export", 11);
      await s.waitForNoText("╭─ commands");
      assert(mock.requests.length === 0, "Tab must leave the completed command in the editor");
    });

    await live("deep_completion.force_recovers_from_zero", async (s) => {
      await s.write("open src/ma" + KEY.TAB);
      await selected(s, "src/main.blood");
      await s.write("zzz");
      await draft(s, "open src/mazzz");
      await s.waitForNoText("╭─ files");
      await s.write(KEY.BS.repeat(3));
      await selected(s, "src/main.blood");
      await s.write(KEY.DOWN + KEY.TAB);
      await draft(s, "open src/math.blood");
      assert(mock.requests.length === 0, "Tab must not submit the completion");
    });

    await live("deep_completion.force_recovers_after_backward_word_delete", async (s) => {
      await s.write("open src/ma" + KEY.TAB);
      await selected(s, "src/main.blood");
      await s.write("zzz");
      await draft(s, "open src/mazzz");
      await s.waitForNoText("╭─ files");
      await s.write(KEY.CTRL_W);
      await draft(s, "open src/", 12);
      await selected(s, "src/main.blood");
      await s.write(KEY.DOWN + KEY.TAB);
      await draft(s, "open src/math.blood");
      assert(mock.requests.length === 0, "Tab must not submit the completion");
    });

    await live("deep_completion.slash_recovers_from_zero", async (s) => {
      await s.write("/se");
      await selected(s, "/settings");
      await s.write("zzz");
      await draft(s, "/sezzz");
      await s.waitForNoText("╭─ commands");
      await s.write(KEY.BS.repeat(3));
      await selected(s, "/settings");
      await s.write(KEY.DOWN + KEY.ENTER);
      await s.waitForText("Session ID:");
      assert(mock.requests.length === 0, "local session command must not reach the server");
    });

    await live("deep_completion.force_home_end_and_ctrl_a_e", async (s) => {
      await s.write("open src/ma" + KEY.TAB);
      await selected(s, "src/main.blood");
      for (const [start, end] of [[KEY.HOME, KEY.END], [KEY.CTRL_A, KEY.CTRL_E]]) {
        await s.write(start);
        await draft(s, "open src/ma", 3);
        await s.waitForNoText("╭─ files");
        await s.write(end);
        await draft(s, "open src/ma", 14);
        await selected(s, "src/main.blood");
      }
      await s.write(KEY.DOWN + KEY.ENTER);
      await draft(s, "open src/math.blood");
    });

    await live("deep_completion.slash_home_end_and_ctrl_a_e", async (s) => {
      await s.write("/se");
      await selected(s, "/settings");
      for (const [start, end] of [[KEY.HOME, KEY.END], [KEY.CTRL_A, KEY.CTRL_E]]) {
        await s.write(start);
        await draft(s, "/se", 3);
        await s.waitForNoText("╭─ commands");
        await s.write(end);
        await draft(s, "/se", 6);
        await selected(s, "/settings");
      }
    });

    const makePaths = (env: IsolatedEnv) => {
      const nested = join(env.cwd, "notes", "deep");
      mkdirSync(nested);
      writeFileSync(join(nested, "report final.md"), "space path\n");
      writeFileSync(join(nested, ".draft.md"), "hidden path\n");
      writeFileSync(join(nested, "outline.md"), "nested path\n");
    };

    for (const [name, prefix, completion] of [
      ["quoted_spaces", 'read "notes/deep/report f', 'read "notes/deep/report final.md"'],
      ["quote_space_candidate", "read notes/deep/rep", 'read "notes/deep/report final.md"'],
      ["dotfile", "read notes/deep/.dr", "read notes/deep/.draft.md"],
      ["dot_slash", "read ./notes/deep/ou", "read ./notes/deep/outline.md"],
    ]) {
      await live(`deep_completion.path_${name}`, async (s) => {
        await s.write(prefix + KEY.TAB);
        await draft(s, completion, completion.length + 3);
        await s.waitForNoText("╭─ files");
        if (name === "dotfile") {
          const gitPrefix = "read .git/HE";
          await s.write(KEY.CTRL_C + gitPrefix + KEY.TAB);
          await draft(s, gitPrefix, gitPrefix.length + 5);
          await s.waitForNoText("╭─ files");
        }
        assert(mock.requests.length === 0, "path completion submitted the draft");
      }, 80, 26, makePaths);
    }

    await live("deep_completion.quoted_directory_continues_inside_quote", async (s) => {
      await s.write('read "notes/re' + KEY.TAB);
      await draft(s, 'read "notes/reference files/"', 'read "notes/reference files/'.length + 3);
      await s.write("in" + KEY.TAB);
      const completed = 'read "notes/reference files/index.md"';
      await draft(s, completed, completed.length + 3);
      await exactPrompt(s, completed);
    }, 80, 26, (env) => {
      const dir = join(env.cwd, "notes", "reference files");
      mkdirSync(dir);
      writeFileSync(join(dir, "index.md"), "directory completion\n");
    });

    for (const cols of [52, 60, 80, 120, 160]) {
      const resizedCols = cols === 160 ? 52 : cols + 12;

      await live(`matrix.settings_${cols}`, async (s) => {
        await s.write("/settings" + KEY.ENTER);
        await s.waitForText("Search settings...");
        await s.write("wheel");
        const label = "Fullscreen wheel scrolling  3";
        await s.waitForText(label);
        assertOverlay(s, "Settings", /^  → Fullscreen wheel scrolling {2}3 +$/);
        await reflow(s, resizedCols, 28, label);
        assertOverlay(s, "Settings", /^  → Fullscreen wheel scrolling {2}3 +$/);
        await s.write(KEY.ENTER);
        await s.waitForText("Fullscreen wheel scrolling  5");
        assertOverlay(s, "Settings", /^  → Fullscreen wheel scrolling {2}5 +$/);
        await s.write(KEY.ESC);
        await s.waitForNoText("── Settings ─");
        assert(mock.requests.length === 0, "settings reached the model server");
        await quitAndVerify(s);
      }, cols);

      await live(`matrix.model_${cols}`, async (s) => {
        await s.write("/model" + KEY.ENTER);
        await s.waitForText("── Model Selector ─");
        await s.write("fast");
        await s.waitForText("→   mock-fast [local] 64k");
        assertOverlay(s, "Model Selector", /^  → {3}mock-fast \[local\] 64k +$/);
        await reflow(s, resizedCols, 25, "→   mock-fast");
        assertOverlay(s, "Model Selector", /^  → {3}mock-fast \[local\] 64k +$/);
        await s.write(KEY.ENTER);
        await s.waitForText("local/mock-fast");
        mock.pushTurn({ text: "MODEL_MATRIX_ACK" });
        await s.write("check selected model" + KEY.ENTER);
        const req = await mock.waitForRequestCount(1);
        assert(req.model === "mock-fast", "model selection after resize was not used");
        await s.waitForText("MODEL_MATRIX_ACK");
        await s.waitForText("↑55");
        await quitAndVerify(s);
      }, cols);

      await live(`matrix.tree_${cols}`, async (s) => {
        mock.pushTurn({ text: "Tree answer 東京 👩‍💻" });
        await exactPromptAfterTyping(s, "Node question");
        await s.waitForText("↑55");
        await s.waitForIdlePrompt();
        await s.write("/tree");
        await draft(s, "/tree");
        await s.write(KEY.ENTER);
        await s.waitForText("── Session Tree ─");
        await s.write("Node question");
        await s.waitForPredicate(
          () => s.vt.lines().some((line) => line.includes("→") && line.includes("user: Node question")),
          "selected matching user entry",
        );
        assertOverlay(s, "Session Tree", /^  → .*user: Node question +$/);
        await reflow(s, resizedCols, 27, "user: Node question");
        assertOverlay(s, "Session Tree", /^  → .*user: Node question +$/);
        await s.write(KEY.ESC);
        await s.waitForNoText("── Session Tree ─");
        await s.waitForText("Tree answer 東京");
        assert(mock.requests.length === 1, "browsing the tree should preserve the existing turn");
        await quitAndVerify(s);
      }, cols);

      await live(`matrix.transcript_${cols}`, async (s) => {
        const entries = Array.from({ length: 32 }, (_, i) =>
          `REFLOW_${String(i).padStart(2, "0")} one two three four five six seven eight nine ten.`
        );
        mock.pushTurn({ chunks: [entries.slice(0, 16).join("\n"), "\n" + entries.slice(16).join("\n")] });
        await exactPromptAfterTyping(s, "Resize my transcript");
        await s.waitForText("REFLOW_31");
        await s.waitForText("↑55");
        await s.write(KEY.PGUP + KEY.PGUP);
        await s.waitForText(" lines");
        const anchor = s.vt.screenText().match(/REFLOW_\d+/)?.[0];
        assert(anchor && anchor !== "REFLOW_31", "PageUp did not move away from the live tail");
        await reflow(s, resizedCols, 27, anchor);
        await reflow(s, cols, 32, anchor);
        await s.write(KEY.PGDN.repeat(8));
        await s.waitForText("REFLOW_31");
        await s.waitForPredicate(() => !s.vt.lines().some((line) => /↑ \d+ lines/.test(line)), "return to live tail");
        await quitAndVerify(s);
      }, cols);
    }

    async function exactPromptAfterTyping(s: PtySession, text: string) {
      await s.write(text);
      await draft(s, text);
      await exactPrompt(s, text);
    }

    await live("markdown.split_fence_and_highlight", async (s) => {
      mock.pushTurn({ chunks: ["Fence before\n\n``", "`js\nconst blockValue = 7;\n", "```\n\nFence after"] });
      await exactPromptAfterTyping(s, "Render the fenced code");
      await s.waitForText("Fence after");
      const lines = s.vt.lines();
      const code = lines.findIndex((line) => line.includes("const blockValue = 7;"));
      assert(code > lines.findIndex((line) => line.includes("Fence before")), "code block missing or misplaced");
      assert(code < lines.findIndex((line) => line.includes("Fence after")), "closing fence consumed the trailing paragraph");
      assert(lines[code - 1].trim() === "```js" && lines[code + 1].trim() === "```",
        "expected the language fence and closing fence adjacent to the code");
      assert(/\x1b\[[0-9;]+mconst\x1b\[[0-9;]+m/.test(s.vt.rawLog), "expected syntax styles around the keyword");
    }, 52);

    await live("markdown.nested_list_indentation", async (s) => {
      mock.pushTurn({ chunks: ["- Outer parent\n", "  - Inner child 北京\n", "- Outer sibling\n\nList end"] });
      await exactPromptAfterTyping(s, "Render the nested list");
      await s.waitForText("List end");
      const rows = s.vt.lines();
      const parent = rows.find((line) => line.includes("Outer parent"));
      const child = rows.find((line) => line.includes("Inner child 北京"));
      const sibling = rows.find((line) => line.includes("Outer sibling"));
      assert(parent && child && sibling, "lost a list label");
      assert(child.indexOf("Inner") === parent.indexOf("Outer") + 4, "nested item was not indented by one level");
      assert(sibling.indexOf("Outer") === parent.indexOf("Outer"), "sibling indentation changed");
    }, 60);

    await live("markdown.table_alignment_with_cjk", async (s) => {
      mock.pushTurn({ chunks: ["| City | Count |\n| :--- | ---: |\n", "| 東京 | 42 |\n| Oslo | 7 |\n\nTable end"] });
      await exactPromptAfterTyping(s, "Render the table");
      await s.waitForText("Table end");
      const tableRows = s.vt.lines().filter((line) => /│.*(City|東京|Oslo).*│/.test(line));
      assert(tableRows.length === 3, "expected table header and both data rows with borders");
      const borders = (line: string) => Array.from(line.matchAll(/│/g), (m) => strDisplayWidth(line.slice(0, m.index)));
      const layout = JSON.stringify(borders(tableRows[0]));
      assert(tableRows.every((line) => JSON.stringify(borders(line)) === layout), "table columns did not align across CJK and ASCII rows");
      assert(tableRows[1].includes("42 │") && tableRows[2].includes(" 7 │"), "numeric cells did not right-align");
    }, 52);

    await live("markdown.styled_url_wrap_and_reset", async (s) => {
      const url = "https://example.test/" + "abcdeFGHIJ".repeat(13);
      const label = "WrappedLabel" + "klmnoPQRST".repeat(8);
      mock.pushTurn({
        chunks: ["**" + url.slice(0, 60), url.slice(60) + `**\n\n**[${label}](https://example.test/target)**\n\nPlain tail`],
      });
      await exactPromptAfterTyping(s, "Render the long link");
      await s.waitForText("Plain tail");
      const rows = s.vt.lines();
      const first = rows.findIndex((line) => line.includes("https://example.test/"));
      const labelStart = rows.findIndex((line) => line.includes("WrappedLabel"));
      const tail = rows.findIndex((line) => line.includes("Plain tail"));
      assert(first >= 0 && labelStart > first && tail > labelStart, "expected URL, link label, and plain text in order");

      for (const [start, end, expected] of [[first, labelStart, url], [labelStart, tail, label]] as const) {
        let joined = "";
        let styledRows = 0;
        for (let y = start; y < end; y++) {
          const content = rows[y].trim();
          const fragment = start === labelStart ? content.slice(0, expected.length - joined.length) : content;
          if (fragment.length === 0) continue;
          assert(s.vt.cellsHaveBold(y, rows[y].indexOf(fragment), fragment.length, true), `expected bold on row ${y}: ${fragment}`);
          joined += fragment;
          styledRows++;
        }
        assert(joined === expected && styledRows > 1, "expected the full link text to wrap across multiple bold rows");
      }
      assert(s.vt.cellsHaveBold(tail, rows[tail].indexOf("Plain tail"), "Plain tail".length, false), "bold leaked into plain text");
    }, 52);

    await live("markdown.raw_ansi_is_sanitized", async (s) => {
      const modelAnsi = "\x1b[31m";
      const modelOsc = "\x1b]0;MODEL_TITLE_MARKER\x07";
      mock.pushTurn({ chunks: ["ANSI before " + modelAnsi, "red literal\x1b[39m" + modelOsc + " after"] });
      await exactPromptAfterTyping(s, "Render plain response text");
      await s.waitForText("ANSI before red literal after");
      assert(!s.vt.rawLog.includes(modelAnsi), "model supplied SGR escaped into the terminal stream");
      assert(!s.vt.rawLog.includes("MODEL_TITLE_MARKER"), "model supplied OSC escaped into the terminal stream");
    }, 52);

    await live("markdown.graphemes_at_wrap_boundary", async (s) => {
      const clusters = ["👩‍💻", "🇯🇵", "👍🏽", "e\u0301", "❤️", "界"];
      const text = "界".repeat(22) + clusters.join("").repeat(6);
      mock.pushTurn({ chunks: ["Grapheme start\n\n" + text.slice(0, 22), text.slice(22) + "\n\nGrapheme end"] });
      await exactPromptAfterTyping(s, "Render grapheme boundaries");
      await s.waitForText("Grapheme end");
      const lines = s.vt.lines();
      const start = lines.findIndex((line) => line.includes("Grapheme start"));
      const end = lines.findIndex((line) => line.includes("Grapheme end"));
      const wrapped = lines.slice(start + 1, end).map((line) => line.trim()).filter(Boolean);
      assert(wrapped.length > 1 && wrapped.join("") === text, `graphemes changed while wrapping: ${JSON.stringify(wrapped)}`);
      const boundaries = new Set(Array.from(graphemes.segment(text), (part) => part.index));
      let offset = 0;
      for (const line of wrapped) {
        assert(boundaries.has(offset), "wrap split a grapheme across two rows");
        offset += line.length;
      }
      assert(strDisplayWidth(clusters.join("")) === 11, "unexpected display widths for the fixture graphemes");
    }, 52);

    await live("deep_editor.multiline_paste_insert_and_undo", async (s) => {
      const paste = KEY.PASTE_START + "one\r\ntwo\rthree" + KEY.PASTE_END;
      await s.write("before after" + KEY.LEFT.repeat(5) + paste);
      await s.waitForText("threeafter");
      assert(s.vt.lines().some((line) => line.includes("> before one")), "paste first line is missing");
      assert(s.vt.lines().some((line) => /^ {3}two +$/.test(line)), "paste middle line is missing");
      assert(mock.requests.length === 0, "pasting newlines submitted the prompt");
      await s.write(KEY.CTRL_UNDERSCORE);
      await draft(s, "before after", 10);
      await s.waitForNoText("threeafter");
      await s.write(paste);
      await s.waitForText("threeafter");
      await exactPrompt(s, "before one\ntwo\nthreeafter");
    });

    await live("deep_editor.paste_closes_completion_before_submit", async (s) => {
      await s.write("open src/ma" + KEY.TAB);
      await selected(s, "src/main.blood");
      await s.write(KEY.PASTE_START + " read-only\nkeep both lines" + KEY.PASTE_END);
      await s.waitForText("keep both lines");
      await s.waitForNoText("╭─ files");
      assert(mock.requests.length === 0, "pasting with completion active submitted the prompt");
      await exactPrompt(s, "open src/ma read-only\nkeep both lines");
    });

    await live("deep_editor.redo_multiline_paste", async (s) => {
      await s.write("redo " + KEY.PASTE_START + "first\nsecond" + KEY.PASTE_END);
      await s.waitForText("second");
      await s.write(KEY.CTRL_UNDERSCORE);
      await draft(s, "redo");
      await s.waitForNoText("second");
      await s.write(KEY.CTRL_SHIFT_MINUS_CSI_U);
      await s.waitForText("second");
      await exactPrompt(s, "redo first\nsecond");
    });

    await live("deep_editor.multiline_split_and_join", async (s) => {
      await s.write("leftright" + KEY.LEFT.repeat(5) + KEY.SHIFT_ENTER + "middle" + KEY.CTRL_J);
      await s.waitForPredicate(
        () => s.vt.lines().some((line, i, all) => line.trimEnd() === " > left"
          && all[i + 1]?.trimEnd() === "   middle" && all[i + 2]?.trimEnd() === "   right"),
        "three distinct editor rows created by Shift+Enter and Ctrl+J",
      );
      assert(mock.requests.length === 0, "editor newline triggered submission");
      await s.write(KEY.BS);
      await exactPrompt(s, "left\nmiddleright");
    });

    await live("deep_editor.delete_and_yank_across_lines", async (s) => {
      await s.write("first" + KEY.CTRL_J + "second tail" + KEY.HOME + KEY.CTRL_W);
      await draft(s, "firstsecond tail", 8);
      await s.write(KEY.CTRL_Y);
      await s.waitForPredicate(
        () => s.vt.lines().some((line, i, all) => line.trimEnd() === " > first" && all[i + 1]?.trimEnd() === "   second tail"),
        "yank restores the newline killed at the start of line two",
      );
      await s.write(KEY.CTRL_RIGHT + KEY.ALT_D);
      await exactPrompt(s, "first\nsecond");
    });

    await live("deep_editor.model_overlay_preserves_multiline_draft", async (s) => {
      await s.write("draft first" + KEY.SHIFT_ENTER + "draft second" + KEY.HOME + KEY.CTRL_L);
      await s.waitForText("── Model Selector ─");
      await s.write("zzzz");
      await s.waitForText("No matching models");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Model Selector ─");
      await s.write("kept ");
      await s.waitForText("kept draft second");
      assert(mock.requests.length === 0, "overlay interaction submitted the draft");
      await exactPrompt(s, "draft first\nkept draft second");
    });

    await live("deep_editor.history_restores_draft_after_overlay", async (s) => {
      mock.pushTurn({ text: "HISTORY_READY" });
      await exactPromptAfterTyping(s, "saved prompt");
      await s.waitForText("↑55");
      await s.waitForIdlePrompt();
      await s.write("new draft" + KEY.CTRL_L);
      await s.waitForText("── Model Selector ─");
      await s.write(KEY.ESC);
      await draft(s, "new draft", 12);
      await s.write(KEY.UP);
      await draft(s, "new draft", 3);
      await s.write(KEY.UP);
      await draft(s, "saved prompt");
      await s.write(KEY.DOWN);
      await draft(s, "new draft", 3);
      await s.write(KEY.CTRL_C);
      await draft(s, "", 3);
      assert(s.exitCode === null && mock.requests.length === 1, "clearing a restored draft submitted or exited");
      await quitAndVerify(s);
    });

    await live("deep_editor.settings_theme_preview_cancel_and_commit", async (s) => {
      await s.write("/settings" + KEY.ENTER);
      await s.waitForText("Search settings...");
      await s.write("theme" + KEY.ENTER);
      await s.waitForText("── Theme Selector ─");
      await s.write(KEY.DOWN);
      await s.waitForText("→   light");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Theme Selector ─");
      await s.waitForText("── Settings ─");
      await s.waitForPredicate(
        () => s.vt.lines().some((line) => /^  → Theme +dark ▸ +$/.test(line)),
        "filtered settings restored, with dark after canceling light preview",
      );
      await s.write(KEY.ENTER);
      await s.waitForText("── Theme Selector ─");
      await s.write(KEY.DOWN);
      await s.waitForText("→   light");
      await s.write(KEY.ENTER);
      await s.waitForNoText("── Theme Selector ─");
      await s.waitForText("── Settings ─");
      await s.waitForPredicate(
        () => s.vt.lines().some((line) => /^  → Theme +light ▸ +$/.test(line)),
        "filtered settings restored, with light after committing the preview",
      );
      await s.write(KEY.ESC);
      await s.waitForNoText("── Settings ─");
      await draft(s, "", 3);
      assert(mock.requests.length === 0, "settings overlays reached the model server");
    });

    const sgrMouse = (button: number, x: number, y: number, release = false) =>
      "\x1b[<" + button + ";" + (x + 1) + ";" + (y + 1) + (release ? "m" : "M");

    const rowOf = (s: PtySession, text: string) => {
      const row = s.vt.lines().findIndex((line) => line.includes(text));
      assert(row >= 0, "no painted row for " + text);
      return row;
    };

    const clickRow = async (s: PtySession, text: string) => {
      await s.waitForText(text);
      const y = rowOf(s, text);
      await s.write(sgrMouse(0, 7, y) + sgrMouse(0, 7, y, true));
    };

    const openSelector = async (s: PtySession, command: string, title: string) => {
      await s.waitForIdlePrompt();
      await s.write(command);
      await draft(s, command);
      await s.write(KEY.ENTER);
      await s.waitForText("── " + title + " ─");
    };

    const modelRows = async (s: PtySession) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write("mock");
      await s.waitForPredicate(() => s.vt.lines().some((line) => /^  > mock +$/.test(line)), "painted model query");
      const rows = s.vt.lines().flatMap((line, y) => {
        const model = /(mock-model|mock-fast) \[local\]/.exec(line);
        return model ? [{ model: model[1], y, selected: line.startsWith("  →") }] : [];
      });
      assert(rows.length === 2, "expected two filtered models");
      return rows;
    };

    await live("parity2.mouse.transcript_fixed_wheel", async (s) => {
      mock.pushTurn({ text: Array.from({ length: 36 }, (_, i) => "WHEEL_" + i).join("\n") });
      await exactPromptAfterTyping(s, "Scroll this transcript");
      await s.waitForText("↑55");
      await s.write(sgrMouse(64, 8, 8));
      await s.waitForText("↑ 3 lines");
      await s.waitForNoText("WHEEL_35");
      await s.write(sgrMouse(64, 8, 8).repeat(2));
      await s.waitForText("↑ 9 lines");
      await s.write(sgrMouse(65, 8, 8).repeat(3));
      await s.waitForText("WHEEL_35");
      await s.waitForNoText("↑ 9 lines");
    });

    await live("parity2.mouse.model_row_press_then_activate", async (s) => {
      const rows = await modelRows(s);
      const fast = rows.find((row) => row.model === "mock-fast")!;
      if (fast.selected) {
        await s.write(KEY.DOWN);
        await s.waitForPredicate(() => /^  →.*mock-model \[local\]/m.test(s.vt.screenText()), "model selected before click");
      }
      const y = fast.y;
      await s.write(sgrMouse(0, 7, y));
      await s.waitForText("→   mock-fast");
      assert(s.vt.screenText().includes("── Model Selector ─"), "press activated before release");
      await s.write(sgrMouse(0, 7, y, true));
      await s.waitForText("Switched model to local/mock-fast");
      mock.pushTurn({ text: "Clicked model used" });
      await exactPromptAfterTyping(s, "Check the clicked model");
      assert(mock.requests[0].model === "mock-fast", "clicked model missing from request");
      await s.waitForText("Clicked model used");
    });

    await live("parity2.mouse.model_wheel_clamps", async (s) => {
      const [first, last] = await modelRows(s);
      await s.write(sgrMouse(65, 7, first.y).repeat(4));
      await s.waitForPredicate(() => s.vt.lines()[last.y].startsWith("  →"), "wheel stopped at last model");
      await s.write(sgrMouse(64, 7, first.y).repeat(4));
      await s.waitForPredicate(() => s.vt.lines()[first.y].startsWith("  →"), "wheel stopped at first model");
      await s.write(KEY.ENTER);
      await s.waitForText("Switched model to local/" + first.model);
    });

    await live("parity2.mouse.settings_scrolled_row_and_hover", async (s) => {
      await openSelector(s, "/settings", "Settings");
      const y = rowOf(s, "Search settings...");
      await s.write(sgrMouse(65, 7, y + 1).repeat(18));
      await s.waitForPredicate(() => !s.vt.lines().some((line) => line.includes("Theme") && line.includes("▸")), "settings scrolled past the first page");
      const rows = s.vt.lines();
      const target = rows.findIndex((line) => line.includes("Fullscreen wheel scrolling"));
      assert(target >= 0, "expected the wheel setting in the scrolled window");
      const before = rows.find((line) => line.startsWith("  → "));
      await s.write(sgrMouse(35, 7, target));
      await s.waitForStable();
      assert(s.vt.lines().includes(before!), "hover moved the selected setting");
      await clickRow(s, "Fullscreen wheel scrolling");
      await s.waitForText("Fullscreen wheel scrolling  5");
    });

    await live("parity2.mouse.settings_submenu_returns_parent_focus", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await s.write("theme");
      await s.waitForPredicate(() => s.vt.lines().some((line) => /^  > theme +$/.test(line)), "painted theme filter");
      await clickRow(s, "→ Theme");
      await s.waitForText("── Theme Selector ─");
      await clickRow(s, "light");
      await s.waitForNoText("── Theme Selector ─");
      await s.waitForText("light ▸");
      await s.write(KEY.ENTER);
      await s.waitForText("── Theme Selector ─");
      await s.write(KEY.ESC);
      await s.waitForText("light ▸");
    });

    await live("parity2.mouse.outside_restores_prompt", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write(sgrMouse(0, 7, 0) + sgrMouse(0, 7, 0, true));
      await s.waitForNoText("── Model Selector ─");
      mock.pushTurn({ text: "Prompt retained focus" });
      await exactPromptAfterTyping(s, "After outside click");
      await s.waitForText("Prompt retained focus");
      assert(mock.requests.length === 1, "outside click submitted a prompt");
    });

    await live("parity2.mouse.session_tree_click_and_back", async (s) => {
      mock.pushTurn({ text: "Mouse tree answer" });
      await exactPromptAfterTyping(s, "Mouse tree question");
      await s.waitForText("↑55");
      await openSelector(s, "/tree", "Session Tree");
      await clickRow(s, "user: Mouse tree question");
      await s.waitForText("── Summarize Branch? ─");
      await s.write(KEY.ESC);
      await s.waitForText("── Session Tree ─");
      assert(s.vt.lines().some((line) => line.startsWith("  → ") && line.includes("user: Mouse tree question")),
        "tree selection lost when returning from branch choices");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Session Tree ─");
      await s.waitForText("Mouse tree answer");
    });

    await live("parity2.mouse.split_wheel_report", async (s) => {
      const [first, last] = await modelRows(s);
      const report = sgrMouse(65, 7, first.y);
      await s.write(report.slice(0, -2));
      await sleep(75);
      assert(s.vt.lines()[first.y].startsWith("  →"), "incomplete report moved selection");
      await s.write(report.slice(-2));
      await s.waitForPredicate(() => s.vt.lines()[last.y].startsWith("  →"), "completed wheel report moved selection");
    });

    const prepareSkills = (env: IsolatedEnv) => {
      for (const name of ["brainstorm", "invent-deep-experiment-a", "research-idea", "to-sidecar"]) {
        const dir = join(env.agentDir, "skills", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), "---\nname: " + name + "\ndescription: Live completion fixture\n---\nUse this when requested.\n");
      }
    };

    await live("parity2.autocomplete.skill_bare_name_ranking", async (s) => {
      await s.write("/idea");
      await selected(s, "/skill:research-idea");
      const ranked = s.vt.lines().filter((line) => /^\s*│\s+\/skill:/.test(line));
      assert(ranked.findIndex((line) => line.includes("/skill:invent-deep-experiment-a")) > 0,
        "contiguous match must precede the scattered candidate");
      await s.write(KEY.TAB);
      await draft(s, "/skill:research-idea");
    }, 82, 32, prepareSkills);

    await live("parity2.autocomplete.ordinary_command_with_skills", async (s) => {
      await s.write("/mod");
      await selected(s, "/model");
      await s.write(KEY.ENTER);
      await s.waitForText("── Model Selector ─");
    }, 82, 32, prepareSkills);

    await live("parity2.autocomplete.leading_whitespace", async (s) => {
      await s.write("  /mod");
      await selected(s, "/model");
      await s.write(KEY.TAB);
      await draft(s, "  /model");
      assert(s.vt.cx === 12, "cursor did not land after the completed command and trailing space");
      await s.write(KEY.ENTER);
      await s.waitForText("── Model Selector ─");
    });

    await live("parity2.autocomplete.explicit_skill_query", async (s) => {
      await s.write("/skill:side");
      await selected(s, "/skill:to-sidecar");
      await s.write(KEY.TAB);
      await draft(s, "/skill:to-sidecar");
    }, 82, 32, prepareSkills);

    await live("parity2.autocomplete.skill_prefix", async (s) => {
      await s.write("/skill");
      await selected(s, "/skill:brainstorm");
      const order = s.vt.lines().filter((line) => /^\s*│\s+\/skill:/.test(line))
        .map((line) => line.match(/\/skill:[a-z-]+/)?.[0]);
      assert(order.join() === ["/skill:brainstorm", "/skill:invent-deep-experiment-a",
        "/skill:research-idea", "/skill:to-sidecar"].join(), "equal scores changed discovery order");
    }, 82, 32, prepareSkills);

    await live("parity2.autocomplete.fuzzy_shorthand_highlights_alignment", async (s) => {
      await s.write("/skbra");
      await selected(s, "/skill:brainstorm");
      const y = rowOf(s, "/skill:brainstorm");
      const x = s.vt.lines()[y].indexOf("/skill:brainstorm");
      const hits = s.vt.grid[y].slice(x, x + "/skill:brainstorm".length)
        .filter((cell) => cell.underline).map((cell) => cell.ch).join("");
      assert(hits === "skbra", "fuzzy highlight selected the wrong characters: " + hits);
    }, 82, 32, prepareSkills);

    await live("parity2.autocomplete.argument_hint_wrap", async (s) => {
      await s.write("/upgrade");
      await selected(s, "/upgrade");
      await s.waitForText("Marrow updates");
      const start = rowOf(s, "[check|list|rollback <ver>]");
      const end = rowOf(s, "Marrow updates");
      assert(end > start && s.vt.lines().slice(start, end + 1).every((line) => /^\s*│.*│\s*$/.test(line)),
        "wrapped hint escaped the completion frame");
    }, 40);

    const hyperlinkEnv = (env: IsolatedEnv) => { env.env.PI_HYPERLINKS = "1"; };
    const markdownTurn = async (s: PtySession, text: string) => {
      mock.pushTurn({ text });
      await exactPromptAfterTyping(s, "Render the formatting sample");
      await s.waitForText("↑55");
    };

    await live("parity2.markdown.blockquote_table", async (s) => {
      await markdownTurn(s, "> | City | Count |\n> | --- | ---: |\n> | 東京 | 42 |\n> | Oslo | 7 |\n\nAfter quoted table");
      const top = rowOf(s, "│ ┌");
      const bottom = rowOf(s, "│ └");
      const box = s.vt.lines().slice(top, bottom + 1);
      assert(box.length === 7 && box.every((line) => line.trimStart().startsWith("│ ")), "quote prefix or table divider missing");
      assert(box.some((line) => line.includes("東京") && line.includes("42 │")), "quoted cell text or alignment is wrong");
    }, 52);

    await live("parity2.markdown.table_row_dividers", async (s) => {
      await markdownTurn(s, "| Key | Value |\n| --- | --- |\n| First | A |\n| Second | B |");
      const y = rowOf(s, "First");
      assert(s.vt.lines()[y + 1].includes("├") && s.vt.lines()[y + 2].includes("Second"), "missing divider between data rows");
    }, 52);

    for (const [name, prefix, continuation] of [
      ["blockquote", "> ", "│ "],
      ["list", "- ", "  "],
      ["list_blockquote", "- > ", "  │ "],
    ] as const) {
      await live("parity2.markdown.osc8_wrapped_" + name, async (s) => {
        const url = "https://example.test/" + "opaque-target-".repeat(15);
        const label = "WrapLabel" + "abcdefghij".repeat(9);
        await markdownTurn(s, prefix + "[" + label + "](" + url + ")\n\nPlain after link");
        const start = rowOf(s, "WrapLabel");
        const end = rowOf(s, "Plain after link");
        let actual = "";
        let linkedRows = 0;
        for (let y = start; y < end; y++) {
          const linked = s.vt.grid[y].filter((cell) => cell.link === url && cell.width > 0);
          if (!linked.length) continue;
          if (y !== start) {
            const column = s.vt.grid[y].findIndex((cell) => cell.link === url);
            assert(s.vt.lines()[y].slice(column - continuation.length, column) === continuation,
              "link continuation lost its hanging prefix");
          }
          linkedRows++;
          actual += linked.map((cell) => cell.ch).join("");
        }
        assert(actual === label && linkedRows >= 2, "OSC 8 target affected width or disappeared on continuation");
        assert(s.vt.grid[end].every((cell) => !cell.link), "hyperlink leaked into text after the link");
        assert(!s.vt.screenText().includes("opaque-target"), "OSC target appeared as visible text");
      }, 44, 32, hyperlinkEnv);
    }

    await live("parity2.markdown.osc8_fallback_target", async (s) => {
      const url = "https://example.test/fallback";
      await markdownTurn(s, "[Described target](" + url + ")");
      await s.waitForText("Described target (" + url + ")");
      assert(!s.vt.rawLog.includes("\x1b]8;;" + url), "fallback emitted OSC 8 despite disabled capability");
    }, 70, 32, (env) => { env.env.PI_HYPERLINKS = "0"; });

    await live("parity2.markdown.singleton_regional_indicator", async (s) => {
      const edge = "a".repeat(41);
      await markdownTurn(s, edge + "🇨Z\n\nFlag tail");
      const row = rowOf(s, edge);
      assert(s.vt.lines()[row].trim() === edge && s.vt.lines()[row + 1].trim() === "🇨Z",
        "partial flag did not wrap as a two-column grapheme");
    }, 44);

    await live("parity2.markdown.cyrillic_combining_columns", async (s) => {
      const text = "a".repeat(41) + "и\u0483";
      await markdownTurn(s, text + "Z\n\nCyrillic tail");
      const row = rowOf(s, text);
      assert(s.vt.lines()[row].trim() === text && s.vt.lines()[row + 1].trim() === "Z",
        "combining Cyrillic mark consumed a column or split from its base");
    }, 44);

    await live("parity2.markdown.outer_tilde_fence", async (s) => {
      await markdownTurn(s, "~~~~md\n```js\nconst inside = true;\n```\nStill in outer fence\n~~~~\n\nFence tail");
      const start = rowOf(s, "```md");
      const tail = rowOf(s, "Fence tail");
      const contents = s.vt.lines().slice(start, tail).map((line) => line.trim()).filter(Boolean);
      assert(contents.join("\n") === "```md\n```js\nconst inside = true;\n```\nStill in outer fence\n```",
        "inner backticks closed the outer tilde fence");
    }, 58);

    await live("parity2.markdown.thematic_break_spacing", async (s) => {
      await markdownTurn(s, "Before rule\n\n---\nAfter rule");
      const after = rowOf(s, "After rule");
      assert(s.vt.lines()[after - 1].trim() === "" && /─{8,}/.test(s.vt.lines()[after - 2]),
        "divider did not leave one blank row before the next paragraph");
    }, 52);

    await live("parity2.markdown.strike_wrap_does_not_bleed", async (s) => {
      const strike = "StrikeStart" + "abcdefghij".repeat(10);
      await markdownTurn(s, "~~" + strike + "~~ PlainSame\n\nPlainTail");
      const start = rowOf(s, "StrikeStart");
      const end = rowOf(s, "PlainTail");
      const marked = s.vt.grid.slice(start, end).flatMap((row) => row.filter((cell) => cell.strike).map((cell) => cell.ch)).join("");
      assert(marked === strike, "strikethrough did not survive wrapping cleanly");
      assert(s.vt.grid[end].every((cell) => !cell.strike), "strikethrough leaked into the next paragraph");
    }, 46);

    await live("parity2.input.split_csi_in_many_writes", async (s) => {
      await s.write("abcd\x1b[");
      await draft(s, "abcd");
      await s.write("1;");
      await sleep(35);
      await s.write("1");
      await sleep(35);
      await s.write("D" + "!");
      await exactPrompt(s, "abc!d");
    });

    await live("parity2.input.kitty_releases_do_not_submit_or_duplicate", async (s) => {
      await s.write("\x1b[104;1:1u\x1b[104;1:3u\x1b[105;1:1u\x1b[105;1:3u\x1b[13;1:3u");
      await draft(s, "hi");
      assert(mock.requests.length === 0, "Kitty Enter release submitted input");
      await exactPrompt(s, "hi");
    });

    await live("parity2.input.kitty_duplicate_across_writes", async (s) => {
      await s.write("Start \x1b[224uà\x1b[64u");
      await draft(s, "Start à@");
      await s.write("@");
      await s.write("z");
      await exactPrompt(s, "Start à@z");
    });

    await live("parity2.input.kitty_repeat_and_distinct_raw", async (s) => {
      await s.write("\x1b[97;1:1u\x1b[97;1:2ub\x1b[97;1:3u");
      await exactPrompt(s, "aab");
    });

    await live("parity2.input.rapid_consecutive_pastes", async (s) => {
      const bracket = (text: string) => KEY.PASTE_START + text + KEY.PASTE_END;
      await s.write("pre " + bracket("one") + bracket(" two\nthree") + bracket(" four") + " end");
      await s.waitForText("three four end");
      assert(mock.requests.length === 0, "batched pastes submitted input");
      await exactPrompt(s, "pre one two\nthree four end");
    });

    await live("parity2.input.split_paste_markers_and_crlf", async (s) => {
      await s.write("pre\x1b[20");
      await draft(s, "pre");
      for (const chunk of ["0~A\r", "\nB\r", "C\x1b[", "201", "~post"]) {
        await s.write(chunk);
        await sleep(30);
      }
      await s.waitForText("Cpost");
      await exactPrompt(s, "preA\nB\nCpost");
    });

    await live("parity2.input.session_tree_stacked_focus", async (s) => {
      mock.pushTurn({ text: "Stacked tree turn" });
      await exactPromptAfterTyping(s, "Stacked tree original");
      await s.waitForText("↑55");
      await openSelector(s, "/tree", "Session Tree");
      await s.write("original" + KEY.ENTER);
      await s.waitForText("── Summarize Branch? ─");
      await s.write(KEY.DOWN.repeat(2) + KEY.ENTER);
      await s.waitForText("── Summarize with Custom Prompt ─");
      await s.write("custom draft" + KEY.ESC);
      await s.waitForText("── Summarize Branch? ─");
      await s.write(KEY.ESC);
      await s.waitForText("── Session Tree ─");
      assert(s.vt.lines().some((line) => /^  > original +$/.test(line)), "tree filter lost its focus or text");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Session Tree ─");
      await draft(s, "");
      assert(mock.requests.length === 1, "canceling nested prompts sent a request");
    });
    const click = (s: PtySession, x: number, y: number) =>
      s.write(sgrMouse(0, x, y) + sgrMouse(0, x, y, true));

    const assertSyncFrames = (s: PtySession, offset: number) => {
      const frames = [...s.vt.rawLog.slice(offset).matchAll(/\x1b\[\?2026([hl])/g)];
      assert(frames.length >= 2 && frames.length % 2 === 0, "missing synchronized output boundary");
      assert(frames.every((frame, i) => frame[1] === (i % 2 === 0 ? "h" : "l")),
        "nested synchronized frame or unmatched frame close");
    };

    await live("parity3.mouse.prompt_single_line", async (s) => {
      await s.write("hello");
      await draft(s, "hello", 8);
      await click(s, 5, rowOf(s, "> hello"));
      await draft(s, "hello", 5);
      await s.write("X");
      await exactPrompt(s, "heXllo");
    });

    await live("parity3.mouse.prompt_wide_cells", async (s) => {
      await s.write("a東京👩‍💻z");
      await draft(s, "a東京👩‍💻z", 11);
      await click(s, 9, rowOf(s, "> a東京"));
      await draft(s, "a東京👩‍💻z", 8);
      await s.write("X");
      await click(s, 11, rowOf(s, "> a東京"));
      await draft(s, "a東京X👩‍💻z", 11);
      await s.write("Y");
      await exactPrompt(s, "a東京X👩‍💻Yz");
    });

    await live("parity3.mouse.prompt_wrapped_wide_line", async (s) => {
      const prefix = "a".repeat(24);
      const second = "界".repeat(4) + "👩‍💻Z";
      await s.write(prefix + second + KEY.SHIFT_ENTER + "tail");
      const y = await s.waitForText(second).then(() => rowOf(s, second));
      assert(y === rowOf(s, prefix) + 1, "wide continuation was split or misplaced");
      await click(s, 13, y);
      await s.waitForPredicate(() => s.vt.cx === 13 && s.vt.cy === y, "cursor after wrapped emoji");
      await s.write("!");
      await exactPrompt(s, prefix + "界".repeat(4) + "👩‍💻!Z\ntail");
    }, 28, 24);

    await live("parity3.mouse.prompt_window_and_drag_copy", async (s) => {
      const text = ["zero", "first", "second", "third", "fourth", "a界👩‍💻z", "tail"].join("\n");
      await s.write(KEY.PASTE_START + text + KEY.PASTE_END);
      await s.waitForText("↑ 2 more");
      const y = rowOf(s, "a界👩‍💻z");
      const start = s.vt.rawLog.length;
      await s.write(sgrMouse(0, 4, y) + sgrMouse(32, 7, y) + sgrMouse(3, 7, y, true));
      const copy = "\x1b]52;c;" + Buffer.from("界👩‍💻").toString("base64") + "\x07";
      await s.waitForPredicate(() => s.vt.rawLog.slice(start).includes(copy), "grapheme-snapped OSC 52 selection");
      const highlighted = () => s.vt.grid[y].filter((cell) => cell.reverse && cell.width > 0).map((cell) => cell.ch).join("");
      assert(highlighted() === "界👩‍💻", "reverse video did not mark exactly the copied graphemes");
      await s.write("!");
      await s.waitForText("tail!");
      await exactPrompt(s, text + "!");
    }, 62, 15);

    await live("parity3.mouse.selection_without_automatic_copy", async (s) => {
      await s.write("hello world");
      await draft(s, "hello world");
      const y = rowOf(s, "> hello world");
      const rawOffset = s.vt.rawLog.length;
      await s.write(sgrMouse(0, 3, y) + sgrMouse(32, 7, y) + sgrMouse(0, 7, y, true));
      await s.waitForPredicate(() => s.vt.grid[y].slice(3, 8).every((cell) => cell.reverse),
        "selection remains visible when automatic copy is disabled");
      assert(!s.vt.rawLog.slice(rawOffset).includes("\x1b]52;"), "automatic clipboard copy was enabled");
      await s.write(KEY.CTRL_C);
      const copy = "\x1b]52;c;" + Buffer.from("hello").toString("base64") + "\x07";
      await s.waitForPredicate(() => s.vt.rawLog.slice(rawOffset).includes(copy), "manual copy of the selected text");
      await exactPrompt(s, "hello world");
    }, 80, 26, (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({
        theme: "dark", fullscreenCopyOnSelect: false,
      }));
    });

    await live("parity3.mouse.thinking", async (s) => {
      await openSelector(s, "/thinking", "Thinking Level");
      const y = s.vt.lines().findIndex((line) => /^ +low +$/.test(line));
      assert(y >= 0, "low thinking choice is missing");
      await s.write(sgrMouse(0, 7, y));
      await s.waitForPredicate(() => /^  → +low +$/.test(s.vt.lines()[y]), "pressed thinking choice");
      await s.write(sgrMouse(0, 7, y, true));
      await s.waitForNoText("── Thinking Level ─");
      await exactPromptAfterTyping(s, "Use the selected thinking level");
      assert(mock.requests[0].body.reasoning_effort === "low", "clicked thinking level did not reach the model");
    });

    await live("parity3.mouse.scoped_models", async (s) => {
      await openSelector(s, "/scoped-models", "Scoped Models (Ctrl+P)");
      await s.write("mock-fast");
      const getRow = () => s.vt.lines().find((line) => line.startsWith("  →") && line.includes("mock-fast"));
      await s.waitForPredicate(() => !!getRow(), "scoped model search result");
      const before = getRow()!;
      await clickRow(s, before.trim());
      await s.waitForPredicate(() => !!getRow() && getRow() !== before, "clicked model checkbox changed");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Scoped Models");
    });

    await live("parity3.mouse.resume_session", async (s) => {
      mock.pushTurn({ text: "Saved reply for resume" });
      await exactPromptAfterTyping(s, "Saved question for resume");
      await s.waitForText("↑55");
      await s.waitForIdlePrompt();
      await s.waitForStable();
      await s.write("/name Clickable Session");
      await draft(s, "/name Clickable Session");
      await s.write(KEY.ENTER);
      await s.waitForText("Session name set to: Clickable Session");
      await s.write("/new" + KEY.ENTER);
      await s.waitForNoText("Saved reply for resume");
      await openSelector(s, "/resume", "Resume Session (Current Folder)");
      await clickRow(s, "Clickable Session");
      await s.waitForNoText("── Resume Session");
      await s.waitForText("Saved reply for resume");
    });

    await live("parity3.mouse.fork_session", async (s) => {
      mock.pushTurn({ text: "First fork answer" });
      await exactPromptAfterTyping(s, "First fork question");
      await s.waitForText("↑55");
      await s.waitForIdlePrompt();
      await s.waitForStable();
      mock.pushTurn({ text: "Second fork answer" });
      await s.write("Second fork question");
      await draft(s, "Second fork question");
      await s.write(KEY.ENTER);
      await s.waitForText("Second fork answer");
      await s.waitForIdlePrompt();
      await openSelector(s, "/fork", "Fork Session");
      const y = s.vt.lines().findIndex((line) => /^ {4}First fork question +$/.test(line));
      const target = y >= 0 ? y : s.vt.lines().findIndex((line) => /^  → First fork question +$/.test(line));
      assert(target >= 0, "first fork row is missing");
      await click(s, 9, target);
      await s.waitForText("Forked into new session");
      await s.waitForNoText("Second fork answer");
    });

    await live("parity3.mouse.login", async (s) => {
      await openSelector(s, "/login", "Provider Login");
      await s.write("local");
      await clickRow(s, "local [API key]");
      await s.waitForText("── Login: local ─");
      await s.write("test-credential");
      await s.waitForText("••••");
      assert(!s.vt.rawLog.includes("test-credential"), "login showed the typed key");
    });

    await live("parity3.mouse.logout", async (s, env) => {
      await openSelector(s, "/logout", "Provider Logout");
      await clickRow(s, "local [local]");
      await s.waitForText("Logged out of local");
      assert(!Object.hasOwn(JSON.parse(readFileSync(join(env.agentDir, "auth.json"), "utf8")), "local"),
        "clicked logout left the stored credential");
    }, 80, 26, (env) => {
      writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({
        fixture: { type: "api_key", key: "other-test-key" },
        local: { type: "api_key", key: "test-key" },
      }), { mode: 0o600 });
    });

    await live("parity3.autocomplete.indented_model_argument", async (s) => {
      await s.write("  /model mock-f");
      await selected(s, "local/mock-fast");
      await s.write(KEY.TAB);
      const completed = "  /model local/mock-fast";
      await draft(s, completed, 3 + completed.length);
      assert(mock.requests.length === 0, "Tab executed the command");
      await s.write(KEY.ENTER);
      await s.waitForText("Switched model to local/mock-fast");
      await exactPromptAfterTyping(s, "Use the completed model argument");
      assert(mock.requests[0].model === "mock-fast", "completed model argument was ignored");
    });

    for (const [kind, input, expected, file] of [
      ["leading_hyphens", "Attach @--in", "Attach @--input.txt", "--input.txt"],
      ["regex_metacharacters", "Attach @report[2]+", "Attach @report[2]+.txt", "report[2]+.txt"],
      ["cjk_filename", "Attach @東京@", "Attach @東京@案.md", "東京@案.md"],
      ["symlink_file", "Attach @alias", "Attach @alias.txt", "alias.txt"],
      ["symlink_directory", "read linkdir/ins", "read linkdir/inside.txt", "linkdir/inside.txt"],
    ] as const) {
      await live("parity3.autocomplete." + kind, async (s) => {
        await s.write(input + KEY.TAB);
        const suffix = input.startsWith("Attach ") ? " " : "";
        await draft(s, expected, 3 + strDisplayWidth(expected + suffix));
        await exactPrompt(s, expected + suffix);
      }, 78, 24, (env) => {
        if (kind === "symlink_file") {
          symlinkSync("README.md", join(env.cwd, file));
        } else if (kind === "symlink_directory") {
          const outside = join(env.root, "external");
          mkdirSync(outside);
          writeFileSync(join(outside, "inside.txt"), "Linked directory fixture\n");
          symlinkSync(outside, join(env.cwd, "linkdir"), "dir");
        } else {
          writeFileSync(join(env.cwd, file), "Path completion fixture\n");
        }
      });
    }

    const makeSymlinkDirectory = (env: IsolatedEnv) => {
      const outside = join(env.root, "external");
      mkdirSync(outside);
      writeFileSync(join(outside, "shared-note.txt"), "Linked directory fixture\n");
      mkdirSync(join(env.cwd, "ordinary"));
      writeFileSync(join(env.cwd, "ordinary", "shared-note.txt"), "Ordinary directory fixture\n");
      symlinkSync(outside, join(env.cwd, "linkdir"), "dir");
    };

    await live("parity3.autocomplete.fuzzy_follows_symlink_directory", async (s) => {
      await s.write("Attach @shared");
      await s.waitForText("ordinary/shared-note.txt");
      await s.waitForText("linkdir/shared-note.txt");
      await s.write(KEY.ESC + KEY.CTRL_U + "@linkdir/shared" + KEY.TAB);
      await draft(s, "@linkdir/shared-note.txt");
      await exactPrompt(s, "@linkdir/shared-note.txt ");
    }, 82, 26, makeSymlinkDirectory);

    await live("parity3.autocomplete.symlink_directory_by_name", async (s) => {
      await s.write("Attach @linkdir");
      await s.waitForText("linkdir/");
      await s.write(KEY.TAB);
      await draft(s, "Attach @linkdir/", 3 + "Attach @linkdir/".length);
      await s.write("shared" + KEY.TAB);
      await draft(s, "Attach @linkdir/shared-note.txt");
      await exactPrompt(s, "Attach @linkdir/shared-note.txt ");
    }, 82, 26, makeSymlinkDirectory);

    const wheelHistory = Array.from({ length: 75 }, (_, i) => "VIEW_" + String(i).padStart(2, "0")).join("\n");

    await live("parity3.viewport.wheel_setting_changes_distance", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await s.write("wheel");
      await clickRow(s, "Fullscreen wheel scrolling  3");
      await s.waitForText("Fullscreen wheel scrolling  5");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Settings ─");
      mock.pushTurn({ text: wheelHistory });
      await exactPromptAfterTyping(s, "Check fixed wheel distance");
      await s.waitForText("VIEW_74");
      await s.write(sgrMouse(64, 8, 8).repeat(2));
      await s.waitForText("↑ 10 lines");
      await s.write(sgrMouse(65, 8, 8));
      await s.waitForText("↑ 5 lines");
      await s.write(sgrMouse(72, 8, 8));
      await s.waitForText("↑ 30 lines");
    });

    await live("parity3.viewport.auto_wheel_burst_and_direction", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await s.write("wheel");
      await s.waitForText("Fullscreen wheel scrolling  3");
      await s.write(KEY.ENTER.repeat(3));
      await s.waitForText("Fullscreen wheel scrolling  auto");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Settings ─");
      mock.pushTurn({ text: wheelHistory });
      await exactPromptAfterTyping(s, "Check automatic wheel distance");
      await s.waitForText("VIEW_74");
      await s.write(sgrMouse(64, 8, 8).repeat(4));
      await s.waitForText("↑ 4 lines");
      await s.write(sgrMouse(65, 8, 8));
      await s.waitForText("↑ 3 lines");
      await sleep(230);
      await s.write(sgrMouse(65, 8, 8));
      await s.waitForText("↑ 2 lines");
    });

    await live("parity3.viewport.auto_wheel_accelerates", async (s) => {
      mock.pushTurn({ text: wheelHistory });
      await exactPromptAfterTyping(s, "Check a fast wheel gesture");
      await s.waitForText("VIEW_74");
      await s.write(sgrMouse(64, 8, 8));
      await sleep(35);
      await s.write(sgrMouse(64, 8, 8));
      await s.waitForPredicate(() => /↑ [3-7] lines/.test(s.vt.screenText()), "second notch accelerated");
    }, 82, 26, (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
    });

    await live("parity3.viewport.page_jump_and_resume_stream", async (s) => {
      const rawOffset = s.vt.rawLog.length;
      mock.pushTurn({ chunks: [wheelHistory, "\nSTREAM_CHUNK_TWO", "\nSTREAM_CHUNK_THREE"], chunkDelayMs: 900 });
      await exactPromptAfterTyping(s, "Stream a scrollable answer");
      await s.waitForText("VIEW_74");
      await s.write(KEY.PGUP);
      await s.waitForText("↑ 13 lines");
      const anchor = s.vt.screenText().match(/VIEW_\d+/)?.[0];
      assert(anchor && anchor !== "VIEW_74", "PageUp did not leave the tail");
      await s.waitForText("↑ 14 lines");
      await s.waitForText(anchor);
      await s.waitForNoText("STREAM_CHUNK_TWO");
      await s.write("\x1b[1;5F");
      await s.waitForText("STREAM_CHUNK_TWO");
      await s.waitForText("STREAM_CHUNK_THREE");
      await s.waitForText("↑55");
      await s.waitForStable();
      assertSyncFrames(s, rawOffset);
    }, 66, 22);

    for (const [kind, cols] of [["read", 30], ["edit", 34]] as const) {
      await live("parity3.viewport.narrow_tool_" + kind, async (s, env) => {
        const old = "BEFORE_" + "界👩‍💻abcdefghij".repeat(4) + "_OLD";
        const replacement = "AFTER_" + "界👩‍💻abcdefghij".repeat(4) + "_NEW";
        writeFileSync(join(env.cwd, "wide.txt"), old + "\n");
        const args = kind === "read" ? { path: "wide.txt" } : {
          path: "wide.txt", edits: [{ oldText: old, newText: replacement }],
        };
        mock.pushTurn({ toolCalls: [{ id: "wide_tool", name: kind, args }] });
        mock.pushTurn({ text: "WIDE_TOOL_DONE" });
        await exactPromptAfterTyping(s, "Render long tool output");
        await s.waitForText("WIDE_TOOL_DONE");
        await s.waitForIdlePrompt();
        await s.waitForStable();
        await s.write("\x0f");
        await s.waitForText(kind === "read" ? "BEFORE_" : "AFTER_");
        const hasPart = (part: string) => s.vt.lines().some((row) => row.includes(part));
        assert(hasPart(kind === "read" ? "_OLD" : "_NEW"), "last wrapped tool characters are missing");
        if (kind === "edit") {
          assert(readFileSync(join(env.cwd, "wide.txt"), "utf8") === replacement + "\n", "edit fixture did not execute");
          assert(hasPart("BEFORE_") && hasPart("_OLD"), "removed diff row was lost when wrapping");
        }
      }, cols, 38);
    }

    await live("parity3.render.ansi_osc8_wide_wrap", async (s) => {
      const label = "Link" + "界👩‍💻abcdefghij".repeat(6);
      const url = "https://example.test/width";
      const rawOffset = s.vt.rawLog.length;
      await markdownTurn(s, "[**" + label + "**](" + url + ")\n\nNormal tail");
      const linked = s.vt.grid.flatMap((row) => row.filter((cell) => cell.link === url && cell.width > 0));
      assert(linked.map((cell) => cell.ch).join("") === label, "wide linked label was clipped or split");
      assert(linked.every((cell) => cell.bold), "ANSI styling was lost on a wrapped hyperlink");
      const tail = s.vt.grid[rowOf(s, "Normal tail")];
      assert(tail.every((cell) => !cell.link && !cell.bold), "link or styling leaked to unstyled text");
      await s.waitForStable();
      assertSyncFrames(s, rawOffset);
    }, 33, 24, hyperlinkEnv);

    await live("parity3.render.overlay_truncates_mixed_width", async (s) => {
      const prefix = "Named ";
      const prompt = prefix + "東京👩‍💻".repeat(9);
      await exactPromptAfterTyping(s, prompt);
      await s.waitForText("↑55");
      await s.waitForIdlePrompt();
      await s.waitForStable();
      await openSelector(s, "/resume", "Resume Session (Current Folder)");
      await s.waitForText(prefix);
      await reflow(s, 23, 10, "Resume Session");
      const y = s.vt.lines().findIndex((line) => line.startsWith("  →") && line.includes(prefix));
      assert(y >= 0, "mixed-width row disappeared after overlay clamping");
      assert(s.vt.lines()[y].trimEnd() === "  → Named 東京👩‍💻東京",
        "overlay skipped or split a wide grapheme instead of keeping the contiguous prefix");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Resume Session");
    });

    await live("parity3.render.thinking_overlay_height_clamp", async (s) => {
      await openSelector(s, "/thinking", "Thinking Level");
      await reflow(s, 23, 8, "Thinking Level");
      assert(s.vt.lines().some((line) => /^  → +.*\S/.test(line)),
        "selected thinking row disappeared at minimum overlay height");
      await s.write(KEY.DOWN.repeat(4));
      await s.waitForPredicate(() => s.vt.lines().some((line) => /^  → +high +$/.test(line)),
        "scrolled selection stays visible");
      await clickRow(s, "→   high");
      await exactPromptAfterTyping(s, "Check high thinking");
      assert(mock.requests[0].body.reasoning_effort === "high", "resized click selected a hidden row");
    });

    for (const [kind, initial, keys, expected] of [
      ["ctrl_u_multiline", "line1\nline2\nline3", KEY.CTRL_U.repeat(5), "line1\nline2\nline3"],
      ["ctrl_w_coalesces", "one two three", KEY.CTRL_W.repeat(3), "one two three"],
      ["alt_backspace", "one two three", "\x1b\x7f".repeat(3), "one two three"],
      ["ctrl_k_newline", "ab\ncd", KEY.UP + KEY.CTRL_E + KEY.CTRL_K.repeat(2), "ab\ncd"],
    ] as const) {
      await live("parity3.editor.kill_ring_" + kind, async (s) => {
        await s.write(KEY.PASTE_START + initial + KEY.PASTE_END);
        await s.waitForText(initial.split("\n").at(-1)!);
        await s.write(keys);
        if (kind === "ctrl_k_newline") await draft(s, "ab");
        else await draft(s, "");
        await s.write(KEY.CTRL_Y);
        await s.waitForText(expected.split("\n").at(-1)!);
        await exactPrompt(s, expected);
      });
    }

    await live("parity3.editor.alt_word_navigation_cjk", async (s) => {
      await s.write("hi 東京！！ ok");
      await draft(s, "hi 東京！！ ok", 17);
      await s.write(KEY.ALT_B.repeat(3));
      await draft(s, "hi 東京！！ ok", 6);
      await s.write(KEY.ALT_F.repeat(2) + "X");
      await draft(s, "hi 東京！！X ok");
      await exactPrompt(s, "hi 東京！！X ok");
    });

    // keys.test.ts, stdin-buffer.test.ts, and input.test.ts
    for (const [name, input, expected] of [
      ["kitty_shifted_printable", "\x1b[99:67:99;2u", "C"],
      ["xterm_shifted_printable", "\x1b[27;2;69~", "E"],
      ["xterm_shift_enter", "one\x1b[27;2;13~two", "one\ntwo"],
      ["kitty_ctrl_latin_codepoint", "abc\x1b[97::113;5uX", "Xabc"],
      ["kitty_ctrl_base_layout", "abc\x1b[1092::97;5uX", "Xabc"],
      ["xterm_ctrl_right", "one two" + KEY.HOME + "\x1b[1;5C!", "one! two"],
      ["kitty_shift_backspace", "ab\x1b[127;2u!", "a!"],
      ["shift_delete", "abc" + KEY.HOME + "\x1b[3;2~X", "Xbc"],
    ] as const) {
      await live("parity4.input." + name, async (s) => {
        await s.write(input);
        await exactPrompt(s, expected);
      });
    }

    for (const [name, sequence] of [["kitty", "\x1b[127;5u"], ["xterm", "\x1b[27;5;127~"]] as const) {
      await live("parity4.input." + name + "_ctrl_backspace_binding", async (s) => {
        await s.write("one two" + KEY.BS);
        await draft(s, "one tw");
        await s.write(sequence);
        await draft(s, "");
        await exactPromptAfterTyping(s, "fresh input");
      }, 80, 26, (env) => {
        writeFileSync(join(env.agentDir, "keybindings.json"), JSON.stringify({ "app.clear": "ctrl+backspace" }));
      });
    }

    for (const [name, character] of [["two", "é"], ["three", "界"], ["four", "🙂"]] as const) {
      await live("parity4.input.split_utf8_" + name, async (s) => {
        const bytes = Buffer.from(character);
        const pasted = name === "four";
        await s.write("start " + (pasted ? KEY.PASTE_START : ""));
        await draft(s, "start");
        for (const byte of bytes) {
          await s.write(Uint8Array.of(byte));
          await sleep(35);
        }
        await s.write((pasted ? KEY.PASTE_END : "") + " end");
        await draft(s, "start " + character + " end");
        await exactPrompt(s, "start " + character + " end");
      });
    }

    for (const [name, sequence] of [["kitty", "\x1b[9;2u"], ["xterm", "\x1b[27;2;9~"]] as const) {
      await live("parity4.input." + name + "_shift_tab", async (s) => {
        await s.write("draft" + sequence);
        await s.waitForText("local/mock-model · minimal");
        await exactPrompt(s, "draft");
        assert(mock.requests[0].body.reasoning_effort === "minimal", "Shift+Tab did not cycle thinking");
      });
    }

    await live("parity4.input.delayed_terminal_reply", async (s) => {
      await s.write("before\x1b]4;1;");
      await draft(s, "before");
      await sleep(240);
      await s.write("rgb:eaea/6c6c/6d6d\x07after");
      await draft(s, "beforeafter");
      await exactPrompt(s, "beforeafter");
    });

    await live("parity4.input.unmodified_backspace_is_not_word_kill", async (s) => {
      await s.write("one two" + KEY.BS + KEY.CTRL_Y);
      await exactPrompt(s, "one tw");
    });

    await live("parity4.input.ctrl_home_end_scroll_transcript", async (s) => {
      const lines = Array.from({ length: 45 }, (_, i) => `CTRL_NAV_${i}`).join("\n");
      await markdownTurn(s, lines);
      await s.waitForText("CTRL_NAV_44");
      await s.write("\x1b[1;5H");
      await s.waitForNoText("CTRL_NAV_44");
      await s.waitForText("CTRL_NAV_0");
      await s.write("\x1b[1;5F");
      await s.waitForText("CTRL_NAV_44");
      await s.waitForNoText("CTRL_NAV_0");
    }, 64, 22);

    await live("parity4.input.kitty_cyrillic_clear", async (s) => {
      await s.write("draft");
      await draft(s, "draft");
      await s.write("\x1b[1089::99;5u");
      await draft(s, "");
      await exactPromptAfterTyping(s, "new draft");
    });

    await live("parity4.input.kitty_keypad_printables", async (s) => {
      await s.write("Keypad " + [57399, 57400, 57409, 57410, 57411, 57412, 57413, 57415, 57416]
        .map((key) => `\x1b[${key}u`).join(""));
      await exactPrompt(s, "Keypad 01./*-+=,");
    });

    await live("parity4.input.kitty_keypad_navigation", async (s) => {
      await s.write("abc" + "\x1b[57417u" + "\x1b[57426u" + "\x1b[57423u" + "X");
      await s.write("\x1b[57424u" + "Y");
      await exactPrompt(s, "XabY");
    });

    await live("parity4.input.kitty_unmapped_function_keys", async (s) => {
      await s.write("one\x1b[57376u\x1b[57398;2u\x1b[57382utwo");
      await draft(s, "onetwo");
      await exactPrompt(s, "onetwo");
    });

    await live("parity4.input.legacy_double_bracket_page_up", async (s) => {
      await markdownTurn(s, Array.from({ length: 32 }, (_, i) => `PAGE_${i}`).join("\n"));
      await s.waitForText("PAGE_31");
      await s.write("\x1b[[5~");
      await s.waitForText(" lines");
      await s.waitForNoText("PAGE_31");
      await s.write(KEY.PGDN.repeat(3));
      await s.waitForText("PAGE_31");
    }, 65, 21);

    await live("parity4.input.ctrl_j_is_a_newline", async (s) => {
      await s.write("first" + KEY.CTRL_J + "second");
      await s.waitForText("second");
      assert(mock.requests.length === 0, "Ctrl+J submitted the draft");
      await exactPrompt(s, "first\nsecond");
    });

    await live("parity4.input.ctrl_p_cycles_model_with_history_available", async (s) => {
      await exactPromptAfterTyping(s, "Saved prompt history");
      await s.waitForText("↑55");
      await s.waitForIdlePrompt();
      await s.waitForStable();
      await s.write("keep draft");
      await draft(s, "keep draft");
      await s.write(KEY.CTRL_P);
      await s.waitForText("local/mock-fast");
      await draft(s, "keep draft");
      await exactPrompt(s, "keep draft", 2);
      assert(mock.requests[1].model === "mock-fast", "Ctrl+P browsed history instead of changing the model");
    });

    await live("parity4.input.undo_evicts_oldest_edits", async (s) => {
      await s.write("prefix" + (KEY.PASTE_START + "." + KEY.PASTE_END).repeat(105));
      await s.waitForPredicate(() => s.vt.lines().filter((line) => /^[ >]*prefix\.+ *$|^ +\.+ *$/.test(line))
        .reduce((count, line) => count + (line.match(/\./g)?.length ?? 0), 0) === 105,
        "all 105 separate edits reached the composer");
      await s.write(KEY.CTRL_UNDERSCORE.repeat(102));
      await draft(s, "prefix.....");
      await exactPrompt(s, "prefix.....");
    }, 70, 26);

    await live("parity4.input.yank_pop_stops_after_cursor_move", async (s) => {
      await s.write("first" + KEY.CTRL_W + "second" + KEY.CTRL_W + "ab");
      await s.write(KEY.LEFT + KEY.CTRL_Y + KEY.ALT_Y);
      await draft(s, "afirstb");
      await s.write(KEY.LEFT + KEY.ALT_Y);
      await exactPrompt(s, "afirstb");
    });

    // markdown.test.ts and latex.test.ts
    for (const [name, source, rendered] of [
      ["math_inline_delimiters", String.raw`Map $\mathbb{C}^3$ then \(x \to \infty\).`, ["Map ℂ³ then x → ∞."]],
      ["math_display_dollars", "\n$$\n" + String.raw`\frac{a+b}{c+d}` + "\n$$", ["a+b", "─", "c+d"]],
      ["math_display_brackets", "\\[\n" + String.raw`x \neq 0` + "\n\\]", ["x ≠ 0"]],
      ["math_matrix", "\n$$\n" + String.raw`\begin{pmatrix}1&2\\3&4\end{pmatrix}` + "\n$$", ["⎛", "1", "2", "3", "4", "⎠"]],
      ["math_in_table", "| Form |\n| --- |\n| $x^2$ |", ["│ x²", "└"]],
      ["math_currency_and_shell", "Costs $5 and $10. Set `$HOME`.", ["Costs $5 and $10.", "$HOME"]],
      ["math_inside_fence_is_literal", "```text\n$$\n\\frac{a}{b}\n$$\n```", [String.raw`\frac{a}{b}`, "$$"]],
      ["math_unsupported_is_literal", String.raw`Unknown $\unknown{x}$ remains.`, [String.raw`$\unknown{x}$`]],
      ["math_orphan_before_table", "$$\nOrphan opener\n\n| City |\n| --- |\n| Oslo |", ["$$", "│ Oslo", "└"]],
      ["comment_does_not_hide_following_text", "First <!-- hidden sentinel --> second\n\nThird", ["First", "second", "Third"]],
    ] as const) {
      await live("parity4.markdown." + name, async (s) => {
        await markdownTurn(s, "Markdown start\n\n" + source + "\n\nMarkdown end");
        const body = s.vt.lines().slice(rowOf(s, "Markdown start") + 1, rowOf(s, "Markdown end"));
        for (const token of rendered) assert(body.some((line) => line.includes(token)), `missing ${token} in \n${body.join("\n")}`);
        assert(!body.some((line) => line.includes("hidden sentinel")), "comment was rendered");
      }, 62, 28);
    }

    await live("parity4.markdown.streamed_math_closer", async (s) => {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => { finish = resolve; });
      mock.pushTurn({
        chunks: ["Equation: \\(\\mathbb{C}^3", "\\)."],
        beforeChunk: async (index) => { if (index === 1) await pending; },
      });
      try {
        await exactPromptAfterTyping(s, "Check the streamed delimiter");
        await s.waitForText(String.raw`Equation: \(\mathbb{C}^3`);
      } finally {
        finish();
      }
      await s.waitForText("Equation: ℂ³.");
      await s.waitForNoText(String.raw`\(\mathbb{C}^3`);
    });

    await live("parity4.markdown.display_math_falls_back_on_resize", async (s) => {
      const expression = String.raw`\frac{abcdefghijklmnopqrstuvwxyz1234567890}{abcdef}`;
      await markdownTurn(s, "Math before\n\n\\[\n" + expression + "\n\\]\n\nMath after");
      const formulaRows = () => s.vt.lines().slice(rowOf(s, "Math before") + 1, rowOf(s, "Math after"));
      assert(formulaRows().some((row) => row.includes("─".repeat(36))), "wide terminal did not show the stacked fraction");
      await reflow(s, 32, 26, "Math after");
      const raw = formulaRows().map((row) => row.trim()).filter(Boolean);
      assert(raw[0] === "\\[" && raw.at(-1) === "\\]", "narrow terminal lost the source delimiters");
      assert(raw.slice(1, -1).join("") === expression, "narrow terminal lost part of the LaTeX source");
      await reflow(s, 68, 26, "Math after");
      assert(formulaRows().some((row) => row.includes("─".repeat(36))), "widening did not restore the fraction");
    }, 68, 26);

    for (const [name, diagram, expected] of [
      ["flowchart", "graph LR\nA[Start] --> B[Finish]", ["┌", "Start", "▶", "Finish", "┘"]],
      ["pie", 'pie title Planets\n"Inner" : 2\n"Outer" : 3', ["Planets", "█", "Inner", "Outer"]],
    ] as const) {
      await live("parity4.markdown.mermaid_" + name, async (s) => {
        await markdownTurn(s, "```mermaid\n" + diagram + "\n```\n\nDiagram end");
        const body = s.vt.lines().slice(0, rowOf(s, "Diagram end")).join("\n");
        for (const token of expected) assert(body.includes(token), `diagram missing ${token}:\n${body}`);
        assert(!body.includes(diagram.split("\n")[1]), "diagram source was displayed");
      }, 65, 28);
    }

    await live("parity4.markdown.table_long_inline_code", async (s) => {
      const code = "Token界".repeat(7);
      await markdownTurn(s, "| Code | Value |\n| --- | ---: |\n| `" + code + "` | 42 |\n\nTable tail");
      const body = s.vt.lines().slice(rowOf(s, "42"), rowOf(s, "└"));
      const parts = body.map((line) => line.split("│"));
      assert(parts.length > 1 && parts.every((cells) => cells.length === 4), "wrapped code broke a table border");
      assert(parts.map((cells) => cells[1].trim()).join("") === code, "wrapped code lost characters");
    }, 34, 27);

    // settings-list.test.ts, select-list.test.ts, and fuzzy.test.ts
    const overlayChoice = (s: PtySession) => s.vt.lines().find((line) => line.startsWith("  → "))?.trim();
    const fullscreenSettings = "Fullscreen wheel scrolling";

    await live("parity4.settings.active_search_keeps_space", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await s.write("Fullscreen wheel");
      await selected(s, fullscreenSettings);
      assert(overlayChoice(s)?.endsWith("3"), "typing Space changed a setting");
      await s.write(KEY.ENTER);
      await s.waitForText(fullscreenSettings + "  5");
    });

    await live("parity4.settings.space_activates_empty_search", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await selected(s, "Theme");
      await s.write(" ");
      await s.waitForText("── Theme Selector ─");
    });

    await live("parity4.settings.cursor_preserves_selection", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await s.write("fullscreen");
      await s.waitForText("Fullscreen scrollbar");
      const first = overlayChoice(s);
      await s.write(KEY.DOWN);
      await s.waitForPredicate(() => !!overlayChoice(s) && overlayChoice(s) !== first, "second matching setting");
      const choice = overlayChoice(s);
      await s.write(KEY.LEFT + KEY.HOME);
      await s.waitForPredicate(() => s.vt.cx === 4, "settings search cursor moved to the start");
      assert(overlayChoice(s) === choice, "moving the search cursor reset selection");
    });

    await live("parity4.settings.custom_confirm_cancel", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await s.waitForText("ctrl+y/space");
      await s.waitForText("ctrl+q to cancel");
      await s.write("wheel" + KEY.CTRL_Y);
      await s.waitForText(fullscreenSettings + "  5");
      await s.write("\x11");
      await s.waitForNoText("── Settings ─");
    }, 85, 28, (env) => {
      writeFileSync(join(env.agentDir, "keybindings.json"), JSON.stringify({
        "tui.select.confirm": "ctrl+y", "tui.select.cancel": "ctrl+q",
      }));
    });

    await live("parity4.settings.page_clamps_and_returns", async (s) => {
      await openSelector(s, "/settings", "Settings");
      await selected(s, "Theme");
      await s.write(KEY.PGDN);
      await s.waitForPredicate(() => !!overlayChoice(s) && !overlayChoice(s)!.includes("Theme"), "next settings page");
      const page = overlayChoice(s);
      await s.write(KEY.PGDN.repeat(5));
      await selected(s, "Notices");
      await s.write(KEY.PGUP.repeat(5));
      await selected(s, "Theme");
      await s.write(KEY.PGDN);
      await s.waitForPredicate(() => overlayChoice(s) === page, "reproducible page step from the top");
    });

    await live("parity4.model.case_insensitive_fuzzy", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write("FAST");
      await s.waitForText("→   mock-fast");
      assert(!s.vt.lines().some((line) => line.includes("mock-model [local]")), "non-matching model stayed in list");
      await s.write(KEY.ENTER);
      await s.waitForText("Switched model to local/mock-fast");
    });

    await live("parity4.model.pages_by_visible_rows_after_resize", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write("paged-");
      await s.waitForText("→   paged-00");
      await reflow(s, 72, 13, "→   paged-00");
      const pageSize = s.vt.lines().filter((line) => /paged-\d+ \[local\]/.test(line)).length;
      assert(pageSize > 1 && pageSize < 10, "short viewport did not shrink the model list");
      await s.write(KEY.PGDN);
      const expected = "paged-" + String(pageSize).padStart(2, "0");
      await s.waitForText("→   " + expected);
      await s.write(KEY.PGUP);
      await s.waitForText("→   paged-00");
      await s.write(KEY.ENTER);
      await s.waitForText("Switched model to local/paged-00");
    }, 76, 26, (env) => {
      const path = join(env.agentDir, "models.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      const models = config.providers.local.models;
      for (let index = 0; index < 14; index++) {
        const id = "paged-" + String(index).padStart(2, "0");
        models.push({ ...models[1], id, name: id });
      }
      writeFileSync(path, JSON.stringify(config));
    });

    // program-resume.test.ts. Authenticate the live app's own report using a fixture token.
    const resumeReports = (s: PtySession) => [...s.vt.rawLog.matchAll(/\x1b\]7577;([^\x1b]+)\x1b\\/g)];
    const resumeToken = "pty-fixture-token";
    const verifyResumeReport = (wire: string, token: string) => {
      const at = wire.lastIndexOf(":mac=");
      assert(at > 0, "missing resume MAC");
      const body = wire.slice(0, at);
      const expected = new Bun.CryptoHasher("sha256").update(body + ":" + token).digest("hex");
      assert(wire.slice(at + 5) === expected, "resume report failed the OSC 7577 integrity check");
      return Object.fromEntries(body.split(":").map((entry) => {
        const delimiter = entry.indexOf("=");
        return [entry.slice(0, delimiter), entry.slice(delimiter + 1)];
      }));
    };;
    await live("parity4.resume.advertise_and_clear", async (s, env) => {
      await s.waitForPredicate(() => resumeReports(s).length === 1, "startup resume advertisement");
      const report = verifyResumeReport(resumeReports(s)[0][1], resumeToken);
      const argv = report.argv.split(",").map((part) => Buffer.from(part, "base64").toString("utf8"));
      assert(argv[0] === "pi" && argv[1] === "--session" && argv[2]?.endsWith(".jsonl") && argv[2].startsWith(env.agentDir + "/"),
        `resume report did not carry the isolated session path: ${JSON.stringify(argv)}`);
      await exactPromptAfterTyping(s, "Create the advertised session");
      await s.waitForText("↑55");
      await s.waitForStable();
      assert(existsSync(argv[2]), "advertised session was not persisted on the first turn");
      assert(Buffer.from(report.cwd, "base64").toString("utf8") === env.cwd, "resume report did not carry the live cwd");
      await s.write(KEY.CTRL_D);
      assert(await s.waitForExit() === 0, "Ctrl+D failed to exit");
      const reports = resumeReports(s);
      assert(reports.length === 2 && verifyResumeReport(reports[1][1], resumeToken).clear === "1", "exit did not clear the resume advertisement");
    }, 85, 28, (env) => { env.env.OSC7577_TOKEN = resumeToken; });

    for (const [name, token] of [["missing", undefined], ["empty", ""]] as const) {
      await live("parity4.resume." + name + "_token", async (s) => {
        await s.write(KEY.CTRL_D);
        assert(await s.waitForExit() === 0, "Ctrl+D failed to exit");
        assert(resumeReports(s).length === 0, "resume report emitted without a token");
      }, 85, 28, (env) => {
        if (token !== undefined) env.env.OSC7577_TOKEN = token;
      });
    }

    // Exercise the live reporter using real persisted and ephemeral sessions.
    const resumeArgv = (report: Record<string, string>) =>
      report.argv.split(",").map((part) => Buffer.from(part, "base64").toString("utf8"));

    await live("parity5.resume.unicode_cwd_round_trip", async (s, env) => {
      const report = verifyResumeReport(resumeReports(s)[0][1], resumeToken);
      assert(Buffer.from(report.cwd, "base64").toString("utf8") === env.cwd, "Unicode cwd was altered");
      assert(resumeArgv(report)[2].startsWith(env.agentDir + "/"), "cwd changed the session storage root");
    }, 85, 28, (env) => {
      env.cwd = join(env.cwd, "研究 café");
      mkdirSync(env.cwd);
      env.env.OSC7577_TOKEN = resumeToken;
    });

    await live("parity5.resume.opaque_utf8_token", async (s) => {
      const token = "fixture:日本=token";
      const report = verifyResumeReport(resumeReports(s)[0][1], token);
      assert(Math.abs(Number(report.time) - Date.now() / 1000) < 60, "resume timestamp is not current wall time");
      await s.write("/quit" + KEY.ENTER);
      assert(await s.waitForExit() === 0, "/quit did not exit cleanly");
      const clear = verifyResumeReport(resumeReports(s).at(-1)![1], token);
      assert(clear.clear === "1" && clear.pid === report.pid && !clear.argv, "clear did not identify the advertising sender");
    }, 85, 28, (env) => { env.env.OSC7577_TOKEN = "fixture:日本=token"; });

    await live("parity5.resume.rejects_control_in_cwd", async (s) => {
      await s.write(KEY.CTRL_D);
      assert(await s.waitForExit() === 0 && resumeReports(s).length === 0,
        "reporter emitted a command or clear for a cwd containing a control character");
    }, 85, 28, (env) => {
      env.cwd = join(env.cwd, "bad\x1bname");
      mkdirSync(env.cwd);
      env.env.OSC7577_TOKEN = resumeToken;
    });

    for (const kind of ["ephemeral", "oversize_session_path"] as const) {
      await runScenario("parity5.resume." + kind, async (env) => {
        env.env.OSC7577_TOKEN = resumeToken;
        const path = join(env.root, ...Array.from({ length: 9 }, () => "a".repeat(180)), "session.jsonl");
        if (kind === "oversize_session_path") mkdirSync(resolve(path, ".."), { recursive: true });
        const args = kind === "ephemeral" ? ["--no-session"] : ["--session", path];
        const s = await launchMito(bin, env, 85, 28, args);
        try {
          await exactPromptAfterTyping(s, "Run without a reportable session");
          await s.waitForText("↑55");
          if (kind === "oversize_session_path") assert(existsSync(path), "the oversized session path was not used");
          await s.waitForIdlePrompt();
          await s.write(KEY.CTRL_D);
          assert(await s.waitForExit() === 0 && resumeReports(s).length === 0,
            "session without a reportable path advertised or cleared an OSC 7577 command");
          s.vt.assertCleanFrame();
          return "live session completed without an OSC 7577 report";
        } finally {
          await s.killAndClose();
        }
      });
    }

    await runScenario("parity5.resume.advertised_session_reopens", async (env) => {
      env.env.OSC7577_TOKEN = resumeToken;
      const s = await launchMito(bin, env, 88, 28);
      let args: string[];
      try {
        const report = verifyResumeReport(resumeReports(s)[0][1], resumeToken);
        args = resumeArgv(report).slice(1);
        await exactPromptAfterTyping(s, "persisted turn marker");
        await s.waitForText("↑55");
        await s.waitForIdlePrompt();
        await s.write(KEY.CTRL_D);
        assert(await s.waitForExit() === 0, "first process did not exit");
      } finally {
        await s.killAndClose();
      }
      const reopened = await launchMito(bin, env, 88, 28, args);
      try {
        await reopened.waitForText("persisted turn marker");
        const report = verifyResumeReport(resumeReports(reopened)[0][1], resumeToken);
        assert(JSON.stringify(resumeArgv(report).slice(1)) === JSON.stringify(args), "reopened session advertised a different file");
        reopened.vt.assertCleanFrame();
        return "new process loaded the transcript using the advertised session arguments";
      } finally {
        await reopened.killAndClose();
      }
    });

    for (const [kind, open, close] of [["brackets", "\\[", "\\]"], ["dollars", "$$", "$$"]] as const) {
      await live("parity5.math.single_line_" + kind, async (s) => {
        const expression = String.raw`\frac{abcdefghijklmnopqrstuvwxyz1234567890}{abcdef}`;
        await markdownTurn(s, open + expression + close + "\n\n" + open + String.raw`\text{*math*}` + close + "\n\nMath tail");
        assert(s.vt.lines().some((row) => row.includes("─".repeat(36))), "single-line display did not stack the fraction");
        await s.waitForText("*math*");
        assert(!s.vt.tokenIsBold("math"), "Markdown restyled literal math");
        await reflow(s, 32, 26, "Math tail");
        const raw = s.vt.lines().map((row) => row.trim()).join("");
        assert(raw.includes(open + expression + close), "narrow terminal lost the source delimiters or formula");
        await reflow(s, 68, 26, "Math tail");
        await s.waitForText("─".repeat(36));
        await s.waitForText("*math*");
      }, 68, 26);
    }

    // visible-width.test.ts. Check terminal cells after the app styles and wraps the text.
    for (const [name, text, widths] of [
      ["styled_ascii", "hello world", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
      ["cjk_arrows", "日本─→", [2, 2, 1, 1]],
      ["emoji_zwj", "A👩‍💻Z", [1, 2, 1]],
      ["emoji_vs16", "A❤️Z", [1, 2, 1]],
      ["combining", "│́│café é →", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
      ["styled_tab", "a   b", [1, 1, 1, 1, 1]],
    ] as const) {
      await live("parity5.width." + name, async (s) => {
        const probe = "WIDTH ";
        await markdownTurn(s, "**" + probe + (name === "styled_tab" ? "a\tb" : text) + "**");
        const y = rowOf(s, probe + text);
        const row = s.vt.grid[y];
        let col = s.vt.lines()[y].indexOf(probe) + probe.length;
        const clusters = [...graphemes.segment(text)];
        assert(clusters.length === widths.length, "invalid width fixture");
        for (let i = 0; i < widths.length; i++) {
          const cell = row[col];
          assert(cell.ch === clusters[i].segment && cell.width === widths[i] && cell.bold,
            `unexpected styled cell at column ${col}: ${JSON.stringify(cell)}`);
          if (widths[i] === 2) assert(row[col + 1].width === 0, "missing wide continuation");
          col += widths[i];
        }
        assert(row[col].ch === " " && !row[col].bold, "style or glyph leaked past the measured text");
      }, 48, 24);
    }

    await live("parity5.width.framed_box_drawing", async (s) => {
      const glyphs = Array.from({ length: 160 }, (_, i) => String.fromCodePoint(0x2500 + i));
      const lines = Array.from({ length: 8 }, (_, i) =>
        `│ ${i} café → 日本 ${glyphs.slice(i * 20, (i + 1) * 20).join("")} │`);
      await markdownTurn(s, lines.map((line) => "**" + line + "**").join("\n"));
      for (const line of lines) {
        const y = rowOf(s, line);
        const frame = s.vt.grid[y].filter((cell) => cell.bold);
        assert(frame.length === 38, "framed line did not fill exactly 38 columns: " + line);
        assert(frame.filter((cell) => cell.width === 0).length === 2, "box or block element consumed two columns");
      }
    }, 46, 26);

    await live("parity5.width.control_sequences_and_link_cells", async (s) => {
      const url = "https://example.test/width";
      const source = "\x1b[38;5;4mhello\x1b[39m world\x1b]133;A\x1b\\\x1b_pi:c\x07";
      await markdownTurn(s, source + "\n\n[│link│](" + url + ")\n\nIncomplete \x1b[31");
      const y = rowOf(s, "hello world");
      assert(s.vt.lines()[y].trim() === "hello world", "raw terminal controls occupied visible columns");
      const linked = s.vt.grid[rowOf(s, "│link│")].filter((cell) => cell.link === url);
      assert(linked.length === 6 && linked.map((cell) => cell.ch).join("") === "│link│",
        "OSC 8 link delimiters consumed visible cells");
      assert(s.vt.lines()[rowOf(s, "Incomplete")].trim() === "Incomplete [31", "incomplete CSI swallowed printable text");
    }, 42, 25, hyperlinkEnv);

    // truncated-text.test.ts. The app clips and pads its own styled selector rows.
    for (const [name, cols, source, expected] of [
      ["fits_and_pads", 80, "fit marker", "  → fit marker"],
      ["cjk_boundary", 23, "a".repeat(16) + "界Z", "  → " + "a".repeat(16)],
      ["narrow_width", 17, "a".repeat(24), "  → " + "a".repeat(11)],
      ["first_line_only", 41, "first row\nsecond row", "  → first row"],
    ] as const) {
      await live("parity5.truncated_text." + name, async (s) => {
        await s.write(KEY.PASTE_START + source + KEY.PASTE_END);
        await exactPrompt(s, source);
        await s.waitForText("↑55");
        await s.waitForIdlePrompt();
        await openSelector(s, "/resume", "Resume Session (Current Folder)");
        await reflow(s, cols, 12, cols < 20 ? "Resume Sessi" : "Resume Session");
        const y = s.vt.lines().findIndex((line) => line.startsWith("  →"));
        assert(y >= 0 && (name === "fits_and_pads"
          ? s.vt.lines()[y].startsWith(expected + " (") && !s.vt.lines()[y].includes("second row")
          : s.vt.lines()[y].trimEnd() === expected),
          "clipped row changed the contiguous prefix: " + s.vt.lines()[y]);
        const row = s.vt.grid[y];
        assert(row.length === cols && row.every((cell) => cell.width === 1), "clipped row left a broken wide cell");
        assert(row[2].bg !== "" && row[cols - 2].bg === row[2].bg && row[cols - 1].bg !== row[2].bg,
          "selection style failed to pad to its edge or leaked beyond it");
      });
    }

    // regression-overlay-cjk-boundary.test.ts. The slash popup ends at column 66.
    for (const [name, offset, glyph, right] of [
      ["inside_wide_glyph", 65, "让", " "],
      ["at_wide_glyph", 66, "让", "让"],
      ["same_ascii_boundary", 65, "G", " "],
    ] as const) {
      await live("parity5.overlay." + name, async (s) => {
        const prefix = "a".repeat(offset);
        const lines = Array.from({ length: 18 }, (_, i) => prefix + glyph + " TAIL" + i);
        await markdownTurn(s, lines.join("\n"));
        const screen = s.vt.lines();
        const underlying = screen.flatMap((row, y) => lines.some((line) => row.includes(line)) ? [y] : []);
        assert(underlying.length > 0, "underlying transcript rows are missing");
        await s.write("/se");
        await selected(s, "/settings");
        await s.waitForStable();
        const covered = underlying.filter((y) => s.vt.grid[y][66].ch === "│");
        assert(covered.length > 0, "popup did not overlap fixture rows");
        for (const y of covered) {
          const row = s.vt.grid[y];
          assert(row[67].ch === right && row[67].width === (right === "让" ? 2 : 1),
            "popup displaced or left half a character at its right edge");
          assert(s.vt.lines()[y].trimEnd().endsWith(screen[y].trimEnd().slice(-5)),
            "popup changed the visible tail outside its edge");
        }
        await s.write(KEY.ESC);
        await s.waitForPredicate(() => underlying.every((y) => s.vt.lines()[y] === screen[y]), "restored wide transcript rows");
      }, 83, 28);
    }

    // colors.test.ts. Render colors from a real theme file at each terminal depth.
    for (const [name, term, colorterm, noColor, foreground, background] of [
      ["truecolor", "xterm-256color", "truecolor", "", "38;2;170;187;204", "rgb:255,0,0"],
      ["indexed", "xterm-256color", "", "", "38;5;152", "256:196"],
      ["basic", "xterm", "", "", "37", "sgr:101"],
      ["no_color", "xterm-256color", "truecolor", "1", "", ""],
    ] as const) {
      await live("parity5.colors." + name, async (s) => {
        await markdownTurn(s, "**COLOR_PROBE** normal");
        const y = rowOf(s, "COLOR_PROBE");
        const row = s.vt.grid[y];
        assert(s.vt.tokenIsBold("COLOR_PROBE"), "color depth dropped bold");
        assert(row.some((cell) => cell.ch === "n" && !cell.bold), "bold leaked past the closing style");
        const raw = s.vt.rawLog;
        if (foreground) {
          assert(raw.split("COLOR_PROBE").some((part) => part.endsWith(";" + foreground + "m")),
            "Markdown text did not get the expected foreground at " + name);
        } else {
          const sgrParams = [...raw.matchAll(/\x1b\[([\d;]+)m/g)].flatMap((match) => match[1].split(";").map(Number));
          assert(sgrParams.every((parameter) => parameter < 30 || parameter === 39 || parameter === 49),
            "NO_COLOR emitted colored SGR");
        }
        const prompt = s.vt.grid[rowOf(s, "Render the formatting sample")];
        assert(prompt.some((cell) => cell.ch === "R" && cell.bg === background), "theme background did not map at " + name);
      }, 70, 28, (env) => {
        env.env.TERM = term;
        env.env.COLORTERM = colorterm;
        env.env.NO_COLOR = noColor;
        const themes = join(env.agentDir, "themes");
        mkdirSync(themes);
        writeFileSync(join(themes, "phase5.json"), JSON.stringify({
          name: "phase5", colors: { text: "#abc", userMessageBg: "oklch(62.7955% 0.257683 29.2339)" },
        }));
        writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ theme: "phase5" }));
      });
    }

    // program-status.test.ts
    const oscStatus = (body: string) => "\x1b]7501;" + body + "\x1b\\";
    await live("parity4.status.negotiates_and_reports_blocked_dialog", async (s) => {
      assert(s.vt.rawLog.includes(oscStatus("?")), "startup omitted the status query");
      assert(!s.vt.rawLog.includes(oscStatus("state=idle:app=pi")), "status enabled before terminal confirmation");
      await s.write("\x1b]7501;?");
      await sleep(50);
      await s.write("future=1\x1b\\");
      await s.waitForPredicate(() => s.vt.rawLog.includes(oscStatus("state=idle:app=pi")), "negotiated idle status");
      await s.write("/trust" + KEY.ENTER);
      const blocked = "state=blocked:app=pi:kind=permission:msg=" + Buffer.from("Trust project folder?").toString("base64");
      await s.waitForPredicate(() => s.vt.rawLog.includes(oscStatus(blocked)), "blocked trust status with message");
      const offset = s.vt.rawLog.length;
      await s.write(KEY.ESC);
      await s.waitForPredicate(() => s.vt.rawLog.slice(offset).includes(oscStatus("state=idle:app=pi")), "trust dismissal reported idle");
      await s.write(KEY.CTRL_D);
      assert(await s.waitForExit() === 0 && s.vt.rawLog.includes(oscStatus("state=clear")), "exit did not clear program status");
    });

    await live("parity4.status.working_message_truncates_at_utf8_boundary", async (s) => {
      const parts = ["/name " + "a".repeat(900), "a".repeat(900), "a".repeat(247) + "東京"];
      await s.write(parts.map((part) => KEY.PASTE_START + part + KEY.PASTE_END).join(""));
      await s.waitForText("東京");
      await s.write(KEY.ENTER);
      await s.waitForText("Session name set to:");
      await s.waitForIdlePrompt();
      await s.waitForStable();
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => { finish = resolve; });
      mock.pushTurn({ chunks: ["Status pending"], beforeChunk: () => pending });
      try {
        await exactPromptAfterTyping(s, "Start a named turn");
        const msg = Buffer.from("a".repeat(2047)).toString("base64");
        await s.waitForPredicate(
          () => s.vt.rawLog.includes(oscStatus("state=working:app=pi:msg=" + msg)),
          "working status ended at the last complete UTF-8 character",
        );
      } finally {
        finish();
      }
      await s.waitForText("Status pending");
      await s.waitForPredicate(() => s.vt.rawLog.includes("\x1b]7501;state=done:app=pi:msg="), "finished turn status");
    }, 90, 40, (env) => { env.env.PI_PROGRAM_STATUS = "1"; });

    await live("parity4.status.explicit_opt_out", async (s) => {
      await s.write(oscStatus("?future=1"));
      await draft(s, "");
      await s.write("/trust" + KEY.ENTER);
      await s.waitForText("── Project Trust ─");
      await s.write(KEY.ESC);
      await s.waitForIdlePrompt();
      await s.write(KEY.CTRL_D);
      assert(await s.waitForExit() === 0 && !s.vt.rawLog.includes("\x1b]7501;"), "opted-out terminal emitted status");
    }, 90, 28, (env) => { env.env.PI_PROGRAM_STATUS = "0"; });

    // tui-render.test.ts and tui-shrink.test.ts
    await live("parity4.render.styled_tab_columns_survive_reflow", async (s) => {
      await markdownTurn(s, "Tab width\n\n```ts\nconst key\t= \"東京\";\n```\n\nTab end");
      const assertLayout = () => {
        const y = rowOf(s, "const key");
        const row = s.vt.grid[y];
        const start = s.vt.lines()[y].indexOf("const key");
        assert(row[start + 9].ch === " " && row[start + 10].ch === " " && row[start + 11].ch === " ",
          "tab did not expand into three cells");
        assert(row[start + 12].ch === "=" && row[start + 15].ch === "東" && row[start + 16].width === 0,
          "tab or syntax style shifted the wide glyphs");
        assert(!s.vt.rawLog.includes("\t"), "renderer emitted a literal terminal tab");
      };
      assertLayout();
      await reflow(s, 38, 24, "Tab end");
      assertLayout();
    }, 60, 25);

    await live("parity4.render.only_changed_composer_cells", async (s) => {
      await s.write("steady draft");
      await draft(s, "steady draft");
      await s.waitForStable();
      const offset = s.vt.rawLog.length;
      await s.write("!");
      await draft(s, "steady draft!");
      await s.waitForStable();
      const output = s.vt.rawLog.slice(offset);
      assert(output.includes("!") && !output.includes("local/mock-model") && !output.includes("\x1b[2J"),
        "one edited cell caused a full repaint");
      assertSyncFrames(s, offset);
    });

    await live("parity4.render.shrink_multiline_composer", async (s) => {
      await s.write(KEY.PASTE_START + "FIRST\nSTALE_MIDDLE\nSTALE_LAST" + KEY.PASTE_END);
      await s.waitForText("STALE_LAST");
      await s.write(KEY.CTRL_C);
      await draft(s, "", 3);
      await s.waitForNoText("STALE_MIDDLE");
      await s.waitForNoText("STALE_LAST");
      await s.write("new draft");
      await draft(s, "new draft", 12);
    });

    await live("parity4.render.replace_wide_with_narrow", async (s) => {
      await s.write("a界Z");
      await draft(s, "a界Z", 7);
      await s.write(KEY.LEFT + KEY.BS + "x");
      await draft(s, "axZ", 5);
      const row = s.vt.grid[rowOf(s, "> axZ")];
      assert(row[5].ch === "Z" && row[5].width === 1 && row[6].ch === " " && row[6].width === 1,
        "replacement left a remnant or continuation of the wide cell");
    });

    await live("parity4.render.overlay_restore_cursor_and_content", async (s) => {
      await s.write("under overlay");
      await draft(s, "under overlay", 16);
      const y = s.vt.cy;
      await s.write("\x18"); // configured app.model.select
      await s.waitForText("── Model Selector ─");
      assert(s.vt.cy !== y, "cursor stayed on the obscured composer");
      await s.write(KEY.ESC);
      await draft(s, "under overlay", 16);
      assert(s.vt.cursorVisible && s.vt.cy === y, "overlay did not restore the focused cursor");
    }, 75, 24, (env) => {
      writeFileSync(join(env.agentDir, "keybindings.json"), JSON.stringify({ "app.model.select": "ctrl+x" }));
    });

    await live("parity4.render.height_only_resize_recovers", async (s) => {
      await s.write("Retained draft 界");
      await draft(s, "Retained draft 界", 20);
      const y = s.vt.cy;
      await reflow(s, 77, 15, "Retained draft 界");
      await draft(s, "Retained draft 界", 20);
      assert(s.vt.cy !== y, "cursor did not move with the composer after height change");
      await exactPrompt(s, "Retained draft 界");
    }, 77, 28);

    // editor.test.ts: exercise the default jump bindings at the physical caret.
    const jumpForward = "\x1d";
    const jumpBackward = "\x1b\x1d";
    const hello = "hello world";
    await live("wave12.editor.jump-forward-first", async (s) => {
      await s.write(hello + KEY.CTRL_A);
      await draft(s, hello, 3);
      await s.write(jumpForward + "o");
      await draft(s, hello, 7);
    });

    for (const [name, setup, jump, initial, destination, column] of [
      ["forward-across-lines", KEY.UP.repeat(2) + KEY.CTRL_A, jumpForward + "g", "abc", "ghi", 0],
      ["backward-across-lines", "", jumpBackward + "a", "ghi", "abc", 3],
    ] as const) {
      await live("wave12.editor.jump-" + name, async (s) => {
        const at = (line: string, col: number) =>
          s.waitForPredicate(() => s.vt.lineText(s.vt.cy).trim().replace(/^> /, "") === line && s.vt.cx === 3 + col,
            "caret on " + line + " at " + col);
        await s.write(KEY.PASTE_START + "abc\ndef\nghi" + KEY.PASTE_END + setup);
        await at(initial, column);
        await s.write(jump);
        await at(destination, 0);
      });
    }

    await live("wave12.editor.jump-cancel-forward", async (s) => {
      await s.write(hello + KEY.CTRL_A);
      await draft(s, hello, 3);
      await s.write(jumpForward.repeat(2) + "o");
      await draft(s, "ohello world", 4);
    });

    await live("wave12.editor.jump-cancel-escape", async (s) => {
      await s.write(hello + KEY.CTRL_A + jumpForward);
      await draft(s, hello, 3);
      await s.write(KEY.ESC);
      // Let the terminal decoder settle the standalone Escape key.
      await sleep(120);
      await s.write("o");
      await draft(s, "ohello world", 4);
    });

    await live("wave12.editor.jump-case-sensitive", async (s) => {
      await s.write("Hello World" + KEY.CTRL_A);
      await draft(s, "Hello World", 3);
      await s.write(jumpForward + "h" + jumpForward + "w!");
      await draft(s, "!Hello World", 4);
      await s.write(KEY.BS + jumpForward + "W");
      await draft(s, "Hello World", 9);
    });

    const paste = (text: string) => KEY.PASTE_START + text + KEY.PASTE_END;
    const twentyLines = "line\n".repeat(20).trimEnd();
    const pasteMarker = "[paste #1 +20 lines]";
    const markedDraft = "A" + pasteMarker + "B";
    const beforeMarker = 4;
    const afterMarker = beforeMarker + pasteMarker.length;

    for (const [name, steps] of [
      ["right-by-one-unit [#25003]", [[KEY.CTRL_A, 3], [KEY.RIGHT, beforeMarker], [KEY.RIGHT, afterMarker], [KEY.RIGHT, afterMarker + 1]]],
      ["left-by-one-unit [#25004]", [[KEY.LEFT, afterMarker], [KEY.LEFT, beforeMarker], [KEY.LEFT, 3]]],
    ] as const) {
      await live("wave12.editor.paste-marker-" + name, async (s) => {
        await s.write("A" + paste(twentyLines) + "B");
        await draft(s, markedDraft, afterMarker + 1);
        for (const [key, column] of steps) {
          await s.write(key);
          await draft(s, markedDraft, column);
        }
      });
    }

    for (const [name, position, column, deletion] of [
      ["backspace [#25005]", KEY.LEFT, afterMarker, KEY.BS],
      ["delete [#25006]", KEY.CTRL_A + KEY.RIGHT, beforeMarker, KEY.DEL],
    ] as const) {
      await live("wave12.editor.paste-marker-" + name, async (s) => {
        await s.write("A" + paste(twentyLines) + "B");
        await draft(s, markedDraft, afterMarker + 1);
        await s.write(position);
        await draft(s, markedDraft, column);
        await s.write(deletion);
        await draft(s, "AB", beforeMarker);
      });
    }

    await live("wave12.editor.undo-restores-paste-registry [#25009]", async (s) => {
      const text = Array.from({ length: 12 }, (_, i) => "alpha" + i).join("\n");
      await s.write(paste(text));
      await draft(s, "[paste #1 +12 lines]");
      await s.write(KEY.BS);
      await draft(s, "");
      await s.write(KEY.CTRL_MINUS_CSI_U);
      await draft(s, "[paste #1 +12 lines]");
      await exactPrompt(s, text);
    });

    await live("wave12.editor.typed-paste-marker-is-ordinary-text [#25015]", async (s) => {
      const text = "[paste #99 +5 lines]";
      for (const ch of text) await s.write(ch);
      await draft(s, text, 3 + text.length);
      await s.write(KEY.CTRL_A + KEY.RIGHT);
      await draft(s, text, 4);
    });

    await live("wave12.editor.paste-submits-dollar-sequences-literally [#25024]", async (s) => {
      const text = Array.from({ length: 10 }, (_, i) => "line " + (i + 1))
        .concat("tokens $1 $2 $& $$ $` $' end").join("\n");
      await s.write(paste(text));
      await draft(s, "[paste #1 +11 lines]");
      await exactPrompt(s, text);
    });

    await live("wave12.editor.typing-after-backslash-stays-literal [#24840]", async (s) => {
      await s.write("\\");
      await draft(s, "\\", 4);
      await s.write("x");
      await draft(s, "\\x", 5);
    });

    // autocomplete.test.ts: inspect completions in the popup and in the composer.
    const completionPaths = (s: PtySession) => s.vt.lines().flatMap((line) => {
      const item = /^\s*│\s*(?:→ )?@(.+?)\s*│/.exec(line);
      return item ? [item[1]] : [];
    });
    const addPaths = (env: IsolatedEnv, files: readonly string[]) => {
      for (const file of files) {
        mkdirSync(join(env.cwd, file, ".."), { recursive: true });
        writeFileSync(join(env.cwd, file), "Completion fixture\n");
      }
    };

    for (const [name, input, path, files, wrongPath] of [
      ["case-insensitive-query", "@re", "README.md", [], ""],
      ["deep-path-disambiguation [#24761]", "@tui/src/auto", "packages/tui/src/autocomplete.ts",
        ["packages/tui/src/autocomplete.ts", "packages/ai/src/autocomplete.ts"], "packages/ai/src/autocomplete.ts"],
      ["middle-directory-query [#24762]", "@components/", "src/components/Button.tsx",
        ["src/components/Button.tsx", "src/utils/helpers.ts"], "src/utils/helpers.ts"],
    ] as const) {
      await live("wave12.autocomplete." + name, async (s) => {
        await s.write(input);
        await s.waitForPredicate(() => completionPaths(s).includes(path), "completion popup contains " + path);
        const paths = completionPaths(s);
        if (wrongPath) assert(!paths.includes(wrongPath), "unrelated path appeared in results: " + wrongPath);
        if (input === "@re") assert(paths.length === 1, "unexpected case-insensitive matches: " + paths.join(", "));
        await s.write(KEY.TAB);
        await draft(s, "@" + path, 5 + strDisplayWidth(path));
      }, 108, 28, (env) => addPaths(env, files));
    }

    await live("wave12.autocomplete.quoted-path-keeps-one-closing-quote [#24773]", async (s) => {
      await s.write('@"my folder/te"' + KEY.LEFT);
      await s.waitForPredicate(() => completionPaths(s).includes("my folder/test.txt"), "quoted attachment result");
      await s.write(KEY.TAB);
      await draft(s, '@"my folder/test.txt"', 25);
    }, 100, 28, (env) => addPaths(env, ["my folder/test.txt"]));

    // editor.test.ts: exercise argument completion through the built-in command.
    await live("wave12.command.enter-keeps-exact-model [#24965]", async (s) => {
      const command = "/model local/mock-fast";
      await s.write(command);
      await draft(s, command);
      await selected(s, "local/mock-fast");
      await s.write(KEY.ENTER);
      await s.waitForNoText("→ local/mock-fast");
      await draft(s, command);
      assert(mock.requests.length === 0, "accepting the argument submitted a prompt");
      await s.write(KEY.ENTER);
      await s.waitForText("Switched model to local/mock-fast");
      await s.waitForIdlePrompt();
      assert(mock.requests.length === 0, "model command went to the provider");
      await exactPromptAfterTyping(s, "Use the exact model");
      assert(mock.requests[0].model === "mock-fast", "Enter chose a different model");
    });

    // overlay-short-content.test.ts: render an overlay over an empty transcript.
    await live("wave12.overlay.short-transcript [#25421]", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      assertOverlay(s, "Model Selector", /mock-model \[local\]/);
      await s.write(KEY.ESC);
      await s.waitForNoText("── Model Selector ─");
      await s.waitForIdlePrompt();
      assert(mock.requests.length === 0, "opening the overlay submitted a prompt");
    }, 80, 24);

    // latex.test.ts: compare the complete rendered expressions in the transcript.
    for (const [name, expressions] of [
      ["symbols-roots-and-integrals [#25167]", [
        ["\\sum_{i=0}^n \\alpha_i + \\int_0^\\infty e^{-x^2}\\,dx = \\sqrt{\\pi}", "∑ᵢ₌₀ⁿ αᵢ + ∫₀^∞ e^(-x²) dx = √π"],
      ]],
      ["relational-joins [#25170]", [
        ["R\\bowtie S,\\quad R\\Join S", "R ⋈ S, R ⋈ S"],
        ["R\\ltimes S,\\quad R\\rtimes S", "R ⋉ S, R ⋊ S"],
        ["R\\leftouterjoin S,\\quad R\\rightouterjoin S,\\quad R\\fullouterjoin S", "R ⟕ S, R ⟖ S, R ⟗ S"],
      ]],
    ] as const) {
      await live("wave12.markdown.math-" + name, async (s) => {
        const rows = expressions.map(([source], i) => "Equation " + (i + 1) + ": \\(" + source + "\\)");
        await markdownTurn(s, rows.join("\n\n"));
        for (const [i, [, rendered]] of expressions.entries()) {
          const label = "Equation " + (i + 1) + ": ";
          const row = s.vt.lines()[rowOf(s, label)].trim();
          assert(row === label + rendered, "unexpected rendered equation: " + row);
        }
      });
    }

    // markdown.test.ts: use the painted cells to verify syntax and style.
    await live("wave12.markdown.single-tilde-is-literal [#25301]", async (s) => {
      const text = "Use ~strikethrough~ literally";
      await markdownTurn(s, text);
      const y = rowOf(s, text);
      assert(s.vt.lineText(y).trim() === text, "unexpected rendering of single tildes");
      assert(s.vt.grid[y].every((cell) => !cell.strike), "single tildes applied strikethrough");
    });

    await live("wave12.markdown.html-comments-preserve-spacing [#25322]", async (s) => {
      const clean = "## [1.0.0]\n\nFixed a bug.\n\nSee the docs.";
      const source = "## [1.0.0]\n\n<!-- release-notes:start -->\nFixed a bug.\n\nSee <!-- todo: link --> the docs.";
      const actual = () => s.vt.lines().slice(rowOf(s, "[1.0.0]"), rowOf(s, "See the docs.") + 1)
        .map((row) => row.trim()).join("\n");
      await markdownTurn(s, clean);
      const expected = actual();
      await s.write("/new" + KEY.ENTER);
      await s.waitForNoText("Fixed a bug.");
      mock.pushTurn({ text: source });
      await s.write("Render the version with comments");
      await exactPrompt(s, "Render the version with comments", 2);
      await s.waitForText("See the docs.");
      assert(actual() === expected, "HTML comments changed the rendered spacing");
    }, 80, 26);

    // tui-alt-screen.test.ts: horizontal wheel events leave the viewport fixed.
    await live("wave12.render.ignores-horizontal-wheel [#25761]", async (s) => {
      await markdownTurn(s, wheelHistory);
      await s.waitForText("VIEW_74");
      await s.waitForStable();
      const visible = s.vt.lines().filter((line) => /VIEW_\d\d/.test(line));
      const y = rowOf(s, "VIEW_74");
      assert(visible.length > 1 && !s.vt.screenText().includes("VIEW_00"), "transcript did not overflow the viewport");
      await s.write(sgrMouse(66, 3, y) + sgrMouse(67, 3, y) + "still at the end");
      await draft(s, "still at the end");
      assert(s.vt.lines().filter((line) => /VIEW_\d\d/.test(line)).join("\n") === visible.join("\n"),
        "horizontal wheel changed the transcript viewport");
    }, 80, 24);


    // Pi editor history, wrapping, and paste behavior through terminal input.
    const submitHistory = async (s: PtySession, prompts: readonly string[]) => {
      for (const [index, prompt] of prompts.entries()) {
        mock.pushTurn({ text: "History saved" });
        await s.write(prompt);
        await exactPrompt(s, prompt, index + 1);
        await s.waitForIdlePrompt();
      }
    };

    await live("batch13.editor.history-exits-after-clear [#24826]", async (s) => {
      await submitHistory(s, ["earliest", "latest"]);
      await s.write(KEY.UP + KEY.UP);
      await draft(s, "earliest");
      await s.write(KEY.CTRL_C);
      await draft(s, "");
      await s.write(KEY.UP);
      await draft(s, "latest");
    });

    await live("batch13.editor.consecutive-prompt-history-deduplication [case-24828]", async (s) => {
      await submitHistory(s, ["older", "same", "same", "same"]);
      await s.write(KEY.UP);
      await draft(s, "same");
      await s.write(KEY.UP);
      await draft(s, "older");
    });

    const composerRows = (s: PtySession) => {
      const rows = s.vt.lines();
      const start = rows.findLastIndex((line) => line.startsWith(" > "));
      assert(start >= 0, "composer row missing");
      const end = rows.findIndex((line, index) => index > start && line.includes("──"));
      assert(end > start, "composer bottom border missing");
      return rows.slice(start, end).map((line) => line.slice(3).trimEnd());
    };

    for (const [name, cols, input, expected] of [
      ["batch13.editor.wraps-before-whole-words [#24868]", 40,
        "Hello world this is a test of word wrapping functionality",
        ["Hello world this is a test of word", "wrapping functionality"]],
      ["batch13.editor.breaks-an-overlong-url [#24870]", 40,
        "Check https://example.com/abcdefghijklmnopqrstuvwxyz1234567890 here",
        ["Check", "https://example.com/abcdefghijklmnop", "qrstuvwxyz1234567890 here"]],
      ["batch13.editor.exact-width-word [#24873]", 40, "1234567890".repeat(3) + "123456",
        ["1234567890".repeat(3) + "123456"]],
    ] as const) {
      await live(name, async (s) => {
        const frames = s.vt.syncFrames;
        await s.write(input);
        await s.waitForPredicate(() => s.vt.syncFrames > frames, "composer painted after input");
        await s.waitForStable(80);
        const rows = composerRows(s);
        assert(rows.join("\n") === expected.join("\n"), "unexpected composer rows: " + JSON.stringify(rows));
        await exactPrompt(s, input);
      }, cols, 28);
    }

    await live("batch13.editor.forward-kills-append-in-order [#24899]", async (s) => {
      await s.write("prefix" + KEY.SHIFT_ENTER + "suffix" + KEY.HOME + KEY.LEFT);
      await s.write(KEY.CTRL_K + KEY.CTRL_K);
      await draft(s, "prefix", 9);
      await s.write(KEY.CTRL_Y);
      await s.waitForText("suffix");
      await exactPrompt(s, "prefix\nsuffix");
    });

    await live("batch13.editor.single-line-paste-does-not-complete [case-24922]", async (s) => {
      await s.write(paste("Inspect @REA"));
      await draft(s, "Inspect @REA", 15);
      await s.waitForStable(200);
      assert(completionPaths(s).length === 0, "pasted attachment prefix opened the menu");
      await s.write("D");
      await s.waitForPredicate(() => completionPaths(s).includes("README.md"), "typed attachment prefix opens the menu");
      await s.write(KEY.TAB);
      await draft(s, "Inspect @README.md", 22);
    });

    await live("batch13.editor.paste-marker-threshold [case-25002]", async (s) => {
      const short = Array.from({ length: 4 }, (_, i) => "Probe line " + i).join("\n");
      await s.write(paste(short));
      await s.waitForText("Probe line 3");
      assert(!s.vt.screenText().includes("[paste #"), "four lines were collapsed");
      await s.write(KEY.CTRL_C);
      await draft(s, "");
      const long = short + "\nProbe line 4\nProbe line 5\nProbe line 6\nProbe line 7\nProbe line 8\nProbe line 9\nProbe line 10";
      await s.write(paste(long));
      await draft(s, "[paste #1 +11 lines]");
      await exactPrompt(s, long);
    });

    await live("batch13.editor.alt-word-motion-crosses-whole-paste-marker [case-25007]", async (s) => {
      await s.write("prefix " + paste(twentyLines) + " suffix");
      await draft(s, "prefix " + pasteMarker + " suffix");
      await s.write(KEY.ALT_B);
      await draft(s, "prefix " + pasteMarker + " suffix", 3 + "prefix  ".length + pasteMarker.length);
      await s.write(KEY.ALT_B);
      await draft(s, "prefix " + pasteMarker + " suffix", 3 + "prefix ".length);
      await s.write(KEY.ALT_F);
      await draft(s, "prefix " + pasteMarker + " suffix", 3 + "prefix ".length + pasteMarker.length);
    });

    // Attachment and force-mode completion use the real workspace index.
    const awaitPaths = (s: PtySession, expected: readonly string[]) =>
      s.waitForPredicate(() => expected.every((path) => completionPaths(s).includes(path)),
        "attachment choices " + expected.join(", "));

    for (const [name, files, queries] of [
      ["batch13.complete.cjk-trigger-boundaries [#24750]", ["README.txt"],
        [["查看，@readme.txt", "README.txt"], ["查看。@readme.txt", "README.txt"]]],
      ["batch13.complete.attachment-after-opening-wrapper [#24751]", ["README.txt"],
        [["see (@readme.txt", "README.txt"], ["see `@readme.txt", "README.txt"]]],
      ["batch13.complete.non-ascii-path-with-embedded-at-sign [case-24752]", ["文档/资料@附件.md"],
        [["查看：@文档/资料@", "文档/资料@附件.md"]]],
      ["batch13.complete.literal-pattern-metacharacters [case-24756]", ["pages/[id].tsx", "pages/index.tsx", "pages/(group).ts"],
        [["@pages/[", "pages/[id].tsx"], ["@pages/(", "pages/(group).ts"], ["@[id", "pages/[id].tsx"]]],
      ["batch13.complete.leading-hyphen-query [#24757]", ["src/-config.ts", "-top.ts", "flag--no-ignore.ts"],
        [["@src/-config", "src/-config.ts"], ["@-top", "-top.ts"], ["@--no-ignore", "flag--no-ignore.ts"]]],
      ["batch13.complete.nested-path-by-basename [case-24760]", ["packages/ui/index.ts"],
        [["@index", "packages/ui/index.ts"]]],
    ] as const) {
      await live(name, async (s) => {
        for (const [input, path] of queries) {
          await s.write(input);
          await awaitPaths(s, [path]);
          assert(completionPaths(s).join("\n") === path, "unexpected attachment choices: " + completionPaths(s).join(", "));
          const expected = input.slice(0, input.indexOf("@") + 1) + path;
          await s.write(KEY.TAB);
          await draft(s, expected, 4 + strDisplayWidth(expected));
          await s.write(KEY.CTRL_C);
          await draft(s, "");
        }
        assert(mock.requests.length === 0, "completion submitted a prompt");
      }, 100, 28, (env) => addPaths(env, files));
    }

    await live("batch13.complete.empty-at-lists-files-and-directories [case-24747]", async (s) => {
      await s.write("@");
      await awaitPaths(s, ["src/", "README.md"]);
      const paths = completionPaths(s).sort();
      assert(paths.join(", ") === "README.md, src/", "unexpected empty-query choices: " + paths.join(", "));
    }, 100, 28, (env) => {
      for (const path of ["notes", "alpha.txt", "alpha_two.txt", "beta.txt", "src/main.blood", "src/math.blood"]) {
        rmSync(join(env.cwd, path), { recursive: true });
      }
    });

    await live("batch13.complete.email-addresses-are-literal [#24754]", async (s) => {
      for (const prefix of ["user", "查看", "か\u3099", "Ａ"]) {
        const input = prefix + "@example.com";
        await s.write(input);
        await draft(s, input);
        await s.waitForStable(180);
        assert(completionPaths(s).length === 0, "email prefix opened the attachment menu: " + input);
        await s.write(KEY.CTRL_C);
        await draft(s, "");
      }
      await s.write("@example.com");
      await awaitPaths(s, ["example.com"]);
    }, 100, 28, (env) => addPaths(env, ["example.com"]));

    await live("batch13.complete.ranks-directories-before-files [case-24759]", async (s) => {
      await s.write("@src");
      await awaitPaths(s, ["src/", "src.txt"]);
      assert(completionPaths(s)[0] === "src/", "directory did not rank first");
      await s.write(KEY.TAB);
      await draft(s, "@src/", 8);
    }, 100, 28, (env) => addPaths(env, ["src.txt"]));

    await live("batch13.complete.quotes-and-enters-a-cjk-directory [#24766]", async (s) => {
      for (const [prefix, directory] of [
        ["space", "space folder"], ["wide", "wide　folder"], ["comma", "comma，folder"], ["stop", "stop。folder"],
      ]) {
        await s.write("@" + prefix);
        await awaitPaths(s, [directory + "/"]);
        await s.write(KEY.TAB);
        await draft(s, '@"' + directory + '/"', 6 + strDisplayWidth(directory));
        await awaitPaths(s, [directory + "/test.txt"]);
        await s.write(KEY.TAB);
        await draft(s, '@"' + directory + '/test.txt"');
        await s.write(KEY.CTRL_C);
        await draft(s, "");
      }
    }, 112, 28, (env) => addPaths(env, [
      "space folder/test.txt", "wide　folder/test.txt", "comma，folder/test.txt", "stop。folder/test.txt",
    ]));

    await live("batch13.complete.continues-inside-quoted-path [#24772]", async (s) => {
      await s.write('Open @"my folder/ma');
      await awaitPaths(s, ["my folder/main.ts"]);
      await s.write(KEY.TAB);
      await draft(s, 'Open @"my folder/main.ts"', 29);
      await exactPrompt(s, 'Open @"my folder/main.ts" ');
    }, 100, 28, (env) => addPaths(env, ["my folder/main.ts"]));

    for (const [name, files, cases] of [
      ["batch13.complete.cjk-force-prefix [#24777]", ["文档/说明.md"],
        [["查看 文档/说", "查看 文档/说明.md"], ["查看，文档/说", "查看，文档/说明.md"]]],
      ["batch13.complete.force-path-after-wrappers [case-24780]", ["src/main.ts"],
        [["see (./src/main.t", "see (./src/main.ts"], ["see [src/main.t", "see [src/main.ts"],
          ["see {src/main.t", "see {src/main.ts"], ["see <src/main.t", "see <src/main.ts"],
          ["see `src/main.t", "see `src/main.ts"]]],
      ["batch13.complete.quoted-force-path-after-wrapper [case-24781]", ["my dir/main.ts"],
        [['see ("my dir/ma', 'see ("my dir/main.ts"']]],
      ["batch13.complete.balanced-wrappers-are-path-characters [case-24782]", ["[slug]/page.tsx", "(group)/layout.tsx"],
        [["see [slug]/pa", "see [slug]/page.tsx"], ["see (group)/la", "see (group)/layout.tsx"],
          ["see ./[slug]/pa", "see ./[slug]/page.tsx"]]],
    ] as const) {
      await live(name, async (s) => {
        for (const [input, expected] of cases) {
          await s.write(input + KEY.TAB);
          await draft(s, expected, 3 + strDisplayWidth(expected));
          await s.write(KEY.CTRL_C);
          await draft(s, "");
        }
        assert(mock.requests.length === 0, "force completion submitted a prompt");
      }, 100, 28, (env) => addPaths(env, files));
    }

    await live("batch13.complete.force-menu-refines-as-you-type [#24953]", async (s) => {
      await s.write("open src/pa" + KEY.TAB);
      await selected(s, "src/page-00.txt");
      await s.write("ge-09");
      await selected(s, "src/page-09.txt");
      assert(!s.vt.screenText().includes("src/page-00.txt"), "stale force-completion row remained");
      await s.write(KEY.TAB);
      await draft(s, "open src/page-09.txt", 23);
    }, 100, 28, makePages);

    await live("batch13.command.unique-model-prefix-is-selected-while-typing [#24963]", async (s) => {
      await s.write("/model local/mock-");
      await s.waitForText("local/mock-model");
      await s.waitForText("local/mock-fast");
      await s.write("f");
      await draft(s, "/model local/mock-f");
      await selected(s, "local/mock-fast");
      await s.write(KEY.ENTER);
      await draft(s, "/model local/mock-fast");
      assert(mock.requests.length === 0, "accepting a model argument submitted a prompt");
      await s.write(KEY.ENTER);
      await s.waitForText("Switched model to local/mock-fast");
      await s.waitForIdlePrompt();
      await exactPromptAfterTyping(s, "Use the model from the unique prefix");
      assert(mock.requests[0].model === "mock-fast", "the selected prefix changed to a different model");
    });



    // Check complete painted rows, retaining the indentation inside the Markdown.
    const assertMarkdownRows = async (s: PtySession, source: string, expected: readonly string[]) => {
      const before = "Sample start";
      const after = "Sample end";
      await markdownTurn(s, before + "\n\n" + source + "\n\n" + after);
      const rows = s.vt.lines();
      const start = rowOf(s, before);
      const end = rowOf(s, after);
      const margin = rows[start].indexOf(before);
      const actual = rows.slice(start + 1, end).map((line) => line.slice(margin).trimEnd());
      assert(actual.join("\n") === ["", ...expected, ""].join("\n"),
        "unexpected Markdown rows: " + JSON.stringify(actual));
    };

    for (const [name, examples] of [
      ["batch13.latex.accents-and-binomial [#25168]", [
        [String.raw`\binom{n}{k}+\vec{x}+\hat{y}+\overline{AB}`, "(n choose k)+x⃗+ŷ+overline(AB)"],
      ]],
      ["batch13.latex.extended-symbols-and-negation [#25169]", [
        [String.raw`\epsilon+\varepsilon+\varsigma+\varkappa+\oplus+\otimes+\therefore+\because`, "ϵ+ε+ς+ϰ+⊕+⊗+∴+∵"],
        [String.raw`A\not\subseteq B,\quad x\not\in X`, "A ⊈ B, x ∉ X"],
      ]],
      ["batch13.latex.invisible-delimiter [#25171]", [
        [String.raw`\lvert{x}\rvert+\lVert{v}\rVert+\left.\frac{dy}{dx}\right|_{x=0}`, "|x|+‖v‖+dy/(dx)|ₓ₌₀"],
        [String.raw`\left\lbrace x \middle| x>0 \right\rbrace`, "{ x | x > 0 }"],
      ]],
      ["batch13.latex.named-and-modular-operators [#25172]", [
        [String.raw`\operatorname*{arg\,max}_{x\in X} f(x)`, "arg max[x∈X] f(x)"],
        [String.raw`a\bmod n,\quad a\equiv b\pmod n`, "a mod n, a ≡ b (mod n)"],
        [String.raw`\overset{!}{=}+\underset{n}{x}+\stackrel{def}{=}`, "=^!+xₙ+=ᵈᵉᶠ"],
      ]],
      ["batch13.latex.indexed-roots-and-accents [#25173]", [
        [String.raw`\sqrt[2]{x}+\sqrt[3]{x}+\sqrt[4]{x}+\sqrt[n]{x}+\sqrt[k]{x+1}`, "√x+∛x+∜x+ⁿ√x+ᵏ√(x+1)"],
        [String.raw`\acute{x}+\grave{y}+\widehat{xyz}+\overrightarrow{AB}`, "x́+ỳ+widehat(xyz)+overrightarrow(AB)"],
        [String.raw`\textnormal{hello}+\mbox{world}+\boldsymbol{x}+{\rm roman}+{\bf bold}+{\it italic}+{\sf sans}+{\tt mono}+{\cal calligraphic}+{\sl slanted}`,
          "hello+world+x+roman+bold+italic+sans+mono+calligraphic+slanted"],
      ]],
      ["batch13.latex.operator-spacing [#25177]", [
        ["x=y", "x = y"], ["x =y", "x = y"], ["x_{i=0}", "xᵢ₌₀"],
        [String.raw`x\neq0`, "x ≠ 0"], [String.raw`A\to B`, "A → B"],
        [String.raw`\pi\cdot\frac{1}{\pi}`, "π · 1/π"], [String.raw`\sin\theta`, "sin θ"],
        [String.raw`\sin^2 x`, "sin² x"], [String.raw`-\sin\theta`, "-sin θ"],
        [String.raw`i\sin\theta`, "i sin θ"], [String.raw`\det(A)`, "det(A)"],
      ]],
    ] as const) {
      await live(name, async (s) => {
        const sources = examples.map(([input], i) => "Equation " + (i + 1) + ": \\(" + input + "\\)");
        await markdownTurn(s, sources.join("\n\n"));
        for (const [i, [, expected]] of examples.entries()) {
          const label = "Equation " + (i + 1) + ": ";
          const actual = s.vt.lines()[rowOf(s, label)].trim();
          assert(actual === label + expected, "unexpected math row: " + actual);
        }
      }, 100, 40);
    }

    for (const [name, examples] of [
      ["batch13.latex.multiline-display-environments [#25174]", [
        [String.raw`\begin{equation}\begin{split}a&=b\\&=c\end{split}\end{equation}`, ["a = b", "= c"]],
        [String.raw`\begin{alignedat}{2}a&=b&\quad c&=d\\e&=f&g&=h\end{alignedat}`, ["a = b c = d", "e = f g = h"]],
      ]],
      ["batch13.latex.case-alignment-and-matrix-columns [#25175]", [
        [String.raw`f(x)=\begin{cases}a & x<0 \\ b & \text{if }x=0 \\ c & \text{otherwise}\end{cases}`,
          ["       ⎧ a if x < 0", "f(x) = ⎨ b if x = 0", "       ⎩ c otherwise"]],
        [String.raw`\begin{pmatrix}1&200\\3000&4\end{pmatrix}`, ["⎛ 1    │ 200 ⎞", "⎝ 3000 │ 4   ⎠"]],
      ]],
      ["batch13.latex.adjacent-matrices-with-fractions [#25176]", [
        [String.raw`\mathbf w
=
R\left(\frac{\pi}{4}\right)
\begin{pmatrix}1\\0\end{pmatrix}
=
\begin{pmatrix}\frac{\sqrt{2}}{2}\\\frac{\sqrt{2}}{2}\end{pmatrix}.`,
          ["       π", "w = R( ─ ) ⎛ 1 ⎞ = ⎛ (√2)/2 ⎞", "       4   ⎝ 0 ⎠   ⎝ (√2)/2 ⎠."]],
        [String.raw`\sum_{i=0}^n x_i=\begin{pmatrix}a&b\\c&d\end{pmatrix}.`,
          [" n", " ∑  xᵢ = ⎛ a │ b ⎞", "i=0      ⎝ c │ d ⎠."]],
      ]],
      ["batch13.latex.control-space-across-line-ending [#25178]", [
        ["\\boxed{\n(1,1,1),\\ (1,1,2),\\ (1,2,5),\\ (1,5,13),\\ (2,5,29),\\\n(1,13,34),\\ (1,34,89)\n}.",
          ["[(1,1,1), (1,1,2), (1,2,5), (1,5,13), (2,5,29), (1,13,34), (1,34,89)]."]],
      ]],
      ["batch13.latex.display-operator-limits [#25179]", [
        [String.raw`\sum_{i=0}^n x_i`, [" n", " ∑  xᵢ", "i=0"]],
        [String.raw`\min_{x\in X} f(x)`, ["min f(x)", "x∈X"]],
        [String.raw`\int\nolimits_0^1 f(x)\,dx`, ["∫₀¹ f(x) dx"]],
        [String.raw`\int\limits_0^1 f(x)\,dx`, ["1", "∫ f(x) dx", "0"]],
      ]],
      ["batch13.latex.even-cases-center-on-middle-brace [#25180]", [
        [String.raw`f(x) = \begin{cases} x^{2} & x \geq 0 \\ -x & x < 0 \end{cases}`,
          ["       ⎧ x² if x ≥ 0", "f(x) = ⎨", "       ⎩ -x if x < 0"]],
      ]],
      ["batch13.latex.stacked-display-fractions [#25181]", [
        [String.raw`x=\frac{-b\pm\sqrt{b^2-4ac}}{2a}`, ["    -b±√(b²-4ac)", "x = ────────────", "         2a"]],
        [String.raw`\frac{x^2+1}{x-1}`, ["x²+1", "────", "x-1"]],
        ["\\frac{1}\n{2}", ["1", "─", "2"]],
      ]],
      ["batch13.latex.nested-fractions-stay-linear [#25182]", [
        [String.raw`\frac{\frac{x^2+1}{x-1}-\frac{2x}{x+1}}{\frac{x}{x^2-1}}`,
          ["(x²+1)/(x-1)-2x/(x+1)", "─────────────────────", "      x/(x²-1)"]],
        [String.raw`\frac{1+\frac{1}{1+\frac{1}{x}}}{1-\frac{1}{1-\frac{1}{x}}}`,
          ["1+1/(1+1/x)", "───────────", "1-1/(1-1/x)"]],
      ]],
      ["batch13.latex.nested-scripts-and-linear-script-fractions [#25183]", [
        [String.raw`\partial_tU_2(t,0)=Aj_*(1-t)^{-A-1}.\qquad x^{n^2}+x_{i_j}`,
          ["                            2", "                    -A-1   n",
            "∂ₜU₂(t,0) = Aj (1-t)    . x  +x", "              *                i", "                                j"]],
        [String.raw`e^{\frac{1}{2}}+\tfrac{1}{2}`, ["e^(1/2)+1/2"]],
      ]],
    ] as const) {
      await live(name, async (s) => {
        const source = examples.map(([input]) => "$$\n" + input + "\n$$").join("\n\n");
        const expected = examples.flatMap(([, rows], i) => i === 0 ? [...rows] : ["", ...rows]);
        await assertMarkdownRows(s, source, expected);
      }, 102, 38);
    }

    const mathTableSource = ["| A | B |", "|---|---|", "| 1 | 2 |"].join("\n");
    const mathTableRows = ["┌───┬───┐", "│ A │ B │", "├───┼───┤", "│ 1 │ 2 │", "└───┴───┘"];
    for (const [name, source, expected] of [
      ["batch13.markdown.normalizes-ordered-markers [#25222]",
        "1. alpha\n1. beta\n1. gamma", ["1. alpha", "2. beta", "3. gamma"]],
      ["batch13.markdown.loose-list-keeps-blank-rows [case-25225]",
        "- alpha\n\n- beta\n\n- gamma", ["- alpha", "", "- beta", "", "- gamma"]],
      ["batch13.markdown.display-bracket-delimiters [#25254]",
        "\\[\nE \\approx \\frac{0.1\\ \\text{lux}}{100\\ \\text{lm/W}}\n\\]",
        ["    0.1 lux", "E ≈ ────────", "    100 lm/W"]],
      ["batch13.markdown.currency-shell-variables-and-code-are-literal [case-25258]",
        "Price $5, then $10. Read $HOME and `$x^2$`.", ["Price $5, then $10. Read $HOME and $x^2$."]],
      ["batch13.markdown.unclosed-currency-dollars-preserve-list [case-25259]",
        "- **A:** costs +$50 (once).\n- **B:** next.", ["- A: costs +$50 (once).", "- B: next."]],
      ["batch13.markdown.unsupported-and-incomplete-math-stays-literal [case-25260]",
        "Unknown $x + \\unknown{y}$ after\n\nStreaming $\\mathbb{C}^3",
        ["Unknown $x + \\unknown{y}$ after", "", "Streaming $\\mathbb{C}^3"]],
      ["batch13.markdown.escaped-math-and-code-fences-stay-literal [#25262]",
        "Escaped \\$x-y\\$.\n\n```text\n$\\mathbb{C}^3$\n```",
        ["Escaped $x-y$.", "", "```text", "  $\\mathbb{C}^3$", "```"]],
      ["batch13.markdown.orphan-math-does-not-consume-table-or-next-formula [#25267]",
        "$$\nx = 1\n\n" + mathTableSource + "\n\n$$\ny^2\n$$",
        ["$$", "x = 1", "", ...mathTableRows, "", "y²"]],
      ["batch13.markdown.pipe-free-aligner-after-orphan-math [#25268]",
        "$$\n\n| A |\n:---:\n| 1 |", ["$$", "", "┌───┐", "│ A │", "├───┤", "│ 1 │", "└───┘"]],
      ["batch13.markdown.pipe-free-header-after-orphan-math [#25271]",
        "$$\nx^2\n\nValue\n| --- |\n1", ["$$", "x^2", "", "┌───────┐", "│ Value │", "├───────┤", "│ 1     │", "└───────┘"]],
      ["batch13.markdown.table-after-closed-multiline-math [#25272]",
        "$$\na\n+ b\n$$\n\n" + mathTableSource, ["a + b", "", ...mathTableRows]],
      ["batch13.markdown.one-blank-row-after-heading [case-25284]", "## Title\n\nParagraph", ["Title", "", "Paragraph"]],
      ["batch13.markdown.one-blank-row-after-quote [#25286]", "> Quoted\n\nParagraph", ["│ Quoted", "", "Paragraph"]],
      ["batch13.markdown.comment-only-blocks-collapse-blank-rows [#25323]",
        "<!-- start -->\n\n## [1.0.0]\n\n<!-- a -->\n\n- item\n\n<!-- b -->\n\n## [0.9.0]\n\n<!-- end -->",
        ["[1.0.0]", "", "- item", "", "[0.9.0]"]],
    ] as const) {
      await live(name, async (s) => {
        await assertMarkdownRows(s, source, expected);
      }, 92, 32);
    }

    await live("batch13.markdown.commonmark-flanking-in-ascii-words [#25304]", async (s) => {
      await assertMarkdownRows(s, "a**b**c and a_b_c and (**bold**).", ["abc and a_b_c and (bold)."]);
      const row = s.vt.grid[rowOf(s, "a_b_c")];
      assert(row.filter((cell) => cell.bold).map((cell) => cell.ch).join("") === "bbold",
        "intraword asterisks or underscores used the wrong emphasis rule");
    }, 92, 32);

    await live("batch13.markdown.math-inside-lists-and-tables [#25257]", async (s) => {
      await markdownTurn(s, "- $F_1 = u^2$\n\n| Space | Value |\n| --- | --- |\n| Domain | $\\mathbb{C}^3$ |");
      const rows = s.vt.lines();
      assert(rows[rowOf(s, "F₁")].trim() === "- F₁ = u²", "inline formula lost its list bullet");
      assert(rows[rowOf(s, "Domain")].trim() === "│ Domain │ ℂ³    │", "rendered formula did not fit its table cell");
    });

    await live("batch13.markdown.cjk-punctuation-in-link-targets [#25307]", async (s) => {
      const url = "https://example.test/中文，路径·テスト・한글…—。";
      await markdownTurn(s, "[文档](" + url + ")\n\n<" + url + ">\n\nUnlinked tail");
      for (const label of ["文档", url]) {
        const row = s.vt.grid[rowOf(s, label)];
        const linked = row.filter((cell) => cell.link === url && cell.width > 0).map((cell) => cell.ch).join("");
        assert(linked === label, "link target or visible label changed: " + linked);
      }
      assert(s.vt.grid[rowOf(s, "Unlinked tail")].every((cell) => !cell.link), "hyperlink leaked into following text");
    }, 104, 28, hyperlinkEnv);

    await live("batch13.markdown.linked-email-and-mailto-target [#25315]", async (s) => {
      const target = "mailto:editor@example.test";
      await markdownTurn(s, "[Email the editor](" + target + ")\n\nPlain text");
      const y = rowOf(s, "Email the editor");
      assert(s.vt.lines()[y].trim() === "Email the editor", "terminal printed a duplicate target");
      const linked = s.vt.grid[y].filter((cell) => cell.link === target).map((cell) => cell.ch).join("");
      assert(linked === "Email the editor", "mail link target was absent or extended beyond its label");
    }, 88, 28, hyperlinkEnv);

    await live("batch13.markdown.bare-url-gets-osc8-without-following-text [#25319]", async (s) => {
      const url = "https://example.test/guide";
      await markdownTurn(s, "See " + url + " for details.");
      const y = rowOf(s, "for details");
      assert(s.vt.lines()[y].trim() === "See " + url + " for details.", "bare URL duplicated its target");
      const linked = s.vt.grid[y].filter((cell) => cell.link === url).map((cell) => cell.ch).join("");
      assert(linked === url, "OSC 8 target did not cover exactly the bare URL");
    }, 88, 28, hyperlinkEnv);



    await live("batch13.overlay.cursor-visible-after-close [#25419]", async (s) => {
      await openSelector(s, "/thinking", "Thinking Level");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Thinking Level ─");
      await draft(s, "", 3);
      assert(s.vt.cursorVisible, "selector close left the terminal cursor hidden");
      await s.write("editor remains focused");
      await draft(s, "editor remains focused", 25);
    });

    await live("batch13.overlay.viewport-keys-stay-with-the-picker [#25769]", async (s) => {
      await markdownTurn(s, wheelHistory);
      await openSelector(s, "/model", "Model Selector");
      await s.waitForText("→ ✓ mock-model [local]");
      await s.write(KEY.PGDN);
      await s.waitForText("→   mock-fast [local]");
      await s.write(KEY.ESC);
      await s.waitForText("VIEW_74");
      assert(!s.vt.screenText().includes("VIEW_00"), "picker PageDown moved the transcript");
    }, 88, 25);

    await live("batch13.render.width-change-repaints-cells-and-cursor [#25801]", async (s) => {
      const input = "東京 before wrapping " + "xyz".repeat(8);
      await s.write(input);
      await draft(s, input, 3 + strDisplayWidth(input));
      await reflow(s, 34, 28, "東京 before wrapping");
      assert(composerRows(s).join(" ") === input, "narrow repaint lost draft text or wrap boundaries");
      await reflow(s, 82, 28, input);
      await draft(s, input, 3 + strDisplayWidth(input));
      await exactPrompt(s, input);
    }, 82, 28);

    await live("batch13.render.key-modifiers-route-viewport-and-composer [#25729]", async (s) => {
      await markdownTurn(s, wheelHistory);
      await s.write("first line" + KEY.SHIFT_ENTER + "second line" + KEY.HOME);
      await s.waitForPredicate(() => s.vt.cx === 3 && s.vt.lineText(s.vt.cy).includes("second line"),
        "Home moved to the start of the active composer row");
      await s.write("\x1b[1;5H");
      await s.waitForText("VIEW_00");
      await s.write(KEY.END);
      await s.waitForPredicate(() => s.vt.cx === 14 && s.vt.lineText(s.vt.cy).includes("second line"),
        "End moved to the end of the active composer row");
      assert(!s.vt.screenText().includes("VIEW_74"), "unmodified End jumped the transcript");
      await s.write("\x1b[1;5F");
      await s.waitForText("VIEW_74");
      await exactPrompt(s, "first line\nsecond line", 2);
    }, 84, 26);

    await live("batch13.render.tmux-mouse-mode-is-button-motion [#25711]", async (s) => {
      assert(s.vt.rawLog.includes("\x1b[?1002h") && s.vt.rawLog.includes("\x1b[?1006h"),
        "mux mode omitted button motion or SGR mouse encoding");
      assert(!s.vt.rawLog.includes("\x1b[?1003h"), "mux mode enabled all-motion tracking");
      await quitAndVerify(s);
      assert(s.vt.rawLog.includes("\x1b[?1002l"), "exit left button-motion tracking enabled");
    }, 84, 24, (env) => { env.env.TERM = "tmux-256color"; });

    await live("batch13.status.negotiation-reports-current-blocked-state [#25664]", async (s) => {
      await openSelector(s, "/trust", "Project Trust");
      assert(s.vt.rawLog.includes(oscStatus("?")) && !s.vt.rawLog.includes("state=blocked"),
        "dialog emitted status before negotiation");
      await s.write(oscStatus("?"));
      const title = Buffer.from("Trust project folder?").toString("base64");
      const blocked = oscStatus("state=blocked:app=pi:kind=permission:msg=" + title);
      await s.waitForPredicate(() => s.vt.rawLog.includes(blocked), "negotiation emitted the current blocked state");
      assert(!s.vt.rawLog.includes(oscStatus("state=idle:app=pi")), "stale idle state was emitted before blocked state");
      await s.write("\x1b[?62;4;52c" + KEY.ESC);
      await s.waitForPredicate(() => s.vt.rawLog.includes(oscStatus("state=idle:app=pi")), "idle state after dismissal");
    });

    await live("batch13.status.explicit-opt-in-skips-discovery [#25666]", async (s) => {
      assert(!s.vt.rawLog.includes(oscStatus("?")), "explicit opt-in still probed the terminal");
      assert(s.vt.rawLog.includes(oscStatus("state=idle:app=pi")), "explicit opt-in did not report idle on startup");
      await openSelector(s, "/trust", "Project Trust");
      await s.waitForPredicate(() => s.vt.rawLog.includes("\x1b]7501;state=blocked:app=pi:kind=permission:"),
        "program status transitioned to blocked");
      await s.write(KEY.ESC);
      await quitAndVerify(s);
      assert(s.vt.rawLog.includes(oscStatus("state=clear")), "program status was not cleared on exit");
    }, 84, 24, (env) => { env.env.PI_PROGRAM_STATUS = "1"; });

    await live("batch13.status.bel-terminated-query-reply-with-future-pair [#25443]", async (s) => {
      await s.write("\x1b]7501;?future=1\x07" + "status reply stayed out of the composer");
      await draft(s, "status reply stayed out of the composer", 42);
      await s.waitForPredicate(() => s.vt.rawLog.includes(oscStatus("state=idle:app=pi")),
        "status query echo ending in BEL enabled reporting");
      await exactPrompt(s, "status reply stayed out of the composer");
    });

    await live("batch13.footer.git-head-resolves-from-nested-cwd [#19707]", async (s) => {
      const footer = s.vt.lines().find((line) => line.includes("tui-test"));
      assert(footer?.includes("scratch/deep"), "footer omitted repository branch or nested working directory");
    }, 108, 28, (env) => {
      env.cwd = join(env.cwd, "scratch", "deep");
      mkdirSync(env.cwd, { recursive: true });
    });

    await runScenario("batch13.theme.explicit-selection-replaces-startup-theme [#21902]", async (env) => {
      const settingsPath = join(env.agentDir, "settings.json");
      writeFileSync(settingsPath, JSON.stringify({ theme: "system" }));
      const s = await launchMito(bin, env, 96, 32, ["--use-theme", "light"]);
      try {
        await markdownTurn(s, "Theme appearance sample");
        const prompt = "Render the formatting sample";
        const promptBackground = () => {
          const y = rowOf(s, prompt);
          return s.vt.grid[y][s.vt.lines()[y].indexOf(prompt)].bg;
        };
        const startupBackground = promptBackground();
        await openSelector(s, "/settings", "Settings");
        await s.write("theme" + KEY.ENTER);
        await s.waitForText("── Theme Selector ─");
        await s.waitForText("→ ✓ light");
        await s.write(KEY.UP);
        await s.waitForText("→   dark");
        await s.write(KEY.ENTER);
        await s.waitForNoText("── Theme Selector ─");
        await s.write(KEY.ESC);
        await s.waitForIdlePrompt();
        await s.waitForPredicate(() => promptBackground() !== startupBackground, "dark theme repainted the transcript");
        const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
        assert(settings.theme === "dark", "explicit theme choice was not saved");
        s.vt.assertCleanFrame();
        return "the theme selection repainted the existing transcript and saved dark";
      } finally {
        await s.killAndClose();
      }
    });


    // Batch 4. Exercise editor transitions through the real keyboard decoder and PTY.
    const undo = KEY.CTRL_MINUS_CSI_U;
    const altBackspace = KEY.ESC + KEY.BS;
    for (const [name, steps] of [
      ["batch14.editor.ignores-unsupported-csi-u-modifiers [#24843]", [["\x1b[99;9uX", "X"]]],
      ["batch14.editor.kill-prefix-and-yank [#24891]", [
        ["hello world" + KEY.CTRL_A + KEY.RIGHT.repeat(6) + KEY.CTRL_U, "world"],
        [KEY.CTRL_Y, "hello world"],
      ]],
      ["batch14.editor.kill-suffix-and-yank [#24892]", [
        ["hello world", "hello world"], [KEY.CTRL_A + KEY.CTRL_K, ""], [KEY.CTRL_Y, "hello world"],
      ]],
      ["batch14.editor.cycles-three-kill-entries [#24894]", [
        ["first" + KEY.CTRL_W + "second" + KEY.CTRL_W + "third", "third"], [KEY.CTRL_W, ""],
        [KEY.CTRL_Y, "third"], [KEY.ALT_Y, "second"], [KEY.ALT_Y, "first"], [KEY.ALT_Y, "third"],
      ]],
      ["batch14.editor.backward-kills-coalesce [#24897]", [
        ["one two three", "one two three"], [KEY.CTRL_W.repeat(3), ""], [KEY.CTRL_Y, "one two three"],
      ]],
      ["batch14.editor.typing-breaks-yank-pop-chain [#24901]", [
        ["first" + KEY.CTRL_W + "second" + KEY.CTRL_W + KEY.CTRL_Y, "second"],
        ["x", "secondx"], [KEY.ALT_Y + "!", "secondx!"],
      ]],
      ["batch14.editor.yank-pop-rotation-outlives-draft [#24902]", [
        ["first" + KEY.CTRL_W + "second" + KEY.CTRL_W + "third" + KEY.CTRL_W + KEY.CTRL_Y, "third"],
        [KEY.ALT_Y, "second"], ["x" + KEY.CTRL_C, ""], [KEY.CTRL_Y, "second"],
      ]],
      ["batch14.editor.undo-backspace [#24915]", [["hello" + KEY.BS, "hell"], [undo, "hello"]]],
      ["batch14.editor.undo-forward-delete [#24916]", [
        ["hello" + KEY.CTRL_A + KEY.RIGHT + KEY.DEL, "hllo"], [undo, "hello"],
      ]],
      ["batch14.editor.undo-suffix-kill-restores-caret [#24918]", [
        ["hello world" + KEY.CTRL_A + KEY.RIGHT.repeat(6) + KEY.CTRL_K, "hello", 9],
        [undo, "hello world", 9], ["|", "hello |world"],
      ]],
      ["batch14.editor.undo-prefix-kill [#24919]", [
        ["hello world" + KEY.CTRL_A + KEY.RIGHT.repeat(6) + KEY.CTRL_U, "world"], [undo, "hello world", 9],
      ]],
      ["batch14.editor.undo-yank-restores-empty-draft [#24920]", [
        ["hello " + KEY.CTRL_W + KEY.CTRL_Y, "hello", 9], [undo, ""],
      ]],
      ["batch14.editor.forward-kills-preserve-leading-space [#24908]", [
        ["hello world test" + KEY.CTRL_A + KEY.ALT_D, " world test", 3],
        [KEY.ALT_D, " test", 3], [KEY.CTRL_Y, "hello world test"],
      ]],
    ] as const) {
      await live(name, async (s) => {
        for (const [input, expected, cursor] of steps) {
          const frames = s.vt.syncFrames;
          await s.write(input);
          await s.waitForPredicate(() => s.vt.syncFrames > frames, "keyboard edit painted");
          if (expected === "") {
            await draft(s, "");
          } else {
            const row = s.vt.cy;
            assert(s.vt.lines()[row].slice(3, 3 + expected.length) === expected && s.vt.lines()[row].slice(3 + expected.length).trim() === "",
              "unexpected edited row: " + JSON.stringify(s.vt.lines()[row]));
            if (cursor !== undefined) assert(s.vt.cx === cursor, "keyboard edit moved the caret to " + s.vt.cx);
          }
        }
      });
    }

    await live("batch14.editor.word-deletion-respects-punctuation-and-emoji [#24854]", async (s) => {
      for (const [input, keys, expected] of [
        ["foo bar baz", KEY.CTRL_W, "foo bar "],
        ["foo bar   ", KEY.CTRL_W, "foo "],
        ["foo bar...", KEY.CTRL_W, "foo bar"],
        ["foo.bar", KEY.CTRL_W, "foo."],
        ["foo:bar", KEY.CTRL_W, "foo:"],
        ["line one" + KEY.SHIFT_ENTER + "line two", KEY.CTRL_W, "line one\nline "],
        ["line one" + KEY.SHIFT_ENTER, KEY.CTRL_W, "line one"],
        ["foo 😀😀 bar", KEY.CTRL_W.repeat(2), "foo "],
        ["foo bar", altBackspace, "foo "],
      ] as const) {
        mock.pushTurn({ text: "Word deletion checked" });
        await s.write(input + keys);
        await exactPrompt(s, expected, mock.requests.length + 1);
        await s.waitForIdlePrompt();
      }
    });

    const moveWords = async (s: PtySession, input: string, moves: readonly (readonly [string, number])[]) => {
      await s.write(input);
      await draft(s, input.trimEnd(), 3 + strDisplayWidth(input));
      for (const [key, index] of moves) {
        await s.write(key);
        await draft(s, input.trimEnd(), 3 + strDisplayWidth(input.slice(0, index)));
      }
    };
    for (const [name, input, moves] of [
      ["batch14.editor.control-arrows-stop-at-punctuation [#24855]", "foo bar... baz", [
        [KEY.CTRL_LEFT, 11], [KEY.CTRL_LEFT, 7], [KEY.CTRL_LEFT, 4],
        [KEY.CTRL_RIGHT, 7], [KEY.CTRL_RIGHT, 10], [KEY.CTRL_RIGHT, 14],
      ]],
      ["batch14.editor.backward-across-mixed-cjk-and-latin [#25847]", "你好世界 test",
        [[KEY.ALT_B, 5], [KEY.ALT_B, 2], [KEY.ALT_B, 0]]],
    ] as const) {
      await live(name, async (s) => { await moveWords(s, input, moves); });
    }

    const editorRowsAre = (s: PtySession, expected: readonly string[]) =>
      s.waitForPredicate(() => composerRows(s).join("\n") === expected.join("\n"),
        "composer rows " + JSON.stringify(expected));

    for (const [name, cols, input, expected] of [
      ["batch14.editor.wraps-wide-emoji-as-whole-cells [#24861]", 40, "✅".repeat(19), ["✅".repeat(18), "✅"]],
      ["batch14.editor.wraps-cjk-at-cell-boundaries [#24863]", 40, "日本語テスト".repeat(3) + "日本", ["日本語テスト".repeat(3), "日本"]],
      ["batch14.editor.emoji-straddling-wrap-moves-as-one-cell-pair [#24866]", 40,
        "0123456789".repeat(3) + "01234✅", ["0123456789".repeat(3) + "01234", "✅"]],
    ] as const) {
      await live(name, async (s) => {
        await s.write(input);
        await editorRowsAre(s, expected);
        const tail = expected[expected.length - 1];
        assert(s.vt.cx === 3 + strDisplayWidth(tail), "caret drifted after a wide grapheme");
        await exactPrompt(s, input);
      }, cols, 26);
    }

    await live("batch14.editor.caret-wraps-only-after-next-character [#24867]", async (s) => {
      const fillsRow = "a".repeat(36);
      await s.write(fillsRow);
      await draft(s, fillsRow, 39);
      await editorRowsAre(s, [fillsRow]);
      const firstRow = s.vt.cy;
      await s.write("a");
      await editorRowsAre(s, [fillsRow, "a"]);
      assert(s.vt.cy === firstRow && s.vt.cx === 4, "caret did not move to the continuation row of the bottom-aligned composer");
      await exactPrompt(s, fillsRow + "a");
    }, 40, 26);

    for (const [name, line, last, startingColumn, keys, expectedColumn, firstLine] of [
      ["batch14.editor.sticky-column-survives-empty-line [#24983]", "2222222222x222", "1111111111_111111111111", 10, "", 10, "2222222222x222"],
      ["batch14.editor.left-arrow-resets-sticky-column [#24985]", "1234567890", "1234567890", 5, KEY.LEFT, 4, "1234567890"],
      ["batch14.editor.backspace-resets-sticky-column [#24988]", "1234567890", "1234567890", 8, KEY.BS, 7, "123456790"],
      ["batch14.editor.word-left-resets-sticky-column [#24991]", "hello world", "hello world", 11, KEY.CTRL_LEFT, 6, "hello world"],
    ] as const) {
      await live(name, async (s) => {
        await s.write(line + KEY.SHIFT_ENTER.repeat(2) + last + KEY.CTRL_A + KEY.RIGHT.repeat(startingColumn));
        await editorRowsAre(s, [line, "", last]);
        const bottom = s.vt.cy;
        await s.write(KEY.UP);
        await s.waitForPredicate(() => s.vt.cy === bottom - 1 && s.vt.cx === 3, "caret on empty row");
        await s.write(KEY.UP);
        await s.waitForPredicate(() => s.vt.cy === bottom - 2 && s.vt.cx === startingColumn + 3,
          "caret restored its preferred column");
        if (keys) {
          await s.write(keys + KEY.DOWN.repeat(2));
          await s.waitForPredicate(() => s.vt.cy === bottom && s.vt.cx === expectedColumn + 3,
            "edit established a new preferred column");
          await editorRowsAre(s, [firstLine, "", last]);
        }
      });
    }

    await live("batch14.editor.undo-newline-before-undoing-previous-word [#24913]", async (s) => {
      await s.write("hello" + KEY.CTRL_J + "world");
      await editorRowsAre(s, ["hello", "world"]);
      await s.write(undo);
      await editorRowsAre(s, ["hello", ""]);
      await s.write(undo);
      await editorRowsAre(s, ["hello"]);
    });

    await live("batch14.editor.blank-submissions-do-not-enter-history [#24827]", async (s) => {
      await s.write(KEY.ENTER + "   " + KEY.ENTER + KEY.CTRL_C);
      await s.waitForIdlePrompt();
      assert(mock.requests.length === 0, "empty submission reached the provider");
      await submitHistory(s, ["valid"]);
      await s.write(KEY.UP);
      await draft(s, "valid");
      await s.write(KEY.UP + KEY.END + "!");
      await draft(s, "valid!");
    });


    // Exercise force completion separately from the attachment-triggered menu.
    for (const [name, files, input, expected] of [
      ["batch14.complete.unquoted-separator-ends-path-prefix [#24778]",
        ["资料，归档/说明.md", "归档/说明.md"], "资料，归档/说", "资料，归档/说明.md"],
      ["batch14.complete.quoted-path-keeps-one-closing-quote [#24789]",
        ["my folder/test.txt"], '"my folder/te"' + KEY.LEFT, '"my folder/test.txt"'],
      ["batch14.complete.single-force-choice-applies-without-a-menu [#24951]",
        ["Workspace/member.txt"], "Work", "Workspace/"],
    ] as const) {
      await live(name, async (s) => {
        await s.write(input + KEY.TAB);
        await draft(s, expected);
        await s.waitForNoText("╭─ files");
        assert(mock.requests.length === 0, "forced path choice submitted the prompt");
      }, 100, 28, (env) => addPaths(env, files));
    }

    await live("batch14.complete.force-mode-quotes-directory-and-keeps-completing [#24786]", async (s) => {
      await s.write("my" + KEY.TAB);
      await draft(s, '"my，folder/"', 3 + strDisplayWidth('"my，folder/'));
      await s.write("te" + KEY.TAB);
      await draft(s, '"my，folder/test.txt"');
      assert(mock.requests.length === 0, "quoted directory traversal submitted the prompt");
    }, 100, 28, (env) => addPaths(env, ["my，folder/test.txt"]));

    await live("batch14.complete.continues-in-a-quoted-tab-path [#24788]", async (s) => {
      await s.write('"my folder/"' + KEY.LEFT + KEY.TAB);
      await selected(s, "my folder/other.txt");
      await s.waitForText("│   my folder/test.txt");
      await draft(s, '"my folder/"', 14);
      assert(mock.requests.length === 0, "opening quoted path candidates submitted the prompt");
    }, 100, 28, (env) => addPaths(env, ["my folder/other.txt", "my folder/test.txt"]));

    await live("batch14.complete.force-menu-appears-with-multiple-paths [#24952]", async (s) => {
      await s.write("src" + KEY.TAB);
      await selected(s, "src/");
      await s.waitForText("│   src.txt");
      await draft(s, "src");
      await s.write(KEY.TAB);
      await draft(s, "src/");
      assert(mock.requests.length === 0, "Tab accepted the path by submitting");
    }, 100, 28, (env) => addPaths(env, ["src.txt"]));

    await live("batch14.complete.undo-autocompleted-path [#24934]", async (s) => {
      await s.write("Work" + KEY.TAB);
      await draft(s, "Workspace/");
      await s.write(undo);
      await draft(s, "Work", 7);
      assert(mock.requests.length === 0, "undo sent the path to the provider");
    }, 100, 28, (env) => addPaths(env, ["Workspace/member.txt"]));

    await live("batch14.complete.quoted-cjk-attachment-keeps-following-text [#24753]", async (s) => {
      await s.write('查看：@"我的，文档/说"后文' + KEY.LEFT.repeat(3));
      await awaitPaths(s, ["我的，文档/说明.md"]);
      await s.write(KEY.TAB);
      const prefix = '查看：@"我的，文档/说明.md" ';
      await draft(s, prefix + "后文", 3 + strDisplayWidth(prefix));
    }, 100, 28, (env) => addPaths(env, ["我的，文档/说明.md", "文档/说明.md"]));


    await live("batch14.command.enter-dispatches-the-selected-slash-command [#24942]", async (s) => {
      await s.write("/");
      await selected(s, "/settings");
      await s.write(KEY.ENTER);
      await s.waitForText("── Settings ─");
      assert(mock.requests.length === 0, "slash command was forwarded as a prompt");
    });

    // Adapt upstream component widths to the assistant message's terminal margin.
    for (const [name, cols, source, expected] of [
      ["batch14.markdown.unordered-wrap-uses-hanging-indent [#25228]", 22,
        "- alpha beta gamma delta epsilon", ["- alpha beta gamma", "  delta epsilon"]],
      ["batch14.markdown.multidigit-marker-extends-hanging-indent [#25230]", 23,
        "10. alpha beta gamma delta epsilon", ["10. alpha beta gamma", "    delta epsilon"]],
      ["batch14.markdown.wrapped-nested-bullet-keeps-depth [#25231]", 26,
        "- parent\n  - alpha beta gamma delta epsilon", ["- parent", "    - alpha beta gamma", "      delta epsilon"]],
      ["batch14.markdown.wrapped-bullet-under-ordered-parent [#25232]", 26,
        "1. parent\n   - alpha beta gamma delta epsilon", ["1. parent", "    - alpha beta gamma", "      delta epsilon"]],
      ["batch14.markdown.wrapped-quote-inside-list-keeps-both-prefixes [#25233]", 26,
        "- > alpha beta gamma delta epsilon zeta", ["- │ alpha beta gamma", "  │ delta epsilon zeta"]],
      ["batch14.markdown.table-aligns-left-center-and-right-columns [#25239]", 80,
        "| Left | Center | Right |\n| :--- | :---: | ---: |\n| A | B | C |\n| Long text | Middle | End |",
        ["┌───────────┬────────┬───────┐", "│ Left      │ Center │ Right │", "├───────────┼────────┼───────┤",
          "│ A         │   B    │     C │", "├───────────┼────────┼───────┤", "│ Long text │ Middle │   End │",
          "└───────────┴────────┴───────┘"]],
      ["batch14.markdown.inline-math-delimiter-variants [#25252]", 80,
        String.raw`A map $\mathbb{C}^3 \to \mathbb{C}^3$, $xy$, $x-y$, $-x$, $\frac{1}{2}$, $\rightarrow$, and \(s \to \infty\).`,
        ["A map ℂ³ → ℂ³, xy, x-y, -x, 1/2, →, and s → ∞."]],
      ["batch14.markdown.display-dollars-preserve-math-escapes [#25253]", 80,
        "Before\n\n" + String.raw`$$\{3x+2y,\; x \in \{0, \pm 1\}\}$$` + "\n\nafter",
        ["Before", "", "{3x+2y, x ∈ {0, ± 1}}", "", "after"]],
      ["batch14.markdown.display-matrix-aligns-with-outer-delimiter [#25255]", 80,
        "Consider the matrix\n\n" + String.raw`\[
A=
\begin{pmatrix}
\pi & 0\\
0 & \frac{1}{\pi}
\end{pmatrix}.
\]`,
        ["Consider the matrix", "", "A = ⎛ π │ 0   ⎞", "    ⎝ 0 │ 1/π ⎠."]],
      ["batch14.markdown.display-operator-limits-below-fraction [#25256]", 80,
        String.raw`\[
\lim_{x\to 0}\frac{\frac{\sin x}{x}-1}{\frac{e^x-1}{x}-1}=0
\]`, ["     (sin x)/x-1", "lim  ─────────── = 0", "x→0  (eˣ-1)/x-1"]],
      ["batch14.markdown.orphan-dollar-line-before-table [#25265]", 80,
        "Intro\n\n$$\n\n" + mathTableSource + "\n\nAfter", ["Intro", "", "$$", "", ...mathTableRows, "", "After"]],
      ["batch14.markdown.normalizes-escaped-punctuation [#25274]", 80, String.raw`"\"`, ['""']],
      ["batch14.markdown.keeps-one-blank-line-after-fence [#25279]", 80,
        'hello world\n\n```js\nconst hello = "world";\n```\n\nagain, hello world',
        ["hello world", "", "```js", '  const hello = "world";', "```", "", "again, hello world"]],
      ["batch14.markdown.hides-multiline-html-comment [#25324]", 80, "<!--\nmulti\nline\n-->\ntext", ["text"]],
    ] as const) {
      await live(name, async (s) => {
        if (cols >= 30) {
          await assertMarkdownRows(s, source, expected);
          return;
        }
        await markdownTurn(s, "Sample start\n\n" + source + "\n\nSample end");
        await reflow(s, cols, 34, "Sample end");
        const rows = s.vt.lines();
        const start = rowOf(s, "Sample start");
        const end = rowOf(s, "Sample end");
        const margin = rows[start].indexOf("Sample start");
        const actual = rows.slice(start + 1, end).map((line) => line.slice(margin).trimEnd());
        assert(actual.join("\n") === ["", ...expected, ""].join("\n"),
          "unexpected narrow Markdown rows: " + JSON.stringify(actual));
      }, Math.max(cols, 40), 34);
    }

    const tableBody = (s: PtySession) => {
      const lines = s.vt.lines().map((line) => line.trim());
      const top = lines.findIndex((line) => line.startsWith("┌"));
      const bottom = lines.findIndex((line, y) => y > top && line.startsWith("└"));
      assert(top >= 0 && bottom > top, "expected a complete table with box borders");
      return lines.slice(top + 1, bottom).filter((line) => line.startsWith("│")).map((line) => line.split("│").slice(1, -1));
    };

    await live("batch14.markdown.table-column-keeps-longest-word-whole [#25238]", async (s) => {
      await markdownTurn(s, "| Column One | Column Two |\n| --- | --- |\n| superlongword short | otherword |\n| small | tiny |");
      const rows = tableBody(s);
      const first = rows.find(([cell]) => cell.includes("superlongword"));
      assert(first && first[0].length - 2 >= "superlongword".length, "table split the longest word");
      assert(rows.some(([, cell]) => cell.trim() === "otherword"), "adjacent cell was lost");
    }, 34, 30);

    for (const [name, cols, source, expected] of [
      ["batch14.markdown.wraps-three-column-table-within-width [#25241]", 49,
        "| Command | Description | Example |\n| --- | --- | --- |\n| npm install | Install all dependencies | npm install |\n| npm run build | Build the project | npm run build |",
        [["Command", "npm install", "npm run build"], ["Description", "Install all dependencies", "Build the project"],
          ["Example", "npm install", "npm run build"]]],
      ["batch14.markdown.wraps-long-unbroken-table-cell-token [#25245]", 32,
        "| Value |\n| --- |\n| prefix https://example.com/this/is/a/very/long/url/that/should/wrap |",
        [["Value", "prefix", "https://example.com/this/is/a/very/long/url/that/should/wrap"]]],
    ] as const) {
      await live(name, async (s) => {
        await markdownTurn(s, source);
        const rows = tableBody(s);
        assert(rows.length > 3 && rows.every((cells) => cells.length === expected.length),
          "wrapped table cells escaped their column borders");
        for (const [column, tokens] of expected.entries()) {
          const contents = rows.map((cells) => cells[column]).join("").replace(/\s/g, "");
          assert(contents === tokens.join("").replace(/\s/g, ""), "wrong content in wrapped table column " + column);
        }
      }, cols, 32, (env) => { env.env.PI_HYPERLINKS = "0"; });
    }

    await live("batch14.markdown.one-blank-row-after-divider [#25282]", async (s) => {
      await markdownTurn(s, "hello world\n\n---\n\nagain, hello world");
      const after = rowOf(s, "again, hello world");
      assert(s.vt.lines()[after - 1].trim() === "" && /^─+$/.test(s.vt.lines()[after - 2].trim()),
        "expected exactly one empty row between the divider and the paragraph");
    });

    await live("batch14.markdown.strikethrough-styles-only-the-marked-text [#25300]", async (s) => {
      await markdownTurn(s, "Use ~~strikethrough~~ here");
      const y = rowOf(s, "Use strikethrough here");
      const struck = s.vt.grid[y].filter((cell) => cell.strike).map((cell) => cell.ch).join("");
      assert(struck === "strikethrough", "strikethrough did not cover exactly the marked text");
    });

    await live("batch14.markdown.cjk-punctuation-closes-emphasis [#25303]", async (s) => {
      await markdownTurn(s, "**这是测试。**后面\n\n**一句话说清：**一台机器\n\n字**「引用」**字");
      for (const [visible, bold] of [
        ["这是测试。后面", "这是测试。"], ["一句话说清：一台机器", "一句话说清："], ["字「引用」字", "「引用」"],
      ] as const) {
        const y = rowOf(s, visible);
        const actual = s.vt.grid[y].filter((cell) => cell.bold && cell.width > 0).map((cell) => cell.ch).join("");
        assert(actual === bold, "bold leaked past the CJK punctuation: " + actual);
      }
    });


    for (const [name, source, expected] of [
      ["batch14.markdown.autolink-email-is-not-duplicated [#25310]", "Contact user@example.com for help", "Contact user@example.com for help"],
      ["batch14.markdown.bare-url-is-not-duplicated [#25311]", "Visit https://example.com for more", "Visit https://example.com for more"],
      ["batch14.markdown.mailto-shows-target-without-osc8 [#25313]", "[Email me](mailto:test@example.com)", "Email me (mailto:test@example.com)"],
    ] as const) {
      await live(name, async (s) => {
        await assertMarkdownRows(s, source, [expected]);
        assert(!s.vt.rawLog.includes("\x1b]8;;"), "disabled OSC 8 output was emitted");
      }, 90, 28, (env) => { env.env.PI_HYPERLINKS = "0"; });
    }

    const linkedCells = (s: PtySession, label: string, target: string) => s.vt.grid[rowOf(s, label)]
      .filter((cell) => cell.link === target && cell.width > 0).map((cell) => cell.ch).join("");

    await live("batch14.markdown.bare-urls-stop-at-cjk-punctuation [#25305]", async (s) => {
      const url = "https://example.com/中文?q=搜索#片段";
      await markdownTurn(s, ["，", "。", "」"].map((punct) => url + punct + "后面的中文").join("\n\n"));
      for (const punct of ["，", "。", "」"]) {
        const text = url + punct + "后面的中文";
        assert(linkedCells(s, text, url) === url, "incorrect OSC 8 span before " + punct);
      }
    }, 100, 32, hyperlinkEnv);

    await live("batch14.markdown.bare-urls-retain-cjk-path-characters [#25306]", async (s) => {
      const urls = ["https://example.com紧接着中文", "https://example.com/中文?q=搜索#片段", "https://example.com/テストー한글"];
      await markdownTurn(s, urls.join("\n\n"));
      for (const url of urls) {
        assert(linkedCells(s, url, url) === url, "part of the CJK URL was not in the hyperlink");
      }
    }, 100, 32, hyperlinkEnv);

    await live("batch14.markdown.trims-ascii-punctuation-before-cjk-punctuation [#25308]", async (s) => {
      const url = "https://example.com";
      const text = url + ".，后面的中文";
      await markdownTurn(s, text);
      assert(linkedCells(s, text, url) === url, "ASCII punctuation remained inside the link target");
    }, 100, 32, hyperlinkEnv);

    await live("batch14.markdown.explicit-osc8-link-hides-its-target [#25314]", async (s) => {
      const url = "https://example.com";
      await assertMarkdownRows(s, "[click here](" + url + ")", ["click here"]);
      assert(linkedCells(s, "click here", url) === "click here", "explicit link did not cover its label");
      assert(s.vt.rawLog.includes("\x1b]8;;" + url + "\x1b\\") && s.vt.rawLog.includes("\x1b]8;;\x1b\\"),
        "the PTY did not receive an OSC 8 open and close pair");
    }, 90, 28, hyperlinkEnv);

    for (const [name, terminal, hyperlinks] of [
      ["batch14.terminal.screen-uses-link-fallback [#25589]", { TERM: "screen-256color" }, false],
      ["batch14.terminal.ghostty-enables-terminal-links [#25595]", { TERM_PROGRAM: "ghostty" }, true],
      ["batch14.terminal.kitty-enables-terminal-links [#25597]", { KITTY_WINDOW_ID: "1" }, true],
    ] as const) {
      await live(name, async (s) => {
        const url = "https://example.com";
        await assertMarkdownRows(s, "[click here](" + url + ")", [hyperlinks ? "click here" : "click here (" + url + ")"]);
        assert(linkedCells(s, "click here", url) === (hyperlinks ? "click here" : ""),
          "terminal auto-detection selected the wrong OSC 8 behavior");
      }, 90, 28, (env) => Object.assign(env.env, terminal));
    }

    for (const [name, key, sequence] of [
      ["batch14.keys.kitty-cyrillic-uses-physical-ctrl-shift-p [#25105]", "ctrl+shift+p", "\x1b[1079::112;6u"],
      ["batch14.keys.kitty-ctrl-digit-matches-remapped-command [#25108]", "ctrl+1", "\x1b[49;5u"],
      ["batch14.keys.xterm-control-space-matches-remapped-command [#25125]", "ctrl+space", "\x1b[27;5;32~"],
      ["batch14.keys.xterm-control-slash-matches-remapped-command [#25126]", "ctrl+/", "\x1b[27;5;47~"],
    ] as const) {
      await live(name, async (s) => {
        await s.write(sequence);
        await s.waitForText("── Model Selector ─");
        await s.write(KEY.ESC);
        await s.waitForNoText("── Model Selector ─");
        await draft(s, "");
        assert(mock.requests.length === 0, "custom selector binding submitted input");
      }, 90, 26, (env) => {
        writeFileSync(join(env.agentDir, "keybindings.json"), JSON.stringify({ "app.model.select": key }));
      });
    }

    await live("batch14.keys.kitty-control-without-base-codepoint [#25106]", async (s) => {
      await s.write("draft");
      await draft(s, "draft");
      await s.write("\x1b[99;5u");
      await draft(s, "");
      assert(mock.requests.length === 0, "CSI-u Ctrl+C submitted the draft");
    });

    await live("batch14.keys.ss3-home-end-and-arrows-move-caret [#25144]", async (s) => {
      await s.write("abc" + KEY.SHIFT_ENTER + "def");
      await editorRowsAre(s, ["abc", "def"]);
      const bottom = s.vt.cy;
      for (const [input, x, y] of [
        ["\x1bOH", 3, bottom], ["\x1bOC", 4, bottom], ["\x1bOA", 4, bottom - 1],
        ["\x1bOD", 3, bottom - 1], ["\x1bOF", 6, bottom - 1], ["\x1bOB", 6, bottom],
      ] as const) {
        await s.write(input);
        await s.waitForPredicate(() => s.vt.cx === x && s.vt.cy === y, "SS3 caret movement to " + x + "," + y);
      }
    });

    await live("batch14.theme.browsing-keeps-configured-theme-marked [#21222]", async (s, env) => {
      await openSelector(s, "/settings", "Settings");
      await s.write("theme" + KEY.ENTER);
      await s.waitForText("→ ✓ dark");
      await s.write(KEY.DOWN);
      await s.waitForText("→   light");
      await s.waitForText("✓ dark");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Theme Selector ─");
      const settings = JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8"));
      assert(settings.theme === "dark", "browsing and canceling changed the persisted theme");
    });

    await live("batch14.overlay.settings-search-keeps-space-in-query [#25464]", async (s, env) => {
      const path = join(env.agentDir, "settings.json");
      const settings = readFileSync(path, "utf8");
      await openSelector(s, "/settings", "Settings");
      await s.write("TUI mode");
      await s.waitForText("> TUI mode");
      assert(readFileSync(path, "utf8") === settings, "space in the settings query changed configuration");
      await s.write(KEY.ESC);
      await s.waitForIdlePrompt();
    });


    await live("batch14.status.trust-confirmation-reports-permission [#21277]", async (s) => {
      await openSelector(s, "/trust", "Project Trust");
      const title = Buffer.from("Trust project folder?").toString("base64");
      const blocked = oscStatus("state=blocked:app=pi:kind=permission:msg=" + title);
      await s.waitForPredicate(() => s.vt.rawLog.includes(blocked), "trust confirmation reported its permission request");
      const offset = s.vt.rawLog.length;
      await s.write(KEY.DOWN.repeat(2));
      await s.waitForText("→   Trust for this session only");
      await s.write(KEY.ENTER);
      await s.waitForNoText("── Project Trust ─");
      await s.waitForPredicate(() => s.vt.rawLog.slice(offset).includes(oscStatus("state=idle:app=pi")),
        "program status returned to idle after the trust decision");
    }, 90, 28, (env) => { env.env.PI_PROGRAM_STATUS = "1"; });

    await live("batch14.render.height-resize-repaints-transcript-and-caret [#25799]", async (s) => {
      await markdownTurn(s, "Line 0\n\nLine 1\n\nLine 2");
      await s.write("draft");
      await draft(s, "draft", 8);
      const caretRow = s.vt.cy;
      await reflow(s, 78, 34, "Line 0");
      assert(rowOf(s, "Line 0") < rowOf(s, "Line 1") && rowOf(s, "Line 1") < rowOf(s, "Line 2"),
        "height-only resize lost or reordered transcript rows");
      await draft(s, "draft", 8);
      assert(s.vt.cy === caretRow + 8, "height-only resize left the caret at its previous screen row");
    }, 78, 26);


    // Batch 5. Use real terminal cells and submitted prompts to check the upstream editor cases.
    for (const [name, text, moves] of [
      ["batch5.words.backward-dotted-name [case-25844]", "foo.bar", [[KEY.ALT_B, 4], [KEY.ALT_B, 3], [KEY.ALT_B, 0]]],
      ["batch5.words.backward-past-trailing-spaces [case-25848]", "  hello  ", [[KEY.ALT_B, 2], [KEY.ALT_B, 0]]],
      ["batch5.words.backward-punctuation-run [case-25849]", "foo...bar", [[KEY.ALT_B, 6], [KEY.ALT_B, 3], [KEY.ALT_B, 0]]],
      ["batch5.words.forward-dotted-name [case-25852]", "foo.bar", [[KEY.HOME, 0], [KEY.ALT_F, 3], [KEY.ALT_F, 4], [KEY.ALT_F, 7]]],
      ["batch5.words.forward-past-leading-spaces [case-25856]", "  hello  ", [[KEY.HOME, 0], [KEY.ALT_F, 7], [KEY.ALT_F, 9]]],
    ] as const) {
      await live(name, async (s) => { await moveWords(s, text, moves); });
    }

    for (const [name, motion, column] of [
      ["batch5.words.backward-from-word-after-paste [case-25859]", KEY.ALT_B, 7 + pasteMarker.length],
      ["batch5.words.backward-over-atomic-paste [case-25860]", KEY.ALT_B.repeat(2), 6],
      ["batch5.words.forward-over-atomic-paste [case-25861]", KEY.HOME + KEY.RIGHT.repeat(6) + KEY.ALT_F, 6 + pasteMarker.length],
    ] as const) {
      await live(name, async (s) => {
        await s.write("hello " + paste(twentyLines) + " world");
        await draft(s, "hello " + pasteMarker + " world", 15 + pasteMarker.length);
        await s.write(motion);
        await draft(s, "hello " + pasteMarker + " world", 3 + column);
        await exactPrompt(s, "hello " + twentyLines + " world");
      });
    }

    // The live composer reserves three leading cells and one caret cell.
    for (const [name, width, text, expected] of [
      ["batch5.editor.mixed-width-text-fills-one-row [case-24864]", 15, "Test ✅ OK 日本", ["Test ✅ OK 日本"]],
      ["batch5.editor.continuations-start-at-word-boundaries [case-24869]", 19,
        "Word1 Word2 Word3 Word4 Word5 Word6", ["Word1 Word2 Word3", "Word4 Word5 Word6"]],
      ["batch5.editor.wraps-word-ending-at-right-edge [case-24874]", 11, "hello world test", ["hello", "world test"]],
      ["batch5.editor.space-after-full-width-word [case-24876]", 12, "aaaaaaaaaaaa aaaa", ["aaaaaaaaaaaa", " aaaa"]],
      ["batch5.editor.breaks-space-run-at-row-boundary [case-24882]", 30,
        "Lorem ipsum dolor sit amet," + " ".repeat(26) + "consectetur", ["Lorem ipsum dolor sit", "amet,", " consectetur"]],
      ["batch5.editor.breaks-space-run-across-rows [case-24883]", 30,
        "Lorem ipsum dolor sit amet," + " ".repeat(37) + "consectetur", ["Lorem ipsum dolor sit", "amet,", "            consectetur"]],
      ["batch5.editor.force-breaks-before-overflowing-wide-glyph [case-24884]", 187,
        " " + "a".repeat(186) + "你", [" " + "a".repeat(186), "你"]],
    ] as const) {
      await live(name, async (s) => {
        if (s.vt.cols !== width + 4) await reflow(s, width + 4, 28, "─");
        await s.write(text);
        await editorRowsAre(s, expected);
        assert(s.vt.cx === 3 + strDisplayWidth(expected[expected.length - 1]), "caret drifted after wrapping");
        await exactPrompt(s, text);
      }, Math.max(32, width + 4), 28);
    }

    await live("batch5.editor.yanks-killed-word-at-start [case-24890]", async (s) => {
      await s.write("foo bar baz" + KEY.CTRL_W);
      await draft(s, "foo bar", 11);
      await s.write(KEY.HOME + KEY.CTRL_Y);
      await draft(s, "bazfoo bar", 6);
      await exactPrompt(s, "bazfoo bar ");
    });

    await live("batch5.editor.multiline-yank-pop-in-middle [case-24907]", async (s) => {
      await s.write("SINGLE" + KEY.CTRL_W + "A" + KEY.SHIFT_ENTER + "B" + KEY.CTRL_U.repeat(3));
      await draft(s, "");
      await s.write("hello world" + KEY.HOME + KEY.RIGHT.repeat(6) + KEY.CTRL_Y);
      await editorRowsAre(s, ["hello A", "Bworld"]);
      await s.write(KEY.ALT_Y);
      await draft(s, "hello SINGLEworld", 15);
      await exactPrompt(s, "hello SINGLEworld");
    });

    await live("batch5.editor.undo-deleted-word [case-24917]", async (s) => {
      await s.write("hello world" + KEY.CTRL_W);
      await draft(s, "hello", 9);
      await s.write(undo);
      await draft(s, "hello world", 14);
    });

    for (const [name, insert, expected, column] of [
      ["batch5.editor.undo-atomic-path-insertion [#24925]", "/tmp/image.png", ["hello/tmp/image.png world"], 22],
      ["batch5.editor.insert-multiline-text-at-caret [#24926]", "line1\nline2\nline3", ["helloline1", "line2", "line3 world"], 8],
    ] as const) {
      await live(name, async (s) => {
        await s.write("hello world" + KEY.HOME + KEY.RIGHT.repeat(5) + paste(insert));
        await editorRowsAre(s, expected);
        assert(s.vt.cx === column && s.vt.lineText(s.vt.cy).slice(3).trimEnd() === expected[expected.length - 1],
          "caret was not placed at the end of the insertion");
        await s.write(undo);
        await draft(s, "hello world", 8);
        await s.write("|");
        await draft(s, "hello| world", 9);
      });
    }

    await live("batch5.editor.normalizes-cr-and-crlf-on-insertion [#24927]", async (s) => {
      await s.write(paste("a\r\nb\r\nc"));
      await editorRowsAre(s, ["a", "b", "c"]);
      await s.write(undo);
      await draft(s, "");
      await s.write(paste("x\ry\rz"));
      await editorRowsAre(s, ["x", "y", "z"]);
      await exactPrompt(s, "x\ny\nz");
    });

    await live("batch5.editor.sticky-column-resets-after-word-right [case-24992]", async (s) => {
      await s.write(paste("hello world\n\nhello world") + KEY.UP.repeat(2) + KEY.HOME);
      await editorRowsAre(s, ["hello world", "", "hello world"]);
      const top = s.vt.cy;
      await s.write(KEY.DOWN.repeat(2));
      await s.waitForPredicate(() => s.vt.cy === top + 2 && s.vt.cx === 3, "bottom row at column zero");
      await s.write(KEY.CTRL_RIGHT);
      await s.waitForPredicate(() => s.vt.cy === top + 2 && s.vt.cx === 8, "caret after hello");
      await s.write(KEY.UP.repeat(2));
      await s.waitForPredicate(() => s.vt.cy === top && s.vt.cx === 8, "word movement set the new sticky column");
    });

    await live("batch5.editor.undo-resets-sticky-column [case-24993]", async (s) => {
      const line = "1234567890";
      await s.write(paste(line + "\n\n" + line) + KEY.UP.repeat(2) + KEY.HOME + KEY.RIGHT.repeat(8));
      await editorRowsAre(s, [line, "", line]);
      const top = s.vt.cy;
      await s.write(KEY.DOWN.repeat(2) + "X");
      await editorRowsAre(s, [line, "", "12345678X90"]);
      await s.write(KEY.UP.repeat(2));
      await s.waitForPredicate(() => s.vt.cy === top && s.vt.cx === 12, "column nine before undo");
      await s.write(undo);
      await editorRowsAre(s, [line, "", line]);
      await s.waitForPredicate(() => s.vt.cy === top + 2 && s.vt.cx === 11, "undo restored the edit location");
      await s.write(KEY.UP.repeat(2));
      await s.waitForPredicate(() => s.vt.cy === top && s.vt.cx === 11, "column eight after undo");
    });

    await live("batch5.editor.vertical-navigation-through-wrapped-rows [case-24995]", async (s) => {
      await reflow(s, 18, 28, "─");
      await s.write(paste("short\n" + "1234567890".repeat(3)));
      await editorRowsAre(s, ["short", "12345678901234", "56789012345678", "90"]);
      const bottom = s.vt.cy;
      for (let i = 1; i <= 3; i++) {
        await s.write(KEY.UP);
        await s.waitForPredicate(() => s.vt.cy === bottom - i && s.vt.cx === 5, "caret moved up one visual row");
      }
    }, 32, 28);

    await live("batch5.editor.right-at-end-replaces-preferred-column [case-24997]", async (s) => {
      const lines = ["111111111x1111111111", "", "333333333_"];
      await s.write(paste(lines.join("\n")) + KEY.UP.repeat(2) + KEY.END);
      await editorRowsAre(s, lines);
      const top = s.vt.cy;
      await s.write(KEY.DOWN.repeat(2));
      await s.waitForPredicate(() => s.vt.cy === top + 2 && s.vt.cx === 13, "caret clamped to short row");
      await s.write(KEY.RIGHT + KEY.UP.repeat(2));
      await s.waitForPredicate(() => s.vt.cy === top && s.vt.cx === 13, "Right at document end reset the preferred column");
    });

    await live("batch5.editor.rewraps-the-edited-line [case-25026]", async (s) => {
      await reflow(s, 23, 28, "─");
      await s.write(paste("short\nlast") + KEY.UP + KEY.END + " and now long enough to wrap");
      await editorRowsAre(s, ["short and now long", "enough to wrap", "last"]);
      const continuation = s.vt.cy;
      await s.write(KEY.HOME + KEY.DOWN);
      await s.waitForPredicate(() => s.vt.cy === continuation && s.vt.cx === 3, "Down reached the edited line's continuation");
      await s.write(KEY.DOWN);
      await s.waitForPredicate(() => s.vt.cy === continuation + 1 && s.vt.cx === 3, "Down reached the next logical line");
    }, 32, 28);

    await live("batch5.editor.narrowing-rewraps-before-vertical-motion [case-25029]", async (s) => {
      await s.write(paste("aaaa bbbb cccc dddd eeee\nlast") + KEY.UP);
      await editorRowsAre(s, ["aaaa bbbb cccc dddd eeee", "last"]);
      await s.waitForPredicate(() => s.vt.cx === 7, "caret rose to column four");
      await s.write(KEY.DOWN);
      await reflow(s, 13, 28, "dddd eeee");
      await editorRowsAre(s, ["aaaa", "bbbb", "cccc", "dddd eeee", "last"]);
      await s.write(KEY.UP);
      await s.waitForPredicate(() => s.vt.lineText(s.vt.cy).includes("dddd eeee") && s.vt.cx === 7,
        "caret landed in the final rewrapped row at column four");
    });

    await live("batch5.keys.ctrl-j-newline-aliases [case-25095]", async (s) => {
      await s.write("legacy" + KEY.CTRL_J + "kitty" + "\x1b[106;5u" + "shift" + KEY.SHIFT_ENTER + "tail");
      await editorRowsAre(s, ["legacy", "kitty", "shift", "tail"]);
      assert(mock.requests.length === 0, "a newline binding submitted the prompt");
      await exactPrompt(s, "legacy\nkitty\nshift\ntail");
    });

    for (const [name, input, binding] of [
      ["batch5.keys.cyrillic-control-c-uses-base-key [case-25102]", "\x1b[1089::99;5u", null],
      ["batch5.keys.nul-decodes-as-control-space [case-25136]", "\x00", "ctrl+space"],
    ] as const) {
      await live(name, async (s) => {
        await s.write("draft");
        await draft(s, "draft", 8);
        await s.write(input);
        if (binding) await s.waitForText("── Model Selector ─");
        else await draft(s, "");
        assert(mock.requests.length === 0, "key event submitted the draft");
      }, 90, 28, binding ? (env) => {
        writeFileSync(join(env.agentDir, "keybindings.json"), JSON.stringify({ "app.model.select": binding }));
      } : undefined);
    }

    await runScenario("batch5.keys.xterm-modify-other-keys-control-z [case-25120]", async (env) => {
      const py = `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time
cfg = json.loads(sys.stdin.read())
m, s = pty.openpty()
fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack("HHHH", 28, 90, 0, 0))
r_fd, w_fd = os.pipe()
pid = os.fork()
if pid == 0:
    os.close(r_fd)
    os.setsid()
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    signal.signal(signal.SIGTTIN, signal.SIG_IGN)
    fcntl.ioctl(s, termios.TIOCSCTTY, 0)
    child = subprocess.Popen(
        cfg["cmd"], cwd=cfg["cwd"], env=cfg["env"],
        stdin=s, stdout=s, stderr=s, process_group=0, close_fds=True,
    )
    os.tcsetpgrp(s, child.pid)
    os.write(w_fd, f"{child.pid}\\n".encode())
    os.close(w_fd)
    def drain(timeout=0.35):
        buf = b""
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            rr, _, _ = select.select([m], [], [], max(0.0, end - time.monotonic()))
            if not rr:
                break
            try:
                chunk = os.read(m, 65536)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
        return buf
    startup = b""
    end = time.monotonic() + 5.0
    while time.monotonic() < end:
        if b"local/mock-model" in startup or b"Message mito" in startup:
            break
        startup += drain(0.1)
    time.sleep(0.15)
    drain(0.1)
    os.write(m, b"draft")
    draft_out = drain(0.35)
    os.write(m, cfg["seq"].encode("latin1"))
    susp_out = drain(0.8)
    wp = os.waitpid(child.pid, os.WUNTRACED | os.WNOHANG)
    stopped = bool(wp[0] == child.pid and os.WIFSTOPPED(wp[1]))
    stop_sig = os.WSTOPSIG(wp[1]) if stopped else -1
    raw_while_stopped = (termios.tcgetattr(s)[3] & (termios.ICANON | termios.ECHO | termios.ISIG)) == 0
    if stopped:
        os.killpg(child.pid, signal.SIGCONT)
    cont_out = drain(0.6)
    os.write(m, b"!")
    after_bang = drain(0.35)
    wp2 = os.waitpid(child.pid, os.WUNTRACED | os.WNOHANG)
    still_stopped = bool(wp2[0] == child.pid and os.WIFSTOPPED(wp2[1]))
    os.write(m, b"\\x03\\x04")
    drain(0.3)
    try:
        rc = child.wait(timeout=2.0)
    except Exception:
        os.killpg(child.pid, signal.SIGKILL)
        rc = child.wait()
    print(json.dumps({
        "stopped": stopped,
        "stopSig": stop_sig,
        "expectedSig": int(signal.SIGTSTP),
        "rawWhileStopped": raw_while_stopped,
        "stillStopped": still_stopped,
        "hasLeaveAlt": "\\x1b[?1049l" in susp_out.decode("latin1", "ignore"),
        "hasReenterAlt": "\\x1b[?1049h" in cont_out.decode("latin1", "ignore"),
        "hasStub": "not yet wired to SIGTSTP" in (startup + draft_out + susp_out + cont_out + after_bang).decode("latin1", "ignore"),
        "hasBang": "!" in after_bang.decode("latin1", "ignore"),
        "exitCode": rc,
        "draftTail": draft_out.decode("latin1", "ignore")[-160:],
        "suspTail": susp_out.decode("latin1", "ignore")[-160:],
    }))
    os._exit(0)
os.close(w_fd)
os.read(r_fd, 64)
os.close(r_fd)
os.waitpid(pid, 0)
`;
      const proc = Bun.spawn(["python3", "-u", "-c", py], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      });
      const cfg = {
        cmd: [bin, "--provider", "local", "--model", "mock-model", "--no-approve", "--no-session"],
        cwd: env.cwd,
        env: { ...env.env, TERM: "xterm-256color", PI_OFFLINE: "1" },
        seq: "\x1b[27;5;122~",
      };
      proc.stdin.write(JSON.stringify(cfg));
      proc.stdin.end();
      const outText = await new Response(proc.stdout).text();
      const errText = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      assert(exitCode === 0, errText);
      const res = JSON.parse(outText.trim()) as {
        stopped: boolean; stopSig: number; expectedSig: number;
        rawWhileStopped: boolean; stillStopped: boolean;
        hasLeaveAlt: boolean; hasReenterAlt: boolean; hasStub: boolean;
        hasBang: boolean; exitCode: number;
      };
      assert(res.stopped === true, JSON.stringify(res));
      assert(res.stopSig === res.expectedSig, JSON.stringify(res));
      assert(res.hasLeaveAlt === true, JSON.stringify(res));
      assert(res.rawWhileStopped === false, JSON.stringify(res));
      assert(res.hasReenterAlt === true, JSON.stringify(res));
      assert(res.stillStopped === false, JSON.stringify(res));
      assert(res.hasBang === true, JSON.stringify(res));
      assert(res.hasStub === false, JSON.stringify(res));
      assert(mock.requests.length === 0, "the suspend chord submitted the draft");
      return "verified real SIGTSTP stop, terminal restore, SIGCONT repaint, and continued input";
    });

    for (const [name, input, expected] of [
      ["batch5.keys.ignores-unmapped-kitty-function-keys [case-25150]", "\x1b[57376u\x1b[57398;2u\x1b[57382u", ""],
      ["batch5.keys.printable-kitty-keypad-keys [case-25151]",
        "\x1b[57399u\x1b[57400u\x1b[57409u\x1b[57410u\x1b[57411u\x1b[57412u\x1b[57413u\x1b[57415u\x1b[57416u\x1b[57417u" + KEY.END, "01./*-+=,"],
      ["batch5.keys.rejects-del-and-c1-as-printable [#25153]",
        KEY.HOME + "\x1b[27;2;127~\x1b[127;2u\x1b[127u\x1b[27;2;128~\x1b[159u" + KEY.END + "\x1b[126u\x1b[160u", "~\u00a0"],
    ] as const) {
      await live(name, async (s) => {
        await s.write("before" + input + "after");
        await draft(s, "before" + expected + "after", 14 + strDisplayWidth(expected));
        await exactPrompt(s, "before" + expected + "after");
      });
    }

    await live("batch5.keys.latin-control-key-prefers-reported-character [case-25114]", async (s) => {
      await s.write("hello world" + KEY.HOME + KEY.RIGHT.repeat(5));
      await draft(s, "hello world", 8);
      await s.write("\x1b[107::118;5u");
      await draft(s, "hello", 8);
      await s.write(KEY.CTRL_Y);
      await draft(s, "hello world", 14);
    });

    for (const [name, input, match] of [
      ["batch5.complete.explicit-skill-prefix [case-24740]", "/skill:side", "/skill:to-sidecar"],
      ["batch5.complete.fuzzy-skill-prefix [case-24742]", "/skbra", "/skill:brainstorm"],
    ] as const) {
      await live(name, async (s) => {
        await s.write(input);
        await selected(s, match);
        await s.write(KEY.TAB);
        await draft(s, match);
        assert(mock.requests.length === 0, "Tab completion dispatched a command");
      }, 92, 28, prepareSkills);
    }

    await live("batch5.complete.skill-prefix-lists-fixture-skills [case-24741]", async (s) => {
      await s.write("/skill");
      const expected = ["/skill:brainstorm", "/skill:invent-deep-experiment-a", "/skill:research-idea", "/skill:to-sidecar"];
      await s.waitForPredicate(() => {
        const choices = s.vt.lines().flatMap((line) => /^\s*│\s+(\/skill:[\w-]+)\s/.exec(line)?.[1] ?? []);
        return choices.join("\n") === expected.join("\n");
      }, "all four skills in prefix order");
    }, 92, 28, prepareSkills);

    await live("batch5.complete.slash-command-keeps-leading-whitespace [case-24738]", async (s) => {
      // Paste the tab so the editor receives it as content instead of a completion key.
      for (const prefix of ["  ", "\t"]) {
        await s.write(paste(prefix) + "/mod");
        await selected(s, "/model");
        await s.write(KEY.TAB + "local/mock-fast");
        await s.waitForPredicate(() => s.vt.editorInputRowText().endsWith("/model local/mock-fast"),
          "selected command kept its argument separator");
        const expectedIndent = prefix === "\t" ? 3 : 2;
        assert(s.vt.editorInputRowText() === " ".repeat(expectedIndent) + "/model local/mock-fast",
          "completion dropped indentation: " + JSON.stringify(s.vt.editorInputRowText()));
        await s.write(KEY.CTRL_C);
        await draft(s, "");
      }
    }, 92, 28, prepareSkills);

    await live("batch5.complete.leading-whitespace-keeps-command-arguments [case-24739]", async (s) => {
      await s.write("  /model local/mock-f");
      await s.waitForText("mock-fast");
      await s.write(KEY.TAB);
      await draft(s, "  /model local/mock-fast");
      assert(mock.requests.length === 0, "Tab sent the completed model argument to the provider");
    });

    await live("batch5.complete.does-not-treat-slash-command-as-path [#24745]", async (s) => {
      await s.write("/model");
      await selected(s, "/model");
      await s.write(KEY.TAB);
      await s.waitForPredicate(() => s.vt.cx === 10 && s.vt.editorInputRowText() === "/model", "slash command completed with its separator");
      assert(!s.vt.screenText().includes("╭─ files"), "force completion entered path mode for a command name");
    });

    await live("batch5.complete.quoted-directories-precede-files [case-24787]", async (s) => {
      await s.write(KEY.TAB);
      await s.waitForText("z folder/");
      await s.waitForText("z，folder/");
      await s.waitForText("a.txt");
      const items = s.vt.lines().flatMap((row) => /^\s*│\s*(?:→ )?(.+?)\s*│\s*$/.exec(row)?.[1] ?? []);
      assert(items.join("\n") === "z folder/\nz，folder/\na.txt", "quoted directories did not precede the file: " + JSON.stringify(items));
    }, 100, 32, (env) => {
      for (const path of ["src", "notes", "README.md", "alpha.txt", "alpha_two.txt", "beta.txt"]) {
        rmSync(join(env.cwd, path), { recursive: true });
      }
      addPaths(env, ["z folder/a.txt", "z，folder/a.txt", "a.txt"]);
    });

    await live("batch5.complete.moving-into-command-clears-stale-arguments [#24955]", async (s) => {
      const argument = " local/mock-";
      await s.write("/model" + argument);
      await s.waitForText("mock-fast");
      await s.write(KEY.LEFT.repeat(argument.length));
      await s.waitForNoText("mock-fast");
      await draft(s, "/model" + argument, 9);
    });

    await live("batch5.settings.space-changes-a-setting-before-search [#25466]", async (s, env) => {
      await openSelector(s, "/settings", "Settings");
      await s.write(KEY.DOWN.repeat(2));
      await s.waitForPredicate(() => s.vt.lines().some((line) => /^\s*→ Hide thinking\s+false/.test(line)),
        "Hide thinking selected with the search empty");
      await s.write(" ");
      await s.waitForPredicate(() => s.vt.lines().some((line) => /^\s*→ Hide thinking\s+true/.test(line)),
        "Space toggled Hide thinking");
      assert(JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8")).hideThinkingBlock === true,
        "Space did not persist the changed setting");
    });

    await live("batch5.overlay.dismissing-restores-hardware-cursor [#25420]", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Model Selector ─");
      await draft(s, "", 3);
      assert(s.vt.cursorVisible, "dismissing the last overlay left the hardware cursor hidden");
      await s.write("draft");
      await draft(s, "draft", 8);
    }, 90, 28, (env) => {
      const path = join(env.agentDir, "settings.json");
      const settings = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...settings, showHardwareCursor: true }));
    });

    // The assistant transcript adds a cell of padding on either side of upstream Markdown examples.
    const renderBatchMarkdown = async (s: PtySession, source: string, cols = s.vt.cols) => {
      await markdownTurn(s, source);
      await s.waitForIdlePrompt();
      if (cols !== s.vt.cols) await reflow(s, cols, s.vt.rows, "─");
    };
    const batchMarkdownRows = async (s: PtySession, source: string, expected: readonly string[], cols: number) => {
      await renderBatchMarkdown(s, "Begin\n\n" + source + "\n\nEnd sample", cols);
      const rows = s.vt.lines();
      const start = rowOf(s, "Begin");
      const end = rowOf(s, "End sample");
      const margin = rows[start].indexOf("Begin");
      const actual = rows.slice(start + 1, end).map((row) => row.slice(margin).trimEnd());
      assert(actual.join("\n") === ["", ...expected, ""].join("\n"), "unexpected Markdown rows: " + JSON.stringify(actual));
    };
    for (const [name, cols, source, expected] of [
      ["batch5.markdown.ordered-list-hanging-indent [case-25229]", 22,
        "1. alpha beta gamma delta epsilon", ["1. alpha beta gamma", "   delta epsilon"]],
      ["batch5.markdown.table-natural-width [case-25248]", 80,
        "| A | B |\n--- | --- |\n1 | 2 |",
        ["┌───┬───┐", "│ A │ B │", "├───┼───┤", "│ 1 │ 2 │", "└───┴───┘"]],
      ["batch5.markdown.quoted-list-keeps-ordered-and-unordered-markers [case-25292]", 80,
        "> 1. bla bla\n>    - nested bullet", ["│ 1. bla bla", "│    - nested bullet"]],
    ] as const) {
      await live(name, async (s) => { await batchMarkdownRows(s, source, expected, cols); }, Math.max(32, cols), 32);
    }

    const tableFrame = (s: PtySession) => {
      const lines = s.vt.lines();
      const top = lines.findIndex((line) => line.trimStart().startsWith("┌"));
      const bottom = lines.findIndex((line, i) => i > top && line.trimStart().startsWith("└"));
      assert(top >= 0 && bottom > top, "table frame missing");
      return lines.slice(top, bottom + 1).map((line) => line.trim());
    };

    await live("batch5.markdown.table-has-header-and-data-row-dividers [case-25237]", async (s) => {
      await markdownTurn(s, "| Name | Age |\n--- | --- |\nAlice | 30 |\nBob | 25 |");
      const rows = tableFrame(s);
      assert(rows.filter((line) => /^├.*┼.*┤$/.test(line)).length === 2, "expected two complete table dividers");
      assert(rows[2].includes("┼") && rows[4].includes("┼"), "dividers did not separate the header and both data rows");
    });

    await live("batch5.markdown.table-sizes-columns-to-different-content-widths [case-25240]", async (s) => {
      await markdownTurn(s, "| Short | Very long column header |\n--- | --- |\nA | This is a much longer cell content |\nB | Short |");
      const rows = tableFrame(s);
      const [first, second] = rows[0].slice(1, -1).split("┬");
      assert(first.length === 7 && second.length === 36, "columns did not use their own content widths");
      assert(rows[1].includes("Very long column header") && rows[3].includes("This is a much longer cell content"),
        "the long column lost its heading or cell content");
      assert(rows.every((row) => row.length === rows[0].length), "the wider column shifted its border");
    });

    await live("batch5.markdown.long-table-cell-wraps-with-borders [case-25244]", async (s) => {
      const text = "This is a very long cell content that should wrap";
      await renderBatchMarkdown(s, "| Header |\n--- |\n" + text + " |", 27);
      const rows = tableFrame(s).slice(3, -1);
      assert(rows.length > 1 && rows.every((row) => /^│[^│]+│$/.test(row)), "wrapped data escaped the table frame");
      assert(rows.map((row) => row.slice(1, -1).trim()).join(" ") === text, "wrapped cell text changed");
    }, 40, 30);

    const cellAt = (s: PtySession, token: string) => {
      const y = rowOf(s, token);
      const x = strDisplayWidth(s.vt.lineText(y).split(token, 1)[0]);
      return s.vt.grid[y][x];
    };

    await live("batch5.markdown.wrapping-inline-code-keeps-table-borders [case-25246]", async (s) => {
      const text = "averyveryveryverylongidentifier";
      await renderBatchMarkdown(s, "| Code |\n--- |\n`" + text + "` |", 22);
      const rows = tableFrame(s).slice(3, -1);
      assert(rows.length > 1 && rows.every((row) => /^│[^│]+│$/.test(row)), "inline code broke the table borders");
      const fragments = rows.map((row) => row.slice(1, -1).trim());
      assert(fragments.join("") === text, "the identifier was clipped");
      const first = rowOf(s, fragments[0]);
      for (const [i, fragment] of fragments.entries()) {
        const y = first + i;
        const col = s.vt.lineText(y).indexOf(fragment);
        const fg = s.vt.grid[y][col].fg;
        const border = s.vt.grid[y][s.vt.lineText(y).indexOf("│")];
        assert(fg && fg !== border.fg && s.vt.grid[y].slice(col, col + fragment.length).every((cell) => cell.fg === fg),
          "inline code color was lost or leaked to a border");
      }
    }, 40, 30);

    await live("batch5.markdown.three-column-table-at-narrow-width [case-25247]", async (s) => {
      await renderBatchMarkdown(s, "| A | B | C |\n--- | --- | --- |\n1 | 2 | 3 |", 17);
      const frame = tableFrame(s);
      assert(frame[1] === "│ A │ B │ C │" && frame[3] === "│ 1 │ 2 │ 3 │", "narrow table lost a column");
      assert(frame.every((row) => row.length === 13), "narrow table borders shifted");
    }, 40, 32);

    await live("batch5.markdown.table-honors-assistant-message-padding [#25249]", async (s) => {
      await renderBatchMarkdown(s, "| Column One | Column Two |\n--- | --- |\nData 1 | Data 2 |", 40);
      const rows = tableFrame(s);
      assert(rows[1].includes("Column One") && rows[1].includes("Column Two"), "header text escaped the padded layout");
      const top = s.vt.lineText(rowOf(s, rows[0]));
      const left = top.indexOf("┌");
      const right = top.indexOf("┐");
      assert(left > 0 && right < s.vt.cols - 1, "table occupied the assistant message padding");
    }, 40, 30);

    await live("batch5.markdown.lists-and-table-share-a-message [case-25251]", async (s) => {
      await markdownTurn(s, "# Test Document\n\n- Item 1\n  - Nested item\n- Item 2\n\nCol1 | Col2 |\n--- | --- |\nA | B |");
      const heading = rowOf(s, "Test Document");
      const item = rowOf(s, "- Item 1");
      const nested = rowOf(s, "- Nested item");
      const table = rowOf(s, "│ Col1");
      const rows = s.vt.lines();
      assert(heading < item && item < nested && nested < table &&
        rows[nested].indexOf("- Nested item") === rows[item].indexOf("- Item 1") + 4, "list and table lost their layout");
      assert(tableFrame(s)[3] === "│ A    │ B    │", "table data row was lost");
    });

    await live("batch5.markdown.wrapped-quote-repeats-border-and-keeps-text [case-25293]", async (s) => {
      const text = "This is a very long blockquote line that should wrap to multiple lines when rendered";
      await markdownTurn(s, "> " + text);
      const first = rowOf(s, "This is a very long");
      const last = rowOf(s, "rendered");
      const rows = s.vt.lines().slice(first, last + 1).map((line) => line.trim());
      assert(rows.length > 1 && rows.every((row) => row.startsWith("│ ")), "a wrapped quote lost its border");
      assert(rows.map((row) => row.slice(2)).join(" ") === text, "wrapping changed the quoted text");
    }, 32, 30);

    for (const [name, second] of [
      ["batch5.markdown.explicit-quote-continuation-keeps-quote-style [#25291]", ">bar"],
    ] as const) {
      await live(name, async (s) => {
        await assertMarkdownRows(s, ">Foo\n" + second, ["│ Foo", "│ bar"]);
        const firstCell = cellAt(s, "Foo");
        const secondCell = cellAt(s, "bar");
        assert(firstCell.italic && secondCell.italic && firstCell.fg && firstCell.fg === secondCell.fg,
          "quote styling changed across lines");
        assert(firstCell.fg !== cellAt(s, "Sample end").fg, "the quote inherited ordinary message color");
      });
    }

    await live("batch5.markdown.wrapped-quote-uses-italic-on-every-row [#25294]", async (s) => {
      const source = "This is styled text that is long enough to wrap";
      await renderBatchMarkdown(s, "> " + source, 27);
      const rows = s.vt.lines().flatMap((row, y) => row.trimStart().startsWith("│ ") ? [{ row, y }] : []);
      assert(rows.length > 1, "styled quote did not wrap into bordered rows");
      assert(rows.map(({ row }) => row.trim().slice(2)).join(" ") === source, "quote lost text or a continuation border");
      const bodyColor = cellAt(s, "Render the formatting").fg;
      for (const { row, y } of rows) {
        const x = row.indexOf("│ ") + 2;
        assert(s.vt.grid[y].slice(x, row.trimEnd().length).every((cell) => cell.italic && cell.fg !== bodyColor),
          "wrapped quote lost its italic or quote color");
      }
    }, 40, 30);

    await live("batch5.markdown.inline-styles-inside-quote-restore-outer-style [#25295]", async (s) => {
      await markdownTurn(s, "> Quote with **bold** and `code`");
      assert(s.vt.lineText(rowOf(s, "Quote with")).trim() === "│ Quote with bold and code", "quote exposed markdown delimiters");
      assert(cellAt(s, "bold").bold && cellAt(s, "Quote with").italic && cellAt(s, "and code").italic &&
        cellAt(s, "code").fg !== cellAt(s, "Quote with").fg, "nested formatting did not preserve the quote style");
    });

    for (const [name, source, start, inline, tail, underline] of [
      ["batch5.markdown.third-level-heading-restores-style-after-code [#25296]",
        "### Why `sourceInfo` should not be optional", "Why", "sourceInfo", "should not be optional", false],
      ["batch5.markdown.h1-restores-underline-after-code [#25297]",
        "# Title with `code` inside", "Title with", "code", "inside", true],
      ["batch5.markdown.h2-restores-style-after-bold [#25299]",
        "## Heading with **bold** and more", "Heading with", "bold", "and more", false],
    ] as const) {
      await live(name, async (s) => {
        await markdownTurn(s, source);
        const head = cellAt(s, start);
        const middle = cellAt(s, inline);
        const end = cellAt(s, tail);
        assert(head.bold && end.bold && head.fg && end.fg === head.fg && Boolean(end.underline) === underline,
          "heading style was lost after inline formatting");
        if (inline === "bold") assert(middle.bold, "the strong span lost bold");
        else assert(middle.fg && middle.fg !== head.fg, "inline code did not use a distinct color");
      });
    }

    await live("batch5.markdown.h1-inline-code-does-not-underline-padding [#25298]", async (s) => {
      await markdownTurn(s, "# Important distinction from `open()`");
      const y = rowOf(s, "Important distinction from open()");
      const row = s.vt.lineText(y);
      assert(cellAt(s, "Important").underline, "heading was not underlined");
      assert(s.vt.grid[y].slice(row.trimEnd().length).every((cell) => !cell.underline), "heading underline leaked into padding");
    });

    await live("batch5.markdown.explicit-link-has-url-fallback [case-25312]", async (s) => {
      await assertMarkdownRows(s, "[click here](https://example.com)", ["click here (https://example.com)"]);
      assert(!s.vt.rawLog.includes("\x1b]8;;"), "disabled hyperlinks still emitted OSC 8");
    }, 80, 30, (env) => { env.env.PI_HYPERLINKS = "0"; });

    for (const [name, start, input, expected] of [
      ["batch5.input.up-then-plain-text [case-25497]", "\nend", KEY.HOME + KEY.UP + "abc", ["abc", "end"]],
      ["batch5.input.ordered-batch-of-arrows [case-25498]", "top\nend", KEY.HOME + KEY.UP + KEY.DOWN + KEY.RIGHT + "X", ["top", "eXnd"]],
    ] as const) {
      await live(name, async (s) => {
        await s.write(paste(start) + input);
        await editorRowsAre(s, expected);
        await exactPrompt(s, expected.join("\n"));
      });
    }

    for (const [name, input, expected] of [
      ["batch5.input.kitty-multiple-press-release-pairs [case-25503]", "\x1b[97u\x1b[97;1:3u\x1b[98u\x1b[98;1:3u", "ab"],
      ["batch5.input.dedupes-raw-non-ascii-after-kitty [case-25510]", "\x1b[224uà", "à"],
      ["batch5.input.keeps-character-after-modified-kitty-key [case-25513]", "x\x1b[64;3u@", "x@"],
    ] as const) {
      await live(name, async (s) => {
        await s.write(input + "x");
        await draft(s, expected + "x", 4 + strDisplayWidth(expected));
        await exactPrompt(s, expected + "x");
      });
    }

    await live("batch5.input.delete-release-keeps-character [case-25505]", async (s) => {
      await s.write("abc" + KEY.HOME + "\x1b[3;1:3~" + "X");
      await draft(s, "Xabc", 4);
      await exactPrompt(s, "Xabc");
    });

    for (const [name, before, payload, after] of [
      ["batch5.input.multiline-paste-stays-in-composer [case-25536]", "", "line1\nline2\nline3", ""],
      ["batch5.input.unicode-bracketed-paste [case-25537]", "", "Hello 世界 🎉", ""],
    ] as const) {
      await live(name, async (s) => {
        const expected = before + payload + after;
        await s.write(before + paste(payload) + after);
        await editorRowsAre(s, expected.split("\n"));
        assert(mock.requests.length === 0, "paste submitted before Enter");
        await exactPrompt(s, expected);
      });
    }

    await live("batch5.input.paste-delivers-only-after-closing-marker [case-25533]", async (s) => {
      await s.write(KEY.PASTE_START);
      await s.write("hello ");
      await s.waitForStable();
      await draft(s, "");
      await s.write("world" + KEY.PASTE_END);
      await draft(s, "hello world", 14);
      await exactPrompt(s, "hello world");
    });

    await runScenario("batch5.theme.automatic-theme-resolves-terminal-appearance [#21908]", async (env) => {
      const path = join(env.agentDir, "settings.json");
      const saved = JSON.parse(readFileSync(path, "utf8"));
      const samples: string[] = [];
      for (const [theme, terminal] of [
        ["dark", "0;15"], ["light/dark", "15;0"], ["light", "0;15"], ["light/dark", "0;15"], ["light/dark/extra", "15;0"],
      ] as const) {
        writeFileSync(path, JSON.stringify({ ...saved, theme }));
        env.env.COLORFGBG = terminal;
        const s = await launchMito(bin, env, 90, 28);
        try {
          const prompt = "Theme sample " + (samples.length + 1);
          mock.pushTurn({ text: "Theme sample painted" });
          await s.write(prompt);
          await exactPrompt(s, prompt, samples.length + 1);
          await s.waitForText("Theme sample painted");
          samples.push(cellAt(s, prompt).bg);
        } finally {
          await s.killAndClose();
        }
      }
      assert(samples[0] && samples[2] && samples[0] !== samples[2], "explicit themes did not paint distinct prompt backgrounds");
      assert(samples[1] === samples[0] && samples[3] === samples[2], "automatic theme chose the wrong side of the pair");
      assert(samples[4] !== samples[2], "an invalid theme pair selected its light theme");
      return "verified explicit and automatic theme choices on light and dark terminals";
    });

    await live("batch5.status.encodes-blocked-kind-app-and-message [#25439]", async (s) => {
      const offset = s.vt.rawLog.length;
      await openSelector(s, "/trust", "Project Trust");
      const title = "Trust project folder?";
      const encoded = Buffer.from(title).toString("base64");
      await s.waitForPredicate(() => s.vt.rawLog.slice(offset)
        .includes(oscStatus("state=blocked:app=pi:kind=permission:msg=" + encoded)), "permission report with a base64 title");
      await s.write(KEY.ESC);
      await s.waitForPredicate(() => s.vt.rawLog.slice(offset).includes(oscStatus("state=idle:app=pi")),
        "clearing the dialog reported idle");
      assert(mock.requests.length === 0, "permission dialog reached the model");
    }, 90, 28, (env) => { env.env.PI_PROGRAM_STATUS = "1"; });

    // Batch 6. Check the application effects of the upstream terminal input cases.
    for (const [name, input, expected] of [
      ["batch6.input.single-ordinary-character [case-25473]", "a", "a"],
      ["batch6.input.multiple-ordinary-characters [case-25474]", "abc", "abc"],
      ["batch6.input.rapid-kitty-typing-with-releases [case-25514]", "\x1b[104u\x1b[104;1:3u\x1b[105u\x1b[105;1:3u", "hi"],
      ["batch6.input.complete-bracketed-paste [case-25532]", paste("hello world"), "hello world"],
      ["batch6.input.old-style-mouse-keeps-following-character [#25520]", "\x1b[M abc", "c"],
    ] as const) {
      await live(name, async (s) => {
        await s.write(input);
        await draft(s, expected, 3 + expected.length);
        assert(mock.requests.length === 0, "key input submitted before Enter");
        await exactPrompt(s, expected);
      });
    }

    for (const [name, arrow] of [
      ["batch6.input.complete-csi-up [case-25477]", "\x1b[A"],
      ["batch6.input.complete-ss3-up [case-25480]", "\x1bOA"],
    ] as const) {
      await live(name, async (s) => {
        await s.write(paste("abc\ndef"));
        await editorRowsAre(s, ["abc", "def"]);
        const bottom = s.vt.cy;
        await s.write(arrow);
        await s.waitForPredicate(() => s.vt.cy === bottom - 1 && s.vt.cx === 6, "whole Up sequence moved the caret");
        await s.write("!");
        await editorRowsAre(s, ["abc!", "def"]);
        await exactPrompt(s, "abc!\ndef");
      });
    }

    await live("batch6.input.text-before-csi-up [case-25496]", async (s) => {
      await s.write("top" + KEY.SHIFT_ENTER);
      await s.write("abc\x1b[A");
      await editorRowsAre(s, ["top", "abc"]);
      const top = s.vt.cy;
      await s.write("!");
      await editorRowsAre(s, ["top!", "abc"]);
      assert(s.vt.cy === top, "text preceding Up changed which row was edited");
      await exactPrompt(s, "top!\nabc");
    });

    await live("batch6.keys.ctrl-c-clears-draft [case-25131]", async (s) => {
      await s.write("abc");
      await draft(s, "abc");
      await s.write(KEY.CTRL_C + "x");
      await draft(s, "x", 4);
      await exactPrompt(s, "x");
    });

    for (const [name, sequence] of [
      ["batch6.input.batched-escape-and-release [case-25507]", "\x1b\x1b[27;1:3u"],
      ["batch6.input.standalone-escape-times-out [#25523]", KEY.ESC],
    ] as const) {
      await live(name, async (s) => {
        await openSelector(s, "/model", "Model Selector");
        await s.write(sequence);
        await s.waitForNoText("── Model Selector ─");
        await s.write("x");
        await draft(s, "x", 4);
        await exactPrompt(s, "x");
      });
    }

    await live("batch6.input.osc-unterminated-reply-recovery [case-25494]", async (s) => {
      await s.write("top" + KEY.SHIFT_ENTER + "end");
      await editorRowsAre(s, ["top", "end"]);
      await s.write("\x1b]4;1;rgb:eaea/6c");
      await sleep(100);
      await s.write(KEY.ESC);
      await sleep(100);
      await s.write("[Ahello");
      await editorRowsAre(s, ["tophello", "end"]);
      await exactPrompt(s, "tophello\nend");
    });

    await live("batch6.input.escape-before-delayed-enter [case-25485]", async (s) => {
      await s.write("abc" + KEY.CTRL_L);
      await s.waitForText("── Model Selector ─");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Model Selector ─");
      await draft(s, "abc");
      await exactPrompt(s, "abc");
    });

    await live("batch6.keys.csi-arrows-move-caret-in-four-directions [case-25162]", async (s) => {
      await s.write(paste("abc\ndef"));
      await editorRowsAre(s, ["abc", "def"]);
      const bottom = s.vt.cy;
      for (const [key, x, y] of [
        [KEY.LEFT, 5, bottom], [KEY.UP, 5, bottom - 1],
        [KEY.RIGHT, 6, bottom - 1], [KEY.DOWN, 6, bottom],
      ] as const) {
        await s.write(key);
        await s.waitForPredicate(() => s.vt.cx === x && s.vt.cy === y, "CSI arrow moved caret to " + x + "," + y);
      }
    });

    await live("batch6.keys.ss3-arrows-and-endpoints [case-25163]", async (s) => {
      await s.write(paste("abc\ndef"));
      await editorRowsAre(s, ["abc", "def"]);
      const bottom = s.vt.cy;
      for (const [key, x, y] of [
        ["\x1bOH", 3, bottom], ["\x1bOC", 4, bottom], ["\x1bOA", 4, bottom - 1],
        ["\x1bOD", 3, bottom - 1], ["\x1bOF", 6, bottom - 1], ["\x1bOB", 6, bottom],
      ] as const) {
        await s.write(key);
        await s.waitForPredicate(() => s.vt.cx === x && s.vt.cy === y, "SS3 key moved caret to " + x + "," + y);
      }
    });

    await live("batch6.input.complete-legacy-function-key [case-25478]", async (s) => {
      await s.write("\x1b[11~");
      await s.waitForText("── Model Selector ─");
      assert(mock.requests.length === 0, "function key reached the model");
    }, 90, 28, (env) => {
      writeFileSync(join(env.agentDir, "keybindings.json"), JSON.stringify({ "app.model.select": "f1" }));
    });

    await live("batch6.input.complete-meta-key [case-25479]", async (s) => {
      await s.write("\x1ba");
      await s.waitForText("── Model Selector ─");
      assert(mock.requests.length === 0, "Meta key reached the model");
    }, 90, 28, (env) => {
      writeFileSync(join(env.agentDir, "keybindings.json"), JSON.stringify({ "app.model.select": "alt+a" }));
    });

    await live("batch6.keys.double-bracket-page-up [#25165]", async (s) => {
      await s.write("open src/page-" + KEY.TAB);
      await selected(s, "src/page-00.txt");
      await s.write(KEY.PGDN);
      await selected(s, "src/page-05.txt");
      await s.write("\x1b[[5~");
      await selected(s, "src/page-00.txt");
    }, 80, 26, makePages);

    // The rendered caret and submitted prompt expose atomic paste and sticky columns.
    for (const [name, width, leading, lineCount, trailing, motion] of [
      ["batch6.editor.marker-wider-than-editor [case-25016]", 12, "", 47, "", ""],
      ["batch6.editor.caret-on-marker-at-wrap-boundary [case-25017]", 57, "b".repeat(35), 27, "bbbb", KEY.LEFT.repeat(5)],
      ["batch6.editor.checks-overflow-again-after-backtracking [case-25018]", 57, " " + "b".repeat(35), 27, "bbbb", ""],
    ] as const) {
      await live(name, async (s) => {
        const payload = "line\n".repeat(lineCount).trimEnd();
        const marker = "[paste #1 +" + lineCount + " lines]";
        await s.write(leading + paste(payload) + trailing + motion);
        await reflow(s, width, 34, "paste");
        const rows = composerRows(s);
        assert(rows.length > 1, "oversized input did not wrap");
        assert(rows.join("").replace(/\s/g, "") === (leading + marker + trailing).replace(/\s/g, ""),
          "wrapping lost or reordered composer text: " + JSON.stringify(rows));
        await exactPrompt(s, leading + payload + trailing);
      }, 90, 34);
    }

    for (const [name, lines, columns] of [
      ["batch6.editor.down-snaps-to-paste-marker-start [case-25020]",
        ["12345678901234567890", "", "hello " + "[paste #1 2000 chars]"], [0, 6]],
      ["batch6.editor.sticky-column-survives-a-paste-marker-row [case-25021]",
        ["1234567890123456", "", "[paste #1 2000 chars]", "", "abcdefghijklmnop"], [0, 0, 0, 10]],
    ] as const) {
      await live(name, async (s) => {
        const payload = "x".repeat(2000);
        await s.write(lines.map((line) => line.replace("[paste #1 2000 chars]", paste(payload))).join(KEY.SHIFT_ENTER));
        await editorRowsAre(s, lines);
        const top = s.vt.cy - (lines.length - 1);
        await s.write(KEY.UP.repeat(lines.length - 1) + KEY.HOME + KEY.RIGHT.repeat(10));
        await s.waitForPredicate(() => s.vt.cy === top && s.vt.cx === 13, "initialized preferred column");
        for (const [i, col] of columns.entries()) {
          await s.write(KEY.DOWN);
          await s.waitForPredicate(() => s.vt.cy === top + i + 1 && s.vt.cx === 3 + col,
            "Down reached logical row " + (i + 1) + " at column " + col);
        }
        await exactPrompt(s, lines.join("\n").replace("[paste #1 2000 chars]", payload));
      });
    }

    await live("batch6.editor.empty-document-stays-one-row [case-24872]", async (s) => {
      await s.waitForIdlePrompt();
      const y = s.vt.cy;
      await s.write("x" + KEY.BS);
      await draft(s, "", 3);
      assert(s.vt.cy === y && composerRows(s).length === 1, "empty document occupied extra rows");
      await s.write(KEY.ENTER + "x");
      await draft(s, "x", 4);
      assert(mock.requests.length === 0, "empty document submitted a request");
    });

    await live("batch6.editor.resize-clamps-and-then-restores-preferred-column [case-24999]", async (s) => {
      await s.write(paste("short\n12345678901234567890") + KEY.HOME + KEY.RIGHT.repeat(15));
      await s.waitForPredicate(() => s.vt.cx === 18, "caret initialized on the long row");
      await s.write(KEY.UP);
      await s.waitForPredicate(() => s.vt.lineText(s.vt.cy).includes("short") && s.vt.cx === 8, "Up clamped on short row");
      await reflow(s, 13, 28, "short");
      await s.write(KEY.DOWN);
      await s.waitForPredicate(() => s.vt.lineText(s.vt.cy).includes("123456789") && s.vt.cx === 11, "Down clamped after narrowing");
      await s.write(KEY.UP);
      await s.waitForPredicate(() => s.vt.lineText(s.vt.cy).includes("short") && s.vt.cx === 8, "Up clamped on short row again");
      await reflow(s, 80, 28, "12345678901234567890");
      await s.write(KEY.DOWN);
      await s.waitForPredicate(() => s.vt.lineText(s.vt.cy).includes("12345678901234567890") && s.vt.cx === 18,
        "widening restored the original preferred column");
    }, 80, 28);

    // Use isolated paths and actual completion menus, including selection commit.
    await live("batch6.complete.fuzzy-ranking-keeps-skill-first [case-24736]", async (s) => {
      await s.write("/idea");
      await selected(s, "/skill:research-idea");
      await s.write(KEY.TAB);
      await draft(s, "/skill:research-idea");
      assert(mock.requests.length === 0, "completing a skill submitted it");
    }, 90, 28, prepareSkills);

    await live("batch6.complete.ordinary-slash-command-among-skills [case-24737]", async (s) => {
      await s.write("/mod");
      await selected(s, "/model");
      await s.write(KEY.TAB);
      await draft(s, "/model");
      assert(mock.requests.length === 0, "completing a command submitted it");
    }, 90, 28, prepareSkills);

    await live("batch6.complete.selects-one-page-at-a-time [#24935]", async (s) => {
      await s.write("open src/page-" + KEY.TAB);
      await selected(s, "src/page-00.txt");
      for (const [key, label] of [
        [KEY.PGDN, "src/page-05.txt"], [KEY.PGDN, "src/page-10.txt"], [KEY.PGUP, "src/page-05.txt"],
      ] as const) {
        await s.write(key);
        await selected(s, label);
      }
      await s.write(KEY.ENTER);
      await draft(s, "open src/page-05.txt");
      assert(mock.requests.length === 0, "selecting a result submitted the prompt");
      await exactPrompt(s, "open src/page-05.txt");
    }, 80, 26, makePages);

    await live("batch6.markdown.nesting-beyond-quote-width-keeps-content [case-25288]", async (s) => {
      const source = ">".repeat(60) + "x";
      await markdownTurn(s, "Sample start\n\n" + source + "\n\nSample end");
      const rows = s.vt.lines().slice(rowOf(s, "Sample start") + 1, rowOf(s, "Sample end"))
        .filter((line) => line.trim());
      assert(rows.length === 1 && rows[0].trimEnd().endsWith("x"), "deep quote lost its text or occupied multiple rows");
    }, 84, 30);

    await live("batch6.markdown.unclosed-backslash-math-remains-literal [case-25261]", async (s) => {
      const inline = String.raw`Map \(\mathbb{C}^3`;
      await assertMarkdownRows(s, inline + "\n\n\\[\nx^2", [inline, "", "\\[", "x^2"]);
    }, 84, 30);

    await live("batch6.markdown.renders-simple-table [case-25236]", async (s) => {
      await markdownTurn(s, "| Name | Age |\n| --- | --- |\n| Alice | 30 |\n| Bob | 25 |");
      const rows = tableFrame(s);
      assert(rows[0].includes("─") && rows.at(-1)?.includes("─"), "horizontal table borders were lost");
      assert(tableBody(s).map((row) => row.map((cell) => cell.trim()).join("|")).join("\n") === "Name|Age\nAlice|30\nBob|25",
        "table headers and values did not preserve row and column order");
    });

    await live("batch6.markdown.quote-color-survives-list-markers [#25234]", async (s) => {
      await renderBatchMarkdown(s, "> - alpha beta gamma delta epsilon\n> 1. one two", 32);
      const alpha = cellAt(s, "alpha");
      const delta = cellAt(s, "delta");
      const one = cellAt(s, "one two");
      assert(alpha.italic && delta.italic && one.italic, "list text escaped the surrounding quote style");
      assert(alpha.fg && delta.fg === alpha.fg && one.fg === alpha.fg, "bullet colors leaked into the quote text");
    }, 44, 30);

    for (const [name, cols, source, expected, token] of [
      ["batch6.wrap.plain-words-at-width-ten [#25875]", 12, "hello world this is a test", ["hello", "world this", "is a test"], ""],
      ["batch6.wrap.bold-reset-stays-before-wrap [#25865]", 11,
        "aaaa **bold** next word", ["aaaa bold", "next word"], "bold"],
      ["batch6.wrap.strike-restores-across-wrap-and-clears-before-plain-text [#25869]", 14,
        "aaaa ~~strike me~~ next", ["aaaa strike", "me next"], "strike"],
    ] as const) {
      await live(name, async (s) => {
        await renderBatchMarkdown(s, "BEGIN\n\n" + source + "\n\nEND", cols);
        const from = rowOf(s, "BEGIN");
        const to = rowOf(s, "END");
        const rows = s.vt.lines().slice(from + 2, to - 1);
        assert(rows.map((line) => line.trim()).join("\n") === expected.join("\n"), "wrap altered text or row breaks: " + JSON.stringify(rows));
        if (token === "bold") {
          assert(cellAt(s, "bold").bold && !cellAt(s, "next word").bold, "bold style crossed the row break");
        }
        if (token === "strike") {
          assert(cellAt(s, "strike").strike && cellAt(s, "me next").strike && !cellAt(s, "next").strike,
            "strikethrough did not cover both wrapped words exclusively");
        }
      }, 84, 30);
    }

    await live("batch6.markdown.wrapped-osc8-reopens-on-continuation [#25883]", async (s) => {
      const url = "https://example.com";
      await renderBatchMarkdown(s, "[0123456789012345678901](" + url + ")\n\nafter", 14);
      const start = rowOf(s, "012345678901");
      const end = s.vt.lines().findIndex((line, y) => y > start && line.includes("2345678901"));
      assert(end === start + 1, "link did not wrap at twelve visible characters");
      assert(s.vt.grid.slice(start, end + 1).map((row) =>
        row.filter((cell) => cell.link === url && cell.width > 0).map((cell) => cell.ch).join("")).join("|") ===
        "012345678901|2345678901",
        "continuation failed to reopen the OSC 8 link");
      assert(!s.vt.grid[rowOf(s, "after")].some((cell) => cell.link), "hyperlink leaked into plain text");
    }, 84, 30, hyperlinkEnv);

    await live("batch6.markdown.only-link-text-uses-osc8 [#25886]", async (s) => {
      const url = "https://example.com";
      await markdownTurn(s, "before [link](" + url + ") after");
      assert(linkedCells(s, "before link after", url) === "link", "plain prefix or suffix inherited OSC 8");
      const raw = s.vt.rawLog;
      assert(raw.includes("\x1b]8;;" + url + "\x1b\\") && raw.includes("\x1b]8;;\x1b\\"), "missing OSC 8 open or close");
    }, 84, 28, hyperlinkEnv);

    await live("batch6.viewport.alt-wheel-scrolls-five-lines [#25709]", async (s) => {
      await markdownTurn(s, wheelHistory);
      await s.waitForText("VIEW_74");
      await s.write(sgrMouse(72, 8, 8));
      await s.waitForText("↑ 5 lines");
      await s.waitForNoText("VIEW_74");
    }, 84, 26, (env) => {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ theme: "dark", fullscreenWheelScrollLines: 1 }));
    });

    for (const [name, input, cells] of [
      ["batch6.width.partial-and-complete-flag-pair [#25880]", ["🇨", "🇨🇳"], [2, 2]],
      ["batch6.width.all-regional-indicator-singletons [#25450]",
        Array.from({ length: 26 }, (_, i) => String.fromCodePoint(0x1f1e6 + i)), Array(26).fill(2)],
      ["batch6.width.representative-flag-pairs [#25451]", ["🇯🇵", "🇺🇸", "🇱🇹", "🇨🇳", "🇩🇪", "🇫🇷"], [2, 2, 2, 2, 2, 2]],
      ["batch6.width.streaming-emoji-intermediates [#25452]", ["👍", "👍🏻", "✅", "⚡", "⚡️", "👨", "👨‍💻", "🏳️‍🌈"],
        [2, 2, 2, 2, 2, 2, 2, 2]],
      ["batch6.width.complex-graphemes-between-box-drawing [#25836]", ["│́│", "─ा", "│日本│", "│👩‍💻│", "│❤️│", "café é →"],
        [2, 2, 6, 4, 4, 8]],
    ] as const) {
      await live(name, async (s) => {
        for (const [i, value] of input.entries()) {
          await s.write(value + "x");
          await draft(s, value + "x", 4 + cells[i]);
          await s.write(KEY.CTRL_C);
          await draft(s, "", 3);
        }
        assert(mock.requests.length === 0, "width probe submitted before Enter");
      }, 90, 30);
    }

    await live("batch6.mouse.positions-single-line-caret-on-press [#25328]", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write("mock");
      await s.waitForText("> mock");
      const y = rowOf(s, "> mock");
      const x = s.vt.lines()[y].indexOf("mock") + 1;
      await s.write(sgrMouse(0, x, y));
      await s.waitForPredicate(() => s.vt.cy === y && s.vt.cx === x, "mouse press repositioned the search caret");
      await s.write("x");
      await s.waitForText("> mxock");
      assert(mock.requests.length === 0, "search field sent an agent prompt");
    });

    await live("batch6.mouse.selects-and-activates-selector-row [#25329]", async (s) => {
      await modelRows(s);
      await clickRow(s, "mock-fast [local]");
      await s.waitForNoText("── Model Selector ─");
      await s.waitForText("Switched model to local/mock-fast");
      await exactPromptAfterTyping(s, "Verify clicked model");
      assert(mock.requests[0].model === "mock-fast", "clicked row changed to a different model");
    });

    await live("batch6.settings.page-keys-advance-and-return-by-one-page [case-25467]", async (s) => {
      await openSelector(s, "/settings", "Settings");
      const choices = () => {
        const lines = s.vt.lines();
        const top = rowOf(s, "── Settings ─");
        const from = lines.findIndex((row, i) => i > top && /^  →/.test(row));
        assert(from > top, "no settings selection");
        return lines[from].trim();
      };
      const first = choices();
      await s.write(KEY.PGDN);
      await s.waitForPredicate(() => choices() !== first, "Page Down moved the selected setting");
      const second = choices();
      await s.write(KEY.PGDN);
      await s.waitForPredicate(() => choices() !== second, "second Page Down moved the selected setting");
      await s.write(KEY.PGUP);
      await s.waitForPredicate(() => choices() === second, "Page Up restored the prior page selection");
    }, 90, 18);

    await live("batch6.viewport.wheel-runtime-setting-controls-normal-and-alt-distance [#25715]", async (s) => {
      await markdownTurn(s, wheelHistory);
      await s.write(sgrMouse(64, 8, 8));
      await s.waitForText("↑ 3 lines");
      await s.write("\x1b[1;5F");
      await s.waitForText("VIEW_74");
      await openSelector(s, "/settings", "Settings");
      await s.write("Fullscreen wheel scrolling");
      await s.waitForText("Fullscreen wheel scrolling  3");
      await s.write(KEY.ENTER);
      await s.waitForText("Fullscreen wheel scrolling  5");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Settings ─");
      await s.write(sgrMouse(64, 8, 8));
      await s.waitForText("↑ 5 lines");
      await s.write(sgrMouse(65, 8, 8));
      await s.waitForText("VIEW_74");
      await s.write(sgrMouse(72, 8, 8));
      await s.waitForText("↑ 25 lines");
    });

    await live("batch6.viewport.fixed-wheel-step-regardless-of-timing [#25837]", async (s) => {
      await markdownTurn(s, wheelHistory);
      await s.write(sgrMouse(64, 8, 8).repeat(3));
      await s.waitForText("↑ 9 lines");
      await sleep(250);
      await s.write(sgrMouse(64, 8, 8));
      await s.waitForText("↑ 12 lines");
    });

    await live("batch6.viewport.fixed-scroll-anchor-survives-stream-append [#25700]", async (s) => {
      const resume = Promise.withResolvers<void>();
      mock.pushTurn({
        chunks: [wheelHistory, "\nVIEW_75\nVIEW_76"],
        beforeChunk: (index) => index === 1 ? resume.promise : Promise.resolve(),
      });
      try {
        await exactPromptAfterTyping(s, "Stream after I scroll");
        await s.waitForText("VIEW_74");
        await s.write(sgrMouse(64, 8, 8));
        await s.waitForText("↑ 3 lines");
        const visible = () => s.vt.lines().flatMap((line) => line.match(/VIEW_\d+/g) ?? []);
        const before = visible();
        assert(before.length > 2 && !before.includes("VIEW_74"), "wheel did not move the transcript");
        resume.resolve();
        await s.waitForText("↑55");
        assert(visible().join() === before.join(), "stream updates moved the manually positioned viewport");
        await s.write("\x1b[1;5F");
        await s.waitForText("VIEW_76");
      } finally {
        resume.resolve();
      }
    }, 84, 26);

    await live("batch6.render.style-resets-before-plain-row [#25807]", async (s) => {
      await assertMarkdownRows(s, "*Italic*\n\nPlain", ["Italic", "", "Plain"]);
      assert(cellAt(s, "Italic").italic && !cellAt(s, "Plain").italic, "italic style leaked to the following row");
    });

    await live("batch6.render.shrinking-editor-clears-former-rows [#25802]", async (s) => {
      const rows = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"];
      await s.write(paste(rows.join("\n")));
      await editorRowsAre(s, rows);
      await s.write(KEY.HOME + KEY.BS + KEY.CTRL_K + KEY.HOME + KEY.BS + KEY.CTRL_K +
        KEY.HOME + KEY.BS + KEY.CTRL_K + KEY.HOME + KEY.BS + KEY.CTRL_K);
      await editorRowsAre(s, rows.slice(0, 2));
      assert(rows.slice(2).every((line) => !s.vt.screenText().includes(line)), "removed input rows left visible text");
    });

    await live("batch6.render.redraw-after-clearing-to-empty-and-typing-again [#25811]", async (s) => {
      await s.write("Composer before clear");
      await draft(s, "Composer before clear");
      await s.write(KEY.CTRL_C);
      await draft(s, "");
      await s.waitForNoText("Composer before clear");
      await s.write("Composer after clear");
      await draft(s, "Composer after clear", 23);
      await exactPrompt(s, "Composer after clear");
    });

    await live("batch6.viewport.page-navigation-keeps-four-rows-overlap [#25717]", async (s) => {
      await markdownTurn(s, wheelHistory);
      const visible = () => s.vt.lines().flatMap((line) => line.match(/VIEW_\d+/g) ?? []);
      const end = visible();
      await s.write(KEY.PGUP);
      await s.waitForNoText("VIEW_74");
      const previous = visible();
      assert(previous.filter((line) => end.includes(line)).length === 4, "Page Up did not retain four transcript rows");
      await s.write(KEY.PGDN);
      await s.waitForText("VIEW_74");
      assert(visible().join() === end.join(), "Page Down did not restore the starting viewport");
    }, 84, 26);

    await live("batch6.complete.exact-model-argument-wins-on-enter [#24961]", async (s) => {
      await s.write("/model local/mock-fast");
      await selected(s, "local/mock-fast");
      await s.write(KEY.ENTER);
      await draft(s, "/model local/mock-fast");
      assert(mock.requests.length === 0, "accepting the exact model argument sent a prompt");
      await s.write(KEY.ENTER);
      await s.waitForText("Switched model to local/mock-fast");
    });

    await live("batch6.keys.dvorak-latin-codepoint-wins-over-base-layout [#25155]", async (s) => {
      await s.write("hello world" + KEY.HOME + KEY.RIGHT.repeat(6) + "\x1b[107::118;5u");
      await draft(s, "hello", 9);
      await s.write("again");
      await exactPrompt(s, "hello again");
    });

    await live("batch6.keys.kitty-keypad-digits-symbols-and-navigation [#25109]", async (s) => {
      const keypad = (code: number) => "\x1b[" + code + "u";
      await s.write("abc" + keypad(57423) + keypad(57399) + keypad(57400) + keypad(57410) + keypad(57424) +
        keypad(57409) + keypad(57413) + keypad(57416));
      await draft(s, "01/abc.+,", 12);
      await s.write(keypad(57417) + keypad(57426) + keypad(57418));
      await draft(s, "01/abc.+", 11);
      await exactPrompt(s, "01/abc.+");
    });

    await live("batch6.input.canceled-terminal-replies-keep-following-input [case-25495]", async (s) => {
      for (const [i, cancel] of ["\x18", "\x1a"].entries()) {
        await s.write("\x1b]11;rgb:0000" + cancel + "x");
        await draft(s, "x".repeat(i + 1), i + 4);
      }
      await exactPrompt(s, "xx");
    });

    await live("batch6.mouse.split-sgr-report-activates-only-when-complete [#25518]", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write("mock");
      await s.waitForText("> mock");
      const y = rowOf(s, "> mock");
      const x = s.vt.lines()[y].indexOf("mock") + 1;
      const report = sgrMouse(0, x, y);
      const end = s.vt.cx;
      for (const fragment of [report.slice(0, 4), report.slice(4, -1)]) {
        await s.write(fragment);
        await sleep(15);
        assert(s.vt.cx === end && s.vt.cy === y, "incomplete SGR report moved the search caret");
      }
      await s.write(report.slice(-1));
      await s.waitForPredicate(() => s.vt.cx === x && s.vt.cy === y, "completed mouse report set the caret");
      await s.write("x");
      await s.waitForText("> mxock");
    });

    await live("batch6.mouse.nested-search-keeps-selector-focus [#25333]", async (s) => {
      await openSelector(s, "/model", "Model Selector");
      await s.write("moc");
      await s.waitForText("> moc");
      const y = rowOf(s, "> moc");
      const x = s.vt.lines()[y].indexOf("moc") + 3;
      await s.write(sgrMouse(0, x, y) + sgrMouse(0, x, y, true) + "k");
      await s.waitForText("> mock");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Model Selector ─");
      await draft(s, "");
      assert(mock.requests.length === 0, "nested search forwarded input to the model");
    });

    await live("batch6.mouse.settings-list-refocuses-after-theme-click [#25334]", async (s, env) => {
      await openSelector(s, "/settings", "Settings");
      await s.write("theme" + KEY.ENTER);
      await s.waitForText("── Theme Selector ─");
      await clickRow(s, "light");
      await s.waitForNoText("── Theme Selector ─");
      await s.waitForText("── Settings ─");
      const settings = JSON.parse(readFileSync(join(env.agentDir, "settings.json"), "utf8"));
      assert(settings.theme === "light", "theme click did not persist the selected row");
      await s.write(KEY.ESC);
      await s.waitForNoText("── Settings ─");
      await draft(s, "");
    });

    await live("batch6.footer.does-not-abbreviate-home-prefix-sibling [#19715]", async (s, env) => {
      const footer = s.vt.lines().at(-2);
      assert(footer?.trimStart().startsWith(env.cwd + " (tui-test)"), "sibling of HOME was shown as a home descendant");
    }, 100, 32, (env) => {
      const adjacent = env.home + "2";
      mkdirSync(join(adjacent, ".git"), { recursive: true });
      writeFileSync(join(adjacent, ".git", "HEAD"), "ref: refs/heads/tui-test\n");
      env.cwd = adjacent;
    });

    await live("batch6.footer.long-wide-session-name-stays-in-footer [#19717]", async (s) => {
      const session = "한글".repeat(30);
      await s.write("/name " + session + KEY.ENTER);
      await s.waitForIdlePrompt();
      await s.waitForPredicate(() => s.vt.lines().at(-2)?.includes("• 한글") ?? false, "wide name appeared in footer");
      assert(s.vt.lines().at(-1)?.includes("local/mock-model"), "wide name spilled into the model stats row");
    }, 93, 34);

    await live("batch6.status.truncates-working-message-on-utf8-boundary [#25442]", async (s) => {
      const parts = Array.from({ length: 5 }, () => "é".repeat(400));
      await s.write(paste("/name " + parts[0]) + paste(parts[1]) + paste(parts[2]) + KEY.ENTER);
      await s.waitForText("Session name set to:");
      await s.waitForIdlePrompt();
      const finished = Promise.withResolvers<void>();
      mock.pushTurn({ chunks: ["Named response"], beforeChunk: () => finished.promise });
      try {
        await exactPromptAfterTyping(s, "Start a turn with a wide name");
        const offset = "\x1b]7501;state=working:app=pi:msg=";
        await s.waitForPredicate(() => s.vt.rawLog.includes(offset), "working status with a message");
        const status = s.vt.rawLog.slice(s.vt.rawLog.lastIndexOf(offset));
        const encoded = status.slice(offset.length).split("\x1b\\", 1)[0];
        assert(Buffer.from(encoded, "base64").toString("utf8") === "é".repeat(1024), "status cut through a character or used the wrong limit");
        assert(offset.length + encoded.length + 2 <= 4096, "status exceeded the terminal sequence limit");
      } finally {
        finished.resolve();
      }
      await s.waitForText("Named response");
    }, 90, 36, (env) => { env.env.PI_PROGRAM_STATUS = "1"; });

    await live("batch6.render.shrink-to-one-editor-row-clears-removed-content [#25803]", async (s) => {
      await s.write(paste("Only line\nLine 1\nLine 2\nLine 3"));
      await editorRowsAre(s, ["Only line", "Line 1", "Line 2", "Line 3"]);
      await s.write((KEY.HOME + KEY.BS + KEY.CTRL_K).repeat(3));
      await editorRowsAre(s, ["Only line"]);
      assert(!s.vt.lines().some((line) => /Line [123]/.test(line)), "single-line editor left stale rows");
      await exactPrompt(s, "Only line");
    });

    await live("batch6.render.shrink-to-empty-editor-clears-removed-content [#25804]", async (s) => {
      await s.write(paste("Line 0\nLine 1\nLine 2"));
      await editorRowsAre(s, ["Line 0", "Line 1", "Line 2"]);
      await s.write(KEY.CTRL_C);
      await draft(s, "", 3);
      assert(!s.vt.lines().some((line) => /Line [012]/.test(line)), "empty editor left stale rows");
    });

  } finally {
    mock.stop();
  }

  if (filter && results.length === 0) {
    console.error(`[e2e-mito-tui] filter ${JSON.stringify(filter)} matched 0 scenarios`);
    process.exit(1);
  }
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  console.log(`\n[e2e-mito-tui] ${passed} passed, ${failed} failed (${results.length} total)`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
