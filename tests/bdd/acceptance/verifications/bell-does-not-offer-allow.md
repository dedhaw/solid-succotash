---
aliases:
  verification:
    - '{persona} is not offered to allow the command of the agent of "{repo}" from the bell'
---

# Then: the bell does not offer Allow

For a request it cannot show whole, the bell has Deny and the way to the chat.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: bell-does-not-offer-allow
operations:
  - call:
      surface: web
      module: approvals
      verb: bellOffers
    body:
      repo: $REPO
    assert:
      - expr: ".data.allow == false"
        check: the bell has no Allow
      - expr: ".data.deny == true"
        check: it can be denied there
      - expr: ".data.go == true"
        check: the bell leads to the chat
```
