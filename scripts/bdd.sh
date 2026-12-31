#!/usr/bin/env bash
# Runs the Attest BDD suite (tests/bdd) against a real daemon and the real UI.
#
#   scripts/bdd.sh [attest exec arguments...]
#   scripts/bdd.sh features/terminal.feature
#   scripts/bdd.sh --scenario "Dana runs a command in a worktree's terminal"
#
# Every scenario runs in its own Shuru microVM with a real Chromium. A microVM
# cannot reach the host's 127.0.0.1, so this script serves both halves of the
# app on the host's LAN address for the length of the run:
#
#   1. builds `workspaced` and starts it with a fresh data dir and a token
#      generated for this run (the daemon refuses a non-loopback address
#      without one), and seven spare daemons that scenarios may restart;
#   2. creates throwaway fixture git repositories (repo-01 .. repo-NN);
#   3. builds the UI and serves it with Vite on the same address;
#   4. compiles the corpus and runs `attest exec`;
#   5. stops what it started and deletes its temp dir, whatever happened.
#
# Environment:
#   BDD_UI_PORT      UI port (default 1520). Never 1420: that is `make dev-web`.
#   BDD_DAEMON_PORT  daemon port (default 7540). Never 7433: that is `make daemon`.
#                    The seven ports after it are the spare daemons'.
#   BDD_HOST         address the microVMs dial (default: this machine's LAN IPv4).
#   BDD_REPOS        how many fixture repositories to create (default 90).
#   BDD_UI_MODE      `build` (default): build the UI once and serve the files.
#                    `dev`: the Vite dev server, exactly as `make dev-web`.
#   BDD_SHELL        shell the daemon's terminals run (default /bin/sh, with an
#                    empty home: no scenario depends on anyone's dotfiles).
#   BDD_KEEP=1       keep the temp dir (daemon log, fixture repos) afterwards.
#   ATTEST_SESSIONS  how many microVMs run at once (Attest's default is 4).
#
# Exit code: the one `attest exec` returned (0 passed, 4 a scenario failed,
# 2 the harness could not run, 3 stale artifacts), or 2 if setup failed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

UI_PORT="${BDD_UI_PORT:-1520}"
DAEMON_PORT="${BDD_DAEMON_PORT:-7540}"
REPOS="${BDD_REPOS:-90}"
ATTEST=(npx --no-install attest)

say() { printf 'bdd: %s\n' "$*" >&2; }
die() { say "$*"; exit 2; }

[ "$UI_PORT" != 1420 ] || die "BDD_UI_PORT=1420 is the dev server's port; choose another."
[ "$DAEMON_PORT" != 7433 ] || die "BDD_DAEMON_PORT=7433 is the local daemon's port; choose another."
command -v shuru >/dev/null || die "shuru is missing. Install it: brew install superhq-ai/tap/shuru (see tests/bdd/README.md)"
[ -x node_modules/.bin/attest ] || die "@sageox/attest is not installed. Run: npm install"

# The address of the interface the default route uses: a machine often has
# others (VM bridges, VPNs) that a microVM cannot dial.
lan_address() {
  local iface
  if command -v ipconfig >/dev/null 2>&1; then
    iface="$(route -n get default 2>/dev/null | awk '/interface:/ {print $2}')"
    [ -n "$iface" ] && ipconfig getifaddr "$iface" 2>/dev/null && return 0
  elif command -v ip >/dev/null 2>&1; then
    ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}'
    return 0
  fi
  return 0
}
HOST="${BDD_HOST:-$(lan_address)}"
[ -n "$HOST" ] || die "this machine has no LAN IPv4 address for the microVMs to dial; set BDD_HOST."

port_free() { ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
port_free "$UI_PORT" || die "port $UI_PORT is in use; set BDD_UI_PORT to a free one."
SPARES=(1 2 3 4 5 6 7)
for n in 0 "${SPARES[@]}"; do
  port=$((DAEMON_PORT + n))
  port_free "$port" || die "port $port is in use; set BDD_DAEMON_PORT to the first of eight free ones."
done

WORK="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/workspace-bdd.XXXXXX")" && pwd -P)"
DAEMON_PID=""
UI_PID=""
SPARE_PIDS=()

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  # Only the processes this script started, by pid. `${a[@]+...}`: an empty
  # list is an unset variable to the bash macOS has.
  for pid in "$UI_PID" "$DAEMON_PID" ${SPARE_PIDS[@]+"${SPARE_PIDS[@]}"}; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  for pid in "$UI_PID" "$DAEMON_PID" ${SPARE_PIDS[@]+"${SPARE_PIDS[@]}"}; do
    [ -n "$pid" ] && wait "$pid" 2>/dev/null || true
  done
  if [ "${BDD_KEEP:-}" = 1 ]; then
    say "kept $WORK"
  else
    rm -rf "$WORK"
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

wait_for() { # url, what, log
  for _ in $(seq 1 120); do
    curl -fsS -o /dev/null --max-time 2 "$1" 2>/dev/null && return 0
    sleep 0.5
  done
  say "$2 did not answer at $1. Its log:"
  tail -n 40 "$3" >&2 || true
  exit 2
}

# 1. The daemon.
say "building workspaced"
cargo build --quiet -p workspace-daemon
DAEMON_BIN="${CARGO_TARGET_DIR:-$ROOT/target}/debug/workspaced"
[ -x "$DAEMON_BIN" ] || die "no daemon binary at $DAEMON_BIN"

# 2. Fixture repositories. Scenarios claim one each by name; the allocation is
#    in tests/bdd/CONTRIBUTING.md.
FIXTURES="$WORK/repos"
mkdir -p "$FIXTURES"
for n in $(seq -w 1 "$REPOS"); do
  repo="$FIXTURES/repo-$n"
  mkdir -p "$repo/src"
  printf '# repo-%s\n\nA throwaway repository for one BDD scenario.\n' "$n" >"$repo/README.md"
  printf 'fn main() {\n    println!("repo-%s");\n}\n' "$n" >"$repo/src/main.rs"
  printf 'notes for repo-%s\n' "$n" >"$repo/notes.txt"
  # No extension: a scenario types this name one key at a time, and the
  # browser executor's key press covers letters, digits and space only.
  printf 'greetings from repo-%s\n' "$n" >"$repo/greeting"
  git -C "$repo" init --quiet --initial-branch=main
  git -C "$repo" add -A
  git -C "$repo" -c user.name="BDD Fixture" -c user.email="bdd@example.com" \
    -c commit.gpgsign=false commit --quiet -m "Initial commit"
done

TOKEN="$(openssl rand -hex 24)"
# The daemon's terminals run a login shell. Give it an empty home with a fixed
# prompt, so no scenario depends on anyone's dotfiles and no run report or
# screenshot carries this machine's host or user name.
mkdir -p "$WORK/home"
# Settings shows the machine's name and its VPN, and so do the screenshots of
# a published run. The daemons describe a made-up machine: the name below, and
# what the stand-ins for the VPN tools say (tests/bdd/fakes).
MACHINE="danas-laptop"
# The sessions dial it by this name, which each finds in its own /etc/hosts
# (`knowMachine` in drivers/daemon/api.ts), so the address in every picture,
# request log and report is made up too. Nobody can own a name in .example.
MACHINE_HOST="$MACHINE.example"
mkdir -p "$WORK/vpn"
for tool in tailscale zerotier-cli netbird; do
  printf '#!/bin/sh\nexec /bin/sh "%s" %s "$@"\n' "$ROOT/tests/bdd/fakes/vpn.sh" "$tool" \
    >"$WORK/vpn/$tool"
  chmod +x "$WORK/vpn/$tool"
done
# The agents that scenarios talk to are stand-ins too.
mkdir -p "$WORK/bin"
for cli in claude codex agy; do
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v node)" "$ROOT/tests/bdd/fakes/$cli.mjs" \
    >"$WORK/bin/$cli"
  chmod +x "$WORK/bin/$cli"
done
printf "PS1='workspace\\$ '\n" >"$WORK/home/.profile"
# A message to a real agent CLI is paid for, and may show an account. The daemon
# looks for one in Homebrew's folder and the like, whatever its PATH says
# (crates/core/src/path.rs), so a stand-in does not keep it away. On a Mac the
# daemons run in a sandbox that cannot read a real one, nor its sign-in.
# Elsewhere the check below stops the run when there is one.
BOX=()
if command -v sandbox-exec >/dev/null; then
  hidden=""
  hide() { hidden="$hidden($1 \"$2\")"; }
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    for cli in claude codex gemini opencode agy; do
      hide literal "$dir/$cli"
      [ ! -e "$dir/$cli" ] || hide literal "$(realpath "$dir/$cli")"
    done
  done < <(printf '%s\n' "$PATH" | tr ':' '\n'
    printf '%s\n' /opt/homebrew/bin /usr/local/bin \
      "$HOME"/{.local,.cargo,.bun,.npm-global,.opencode}/bin)
  for secret in .claude .claude.json .codex .gemini .config/opencode .local/share/opencode Library/Keychains; do
    hide subpath "$HOME/$secret"
  done
  BOX=(sandbox-exec -p "(version 1)(allow default)(deny file-read* file-write* process-exec* $hidden)")
fi
say "starting workspaced on $HOST:$DAEMON_PORT"
# The token goes in through the environment, never the command line, so it
# does not show up in `ps`.
# To join a relay, a daemon first calls itself by the name the browser used,
# which this computer does not know. As its own proxy it gets that call.
serve() { # port, data dir
  # The daemon writes a skill into Claude Code's folder (ADR-025): the one in
  # the made-up home, never this person's.
  unset CLAUDE_CONFIG_DIR
  HOME="$WORK/home" SHELL="${BDD_SHELL:-/bin/sh}" ENV="" WORKSPACE_TOKEN="$TOKEN" \
    WORKSPACE_MACHINE_NAME="$MACHINE" PATH="$WORK/bin:$WORK/vpn:$PATH" http_proxy="http://$HOST:$1" \
    exec ${BOX[@]+"${BOX[@]}"} "$DAEMON_BIN" --host "$HOST" --port "$1" --data-dir "$2"
}
# What must not be in there: this computer's names, its addresses, the home path.
real_facts() {
  hostname
  hostname -s
  # The name macOS shows, and the one it gives the network.
  scutil --get ComputerName 2>/dev/null
  scutil --get LocalHostName 2>/dev/null
  printf '%s\n' "$HOME" "$HOST"
  { ifconfig 2>/dev/null || ip addr; } |
    awk '$1 ~ /^inet6?$/ {sub(/[%\/].*/, "", $2); print $2}' | grep -vE '^(127\.|::1$|fe80::1$)'
}
# No empty line: grep would find it in everything.
REAL_FACTS="$(real_facts | grep . | sort -u)"
# Settings is a picture in a run's report, where nothing could find a real name
# or address afterwards. The token goes in through stdin.
made_up() { # url
  local facts what
  for what in self providers peers; do
    facts="$(printf 'Authorization: Bearer %s\n' "$TOKEN" |
      curl -fsS --max-time 20 -H @- "$1/api/network/$what")" || return 1
    grep -qiF -- "$REAL_FACTS" <<<"$facts" && return 1
    # A whole word: a short user name can be a part of any other.
    grep -qiwF -- "$(id -un)" <<<"$facts" && return 1
    # The peers are the other machines: those of fakes/vpn.sh and no more.
    if [ "$what" = peers ]; then
      [ "$(node -p 'JSON.parse(fs.readFileSync(0)).peers.map((peer) => peer.name).sort().join()' \
        <<<"$facts")" = "build-box,danas-phone" ] || return 1
    else
      grep -qF "\"$MACHINE\"" <<<"$facts" || return 1
    fi
  done
}
# Every agent CLI a daemon finds has to be a stand-in, which says so in its version.
stand_ins() { # url
  local real
  real="$(printf 'Authorization: Bearer %s\n' "$TOKEN" |
    curl -fsS --max-time 60 -H @- "$1/api/agents/providers" |
    node -p 'JSON.parse(fs.readFileSync(0)).filter((cli) => cli.installed && !/stand-in/.test(cli.version))
      .map((cli) => cli.id).join(" ")')" || die "a daemon does not say which agent CLIs it finds."
  [ -z "$real" ] || die "a daemon finds a real agent CLI, which a scenario could send a message to: $real"
}
real_machine="shows this computer's own name, address or VPN, which would end up in the screenshots."
serve "$DAEMON_PORT" "$WORK/data" >"$WORK/daemon.log" 2>&1 &
DAEMON_PID=$!
wait_for "http://$HOST:$DAEMON_PORT/health" "The daemon" "$WORK/daemon.log"
made_up "http://$HOST:$DAEMON_PORT" || die "the daemon $real_machine"
stand_ins "http://$HOST:$DAEMON_PORT"

# The spare daemons: one per scenario that restarts its machine's daemon,
# which the shared one cannot be. Each is stopped (SIGTERM, as a reboot does)
# and started again on the same data when a file called `restart` appears in
# its folder; `starts` counts how often it was started.
keep_spare() { # port, folder
  local pid="" starts=0
  trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; wait; exit 0' TERM INT
  while :; do
    serve "$1" "$2/data" >>"$2/daemon.log" 2>&1 &
    pid=$!
    starts=$((starts + 1))
    echo "$starts" >"$2/starts"
    while [ ! -e "$2/restart" ]; do sleep 0.2; done
    rm -f "$2/restart"
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
}
SPARE_FACTS=""
for n in "${SPARES[@]}"; do
  dir="$WORK/spare-$n"
  mkdir -p "$dir"
  keep_spare $((DAEMON_PORT + n)) "$dir" &
  SPARE_PIDS+=($!)
  url="http://$HOST:$((DAEMON_PORT + n))"
  wait_for "$url/health" "Spare daemon $n" "$dir/daemon.log"
  made_up "$url" || die "spare daemon $n $real_machine"
  stand_ins "$url"
  url="http://$MACHINE_HOST:$((DAEMON_PORT + n))"
  export "BDD_SPARE_${n}_URL=$url"
  SPARE_FACTS="$SPARE_FACTS${SPARE_FACTS:+,}\"spare-$n\":{\"url\":\"$url\",\"dir\":\"$dir\"}"
done

# 3. The UI. By default the same code `make dev-web` serves, built once and
#    served as static files: a page load is then a few dozen requests. The dev
#    server sends several hundred unbundled modules per load, and with a few
#    browsers loading at once one of them gets refused now and then, which
#    leaves a blank page. BDD_UI_MODE=dev runs against the dev server anyway.
VITE=(node "$ROOT/node_modules/vite/bin/vite.js")
# Vite answers to addresses and to the names it is told.
export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS="$MACHINE_HOST"
say "starting the UI on $HOST:$UI_PORT (${BDD_UI_MODE:-build})"
if [ "${BDD_UI_MODE:-build}" = dev ]; then
  (cd apps/desktop && exec "${VITE[@]}" --host 0.0.0.0 --port "$UI_PORT" --strictPort) \
    >"$WORK/ui.log" 2>&1 &
else
  (cd apps/desktop && "${VITE[@]}" build --outDir "$WORK/ui" --emptyOutDir --logLevel error) >&2 \
    || die "the UI did not build"
  (cd apps/desktop && exec node "$ROOT/tests/bdd/serve-ui.mjs" "$UI_PORT" "$WORK/ui") \
    >"$WORK/ui.log" 2>&1 &
fi
UI_PID=$!
wait_for "http://$HOST:$UI_PORT/" "The UI" "$WORK/ui.log"

# 4. Compile and run. tests/bdd/attest.server.ts reads these.
#    The token and the real address reach the sessions in a staged file, not in
#    a command line.
export BDD_UI_URL="http://$MACHINE_HOST:$UI_PORT"
export BDD_DAEMON_URL="http://$MACHINE_HOST:$DAEMON_PORT"
export BDD_RUN_FACTS="$WORK/bdd-run.json"
(umask 077 && printf '{"url":"%s","host":"%s","address":"%s","token":"%s","fixtures":"%s","spares":{%s}}\n' \
  "$BDD_DAEMON_URL" "$MACHINE_HOST" "$HOST" "$TOKEN" "$FIXTURES" "$SPARE_FACTS" >"$BDD_RUN_FACTS")

"${ATTEST[@]}" compile --strict --app tests/bdd >&2 || exit 2

# Freeze the run for publishing the moment it ends (`make bdd-publish` sends
# the newest of these): an export has to come from the run itself.
EXPORT="tests/bdd/.attest/exports/$(date +%Y%m%dT%H%M%S)-$$"

set +e
"${ATTEST[@]}" exec --app tests/bdd --no-serve --export "$EXPORT" "$@"
code=$?
set -e
[ "$code" -eq 0 ] || say "not green (exit $code). Read it with: make bdd-report"
exit "$code"
