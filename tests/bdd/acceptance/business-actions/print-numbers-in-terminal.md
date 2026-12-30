---
aliases:
  primary:
    - '{persona} prints the numbers from 1 to "{last}" in a new terminal, one per line'
---

# When: print a long run of numbered lines in a terminal

The user opens a terminal and runs `seq 1 <last>`: a burst of output far
longer than the screen, where a line that goes missing leaves a gap anyone
can see. Unlike the general "runs a command" step, this one waits for the new
terminal to be the one in front before typing.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: print-numbers-in-terminal
operations:
  - call:
      surface: web
      module: terminal-output
      verb: printNumbers
    body:
      last: $LAST
    assert:
      - expr: ".data.ran == true"
        check: the command was typed and entered in the new terminal
```
