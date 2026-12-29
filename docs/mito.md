# Mito CLI, Modes, Slash Commands & RPC

`mito` is the terminal coding agent harness of the Marrow stack (`pkg/mito`).

## Subcommands

```sh
mito auth <login|logout|list|check|print-api-key|print-bearer-token>
mito mcp <list|add|remove>
mito list
mito config [--json]
mito install <source>
mito remove <source>           # alias: uninstall
mito update
mito upgrade [--check] [--channel stable|nightly] [--url <URL>] [--list] [--rollback <VER>]
```

## Execution Modes

| Mode | Invocation | Behavior |
|---|---|---|
| **Interactive TUI** (default) | `mito` | Full-screen terminal UI with streaming Markdown, overlays, themes, and custom keybindings |
| **Single-shot print** | `mito -p "inspect pkg/mito/main.blood"` | Runs one prompt non-interactively and prints the final text response |
| **NDJSON event stream** | `mito --mode json -p "..."` | Emits newline-delimited `SessionEvent` JSON frames (`partial` fields stripped) |
| **JSONL RPC** | `mito --mode rpc` | Persistent stdin/stdout JSONL command server with all 33 commands and non-blocking `abort` |
| **Cyto durable WAL** | `mito --durable /path/to/state.sqlite` | Backed by Cyto's crash-safe SQLite WAL commit coordinator and recovery engine |

## CLI Options

| Flag | Description |
|---|---|
| `-p`, `--print` | Run non-interactively and print output |
| `--mode <MODE>` | Output mode: `text` \| `json` \| `rpc` \| `tui` |
| `--provider <NAME>` | Provider name (requires `--model`) |
| `--model <SPEC>` | Model selector: `[provider/]id[:thinking]` |
| `--models <GLOBS>` | Comma-separated model scope patterns |
| `--list-models [SEARCH]` | List available models (optional filter) and exit |
| `--thinking <LEVEL>` | `off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` |
| `--api <KNOWN_API>` | Override wire API (`openai-completions`, `openai-responses`, `anthropic-messages`, etc.) |
| `--base-url <URL>` | Override provider API base URL |
| `--api-key <KEY>` | Override API key (never logged) |
| `-c`, `--continue` | Continue most recent session |
| `-r`, `--resume` | Open session picker to resume |
| `--session <PATH\|ID>` | Open session by file path or ID |
| `--session-id <ID>` | Use explicit session ID |
| `--fork <PATH\|ID>` | Fork an existing session |
| `--session-dir <DIR>` | Override session storage directory |
| `--agent-dir <DIR>` | Override agent config directory (default `~/.pi/agent` or `$PI_CODING_AGENT_DIR`) |
| `--no-session` | Ephemeral in-memory session (no JSONL written) |
| `-n`, `--name <NAME>` | Set session display name |
| `-t`, `--tools <SPEC>` | Tool selection: `default` \| `all` \| `none` \| comma list \| `+name,-name` \| glob |
| `-xt`, `--exclude-tools <SPEC>` | Exclude tools by name or glob (repeatable) |
| `-nt`, `--no-tools` | Disable all tools (built-ins, plugins, MCP, extensions) |
| `-nbt`, `--no-builtin-tools` | Disable built-in coding tools |
| `--no-mcp` | Disable all MCP servers and tools |
| `--system`, `--system-prompt <TEXT\|FILE>` | Replace default system prompt |
| `--append-system-prompt <TEXT\|FILE>` | Append to system prompt (repeatable) |
| `-e`, `--extension <PATH>` | Load Bun TypeScript/JS extension file (repeatable; works even with `-ne`) |
| `-ne`, `--no-extensions` | Disable automatic extension discovery |
| `--skill <PATH>` | Load additional skill file or directory (repeatable) |
| `-ns`, `--no-skills` | Disable automatic skill discovery |
| `--prompt-template <PATH>` | Load additional prompt template file (repeatable) |
| `-np`, `--no-prompt-templates` | Disable automatic prompt template discovery |
| `--theme <PATH>` | Load custom theme JSON file or directory (repeatable) |
| `--use-theme <NAME>` | Select color theme (`system`, `dark`, `light`, or custom name) |
| `--no-themes` | Disable custom theme discovery |
| `-nc`, `--no-context-files` | Disable `AGENTS.md` / `CLAUDE.md` loading |
| `-a`, `--approve` | Trust project `.pi/` resources for this run |
| `-na`, `--no-approve` | Deny project `.pi/` resources for this run |
| `--offline` | Disable network metadata and update checks |
| `--verbose` | Enable verbose diagnostics |
| `--tui-mode <MODE>` | TUI viewport mode |
| `--export <IN.jsonl> [OUT]` | Export JSONL session to standalone interactive HTML and exit |
| `--driver <DRIVER>` | Turn driver: `native` \| `agy` \| `codex` |
| `--plugin <LIST>` | Built-in plugins (default `threads,mcp`): `none` \| `threads` \| `mcp` \| `codemode` \| `all` |
| `--threads-db <SQLITE>` | SQLite WAL path for `ThreadOrchestrator` |
| `--runtime-mode <MODE>` | External driver policy: `approval-required` \| `auto-accept-edits` \| `auto` \| `full-access` |
| `--mcp-config <PATH>` | Additional `mcp.json` file (repeatable) |
| `--codemode` | Enable embedded QuickJS-NG `codemode` and `code_mode` tools |
| `--durable <SQLITE>` | Enable Cyto SQLite WAL durable runtime |
| `--cwd <DIR>` | Working directory |
| `-v`, `--version` | Print version and exit |
| `-h`, `--help` | Print help and exit |

## Built-In TUI Slash Commands

All slash commands handled by `pkg/mito/tui_driver.blood`:

| Command | Action |
|---|---|
| `/help` | Show available commands and shortcuts |
| `/model [query]` | Open model selector overlay or switch model directly |
| `/thinking [level]` | Show or set thinking level (`off`..`max`) |
| `/settings` | Open interactive settings overlay |
| `/theme [name]` | Open theme selector or switch theme immediately |
| `/scoped-models` | Configure enabled/scoped models for cycling |
| `/login [provider]` | Run OAuth 2.0 PKCE or device-code login |
| `/logout [provider]` | Remove stored provider credentials from `auth.json` |
| `/trust` | Manage project trust for `<cwd>/.pi/` (Project, Parent, Session-only, Deny) |
| `/session` | Inspect session ID, file path, token usage, and cost |
| `/tree` | Open interactive session branch tree navigator |
| `/resume` | Open session picker to switch sessions |
| `/fork` | Fork the current session from a prior user message |
| `/clone` | Clone the current session branch into a new session file |
| `/compact [keepTail]` | Summarize older turns to reclaim context window |
| `/export [path]` | Export the current session to a self-contained HTML viewer |
| `/import <path>` | Import a session JSONL copy into sessions storage without mutating source |
| `/new` | Start a fresh session |
| `/name [label]` | Set or clear the session display name |
| `/copy` | Copy the last assistant message to the clipboard |
| `/clear` | Clear the viewport transcript |
| `/hotkeys` | Display active keybindings (including `keybindings.json` overrides) |
| `/changelog` | Show recent Marrow release notes |
| `/share` | Export / share current session |
| `/bug` | Display bug-report diagnostic summary |
| `/mcp` | Inspect configured MCP servers and tools |
| `/threads` | List and inspect T3-style threads |
| `/reload` | Hot-reload settings, models, skills, prompts, themes, and keybindings |
| `/upgrade [check\|list\|rollback <ver>]` | Check, install, list, or roll back Marrow releases |
| `/quit`, `/exit` | Exit Mito cleanly |

Custom extension commands (`/<extCmd>`), prompt templates (`/<template>`), and skills (`/skill:<name>`) are also dispatched directly from the prompt editor.

## JSONL RPC Protocol (`mito --mode rpc`)

Send one JSON object per line on `stdin` with `"type": "<command>"` and an optional `"id"` (any JSON value, echoed back verbatim). Every command emits a response frame:

```json
{"id":1,"type":"response","command":"<cmd>","success":true,"data":{...}}
```

Errors return:

```json
{"id":1,"type":"response","command":"<cmd>","success":false,"error":"<reason>"}
```

Streaming commands (`prompt`, `compact`, `bash`, `cycle_thinking_level`, `set_thinking_level`) also emit event lines on `stdout` (`agent_start`, `turn_start`, `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_end`, `turn_end`, `agent_end`, `thinking_level_changed`, `bash_execution_update`).

### All 33 RPC Commands

| # | Command (`type`) | Request Fields | Response `data` Shape |
|---|---|---|---|
| 1 | `get_state` | — | `{model, thinkingLevel, isStreaming, isCompacting, steeringMode, followUpMode, sessionFile, sessionId, sessionName, autoCompactionEnabled, messageCount, pendingMessageCount}` |
| 2 | `get_messages` | — | `{messages: [{role, content, timestamp, ...}]}` |
| 3 | `get_session_stats` | — | `{sessionFile, sessionId, userMessages, assistantMessages, toolCalls, toolResults, totalMessages, tokens: {input, output, cacheRead, cacheWrite, total}, cost, contextUsage: {tokens, contextWindow, percent}}` |
| 4 | `get_last_assistant_text` | — | `{text?}` (omits `text` if no assistant message exists) |
| 5 | `get_entries` | `since?` (entry ID) | `{leafId, entries: [...]}` (raw JSONL v3 session entries) |
| 6 | `get_available_models` | — | `{models: [{id, name, api, provider, baseUrl, input, reasoning, supportsImages, contextWindow, maxTokens, cost}]}` |
| 7 | `cycle_model` | `direction?` (`"forward"` \| `"backward"`) | `{model, thinkingLevel, isScoped}` or `null` if no models available |
| 8 | `get_available_thinking_levels` | — | `{levels: ["off", ...]}` |
| 9 | `cycle_thinking_level` | — | Emits `{type:"thinking_level_changed", level}`, responds `{level}` |
| 10 | `set_steering_mode` | `mode` (`"all"` \| `"one-at-a-time"`) | *(no `data` field)* |
| 11 | `set_follow_up_mode` | `mode` (`"all"` \| `"one-at-a-time"`) | *(no `data` field)* |
| 12 | `set_auto_compaction` | `enabled` (bool) | *(no `data` field)* |
| 13 | `set_auto_retry` | `enabled` (bool) | *(no `data` field)* |
| 14 | `abort_retry` | — | *(no `data` field)* |
| 15 | `bash` | `command` (string) | Emits `bash_execution_update`, responds `{output, exitCode, cancelled, truncated}` |
| 16 | `abort_bash` | — | *(no `data` field)* |
| 17 | `get_commands` | — | `{commands: [{name, description, source, path?}]}` |
| 18 | `get_tree` | — | `{tree: [{entry, children: [...]}], leafId}` |
| 19 | `get_fork_messages` | — | `{messages: [{entryId, text}]}` |
| 20 | `export_html` | `outputPath?` | `{path}` |
| 21 | `clone` | — | `{cancelled: false, sessionId, sessionFile}` |
| 22 | `switch_session` | `sessionPath` | `{cancelled: false}` |
| 23 | `steer` | `message` (or `text`) | `{disposition: "queued"}` |
| 24 | `follow_up` | `message` (or `text`) | `{disposition: "queued"}` |
| 25 | `abort` | — | *(no `data` field; cancels active stream immediately)* |
| 26 | `clear_queue` | — | `{steering: [str], followUp: [str]}` |
| 27 | `set_thinking_level` | `level` (or `thinkingLevel`) | Emits `{type:"thinking_level_changed", level}`, responds without `data` |
| 28 | `set_model` | `provider?`, `modelId` (or `model`) | `data` is the resolved `Model` object (`{id, name, api, provider, baseUrl, ...}`) |
| 29 | `set_session_name` | `name` (empty clears name) | *(no `data` field)* |
| 30 | `new_session` | `parentSession?` | `{cancelled: false}` |
| 31 | `fork` | `entryId` (or `targetId`) | `{cancelled: false, text}` (user entry) or `{cancelled: false, leafId}` |
| 32 | `compact` | `keepTail?` (u64, default `4`) | `{summary, firstKeptEntryId, tokensBefore}` |
| 33 | `prompt` | `message` (or `prompt`/`text`), `images?` | `{disposition: "started"}` + streamed `SessionEvent` lines |
