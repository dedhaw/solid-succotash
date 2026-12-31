# Changes

What is uncommitted in a worktree: every file that differs from HEAD, with
lines added and removed, and the diff of any one of them. Or everything the
worktree's branch changed, committed or not. It is the data
behind the Environment tray's **Changes** tab ("4 files changed +86 −12", one
row per file, **Review changes**), the review tab that button opens, and the
change dots in the file tree.

This is an API with a TypeScript client. The tab itself is built on top of it.

## Where things live

| Layer | Path |
|---|---|
| Wire types | `crates/protocol/src/changes.rs` |
| Logic | `crates/core/src/changes/` (`mod.rs`, `parse.rs`); git is run by `crates/core/src/worktrees/git.rs` |
| HTTP | `crates/daemon/src/routes/changes.rs` |
| Client | `apps/desktop/src/features/environment/changes.ts` (mirrors the wire types) |

Nothing is stored. Every call asks git, so the answer cannot disagree with
`git status`.

## HTTP API

All under `/api/changes`, token required like the rest of `/api`.

| Method | Path | Response |
|---|---|---|
| `GET` | `/?worktree=<abs path>[&against=branch]` | `Changes` |
| `GET` | `/diff?worktree=<abs path>&path=<rel path>[&old_path=<rel path>][&base=<commit id>]` | `FileDiff` |

```ts
type ChangeStatus =
  | "added"       // new and staged
  | "modified"    // content or mode differs (a file that became a link too)
  | "deleted"
  | "renamed"     // moved, maybe edited; old_path says from where
  | "untracked"   // new and not staged; ignored files are never listed
  | "conflicted"; // left unmerged by a merge, rebase or cherry-pick

type FileChange = {
  path: string;            // relative to the worktree, "/"-separated
  old_path: string | null; // only for "renamed"
  status: ChangeStatus;
  added: number;           // lines; 0 when binary
  removed: number;
  binary: boolean;         // no line counts (see below)
};

type Changes = {
  worktree: string;        // as git reports the path
  files: FileChange[];     // sorted by path
  totals: { files: number; added: number; removed: number };
  truncated: boolean;      // more than 2000 files changed; only the first are listed
  base?: { name: string; commit: string }; // what a branch was compared with
};

type FileDiff = {
  path: string;
  diff: string;            // unified diff against HEAD or `base`; "" when nothing changed
  binary: boolean;         // git printed "Binary files … differ" instead of hunks
  truncated: boolean;      // cut at 1 MiB, at the end of a line
};
```

### What counts as a change

Everything between HEAD and the files on disk, taken as one comparison: a
staged edit and a later unstaged edit to the same file are one `modified` row
whose counts cover both. There is no staged/unstaged split, because the tab
has none.

- **Line counts** are git's (`git diff --numstat`), so they match what
  `git diff HEAD --stat` says. For an untracked file they are the number of
  lines in the file, which is what adding it would show.
- **`binary: true`** means there are no counts: git treats the file as binary,
  or it is untracked and either has a NUL byte in its first 8000 bytes (git's
  own test) or is larger than 4 MiB and was not read.
- **Renames** are only reported once the new path is staged (`git mv`, or
  `git add` of both sides). Before that git sees a `deleted` file and an
  `untracked` one, and so does this API.
- **Conflicts**: a file with unresolved conflicts is `conflicted`, listed
  once; its counts are those of the file with conflict markers against HEAD.
- **A repository with no commit yet** is compared with an empty tree: staged
  files are `added`, the rest `untracked`.
- **Ignored files** never appear, and have an empty diff.
- **An untracked nested repository** is one row whose path ends in `/`, with
  no counts and an empty diff.
- **An untracked symlink** counts as one line (its target) and its diff
  describes the link. It is never followed.

### A whole branch

With `against=branch` the files are compared with the commit where the branch
left the repository's default branch (`git merge-base`), so committed work is
listed too, and what the default branch got since is not. `base` says which
commit, and on which branch it was found; pass `base.commit` to `/diff` to see
a file's changes since then.

- The default branch is the one `origin/HEAD` names, else `main`, else `master`.
- The local default branch and origin's can each be behind the other: the later
  of the two meeting points is used. No fetch is made.
- The default branch itself is compared with origin's (`origin/main`): what was
  not pushed.
- With no such branch, or no commit in common, there is no `base` and the
  answer is what is uncommitted.
- A branch made from another feature branch shows that branch's work too, until
  it is merged.

### The diff

`diff` is what `git diff HEAD -- <path>` prints, with settings that would
change the text switched off: no colour, `a/` and `b/` prefixes, no external
diff or textconv program. For an untracked file it is the diff that adding the
file would make (`--- /dev/null`). Pass `old_path` for a renamed file to get a
rename with its edits; without it the file is shown as wholly new.

A diff longer than 1 MiB is cut at the end of a line and `truncated` is set;
git is stopped at that point rather than left to produce the rest.

### Errors

The usual `{ code, message }` body.

| Status | When |
|---|---|
| `404 not_found` | `worktree` is not the root of a worktree of a registered repository (see Safety) |
| `400 invalid` | a parameter is missing, `base` is not a full commit id, `worktree` is not absolute (`~/` is accepted), `path` is empty, absolute or contains `..`, or git refused |

A `path` that names nothing changed is not an error: the diff is empty.

## Events: there are none, so the UI refetches

The daemon has no cheap signal that a worktree's files changed. Edits are made
by agents, terminals and editors directly on disk; the daemon does not watch
the disk (the file tree does not either), and a watcher was deliberately not
added for this. So **this feature publishes no event** and the UI asks again
at the moments something has probably changed, the same ones the worktrees
panel uses for its dirty dot (`docs/features/worktrees.md`, "Keeping the list
current"):

- `agents` / `finished` and `terminal` / `exited` for something in that worktree
- `worktrees` / `changed`
- `connection` / `open` (the event stream reconnected)
- the window regaining focus or becoming visible, and the Changes tab being opened
- after the editor saves, creates, renames or deletes a file in that worktree
- while the Changes tab is visible and an agent is running in the worktree, a
  timer (a few seconds) — the only case where changes arrive with no event

One call costs five short git commands plus reading the untracked files, so
polling one visible tab is reasonable; polling every worktree in the
background is not needed
(the sidebar's dirty dot already comes from `GET /api/worktrees`).

## TypeScript client

`apps/desktop/src/features/environment/changes.ts`:

| Export | |
|---|---|
| `listChanges(worktree, signal?, against?)` | `Promise<Changes>`; `against` is `"head"` (default) or `"branch"` |
| `fileDiff(worktree, file, signal?, base?)` | `Promise<FileDiff>`; `file` is a `FileChange` or `{ path, old_path? }` |
| `splitPath(path)` | `{ name, dir }` for a row: `page.tsx` and `app/checkout` |
| `changeMarks(files)` | `Map<path, ChangeStatus>` for the file tree's dots: every changed file, and every folder containing one (as `"modified"`); keys match `/api/fs/tree` paths |
| types | `ChangeStatus`, `FileChange`, `Totals`, `Changes`, `FileDiff` |

Failures reject with `DaemonError` (`status`, `code`, `message`) like every
other call through `lib/daemon.ts`.

From Rust: `core.changes.list(worktree, against)` and
`core.changes.diff(worktree, path, old_path, base)`.

## Safety

- **Which directories.** Git is only run in the root of a worktree that git
  itself lists for a repository the user registered
  (`worktrees::Service::worktree_root`). A folder inside a worktree, an
  unregistered repository and any other directory are all `404`. This is
  stricter than file access (`/api/fs`), which accepts any folder: running git
  in a directory executes that repository's configuration, so it is limited to
  repositories the user chose.
- **Which files.** `path` and `old_path` go through the same parser as file
  access (`crates/core/src/fs/paths.rs`): `..`, absolute paths and NUL bytes
  are refused, not normalised. They are passed to git after `--` with
  `--literal-pathspecs`, so they can be neither options nor patterns.
- **Untracked files** are only read after git lists them as untracked (so
  never an ignored file), never through a symlink, and for a diff only if the
  file's folder still resolves inside the worktree.
- Git runs with an argument array (no shell), prompts disabled,
  `--no-optional-locks` (it never takes the index lock, so it cannot collide
  with an agent committing), `--no-ext-diff` and `--no-textconv` (a
  repository's attributes cannot make the daemon run a program), and the
  two-minute limit all git calls have.
- Answers are bounded: 2000 files, 1 MiB of diff, 4 MiB per untracked file read.

## Tests

- `crates/core/src/changes/parse.rs`: the `-z` parsers.
- `crates/core/src/changes/tests.rs`: the service against real repositories in
  temp directories (staged + unstaged + untracked together, renames, binary
  files, conflicts, no commits yet, linked worktrees, unregistered
  directories, hostile paths, symlinks, the size caps, git settings that must
  not leak into the diff).
- `crates/daemon/tests/changes.rs`: the routes end to end, including the exact
  JSON the client mirrors.
- `apps/desktop/src/features/environment/changes.test.ts`: the client.
- `apps/desktop/src/features/environment/environment.test.tsx`: the Changes
  tab. `apps/desktop/src/features/editor/ReviewView.test.tsx`: the review tab.

## The Changes tab

`apps/desktop/src/features/environment/ChangesTab.tsx`, fed by
`features/environment/data.ts` (`useEnvFeed`, mounted by the tray; the answer
is kept per worktree in the `useEnv` store, which the Files tab's change dots
read too).

- "N files changed +A −R", then one row per file: name, folder, `+`/`−`
  counts (`binary` instead for a file without counts; a deleted file's name is
  struck through).
- A click on a row folds its diff open under it (`fileDiff`, asked for when
  the row opens and again when its counts change): the hunks without git's
  header, added and removed lines coloured, the first 60 lines.
  **Review changes** opens the review tab (below) for the worktree; the rows
  stay as they are. With nothing uncommitted it is **Review branch**, which
  opens the tab on the whole branch (not in the repository's own checkout).
- Refetching, while the tray is on screen: when it appears or the workspace
  changes; 400 ms after `connection`/`open`, `worktrees`/`changed`,
  `terminal`/`exited`, an `agents` event or an `agent_chat`/`session` event
  for that worktree; when the window regains focus or becomes visible; and on
  a timer, every 4 s while an agent is working or waiting in the worktree and
  every 20 s otherwise (which is what catches an editor's save). Nothing is
  asked while the tray is hidden.

## The review tab

`apps/desktop/src/features/editor/ReviewView.tsx` (data: `reviewData.ts`,
styles: `review.css`). **Review changes** calls `openReview(worktree)`
(`features/editor/open.ts`), which shows the editor tab whose `ref` is
`review:<worktree path>`, or opens it: one per worktree, remembered with the
layout like any tab. It is the "Files changed" page of a pull request, for
what is uncommitted or for the whole branch:

- **Uncommitted | Branch** in the header chooses what the files are compared
  with (`useReviewAgainst` in `open.ts`, by worktree, until the window closes).
  Each has its own list (`useEnv().changes`, `useBranchChanges().changes`), and
  the header names the base ("feat/login since main"). An empty list of
  uncommitted changes offers the branch.
- **Header**: "N files changed +A −R", the branch (the folder's name for a
  worktree the window does not list), **Wrap long lines** (on until it is
  turned off; kept in localStorage as `workspace.review.wrap`), **Collapse
  all** / **Expand all** and **Refresh**. A count of nothing ("+0") is left out,
  here and below. "N+" and a line under the header when the list is `truncated`.
- **Changed files** (a `nav` on the left; in a tab narrower than 620px a menu,
  opened from a button in the header and closed by a choice, Escape or a press
  on the page): one button per file with a status letter (`A M D R U !`, the
  word for screen readers), name, folder and counts. A click scrolls to the
  file's section and moves focus to its heading. The file at the top of the
  page is marked (`aria-current`) and its row kept in view
  (`useCurrentFile`, `reviewNav.ts`); after a jump that is the file jumped to,
  until the person scrolls, because the last files cannot reach the top.
- **One section per file**, in the list's order: a heading that is a button
  (`aria-expanded`) and folds the section, the path (`old → new` for a
  rename; one too long for its room loses folders, never the name), the status
  in words (only a screen reader hears "Modified"), the counts (or `binary`), and **Open file**,
  which opens the file in an editor tab (`openFile`); a deleted file and a
  nested repository have none. The heading stays at the top of the page while
  its diff scrolls, and folding the file from there keeps it there.
- **The diff** (`DiffTable.tsx`) is a table: old line number, new line number, the sign
  (`+`, `-`, or `\` for git's "No newline at end of file") and the text, in a
  monospace font. In place of git's `@@` line, a band says how many unchanged
  lines are left out before a hunk and what the hunk is in; a hunk that leaves
  nothing out has none. Added and removed lines stand on a tint of `--ok` or
  `--danger`, stronger under the numbers, and the sign is always there, so
  colour is not the only mark. The code has the editor's syntax
  colours, and the words that changed in an edited line are marked
  (`diffColour.ts`): both come from the diff alone, a hunk at a time, so a hunk
  that starts inside a comment or a string can be coloured wrongly. Lines over
  2000 characters stay plain. Long lines wrap; with wrapping off they scroll
  sideways and the numbers and signs stay put. Numbers and signs are not selected
  when text is copied. `parseDiff` in `features/environment/diff.ts` reads the
  diff for both the tab and the tray's preview (`diffLines`).
- **Comments** (`notes.ts`, `NoteBox.tsx`): a press on a line's numbers or sign
  opens a text box under it; a drag takes several lines, of one hunk. By
  keyboard, with the diff focused: arrow keys choose a line, Shift takes
  several, Enter writes. ⌘/Ctrl+Enter saves, Escape drops the change. A bar
  under the page counts the comments and names the agent tab that gets them:
  one that works in the worktree and has a text bar (the one in front first), or
  a new one, with a harness that can chat. An agent that runs in a terminal has
  no text bar and is not offered (`hasTextBar`). **Add to message** puts them all in that tab's text bar
  (`drafts.ts`), after what is there, as one message with each comment's file,
  lines and up to 12 quoted lines of the diff, and shows the tab. Nothing is sent: the person
  does that. The comments then leave the review, and only then: with no such
  agent, or while a queued message is being changed in the text bar, they stay
  and the bar says why.
  - A comment keeps the lines it was written on. While the diff still has the
    last of them, at the same number and with the same text, it is under it;
    otherwise it is over the file's diff, or at the top of the page when the
    file is no longer listed. A folded file's comments are folded with it, and
    still counted.
  - Comments are kept by worktree until the window closes or reloads, also
    while the tab is closed. Text not saved yet is handed over too.
- **Instead of a diff**: "Binary file…" for a file with `binary` set and "A
  folder with a repository of its own…" for a path ending in `/` (neither is
  asked for); "Empty file.", "Moved without changes." or "No text changes." for an empty
  diff, or what became of the file's mode ("Made executable."), which is also
  said over a diff; "This
  file was deleted." and **Load diff** for a deleted file; "Large diff: N
  lines changed." and **Load diff** when more than 1000 lines changed
  (`LARGE_CHANGE`). A diff longer than 2000 rows (`ROW_LIMIT`) shows those and
  **Show N more lines**. A diff the daemon cut says "Truncated: …".
- **Asking for diffs**: per file (`fileDiff`), at most four at a time
  (`MAX_FLIGHTS`), in the list's order, and only for a section that is
  unfolded and within 600px of the visible page (`IntersectionObserver`;
  where there is none, every unfolded section). A diff is asked for again
  when its file's status or counts change, and all of them on **Refresh**;
  the diff shown before stays until the new one arrives. An edit that leaves
  a file's counts as they were is therefore only picked up by **Refresh**. A
  failed diff says why in its section, with **Try again**; the others are not
  affected.
- **Staying current**: the list is the `useEnv` store's (`changes` by
  worktree), so the tray and the tab agree. While the tab is the visible one
  it asks for the list itself, at the moments the tray does (the list above:
  on showing, 400 ms after the events, on focus, and every 4 s / 20 s),
  because the tray only asks for the selected worktree while it is on screen.
  Sections are keyed by path and what is folded, loaded or expanded is kept by
  path, so a refresh changes only the sections whose file changed and the page
  stays where it was. A hidden review tab asks for nothing.
- If the list cannot be read (the worktree is gone, the daemon is away) the
  page says so with **Try again**; once a list is shown, a failed refresh
  keeps it and the header says "Could not refresh".

## Not built yet

- The review tab has no side-by-side view, no way to see the lines a diff
  leaves out, and no way to stage or discard a change. Its comments are lost
  when the window reloads.
- No staged/unstaged split, and no way to choose the commit or branch to
  compare with.
- No whole-worktree diff in one call: **Review changes** asks per file.
- No event; see above.
