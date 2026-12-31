---
aliases:
  verification:
    - '{persona} sees "{repo}" but not "{closed}" among her open repositories'
---

# Then: the switcher lists the open repositories

Opens the switcher in the top bar and reads its list of repositories.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: open-repositories-listed
operations:
  - call:
      surface: web
      module: repositories
      verb: listed
    body:
      repo: $REPO
      closed: $CLOSED
    assert:
      - expr: ".data.open == true"
        check: the open repository is listed
      - expr: ".data.closed == false"
        check: the closed repository is not
```
