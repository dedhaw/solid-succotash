---
aliases:
  fast:
    - '{persona} has told the agent "{harness}" "{message}" and it is at work'
---

# Given: an agent CLI is in the middle of a turn

The stand-ins (tests/bdd/fakes) work until they are stopped when a message
begins with "wait for me".

```yaml runspec=fast
version: 2
source:
  kind: action
  id: harness-at-work
operations:
  - call:
      surface: web
      module: harnesses
      verb: setToWork
    body:
      harness: $HARNESS
      message: $MESSAGE
    assert:
      - expr: ".data.working == true"
        check: the agent is at work
```
