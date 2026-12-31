---
aliases:
  primary:
    - '{persona} denies the command of the agent of "{repo}" from the bell'
---

# When: deny a request from the bell

With Deny on its row behind the bell, not in the chat.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: deny-agent-command-from-bell
operations:
  - call:
      surface: web
      module: approvals
      verb: denyFromBell
    body:
      repo: $REPO
    assert:
      - expr: ".data.answered == true"
        check: the request was denied
```
