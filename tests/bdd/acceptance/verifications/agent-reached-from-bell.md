---
aliases:
  verification:
    - '{persona} finds "{question}" in the bell and goes from there to the agent in the "{branch}" workspace of "{repo}"'
---

# Then: the bell leads to the agent

Presses the row of the agent behind the bell. Its workspace is then selected,
with its own terminal in front.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-reached-from-bell
operations:
  - call:
      surface: web
      module: attention
      verb: goFromBell
    body:
      repo: $REPO
      branch: $BRANCH
      question: $QUESTION
    assert:
      - expr: ".data.counted == true"
        check: the bell counts it
      - expr: ".data.listed == true"
        check: the bell says what the agent asks
      - expr: ".data.there == true"
        check: the agent is in front in its workspace
```
