---
aliases:
  verification:
    - '{persona} sees "{title}" among the recent notifications'
---

# Then: a notification is in the Recent list

Settings, Notifications, Recent lists a notification with that title.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: notification-in-recent
operations:
  - call:
      surface: web
      module: notifications
      verb: recentShows
    body:
      title: $TITLE
    assert:
      - expr: ".data.listed == true"
        check: the notification is in the Recent list
```
