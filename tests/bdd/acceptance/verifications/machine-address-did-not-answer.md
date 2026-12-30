---
aliases:
  verification:
    - '{persona} is told that nothing answered at the machine address "{url}"'
---

# Then: Workspace names the address it tried

The connect screen says it could not reach exactly this URL. The URL is what
Workspace made of the typed address, so it shows which port was tried: no
port means the scheme's own (80), not the daemon's default.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: machine-address-did-not-answer
operations:
  - call:
      surface: web
      module: machines
      verb: triedAddress
    body:
      url: $URL
    assert:
      - expr: ".data.told == true"
        check: the message names the address and port that were tried
```
