# ADR-012: A repository's command runs only as the user approved it

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw asked for the feature and set the approval rule; an
agent chose the file, its format and how approval is kept
**Related:** [ADR-011](011-new-worktrees-get-ignored-files.md),
[ADR-001](001-daemon-owns-everything-with-a-lifetime.md)

## Context

A new worktree needs its packages installed before an agent can build there.
The people who work on a repository want to share that command, so it belongs
in the repository. But a file in a repository is written by whoever can change
the repository, and opening someone else's must never run their code.

## Decision

The setup command is the user's own setting, kept by the daemon, or else the
text of `.worktreesetup` at the root of the worktree.

- The user's own setting needs no approval.
- The file's text runs only after the user approved exactly that text for that
  repository. Until then the setup waits, and the app shows all of it.
- In a worktree that was put down to an agent, no command runs before the user
  is asked, approved or not. Who made a worktree is worked out and can be wrong.
  Asking is the safe choice until the owner decides otherwise.
- The daemon decides, not the client, and in one place. It keeps the approved
  texts whole and runs the text it compared, not the file.
- The file is a plain `sh` script, the counterpart of `.worktreeinclude`. All
  of its text is the command, so what is shown, approved and run is one thing.

## Consequences

### Positive
- A changed command asks again, also when it changes by a pull or on a branch.
- The file can be run by hand (`sh .worktreesetup`) without the app.

### Negative
- Everyone approves the same text once per machine.
- Approval covers the script, not what the script starts: `sh ./setup.sh` stays
  approved when another branch has another `setup.sh`, and `npm ci` runs code
  from packages. The notice says that those files are not checked.
- A worktree made by an agent is not ready until somebody answers.
- It protects against a repository, not against a program that already runs as
  the user: such a program can read the daemon's token and approve for itself.

### Rules
- Text from a repository MUST NOT run anywhere unless `Store::is_approved` says
  so for exactly that text.
- An approval MUST carry the text the user was shown. One for another text MUST
  NOT approve or run anything.
- Approvals MUST be dropped when the repository is removed from the list, and
  MUST NOT count for another repository at the same path.
- A client MUST NOT let a text be approved before all of it could be read.
- Text with characters that do not show MUST be refused.
- A new setting read from a repository that leads to running something MUST go
  through the same approval.

## Enforced by

- `crates/core/src/worktrees/tests.rs`:
  `a_repositorys_command_runs_only_as_approved_and_asks_again_when_it_changes`
  `a_script_with_anything_that_does_not_show_is_refused`,
  `another_repository_at_the_same_path_gets_nothing_that_was_set_for_the_first`
  and `an_approved_command_is_asked_about_in_a_worktree_put_down_to_an_agent`.
- `apps/desktop/src/features/worktrees/SetupNotice.test.tsx`: the double click
  and the text that does not fit.
- `crates/daemon/tests/worktrees.rs`:
  `a_repositorys_setup_command_runs_in_a_terminal_once_approved` (slow tier).
- That a later feature uses the same approval: review only.

## Alternatives considered

- **A key in a JSON or TOML file**, as other tools have. There is one setting to
  hold, and a command of several lines reads badly there.
- **Reading another tool's file** (`conductor.json`, `t3.json`). Each has its own
  format, and they hold other settings this app would ignore.
- **Trusting a repository once**, whatever it says later. A later pull could then
  run anything.
- **Keeping a hash of the text.** The texts are short, and whole ones show what
  was agreed to.

## References

- [Worktrees](../features/worktrees.md#the-setup-command)
- [#178](https://github.com/dedhaw/solid-succotash/issues/178)
