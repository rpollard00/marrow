#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${MARROW_IMAGE:-${BLOODPIE_IMAGE:-bloodpie-arch-dev:latest}}"
BLOOD_CACHE_HOST="${MARROW_BLOOD_CACHE_DIR:-$HOME/.cache/blood}"
mkdir -p "$BLOOD_CACHE_HOST"
chmod 700 "$BLOOD_CACHE_HOST" 2>/dev/null || true

DOCKER_ARGS=(
    --rm
    -i
    -v "$ROOT:/workspace"
    -v "$HOME/.blood:/home/dev/.blood:ro"
    -v "$BLOOD_CACHE_HOST:/home/dev/.cache/blood"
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

# Mount host bun runtime (read-only) so Bun extension sidecar tests run inside container too.
if [ -d /home/linuxbrew/.linuxbrew ]; then
    DOCKER_ARGS+=(-v "/home/linuxbrew/.linuxbrew:/home/linuxbrew/.linuxbrew:ro")
fi
if [ -d "$HOME/.bun" ]; then
    DOCKER_ARGS+=(-v "$HOME/.bun:/home/dev/.bun:ro")
fi
if command -v bun >/dev/null 2>&1; then
    DOCKER_ARGS+=(-e "PI_BUN_BIN=$(readlink -f "$(command -v bun)")")
fi

# Allow mounting scratch reference dir when set
SCRATCH_DIR="${MARROW_SCRATCH:-${BLOODPIE_SCRATCH:-}}"
if [ -n "$SCRATCH_DIR" ] && [ -d "$SCRATCH_DIR" ]; then
    DOCKER_ARGS+=(-v "$SCRATCH_DIR:/scratch:ro")
fi

if [ "$#" -eq 0 ]; then
    exec docker run "${DOCKER_ARGS[@]}" "$IMAGE" bash
else
    # Early agent feedback: when invoking blood check/lint/test outside ci.sh, surface any hard
    # diff red flags right away (fast, silent when clean, non-blocking during in-progress edits).
    if [ "${MARROW_SKIP_DIFF_AUDIT:-0}" != "1" ] && [ -f "$ROOT/scripts/audit-wave-diff.py" ]; then
        case "$*" in
            *./scripts/ci.sh*|*scripts/ci.sh*) ;;
            *"blood check"*|*"blood lint"*|*"blood test"*)
                python3 "$ROOT/scripts/audit-wave-diff.py" HEAD --quiet-if-clean || true
                ;;
        esac
    fi
    exec docker run "${DOCKER_ARGS[@]}" "$IMAGE" bash -lc "$*"
fi
