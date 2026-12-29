# Mito CLI, TUI, Themes, Keybindings & RPC

`mito` is the terminal coding agent of the Marrow stack.

## Modes

- **Interactive TUI (default):** `mito`
- **Single-shot print mode:** `mito -p "inspect main.blood"`
- **NDJSON event stream:** `mito --mode json -p "..."`
- **JSONL RPC protocol:** `mito --mode rpc` (33 commands over stdin/stdout, sub-millisecond `abort`)
- **Durable WAL mode (Cyto):** `mito --durable /path/to/state.sqlite`

## Built-In Slash Commands

`/help`, `/model`, `/thinking`, `/settings`, `/theme`, `/login`, `/logout`, `/trust`, `/session`, `/tree`, `/fork`, `/clone`, `/compact`, `/export`, `/import`, `/resume`, `/new`, `/name`, `/copy`, `/clear`, `/mcp`, `/reload`, `/upgrade`, `/quit`, `/exit`.

## Custom Themes (`themes/*.json`)

Place custom theme JSON files in `~/.pi/agent/themes/<name>.json` with `vars` and `colors` (`accent`, `border`, `borderAccent`, `text`, `muted`, `dim`, `success`, `error`, `warning`). Switch live with `/theme` or `/settings` → `theme`.

## Custom Keybindings (`keybindings.json`)

Override defaults in `~/.pi/agent/keybindings.json`, e.g.:
```json
{
  "app.model.select": ["ctrl+y", "ctrl+l"],
  "app.thinking.cycle": ["shift+tab"],
  "app.tools.expand": ["ctrl+o"]
}
```

## Tools & Security Boundaries

- `--tools read,grep,find` restricts active tools strictly (unlisted tools are rejected at execution time too).
- `--no-tools` disables all tool calls.
- Project `.pi/mcp.json` and project extensions require explicit project trust (`/trust`) before launching.
- `--plugin none` disables all MCP servers and plugins.
