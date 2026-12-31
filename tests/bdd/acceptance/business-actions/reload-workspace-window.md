---
aliases:
  primary:
    - '{persona} reloads the Workspace window'
---

# When: reload the window

The page is loaded again, as after a refresh or a relaunch. Nothing the window
held in memory survives; the step waits until it is talking to the machine
again.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: reload-workspace-window
operations:
  - call:
      surface: web
      module: shell-state
      verb: reloadWindow
    assert:
      - expr: ".data.reloaded == true"
        check: Workspace loaded again and reached the daemon
```
