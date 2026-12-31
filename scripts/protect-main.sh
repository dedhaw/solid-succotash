#!/usr/bin/env bash
# `make protect-main`: applies the rules for main kept in .github/ to GitHub.
# Needs repo admin. Safe to run again: it updates what is there.
set -euo pipefail
cd "$(dirname "$0")/.."

ruleset=.github/ruleset-main.json
name=$(jq -r .name "$ruleset")

gh api -X PUT "repos/{owner}/{repo}/branches/main/protection" \
  --input .github/branch-protection.json --silent

id=$(gh api "repos/{owner}/{repo}/rulesets" | jq -r --arg name "$name" '.[] | select(.name == $name) | .id')
if [ -n "$id" ]; then
  gh api -X PUT "repos/{owner}/{repo}/rulesets/$id" --input "$ruleset" --silent
else
  gh api -X POST "repos/{owner}/{repo}/rulesets" --input "$ruleset" --silent
fi

echo "main is protected: pull request, 'All checks passed' and the owner's review required."
