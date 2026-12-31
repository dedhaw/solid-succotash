---
aliases:
  fast:
    - '{persona} has opened a second agent, told it "{message}" and it has answered'
---

# Given: two agents in one workspace

Adds an agent tab and says something there. Each agent has a conversation of its
own.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: second-agent-answered
operations:
  - call:
      surface: web
      module: agent-tabs
      verb: second
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.answered == true"
        check: the second agent has answered
      - expr: ".data.tabs == 2"
        check: there are two agent tabs
```
