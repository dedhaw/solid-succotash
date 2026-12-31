# ADR-013: The phone keeps daemon tokens in the Keychain

**Status:** Proposed
**Date:** 2026-12-31
**Decision makers:** Waiting for dedhaw
**Related:** [ADR-002](002-token-on-every-api-request.md), [ADR-005](005-the-phone-runs-no-daemon.md), [ADR-008](008-native-access-through-narrow-commands.md)

## Context

Whoever has a daemon's token can run commands on its machine (ADR-002). A phone
always needs one, for a daemon on another machine (ADR-005), and it kept it in
`localStorage`: a plain file in the app's folder, which is also in backups of
the phone. A phone is lost more easily than a computer.

## Decision

On iOS and iPadOS tokens are in the Keychain. `localStorage` keeps the address
and name of a machine, and never its token.

- The UI reaches the Keychain through one command, `secrets_cmd`, with two
  actions: `load` all tokens, and `save` all tokens. They are one Keychain
  entry, by daemon address.
- The entry can be read only while the device is unlocked, and is never copied
  to another device, by a backup or by iCloud.
- At launch, a token found in `localStorage` moves to the Keychain. It is taken
  out of `localStorage` only after the Keychain has it.
- At launch, a token that belongs to no saved address is deleted. The Keychain
  outlives an app that was deleted; `localStorage` does not.
- If the Keychain cannot be written, the token is not saved anywhere. The app
  works until it is closed, and then asks again.

Other devices are as before: the token is in the `localStorage` record. That is
a browser tab, which has no better place, the desktop app, and Android, for
which no build exists yet.

## Consequences

### Positive
- A copy of the app's folder, or of a backup restored to another phone, has no
  token in it.

### Negative
- The web page still holds the tokens in memory while it runs, because it makes
  the requests. This protects a token at rest, not from code in the page.
- A phone that is replaced has to be given the token again.
- `localStorage` is a database file. A token that was moved out may stay in its
  unused space for a while. Give the daemon a new token if that matters.
- Two places can now disagree. The address in `localStorage` decides, and the
  token follows it.

### Rules
- A token MUST be read and written through `apps/desktop/src/lib/secrets.ts`.
- On iOS a token MUST NOT be written to `localStorage`, also not when the
  Keychain fails.
- `secrets_cmd` MUST NOT put an address or a token in an error or a log.
- An Android build MUST get a store of its own (the Keystore) in `secrets_cmd`
  before it is given to anyone.

## Enforced by

- `apps/desktop/src/lib/secrets.test.ts`, against a fake Keychain.
- `apps/desktop/src-tauri/src/features/secrets.rs`:
  `what_is_refused_is_not_repeated`.
- Review only for the Keychain calls themselves. CI builds no iOS app.

## Alternatives considered

- **A plugin for secure storage:** it would give the page a general store with
  permissions of its own. Two actions do what is needed (ADR-008).
- **One Keychain entry per machine:** saving would be several steps, and the
  entries of a deleted app would have to be searched for.
- **Requests made in Rust, so the page never has the token:** safer, but every
  request, WebSocket and terminal would go through a second transport.
- **The desktop app's tokens too:** left for a decision of its own. Its built-in
  daemon has a new token at every launch, which is never stored.

## References

- [Machines](../features/network.md), "Where tokens are kept", and
  [Mobile](../features/mobile.md)

## Amendment (2026-12-31)

The Keychain side of `secrets_cmd`, with its test, is now in
`apps/mobile/src-tauri/src/features/secrets.rs`
([ADR-022](022-the-iphone-app-has-its-own-project.md)). The Mac app's answers
`null`, as before.
