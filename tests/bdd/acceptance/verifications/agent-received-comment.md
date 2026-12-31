---
aliases:
  verification:
    - 'the agent of "{repo}" has received "{comment}" on line {number} of "{file}", which says "{line}"'
---

# Then: the agent received the comment

Compares the whole message the stand-in agent was sent, word for word.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-received-comment
operations:
  - call:
      surface: daemon
      module: agents
      verb: heardComment
    body:
      repo: $REPO
      file: $FILE
      line: $NUMBER
      quoted: $LINE
      comment: $COMMENT
    assert:
      - expr: ".data.heard == true"
        check: the agent was sent the comment, its file, its line and what the line says
```
