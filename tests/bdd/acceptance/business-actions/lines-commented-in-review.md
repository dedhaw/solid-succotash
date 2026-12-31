---
aliases:
  fast:
    - '{persona} has commented "{comment}" on the lines from "{from}" to "{to}" of "{file}" in the review of the changes'
---

# Given: several lines of a change have one comment

Opens Review changes, chooses the lines with the keyboard and saves a comment.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: lines-commented-in-review
operations:
  - call:
      surface: web
      module: review-comments
      verb: commentLines
    body:
      file: $FILE
      from: $FROM
      to: $TO
      comment: $COMMENT
    assert:
      - expr: ".data.saved == true"
        check: the review has the comment
```
