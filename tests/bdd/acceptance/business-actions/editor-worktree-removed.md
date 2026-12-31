---
aliases:
  primary:
    - '{persona} loses the "{branch}" worktree of "{repo}" while the editor holds unsaved text'
---

# When: a worktree is removed behind the editor

The worktree is removed on the machine, not from this window: a teammate, a
script or another device did it. The window learns of it from the daemon.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: editor-worktree-removed
operations:
  - call:
      surface: daemon
      module: editor
      verb: removeWorktree
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.removed == true"
        check: the daemon removed the worktree
```
