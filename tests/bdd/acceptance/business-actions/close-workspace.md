---
aliases:
  primary:
    - '{persona} closes the workspace "{workspace}" and agrees to delete its folders'
---

# When: close a workspace of several worktrees

Clicks Close workspace on its row. Workspace asks first and names every
worktree it is about to delete; the user agrees.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: close-workspace
operations:
  - call:
      surface: web
      module: workspaces
      verb: close
    body:
      workspace: $WORKSPACE
    assert:
      - expr: ".data.named == true"
        check: the question names each worktree
      - expr: ".data.closed == true"
        check: the user agreed
```
