---
aliases:
  primary:
    - '{persona} scrolls all the way down the conversation'
---

# When: scroll to the end of a conversation

Scrolls down until nothing is left under what is on screen.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: scroll-to-end-of-conversation
operations:
  - call:
      surface: web
      module: scrolling
      verb: scrollToEnd
    assert:
      - expr: ".data.atEnd == true"
        check: the conversation is at its end
```
