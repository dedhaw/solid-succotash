---
aliases:
  fast:
    - '{persona} has typed "{text}" in the editor without saving, in the file "{file}" of the "{branch}" worktree of "{repo}"'
---

# Given: a file has unsaved text in the editor

Unsaved text lives in the window, so this is done by hand: select the
worktree, open the file, type. Lowercase letters, digits and spaces only.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: editor-unsaved-text
operations:
  - call:
      surface: web
      module: editor-tabs
      verb: typeWithoutSaving
    body:
      repo: $REPO
      branch: $BRANCH
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.unsaved == true"
        check: the tab shows unsaved changes
```
