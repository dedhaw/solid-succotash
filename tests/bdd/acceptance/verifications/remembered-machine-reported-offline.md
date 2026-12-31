---
aliases:
  verification:
    - '{persona} sees Workspace report the remembered machine as offline'
---

# Then: the remembered machine is reported offline

The status in the top bar stops saying "Connecting" and reads "Daemon
offline", a few seconds after the window opened.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: remembered-machine-reported-offline
operations:
  - call:
      surface: web
      module: connection-health
      verb: reportsOffline
    assert:
      - expr: ".data.offline == true"
        check: the top bar says Daemon offline
```
