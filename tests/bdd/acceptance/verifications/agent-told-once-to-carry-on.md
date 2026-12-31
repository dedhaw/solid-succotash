---
aliases:
  verification:
    - 'the agent of "{repo}" was told once to carry on'
---

# Then: an agent is told once to go on after a restart

Counts the daemon's own message among those the agent was sent.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-told-once-to-carry-on
operations:
  - call:
      surface: daemon
      module: agents
      verb: carriedOn
    body:
      repo: $REPO
    assert:
      - expr: ".data.times == 1"
        check: the agent was told once
```
