# ADR-005: The phone runs no daemon

**Status:** Accepted
**Date:** 2026-12-30
**Decision makers:** dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md), [ADR-002](002-token-on-every-api-request.md)

## Context

The phone app is the same React UI and the same Tauri project as the desktop
app. On the desktop that project embeds a daemon. It had to be settled what the
phone build does.

## Decision

On a phone or tablet, Workspace is a remote control for a daemon on another
machine, reached over the user's mesh VPN. The mobile build contains no daemon.

The docs state this choice, but the reason for it is not recorded. What is
recorded is an effect: crates such as `portable-pty` are never built for
phones.

## Consequences

### Positive
- There is one UI and one API. A phone is one more client of a remote daemon.
- The mobile build leaves out `workspace-core` and `workspace-daemon`.

### Negative
- The phone app can do nothing until it reaches a daemon. It needs an address, a
  token and usually a VPN.
- The daemon embedded in the desktop app listens on loopback with a random port,
  so a phone cannot reach it directly. The user runs `workspaced` for that.
- What acts on the computer the window is on, such as the folder dialog, is not
  available on a phone.

### Rules
- Mobile builds MUST NOT depend on `workspace-core` or `workspace-daemon`.
- The UI MUST work when there is no embedded daemon, and ask which one to use.
- A connection MUST be checked, token included, before it replaces the saved
  one.

## Enforced by

- `apps/desktop/src-tauri/Cargo.toml`: both crates are dependencies only when
  the target is neither iOS nor Android.
- `apps/desktop/src-tauri/src/lib.rs`: the daemon starts under
  `#[cfg(desktop)]`, and `daemon_info` fails when there is none.
- `packages/ui/src/features/mobile/ConnectScreen.test.tsx`.
- CI does not build for iOS or Android, so nothing there catches a mobile build
  that breaks.

## Alternatives considered

None are recorded.

## References

- [Mobile](../features/mobile.md), [Machines](../features/network.md)
- [#5](https://github.com/dedhaw/solid-succotash/pull/5) mobile groundwork

## Amendment (2026-12-31)

The phone app is no longer the desktop app's Tauri project: it is `apps/mobile`
([ADR-022](022-the-iphone-app-has-its-own-project.md)). Its `Cargo.toml` does not
name `workspace-core` or `workspace-daemon`, which
`the_phone_app_has_no_daemon` in `apps/mobile/src-tauri/src/lib.rs` checks, and
its `daemon_info` always fails (`features/not_here.rs`).

## Amendment (2027-01-01)

A phone can reach the daemon embedded in the desktop app once the user switched
that on ([ADR-028](028-the-mac-app-lets-a-phone-in-when-asked.md)).
It needs no `workspaced` beside the app.
