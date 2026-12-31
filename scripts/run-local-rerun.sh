#!/usr/bin/env bash
# `make run-local-rerun`: the desktop app, kept on the newest main.
#
# Runs the app as `make run-local` does and looks at origin/main every
# INTERVAL seconds (default 30). When main has new commits it stops the app,
# fast-forwards this checkout, reinstalls the JS packages if the lockfile
# changed, and starts the app again.
#
# It only ever fast-forwards, and only while the checkout is on main with no
# uncommitted changes to tracked files; otherwise it says why and leaves the
# running app alone. Quitting the app, or Control+C here, ends it.
#
# RUN_LOCAL_CMD replaces the command that is run (scripts/run-local-rerun.test.sh
# uses it); RUN_LOCAL_REMOTE and RUN_LOCAL_BRANCH name what is followed.
set -uo pipefail
cd "$(dirname "$0")/.."

interval=${INTERVAL:-30}
remote=${RUN_LOCAL_REMOTE:-origin}
branch=${RUN_LOCAL_BRANCH:-main}
command=${RUN_LOCAL_CMD:-npm run tauri dev}

say() { echo "run-local-rerun: $*"; }

current=$(git branch --show-current)
if [ "$current" != "$branch" ]; then
  say "this checkout is on '${current:-a detached commit}', not '$branch'." >&2
  say "switch to $branch first, or use \`make run-local\` to run this branch." >&2
  exit 1
fi

# Job control gives the app its own process group, so stopping it also stops
# what it started (vite, cargo, the app's window).
set -m
app=""

start() {
  say "starting the app at $(git rev-parse --short HEAD)"
  bash -c "$command" &
  app=$!
}

stop() {
  [ -n "$app" ] || return 0
  kill -TERM -- "-$app" 2>/dev/null
  for _ in $(seq 1 50); do
    kill -0 -- "-$app" 2>/dev/null || break
    sleep 0.1
  done
  kill -KILL -- "-$app" 2>/dev/null
  wait "$app" 2>/dev/null
  app=""
}

trap 'stop; exit 130' INT TERM
trap 'stop' EXIT

# Fast-forwards to the remote's main. 0: there was something new and it is in.
skipped=""
update() {
  git fetch --quiet "$remote" "$branch" 2>/dev/null || return 1
  local head new
  head=$(git rev-parse HEAD)
  new=$(git rev-parse FETCH_HEAD)
  [ "$head" != "$new" ] || return 1
  git merge-base --is-ancestor "$head" "$new" || return 1

  local why=""
  if [ "$(git branch --show-current)" != "$branch" ]; then
    why="the checkout is no longer on $branch"
  elif ! git diff --quiet || ! git diff --cached --quiet; then
    why="there are uncommitted changes"
  fi
  if [ -n "$why" ]; then
    # Said once for each new commit, not on every look.
    [ "$skipped" = "$new" ] || say "$branch moved to $(git rev-parse --short "$new"), but $why: not updating."
    skipped=$new
    return 1
  fi

  say "$branch moved to $(git rev-parse --short "$new"): restarting"
  stop
  if ! git merge --quiet --ff-only "$new"; then
    say "could not fast-forward; running what is here."
    return 0
  fi
  if ! git diff --quiet "$head" "$new" -- package-lock.json; then
    say "the lockfile changed: npm ci"
    npm ci || say "npm ci failed; starting anyway."
  fi
  return 0
}

update && true
start
waited=0
while true; do
  sleep 1
  if ! kill -0 "$app" 2>/dev/null; then
    wait "$app" 2>/dev/null
    code=$?
    app=""
    say "the app ended (exit $code)."
    exit "$code"
  fi
  waited=$((waited + 1))
  [ "$waited" -ge "$interval" ] || continue
  waited=0
  if update; then start; fi
done
