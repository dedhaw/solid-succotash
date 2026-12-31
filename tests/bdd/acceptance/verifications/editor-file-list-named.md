---
aliases:
  verification:
    - '{persona} sees that the editor shows a file of the worktree "{name}"'
---

# Then: the editor says which worktree the file is in

The header of the file in front carries the file's full path, which names
the worktree's folder.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: editor-file-list-named
operations:
  - call:
      surface: web
      module: editor-tabs
      verb: listsFilesOf
    body:
      name: $NAME
    assert:
      - expr: ".data.named == true"
        check: the file list names its worktree
```
