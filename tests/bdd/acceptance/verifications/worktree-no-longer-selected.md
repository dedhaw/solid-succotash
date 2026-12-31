---
aliases:
  verification:
    - '{persona} sees that the "{branch}" worktree of "{repo}" is gone and no worktree is selected'
---

# Then: a removed worktree is neither listed nor selected

The sidebar no longer lists the worktree, nothing under the repository is
highlighted, and the top bar names no worktree.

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
        check: the removed worktree is gone and nothing is selected
```
