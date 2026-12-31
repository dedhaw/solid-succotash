---
aliases:
  primary:
    - '{persona} asks the agent "{message}"'
---

# When: ask the agent

Types the message in the agent tab and presses Enter.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: ask-agent
operations:
  - call:
      surface: web
      module: chat
      verb: send
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.sent == true"
        check: the message was sent
```
