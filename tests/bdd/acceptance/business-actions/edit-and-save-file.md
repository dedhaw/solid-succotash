---
aliases:
  primary:
    - '{persona} adds "{text}" to the file "{file}" and saves it'
---

# When: edit a file and save it

The user opens a file of the selected worktree from the Files tab of the
Environment tray, types into it and saves with Cmd/Ctrl+S (the editor's only
way to save). The text is typed one key at a time, so it may use lowercase
letters, digits and spaces only.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: edit-and-save-file
operations:
  - call:
      surface: web
      module: editor
      verb: addTextAndSave
    body:
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.saved == true"
        check: the daemon accepted the save
```
