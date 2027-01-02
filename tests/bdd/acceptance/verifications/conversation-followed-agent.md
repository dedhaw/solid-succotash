---
aliases:
  verification:
    - 'the newest words of the conversation stayed in view for {persona} all the while'
---

# Then: the conversation followed the agent

Judges what the When saw. At every look the end of the conversation was within
a few lines of the bottom of the screen, and at the last look on it; it never
went back up; it grew by many screens meanwhile; nothing offered a way to the
latest.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: conversation-followed-agent
operations:
  - call:
      surface: web
      module: scrolling
      verb: followed
    assert:
      - expr: ".data.followed == true"
        check: the end of the conversation was in view at every look
```
