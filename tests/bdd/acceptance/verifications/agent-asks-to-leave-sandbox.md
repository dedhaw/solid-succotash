---
aliases:
  verification:
    - '{persona} is asked to approve "{command}" outside the sandbox'
---

# Then: the agent asks to leave the sandbox

The request says that the command runs outside the sandbox, and the agent has not
run it there.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-asks-to-leave-sandbox
operations:
  - call:
      surface: web
      module: approvals
      verb: asksOutside
    body:
      command: $COMMAND
    assert:
      - expr: ".data.asked == true"
        check: the agent asks first, and the request says so
```
