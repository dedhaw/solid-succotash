---
aliases:
  verification:
    - '{persona} sees that the first terminal of "{repo}" was not resized'
---

# Then: the background terminal kept its size

The user brings the repository's first terminal back to the front. The
program in it is still running and was never told its terminal changed size:
its output has `started` and no `resized`.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: terminal-kept-its-size
operations:
  - call:
      surface: web
      module: terminal-output
      verb: keptItsSize
    body:
      repo: $REPO
    assert:
      - expr: ".data.kept == true"
        check: the terminal in the background tab was not resized by the reload
```
