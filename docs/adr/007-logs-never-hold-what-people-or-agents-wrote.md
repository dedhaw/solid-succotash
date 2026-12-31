# ADR-007: Logs never hold what a person or an agent wrote

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-002](002-token-on-every-api-request.md), [ADR-004](004-agent-chats-are-child-processes.md)

## Context

The daemon and the desktop app write a log file, so that what the daemon decided
can be read afterwards when nobody watched a terminal. Log files are kept,
copied and shared.

The daemon also handles prompts, transcripts, commands and the output of agent
CLIs. That text could hold anything, and some CLI lines carry account details.

## Decision

Logs carry ids, provider ids, paths and errors. What a user or an agent wrote is
never logged: no prompts, tool inputs, commands, transcript text or lines of CLI
output. Tokens and credentials are not logged either.

This covers `workspace.log` and stderr. Transcripts are saved, but as the user's
own data under the data directory, not as logs.

## Consequences

### Positive
- The content of someone's work is not in a log they share to report a bug.
- Log lines can still explain a decision, such as which agent was credited with
  a new worktree.

### Negative
- A line the daemon could not parse is only counted, so finding out what was in
  it means reproducing the problem.
- Paths are logged, and a path can hold a user, project or branch name.

### Rules
- A log line MUST NOT hold a prompt, a command, tool input, transcript text or
  CLI output, at any level, `debug` included.
- A log line MUST NOT hold a token or a credential.
- When something cannot be read, log what and where, not its content.

## Enforced by

- `crates/daemon/tests/binary.rs`: `the_token_it_makes_is_not_written_to_a_log`.
- Review only for the rest. No test or lint checks that log lines are free of
  prompts and output.

## Alternatives considered

None are recorded.

## References

- [Architecture](../architecture.md), "Logs", and
  [Agents](../features/agents.md), "Diagnosing attribution"
- [#163](https://github.com/dedhaw/solid-succotash/pull/163) the log file
