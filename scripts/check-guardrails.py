#!/usr/bin/env python3
"""Fast (<100ms) mechanical guardrail checks for the Marrow monorepo.

Encodes recurring failure classes caught by audits and live testing into hard,
runnable CI constraints so agents cannot reintroduce them.
"""
from __future__ import annotations

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def read_text(path: pathlib.Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def check_pure_core(errors: list[str]) -> None:
    core_dir = ROOT / "pkg" / "ribo_core"
    forbidden = [
        (re.compile(r"\bextern\s+\"C\""), "FFI extern \"C\" forbidden in pure pkg/ribo_core"),
        (re.compile(r"\bstd\.sys\.(Fs|Process|Net|Env)\b"), "OS side-effect capability forbidden in pure pkg/ribo_core"),
    ]
    for p in sorted(core_dir.glob("*.blood")):
        if p.name.endswith("_tests.blood"):
            continue
        txt = read_text(p)
        for rx, msg in forbidden:
            if rx.search(txt):
                errors.append(f"{p.relative_to(ROOT)}: {msg}")


def check_host_text_scale(errors: list[str]) -> None:
    text_host = ROOT / "pkg" / "ribo_host" / "text_host.c"
    if not text_host.exists():
        return
    txt = read_text(text_host)
    if re.search(r"size_milli\s*/\s*16\.0f?", txt):
        errors.append(
            "pkg/ribo_host/text_host.c: size_milli must be decoded as 1/64 pt (/ 64.0f), never / 16.0f (causes 4x giant text)"
        )
    if "64.0f" not in txt:
        errors.append("pkg/ribo_host/text_host.c: missing expected 1/64 pt (64.0f) size_milli decoding")


def check_no_internal_ui_jargon(errors: list[str]) -> None:
    app_dir = ROOT / "pkg" / "ribo"
    banned = [
        ("Native Chord", "internal architecture jargon must not appear in user-facing UI"),
        ("Widget dock ready", "empty widget dock must collapse instead of showing placeholder text"),
        ("✓", "use vector canvas checkmark instead of Unicode U+2713 (missing glyph tofu in Noto Sans)"),
    ]
    for p in sorted(app_dir.glob("*.blood")):
        if p.name.endswith("_tests.blood"):
            continue
        for lineno, line in enumerate(read_text(p).splitlines(), 1):
            stripped = line.lstrip()
            if stripped.startswith("//"):
                continue
            for needle, reason in banned:
                if f'"{needle}' in line or f"{needle} " in line and '"' in line:
                    errors.append(f"{p.relative_to(ROOT)}:{lineno}: banned UI string '{needle}' ({reason})")


def check_no_user_agent_dir_mutation(errors: list[str]) -> None:
    for folder in (ROOT / "pkg", ROOT / "scripts"):
        if not folder.exists():
            continue
        for p in sorted(folder.rglob("*")):
            if not p.is_file():
                continue
            if p.name == "check-guardrails.py":
                continue
            if p.suffix not in (".blood", ".sh", ".py"):
                continue
            if p.parent.name != "scripts" and not p.name.endswith("_tests.blood"):
                continue
            txt = read_text(p)
            if "/home/reese/.pi/agent" in txt:
                errors.append(
                    f"{p.relative_to(ROOT)}: tests/scripts must never reference /home/reese/.pi/agent (use isolated temp dir)"
                )


def check_no_wgpu_dependency(errors: list[str]) -> None:
    for pkg_manifest in sorted((ROOT / "pkg").glob("*/package.blood")):
        txt = read_text(pkg_manifest)
        if re.search(r"\bwgpu\b", txt):
            errors.append(f"{pkg_manifest.relative_to(ROOT)}: wgpu dependency forbidden (Option B uses direct Vulkan 1.4)")


def check_no_anthropic_driver(errors: list[str]) -> None:
    drivers_dir = ROOT / "pkg" / "mito_drivers"
    if not drivers_dir.exists():
        return
    for p in sorted(drivers_dir.glob("*.blood")):
        if "claude" in p.name.lower() or "anthropic" in p.name.lower():
            errors.append(f"{p.relative_to(ROOT)}: Anthropic/Claude driver files are excluded by project policy")


def check_strict_no_stubs(errors: list[str]) -> None:
    """Strict checks for CLI/extension stubs (enforced with --strict)."""
    subcmd = ROOT / "pkg" / "mito" / "subcommands.blood"
    if subcmd.exists():
        txt = read_text(subcmd)
        stub_patterns = [
            ("Package installation requires online npm/git registry access", "stubbed pi install"),
            ("All packages are up to date.", "unconditional stubbed pi update"),
            ("Edit $agent_dir/mcp.json to", "stubbed pi mcp add/remove"),
            ("extract_js_string_literal", "static JS source-scanning extension hack instead of Bun sidecar"),
        ]
        for needle, reason in stub_patterns:
            if needle in txt:
                errors.append(f"pkg/mito/subcommands.blood: {reason}")


def check_marrow_system_prompts(errors: list[str]) -> None:
    targets = [
        (ROOT / "pkg" / "mito_core" / "resources.blood", "running inside pi,", "mito system prompt must identify as Mito/Marrow, not pi"),
        (ROOT / "pkg" / "ribod" / "agent_runner.blood", "You are Pi Roam,", "ribod system prompt must identify as Ribo/Marrow, not Pi Roam"),
    ]
    for p, needle, reason in targets:
        if not p.exists():
            continue
        if needle in read_text(p):
            errors.append(f"{p.relative_to(ROOT)}: {reason}")


def main() -> int:
    strict = "--strict" in sys.argv[1:]
    errors: list[str] = []

    check_pure_core(errors)
    check_host_text_scale(errors)
    check_no_internal_ui_jargon(errors)
    check_no_user_agent_dir_mutation(errors)
    check_no_wgpu_dependency(errors)
    check_no_anthropic_driver(errors)
    check_marrow_system_prompts(errors)
    if strict:
        check_strict_no_stubs(errors)

    if errors:
        print("[guardrails] FAIL:", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        return 1

    mode = "strict" if strict else "standard"
    print(f"[guardrails] PASS ({mode}, 0 violations)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
