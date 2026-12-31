---
aliases:
  fast:
    - '{persona} has a stand-in agent in "{repo}" that asks for her when told to'
---

# Given: an agent that will wait for a person

Starts a stand-in agent in a terminal, in the main worktree. Told to, it says
that it waits, the way the coding agents tell the terminal they run in.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-that-asks-running
operations:
  - call:
      surface: daemon
      module: agents
      verb: startAsker
    body:
      repo: $REPO
    assert:
      - expr: ".data.running == true"
        check: the agent session is running
```
