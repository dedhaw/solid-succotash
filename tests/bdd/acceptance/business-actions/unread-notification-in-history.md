---
aliases:
  fast:
    - '{persona} has the notification history open with "{title}" unread'
---

# Given: the notification history is open on an unread notification

Opens Settings, Notifications, then raises a notification through the daemon,
the way a script would, and waits for it to be listed as unread. Put this
step after the one that opens Workspace. Give the notification a title no
other scenario uses: the history is shared by the whole run.

The history is opened first on purpose. Another scenario's "mark all read"
reaches every notification on the daemon, so the time between raising this
one and seeing it unread has to be as short as it can be.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: unread-notification-in-history
operations:
  - call:
      surface: web
      module: notification-history
      verb: openHistory
    assert:
      - expr: ".data.open == true"
        check: the notification history is open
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
      verb: shownAsUnread
    body:
      title: $TITLE
    assert:
      - expr: '.data.state == "unread"'
        check: the notification history lists it as unread
```
