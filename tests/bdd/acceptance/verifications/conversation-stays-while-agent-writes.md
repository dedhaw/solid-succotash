---
aliases:
  verification:
    - 'what {persona} reads in the conversation stays where it is while the agent writes, with a way to the latest'
---

# Then: new words do not move what is being read

Watches for two seconds without touching anything. Every row on screen keeps
its place, the conversation does not scroll by itself, more has been written
under it meanwhile, and "Jump to latest" is offered.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: conversation-stays-while-agent-writes
operations:
  - call:
      surface: web
      module: scrolling
      verb: staysPut
    assert:
      - expr: ".data.grew == true"
        check: the agent went on writing meanwhile
      - expr: ".data.still == true"
        check: nothing on screen moved
      - expr: ".data.offered == true"
        check: a way to the latest is offered
```
