---
aliases:
  primary:
    - '{persona} stops the turn of the agent'
---

# When: stop the agent in the chat

With the Stop button of the agent tab.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: stop-agent-turn
operations:
  - call:
      surface: web
      module: chat
      verb: stop
    assert:
      - expr: ".data.pressed == true"
        check: Stop was pressed
```
