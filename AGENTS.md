# Marrow

Blood 0.0.26 native Linux monorepo: `mito` (1:1 Pi 1.12.0 CLI/TUI/RPC), `cyto` (crash-safe SQLite WAL durable runtime), `ribo` (Wayland + Vulkan 1.4 + WPE WebKit 2.54 desktop app), and `ribod` (Pi Roam daemon + Wire v6 `chord.sock` + threads).

## Fast local CI gate

Run `./scripts/ci.sh` before every push (installed as `.git/hooks/pre-push` via `./scripts/install-hooks.sh`):
- Runs pre-test safety guardrails ([scripts/check-guardrails.py](scripts/check-guardrails.py)) + incremental Blood K2 `check` / zero-warning `lint` / `test` across changed packages and reverse dependents.
- Full 29-package sweep: `./scripts/ci.sh --all --parity`.
- Encode behavioral contracts, regressions, and architecture invariants as Blood tests first (see `marrow-testing`), not prose or Python regexes.

## Continuous Subagents & Single Integrator Workflow

- **Always delegate via T3 (`mcp_t3-code_delegate_task`)** — NEVER via Antigravity `invoke_subagent` (especially for `gemini-helium`, so workers get full T3 worktree/runtime access without sandbox cancellations).
- **Continuous rolling pool (no wave barriers):** Keep **~16–20 concurrent T3 subagents** active at all times on strictly disjoint package/file ownership (`isolation: "worktree"` for builders, `isolation: "shared"` for read-only auditors/architects). Never drift back down to 8–10 lanes while disjoint work remains.
- **High-scope mega-batches per lane (standing throughput rule):** Maximize work done per lane without reducing the 16–20 lane concurrency:
  - Assign **full vertical subsystems or 20–40 cohesive parity/wiring gaps per production builder lane** (e.g., an entire cross-package daemon or CLI seam, or multi-package tightly coupled wiring) instead of 3–5 tiny isolated fixes.
  - Assign **50–75 compiled-binary scenarios per live E2E lane** so the single release build cost is amortized across high scenario volume.
- **Batched wave auditing & strict No-Nitpick Blocker Rule:**
  - Keep **single-pass targeted cross-model audits** (`gpt-6.2-sol`) for heavyweight `gpt-6.3-astra` commits touching SQLite/WAL, ACLs, security, C-FFI, or crash-safety.
  - For pure E2E script batches (`scripts/e2e-*.ts`) and small verified micro-fixes, **skip per-commit audits** and run **1–2 batched cross-model audits against `main` per wave** covering the combined wave diff instead (relying on compiled-binary E2E runs, `check-guardrails.py --strict`, and `scripts/parity-truth.py --check-dupes` per commit).
  - **HOLD ONLY for concrete, reproducible defects in the commit's own diff (`HEAD^..HEAD`):** defects that either (a) break an actual upstream test case in `/tmp/upstream-pi-ref/` (cite the upstream test!), or (b) cause a real, practical security/path escape, SQLite/WAL corruption, C/FFI leak or UAF, unbounded production wait/hang, broken API/wire contract, or duplicate/falsified `#ID` claim.
  - **NO INVENTED EDGE CASES / NO CODE BLOAT:** NEVER invent obscure hypothetical edge cases (unrealistic OS states, exotic triggers, synthetic race/corner conditions that upstream does not test and normal users never hit) just to find something to fix or `HOLD` on. Both builders and auditors must stay strictly anchored to real upstream `/tmp/upstream-pi-ref/` tests, real live E2E failures, and practical production bugs; any theoretical observation belongs under `Notes:` with a **MERGE** verdict.
  - **NEVER HOLD** on pre-existing lines outside the diff, additive struct fields with defaults that pass `blood check`, unconditional `await child.exited` after `SIGKILL` (required to reap zombies), base-branch diff noise, test-helper style nits, or disclaimers that tests were not run; place non-blocking observations under `Notes:` with a **MERGE** verdict.
- **Single integrator:** Only the coordinator merges/cherry-picks audited commits onto `main`, runs `./scripts/ci.sh`, pushes to `origin/main`, and updates parity tracking. Workers commit locally on their worktree branch and never push.
- **Standing Codex-first high-parallelism routing (standard tier ONLY):** Maximize OpenAI `codex` throughput with `options: { reasoningEffort: "high", serviceTier: "default" }` (NEVER `"priority"`):
  - `codex` / `gpt-6.3-astra` — complex multi-seam, crash-safety, architecture, and heavyweight `GAP-OPEN` batches (cross-audited by `gpt-6.2-sol`).
  - `codex` / `gpt-6.2-sol` — parallel builders, fixers, and live E2E batches (wave-audited against `main` by `gpt-6.1-terra`).
  - `codex` / `gpt-6.1-terra` — batched wave-level read-only cross-model audits against `main` under the No-Nitpick Blocker Rule.
  - Keep `antigravity` / `gemini-helium` (`options: { thought_level: "high" }`) and `opencode` / `opencode-go/deepseek-v4.1-flash` (`options: { variant: "high" }`) as fallback capacity if Codex is ever throttled.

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
