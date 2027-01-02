# Architecture Decision Records (ADR)

Decisions that shape this codebase, one per file, in the format proposed by
Michael Nygard. The other docs say how things work now. An ADR says what was
decided, why, and what enforces it.

## All decisions

| ADR | Title | Status | Date |
|---|---|---|---|
| [001](001-daemon-owns-everything-with-a-lifetime.md) | The daemon owns everything with a lifetime; windows are views | Accepted | 2026-12-30 |
| [002](002-token-on-every-api-request.md) | Every API request needs a token, on loopback too | Accepted | 2026-12-31 |
| [003](003-one-feature-one-slot-per-layer.md) | A feature is one slot in each layer | Accepted | 2026-12-30 |
| [004](004-agent-chats-are-child-processes.md) | Agent chats are child processes with no terminal | Accepted | 2026-12-30 |
| [005](005-the-phone-runs-no-daemon.md) | The phone runs no daemon | Accepted | 2026-12-30 |
| [006](006-workspaces-are-stored-groups-of-worktrees.md) | Workspaces are groups of worktrees, stored by the daemon | Accepted | 2026-12-31 |
| [007](007-logs-never-hold-what-people-or-agents-wrote.md) | Logs never hold what a person or an agent wrote | Accepted | 2026-12-31 |
| [019](019-one-daemon-owns-a-data-directory.md) | One daemon at a time owns a data directory | Proposed | 2026-12-31 |
| [008](008-native-access-through-narrow-commands.md) | Native access goes through narrow Rust commands | Accepted | 2026-12-30 |
| [018](018-a-clis-own-files-are-an-extra.md) | What an agent CLI keeps in its own files is an extra, and only read | Proposed | 2026-12-31 |
| [009](009-test-tiers-and-what-ci-runs.md) | Test tiers and what CI runs | Accepted | 2026-12-30 |
| [016](016-a-chat-goes-on-after-a-limit-only-as-told.md) | A chat goes on after a usage limit only if a person switched that on | Proposed | 2026-12-31 |
| [010](010-only-the-owner-approves-changes-to-main.md) | Only the owner approves changes to main | Superseded by [023](023-write-access-is-what-guards-main.md) | 2026-12-31 |
| [017](017-codex-chats-through-app-server.md) | Codex chats run on `codex app-server` | Accepted | 2026-12-31 |
| [011](011-new-worktrees-get-ignored-files.md) | New worktrees get the ignored files `.worktreeinclude` names | Accepted | 2026-12-31 |
| [015](015-outside-text-reaches-an-agent-only-through-a-person.md) | Outside text reaches an agent only through a person, quoted and named | Proposed | 2026-12-31 |
| [012](012-a-repositorys-command-runs-only-as-approved.md) | A repository's command runs only as the user approved it | Accepted | 2026-12-31 |
| [013](013-the-phone-keeps-tokens-in-the-keychain.md) | The phone keeps daemon tokens in the Keychain | Proposed | 2026-12-31 |
| [014](014-a-phone-pairs-with-a-one-time-code.md) | A phone pairs with a one-time code | Proposed | 2026-12-31 |
| [020](020-antigravity-chats-through-acp.md) | Antigravity chats run on `agy acp` | Accepted | 2026-12-31 |
| [022](022-the-iphone-app-has-its-own-project.md) | The iPhone app has its own project | Accepted | 2026-12-31 |
| [023](023-write-access-is-what-guards-main.md) | Write access is what guards main, not a review | Accepted | 2026-12-31 |
| [024](024-updates-come-signed-from-github-releases.md) | Updates come signed from GitHub Releases, and install on a click | Accepted | 2026-12-31 |
| [025](025-the-app-installs-a-skill-for-claude-code.md) | The app installs a skill for Claude Code, and nothing rests on it | Proposed | 2026-12-31 |
| [026](026-the-app-keeps-the-browsers-cookies.md) | The app keeps the browser's cookies in a file of its own | Accepted | 2026-12-31 |
| [027](027-a-language-server-runs-only-where-allowed.md) | A language server runs only in a repository the user allowed it in | Proposed | 2027-01-01 |
| [028](028-a-queued-message-waits-with-the-agent-that-can-hold-it.md) | A queued message waits with the agent when the agent can hold it | Proposed | 2027-01-01 |
| [029](029-the-mac-app-lets-a-phone-in-when-asked.md) | The Mac app lets a phone in, once it is switched on | Proposed | 2027-01-01 |

ADRs 001 to 009 were written on 2026-12-31, after the code. They were taken
from the docs, the code and merged pull requests, and their dates are when the
decision landed.

## When to read one

Before you change how parts of the system talk to each other, where state is
kept, who may call what, or what CI runs. Find the row above and read its
**Rules** and **Enforced by** sections.

If your change breaks a rule, don't work around it. Write an ADR that
supersedes the old one, or ask.

## When to write one

Write an ADR when a decision does at least one of these:

- changes how parts of the system communicate, or where data lives
- is hard or costly to undo
- picks one side of a real trade-off
- will make someone ask "why is it like this?"

Don't write one for routine implementation detail, for a choice that is easy to
reverse, or for something a feature doc already covers.

The ADR goes in the same pull request as the change it describes.

## How to write one

1. Search this folder first. If an ADR already covers the subject, amend it or
   supersede it.
2. Take the next free number from the table above on `origin/main`, and check
   open pull requests for one that has already taken it. Never reuse a number.
3. Name the file `NNN-short-title.md`, copy the template below, and add a row
   to the table.
4. Record only what you can point to. If the reason for a decision isn't
   written down anywhere, say "The reason is not recorded". Don't guess.
5. This repository is public. Leave out private links, names and paths.

## Status

| Status | Meaning |
|---|---|
| Proposed | Written down, not agreed yet |
| Accepted | In force |
| Rejected | Considered and turned down; kept so it isn't argued again |
| Superseded by [NNN] | Replaced; kept for the history |

An accepted ADR keeps its decision. To correct or extend it, add an
`## Amendment (YYYY-MM-DD)` section at the end. To reverse it, write a new ADR,
then change the old one's status and its row in the table.

## Template

```markdown
# ADR-NNN: Title

**Status:** Proposed | Accepted | Rejected | Superseded by [ADR-NNN](NNN-title.md)
**Date:** YYYY-MM-DD
**Decision makers:** Who decided
**Related:** Links to related ADRs, or "none"

## Context

What problem or constraint led to this decision?

## Decision

What was decided?

## Consequences

### Positive
- What this makes easier

### Negative
- What this costs

### Rules
- What code MUST or MUST NOT do because of this

## Enforced by

- The code, test or CI check that fails when a rule is broken
- Or "review only", when nothing does

## Alternatives considered

What else was considered, and why it was turned down. Say so if none are
recorded.

## References

- Docs, code and pull requests
```
