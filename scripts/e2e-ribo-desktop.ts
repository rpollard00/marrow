#!/usr/bin/env bun
// Run from the repo with Cage, Vulkan 1.4 and WPE WebKit installed:
//   dbus-run-session -- bun run scripts/e2e-ribo-desktop.ts
// See marrow-verify for the Arch container and WebKit sandbox settings.
// The live desktop cases also use wlr-randr, wtype, and grim.
// WebView parity cases use wl-clipboard and the gio-2.0 development headers.
// RIBO_BIN and RIBOD_BIN independently override the temporary release builds
// (the desktop build also needs glslc).

import { deepStrictEqual, equal, match, notDeepStrictEqual, ok } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const startupMs = 15_000;
const exitMs = 5_000;
const appId = "com.earendil.pi-roam";

async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(label: string, check: () => boolean, child?: Running, ms = startupMs) {
  const deadline = performance.now() + ms;
  do {
    child?.assertRunning();
    if (check()) return;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}\n${child?.output() ?? ""}`);
}

class Running {
  readonly proc;
  readonly exited;
  stdout = "";
  stderr = "";
  private spawnError?: Error;

  constructor(readonly label: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string,
    input: "ignore" | "pipe" = "ignore",
  ) {
    this.proc = spawn(argv[0], argv.slice(1), {
      cwd, env, detached: true, stdio: [input, "pipe", "pipe"],
    });
    this.proc.stdout.on("data", chunk => { this.stdout += chunk.toString(); });
    this.proc.stderr.on("data", chunk => { this.stderr += chunk.toString(); });
    this.proc.on("error", error => { this.spawnError = error; });
    // The close event covers spawn errors and includes final stdout/stderr.
    this.exited = new Promise<void>(done => this.proc.once("close", () => done()));
  }

  get pid() {
    ok(this.proc.pid !== undefined, this.output());
    return this.proc.pid;
  }

  output() {
    return `${this.label} (${this.proc.exitCode ?? this.proc.signalCode ?? "running"})\n` +
      `${this.spawnError ?? ""}\n${this.stdout.slice(-4000)}\n${this.stderr.slice(-4000)}`;
  }

  assertRunning() {
    ok(!this.spawnError && this.proc.exitCode === null && this.proc.signalCode === null, this.output());
  }

  async expectExit(code: number, ms = exitMs) {
    await within(this.exited, ms, this.label).catch(error => {
      throw new Error(`${error.message}\n${this.output()}`);
    });
    if (this.spawnError) throw this.spawnError;
    equal(this.proc.signalCode, null, this.output());
    equal(this.proc.exitCode, code, this.output());
    await waitFor(`${this.label} process group to exit`, () => !this.groupExists(), undefined, exitMs);
  }

  async signalAndExpectExit(signal: "SIGTERM" | "SIGINT") {
    this.assertRunning();
    ok(this.proc.kill(signal), `Could not send ${signal} to ${this.label}`);
    await this.expectExit(0);
  }

  private groupExists() {
    if (this.proc.pid === undefined) return false;
    try {
      process.kill(-this.proc.pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  }

  private signalGroup(signal: "SIGTERM" | "SIGKILL") {
    try {
      process.kill(-this.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  async cleanup() {
    try {
      if (this.groupExists()) {
        this.signalGroup("SIGTERM");
        await within(this.exited, exitMs, `${this.label} cleanup`).catch(() => {});
      }
    } finally {
      try {
        if (this.groupExists()) this.signalGroup("SIGKILL");
      } finally {
        await this.exited;
      }
    }
  }
}

function isSocket(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isSocket() === true;
}

function desktopSocket(env: NodeJS.ProcessEnv, id = appId) {
  return join(env.XDG_RUNTIME_DIR!, `bloodpie-${id}.sock`);
}

function noDaemonSockets(dir: string) {
  for (const name of ["chord.sock", "server.sock", "port.json"]) {
    ok(!existsSync(join(dir, name)), `ribod left ${name} in ${dir}`);
  }
}

// Observe the two real peers' startup traffic. This only forwards byte-stream
// frames, so use a fixture with no widgets or other descriptor-bearing messages.
async function withChordRelay(
  path: string,
  target: string,
  check: (trace: Map<string, Buffer[]>, active: Set<Socket>) => Promise<void>,
) {
  const trace = new Map<string, Buffer[]>([["desktop", []], ["daemon", []]]);
  const active = new Set<Socket>();
  // Forward EOF in both directions so the disconnect assertion waits for the
  // desktop to close its end after the daemon has closed its own.
  const server = createServer({ allowHalfOpen: true }, desktop => {
    const daemon = createConnection({ path: target, allowHalfOpen: true });
    for (const [from, to, label] of [[desktop, daemon, "desktop"], [daemon, desktop, "daemon"]] as const) {
      active.add(from);
      from.once("error", () => to.destroy());
      from.once("close", () => active.delete(from));
      from.on("data", (chunk: Buffer) => {
        const chunks = trace.get(label)!;
        if (chunks.length < 256) chunks.push(chunk);
      });
      from.pipe(to);
    }
  });
  try {
    const listening = once(server, "listening");
    server.listen(path);
    await within(listening, startupMs, "Chord relay listener");
    await check(trace, active);
  } finally {
    for (const socket of active) socket.destroy();
    await within(new Promise<void>(done => server.close(() => done())), exitMs, "Chord relay shutdown");
  }
}

function observedFrame(chunks: Buffer[], type: number, prefix: number[] = [], text?: string) {
  const bytes = Buffer.concat(chunks);
  for (let offset = 0; offset + 12 <= bytes.length;) {
    equal(bytes.readUInt32LE(offset), 0x00014943, "Chord IPC v1 header");
    const end = offset + 12 + bytes.readUInt32LE(offset + 8);
    if (end > bytes.length) break;
    const body = bytes.subarray(offset + 12, end);
    if (bytes.readUInt32LE(offset + 4) === type &&
        body.subarray(0, prefix.length).equals(Buffer.from(prefix)) &&
        (text === undefined || body.includes(text))) return true;
    offset = end;
  }
  return false;
}

function daemonHasChordClient(daemon: Running, path: string) {
  const fds = new Set(readdirSync(`/proc/${daemon.pid}/fd`).map(fd => {
    try {
      return readlinkSync(`/proc/${daemon.pid}/fd/${fd}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return "";
    }
  }));
  const sockets = readFileSync(`/proc/${daemon.pid}/net/unix`, "utf8").split("\n").map(line => {
    const [, , , , , state, inode, address] = line.trim().split(/\s+/);
    return { state, inode, address };
  }).filter(({ inode }) => fds.has(`socket:[${inode}]`));
  // Linux reports the original bind address even after ribod publishes the
  // listener by renaming the socket out of its private staging directory.
  const listener = sockets.find(({ state, address }) => state === "01" &&
    (address === path || /^\/proc\/self\/fd\/\d+\/\.chord-[^/]+\/socket$/.test(address)));
  ok(listener, `Missing ribod listener for ${path}`);
  return sockets.some(({ state, address }) => state === "03" && address === listener.address);
}

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_RUNTIME_DIR: join(root, "run"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    VK_DRIVER_FILES: process.env.VK_DRIVER_FILES,
    VK_ICD_FILENAMES: process.env.VK_ICD_FILENAMES,
    WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: process.env.WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS,
    PI_OFFLINE: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    NO_COLOR: "1",
  };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
    "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "PI_CODING_AGENT_DIR"]) {
    mkdirSync(env[key]!, { recursive: true, mode: 0o700 });
  }
  return env;
}

function png(path: string) {
  const bytes = readFileSync(path);
  ok(bytes.length > 4096, `Too little PNG data at ${path}`);
  equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  equal(bytes.toString("ascii", 12, 16), "IHDR");
  return bytes;
}

async function main() {
  ok(process.env.DBUS_SESSION_BUS_ADDRESS, "Run the suite under dbus-run-session");
  // A short root keeps all isolated socket paths within Linux's sun_path limit.
  const root = mkdtempSync("/tmp/ribo-");
  let passed = 0;
  let failed = 0;
  try {
    const workspace = join(root, "workspace");
    const buildEnv = {
      ...process.env, XDG_CACHE_HOME: join(root, "build-cache"), BLOOD_CACHE_DIR: join(root, "objects"),
    };
    async function buildStep(label: string, argv: string[], ms: number) {
      const build = new Running(label, argv, buildEnv, workspace);
      try {
        await build.expectExit(0, ms);
      } finally {
        await build.cleanup();
      }
    }

    if (!process.env.RIBO_BIN || !process.env.RIBOD_BIN) {
      // compile-shaders.sh emits into the source tree, so build from a private
      // copy of the current sources, including any uncommitted edits.
      mkdirSync(workspace);
      for (const name of ["workspace.blood", "package.lock"]) {
        copyFileSync(join(repo, name), join(workspace, name));
      }
      cpSync(join(repo, "pkg"), join(workspace, "pkg"), { recursive: true });
    }
    if (!process.env.RIBO_BIN) {
      mkdirSync(join(workspace, "scripts"));
      copyFileSync(join(repo, "scripts/compile-shaders.sh"), join(workspace, "scripts/compile-shaders.sh"));
      await buildStep("compile shaders", ["bash", "scripts/compile-shaders.sh"], startupMs);
    }

    async function binary(name: "ribo" | "ribod", override: string | undefined) {
      if (override) return resolve(override);
      const out = join(root, name);
      console.log(`[e2e-ribo-desktop] Building ${name}`);
      await buildStep(`build ${name}`, [
        "blood", "--db", join(root, "k2"), "build", `pkg/${name}`, "--release", "-o", out,
      ], 600_000);
      return out;
    }

    const ribo = await binary("ribo", process.env.RIBO_BIN);
    const ribod = await binary("ribod", process.env.RIBOD_BIN);

    async function run(name: string, test: (ctx: {
      dir: string;
      env: NodeJS.ProcessEnv;
      cli: (args: string[], code?: number, bin?: string) => Promise<Running>;
      launch: (args: string[], env: NodeJS.ProcessEnv) => Promise<Running>;
      compositor: () => Promise<NodeJS.ProcessEnv>;
      daemon: (dataDir: string) => Promise<Running>;
      command: (args: string[], env: NodeJS.ProcessEnv) => Promise<Running>;
      start: (args: string[], env: NodeJS.ProcessEnv, input?: "pipe") => Running;
    }) => Promise<void>) {
      const dir = mkdtempSync(join(root, "t-"));
      const children: Running[] = [];
      const start = (argv: string[], env: NodeJS.ProcessEnv, input?: "pipe") => {
        const child = new Running(argv.slice(0, 3).join(" "), argv, env, dir, input);
        children.push(child);
        return child;
      };

      try {
        const env = isolatedEnv(dir);
        await test({
          dir, env,
          start,
          async command(args, env) {
            const child = start(args, env);
            await child.expectExit(0, startupMs);
            return child;
          },
          async cli(args, code = 0, bin = ribo) {
            const child = start([bin, ...args], env);
            await child.expectExit(code, startupMs);
            return child;
          },
          async compositor() {
            const cage = start(["cage", "-d"], {
              ...env, WLR_BACKENDS: "headless", WLR_HEADLESS_OUTPUTS: "1",
              WLR_LIBINPUT_NO_DEVICES: "1", WLR_RENDERER: "pixman",
            });
            const display = join(env.XDG_RUNTIME_DIR!, "wayland-0");
            await waitFor("Cage Wayland socket", () => isSocket(display), cage);
            return { ...env, WAYLAND_DISPLAY: display, WAYLAND_DEBUG: "client" };
          },
          async launch(args, desktopEnv) {
            const child = start([ribo, "--no-update-check", ...args], desktopEnv);
            const id = args.includes("--dev") ? `${appId}.dev` : appId;
            // The inventory scanner recognizes regex literals after unary operators.
            await waitFor("configured Wayland toplevel with a submitted buffer", () =>
              child.stderr.includes(`set_app_id("${id}")`) &&
              !!
              /xdg_surface[#@]\d+\.ack_configure\(/.test(child.stderr) &&
              !!
              /wl_surface[#@]\d+\.attach\(wl_buffer[#@]/.test(child.stderr), child);
            // The first submitted buffer can precede the host event loop and
            // its shutdown handlers. Tests may signal the window immediately.
            await waitFor("desktop shutdown handlers", () => {
              const caught = /^SigCgt:\s+([0-9a-f]+)$/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"));
              const shutdownSignals = 0x4002n; // SIGTERM and SIGINT
              return caught !== null && (BigInt(`0x${caught[1]}`) & shutdownSignals) === shutdownSignals;
            }, child);
            const socket = desktopSocket(desktopEnv, id);
            ok(isSocket(socket), `Missing desktop control socket ${socket}`);
            return child;
          },
          async daemon(dataDir) {
            // Reserve stdout for readiness; exec keeps the reported PID equal to the child PID.
            const child = start(["/bin/bash", "-c", 'exec 3>&1 1>&2; exec "$@"', "ribod-ready",
              ribod, "start", "--dir", dataDir, "--home", env.HOME!, "--port", "0", "--ready-fd", "3"], env);
            await waitFor("ribod ready-fd", () => child.stdout.includes("\n"), child);
            const { pid, port } = JSON.parse(child.stdout.split("\n")[0]);
            equal(pid, child.pid);
            ok(Number.isInteger(port) && port > 0 && port <= 65535, child.output());
            const registration = JSON.parse(readFileSync(join(dataDir, "port.json"), "utf8"));
            equal(registration.port, port);
            equal(registration.pid, pid);
            for (const name of ["chord.sock", "server.sock"]) {
              const stat = statSync(join(dataDir, name));
              ok(stat.isSocket());
              equal(stat.mode & 0o777, 0o600);
            }
            return child;
          },
        });
      } catch (error) {
        failed++;
        console.error(`FAIL ${name}\n`, error);
        return;
      } finally {
        try {
          for (const child of children.reverse()) await child.cleanup();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      passed++;
      console.log(`PASS ${name}`);
    }

    await run("help and its short alias run without a display", async ({ cli }) => {
      const help = (await cli(["--help"])).stdout;
      match(help, /^Usage: ribo/);
      for (const option of ["--pi", "--dir", "--webview", "--native-chord", "--headless-render", "--url"]) {
        ok(help.includes(option), help);
      }
      equal((await cli(["-h"])).stdout, help);
    });
    await run("version runs without a display", async ({ cli }) => {
      match((await cli(["--version"])).stdout, /^ribo \d+\.\d+\.\d+\S*\n$/);
    });
    for (const [name, args, diagnostic] of [
      ["unknown option", ["--no-such-option"], /Unknown option: --no-such-option/],
      ["missing socket argument", ["--native-chord"], /Option --native-chord requires a value/],
      ["invalid frame count", ["--frames", "0"], /Invalid value for --frames: 0/],
      ["unexpected positional argument", ["workspace"], /Unexpected argument: workspace/],
    ] as const) {
      await run(`${name} exits 2`, async ({ cli }) => {
        const result = await cli([...args], 2);
        equal(result.stdout, "");
        match(result.stderr, diagnostic);
      });
    }
    await run("window startup without Wayland exits 2 and removes its socket", async ({ cli, env, dir }) => {
      const result = await cli(["--no-update-check", "--native-chord", join(dir, "missing.sock")], 2);
      match(result.stderr, /Failed to open Wayland window/);
      ok(!existsSync(desktopSocket(env)));
    });
    await run("headless Vulkan writes distinct dark and light 1100×720 PNG frames", async ({ cli, dir, env }) => {
      const images = [];
      for (const theme of ["dark", "light"]) {
        const path = join(dir, "renders", `${theme}.png`);
        await cli(["--headless-render", path, "--headless-state", "cover", "--theme", theme, "--frames", "2"]);
        const bytes = png(path);
        deepStrictEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1100, 720]);
        images.push(bytes);
      }
      notDeepStrictEqual(images[0], images[1]);
      deepStrictEqual(readdirSync(env.XDG_RUNTIME_DIR!), []);
    });

    for (const stale of [false, true]) {
      await run(stale ? "stale Chord socket still permits a frame and clean SIGINT" :
        "missing Chord socket still permits a frame and clean SIGTERM", async ({ compositor, dir, launch }) => {
        const env = await compositor();
        const path = join(dir, "unavailable.sock");
        if (stale) {
          const server = createServer();
          const listening = once(server, "listening");
          const bound = join(dir, "bound.sock");
          try {
            server.listen(bound);
            await within(listening, startupMs, "fixture socket");
            renameSync(bound, path);
          } finally {
            await within(new Promise<void>(done => server.close(() => done())), exitMs, "fixture socket close");
          }
        }
        equal(isSocket(path), stale);
        const child = await launch(["--native-chord", path], env);
        await child.signalAndExpectExit(stale ? "SIGINT" : "SIGTERM");
        equal(isSocket(path), stale);
        ok(!existsSync(desktopSocket(env)));
      });
    }

    await run("named Pi and --ui native connect directly, then desktop exit releases the daemon client", async ({
      cli, compositor, daemon, env, launch,
    }) => {
      const dataDir = join(env.XDG_DATA_HOME!, "pi/pis/workspace");
      const server = await daemon(dataDir);
      const status = JSON.parse((await cli(["status", "--dir", dataDir], 0, ribod)).stdout);
      equal(status.kind, "running");
      equal(status.pid, server.pid);
      const display = await compositor();
      const desktop = await launch(["--pi", "workspace", "--ui", "native"], display);
      const chord = join(dataDir, "chord.sock");
      await waitFor("ribod to accept the named Pi desktop", () => daemonHasChordClient(server, chord), desktop);
      await desktop.signalAndExpectExit("SIGTERM");
      await waitFor("ribod to release the desktop connection", () => !daemonHasChordClient(server, chord), server);
      ok(!existsSync(desktopSocket(display)));
      await cli(["stop", "--dir", dataDir], 0, ribod);
      await server.expectExit(0);
      noDaemonSockets(dataDir);
    });

    await run("native desktop negotiates IPC and Wire v6, resolves a startup deep link, and handles daemon shutdown", async ({
      cli, compositor, daemon, dir, launch,
    }) => {
      const dataDir = join(dir, "daemon");
      const server = await daemon(dataDir);
      const display = await compositor();
      const relay = join(dir, "relay.sock");
      await withChordRelay(relay, join(dataDir, "chord.sock"), async (trace, active) => {
        const workspace = "desktop-e2e-workspace";
        const desktop = await launch(["--dir", dataDir, "--native-chord", relay, "--url",
          `${appId}://open/default/at/w/${workspace}?app=pi.coding.app`], display);
        const sent = trace.get("desktop")!;
        const received = trace.get("daemon")!;
        await waitFor("both IPC Hello and Wire v6 Hello frames and a daemon Bound reply", () =>
          observedFrame(sent, 1) && observedFrame(received, 1) &&
          observedFrame(sent, 2, [0, 6]) && observedFrame(received, 2, [0, 6]) &&
          observedFrame(received, 2, [5]), desktop);
        await waitFor("deep-link workspace lookup sent to ribod", () =>
          observedFrame(sent, 2, [1], "pi.things.locate") && observedFrame(sent, 2, [1], workspace), desktop);
        const forwarded = "desktop-forwarded-workspace";
        await cli(["--no-update-check", `${appId}://open/default/at/w/${forwarded}?from=pi.coding.app`]);
        await waitFor("second invocation's positional deep link forwarded to the existing desktop", () =>
          observedFrame(sent, 2, [1], forwarded), desktop);
        ok(active.size >= 2, "Chord connection closed before daemon shutdown");
        await cli(["stop", "--dir", dataDir], 0, ribod);
        await server.expectExit(0);
        noDaemonSockets(dataDir);
        await waitFor("desktop/daemon connection to close", () => active.size === 0, desktop);
        await desktop.signalAndExpectExit("SIGINT");
        ok(!existsSync(desktopSocket(display)));
      });
    });

    await run("WPE loads the stand-in page and receives the desktop bridge Hello", async ({ compositor, dir, launch }) => {
      const display = await compositor();
      let hello = false;
      const beacon = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request) {
          if (new URL(request.url).pathname === "/host-hello") hello = true;
          return new Response(null, { status: 204 });
        },
      });
      try {
        const source = join(repo, "fixtures/host-bridge");
        const fixture = join(dir, "fixtures/host-bridge");
        mkdirSync(fixture, { recursive: true });
        const page = readFileSync(join(source, "stand-in.html"), "utf8").replace("<head>", `<head>
<script>
  window.addEventListener("pi-host", event => {
    if (event.detail?.kind === "hello") {
      window.riboE2eBeacon = new Image();
      window.riboE2eBeacon.src = ${JSON.stringify(new URL("host-hello", beacon.url).href)};
    }
  });
</script>`);
        writeFileSync(join(fixture, "stand-in.html"), page);
        writeFileSync(join(fixture, "stand-in.js"), readFileSync(join(source, "stand-in.js")));
        const desktop = await launch(["--stand-in", "--shm"], display);
        await waitFor("WPE JavaScript beacon from host bridge Hello", () => hello, desktop);
        ok(existsSync(join(display.XDG_CACHE_HOME!, "bloodpie/stand-in")));
        await desktop.signalAndExpectExit("SIGTERM");
        ok(!existsSync(desktopSocket(display)));
      } finally {
        beacon.stop(true);
      }
    });

    await run("desktop instances isolate HOME, XDG config/cache and runtime sockets", async ({
      compositor, dir, launch,
    }) => {
      const first = await compositor();
      const second = {
        ...isolatedEnv(join(dir, "second")), WAYLAND_DISPLAY: first.WAYLAND_DISPLAY, WAYLAND_DEBUG: "client",
      };
      for (const [env, preference] of [[first, "keep"], [second, "stop"]] as const) {
        mkdirSync(join(env.XDG_CONFIG_HOME!, "bloodpie"));
        writeFileSync(join(env.XDG_CONFIG_HOME!, "bloodpie/quit_preference"), `${preference}\n`);
      }
      const args = ["--dev", "--native-chord", join(dir, "missing.sock")];
      const one = await launch(args, first);
      const two = await launch(args, second);
      const id = `${appId}.dev`;
      await two.signalAndExpectExit("SIGTERM");
      ok(!existsSync(desktopSocket(second, id)));
      ok(isSocket(desktopSocket(first, id)));
      one.assertRunning();
      await one.signalAndExpectExit("SIGTERM");
      ok(!existsSync(desktopSocket(first, id)));
      for (const [env, preference] of [[first, "keep"], [second, "stop"]] as const) {
        deepStrictEqual(readdirSync(env.HOME!), []);
        equal(readFileSync(join(env.XDG_CONFIG_HOME!, "bloodpie/quit_preference"), "utf8"), `${preference}\n`);
        ok(existsSync(join(env.XDG_CACHE_HOME!, "bloodpie/native-chord")));
      }
    });

    type DesktopCase = Parameters<Parameters<typeof run>[1]>[0];

    const defaultDir = (env: NodeJS.ProcessEnv) => join(env.XDG_DATA_HOME!, "pi/pis/default");
    const deepLink = (route: string) => `${appId}://open/default${route}`;
    const forward = (ctx: DesktopCase, url: string) => ctx.cli(["--no-update-check", "--url", url]);

    async function stopDaemon(ctx: DesktopCase, dataDir: string, server: Running) {
      await ctx.cli(["stop", "--dir", dataDir], 0, ribod);
      await server.expectExit(0);
      noDaemonSockets(dataDir);
    }

    async function withNativeWorkspace(ctx: DesktopCase, route: string, check: (session: {
      desktop: Running;
      server: Running;
      display: NodeJS.ProcessEnv;
      dataDir: string;
      sent: Buffer[];
      received: Buffer[];
      active: Set<Socket>;
    }) => Promise<void>) {
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const display = await ctx.compositor();
      const chord = join(ctx.dir, "relay.sock");
      await withChordRelay(chord, join(dataDir, "chord.sock"), async (trace, active) => {
        const desktop = await ctx.launch(["--dir", dataDir, "--native-chord", chord, "--url", deepLink(route)], display);
        const sent = trace.get("desktop")!;
        const received = trace.get("daemon")!;
        await waitFor("daemon Wire v6 handshake and native places hold", () =>
          observedFrame(received, 2, [0, 6]) && observedFrame(received, 2, [5]) &&
          observedFrame(sent, 2, [1], "places"), desktop);
        await check({ desktop, server, display, dataDir, sent, received, active });
      });
    }

    type PageEvent = {
      doc: string;
      order: number;
      href: string;
      length: number;
      barWidth: number;
      message: {
        kind: string;
        version: number;
        sequence?: number;
        key?: string;
        entry?: string;
        capabilities?: string[];
        values?: { titlebarArea: { width: number } };
      };
    };

    async function withBridge(ctx: DesktopCase, check: (session: {
      desktop: Running;
      display: NodeJS.ProcessEnv;
      server: Running;
      events: PageEvent[];
      expect: (label: string, predicate: (event: PageEvent) => boolean) => Promise<PageEvent>;
    }) => Promise<void>, pageScript = "") {
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const display = await ctx.compositor();
      const events: PageEvent[] = [];
      const beacon = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request) {
          const url = new URL(request.url);
          const event = url.searchParams.get("event");
          if (url.pathname === "/event" && event) events.push(JSON.parse(event));
          return new Response(null, { status: 204 });
        },
      });
      try {
        const source = join(repo, "fixtures/host-bridge");
        const fixture = join(ctx.dir, "fixtures/host-bridge");
        mkdirSync(fixture, { recursive: true });
        const script = readFileSync(join(source, "stand-in.js"), "utf8");
        // Observe the fixture's outgoing messages before the real WebKit handler.
        const instrumented = script.replace(
          "const send = (message) => channel.postMessage(message);",
          "const send = (message) => { record(message); channel.postMessage(message); };",
        );
        ok(instrumented !== script, "Stand-in WebKit transport hook not found");
        writeFileSync(join(fixture, "stand-in.js"), `
const doc = crypto.randomUUID();
let order = 0;
function record(message) {
  const event = {
    doc, order: ++order, href: location.pathname + location.search,
    length: history.length, message,
    barWidth: document.querySelector(".bar")?.getBoundingClientRect().width ?? 0,
  };
  const url = new URL("/event", ${JSON.stringify(beacon.url.href)});
  url.searchParams.set("event", JSON.stringify(event));
  fetch(url, { mode: "no-cors" }).catch(() => {});
}
addEventListener("pi-host", ({ detail }) => {
  const sample = () => {
    record({ ...detail, kind: "host:" + detail.kind });
    if (detail.kind === "navigate" && detail.key === "/stand-in.html?replace-document") {
      location.replace("/stand-in.html?second-document");
    }
  };
  // A same-document push can report its address before WPE commits history.length.
  if (detail.kind === "navigate") requestAnimationFrame(() => requestAnimationFrame(sample));
  else setTimeout(sample);
});
` + pageScript + instrumented);
        copyFileSync(join(source, "stand-in.html"), join(fixture, "stand-in.html"));
        const desktop = await ctx.launch(["--dir", dataDir, "--stand-in", "--shm"], display);
        async function expect(label: string, predicate: (event: PageEvent) => boolean) {
          await waitFor(label, () => events.some(predicate), desktop).catch(error => {
            throw new Error(`${error.message}\nBridge events: ${JSON.stringify(events.slice(-12))}`);
          });
          return events.find(predicate)!;
        }
        await expect("stand-in ready from the live page", event => event.message.kind === "ready");
        await check({ desktop, display, server, events, expect });
      } finally {
        beacon.stop(true);
      }
    }

    async function resize(ctx: DesktopCase, display: NodeJS.ProcessEnv, desktop: Running, w: number, h: number) {
      const offset = desktop.stderr.length;
      await ctx.command(["wlr-randr", "--output", "HEADLESS-1", "--custom-mode", `${w}x${h}`], display);
      await waitFor(`Wayland to configure and attach a ${w}×${h} frame`, () => {
        const log = desktop.stderr.slice(offset);
        const configure = new RegExp(`xdg_toplevel[#@]\\d+\\.configure\\(${w}, ${h},`).exec(log);
        const attach = /wl_surface[#@]\d+\.attach\(wl_buffer[#@]/;
        return configure !== null && attach.test(log.slice(configure.index));
      }, desktop);
    }

    async function screenshot(ctx: DesktopCase, display: NodeJS.ProcessEnv, name: string) {
      const path = join(ctx.dir, `${name}.png`);
      await ctx.command(["grim", path], display);
      return png(path);
    }

    async function localWebDaemon(ctx: DesktopCase, titlePrefix = "ribo-local") {
      const dataDir = defaultDir(ctx.env);
      const webDir = join(ctx.dir, "web");
      mkdirSync(join(webDir, "_chord/web"), { recursive: true });
      writeFileSync(join(webDir, "_chord/web/base"), "{}");
      writeFileSync(join(webDir, "index.html"), `<!doctype html><title>Live desktop fixture</title>
<div id="root"></div><script src="/probe.js"></script><script src="/stand-in.js"></script>`);
      copyFileSync(join(repo, "fixtures/host-bridge/stand-in.js"), join(webDir, "stand-in.js"));
      writeFileSync(join(webDir, "probe.js"), `
const visit = Number(localStorage.getItem("desktop-visit")) + 1;
localStorage.setItem("desktop-visit", String(visit));
document.title = ${JSON.stringify(titlePrefix + "-visit-")} + visit;
`);
      const server = ctx.start([ribod, "start", "--dir", dataDir, "--home", ctx.env.HOME!,
        "--port", "0", "--web-dir", webDir], ctx.env);
      await waitFor("ribod's real WebView endpoint and Chord socket", () =>
        isSocket(join(dataDir, "chord.sock")) && existsSync(join(dataDir, "port.json")), server);
      const status = JSON.parse((await ctx.cli(["status", "--dir", dataDir], 0, ribod)).stdout);
      equal(status.kind, "running");
      equal(status.pid, server.pid);
      return { dataDir, server };
    }

    function pageTitle(desktop: Running, expected: string, ms = startupMs) {
      return waitFor(`WebKit page route report for ${expected}`, () =>
        desktop.stderr.includes(`set_title("${expected}")`), desktop, ms);
    }

    await run("native startup resolves the encoded app query key and receives the home workspace", async ctx => {
      await withNativeWorkspace(ctx, "/at/w/h%6Fme?%61pp=pi.coding.app", async ({ desktop, sent, received }) => {
        await waitFor("encoded workspace resolved to home by ribod", () =>
          observedFrame(sent, 2, [1], "pi.things.locate") &&
          observedFrame(received, 2, [], '"kind":"ready","placement":"workspace","row":{"workspace":"home"'), desktop);
      });
    });

    await run("native desktop can resolve another route after an unavailable workspace", async ctx => {
      await withNativeWorkspace(ctx, "/at/w/absent-workspace?app=pi.coding.app", async ({ desktop, sent, received }) => {
        await waitFor("daemon denial of the absent workspace", () =>
          observedFrame(sent, 2, [1], "absent-workspace") &&
          observedFrame(received, 2, [], '{"kind":"denied"}'), desktop);
        const denials = () => Buffer.concat(received).toString().split('{"kind":"denied"}').length - 1;
        const before = denials();
        await forward(ctx, deepLink("/at/w/another-absent-workspace?from=pi.coding.app"));
        await waitFor("another lookup and denial on the same connection", () =>
          observedFrame(sent, 2, [1], "another-absent-workspace") && denials() > before, desktop);
      });
    });

    await run("native shutdown via SIGINT releases its active workspace holds", async ctx => {
      await withNativeWorkspace(ctx, "/at/w/home?app=pi.coding.app", async ({ desktop, server, dataDir, display, active, received }) => {
        await waitFor("ready workspace reply", () =>
          observedFrame(received, 2, [], '"kind":"ready","placement":"workspace"'), desktop);
        await desktop.signalAndExpectExit("SIGINT");
        await waitFor("both Chord relay endpoints to close", () => active.size === 0, server);
        ok(!existsSync(desktopSocket(display)));
        await stopDaemon(ctx, dataDir, server);
      });
    });

    await run("native desktop reconnects after ribod and the desktop are restarted", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const chord = join(dataDir, "chord.sock");
      const display = await ctx.compositor();
      const first = await ctx.daemon(dataDir);
      const desktop = await ctx.launch(["--dir", dataDir, "--ui", "native"], display);
      await waitFor("first daemon Chord client", () => daemonHasChordClient(first, chord), desktop);
      await stopDaemon(ctx, dataDir, first);
      match((await ctx.cli(["status", "--dir", dataDir], 1, ribod)).stderr, /not running/);
      desktop.assertRunning();
      const second = await ctx.daemon(dataDir);
      const status = JSON.parse((await ctx.cli(["status", "--dir", dataDir], 0, ribod)).stdout);
      equal(status.kind, "running");
      equal(status.pid, second.pid);
      await desktop.signalAndExpectExit("SIGTERM");
      const relaunched = await ctx.launch(["--dir", dataDir, "--ui", "native"], display);
      await waitFor("relaunched desktop Chord client on replacement daemon", () =>
        daemonHasChordClient(second, chord), relaunched);
      await relaunched.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, second);
    });

    await run("a running desktop WebView connects when ribod becomes available", async ctx => {
      const display = await ctx.compositor();
      // Hide the sibling ribod so the desktop waits for the daemon this case starts.
      const bin = join(ctx.dir, "ribo");
      copyFileSync(ribo, bin);
      const desktop = ctx.start([bin, "--no-update-check", "--dir", defaultDir(ctx.env), "--ui", "webview", "--shm"], display);
      await waitFor("desktop control socket while the daemon is offline", () => isSocket(desktopSocket(display)), desktop);
      const { dataDir, server } = await localWebDaemon(ctx);
      await pageTitle(desktop, "ribo-local-visit-1");
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    });

    await run("WebKit reload recovers on the replacement daemon in the same desktop process", async ctx => {
      const first = await localWebDaemon(ctx);
      const display = await ctx.compositor();
      const desktop = await ctx.launch(["--dir", first.dataDir, "--ui", "webview", "--shm"], display);
      await pageTitle(desktop, "ribo-local-visit-1");
      await stopDaemon(ctx, first.dataDir, first.server);
      match((await ctx.cli(["status", "--dir", first.dataDir], 1, ribod)).stderr, /not running/);
      const second = await localWebDaemon(ctx, "ribo-restarted");
      await ctx.command(["wtype", "-M", "ctrl", "-s", "150", "-k", "r", "-m", "ctrl"], display);
      await pageTitle(desktop, "ribo-restarted-visit-1");
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, second.dataDir, second.server);
    });

    await run("local WebKit storage survives a desktop restart in its isolated XDG profile", async ctx => {
      const { dataDir, server } = await localWebDaemon(ctx);
      const display = await ctx.compositor();
      const args = ["--dir", dataDir, "--ui", "webview", "--shm"];
      const first = await ctx.launch(args, display);
      await pageTitle(first, "ribo-local-visit-1");
      await first.signalAndExpectExit("SIGTERM");
      const second = await ctx.launch(args, display);
      await pageTitle(second, "ribo-local-visit-2");
      await second.signalAndExpectExit("SIGINT");
      ok(!existsSync(desktopSocket(display)));
      await stopDaemon(ctx, dataDir, server);
    });

    await run("native zoom starts at the saved value after a desktop restart", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const display = await ctx.compositor();
      const prefs = join(dataDir, "ribo-ui-prefs.json");
      writeFileSync(prefs, '{"ui_mode":"native","text_scale":"default"}');
      const zoom = async (desktop: Running, key: string, expected: string) => {
        await ctx.command(["wtype", "-M", "ctrl", "-s", "150", "-k", key, "-m", "ctrl"], display);
        await waitFor(`native zoom to write ${expected} in the Pi profile`, () =>
          JSON.parse(readFileSync(prefs, "utf8")).text_scale === expected, desktop);
      };
      const chord = join(dataDir, "chord.sock");
      const first = await ctx.launch(["--dir", dataDir], display);
      await waitFor("native connection selected by stored UI mode", () => daemonHasChordClient(server, chord), first);
      await zoom(first, "equal", "large");
      await first.signalAndExpectExit("SIGTERM");
      const second = await ctx.launch(["--dir", dataDir], display);
      await waitFor("native connection selected again", () => daemonHasChordClient(server, chord), second);
      await zoom(second, "minus", "default");
      equal(JSON.parse(readFileSync(prefs, "utf8")).ui_mode, "native");
      await second.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    });

    await run("live WebKit hello and ready precede resized values without a new ready", async ctx => {
      await withBridge(ctx, async ({ desktop, display, expect, events }) => {
        const ready = await expect("the real fixture to answer the handshake", e => e.message.kind === "ready");
        const hello = await expect("the hello whose values were acknowledged", e =>
          e.doc === ready.doc && e.message.kind === "host:hello" && e.message.sequence === ready.message.sequence);
        const pageHello = await expect("the page's initial greeting", e =>
          e.doc === ready.doc && e.message.kind === "hello");
        equal(hello.message.version, 1);
        ok(pageHello.order < hello.order && hello.order < ready.order);
        ok(hello.message.capabilities?.includes("route"));
        const before = hello.message.values!.titlebarArea.width;
        await resize(ctx, display, desktop, 960, 600);
        const values = await expect("the page to receive and apply resized safe areas", e =>
          e.doc === ready.doc && e.message.kind === "host:values" &&
          e.message.sequence! > ready.message.sequence! && e.message.values!.titlebarArea.width < before);
        ok(values.barWidth > 0 && values.barWidth < hello.barWidth, JSON.stringify({ hello, values }));
        await forward(ctx, deepLink("/stand-in.html?after-resize=1"));
        await expect("the same document to report its next route", e =>
          e.doc === ready.doc && e.message.kind === "route" && e.message.key === "/stand-in.html?after-resize=1");
        equal(events.filter(e => e.doc === ready.doc && e.message.kind === "ready").length, 1);
      });
    });

    await run("WebKit opens an encoded route with its modal query intact in the existing document", async ctx => {
      await withBridge(ctx, async ({ expect }) => {
        const ready = await expect("original document", e => e.message.kind === "ready");
        const route = "/w/my%20ws?%74ab=2&x=%2F&modal=pi.chrome.me";
        await forward(ctx, deepLink(route));
        const move = await expect("host navigate preserving the complete encoded address", e =>
          e.message.kind === "host:navigate" && e.message.key === route);
        const report = await expect("upstream stand-in reporting the new complete address", e =>
          e.message.kind === "route" && e.message.key === route);
        equal(move.message.entry, "push");
        equal(report.message.entry, "push");
        equal(report.href, route);
        equal(report.doc, ready.doc);
        equal(move.length, ready.length + 1);
      });
    });

    await run("invalid deep links leave the current WebKit document and its history intact", async ctx => {
      await withBridge(ctx, async ({ expect, events }) => {
        const ready = await expect("original document", e => e.message.kind === "ready");
        for (const url of [
          `${appId}://close/default/w/wrong-host`,
          `${appId}://open:80/default/w/wrong-port`,
          deepLink("/w/%2E%2e/other"),
          deepLink("/w/a%2Fb"),
          deepLink("/%5Fp4/private"),
        ]) {
          await forward(ctx, url);
        }
        const route = "/stand-in.html?after-invalid=1";
        await forward(ctx, deepLink(route));
        const report = await expect("valid sentinel route after the rejected requests", e =>
          e.message.kind === "route" && e.message.key === route);
        equal(report.doc, ready.doc);
        const move = await expect("the sentinel is the only host navigation", e =>
          e.message.kind === "host:navigate" && e.message.key === route);
        equal(move.length, ready.length + 1);
        deepStrictEqual(events.filter(e => e.message.kind === "host:navigate").map(e => e.message.key), [route]);
      });
    });

    await run("WebKit Back replaces the current route without adding a history entry [#2955]", async ctx => {
      await withBridge(ctx, async ({ display, expect }) => {
        const initial = await expect("initial route", e => e.message.kind === "route");
        const route = "/stand-in.html?tab=next";
        await forward(ctx, deepLink(route));
        await expect("pushed route", e => e.message.kind === "route" && e.message.key === route);
        await ctx.command(["wtype", "-M", "alt", "-s", "150", "-k", "Left", "-m", "alt"], display);
        const back = await expect("host Back to replace the page address", e =>
          e.message.kind === "host:navigate" && e.message.entry === "replace" && e.message.key === initial.href);
        equal(back.doc, initial.doc);
        equal(back.href, initial.href);
        equal(back.length, initial.length + 1);
        await expect("the page to report the replacement from the same document", e =>
          e.doc === initial.doc && e.order > initial.order && e.message.kind === "route" &&
          e.message.entry === "replace" && e.message.key === initial.href);
      });
    });

    await run("replacement WebKit document greets and receives later navigation on the same desktop", async ctx => {
      await withBridge(ctx, async ({ expect }) => {
        const first = await expect("original document ready", e => e.message.kind === "ready");
        await forward(ctx, deepLink("/stand-in.html?replace-document"));
        const next = await expect("replacement document ready", e =>
          e.doc !== first.doc && e.href === "/stand-in.html?second-document" && e.message.kind === "ready");
        const route = "/stand-in.html?after-replacement=1";
        await forward(ctx, deepLink(route));
        const later = await expect("replacement document reports a later host navigation", e =>
          e.doc === next.doc && e.message.kind === "route" && e.message.key === route);
        equal(later.href, route);
      });
    });

    await run("active WebKit and native Chord desktops shut down cleanly on SIGTERM", async ctx => {
      await withBridge(ctx, async ({ desktop, display, server, expect }) => {
        const dataDir = defaultDir(ctx.env);
        const native = await ctx.launch(["--dev", "--dir", dataDir, "--ui", "native"], display);
        await waitFor("native holds while WebKit is live", () =>
          daemonHasChordClient(server, join(dataDir, "chord.sock")), native);
        const route = "/stand-in.html?before-term=1";
        await forward(ctx, deepLink(route));
        await expect("WebKit still navigating while native Chord is connected", e =>
          e.message.kind === "route" && e.message.key === route);
        await desktop.signalAndExpectExit("SIGTERM");
        await native.signalAndExpectExit("SIGTERM");
        ok(!existsSync(desktopSocket(display)));
        ok(!existsSync(desktopSocket(display, `${appId}.dev`)));
      });
    });

    await run("live local WebKit shuts down on SIGINT while ribod remains available", async ctx => {
      const { dataDir, server } = await localWebDaemon(ctx);
      const display = await ctx.compositor();
      const desktop = await ctx.launch(["--dir", dataDir, "--ui", "webview", "--shm"], display);
      await pageTitle(desktop, "ribo-local-visit-1");
      await desktop.signalAndExpectExit("SIGINT");
      ok(!existsSync(desktopSocket(display)));
      const status = JSON.parse((await ctx.cli(["status", "--dir", dataDir], 0, ribod)).stdout);
      equal(status.pid, server.pid);
      await stopDaemon(ctx, dataDir, server);
    });

    await run("native Vulkan submits frames across two live Cage output sizes with Chord connected", async ctx => {
      await withNativeWorkspace(ctx, "/at/w/home?app=pi.coding.app", async ({ desktop, server, dataDir, display }) => {
        for (const [w, h] of [[960, 600], [1360, 800]]) {
          await resize(ctx, display, desktop, w, h);
          const frame = await screenshot(ctx, display, `workspace-${w}`);
          deepStrictEqual([frame.readUInt32BE(16), frame.readUInt32BE(20)], [w, h]);
        }
        ok(daemonHasChordClient(server, join(dataDir, "chord.sock")));
      });
    });

    await run("live Vulkan draws distinct dark and light frames with no usable Chord endpoint", async ctx => {
      await ctx.daemon(defaultDir(ctx.env));
      const display = await ctx.compositor();
      const frames: Buffer[] = [];
      for (const theme of ["dark", "light"]) {
        const desktop = await ctx.launch(["--native-chord", join(ctx.dir, "unavailable.sock"), "--theme", theme], display);
        await resize(ctx, display, desktop, 960, 600);
        frames.push(await screenshot(ctx, display, theme));
        await desktop.signalAndExpectExit("SIGTERM");
        await ctx.command(["wlr-randr", "--output", "HEADLESS-1", "--custom-mode", "1280x720"], display);
      }
      notDeepStrictEqual(frames[0], frames[1]);
    });

    await run("offscreen Vulkan draws a live Chord workspace differently from the stopped cover", async ctx => {
      const dataDir = defaultDir(ctx.env);
      await ctx.daemon(dataDir);
      const active = join(ctx.dir, "active.png");
      const cover = join(ctx.dir, "cover.png");
      await ctx.cli(["--headless-render", active, "--native-chord", join(dataDir, "chord.sock"), "--frames", "12"]);
      await ctx.cli(["--headless-render", cover, "--headless-state", "cover", "--frames", "12"]);
      const frames = [png(active), png(cover)];
      for (const frame of frames) {
        deepStrictEqual([frame.readUInt32BE(16), frame.readUInt32BE(20)], [1100, 720]);
      }
      notDeepStrictEqual(frames[0], frames[1]);
    });

    type SafeAreas = {
      insets: Record<"top" | "right" | "bottom" | "left", number>;
      titlebarArea: { x: number; y: number; width: number; height: number };
      titlebarAreaInsetRight?: number;
      regions: { id: string; x: number; y: number; width: number; height: number }[];
    };
    type LiveEvent = {
      document: string;
      order: number;
      href: string;
      history: number;
      viewport: number;
      css: Record<string, string>;
      barWidth: number;
      message: {
        kind: string;
        version?: number;
        sequence?: number;
        key?: string;
        entry?: string;
        title?: string;
        control?: { x: number; y: number; width: number; height: number } | null;
        values?: SafeAreas;
      };
    };

    // Serve the same bridge fixture through ribod's normal local WebView endpoint.
    // The separate beacon only observes the page's messages and rendered CSS.
    async function withLivePage(ctx: DesktopCase, check: (page: {
      desktop: Running;
      display: NodeJS.ProcessEnv;
      events: LiveEvent[];
      ready: LiveEvent;
      expect: (label: string, predicate: (event: LiveEvent) => boolean) => Promise<LiveEvent>;
      key: (key: string, ...mods: string[]) => Promise<void>;
      move: (route: string) => Promise<LiveEvent>;
    }) => Promise<void>, script = "", title = "Desktop parity fixture", options: {
      holdReady?: boolean;
      exitsOnItsOwn?: boolean;
    } = {}) {
      const { dataDir, server } = await localWebDaemon(ctx);
      const webDir = join(ctx.dir, "web");
      const events: LiveEvent[] = [];
      const beacon = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request) {
          const payload = new URL(request.url).searchParams.get("event");
          if (payload) events.push(JSON.parse(payload));
          return new Response(null, { status: 204 });
        },
      });
      try {
        const html = readFileSync(join(repo, "fixtures/host-bridge/stand-in.html"), "utf8");
        const instrument = html.replace("<script", '<script src="/observe.js"></script><script')
          .replace(/<title>.*?<\/title>/, () => `<title>${title}</title>`);
        ok(instrument !== html && instrument.includes('/observe.js'));
        writeFileSync(join(webDir, "index.html"), instrument);
        const bridge = readFileSync(join(webDir, "stand-in.js"), "utf8");
        const observed = bridge.replace("const send = (message) => channel.postMessage(message);",
          'const send = (message) => { observe(message); channel.postMessage(message); };');
        ok(observed !== bridge);
        // The slow-cover and crash fixtures observe Ready locally and can withhold it from Ribo.
        writeFileSync(join(webDir, "stand-in.js"), options.holdReady
          ? observed.replace("channel.postMessage(message); };", "if (!holdReady(message)) channel.postMessage(message); };")
          : observed);
        writeFileSync(join(webDir, "observe.js"), `
const documentId = crypto.randomUUID();
let order = 0;
let reports = Promise.resolve();
const properties = ["safe-area-inset-top", "safe-area-inset-right", "safe-area-inset-bottom",
  "safe-area-inset-left", "titlebar-area-x", "titlebar-area-y", "titlebar-area-width", "titlebar-area-height"];
function observe(message) {
  const event = {
    document: documentId, order: ++order, href: location.pathname + location.search,
    viewport: innerWidth, message,
    css: Object.fromEntries(properties.map(name =>
      [name, document.documentElement.style.getPropertyValue("--" + name)])),
    barWidth: document.querySelector(".bar")?.getBoundingClientRect().width ?? 0,
  };
  const url = new URL(${JSON.stringify(beacon.url.href)});
  // currententrychange can fire before WebKit updates history.length.
  queueMicrotask(() => {
    url.searchParams.set("event", JSON.stringify({ ...event, history: history.length }));
    reports = reports.then(() => fetch(url, { mode: "no-cors" })).catch(() => {});
  });
}
addEventListener("pi-host", ({ detail }) => {
  // Sample after every listener has applied the values or changed the address.
  queueMicrotask(() => observe({ ...detail, kind: "host:" + detail.kind }));
});
${script}
`);
        const display = await ctx.compositor();
        const desktop = await ctx.launch(["--dir", dataDir, "--ui", "webview", "--shm"], display);
        async function expect(label: string, predicate: (event: LiveEvent) => boolean) {
          await waitFor(label, () => events.some(predicate), desktop).catch(error => {
            throw new Error(`${error.message}\nPage events: ${JSON.stringify(events.slice(-8))}`);
          });
          return events.find(predicate)!;
        }
        const ready = await expect("local WebView ready", e => e.message.kind === "ready");
        const key = (key: string, ...mods: string[]) => press(ctx, display, key, ...mods);
        async function move(route: string) {
          const after = Math.max(...events.map(e => e.order));
          await forward(ctx, deepLink(route));
          const forThisMove = (e: LiveEvent) =>
            e.document === ready.document && e.order > after && e.message.key === route;
          // WPE can post Route synchronously inside the host's navigate listener.
          // Wait for both observations before callers inspect the message log.
          const [arrival] = await Promise.all([
            expect(`page report for ${route}`, e => forThisMove(e) && e.message.kind === "route"),
            expect(`host navigation for ${route}`, e => forThisMove(e) && e.message.kind === "host:navigate"),
          ]);
          return arrival;
        }
        await check({ desktop, display, events, ready, expect, key, move });
        if (options.exitsOnItsOwn) {
          await desktop.expectExit(0);
          await server.expectExit(0);
          noDaemonSockets(dataDir);
        } else {
          await desktop.signalAndExpectExit("SIGTERM");
          await stopDaemon(ctx, dataDir, server);
        }
      } finally {
        beacon.stop(true);
      }
    }

    async function press(ctx: DesktopCase, display: NodeJS.ProcessEnv, key: string, ...mods: string[]) {
      await ctx.command(["wtype", ...mods.flatMap(mod => ["-M", mod]), "-s", "150", "-k", key,
        ...mods.reverse().flatMap(mod => ["-m", mod])], display);
    }

    function checkSafeAreaCSS(event: LiveEvent) {
      const { insets, titlebarArea: area, titlebarAreaInsetRight: right } = event.message.values!;
      const width = right === undefined ? `${area.width}px` : `calc(100vw - ${area.x}px - ${right}px)`;
      deepStrictEqual(event.css, {
        "safe-area-inset-top": `${insets.top}px`,
        "safe-area-inset-right": `${insets.right}px`,
        "safe-area-inset-bottom": `${insets.bottom}px`,
        "safe-area-inset-left": `${insets.left}px`,
        "titlebar-area-x": `${area.x}px`,
        "titlebar-area-y": `${area.y}px`,
        "titlebar-area-width": width,
        "titlebar-area-height": `${area.height}px`,
      });
    }

    const browserBack = `
addEventListener("keydown", e => {
  if (e.key === "j") history.back();
});
`;

    await run("WebKit pushes one host route and reports the browser's Back in the same document [#2948]", async ctx => {
      await withLivePage(ctx, async ({ ready, events, move, key, expect }) => {
        await forward(ctx, deepLink("//invalid-route"));
        const pushed = await move("/?tab=1");
        equal(pushed.history, ready.history + 1);
        equal(pushed.message.entry, "push");
        await key("j");
        const back = await expect("browser traversal to the original route", e =>
          e.document === ready.document && e.order > pushed.order && e.message.kind === "route" && e.href === ready.href);
        equal(back.message.entry, "replace");
        equal(back.history, pushed.history);
        deepStrictEqual(events.filter(e => e.message.kind === "route" && e.order >= pushed.order)
          .sort((a, b) => a.order - b.order).map(e => [e.href, e.message.entry]),
          [["/?tab=1", "push"], [ready.href, "replace"]]);
      }, browserBack);
    });

    await run("WebKit acknowledges a deep link to its current route without adding history [#2951]", async ctx => {
      await withLivePage(ctx, async ({ ready, move }) => {
        const repeat = await move(ready.href);
        equal(repeat.message.entry, "replace");
        equal(repeat.history, ready.history);
      });
    });

    await run("WebKit rejects a route over the encoded length limit and normalizes an empty query [#2952]", async ctx => {
      await withLivePage(ctx, async ({ ready, move, expect, events }) => {
        const long = `${ready.href}?q=${"é".repeat(350)}`;
        await forward(ctx, deepLink(long));
        await forward(ctx, deepLink(`${ready.href}?`));
        const request = await expect("the host forwards the canonical route for an empty query", e =>
          e.message.kind === "host:navigate" && e.message.key === ready.href);
        const same = await expect("the live bridge reports the unchanged route", e =>
          e.order === request.order - 1 && e.message.kind === "route" && e.message.key === ready.href);
        equal(same.message.entry, "replace");
        const sentinel = await move("/?sentinel=1");
        equal(same.history, ready.history);
        equal(sentinel.history, ready.history + 1);
        ok(!events.some(e => e.message.kind === "host:navigate" && e.message.key?.startsWith("/?q=")));
      });
    });

    await run("WebKit reports a 256-code-point title including its final supplementary character [#2950]", async ctx => {
      const title = "x".repeat(255) + "🙂";
      await withLivePage(ctx, async ({ desktop, expect }) => {
        const route = await expect("initial route with page title", e => e.message.kind === "route");
        equal(route.message.title, title);
        await pageTitle(desktop, title);
      }, "", title);
    });

    await run("WebKit Forward follows native Back in place without appending a browser entry", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect }) => {
        const pushed = await move("/?tab=logs");
        await key("Left", "alt");
        const back = await expect("native Back", e => e.order > pushed.order &&
          e.message.kind === "route" && e.href === ready.href);
        await key("Right", "alt");
        const next = await expect("native Forward", e => e.order > back.order &&
          e.message.kind === "route" && e.href === pushed.href);
        equal(next.history, ready.history + 1);
        equal(next.message.entry, "replace");
        equal(next.document, ready.document);
      });
    });

    await run("WebKit Home adds a step and native Back restores the route with its modal query", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect }) => {
        const modal = await move("/?tab=inspect&modal=pi.chrome.me");
        await key("h", "ctrl", "shift");
        const home = await expect("Home pushed the root", e => e.order > modal.order &&
          e.message.kind === "route" && e.href === "/");
        equal(home.message.entry, "push");
        equal(home.history, modal.history + 1);
        await key("bracketleft", "ctrl");
        const back = await expect("modal address restored verbatim", e => e.order > home.order &&
          e.message.kind === "route" && e.href === modal.href);
        equal(back.document, ready.document);
        equal(back.history, home.history);
        equal(back.message.entry, "replace");
      });
    });

    await run("a fresh WebKit push after native Back discards the old Forward destination", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect, events }) => {
        const removed = await move("/?tab=discarded");
        await key("Left", "alt");
        await expect("Back to branch point", e => e.order > removed.order && e.message.kind === "route" &&
          e.href === ready.href);
        const branch = await move("/?tab=retained");
        await key("Right", "alt");
        // A subsequent native Back is a positive synchronization point for Forward.
        await key("Left", "alt");
        const back = await expect("Back from the replacement branch", e => e.order > branch.order &&
          e.message.kind === "route" && e.href === ready.href);
        await key("Right", "alt");
        const next = await expect("Forward follows the new branch", e => e.order > back.order &&
          e.message.kind === "route" && e.href === branch.href);
        equal(next.history, branch.history);
        equal(events.filter(e => e.order > branch.order && e.message.kind === "host:navigate" &&
          e.message.key === removed.href).length, 0);
      });
    });

    await run("WebKit reports a page-owned replace without creating a new native Back stop", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect }) => {
        const pushed = await move("/?tab=old");
        await key("j");
        const replaced = await expect("page-owned replacement", e => e.order > pushed.order &&
          e.message.kind === "route" && e.href === "/?tab=new");
        equal(replaced.message.entry, "replace");
        equal(replaced.history, pushed.history);
        await key("Left", "alt");
        await expect("Back skips the old value of the replaced route", e => e.order > replaced.order &&
          e.message.kind === "route" && e.href === ready.href);
      }, `addEventListener("keydown", e => {
        if (e.key === "j") history.replaceState(null, "", "/?tab=new");
      });`);
    });

    await run("WebKit safe-area values are reflected by each CSS property after a live resize [#2960]", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect, ready }) => {
        const hello = await expect("host Hello", e => e.message.kind === "host:hello");
        checkSafeAreaCSS(hello);
        await resize(ctx, display, desktop, 1000, 640);
        const values = await expect("new geometry from the host", e => e.message.kind === "host:values" &&
          e.document === ready.document && e.message.values!.titlebarArea.width < hello.message.values!.titlebarArea.width);
        checkSafeAreaCSS(values);
        ok(values.barWidth < hello.barWidth);
      });
    });

    await run("WebKit titlebar CSS keeps its inset expression while the resolved width follows the viewport [#2961]", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect, ready }) => {
        const hello = await expect("host Hello", e => e.message.kind === "host:hello");
        const css = hello.css["titlebar-area-width"];
        match(css, /^calc\(100vw - [\d.]+px - [\d.]+px\)$/);
        await resize(ctx, display, desktop, 1024, 700);
        const values = await expect("the narrower WebKit viewport", e => e.document === ready.document &&
          e.message.kind === "host:values" && e.viewport === 1024);
        equal(values.css["titlebar-area-width"], css);
        equal(values.barWidth - hello.barWidth, values.viewport - hello.viewport);
      });
    });

    await run("WebKit applies successive narrower and wider titlebar geometry without loading another document", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect, ready, events }) => {
        const initial = await expect("initial safe areas", e => e.message.kind === "host:hello");
        let previous = initial;
        for (const [width, height] of [[850, 620], [1420, 850]]) {
          await resize(ctx, display, desktop, width, height);
          const values = await expect(`new safe areas at ${width}`, e => e.document === ready.document &&
            e.message.kind === "host:values" && e.message.sequence! > previous.message.sequence! && e.viewport === width);
          equal(values.message.values!.titlebarArea.width - previous.message.values!.titlebarArea.width,
            values.viewport - previous.viewport);
          checkSafeAreaCSS(values);
          previous = values;
        }
        deepStrictEqual([...new Set(events.map(e => e.document))], [ready.document]);
      });
    });

    await run("WebKit traverses two entries at the same address and ignores a state-only replace [#2954]", async ctx => {
      await withLivePage(ctx, async ({ ready, expect, key, events }) => {
        await key("j");
        const pushed = await expect("same-address push report", e => e.order > ready.order &&
          e.message.kind === "route" && e.message.entry === "push");
        equal(pushed.href, ready.href);
        equal(pushed.history, ready.history + 1);
        await key("k");
        const back = await expect("same-address Back report after the state-only replace", e =>
          e.order > pushed.order && e.message.kind === "route" && e.message.entry === "replace");
        equal(back.href, ready.href);
        equal(back.history, pushed.history);
        await key("l");
        const end = await expect("a later push separates the collected reports", e =>
          e.message.kind === "route" && e.href === "/?tab=end");
        deepStrictEqual(events.filter(e => e.order > pushed.order && e.order < end.order &&
          e.message.kind === "route").map(e => e.order), [back.order]);
      }, `addEventListener("keydown", e => {
        if (e.key === "j") {
          history.replaceState({ stateOnly: true }, "");
          history.pushState({ modal: true }, "", location.href);
        }
        if (e.key === "k") history.back();
        if (e.key === "l") history.pushState(null, "", "/?tab=end");
      });`);
    });

    await run("WebKit Reload replaces the document at the current address and keeps native Back", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect }) => {
        const route = await move("/?tab=reload");
        await key("r", "ctrl");
        const reopened = await expect("reloaded document at the same route", e =>
          e.document !== ready.document && e.message.kind === "ready" && e.href === route.href);
        equal(reopened.history, route.history);
        await key("Left", "alt");
        await expect("Back still works after the reload", e => e.document === reopened.document &&
          e.message.kind === "route" && e.href === ready.href && e.order > reopened.order);
      });
    });

    const exportText = "Desktop download parity ✓\n";
    function downloadScript(filename: string) {
      return `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        const link = document.createElement("a");
        link.href = "data:text/plain;charset=utf-8," + encodeURIComponent(${JSON.stringify(exportText)});
        link.download = ${JSON.stringify(filename)};
        document.body.append(link);
        link.click();
        link.remove();
      });`;
    }

    async function expectDownload(ctx: DesktopCase, desktop: Running, name: string) {
      const path = join(ctx.env.HOME!, "Downloads", name);
      await waitFor(`WebKit to save the full bytes of ${name}`, () => existsSync(path) &&
        readFileSync(path, "utf8") === exportText, desktop);
    }

    await run("a WebKit export saves the named file and the original page stays usable", async ctx => {
      await withLivePage(ctx, async ({ ready, desktop, key, move }) => {
        await key("j");
        await expectDownload(ctx, desktop, "pi-keys.json");
        const route = await move("/?after=export");
        equal(route.document, ready.document);
        equal(route.history, ready.history + 1);
      }, downloadScript("pi-keys.json"));
    });

    await run("repeat WebKit exports number colliding names before simple and compound extensions [#11740]", async ctx => {
      const downloads = join(ctx.env.HOME!, "Downloads");
      mkdirSync(downloads);
      for (const name of ["report.txt", "report 2.txt", "bundle.tar.gz"]) {
        writeFileSync(join(downloads, name), `original ${name}`);
      }
      const filename = `e.shiftKey ? "bundle.tar.gz" : "report.txt"`;
      const script = downloadScript("report.txt").replace('e.key !== "j"', 'e.key.toLowerCase() !== "j"')
        .replace('"report.txt"', filename);
      await withLivePage(ctx, async ({ desktop, key }) => {
        await key("j");
        await expectDownload(ctx, desktop, "report 3.txt");
        await key("j", "shift");
        await expectDownload(ctx, desktop, "bundle 2.tar.gz");
        for (const name of ["report.txt", "report 2.txt", "bundle.tar.gz"]) {
          equal(readFileSync(join(downloads, name), "utf8"), `original ${name}`);
        }
      }, script);
    });

    await run("a WebKit export honors the isolated XDG Downloads directory", async ctx => {
      const destination = join(ctx.env.HOME!, "Selected downloads");
      writeFileSync(join(ctx.env.XDG_CONFIG_HOME!, "user-dirs.dirs"), `XDG_DOWNLOAD_DIR="${destination}"\n`);
      await withLivePage(ctx, async ({ desktop, key }) => {
        await key("j");
        const path = join(destination, "export.txt");
        await waitFor("the completed export in the configured directory", () => existsSync(path) &&
          readFileSync(path, "utf8") === exportText, desktop);
        ok(!existsSync(join(ctx.env.HOME!, "Downloads", "export.txt")));
      }, downloadScript("export.txt"));
    });

    await run("a WebKit download announces its new toolbar region and preserves page geometry", async ctx => {
      await withLivePage(ctx, async ({ desktop, key, expect }) => {
        const hello = await expect("initial toolbar", e => e.message.kind === "host:hello");
        ok(!hello.message.values!.regions.some(region => region.id === "downloads"));
        await key("j");
        await expectDownload(ctx, desktop, "visible.txt");
        const values = await expect("downloads to reserve toolbar space", e => e.message.kind === "host:values" &&
          e.message.values!.regions.some(region => region.id === "downloads"));
        const region = values.message.values!.regions.find(region => region.id === "downloads")!;
        const area = values.message.values!.titlebarArea;
        ok(region.width > 0 && region.height > 0 && area.x + area.width <= region.x);
        equal(values.viewport, hello.viewport);
        checkSafeAreaCSS(values);
      }, downloadScript("visible.txt"));
    });

    const homeWorkspace = "/at/w/home?app=pi.coding.app";

    async function nativePrefs(ctx: DesktopCase, seed: Record<string, number | string>, check: (session: {
      desktop: Running;
      display: NodeJS.ProcessEnv;
      read: () => { ui_mode: string; sidebar_width_pt: number; text_scale: string; theme: string };
      key: (key: string, ...mods: string[]) => Promise<void>;
    }) => Promise<void>) {
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const path = join(dataDir, "ribo-ui-prefs.json");
      writeFileSync(path, JSON.stringify({ ui_mode: "native", ...seed }));
      const display = await ctx.compositor();
      const desktop = await ctx.launch(["--dir", dataDir, "--url", deepLink(homeWorkspace)], display);
      await waitFor("active native workspace client", () => daemonHasChordClient(server, join(dataDir, "chord.sock")), desktop);
      await check({
        desktop, display,
        read: () => JSON.parse(readFileSync(path, "utf8")),
        key: (key, ...mods) => press(ctx, display, key, ...mods),
      });
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    }

    await run("native sidebar width steps from its saved size and persists the result", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 272 }, async ({ key, desktop, read }) => {
        await key("Right", "alt", "shift");
        await waitFor("sidebar width to grow by one step", () => read().sidebar_width_pt === 288, desktop);
        await key("Left", "alt", "shift");
        await waitFor("sidebar width to shrink by one step", () => read().sidebar_width_pt === 272, desktop);
        equal(read().ui_mode, "native");
      });
    });

    await run("native sidebar resizing clamps at its lower bound", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 185 }, async ({ key, desktop, read }) => {
        await key("Left", "alt", "shift");
        await waitFor("sidebar minimum", () => read().sidebar_width_pt === 180, desktop);
        await key("Left", "alt", "shift");
        await key("Right", "alt", "shift");
        await waitFor("one step up from the minimum", () => read().sidebar_width_pt === 196, desktop);
      });
    });

    await run("native sidebar resizing clamps at its upper bound", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 415 }, async ({ key, desktop, read }) => {
        await key("Right", "alt", "shift");
        await waitFor("sidebar maximum", () => read().sidebar_width_pt === 420, desktop);
        await key("Right", "alt", "shift");
        await key("Left", "alt", "shift");
        await waitFor("one step down from the maximum", () => read().sidebar_width_pt === 404, desktop);
      });
    });

    await run("native rail collapse frees the main area and expansion restores the sidebar [#1127]", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 272 }, async ({ key, desktop, display, read }) => {
        await key("Right", "alt", "shift");
        await waitFor("the expanded rail to accept keyboard resize", () => read().sidebar_width_pt === 288, desktop);
        const splitAt = (row: Buffer, x: number) =>
          !pixel(row, x - 2).equals(pixel(row, x + 2)) &&
          !pixel(row, x).equals(pixel(row, x + 2));
        const rail = (label: string, width: number) => waitForRow(ctx, desktop, display, label,
          0, 252, 340, row => splitAt(row, width));
        const expanded = await rail("expanded workspace sidebar", 288);
        await key("b", "ctrl");
        const collapsed = await rail("collapsed workspace sidebar", 48);
        notDeepStrictEqual(collapsed, expanded);
        await key("Left", "alt", "shift");
        equal(read().sidebar_width_pt, 288);
        await key("b", "ctrl");
        deepStrictEqual(await rail("restored workspace sidebar", 288), expanded);
        await key("Left", "alt", "shift");
        await waitFor("the restored sidebar to resize", () => read().sidebar_width_pt === 272, desktop);
      });
    });

    await run("native zoom reset restores the default and keeps the stored theme and rail width", async ctx => {
      await nativePrefs(ctx, { text_scale: "large", theme: "light", sidebar_width_pt: 304 },
        async ({ key, desktop, read }) => {
          await key("0", "ctrl");
          await waitFor("saved default text scale", () => read().text_scale === "default", desktop);
          equal(read().sidebar_width_pt, 304);
          equal(read().theme, "light");
          equal(read().ui_mode, "native");
        });
    });

    await run("native desktop loads the saved light and dark themes into its live Vulkan workspace", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const display = await ctx.compositor();
      const path = join(dataDir, "ribo-ui-prefs.json");
      const frames: Buffer[] = [];
      for (const theme of ["light", "dark"]) {
        writeFileSync(path, JSON.stringify({ ui_mode: "native", theme, text_scale: "large" }));
        const desktop = await ctx.launch(["--dir", dataDir, "--url", deepLink(homeWorkspace)], display);
        await waitFor("native workspace after loading the theme", () =>
          daemonHasChordClient(server, join(dataDir, "chord.sock")), desktop);
        await resize(ctx, display, desktop, 1000, 640);
        frames.push(await screenshot(ctx, display, `stored-${theme}`));
        await desktop.signalAndExpectExit("SIGTERM");
        await ctx.command(["wlr-randr", "--output", "HEADLESS-1", "--custom-mode", "1280x720"], display);
      }
      notDeepStrictEqual(frames[0], frames[1]);
      await stopDaemon(ctx, dataDir, server);
    });

    await run("--webview overrides the saved native mode for one desktop launch", async ctx => {
      const { dataDir, server } = await localWebDaemon(ctx);
      const prefs = join(dataDir, "ribo-ui-prefs.json");
      writeFileSync(prefs, '{"ui_mode":"native"}');
      const display = await ctx.compositor();
      const web = await ctx.launch(["--dir", dataDir, "--webview", "--shm"], display);
      await pageTitle(web, "ribo-local-visit-1");
      await web.signalAndExpectExit("SIGTERM");
      equal(JSON.parse(readFileSync(prefs, "utf8")).ui_mode, "native");
      const native = await ctx.launch(["--dir", dataDir], display);
      await waitFor("stored native mode on the next launch", () =>
        daemonHasChordClient(server, join(dataDir, "chord.sock")), native);
      await native.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    });

    await run("--ui native overrides a saved WebView mode and negotiates a real Chord connection", async ctx => {
      const { dataDir, server } = await localWebDaemon(ctx);
      const prefs = join(dataDir, "ribo-ui-prefs.json");
      writeFileSync(prefs, '{"ui_mode":"webview"}');
      const display = await ctx.compositor();
      const native = await ctx.launch(["--dir", dataDir, "--ui", "native"], display);
      await waitFor("real daemon Chord client instead of WebKit", () =>
        daemonHasChordClient(server, join(dataDir, "chord.sock")), native);
      await native.signalAndExpectExit("SIGTERM");
      equal(JSON.parse(readFileSync(prefs, "utf8")).ui_mode, "webview");
      await stopDaemon(ctx, dataDir, server);
    });

    await run("development deep links target the dev desktop independently of the public instance", async ctx => {
      const display = await ctx.compositor();
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const publicRelay = join(ctx.dir, "pub.sock");
      const devRelay = join(ctx.dir, "dev.sock");
      const socket = join(dataDir, "chord.sock");
      await withChordRelay(publicRelay, socket, async publicTrace => {
        await withChordRelay(devRelay, socket, async devTrace => {
          const publicDesktop = await ctx.launch(["--dir", dataDir, "--native-chord", publicRelay], display);
          const devDesktop = await ctx.launch(["--dev", "--dir", dataDir, "--native-chord", devRelay], display);
          for (const [desktop, trace] of [[publicDesktop, publicTrace], [devDesktop, devTrace]] as const) {
            await waitFor("each desktop to finish the Wire handshake", () =>
              observedFrame(trace.get("daemon")!, 2, [5]), desktop);
          }
          const route = "/at/w/only-dev?app=pi.coding.app";
          await ctx.cli(["--dev", "--url", `${appId}.dev://open/default${route}`]);
          await waitFor("only the dev desktop forwards the dev workspace lookup", () =>
            observedFrame(devTrace.get("desktop")!, 2, [1], "only-dev"), devDesktop);
          const publicRoute = "/at/w/only-public?app=pi.coding.app";
          await forward(ctx, deepLink(publicRoute));
          await waitFor("public desktop still forwards its own links", () =>
            observedFrame(publicTrace.get("desktop")!, 2, [1], "only-public"), publicDesktop);
          ok(!observedFrame(publicTrace.get("desktop")!, 2, [1], "only-dev"));
          ok(!observedFrame(devTrace.get("desktop")!, 2, [1], "only-public"));
          await devDesktop.signalAndExpectExit("SIGTERM");
          ok(isSocket(desktopSocket(display)));
          await publicDesktop.signalAndExpectExit("SIGTERM");
        });
      });
      await stopDaemon(ctx, dataDir, server);
    });

    await run("native desktop opens and closes a second Wayland toplevel without losing the first", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, server, dataDir, display }) => {
        const toplevels = () => [...desktop.stderr.matchAll(/get_toplevel\(new id xdg_toplevel[#@](\d+)\)/g)]
          .map(match => match[1]);
        equal(toplevels().length, 1);
        await press(ctx, display, "n", "ctrl");
        await waitFor("the new Wayland toplevel to configure", () => {
          const id = toplevels()[1];
          return id !== undefined && new RegExp(`xdg_toplevel[#@]${id}\\.configure\\(`).test(desktop.stderr);
        }, desktop);
        const [first, second] = toplevels();
        await press(ctx, display, "w", "ctrl");
        await waitFor("the focused toplevel to close", () =>
          new RegExp(`xdg_toplevel[#@]${second}\\.destroy\\(`).test(desktop.stderr), desktop);
        ok(!new RegExp(`xdg_toplevel[#@]${first}\\.destroy\\(`).test(desktop.stderr));
        await resize(ctx, display, desktop, 1040, 660);
        ok(daemonHasChordClient(server, join(dataDir, "chord.sock")));
      });
    });

    await run("a live native desktop remains usable when a second ribod start is rejected", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, server, dataDir, display, sent, received }) => {
        const second = ctx.start([ribod, "start", "--dir", dataDir, "--home", ctx.env.HOME!, "--port", "0"], ctx.env);
        await second.expectExit(1);
        match(second.stderr, /DaemonError\.AddressInUse \{ target: .*\/server\.sock \}/);
        const status = JSON.parse((await ctx.cli(["status", "--dir", dataDir], 0, ribod)).stdout);
        equal(status.pid, server.pid);
        await forward(ctx, deepLink("/at/w/duplicate-start-probe?app=pi.coding.app"));
        await waitFor("the original daemon answers a new desktop request", () =>
          observedFrame(sent, 2, [1], "duplicate-start-probe") &&
          observedFrame(received, 2, [], '{"kind":"denied"}'), desktop);
        await resize(ctx, display, desktop, 1040, 660);
      });
    });

    await run("native desktop renders after abrupt ribod loss and releases its control socket on exit", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, server, display, active, received }) => {
        await waitFor("the initial workspace before daemon loss", () =>
          observedFrame(received, 2, [], '"kind":"ready","placement":"workspace"'), desktop);
        ok(server.proc.kill("SIGKILL"));
        await within(server.exited, exitMs, "ribod SIGKILL");
        equal(server.proc.signalCode, "SIGKILL");
        await waitFor("the Chord transport to close after daemon loss", () => active.size === 0, desktop);
        await resize(ctx, display, desktop, 1024, 680);
        const fallback = await screenshot(ctx, display, "after-daemon-loss");
        deepStrictEqual([fallback.readUInt32BE(16), fallback.readUInt32BE(20)], [1024, 680]);
        await desktop.signalAndExpectExit("SIGTERM");
        ok(!existsSync(desktopSocket(display)));
      });
    });

    await run("native desktop can reopen its workspace after ribod recovers stale registrations", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const chord = join(dataDir, "chord.sock");
      const display = await ctx.compositor();
      const server = await ctx.daemon(dataDir);
      const args = ["--dir", dataDir, "--ui", "native", "--url", deepLink(homeWorkspace)];
      const desktop = await ctx.launch(args, display);
      await waitFor("first daemon to accept the native desktop", () => daemonHasChordClient(server, chord), desktop);
      ok(server.proc.kill("SIGKILL"));
      await within(server.exited, exitMs, "abrupt daemon shutdown");
      equal(server.proc.signalCode, "SIGKILL");
      ok(isSocket(chord), "expected stale Chord registration after SIGKILL");
      await desktop.signalAndExpectExit("SIGTERM");
      const replacement = await ctx.daemon(dataDir);
      const reopened = await ctx.launch(args, display);
      await waitFor("replacement daemon to accept the relaunched desktop", () =>
        daemonHasChordClient(replacement, chord), reopened);
      await reopened.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, replacement);
    });

    await run("an unavailable file chooser cancels WebKit upload selection and leaves the page usable", async ctx => {
      await withLivePage(ctx, async ({ ready, key, expect, move }) => {
        await key("j");
        const cancelled = await expect("the real file input to resume with no selected files", e =>
          e.message.kind === "upload-cancelled");
        equal(cancelled.message.key, "0");
        equal(cancelled.document, ready.document);
        equal((await move("/?after=chooser")).document, ready.document);
      }, `addEventListener("DOMContentLoaded", () => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        document.body.append(input);
        input.addEventListener("cancel", () => observe({ kind: "upload-cancelled", key: String(input.files.length) }));
        addEventListener("keydown", e => { if (e.key === "j") input.click(); });
      });`);
    });

    await run("public deep links preserve escaped query bytes while rejecting unsafe path segments [#11800]", async ctx => {
      await withLivePage(ctx, async ({ ready, events, move }) => {
        const bad = ["/w/a%2F%CC%81b", "/w/%00", "/w/.%2e/other", "/_pi%2Droam/internal", "/w/a%E2%82/b"];
        for (const route of bad) await forward(ctx, deepLink(route));
        const encoded = "/w/%C3%A9?a=%2F%5C%00%FF";
        const delivered = await move(encoded);
        equal(delivered.href, encoded);
        equal(delivered.history, ready.history + 1);
        deepStrictEqual(events.filter(e => e.message.kind === "host:navigate").map(e => e.message.key), [encoded]);
      });
    });

    // Scan a rendered row from Cage with grim's lossless RGB output.
    async function waitForRow(ctx: DesktopCase, desktop: Running, display: NodeJS.ProcessEnv,
      label: string, x: number, y: number, width: number, check: (row: Buffer) => boolean) {
      const path = join(ctx.dir, "row.ppm");
      const header = Buffer.from(`P6\n${width} 1\n255\n`);
      const deadline = performance.now() + startupMs;
      do {
        desktop.assertRunning();
        await ctx.command(["grim", "-t", "ppm", "-g", `${x},${y} ${width}x1`, path], display);
        const frame = readFileSync(path);
        deepStrictEqual(frame.subarray(0, header.length), header);
        const row = frame.subarray(header.length);
        equal(row.length, width * 3);
        if (check(row)) return row;
      } while (performance.now() < deadline);
      throw new Error(`Timed out waiting for ${label}\n${desktop.output()}`);
    }

    function pixel(row: Buffer, x: number) {
      return row.subarray(x * 3, x * 3 + 3);
    }

    async function palette(ctx: DesktopCase, display: NodeJS.ProcessEnv, label: string,
      opened?: () => Promise<unknown>) {
      await press(ctx, display, "k", "ctrl");
      await ctx.command(["wtype", label], display);
      await opened?.();
      await press(ctx, display, "Return");
    }

    await run("native command palette switches between Files and Changes tabs and reuses the Files tab", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async ({ desktop, display }) => {
        // The two-pixel accent line marks the active tab. An open palette dims it.
        const accent = (row: Buffer, x: number) => {
          const [red, , blue] = pixel(row, x);
          return blue > 170 && blue - red > 50;
        };
        const strip = (label: string, check: (row: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 260, 48, 300, check);
        const filesActive = (row: Buffer) => accent(row, 90) && !accent(row, 195);
        const changesActive = (row: Buffer) => !accent(row, 90) && accent(row, 195);
        await palette(ctx, display, "Open Files");
        await strip("Files selected", filesActive);
        await palette(ctx, display, "Open Changes");
        await strip("Changes selected", changesActive);
        await palette(ctx, display, "Open Files");
        const reopened = await strip("Files selected beside Changes", filesActive);
        await palette(ctx, display, "Open Files", () =>
          strip("palette covering the Files tab", row => !accent(row, 90)));
        deepStrictEqual(await strip("the same Files tab after reopening", filesActive), reopened);
      });
    });

    await run("native command palette persists an appearance change without changing UI mode", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async ({ desktop, display, read }) => {
        const before = await screenshot(ctx, display, "before-theme");
        await palette(ctx, display, "Toggle theme");
        await waitFor("saved light theme after the palette command", () => read().theme === "light", desktop);
        equal(read().ui_mode, "native");
        notDeepStrictEqual(await screenshot(ctx, display, "after-theme"), before);
      });
    });

    // Batch 4. Observe the route acknowledged by the actual WebKit document
    // and its history, in addition to the host handing the page a route.
    async function checkForwardedAddress(ctx: DesktopCase, url: string, address: string) {
      await withLivePage(ctx, async ({ ready, expect, desktop }) => {
        await forward(ctx, url);
        const sent = await expect("host navigation", e => e.document === ready.document &&
          e.message.kind === "host:navigate" && e.message.key === address);
        const arrived = await expect("page route acknowledgment", e => e.document === ready.document &&
          e.message.kind === "route" && e.message.key === address);
        equal(arrived.href, address);
        equal(arrived.history, ready.history + 1);
        equal(sent.message.entry, "push");
        equal(arrived.message.entry, "push");
        ok(isSocket(desktopSocket(ctx.env)));
        desktop.assertRunning();
      });
    }

    await run("uppercase scheme and OPEN authority still reach the running public desktop", async ctx => {
      await checkForwardedAddress(ctx, `${appId.toUpperCase()}://OPEN/default/?case=folded`, "/?case=folded");
    });
    await run("a link with only a Pi and query opens the root route", async ctx => {
      await checkForwardedAddress(ctx, deepLink("?tab=notes"), "/?tab=notes");
    });
    await run("a raw Unicode workspace segment is percent-encoded on delivery to WebKit", async ctx => {
      await checkForwardedAddress(ctx, deepLink("/w/café"), "/w/caf%C3%A9");
    });
    await run("a literal plus and an escaped plus retain distinct spellings in a route query", async ctx => {
      await checkForwardedAddress(ctx, deepLink("/?label=one+two&label=one%2Btwo"), "/?label=one+two&label=one%2Btwo");
    });
    await run("URL normalization escapes square brackets outside the authority", async ctx => {
      await checkForwardedAddress(ctx, deepLink("/w/[draft]?name=[report]"), "/w/%5Bdraft%5D?name=%5Breport%5D");
    });
    await run("host navigation delivers a trailing slash and keeps repeated query keys", async ctx => {
      await checkForwardedAddress(ctx, deepLink("/w/boards/?tag=a&tag=b"), "/w/boards/?tag=a&tag=b");
    });

    async function checkRejectedAddresses(ctx: DesktopCase, urls: string[]) {
      await withLivePage(ctx, async ({ ready, events, move }) => {
        const first = await move("/?before=refusal");
        for (const url of urls) await forward(ctx, url);
        // Commands are serialized through the running desktop's control socket.
        // A subsequent acknowledged route supplies an observable end to the interval.
        const next = await move("/?after=refusal");
        equal(next.history, first.history + 1);
        deepStrictEqual(events.filter(e => e.document === ready.document &&
          e.message.kind === "host:navigate").map(e => e.message.key), [first.href, next.href]);
        deepStrictEqual(events.filter(e => e.document === ready.document &&
          e.message.kind === "route" && e.order >= first.order).map(e => e.href), [first.href, next.href]);
      });
    }

    await run("a running desktop ignores links with an action other than open", async ctx => {
      await checkRejectedAddresses(ctx, [`${appId}://close/default/?ignored=action`]);
    });
    await run("links with credentials or a port are refused before page navigation", async ctx => {
      await checkRejectedAddresses(ctx, [`${appId}://user@open/default/?ignored=1`,
        `${appId}://open:1234/default/?ignored=2`]);
    });
    await run("links with an absent Pi id or malformed named Pi id leave the window alone", async ctx => {
      await checkRejectedAddresses(ctx, [`${appId}://open//?ignored=1`, `${appId}://open/!/?ignored=2`]);
    });
    await run("a raw space in a deep link is refused before WebKit sees it", async ctx => {
      await checkRejectedAddresses(ctx, [deepLink("/w/spaced name"), deepLink("/?tab=two words")]);
    });

    await run("a page-owned push and browser Back report each live route exactly once [#2949]", async ctx => {
      await withLivePage(ctx, async ({ ready, events, expect, key, desktop }) => {
        const initial = await expect("initial route", e => e.message.kind === "route");
        await key("j");
        const pushed = await expect("page-owned link route", e => e.message.kind === "route" && e.href === "/stand-in/next");
        await pageTitle(desktop, "Page-owned link");
        await key("h");
        const back = await expect("page-owned Back", e => e.message.kind === "route" &&
          e.order > pushed.order && e.href === initial.href);
        await key("z");
        await expect("page still handles input after Back", e => e.message.kind === "route-fence");
        equal(pushed.history, ready.history + 1);
        equal(back.history, pushed.history);
        deepStrictEqual(events.filter(e => e.message.kind === "route").map(e => [e.href, e.message.entry]),
          [[initial.href, "replace"], ["/stand-in/next", "push"], [initial.href, "replace"]]);
      }, `addEventListener("keydown", e => {
        if (e.key === "j") {
          document.title = "Page-owned link";
          document.querySelector("[data-stand-in-link]").click();
        }
        if (e.key === "h") history.back();
        if (e.key === "z") observe({ kind: "route-fence" });
      });`);
    });

    await run("native Back recovers WebKit after a page-owned address grows too long to report", async ctx => {
      await withLivePage(ctx, async ({ ready, events, expect, key, move }) => {
        const pushed = await move("/?before=long");
        await key("j");
        const tooLong = await expect("page moved to a long address", e => e.message.kind === "long-address");
        ok(tooLong.href.length > 2100);
        await key("Left", "alt");
        const back = await expect("native Back recovers the previously reported address", e =>
          e.order > tooLong.order && e.document === ready.document && e.message.kind === "route" && e.href === ready.href);
        equal(back.message.entry, "replace");
        equal(back.history, pushed.history);
        ok(!events.some(e => e.message.kind === "route" && e.href === tooLong.href));
      }, `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        history.replaceState(history.state, "", "/?q=" + "a".repeat(2100));
        observe({ kind: "long-address" });
      });`);
    });

    await run("a host Back removes the modal query in place and Forward restores it", async ctx => {
      await withLivePage(ctx, async ({ ready, expect, key, move }) => {
        const base = await move("/?tab=notes");
        const modal = await move("/?tab=notes&modal=pi.me");
        await key("Left", "alt");
        const closed = await expect("modal removed in same document", e => e.order > modal.order &&
          e.document === ready.document && e.message.kind === "route" && e.href === base.href);
        await key("Right", "alt");
        const reopened = await expect("Forward restores modal query", e => e.order > closed.order &&
          e.document === ready.document && e.message.kind === "route" && e.href === modal.href);
        equal(closed.message.entry, "replace");
        equal(reopened.message.entry, "replace");
        equal(closed.history, modal.history);
        equal(reopened.history, modal.history);
      });
    });

    await run("the page's first content is painted before WebKit bridge Ready [#2921]", async ctx => {
      await withLivePage(ctx, async ({ ready, expect }) => {
        const pageHello = await expect("page sends Hello", e => e.message.kind === "hello");
        const hostHello = await expect("native host replies with Hello", e => e.message.kind === "host:hello");
        const paint = await expect("WebKit reports its first contentful paint", e => e.message.kind === "first-paint");
        ok(pageHello.order < hostHello.order && hostHello.order < ready.order);
        equal(ready.message.sequence, hostHello.message.sequence);
        ok(Number(paint.message.key) > 0);
        ok(paint.order < ready.order);
        ok(Number(paint.message.key) <= Number(paint.message.entry));
      }, `const recordMessage = observe;
        observe = (message) => {
          if (message.kind === "ready") {
            const paint = performance.getEntriesByName("first-contentful-paint")[0];
            recordMessage({ kind: "first-paint", key: String(paint?.startTime), entry: String(performance.now()) });
          }
          recordMessage(message);
        };
      `);
    });

    async function checkScriptDialog(ctx: DesktopCase, expression: string, responseKey: string, result: unknown) {
      await withLivePage(ctx, async ({ desktop, display, ready, key, expect, move, events }) => {
        const baseline = await waitForRow(ctx, desktop, display, "before opening the script dialog", 560, 360, 160, () => true);
        await key("j");
        await waitForRow(ctx, desktop, display, "native script dialog drawn over the page", 560, 360, 160,
          row => !row.equals(baseline));
        ok(!events.some(e => e.message.kind === "dialog-result"));
        await key(responseKey);
        const answer = await expect("WebKit resumed the script", e => e.message.kind === "dialog-result");
        equal(answer.document, ready.document);
        ok(answer.order > ready.order);
        equal(answer.message.key, JSON.stringify(result));
        equal((await move("/?after=dialog")).history, ready.history + 1);
      }, `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        const result = ${expression};
        observe({ kind: "dialog-result", key: JSON.stringify(result) });
      });`);
    }

    await run("closing WebKit's confirmation with Escape returns false to the waiting script", async ctx => {
      await checkScriptDialog(ctx, "confirm('Keep this draft?')", "Escape", false);
    });
    await run("accepting a WebKit confirmation with Enter returns true to the waiting script", async ctx => {
      await checkScriptDialog(ctx, "confirm('Keep this draft?')", "Return", true);
    });
    await run("cancelling a WebKit text prompt returns null rather than its initial text", async ctx => {
      await checkScriptDialog(ctx, "prompt('Draft name', 'untitled')", "Escape", null);
    });
    await run("accepting a WebKit text prompt returns its existing input to the page", async ctx => {
      await checkScriptDialog(ctx, "prompt('Draft name', 'untitled')", "Return", "untitled");
    });
    await run("dismissing a WebKit alert releases the script and the desktop route still works", async ctx => {
      await checkScriptDialog(ctx, "(alert('Draft saved'), 'after alert')", "Return", "after alert");
    });

    await run("a blob download saves binary bytes including zeroes and high bytes", async ctx => {
      await withLivePage(ctx, async ({ desktop, key, move }) => {
        await key("j");
        const path = join(ctx.env.HOME!, "Downloads/blob.bin");
        const bytes = Buffer.from([0, 255, 45, 13, 10, 0, 139]);
        await waitFor("all non-text blob bytes written by WebKit", () =>
          existsSync(path) && readFileSync(path).equals(bytes), desktop);
        await move("/?after=blob");
      }, `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([new Uint8Array([0, 255, 45, 13, 10, 0, 139])]));
        a.download = "blob.bin";
        document.body.append(a);
        a.click();
      });`);
    });

    await run("a downloaded Unicode basename survives WebKit and native destination selection", async ctx => {
      await withLivePage(ctx, async ({ key, desktop }) => {
        await key("j");
        await expectDownload(ctx, desktop, "Café-資料.txt");
      }, downloadScript("Café-資料.txt"));
    });

    await run("an extensionless download collision leaves the first file intact", async ctx => {
      const destination = join(ctx.env.HOME!, "Downloads");
      mkdirSync(destination);
      const path = join(destination, "README");
      writeFileSync(path, "Existing file");
      await withLivePage(ctx, async ({ key, desktop }) => {
        await key("j");
        await expectDownload(ctx, desktop, "README 2");
        equal(readFileSync(path, "utf8"), "Existing file");
        deepStrictEqual(readdirSync(destination).sort(), ["README", "README 2"]);
      }, downloadScript("README"));
    });

    await run("a WebKit download honors HOME expansion in the isolated XDG Downloads setting", async ctx => {
      const config = join(ctx.env.XDG_CONFIG_HOME!, "user-dirs.dirs");
      writeFileSync(config, 'XDG_DOWNLOAD_DIR="$HOME/Exports"\n');
      const path = join(ctx.env.HOME!, "Exports/report.txt");
      await withLivePage(ctx, async ({ key, desktop }) => {
        await key("j");
        await waitFor("completed download under expanded HOME", () =>
          existsSync(path) && readFileSync(path, "utf8") === exportText, desktop);
        ok(!existsSync(join(ctx.env.HOME!, "Downloads")));
      }, downloadScript("report.txt"));
    });

    await run("a saved download remains on disk when the page reloads", async ctx => {
      await withLivePage(ctx, async ({ desktop, ready, expect, key }) => {
        await key("j");
        await expectDownload(ctx, desktop, "before-reload.txt");
        await key("r", "ctrl");
        const reload = await expect("another document ready after Ctrl+R", e =>
          e.document !== ready.document && e.message.kind === "ready");
        equal(reload.href, ready.href);
        equal(readFileSync(join(ctx.env.HOME!, "Downloads/before-reload.txt"), "utf8"), exportText);
      }, downloadScript("before-reload.txt"));
    });

    await run("a restarted file chooser returns a second cancellation to the same focused input", async ctx => {
      await withLivePage(ctx, async ({ ready, key, expect, events }) => {
        await key("j");
        const first = await expect("first file selection cancellation", e => e.message.kind === "upload-cancel");
        await key("j");
        const second = await expect("second file selection cancellation", e =>
          e.message.kind === "upload-cancel" && e.order > first.order);
        deepStrictEqual([first, second].map(e => [e.document, e.message.key]),
          [[ready.document, "0"], [ready.document, "0"]]);
        ok(!events.some(e => e.message.kind === "upload-change"));
      }, `addEventListener("DOMContentLoaded", () => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/png";
        document.body.append(input);
        input.addEventListener("cancel", () => observe({ kind: "upload-cancel", key: String(input.files.length) }));
        input.addEventListener("change", () => observe({ kind: "upload-change" }));
        addEventListener("keydown", e => { if (e.key === "j") input.click(); });
      });`);
    });

    const textInputScript = `addEventListener("DOMContentLoaded", () => {
      const input = document.createElement("input");
      input.id = "draft";
      document.body.append(input);
      input.focus();
      input.addEventListener("input", () => observe({ kind: "draft-text", key: input.value }));
      const button = document.createElement("button");
      button.textContent = "Next";
      button.addEventListener("focus", () => observe({ kind: "draft-next" }));
      document.body.append(button);
    });`;

    await run("Wayland keyboard input commits multibyte text into a focused WebKit field", async ctx => {
      await withLivePage(ctx, async ({ display, expect, ready }) => {
        const value = "café 日本語";
        await ctx.command(["wtype", "-s", "150", "-d", "20", value], display);
        const typed = await expect("multibyte text survives input dispatch", e =>
          e.message.kind === "draft-text" && e.message.key === value);
        equal(typed.document, ready.document);
      }, textInputScript);
    });

    await run("WebKit text editing receives WebKit shortcuts without opening native chrome", async ctx => {
      await withLivePage(ctx, async ({ display, expect, key }) => {
        await ctx.command(["wtype", "-s", "150", "-d", "20", "replace me"], display);
        await expect("initial text typed", e => e.message.kind === "draft-text" && e.message.key === "replace me");
        await key("a", "ctrl");
        await ctx.command(["wtype", "-s", "150", "-d", "20", "replacement"], display);
        await expect("typed replacement after Select All", e =>
          e.message.kind === "draft-text" && e.message.key === "replacement");
      }, textInputScript);
    });

    await run("Tab advances WebKit focus then Shift+Tab restores the original editor", async ctx => {
      await withLivePage(ctx, async ({ display, expect, key }) => {
        await key("Tab");
        const next = await expect("adjacent WebKit button gains focus", e => e.message.kind === "draft-next");
        await key("Tab", "shift");
        await ctx.command(["wtype", "-s", "150", "-d", "20", "back in draft"], display);
        await expect("editing original field again", e => e.order > next.order &&
          e.message.kind === "draft-text" && e.message.key === "back in draft");
      }, textInputScript);
    });

    await run("the native Back bracket shortcut bypasses a focused WebKit editor", async ctx => {
      await withLivePage(ctx, async ({ expect, key, move, ready }) => {
        const second = await move("/?current=editor");
        await key("bracketleft", "ctrl");
        const back = await expect("navigation consumed the bracket shortcut", e =>
          e.order > second.order && e.message.kind === "route" && e.href === ready.href);
        equal(back.document, ready.document);
        equal(back.history, second.history);
      }, textInputScript);
    });

    await run("Wayland output scale 2 keeps WebKit geometry in logical pixels", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, ready, expect }) => {
        const output = ["wlr-randr", "--output", "HEADLESS-1"];
        await ctx.command([...output, "--custom-mode", "1600x1000", "--scale", "2"], display);
        const scaled = await expect("WebKit receives scaled logical viewport", e => e.document === ready.document &&
          e.message.kind === "host:values" && e.viewport === 800);
        const { titlebarArea } = scaled.message.values!;
        ok(titlebarArea.x + titlebarArea.width <= 800 && titlebarArea.width > 0);
        checkSafeAreaCSS(scaled);
        const frame = await screenshot(ctx, display, "scaled");
        deepStrictEqual([frame.readUInt32BE(16), frame.readUInt32BE(20)], [1600, 1000]);
        desktop.assertRunning();
      });
    });

    await run("returning to scale 1 keeps the current WebKit route and restores logical width", async ctx => {
      await withLivePage(ctx, async ({ display, ready, expect, move }) => {
        const pushed = await move("/?tab=scale");
        const output = ["wlr-randr", "--output", "HEADLESS-1"];
        await ctx.command([...output, "--custom-mode", "1600x1000", "--scale", "2"], display);
        const scaled = await expect("scaled viewport after resize", e => e.message.kind === "host:values" && e.viewport === 800);
        await ctx.command([...output, "--custom-mode", "960x640", "--scale", "1"], display);
        const restored = await expect("unscaled viewport", e =>
          e.order > scaled.order && e.message.kind === "host:values" && e.viewport === 960);
        equal(restored.document, ready.document);
        equal(restored.href, pushed.href);
        equal(restored.history, pushed.history);
        checkSafeAreaCSS(restored);
      });
    });

    await run("F11 enters and leaves fullscreen in the same Wayland toplevel", async ctx => {
      await withLivePage(ctx, async ({ desktop, key, move, ready }) => {
        const start = desktop.stderr.length;
        await key("F11");
        await waitFor("request fullscreen from Cage", () =>
          desktop.stderr.slice(start).includes(".set_fullscreen("), desktop);
        const full = desktop.stderr.length;
        await key("F11");
        await waitFor("request exit from fullscreen", () =>
          desktop.stderr.slice(full).includes(".unset_fullscreen("), desktop);
        equal((await move("/?after=fullscreen")).document, ready.document);
      });
    });

    await run("native zoom saturates at compact and keeps sidebar and theme preferences", async ctx => {
      await nativePrefs(ctx, { text_scale: "default", theme: "light", sidebar_width_pt: 320 },
        async ({ desktop, key, read }) => {
          await key("minus", "ctrl");
          await waitFor("compact scale persisted", () => read().text_scale === "compact", desktop);
          await key("minus", "ctrl");
          await key("equal", "ctrl");
          await waitFor("one step larger returns to default", () => read().text_scale === "default", desktop);
          deepStrictEqual([read().theme, read().sidebar_width_pt, read().ui_mode], ["light", 320, "native"]);
        });
    });

    await run("native zoom saturates at large and one zoom out returns to default", async ctx => {
      await nativePrefs(ctx, { text_scale: "default" }, async ({ desktop, key, read }) => {
        await key("equal", "ctrl");
        await waitFor("large scale persisted", () => read().text_scale === "large", desktop);
        await key("equal", "ctrl");
        await key("minus", "ctrl");
        await waitFor("one step smaller returns to default", () => read().text_scale === "default", desktop);
      });
    });

    await run("an invalid saved text scale falls back to default before native zoom", async ctx => {
      await nativePrefs(ctx, { text_scale: "unsupported", sidebar_width_pt: 304 },
        async ({ desktop, key, read }) => {
          await key("minus", "ctrl");
          await waitFor("invalid scale handled as default", () => read().text_scale === "compact", desktop);
          equal(read().sidebar_width_pt, 304);
          equal(read().ui_mode, "native");
        });
    });

    await run("Escape closes the native command palette without running the selected command", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async ({ desktop, display, key, read }) => {
        const row = (label: string, check: (line: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 450, 180, 200, check);
        const base = await row("workspace before palette", () => true);
        await key("k", "ctrl");
        await ctx.command(["wtype", "-s", "150", "-d", "20", "Toggle theme"], display);
        const opened = await row("command palette visibly opens", line => !line.equals(base));
        await key("Escape");
        await row("command palette leaves the screen", line => !line.equals(opened));
        equal(read().theme, "dark");
        await palette(ctx, display, "Toggle theme");
        await waitFor("command runs when explicitly chosen", () => read().theme === "light", desktop);
      });
    });

    await run("the native settings overlay blocks rail resize until Escape closes it", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 272 }, async ({ desktop, display, key, read }) => {
        const row = (label: string, check: (line: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 550, 260, 180, check);
        await key("Right", "alt", "shift");
        await waitFor("active workspace accepts a sidebar resize", () => read().sidebar_width_pt === 288, desktop);
        const base = await row("active workspace before settings", () => true);
        await key("semicolon", "ctrl");
        const opened = await row("native settings overlay", line => !line.equals(base));
        await key("Right", "alt", "shift");
        equal(read().sidebar_width_pt, 288);
        await key("Escape");
        await row("native settings leaves the screen", line => !line.equals(opened));
        await key("Right", "alt", "shift");
        await waitFor("only one further sidebar resize was applied", () => read().sidebar_width_pt === 304, desktop);
      });
    });

    await run("a bad desktop UI override exits before disturbing the running native workspace", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 272 }, async ({ desktop, display, key, read }) => {
        const invalid = await ctx.cli(["--ui", "unknown"], 2);
        equal(invalid.stdout, "");
        match(invalid.stderr, /Invalid value for --ui: unknown/);
        ok(isSocket(desktopSocket(display)));
        await key("Right", "alt", "shift");
        await waitFor("existing window still handles actions", () => read().sidebar_width_pt === 288, desktop);
      });
    });

    await run("a malformed launch leaves the registered desktop available for the next valid link", async ctx => {
      await withLivePage(ctx, async ({ ready, move }) => {
        const invalid = await ctx.cli(["--url"], 2);
        equal(invalid.stdout, "");
        match(invalid.stderr, /Option --url requires a value/);
        equal((await move("/?after=bad-launch")).document, ready.document);
      });
    });

    await run("a browser traversal is reported when WebKit delivers only popstate to the bridge [#2957]", async ctx => {
      await withLivePage(ctx, async ({ ready, move, expect, events, key }) => {
        const pushed = await move("/?tab=popstate-only");
        await key("j");
        const back = await expect("popstate to report the original route", e => e.order > pushed.order &&
          e.message.kind === "route" && e.href === ready.href);
        const suppressed = await expect("one Navigation API traversal was withheld", e =>
          e.message.kind === "withheld-traverse");
        await key("z");
        await expect("page events drained after traversal", e => e.message.kind === "route-fence");
        equal(suppressed.document, ready.document);
        equal(back.document, ready.document);
        equal(back.message.entry, "replace");
        equal(back.history, pushed.history);
        equal(events.filter(e => e.order > pushed.order && e.message.kind === "route").length, 1);
      }, `navigation.addEventListener("currententrychange", e => {
        if (e.navigationType !== "traverse") return;
        e.stopImmediatePropagation();
        observe({ kind: "withheld-traverse" });
      });
      addEventListener("keydown", e => {
        if (e.key === "j") history.back();
        if (e.key === "z") observe({ kind: "route-fence" });
      });`);
    });

    await run("holding the download shortcut toggles the live popover only once [#11833]", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect, key }) => {
        await key("j");
        await expectDownload(ctx, desktop, "held-shortcut.txt");
        const values = await expect("download toolbar button", e => e.message.kind === "host:values" &&
          e.message.values!.regions.some(region => region.id === "downloads"));
        const x = values.viewport - 230;
        const row = (label: string, check: (line: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, x, 106, 130, check);
        const closed = await row("popover starts closed", () => true);
        const hold = () => ctx.command(["wtype", "-M", "ctrl", "-M", "alt", "-P", "l",
          "-s", "850", "-p", "l", "-m", "alt", "-m", "ctrl"], display);
        await hold();
        await row("popover open after a held shortcut", line => !line.equals(closed));
        await hold();
        await row("popover closed after another held shortcut", line => line.equals(closed));
        equal(readFileSync(join(ctx.env.HOME!, "Downloads/held-shortcut.txt"), "utf8"), exportText);
      }, downloadScript("held-shortcut.txt"));
    });

    await run("a named native Pi connects to its own daemon while the default Pi stays idle", async ctx => {
      const defaultData = defaultDir(ctx.env);
      const namedData = join(ctx.env.XDG_DATA_HOME!, "pi/pis/review");
      const first = await ctx.daemon(defaultData);
      const second = await ctx.daemon(namedData);
      const display = await ctx.compositor();
      const desktop = await ctx.launch(["--pi", "review", "--ui", "native"], display);
      await waitFor("desktop attached to the selected Pi", () =>
        daemonHasChordClient(second, join(namedData, "chord.sock")), desktop);
      ok(!daemonHasChordClient(first, join(defaultData, "chord.sock")));
      await stopDaemon(ctx, defaultData, first);
      await resize(ctx, display, desktop, 960, 640);
      ok(daemonHasChordClient(second, join(namedData, "chord.sock")));
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, namedData, second);
    });

    await run("a native sidebar width changed by keys is restored after relaunch", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const display = await ctx.compositor();
      const args = ["--dir", dataDir, "--ui", "native", "--url", deepLink(homeWorkspace)];
      const path = join(dataDir, "ribo-ui-prefs.json");
      writeFileSync(path, '{"ui_mode":"native","sidebar_width_pt":304}');
      const width = () => JSON.parse(readFileSync(path, "utf8")).sidebar_width_pt;
      const step = async (desktop: Running, expected: number) => {
        await waitFor("native client connected", () => daemonHasChordClient(server, join(dataDir, "chord.sock")), desktop);
        await press(ctx, display, "Right", "alt", "shift");
        await waitFor(`persisted sidebar width ${expected}`, () => width() === expected, desktop);
      };
      const first = await ctx.launch(args, display);
      await step(first, 320);
      await first.signalAndExpectExit("SIGTERM");
      await waitFor("first window's native client disconnected", () =>
        !daemonHasChordClient(server, join(dataDir, "chord.sock")), server);
      const second = await ctx.launch(args, display);
      await step(second, 336);
      await second.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    });

    await run("malformed UI preferences recover via a native appearance change", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const server = await ctx.daemon(dataDir);
      const display = await ctx.compositor();
      const path = join(dataDir, "ribo-ui-prefs.json");
      writeFileSync(path, "{");
      const desktop = await ctx.launch(["--dir", dataDir, "--ui", "native", "--url", deepLink(homeWorkspace)], display);
      await waitFor("native client after malformed preferences", () =>
        daemonHasChordClient(server, join(dataDir, "chord.sock")), desktop);
      await press(ctx, display, "minus", "ctrl");
      await waitFor("valid preferences replace the malformed file", () => {
        try {
          return JSON.parse(readFileSync(path, "utf8")).text_scale === "compact";
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return false;
        }
      }, desktop);
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    });

    // Mega-Batch 5: live daemon replacement and desktop shell behavior.
    async function liveNative(ctx: DesktopCase) {
      const dataDir = defaultDir(ctx.env);
      const socket = join(dataDir, "chord.sock");
      const server = await ctx.daemon(dataDir);
      const display = await ctx.compositor();
      const desktop = await ctx.launch(["--dir", dataDir, "--ui", "native", "--url", deepLink(homeWorkspace)], display);
      await waitFor("native desktop accepted by ribod", () => daemonHasChordClient(server, socket), desktop);
      return { dataDir, socket, server, display, desktop };
    }

    async function desktopFrame(ctx: DesktopCase, desktop: Running, display: NodeJS.ProcessEnv,
      name: string, x: number, y: number, width: number, height: number) {
      desktop.assertRunning();
      const path = join(ctx.dir, name + ".ppm");
      await ctx.command(["grim", "-t", "ppm", "-g", `${x},${y} ${width}x${height}`, path], display);
      const header = Buffer.from(`P6\n${width} ${height}\n255\n`);
      const frame = readFileSync(path);
      deepStrictEqual(frame.subarray(0, header.length), header);
      equal(frame.length, header.length + width * height * 3);
      return frame.subarray(header.length);
    }

    await run("the same native Wayland window automatically rebinds to a replacement ribod", async ctx => {
      const { desktop, display, server, dataDir, socket } = await liveNative(ctx);
      const pid = desktop.pid;
      const surface = /get_toplevel\(new id xdg_toplevel[#@](\d+)\)/;
      const toplevel = desktop.stderr.match(surface)?.[1];
      ok(toplevel);
      await stopDaemon(ctx, dataDir, server);
      ok(isSocket(desktopSocket(display)));
      await resize(ctx, display, desktop, 1080, 680);
      const next = await ctx.daemon(dataDir);
      ok(next.pid !== server.pid);
      await waitFor("the replacement ribod accepted the existing native window", () =>
        daemonHasChordClient(next, socket), desktop);
      await resize(ctx, display, desktop, 1024, 640);
      equal(desktop.pid, pid);
      equal(desktop.stderr.split("get_toplevel(new id ").length, 2);
      const destroyed = new RegExp(`xdg_toplevel[#@]${toplevel}\\.destroy\\(`);
      ok(!destroyed.test(desktop.stderr));
      await desktop.signalAndExpectExit("SIGTERM");
      await waitFor("replacement ribod released the window's connection", () =>
        !daemonHasChordClient(next, socket), next);
      await stopDaemon(ctx, dataDir, next);
    });

    await run("a native window connects when the selected Pi first starts", async ctx => {
      // Use a standalone copy so the window can reach its waiting state before ribod is started.
      const bin = join(ctx.dir, "ribo");
      copyFileSync(ribo, bin);
      const dataDir = defaultDir(ctx.env);
      const display = await ctx.compositor();
      const desktop = ctx.start([bin, "--no-update-check", "--dir", dataDir, "--ui", "native",
        "--url", deepLink(homeWorkspace)], display);
      await waitFor("native window registers before its Pi starts", () => isSocket(desktopSocket(display)), desktop);
      await resize(ctx, display, desktop, 1050, 670);
      noDaemonSockets(dataDir);
      const server = await ctx.daemon(dataDir);
      await waitFor("late native client attached", () =>
        daemonHasChordClient(server, join(dataDir, "chord.sock")), desktop);
      await resize(ctx, display, desktop, 1000, 640);
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    });

    await run("a native window regains its Chord connection after abrupt daemon loss", async ctx => {
      const { desktop, display, server, dataDir, socket } = await liveNative(ctx);
      ok(server.proc.kill("SIGKILL"));
      await within(server.exited, exitMs, "abrupt ribod exit");
      equal(server.proc.signalCode, "SIGKILL");
      ok(isSocket(socket), "the abruptly stopped daemon leaves its published socket");
      await resize(ctx, display, desktop, 1040, 660);
      const next = await ctx.daemon(dataDir);
      await waitFor("automatic reconnect after stale socket recovery", () =>
        daemonHasChordClient(next, socket), desktop);
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, next);
    });

    async function modalArrival(ctx: DesktopCase, address: string, canonical: string) {
      await withLivePage(ctx, async ({ ready, expect, events }) => {
        await forward(ctx, deepLink(address));
        const host = await expect("host's canonical modal address", e => e.message.kind === "host:navigate");
        const route = await expect("page reaches that canonical address", e =>
          e.message.kind === "route" && e.order > ready.order);
        for (const event of [host, route]) {
          equal(event.document, ready.document);
          equal(event.message.key, canonical);
          equal(event.message.entry, "push");
        }
        equal(route.href, canonical);
        equal(route.history, ready.history + 1);
        equal(events.filter(e => e.message.kind === "ready").length, 1);
      });
    }

    await run("the live bridge moves the modal field after the page query", async ctx => {
      await modalArrival(ctx, "/?modal=me/profile&tab=1", "/?tab=1&modal=me/profile");
    });

    await run("modal normalization keeps the first modal and preserves repeated page fields", async ctx => {
      await modalArrival(ctx, "/?modal=me/a%2Fb&tab=a+b&modal=ignored&tab=b", "/?tab=a+b&tab=b&modal=me/a%2Fb");
    });

    await run("a bare modal query survives as an empty named modal", async ctx => {
      await modalArrival(ctx, "/?modal&tab=1", "/?tab=1&modal=");
    });

    await run("reordering modal and page fields replaces the current WPE history entry [#9381]", async ctx => {
      await withLivePage(ctx, async ({ ready, move, expect, key }) => {
        const original = await move("/?tab=1&modal=me");
        const first = await expect("initial modal navigation delivered", e => e.message.kind === "host:navigate");
        await forward(ctx, deepLink("/?modal=me&tab=1"));
        const nav = await expect("normalized replace delivered to WPE", e =>
          e.order > first.order && e.message.kind === "host:navigate");
        equal(nav.message.key, original.href);
        equal(nav.message.entry, "replace");
        const same = await expect("page acknowledged the replace", e =>
          e.order > original.order && e.message.kind === "route");
        equal(same.document, ready.document);
        equal(same.href, original.href);
        equal(same.history, original.history);
        await key("Left", "alt");
        await expect("one Back returns to the address below the modal", e =>
          e.order > same.order && e.message.kind === "route" && e.href === ready.href);
      });
    });

    await run("choosing another modal over the same page creates a separate Back stop [#9382]", async ctx => {
      await withLivePage(ctx, async ({ ready, move, expect, key }) => {
        const first = await move("/?tab=1&modal=me/profile");
        const next = await move("/?tab=1&modal=me/preferences");
        equal(next.history, first.history + 1);
        equal(next.message.entry, "push");
        await key("Left", "alt");
        const back = await expect("the original modal is restored by Back", e =>
          e.order > next.order && e.message.kind === "route" && e.href === first.href);
        equal(back.document, ready.document);
        equal(back.message.entry, "replace");
      });
    });

    await run("WebKit greets the replacement document on commit while its load is still pending", async ctx => {
      const reply = Promise.withResolvers<Response>();
      const events: { kind: string; visit: string; sequence?: number }[] = [];
      let requested = false;
      const resource = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/image") {
            requested = true;
            return reply.promise;
          }
          const event = url.searchParams.get("event");
          if (event) events.push(JSON.parse(event));
          return new Response(null, { status: 204 });
        },
      });
      try {
        const dataDir = defaultDir(ctx.env);
        const daemon = await ctx.daemon(dataDir);
        const display = await ctx.compositor();
        const source = join(repo, "fixtures/host-bridge");
        const fixture = join(ctx.dir, "fixtures/host-bridge");
        mkdirSync(fixture, { recursive: true });
        const html = readFileSync(join(source, "stand-in.html"), "utf8");
        const bridge = readFileSync(join(source, "stand-in.js"), "utf8");
        const observed = bridge.replace("const send = (message) => channel.postMessage(message);",
          "const send = (message) => { record(message); channel.postMessage(message); };");
        ok(observed !== bridge);
        writeFileSync(join(fixture, "stand-in.js"), observed);
        const observe = `
          const visit = location.search;
          const endpoint = ${JSON.stringify(resource.url.href)};
          let reports = Promise.resolve();
          function record({ kind, sequence }) {
            const url = new URL(endpoint);
            url.searchParams.set("event", JSON.stringify({ kind, sequence, visit }));
            reports = reports.then(() => fetch(url, { mode: "no-cors" })).catch(() => {});
          }
          addEventListener("pi-host", e => record({ ...e.detail, kind: "host:" + e.detail.kind }));
          addEventListener("load", () => record({ kind: "load-finished" }));
          if (visit === "?replacement") {
            const image = new Image();
            image.src = new URL("image", endpoint);
            document.head.append(image);
          }
          addEventListener("keydown", e => {
            if (e.key === "j") location.assign("/stand-in.html?replacement");
          });
        `;
        writeFileSync(join(fixture, "stand-in.html"),
          html.replace("<script", () => `<script>${observe}</script><script`));
        const desktop = await ctx.launch(["--dir", dataDir, "--stand-in", "--shm"], display);
        await waitFor("first document Ready", () => events.some(e => e.kind === "ready" && e.visit === ""), desktop);
        await press(ctx, display, "j");
        await waitFor("replacement document requests its slow image", () => requested, desktop);
        const replacement = () => events.filter(e => e.visit === "?replacement");
        await waitFor("replacement document Ready before its image finishes", () =>
          replacement().some(e => e.kind === "ready"), desktop);
        const visit = replacement();
        const readyIndex = visit.findIndex(e => e.kind === "ready");
        const prior = visit.slice(0, readyIndex);
        ok(prior.some(e => e.kind === "host:hello"));
        const lastValues = prior.findLast(e => e.kind === "host:values" || e.kind === "host:hello");
        equal(visit[readyIndex].sequence, lastValues!.sequence);
        ok(!replacement().some(e => e.kind === "load-finished"));
        reply.resolve(new Response(null, { status: 204 }));
        await waitFor("the replacement finishes after its image responds", () =>
          replacement().some(e => e.kind === "load-finished"), desktop);
        await desktop.signalAndExpectExit("SIGTERM");
        await stopDaemon(ctx, dataDir, daemon);
      } finally {
        reply.resolve(new Response(null, { status: 204 }));
        resource.stop(true);
      }
    });

    await run("the page reports its route before acknowledging the host sequence [#2982]", async ctx => {
      await withLivePage(ctx, async ({ ready, expect, events, display, desktop, key }) => {
        const hello = await expect("host Hello for the current page", e => e.message.kind === "host:hello");
        const route = await expect("initial route for the current page", e => e.message.kind === "route");
        const lastValues = events.findLast(e => e.document === ready.document && e.order < ready.order &&
          (e.message.kind === "host:hello" || e.message.kind === "host:values"));
        ok(lastValues);
        equal(ready.message.sequence, lastValues.message.sequence);
        equal(route.document, ready.document);
        ok(hello.order < ready.order && route.order < ready.order);
        equal(route.message.entry, "replace");
        await resize(ctx, display, desktop, 1000, 650);
        const values = await expect("new values for this visit", e =>
          e.message.kind === "host:values" && e.viewport === 1000);
        await key("j");
        const fence = await expect("page still receives input after values", e => e.message.kind === "values-fence");
        ok(values.order < fence.order);
        equal(events.filter(e => e.document === ready.document && e.order <= fence.order &&
          e.message.kind === "ready").length, 1);
      }, `addEventListener("keydown", e => { if (e.key === "j") observe({ kind: "values-fence" }); });`);
    });

    await run("initial WPE Hello applies each safe area before Ready [#2959]", async ctx => {
      await withLivePage(ctx, async ({ ready, expect }) => {
        const hello = await expect("host Hello with initial geometry", e => e.message.kind === "host:hello");
        checkSafeAreaCSS({ ...hello, css: ready.css });
        const { x, width } = hello.message.values!.titlebarArea;
        ok(x >= 0 && width > 0 && x + width <= ready.viewport);
      });
    });

    await run("a held Reload opens one new WebKit document and keeps Back available", async ctx => {
      await withLivePage(ctx, async ({ ready, desktop, display, move, expect, events, key }) => {
        const current = await move("/?settings=appearance");
        await ctx.command(["wtype", "-M", "ctrl", "-P", "r", "-s", "850", "-p", "r", "-m", "ctrl"], display);
        const reloaded = await expect("one reload at the current route", e =>
          e.document !== ready.document && e.message.kind === "ready" && e.href === current.href);
        await key("Left", "alt");
        const back = await expect("Back in that same reload document", e =>
          e.document === reloaded.document && e.message.kind === "route" && e.href === ready.href);
        ok(back.order > reloaded.order);
        equal(new Set(events.map(event => event.document)).size, 2);
        await pageTitle(desktop, "Desktop parity fixture");
      });
    });

    await run("a live WebKit modal arrival keeps the focused field and its draft [#803]", async ctx => {
      await withLivePage(ctx, async ({ display, move, expect }) => {
        await ctx.command(["wtype", "-s", "150", "draft before opening"], display);
        await move("/?modal=me/profile");
        await ctx.command(["wtype", "-s", "150", " and after"], display);
        await expect("same input owns the edit across arrival", e =>
          e.message.kind === "draft-text" && e.message.key === "draft before opening and after");
      }, textInputScript);
    });

    const pageScrollProbe = `
      addEventListener("DOMContentLoaded", () => {
        document.body.style.minHeight = "2400px";
        document.addEventListener("keydown", e => {
          if (e.key === "j") scrollTo(0, 480);
          if (e.key === "F2") observe({ kind: "scroll-position", title: String(scrollY) });
        });
      });
    `;

    async function expectScrolled(key: (key: string, ...mods: string[]) => Promise<void>,
      expect: (label: string, predicate: (event: LiveEvent) => boolean) => Promise<LiveEvent>, after = 0) {
      await key("F2");
      const scroll = await expect("page scroll position", e => e.order > after && e.message.kind === "scroll-position");
      equal(scroll.message.title, "480");
      return scroll;
    }

    await run("opening a modal over a scrolled WPE page preserves its position [#813]", async ctx => {
      await withLivePage(ctx, async ({ key, expect, move }) => {
        await key("j");
        await expectScrolled(key, expect);
        const modal = await move("/?modal=me/profile");
        await expectScrolled(key, expect, modal.order);
      }, pageScrollProbe);
    });

    await run("browser Back from a modal preserves the underlying WPE page position [#814]", async ctx => {
      await withLivePage(ctx, async ({ ready, key, expect, move }) => {
        await key("j");
        await expectScrolled(key, expect);
        const modal = await move("/?modal=me/profile");
        await key("k");
        const back = await expect("browser traversal closed the modal", e =>
          e.order > modal.order && e.message.kind === "route" && e.href === ready.href);
        equal(back.document, modal.document);
        await expectScrolled(key, expect, back.order);
      }, pageScrollProbe + `addEventListener("keydown", e => { if (e.key === "k") history.back(); });`);
    });

    await run("a native settings panel can reopen after Escape and leave the saved zoom intact", async ctx => {
      await nativePrefs(ctx, { text_scale: "compact" }, async ({ desktop, display, key, read }) => {
        const row = (label: string, check: (pixels: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 550, 260, 180, check);
        const clear = await row("workspace without settings", () => true);
        for (const visit of ["first", "second"]) {
          await key("semicolon", "ctrl");
          const open = await row(visit + " live settings visit", pixels => !pixels.equals(clear));
          await key("Escape");
          await row("settings dismissed", pixels => !pixels.equals(open));
          equal(read().text_scale, "compact");
        }
      });
    });

    await run("the Wayland shortcut for reducing text size persists from a Files tab", async ctx => {
      await nativePrefs(ctx, { text_scale: "default" }, async ({ desktop, display, key, read }) => {
        await palette(ctx, display, "Open Files");
        await key("minus", "ctrl");
        await waitFor("compact text preference while Files has focus", () => read().text_scale === "compact", desktop);
      });
    });

    await run("native sidebar collapse remains operable after the live output is resized", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 272 }, async ({ desktop, display, key }) => {
        await resize(ctx, display, desktop, 970, 650);
        const rail = (label: string, check: (pixels: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 132, 518, 100, check);
        const expanded = await rail("expanded rail", () => true);
        await key("b", "ctrl");
        const collapsed = await rail("collapsed rail", pixels => !pixels.equals(expanded));
        await key("b", "ctrl");
        await rail("expanded rail restored without reopening the surface", pixels =>
          pixels.equals(expanded) && !pixels.equals(collapsed));
      });
    });

    await run("Wayland keyboard cancellation restores editing after a WPE dialog", async ctx => {
      await withLivePage(ctx, async ({ display, key, expect }) => {
        await ctx.command(["wtype", "-s", "150", "before"], display);
        await key("F3");
        await key("Escape");
        const answer = await expect("the original field regains control after the prompt", e =>
          e.message.kind === "focus-after-prompt");
        equal(answer.message.title, "draft");
        await ctx.command(["wtype", "-s", "150", " after"], display);
        await expect("keystrokes reach the restored field", e =>
          e.message.kind === "draft-text" && e.message.key === "before after");
      }, textInputScript + `
        addEventListener("keydown", e => {
          if (e.key !== "F3") return;
          prompt("Edit the label", "unchanged");
          observe({ kind: "focus-after-prompt", title: document.activeElement.id });
        });
      `);
    });

    await run("a WebKit download can be read back from the isolated Downloads directory after Quit", async ctx => {
      await withLivePage(ctx, async ({ desktop, key }) => {
        await key("j");
        await expectDownload(ctx, desktop, "quit-export.txt");
      }, downloadScript("quit-export.txt"));
      equal(readFileSync(join(ctx.env.HOME!, "Downloads/quit-export.txt"), "utf8"), exportText);
    });

    await run("downloads stay available in the native toolbar after same-document navigation", async ctx => {
      await withLivePage(ctx, async ({ desktop, key, ready, move, expect, display }) => {
        await key("j");
        await expectDownload(ctx, desktop, "tab-export.txt");
        const { message } = await expect("downloads toolbar region", e => e.message.kind === "host:values" &&
          e.message.values!.regions.some(region => region.id === "downloads"));
        const route = await move("/?tab=after-download");
        equal(route.document, ready.document);
        const region = message.values!.regions.find(region => region.id === "downloads")!;
        const x = Math.min(region.x - 95, route.viewport - 140);
        const row = (label: string, check: (pixels: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, x, 106, 130, check);
        const before = await row("popover closed at the destination", () => true);
        await key("l", "ctrl", "alt");
        const after = await row("downloads popover opened in the same window", pixels => !pixels.equals(before));
        await key("Escape");
        await row("dismissed downloads return to the current page", pixels =>
          pixels.equals(before) && !pixels.equals(after));
      }, downloadScript("tab-export.txt"));
    });

    await run("a same-origin HTTP file download leaves the current WPE document open", async ctx => {
      const name = "from-ribod.txt";
      const webDir = join(ctx.dir, "web");
      mkdirSync(webDir);
      writeFileSync(join(webDir, name), exportText);
      await withLivePage(ctx, async ({ desktop, key, ready, move }) => {
        await key("j");
        await expectDownload(ctx, desktop, name);
        const after = await move("/?export=complete");
        equal(after.document, ready.document);
      }, `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        const anchor = document.createElement("a");
        anchor.href = "/from-ribod.txt";
        anchor.download = "from-ribod.txt";
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      });`);
    });

    await run("a forwarded shell link keeps the window on its connected Pi origin [#11749]", async ctx => {
      await withLivePage(ctx, async ({ ready, expect, move, events, key }) => {
        await forward(ctx, deepLink("//example.invalid/sign-in"));
        const route = await move("/?settings=profile");
        await key("j");
        const origin = await expect("origin of the active document", e => e.message.kind === "current-origin");
        match(origin.message.title!, /^http:\/\/127\.0\.0\.1:\d+$/);
        equal(origin.document, ready.document);
        equal(route.document, ready.document);
        equal(events.filter(e => e.message.kind === "host:navigate").length, 1);
      }, `addEventListener("keydown", e => {
        if (e.key === "j") observe({ kind: "current-origin", title: location.origin });
      });`);
    });

    await run("a WPE page-owned route publishes its Unicode title to the Wayland toplevel", async ctx => {
      await withLivePage(ctx, async ({ desktop, ready, key, expect }) => {
        await key("j");
        const report = await expect("updated route with its Unicode title", e =>
          e.message.kind === "route" && e.message.title === "Review café" && e.href === "/?view=review");
        equal(report.document, ready.document);
        equal(report.message.entry, "replace");
        equal(report.history, ready.history);
        await pageTitle(desktop, "Review café");
      }, `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        document.title = "Review café";
        history.replaceState(history.state, "", "/?view=review");
      });`);
    });

    await run("a temporary Wayland fullscreen transition preserves the browser entry count", async ctx => {
      await withLivePage(ctx, async ({ desktop, ready, move, key, expect }) => {
        const page = await move("/?settings=fullscreen");
        for (const request of [".set_fullscreen(", ".unset_fullscreen("]) {
          const after = desktop.stderr.length;
          await key("F11");
          await waitFor(request, () => desktop.stderr.slice(after).includes(request), desktop);
        }
        await key("j");
        const current = await expect("unchanged page after exiting fullscreen", e => e.message.kind === "window-state");
        equal(current.document, ready.document);
        equal(current.href, page.href);
        equal(current.history, page.history);
      }, `addEventListener("keydown", e => { if (e.key === "j") observe({ kind: "window-state" }); });`);
    });

    await run("a WPE editor keeps unsubmitted text across a live Wayland resize", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, ready, expect }) => {
        await ctx.command(["wtype", "-s", "150", "draft before resize"], display);
        const first = await expect("editor receives initial text", e =>
          e.message.kind === "draft-text" && e.message.key === "draft before resize");
        await resize(ctx, display, desktop, 1010, 665);
        await expect("WPE receives new width", e => e.order > first.order && e.viewport === 1010);
        await ctx.command(["wtype", "-s", "150", " and after"], display);
        const edit = await expect("draft continues in the same field", e =>
          e.message.kind === "draft-text" && e.message.key === "draft before resize and after");
        equal(edit.document, ready.document);
      }, textInputScript);
    });

    await run("native workspace tabs keep the same selected mark through a Wayland resize", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async ({ desktop, display }) => {
        const blueMark = (row: Buffer) => {
          const [red, , blue] = pixel(row, 90);
          return blue > 170 && blue - red > 50;
        };
        await palette(ctx, display, "Open Files");
        const before = await waitForRow(ctx, desktop, display, "Files tab selected", 260, 48, 220, blueMark);
        await resize(ctx, display, desktop, 1040, 680);
        const after = await waitForRow(ctx, desktop, display, "Files tab still selected", 260, 48, 220, blueMark);
        deepStrictEqual(pixel(before, 90), pixel(after, 90));
      });
    });

    await run("Escape restores a native Files tab's active underline after the command menu", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async ({ desktop, display, key }) => {
        await palette(ctx, display, "Open Files");
        const row = (label: string, check: (line: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 260, 48, 210, check);
        const selected = await row("Files active", line => {
          const [red, , blue] = pixel(line, 90);
          return blue > 170 && blue - red > 50;
        });
        await key("k", "ctrl");
        await row("command menu dims the active tab", line => !line.equals(selected));
        await key("Escape");
        await row("command menu restored the same selected tab", line => line.equals(selected));
      });
    });

    await run("the bottom terminal can open and close without deselecting Files", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async ({ desktop, display, key }) => {
        await palette(ctx, display, "Open Files");
        const files = await waitForRow(ctx, desktop, display, "Files selected above the terminal", 260, 48, 220,
          line => pixel(line, 90)[2] > 170);
        const baseline = await desktopFrame(ctx, desktop, display, "terminal-before", 420, 480, 440, 220);
        const region = async (label: string, changed: boolean) => {
          for (let time = performance.now() + startupMs; performance.now() < time;) {
            const current = await desktopFrame(ctx, desktop, display, "terminal-state", 420, 480, 440, 220);
            if ((!current.equals(baseline)) === changed) return;
          }
          throw new Error(`Timed out waiting for ${label}`);
        };
        await key("t", "ctrl", "shift");
        await region("terminal drawer", true);
        await key("t", "ctrl", "shift");
        await region("workspace after drawer closes", false);
        await waitForRow(ctx, desktop, display, "original selected Files tab", 260, 48, 220,
          line => line.equals(files));
      });
    });

    await run("a native window restores the stored theme after a clean daemon and desktop restart", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const path = join(dataDir, "ribo-ui-prefs.json");
      const { desktop, display, server } = await liveNative(ctx);
      await palette(ctx, display, "Toggle theme");
      await waitFor("new theme saved by the native desktop", () =>
        existsSync(path) && JSON.parse(readFileSync(path, "utf8")).theme === "light", desktop);
      const before = await waitForRow(ctx, desktop, display, "light workspace", 600, 280, 100,
        row => pixel(row, 0)[0] > 180);
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
      const next = await ctx.daemon(dataDir);
      const reopened = await ctx.launch(["--dir", dataDir, "--ui", "native", "--url", deepLink(homeWorkspace)], display);
      await waitFor("new window connects to the new daemon", () =>
        daemonHasChordClient(next, join(dataDir, "chord.sock")), reopened);
      await waitForRow(ctx, reopened, display, "saved light theme drawn after restart", 600, 280, 100,
        row => row.equals(before));
      await reopened.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, next);
    });

    const clipboardPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

    await run("native clipboard PNG reaches ribod over Chord and lands byte for byte", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, display, sent, received }) => {
        await palette(ctx, display, "New chat");
        const file = join(ctx.dir, "clipboard.png");
        writeFileSync(file, clipboardPng);
        const clipboard = ctx.start(["bash", "-c", 'exec wl-copy --foreground --type image/png < "$1"',
          "clipboard", file], display);
        try {
          await waitFor("image clipboard ownership", () => clipboard.stderr.includes(".set_selection("), clipboard);
          await press(ctx, display, "v", "ctrl");
          await waitFor("the binary upload call with the exact PNG payload", () =>
            observedFrame(sent, 2, [3], clipboardPng.toString("base64")) &&
            observedFrame(sent, 2, [3], "files.upload_land_binary"), desktop);
          const home = ctx.env.HOME!;
          await waitFor("successful binary upload reply and landed file", () =>
            observedFrame(received, 2, [8], "clipboard.png") && readdirSync(home).some(name =>
              name.endsWith("-clipboard.png") && readFileSync(join(home, name)).equals(clipboardPng)), desktop);
          const files = readdirSync(home).filter(name => name.endsWith("-clipboard.png"));
          equal(files.length, 1);
          const landed = join(home, files[0]);
          deepStrictEqual(readFileSync(landed), clipboardPng);
          const afterUpload = sent.length;
          await press(ctx, display, "Return");
          await waitFor("the composer sends the landed path as an attachment mention", () =>
            observedFrame(sent.slice(afterUpload), 2, [3], landed), desktop);
        } finally {
          await clipboard.cleanup();
        }
      });
    });

    await run("keyboard compose and send joins the actual daemon transcript [#7174]", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, display, sent }) => {
        await palette(ctx, display, "New chat");
        await ctx.command(["wtype", "-s", "150", "review first line"], display);
        await press(ctx, display, "Return", "shift");
        await ctx.command(["wtype", "-s", "150", "review second line"], display);
        await press(ctx, display, "Return");
        await waitFor("one multiline prompt sent by the compiled desktop", () =>
          observedFrame(sent, 2, [3], "review first line\\nreview second line"), desktop);
      });
    });

    await run("the native rail redraws alongside an active conversation", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async ({ desktop, display, key }) => {
        const rail = (label: string, check: (pixels: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 132, 518, 100, check);
        const expanded = await rail("expanded rail before opening a conversation", () => true);
        await palette(ctx, display, "New chat");
        await key("b", "ctrl");
        const closed = await rail("conversation with the compact rail", pixels => !pixels.equals(expanded));
        await key("b", "ctrl");
        await rail("rail reopens alongside the existing conversation", pixels =>
          pixels.equals(expanded) && !pixels.equals(closed));
      });
    });

    await run("live WPE keyboard editing can replace a selection with typed Unicode", async ctx => {
      await withLivePage(ctx, async ({ display, key, expect }) => {
        await ctx.command(["wtype", "-s", "150", "project notes"], display);
        await expect("initial editor contents", e => e.message.kind === "draft-text" && e.message.key === "project notes");
        await key("Home");
        await key("Right", "ctrl", "shift");
        await ctx.command(["wtype", "-s", "150", "café"], display);
        await expect("only the selected word is replaced", e =>
          e.message.kind === "draft-text" && e.message.key === "café notes");
      }, textInputScript);
    });

    await run("WebKit Home from a modal leaves that modal reachable via browser Back", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect }) => {
        const modal = await move("/?tab=1&modal=me/profile");
        await key("h", "ctrl", "shift");
        const home = await expect("the native Home button route was pushed", e =>
          e.order > modal.order && e.message.kind === "route" && e.href === ready.href);
        equal(home.history, modal.history + 1);
        await key("j");
        const back = await expect("the page's browser Back returns to the modal", e =>
          e.order > home.order && e.message.kind === "route" && e.href === modal.href);
        equal(back.document, ready.document);
        equal(back.message.entry, "replace");
      }, browserBack);
    });

    await run("WebKit reports the draft's document identity after a rejected desktop link", async ctx => {
      await withLivePage(ctx, async ({ display, ready, move, expect }) => {
        await ctx.command(["wtype", "-s", "150", "before the link"], display);
        await expect("initial draft", e => e.message.kind === "draft-text" && e.message.key === "before the link");
        await forward(ctx, `${appId}://close/default/`);
        const next = await move("/?after=invalid-action");
        await ctx.command(["wtype", "-s", "150", " after the link"], display);
        const draft = await expect("same editor retained typed content", e => e.message.kind === "draft-text" &&
          e.message.key === "before the link after the link");
        equal(next.document, ready.document);
        equal(draft.document, ready.document);
      }, textInputScript);
    });

    await run("a native desktop reloads durable chat history from the replacement daemon", async ctx => {
      const dataDir = defaultDir(ctx.env);
      const socket = join(dataDir, "chord.sock");
      const relay = join(ctx.dir, "relay.sock");
      const display = await ctx.compositor();
      const first = await ctx.daemon(dataDir);
      const prompt = "Remember the blue notebook";
      await withChordRelay(relay, socket, async (trace, active) => {
        const desktop = await ctx.launch(["--dir", dataDir, "--native-chord", relay, "--url", deepLink(homeWorkspace)], display);
        const sent = trace.get("desktop")!;
        const received = trace.get("daemon")!;
        await waitFor("the live workspace and places hold", () =>
          observedFrame(sent, 2, [1], "places") && observedFrame(received, 2, [5]), desktop);
        await palette(ctx, display, "New chat");
        await waitFor("ribod allocated a durable conversation for the native window", () =>
          observedFrame(received, 2, [8], '"conversationId"'), desktop);
        await ctx.command(["wtype", "-s", "150", prompt], display);
        await press(ctx, display, "Return");
        await waitFor("the prompt actually reached the daemon", () =>
          observedFrame(sent, 2, [3], prompt), desktop);
        // No provider credentials are used. The user message is committed before model execution.
        await waitFor("ribod settled the local turn", () =>
          observedFrame(received, 2, [9], "error"), desktop);
        await stopDaemon(ctx, dataDir, first);
        await waitFor("the old native connection closed", () => active.size === 0, desktop);
        sent.length = 0;
        received.length = 0;
        const next = await ctx.daemon(dataDir);
        await waitFor("the native window requests fresh history after reconnecting", () =>
          observedFrame(sent, 2, [3], "chat.history"), desktop);
        await waitFor("the replacement daemon replies with the durable prompt", () =>
          observedFrame(received, 2, [8], prompt), desktop);
        await desktop.signalAndExpectExit("SIGTERM");
        await stopDaemon(ctx, dataDir, next);
      });
    });

    await run("the native rail renders a working mark while a conversation waits for ribod", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, server, display, sent, received }) => {
        await palette(ctx, display, "New chat");
        await waitFor("conversation allocated", () => observedFrame(received, 2, [8], '"conversationId"'), desktop);
        const prompt = "Check the notebook";
        await ctx.command(["wtype", "-s", "150", prompt], display);
        const rail = () => desktopFrame(ctx, desktop, display, "rail-status", 210, 125, 44, 180);
        const accentPixels = (frame: Buffer) => {
          let hits = 0;
          for (let i = 0; i < frame.length; i += 3) {
            if (frame[i + 2] > 170 && frame[i + 2] - frame[i] > 50) hits++;
          }
          return hits;
        };
        const idle = accentPixels(await rail());
        ok(server.proc.kill("SIGSTOP"), "pause the real daemon before it can finish the prompt");
        async function waitForAccent(label: string, check: (count: number) => boolean) {
          const deadline = performance.now() + exitMs;
          do {
            if (check(accentPixels(await rail()))) return;
          } while (performance.now() < deadline);
          throw new Error(`Timed out waiting for ${label}`);
        }
        try {
          await press(ctx, display, "Return");
          await waitFor("prompt queued to the paused daemon", () => observedFrame(sent, 2, [3], prompt), desktop);
          await waitForAccent("the rail's blue working mark", count => count >= idle + 10);
        } finally {
          ok(server.proc.kill("SIGCONT"), "resume the daemon for reaping");
        }
        await waitForAccent("the rail working mark to clear after settlement", count => count === idle);
      });
    });

    // Mega-Batch 6: native commands, real PTY input and WPE window lifecycles.
    type NativeSession = Parameters<Parameters<typeof nativePrefs>[2]>[0];

    function nativeStrip(ctx: DesktopCase, { desktop, display }: NativeSession, index: number) {
      return waitForRow(ctx, desktop, display, "selected workspace tab underline", 260, 48, 300,
        row => pixel(row, index)[2] > 170);
    }

    await run("choosing Settings closes the command menu and leaves its own sheet open [#1705]", async ctx => {
      await nativePrefs(ctx, { theme: "dark", sidebar_width_pt: 272 }, async session => {
        const { desktop, display, key, read } = session;
        await palette(ctx, display, "Open Files");
        const tab = await nativeStrip(ctx, session, 90);
        await palette(ctx, display, "Open Settings");
        await waitForRow(ctx, desktop, display, "settings sheet covers Files", 260, 48, 300, row => !row.equals(tab));
        await key("Right", "alt", "shift");
        equal(read().sidebar_width_pt, 272);
        await key("Escape");
        await waitForRow(ctx, desktop, display, "one dismissal uncovers Files", 260, 48, 300, row => row.equals(tab));
        await key("Right", "alt", "shift");
        await waitFor("sidebar shortcut works after the sheet closed", () => read().sidebar_width_pt === 288, desktop);
      });
    });

    await run("the opening chord closes the command menu and gives the composer its draft back [#1724]", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, display, sent, received }) => {
        await palette(ctx, display, "New chat");
        await waitFor("new chat reply", () => observedFrame(received, 2, [8], '"conversationId"'), desktop);
        await ctx.command(["wtype", "-s", "150", "Draft before search"], display);
        await press(ctx, display, "k", "ctrl");
        await ctx.command(["wtype", "-s", "150", "Open Files"], display);
        await press(ctx, display, "k", "ctrl");
        await ctx.command(["wtype", "-s", "150", " and after."], display);
        await press(ctx, display, "Return");
        await waitFor("original composer receives input after dismissal", () =>
          observedFrame(sent, 2, [3], "Draft before search and after."), desktop);
      });
    });

    await run("typing ranks Open Files ahead of commands with matching search terms [#1716]", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async session => {
        await palette(ctx, session.display, "Files");
        await nativeStrip(ctx, session, 90);
      });
    });

    await run("a command search with no results can be dismissed and followed by a valid command", async ctx => {
      await nativePrefs(ctx, { theme: "dark" }, async session => {
        const { desktop, display, key } = session;
        await key("k", "ctrl");
        await ctx.command(["wtype", "-s", "150", "opne chagnes"], display);
        await key("Return");
        await key("Escape");
        await key("k", "ctrl");
        await ctx.command(["wtype", "-s", "150", "Open Changes"], display);
        await key("Return");
        await waitForRow(ctx, desktop, display, "Changes is the only workspace pane tab",
          260, 48, 300, row => pixel(row, 90)[2] > 170 && pixel(row, 195)[2] < 170);
        await palette(ctx, display, "Open Files");
        await nativeStrip(ctx, session, 195);
      });
    });

    await run("native zoom steps up, down and resets from a compact saved preference [#1078]", async ctx => {
      await nativePrefs(ctx, { text_scale: "compact", sidebar_width_pt: 272, theme: "dark" },
        async ({ desktop, key, read }) => {
          for (const [shortcut, scale] of [["equal", "default"], ["equal", "large"], ["minus", "default"],
            ["minus", "compact"], ["0", "default"]]) {
            await key(shortcut, "ctrl");
            await waitFor("saved text size " + scale, () => read().text_scale === scale, desktop);
          }
          deepStrictEqual(read(), { ui_mode: "native", sidebar_width_pt: 272, text_scale: "default", theme: "dark" });
        });
    });

    await run("the collapsed desktop rail does not consume or save a sidebar resize", async ctx => {
      await nativePrefs(ctx, { sidebar_width_pt: 272, theme: "dark" }, async ({ desktop, display, key, read }) => {
        const row = (label: string, test: (pixels: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 132, 518, 100, test);
        const expanded = await row("original rail", () => true);
        await key("b", "ctrl");
        await row("rail collapsed", pixels => !pixels.equals(expanded));
        await key("Right", "alt", "shift");
        await key("b", "ctrl");
        await row("rail reopened at the original width", pixels => pixels.equals(expanded));
        equal(read().sidebar_width_pt, 272);
        await key("Right", "alt", "shift");
        await waitFor("resize applies to the expanded rail", () => read().sidebar_width_pt === 288, desktop);
      });
    });

    async function terminalCommand(ctx: DesktopCase, display: NodeJS.ProcessEnv, line: string) {
      await ctx.command(["wtype", "-s", "150", line], display);
      await press(ctx, display, "Return");
    }

    function artifact(ctx: DesktopCase, desktop: Running, name: string, contents: string) {
      const path = join(ctx.dir, name);
      return waitFor("the real PTY wrote " + name, () =>
        existsSync(path) && readFileSync(path, "utf8") === contents, desktop);
    }

    await run("the terminal shortcut spawns a shell and focuses its input [#6355]", async ctx => {
      await nativePrefs(ctx, {}, async ({ desktop, display, key }) => {
        await key("t", "ctrl");
        await terminalCommand(ctx, display, 'printf "%s" "$$" > ' + join(ctx.dir, "shell-pid"));
        const path = join(ctx.dir, "shell-pid");
        await waitFor("PTY child writes its PID", () => existsSync(path) && /^\d+$/.test(readFileSync(path, "utf8")), desktop);
        const pid = Number(readFileSync(path, "utf8"));
        ok(pid > 1 && pid !== desktop.pid);
        match(readFileSync("/proc/" + pid + "/stat", "utf8"), /^[0-9]+ \([^\n]+\) [A-Z] [0-9]+/);
        match(readlinkSync("/proc/" + pid + "/fd/0"), /^\/dev\/pts\/\d+$/);
      });
    });

    await run("a new terminal opens in the workspace working directory [#6354]", async ctx => {
      await nativePrefs(ctx, {}, async ({ desktop, display, key }) => {
        await key("t", "ctrl");
        await terminalCommand(ctx, display, "pwd > " + join(ctx.dir, "cwd"));
        await artifact(ctx, desktop, "cwd", ctx.env.HOME! + "\n");
      });
    });

    await run("terminal editing keeps Ctrl+U in the shell while Ctrl+= changes text size [#6365]", async ctx => {
      await nativePrefs(ctx, { text_scale: "default" }, async ({ desktop, display, key, read }) => {
        await key("t", "ctrl");
        await terminalCommand(ctx, display, "printf ready > " + join(ctx.dir, "ready"));
        await artifact(ctx, desktop, "ready", "ready");
        await ctx.command(["wtype", "-s", "150", "echo unwanted"], display);
        await key("u", "ctrl");
        await key("equal", "ctrl");
        await waitFor("text size shortcut works over terminal focus", () => read().text_scale === "large", desktop);
        await terminalCommand(ctx, display, "printf cleaned > " + join(ctx.dir, "edited"));
        await artifact(ctx, desktop, "edited", "cleaned");
      });
    });

    await run("hiding the terminal preserves the shell and its working state", async ctx => {
      await nativePrefs(ctx, {}, async ({ desktop, display, key }) => {
        await key("t", "ctrl");
        await terminalCommand(ctx, display, "marker=kept; printf ready > " + join(ctx.dir, "ready"));
        await artifact(ctx, desktop, "ready", "ready");
        await key("t", "ctrl", "shift");
        await key("t", "ctrl", "shift");
        await terminalCommand(ctx, display, 'printf "%s" "$marker" > ' + join(ctx.dir, "restored"));
        await artifact(ctx, desktop, "restored", "kept");
      });
    });

    await run("closing the terminal drawer gives keyboard input back to the chat composer", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, display, sent, received }) => {
        await palette(ctx, display, "New chat");
        await waitFor("new chat reply", () => observedFrame(received, 2, [8], '"conversationId"'), desktop);
        await press(ctx, display, "t", "ctrl");
        await terminalCommand(ctx, display, "printf terminal > " + join(ctx.dir, "terminal"));
        await artifact(ctx, desktop, "terminal", "terminal");
        await press(ctx, display, "t", "ctrl", "shift");
        await terminalCommand(ctx, display, "Review the notes from the terminal");
        await waitFor("composer sends the new input", () =>
          observedFrame(sent, 2, [3], "Review the notes from the terminal"), desktop);
      });
    });

    await run("the native composer receives its first keyboard input when a chat opens [#7166]", async ctx => {
      await withNativeWorkspace(ctx, homeWorkspace, async ({ desktop, display, sent, received }) => {
        await palette(ctx, display, "New chat");
        await waitFor("new chat reply", () => observedFrame(received, 2, [8], '"conversationId"'), desktop);
        await terminalCommand(ctx, display, "Café notes for tomorrow");
        await waitFor("daemon receives the complete Unicode draft", () =>
          observedFrame(sent, 2, [3], "Café notes for tomorrow"), desktop);
      });
    });

    await run("native Back removes a modal in place and the page acknowledges the replacement [#2956]", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect }) => {
        const base = await move("/?tab=notes");
        const modal = await move("/?tab=notes&modal=me/profile");
        await key("Left", "alt");
        const host = await expect("exact replace without the modal", e =>
          e.order > modal.order && e.message.kind === "host:navigate" && e.message.key === base.href);
        const route = await expect("route acknowledged without the modal", e =>
          e.order > modal.order && e.message.kind === "route" && e.href === base.href);
        equal(host.message.entry, "replace");
        equal(route.message.entry, "replace");
        equal(route.document, ready.document);
        equal(route.history, modal.history);
      });
    });

    await run("native Forward bracket restores a route while a WebKit text field is focused", async ctx => {
      await withLivePage(ctx, async ({ move, expect, key, ready, display }) => {
        const target = await move("/?tab=forward");
        await key("bracketleft", "ctrl");
        const back = await expect("Back while the field owns focus", e =>
          e.order > target.order && e.message.kind === "route" && e.href === ready.href);
        await key("bracketright", "ctrl");
        const forward = await expect("Forward while the field owns focus", e =>
          e.order > back.order && e.message.kind === "route" && e.href === target.href);
        equal(forward.document, ready.document);
        equal(forward.history, target.history);
        await ctx.command(["wtype", "-s", "150", "draft after Forward"], display);
        await expect("editor remains focused", e => e.order > forward.order &&
          e.message.kind === "draft-text" && e.message.key === "draft after Forward");
      }, textInputScript);
    });

    await run("a route of exactly 2048 code points reaches WPE and the next longer route does not [#2966]", async ctx => {
      await withLivePage(ctx, async ({ ready, move, key, expect, events }) => {
        const prefix = "/?title=";
        const boundary = prefix + "a".repeat(2048 - prefix.length);
        const arrived = await move(boundary);
        equal(arrived.document, ready.document);
        equal(arrived.history, ready.history + 1);
        await forward(ctx, deepLink(boundary + "b"));
        await key("j");
        const sample = await expect("page sampled after overlong route", e => e.message.kind === "route-boundary-sample");
        equal(sample.href, boundary);
        equal(sample.history, arrived.history);
        ok(!events.some(e => e.message.kind === "host:navigate" && e.message.key === boundary + "b"));
      }, `addEventListener("keydown", e => {
        if (e.key === "j") observe({ kind: "route-boundary-sample" });
      });`);
    });

    // Cage publishes wlroots' virtual pointer. Drive native widgets through
    // the compositor, using the same Wayland client library as wtype.
    let pointerBinary: string | undefined;
    const pointers = new WeakMap<DesktopCase, Running>();
    async function click(ctx: DesktopCase, display: NodeJS.ProcessEnv, x: number, y: number, button = 0x110) {
      if (!pointerBinary) {
        const source = join(root, "pointer.c");
        const binary = join(root, "pointer");
        writeFileSync(source, `
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <wayland-client.h>

static const struct wl_message pointer_requests[] = {
    { "motion", "uff", NULL },
    { "motion_absolute", "uuuuu", NULL },
    { "button", "uuu", NULL },
    { "axis", "uuf", NULL },
    { "frame", "", NULL }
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
    (void)version;
    struct wl_proxy **manager = data;
    if (strcmp(interface, manager_interface.name) == 0)
        *manager = wl_registry_bind(registry, name, &manager_interface, 1);
}

static void removed(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data;
    (void)registry;
    (void)name;
}

static void settle(struct wl_display *display) {
    wl_display_roundtrip(display);
    struct timespec delay = { .tv_nsec = 45000000 };
    nanosleep(&delay, NULL);
}

static uint32_t now_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint32_t)(now.tv_sec * 1000 + now.tv_nsec / 1000000);
}

int main(void) {
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) return 2;
    struct wl_registry *registry = wl_display_get_registry(display);
    struct wl_proxy *manager = NULL;
    const struct wl_registry_listener listener = { global, removed };
    wl_registry_add_listener(registry, &listener, &manager);
    if (wl_display_roundtrip(display) < 0 || !manager) {
        fputs("Cage virtual pointer manager unavailable\\n", stderr);
        wl_display_disconnect(display);
        return 3;
    }
    struct wl_proxy *pointer =
        wl_proxy_marshal_flags(manager, 0, &pointer_interface, 1, 0, NULL, NULL);
    // Let other clients bind the seat's new pointer before sending input.
    settle(display);
    uint32_t x, y, button;
    while (scanf("%u %u %u", &x, &y, &button) == 3) {
        wl_proxy_marshal_flags(pointer, 1, NULL, 1, 0, now_ms(), x, y, 1280u, 720u);
        wl_proxy_marshal_flags(pointer, 4, NULL, 1, 0);
        settle(display);
        if (button) {
            wl_proxy_marshal_flags(pointer, 2, NULL, 1, 0, now_ms(), button, 1u);
            wl_proxy_marshal_flags(pointer, 4, NULL, 1, 0);
            settle(display);
            wl_proxy_marshal_flags(pointer, 2, NULL, 1, 0, now_ms(), button, 0u);
            wl_proxy_marshal_flags(pointer, 4, NULL, 1, 0);
            settle(display);
        }
        puts("clicked");
        fflush(stdout);
    }
    wl_proxy_destroy(pointer);
    wl_proxy_destroy(manager);
    wl_registry_destroy(registry);
    wl_display_disconnect(display);
    return 0;
}
`);
        await ctx.command([process.env.BLOOD_CC || "cc", source, "-lwayland-client", "-o", binary], display);
        pointerBinary = binary;
      }
      let pointer = pointers.get(ctx);
      if (!pointer) {
        pointer = ctx.start([pointerBinary], display, "pipe");
        pointers.set(ctx, pointer);
        pointer.proc.stdin!.on("error", () => {
          // The write callback reports failures to the test.
        });
      }
      const progress = pointer.stdout.length;
      const input = pointer.proc.stdin!;
      await within(new Promise<void>((done, fail) => {
        input.write(`${x} ${y} ${button}\n`, error => error ? fail(error) : done());
      }), exitMs, "send pointer input");
      await waitFor("Cage dispatched the click", () => pointer.stdout.length > progress, pointer, exitMs);
    }

    await run("a data URL export preserves its JSON bytes and opens the Downloads list [#11832]", async ctx => {
      const content = JSON.stringify({ "commands.open": "Ctrl+K" }) + "\n";
      await withLivePage(ctx, async ({ desktop, display, key, expect }) => {
        const first = await expect("initial titlebar geometry", e => e.message.kind === "host:hello");
        ok(!first.message.values!.regions.some(region => region.id === "downloads"));
        await key("j");
        const path = join(ctx.env.HOME!, "Downloads/pi-keys.json");
        await waitFor("keyboard data URL written to disk", () =>
          existsSync(path) && readFileSync(path, "utf8") === content, desktop);
        const values = await expect("toolbar exposes Downloads", e => e.message.kind === "host:values" &&
          e.message.values!.regions.some(region => region.id === "downloads"));
        const region = values.message.values!.regions.find(item => item.id === "downloads")!;
        const x = Math.min(region.x - 95, values.viewport - 140);
        const row = (label: string, test: (pixels: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, x, 106, 130, test);
        const closed = await row("original page", () => true);
        await key("l", "ctrl", "alt");
        await row("download list opened by shortcut", pixels => !pixels.equals(closed));
        await click(ctx, display, Math.floor(region.x + region.width / 2), Math.floor(region.y + region.height / 2));
        await row("download list closed by toolbar button", pixels => pixels.equals(closed));
      }, `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        const link = document.createElement("a");
        link.href = "data:application/json," + encodeURIComponent(${JSON.stringify(content)});
        link.download = "pi-keys.json";
        document.body.append(link);
        link.click();
        link.remove();
      });`);
    });

    await run("numbered download destinations preserve a file already in Downloads", async ctx => {
      const downloads = join(ctx.env.HOME!, "Downloads");
      mkdirSync(downloads);
      const original = join(downloads, "report.txt");
      writeFileSync(original, "original report");
      await withLivePage(ctx, async ({ desktop, key, ready, move }) => {
        await key("j");
        await expectDownload(ctx, desktop, "report 2.txt");
        equal(readFileSync(original, "utf8"), "original report");
        equal((await move("/?after=report")).document, ready.document);
      }, downloadScript("report.txt"));
    });

    await run("an HTTP download with an empty filename uses the resource basename", async ctx => {
      const webDir = join(ctx.dir, "web");
      mkdirSync(webDir);
      writeFileSync(join(webDir, "report.bin"), exportText);
      await withLivePage(ctx, async ({ desktop, key, move, ready }) => {
        // The real daemon serves the binary resource. An anchor without a
        // download name lets WebKit take the name from the HTTP resource.
        await key("j");
        await expectDownload(ctx, desktop, "report.bin");
        equal((await move("/?export=saved")).document, ready.document);
      }, `addEventListener("keydown", e => {
        if (e.key !== "j") return;
        const link = document.createElement("a");
        link.href = "/report.bin";
        link.download = "";
        document.body.append(link);
        link.click();
        link.remove();
      });`);
    });

    await run("Wayland toolbar buttons and the keyboard traverse the same WPE routes [#11834]", async ctx => {
      await withLivePage(ctx, async ({ ready, key, move, expect, display }) => {
        const first = await move("/?tab=settings");
        const next = await move("/?tab=shortcuts");
        await click(ctx, display, 23, 22);
        const back = await expect("toolbar Back reaches settings", e =>
          e.order > next.order && e.message.kind === "route" && e.href === first.href);
        await click(ctx, display, 56, 22);
        const forward = await expect("toolbar Forward reaches shortcuts", e =>
          e.order > back.order && e.message.kind === "route" && e.href === next.href);
        await click(ctx, display, 96, 22);
        const home = await expect("toolbar Home opens root", e =>
          e.order > forward.order && e.message.kind === "route" && e.href === "/");
        await key("Left", "alt");
        const restored = await expect("keyboard Back uses the same history", e =>
          e.order > home.order && e.message.kind === "route" && e.href === next.href);
        for (const event of [back, forward, home, restored]) equal(event.document, ready.document);
        equal(home.history, next.history + 1);
      });
    });

    await run("the native Downloads Clear button removes the finished row and preserves the file", async ctx => {
      await withLivePage(ctx, async ({ desktop, key, expect, display, ready, move }) => {
        await key("j");
        await expectDownload(ctx, desktop, "clear-export.txt");
        const shown = await expect("Downloads control present", e => e.message.kind === "host:values" &&
          e.message.values!.regions.some(region => region.id === "downloads"));
        const button = shown.message.values!.regions.find(region => region.id === "downloads")!;
        const x = Math.floor(button.x - 80);
        const sample = (label: string, test: (row: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, x, 106, 130, test);
        const closed = await sample("popover closed", () => true);
        await click(ctx, display, Math.floor(button.x + button.width / 2), Math.floor(button.y + button.height / 2));
        await sample("Downloads opened by its toolbar button", row => !row.equals(closed));
        await click(ctx, display, 1235, 68);
        await expect("Downloads control gone after Clear", e => e.order > shown.order &&
          e.message.kind === "host:values" && !e.message.values!.regions.some(region => region.id === "downloads"));
        equal((await move("/?after=clear")).document, ready.document);
        equal(readFileSync(join(ctx.env.HOME!, "Downloads/clear-export.txt"), "utf8"), exportText);
      }, downloadScript("clear-export.txt"));
    });

    await run("Wayland keyboard input submits replacement text from a native WebKit prompt", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, key, expect, ready }) => {
        const snapshot = (label: string, test: (row: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 560, 360, 160, test);
        const before = await snapshot("page before prompt", () => true);
        await key("j");
        await snapshot("native prompt appeared", row => !row.equals(before));
        await click(ctx, display, 640, 151);
        await key("a", "ctrl");
        await ctx.command(["wtype", "-s", "150", "Résumé reviewed"], display);
        await key("Return");
        const result = await expect("page receives new prompt text", e => e.message.kind === "edited-prompt");
        equal(result.document, ready.document);
        equal(result.message.key, "Résumé reviewed");
      }, `addEventListener("keydown", e => {
        if (e.key === "j") observe({ kind: "edited-prompt", key: prompt("Title", "Draft") });
      });`);
    });

    await run("a modal alert consumes its confirmation keys without typing into the page underneath", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, key, expect, events }) => {
        const snapshot = (label: string, test: (row: Buffer) => boolean) =>
          waitForRow(ctx, desktop, display, label, 560, 360, 160, test);
        await ctx.command(["wtype", "-s", "150", "original draft"], display);
        const draft = await expect("initial input", e => e.message.kind === "draft-text" &&
          e.message.key === "original draft");
        const before = await snapshot("page before alert", () => true);
        await key("F2");
        await snapshot("native dialog drawn", row => !row.equals(before));
        await key("x");
        await key("Return");
        const result = await expect("alert returns to its original editor", e => e.message.kind === "alert-draft");
        equal(result.message.key, "original draft");
        ok(!events.some(e => e.message.kind === "draft-text" && e.order > draft.order && e.order < result.order));
        await ctx.command(["wtype", "-s", "150", " kept"], display);
        await expect("editor handles keys again", e => e.message.kind === "draft-text" &&
          e.message.key === "original draft kept");
      }, textInputScript + `
addEventListener("keydown", e => {
  if (e.key !== "F2") return;
  alert("Confirm before editing");
  observe({ kind: "alert-draft", key: document.querySelector("#draft").value });
});`);
    });

    await run("a WPE settings reload keeps Back and creates a new editor document [#11835]", async ctx => {
      await withLivePage(ctx, async ({ display, desktop, move, key, expect, ready }) => {
        const settings = await move("/?settings=keyboard");
        await ctx.command(["wtype", "-s", "150", "temporary shortcut search"], display);
        await expect("search draft in the original settings visit", e => e.message.kind === "draft-text" &&
          e.message.key === "temporary shortcut search");
        await key("r", "ctrl");
        const reloaded = await expect("settings reloaded by the native shortcut", e => e.message.kind === "ready" &&
          e.document !== settings.document && e.href === settings.href);
        await ctx.command(["wtype", "-s", "150", "fresh"], display);
        await expect("reload starts with no old draft", e => e.document === reloaded.document &&
          e.message.kind === "draft-text" && e.message.key === "fresh");
        await key("Left", "alt");
        await expect("Back leaves settings in the new document", e => e.document === reloaded.document &&
          e.message.kind === "route" && e.href === ready.href);
        desktop.assertRunning();
      }, textInputScript);
    });

    await run("a WebKit route arrival keeps the body focus set by the page [#804]", async ctx => {
      await withLivePage(ctx, async ({ key, ready, move, expect }) => {
        const view = await move("/?tab=views");
        await key("j", "alt");
        const focused = await expect("script-focused body owns the keyboard", e => e.message.kind === "body-focused");
        equal(focused.message.key, "BODY");
        await forward(ctx, deepLink("/?modal=me/profile&tab=views"));
        const route = await expect("modal arrived above the body-focused view", e =>
          e.order > view.order && e.message.kind === "route" && e.href === "/?tab=views&modal=me/profile");
        await key("k");
        const after = await expect("keyboard goes to the original body", e =>
          e.order > route.order && e.message.kind === "body-key");
        equal(after.document, ready.document);
        equal(after.message.key, "BODY");
      }, textInputScript + `
addEventListener("keydown", e => {
  if (e.key === "j" && e.altKey) {
    document.body.tabIndex = -1;
    document.body.focus();
    observe({ kind: "body-focused", key: document.activeElement.tagName });
  }
  if (e.key === "k") observe({ kind: "body-key", key: e.target.tagName });
});`);
    });

    await run("a script navigation to another origin leaves the local WPE document in place", async ctx => {
      let requests = 0;
      const other = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch() {
          requests++;
          return new Response("<title>Another origin</title>", { headers: { "content-type": "text/html" } });
        },
      });
      try {
        await withLivePage(ctx, async ({ ready, expect, key, move }) => {
          await expect("page attempted navigation outside its Pi", e => e.message.kind === "external-attempt");
          await key("j");
          const sample = await expect("old document keeps keyboard focus", e => e.message.kind === "external-fence");
          equal(sample.document, ready.document);
          equal(sample.href, ready.href);
          equal(requests, 0);
          equal((await move("/?after=external")).document, ready.document);
        }, `
addEventListener("load", () => {
  observe({ kind: "external-attempt" });
  setTimeout(() => { location.href = ${JSON.stringify(other.url.href)}; }, 0);
});
addEventListener("keydown", e => { if (e.key === "j") observe({ kind: "external-fence" }); });`);
      } finally {
        other.stop(true);
      }
    });

    await run("the first WebKit address includes the deep link given before the window opens", async ctx => {
      const { dataDir, server } = await localWebDaemon(ctx, "cold-route");
      const webDir = join(ctx.dir, "web");
      writeFileSync(join(webDir, "probe.js"), 'document.title = "Cold route " + location.pathname + location.search;');
      const display = await ctx.compositor();
      const route = "/?tab=shortcuts&modal=me/preferences";
      const desktop = await ctx.launch(["--dir", dataDir, "--webview", "--shm", "--url", deepLink(route)], display);
      await pageTitle(desktop, "Cold route " + route);
      ok(!desktop.stderr.includes('set_title("Cold route /")'));
      await desktop.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, dataDir, server);
    });

    await run("a Pi path alias reopens the same WPE store while another data directory stays separate [#11765]", async ctx => {
      const first = await localWebDaemon(ctx, "original-profile");
      const secondDir = join(ctx.dir, "second");
      const secondContext = { ...ctx, dir: secondDir, env: isolatedEnv(secondDir) };
      const second = await localWebDaemon(secondContext, "second-profile");
      const display = await ctx.compositor();
      const other = { ...display, XDG_RUNTIME_DIR: secondContext.env.XDG_RUNTIME_DIR };
      const desktop = await ctx.launch(["--dir", first.dataDir, "--webview", "--shm"], display);
      const otherDesktop = await ctx.launch(["--dir", second.dataDir, "--webview", "--shm"], other);
      await pageTitle(desktop, "original-profile-visit-1");
      await pageTitle(otherDesktop, "second-profile-visit-1");
      await otherDesktop.signalAndExpectExit("SIGTERM");
      await press(ctx, display, "r", "ctrl");
      await pageTitle(desktop, "original-profile-visit-2");
      ok(!desktop.stderr.includes("second-profile-visit-"));
      await desktop.signalAndExpectExit("SIGTERM");
      const alias = join(ctx.dir, "alias");
      symlinkSync(first.dataDir, alias, "dir");
      const reopened = await ctx.launch(["--dir", alias, "--webview", "--shm"], display);
      await pageTitle(reopened, "original-profile-visit-3");
      ok(!reopened.stderr.includes("original-profile-visit-1"));
      await reopened.signalAndExpectExit("SIGTERM");
      await stopDaemon(ctx, first.dataDir, first.server);
      await stopDaemon(secondContext, second.dataDir, second.server);
    });

    // The stock headless output is 1280×720 at scale 1. In the default native
    // layout the Files tree starts at x=260, and its rows below the tab strip
    // start at y=123. Each row is 28px tall with one pixel between rows.
    async function filesWorkspace(
      ctx: DesktopCase, files: Record<string, string>, check: (session: NativeSession) => Promise<void>,
    ) {
      for (const [file, contents] of Object.entries(files)) {
        const path = join(ctx.env.HOME!, file);
        mkdirSync(resolve(path, ".."), { recursive: true });
        writeFileSync(path, contents);
      }
      await nativePrefs(ctx, { theme: "dark" }, async session => {
        await palette(ctx, session.display, "Open Files");
        await nativeStrip(ctx, session, 90);
        await check(session);
      });
    }

    async function filesRegion(ctx: DesktopCase, { desktop, display }: NativeSession,
      label: string, region: readonly [number, number, number, number], test: (frame: Buffer) => boolean) {
      const deadline = performance.now() + startupMs;
      do {
        const frame = await desktopFrame(ctx, desktop, display, "files-region", ...region);
        if (test(frame)) return frame;
      } while (performance.now() < deadline);
      throw new Error("Timed out waiting for " + label + "\n" + desktop.output());
    }

    function countLightPixels(frame: Buffer) {
      let count = 0;
      for (let i = 0; i < frame.length; i += 3) {
        if (frame[i] > 105 && frame[i + 1] > 105 && frame[i + 2] > 105) count++;
      }
      return count;
    }

    const markdown = "# Release notes\n\n## Changes\n\nThe new native viewer keeps the footer visible.\n";
    const treeLabel = [299, 123, 138, 23] as const;
    const previewBody = [527, 115, 400, 115] as const;
    const previewFooter = [527, 690, 480, 25] as const;

    async function openFirstFile(ctx: DesktopCase, session: NativeSession) {
      await filesRegion(ctx, session, "file name rendered in the tree", treeLabel, frame => countLightPixels(frame) > 20);
      await click(ctx, session.display, 330, 135);
      return filesRegion(ctx, session, "file contents rendered", previewBody, frame => countLightPixels(frame) > 120);
    }

    await run("a Markdown file opens rendered and can switch to its numbered source [#2218]", async ctx => {
      await filesWorkspace(ctx, { "notes.md": markdown }, async session => {
        const rendered = await openFirstFile(ctx, session);
        const footer = await filesRegion(ctx, session, "size and type footer", previewFooter, frame => countLightPixels(frame) > 25);
        await click(ctx, session.display, 1240, 99);
        const source = await filesRegion(ctx, session, "source has a different body", previewBody, frame =>
          !frame.equals(rendered) && countLightPixels(frame) > 120);
        await filesRegion(ctx, session, "source gutter contains line numbers", [531, 118, 22, 100],
          frame => countLightPixels(frame) > 12);
        await filesRegion(ctx, session, "same size and type footer after switching", previewFooter,
          frame => frame.equals(footer));
        await click(ctx, session.display, 1177, 99);
        await filesRegion(ctx, session, "original rendered Markdown", previewBody,
          frame => frame.equals(rendered) && !frame.equals(source));
      });
    });

    await run("native Files Refresh rereads changed content of the selected file", async ctx => {
      await filesWorkspace(ctx, { "notes.txt": "Release notes for the native file viewer.\nMore notes.\n" }, async session => {
        const initial = await openFirstFile(ctx, session);
        const facts = await filesRegion(ctx, session, "original file metadata", previewFooter,
          frame => countLightPixels(frame) > 25);
        writeFileSync(join(ctx.env.HOME!, "notes.txt"), "A longer note saved to disk outside the desktop file browser.\nA third point.\n");
        await click(ctx, session.display, 460, 102);
        await filesRegion(ctx, session, "new source bytes rendered in the existing viewer", previewBody,
          frame => !frame.equals(initial) && countLightPixels(frame) > 120);
        await filesRegion(ctx, session, "updated size in the existing footer", previewFooter,
          frame => !frame.equals(facts) && countLightPixels(frame) > 25);
      });
    });

    await run("folding an expanded native directory keeps its open file visible [#2254]", async ctx => {
      await filesWorkspace(ctx, { "docs/plan.txt": "The plan still appears after folding the folder.\nReview next steps.\n" },
        async session => {
          await filesRegion(ctx, session, "directory label", treeLabel, frame => countLightPixels(frame) > 15);
          const child = [308, 151, 150, 24] as const;
          const expanded = await filesRegion(ctx, session, "selected file's parent is expanded", child,
            frame => countLightPixels(frame) > 15);
          await click(ctx, session.display, 350, 164);
          const body = await filesRegion(ctx, session, "nested file body", previewBody, frame => countLightPixels(frame) > 120);
          await click(ctx, session.display, 330, 135);
          await filesRegion(ctx, session, "nested row removed by folding", child,
            frame => !frame.equals(expanded) && countLightPixels(frame) === 0);
          await filesRegion(ctx, session, "same open preview after folding", previewBody, frame => frame.equals(body));
        });
    });

    await run("Show hidden files refreshes the real tree while preserving a visible file's preview", async ctx => {
      await filesWorkspace(ctx, {
        ".cache-state": "local app state",
        "notes.txt": "These notes stay open while the file visibility changes.\n",
      }, async session => {
        const body = await openFirstFile(ctx, session);
        const second = [299, 151, 138, 24] as const;
        const hidden = await filesRegion(ctx, session, "hidden path is excluded initially", second,
          frame => countLightPixels(frame) === 0);
        await click(ctx, session.display, 348, 705);
        await filesRegion(ctx, session, "tree gains a second row", second, frame => countLightPixels(frame) > 15);
        await filesRegion(ctx, session, "visible file keeps its preview", previewBody, frame => frame.equals(body));
        await click(ctx, session.display, 348, 705);
        await filesRegion(ctx, session, "the additional row disappears", second, frame => frame.equals(hidden));
      });
    });

    await run("Refresh shows a file created on disk after the native Files pane opened", async ctx => {
      await filesWorkspace(ctx, { "notes.txt": "The first project file" }, async session => {
        await filesRegion(ctx, session, "initial tree has notes", treeLabel, frame => countLightPixels(frame) > 15);
        const second = [299, 151, 138, 24] as const;
        await filesRegion(ctx, session, "initial tree has one row", second, frame => countLightPixels(frame) === 0);
        writeFileSync(join(ctx.env.HOME!, "review.txt"), "Fresh review added while Ribo is running.\nSecond line.\n");
        await click(ctx, session.display, 470, 98);
        await filesRegion(ctx, session, "new row from the refreshed filesystem", second, frame => countLightPixels(frame) > 15);
        await click(ctx, session.display, 345, 164);
        await filesRegion(ctx, session, "newly created file opens in the viewer", previewBody,
          frame => countLightPixels(frame) > 120);
      });
    });

    await run("a second file replaces the pending native viewer while Files stays available", async ctx => {
      await filesWorkspace(ctx, {
        "a.txt": "The first file uses concise lines.\nLine two.\n",
        "b.txt": "The second file has distinctly different text and more characters.\n\nMore text below.\n",
      }, async session => {
        const one = await openFirstFile(ctx, session);
        await click(ctx, session.display, 348, 164);
        const two = await filesRegion(ctx, session, "replacement file body", previewBody,
          frame => !frame.equals(one) && countLightPixels(frame) > 120);
        await click(ctx, session.display, 350, 62);
        await nativeStrip(ctx, session, 90);
        await click(ctx, session.display, 430, 62);
        await filesRegion(ctx, session, "same second file when its tab is reselected", previewBody, frame => frame.equals(two));
      });
    });

    await run("the terminal pane's New button focuses a separate shell and keeps the first session [#6320]", async ctx => {
      await nativePrefs(ctx, {}, async ({ desktop, display, key }) => {
        await key("t", "ctrl");
        await terminalCommand(ctx, display, 'marker=first; printf "%s" "$$" > ' + join(ctx.dir, "first"));
        const first = join(ctx.dir, "first");
        await waitFor("first shell PID", () => existsSync(first) && /^\d+$/.test(readFileSync(first, "utf8")), desktop);
        const firstPid = Number(readFileSync(first, "utf8"));
        // With the first drawer open, the new-session button starts another PTY.
        await click(ctx, display, 1263, 548);
        await terminalCommand(ctx, display, 'printf "%s:%s" "$$" "$marker" > ' + join(ctx.dir, "second"));
        const second = join(ctx.dir, "second");
        await waitFor("second shell PID and environment", () =>
          existsSync(second) && /^\d+:$/.test(readFileSync(second, "utf8")), desktop);
        const secondPid = Number(readFileSync(second, "utf8").split(":")[0]);
        ok(firstPid !== secondPid);
        ok(existsSync("/proc/" + firstPid));
        for (const pid of [firstPid, secondPid]) match(readlinkSync("/proc/" + pid + "/fd/0"), /^\/dev\/pts\/\d+$/);
      });
    });

    await run("a same-origin WebKit iframe does not receive the main page bridge [#11742]", async ctx => {
      const webDir = join(ctx.dir, "web");
      mkdirSync(webDir);
      writeFileSync(join(webDir, "child.html"),
        "<!doctype html><title>Embedded file viewer</title><p>Project README preview</p>");
      await withLivePage(ctx, async ({ desktop, ready, expect, move }) => {
        const child = await expect("same-origin child document loaded", e => e.message.kind === "child-rendered");
        equal(child.document, ready.document);
        equal(child.href, ready.href);
        equal(child.message.key, "false");
        await pageTitle(desktop, "Parent file viewer");
        const next = await move("/?tab=main");
        equal(next.history, ready.history + 1);
        ok(!desktop.stderr.includes('set_title("Embedded file viewer")'));
      }, `
addEventListener("DOMContentLoaded", () => {
  const frame = document.createElement("iframe");
  frame.name = "readme-preview";
  frame.addEventListener("load", () => {
    if (frame.contentDocument?.title !== "Embedded file viewer") return;
    const bridge = frame.contentWindow.webkit?.messageHandlers?.piHost;
    bridge?.postMessage({ kind: "route", version: 1, key: "/?from=child", entry: "push", title: frame.contentDocument.title });
    observe({ kind: "child-rendered", key: String(!!bridge) });
  });
  frame.src = "/child.html";
  document.body.append(frame);
});`, "Parent file viewer");
    });

    await run("a WebKit multi-file chooser cancellation keeps its input empty and returns focus", async ctx => {
      await withLivePage(ctx, async ({ ready, key, expect, display }) => {
        await key("Return");
        const cancelled = await expect("native multi-file selection cancelled", e => e.message.kind === "multi-cancel");
        equal(cancelled.document, ready.document);
        equal(cancelled.message.key, "0");
        await key("Tab");
        await ctx.command(["wtype", "-s", "150", "notes after cancelling"], display);
        await expect("focus flows back to the adjacent editor", e => e.message.kind === "after-selection" &&
          e.message.key === "notes after cancelling");
      }, `addEventListener("DOMContentLoaded", () => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.addEventListener("cancel", () => observe({ kind: "multi-cancel", key: String(input.files.length) }));
        const editor = document.createElement("input");
        editor.addEventListener("input", () => observe({ kind: "after-selection", key: editor.value }));
        document.body.append(input, editor);
        input.focus();
      });`);
    });

    await run("a WPE draft survives opening a second Wayland window and returning to the first", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, key, ready, expect }) => {
        await ctx.command(["wtype", "-s", "150", "first window"], display);
        await expect("first window's draft populated", e =>
          e.message.kind === "draft-text" && e.message.key === "first window");
        await key("n", "ctrl");
        const second = await expect("the other window starts its own WPE document", e =>
          e.document !== ready.document && e.message.kind === "ready");
        await ctx.command(["wtype", "-s", "150", "independent"], display);
        await expect("the new window owns its own draft", e => e.document === second.document &&
          e.message.kind === "draft-text" && e.message.key === "independent");
        await key("w", "ctrl");
        await waitFor("the second toplevel destroyed", () =>
          /xdg_toplevel[#@]\d+\.destroy\(/.test(desktop.stderr), desktop);
        await ctx.command(["wtype", "-s", "150", " still here"], display);
        await expect("the original window resumes editing its own draft", e => e.document === ready.document &&
          e.message.kind === "draft-text" && e.message.key === "first window still here");
      }, textInputScript);
    });
    // Exercise the real WPE navigation callbacks with trusted Wayland clicks.
    // The fallback launcher records arguments without starting a browser.
    async function withExternalOpen(ctx: DesktopCase, check: (page: Parameters<Parameters<typeof withLivePage>[1]>[0],
      calls: () => string[]) => Promise<void>) {
      const bus = await ctx.command(["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus",
        "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.NameHasOwner",
        "org.freedesktop.portal.Desktop"], ctx.env);
      equal(bus.stdout.trim(), "(false,)", "External-open fallback requires a session without a portal");
      const bin = join(ctx.dir, "bin");
      const log = join(ctx.dir, "external-uris");
      mkdirSync(bin);
      writeFileSync(join(bin, "xdg-open"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$RIBO_E2E_EXTERNAL_URIS"\n',
        { mode: 0o755 });
      ctx.env.PATH = bin + ":" + ctx.env.PATH;
      ctx.env.RIBO_E2E_EXTERNAL_URIS = log;
      const calls = () => existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
      await withLivePage(ctx, async page => {
        await page.expect("external-open controls installed", e => e.message.kind === "external-controls");
        await check(page, calls);
        equal(/CRITICAL[^\n]*(display property|WebKitWebView)/i.test(page.desktop.stderr), false, page.desktop.output());
      }, `
addEventListener("DOMContentLoaded", () => {
  const controls = [
    ["https://auth.openai.com/authorize?case=link", "_blank", "noopener"],
    [() => {
      const popup = window.open("about:blank", "_blank");
      if (popup) popup.location.href = "https://auth.openai.com/authorize?case=blank";
    }],
    [() => window.open("https://example.com/oauth", "_blank")],
    ["mailto:plain@example.com"],
    ["mailto:blank@example.com", "_blank"],
    ["x-another-app://open", "_blank"],
    ["file:///etc/hostname", "_blank"],
  ];
  controls.forEach(([action, target, rel], index) => {
    const control = document.createElement(typeof action === "string" ? "a" : "button");
    Object.assign(control.style, { position: "fixed", left: "110px", top: (100 + index * 50) + "px" });
    control.textContent = "Open " + index;
    if (typeof action === "string") Object.assign(control, { href: action, target: target || "", rel: rel || "" });
    control.addEventListener("click", event => {
      observe({ kind: "external-click", key: index + ":" + event.isTrusted });
      if (typeof action === "function") action();
    });
    document.body.append(control);
  });
  observe({ kind: "external-controls" });
  if (navigator.userActivation?.isActive) throw new Error("Unexpected user activation");
  window.open("https://example.com/unsolicited", "_blank");
  observe({ kind: "unsolicited-open" });
});`);
    }

    await run("[J1] trusted links and OAuth popups open externally once and leave the Pi visible", async ctx => {
      await withExternalOpen(ctx, async ({ desktop, display, expect, ready, move }, calls) => {
        const expected = ["https://auth.openai.com/authorize?case=link",
          "https://auth.openai.com/authorize?case=blank", "https://example.com/oauth"];
        await expect("unsolicited popup attempted before any input", e => e.message.kind === "unsolicited-open");
        for (const [index, url] of expected.entries()) {
          await click(ctx, display, 128, 109 + index * 50);
          await expect("trusted popup activation", e => e.message.kind === "external-click" &&
            e.message.key === index + ":true");
          await waitFor(`xdg-open for ${url}`, () => calls().includes(url), desktop, exitMs);
        }
        equal((await move("/?after=oauth")).document, ready.document);
        deepStrictEqual(calls(), expected);
      });
    });

    await run("[J2] clicked file and custom-scheme links and unsolicited popups never reach xdg-open", async ctx => {
      await withExternalOpen(ctx, async ({ display, expect, ready, move }, calls) => {
        await expect("popup attempted without activation", e => e.message.kind === "unsolicited-open");
        for (const index of [5, 6]) {
          await click(ctx, display, 128, 109 + index * 50);
          await expect("trusted click on blocked scheme", e => e.message.kind === "external-click" &&
            e.message.key === index + ":true");
        }
        equal((await move("/?after=blocked-links")).document, ready.document);
        deepStrictEqual(calls(), []);
      });
    });

    await run("[J3] plain and blank-target mailto links open externally once each", async ctx => {
      await withExternalOpen(ctx, async ({ desktop, display, expect, ready, move }, calls) => {
        const expected = ["mailto:plain@example.com", "mailto:blank@example.com"];
        await expect("unsolicited popup attempted before any input", e => e.message.kind === "unsolicited-open");
        for (const [index, uri] of expected.entries()) {
          await click(ctx, display, 128, 109 + (index + 3) * 50);
          await waitFor(`xdg-open for ${uri}`, () => calls().includes(uri), desktop, exitMs);
        }
        equal((await move("/?after=mailto")).document, ready.document);
        deepStrictEqual(calls(), expected);
      });
    });

    await run("[J5] a shown Pi rejects the signed-in document and cross-origin top-level navigation", async ctx => {
      const requests: string[] = [];
      const other = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request) {
          requests.push(request.url);
          return new Response("Unexpected navigation");
        },
      });
      try {
        await withLivePage(ctx, async ({ ready, key, expect, move, events }) => {
          const next = await move("/?tab=before-navigation");
          for (const [trigger, fence] of [["j", "signed-in"], ["k", "other-origin"]]) {
            await key(trigger);
            const probe = await expect(`attempted ${fence} navigation`, e => e.message.kind === fence);
            equal(probe.document, ready.document);
            await key("l");
            const sample = await expect("original page still responds after " + fence, e =>
              e.order > probe.order && e.message.kind === "navigation-sample");
            equal(sample.document, ready.document);
            equal(sample.href, next.href);
            equal(sample.history, next.history);
          }
          await key("Left", "alt");
          const back = await expect("native Back returns to the Pi root", e =>
            e.order > next.order && e.message.kind === "route" && e.href === ready.href);
          equal(back.document, ready.document);
          await key("Left", "alt");
          await key("l");
          const root = await expect("Back stops at root", e =>
            e.order > back.order && e.message.kind === "navigation-sample");
          equal(root.href, ready.href);
          deepStrictEqual([...new Set(events.map(e => e.document))], [ready.document]);
          deepStrictEqual(requests, []);
        }, `
addEventListener("keydown", e => {
  if (e.key === "j") {
    observe({ kind: "signed-in" });
    location.assign("/_pi-roam/signed-in");
  }
  if (e.key === "k") {
    observe({ kind: "other-origin" });
    location.href = ${JSON.stringify(other.url.href)};
  }
  if (e.key === "l") observe({ kind: "navigation-sample" });
});`);
      } finally {
        other.stop(true);
      }
    });

    await run("[J6] page appearance drives WPE, Wayland chrome and the loading cover under a light portal", async ctx => {
      const source = join(ctx.dir, "settings.c");
      const binary = join(ctx.dir, "settings-portal");
      writeFileSync(source, `
#include <gio/gio.h>

static void read_setting(GDBusConnection *bus, const gchar *sender, const gchar *path,
                         const gchar *interface, const gchar *method, GVariant *parameters,
                         GDBusMethodInvocation *call, gpointer data) {
    const gchar *ns, *key;
    g_variant_get(parameters, "(&s&s)", &ns, &key);
    if (g_str_equal(ns, "org.freedesktop.appearance") && g_str_equal(key, "color-scheme")) {
        g_dbus_method_invocation_return_value(call, g_variant_new("(v)", g_variant_new_uint32(2)));
    } else {
        g_dbus_method_invocation_return_dbus_error(call, "org.freedesktop.portal.Error.NotFound", key);
    }
}

int main(void) {
    static const char xml[] = "<node><interface name='org.freedesktop.portal.Settings'>"
        "<method name='ReadOne'><arg type='s' direction='in'/><arg type='s' direction='in'/>"
        "<arg type='v' direction='out'/></method></interface></node>";
    const GDBusInterfaceVTable methods = { .method_call = read_setting };
    GDBusConnection *bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
    GDBusNodeInfo *info = g_dbus_node_info_new_for_xml(xml, NULL);
    if (!bus || !info || !g_dbus_connection_register_object(bus, "/org/freedesktop/portal/desktop",
        info->interfaces[0], &methods, NULL, NULL, NULL)) return 2;
    GVariant *name = g_dbus_connection_call_sync(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus",
        "org.freedesktop.DBus", "RequestName", g_variant_new("(su)", "org.freedesktop.portal.Desktop", 4),
        G_VARIANT_TYPE("(u)"), G_DBUS_CALL_FLAGS_NONE, 3000, NULL, NULL);
    guint result = 0;
    if (name) g_variant_get(name, "(u)", &result);
    if (result != 1) return 3;
    g_print("ready\\n");
    g_main_loop_run(g_main_loop_new(NULL, FALSE));
    return 0;
}
`);
      const flags = await ctx.command(["pkg-config", "--cflags", "--libs", "gio-2.0"], ctx.env);
      await ctx.command([process.env.BLOOD_CC || "cc", source, "-o", binary, ...flags.stdout.trim().split(/\s+/)], ctx.env);
      const portal = ctx.start([binary], ctx.env);
      await waitFor("light appearance portal owns its bus name", () => portal.stdout === "ready\n", portal);
      await withLivePage(ctx, async ({ desktop, display, ready, expect, key }) => {
        const chrome = (dark: boolean) => waitForRow(ctx, desktop, display, "the native titlebar", 91, 14, 1,
          row => dark ? row[0] < 70 : row[0] > 180);
        let previous = ready.order;
        for (const [trigger, mode, dark] of [
          ["j", "dark", true], ["k", "light", false], ["j", "dark", true], ["l", "system", false],
        ] as const) {
          await key(trigger);
          const requested = await expect(`page requested ${mode}`, e =>
            e.order > previous && e.message.kind === "theme-request" && e.message.key === mode);
          await chrome(dark);
          await key("s");
          const sample = await expect(`WPE reports prefers-color-scheme for ${mode}`, e =>
            e.order > requested.order && e.message.kind === "theme-sample");
          equal(sample.message.key, dark ? "dark" : "light");
          previous = sample.order;
        }
        // Reload the same Pi but hold its replacement document behind the cover.
        await key("m");
        await expect("replacement asks for dark while withholding Ready", e =>
          e.document !== ready.document && e.message.kind === "covered-theme");
        await waitForRow(ctx, desktop, display, "dark cover", 20, 380, 1, row => row[0] < 70);
        await waitForRow(ctx, desktop, display, "dark cover chrome", 20, 15, 1, row => row[0] < 70);
      }, `
function holdReady(message) {
  return message.kind === "ready" && sessionStorage.getItem("dark-cover") === "true";
}
function applyAppearance(preference) {
  window.webkit.messageHandlers.piHost.postMessage({ kind: "appearance", version: 1, preference });
}
addEventListener("pi-host", event => {
  if (event.detail.kind === "hello" && sessionStorage.getItem("dark-cover") === "true") {
    document.documentElement.style.background = "#b4006d";
    applyAppearance("dark");
    observe({ kind: "covered-theme" });
  }
});
addEventListener("keydown", event => {
  const preference = { j: "dark", k: "light", l: "system" }[event.key];
  if (preference) {
    applyAppearance(preference);
    observe({ kind: "theme-request", key: preference });
  }
  if (event.key === "s") {
    observe({ kind: "theme-sample", key: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" });
  }
  if (event.key === "m") {
    sessionStorage.setItem("dark-cover", "true");
    location.reload();
  }
});`, "WebView appearance", { holdReady: true });
    });

    const editorFixture = `
addEventListener("DOMContentLoaded", () => {
  const editor = document.createElement("div");
  editor.id = "e2e-editor";
  editor.contentEditable = "true";
  Object.assign(editor.style, { position: "fixed", left: "100px", top: "100px", width: "320px", minHeight: "30px" });
  document.body.append(editor);
  addEventListener("keydown", event => {
    if (event.key !== "F2") return;
    editor.focus();
    if (document.activeElement === editor) observe({ kind: "editor-focused" });
  });
});`;

    await run("[J7] a WPE image copy offers valid image/png on Wayland", async ctx => {
      const image = "data:image/png;base64," + clipboardPng.toString("base64");
      await withLivePage(ctx, async ({ desktop, display, expect, key }) => {
        await expect("clipboard image decoded", e => e.message.kind === "image-loaded");
        await key("j");
        await expect("page copied the PNG on a trusted keypress", e => e.message.kind === "image-copied");
        const types = await ctx.command(["wl-paste", "--list-types"], display);
        ok(types.stdout.split(/\s+/).includes("image/png"), types.stdout);
        const path = join(ctx.dir, "copy.png");
        await ctx.command(["bash", "-c", 'wl-paste --type image/png > "$1"', "clipboard", path], display);
        const copied = readFileSync(path);
        equal(copied.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        deepStrictEqual([copied.readUInt32BE(16), copied.readUInt32BE(20)], [1, 1]);
        desktop.assertRunning();
      }, `
const testImage = new Image();
testImage.addEventListener("load", () => observe({ kind: "image-loaded" }));
testImage.src = ${JSON.stringify(image)};
addEventListener("keydown", async e => {
  if (e.key !== "j" || !e.isTrusted) return;
  try {
    const image = new Blob([Uint8Array.from(atob(testImage.src.split(",")[1]), char => char.charCodeAt(0))],
      { type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
    observe({ kind: "image-copied" });
  } catch (error) {
    observe({ kind: "image-copy-error", key: String(error) });
  }
});`);
    });

    await run("[J8] Ctrl+V in a WPE editor delivers the exact Wayland screenshot as a PNG File", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect, key }) => {
        await key("F2");
        await expect("editable WPE element focused", e => e.message.kind === "editor-focused");
        const shot = await screenshot(ctx, display, "shot");
        const path = join(ctx.dir, "shot.png");
        const clipboard = ctx.start(["bash", "-c", 'exec wl-copy --foreground --type image/png < "$1"',
          "clipboard", path], display);
        await waitFor("Wayland screenshot selected", () => clipboard.stderr.includes(".set_selection("), clipboard);
        await key("v", "ctrl");
        const pasted = await expect("WPE paste listener received a PNG File", e => e.message.kind === "png-paste");
        // A screenshot can exceed the bridge beacon's safe query size. The
        // fixture reports its bytes in ordered chunks, each shorter than 2 KiB.
        const length = Number(pasted.message.key);
        equal(length, shot.length);
        const chunks: Buffer[] = [];
        for (let offset = 0; offset < length; offset += 1024) {
          const chunk = await expect(`screenshot chunk at ${offset}`, e =>
            e.message.kind === "png-chunk" && e.message.entry === String(offset));
          chunks.push(Buffer.from(chunk.message.key!, "base64"));
        }
        deepStrictEqual(Buffer.concat(chunks), shot);
        desktop.assertRunning();
      }, editorFixture + `
addEventListener("paste", async event => {
  if (event.target.id !== "e2e-editor") return;
  const files = [...event.clipboardData.files];
  if (files.length !== 1 || !(files[0] instanceof File) || files[0].type !== "image/png") {
    observe({ kind: "unexpected-paste", key: [...event.clipboardData.types].join(",") });
    return;
  }
  event.preventDefault();
  const bytes = new Uint8Array(await files[0].arrayBuffer());
  observe({ kind: "png-paste", key: String(bytes.length) });
  for (let offset = 0; offset < bytes.length; offset += 1024) {
    observe({ kind: "png-chunk", entry: String(offset), key: btoa(String.fromCharCode(...bytes.subarray(offset, offset + 1024))) });
  }
});`);
    });

    await run("[J9] Ctrl+C of rich WPE content offers HTML and plain text on Wayland", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect, key }) => {
        await expect("rich text selected in WPE", e => e.message.kind === "rich-selected" && e.message.key === "Rich text");
        const selectionStart = desktop.stderr.length;
        await key("c", "ctrl");
        await waitFor("WPE exports the Wayland selection", () =>
          desktop.stderr.slice(selectionStart).includes(".set_selection("), desktop, exitMs);
        const types = (await ctx.command(["wl-paste", "--list-types"], display)).stdout.split(/\s+/);
        ok(types.includes("text/html"), types.join(" "));
        ok(types.includes("text/plain"), types.join(" "));
        const rich = await ctx.command(["wl-paste", "--type", "text/html", "--no-newline"], display);
        match(rich.stdout, /<b\b[^>]*>Rich text<\/b>/);
        const plain = await ctx.command(["wl-paste", "--type", "text/plain", "--no-newline"], display);
        equal(plain.stdout, "Rich text");
      }, editorFixture + `
addEventListener("DOMContentLoaded", () => {
  const editor = document.querySelector("#e2e-editor");
  editor.innerHTML = "<b>Rich text</b>";
  getSelection().selectAllChildren(editor);
  observe({ kind: "rich-selected", key: getSelection().toString() });
});`);
    });

    await run("[J11] the WebKit titlebar lets page buttons work and uses free space to move and maximize", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect }) => {
        const layout = await expect("page titlebar controls placed", e => e.message.kind === "titlebar-controls");
        const [controlX, freeX, y] = layout.message.key!.split(",").map(Number);
        const offset = desktop.stderr.length;
        await click(ctx, display, controlX, y, 0);
        await expect("host knows the pointer is over a page control", e => e.message.kind === "pointer" && !!e.message.control);
        await click(ctx, display, controlX, y);
        await expect("top-row control got a trusted click", e =>
          e.message.kind === "titlebar-control-click" && e.message.key === "true");
        ok(!/xdg_toplevel[#@]\d+\.move\(/.test(desktop.stderr.slice(offset)));
        await click(ctx, display, freeX, y, 0);
        await expect("host knows the pointer is in free titlebar space", e => e.message.kind === "pointer" &&
          e.message.control === null);
        await click(ctx, display, freeX, y);
        await waitFor("free page titlebar requests native move", () =>
          /xdg_toplevel[#@]\d+\.move\(/.test(desktop.stderr.slice(offset)), desktop, exitMs);
        await click(ctx, display, freeX, y);
        await waitFor("double click toggles native maximize", () =>
          /xdg_toplevel[#@]\d+\.(?:set|unset)_maximized\(/.test(desktop.stderr.slice(offset)), desktop, exitMs);
      }, `
addEventListener("pi-host", e => {
  if (e.detail.kind !== "hello") return;
  const bar = document.querySelector(".bar");
  const button = bar.querySelector("[data-stand-in-control]");
  button.addEventListener("click", event => observe({ kind: "titlebar-control-click", key: String(event.isTrusted) }));
  requestAnimationFrame(() => {
    const rect = bar.getBoundingClientRect();
    const control = button.getBoundingClientRect();
    const points = [control.x + control.width / 2, rect.x + rect.width / 2, control.y + control.height / 2];
    observe({ kind: "titlebar-controls", key: points.map(Math.round).join(",") });
  });
});`);
    });

    await run("[J12] mouse buttons 8 and 9 run native Back and Forward without page mousedown", async ctx => {
      await withLivePage(ctx, async ({ display, expect, ready, move, key, events }) => {
        const next = await move("/?tab=side-button-history");
        await click(ctx, display, 300, 250, 0x113);
        const back = await expect("mouse Back reaches root", e =>
          e.order > next.order && e.message.kind === "route" && e.href === ready.href);
        await click(ctx, display, 300, 250, 0x114);
        const forward = await expect("mouse Forward restores the entry", e =>
          e.order > back.order && e.message.kind === "route" && e.href === next.href);
        await click(ctx, display, 300, 250);
        const control = await expect("page receives ordinary mousedown", e =>
          e.order > forward.order && e.message.kind === "page-mousedown" && e.message.key === "0");
        await key("j");
        await expect("page input fence", e => e.order > control.order && e.message.kind === "mouse-fence");
        deepStrictEqual(events.filter(e => e.message.kind === "page-mousedown").map(e => e.message.key), ["0"]);
      }, `
addEventListener("mousedown", e => observe({ kind: "page-mousedown", key: String(e.button) }));
addEventListener("keydown", e => { if (e.key === "j") observe({ kind: "mouse-fence" }); });`);
    });

    await run("[J13] Ctrl+Q with a focused WPE editor asks to stop Pis and quits on confirmation", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, expect, key }) => {
        await key("F2");
        await expect("WPE editor has focus", e => e.message.kind === "editor-focused");
        await key("a");
        await expect("keyboard input delivered to the WPE editor", e => e.message.kind === "editor-text" && e.message.key === "a");
        await key("q", "ctrl");
        await waitForRow(ctx, desktop, display, "the Keep running button in the quit dialog", 804, 244, 1,
          ([red, green]) => red > 140 && red > green + 60);
        await click(ctx, display, 636, 253);
      }, editorFixture + `
addEventListener("input", e => {
  if (e.target.id === "e2e-editor") observe({ kind: "editor-text", key: e.target.textContent });
});`, "Focused editor quit", { exitsOnItsOwn: true });
    });

    await run("[J14] Show anyway reveals a WPE page after eight seconds without Ready", async ctx => {
      const started = performance.now();
      await withLivePage(ctx, async ({ desktop, display, ready, expect, key }) => {
        await waitForRow(ctx, desktop, display, "Reload and Show anyway appear on the cover", 550, 394, 180,
          row => row.subarray(0, 60 * 3).some(value => value > 140) &&
            row.subarray(80 * 3).some(value => value > 140));
        ok(performance.now() - started >= 8000);
        await click(ctx, display, 678, 394);
        await key("j");
        const shown = await expect("revealed document receives keyboard input", e => e.message.kind === "revealed-key");
        equal(shown.document, ready.document);
        await waitForRow(ctx, desktop, display, "the previously covered page revealed", 20, 250, 1,
          row => row[0] > 170 && row[1] < 20 && row[2] > 80);
      }, `
function holdReady(message) { return message.kind === "ready"; }
document.documentElement.style.background = "#b4006d";
addEventListener("keydown", event => {
  if (event.key === "j") observe({ kind: "revealed-key" });
});`, "Unready WebView", { holdReady: true });
    });

    await run("[J15] WPE reloads the same Pi after its content process is killed", async ctx => {
      await withLivePage(ctx, async ({ desktop, display, ready, expect, key }) => {
        await key("j");
        await expect("original document is shown", e => e.document === ready.document && e.message.kind === "crash-key");
        const processList = await ctx.command(["pgrep", "-P", String(desktop.pid), "-f", "/(WPE|WebKit)WebProcess "],
          display);
        const pids = processList.stdout.trim().split(/\s+/).map(Number);
        equal(pids.length, 1, "one WebKit content process for this window");
        ok(pids[0] > 1);
        process.kill(pids[0], "SIGKILL");
        const replacement = await expect("a replacement WPE document becomes Ready automatically", e =>
          e.document !== ready.document && e.message.kind === "ready");
        equal(replacement.href, ready.href);
        await key("j");
        await expect("the reloaded page is shown in the same toplevel", e =>
          e.document === replacement.document && e.message.kind === "crash-key");
        equal(desktop.stderr.split("get_toplevel(new id ").length, 2);
      }, `
addEventListener("keydown", event => {
  if (event.key === "j") observe({ kind: "crash-key" });
});`, "WebView crash recovery");
    });

    await run("[J16] a clicked download from a cross-origin iframe saves nothing", async ctx => {
      const filename = "cross-origin-iframe.txt";
      const requests: string[] = [];
      const other = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request) {
          const { pathname } = new URL(request.url);
          requests.push(pathname);
          return new Response(`<!doctype html><a href="/export" download="${filename}">Download</a>
<script>
  parent.postMessage("download-frame-ready", "*");
  document.querySelector("a").addEventListener("click", e =>
    parent.postMessage("download-frame-click:" + e.isTrusted, "*"));
</script>`, { headers: pathname === "/export" ? {
            "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${filename}"`,
          } : { "Content-Type": "text/html" } });
        },
      });
      try {
        await withBridge(ctx, async ({ desktop, display, expect, server, events }) => {
          await expect("real cross-origin iframe finishes loading", e => e.message.kind === "download-frame-ready");
          deepStrictEqual(requests, ["/"]);
          await click(ctx, display, 140, 120);
          await expect("download anchor received a trusted click", e => e.message.kind === "download-frame-click:true");
          const directory = join(ctx.env.HOME!, "Downloads");
          // Give any asynchronous download a chance to create its destination.
          await Bun.sleep(600);
          deepStrictEqual(existsSync(directory) ? readdirSync(directory) : [], [], desktop.output());
          ok(!events.some(e => e.message.kind === "bye"));
          await desktop.signalAndExpectExit("SIGTERM");
          await stopDaemon(ctx, defaultDir(ctx.env), server);
        }, `
addEventListener("message", event => {
  if (event.origin === ${JSON.stringify(other.url.origin)}) record({ kind: event.data });
});
addEventListener("DOMContentLoaded", () => {
  const iframe = document.createElement("iframe");
  iframe.src = ${JSON.stringify(other.url.href)};
  iframe.style.cssText = "position:fixed;left:120px;top:100px;width:300px;height:140px;border:0";
  document.body.append(iframe);
});`);
      } finally {
        other.stop(true);
      }
    });

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log(`\n[e2e-ribo-desktop] ${passed}/${passed + failed} passed, ${failed} failed, 0 skipped`);
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error("[e2e-ribo-desktop] fatal:", error);
  process.exitCode = 1;
});
