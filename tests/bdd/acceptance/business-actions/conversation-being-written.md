---
aliases:
  fast:
    - '{persona} has the agent telling a story slowly in the conversation'
---

# Given: an agent that is still writing

Sends "please tell it slowly" in the agent tab: the stand-in says a story a few
words at a time, for about twenty seconds. Waits until there is more of it than
fits on screen, and it is still going.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: conversation-being-written
operations:
  - call:
      surface: web
      module: scrolling
      verb: hearSlowStory
    assert:
      - expr: ".data.writing == true"
        check: the agent is writing and there is something to scroll
```
