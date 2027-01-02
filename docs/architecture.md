# Architecture

The daemon is the product; windows are views of it.

Why it is built this way, decision by decision: [adr/](adr/README.md).

    desktop app ─┐
    mobile app  ─┼─ HTTP + WebSocket, token auth ─→ daemon (workspaced) ─→ core services
    cloud agent ─┘   (direct, over a mesh VPN,
                      or through the relay)

- **Daemon** (`crates/daemon`): one per machine. Owns everything with a
  lifetime: worktrees, agent sessions, terminals, file access, the event bus.
  It runs headless on a remote machine, or embedded in the desktop app on a
  random loopback port with a per-launch token. Switched on by the user, that
  one also listens on the Mac's VPN addresses for a phone
  ([ADR-028](adr/028-the-mac-app-lets-a-phone-in-when-asked.md)).
- **Core** (`crates/core`): the logic. `Core` holds one `Service` per feature.
- **Clients** (`apps/desktop`, `apps/mobile`, both showing `packages/ui`): talk to a daemon only through
  `src/lib/daemon.ts` (`api()`, `wsUrl()`) and `src/lib/events.ts`
  (`subscribe()`). A client behaves the same whether the daemon is embedded or
  on another machine, which is what makes mobile and remote work. A request
  that gets no answer fails with "Can't reach the daemon" (`unanswered`), not
  with the browser's own words.

The daemon listens on loopback by default and refuses any other address
without a token. On loopback, a daemon started without one makes a token, keeps
it in `<data dir>/daemon-token` (readable only by the user) and shows it when it
starts in a terminal: any web page can send requests to loopback, so a daemon
without a token would let every site run commands. Everything under `/api`
requires the token.
The token goes in `Authorization: Bearer <token>`, or in a `?token=` query
parameter (percent-encoded) for WebSockets, where a browser cannot set headers.

One daemon at a time owns a data dir. It locks `<data dir>/daemon.lock` for as
long as its process lives; a second one waits up to 5 seconds for the first to
go, and then says which process has the directory instead of starting
([ADR-019](adr/019-one-daemon-owns-a-data-directory.md)).

A client does not know which daemon it talks to until `initDaemon()` has
picked one (a remembered choice, else the embedded daemon, else the default
port). Nothing is sent before that: `main.tsx` waits for `daemonReady()`
before rendering, and `api()`, `pingDaemon()` and the event stream wait for it
too.

## Logs

The daemon and the desktop app log with `tracing`
(`workspace_daemon::logging`, `crates/daemon/src/logging.rs`): to stderr, and
to `<data dir>/logs/workspace.log`. The data dir is `--data-dir` (or
`WORKSPACE_DATA_DIR`, else the platform data dir's `workspace/`) for
`workspaced`, and the app's data dir for the desktop app
(`~/Library/Application Support/app.workspace.desktop` on macOS). The desktop
app only knows that directory once Tauri is set up, so its first few lines
are on stderr only; the file is opened before the embedded daemon starts.

- Default level: `info` for the workspace crates, `warn` for dependencies.
  `RUST_LOG` replaces it (e.g. `RUST_LOG=debug`, or
  `RUST_LOG=warn,workspace_core::agents=debug`), for stderr and the file
  alike.
- When the file is over 5 MiB at startup it becomes `workspace.log.1`
  (replacing the one before) and a new file starts. One old file is kept.
- A file that cannot be opened is a `warn` on stderr; the app runs on.
- Logs carry ids, provider ids and paths. What a user or an agent wrote
  (prompts, tool inputs and commands, transcript text, CLI output lines) is
  never logged.

## A feature is one slot in each layer

| Layer | File | Contract |
|---|---|---|
| Wire types | `crates/protocol/src/<feature>.rs` | serde structs |
| Logic | `crates/core/src/<feature>/` | `Service::new(ctx)`, held by `Core` |
| HTTP | `crates/daemon/src/routes/<feature>.rs` | `router()`, mounted at `/api/<feature>` |
| UI | `packages/ui/src/features/<feature>/` | default-exports a `FeatureDef` (or array) |
| Native | `apps/desktop/src-tauri/src/features/<feature>.rs` | `<feature>_cmd(action, args)` |
| Native, phone only | `apps/mobile/src-tauri/src/features/<feature>.rs` | the same |

Slots are: `worktrees`, `terminal`, `agents`, `fs` (UI: `editor`), `network`,
`notify` (UI: `notifications`), `models`, `relay`, `changes` (client:
`features/environment/changes.ts`), `statusline` (client:
`features/statusline/api.ts`), `search` (no panel: a palette mode, see
[features/search.md](features/search.md)), `lsp` (no panel: used by the editor,
see [features/lsp.md](features/lsp.md)), plus UI/native-only `browser`,
`windows`, `mobile`, `diagrams`, `updates` (see
[features/updates.md](features/updates.md), which is also the release runbook).

Shared files (`lib.rs`, `routes/mod.rs`, `registry.ts`, `App.tsx`, `store.ts`,
`Cargo.toml`, `package.json`) already wire every slot. A feature should not
need to edit them; that is what lets features be built in parallel. Every
dependency a feature is expected to need is already declared, so lockfiles stay
unchanged.

## Features talk through contracts, not each other's internals

- **Starting a process**: `core::Spawner::spawn(SpawnRequest)` returns a
  terminal id. `terminal::Service` implements it; `agents::Service` receives it.
  `Spawner::last_activity_ms(id)` says when that terminal last printed
  something or was typed into.
  (Agent chats are the exception: they are plain child processes of the agents
  service, with no terminal. See [features/agents.md](features/agents.md).)
- **Stopping a process**: `POST /api/terminal/{id}/kill` ends it and keeps the
  terminal listed with its output (`running: false`, null `exit_code`).
  `DELETE /api/terminal/{id}` also removes the terminal.
- **Events**: `ctx.events.publish(topic, kind, payload)`. Clients receive every
  event on `GET /api/events`.
- **Waiting for the system**: never on one of the async runtime's threads. The
  thread that waits for the network runs the task it woke for, and while that
  task blocks no request may be answered, not even `/health`. Files go through
  `tokio::fs` or `spawn_blocking`. What can wait for the kernel or another
  process for long (a pty, a file watch) goes through `blocking()`
  (`crates/core/src/blocking.rs`), and never with a lock held that requests
  take. As a net under this, `serve()` wakes the runtime every second, so one
  stuck call costs its own request and at most a second for the others.
- **Starting a program**: with `process::spawn` or `process::start`
  (`crates/core/src/process.rs`), one at a time, or a pipe can leak into
  another program and stay open (macOS). `make ci-guard` fails otherwise. A
  start that hangs loses its turn after a second.
  `process::spawn_later` is for work that comes in crowds (one `git status` per
  worktree): everything else that wants to start, a terminal or an agent, goes
  first.
- **UI shared state**: `useShell` in `src/app/store.ts` (`activeWorktree`,
  `activeMain`, settings), which pop-out windows read too, and `useWorkspace`
  in `src/app/workspace/store.ts` (open repository, workspaces, split layout,
  panes and tabs, trays). The window's regions, the tab-kind registry and
  which files each piece of UI work owns: [ui-shell.md](ui-shell.md).
- **Pop-out windows**: load `index.html?view=<featureId>[&widget=1]`; `App`
  renders that as a single panel.
- **Commands**: `useCommands([...])` from `src/app/commands` adds entries to the
  command palette, with optional shortcuts. Contract and keymap:
  [features/commands.md](features/commands.md).

### Event contract

| topic | kind | payload |
|---|---|---|
| `terminal` | `created` | `{ id, title, cwd }` |
| `terminal` | `exited` | `{ id, exit_code }` (`exit_code` null if killed) |
| `agents` | `started` | `{ id, provider, worktree, terminal_id }` |
| `agents` | `finished` | `{ id, provider, worktree, exit_code }` |
| `agents` | `worktree_spawned` | `{ repo, path, branch, agent: { kind, id, provider, worktree }, workspace }`: an agent created a worktree; `workspace` is the id of the workspace (group) it joined, empty when it is no worktree of a registered repository |
| `agent_chat` | `session` | a whole `ChatSession`: started, or its status, pending permission requests or sub-agents changed |
| `agent_chat` | `item` | `{ session_id, seq, item }`: a transcript item was added or replaced |
| `agent_chat` | `delta` | `{ session_id, seq, item_id, text }`: more streamed text |
| `agent_chat` | `removed` | `{ id }` |
| `worktrees` | `created` | `{ repo, repo_id, path, branch, origin, shown, worktrees }`: a worktree appeared. `origin` is `app` (made through the API) or `external` (made by an agent or by hand); `shown` is whether it is one of the user's workspaces; `worktrees` is every worktree path of the repository afterwards |
| `worktrees` | `removed` | `{ repo, repo_id, path }`. A worktree removed and made again at the same path is `removed`, then `created` |
| `worktrees` | `open` | `OpenRepos`: which repositories are open in the app on a computer, for a phone to list |
| `worktrees` | `changed` | `{ repo }`: follows every `created` and `removed`, and any other change to the list (a branch switch, a lock, a worktree shown or hidden, a change to a workspace: `POST /api/workspaces/move`, `PATCH /api/workspaces/{id}`, a worktree joining or leaving one) |
| `worktrees` | `listed` | `{ repo, repo_id, worktrees }`: every worktree path of a repository, shown or not, at the daemon's first look at it (at start, and when it is registered). For reconciling remembered paths: what went away meanwhile got no `removed` |
| `worktrees` | `copied` | `{ repo, repo_id, path, copied, skipped, skipped_total, error }`: ignored files were copied into a new worktree, or could not be (see [features/worktrees.md](features/worktrees.md)) |
| `worktrees` | `setup` | `{ repo, repo_id, path, setup }`: how a worktree's setup command stands changed: it waits for approval, runs, ended or failed |
| `lsp` | `changed` | `{ repo, approved }`: whether language servers may run in a repository changed (see [features/lsp.md](features/lsp.md)) |
| `notify` | `notification` | `{ id, title, body, level, source }` |
| `connection` | `open` | `{}`. Client-side: made by `lib/events.ts`, never sent by the daemon |
| `connection` | `lagged` | `{ missed }`. Sent by the daemon to one client, in place of the `missed` events that client was too slow to receive (the bus keeps 1024): read again whatever is shown |
| `notify` | `history` | `{ unread }` (marked read, cleared, or recorded without announcing) |
| `heartbeat` | `beat` | `{}`. Sent by the daemon to every client when it connects and each 5 seconds after. `lib/events.ts` keeps it to itself |

A feature that adds an event adds a row here.

`connection`/`open` is delivered every time the events WebSocket opens: the
first connect, each reconnect, and after switching daemons. Events published
while the socket was down are not replayed, so a panel that mirrors daemon
state subscribes to topic `connection` and refetches.

A connection can die without being closed: the machine slept, the network
changed, a tunnel dropped. It then looks open for many minutes. `lib/events.ts`
takes a stream on which nothing came for three checks (15 seconds), not even a
heartbeat, for dead, and dials again. A feature with a WebSocket of its own
does the same when `onConnectionLost()` calls. A daemon too old to send
heartbeats is never taken for dead.

One place in each window finds out whether the daemon answers:
`useDaemonConnection` (`app/connection.ts`), with `GET /health`, which counts as
unanswered after 4 seconds.

| | Next check |
|---|---|
| It answers | after 5 s, or 1.5 s after the event stream closed |
| It does not | after 1.5 s, also while the last one still waits; 5 s in a hidden window |
| Focus, the window shown again, the network back, a tap while offline, **Try now** | at once |

When a check hangs and the daemon counts as offline, five short ones (1.5 s)
follow at once, one time. A browser keeps idle connections and takes one of them
for the next request; after a silent loss they are all dead, and this uses them
up together instead of one with each check.

WebSockets are not dialled meanwhile. WebKit dials one at a time for each
address, and one that hangs keeps the next waiting for ten seconds even after
`close()`. So the event stream waits for a check that is answered
(`dialAgain()`), and so does a feature with a WebSocket of its own:
`onConnectionBack()` calls, and `isStreamDown()` says whether to wait for it.

A browser also keeps few connections to one address, and a request has no time
limit. When a check goes unanswered, `api()` ends the GETs that have waited
longer than a check may ("Can't reach the daemon"), or they would keep the next
checks from getting out. `connection`/`open` then has everybody read again.
Changes (POST and the like) are left alone: what became of them is not known.

## Tests

- Rust: unit tests beside the code; daemon route tests in
  `crates/daemon/tests/<feature>.rs`, driving `workspace_daemon::app()`.
- UI: Vitest + Testing Library, beside the component (`*.test.tsx`).
- App shells: unit tests beside the code in `apps/desktop/src-tauri` and
  `apps/mobile/src-tauri`. Plain `cargo test` skips those crates (they are not
  default workspace members), and CI only checks them on macOS after a merge.
  If you touch one, run `make test-desktop` or `make test-mobile`, which build
  the UI first. `test-mobile` compiles for your computer: only `make ios-sim`
  compiles what is for iOS alone.
- `make check` runs everything CI runs on a pull request. `make check-all`
  adds the slow tests and the app shells: everything CI runs anywhere.
- `make version-check` (`scripts/version.sh check`, part of both) fails if the
  copies of the app's version disagree.
- `make ci-guard` (`scripts/ci-guard.sh`) fails if a workflow runs a `cargo`
  or `npm` command that neither `make check` nor `make check-all` does. To add
  a CI step, add the command to a make target one of them reaches (and to the
  justfile).

### Fast and slow tests

Tests come in two tiers so pull requests stay quick.

| Tier | Runs | Command |
|---|---|---|
| Fast | every pull request and push to `main` | `make test` |
| Slow | production checks only (version tags, releases) | `make test-slow`, or `make test-all` for both |

A test is slow if it takes more than about half a second on a laptop or waits
on a real timer (a timeout, a reconnect backoff). Mark it:

- Rust: add `#[ignore = "slow"]` under `#[test]` / `#[tokio::test]`.
- UI: name the file `*.slow.test.ts` or `*.slow.test.tsx`.

Every feature should keep at least one fast test of its main path, so a pull
request still catches a broken feature.

`make coverage` measures which lines the fast and slow tests reach
(`make coverage-rust` or `make coverage-web` for one side; the Rust one needs
`cargo-llvm-cov`). It is a way to find untested behaviour, not a check: CI does
not run it and there is no minimum.

### Only the tests a change needs

A pull request does not run the whole fast suite. `scripts/affected.sh` looks
at the files changed and picks:

| You changed | Tests that run |
|---|---|
| Files in one feature's Rust slot (`crates/protocol/src/<f>.rs`, `crates/core/src/<f>/`, `crates/daemon/src/routes/<f>.rs`, `crates/daemon/tests/<f>.rs`, `crates/relay/` for relay) | That feature's Rust tests, and for its protocol and core files those of the features whose code uses it |
| A route file (`crates/daemon/src/routes/`) | Also the daemon's `api` tests: every route wants the token, listed in a test or not |
| Agents or worktrees; the terminal | Also the daemon's `attach` tests; its `binary` tests |
| Shared Rust code (`lib.rs`, events, errors, auth, the route table), any `Cargo.toml`, `Cargo.lock` | Every Rust test |
| UI source under `packages/ui/src/` | The UI tests that import the changed files |
| UI config, dependencies or test setup; an app outside its `src-tauri` | Every UI test |
| CI workflows or `scripts/` | Everything |
| BDD scenarios and their runner (`tests/bdd/`, `scripts/bdd*.sh`) | Nothing: they are not unit tests and CI cannot run them. Run `make bdd` |
| Docs, `Makefile`, `justfile` | Nothing |

Lint, format and typecheck still cover the whole of whichever side changed.
A push to `main` runs the whole fast suite, which catches the rare case where
a change breaks a feature it does not touch. `make test-changed` does the same
selection locally; `make test` still runs everything fast.

The rules are tested by `scripts/affected.test.sh`, which CI runs first. It
also fails for a test file of the daemon that no path leads to. Not covered before a merge: the app shells, whose tests
also read files of the UI (`features/windows/Background.tsx`,
`features/browser/BrowserView.tsx`, `features/mobile/Scanner.tsx`). A new
feature slot must be added to `FEATURES` in `scripts/affected.sh`; until it
is, changes to it run every Rust test.

### User journeys

`tests/bdd/` holds Gherkin scenarios run with `make bdd` in a real browser
against a real daemon. They are in neither tier and not in `make check` or CI
(they need a microVM); see `tests/bdd/README.md`.

## Merging to main

`main` is protected by the rules in `.github/branch-protection.json`, applied
with `make protect-main`. They hold for everyone, admins included:

- Every change arrives through a pull request. Nobody pushes to `main`
  directly.
- The pull request's `All checks passed` check must succeed first. That check
  passes only when the Rust and UI jobs in `.github/workflows/ci.yml` pass.
- Force pushes and deleting `main` are blocked.

No review is needed. Only someone with write access can merge, and that is
@dedhaw alone ([ADR-023](adr/023-write-access-is-what-guards-main.md)).

Merge with `gh pr merge <n> --merge --auto`, right after opening the pull
request. GitHub then merges it by itself when the check turns green. Without
`--auto`, `gh` refuses while the check is still running and suggests `--admin`.
Don't use `--admin`: nothing needs skipping, the pull request is only early.

Run `make check` before opening a pull request; it is what CI runs.
