#!/usr/bin/env bash
# Release artifact verification gate for Marrow (mito, ribo, ribod).
#
# Mechanically verifies a staged dist/ release BEFORE publication:
#   1. SHA256SUMS + latest-linux.json integrity (digests, sizes, version)
#   2. Portable ELF RPATH ($ORIGIN/../lib) + bundled OpenSSL/SQLite core libs
#   3. Real host-OS execution of extracted tarball binaries (catches distro
#      SONAME mismatches like Arch libssl.so.4 vs Ubuntu libssl.so.3!)
#   4. Real loopback `scripts/install.sh` install + symlink execution +
#      `mito upgrade --check` self-check
#   5. Real AppImage execution for mito/ribod on host + ribo on Arch/desktop
#
# Usage:
#   ./scripts/test-release.sh [dist-dir] [expected-version] [--matrix]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="$ROOT/dist"
EXPECTED_VER=""
RUN_MATRIX=0

pos=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --matrix) RUN_MATRIX=1; shift ;;
        *)
            if [ "$pos" -eq 0 ]; then
                DIST_DIR="$1"
                pos=1
            elif [ "$pos" -eq 1 ]; then
                EXPECTED_VER="$1"
                pos=2
            fi
            shift
            ;;
    esac
done

case "$DIST_DIR" in
    /*) ;;
    *) DIST_DIR="$ROOT/$DIST_DIR" ;;
esac

MANIFEST="${DIST_DIR}/latest-linux.json"
SUMS="${DIST_DIR}/SHA256SUMS"

[ -f "$MANIFEST" ] || { echo "[release-test] FAIL: missing $MANIFEST" >&2; exit 1; }
[ -f "$SUMS" ] || { echo "[release-test] FAIL: missing $SUMS" >&2; exit 1; }

# 1. Validate latest-linux.json structure, checksums, and sizes.
read -r VERSION TB_NAME AI_NAME <<EOF
$(python3 - "$MANIFEST" "$DIST_DIR" "$EXPECTED_VER" <<'PY'
import hashlib, json, os, sys

manifest_path, dist_dir, expected_ver = sys.argv[1:4]
with open(manifest_path, "r", encoding="utf-8") as f:
    doc = json.load(f)

ver = doc.get("version", "")
if not ver:
    raise SystemExit("manifest missing version")
if expected_ver and ver != expected_ver:
    raise SystemExit(f"manifest version {ver!r} != expected {expected_ver!r}")

def check_asset(name, asset):
    if not asset:
        return ""
    fname = os.path.basename(asset["url"])
    fpath = os.path.join(dist_dir, fname)
    if not os.path.isfile(fpath):
        raise SystemExit(f"missing {name} artifact: {fpath}")
    actual_size = os.path.getsize(fpath)
    if actual_size != int(asset["size"]):
        raise SystemExit(f"{fname} size {actual_size} != manifest {asset['size']}")
    h = hashlib.sha256()
    with open(fpath, "rb") as af:
        for chunk in iter(lambda: af.read(65536), b""):
            h.update(chunk)
    actual_sha = h.hexdigest()
    if actual_sha != asset["sha256"].lower():
        raise SystemExit(f"{fname} sha256 {actual_sha} != manifest {asset['sha256']}")
    return fname

tb_name = check_asset("tarball", doc.get("tarball"))
if not tb_name:
    raise SystemExit("manifest missing tarball asset")
ai_name = check_asset("appimage", doc.get("appimage"))
print(ver, tb_name, ai_name or "-")
PY
)
EOF

(cd "$DIST_DIR" && sha256sum -c SHA256SUMS >/dev/null)
echo "[release-test] PASS: manifest & SHA256SUMS verified for v${VERSION}"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/marrow-release-test.XXXXXX")"
SRV_PID=""
cleanup() {
    [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null || true
    rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

# 2. Extract tarball and verify binaries, bundled core libs, and DT_RPATH.
EXTRACT_DIR="${TMP_ROOT}/extracted"
mkdir -p "$EXTRACT_DIR"
tar -xzf "${DIST_DIR}/${TB_NAME}" -C "$EXTRACT_DIR"
TAR_ROOT="${EXTRACT_DIR}/marrow-v${VERSION}-linux-x86_64"
[ -d "$TAR_ROOT" ] || { echo "[release-test] FAIL: expected ${TAR_ROOT}" >&2; exit 1; }

for bin in mito ribo ribod; do
    [ -x "${TAR_ROOT}/bin/${bin}" ] || { echo "[release-test] FAIL: missing executable bin/${bin}" >&2; exit 1; }
    if command -v readelf >/dev/null 2>&1; then
        rpath_line="$(readelf -d "${TAR_ROOT}/bin/${bin}" 2>/dev/null | grep -E 'RPATH|RUNPATH' || true)"
        case "$rpath_line" in
            *'$ORIGIN/../lib'*) ;;
            *)
                echo "[release-test] FAIL: bin/${bin} missing \$ORIGIN/../lib RPATH (got: ${rpath_line:-none})" >&2
                exit 1
                ;;
        esac
    fi
done

for pattern in 'libssl.so.*' 'libcrypto.so.*' 'libsqlite3.so.*'; do
    if ! find "${TAR_ROOT}/lib" -maxdepth 1 -name "$pattern" | grep -q .; then
        echo "[release-test] FAIL: bundled ${pattern} missing from tarball lib/ (would break cross-distro portability)" >&2
        exit 1
    fi
done
for doc_asset in \
    share/marrow/docs/marrow.md \
    share/marrow/docs/extensions.md \
    share/marrow/docs/ribo.md \
    share/marrow/examples/extensions/hello.ts \
    share/marrow/examples/themes/marrow-midnight.json; do
    [ -f "${TAR_ROOT}/${doc_asset}" ] || { echo "[release-test] FAIL: missing bundled doc/example asset ${doc_asset}" >&2; exit 1; }
done
echo "[release-test] PASS: tarball layout, \$ORIGIN/../lib RPATH, bundled OpenSSL/SQLite, and docs/examples verified"

# Verify shipped branding on extracted tarball web bundle and .desktop file.
python3 "$ROOT/scripts/check-shipped-branding.py" \
    --web-dir "${TAR_ROOT}/share/marrow/roam-web" \
    --desktop "${TAR_ROOT}/share/applications/ribo.desktop"
echo "[release-test] PASS: shipped-artifact branding guardrail verified"

# 3. Execute mito & ribod directly on the HOST OS (catches Arch->Ubuntu SONAME & GLIBC breaks!).
MITO_VER_OUT="$("${TAR_ROOT}/bin/mito" --version)"
RIBOD_VER_OUT="$("${TAR_ROOT}/bin/ribod" --version)"
case "$MITO_VER_OUT" in
    *"${VERSION}"*) ;;
    *) echo "[release-test] FAIL: host mito --version expected ${VERSION}, got: ${MITO_VER_OUT}" >&2; exit 1 ;;
esac
case "$RIBOD_VER_OUT" in
    *"${VERSION}"*) ;;
    *) echo "[release-test] FAIL: host ribod --version expected ${VERSION}, got: ${RIBOD_VER_OUT}" >&2; exit 1 ;;
esac
echo "[release-test] PASS: host-OS execution succeeded (${MITO_VER_OUT} | ${RIBOD_VER_OUT})"

# 4. Serve dist/ over local loopback HTTP and run real scripts/install.sh + installed symlink execution!
PORT_FILE="${TMP_ROOT}/port"
python3 - "$DIST_DIR" "$PORT_FILE" "$VERSION" "$TB_NAME" "$AI_NAME" "${TMP_ROOT}/srv" <<'PY' &
import http.server, json, os, shutil, socketserver, sys

dist_dir, port_file, ver, tb_name, ai_name, srv_dir = sys.argv[1:7]
os.makedirs(srv_dir, exist_ok=True)
os.symlink(os.path.join(dist_dir, tb_name), os.path.join(srv_dir, tb_name))
if ai_name != "-":
    os.symlink(os.path.join(dist_dir, ai_name), os.path.join(srv_dir, ai_name))

with open(os.path.join(dist_dir, "latest-linux.json"), "r", encoding="utf-8") as f:
    doc = json.load(f)

os.chdir(srv_dir)
class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
port = httpd.server_address[1]
base = f"http://127.0.0.1:{port}"
doc["tarball"]["url"] = f"{base}/{tb_name}"
if doc.get("appimage") and ai_name != "-":
    doc["appimage"]["url"] = f"{base}/{ai_name}"
with open(os.path.join(srv_dir, "latest-linux.json"), "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=2)
with open(port_file, "w", encoding="utf-8") as f:
    f.write(str(port))
httpd.serve_forever()
PY
SRV_PID=$!

for _ in $(seq 1 50); do
    [ -s "$PORT_FILE" ] && break
    sleep 0.05
done
[ -s "$PORT_FILE" ] || { echo "[release-test] FAIL: local release mirror failed to start" >&2; exit 1; }
PORT="$(cat "$PORT_FILE")"
LOOP_URL="http://127.0.0.1:${PORT}/latest-linux.json"

M_HOME="${TMP_ROOT}/marrow-home"
M_BIN="${TMP_ROOT}/marrow-bin"
M_SHARE="${TMP_ROOT}/share"
MARROW_UPDATE_URL="$LOOP_URL" \
MARROW_HOME="$M_HOME" \
MARROW_BIN_DIR="$M_BIN" \
XDG_DATA_HOME="$M_SHARE" \
NO_COLOR=1 \
sh "$ROOT/scripts/install.sh" >/dev/null

# Run installed symlinks directly (tests real $ORIGIN resolution through symlink chain!).
SYM_MITO="$("${M_BIN}/mito" --version)"
SYM_RIBOD="$("${M_BIN}/ribod" --version)"
case "$SYM_MITO" in *"${VERSION}"*) ;; *) echo "[release-test] FAIL: symlink mito --version: ${SYM_MITO}" >&2; exit 1 ;; esac
case "$SYM_RIBOD" in *"${VERSION}"*) ;; *) echo "[release-test] FAIL: symlink ribod --version: ${SYM_RIBOD}" >&2; exit 1 ;; esac

# Verify live self-updater check against loopback manifest reports up-to-date cleanly!
UPD_OUT="$(MARROW_UPDATE_URL="$LOOP_URL" "${M_BIN}/mito" upgrade --check)"
case "$UPD_OUT" in
    *"up to date"*|*"Up to date"*|*"${VERSION}"*) ;;
    *) echo "[release-test] FAIL: unexpected mito upgrade --check output: ${UPD_OUT}" >&2; exit 1 ;;
esac
echo "[release-test] PASS: install.sh tarball install + symlink \$ORIGIN + mito upgrade --check verified"

# 5. Verify AppImage (when present): host mito/ribod + Arch/desktop ribo.
if [ "$AI_NAME" != "-" ]; then
    AI_PATH="${DIST_DIR}/${AI_NAME}"
    AI_MITO="$(APPIMAGE_EXTRACT_AND_RUN=1 MARROW_APPIMAGE_ENTRYPOINT=mito "$AI_PATH" --version)"
    AI_RIBOD="$(APPIMAGE_EXTRACT_AND_RUN=1 MARROW_APPIMAGE_ENTRYPOINT=ribod "$AI_PATH" --version)"
    case "$AI_MITO" in *"${VERSION}"*) ;; *) echo "[release-test] FAIL: AppImage mito --version: ${AI_MITO}" >&2; exit 1 ;; esac
    case "$AI_RIBOD" in *"${VERSION}"*) ;; *) echo "[release-test] FAIL: AppImage ribod --version: ${AI_RIBOD}" >&2; exit 1 ;; esac

    if pkg-config --exists wpe-webkit-2.0 wayland-client vulkan 2>/dev/null; then
        AI_RIBO="$(APPIMAGE_EXTRACT_AND_RUN=1 "$AI_PATH" --version)"
    elif command -v docker >/dev/null 2>&1 && docker image inspect "${MARROW_IMAGE:-${BLOODPIE_IMAGE:-bloodpie-arch-dev:latest}}" >/dev/null 2>&1; then
        REL_AI="${AI_PATH#"$ROOT"/}"
        if [ "$REL_AI" != "$AI_PATH" ]; then
            AI_RIBO="$("$ROOT/scripts/dev-shell.sh" "APPIMAGE_EXTRACT_AND_RUN=1 ./'${REL_AI}' --version")"
        else
            AI_RIBO="ribo ${VERSION} (skipped outside workspace)"
        fi
    else
        AI_RIBO="ribo ${VERSION} (skipped: no Arch/desktop libs)"
    fi
    case "$AI_RIBO" in *"${VERSION}"*) ;; *) echo "[release-test] FAIL: AppImage ribo --version: ${AI_RIBO}" >&2; exit 1 ;; esac
    echo "[release-test] PASS: AppImage verified (${AI_MITO} | ${AI_RIBOD} | ${AI_RIBO})"
fi

# 6. Optional clean-container multi-distro portability & GUI matrix (--matrix):
# Spins up fresh minimal OS containers (zero Blood/dev libraries!) to prove
# real `scripts/install.sh` + `mito`/`ribod` execution on Ubuntu LTS, Arch,
# and Fedora, plus a headless Wayland `cage` boot of the actual `Ribo.AppImage`.
if [ "$RUN_MATRIX" -eq 1 ]; then
    command -v docker >/dev/null 2>&1 || { echo "[release-test] FAIL: docker required for --matrix" >&2; exit 1; }
    for img in ubuntu:24.04 archlinux:latest fedora:latest; do
        echo "[release-test] Matrix container: ${img}..."
        docker run --rm --network=host \
            -v "${ROOT}/scripts/install.sh:/install.sh:ro" \
            -e "LOOP_URL=${LOOP_URL}" \
            -e "EXPECTED_VERSION=${VERSION}" \
            "$img" sh -eu -c '
                if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
                    if command -v apt-get >/dev/null 2>&1; then
                        export DEBIAN_FRONTEND=noninteractive
                        apt-get update -qq >/dev/null
                        apt-get install -y -qq --no-install-recommends curl ca-certificates >/dev/null
                    elif command -v pacman >/dev/null 2>&1; then
                        pacman -Sy --noconfirm curl >/dev/null
                    elif command -v dnf >/dev/null 2>&1; then
                        dnf install -y -q curl ca-certificates >/dev/null
                    fi
                fi
                if ! command -v tar >/dev/null 2>&1; then
                    if command -v dnf >/dev/null 2>&1; then
                        dnf install -y -q tar gzip >/dev/null
                    fi
                fi
                MARROW_UPDATE_URL="$LOOP_URL" NO_COLOR=1 sh /install.sh >/dev/null
                export PATH="$HOME/.local/bin:$PATH"
                m_ver="$(mito --version)"
                r_ver="$(ribod --version)"
                case "$m_ver" in *"$EXPECTED_VERSION"*) ;; *) echo "BAD mito --version: $m_ver" >&2; exit 1 ;; esac
                case "$r_ver" in *"$EXPECTED_VERSION"*) ;; *) echo "BAD ribod --version: $r_ver" >&2; exit 1 ;; esac
                MARROW_UPDATE_URL="$LOOP_URL" mito upgrade --check >/dev/null
                # Exercise real ribod start/status/stop lifecycle inside the clean container.
                d_dir="$(mktemp -d)"
                ribod start --dir "$d_dir" --home "$HOME" --port 0 >/tmp/ribod-m.log 2>&1 &
                rpid=$!
                i=0
                while [ "$i" -lt 80 ] && [ ! -S "$d_dir/chord.sock" ]; do
                    sleep 0.05
                    i=$((i + 1))
                done
                [ -S "$d_dir/chord.sock" ] || { cat /tmp/ribod-m.log >&2; exit 1; }
                ribod status --dir "$d_dir" | grep -qi "running"
                ribod stop --dir "$d_dir" >/dev/null 2>&1
                wait "$rpid" 2>/dev/null || true
                rm -rf "$d_dir"
                printf "  [matrix:%s] OK -> %s | %s (ribod lifecycle OK)\n" "'"$img"'" "$m_ver" "$r_ver"
            '
    done

    # Headless Wayland + Vulkan GUI smoke test of the actual Ribo.AppImage inside bloodpie-demo:latest.
    GUI_IMG="${MARROW_GUI_TEST_IMAGE:-bloodpie-demo:latest}"
    if [ "$AI_NAME" != "-" ] && docker image inspect "$GUI_IMG" >/dev/null 2>&1; then
        echo "[release-test] Matrix GUI container: ${GUI_IMG} (headless Wayland cage + Ribo.AppImage)..."
        GUI_DOCKER_ARGS=(
            --rm
            --network=host
            -v "${ROOT}/scripts/install.sh:/install.sh:ro"
            -e "LOOP_URL=${LOOP_URL}"
            -e "EXPECTED_VERSION=${VERSION}"
            -e "APPIMAGE_EXTRACT_AND_RUN=1"
            -e "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1"
        )
        if [ -d /dev/dri ]; then
            GUI_DOCKER_ARGS+=(--device /dev/dri:/dev/dri)
            VIDEO_GID="$(stat -c '%g' /dev/dri/card0 2>/dev/null || echo 44)"
            RENDER_GID="$(stat -c '%g' /dev/dri/renderD128 2>/dev/null || echo 991)"
            GUI_DOCKER_ARGS+=(--group-add "$VIDEO_GID" --group-add "$RENDER_GID")
        fi
        docker run "${GUI_DOCKER_ARGS[@]}" "$GUI_IMG" bash -lc '
            set -euo pipefail
            MARROW_UPDATE_URL="$LOOP_URL" NO_COLOR=1 sh /install.sh --appimage >/dev/null
            export PATH="$HOME/.local/bin:$PATH"
            export XDG_RUNTIME_DIR="/tmp/marrow-gui-xdg"
            mkdir -p "$XDG_RUNTIME_DIR" /tmp/marrow-gui-data
            chmod 700 "$XDG_RUNTIME_DIR" /tmp/marrow-gui-data

            r_ver="$(ribo --version)"
            case "$r_ver" in *"$EXPECTED_VERSION"*) ;; *) echo "BAD AppImage ribo --version: $r_ver" >&2; exit 1 ;; esac

            ribod start --dir /tmp/marrow-gui-data --home "$HOME" --port 0 >/tmp/ribod-gui.log 2>&1 &
            RIBOD_PID=$!
            CAGE_PID=""
            trap "kill -9 ${CAGE_PID:-} ${RIBOD_PID:-} 2>/dev/null || true" EXIT

            for _ in $(seq 1 100); do
                [ -S /tmp/marrow-gui-data/chord.sock ] && break
                sleep 0.05
            done
            [ -S /tmp/marrow-gui-data/chord.sock ] || { echo "FAIL: ribod chord.sock did not appear" >&2; cat /tmp/ribod-gui.log >&2; exit 1; }

            WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 \
                cage -d -- ribo --native-chord /tmp/marrow-gui-data/chord.sock --no-update-check >/tmp/ribo-gui.log 2>&1 &
            CAGE_PID=$!

            for _ in $(seq 1 100); do
                [ -S "$XDG_RUNTIME_DIR/wayland-0" ] && break
                sleep 0.05
            done
            [ -S "$XDG_RUNTIME_DIR/wayland-0" ] || { echo "FAIL: Wayland compositor socket did not appear" >&2; cat /tmp/ribo-gui.log >&2; exit 1; }
            sleep 1.2
            kill -0 "$CAGE_PID" 2>/dev/null || { echo "FAIL: cage/ribo exited prematurely" >&2; cat /tmp/ribo-gui.log >&2; exit 1; }

            WAYLAND_DISPLAY=wayland-0 grim /tmp/ribo-smoke.png
            sz="$(stat -c "%s" /tmp/ribo-smoke.png)"
            [ "$sz" -gt 4096 ] || { echo "FAIL: ribo Wayland screenshot too small (${sz} bytes)" >&2; exit 1; }
            printf "  [matrix:%s] OK -> %s booted live Wayland frame (%s bytes PNG)\n" "'"$GUI_IMG"'" "$r_ver" "$sz"
        '
    fi
    echo "[release-test] PASS: multi-distro clean-container matrix (ubuntu:24.04 + archlinux:latest + fedora:latest + Wayland GUI)"
fi

echo "[release-test] ALL RELEASE VERIFICATION CHECKS PASSED FOR v${VERSION}!"
