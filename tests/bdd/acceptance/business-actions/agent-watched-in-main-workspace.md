---
aliases:
  fast:
    - '{persona} is watching the stand-in agent of "{repo}" in its main workspace'
---

# Given: the user is watching an agent in the main workspace

What the user is looking at lives in the window, so this is done by hand: the
repository's main workspace is selected, and the agent is picked in the
Agents tab of the Environment tray, which brings its tab to the front. The
step waits until that tab shows the agent's terminal. Needs Workspace open and
the agent running.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-watched-in-main-workspace
operations:
  - call:
      surface: web
      module: agent-worktrees
      verb: watch
    body:
      repo: $REPO
    assert:
      - expr: ".data.watching == true"
        check: the main workspace is selected with the agent's terminal in front
```
