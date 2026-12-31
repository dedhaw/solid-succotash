---
aliases:
  primary:
    - '{persona} approves the agent''s plan'
---

# When: approve a plan

With Approve under the plan.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: approve-agent-plan
operations:
  - call:
      surface: web
      module: plans
      verb: approve
    assert:
      - expr: ".data.answered == true"
        check: the plan was approved
```
