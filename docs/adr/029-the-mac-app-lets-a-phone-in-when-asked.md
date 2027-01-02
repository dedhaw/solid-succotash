# ADR-029: The Mac app lets a phone in, once it is switched on

**Status:** Proposed
**Date:** 2027-01-01
**Decision makers:** Waiting for dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md), [ADR-002](002-token-on-every-api-request.md), [ADR-005](005-the-phone-runs-no-daemon.md), [ADR-008](008-native-access-through-narrow-commands.md), [ADR-014](014-a-phone-pairs-with-a-one-time-code.md), [ADR-019](019-one-daemon-owns-a-data-directory.md)

## Context

The phone is a remote control for a daemon (ADR-005). The one inside the Mac app
listens on loopback, on a random port, with a token that is new at every launch,
so a phone could not reach it. The advice was to run `workspaced` beside the
app. That daemon has other data, because one daemon owns a data directory
(ADR-019), so the phone showed nothing of what is open on the Mac.

## Decision

The Mac app has a switch, "Let your phone connect". It is off until the user
switches it on, and is remembered.

While it is on, the same `Core` is also served

- on each address that a mesh VPN which is up reports for this machine, and on
  127.0.0.1 for the iPhone simulator;
- on port 7433 or the next free one up to 7443, which is remembered;
- with a token of its own, kept in `<data dir>/daemon-token`.

A phone gets that token by pairing (ADR-014). Switching off closes the listeners
and every connection made through them, WebSockets too.

The switch is a route of the daemon, `/api/network/phone`, not a native command.
Only the app's own windows have it.

## Consequences

### Positive
- The phone shows what is open in the Mac app, with no second daemon.
- A saved machine on a phone stays valid when the app or the Mac restarts.

### Negative
- While it is on, whoever is on the VPN and has the token can run commands on
  the Mac. The token does not expire, and all phones have the same one.
- The connection is plain HTTP. The VPN encrypts it.
- It trusts the VPN's tool to say which addresses are the VPN's.
- The phone is cut off while the app is not running.
- If another program takes the remembered port, the port changes, and the
  address on the phone has to be entered or paired again.
- Each half minute the VPNs' tools are asked, while it is on.

### Rules
- Nothing MUST listen beyond loopback before the user switched it on.
- It MUST NOT listen on an unspecified address (`0.0.0.0`, `::`), nor on one
  that no VPN reported, except 127.0.0.1.
- It MUST NOT listen without a token, and MUST NOT accept the token of the
  app's windows there.
- The token MUST NOT be in a log, nor in an answer other than that of
  `POST /pair/claim`.
- A phone MUST NOT be offered the switch, and neither must a client of
  `workspaced`.
- A port that is taken, or a token that cannot be saved, MUST NOT stop the app
  from starting.

## Enforced by

- `crates/daemon/tests/phone.rs`, with a made-up VPN.
- `crates/daemon/src/phone.rs`:
  `only_loopback_and_what_a_vpn_reports_is_listened_on`.
- `crates/daemon/tests/binary.rs`:
  `a_pairing_code_and_a_token_are_not_written_to_a_log`.
- `apps/desktop/src-tauri/src/lib.rs`:
  `the_embedded_daemon_offers_phone_access_and_has_it_off`.
- `packages/ui/src/features/network/PhoneAccess.test.tsx`.

## Alternatives considered

- **`workspaced` beside the app:** what was there. It has other data.
- **The app as a client of a `workspaced` that always runs:** one daemon for
  both, and it would outlive the app. It changes how the app is installed,
  started and updated, which is a decision of its own.
- **The random port and the token of each launch:** every restart would cut off
  the phone.
- **All interfaces:** simpler, and no VPN would have to be watched. It opens the
  Mac to every network it joins.
- **On by default:** it opens a way to run commands that nobody asked for.

## References

- [Machines](../features/network.md), "Let your phone connect to the Mac app",
  and [Mobile](../features/mobile.md)
