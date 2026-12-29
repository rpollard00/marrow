# Marrow Stack Overview

Marrow is a native Linux AI coding stack written in Blood 0.0.26:

| Component | Binary / Packages | Role |
|---|---|---|
| **Mito** | `mito` (`pkg/mito*`) | Terminal coding agent harness (CLI, TUI, NDJSON, RPC, OAuth, Bun extension sidecar, MCP, QuickJS-NG codemode, T3-style threads) |
| **Cyto** | `pkg/cyto_*` | Crash-safe SQLite WAL durable execution runtime (`--durable`) |
| **Ribo** | `ribo` (`pkg/ribo*`) | Native Wayland + Vulkan 1.4 + WPE WebKit 2.54 desktop workspace with live widgets and in-app self-updates |
| **Ribod** | `ribod` (`pkg/ribod`) | Local Wire v6 daemon (`chord.sock`, `server.sock`, HTTP/WS `/chord`, federation, Radius relay, widget host) |
| **Updater** | `pkg/marrow_update` | SemVer 2.0.0 manifest checker, SHA-256 verifier, atomic AppImage & versioned `~/.marrow/versions/<ver>` swapper + rollback |

## Compatibility

Mito maintains 1:1 behavioral compatibility with Pi 1.12.0 resources so existing setups work seamlessly:
- Config & credentials: `~/.pi/agent/{settings.json,models.json,auth.json,keybindings.json,mcp.json}` (or `$PI_CODING_AGENT_DIR`)
- Extensions: Bun TypeScript/JavaScript extension sidecar (`-e <file>` or `~/.pi/agent/extensions/`)
- Skills, themes, prompts, and JSONL v3 sessions
- Project context files (`AGENTS.md` / `CLAUDE.md`) and per-project trust (`trust.json`)

## Upgrading & Rollback

```sh
mito upgrade --check             # check stable channel
mito upgrade --channel nightly   # track rolling nightly builds
mito upgrade                     # verify SHA-256 and atomically upgrade
mito upgrade --list              # show installed versions under ~/.marrow/versions/
mito upgrade --rollback 0.1.1    # atomically switch ~/.marrow/current back
```

In **Ribo**, update checks run automatically off the render thread; click **Update · vX.Y.Z** → **Restart to update** in the top toolbar.
