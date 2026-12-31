---
aliases:
  verification:
    - '{persona} can still open the stopped agent of "{repo}" from the agents list and read "{text}"'
---

# Then: a stopped agent's output can still be read

The agent's row says it was stopped, and clicking it brings up the agent's own
terminal, still holding what the agent printed.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-output-readable-after-stop
operations:
  - call:
      surface: web
      module: agents
      verb: outputAfterStop
    body:
      repo: $REPO
      text: $TEXT
    assert:
      - expr: ".data.readable == true"
        check: the stopped agent's terminal opens and shows what it printed
```
