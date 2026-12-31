# Editor (`fs` slot)

Browse the files of the active worktree and view and edit code. The files live
on the daemon's machine, so this works the same against the embedded daemon
and a remote one.

| Layer | Where |
|---|---|
| Wire types | `crates/protocol/src/fs.rs` |
| Logic | `crates/core/src/fs/` (`mod.rs`, `paths.rs`) |
| HTTP | `crates/daemon/src/routes/fs.rs`, mounted at `/api/fs` |
| UI | `apps/desktop/src/features/editor/` |

## What the user gets

- A file tree for the active worktree, named in the "Files" header (a
  popped-out Editor window has no sidebar to say which one it is). Folders
  load when opened. Files hidden
  by `.gitignore` are left out unless "Show ignored files" is on; `.git` is
  never shown.
- Files open in tabs in a CodeMirror editor, with syntax highlighting chosen by
  extension (JS/TS/JSX/TSX, JSON, CSS, HTML/XML/SVG/Vue, Markdown, Python,
  Rust; anything else is plain text).
- Tabs stay open when the active worktree changes. A tab whose file is not in
  the active worktree also shows the name of the worktree (the last segment of
  its root), so `a.txt` from two worktrees are two different-looking tabs.
- A dot on the tab marks unsaved changes. Cmd+S / Ctrl+S saves. Closing a tab
  with unsaved changes asks first.
- If the file changed on disk since it was opened (an agent rewrote it), the
  save is refused and the editor offers **Reload from disk** or **Overwrite**.
- An open file with no local edits is refreshed from disk when you come back
  to the Editor tab, the window, or that file's tab. The tree refreshes at the
  same moments, and with the refresh button.
- When a tab's worktree is removed, or the app is pointed at another daemon,
  the tab is closed if it has no unsaved changes. If it has, it stays, says
  the file can no longer be saved, and offers **Copy text** or **Discard
  changes**; nothing more is sent to the daemon for it.
- Saving keeps the file's line endings: `\r\n`, `\n` or `\r`. In a file that
  mixes them, every line that was not edited keeps its own ending and new or
  changed lines get the file's most common one, so a one-line edit is a
  one-line diff.
- On a narrow screen (under 700px, as in `app/mobile.css`) the tree and the
  open files are shown one at a time: the tree first, the file once one is
  opened, with a back button to the tree.
- Binary files, files that are not UTF-8, and files over 5 MB are not opened;
  the tab says why.
- "New file" creates an empty file (and any missing folders) and opens it.

## Opening a file from another feature

Dispatch a window event with an absolute path on the daemon's machine, then
show the editor:

```ts
window.dispatchEvent(new CustomEvent("workspace:open-file", { detail: { path: "/abs/path/file.rs" } }));
useShell.getState().setActiveMain("editor");
```

A path inside the active worktree opens relative to it. Any other path opens
relative to its own folder. Requests without an absolute string `path` are
ignored.

## API

Every request names a `root` (absolute path of a worktree, or any folder) and
a `path` relative to it, `/`-separated. Errors are the usual
`{ "code", "message" }` body; messages are written to be shown to the user.

| Route | Request | Response |
|---|---|---|
| `GET /api/fs/tree` | query `root`, `path` (default: the root), `show_ignored` (default false) | `{ path, entries: [{ name, path, kind: "file"\|"dir", size, symlink }], truncated }` |
| `GET /api/fs/file` | query `root`, `path` | `{ path, content, size, modified_ms }` |
| `PUT /api/fs/file` | body `{ root, path, content, expected_modified_ms? }` | `{ path, size, modified_ms }` |
| `DELETE /api/fs/file` | query `root`, `path` | `204` |
| `POST /api/fs/create` | body `{ root, path, kind: "file"\|"dir" }` | the new entry |
| `POST /api/fs/rename` | body `{ root, from, to }` | the moved entry |

Status codes:

- `400 invalid`: the path leaves the root, the root is not an absolute folder,
  the file is binary / not UTF-8 / larger than 5 MB, the target is a folder,
  the destination already exists, or a parameter is missing.
- `404 not_found`: the root or the path does not exist.
- `409 conflict` (write only): `expected_modified_ms` was sent and the file on
  disk has a different modification time, or is gone. Nothing was written.
  Send the write again without `expected_modified_ms` to overwrite.

Details worth knowing:

- **Listing** returns one level, directories first, then by name ignoring
  case. A symlink is reported with the kind of what it points at and
  `symlink: true`. At most 5000 entries are returned (`truncated` says if
  there were more). Ignore rules come from `.gitignore` and
  `.git/info/exclude` inside the repository, as git applies them; the user's
  global gitignore is not consulted. Dotfiles are shown.
- **Read** returns the whole file or refuses; it never returns part of a file,
  because saving a truncated file would destroy the rest.
- **Write** creates the file if it is missing (its folder must exist), writes
  a temporary file beside the target and renames it into place, and keeps the
  permissions of the file it replaces. Saving through a symlink that stays
  inside the root updates the file it points at.
- **Delete** removes a folder with everything in it. Deleting a symlink removes
  the link, not its target. `.git` cannot be deleted or renamed, and neither
  can the root.

## Staying inside the root

`crates/core/src/fs/paths.rs` is the only place that turns client input into a
path on disk:

1. The root must be absolute and an existing directory; it is canonicalised.
2. The relative path is parsed into components. `..`, absolute paths and NUL
   bytes are refused outright, not normalised.
3. The result is canonicalised, which resolves every symlink, and must still
   start with the canonical root. For a path that does not exist yet (a new
   file), each component that does exist is resolved and checked, and only
   plain names are appended after that. A dangling symlink is refused, since
   writing through it could create a file outside the root.

The root itself is not restricted to known worktrees: a client with the token
can name any folder. That is deliberate (the same client can already open a
terminal), and it is what lets `workspace:open-file` open a file outside the
active worktree.

## Events

The feature publishes nothing. It listens to `worktrees` (`changed`) and to
`connection` (`open`, sent by `lib/events.ts` when the stream reconnects), and
on either asks the daemon whether the root of each open tab still exists (a
listing of the root; `404 not_found` with `<root> does not exist` means it is
gone). The same check runs when the active worktree changes, and a read or
save that fails that way has the same effect. A change of daemon URL
(`onDaemonChange`) orphans every open tab.

## UI notes

- `CodeEditor.tsx` is the only file that touches CodeMirror. It takes
  `path`, `initialValue` and `onChange`, and is replaced by a textarea in the
  panel tests.
- `store.ts` (`useEditor`) holds the open tabs. Text is kept with `\n` line
  endings. For a file with mixed endings the tab remembers the ending of each
  line as saved; on save the lines are matched against the saved ones (common
  start and end, then longest common subsequence for the edited region) to
  carry the endings over. A tab with `gone` set is one that can no longer be
  saved.
- `theme.ts` builds the editor theme from the CSS variables in
  `app/tokens.css`. Syntax colours reuse One Dark's mapping of syntax tags,
  with each of its colours swapped for a token.
- Every open tab keeps its own mounted editor (hidden with `hidden`), so
  cursor, scroll position and undo history survive switching tabs and panels.

## Not built yet

- Rename and delete have API routes but no buttons in the tree.
- The tree does not watch the disk; it refreshes when you return to it.
- No search across files, no diff view for conflicts.
