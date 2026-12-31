---
aliases:
  primary:
    - '{persona} answers the agent''s question in her own words "{words}"'
---

# When: answer a question of an agent in one's own words

In the field under the choices.

```yaml runspec=primary
version: 2
source:
  kind: action
  id: answer-agent-in-own-words
operations:
  - call:
      surface: web
      module: questions
      verb: answerInWords
    body:
      words: $WORDS
    assert:
      - expr: ".data.answered == true"
        check: the answer was sent
```
