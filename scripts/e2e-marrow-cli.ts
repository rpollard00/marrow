#!/usr/bin/env bun
/** Run with bun scripts/e2e-marrow-cli.ts or set MARROW_BIN to an existing compiled binary. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
    ["blood", "--db", join(target, "build.k2"), "build", "--dev", "marrow.cli.main", "-o", output],
    resolve(import.meta.dir, ".."),
    {
      ...process.env,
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
  try {
    bin = process.env.MARROW_BIN ? resolve(process.env.MARROW_BIN) : await buildMarrow(target);
    accessSync(bin, constants.X_OK);
    await scenarios();
  } finally {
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

await main();
