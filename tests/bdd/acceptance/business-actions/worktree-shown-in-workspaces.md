---
aliases:
  primary:
    - '{persona} chooses to show the "{branch}" worktree of "{repo}" among her workspaces'
---

# When: show a worktree among the workspaces

The eye button on the worktree's row of the Worktrees page in Settings.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: worktree-shown-in-workspaces
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: showInWorkspaces
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.asked == true"
        check: Workspace was asked to show the worktree
```
