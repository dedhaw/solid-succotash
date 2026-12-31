---
aliases:
  primary:
    - '{persona} skips the agent''s question'
---

# When: leave a question of an agent unanswered

With Skip: the agent goes on without an answer.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: skip-agent-question
operations:
  - call:
      surface: web
      module: questions
      verb: skip
    assert:
      - expr: ".data.skipped == true"
        check: the question was skipped
```
