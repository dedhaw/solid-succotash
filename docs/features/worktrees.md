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
  row's **Close** removes its worktree (confirm first, which says so if agents
  or terminals are still running in it; a second confirm before forcing when
  git refuses), and the palette's **New workspace** creates one
  from a branch name. The **+** beside "Workspaces" adds a workspace with no
  worktree yet: it gets one when it is given a name, or when the agent asked
  there creates one. See [../ui-shell.md](../ui-shell.md).
- The circular-arrow button beside **Add** reloads the list. It is rarely
  needed: see "Keeping the list current" below.
- **x** beside a repository removes it from the list. Nothing on disk changes.
- A dot marks a worktree with uncommitted changes. A numbered badge shows how
  many agents are running in it.
- **Worktrees made outside the app** (`git worktree add` in a terminal, another
  tool) are not workspaces: the sidebar does not list them. This page lists
  every worktree and marks those ones "not in workspaces"; such a row cannot
  be opened from here until it is shown. Each row but the main worktree's has
  an eye button: **Show in workspaces** on a hidden one, **Hide from
  workspaces** on the others (nothing on disk changes; hiding the workspace on
  screen shows the one used before it). The main worktree, worktrees made in
  the app and those an agent of the app made are workspaces from the start.
  The daemon says which is which (`shown` on each worktree, see "Which
  worktrees are workspaces" below); with a daemon that does not, every
  worktree is a workspace and there is no button.
  `isHidden(worktree)`, `showWorktree(path)` and `hideWorktree(path)` are in
  `api.ts`.

## Which worktrees are workspaces

Every worktree has a `shown` flag. A worktree is shown when it is

- the repository's main worktree (always),
- made through the app (`POST /api/worktrees`),
- made by an agent started in the app (the agents feature says so with
  `agents`/`worktree_spawned`, see [agents.md](agents.md)), or
- one the user chose to show (`POST /api/worktrees/show`).

Everything else git lists is `shown: false`: a worktree made by hand in a
terminal, by an agent typed into a plain terminal, by another tool, or by an
agent harness for its own sub-agents (`.claude/worktrees/agent-…`). Such a
worktree is not a workspace. It is still in `GET /api/worktrees` (so the
Worktrees page can list it, show it or remove it) and still announced with
`created` and `removed`.

The record is `<data_dir>/worktrees/shown.json`: the path, the repository and
what identified the worktree when it was shown. It is about the worktree, not
the path: when a shown worktree is removed and something else makes another at
the same path, the new one is not shown. Removing a worktree drops its entry,
and the first look at a repository drops the entries of worktrees that went
away while the daemon was not running. Removing a repository from the list
keeps its entries, so adding it again shows the same workspaces.

With no `shown.json` (a daemon from before this flag), only main worktrees
are shown. Linked worktrees that were workspaces before can be shown again
from the Worktrees page.

## Where things live

| Layer | Path |
|---|---|
| Wire types | `crates/protocol/src/worktrees.rs` |
| Logic | `crates/core/src/worktrees/` (`mod.rs`, `git.rs`, `porcelain.rs`, `watch.rs`, `shown.rs`) |
| HTTP | `crates/daemon/src/routes/worktrees.rs` |
| UI | `apps/desktop/src/features/worktrees/` (`api.ts` mirrors the wire types) |

Registered repositories are stored in `<data_dir>/worktrees/repos.json`.
Worktrees themselves are never stored: every listing asks git, so the daemon
cannot disagree with `git worktree list`. (Which of them are workspaces is
stored: `shown.json`, above.)

One repository is one entry. `Repo.path` is the path of its main worktree as
git spells it now, with symlinks resolved. When the directory comes to answer
to another path (a parent folder was moved and a symlink left in its place,
or only the case of a name changed), the entry follows at the next listing or
look, keeping its id, and publishes `changed` for the old and the new path.
Two entries that turn out to be the same repository become one (the first).

A submodule, and a repository made with `git init --separate-git-dir`, is
registered as its checkout, although git names its main worktree after the
git folder (`<outer>/.git/modules/<name>`). One case is left: registering a
`--separate-git-dir` repository by pointing at one of its linked worktrees
cannot find the checkout; point at the checkout itself.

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
| `POST` | `/show` | `{ path }` | `Worktree`, with `shown: true` |
| `POST` | `/hide` | `{ path }` | `Worktree`, with `shown: false` |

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
  shown: boolean;        // one of the user's workspaces (see above)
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
- `/show` and `/hide` take the absolute path (or `~/…`) of a worktree of any
  registered repository; there is no repository id. A path that is not one is
  `404 not_found`. Hiding a main worktree is `400 invalid`; showing one, or
  asking for what is already so, succeeds and changes nothing. A change
  publishes `worktrees`/`changed`. Neither touches anything on disk.
- Errors use the usual `{ code, message }` body. Bad input and anything git
  refuses are `400 invalid`, with git's own explanation as the message (minus
  the `fatal:` prefix). An unknown repository id, or a path that is not one of
  the repository's worktrees, is `404 not_found`.

## Events

Published on topic `worktrees`, as listed in `docs/architecture.md`:

| kind | payload | when |
|---|---|---|
| `created` | `{ repo, repo_id, path, branch, origin, shown, worktrees }` | a worktree appeared. `origin` is `app` when it was made through this API, else `external`. `worktrees` is every worktree path of the repository afterwards |
| `removed` | `{ repo, repo_id, path }` | a worktree went away |
| `changed` | `{ repo }` (the repository's path) | after every `created` and `removed`; a repository was added or removed; a branch was switched, a worktree locked, moved or shown or hidden; a repository's path changed form |
| `listed` | `{ repo, repo_id, worktrees }` | the daemon's first look at a repository: when it starts, and when the repository is registered. Every worktree path, the main one first, shown or not |

`created` and `removed` are published for changes made outside the daemon
too (`git worktree add` in a terminal, an agent's harness): see the next
section. A worktree that is removed and made again at the same path between
two looks is announced as `removed`, then `created`: it is told apart by the
folder git keeps for it (`<git folder>/worktrees/<name>`), which is made anew
each time.

Nothing is announced for what happened while the daemon was not running or
the repository was not registered. `listed` is for that: whoever remembers
worktree paths (the agents feature's `spawned`, this feature's `shown`) drops
the ones that are not in it.

A worktree the app made is always `origin: "app"`, also when git reported a
failure after making it (a checkout that ran out of time).

## Keeping the list current

One task in the daemon (`watch.rs`) watches the git folder of every
registered repository and looks at the repository (`git worktree list`) when
something there says the list may differ:

- `<git folder>/worktrees` or an entry directly in it: a worktree came or went;
- `HEAD`, `gitdir` or `locked` in an entry, and the main worktree's `HEAD`:
  a branch was switched, a worktree moved, locked or unlocked.

It waits until the folder has been quiet for 75 ms (at most 750 ms), and
looks at every repository every 10 seconds regardless, which is what catches
a worktree whose directory was deleted without telling git (it becomes
`prunable`) and anything the watcher missed.

The panel asks for the list again whenever something has probably changed: on
a `worktrees` event, when an agent finishes (`agents` / `finished`), when a
terminal's process exits (`terminal` / `exited`), when the event stream
reconnects (`connection` / `open`), when the window gets the focus back or
becomes visible, when the daemon comes online or is switched, and when the
refresh button is pressed. Triggers that arrive while a request is in flight
share one follow-up request. A client that was too slow to receive some
events is sent `connection` / `lagged` (`{ missed }`) in their place and
should read the list again then as well.

The sidebar's Workspaces list is fed by the shell
(`app/workspace/sync.ts`), not by this page. Every list this page reads while
the daemon is online (the refresh button included) is handed to the sidebar
too, so the two never disagree after a refresh.

The dirty dot is not watched for: an edit made in a terminal that is still
running shows up at the next of the moments above.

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
  `remove(request)`, `show(path)`, `hide(path)`, `repo_root(path)` (the repository containing a path, or
  an `Invalid` error saying why it is not one) and `worktree_root(path)` (the
  path, if it is the root of a worktree of a registered repository; the gate
  for features that run git in a directory a client names).
- **Agent badges** count the agents running in a worktree (`activity()` in
  `api.ts`): terminal agents from `GET /api/agents/sessions` whose `status` is
  `running`, by their `worktree`, plus chats from `GET /api/agents/chats`
  whose `running` is true (the agent's process is alive, working or not), by
  their `home` (the one worktree the chat belongs in; `worktree` on a daemon
  that does not say). Re-read on every `agents` event and on
  `agent_chat`/`session` and `agent_chat`/`removed`. An endpoint that is
  missing or fails counts as none, and nothing is reported.
- **The "still running" note** on removal counts those agents plus running
  terminals from `GET /api/terminal` whose `cwd` is the worktree or inside it,
  leaving out each agent's own terminal (`terminal_id`). It is a warning, not
  a guard: removal is not blocked, and open editor tabs are the editor's
  business. The sidebar's **Close** says the same in its confirm
  (`inUseAt(activity, path)`; it waits at most 1.5 s for the daemon to say).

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
  branches, `~` paths, the events, replaced worktrees, repositories whose
  path changed form, submodules, and every rule of `shown`).
- `crates/daemon/tests/worktrees.rs`: the routes end to end.
- `apps/desktop/src/features/worktrees/Panel.test.tsx`: the panel against a
  fake daemon, including every reload trigger and when the active worktree is
  and is not cleared.

Requires git 2.36 or newer on the daemon's machine (for
`git worktree list --porcelain -z`).
