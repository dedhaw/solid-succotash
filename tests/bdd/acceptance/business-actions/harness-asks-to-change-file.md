---
aliases:
  fast:
    - '{persona} has told the agent "{harness}" "{message}" and it shows her that "{old}" in "{file}" becomes "{new}"'
---

# Given: another agent CLI waits for a change to a file to be allowed

Picks the CLI in the model menu, sends the message and reads the change the
agent shows.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: harness-asks-to-change-file
operations:
  - call:
      surface: web
      module: harnesses
      verb: askChange
    body:
      harness: $HARNESS
      message: $MESSAGE
      file: $FILE
      old: $OLD
      new: $NEW
    assert:
      - expr: ".data.waiting == true"
        check: the change is there to be allowed
      - expr: ".data.shown == true"
        check: it says what goes and what comes
```
