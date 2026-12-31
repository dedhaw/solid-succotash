---
aliases:
  primary:
    - '{persona} adds her comments to the message of the agent of "{title}" and sends it'
---

# When: choose which agent gets the comments

Another agent than the one that is picked at first. A chat is called after its
first message.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: send-review-comments-to-agent
operations:
  - call:
      surface: web
      module: review-comments
      verb: sendTo
    body:
      title: $TITLE
    assert:
      - expr: ".data.chosen == true"
        check: another agent was picked
      - expr: ".data.sent == true"
        check: the message was sent
```
