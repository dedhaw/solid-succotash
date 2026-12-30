# Workspace

One app for running coding agents across git worktrees: see which agent is in
which worktree, with an editor, terminal and browser beside it. Mac first,
mobile next. It reaches other machines over any mesh VPN (Tailscale, ZeroTier,
NetBird) and tells you when an agent is done.

Status: every planned feature is in the Mac app: worktrees, agents, terminal,
editor, browser, diagrams, models, network, notifications, relay and pop-out
windows. Mobile builds from the same UI but needs setup first (see
[docs/features/mobile.md](docs/features/mobile.md)). Each feature, with its
known gaps, is described in [docs/features/](docs/features/).

## Quick start

    make setup       # once
    make run-local   # the desktop app
    make check       # what CI runs on a pull request

`make run-local` opens the desktop app with a daemon embedded in it and hot
reload for the UI; nothing else needs to be running.

To use the UI in a browser instead, run the daemon and the UI side by side:

    make daemon      # the headless daemon on 127.0.0.1:7433
    make dev-web     # the UI at http://localhost:1420

`make check` leaves out the slow tests and the desktop shell (the Tauri
crate), as CI does on a pull request. `make check-all` runs those too; use it
when you change `apps/desktop/src-tauri` or before a release.

Run `make` (or `just`) to list every command.

To use a machine remotely, run the daemon there and point the app at it:

    WORKSPACE_TOKEN=<secret> cargo run -p workspace-daemon -- --host <mesh-ip>

## Layout

| Path | What |
|---|---|
| `crates/protocol` | Wire types shared by daemon, relay and clients |
| `crates/core` | Domain logic, one module per feature |
| `crates/daemon` | `workspaced`: HTTP + WebSocket API over core |
| `crates/relay` | `workspace-relay`: lets cloud agents reach a daemon |
| `apps/desktop` | Tauri shell and React UI (also the mobile target) |

How the pieces fit, and how to add a feature: [docs/architecture.md](docs/architecture.md).
