# Ribo Desktop Workspace, Ribod Daemon & Live Widgets

**Ribo** (`ribo`) is the native Linux desktop workspace of the Marrow stack (Wayland + Vulkan 1.4 + WPE WebKit 2.54), backed by the **Ribod** (`ribod`) local daemon.

## Architecture

- **Ribod (`ribod`):** Runs locally per workspace (`chord.sock` Wire v6 binary IPC, `server.sock` JSON control socket, HTTP/WebSocket `/chord`, Cyto SQLite WAL persistence, T3-style local & remote threads, and Radius relay).
- **Ribo (`ribo`):** Connects directly over `chord.sock` for zero-WebKit native Vulkan UI (Home, Projects/Places, Conversations, Threads, Model & Thinking picker, collapsible rail, dynamic widget split, Dark/Light themes, and T3-style top-bar self-updater), plus optional WPE WebKit 2.54 DMA-BUF/SHM rendering.

## Daemon Discovery & CLI

Ribo resolves the daemon binary in order:
1. `MARROW_RIBOD_BIN` environment variable
2. Sibling `ribod` next to the `ribo` binary (e.g., `~/.marrow/current/bin/ribod` or inside `Ribo.AppImage`)
3. `ribod` on `PATH`
4. Legacy fallback: `roamd`, then `pi-roam`

```sh
ribod start --dir ~/.local/share/marrow/default --port 0
ribod status --dir ~/.local/share/marrow/default
ribod stop --dir ~/.local/share/marrow/default
```

## Live Widgets

Ribod supports live sandboxed widgets mounted into Ribo's split pane (collapsed to 0 px whenever no widget is active):
- **Blood native widgets (`pkg/ribo_widgets`):** Compiled into sealed `memfd` framebuffers passed over `chord.sock` via `SCM_RIGHTS` and composited directly by Vulkan with strict host clipping.
- **Web/HTML widgets:** Served over Ribod's local endpoint and rendered via WPE when using web views.

## Threads & Multi-Machine Federation

Ribod supports T3-style hierarchical threads (`thread.launch`, `thread.delegate`, `thread.send`, `thread.read`, `thread.handoff`, `thread.cancel`) across linked peer `ribod` environments and external drivers (`native`, `codex`, `agy`).
