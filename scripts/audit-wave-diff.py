#!/usr/bin/env python3
"""Diff-scoped pre-flight red-flag checker & upstream checklist pre-classifier for Marrow parity waves.

Usage:
  1) Pre-classify a wave checklist BEFORE a builder starts:
       python3 scripts/audit-wave-diff.py --preflight-checklist /tmp/wave25-checklists/foo.txt

  2) Audit a branch diff BEFORE committing or at the start of a Delta Audit:
       python3 scripts/audit-wave-diff.py <base_sha>..HEAD [--strict]

Exits 0 cleanly (or 1 under --strict when hard red flags are found).
Read-only: never modifies repository files or user state.
"""

from __future__ import annotations

import argparse
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
UPSTREAM_ROOT = Path("/tmp/upstream-pi-ref")
DEFAULT_DB = Path(
    "/home/reese/.t3/userdata/providers/antigravity/"
    "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/"
    "antigravity-acp/brain/43b2940a-89ab-45c1-adab-f493820ec26a/"
    "scratch/upstream-parity-cases.sqlite"
)

APP_BIN_PACKAGES = {"pkg/mito", "pkg/ribo", "pkg/marrow_cli"}
SOCKET_PACKAGES = {"pkg/ribod", "pkg/ribo_ipc", "pkg/ribo_chord", "pkg/ribo_client", "pkg/ribo_radius"}

FAULT_FLAG_RE = re.compile(
    r"\b((?:simulate|inject|fake|mock|force_fail|mutate_during|cancelled_during)_[a-z0-9_]+"
    r"|lost_mid_upload|body_cut_short|ignored_signal|nothing_to_compact|deadline_expired"
    r"|worker_failed|refuse_auth|fail_refresh|fail_model_cut|abort_now)\s*:\s*bool\b"
)
SOFT_BOOL_FLAG_RE = re.compile(r"\b(fail_[a-z0-9_]+|cancelled|aborted)\s*:\s*bool\b")
TAUTOLOGY_PATTERNS = [
    ("|| true", re.compile(r"\|\|\s*true\b")),
    (">= 0u*", re.compile(r">=\s*0u(?:8|16|32|64|size)\b|\.len\(\)\s*>=\s*0\b")),
    ("bare assert true", re.compile(r"^\s*assert\s*\(?\s*true\s*\)?\s*(?:$|;|//)")),
    ("self-equality assert", re.compile(r"\bassert\s*\(?\s*([A-Za-z_][A-Za-z0-9_.]*)\s*==\s*\1\b")),
]
RANGE_ID_RE = re.compile(r"#\d{3,6}\s*(?:-|\.\.|–)\s*#?\d{3,6}")
ID_TOKEN_RE = re.compile(r"(?:#(\d{3,6})|\[(\d{3,6})\])")
PUB_SYM_RE = re.compile(r"^\s*pub\s+(?:linear\s+)?(?:struct|enum|fn)\s+([A-Za-z_][A-Za-z0-9_.]*)")
ANY_FN_RE = re.compile(r"^\s*(?:pub\s+|priv\s+)?fn\s+([A-Za-z_][A-Za-z0-9_.]*)")
TEMPDIR_PREFIX_RE = re.compile(r'TempDir\.with_prefix\(\s*"([^"]+)"\s*\)')
DISCARD_LOCAL_RE = re.compile(r"^\s*let\s+_\s*=\s*([a-z][A-Za-z0-9_]*)\s*$")
ASSERT_CALL_RE = re.compile(r"\b(?:assert|expect_|_assert|_err_contains)\b")


def strip_line_comment(line: str) -> str:
    in_str = False
    esc = False
    for idx, ch in enumerate(line):
        if esc:
            esc = False
            continue
        if ch == "\\" and in_str:
            esc = True
            continue
        if ch == '"':
            in_str = not in_str
            continue
        if not in_str and ch == "/" and idx + 1 < len(line) and line[idx + 1] == "/":
            return line[:idx]
    return line


def extract_upstream_case_snippet(file_path: str, line_no: int, max_lines: int = 80) -> str:
    full = UPSTREAM_ROOT / file_path
    if not full.exists():
        return ""
    try:
        lines = full.read_text(errors="replace").splitlines()
    except OSError:
        return ""
    start = max(0, line_no - 1)
    chunk = lines[start : start + max_lines]
    # Stop heuristically at next top-level test/it block after first line.
    out = []
    for i, ln in enumerate(chunk):
        if i > 0 and re.match(r"^\s*(?:it|test|describe)\s*\(", ln):
            break
        out.append(ln)
    return "\n".join(out)


def preflight_checklist(checklist_path: Path, db_path: Path) -> int:
    if not checklist_path.exists():
        print(f"error: checklist not found: {checklist_path}", file=sys.stderr)
        return 2
    ids: list[int] = []
    seen: set[int] = set()
    for line in checklist_path.read_text(errors="replace").splitlines():
        for m in re.finditer(r"#(\d{3,6})\b", line):
            cid = int(m.group(1))
            if cid not in seen:
                seen.add(cid)
                ids.append(cid)
    if not ids:
        print(f"No #IDs found in {checklist_path}")
        return 0
    if not db_path.exists():
        print(f"error: sqlite DB not found: {db_path}", file=sys.stderr)
        return 2

    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    cur = con.cursor()
    q = f"SELECT id, file_path, line_no, status, case_name FROM cases WHERE id IN ({','.join(map(str, ids))})"
    rows = {r[0]: r for r in cur.execute(q).fetchall()}

    already_done: list[tuple[int, str]] = []
    na_ts_candidates: list[tuple[int, str, str]] = []
    na_plat_candidates: list[tuple[int, str, str]] = []
    promise_all_cases: list[tuple[int, str]] = []

    for cid in ids:
        row = rows.get(cid)
        if not row:
            continue
        _, fpath, lno, status, name = row
        if status != "GAP-OPEN":
            already_done.append((cid, status))
            continue
        snip = extract_upstream_case_snippet(fpath, lno or 1)
        if re.search(r"\bWeakRef\b|\bcollected\s*\(|@ts-expect-error", snip):
            reason = "@ts-expect-error" if "@ts-expect-error" in snip else "WeakRef/GC"
            na_ts_candidates.append((cid, f"{fpath}:{lno}", reason))
        if re.search(r"\bBROWSER_SKIP\b|process\.platform\s*===\s*['\"]win32['\"]|process\.platform\s*===\s*['\"]darwin['\"]", snip):
            na_plat_candidates.append((cid, f"{fpath}:{lno}", "platform-only guard"))
        if re.search(r"Promise\.all(?:Settled)?\s*\(", snip):
            promise_all_cases.append((cid, f"{fpath}:{lno}"))

    print(f"=== Checklist Pre-Flight: {checklist_path} ({len(ids)} unique #IDs) ===")
    if already_done:
        print(f"ALREADY NON-GAP ({len(already_done)}): " + ", ".join(f"#{i}({s})" for i, s in already_done[:25]))
    if na_ts_candidates:
        print(f"Likely NA-TS-RUNTIME (WeakRef/@ts-expect-error — verify, do NOT write toy shims) ({len(na_ts_candidates)}):")
        for cid, loc, why in na_ts_candidates:
            print(f"  #{cid} [{why}] {loc}")
    if na_plat_candidates:
        print(f"Likely NA-PLATFORM (verify Linux applicability) ({len(na_plat_candidates)}):")
        for cid, loc, why in na_plat_candidates:
            print(f"  #{cid} [{why}] {loc}")
    if promise_all_cases:
        print(f"Upstream Promise.all / Promise.allSettled concurrency cases (MUST use real fork+Mutex/sockets or leave GAP-OPEN) ({len(promise_all_cases)}):")
        for cid, loc in promise_all_cases:
            print(f"  #{cid} {loc}")
    if not (already_done or na_ts_candidates or na_plat_candidates or promise_all_cases):
        print("Clean: no pre-classified NA-TS-RUNTIME, NA-PLATFORM, or Promise.all traps detected.")
    return 0


def resolve_diff_range(diff_range: str) -> tuple[str, str | None, bool]:
    """Return (git_diff_arg, end_rev_or_none, include_untracked)."""
    if ".." in diff_range:
        sep = "..." if "..." in diff_range else ".."
        left, right = diff_range.split(sep, 1)
        end_rev = right.strip() or "HEAD"
        return diff_range, end_rev, False
    # Single ref (e.g. origin/main or HEAD): verify ref exists, else fall back to HEAD.
    chk = subprocess.run(["git", "rev-parse", "--verify", "--quiet", diff_range], cwd=REPO_ROOT, capture_output=True)
    ref = diff_range if chk.returncode == 0 else "HEAD"
    return ref, None, True


def read_target_text(rel_path: str, end_rev: str | None) -> str:
    if end_rev is not None:
        r = subprocess.run(["git", "show", f"{end_rev}:{rel_path}"], cwd=REPO_ROOT, capture_output=True, text=True, errors="replace")
        return r.stdout if r.returncode == 0 else ""
    full = REPO_ROOT / rel_path
    if not full.exists():
        return ""
    try:
        return full.read_text(errors="replace")
    except OSError:
        return ""


def parse_added_lines(diff_range: str, staged: bool = False) -> tuple[dict[str, list[tuple[int, str]]], str | None]:
    if staged:
        cmd = ["git", "diff", "--cached", "--unified=0", "--no-color", "--", "pkg/"]
        end_rev = None
        include_untracked = False
    else:
        git_arg, end_rev, include_untracked = resolve_diff_range(diff_range)
        cmd = ["git", "diff", "--unified=0", "--no-color", git_arg, "--", "pkg/"]
    raw = subprocess.check_output(cmd, cwd=REPO_ROOT, text=True, errors="replace")
    added: dict[str, list[tuple[int, str]]] = {}
    cur_file: str | None = None
    cur_line = 0
    for line in raw.splitlines():
        if line.startswith("+++ b/"):
            cur_file = line[6:]
            added.setdefault(cur_file, [])
        elif line.startswith("@@ "):
            m = re.search(r"\+(\d+)", line)
            cur_line = int(m.group(1)) if m else 1
        elif line.startswith("+") and not line.startswith("+++"):
            if cur_file is not None:
                added[cur_file].append((cur_line, line[1:]))
            cur_line += 1
    if include_untracked:
        untracked = subprocess.check_output(
            ["git", "ls-files", "--others", "--exclude-standard", "--", "pkg/"],
            cwd=REPO_ROOT,
            text=True,
            errors="replace",
        ).splitlines()
        for rel in untracked:
            rel = rel.strip()
            if not rel or rel in added or not rel.endswith((".blood", ".c", ".h")):
                continue
            txt = read_target_text(rel, None)
            added[rel] = [(idx, ln) for idx, ln in enumerate(txt.splitlines(), 1)]
    return added, end_rev


def parse_test_blocks(rel_path: str, end_rev: str | None) -> list[tuple[int, str, list[int], int, str]]:
    """Return list of (start_line, title, ids, assert_count, body_text)."""
    txt = read_target_text(rel_path, end_rev)
    if not txt:
        return []
    lines = txt.splitlines()
    blocks: list[tuple[int, str, list[int], int, str]] = []
    i = 0
    while i < len(lines):
        ln = lines[i]
        m = re.match(r'^test\s+"([^"]+)"', ln)
        if not m:
            i += 1
            continue
        start_line = i + 1
        title = m.group(1)
        body_lines = [ln]
        j = i + 1
        while j < len(lines):
            body_lines.append(lines[j])
            if lines[j] == "}":
                break
            j += 1
        body = "\n".join(body_lines)
        ids = [int(x.group(1) or x.group(2)) for x in ID_TOKEN_RE.finditer(title)]
        asserts = sum(1 for bl in body_lines[1:] if ASSERT_CALL_RE.search(strip_line_comment(bl)))
        blocks.append((start_line, title, ids, asserts, body))
        i = j + 1
    return blocks


def pkg_of(rel_path: str) -> str:
    parts = rel_path.split("/")
    return "/".join(parts[:2]) if len(parts) >= 2 else rel_path


_NON_TEST_BLOOD_CACHE: list[tuple[str, str, list[str]]] | None = None


def load_non_test_blood_files() -> list[tuple[str, str, list[str]]]:
    global _NON_TEST_BLOOD_CACHE
    if _NON_TEST_BLOOD_CACHE is not None:
        return _NON_TEST_BLOOD_CACHE
    files: list[tuple[str, str, list[str]]] = []
    pkg_dir = REPO_ROOT / "pkg"
    for p in pkg_dir.rglob("*.blood"):
        rel = p.relative_to(REPO_ROOT).as_posix()
        if rel.endswith("_tests.blood"):
            continue
        try:
            txt = p.read_text(errors="replace")
        except OSError:
            continue
        files.append((rel, txt, txt.splitlines()))
    _NON_TEST_BLOOD_CACHE = files
    return files


def count_non_test_refs(sym: str, defining_file: str, def_line: int) -> int:
    # Count non-test references anywhere in pkg/ (including same-file callers, excluding def_line itself).
    short_sym = sym.split(".")[-1]
    pat = re.compile(rf"\b{re.escape(short_sym)}\b")
    hits = 0
    for rel, txt, lines in load_non_test_blood_files():
        if short_sym not in txt:
            continue
        for idx, ln in enumerate(lines, 1):
            if rel == defining_file and idx == def_line:
                continue
            code = strip_line_comment(ln)
            if pat.search(code):
                hits += 1
                break
    return hits


_ALL_BLOOD_CACHE: list[tuple[str, str, list[str]]] | None = None


def load_all_blood_files() -> list[tuple[str, str, list[str]]]:
    global _ALL_BLOOD_CACHE
    if _ALL_BLOOD_CACHE is not None:
        return _ALL_BLOOD_CACHE
    files: list[tuple[str, str, list[str]]] = []
    pkg_dir = REPO_ROOT / "pkg"
    for p in pkg_dir.rglob("*.blood"):
        rel = p.relative_to(REPO_ROOT).as_posix()
        try:
            txt = p.read_text(errors="replace")
        except OSError:
            continue
        files.append((rel, txt, txt.splitlines()))
    _ALL_BLOOD_CACHE = files
    return files


def count_all_refs(sym: str, defining_file: str, def_line: int) -> int:
    short_sym = sym.split(".")[-1]
    pat = re.compile(rf"\b{re.escape(short_sym)}\b")
    hits = 0
    for rel, txt, lines in load_all_blood_files():
        if short_sym not in txt:
            continue
        for idx, ln in enumerate(lines, 1):
            if rel == defining_file and idx == def_line:
                continue
            code = strip_line_comment(ln)
            if pat.search(code):
                hits += 1
                break
    return hits


def audit_diff(
    diff_range: str,
    db_path: Path,
    strict: bool,
    staged: bool = False,
    quiet_if_clean: bool = False,
    require_wired: bool = False,
) -> int:
    added, end_rev = parse_added_lines(diff_range, staged=staged)
    hard_flags: list[str] = []
    warn_flags: list[str] = []

    all_claimed_ids: dict[int, list[str]] = {}
    promise_all_check_ids: list[tuple[int, str, str]] = []

    for rel_path, lines in sorted(added.items()):
        if not rel_path.endswith((".blood", ".c", ".h")):
            continue
        if rel_path.endswith("arch_guardrails_tests.blood"):
            continue
        is_test = rel_path.endswith("_tests.blood")
        pkg = pkg_of(rel_path)

        # 1. File-level parity_helpers ban
        if "parity_helper" in os.path.basename(rel_path) and rel_path not in {
            "pkg/mito/parity_helpers.blood",
            "pkg/mito/parity_helpers_r4.blood",
        }:
            hard_flags.append(f"[SHADOW-FILE] {rel_path}: new parity_helpers* file is forbidden")

        # 2. Scan added lines
        for lno, raw_ln in lines:
            code = strip_line_comment(raw_ln)
            if re.search(r"\bumask\s*\(\s*0\s*\)", code):
                hard_flags.append(f"[UMASK-0] {rel_path}:{lno}: umask(0) is forbidden (parallel test race)")
            if not is_test:
                if "iVBORw0KGgo" in code:
                    hard_flags.append(f"[HARDCODED-PNG] {rel_path}:{lno}: hardcoded 1x1 PNG literal in prod code")
                if re.search(r"if\s+[^{]+\{\s*0u64\s*\}\s*else\s*\{\s*0u64\s*\}", code):
                    hard_flags.append(f"[ZERO-BRANCH-STUB] {rel_path}:{lno}: identical zero-returning branch")
                if FAULT_FLAG_RE.search(code) and "fault-hook(upstream-mock):" not in raw_ln:
                    hard_flags.append(f"[FAULT-FLAG] {rel_path}:{lno}: {code.strip()}")
                elif SOFT_BOOL_FLAG_RE.search(code) and "fault-hook(upstream-mock):" not in raw_ln:
                    warn_flags.append(f"[SOFT-BOOL-FLAG] {rel_path}:{lno}: {code.strip()}")
                m_disc = DISCARD_LOCAL_RE.match(code)
                if m_disc and not any(tok in rel_path for tok in ("trait", "noop")):
                    warn_flags.append(f"[DISCARDED-LOCAL] {rel_path}:{lno}: `let _ = {m_disc.group(1)}`")
                m_pub = PUB_SYM_RE.match(code)
                if m_pub and rel_path.endswith(".blood"):
                    sym = m_pub.group(1)
                    if ("." not in sym or require_wired) and (not quiet_if_clean or pkg in APP_BIN_PACKAGES or require_wired):
                        refs = count_non_test_refs(sym, rel_path, lno)
                        if refs == 0:
                            msg = f"[UNWIRED-SYM] {rel_path}:{lno}: `pub {sym}` has 0 non-test callers"
                            if pkg in APP_BIN_PACKAGES or require_wired:
                                hard_flags.append(msg)
                            else:
                                warn_flags.append(msg)
                m_fn = ANY_FN_RE.match(code)
                if m_fn and rel_path.endswith(".blood"):
                    fn_sym = m_fn.group(1)
                    short_fn = fn_sym.split(".")[-1]
                    if short_fn not in {"main", "new", "default", "clone", "drop"}:
                        if count_all_refs(fn_sym, rel_path, lno) == 0:
                            hard_flags.append(
                                f"[DEAD-DEF] {rel_path}:{lno}: `{fn_sym}` has 0 callers anywhere (dead mutator / unused helper)"
                            )
            else:
                for label, pat in TAUTOLOGY_PATTERNS:
                    if pat.search(code):
                        hard_flags.append(f"[TAUTOLOGY:{label}] {rel_path}:{lno}: {code.strip()}")
                if pkg in SOCKET_PACKAGES:
                    m_td = TEMPDIR_PREFIX_RE.search(code)
                    if m_td and len(m_td.group(1)) > 8:
                        hard_flags.append(
                            f"[SOCKET-TEMPDIR] {rel_path}:{lno}: TempDir prefix `{m_td.group(1)}` > 8 chars (AF_UNIX 108B risk)"
                        )

        # 3. Test-block #ID checks for touched parity test files
        if is_test and "upstream_" in os.path.basename(rel_path):
            added_line_set = {lno for lno, _ in lines}
            seen_in_file: set[int] = set()
            for start_line, title, ids, asserts, body in parse_test_blocks(rel_path, end_rev):
                if start_line not in added_line_set:
                    continue
                if RANGE_ID_RE.search(title):
                    hard_flags.append(f"[ID-RANGE] {rel_path}:{start_line}: range notation in test title: `{title}`")
                if len(ids) >= 4 and asserts < len(ids):
                    hard_flags.append(
                        f"[UNDER-ASSERTED] {rel_path}:{start_line}: {len(ids)} #IDs in title but only {asserts} asserts"
                    )
                for cid in ids:
                    if cid in seen_in_file:
                        hard_flags.append(f"[DUP-ID-FILE] {rel_path}:{start_line}: duplicate #{cid} in same file")
                    seen_in_file.add(cid)
                    all_claimed_ids.setdefault(cid, []).append(f"{rel_path}:{start_line}")
                    promise_all_check_ids.append((cid, f"{rel_path}:{start_line}", body))

    # 4. Cross-check Promise.all upstream tests vs Blood concurrency primitives
    if promise_all_check_ids and db_path.exists():
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        cur = con.cursor()
        uniq_ids = sorted({cid for cid, _, _ in promise_all_check_ids})
        q = f"SELECT id, file_path, line_no FROM cases WHERE id IN ({','.join(map(str, uniq_ids))})"
        locs = {r[0]: (r[1], r[2]) for r in cur.execute(q).fetchall()}
        for cid, test_loc, body in promise_all_check_ids:
            up = locs.get(cid)
            if not up:
                continue
            snip = extract_upstream_case_snippet(up[0], up[1] or 1)
            if re.search(r"Promise\.all(?:Settled)?\s*\(", snip):
                if not re.search(r"\b(?:fork|scope|spawn|std\.sync|Mutex|Shared|thread)\b", body):
                    warn_flags.append(
                        f"[SEQ-PROMISE-ALL] {test_loc}: #{cid} ({up[0]}:{up[1]}) uses Promise.all upstream, "
                        f"but Blood test lacks fork/scope/Mutex/spawn"
                    )

    # 5. Cross-file duplicate #IDs within the same diff
    for cid, locs in sorted(all_claimed_ids.items()):
        if len(locs) > 1:
            warn_flags.append(f"[DUP-ID-DIFF] #{cid} appears in multiple added tests: {', '.join(locs)}")

    if quiet_if_clean and not hard_flags:
        return 0

    label = "staged" if staged else diff_range
    print(f"=== Marrow Wave Diff Pre-Flight ({label}) ===")
    print(f"Claimed unique #IDs in added tests: {len(all_claimed_ids)}")
    print(f"Hard red flags: {len(hard_flags)} | Advisories/warnings: {len(warn_flags)}")
    if hard_flags:
        print("\n--- HARD RED FLAGS (MUST FIX BEFORE COMMIT) ---")
        for f in hard_flags:
            print("  " + f)
    if warn_flags and not quiet_if_clean:
        print("\n--- ADVISORIES (INSPECT IN DELTA AUDIT) ---")
        for w in warn_flags[:60]:
            print("  " + w)
        if len(warn_flags) > 60:
            print(f"  ... ({len(warn_flags) - 60} more advisories)")
    if strict and hard_flags:
        return 1
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Marrow parity wave diff & checklist pre-flight auditor")
    ap.add_argument("diff_range", nargs="?", help="Git diff range, e.g. origin/main..HEAD")
    ap.add_argument("--preflight-checklist", type=Path, help="Pre-classify a wave checklist before building")
    ap.add_argument("--db", type=Path, default=DEFAULT_DB, help="Path to upstream-parity-cases.sqlite")
    ap.add_argument("--strict", action="store_true", help="Exit 1 on hard red flags")
    ap.add_argument("--staged", action="store_true", help="Audit staged index changes (for git pre-commit)")
    ap.add_argument("--quiet-if-clean", action="store_true", help="Print nothing unless hard red flags exist")
    ap.add_argument("--require-wired", action="store_true", help="Promote [UNWIRED-SYM] to a hard red flag")
    args = ap.parse_args()

    if args.preflight_checklist:
        return preflight_checklist(args.preflight_checklist, args.db)
    if args.staged:
        return audit_diff(
            "HEAD", args.db, args.strict, staged=True, quiet_if_clean=args.quiet_if_clean, require_wired=args.require_wired
        )
    if not args.diff_range:
        ap.error("provide either <diff_range>, --staged, or --preflight-checklist <path>")
    return audit_diff(
        args.diff_range, args.db, args.strict, staged=False, quiet_if_clean=args.quiet_if_clean, require_wired=args.require_wired
    )


if __name__ == "__main__":
    raise SystemExit(main())
