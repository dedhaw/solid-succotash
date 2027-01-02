---
aliases:
  fast:
    - '{persona} has had the agent tell its long story in the conversation'
---

# Given: a conversation far longer than the screen

Sends "please tell the long story" in the agent tab and waits for the stand-in's
last words. The story is forty chapters of paragraphs, lists and code, with a
file read before each: many screens of it.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: conversation-holds-long-story
operations:
  - call:
      surface: web
      module: scrolling
      verb: hearLongStory
    assert:
      - expr: ".data.heard == true"
        check: the agent has told the whole story
```
