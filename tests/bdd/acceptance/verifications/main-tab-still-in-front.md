---
aliases:
  verification:
    - '{persona} finds the "{tab}" tab still in front'
---

# Then: the tab is still in front

Reads which kind of tab (Editor, Terminal, ...) is in front of the focused pane.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: main-tab-still-in-front
operations:
  - call:
      surface: web
      module: shell-state
      verb: tabInFront
    body:
      tab: $TAB
    assert:
      - expr: ".data.inFront == true"
        check: the tab that was in front is in front again
```
