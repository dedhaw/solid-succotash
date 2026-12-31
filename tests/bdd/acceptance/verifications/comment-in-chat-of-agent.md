---
aliases:
  verification:
    - '{persona} finds her comment "{text}" in the chat that began with "{first}"'
---

# Then: the comments went to the right agent

Reads the conversation in front.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: comment-in-chat-of-agent
operations:
  - call:
      surface: web
      module: agent-tabs
      verb: inChat
    body:
      first: $FIRST
      text: $TEXT
    assert:
      - expr: ".data.found == true"
        check: the comment is in that conversation
```
