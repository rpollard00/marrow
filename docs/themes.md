# Mito Custom JSON Themes (`themes/*.json`)

Mito includes three built-in themes (`system`, `dark`, `light`) and loads custom JSON themes via `pkg/mito_tui/theme.blood`.

## Theme Discovery & Selection

Custom themes are loaded in order (later definitions with the same `name` override earlier ones):
1. `<agent_dir>/themes/*.json` (default `~/.pi/agent/themes/*.json`)
2. `<cwd>/.pi/themes/*.json`
3. Explicit `--theme <file.json | dir>` flags (repeatable)

Disable custom theme discovery with `--no-themes`. Select a theme at startup with `--use-theme <name>` (or `"theme"` in `settings.json`), or switch live in the TUI via `/theme`, `/theme <name>`, `/settings`, or `/reload`.

Automatic light/dark pairs (`"light/dark"`) are supported: `ThemeRegistry.resolve` resolves the dark half first and falls back to the light half if needed.

## Theme JSON Schema

```json
{
  "name": "marrow-midnight",
  "appearance": "dark",
  "vars": {
    "coral": "#e25845",
    "amber": "#e8b85c",
    "teal": "#5cc4c0",
    "fg": "#e3e5e8",
    "accentColor": "coral"
  },
  "colors": {
    "text": "fg",
    "accent": "accentColor",
    "border": "#5b7fc7",
    "borderAccent": "coral",
    "userMessageBg": "#1d2640"
  }
}
```

- **`name`** *(required)*: Non-empty theme identifier; must not contain `/`.
- **`appearance`** *(optional)*: `"dark"` (default) or `"light"`. Sets the base fallback palette for any omitted color tokens.
- **`vars`** *(optional)*: Named reusable color values. Variables may reference other variables up to 16 levels deep.
- **`colors`** *(required)*: Map of semantic color token names to color values or variable names.

## Supported Color Formats

Every value in `vars` and `colors` supports:
- `""` (empty string) — terminal default color
- `#RGB` or `#RRGGBB` — 24-bit sRGB hex
- `0`..`255` (JSON integer or numeric string) — 256-color ANSI palette index
- `okhsl(H S% L%)` — perceptual OkHSL (e.g. `"okhsl(14 76% 58%)"`)
- `oklch(L C H)` — perceptual OkLCH (e.g. `"oklch(68% 0.16 32)"`)

## Supported Color Keys

### Core UI & Status

| Key | Purpose |
|---|---|
| `text` | Primary body text (also derives bold `text_bold`) |
| `muted` | Secondary labels and editor placeholder text |
| `dim` | Low-emphasis dimmed text |
| `accent` | Primary accent, user label, thinking header |
| `border` | Primary box borders, user bar, diff headers |
| `borderAccent` | Highlighted/focused border |
| `borderMuted` | Subtle borders and tool box frame |
| `success` | Success badges and confirmations |
| `error` | Error messages and failed statuses |
| `warning` | Warnings and default tool title highlight |
| `selectedBg` | Selected row background in popups and overlays |

### User Messages & Thinking Borders

| Key | Purpose |
|---|---|
| `userMessageBg` | Background fill behind user message blocks |
| `userMessageText` | Foreground color for user message text |
| `thinkingText` | Dim/italic reasoning block body text |
| `thinkingOff` | Editor border rule when thinking is `off` |
| `thinkingMinimal` | Editor border rule when thinking is `minimal` |
| `thinkingLow` | Editor border rule when thinking is `low` |
| `thinkingMedium` | Editor border rule when thinking is `medium` |
| `thinkingHigh` | Editor border rule when thinking is `high` |
| `thinkingXhigh` | Editor border rule when thinking is `xhigh` |
| `thinkingMax` | Editor border rule when thinking is `max` (inherits `thinkingXhigh` if omitted) |

### Tool Execution & Diffs

| Key | Purpose |
|---|---|
| `toolPendingBg` | Background while a tool call is running |
| `toolSuccessBg` | Background when a tool call succeeds |
| `toolErrorBg` | Background when a tool call returns an error |
| `toolTitle` | Tool name header |
| `toolOutput` | Tool output body text |
| `toolDiffAdded` | Added `+` diff lines |
| `toolDiffRemoved` | Removed `-` diff lines |
| `toolDiffContext` | Unchanged diff context lines |

### Markdown Tokens

| Key | Purpose |
|---|---|
| `mdHeading` | Markdown headings (`#` .. `######`) |
| `mdLink` | Markdown link text |
| `mdLinkUrl` | Markdown link destination URL |
| `mdCode` | Inline code spans |
| `mdCodeBlock` | Fenced code-block default foreground |
| `mdCodeBlockBorder` | Fenced code-block fence/border line |
| `mdQuote` | Blockquote body text |
| `mdQuoteBorder` | Blockquote leading bar (`>`) |
| `mdHr` | Horizontal rule (`---`) |
| `mdListBullet` | Bullet and ordered list markers |

### Syntax Highlighting Tokens

Fenced code-block themes use the standard syntax token keys:

| Key | Purpose |
|---|---|
| `syntaxKeyword` | Language keywords (`fn`, `pub`, `let`, `if`, `match`, `import`) |
| `syntaxFunction` | Function and method names |
| `syntaxType` | Types, structs, enums, interfaces, and traits |
| `syntaxString` | String and character literals |
| `syntaxNumber` | Numeric and boolean literals |
| `syntaxComment` | Line and block comments |
| `syntaxVariable` | Identifiers and parameters |
| `syntaxOperator` | Operators (`=>`, `==`, `!=`, `->`, `+`, `&&`) |
| `syntaxPunctuation` | Braces, brackets, parentheses, and delimiters |

## Runnable Example

See `examples/themes/marrow-midnight.json` (bundled under `../examples/themes/marrow-midnight.json`):

```sh
mito --theme examples/themes/marrow-midnight.json --use-theme marrow-midnight
```
