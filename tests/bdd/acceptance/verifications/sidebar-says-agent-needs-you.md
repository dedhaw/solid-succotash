---
aliases:
  verification:
    - '{persona} sees in the sidebar that the agent in the "{branch}" workspace of "{repo}" needs her'
---

# Then: the sidebar says an agent needs the user

Reads the line under the workspace, which is not the selected one.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: sidebar-says-agent-needs-you
operations:
  - call:
      surface: web
      module: attention
      verb: inSidebar
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.needs == true"
        check: the sidebar says the agent needs her
      - expr: ".data.elsewhere == true"
        check: she is in another workspace
```
