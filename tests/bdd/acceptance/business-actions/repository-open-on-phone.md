---
aliases:
  fast:
    - '{persona} has "{repo}" open on the phone'
---

# Given: a repository is open on a phone

Opens it in a browser that is a phone: narrow, with touch and no hover.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: repository-open-on-phone
operations:
  - call:
      surface: web
      module: phone
      verb: openRepository
    body:
      repo: $REPO
    assert:
      - expr: ".data.phone == true"
        check: the browser is a phone
```
