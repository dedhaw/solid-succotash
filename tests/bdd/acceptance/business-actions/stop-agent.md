---
aliases:
  primary:
    - '{persona} stops the agent of "{repo}" from the agents list'
---

# When: stop an agent

The user presses Stop on the running agent's row in the agents list: the
Terminal agents page of Settings.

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
