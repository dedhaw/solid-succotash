#!/usr/bin/env bash
# Checks scripts/ci-guard.sh against a throwaway Makefile and workflows. A
# guard that misses a command would let CI and `make check` drift apart
# without anyone noticing.
set -euo pipefail
script=$(cd "$(dirname "$0")" && pwd)/ci-guard.sh

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/scripts" "$tmp/.github/workflows"
cp "$script" "$tmp/scripts/"
workflow=$tmp/.github/workflows/ci.yml

printf '%s\n' \
  'CARGO = cargo' \
  'check: lint' \
  'check-all: check slow' \
  'lint:' \
  '	$(CARGO) clippy -- -D warnings' \
  '	@npm run lint' \
  'slow:' \
  '	cargo test -- --ignored' \
  'release:' \
  '	cargo build --release' >"$tmp/Makefile"

failures=0
# expect <pass|fail> "<description>" ["<text the output must have>"]
expect() {
  local got=pass out
  out=$("$tmp/scripts/ci-guard.sh" 2>&1) || got=fail
  if [ "$got" = "$1" ] && grep -qF -- "${3:-}" <<<"$out"; then
    echo "ok   $2"
  else
    echo "FAIL $2"
    echo "       want: $1${3:+, saying: $3}"
    echo "       got:  $got, saying: $out"
    failures=$((failures + 1))
  fi
}
# steps "<line>"...: a workflow with these lines as its steps.
steps() {
  printf 'jobs:\n  test:\n    steps:\n' >"$workflow"
  printf '      %s\n' "$@" >>"$workflow"
}

steps '- run: cargo clippy -- -D warnings' '- name: Lint' '  run: npm run lint'
expect pass "commands that make check runs are covered"

steps '- run: cargo test -- --ignored'
expect pass "so are commands only make check-all runs"

steps '- run: cargo test --workspace'
expect fail "a command no make target runs is refused, by name" 'CI runs `cargo test --workspace`'

steps '- run: cargo build --release'
expect fail "a target outside check and check-all does not count" 'cargo build --release'

steps '- run: cargo clippy'
expect fail "the start of a covered command is not enough" 'CI runs `cargo clippy`'

steps '- run: cargo clippy -- -D warnings --verbose'
expect fail "nor is a covered command with more after it" '--verbose'

steps '- run: |' '    cargo clippy -- -D warnings' '    npm run surprise'
expect fail "looks inside run blocks" 'npm run surprise'

steps '- run: npm run one' '- run: npm run two'
expect fail "names the first of two" 'npm run one'
expect fail "and the second" 'npm run two'

steps '- run: npm ci' '- run: npm run lint'
expect pass "npm ci is the one exception"

steps '- run: npm ci --force' '- run: npm run lint'
expect fail "but only as it stands" 'npm ci --force'

steps '- name: cargo and npm caches' '  run: make lint' '- run: ./other-tool' '- run: npm run lint'
expect pass "other steps are not looked at"

steps '- run: npm run lint'
printf 'jobs:\n  a:\n    steps:\n      - run: cargo bench\n' >"$tmp/.github/workflows/nightly.yml"
expect fail "reads every workflow" 'cargo bench'
rm "$tmp/.github/workflows/nightly.yml"

steps '- run: cargo clippy -- -D warnings'
export MAKEFLAGS='-- CARGO=other'
expect pass "ignores the flags of a make that called it"
unset MAKEFLAGS

printf 'check:\n\tnpm run lint\n' >"$tmp/Makefile"
steps '- run: npm run lint'
expect fail "fails when a make target it relies on is gone" 'check-all'

if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "ci-guard: all checks ok"
