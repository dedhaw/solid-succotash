---
aliases:
  primary:
    - '{persona} sends a test notification from Settings'
---

# When: send a test notification

The user opens Settings, goes to Notifications and asks for a test
notification.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: send-test-notification
operations:
  - call:
      surface: web
      module: notifications
      verb: sendTest
    assert:
      - expr: ".data.sent == true"
        check: Workspace confirmed the test was sent
```
