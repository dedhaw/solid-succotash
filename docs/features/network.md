# Machines (network)

Use Workspace on one machine from another: the Mac app or a phone connects to
a `workspaced` daemon on a second machine over a mesh VPN or any address it
can reach. A phone can also connect to the Mac app itself.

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
   The daemon drops the variable once it has read it, so terminals, agents and
   what they run do not get it.

The daemon refuses to listen on anything other than loopback without a token.
Binding to the mesh address (rather than `0.0.0.0`) means only devices on
your mesh can reach it at all. The connection itself is plain HTTP; the mesh
VPN is what encrypts it. On an untrusted network without a VPN, put the
daemon behind a TLS reverse proxy and connect to its `https://` URL.

Then, on the device you are sitting at, open Settings → Machines. If both
devices are on the same mesh the remote machine appears under **On your
network** with "Runs Workspace"; choose Connect and enter the token.
Otherwise type its address into **Connect to an address**.

Each row under **On your network** shows the machine's short name, the full
name the mesh gives it (for example `build-box.example-net.ts.net`), its
address and its OS, so two machines with look-alike names can be told apart.
A machine that is online but where no Workspace daemon answered is marked
"Workspace not found": the row says to start `workspaced` there, and
connecting is only a quiet "Try anyway".

## Let your phone connect to the Mac app

The phone then shows what is open in the app on your Mac. `workspaced` on the
same Mac would not do: it has data of its own.

1. Turn on your VPN (Tailscale, NetBird or ZeroTier) on the Mac and the phone.
2. In the Mac app open Settings, Machines and switch on **Let your phone
   connect**. macOS may ask whether Workspace may accept incoming connections.
3. Choose **Pair a phone** next to the address (below).

It is off until you do this, and stays as you left it after a restart. While it
is on, the daemon inside the app listens in addition to its own port:

| | |
|---|---|
| Addresses | each one a VPN that is up gives this Mac, and `127.0.0.1` for the iPhone simulator. Never all interfaces, and never another address of the Mac |
| Port | 7433, or the next free one up to 7443. The page says so when it is not 7433. It is remembered, so that the address a phone saved stays right, and changes only when another program has taken it |
| Token | its own, in `<data dir>/daemon-token`, the same after a restart. The token of the app's own windows does not work there |

A VPN that comes up later, or gives the Mac another address, is noticed within
about half a minute. When the address is another one, pair the phone again. An
address stays open while a VPN's tool gives no answer, as on a busy computer,
for as long as the Mac has it.

Switching it off closes all of it at once, connected phones too, and takes back
a code that is on show. Phones keep their token, and can connect again when you
switch it on. To shut them out for good, switch it off, delete
`<data dir>/daemon-token` and switch it on. The data dir of the app is
`~/Library/Application Support/app.workspace.desktop`.

It works while the app runs: closing the window is fine, quitting is not, and a
Mac that sleeps does not answer. The switch is not there when the app is
connected to another machine, in a browser tab or on a phone, and `workspaced`
has none: it listens where `--host` says. The reasons are in
[ADR-028](../adr/028-the-mac-app-lets-a-phone-in-when-asked.md).

## Pair a phone

An iPhone does not need the token typed in. On a computer that is connected to
the machine, open Settings, Machines and choose **Pair a phone** next to the
address the phone can reach. A QR code appears.

1. On the phone, install Workspace and turn on the same VPN.
2. Point the phone's Camera at the code and open the link, or choose "Scan a
   pairing code" in Workspace.
3. Workspace shows the address and asks. Choose Connect.

Treat the code like the token: whoever scans it first can use the machine. It
works once and for two minutes. It disappears when it was used, has expired, or
the page closes, and "Hide the code" makes it useless at once. If the page says
that the code was used and it was not you, give the daemon a new token.

**Copy link**, beside the code, copies what the code says. It is for the iPhone
simulator, which has no camera: `xcrun simctl openurl booted "<link>"` opens it
there. The link is as secret as the code.

The button is there only for an address that answers. For the Mac app, switch on
"Let your phone connect" first (above). A daemon from before this feature says
that it is too old.

The code is not the token. The phone trades it for the token
([ADR-014](../adr/014-a-phone-pairs-with-a-one-time-code.md)). Android has no
build yet, and a browser on a phone cannot open the link: enter the address and
token there.

## Which machine am I on?

**Connected to** names the daemon in use:

| Target | Shown as | Way back |
|---|---|---|
| The daemon built into the desktop app | "This Mac", "Built-in daemon" | none needed |
| Another daemon, from the desktop app | its name and URL | "Back to this Mac" |
| A loopback address (`127.x`, `localhost`, `[::1]`) from a browser tab or `make dev-web` | "Local daemon" and the URL | "Disconnect", if the address was chosen |
| Another machine, from a browser tab or a phone | its name and URL | "Disconnect" |

"Back to this Mac" appears only when the app really has a built-in daemon to
go back to. Elsewhere "Disconnect" forgets the chosen address; nothing is
offered when no address was chosen.

## Typing an address

The Machines panel and the connect screen read an address with the same
function, `normaliseDaemonAddress` in `features/network/address.ts`:

| Typed | Connects to |
|---|---|
| `my-mac`, `100.64.0.2` | `http://…:7433` (default port) |
| `my-mac:8080`, `my-mac:80` | the port that was typed, including 80 |
| `fd7a:115c:a1e0::1` | `http://[fd7a:115c:a1e0::1]:7433` |
| `[fd7a:115c:a1e0::1]:9000` | `http://[fd7a:115c:a1e0::1]:9000` |
| `http://my-mac`, `https://my-mac`, `https://my-mac:443` | the URL as written (port 80 or 443) |

A user, password, query or fragment is refused, so a token cannot end up in
the address.

The daemon built into the desktop app is on a random port of its own, which is
for the app's windows only. Another device reaches it at the addresses under
"Let your phone connect", once that is on.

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

Saved machines (name and URL) are stored on the client device, in the app's
`localStorage` under `workspace.network.machines`. The machine the app is
currently pointed at is stored under `workspace.daemon` by `lib/daemon.ts`.
Their tokens go through `lib/secrets.ts`:

| Device | Tokens are in |
|---|---|
| iPhone, iPad | the Keychain, readable only while the device is unlocked, never copied to another device |
| Android | the same `localStorage` records, not encrypted. No Android build exists yet; it should use the Keystore |
| Desktop app, browser tab | the same `localStorage` records, not encrypted |

On an iPhone a token saved by an earlier version moves to the Keychain at the
next launch, and leaves `localStorage` once that worked. If the Keychain cannot
be written, the app works until it is closed and then asks for the token again.
[ADR-013](../adr/013-the-phone-keeps-tokens-in-the-keychain.md) says why.

In the phone app every machine you connect to is saved here, also from the
connect screen and by pairing.

A token is not sent to any daemon other than the one it belongs to. "Forget"
removes a saved machine from that device, and its token when nothing else on
the device uses it. To revoke access for every device, restart `workspaced`
with a new token (or, if it made its own, delete `<data dir>/daemon-token`
first).

## API

All routes need the daemon token, except `POST /pair/claim`.

| Route | Returns |
|---|---|
| `GET /api/network/providers` | `ProviderStatus[]`, always Tailscale, ZeroTier, NetBird in that order |
| `GET /api/network/peers?probe=true&port=7433` | `{ providers, peers }`. `probe` and `port` are optional. With `probe`, each online peer with an address gets `workspace: ProbeResult`. A peer that carries one of this machine's own addresses (any provider's `self_addresses`) is left out |
| `POST /api/network/probe` | Body `{ addresses: string[], port?: number }` → `{ results: ProbeResult[] }`, in the order given |
| `GET /api/network/self` | `{ hostname, port, addresses: [{ provider, address, url, reachable }] }` |
| `GET /api/network/phone` | `PhoneAccess`: `{ on, port, urls, local_url, problem }`. Only from the daemon inside the Mac app, asked by the app itself; anywhere else, also for a phone that came in this way, 404 |
| `PUT /api/network/phone` | Body `{ on }` → `PhoneAccess`, once it is done |
| `POST /api/pair` | Makes a pairing code, in place of any earlier one → `{ code, expires_in_seconds }` |
| `GET /api/pair` | `{ waiting }`: whether that code can still be used |
| `DELETE /api/pair` | Takes the code back |
| `POST /pair/claim` | No token. Body `{ code }` → `{ token }`, once. 403 `pair_code` when the code is wrong, used or expired |

Types are in `crates/protocol/src/network.rs`, mirrored in
`packages/ui/src/features/network/types.ts`.

- **Probing** is a `GET http://<address>:<port>/health` with a 1.5 second
  limit, eight at a time, no redirects and no proxy. An address counts as
  Workspace only if the answer is `{ "name": "workspaced", ... }`.
  `addresses` must be IP addresses or host names (no scheme, port or path),
  at most 64 per request; anything else is a `400`.
- **`/self`** takes `port` from the request's `Host` header, because the
  daemon is not told which port it was started on (7433 if the header has no
  port). `reachable` is the result of probing that address and port, so it is
  false when the daemon only listens on loopback. `hostname` is the machine's
  host name, or `WORKSPACE_MACHINE_NAME` from the daemon's environment.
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
- UI: to read a typed daemon address use `normaliseDaemonAddress`, and to ask
  whether a URL is this device use `isLoopbackUrl`, both in
  `features/network/address.ts`. `address.testing.ts` holds the table every
  caller's tests run.
- UI: switching daemon goes through `setDaemon()` / `resetDaemon()` in
  `lib/daemon.ts`; listen with `onDaemonChange()`.
