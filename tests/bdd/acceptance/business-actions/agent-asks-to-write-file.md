---
aliases:
  fast:
    - '{persona} has asked the agent "{message}" and it shows her that the new file "{file}" will say "{text}"'
---

# Given: an agent waits for a new file to be allowed

Sends the message in the agent tab, and reads the file the agent wants to write.

```yaml runspec=fast
version: 2
source:
  kind: action
  id: agent-asks-to-write-file
operations:
  - call:
      surface: web
      module: edits
      verb: askWrite
    body:
      message: $MESSAGE
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.waiting == true"
        check: the file is there to be allowed
      - expr: ".data.shown == true"
        check: it says what will be in it
```
