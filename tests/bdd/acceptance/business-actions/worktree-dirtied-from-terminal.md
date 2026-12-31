---
aliases:
  fast:
    - '{persona} has left an uncommitted file in the "{branch}" worktree of "{repo}" from a terminal'
---

# Given: a worktree got uncommitted changes outside Workspace

The user creates a file from a terminal of the selected worktree, which must
be the one named. The step waits until git reports the worktree as changed.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: worktree-dirtied-from-terminal
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: dirtyFromTerminal
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.dirty == true"
        check: git reports uncommitted changes in the worktree
```
