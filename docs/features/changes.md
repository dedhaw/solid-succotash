# Changes

What is uncommitted in a worktree: every file that differs from HEAD, with
lines added and removed, and the diff of any one of them. It is the data
behind the Environment tray's **Changes** tab ("4 files changed +86 −12", one
row per file, **Review changes**) and the change dots in the file tree.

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
| `GET` | `/?worktree=<abs path>` | `Changes` |
| `GET` | `/diff?worktree=<abs path>&path=<rel path>[&old_path=<rel path>]` | `FileDiff` |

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
};

type FileDiff = {
  path: string;
  diff: string;            // unified diff against HEAD; "" when nothing changed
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
| `400 invalid` | a parameter is missing, `worktree` is not absolute (`~/` is accepted), `path` is empty, absolute or contains `..`, or git refused |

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
| `listChanges(worktree, signal?)` | `Promise<Changes>` |
| `fileDiff(worktree, file, signal?)` | `Promise<FileDiff>`; `file` is a `FileChange` or `{ path, old_path? }` |
| `splitPath(path)` | `{ name, dir }` for a row: `page.tsx` and `app/checkout` |
| `changeMarks(files)` | `Map<path, ChangeStatus>` for the file tree's dots: every changed file, and every folder containing one (as `"modified"`); keys match `/api/fs/tree` paths |
| types | `ChangeStatus`, `FileChange`, `Totals`, `Changes`, `FileDiff` |

Failures reject with `DaemonError` (`status`, `code`, `message`) like every
other call through `lib/daemon.ts`.

From Rust: `core.changes.list(worktree)` and
`core.changes.diff(worktree, path, old_path)`.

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
  **Review changes** opens every row's diff, and closes them when all are open.
- Refetching, while the tray is on screen: when it appears or the workspace
  changes; 400 ms after `connection`/`open`, `worktrees`/`changed`,
  `terminal`/`exited`, an `agents` event or an `agent_chat`/`session` event
  for that worktree; when the window regains focus or becomes visible; and on
  a timer, every 4 s while an agent is working or waiting in the worktree and
  every 20 s otherwise (which is what catches an editor's save). Nothing is
  asked while the tray is hidden.

## Not built yet

- A full-size review view: the diff is only shown in the tray.

- No staged/unstaged split, and no comparison with anything but HEAD (a
  branch's changes against `main`, say).
- No whole-worktree diff in one call: **Review changes** asks per file.
- No event; see above.
