---
aliases:
  fast:
    - '{persona} has changed the queued message "{message}" to "{changed}"'
---

# Given: a queued message was changed

A press on it puts it in the text bar, and Enter saves the change.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: queued-message-changed
operations:
  - call:
      surface: web
      module: chat
      verb: change
    body:
      message: $MESSAGE
      changed: $CHANGED
    assert:
      - expr: ".data.changedIt == true"
        check: the queue has the changed message
```
