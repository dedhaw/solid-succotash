---
aliases:
  primary:
    - '{persona} marks all notifications as read on another device'
---

# When: every notification is marked read on another device

A second device connected to the same machine uses "Mark all read". The
device is played by a call to the daemon; the page under test is not touched.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: mark-all-notifications-read-elsewhere
operations:
  - call:
      surface: daemon
      module: notifications
      verb: markAllRead
    assert:
      - expr: ".data.marked == true"
        check: the daemon marked the notifications read
```
