# ADR-025: The app installs a skill for Claude Code, and nothing rests on it

**Status:** Proposed
**Date:** 2026-12-31
**Decision makers:** Waiting for dedhaw
**Related:** [ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md), [ADR-015](015-outside-text-reaches-an-agent-only-through-a-person.md), [ADR-018](018-a-clis-own-files-are-an-extra.md)

## Context

`/monitor-pr` has an agent watch a pull request until its checks are done. dedhaw
asked for a command that calls a skill which the app installs. Claude Code reads
a person's skills from `skills/<name>/SKILL.md` in its configuration folder, so
the app has to write there, into a folder that belongs to the person and to
another program. ADR-018 lets the app only read what a CLI keeps in its own
files. This file is not one of those: the app brings it, at a place that Claude
Code documents for that.

Other providers have no such skill, and writing the file can fail.

## Decision

- When the daemon starts, it writes `skills/monitor-pr/SKILL.md` into Claude
  Code's configuration folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`), if that
  folder is there. A line in the file says that the app wrote it. A file without
  that line is the person's and is left alone, and so is a command of theirs of
  the same name.
- `/monitor-pr` is a plain message. If the chat's CLI has listed a command of
  that name, it gets the message as typed: the app's skill, or the person's own.
  Otherwise the agent is sent the skill's text in its place, and the transcript
  still shows what was typed.
- What the chat says about it, with the counts of checks, is the daemon's: from
  that message until its turn is over. It asks `gh` itself and does not read the
  agent's output for it.

## Consequences

### Positive
- The command works in every chat, also when the file could not be written.
- The skill can be used in a terminal too, and an update of the app updates it.

### Negative
- The app leaves a file in the person's folder. Deleted, it comes back at the
  next start; removing the app does not remove it.
- Claude Code prefers a person's skill to a repository's: a repository with a
  `monitor-pr` skill of its own is covered by the app's.
- A list from another worktree stands in until a chat has run in this one. If it
  names a command that is not here, the CLI refuses the first message.
- Two versions of the app on one machine write over each other's file.

### Rules
- The app MUST NOT change or delete a skill or a command it did not write.
- It MUST NOT create a CLI's configuration folder.
- A command that has a skill MUST work without it, and failing to install it
  MUST NOT stop the daemon or a chat.
- Only the `main` of the daemon and of the desktop app may install.
  `Core::new` MUST NOT: tests build it.
- `gh` MUST be started without a shell, and only for a chat that monitors. What
  a person typed MUST reach it only as a number or an `http` address.

## Enforced by

- `crates/core/src/agents/skills.rs`: `a_persons_own_skill_of_that_name_is_left_alone`,
  `a_persons_own_command_of_that_name_is_not_covered_by_the_skill`,
  `the_skill_is_installed_once_and_kept_up_to_date`.
- `crates/core/src/agents/chat/monitor_tests.rs`:
  `a_cli_that_has_the_command_gets_it_as_typed`,
  `a_cli_without_the_command_is_told_what_the_skill_says`,
  `the_checks_are_counted_and_told_when_they_change`.
- `crates/core/src/agents/chat/pull_step.rs`:
  `a_person_names_a_pull_request_by_number_or_address`.
- `crates/daemon/tests/binary.rs`:
  `it_installs_its_skill_for_claude_code_in_its_own_home_only`.
- Review only for where installing is called from.

## Alternatives considered

- **Always send the skill's text, install nothing.** Simpler, and it is what the
  other providers get. dedhaw asked for an installed skill, and Claude can then
  also use it when it is asked in other words.
- **Look for the file when the message is sent.** It says nothing about a skill
  of the repository's or of another provider, nor whether the agent that runs
  has read it. The CLI's own list does.
- **Read the counts from what the agent's command prints.** They would be gone
  between two waits, while the agent fixes a check, and depend on how the
  agent writes its command.

## References

- [Agents](../features/agents.md), "Monitoring a pull request"
- Claude Code's documentation of skills: <https://code.claude.com/docs/en/skills>
- `crates/core/src/agents/skills.rs`, `crates/core/src/agents/chat/monitor.rs`
