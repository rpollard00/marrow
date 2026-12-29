// Runnable Marrow / Mito Bun TypeScript Extension Example
// Run with: mito -e examples/extensions/hello.ts
// Or copy into: ~/.pi/agent/extensions/hello.ts

interface ExtensionContext {
  cwd: string;
  hasUI: boolean;
  mode: string;
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
  };
}

interface ExtensionAPI {
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: ExtensionContext) => void | Promise<void>;
    },
  ): void;
  registerTool(definition: {
    name: string;
    label?: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal,
      onUpdate: ((partial: unknown) => void) | undefined,
      ctx: ExtensionContext,
    ) => Promise<{
      content: Array<{ type: "text"; text: string }>;
      isError?: boolean;
      details?: unknown;
    }>;
  }): void;
  on(
    event: string,
    handler: (
      event: Record<string, unknown>,
      ctx: ExtensionContext,
    ) => unknown | Promise<unknown>,
  ): () => void;
}

export default function (pi: ExtensionAPI): void {
  pi.registerCommand("hello", {
    description: "Display a greeting from the Marrow hello example extension",
    handler: async (args, ctx) => {
      const target = args.trim() || "Marrow";
      ctx.ui.notify(`Hello, ${target}! Running in ${ctx.cwd}`, "info");
    },
  });

  pi.registerTool({
    name: "marrow_greet",
    label: "Marrow Greet",
    description: "Generate a structured greeting for a name or project.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of the person or project to greet",
        },
        enthusiastic: {
          type: "boolean",
          description: "Use an exclamation mark when true",
        },
      },
      required: ["name"],
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const who =
        typeof params.name === "string" && params.name.trim().length > 0
          ? params.name.trim()
          : "Marrow";
      const punct = params.enthusiastic === true ? "!" : ".";
      return {
        content: [
          {
            type: "text",
            text: `Hello, ${who}${punct} (workspace: ${ctx.cwd})`,
          },
        ],
        isError: false,
        details: { toolCallId, who, cwd: ctx.cwd },
      };
    },
  });
}
