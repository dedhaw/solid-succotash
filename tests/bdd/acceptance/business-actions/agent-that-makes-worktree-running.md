---
aliases:
  fast:
    - '{persona} has a stand-in agent in "{repo}" that makes a worktree when told to'
---

# Given: an agent that will create a worktree is running in a repository

Starts one agent session in the repository's main worktree, through the
daemon, like "has a stand-in agent running in". This stand-in prints
"standin agent tidied repo-NN" and then waits until it is told which branch to
open (see "tells the stand-in agent ... to open a worktree"). No real coding
agent is ever started. Put this step after the repository is in Workspace.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-that-makes-worktree-running
operations:
  - call:
      surface: daemon
      module: agents
      verb: startWorktreeMaker
    body:
      repo: $REPO
    assert:
      - expr: ".data.running == true"
        check: the agent session is running
```
