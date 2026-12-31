#!/usr/bin/env bash
# Checks scripts/starts-guard.sh against throwaway Rust files.
set -euo pipefail
script=$(cd "$(dirname "$0")" && pwd)/starts-guard.sh

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
src=$tmp/crates/core/src
mkdir -p "$tmp/scripts" "$src/agents" "$tmp/crates/daemon/tests" "$tmp/apps/desktop/src-tauri/src"
cp "$script" "$tmp/scripts/"

failures=0
# expect <pass|fail> "<description>" <file> "<line>"...: with these lines in it.
expect() {
  local want=$1 what=$2 file=$tmp/$3 got=pass out
  shift 3
  printf '%s\n' "$@" >"$file"
  out=$("$tmp/scripts/starts-guard.sh" 2>&1) || got=fail
  rm "$file"
  if [ "$got" = "$want" ]; then
    echo "ok   $what"
  else
    echo "FAIL $what"
    echo "       want: $want, got: $got, saying: $out"
    failures=$((failures + 1))
  fi
}

new=crates/core/src/new.rs
expect pass "the helper is fine" $new 'crate::process::spawn(&mut command)?;' 'tokio::spawn(async {});'
expect fail "a start is not" $new 'let child = command.spawn()?;'
expect fail "nor at the end of a chain" $new 'Command::new("git")' '    .arg("status")' '    .output()'
expect fail "nor for its status" $new 'Command::new("git")' '    .status()'
expect fail "nor a pipe of its own" $new 'let (reader, writer) = std::io::pipe()?;'
expect fail "nor a terminal" $new 'pair.slave.spawn_command(command)?;'
expect fail "nor in the desktop app" apps/desktop/src-tauri/src/new.rs 'command.spawn()?;'
expect pass "another status is no program's" $new 'let status = response.status();'
expect pass "inside process::start it says so" $new 'command.spawn()?; // inside process::start'
expect pass "a comment starts nothing" $new '// not command.spawn()'
expect pass "test files are not looked at" crates/daemon/tests/api.rs 'command.spawn()?;'
expect pass "nor are tests inside a file" $new '#[cfg(all(test, unix))]' 'mod tests {' 'command.spawn()?;' '}'
expect fail "but what follows a test file's name is" $new '#[cfg(test)]' 'mod tests;' 'command.spawn()?;'
expect pass "a known place may have what it has" crates/core/src/agents/runner.rs 'command.spawn()?;'
expect fail "but not one more" crates/core/src/agents/runner.rs 'command.spawn()?;' 'other.spawn()?;'

[ "$failures" -eq 0 ]
