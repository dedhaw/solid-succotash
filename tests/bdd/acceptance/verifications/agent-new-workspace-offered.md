---
aliases:
  verification:
    - '{persona} stays in the "{stayed}" workspace of "{repo}" and is offered to show "{branch}"'
---

# Then: the window stayed, and offers the agent's new workspace

The user was working somewhere else, so nothing moves: a notice says the
agent opened the branch and has a Show button, and the workspace the user was
in is still the selected one a moment later. The notice calls the agent
what the sidebar and the Agents tab call it ("Stand-in agent opened survey"),
not by its provider's id.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-new-workspace-offered
operations:
  - call:
      surface: web
      module: agent-worktrees
      verb: offered
    body:
      repo: $REPO
      branch: $BRANCH
      stayed: $STAYED
    assert:
      - expr: ".data.stayed == true"
        check: the selected workspace did not change
      - expr: ".data.offered == true"
        check: a notice says the branch was opened and offers Show
      - expr: ".data.named == true"
        check: the notice names the agent as the rest of the window does
```
