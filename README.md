<img src="assets/icon.svg" width="64" height="64" alt="bloodpie icon">

# bloodpie

A native Linux desktop client for [Pi Roam](https://github.com/earendil-works/pi), written in Blood and targeting Wayland (KDE Plasma / CachyOS / Arch Linux).

## Architecture

- **UI Chrome (`pkg/app`):** Pure Blood `pkg/ui` scene graph rendering a 48 pt CSD-aware floating toolbar, zero-flash cover, Pi Switcher popover, Downloads popover, JS script dialogs, and quit dialog.
- **Core Protocol & State (`pkg/core`):** Pure Blood implementation of Pi Roam `host-bridge` v1, sign-in state machines, downloads list, multi-Pi directory, deep-link routing, and file drag state (passes 175/175 upstream conformance vectors).
- **Pi Daemon & Radius (`pkg/pi`):** `AF_UNIX` `SO_PEERCRED` local `pi-roam` daemon IPC, login environment discovery, and Radius relay view-cookie exchange + 6-hour renewal.
- **Native Linux Host (`pkg/host`):**
  - Wayland 1.26 / `wayland-protocols` 1.50 (`xdg-shell`, `xdg-decoration`, `fractional-scale-v1`, `viewporter`, `cursor-shape-v1`, `text-input-v3`, `xdg-activation-v1`, `xdg-toplevel-icon-v1`, `linux-dmabuf-v1`, `primary-selection-v1`).
  - 6-pipeline Vulkan 1.4 renderer + HarfBuzz / FreeType / Fontconfig text shaping (no `wgpu-native`).
  - WPE WebKit 2.54 zero-copy DMA-BUF compositing with explicit sync fences and SHM fallback.
- **Desktop Integration (`pkg/desktop`):** `sd-bus` StatusNotifierItem + DBusMenu tray, `xdg-desktop-portal` file chooser / URI & file opener / dark-light color-scheme sync, systemd user autostart, and single-instance Unix socket forwarding.

## Dependencies (Arch / CachyOS)

Runtime:

```sh
sudo pacman -S wpewebkit libsoup3 glib2 wayland libxkbcommon vulkan-icd-loader \
  harfbuzz freetype2 fontconfig libpng libdrm systemd-libs curl openssl xdg-utils
```

Build:

```sh
sudo pacman -S clang lld pkgconf wayland-protocols vulkan-headers shaderc
```

Plus the `blood` toolchain (`blood 0.0.25+`).

## Build, Test, and Run

```sh
./scripts/gen-protocols.sh
./scripts/compile-shaders.sh

blood check
blood lint
blood test

blood build --release bloodpie.app.main -o build/bloodpie
./build/bloodpie
```

Useful CLI flags:

- `--dir <path>`: open a specific local `pi-roam` data directory
- `--pi <name>`: open a named local Pi
- `--theme dark|light|system`: override theme detection
- `--dev`: run as the `Pi Roam Dev` variant
- `--force-shm`: force software SHM WPE buffer upload instead of DMA-BUF
- `--stand-in`: serve the built-in `host-bridge` stand-in harness locally

## Arch Package

```sh
cd packaging/arch
makepkg -si
```

## Attribution & License

`bloodpie` is an independent Linux desktop client modeled on [Pi Roam](https://github.com/earendil-works/pi) by Earendil Inc. (MIT License), including its `host-bridge` v1 conformance fixtures under `fixtures/host-bridge/`, and built with the Blood language and `pkg/ui` toolkit by Anomaly (MIT License).

Licensed under the MIT License. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for full license text and third-party notices.
