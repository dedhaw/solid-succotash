---
aliases:
  verification:
    - '{persona} sees that a test of the local model "{name}" works, with its arguments saved one by one'
---

# Then: the saved local model passes its test

Two checks. The model's Test in the list reports that it works, which it only
does when the program got its arguments one by one; and the daemon is asked
for the saved model, so a pass means the arguments were stored separately.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: local-model-test-works
operations:
  - call:
      surface: web
      module: models
      verb: testWorks
    body:
      name: $NAME
    assert:
      - expr: ".data.works == true"
        check: the test of the local model works
  - call:
      surface: daemon
      module: models
      verb: saved
    body:
      name: $NAME
    assert:
      - expr: ".data.known == true"
        check: the daemon has the local model
      - expr: ".data.separate == true"
        check: the daemon saved the arguments separately
```
