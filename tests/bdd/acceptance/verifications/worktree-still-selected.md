---
aliases:
  verification:
    - '{persona} finds the main worktree of "{repo}" still selected'
---

# Then: the worktree is still selected

The top bar names the worktree's repository as the open one, and the sidebar
marks the worktree as the selected one.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: worktree-still-selected
operations:
  - call:
      surface: web
      module: shell-state
      verb: worktreeSelected
    body:
      repo: $REPO
    assert:
      - expr: ".data.selected == true"
        check: the top bar and the sidebar show the worktree as selected
```
