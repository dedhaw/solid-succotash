---
aliases:
  fast:
    - '{persona} has asked the agent "{message}" and it shows her that "{old}" in "{file}" becomes "{new}"'
---

# Given: an agent waits for a change to a file to be allowed

Sends the message in the agent tab, and reads the change the agent shows.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-asks-to-change-file
operations:
  - call:
      surface: web
      module: edits
      verb: askChange
    body:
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
