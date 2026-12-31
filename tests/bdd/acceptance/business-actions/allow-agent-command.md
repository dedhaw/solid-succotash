---
aliases:
  primary:
    - '{persona} allows the agent''s command'
---

# When: allow what the agent asks

With Allow on the request in the chat.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: allow-agent-command
operations:
  - call:
      surface: web
      module: approvals
      verb: allow
    assert:
      - expr: ".data.answered == true"
        check: the request was allowed
```
