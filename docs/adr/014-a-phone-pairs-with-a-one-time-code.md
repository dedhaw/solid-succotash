# ADR-014: A phone pairs with a one-time code

**Status:** Proposed
**Date:** 2026-12-31
**Decision makers:** Waiting for dedhaw
**Related:** [ADR-002](002-token-on-every-api-request.md), which this changes in one point, [ADR-005](005-the-phone-runs-no-daemon.md), [ADR-008](008-native-access-through-narrow-commands.md), [ADR-013](013-the-phone-keeps-tokens-in-the-keychain.md)

## Context

A phone needs a daemon's address and token. Typing 32 random characters on a
phone is slow and goes wrong. A QR code solves that, but a QR code can be
photographed, and stays readable in a screenshot or a shared screen. The
daemon's token does not expire: on loopback it is the same after every restart
(ADR-002).

## Decision

The QR code holds the daemon's address and a one-time code, never the token.

1. A client that has the token asks for a code: `POST /api/pair`. The code has
   122 random bits, works for two minutes and works once. There is one at a
   time, in memory only.
2. The Machines page shows it as a QR code after a click. It hides when it was
   used, has expired, or the page closes.
3. The QR code is a link, `workspace://pair?url=…&code=…`. The iPhone's Camera
   app opens Workspace with it. Workspace can also scan it itself.
4. The phone shows the address and asks. Until the person agrees it sends
   nothing.
5. The phone sends the code to `POST /pair/claim` and gets the daemon's token,
   which it keeps as in ADR-013.

`POST /pair/claim` needs no token. It is the second such route after `/health`,
and changes the rule in ADR-002 that every other route is behind the token.

## Consequences

### Positive
- A picture of the code is worthless after two minutes, or once it was used.
- The person at the computer sees that a code was used. If it was not by their
  phone, they know to change the token.

### Negative
- For two minutes, whoever has the code and can reach the daemon can get the
  token, and with it the machine.
- Every device still gets the same token. One phone cannot be locked out
  without a new token for all.
- The claim travels over plain HTTP like every request. The VPN encrypts it. On
  a network without one it can be read.
- iOS lets any app register the `workspace` scheme. Another app that does could
  receive the link. A universal link would prevent this, but needs a domain and
  an Apple account.
- The daemon built into the desktop app listens on loopback only, so it cannot
  be paired with. The page says which command to run instead.

### Rules
- Only `/health` and `POST /pair/claim` may be outside `/api`.
- The code MUST NOT be in the path or query of a request, which are logged, nor
  in any log.
- A QR code MUST NOT hold the daemon's token.
- A pairing link MUST NOT connect, or send anything, before the person has seen
  the address and agreed.
- A wrong code MUST NOT use up the right one.

## Enforced by

- `crates/daemon/src/routes/pair.rs`: `a_code_works_once`,
  `a_code_stops_working`.
- `crates/daemon/tests/api.rs`: `a_phone_trades_a_code_for_the_token_once`.
- `crates/daemon/tests/binary.rs`: `a_pairing_code_and_a_token_are_not_written_to_a_log`.
- `packages/ui/src/features/network/PairCode.test.tsx` and
  `packages/ui/src/features/mobile/PairScreen.test.tsx`.

## Alternatives considered

- **The token in the QR code:** no daemon change, but a screenshot of it opens
  the machine for good.
- **A token for each device, which can be taken back:** better, and this leaves
  room for it: the claim would return another token. It needs a list of devices
  on disk and a page to manage it.
- **Confirming a number on both screens:** safer against a photographed code.
  It adds a step, and the code is short-lived already.

## References

- [Machines](../features/network.md), "Pair a phone", and
  [Mobile](../features/mobile.md)
- [#187](https://github.com/dedhaw/solid-succotash/issues/187)

## Amendment (2027-01-01)

The daemon built into the desktop app can be paired with once "Let your phone
connect" is on ([ADR-028](028-the-mac-app-lets-a-phone-in-when-asked.md)).
The code is then traded for the token of those addresses, not for the one the
app's windows have. "Copy link" puts the link, with the code in it, on the
clipboard, for a simulator that has no camera. It works as long as the code.
