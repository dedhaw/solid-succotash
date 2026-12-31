---
aliases:
  primary:
    - '{persona} denies the agent''s change and tells it "{reason}"'
---

# When: deny a change to a file

With Deny on the request in the chat, and what to do instead.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: deny-agent-edit
operations:
  - call:
      surface: web
      module: approvals
      verb: deny
    body:
      reason: $REASON
    assert:
      - expr: ".data.answered == true"
        check: the change was denied
```
