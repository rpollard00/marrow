# Mito Extensions, Skills, MCP & Codemode

## Bun TypeScript / JavaScript Extensions

Mito executes real TypeScript and JavaScript extensions in an isolated **Bun** JSON-RPC sidecar (`-e path/to/ext.ts` or `~/.pi/agent/extensions/`).

```ts
export default function (pi: any) {
  pi.registerCommand("hello", {
    description: "Run a custom Marrow command",
    handler: async (args: string, ctx: any) => {
      ctx.ui.notify(`Hello ${args || "Marrow"}!`, "info");
    },
  });
}
```

Extensions can register custom slash commands (`pi.registerCommand`), custom tools (`pi.registerTool`), and lifecycle hooks.

## Skills & Prompt Templates

- Skills: `~/.pi/agent/skills/<name>/SKILL.md` (and project `.pi/skills/` or `.agents/skills/`).
- Prompt templates: `~/.pi/agent/prompts/<name>.md` (invoked as `/<name>`).

## MCP Servers (`mcp.json`)

Configure stdio or HTTP MCP servers in `~/.pi/agent/mcp.json` (user-scoped) or `.pi/mcp.json` (project-scoped; gated by `/trust`). Manage from CLI with `mito mcp list|add|remove`. Servers with `"enabled": false` are never started, and hidden/excluded tools are enforced at dispatch time.

## Codemode (QuickJS-NG)

Mito includes an embedded QuickJS-NG sandbox (`pkg/mito_codemode`) for deterministic, low-latency JavaScript tool orchestration with BM25 tool search and journaled execution.
