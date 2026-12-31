---
aliases:
  fast:
    - '{persona} has removed the queued message "{message}"'
---

# Given: a message was taken out of the queue

With the button on the message.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: queued-message-removed
operations:
  - call:
      surface: web
      module: chat
      verb: drop
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.dropped == true"
        check: the message is not in the queue
```
