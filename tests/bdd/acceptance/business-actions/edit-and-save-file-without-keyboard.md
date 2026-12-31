---
aliases:
  primary:
    - '{persona} adds "{text}" to the file "{file}" and saves it without a keyboard'
---

# When: edit a file and save it with what is on screen

The user opens a file of the selected worktree, types into it (an on-screen
keyboard has letters, not Cmd+S) and saves with a control of the editor.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: edit-and-save-file-without-keyboard
operations:
  - call:
      surface: web
      module: editor-tabs
      verb: typeWithoutSavingInSelected
    body:
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.unsaved == true"
        check: the editor shows the file as edited
  - call:
      surface: web
      module: editor
      verb: saveWithoutKeyboard
    assert:
      - expr: ".data.saved == true"
        check: the editor offers a control that saves the file
```
