---
aliases:
  verification:
    - '{persona} finds that the file "{file}" of "{repo}" now says "{text}" and no more'
---

# Then: the file of an agent's work says something

Compares the whole file on the machine, which is one line.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: agent-file-says
operations:
  - call:
      surface: daemon
      module: agent-files
      verb: says
    body:
      repo: $REPO
      file: $FILE
      text: $TEXT
    assert:
      - expr: ".data.same == true"
        check: the file says that and nothing else
```
