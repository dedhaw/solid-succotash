---
aliases:
  primary:
    - '{persona} moves the worktree "{branch}" to the workspace "{workspace}"'
---

# When: move a worktree to another workspace

Opens Move to… on the worktree's row and picks the other workspace.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: move-worktree-to-workspace
operations:
  - call:
      surface: web
      module: workspaces
      verb: move
    body:
      branch: $BRANCH
      workspace: $WORKSPACE
    assert:
      - expr: ".data.moved == true"
        check: the workspace was picked
```
