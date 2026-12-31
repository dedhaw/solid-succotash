---
aliases:
  primary:
    - 'the stand-in agent of "{repo}" waits for an answer to "{question}"'
---

# When: an agent in a terminal needs a person

Nothing in the window is touched: what it then shows is its own doing.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: agent-asks-for-person
operations:
  - call:
      surface: daemon
      module: agents
      verb: needPerson
    body:
      repo: $REPO
      question: $QUESTION
    assert:
      - expr: ".data.told == true"
        check: the agent was told to ask
```
