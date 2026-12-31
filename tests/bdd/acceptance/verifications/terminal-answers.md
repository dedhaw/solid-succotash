---
aliases:
  verification:
    - '{persona} sees the terminal answer "{command}" with "{text}"'
---

# Then: the terminal works

Types a command into the terminal the scenario opened and reads what it says.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: terminal-answers
operations:
  - call:
      surface: web
      module: terminal
      verb: answers
    body:
      command: $COMMAND
      text: $TEXT
    assert:
      - expr: ".data.shown == true"
        check: the terminal shows the answer
```
