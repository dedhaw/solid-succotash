---
aliases:
  primary:
    - '{persona} adds a worktree for the new branch "{branch}" to the workspace "{workspace}"'
---

# When: add a worktree to a workspace

Clicks Add worktree on the workspace's row and types the branch's name.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: add-worktree-to-workspace
operations:
  - call:
      surface: web
      module: workspaces
      verb: add
    body:
      workspace: $WORKSPACE
      branch: $BRANCH
    assert:
      - expr: ".data.added == true"
        check: the field took the name and closed
```
