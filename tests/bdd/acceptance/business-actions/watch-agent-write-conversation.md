---
aliases:
  primary:
    - '{persona} watches the agent write the conversation to its last words "{text}"'
---

# When: watch the agent write

Touches nothing. Looks at the conversation five times a second until the agent
has said the text: how far the newest words are from the bottom of the screen.
What it saw is kept for the Then.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: watch-agent-write-conversation
operations:
  - call:
      surface: web
      module: scrolling
      verb: watchToEnd
    body:
      text: $TEXT
    assert:
      - expr: ".data.ended == true"
        check: the agent has said its last words
```
