---
aliases:
  primary:
    - '{persona} writes "{args}" on one line as the arguments of a new local model'
---

# When: a local model's arguments are typed like a command line

The user opens Settings, Local models, starts adding a speech-to-text model
and types its arguments the way they would in a terminal: all on one line.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: local-model-arguments-on-one-line
operations:
  - call:
      surface: web
      module: models
      verb: writeArgumentsOnOneLine
    body:
      args: $ARGS
    assert:
      - expr: ".data.written == true"
        check: the arguments were typed into the form
```
