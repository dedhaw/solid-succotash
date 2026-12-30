#!/usr/bin/env bash
# Keeps CI and the Makefile from drifting apart.
#
# Rule: every `cargo` or `npm` command a workflow in .github/workflows runs
# (other than the `npm ci` install) is also run, word for word, by
# `make check` (the pull request tier) or `make check-all` (everything). So what passes locally is what CI checks. Other steps
# (shell glue, `make <target>`, other tools) are not looked at.
#
# If this fails after you edit a workflow: put the command in a Makefile
# target (and its twin in the justfile) that `check` or `check-all` depends on, or change
# the workflow to use the command the Makefile already has.
set -euo pipefail

cd "$(dirname "$0")/.."

# Ignore flags inherited from an outer `make check`.
unset MAKEFLAGS MFLAGS
local_plan=$(make --no-print-directory -n check check-all)

# A command is a workflow line that starts with cargo or npm, either on a
# `run:` line or inside a `run: |` block.
ci_commands=$(sed -n -E 's/^ *(- )?(run: +)?((cargo|npm) .*)$/\3/p' .github/workflows/*.yml | sort -u)

failed=0
while IFS= read -r command; do
  [ "$command" = "npm ci" ] && continue
  if ! grep -qxF -- "$command" <<<"$local_plan"; then
    echo "ci-guard: CI runs \`$command\`, but neither \`make check\` nor \`make check-all\` does." >&2
    failed=1
  fi
done <<<"$ci_commands"

if [ "$failed" -ne 0 ]; then
  echo "ci-guard: see the comment at the top of scripts/ci-guard.sh." >&2
  exit 1
fi
echo "ci-guard: every cargo and npm command in CI is covered by \`make check\` or \`make check-all\`."
