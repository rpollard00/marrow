#!/usr/bin/env bash
# Zero-GitHub-Actions automated release daemon for Marrow (runs on pal9000).
#
# Drives unattended stable (tag-triggered) and rolling nightly releases in an
# isolated git clone under ~/.cache/marrow-release/repo (never touches your
# active working directory). Every release is gated by:
#   1. Full 29-package local CI + live binary parity (`./scripts/ci.sh --all --parity`)
#   2. Portable multi-container build (`./scripts/release.sh`: Ubuntu 24.04 GLIBC 2.39
#      mito/ribod + Arch Wayland/Vulkan/WPE 2.54 ribo + Ribo.AppImage)
#   3. Clean-container multi-distro & Wayland GUI verification matrix
#      (`ubuntu:24.04`, `archlinux:latest`, `fedora:latest`, headless Wayland `cage`)
#   4. Publication to GitHub Releases via `gh` ONLY if every gate is green.
#
# Usage:
#   ./scripts/release-daemon.sh --tags              # Publish any new vX.Y.Z tags
#   ./scripts/release-daemon.sh --nightly           # Update rolling nightly if main moved
#   ./scripts/release-daemon.sh --all               # Run --tags then --nightly
#   ./scripts/release-daemon.sh --nightly --force   # Force nightly even if SHA unchanged
#   ./scripts/release-daemon.sh --all --dry-run     # Show what would be built/published
set -euo pipefail

REPO="${MARROW_REPO:-rpollard00/marrow}"
REMOTE_URL="${MARROW_REMOTE_URL:-git@github.com:${REPO}.git}"
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/marrow-release"
STATE_ROOT="${XDG_STATE_HOME:-$HOME/.local/state}/marrow-release"
WORK_REPO="${CACHE_ROOT}/repo"
LOG_DIR="${STATE_ROOT}/logs"
LOCK_FILE="${STATE_ROOT}/daemon.lock"
PUBLISHED_TAGS_FILE="${STATE_ROOT}/published-tags.txt"
FAILED_REFS_FILE="${STATE_ROOT}/failed-refs.txt"
LAST_NIGHTLY_SHA_FILE="${STATE_ROOT}/last-nightly.sha"

DO_TAGS=0
DO_NIGHTLY=0
FORCE=0
DRY_RUN=0
SKIP_CI=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --tags) DO_TAGS=1; shift ;;
        --nightly) DO_NIGHTLY=1; shift ;;
        --all) DO_TAGS=1; DO_NIGHTLY=1; shift ;;
        --force) FORCE=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        --skip-ci) SKIP_CI=1; shift ;;
        -h|--help)
            sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "release-daemon.sh: unknown option: $1" >&2
            exit 2
            ;;
    esac
done

if [ "$DO_TAGS" -eq 0 ] && [ "$DO_NIGHTLY" -eq 0 ]; then
    DO_TAGS=1
fi

mkdir -p "$CACHE_ROOT" "$STATE_ROOT" "$LOG_DIR"
touch "$PUBLISHED_TAGS_FILE" "$FAILED_REFS_FILE"

# Prevent overlapping timer runs cleanly.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
    echo "[release-daemon] Another release run is already active; exiting."
    exit 0
fi

log() {
    printf '[release-daemon %s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

command -v git >/dev/null 2>&1 || { echo "release-daemon: git is required" >&2; exit 1; }
command -v gh >/dev/null 2>&1 || { echo "release-daemon: gh CLI is required" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "release-daemon: docker is required" >&2; exit 1; }

ensure_repo() {
    if [ ! -d "${WORK_REPO}/.git" ]; then
        log "Cloning isolated release repo into ${WORK_REPO}..."
        git clone "$REMOTE_URL" "$WORK_REPO"
    fi
    git -C "$WORK_REPO" remote set-url origin "$REMOTE_URL"
    git -C "$WORK_REPO" fetch --prune --tags origin
}

is_strict_semver_tag() {
    printf '%s\n' "$1" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?$'
}

ref_previously_failed() {
    local key="$1"
    [ "$FORCE" -eq 0 ] && grep -Fxq "$key" "$FAILED_REFS_FILE"
}

record_failed_ref() {
    local key="$1"
    if ! grep -Fxq "$key" "$FAILED_REFS_FILE"; then
        printf '%s\n' "$key" >> "$FAILED_REFS_FILE"
    fi
}

clear_failed_ref() {
    local key="$1"
    if grep -Fxq "$key" "$FAILED_REFS_FILE"; then
        grep -Fxv "$key" "$FAILED_REFS_FILE" > "${FAILED_REFS_FILE}.tmp" || true
        mv "${FAILED_REFS_FILE}.tmp" "$FAILED_REFS_FILE"
    fi
}

generate_notes() {
    local target_ref="$1"
    local prev_tag="$2"
    local heading="$3"
    local notes_out="$4"
    {
        printf '## %s\n\n' "$heading"
        if [ -n "$prev_tag" ] && git -C "$WORK_REPO" rev-parse --verify "${prev_tag}^{commit}" >/dev/null 2>&1; then
            printf 'Changes since `%s`:\n\n' "$prev_tag"
            git -C "$WORK_REPO" log --no-merges --pretty='- %s (`%h`)' "${prev_tag}..${target_ref}" | head -n 60
        else
            git -C "$WORK_REPO" log --no-merges -n 20 --pretty='- %s (`%h`)' "${target_ref}"
        fi
        printf '\nBuilt and verified automatically on pal9000 across Ubuntu 24.04, Ubuntu 26.04, Arch/CachyOS, Fedora, and headless Wayland.\n'
    } > "$notes_out"
}

run_release_pipeline() {
    local ref="$1"
    local version="$2"
    local channel="$3"
    local notes_file="$4"
    local stamp
    stamp="$(date -u +%Y%m%d-%H%M%S)"
    local log_file="${LOG_DIR}/${channel}-${version}-${stamp}.log"

    log "Starting ${channel} release pipeline for v${version} (${ref}); log -> ${log_file}"
    if [ "$DRY_RUN" -eq 1 ]; then
        log "[dry-run] Would checkout ${ref}, run ci.sh --all --parity, and release.sh --version ${version} --channel ${channel} --publish"
        return 0
    fi

    {
        set -euo pipefail
        cd "$WORK_REPO"
        git reset --hard
        git clean -fdx -e dist
        git checkout --detach "$ref"

        export MARROW_BLOOD_CACHE_DIR="${MARROW_BLOOD_CACHE_DIR:-$HOME/.cache/blood-release}"
        if [ "$SKIP_CI" -eq 0 ]; then
            echo "=== [1/2] Full 29-package CI + live binary parity ==="
            ./scripts/ci.sh --all --parity
        fi

        echo "=== [2/2] Build + Multi-Distro Container Matrix + Publish ==="
        rm -rf dist
        ./scripts/release.sh \
            --version "$version" \
            --channel "$channel" \
            --notes-file "$notes_file" \
            --publish
    } >"$log_file" 2>&1
}

ensure_repo

# 1. Stable tag watcher: publish any vX.Y.Z tag that does not yet have a GitHub Release.
if [ "$DO_TAGS" -eq 1 ]; then
    mapfile -t SEMVER_TAGS < <(
        git -C "$WORK_REPO" tag -l 'v*' --sort=version:refname | while IFS= read -r t; do
            is_strict_semver_tag "$t" && printf '%s\n' "$t"
        done
    )

    prev_tag=""
    for tag in "${SEMVER_TAGS[@]}"; do
        if grep -Fxq "$tag" "$PUBLISHED_TAGS_FILE"; then
            prev_tag="$tag"
            continue
        fi
        if gh release view "$tag" --repo "$REPO" >/dev/null 2>&1; then
            printf '%s\n' "$tag" >> "$PUBLISHED_TAGS_FILE"
            prev_tag="$tag"
            continue
        fi

        tag_sha="$(git -C "$WORK_REPO" rev-parse "${tag}^{commit}")"
        fail_key="tag:${tag}:${tag_sha}"
        if ref_previously_failed "$fail_key"; then
            log "Skipping previously failed ${tag} (${tag_sha:0:7}); clear ${FAILED_REFS_FILE} or pass --force to retry."
            prev_tag="$tag"
            continue
        fi

        ver="${tag#v}"
        notes_tmp="$(mktemp "${STATE_ROOT}/notes-XXXXXX.md")"
        generate_notes "$tag" "$prev_tag" "Marrow ${tag}" "$notes_tmp"
        if run_release_pipeline "$tag" "$ver" "stable" "$notes_tmp"; then
            rm -f "$notes_tmp"
            clear_failed_ref "$fail_key"
            if [ "$DRY_RUN" -eq 0 ]; then
                printf '%s\n' "$tag" >> "$PUBLISHED_TAGS_FILE"
                log "SUCCESS: published stable release ${tag}"
            fi
        else
            rm -f "$notes_tmp"
            record_failed_ref "$fail_key"
            log "ERROR: stable release ${tag} failed (see ${LOG_DIR}/)"
            exit 1
        fi
        prev_tag="$tag"
    done
    log "Tag check complete (${#SEMVER_TAGS[@]} SemVer tag(s) scanned)."
fi

# 2. Rolling nightly channel: publish when origin/main advances past last-nightly.sha.
if [ "$DO_NIGHTLY" -eq 1 ]; then
    main_sha="$(git -C "$WORK_REPO" rev-parse origin/main)"
    last_sha=""
    [ -f "$LAST_NIGHTLY_SHA_FILE" ] && last_sha="$(tr -d '[:space:]' < "$LAST_NIGHTLY_SHA_FILE")"

    if [ "$FORCE" -eq 0 ] && [ "$main_sha" = "$last_sha" ]; then
        log "Nightly up to date at origin/main (${main_sha:0:7}); nothing to build."
    else
        fail_key="nightly:${main_sha}"
        if ref_previously_failed "$fail_key"; then
            log "Skipping previously failed nightly ${main_sha:0:7}; pass --force to retry."
        else
            latest_tag="$(git -C "$WORK_REPO" tag -l 'v*' --sort=version:refname | while IFS= read -r t; do is_strict_semver_tag "$t" && printf '%s\n' "$t"; done | tail -n 1 || true)"
            base_ver="${latest_tag#v}"
            [ -n "$base_ver" ] || base_ver="0.1.0"
            base_core="${base_ver%%-*}"
            # Bump patch by 1 for nightly SemVer ordering above the latest stable tag (e.g. 0.1.1 -> 0.1.2-nightly.YYYYMMDD.g<sha>)
            IFS='.' read -r maj min pat <<EOF
$base_core
EOF
            next_pat=$((pat + 1))
            nightly_ver="${maj}.${min}.${next_pat}-nightly.$(date -u +%Y%m%d).g${main_sha:0:7}"

            notes_tmp="$(mktemp "${STATE_ROOT}/notes-XXXXXX.md")"
            generate_notes "origin/main" "$latest_tag" "Marrow Nightly v${nightly_ver}" "$notes_tmp"
            if run_release_pipeline "origin/main" "$nightly_ver" "nightly" "$notes_tmp"; then
                rm -f "$notes_tmp"
                clear_failed_ref "$fail_key"
                if [ "$DRY_RUN" -eq 0 ]; then
                    printf '%s\n' "$main_sha" > "$LAST_NIGHTLY_SHA_FILE"
                    log "SUCCESS: published nightly v${nightly_ver} (${main_sha:0:7})"
                fi
            else
                rm -f "$notes_tmp"
                record_failed_ref "$fail_key"
                log "ERROR: nightly v${nightly_ver} failed (see ${LOG_DIR}/)"
                exit 1
            fi
        fi
    fi
fi
