#!/usr/bin/env bash
# Fails when Rust code outside tests starts a program by itself.
#
# Everything the daemon's process starts goes through crates/core/src/process.rs
# (`process::spawn`, or `process::start` when a pipe or a pty is made for it),
# which starts one program at a time. The comment at the top of that file says
# what goes wrong otherwise.
#
# Looked for: `.spawn()`, `.output()`, `.spawn_command(`, `io::pipe()`, and
# `.status()` on a line of its own or on something called `command`. A line inside
# a call of `process::start` says so: `// inside process::start`. Test files,
# and an inline `mod ... {` under `#[cfg(test)]` to the end of its file, are not
# looked at.
set -euo pipefail

cd "$(dirname "$0")/.."

# Places that do not go through it yet: how many, and where. Some are only in
# pull requests that are still open, so that main does not fail when those are
# merged. Nothing new belongs here; the issue is about emptying the list:
# https://github.com/dedhaw/solid-succotash/issues/375
known='
1 apps/desktop/src-tauri/src/features/browser.rs
1 apps/desktop/src-tauri/src/features/native.rs
1 crates/core/src/agents/chat/awake.rs
1 crates/core/src/agents/runner.rs
1 crates/core/src/worktrees/feedback.rs
1 crates/core/src/worktrees/git.rs
1 crates/core/src/worktrees/pulls.rs
'

starts=$(find crates apps/desktop/src-tauri -name target -prune -o -name '*.rs' -print |
  { grep -vE '/tests/|/tests\.rs$|_tests\.rs$|^crates/core/src/process\.rs$' || true; } | sort |
  while IFS= read -r file; do
    awk '
      /^[[:space:]]*\/\// || /\/\/ inside process::start$/ { next }
      under_test && /^[[:space:]]*(pub )?mod [a-z_]+ \{/ { exit }
      { under_test = /^[[:space:]]*#\[cfg\((test|all\(test)/ || (under_test && /^[[:space:]]*#\[/) }
      /\.spawn\(\)|\.output\(\)|\.spawn_command\(|io::pipe\(\)|^[[:space:]]*\.status\(\)|command\.status\(\)/ {
        sub(/^[[:space:]]+/, ""); print FILENAME ":" FNR ": " $0
      }' "$file"
  done)

failed=0
while IFS= read -r file; do
  [ -n "$file" ] || continue
  found=$(grep -F -- "$file:" <<<"$starts")
  allowed=$(awk -v file="$file" '$2 == file { print $1 }' <<<"$known")
  if [ "$(wc -l <<<"$found")" -gt "${allowed:-0}" ]; then
    echo "starts-guard: ${allowed:-0} known here, found:" >&2
    echo "$found" >&2
    failed=1
  fi
done <<<"$(cut -d: -f1 <<<"$starts" | sort -u)"

if [ "$failed" -ne 0 ]; then
  echo "starts-guard: start programs with \`crate::process::spawn\`. See scripts/starts-guard.sh." >&2
  exit 1
fi
echo "starts-guard: programs are started through crates/core/src/process.rs."
