---
aliases:
  primary:
    - '{persona} scrolls up in the conversation'
---

# When: scroll up while the agent writes

Scrolls up by some hundred pixels, a step each frame.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: scroll-up-conversation
operations:
  - call:
      surface: web
      module: scrolling
      verb: scrollUp
    assert:
      - expr: ".data.up == true"
        check: the end is below what is on screen
```
