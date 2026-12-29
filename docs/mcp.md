# Model Context Protocol (MCP) Configuration & CLI

Mito discovers and connects to stdio and HTTP MCP servers (`pkg/mito/mcp_bridge.blood`, `pkg/mito_extensions/mcp_store.blood`, `pkg/mito_mcp/`).

## Configuration Files & Precedence

Configs are merged in order (later entries override earlier ones; JSONC comments and trailing commas are supported):
1. **User global:** `~/.pi/agent/mcp.json` (`<agent_dir>/mcp.json`) — always trusted
2. **Project local:** `<cwd>/.pi/mcp.json` — **only loaded when the project is trusted**
3. **Explicit CLI:** `--mcp-config <path>` (repeatable)

Disable all MCP servers with `--no-mcp` or `--plugin none`.

## Project Trust (`/trust`)

Project-local `.pi/mcp.json` (along with `.pi/extensions`, `.pi/settings.json`, `.pi/skills`, `.pi/prompts`, `.pi/themes`) is **fail-closed** by default (`defaultProjectTrust: "ask"`). Trust a project via:
- Interactive TUI `/trust` (offers **Project**, **Parent directory**, **Session-only**, or **Deny**, persisted in `~/.pi/agent/trust.json`)
- CLI `-a` / `--approve` (trust for the current run) or `-na` / `--no-approve` (explicitly untrusted)

## `mcp.json` Schema

Top-level keys:
- `autoEnableCodemode` *(bool, default `true`)*: Automatically enables the `codemode` tool whenever at least one connected MCP server exposes `codemode` or `deferred` tools.
- `mcpServers` *(or `servers`)*: Map of server name to server configuration or partial override.

```jsonc
{
  "autoEnableCodemode": true,
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
      "env": { "NODE_ENV": "production" },
      "timeoutMs": 30000,
      "exposure": "direct",
      "toolExposure": {
        "write_*": "hidden",
        "read_file": "direct"
      },
      "description": "Local workspace filesystem server"
    },
    "remote-docs": {
      "url": "https://mcp.example.com/rpc",
      "headers": {
        "Authorization": "Bearer $DOCS_MCP_TOKEN"
      },
      "exposure": "codemode"
    },
    "disabled-server": {
      "command": "my-mcp",
      "enabled": false
    }
  }
}
```

### Server Fields

| Field | Applies To | Description |
|---|---|---|
| `command`, `args`, `env`, `cwd`, `timeoutMs` (or `timeout` in seconds) | Stdio | Subprocess command, argv array, environment map, working directory, timeout (default 30000 ms) |
| `url` (or `endpoint`), `bearerToken` (or `token`), `headers` | HTTP | Streamable HTTP / JSON-RPC MCP endpoint and optional bearer auth |
| `enabled` / `disabled` | Both | Servers with `"enabled": false` or `"disabled": true` are never started |
| `exposure` | Both | Default tool exposure: `"codemode"` (default), `"deferred"`, `"direct"`, or `"hidden"` |
| `hidden` | Both | `"hidden": true` is shorthand for `"exposure": "hidden"` |
| `toolExposure` | Both | Map of exact tool names or glob patterns (`*`, `?`) to exposure mode (exact match wins over glob) |
| `description` | Both | Human-readable server summary |

### Partial Project Overrides

A project `<cwd>/.pi/mcp.json` can disable or tighten exposure on a globally configured server without repeating `command` or `url`:

```json
{
  "mcpServers": {
    "filesystem": {
      "enabled": false
    },
    "remote-docs": {
      "toolExposure": {
        "delete_*": "hidden"
      }
    }
  }
}
```

## Tool Naming, Exposure & Exclusions

- Direct MCP tools are registered as `mcp__<server>__<tool>`.
- **`direct`**: Exposed directly in the LLM's tool list and callable in `codemode`.
- **`codemode` / `deferred`**: Indexed into QuickJS-NG codemode BM25 search (`api()`), not injected into the top-level tool schema unless promoted.
- **`hidden`**: Never advertised to the LLM and blocked from both direct and `codemode` execution.
- Additional CLI/settings exclusions (`-xt "mcp__*"`, `--exclude-tools`, `settings.excludeTools`) are enforced at both advertisement and dispatch time.

## CLI & TUI Management

```sh
mito mcp list [--json]
mito mcp add <name> [-l|--local] [--exposure direct|codemode|deferred|hidden] \
             [--description "..."] [--cwd <dir>] [-e KEY=VAL] [-H "Header: Val"] \
             [--] <command|url> [args...]
mito mcp remove <name> [-l|--local]
```

Use `-l` / `--local` to modify `<cwd>/.pi/mcp.json` instead of `<agent_dir>/mcp.json`. Inside the TUI, run `/mcp` to inspect connected servers and tools.
