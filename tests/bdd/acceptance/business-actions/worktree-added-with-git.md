---
aliases:
  fast:
    - '{persona} has added a "{branch}" worktree to "{repo}" with git in a terminal'
---

# Given: a worktree was added with git, not with Workspace

The user types `git worktree add <branch>` into a terminal of the selected
worktree. The daemon notices the new worktree by itself and announces it
(`worktrees`/`created`, origin `external`), but this step does not wait for
that: it waits until git itself lists the new worktree. The branch
name is typed one key at a time: lowercase letters and digits only.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: worktree-added-with-git
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: addWithGit
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.added == true"
        check: git lists the new worktree
```
