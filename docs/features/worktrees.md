# Worktrees

Register git repositories with the daemon, see every worktree of each, create
and remove worktrees, and pick the one you are working in.

## What the user sees

The **Worktrees** page of Settings (it was a sidebar section before the
workspace shell, see [../ui-shell.md](../ui-shell.md)) lists each registered repository with
its worktrees underneath.

- Type a path into the box at the bottom and press **Add** to register a
  repository. The path is absolute, or starts with `~/` for the home directory
  of the user the daemon runs as. Any directory inside the repository works,
  including one of its linked worktrees; the repository is registered once, as
  its main worktree.
- Click a worktree to make it the active one (shown in the top bar and used by
  the other panels). The active worktree is highlighted. If it stops being
  listed (removed from another window or with git in a terminal, its
  repository removed, or the app pointed at another daemon) nothing is active
  any more.
- **+** beside a repository opens a small form: a branch name, and optionally a
  path. An existing branch is checked out. A branch that only a remote has
  (exactly one remote) is checked out too, tracking it. Any other name creates
  a branch from the repository's current HEAD. With no path, the worktree is
  created next to the repository as `<repo>-<branch>`.
- The bin icon beside a linked worktree removes it after a confirmation, which
  says so if agents or terminals are still running in it. If git refuses
  (uncommitted changes, or the worktree is locked), its reason is shown and the
  button becomes **Force remove**. The main worktree cannot be removed.
- The sidebar does the everyday part without opening Settings: a workspace
  row's **Close** removes its worktree (confirm first; a second confirm before
  forcing when git refuses), and the palette's **New workspace** creates one
  from a branch name. The **+** beside "Workspaces" adds a workspace with no
  worktree yet: it gets one when it is given a name, or when the agent asked
  there creates one. See [../ui-shell.md](../ui-shell.md).
- The circular-arrow button beside **Add** reloads the list. It is rarely
  needed: see "Keeping the list current" below.
- **x** beside a repository removes it from the list. Nothing on disk changes.
- A dot marks a worktree with uncommitted changes. A numbered badge shows how
  many agents are running in it.

## Where things live

| Layer | Path |
|---|---|
| Wire types | `crates/protocol/src/worktrees.rs` |
| Logic | `crates/core/src/worktrees/` (`mod.rs`, `git.rs`, `porcelain.rs`) |
| HTTP | `crates/daemon/src/routes/worktrees.rs` |
| UI | `apps/desktop/src/features/worktrees/` (`api.ts` mirrors the wire types) |

Registered repositories are stored in `<data_dir>/worktrees/repos.json`.
Worktrees themselves are never stored: every listing asks git, so the daemon
cannot disagree with `git worktree list`.

## HTTP API

All under `/api/worktrees`, token required like the rest of `/api`.

| Method | Path | Request | Response |
|---|---|---|---|
| `GET` | `/repos` | | `Repo[]` |
| `POST` | `/repos` | `{ path }` | `Repo` (the existing one if already registered) |
| `DELETE` | `/repos/{id}` | | `204` |
| `GET` | `/` | optional `?repo=<id>` | `RepoWorktrees[]` |
| `POST` | `/` | `CreateWorktree` | `Worktree` |
| `DELETE` | `/` | `?repo=<id>&path=<abs path>[&force=true]` | `204` |

```ts
type Repo = { id: string; path: string; name: string };

type Worktree = {
  repo: string;          // Repo id
  path: string;          // absolute, on the daemon's machine
  branch: string | null; // short name; null when detached or bare
  head: string | null;   // full commit id; null for a bare repository
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;     // its directory is gone
  main: boolean;         // the main worktree; cannot be removed
  dirty: boolean;        // uncommitted or untracked changes
};

type RepoWorktrees = { repo: Repo; worktrees: Worktree[]; error: string | null };

type CreateWorktree = {
  repo: string;
  branch: string;
  new_branch?: boolean;  // true: must create. false: must exist. omitted: see below
  base?: string;         // start point of a new branch; default HEAD of the main worktree
  path?: string;         // absolute or ~/…; default <repo parent>/<repo name>-<branch>
};
```

With `new_branch` omitted, a local branch of that name is checked out. If there
is none, no `base` was given, and exactly one remote has the branch, a local
branch tracking it is created (`git worktree add --track -b <branch> <path>
<remote>/<branch>`). Otherwise the branch is created from `base` or HEAD.

Every path in a request may start with `~` or `~/`, meaning the home directory
of the user the daemon runs as. `~name/…` and relative paths are `400 invalid`.

Notes for callers:

- `GET /` never fails because one repository is broken. A repository that
  cannot be listed (deleted from disk, for instance) comes back with `error`
  set and no worktrees.
- `force=true` overrides both uncommitted changes and a lock.
- Errors use the usual `{ code, message }` body. Bad input and anything git
  refuses are `400 invalid`, with git's own explanation as the message (minus
  the `fatal:` prefix). An unknown repository id, or a path that is not one of
  the repository's worktrees, is `404 not_found`.

## Events

Published on topic `worktrees`, as listed in `docs/architecture.md`:

| kind | payload | when |
|---|---|---|
| `changed` | `{ repo }` (the repository's path) | a repository was added or removed, or a worktree was created or removed, through this API |

Changes made outside the daemon (an agent editing files, `git worktree add` in
a terminal) are not detected and publish nothing.

## Keeping the list current

Because the daemon does not watch git, the panel asks again whenever something
has probably changed: on a `worktrees` event, when an agent finishes (`agents`
/ `finished`), when a terminal's process exits (`terminal` / `exited`), when
the event stream reconnects (`connection` / `open`), when the window gets the
focus back or becomes visible, when the daemon comes online or is switched, and
when the refresh button is pressed. Triggers that arrive while a request is in
flight share one follow-up request.

The sidebar's Workspaces list is fed by the shell
(`app/workspace/sync.ts`), not by this page. Every list this page reads while
the daemon is online (the refresh button included) is handed to the sidebar
too, so the two never disagree after a refresh.

So the dirty dot and worktrees created with git directly appear without a
restart, but not at the instant they happen: an edit made in a terminal that
is still running shows up at the next of the moments above.

After every successful reload the active worktree is checked against the list
and cleared if it is not there (or its directory is gone). It is left alone
while the list has not loaded, when loading failed, while the app is still
connecting to its daemon, and when the repository it belonged to cannot be
read at the moment.

## What other features can use

- **The active worktree** is `useShell((s) => s.activeWorktree)`: an absolute
  path on the daemon's machine, or null. This feature sets it on click and
  after creating a worktree. When that worktree is no longer listed, however
  it went away, it hands over with `leaveWorktree(path)` (removing a
  repository: `leaveRepo`), from `app/workspace/store.ts`: the workspace used
  before it shows, else another open repository, and the welcome screen only
  when nothing is open (see "Open repositories" in
  [../ui-shell.md](../ui-shell.md)). In a pop-out the panel leaves that to the
  first window. It used to set the active worktree to null, which sent the
  whole window to the welcome screen with the repository's main worktree
  still there.
- **From Rust**, `core.worktrees` offers `repos()`, `add_repo(path)`,
  `remove_repo(id)`, `list(repo)`, `worktrees(repo)`, `create(request)`,
  `remove(request)`, `repo_root(path)` (the repository containing a path, or
  an `Invalid` error saying why it is not one) and `worktree_root(path)` (the
  path, if it is the root of a worktree of a registered repository; the gate
  for features that run git in a directory a client names).
- **Agent badges** come from `GET /api/agents/sessions`: sessions whose
  `status` is `running` are counted by their `worktree` path, and re-read on
  every `agents` event. If that endpoint is missing or fails, no badges are
  shown and nothing is reported.
- **The "still running" note** on removal counts those agents plus running
  terminals from `GET /api/terminal` whose `cwd` is the worktree or inside it,
  leaving out each agent's own terminal (`terminal_id`). It is a warning, not
  a guard: removal is not blocked, and open editor tabs are the editor's
  business.

## Safety

- Git is run with an argument array, never through a shell. Branch names and
  start points that begin with `-` are rejected, and branch names are checked
  with `git check-ref-format`, so input cannot be read as an option.
- Removal only accepts a path that git itself lists as a linked worktree of the
  given repository; it cannot be pointed at an arbitrary directory.
- Git runs with prompts disabled and a two-minute limit, so a hook waiting for
  input cannot hold a request open.

## Tests

- `crates/core/src/worktrees/`: parser cases in `porcelain.rs`; `tests.rs`
  drives the service against real repositories in temp directories (detached,
  locked, prunable, bare, dirty, forced removal, bad input, remote-only
  branches, `~` paths).
- `crates/daemon/tests/worktrees.rs`: the routes end to end.
- `apps/desktop/src/features/worktrees/Panel.test.tsx`: the panel against a
  fake daemon, including every reload trigger and when the active worktree is
  and is not cleared.

Requires git 2.36 or newer on the daemon's machine (for
`git worktree list --porcelain -z`).
