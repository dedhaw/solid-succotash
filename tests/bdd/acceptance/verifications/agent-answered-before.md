---
aliases:
  verification:
    - '{persona} finds the agent answered "{first}" before "{second}"'
---

# Then: which message the agent answered first

Reads the agent's messages in the tab in front.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-answered-before
operations:
  - call:
      surface: web
      module: chat
      verb: answeredBefore
    body:
      first: $FIRST
      second: $SECOND
    assert:
      - expr: ".data.inOrder == true"
        check: they were answered in this order
```
