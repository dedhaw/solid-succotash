---
aliases:
  fast:
    - '{persona} has written "{args}" on one line as the arguments of the new local model "{name}" running "{program}"'
---

# Given: a new local model is filled in with its arguments on one line

The form is state of the window, so this one is typed in Settings, Local
models rather than seeded through the daemon. Nothing is saved yet.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: local-model-started-with-one-line-arguments
operations:
  - call:
      surface: web
      module: models
      verb: startModelWithOneLineArguments
    body:
      name: $NAME
      program: $PROGRAM
      args: $ARGS
    assert:
      - expr: ".data.written == true"
        check: the form is filled in
```
