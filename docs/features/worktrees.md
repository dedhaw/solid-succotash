# Worktrees

Register git repositories with the daemon, see every worktree of each, create
and remove worktrees, and pick the one you are working in.

## What the user sees

The **Worktrees** page of Settings (it was a sidebar section before the
workspace shell, see [../ui-shell.md](../ui-shell.md)) lists each registered repository with
its worktrees underneath. In a narrow window a worktree's branch has a line of
its own, with its workspace and the rest below it.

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
  If the worktree has agent chats, a box (never ticked beforehand) offers to
  delete them too, for good; otherwise they stay, under Settings, Chats.
- The sidebar does the everyday part without opening Settings: a workspace
  row's **Close** removes its worktree (confirm first, which says so if agents
  or terminals are still running in it; a second confirm before forcing when
  git refuses), and the palette's **New workspace** creates one
  from a branch name. The **+** beside "Workspaces" adds a workspace with no
  worktree yet: it gets one when it is given a name, or when the agent asked
  there creates one. See [../ui-shell.md](../ui-shell.md).
- The circular-arrow button beside **Add** reloads the list and asks GitHub
  again for the pull requests. It is rarely needed: see "Keeping the list
  current" below.
- The sliders button beside a repository opens **New worktree setup**: which
  ignored files (`.env`, `node_modules/`) new worktrees get, with a list of
  what would be copied now, and the command that is run in them. See "Setting up a new worktree" below.
- **x** beside a repository removes it from the list. Nothing on disk changes.
- A dot marks a worktree with uncommitted changes. A numbered badge shows how
  many agents are running in it.
- A worktree whose branch has a pull request on GitHub shows its number with
  a mark coloured by its state. Clicking it opens the pull request in a
  browser tab. This needs the GitHub CLI (`gh`), signed in, on the daemon's
  machine; otherwise there is no badge.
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

## Workspaces: groups of worktrees

The daemon groups the shown worktrees of a repository into workspaces
(`RepoWorktrees.workspaces`, `WorkspaceGroup`): one unit of work that clients
show as one row with one stage, holding one or more worktrees. Every shown
worktree is in exactly one, named by its `workspace` field; a worktree that
is not shown has none (the field is absent).

- The main worktree is always alone in the main workspace, `main:<repo id>`.
  It cannot move, and nothing joins it. Every other workspace id is
  `ws_<unique>`, and opaque.
- `POST /api/worktrees` without `workspace` makes a workspace of its own for
  the new worktree; with `workspace` the worktree joins that one (unknown id:
  `404 not_found`; main or another repository's: `400 invalid`, before git is
  asked).
- A worktree an agent of the app made joins the workspace of the agent's home
  as it was when the worktree was put down to it. An agent at home in the main
  worktree starts a new workspace with its first worktree, and its later ones
  join that one (per agent: `terminal:<session id>` or `chat:<chat id>`). A
  chat started with `make_worktree` moves its home to its first worktree, so
  its later worktrees join through its home. `agents`/`worktree_spawned`
  carries the `workspace` it joined.
- `POST /api/workspaces/move` moves a shown linked worktree into another
  workspace of its repository, or with `workspace: null` into a new one of its
  own (one already alone stays where it is).
- `PATCH /api/workspaces/{id}` names a workspace; `name: null` (or blanks)
  takes the name away, and clients show the branch of its first worktree,
  read as a title (docs/ui-shell.md, "Workspaces").
- A worktree that is removed or hidden leaves its workspace, and a workspace
  left empty is deleted. As with `shown`, membership is about the worktree,
  not the path: another worktree made later at the same path joins nothing by
  inheritance. Listing takes a moment, so a worktree that joined after a
  listing began is not taken out for being missing from it.
- A shown worktree in no workspace (shown before there were workspaces, or by
  an older daemon) gets one of its own the next time it is listed.
- Every change publishes `worktrees`/`changed` `{ repo }`.

The record is `<data_dir>/worktrees/workspaces.json` (`groups.rs`): each
group's id, repository id, name, members (path and identity, in the order
they joined), `created_ms`, and the agents at home in main whose worktrees it
collects; and the names of main workspaces. Removing a repository drops its
groups.

## Setting up a new worktree

A new worktree has only what git tracks. So that an agent can build and test
in it at once, the daemon copies ignored files into it from the main worktree
(`copy.rs`, `setup.rs`).

**Which files.** Patterns in `.gitignore` syntax, one per line, from two
places taken together:

- `.worktreeinclude` in the main worktree, for everyone who uses the
  repository. Claude Code and Conductor read the same file. It need not be
  committed.
- What this user typed under **New worktree setup**, kept by the daemon in
  `<data_dir>/worktrees/setup.json` until the repository is removed from the
  list. It is read after the file, so `!name` there takes back what the file
  asked for.

A path is copied when a pattern matches it *and* git ignores it in the main
worktree. Tracked files are in the new worktree already, and an untracked file
that git does not ignore is somebody's unfinished work. With no patterns,
nothing is copied.

Git must ignore the path in the *new* worktree too. Its branch may be older, or
a change to `.gitignore` may not be committed yet, and there a copied `.env`
would be a new file that `git add -A` takes. Such a path is left out and the
app says so ("not ignored on this branch"). If git cannot say, nothing is
copied. A folder that is ignored only by a `.gitignore` inside itself (some
tools make one with `*`) is left out for the same reason.

Which worktrees are an agent's is worked out, and can be wrong: one made by hand
while an agent is active in the same repository may be put down to that agent
([agents.md](agents.md)), and then gets the files like the agent's own.

When git ignores a folder as a whole, only a pattern with a slash that leads
into it looks inside: `dist/config/*.json` does, while `.env` does not search
`node_modules`.

**Which worktrees.** Those made through `POST /api/worktrees`, and those the
agents service puts down to an agent of the app (`show_joining`, see
[agents.md](agents.md)). Each once. A worktree made outside the app is never
touched, not even when the user shows it as a workspace; nor is one for which
git reported a failure.

**When.** `POST /api/worktrees` answers once the files are there, so an agent
started next finds them. After 10 seconds it answers anyway and copying goes
on. In a worktree an agent made, the agent is at work already, so it may look
for a file a moment before it is there.

**What holds throughout:**

- Nothing that exists in the new worktree is replaced.
- No link is followed. If the branch has a link where the main worktree has a
  folder, nothing is written through it. A relative link that stays inside the
  repository is made again as a link; an absolute one, or one that leads out,
  is left out (so a Python `.venv`, whose interpreter is such a link, has to
  be made anew).
- Worktrees and submodules inside a copied folder are left out.
- On macOS (APFS) a folder without any of those is cloned in one step: a
  `node_modules` of any size takes no space until it is changed. Elsewhere,
  and across volumes, files are copied one by one.
- The log says how many were copied and left out. Names and contents are not
  logged.

What was left out is said in a toast (`copied` event). What matches and what
is wrong with a pattern shows under **New worktree setup**. Why it is this
way: [ADR-011](../adr/011-new-worktrees-get-ignored-files.md).

### The setup command

After the files are copied, a setup command (`npm ci`) runs in the new
worktree (`run.rs`). It is, in this order:

1. the command this user typed under **New worktree setup** (kept in
   `setup.json`), which needs no approval;
2. the text of `.worktreesetup` in the worktree itself, so a branch can bring
   its own, or else in the main worktree (where it need not be committed).

`.worktreesetup` is a script for `sh`: all of its text is the command.

**Approval.** The text of `.worktreesetup` may be anybody's. It runs only once
the user has approved exactly that text for this repository. Until then the
worktree's setup is `waiting`, and the app shows the whole text with **Approve
and run** and **Not now**. Any change to the text asks again. The last 20
texts approved stay approved, so switching between branches does not ask each
time. What runs is the text that was compared, not the file. Opening a
repository never runs anything.

- The button works only once the end of the text has been on screen and the
  text has stood there for a second, so nobody approves the part of a long
  script they did not see, or a new text with the second of a double click.
- What the script itself starts is **not checked**, and the notice says so.
  `sh ./setup.sh` stays approved when `setup.sh` changes, and `npm ci` runs the
  packages' scripts.
- A script with a character that does not show, that only looks like a space,
  or that changes the order of others is refused, with its line and code. So is
  one with Windows line ends.
- Removing the repository from the list forgets its approvals. So does another
  repository at the same path: everything under **New worktree setup** is tied
  to the main worktree's git folder, not only to its path.

**Worktrees of agents.** Which worktree an agent made is worked out, and can be
wrong: one made by hand may be put down to an agent. So in every worktree that
is put down to an agent the setup waits for the user (`credited`), also when the
command is approved or the user's own. Copying does not wait.

**Running.** It runs in a terminal of its own, "Setup: <folder>", in the
worktree. The user's login shell sets up the environment, then
`/bin/sh -e` runs the command, stopping at the first line that fails.
`WORKSPACE_MAIN_WORKTREE` is the path of the main worktree. Agents do not
wait for it.

**What the user sees.** While it runs or after it failed, a notice at the top
of the workspace says so, with **Show output** (its terminal) and, after a
failure, **Run again**. It stays beside the sidebar and within the stage: a
long command scrolls in its box, and a long name is cut before the exit code is.
Where the sidebar ends comes from `--stage-left` in `app/shell/stage.css`,
which `app/mobile.css` sets to 0 where the sidebar is a drawer. A workspace
that is not on screen gets a toast when its setup fails or waits. One that went well says nothing. **Run worktree
setup** in the command palette, and the play button on a worktree's row in
Settings, run it at any time, in the same terminal unless something else runs
there by now.

How it stands is `setup` on the `Worktree`, kept in
`<data_dir>/worktrees/runs.json`. One that was running when the daemon stopped
is `failed` with no exit code. Removing the worktree ends a command that still
runs there. Why it is this way:
[ADR-012](../adr/012-a-repositorys-command-runs-only-as-approved.md).

## Where things live

| Layer | Path |
|---|---|
| Wire types | `crates/protocol/src/worktrees.rs` |
| Logic | `crates/core/src/worktrees/` (`mod.rs`, `git.rs`, `porcelain.rs`; `watch.rs` notices worktrees made elsewhere; `shown.rs` records which are workspaces; `groups.rs` which workspace each is in; `setup.rs` and `copy.rs` give a new one its ignored files, `run.rs` runs its setup command; `pulls.rs` asks `gh`) |
| HTTP | `crates/daemon/src/routes/worktrees.rs` |
| UI | `packages/ui/src/features/worktrees/` (`api.ts` mirrors the wire types; `pulls.ts` is the shared store of pull requests, `PullBadge.tsx` draws one) |

Which of them are open in the app is in `<data_dir>/worktrees/open.json`, as the
app says it (`PATCH /open`, event `worktrees` / `open`). Two apps on one daemon
add to the same list. `paths` is `null` until an app has said anything.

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
| `GET` | `/open` | | `OpenRepos`: what is open in the app, for a phone to list |
| `PATCH` | `/open` | `ChangeOpenRepos` | `OpenRepos` |
| `GET` | `/repos/{id}/setup` | | `RepoSetup` |
| `PATCH` | `/repos/{id}/setup` | `{ copy?: string, command?: string }` | `RepoSetup` |
| `POST` | `/setup/run` | `{ path, approve?: string }` | `WorktreeSetup`. `approve` is the command as the user was shown it. The answer is `waiting`, with the text as it is now, when the user has to be asked first or was shown something else |
| `POST` | `/setup/dismiss` | `{ path }` | `204`; `400` while it runs |
| `GET` | `/` | optional `?repo=<id>`, `&dirty=false` | `RepoWorktrees[]` |
| `POST` | `/` | `CreateWorktree` | `Worktree` |
| `DELETE` | `/` | `?repo=<id>&path=<abs path>[&force=true]` | `204` |
| `POST` | `/show` | `{ path }` | `Worktree`, with `shown: true` |
| `POST` | `/hide` | `{ path }` | `Worktree`, with `shown: false` |
| `GET` | `/pulls` | optional `?repo=<id>`, `&fresh=true` | `RepoPulls[]` |
| `GET` | `/pulls/failures` | `?path=<worktree>` | `PullFailures` |
| `GET` | `/pulls/comments` | `?path=<worktree>` | `PullComments` |

And under `/api/workspaces`:

| Method | Path | Request | Response |
|---|---|---|---|
| `POST` | `/move` | `{ repo, path, workspace: string \| null }` | `WorkspaceGroup` it is in now |
| `PATCH` | `/{id}` | `{ name: string \| null }` | `WorkspaceGroup` |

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
  dirty: boolean;        // uncommitted or untracked changes; always false with ?dirty=false
  shown: boolean;        // one of the user's workspaces (see above)
  workspace?: string;    // id of its WorkspaceGroup; absent when shown is false
  setup?: WorktreeSetup; // how its setup command stands; absent when it had none
};

type WorktreeSetup = {
  state: "waiting" | "running" | "done" | "failed"; // waiting: for approval
  command: string;             // what runs, ran, or waits
  source: "settings" | "repository";
  terminal_id: string | null;  // usually kept when it is run again
  exit_code: number | null;    // null unless it ended by itself
  error: string | null;        // why it could not be started
  credited: boolean;           // put down to an agent: it asks first
};

type WorkspaceGroup = {
  id: string;            // "main:<repo id>" or "ws_<unique>"
  name: string | null;   // null: show the first worktree's branch
  worktrees: string[];   // paths, in the order they joined
  created_ms: number;    // 0 for main
};

type RepoWorktrees = {
  repo: Repo;
  worktrees: Worktree[];
  error: string | null;
  workspaces?: WorkspaceGroup[]; // main first, then by created_ms; absent from an older daemon
};

type CreateWorktree = {
  repo: string;
  branch: string;
  new_branch?: boolean;  // true: must create. false: must exist. omitted: see below
  base?: string;         // start point of a new branch; default HEAD of the main worktree
  path?: string;         // absolute or ~/…; default <repo parent>/<repo name>-<branch>
  workspace?: string;    // WorkspaceGroup id to join; default a new one of its own
};

type RepoSetup = {
  copy: string;            // the user's patterns, kept by the daemon
  include: string | null;  // the text of .worktreeinclude
  command: string;         // the user's setup command; empty: the repository's, if any
  script: string | null;   // the text of .worktreesetup in the main worktree
  script_approved: boolean; // exactly that text was approved
  matches: { path: string; dir: boolean }[]; // what would be copied now, at most 50
  matches_total: number;
  problems: string[];      // a line that is no pattern, a file that is not used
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
- That is one process per worktree, against one per repository for the rest of
  the list. A client that does not show `dirty` asks with `?dirty=false`, as
  the window does each time something changed: with 160 worktrees the list
  takes tens of milliseconds instead of a second. Only the Worktrees page
  asks for `dirty`.
- As many `git status` run at once as the machine has cores, whoever asks
  (`worktrees/uncommitted.rs`). One that takes over a second no longer counts.
  Requests that come together share the ones that have not begun, so five
  clients cost little more than one, and `dirty` is never older than the
  request.
- The `git worktree list` of each repository is shared in the same way, with
  turns of its own (`worktrees/looks.rs`), also with `?dirty=false`.
- `POST /` fails with git's explanation when git reports a failure, also
  when git made the worktree first (a `post-checkout` hook that exits
  non-zero, a checkout that ran out of time). The worktree is then there all
  the same: it is announced (`created`, `origin: "app"`), listed and shown
  as a workspace. When git succeeded but the list cannot be read afterwards,
  the answer is built from the request, with `head` null.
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
Whether a worktree is one of the user's workspaces (`shown`) plays no part:
one made outside the app gets its pull request too, and the Worktrees page
shows the badge on its row. `path` is spelled as in `GET /`.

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

### Failed checks and comments

`GET /pulls/failures?path=<worktree>` and `GET /pulls/comments?path=<worktree>`
read one worktree's pull request in full, when a person asks for it. Nothing
is kept, and nothing on GitHub changes. Which pull request it is comes from the
answer kept for `/pulls`.

```ts
type PullFailures = {
  number: number; url: string;
  commit: string;         // the checks ran on this one, maybe not the worktree's
  from_fork: boolean;     // its branch is in another repository, or GitHub did not say
  checks: {
    name: string; workflow: string | null;
    result: string;       // failure, timed_out, cancelled, action_required, error…
    url: string;          // set by the service that ran the check: any address, or empty
    log: { step: string | null; text: string; cut: boolean } | null;
    log_unavailable: string | null;
  }[];                    // at most 10
  more: number;           // failed checks left out
  running: number;        // checks that have not finished
};

type PullComments = {
  number: number; url: string;
  threads: {              // not resolved, oldest first
    path: string | null;  // null: about the pull request
    line: number | null; outdated: boolean;
    comments: {
      author: string; bot: boolean;
      member: boolean;    // owner, member of the organization, or collaborator
      body: string; cut: number; url: string; at: string;
    }[];
    more: number;         // replies left out
  }[];
  more: number;           // older ones left out
};
```

- **All of this text was written by somebody else.** On a public repository
  anybody can comment, and a log holds whatever a build printed. Clients show
  it as such, say who wrote it, and never pass it on as the user's own words.
  The daemon does not judge it and does not log it. It leaves characters that
  do not show where they are, for the client to mark.
- A failed check is what counts as failing for `checks` above, re-runs left
  out. Only a GitHub Actions job of the pull request's own repository has a
  log; the check's link is not followed anywhere else.
- `log.text` is the end of what the failed step printed: from the last
  `##[group]Run` before the last `##[error]`, without times and colour codes.
  At most 12,000 characters of one log and 30,000 of all; `cut` says when there
  was more. A log is read as it downloads and only its last megabyte kept, so
  its size does not matter. A log that cannot be read (expired, too slow)
  leaves the check there with `log_unavailable`.
- Comments are the conversation, the text of reviews, and threads on lines.
  Resolved, hidden and unsent ones are left out. One is cut at 4,000
  characters and all of them at 40,000, the newest kept.
- `404 not_found`: no such worktree, or its branch has no pull request.
  `502 unavailable`: GitHub could not be asked, with the reason as below.

### Handing it to an agent

While a pull request is open, the menu of its button on a workspace's row has
**Fix failing checks…** (when one failed) and **Address comments…**; the palette
has both for the selected workspace. Each opens a dialog (`PullFeedback.tsx`)
that asks GitHub, lists what it said, and lets the person tick what to pass on.
Comments by somebody who does not belong to the project, apps included, start
unticked. So do all checks of a pull request from a fork, marked as such: a log
holds whatever the fork's code printed. A text of more than one line has its
number of lines under it, and says so when it scrolls. **Add to message** puts the ticked ones in the text bar of the agent
that is picked there (docs/features/agents.md, "Text put in the text bar").
Nothing is sent: the person reads it and does that. If no text bar can take it,
the dialog stays open and says why.

The message (`feedback.ts`) follows
[ADR-015](../adr/015-outside-text-reaches-an-agent-only-through-a-person.md): one
request in the app's words, a line that says others wrote the rest, then each
text in a fence of its own, with who wrote it in front. Characters that do not
show are written as their codes, in the dialog too. One text is at most 14,000
characters and the message 60,000; what does not fit is counted.

The dialog also says when no check failed, how many have not finished, how many
older comments are only on GitHub, and why GitHub could not be read, with
**Try again**.

### Limits

- At most the last 50 comments, 50 reviews and 100 threads (20 comments of
  each) are read.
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
| `created` | `{ repo, repo_id, path, branch, origin, shown, worktrees }` | a worktree appeared. `origin` is `app` when it was made through this API, else `external`. `branch` is null when detached; `worktrees` is every worktree path of the repository afterwards |
| `removed` | `{ repo, repo_id, path }` | a worktree went away |
| `open` | `OpenRepos` | a repository was opened or closed in the app |
| `changed` | `{ repo }` (the repository's path) | after every `created` and `removed`; a repository was added or removed; a branch was switched, a worktree locked, moved or shown or hidden; a workspace changed (a worktree joined, moved or left, a workspace was named); a repository's path changed form |
| `copied` | `{ repo, repo_id, path, copied, skipped: { path, reason }[], skipped_total, error }` | ignored files were copied into a new worktree, or could not be. `skipped` names at most 20. Not published when nothing was to be copied |
| `setup` | `{ repo, repo_id, path, setup: WorktreeSetup }` | how a worktree's setup command stands changed; `changed` follows |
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

Edits to files are not watched. Saving a file or committing publishes
nothing, so `dirty` and `head` are only as new as the last listing.

The panel asks for the list again whenever something has probably changed: on
a `worktrees` event, when an agent finishes (`agents` / `finished`), when a
terminal's process exits (`terminal` / `exited`), when the event stream
reconnects (`connection` / `open`), when the window gets the focus back or
becomes visible, when the daemon comes online or is switched, and when the
refresh button is pressed. Triggers that arrive while a request is in flight
share one follow-up request. A client that was too slow to receive some
events is sent `connection` / `lagged` (`{ missed }`) in their place and
should read the list again then as well.

Pull requests are kept current separately (`pulls.ts`): asked again on the
same events, and once a minute while the window shows; the refresh button,
an agent finishing and a terminal exiting ask with `fresh=true`. Endings are
gathered for a couple of seconds into one such request, and those that happen
while the window is hidden ask when it shows again.

The sidebar's Workspaces list is fed by the shell
(`app/workspace/sync.ts`), not by this page. Every list this page reads while
the daemon is online (the refresh button included) is handed to the sidebar
too, so the two never disagree after a refresh.

So a worktree created with git directly appears on this page by itself,
within moments (marked "not in workspaces" until it is shown). The dirty dot
is not watched for: an edit made in a terminal that is still running shows up
at the next of the moments above.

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
  `remove(request)`, `show(path)`, `hide(path)`, `move_worktree(request)`,
  `rename_workspace(id, request)`, `show_joining(path, home, agent)` (what
  the agents service calls for a worktree an agent made), `pulls(repo, fresh)` (the
  `RepoPulls` of one repository or of all, see "Pull requests"),
  `repo_root(path)` (the repository containing a path, or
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
  input cannot hold a request open. The reads a panel waits on get less:
  5 seconds for each worktree's `git status`, and for the git calls of
  `/pulls`.
- `gh` is run the same way: an argument array with nothing from a client
  in it, in the directory of a registered repository, with prompts and the
  update notice off and a 20-second limit. `GH_REPO` and the `GIT_DIR` family
  are removed from its environment, so it always asks about the repository it
  is run in. So are `CLICOLOR_FORCE`, `GH_FORCE_TTY`, `GH_PAGER`, `PAGER`,
  `GH_DEBUG` and `DEBUG`, which would make it print something other than
  plain JSON (colour codes even on a pipe, for one). It only reads (`gh pr list`,
  `gh pr view`, one GraphQL query, `gh api --method GET`); the daemon never
  changes a pull request. For a pull request's checks and comments its number
  and repository are arguments too: they come from the address `gh` gave, and
  only plain names are used.

## Tests

- `crates/core/src/worktrees/`: parser cases in `porcelain.rs`; `tests.rs`
  drives the service against real repositories in temp directories (detached,
  locked, prunable, bare, dirty, forced removal, bad input, remote-only
  branches, `~` paths, the events, replaced worktrees, repositories whose
  path changed form, submodules, every rule of `shown`, and a worktree git
  made before failing). `pulls.rs` tests reading `gh`'s JSON, summing up checks
  (re-runs, skipped ones), the matching rules, reading a branch's config,
  what is kept for how long and `gh`'s environment; `feedback.rs` tests failed
  checks, logs and comments with a script in place of `gh`; `tests.rs` drives `pulls`
  with a script standing in for `gh` (matching, keeping answers, `fresh`,
  shared lookups, the lookup in the background, failures with and without an
  earlier answer, a repository removed meanwhile, a missing or stuck `gh`).
  `copy.rs` tests the patterns, that nothing is replaced and no link is
  followed, with cloning and without.
- `crates/daemon/tests/worktrees.rs`: the routes end to end. No test reaches
  GitHub: the `/pulls` route test uses a repository with no remote, where `gh`
  (if there is one) stops before sending anything.
- `packages/ui/src/features/worktrees/Panel.test.tsx`: the panel against a
  fake daemon, including every reload trigger, when the active worktree is
  and is not cleared, and the pull request badges.
- `packages/ui/src/features/worktrees/Setup.test.tsx`: the setup form;
  `SetupNotice.test.tsx`: approving, running again, what is announced.
- `packages/ui/src/features/worktrees/pulls.test.tsx`: the shared store of
  pull requests and `describePull`.
- `packages/ui/src/features/sidebar/SidebarContents.test.tsx`: the badge on
  a workspace row.

Requires git 2.36 or newer on the daemon's machine (for
`git worktree list --porcelain -z`). Pull requests also need the GitHub CLI
(`gh`), signed in; without it everything else works.
