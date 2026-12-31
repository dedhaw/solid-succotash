---
aliases:
  verification:
    - '{persona} sees the workspace "{workspace}" hold the worktrees "{first}" and "{second}"'
---

# Then: a workspace lists its worktrees

The two worktrees, and no others, are listed under the workspace's row.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: workspace-holds-worktrees
operations:
  - call:
      surface: web
      module: workspaces
      verb: holds
    body:
      workspace: $WORKSPACE
      first: $FIRST
      second: $SECOND
    assert:
      - expr: ".data.holds == true"
        check: the two worktrees are listed under the workspace
```
