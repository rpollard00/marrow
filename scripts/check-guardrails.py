#!/usr/bin/env python3
"""Minimal pre-test safety checks for Marrow CI.

All behavioral, shared-seam, and architecture invariants live natively in Blood
tests (see `.agents/skills/marrow-testing/SKILL.md` and
`pkg/marrow_sys/arch_guardrails_tests.blood`).

This script guards against:
  - tests or scripts referencing the developer's live agent config directory
    *before* `blood test` runs.
  - leaked upstream branding or Radius plugin facets in shipped artifacts
    (delegated to `scripts/check-shipped-branding.py`).
"""
from __future__ import annotations

import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def check_no_user_agent_dir_mutation(errors: list[str]) -> None:
    for folder in (ROOT / "pkg", ROOT / "scripts"):
        if not folder.exists():
            continue
        for p in sorted(folder.rglob("*")):
            if not p.is_file() or p.name == "check-guardrails.py":
                continue
            if p.suffix not in (".blood", ".sh", ".py"):
                continue
            if p.parent.name != "scripts" and not p.name.endswith("_tests.blood"):
                continue
            txt = p.read_text(encoding="utf-8", errors="replace")
            if "/home/reese/.pi/agent" in txt:
                errors.append(
                    f"{p.relative_to(ROOT)}: tests/scripts must never reference /home/reese/.pi/agent (use isolated temp dir)"
                )


def check_shipped_branding(errors: list[str]) -> None:
    script = ROOT / "scripts" / "check-shipped-branding.py"
    if not script.is_file():
        errors.append("scripts/check-shipped-branding.py is missing")
        return
    proc = subprocess.run(
        [sys.executable, str(script)],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()
        errors.append(f"shipped-artifact branding check failed:\n{detail}")


def main() -> int:
    strict = "--strict" in sys.argv[1:]
    errors: list[str] = []
    check_no_user_agent_dir_mutation(errors)
    check_shipped_branding(errors)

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
