---
aliases:
  fast:
    - '{persona} has gone back up in the conversation'
---

# Given: the reader is far from the end

Scrolls the conversation a long way back up, a step each frame. It stays far
from both ends: nothing earlier is brought in, and the end is screens away.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: conversation-gone-back-up
operations:
  - call:
      surface: web
      module: scrolling
      verb: goBackUp
    assert:
      - expr: ".data.up == true"
        check: the end is far below what is on screen
```
