---
aliases:
  primary:
    - '{persona} goes back from the Agents list to the "{harness}" chat that began with "{message}"'
---

# When: go back to a chat

Clicks its row in the Agents tab of the Environment tray. A chat is told apart
from the others by its title, which is its first message, and its CLI.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: harness-chat-back
operations:
  - call:
      surface: web
      module: harnesses
      verb: goBack
    body:
      harness: $HARNESS
      message: $MESSAGE
    assert:
      - expr: ".data.clicked == true"
        check: the chat is in the list
```
