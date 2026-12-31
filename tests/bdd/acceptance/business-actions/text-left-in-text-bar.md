---
aliases:
  fast:
    - '{persona} has left "{text}" in the text bar of the agent'
---

# Given: something typed and not sent

Types it in the agent tab and leaves it there.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: text-left-in-text-bar
operations:
  - call:
      surface: web
      module: review-comments
      verb: typed
    body:
      text: $TEXT
    assert:
      - expr: ".data.typed == true"
        check: the text bar has the text
```
