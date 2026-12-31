---
aliases:
  verification:
    - '{persona} can send the queued message "{message}" to the agent herself'
---

# Then: a held queue is sent by hand

With Send beside "Queue paused".

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: queued-message-sent-by-hand
operations:
  - call:
      surface: web
      module: chat
      verb: release
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.answered == true"
        check: the agent answers it
```
