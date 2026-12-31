---
aliases:
  primary:
    - '{persona} refreshes the worktree list'
---

# When: refresh the worktree list

The user presses Refresh on the Worktrees page of Settings, then closes
Settings. What was read has to reach the sidebar too.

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
