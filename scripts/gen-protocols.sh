#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/pkg/ribo_host/protocols"
mkdir -p "$OUT"

PROTO_DIR="${WAYLAND_PROTOCOLS_DIR:-/usr/share/wayland-protocols}"

PROTOS=(
    "stable/xdg-shell/xdg-shell.xml:xdg-shell"
    "unstable/xdg-decoration/xdg-decoration-unstable-v1.xml:xdg-decoration-unstable-v1"
    "staging/fractional-scale/fractional-scale-v1.xml:fractional-scale-v1"
    "stable/viewporter/viewporter.xml:viewporter"
    "staging/cursor-shape/cursor-shape-v1.xml:cursor-shape-v1"
    "unstable/text-input/text-input-unstable-v3.xml:text-input-unstable-v3"
    "staging/xdg-activation/xdg-activation-v1.xml:xdg-activation-v1"
    "staging/xdg-toplevel-icon/xdg-toplevel-icon-v1.xml:xdg-toplevel-icon-v1"
    "unstable/primary-selection/primary-selection-unstable-v1.xml:primary-selection-unstable-v1"
    "stable/linux-dmabuf/linux-dmabuf-v1.xml:linux-dmabuf-v1"
)

for entry in "${PROTOS[@]}"; do
    xml="$PROTO_DIR/${entry%%:*}"
    name="${entry##*:}"
    if [ ! -f "$xml" ]; then
        echo "missing protocol XML: $xml" >&2
        exit 1
    fi
    wayland-scanner client-header "$xml" "$OUT/${name}-client-protocol.h"
    wayland-scanner private-code "$xml" "$OUT/${name}-protocol.c"
done

echo "Generated ${#PROTOS[@]} Wayland 1.50 protocols in $OUT"
