---
aliases:
  verification:
    - '{persona} sees the connection status stay on connected'
---

# Then: the connection status stays on connected

The status in the top bar turns to "Connected" and says nothing else for the
next thirteen seconds, which is long enough for every check of the previous
machine to come back.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: connection-status-stays-connected
operations:
  - call:
      surface: web
      module: connection-health
      verb: staysConnected
    assert:
      - expr: ".data.steady == true"
        check: the top bar said Connected and nothing else
```
