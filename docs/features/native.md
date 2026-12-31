# Native folders

Two things the UI asks the operating system for, rather than the daemon:

- **Choose a folder**: the system's folder dialog ("Open a repository", ⌘O).
- **Reveal in Finder**: show a worktree's folder in the file manager.

Native + UI only: no daemon or core slot. This page is for whoever builds a
button on top of them; the buttons themselves live in the shell.

## When it is available

Both act on the computer the window is on. They only make sense when the
daemon runs on that same computer, which the app can only be sure of when it
is talking to the daemon embedded in it.

| Where the UI runs | Daemon | Pick folder / reveal |
|---|---|---|
| Desktop app | its built-in daemon ("This Mac") | available |
| Desktop app | another machine (Settings → Machines) | not available |
| Browser tab (`make dev-web`) | any, loopback included | not available |
| Phone or tablet app | always another machine | not available |

Not available means: `canPickFolder()` and `canReveal()` return false, and
calling `pickFolder()` or `revealInFileManager()` anyway rejects with
`NativeUnavailableError` without showing or opening anything. Callers hide
the Reveal button and fall back to a typed path for opening a repository:
connected to another machine, a path on this disk would mean nothing to the
daemon, and its worktrees are not on this disk.

## UI API

`apps/desktop/src/lib/native.ts`:

| Export | Behaviour |
|---|---|
| `canPickFolder(): boolean` | Synchronous. True only in the desktop app on its embedded daemon, once the daemon target is known. Changes with the target (`onDaemonChange`). |
| `canReveal(): boolean` | Same condition. |
| `pickFolder(options?: { title?: string }): Promise<string \| null>` | Shows the folder dialog. The chosen absolute path, or `null` if cancelled. Rejects with `NativeUnavailableError` when unavailable, with an `Error` if the dialog failed. |
| `revealInFileManager(path: string): Promise<void>` | Shows that folder in the file manager. Rejects with `NativeUnavailableError` when unavailable, with an `Error` (message fit to show, e.g. `not a folder: /x/y`) when the path is refused or the file manager did not start. |
| `fileManagerName(): string` | `Finder`, `File Explorer` or `file manager`, for the button's label. |
| `NativeUnavailableError` | The class thrown where the two calls cannot work. |

    if (canPickFolder()) {
      const path = await pickFolder({ title: "Open a repository" });
      if (path) await openRepository(path);
    } else {
      showPathForm();
    }

Opening the repository is still the daemon's job (`POST /api/worktrees/repos`, see
[worktrees.md](worktrees.md)); `pickFolder` only produces the path.

## Native side

`apps/desktop/src-tauri/src/features/native.rs`, one command:
`invoke("native_cmd", { action, args })`.

| action | args | returns |
|---|---|---|
| `pick_folder` | `{ title? }` (at most 80 characters, no control characters) | absolute path, or `null` if cancelled |
| `reveal` | `{ path }` | `null` |

`reveal` refuses, before anything is started, a path that is not absolute,
does not exist, or is not a directory (a symbolic link counts as what it
points to). The directory is then handed, as a single argument and never
through a shell, to:

| OS | Program | Effect |
|---|---|---|
| macOS | `open -R <dir>` | Finder opens the parent folder with the folder selected |
| Windows | `explorer /select,<dir>` | the same, in File Explorer |
| Linux | `xdg-open <dir>` | the folder opens in the default file manager |

macOS uses `-R` (reveal) rather than a plain `open` on purpose: an
application bundle is a directory, and `open Some.app` would launch it.

The iPhone app has no such command: the UI only offers these on the computer the
daemon runs in.

## Permissions, and why

**No capability was added.** `capabilities/default.json` is unchanged.

- The folder dialog comes from Tauri's official `tauri-plugin-dialog`, but
  the plugin is used from Rust only. The UI is not granted `dialog:allow-open`
  or any other dialog permission, and the plugin's JavaScript package is not
  installed, so a page cannot ask for file dialogs, save dialogs or message
  boxes: only for "pick one folder", through `native_cmd`. The plugin is a
  desktop-only dependency.
- Reveal is a small custom command rather than `tauri-plugin-opener`. The
  opener plugin's permissions cover opening files and URLs with their default
  programs, scoped by path and URL patterns; the app needs none of that, and
  worktrees can be anywhere on disk, so no useful scope could be written. The
  custom command can do exactly one thing: show an existing directory in the
  file manager.
- `native_cmd` is an app command, so like `browser_cmd` and `windows_cmd` it
  can be called from the app's own pages in any window and never from a web
  page loaded in a Browser tab (remote origins have no capability).

The UI's embedded-daemon check is about usefulness, not security: the native
side does not know which daemon the UI is talking to, and a call that slipped
through would only show a local folder dialog or reveal a local folder.

## Known gaps

- The dialog has no starting folder; it opens wherever the system last left it.
- Linux has no portable "select this folder in its parent", so the folder is
  opened instead. Reveal there needs `xdg-open` on `PATH`.
- A failure inside the file manager after it started (for example the folder
  was deleted in between) is not reported back.
- Not covered by automated tests: the dialog itself and the file manager
  actually opening. Argument checking and command construction are.
