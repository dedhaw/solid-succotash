---
aliases:
  fast:
    - '{persona} has the agent "{harness}" running in a terminal of "{repo}"'
---

# Given: an agent CLI runs in a terminal

Started before the window opens, through the daemon. It is a stand-in that
says who it is and waits.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: harness-in-terminal
operations:
  - call:
      surface: daemon
      module: agents
      verb: startInTerminal
    body:
      harness: $HARNESS
      repo: $REPO
    assert:
      - expr: ".data.running == true"
        check: the agent runs
```
