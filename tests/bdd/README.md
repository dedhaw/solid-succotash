# BDD scenarios

User journeys through Workspace, written in Gherkin and run with
[Attest](https://github.com/sageox/attest). Each scenario drives the real UI
in a real Chromium, inside its own microVM, against a real `workspaced`
daemon: the same pairing a phone or a browser tab uses.

    make bdd                                          # everything
    make bdd BDD_ARGS="features/terminal.feature"     # one feature
    make bdd-report                                   # open the last run's report
    make bdd-publish                                  # send the last run to SageOx

(`just bdd features/terminal.feature` is the same.) A full run takes a
few minutes, longer on a busy machine. Adding a scenario: [CONTRIBUTING.md](CONTRIBUTING.md).

## Once per machine

Scenarios run in [Shuru](https://github.com/superhq-ai) microVMs (Apple
Silicon macOS 14+, or Linux with `/dev/kvm`):

    npm install
    brew install superhq-ai/tap/shuru
    node_modules/@sageox/attest/scripts/attest-base/build.sh

The last line builds the `attest-base` image (Debian, Node, Chromium; about
1.2 GB, a couple of minutes, a no-op when it exists). Nothing else is needed:
no browser on the host, no model API key.

## What `make bdd` does

`scripts/bdd.sh`, in order:

1. builds `workspaced` and starts it on this machine's LAN address, with an
   empty data dir and a token generated for the run;
2. creates throwaway git repositories `repo-01` .. `repo-90` in a temp dir
   (each has `README.md`, `notes.txt`, `greeting`, `src/main.rs`, one commit
   on `main`);
3. builds the UI and serves it on the same address;
4. runs `attest compile --strict`, then `attest exec`;
5. stops both processes and deletes the temp dir, whatever happened.

A microVM cannot reach the host's `127.0.0.1`, which is why both halves
listen on the LAN address for the length of the run. The daemon refuses to do
that without a token; the token lives in the temp dir and dies with the run.

| Variable | Default | |
|---|---|---|
| `BDD_UI_PORT` | `1520` | UI port. Never 1420 (`make dev-web`). |
| `BDD_DAEMON_PORT` | `7540` | Daemon port, and the first of eight: the next seven are the spare daemons that scenarios may restart. Never 7433 (`make daemon`). |
| `BDD_HOST` | the default route's IPv4 | Address the microVMs dial. |
| `BDD_UI_MODE` | `build` | `dev` serves the Vite dev server instead of a build. |
| `BDD_KEEP` | | `1` keeps the temp dir (daemon log, repositories). |
| `ATTEST_SESSIONS` | `4` | MicroVMs at once. |

Two people (or agents) can run the suite side by side on one machine by
choosing different ports.

Exit codes are Attest's: `0` all passed, `4` a scenario failed, `2` the
harness could not run (setup, a boot failure, the warm-up), `3` stale compiled
artifacts.

## Layout

| Path | What |
|---|---|
| `attest.server.ts` | The Attest app: surfaces, executors, session settings. Host-side. |
| `acceptance/personas.md` | Who the scenarios are about. |
| `acceptance/features/` | Gherkin, one file per area of the app. |
| `acceptance/business-actions/` | What each `Given`/`When` sentence does. |
| `acceptance/verifications/` | What each `Then` sentence checks. |
| `acceptance/drivers/web/` | Browser interactions, one module per panel. `page.ts` holds the shared helpers. |
| `acceptance/drivers/daemon/` | Calls to the daemon's HTTP API, for seeding and for checking what is on disk. |
| `acceptance/compiled/`, `.attest/` | Generated: compiled plans, run reports, evidence, exports. Ignored by git. |

How Attest itself works is in the agent skill under
`.claude/skills/attest/` (and `.agents/skills/attest/`).

## Choices worth knowing

- **Unrestricted session egress** (`allowAllHosts: true`). Attest's allowlist
  is enforced on TLS names, so it cannot name a plain-HTTP server on a LAN
  IP. Every run report records this as `network.unrestricted`.
- **A built UI, not the dev server.** The dev server sends several hundred
  unbundled modules per page load; with four browsers loading at once, one
  request now and then is refused and the page stays blank. The build is the
  same source, takes under a second, and loads in a few dozen requests.
- **Connections to the UI stay open** (`serve-ui.mjs`). A microVM's network
  refuses some of the connections opened at the same moment, and a script that
  is loaded late gets one try. In a run's network log, a refused call to the
  daemon is this too; the app asks again.
- **The machine is made up.** Its name, its address and its VPN are
  `danas-laptop`'s, in the pictures and in the request logs: the sessions dial
  `danas-laptop.example`, which only their own `/etc/hosts` knows. The run stops
  before the first scenario if a daemon describes the real computer.
- **Terminals run `/bin/sh` with an empty home**, so no scenario depends on
  anyone's dotfiles and no report carries the machine's host or user name.
- **The token never enters the corpus, a command line or a report.** It is
  staged into each session as a file; the driver registers it as a session
  secret before using it, which masks it in what the run records. A copy stays
  in `.attest/cache/` (ignored by git) and is useless once the run's daemon
  has stopped.
- **Deterministic browser steps only**: go to, click, fill, press, wait, read.
  No AI steps.

## Not covered

- **Anything Tauri-native**: the embedded daemon, native windows and pop-outs,
  system notifications, the embedded browser view, the mobile shells. The
  suite covers the UI as a browser client of a daemon.
- **CI** does not run this suite, though GitHub's runners can (issue 351).
  Run it locally before a change that touches a journey, and publish the run
  with `make bdd-publish`.
