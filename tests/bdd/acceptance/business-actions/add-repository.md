---
aliases:
  primary:
    - '{persona} adds the repository "{repo}" by its path'
---

# When: add a repository

The user types the repository's path on the daemon's machine into the
welcome screen and opens it.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: add-repository
operations:
  - call:
      surface: web
      module: worktrees
      verb: addRepository
    body:
      repo: $REPO
    assert:
      - expr: ".data.added == true"
        check: the path was submitted
```
