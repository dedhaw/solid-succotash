---
aliases:
  primary:
    - '{persona} refreshes the worktree list'
---

# When: refresh the worktree list

The user asks the Worktrees section of the sidebar to read the list again.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: refresh-worktree-list
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: refresh
    assert:
      - expr: ".data.refreshed == true"
        check: the worktree list was asked to refresh
```
