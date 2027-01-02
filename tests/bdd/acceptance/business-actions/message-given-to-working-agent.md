---
aliases:
  fast:
    - '{persona} has written the message "{message}" to the agent of "{repo}" while it works, and the agent has it'
---

# Given: the working agent holds a message

Sends it while the agent works. This agent takes a message during a turn (the
stand-in does when it is told "take notes while you ..."), so the app gives it
the message at once. The agent has not read it yet: in the window it still
waits in the queue.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: message-given-to-working-agent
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
      verb: heardSoon
    body:
      repo: $REPO
      message: $MESSAGE
    assert:
      - expr: ".data.heard == true"
        check: the agent was sent it while it works
```
