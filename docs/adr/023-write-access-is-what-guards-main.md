# ADR-023: Write access is what guards main, not a review

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-010](010-only-the-owner-approves-changes-to-main.md), which
this supersedes; [ADR-009](009-test-tiers-and-what-ci-runs.md)

## Context

[ADR-010](010-only-the-owner-approves-changes-to-main.md) added a ruleset that
asks for a code owner's review on every pull request to `main`. GitHub does not
let anyone approve their own pull request, so the owner's own pull requests,
and those of the AI coworkers that use the owner's account, could merge only
with `gh pr merge --admin`. The coworkers' permission check refuses that
command, so every finished pull request waited for the owner to merge it by
hand. The owner asked that their pull requests merge with nothing more to do.

@dedhaw is the only account with write access. Nobody else can merge anything,
with or without the review rule.

## Decision

`main` needs a pull request and a green `All checks passed`, for everyone,
admins included. It needs no review. The ruleset and `.github/CODEOWNERS` are
removed.

Who may change `main` is decided by who has write access. When the owner
merges someone else's pull request, the merge is the approval.

## Consequences

### Positive
- A finished pull request from the owner or their AI coworkers merges by
  itself when CI turns green, after `gh pr merge <n> --merge --auto`.
- Nobody needs `--admin`, so nothing skips a rule.
- One set of rules instead of two.

### Negative
- Anyone later given write access can merge their own work without the owner
  seeing it.
- AI coworkers merge without a person reading the change. That was already
  true with `--admin`; CI is the only gate.

### Rules
- Write access MUST NOT be given to anyone who should not merge to `main` on
  their own. Before it is, a review rule MUST come back, in a new ADR.
- Changes to the rules MUST be made in `.github/` and applied with
  `make protect-main`, not by hand on GitHub.
- `gh pr merge --admin` MUST NOT be used. While the check is still running,
  `gh pr merge` refuses and suggests it; the answer is `--auto`.

## Enforced by

- `.github/branch-protection.json`, on GitHub.
- Review only for the list of collaborators, and for keeping GitHub's settings
  equal to that file.

## Alternatives considered

- **Keep the review and allow `--admin` for AI coworkers:** every agent would
  hold a command that skips a rule, and the rule would stop nobody who can
  merge today.
- **A required check that passes when the author is the owner or the owner
  approved:** keeps a review for other people's pull requests. Turned down
  because someone with write access can push a workflow that reports the same
  check name, and nobody else has write access now.

## References

- [Architecture](../architecture.md), "Merging to main"
- [#175](https://github.com/dedhaw/solid-succotash/pull/175) added the review
