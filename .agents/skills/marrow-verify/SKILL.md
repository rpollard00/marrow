---
name: marrow-verify
description: Local CI, Arch GPU container execution, and live Wayland/PTY video verification for mito, ribo, and ribod. Read before running GPU tests, parity replays, or recording verification videos.
---

# Marrow Verification Workflow

## Fast Local CI

- Changed packages + dependents: `./scripts/ci.sh`
- Full 29-package sweep: `./scripts/ci.sh --all`
- Full sweep + live binary parity suite: `./scripts/ci.sh --all --parity`
- Installer & release smoke suite: `bash scripts/test-install-and-update.sh`
- Release dry-run: `bash scripts/release.sh --dry-run`
- Mechanical guardrails alone (<100ms): `python3 scripts/check-guardrails.py --strict`

## Environment Notes

- On CachyOS/Arch hosts with `wpe-webkit-2.0`, `wayland-client`, `vulkan`, and `sqlite3`, `./scripts/ci.sh` runs natively.
- On Ubuntu headless servers without Arch libs, `./scripts/ci.sh` automatically dispatches into `./scripts/dev-shell.sh` with persistent K2 cache (`~/.cache/blood/marrow-ci.k2`).
- Docker image selection supports `MARROW_IMAGE` (falling back to `BLOODPIE_IMAGE` and `bloodpie-arch-dev:latest`).
- Unprivileged Docker blocks `bwrap` user namespaces; set `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` inside container runs and wrap GPU/desktop tests in `dbus-run-session --`.
- Run tests under `umask 002` (desktop default) so permission/0600 bugs are caught.

## Isolation Rules

- **Never** mutate `~/.pi/agent` or user credentials in any test, script, or capture. Always create a fresh `mktemp -d` for `HOME`, `PI_CODING_AGENT_DIR`, and `XDG_RUNTIME_DIR`.

## Live Video Captures

- **Desktop (`ribo`):** Use `MARROW_IMAGE=bloodpie-demo:latest ./scripts/dev-shell.sh` with `cage` + `wf-recorder` + `wtype` + a single persistent `vptr script` FIFO process (keeps `wl_pointer` focus continuous) and encode H.264 `yuv420p` `.mp4` for inline review.
- **Terminal (`mito`):** Drive a real PTY (`tmux` + `xterm` on `Xvfb`), render frames, and encode H.264 `.mp4`.
- Always inspect rendered frames/videos directly before claiming visual correctness.
