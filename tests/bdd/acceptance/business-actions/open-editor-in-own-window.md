---
aliases:
  primary:
    - '{persona} opens the Editor in a window of its own'
---

# When: open the Editor in its own window

The page the pop-out button opens: the Editor alone, with no sidebar to pick
a worktree in. It is loaded in the same browser, so it has what the main
window remembered and nothing else.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: open-editor-in-own-window
operations:
  - call:
      surface: web
      module: shell-state
      verb: openEditorWindow
    assert:
      - expr: ".data.opened == true"
        check: the window shows only the Editor
```
