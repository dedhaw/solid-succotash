---
aliases:
  fast:
    - '{persona} has always allowed the agent to run "{command}" in this chat'
---

# Given: a command is always allowed in this chat

Allows it with "Always allow", and has the agent run it once more to see that
it no longer asks.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: command-always-allowed
operations:
  - call:
      surface: web
      module: approvals
      verb: allowAlways
    body:
      command: $COMMAND
    assert:
      - expr: ".data.unasked == true"
        check: the agent runs it again without asking
```
