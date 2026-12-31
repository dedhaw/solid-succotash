#!/bin/sh
# A stand-in for the command-line tools of the VPNs the daemon looks for
# (crates/core/src/network). scripts/bdd.sh puts it on the PATH of the suite's
# daemons as `tailscale`, `zerotier-cli` and `netbird`, so a run describes a
# made-up machine on a made-up network, whatever computer it runs on.
#
# The addresses are of 192.0.2.0/24, which is kept for examples: the daemon
# asks each whether it runs Workspace, and must not reach anybody's machine.
if [ "$1" != tailscale ]; then
  echo "$1 is not connected." >&2
  exit 1
fi
cat <<'JSON'
{
  "BackendState": "Running",
  "Self": {
    "HostName": "danas-laptop",
    "DNSName": "danas-laptop.example-net.ts.net.",
    "OS": "macOS",
    "TailscaleIPs": ["192.0.2.10"],
    "Online": true
  },
  "Peer": {
    "nodekey:1": {
      "HostName": "build-box",
      "DNSName": "build-box.example-net.ts.net.",
      "OS": "linux",
      "TailscaleIPs": ["192.0.2.20"],
      "Online": true
    },
    "nodekey:2": {
      "HostName": "danas-phone",
      "DNSName": "danas-phone.example-net.ts.net.",
      "OS": "iOS",
      "TailscaleIPs": ["192.0.2.30"],
      "Online": false
    }
  }
}
JSON
