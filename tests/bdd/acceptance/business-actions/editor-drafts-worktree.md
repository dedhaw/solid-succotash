---
aliases:
  fast:
    - '{persona} has a "{branch}" worktree of "{repo}" for editor drafts'
---

# Given: a repository has a second worktree

Creates a worktree on a new branch through the daemon's API. Put it after
the step that registers the repository and before the one that opens
Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: editor-drafts-worktree
operations:
  - call:
      surface: daemon
      module: editor
      verb: createWorktree
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.created == true"
        check: the daemon lists the new worktree
```
