---
aliases:
  primary:
    - '{persona} runs "{command}" in a new terminal'
---

# When: run a command in a new terminal

The user opens a terminal, which starts in the selected worktree, types a
command and presses Enter. The command is typed one key at a time, so it may
use lowercase letters, digits and spaces only.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: run-terminal-command
operations:
  - call:
      surface: web
      module: terminal
      verb: run
    body:
      command: $COMMAND
    assert:
      - expr: ".data.ran == true"
        check: the command was typed and entered
```
