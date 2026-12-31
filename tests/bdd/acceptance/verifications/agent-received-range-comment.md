---
aliases:
  verification:
    - 'the agent of "{repo}" has received "{comment}" on lines {from} to {to} of "{file}", which say "{first}" and "{last}"'
---

# Then: the agent received a comment on several lines

Compares the whole message the stand-in agent was sent, word for word.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-received-range-comment
operations:
  - call:
      surface: daemon
      module: agents
      verb: heardRange
    body:
      repo: $REPO
      file: $FILE
      from: $FROM
      to: $TO
      first: $FIRST
      last: $LAST
      comment: $COMMENT
    assert:
      - expr: ".data.heard == true"
        check: the agent was sent the comment, its file, its lines and what they say
```
