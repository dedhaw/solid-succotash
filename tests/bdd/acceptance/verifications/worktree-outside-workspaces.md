---
aliases:
  verification:
    - '{persona} sees the "{branch}" worktree of "{repo}" on the Worktrees page, marked as not one of her workspaces'
---

# Then: a worktree made outside Workspace is known, and is not a workspace

Every worktree git has is on the Worktrees page of Settings. One that neither
the user nor an agent made in Workspace is marked "not in workspaces" there,
and the sidebar does not list it.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: worktree-outside-workspaces
operations:
  - call:
      surface: web
      module: worktrees-outside
      verb: outsideWorkspaces
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.listed == true"
        check: the Worktrees page lists it
      - expr: ".data.marked == true"
        check: the page says it is not in workspaces
      - expr: ".data.inSidebar == false"
        check: the sidebar does not list it
```
