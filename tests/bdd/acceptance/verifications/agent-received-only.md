---
aliases:
  verification:
    - 'the agent of "{repo}" has received "{first}" and then "{second}", and nothing else'
---

# Then: what the agent was sent, in order

Everything the stand-in agent was sent, word for word.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-received-only
operations:
  - call:
      surface: daemon
      module: agents
      verb: heardAll
    body:
      repo: $REPO
      first: $FIRST
      second: $SECOND
    assert:
      - expr: ".data.heard == true"
        check: the agent was sent these two messages and no other
```
