---
aliases:
  verification:
    - '{persona} can go on with the "{harness}" conversation that began with "{message}"'
---

# Then: the conversation goes on

Reads the conversation in front, then asks its agent what was said first: the
agent knows only if its own conversation was opened again.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: harness-chat-goes-on
operations:
  - call:
      surface: web
      module: harnesses
      verb: goesOn
    body:
      harness: $HARNESS
      message: $MESSAGE
    assert:
      - expr: ".data.shown == true"
        check: that conversation is in front
      - expr: ".data.knows == true"
        check: its agent still knows it
```
