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
    }) => Promise<void>, script = "", title = "Desktop parity fixture") {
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
        writeFileSync(join(webDir, "stand-in.js"), observed);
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
          return expect(`page report for ${route}`, e => e.document === ready.document &&
            e.order > after && e.message.kind === "route" && e.message.key === route);
        }
        await check({ desktop, display, events, ready, expect, key, move });
        await desktop.signalAndExpectExit("SIGTERM");
        await stopDaemon(ctx, dataDir, server);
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
