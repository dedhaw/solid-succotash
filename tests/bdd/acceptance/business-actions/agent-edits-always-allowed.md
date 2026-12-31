---
aliases:
  fast:
    - '{persona} has let the agent "{message}" and always allowed its edits in this chat'
---

# Given: the agent may change files unasked

Allows one change with "Always allow edits in this chat".

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-edits-always-allowed
operations:
  - call:
      surface: web
      module: edits
      verb: allowAlways
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.changed == true"
        check: the change was made
```
