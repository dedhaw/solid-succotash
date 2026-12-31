#!/usr/bin/env bash
# The version of the Mac app, in one place.
#
#   scripts/version.sh get          print the version
#   scripts/version.sh check        fail if the places that hold it disagree
#   scripts/version.sh set X.Y.Z    write it everywhere (`make release-bump`)
#
# The version is `version` under `[workspace.package]` in Cargo.toml. The app
# takes it from there: apps/desktop/src-tauri/tauri.conf.json has no `version`
# of its own, and `check` fails if it gets one. These copies follow it and
# are compared by `check`:
#
#   Cargo.lock           the entries of this repository's own crates
#   package.json         of apps/desktop and packages/ui
#   package-lock.json    its entries for those two
#
# The iPhone app (apps/mobile) has its own version (ADR-022) and is left alone.
#
# VERSION_ROOT names another checkout to work on (scripts/version.test.sh).
set -euo pipefail

cd "${VERSION_ROOT:-$(dirname "$0")/..}"

PACKAGES="apps/desktop packages/ui"
TAURI_CONF=apps/desktop/src-tauri/tauri.conf.json

die() {
  echo "version: $*" >&2
  exit 1
}

# X.Y.Z, digits only: what `set` writes and what a release may be tagged with.
is_version() {
  [[ $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
}

# The first `version = "..."` after the [workspace.package] header.
cargo_version() {
  awk '
    /^\[/ { inside = ($0 == "[workspace.package]") }
    inside && /^version *= *"/ { split($0, part, "\""); print part[2]; exit }
  ' Cargo.toml
}

# The names of this repository's own crates, one per line: the `name` of every
# member's Cargo.toml.
own_crates() {
  awk '
    /^members *= *\[/ { inside = 1; next }
    inside && /\]/ { exit }
    inside { gsub(/[", ]/, ""); if ($0 != "") print }
  ' Cargo.toml | while IFS= read -r member; do
    awk '/^name *= *"/ { split($0, part, "\""); print part[2]; exit }' "$member/Cargo.toml"
  done
}

# Prints "<crate> <version>" for each of this repository's crates in Cargo.lock.
lock_versions() {
  local crates
  crates=$(own_crates | tr '\n' ' ')
  awk -v crates="$crates" '
    BEGIN { n = split(crates, list, " "); for (i = 1; i <= n; i++) own[list[i]] = 1 }
    /^name = "/ { split($0, part, "\""); name = part[2] }
    /^version = "/ && (name in own) { split($0, part, "\""); print name, part[2]; name = "" }
  ' Cargo.lock
}

json_version() {
  node -e '
    const [file, ...path] = process.argv.slice(1);
    let value = JSON.parse(require("fs").readFileSync(file, "utf8"));
    for (const key of path) value = value?.[key];
    console.log(value ?? "");
  ' "$@"
}

get() {
  local version
  version=$(cargo_version)
  [ -n "$version" ] || die "Cargo.toml has no version under [workspace.package]"
  echo "$version"
}

check() {
  local version failed=0 found crate
  version=$(get)
  is_version "$version" || die "the version in Cargo.toml is '$version', not X.Y.Z"

  differ() {
    echo "version: $1 says '$2', Cargo.toml says '$version'." >&2
    failed=1
  }

  while read -r crate found; do
    [ "$found" = "$version" ] || differ "Cargo.lock ($crate)" "$found"
  done < <(lock_versions)
  for package in $PACKAGES; do
    found=$(json_version "$package/package.json" version)
    [ "$found" = "$version" ] || differ "$package/package.json" "$found"
    found=$(json_version package-lock.json packages "$package" version)
    [ "$found" = "$version" ] || differ "package-lock.json ($package)" "$found"
  done
  found=$(json_version "$TAURI_CONF" version)
  if [ -n "$found" ]; then
    echo "version: $TAURI_CONF has a version of its own ('$found'). Remove it: the app takes the one in Cargo.toml." >&2
    failed=1
  fi

  if [ "$failed" -ne 0 ]; then
    echo "version: run \`make release-bump VERSION=$version\` to make them agree." >&2
    exit 1
  fi
  echo "version: $version everywhere."
}

# Rewrites the first `"version": "..."` line after the line that holds $2, in
# file $1, and nothing else, so that the file keeps its formatting.
set_json_version() {
  local file=$1 anchor=$2 version=$3
  awk -v anchor="$anchor" -v version="$version" '
    !done && index($0, anchor) { armed = 1 }
    armed && !done && /^ *"version": *"/ {
      sub(/"version": *"[^"]*"/, "\"version\": \"" version "\"")
      done = 1
    }
    { print }
    END { if (!done) exit 1 }
  ' "$file" >"$file.tmp" || {
    rm -f "$file.tmp"
    die "could not find the version in $file"
  }
  mv "$file.tmp" "$file"
}

set_version() {
  local version=${1:-} crates package
  is_version "$version" || die "give a version as X.Y.Z, for example: make release-bump VERSION=0.0.1"

  awk -v version="$version" '
    /^\[/ { inside = ($0 == "[workspace.package]") }
    inside && !done && /^version *= *"/ { $0 = "version = \"" version "\""; done = 1 }
    { print }
    END { if (!done) exit 1 }
  ' Cargo.toml >Cargo.toml.tmp || {
    rm -f Cargo.toml.tmp
    die "Cargo.toml has no version under [workspace.package]"
  }
  mv Cargo.toml.tmp Cargo.toml

  crates=$(own_crates | tr '\n' ' ')
  awk -v crates="$crates" -v version="$version" '
    BEGIN { n = split(crates, list, " "); for (i = 1; i <= n; i++) own[list[i]] = 1 }
    /^name = "/ { split($0, part, "\""); name = part[2] }
    /^version = "/ && (name in own) { $0 = "version = \"" version "\""; name = "" }
    { print }
  ' Cargo.lock >Cargo.lock.tmp
  mv Cargo.lock.tmp Cargo.lock

  for package in $PACKAGES; do
    set_json_version "$package/package.json" '"name"' "$version"
    set_json_version package-lock.json "\"$package\": {" "$version"
  done

  check
}

case "${1:-}" in
  get) get ;;
  check) check ;;
  set) set_version "${2:-}" ;;
  *) die "usage: scripts/version.sh get | check | set X.Y.Z" ;;
esac
