---
aliases:
  primary:
    - '{persona} has the agent keep planning and tells it "{reason}"'
---

# When: send an agent back to its plan

With Keep planning under the plan, and what to change in it.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: keep-agent-planning
operations:
  - call:
      surface: web
      module: plans
      verb: keepPlanning
    body:
      reason: $REASON
    assert:
      - expr: ".data.answered == true"
        check: the agent was told what to change
```
