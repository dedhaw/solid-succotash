---
aliases:
  fast:
    - '{persona} has the file "{file}" of "{repo}" open in the editor'
---

# Given: a file of a repository is open in the editor

Selects the repository's main worktree and opens the file from the tree, so
the scenario starts with one tab open.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: editor-file-open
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
