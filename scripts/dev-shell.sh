#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${BLOODPIE_IMAGE:-bloodpie-arch-dev:latest}"

DOCKER_ARGS=(
    --rm
    -i
    -v "$ROOT:/workspace"
    -v "$HOME/.blood:/home/dev/.blood:ro"
    -v "$HOME/.cache/blood:/home/dev/.cache/blood"
    -w /workspace
    -e "BLOOD_CC=clang"
    -e "XDG_RUNTIME_DIR=/tmp/xdg-runtime"
    # Unprivileged Docker blocks bwrap user namespaces needed by WPE's sandbox.
    -e "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=${WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS:-1}"
)

if [ -t 0 ] && [ -t 1 ]; then
    DOCKER_ARGS+=(-t)
fi

if [ -d /dev/dri ]; then
    DOCKER_ARGS+=(--device /dev/dri:/dev/dri)
    VIDEO_GID="$(stat -c '%g' /dev/dri/card0 2>/dev/null || echo 44)"
    RENDER_GID="$(stat -c '%g' /dev/dri/renderD128 2>/dev/null || echo 991)"
    DOCKER_ARGS+=(--group-add "$VIDEO_GID" --group-add "$RENDER_GID")
fi

# Allow mounting scratch reference dir when set
if [ -n "${BLOODPIE_SCRATCH:-}" ] && [ -d "$BLOODPIE_SCRATCH" ]; then
    DOCKER_ARGS+=(-v "$BLOODPIE_SCRATCH:/scratch:ro")
fi

if [ "$#" -eq 0 ]; then
    exec docker run "${DOCKER_ARGS[@]}" "$IMAGE" bash
else
    exec docker run "${DOCKER_ARGS[@]}" "$IMAGE" bash -lc "$*"
fi
