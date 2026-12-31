# ADR-018: What an agent CLI keeps in its own files is an extra, and only read

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw's overnight agents; for dedhaw to confirm by merging
**Related:** [ADR-004](004-agent-chats-are-child-processes.md), [ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md)

## Context

A chat is built from what the agent CLI prints (ADR-004). Claude Code does not
print what the agents inside a workflow say and do. It writes that to files. Its
documentation names the folder (`transcriptDir` in the result of a `Workflow`
call), but not the files in it, and says that the format of such lines is
internal and changes between versions.

So a person can see that an agent of a workflow runs, and not what it does
([#249](https://github.com/dedhaw/solid-succotash/issues/249)). No supported way
to get it was found.

## Decision

The daemon may read such a file to show more than the CLI prints, on these terms:

- Nothing else rests on it. Without the file, or with one that is not
  understood, everything works as before and the person is told why there is no
  more to see.
- It is only read, when a person asks to see it, and no copy is kept.
- The path comes from the CLI's output, never from a client, and is followed
  only to a plain file inside the CLI's own folder.

## Consequences

### Positive
- A person can read what each agent of a workflow did.
- A new version of the CLI can take this away, and nothing more.

### Negative
- It can stop working with any release of the CLI, without notice.
- The transcript is gone once the CLI deletes its files.

### Rules
- Code that reads a CLI's own files MUST answer with a reason when they are
  missing or not understood, and MUST NOT fail the chat.
- It MUST NOT write, move or delete them.
- It MUST NOT take a path, or a part of one, from a client.
- It MUST limit how much it reads and answers.
- It MUST NOT log what is in them (ADR-007).

## Enforced by

- `crates/core/src/agents/chat/workflow_transcript_tests.rs`:
  `it_says_why_there_is_nothing`, `what_is_not_understood_is_skipped_and_half_a_line_waits`,
  `nothing_outside_the_projects_folder_is_read`, `of_a_long_one_the_end_is_kept`.
- `crates/core/src/agents/chat/workflow_tests.rs`: a client is told no path of
  the CLI's own files (`a_workflow_shows_its_phases_and_agents_and_outlives_the_turn`).
- Review only for the rest.

## Alternatives considered

- **Show only the previews the CLI prints** (one line of 240 characters each).
  That is what the app did, and still does without the files.
- **Hooks** (`SubagentStop` names the agent's transcript): it comes when the
  agent has ended, needs the person's settings changed, and leads to the same
  undocumented lines.
- **Keep a copy with the chat**: up to 1.6 MB for each agent was seen, of data
  that the CLI already keeps.

## References

- [Agents](../features/agents.md), "Workflows"
- `crates/core/src/agents/chat/workflow_transcript.rs`
