---
aliases:
  verification:
    - '{persona} finds the main worktree of "{repo}" still selected in the top bar'
---

# Then: the worktree is still selected

The top bar carries the worktree's path and shows its folder name, and the
sidebar marks it as the selected one.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: worktree-still-selected-in-top-bar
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
