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
  listed (removed from another window or with git in a terminal, or its
  repository removed) the workspace used before it shows instead. Only
  pointing the app at another daemon leaves nothing active.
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
- The circular-arrow button beside **Add** reloads the list and asks GitHub
  again for the pull requests. It is rarely needed: see "Keeping the list
  current" below.
- **x** beside a repository removes it from the list. Nothing on disk changes.
- A dot marks a worktree with uncommitted changes. A numbered badge shows how
  many agents are running in it.
- A worktree whose branch has a pull request on GitHub shows its number with
  a mark coloured by its state. Clicking it opens the pull request in a
  browser tab. This needs the GitHub CLI (`gh`), signed in, on the daemon's
  machine; otherwise there is no badge.

## Where things live

| Layer | Path |
|---|---|
| Wire types | `crates/protocol/src/worktrees.rs` |
| Logic | `crates/core/src/worktrees/` (`mod.rs`, `git.rs`, `porcelain.rs`; `watch.rs` notices worktrees made elsewhere; `pulls.rs` asks `gh`) |
| HTTP | `crates/daemon/src/routes/worktrees.rs` |
| UI | `apps/desktop/src/features/worktrees/` (`api.ts` mirrors the wire types; `pulls.ts` is the shared store of pull requests, `PullBadge.tsx` draws one) |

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
| `GET` | `/pulls` | optional `?repo=<id>`, `&fresh=true` | `RepoPulls[]` |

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

type PullRequest = {
  number: number;
  title: string;
  url: string;           // its page on GitHub
  state: "open" | "merged" | "closed";
  draft: boolean;
  checks: "none" | "pending" | "passing" | "failing";
  auto_merge: boolean;   // set to merge by itself when its requirements are met
  conflicts: boolean;    // GitHub says it cannot be merged cleanly
  review: "approved" | "changes_requested" | "review_required" | null;
};

type WorktreePull = { path: string; branch: string; pull: PullRequest };

type RepoPulls = {
  repo: string;               // Repo id
  pulls: WorktreePull[];      // worktrees without a pull request are left out
  unavailable: string | null; // why they could not be looked up; pulls is empty then.
                              // Null while an earlier answer stands in for a failure.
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
- `dirty` comes from `git status` in each worktree, which gets 5 seconds. A
  worktree where it takes longer (a dead network mount, say) is listed as not
  dirty rather than holding up the list.
- `POST /` answers with the worktree whenever git made one, also when git
  then reported a failure (a `post-checkout` hook that exits non-zero): the
  worktree is there, so it is announced and returned like any other. If the
  list cannot be read afterwards, the answer is built from the request, with
  `head` null.
- `force=true` overrides both uncommitted changes and a lock.
- Errors use the usual `{ code, message }` body. Bad input and anything git
  refuses are `400 invalid`, with git's own explanation as the message (minus
  the `fatal:` prefix). An unknown repository id, or a path that is not one of
  the repository's worktrees, is `404 not_found`.

## Pull requests

`GET /pulls` says which GitHub pull request belongs to each worktree's branch.
The daemon does not talk to GitHub itself: it runs the `gh` command-line tool
in the repository, so `gh` must be installed and signed in (`gh auth login`)
on the daemon's machine, and the repository needs a GitHub remote.

For each repository `gh pr list` is run twice at the same time: once for the
open pull requests with their checks, review decision, auto-merge, whether
they conflict and who owns the repository they come from, and once for pull
requests in any state, of which the merged and closed ones are used. Those
carry no checks or review: `checks` is `none`, `review` is null, `auto_merge`
and `conflicts` are false (`draft` is still reported).

A worktree on branch B at commit H gets:

1. the open pull request whose head branch is B in this repository; else
2. the open pull request B's git config points at (below); else
3. an open pull request from a fork whose head commit is H (a fork's branch
   name says nothing about the local one); else
4. a merged or closed pull request whose head commit is H, from branch B or
   from a fork. Once the branch has moved on, the old pull request no longer
   describes it and nothing is shown.

When several fit a rule the highest number wins, except that in rule 4 a
merged pull request beats a closed one. A worktree that is bare, detached or
prunable never has one, and a worktree with no match is left out of `pulls`.

Rule 2 is what keeps the badge on a fork's pull request after a commit was
added locally. One `git config --get-regexp` call per repository reads the
`branch.*` and `remote.*` settings, and for branch B:

- `branch.B.merge = refs/pull/<n>/head` means pull request `<n>`.
- B is taken to be pushed under its own name to `branch.B.pushRemote`, else
  to `branch.B.remote`. The owner is read from that remote's URL
  (`https://host/owner/repo.git` or `git@host:owner/repo.git`), or from the
  value itself when it is a URL and not a remote's name. An open pull request
  from that owner with head branch B matches.
- When `pushRemote` and `remote` are both set and the same, the branch that
  `branch.B.merge` names there matches too. That is what `gh pr checkout`
  writes for a fork's pull request, where the local branch may have another
  name.

`merge` is not followed on its own: a branch started from `origin/main`
tracks `main` without being a pull request from it.

`checks` sums up the checks of the head commit: `failing` if any check failed,
timed out, was cancelled, needs action, or a commit status is `failure` or
`error`; else `pending` if any has not finished; else `passing` if any
succeeded; else `none`. Skipped and neutral checks count for nothing, so a
pull request whose checks were all skipped is `none`. GitHub lists every run
of a check: when a workflow was run again, only the newest entry for each
check counts (same workflow and name, or same context for a commit status;
newest by start time, or the later one in the list when a time is missing),
as `gh pr checks` does. So a pull request that is green after a re-run is not
called failing for the cancelled run before it.

### How long answers are kept

- An answer from `gh` is current for 30 seconds: calls in that time get it
  without running `gh`.
- After that it is still returned at once, and `gh` is asked again in the
  background, once at a time per repository. The calls that follow get the
  new answer. So after the first lookup a call without `fresh` never waits
  for `gh`, and a slow GitHub cannot hold up the answer for the other
  repositories.
- `fresh=true` waits for an answer newer than the call. Calls that arrive
  while `gh` is running share that one lookup, fresh or not.
- The first lookup for a repository waits too, for at most the 20 seconds
  `gh` gets.
- When a lookup fails, the last good answer is returned in its place, with
  `unavailable` null, until it is 10 minutes old. One `HTTP 502` therefore
  does not take the badges off the screen. This holds for `fresh=true` as
  well.
- After a failure `gh` is not run again for 30 seconds (longer than its
  limit, so a host that never answers is not tried on every call), except by
  `fresh=true`.
- With no good answer to fall back on (never one, or older than 10 minutes),
  the repository is `unavailable`, and once the 30 seconds have passed the
  next call waits for `gh` again.
- The worktrees are matched against the kept answer on every call, so a
  worktree created a second ago shows its pull request at once.
- Removing a repository drops what was kept, also when a lookup for it was
  still running.

### When it cannot be looked up

The endpoint fails only for an unknown `repo` id (`404`) or a query that does
not parse (`400`). When pull requests cannot be looked up and there is no
earlier answer to show, that repository's `unavailable` holds a one-line
reason and `pulls` is empty: `gh is not installed`, not signed in, no git
remote or none on GitHub, no answer within 20 seconds, the repository cannot
be listed (`git worktree list` gets 5 seconds here, not git's usual two
minutes), or the first line of whatever else `gh` printed. A repository with
no worktree on a branch answers with empty `pulls` without running `gh`.

### Limits

- Only the 100 newest open pull requests of a repository are seen, and the
  100 newest in any state. A branch whose pull request is older than those
  shows no badge. Nothing pages further.
- A pull request is matched through the branch's config only as described
  above. `remote.pushDefault`, `push.default = upstream`, `pushurl` and
  `url.<base>.insteadOf` are not followed; such a branch still matches by
  name (rule 1) or by commit (rules 3 and 4).
- The daemon is not told when a pull request changes on GitHub. A change
  shows after the next lookup: up to 30 seconds old on any call, and one call
  later than that when the lookup ran in the background.
- While an earlier answer stands in for a failure, nothing in the reply says
  so: a person who signed out of `gh` keeps seeing badges for up to 10
  minutes.

## Events

Published on topic `worktrees`, as listed in `docs/architecture.md`:

| kind | payload | when |
|---|---|---|
| `created` | `{ repo, repo_id, path, branch, origin, worktrees }` | a worktree appeared. `origin` is `app` when it was made through this API, `external` otherwise (an agent or a person running `git worktree add`). `branch` is null when detached; `worktrees` is every worktree path of the repository afterwards |
| `removed` | `{ repo, repo_id, path }` | a worktree is no longer listed |
| `changed` | `{ repo }` | after every `created` and `removed`, and for any other change to the list: a repository added or removed, a worktree's branch switched, locked, unlocked, or its directory deleted |

`repo` is the repository's path and `repo_id` its id.

The daemon watches each registered repository's git folder (`watch.rs`): git
keeps a folder per linked worktree in `<git folder>/worktrees`, so a change
there means one came or went, however it was made. It also looks at every
repository again every 10 seconds, in case a change was missed or a folder
could not be watched; a branch switched in a worktree is noticed by that
look. A worktree is announced once, whoever made it.

Edits to files are not watched. Saving a file or committing publishes
nothing, so `dirty` and `head` are only as new as the last listing.

## Keeping the list current

Worktrees coming and going are announced, but edits and commits are not, so
the panel also asks again whenever something has probably changed: on a
`worktrees` event, when an agent finishes (`agents` / `finished`), when a
terminal's process exits (`terminal` / `exited`), when the event stream
reconnects (`connection` / `open`), when the window gets the focus back or
becomes visible, when the daemon comes online or is switched, and when the
refresh button is pressed. Triggers that arrive while a request is in flight
share one follow-up request.

Pull requests are kept current separately (`pulls.ts`): asked again on the
same events, and once a minute while the window shows; the refresh button,
an agent finishing and a terminal exiting ask with `fresh=true`. Endings are
gathered for a couple of seconds into one such request, and those that happen
while the window is hidden ask when it shows again.

The sidebar's Workspaces list is fed by the shell
(`app/workspace/sync.ts`), not by this page. Every list this page reads while
the daemon is online (the refresh button included) is handed to the sidebar
too, so the two never disagree after a refresh.

So a worktree created with git directly appears by itself, within moments.
The dirty dot does not change at the instant of an edit: one made in a
terminal that is still running shows up at the next of the moments above.

After every successful reload the active worktree is checked against the list.
If it is not there (or its directory is gone) it is handed over with
`leaveWorktree`, so the workspace used before it shows (see "What other
features can use"). Only switching daemon sets it to null. It is left alone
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
  `remove(request)`, `pulls(repo, fresh)` (the `RepoPulls` of one repository
  or of all, see "Pull requests"), `repo_root(path)` (the repository containing a path, or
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
  input cannot hold a request open. The reads a panel waits on get less:
  5 seconds for each worktree's `git status`, and for the git calls of
  `/pulls`.
- `gh` is run the same way: a fixed argument array with nothing from a client
  in it, in the directory of a registered repository, with prompts and the
  update notice off and a 20-second limit. `GH_REPO` and the `GIT_DIR` family
  are removed from its environment, so it always asks about the repository it
  is run in. So are `CLICOLOR_FORCE`, `GH_FORCE_TTY`, `GH_PAGER`, `PAGER`,
  `GH_DEBUG` and `DEBUG`, which would make it print something other than
  plain JSON (colour codes even on a pipe, for one). It only reads (`gh pr list`); the daemon never changes a pull
  request.

## Tests

- `crates/core/src/worktrees/`: parser cases in `porcelain.rs`; `tests.rs`
  drives the service against real repositories in temp directories (detached,
  locked, prunable, bare, dirty, forced removal, bad input, remote-only
  branches, `~` paths, worktrees made outside the service, a worktree git made
  before failing). `pulls.rs` tests reading `gh`'s JSON, summing up checks
  (re-runs, skipped ones), the matching rules, reading a branch's config,
  what is kept for how long and `gh`'s environment; `tests.rs` drives `pulls`
  with a script standing in for `gh` (matching, keeping answers, `fresh`,
  shared lookups, the lookup in the background, failures with and without an
  earlier answer, a repository removed meanwhile, a missing or stuck `gh`).
- `crates/daemon/tests/worktrees.rs`: the routes end to end. No test reaches
  GitHub: the `/pulls` route test uses a repository with no remote, where `gh`
  (if there is one) stops before sending anything.
- `apps/desktop/src/features/worktrees/Panel.test.tsx`: the panel against a
  fake daemon, including every reload trigger, when the active worktree is
  and is not cleared, and the pull request badges.
- `apps/desktop/src/features/worktrees/pulls.test.tsx`: the shared store of
  pull requests and `describePull`.
- `apps/desktop/src/features/sidebar/SidebarContents.test.tsx`: the badge on
  a workspace row.

Requires git 2.36 or newer on the daemon's machine (for
`git worktree list --porcelain -z`). Pull requests also need the GitHub CLI
(`gh`), signed in; without it everything else works.
