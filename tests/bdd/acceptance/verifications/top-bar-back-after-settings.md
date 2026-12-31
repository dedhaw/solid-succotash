---
aliases:
  verification:
    - '{persona} sees "{repo}" in the top bar again, with the controls for its workspace'
---

# Then: the top bar belongs to the workspace again

The repository switcher names the open repository, the title Settings is gone,
and the sidebar and Environment buttons are back.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: top-bar-back-after-settings
operations:
  - call:
      surface: web
      module: settings
      verb: topBar
    body:
      repo: $REPO
    assert:
      - expr: ".data.back == true"
        check: the switcher names the repository
      - expr: ".data.settings == false"
        check: the title Settings is gone
      - expr: ".data.sidebarButton == true"
        check: the sidebar button is back
      - expr: ".data.environmentButton == true"
        check: the Environment button is back
```
