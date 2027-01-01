#!/usr/bin/env bash
# Local zero-GitHub-Actions release builder for Marrow (mito, ribo, ribod).
#
# Builds Linux x86_64 release binaries locally (natively on Arch/CachyOS or via
# ./scripts/dev-shell.sh), stages the versioned tarball + Ribo.AppDir (and
# Ribo-<ver>-x86_64.AppImage when appimagetool is available), generates
# dist/latest-linux.json and dist/SHA256SUMS, and optionally publishes via `gh`.
#
# Usage:
#   ./scripts/release.sh [--version 0.1.0] [--channel stable|nightly]
#                        [--out-dir dist] [--notes "..."] [--notes-file FILE]
#                        [--skip-appimage] [--skip-build --bin-dir DIR]
#                        [--dry-run] [--publish]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REPO="${MARROW_REPO:-rpollard00/marrow}"
VERSION="${MARROW_VERSION:-}"
CHANNEL="${MARROW_CHANNEL:-}"
OUT_DIR="dist"
NOTES=""
NOTES_FILE=""
BASE_URL="${MARROW_RELEASE_BASE_URL:-}"
DRY_RUN=0
SKIP_APPIMAGE=0
SKIP_BUILD=0
PREBUILT_BIN_DIR=""
PUBLISH=0
IN_CONTAINER=0

usage() {
    sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --version) VERSION="$2"; shift 2 ;;
        --channel) CHANNEL="$2"; shift 2 ;;
        --out-dir) OUT_DIR="$2"; shift 2 ;;
        --repo) REPO="$2"; shift 2 ;;
        --base-url) BASE_URL="$2"; shift 2 ;;
        --notes) NOTES="$2"; shift 2 ;;
        --notes-file) NOTES_FILE="$2"; shift 2 ;;
        --dry-run) DRY_RUN=1; shift ;;
        --skip-appimage) SKIP_APPIMAGE=1; shift ;;
        --skip-build) SKIP_BUILD=1; shift ;;
        --bin-dir) PREBUILT_BIN_DIR="$2"; shift 2 ;;
        --publish) PUBLISH=1; shift ;;
        --in-container) IN_CONTAINER=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *)
            echo "release.sh: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

# Derive version from git tag if not explicitly specified.
if [ -z "$VERSION" ]; then
    if git describe --tags --exact-match >/dev/null 2>&1; then
        VERSION="$(git describe --tags --exact-match | sed 's/^v//')"
    else
        VERSION="0.1.0"
    fi
fi
VERSION="${VERSION#v}"
VERSION="${VERSION#V}"

if ! printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'; then
    echo "release.sh: --version must be valid SemVer (got: '$VERSION')" >&2
    exit 2
fi

if [ -z "$CHANNEL" ]; then
    case "$VERSION" in
        *-nightly*) CHANNEL="nightly" ;;
        *) CHANNEL="stable" ;;
    esac
fi

case "$CHANNEL" in
    stable|nightly) ;;
    *) echo "release.sh: --channel must be stable or nightly (got: $CHANNEL)" >&2; exit 2 ;;
esac

if [ "$CHANNEL" = "nightly" ]; then
    RELEASE_TAG="nightly"
else
    RELEASE_TAG="v${VERSION}"
fi

if [ -n "$NOTES_FILE" ]; then
    [ -f "$NOTES_FILE" ] || { echo "release.sh: notes file not found: $NOTES_FILE" >&2; exit 1; }
    NOTES="$(cat "$NOTES_FILE")"
fi

if [ -z "$NOTES" ]; then
    NOTES="Marrow v${VERSION} (${CHANNEL}) Linux x86_64 release."
fi

if [ -z "$BASE_URL" ]; then
    BASE_URL="https://github.com/${REPO}/releases/download/${RELEASE_TAG}"
fi
BASE_URL="${BASE_URL%/}"

# Auto-detect Blood entrypoints so this script works both before AND after the Marrow rename.
read_entry() {
    local pkg_file="$1"
    [ -f "$pkg_file" ] || return 1
    sed -n 's/^[[:space:]]*entry:[[:space:]]*"\([^"]*\)".*/\1/p' "$pkg_file" | head -n 1
}

detect_target() {
    local candidate
    for candidate in "$@"; do
        local pkg_file="$ROOT/pkg/${candidate}/package.blood"
        if [ -f "$pkg_file" ]; then
            local entry
            entry="$(read_entry "$pkg_file")"
            if [ -n "$entry" ]; then
                printf '%s\t%s\n' "pkg/${candidate}" "$entry"
                return 0
            fi
        fi
    done
    return 1
}

MARROW_CLI_INFO="$(detect_target marrow_cli || true)"
MITO_INFO="$(detect_target mito pi_cli || true)"
RIBOD_INFO="$(detect_target ribod roam_daemon || true)"
RIBO_INFO="$(detect_target ribo app || true)"

MARROW_CLI_PKG="${MARROW_CLI_INFO%%$'\t'*}"; MARROW_CLI_ENTRY="${MARROW_CLI_INFO#*$'\t'}"
MITO_PKG="${MITO_INFO%%$'\t'*}"; MITO_ENTRY="${MITO_INFO#*$'\t'}"
RIBOD_PKG="${RIBOD_INFO%%$'\t'*}"; RIBOD_ENTRY="${RIBOD_INFO#*$'\t'}"
RIBO_PKG="${RIBO_INFO%%$'\t'*}"; RIBO_ENTRY="${RIBO_INFO#*$'\t'}"

if [ "$SKIP_BUILD" -eq 0 ]; then
    [ -n "$MARROW_CLI_ENTRY" ] || { echo "release.sh: could not detect marrow_cli entry target" >&2; exit 1; }
    [ -n "$MITO_ENTRY" ] || { echo "release.sh: could not detect mito/pi_cli entry target" >&2; exit 1; }
    [ -n "$RIBOD_ENTRY" ] || { echo "release.sh: could not detect ribod/roam_daemon entry target" >&2; exit 1; }
    [ -n "$RIBO_ENTRY" ] || { echo "release.sh: could not detect ribo/app entry target" >&2; exit 1; }
fi

OUT_ABS="$OUT_DIR"
case "$OUT_ABS" in
    /*) ;;
    *) OUT_ABS="$ROOT/$OUT_ABS" ;;
esac

TARBALL_NAME="marrow-v${VERSION}-linux-x86_64.tar.gz"
APPIMAGE_NAME="Ribo-${VERSION}-x86_64.AppImage"
APPDIR_PATH="${OUT_ABS}/Ribo.AppDir"
TARBALL_PATH="${OUT_ABS}/${TARBALL_NAME}"
APPIMAGE_PATH="${OUT_ABS}/${APPIMAGE_NAME}"
MANIFEST_PATH="${OUT_ABS}/latest-linux.json"
SUMS_PATH="${OUT_ABS}/SHA256SUMS"

if [ "$DRY_RUN" -eq 1 ]; then
    cat <<EOF
[release.sh --dry-run]
  repo:        ${REPO}
  version:     ${VERSION}
  channel:     ${CHANNEL}
  out_dir:     ${OUT_ABS}
  base_url:    ${BASE_URL}
  targets:
    marrow <- ${MARROW_CLI_PKG:-<prebuilt>} (${MARROW_CLI_ENTRY:-prebuilt})
    mito   <- ${MITO_PKG:-<prebuilt>} (${MITO_ENTRY:-prebuilt})
    ribod  <- ${RIBOD_PKG:-<prebuilt>} (${RIBOD_ENTRY:-prebuilt})
    ribo   <- ${RIBO_PKG:-<prebuilt>} (${RIBO_ENTRY:-prebuilt})
  artifacts:
    tarball:   ${TARBALL_PATH}
    appdir:    ${APPDIR_PATH}
    appimage:  $( [ "$SKIP_APPIMAGE" -eq 1 ] && echo "<skipped>" || echo "${APPIMAGE_PATH}" )
    manifest:  ${MANIFEST_PATH}
    checksums: ${SUMS_PATH}
  publish:     $( [ "$PUBLISH" -eq 1 ] && { [ "$CHANNEL" = "nightly" ] && echo "gh release create/upload ${RELEASE_TAG} --prerelease --clobber" || echo "gh release create ${RELEASE_TAG}"; } || echo "no (local build only; tag: ${RELEASE_TAG})" )
EOF
    exit 0
fi

# Check whether native build toolchain + desktop libs are present, else use dev-shell.sh.
has_native_build_env() {
    command -v blood >/dev/null 2>&1 \
        && command -v pkg-config >/dev/null 2>&1 \
        && pkg-config --exists sqlite3 openssl wpe-webkit-2.0 wayland-client vulkan 2>/dev/null
}

mkdir -p "$OUT_ABS"
STAGE_DIR="$(mktemp -d "${OUT_ABS}/.stage-XXXXXX")"
WORKSPACE_BIN_STAGE=""
VERSION_BLOOD="$ROOT/pkg/marrow_update/version.blood"
VERSION_BACKUP=""

cleanup() {
    if [ -n "$VERSION_BACKUP" ] && [ -f "$VERSION_BACKUP" ]; then
        cp "$VERSION_BACKUP" "$VERSION_BLOOD"
        rm -f "$VERSION_BACKUP"
        VERSION_BACKUP=""
    fi
    if [ -n "$WORKSPACE_BIN_STAGE" ] && [ -d "$WORKSPACE_BIN_STAGE" ]; then
        rm -rf "$WORKSPACE_BIN_STAGE"
    fi
    if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then
        rm -rf "$STAGE_DIR"
    fi
}
trap cleanup EXIT

restore_version_blood() {
    if [ -n "$VERSION_BACKUP" ] && [ -f "$VERSION_BACKUP" ]; then
        cp "$VERSION_BACKUP" "$VERSION_BLOOD"
        rm -f "$VERSION_BACKUP"
        VERSION_BACKUP=""
    fi
}

BIN_STAGE="${STAGE_DIR}/bin"
LIB_STAGE="${STAGE_DIR}/lib"
mkdir -p "$BIN_STAGE" "$LIB_STAGE"

if [ "$SKIP_BUILD" -eq 1 ]; then
    [ -n "$PREBUILT_BIN_DIR" ] || { echo "release.sh: --skip-build requires --bin-dir DIR" >&2; exit 2; }
    copy_prebuilt() {
        local dst_name="$1"
        shift
        local src_name
        for src_name in "$@"; do
            if [ -f "${PREBUILT_BIN_DIR}/${src_name}" ]; then
                cp "${PREBUILT_BIN_DIR}/${src_name}" "${BIN_STAGE}/${dst_name}"
                chmod 0755 "${BIN_STAGE}/${dst_name}"
                return 0
            fi
        done
        echo "release.sh: missing prebuilt binary for ${dst_name} in ${PREBUILT_BIN_DIR}" >&2
        exit 1
    }
    copy_prebuilt mito mito pi-blood
    copy_prebuilt ribod ribod roamd
    copy_prebuilt ribo ribo bloodpie
    if [ -f "${PREBUILT_BIN_DIR}/marrow" ]; then
        cp "${PREBUILT_BIN_DIR}/marrow" "${BIN_STAGE}/marrow"
        chmod 0755 "${BIN_STAGE}/marrow"
    fi
else
    if [ -f "$VERSION_BLOOD" ]; then
        VERSION_BACKUP="$(mktemp "${TMPDIR:-/tmp}/marrow-version-blood.XXXXXX")"
        cp "$VERSION_BLOOD" "$VERSION_BACKUP"
        cat > "$VERSION_BLOOD" <<EOF
/// Authoritative Marrow release version propagated into \`mito\`, \`ribo\`, and \`ribod\`.
/// Temporarily overridden during \`scripts/release.sh --version <VERSION>\` builds.
namespace marrow.update

pub const MARROW_VERSION: str = "${VERSION}"
EOF
    fi

    ensure_generated_assets() {
        if [ ! -f "$ROOT/pkg/ribo_host/protocols/xdg-shell-client-protocol.h" ]; then
            echo "[release] Generating missing Wayland protocol headers..."
            "$ROOT/scripts/gen-protocols.sh"
        fi
        if [ ! -f "$ROOT/pkg/ribo_host/shaders/spv/quad.vert.spv" ]; then
            echo "[release] Compiling missing SPIR-V shaders..."
            "$ROOT/scripts/compile-shaders.sh"
        fi
    }

    bundle_core_libs() {
        local bin_dir="$1"
        local lib_dir="$2"
        mkdir -p "$lib_dir"
        local bin line soname resolved
        for bin in "${bin_dir}/marrow" "${bin_dir}/mito" "${bin_dir}/ribod"; do
            [ -x "$bin" ] || continue
            while IFS= read -r line; do
                case "$line" in
                    *"=> /"*)
                        soname="$(printf '%s\n' "$line" | awk '{print $1}')"
                        resolved="$(printf '%s\n' "$line" | awk '{print $3}')"
                        case "$soname" in
                            libssl.so.* | libcrypto.so.* | libsqlite3.so.* | libbrotli*.so.* | libzstd.so.*)
                                if [ -f "$resolved" ] && [ ! -f "${lib_dir}/${soname}" ]; then
                                    cp -L "$resolved" "${lib_dir}/${soname}"
                                    chmod 0755 "${lib_dir}/${soname}"
                                fi
                                ;;
                        esac
                        ;;
                esac
            done < <(ldd "$bin" 2>/dev/null || true)
        done
    }

    make_rpath_cc_wrapper() {
        local wrapper_path="$1"
        local base_cc="${BLOOD_CC:-clang}"
        cat > "$wrapper_path" <<EOF
#!/bin/sh
is_link=0
is_compile=0
for a in "\$@"; do
    case "\$a" in
        -c|-E|-S|-v|--version) is_compile=1 ;;
        -o|-o*) is_link=1 ;;
    esac
done
if [ "\$is_link" -eq 1 ] && [ "\$is_compile" -eq 0 ]; then
    exec "${base_cc}" "\$@" '-Wl,--disable-new-dtags,-rpath,\$ORIGIN/../lib'
fi
exec "${base_cc}" "\$@"
EOF
        chmod 0755 "$wrapper_path"
    }

    build_inside_env() {
        local out_dir="$1"
        local lib_dir="$2"
        local cc_wrap="${STAGE_DIR}/cc-rpath.sh"
        ensure_generated_assets
        make_rpath_cc_wrapper "$cc_wrap"
        echo "[release] Building marrow (${MARROW_CLI_ENTRY}, v${VERSION})..."
        BLOOD_CC="$cc_wrap" blood build --release "$MARROW_CLI_ENTRY" -o "${out_dir}/marrow"
        echo "[release] Building mito (${MITO_ENTRY}, v${VERSION})..."
        BLOOD_CC="$cc_wrap" blood build --release "$MITO_ENTRY" -o "${out_dir}/mito"
        echo "[release] Building ribod (${RIBOD_ENTRY}, v${VERSION})..."
        BLOOD_CC="$cc_wrap" blood build --release "$RIBOD_ENTRY" -o "${out_dir}/ribod"
        echo "[release] Building ribo (${RIBO_ENTRY}, v${VERSION})..."
        BLOOD_CC="$cc_wrap" blood build --release "$RIBO_ENTRY" -o "${out_dir}/ribo"
        chmod 0755 "${out_dir}/marrow" "${out_dir}/mito" "${out_dir}/ribod" "${out_dir}/ribo"
        bundle_core_libs "$out_dir" "$lib_dir"
    }

    if [ "$IN_CONTAINER" -eq 0 ] && ! has_native_build_env; then
        if command -v docker >/dev/null 2>&1 && docker image inspect "${MARROW_IMAGE:-${BLOODPIE_IMAGE:-bloodpie-arch-dev:latest}}" >/dev/null 2>&1; then
            REL_BIN_STAGE="${BIN_STAGE#"$ROOT"/}"
            REL_LIB_STAGE="${LIB_STAGE#"$ROOT"/}"
            COPY_BACK=0
            if [ "$REL_BIN_STAGE" = "$BIN_STAGE" ]; then
                WORKSPACE_BIN_STAGE="$(mktemp -d "$ROOT/.release-stage-XXXXXX")"
                mkdir -p "${WORKSPACE_BIN_STAGE}/bin" "${WORKSPACE_BIN_STAGE}/lib"
                REL_BIN_STAGE="${WORKSPACE_BIN_STAGE#"$ROOT"/}/bin"
                REL_LIB_STAGE="${WORKSPACE_BIN_STAGE#"$ROOT"/}/lib"
                COPY_BACK=1
            fi
            CC_WRAP_HOST="${ROOT}/${REL_BIN_STAGE}/../cc-rpath.sh"
            CC_WRAP_CONT="/workspace/${REL_BIN_STAGE}/../cc-rpath.sh"
            make_rpath_cc_wrapper "$CC_WRAP_HOST"

            # Build portable `mito` + `ribod` on Ubuntu 24.04 (GLIBC 2.39 / OpenSSL 3) so
            # CLI and daemon binaries run across Ubuntu 24.04+, Debian, Fedora, Arch, and CachyOS.
            PORTABLE_IMG="${MARROW_PORTABLE_IMAGE:-marrow-ubuntu24-builder:latest}"
            if ! docker image inspect "$PORTABLE_IMG" >/dev/null 2>&1 && [ -f "$ROOT/docker/Dockerfile.ubuntu24-release" ]; then
                echo "[release] Building portable Ubuntu 24.04 builder image (${PORTABLE_IMG})..."
                docker build -t "$PORTABLE_IMG" -f "$ROOT/docker/Dockerfile.ubuntu24-release" "$ROOT/docker"
            fi

            if docker image inspect "$PORTABLE_IMG" >/dev/null 2>&1; then
                echo "[release] Building portable mito + ribod inside ${PORTABLE_IMG} (GLIBC 2.39 / OpenSSL 3)..."
                mkdir -p "$HOME/.cache/blood"
                docker run --rm -i \
                    -u "$(id -u):$(id -g)" \
                    -v "$ROOT:/workspace" \
                    -v "$HOME/.blood:/home/dev/.blood:ro" \
                    -v "$HOME/.cache/blood:/home/dev/.cache/blood" \
                    -w /workspace \
                    -e "HOME=/home/dev" \
                    -e "BLOOD_CC=${CC_WRAP_CONT}" \
                    "$PORTABLE_IMG" bash -lc "set -euo pipefail
                        blood build --release '${MARROW_CLI_ENTRY}' -o '${REL_BIN_STAGE}/marrow'
                        blood build --release '${MITO_ENTRY}' -o '${REL_BIN_STAGE}/mito'
                        blood build --release '${RIBOD_ENTRY}' -o '${REL_BIN_STAGE}/ribod'
                        chmod 0755 '${REL_BIN_STAGE}/marrow' '${REL_BIN_STAGE}/mito' '${REL_BIN_STAGE}/ribod'
                        mkdir -p '${REL_LIB_STAGE}'
                        for bin in '${REL_BIN_STAGE}/marrow' '${REL_BIN_STAGE}/mito' '${REL_BIN_STAGE}/ribod'; do
                            ldd \"\$bin\" | awk '/=> \//{print \$1, \$3}' | while read -r so path; do
                                case \"\$so\" in
                                    libssl.so.*|libcrypto.so.*|libsqlite3.so.*)
                                        if [ -f \"\$path\" ] && [ ! -f '${REL_LIB_STAGE}/'\"\$so\" ]; then
                                            cp -L \"\$path\" '${REL_LIB_STAGE}/'\"\$so\"
                                            chmod 0755 '${REL_LIB_STAGE}/'\"\$so\"
                                        fi
                                        ;;
                                esac
                            done
                        done"

                echo "[release] Building ribo desktop binary inside scripts/dev-shell.sh (Arch Wayland + Vulkan + WPE 2.54)..."
                MARROW_BLOOD_CACHE_DIR="${MARROW_BLOOD_CACHE_DIR:-$HOME/.cache/blood-release}" \
                "$ROOT/scripts/dev-shell.sh" "set -euo pipefail
                    [ -f pkg/ribo_host/protocols/xdg-shell-client-protocol.h ] || ./scripts/gen-protocols.sh
                    [ -f pkg/ribo_host/shaders/spv/quad.vert.spv ] || ./scripts/compile-shaders.sh
                    BLOOD_CC='${CC_WRAP_CONT}' blood build --release '${RIBO_ENTRY}' -o '${REL_BIN_STAGE}/ribo'
                    chmod 0755 '${REL_BIN_STAGE}/ribo'
                    mkdir -p '${REL_LIB_STAGE}'
                    ldd '${REL_BIN_STAGE}/ribo' | awk '/=> \//{print \$1, \$3}' | while read -r so path; do
                        case \"\$so\" in
                            libssl.so.*|libcrypto.so.*|libbrotli*.so.*|libzstd.so.*)
                                if [ -f \"\$path\" ] && [ ! -f '${REL_LIB_STAGE}/'\"\$so\" ]; then
                                    cp -L \"\$path\" '${REL_LIB_STAGE}/'\"\$so\"
                                    chmod 0755 '${REL_LIB_STAGE}/'\"\$so\"
                                fi
                                ;;
                        esac
                    done"
            else
                echo "[release] Native libs unavailable on host; building inside scripts/dev-shell.sh..."
                MARROW_BLOOD_CACHE_DIR="${MARROW_BLOOD_CACHE_DIR:-$HOME/.cache/blood-release}" \
                "$ROOT/scripts/dev-shell.sh" "set -euo pipefail
                    [ -f pkg/ribo_host/protocols/xdg-shell-client-protocol.h ] || ./scripts/gen-protocols.sh
                    [ -f pkg/ribo_host/shaders/spv/quad.vert.spv ] || ./scripts/compile-shaders.sh
                    BLOOD_CC='${CC_WRAP_CONT}' blood build --release '${MARROW_CLI_ENTRY}' -o '${REL_BIN_STAGE}/marrow'
                    BLOOD_CC='${CC_WRAP_CONT}' blood build --release '${MITO_ENTRY}' -o '${REL_BIN_STAGE}/mito'
                    BLOOD_CC='${CC_WRAP_CONT}' blood build --release '${RIBOD_ENTRY}' -o '${REL_BIN_STAGE}/ribod'
                    BLOOD_CC='${CC_WRAP_CONT}' blood build --release '${RIBO_ENTRY}' -o '${REL_BIN_STAGE}/ribo'
                    chmod 0755 '${REL_BIN_STAGE}/marrow' '${REL_BIN_STAGE}/mito' '${REL_BIN_STAGE}/ribod' '${REL_BIN_STAGE}/ribo'
                    mkdir -p '${REL_LIB_STAGE}'
                    for bin in '${REL_BIN_STAGE}/marrow' '${REL_BIN_STAGE}/mito' '${REL_BIN_STAGE}/ribod'; do
                        ldd \"\$bin\" | awk '/=> \//{print \$1, \$3}' | while read -r so path; do
                            case \"\$so\" in
                                libssl.so.*|libcrypto.so.*|libsqlite3.so.*|libbrotli*.so.*|libzstd.so.*)
                                    if [ -f \"\$path\" ] && [ ! -f '${REL_LIB_STAGE}/'\"\$so\" ]; then
                                        cp -L \"\$path\" '${REL_LIB_STAGE}/'\"\$so\"
                                        chmod 0755 '${REL_LIB_STAGE}/'\"\$so\"
                                    fi
                                    ;;
                            esac
                        done
                    done"
            fi
            rm -f "$CC_WRAP_HOST"
            if [ "$COPY_BACK" -eq 1 ]; then
                cp "${WORKSPACE_BIN_STAGE}/bin/mito" "${WORKSPACE_BIN_STAGE}/bin/ribod" "${WORKSPACE_BIN_STAGE}/bin/ribo" "${BIN_STAGE}/"
                if [ -f "${WORKSPACE_BIN_STAGE}/bin/marrow" ]; then
                    cp "${WORKSPACE_BIN_STAGE}/bin/marrow" "${BIN_STAGE}/"
                fi
                if [ -d "${WORKSPACE_BIN_STAGE}/lib" ]; then
                    cp -a "${WORKSPACE_BIN_STAGE}/lib/." "${LIB_STAGE}/" 2>/dev/null || true
                fi
            fi
        else
            echo "release.sh: blood + Arch GPU dev libraries not found and Docker image unavailable" >&2
            exit 1
        fi
    else
        build_inside_env "$BIN_STAGE" "$LIB_STAGE"
    fi

    restore_version_blood
fi

# Generate desktop entry and cellular SVG icon for Ribo.
SHARE_APPS="${STAGE_DIR}/share/applications"
SHARE_ICONS="${STAGE_DIR}/share/icons/hicolor/scalable/apps"
mkdir -p "$SHARE_APPS" "$SHARE_ICONS"

cat > "${SHARE_APPS}/ribo.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Ribo
GenericName=Marrow AI Workspace
Comment=Native Wayland + Vulkan AI coding workspace
Exec=ribo %U
Icon=ribo
Terminal=false
Categories=Development;IDE;
MimeType=x-scheme-handler/com.earendil.pi-roam;
StartupWMClass=com.earendil.pi-roam
EOF

cat > "${SHARE_ICONS}/ribo.svg" <<'EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="28" fill="#111318"/>
  <circle cx="64" cy="64" r="42" fill="none" stroke="#e25845" stroke-width="8"/>
  <circle cx="64" cy="64" r="22" fill="#e25845" opacity="0.22"/>
  <circle cx="64" cy="64" r="11" fill="#f3f5f8"/>
  <circle cx="94" cy="36" r="7" fill="#e8b85c"/>
  <circle cx="34" cy="92" r="7" fill="#5cc4c0"/>
</svg>
EOF

SHARE_ICONS_256="${STAGE_DIR}/share/icons/hicolor/256x256/apps"
mkdir -p "$SHARE_ICONS_256"
python3 - "${SHARE_ICONS_256}/ribo.png" <<'PY'
import math, struct, sys, zlib

W = H = 256
out_path = sys.argv[1]

def blend(dst, src, a):
    if a <= 0.0:
        return dst
    if a >= 1.0:
        return src
    ia = 1.0 - a
    return (
        int(dst[0] * ia + src[0] * a + 0.5),
        int(dst[1] * ia + src[1] * a + 0.5),
        int(dst[2] * ia + src[2] * a + 0.5),
        255,
    )

bg = (0x11, 0x13, 0x18, 255)
coral = (0xe2, 0x58, 0x45, 255)
amber = (0xe8, 0xb8, 0x5c, 255)
teal = (0x5c, 0xc4, 0xc0, 255)
ivory = (0xf3, 0xf5, 0xf8, 255)

rows = bytearray()
for y in range(H):
    rows.append(0)
    for x in range(W):
        # Rounded square background (r=56)
        dx = max(56.0 - x, 0.0, x - (W - 1 - 56.0))
        dy = max(56.0 - y, 0.0, y - (H - 1 - 56.0))
        d_rr = math.hypot(dx, dy) - 56.0
        if d_rr > 1.0:
            rows.extend((0, 0, 0, 0))
            continue
        col = bg
        alpha_mask = max(0.0, min(1.0, 0.5 - d_rr))
        dc = math.hypot(x - 128.0, y - 128.0)
        # Inner glow circle r=44
        if dc < 45.0:
            col = blend(col, coral, 0.22 * max(0.0, min(1.0, 44.5 - dc)))
        # Membrane ring r=84, stroke width=16
        d_ring = abs(dc - 84.0) - 8.0
        if d_ring < 1.0:
            col = blend(col, coral, max(0.0, min(1.0, 0.5 - d_ring)))
        # Central nucleus r=22
        if dc < 23.0:
            col = blend(col, ivory, max(0.0, min(1.0, 22.5 - dc)))
        # Ribosomal satellites: amber (188, 72) & teal (68, 184), r=14
        da = math.hypot(x - 188.0, y - 72.0)
        if da < 15.0:
            col = blend(col, amber, max(0.0, min(1.0, 14.5 - da)))
        dt = math.hypot(x - 68.0, y - 184.0)
        if dt < 15.0:
            col = blend(col, teal, max(0.0, min(1.0, 14.5 - dt)))
        rows.extend((col[0], col[1], col[2], int(255 * alpha_mask + 0.5)))

def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)

ihdr = struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0)
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b"")
with open(out_path, "wb") as f:
    f.write(png)
PY

"$ROOT/scripts/build-roam-web.sh"
stage_roam_web() {
    cp -a "$ROOT/build/roam-web" "$ROOT/THIRD_PARTY_NOTICES.md" "$1/share/marrow/"
}

# 1. Stage versioned tarball: dist/marrow-v<ver>-linux-x86_64.tar.gz
TAR_ROOT_NAME="marrow-v${VERSION}-linux-x86_64"
TAR_TREE="${STAGE_DIR}/${TAR_ROOT_NAME}"
mkdir -p "${TAR_TREE}/bin" "${TAR_TREE}/lib" "${TAR_TREE}/share/applications" "${TAR_TREE}/share/icons/hicolor/scalable/apps" "${TAR_TREE}/share/icons/hicolor/256x256/apps" "${TAR_TREE}/share/marrow/docs" "${TAR_TREE}/share/marrow/examples"
stage_roam_web "$TAR_TREE"
cp "${BIN_STAGE}/mito" "${BIN_STAGE}/ribo" "${BIN_STAGE}/ribod" "${TAR_TREE}/bin/"
if [ -f "${BIN_STAGE}/marrow" ]; then
    cp "${BIN_STAGE}/marrow" "${TAR_TREE}/bin/"
fi
cp -a "${LIB_STAGE}/." "${TAR_TREE}/lib/" 2>/dev/null || true
cp "${SHARE_APPS}/ribo.desktop" "${TAR_TREE}/share/applications/ribo.desktop"
cp "${SHARE_ICONS}/ribo.svg" "${TAR_TREE}/share/icons/hicolor/scalable/apps/ribo.svg"
cp "${SHARE_ICONS_256}/ribo.png" "${TAR_TREE}/share/icons/hicolor/256x256/apps/ribo.png"
if [ -d "$ROOT/docs" ]; then
    cp -a "$ROOT/docs/." "${TAR_TREE}/share/marrow/docs/"
fi
if [ -d "$ROOT/examples" ]; then
    cp -a "$ROOT/examples/." "${TAR_TREE}/share/marrow/examples/"
fi

echo "[release] Packing ${TARBALL_PATH}..."
tar -czf "${TARBALL_PATH}" -C "${STAGE_DIR}" "${TAR_ROOT_NAME}"

# 2. Stage Ribo.AppDir (and optionally pack Ribo-<ver>-x86_64.AppImage)
rm -rf "${APPDIR_PATH}"
mkdir -p "${APPDIR_PATH}/usr/bin" \
    "${APPDIR_PATH}/usr/lib" \
    "${APPDIR_PATH}/usr/share/applications" \
    "${APPDIR_PATH}/usr/share/icons/hicolor/scalable/apps" \
    "${APPDIR_PATH}/usr/share/icons/hicolor/256x256/apps" \
    "${APPDIR_PATH}/usr/share/marrow/docs" \
    "${APPDIR_PATH}/usr/share/marrow/examples"

stage_roam_web "$APPDIR_PATH/usr"
cp "${BIN_STAGE}/ribo" "${BIN_STAGE}/mito" "${BIN_STAGE}/ribod" "${APPDIR_PATH}/usr/bin/"
if [ -f "${BIN_STAGE}/marrow" ]; then
    cp "${BIN_STAGE}/marrow" "${APPDIR_PATH}/usr/bin/"
fi
cp -a "${LIB_STAGE}/." "${APPDIR_PATH}/usr/lib/" 2>/dev/null || true
if [ -d "$ROOT/docs" ]; then
    cp -a "$ROOT/docs/." "${APPDIR_PATH}/usr/share/marrow/docs/"
fi
if [ -d "$ROOT/examples" ]; then
    cp -a "$ROOT/examples/." "${APPDIR_PATH}/usr/share/marrow/examples/"
fi
cp "${SHARE_APPS}/ribo.desktop" "${APPDIR_PATH}/ribo.desktop"
cp "${SHARE_APPS}/ribo.desktop" "${APPDIR_PATH}/usr/share/applications/ribo.desktop"
cp "${SHARE_ICONS}/ribo.svg" "${APPDIR_PATH}/usr/share/icons/hicolor/scalable/apps/ribo.svg"
cp "${SHARE_ICONS_256}/ribo.png" "${APPDIR_PATH}/ribo.png"
cp "${SHARE_ICONS_256}/ribo.png" "${APPDIR_PATH}/usr/share/icons/hicolor/256x256/apps/ribo.png"
ln -sf "ribo.png" "${APPDIR_PATH}/.DirIcon"

cat > "${APPDIR_PATH}/AppRun" <<'EOF'
#!/bin/sh
set -eu
SELF="$(readlink -f "$0")"
HERE="$(dirname "$SELF")"
export MARROW_APPDIR="$HERE"
export PATH="${HERE}/usr/bin:${PATH}"

entry="${MARROW_APPIMAGE_ENTRYPOINT:-}"
if [ -z "$entry" ]; then
    case "$(basename "${ARGV0:-$0}")" in
        marrow) entry="marrow" ;;
        mito) entry="mito" ;;
        ribod) entry="ribod" ;;
        *) entry="ribo" ;;
    esac
fi

case "$entry" in
    marrow) exec "${HERE}/usr/bin/marrow" "$@" ;;
    mito) exec "${HERE}/usr/bin/mito" "$@" ;;
    ribod) exec "${HERE}/usr/bin/ribod" "$@" ;;
    *) exec "${HERE}/usr/bin/ribo" "$@" ;;
esac
EOF
chmod 0755 "${APPDIR_PATH}/AppRun"

HAS_APPIMAGE=0
if [ "$SKIP_APPIMAGE" -eq 0 ]; then
    if command -v appimagetool >/dev/null 2>&1; then
        echo "[release] Building ${APPIMAGE_PATH} with appimagetool..."
        ARCH=x86_64 appimagetool --no-appstream "${APPDIR_PATH}" "${APPIMAGE_PATH}"
        chmod 0755 "${APPIMAGE_PATH}"
        HAS_APPIMAGE=1
    else
        echo "[release] Note: appimagetool not found; staged ${APPDIR_PATH} (install appimagetool to emit ${APPIMAGE_NAME})." >&2
    fi
fi

# 3. Compute exact SHA-256 digests and sizes, write SHA256SUMS and latest-linux.json
sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

file_size() {
    stat -c '%s' "$1" 2>/dev/null || wc -c < "$1" | tr -d '[:space:]'
}

TB_SHA="$(sha256_file "${TARBALL_PATH}")"
TB_SIZE="$(file_size "${TARBALL_PATH}")"
TB_URL="${BASE_URL}/${TARBALL_NAME}"

{
    printf '%s  %s\n' "${TB_SHA}" "${TARBALL_NAME}"
    if [ "$HAS_APPIMAGE" -eq 1 ]; then
        AI_SHA="$(sha256_file "${APPIMAGE_PATH}")"
        AI_SIZE="$(file_size "${APPIMAGE_PATH}")"
        AI_URL="${BASE_URL}/${APPIMAGE_NAME}"
        printf '%s  %s\n' "${AI_SHA}" "${APPIMAGE_NAME}"
    fi
} > "${SUMS_PATH}"

PUBLISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

python3 - "$MANIFEST_PATH" "$VERSION" "$CHANNEL" "$PUBLISHED_AT" "$NOTES" \
    "$TB_URL" "$TB_SHA" "$TB_SIZE" \
    "$HAS_APPIMAGE" "${AI_URL:-}" "${AI_SHA:-}" "${AI_SIZE:-0}" <<'PY'
import json, sys

(
    manifest_path,
    version,
    channel,
    published_at,
    notes,
    tb_url,
    tb_sha,
    tb_size,
    has_ai,
    ai_url,
    ai_sha,
    ai_size,
) = sys.argv[1:13]

doc = {
    "version": version,
    "channel": channel,
    "published_at": published_at,
    "notes": notes,
    "tarball": {
        "url": tb_url,
        "sha256": tb_sha,
        "size": int(tb_size),
    },
    "appimage": (
        {
            "url": ai_url,
            "sha256": ai_sha,
            "size": int(ai_size),
        }
        if has_ai == "1"
        else None
    ),
}

with open(manifest_path, "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=2)
    f.write("\n")
PY

echo "[release] Generated:"
echo "  - ${TARBALL_PATH} (${TB_SIZE} bytes, sha256=${TB_SHA})"
if [ "$HAS_APPIMAGE" -eq 1 ]; then
    echo "  - ${APPIMAGE_PATH} (${AI_SIZE} bytes, sha256=${AI_SHA})"
else
    echo "  - ${APPDIR_PATH}/ (AppDir staged)"
fi
echo "  - ${MANIFEST_PATH}"
echo "  - ${SUMS_PATH}"

if [ "$PUBLISH" -eq 1 ]; then
    if [ "$SKIP_BUILD" -eq 0 ] && [ -x "$ROOT/scripts/test-release.sh" ]; then
        echo "[release] Running pre-publish release verification gate..."
        if command -v docker >/dev/null 2>&1; then
            "$ROOT/scripts/test-release.sh" "$OUT_ABS" "$VERSION" --matrix
        else
            "$ROOT/scripts/test-release.sh" "$OUT_ABS" "$VERSION"
        fi
    fi
    command -v gh >/dev/null 2>&1 || { echo "release.sh: gh CLI is required for --publish" >&2; exit 1; }
    UPLOAD_FILES=("${TARBALL_PATH}" "${MANIFEST_PATH}" "${SUMS_PATH}")
    if [ "$HAS_APPIMAGE" -eq 1 ]; then
        UPLOAD_FILES+=("${APPIMAGE_PATH}")
    fi
    if [ "$CHANNEL" = "nightly" ]; then
        if gh release view "${RELEASE_TAG}" --repo "${REPO}" >/dev/null 2>&1; then
            echo "[release] Updating rolling ${RELEASE_TAG} release on ${REPO} via gh release upload --clobber..."
            gh release upload "${RELEASE_TAG}" "${UPLOAD_FILES[@]}" --repo "${REPO}" --clobber
            gh release edit "${RELEASE_TAG}" --repo "${REPO}" --title "Marrow v${VERSION} (nightly)" --notes "${NOTES}" --prerelease
        else
            echo "[release] Creating rolling ${RELEASE_TAG} release on ${REPO} via gh release create..."
            gh release create "${RELEASE_TAG}" "${UPLOAD_FILES[@]}" --repo "${REPO}" --title "Marrow v${VERSION} (nightly)" --notes "${NOTES}" --prerelease
        fi
    else
        echo "[release] Publishing ${RELEASE_TAG} to ${REPO} via gh release create..."
        gh release create "${RELEASE_TAG}" "${UPLOAD_FILES[@]}" --repo "${REPO}" --title "Marrow v${VERSION}" --notes "${NOTES}"
    fi
fi
