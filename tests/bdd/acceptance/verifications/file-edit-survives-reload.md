---
aliases:
  verification:
    - '{persona} still sees "{text}" in the file "{file}" of "{repo}" after reloading Workspace'
---

# Then: a saved edit survives a reload

Two checks. The window is reloaded, the file reopened from the main worktree
and read back in the editor; and the daemon is asked for the file directly, so
a pass means the text is on disk, not remembered by the browser.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: file-edit-survives-reload
operations:
  - call:
      surface: web
      module: editor
      verb: showsAfterReload
    body:
      repo: $REPO
      branch: main
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.shown == true"
        check: the reopened file shows the saved text
  - call:
      surface: daemon
      module: files
      verb: contains
    body:
      repo: $REPO
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.contains == true"
        check: the daemon has the saved text on disk
```
