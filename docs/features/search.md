# Search in files

Text search over the selected worktree's files: VS Code's Command+Shift+F,
done as a mode of the command palette (like VS Code's `%` quick text search).
Press `Mod+Shift+F`, or type `%` in the palette, then the text. Each row is a
line that matches, with `path:line` beside it; Enter opens the file in an
editor tab with the cursor on the match.

## Where things live

| Layer | Path |
|---|---|
| Wire types | `crates/protocol/src/search.rs` |
| Logic | `crates/core/src/search/` |
| HTTP | `crates/daemon/src/routes/search.rs` |
| UI | `apps/desktop/src/features/search/`: `api.ts` (client, mirrors the wire types), `mode.ts` (the palette mode), `Background.tsx` (registers the mode and the command) |

Nothing is stored and there is no index: every search reads the files.

## HTTP API

`GET /api/search`, token required like the rest of `/api`.

| Parameter | Meaning |
|---|---|
| `root` | Absolute path of the worktree on the daemon's machine. Required. |
| `q` | The text to look for. Empty or absent finds nothing. At most 1000 bytes. |
| `case` | `true` to match upper and lower case exactly. Default `false`. |
| `regex` | `true` to read `q` as a regular expression (Rust `regex` syntax, matched within one line). Default `false`: literal text. |

```ts
type Results = {
  matches: Match[];
  truncated: boolean; // stopped early: there may be more matches
};

type Match = {
  path: string;   // relative to the root, "/"-separated
  line: number;   // from 1
  column: number; // where the first match on the line starts, in characters, from 1
  text: string;   // the line without its indentation; a long line is cut
                  // around the match, with "…" at each end that was cut
};
```

One match per line, files in name order. Errors are the usual JSON
`{ code, message }`: `invalid` (400) for a root that is not an absolute path,
text that is too long, a flag that is not `true` or `false`, or a regular
expression that does not compile; `not_found` (404) for a root that does not
exist. The messages can be shown to the user as they are.

### What is searched

The same files the editor's tree shows (`fs::list`), and that the editor can
open:

- Files git ignores (`.gitignore` at any level, `.git/info/exclude`) and
  `.git` itself are skipped. The user's global gitignore is not applied. As
  with git, the rules only apply inside a repository.
- Dotfiles are searched (`.github`, `.env.example`).
- Binary files (a NUL byte in the first 8 KB), files that are not UTF-8 and
  files over the editor's 5 MB cap are skipped.
- Symbolic links are not followed, so nothing outside the root is read.

### Limits

A search cannot keep the daemon busy for long:

| Limit | Value | Constant in `core::search` |
|---|---|---|
| Matches returned | 200 | `MAX_MATCHES` |
| Time spent | 2 seconds | `TIME_BUDGET` |
| Length of a match's `text` | 200 characters | `MAX_TEXT_CHARS` |

Reaching the first or the second ends the search with what it has and
`truncated: true`. A search also stops at the next file when the request is
dropped (the client closed the connection). The files are read on a blocking
thread, not on the async workers.

## The palette mode

`searchMode` in `mode.ts` is the palette mode `search`, prefix `%`,
placeholder "Search in files" (see [commands.md](commands.md), "Palette
modes").

- Fewer than 2 characters, or no selected worktree, lists nothing and does not
  call the daemon.
- It waits 150 ms after a keystroke before asking, and a later keystroke
  aborts the wait or the request, so typing asks once.
- The search is for literal text, ignoring case. The route's `case` and
  `regex` flags are in the client (`searchFiles`) but the palette has no
  switches for them yet.
- A row's title is the matching line, its detail `path:line`. When the answer
  was truncated the rows are headed "First 200 matches".
- Enter opens the file with the editor's `openFile` (the tab that already has
  it, else a new one) and puts the cursor on the match with the editor's
  `revealLine` (see [editor.md](editor.md), "Go to file and go to line").

The command is `search.inFiles`, "Search in files", `Mod+Shift+F`, enabled
while a worktree is selected.

The feature has no panel. Its registry entry has `area: "background"`: only
its `Background` component is mounted.

## Known gaps

- No switches for case, regular expressions or whole words, and no include or
  exclude globs.
- No replace.
- One row per line: a second match on the same line is not listed separately.
- Results are not kept: closing the palette forgets them.
