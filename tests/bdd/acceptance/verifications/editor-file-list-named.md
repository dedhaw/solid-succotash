---
aliases:
  verification:
    - '{persona} sees that the editor lists the files of "{name}"'
---

# Then: the file list says whose files it shows

The header above the file tree names the worktree. A popped-out editor has
no sidebar, so this is the only place that says it.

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
