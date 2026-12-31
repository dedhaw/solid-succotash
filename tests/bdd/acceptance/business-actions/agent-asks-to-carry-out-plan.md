---
aliases:
  fast:
    - '{persona} has asked the agent "{message}" and it shows her a plan that says "{text}"'
---

# Given: an agent waits for its plan to be approved

Sends the message in the agent tab, and reads the plan the agent shows.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-asks-to-carry-out-plan
operations:
  - call:
      surface: web
      module: plans
      verb: ask
    body:
      message: $MESSAGE
      text: $TEXT
    assert:
      - expr: ".data.waiting == true"
        check: the plan is there to be approved
```
