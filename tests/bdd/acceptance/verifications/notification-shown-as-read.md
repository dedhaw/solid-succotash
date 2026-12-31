---
aliases:
  verification:
    - '{persona} sees the notification "{title}" as read without reloading Workspace'
---

# Then: a notification is shown as read

The notification history that was already open now shows the notification as
read. Nothing is reloaded or reopened to get there.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: notification-shown-as-read
operations:
  - call:
      surface: web
      module: notification-history
      verb: shownAsRead
    body:
      title: $TITLE
    assert:
      - expr: '.data.state == "read"'
        check: the open notification history shows it as read
```
