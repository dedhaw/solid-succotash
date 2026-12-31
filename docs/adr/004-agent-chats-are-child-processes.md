# ADR-004: Agent chats are child processes with no terminal

**Status:** Accepted
**Date:** 2026-12-30
**Decision makers:** dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md)

## Context

The daemon could only run an agent CLI as a program in a terminal. That gives
no structured transcript and no way to answer a permission request. The
redesigned agent tab needed both: messages, compact tool rows, an approval card
and a status for each workspace.

## Decision

A chat runs the provider's CLI as a plain child process of the daemon, with no
terminal. The two exchange JSON lines over standard input and output. The
daemon turns the lines into a transcript, a status and events.

- Terminal sessions stay as they are, beside chats. Every provider can run in a
  terminal. Only a provider whose CLI can put a permission request to a person
  over this channel can run as a chat. Today that is Claude Code.
- What differs per provider sits behind two traits, `ChatAdapter` and
  `ChatCodec`. Transcript, status, events and process handling are shared.
- The CLI signs in by itself. The daemon reads only named fields of its output.

## Consequences

### Positive
- Clients get typed items and can answer approvals and questions over the API.
- A chat is resumed by the provider's own conversation id. A chat interrupted
  by a restart continues, and an idle agent can be shut down until its next
  message.
- Tests run a script that prints what the CLI prints. They need no CLI, network
  or sign-in.

### Negative
- Agents run in two ways, with separate routes, lists and events.
- The daemon depends on each CLI's output format and flags. One flag that Claude
  Code chats need is not listed in its `--help`.
- Screens that a CLI draws in a terminal are not available in a chat.
- An agent that waits for an answer nobody can give hangs its turn. The UI has
  to be able to answer everything the daemon lets the agent ask.

### Rules
- A program that needs a terminal MUST be started through `Spawner`. A chat's
  CLI does not need one, so it is started directly.
- A codec MUST read only the fields it names. A line from the CLI MUST NOT be
  stored or logged whole.
- The app MUST NOT read, copy, store or send a provider's credentials.
- A provider without a way to ask a person for permission MUST NOT be offered
  as a chat.

## Enforced by

- `crates/core/src/agents/chat/tests.rs`:
  `nothing_from_the_agent_but_the_named_fields_is_kept` and
  `providers_say_whether_they_can_chat`.
- `Provider.chat`: starting a chat with any other provider is refused.
- Review only for the use of `Spawner`.

## Alternatives considered

- **Codex as a chat through `codex exec --json`:** it runs one prompt and exits,
  and offers no way to ask a person for approval.
- **Codex through `codex app-server`:** it can ask, but is marked experimental.

Codex runs in a terminal for now. No alternative to JSON lines for Claude Code
is recorded.

## References

- [Agents](../features/agents.md), "Chat sessions" and "Providers"
- [#45](https://github.com/dedhaw/solid-succotash/pull/45) chat sessions,
  [#73](https://github.com/dedhaw/solid-succotash/pull/73) chats survive a
  restart, [#155](https://github.com/dedhaw/solid-succotash/pull/155) idle
  agents go to sleep

## Amendment (2026-12-31)

Codex can run as a chat too, through `codex app-server`:
[ADR-017](017-codex-chats-through-app-server.md), once it is accepted. What
this record says about how a chat runs holds for it.
