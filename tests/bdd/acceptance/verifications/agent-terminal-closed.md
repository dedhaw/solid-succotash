---
aliases:
  verification:
    - '{persona} sees in the agents list that the terminal of the agent of "{repo}" was closed'
---

# Then: the agents list says the agent's terminal was closed

When the user looks for the stopped agent's terminal, its row says the
terminal was closed and no longer offers to open one.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-terminal-closed
operations:
  - call:
      surface: web
      module: agents
      verb: terminalClosed
    body:
      repo: $REPO
    assert:
      - expr: ".data.closed == true"
        check: the row says the terminal was closed and is not a link
```
