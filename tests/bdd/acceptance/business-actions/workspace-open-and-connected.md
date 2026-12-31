---
aliases:
  fast:
    - '{persona} has Workspace open and connected to the machine'
---

# Given: Workspace is open and connected

The shared starting point: Workspace is loaded in the browser and already
talking to this run's daemon. The connection is seeded the way the app
remembers one, not clicked through; connecting by hand has its own scenario in
`features/connection.feature`.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: workspace-open-and-connected
operations:
  - call:
      surface: web
      module: shell
      verb: openConnected
    assert:
      - expr: ".data.connected == true"
        check: Workspace loaded and reached the daemon
```
