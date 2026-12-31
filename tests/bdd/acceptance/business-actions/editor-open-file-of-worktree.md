---
aliases:
  primary:
    - '{persona} opens the file "{file}" of the "{branch}" worktree of "{repo}" in the editor'
---

# When: open a file of another worktree

The user selects another worktree of the repository in the sidebar and opens
one of its files from the Files tab of the Environment tray. The files that
were open stay open in their tabs.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: editor-open-file-of-worktree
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
