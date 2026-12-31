---
aliases:
  primary:
    - '{persona} opens the file "{file}" of "{repo}" in the editor'
---

# When: open a file of another repository in the editor

The user switches to the repository's main worktree and opens the file from
the tree. Files that were already open stay open.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: editor-open-file-of-repository
operations:
  - call:
      surface: web
      module: editor-tabs
      verb: openFromRepository
    body:
      repo: $REPO
      file: $FILE
    assert:
      - expr: ".data.opened == true"
        check: the file is open in the editor
```
