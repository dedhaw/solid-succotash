#!/usr/bin/env bash
# Publishes the newest BDD run to SageOx.
#
# `scripts/bdd.sh` freezes every run as an export when it ends. This sends the
# newest export as it is: nothing is rebuilt from the checkout. Publish a full
# run (`make bdd` with no BDD_ARGS); a narrowed run says nothing about the rest.
#
#   scripts/bdd-publish.sh [export-dir]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"
EXPORTS="tests/bdd/.attest/exports"

command -v ox >/dev/null || { echo "bdd-publish: the ox CLI is missing (https://sageox.ai)." >&2; exit 2; }

FROM="${1:-$(ls -1d "$EXPORTS"/*/ 2>/dev/null | sort | tail -n 1)}"
FROM="${FROM%/}"
[ -n "$FROM" ] && [ -d "$FROM" ] || {
  echo "bdd-publish: no exported run under $EXPORTS. Run \`make bdd\` first." >&2
  exit 2
}

# The same --out for the same export, so an interrupted publish resumes.
OUT="tests/bdd/.attest/published/$(basename "$FROM")"
echo "bdd-publish: publishing $FROM" >&2
exec ox attest publish --from "$FROM" --out "$OUT" --json
