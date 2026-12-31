# ADR-016: A chat goes on after a usage limit only if a person switched that on

**Status:** Proposed
**Date:** 2026-12-31
**Decision makers:** Waiting for dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md), [ADR-004](004-agent-chats-are-child-processes.md), [ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md)

## Context

A usage limit of the account ends an agent's turn. The provider says when the
limit resets, often in the middle of the night, and nothing happens until a
person writes "continue". The daemon could write that by itself. So far it
speaks for the person in one case only: a turn that a restart cut short.

An agent that is started with nobody there spends the account's usage, and acts
in whatever mode the chat is in.

## Decision

The daemon sends a chat one message, "The usage limit has reset. Continue from
where you left off.", when a limit that ended its turn has reset, if a person
switched that on for that chat. It is off in every new chat and in every copy.

- The time is the one the provider named for the limit that refused the turn.
  It is not read from the text people see, and not guessed. Without one, the
  chat does not wait.
- The wait is a part of the saved chat, held as a point in time. The daemon
  compares it with the clock on the wall about every 30 seconds.
- That the wait is over is on disk before the message is sent.
- What a person queued in a window before or while a limit stopped the chat is
  held until they press Send, also when the chat went on by itself and that
  went well. The chat says that messages are waiting.

## Consequences

### Positive
- A long job goes on overnight, with no window open.
- A restart, a computer that slept and a changed clock need no code of their
  own: the next look at the clock settles them.

### Negative
- If the daemon dies between writing to the disk and sending, the message is
  not sent at all.
- A computer that sleeps goes on when it wakes, not at the reset. If that is
  more than 12 hours later, the chat says so and does not go on.
- If the computer's clock is more than a minute ahead, the message comes too
  early and is refused. That counts as one of the tries.

### Rules
- The daemon MUST NOT send a message for a person except to go on with a turn
  that a restart cut short, or as described here.
- It MUST NOT change the account, the model or the mode for it, and MUST NOT
  answer a request or a question. While one waits, nothing is sent.
- Writing to the chat, interrupting it, stopping it and going back in it (a
  rewind) MUST end the wait.
- After three times it MUST stop until a person writes, or switches it on
  again.
- An automatic turn MUST NOT reset the count of tries, and nor may anything that
  is sent because of one. So a client MUST NOT send queued messages by itself
  while the session's `limit_stops` is not 0: a message that it sends counts as
  a person's.
- A reset time that is said only after a person pressed Stop MUST NOT start a
  wait.
- The wait MUST be visible in the session (`limit_stop.continues_at_ms`), and
  clients that show chats MUST offer to cancel it.

## Enforced by

- `crates/core/src/agents/chat/limit_tests.rs`.
- `apps/desktop/src/features/agents/AgentView.test.tsx`, "after a usage limit",
  for the queue.
- Review only for what else clients show.

## Alternatives considered

- **Claude Code's own waiting:** it goes on by itself in an interactive
  session, not in the print mode that chats use. For print mode it has
  `CLAUDE_CODE_RETRY_WATCHDOG`, which keeps the request open until the reset.
  The process, and with it the wait, ends with the daemon.
- **A timer in the window:** it ends with the window (ADR-001).
- **On for every chat, as in Claude Code's terminal:** it would spend usage
  that nobody asked to spend.

- **Send the queue once the automatic turn went well:** each message would count
  as a person's and give the chat its three tries back, so one night could
  spend as much as the queue is long. Held until the owner decides otherwise.

## References

- [Agents](../features/agents.md#going-on-after-a-usage-limit),
  [#185](https://github.com/dedhaw/solid-succotash/issues/185)
- [Wait for a usage limit to reset](https://code.claude.com/docs/en/interactive-mode#wait-for-a-usage-limit-to-reset),
  [`SDKRateLimitEvent`](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent)
