# Commands

Every action a person can take has a command: a named entry in the command
palette, optionally with a keyboard shortcut. The palette opens with
Command+Shift+P or Command+K (Control outside macOS).

The system lives in `packages/ui/src/app/commands/`. It is UI-only: no daemon
route and no native code. The `/` commands of an agent's text bar are something
else: see [agents.md](agents.md), and there "Monitoring a pull request" for
`/monitor-pr`.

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
| `shortcut` | Optional. `Mod+Shift+N`, or a list when several keys run it (the palette shows the first). `Mod` is Command on a Mac, Control elsewhere; `Ctrl` is the Control key itself on every platform. Must include `Mod` or `Ctrl`. |
| `keywords` | Optional extra words for the palette search. |
| `enabled` | `false` hides the command and turns its shortcut off. |
| `over` | Optional. Covers its shortcut still works over: `"settings"`, `"palette"`. See "Shortcuts". |

## Palette modes

The palette lists more than commands. What it lists is decided by how the
text in its input begins, as in VS Code: `>` is the built-in commands mode;
a feature adds a mode with its own prefix.

    import { openPalette, usePaletteMode, type PaletteMode } from "../../app/commands";

    const files: PaletteMode = {
      id: "files",
      prefix: "",                       // the mode for text with no prefix
      placeholder: "Search files by name",
      empty: "No matching files.",
      search: async (query, signal) => [{ id, title, detail, run }],
    };

    usePaletteMode(files);              // in the feature's Background
    openPalette("");                    // from its command: opens in that mode

- The longest matching prefix wins. Text that matches no prefix is searched
  as commands, so the palette works with no extra mode registered.
- `search` runs on every keystroke. Return an array when the answer is at
  hand, a promise when it is fetched; the rows on screen stay until the
  promise settles. `signal` aborts when the text has moved on: a mode that
  calls the daemon waits about 150 ms first and checks it.
- `rank(items, query, texts)` and `score(query, text)` are the palette's own
  fuzzy match, exported for modes.
- Keep the mode object stable (a module constant, or memoised).

Prefixes are assigned here: `>` commands (shell), `""` files (editor), `%`
text search (search, [search.md](search.md)), `:` go to line (editor).

## Where to register

- **Sidebar and main panels** stay mounted while hidden. Register inside the
  panel, where the state is.
- **Settings panels** are mounted only while their page is open. Register from
  the feature's `Background` component instead.
- **Pop-out windows** run the commands of the one panel they show. Widgets
  have no palette.

## Shortcuts

Shortcuts are matched in a capture-phase `keydown` listener, so they work while
a terminal or editor has the focus. Two things keep keys for themselves.

**A terminal** that has the focus keeps Control keys, because they belong to
the shell and the agent CLIs (`leftToTerminal`):

- everywhere, a shortcut written with `Ctrl` and no `Mod` (`Ctrl+N`, `Ctrl+Tab`);
- outside a Mac, where `Mod` is Control, also every `Mod` shortcut without
  Shift or Alt: `Mod+K`, `Mod+B`, `Mod+T`, `Mod+1`. A shortcut with Shift or Alt
  still works from there (`Mod+Shift+P` for the palette), and so does `Mod+,`,
  which a shell has no use for. So a new command that should work from a
  terminal needs a key with Shift or Alt.

**Text** may list shortcuts in a `data-own-keys` attribute (`leftToText`):
rendered markdown keeps `Mod+B`, `Mod+I`, `Mod+E` and `Mod+Shift+X` for its
formatting while it has the focus.

Two commands may share a shortcut only if at most one is enabled at a time: "close the active tab" is registered by
Terminal, Editor and Browser, each enabled only while its own tab is showing.
The shell's "Close this tab" holds the same key for every other kind of tab
(an agent, a diagram): it gives the key up while one of those three is in
front.

While Settings, the palette or a dialog is open, keys that act on what is
hidden behind it do nothing: `Mod+W` must not close a tab nobody can see. A
command whose keys make sense there says so with `over: ["settings"]` or
`over: ["palette"]`: `Mod+K`, `Mod+O`, `Mod+,` and `Mod+Shift+N` work over
Settings, and `Mod+P`, `Mod+Shift+F` and `Ctrl+G` change what an open palette
lists. Over a confirmation or the connect screen no shortcut runs. A command
picked in the palette always runs. See "Covers" in docs/ui-shell.md.

A field that acts on Return, Escape or the arrows itself first asks
`isComposing(event)` (from `app/commands`): while someone writes Japanese or
Chinese, those keys pick a word and are not the field's. Checking
`event.isComposing` alone is not enough: Safari and the Mac app report such a
key as key code 229 instead.

The keymap is assigned here, so features do not collide:

| Keys | Command | Owner |
|---|---|---|
| `Mod+Shift+P`, `Mod+K` | Show all commands (`Mod+K` not from a terminal on a Mac: next row) | shell |
| `Mod+K` on a Mac, while a terminal has the focus | Clear the terminal. Not a command: xterm's key handler has it, and `data-own-keys` keeps it from the palette | terminal |
| `Mod+,` | Open settings | shell |
| `Mod+B` | Show or hide the sidebar (not while Settings is open) | shell |
| `Mod+Alt+B` | Show or hide the environment (not while Settings is open) | shell |
| `Mod+1`…`9` | Go to the nth workspace | shell |
| `Mod+\` | Split side by side, or back to one pane | shell |
| `Mod+W` | Close this tab, when it is not a terminal, a file or a browser tab (those have their own row below) | shell |
| `Mod+Shift+T` | Reopen closed tab | shell |
| `Mod+Alt+ArrowRight` / `Mod+Alt+ArrowLeft`, `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab in the focused pane | shell |
| `Mod+Alt+ArrowDown` / `Mod+Alt+ArrowUp` | Focus the next / previous pane | shell |
| `Mod+J`, ``Ctrl+` `` | Show the terminal: the open one, else a new one | shell |
| `Mod+Shift+E` / `Mod+Shift+G` | Show files / changes in the Environment tray (not while Settings is open) | shell |
| `Mod+N`, `Ctrl+N` | New agent tab | agents |
| `Mod+Shift+N` | New window | windows |
| `Mod+O` | Open a repository | shell (and "Add repository" while Settings → Worktrees is open) |
| `Mod+Shift+A` | New agent (a terminal agent, from Settings → Terminal agents) | agents |
| `Mod+Shift+J` | Go to the next agent that needs you: approvals and questions first, those of agents in a terminal too, then what finished and nobody has looked at, round and round, in every open repository | attention |
| `Mod+Shift+M` | Change agent mode (while an agent chat is focused; `Shift+Tab` in its text bar does the same) | agents |
| `Mod+T`, ``Ctrl+Shift+` `` (outside a Mac it works from a terminal too) | New terminal | terminal |
| `Mod+W` | Close the active tab | terminal, editor, browser |
| `Mod+Shift+]` / `Mod+Shift+[` | Next / previous tab | terminal, editor, browser |
| `Mod+S` | Save file (on an untitled editor tab: Save as…) | editor |
| `Mod+Shift+S` | Save as…: name an untitled editor tab's file | editor |
| `Mod+P` | Go to file (the palette's `files` mode) | editor |
| `Ctrl+G` | Go to line (the palette's `:` mode) | editor |
| `Mod+F` | Find in the file. Not a command: CodeMirror's own key, while an editor has the focus | editor |
| `Mod+Shift+F` | Search in files (the palette's `%` mode) | search |
| `Mod+R` | Reload page | browser |
| `Mod+L` | Focus address bar | browser |
| `Mod+[` / `Mod+]` | Back / forward | browser |

A feature that adds a shortcut adds a row here.

### Hold Mod to see the keys

While Mod is held by itself (Command on a Mac, Control elsewhere), every
control on screen that a shortcut also does is ringed, with its keys beside
it: `⌘B` on the sidebar button, `⌘W` on the tab in front. It is
`app/commands/KeyHints.tsx`, mounted with the command layer.

A control says which command it does:

    <button data-command="shell.sidebar" … />

- The keys are read from the registry, not written on the control. A control
  is marked only while its command is registered, on (`enabled`), has a
  shortcut and is in reach of the keys (`over`, see above). The first shortcut
  of a command is the one shown.
- Several ids, space between, when which command answers depends on what is
  in front: a tab's close button names the shell's "Close this tab" and the
  terminal's, the editor's and the browser's own.
- A view that can be on screen twice (a browser in each pane) sets the
  attribute only on the one its commands act on: `data-command={focused ?
  "browser.reload" : undefined}`.
- A control that is not drawn, is inside something `inert`, or has a menu or
  a dialog over it is left out. So is one whose command is off: the row of
  the workspace you are in has no `⌘1`.
- The keys show after 400 ms, so a quick `Mod+C` never sees them. Another key,
  a press of the mouse, or the window losing the keyboard takes them away;
  Shift and Alt do not. There is nothing to see where there is no keyboard.

A feature that adds a button for a command with keys gives it `data-command`.
A command with keys and no control on screen (`Mod+Shift+P`, `Mod+J`) is not
shown here: the Keyboard shortcuts page lists those.

### Keyboard shortcuts page

Settings → Keyboard shortcuts (`features/shortcuts`) is the same table for the
person using the app. It is drawn from the registry, not from this file: it
re-reads the store's `sources` whenever `version` changes, so a command with a
`shortcut` appears there, under its `group`, with every key it has, and with
no change to the page. Things to know:

- It lists commands that are turned off too (`enabled: false`), marked "Not
  available right now": with Settings over the tabs, "close the active tab"
  is off, and its key is still taken.
- Commands registered inside another settings panel are missing: that panel
  is not mounted while this page is open. Register from a `Background`.
- A search field filters by title, group and keys (`⇧⌘P`, `mod+shift+p` and
  `cmd shift p` all match). A checkbox adds the commands that have no key.
- Keys that are not commands are a short fixed list, "Also", in
  `features/shortcuts/rows.ts`: Escape, `Shift+Tab` in an agent's text bar
  and, in the Mac app, the menu bar's own (Close Window, Minimize, full
  screen, Hide, Quit). One is dropped once a command has the same key. Add to
  it only a key that is in the code, and name the file beside it.
- The page has no command of its own. The shell's generated "Open Keyboard
  shortcuts settings" opens it; the feature's `keywords` (a `FeatureDef`
  field, for settings sections) make the palette find it as "keybindings",
  "keymap" or "hotkeys".
- It has no key: `Mod+/`, the usual one, is "toggle comment" in the editor
  (CodeMirror's default keymap), and a command shortcut would take it from
  there.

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
  shell. For the same reason the shell's "Close this tab" is written `Ctrl+W`
  outside a Mac: a terminal that has the focus in another pane keeps the key.
- On a Mac the `Ctrl` keys (``Ctrl+` ``, ``Ctrl+Shift+` ``, `Ctrl+Tab`) do
  nothing while a terminal has the focus. From there use `Mod+J`, `Mod+T` and
  `Mod+Alt+ArrowRight` / `ArrowLeft`. Elsewhere use ``Ctrl+Shift+` `` for a new
  terminal and `Mod+Alt+ArrowRight` / `ArrowLeft` for the tabs.
