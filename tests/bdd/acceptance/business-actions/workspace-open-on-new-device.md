---
aliases:
  fast:
    - '{persona} has Workspace open on a device that has never connected'
---

# Given: Workspace on a device that has never connected

A browser with nothing remembered: Workspace has no machine to talk to and
shows its connect screen.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: workspace-open-on-new-device
operations:
  - call:
      surface: web
      module: connection
      verb: openFresh
    assert:
      - expr: ".data.asked == true"
        check: Workspace asks which machine to connect to
```
