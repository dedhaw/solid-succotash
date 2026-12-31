#!/usr/bin/env bash
# `make protect-main`: applies the rules for main kept in .github/ to GitHub.
# Needs repo admin. Safe to run again: it updates what is there.
set -euo pipefail
cd "$(dirname "$0")/.."

gh api -X PUT "repos/{owner}/{repo}/branches/main/protection" \
  --input .github/branch-protection.json --silent

# The ruleset that asked for the owner's review is gone (ADR-023). Delete it
# where it is still on GitHub.
old="main: owner review"
id=$(gh api "repos/{owner}/{repo}/rulesets" | jq -r --arg name "$old" '.[] | select(.name == $name) | .id')
if [ -n "$id" ]; then
  gh api -X DELETE "repos/{owner}/{repo}/rulesets/$id" --silent
fi

echo "main is protected: pull request and 'All checks passed' required. No review."
