---
aliases:
  verification:
    - '{persona} finds the message "{message}" in the conversation with the agent of "{repo}", sent once after "{first}" and no longer queued'
---

# Then: the agent read the queued message, once

The message is one of Dana's in the conversation and waits no more. The
stand-in agent was sent it once: a message that the app sent again when the
turn ended would be there twice.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: queued-message-read-in-turn
operations:
  - call:
      surface: web
      module: chat
      verb: saidFromQueue
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.said == true"
        check: the message is in the conversation once and the queue is empty
  - call:
      surface: daemon
      module: agents
      verb: heardAll
    body:
      repo: $REPO
      first: $FIRST
      second: $MESSAGE
    assert:
      - expr: ".data.heard == true"
        check: the agent was sent these two messages and no other
```
