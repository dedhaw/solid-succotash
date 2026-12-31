---
aliases:
  primary:
    - '{persona} denies the agent''s command and tells it "{reason}"'
---

# When: deny what the agent asks

With Deny on the request in the chat, and a word on what to do instead.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: deny-agent-command
operations:
  - call:
      surface: web
      module: approvals
      verb: deny
    body:
      reason: $REASON
    assert:
      - expr: ".data.answered == true"
        check: the request was denied
```
