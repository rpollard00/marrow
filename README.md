<img src="assets/ribo.svg" width="64" height="64" alt="Marrow Ribo icon">

# Marrow

Native Linux AI coding stack written in [Blood](https://github.com/anomalyco/blood) (`0.0.26`), targeting Arch Linux / CachyOS / Wayland desktops with 100% compatibility for upstream [Pi](https://github.com/earendil-works/pi) sessions, `~/.pi/agent` configuration, and Pi Roam protocols.

## Stack Overview

- **`mito` (`pkg/mito`, `pkg/mito_*`):** 1:1 Pi 1.12.0 CLI, interactive TUI, and JSON-RPC coding agent with built-in tools, JSONL v3 branching sessions, Bun extension-host sidecar, QuickJS-NG Code Mode, MCP client, external agent drivers, and multi-thread worktree handoff.
- **`cyto` (`pkg/cyto_*`):** Crash-safe deterministic durable execution engine over SQLite 3 WAL (`STRICT` tables, FTS5, `BEGIN IMMEDIATE` fencing, group-commit coordinator, and wake daemon).
- **`ribo` (`pkg/ribo`, `pkg/ribo_*`):** Native Wayland 1.50 + 6-pipeline Vulkan 1.4 + WPE WebKit 2.54 desktop client (no `wgpu-native`) with HarfBuzz/FreeType text shaping, DMA-BUF zero-copy compositing, `sd-bus` tray, and `xdg-desktop-portal` integration.
- **`ribod` (`pkg/ribod`, `pkg/ribo_chord`, `pkg/ribo_ipc`, `pkg/ribo_*`):** Native Pi Roam daemon serving `chord.sock` Wire v6 binary IPC, `server.sock` control API, zero-cookie Web SPA, Radius relay, and Landlock/seccomp-sandboxed native Blood widgets.
- **`marrow` shared core (`pkg/marrow_sys`, `pkg/marrow_update`):** Audited OpenSSL TLS 1.3 + HTTP/SSE transport, Linux system primitives, and SHA-256 verified self-updater.

## Quick Install (Linux x86_64)

```sh
curl -fsSL https://raw.githubusercontent.com/rpollard00/marrow/main/scripts/install.sh | sh
```

Installs versioned `mito`, `ribo`, and `ribod` binaries under `~/.marrow/` (with atomic `current` symlink rollback), links them into `~/.local/bin`, and installs desktop integration. Pass `--appimage` to install `Ribo.AppImage` + CLI shims instead.

## Build, Test, and Run from Source

Runtime dependencies (Arch / CachyOS):

```sh
sudo pacman -S wpewebkit libsoup3 glib2 wayland libxkbcommon vulkan-icd-loader \
  harfbuzz freetype2 fontconfig libpng libdrm sqlite systemd-libs curl openssl xdg-utils
```

Build dependencies:

```sh
sudo pacman -S clang lld pkgconf wayland-protocols vulkan-headers shaderc
```

Plus the `blood` toolchain (`0.0.26`).

```sh
./scripts/gen-protocols.sh
./scripts/compile-shaders.sh

./scripts/ci.sh --all --parity

blood build --release marrow.mito.main -o build/mito
blood build --release marrow.ribod.main -o build/ribod
blood build --release marrow.ribo.main -o build/ribo
```

## Arch Package

```sh
cd packaging/arch
makepkg -si
```

## Attribution & License

Marrow (`mito`, `cyto`, `ribo`, `ribod`) is an independent native Linux stack modeled on [Pi and Pi Roam](https://github.com/earendil-works/pi) by Earendil Inc. (MIT License), including its `host-bridge` v1 conformance fixtures under `fixtures/host-bridge/`, and built with the Blood language and `pkg/ui` toolkit by Anomaly (MIT License).

Licensed under the MIT License. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for full license text and third-party notices.
