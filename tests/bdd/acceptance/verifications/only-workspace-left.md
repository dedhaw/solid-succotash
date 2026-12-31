---
aliases:
  verification:
    - '{persona} sees only the "{workspace}" workspace of "{repo}"'
---

# Then: one workspace is left

The sidebar lists that workspace, selected, and no other.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: only-workspace-left
operations:
  - call:
      surface: web
      module: workspaces
      verb: only
    body:
      repo: $REPO
      workspace: $WORKSPACE
    assert:
      - expr: ".data.only == true"
        check: no other workspace is listed
      - expr: ".data.selected == true"
        check: the workspace is selected
```
