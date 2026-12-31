---
aliases:
  fast:
    - '{persona} has removed the "{branch}" worktree of "{repo}" with git in a terminal'
---

# Given: a worktree was removed with git, not with Workspace

The user types `git worktree remove <branch>` into a terminal. The worktree
must live in a directory named after its branch (the seeding step does that).
The step waits until git no longer lists it.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: worktree-removed-with-git
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: removeWithGit
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.removed == true"
        check: git no longer lists the worktree
```
