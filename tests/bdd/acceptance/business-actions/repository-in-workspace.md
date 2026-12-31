---
aliases:
  fast:
    - '{persona} has the repository "{repo}" in Workspace'
---

# Given: a repository is already in Workspace

Registers one of the run's fixture repositories (`repo-01` .. `repo-40`) with
the daemon over its API, so the scenario starts with Workspace knowing it. Put
this step before the one that opens Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: repository-in-workspace
operations:
  - call:
      surface: daemon
      module: repositories
      verb: register
    body:
      repo: $REPO
    assert:
      - expr: ".data.registered == true"
        check: the daemon knows the repository
```
