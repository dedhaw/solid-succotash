---
aliases:
  fast:
    - '{persona} has a stand-in agent running in "{repo}"'
---

# Given: an agent is running in a repository

Starts one agent session in the repository's main worktree, through the
daemon. The agent is a stand-in defined as a provider of the user's own (a
script that prints "standin agent tidied repo-NN" and then waits), so no real coding
agent is ever started. Put this step after the repository is in Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-running-in-repository
operations:
  - call:
      surface: daemon
      module: agents
      verb: startStandIn
    body:
      repo: $REPO
    assert:
      - expr: ".data.running == true"
        check: the agent session is running
```
