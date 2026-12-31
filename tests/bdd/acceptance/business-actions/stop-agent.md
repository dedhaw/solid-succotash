---
aliases:
  primary:
    - '{persona} stops the agent of "{repo}" from the agents list'
---

# When: stop an agent

The user opens the agent's repository and presses Stop on the running agent's
row in the agents list of the Agent tab.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: stop-agent
operations:
  - call:
      surface: web
      module: agents
      verb: stop
    body:
      repo: $REPO
    assert:
      - expr: ".data.stopped == true"
        check: the agents list shows the agent as stopped
```
