---
aliases:
  verification:
    - '{persona} sees the top bar say Settings and offer nothing for the workspace behind it'
---

# Then: the top bar belongs to Settings

The top bar's title is Settings. The repository switcher, the sidebar button
and the Environment button act on the workspace behind it, so none of them can
be reached.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: settings-owns-top-bar
operations:
  - call:
      surface: web
      module: settings
      verb: topBar
    assert:
      - expr: ".data.settings == true"
        check: the top bar says Settings
      - expr: ".data.switcher == false"
        check: the repository switcher is out of reach
      - expr: ".data.sidebarButton == false"
        check: the sidebar button is out of reach
      - expr: ".data.environmentButton == false"
        check: there is no Environment button
```
