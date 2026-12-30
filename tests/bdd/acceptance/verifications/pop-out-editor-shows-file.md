---
aliases:
  verification:
    - '{persona} sees "{text}" in the file "{file}" of the pop-out editor window'
---

# Then: the pop-out editor shows a file of the worktree

The file is opened from the window's own file tree and read in the editor.
Every fixture repository has the same file names, so the text is what proves
whose worktree the window is on.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: pop-out-editor-shows-file
operations:
  - call:
      surface: web
      module: shell-state
      verb: ownWindowFileShows
    body:
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.shown == true"
        check: the file from the selected worktree is shown
```
