---
aliases:
  verification:
    - '{persona} finds the message "{message}" to the agent of "{repo}" still queued and not sent'
---

# Then: the queue is held

After the turn has ended, and for a moment longer. The agent was not sent it.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: queued-message-held
operations:
  - call:
      surface: web
      module: chat
      verb: held
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.held == true"
        check: the message is held in the queue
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
