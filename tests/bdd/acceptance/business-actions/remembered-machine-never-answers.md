---
aliases:
  fast:
    - '{persona} has Workspace open on a device whose remembered machine never answers'
---

# Given: the remembered machine never answers

The browser remembers a machine from an earlier visit. Something still accepts
connections at that address but says nothing back, which is how a mesh address
behaves with the VPN off. The silent machine is a listener inside the session.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: remembered-machine-never-answers
operations:
  - call:
      surface: web
      module: connection-health
      verb: openWithSilentMachine
    assert:
      - expr: ".data.opened == true"
        check: Workspace opened with the remembered machine
```
