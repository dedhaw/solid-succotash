---
aliases:
  fast:
    - '{persona} has run "{command}" in a new terminal and it said "{text}"'
---

# Given: a command has run in a terminal

Opens a new terminal in the selected worktree and runs the command. What it said
is on screen before the scenario goes on.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: terminal-command-run
operations:
  - call:
      surface: web
      module: terminal
      verb: run
    body:
      command: $COMMAND
    assert:
      - expr: ".data.ran == true"
        check: the command was entered
  - call:
      surface: web
      module: terminal
      verb: shows
    body:
      text: $TEXT
    assert:
      - expr: ".data.shown == true"
        check: the terminal shows what the command said
```
