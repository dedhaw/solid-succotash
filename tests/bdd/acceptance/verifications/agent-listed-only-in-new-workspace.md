---
aliases:
  verification:
    - '{persona} finds the agent of "{repo}" listed in the "{branch}" workspace and no longer in the main one'
---

# Then: the agent is listed in its new workspace only

An agent is in one workspace. The sidebar names the agent under the new
workspace and not under main, and the Agents tab of the Environment tray lists
it with the new workspace selected and not with main selected. Main is looked
at last and stays selected.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-listed-only-in-new-workspace
operations:
  - call:
      surface: web
      module: agent-worktrees
      verb: listedOnlyIn
    body:
      repo: $REPO
      branch: $BRANCH
    assert:
      - expr: ".data.there == true"
        check: the new workspace lists the agent
      - expr: ".data.inMain == false"
        check: the main workspace no longer lists the agent
```
