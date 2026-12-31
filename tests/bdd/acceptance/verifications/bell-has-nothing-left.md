---
aliases:
  verification:
    - '{persona} finds no request of the agent of "{repo}" left in the bell'
---

# Then: the bell has nothing left of an agent

Looks for the repository in the rows that ask for an answer.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: bell-has-nothing-left
operations:
  - call:
      surface: web
      module: approvals
      verb: leftBell
    body:
      repo: $REPO
    assert:
      - expr: ".data.left == true"
        check: its request is gone from the bell
```
