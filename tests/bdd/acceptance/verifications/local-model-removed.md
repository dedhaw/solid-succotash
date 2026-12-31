---
aliases:
  verification:
    - '{persona} can remove the local model "{name}" again'
---

# Then: the local model can be removed

The model leaves the list, and the daemon no longer has it or uses it. The
models configuration is one document shared by every scenario of a run, so
this is also the scenario cleaning up after itself.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: local-model-removed
operations:
  - call:
      surface: web
      module: models
      verb: remove
    body:
      name: $NAME
    assert:
      - expr: ".data.removed == true"
        check: the local model left the list
  - call:
      surface: daemon
      module: models
      verb: saved
    body:
      name: $NAME
    assert:
      - expr: ".data.known == false"
        check: the daemon no longer has the local model
      - expr: ".data.selected == false"
        check: the daemon no longer uses the local model
```
