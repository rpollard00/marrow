"""Unit tests for the standalone parity tracker."""

from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest

TRACKER = runpy.run_path(str(Path(__file__).with_name("parity-truth.py")))


class WorkspaceTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def write(self, path, text):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(dedent(text).lstrip("\n"))
        return file

    def package(self, name, namespace=None, deps=(), entry=None):
        namespace = namespace or name
        dependency_list = "\n".join(f'    Dep {{ name: "marrow.{dep}" }}' for dep in deps)
        entry_line = f'  entry: "marrow.{namespace}.{entry}"\n' if entry else ""
        self.write(f"pkg/{name}/package.blood", (
            f'Package {{\n  name: "marrow.{namespace}"\n{entry_line}  deps: [\n{dependency_list}\n  ]\n}}\n'
        ))

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.root), *args], text=True).strip()

    def init_git(self):
        self.git("init", "-q")
        self.git("config", "user.email", "parity@example.test")
        self.git("config", "user.name", "Parity Tests")
        self.git("add", ".")
        self.git("commit", "-qm", "initial", "--allow-empty")
        return self.git("rev-parse", "HEAD")

    def cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = TRACKER["main"](list(args), root=self.root)
        return code, out.getvalue(), err.getvalue()


class ReachabilityTests(WorkspaceTest):
    def test_binary_paths_include_private_callers_types_and_visible_methods(self):
        self.package("mito", deps=("api",), entry="main")
        self.package("ribod", deps=("api",), entry="main")
        self.package("ribo", entry="desktop")
        self.package("marrow_cli", namespace="cli", entry="main")
        self.package("library", namespace="api")
        self.package("hidden")
        self.write("pkg/mito/main.blood", """
            pub fn main() { dispatch() }
            priv fn dispatch() { marrow.api.connect() }
        """)
        self.write("pkg/ribod/main.blood", """
            pub fn main() { marrow.api.daemon() }
        """)
        self.write("pkg/ribo/main.blood", """
            pub fn main() { ignored() }
            pub fn desktop() {}
            pub fn ignored() {}
        """)
        self.write("pkg/marrow_cli/main.blood", "pub fn main() {}\n")
        self.write("pkg/library/boot.blood", """
            pub fn connect() -> Outcome {
                let worker = Worker {}
                worker.advance()
            }
            pub fn daemon() { ResultState.Ready }
            pub enum ResultState { Ready }
            pub type Outcome = ResultState
        """)
        self.write("pkg/library/worker.blood", """
            pub linear struct Worker {}
            pub trait Render {}
            pub effect Visibility {}
            pub fn Worker.advance(self: Worker) needs { Visibility } { transform() }
            priv fn transform() -> u8 { LIMIT }
            pub const LIMIT: u8 = 2
            impl Render for Worker {
                fn render(self: Worker) { render_body() }
            }
        """)
        self.write("pkg/library/render.blood", "pub fn render_body() {}\n")
        self.write("pkg/hidden/unrelated.blood", """
            pub struct Worker {}
            pub fn Worker.advance(self: Worker) {}
        """)
        data = TRACKER["reachability"](self.root)
        library = data["packages"]["library"]
        self.assertEqual(library["files"], {"total": 3, "reached": 3, "unreachable": 0})
        self.assertEqual(library["by_binary"]["mito"]["public_symbols"]["reached"], 9)
        self.assertEqual(library["by_binary"]["ribod"]["public_symbols"]["reached"], 2)
        self.assertEqual(data["packages"]["ribo"]["public_symbols"]["reached"], 1)
        self.assertEqual(data["packages"]["hidden"]["public_symbols"]["reached"], 0)
        self.assertEqual(data["missing_entrypoints"], [])
        for kind in TRACKER["PUBLIC"]:
            self.assertGreater(library["public_by_kind"][kind]["reached"], 0, kind)

    def test_tests_comments_and_embedded_literals_do_not_supply_edges(self):
        self.package("mito")
        self.write("pkg/mito/main.blood", '''
            pub fn main() {
                // unlinked()
                /* unlinked() */
                let inert = "unlinked()"
                let raw = r##"unlinked()
            pub fn phantom() {}
            "##
                let value = "hello ${interpolate()}"
            }
            test "inline" {
                unlinked()
            }
        ''')
        self.write("pkg/mito/unlinked.blood", "pub fn unlinked() {}")
        self.write("pkg/mito/interpolated.blood", "pub fn interpolate() {}")
        self.write("pkg/mito/other_tests.blood", "pub fn test_helper() { unlinked() }")
        self.write("pkg/mito/test_fixture.blood", "pub fn fixture() { unlinked() }")
        data = TRACKER["reachability"](self.root)
        self.assertEqual(data["files"], {"total": 3, "reached": 2, "unreachable": 1})
        self.assertEqual(data["public_symbols"]["total"], 3)
        self.assertEqual(data["excluded_test_files"], 2)
        self.assertEqual(data["missing_entrypoints"], ["ribod", "ribo", "marrow_cli"])
        self.assertEqual(data["packages"]["mito"]["top_unreachable_modules"], [
            {"file": "pkg/mito/unlinked.blood", "public_symbols": 1},
        ])


class SuiteTests(WorkspaceTest):
    def test_regex_after_logical_operator_and_inside_nested_template(self):
        titles, warnings = TRACKER["registrations"](dedent(r'''
            const ratio = total / elapsed;
            const fixture = `${`nested ${/[}'"`/\]]/.source}`}`;
            if (ratio && /surface[#@]\d+\.attach\(buffer[#@]/.test(stderr)) {
                await run(`Wayland ${`window [#${({ id: 12 }).id}]`}`, cb);
            }
        '''), "e2e-ribo-desktop")
        self.assertEqual(titles, ["Wayland window [#12]"])
        self.assertEqual(warnings, [])

    def test_literal_loop_titles_use_aliases_indexing_and_map_join(self):
        titles, warnings = TRACKER["registrations"](dedent('''
            const fixtures = [
                { make: [], patterns: ["-filtered.js", "+visible.js"] },
                { make: ["[#42]", "unused"], patterns: ["!ignored.js", "-hidden.js"] },
            ] as const;
            for (const { make: labels, patterns } of fixtures) {
                const label = labels[0] ?? "[no ID]";
                const signs = patterns.map((pattern) => pattern[0]).join("");
                await run(`${label} ${signs}`, cb);
            }
        '''), "e2e-ribod")
        self.assertEqual(titles, ["[no ID] -+", "[#42] !-"])
        self.assertEqual(warnings, [])

    def test_fixture_callback_and_pty_wrapper_declarations_are_not_registrations(self):
        titles, warnings = TRACKER["registrations"](dedent('''
            async function withServer(test: (url: URL) => void) {
                await test(server.url);
            }
            await scenario("doctor", cb);
        '''), "e2e-marrow-cli")
        self.assertEqual(titles, ["doctor"])
        self.assertEqual(warnings, [])

        titles, warnings = TRACKER["registrations"](dedent('''
            const batch8 = (name: string, cb: () => void) => run("batch8." + name, cb);
            const batch9 = (name: string, cb: () => void) => run("batch9." + name, cb);
            for (const [title] of [["edit [#41]"], ["history [#42]"]]) {
                await batch8(title, cb);
            }
            await batch9("undo [#43]", cb);
        '''), "e2e-mito-tui-pty")
        self.assertEqual(titles, ["batch8.edit [#41]", "batch8.history [#42]", "batch9.undo [#43]"])
        self.assertEqual(warnings, [])

    def test_expanded_titles_exclude_fixture_ids_and_report_cross_script_duplicates(self):
        self.write("scripts/e2e-mito-cli.ts", '''
            // await scenario("comment [#90000]", cb)
            const fixture = `await scenario("fixture (#90001)", cb)`;
            async function scenario(name: string, test: () => void) {}
            function cliScenario(name: string, cb: () => void) { return scenario(name, cb); }
            const rows: Array<[string, number]> = [["alpha", 1001], ["beta", 1002]];
            for (const [label, id] of rows) {
                await cliScenario(`[${label}] [#${id}]`, () => {
                    const payload = { text: "(#90002)" };
                });
            }
            await scenario("repeat (#1001)", () => {});
        ''')
        self.write("scripts/e2e-ribo-chord.ts", 'await run("Chord (#1002)", cb);')
        self.write("scripts/e2e-ribo-desktop.ts", 'await scenario("window [#1003]", cb);')
        self.write("scripts/e2e-marrow-cli.ts", 'await runScenario("doctor (#1004)", cb);')
        self.init_git()
        data = TRACKER["exercised"](self.root)
        self.assertEqual(data["scenarios"], 6)
        self.assertEqual(data["unique_upstream_ids"], 4)
        self.assertEqual(data["scripts"]["e2e-mito-cli"]["upstream_ids"], [1001, 1002])
        self.assertEqual(data["duplicates"], [
            {"id": 1002, "scripts": ["e2e-mito-cli.ts", "e2e-ribo-chord.ts"]},
        ])
        self.assertEqual({key: row["scenarios"] for key, row in data["by_binary"].items()},
                         {"mito": 3, "ribod": 1, "ribo": 1, "marrow_cli": 1})
        code, stdout, _ = self.cli("--json", "--check-dupes")
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(stdout)["exercised"]["duplicates"], data["duplicates"])

    def test_manifest_requires_current_script_digest_and_pty_counts_only_own_cases(self):
        wrapper = self.write("scripts/e2e-mito-tui-pty.ts", '''
            Bun.spawn([process.execPath, "e2e-mito-tui.ts"]);
            await live("wrapper (#12001)", cb);
        ''')
        self.write("scripts/e2e-mito-tui.ts", 'await runScenario("original [#12002]", cb);')
        manifests = self.root / "manifests"
        manifest = {
            "script_sha256": TRACKER["sha256"](wrapper),
            "scenarios": ["one (#12001)", "two (#12003)"],
        }
        self.write("manifests/e2e-mito-tui-pty.json", json.dumps(manifest))
        data = TRACKER["exercised"](self.root, manifests)
        self.assertEqual(data["scenarios"], 3)
        self.assertEqual(data["scripts"]["e2e-mito-tui-pty"]["includes"], ["e2e-mito-tui"])
        wrapper.write_text(wrapper.read_text() + "\n")
        data = TRACKER["exercised"](self.root, manifests)
        self.assertEqual(data["scenarios"], 2)
        self.assertIn("manifest script digest", data["scripts"]["e2e-mito-tui-pty"]["warnings"][0])

    def test_unsupported_scenario_loop_is_reported(self):
        self.write("scripts/e2e-ribo-desktop.ts", '''
            for (const title of loadFixtures()) {
                await scenario(title, cb);
            }
        ''')
        data = TRACKER["exercised"](self.root)["scripts"]["e2e-ribo-desktop"]
        self.assertEqual(data["scenarios"], 0)
        self.assertIn("cannot expand scenario loop", data["warnings"][0])

    def test_check_dupes_rejects_scan_failure(self):
        self.write("scripts/e2e-ribo-desktop.ts", 'await scenario("broken", cb;')
        self.init_git()

        code, stdout, stderr = self.cli("--check-dupes", "--json")
        self.assertNotEqual(code, 0)
        exercised = json.loads(stdout)["exercised"]
        self.assertEqual(exercised["duplicates"], [])
        self.assertIn("cannot scan registrations", exercised["scripts"]["e2e-ribo-desktop"]["warnings"][0])
        self.assertIn("incomplete", stderr)
        self.assertIn("e2e-ribo-desktop", stderr)

    def test_check_dupes_rejects_unresolved_or_skipped_registrations(self):
        self.init_git()
        for source, warning in (
            ("for (const title of loadFixtures()) { await scenario(title, cb); }", "cannot expand scenario loop"),
            ("await scenario(title, cb);", "partially resolved scenario title"),
            ('await scenario(`${["known", loadTitle()].map(x => x[0]).join("")}`, cb);',
             "partially resolved scenario title"),
            ('const title = ["known"][runtimeIndex()]; await scenario(title, cb);',
             "partially resolved scenario title"),
            ('await scenario(`${loadTitle()}`[0], cb);', "partially resolved scenario title"),
            ('await scenario([...loadTitles(), "known"][0], cb);', "partially resolved scenario title"),
            ("await scenario();", "missing scenario title"),
        ):
            with self.subTest(warning=warning):
                self.write("scripts/e2e-ribo-desktop.ts", source)
                code, stdout, stderr = self.cli("--check-dupes")
                self.assertNotEqual(code, 0)
                self.assertIn(warning, stdout)
                self.assertIn("Inventory complete  0/1 suites", stdout)
                self.assertIn("incomplete", stderr)

    def test_check_dupes_accepts_digest_pinned_manifest_for_unresolved_scan(self):
        source = self.write("scripts/e2e-ribo-desktop.ts", "await scenario(title, cb);")
        self.init_git()
        manifests = self.root / "manifests"
        manifest = {"script_sha256": TRACKER["sha256"](source), "scenarios": ["window [#12003]"]}
        self.write("manifests/e2e-ribo-desktop.json", json.dumps(manifest))
        args = ("--check-dupes", "--json", "--e2e-manifest-dir", str(manifests))

        code, stdout, stderr = self.cli(*args)
        self.assertEqual(code, 0, stderr)
        self.assertEqual(json.loads(stdout)["exercised"]["scripts"]["e2e-ribo-desktop"]["upstream_ids"], [12003])

        source.write_text(source.read_text() + "\n")
        code, stdout, stderr = self.cli(*args)
        self.assertNotEqual(code, 0)
        self.assertIn("manifest script digest does not match", stdout)
        self.assertIn("partially resolved scenario title", stderr)


class RunArtifactTests(WorkspaceTest):
    def setUp(self):
        super().setUp()
        self.script = self.write("scripts/e2e-mito-ai.ts", 'await runScenario("hello [#12001]", cb);')
        self.binary = self.write("bin/mito", "initial binary")
        self.directory = self.root / "runs"
        self.head = self.init_git()

    def record(self, passed=3, failed=0, skipped=1, exit_code=0):
        return TRACKER["record_run"](
            self.root, self.directory, "mito-ai", self.binary, passed, failed, skipped, exit_code,
        )

    def verify(self):
        return TRACKER["verify_runs"](self.root, self.git("rev-parse", "HEAD"), [self.directory])

    def test_record_cli_and_json_schema_with_results_directory(self):
        code, stdout, _ = self.cli("--record", "--json", "--suite", "e2e-mito-ai", "--binary", str(self.binary),
                                   "--passed", "3", "--failed", "0", "--skipped", "1", "--artifacts-dir",
                                   str(self.directory))
        self.assertEqual(code, 0)
        result = json.loads(stdout)
        self.assertEqual(result["head"], self.head)
        self.assertEqual(result["binary_sha256"], TRACKER["sha256"](self.binary))
        self.assertEqual(result["exit_code"], 0)
        self.assertEqual(result["schema_version"], 1)
        self.assertTrue(Path(result["artifact"]).is_file())

        code, stdout, _ = self.cli("--json", "--results-dir", str(self.directory), "--check-dupes")
        self.assertEqual(code, 0)
        data = json.loads(stdout)
        self.assertEqual(set(data), {"schema_version", "head", "reachable", "exercised", "verified"})
        self.assertEqual(set(data["reachable"]["by_binary"]), set(TRACKER["BINARIES"]))
        self.assertEqual(data["exercised"]["unique_upstream_ids"], 1)
        self.assertEqual(data["verified"]["reported_passes"], 3)
        self.assertEqual(data["verified"]["reported_skips"], 1)
        self.assertEqual(data["verified"]["passing_runs"], 1)

    def test_record_cli_rejects_nonexistent_suite_and_missing_included_script(self):
        self.write("scripts/e2e-mito-tui-pty.ts", 'await run("wrapper", cb);')
        for suite, missing in (("unknown", "e2e-unknown.ts"), ("mito-tui-pty", "e2e-mito-tui.ts")):
            with self.subTest(suite=suite):
                code, stdout, stderr = self.cli(
                    "--record", "--json", "--suite", suite, "--binary", str(self.binary),
                    "--passed", "3", "--failed", "0", "--skipped", "1", "--artifacts-dir", str(self.directory),
                )
                self.assertNotEqual(code, 0)
                self.assertIn(f"missing suite script scripts/{missing}", stderr)
                self.assertEqual(stdout, "")
                self.assertEqual(list(self.directory.glob("*.json")), [])

    def test_artifacts_without_script_digests_are_invalid(self):
        artifact, data = self.record()
        self.script.unlink()
        del data["script_sha256"]
        for fields in ({}, {"script_sha256": {}}):
            with self.subTest(fields=fields):
                artifact.write_text(json.dumps({**data, **fields}))
                result = self.verify()
                self.assertEqual(result["passing_runs"], 0)
                self.assertEqual(result["reported_passes"], 0)
                self.assertIn("script_sha256", result["invalid_artifacts"][0]["reason"])

    def test_deleted_suite_script_makes_recorded_run_stale(self):
        self.record()
        self.script.unlink()
        result = self.verify()
        self.assertEqual(result["passing_runs"], 0)
        self.assertEqual(result["runs"][0]["status"], "stale")
        self.assertIn("suite script SHA-256 changed or missing", result["runs"][0]["reasons"])

    def test_head_change_invalidates_an_otherwise_identical_binary(self):
        self.record()
        self.git("commit", "-qm", "new revision", "--allow-empty")
        result = self.verify()
        self.assertEqual(result["reported_passes"], 0)
        self.assertEqual(result["stale_runs"], 1)
        self.assertEqual(result["runs"][0]["reasons"], ["git HEAD changed"])

    def test_modified_binary_and_suite_are_both_reported_stale(self):
        self.record()
        self.binary.write_text("changed contents")
        self.script.write_text('await runScenario("changed", cb);')
        result = self.verify()
        self.assertEqual(result["reported_passes"], 0)
        self.assertEqual(result["runs"][0]["status"], "stale")
        self.assertEqual(result["runs"][0]["reasons"],
                         ["binary SHA-256 changed", "suite script SHA-256 changed or missing"])

    def test_retargeting_binary_symlink_invalidates_artifact(self):
        target = self.binary.rename(self.binary.with_name("first"))
        self.binary.symlink_to(target)
        self.record()
        other = self.write("bin/second", "different binary")
        self.binary.unlink()
        self.binary.symlink_to(other)
        self.assertEqual(self.verify()["runs"][0]["reasons"], ["binary SHA-256 changed"])

    def test_latest_failure_suppresses_prior_pass_and_malformed_json_is_visible(self):
        self.record()
        self.record(passed=3, exit_code=2)
        self.write("runs/incomplete.json", '{"passed": 50}')
        result = self.verify()
        self.assertEqual(result["passing_runs"], 0)
        self.assertEqual([run["status"] for run in result["runs"]], ["failed", "superseded"])
        self.assertEqual(len(result["invalid_artifacts"]), 1)

    def test_missing_binary_and_skipped_only_results(self):
        self.record(passed=0, skipped=4)
        result = self.verify()
        self.assertEqual(result["runs"][0]["status"], "no_passes")
        self.assertEqual(result["reported_passes"], 0)
        self.binary.unlink()
        self.assertEqual(self.verify()["runs"][0]["reasons"], ["binary missing or unreadable"])

    def test_dirty_package_sources_cannot_supply_verified_evidence(self):
        self.record()
        dirty = self.write("pkg/mito/new.blood", "pub fn changed() {}")
        self.assertEqual(self.verify()["stale_runs"], 1)
        self.record()
        dirty.unlink()
        result = self.verify()
        self.assertEqual(result["reported_passes"], 0)
        self.assertEqual(result["runs"][0]["reasons"], ["production sources differ from recorded HEAD"])


if __name__ == "__main__":
    unittest.main()
