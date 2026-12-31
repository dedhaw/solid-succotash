# ADR-017: Codex chats run on `codex app-server`

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-004](004-agent-chats-are-child-processes.md),
[ADR-001](001-daemon-owns-everything-with-a-lifetime.md),
[ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md)

## Context

Codex runs only in a terminal ([#188](https://github.com/dedhaw/solid-succotash/issues/188)).
Approvals, attention, the queue and resuming work best for agents with a chat.
ADR-004 kept Codex out for two reasons: `codex exec --json` cannot ask a
person, and `codex app-server` is marked experimental. It did not look at the
second one closely. This does.

What Codex CLI 0.179.0 offers, from its `--help`, its own docs and a dozen
recorded turns:

- `codex app-server` speaks JSON-RPC, one message a line, over standard input
  and output (the default transport).
- **How stable:** the CLI's help still says `[experimental]`. The
  [docs](https://learn.chatgpt.com/docs/app-server) recommend it for "a deep
  integration inside your own product" and call only the WebSocket transport
  "experimental and unsupported". Methods that are not settled need an
  opt-in (`experimentalApi`). The CLI prints the types of its own version
  (`generate-ts`). No promise of compatibility was found, and the docs list
  methods that were removed (`thread/rollback`) and renamed.
- It asks the person: `item/commandExecution/requestApproval` and
  `item/fileChange/requestApproval` wait for an answer, and `decline` lets the
  turn go on.

## Decision

A Codex chat runs its own `codex app-server` over standard input and output,
behind the same `ChatAdapter` and `ChatCodec` as Claude Code. One process
holds one conversation. Codex in a terminal stays, as a choice.

It is stable enough to build on, with two limits on what a change can break:
the codec reads only the fields it names and skips methods it does not know,
and the terminal does not depend on it.

| Codex | Chat |
|---|---|
| `thread/start`, `thread/resume` | the agent starts, or is carried on; `ProviderSession`, `Model` |
| `turn/start` | a user message |
| `turn/started`, `turn/completed` | `TurnStart`, `TurnEnd` |
| `item/agentMessage/delta` | `TextDelta` |
| `item/started`, `item/completed` | `Tool`, `ToolEnd`; one row for each file of a change |
| a command still running when its turn went well | `ToolBackground` |
| `.../requestApproval` | `Permission` |
| `turn/interrupt`, then `thread/backgroundTerminals/clean` | interrupt |

Five things Codex does that the codec works around, each seen in a recording:

1. **Opening a conversation with a sandbox that can write saves
   `trust_level = "trusted"` for the folder in `~/.codex/config.toml`.** So it
   is opened `read-only`, and the sandbox that can write comes with each turn,
   which saves nothing.
2. **`turn/interrupt` leaves the turn's commands running.** They are ended
   with a second request, which needs the opt-in. Its sub-agents go on as
   well: each is interrupted and cleaned up after in the same way.
3. **"Always allow" for a command is an "execpolicy amendment".** It is
   offered beside plain allow and stands for a rule
   about similar commands. Where Codex keeps the rule was not tried.
4. **A request to run a command does not say whether it would run inside the
   sandbox.** The model can ask for its first try to be outside
   (`sandbox_permissions: "require_escalated"`), and Codex's request then
   looks like any other; at most it has a reason, in the model's words. The
   raw model output (`experimentalRawEvents`, "for internal use only") does
   not settle it: `gpt-5.6-luna` sends commands inside a script, under an id
   that is not the request's, and a resumed conversation has no raw output at
   all. To refuse where it is missing would refuse every command. So every
   request for a command says, in the app's own words, that it may run
   outside the sandbox, and has a `detail`, which keeps lists from offering
   Allow.
5. **Input for a command that already runs in the sandbox is not asked
   about.** Codex tells it afterwards (`terminalInteraction`), and the chat
   shows it. To allow `bash` or `python3` is to allow what is typed into it.

One switch that Codex calls "under development" is turned on for the
conversation: `default_mode_request_user_input`, without which Codex cannot
ask the person anything. If Codex drops it, it is ignored with a warning, and
there are no questions.

### Amendment: modes (decided by the owner, 2026-12-31)

A Codex chat has the modes that ask less often in the other chats too
([#498](https://github.com/dedhaw/solid-succotash/issues/498)). It still starts
in Ask, and only the person changes the mode.

| Mode | Codex is told | Who answers |
|---|---|---|
| Ask | `untrusted`, `workspaceWrite` | the person, for every command and change |
| Accept edits | the same | the daemon says yes to a change of files in the worktree; the person is asked about all else |
| Plan | `untrusted`, `readOnly`, and Codex's own plan mode (`collaborationMode`) | the daemon says no to a change of files; the person is asked about commands |

Codex has no policy that asks about commands but not about files: with
`on-request` it runs a command in the sandbox without asking (tried with
0.180.0). So Accept edits is not a policy of Codex: it still asks, and the
daemon answers. It says yes only if it knows every file of the change, each is
in the worktree with all links followed, none has a name on its way that begins
with a dot (`.git/hooks`, `.codex`, `.vscode`: files that can run something or
change what an agent may do), and Codex wants no more than the change. If in
doubt, the person is asked.

Left out is Auto: a mode that runs commands without asking was not asked for.

Codex keeps its plan mode until a turn says otherwise, also when the
conversation is opened again. So the first turn after Plan, and the first of a
conversation that is opened again, says `default`. That setting replaces the
model and the effort, so both are named in it.

## Consequences

### Positive
- Codex gets the transcript, approvals, queue, status and notifications that
  exist, with no change to the protocol between daemon and app.
- A second provider needed two additions to the shared code: a codec may say
  "not yet" to a message, and is told how the conversation begins.

### Negative
- A Codex release can break the chat. A person then has the terminal.
- Not available in the chat: Codex's own slash commands and screens, forms and
  sign-in pages of MCP servers, and "always allow". Codex reports no cost.

### Rules
- Permission settings MUST be sent with the conversation and each turn.
  Nothing MUST be written to the person's Codex settings: no writable sandbox
  in `thread/start` or `thread/resume`, no execpolicy amendment.
- The default MUST be to ask: `untrusted`, answered by the person. In the
  recordings that asked before every command it started, even `cat`, and
  every change to a file. Input for a running command is the exception above.
- A command MUST be asked about in every mode. A change of files MUST be
  answered by the daemon only as the amendment says, by the mode at the time of
  the request, so that going back to Ask holds at once.
- A request for a command MUST NOT look as if the sandbox held, unless Codex
  says so itself one day.
- What a sub-agent runs MUST be shown, asked about and ended like what the
  chat's own turn runs.
- A request the codec cannot show in full MUST be refused, not shown in part.
- A request of an MCP server MUST NOT be shown as Codex's. What a server
  writes (`_meta`, the message) is no proof; the call Codex said it began is.
- Codex MUST NOT be registered in `builtin_adapters` before approvals work
  (ADR-004).

## Enforced by

- `crates/core/src/agents/chat/codex_tests.rs`:
  `asks_first_and_says_so_for_this_conversation_only`,
  `what_cannot_be_shown_is_refused`,
  `what_goes_beyond_the_command_is_shown_too`,
  `a_change_is_shown_with_every_file_it_touches`,
  `a_command_never_looks_as_if_the_sandbox_held`,
  `a_server_cannot_pass_its_question_off_as_a_tool_call`,
  `an_interrupted_turn_takes_its_commands_along`,
  `an_interrupted_turn_takes_its_sub_agents_along`,
  `what_a_sub_agent_does_is_shown_as_its_own`,
  `input_for_a_running_command_is_shown`,
  `accept_edits_answers_for_files_of_the_worktree_only`,
  `accept_edits_still_asks_about_a_command`,
  `a_change_of_mode_holds_for_the_next_request_of_the_same_turn`,
  `plan_mode_is_codexs_own_and_ends_with_the_next_turn_in_another`,
  `a_chat_starts_in_ask_and_has_no_mode_that_never_asks`.
- Review only for registering the adapter.

## Alternatives considered

- **`codex exec --json`:** still no way to ask a person.
- **One shared `codex app-server` for all chats, or Codex's own background
  daemon:** one crash would end every chat, and Stop could no longer end a
  chat by ending its process. The background daemon also belongs to the
  person's other Codex windows.
- **The Codex SDK:** the docs recommend it for automation and CI. It would
  need another runtime beside the daemon.
- **Wait for the experimental mark to go:** no date is known for that.

## References

- [Agents](../features/agents.md), "Providers"
- `crates/core/src/agents/chat/codex.rs`
