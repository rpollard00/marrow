#!/usr/bin/env python3
"""Minimal pre-test safety check for Marrow CI.

All behavioral, shared-seam, and architecture invariants live natively in Blood
tests (see `.agents/skills/marrow-testing/SKILL.md` and
`pkg/marrow_sys/arch_guardrails_tests.blood`).

This script ONLY guards against tests or scripts referencing the developer's
live `/home/reese/.pi/agent` directory *before* `blood test` runs.
"""
from __future__ import annotations

import pathlib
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


def main() -> int:
    strict = "--strict" in sys.argv[1:]
    errors: list[str] = []
    check_no_user_agent_dir_mutation(errors)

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
