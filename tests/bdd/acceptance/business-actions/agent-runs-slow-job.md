---
aliases:
  fast:
    - '{persona} has allowed the agent to run the slow job of "{repo}" and it is running'
---

# Given: an agent's command is in the middle of its work

The stand-in agent (tests/bdd/fakes) really runs this one. It writes in a file
when it starts and when it is done.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-runs-slow-job
operations:
  - call:
      surface: web
      module: approvals
      verb: ask
    body:
      message: please run the slow job
    assert:
      - expr: ".data.waiting == true"
        check: the agent asks to run it
  - call:
      surface: web
      module: approvals
      verb: allow
    assert:
      - expr: ".data.answered == true"
        check: the request was allowed
  - call:
      surface: daemon
      module: agent-files
      verb: jobRunning
    body:
      repo: $REPO
    assert:
      - expr: ".data.running == true"
        check: the command has started and is not done
```
