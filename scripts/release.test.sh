#!/usr/bin/env bash
# Checks the latest.json that scripts/release.sh writes. Installed apps read
# that file to learn of a new version: one they cannot read, or that names
# the wrong archive, leaves every one of them without updates.
set -euo pipefail
script=$(cd "$(dirname "$0")" && pwd)/release.sh

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

signature="dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZQ=="
printf '%s\n' "$signature" >"$tmp/app.tar.gz.sig"
printf 'Faster "search".\n\n- one\n- two \\ three\n' >"$tmp/notes.md"
url=https://github.com/dedhaw/solid-succotash/releases/download/v1.2.3/Workspace_1.2.3_aarch64.app.tar.gz

failures=0
# expect <pass|fail> "<description>" "<text the output must have>" <command>...
expect() {
  local want=$1 what=$2 text=$3 got=pass out
  shift 3
  out=$("$@" 2>&1) || got=fail
  if [ "$got" = "$want" ] && grep -qF -- "$text" <<<"$out"; then
    echo "ok   $what"
  else
    echo "FAIL $what"
    echo "       want: $want, saying: $text"
    echo "       got:  $got, saying: $out"
    failures=$((failures + 1))
  fi
}
# field <json file> <path>...: one value of a JSON file.
field() {
  node -e '
    const [file, ...path] = process.argv.slice(1);
    let value = JSON.parse(require("fs").readFileSync(file, "utf8"));
    for (const key of path) value = value[key];
    process.stdout.write(String(value));
  ' "$@"
}

manifest=$tmp/latest.json
"$script" manifest 1.2.3 "$tmp/app.tar.gz.sig" "$url" "$tmp/notes.md" 2026-12-31T10:00:00Z >"$manifest"

expect pass "the version is the one given" "1.2.3" field "$manifest" version
expect pass "the date is the one given" "2026-12-31T10:00:00Z" field "$manifest" pub_date
expect pass "the signature is the .sig file's content, without its line break" "" \
  test "$(field "$manifest" platforms darwin-aarch64 signature)" = "$signature"
expect pass "the archive's address is the one given" "" \
  test "$(field "$manifest" platforms darwin-aarch64 url)" = "$url"
expect pass "notes keep quotes, backslashes and line breaks" "" \
  test "$(field "$manifest" notes)" = "$(cat "$tmp/notes.md")"
expect pass "Apple Silicon is the only platform" "darwin-aarch64" \
  node -e 'console.log(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).platforms).join())' "$manifest"

"$script" manifest 1.2.3 "$tmp/app.tar.gz.sig" "$url" "$tmp/notes.md" >"$manifest"
expect pass "without a date it is now, as the updater reads dates (RFC 3339)" "" \
  grep -Eq '"pub_date": "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"' "$manifest"

local_url=http://127.0.0.1:8000/app.tar.gz
expect pass "a test server on this computer may be named" "$local_url" \
  "$script" manifest 1.2.3 "$tmp/app.tar.gz.sig" "$local_url" "$tmp/notes.md"
expect fail "plain http elsewhere is refused" "must be https://" \
  "$script" manifest 1.2.3 "$tmp/app.tar.gz.sig" http://example.com/app.tar.gz "$tmp/notes.md"
expect fail "a host that only starts like this computer is refused" "must be https://" \
  "$script" manifest 1.2.3 "$tmp/app.tar.gz.sig" http://127.0.0.1.example.com/app.tar.gz "$tmp/notes.md"
expect fail "a version that is not X.Y.Z is refused" "is not a version" \
  "$script" manifest v1.2.3 "$tmp/app.tar.gz.sig" "$url" "$tmp/notes.md"
: >"$tmp/empty.sig"
expect fail "an empty signature is refused" "no signature" \
  "$script" manifest 1.2.3 "$tmp/empty.sig" "$url" "$tmp/notes.md"
expect fail "missing notes are refused" "no release notes" \
  "$script" manifest 1.2.3 "$tmp/app.tar.gz.sig" "$url" "$tmp/none.md"

expect pass "the files of a release carry its version" "Workspace_1.2.3_aarch64.dmg" "$script" names 1.2.3
expect pass "and the update archive too" "Workspace_1.2.3_aarch64.app.tar.gz.sig" "$script" names 1.2.3

if [ "$failures" -ne 0 ]; then
  echo "$failures failed"
  exit 1
fi
echo "all passed"
