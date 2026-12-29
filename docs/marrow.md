# Marrow Stack Overview

Marrow is a native Linux AI coding stack written in Blood 0.0.26. It pairs a terminal coding agent (`mito`), a crash-safe SQLite WAL durable runtime (`cyto`), a native Wayland + Vulkan 1.4 + WPE WebKit 2.54 desktop workspace (`ribo`), and a local Wire v6 daemon (`ribod`).

## Components & Packages

| Component | Binary / Packages | Role |
|---|---|---|
| **Mito** | `mito` (`pkg/mito`, `pkg/mito_core`, `pkg/mito_ai`, `pkg/mito_tools`, `pkg/mito_tui`, `pkg/mito_extensions`, `pkg/mito_mcp`, `pkg/mito_codemode`, `pkg/mito_drivers`, `pkg/mito_threads`) | Terminal coding agent harness: interactive TUI, single-shot `-p`, NDJSON `--mode json`, JSONL `--mode rpc`, OAuth 2.0, Bun TypeScript/JS extension sidecar, MCP hub, embedded QuickJS-NG codemode, and T3-style threads |
| **Cyto** | `pkg/cyto_core`, `pkg/cyto_store`, `pkg/cyto_runtime`, `pkg/cyto_sqlite` | Crash-safe SQLite WAL durable execution runtime (`mito --durable <sqlite>` and `ribod` `server/store.sqlite`) |
| **Ribo** | `ribo` (`pkg/ribo`, `pkg/ribo_host`, `pkg/ribo_core`, `pkg/ribo_client`, `pkg/ribo_widgets`, `pkg/ribo_ipc`) | Native Wayland + Vulkan 1.4 desktop workspace with lazy WPE WebKit 2.54 rendering, live sandboxed widgets, and toolbar self-updates |
| **Ribod** | `ribod` (`pkg/ribod`, `pkg/ribo_chord`, `pkg/ribo_things`, `pkg/ribo_auth`, `pkg/ribo_plugins`, `pkg/ribo_radius`) | Local Wire v6 daemon: `chord.sock` binary IPC (`SCM_RIGHTS`), `server.sock` JSON control socket, HTTP/WS `/chord`, federation, Radius relay, and widget build host |
| **Updater** | `pkg/marrow_update` | SemVer 2.0.0 release manifest checker (`latest-linux.json`), SHA-256 verifier, atomic versioned tarball & AppImage swapper, and rollback |

## Architecture

- **Mito** runs standalone against any configured LLM provider (or external `codex` / `agy` drivers), persisting JSONL v3 sessions in `~/.pi/agent/sessions/` or durable WAL state when `--durable <path>` is enabled.
- **Ribod** owns per-workspace durable state in `<data_dir>/server/store.sqlite` (Cyto WAL + Chord documents + FTS5 things + auth records) and serves local and remote clients over `chord.sock` (`AF_UNIX` `0600` + `SO_PEERCRED`), `server.sock`, and loopback HTTP/WebSocket `/chord`.
- **Ribo** connects directly to `ribod` over `chord.sock` for zero-WebKit native Vulkan rendering, mounting sealed `memfd` Blood widgets via `SCM_RIGHTS` and lazily spawning WPE WebKit 2.54 only when web content is requested.

## Pi 1.12.0 Compatibility

Mito maintains 1:1 resource and protocol compatibility with Pi 1.12.0 while identifying as Mito (Marrow stack):

- **Agent directory:** `~/.pi/agent/` (overridden by `$PI_CODING_AGENT_DIR` or `--agent-dir <dir>`).
- **Config files:** `settings.json`, `models.json`, `auth.json`, `keybindings.json`, `mcp.json`, `trust.json`.
- **Resources:** Bun TypeScript/JS extensions (`extensions/`), `SKILL.md` skills (`skills/`), prompt templates (`prompts/*.md`), custom JSON themes (`themes/*.json`), and `AGENTS.md` / `CLAUDE.md` project context files.
- **Sessions & Protocols:** JSONL v3 session trees, `--mode json` NDJSON events, and all 33 `--mode rpc` commands.

## Self-Updates & Rollback

Marrow supports atomic, SHA-256-verified self-updates for both versioned tarball installs (`~/.marrow/versions/<ver>` + `~/.marrow/current` symlink) and `Ribo.AppImage`:

```sh
mito upgrade --check             # check stable channel without installing
mito upgrade --channel nightly   # check or upgrade on the rolling nightly channel
mito upgrade                     # download, verify SHA-256, and atomically swap
mito upgrade --list              # list installed versions under ~/.marrow/versions/
mito upgrade --rollback 0.1.1    # atomically point ~/.marrow/current back to v0.1.1
mito upgrade --url <URL>         # override manifest URL (or set MARROW_UPDATE_URL)
```

In the Mito TUI, run `/upgrade`, `/upgrade check`, `/upgrade list`, or `/upgrade rollback <ver>`. In **Ribo**, update checks run off the render thread; click **Update · vX.Y.Z** and **Restart to update** in the toolbar. Set `MARROW_OFFLINE=1` or `PI_OFFLINE=1` to disable network update checks.

## Documentation Map & Runtime Discovery

Marrow resolves its documentation directory automatically at runtime in this order (looking for `marrow.md`):

1. `$MARROW_DOCS_DIR`
2. `<exe_dir>/../share/marrow/docs` (resolved from `/proc/self/exe` — covers both `~/.marrow/versions/<ver>/bin/*` and `Ribo.AppImage`)
3. `$MARROW_APPDIR/usr/share/marrow/docs`
4. `$HOME/.marrow/current/share/marrow/docs`
5. `<cwd>/docs` (inside a Marrow repository checkout)

Topic guides:

- `mito.md` — CLI flags, execution modes, slash commands, and all 33 RPC commands
- `extensions.md` — Bun TypeScript/JS extension API, lifecycle hooks, and trust rules
- `themes.md` — Custom JSON themes (`themes/*.json`), `vars`, and color tokens
- `keybindings.md` — `keybindings.json` schema and all remappable actions
- `skills.md` — `SKILL.md` skills, `prompts/*.md` templates, and `AGENTS.md` context files
- `models.md` — `models.json`, `settings.json`, `auth.json`, OAuth, thinking levels, and env vars
- `mcp.md` — `mcp.json`, `/trust`, exposure modes, and `mito mcp`
- `codemode.md` — Embedded QuickJS-NG sandbox, BM25 `api()`, and deterministic replay journal
- `ribo.md` — Ribo desktop workspace, Ribod Wire v6 daemon, threads, and live widgets
