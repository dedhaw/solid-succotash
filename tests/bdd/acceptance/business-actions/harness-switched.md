---
aliases:
  fast:
    - '{persona} has picked "{harness}" in the tab of that chat'
---

# Given: another agent CLI was picked in the same tab

The chat ends and the tab begins an empty conversation.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: harness-switched
operations:
  - call:
      surface: web
      module: harnesses
      verb: switchTo
    body:
      harness: $HARNESS
    assert:
      - expr: ".data.left == true"
        check: the tab has an empty conversation
```
