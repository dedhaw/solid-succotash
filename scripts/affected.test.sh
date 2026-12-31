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

expect "one core feature runs that feature" \
  "features|terminal|none|false" crates/core/src/terminal/mod.rs

expect "a feature's protocol, route and route test map to it" \
  "features|agents|none|false" \
  crates/protocol/src/agents.rs crates/daemon/src/routes/agents.rs crates/daemon/tests/agents.rs

expect "two features run both, once each" \
  "features|fs notify|none|false" \
  crates/core/src/fs/mod.rs crates/core/src/notify/tests.rs crates/core/src/fs/tests.rs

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
  "none||related|false" apps/desktop/src/features/editor/EditorPanel.tsx

expect "UI test setup runs every UI test" \
  "none||all|false" apps/desktop/src/test/setup.ts

expect "UI config runs every UI test" \
  "none||all|false" apps/desktop/vite.config.ts

expect "the npm lockfile runs every UI test" \
  "none||all|false" package-lock.json

expect "config wins over a source file" \
  "none||all|false" apps/desktop/src/app/App.tsx apps/desktop/package.json

expect "the Mac shell only needs the Mac job" \
  "none||none|true" apps/desktop/src-tauri/src/lib.rs

expect "a feature across Rust and UI runs both sides" \
  "features|worktrees|related|false" \
  crates/core/src/worktrees/mod.rs apps/desktop/src/features/worktrees/Panel.tsx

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
  tests/bdd/acceptance/features/editor.feature apps/desktop/src/features/editor/EditorPanel.tsx

expect "another script named like the BDD runner still runs everything" \
  "all||all|true" scripts/bdd-other.sh

expect "an empty change runs nothing" \
  "none||none|false" ""

full=$(printf 'README.md\n' | AFFECTED_STDIN=1 AFFECTED_FULL=1 scripts/affected.sh plan | sed 's/^[a-z_]*=//' | paste -sd '|' -)
if [ "$full" = "all||all|true" ]; then
  echo "ok   AFFECTED_FULL=1 runs everything"
else
  echo "FAIL AFFECTED_FULL=1 runs everything (got $full)"
  failures=$((failures + 1))
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures rule(s) wrong"
  exit 1
fi
echo "all rules ok"
