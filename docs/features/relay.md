# Relay

Lets a cloud agent, or any client with no VPN, talk to the daemon on your
machine without you opening a port.

    cloud agent ──HTTPS──▶ relay server ◀──outbound WebSocket── daemon ──▶ its own HTTP API
                           (you host it)                        (your machine)

The daemon dials **out** to a relay server and stays connected. The cloud side
sends ordinary HTTP requests to the relay; the relay passes each one down the
daemon's connection and returns the daemon's answer. Through it a cloud agent
can use the whole daemon API, for example list and start agent sessions.

## Run the relay

The relay is the `workspace-relay` binary (`crates/relay`). Run it somewhere
both sides can reach: a small VPS, a container, a home server with a public
name.

    WORKSPACE_RELAY_SECRET=<long random string> \
      workspace-relay --addr 0.0.0.0:7434

| Option | Environment variable | Default | |
|---|---|---|---|
| `--addr` | `WORKSPACE_RELAY_ADDR` | `127.0.0.1:7434` | Where to listen |
| `--secret` | `WORKSPACE_RELAY_SECRET` | none | What daemons must present to register |
| `--timeout-secs` | `WORKSPACE_RELAY_TIMEOUT_SECS` | `30` | How long a request waits for the daemon |
| `--max-body-bytes` | `WORKSPACE_RELAY_MAX_BODY_BYTES` | `8388608` (8 MiB) | Largest request or response body; at most 32 MiB |

The relay **refuses to start** on a non-loopback address without a secret.
On loopback with no secret (`make relay`) any local process may register,
which is fine for trying it out.

The relay speaks plain HTTP. On the internet, put it behind something that
terminates TLS and passes WebSocket upgrades through (Caddy, nginx, a cloud
load balancer), and give daemons the `https://` URL. The daemon pings every
20 seconds, so idle-connection timeouts of a minute or more are fine.

## Connect a daemon

In the app: **Settings → Relay**. Enter the relay URL and the registration
secret, press **Connect**. Once connected the panel shows the two things a
cloud agent needs, each with a copy button: the URL, and the daemon's token.
The token stays masked until you press **Reveal token**; **Copy command**
copies a ready-to-run `curl` with both in it.

The daemon built into the desktop app makes a new token every time the app
starts, and its relay connection does not survive a restart either (see
below). So after restarting the app you connect again and hand out the new
token; the panel says so. For a token that stays the same, run the headless
daemon (`workspaced`) with `WORKSPACE_TOKEN` set and connect that one.

Or over the API (this is all the panel does):

    curl -X POST http://127.0.0.1:7433/api/relay/connect \
      -H "Authorization: Bearer $WORKSPACE_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"relay_url": "https://relay.example.com", "secret_env": "WORKSPACE_RELAY_SECRET"}'

The daemon must be running **with a token** (`WORKSPACE_TOKEN`, or the
one it made; the daemon embedded in the desktop app always has one too). Connecting a daemon that answers
without a token is refused, because the relay would hand it to anyone who
learned its URL.

What is remembered, in `<data dir>/relay/settings.json` (owner-readable only):
the relay URL, the machine id, and the *name* of the secret's environment
variable if you used `secret_env`.

**The secret itself is never written to disk.** Give it either as

- `secret_env`: the name of an environment variable of the daemon process.
  Only the name is saved, so the daemon can reconnect after a restart; or
- `secret`: the value. It is held in the daemon's memory until the daemon
  stops and has to be supplied again after a restart. This is what the
  settings panel does.

A remembered secret is only ever sent to the relay URL it was given for. If
you change the URL you must give a secret again.

The daemon does not reconnect by itself after a restart: something has to call
`connect` again (the body can be empty to reuse the saved settings). That is
because the daemon does not know its own address until a request tells it; see
`local_url` below.

## Use it from a cloud agent

The connected daemon's base URL is `{relay_url}/m/{machine_id}` (shown in the
panel, and as `public_url` in the status). Use it exactly like the daemon's
own address, with the daemon's token:

    export WS=https://relay.example.com/m/3f9c0d5e6a7b4c8d9e0f1a2b3c4d5e6f
    export WORKSPACE_TOKEN=<the daemon's token>

    # Is the daemon there? (no token needed, same as the daemon's own /health)
    curl $WS/health

    # List agent sessions
    curl -H "Authorization: Bearer $WORKSPACE_TOKEN" $WS/api/agents/sessions

    # Start one (Claude Code in a worktree) and watch for it to finish
    curl -X POST -H "Authorization: Bearer $WORKSPACE_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"provider": "claude", "worktree": "/Users/me/code/app-feature-x"}' \
      $WS/api/agents/sessions
    curl -H "Authorization: Bearer $WORKSPACE_TOKEN" $WS/api/agents/sessions

This is the intended use. The agents API is a separate feature built alongside
this one: see `docs/features/agents.md` for the exact request body. Nothing in
the relay is specific to agents; every HTTP route of the daemon is reachable.

A response that carries the header `x-workspace-relay-error: 1` was produced
by the relay itself, not the daemon:

| Status | `code` | Meaning |
|---|---|---|
| 404 | `unknown_machine` | No daemon is connected under that machine id |
| 413 | `too_large` | Request body over the relay's limit |
| 502 | `daemon_disconnected` | The daemon's connection dropped before it answered |
| 502 | `bad_gateway` | The daemon could not replay the request, or its response was over the limit. The `message` says which |
| 504 | `timeout` | The daemon did not answer in time |
| 501 | `not_implemented` | A WebSocket upgrade was attempted (see Limits) |

Everything else, including `401 unauthorized`, is the daemon's own answer.
That holds when the daemon answers before it has read the whole request, as
it does for a missing token or a body over a route's limit (`413`): the
answer is passed on, not turned into a `502`. For that, requests with a body
are replayed over a plain socket that reads the answer while the body is
still being written (`crates/core/src/relay/local.rs`).

The `message` of a `bad_gateway` names the cause: "the daemon could not reach
its own HTTP port" only when nothing accepted the connection, "the daemon
closed the connection without answering" when it hung up mid-request, "the
daemon did not answer in time" after two minutes.

## Security model, in plain words

Two separate checks, and you need to pass both:

1. **Who may be a daemon** is decided by the relay's registration secret.
   Without it nobody can register a machine. It is compared in constant time
   and never logged.
2. **Who may use a daemon** is decided by the daemon, with its own token,
   exactly as for a direct connection. The relay forwards the caller's
   `Authorization` header untouched and makes no decision about it. The relay
   is never configured with daemon tokens, so reaching the relay, or even
   knowing a machine URL, does not by itself get you into a daemon.

On top of that, machine ids are random (122 bits) because they appear in URLs.
Treat the machine URL as private, but it is not the lock: the token is.

Things to know:

- **Whoever runs the relay can read what passes through it**, including the
  daemon token in each request. Run your own relay; do not use one you do not
  trust.
- **Everyone who holds the registration secret is trusted by everyone else who
  holds it.** A second registration under the same machine id replaces the
  first (so a daemon whose old connection died can reconnect at once). That
  means a holder of the secret who also knows your machine id could take your
  place and receive your callers' requests. One relay per person or team.
- **Use `https://`.** With a plain `http://` relay on another machine the
  secret, tokens and all traffic cross the network unencrypted. The status
  reports this as `insecure: true` and the panel warns about it. Plain HTTP is
  reasonable on loopback or inside a mesh VPN.
- The daemon only ever replays forwarded requests against its own address;
  a forwarded request cannot make it call anywhere else. Redirects are passed
  back to the caller, not followed.
- The relay server logs only that a daemon registered or left. It does not
  log secrets, tokens, request paths or machine ids, and neither does the
  daemon's relay client.

## Limits

- **HTTP request and response only.** WebSockets are not tunnelled, so live
  terminal output and the event stream (`/api/events`) are not available through the relay yet. A cloud agent polls
  instead (for example `GET /api/agents/sessions`). A WebSocket attempt gets a
  clear `501`.
- Bodies are buffered whole and capped (8 MiB by default). Streaming
  responses are not relayed incrementally.
- A request has 30 seconds by default to be answered.
- One connection per machine id; the newest registration wins.
- `https://` relay URLs go through the daemon's TLS-enabled HTTP client. This
  path has no automated test (the test suite has no TLS server); `http://` is
  covered end to end.

## Daemon API

All under `/api/relay`, token required.

| Route | Body | Returns |
|---|---|---|
| `GET /api/relay/status` | | `RelayStatus` |
| `POST /api/relay/connect` | `ConnectRequest` (may be empty) | `RelayStatus`, usually still `connecting` |
| `POST /api/relay/disconnect` | | `RelayStatus` |

`ConnectRequest`, every field optional:

| Field | |
|---|---|
| `relay_url` | `https://`, `http://`, `wss://` or `ws://`. Falls back to the saved one |
| `secret` | Registration secret, kept in memory only |
| `secret_env` | Name of an environment variable holding the secret; the name is saved |
| `machine_id` | 16 to 64 characters from `A-Z a-z 0-9 - _`. Default: the saved one, or a new random one |
| `local_url` | Where the daemon can reach itself. Default: `http://` + the request's `Host` header |

If the daemon does not find itself at `local_url`, connecting fails with `400`
and code `own_address`. That happens when the client's address for the daemon
means nothing on the daemon's own machine: a forwarded port, or a name only the
client knows. The panel then asks for the daemon's own address.

`RelayStatus`:

    {
      "state": "disconnected" | "connecting" | "connected",
      "relay_url": "https://relay.example.com" | null,
      "machine_id": "3f9c…" | null,
      "public_url": "https://relay.example.com/m/3f9c…" | null,
      "local_url": "http://127.0.0.1:7433" | null,
      "secret_env": "WORKSPACE_RELAY_SECRET" | null,
      "has_secret": true,
      "insecure": false,
      "last_error": "the relay rejected the registration secret" | null,
      "connected_at_ms": 1767139200000 | null
    }

A lost connection is retried forever with backoff (0.5 s doubling to 30 s);
the state is `connecting` and `last_error` says why. A refused registration
(wrong or missing secret) is not retried: the state goes to `disconnected`
with `last_error` set.

### Event

| topic | kind | payload |
|---|---|---|
| `relay` | `status` | `RelayStatus`, published whenever it changes |

## Relay link protocol

Types: `crates/protocol/src/relay.rs`.

A daemon registers with `GET /register?machine_id=<id>` as a WebSocket upgrade,
with `Authorization: Bearer <registration secret>`. Each WebSocket text message
after that is one JSON frame. Bodies are standard base64.

Relay to daemon:

    {"type": "hello", "machine_id": "…", "max_body_bytes": 8388608}
    {"type": "request", "id": "…", "method": "POST", "path": "/api/x?y=1",
     "headers": [["content-type", "application/json"]], "body": "eyJ9"}
    {"type": "cancel", "id": "…"}

Daemon to relay:

    {"type": "response", "id": "…", "status": 200, "headers": [["…", "…"]], "body": "…"}
    {"type": "error", "id": "…", "message": "…"}

`path` is everything after `/m/{machine_id}` exactly as the client sent it,
query included. Hop-by-hop headers, `Host` and `Content-Length` are not
forwarded in either direction; everything else is. The daemon ignores frame
types it does not know.
