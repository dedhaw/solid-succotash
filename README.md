# Workspace

One app for running coding agents across git worktrees: see which agent is in
which worktree, with an editor, terminal and browser beside it. Mac first,
mobile next. It reaches other machines over any mesh VPN (Tailscale, ZeroTier,
NetBird) and tells you when an agent is done.

Status: every planned feature is in the Mac app: worktrees, agents, terminal,
editor, browser, diagrams, models, network, notifications, relay and pop-out
windows. The iPhone app is the same UI and runs in the simulator with
`make ios-init` and `make ios-sim` (see
[docs/features/mobile.md](docs/features/mobile.md)). Each feature, with its
known gaps, is described in [docs/features/](docs/features/).

## Quick start

    make setup       # once
    make run-local   # the desktop app
    make check       # what CI runs on a pull request

`make release` builds the Mac installer (Apple Silicon) and the files installed
apps update from; see [docs/features/updates.md](docs/features/updates.md).

`make run-local` opens the desktop app with a daemon embedded in it and hot
reload for the UI; nothing else needs to be running.

`make run-local-rerun` does the same from a checkout of `main` and keeps it
current: every 30 seconds (`INTERVAL=10` to change it) it looks at
`origin/main`, and when there are new commits it stops the app, fast-forwards
the checkout, runs `npm ci` if the lockfile changed, and starts the app again.
It never touches a checkout that is on another branch or has uncommitted
changes; it says so and keeps running what it has.

To use the UI in a browser instead, run the daemon and the UI side by side:

    make daemon      # the headless daemon on 127.0.0.1:7433
    make dev-web     # the UI at http://localhost:1420

The daemon shows a token when it starts, and the UI asks for it the first time.
It stays the same across restarts. Set `WORKSPACE_TOKEN` to choose your own.

`make check` leaves out the slow tests and the app shells (the Tauri
crates), as CI does on a pull request. `make check-all` runs those too; use it
when you change `apps/*/src-tauri` or before a release.

Run `make` (or `just`) to list every command.

To use a machine remotely, run the daemon there and point the app at it:

    WORKSPACE_TOKEN=<secret> cargo run -p workspace-daemon -- --host <mesh-ip>

## BDD scenarios

`tests/bdd/` holds the core user journeys as Gherkin scenarios, run with
[Attest](https://github.com/sageox/attest): the real UI in a real browser
against a real daemon, one microVM per scenario.

    make bdd          # about half a minute
    make bdd-report   # open the last run's report

Once per machine: `brew install superhq-ai/tap/shuru`, then
`node_modules/@sageox/attest/scripts/attest-base/build.sh` to build the base
image. CI does not run this suite (GitHub's runners have no microVM), so run
it locally. Details: [tests/bdd/README.md](tests/bdd/README.md); adding a
scenario: [tests/bdd/CONTRIBUTING.md](tests/bdd/CONTRIBUTING.md).

## Layout

| Path | What |
|---|---|
| `crates/protocol` | Wire types shared by daemon, relay and clients |
| `crates/core` | Domain logic, one module per feature |
| `crates/daemon` | `workspaced`: HTTP + WebSocket API over core |
| `crates/relay` | `workspace-relay`: lets cloud agents reach a daemon |
| `apps/desktop` | The Mac app: its Tauri shell, with the daemon in it, and entry point |
| `apps/mobile` | The iPhone app: its Tauri shell and entry point |
| `packages/ui` | The React UI both apps show |
| `tests/bdd` | BDD scenarios for the core journeys |

How the pieces fit, and how to add a feature: [docs/architecture.md](docs/architecture.md).
