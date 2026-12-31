---
aliases:
  verification:
    - '{persona} can allow the command of the agent of "{repo}" in the chat once she has read it to "{end}"'
---

# Then: a long command can be allowed once it was read

Goes to the chat from the bell, has all of the command shown and reads it to its
end. There is no Allow before that.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: long-command-allowed-once-read
operations:
  - call:
      surface: web
      module: approvals
      verb: allowOnceRead
    body:
      repo: $REPO
      end: $END
    assert:
      - expr: ".data.early == false"
        check: it cannot be allowed before it was read
      - expr: ".data.whole == true"
        check: the chat shows the end of the command
      - expr: ".data.ran == true"
        check: the agent runs it once it is allowed
```
