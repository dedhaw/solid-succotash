# Architecture

The daemon is the product; windows are views of it.

    desktop app ─┐
    mobile app  ─┼─ HTTP + WebSocket, token auth ─→ daemon (workspaced) ─→ core services
    cloud agent ─┘   (direct, over a mesh VPN,
                      or through the relay)

- **Daemon** (`crates/daemon`): one per machine. Owns everything with a
  lifetime: worktrees, agent sessions, terminals, file access, the event bus.
  It runs headless on a remote machine, or embedded in the desktop app on a
  random loopback port with a per-launch token.
- **Core** (`crates/core`): the logic. `Core` holds one `Service` per feature.
- **Clients** (`apps/desktop`): talk to a daemon only through
  `src/lib/daemon.ts` (`api()`, `wsUrl()`) and `src/lib/events.ts`
  (`subscribe()`). A client behaves the same whether the daemon is embedded or
  on another machine, which is what makes mobile and remote work.

The daemon listens on loopback by default and refuses any other address
without a token. Everything under `/api` requires the token.

## A feature is one slot in each layer

| Layer | File | Contract |
|---|---|---|
| Wire types | `crates/protocol/src/<feature>.rs` | serde structs |
| Logic | `crates/core/src/<feature>/` | `Service::new(ctx)`, held by `Core` |
| HTTP | `crates/daemon/src/routes/<feature>.rs` | `router()`, mounted at `/api/<feature>` |
| UI | `apps/desktop/src/features/<feature>/` | default-exports a `FeatureDef` (or array) |
| Native | `apps/desktop/src-tauri/src/features/<feature>.rs` | `<feature>_cmd(action, args)` |

Slots are: `worktrees`, `terminal`, `agents`, `fs` (UI: `editor`), `network`,
`notify` (UI: `notifications`), `models`, `relay`, plus UI/native-only
`browser`, `windows`, `mobile`, `diagrams`.

Shared files (`lib.rs`, `routes/mod.rs`, `registry.ts`, `App.tsx`, `store.ts`,
`Cargo.toml`, `package.json`) already wire every slot. A feature should not
need to edit them; that is what lets features be built in parallel. Every
dependency a feature is expected to need is already declared, so lockfiles stay
unchanged.

## Features talk through contracts, not each other's internals

- **Starting a process**: `core::Spawner::spawn(SpawnRequest)` returns a
  terminal id. `terminal::Service` implements it; `agents::Service` receives it.
- **Events**: `ctx.events.publish(topic, kind, payload)`. Clients receive every
  event on `GET /api/events`.
- **UI shared state**: `useShell` in `src/app/store.ts` (`activeWorktree`,
  `activeMain`, settings).
- **Pop-out windows**: load `index.html?view=<featureId>[&widget=1]`; `App`
  renders that as a single panel.

### Event contract

| topic | kind | payload |
|---|---|---|
| `terminal` | `created` | `{ id, title, cwd }` |
| `terminal` | `exited` | `{ id, exit_code }` (`exit_code` null if killed) |
| `agents` | `started` | `{ id, provider, worktree, terminal_id }` |
| `agents` | `finished` | `{ id, provider, worktree, exit_code }` |
| `worktrees` | `changed` | `{ repo }` |
| `notify` | `notification` | `{ id, title, body, level, source }` |

A feature that adds an event adds a row here.

## Tests

- Rust: unit tests beside the code; daemon route tests in
  `crates/daemon/tests/<feature>.rs`, driving `workspace_daemon::app()`.
- UI: Vitest + Testing Library, beside the component (`*.test.tsx`).
- Desktop shell: unit tests beside the code in `apps/desktop/src-tauri`. Plain
  `cargo test` skips that crate (it is not a default workspace member), and CI
  only checks it on macOS after a merge. If you touch it, run
  `make test-desktop`, which builds the UI first.
- `make check` runs everything CI runs on a pull request. `make check-all`
  adds the slow tests and the desktop shell: everything CI runs anywhere.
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

## Merging to main

`main` is protected. The rules live in `.github/branch-protection.json` and are
applied with `make protect-main`:

- Every change arrives through a pull request. Nobody pushes to `main`
  directly, admins included.
- The pull request's `All checks passed` check must succeed first. That check
  passes only when the Rust and UI jobs in `.github/workflows/ci.yml` pass.
- No approval is required, and force pushes and deleting `main` are blocked.

Run `make check` before opening a pull request; it is what CI runs.
