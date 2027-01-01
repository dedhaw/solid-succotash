# Windows

Open another full workspace window, pop any panel out into its own window, or
open a panel as a small always-on-top **widget** that stays visible while you
work in another app (for example a compact Agents list).

Native + UI only: there is no daemon or core slot. Every window is a separate
webview with its own JS state, talking to the same daemon. The active worktree
is the one thing kept the same in the first workspace window, its pop-outs and
its widgets; another full workspace window keeps its own.

## For users

- **New window** (Shift-Command-N, Ctrl+Shift+N elsewhere; also File → New
  Window on macOS) opens another full workspace window. It starts on the
  welcome screen with no worktree selected, so two windows can work in two
  worktrees side by side.
- The pop-out button at the right of the main tabs opens the visible panel in
  its own window. Clicking it again focuses that window instead of opening a
  second one.
- **Settings → Windows** lists the open windows (Focus / Close / Close all) and
  can open any feature as a window or as a widget.
- The command palette has the same actions under **Windows** (see Commands).
- On macOS, File → Close Window is Shift-Command-W. Command-W is left to the
  app, which closes the active tab with it.
- A widget has a slim header: drag it by the header, close it with the ×,
  resize it from its edges. It reopens where you left it, at the size you left
  it.
- A pop-out or widget works on the worktree selected in the first workspace
  window, and follows it when you select another one there. A window opened
  with **New window** does not: it has its own worktree.
- Clicking something that belongs to another panel (a session in the Agents
  widget, a link in a popped-out terminal) shows it in the first workspace
  window and brings that window to the front.
- The first workspace window comes back on the worktree and tab it had when
  it was last used.
- A workspace window is dragged by its top bar, anywhere except the buttons.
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

`newWorkspaceWindow()` opens another full workspace window and rejects the
same way.

Also exported from `features/windows`: `listWindows()`, `focusWindow(label)`,
`closeWindow(label)`, `closeAllWindows(kind?)`, `onWindowsChanged(listener)`.

A panel does not need to do anything to be pop-out friendly, but note:

- No window shares JS state with another (each has its own `useShell` store).
  The exception is `activeWorktree`, which `src/app/store.ts` keeps the same
  in the first workspace window and every pop-out and widget (see "State
  shared between windows"), so a panel just reads `useShell` as usual.
  Anything else that must be shared goes through the daemon. `localStorage` is
  shared, but a window only reads it when it asks.
- A request for another panel (`workspace:focus-terminal`,
  `workspace:open-url`, `workspace:open-file`) works from a pop-out without
  the sender doing anything: see "Requests for another panel". A new request
  event needs a line in `INTENTS` in `features/windows/intents.ts`.
- `Background` components are not mounted in pop-out windows. They **are**
  mounted in every full workspace window, so with two of those open each
  `Background` runs twice in the same app. A `Background` that does something
  once per event outside its own window (a system notification, a sound, a
  write) must make sure only one window does it. The first workspace window
  (`main`) stays alive, hidden, on macOS when the user closes it, so its
  `Background` components keep running.
- In a widget (`?widget=1`) the panel gets about 320×190 logical pixels by
  default, under a 28px header. A panel that wants a compact widget layout can
  check `new URLSearchParams(location.search).get("widget") === "1"` or style
  under `.single.widget`.

## Commands

Registered by `features/windows/Background.tsx` (the feature's `Background`,
because its settings page is only mounted while open), all in the group
**Windows**:

| id | title | shortcut |
|---|---|---|
| `windows.new` | New window | `Mod+Shift+N` |
| `windows.open.<feature>` | Open \<Title\> in a new window | |
| `windows.widget.<feature>` | Open \<Title\> as a widget | |
| `windows.closeAll` | Close all pop-out windows (desktop app only) | |
| `windows.close` | Close this window | |

The per-feature pair exists for each feature in the `main` area. Because
`Background` is not mounted in pop-out windows, these commands are in the
palette of full workspace windows only.

## How a window renders

A full workspace window loads `index.html` with no query: the whole shell.

A panel or widget window loads `index.html?view=<featureId>` (plus `&widget=1`). `App` renders
that as one panel with no shell. A settings page gets the margin it has in
Settings (`.single-page`); a main panel fills the window. A `background`
feature has no panel, so Settings > Windows does not list it. The widget header is not part of `App`:
`features/windows/WidgetChrome.tsx` mounts it in its own React root when the
URL says `widget=1`, and `windows.css` pads `.single.widget` to make room.

## State shared between windows

All windows load the same origin (`http://localhost:1420` in dev,
`tauri://localhost` in a build, one browser origin under `make dev-web`), so
they share localStorage and a `BroadcastChannel`. `src/app/windowChannel.ts`
wraps the channel (`post`, `subscribe`), and falls back to localStorage
`storage` events in a webview that has no `BroadcastChannel`.

Not every window takes part. `windowRole()` in `src/app/store.ts` says what a
window is, and it does not change while the window lives:

- `main`: the workspace window the app starts with (Tauri label `main`; in a
  browser, a tab nothing opened).
- `pop-out`: a `?view=<feature>` panel or widget.
- `extra`: any other full workspace window (`main:2`, `main:3`; in a browser,
  a tab opened by `newWorkspaceWindow`). It starts on the welcome screen with
  no worktree, so two windows can work in two worktrees. It reads and writes
  nothing below: its worktree and tab last as long as the window.

For `main` and `pop-out` windows, `src/app/store.ts` uses both:

- **Remembered** in localStorage under `workspace.shell`:
  `{ worktrees: { <daemon key>: path }, activeMain }`. A new window (and the
  main window after a reload or relaunch) starts from it. The worktree is
  restored once `initDaemon` has resolved the daemon, not before: until then
  it is not known which machine a saved path belongs to.
- **Per daemon**: a path only means something on its own machine, so the
  worktree is stored by daemon key: the daemon's URL, or `embedded` for the
  embedded daemon, whose port changes every launch. Pointing the app at
  another daemon shows that daemon's remembered worktree, or none.
- **Live**: `setActiveWorktree` posts `{ type: "worktree", daemon, path }`;
  every other `main` or `pop-out` window on the same daemon adopts it. Going
  back to the welcome screen (`showWelcome`) is such a change, to no worktree.
- **Open repositories** (which repositories are open, and the workspace last
  used in each) are the main window's alone: remembered per daemon key in
  `workspace.layout` beside the saved tabs, never written by a pop-out or an
  `extra` window. Closing a repository or losing a worktree in the main
  window moves `activeWorktree` to the next open workspace, which pop-outs
  follow like any other change. See "Open repositories" in
  [../ui-shell.md](../ui-shell.md).
- `activeMain` is remembered for the main window only. A pop-out's store has
  the field too (features set it when they ask for a panel), but never saves
  it.

## Requests for another panel

Features ask for a panel with a `window` CustomEvent and `setActiveMain`. In a
`?view=` window the panel that listens is not mounted, so
`features/windows/intents.ts` (started in every window when the feature module
loads) bridges them:

1. In a pop-out or widget, a request event whose panel is not the one this
   window shows is posted as `{ type: "intent", event, detail }`, and the main
   window is focused (`windows_cmd` `focus` with label `main`; in a browser,
   `window.opener.focus()`, which browsers may ignore).
2. The `main` window leaves the welcome screen if it is on it, switches
   `activeMain` to the panel and raises the same CustomEvent locally. An
   `extra` workspace window ignores the request: it may be in another
   worktree.

`detail` crosses windows by structured clone, so it must be plain data.

## Dragging

A workspace window has no native title bar (`titleBarStyle: "Overlay"`), and
widgets have no decorations, so both are dragged through
`data-tauri-drag-region`. The value matters: a bare attribute only counts when
the click lands on that very element, `"deep"` counts for everything inside
it. The top bar and the widget header use `"deep"`. Buttons, links and inputs
inside a drag region still click; Tauri never starts a drag on them. The
`.single.widget` container keeps the bare attribute on purpose, so clicks
inside a widget's panel do not drag the window.

Dropping files is the page's business. Tauri's own drop handler is turned off
for every window and browser tab (`dragDropEnabled: false`,
`disable_drag_drop_handler()`): left on, it takes each dropped file and the
page never gets a `drop` event. A new kind of window must turn it off too.

A webview that is only hidden still takes the drags over its frame, so the
page under it never hears of them. Move it out of the window as well, as
browser tabs do (docs/features/browser.md). A fresh screenshot's thumbnail is
no special case: macOS hands over a file promise, WebKit has the file written
to a temporary folder, and the page gets an ordinary `File`.

## Native command

`invoke("windows_cmd", { action, args })` in
`apps/desktop/src-tauri/src/features/windows.rs`.

| action | args | returns |
|---|---|---|
| `open` | `{ feature, kind?: "panel"\|"widget", widget?: bool, new?: bool, title?, width?, height?, x?, y? }` | `WindowInfo` |
| `open_main` | none | `WindowInfo` of the new full workspace window |
| `list` | none | `WindowInfo[]` (full workspace windows first) |
| `focus` | `{ label }` | `null` |
| `close` | `{ label }` (panel or widget only) | `null` |
| `close_all` | `{ kind?: "panel"\|"widget" }` | `{ closed: number }` |

`WindowInfo` is `{ label, feature: string | null, kind: "main"|"panel"|"widget", title, focused }`.

- **Labels** carry the state: `main`, `main:2`, `main:3` for full workspace
  windows; `panel:<feature>`, `panel:<feature>:2`, `widget:<feature>`. Nothing
  else is tracked, so the list is always what is really open. A new window
  takes the first free number, so `main` is used again once the first window
  has been closed.
- **Full workspace windows** (`open_main`) are built from the `main` entry of
  `tauri.conf.json` under a new label, so they always match the first window
  (overlay title bar, hidden title, 1280×820, minimum 720×480). The new window
  is placed 28 logical pixels down and right of the focused window, or where
  the system chooses if that would leave the screen. `list` reports them with
  kind `main` and `feature: null`. `close` and `close_all` never touch them:
  they close themselves (`getCurrentWindow().close()`, the red button, or
  File → Close Window).
- **Reuse**: `open` focuses an existing window for the same feature and kind
  unless `new` is true.
- **Validation**: feature ids must match `[a-z0-9_-]{1,64}`; titles lose
  control characters and are cut to 80 characters; sizes are clamped to a
  minimum (360×240 panel, 180×96 widget).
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

## Application menu (macOS)

`windows.rs` also builds the menu bar (`with_app_menu`, called from `lib.rs`).

**The menu gets a Command key before the page does.** Every page in this app
is a child webview (Tauri's `unstable` feature), and wry makes a child webview
decline key equivalents. So a key that has a menu item never reaches the UI's
shortcut handler; a key that has none arrives there as an ordinary key press.

The menu is Tauri's default menu with two changes:

- **File → Close Window is Shift-Command-W**, not Command-W. The default menu
  claims Command-W: it would close the whole workspace window, and the UI
  (which closes the active tab with that key) would never see it.
- **File → New Window (Shift-Command-N)** does the same as `open_main`. On
  macOS this item is what answers the key, in every window and wherever the
  focus is. The `windows.new` command answers it on other platforms and in a
  browser, and is what the palette runs.

Keys the menu owns, which a command therefore cannot use on macOS: Command-Q,
H, Option-Command-H, M, Z, Shift-Command-Z, X, C, V, A, Control-Command-F,
Shift-Command-W and Shift-Command-N. To give a command one of them, add or
change the menu item instead.

Other platforms have no menu: there a menu would be a menu bar inside every
window.

**The page needs the keyboard.** A new window's keys go to the window, not its
page, until the user clicks in the page. `windows.rs` hands the keyboard to
the page of every window it opens (`focus_page`) and, from `setup`, to the
first window's (`focus_first_page`).

## Event

Tauri event (not a daemon event) `windows:changed`, no payload, emitted to all
windows when a window opened by this feature opens or is destroyed. Subscribe with
`onWindowsChanged`.

## Outside the desktop app

In a browser (`make dev-web`) `popOut` falls back to `window.open` on the same
URL (a small popup for widgets), and `newWorkspaceWindow` opens the app's bare
URL in a new tab. Windows cannot be listed, focused or closed
from the settings panel there, and nothing is always on top.

## Not done

- Transparent or vibrancy widget windows (need the macOS private API).
- Remembering panel-window placement, and restoring open windows on launch.
- Notifications are announced by every full workspace window (see
  `Background` above): the notifications feature needs a one-window rule.
- A pop-out always belongs to the first workspace window, also when it was
  opened from another one, and an `extra` window's worktree and tab are not
  remembered.
- Mobile: the command reports "not available on this platform".
