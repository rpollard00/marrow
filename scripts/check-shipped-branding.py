#!/usr/bin/env python3
"""Check shipped/compiled Marrow & Ribo user-facing artifacts for leaked upstream branding.

Verifies only shipped user-facing artifacts (not repository dev docs or upstream
parity tests):
  - Repo shipped sources: assets/ribo.svg, assets/ribo-favicon.svg (if present),
    packaging/*.desktop, web/roam-ui/brand/manifest.webmanifest.
  - Extra desktop files passed via --desktop FILE (e.g. extracted release tarball).
  - Compiled web bundle directory (--web-dir DIR, or build/roam-web when present):
    index.html, manifest.webmanifest, sw.js, icons/favicon.svg, manifest.json,
    and _chord/web/plugin/*.js.

Enforces:
  1. Zero radius.*.js plugin facets on disk or in manifest.json (and zero
     radius / pi.radius entries in manifest.json plugins.rows).
  2. Zero leaked user-facing upstream strings ("Pi Roam", "Build your Pi",
     "Configure your Pi", "Shipped with Pi Roam", "Sign in with Radius",
     "StartupWMClass=com.earendil.pi-roam") after scrubbing allowlisted
     internal Wire v6 / route / scheme / package contract IDs.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

ALLOWLIST_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"@earendil-works/pi-roam"),
    re.compile(r"/_pi-roam/[A-Za-z0-9._/\-]*"),
    re.compile(r"x-scheme-handler/com\.earendil\.pi-roam(?:\.dev)?"),
    re.compile(r"com\.earendil\.pi-roam(?:\.dev)?://"),
    re.compile(r"data-pi-roam-signed-out"),
    re.compile(r"pi-roam-app-"),
    re.compile(r"pi-roam-plugin"),
    re.compile(r"\bpi\.json\b"),
    re.compile(r"\bpi\.[A-Za-z0-9._-]+"),
)

BANNED_STRINGS: tuple[str, ...] = (
    "Pi Roam",
    "Build your Pi",
    "Configure your Pi",
    "Shipped with Pi Roam",
    "Sign in with Radius",
    "StartupWMClass=com.earendil.pi-roam",
)

RADIUS_ASSET_RE = re.compile(r"(?:^|/)radius\.[^/]*\.js$")


def scrub_allowlisted(text: str) -> str:
    scrubbed = text
    for pat in ALLOWLIST_PATTERNS:
        scrubbed = pat.sub("", scrubbed)
    return scrubbed


def label_for(path: pathlib.Path) -> str:
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def check_text_file(path: pathlib.Path, errors: list[str]) -> None:
    raw = path.read_text(encoding="utf-8", errors="replace")
    scrubbed = scrub_allowlisted(raw)
    for needle in BANNED_STRINGS:
        count = scrubbed.count(needle)
        if count:
            idx = scrubbed.find(needle)
            snippet = scrubbed[max(0, idx - 40) : min(len(scrubbed), idx + len(needle) + 40)]
            snippet = " ".join(snippet.split())
            errors.append(
                f"{label_for(path)}: forbidden user-facing branding {needle!r} (x{count}): ...{snippet}..."
            )


def check_repo_artifacts(errors: list[str]) -> int:
    checked = 0
    for rel in (
        "assets/ribo.svg",
        "assets/ribo-favicon.svg",
        "web/roam-ui/brand/manifest.webmanifest",
    ):
        path = ROOT / rel
        if path.is_file():
            check_text_file(path, errors)
            checked += 1

    packaging_dir = ROOT / "packaging"
    if packaging_dir.is_dir():
        for desktop in sorted(packaging_dir.glob("*.desktop")):
            if desktop.is_file():
                check_text_file(desktop, errors)
                checked += 1
    return checked


def check_manifest_json(manifest_path: pathlib.Path, errors: list[str]) -> None:
    try:
        doc = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        errors.append(f"{label_for(manifest_path)}: invalid JSON ({exc})")
        return

    plugins = doc.get("plugins")
    if isinstance(plugins, dict):
        rows = plugins.get("rows")
        if isinstance(rows, list):
            for row in rows:
                if not isinstance(row, dict):
                    continue
                plugin_id = row.get("plugin")
                manifest_meta = row.get("manifest")
                manifest_name = manifest_meta.get("name") if isinstance(manifest_meta, dict) else None
                if plugin_id == "radius" or manifest_name == "pi.radius":
                    errors.append(
                        f"{label_for(manifest_path)}: forbidden radius plugin entry in plugins.rows "
                        f"(plugin={plugin_id!r}, manifest.name={manifest_name!r})"
                    )

    assets = doc.get("assets")
    if isinstance(assets, list):
        for asset in assets:
            if isinstance(asset, str) and RADIUS_ASSET_RE.search(asset):
                errors.append(
                    f"{label_for(manifest_path)}: forbidden radius facet asset {asset!r}"
                )

    check_text_file(manifest_path, errors)


def check_web_dir(web_dir: pathlib.Path, errors: list[str]) -> int:
    checked = 0
    for rel in (
        "index.html",
        "manifest.webmanifest",
        "sw.js",
        "icons/favicon.svg",
    ):
        path = web_dir / rel
        if path.is_file():
            check_text_file(path, errors)
            checked += 1

    manifest_json = web_dir / "manifest.json"
    if manifest_json.is_file():
        check_manifest_json(manifest_json, errors)
        checked += 1

    plugin_dir = web_dir / "_chord" / "web" / "plugin"
    if plugin_dir.is_dir():
        for radius_js in sorted(plugin_dir.glob("radius.*.js")):
            errors.append(
                f"{label_for(radius_js)}: forbidden radius plugin facet chunk present in shipped bundle"
            )
        for js_file in sorted(plugin_dir.glob("*.js")):
            if js_file.is_file():
                check_text_file(js_file, errors)
                checked += 1
    return checked


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--web-dir",
        type=pathlib.Path,
        default=None,
        help="Path to compiled roam-web directory (defaults to build/roam-web if present)",
    )
    parser.add_argument(
        "--desktop",
        action="append",
        type=pathlib.Path,
        default=[],
        help="Extra .desktop file(s) to check (repeatable, e.g. extracted release tarball)",
    )
    args = parser.parse_args(argv)

    errors: list[str] = []
    checked = check_repo_artifacts(errors)

    for desktop in args.desktop:
        if not desktop.is_file():
            errors.append(f"{desktop}: missing --desktop file")
        else:
            check_text_file(desktop, errors)
            checked += 1

    web_dir: pathlib.Path | None
    if args.web_dir is not None:
        web_dir = args.web_dir.resolve()
        if not web_dir.is_dir():
            errors.append(f"{args.web_dir}: --web-dir does not exist or is not a directory")
            web_dir = None
    else:
        default_web = ROOT / "build" / "roam-web"
        web_dir = default_web if default_web.is_dir() else None

    if web_dir is not None:
        checked += check_web_dir(web_dir, errors)

    if errors:
        print("[branding] FAIL:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    web_note = str(web_dir) if web_dir is not None else "no web-dir present"
    print(f"[branding] PASS ({checked} files checked, {web_note}, 0 violations)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
