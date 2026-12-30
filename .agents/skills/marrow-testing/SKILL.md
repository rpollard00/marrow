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

## 2. Application-Parity First Discipline (Post-Rebaseline Standard)

> **Core rule:** The goal of every implementation wave and every audit is **real application parity** (`mito`, `ribod`, `ribo`, `marrow`) — NOT vanity unit-test counts. Upstream tests exist to drive the live applications into the exact upstream shape.

- Reference upstream `earendil-works/pi` test suites (`packages/coding-agent`, `packages/tui`, `packages/mcp`, `packages/ai`, `packages/codemode`, `packages/durable`, `packages/chord`, `apps/roam`, `apps/roam-mac`) as the behavioral specification for our live binaries.
- **Live-binary reachability is mandatory:** Every production function, struct, or feature added or fixed for upstream parity MUST be transitively reachable from a live application entrypoint (`pkg/mito/main.blood`, `pkg/ribod/main.blood`, `pkg/ribo/main.blood`, or `pkg/marrow_cli/main.blood`) and exercised through that real live code path.
- **No `.None`-in-prod / test-only coordinator bypasses:** Passing `.None` for a coordinator, lock, singleflight, or reload gate in production dispatch (`foo_with_gate(..., .None)`) while passing `.Some(...)` only in tests is a hard audit rejection. Production state (`DaemonState`, `SessionEngine`, `DurableHarness`) MUST own and pass the real live coordinator.
- **Prefer live-binary black-box E2E tests alongside Blood tests:** Whenever testing CLI, RPC, HTTP/WS, Wire v6, PTY, or Wayland/WPE behavior, verify against the **real compiled binaries** (`mito`, `ribod`, `ribo`, `marrow`) in addition to unit tests inside the package.
- **NEVER exclude a test as `NA-*` because a feature or non-Anthropic provider is not implemented yet.** Unimplemented upstream features and third-party non-Anthropic provider adapters MUST stay `GAP-OPEN`.
- **Valid `NA-*` exclusions ONLY** (only after reading the exact case — never sweep whole files on a substring match):
  - `NA-NO-ANTHROPIC`: Anthropic/Claude policy exclusion
  - `NA-PLATFORM`: Windows / macOS AppKit / WKWebView-only cases (non-Linux)
  - `NA-TS-RUNTIME`: Pure JS/TS/Node-SEA/jiti/TypeBox-schema-compiler internals replaced by Blood's native runtime
  - `NA-LIVE-API`: Paid external cloud API tests requiring live vendor credentials (never offline env/wire/loopback tests)
  - `NA-UPSTREAM-META`: Upstream repo-only packages (`evals`, `telemetry`, `changelog`, npm publishing)
- **Do not make implementations broader than upstream accidentally** unless the divergence is deliberate and documented.
- **Do not add unasked-for restrictions that break upstream workflows** (e.g., blocking LAN/Tailscale private IPs or `http://` URLs configured by the user in `models.json`, `mcp.json`, or peer links). Always use `marrow.sys.user_endpoint_stream_config(url)` for user-configured endpoints; reserve strict loopback-only HTTP guards for security-sensitive updater redirect chains (`pkg/marrow_update`).
- **Back stateful stores with real subsystems, never toy in-memory structs:** Persistence, crash recovery, locks, IPC, subprocesses, and git/filesystem semantics MUST use real `marrow.cyto_sqlite` WAL DBs, real `std.r#test.TempDir` FS ops, real loopback sockets, or real child processes — never in-memory stand-ins.
- **One `#ID` per `test "..."` (zero ranges, zero duplicates):** Never use `#A-#B` ranges in test titles or duplicate `#ID`s across tests.
- **Never fake `Promise.all` or `WeakRef`:** Sequential calls cannot satisfy concurrent race tests (use real `fork` + `std.sync.Shared<Mutex<...>>` / concurrent connections).
- **Run `python3 scripts/audit-wave-diff.py --staged --strict --require-wired` before committing** and resolve all hard red flags (0-non-test-caller symbols, dead defs, boolean fault-simulation flags, range/duplicate `#ID`s, `TempDir` > 8-char prefixes in socket packages).
- **Auditors validate live application parity:** An auditor must reject any test that (a) exercises code unreachable from the live binary, (b) bypasses the upstream behavioral invariant with fake flags/virtual clocks/serialized races, or (c) passes `.None` in production for the mechanism under test.
- Never mutate `/home/reese/.pi/agent` in any test, fixture, or script — always use `std.r#test.TempDir`.

## 3. Running Tests Without Cache Collisions

- When running parallel builds/tests inside `./scripts/dev-shell.sh`, pass a distinct `MARROW_BLOOD_CACHE_DIR` per concurrent worker so Blood's K2 cache directory is never shared by two writers (`dev-shell.sh` applies `chmod 700` automatically).
- Every change must pass `blood check`, zero-warning `blood lint`, and `blood test` on affected packages and reverse dependents (`./scripts/ci.sh`).
