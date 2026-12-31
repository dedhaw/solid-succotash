---
aliases:
  fast:
    - '{persona}''s machine has restarted the daemon'
---

# Given: the daemon restarts

The daemon is stopped as a reboot stops it (SIGTERM) and started again on the
same data. Workspace stays open meanwhile.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: daemon-restarted
operations:
  - call:
      surface: daemon
      module: machine
      verb: restart
    assert:
      - expr: ".data.restarted == true"
        check: the daemon stopped, started again and answers
```
