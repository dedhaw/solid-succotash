---
aliases:
  verification:
    - '{persona} sees that the "{branch}" worktree of "{repo}" is gone and is no longer selected'
---

# Then: a removed worktree is neither listed nor selected

The sidebar no longer lists the worktree and does not mark it as the selected
one. What Workspace shows instead (another worktree, or no repository at all)
is its own choice; pointing at a directory that is gone is not.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: worktree-no-longer-selected
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: deselected
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.deselected == true"
        check: the removed worktree is gone and is not the selected one
```
