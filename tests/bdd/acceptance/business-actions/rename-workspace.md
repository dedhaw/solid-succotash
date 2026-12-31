---
aliases:
  primary:
    - '{persona} renames the workspace "{workspace}" to "{name}"'
---

# When: rename a workspace

Presses F2 on the workspace's row and types the new name.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: rename-workspace
operations:
  - call:
      surface: web
      module: workspaces
      verb: rename
    body:
      workspace: $WORKSPACE
      name: $NAME
    assert:
      - expr: ".data.renamed == true"
        check: the field took the name and closed
```
