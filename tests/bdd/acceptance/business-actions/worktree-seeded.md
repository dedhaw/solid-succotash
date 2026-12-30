---
aliases:
  fast:
    - '{persona} has a "{branch}" worktree of "{repo}" in Workspace'
---

# Given: a repository already has a second worktree

Creates the worktree through the daemon, so the scenario starts with it in
the sidebar. Put it after the step that registers the repository and before
the one that opens Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: worktree-seeded
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: seed
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.seeded == true"
        check: the repository has the worktree
```
