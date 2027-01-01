# Workspace: commands for humans. Run `just` to see them all.
# The Makefile has the same commands, if you prefer `make`.

# Show this list
default:
    @just --list --unsorted

# Install everything needed to build and run
setup:
    @command -v cargo >/dev/null || { echo "Rust is missing. Install it from https://rustup.rs"; exit 1; }
    @command -v npm >/dev/null || { echo "Node.js is missing. Install it from https://nodejs.org"; exit 1; }
    rustup component add rustfmt clippy
    npm ci
    cargo fetch

# Run the desktop app (daemon embedded), with hot reload
run-local:
    npm run tauri dev

# Run the desktop app on main, and restart it when main gets new commits (INTERVAL=30 seconds)
run-local-rerun:
    scripts/run-local-rerun.sh

# Run only the UI in a browser at http://localhost:1420 (needs `just daemon`)
dev-web:
    npm run dev

# Run the headless daemon on 127.0.0.1:7433 (flags: just daemon --port 7500)
daemon *args:
    cargo run -p workspace-daemon -- {{args}}

# Run the relay server on 127.0.0.1:7434 (flags: just relay --addr 127.0.0.1:7600)
relay *args:
    cargo run -p workspace-relay -- {{args}}

# Run the fast tests (what pull requests run)
test: test-rust test-web

# Run fast Rust tests
test-rust:
    cargo test

# Run fast UI tests
test-web:
    npm test

# Run only the fast tests your change needs (compared with origin/main, or another base)
test-changed base="origin/main":
    scripts/affected.sh run {{base}}

# Run only the slow tests (real timeouts, heavy git work)
test-slow:
    cargo test -- --ignored
    npm run test:slow

# Run fast and slow tests (what production checks run)
test-all:
    cargo test -- --include-ignored
    npm run test:all

# Measure line coverage of all fast and slow tests
coverage: coverage-rust coverage-web

# Rust line coverage (needs cargo-llvm-cov: rustup component add llvm-tools-preview && cargo install cargo-llvm-cov --locked)
coverage-rust:
    cargo llvm-cov --html -- --include-ignored
    cargo llvm-cov report

# UI line coverage (report in packages/ui/coverage)
coverage-web:
    npm run test:coverage

# The Tauri crates (the Mac app, the iPhone app) are not default workspace
# members (they are slow and embed the built UI at compile time), so plain
# `cargo test` and `cargo clippy` skip them. CI checks them on macOS after a merge, not on pull requests.

# Build the UI of both apps into apps/*/dist
build-web:
    npm run build

# Lint and test the desktop shell (the Tauri crate)
test-desktop: build-web
    cargo clippy -p workspace-desktop --all-targets -- -D warnings
    cargo test -p workspace-desktop

# Lint and test the iPhone app's shell, built for this computer
test-mobile: build-web
    cargo clippy -p workspace-mobile --all-targets -- -D warnings
    cargo test -p workspace-mobile

# Run the iPhone app's UI tests in WebKit, against a real daemon (just test-phone agent.spec.ts)
test-phone *args:
    cargo build -p workspace-daemon
    npm run build -w @workspace/mobile
    npx playwright install webkit
    npm run test:e2e -w @workspace/mobile -- {{args}}

# Build the iPhone app and test it in a simulator of its own (just test-sim --no-build; needs Xcode, just ios-init)
test-sim *args: _need-xcode
    cargo build -p workspace-daemon
    node apps/mobile/sim-tests/run.ts {{args}}

# Lint Rust and TypeScript
lint:
    cargo clippy --all-targets -- -D warnings
    npm run lint

# Typecheck TypeScript
typecheck:
    npm run typecheck

# Format Rust and TypeScript
fmt:
    cargo fmt --all
    npm run fmt

# Fail if anything is unformatted
fmt-check:
    cargo fmt --all -- --check

# Everything CI runs anywhere: slow tests and the app shells too
check-all: ci-guard version-check fmt-check lint typecheck test-all test-desktop test-mobile test-phone

# Fail if CI runs a command no make check runs, or Rust code starts a program by itself
ci-guard:
    @scripts/ci-guard.sh
    @scripts/starts-guard.sh

# Everything CI runs on a pull request
check: ci-guard version-check fmt-check lint typecheck test build-web

# BDD: user journeys in a real browser against a real daemon, one microVM per
# scenario. Not part of `check`: it needs shuru. See tests/bdd/README.md.

# Run the BDD scenarios, e.g. `just bdd features/terminal.feature` (needs shuru)
bdd *args:
    ./scripts/bdd.sh {{args}}

# Open the report of the last BDD run, or of the run id given
bdd-report *run:
    npx --no-install attest report --app tests/bdd {{run}}

# Publish the last BDD run to SageOx
bdd-publish:
    ./scripts/bdd-publish.sh

# Build the Mac app into target/release/bundle
build:
    npm run tauri build

# Releases of the Mac app. The runbook is docs/features/updates.md.

# Fail if the places that hold the app's version disagree
version-check:
    @scripts/version.sh check

# Build the Mac installer (.dmg) and the update files into target/release-artifacts
release:
    scripts/release.sh

# Tag the version and publish the built release on GitHub (just release-publish --dry-run to only show what it would do)
release-publish *args:
    scripts/release-publish.sh {{args}}

# Set the app's version everywhere (just release-bump 0.0.1)
release-bump version:
    scripts/version.sh set {{version}}

# Mobile. The phone app runs no daemon: it connects to one on your Mac or
# server over your VPN. Setup and known gaps: docs/features/mobile.md.

# Create the iOS project (once per checkout; needs Xcode)
ios-init *args: _need-xcode
    scripts/ios.sh init {{args}}

# Run the iOS app in the simulator, with hot reload (`just ios-dev --host` for a real phone)
ios-dev *args: _need-xcode
    @[ -d apps/mobile/src-tauri/gen/apple ] || { echo "No iOS project yet. Run: just ios-init"; exit 1; }
    npm run tauri -w @workspace/mobile -- ios dev {{args}}

# Build the iOS app and open it in a simulator, no dev server (`just ios-sim "iPhone 17"`; default: the running one)
ios-sim sim="booted": _need-xcode
    scripts/ios.sh sim "{{sim}}"

# Create the Android project (once per checkout; needs the SDK)
android-init *args: _need-android
    npm run tauri -w @workspace/mobile -- android init {{args}}

# Run the Android app in the emulator, with hot reload
android-dev *args: _need-android
    @[ -d apps/mobile/src-tauri/gen/android ] || { echo "No Android project yet. Run: just android-init"; exit 1; }
    npm run tauri -w @workspace/mobile -- android dev {{args}}

_need-xcode:
    @xcodebuild -version >/dev/null 2>&1 || { echo "Xcode is missing or not set up. Install Xcode from the App Store, open it once to finish setup, then run: sudo xcode-select -s /Applications/Xcode.app. See docs/features/mobile.md"; exit 1; }

_need-android:
    @{ [ -d "${ANDROID_HOME:-}" ] && [ -d "${NDK_HOME:-}" ]; } || { echo "The Android SDK is missing. Install Android Studio with the SDK and NDK, then set ANDROID_HOME and NDK_HOME. See docs/features/mobile.md"; exit 1; }

# Apply the rules for main kept in .github/ (needs repo admin)
protect-main:
    scripts/protect-main.sh

# Delete build output
clean:
    cargo clean
    rm -rf apps/desktop/dist apps/mobile/dist
