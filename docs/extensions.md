# Mito Extensions (Bun TypeScript / JavaScript Sidecar)

Mito runs TypeScript and JavaScript extensions inside an isolated **Bun** sidecar process (`pkg/mito_extensions/host_script.blood`) speaking newline-delimited JSON-RPC 2.0 over `stdin`/`stdout`. All `console.log`/`warn`/`info`/`debug` output inside extensions is redirected to `stderr` so JSON-RPC frames remain clean.

## Bun Discovery

Mito requires **Bun** (never Node.js) and locates it in order:
1. `$PI_BUN_BIN` environment variable
2. `bun` on `PATH`
3. `$HOME/.bun/bin/bun`
4. `/home/linuxbrew/.linuxbrew/bin/bun`, `/usr/local/bin/bun`, `/usr/bin/bun`

## Loading, Discovery & Trust Rules

Extensions are discovered in order by `discover_extension_paths`:
1. **User extensions (always trusted):** `~/.pi/agent/extensions/` (`$PI_CODING_AGENT_DIR/extensions/`)
2. **Project extensions (trust-gated):** `<cwd>/.pi/extensions/` — loaded **only** when the project is trusted in `~/.pi/agent/trust.json` (via `/trust` or `-a`/`--approve`; denied by `-na`/`--no-approve`)
3. **Installed packages:** extension entrypoints declared in installed packages' `package.json`
4. **Explicit CLI flags:** `-e <path>` / `--extension <path>` (repeatable; always loaded even when `-ne`/`--no-extensions` is set)

Inside an extensions directory, Mito loads:
- Any top-level `.ts`, `.js`, `.mts`, or `.mjs` file
- Any subdirectory containing a `package.json` declaring `extensions`, or `index.ts` / `index.js`

## Module Entrypoint

Export a default function (or named `activate` function) accepting the `pi` extension API object:

```ts
export default function (pi: any) {
  // register commands, tools, flags, shortcuts, providers, and event handlers
}
```

## Extension API (`pi`)

### Commands: `pi.registerCommand(name, options)`

Registers a custom slash command invoked as `/<name> [args]`:

```ts
pi.registerCommand("hello", {
  description: "Greet a user from a Marrow extension",
  handler: async (args: string, ctx: any) => {
    const target = args.trim() || "Marrow";
    ctx.ui.notify(`Hello, ${target}! (cwd: ${ctx.cwd})`, "info");
  },
});
```

### Tools: `pi.registerTool(definition)`

Registers an LLM-callable tool with a JSON Schema `parameters` object and an async `execute` function:

```ts
pi.registerTool({
  name: "marrow_greet",
  label: "Marrow Greet",
  description: "Return a formatted greeting for the given name.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Person or project to greet" },
    },
    required: ["name"],
  },
  async execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: ((partial: unknown) => void) | undefined, ctx: any) {
    const who = typeof params.name === "string" ? params.name : "world";
    return {
      content: [{ type: "text", text: `Hello ${who} from ${ctx.cwd}` }],
      isError: false,
      details: { toolCallId, who },
    };
  },
});
```

Tool return values are normalized cleanly:
- `{ content: [{ type: "text", text } | { type: "image", data, mimeType }], isError?: boolean, details?: unknown }`
- Returning a plain `string`, array of blocks/strings, or JSON object is automatically wrapped as text content.

### Lifecycle Events: `pi.on(event, handler)`

Returns an unsubscribe function `() => void`. Supported events and return payloads:

| Event | Handler Signature | Supported Return Object |
|---|---|---|
| `before_agent_start` | `(event, ctx)` | `{ systemPrompt?: string, appendSystemPrompt?: string, message?: unknown }` |
| `tool_call` | `(event, ctx)` | `{ block: true, reason?: string }` to block execution |
| `tool_result` | `(event, ctx)` | `{ content?: unknown, details?: unknown, isError?: boolean }` to rewrite tool output |
| `input` | `(event, ctx)` | `{ action: "handled" }` or `{ action: "transform", text?: string, images?: unknown[] }` |
| `session_shutdown` | `(event, ctx)` | Cleanup hook invoked when the extension host shuts down |

### Additional `pi` Methods

- **Inter-extension event bus:** `pi.events.on(channel, handler)` (returns unsubscribe fn), `pi.events.emit(channel, payload?)`
- **Providers:** `pi.registerProvider(name, config)`, `pi.unregisterProvider(name)`
- **Flags:** `pi.registerFlag(name, { description?, type?: "boolean" | "string", default? })`, `pi.getFlag(name)`
- **Shortcuts:** `pi.registerShortcut(key, { description?, handler(ctx) })`
- **Messages & entries:** `pi.sendMessage(message, options?)`, `pi.sendUserMessage(content, options?)`, `pi.appendEntry(customType, data?)`
- **Session & tools:** `pi.setSessionName(name)`, `pi.getSessionName()`, `pi.getActiveTools()`, `pi.getAllTools()`, `pi.setActiveTools(toolNames)`, `pi.getCommands()`, `pi.getThinkingLevel()`, `pi.setThinkingLevel(level)`
- **Subprocess helper:** `await pi.exec(cmd, args?, { cwd?, timeout?, signal? })` -> `{ stdout, stderr, code, killed }`

## Handler Context (`ctx`)

Every command, tool, and event handler receives `ctx`:

- `ctx.cwd` — absolute working directory string
- `ctx.hasUI` — `true` in interactive TUI, `false` in headless/RPC/print mode
- `ctx.mode` — active mode (`"tui"`, `"rpc"`, `"json"`, `"text"`)
- `ctx.thinkingLevel` — current thinking level string
- `ctx.isProjectTrusted()` — whether `<cwd>/.pi/` is trusted
- `ctx.getSystemPrompt()` — current active system prompt
- `ctx.sessionManager` — `{ getCwd(), getSessionId(), getSessionFile(), getSessionName(), getEntries(), getBranch(), getLeafId(), getHeader() }`
- `ctx.ui`:
  - `ctx.ui.notify(message, type?: "info" | "warning" | "error")` — displays a TUI notice
  - `ctx.ui.setStatus(key, text | undefined)` — sets or clears a status bar item
  - `ctx.ui.setEditorText(text)`, `ctx.ui.pasteToEditor(text)`, `ctx.ui.getEditorText()`
  - `ctx.ui.getToolsExpanded()`, `ctx.ui.setToolsExpanded(expanded)`

## Runnable Example

See `examples/extensions/hello.ts` (bundled alongside this docs directory under `../examples/extensions/hello.ts`) and test it with:

```sh
mito -e examples/extensions/hello.ts
```
