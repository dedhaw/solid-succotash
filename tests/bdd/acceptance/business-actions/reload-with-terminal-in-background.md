---
aliases:
  primary:
    - '{persona} reloads Workspace while that terminal is in a background tab'
---

# When: reload with a terminal in a background tab

The user reloads the page. Every terminal reconnects, including the ones
whose tabs are not in front and so have not been laid out.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: reload-with-terminal-in-background
operations:
  - call:
      surface: web
      module: terminal-output
      verb: reloadWithTerminals
    assert:
      - expr: ".data.reloaded == true"
        check: Workspace reloaded and lists the terminals again
```
