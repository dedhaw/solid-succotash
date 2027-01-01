# ADR-009: Test tiers and what CI runs

**Status:** Accepted
**Date:** 2026-12-30
**Decision makers:** dedhaw
**Related:** [ADR-003](003-one-feature-one-slot-per-layer.md)

## Context

Pull requests have to stay quick. The tests themselves took seconds; most of
the time went to compiling and to waiting for macOS runners, which are scarce.

## Decision

Tests come in two tiers, and a pull request runs only what its change needs.

| When | What runs |
|---|---|
| Pull request | Fast tests picked by `scripts/affected.sh`, plus format, lint and types for each side that changed. Linux only |
| Push to `main` | The whole fast suite, and the desktop shell on macOS |
| Version tag, release, or by hand | Everything, slow tests included. Rust runs on Linux and macOS |

A test is slow if it takes more than about half a second on a laptop or waits on
a real timer. Rust marks it `#[ignore = "slow"]`. The UI names its file
`*.slow.test.ts` or `*.slow.test.tsx`.

Pull requests are gated by one check, `All checks passed`, so jobs can be added
or renamed without changing the rule that requires it.

## Consequences

### Positive
- A pull request that touches one feature runs that feature's tests, and one
  that touches only docs runs none.
- `make check` runs the commands a pull request can run, and `make check-all`
  everything CI runs anywhere.

### Negative
- Some breaks show only after a merge: a change that breaks a feature it does not
  touch, and anything in the desktop shell.
- A slow test can stay broken until the next production run.
- BDD scenarios (`make bdd`) need a microVM. CI does not run them at all.

### Rules
- A slow test MUST be marked as slow.
- Every feature SHOULD keep at least one fast test of its main path.
- A `cargo` or `npm` command in a workflow MUST also run in `make check` or
  `make check-all`.
- Whoever changes `apps/desktop/src-tauri` MUST run `make test-desktop`, and for
  `apps/mobile/src-tauri` `make test-mobile`, because the pull request will not.
- A deploy step, when there is one, MUST wait for the jobs in
  `.github/workflows/production.yml`.

## Enforced by

- `.github/workflows/ci.yml` and `.github/workflows/production.yml`.
- `scripts/affected.test.sh` checks the selection rules. CI runs it before it
  uses them.
- `scripts/ci-guard.sh` fails when CI runs a command that the make targets do
  not.
- Review only for marking slow tests and for running `make test-desktop`.

## Alternatives considered

- **CI calls make targets instead of its own commands:** tried in
  [#17](https://github.com/dedhaw/solid-succotash/pull/17) and dropped. Comparing
  the commands was a smaller change to workflows that had just been rewritten.

## References

- [Architecture](../architecture.md), "Tests"
- [#25](https://github.com/dedhaw/solid-succotash/pull/25) the two tiers,
  [#28](https://github.com/dedhaw/solid-succotash/pull/28) the single check,
  [#32](https://github.com/dedhaw/solid-succotash/pull/32) only the tests a
  change needs

## Amendment (2026-12-31)

The iPhone app has two suites of its own
([their README](../../apps/mobile/e2e/README.md)):

- `make test-phone`, its UI in WebKit against a real daemon, runs on a push to
  `main` and in `production.yml`, and is part of `make check-all`. Not on a pull
  request: it has to compile the daemon and takes minutes. Whoever changes the
  phone's layout MUST run it.
- `make test-sim`, the built app in a simulator, runs on a Mac by hand only.
