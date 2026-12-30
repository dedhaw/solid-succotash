# Workspace

One app for running coding agents across git worktrees: see which agent is in
which worktree, with an editor, terminal and browser beside it. Mac first,
mobile next. It reaches other machines over any mesh VPN (Tailscale, ZeroTier,
NetBird) and tells you when an agent is done.

Status: foundations. Most panels are placeholders until their feature lands.

## Quick start

    make setup       # once
    make run-local   # the desktop app
    make check       # what CI runs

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
