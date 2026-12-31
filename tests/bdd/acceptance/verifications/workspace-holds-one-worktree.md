---
aliases:
  verification:
    - '{persona} sees the workspace "{workspace}" hold no other worktree'
---

# Then: a workspace has one worktree left

The workspace is still in the sidebar and lists nothing under its row.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: workspace-holds-one-worktree
operations:
  - call:
      surface: web
      module: workspaces
      verb: alone
    body:
      workspace: $WORKSPACE
    assert:
      - expr: ".data.listed == true"
        check: the workspace is in the sidebar
      - expr: ".data.alone == true"
        check: no worktrees are listed under it
```
