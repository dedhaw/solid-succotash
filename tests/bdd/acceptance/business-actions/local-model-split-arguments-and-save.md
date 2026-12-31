---
aliases:
  primary:
    - '{persona} has Workspace split the arguments of the local model one per line and saves it'
---

# When: the offered split is taken and the local model saved

```yaml runspec=primary
version: 2
source:
  kind: action
  id: local-model-split-arguments-and-save
operations:
  - call:
      surface: web
      module: models
      verb: splitAndSave
    assert:
      - expr: ".data.split == true"
        check: every argument is on its own line
      - expr: ".data.saved == true"
        check: the local model was saved
```
