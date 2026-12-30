# Pi Roam for Marrow

Run `./scripts/build-roam-web.sh` from the repository root with Git, tar and
Bun (tested with 1.3.14). The release script runs the same build. Set
`PI_BUN_BIN` to select a Bun executable.

The build takes a Git archive of the commit in
[the notices](../../THIRD_PARTY_NOTICES.md). Set `PI_ROAM_SOURCE` to a Git
repository containing that commit. By default it uses `/tmp/upstream-pi-ref`
when present, otherwise it fetches the commit into `build/pi-upstream.git`.
For an offline build, keep the source repository and the Bun package cache
from a successful build. The frozen install skips dependency scripts.

The build adds the Labs preference to the upstream plugins, then writes the
page, scripts, fonts and manifest to `build/roam-web/`. Restart `ribod` to
pick up a new bundle. Pass `--web-dir` to select a specific build. Release
packages install the same files under `share/marrow/roam-web/`.

When updating Pi, refresh the lockfile from the new archive, check the page
helper extraction and facet count, and compare the Chord versions, fingerprints,
grants and member order with `pkg/ribod/roam_wire_objects.blood`.
