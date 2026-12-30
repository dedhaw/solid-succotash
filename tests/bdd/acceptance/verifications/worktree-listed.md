---
aliases:
  verification:
    - '{persona} sees the "{branch}" worktree of "{repo}" in the sidebar'
---

# Then: a worktree is listed in the sidebar

The sidebar lists a worktree with that branch under that repository.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: worktree-listed
operations:
  - call:
      surface: web
      module: worktrees
      verb: listed
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.listed == true"
        check: the worktree is listed under its repository
```
