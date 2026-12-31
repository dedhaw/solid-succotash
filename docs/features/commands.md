# Commands

Every action a person can take has a command: a named entry in the command
palette, optionally with a keyboard shortcut. The palette opens with
Command+K (Control+K outside macOS).

The system lives in `apps/desktop/src/app/commands/`. It is UI-only: no daemon
route and no native code.

## Adding a command

A component registers commands for as long as it is mounted:

    import { useCommands } from "../../app/commands";

    useCommands([
      {
        id: "terminal.new",
        title: "New terminal",
        group: "Terminal",
        shortcut: "Mod+T",
        run: () => open(),
      },
    ]);

Pass a fresh array every render, so `run` sees current props and state.

| Field | Meaning |
|---|---|
| `id` | `<feature>.<action>`. Unique and stable. |
| `title` | The action, in sentence case: "New terminal". |
| `group` | Palette heading, usually the feature's title. |
| `shortcut` | Optional. `Mod+Shift+N`; `Mod` is Command on a Mac, Control elsewhere. Must include `Mod`. |
| `keywords` | Optional extra words for the palette search. |
| `enabled` | `false` hides the command and turns its shortcut off. |

## Where to register

- **Sidebar and main panels** stay mounted while hidden. Register inside the
  panel, where the state is.
- **Settings panels** are mounted only while their page is open. Register from
  the feature's `Background` component instead.
- **Pop-out windows** run the commands of the one panel they show. Widgets
  have no palette.

## Shortcuts

Shortcuts are matched in a capture-phase `keydown` listener, so they work while
a terminal or editor has the focus. Two commands may share a shortcut only if
at most one is enabled at a time: "close the active tab" is registered by
Terminal, Editor and Browser, each enabled only while its own tab is showing.

The keymap is assigned here, so features do not collide:

| Keys | Command | Owner |
|---|---|---|
| `Mod+K` | Show all commands | shell |
| `Mod+,` | Open settings | shell |
| `Mod+B` | Show or hide the sidebar | shell |
| `Mod+Alt+B` | Show or hide the environment | shell |
| `Mod+1`…`9` | Go to the nth workspace | shell |
| `Mod+\` | Split side by side, or back to one pane | shell |
| `Mod+N` | New worktree | worktrees |
| `Mod+Shift+N` | New window | windows |
| `Mod+O` | Open a repository | shell (and "Add repository" while Settings → Worktrees is open) |
| `Mod+Shift+A` | New agent | agents |
| `Mod+Shift+M` | Change agent mode (while an agent chat is focused; `Shift+Tab` in its text bar does the same) | agents |
| `Mod+T` | New terminal | terminal |
| `Mod+W` | Close the active tab | terminal, editor, browser |
| `Mod+Shift+]` / `Mod+Shift+[` | Next / previous tab | terminal, editor, browser |
| `Mod+S` | Save file | editor |
| `Mod+R` | Reload page | browser |
| `Mod+L` | Focus address bar | browser |
| `Mod+[` / `Mod+]` | Back / forward | browser |

A feature that adds a shortcut adds a row here.

### What the Mac app menu keeps

On macOS the app menu sees a Command key before the page does, so a command
cannot use a key the menu owns: `Mod+Q`, `H`, `M`, `Z`, `Shift+Z`, `X`, `C`,
`V`, `A`, and `Shift+W` (Close Window). `Mod+Shift+N` is also a menu item (File,
New Window), which is what makes it work from a pop-out or while an embedded
browser page has the focus. The menu is built in
`src-tauri/src/features/windows.rs`; `Mod+W` is deliberately left out of it so
it reaches the page as "close the active tab".

Two limits to know:

- While an embedded browser page has the keyboard focus, only menu items work.
- `Mod+W` closes a terminal only on a Mac: elsewhere Control+W belongs to the
  shell.
