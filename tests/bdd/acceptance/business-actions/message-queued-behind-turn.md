---
aliases:
  fast:
    - '{persona} has queued the message "{message}" behind the turn of the agent of "{repo}"'
---

# Given: a message waits for the turn to end

Sends it while the agent works. The agent has not been sent it.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: message-queued-behind-turn
operations:
  - call:
      surface: web
      module: chat
      verb: queueUp
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.queued == true"
        check: the message waits in the queue
  - call:
      surface: daemon
      module: agents
      verb: heard
    body:
      repo: $REPO
      message: $MESSAGE
    assert:
      - expr: ".data.heard == false"
        check: the agent was not sent it
```
