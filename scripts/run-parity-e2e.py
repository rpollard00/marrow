#!/usr/bin/env python3
"""Run Marrow's compiled-binary E2E suites and record their parity evidence."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
from itertools import islice
import json
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / ".cache/parity-truth"
HOME_PARENT = Path("/var/tmp")
IMAGE = "bloodpie-demo:latest"
DESKTOP = "e2e-ribo-desktop"
BUILD_TIMEOUT = 1200
TERM_GRACE = 2
PACKAGE = {"marrow": "marrow_cli", "mito": "mito", "ribo": "ribo", "ribod": "ribod"}
ISOLATED_DIRS = {
    "HOME": "h", "TMPDIR": "t", "XDG_RUNTIME_DIR": "r", "XDG_CACHE_HOME": "c",
    "XDG_CONFIG_HOME": "cfg", "XDG_DATA_HOME": "d", "XDG_STATE_HOME": "s",
    "PI_CODING_AGENT_DIR": "agent", "BLOOD_CACHE_DIR": "objects",
}
PASSED = r"(?P<passed>[0-9]+)"
FAILED = r"(?P<failed>[0-9]+)"
SKIPPED = r"(?P<skipped>[0-9]+)"
TOTAL = r"(?P<total>[0-9]+)"
COUNTS = rf"{PASSED} passed, {FAILED} failed"
SCORE = rf"{PASSED}/{TOTAL} passed"
FAILURE_MARKER = re.compile(r"\[FAIL\]|FAIL |AssertionError")
SUITES = {
    "e2e-marrow-cli": ("marrow", rf"marrow CLI: {COUNTS}, {SKIPPED} skipped"),
    "e2e-mito": ("mito", rf"Total: {SCORE}"),
    "e2e-mito-ai": ("mito", rf"Total: {SCORE}"),
    "e2e-mito-cli": ("mito", rf"mito CLI/RPC: {COUNTS}"),
    "e2e-mito-extensions": ("mito", rf"\[e2e-mito-extensions\] {SCORE}, {SKIPPED} skipped, {FAILED} failed"),
    "e2e-mito-mcp-codemode": ("mito", rf"Total: {SCORE}"),
    "e2e-mito-sessions": ("mito", rf"Total: {SCORE}"),
    "e2e-mito-tools": ("mito", rf"\[e2e-mito-tools\] {SCORE} \({SKIPPED} skipped, {FAILED} failed\) in [0-9]+ms"),
    "e2e-mito-tui": ("mito", rf"\[e2e-mito-tui\] {COUNTS} \({TOTAL} total\)"),
    "e2e-mito-tui-pty": ("mito", rf"\[e2e-mito-tui-pty\] {COUNTS}, {SKIPPED} skipped \({TOTAL} total\)"),
    "e2e-ribo-chord": ("ribod", rf"{COUNTS}, {SKIPPED} skipped"),
    DESKTOP: ("ribo", rf"\[e2e-ribo-desktop\] {SCORE}, {FAILED} failed, {SKIPPED} skipped"),
    "e2e-ribod": ("ribod", rf"\[e2e-ribod\] {SCORE} \({FAILED} failed\)"),
}


def discover_suites(selection, root=ROOT):
    available = {path.stem for path in (root / "scripts").glob("e2e-*.ts")}
    selected = sorted(available) if selection == "all" else list(dict.fromkeys(
        name.strip() for name in selection.split(",")
    ))
    if not selected:
        raise ValueError("no E2E suites found")
    for name in selected:
        if name not in available:
            raise ValueError(f"unknown E2E suite {name!r}")
        if name not in SUITES:
            raise ValueError(f"missing binary and summary configuration for {name}")
    return selected


def binaries_for(suite):
    primary = SUITES[suite][0]
    if suite in ("e2e-marrow-cli", DESKTOP):
        return primary, "ribod"
    return (primary,)


def parse_summary(suite, output):
    # Search only for this suite's exact summary. The PTY suite embeds the
    # original TUI suite's output, including its independent summary.
    pattern = re.compile(SUITES[suite][1])
    matches = [match for line in output.splitlines() if (match := pattern.fullmatch(line))]
    if len(matches) != 1:
        raise ValueError(f"expected one summary for {suite}, found {len(matches)}")
    counts = {key: int(value) for key, value in matches[0].groupdict().items()}
    total = counts.pop("total", None)
    counts.setdefault("skipped", 0)
    if "failed" not in counts:
        counts["failed"] = total - counts["passed"] - counts["skipped"]
    if total is not None and (counts["failed"] < 0 or sum(counts.values()) != total):
        raise ValueError(f"inconsistent summary counts for {suite}")
    return counts


def signal_group(pid, signum):
    try:
        os.killpg(pid, signum)
        return True
    except ProcessLookupError:
        return False


def stop_group(process):
    signal_group(process.pid, signal.SIGTERM)
    deadline = time.monotonic() + TERM_GRACE
    # The leader may exit while a descendant in the same group ignores TERM.
    while time.monotonic() < deadline:
        process.poll()
        if not signal_group(process.pid, 0):
            break
        time.sleep(0.025)
    signal_group(process.pid, signal.SIGKILL)
    process.wait()


def execute(argv, cwd, env, timeout, log):
    with log.open("wb") as output:
        process = subprocess.Popen(
            argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=output,
            stderr=subprocess.STDOUT, start_new_session=True, umask=0o002,
        )
        try:
            return process.wait(timeout=timeout), False
        except subprocess.TimeoutExpired:
            stop_group(process)
            return process.returncode, True
        except BaseException:
            stop_group(process)
            raise


def isolated_paths(directory, home=None):
    env = {key: str(directory / name) for key, name in ISOLATED_DIRS.items()}
    if home is not None:
        env["HOME"] = str(home)
    return env


def isolated_env(directory, home=None):
    env = isolated_paths(directory, home)
    for path in env.values():
        Path(path).mkdir(mode=0o700, parents=True)
    blood_home = Path.home() / ".blood"
    if blood_home.is_dir():
        (Path(env["HOME"]) / ".blood").symlink_to(blood_home, target_is_directory=True)
    return env


def pkg_config_has(package):
    try:
        return subprocess.run(
            ["pkg-config", "--exists", package], timeout=5, check=False,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def inside_container():
    return Path("/.dockerenv").exists() or Path("/run/.containerenv").exists()


def container_binaries(needed, prebuilt):
    if inside_container():
        return set()
    container = set()
    if "ribo" in needed and not (shutil.which("cage") and pkg_config_has("wpe-webkit-2.0")):
        container.update(("ribo", "ribod"))
    if not prebuilt and needed & {"mito", "ribod", "ribo"} and not pkg_config_has("sqlite3"):
        container.update(needed & {"mito", "ribod", "ribo"})
    return container


@dataclass(frozen=True)
class Command:
    argv: list[str]
    cwd: Path
    env: dict[str, str]
    container_name: str | None = None

    def describe(self):
        command = shlex.join(self.argv)
        if self.container_name:
            return command
        return f"cd {shlex.quote(str(self.cwd))} && umask 0002 && " + shlex.join(
            ["env", *(f"{key}={value}" for key, value in self.env.items())]
        ) + f" {command}"

    def run(self, timeout, log):
        env = os.environ | self.env
        completed = False
        try:
            result = execute(self.argv, self.cwd, env, timeout, log)
            completed = not result[1]
            return result
        finally:
            if self.container_name and not completed:
                # Killing the Docker CLI cannot guarantee that the container stopped.
                subprocess.run(
                    ["docker", "rm", "-f", self.container_name], timeout=15,
                    check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )


def command(argv, cwd, env, work, *, container=False, desktop=False, binary_paths=(), host_tools=()):
    env = dict(env)
    if desktop:
        argv = ["dbus-run-session", "--", *argv]
        if inside_container() or container:
            env["WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"] = "1"
        if not container and os.environ.get("VK_DRIVER_FILES"):
            env["VK_DRIVER_FILES"] = os.environ["VK_DRIVER_FILES"]
        elif not container and inside_container():
            icds = sorted(Path("/usr/share/vulkan/icd.d").glob("lvp_icd*.json"))
            if icds:
                env["VK_DRIVER_FILES"] = str(icds[0])
    if not container:
        return Command(argv, cwd, env)

    mounts = {ROOT: "ro", work: "rw"}
    for binary in binary_paths:
        if not binary.is_relative_to(work):
            mounts[binary.parent] = "ro"
        target = binary.resolve()
        if target != binary and not target.is_relative_to(work):
            mounts[target] = "ro"
    home = env.get("HOME")
    if home and not Path(home).is_relative_to(work):
        mounts[Path(home)] = "rw"
    blood_home = Path.home() / ".blood"
    path = f"{blood_home}/bin:/usr/local/bin:/usr/bin:/bin"
    if blood_home.is_dir():
        mounts[blood_home] = "ro"
    bun = shutil.which("bun")
    if bun:
        bun = Path(bun).resolve()
        brew = Path("/home/linuxbrew/.linuxbrew")
        if bun.is_relative_to(brew):
            mounts[brew] = "ro"
            path = f"{brew}/bin:{path}"
        else:
            mounts[bun] = "ro"
            path = f"{bun.parent}:{path}"
    env.update(PATH=path, BLOOD_CC="clang")
    name = f"marrow-parity-{uuid.uuid4().hex}"
    args = ["docker", "run", "--rm", "--name", name, "--user", f"{os.getuid()}:{os.getgid()}",
            "--workdir", str(cwd)]
    for mount, access in sorted(mounts.items()):
        args.extend(["-v", f"{mount}:{mount}:{access}"])
    for tool in host_tools:
        if executable := shutil.which(tool):
            args.extend(["-v", f"{Path(executable).resolve()}:/usr/local/bin/{tool}:ro"])
    for key, value in env.items():
        args.extend(["-e", f"{key}={value}"])
    setup = "umask 0002; "
    if desktop:
        # The Arch image ships the Mesa software driver for headless Cage.
        setup += ('for icd in /usr/share/vulkan/icd.d/lvp_icd*.json; do '
                  'if [ -f "$icd" ]; then export VK_DRIVER_FILES="$icd"; break; fi; done; ')
    return Command([*args, IMAGE, "sh", "-c", setup + 'exec "$@"', "sh", *argv], ROOT, {}, name)


def suite_command(suite, binaries, work, env, container):
    argv = ["bun", str(ROOT / "scripts" / f"{suite}.ts")]
    needed = binaries_for(suite)
    if suite == "e2e-mito-tui":
        argv.extend(["--bin", str(binaries["mito"])])
    else:
        env = env | {f"{name.upper()}_BIN": str(binaries[name]) for name in needed}
    return command(argv, ROOT, env, work, container=container, desktop=suite == DESKTOP,
                   binary_paths=[binaries[name] for name in needed], host_tools=("rg", "fd"))


def build_command(name, output, work, env, container):
    cwd = work / "src" if name == "ribo" else ROOT
    # K2 binds its database to the workspace. Ribo builds in a private source copy.
    argv = ["blood", "--db", str(work / f"{name}.k2"), "build", "--release", f"pkg/{PACKAGE[name]}",
            "-o", str(output)]
    return command(argv, cwd, env, work, container=container)


def retain_binary(source, artifacts):
    # Parity Truth rehashes the actual executable path on every report.
    digest = hashlib.sha256()
    with source.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    directory = artifacts / "binaries" / digest.hexdigest()
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / source.name
    # Publish atomically when multiple runners build identical bytes.
    with tempfile.NamedTemporaryFile(dir=directory, prefix=".binary-") as tmp:
        staging = Path(tmp.name)
        shutil.copy2(source, staging)
        try:
            os.link(staging, target)
        except FileExistsError:
            pass
    return target


def build_binaries(needed, work, artifacts, container):
    env = isolated_env(work / "b")
    if "ribo" in needed:
        src = work / "src"
        shutil.copytree(ROOT / "pkg", src / "pkg")
        for name in ("workspace.blood", "package.lock"):
            shutil.copy2(ROOT / name, src)
        (src / "scripts").mkdir()
        shutil.copy2(ROOT / "scripts/compile-shaders.sh", src / "scripts")
        shader = command(["bash", "scripts/compile-shaders.sh"], src, env, work,
                         container="ribo" in container)
        run_build("compile shaders", shader, work / "shaders.log")
    binaries = {}
    for name in sorted(needed):
        output = work / name
        build = build_command(name, output, work, env, name in container)
        run_build(f"build {name}", build, work / f"{name}.log")
        binaries[name] = retain_binary(output, artifacts)
    return binaries


def run_build(label, build, log):
    print(label, file=sys.stderr, flush=True)
    code, timed_out = build.run(BUILD_TIMEOUT, log)
    if code or timed_out:
        sys.stderr.write(log.read_text(errors="replace"))
        reason = "timed out" if timed_out else f"exited with code {code}"
        raise RuntimeError(f"{label} {reason}")


def parity_truth(artifacts, *args):
    output = subprocess.check_output(
        [sys.executable, str(ROOT / "scripts/parity-truth.py"), "--artifacts-dir",
         str(artifacts), "--json", *args],
        cwd=ROOT, text=True, timeout=60,
    )
    return json.loads(output)


def run_suite(suite, binaries, work, directory, home, artifacts, timeout, container):
    binary = binaries[binaries_for(suite)[0]]
    result = {"suite": suite, "binary": str(binary), "status": "failed"}
    log = directory / "out"
    try:
        env = isolated_env(directory, home)
        run = suite_command(suite, binaries, work, env, container)
        print(f"Running {suite}", file=sys.stderr, flush=True)
        code, timed_out = run.run(timeout, log)
        result["exit_code"] = code
        if timed_out:
            raise ValueError(f"timed out after {timeout:g}s")
        counts = parse_summary(suite, log.read_text(errors="replace"))
        artifact = parity_truth(
            artifacts, "--record", "--suite", suite, "--binary", str(binary),
            "--passed", str(counts["passed"]), "--failed", str(counts["failed"]),
            "--skipped", str(counts["skipped"]), f"--exit-code={code}",
        )
        result.update(counts, artifact=artifact["artifact"])
        if code:
            result["error"] = f"exited with code {code}"
        elif counts["failed"] or not counts["passed"]:
            result["error"] = "summary reports failures or no passes"
        else:
            result["status"] = "passed"
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        result["error"] = str(error)
    if result["status"] == "failed" and log.is_file():
        with log.open("rb") as handle:
            handle.seek(max(0, log.stat().st_size - 8000))
            result["output_tail"] = handle.read().decode(errors="replace")
        with log.open(errors="replace") as handle:
            matches = (line.rstrip("\n") for line in handle if FAILURE_MARKER.search(line))
            result["failure_lines"] = list(islice(matches, 200))
    return result


def print_plan(suites, needed, binaries_dir, artifacts, container):
    work = Path("/tmp/pe-XXXXXX")
    home_root = HOME_PARENT / "marrow-pe-XXXXXX"
    binaries = {
        name: (binaries_dir / name if binaries_dir else artifacts / "binaries" / "<sha256>" / name)
        for name in needed
    }
    if not binaries_dir:
        env = isolated_paths(work / "b")
        if "ribo" in needed:
            print(command(["bash", "scripts/compile-shaders.sh"], work / "src", env, work,
                          container="ribo" in container).describe())
        for name in sorted(needed):
            print(build_command(name, work / name, work, env, name in container).describe())
            print(f"Retain {work / name} in {binaries[name]}")
    for index, suite in enumerate(suites):
        directory = work / str(index)
        env = isolated_paths(directory, home_root / str(index) / "h")
        print(f"{suite} uses " + ", ".join(str(binaries[name]) for name in binaries_for(suite)))
        print(suite_command(suite, binaries, work, env, bool(set(binaries_for(suite)) & container)).describe())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suites", default="all", help="comma-separated suite names, or all")
    parser.add_argument("--jobs", type=int, default=4, help="maximum concurrent suites (default 4)")
    parser.add_argument("--timeout", type=float, default=1800,
                        help="timeout per suite in seconds (default %(default)s)")
    parser.add_argument("--artifacts-dir", type=Path, default=ARTIFACTS)
    parser.add_argument("--binaries-dir", type=Path, help="directory of prebuilt binaries")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true", help="emit run results and the Parity Truth Verified report")
    args = parser.parse_args(argv)
    if args.jobs < 1 or not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--jobs and --timeout must be finite positive values")
    try:
        suites = discover_suites(args.suites)
        needed = {name for suite in suites for name in binaries_for(suite)}
        artifacts = args.artifacts_dir.resolve()
        binaries_dir = args.binaries_dir.absolute() if args.binaries_dir else None
        container = container_binaries(needed, binaries_dir)
        if args.dry_run:
            print_plan(suites, needed, binaries_dir, artifacts, container)
            return 0
        # The daemon suite creates a workspace under HOME and requires it outside /tmp.
        with (tempfile.TemporaryDirectory(prefix="pe-", dir="/tmp") as scratch,
              tempfile.TemporaryDirectory(prefix="marrow-pe-", dir=HOME_PARENT) as homes):
            work = Path(scratch)
            home_root = Path(homes)
            if binaries_dir:
                binaries = {name: binaries_dir / name for name in needed}
                for binary in binaries.values():
                    if not binary.is_file() or not os.access(binary, os.X_OK):
                        raise ValueError(f"missing executable binary {binary}")
            else:
                binaries = build_binaries(needed, work, artifacts, container)

            with ThreadPoolExecutor(max_workers=min(args.jobs, len(suites))) as pool:
                futures = [
                    pool.submit(run_suite, suite, binaries, work, work / str(index),
                                home_root / str(index) / "h", artifacts, args.timeout,
                                bool(set(binaries_for(suite)) & container))
                    for index, suite in enumerate(suites)
                ]
                results = [future.result() for future in futures]
        if args.json:
            truth = parity_truth(artifacts)
            print(json.dumps({"runs": results, "verified": truth["verified"]}, indent=2))
        else:
            for result in results:
                counts = ", ".join(f"{result[key]} {key}" for key in ("passed", "failed", "skipped")
                                   if key in result)
                print(result["suite"], result.get("error", result["status"]), counts, result.get("artifact", ""))
                if result.get("failure_lines"):
                    print(f"{result['suite']} failure lines", *result["failure_lines"], sep="\n", file=sys.stderr)
                if "output_tail" in result:
                    sys.stderr.write(result["output_tail"])
        return int(any(result["status"] != "passed" for result in results))
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        print(f"run-parity-e2e: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
