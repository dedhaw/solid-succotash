---
aliases:
  verification:
    - '{persona} still sees the workspace "{workspace}" after reloading Workspace'
---

# Then: a workspace keeps its name

Reloads the window and looks for the workspace in the sidebar.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: workspace-named-after-reload
operations:
  - call:
      surface: web
      module: workspaces
      verb: afterReload
    body:
      workspace: $WORKSPACE
    assert:
      - expr: ".data.listed == true"
        check: the workspace has its name after a reload
```
