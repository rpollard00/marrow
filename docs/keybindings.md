# Mito Keybindings (`keybindings.json`)

Mito loads custom TUI keybindings from `<agent_dir>/keybindings.json` (default `~/.pi/agent/keybindings.json`) on startup and on `/reload` (`pkg/mito_tui/keys.blood`). Any omitted actions retain their defaults.

## JSON Schema

Map canonical action names (or legacy short aliases) to either a single key specification string or an array of key specification strings. An optional `"$schema"` key is ignored.

```json
{
  "app.model.select": ["ctrl+y", "ctrl+l"],
  "app.model.cycleForward": "ctrl+p",
  "app.model.cycleBackward": ["shift+ctrl+p", "alt+p"],
  "app.thinking.cycle": "shift+tab",
  "app.tools.expand": "ctrl+o",
  "app.message.copy": "ctrl+x"
}
```

## Key Specification Syntax

Key specs are case-insensitive `modifier+...+key` strings (`parse_key_spec`):

- **Modifiers:** `ctrl` (`control`), `alt` (`opt`, `option`, `meta`), `shift`, `super` (`cmd`, `win`)
- **Named keys:** `escape` (`esc`), `enter` (`return`, `ret`), `tab`, `backtab`, `space`, `plus`, `backspace` (`bs`), `delete` (`del`), `insert` (`ins`), `up`, `down`, `left`, `right`, `home`, `end`, `pageup` (`pgup`), `pagedown` (`pgdn`, `pgdown`), `f1`..`f12`
- **Single characters:** any single ASCII or UTF-8 character (e.g. `"ctrl+l"`, `"alt+p"`, `"ctrl++"`)

## All Remappable Actions & Defaults

Every action registered in `KeybindingMap.default_map()` (`pkg/mito_tui/keys.blood`):

| Canonical Action | Legacy Alias(es) | Default Binding(s) | Description |
|---|---|---|---|
| `app.interrupt` | `interrupt` | `escape` | Interrupt / abort active turn or close overlay |
| `app.clear` | `clear` | `ctrl+c` | Clear editor input (double press exits when empty) |
| `app.exit` | `exit` | `ctrl+d` | Exit Mito when editor is empty |
| `app.thinking.cycle` | `cycleThinkingLevel` | `shift+tab` | Cycle active model's supported thinking levels |
| `app.thinking.save` | — | `ctrl+s` | Save current thinking level preference |
| `app.model.cycleForward` | `cycleModelForward` | `ctrl+p` | Cycle to next available or scoped model |
| `app.model.cycleBackward` | `cycleModelBackward` | `shift+ctrl+p`, `alt+p` | Cycle to previous available or scoped model |
| `app.model.select` | `selectModel` | `ctrl+l` | Open model selector overlay |
| `app.tools.expand` | `expandTools` | `ctrl+o` | Toggle expanded/collapsed tool call output |
| `app.thinking.toggle` | `toggleThinking` | `ctrl+t` | Show or hide reasoning/thinking blocks |
| `app.editor.external` | `externalEditor` | `ctrl+g` | Open prompt in `$VISUAL` / `$EDITOR` |
| `app.message.copy` | `app.clipboard.copy`, `copy` | `ctrl+x` | Copy last assistant response |
| `app.message.followUp` | `followUp` | `alt+enter` | Queue prompt as a follow-up message |
| `app.message.dequeue` | `dequeue` | `alt+up` | Pull queued steering/follow-up back into editor |
| `app.clipboard.pasteImage` | `pasteImage` | `ctrl+v` | Paste image from system clipboard |
| `app.models.save` | — | `ctrl+s` | Save scoped models selection |
| `app.models.enableAll` | — | `ctrl+a` | Enable all models in scoped models overlay |
| `app.models.clearAll` | — | `ctrl+x` | Clear all models in scoped models overlay |
| `app.models.toggleProvider` | — | `ctrl+p` | Toggle an entire provider in scoped models overlay |
| `app.models.reorderUp` | — | `alt+up` | Move selected scoped model up |
| `app.models.reorderDown` | — | `alt+down` | Move selected scoped model down |
| `tui.select.up` | `selectUp` | `up` | Move selection cursor up in overlays/pickers |
| `tui.select.down` | `selectDown` | `down` | Move selection cursor down in overlays/pickers |
| `tui.select.pageUp` | `selectPageUp` | `pageup` | Page up in overlays/pickers |
| `tui.select.pageDown` | `selectPageDown` | `pagedown` | Page down in overlays/pickers |
| `tui.select.confirm` | `selectConfirm` | `enter` | Confirm highlighted overlay/picker item |
| `tui.select.cancel` | `selectCancel` | `escape`, `ctrl+c` | Cancel and close overlay/picker |

Inspect active bindings live inside Mito with `/hotkeys`.
