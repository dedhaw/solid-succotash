---
aliases:
  verification:
    - '{persona} sees the terminal tab marked as ended, with no exit code warning'
---

# Then: the terminal's tab says "ended", not a failure

The tab of the terminal in front says the shell ended, in the plain style, and
neither the tab nor the terminal shows an exit code: leaving your own shell is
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
      - expr: '.data.label == "ended"'
        check: the tab says the shell ended
      - expr: ".data.quietly == true"
        check: no exit code or warning is shown for the user's own shell
```
