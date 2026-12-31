---
aliases:
  primary:
    - '{persona}''s machine restarts the daemon'
---

# When: the daemon restarts

The daemon is stopped as a reboot stops it (SIGTERM) and started again on the
same data. Workspace stays open meanwhile.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: restart-daemon
operations:
  - call:
      surface: daemon
      module: machine
      verb: restart
    assert:
      - expr: ".data.restarted == true"
        check: the daemon stopped, started again and answers
```
