---
aliases:
  verification:
    - '{persona} is warned that the local model would get "{args}" as a single argument'
---

# Then: the form warns about arguments on one line

Under the arguments, the form quotes the line, says the program would get it
as a single argument, and offers to split it.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: local-model-one-line-warning
operations:
  - call:
      surface: web
      module: models
      verb: warnsAboutOneLine
    body:
      args: $ARGS
    assert:
      - expr: ".data.warned == true"
        check: the warning quotes the line and says it would be one argument
      - expr: ".data.offersSplit == true"
        check: Workspace offers to split it into one per line
```
