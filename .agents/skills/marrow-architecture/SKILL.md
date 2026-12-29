---
name: marrow-architecture
description: Package boundaries, Blood 0.0.26 invariants, and upstream parity seams for the Marrow monorepo. Read before editing cross-package architecture or adding a new package.
---

# Marrow Architecture & Invariants

## Package Boundaries

Keep reusable logic in library packages so `mito`, `cyto`, `ribod`, and `ribo` share one implementation:

- `pkg/marrow_sys` (`marrow.sys`) & `pkg/marrow_update` (`marrow.update`): Shared OpenSSL TLS/HTTP/SSE transport, Linux OS primitives, SemVer manifest self-updater (`latest-linux.json`, SHA-256 atomic AppImage/tarball swap).
- `pkg/mito_ai` (`marrow.mito_ai`): LLM SSE codecs, `settings.json`, `auth.json`, OAuth PKCE/device-code flows, model registry/catalog.
- `pkg/mito_tools` (`marrow.mito_tools`): Built-in coding tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) with `.gitignore` and vision image support.
- `pkg/mito_core` (`marrow.mito_core`): `SessionEngine` (enforces tool allowlists), JSONL v3 session store (branching/tree/fork/export), project trust store, resource discovery.
- `pkg/mito_extensions` (`marrow.mito_extensions`), `pkg/mito_codemode` (`marrow.mito_codemode`), `pkg/mito_mcp` (`marrow.mito_mcp`): Bun JSON-RPC extension-host sidecar (real TS/JS Pi extensions), QuickJS-NG Code Mode, Pi package manager, stdio/HTTP MCP client & `mcp.json` store.
- `pkg/mito_drivers` (`marrow.mito_drivers`), `pkg/mito_threads` (`marrow.mito_threads`), `pkg/mito_tui` (`marrow.mito_tui`): External agent drivers, thread/worktree/handoff engine, terminal UI renderer, themes, `keybindings.json`, modal overlays, Kitty/iTerm2 images.
- `pkg/mito` (`marrow.mito`): Thin CLI/TUI/RPC entry point (`mito`) wiring `mito_*` and `cyto_*`.
- `pkg/cyto_sqlite` (`marrow.cyto_sqlite`), `pkg/cyto_core` (`marrow.cyto_core`), `pkg/cyto_store` (`marrow.cyto_store`), `pkg/cyto_runtime` (`marrow.cyto_runtime`): Deterministic crash-safe durable workflow runtime and SQLite WAL store.
- `pkg/ribo_core` (`marrow.ribo_core`): 100% pure, zero-FFI, zero-OS-capability domain state machines (host-bridge v1, Window/Background/BridgeOutbox/Downloads/SafeAreas).
- `pkg/ribo_ipc` (`marrow.ribo_ipc`), `pkg/ribo_chord` (`marrow.ribo_chord`), `pkg/ribo_auth` (`marrow.ribo_auth`), `pkg/ribo_things` (`marrow.ribo_things`), `pkg/ribo_plugins` (`marrow.ribo_plugins`), `pkg/ribo_radius` (`marrow.ribo_radius`), `pkg/ribo_widgets` (`marrow.ribo_widgets`), `pkg/ribod` (`marrow.ribod`): Wire v6 binary protocol over `chord.sock`, `ribod` daemon, web SPA, dynamic sandboxed widgets.
- `pkg/ribo_client` (`marrow.ribo_client`), `pkg/ribo_desktop` (`marrow.ribo_desktop`), `pkg/ribo_host` (`marrow.ribo_host`), `pkg/ribo` (`marrow.ribo`): Wayland 1.50 + direct Vulkan 1.4 (zero `wgpu`) + WPE WebKit 2.54 DMA-BUF host + native `ribo` desktop app.

## Hard Constraints

- **No Anthropic/Claude drivers or OAuth** (project policy).
- **Bun, not Node** for any JS/TS sidecar runtime.
- **No silent stubs**: CLI/RPC/UI actions must execute real behavior or return a truthful typed error.
- **Upstream Pi compatibility**: Preserve `~/.pi/agent`, `PI_CODING_AGENT_DIR`, `PI_OFFLINE`, `PI_BUN_BIN`, `fixtures/host-bridge/`, `/_pi-roam/...`, `chord.sock`, `server.sock`, and `piHost` WPE bridge compatibility.
- **Encode recurring bugs in code**: Whenever an audit finds a repeatable defect class, add a mechanical check to `scripts/check-guardrails.py` or a permanent test in `scripts/verify-parity.sh` / `*_tests.blood`.
