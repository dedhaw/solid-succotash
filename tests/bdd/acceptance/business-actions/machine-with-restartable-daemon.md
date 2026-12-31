---
aliases:
  fast:
    - '{persona} works on the machine "{machine}"'
---

# Given: a machine whose daemon can be restarted

Points the rest of the scenario at a daemon of its own, `spare-1` to `spare-4`.
Restarting the one the other scenarios share would break them. Put it first:
a repository is then registered there, and Workspace connects there.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: machine-with-restartable-daemon
operations:
  - call:
      surface: daemon
      module: machine
      verb: choose
    body:
      machine: $MACHINE
    assert:
      - expr: ".data.answers == true"
        check: the daemon of that machine answers
```
