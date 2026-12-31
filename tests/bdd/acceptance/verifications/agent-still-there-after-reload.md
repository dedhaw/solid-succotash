---
aliases:
  verification:
    - '{persona} finds the "{branch}" workspace of "{repo}" still selected with the agent at work in front'
---

# Then: after a reload the window is back where the agent went

The window was reloaded after it followed the agent into its new workspace.
The saved tabs put the agent's tab in that workspace's stage, so the sidebar
marks the new workspace as the selected one again and the tab in front is the
agent's: its terminal, still saying it opened that branch.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-still-there-after-reload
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
        check: the new workspace is selected again and the agent's terminal is in front there
```
