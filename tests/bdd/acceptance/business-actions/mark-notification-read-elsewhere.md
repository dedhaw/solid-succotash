---
aliases:
  primary:
    - '{persona} marks the notification "{title}" as read on another device'
---

# When: a notification is marked read on another device

A second device connected to the same machine marks one notification read.
The device is played by a call to the daemon; the page under test is not
touched.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: mark-notification-read-elsewhere
operations:
  - call:
      surface: daemon
      module: notifications
      verb: markRead
    body:
      title: $TITLE
    assert:
      - expr: ".data.read == true"
        check: the daemon holds the notification as read
```
