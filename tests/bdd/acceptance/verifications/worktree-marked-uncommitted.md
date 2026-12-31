---
aliases:
  verification:
    - '{persona} sees the "{branch}" worktree of "{repo}" marked as having uncommitted changes'
---

# Then: a worktree is marked as having uncommitted changes

The sidebar shows the uncommitted-changes mark beside that worktree.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: worktree-marked-uncommitted
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: uncommitted
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.marked == true"
        check: the worktree carries the uncommitted-changes mark
```
