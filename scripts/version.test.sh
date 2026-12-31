#!/usr/bin/env bash
# Checks scripts/version.sh against a throwaway checkout. If `check` missed a
# copy of the version, a release could announce one version and be another.
set -euo pipefail
script=$(cd "$(dirname "$0")" && pwd)/version.sh

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export VERSION_ROOT=$tmp

# A checkout with two crates of its own, a dependency that happens to be at
# the same version, the two packages, and the iPhone app with its own version.
fixture() {
  rm -rf "${tmp:?}"/*
  mkdir -p "$tmp/crates/core" "$tmp/apps/desktop/src-tauri" "$tmp/apps/mobile" "$tmp/packages/ui"
  printf '%s\n' \
    '[workspace]' \
    'members = [' \
    '  "crates/core",' \
    '  "apps/desktop/src-tauri",' \
    ']' \
    '' \
    '[workspace.package]' \
    'version = "1.2.3"' \
    'edition = "2021"' \
    '' \
    '[workspace.dependencies]' \
    'serde = { version = "1.2.3" }' >"$tmp/Cargo.toml"
  printf '[package]\nname = "workspace-core"\nversion.workspace = true\n' >"$tmp/crates/core/Cargo.toml"
  printf '[package]\nname = "workspace-desktop"\nversion.workspace = true\n' >"$tmp/apps/desktop/src-tauri/Cargo.toml"
  printf '%s\n' \
    '[[package]]' \
    'name = "serde"' \
    'version = "1.2.3"' \
    'source = "registry+https://github.com/rust-lang/crates.io-index"' \
    '' \
    '[[package]]' \
    'name = "workspace-core"' \
    'version = "1.2.3"' \
    '' \
    '[[package]]' \
    'name = "workspace-desktop"' \
    'version = "1.2.3"' \
    'dependencies = [' \
    ' "workspace-core",' \
    ']' >"$tmp/Cargo.lock"
  printf '{\n  "name": "@workspace/desktop",\n  "private": true,\n  "version": "1.2.3",\n  "dependencies": { "left": "1.2.3" }\n}\n' >"$tmp/apps/desktop/package.json"
  printf '{\n  "name": "@workspace/ui",\n  "version": "1.2.3"\n}\n' >"$tmp/packages/ui/package.json"
  printf '{\n  "name": "@workspace/mobile",\n  "version": "9.9.9"\n}\n' >"$tmp/apps/mobile/package.json"
  printf '%s\n' \
    '{' \
    '  "name": "workspace",' \
    '  "packages": {' \
    '    "": { "name": "workspace" },' \
    '    "apps/desktop": {' \
    '      "name": "@workspace/desktop",' \
    '      "version": "1.2.3"' \
    '    },' \
    '    "apps/mobile": {' \
    '      "name": "@workspace/mobile",' \
    '      "version": "9.9.9"' \
    '    },' \
    '    "node_modules/left": {' \
    '      "version": "1.2.3"' \
    '    },' \
    '    "packages/ui": {' \
    '      "name": "@workspace/ui",' \
    '      "version": "1.2.3"' \
    '    }' \
    '  }' \
    '}' >"$tmp/package-lock.json"
  printf '{\n  "productName": "Workspace",\n  "identifier": "app.workspace.desktop"\n}\n' >"$tmp/apps/desktop/src-tauri/tauri.conf.json"
}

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
# replace <file> <old> <new>: one edit to the fixture.
replace() {
  sed "s|$2|$3|" "$tmp/$1" >"$tmp/$1.new" && mv "$tmp/$1.new" "$tmp/$1"
}

fixture
expect pass "get prints the version in Cargo.toml" "1.2.3" "$script" get
expect pass "copies that agree pass" "1.2.3 everywhere" "$script" check

fixture
replace apps/desktop/package.json '"version": "1.2.3"' '"version": "1.2.4"'
expect fail "a package.json that differs is named" "apps/desktop/package.json says '1.2.4'" "$script" check

fixture
replace packages/ui/package.json '1.2.3' '1.0.0'
expect fail "so is the UI's" "packages/ui/package.json says '1.0.0'" "$script" check

fixture
awk '/"apps\/desktop": \{/ { hit = 1 } hit && /"version"/ { sub(/1\.2\.3/, "1.2.2"); hit = 0 } { print }' \
  "$tmp/package-lock.json" >"$tmp/lock.new" && mv "$tmp/lock.new" "$tmp/package-lock.json"
expect fail "package-lock.json is compared" "package-lock.json (apps/desktop) says '1.2.2'" "$script" check

fixture
awk '/name = "workspace-core"/ { hit = 1 } hit && /^version/ { $0 = "version = \"1.2.2\""; hit = 0 } { print }' \
  "$tmp/Cargo.lock" >"$tmp/lock.new" && mv "$tmp/lock.new" "$tmp/Cargo.lock"
expect fail "Cargo.lock is compared" "Cargo.lock (workspace-core) says '1.2.2'" "$script" check

fixture
replace apps/desktop/src-tauri/tauri.conf.json '"productName"' '"version": "1.2.3", "productName"'
expect fail "tauri.conf.json may not have a version, not even the same one" "has a version of its own" "$script" check

fixture
replace Cargo.toml 'version = "1.2.3"$' 'version = "1.2.3-beta"'
expect fail "the version is three numbers" "not X.Y.Z" "$script" check

fixture
expect pass "set writes every copy" "2.0.1 everywhere" "$script" set 2.0.1
expect pass "and get agrees" "2.0.1" "$script" get
same() {
  grep -qF -- "$2" "$tmp/$1" || {
    echo "$1 lacks: $2"
    return 1
  }
}
expect pass "set leaves a dependency at the old version alone (Cargo.toml)" "" same Cargo.toml 'serde = { version = "1.2.3" }'
expect pass "set leaves a dependency alone (Cargo.lock)" "" \
  awk '/name = "serde"/ { hit = 1 } hit && /^version/ { exit ($0 == "version = \"1.2.3\"") ? 0 : 1 }' "$tmp/Cargo.lock"
expect pass "set leaves a dependency alone (package.json)" "" same apps/desktop/package.json '"left": "1.2.3"'
expect pass "set leaves the iPhone app alone" "" same apps/mobile/package.json '"version": "9.9.9"'
expect pass "set leaves other entries of package-lock.json alone" "2" \
  grep -c '"version": "1.2.3"\|"version": "9.9.9"' "$tmp/package-lock.json"

fixture
for bad in "" 1.2 v1.2.3 1.2.3-beta 01.2.3 "1.2.3 4"; do
  expect fail "set refuses '$bad'" "give a version as X.Y.Z" "$script" set "$bad"
done
expect pass "and a refused set changed nothing" "1.2.3 everywhere" "$script" check

if [ "$failures" -ne 0 ]; then
  echo "$failures failed"
  exit 1
fi
echo "all passed"
