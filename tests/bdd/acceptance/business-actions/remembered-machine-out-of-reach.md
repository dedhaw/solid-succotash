---
aliases:
  fast:
    - '{persona} has Workspace open on a device whose remembered machine is out of reach'
---

# Given: the remembered machine is out of reach

The browser remembers a machine that can no longer be reached: every request
to it fails, but only after a long wait. Workspace says it cannot reach the
machine and offers to connect to another. Checks of the old machine are still
under way at that point.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: remembered-machine-out-of-reach
operations:
  - call:
      surface: web
      module: connection-health
      verb: openWithLateMachine
    assert:
      - expr: ".data.asked == true"
        check: Workspace says it cannot reach the remembered machine
```
