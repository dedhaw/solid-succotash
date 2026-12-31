---
aliases:
  primary:
    - '{persona} connects the machine to a relay address where no relay is listening'
---

# When: connect to a relay that is not there

The user opens Settings, goes to Relay, enters the address of a relay server
that is not running and asks to connect.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: connect-to-absent-relay
operations:
  - call:
      surface: web
      module: relay
      verb: connectToAbsentRelay
    assert:
      - expr: ".data.asked == true"
        check: Workspace took the relay address and tried to connect
```
