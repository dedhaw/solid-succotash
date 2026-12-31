---
aliases:
  verification:
    - '{persona} sees the terminal tab marked as ended, with no exit code warning'
---

# Then: the terminal says "Ended", not a failure

The terminal the scenario opened says its shell ended, in the plain style, and
neither those words nor the terminal show an exit code: leaving your own shell is
not an error, whatever status the last command left behind.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: terminal-tab-ended-quietly
operations:
  - call:
      surface: web
      module: terminal-output
      verb: endedQuietly
    assert:
      - expr: '.data.label == "Ended"'
        check: the terminal says the shell ended
      - expr: ".data.quietly == true"
        check: no exit code or warning is shown for the user's own shell
```
