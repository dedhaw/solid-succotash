# Windows

Pop any panel out into its own window, or open it as a small always-on-top
**widget** that stays visible while you work in another app (for example a
compact Agents list).

Native + UI only: there is no daemon or core slot. Every window is a separate
webview with its own JS state, talking to the same daemon.

## For users

- The pop-out button at the right of the main tabs opens the visible panel in
  its own window. Clicking it again focuses that window instead of opening a
  second one.
- **Settings → Windows** lists the open windows (Focus / Close / Close all) and
  can open any feature as a window or as a widget.
- A widget has a slim header: drag it by the header, close it with the ×,
  resize it from its edges. It reopens where you left it, at the size you left
  it.
- On macOS, closing the main window (red button or Cmd+W) only hides it:
  terminals and agents keep running, notifications keep arriving, and pop-outs
  and widgets stay open. Click the Dock icon to bring it back. **Quit** (Cmd+Q)
  is what stops the app and everything running in it.

## For other features

```ts
import { popOut } from "../windows";

await popOut("agents");                    // panel window, or focus the open one
await popOut("agents", { widget: true });  // always-on-top widget
await popOut("terminal", { new: true });   // a second terminal window
```

`PopOutOptions`: `widget`, `new`, `title`, `width`, `height` (all optional).
`popOut` rejects if the window could not be opened.

Also exported from `features/windows`: `listWindows()`, `focusWindow(label)`,
`closeWindow(label)`, `closeAllWindows(kind?)`, `onWindowsChanged(listener)`.

A panel does not need to do anything to be pop-out friendly, but note:

- A pop-out window does **not** share JS state with the main window (it has
  its own `useShell` store). Anything that must be shared goes through the
  daemon.
- `Background` components are not mounted in pop-out windows. They live in
  the main window, which on macOS stays alive (hidden) when the user closes it.
- In a widget (`?widget=1`) the panel gets about 320×190 logical pixels by
  default, under a 28px header. A panel that wants a compact widget layout can
  check `new URLSearchParams(location.search).get("widget") === "1"` or style
  under `.single.widget`.

## How a window renders

A window loads `index.html?view=<featureId>` (plus `&widget=1`). `App` renders
that as one panel with no shell. The widget header is not part of `App`:
`features/windows/WidgetChrome.tsx` mounts it in its own React root when the
URL says `widget=1`, and `windows.css` pads `.single.widget` to make room.

## Native command

`invoke("windows_cmd", { action, args })` in
`apps/desktop/src-tauri/src/features/windows.rs`.

| action | args | returns |
|---|---|---|
| `open` | `{ feature, kind?: "panel"\|"widget", widget?: bool, new?: bool, title?, width?, height?, x?, y? }` | `WindowInfo` |
| `list` | none | `WindowInfo[]` (main window first) |
| `focus` | `{ label }` | `null` |
| `close` | `{ label }` (panel or widget only) | `null` |
| `close_all` | `{ kind?: "panel"\|"widget" }` | `{ closed: number }` |

`WindowInfo` is `{ label, feature: string | null, kind: "main"|"panel"|"widget", title, focused }`.

- **Labels** carry the state: `panel:<feature>`, `panel:<feature>:2`,
  `widget:<feature>`. Nothing else is tracked, so the list is always what is
  really open.
- **Reuse**: `open` focuses an existing window for the same feature and kind
  unless `new` is true.
- **Validation**: feature ids must match `[a-z0-9_-]{1,64}`; titles lose
  control characters and are cut to 80 characters; sizes are clamped to a
  minimum (360×240 panel, 180×96 widget). The main window cannot be closed
  through this command.
- **Panel windows**: 960×640, standard decorations, title `<Feature> — Workspace`.
- **Widget windows**: 320×220, no decorations, shadow, always on top, visible
  on all Spaces, resizable, not minimisable/maximisable, `skip_taskbar` (which
  macOS ignores: extra windows never get their own Dock icon there).
- **Remembered placement**: the first widget of each feature saves its
  position and size (logical pixels) to `<app data dir>/windows.json` shortly
  after it stops moving. On reopen the position is used only if it is still on
  an attached screen; the size is always used.

## The main window

`apps/desktop/src-tauri/src/lib.rs` decides what a close request does
(`on_close`) and what a Dock icon click does (`reveal_main_on_reopen`).

- **macOS**: a close request on `main` is cancelled and the window is hidden
  (a fullscreen window leaves fullscreen first). Its webview keeps running. A
  hidden window is still a window to the runtime, so closing the last pop-out
  does not exit the app: it stays in the Dock with nothing on screen, like
  other Mac apps. A Dock click shows and focuses `main` when it is hidden, or
  when nothing is on screen. `focus` with `{ label: "main" }` also shows it.
- **Windows and Linux**: unchanged. There is no Dock to come back from, so
  `main` closes like any other window, and the app exits when its last window
  closes.
- Quit is never intercepted. It ends the process and the embedded daemon.

## Event

Tauri event (not a daemon event) `windows:changed`, no payload, emitted to all
windows when a panel or widget window opens or is destroyed. Subscribe with
`onWindowsChanged`.

## Outside the desktop app

In a browser (`make dev-web`) `popOut` falls back to `window.open` on the same
URL (a small popup for widgets). Windows cannot be listed, focused or closed
from the settings panel there, and nothing is always on top.

## Not done

- Transparent or vibrancy widget windows (need the macOS private API).
- Remembering panel-window placement, and restoring open windows on launch.
- Mobile: the command reports "not available on this platform".
