---
aliases:
  verification:
    - '{persona} finds only "{text}" in the text bar of the agent and her comment still in the review'
---

# Then: the comments were not added

The review says why, keeps the comment, and the text bar is as it was.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: review-comments-not-added
operations:
  - call:
      surface: web
      module: review-comments
      verb: refused
    body:
      text: $TEXT
    assert:
      - expr: ".data.told == true"
        check: the review says why
      - expr: ".data.kept == true"
        check: the comment is still in the review
      - expr: ".data.untouched == true"
        check: nothing was added to the text bar
```
