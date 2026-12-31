---
aliases:
  primary:
    - '{persona} enters "{address}" as the address of a machine to connect to'
---

# When: enter a machine's address

The user types an address into the connect screen exactly as written in the
scenario, leaves the token empty, and asks to connect. Workspace answers with
a message either way; what it says is for the `Then`.

The addresses used here point at the device the browser itself runs on, where
no daemon listens, so nothing outside the session is contacted.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: enter-machine-address
operations:
  - call:
      surface: web
      module: machines
      verb: enterAddress
    body:
      address: $ADDRESS
    assert:
      - expr: ".data.answered == true"
        check: Workspace answered about the address
```
