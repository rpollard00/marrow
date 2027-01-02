#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
rev=d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb
bun=${PI_BUN_BIN:-bun}
mkdir -p build
src=${PI_ROAM_SOURCE:-/tmp/upstream-pi-ref}
if [[ ! -d "$src" && -z "${PI_ROAM_SOURCE:-}" ]]; then
    src=build/pi-upstream.git
    [[ -d "$src" ]] || git init --bare "$src"
    git -C "$src" cat-file -e "$rev^{commit}" 2>/dev/null ||
        git -C "$src" fetch --depth=1 https://github.com/earendil-works/pi.git "$rev"
fi
work=$(mktemp -d "$root/build/roam.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
# Archive the pinned tree, never the checkout's local changes or dependencies.
git -C "$src" archive "$rev" | tar -xf - -C "$work"
cp web/roam-ui/bun.lock scripts/build-roam-web.ts "$work/"
cp -R web/roam-ui/labs "$work/apps/roam/plugins/marrow-labs"
cp -R web/roam-ui/brand/home/. "$work/apps/roam/plugins/home/"
public="$work/apps/roam/src/web/public"
cp web/roam-ui/brand/manifest.webmanifest "$public/"
cp assets/ribo-favicon.svg "$public/icons/favicon.svg"
cp assets/icons/{apple-touch-icon,icon-192,icon-512}.png "$public/icons/"
cd "$work"
"$bun" "$root/web/roam-ui/brand/apply.ts"
"$bun" install --frozen-lockfile --ignore-scripts
ln -s ../.. apps/roam/node_modules/@earendil-works/pi-roam
"$bun" --conditions=source build-roam-web.ts
rm -rf "$root/build/roam-web"
mv out "$root/build/roam-web"
