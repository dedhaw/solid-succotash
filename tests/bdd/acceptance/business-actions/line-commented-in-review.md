---
aliases:
  fast:
    - '{persona} has commented "{comment}" on the line "{line}" of "{file}" in the review of the changes'
---

# Given: a line of a change has a comment

Opens Review changes, presses the number of the line and saves a comment.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: line-commented-in-review
operations:
  - call:
      surface: web
      module: review-comments
      verb: comment
    body:
      file: $FILE
      line: $LINE
      comment: $COMMENT
    assert:
      - expr: ".data.saved == true"
        check: the review has the comment
```
