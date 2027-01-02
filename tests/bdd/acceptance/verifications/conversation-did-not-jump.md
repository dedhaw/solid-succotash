---
aliases:
  verification:
    - 'nothing {persona} was reading in the conversation jumped'
---

# Then: scrolling moved the conversation and nothing else

Judges what the When saw, frame by frame. The rows under the Environment tray's
bottom edge (all rows, when the tray does not float over the conversation) must
each have moved up by what was scrolled: not apart from each other, not down,
not by more or less. And the conversation never went back up. The rows beside
the tray are left out: they are wrapped again as they pass it.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: conversation-did-not-jump
operations:
  - call:
      surface: web
      module: scrolling
      verb: stayedStill
    assert:
      - expr: ".data.still == true"
        check: every row on screen moved by just what was scrolled
```
