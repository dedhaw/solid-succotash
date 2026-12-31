---
aliases:
  verification:
    - '{persona} is not told to turn on a VPN for a machine address on this device'
---

# Then: no VPN advice for this device's own address

Neither the connect screen nor its error message sends the user to a VPN: the
daemon they asked for is on the device in front of them.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: machine-on-this-device-no-vpn
operations:
  - call:
      surface: web
      module: machines
      verb: vpnAdvice
    assert:
      - expr: ".data.advised == false"
        check: nothing on the connect screen tells the user to turn on a VPN
      - expr: ".data.local == true"
        check: the screen says the daemon is expected on this machine
```
