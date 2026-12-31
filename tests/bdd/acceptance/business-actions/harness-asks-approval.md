---
aliases:
  fast:
    - '{persona} has told the agent "{harness}" "{message}" and it waits for her approval'
---

# Given: another agent CLI waits to be allowed a command

Picks the CLI in the model menu and sends the message. The stand-ins
(tests/bdd/fakes) ask to be allowed a command when they are told
"please run ...".

```yaml runspec=fast
version: 2
source:
  kind: action
  id: harness-asks-approval
operations:
  - call:
      surface: web
      module: harnesses
      verb: tellToRun
    body:
      harness: $HARNESS
      message: $MESSAGE
    assert:
      - expr: ".data.silent == true"
        check: the agent asks, and has not said that it ran it
```
