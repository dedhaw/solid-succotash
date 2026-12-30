---
aliases:
  fast:
    - '{persona} has brought the "{tab}" tab to the front of the main area'
---

# Given: a main tab is in front

Which tab is in front lives in the window, so this is a click on the tab.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: main-tab-brought-to-front
operations:
  - call:
      surface: web
      module: shell
      verb: showMainTab
    body:
      tab: $TAB
    assert:
      - expr: ".data.shown == true"
        check: the tab is in front
```
