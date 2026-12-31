---
aliases:
  primary:
    - '{persona} looks in the bell at what the agent of "{repo}" asks'
---

# When: look at a request in the bell

Opens the bell and finds the row of the repository.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: look-at-request-in-bell
operations:
  - call:
      surface: web
      module: approvals
      verb: openBell
    body:
      repo: $REPO
    assert:
      - expr: ".data.found == true"
        check: the bell has the request
```
