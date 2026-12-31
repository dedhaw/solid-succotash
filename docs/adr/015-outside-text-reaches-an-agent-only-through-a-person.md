# ADR-015: Outside text reaches an agent only through a person, quoted and named

**Status:** Proposed
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md)

## Context

The app can hand an agent text that comes from outside: the log of a failed
check, and comments on a pull request (#186). An agent reads files, runs
commands and may have been allowed to do more without asking. On a public
repository anybody can write a comment, and a log holds whatever a build
printed. Such a text can try to instruct the agent ("prompt injection"), and
characters that do not show can hide that from the person.

Two things act on a message before the agent reads it. A text that starts with
`!` is run in the person's shell, quotes and all. And Claude Code puts the file
that `@path` names in the message, also when it stands in a fence.

An agent cannot tell reliably who wrote a part of a message. No wording makes
such a text safe.

## Decision

Text that neither the person nor their agent wrote goes to an agent only when a
person asks for it, sees it and sends it. It is put in the agent's text bar,
never sent. It is quoted, apart from the app's and the person's words, with
where it comes from and who wrote it.

## Consequences

### Positive
- What the agent gets is what the person saw.
- Nobody can make an agent act by commenting on a pull request.

### Negative
- A person has to press twice, and be there. A watch that fixes failing checks
  by itself would go against this and needs an ADR of its own.
- A person can send a text without reading it. The quote and its wording help
  the agent then, but guarantee nothing.
- Emoji and spaces that use such characters look odd, with their codes written
  out.

### Rules
- Text from outside MUST go through `putInTextBar`
  (`apps/desktop/src/features/agents/textBar.ts`), which never sends.
- It MUST NOT become part of a command. `putInTextBar` puts nothing in a text
  bar that holds one, and a text with such a quote is not run or sent as one
  later (`holdsQuote` in `apps/desktop/src/features/agents/composer.ts`).
- It MUST NOT name a file for the agent's CLI to read: `putInTextBar` puts a
  backslash before each `@` that could.
- Each such text MUST be in a fence it cannot close (`fenced`). Outside the
  fence stand only the app's own words and values checked to be plain, such as
  a login; names of checks and files are inside.
- The message MUST say that the quoted text is from GitHub, that others wrote
  it, and, for a comment, who.
- Characters that do not show MUST be written out (`reveal` in
  `apps/desktop/src/lib/unseen.ts`), where the person picks and in the message.
- Its size MUST be limited, and what is left out said.
- Where the person picks, a text longer than its box MUST say so, with its
  number of lines.
- Comments by somebody who does not belong to the project, and checks of a pull
  request from a fork, MUST be marked, and left out unless the person picks
  them.

## Enforced by

- `apps/desktop/src/features/worktrees/PullFeedback.test.tsx`: the quote, the
  names, the characters, the size, who is left out, and that nothing is sent.
- `apps/desktop/src/features/agents/textBar.test.ts` and
  `AgentView.shell.test.tsx`: commands and names of files.
- `crates/core/src/worktrees/feedback_tests.rs`: sizes, authors, forks, and that `gh`
  is only asked to read.
- Review only for another feature that hands over outside text.

## Alternatives considered

- **Send it at once.** Fewer presses, but anybody who can comment could then
  instruct the agent.
- **Only offer comments by people in the project.** Safer, but review apps are
  not members, and the person can judge. They are listed, not ticked.
- **Know outside text by its place in the draft.** It would also hold when the
  person takes the quote's first line away, but not when the message comes back
  from the queue or with Up.
- **Remove characters that do not show.** The person would not learn that
  somebody tried to hide something.

## References

- [Worktrees](../features/worktrees.md), "Handing it to an agent"
- [#186](https://github.com/dedhaw/solid-succotash/issues/186)
