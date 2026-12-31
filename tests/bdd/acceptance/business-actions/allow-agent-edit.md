---
aliases:
  primary:
    - '{persona} allows the agent''s change'
---

# When: allow a change to a file

With Allow on the request in the chat.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: allow-agent-edit
operations:
  - call:
      surface: web
      module: approvals
      verb: allow
    assert:
      - expr: ".data.answered == true"
        check: the change was allowed
```
