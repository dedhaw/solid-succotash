#!/usr/bin/env bash
# Checks scripts/starts-guard.sh against throwaway Rust files.
set -euo pipefail
script=$(cd "$(dirname "$0")" && pwd)/starts-guard.sh

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
src=$tmp/crates/core/src
mkdir -p "$tmp/scripts" "$src/agents" "$tmp/crates/daemon/tests" "$tmp/apps/desktop/src-tauri/src" \
  "$tmp/apps/mobile/src-tauri/src"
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
expect fail "nor in the iPhone app" apps/mobile/src-tauri/src/new.rs 'command.spawn()?;'
expect pass "another status is no program's" $new 'let status = response.status();'
expect pass "inside process::start it says so" $new 'command.spawn()?; // inside process::start'
expect pass "a comment starts nothing" $new '// not command.spawn()'
expect pass "test files are not looked at" crates/daemon/tests/api.rs 'command.spawn()?;'
expect pass "nor are tests inside a file" $new '#[cfg(all(test, unix))]' 'mod tests {' 'command.spawn()?;' '}'
expect fail "but what follows a test file's name is" $new '#[cfg(test)]' 'mod tests;' 'command.spawn()?;'
expect fail "what follows an inline test module is" $new '#[cfg(test)]' 'mod tests {' '    fn a() {' \
  '        command.spawn()?;' '    }' '}' 'fn b() {' '    command.spawn()?;' '}'

for start in 'Command::new("x").status()?;' 'let status = cmd.status()?;' 'Command::spawn(&mut c)?;' \
  'std::process::Command::output(&mut c)?;' 'let (reader, writer) = pipe()?;' \
  'let ends = tokio::net::unix::pipe::pipe()?;' 'pub async fn go() { command.spawn()?; }'; do
  expect fail "seen: $start" $new "$start"
done
for other in 'let status = self.status();' 'let runtime = spawn(work);' 'let status = output.status;' \
  'let made = my_pipe();' 'let light = lamp.status(); // not a program'; do
  expect pass "no start: $other" $new "$other"
done

runner=crates/core/src/agents/runner.rs
expect pass "a known function may have what it has" $runner 'fn knows_flag() {' '    command.spawn()?;' '}'
expect fail "but not one more" $runner 'fn knows_flag() {' '    command.spawn()?;' '    other.spawn()?;' '}'
expect fail "nor may another function of the file" $runner 'fn knows_flag() {' '    command.spawn()?;' '}' \
  '' '    pub(super) async fn new() {' '        command.spawn()?;' '    }'
expect fail "nor the same function of another file" $new 'fn knows_flag() {' '    command.spawn()?;' '}'
expect fail "fewer than listed is a list to shorten" $runner 'fn knows_flag() {' '    process::spawn(&mut command)?;' '}'
expect pass "a listed function that is not there yet is fine" $runner 'fn other() {}'

[ "$failures" -eq 0 ]
