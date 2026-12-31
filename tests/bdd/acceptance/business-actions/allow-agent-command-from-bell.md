---
aliases:
  primary:
    - '{persona} allows the command of the agent of "{repo}" from the bell'
---

# When: allow a request from the bell

With Allow on its row behind the bell, not in the chat.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: allow-agent-command-from-bell
operations:
  - call:
      surface: web
      module: approvals
      verb: allowFromBell
    body:
      repo: $REPO
    assert:
      - expr: ".data.answered == true"
        check: the request was allowed
```
