#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/pkg/ribo_host/shaders"
OUT="$SRC/spv"
mkdir -p "$OUT"

if ! command -v glslc >/dev/null 2>&1; then
    echo "error: glslc not found (run inside ./scripts/dev-shell.sh)" >&2
    exit 1
fi

COMMON_FLAGS=(--target-env=vulkan1.3 -I "$SRC" -O)

compile() {
    local stage="$1"
    local src="$2"
    local dst="$3"
    glslc "${COMMON_FLAGS[@]}" -fshader-stage="$stage" "$SRC/$src" -o "$OUT/$dst"
}

compile vertex   quad.vert     quad.vert.spv
compile fragment quad.frag     quad.frag.spv
compile fragment vibrancy.frag vibrancy.frag.spv
compile vertex   glyph.vert    glyph.vert.spv
compile fragment glyph.frag    glyph.frag.spv
compile vertex   tri.vert      tri.vert.spv
compile fragment tri.frag      tri.frag.spv
compile vertex   stroke.vert   stroke.vert.spv
compile fragment stroke.frag   stroke.frag.spv
compile vertex   image.vert    image.vert.spv
compile fragment image.frag    image.frag.spv

echo "Compiled 11 SPIR-V modules into $OUT"
ls -lh "$OUT"/*.spv
