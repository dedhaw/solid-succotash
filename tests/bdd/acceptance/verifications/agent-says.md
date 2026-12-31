---
aliases:
  verification:
    - '{persona} sees the agent say "{text}"'
---

# Then: the agent says something

Reads the agent's messages in the tab in front.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-says
operations:
  - call:
      surface: web
      module: chat
      verb: says
    body:
      text: $TEXT
    assert:
      - expr: ".data.said == true"
        check: the agent said it
```
