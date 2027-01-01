#!/bin/sh
# Installs Marrow (mito, ribo, ribod) from a verified release manifest.
# Pure POSIX sh: needs only sh, tar, sha256sum or shasum, and curl or wget.
#
#   curl -fsSL https://raw.githubusercontent.com/rpollard00/marrow/main/scripts/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/rpollard00/marrow/main/scripts/install.sh | sh -s -- --appimage
#
# Environment:
#   MARROW_CHANNEL           release channel: stable or nightly (default: stable)
#   MARROW_VERSION           exact version to install (overrides MARROW_CHANNEL)
#   MARROW_HOME              install home directory (default: ~/.marrow)
#   MARROW_BIN_DIR           symlink/shim directory (default: ~/.local/bin)
#   MARROW_APPLICATIONS_DIR  AppImage install dir for --appimage (default: ~/.local/Applications)
#   MARROW_RELEASE_BASE_URL  release base URL mirror (default: GitHub releases/download)
#   MARROW_UPDATE_URL        direct override URL for latest-linux.json
set -eu

repo="rpollard00/marrow"
default_download_base="https://github.com/${repo}/releases/download"
default_latest_manifest="https://github.com/${repo}/releases/latest/download/latest-linux.json"

install_mode="tarball"
channel="${MARROW_CHANNEL:-stable}"
requested_version="${MARROW_VERSION:-}"
marrow_home="${MARROW_HOME:-$HOME/.marrow}"
bin_dir="${MARROW_BIN_DIR:-$HOME/.local/bin}"
apps_dir="${MARROW_APPLICATIONS_DIR:-$HOME/.local/Applications}"
xdg_data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
release_base_url="${MARROW_RELEASE_BASE_URL:-}"
update_url="${MARROW_UPDATE_URL:-}"

usage() {
  cat >&2 <<'EOF'
Usage: install.sh [OPTIONS]

Options:
  --appimage           Install Ribo.AppImage + .desktop launcher + mito/ribo/ribod shims
  --channel <name>     Release channel: stable or nightly (default: stable)
  --version <ver>      Install an exact SemVer release (e.g. 0.2.0)
  --home <dir>         Marrow install home (default: ~/.marrow)
  --bin-dir <dir>      Directory for mito/ribo/ribod links (default: ~/.local/bin)
  -h, --help           Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --appimage) install_mode="appimage"; shift ;;
    --channel) [ "$#" -ge 2 ] || { echo "marrow install: --channel requires an argument" >&2; exit 2; }; channel="$2"; shift 2 ;;
    --version) [ "$#" -ge 2 ] || { echo "marrow install: --version requires an argument" >&2; exit 2; }; requested_version="$2"; shift 2 ;;
    --home) [ "$#" -ge 2 ] || { echo "marrow install: --home requires an argument" >&2; exit 2; }; marrow_home="$2"; shift 2 ;;
    --bin-dir) [ "$#" -ge 2 ] || { echo "marrow install: --bin-dir requires an argument" >&2; exit 2; }; bin_dir="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "marrow install: unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

expand_abs_path() {
  p="$1"
  case "$p" in
    "~" | "~/"*) p="$HOME${p#"~"}" ;;
  esac
  case "$p" in
    /*) ;;
    *)
      cwd_tmp="$(pwd -P && printf .)"
      p="${cwd_tmp%??}/$p"
      ;;
  esac
  while [ "${p%/}" != "$p" ] && [ "$p" != / ]; do
    p="${p%/}"
  done
  printf '%s' "$p"
}

marrow_home="$(expand_abs_path "$marrow_home")"
bin_dir="$(expand_abs_path "$bin_dir")"
apps_dir="$(expand_abs_path "$apps_dir")"
xdg_data_home="$(expand_abs_path "$xdg_data_home")"

fail() {
  printf '\nmarrow install: %s\n' "$1" >&2
  exit 1
}

# Strips at most ONE optional leading v/V, then strictly validates SemVer 2.0.0.
# Sets `validated_semver` on success; exits via `fail` on empty, "v", "..", "/", or whitespace.
validate_semver_var() {
  raw="$1"
  label="$2"
  case "$raw" in
    "" | *[[:space:]]* | */* | *\\* | *..* )
      fail "refusing invalid SemVer ${label}: ${raw}"
      ;;
  esac
  case "$raw" in
    v*) validated_semver="${raw#v}" ;;
    V*) validated_semver="${raw#V}" ;;
    *)  validated_semver="$raw" ;;
  esac
  [ -n "$validated_semver" ] || fail "refusing empty SemVer ${label} (raw: ${raw})"
  case "$validated_semver" in
    */* | *\\* | *..* | *[[:space:]]* )
      fail "refusing unsafe SemVer ${label}: ${validated_semver}"
      ;;
  esac
  if ! printf '%s\n' "$validated_semver" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*))?$'; then
    fail "refusing invalid SemVer ${label}: ${validated_semver}"
  fi
}

if [ -n "$requested_version" ]; then
  validate_semver_var "$requested_version" "MARROW_VERSION"
  requested_version="$validated_semver"
fi

# ANSI progress and Marrow cellular banner stay on stderr so `curl | sh` stays clean.
interactive=false
if [ -t 2 ] && [ "${TERM:-}" != "dumb" ]; then interactive=true; fi
reset="" bold="" muted="" accent="" green=""
if "$interactive" && [ -z "${NO_COLOR:-}" ]; then
  reset="$(printf '\033[0m')"
  bold="$(printf '\033[1m')"
  muted="$(printf '\033[2m')"
  accent="$(printf '\033[38;5;203m')"
  green="$(printf '\033[32m')"
fi

step() {
  if "$interactive"; then
    printf '\r\033[2K  %s%s%s' "$muted" "$1" "$reset" >&2
  else
    printf '  %s\n' "$1" >&2
  fi
}

if "$interactive"; then
  printf '\n' >&2
  printf '  %s   ╭───╮   ╭───╮  %s %sMarrow%s\n' "$accent" "$reset" "$bold" "$reset" >&2
  printf '  %s  ╭┤ ◉ ├───┤ ◉ ├╮ %s %smito · ribo · ribod%s\n' "$accent" "$reset" "$muted" "$reset" >&2
  printf '  %s  ╰┤   ├───┤   ├╯ %s %sLinux installer%s\n' "$accent" "$reset" "$muted" "$reset" >&2
  printf '  %s   ╰───╯   ╰───╯  %s\n\n' "$accent" "$reset" >&2
fi

case "$(uname -s)" in
  Linux) ;;
  *) fail "Marrow currently supports Linux only (detected: $(uname -s))" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) ;;
  *) fail "unsupported architecture $(uname -m); Linux x86_64 is required" ;;
esac

glibc_version="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '$1 == "glibc" { print $2 }')"
if [ -z "$glibc_version" ]; then
  glibc_version="$(LC_ALL=C ldd --version 2>/dev/null | awk 'NR == 1 && /GLIBC|GNU libc/ { print $NF }')"
fi
if [ -z "$glibc_version" ]; then
  step "Warning: could not detect host glibc. Marrow release binaries require glibc 2.38 or newer."
elif printf '%s\n' "$glibc_version" | awk -F. '{ exit !($1 < 2 || ($1 == 2 && $2 < 38)) }'; then
  step "Warning: detected glibc $glibc_version. Marrow release binaries require glibc 2.38 or newer and may fail to start. Upgrade your distribution or build from source."
fi

case "$channel" in
  stable | nightly) ;;
  *) fail "MARROW_CHANNEL must be stable or nightly (got: ${channel})" ;;
esac

if [ "$install_mode" = "tarball" ]; then
  command -v tar >/dev/null 2>&1 || fail "tar is required"
fi

if command -v sha256sum >/dev/null 2>&1; then
  checksum_file() { sha256sum < "$1" | cut -d' ' -f1 | tr 'A-F' 'a-f'; }
elif command -v shasum >/dev/null 2>&1; then
  checksum_file() { shasum -a 256 < "$1" | cut -d' ' -f1 | tr 'A-F' 'a-f'; }
else
  fail "sha256sum or shasum is required"
fi

backoff() {
  case "$1" in 408 | 429) ;; 4??) return 1 ;; esac
  [ "$2" -lt 4 ] && sleep "$((1 << ($2 - 1)))"
}

is_loopback_http_url() {
  case "$1" in
    http://127.0.0.1:* | http://127.0.0.1/* | http://127.0.0.1 | \
    http://localhost:* | http://localhost/* | http://localhost | \
    "http://[::1]:"* | "http://[::1]/"* | "http://[::1]" )
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

fetch() {
  url="$1"
  out="$2"
  accept="${3:-*/*}"
  https_only=1
  case "$url" in
    https://*)
      https_only=1
      ;;
    http://*)
      if is_loopback_http_url "$url"; then
        https_only=0
      else
        printf 'marrow install: refusing insecure non-HTTPS URL: %s\n' "$url" >&2
        return 1
      fi
      ;;
    *)
      printf 'marrow install: refusing unsupported URL scheme: %s\n' "$url" >&2
      return 1
      ;;
  esac

  if command -v curl >/dev/null 2>&1; then
    attempt=1
    while :; do
      code=0
      if [ "$https_only" -eq 1 ]; then
        status="$(curl -sSL --proto '=https' --proto-redir '=https' -H "Accept: ${accept}" -H "User-Agent: marrow-installer/0.1" -w '%{http_code}' "$url" -o "$out")" || code=$?
      else
        status="$(curl -sSL --proto '=http,https' --proto-redir '=http,https' -H "Accept: ${accept}" -H "User-Agent: marrow-installer/0.1" -w '%{http_code}' "$url" -o "$out")" || code=$?
      fi
      case "$code:$status" in 0:2??) return 0 ;; esac
      # Do not retry protocol/redirect blocks (e.g., HTTPS->HTTP downgrade) or malformed URLs.
      case "$code" in 1 | 3) break ;; esac
      backoff "$status" "$attempt" || break
      attempt=$((attempt + 1))
    done
    [ "$code" -eq 0 ] || return 1
    case "$status" in
      404) return 44 ;;
      *) printf 'GET %s returned HTTP %s\n' "$url" "$status" >&2; return 1 ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    if [ "$https_only" -eq 1 ]; then
      cur_url="$url"
      hops=0
      while :; do
        if wget -q --max-redirect=0 --server-response --header="Accept: ${accept}" --header="User-Agent: marrow-installer/0.1" "$cur_url" -O "$out" 2>"$out.headers"; then
          rm -f "$out.headers"
          return 0
        fi
        status_line="$(grep -E '^[[:space:]]*HTTP/[0-9.]+ [0-9]{3}' "$out.headers" 2>/dev/null | tail -n 1 || true)"
        w_status="$(printf '%s\n' "$status_line" | awk '{print $2}')"
        case "$w_status" in
          301 | 302 | 303 | 307 | 308)
            loc="$(grep -i '^[[:space:]]*Location:' "$out.headers" 2>/dev/null | tail -n 1 | sed -E 's/^[[:space:]]*[Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:[[:space:]]*//' | tr -d '\r')"
            rm -f "$out.headers"
            [ -n "$loc" ] || return 1
            hops=$((hops + 1))
            if [ "$hops" -gt 5 ]; then
              printf 'marrow install: too many redirects fetching %s\n' "$url" >&2
              return 1
            fi
            case "$loc" in
              https://*)
                cur_url="$loc"
                ;;
              /*)
                origin="$(printf '%s\n' "$cur_url" | sed -E 's#^(https://[^/]+).*#\1#')"
                cur_url="${origin}${loc}"
                ;;
              *)
                printf 'marrow install: refusing HTTPS to non-HTTPS redirect: %s\n' "$loc" >&2
                return 1
                ;;
            esac
            ;;
          404)
            rm -f "$out.headers"
            return 44
            ;;
          *)
            cat "$out.headers" >&2
            rm -f "$out.headers"
            return 1
            ;;
        esac
      done
    else
      if wget -q --server-response --header="Accept: ${accept}" --header="User-Agent: marrow-installer/0.1" "$url" -O "$out" 2>"$out.headers"; then
        rm -f "$out.headers"
        return 0
      fi
      if grep -q ' 404 ' "$out.headers" 2>/dev/null; then
        rm -f "$out.headers"
        return 44
      fi
      cat "$out.headers" >&2
      rm -f "$out.headers"
      return 1
    fi
  else
    fail "curl or wget is required"
  fi
}

# Pure POSIX awk extractor for latest-linux.json (handles compact or pretty JSON).
# Prints tab-free key=value lines for: version, tarball_url, tarball_sha256,
# tarball_size, appimage_url, appimage_sha256, appimage_size.
parse_manifest_field() {
  manifest_file="$1"
  target_section="$2"
  target_key="$3"
  awk -v want_sec="$target_section" -v want_key="$target_key" '
    function unescape(s) {
      gsub(/\\"/, "\"", s)
      gsub(/\\\//, "/", s)
      gsub(/\\\\/, "\\", s)
      return s
    }
    BEGIN {
      txt = ""
    }
    {
      txt = txt "\n" $0
    }
    END {
      n = length(txt)
      i = 1
      depth = 0
      sec = ""
      sec_depth = 0
      expect_val = 0
      cur_key = ""
      while (i <= n) {
        c = substr(txt, i, 1)
        if (c ~ /[ \t\r\n,:]/) {
          i++
          continue
        }
        if (c == "{") {
          depth++
          if (expect_val && depth == 2) {
            sec = cur_key
            sec_depth = depth
            expect_val = 0
          }
          i++
          continue
        }
        if (c == "}") {
          if (depth == sec_depth) {
            sec = ""
            sec_depth = 0
          }
          depth--
          expect_val = 0
          i++
          continue
        }
        if (c == "\"") {
          j = i + 1
          val = ""
          while (j <= n) {
            ch = substr(txt, j, 1)
            if (ch == "\\" && j < n) {
              val = val ch substr(txt, j + 1, 1)
              j += 2
              continue
            }
            if (ch == "\"") break
            val = val ch
            j++
          }
          val = unescape(val)
          i = j + 1
          # Peek ahead past whitespace to see if ":" follows (object key)
          k = i
          while (k <= n && substr(txt, k, 1) ~ /[ \t\r\n]/) k++
          if (substr(txt, k, 1) == ":") {
            cur_key = val
            expect_val = 1
          } else if (expect_val) {
            if (want_sec == "" && depth == 1 && cur_key == want_key) {
              print val
              exit 0
            }
            if (want_sec != "" && depth == 2 && sec == want_sec && cur_key == want_key) {
              print val
              exit 0
            }
            expect_val = 0
          }
          continue
        }
        # Unquoted token: number, true, false, null
        j = i
        while (j <= n && substr(txt, j, 1) !~ /[ \t\r\n,}\]]/) j++
        tok = substr(txt, i, j - i)
        i = j
        if (expect_val) {
          if (tok != "null") {
            if (want_sec == "" && depth == 1 && cur_key == want_key) {
              print tok
              exit 0
            }
            if (want_sec != "" && depth == 2 && sec == want_sec && cur_key == want_key) {
              print tok
              exit 0
            }
          }
          expect_val = 0
        }
      }
    }
  ' "$manifest_file"
}

atomic_symlink() {
  target="$1"
  link_path="$2"
  tmp_link="${link_path}.tmp.$$"
  rm -f "$tmp_link"
  ln -s "$target" "$tmp_link"
  if ! mv -Tf "$tmp_link" "$link_path" 2>/dev/null; then
    rm -f "$link_path"
    mv -f "$tmp_link" "$link_path"
  fi
}

verify_sha256() {
  file_path="$1"
  expected_raw="$2"
  label="$3"
  expected="$(printf '%s' "$expected_raw" | tr 'A-F' 'a-f')"
  case "$expected" in
    *[!0-9a-f]*|"") fail "invalid expected SHA-256 for ${label}" ;;
  esac
  [ "${#expected}" -eq 64 ] || fail "invalid expected SHA-256 length for ${label}"
  actual="$(checksum_file "$file_path")"
  [ "$actual" = "$expected" ] || fail "SHA-256 checksum mismatch for ${label} (expected ${expected}, got ${actual})"
}

install_desktop() {
  icon_dir="$xdg_data_home/icons/hicolor/scalable/apps"
  mkdir -p "$xdg_data_home/applications" "$icon_dir"
  if [ -f "$2" ]; then
    cp "$2" "$icon_dir/ribo.svg"
  else
    # Keep the release icon available without executing or mounting the AppImage.
    cat > "$icon_dir/ribo.svg" <<'EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="28" fill="#111318"/>
  <circle cx="64" cy="64" r="42" fill="none" stroke="#e25845" stroke-width="8"/>
  <circle cx="64" cy="64" r="22" fill="#e25845" opacity="0.22"/>
  <circle cx="64" cy="64" r="11" fill="#f3f5f8"/>
  <circle cx="94" cy="36" r="7" fill="#e8b85c"/>
  <circle cx="34" cy="92" r="7" fill="#5cc4c0"/>
</svg>
EOF
  fi

  # Escape both the desktop string and its quoted Exec argument.
  desktop_exec="$(printf '%s' "$1" | sed 's/\\/\\\\\\\\/g; s/["`$]/\\\\&/g; s/%/%%/g')"
  cat > "${xdg_data_home}/applications/ribo.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Ribo
GenericName=Marrow AI Workspace
Comment=Native Wayland + Vulkan AI coding workspace
Exec="$desktop_exec" %U
Icon=ribo
Terminal=false
Categories=Development;IDE;Utility;
MimeType=x-scheme-handler/com.earendil.pi-roam;
StartupWMClass=com.earendil.pi-roam
EOF

  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$xdg_data_home/applications" ||
      step "Warning: could not refresh the desktop database for Ribo links."
  fi
}

# Resolve latest-linux.json URL
manifest_url=""
if [ -n "$update_url" ]; then
  manifest_url="$update_url"
elif [ -n "$release_base_url" ]; then
  base_clean="${release_base_url%/}"
  if [ -n "$requested_version" ]; then
    manifest_url="${base_clean}/v${requested_version}/latest-linux.json"
  elif [ "$channel" = "nightly" ]; then
    manifest_url="${base_clean}/nightly/latest-linux.json"
  else
    manifest_url="${base_clean}/latest-linux.json"
  fi
else
  if [ -n "$requested_version" ]; then
    manifest_url="${default_download_base}/v${requested_version}/latest-linux.json"
  elif [ "$channel" = "nightly" ]; then
    manifest_url="${default_download_base}/nightly/latest-linux.json"
  else
    manifest_url="${default_latest_manifest}"
  fi
fi

work_tmp="$(mktemp -d "${TMPDIR:-/tmp}/marrow-install.XXXXXX")"
cleanup() {
  rm -rf "$work_tmp"
}
trap cleanup EXIT
trap 'printf "\n" >&2; exit 130' INT
trap 'printf "\n" >&2; exit 143' TERM

step "Fetching Marrow release manifest..."
manifest_file="${work_tmp}/latest-linux.json"
fetch_rc=0
fetch "$manifest_url" "$manifest_file" "application/json" || fetch_rc=$?
if [ "$fetch_rc" -eq 44 ] && [ -n "$release_base_url" ] && [ -n "$requested_version" ]; then
  # Allow flat mirror servers serving latest-linux.json at root.
  fetch_rc=0
  fetch "${release_base_url%/}/latest-linux.json" "$manifest_file" "application/json" || fetch_rc=$?
fi
[ "$fetch_rc" -eq 0 ] || fail "could not download release manifest from ${manifest_url}"

version="$(parse_manifest_field "$manifest_file" "" "version")"
[ -n "$version" ] || fail "release manifest is missing version"
validate_semver_var "$version" "version in manifest"
version="$validated_semver"

if [ -n "$requested_version" ] && [ "$version" != "$requested_version" ]; then
  fail "manifest version (${version}) does not match requested MARROW_VERSION (${requested_version})"
fi

if [ "$install_mode" = "appimage" ]; then
  asset_url="$(parse_manifest_field "$manifest_file" "appimage" "url")"
  asset_sha="$(parse_manifest_field "$manifest_file" "appimage" "sha256")"
  asset_size="$(parse_manifest_field "$manifest_file" "appimage" "size")"
  [ -n "$asset_url" ] || fail "release ${version} does not include an AppImage asset"
  [ -n "$asset_sha" ] || fail "release ${version} AppImage entry is missing sha256"

  mkdir -p "$apps_dir" "$bin_dir"
  appimage_dest="${apps_dir}/Ribo.AppImage"
  appimage_tmp="${apps_dir}/.Ribo.AppImage.tmp.$$"
  trap 'rm -f "$appimage_tmp"; cleanup' EXIT

  step "Downloading Ribo ${version} AppImage..."
  fetch "$asset_url" "$appimage_tmp" "application/octet-stream" || fail "could not download ${asset_url}"

  step "Verifying SHA-256 checksum..."
  if [ -n "$asset_size" ]; then
    actual_size="$(wc -c < "$appimage_tmp" | tr -d '[:space:]')"
    [ "$actual_size" = "$asset_size" ] || fail "AppImage size mismatch (expected ${asset_size}, got ${actual_size})"
  fi
  verify_sha256 "$appimage_tmp" "$asset_sha" "Ribo-${version}.AppImage"

  chmod 0755 "$appimage_tmp"
  mv -f "$appimage_tmp" "$appimage_dest"
  trap cleanup EXIT

  step "Installing .desktop launcher and CLI shims..."
  install_desktop "$appimage_dest" ""

  quoted_target="$(printf '%s' "$appimage_dest" | sed "s/'/'\\\\''/g")"
  quoted_bin="$(printf '%s' "$bin_dir" | sed "s/'/'\\\\''/g")"
  write_shim() {
    shim_name="$1"
    shim_dest="${bin_dir}/${shim_name}"
    shim_tmp="${bin_dir}/.${shim_name}.tmp.$$"
    printf "#!/bin/sh\nMARROW_BIN_DIR='%s' MARROW_APPIMAGE_ENTRYPOINT=%s exec '%s' \"\$@\"\n" \
      "$quoted_bin" "$shim_name" "$quoted_target" > "$shim_tmp"
    chmod 0755 "$shim_tmp"
    mv -f "$shim_tmp" "$shim_dest"
  }

  write_shim marrow
  write_shim ribo
  write_shim mito
  write_shim ribod

  if "$interactive"; then printf '\r\033[2K' >&2; fi
  printf '  %sInstalled Marrow %s (AppImage)%s\n' "$green" "$version" "$reset" >&2
  printf '    AppImage: %s\n' "$appimage_dest" >&2
  printf '    Commands: %s/{marrow,ribo,mito,ribod}\n\n' "$bin_dir" >&2
  installed_marrow=true
else
  asset_url="$(parse_manifest_field "$manifest_file" "tarball" "url")"
  asset_sha="$(parse_manifest_field "$manifest_file" "tarball" "sha256")"
  asset_size="$(parse_manifest_field "$manifest_file" "tarball" "size")"
  [ -n "$asset_url" ] || fail "release ${version} does not include a tarball asset"
  [ -n "$asset_sha" ] || fail "release ${version} tarball entry is missing sha256"

  versions_dir="${marrow_home}/versions"
  mkdir -p "$versions_dir" "$bin_dir"
  staging="$(mktemp -d "${versions_dir}/.staging-${version}-XXXXXX")"
  trap 'rm -rf "$staging"; cleanup' EXIT

  archive_path="${staging}/release.tar.gz"
  step "Downloading Marrow ${version}..."
  fetch "$asset_url" "$archive_path" "application/octet-stream" || fail "could not download ${asset_url}"

  step "Verifying SHA-256 checksum..."
  if [ -n "$asset_size" ]; then
    actual_size="$(wc -c < "$archive_path" | tr -d '[:space:]')"
    [ "$actual_size" = "$asset_size" ] || fail "tarball size mismatch (expected ${asset_size}, got ${actual_size})"
  fi
  verify_sha256 "$archive_path" "$asset_sha" "marrow-v${version}.tar.gz"

  step "Extracting Marrow ${version}..."
  unpacked="${staging}/unpacked"
  mkdir -p "$unpacked"
  tar -xzf "$archive_path" -C "$unpacked"

  src_root=""
  if [ -d "${unpacked}/bin" ]; then
    src_root="$unpacked"
  else
    for cand in "${unpacked}"/*; do
      if [ -d "${cand}/bin" ]; then
        src_root="$cand"
        break
      fi
    done
  fi
  [ -n "$src_root" ] || fail "archive is missing bin/ directory"

  for req_bin in mito ribo ribod; do
    [ -f "${src_root}/bin/${req_bin}" ] || fail "archive is missing required binary: bin/${req_bin}"
    chmod 0755 "${src_root}/bin/${req_bin}"
  done
  for b in "${src_root}"/bin/*; do
    if [ -f "$b" ]; then
      chmod 0755 "$b"
    fi
  done

  [ -n "$version" ] || fail "refusing empty version before installing"
  target_dir="${versions_dir}/${version}"
  case "$target_dir" in
    "" | "/" | "$versions_dir" | "${versions_dir}/" | */ )
      fail "refusing unsafe target directory: ${target_dir}"
      ;;
  esac
  [ "$target_dir" != "$versions_dir" ] || fail "refusing to overwrite versions directory: ${target_dir}"
  rm -rf "$target_dir"
  mv "$src_root" "$target_dir"
  rm -rf "$staging"
  trap cleanup EXIT

  step "Activating Marrow ${version}..."
  atomic_symlink "versions/${version}" "${marrow_home}/current"

  for cmd_name in marrow mito ribo ribod; do
    if [ -e "${target_dir}/bin/${cmd_name}" ]; then
      atomic_symlink "${marrow_home}/current/bin/${cmd_name}" "${bin_dir}/${cmd_name}"
    fi
  done

  install_desktop "$bin_dir/ribo" "$target_dir/share/icons/hicolor/scalable/apps/ribo.svg"

  if "$interactive"; then printf '\r\033[2K' >&2; fi
  printf '  %sInstalled Marrow %s%s\n' "$green" "$version" "$reset" >&2
  printf '    Home:     %s/current -> versions/%s\n' "$marrow_home" "$version" >&2
  if [ -e "${target_dir}/bin/marrow" ]; then
    installed_marrow=true
    printf '    Commands: %s/{marrow,mito,ribo,ribod}\n\n' "$bin_dir" >&2
  else
    installed_marrow=false
    printf '    Commands: %s/{mito,ribo,ribod}\n\n' "$bin_dir" >&2
  fi
fi

# Print clean PATH hint if bin_dir is not yet on PATH.
case ":${PATH}:" in
  *":${bin_dir}:"* | *":${bin_dir}/:"*)
    if "${installed_marrow:-false}"; then
      printf '  Run %smarrow doctor%s (stack), %smito%s (CLI), %sribo%s (desktop), or %sribod%s (daemon).\n\n' "$bold" "$reset" "$bold" "$reset" "$bold" "$reset" "$bold" "$reset" >&2
    else
      printf '  Run %smito%s (CLI), %sribo%s (desktop), or %sribod%s (daemon).\n\n' "$bold" "$reset" "$bold" "$reset" "$bold" "$reset" >&2
    fi
    ;;
  *)
    path_display="$bin_dir"
    case "$bin_dir" in "$HOME"/*) path_display="\$HOME${bin_dir#"$HOME"}" ;; esac
    shell_base="${SHELL:-}"
    shell_base="${shell_base##*/}"
    printf '  %s is not on your PATH yet. Add it with:\n\n' "$bin_dir" >&2
    case "$shell_base" in
      zsh)
        printf '    printf '\''\\nexport PATH="%s:$PATH"\\n'\'' >> ~/.zshrc\n\n' "$path_display" >&2
        ;;
      fish)
        printf '    fish_add_path %s\n\n' "$path_display" >&2
        ;;
      *)
        printf '    printf '\''\\nexport PATH="%s:$PATH"\\n'\'' >> ~/.bashrc\n\n' "$path_display" >&2
        ;;
    esac
    ;;
esac
