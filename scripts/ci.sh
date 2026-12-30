#!/usr/bin/env bash
# Fast local CI gate for the Marrow monorepo.
#
# Uses Blood's persistent incremental K2 database + verdict cache and computes the
# reverse-dependency closure of changed packages so everyday pushes complete in
# seconds without burning GitHub Actions minutes.
#
# Usage:
#   ./scripts/ci.sh                 # Smart incremental gate (changed pkgs + dependents)
#   ./scripts/ci.sh --all           # Full 29-package check + lint + test
#   ./scripts/ci.sh --parity        # Also run live binary parity suite (scripts/verify-parity.sh)
#   ./scripts/ci.sh --no-gpu        # Skip GPU/WPE/D-Bus packages (pkg/ribo_host, pkg/ribo, pkg/ribo_desktop)
#   ./scripts/ci.sh --base <ref>    # Diff against <ref> instead of origin/main
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

MODE="changed"
RUN_PARITY=0
NO_GPU=0
BASE_REF="origin/main"
IN_CONTAINER=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --all|-a) MODE="all"; shift ;;
        --parity|-p) RUN_PARITY=1; shift ;;
        --no-gpu) NO_GPU=1; shift ;;
        --base) BASE_REF="$2"; shift 2 ;;
        --in-container) IN_CONTAINER=1; shift ;;
        -h|--help)
            sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 2
            ;;
    esac
done

has_native_libs() {
    command -v blood >/dev/null 2>&1 \
        && command -v pkg-config >/dev/null 2>&1 \
        && pkg-config --exists sqlite3 2>/dev/null \
        && ( [ "$NO_GPU" -eq 1 ] || pkg-config --exists wpe-webkit-2.0 wayland-client vulkan 2>/dev/null )
}

if [ "$IN_CONTAINER" -eq 0 ] && ! has_native_libs; then
    if command -v docker >/dev/null 2>&1 && docker image inspect "${MARROW_IMAGE:-${BLOODPIE_IMAGE:-bloodpie-arch-dev:latest}}" >/dev/null 2>&1; then
        ARGS=(--in-container --base "$BASE_REF")
        [ "$MODE" = "all" ] && ARGS+=(--all)
        [ "$RUN_PARITY" -eq 1 ] && ARGS+=(--parity)
        [ "$NO_GPU" -eq 1 ] && ARGS+=(--no-gpu)
        exec "$ROOT/scripts/dev-shell.sh" "./scripts/ci.sh ${ARGS[*]}"
    fi
fi

START_MS="$(date +%s%3N)"

if [ -f "$ROOT/scripts/check-guardrails.py" ]; then
    python3 "$ROOT/scripts/check-guardrails.py" --strict
fi

if [ -f "$ROOT/scripts/audit-wave-diff.py" ]; then
    python3 "$ROOT/scripts/audit-wave-diff.py" "$BASE_REF" --strict
fi

CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/blood"
mkdir -p "$CACHE_DIR"
DB_PATH="${MARROW_CI_DB:-${BLOODPIE_CI_DB:-$CACHE_DIR/marrow-ci.k2}}"

mapfile -t TARGET_PKGS < <(python3 - "$ROOT" "$MODE" "$BASE_REF" "$NO_GPU" <<'PY'
import os, re, subprocess, sys

root, mode, base_ref, no_gpu = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"
gpu_pkgs = {"pkg/ribo_host", "pkg/ribo", "pkg/ribo_desktop"}

all_pkgs = sorted(
    f"pkg/{d}" for d in os.listdir(os.path.join(root, "pkg"))
    if os.path.isfile(os.path.join(root, "pkg", d, "package.blood"))
)

if no_gpu:
    all_pkgs = [p for p in all_pkgs if p not in gpu_pkgs]

if mode == "all":
    print("\n".join(all_pkgs))
    sys.exit(0)

changed = set()
for cmd in [
    ["git", "diff", "--name-only", f"{base_ref}...HEAD"],
    ["git", "diff", "--name-only"],
    ["git", "diff", "--cached", "--name-only"],
    ["git", "ls-files", "--others", "--exclude-standard"],
]:
    r = subprocess.run(cmd, cwd=root, capture_output=True, text=True)
    if r.returncode == 0:
        for line in r.stdout.splitlines():
            line = line.strip()
            if line:
                changed.add(line)

if any(f in ("workspace.blood", "scripts/compile-shaders.sh") for f in changed):
    print("\n".join(all_pkgs))
    sys.exit(0)

name_to_dir = {}
pkg_texts = {}
for p in all_pkgs:
    text = open(os.path.join(root, p, "package.blood"), encoding="utf-8").read()
    pkg_texts[p] = text
    m = re.search(r'name:\s*"([^"]+)"', text)
    if m:
        name_to_dir[m.group(1)] = p
    name_to_dir[p.split("/", 1)[1]] = p

rev = {p: set() for p in all_pkgs}
for p, text in pkg_texts.items():
    dep_dirs = {f"pkg/{d}" for d in re.findall(r'path:\s*"\.\./([^"]+)"', text)}
    for dep_name in re.findall(r'Dep\s*\{\s*name:\s*"([^"]+)"', text):
        if dep_name in name_to_dir:
            dep_dirs.add(name_to_dir[dep_name])
    for dep_dir in dep_dirs:
        if dep_dir in rev and dep_dir != p:
            rev[dep_dir].add(p)

seeds = set()
for f in changed:
    if f.startswith("pkg/"):
        parts = f.split("/")
        if len(parts) >= 2:
            cand = f"pkg/{parts[1]}"
            if cand in rev:
                seeds.add(cand)

if not seeds:
    sys.exit(0)

closure = set(seeds)
stack = list(seeds)
while stack:
    cur = stack.pop()
    for parent in rev.get(cur, ()):
        if parent not in closure:
            closure.add(parent)
            stack.append(parent)

for p in sorted(closure):
    print(p)
PY
)

if [ "${#TARGET_PKGS[@]}" -eq 0 ]; then
    echo "[ci] No changed Blood packages detected (base: $BASE_REF)."
else
    echo "[ci] Gate (${MODE}): ${#TARGET_PKGS[@]} package(s) -> ${TARGET_PKGS[*]}"
    echo "[ci] K2 cache: $DB_PATH"

    NEED_DBUS=0
    NEED_RIBO_GEN=0
    for p in "${TARGET_PKGS[@]}"; do
        case "$p" in
            pkg/ribo_host|pkg/ribo) NEED_DBUS=1; NEED_RIBO_GEN=1 ;;
            pkg/ribo_desktop) NEED_DBUS=1 ;;
        esac
    done

    if [ "$NEED_RIBO_GEN" -eq 1 ]; then
        if [ ! -f "$ROOT/pkg/ribo_host/protocols/xdg-shell-client-protocol.h" ]; then
            echo "[ci] Generating missing Wayland protocol headers..."
            "$ROOT/scripts/gen-protocols.sh"
        fi
        if [ ! -f "$ROOT/pkg/ribo_host/shaders/spv/quad.vert.spv" ]; then
            echo "[ci] Compiling missing SPIR-V shaders..."
            "$ROOT/scripts/compile-shaders.sh"
        fi
    fi

    run_blood() {
        if [ "$NEED_DBUS" -eq 1 ] && [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && command -v dbus-run-session >/dev/null 2>&1; then
            WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS="${WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS:-1}" \
                dbus-run-session -- blood --db "$DB_PATH" "$@"
        else
            WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS="${WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS:-1}" \
                blood --db "$DB_PATH" "$@"
        fi
    }

    # Ensure umask matches normal desktop users so permission tests catch leaks.
    umask 002

    T0="$(date +%s%3N)"
    run_blood check "${TARGET_PKGS[@]}"
    T1="$(date +%s%3N)"
    echo "[ci] check: $((T1 - T0)) ms"

    LINT_OUT="$(run_blood lint "${TARGET_PKGS[@]}" 2>&1)" || {
        echo "$LINT_OUT" >&2
        exit 1
    }
    if printf '%s\n' "$LINT_OUT" | grep -E 'warning\[|error\[' >/dev/null 2>&1; then
        echo "$LINT_OUT" >&2
        echo "[ci] FAIL: lint warnings/errors found" >&2
        exit 1
    fi
    T2="$(date +%s%3N)"
    echo "[ci] lint (0 warnings): $((T2 - T1)) ms"

    run_blood test "${TARGET_PKGS[@]}"
    T3="$(date +%s%3N)"
    echo "[ci] test: $((T3 - T2)) ms"
fi

if [ "$RUN_PARITY" -eq 1 ] && [ -x "$ROOT/scripts/verify-parity.sh" ]; then
    TP0="$(date +%s%3N)"
    "$ROOT/scripts/verify-parity.sh"
    TP1="$(date +%s%3N)"
    echo "[ci] verify-parity: $((TP1 - TP0)) ms"
fi

END_MS="$(date +%s%3N)"
echo "[ci] PASS in $((END_MS - START_MS)) ms"
