---
name: marrow-testing
description: Blood-tests-first testing, guardrail, and upstream parity discipline for the Marrow monorepo. Read before adding guardrails, writing tests, or adapting upstream pi/durable/roam contracts.
---

# Marrow Testing & Guardrail Discipline

## 1. Blood Tests First (Default Choice)

When encoding a behavioral contract, bug regression, or architecture invariant in Marrow:

1. **Prefer a Blood `test "..."` inside the owning package** (`pkg/<name>/*_tests.blood` or `pkg/<name>/upstream_parity_tests.blood`).
2. **Prefer shared seams over duplicated config/regex checks.** When a recurring bug comes from a Blood stdlib default (for example, `http.StreamConfig` defaulting `allow_private_ips: false`), fix it once with a shared helper (`marrow.sys.user_endpoint_stream_config(url)`) and test that helper in Blood instead of writing a Python regex scanner.
3. **Cross-package architecture invariants live in Blood tests too** (`pkg/marrow_sys/arch_guardrails_tests.blood`):
   - `pkg/ribo_core` purity (no `extern "C"` or `std.sys.{Fs,Process,Net,Env}`).
   - Zero `wgpu` dependencies across `pkg/*/package.blood`.
   - Zero Anthropic/Claude driver files in `pkg/mito_drivers/`.
   - Zero banned internal UI jargon (`Native Chord`, `Widget dock ready`, `✓` tofu) in `pkg/ribo/`.
   - Zero stubbed CLI handlers in `pkg/mito/subcommands.blood`.
4. **Keep `scripts/check-guardrails.py` strictly minimal:** only pre-execution safety checks that must run *before* `blood test` executes (specifically ensuring no test or script references `/home/reese/.pi/agent`). Do **not** add new Python regex checks for behaviors that belong in Blood tests.

## 2. Upstream Parity Testing Rules (Totality Matrix Discipline)

- Reference upstream `earendil-works/pi` test suites (`packages/coding-agent`, `packages/tui`, `packages/mcp`, `packages/ai`, `packages/codemode`, `packages/durable`, `packages/chord`, `apps/roam`, `apps/roam-mac`) as the exhaustive behavioral specification before diverging.
- **Evaluate the matrix in totality:** every upstream test file and its `it()` cases must be inspected and accounted for — no hand-picked subsets.
- **NEVER exclude a test as `NA-*` because a feature or non-Anthropic provider is not implemented yet.** Unimplemented upstream features (e.g., MCP OAuth 2.1, `plan-mode`, session/TUI wiring, spill-file savers) and third-party non-Anthropic provider adapters (OpenRouter, Mistral, xAI, Azure OpenAI, Bedrock, Vertex, Kimi, Qwen, Fireworks, Baseten, Cloudflare, llama.cpp, Radius) MUST stay `GAP-OPEN` and be adapted via wire/config/loopback contracts so users can configure and run any upstream provider — finding missing features and provider contracts is the entire point of adapting upstream tests.
- **Valid `NA-*` exclusions ONLY** (and only after reading the case — never sweep whole files on a substring match like `"vite"` in `"invite"` or `"win32"` in a cross-platform file):
  - `NA-NO-ANTHROPIC`: Anthropic/Claude policy exclusion
  - `NA-PLATFORM`: Windows / macOS AppKit / WKWebView-only cases (non-Linux)
  - `NA-TS-RUNTIME`: Pure JS/TS/Node-SEA/jiti/TypeBox-schema-compiler internals replaced by Blood's native runtime
  - `NA-LIVE-API`: Paid external cloud API tests requiring live vendor credentials (never offline env/wire/loopback tests)
  - `NA-UPSTREAM-META`: Upstream repo-only packages (`evals`, `telemetry`, `changelog`, npm publishing)
- **Do not make implementations broader than upstream accidentally** (e.g., auto-discovering `.mjs`/`.mts` when upstream only discovers `.ts`/`.js`) unless the divergence is deliberate and documented.
- **Do not add unasked-for restrictions that break upstream workflows** (e.g., blocking LAN/Tailscale private IPs or `http://` URLs configured by the user in `models.json`, `mcp.json`, or peer links). Always use `marrow.sys.user_endpoint_stream_config(url)` for user-configured endpoints; reserve strict loopback-only HTTP guards for security-sensitive updater redirect chains (`pkg/marrow_update`).
- Cite the upstream test file name in parity test names, e.g. `test "parity(resources): [skills.test.ts] ..."`.
- **Never create unwired test-only shadow structs (`parity_helpers_r*.blood`):** Every new struct, helper, or state machine added to satisfy upstream parity tests MUST be wired into real production runtime paths (e.g., `tui_driver.blood`, `subcommands.blood`, `rpc.blood`, `engine.blood`, `native_workspace.blood`, `server.blood`) and exercised through the real production entry points. Delta auditors MUST reject unwired mock/shadow structs as `0` credited cases so dead test-only code never enters the repo.
- **Back stateful stores with real subsystems, never toy in-memory structs:** Any parity suite testing persistence, crash recovery, locks, IPC, subprocesses, or git/filesystem semantics MUST use real `marrow.cyto_sqlite` WAL DBs, real `std.r#test.TempDir` FS ops, real loopback sockets, or real child processes — never an in-memory `Vec`/`HashMap` stand-in. If the real backing subsystem lives outside your wave's package scope, leave those IDs `GAP-OPEN`.
- **One `#ID` per `test "..."` (or explicit 1:1 assert parity, zero ranges):** Never use `#A-#B` ranges in test titles. Multi-ID tests are allowed only when every claimed `#ID` has a distinct, labeled assertion block in the test body; duplicate `#ID`s across tests in the same file are forbidden.
- **Never fake `Promise.all` or `WeakRef`:** Sequential calls cannot satisfy upstream `Promise.all` / `Promise.allSettled` race tests (use real `fork` + `std.sync.Shared<Mutex<...>>` / concurrent connections or leave `GAP-OPEN`). Pure JS `WeakRef`/`collected()` GC and `@ts-expect-error` type-only tests are `NA-TS-RUNTIME` — never write toy Blood shims for them, and never mark adaptable UI/auth/component logic as `NA-TS-RUNTIME`.
- **Run `python3 scripts/audit-wave-diff.py <base>..HEAD` before committing any parity wave** and resolve all hard red flags (unwired app symbols, boolean fault-simulation flags, range/duplicate/under-asserted `#ID`s, `TempDir` > 8-char prefixes in socket packages, non-trait discarded params).
- Never mutate `/home/reese/.pi/agent` in any test, fixture, or script — always use `std.r#test.TempDir`.

## 3. Running Tests Without Cache Collisions

- When running parallel builds/tests inside `./scripts/dev-shell.sh`, pass a distinct `MARROW_BLOOD_CACHE_DIR` per concurrent worker so Blood's K2 cache directory is never shared by two writers (`dev-shell.sh` applies `chmod 700` automatically).
- Every change must pass `blood check`, zero-warning `blood lint`, and `blood test` on affected packages and reverse dependents (`./scripts/ci.sh`).
