---
aliases:
  verification:
    - '{persona} can show the "{branch}" workspace of "{repo}" from that offer and finds the agent at work in front'
---

# Then: Show leads to the agent in its new workspace

The user presses Show on the notice. The new workspace becomes the selected
one, and the tab in front is the agent's: its terminal, in which it says it
opened that branch.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-shown-from-offer
operations:
  - call:
      surface: web
      module: agent-worktrees
      verb: showFromNotice
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.shown == true"
        check: the new workspace is selected and the agent's terminal is in front there
```
