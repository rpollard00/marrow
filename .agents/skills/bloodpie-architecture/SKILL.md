---
name: bloodpie-architecture
description: Package boundaries, Blood 0.0.26 invariants, and upstream parity seams for the bloodpie monorepo. Read before editing cross-package architecture or adding a new package.
---

# bloodpie Architecture & Invariants

## Package Boundaries

Keep reusable logic in library packages so `pi-blood`, `roamd`, `durable`, and `bloodpie` share one implementation:

- `pkg/core`: 100% pure, zero-FFI, zero-OS-capability domain state machines (Window/Background/BridgeOutbox/Downloads/SafeAreas).
- `pkg/pi_ai`: LLM SSE codecs, `settings.json`, `auth.json`, OAuth PKCE/device-code flows, model registry/catalog.
- `pkg/pi_tools`: Built-in coding tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) with `.gitignore` and vision image support.
- `pkg/pi_core`: `SessionEngine` (enforces tool allowlists), JSONL v3 session store (branching/tree/fork/export), project trust store, resource discovery.
- `pkg/pi_extensions`: Bun JSON-RPC extension-host sidecar (real TS/JS Pi extensions), Pi package manager, `mcp.json` store.
- `pkg/pi_tui`: Terminal UI renderer, themes (`dark`/`light`/custom JSON), `keybindings.json`, modal overlays, Kitty/iTerm2 image primitives.
- `pkg/pi_cli`: Thin CLI/TUI/RPC entry point wiring `pi_ai`, `pi_core`, `pi_tools`, `pi_extensions`, `pi_tui`, `pi_drivers`, `pi_threads`, `durable_*`.
- `pkg/durable_*` & `pkg/sqlite_wal`: Deterministic crash-safe workflow runtime and SQLite WAL store.
- `pkg/chord_ipc` & `pkg/roam_*`: Wire v6 binary protocol over `chord.sock`, `roamd` daemon, web SPA, dynamic widgets.
- `pkg/host`, `pkg/desktop`, `pkg/pi`, `pkg/app`: Wayland 1.50 + direct Vulkan 1.4 (zero `wgpu`) + WPE WebKit 2.54 DMA-BUF host + native Pi Roam UI.

## Hard Constraints

- **No Anthropic/Claude drivers or OAuth** (project policy).
- **Bun, not Node** for any JS/TS sidecar runtime.
- **No silent stubs**: CLI/RPC/UI actions must execute real behavior or return a truthful typed error.
- **Encode recurring bugs in code**: Whenever an audit finds a repeatable defect class, add a mechanical check to `scripts/check-guardrails.py` or a permanent test in `scripts/verify-parity.sh` / `*_tests.blood`.
