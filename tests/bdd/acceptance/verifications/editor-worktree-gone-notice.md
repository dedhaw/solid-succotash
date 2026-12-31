---
aliases:
  verification:
    - '{persona} sees in the editor that the worktree of "{file}" is gone and that "{text}" can still be copied'
---

# Then: unsaved text outlives its worktree

The file's tab is still there with the typed text in it, and a notice says
the worktree no longer exists and offers to copy the text.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: editor-worktree-gone-notice
operations:
  - call:
      surface: web
      module: editor-tabs
      verb: goneNotice
    body:
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.offered == true"
        check: the editor keeps the text and offers to copy it
```
