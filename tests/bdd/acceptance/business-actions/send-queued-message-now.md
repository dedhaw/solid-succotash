---
aliases:
  primary:
    - '{persona} sends the queued message "{message}" right away'
---

# When: send a queued message without waiting

With "Send now" on the message, which stops the agent.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: send-queued-message-now
operations:
  - call:
      surface: web
      module: chat
      verb: sendNow
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.pressed == true"
        check: the button was pressed
```
