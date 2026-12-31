---
aliases:
  fast:
    - '{persona} has told the agent "{message}" and it has answered'
---

# Given: a conversation with an agent

Sends the message in the agent tab and waits for the stand-in's answer.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-answered
operations:
  - call:
      surface: web
      module: chat
      verb: ask
    body:
      message: $MESSAGE
      answer: 'Noted: '
    assert:
      - expr: ".data.answered == true"
        check: the agent has answered
```
