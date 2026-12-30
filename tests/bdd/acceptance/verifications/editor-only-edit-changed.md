---
aliases:
  verification:
    - '{persona} finds that the editor changed nothing but "{text}" in the file "{file}" of "{repo}"'
---

# Then: a small edit is a small change on disk

Reads the file through the daemon. Taking the typed text out again must give
back the seeded bytes exactly: every line still ends the way it did.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: editor-only-edit-changed
operations:
  - call:
      surface: daemon
      module: editor
      verb: onlyAdded
    body:
      repo: $REPO
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.added == true"
        check: the typed text is on disk
      - expr: ".data.untouched == true"
        check: every other byte, line endings included, is as it was
```
