---
aliases:
  verification:
    - '{persona} is taken to the "{branch}" workspace of "{repo}" with the agent at work in front'
---

# Then: the window followed the agent to its new workspace

Without the user touching anything, the sidebar marks the new workspace as
the selected one, and the tab in front is the agent's: its terminal, in which
it says it opened that branch.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-followed-to-new-workspace
operations:
  - call:
      surface: web
      module: agent-worktrees
      verb: followed
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.followed == true"
        check: the new workspace is selected and the agent's terminal is in front there
```
