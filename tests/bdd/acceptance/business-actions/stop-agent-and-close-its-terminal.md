---
aliases:
  primary:
    - '{persona} stops the agent of "{repo}" and closes its terminal tab'
---

# When: stop an agent and close its terminal

The user stops the agent from the agents list (Settings, Terminal agents),
opens its terminal from there, and closes that terminal's tab: they are done
with it.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: stop-agent-and-close-its-terminal
operations:
  - call:
      surface: web
      module: agents
      verb: stopAndCloseTerminal
    body:
      repo: $REPO
    assert:
      - expr: ".data.closed == true"
        check: the agent was stopped and its terminal tab closed
```
