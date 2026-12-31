---
aliases:
  primary:
    - '{persona} adds her comments to the agent''s message'
---

# When: add the comments of a review to a message

With "Add to message" under the review.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: add-review-comments
operations:
  - call:
      surface: web
      module: review-comments
      verb: add
    assert:
      - expr: ".data.asked == true"
        check: the button was pressed
```
