# Codemode (Embedded QuickJS-NG Sandbox)

Marrow embeds **QuickJS-NG** directly inside `mito` and `ribod` (`pkg/mito_codemode`, `pkg/mito/codemode_bridge.blood`) for low-latency, bounded, deterministic JavaScript tool orchestration with pure-Blood BM25 tool search and a deterministic replay journal. No external Node or Bun runtime is required for codemode.

## Enabling Codemode

Codemode is activated when any of these holds (unless `--no-tools` is set):
- `--codemode` CLI flag (registers both `codemode` and `code_mode`)
- `--plugin codemode` or `--plugin all`
- `"defaultTools": ["+codemode"]` in `settings.json`
- Automatically when `autoEnableCodemode` is `true` (default in `mcp.json`) and at least one connected MCP server exposes `codemode` or `deferred` tools

In `ribod`, codemode is also exposed as the built-in `codemode.eval` Chord plugin method.

## Tool Interfaces

| Tool Name | Input Parameters | Output Format |
|---|---|---|
| `codemode` | `{ "code": string, "timeoutMs"?: integer }` | Clean unwrapped console + return value text (errors return `isError: true`) |
| `code_mode` | `{ "code": string, "timeoutMs"?: integer }` | Structured JSON envelope: `{ status, result?, error?, console?, liveCalls, replayedCalls }` |

Default execution timeout is `5000` ms (`timeoutMs` overrides per call).

## Sandbox JavaScript API

Code runs inside a fresh QuickJS-NG isolate with bounded heap, stack, and wall-clock limits. Four globals are injected:

### 1. `tools` Proxy

Call built-in workspace tools and connected MCP tools directly:

```js
// Built-in workspace tools (dispatched via hostCall('tools', '<name>', args))
const listing = tools.ls({ path: "." });
const file = tools.read({ path: "package.blood" });

// Connected MCP tools (both flat and namespaced forms work)
const a = tools.mcp__demo__echo({ text: "hello" });
const b = tools.demo.echo({ text: "hello" });
```

### 2. BM25 Discovery: `api(query)` & `describeNamespace(ns)`

`CodemodeEngine` builds a pure-Blood BM25 inverted index (`pkg/mito_codemode/bm25.blood`) over:
- `tools` — active built-in workspace tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`)
- `threads` and `mcp` — first-class plugin namespaces
- `<server>` (aliased as `mcp__<server>`) — every connected MCP server's non-hidden tools

```js
const matches = api("search files regex");
const details = describeNamespace("tools");
```

### 3. Low-Level Dispatch: `hostCall(ns, fn, args)`

Direct host call dispatch used under the hood by the `tools` proxy:

```js
const res = hostCall("tools", "grep", { pattern: "resolve_marrow_docs_dir", path: "pkg/mito_core" });
```

## Deterministic Execution & Replay Journal

`CodemodeEngine` (`pkg/mito_codemode/engine.blood`) records every host tool call in `CodemodeJournal`:
- **Deterministic PRNG & Virtual Clock:** Every isolate is seeded from `CodemodeConfig.seed` (default `1`) and advances a deterministic virtual clock (`start_time_ms`, `virtual_tick_ms`) on each settled host call.
- **Zero Duplicate Side Effects on Replay:** When re-running a snippet with an existing journal (`CodemodeEngine.with_journal`), matching `(call_id, ns, fn_name, args_json)` entries are replayed immediately from the journal (`replayedCalls` increments; `liveCalls` stays `0`) without re-invoking the underlying host tool.
- **Strict Sandbox Limits:** Memory (`max_mem_bytes`), stack (`max_stack_bytes`), and execution time (`timeout_ms`) are enforced by QuickJS-NG interrupt handlers, returning clean `timeout` or `oom` statuses instead of crashing the host process.
