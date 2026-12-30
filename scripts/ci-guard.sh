#!/usr/bin/env bash
# Keeps CI and `make check` from drifting apart.
#
# Rule: every `run:` step in .github/workflows/ci.yml is either `npm ci`
# (install only) or `make <targets>`, and every command those targets run is
# also run by `make check`. So what passes locally is what CI checks.
#
# If this fails after you edit CI: put the command in a Makefile target (and
# its twin in the justfile), make `check` depend on it, and call
# `make <target>` from the workflow.
set -euo pipefail

cd "$(dirname "$0")/.."
workflow=.github/workflows/ci.yml

# Ignore flags inherited from an outer `make check`.
unset MAKEFLAGS MFLAGS
plan() { make --no-print-directory -n "$@"; }

check_plan=$(plan check)
failed=0

while IFS= read -r step; do
  case "$step" in
    "npm ci") continue ;;
    "make "*) ;;
    *)
      echo "ci-guard: $workflow runs \`$step\` directly; call a make target instead." >&2
      failed=1
      continue
      ;;
  esac
  for target in ${step#make }; do
    if ! target_plan=$(plan "$target" 2>/dev/null); then
      echo "ci-guard: $workflow calls \`make $target\`, which the Makefile does not have." >&2
      failed=1
      continue
    fi
    while IFS= read -r command; do
      if ! grep -qxF -- "$command" <<<"$check_plan"; then
        echo "ci-guard: \`make $target\` (used in CI) runs \`$command\`, but \`make check\` does not." >&2
        failed=1
      fi
    done <<<"$target_plan"
  done
done < <(sed -n 's/^ *\(- \)\{0,1\}run: *//p' "$workflow")

if [ "$failed" -ne 0 ]; then
  echo "ci-guard: see the comment at the top of scripts/ci-guard.sh." >&2
  exit 1
fi
echo "ci-guard: every CI step is covered by \`make check\`."
