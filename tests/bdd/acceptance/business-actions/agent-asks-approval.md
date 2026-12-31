---
aliases:
  fast:
    - '{persona} has asked the agent "{message}" and it waits for her approval'
---

# Given: an agent waits to be allowed a command

Sends the message in the agent tab. The stand-in agent (tests/bdd/fakes) asks
to be allowed a command when it is told "please run ...".

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-asks-approval
operations:
  - call:
      surface: web
      module: approvals
      verb: ask
    body:
      message: $MESSAGE
    assert:
      - expr: ".data.waiting == true"
        check: the agent asks and has not run it
```
