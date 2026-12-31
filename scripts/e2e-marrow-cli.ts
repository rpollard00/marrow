#!/usr/bin/env bun
/** Run with bun scripts/e2e-marrow-cli.ts or set MARROW_BIN to an existing compiled binary. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

// RIBOD_BIN can override the companion daemon used by the live service scenarios.
import {
  accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const runBuild = run;
const cliTimeoutMs = 15_000;
const stack = ["marrow", "mito", "ribo", "ribod"];
const oldRelease = "0.0.1";
const newRelease = "999.1.0";
const manifestPath = "/latest-linux.json";
const archivePath = "/marrow.tar.gz";

async function bounded<T>(work: Promise<T>, timeoutMs: number, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${description}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function run(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs = cliTimeoutMs,
  terminateWhen?: Promise<void>,
) {
  const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const running = () => child.exitCode === null && child.signalCode === null;
  const output = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  try {
    const done = terminateWhen === undefined ? output : Promise.race([
      output,
      terminateWhen.then(() => {
        if (running()) child.kill("SIGTERM");
        return output;
      }),
    ]);
    const [code, stdout, stderr] = await bounded(done, timeoutMs, command.join(" "));
    return { code, stdout, stderr, signal: child.signalCode };
  } finally {
    try {
      if (running()) {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(500)]);
        if (running()) child.kill("SIGKILL");
      }
    } finally {
      await child.exited;
      await bounded(output, 1_000, `output pipes for ${command[0]}`);
    }
  }
}

function makeFixture(root: string, bin: string) {
  const home = join(root, "home");
  const install = join(home, ".marrow");
  const versions = join(install, "versions");
  const current = join(install, "current");
  const binDir = join(home, ".local/bin");
  const dataDir = join(root, "data");
  const piDir = join(dataDir, "pi/pis/default");
  const env = {
    HOME: home,
    XDG_DATA_HOME: dataDir,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_RUNTIME_DIR: join(root, "run"),
    TMPDIR: root,
    PATH: binDir,
    NO_COLOR: "1",
    // Route the default manifest lookup to loopback as well.
    MARROW_RELEASE_BASE_URL: "http://127.0.0.1:1",
  };
  for (const dir of [home, binDir, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.XDG_RUNTIME_DIR, piDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // The updater invokes chmod to publish executable files. Keep other host tools off PATH.
  const chmod = Bun.which("chmod");
  assert(chmod, "chmod is required to exercise release installation");
  symlinkSync(chmod, join(binDir, "chmod"));
  return {
    root, bin, home, install, versions, current, binDir, piDir, env,
    prefs: join(piDir, "ribo-ui-prefs.json"),
    previous: join(install, "previous_version"),
    cli(args: string[], extraEnv: Record<string, string> = {}, terminateWhen?: Promise<void>) {
      return run([bin, ...args], root, { ...env, ...extraEnv }, cliTimeoutMs, terminateWhen);
    },
  };
}

type Fixture = ReturnType<typeof makeFixture>;
type Result = Awaited<ReturnType<typeof run>>;

function ok(result: Result): string {
  assert.equal(result.signal, null, JSON.stringify(result));
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.stderr, "");
  return result.stdout.trimEnd();
}

function fails(result: Result, code: number, error: RegExp) {
  assert.equal(result.signal, null, JSON.stringify(result));
  assert.equal(result.code, code, JSON.stringify(result));
  assert.equal(result.stdout, "");
  assert.match(result.stderr, error);
}

function seedRelease(dir: string, version: string, marrow?: string) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  for (const name of stack.slice(1)) {
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\nprintf '%s\\n' '${name} ${version}'\n`, { mode: 0o755 });
  }
  if (marrow !== undefined) {
    const dest = join(dir, "bin", "marrow");
    copyFileSync(marrow, dest);
    chmodSync(dest, 0o755);
  }
}

function seedActive(fixture: Fixture, version = oldRelease) {
  seedRelease(join(fixture.versions, version), version, fixture.bin);
  symlinkSync(`versions/${version}`, fixture.current);
  for (const name of stack) symlinkSync(join(fixture.current, "bin", name), join(fixture.binDir, name));
  writeFileSync(fixture.previous, "0.0.0\n");
}

function digest(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

function snapshot(fixture: Fixture) {
  // Include staging entries in versions, where failed downloads must clean up.
  return {
    current: readlinkSync(fixture.current),
    previous: readFileSync(fixture.previous, "utf8"),
    versions: readdirSync(fixture.versions).sort(),
    entries: readdirSync(fixture.binDir).sort().map(name => [name, readlinkSync(join(fixture.binDir, name))]),
    binaries: stack.map(name => digest(readFileSync(join(fixture.current, "bin", name)))),
  };
}

function asset(url: string, bytes: Uint8Array) {
  return { url, size: bytes.byteLength, sha256: digest(bytes) };
}

function manifest(fields: Record<string, unknown> = {}) {
  return Response.json({ version: newRelease, channel: "stable", ...fields });
}

async function withReleaseServer(
  fetch: (path: string, url: URL) => Response | Promise<Response>,
  test: (url: URL, requests: string[]) => Promise<void>,
) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (request.method !== "GET") return new Response(null, { status: 405 });
      return fetch(path, server.url);
    },
  });
  try {
    await test(server.url, requests);
  } finally {
    await server.stop(true);
  }
}

type DoctorCheck = { name: string; ok: boolean; detail: string };
type Doctor = { version: string; channel: string; ok: boolean; checks: DoctorCheck[] };

function checkNamed(report: Doctor, name: string): DoctorCheck {
  const checks = report.checks.filter(check => check.name === name);
  assert.equal(checks.length, 1, JSON.stringify(report));
  return checks[0];
}

let passed = 0;
let failed = 0;
let bin: string;
let ribodBin: string;

async function scenario(name: string, test: (fixture: Fixture) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "m-e2e-"));
  try {
    await test(makeFixture(root, bin));
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (error) {
    failed++;
    console.error(`[FAIL] ${name}\n${error instanceof Error ? error.stack : error}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function buildMarrow(target: string): Promise<string> {
  const output = join(target, "marrow");
  const result = await run(
    releaseBuild(
    ["blood", "--db", join(target, "build.k2"), "build", "--dev", "marrow.cli.main", "-o", output],
    ),
    resolve(import.meta.dir, ".."),
    {
      ...process.env,
      HOME: target,
      XDG_RUNTIME_DIR: join(target, "run"),
      XDG_CACHE_HOME: join(target, "cache"),
      XDG_CONFIG_HOME: join(target, "config"),
      XDG_DATA_HOME: join(target, "data"),
      XDG_STATE_HOME: join(target, "state"),
      TMPDIR: target,
    },
    300_000,
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  return output;
}

// Keep the baseline build argument list while exercising optimized binaries.
function releaseBuild(command: string[]) {
  const compiler = Bun.which(command[0]);
  assert(compiler, "blood is required to build the E2E binaries");
  return [realpathSync(compiler), ...command.slice(1).map(arg => arg === "--dev" ? "--release" : arg)];
}

async function resolveRibod(target: string) {
  const sibling = join(dirname(bin), "ribod");
  if (process.env.RIBOD_BIN) return resolve(process.env.RIBOD_BIN);
  if (process.env.MARROW_BIN && existsSync(sibling)) return sibling;

  const output = join(target, "ribod");
  const result = await runBuild(
    releaseBuild(["blood", "--db", join(target, "build.k2"), "build", "--release", "marrow.ribod.main", "-o", output]),
    resolve(import.meta.dir, ".."),
    {
      ...process.env,
      HOME: target,
      XDG_RUNTIME_DIR: join(target, "run"),
      XDG_CACHE_HOME: join(target, "cache"),
      XDG_CONFIG_HOME: join(target, "config"),
      XDG_DATA_HOME: join(target, "data"),
      XDG_STATE_HOME: join(target, "state"),
      TMPDIR: target,
    },
    300_000,
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  return output;
}

async function main() {
  const target = mkdtempSync(join(tmpdir(), "marrow-build-"));
  const previousUmask = process.umask(0o002);
  try {
    bin = process.env.MARROW_BIN ? resolve(process.env.MARROW_BIN) : await buildMarrow(target);
    accessSync(bin, constants.X_OK);
    ribodBin = await resolveRibod(target);
    accessSync(ribodBin, constants.X_OK);
    await scenarios();
    await batchTwo();
    await batchThree();
    await batchFour();
    await batchFive();
    await batchSix();
  } finally {
    process.umask(previousUmask);
    rmSync(target, { recursive: true, force: true });
  }

  console.log(`marrow CLI: ${passed} passed, ${failed} failed, 0 skipped`);
  if (failed || !passed) process.exitCode = 1;
}

async function scenarios() {
  await scenario("Help aliases and subcommand help route to the public usage", async ({ cli, install }) => {
    const help = ok(await cli(["--help"]));
    assert.match(help, /Usage: marrow <command> \[options\]/);
    for (const command of ["update", "rollback", "channel", "versions", "daemon", "ui", "doctor", "version"]) {
      assert.match(help, new RegExp(`^  ${command}\\b`, "m"));
    }
    for (const args of [[], ["-h"], ["help"], ["doctor", "-h"], ["upgrade", "--help"]]) {
      assert.equal(ok(await cli(args)), help);
    }
    assert.equal(existsSync(install), false);
  });

  await scenario("Version aliases report the compiled version and the active install independently", async (fixture) => {
    const { cli, current, install, binDir, versions } = fixture;
    const initial = ok(await cli(["--version"]));
    const compiled = /^marrow (\d+\.\d+\.\d+\S*)$/m.exec(initial)?.[1];
    assert(compiled, initial);
    assert(initial.includes(`active:  ${compiled}`), initial);
    mkdirSync(versions, { recursive: true });
    symlinkSync(`versions/${newRelease}`, current);
    const expected = [
      `marrow ${compiled}`,
      `  active:  ${newRelease}`,
      "  channel: nightly",
      `  install: versioned (${install}/current, bin: ${binDir})`,
    ].join("\n");
    for (const alias of ["--version", "-V", "version"]) {
      assert.equal(ok(await cli([alias], { MARROW_CHANNEL: "nightly" })), expected);
    }
  });

  await scenario("Invalid commands, flags and operands return usage errors on stderr", async ({ cli, install }) => {
    const cases: [string[], RegExp][] = [
      [["bogus"], /unknown command 'bogus'/],
      [["doctor", "--bogus"], /unknown option for 'marrow doctor': --bogus/],
      [["--version", "--json"], /unknown option for 'marrow --version': --json/],
      [["update", "--bogus"], /unknown option for 'marrow update': --bogus/],
      [["update", "--channel", "--check"], /--channel requires 'stable' or 'nightly'/],
      [["update", "--url", "--force"], /--url requires a manifest URL/],
      [["update", "--url", "://"], /invalid update manifest URL/],
      [["rollback", "../release"], /rollback requires an installed version name/],
      [["channel", "preview"], /invalid channel 'preview'/],
      [["ui", "desktop"], /Usage: marrow ui \[webview\|native\]/],
    ];
    for (const [args, diagnostic] of cases) {
      const result = await cli(args);
      fails(result, 2, diagnostic);
      assert.match(result.stderr, /^marrow: .+\nRun 'marrow --help' for usage\.\n$/);
    }
    assert.equal(existsSync(install), false);
  });

  await scenario("Fresh home has an empty version list and cannot roll back", async ({ cli, install, versions, current }) => {
    const expected = `No versioned Marrow releases installed under ${versions}.`;
    assert.equal(ok(await cli(["versions"])), expected);
    assert.equal(ok(await cli(["rollback", "--list"])), expected);
    fails(await cli(["rollback"]), 1, /no previous valid installed Marrow version found/);
    assert.equal(existsSync(install), false);
    assert.throws(() => lstatSync(current), { code: "ENOENT" });
  });

  await scenario("Doctor reports isolated missing prerequisites in text and JSON", async ({ cli, binDir, piDir, install }) => {
    const prose = ok(await cli(["doctor"]));
    assert.match(prose, /^Marrow Doctor \(v\S+, channel: stable\)/);
    assert(prose.includes(`[ok]  path: ${binDir} is on PATH`), prose);
    assert(prose.includes(`[--]  ribod: not running (${join(piDir, "server.sock")}`), prose);
    const report: Doctor = JSON.parse(ok(await cli(["doctor", "--json"])));
    assert.equal(report.channel, "stable");
    assert.equal(report.ok, false);
    assert.deepEqual(report.checks.map(({ name, ok }) => [name, ok]), [
      ["install", false], ...stack.map(name => [`binary:${name}`, false]),
      ["path", true], ["bun", false], ["ribod", false], ["wayland", false],
    ]);
    assert.equal(checkNamed(report, "install").detail, `Versioned home: ${install} (no active current symlink yet; channel: stable)`);
    assert.match(checkNamed(report, "wayland").detail, /WAYLAND_DISPLAY not set/);
  });

  await scenario("Doctor distinguishes a regular socket-path file from a live Unix listener", async (fixture) => {
    const { cli, binDir, piDir, versions } = fixture;
    seedActive(fixture);
    symlinkSync(process.execPath, join(binDir, "bun"));
    const socketPath = join(piDir, "server.sock");
    const doctor = async (): Promise<Doctor> => JSON.parse(ok(await cli(["doctor", "--json"], { WAYLAND_DISPLAY: "wayland-fixture" })));
    writeFileSync(socketPath, "stale marker");
    const missing = await doctor();
    assert.equal(missing.ok, false);
    assert.match(checkNamed(missing, "ribod").detail, /^not running /);
    unlinkSync(socketPath);

    const server = createServer(socket => socket.destroy());
    try {
      await bounded(new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      }), 2_000, "Unix socket listener");
      const live = await doctor();
      assert.equal(live.ok, true, JSON.stringify(live));
      assert.deepEqual(checkNamed(live, "ribod"), { name: "ribod", ok: true, detail: `running (${socketPath})` });
      assert.equal(checkNamed(live, "wayland").detail, "WAYLAND_DISPLAY=wayland-fixture");
      assert.equal(checkNamed(live, "bun").detail, `bun ${Bun.version}`);
      for (const name of stack) {
        assert.deepEqual(checkNamed(live, `binary:${name}`), {
          name: `binary:${name}`, ok: true, detail: join(versions, oldRelease, "bin", name),
        });
      }
    } finally {
      await bounded(new Promise<void>(resolve => server.close(() => resolve())), 2_000, "Unix socket shutdown");
    }
  });

  await scenario("UI defaults to webview and persists changes through the labs alias", async ({ cli, prefs }) => {
    const initial = ok(await cli(["ui"]));
    assert.match(initial, /^Ribo UI: webview /);
    assert(initial.endsWith(`Preferences: ${prefs}`), initial);
    assert.equal(existsSync(prefs), false);
    const extras = { theme: "dark", appearance: { scale: 1.25 }, unknown: [null, "keep"] };
    writeFileSync(prefs, JSON.stringify(extras));
    const native = ok(await cli(["labs", "native"]));
    assert.match(native, /^Ribo UI: native .*Experimental/);
    assert.equal(ok(await cli(["ui"])), native);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { ...extras, ui_mode: "native" });
    assert.equal(ok(await cli(["ui", "webview"])), initial);
    assert.equal(ok(await cli(["labs"])), initial);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { ...extras, ui_mode: "webview" });
  });

  await scenario("Corrupt UI preferences fall back for reads and survive rejected writes byte-for-byte", async ({ cli, prefs }) => {
    const broken = '{"theme":"dark","ui_mode":';
    writeFileSync(prefs, broken);
    assert.match(ok(await cli(["ui"])), /^Ribo UI: webview /);
    fails(await cli(["ui", "native"]), 1, /^Could not save UI preferences to /);
    assert.equal(readFileSync(prefs, "utf8"), broken);
  });

  await scenario("Relative XDG_DATA_HOME falls back to HOME for UI state", async ({ cli, home, prefs }) => {
    const env = { XDG_DATA_HOME: "relative-data" };
    const fallback = join(home, ".local/share/pi/pis/default/ribo-ui-prefs.json");
    const changed = ok(await cli(["ui", "native"], env));
    assert(changed.endsWith(`Preferences: ${fallback}`), changed);
    assert.equal(ok(await cli(["ui"], env)), changed);
    assert.deepEqual(JSON.parse(readFileSync(fallback, "utf8")), { ui_mode: "native" });
    assert.equal(existsSync(prefs), false);
  });

  await scenario("Persisted release channel wins over the environment and corrupt state falls back", async ({ cli, install }) => {
    const channelFile = join(install, "channel");
    assert.equal(ok(await cli(["channel"])), "stable");
    assert.equal(ok(await cli(["channel"], { MARROW_CHANNEL: "nightly" })), "nightly");
    assert.equal(existsSync(channelFile), false);
    assert.match(ok(await cli(["channel", "nightly"])), /channel set to 'nightly'/);
    assert.equal(readFileSync(channelFile, "utf8"), "nightly\n");
    assert.equal(ok(await cli(["channel"], { MARROW_CHANNEL: "stable" })), "nightly");
    writeFileSync(channelFile, "broken\n");
    assert.equal(ok(await cli(["channel"])), "stable");
    assert.equal(ok(await cli(["channel"], { MARROW_CHANNEL: "nightly" })), "nightly");
    assert.equal(readFileSync(channelFile, "utf8"), "broken\n");
    assert.match(ok(await cli(["channel", "stable"])), /channel set to 'stable'/);
    assert.equal(readFileSync(channelFile, "utf8"), "stable\n");
  });

  await scenario("Versions and rollback list sort releases by SemVer and mark the active link", async ({ cli, versions, current }) => {
    for (const entry of ["1.9.0", "1.10.0", "1.10.0-rc.2", "not-a-version", ".1.11.0"]) {
      mkdirSync(join(versions, entry), { recursive: true });
    }
    writeFileSync(join(versions, "2.0.0"), "regular file");
    symlinkSync(join(versions, "1.9.0"), join(versions, "3.0.0"));
    symlinkSync("versions/1.10.0-rc.2", current);
    const expected = [
      `Installed Marrow versions (${versions}):`,
      "    1.10.0",
      "  * 1.10.0-rc.2  (current)",
      "    1.9.0",
    ].join("\n");
    for (const args of [["versions"], ["rollback", "--list"], ["rollback", "-l"]]) {
      assert.equal(ok(await cli(args)), expected);
    }
  });

  await scenario("Rollback skips corrupt history, then honors the previous version it records", async (fixture) => {
    const { cli, versions, current, previous, binDir } = fixture;
    seedActive(fixture, "1.0.0");
    seedRelease(join(versions, "1.1.0"), "1.1.0"); // A legacy release has no marrow binary.
    mkdirSync(join(versions, "1.2.0"));
    writeFileSync(previous, "../invalid\n");
    assert.match(ok(await cli(["rollback"])), /^Rolled back Marrow to 1\.1\.0 /);
    assert.equal(readlinkSync(current), "versions/1.1.0");
    assert.equal(readFileSync(previous, "utf8"), "1.0.0\n");
    assert.equal(realpathSync(join(binDir, "marrow")), join(versions, "1.0.0/bin/marrow"));
    assert.equal(realpathSync(join(binDir, "mito")), join(versions, "1.1.0/bin/mito"));
    seedRelease(join(versions, "1.3.0"), "1.3.0");
    assert.match(ok(await cli(["rollback"])), /^Rolled back Marrow to 1\.0\.0 /);
    assert.equal(readFileSync(previous, "utf8"), "1.1.0\n");
    assert.equal(readlinkSync(current), "versions/1.0.0");
  });

  await scenario("A broken rollback target leaves the active install and launcher links intact", async (fixture) => {
    seedActive(fixture);
    const broken = join(fixture.versions, "1.0.0");
    seedRelease(broken, "1.0.0");
    chmodSync(join(broken, "bin/ribod"), 0o644);
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback", "1.0.0"]), 1, /^rollback failed: .*MissingBinary.*ribod/);
    fails(await fixture.cli(["rollback", "1.0.1"]), 1, /^rollback failed: .*VersionNotInstalled/);
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Daemon forwards default status, exact arguments, diagnostics and exit status", async ({ cli, binDir, env }) => {
    fails(await cli(["daemon"]), 1, /^could not find 'ribod' binary /);
    writeFileSync(join(binDir, "ribod"), [
      "#!/bin/sh",
      'if [ "$#" -eq 1 ] && [ "$1" = status ]; then',
      '  printf "status in %s\\n" "$XDG_RUNTIME_DIR"',
      "  exit 0",
      "fi",
      'if [ "$1" = signal ]; then kill -TERM "$$"; fi',
      'printf "<%s>\\n" "$@"',
      'printf "fixture diagnostic\\n" >&2',
      "exit 42",
      "",
    ].join("\n"), { mode: 0o755 });
    assert.equal(ok(await cli(["daemon"])), `status in ${env.XDG_RUNTIME_DIR}`);
    const result = await cli(["daemon", "list", "--profile", "two words"]);
    assert.deepEqual(result, {
      code: 42, stdout: "<list>\n<--profile>\n<two words>\n", stderr: "fixture diagnostic\n", signal: null,
    });
    fails(await cli(["daemon", "signal"]), 143, /ribod terminated by signal 15/);
  });

  await scenario("Update check resolves nightly URLs and honors an explicit manifest override", async ({ cli, install }) => {
    const nightly = "/nightly/latest-linux.json";
    await withReleaseServer((path, url) => {
      if (path === nightly || path === "/explicit.json") {
        return manifest({
          channel: path === nightly ? "nightly" : "stable",
          notes: "  Loopback release notes  ",
          tarball: asset(new URL(archivePath, url).href, Buffer.from("unused")),
        });
      }
      return new Response(null, { status: 404 });
    }, async (url, requests) => {
      const env = { MARROW_RELEASE_BASE_URL: url.href };
      assert.match(ok(await cli(["upgrade", "--check", "--channel", "nightly"], env)),
        /Update available: Marrow 999\.1\.0 .*channel: nightly\)\.\n  Notes: Loopback release notes\nRun 'marrow update' to install\./);
      assert.match(ok(await cli(["update", "--check", "--manifest-url", new URL("/explicit.json", url).href], {
        ...env, MARROW_UPDATE_URL: new URL("/unused.json", url).href,
      })), /Update available: Marrow 999\.1\.0 .*channel: stable/);
      assert.deepEqual(requests, [`GET ${nightly}`, "GET /explicit.json"]);
      assert.equal(existsSync(install), false);
    });
  });

  await scenario("Equal release is up to date unless --force requests another check", async ({ cli, install }) => {
    const version = /^marrow (\S+)$/m.exec(ok(await cli(["version"])))?.[1];
    assert(version);
    await withReleaseServer(() => manifest({ version }), async (url, requests) => {
      const env = { MARROW_UPDATE_URL: new URL(manifestPath, url).href };
      assert.equal(ok(await cli(["update"], env)), `Marrow ${version} is already up to date (stable).`);
      assert(ok(await cli(["update", "--check", "--force", "-y"], env)).startsWith(`Update available: Marrow ${version} `));
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${manifestPath}`]);
      assert.equal(existsSync(install), false);
    });
  });

  await scenario("Manifest HTTP 500 reports a check failure without modifying the install", async (fixture) => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withReleaseServer(() => new Response("server overloaded", { status: 500 }), async (url, requests) => {
      fails(await fixture.cli(["update", "--url", new URL(manifestPath, url).href]), 1, /^update check failed: .*HttpStatus.*500/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("Invalid manifest JSON and malformed SHA-256 metadata stop before download", async ({ cli, install }) => {
    await withReleaseServer((path, url) => path === "/broken.json"
      ? new Response('{"version":')
      : manifest({ tarball: { url: new URL(archivePath, url).href, sha256: "invalid", size: 10 } }),
    async (url, requests) => {
      fails(await cli(["update", "--url", new URL("/broken.json", url).href]), 1, /^update check failed: .*InvalidJson/);
      fails(await cli(["update", "--url", new URL(manifestPath, url).href]), 1, /^update check failed: .*tarball\.sha256.*64-character hex/);
      assert.deepEqual(requests, ["GET /broken.json", `GET ${manifestPath}`]);
      assert.equal(existsSync(install), false);
    });
  });

  await scenario("A missing release asset returns HTTP 404 and retries leave state unchanged", async (fixture) => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withReleaseServer((path, url) => path === manifestPath
      ? manifest({ tarball: asset(new URL(archivePath, url).href, Buffer.from("missing release")) })
      : new Response(null, { status: 404 }),
    async (url, requests) => {
      for (let retry = 0; retry < 2; retry++) {
        fails(await fixture.cli(["update", "--url", new URL(manifestPath, url).href]), 1, /^tarball update failed: .*HttpStatus.*404/);
        assert.deepEqual(snapshot(fixture), before);
      }
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`, `GET ${manifestPath}`, `GET ${archivePath}`]);
    });
  });

  await scenario("Same-size corrupted release bytes fail SHA-256 verification before extraction", async (fixture) => {
    seedActive(fixture);
    const before = snapshot(fixture);
    const expected = Buffer.from("release payload");
    const corrupted = Buffer.from("altered payload");
    assert.equal(expected.length, corrupted.length);
    await withReleaseServer((path, url) => path === manifestPath
      ? manifest({ tarball: asset(new URL(archivePath, url).href, expected) })
      : new Response(corrupted),
    async (url, requests) => {
      for (let retry = 0; retry < 2; retry++) {
        const result = await fixture.cli(["update", "--url", new URL(manifestPath, url).href]);
        fails(result, 1, /^tarball update failed: .*ChecksumMismatch/);
        assert(result.stderr.includes(digest(expected)), result.stderr);
        assert(result.stderr.includes(digest(corrupted)), result.stderr);
        assert.deepEqual(snapshot(fixture), before);
      }
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`, `GET ${manifestPath}`, `GET ${archivePath}`]);
    });
  });

  await scenario("Offline flags bypass HTTP while a dropped update connection fails cleanly", async (fixture) => {
    seedActive(fixture);
    const before = snapshot(fixture);
    let connections = 0;
    const server = createServer(socket => {
      connections++;
      socket.destroy();
    });
    try {
      await bounded(new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }), 2_000, "update socket listener");
      const address = server.address();
      assert(address && typeof address === "object");
      const endpoint = `http://127.0.0.1:${address.port}${manifestPath}`;
      for (const key of ["MARROW_OFFLINE", "PI_OFFLINE"]) {
        assert.match(ok(await fixture.cli(["update", "--url", endpoint], { [key]: " YES " })), /^Offline: update check skipped/);
      }
      assert.equal(connections, 0);
      const result = await fixture.cli(["update", "--check", "--url", endpoint]);
      fails(result, 1, /^update check failed: .*Network.*HTTP GET/);
      assert(result.stderr.includes(`HTTP GET ${endpoint} failed:`), result.stderr);
      assert.equal(connections, 1);
      assert.deepEqual(snapshot(fixture), before);
    } finally {
      await bounded(new Promise<void>(resolve => server.close(() => resolve())), 2_000, "update socket shutdown");
    }
  });

  await scenario("Verified tarball publishes runnable launchers and supports named rollback", async (fixture) => {
    const { root, cli, bin, binDir, versions, current, previous, env } = fixture;
    seedActive(fixture);
    const staging = join(root, "bundle");
    seedRelease(staging, newRelease, bin);
    const tarball = join(root, "release.tar.gz");
    const tar = Bun.which("tar");
    assert(tar, "tar is required to make the release fixture");
    ok(await run([tar, "-czf", tarball, "-C", root, "bundle"], root, {
      ...env, PATH: process.env.PATH ?? "/usr/bin:/bin",
    }));
    const bytes = readFileSync(tarball);
    await withReleaseServer((path, url) => {
      if (path === manifestPath) return manifest({ tarball: asset(new URL(archivePath, url).href, bytes) });
      return path === archivePath ? new Response(bytes) : new Response(null, { status: 404 });
    }, async (url, requests) => {
      assert.match(ok(await cli(["upgrade", "--yes", "--url", new URL(manifestPath, url).href])), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assert.equal(readlinkSync(current), `versions/${newRelease}`);
    assert.equal(readFileSync(previous, "utf8"), `${oldRelease}\n`);
    assert.deepEqual(readdirSync(versions).sort(), [oldRelease, newRelease]);
    for (const name of stack) {
      const link = join(binDir, name);
      assert.equal(readlinkSync(link), join(current, "bin", name));
      assert.equal(realpathSync(link), join(versions, newRelease, "bin", name));
      assert.equal(statSync(link).mode & 0o777, 0o755);
      assert.equal(digest(readFileSync(link)), digest(readFileSync(join(staging, "bin", name))));
    }
    const installedMarrow = join(binDir, "marrow");
    assert.match(ok(await run([installedMarrow, "--version"], root, env)), /^  active:  999\.1\.0$/m);
    assert.match(ok(await run([installedMarrow, "rollback", oldRelease], root, env)), /^Rolled back Marrow to 0\.0\.1 /);
    assert.equal(readlinkSync(current), `versions/${oldRelease}`);
    assert.equal(readFileSync(previous, "utf8"), `${newRelease}\n`);
    for (const name of stack) {
      assert.equal(realpathSync(join(binDir, name)), join(versions, oldRelease, "bin", name));
    }
  });

  await scenario("AppImage upgrade verifies bytes and replaces the executable only on success", async ({ cli, root }) => {
    const appDir = join(root, "app");
    const app = join(appDir, "Ribo.AppImage");
    const env = { APPIMAGE: app };
    const old = Buffer.from("old AppImage");
    const next = Buffer.from("new AppImage fixture");
    mkdirSync(appDir);
    writeFileSync(app, old, { mode: 0o755 });
    assert(ok(await cli(["version"], env)).includes(`install: appimage (${app})`));
    fails(await cli(["rollback"], env), 1, /^rollback is only available for versioned tarball installs/);
    let sha256 = digest(Buffer.alloc(next.length));
    await withReleaseServer((path, url) => {
      if (path === manifestPath) return manifest({ appimage: { ...asset(new URL("/Ribo.AppImage", url).href, next), sha256 } });
      return path === "/Ribo.AppImage" ? new Response(next) : new Response(null, { status: 404 });
    }, async (url, requests) => {
      const args = ["update", "--url", new URL(manifestPath, url).href];
      fails(await cli(args, env), 1, /^AppImage update failed: .*ChecksumMismatch/);
      assert.deepEqual(readFileSync(app), old);
      assert.deepEqual(readdirSync(appDir), ["Ribo.AppImage"]);
      sha256 = digest(next);
      assert.match(ok(await cli(args, env)), /^Updated Marrow AppImage to 999\.1\.0 /);
      assert.deepEqual(readFileSync(app), next);
      assert.equal(statSync(app).mode & 0o777, 0o755);
      assert.deepEqual(readdirSync(appDir), ["Ribo.AppImage"]);
      assert.deepEqual(requests, [`GET ${manifestPath}`, "GET /Ribo.AppImage", `GET ${manifestPath}`, "GET /Ribo.AppImage"]);
    });
  });

  await scenario("A symlinked versions directory cannot publish an update or become a rollback target", async (fixture) => {
    const { root, cli, install, versions, current, binDir } = fixture;
    const outside = join(root, "outside-versions");
    seedRelease(join(outside, oldRelease), oldRelease);
    mkdirSync(install);
    symlinkSync(outside, versions);
    const before = readdirSync(binDir).sort();
    await withReleaseServer((_, url) => manifest({ tarball: asset(new URL(archivePath, url).href, Buffer.from("unused")) }),
    async (url, requests) => {
      fails(await cli(["update", "--url", new URL(manifestPath, url).href]), 1, /^tarball update failed: .*not a real directory/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    fails(await cli(["rollback", oldRelease]), 1, /^rollback failed: .*VersionNotInstalled/);
    assert.equal(readlinkSync(versions), outside);
    assert.deepEqual(readdirSync(outside), [oldRelease]);
    assert.deepEqual(readdirSync(binDir).sort(), before);
    assert.throws(() => lstatSync(current), { code: "ENOENT" });
  });

  await scenario("SIGTERM reaches a running manifest request and leaves the install intact", async (fixture) => {
    seedActive(fixture);
    const before = snapshot(fixture);
    const arrived = Promise.withResolvers<void>();
    const heldResponse = Promise.withResolvers<Response>();
    await withReleaseServer(path => {
      if (path !== manifestPath) return new Response(null, { status: 404 });
      arrived.resolve();
      return heldResponse.promise;
    }, async (url, requests) => {
      try {
        const result = await fixture.cli(["update", "--url", new URL(manifestPath, url).href], {}, arrived.promise);
        assert.equal(result.signal, "SIGTERM", JSON.stringify(result));
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, "");
        assert.deepEqual(requests, [`GET ${manifestPath}`]);
        assert.deepEqual(snapshot(fixture), before);
      } finally {
        heldResponse.resolve(manifest());
      }
    });
  });
}

async function doctorJson(fixture: Fixture, env: Record<string, string> = {}): Promise<Doctor> {
  return JSON.parse(ok(await fixture.cli(["doctor", "--json"], env)));
}

async function withTcpServer(
  onConnection: (socket: import("node:net").Socket) => void,
  exercise: (url: URL, count: () => number) => Promise<void>,
) {
  const sockets = new Set<import("node:net").Socket>();
  let connections = 0;
  const server = createServer(socket => {
    connections++;
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    onConnection(socket);
  });
  try {
    await bounded(new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", ready);
    }), 2_000, "TCP fixture listener");
    const address = server.address();
    assert(address && typeof address === "object");
    await exercise(new URL(`http://127.0.0.1:${address.port}`), () => connections);
  } finally {
    for (const socket of sockets) socket.destroy();
    await bounded(new Promise<void>(ready => server.close(() => ready())), 2_000, "TCP fixture shutdown");
  }
}

function updateArgs(url: URL, ...options: string[]) {
  return ["update", "--url", new URL(manifestPath, url).href, ...options];
}

async function rejectedManifest(
  fixture: Fixture,
  response: () => Response,
  error: RegExp,
  options: string[] = [],
) {
  seedActive(fixture);
  const before = snapshot(fixture);
  await withReleaseServer(response, async (url, requests) => {
    fails(await fixture.cli(updateArgs(url, ...options)), 1, error);
    assert.deepEqual(requests, [`GET ${manifestPath}`]);
    assert.deepEqual(snapshot(fixture), before);
  });
}

async function redirectedManifest(fixture: Fixture, status: number, location: string) {
  await withReleaseServer(path => path === manifestPath
    ? new Response(null, { status, headers: { Location: location } })
    : manifest({ notes: "Redirected release" }),
  async (url, requests) => {
    assert.match(ok(await fixture.cli(updateArgs(url, "--check"))),
      /^Update available: Marrow 999\.1\.0 .*\n  Notes: Redirected release\n/);
    assert.deepEqual(requests, [`GET ${manifestPath}`, "GET /release.json"]);
    assert.equal(existsSync(fixture.install), false);
  });
}

async function rejectedArchive(fixture: Fixture, bytes: Uint8Array, error: RegExp) {
  seedActive(fixture);
  const before = snapshot(fixture);
  await withReleaseServer((path, url) => path === manifestPath
    ? manifest({ tarball: asset(new URL(archivePath, url).href, bytes) })
    : new Response(bytes),
  async (url, requests) => {
    fails(await fixture.cli(updateArgs(url)), 1, error);
    assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    assert.deepEqual(snapshot(fixture), before);
  });
}

async function concurrentCommands(commands: Promise<Result>[]) {
  const results = await Promise.allSettled(commands);
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return ok(result.value);
  });
}

async function withRibod(
  fixture: Fixture,
  test: (daemon: { pid: number; port: number; stop: (signal: NodeJS.Signals) => Promise<Result> }) => Promise<void>,
) {
  const { piDir, root, env } = fixture;
  const policy = join(root, "policy");
  mkdirSync(policy, { recursive: true, mode: 0o700 });
  const child = Bun.spawn([ribodBin, "start", "--dir", piDir, "--home", fixture.home, "--port", "0", "--policy", policy], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const output = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const running = () => child.exitCode === null && child.signalCode === null;
  const portFile = join(piDir, "port.json");
  try {
    const deadline = performance.now() + 5_000;
    let port: number | undefined;
    while (running() && performance.now() < deadline) {
      if (existsSync(portFile)) {
        const record = JSON.parse(readFileSync(portFile, "utf8"));
        if (record.pid === child.pid) {
          port = record.port;
          break;
        }
      }
      await Bun.sleep(20);
    }
    if (port === undefined && !running()) throw new Error((await bounded(output, 1_000, "ribod output"))[2]);
    assert(port !== undefined && Number.isInteger(port) && port > 0 && port <= 65535, "ribod did not publish a valid port");
    await test({
      pid: child.pid,
      port,
      async stop(signal) {
        assert(running(), "ribod exited before the signal");
        child.kill(signal);
        const [code, stdout, stderr] = await bounded(output, 5_000, `ribod shutdown after ${signal}`);
        return { code, stdout, stderr, signal: child.signalCode };
      },
    });
  } finally {
    try {
      if (running()) {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(500)]);
        if (running()) child.kill("SIGKILL");
      }
    } finally {
      await child.exited;
      await bounded(output, 1_000, "ribod output pipes");
    }
  }
}

function linkRibod(fixture: Fixture) {
  symlinkSync(ribodBin, join(fixture.binDir, "ribod"));
}

async function assertRibodStopped(fixture: Fixture) {
  fails(await fixture.cli(["daemon", "status", "--dir", fixture.piDir]), 1, /^not running\n$/);
  for (const entry of ["port.json", "server.sock", "chord.sock"]) {
    assert.throws(() => lstatSync(join(fixture.piDir, entry)), { code: "ENOENT" });
  }
}

async function batchTwo() {
  await scenario("Every Marrow help route prints the same versioned banner and usage", async ({ cli, install }) => {
    const version = /^marrow (\S+)$/m.exec(ok(await cli(["-V"])))?.[1];
    assert(version);
    const result = await cli(["help"]);
    const help = ok(result);
    assert(help.startsWith(`     ╭───╮   ╭───╮   Marrow v${version}\n`));
    assert(result.stdout.endsWith("  help                   Show this help message\n"));
    for (const command of ["version", "versions", "update", "rollback", "channel", "ui", "labs", "doctor"]) {
      assert.equal(ok(await cli([command, "--help"])), help);
    }
    assert.equal(existsSync(install), false);
  });

  await scenario("Non-JSON commands reject JSON flags and point to usage", async ({ cli, install }) => {
    for (const command of ["versions", "rollback", "channel", "ui", "labs", "upgrade"]) {
      const result = await cli([command, "--json"]);
      fails(result, 2, /--json|invalid channel|Usage: marrow ui/);
      assert(result.stderr.endsWith("Run 'marrow --help' for usage.\n"));
    }
    assert.equal(existsSync(install), false);
  });

  await scenario("Extra channel, UI and rollback operands fail before mutation", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    fails(await fixture.cli(["channel", "stable", "nightly"]), 2, /expected at most one channel argument/);
    fails(await fixture.cli(["labs", "native", "webview"]), 2, /Usage: marrow ui/);
    fails(await fixture.cli(["rollback", oldRelease, newRelease]), 2, /unexpected extra argument/);
    assert.deepEqual(snapshot(fixture), before);
    assert.equal(existsSync(fixture.prefs), false);
    assert.equal(existsSync(join(fixture.install, "channel")), false);
  });

  await scenario("Custom install paths are reported after trimming the environment", async ({ cli, root }) => {
    const home = join(root, "install custom");
    const bin = join(root, "bin custom");
    const version = ok(await cli(["version"], { MARROW_HOME: `  ${home}///  `, MARROW_BIN_DIR: ` ${bin}/ ` }));
    assert(version.endsWith(`  install: versioned (${home}/current, bin: ${bin})`), version);
    assert.equal(existsSync(home), false);
    assert.equal(existsSync(bin), false);
  });

  await scenario("Doctor JSON has a stable ordered schema and boolean summary", async fixture => {
    const report = await doctorJson(fixture);
    assert.deepEqual(Object.keys(report).sort(), ["channel", "checks", "ok", "version"]);
    assert.match(report.version, /^\d+\.\d+\.\d+\S*$/);
    assert.deepEqual(report.checks.map(check => check.name),
      ["install", "binary:marrow", "binary:mito", "binary:ribo", "binary:ribod", "path", "bun", "ribod", "wayland"]);
    for (const check of report.checks) {
      assert.deepEqual(Object.keys(check).sort(), ["detail", "name", "ok"]);
      assert.equal(typeof check.ok, "boolean");
      assert.equal(typeof check.detail, "string");
      assert(check.detail.length > 0);
    }
    assert.equal(report.ok, report.checks.every(check => check.ok));
  });

  await scenario("Doctor exposes the effective channel for missing, invalid and repaired state", async fixture => {
    const { cli, install } = fixture;
    assert.equal((await doctorJson(fixture)).channel, "stable");
    assert.match(ok(await cli(["channel", "stable"])), /channel set to 'stable'/);
    const channel = join(install, "channel");
    writeFileSync(channel, "unsupported\n");
    const report = await doctorJson(fixture, { MARROW_CHANNEL: "nightly" });
    assert.equal(report.channel, "nightly");
    assert.match(checkNamed(report, "install").detail, /channel: nightly/);
    assert.equal(readFileSync(channel, "utf8"), "unsupported\n");
    assert.match(ok(await cli(["channel", "stable"])), /channel set to 'stable'/);
    assert.equal((await doctorJson(fixture, { MARROW_CHANNEL: "nightly" })).channel, "stable");
  });

  await scenario("Doctor reports a dangling current link and each broken launcher", async fixture => {
    seedActive(fixture);
    rmSync(join(fixture.versions, oldRelease), { recursive: true });
    const report = await doctorJson(fixture);
    assert.deepEqual(checkNamed(report, "install"), {
      name: "install", ok: false,
      detail: `Broken/dangling install: ${fixture.current} -> versions/${oldRelease} (missing or non-executable binaries; channel: stable)`,
    });
    for (const name of stack) assert.equal(checkNamed(report, `binary:${name}`).ok, false);
    assert.equal(readlinkSync(fixture.current), `versions/${oldRelease}`);
  });

  await scenario("Doctor diagnoses a single lost executable under a group-writable umask", async fixture => {
    seedActive(fixture);
    const mito = join(fixture.current, "bin/mito");
    chmodSync(mito, 0o664);
    const report = await doctorJson(fixture);
    assert.equal(checkNamed(report, "install").ok, false);
    assert.equal(checkNamed(report, "binary:mito").ok, false);
    for (const name of ["marrow", "ribo", "ribod"]) assert.equal(checkNamed(report, `binary:${name}`).ok, true);
    assert.equal(statSync(mito).mode & 0o777, 0o664);
  });

  await scenario("Doctor distinguishes missing and nonexecutable AppImages from a usable image", async fixture => {
    const app = join(fixture.root, "Ribo.AppImage");
    const env = { APPIMAGE: app };
    const missing = { name: "install", ok: false, detail: `AppImage missing or not executable: ${app} (channel: stable)` };
    assert.deepEqual(checkNamed(await doctorJson(fixture, env), "install"), missing);
    writeFileSync(app, "fixture", { mode: 0o644 });
    assert.deepEqual(checkNamed(await doctorJson(fixture, env), "install"), missing);
    chmodSync(app, 0o755);
    assert.deepEqual(checkNamed(await doctorJson(fixture, env), "install"),
      { name: "install", ok: true, detail: `AppImage: ${app} (channel: stable)` });
  });

  await scenario("Doctor treats a failing Bun version probe as unavailable", async fixture => {
    writeFileSync(join(fixture.binDir, "bun"), "#!/bin/sh\nprintf '100.0.0\\n'\nexit 3\n", { mode: 0o755 });
    assert.deepEqual(checkNamed(await doctorJson(fixture), "bun"), {
      name: "bun", ok: false, detail: "bun not found on PATH (needed for Pi TypeScript extensions)",
    });
  });

  await scenario("Doctor accepts a trailing slash on the configured launcher PATH", async fixture => {
    const { binDir, root } = fixture;
    const present = await doctorJson(fixture, { PATH: `${root}/other:${binDir}/` });
    assert.deepEqual(checkNamed(present, "path"), { name: "path", ok: true, detail: `${binDir} is on PATH` });
    const absent = await doctorJson(fixture, { PATH: `${binDir}-other` });
    assert.deepEqual(checkNamed(absent, "path"), { name: "path", ok: false, detail: `${binDir} is not on PATH` });
  });

  await scenario("UI preferences accept JSON whitespace and preserve nested values on rewrite", async ({ cli, prefs }) => {
    writeFileSync(prefs, ' \r\n{\t"ui_mode":"native", "appearance":{"name":"日本語","scale":1.25}} \t\r\n');
    assert.match(ok(await cli(["ui"])), /^Ribo UI: native /);
    assert.match(ok(await cli(["ui", "webview"])), /^Ribo UI: webview /);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")),
      { appearance: { name: "日本語", scale: 1.25 }, ui_mode: "webview" });
  });

  await scenario("UI rejects BOM-prefixed preferences intact and accepts corrected JSON", async ({ cli, prefs }) => {
    const json = '{"ui_mode":"native","scale":2}';
    const original = "\uFEFF" + json;
    writeFileSync(prefs, original);
    assert.match(ok(await cli(["ui"])), /^Ribo UI: webview /);
    fails(await cli(["ui", "webview"]), 1, /^Could not save UI preferences to /);
    assert.equal(readFileSync(prefs, "utf8"), original);
    writeFileSync(prefs, json);
    assert.match(ok(await cli(["ui"])), /^Ribo UI: native /);
    assert.match(ok(await cli(["ui", "webview"])), /^Ribo UI: webview /);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { scale: 2, ui_mode: "webview" });
  });

  await scenario("UI refuses a second JSON document and recovers after config repair", async ({ cli, prefs }) => {
    const invalid = '{"ui_mode":"native"}\n{"theme":"dark"}';
    writeFileSync(prefs, invalid);
    assert.match(ok(await cli(["ui"])), /^Ribo UI: webview /);
    fails(await cli(["labs", "native"]), 1, /^Could not save UI preferences to /);
    assert.equal(readFileSync(prefs, "utf8"), invalid);
    writeFileSync(prefs, '{"theme":"dark"}');
    assert.match(ok(await cli(["labs", "native"])), /^Ribo UI: native /);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { theme: "dark", ui_mode: "native" });
  });

  await scenario("UI cannot replace preferences in an unwritable data directory", async fixture => {
    const { cli, piDir, prefs } = fixture;
    writeFileSync(prefs, '{"ui_mode":"native"}');
    chmodSync(piDir, 0o500);
    try {
      assert.match(ok(await cli(["ui"])), /^Ribo UI: native /);
      fails(await cli(["ui", "webview"]), 1, /^Could not save UI preferences to /);
      assert.equal(readFileSync(prefs, "utf8"), '{"ui_mode":"native"}');
      assert.deepEqual(readdirSync(piDir), ["ribo-ui-prefs.json"]);
    } finally {
      chmodSync(piDir, 0o700);
    }
  });

  await scenario("Concurrent UI readers and writers preserve a complete preference document", async ({ cli, prefs, piDir }) => {
    const appearance = { filters: [null, "accent"], scale: 1.5 };
    writeFileSync(prefs, JSON.stringify({ appearance, ui_mode: "webview" }));
    const outputs = await concurrentCommands(Array.from({ length: 8 }, (_, index) => [
      cli(["ui", index % 2 ? "native" : "webview"]), cli(["labs"]),
    ]).flat());
    for (const output of outputs) assert.match(output, /^Ribo UI: (native|webview) /);
    const final = JSON.parse(readFileSync(prefs, "utf8"));
    assert.match(final.ui_mode, /^(native|webview)$/);
    assert.deepEqual(final, { appearance, ui_mode: final.ui_mode });
    assert.deepEqual(readdirSync(piDir), ["ribo-ui-prefs.json"]);
    assert(ok(await cli(["ui"])).startsWith(`Ribo UI: ${final.ui_mode} `));
  });

  await scenario("Channel accepts mixed case and whitespace and writes canonical state", async ({ cli, install }) => {
    const channel = join(install, "channel");
    assert.match(ok(await cli(["channel", " NiGhTlY \t"])), /channel set to 'nightly'/);
    assert.equal(readFileSync(channel, "utf8"), "nightly\n");
    writeFileSync(channel, " \tStAbLe \r\n");
    assert.equal(ok(await cli(["channel"], { MARROW_CHANNEL: "nightly" })), "stable");
    assert.equal(readFileSync(channel, "utf8"), " \tStAbLe \r\n");
  });

  await scenario("Concurrent channel changes leave a canonical final channel on disk", async ({ cli, install }) => {
    assert.match(ok(await cli(["channel", "stable"])), /channel set to 'stable'/);
    const outputs = await concurrentCommands(Array.from({ length: 8 }, (_, index) => [
      cli(["channel", index % 2 ? "nightly" : "stable"]), cli(["channel"]),
    ]).flat());
    for (const [index, output] of outputs.entries()) {
      if (index % 2) assert.match(output, /^(stable|nightly)$/);
      else assert(output.includes(`channel set to '${index % 4 === 0 ? "stable" : "nightly"}'`), output);
    }
    const final = readFileSync(join(install, "channel"), "utf8");
    assert.match(final, /^(stable|nightly)\n$/);
    assert.equal(ok(await cli(["channel"])), final.trim());
    assert.deepEqual(readdirSync(install), ["channel"]);
  });

  await scenario("Non-directory install state makes a channel write fail without replacement", async ({ cli, install }) => {
    writeFileSync(install, "occupied");
    fails(await cli(["channel", "nightly"]), 1, /^failed saving channel: .*failed creating/);
    assert.equal(readFileSync(install, "utf8"), "occupied");
    assert.equal(ok(await cli(["channel"])), "stable");
  });

  await scenario("Manifest follows HTTP 301 with an origin-relative location", async fixture => {
    await redirectedManifest(fixture, 301, "/release.json");
  });

  await scenario("Manifest follows HTTP 302 with a relative location", async fixture => {
    await redirectedManifest(fixture, 302, "release.json");
  });

  await scenario("Manifest follows HTTP 307 with a relative dot segment", async fixture => {
    await redirectedManifest(fixture, 307, "./release.json");
  });

  await scenario("Manifest redirect loops stop at the hop limit", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withReleaseServer(path => new Response(null, {
      status: 302, headers: { Location: path === manifestPath ? "/loop" : manifestPath },
    }), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^update check failed: .*too many HTTP redirects/);
      assert.deepEqual(requests, Array.from({ length: 6 }, (_, index) => index % 2 ? "GET /loop" : `GET ${manifestPath}`));
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("Manifest HTTP 307 without Location retains the original status", async fixture => {
    await rejectedManifest(fixture, () => new Response(null, { status: 307 }), /^update check failed: .*HttpStatus.*307/);
  });

  await scenario("Manifest HTTP 404 stops before asset lookup", async fixture => {
    await rejectedManifest(fixture, () => new Response(null, { status: 404 }), /^update check failed: .*HttpStatus.*404/);
  });

  await scenario("Manifest HTTP 503 with Retry-After returns without retrying", async fixture => {
    await rejectedManifest(fixture,
      () => new Response("offline for maintenance", { status: 503, headers: { "Retry-After": "120" } }),
      /^update check failed: .*HttpStatus.*503/);
  });

  await scenario("Truncated chunked manifest fails as a transport error", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withTcpServer(socket => socket.once("data", () => {
      socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n20\r\n{"version":');
    }), async (url, count) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^update check failed: .*failed reading response/);
      assert.equal(count(), 1);
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("Manifest with overstated Content-Length fails even when the JSON is complete", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    const body = JSON.stringify({ version: newRelease, channel: "stable" });
    await withTcpServer(socket => socket.once("data", () => {
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body) + 20}\r\nConnection: close\r\n\r\n${body}`);
    }), async (url, count) => {
      fails(await fixture.cli(updateArgs(url, "--check")), 1, /^update check failed: .*failed reading response/);
      assert.equal(count(), 1);
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("Asset body shorter than its manifest size cannot publish", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    const bytes = Buffer.from("short body");
    await withReleaseServer((path, url) => path === manifestPath
      ? manifest({ tarball: { ...asset(new URL(archivePath, url).href, bytes), size: bytes.length + 1 } })
      : new Response(bytes),
    async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*SizeMismatch/);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("SemVer with a leading zero fails manifest validation", async fixture => {
    await rejectedManifest(fixture, () => manifest({ version: "999.01.0" }),
      /^update check failed: .*InvalidSemVer.*999\.01\.0/);
  });

  await scenario("Manifest rejects a trailing JSON document before checking versions", async fixture => {
    await rejectedManifest(fixture, () => new Response('{"version":"999.1.0"}\n{}'),
      /^update check failed: .*InvalidJson.*unexpected data/);
  });

  await scenario("Manifest without a tarball can be checked but cannot update a versioned install", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withReleaseServer((_, url) => manifest({
      appimage: asset(new URL("/Ribo.AppImage", url).href, Buffer.from("unused")),
    }), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "--check", "--yes"))), /^Update available: Marrow 999\.1\.0 /);
      fails(await fixture.cli(updateArgs(url)), 1, /^release 999\.1\.0 does not include a tarball asset/);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${manifestPath}`]);
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("AppImage update rejects a tarball-only release before requesting the archive", async fixture => {
    const app = join(fixture.root, "Ribo.AppImage");
    writeFileSync(app, "original", { mode: 0o755 });
    await withReleaseServer((_, url) => manifest({
      tarball: asset(new URL(archivePath, url).href, Buffer.from("unused")),
    }), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url), { APPIMAGE: app }), 1, /^release 999\.1\.0 does not include an AppImage asset/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
      assert.equal(readFileSync(app, "utf8"), "original");
      assert.equal(statSync(app).mode & 0o777, 0o755);
    });
  });

  await scenario("Repeated older and equal manifests never change the active release", async fixture => {
    const compiled = /^marrow (\S+)$/m.exec(ok(await fixture.cli(["version"])))?.[1];
    assert(compiled);
    seedActive(fixture, compiled);
    const before = snapshot(fixture);
    await withReleaseServer((path, url) => manifest({
      version: path === manifestPath ? "0.0.0" : compiled,
      tarball: asset(new URL(archivePath, url).href, Buffer.from("unused")),
    }), async (url, requests) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        for (const path of [manifestPath, "/same.json"]) {
          assert.equal(ok(await fixture.cli(["update", "--manifest-url", new URL(path, url).href])),
            `Marrow ${compiled} is already up to date (stable).`);
          assert.deepEqual(snapshot(fixture), before);
        }
      }
      assert.deepEqual(requests, [`GET ${manifestPath}`, "GET /same.json", `GET ${manifestPath}`, "GET /same.json"]);
    });
  });

  await scenario("Tarball extraction rejects a parent-directory archive entry", async fixture => {
    const tar = Bun.which("tar");
    assert(tar);
    const archive = join(fixture.root, "parent.tar.gz");
    writeFileSync(join(fixture.root, "marker"), "fixture");
    ok(await run([tar, "-czf", archive, "-C", fixture.root, "--transform=s|^marker$|../escaped|", "marker"], fixture.root, {
      ...fixture.env, PATH: process.env.PATH ?? "/usr/bin:/bin",
    }));
    await rejectedArchive(fixture, readFileSync(archive), /^tarball update failed: .*ExtractFailed/);
    assert.equal(existsSync(join(fixture.root, "escaped")), false);
  });

  await scenario("Tarball extraction rejects links pointing outside the bundle", async fixture => {
    const tar = Bun.which("tar");
    assert(tar);
    const bundle = join(fixture.root, "bundle");
    const archive = join(fixture.root, "link.tar.gz");
    const target = join(fixture.root, "untouched");
    writeFileSync(target, "original");
    seedRelease(bundle, newRelease);
    symlinkSync(target, join(bundle, "bin/marrow"));
    ok(await run([tar, "-czf", archive, "-C", fixture.root, "bundle"], fixture.root, {
      ...fixture.env, PATH: process.env.PATH ?? "/usr/bin:/bin",
    }));
    await rejectedArchive(fixture, readFileSync(archive), /^tarball update failed: .*ExtractFailed.*invalid or unreadable release archive/);
    assert.equal(readFileSync(target, "utf8"), "original");
  });

  await scenario("AppImage update normalizes executable permissions to 0755 under umask 0002", async fixture => {
    const app = join(fixture.root, "Ribo.AppImage");
    writeFileSync(app, "old", { mode: 0o700 });
    const bytes = Buffer.from("#!/bin/sh\nprintf 'updated\\n'\n");
    await withReleaseServer((path, url) => path === manifestPath
      ? manifest({ appimage: asset(new URL("/app", url).href, bytes) })
      : new Response(bytes),
    async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url), { APPIMAGE: app })), /^Updated Marrow AppImage to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, "GET /app"]);
    });
    assert.equal(statSync(app).mode & 0o777, 0o755);
    assert.equal(ok(await run([app], fixture.root, fixture.env)), "updated");
  });

  await scenario("Named and implicit rollbacks record each transition across three versions", async fixture => {
    seedActive(fixture, "3.0.0");
    for (const version of ["1.0.0", "2.0.0"]) seedRelease(join(fixture.versions, version), version, fixture.bin);
    for (const [from, to, args] of [
      ["3.0.0", "2.0.0", ["2.0.0"]],
      ["2.0.0", "1.0.0", ["1.0.0"]],
      ["1.0.0", "2.0.0", []],
    ] as const) {
      assert(ok(await fixture.cli(["rollback", ...args])).startsWith(`Rolled back Marrow to ${to} `));
      assert.equal(readlinkSync(fixture.current), `versions/${to}`);
      assert.equal(readFileSync(fixture.previous, "utf8"), `${from}\n`);
      for (const name of stack) {
        assert.equal(realpathSync(join(fixture.binDir, name)), join(fixture.versions, to, "bin", name));
      }
    }
  });

  await scenario("Deleted rollback history falls back to the newest intact inactive version", async fixture => {
    seedActive(fixture, "4.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    mkdirSync(join(fixture.versions, "3.0.0"));
    writeFileSync(fixture.previous, "5.0.0\n");
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 2\.0\.0 /);
    assert.equal(readlinkSync(fixture.current), "versions/2.0.0");
    assert.equal(readFileSync(fixture.previous, "utf8"), "4.0.0\n");
  });

  await scenario("Rollback refuses corrupt history when no other intact release exists", async fixture => {
    seedActive(fixture, "2.0.0");
    seedRelease(join(fixture.versions, "1.0.0"), "1.0.0");
    unlinkSync(join(fixture.versions, "1.0.0/bin/ribod"));
    writeFileSync(fixture.previous, "1.0.0\n");
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback"]), 1, /^no previous valid installed Marrow version/);
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Offline check and forced upgrade open zero TCP connections", async fixture => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      const endpoint = new URL(manifestPath, url).href;
      const env = { MARROW_RELEASE_BASE_URL: url.href, MARROW_UPDATE_URL: endpoint };
      for (const value of ["1", " TRUE ", "oN"]) {
        assert.match(ok(await fixture.cli(["upgrade", "--check", "--force", "--channel", "nightly"], {
          ...env, PI_OFFLINE: value,
        })), /^Offline: update check skipped/);
      }
      assert.equal(count(), 0);
      fails(await fixture.cli(updateArgs(url, "--check"), { ...env, PI_OFFLINE: "0" }), 1, /^update check failed: .*Network/);
      assert.equal(count(), 1);
      assert.equal(existsSync(fixture.install), false);
    });
  });

  await scenario("Offline flag skips update before opening a TCP connection", async fixture => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "--offline"))), /^Offline: update/);
      assert.equal(count(), 0);
      fails(await fixture.cli(updateArgs(url)), 1, /^update check failed: .*Network/);
      assert.equal(count(), 1);
    });
  });

  await scenario("Daemon list forwards the live service JSON schema in an empty home", async fixture => {
    linkRibod(fixture);
    const { cli, piDir } = fixture;
    const list = JSON.parse(ok(await cli(["daemon", "list", "--json", "--dir", piDir])));
    assert.equal(list.v, 1);
    assert(Array.isArray(list.pis));
    assert(list.pis.every((pi: { state: string }) => pi.state !== "running"));
    await assertRibodStopped(fixture);
  });

  await scenario("Daemon status and doctor report the same live service socket", async fixture => {
    linkRibod(fixture);
    await withRibod(fixture, async ({ pid, port }) => {
      const status = JSON.parse(ok(await fixture.cli(["daemon", "status", "--dir", fixture.piDir])));
      assert.equal(status.kind, "running");
      assert.equal(status.pid, pid);
      assert.equal(status.port, port);
      const socket = join(fixture.piDir, "server.sock");
      assert.deepEqual(checkNamed(await doctorJson(fixture), "ribod"),
        { name: "ribod", ok: true, detail: `running (${socket})` });
      for (const entry of ["server.sock", "chord.sock", "port.json"]) {
        assert.equal(statSync(join(fixture.piDir, entry)).mode & 0o777, 0o600);
      }
    });
  });

  await scenario("Doctor reports a stale socket and ribod start reclaims its PID and sockets", async fixture => {
    linkRibod(fixture);
    let stalePid: number | undefined;
    await withRibod(fixture, async ({ pid, stop }) => {
      stalePid = pid;
      assert.equal((await stop("SIGKILL")).signal, "SIGKILL");
    });
    const portFile = join(fixture.piDir, "port.json");
    assert.equal(JSON.parse(readFileSync(portFile, "utf8")).pid, stalePid);
    assert(lstatSync(join(fixture.piDir, "server.sock")).isSocket());
    assert.equal(checkNamed(await doctorJson(fixture), "ribod").ok, false);
    await withRibod(fixture, async ({ pid, port, stop }) => {
      assert.notEqual(pid, stalePid);
      const status = JSON.parse(ok(await fixture.cli(["daemon", "status", "--dir", fixture.piDir])));
      assert.equal(status.pid, pid);
      assert.equal(status.port, port);
      assert.equal((await stop("SIGTERM")).code, 0);
    });
    await assertRibodStopped(fixture);
  });

  await scenario("SIGINT shuts down the service and removes its socket and PID state", async fixture => {
    linkRibod(fixture);
    await withRibod(fixture, async ({ stop }) => {
      const result = await stop("SIGINT");
      assert.equal(result.code, 0, JSON.stringify(result));
      assert.equal(result.signal, null);
    });
    await assertRibodStopped(fixture);
  });

  await scenario("Daemon stop forwards a matching PID and refuses an incorrect identity", async fixture => {
    linkRibod(fixture);
    await withRibod(fixture, async ({ pid }) => {
      const stop = (target: number) => fixture.cli(["daemon", "stop", "--dir", fixture.piDir, "--expected-pid", String(target)]);
      fails(await stop(pid === 1 ? 2 : 1), 1, /server identity changed/);
      assert.equal(ok(await stop(pid)), "stopped");
    });
    await assertRibodStopped(fixture);
  });
}

async function checkActiveComparison(fixture: Fixture, active: string, offered: string, newer: boolean) {
  seedActive(fixture, active);
  const before = snapshot(fixture);
  await withReleaseServer(() => manifest({ version: offered }), async (url, requests) => {
    const result = ok(await fixture.cli(updateArgs(url, "--check")));
    assert.equal(result, newer
      ? `Update available: Marrow ${offered} (current: ${active}, channel: stable).\nRun 'marrow update' to install.`
      : `Marrow ${active} is already up to date (stable).`);
    assert.deepEqual(requests, [`GET ${manifestPath}`]);
    assert.deepEqual(snapshot(fixture), before);
  });
}

async function rejectDuplicateManifest(fixture: Fixture, json: string, field: string) {
  await rejectedManifest(fixture, () => new Response(json),
    new RegExp(`^update check failed: .*InvalidJson.*duplicate manifest field ${field}`));
}

async function releaseTarball(fixture: Fixture, bundle: string): Promise<Uint8Array> {
  const tar = Bun.which("tar");
  assert(tar, "tar is required to make the release fixture");
  const archive = join(fixture.root, "bundle.tar.gz");
  ok(await run([tar, "-czf", archive, "-C", dirname(bundle), "bundle"], fixture.root, {
    ...fixture.env, PATH: process.env.PATH ?? "/usr/bin:/bin",
  }));
  return readFileSync(archive);
}

async function rejectAssetLength(fixture: Fixture, kind: "tarball" | "appimage", declared: number) {
  seedActive(fixture);
  const before = snapshot(fixture);
  const app = join(fixture.root, "Ribo.AppImage");
  const env = kind === "appimage" ? { APPIMAGE: app } : {};
  if (kind === "appimage") writeFileSync(app, "installed", { mode: 0o750 });
  const rootBefore = readdirSync(fixture.root).sort();
  const bytes = Buffer.from("asset");
  await withTcpServer(socket => socket.once("data", () => {
    // Leave the body unsent so only a rejection based on the headers can complete.
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${declared}\r\nConnection: close\r\n\r\n`);
  }), async (assetUrl, connections) => {
    await withReleaseServer(() => manifest({ [kind]: asset(new URL("/asset", assetUrl).href, bytes) }),
      async (url, requests) => {
        const label = kind === "appimage" ? "AppImage" : "tarball";
        fails(await fixture.cli(updateArgs(url), env), 1,
          new RegExp(`^${label} update failed: .*SizeMismatch.*expected: ${bytes.length}.*actual: ${declared}`));
        assert.equal(connections(), 1);
        assert.deepEqual(requests, [`GET ${manifestPath}`]);
      });
  });
  assert.deepEqual(snapshot(fixture), before);
  assert.deepEqual(readdirSync(fixture.root).sort(), rootBefore);
  if (kind === "appimage") {
    assert.equal(readFileSync(app, "utf8"), "installed");
    assert.equal(statSync(app).mode & 0o777, 0o750);
  }
}

async function interruptedDownload(
  fixture: Fixture,
  kind: "tarball" | "appimage",
  whileDownloading?: (stage: string) => Promise<void>,
) {
  const app = join(fixture.root, "Ribo.AppImage");
  const versioned = kind === "tarball";
  if (versioned) seedActive(fixture);
  else writeFileSync(app, "installed", { mode: 0o755 });
  const env = versioned ? {} : { APPIMAGE: app };
  const parent = versioned ? fixture.versions : fixture.root;
  const prefix = `.marrow-${kind}-`;
  const archive = versioned ? "release.tar.gz" : "AppImage";
  const bytes = Buffer.alloc(64 * 1024, "x");
  const partial = bytes.subarray(0, 16 * 1024);
  const requested = Promise.withResolvers<void>();
  let stage: string | undefined;
  await withTcpServer(socket => socket.once("data", () => {
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`);
    socket.write(partial);
    requested.resolve();
  }), async (assetUrl, connections) => {
    await withReleaseServer(() => manifest({ [kind]: asset(new URL("/asset", assetUrl).href, bytes) }),
      async (url, requests) => {
        const staged = requested.promise.then(async () => {
          const deadline = performance.now() + 3_000;
          while (performance.now() < deadline) {
            const entry = readdirSync(parent).find(name => name.startsWith(prefix));
            if (entry) {
              const dir = join(parent, entry);
              const file = join(dir, archive);
              if (existsSync(file) && statSync(file).size > 0) {
                assert.match(entry, new RegExp(`^${prefix}\\d+-\\d+$`));
                assert.equal(lstatSync(dir).mode & 0o777, 0o700);
                assert.equal(lstatSync(file).mode & 0o777, 0o600);
                if (versioned) assert.deepEqual(readdirSync(join(dir, "unpacked")), []);
                await whileDownloading?.(dir);
                stage = dir;
                return;
              }
            }
            await Bun.sleep(10);
          }
          throw new Error("download did not create a partial staging file");
        });
        const result = await fixture.cli(updateArgs(url), env, staged);
        assert.equal(result.signal, "SIGTERM", JSON.stringify(result));
        assert.equal(result.stderr, "");
        assert.equal(result.stdout, "");
        assert.equal(connections(), 1);
        assert.deepEqual(requests, [`GET ${manifestPath}`]);
      });
  });
  assert(stage);
  const saved = readFileSync(join(stage, archive));
  assert(saved.length > 0 && saved.length <= partial.length);
  assert.deepEqual(saved, partial.subarray(0, saved.length));
  return { stage, env, app };
}

function staleTarballStage(fixture: Fixture, suffix = "2147483647-1", mode = 0o700) {
  const stage = join(fixture.versions, `.marrow-tarball-${suffix}`);
  mkdirSync(stage, { mode });
  writeFileSync(join(stage, "release.tar.gz"), "partial archive", { mode: 0o600 });
  return stage;
}

async function batchThree() {
  await scenario("Prefix offline bypasses the explicit manifest and leaves the installed release intact", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      assert.equal(ok(await fixture.cli(["--offline", ...updateArgs(url)])),
        "Offline: update check skipped (--offline is set).");
      assert.equal(count(), 0);
      fails(await fixture.cli(updateArgs(url)), 1, /^update check failed: .*Network/);
      assert.equal(count(), 1);
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("The upgrade alias stays offline with flags on both sides and a forced nightly check", async fixture => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      const env = { MARROW_UPDATE_URL: new URL(manifestPath, url).href, MARROW_OFFLINE: "0", PI_OFFLINE: "no" };
      assert.equal(ok(await fixture.cli(["--offline", "upgrade", "--channel", "nightly", "--force", "--offline"], env)),
        "Offline: update check skipped (--offline is set).");
      assert.equal(count(), 0);
      assert.equal(existsSync(fixture.install), false);
    });
  });

  await scenario("Offline flag in the update operand list wins over a configured manifest URL", async fixture => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      const env = { MARROW_UPDATE_URL: new URL(manifestPath, url).href };
      assert.equal(ok(await fixture.cli(["update", "--offline", "--check"], env)),
        "Offline: update check skipped (--offline is set).");
      assert.equal(count(), 0);
      fails(await fixture.cli(["update", "--check"], env), 1, /^update check failed: .*Network/);
      assert.equal(count(), 1);
    });
  });

  await scenario("An offline request still returns a usage error for a missing manifest operand", async fixture => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      fails(await fixture.cli(["--offline", "update", "--manifest-url"], { MARROW_RELEASE_BASE_URL: url.href }),
        2, /^marrow: --manifest-url requires a manifest URL\nRun 'marrow --help' for usage\.\n$/);
      assert.equal(count(), 0);
      assert.equal(existsSync(fixture.install), false);
    });
  });

  await scenario("Update help with a configured network endpoint exits successfully without contacting it", async fixture => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      const help = ok(await fixture.cli(["help"]));
      const env = { MARROW_UPDATE_URL: new URL(manifestPath, url).href };
      assert.equal(ok(await fixture.cli(["update", "--check", "-h"], env)), help);
      assert.equal(count(), 0);
      assert.equal(existsSync(fixture.install), false);
    });
  });

  await scenario("An offline prefix without a subcommand shows top-level help", async ({ cli, install }) => {
    const help = ok(await cli(["--help"]));
    assert.equal(ok(await cli(["--offline", "--offline"])), help);
    assert.equal(existsSync(install), false);
  });

  await scenario("The pinned launcher uses the newer active release for skip and offer decisions", async fixture => {
    seedActive(fixture, "3.0.0");
    const before = snapshot(fixture);
    const version = ok(await run([join(fixture.binDir, "marrow"), "version"], fixture.root, fixture.env));
    assert.match(version, /^marrow 0\.1\.0\n  active:  3\.0\.0\n/);
    let offered = "3.0.0";
    await withReleaseServer(() => manifest({ version: offered }), async (url, requests) => {
      const launcher = [join(fixture.binDir, "marrow")];
      for (const release of ["3.0.0", "2.0.0"]) {
        offered = release;
        assert.equal(ok(await run([...launcher, ...updateArgs(url)], fixture.root, fixture.env)),
          "Marrow 3.0.0 is already up to date (stable).");
      }
      offered = "3.0.1";
      assert.equal(ok(await run([...launcher, ...updateArgs(url, "--check")], fixture.root, fixture.env)),
        "Update available: Marrow 3.0.1 (current: 3.0.0, channel: stable).\nRun 'marrow update' to install.");
      assert.deepEqual(requests, Array(3).fill(`GET ${manifestPath}`));
      assert.deepEqual(snapshot(fixture), before);
    });
  });

  await scenario("An active version wins over changes confined to SemVer build metadata", async fixture => {
    await checkActiveComparison(fixture, "3.0.0+local", "3.0.0+remote", false);
  });

  await scenario("A final release outranks the active release candidate", async fixture => {
    await checkActiveComparison(fixture, "3.0.0-rc.9", "3.0.0", true);
  });

  await scenario("An earlier prerelease cannot replace an active final release", async fixture => {
    await checkActiveComparison(fixture, "3.0.0", "3.0.0-rc.12", false);
  });

  await scenario("Numeric prerelease identifiers are compared by value in a live update check", async fixture => {
    await checkActiveComparison(fixture, "3.0.0-rc.9", "3.0.0-rc.10", true);
  });

  await scenario("An active numeric minor component outranks a lexically greater older release", async fixture => {
    await checkActiveComparison(fixture, "3.10.0", "3.9.99", false);
  });

  await scenario("A broken active release is discarded when choosing the comparison baseline", async fixture => {
    seedActive(fixture, "3.0.0");
    chmodSync(join(fixture.current, "bin/ribod"), 0o644);
    const before = snapshot(fixture);
    const compiled = /^marrow (\S+)$/m.exec(ok(await fixture.cli(["version"])))?.[1];
    assert(compiled);
    await withReleaseServer(() => manifest({ version: "2.0.0" }), async (url, requests) => {
      assert.equal(ok(await fixture.cli(updateArgs(url, "--check"))),
        `Update available: Marrow 2.0.0 (current: ${compiled}, channel: stable).\nRun 'marrow update' to install.`);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
    assert.equal(statSync(join(fixture.current, "bin/ribod")).mode & 0o777, 0o644);
  });

  await scenario("Duplicate manifest version is detected even when the second key uses a JSON escape", async fixture => {
    await rejectDuplicateManifest(fixture, '{"version":"999.1.0","vers\\u0069on":"999.2.0"}', "version");
  });

  await scenario("Conflicting manifest channel declarations fail before choosing a release", async fixture => {
    await rejectDuplicateManifest(fixture, '{"version":"999.1.0","channel":"stable","channel":"nightly"}', "channel");
  });

  await scenario("Repeated release notes fail even when both declarations agree", async fixture => {
    await rejectDuplicateManifest(fixture, '{"version":"999.1.0","notes":"same","notes":"same"}', "notes");
  });

  await scenario("A null tarball declaration cannot mask a duplicate tarball field", async fixture => {
    await rejectDuplicateManifest(fixture, '{"version":"999.1.0","tarball":null,"tarball":{}}', "tarball");
  });

  await scenario("Duplicate tarball size fails before the asset request", async fixture => {
    const sha = digest(Buffer.from("x"));
    await rejectDuplicateManifest(fixture,
      `{"version":"999.1.0","tarball":{"url":"http://127.0.0.1:1/asset","sha256":"${sha}","size":1,"size":2}}`, "size");
  });

  await scenario("Duplicate AppImage URL is rejected during manifest validation", async fixture => {
    const sha = digest(Buffer.from("x"));
    await rejectDuplicateManifest(fixture,
      `{"version":"999.1.0","appimage":{"url":"http://127.0.0.1:1/one","url":"http://127.0.0.1:1/two","sha256":"${sha}","size":1}}`, "url");
  });

  await scenario("A forced stable update rejects a nightly manifest before fetching its tarball", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withReleaseServer((_, url) => manifest({
      channel: "nightly", tarball: asset(new URL(archivePath, url).href, Buffer.from("unused")),
    }), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url, "--force")), 1,
        /^update check failed: expected stable release manifest, received nightly\n$/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Persisted nightly rejects an implicit stable manifest even when its release is older", async fixture => {
    seedActive(fixture, "3.0.0");
    ok(await fixture.cli(["channel", "nightly"]));
    const before = snapshot(fixture);
    await withReleaseServer(() => Response.json({ version: "2.0.0" }), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url, "--check"), { MARROW_CHANNEL: "stable" }), 1,
        /^update check failed: expected nightly release manifest, received stable\n$/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
    assert.equal(readFileSync(join(fixture.install, "channel"), "utf8"), "nightly\n");
  });

  await scenario("An explicit channel selects the matching route without changing the saved channel", async fixture => {
    ok(await fixture.cli(["channel", "nightly"]));
    const nightly = "/nightly/latest-linux.json";
    await withReleaseServer(path => manifest({ channel: path === nightly ? "nightly" : "stable" }), async (url, requests) => {
      const env = { MARROW_RELEASE_BASE_URL: url.href };
      assert.match(ok(await fixture.cli(["update", "--check", "--channel", "stable"], env)), /channel: stable/);
      assert.equal(ok(await fixture.cli(["channel"])), "nightly");
      assert.match(ok(await fixture.cli(["update", "--check"], env)), /channel: nightly/);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${nightly}`]);
    });
    assert.equal(readFileSync(join(fixture.install, "channel"), "utf8"), "nightly\n");
  });

  await scenario("An unrecognized channel in a manifest is rejected before comparing versions", async fixture => {
    await rejectedManifest(fixture, () => manifest({ version: "0.0.0", channel: "preview" }),
      /^update check failed: .*InvalidChannel.*preview/);
  });

  await scenario("Channel writes refuse a symlink and preserve its target and permissions", async fixture => {
    mkdirSync(fixture.install);
    const target = join(fixture.root, "channel-original");
    const channel = join(fixture.install, "channel");
    writeFileSync(target, "stable\n", { mode: 0o600 });
    symlinkSync(target, channel);
    fails(await fixture.cli(["channel", "nightly"]), 1, /^failed saving channel: .*cannot replace .* with a channel file/);
    assert.equal(readlinkSync(channel), target);
    assert.equal(readFileSync(target, "utf8"), "stable\n");
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(fixture.install), ["channel"]);
  });

  await scenario("Rollback through a relative install home resolves every launcher from the launcher directory", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    const env = { MARROW_HOME: "./home/.marrow", MARROW_BIN_DIR: "./home/.local/bin" };
    assert.equal(ok(await fixture.cli(["rollback", "v2.0.0"], env)),
      `Rolled back Marrow to v2.0.0 (${fixture.versions}/2.0.0).`);
    assert.equal(readlinkSync(fixture.current), "versions/2.0.0");
    assert.equal(readFileSync(fixture.previous, "utf8"), "3.0.0\n");
    for (const name of stack) {
      assert.equal(realpathSync(join(fixture.binDir, name)), join(fixture.versions, "2.0.0", "bin", name));
    }
    assert.equal(ok(await run([join(fixture.binDir, "mito")], fixture.root, fixture.env)), "mito 2.0.0");
  });

  await scenario("A relative install home publishes callable launchers for a downloaded release", async fixture => {
    seedActive(fixture);
    const bundle = join(fixture.root, "bundle");
    seedRelease(bundle, newRelease, fixture.bin);
    chmodSync(join(bundle, "bin/ribod"), 0o644);
    const bytes = await releaseTarball(fixture, bundle);
    await withReleaseServer((path, url) => path === manifestPath
      ? manifest({ tarball: asset(new URL(archivePath, url).href, bytes) })
      : new Response(bytes), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url), { MARROW_HOME: "./home/.marrow", MARROW_BIN_DIR: "./home/.local/bin" })),
        /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assert.equal(readlinkSync(fixture.current), `versions/${newRelease}`);
    assert.equal(readFileSync(fixture.previous, "utf8"), `${oldRelease}\n`);
    assert.deepEqual(readdirSync(fixture.versions).sort(), [oldRelease, newRelease]);
    for (const name of stack) {
      const launcher = join(fixture.binDir, name);
      assert.equal(readlinkSync(launcher), join(fixture.current, "bin", name));
      assert.equal(realpathSync(launcher), join(fixture.versions, newRelease, "bin", name));
    }
    const ribod = join(fixture.binDir, "ribod");
    assert.equal(statSync(ribod).mode & 0o777, 0o755);
    assert.equal(ok(await run([ribod], fixture.root, fixture.env)), `ribod ${newRelease}`);
  });

  await scenario("Implicit rollback ignores symlinked versions even when history names a valid outside release", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    writeFileSync(fixture.previous, "2.0.0\n");
    const outside = join(fixture.root, "outside");
    renameSync(fixture.versions, outside);
    symlinkSync(outside, fixture.versions);
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback"]), 1, /^no previous valid installed Marrow version/);
    fails(await fixture.cli(["rollback", "2.0.0"]), 1, /^rollback failed: .*VersionNotInstalled/);
    assert.equal(readlinkSync(fixture.versions), outside);
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("A rollback with an empty optional launcher refuses to switch releases", async fixture => {
    seedActive(fixture, "3.0.0");
    const target = join(fixture.versions, "2.0.0");
    seedRelease(target, "2.0.0");
    writeFileSync(join(target, "bin/marrow"), "", { mode: 0o755 });
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback", "2.0.0"]), 1, /^rollback failed: .*MissingBinary.*\/bin\/marrow/);
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Rollback preserves the compiled launcher when activating a three-binary release", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0");
    assert.match(ok(await fixture.cli(["rollback", "2.0.0"])), /^Rolled back Marrow to 2\.0\.0 /);
    const launcher = join(fixture.binDir, "marrow");
    assert.equal(realpathSync(launcher), join(fixture.versions, "3.0.0/bin/marrow"));
    assert.match(ok(await run([launcher, "--version"], fixture.root, fixture.env)), /^  active:  2\.0\.0$/m);
    assert.equal(readFileSync(fixture.previous, "utf8"), "3.0.0\n");
    for (const name of stack.slice(1)) {
      assert.equal(realpathSync(join(fixture.binDir, name)), join(fixture.versions, "2.0.0", "bin", name));
    }
  });

  await scenario("Rollback rejects a launcher directory aliased into the active release", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    const alias = join(fixture.root, "alias");
    const activeBin = join(fixture.current, "bin");
    symlinkSync(activeBin, alias);
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback", "2.0.0"], { MARROW_BIN_DIR: alias }), 1,
      /^rollback failed: .*bin directory .* is inside the managed installation/);
    assert.equal(readlinkSync(alias), activeBin);
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("A missing named rollback target is a runtime error with its resolved install path", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    const result = await fixture.cli(["rollback", "2.0.0"]);
    fails(result, 1, /^rollback failed: .*VersionNotInstalled/);
    assert(result.stderr.includes(join(fixture.versions, "2.0.0")));
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Rollback listing in AppImage mode returns an explanatory runtime error", async fixture => {
    const app = join(fixture.root, "Ribo.AppImage");
    writeFileSync(app, "installed", { mode: 0o755 });
    const result = await fixture.cli(["rollback", "--list"], { APPIMAGE: app });
    fails(result, 1, /^rollback is only available for versioned tarball installs \(current mode: AppImage at /);
    assert(result.stderr.endsWith(`AppImage at ${app}).\n`));
    assert.equal(readFileSync(app, "utf8"), "installed");
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("A verified tarball containing an empty required executable never becomes active", async fixture => {
    const bundle = join(fixture.root, "bundle");
    seedRelease(bundle, newRelease, fixture.bin);
    const binary = join(bundle, "bin/mito");
    writeFileSync(binary, "");
    assert.equal(statSync(binary).size, 0);
    await rejectedArchive(fixture, await releaseTarball(fixture, bundle), /^tarball update failed: .*MissingBinary.*\/bin\/mito/);
  });

  await scenario("A tarball with a group-writable empty daemon is rejected after download", async fixture => {
    const bundle = join(fixture.root, "bundle");
    seedRelease(bundle, newRelease, fixture.bin);
    const binary = join(bundle, "bin/ribod");
    writeFileSync(binary, "");
    chmodSync(binary, 0o775);
    await rejectedArchive(fixture, await releaseTarball(fixture, bundle), /^tarball update failed: .*MissingBinary.*\/bin\/ribod/);
  });

  await scenario("An oversized AppImage Content-Length is rejected without waiting for a body", async fixture => {
    await rejectAssetLength(fixture, "appimage", 6);
  });

  await scenario("An undersized tarball Content-Length is rejected without waiting for a body", async fixture => {
    await rejectAssetLength(fixture, "tarball", 4);
  });

  await scenario("UI preference reads ignore a final-component symlink and writes preserve it", async fixture => {
    const target = join(fixture.root, "prefs-original");
    const original = '{"ui_mode":"native","theme":"dark"}';
    writeFileSync(target, original, { mode: 0o600 });
    symlinkSync(target, fixture.prefs);
    assert.match(ok(await fixture.cli(["ui"])), /^Ribo UI: webview /);
    fails(await fixture.cli(["ui", "webview"]), 1, /^Could not save UI preferences to /);
    assert.equal(readlinkSync(fixture.prefs), target);
    assert.equal(readFileSync(target, "utf8"), original);
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(fixture.piDir), ["ribo-ui-prefs.json"]);
  });

  await scenario("Updating UI preferences does not create the target of a dangling preference link", async fixture => {
    const target = join(fixture.root, "missing-prefs");
    symlinkSync(target, fixture.prefs);
    fails(await fixture.cli(["labs", "native"]), 1, /^Could not save UI preferences to /);
    assert.equal(readlinkSync(fixture.prefs), target);
    assert.equal(existsSync(target), false);
    assert.deepEqual(readdirSync(fixture.piDir), ["ribo-ui-prefs.json"]);
  });

  await scenario("Both UI aliases retain private preference permissions and unrelated fields", async fixture => {
    const fields = { theme: "dark", zoom: 1.25, ui_mode: "webview" };
    writeFileSync(fixture.prefs, JSON.stringify(fields), { mode: 0o600 });
    for (const [command, mode] of [["labs", "native"], ["ui", "webview"]]) {
      assert(ok(await fixture.cli([command, mode])).startsWith(`Ribo UI: ${mode} `));
      assert.deepEqual(JSON.parse(readFileSync(fixture.prefs, "utf8")), { ...fields, ui_mode: mode });
      assert.equal(statSync(fixture.prefs).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(fixture.piDir), ["ribo-ui-prefs.json"]);
    }
  });

  await scenario("UI rejects a preference directory without moving its contents", async fixture => {
    mkdirSync(fixture.prefs);
    const marker = join(fixture.prefs, "marker");
    writeFileSync(marker, "keep");
    fails(await fixture.cli(["ui", "native"]), 1, /^Could not save UI preferences to /);
    assert(lstatSync(fixture.prefs).isDirectory());
    assert.deepEqual(readdirSync(fixture.prefs), ["marker"]);
    assert.equal(readFileSync(marker, "utf8"), "keep");
  });

  await scenario("AppImage update refuses a destination symlink before downloading", async fixture => {
    const target = join(fixture.root, "installed");
    const app = join(fixture.root, "Ribo.AppImage");
    writeFileSync(target, "original image", { mode: 0o750 });
    symlinkSync(target, app);
    await withReleaseServer((_, url) => manifest({
      appimage: asset(new URL("/image", url).href, Buffer.from("new image")),
    }), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url), { APPIMAGE: app }), 1, /^AppImage update failed: .*cannot replace .* with an AppImage/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.equal(readlinkSync(app), target);
    assert.equal(readFileSync(target, "utf8"), "original image");
    assert.equal(statSync(target).mode & 0o777, 0o750);
  });

  await scenario("Offline update reaps a real interrupted tarball stage without another connection", async fixture => {
    const { stage } = await interruptedDownload(fixture, "tarball");
    const before = snapshot(fixture);
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      assert.equal(ok(await fixture.cli(["--offline", ...updateArgs(url)])),
        "Offline: update check skipped (--offline is set).");
      assert.equal(count(), 0);
    });
    assert.throws(() => lstatSync(stage), { code: "ENOENT" });
    assert.deepEqual(snapshot(fixture), { ...before, versions: [oldRelease] });
  });

  await scenario("Doctor preserves a running tarball download while collecting a prior interrupted stage", async fixture => {
    const { stage } = await interruptedDownload(fixture, "tarball", async live => {
      const stale = staleTarballStage(fixture);
      const report = await doctorJson(fixture);
      assert.equal(checkNamed(report, "install").ok, true);
      assert.throws(() => lstatSync(stale), { code: "ENOENT" });
      assert(lstatSync(join(live, "release.tar.gz")).isFile());
    });
    const before = snapshot(fixture);
    assert.equal(checkNamed(await doctorJson(fixture), "install").ok, true);
    assert.throws(() => lstatSync(stage), { code: "ENOENT" });
    assert.deepEqual(snapshot(fixture), { ...before, versions: [oldRelease] });
  });

  await scenario("Doctor removes a real interrupted AppImage download and preserves the executable", async fixture => {
    const { stage, env, app } = await interruptedDownload(fixture, "appimage");
    assert.deepEqual(checkNamed(await doctorJson(fixture, env), "install"),
      { name: "install", ok: true, detail: `AppImage: ${app} (channel: stable)` });
    assert.throws(() => lstatSync(stage), { code: "ENOENT" });
    assert.equal(readFileSync(app, "utf8"), "installed");
    assert.equal(statSync(app).mode & 0o777, 0o755);
  });

  await scenario("Doctor preserves abandoned staging that contains recovery data", async fixture => {
    seedActive(fixture);
    const stage = staleTarballStage(fixture);
    const stale = staleTarballStage(fixture, "2147483647-2");
    mkdirSync(join(stage, "unpacked"));
    const backup = join(stage, "unpacked/rollback-copy");
    writeFileSync(backup, "recoverable release");
    assert.equal(checkNamed(await doctorJson(fixture), "install").ok, true);
    assert.equal(readFileSync(backup, "utf8"), "recoverable release");
    assert.equal(readFileSync(join(stage, "release.tar.gz"), "utf8"), "partial archive");
    assert.throws(() => lstatSync(stale), { code: "ENOENT" });
    assert.equal(readlinkSync(fixture.current), `versions/${oldRelease}`);
  });

  await scenario("Offline cleanup keeps permissive lookalikes and refuses staging symlinks", async fixture => {
    seedActive(fixture);
    const publicStage = staleTarballStage(fixture, "2147483647-1", 0o775);
    const malformed = staleTarballStage(fixture, "2147483647-02");
    const stale = staleTarballStage(fixture, "2147483647-3");
    const alias = join(fixture.versions, ".marrow-tarball-2147483647-4");
    symlinkSync(publicStage, alias);
    assert.equal(ok(await fixture.cli(["update", "--offline"])), "Offline: update check skipped (--offline is set).");
    assert.throws(() => lstatSync(stale), { code: "ENOENT" });
    assert.equal(readlinkSync(alias), publicStage);
    assert.equal(statSync(publicStage).mode & 0o777, 0o775);
    for (const stage of [publicStage, malformed]) {
      assert.equal(readFileSync(join(stage, "release.tar.gz"), "utf8"), "partial archive");
    }
  });

  await scenario("Doctor retains a staging archive with another hard link", async fixture => {
    seedActive(fixture);
    const stage = staleTarballStage(fixture);
    const stale = staleTarballStage(fixture, "2147483647-2");
    const archive = join(stage, "release.tar.gz");
    const external = join(fixture.root, "other-copy");
    linkSync(archive, external);
    assert.equal(checkNamed(await doctorJson(fixture), "install").ok, true);
    assert.equal(statSync(external).ino, statSync(archive).ino);
    assert.equal(statSync(archive).nlink, 2);
    assert.equal(readFileSync(archive, "utf8"), "partial archive");
    assert.throws(() => lstatSync(stale), { code: "ENOENT" });
  });

  await scenario("Doctor reports a healthy managed install independently of missing optional prerequisites", async fixture => {
    seedActive(fixture);
    const report = await doctorJson(fixture, { WAYLAND_DISPLAY: "wayland-private" });
    assert.equal(report.ok, false);
    assert.deepEqual(checkNamed(report, "wayland"),
      { name: "wayland", ok: true, detail: "WAYLAND_DISPLAY=wayland-private" });
    assert.deepEqual(checkNamed(report, "install"), {
      name: "install", ok: true,
      detail: `Versioned install: ${fixture.current} -> versions/${oldRelease} (channel: stable, bin: ${fixture.binDir})`,
    });
    assert.equal(checkNamed(report, "bun").ok, false);
    assert.equal(checkNamed(report, "ribod").ok, false);
    for (const name of stack) {
      assert.deepEqual(checkNamed(report, `binary:${name}`),
        { name: `binary:${name}`, ok: true, detail: join(fixture.versions, oldRelease, "bin", name) });
    }
  });
}

async function withTarball(
  bytes: Uint8Array,
  exercise: (url: URL, requests: string[]) => Promise<void>,
  fields: Record<string, unknown> = {},
) {
  await withReleaseServer((path, url) => {
    if (path === manifestPath) return manifest({
      ...fields,
      tarball: asset(new URL(archivePath, url).href, bytes),
    });
    return path === archivePath ? new Response(bytes) : new Response(null, { status: 404 });
  }, exercise);
}

async function packRelease(
  fixture: Fixture,
  options: { version?: string; legacy?: boolean; direct?: boolean; configure?: (dir: string) => void } = {},
) {
  const bundle = join(fixture.root, "bundle");
  seedRelease(bundle, options.version ?? newRelease, options.legacy ? undefined : fixture.bin);
  options.configure?.(bundle);
  if (!options.direct) return releaseTarball(fixture, bundle);

  const tar = Bun.which("tar");
  assert(tar, "tar is required to make the release fixture");
  const archive = join(fixture.root, "bundle.tar.gz");
  ok(await run([tar, "-czf", archive, "-C", bundle, "bin"], fixture.root, {
    ...fixture.env, PATH: process.env.PATH ?? "/usr/bin:/bin",
  }));
  return readFileSync(archive);
}

function assertPublished(fixture: Fixture, version: string, names = stack) {
  assert.equal(readlinkSync(fixture.current), `versions/${version}`);
  for (const name of names) {
    const launcher = join(fixture.binDir, name);
    const installed = join(fixture.versions, version, "bin", name);
    assert.equal(readlinkSync(launcher), join(fixture.current, "bin", name));
    assert.equal(realpathSync(launcher), installed);
    assert.equal(statSync(installed).mode & 0o777, 0o755);
  }
}

async function batchFour() {
  await scenario("Empty and false offline settings still allow a release check", async ({ cli, install }) => {
    await withReleaseServer(() => manifest(), async (url, requests) => {
      assert.match(ok(await cli(updateArgs(url, "--check"), { MARROW_OFFLINE: " false ", PI_OFFLINE: "" })),
        /^Update available: Marrow 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
      assert.equal(existsSync(install), false);
    });
  });

  await scenario("PI_OFFLINE independently disables AppImage updates and leaves the image untouched", async ({ cli, root }) => {
    const app = join(root, "Marrow.AppImage");
    writeFileSync(app, "current image", { mode: 0o755 });
    const before = readdirSync(root).sort();
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      assert.equal(ok(await cli(updateArgs(url), { APPIMAGE: app, MARROW_OFFLINE: "0", PI_OFFLINE: " On " })),
        "Offline: update check skipped (MARROW_OFFLINE or PI_OFFLINE is set).");
      assert.equal(count(), 0);
    });
    assert.equal(readFileSync(app, "utf8"), "current image");
    assert.deepEqual(readdirSync(root).sort(), before);
  });

  await scenario("Offline prefixes still allow local channel changes and version inspection", async ({ cli, install }) => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      const env = { MARROW_UPDATE_URL: new URL(manifestPath, url).href };
      assert.equal(ok(await cli(["--offline", "channel", "nightly"], env)),
        "Marrow release channel set to 'nightly'. Run 'marrow update' to switch releases.");
      assert.match(ok(await cli(["--offline", "version"], env)), /^  channel: nightly$/m);
      assert.equal(readFileSync(join(install, "channel"), "utf8"), "nightly\n");
      assert.equal(count(), 0);
    });
  });

  await scenario("The manifest URL alias overrides the environment and trims the operand", async ({ cli, install }) => {
    await withReleaseServer(path => path === "/override.json" ? manifest() : new Response(null, { status: 404 }),
      async (url, requests) => {
        const env = { MARROW_UPDATE_URL: new URL("/configured.json", url).href, MARROW_RELEASE_BASE_URL: url.href };
        assert.match(ok(await cli(["upgrade", "-y", "--check", "--manifest-url", ` ${url.origin}/override.json `], env)),
          /^Update available: Marrow 999\.1\.0 /);
        assert.deepEqual(requests, ["GET /override.json"]);
        assert.equal(existsSync(install), false);
      });
  });

  await scenario("The configured manifest URL overrides the channel route under the release base", async ({ cli }) => {
    await withReleaseServer(path => path === "/custom.json"
      ? manifest({ channel: "nightly" }) : new Response(null, { status: 404 }),
    async (url, requests) => {
      const env = {
        MARROW_UPDATE_URL: ` ${url.origin}/custom.json `,
        MARROW_RELEASE_BASE_URL: `${url.origin}/published`,
        MARROW_CHANNEL: "nightly",
      };
      assert.match(ok(await cli(["update", "--check"], env)), /channel: nightly\)/);
      assert.deepEqual(requests, ["GET /custom.json"]);
    });
  });

  await scenario("A blank manifest override falls back to a release base with a path prefix", async ({ cli }) => {
    const endpoint = "/published/latest-linux.json";
    await withReleaseServer(path => path === endpoint ? manifest() : new Response(null, { status: 404 }),
      async (url, requests) => {
        assert.match(ok(await cli(["update", "--check"], {
          MARROW_UPDATE_URL: " ", MARROW_RELEASE_BASE_URL: ` ${url.origin}/published/// `,
        })), /channel: stable\)/);
        assert.deepEqual(requests, [`GET ${endpoint}`]);
      });
  });

  await scenario("An invalid configured manifest URL fails before opening any connection", async ({ cli, install }) => {
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      fails(await cli(["update", "--check"], {
        MARROW_UPDATE_URL: "file:///tmp/latest-linux.json", MARROW_RELEASE_BASE_URL: url.href,
      }), 1, /^invalid update manifest URL\n$/);
      assert.equal(count(), 0);
      assert.equal(existsSync(install), false);
    });
  });

  await scenario("A larger SemVer major outranks both lower components of the active release", async fixture => {
    await checkActiveComparison(fixture, "8.99.99", "9.0.0", true);
  });

  await scenario("SemVer patch numbers outrank lexical order in updater decisions", async fixture => {
    await checkActiveComparison(fixture, "3.1.10", "3.1.9", false);
  });

  await scenario("An alphanumeric prerelease identifier outranks a numeric identifier", async fixture => {
    await checkActiveComparison(fixture, "3.0.0-4", "3.0.0-beta", true);
  });

  await scenario("A longer prerelease identifier list wins after an otherwise equal prefix", async fixture => {
    await checkActiveComparison(fixture, "3.0.0-beta", "3.0.0-beta.1", true);
  });

  await scenario("Prerelease labels sort lexically before their numeric suffixes are considered", async fixture => {
    await checkActiveComparison(fixture, "3.0.0-beta.42", "3.0.0-rc.1", true);
  });

  await scenario("An active release older than the compiled binary cannot lower the comparison baseline", async fixture => {
    seedActive(fixture);
    const compiled = /^marrow (\S+)$/m.exec(ok(await fixture.cli(["version"])))?.[1];
    assert(compiled);
    const before = snapshot(fixture);
    await withReleaseServer(() => manifest({ version: compiled }), async (url, requests) => {
      assert.equal(ok(await fixture.cli(updateArgs(url, "--check"))), `Marrow ${compiled} is already up to date (stable).`);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Manifest version tags are canonicalized with prerelease and build metadata intact", async fixture => {
    seedActive(fixture, "3.0.0");
    const before = snapshot(fixture);
    await withReleaseServer(() => manifest({ version: " v3.1.0-rc.1+linux.2 " }), async (url, requests) => {
      assert.equal(ok(await fixture.cli(updateArgs(url, "--check"))),
        "Update available: Marrow 3.1.0-rc.1+linux.2 (current: 3.0.0, channel: stable).\nRun 'marrow update' to install.");
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("A manifest with a leading-zero prerelease rejects the candidate before downloading", async fixture => {
    await rejectedManifest(fixture, () => manifest({ version: "3.0.0-rc.01" }),
      /^update check failed: .*InvalidSemVer.*leading zero in numeric prerelease identifier: 01/);
  });

  await scenario("Manifest without a version reports the missing required field", async fixture => {
    await rejectedManifest(fixture, () => Response.json({ channel: "stable" }),
      /^update check failed: .*MissingField.*version/);
  });

  await scenario("A JSON array from the manifest route is rejected as the wrong root type", async fixture => {
    await rejectedManifest(fixture, () => Response.json([{ version: newRelease }]),
      /^update check failed: .*InvalidJson.*manifest root must be a JSON object/);
  });

  await scenario("Older manifests with no channel still describe stable releases", async fixture => {
    seedActive(fixture, "3.0.0");
    await withReleaseServer(() => Response.json({ version: newRelease, appimage: null, tarball: null }),
      async (url, requests) => {
        assert.equal(ok(await fixture.cli(updateArgs(url, "--check"))),
          "Update available: Marrow 999.1.0 (current: 3.0.0, channel: stable).\nRun 'marrow update' to install.");
        assert.deepEqual(requests, [`GET ${manifestPath}`]);
      });
  });

  await scenario("Manifest notes retain Unicode and line breaks with outer whitespace trimmed", async ({ cli }) => {
    await withReleaseServer(() => manifest({ notes: " \nMise à jour Linux\nFixes startup.\n " }), async (url, requests) => {
      assert.match(ok(await cli(updateArgs(url, "--check"))),
        /^Update available: .*\n  Notes: Mise à jour Linux\nFixes startup\.\nRun 'marrow update' to install\.$/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
  });

  await scenario("An asset with a missing checksum is rejected before either asset is selected", async fixture => {
    await rejectedManifest(fixture, () => manifest({ tarball: { url: "/marrow.tar.gz", size: 42 } }),
      /^update check failed: .*MissingField.*tarball\.sha256/);
  });

  await scenario("A negative manifest asset size is rejected as invalid metadata", async fixture => {
    await rejectedManifest(fixture, () => manifest({
      tarball: { ...asset("/marrow.tar.gz", Buffer.from("archive")), size: -1 },
    }), /^update check failed: .*InvalidField.*tarball\.size.*expected non-negative integer/);
  });

  await scenario("A clean tarball install publishes a top-level bin directory with no rollback history", async fixture => {
    const { cli, install, versions, previous } = fixture;
    const bytes = await packRelease(fixture, { direct: true });
    await withTarball(bytes, async (url, requests) => {
      const result = ok(await cli(updateArgs(url)));
      assert(result.startsWith(`Updated Marrow to ${newRelease} (${join(versions, newRelease)}).\n`), result);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease);
    assert.deepEqual(readdirSync(versions), [newRelease]);
    assert.equal(statSync(install).mode & 0o777, 0o755);
    assert.equal(statSync(versions).mode & 0o777, 0o755);
    assert.equal(existsSync(previous), false);
    assert.match(ok(await cli(["versions"])), /^  \* 999\.1\.0  \(current\)$/m);
  });

  await scenario("A first install from a legacy archive publishes only its three bundled launchers", async fixture => {
    const bytes = await packRelease(fixture, { legacy: true });
    await withTarball(bytes, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease, stack.slice(1));
    assert.deepEqual(readdirSync(fixture.binDir).sort(), ["chmod", "mito", "ribo", "ribod"]);
    const report = await doctorJson(fixture);
    assert.equal(checkNamed(report, "install").ok, true);
    assert.equal(checkNamed(report, "binary:marrow").ok, false);
  });

  await scenario("An older bundle without Marrow cannot replace a managed four-binary release", async fixture => {
    await rejectedArchive(fixture, await packRelease(fixture, { legacy: true }), /^tarball update failed: .*MissingBinary.*bin\/marrow/);
  });

  await scenario("A valid checksum cannot make a truncated compressed release installable", async fixture => {
    const bytes = await packRelease(fixture, { legacy: true });
    await rejectedArchive(fixture, bytes.subarray(0, Math.floor(bytes.length / 2)),
      /^tarball update failed: .*ExtractFailed/);
  });

  await scenario("Tarball launcher conflicts are detected before changing the managed installation", async fixture => {
    const bytes = await packRelease(fixture);
    seedActive(fixture);
    const conflict = join(fixture.binDir, "ribo");
    unlinkSync(conflict);
    mkdirSync(conflict);
    writeFileSync(join(conflict, "README"), "local directory");
    const before = [readlinkSync(fixture.current), readFileSync(fixture.previous, "utf8"), readdirSync(fixture.versions)];
    await withTarball(bytes, async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*Io.*cannot replace directory .*ribo with symlink/);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assert.deepEqual([readlinkSync(fixture.current), readFileSync(fixture.previous, "utf8"), readdirSync(fixture.versions)], before);
    assert.equal(readFileSync(join(conflict, "README"), "utf8"), "local directory");
    assertPublished(fixture, oldRelease, ["marrow", "mito", "ribod"]);
  });

  await scenario("Force installs an older offered release and records the superseded active version", async fixture => {
    const older = "2.1.0";
    const active = "3.0.0";
    seedActive(fixture, active);
    const bytes = await packRelease(fixture, { version: older });
    const before = snapshot(fixture);
    await withTarball(bytes, async (url, requests) => {
      assert.equal(ok(await fixture.cli(updateArgs(url))), "Marrow 3.0.0 is already up to date (stable).");
      assert.deepEqual(snapshot(fixture), before);
      assert.match(ok(await fixture.cli(updateArgs(url, "--force"))), /^Updated Marrow to 2\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${manifestPath}`, `GET ${archivePath}`]);
    }, { version: older });
    assertPublished(fixture, older);
    assert.equal(readFileSync(fixture.previous, "utf8"), `${active}\n`);
    assert.deepEqual(readdirSync(fixture.versions).sort(), [older, active]);
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 3\.0\.0 /);
    assertPublished(fixture, active);
  });

  await scenario("Forced same-version reinstall replaces the old release without rewriting rollback history", async fixture => {
    seedActive(fixture, newRelease);
    const inventory = join(fixture.current, "release-notes.txt");
    writeFileSync(inventory, "original release\n");
    const previous = readFileSync(fixture.previous);
    const bytes = await packRelease(fixture, {
      configure(bundle) { writeFileSync(join(bundle, "release-notes.txt"), "reissued release\n"); },
    });
    await withTarball(bytes, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "--force"))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease);
    assert.equal(readFileSync(inventory, "utf8"), "reissued release\n");
    assert.deepEqual(readFileSync(fixture.previous), previous);
    assert.deepEqual(readdirSync(fixture.versions), [newRelease]);
  });

  await scenario("A tarball publishes an additional bundled tool with executable permissions", async fixture => {
    seedActive(fixture);
    const bytes = await packRelease(fixture, {
      configure(bundle) {
        const tool = join(bundle, "bin/marrow-tool");
        copyFileSync(fixture.bin, tool);
        chmodSync(tool, 0o644);
      },
    });
    await withTarball(bytes, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease, [...stack, "marrow-tool"]);
    assert.equal(ok(await run([join(fixture.binDir, "marrow-tool"), "version"], fixture.root, fixture.env)),
      ok(await fixture.cli(["version"])));
    assert.deepEqual(readdirSync(fixture.versions).sort(), [oldRelease, newRelease]);
  });

  await scenario("The tarball download follows a release asset redirect and verifies the final bytes", async fixture => {
    const bytes = await packRelease(fixture);
    const cdnPath = "/releases/marrow.tar.gz";
    await withReleaseServer((path, url) => {
      if (path === manifestPath) return manifest({ tarball: asset(new URL(archivePath, url).href, bytes) });
      if (path === archivePath) return new Response(null, { status: 308, headers: { Location: cdnPath } });
      return path === cdnPath ? new Response(bytes) : new Response(null, { status: 404 });
    }, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`, `GET ${cdnPath}`]);
    });
    assertPublished(fixture, newRelease);
    assert.equal(digest(readFileSync(join(fixture.current, "bin/marrow"))), digest(readFileSync(fixture.bin)));
    assert.deepEqual(readdirSync(fixture.versions), [newRelease]);
  });

  await scenario("AppImage publish accepts uppercase SHA-256 metadata and leaves existing readers on the old inode", async fixture => {
    const app = join(fixture.root, "Marrow.AppImage");
    const old = Buffer.from("installed AppImage bytes");
    const replacement = readFileSync(fixture.bin);
    writeFileSync(app, old, { mode: 0o755 });
    const fd = openSync(app, "r");
    const inode = statSync(app).ino;
    const endpoint = "/Marrow.AppImage";
    try {
      await withReleaseServer((path, url) => {
        const meta = asset(new URL(endpoint, url).href, replacement);
        if (path === manifestPath) return manifest({ appimage: { ...meta, sha256: meta.sha256.toUpperCase() } });
        return path === endpoint ? new Response(replacement) : new Response(null, { status: 404 });
      }, async (url, requests) => {
        assert.match(ok(await fixture.cli(updateArgs(url), { APPIMAGE: app })), /^Updated Marrow AppImage to 999\.1\.0 /);
        assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${endpoint}`]);
      });
      assert.deepEqual(readFileSync(fd), old);
      assert.notEqual(statSync(app).ino, inode);
      assert.equal(digest(readFileSync(app)), digest(replacement));
      assert.match(ok(await run([app, "version"], fixture.root, { ...fixture.env, APPIMAGE: app })), /^  install: appimage /m);
      assert(!readdirSync(fixture.root).some(name => name.startsWith(".marrow-appimage-")));
    } finally {
      closeSync(fd);
    }
  });

  await scenario("AppImage mode selects the AppImage even when the manifest also offers a tarball", async fixture => {
    const app = join(fixture.root, "Marrow.AppImage");
    const bytes = readFileSync(fixture.bin);
    const endpoint = "/Marrow.AppImage";
    await withReleaseServer((path, url) => {
      if (path === manifestPath) return manifest({
        appimage: asset(new URL(endpoint, url).href, bytes),
        tarball: asset(new URL(archivePath, url).href, Buffer.from("unused")),
      });
      return path === endpoint ? new Response(bytes) : new Response(null, { status: 404 });
    }, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url), { APPIMAGE: app })), /^Updated Marrow AppImage to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${endpoint}`]);
    });
    assert.equal(digest(readFileSync(app)), digest(bytes));
    assert.equal(statSync(app).mode & 0o777, 0o755);
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("AppImage check-only reports the release without creating the destination directory", async fixture => {
    const parent = join(fixture.root, "Applications");
    const app = join(parent, "Marrow.AppImage");
    await withReleaseServer((path, url) => path === manifestPath
      ? manifest({ appimage: asset(new URL("/Marrow.AppImage", url).href, readFileSync(fixture.bin)) })
      : new Response(null, { status: 404 }),
    async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "--check"), { APPIMAGE: app })), /^Update available: Marrow 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
      assert.equal(existsSync(parent), false);
    });
  });

  await scenario("AppImage channel configuration lives beside the image and drives release selection", async fixture => {
    const dir = join(fixture.root, "Applications");
    const app = join(dir, "Marrow.AppImage");
    mkdirSync(dir);
    writeFileSync(app, "installed image", { mode: 0o755 });
    const env = { APPIMAGE: ` ${app} `, MARROW_HOME: fixture.install, MARROW_CHANNEL: "stable" };
    assert.match(ok(await fixture.cli(["channel", "nightly"], env)), /channel set to 'nightly'/);
    assert.equal(readFileSync(join(dir, "channel"), "utf8"), "nightly\n");
    assert.equal(ok(await fixture.cli(["channel"], env)), "nightly");
    await withReleaseServer(path => path === "/nightly/latest-linux.json"
      ? manifest({ channel: "nightly" }) : new Response(null, { status: 404 }),
    async (url, requests) => {
      assert.match(ok(await fixture.cli(["update", "--check"], { ...env, MARROW_RELEASE_BASE_URL: url.href })), /channel: nightly\)/);
      assert.deepEqual(requests, ["GET /nightly/latest-linux.json"]);
    });
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("A directory at the channel config path survives a refused channel change", async ({ cli, install }) => {
    const channel = join(install, "channel");
    mkdirSync(channel, { recursive: true });
    writeFileSync(join(channel, "saved"), "local file");
    fails(await cli(["channel", "nightly"]), 1, /^failed saving channel: .*cannot replace .*channel with a channel file/);
    assert.equal(ok(await cli(["channel"])), "stable");
    assert.deepEqual(readdirSync(install), ["channel"]);
    assert.equal(readFileSync(join(channel, "saved"), "utf8"), "local file");
  });

  await scenario("Custom versioned home keeps its channel state separate from the default home", async ({ cli, root, install }) => {
    const custom = join(root, "custom");
    const env = { MARROW_HOME: ` ${custom}/ ` };
    assert.match(ok(await cli(["channel", "nightly"], env)), /channel set to 'nightly'/);
    assert.equal(ok(await cli(["channel"])), "stable");
    assert.match(ok(await cli(["version"], env)), /^  channel: nightly$/m);
    assert.equal(readFileSync(join(custom, "channel"), "utf8"), "nightly\n");
    assert.equal(existsSync(install), false);
  });

  await scenario("Named rollback recreates a missing launcher directory at the configured location", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    const customBin = join(fixture.root, "missing", "launchers");
    assert.match(ok(await fixture.cli(["rollback", "2.0.0"], { MARROW_BIN_DIR: customBin })),
      /^Rolled back Marrow to 2\.0\.0 /);
    assertPublished({ ...fixture, binDir: customBin }, "2.0.0");
    assert.equal(statSync(customBin).mode & 0o777, 0o755);
    assert.equal(readFileSync(fixture.previous, "utf8"), "3.0.0\n");
  });

  await scenario("Named rollback accepts a release tag and preserves its build identifier in history", async fixture => {
    seedActive(fixture, "3.0.0+local");
    const target = "2.0.0-rc.1+linux";
    seedRelease(join(fixture.versions, target), target, fixture.bin);
    assert.equal(ok(await fixture.cli(["rollback", `v${target}`])),
      `Rolled back Marrow to v${target} (${join(fixture.versions, target)}).`);
    assertPublished(fixture, target);
    assert.equal(readFileSync(fixture.previous, "utf8"), "3.0.0+local\n");
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 3\.0\.0\+local /);
    assert.equal(readFileSync(fixture.previous, "utf8"), `${target}\n`);
  });

  await scenario("Rollback without an active link uses the release before the newest intact install", async fixture => {
    for (const version of ["2.0.0", "2.1.0", "2.2.0"]) {
      seedRelease(join(fixture.versions, version), version, fixture.bin);
    }
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 2\.1\.0 /);
    assertPublished(fixture, "2.1.0");
    assert.equal(existsSync(fixture.previous), false);
  });

  await scenario("Rolling back to the active version repairs its missing launcher without changing history", async fixture => {
    seedActive(fixture, "3.0.0");
    writeFileSync(fixture.previous, "2.0.0\n");
    unlinkSync(join(fixture.binDir, "mito"));
    assert.match(ok(await fixture.cli(["rollback", "3.0.0"])), /^Rolled back Marrow to 3\.0\.0 /);
    assertPublished(fixture, "3.0.0");
    assert.equal(readFileSync(fixture.previous, "utf8"), "2.0.0\n");
  });

  await scenario("A directory in the rollback launcher plan leaves current and previous version intact", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    const collision = join(fixture.binDir, "ribod");
    unlinkSync(collision);
    mkdirSync(collision);
    const previous = readFileSync(fixture.previous);
    fails(await fixture.cli(["rollback", "2.0.0"]), 1, /^rollback failed: .*Io.*ribod/);
    assertPublished(fixture, "3.0.0", ["marrow", "mito", "ribo"]);
    assert.deepEqual(readdirSync(collision), []);
    assert.deepEqual(readFileSync(fixture.previous), previous);
    assert.deepEqual(readdirSync(fixture.versions).sort(), ["2.0.0", "3.0.0"]);
  });

  await scenario("Doctor reports a healthy stack with the real Bun executable and live daemon", async fixture => {
    seedActive(fixture);
    const bun = Bun.which("bun");
    assert(bun, "bun is required for the doctor health check");
    symlinkSync(realpathSync(bun), join(fixture.binDir, "bun"));
    await withRibod(fixture, async () => {
      const env = { WAYLAND_DISPLAY: "wayland-0" };
      const report = await doctorJson(fixture, env);
      assert.equal(report.ok, true);
      assert.deepEqual(report.checks.filter(check => !check.ok), []);
      assert.deepEqual(checkNamed(report, "bun"), { name: "bun", ok: true, detail: `bun ${Bun.version}` });
      const human = ok(await fixture.cli(["doctor"], env));
      assert.match(human, /^Marrow Doctor \(v\S+, channel: stable\)$/m);
      for (const check of report.checks) assert(human.includes(`[ok]  ${check.name}: ${check.detail}`), human);
    });
  });

  await scenario("Doctor finds the default daemon socket under HOME when XDG_DATA_HOME is relative", async fixture => {
    const fallback = join(fixture.home, ".local/share/pi/pis/default");
    mkdirSync(fallback, { recursive: true });
    linkRibod(fixture);
    const env = { XDG_DATA_HOME: "portable-data" };
    await withRibod({ ...fixture, piDir: fallback }, async ({ pid }) => {
      assert.deepEqual(checkNamed(await doctorJson(fixture, env), "ribod"), {
        name: "ribod", ok: true, detail: `running (${join(fallback, "server.sock")})`,
      });
      assert.equal(checkNamed(await doctorJson(fixture), "ribod").ok, false);
      const status = JSON.parse(ok(await fixture.cli(["daemon"], env)));
      assert.equal(status.pid, pid);
    });
  });

  await scenario("Daemon forwards explicit status paths containing spaces to the real daemon", async fixture => {
    linkRibod(fixture);
    const alternate = join(fixture.root, "second profile");
    mkdirSync(alternate);
    await withRibod({ ...fixture, piDir: alternate }, async ({ pid, port }) => {
      fails(await fixture.cli(["daemon"]), 1, /^not running\n$/);
      const status = JSON.parse(ok(await fixture.cli(["daemon", "status", "--dir", alternate])));
      assert.equal(status.kind, "running");
      assert.equal(status.pid, pid);
      assert.equal(status.port, port);
    });
    assert.throws(() => lstatSync(join(alternate, "server.sock")), { code: "ENOENT" });
  });

  await scenario("Daemon forwards companion help, version, and parser errors with their original exit codes", async fixture => {
    linkRibod(fixture);
    for (const args of [["--version"], ["--help"], ["status", "--dir"]]) {
      const direct = await run([ribodBin, ...args], fixture.root, fixture.env);
      assert.equal(direct.code, args[0] === "status" ? 2 : 0);
      const forwarded = await fixture.cli(["daemon", ...args]);
      assert.equal(forwarded.code, direct.code);
      assert.equal(forwarded.signal, null);
      assert.equal(forwarded.stdout.trimEnd(), direct.stdout.trimEnd());
      assert.equal(forwarded.stderr.trimEnd(), direct.stderr.trimEnd());
    }
  });

  await scenario("SIGTERM removes daemon runtime files and doctor immediately reports the service down", async fixture => {
    linkRibod(fixture);
    await withRibod(fixture, async ({ stop }) => {
      assert.equal(checkNamed(await doctorJson(fixture), "ribod").ok, true);
      const result = await stop("SIGTERM");
      assert.equal(result.code, 0, JSON.stringify(result));
      assert.equal(result.signal, null);
    });
    await assertRibodStopped(fixture);
    assert.deepEqual(checkNamed(await doctorJson(fixture), "ribod"), {
      name: "ribod", ok: false,
      detail: `not running (${join(fixture.piDir, "server.sock")}; start with 'marrow daemon start')`,
    });
  });

  await scenario("Initial UI preferences create the absolute data tree and a 0644 file under umask 0002", async fixture => {
    const data = join(fixture.root, "new-data");
    const prefs = join(data, "pi/pis/default/ribo-ui-prefs.json");
    const env = { XDG_DATA_HOME: data };
    assert.match(ok(await fixture.cli(["ui", "native"], env)), /^Ribo UI: native /);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { ui_mode: "native" });
    assert.equal(statSync(prefs).mode & 0o777, 0o644);
    for (const part of ["", "pi", "pi/pis", "pi/pis/default"]) {
      assert.equal(statSync(join(data, part)).mode & 0o777, 0o755);
    }
    assert.equal(existsSync(fixture.prefs), false);
  });

  await scenario("An obsolete UI mode falls back to webview and a valid write repairs the field", async ({ cli, prefs }) => {
    writeFileSync(prefs, '{"ui_mode":"classic","theme":"midnight"}\n', { mode: 0o640 });
    assert.match(ok(await cli(["ui"])), /^Ribo UI: webview /);
    assert.match(ok(await cli(["labs", "native"])), /^Ribo UI: native /);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { ui_mode: "native", theme: "midnight" });
    assert.equal(statSync(prefs).mode & 0o777, 0o640);
  });

  await scenario("A file occupying the data root prevents UI writes without disturbing either profile", async fixture => {
    const blocked = join(fixture.root, "blocked-data");
    writeFileSync(blocked, "old download");
    fails(await fixture.cli(["ui", "native"], { XDG_DATA_HOME: blocked }), 1, /^Could not save UI preferences to /);
    assert.equal(readFileSync(blocked, "utf8"), "old download");
    assert.equal(existsSync(fixture.prefs), false);
  });

  await scenario("An online check reaps abandoned tarball staging before falling back to a manifest error", async fixture => {
    const { stage } = await interruptedDownload(fixture, "tarball");
    const previous = readFileSync(fixture.previous);
    await withReleaseServer(() => new Response(null, { status: 503 }), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url, "--check")), 1, /^update check failed: .*HttpStatus.*503/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.throws(() => lstatSync(stage), { code: "ENOENT" });
    assertPublished(fixture, oldRelease);
    assert.deepEqual(readFileSync(fixture.previous), previous);
  });

  await scenario("Offline AppImage upgrade clears a stopped download and makes no new connection", async fixture => {
    const { stage, app, env } = await interruptedDownload(fixture, "appimage");
    await withTcpServer(socket => socket.destroy(), async (url, count) => {
      assert.equal(ok(await fixture.cli(["--offline", ...updateArgs(url)], env)),
        "Offline: update check skipped (--offline is set).");
      assert.equal(count(), 0);
    });
    assert.throws(() => lstatSync(stage), { code: "ENOENT" });
    assert.equal(readFileSync(app, "utf8"), "installed");
    assert.equal(statSync(app).mode & 0o777, 0o755);
  });
}

async function batchFive() {
  await scenario("Rollback rejects list mode combined with a target in either argument order", async fixture => {
    seedActive(fixture);
    seedRelease(join(fixture.versions, newRelease), newRelease, fixture.bin);
    const before = snapshot(fixture);
    for (const args of [["rollback", "--list", newRelease], ["rollback", newRelease, "-l"]]) {
      fails(await fixture.cli(args), 2, /--list cannot be combined with a rollback version/);
    }
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("A parent-directory rollback operand fails at the usage boundary", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback", ".."]), 2, /rollback requires an installed version name/);
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Version inventory excludes manually copied directories named with a release tag", async fixture => {
    seedActive(fixture);
    seedRelease(join(fixture.versions, `v${newRelease}`), newRelease, fixture.bin);
    const listing = ok(await fixture.cli(["versions"]));
    assert.equal(listing, `Installed Marrow versions (${fixture.versions}):\n  * ${oldRelease}  (current)`);
    assert.equal(ok(await fixture.cli(["rollback", "-l"])), listing);
    fails(await fixture.cli(["rollback"]), 1, /no previous valid installed Marrow version/);
    assert.equal(readlinkSync(fixture.current), `versions/${oldRelease}`);
  });

  await scenario("An imported current link with a release-tag alias does not become the update baseline", async fixture => {
    seedActive(fixture, newRelease);
    seedRelease(join(fixture.versions, `v${newRelease}`), newRelease, fixture.bin);
    unlinkSync(fixture.current);
    symlinkSync(`versions/v${newRelease}`, fixture.current);
    const version = ok(await fixture.cli(["version"]));
    const compiled = /^marrow (\S+)/.exec(version)?.[1];
    assert(compiled, version);
    assert.equal(version.split("\n")[1], `  active:  ${compiled}`);
    await withReleaseServer(() => manifest({ version: "998.1.0" }), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "--check"))), /^Update available: Marrow 998\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.equal(readlinkSync(fixture.current), `versions/v${newRelease}`);
  });

  await scenario("Equal-precedence build variants have deterministic list order and implicit rollback selection", async fixture => {
    seedActive(fixture, "999.2.0");
    for (const version of ["999.1.0+z", "999.1.0+a"]) {
      seedRelease(join(fixture.versions, version), version, fixture.bin);
    }
    assert.deepEqual(ok(await fixture.cli(["versions"])).split("\n").slice(1),
      ["  * 999.2.0  (current)", "    999.1.0+z", "    999.1.0+a"]);
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 999\.1\.0\+z /);
    assertPublished(fixture, "999.1.0+z");
    assert.equal(readFileSync(fixture.previous, "utf8"), "999.2.0\n");
  });

  await scenario("A channel symlink cannot override the environment or the update route", async fixture => {
    seedActive(fixture);
    const external = join(fixture.root, "shared-channel");
    const channel = join(fixture.install, "channel");
    writeFileSync(external, "nightly\n");
    symlinkSync(external, channel);
    const env = { MARROW_CHANNEL: "stable" };
    assert.equal(ok(await fixture.cli(["channel"], env)), "stable");
    await withReleaseServer(() => manifest(), async (url, requests) => {
      assert.match(ok(await fixture.cli(["update", "--check"], { ...env, MARROW_RELEASE_BASE_URL: url.href })),
        /^Update available: Marrow 999\.1\.0 \(current: \S+, channel: stable\)\./);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.equal(readlinkSync(channel), external);
    assert.equal(readFileSync(external, "utf8"), "nightly\n");
  });

  await scenario("Rollback ignores symlinked history and leaves the other installation's history alone", async fixture => {
    seedActive(fixture, "999.3.0");
    for (const version of ["999.1.0", "999.2.0"]) {
      seedRelease(join(fixture.versions, version), version, fixture.bin);
    }
    const external = join(fixture.root, "other-history");
    writeFileSync(external, "999.1.0\n");
    unlinkSync(fixture.previous);
    symlinkSync(external, fixture.previous);
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 999\.2\.0 /);
    assertPublished(fixture, "999.2.0");
    assert.equal(readFileSync(external, "utf8"), "999.1.0\n");
    assert(lstatSync(fixture.previous).isFile());
    assert.equal(readFileSync(fixture.previous, "utf8"), "999.3.0\n");
  });

  await scenario("A rollback target missing execute permission becomes eligible after repair", async fixture => {
    seedActive(fixture);
    const target = join(fixture.versions, newRelease);
    seedRelease(target, newRelease, fixture.bin);
    const daemon = join(target, "bin", "ribod");
    chmodSync(daemon, 0o644);
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback", newRelease]), 1, /^rollback failed: .*MissingBinary.*ribod/);
    assert.deepEqual(snapshot(fixture), before);
    chmodSync(daemon, 0o755);
    assert.match(ok(await fixture.cli(["rollback", newRelease])), /^Rolled back Marrow to 999\.1\.0 /);
    assertPublished(fixture, newRelease);
  });

  await scenario("An occupied versions path reports an empty inventory and cannot be overwritten by update", async fixture => {
    mkdirSync(fixture.install);
    writeFileSync(fixture.versions, "installer recovery marker");
    assert.equal(ok(await fixture.cli(["versions"])), `No versioned Marrow releases installed under ${fixture.versions}.`);
    await withTarball(Buffer.from("unused asset"), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*failed creating .*\/versions/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.equal(readFileSync(fixture.versions, "utf8"), "installer recovery marker");
    assert.equal(existsSync(fixture.current), false);
  });

  await scenario("Duplicate UI mode keys fall back on read and are replaced by one canonical value", async ({ cli, prefs }) => {
    const saved = '{"ui_mode":"native","ui\\u005fmode":"webview","appearance":{"scale":1.25}}\n';
    writeFileSync(prefs, saved, { mode: 0o600 });
    assert.match(ok(await cli(["ui"])), /^Ribo UI: webview /);
    assert.equal(readFileSync(prefs, "utf8"), saved);
    assert.match(ok(await cli(["ui", "native"])), /^Ribo UI: native /);
    const repaired = readFileSync(prefs, "utf8");
    assert.deepEqual(JSON.parse(repaired), { appearance: { scale: 1.25 }, ui_mode: "native" });
    assert.equal(repaired.match(/"ui_mode"/g)?.length, 1);
    assert(!repaired.includes("\\u005f"));
    assert.equal(statSync(prefs).mode & 0o777, 0o600);
  });

  await scenario("A UI mode stored as a number falls back and can be repaired without resetting appearance", async ({ cli, prefs }) => {
    writeFileSync(prefs, '{"ui_mode":1,"appearance":{"theme":"dark"}}');
    assert.match(ok(await cli(["ui"])), /^Ribo UI: webview /);
    assert.match(ok(await cli(["ui", "native"])), /^Ribo UI: native /);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { appearance: { theme: "dark" }, ui_mode: "native" });
  });

  await scenario("A JSON array in the preference file survives a failed save", async ({ cli, prefs, piDir }) => {
    const contents = '[{"ui_mode":"native"}]\n';
    writeFileSync(prefs, contents);
    assert.match(ok(await cli(["ui"])), /^Ribo UI: webview /);
    fails(await cli(["ui", "native"]), 1, /^Could not save UI preferences to /);
    assert.equal(readFileSync(prefs, "utf8"), contents);
    assert.deepEqual(readdirSync(piDir), ["ribo-ui-prefs.json"]);
  });

  await scenario("An empty XDG data override writes preferences under the isolated HOME", async fixture => {
    const env = { XDG_DATA_HOME: "" };
    const prefs = join(fixture.home, ".local/share/pi/pis/default/ribo-ui-prefs.json");
    const output = ok(await fixture.cli(["ui", "native"], env));
    assert(output.includes(`Preferences: ${prefs}`), output);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), { ui_mode: "native" });
    assert.match(ok(await fixture.cli(["labs"], env)), /^Ribo UI: native /);
    assert.equal(existsSync(fixture.prefs), false);
  });

  await scenario("An unwritable install home preserves the saved channel and leaves no temporary files", async fixture => {
    assert.match(ok(await fixture.cli(["channel", "nightly"])), /set to 'nightly'/);
    chmodSync(fixture.install, 0o500);
    try {
      fails(await fixture.cli(["channel", "stable"]), 1, /^failed saving channel: .*failed writing channel file/);
      assert.equal(ok(await fixture.cli(["channel"])), "nightly");
      assert.deepEqual(readdirSync(fixture.install), ["channel"]);
    } finally {
      chmodSync(fixture.install, 0o700);
    }
  });

  await scenario("A new nightly channel creates 0755 install directories and canonical state", async fixture => {
    const home = join(fixture.root, "install location", "managed");
    const env = { MARROW_HOME: home };
    assert.match(ok(await fixture.cli(["channel", "nightly"], env)), /set to 'nightly'/);
    for (const dir of [dirname(home), home]) assert.equal(statSync(dir).mode & 0o777, 0o755);
    assert.equal(readFileSync(join(home, "channel"), "utf8"), "nightly\n");
    assert.equal(statSync(join(home, "channel")).mode & 0o022, 0);
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("Doctor times out a stalled Bun probe and reaps the probe process", async fixture => {
    const pidFile = join(fixture.root, "bun.pid");
    writeFileSync(join(fixture.binDir, "bun"), '#!/bin/sh\nprintf "%s\\n" "$$" > "$PROBE_PID_FILE"\nexec /bin/sleep 3\n',
      { mode: 0o755 });
    const start = performance.now();
    const report = await doctorJson(fixture, { PROBE_PID_FILE: pidFile });
    assert.equal(checkNamed(report, "bun").ok, false);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert(Number.isInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert(performance.now() - start < 2_500, "doctor waited for the probe to exit naturally");
  });

  await scenario("Doctor rejects a noisy Bun probe that exceeds the output cap", async fixture => {
    writeFileSync(join(fixture.binDir, "bun"), `#!/bin/sh\nprintf '%s\\n' '${"diagnostic ".repeat(500)}'\n`,
      { mode: 0o755 });
    const report = await doctorJson(fixture);
    assert.equal(checkNamed(report, "bun").ok, false);
    assert.equal(checkNamed(report, "bun").detail, "bun not found on PATH (needed for Pi TypeScript extensions)");
  });

  await scenario("Doctor identifies the managed daemon even when a different executable is first on PATH", async fixture => {
    seedActive(fixture);
    const managed = join(fixture.versions, oldRelease, "bin", "ribod");
    copyFileSync(ribodBin, managed);
    const path = join(fixture.root, "alternate-bin");
    mkdirSync(path);
    symlinkSync(process.execPath, join(path, "ribod"));
    const env = { PATH: path };
    const report = await doctorJson(fixture, env);
    assert.deepEqual(checkNamed(report, "binary:ribod"), { name: "binary:ribod", ok: true, detail: managed });
    assert.equal(checkNamed(report, "path").ok, false);
    const direct = ok(await run([ribodBin, "--help"], fixture.root, fixture.env));
    assert.equal(ok(await fixture.cli(["daemon", "--help"], env)), direct);
  });

  await scenario("Daemon discovery falls through an unexecutable launcher to a real PATH companion", async fixture => {
    writeFileSync(join(fixture.binDir, "ribod"), "old launcher\n", { mode: 0o644 });
    const path = join(fixture.root, "system-bin");
    mkdirSync(path);
    symlinkSync(ribodBin, join(path, "ribod"));
    await withRibod(fixture, async ({ pid, port }) => {
      const env = { PATH: path };
      const status = JSON.parse(ok(await fixture.cli(["daemon"], env)));
      assert.equal(status.kind, "running");
      assert.equal(status.pid, pid);
      assert.equal(status.port, port);
      assert.equal(checkNamed(await doctorJson(fixture, env), "binary:ribod").detail, join(path, "ribod"));
    });
    assert.equal(readFileSync(join(fixture.binDir, "ribod"), "utf8"), "old launcher\n");
  });

  await scenario("Daemon discovery reports searched paths when no companion exists", async fixture => {
    mkdirSync(join(fixture.binDir, "ribod"));
    fails(await fixture.cli(["daemon"]), 1, /^could not find 'ribod' binary in .*\/current\/bin, .*\/\.local\/bin, or PATH\./);
    assert.equal(checkNamed(await doctorJson(fixture), "binary:ribod").ok, false);
    assert(lstatSync(join(fixture.binDir, "ribod")).isDirectory());
  });

  await scenario("AppImage mode finds a real daemon beside the image with an empty PATH", async fixture => {
    const dir = join(fixture.root, "desktop bundle");
    mkdirSync(dir);
    symlinkSync(ribodBin, join(dir, "ribod"));
    const app = join(dir, "Marrow.AppImage");
    copyFileSync(fixture.bin, app);
    const env = { APPIMAGE: `  ${app}  `, PATH: "" };
    assert.match(ok(await fixture.cli(["version"], env)), /install: appimage \(/);
    await withRibod(fixture, async ({ pid }) => {
      const status = JSON.parse(ok(await fixture.cli(["daemon", "status"], env)));
      assert.equal(status.pid, pid);
      const report = await doctorJson(fixture, env);
      assert.equal(checkNamed(report, "install").detail, `AppImage: ${app} (channel: stable)`);
      assert.equal(checkNamed(report, "binary:ribod").detail, join(dir, "ribod"));
    });
  });

  await scenario("Daemon launches the real companion through a relative PATH directory", async fixture => {
    const path = "tools";
    mkdirSync(join(fixture.root, path));
    symlinkSync(ribodBin, join(fixture.root, path, "ribod"));
    await withRibod(fixture, async ({ pid }) => {
      const status = JSON.parse(ok(await fixture.cli(["daemon", "status"], { PATH: path })));
      assert.equal(status.pid, pid);
    });
  });

  await scenario("Offline environment values are normalized and an explicit flag controls the skip message", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withTcpServer(socket => socket.destroy(), async (url, connections) => {
      const args = updateArgs(url, "--force");
      for (const env of [{ MARROW_OFFLINE: " YeS " }, { PI_OFFLINE: " On " }]) {
        assert.equal(ok(await fixture.cli(args, env)), "Offline: update check skipped (MARROW_OFFLINE or PI_OFFLINE is set).");
      }
      assert.equal(ok(await fixture.cli([...args, "--offline"], { PI_OFFLINE: "true" })),
        "Offline: update check skipped (--offline is set).");
      assert.equal(connections(), 0);
    });
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("Offline mode ignores a broken saved URL while online mode reports it", async fixture => {
    const env = { MARROW_UPDATE_URL: "incomplete-download-url" };
    assert.equal(ok(await fixture.cli(["update", "--check"], { ...env, MARROW_OFFLINE: "1" })),
      "Offline: update check skipped (MARROW_OFFLINE or PI_OFFLINE is set).");
    fails(await fixture.cli(["update", "--check"], env), 1, /^invalid update manifest URL\n$/);
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("An invalid channel operand is rejected before a reachable manifest can be fetched", async fixture => {
    await withTcpServer(socket => socket.destroy(), async (url, connections) => {
      fails(await fixture.cli(updateArgs(url, "--channel", "preview")), 2, /invalid channel 'preview'/);
      assert.equal(connections(), 0);
    });
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("A nightly update honors the normalized environment when channel state has not been saved", async fixture => {
    await withReleaseServer(() => manifest({ channel: "nightly" }), async (url, requests) => {
      const result = ok(await fixture.cli(["update", "--check"], {
        MARROW_CHANNEL: " NIGHTLY ", MARROW_RELEASE_BASE_URL: ` ${url.href}// `,
      }));
      assert.match(result, /^Update available: Marrow 999\.1\.0 \(current: \S+, channel: nightly\)\./);
      assert.deepEqual(requests, [`GET /nightly${manifestPath}`]);
    });
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("AppImage updates ignore a newer release active in the separate versioned installation", async fixture => {
    seedActive(fixture, "999.2.0");
    const before = snapshot(fixture);
    const app = join(fixture.root, "Marrow.AppImage");
    copyFileSync(fixture.bin, app);
    await withReleaseServer(() => manifest(), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "--check"), { APPIMAGE: app })),
        /^Update available: Marrow 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
    assert.deepEqual(readFileSync(app), readFileSync(fixture.bin));
  });

  await batchFiveDownloads();
  await batchFivePublication();
}

async function batchFiveDownloads() {
  await scenario("An oversized manifest is rejected before JSON parsing or asset lookup", async fixture => {
    await rejectedManifest(fixture, () => manifest({ notes: "x".repeat(1_048_576) }),
      /^update check failed: .*HTTP 200: body of \d+ bytes over 1048576/, ["--check"]);
  });

  await scenario("A manifest with an empty asset URL fails before selecting a download", async fixture => {
    await rejectedManifest(fixture, () => manifest({ tarball: asset("  ", Buffer.from("release")) }),
      /^update check failed: .*tarball\.url.*url must not be empty/);
  });

  await scenario("An asset reported as a URL string is rejected as invalid manifest metadata", async fixture => {
    await rejectedManifest(fixture, () => manifest({ appimage: "https://example.invalid/Marrow.AppImage" }),
      /^update check failed: .*appimage.*expected object or null/);
  });

  await scenario("A release larger than the download limit is rejected without requesting the asset", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    await withReleaseServer((_path, url) => manifest({
      tarball: { ...asset(new URL(archivePath, url).href, Buffer.from("release")), size: 4_294_967_297 },
    }), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*release asset exceeds the download limit/);
      assert.deepEqual(requests, [`GET ${manifestPath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("A dropped tarball body cleans its partial staging and the same release can be retried", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    const bytes = await packRelease(fixture);
    await withTcpServer(socket => socket.once("data", () => {
      socket.end(Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`),
        bytes.subarray(0, 1024),
      ]));
    }), async (assetUrl, count) => {
      await withReleaseServer(() => manifest({ tarball: asset(new URL(archivePath, assetUrl).href, bytes) }),
        async (url, requests) => {
          fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*download stream error/);
          assert.equal(count(), 1);
          assert.deepEqual(requests, [`GET ${manifestPath}`]);
        });
    });
    assert.deepEqual(snapshot(fixture), before);
    await withTarball(bytes, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease);
  });

  await scenario("A chunked AppImage response installs the compiled executable without Content-Length", async fixture => {
    const app = join(fixture.root, "Marrow.AppImage");
    writeFileSync(app, "old desktop image", { mode: 0o755 });
    const bytes = readFileSync(fixture.bin);
    const path = "/Marrow.AppImage";
    await withReleaseServer((request, url) => request === manifestPath
      ? manifest({ appimage: asset(new URL(path, url).href, bytes) })
      : new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 4096));
          controller.enqueue(bytes.subarray(4096));
          controller.close();
        },
      })), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "--yes"), { APPIMAGE: app })),
        /^Updated Marrow AppImage to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${path}`]);
    });
    assert.equal(digest(readFileSync(app)), digest(bytes));
    assert.equal(statSync(app).mode & 0o777, 0o755);
    assert.match(ok(await run([app, "version"], fixture.root, { ...fixture.env, APPIMAGE: app })), /^marrow \S+/);
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("A chunked AppImage download that ends early leaves the existing executable and mode intact", async fixture => {
    const app = join(fixture.root, "Marrow.AppImage");
    const bytes = Buffer.from("desktop image");
    const path = "/Marrow.AppImage";
    writeFileSync(app, "installed", { mode: 0o750 });
    const before = readdirSync(fixture.root).sort();
    await withTcpServer(socket => socket.once("data", () => {
      socket.end("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\npart\r\n0\r\n\r\n");
    }), async (assetUrl, count) => {
      await withReleaseServer(() => manifest({ appimage: asset(new URL(path, assetUrl).href, bytes) }),
        async (url, requests) => {
          fails(await fixture.cli(updateArgs(url), { APPIMAGE: app }), 1,
            /^AppImage update failed: .*SizeMismatch.*expected: 13.*actual: 4/);
          assert.equal(count(), 1);
          assert.deepEqual(requests, [`GET ${manifestPath}`]);
        });
    });
    assert.deepEqual(readdirSync(fixture.root).sort(), before);
    assert.equal(readFileSync(app, "utf8"), "installed");
    assert.equal(statSync(app).mode & 0o777, 0o750);
  });

  await scenario("The AppImage downloader follows a redirect to a second release host on loopback", async fixture => {
    const app = join(fixture.root, "Marrow.AppImage");
    const bytes = readFileSync(fixture.bin);
    await withReleaseServer(() => new Response(bytes), async (assetServer, assetRequests) => {
      await withReleaseServer((path, url) => path === manifestPath
        ? manifest({ appimage: asset(new URL("/download", url).href, bytes) })
        : new Response(null, { status: 302, headers: { Location: new URL("/final.AppImage", assetServer).href } }),
      async (url, requests) => {
        assert.match(ok(await fixture.cli(updateArgs(url), { APPIMAGE: app })), /^Updated Marrow AppImage to 999\.1\.0 /);
        assert.deepEqual(requests, [`GET ${manifestPath}`, "GET /download"]);
        assert.deepEqual(assetRequests, ["GET /final.AppImage"]);
      });
    });
    assert.equal(digest(readFileSync(app)), digest(bytes));
    assert.equal(statSync(app).mode & 0o777, 0o755);
  });
}

async function batchFivePublication() {
  await scenario("A release with multiple top-level folders requires an explicit root bin directory", async fixture => {
    const bundle = join(fixture.root, "bundle");
    seedRelease(join(bundle, "Marrow"), newRelease, fixture.bin);
    mkdirSync(join(bundle, "docs"));
    writeFileSync(join(bundle, "docs", "README"), "Release documentation");
    await rejectedArchive(fixture, await packReleaseDirectory(fixture, bundle, ["Marrow", "docs"]),
      /^tarball update failed: .*MissingBinary.*\/unpacked\/bin/);
  });

  await scenario("A tarball installs files with spaced paths and preserves bundled documentation", async fixture => {
    const bytes = await packRelease(fixture, { configure(bundle) {
      const docs = join(bundle, "Release notes");
      mkdirSync(docs);
      writeFileSync(join(docs, "Read me.txt"), "Offline release notes\n", { mode: 0o644 });
      chmodSync(join(bundle, "bin", "ribod"), 0o644);
    } });
    await withTarball(bytes, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url, "-y"))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease);
    const notes = join(fixture.current, "Release notes", "Read me.txt");
    assert.equal(readFileSync(notes, "utf8"), "Offline release notes\n");
    assert.equal(statSync(notes).mode & 0o777, 0o644);
    assert.equal(existsSync(join(fixture.binDir, "Read me.txt")), false);
  });

  await scenario("A missing chmod utility fails after verification and cleans extracted staging", async fixture => {
    seedActive(fixture);
    unlinkSync(join(fixture.binDir, "chmod"));
    const before = snapshot(fixture);
    await withTarball(await packRelease(fixture), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*chmod/);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
  });

  await scenario("A file occupying the candidate release path is preserved after a verified update", async fixture => {
    seedActive(fixture);
    const candidate = join(fixture.versions, newRelease);
    writeFileSync(candidate, "download pending review\n");
    const before = snapshot(fixture);
    await withTarball(await packRelease(fixture), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*cannot install release at /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assert.deepEqual(snapshot(fixture), before);
    assert.equal(readFileSync(candidate, "utf8"), "download pending review\n");
  });

  await scenario("An update refuses a real directory occupying current and preserves its contents", async fixture => {
    mkdirSync(fixture.current, { recursive: true });
    mkdirSync(fixture.versions);
    const saved = join(fixture.current, "manual-install.txt");
    writeFileSync(saved, "manually staged install");
    await withTarball(await packRelease(fixture), async (url, requests) => {
      fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*cannot replace directory .*\/current with symlink/);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assert.equal(readFileSync(saved, "utf8"), "manually staged install");
    assert.deepEqual(readdirSync(fixture.versions), []);
    assert.deepEqual(readdirSync(fixture.binDir), ["chmod"]);
    assert.equal(existsSync(fixture.previous), false);
  });

  await scenario("A launcher link is replaced without changing the executable it formerly pointed to", async fixture => {
    seedActive(fixture);
    const oldPath = join(fixture.root, "external-mito");
    copyFileSync(fixture.bin, oldPath);
    const before = digest(readFileSync(oldPath));
    unlinkSync(join(fixture.binDir, "mito"));
    symlinkSync(oldPath, join(fixture.binDir, "mito"));
    await withTarball(await packRelease(fixture), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease);
    assert.equal(digest(readFileSync(oldPath)), before);
    assert.equal(readFileSync(fixture.previous, "utf8"), `${oldRelease}\n`);
  });

  await scenario("An unwritable AppImage directory prevents staging and keeps the installed inode", async fixture => {
    const dir = join(fixture.root, "application");
    mkdirSync(dir);
    const app = join(dir, "Marrow.AppImage");
    copyFileSync(fixture.bin, app);
    const before = statSync(app);
    chmodSync(dir, 0o500);
    try {
      await withReleaseServer((_path, url) => manifest({
        appimage: asset(new URL("/app", url).href, Buffer.from("replacement")),
      }), async (url, requests) => {
        fails(await fixture.cli(updateArgs(url), { APPIMAGE: app }), 1, /^AppImage update failed: .*staging directory/);
        assert.deepEqual(requests, [`GET ${manifestPath}`]);
      });
      assert.deepEqual(readdirSync(dir), ["Marrow.AppImage"]);
      assert.equal(statSync(app).ino, before.ino);
      assert.equal(statSync(app).mode, before.mode);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  await scenario("Doctor preserves a live AppImage download and reaps it after SIGTERM", async fixture => {
    const { app, stage, env } = await interruptedDownload(fixture, "appimage", async stage => {
      const partial = readFileSync(join(stage, "AppImage"));
      assert.equal(checkNamed(await doctorJson(fixture, { APPIMAGE: join(fixture.root, "Ribo.AppImage") }), "install").ok, true);
      assert.deepEqual(readFileSync(join(stage, "AppImage")), partial);
    });
    assert.equal(checkNamed(await doctorJson(fixture, env), "install").ok, true);
    assert.throws(() => lstatSync(stage), { code: "ENOENT" });
    assert.equal(readFileSync(app, "utf8"), "installed");
  });

  await scenario("Inventory and version commands leave an interrupted download for doctor to clean", async fixture => {
    const { stage } = await interruptedDownload(fixture, "tarball");
    const archive = join(stage, "release.tar.gz");
    const partial = readFileSync(archive);
    assert.match(ok(await fixture.cli(["versions"])), /0\.0\.1  \(current\)/);
    assert.match(ok(await fixture.cli(["version"])), /active:  0\.0\.1/);
    assert.deepEqual(readFileSync(archive), partial);
    await doctorJson(fixture);
    assert.throws(() => lstatSync(stage), { code: "ENOENT" });
    assertPublished(fixture, oldRelease);
  });
}

async function batchSix() {
  await batchSixLocalCommands();
  await batchSixRollback();
  await batchSixUpdates();
}

async function batchSixLocalCommands() {
  await scenario("Blank installation overrides retain the default versioned layout", async fixture => {
    seedActive(fixture);
    const env = { APPIMAGE: "  ", MARROW_HOME: "  ", MARROW_BIN_DIR: "  " };
    assert.equal(ok(await fixture.cli(["version"], env)), ok(await fixture.cli(["version"])));
    assert.equal(checkNamed(await doctorJson(fixture, env), "install").ok, true);
  });

  await scenario("An oversized channel file falls back to the environment until replaced by a channel change", async fixture => {
    mkdirSync(fixture.install);
    const channel = join(fixture.install, "channel");
    const oversized = `stable${" ".repeat(4096)}\n`;
    writeFileSync(channel, oversized);
    assert.equal(ok(await fixture.cli(["channel"], { MARROW_CHANNEL: "nightly" })), "nightly");
    assert.equal(readFileSync(channel, "utf8"), oversized);
    assert.match(ok(await fixture.cli(["channel", "stable"])), /set to 'stable'/);
    assert.equal(readFileSync(channel, "utf8"), "stable\n");
    assert.equal(ok(await fixture.cli(["channel"], { MARROW_CHANNEL: "nightly" })), "stable");
  });

  await scenario("Changing a channel replaces its file while a hard-linked backup retains the old setting", async fixture => {
    ok(await fixture.cli(["channel", "stable"]));
    const channel = join(fixture.install, "channel");
    const backup = join(fixture.root, "channel-backup");
    linkSync(channel, backup);
    ok(await fixture.cli(["channel", "nightly"]));
    assert.equal(readFileSync(backup, "utf8"), "stable\n");
    assert.equal(readFileSync(channel, "utf8"), "nightly\n");
    assert.notEqual(statSync(channel).ino, statSync(backup).ino);
  });

  await scenario("An offline prefix still lets the real daemon report service status", async fixture => {
    linkRibod(fixture);
    await withRibod(fixture, async ({ pid, port }) => {
      const status = JSON.parse(ok(await fixture.cli(["--offline", "daemon"])));
      assert.equal(status.kind, "running");
      assert.equal(status.pid, pid);
      assert.equal(status.port, port);
    });
  });

  await scenario("Marrow returns a signaled companion's status and keeps its stderr", async fixture => {
    const companion = join(fixture.binDir, "ribod");
    writeFileSync(companion, '#!/bin/sh\nprintf "shutting down\\n" >&2\nkill -TERM "$$"\n', { mode: 0o755 });
    const result = await fixture.cli(["daemon", "status"]);
    assert.equal(result.signal, null);
    assert.equal(result.code, 143);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `shutting down\n${companion} terminated by signal 15\n`);
  });

  await scenario("Marrow diagnoses a daemon launcher whose interpreter is missing", async fixture => {
    const companion = join(fixture.binDir, "ribod");
    const interpreter = join(fixture.root, "removed-interpreter");
    writeFileSync(companion, `#!${interpreter}\n`, { mode: 0o755 });
    const result = await fixture.cli(["daemon", "status"]);
    fails(result, 1, /^failed executing .*\/ribod:/);
  });

  await scenario("Doctor and daemon prefer a PATH companion over aliases to an external current release", async fixture => {
    const outside = join(fixture.root, "external-release");
    const outsideBin = join(outside, "bin");
    mkdirSync(outsideBin, { recursive: true });
    symlinkSync(process.execPath, join(outsideBin, "ribod"));
    mkdirSync(fixture.versions, { recursive: true });
    symlinkSync(outside, fixture.current);
    symlinkSync(join(fixture.current, "bin", "ribod"), join(fixture.binDir, "alias"));
    symlinkSync("alias", join(fixture.binDir, "ribod"));
    const path = join(fixture.root, "system-bin");
    mkdirSync(path);
    const companion = join(path, "ribod");
    symlinkSync(ribodBin, companion);
    const env = { PATH: `${fixture.binDir}:${path}` };
    const report = await doctorJson(fixture, env);
    assert.equal(checkNamed(report, "install").ok, false);
    assert.equal(checkNamed(report, "binary:ribod").detail, companion);
    assert.equal(ok(await fixture.cli(["daemon", "--help"], env)),
      ok(await run([ribodBin, "--help"], fixture.root, fixture.env)));
  });

  await scenario("A native daemon with execute-only permissions is still usable through its managed launcher", async fixture => {
    seedActive(fixture);
    const companion = join(fixture.versions, oldRelease, "bin", "ribod");
    copyFileSync(ribodBin, companion);
    chmodSync(companion, 0o111);
    assert.equal(checkNamed(await doctorJson(fixture), "binary:ribod").detail, companion);
    assert.equal(ok(await fixture.cli(["daemon", "--version"])),
      ok(await run([ribodBin, "--version"], fixture.root, fixture.env)));
  });

  await scenario("Doctor rejects a successful Bun probe that emits only whitespace", async fixture => {
    writeFileSync(join(fixture.binDir, "bun"), '#!/bin/sh\nprintf " \\n"\n', { mode: 0o755 });
    const report = await doctorJson(fixture);
    assert.deepEqual(checkNamed(report, "bun"), {
      name: "bun", ok: false, detail: "bun not found on PATH (needed for Pi TypeScript extensions)",
    });
  });

  await scenario("Doctor JSON preserves quotes and Unicode in an AppImage path", async fixture => {
    const app = join(fixture.root, 'Marrow "β".AppImage');
    copyFileSync(fixture.bin, app);
    const report = await doctorJson(fixture, { APPIMAGE: app });
    assert.deepEqual(checkNamed(report, "install"), {
      name: "install", ok: true, detail: `AppImage: ${app} (channel: stable)`,
    });
  });

  await scenario("An offline check clears only the interrupted download for its selected install type", async fixture => {
    const { stage } = await interruptedDownload(fixture, "tarball");
    const app = join(fixture.root, "Marrow.AppImage");
    copyFileSync(fixture.bin, app);
    const suffix = /\.marrow-tarball-(\d+-\d+)$/.exec(stage);
    assert(suffix);
    const appStage = join(fixture.root, `.marrow-appimage-${suffix[1]}`);
    mkdirSync(appStage, { mode: 0o700 });
    writeFileSync(join(appStage, "AppImage"), "partial image", { mode: 0o600 });
    assert.match(ok(await fixture.cli(["update", "--offline"], { APPIMAGE: app })), /^Offline:/);
    assert.throws(() => lstatSync(appStage), { code: "ENOENT" });
    assert(lstatSync(join(stage, "release.tar.gz")).isFile());
    assertPublished(fixture, oldRelease);
  });
}

async function batchSixRollback() {
  await scenario("Rollback ignores an oversized history file even when trimming would name a valid release", async fixture => {
    seedActive(fixture, "3.0.0");
    for (const version of ["1.0.0", "2.0.0"]) seedRelease(join(fixture.versions, version), version, fixture.bin);
    writeFileSync(fixture.previous, `1.0.0${" ".repeat(4096)}\n`);
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 2\.0\.0 /);
    assertPublished(fixture, "2.0.0");
    assert.equal(readFileSync(fixture.previous, "utf8"), "3.0.0\n");
  });

  await scenario("Rollback skips history that already names the active release", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    writeFileSync(fixture.previous, "3.0.0\n");
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 2\.0\.0 /);
    assertPublished(fixture, "2.0.0");
    assert.equal(readFileSync(fixture.previous, "utf8"), "3.0.0\n");
  });

  await scenario("Named rollback refuses a release whose bin directory points to a sibling release", async fixture => {
    seedActive(fixture, "3.0.0");
    const target = join(fixture.versions, "2.0.0");
    mkdirSync(target);
    symlinkSync("../3.0.0/bin", join(target, "bin"));
    const before = snapshot(fixture);
    fails(await fixture.cli(["rollback", "2.0.0"]), 1, /^rollback failed: .*VersionNotInstalled.*2\.0\.0/);
    assert.deepEqual(snapshot(fixture), before);
    assert.equal(readlinkSync(join(target, "bin")), "../3.0.0/bin");
  });

  await scenario("Rolling back a broken active release preserves the last known good history", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    seedRelease(join(fixture.versions, "1.0.0"), "1.0.0", fixture.bin);
    writeFileSync(fixture.previous, "2.0.0\n");
    unlinkSync(join(fixture.current, "bin", "ribod"));
    assert.equal(checkNamed(await doctorJson(fixture), "install").ok, false);
    assert.match(ok(await fixture.cli(["rollback", "1.0.0"])), /^Rolled back Marrow to 1\.0\.0 /);
    assertPublished(fixture, "1.0.0");
    assert.equal(readFileSync(fixture.previous, "utf8"), "2.0.0\n");
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 2\.0\.0 /);
    assertPublished(fixture, "2.0.0");
  });

  await scenario("Rollback to a legacy release keeps an independently installed Marrow launcher", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0");
    const launcher = join(fixture.binDir, "marrow");
    unlinkSync(launcher);
    copyFileSync(fixture.bin, launcher);
    const inode = statSync(launcher).ino;
    assert.match(ok(await fixture.cli(["rollback", "2.0.0"])), /^Rolled back Marrow to 2\.0\.0 /);
    assertPublished(fixture, "2.0.0", stack.slice(1));
    assert(lstatSync(launcher).isFile());
    assert.equal(statSync(launcher).ino, inode);
    assert.match(ok(await run([launcher, "version"], fixture.root, fixture.env)), /active:  2\.0\.0/);
  });

  await scenario("An unwritable launcher directory makes rollback restore the original current link", async fixture => {
    seedActive(fixture, "3.0.0");
    seedRelease(join(fixture.versions, "2.0.0"), "2.0.0", fixture.bin);
    const before = snapshot(fixture);
    const inode = lstatSync(fixture.current).ino;
    chmodSync(fixture.binDir, 0o500);
    try {
      fails(await fixture.cli(["rollback", "2.0.0"]), 1, /^rollback failed: .*failed creating temp symlink/);
      assert.deepEqual(snapshot(fixture), before);
      assert.equal(lstatSync(fixture.current).ino, inode);
      assert.deepEqual(readdirSync(fixture.install).filter(name => name.includes(".tmp.")), []);
    } finally {
      chmodSync(fixture.binDir, 0o700);
    }
    assert.match(ok(await fixture.cli(["rollback", "2.0.0"])), /^Rolled back Marrow to 2\.0\.0 /);
    assertPublished(fixture, "2.0.0");
  });
}


async function batchSixUpdates() {
  await scenario("The short confirmation flag lets upgrade publish at a new custom launcher directory", async fixture => {
    const target = join(fixture.root, "custom tools", "bin");
    await withTarball(await packRelease(fixture), async (url, requests) => {
      const args = updateArgs(url, "-y");
      args[0] = "upgrade";
      assert.match(ok(await fixture.cli(args, { MARROW_BIN_DIR: target })), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished({ ...fixture, binDir: target }, newRelease);
    assert.equal(statSync(target).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(fixture.binDir), ["chmod"]);
    assert.match(ok(await run([join(target, "marrow"), "version"], fixture.root, {
      ...fixture.env, MARROW_BIN_DIR: target,
    })), /active:  999\.1\.0/);
  });

  await scenario("A launcher directory symlink is kept while update publishes in its real directory", async fixture => {
    const target = join(fixture.root, "tools");
    const alias = join(fixture.root, "launcher-alias");
    mkdirSync(target);
    symlinkSync(target, alias);
    await withTarball(await packRelease(fixture), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url), { MARROW_BIN_DIR: alias })), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assert.equal(readlinkSync(alias), target);
    assertPublished({ ...fixture, binDir: alias }, newRelease);
    assert.deepEqual(readdirSync(target).sort(), [...stack].sort());
  });

  await scenario("A saved nightly channel installs its prerelease and keeps the stable release available for rollback", async fixture => {
    const nightly = "999.1.0-nightly.1";
    seedActive(fixture);
    ok(await fixture.cli(["channel", "nightly"]));
    await withTarball(await packRelease(fixture, { version: nightly }), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0-nightly\.1 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    }, { channel: "nightly", version: nightly });
    assertPublished(fixture, nightly);
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 0\.0\.1 /);
    assertPublished(fixture, oldRelease);
    assert.equal(ok(await fixture.cli(["channel"])), "nightly");
    assert.equal(readFileSync(fixture.previous, "utf8"), `${nightly}\n`);
  });

  await scenario("A denied launcher write restores current and removes the newly extracted release", async fixture => {
    seedActive(fixture);
    const before = snapshot(fixture);
    const inode = lstatSync(fixture.current).ino;
    const bytes = await packRelease(fixture);
    chmodSync(fixture.binDir, 0o500);
    try {
      await withTarball(bytes, async (url, requests) => {
        fails(await fixture.cli(updateArgs(url)), 1, /^tarball update failed: .*failed creating temp symlink/);
        assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
      });
      assert.deepEqual(snapshot(fixture), before);
      assert.equal(lstatSync(fixture.current).ino, inode);
    } finally {
      chmodSync(fixture.binDir, 0o700);
    }
  });

  await scenario("A failed same-version reinstall restores the original release directory and files", async fixture => {
    seedActive(fixture, newRelease);
    const release = join(fixture.versions, newRelease);
    const notes = join(release, "notes.txt");
    writeFileSync(notes, "original notes");
    const inode = statSync(release).ino;
    const before = snapshot(fixture);
    const bytes = await packRelease(fixture, {
      configure(bundle) { writeFileSync(join(bundle, "notes.txt"), "reissued notes"); },
    });
    chmodSync(fixture.binDir, 0o500);
    try {
      await withTarball(bytes, async (url, requests) => {
        fails(await fixture.cli(updateArgs(url, "--force")), 1, /^tarball update failed: .*failed creating temp symlink/);
        assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
      });
      assert.equal(statSync(release).ino, inode);
      assert.equal(readFileSync(notes, "utf8"), "original notes");
      assert.deepEqual(snapshot(fixture), before);
    } finally {
      chmodSync(fixture.binDir, 0o700);
    }
  });

  await scenario("Overlapping downloads record the release active at publication as the rollback target", async fixture => {
    seedActive(fixture);
    const intermediate = "998.1.0";
    const bytes = await packRelease(fixture);
    const requested = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<Response>();
    await withReleaseServer((path, url) => {
      if (path === "/first.json") return manifest({ tarball: asset(new URL("/first.tar.gz", url).href, bytes) });
      if (path === "/second.json") {
        return manifest({
          version: intermediate,
          tarball: asset(new URL("/second.tar.gz", url).href, bytes),
        });
      }
      if (path === "/first.tar.gz") {
        requested.resolve();
        return releaseFirst.promise;
      }
      assert.equal(path, "/second.tar.gz");
      return new Response(bytes);
    }, async (url, requests) => {
      const first = fixture.cli(["update", "--url", new URL("/first.json", url).href]);
      try {
        await bounded(Promise.race([requested.promise, first.then(result => {
          assert.fail(`first update exited before reaching its asset: ${JSON.stringify(result)}`);
        })]), 5_000, "first download to reach the server");
        assert.match(ok(await fixture.cli(["update", "--url", new URL("/second.json", url).href])),
          /^Updated Marrow to 998\.1\.0 /);
        assertPublished(fixture, intermediate);
        assert.equal(readFileSync(fixture.previous, "utf8"), `${oldRelease}\n`);
        releaseFirst.resolve(new Response(bytes));
        assert.match(ok(await first), /^Updated Marrow to 999\.1\.0 /);
      } finally {
        releaseFirst.resolve(new Response(null, { status: 503 }));
        await Promise.allSettled([first]);
      }
      assert.deepEqual(requests, ["GET /first.json", "GET /first.tar.gz", "GET /second.json", "GET /second.tar.gz"]);
    });
    assertPublished(fixture, newRelease);
    assert.deepEqual(readdirSync(fixture.versions).sort(), [oldRelease, intermediate, newRelease]);
    assert.equal(readFileSync(fixture.previous, "utf8"), `${intermediate}\n`);
    assert.match(ok(await fixture.cli(["rollback"])), /^Rolled back Marrow to 998\.1\.0 /);
    assertPublished(fixture, intermediate);
  });

  await scenario("A partial release bundle missing the daemon cannot become active", async fixture => {
    const bytes = await packRelease(fixture, {
      configure(bundle) { unlinkSync(join(bundle, "bin", "ribod")); },
    });
    await rejectedArchive(fixture, bytes, /^tarball update failed: .*MissingBinary.*bin\/ribod/);
  });

  await scenario("The updater makes nonempty executables runnable when the release archive lost their mode bits", async fixture => {
    const bytes = await packRelease(fixture, {
      configure(bundle) {
        for (const name of stack) chmodSync(join(bundle, "bin", name), 0o644);
      },
    });
    await withTarball(bytes, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease);
    assert.equal(ok(await run([join(fixture.binDir, "ribod")], fixture.root, fixture.env)), `ribod ${newRelease}`);
  });

  await scenario("Hidden files and supporting directories under bin are extracted without becoming launchers", async fixture => {
    const bytes = await packRelease(fixture, {
      configure(bundle) {
        const bin = join(bundle, "bin");
        writeFileSync(join(bin, ".release"), "release stamp", { mode: 0o644 });
        mkdirSync(join(bin, "lib"));
        writeFileSync(join(bin, "lib", "defaults.json"), "{}\n");
      },
    });
    await withTarball(bytes, async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url))), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, `GET ${archivePath}`]);
    });
    assertPublished(fixture, newRelease);
    assert.equal(readFileSync(join(fixture.current, "bin", ".release"), "utf8"), "release stamp");
    assert.equal(readFileSync(join(fixture.current, "bin", "lib", "defaults.json"), "utf8"), "{}\n");
    assert.equal(existsSync(join(fixture.binDir, ".release")), false);
    assert.equal(existsSync(join(fixture.binDir, "lib")), false);
  });

  await scenario("A release URL serving a gzip-compressed log instead of a tar archive fails extraction", async fixture => {
    const wrongAsset = Bun.gzipSync(Buffer.from("release packaging failed\n"));
    await rejectedArchive(fixture, wrongAsset, /^tarball update failed: .*ExtractFailed/);
  });

  await scenario("An AppImage with an unspecified size is still downloaded and verified by checksum", async fixture => {
    const image = readFileSync(fixture.bin);
    const app = join(fixture.root, "Marrow.AppImage");
    const env = { APPIMAGE: "Marrow.AppImage" };
    const checksum = digest(image);
    const rejectedPath = "/checksum-mismatch.json";
    await withReleaseServer((path, url) => {
      if (path === "/image") return new Response(image);
      const sha256 = path === rejectedPath ? digest(Buffer.from("different image")) : checksum;
      return manifest({ appimage: { url: new URL("/image", url).href, size: 0, sha256 } });
    }, async (url, requests) => {
      fails(await fixture.cli(["update", "--url", new URL(rejectedPath, url).href], env), 1,
        /^AppImage update failed: .*ChecksumMismatch/);
      assert.equal(existsSync(app), false);
      assert.match(ok(await fixture.cli(updateArgs(url), env)), /^Updated Marrow AppImage /);
      assert.deepEqual(requests, [`GET ${rejectedPath}`, "GET /image", `GET ${manifestPath}`, "GET /image"]);
    });
    assert.equal(digest(readFileSync(app)), checksum);
    assert.equal(statSync(app).mode & 0o777, 0o755);
    assert.match(ok(await run([app, "version"], fixture.root, { ...fixture.env, APPIMAGE: app })), /install: appimage/);
    assert.equal(existsSync(fixture.install), false);
  });

  await scenario("An image published to a new nested path creates its destination directories", async fixture => {
    const parent = join(fixture.root, "applications", "marrow");
    const app = join(parent, "Marrow.AppImage");
    const image = readFileSync(fixture.bin);
    await withReleaseServer((path, url) => path === manifestPath
      ? manifest({ appimage: asset(new URL("/image", url).href, image) })
      : new Response(image), async (url, requests) => {
      assert.match(ok(await fixture.cli(updateArgs(url), { APPIMAGE: app })), /^Updated Marrow AppImage /);
      assert.deepEqual(requests, [`GET ${manifestPath}`, "GET /image"]);
    });
    assert.deepEqual(readdirSync(parent), ["Marrow.AppImage"]);
    assert.equal(statSync(app).mode & 0o777, 0o755);
    assert.equal(digest(readFileSync(app)), digest(image));
  });

  await scenario("Updater sends manifest and asset queries intact with their respective request headers", async fixture => {
    const bytes = await packRelease(fixture);
    const requests: Array<{ target: string; accept: string | null; cacheControl: string | null }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        const url = new URL(request.url);
        requests.push({
          target: url.pathname + url.search,
          accept: request.headers.get("accept"),
          cacheControl: request.headers.get("cache-control"),
        });
        if (url.pathname === "/manifest") {
          return manifest({ tarball: asset(new URL("/download?platform=linux&format=tar", server.url).href, bytes) });
        }
        return new Response(bytes);
      },
    });
    try {
      const url = new URL("/manifest?channel=stable", server.url);
      assert.match(ok(await fixture.cli(["update", "--url", url.href])), /^Updated Marrow to 999\.1\.0 /);
      assert.deepEqual(requests, [
        { target: "/manifest?channel=stable", accept: "*/*", cacheControl: "no-cache" },
        { target: "/download?platform=linux&format=tar", accept: "application/octet-stream, */*", cacheControl: "no-cache" },
      ]);
      assertPublished(fixture, newRelease);
    } finally {
      await server.stop(true);
    }
  });

  await scenario("A manifest redirect to plaintext HTTP outside loopback is refused", async fixture => {
    await rejectedManifest(fixture, () => new Response(null, {
      status: 302,
      headers: { Location: "http://192.0.2.1/latest-linux.json" },
    }), /^update check failed: .*refused non-loopback HTTP redirect/);
  });

  await scenario("A successful manifest response containing invalid UTF-8 cannot select a release", async fixture => {
    const invalid = Buffer.concat([
      Buffer.from('{"version":"999.1.0","notes":"'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    await rejectedManifest(fixture, () => new Response(invalid), /^update check failed: .*failed reading response/);
  });
}


async function packReleaseDirectory(fixture: Fixture, cwd: string, entries: string[]) {
  const tar = Bun.which("tar");
  assert(tar, "tar is required to make the release fixture");
  const archive = join(fixture.root, "bundle.tar.gz");
  ok(await run([tar, "-czf", archive, "-C", cwd, ...entries], fixture.root, {
    ...fixture.env, PATH: process.env.PATH ?? "/usr/bin:/bin",
  }));
  return readFileSync(archive);
}

await main();
