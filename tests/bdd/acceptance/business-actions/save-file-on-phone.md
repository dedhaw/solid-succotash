---
aliases:
  primary:
    - '{persona} adds "{text}" to the file "{file}" on the phone and taps Save'
---

# When: edit a file on a phone and save it

Opens the file from the Environment tray, types into it (an on-screen keyboard
has letters, not Cmd+S) and saves with the button in the file's header.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: save-file-on-phone
operations:
  - call:
      surface: web
      module: phone
      verb: editAndSave
    body:
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.saved == true"
        check: the editor says the file is saved
```
