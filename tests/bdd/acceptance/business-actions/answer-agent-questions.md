---
aliases:
  primary:
    - '{persona} answers the agent''s two questions with "{first}", and "{second}" and "{third}"'
---

# When: answer several questions of an agent

Picks one choice of the first question and two of the second, and sends the
answers.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: answer-agent-questions
operations:
  - call:
      surface: web
      module: questions
      verb: answerTwo
    body:
      first: $FIRST
      second: $SECOND
      third: $THIRD
    assert:
      - expr: ".data.early == false"
        check: the first answer alone could not be sent
      - expr: ".data.answered == true"
        check: the answers were sent
```
