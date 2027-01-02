# ADR-028: A queued message waits with the agent when the agent can hold it

**Status:** Proposed
**Date:** 2027-01-01
**Decision makers:** The repository owner asked for it ("have them go through when the agent can receive them like Claude Code does"); the design is the author's
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md), [ADR-004](004-agent-chats-are-child-processes.md), [ADR-016](016-a-chat-goes-on-after-a-limit-only-as-told.md)

## Context

A message written while the agent works was kept in the window that wrote it
(its queue) and sent when the turn had ended. The daemon refused a message
during a turn. A turn with many tool calls can take a long time, so a
correction ("not that file") reached the agent when the work was done.

Claude Code itself takes a message between tool calls. Its CLI does the same
when it is run as a chat (2.1.352, tried by hand on 1 January 2027):

- A `user` line written during a turn is kept by the CLI and read after the
  tool call that runs, in the same turn. If no tool call follows, it is the
  next turn.
- With a `uuid` on the line the CLI says what becomes of it
  (`command_lifecycle`: `queued`, `started`, `cancelled`), and a
  `cancel_async_message` request takes it back while it is not read.
- After an interrupt the CLI starts on what it still holds at once.

The queue has rules that people rely on: a queued message can be changed and
removed, Stop pauses the queue, and after a usage limit nothing goes by itself
(ADR-016).

## Decision

The queue stays the window's own. When the chat's agent can hold a message
(`ChatSession.holds`), the window also gives each queued message to the daemon
as soon as it is queued, under an id it makes (`queue_id`, a UUID), and the
daemon writes it to the agent, which holds it until its next step.

- The message is in the transcript only once the agent has read it, at the
  place where it read it. Until then it is a queued row in the window.
- The id makes sending safe to repeat: the same id is one message, whatever
  the window and the daemon each believe at that moment.
- Changing or removing a queued message, and a queue that pauses, take the
  message back from the agent first. Stop takes back everything the agent
  holds, in the daemon, before the turn is stopped.
- An agent that cannot hold a message, or has not said that it can, is sent
  nothing during a turn, as before.

## Consequences

### Positive
- A queued message reaches Claude Code after the tool call that runs, not
  after the whole turn.
- Nothing about the queue changes for Codex, Antigravity, or a Claude Code
  too old to report what becomes of a message.

### Negative
- A message can be in two places for a moment: in the window's queue and
  with the agent. The id is what keeps that from becoming two messages.
- Between a press on Remove and the agent's answer, the agent may read the
  message. It then shows as sent.
- When a turn fails while the agent holds a message, the agent goes on to
  that message by itself. The window's queue would have paused.
- A message read in the middle of a turn is not a point the chat can be
  rewound to.
- The other window of the same chat, and the phone, do not see a message the
  agent holds until it is read. They did not see another window's queue
  before either.

### Rules
- The daemon MUST NOT put a held message in the transcript before the agent
  says it took it.
- The daemon MUST treat a `queue_id` it has seen in this chat as the same
  message: held, or the item it became.
- The daemon MUST take back what the agent holds before it interrupts a turn,
  and MUST NOT give a message to a turn that is being stopped.
- A client MUST NOT give the agent a message from a queue that is paused, or
  one that is being changed, and MUST take back what it gave when the queue
  pauses. ADR-016 holds as it is: while `limit_stops` is not 0 the queue is
  paused.
- A client MUST send a queued message under the same `queue_id` every time.

## Enforced by

- `crates/core/src/agents/chat/tests.rs`: "a message queued while the agent
  works is read at its next step", "a message the agent holds can be taken
  back", "stopping the turn takes back what the agent holds", "a held message
  the turn did not read is a turn of its own".
- `crates/daemon/tests/agents.rs`: "a queued message is held by the working
  agent and taken back over http".
- `packages/ui/src/features/agents/AgentView.test.tsx`, "a queue whose agent
  holds messages".
- Review only for what the CLI itself does with a held message: the tests run
  a stand-in for it.

## Alternatives considered

- **The daemon keeps the queue.** Every window and the phone would see it,
  and it would outlive a closed window. It would move the rules above, and
  the text being changed, into the daemon and its saved chats. Not needed to
  get a message to the agent sooner; it can be decided on its own later.
- **The window sends a queued message when it sees a tool call end.** No
  change to the daemon's turn, but the CLI has by then asked the model again,
  so the message would wait one tool call longer, or for the turn's end.
- **Give the agent the message and drop the queued row at once.** Simplest,
  but the message could no longer be changed or removed, and Stop would send
  it instead of holding it.
- **Interrupt the turn and send** (what Control+Enter does). It throws away
  the tool call that runs. It stays for when that is what the person wants.

## References

- `docs/features/agents.md`, "A message during a turn" and "Chat sessions".
- `crates/core/src/agents/chat/mod.rs` (`send_queued`, `withdraw`),
  `crates/core/src/agents/chat/claude.rs` (`hold`, `on_lifecycle`).
- `packages/ui/src/features/agents/AgentView.tsx` (`toHand`, `takeBack`).
