---
aliases:
  fast:
    - '{persona} has the file "{file}" with mixed line endings in "{repo}" for the editor'
---

# Given: a file mixes line endings

Writes a four-line file through the daemon whose lines end in CRLF and LF by
turns, the way a file touched on Windows and on a Mac ends up. Put it before
the step that opens Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: editor-mixed-endings-file
operations:
  - call:
      surface: daemon
      module: editor
      verb: seedMixedEndings
    body:
      repo: $REPO
      file: $FILE
    assert:
      - expr: ".data.seeded == true"
        check: the daemon wrote the file
```
