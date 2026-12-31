---
aliases:
  primary:
    - '{persona} closes Settings'
---

# When: close Settings

Clicks the button that closes Settings.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: close-settings
operations:
  - call:
      surface: web
      module: settings
      verb: close
    assert:
      - expr: ".data.closed == true"
        check: Settings is gone
```
