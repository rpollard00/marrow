# Models, Settings, Authentication & Thinking Levels

Model configuration, settings merging, credential storage, and OAuth flows live in `pkg/mito_ai/{config,settings,oauth,registry,types}.blood` and `pkg/mito/args.blood`.

## Agent Directory

All user-scoped config lives in `<agent_dir>` (`--agent-dir <dir>` > `$PI_CODING_AGENT_DIR` > `$HOME/.pi/agent`):
- `models.json` — custom providers and model definitions (JSONC supported)
- `settings.json` — defaults, UI preferences, tool filters, and trust policy
- `auth.json` — `0600` cross-process file-locked (`auth.json.lock`) API keys and OAuth tokens
- `keybindings.json` — TUI shortcut overrides
- `mcp.json` — global MCP server configuration
- `trust.json` — per-directory project trust decisions

## `models.json` (Custom & Local Providers)

`models.json` supports JSONC (`//` line comments, `/* */` block comments, and trailing commas):

```jsonc
{
  "providers": {
    "local-ollama": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "headers": {
        "X-Client": "marrow"
      },
      "models": [
        {
          "id": "qwen2.5-coder:32b",
          "name": "Qwen 2.5 Coder 32B",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 128000,
          "maxTokens": 8192,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    },
    "corp-gateway": {
      "baseUrl": "https://llm.internal.example/v1",
      "api": "openai-responses",
      "apiKey": "!pass show corp/llm-token",
      "models": [
        { "id": "gpt-5", "name": "GPT-5", "reasoning": true, "input": ["text", "image"] }
      ]
    }
  }
}
```

### Supported Wire APIs (`KnownApi`)

`openai-completions`, `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `anthropic-messages`, `bedrock-converse-stream`, `google-generative-ai`, `google-gemini-cli`, `google-vertex`, `mistral-conversations`, `custom`.

### Secret Expressions (`apiKey`)

`resolve_secret_expr` resolves `models.json` `apiKey` strings:
- `!command ...` — runs `/bin/sh -c "<command>"` and trims stdout
- `$ENV_VAR` or `${ENV_VAR}` — interpolates from environment variables (returns unset if missing)
- `$$` / `$!` — literal `$` / `!`
- Plain unprefixed string (e.g. `"ollama"`) — treated verbatim as a literal key, never looked up as an env var

## `settings.json`

Mito loads `<agent_dir>/settings.json` and merges `<cwd>/.pi/settings.json` on top when the project is trusted (`load_merged_settings`). Writes use atomic `0600` temp-file rename and preserve unknown top-level keys.

| Field | Default | Description |
|---|---|---|
| `defaultProvider` | `null` | Default provider name |
| `defaultModel` | `null` | Default model ID |
| `defaultThinkingLevel` | `null` (`off`) | Default thinking level |
| `theme` | `"dark"` | Active TUI theme (`system`, `dark`, `light`, or custom name) |
| `hideThinkingBlock` | `false` | Hide reasoning blocks in TUI |
| `quietStartup` | `false` | Minimize startup banner output |
| `enabledModels` | `[]` | Scoped model glob list for model cycling |
| `steeringMode` | `"one-at-a-time"` | `"one-at-a-time"` \| `"all"` |
| `followUpMode` | `"one-at-a-time"` | `"one-at-a-time"` \| `"all"` |
| `compaction.enabled` (`autoCompact`) | `true` | Automatic context compaction |
| `retry.enabled` (`autoRetry`) | `true` | Automatic transient error retry |
| `doubleEscapeAction` | `"tree"` | Action on double-Escape in editor |
| `treeFilterMode` | `"default"` | Session tree view filter |
| `defaultProjectTrust` | `"ask"` | `"ask"` \| `"always"` \| `"never"` |
| `sessionDir` | `null` | Custom session directory override |
| `defaultTools` | *(omitted)* | Optional default tool allowlist / modifiers |
| `excludeTools` | `[]` | Tool name/glob exclusions (e.g. `["mcp__*"]`) |

## Authentication, OAuth & Credential Precedence

### Credential Precedence (Highest to Lowest)

1. CLI `--api-key <KEY>`
2. `<agent_dir>/auth.json` (API key or OAuth access token with automatic refresh 5 minutes before expiry)
3. Provider environment variable
4. `models.json` provider `apiKey` expression

### Provider Environment Variables

| Provider | Environment Variable(s) |
|---|---|
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` |
| `google` | `GEMINI_API_KEY` |
| `google-vertex` | `GOOGLE_CLOUD_API_KEY` |
| `azure` | `AZURE_OPENAI_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `groq` | `GROQ_API_KEY` |
| `xai` | `XAI_API_KEY` |
| `mistral` | `MISTRAL_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `cerebras` | `CEREBRAS_API_KEY` |
| `zai` | `ZAI_API_KEY` |
| `zai-coding-cn` | `ZAI_CODING_CN_API_KEY` |
| `fireworks` | `FIREWORKS_API_KEY` |
| `together` | `TOGETHER_API_KEY` |
| `nvidia` | `NVIDIA_API_KEY` |
| `minimax` | `MINIMAX_API_KEY` |
| `moonshotai` | `MOONSHOT_API_KEY` |
| `kimi-coding` | `KIMI_API_KEY` |
| `meta` | `META_API_KEY` |
| `radius` | `RADIUS_API_KEY` |

Note: `openai-codex` is OAuth-only and intentionally does **not** read `OPENAI_API_KEY`.

### OAuth 2.0 Logins (`mito auth` & `/login`)

Built-in OAuth PKCE / Device-Code providers (`list_oauth_providers` in `pkg/mito_ai/oauth.blood`):
`openai-codex`, `openai`, `github-copilot`, `openrouter`, `google-ai-ultra`, `google-gemini-cli`, `kimi-coding`, `xai`, `radius`.

```sh
mito auth login openai-codex
mito auth list
mito auth check
mito auth print-bearer-token openai-codex
mito auth logout openai-codex
```

### `auth.json` Format

```json
{
  "openai": { "type": "api_key", "key": "sk-..." },
  "openai-codex": {
    "type": "oauth",
    "access": "...",
    "refresh": "...",
    "expires": 1767000000000,
    "accountId": "..."
  }
}
```

## Thinking Levels

Supported levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.

Select via `--thinking <level>`, `--model provider/id:high`, `/thinking <level>`, `Shift+Tab`, or RPC `set_thinking_level`. Levels are automatically clamped to each model's capability (`clamp_thinking_for_model`):
- Non-reasoning models clamp to `off`.
- `anthropic-messages` reasoning models support `off`..`high` and `max`.
- `openai-responses` / `openai-codex-responses` / `azure-openai-responses` reasoning models support `off`..`high` and `xhigh`.
- Other reasoning models support `off`..`high`.
