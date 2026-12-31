# ADR-001: The daemon owns everything with a lifetime; windows are views

**Status:** Accepted
**Date:** 2026-12-30
**Decision makers:** dedhaw
**Related:** [ADR-002](002-token-on-every-api-request.md), [ADR-003](003-one-feature-one-slot-per-layer.md)

## Context

Workspace runs coding agents across git worktrees. The same work has to be
reachable from the desktop app, a phone, another machine and a cloud agent.
Terminals and agents also have to outlive the window that started them.

## Decision

One daemon per machine owns everything with a lifetime: worktrees, agent
sessions, terminals, file access and the event bus. Clients are views of it.

The daemon runs headless as `workspaced`, or embedded in the desktop app. The
desktop app uses its embedded daemon over the same HTTP and WebSocket API that
a remote client uses.

## Consequences

### Positive
- A client behaves the same whether the daemon is embedded or on another
  machine. That is what makes mobile and remote use possible.
- On macOS, closing the main window leaves agents and terminals running.
- Several windows can show the same work, because none of them owns it.

### Negative
- Anything two windows share has to go through the daemon and its events. The
  selected worktree is a deliberate exception (see `docs/features/windows.md`).
- The embedded daemon lives inside the desktop app, so quitting the app ends
  the processes it runs. Terminals and agents are restored at the next start.
- Events published while a client is disconnected are not replayed. A client
  has to fetch again when it reconnects.

### Rules
- State or a process that must outlive a window MUST live in the daemon.
- Clients MUST reach the daemon through its API, also when it is embedded.
- UI code SHOULD use `api()`, `wsUrl()` and `subscribe()`. Code that needs
  something they don't offer, such as an upload, still talks to the daemon's
  API.
- A panel that mirrors daemon state MUST fetch again on `connection`/`open`.

## Enforced by

- `apps/desktop/src-tauri/src/lib.rs` starts the embedded daemon on a loopback
  port and gives the UI only its URL and token.
- `Core::shutdown()` in `crates/core/src/lib.rs`, with the test
  `after_shutdown_what_was_running_is_there_at_the_next_start`. `Core::quit()`
  calls it, waits until the agents of chats have ended their commands, and
  takes 3 seconds at most.
- Review only: nothing stops UI code from keeping state it should not.

## Alternatives considered

None are recorded.

## References

- [Architecture](../architecture.md), [Windows](../features/windows.md)
- [#1](https://github.com/dedhaw/solid-succotash/pull/1) the scaffold,
  [#19](https://github.com/dedhaw/solid-succotash/pull/19) closing the window
  keeps agents running,
  [#70](https://github.com/dedhaw/solid-succotash/pull/70) and
  [#73](https://github.com/dedhaw/solid-succotash/pull/73) terminals and chats
  survive a restart
