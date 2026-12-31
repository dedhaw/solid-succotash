---
aliases:
  verification:
    - '{persona} finds every line up to "{last}" in order when scrolling back through the terminal'
---

# Then: the terminal kept every line of a burst

The user scrolls back through the terminal in front, from the newest line to
the oldest it kept, and every numbered line is there once, in order, ending
with `last`. The terminal keeps its newest 10,000 lines, so that is how far
back the check reaches; a line dropped on the way to the screen leaves a gap
in them.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: terminal-kept-every-line
operations:
  - call:
      surface: web
      module: terminal-output
      verb: keptEveryLine
    body:
      last: $LAST
    assert:
      - expr: ".data.complete == true"
        check: no line is missing or out of order in the terminal's scrollback
```
