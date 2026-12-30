---
aliases:
  fast:
    - '{persona} has selected the "{branch}" worktree of "{repo}"'
---

# Given: a worktree is selected

Which worktree is selected lives in the window, not in the daemon, so this
one has to be a click in the sidebar.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: worktree-selected
operations:
  - call:
      surface: web
      module: worktrees
      verb: select
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.selected == true"
        check: the worktree is selected
```
