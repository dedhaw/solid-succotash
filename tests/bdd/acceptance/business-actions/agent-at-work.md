---
aliases:
  fast:
    - '{persona} has asked the agent "{message}" and it is at work'
---

# Given: an agent is in the middle of a turn

Sends the message in the agent tab. The stand-in agent (tests/bdd/fakes)
starts a turn for a message that begins with "wait for me" and does not end it.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-at-work
operations:
  - call:
      surface: web
      module: chat
      verb: ask
    body:
      message: $MESSAGE
      answer: Working on it
    assert:
      - expr: ".data.answered == true"
        check: the agent has started
```
