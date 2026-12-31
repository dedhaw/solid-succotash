---
aliases:
  verification:
    - '{persona} finds her "{tab}" tab still open'
---

# Then: a tab is still open

A tab of that kind is still on the selected workspace's stage, in front or not.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: tab-still-open
operations:
  - call:
      surface: web
      module: shell-state
      verb: tabOpen
    body:
      tab: $TAB
    assert:
      - expr: ".data.open == true"
        check: the tab is there
```
