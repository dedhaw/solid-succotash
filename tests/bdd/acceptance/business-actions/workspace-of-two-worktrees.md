---
aliases:
  fast:
    - '{persona} has a workspace of "{repo}" that holds the worktrees "{first}" and "{second}"'
---

# Given: one workspace holds two worktrees

Creates both worktrees through the daemon's API, the second one in the
workspace of the first. Put it after the step that registers the repository.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: workspace-of-two-worktrees
operations:
  - call:
      surface: daemon
      module: workspaces
      verb: seedPair
    body:
      repo: $REPO
      first: $FIRST
      second: $SECOND
    assert:
      - expr: ".data.together == true"
        check: the daemon keeps both worktrees in one workspace
```
