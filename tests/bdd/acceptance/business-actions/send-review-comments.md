---
aliases:
  primary:
    - '{persona} adds her comments to the agent''s message and sends it'
---

# When: send the comments of a review

With "Add to message" under the review, and Send in the agent tab it leads to.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: send-review-comments
operations:
  - call:
      surface: web
      module: review-comments
      verb: addAndSend
    assert:
      - expr: ".data.sent == true"
        check: the message was sent
```
