# ADR-002: Every API request needs a token, on loopback too

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md), [ADR-014](014-a-phone-pairs-with-a-one-time-code.md) (proposes one more route without the token)

## Context

Whoever can call `/api` can run commands on the machine: `POST /api/terminal`
starts a program.

At first the daemon needed a token only when it listened on an address other
than loopback. But any web page the user visits can send requests to loopback,
so a daemon started there without a token let every site run commands. The
desktop app was not affected, because its embedded daemon always had a token.

## Decision

There is always a token, and everything under `/api` requires it.

- Without a token, `workspaced` refuses to listen on any address other than
  loopback.
- On loopback without one, it makes a token and keeps it in
  `<data dir>/daemon-token`, readable only by the user. The token stays the
  same across restarts.
- The desktop app makes a new token for its embedded daemon at every launch.

Clients send `Authorization: Bearer <token>`. A `?token=` query parameter also
works. It is there for WebSockets, where a browser cannot set headers.

## Consequences

### Positive
- A web page cannot use the daemon just because it can reach it.
- Authentication never uses cookies, so the daemon can answer any origin
  without lending a page the user's access.

### Negative
- The UI in a browser asks for the token the first time, and local scripts have
  to send it.

### Rules
- Every route except `/health` MUST be mounted under `/api`, behind the token
  check.
- `app(core, None)` turns the check off. It MUST be used in tests only.
- The token MUST NOT be written to a log.
- Authentication MUST NOT move to cookies while any origin is allowed.

## Enforced by

- `require_token` in `crates/daemon/src/auth.rs`, layered over the whole API
  router in `crates/daemon/src/lib.rs`. Unknown paths need the token too.
- `crates/daemon/tests/api.rs`: `every_route_rejects_a_missing_or_wrong_token`.
- `crates/daemon/tests/binary.rs`:
  `it_refuses_to_listen_off_loopback_without_a_token`,
  `without_a_token_on_loopback_it_makes_one_and_keeps_it` and
  `the_token_it_makes_is_not_written_to_a_log`.
- `apps/desktop/src-tauri/src/lib.rs`:
  `only_the_token_of_this_launch_opens_the_daemon`.

## Alternatives considered

Trusting loopback was the first design. It was dropped for the reason under
Context.

## References

- [Architecture](../architecture.md), [Machines](../features/network.md)
- [#1](https://github.com/dedhaw/solid-succotash/pull/1) the first rule,
  [#144](https://github.com/dedhaw/solid-succotash/pull/144) a token on loopback
  too

## Amendment (2027-01-01)

Where the desktop app lets a phone connect, its daemon has a second token, kept
like that of `workspaced`, for the addresses it opens for that
([ADR-029](029-the-mac-app-lets-a-phone-in-when-asked.md)).
