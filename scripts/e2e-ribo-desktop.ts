#!/usr/bin/env bun
// Run from the repo with Cage, Vulkan 1.4 and WPE WebKit installed:
//   dbus-run-session -- bun run scripts/e2e-ribo-desktop.ts
// See marrow-verify for the Arch container and WebKit sandbox settings.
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
            await waitFor("configured Wayland toplevel with a submitted buffer", () =>
              child.stderr.includes(`set_app_id("${id}")`) &&
              /xdg_surface[#@]\d+\.ack_configure\(/.test(child.stderr) &&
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
