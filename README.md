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
| `apps/desktop` | Tauri shell and React UI (also the mobile target) |
| `tests/bdd` | BDD scenarios for the core journeys |

How the pieces fit, and how to add a feature: [docs/architecture.md](docs/architecture.md).
