---
aliases:
  verification:
    - 'the agent of "{repo}" has received "{comment}" about "{file}" and "{second}" about "{other}" in one message'
---

# Then: the agent received two comments at once

Everything the stand-in agent was sent.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-received-two-comments
operations:
  - call:
      surface: daemon
      module: agents
      verb: heardTwo
    body:
      repo: $REPO
      file: $FILE
      comment: $COMMENT
      other: $OTHER
      second: $SECOND
    assert:
      - expr: ".data.heard == true"
        check: the agent was sent one message with both comments
```
