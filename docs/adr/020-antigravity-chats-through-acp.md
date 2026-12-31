# ADR-020: Antigravity chats run on `agy acp`

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-004](004-agent-chats-are-child-processes.md),
[ADR-017](017-codex-chats-through-app-server.md),
[ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md)

## Context

Antigravity (`agy`) runs only in a terminal
([#478](https://github.com/dedhaw/solid-succotash/issues/478)). The owner wants
one agent window that looks and works the same whichever agent runs in it.

`agy acp` (1.6.7) is a server for the
[Agent Client Protocol](https://agentclientprotocol.com): JSON-RPC, one message
a line, over standard input and output. It was tried with an empty home, a
made-up key and a stand-in for the model. It streams, shows calls and changes,
asks before commands and changes to files, takes an interrupt, changes the
model, and carries on a conversation in a new process.

The protocol is not agy's own: opencode has a server for it too.

## Decision

An Antigravity chat runs its own `agy acp`, behind the same `ChatAdapter` and
`ChatCodec` as Claude Code and Codex. One process holds one conversation. The
chat is the default, and the terminal stays as a choice.

| Agent Client Protocol | Chat |
|---|---|
| `session/new`, `session/resume` | the agent starts, or is carried on |
| `session/prompt` and its answer | a user message, and the end of its turn |
| `agent_message_chunk` | streamed text |
| `tool_call`, `tool_call_update` | a row, and its end |
| `session/request_permission` | a permission request |
| `session/cancel` | interrupt |
| `session/set_model` | the model, which names its thinking level |
| `usage_update` | the context meter |

What agy does differently, and the owner accepted:

- A request can be allowed once or denied. There is no "always allow".
- A question to the person comes as text with numbered options, and the next
  message answers it.
- The turn, and so "working", goes on while a command runs in the background.
- `agy acp` does not tell the account's usage limits. The daemon asks for them
  with `agy usage --json` after a turn, unless nobody is signed in. Without a sign-in
  that command ends with an error and does not start one.
- With `toolPermission` at `always-proceed` in the person's own agy settings,
  agy asks in no mode. The owner decided on 2026-12-31 that a chat then runs
  without asking, as the person set it, with a note that is always visible. The
  other choice was to send nothing until the setting is changed.

The chat has agy's modes under the names that Claude Code chats use: Ask,
Accept edits and Plan. The owner asked for the same window, and that window has
them. Each new chat starts in Ask, also when the person last picked another mode, and
is in it until they change it there. In Accept edits agy changes files without
a request, and still asks before each command.

## Consequences

### Positive
- The transcript, approvals, queue, status and notifications that exist work
  for agy too, with no change between daemon and app.
- Most of the codec is the protocol's, so another agent that speaks it needs
  less.

### Negative
- A person who has agy never ask is not asked in a chat either.
- An agy release can break the chat. A person then has the terminal.
- What a call is given has agy's own field names. A field that is not known is
  shown as raw text until the codec learns it.

### Rules
- The conversation MUST be in the mode the person chose for the chat before a
  message is sent, and in the one that asks (`default`) if they chose none. If
  agy refuses that, nothing is sent.
- A mode picked for another agent MUST NOT become that of an Antigravity chat.
- A chat that runs without asking MUST say so for as long as it is shown, also
  while it is still empty, and offers no choice of mode. `agy acp` has no switch
  against that setting. Settings that cannot be read count as that. Rules
  there that allow a single command hold, as Codex's do.
- A request MUST be shown with all that its call is given. What the codec does
  not know, or where agy says two different things, is shown as it came. What
  cannot be read is refused, and so is what comes after an interrupt.
- Only an answer that agy calls `allow_once` MUST be given for "Allow".
- The chat MUST NOT start a sign-in (`authenticate`). It says where to sign in.
- An agent that runs commands without asking, or has a tool that does, MUST NOT
  get a chat through this codec. That holds for opencode 2.5.1: its `execute`
  tool ran code without asking.

## Enforced by

- `crates/core/src/agents/chat/acp/run_tests.rs`:
  `it_has_no_mode_that_acts_by_itself`.
- `crates/core/src/agents/chat/acp/tests.rs`:
  `it_is_in_the_mode_of_the_chat_before_a_message`,
  `a_message_waits_until_the_conversation_asks_first`,
  `nothing_is_sent_if_it_cannot_be_made_to_ask`,
  `it_says_whether_the_persons_settings_have_it_never_ask`,
  `it_is_made_to_ask_again_when_that_has_changed`,
  `what_is_not_known_is_shown_as_it_came`, `what_agy_says_twice_has_to_agree`,
  `what_cannot_be_read_is_refused`, `after_an_interrupt_nothing_is_asked` and
  `a_request_that_is_too_long_ends_the_turn`.
- `apps/desktop/src/features/agents/AgentView.test.tsx`: "starts at Ask for a
  harness without Auto, whatever was picked before" and "gives way to a note
  before the first message when the harness never asks".
- Review only for which agents are registered in `builtin_adapters`.

## Alternatives considered

- **`agy --print --output-format stream-json`:** one prompt per run. Whether it
  could ask a person was not looked at further, since the ACP server does.
- **A codec for agy alone:** the protocol is shared, and opencode may follow.

## References

- [Agents](../features/agents.md), "Providers"
- `crates/core/src/agents/chat/acp/`
