---
aliases:
  fast:
    - '{persona} has asked the agent "{message}" and it has put a question to her'
---

# Given: an agent waits for an answer to a question

Sends the message in the agent tab. The stand-in agent (tests/bdd/fakes) has
questions of its own for a few messages.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-asks-question
operations:
  - call:
      surface: web
      module: questions
      verb: ask
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.waiting == true"
        check: the agent waits for the answer
```
