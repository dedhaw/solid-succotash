# ADR-003: A feature is one slot in each layer

**Status:** Accepted
**Date:** 2026-12-30
**Decision makers:** dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md)

## Context

The first eleven feature pull requests were built in parallel on top of one
scaffold. Without a fixed place for each feature they would all have edited the
same shared files and lockfiles.

## Decision

A feature has at most one slot in each layer, under the same name where it can:

| Layer | Place |
|---|---|
| Wire types | `crates/protocol/src/<feature>.rs` |
| Logic | `crates/core/src/<feature>/` |
| HTTP | `crates/daemon/src/routes/<feature>.rs` |
| UI | `apps/desktop/src/features/<feature>/` |
| Native | `apps/desktop/src-tauri/src/features/<feature>.rs` |

A feature uses only the layers it needs. Shared files wire the slots together.
Features talk through contracts, such as `Spawner` and the event bus, not
through each other's internals.

## Consequences

### Positive
- Features can be built in parallel with few conflicts.
- You can tell from a feature's name where its code is.
- CI can pick the Rust tests for a change from the slot it touches.

### Negative
- The slot is not the real dependency graph. A change to `terminal` does not
  run the `agents` tests on a pull request, although agents start processes
  through it. The full run on `main` covers that.
- Adding a slot means editing the shared files once, and `FEATURES` in
  `scripts/affected.sh`.

### Rules
- A change to one feature SHOULD stay inside its slots.
- A feature MUST NOT reach into another feature's internals. Use what it offers
  to others, or add a contract.
- A new event MUST get a row in the event table in `docs/architecture.md`.
- A new Rust slot MUST be added to `FEATURES` in `scripts/affected.sh`.

## Enforced by

- `scripts/affected.sh` maps slots to tests, and `scripts/affected.test.sh`
  checks that mapping in CI. Changes to a slot missing from `FEATURES` run every
  Rust test, so forgetting it is slow but safe.
- Review only for the rest: no check stops one feature from using another's
  internals.

## Alternatives considered

None are recorded.

## References

- [Architecture](../architecture.md), "A feature is one slot in each layer"
- [#1](https://github.com/dedhaw/solid-succotash/pull/1) the slots,
  [#32](https://github.com/dedhaw/solid-succotash/pull/32) tests picked by slot

## Amendment (2026-12-31)

The iPhone app has a project of its own
([ADR-022](022-the-iphone-app-has-its-own-project.md)). A native slot that only a
phone has is `apps/mobile/src-tauri/src/features/<feature>.rs`.
