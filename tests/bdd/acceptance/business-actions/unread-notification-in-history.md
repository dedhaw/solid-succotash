---
aliases:
  fast:
    - '{persona} has the notification history open with "{title}" unread'
---

# Given: the notification history is open on an unread notification

Raises a notification through the daemon, the way a script would, then opens
Settings, Notifications and waits for it to be listed as unread. Put this
step after the one that opens Workspace. Give the notification a title no
other scenario uses: the history is shared by the whole run.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: unread-notification-in-history
operations:
  - call:
      surface: daemon
      module: notifications
      verb: raise
    body:
      title: $TITLE
    assert:
      - expr: ".data.raised == true"
        check: the daemon recorded the notification
  - call:
      surface: web
      module: notification-history
      verb: openOnUnread
    body:
      title: $TITLE
    assert:
      - expr: '.data.state == "unread"'
        check: the notification history lists it as unread
```
