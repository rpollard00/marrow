# Marrow

Blood 0.0.26 native Linux monorepo: `mito` (1:1 Pi 1.12.0 CLI/TUI/RPC), `cyto` (crash-safe SQLite WAL durable runtime), `ribo` (Wayland + Vulkan 1.4 + WPE WebKit 2.54 desktop app), and `ribod` (Pi Roam daemon + Wire v6 `chord.sock` + threads).

## Fast local CI gate

Run `./scripts/ci.sh` before every push (installed as `.git/hooks/pre-push` via `./scripts/install-hooks.sh`):
- Runs pre-test safety guardrails ([scripts/check-guardrails.py](scripts/check-guardrails.py)) + incremental Blood K2 `check` / zero-warning `lint` / `test` across changed packages and reverse dependents.
- Full 29-package sweep: `./scripts/ci.sh --all --parity`.
- Encode behavioral contracts, regressions, and architecture invariants as Blood tests first (see `marrow-testing`), not prose or Python regexes.

## Mako Self-Verification & Single Integrator Workflow

- **Always delegate via T3 (`mcp_t3-code_delegate_task`)** — NEVER via Antigravity `invoke_subagent` for coding/research tasks (so workers get full T3 worktree/runtime access without sandbox cancellations). Exception: Antigravity's `image-generator` subagent when generating visual concepts.
- **Standing Neon-first routing:**
  - `antigravity` / `gemini-4-neon` (`options: { thought_level: "high" }`) — **primary implementation agent** for vertical features, multi-seam wiring, crash-safety, architecture, and complex bug fixes.
  - `antigravity` / `gemini-helium` (`options: { thought_level: "high" }`) — routine/easy fixes, focused research/blueprints, and live E2E test suites.
  - `codex` / `gpt-6.3-astra` (`options: { reasoningEffort: "high", serviceTier: "default" }`, NEVER `"priority"`) — secondary heavy capacity when explicitly requested (e.g. animation/creative passes or extra parallel heavy work).
- **Focused disjoint lanes:** Keep one writer per writable resource (`isolation: "worktree"` for builders, `isolation: "shared"` for read-only investigation). Size each lane around a cohesive vertical subsystem or feature slice rather than fragmenting work into micro-patches.
- **`$mako` self-verification (replaces mandatory cross-model audits):**
  - Follow the `$mako` workflow (`/home/reese/.gemini/config/skills/mako/SKILL.md` + `references/execution.md` + `playbooks/feature.md`):
    1. Define observable acceptance conditions and their matching real-surface verification method before editing.
    2. Anchor strictly to real upstream `/tmp/upstream-pi-ref/` contracts/tests, live E2E behavior, and practical production defects — **no invented hypothetical edge cases or code bloat**.
    3. Self-verify on the **real surface** before committing: failing-first Blood regressions, `blood check` / zero-warning `lint` / `test`, compiled-binary / live Cage + WPE WebKit (`build/roam-web`) or CLI/PTY checks where behavior touches live UI/runtime, `deslop` within task scope, `python3 scripts/check-guardrails.py --strict`, `python3 scripts/audit-wave-diff.py --staged --strict`, and `python3 scripts/parity-truth.py --check-dupes`.
    4. Satisfy the `$mako` completion gate: match every acceptance condition to concrete command output, observed state, and tested revision; disclose any unverified gap honestly.
  - Reserve independent reviewer / `interrogate` passes for genuinely contested designs or high-risk security/C-FFI/WAL changes when warranted — do **not** run routine per-commit cross-model audit gates.
- **Single integrator:** Only the coordinator merges/cherry-picks verified commits onto `main`, runs `./scripts/ci.sh`, pushes to `origin/main`, and cuts releases. Workers commit locally on their worktree branch and never push.

## Deliberate Upstream Divergences & Anti-Fake-Wiring Rule

- **No Radius (deliberate exclusion):** Earendil's **Radius** hosted/monetization layer (`plugins/radius/`, `pi.radius.*` web bundle, `"Sign in with Radius"`, Radius account/relay/hosted-share upsells) is **intentionally removed from Marrow**. Never re-introduce Radius plugins, UI copy, or Radius parity requirements during upstream audits or feature waves; keep Marrow 100% self-hosted / local-first / direct-provider / direct-SSH / direct-invite.
- **No fake-wired parity or stub-asserting tests:** A feature is NOT at parity if it only passes unit tests on disconnected Blood structs, only speaks private non-`pi.*` RPCs that `build/roam-web` never calls, or passes E2E tests by asserting stub refusals/no-op strings (e.g. fake timestamps, hardcoded `[]`, unconditional `notSupervised`, or `{"frames":[]}` on a mounted surface). Every user-facing feature, advertised agent tool, and `WEB_CONTRACTS` contract must be verified **end-to-end on the real surface** (`build/roam-web` in headless Cage + WPE WebKit, or compiled `mito` binary + live PTY) asserting real non-stub behavior.

## Blood First-Party Packages & External Utilities

Prefer existing Blood first-party packages and upstream Pi utility flows over hand-rolling code:
1. **Blood `std` + first-party packages first (`$blood` skill / `blood guide std` + `blood pkg search ""`):** Before writing any parsing, protocol, crypto, encoding, UTF-8, or I/O code, load the `$blood` skill (or run `blood guide std` / `blood pkg search ""`) and use Blood `std` (`std.url`, `std.json`, `std.crypto`, `std.bytes`, `std.text`, `std.sys`) and first-party packages (even packages marked `early` are fair game): `regex` + `walk` (search/gitignore), `image` (PNG/JPEG/GIF/WebP decode/resize/encode), `diff` (`jsdiff_runs`/unified/3-way merge), `ui.terminal` / `vt` / `pty`, `ansi`, `fuzzy`, `syntax`, `md`, `html`, `math.tex`, `mermaid`, `schedule` (cron + retry backoff/jitter), `git` (read-only status/diff/log), `watch`, `yaml`, `toml`, `xml`, `semver`, `zip`/`tar`, `jsonrpc`, `http` (incl. SSE/WS), `crypto`. Keep `pkg/cyto_sqlite` (C `libsqlite3`) until `bsqlite` supports `WITH RECURSIVE`, `json_group_object`/`json_group_array`, and `EXPLAIN QUERY PLAN`.
2. **External CLI utilities (`rg`, `fd`) via upstream Pi's `tools-manager` (`ensureTool`) flow:** check `<agentDir>/bin` then `PATH`, respect `PI_OFFLINE`, auto-download GitHub release archives on Linux `x86_64`/`aarch64` when absent, and surface actionable warnings on failure.
3. **Hand-roll only** Marrow/Pi-specific logic that neither covers.
4. **Audit-triggered stdlib/package replacement rule:** Whenever an audit flags a security, parsing, protocol, crypto, encoding, or framing bug in hand-rolled code (e.g., URL/origin parsing, WebSocket handshake/framing, HTTP headers, regex, diff, HTML/Markdown, YAML/TOML/XML, cron, semver, zip/tar, JSON-RPC), **the auditor must do the legwork first** — check Blood `std` (`std.url`, `std.crypto`, etc.) and first-party packages (`http.parse_url`, `http.WsClient`/`WsConn`, etc.) and include the exact stdlib/package replacement recommendation (symbol + dependency status) in its report so the fixer replaces the hand-rolled implementation instead of patching edge cases onto it. Include this requirement in every auditor brief.

## Repo-local skills (read on demand)

- [.agents/skills/marrow-architecture/SKILL.md](.agents/skills/marrow-architecture/SKILL.md) — 29-package boundaries, capability rules, Option B Vulkan/WPE seams, and upstream parity contracts.
- [.agents/skills/marrow-testing/SKILL.md](.agents/skills/marrow-testing/SKILL.md) — Blood-tests-first guardrail discipline, shared seams, and upstream parity testing rules.
- [.agents/skills/marrow-verify/SKILL.md](.agents/skills/marrow-verify/SKILL.md) — Arch GPU container loop, live `.mp4` Wayland/PTY verification, and parity checks.
