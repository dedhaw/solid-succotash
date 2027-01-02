---
aliases:
  primary:
    - '{persona} scrolls down through the conversation'
---

# When: scroll down through a conversation

Scrolls down a step of the wheel each frame, for eighty frames, and looks at
every frame: where each row on screen is. What it saw is kept for the Then.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: scroll-down-conversation
operations:
  - call:
      surface: web
      module: scrolling
      verb: scrollDown
    assert:
      - expr: ".data.scrolled == true"
        check: the conversation scrolled a long way down
```
