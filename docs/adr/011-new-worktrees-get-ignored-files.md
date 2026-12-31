# ADR-011: New worktrees get the ignored files `.worktreeinclude` names

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw asked for the feature and set the safety rules; an
agent chose the file and its format
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md),
[ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md)

## Context

A new worktree has no `.env` and no installed packages, so an agent started
there cannot build or test. Somebody has to say which ignored files it should
get. Some of them hold secrets, and the repository may be someone else's.

## Decision

The daemon copies ignored files from the main worktree into each worktree that
is made through the app or by an agent of the app.

- The repository names them in `.worktreeinclude` at its root, in `.gitignore`
  syntax. Each user can add patterns of their own, kept by the daemon.
- Only paths that git ignores are copied, and only where git ignores them in the
  new worktree as well.
- The file needs no approval. It can only choose among files already in the
  user's own checkout, they stay in the same repository on the same machine,
  and nothing is run.

## Consequences

### Positive
- A repository already set up for Claude Code or Conductor needs nothing new.
- Large folders cost next to nothing on APFS, where they are cloned.

### Negative
- Another file at the root of the repository.
- A worktree made by hand while an agent is active in the same repository can be
  credited to that agent (see [Agents](../features/agents.md)). It then gets the
  files too.
- A folder with links that leave the repository, such as a Python virtual
  environment, arrives incomplete.

### Rules
- Copying MUST NOT replace anything, and MUST NOT read or write through a link.
- A copied path MUST be ignored in the new worktree. If git cannot say, nothing
  is copied.
- A worktree that is neither made through the app nor credited to an agent of the
  app MUST NOT be changed.
- What a file contains MUST NOT be logged or sent in an event.
- Settings of a repository MUST be dropped when it is removed from the list, so
  that another one at the same path does not get them.

## Enforced by

- `crates/core/src/worktrees/copy.rs`:
  `what_is_already_there_is_never_replaced`,
  `a_link_in_the_new_worktree_is_not_written_through` and
  `links_that_leave_the_repository_are_left_out_and_others_stay_links`.
- `crates/core/src/worktrees/tests.rs`:
  `what_the_new_worktrees_branch_does_not_ignore_is_not_copied`,
  `only_worktrees_of_the_app_and_its_agents_are_set_up` and
  `the_setup_of_a_repository_says_what_would_be_copied_and_what_is_wrong`.
- What is logged: review only.

## Alternatives considered

- A file of our own (`workspace.toml`, or a key in one). Users of other tools
  would keep the same list twice.
- Copying `.env*` without being asked. It would copy secrets nobody named.
- Linking to the main worktree's files instead of copying. A change in one
  worktree would then change them all, and `npm install` in one would break
  the others.

## References

- [Worktrees](../features/worktrees.md#setting-up-a-new-worktree)
- [Claude Code: copy gitignored files into worktrees](https://code.claude.com/docs/en/worktrees#copy-gitignored-files-into-worktrees),
  [Conductor: files to copy](https://www.conductor.build/docs/reference/files-to-copy)
- [#178](https://github.com/dedhaw/solid-succotash/issues/178)
