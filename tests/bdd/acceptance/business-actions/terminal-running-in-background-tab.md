---
aliases:
  fast:
    - '{persona} has "{command}" running in a terminal and a second terminal open in front of it'
---

# Given: a terminal in a background tab

The user runs a command in a new terminal, waits for it to print `started`,
and opens a second terminal, so the first is now in a background tab.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: terminal-running-in-background-tab
operations:
  - call:
      surface: web
      module: terminal-output
      verb: runThenOpenAnother
    body:
      command: $COMMAND
    assert:
      - expr: ".data.ready == true"
        check: the command started and a second terminal is in front
```
