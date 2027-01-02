---
aliases:
  verification:
    - '{persona} sees the end of the conversation, "{text}", and no offer to jump to the latest'
---

# Then: the reader is back at the end

The agent's last words are on screen, whole, and "Jump to latest" is gone: the
conversation follows what comes next again.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: conversation-end-in-view
operations:
  - call:
      surface: web
      module: scrolling
      verb: atEnd
    body:
      text: $TEXT
    assert:
      - expr: ".data.there == true"
        check: the last words are on screen and nothing offers a way to them
```
