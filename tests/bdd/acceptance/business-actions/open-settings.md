---
aliases:
  primary:
    - '{persona} opens Settings'
---

# When: open Settings

Clicks Settings at the foot of the sidebar.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-settings
operations:
  - call:
      surface: web
      module: settings
      verb: open
    assert:
      - expr: ".data.opened == true"
        check: Settings is on screen
```
