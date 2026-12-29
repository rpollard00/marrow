# Skills (`SKILL.md`), Prompt Templates (`prompts/*.md`) & Context Files

Resource discovery and expansion are implemented in `pkg/mito_core/resources.blood`.

## Skills (`SKILL.md`)

Skills provide reusable, task-specific instructions that agents load on demand (or users trigger manually with `/skill:<name>`).

### Discovery Paths

1. `<agent_dir>/skills/<name>/SKILL.md` (default `~/.pi/agent/skills/<name>/SKILL.md`, always trusted)
2. `<cwd>/.pi/skills/<name>/SKILL.md` (project-local; requires project trust via `/trust` or `-a`/`--approve`)
3. Explicit `--skill <path>` CLI flags (repeatable)

Disable automatic skill discovery with `-ns` / `--no-skills`.

### Frontmatter & Format

```markdown
---
description: "Run release checks and summarize regressions"
disable-model-invocation: false
---
# Release Check Skill

1. Inspect `scripts/test-release.sh` relative to the workspace root.
2. Reference helper scripts inside this skill directory using absolute paths.
```

- **`description`**: Single-line description shown in `<available_skills>` inside the system prompt. If omitted, Mito falls back to the first non-empty, non-heading line of the body.
- **`disable-model-invocation`** (`true` | `false`, default `false`): When `true`, the skill is excluded from `<available_skills>` in the system prompt and can only be invoked explicitly by the user via `/skill:<name>`.
- **Relative path resolution**: Any relative paths mentioned inside `SKILL.md` resolve against the **skill's directory** (the parent directory of `SKILL.md`), and tool calls should pass absolute paths.

### Manual Invocation

Invoke any discovered skill explicitly from the TUI or RPC `prompt` with:

```text
/skill:<name> [optional trailing arguments]
```

Mito expands this via `expand_skill_command` into:

```xml
<skill name="<name>" location="/abs/path/to/SKILL.md">
...markdown body...
</skill>

<optional trailing arguments>
```

## Prompt Templates (`prompts/*.md`)

Prompt templates are reusable slash commands stored as Markdown files.

### Discovery Paths

1. `<agent_dir>/prompts/<name>.md` (default `~/.pi/agent/prompts/<name>.md`)
2. `<cwd>/.pi/prompts/<name>.md` (project-local; requires project trust, overrides global template with the same `<name>`)
3. Explicit `--prompt-template <path>` CLI flags (repeatable)

Disable automatic discovery with `-np` / `--no-prompt-templates`.

### Argument Parsing & Placeholders

Invoke a template as `/<name> [args...]` (supports bash-style single and double quotes with escaped quotes):

```markdown
---
description: Review a file or module for concurrency hazards
---
Review ${1:-the current git diff} with focus on ${2:-race conditions}.
Additional context: ${@:-none}
```

Supported placeholders (`expand_prompt_template`, single-pass without recursive re-expansion of substituted values):

| Placeholder | Expansion |
|---|---|
| `$1`, `$2`, ... | 1-indexed positional argument (empty if missing) |
| `$@` or `$ARGUMENTS` | All parsed arguments joined by single spaces |
| `${N:-default}` | Positional argument `N`, or `default` if empty/missing |
| `${@:-default}` / `${ARGUMENTS:-default}` | All arguments, or `default` if none given |

## Project Context Files (`AGENTS.md` / `CLAUDE.md`)

Unless `-nc` / `--no-context-files` is set, Mito loads context files into `<project_context>`:
1. `<agent_dir>/AGENTS.md` (falls back to `<agent_dir>/CLAUDE.md`)
2. Ancestor walk from filesystem root down to `<cwd>`, checking `AGENTS.md` (or `CLAUDE.md` if absent) at each directory (up to 32 levels)

Reload skills, prompt templates, and context files live inside the TUI with `/reload`.
