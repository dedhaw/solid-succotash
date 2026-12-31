---
# Synthetic personas only: invented names, never real people.
personas:
  - key: dana
    name: dana
    defaults:
      NAME: Dana Placeholder
  - key: sam
    name: sam
    defaults:
      NAME: Sam Placeholder
  - key: robin
    name: robin
    defaults:
      NAME: Robin Placeholder
---

# Personas

- **Dana** works at the machine that runs the daemon. Workspace is already
  pointed at it. Dana juggles worktrees, terminals and files all day.
- **Sam** picks up a device that has never talked to the machine (a phone, a
  browser tab on a laptop) and has to connect to it first.
- **Robin** works from a phone. Robin's browser is one: narrow, with touch and
  no hover (`browser.devices` in `attest.server.ts`).
