---
aliases:
  verification:
    - '{persona} has "{text}" in the file "{file}" of "{repo}" on the machine'
---

# Then: a file on the machine holds the text

Reads the file through the daemon, not what the editor shows: that keeps unsaved
text too.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: file-on-machine-contains
operations:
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
        check: the file holds the text
```
