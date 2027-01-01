#!/usr/bin/env bun
// Run with fresh release binaries under dbus-run-session and umask 0002.
// Requires headless Cage, Mesa Vulkan, WPE WebKit, wtype, grim, wl-paste,
// busctl, and a C compiler with libsystemd and Wayland client headers.
// RIBO_BIN=/path/to/ribo RIBOD_BIN=/path/to/ribod dbus-run-session -- bun scripts/e2e-ribo-shell.ts

import { deepEqual, equal, ok } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

const label = "[e2e-ribo-shell]";
const appId = "com.earendil.pi-roam";
const timeout = 15_000;
const repo = resolve(import.meta.dir, "..");

class Child {
  readonly proc;
  readonly exited: Promise<number | null>;
  stdout = "";
  stderr = "";
  done = false;

  constructor(readonly args: string[], env: NodeJS.ProcessEnv, cwd: string) {
    this.proc = spawn(args[0], args.slice(1), { env, cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdin.on("error", () => {}); // Report the child diagnostic if its input pipe closes.
    this.proc.stdout.setEncoding("utf8").on("data", chunk => { this.stdout += chunk; });
    this.proc.stderr.setEncoding("utf8").on("data", chunk => { this.stderr += chunk; });
    this.exited = new Promise(done => {
      this.proc.once("error", error => { this.stderr += String(error); });
      this.proc.once("close", code => { this.done = true; done(code); });
    });
  }

  diagnostic() {
    return `${this.args.join(" ")} (exit ${this.proc.exitCode ?? this.proc.signalCode ?? "pending"})\n` +
      `${this.stdout.slice(-2000)}\n${this.stderr.slice(-2500)}`;
  }

  async exit(code = 0) {
    await waitFor("process exit", () => this.done, undefined, timeout, this);
    equal(await this.exited, code, this.diagnostic());
    return this.stdout;
  }

  async cleanup() {
    const pid = this.proc.pid;
    if (pid && !this.done) {
      try { process.kill(-pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await this.exited;
  }
}

async function waitFor<T>(
  description: string, probe: () => T | Promise<T>, live?: Child, ms = timeout, diagnostic = live,
): Promise<NonNullable<T>> {
  const end = performance.now() + ms;
  do {
    ok(!live?.done, `Exited waiting for ${description}\n${live?.diagnostic()}`);
    const value = await probe();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(40);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${description}\n${diagnostic?.diagnostic() ?? ""}`);
}

const cFixture = String.raw`
#include <linux/input-event-codes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <systemd/sd-bus.h>
#include <wayland-client.h>

static int register_item(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    const char *name;
    if (sd_bus_message_read(m, "s", &name) < 0) return -1;
    printf("registered %s\n", name);
    return sd_bus_reply_method_return(m, "");
}

static int open_uri(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    const char *parent, *uri;
    if (sd_bus_message_read(m, "ss", &parent, &uri) < 0) return -1;
    printf("uri %s\n", uri);
    return sd_bus_reply_method_return(m, "o", "/org/freedesktop/portal/desktop/request/shell");
}

static const sd_bus_vtable watcher[] = {
    SD_BUS_VTABLE_START(0),
    SD_BUS_METHOD("RegisterStatusNotifierItem", "s", "", register_item, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_VTABLE_END
};
static const sd_bus_vtable portal[] = {
    SD_BUS_VTABLE_START(0),
    SD_BUS_METHOD("OpenURI", "ssa{sv}", "o", open_uri, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_VTABLE_END
};

static int desktop_services(void) {
    sd_bus *bus = NULL;
    const char *watcher_name = "org.kde.StatusNotifierWatcher";
    if (sd_bus_open_user(&bus) < 0 ||
        sd_bus_request_name(bus, watcher_name, 0) < 0 ||
        sd_bus_add_object_vtable(bus, NULL, "/StatusNotifierWatcher", watcher_name, watcher, NULL) < 0 ||
        sd_bus_request_name(bus, "org.freedesktop.portal.Desktop", 0) < 0 ||
        sd_bus_add_object_vtable(bus, NULL, "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.OpenURI", portal, NULL) < 0) return 2;
    puts("ready");
    for (;;) {
        int r = sd_bus_process(bus, NULL);
        if (r < 0 || (r == 0 && sd_bus_wait(bus, UINT64_MAX) < 0)) return 3;
    }
}

static const struct wl_message pointer_requests[] = {
    { "motion", "uff", NULL }, { "motion_absolute", "uuuuu", NULL },
    { "button", "uuu", NULL }, { "axis", "uuf", NULL }, { "frame", "", NULL }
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
    struct wl_proxy **manager = data;
    if (strcmp(interface, manager_interface.name) == 0)
        *manager = wl_registry_bind(registry, name, &manager_interface, 1);
}
static void removed(void *data, struct wl_registry *registry, uint32_t name) {}

static uint32_t now_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint32_t)(now.tv_sec * 1000 + now.tv_nsec / 1000000);
}

static void settle(struct wl_display *display, struct wl_proxy *pointer) {
    wl_proxy_marshal_flags(pointer, 4, NULL, 1, 0);
    wl_display_roundtrip(display);
    struct timespec pause = { .tv_nsec = 45000000 };
    nanosleep(&pause, NULL);
}

static int pointer_loop(void) {
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) return 2;
    struct wl_registry *registry = wl_display_get_registry(display);
    struct wl_proxy *manager = NULL;
    const struct wl_registry_listener listener = { global, removed };
    wl_registry_add_listener(registry, &listener, &manager);
    if (wl_display_roundtrip(display) < 0 || !manager) return 3;
    struct wl_proxy *pointer = wl_proxy_marshal_flags(manager, 0, &pointer_interface, 1, 0, NULL, NULL);
    settle(display, pointer);
    uint32_t x, y;
    while (scanf("%u %u", &x, &y) == 2) {
        wl_proxy_marshal_flags(pointer, 1, NULL, 1, 0, now_ms(), x, y, 1280u, 720u);
        settle(display, pointer);
        wl_proxy_marshal_flags(pointer, 2, NULL, 1, 0, now_ms(), BTN_LEFT, 1u);
        settle(display, pointer);
        wl_proxy_marshal_flags(pointer, 2, NULL, 1, 0, now_ms(), BTN_LEFT, 0u);
        settle(display, pointer);
        puts("clicked");
    }
    wl_proxy_destroy(pointer);
    wl_proxy_destroy(manager);
    wl_registry_destroy(registry);
    wl_display_disconnect(display);
    return 0;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    return argc == 2 && strcmp(argv[1], "bus") == 0 ? desktop_services() : pointer_loop();
}
`;

type Variant = { data: unknown };
type MenuItem = [number, Record<string, Variant>, { data: MenuItem }[]];

function toplevels(app: Child) {
  return [...app.stderr.matchAll(/get_toplevel\(new id xdg_toplevel[#@](\d+)\)/g)].map(m => m[1]);
}

function focusedSurface(app: Child) {
  return [...app.stderr.matchAll(/wl_keyboard[#@]\d+\.enter\(\d+, wl_surface[#@](\d+)/g)].at(-1)?.[1];
}

function socket(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isSocket();
}

class ShellCase {
  readonly env: NodeJS.ProcessEnv;
  readonly children: Child[] = [];
  private pointer?: Child;

  constructor(readonly root: string, readonly fixture: string, readonly ribo: string, readonly ribod: string) {
    this.env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C.UTF-8",
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_RUNTIME_DIR: join(root, "run"),
      PI_CODING_AGENT_DIR: join(root, "agent"),
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      WAYLAND_DISPLAY: join(root, "run", "wayland-0"),
      VK_DRIVER_FILES: process.env.VK_DRIVER_FILES,
      VK_ICD_FILENAMES: process.env.VK_ICD_FILENAMES,
      WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: process.env.WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS,
      MARROW_RIBOD_BIN: ribod,
      PI_OFFLINE: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
      "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "PI_CODING_AGENT_DIR"]) {
      mkdirSync(this.env[key]!, { mode: 0o700 });
    }
    // Keep any systemd operation inside the fixture, even on a developer's desktop.
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    this.env.PATH = `${bin}:${this.env.PATH}`;
  }

  start(args: string[], vars: NodeJS.ProcessEnv = {}) {
    const child = new Child(args, { ...this.env, ...vars }, this.root);
    this.children.push(child);
    return child;
  }

  async compositor() {
    const cage = this.start(["cage", "-d"], {
      WLR_BACKENDS: "headless", WLR_HEADLESS_OUTPUTS: "1", WLR_LIBINPUT_NO_DEVICES: "1", WLR_RENDERER: "pixman",
    });
    await waitFor("Cage display", () => socket(this.env.WAYLAND_DISPLAY!), cage);
  }

  launch(args: string[] = [], vars: NodeJS.ProcessEnv = {}) {
    return this.start([this.ribo, "--no-update-check", "--theme", "dark", "--webview", "--shm", ...args],
      { WAYLAND_DEBUG: "client", ...vars });
  }

  async window(app: Child, count = 1) {
    await waitFor(`Cage to configure window ${count}`, () => {
      const id = toplevels(app)[count - 1];
      return id !== undefined && new RegExp(`xdg_toplevel[#@]${id}\\.configure\\(`).test(app.stderr) &&
        /wl_surface[#@]\d+\.attach\(wl_buffer[#@]/.test(app.stderr);
    }, app);
  }

  async page(app: Child, title = "Pi Roam", since = 0) {
    await waitFor(`WebKit page title ${title}`, () => {
      const id = toplevels(app).at(-1);
      const trace = app.stderr.slice(since);
      return id !== undefined && ["#", "@"].some(separator =>
        trace.includes(`xdg_toplevel${separator}${id}.set_title("${title}")`));
    }, app);
    // The document reports its title before the cover is necessarily gone.
    const backgrounds = title === "Pi Roam" ? ["0d1117", "f6f8fa"] : ["215b40"];
    await waitFor(`presented pixels from ${title}`, async () =>
      backgrounds.includes(await this.pixel(1000, 600)), app);
  }

  data(name: string) {
    return join(this.env.XDG_DATA_HOME!, "pi/pis", name);
  }

  config(file: string) {
    const dir = join(this.env.XDG_CONFIG_HOME!, "bloodpie");
    mkdirSync(dir, { recursive: true });
    return join(dir, file);
  }

  seedSwitches(choices: Record<string, boolean>) {
    writeFileSync(this.config("pis-switched-on.json"), JSON.stringify({ pisSwitchedOn: choices }));
  }

  switches() {
    return JSON.parse(readFileSync(this.config("pis-switched-on.json"), "utf8")).pisSwitchedOn;
  }

  async pid(name: string, app?: Child) {
    const pid = await waitFor(`${name} ribod PID and command socket`, () => {
      const file = join(this.data(name), "port.json");
      if (!socket(join(this.data(name), "server.sock")) || !existsSync(file)) return;
      const record = JSON.parse(readFileSync(file, "utf8"));
      return this.ownsDaemon(name, record.pid) ? record.pid as number : undefined;
    }, app);
    const answer = JSON.parse(await this.start([this.ribod, "status", "--dir", this.data(name)]).exit());
    equal(answer.kind, "running");
    equal(answer.pid, pid);
    return pid;
  }

  private ownsDaemon(name: string, pid: number) {
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    try {
      return readlinkSync(`/proc/${pid}/exe`) === this.ribod &&
        readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(this.data(name));
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  }

  async stopped(name: string, pid?: number) {
    await waitFor(`${name} ribod to stop`, () =>
      !(pid && this.ownsDaemon(name, pid)) &&
      ["server.sock", "chord.sock", "port.json"].every(file => !existsSync(join(this.data(name), file))));
  }

  async seedStoppedPi(name: string) {
    this.start([this.ribod, "start", "--dir", this.data(name), "--home", this.env.HOME!, "--port", "0"]);
    const pid = await this.pid(name);
    await this.start([this.ribod, "stop", "--dir", this.data(name), "--expected-pid", String(pid)]).exit();
    await this.stopped(name, pid);
  }

  async fixturePage(name: string, title: string) {
    const web = join(this.root, `web-${name}`);
    mkdirSync(join(web, "_chord/web"), { recursive: true });
    writeFileSync(join(web, "_chord/web/base"), "{}");
    writeFileSync(join(web, "index.html"), `<!doctype html><title>${title}</title><style>html, body { background: #215b40; }</style>
<div id="root"></div><script src="/stand-in.js"></script>`);
    copyFileSync(join(repo, "fixtures/host-bridge/stand-in.js"), join(web, "stand-in.js"));
    this.start([this.ribod, "start", "--dir", this.data(name), "--home", this.env.HOME!, "--port", "0", "--web-dir", web]);
    return this.pid(name);
  }

  async key(key: string, ctrl = false) {
    await this.start(["wtype", ...(ctrl ? ["-M", "ctrl"] : []), "-s", "120", "-k", key,
      ...(ctrl ? ["-m", "ctrl"] : [])]).exit();
  }

  async click(x: number, y: number) {
    this.pointer ??= this.start([this.fixture]);
    const offset = this.pointer.stdout.length;
    this.pointer.proc.stdin.write(`${x} ${y}\n`);
    await waitFor("virtual pointer click", () => this.pointer!.stdout.length > offset, this.pointer);
  }

  async pixel(x: number, y: number) {
    const path = join(this.root, "pixel.ppm");
    await this.start(["grim", "-t", "ppm", "-g", `${x},${y} 1x1`, path]).exit();
    return readFileSync(path).subarray(-3).toString("hex");
  }

  async startFromCover(app: Child) {
    // The center of the primary action in the stopped cover at 1280×720.
    await waitFor("Start Ribod button on the stopped cover", async () =>
      await this.pixel(616, 386) === "dc2626", app);
    await this.click(640, 394);
  }

  async quitQuestion(app: Child, key: "q" | "w") {
    await this.key(key, true);
    // The white knob of the unchecked Do not ask again switch.
    await waitFor("Keep Pi servers running dialog", async () =>
      await this.pixel(777, 191) === "f4f4f5", app);
    equal(toplevels(app).length, 1, "the quit question is in the last existing toplevel");
  }

  async tray(app: Child, services: Child, since = 0) {
    const name = await waitFor("StatusNotifierWatcher registration", () =>
      /^registered (:\d+\.\d+)$/m.exec(services.stdout.slice(since))?.[1], app);
    return new Tray(this, name);
  }

  async cleanup() {
    // Terminate desktop clients first so a failed check cannot leave a worker starting another Pi.
    for (const child of this.children.reverse()) await child.cleanup();
    const base = join(this.env.XDG_DATA_HOME!, "pi/pis");
    if (!existsSync(base)) return;
    for (const name of readdirSync(base)) {
      const file = join(base, name, "port.json");
      if (!existsSync(file)) continue;
      const { pid } = JSON.parse(readFileSync(file, "utf8"));
      if (!this.ownsDaemon(name, pid)) continue;
      const stop = this.start([this.ribod, "stop", "--dir", this.data(name), "--expected-pid", String(pid)]);
      try {
        await stop.exit();
      } finally {
        await stop.cleanup();
        if (this.ownsDaemon(name, pid)) process.kill(pid, "SIGKILL");
      }
    }
  }
}

class Tray {
  constructor(readonly ctx: ShellCase, readonly busName: string) {}

  private call(method: string, signature: string, args: string[]) {
    return this.ctx.start(["busctl", "--user", "--timeout=2s", "--json=short", "call", "--", this.busName,
      "/MenuBar", "com.canonical.dbusmenu", method, signature, ...args]);
  }

  async layout() {
    const { data }: { data: [number, MenuItem] } = JSON.parse(
      await this.call("GetLayout", "iias", ["0", "-1", "0"]).exit(),
    );
    return data[1][2].map(child => child.data);
  }

  async item(description: string, predicate: (item: MenuItem) => boolean) {
    let last: MenuItem[] = [];
    try {
      return await waitFor(description, async () => {
        last = await this.layout();
        return last.find(predicate);
      }, undefined, 6_000);
    } catch (error) {
      throw new Error(`${error}
DBusMenu rows: ${last.map(([, props]) => props.label?.data).filter(Boolean).join(", ")}`);
    }
  }

  async toggle(name: string, on: boolean) {
    const item = await this.item(`tray switch ${name} to be ${on ? "on" : "off"}`, ([, props]) =>
      typeof props.label?.data === "string" && props.label.data.startsWith(`${name} — `) &&
      props["toggle-type"]?.data === "checkmark" && props["toggle-state"]?.data === Number(on));
    return item[0];
  }

  async click(id: number) {
    await this.call("Event", "isvu", [String(id), "clicked", "s", "", "0"]).exit();
  }

  async open(name: string) {
    const item = await this.item(`tray Open ${name} action`, ([, props]) => props.label?.data === `Open ${name}`);
    await this.click(item[0]);
  }
}

async function stableWindows(app: Child, count: number) {
  const end = performance.now() + 600;
  do {
    equal(toplevels(app).length, count, app.diagnostic());
    ok(!app.done, `Ribo exited with ${count} toplevels during observation.\n${app.diagnostic()}`);
    await Bun.sleep(40);
  } while (performance.now() < end);
}

function deepLink(name: string) {
  return `${appId}://open/${name}/?tab=views`;
}

async function main() {
  ok(process.env.DBUS_SESSION_BUS_ADDRESS, "Run under dbus-run-session");
  ok(process.env.RIBO_BIN && process.env.RIBOD_BIN, "Set RIBO_BIN and RIBOD_BIN to the fresh release binaries");
  const ribo = realpathSync(process.env.RIBO_BIN);
  const ribod = realpathSync(process.env.RIBOD_BIN);
  const root = mkdtempSync("/tmp/rsh-");
  const fixture = join(root, "fixture");
  let passed = 0;
  let failed = 0;
  let bus: Child | undefined;
  try {
    const source = join(root, "fixture.c");
    writeFileSync(source, cFixture);
    await new Child([process.env.CC || "cc", source, "-o", fixture, "-lsystemd", "-lwayland-client"],
      process.env, root).exit();
    bus = new Child([fixture, "bus"], process.env, root);
    await waitFor("private D-Bus watcher and portal", () => bus!.stdout.includes("ready\n"), bus);
    const services = bus;

    async function run(name: string, test: (ctx: ShellCase) => Promise<void>) {
      const dir = mkdtempSync(join(root, "t-"));
      const ctx = new ShellCase(dir, fixture, ribo, ribod);
      try {
        try {
          await ctx.compositor();
          await test(ctx);
        } finally {
          await ctx.cleanup();
        }
        passed++;
        console.log(`PASS ${name}`);
      } catch (error) {
        failed++;
        console.error(`FAIL ${name}\n`, error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // LaunchTests.swift and MenuBarItemTests.swift define the packaged shell behavior.
    await run("K1 first launch shows the page and Quit with Keep rejoins the same ribod on relaunch", async ctx => {
      await ctx.stopped("default");
      const first = ctx.launch();
      const pid = await ctx.pid("default", first);
      await ctx.window(first);
      await ctx.page(first);
      await ctx.quitQuestion(first, "q");
      await ctx.key("Return");
      await first.exit();
      equal(await ctx.pid("default"), pid);
      const second = ctx.launch();
      await ctx.window(second);
      await ctx.page(second);
      equal(await ctx.pid("default", second), pid);
    });

    await run("K2 opening a stopped named Pi from the tray starts it and shows its page", async ctx => {
      await ctx.seedStoppedPi("dev");
      const since = services.stdout.length;
      const app = ctx.launch();
      await ctx.pid("default", app);
      await ctx.page(app);
      await ctx.stopped("dev");
      const tray = await ctx.tray(app, services, since);
      await tray.toggle("dev", false);
      const start = app.stderr.length;
      await tray.open("dev");
      await ctx.window(app, 2);
      await ctx.pid("dev", app);
      await ctx.page(app, "Pi Roam", start);
    });

    await run("K3 DBusMenu lists local switches and brings an existing Pi window forward", async ctx => {
      await ctx.fixturePage("dev", "Shell dev page");
      const since = services.stdout.length;
      const app = ctx.launch();
      await ctx.pid("default", app);
      await ctx.window(app);
      await ctx.page(app);
      ctx.start(["wtype", "-s", "20000"]);
      const original = await waitFor("default Pi window to receive keyboard focus", () => focusedSurface(app), app);
      const tray = await ctx.tray(app, services, since);
      ok((await tray.layout()).some(([, props]) =>
        props.label?.data === "This machine" && props.enabled?.data === false));
      await tray.toggle("default", true);
      await tray.toggle("dev", true);
      await tray.open("dev");
      await ctx.window(app, 2);
      await ctx.page(app, "Shell dev page");
      await waitFor("new dev window to receive keyboard focus", () => focusedSurface(app) !== original, app);
      await tray.open("default");
      await waitFor("existing default window to regain keyboard focus", () => focusedSurface(app) === original, app, 3_000);
      equal(toplevels(app).length, 2);
    });

    await run("K4 tray switches start and stop a Pi without opening or activating a window", async ctx => {
      await ctx.seedStoppedPi("dev");
      const since = services.stdout.length;
      const app = ctx.launch(["--login"]);
      await ctx.pid("default", app);
      const tray = await ctx.tray(app, services, since);
      await tray.click(await tray.toggle("dev", false));
      const pid = await ctx.pid("dev", app);
      await stableWindows(app, 0);
      equal(focusedSurface(app), undefined);
      await tray.click(await tray.toggle("dev", true));
      await ctx.stopped("dev", pid);
      await tray.toggle("dev", false);
      await stableWindows(app, 0);
      equal(focusedSurface(app), undefined);
    });

    await run("K5 switching off default survives relaunch and Start on the cover restarts it", async ctx => {
      const since = services.stdout.length;
      const first = ctx.launch();
      const pid = await ctx.pid("default", first);
      await ctx.window(first);
      const tray = await ctx.tray(first, services, since);
      await tray.click(await tray.toggle("default", true));
      await ctx.stopped("default", pid);
      await tray.toggle("default", false);
      equal(ctx.switches().default, false);
      await ctx.key("q", true);
      await first.exit();

      const secondSince = services.stdout.length;
      const second = ctx.launch();
      await ctx.window(second);
      const secondTray = await ctx.tray(second, services, secondSince);
      await secondTray.toggle("default", false);
      await stableWindows(second, 1);
      await ctx.stopped("default");
      await ctx.startFromCover(second);
      await ctx.pid("default", second);
      await ctx.page(second);
      equal(ctx.switches().default, true);
    });

    await run("K6 login starts every enabled Pi with the login environment and exits when all are off", async ctx => {
      ctx.seedSwitches({ default: false, dev: true, studio: true, spare: false });
      for (const name of ["dev", "studio", "spare"]) mkdirSync(ctx.data(name), { recursive: true });
      writeFileSync(join(ctx.env.HOME!, ".bash_profile"), "export RIBO_SHELL_LOGIN_MARKER=from-profile\n");
      const since = services.stdout.length;
      const app = ctx.launch(["--login"], { XDG_ACTIVATION_TOKEN: "test-token", DESKTOP_STARTUP_ID: "test-startup" });
      for (const name of ["dev", "studio"]) {
        const pid = await ctx.pid(name, app);
        const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        ok(env.includes("RIBO_SHELL_LOGIN_MARKER=from-profile"), `${name} did not receive the login profile`);
        ok(env.includes(`HOME=${ctx.env.HOME}`));
        ok(!env.some(it => /^(XDG_ACTIVATION_TOKEN|DESKTOP_STARTUP_ID)=/.test(it)));
      }
      const tray = await ctx.tray(app, services, since);
      for (const name of ["dev", "studio"]) {
        const pid = await ctx.pid(name, app);
        await tray.click(await tray.toggle(name, true));
        await ctx.stopped(name, pid);
      }
      await stableWindows(app, 0);
      await ctx.stopped("default");
      await ctx.stopped("spare");
      deepEqual(ctx.switches(), { default: false, dev: false, studio: false, spare: false });
      app.proc.kill("SIGTERM");
      await app.exit();

      const empty = ctx.launch(["--login"]);
      await empty.exit();
      deepEqual(toplevels(empty), []);
      for (const name of ["default", "dev", "studio", "spare"]) await ctx.stopped(name);
    });

    await run("K7 Stop ends every Pi and Do not ask again is honored next launch", async ctx => {
      const dev = await ctx.fixturePage("dev", "Shell dev page");
      const since = services.stdout.length;
      const app = ctx.launch();
      const pid = await ctx.pid("default", app);
      await ctx.window(app);
      await ctx.page(app);
      const tray = await ctx.tray(app, services, since);
      await tray.toggle("dev", true);
      await ctx.quitQuestion(app, "w");
      await ctx.click(783, 191);
      await ctx.click(639, 254);
      await app.exit();
      await ctx.stopped("default", pid);
      await ctx.stopped("dev", dev);
      equal(readFileSync(ctx.config("quit_preference"), "utf8").trim(), "stop");

      const next = ctx.launch();
      const nextPid = await ctx.pid("default", next);
      await ctx.window(next);
      await ctx.page(next);
      await ctx.key("w", true);
      await next.exit();
      await ctx.stopped("default", nextPid);
    });

    await run("K8 Keep running preserves the tray and a tray pick restores the default window", async ctx => {
      const since = services.stdout.length;
      const app = ctx.launch();
      const pid = await ctx.pid("default", app);
      await ctx.window(app);
      await ctx.page(app);
      const id = toplevels(app)[0];
      await ctx.quitQuestion(app, "w");
      await ctx.key("Return");
      await waitFor("the last toplevel to close", () =>
        new RegExp(`xdg_toplevel[#@]${id}\\.destroy\\(`).test(app.stderr), app);
      const tray = await ctx.tray(app, services, since);
      await tray.toggle("default", true);
      equal(await ctx.pid("default", app), pid);
      const start = app.stderr.length;
      await tray.open("default");
      await ctx.window(app, 2);
      await ctx.page(app, "Pi Roam", start);
      equal(await ctx.pid("default", app), pid);
    });

    await run("K9 closing the only window with no running Pi exits immediately", async ctx => {
      ctx.seedSwitches({ default: false });
      const app = ctx.launch();
      await ctx.window(app);
      await ctx.stopped("default");
      await ctx.key("w", true);
      await app.exit();
      equal(toplevels(app).length, 1);
      ok(!existsSync(ctx.config("quit_preference")));
    });

    await run("K10 the switcher reuses its window and Alt-pick opens a new one", async ctx => {
      await ctx.fixturePage("dev", "Shell dev page");
      const since = services.stdout.length;
      const app = ctx.launch();
      await ctx.pid("default", app);
      await ctx.window(app);
      await ctx.page(app);
      const tray = await ctx.tray(app, services, since);
      await tray.toggle("dev", true);
      await ctx.click(151, 24);
      await ctx.click(181, 164);
      await ctx.page(app, "Shell dev page");
      equal(toplevels(app).length, 1);
      const start = app.stderr.length;
      await ctx.click(151, 24);
      const alt = ctx.start(["wtype", "-M", "alt", "-s", "1800", "-m", "alt"]);
      await Bun.sleep(250);
      await ctx.click(181, 116);
      await alt.exit();
      await ctx.window(app, 2);
      await ctx.page(app, "Pi Roam", start);
    });

    await run("K11 a named Pi's stopped cover offers Start and copies the command without a runtime", async ctx => {
      await ctx.seedStoppedPi("dev");
      const app = ctx.launch(["--dev", "--pi", "dev"]);
      await ctx.window(app);
      await ctx.stopped("dev");
      await ctx.startFromCover(app);
      await ctx.pid("dev", app);
      await ctx.page(app);
      app.proc.kill("SIGTERM");
      await app.exit();
      await ctx.start([ribod, "stop", "--dir", ctx.data("dev")]).exit();
      ctx.seedSwitches({ default: false, dev: false });

      // A copy of only the desktop binary models an install without a bundled daemon.
      const standalone = join(ctx.root, "ribo");
      copyFileSync(ribo, standalone);
      const cover = ctx.start([standalone, "--dev", "--pi", "dev", "--no-update-check", "--theme", "dark"],
        { WAYLAND_DEBUG: "client", MARROW_RIBOD_BIN: undefined, PATH: "/usr/bin:/bin" });
      await ctx.window(cover);
      await ctx.stopped("dev");
      ctx.start(["wtype", "-s", "20000"]);
      await waitFor("clipboard keyboard seat", () => focusedSurface(cover), cover);
      await ctx.click(708, 394);
      equal(await ctx.start(["wl-paste", "--no-newline"]).exit(), "pi-roam --pi dev");
      await ctx.stopped("dev");
    });

    await run("K12 an unknown Pi link on launch stays windowless after lookup", async ctx => {
      await ctx.fixturePage("default", "Shell default page");
      const since = services.stdout.length;
      const app = ctx.launch(["--url", deepLink("unknown-pi")]);
      await stableWindows(app, 0);
      await (await ctx.tray(app, services, since)).layout();
    });

    await run("K12 cold unknown link starts the enabled default Pi before retrying without a window", async ctx => {
      await ctx.stopped("default");
      const since = services.stdout.length;
      const app = ctx.launch(["--url", deepLink("unknown-pi")]);
      await ctx.pid("default");
      await stableWindows(app, 0);
      await (await ctx.tray(app, services, since)).layout();
    });

    await run("K13 tray Radius sign-in forwards the daemon's authorize URL to OpenURI", async ctx => {
      ctx.seedSwitches({ default: false });
      mkdirSync(ctx.data("default"), { recursive: true, mode: 0o700 });
      const socketPath = join(ctx.data("default"), "server.sock");
      const uri = "https://radius.example.test/authorize?state=shell-test";
      const requests: { kind: string; name?: string; args?: Record<string, string> }[] = [];
      const server = createServer(connection => {
        connection.setEncoding("utf8");
        let input = "";
        connection.on("data", data => {
          input += data;
          if (!input.includes("\n")) return;
          const req = JSON.parse(input.split("\n")[0]);
          requests.push(req);
          const answer = req.name === "radius-pis" ? { kind: "signedOut" } :
            req.name === "radius-login" ? { status: "signingIn", way: "browser", url: uri } : undefined;
          connection.end(JSON.stringify(answer ? { kind: "answer", value: answer } : { kind: "unknown" }) + "\n");
        });
      });
      try {
        const listening = once(server, "listening");
        server.listen(socketPath);
        await listening;
        chmodSync(socketPath, 0o600);
        const since = services.stdout.length;
        const app = ctx.launch();
        const tray = await ctx.tray(app, services, since);
        const item = await tray.item("Radius sign-in action", ([, props]) => props.label?.data === "Sign in to Radius");
        await tray.click(item[0]);
        await waitFor("the portal OpenURI call", () => services.stdout.slice(since).includes(`uri ${uri}\n`), app);
        deepEqual(requests.filter(req => req.name === "radius-login"), [
          { kind: "command", name: "radius-login", args: { way: "browser" } },
        ]);
        deepEqual(services.stdout.slice(since).split("\n").filter(line => line.startsWith("uri ")), [`uri ${uri}`]);
      } finally {
        await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
      }
    });

    await run("AppImage Keep running writes the persistent AppImage into the autostart unit", async ctx => {
      const appImage = "/tmp/fake/Ribo.AppImage";
      const app = ctx.launch([], { APPIMAGE: appImage });
      await ctx.pid("default", app);
      await ctx.window(app);
      await ctx.page(app);
      await ctx.quitQuestion(app, "w");
      await ctx.key("Return");
      const unit = join(ctx.env.XDG_CONFIG_HOME!, "systemd/user/bloodpie.service");
      await waitFor("autostart unit", () => existsSync(unit), app);
      const contents = readFileSync(unit, "utf8");
      equal(contents.split("\n").find(line => line.startsWith("ExecStart=")), `ExecStart=${appImage} --login`);
      ok(!contents.includes(ribo));
    });
  } finally {
    try {
      await bus?.cleanup();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(`${label} ${passed}/${passed + failed} passed, ${failed} failed, 0 skipped`);
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error(label, error);
  process.exitCode = 1;
});
