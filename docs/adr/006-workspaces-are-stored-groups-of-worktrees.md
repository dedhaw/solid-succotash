# ADR-006: Workspaces are groups of worktrees, stored by the daemon

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md)

## Context

A workspace used to be exactly one shown worktree, with the worktree's path as
its id. An agent can make several worktrees for one piece of work, and each of
them became a workspace of its own. The pull requests describe that change but
don't spell out the reason for it.

## Decision

A workspace is one unit of work that holds one or more worktrees. The daemon
stores the groups, each with an id of its own.

- Every shown worktree is in exactly one workspace. A hidden one is in none.
- The main worktree is always alone in the main workspace, `main:<repo id>`.
- A worktree made by an agent joins that agent's workspace. An agent in main
  starts a new workspace with its first worktree, and its later ones join it.
- The user can move worktrees between workspaces, split one off and rename a
  workspace.
- Worktrees themselves are not stored. Git is asked for them every time.

Why the main worktree stands alone is not recorded.

## Consequences

### Positive
- All worktrees of one piece of work share a sidebar row, a set of tabs and a
  name.
- Every client sees the same groups.
- The API change only added fields, so older clients keep working.

### Negative
- A workspace and a worktree are now different things. Code has to say which one
  it means, and tabs have to remember which worktree they work in.
- The stored groups can fall behind git, so every listing has to reconcile them.
- The UI still supports an older daemon that sends no groups, where a
  workspace's id is a path.

### Rules
- Clients MUST treat workspace ids as opaque, apart from telling them from the
  paths an older daemon uses.
- Another worktree MUST NOT join the main workspace, and the main worktree MUST
  NOT leave it.
- Membership MUST follow the worktree, not its path. Another worktree made later
  at the same path inherits nothing.
- The daemon MUST NOT store a list of worktrees that could disagree with
  `git worktree list`.
- Every change to a group MUST publish `worktrees`/`changed`.

## Enforced by

- `crates/core/src/worktrees/groups.rs`, with the tests
  `nothing_joins_main_or_a_workspace_of_another_repository`,
  `another_worktree_later_at_the_same_path_joins_nothing` and
  `an_agent_at_home_in_main_keeps_its_worktrees_together`.
- `crates/daemon/tests/worktrees.rs` covers the routes.

## Alternatives considered

One workspace per worktree was the behaviour before. No others are recorded
here.

## References

- [Worktrees](../features/worktrees.md), "Workspaces: groups of worktrees", and
  [UI shell](../ui-shell.md)
- [#167](https://github.com/dedhaw/solid-succotash/pull/167) the daemon,
  [#168](https://github.com/dedhaw/solid-succotash/pull/168) one stage per
  workspace, [#172](https://github.com/dedhaw/solid-succotash/pull/172) the
  sidebar
