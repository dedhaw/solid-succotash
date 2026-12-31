---
aliases:
  verification:
    - 'the slow job of "{repo}" was started twice and finished once'
---

# Then: the command that was cut off did not go on beside the new one

The one that ran when the daemon left must have ended with it. Left alone it
would have finished first.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: slow-job-done-once
operations:
  - call:
      surface: daemon
      module: agent-files
      verb: jobLog
    body:
      repo: $REPO
    assert:
      - expr: ".data.once == true"
        check: one of the two copies was ended
```
