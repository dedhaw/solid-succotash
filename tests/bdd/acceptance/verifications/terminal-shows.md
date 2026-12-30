---
aliases:
  verification:
    - '{persona} sees "{text}" in the terminal'
---

# Then: the terminal shows text

The terminal in front shows the text. Assert on output the command printed,
never on the command itself: what was typed is on screen either way.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: terminal-shows
operations:
  - call:
      surface: web
      module: terminal
      verb: shows
    body:
      text: $TEXT
    assert:
      - expr: ".data.shown == true"
        check: the terminal shows the expected output
```
