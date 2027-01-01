#!/usr/bin/env bash
# The iOS steps `make` and `just` share. See docs/features/mobile.md.
#
#   scripts/ios.sh init [flags]   create the Xcode project and give it our icon
#   scripts/ios.sh build          build the app with its UI inside, for a simulator
#   scripts/ios.sh sim [device]   the same, then install and open it in a simulator (name or UDID;
#                                 default: the one that is booted)
set -euo pipefail

cd "$(dirname "$0")/.."
project=apps/mobile/src-tauri/gen/apple
bundle_id=app.workspace.mobile

init() {
  npm run tauri -w @workspace/mobile -- ios init "$@"
  # The new project has Tauri's logo: `ios init` does not read src-tauri/icons.
  # Ours are in icons/ios, under the names the project's asset catalog uses
  # (square, no transparency; how they are made: docs/features/mobile.md).
  cp apps/mobile/src-tauri/icons/ios/AppIcon-*.png "$project/Assets.xcassets/AppIcon.appiconset/"
}

build() {
  [ -d "$project" ] || { echo "No iOS project yet. Run: make ios-init"; exit 1; }
  npm run tauri -w @workspace/mobile -- ios build --debug --target aarch64-sim --ci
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
  build
  xcrun simctl install "$device" "$project/build/arm64-sim/Workspace.app"
  xcrun simctl launch --terminate-running-process "$device" "$bundle_id"
}

command=${1:-}
[ $# -eq 0 ] || shift
case "$command" in
  init) init "$@" ;;
  build) build ;;
  sim) sim "$@" ;;
  *) echo "usage: scripts/ios.sh init|build|sim"; exit 2 ;;
esac
