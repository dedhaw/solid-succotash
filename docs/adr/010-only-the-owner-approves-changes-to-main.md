# ADR-010: Only the owner approves changes to main

**Status:** Superseded by [ADR-023](023-write-access-is-what-guards-main.md)
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-009](009-test-tiers-and-what-ci-runs.md)

## Context

The repository is public, so anyone can open a pull request. `main` already
needed a pull request and a green check, but no approval, so anyone later given
write access could have merged their own work.

## Decision

A change reaches `main` only when @dedhaw approves it, or merges it as an admin.

Two sets of rules do this. Branch protection holds for everyone, admins
included: a pull request and a green `All checks passed`. A ruleset adds an
approving review from a code owner, and lets repository admins skip that review
on a pull request.

Admins can skip it because GitHub does not let anyone approve their own pull
request. Without that, the owner could not merge their own work.

## Consequences

### Positive
- Write access alone is not enough to change `main`.
- The owner can still merge alone, and cannot skip CI by doing so.

### Negative
- AI coworkers use the owner's GitHub account, so to GitHub they are the owner.
  These rules do not hold them back.
- Making someone else an admin gives them the same power.

### Rules
- `.github/CODEOWNERS` MUST name only people who may approve changes to `main`.
- Changes to the rules MUST be made in `.github/` and applied with
  `make protect-main`, not by hand on GitHub.
- `gh pr merge --admin` MUST be used only on a finished pull request whose
  checks have passed.

## Enforced by

- `.github/branch-protection.json` and `.github/ruleset-main.json`, on GitHub.
- Review only for keeping GitHub's settings equal to those files.

## Alternatives considered

- **Require a review in branch protection:** it applies to admins too, so the
  owner could merge nothing of their own. Exempting admins there would also let
  them skip CI.

## References

- [Architecture](../architecture.md), "Merging to main"
- [#175](https://github.com/dedhaw/solid-succotash/pull/175)
