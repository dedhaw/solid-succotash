#!/usr/bin/env bash
# Fails when Rust code outside tests starts a program by itself.
#
# Everything the daemon's process starts goes through crates/core/src/process.rs
# (`process::spawn`, or `process::start` when a pipe or a pty is made for it),
# which starts one program at a time. The comment at the top of that file says
# what goes wrong otherwise.
#
# Looked for: `.spawn()`, `.output()`, `.status()`, `Command::spawn(` and the like,
# `.spawn_command(` and `pipe()`. Two comments at the end of a line say that it is
# fine: `// inside process::start` for what such a call holds, and
# `// not a program` for anything else of that name. Test files and inline
# modules under `#[cfg(test)]` are not looked at.
#
# It reads text, not Rust, so it does not see: a start in a macro, a `Command` or
# one of its functions under another name (`use ... as`, `let start =
# Command::spawn`), a call of `libc` (`fork`, `posix_spawn`, `openpty`), and what a
# crate starts by itself. A review has to.
set -euo pipefail

cd "$(dirname "$0")/.."

# Starts that do not go through it yet: how many, in which file and function.
# By function, so that a new one next to it still fails. Fewer than listed fails
# too: take it off the list. A function that is not there (yet) is no failure, so
# that a pull request that brings one can be merged before or after this list
# names it. Nothing new belongs here; the issue is about emptying it:
# https://github.com/dedhaw/solid-succotash/issues/375
known='
1 apps/desktop/src-tauri/src/features/browser.rs user_agent
1 apps/desktop/src-tauri/src/features/native.rs reveal
1 crates/core/src/agents/chat/awake.rs hold_if
1 crates/core/src/agents/runner.rs knows_flag
1 crates/core/src/worktrees/feedback.rs tail
1 crates/core/src/worktrees/git.rs ignored
'

# One line for each function, and for each start: `<fn|start> <file> <function>
# <line>: <text>`.
found=$(find crates apps/desktop/src-tauri -name target -prune -o -name '*.rs' -print |
  { grep -vE '/tests/|/tests\.rs$|_tests\.rs$|^crates/core/src/process\.rs$' || true; } | sort |
  while IFS= read -r file; do
    awk '
      # To the end of a test module: the brace as far in as its start.
      skipped != "" { if ($0 == skipped) skipped = ""; next }
      /^[[:space:]]*\/\// { next }
      under_test && /^[[:space:]]*(pub(\([a-z]+\))? )?mod [a-z_0-9]+ \{/ {
        under_test = 0
        if ($0 !~ /\}$/) { match($0, /^[[:space:]]*/); skipped = substr($0, 1, RLENGTH) "}" }
        next
      }
      { under_test = /^[[:space:]]*#\[cfg\((test|all\(test)/ || (under_test && /^[[:space:]]*#\[/) }
      match($0, /(^|[[:space:]])fn [A-Za-z_0-9]+/) {
        name = substr($0, RSTART, RLENGTH); sub(/^.*fn /, "", name)
        print "fn", FILENAME, name
      }
      /\/\/ (inside process::start|not a program)$/ { next }
      {
        # What has a status and is no program.
        code = $0; gsub(/(rejection|relay|response|self|service|state)\.status\(\)/, "", code)
      }
      code ~ /\.(spawn|output|status)\(\)|Command::(spawn|output|status)\(|\.spawn_command\(|(^|[^A-Za-z_0-9])pipe\(\)/ {
        sub(/^[[:space:]]+/, ""); print "start", FILENAME, (name == "" ? "-" : name), FNR ": " $0
      }' "$file"
  done)

# Only what starts outside the functions listed, or more or fewer than listed.
wrong=$(awk '
  FNR == NR { if (NF) listed[$2 " " $3] = $1; next }
  $1 == "fn" { there[$2 " " $3] = 1 }
  $1 == "start" { place = $2 " " $3; count[place]++; lines[place] = lines[place] "\n  " substr($0, 7) }
  END {
    for (place in count) if (count[place] > listed[place] + 0)
      print "started without process::spawn (known here: " listed[place] + 0 "):" lines[place]
    for (place in listed) if (there[place] && count[place] + 0 < listed[place])
      print "listed " listed[place] ", found " count[place] + 0 ", take it off the list: " place
  }' <(echo "$known") <(echo "$found"))

if [ -n "$wrong" ]; then
  echo "$wrong" | sed 's/^/starts-guard: /' >&2
  echo "starts-guard: see the comment at the top of scripts/starts-guard.sh." >&2
  exit 1
fi
echo "starts-guard: programs are started through crates/core/src/process.rs."
