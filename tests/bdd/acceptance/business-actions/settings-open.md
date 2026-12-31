---
aliases:
  fast:
    - '{persona} has Settings open'
---

# Given: Settings is on screen

Clicks Settings at the foot of the sidebar.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: settings-open
operations:
  - call:
      surface: web
      module: settings
      verb: open
    assert:
      - expr: ".data.opened == true"
        check: Settings is on screen
```
