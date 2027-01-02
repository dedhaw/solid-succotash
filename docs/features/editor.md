# Editor (`fs` slot)

Browse the files of the active worktree and view and edit code. The files live
on the daemon's machine, so this works the same against the embedded daemon
and a remote one.

| Layer | Where |
|---|---|
| Wire types | `crates/protocol/src/fs.rs` |
| Logic | `crates/core/src/fs/` (`mod.rs`, `paths.rs`) |
| HTTP | `crates/daemon/src/routes/fs.rs`, mounted at `/api/fs` |
| UI | `packages/ui/src/features/editor/` |

## What the user gets

- **One tab per file.** A file opens in an editor tab of its own in a pane
  (from the Environment tray's Files tab, or any feature: see below). Opening
  a file that already has a tab goes to that tab. The tab is named after the
  file; a file outside the tab's own workspace (the one whose stage holds the
  tab, see docs/ui-shell.md) also shows the worktree's name (the last segment
  of its root), in the tab and in the header. The tab's `title` and `sub` are
  the file's name and its folder, for the sidebar; a name the user typed wins.
  Unsaved text and untitled buffers stay while another workspace is selected:
  their tabs are still open, only hidden.
- A header over the code: the folders and the file name, a status word
  (**Saved**, **Edited**, **Saving…**, **Not saved**, **Updated from disk**)
  and the language. In a single pane the Environment tray is beside the file,
  open on **Files**, and the header and text end where it begins. In split
  panes it is in the top bar's Environment button.
- A CodeMirror editor with syntax highlighting chosen by extension (JS/TS/
  JSX/TSX, JSON, CSS, HTML/XML/SVG/Vue, Markdown, Python, Rust; anything else
  is plain text), in Geist Mono with the prototype's colours.
- **Completions, errors, hover and go to definition** from the language's own
  server, where the machine has one and the user turned it on for the
  repository: see [lsp.md](lsp.md). The header names the server beside the
  language, and counts the errors it found.
- **Tab** takes the completion that is offered, as Enter does. With none on
  screen it indents.
- **Preview.** While a completion is offered, the rest of the selected one
  shows in faint text after the cursor: what Tab would write. It follows the
  selection in the list, and shows only when the completion continues the
  word being typed (`ghost.ts`).
- **Run**: a play button in the header of a file that can be run. It saves
  the file and types the command for it into a terminal of the worktree: see
  "Running a file" below.
- **Markdown** (`.md`, `.markdown`) opens rendered and is edited that way,
  with a formatting bar over it: see "Markdown" below.
- Lines that differ from the last commit carry a thin bar beside their number:
  green for added, amber for changed (from `/api/changes/diff`, refetched when
  the file is loaded, saved or picked up from disk; edits not saved yet are
  not marked).
- A dot on the tab marks unsaved changes. Cmd+S / Ctrl+S saves. On a
  narrow or touch screen, where there may be no such key, the header has a
  **Save** button while there is something to save. Closing a tab
  with unsaved changes asks first (**Discard** or Cancel), wherever the close
  came from.
- Unsaved text survives a reload of the window: it is kept in
  `localStorage["editor.drafts"]` (per daemon and file, up to 1 MB each) and
  comes back as an edit when the file is opened again. If the file changed on
  disk in between, the changed-on-disk banner shows straight away.
- If the file changed on disk since it was opened (an agent rewrote it), the
  save is refused and a banner offers **Reload from disk** or **Overwrite**.
  Saving again before answering only shakes the banner. With unsaved edits
  on screen the banner does not wait for a save: the file is compared with
  the one on disk when you come back to its tab or the window and every few
  seconds while it shows. Dismissed, it is not raised again for that change.
- An open file with no local edits is refreshed from disk when you come back
  to its tab or the window. The text is replaced in place (scroll position
  and undo history stay), the lines that changed flash, and the header says
  **Updated from disk** for a moment.
- When a tab's worktree is removed, or the app is pointed at another daemon,
  the tab is closed if it has no unsaved changes. If it has, it stays, says
  the file can no longer be saved, and offers **Copy text** or **Discard
  changes**; nothing more is sent to the daemon for it. If its workspace went
  with the worktree, the tab moves to the workspace that shows instead.
- Saving keeps the file's line endings: `\r\n`, `\n` or `\r`. In a file that
  mixes them, every line that was not edited keeps its own ending and new or
  changed lines get the file's most common one, so a one-line edit is a
  one-line diff.
- Binary files, files that are not UTF-8, and files over 5 MB are not opened;
  the tab says why.
- **An editor tab with no file** (the new-tab menu's "Editor", or the **New
  file** command) is an empty buffer called **Untitled** (see "The untitled
  tab" below). Pick a file in the Environment tray to open it in the tab's
  place, or type: the language is detected from the text, and
  saving (Mod+Shift+S, or Mod+S) asks for a path and makes the tab that
  file's tab.
- **Go to file** (Mod+P): the command palette lists the files of the selected
  worktree; type part of a name or path and press Enter to open the file. See
  "Go to file and go to line" below.
- **Go to line** (Control+G on every platform): `:42`, or `:42:7` for line
  and column, moves the cursor of the editor tab in front.
- **Find in the file** (Mod+F with the editor focused) is CodeMirror's own
  find bar, with replace, Enter / Shift+Enter for the next and previous match
  and Escape to close.
- Commands, against the focused editor tab: Run file, Save file (Mod+S), Save as…
  (Mod+Shift+S, on an untitled tab), Close file (Mod+W), Next / Previous open
  file (Mod+Shift+] / [), New file, and "Open file: <path>" for every open
  one.

A window of its own (`?view=editor`, "Open Editor in a new window") has no
Environment tray, so it still shows the older panel: a file tree for the
active worktree beside inner file tabs (`EditorPanel.tsx`, `FileTree.tsx`),
with its own "Show ignored files", refresh, and a tree/file switch on narrow
screens. The two share the store, the API client and `CodeEditor`.

The file tree shows the same icon for a file as the Environment tray does, by
its extension (`fileLook` in `features/environment/FilesTab.tsx`).

## Markdown

A `.md` or `.markdown` file is shown as what it means (headings, bold, lists,
boxes to tick, quotes, code, tables, links) and typed in as it is. `.mdx` and
untitled text stay in the code editor. All of it is in `markdown/`.

- **The document is the markdown text.** The view is the same `CodeEditor`
  with an `extension` (`preview.ts`) that hides marks and styles text. Nothing
  is parsed into another model and written back, so opening a file changes
  nothing and an edit changes only what was edited. Saving, conflicts, reload
  from disk, undo and Go to line are the code editor's own.
- **Marks.** Those at the start of a line (`#`, `-`, `>`) are never shown: the
  bar changes them, and Backspace where the text starts takes one off. Marks
  inside text (`**`, a link's address) show while the caret is in what they
  mark. Until the first click or key none do.
- **The bar** (`MarkdownBar.tsx`, commands in `commands.ts`): undo and redo,
  text style, bold (Mod+B), italic (Mod+I), strikethrough (Mod+Shift+X), code
  (Mod+E), link, bulleted and numbered lists, checklist, quote, code block,
  table, divider. Buttons show what is on at the caret. While the rendered
  text has the focus Mod+B is bold, not the sidebar.
- **Lists.** Enter goes on with the next item and leaves the list from an
  empty one; Tab and Shift+Tab nest and un-nest.
- **Tables** (`tableWidget.ts`, `tables.ts`) are typed in cell by cell; each
  key is written to that cell's place in the text. Tab goes to the next cell
  (past the last, a new row), Enter and the arrows to the row below or above.
  With the keyboard in a cell the bar adds and deletes rows and columns; the
  spacing of the rest stays as written, and so do cells a row has beyond the
  header's columns, which are not shown. A table inside a list or a quote is
  shown as text. Leaving a table does not change the file, except that Enter
  or Down adds the line below when there is none. The blank line Markdown needs
  after a table is written with the first letter typed there. CodeMirror gives
  the parse after a change 20 ms and ends it in the background; tables it has
  not got to again stay drawn meanwhile, so the cell being typed in keeps the
  keyboard (`keepUnparsed`; tests make a parse slow with `slowParsing`).
- **Links** open with Command/Control+click: a web address in a browser tab, a
  file in an editor tab, `#heading` by going there.
- **Rendered / Source** on the bar switches to the markdown itself, with line
  numbers and change bars. The last choice holds for the next file
  (`localStorage["editor.markdownMode"]`).
- **Not there yet:** pictures show as their description (the daemon has no
  route for a file's bytes), and the find bar does not mark matches in tables.

## Running a file

The play button in the header, and the **Run file** command (`run.ts`).

- **What runs** goes by the file's extension: `python3` for `.py`, `node` for
  `.js .mjs .cjs`, `npx tsx` for `.ts .mts .cts .tsx .jsx`, `sh` / `bash` /
  `zsh`, `ruby`, `go run`, `php`, `lua`, `perl`, `swift`, each with the whole
  path of the file. A file of any other kind has no button.
- **A Rust file** is run by its package: `cargo run` with the nearest
  `Cargo.toml` at or above the file (`--manifest-path` when that is not the
  worktree's own). A file under `src/bin`, `examples` or `tests` runs as that
  target (`--bin`, `--example`, `cargo test --test`). With no `Cargo.toml`
  above it, a message says so.
- **Unsaved text is saved first.** If the save is refused (the file changed on
  disk), nothing runs.
- **The command is typed into a shell**, in a terminal tab called Run: the
  user's own shell, so it finds what their shell finds, the line can be read
  and run again with the up arrow, and Ctrl+C stops it. The shell starts in
  the worktree's root.
- **One Run terminal per worktree** and window is used again for the next run,
  while its shell is there. When something still runs in it, a question asks
  before it is stopped (as Ctrl+C does) and the new command typed.
- A press is the user's own act on a command they can read. Nothing is read
  from the repository to decide what runs.

## The untitled tab

An editor tab whose `ref` names no file (`UntitledView.tsx`).

- **Files.** The tab has no file list of its own: the Environment tray turns
  to Files when the tab comes to the front. A file picked there takes the
  tab's place while the buffer is empty, and opens in a tab beside it once
  something was typed.
- **The buffer** starts empty and as plain text. The header says "Untitled"
  and the language. Its text is kept in `untitled.ts` by workspace tab id,
  and in `localStorage["editor.untitled"]` (texts up to 1 MB, the 20 newest),
  so it survives a reload of the window as a file's unsaved text does. A tab
  with text shows the unsaved dot, is not used up by `openFile`, and asks
  before it closes (**Discard** or Cancel).
- **Language detection** (`detect.ts`, `detectLanguage(text)`) runs 250 ms
  after typing pauses, on the first 20,000 characters, and answers with one
  of the keys of `language.ts` or null. JSON is told by parsing it (or by how
  an unfinished object begins); HTML, SVG, XML and Vue by how the text
  begins; Python, Rust, JavaScript, CSS and Markdown by a few line patterns
  each, scored, with a floor under which the text stays plain. A script with
  type annotations is TypeScript, one with tags in it JSX or TSX. It is a
  guess: the name given on save decides from then on. `CodeEditor` takes the
  answer as its `language` prop and swaps the highlighting in place.
- **Saving.** "Save as…" (Mod+Shift+S), "Save file" (Mod+S) and the header's
  **Save as…** button all turn the header into a path field, relative to the
  selected worktree. It starts as `untitled.<ext>` with the name selected;
  the extension is the detected language's (`txt` for plain text). Enter
  saves, Escape cancels. The save is `POST /api/fs/create` (which makes any
  missing folders) and then `PUT /api/fs/file` with the text, again if more
  was typed meanwhile; the tab's `ref` is then set to the file (`updateTab`),
  so it is the same tab, now a file's. If the path is already a file, a
  confirm asks **Replace** or Cancel first; if that file is open in another
  tab, that tab is shown and refreshed, and the untitled one closes. A refusal
  from the daemon is shown under the header and the text stays. New text is
  written with `\n` line endings.
- Without a selected worktree the buffer still takes text, but there is
  nowhere to save it: no tree, no Save as.

## The review tab

An editor tab whose `ref` is `review:<worktree path>` shows no file: it is the
review of that worktree's uncommitted changes, every changed file down one
page with its diff, like the "Files changed" page of a pull request. The
Environment tray's **Review changes** opens it (`openReview(worktree)` in
`open.ts`); a second press shows the tab that is already open, and each
worktree has its own. The tab is called "Changes", with the branch beside it.
It is closed like any tab and has nothing to save.

`ReviewView.tsx` draws it, `reviewData.ts` feeds it, `review.css` styles it.
What it shows and when it asks the daemon is in
[changes.md](changes.md), "The review tab". Three things in the editor know
about it: `EditorTabView` and `EditorTabLabel` hand a review `ref` to
`ReviewView` / `ReviewTabLabel`, and `isUntitled(tab)` (`open.ts`) is false
for it, so opening a file does not use the review tab up as an empty one, and
"Save" and "New file" do not take it for an untitled buffer.

```ts
import { openReview, parseReviewRef, reviewRef } from "../editor/open";
openReview(workspace.path);       // shows that worktree's review tab, else opens one
reviewRef(worktree);              // "review:/abs/path", to find the tab
parseReviewRef(tab.ref);          // the worktree's path | null
```

## Opening a file from another feature

In the workspace window, call `openFile` (it has no editor code behind it, so
it is cheap to import):

```ts
import { openFile, openFileAt } from "../editor/open";
openFile(worktreePath, "src/app.tsx");      // root + path inside it
openFileAt("/abs/path/file.rs");            // absolute path on the daemon's machine
```

That is `useWorkspace.getState().openTab("editor", { ref })` with the ref
`fileRef(root, path)` = `<root>\n<path>` (docs/ui-shell.md, "Editor tabs").

From anywhere, pop-out windows included, the window event still works:

```ts
window.dispatchEvent(new CustomEvent("workspace:open-file", { detail: { path: "/abs/path/file.rs" } }));
```

A path inside the active worktree opens relative to it. Any other path opens
relative to its own folder. Requests without an absolute string `path` are
ignored. (Following it with `useShell.getState().setActiveMain("editor")`, as
older callers do, is harmless.)

## Go to file and go to line

Both are modes of the command palette (`quickOpen.ts`, registered by
`Background.tsx`; the palette's side is in docs/features/commands.md).

- **`files`** is the mode for text with no prefix. `editor.goToFile` (Mod+P)
  opens the palette in it; it is on while a worktree is selected. The list
  comes from `GET /api/fs/files`, once per opening of the palette, and every
  keystroke is matched in memory.
  - Matching is the palette's own (`score`): the letters of the query in
    order anywhere in the path. A match in the file name counts twice as
    much as one in the whole path, so `store` finds `store.ts` before a file
    in a folder named `store`. A query with a `/` in it is matched on the
    path only. Ties go to the shorter path.
  - A row shows the file name and, quieter, its folder. At most 50 rows.
  - With nothing typed, the files open in editor tabs come first (the one in
    front on top), then the worktree's files in path order.
  - `name:42` or `name:42:7` opens the file and goes to that line (and
    column). Typing `>` first switches to commands, `:` to go to line.
- **`line`** has the prefix `:`. `editor.goToLine` (Control+G) opens the
  palette in it. The one row says where Enter will go; a line past the end
  goes to the last line. With no editor tab in front it says so and offers
  nothing.

`reveal.ts` is how the cursor is moved from outside: a `CodeEditor` given a
`docId` (the store's `tabId(root, path)`) attaches its view there, and
`revealLine(docId, { line, column? })` puts the cursor on that line, scrolled
to the middle. Asked for a file whose editor is not mounted yet (it was just
opened and is loading), it waits for it. Any feature may call it after
`openFile`.

## API

Every request names a `root` (absolute path of a worktree, or any folder) and
a `path` relative to it, `/`-separated. Errors are the usual
`{ "code", "message" }` body; messages are written to be shown to the user.

| Route | Request | Response |
|---|---|---|
| `GET /api/fs/tree` | query `root`, `path` (default: the root), `show_ignored` (default false) | `{ path, entries: [{ name, path, kind: "file"\|"dir", size, symlink }], truncated }` |
| `GET /api/fs/files` | query `root` | `{ files: ["src/main.rs", …], truncated }`: every file under the root |
| `GET /api/fs/file` | query `root`, `path` | `{ path, content, size, modified_ms }` |
| `GET /api/fs/image` | query `root`, `path` | the file's bytes, with its image type. Only for a path named like an image (`png jpg jpeg gif webp avif bmp ico svg`), up to 20 MB. Sent with `nosniff` and a sandboxing content policy, so an SVG opened as a page runs nothing. Used by the agent transcript |
| `PUT /api/fs/file` | body `{ root, path, content, expected_modified_ms? }` | `{ path, size, modified_ms }` |
| `DELETE /api/fs/file` | query `root`, `path` | `204` |
| `POST /api/fs/create` | body `{ root, path, kind: "file"\|"dir" }` | the new entry |
| `POST /api/fs/rename` | body `{ root, from, to }` | the moved entry |
| `POST /api/fs/add` | query `root`, `path` (the name included), `replace` (default false); the body is the file's raw bytes, up to 25 MB | `{ path, size, modified_ms }` |
| `POST /api/fs/drop?name=` | raw bytes of a dropped or pasted file | `{ path, name, size }`: where the daemon kept it |

Status codes:

- `400 invalid`: the path leaves the root, the root is not an absolute folder,
  the file is binary / not UTF-8 / larger than 5 MB, the target is a folder,
  the destination already exists, or a parameter is missing.
- `404 not_found`: the root or the path does not exist.
- `409 conflict` (write only): `expected_modified_ms` was sent and the file on
  disk has a different modification time, or is gone. Nothing was written.
  Send the write again without `expected_modified_ms` to overwrite.
- `409 exists` (add only): the name is taken and `replace` was not set. Nothing
  was written.
- `413 too_large` (add and drop only): the body is over 25 MB.

Details worth knowing:

- **Listing** returns one level, directories first, then by name ignoring
  case. A symlink is reported with the kind of what it points at and
  `symlink: true`. At most 5000 entries are returned (`truncated` says if
  there were more). Ignore rules come from `.gitignore` and
  `.git/info/exclude` inside the repository, as git applies them; the user's
  global gitignore is not consulted. Dotfiles are shown.
- **Files** (`/files`) walks the whole root and returns files only, as paths
  relative to it in path order, with the same ignore rules as the listing
  with ignored files hidden (`.git` is never included). At most 50,000 paths
  are returned; `truncated` says if there were more. Links are not followed:
  a link to a file is listed, a link to a folder is not walked.
- **Read** returns the whole file or refuses; it never returns part of a file,
  because saving a truncated file would destroy the rest.
- **Write** creates the file if it is missing (its folder must exist), writes
  a temporary file beside the target and renames it into place, and keeps the
  permissions of the file it replaces. Saving through a symlink that stays
  inside the root updates the file it points at.
- **Add** takes any bytes, text or not, an empty file included. The folder must
  exist. A folder with that name is never replaced (`400 invalid`), nor is
  anything in `.git`. With `replace` it follows the same rules as a write.
- **Delete** removes a folder with everything in it. Deleting a symlink removes
  the link, not its target. `.git` cannot be deleted or renamed, and neither
  can the root.

## Adding files

Drop files on a file tree (the Environment tray's Files tab, or the one in an
editor window of its own) to copy them into the worktree. `fileDrop.ts` does it for
both.

- A drop on a folder goes into it, a drop on a file goes beside it, and a drop
  anywhere else goes to the top folder. The folder is lit while the files are
  over it; for the top folder the whole tree is outlined.
- **Nothing is overwritten without asking.** Files whose names are free are
  added; for the others one question names them, and Cancel leaves them as
  they are. The daemon is what refuses, so a file that appeared a moment ago
  is safe as well.
- Files of any kind, up to 25 MB each. A dropped folder is not taken, and a
  message says so. One file that fails does not stop the others.

## Dropped and pasted files

A terminal and an agent take a file as a path, and the app may be on another
machine than the daemon, so the app sends the bytes and gets back a path on
the daemon's machine. Use `keepFiles(files)` from `src/lib/drops.ts`; it is
what the terminal and the agent's text bar call for a drop or a paste.

- The file is kept at `data_dir/drops/<random>/<name>`, under the name sent
  (only its last component, made safe), so it never overwrites another.
- At most 25 MB (`413 too_large`); an empty body is `400 invalid`.
- A kept file is removed a week later, the next time something is dropped. A
  picture sent to an agent has been copied by then (docs/features/agents.md,
  "Pictures").
- This does not add a file to a worktree; for that see "Adding files".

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
on either asks the daemon whether the root of each open file still exists (a
listing of the root; `404 not_found` with `<root> does not exist` means it is
gone). The same check runs when the active worktree changes, and a read or
save that fails that way has the same effect. A change of daemon URL
(`onDaemonChange`) orphans every open file.

## UI notes

- `tab.tsx` is the tab kind; `EditorTab.tsx` has its view (header, banner,
  code), its label and its close guard. `UntitledView.tsx` is the view of a
  tab with no file, `untitled.ts` its text and `detect.ts` the language guess.
  `Background.tsx` is mounted once per workspace window: the
  `workspace:open-file` listener, the commands, the root checks. `open.ts` is
  what other features import.
- `CodeEditor.tsx` is the only file that touches CodeMirror. It takes
  `path`, `initialValue` and `onChange`, plus optionally `value` + `revision`
  (replace the text in place), `language` (a key of `language.ts` or null,
  used instead of the path's and followed when it changes), `marks`,
  `visible`, `takeFocus`, `docId` (so `reveal.ts` can move its cursor) and
  `support` (an extension that can come and go: the language server's), and is
  replaced by a textarea in the view tests. Tab views stay mounted and are
  hidden with `visibility`, so the editor keeps its size; it measures again
  when its tab is shown and whenever its box changes (a `ResizeObserver`: a
  split being dragged, a pane gliding, the tray opening).
- `store.ts` (`useEditor`) holds the open documents (its `tabs`; the name is
  from the panel). Text is kept with `\n` line endings. For a file with mixed
  endings the document remembers the ending of each line as saved; on save
  the lines are matched against the saved ones (common start and end, then
  longest common subsequence for the edited region) to carry the endings
  over. A document with `gone` set is one that can no longer be saved. A
  document is dropped when its tab closes, except one with unsaved text whose
  tab went away without being closed (its repository was switched): that one
  is kept, and shows again when the file is reopened.
- `theme.ts` is the editor's look: sizes and colours from
  `design/prototype/css/editor.css`, on the tokens in `app/tokens.css`.
  Syntax colours reuse One Dark's mapping of syntax tags, with each of its
  colours swapped for the prototype's. The fold gutter is hidden (line
  numbers only).
- `marks.ts` turns a unified diff into the gutter's change bars.

## Not built yet

- Run has no list of other things to run (the scripts of a `package.json`, a
  command of one's own), no arguments, and no shortcut. It does not know a
  file with a `#!` line and no extension.
- No debugger.

- The review tab's diffs are plain coloured text: no syntax colours (a hunk is
  a fragment, and the highlighter wants a whole file), no side-by-side view,
  no word-level marks inside a changed line.

- "Save as…" is for an untitled tab only: a file that has a name cannot be
  saved under another. The older panel of an editor window of its own
  (`?view=editor`) has no untitled buffer; its tree has a "new file" field.
- The untitled tab's language cannot be chosen by hand, and the detector
  knows only the languages the editor highlights.
- Go to line does not reach an untitled tab.
- Rename and delete have API routes but no buttons.
- Change bars do not cover edits that are not saved yet.
- No search across files, no side-by-side diff for conflicts.
- Go to file lists only the selected worktree, shows no recently opened
  files, and does not say when the list was cut at 50,000 paths.
- Go to line does not reach the older panel of an editor window of its own
  (`?view=editor`).
- Closing a file with unsaved changes offers Discard or Cancel, not "Save and
  close" (the shared confirm dialog has two answers).
