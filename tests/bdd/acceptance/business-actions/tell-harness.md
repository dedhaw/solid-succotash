---
aliases:
  primary:
    - '{persona} tells the agent "{harness}" "{message}"'
---

# When: say something to another agent CLI

Picks the CLI in the model menu of the agent tab, which starts a new
conversation, and sends the message.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: tell-harness
operations:
  - call:
      surface: web
      module: harnesses
      verb: tell
    body:
      harness: $HARNESS
      message: $MESSAGE
    assert:
      - expr: ".data.sent == true"
        check: the message was sent
```
