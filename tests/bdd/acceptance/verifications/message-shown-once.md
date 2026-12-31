---
aliases:
  verification:
    - '{persona} sees her message "{message}" once in the conversation'
---

# Then: a message is shown once

Reads the user's own messages in the agent tab in front.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: message-shown-once
operations:
  - call:
      surface: web
      module: chat
      verb: mine
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.times == 1"
        check: the message is there once
```
