#!/usr/bin/env bash
# Checks scripts/run-local-rerun.sh against a throwaway repository: it
# restarts on a new commit, leaves a dirty checkout alone, and ends when the
# app ends.
set -uo pipefail
script=$(cd "$(dirname "$0")" && pwd)/run-local-rerun.sh

tmp=$(mktemp -d)
runner=""
cleanup() {
  [ -n "$runner" ] && kill "$runner" 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT

failures=0
check() {
  if eval "$2"; then echo "ok   $1"; else
    echo "FAIL $1"
    failures=$((failures + 1))
  fi
}
# until "<condition>": true once it holds, false after 10 seconds.
until_true() {
  for _ in $(seq 1 100); do
    eval "$1" && return 0
    sleep 0.1
  done
  return 1
}

git() { command git -c user.name=t -c user.email=t@example.com -c init.defaultBranch=main "$@"; }
git init --quiet --bare "$tmp/origin.git"
git clone --quiet "$tmp/origin.git" "$tmp/dev" 2>/dev/null
(cd "$tmp/dev" && git checkout --quiet -b main && echo one >file && git add file &&
  git commit --quiet -m one && git push --quiet -u origin main)
git clone --quiet "$tmp/origin.git" "$tmp/app"
mkdir -p "$tmp/app/scripts"
cp "$script" "$tmp/app/scripts/"

push() {
  (cd "$tmp/dev" && echo "$1" >file && git commit --quiet -am "$1" && git push --quiet)
}
starts() { [ -f "$tmp/starts" ] && wc -l <"$tmp/starts" | tr -d ' '; }

cd "$tmp/app"
INTERVAL=1 RUN_LOCAL_CMD="echo started >>'$tmp/starts'; sleep 600" \
  scripts/run-local-rerun.sh >"$tmp/log" 2>&1 &
runner=$!

check "starts the app" 'until_true "[ \"\$(starts)\" = 1 ]"'

push two
check "restarts on a new commit" 'until_true "[ \"\$(starts)\" = 2 ]"'
check "and has fast-forwarded" '[ "$(cat file)" = two ]'

echo local >file
push three
check "says why it leaves a dirty checkout alone" \
  'until_true "grep -q \"uncommitted changes\" \"$tmp/log\""'
check "and does not restart" '[ "$(starts)" = 2 ]'

command git checkout --quiet file
check "restarts once the checkout is clean" 'until_true "[ \"\$(starts)\" = 3 ]"'

kill "$runner" 2>/dev/null
wait "$runner" 2>/dev/null
runner=""
check "stops the app when it is stopped" '! pgrep -f "sleep 600" >/dev/null'

command git checkout --quiet -b other
out=$(scripts/run-local-rerun.sh 2>&1)
check "refuses off main" '[ $? -ne 0 ] && grep -q "not .main." <<<"$out"'
command git checkout --quiet main

RUN_LOCAL_CMD="exit 3" scripts/run-local-rerun.sh >/dev/null 2>&1
check "ends with the app's exit code" '[ $? -eq 3 ]'

[ "$failures" -eq 0 ] || exit 1
