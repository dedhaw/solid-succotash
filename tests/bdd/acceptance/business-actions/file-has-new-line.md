---
aliases:
  fast:
    - 'the file "{file}" of "{repo}" has the new line "{line}"'
---

# Given: a file has a change that is not committed

Adds the line through the daemon. Put it before the step that opens Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: file-has-new-line
operations:
  - call:
      surface: daemon
      module: files
      verb: addLine
    body:
      repo: $REPO
      file: $FILE
      line: $LINE
    assert:
      - expr: ".data.added == true"
        check: the file has the line
```
