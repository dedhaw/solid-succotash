#!/usr/bin/env bash
# `make release`: builds the Mac app (Apple Silicon) at the version in
# Cargo.toml and puts everything a release needs in one folder:
#
#   target/release-artifacts/vX.Y.Z/
#     Workspace_X.Y.Z_aarch64.dmg             the installer to hand to people
#     Workspace_X.Y.Z_aarch64.app.tar.gz      what installed apps download to update
#     Workspace_X.Y.Z_aarch64.app.tar.gz.sig  its signature (updater key)
#     latest.json                             what installed apps ask for
#     notes.md                                the release notes
#     SHA256SUMS
#
# Nothing is uploaded: `make release-publish` does that. The whole runbook is
# in docs/features/updates.md.
#
#   scripts/release.sh                         build and collect
#   scripts/release.sh manifest <version> <signature file> <url> <notes file> [date]
#                                              print a latest.json (used by the
#                                              build, and by release.test.sh)
#
# Environment:
#   RELEASE_KEY           the updater's private key file
#                         (default ~/.tauri/workspace-updater.key)
#   RELEASE_NOTES_FILE    release notes, plain text or Markdown
#                         (default: one line with the version)
#   RELEASE_REPO          owner/name on GitHub (default dedhaw/solid-succotash)
#   RELEASE_ALLOW_DIRTY   1: build with uncommitted changes (for trying things
#                         out; never for a release that is published)
#   RELEASE_TAURI_ARGS    more arguments for `tauri build`
#   RELEASE_OUT           where the folder goes (default target/release-artifacts)
#
# Signing with a Developer ID, and notarizing, need no change here: Tauri reads
# APPLE_SIGNING_IDENTITY, and APPLE_ID + APPLE_PASSWORD + APPLE_TEAM_ID (or
# APPLE_API_KEY + APPLE_API_ISSUER + APPLE_API_KEY_PATH), from the environment.
# Without them the app is signed ad hoc ("-" in tauri.conf.json).
set -euo pipefail

# Where the files `manifest` is given are looked for.
started_in=$PWD
cd "$(dirname "$0")/.."

TARGET=aarch64-apple-darwin
ARCH=aarch64
PLATFORM=darwin-aarch64
REPO=${RELEASE_REPO:-dedhaw/solid-succotash}

die() {
  echo "release: $*" >&2
  exit 1
}

# The names of a release's files. release-publish.sh uses them too.
dmg_name() { echo "Workspace_$1_$ARCH.dmg"; }
archive_name() { echo "Workspace_$1_$ARCH.app.tar.gz"; }
archive_url() { echo "https://github.com/$REPO/releases/download/v$1/$(archive_name "$1")"; }

# Prints the file that installed apps ask for, in the updater plugin's static
# format. The signature is the content of the .sig file, as it is.
manifest() {
  [ $# -ge 4 ] || die "usage: scripts/release.sh manifest <version> <signature file> <url> <notes file> [date]"
  local version=$1 signature_file=$2 url=$3 notes_file=$4
  local date=${5:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "'$version' is not a version (X.Y.Z)"
  [ -s "$signature_file" ] || die "no signature in $signature_file"
  [ -f "$notes_file" ] || die "no release notes at $notes_file"
  case "$url" in
    https://* | http://127.0.0.1[:/]* | http://localhost[:/]*) ;;
    *) die "the archive's address must be https:// (or http:// on this computer), not $url" ;;
  esac
  node -e '
    const fs = require("fs");
    const [version, signatureFile, url, notesFile, date, platform] = process.argv.slice(1);
    const manifest = {
      version,
      notes: fs.readFileSync(notesFile, "utf8").trim(),
      pub_date: date,
      platforms: {
        [platform]: { signature: fs.readFileSync(signatureFile, "utf8").trim(), url },
      },
    };
    console.log(JSON.stringify(manifest, null, 2));
  ' "$version" "$signature_file" "$url" "$notes_file" "$date" "$PLATFORM"
}

# The version a signature was made for. The updater refuses an archive whose
# signature names another version than latest.json (requireSignedVersion).
signed_version() {
  base64 -d <"$1" | sed -n 's/^trusted comment: .*version:\([^[:space:]]*\).*$/\1/p'
}

build() {
  [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] ||
    die "this builds the Apple Silicon app, and needs an Apple Silicon Mac"
  for tool in node npm cargo codesign lipo hdiutil shasum; do
    command -v "$tool" >/dev/null || die "$tool is missing"
  done

  if [ "${RELEASE_ALLOW_DIRTY:-}" != "1" ] && [ -n "$(git status --porcelain)" ]; then
    git status --short >&2
    die "there are uncommitted changes. Commit them first: a release is built from a commit."
  fi

  scripts/version.sh check
  local version
  version=$(scripts/version.sh get)

  local key=${RELEASE_KEY:-$HOME/.tauri/workspace-updater.key}
  [ -s "$key" ] || die "the updater's private key is not at $key.
  Without it this release could not be installed by the apps people already have.
  Restore the key from its backup, or name its file with RELEASE_KEY. See docs/features/updates.md, \"The key\"."

  local out=${RELEASE_OUT:-target/release-artifacts}/v$version
  local notes
  notes=$(mktemp)
  if [ -n "${RELEASE_NOTES_FILE:-}" ]; then
    [ -s "$RELEASE_NOTES_FILE" ] || die "no release notes at $RELEASE_NOTES_FILE"
    cat "$RELEASE_NOTES_FILE" >"$notes"
  else
    echo "Workspace v$version" >"$notes"
  fi

  rustup target list --installed 2>/dev/null | grep -qx "$TARGET" ||
    die "the Rust target $TARGET is not installed. Run: rustup target add $TARGET"

  echo "release: building Workspace $version for $TARGET"
  # The key's content, not its path, and never on a command line. An empty
  # password is said outright, or the build stops to ask for one.
  # shellcheck disable=SC2086  # RELEASE_TAURI_ARGS is several arguments
  TAURI_SIGNING_PRIVATE_KEY=$(cat "$key") \
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD=${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-} \
    npm run tauri -- build --target "$TARGET" ${RELEASE_TAURI_ARGS:-}

  local bundle=target/$TARGET/release/bundle
  local app=$bundle/macos/Workspace.app
  local dmg archive
  dmg=$bundle/dmg/$(dmg_name "$version")
  archive=$bundle/macos/Workspace.app.tar.gz
  for built in "$app" "$dmg" "$archive" "$archive.sig"; do
    [ -e "$built" ] || die "the build did not make $built"
  done

  # What was built is what was asked for.
  local found
  found=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")
  [ "$found" = "$version" ] || die "the app says it is version '$found', not '$version'"
  found=$(lipo -archs "$app/Contents/MacOS/"*)
  [ "$found" = "arm64" ] || die "the app is built for '$found', not arm64"
  codesign --verify --deep --strict "$app" || die "the app's code signature does not verify"
  found=$(signed_version "$archive.sig")
  [ "$found" = "$version" ] ||
    die "the update's signature is for version '$found', not '$version'. Installed apps would refuse it."

  rm -rf "$out"
  mkdir -p "$out"
  cp "$dmg" "$out/"
  cp "$archive" "$out/$(archive_name "$version")"
  cp "$archive.sig" "$out/$(archive_name "$version").sig"
  cp "$notes" "$out/notes.md"
  chmod 644 "$out/notes.md"
  manifest "$version" "$archive.sig" "$(archive_url "$version")" "$notes" >"$out/latest.json"
  rm -f "$notes"
  (cd "$out" && shasum -a 256 -- *.dmg *.tar.gz *.sig latest.json >SHA256SUMS)

  echo
  echo "release: Workspace $version is in $out"
  ls -lh "$out"
  echo
  echo "release: signed as: $(codesign -dv "$app" 2>&1 | sed -n 's/^Signature=//p;s/^Authority=//p' | head -1)"
  echo "release: next: try the .dmg, then \`make release-publish\` (docs/features/updates.md)."
}

case "${1:-}" in
  "") build ;;
  manifest)
    shift
    cd "$started_in"
    manifest "$@"
    ;;
  names)
    # For release-publish.sh: the files of version $2, one per line.
    dmg_name "$2"
    archive_name "$2"
    echo "$(archive_name "$2").sig"
    echo latest.json
    ;;
  *) die "usage: scripts/release.sh [manifest <version> <signature file> <url> <notes file> [date]]" ;;
esac
