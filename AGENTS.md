# Marrow

Blood 0.0.26 native Linux monorepo: `mito` (1:1 Pi 1.12.0 CLI/TUI/RPC), `cyto` (crash-safe SQLite WAL durable runtime), `ribo` (Wayland + Vulkan 1.4 + WPE WebKit 2.54 desktop app), and `ribod` (Pi Roam daemon + Wire v6 `chord.sock` + threads).

## Fast local CI gate

Run `./scripts/ci.sh` before every push (installed as `.git/hooks/pre-push` via `./scripts/install-hooks.sh`):
- Runs strict guardrails ([scripts/check-guardrails.py](scripts/check-guardrails.py)) + incremental Blood K2 `check` / zero-warning `lint` / `test` across changed packages and reverse dependents.
- Full 29-package sweep: `./scripts/ci.sh --all --parity`.
- Rules that can be checked mechanically live in `scripts/check-guardrails.py` and `blood lint`, not in prose.

## Repo-local skills (read on demand)

- [.agents/skills/marrow-architecture/SKILL.md](.agents/skills/marrow-architecture/SKILL.md) — 29-package boundaries, capability rules, Option B Vulkan/WPE seams, and upstream parity contracts.
- [.agents/skills/marrow-verify/SKILL.md](.agents/skills/marrow-verify/SKILL.md) — Arch GPU container loop, live `.mp4` Wayland/PTY verification, and parity checks.
