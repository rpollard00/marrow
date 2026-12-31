"""Tests for the compiled-binary parity runner."""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "run_parity_e2e", Path(__file__).with_name("run-parity-e2e.py"),
)
runner = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = runner
SPEC.loader.exec_module(runner)

SUMMARIES = {
    "e2e-marrow-cli": ("marrow CLI: 25 passed, 0 failed, 0 skipped", (25, 0, 0)),
    "e2e-mito": ("Total: 28/29 passed", (28, 1, 0)),
    "e2e-mito-ai": ("Total: 75/75 passed", (75, 0, 0)),
    "e2e-mito-cli": ("mito CLI/RPC: 80 passed, 1 failed", (80, 1, 0)),
    "e2e-mito-extensions": ("[e2e-mito-extensions] 12/13 passed, 0 skipped, 1 failed", (12, 1, 0)),
    "e2e-mito-mcp-codemode": ("Total: 80/82 passed", (80, 2, 0)),
    "e2e-mito-sessions": ("Total: 62/62 passed", (62, 0, 0)),
    "e2e-mito-tools": ("[e2e-mito-tools] 17/21 passed (3 skipped, 1 failed) in 523ms", (17, 1, 3)),
    "e2e-mito-tui": ("[e2e-mito-tui] 32 passed, 1 failed (33 total)", (32, 1, 0)),
    "e2e-mito-tui-pty": ("[e2e-mito-tui-pty] 35 passed, 1 failed, 0 skipped (36 total)", (35, 1, 0)),
    "e2e-ribo-chord": ("22 passed, 1 failed, 0 skipped", (22, 1, 0)),
    "e2e-ribo-desktop": ("[e2e-ribo-desktop] 8/9 passed, 1 failed, 0 skipped", (8, 1, 0)),
    "e2e-ribod": ("[e2e-ribod] 14/15 passed (1 failed)", (14, 1, 0)),
}


class SuiteTests(unittest.TestCase):
    def test_discover_and_map_every_suite(self):
        expected = {
            "e2e-marrow-cli": ("marrow", "ribod"),
            "e2e-mito": ("mito",),
            "e2e-mito-ai": ("mito",),
            "e2e-mito-cli": ("mito",),
            "e2e-mito-extensions": ("mito",),
            "e2e-mito-mcp-codemode": ("mito",),
            "e2e-mito-sessions": ("mito",),
            "e2e-mito-tools": ("mito",),
            "e2e-mito-tui": ("mito",),
            "e2e-mito-tui-pty": ("mito",),
            "e2e-ribo-chord": ("ribod",),
            "e2e-ribo-desktop": ("ribo", "ribod"),
            "e2e-ribod": ("ribod",),
        }
        suites = runner.discover_suites("all")
        self.assertEqual(suites, sorted(expected))
        self.assertEqual({suite: runner.binaries_for(suite) for suite in suites}, expected)
        self.assertEqual(set(SUMMARIES), set(expected))

    def test_discover_subset_and_reject_unknown(self):
        self.assertEqual(runner.discover_suites("e2e-mito, e2e-marrow-cli,e2e-mito"),
                         ["e2e-mito", "e2e-marrow-cli"])
        with self.assertRaisesRegex(ValueError, "unknown E2E suite"):
            runner.discover_suites("../e2e-mito")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "scripts").mkdir()
            (root / "scripts/e2e-other.ts").touch()
            with self.assertRaisesRegex(ValueError, "missing binary and summary"):
                runner.discover_suites("all", root=root)

    def test_summary_formats(self):
        for suite, (summary, expected) in SUMMARIES.items():
            with self.subTest(suite=suite):
                output = "suite output\r\n" + summary + "\r\n"
                parsed = runner.parse_summary(suite, output)
                self.assertEqual(tuple(parsed[key] for key in ("passed", "failed", "skipped")), expected)

    def test_pty_ignores_nested_suite_summary(self):
        output = SUMMARIES["e2e-mito-tui"][0] + "\n" + SUMMARIES["e2e-mito-tui-pty"][0]
        self.assertEqual(runner.parse_summary("e2e-mito-tui-pty", output)["passed"], 35)

    def test_reject_missing_duplicate_partial_and_inconsistent_summaries(self):
        good = SUMMARIES["e2e-marrow-cli"][0]
        for output in ("", "prefix " + good, good + "\n" + good, good + " extra", good.replace("25", "-25")):
            with self.subTest(output=output), self.assertRaises(ValueError):
                runner.parse_summary("e2e-marrow-cli", output)
        with self.assertRaisesRegex(ValueError, "inconsistent"):
            runner.parse_summary("e2e-mito", "Total: 2/1 passed")
        with self.assertRaisesRegex(ValueError, "inconsistent"):
            runner.parse_summary("e2e-mito-tools", "[e2e-mito-tools] 8/9 passed (1 skipped, 1 failed) in 5ms")

    def test_binary_overrides_and_desktop_container_command(self):
        work = Path("/tmp/pe-test")
        binaries = {name: work / name for name in runner.PACKAGE}
        for suite in SUMMARIES:
            with self.subTest(suite=suite):
                cmd = runner.suite_command(suite, binaries, work, {}, False)
                if suite == "e2e-mito-tui":
                    self.assertEqual(cmd.argv[-2:], ["--bin", str(binaries["mito"])])
                for name in runner.binaries_for(suite):
                    if suite != "e2e-mito-tui":
                        self.assertEqual(cmd.env[f"{name.upper()}_BIN"], str(binaries[name]))
        native = runner.suite_command(runner.DESKTOP, binaries, work, {}, False)
        self.assertEqual(native.argv[:2], ["dbus-run-session", "--"])
        docker = runner.suite_command(runner.DESKTOP, binaries, work, {}, True)
        self.assertEqual(docker.argv[:2], ["docker", "run"])
        for value in (runner.IMAGE, "dbus-run-session", f"RIBO_BIN={binaries['ribo']}",
                      f"RIBOD_BIN={binaries['ribod']}", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1"):
            self.assertIn(value, docker.argv)
        self.assertIn("VK_DRIVER_FILES", docker.describe())

    def test_container_selection(self):
        with (patch.object(runner, "inside_container", return_value=False),
              patch.object(runner.shutil, "which", return_value=None),
              patch.object(runner, "pkg_config_has", return_value=False)):
            self.assertEqual(runner.container_binaries({"marrow", "mito", "ribo", "ribod"}, False),
                             {"mito", "ribo", "ribod"})
            self.assertEqual(runner.container_binaries({"ribo", "ribod", "mito"}, True), {"ribo", "ribod"})
        with patch.object(runner, "inside_container", return_value=True):
            self.assertEqual(runner.container_binaries({"ribo", "ribod"}, False), set())

    def test_ribo_and_ribod_builds_use_separate_workspace_databases(self):
        work = Path("/tmp/pe-test")
        ribo = runner.build_command("ribo", work / "ribo", work, {}, False)
        ribod = runner.build_command("ribod", work / "ribod", work, {}, False)
        self.assertEqual(ribo.cwd, work / "src")
        self.assertEqual(ribod.cwd, runner.ROOT)
        self.assertIn(str(work / "ribo.k2"), ribo.argv)
        self.assertIn(str(work / "ribod.k2"), ribod.argv)


class RunnerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir="/tmp", prefix="pe-test-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.artifacts = self.work / "artifacts"
        self.binary = Path(sys.executable)

    def simulated_suite(self, output, exit_code):
        return runner.Command(
            [sys.executable, "-c", f"print({output!r}); raise SystemExit({exit_code})"],
            self.work, {},
        )

    def run_simulated(self, output, exit_code):
        with patch.object(runner, "suite_command", return_value=self.simulated_suite(output, exit_code)):
            return runner.run_suite(
                "e2e-marrow-cli", {"marrow": self.binary, "ribod": Path("/unused/ribod")},
                self.work, self.work / "suite", self.work / "home", self.artifacts, 5, False,
            )

    def truth_report(self):
        output = subprocess.check_output(
            [sys.executable, str(runner.ROOT / "scripts/parity-truth.py"), "--json",
             "--artifacts-dir", str(self.artifacts)],
            text=True,
        )
        return json.loads(output)["verified"]

    def test_completed_passing_run_is_verified_after_scratch_cleanup(self):
        build = self.work / "build"
        build.mkdir()
        source = build / "marrow"
        source.write_bytes(self.binary.read_bytes())
        source.chmod(0o755)
        self.binary = runner.retain_binary(source, self.artifacts)
        self.assertEqual(runner.retain_binary(source, self.artifacts), self.binary)
        source.unlink()
        build.rmdir()

        result = self.run_simulated(SUMMARIES["e2e-marrow-cli"][0], 0)
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["exit_code"], 0)
        verified = self.truth_report()
        self.assertGreater(verified["passing_runs"], 0)
        self.assertEqual(verified["reported_passes"], 25)
        self.assertEqual(verified["reported_skips"], 0)
        self.assertEqual(verified["runs"][0]["status"], "verified")
        self.assertEqual(verified["runs"][0]["binary"], str(self.binary))

    def test_nonzero_exit_cannot_verify_even_with_passing_counts(self):
        failures = ["[FAIL] first case", "  FAIL second case", "AssertionError: third case"]
        failures.extend(f"[FAIL] case {number}" for number in range(4, 202))
        output = "\n".join([*failures, "x" * 9000, SUMMARIES["e2e-marrow-cli"][0]])
        result = self.run_simulated(output, 7)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["passed"], 25)
        self.assertEqual(result["exit_code"], 7)
        self.assertEqual(self.truth_report()["passing_runs"], 0)
        record = json.loads(Path(result["artifact"]).read_text())
        self.assertEqual(record["exit_code"], 7)
        self.assertEqual(result["failure_lines"], failures[:200])
        self.assertNotIn(failures[0], result["output_tail"])

    def test_failure_count_cannot_verify_even_with_zero_exit(self):
        result = self.run_simulated("marrow CLI: 24 passed, 1 failed, 0 skipped", 0)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["failed"], 1)
        self.assertEqual(json.loads(Path(result["artifact"]).read_text())["exit_code"], 0)

    def test_unparseable_output_does_not_invent_counts(self):
        result = self.run_simulated("unexpected output", 0)
        self.assertEqual(result["status"], "failed")
        self.assertIn("expected one summary", result["error"])
        self.assertFalse(self.artifacts.exists())

    def test_dry_run_lists_one_required_build_and_runs_no_work(self):
        output = io.StringIO()
        with (contextlib.redirect_stdout(output),
              patch.object(runner, "container_binaries", return_value=set()),
              patch.object(runner, "execute", side_effect=AssertionError("ran a command"))):
            code = runner.main(["--suites", "e2e-mito,e2e-mito-tui", "--dry-run",
                                "--artifacts-dir", str(self.artifacts)])
        self.assertEqual(code, 0)
        plan = output.getvalue()
        self.assertEqual(plan.count("build --release pkg/mito"), 1)
        self.assertIn("e2e-mito-tui.ts --bin", plan)
        self.assertIn("MITO_BIN=", plan)
        self.assertNotIn("build --release pkg/ribod", plan)
        self.assertFalse(self.artifacts.exists())

    def test_dry_run_uses_companion_binary_container_and_mounts_host_tools(self):
        output = io.StringIO()
        host_rg = self.work / "rg"
        host_rg.symlink_to(self.binary)
        host_fd = self.work / "fd"
        host_fd.symlink_to("/opt/tools/fd")
        tools = {"rg": str(host_rg), "fd": str(host_fd)}
        with (contextlib.redirect_stdout(output),
              patch.object(runner, "container_binaries", return_value={"ribod"}),
              patch.object(runner.shutil, "which", side_effect=tools.get),
              patch.object(runner, "execute", side_effect=AssertionError("ran a command"))):
            code = runner.main(["--suites", "e2e-marrow-cli", "--dry-run",
                                "--artifacts-dir", str(self.artifacts)])
        self.assertEqual(code, 0)
        argv = shlex.split(output.getvalue().splitlines()[-1])
        self.assertEqual(argv[:2], ["docker", "run"])
        for value in ("MARROW_BIN=", "RIBOD_BIN="):
            self.assertTrue(any(arg.startswith(value) for arg in argv))
        home = Path(next(arg.removeprefix("HOME=") for arg in argv if arg.startswith("HOME=")))
        self.assertFalse(home.is_relative_to("/tmp"))
        self.assertIn(f"{home}:{home}:rw", argv)
        self.assertIn("TMPDIR=/tmp/pe-XXXXXX/0/t", argv)
        self.assertIn("XDG_RUNTIME_DIR=/tmp/pe-XXXXXX/0/r", argv)
        self.assertIn(f"{self.binary.resolve()}:/usr/local/bin/rg:ro", argv)
        self.assertIn("/opt/tools/fd:/usr/local/bin/fd:ro", argv)

    def test_json_mode_runs_parity_truth(self):
        binaries_dir = self.work / "bin"
        binaries_dir.mkdir()
        (binaries_dir / "marrow").symlink_to(self.binary)
        (binaries_dir / "ribod").symlink_to(self.binary)
        output = io.StringIO()
        simulated = self.simulated_suite(SUMMARIES["e2e-marrow-cli"][0], 0)
        with (contextlib.redirect_stdout(output),
              patch.object(runner, "container_binaries", return_value={"ribod"}),
              patch.object(runner, "suite_command", return_value=simulated) as suite_command,
              patch.object(runner, "execute", wraps=runner.execute) as execute):
            code = runner.main(["--suites", "e2e-marrow-cli", "--binaries-dir", str(binaries_dir),
                                "--artifacts-dir", str(self.artifacts), "--json"])
        self.assertEqual(code, 0)
        data = json.loads(output.getvalue())
        self.assertEqual(data["runs"][0]["passed"], 25)
        self.assertEqual(data["runs"][0]["binary"], str(binaries_dir / "marrow"))
        self.assertEqual(data["verified"]["passing_runs"], 1)
        _, _, work, env, container = suite_command.call_args.args
        self.assertTrue(container)
        self.assertEqual(execute.call_args.args[3], 1800)
        home = Path(env["HOME"])
        self.assertFalse(home.is_relative_to("/tmp"))
        self.assertFalse(home.parent.parent.exists())
        for key in ("TMPDIR", "XDG_RUNTIME_DIR"):
            self.assertTrue(Path(env[key]).is_relative_to(work))

    def test_timeout_terminates_group_and_reaps_leader(self):
        # Both processes observe TERM. The leader exits and the worker stays
        # alive until the runner escalates to KILL across the process group.
        script = """
import os, signal, sys, time
print(os.getpid(), flush=True)
pid = os.fork()
if pid == 0:
    signal.signal(signal.SIGTERM, lambda *_: print("child TERM", flush=True))
    print("child ready", os.getpid(), flush=True)
else:
    def on_term(*_):
        print("parent TERM", flush=True)
        sys.exit(42)
    signal.signal(signal.SIGTERM, on_term)
while True:
    time.sleep(1)
"""
        log = self.work / "timeout.log"
        signals = []
        real_signal_group = runner.signal_group

        def observe(pid, signum):
            if signum:
                signals.append(signum)
            return real_signal_group(pid, signum)

        with (patch.object(runner, "TERM_GRACE", 0.15),
              patch.object(runner, "signal_group", side_effect=observe)):
            start = time.monotonic()
            code, timed_out = runner.execute([sys.executable, "-c", script], self.work,
                                             os.environ.copy(), 0.5, log)
        self.assertTrue(timed_out)
        self.assertEqual(code, 42)
        self.assertLess(time.monotonic() - start, 3)
        lines = log.read_text().splitlines()
        self.assertIn("parent TERM", lines)
        self.assertIn("child TERM", lines)
        self.assertEqual(signals, [signal.SIGTERM, signal.SIGKILL])
        with self.assertRaises(ChildProcessError):
            os.waitpid(int(lines[0]), os.WNOHANG)

    def test_suite_process_uses_required_umask_and_short_tmpdir(self):
        env = runner.isolated_env(self.work / "s")
        log = self.work / "umask.log"
        script = "from pathlib import Path; Path('probe').touch()"
        code, timed_out = runner.execute([sys.executable, "-c", script], self.work,
                                         os.environ | env, 5, log)
        self.assertEqual((code, timed_out), (0, False))
        self.assertEqual((self.work / "probe").stat().st_mode & 0o777, 0o664)
        self.assertLess(len(os.fsencode(env["TMPDIR"])), 40)
        self.assertEqual(Path(env["XDG_RUNTIME_DIR"]).stat().st_mode & 0o777, 0o700)


if __name__ == "__main__":
    unittest.main()
