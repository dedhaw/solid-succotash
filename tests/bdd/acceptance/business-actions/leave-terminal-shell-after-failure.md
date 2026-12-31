---
aliases:
  primary:
    - '{persona} leaves the shell of a new terminal after a command in it failed'
---

# When: leave a terminal's shell after a failed command

The user opens a terminal, runs a command that fails (`false`), and types
`exit`. A shell's `exit` passes on the status of the last command, so the
shell itself ends with a non-zero code although nothing went wrong with it.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: leave-terminal-shell-after-failure
operations:
  - call:
      surface: web
      module: terminal-output
      verb: leaveShellAfterFailure
    assert:
      - expr: ".data.left == true"
        check: the commands were typed and entered
```
