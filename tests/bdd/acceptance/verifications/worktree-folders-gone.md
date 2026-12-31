---
aliases:
  verification:
    - 'the folders of the worktrees "{first}" and "{second}" of "{repo}" are gone, and their branches are kept'
---

# Then: worktrees are deleted, branches are not

Asks the daemon: git no longer lists the worktrees, and both branches can
still be read from the repository.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: worktree-folders-gone
operations:
  - call:
      surface: daemon
      module: workspaces
      verb: deleted
    body:
      repo: $REPO
      first: $FIRST
      second: $SECOND
    assert:
      - expr: ".data.gone == true"
        check: git lists neither worktree
      - expr: ".data.branchesKept == true"
        check: both branches are still there
```
