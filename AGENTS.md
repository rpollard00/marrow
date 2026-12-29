# bloodpie

Blood 0.0.26 native Linux monorepo: `bloodpie` (Wayland + Vulkan 1.4 + WPE WebKit 2.54 desktop app), `pi-blood` (1:1 Pi 1.12.0 CLI/TUI/RPC), `roamd` (Pi Roam daemon + Wire v6 `chord.sock` + T3 threads), and `durable` runtime.

## Fast local CI gate

Run `./scripts/ci.sh` before every push (installed as `.git/hooks/pre-push` via `./scripts/install-hooks.sh`):
- Runs mechanical guardrails ([scripts/check-guardrails.py](scripts/check-guardrails.py)) + incremental Blood K2 `check` / zero-warning `lint` / `test` across changed packages and their reverse dependents.
- Full sweep: `./scripts/ci.sh --all --parity`.
- Rules that can be checked mechanically live in `scripts/check-guardrails.py` and `blood lint`, not in prose.

## Repo-local skills (read on demand)

- [.agents/skills/bloodpie-architecture/SKILL.md](.agents/skills/bloodpie-architecture/SKILL.md) — Monorepo package boundaries, capability rules, Option B Vulkan/WPE seams, and upstream parity contracts.
- [.agents/skills/bloodpie-verify/SKILL.md](.agents/skills/bloodpie-verify/SKILL.md) — Arch GPU container loop, live `.mp4` Wayland/PTY verification, and adversarial parity checks.
