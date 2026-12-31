---
aliases:
  fast:
    - '{persona} has a script "{name}" in "{repo}" that says when its terminal is resized'
---

# Given: a script that reports terminal resizes

Writes a small shell script into the repository through the daemon. It prints
`started`, then `resized` each time the terminal it runs in is told its size
changed. Put this step after the repository is in Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: terminal-resize-script
operations:
  - call:
      surface: daemon
      module: terminal-scripts
      verb: resizeReporter
    body:
      repo: $REPO
      name: $NAME
    assert:
      - expr: ".data.written == true"
        check: the script is in the repository
```
