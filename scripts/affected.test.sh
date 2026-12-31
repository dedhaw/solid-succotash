#!/usr/bin/env bash
# Checks the rules in scripts/affected.sh. A wrong rule would silently skip
# tests, so CI runs this before trusting the plan.
set -euo pipefail
cd "$(dirname "$0")/.."

failures=0

# expect "<description>" "<rust> <rust_features> <web> <desktop>" file...
expect() {
  local description=$1 want=$2 got
  shift 2
  got=$(printf '%s\n' "$@" | AFFECTED_STDIN=1 AFFECTED_FULL='' scripts/affected.sh plan |
    sed 's/^[a-z_]*=//' | paste -sd '|' -)
  if [ "$got" = "$want" ]; then
    echo "ok   $description"
  else
    echo "FAIL $description"
    echo "       want: $want"
    echo "       got:  $got"
    failures=$((failures + 1))
  fi
}

expect "docs only runs nothing" \
  "none||none|false" README.md docs/architecture.md docs/features/relay.md

expect "Makefile and justfile run nothing" \
  "none||none|false" Makefile justfile

# Files that concern one feature whatever the code says of who uses it; who
# does is checked further down.
expect "one core feature runs that feature" \
  "features|search|none|false" crates/core/src/search/mod.rs

expect "a feature's route and route test concern no other feature" \
  "features|terminal|none|false" \
  crates/daemon/src/routes/terminal.rs crates/daemon/tests/terminal.rs

expect "a feature's protocol, route and route test map to it" \
  "features|agents|none|false" \
  crates/protocol/src/agents.rs crates/daemon/src/routes/agents.rs crates/daemon/tests/agents.rs

expect "search has its own tests" \
  "features|search|none|false" \
  crates/protocol/src/search.rs crates/core/src/search/mod.rs crates/daemon/src/routes/search.rs

# A feature missing from FEATURES runs every Rust test: safe, but slow.
for dir in crates/core/src/*/; do
  feature=$(basename "$dir")
  got=$(echo "${dir}mod.rs" | AFFECTED_STDIN=1 AFFECTED_FULL='' scripts/affected.sh plan)
  case "$got" in
    rust=features*"rust_features=$feature"*) echo "ok   the $feature folder is a known feature" ;;
    *)
      echo "FAIL the $feature folder is a known feature"
      failures=$((failures + 1)) ;;
  esac
done

expect "two features run both, once each" \
  "features|search changes|none|false" \
  crates/core/src/search/mod.rs crates/core/src/changes/tests.rs crates/core/src/search/tests.rs

expect "the relay crate maps to relay" \
  "features|relay|none|false" crates/relay/src/lib.rs crates/relay/tests/server.rs

expect "shared core file runs every Rust test" \
  "all||none|false" crates/core/src/events.rs

expect "shared file wins over a feature file" \
  "all||none|false" crates/core/src/terminal/mod.rs crates/core/src/lib.rs

expect "shared protocol file runs every Rust test" \
  "all||none|false" crates/protocol/src/event.rs

expect "daemon auth runs every Rust test" \
  "all||none|false" crates/daemon/src/auth.rs

expect "the route table and the shared API test run every Rust test" \
  "all||none|false" crates/daemon/src/routes/mod.rs crates/daemon/tests/api.rs

expect "an unknown core folder runs every Rust test" \
  "all||none|false" crates/core/src/brand_new/mod.rs

expect "a crate manifest runs every Rust test" \
  "all||none|false" crates/core/Cargo.toml

expect "Cargo.lock runs every Rust test and the Mac shell" \
  "all||none|true" Cargo.lock

expect "UI source runs related UI tests" \
  "none||related|false" packages/ui/src/features/editor/EditorPanel.tsx

expect "UI test setup runs every UI test" \
  "none||all|false" packages/ui/src/test/setup.ts

expect "UI config runs every UI test" \
  "none||all|false" packages/ui/vitest.config.ts

expect "the npm lockfile runs every UI test" \
  "none||all|false" package-lock.json

expect "config wins over a source file" \
  "none||all|false" packages/ui/src/app/App.tsx packages/ui/package.json

expect "the Mac shell only needs the Mac job" \
  "none||none|true" apps/desktop/src-tauri/src/lib.rs

expect "and so does the iPhone app's" \
  "none||none|true" apps/mobile/src-tauri/src/lib.rs

expect "an app's own UI files run the UI job" \
  "none||all|false" apps/mobile/src/main.tsx

expect "in the Mac app too" \
  "none||all|false" apps/desktop/vite.config.ts

expect "a feature across Rust and UI runs both sides" \
  "features|search|related|false" \
  crates/core/src/search/mod.rs packages/ui/src/features/search/Panel.tsx

expect "a CI workflow runs everything" \
  "all||all|true" .github/workflows/ci.yml

expect "these scripts run everything" \
  "all||all|true" scripts/affected.sh

expect "BDD scenarios and their runner run nothing" \
  "none||none|false" \
  tests/bdd/acceptance/features/terminal.feature tests/bdd/acceptance/drivers/web/terminal.ts \
  tests/bdd/attest.server.ts scripts/bdd.sh scripts/bdd-publish.sh

expect "a BDD change beside a UI change still runs the UI tests" \
  "none||related|false" \
  tests/bdd/acceptance/features/editor.feature packages/ui/src/features/editor/EditorPanel.tsx

expect "another script named like the BDD runner still runs everything" \
  "all||all|true" scripts/bdd-other.sh

expect "an empty change runs nothing" \
  "none||none|false" ""

expect "a daemon test that is not a feature's runs every Rust test" \
  "all||none|false" crates/daemon/tests/attach.rs

expect "Cargo config and the toolchain run every Rust test and the Mac shell" \
  "all||none|true" .cargo/config.toml rust-toolchain.toml

expect "a feature file after a shared one does not narrow the plan" \
  "all||none|false" crates/core/src/lib.rs crates/core/src/terminal/mod.rs

expect "a source file after config does not narrow the plan" \
  "none||all|false" packages/ui/package.json packages/ui/src/app/App.tsx

expect "a file name with a space still finds its feature" \
  "features|search|none|false" "crates/core/src/search/a file.rs"

full=$(printf 'README.md\n' | AFFECTED_STDIN=1 AFFECTED_FULL=1 scripts/affected.sh plan | sed 's/^[a-z_]*=//' | paste -sd '|' -)
if [ "$full" = "all||all|true" ]; then
  echo "ok   AFFECTED_FULL=1 runs everything"
else
  echo "FAIL AFFECTED_FULL=1 runs everything (got $full)"
  failures=$((failures + 1))
fi

# check "<description>" "<want>" "<got>"
check() {
  if [ "$3" = "$2" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1"
    echo "       want: $2"
    echo "       got:  $3"
    failures=$((failures + 1))
  fi
}

# Every feature the plan can name must have the tests `rust` then runs:
# `cargo test --test <feature>` is an error when there is no such file, and a
# filter that matches nothing passes without testing anything.
missing=""
for feature in $(sed -n 's/^FEATURES="\(.*\)"$/\1/p' scripts/affected.sh); do
  [ -d "crates/core/src/$feature" ] || missing="$missing crates/core/src/$feature"
  [ -f "crates/daemon/tests/$feature.rs" ] || missing="$missing crates/daemon/tests/$feature.rs"
done
check "every feature has a core folder and a daemon test" "" "$missing"

features=$(sed -n 's/^FEATURES="\(.*\)"$/\1/p' scripts/affected.sh)

# A shared daemon test that no path leads to would only run after a merge.
unreached=""
for file in crates/daemon/tests/*.rs; do
  name=$(basename "$file" .rs)
  case " $features " in *" $name "*) continue ;; esac
  sed -n '/^shared_tests() {/,/^}/p' scripts/affected.sh | grep -qE "echo $name ;;" ||
    unreached="$unreached $name"
done
check "every shared daemon test has files that lead to it" "" "$unreached"

# The rest runs the script in a throwaway repository, to check which files it
# finds with git and which commands it runs. cargo, npm and npx are stand-ins
# that write down how they were called.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo=$tmp/repo
mkdir -p "$tmp/bin" "$repo/scripts" "$repo/packages/ui/src" "$repo/crates/core/src/notify"
for tool in cargo npm npx; do
  printf '#!/bin/sh\necho "%s $*" >>"%s/calls"\nexit "${STUB_EXIT:-0}"\n' "$tool" "$tmp" >"$tmp/bin/$tool"
  chmod +x "$tmp/bin/$tool"
done
cp scripts/affected.sh "$repo/scripts/"
cd "$repo"
unset AFFECTED_STDIN AFFECTED_FULL
export PATH="$tmp/bin:$PATH"

git() { command git -c user.name=t -c user.email=t@example.com -c init.defaultBranch=main "$@"; }
plan() { scripts/affected.sh plan "$@" 2>/dev/null | sed 's/^[a-z_]*=//' | paste -sd '|' -; }
# calls <command> [base]: what the script ran, joined with "; ".
calls() {
  rm -f "$tmp/calls"
  scripts/affected.sh "$@" >/dev/null 2>&1
  [ ! -f "$tmp/calls" ] || paste -sd ';' "$tmp/calls" | sed 's/;/; /g'
}
# Back to a clean branch that has just left main.
fresh() {
  git reset --quiet --hard
  git clean --quiet -fd
  git checkout --quiet -B work main
}

git init --quiet
seq 1 50 >crates/core/src/notify/mod.rs
echo ui >packages/ui/src/main.tsx
echo ignored.rs >.gitignore
git add . && git commit --quiet -m start
git branch -M main

fresh
check "an unchanged branch runs nothing" "none||none|false" "$(plan main)"

echo more >>crates/core/src/notify/mod.rs
git commit --quiet -am change
check "finds committed changes" "features|notify|none|false" "$(plan main)"

echo more >>packages/ui/src/main.tsx
check "adds changes that are not staged" "features|notify|related|false" "$(plan main)"

fresh
echo more >>packages/ui/src/main.tsx
git add .
check "finds staged changes" "none||related|false" "$(plan main)"

fresh
mkdir -p crates/core/src/fs
echo new >crates/core/src/fs/new.rs
echo new >crates/core/src/ignored.rs
check "finds new files, but not ignored ones" "features|fs|none|false" "$(plan main)"

fresh
echo new >crates/core/src/notify/é.rs
check "finds a new file with a name outside ASCII" "features|notify|none|false" "$(plan main)"
git add . && git commit --quiet -m accent
check "and a committed one" "features|notify|none|false" "$(plan main)"

fresh
mkdir -p docs
git mv crates/core/src/notify/mod.rs docs/old.rs
check "a file moved away still runs the tests of the feature it left" \
  "features|notify|none|false" "$(plan main)"
git commit --quiet -m move
check "also once the move is committed" "features|notify|none|false" "$(plan main)"

fresh
git rm --quiet crates/core/src/notify/mod.rs
check "a deleted file runs its feature's tests" "features|notify|none|false" "$(plan main)"

fresh
git checkout --quiet main
echo other >>packages/ui/src/main.tsx
git commit --quiet -am "someone else's UI change"
git checkout --quiet work
echo more >>crates/core/src/notify/mod.rs
check "leaves out what main gained since the branch left it" \
  "features|notify|none|false" "$(plan main)"

fresh
mkdir -p crates/core/src/{agents/chat,changes,search,statusline} crates/protocol/src
echo '    let shell = crate::terminal::login_shell();' >crates/core/src/agents/chat/shell.rs
printf 'use crate::{\n    fs, worktrees,\n    Result,\n};\n' >crates/core/src/changes/mod.rs
echo 'use crate::{worktrees, Context};' >crates/core/src/statusline/mod.rs
echo 'use crate::{Context, Result}; // of fs; crate::terminal_size' >crates/core/src/search/mod.rs
git add . && git commit --quiet -m uses && git branch --quiet -f uses
used() {
  git reset --quiet --hard uses
  git clean --quiet -fd
  mkdir -p "$(dirname "$1")"
  echo new >>"$1"
  plan uses
}
check "a feature's code runs the tests of those that use it" \
  "features|terminal agents|none|false" "$(used crates/core/src/terminal/mod.rs)"
check "also when they import it with others" \
  "features|worktrees changes statusline|none|false" "$(used crates/core/src/worktrees/new.rs)"
check "or over several lines, and for its wire types" \
  "features|fs changes|none|false" "$(used crates/protocol/src/fs.rs)"
check "its routes concern no other feature" \
  "features|terminal|none|false" "$(used crates/daemon/src/routes/terminal.rs)"

fresh
check "runs everything when the base does not exist" "all||all|true" "$(plan no-such-branch)"
check "compares with origin/main by default" "all||all|true" "$(plan)"
git update-ref refs/remotes/origin/main main
check "and finds it once it is there" "none||none|false" "$(plan)"

check "nothing changed: no command runs" "" "$(calls run main)"

echo more >>crates/core/src/notify/mod.rs
notify_tests="cargo test -p workspace-protocol --lib -- notify::"
notify_tests="$notify_tests; cargo test -p workspace-core --lib -- notify::"
notify_tests="$notify_tests; cargo test -p workspace-daemon --test notify"
check "a feature runs its tests in all three crates" "$notify_tests" "$(calls rust main)"
check "and no UI tests" "" "$(calls web main)"

echo more >>packages/ui/src/main.tsx
related="npx vitest run --changed main --passWithNoTests"
check "a UI source file runs the tests related to it" "$related" "$(calls web main)"
check "run does both" "$notify_tests; $related" "$(calls run main)"

fresh
mkdir -p crates/relay/src
echo new >crates/relay/src/lib.rs
check "relay also runs its own crate" \
  "cargo test -p workspace-protocol --lib -- relay::; cargo test -p workspace-core --lib -- relay::; cargo test -p workspace-daemon --test relay; cargo test -p workspace-relay" \
  "$(calls rust main)"

# shared <file>: the daemon tests of no feature that a change to it runs.
shared() {
  fresh
  mkdir -p "$(dirname "$1")"
  echo new >"$1"
  calls rust main | tr ';' '\n' | sed -nE 's/.*--test (api|attach|binary)$/\1/p' | paste -sd ' ' -
}
for feature in $features; do
  case " agents worktrees terminal " in *" $feature "*) continue ;; esac
  check "a change to the routes of $feature runs the token test" "api" \
    "$(shared "crates/daemon/src/routes/$feature.rs")"
done
check "so do those of agents, with what attaches them to a workspace" "api attach" \
  "$(shared crates/daemon/src/routes/agents.rs)"
check "and of worktrees" "api attach" "$(shared crates/daemon/src/routes/worktrees.rs)"
check "and of terminal, with the real daemon" "api binary" \
  "$(shared crates/daemon/src/routes/terminal.rs)"
check "code of a feature runs the shared tests it can break" "attach" \
  "$(shared crates/core/src/agents/chat/mod.rs)"
check "and no others" "" "$(shared crates/core/src/notify/mod.rs)"

fresh
check "AFFECTED_FULL=1 runs both whole suites" "cargo test; npm test" \
  "$(export AFFECTED_FULL=1; calls run main)"

status=0
STUB_EXIT=1 AFFECTED_FULL=1 scripts/affected.sh run main >/dev/null 2>&1 || status=$?
check "a failing test run fails the script" "1" "$status"

status=0
usage=$(scripts/affected.sh everything main 2>&1) || status=$?
check "an unknown command is refused" "2 usage: scripts/affected.sh [plan|rust|web|run] [base]" "$status $usage"

if [ "$failures" -gt 0 ]; then
  echo "$failures rule(s) wrong"
  exit 1
fi
echo "all rules ok"
