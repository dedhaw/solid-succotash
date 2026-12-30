---
aliases:
  verification:
    - '{persona} sees that Workspace is connected to the machine'
---

# Then: Workspace is connected

The status in the top bar reads "Connected".

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: workspace-connected
operations:
  - call:
      surface: web
      module: shell
      verb: connectionStatus
    assert:
      - expr: ".data.connected == true"
        check: the top bar says Connected
```
