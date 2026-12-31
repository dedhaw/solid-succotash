---
aliases:
  verification:
    - '{persona} sees on the relay panel that the relay could not be reached and is offered no address for cloud agents'
---

# Then: the relay panel says the relay could not be reached

Settings, Relay does not claim to be connected, says in words that the relay
could not be reached, and shows no address or token to hand to a cloud agent.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: relay-unreachable-explained
operations:
  - call:
      surface: web
      module: relay
      verb: explainsUnreachable
    assert:
      - expr: ".data.explained == true"
        check: the relay panel says the relay could not be reached
      - expr: ".data.connected == false"
        check: the relay panel does not claim to be connected
      - expr: ".data.offered == false"
        check: no address for cloud agents is offered
```
