#!/usr/bin/env bash
# Works out which tests a change needs, and runs only those.
#
#   scripts/affected.sh plan [base]   print the plan as key=value lines
#   scripts/affected.sh rust [base]   run the Rust tests the change needs
#   scripts/affected.sh web  [base]   run the UI tests the change needs
#   scripts/affected.sh run  [base]   run both
#
# `base` is what to compare against (default: origin/main). The change is
# everything on this branch since it left `base`, plus uncommitted work.
#
# Set AFFECTED_FULL=1 to force the whole fast suite (CI does on pushes to main).
# `plan` reads file names from stdin instead of git when AFFECTED_STDIN=1,
# which is how scripts/affected.test.sh checks the rules below.
#
# The rules, in short (docs/architecture.md has the table):
#   - a file inside one feature's slot    -> that feature's tests, those of the
#                                            features that use it (users_of), and
#                                            the shared daemon tests it can
#                                            break (shared_tests)
#   - a shared Rust file or Cargo file    -> every Rust test
#   - a UI source file                    -> UI tests that import it (Vitest's
#                                            module graph decides)
#   - UI config or dependencies           -> every UI test
#   - CI workflows or these scripts       -> everything
#   - BDD scenarios and their runner      -> nothing (run `make bdd`)
#   - docs and other files                -> nothing
set -euo pipefail

FEATURES="agents changes fs lsp models network notify relay search statusline terminal worktrees"

# The features whose core code names feature $1, as `crate::<feature>` or in a
# `use crate::{...}`. A change to it can break them. Read from the code, so that
# there is no list to forget.
users_of() {
  local feature
  for feature in $FEATURES; do
    [ "$feature" != "$1" ] && [ -d "crates/core/src/$feature" ] || continue
    find "crates/core/src/$feature" -name '*.rs' -exec cat {} + | tr '\n' ' ' |
      grep -E "crate::($1|\{([^;]*[{ ,])?$1)[^a-z_]" >/dev/null && echo "$feature"
  done
  return 0
}

is_feature() {
  case " $FEATURES " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}

# The tests in crates/daemon/tests that belong to no feature, and which files
# can break them. Prints those that the change to $1 needs.
shared_tests() {
  case "$1" in
    # Every route wants the token (ADR-002).
    crates/daemon/src/routes/*) echo api ;;
  esac
  case "$1" in
    # An agent is attached to a workspace by the paths both report.
    crates/*/agents.rs | crates/*/worktrees.rs | crates/core/src/agents/* | crates/core/src/worktrees/*)
      echo attach ;;
    # The real daemon, with a terminal in it.
    crates/*/terminal.rs | crates/core/src/terminal/*) echo binary ;;
    # A phone is let in at the addresses the VPNs report, by a pairing code.
    crates/core/src/network/* | crates/protocol/src/network.rs | crates/daemon/src/routes/phone.rs | crates/daemon/src/routes/pair.rs)
      echo phone ;;
  esac
}

changed_files() {
  local base=$1
  if [ "${AFFECTED_STDIN:-}" = "1" ]; then
    cat
    return
  fi
  if ! git rev-parse --verify --quiet "$base" >/dev/null; then
    echo "affected.sh: cannot find '$base' to compare against; running everything" >&2
    echo "__everything__"
    return
  fi
  # --no-renames: a moved file counts at its old place too, or the feature it
  # left would go untested. quotePath: names outside ASCII stay as they are, or
  # git quotes them and no rule below matches.
  {
    git -c core.quotePath=false diff --no-renames --name-only "$base"...HEAD
    git -c core.quotePath=false diff --no-renames --name-only HEAD
    git -c core.quotePath=false ls-files --others --exclude-standard
  } | sort -u
}

# Sets: RUST (none|features|all), RUST_FEATURES (space separated),
#       RUST_SHARED (daemon tests of no feature, space separated),
#       WEB (none|related|all), DESKTOP (true|false)
make_plan() {
  local base=$1 file feature user name
  RUST=none RUST_FEATURES="" RUST_SHARED="" WEB=none DESKTOP=false

  if [ "${AFFECTED_FULL:-}" = "1" ]; then
    RUST=all WEB=all DESKTOP=true
    return
  fi

  add_feature() {
    if ! is_feature "$1"; then
      RUST=all
      return
    fi
    [ "$RUST" = all ] && return
    RUST=features
    case " $RUST_FEATURES " in *" $1 "*) ;; *) RUST_FEATURES="${RUST_FEATURES:+$RUST_FEATURES }$1" ;; esac
  }
  # The feature, and those whose code uses it.
  add_feature_and_users() {
    add_feature "$1"
    ! is_feature "$1" || for user in $(users_of "$1"); do add_feature "$user"; done
  }
  web_at_least_related() { [ "$WEB" = all ] || WEB=related; }

  while IFS= read -r file; do
    [ -n "$file" ] || continue
    for name in $(shared_tests "$file"); do
      case " $RUST_SHARED " in *" $name "*) ;; *) RUST_SHARED="${RUST_SHARED:+$RUST_SHARED }$name" ;; esac
    done
    case "$file" in
      # The BDD suite and its runner. No unit test covers them and CI cannot
      # run them (they need a microVM): `make bdd` is their test. Listed
      # before `scripts/*` so the runner is not taken for a CI script.
      tests/bdd/* | scripts/bdd.sh | scripts/bdd-publish.sh) ;;

      __everything__ | .github/workflows/* | scripts/*)
        RUST=all WEB=all DESKTOP=true ;;

      # Rust: shared files first, then one slot per feature.
      Cargo.toml | Cargo.lock | rust-toolchain | rust-toolchain.toml | .cargo/*)
        RUST=all DESKTOP=true ;;
      crates/protocol/src/lib.rs | crates/protocol/src/event.rs)
        RUST=all ;;
      crates/protocol/src/*.rs)
        feature=${file##*/}
        add_feature_and_users "${feature%.rs}" ;;
      crates/core/src/*/*)
        feature=${file#crates/core/src/}
        add_feature_and_users "${feature%%/*}" ;;
      crates/daemon/src/routes/mod.rs | crates/daemon/src/routes/events.rs | crates/daemon/tests/api.rs)
        RUST=all ;;
      crates/daemon/src/routes/*.rs | crates/daemon/tests/*.rs)
        feature=${file##*/}
        add_feature "${feature%.rs}" ;;
      crates/relay/*)
        add_feature relay ;;
      crates/*)
        RUST=all ;;

      # The app shells (compiled and tested on macOS only).
      apps/desktop/src-tauri/* | apps/mobile/src-tauri/*)
        DESKTOP=true ;;

      # UI: source files let Vitest pick related tests; anything that can
      # change how every test runs means all of them.
      packages/ui/src/test/*)
        WEB=all ;;
      packages/ui/src/*)
        web_at_least_related ;;
      # The apps have no UI tests of their own; the UI job lints and builds them.
      packages/ui/* | apps/desktop/* | apps/mobile/* | package.json | package-lock.json)
        WEB=all ;;

      # Docs, Makefile, justfile, editor and agent config: no tests.
      *) ;;
    esac
  done < <(changed_files "$base")

  [ "$RUST" = all ] && RUST_FEATURES=""
  return 0
}

print_plan() {
  echo "rust=$RUST"
  echo "rust_features=$RUST_FEATURES"
  echo "web=$WEB"
  echo "desktop=$DESKTOP"
}

run_rust() {
  local feature name
  case "$RUST" in
    none)
      echo "No Rust changes: skipping Rust tests." ;;
    all)
      echo "Shared Rust code changed: running every Rust test."
      cargo test ;;
    features)
      echo "Rust features changed: $RUST_FEATURES"
      for feature in $RUST_FEATURES; do
        echo "--- $feature"
        cargo test -p workspace-protocol --lib -- "$feature::"
        cargo test -p workspace-core --lib -- "$feature::"
        cargo test -p workspace-daemon --test "$feature"
        if [ "$feature" = relay ]; then
          cargo test -p workspace-relay
        fi
      done
      for name in $RUST_SHARED; do
        echo "--- $name (shared)"
        cargo test -p workspace-daemon --test "$name"
      done ;;
  esac
}

run_web() {
  local base=$1
  case "$WEB" in
    none)
      echo "No UI changes: skipping UI tests." ;;
    all)
      echo "UI config or dependencies changed: running every UI test."
      npm test ;;
    related)
      echo "UI source changed: running the tests that import the changed files."
      (cd packages/ui && npx vitest run --changed "$base" --passWithNoTests) ;;
  esac
}

command=${1:-plan}
base=${2:-origin/main}
cd "$(git rev-parse --show-toplevel)"

case "$command" in
  plan) make_plan "$base"; print_plan ;;
  rust) make_plan "$base"; run_rust ;;
  web) make_plan "$base"; run_web "$base" ;;
  run) make_plan "$base"; print_plan; run_rust; run_web "$base" ;;
  *)
    echo "usage: scripts/affected.sh [plan|rust|web|run] [base]" >&2
    exit 2 ;;
esac
