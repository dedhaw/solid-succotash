---
aliases:
  primary:
    - '{persona} finds "{repo}" by its name in the repository switcher and opens it'
---

# When: open a closed repository again

A closed repository is not in the switcher's list. Typing part of its name in
the switcher's path field offers it, and choosing it opens it.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: reopen-repository
operations:
  - call:
      surface: web
      module: repositories
      verb: reopen
    body:
      repo: $REPO
    assert:
      - expr: ".data.listedBefore == false"
        check: a closed repository is not in the list
      - expr: ".data.opened == true"
        check: the repository is the open one
```
