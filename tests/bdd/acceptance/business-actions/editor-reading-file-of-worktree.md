---
aliases:
  fast:
    - '{persona} is reading "{file}" from the "{branch}" worktree of "{repo}"'
---

# Given: a file of a linked worktree is open in the editor

Selects the worktree in the sidebar and opens the file from a new editor tab, so the scenario starts with one tab open.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: editor-reading-file-of-worktree
operations:
  - call:
      surface: web
      module: editor-tabs
      verb: openFromWorktree
    body:
      repo: $REPO
      branch: $BRANCH
      file: $FILE
    assert:
      - expr: ".data.opened == true"
        check: the file is open in the editor
```
