#!/usr/bin/env bun
// Run from the repo with Cage, Vulkan 1.4 and WPE WebKit installed:
//   dbus-run-session -- bun run scripts/e2e-ribo-desktop.ts
// See marrow-verify for the Arch container and WebKit sandbox settings.
// The live desktop cases also use wlr-randr, wtype, and grim.
// RIBO_BIN and RIBOD_BIN independently override the temporary release builds
// (the desktop build also needs glslc).

import { deepStrictEqual, equal, match, notDeepStrictEqual, ok } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, statSync, writeFileSync,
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

  constructor(readonly label: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string) {
    this.proc = spawn(argv[0], argv.slice(1), {
      cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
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
      start: (args: string[], env: NodeJS.ProcessEnv) => Running;
    }) => Promise<void>) {
      const dir = mkdtempSync(join(root, "t-"));
      const children: Running[] = [];
      const start = (argv: string[], env: NodeJS.ProcessEnv) => {
        const child = new Running(argv.slice(0, 3).join(" "), argv, env, dir);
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
    }) => Promise<void>) {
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
  // Sample after the upstream fixture applies values or changes the address.
  setTimeout(() => {
    record({ ...detail, kind: "host:" + detail.kind });
    if (detail.kind === "navigate" && detail.key === "/stand-in.html?replace-document") {
      location.replace("/stand-in.html?second-document");
    }
  });
});
` + instrumented);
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
