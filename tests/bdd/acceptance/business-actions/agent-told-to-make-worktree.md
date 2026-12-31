---
aliases:
  primary:
    - '{persona} tells the stand-in agent of "{repo}" to open a worktree for the new branch "{branch}"'
---

# When: an agent creates a worktree

The agent started by "has a stand-in agent ... that makes a worktree when told
to" runs `git worktree add` for a new branch, in its own terminal, the way a
coding agent does in the middle of its work. The cue goes to the agent through
the daemon (a file its script waits for), never through the window: whatever
the window does next, it does by itself. The step waits until git lists the
new worktree. The branch is lowercase letters and digits.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: agent-told-to-make-worktree
operations:
  - call:
      surface: daemon
      module: agents
      verb: makeWorktree
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.created == true"
        check: the agent created the worktree
```
