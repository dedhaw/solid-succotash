---
aliases:
  primary:
    - '{persona} creates a worktree of "{repo}" for the new branch "{branch}"'
---

# When: create a worktree for a new branch

The user opens the repository's new-worktree form, names a branch that does
not exist yet and creates it.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: create-worktree
operations:
  - call:
      surface: web
      module: worktrees
      verb: createWorktree
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.created == true"
        check: the daemon created the worktree
```
