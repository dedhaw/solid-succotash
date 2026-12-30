# Machines (network)

Use Workspace on one machine from another: the Mac app or a phone connects to
a `workspaced` daemon on a second machine over a mesh VPN or any address it
can reach.

The app talks to exactly one daemon at a time. Settings → **Machines** shows
which one, lists the machines on your mesh network, marks the ones that run
Workspace, and switches between them.

## Set up a remote machine

On the machine you want to reach (say a Linux box on your tailnet):

1. Find its mesh address: `tailscale ip -4`, `netbird status`, or
   `zerotier-cli listnetworks`. Example: `100.64.10.2`.
2. Pick a long random token: `openssl rand -hex 32`.
3. Run the daemon bound to that address:

       WORKSPACE_TOKEN=<token> workspaced --host 100.64.10.2 --port 7433

   Passing the token in the environment keeps it out of the process list and
   shell history. `--token <token>` also works.

The daemon refuses to listen on anything other than loopback without a token.
Binding to the mesh address (rather than `0.0.0.0`) means only devices on
your mesh can reach it at all. The connection itself is plain HTTP; the mesh
VPN is what encrypts it. On an untrusted network without a VPN, put the
daemon behind a TLS reverse proxy and connect to its `https://` URL.

Then, on the device you are sitting at, open Settings → Machines. If both
devices are on the same mesh the remote machine appears under **On your
network** with "Runs Workspace"; choose Connect and enter the token.
Otherwise type its address into **Connect to an address**.

The daemon built into the desktop app listens on loopback with a random port,
so it cannot be reached from another device. To use your Mac from your phone,
run `workspaced` on the Mac as above.

## Supported networks

| Network | How peers are found | Notes |
|---|---|---|
| Tailscale | `tailscale status --json` | Name, addresses, OS, online. |
| Headscale | same as Tailscale | It uses the Tailscale client. |
| NetBird | `netbird status --json` | Name, address, online. No OS. |
| ZeroTier | `zerotier-cli -j info`, `listnetworks`, `peers` | See below. |
| WireGuard, LAN, anything else | not discovered | Connect by address. |

ZeroTier only tells a member the node ids of its peers, not their managed
addresses. If your network uses ZeroTier's RFC4193 or 6PLANE IPv6 assignment,
Workspace derives each peer's address from its node id; otherwise ZeroTier
peers are listed without an address and you connect by typing one.

A provider whose command-line tool is missing is "not installed"; one that is
installed but logged out or stopped is "not connected", with the tool's own
explanation. Neither is an error. Each tool gets 4 seconds to answer.

## Where tokens are kept

Saved machines (name, URL and token) are stored on the client device, in the
app's `localStorage` under `workspace.network.machines`. The machine the app
is currently pointed at is stored under `workspace.daemon` by
`lib/daemon.ts`. Tokens are not encrypted at rest and are not sent to any
daemon other than the one they belong to. "Forget" removes a saved machine
from that device. To revoke access for every device, restart `workspaced`
with a new token.

## API

All routes need the daemon token.

| Route | Returns |
|---|---|
| `GET /api/network/providers` | `ProviderStatus[]`, always Tailscale, ZeroTier, NetBird in that order |
| `GET /api/network/peers?probe=true&port=7433` | `{ providers, peers }`. `probe` and `port` are optional. With `probe`, each online peer with an address gets `workspace: ProbeResult` |
| `POST /api/network/probe` | Body `{ addresses: string[], port?: number }` → `{ results: ProbeResult[] }`, in the order given |
| `GET /api/network/self` | `{ hostname, port, addresses: [{ provider, address, url, reachable }] }` |

Types are in `crates/protocol/src/network.rs`, mirrored in
`apps/desktop/src/features/network/types.ts`.

- **Probing** is a `GET http://<address>:<port>/health` with a 1.5 second
  limit, eight at a time, no redirects and no proxy. An address counts as
  Workspace only if the answer is `{ "name": "workspaced", ... }`.
  `addresses` must be IP addresses or host names (no scheme, port or path),
  at most 64 per request; anything else is a `400`.
- **`/self`** takes `port` from the request's `Host` header, because the
  daemon is not told which port it was started on (7433 if the header has no
  port). `reachable` is the result of probing that address and port, so it is
  false when the daemon only listens on loopback.
- Provider answers are reused for 3 seconds, so calling several routes at
  once runs each command-line tool once.

The feature publishes no events.

## For other features

- Rust: `core.network.providers()`, `.peers(probe, port)`, `.probe(request)`,
  `.self_info(port)`.
- To add a mesh VPN, implement `network::MeshProvider` (one `scan` method that
  runs the tool through the given `CommandRunner` and returns a `Scan`), add
  it to `Service::with_runner`, and add a `ProviderKind` variant.
- Tests that need canned tool output build the service with
  `network::Service::with_runner(ctx, Arc::new(network::testing::FakeRunner::new().ok("tailscale status --json", json)))`.
- UI: switching daemon goes through `setDaemon()` / `resetDaemon()` in
  `lib/daemon.ts`; listen with `onDaemonChange()`.
