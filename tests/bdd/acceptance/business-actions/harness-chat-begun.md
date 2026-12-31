---
aliases:
  fast:
    - '{persona} has begun a new chat with "{harness}" by saying "{message}"'
---

# Given: a chat with an agent CLI

In an agent tab of its own, opened with New agent in the Environment tray.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: harness-chat-begun
operations:
  - call:
      surface: web
      module: harnesses
      verb: startChat
    body:
      harness: $HARNESS
      message: $MESSAGE
    assert:
      - expr: ".data.answered == true"
        check: the agent answered
```
