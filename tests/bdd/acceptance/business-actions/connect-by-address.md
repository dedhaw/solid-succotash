---
aliases:
  primary:
    - '{persona} connects to the machine with its address and token'
---

# When: connect to the machine by address and token

The user types the machine's address and the daemon's token into the connect
screen. Both come from this run's environment; neither is written here.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: connect-by-address
operations:
  - call:
      surface: web
      module: connection
      verb: connect
    assert:
      - expr: ".data.accepted == true"
        check: the daemon answered and accepted the token
```
