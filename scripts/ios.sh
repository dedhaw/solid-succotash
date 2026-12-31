#!/usr/bin/env bash
# The iOS steps `make` and `just` share. See docs/features/mobile.md.
#
#   scripts/ios.sh init [flags]   create the Xcode project and give it our icon
#   scripts/ios.sh sim [device]   build the app with its UI inside, then install
#                                 and open it in a simulator (name or UDID;
#                                 default: the one that is booted)
set -euo pipefail

cd "$(dirname "$0")/.."
project=apps/mobile/src-tauri/gen/apple
bundle_id=app.workspace.mobile

init() {
  npm run tauri -w @workspace/mobile -- ios init "$@"
  # The new project has Tauri's logo. iOS wants square icons with no
  # transparency, so the corners are filled with the icon's own background.
  local icons
  icons=$(mktemp -d)
  npm run tauri -w @workspace/mobile -- icon src-tauri/icons/icon.png --ios-color '#16181c' --output "$icons" >/dev/null
  cp "$icons"/ios/*.png "$project/Assets.xcassets/AppIcon.appiconset/"
  rm -rf "$icons"
}

sim() {
  local device=${1:-booted}
  [ -d "$project" ] || { echo "No iOS project yet. Run: make ios-init"; exit 1; }
  if [ "$device" = booted ]; then
    xcrun simctl list devices booted | grep -q Booted ||
      { echo "No simulator is running. Name one: make ios-sim SIM=\"iPhone 17\""; exit 1; }
  else
    xcrun simctl bootstatus "$device" -b
  fi
  npm run tauri -w @workspace/mobile -- ios build --debug --target aarch64-sim --ci
  xcrun simctl install "$device" "$project/build/arm64-sim/Workspace.app"
  xcrun simctl launch --terminate-running-process "$device" "$bundle_id"
}

command=${1:-}
[ $# -eq 0 ] || shift
case "$command" in
  init) init "$@" ;;
  sim) sim "$@" ;;
  *) echo "usage: scripts/ios.sh init|sim"; exit 2 ;;
esac
