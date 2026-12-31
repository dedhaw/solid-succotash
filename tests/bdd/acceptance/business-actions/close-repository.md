---
aliases:
  primary:
    - '{persona} closes the repository "{repo}"'
---

# When: close a repository

Chooses Close repository in the top bar's switcher, with that repository open.
It leaves the list of open repositories; nothing on the machine is touched.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: close-repository
operations:
  - call:
      surface: web
      module: repositories
      verb: close
    body:
      repo: $REPO
    assert:
      - expr: ".data.closed == true"
        check: the repository is no longer the open one
```
