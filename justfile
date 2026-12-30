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
    npm install
    cargo fetch

# Run the desktop app (daemon embedded), with hot reload
run-local:
    npm run tauri dev

# Run only the UI in a browser at http://localhost:1420 (needs `just daemon`)
dev-web:
    npm run dev

# Run the headless daemon on 127.0.0.1:7433 (flags: just daemon --port 7500)
daemon *args:
    cargo run -p workspace-daemon -- {{args}}

# Run the relay server on 127.0.0.1:7434 (flags: just relay --addr 127.0.0.1:7600)
relay *args:
    cargo run -p workspace-relay -- {{args}}

# Run every test
test: test-rust test-web test-desktop

# Run Rust tests (all crates but the desktop shell)
test-rust:
    cargo test

# Run UI tests
test-web:
    npm test

# The Tauri crate is not a default workspace member (it is slow and embeds the
# built UI at compile time), so plain `cargo test` and `cargo clippy` skip it.

# Build the UI into apps/desktop/dist
build-web:
    npm run build

# Lint and test the desktop shell (the Tauri crate)
test-desktop: build-web
    cargo clippy -p workspace-desktop --all-targets -- -D warnings
    cargo test -p workspace-desktop

# Lint Rust and TypeScript
lint: lint-rust lint-web

# Lint Rust (all crates but the desktop shell)
lint-rust:
    cargo clippy --all-targets -- -D warnings

# Lint TypeScript
lint-web:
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

# Everything CI runs
check: ci-guard fmt-check lint typecheck test

# Fail if CI runs a command that `make check` does not
ci-guard:
    @scripts/ci-guard.sh

# Build the Mac app into target/release/bundle
build:
    npm run tauri build

# Mobile. The phone app runs no daemon: it connects to one on your Mac or
# server over your VPN. Setup and known gaps: docs/features/mobile.md.

# Create the iOS project (once per checkout; needs Xcode)
ios-init *args: _need-xcode
    npm run tauri -- ios init {{args}}

# Run the iOS app in the simulator, with hot reload (`just ios-dev --host` for a real phone)
ios-dev *args: _need-xcode
    @[ -d apps/desktop/src-tauri/gen/apple ] || { echo "No iOS project yet. Run: just ios-init"; exit 1; }
    npm run tauri -- ios dev {{args}}

# Create the Android project (once per checkout; needs the SDK)
android-init *args: _need-android
    npm run tauri -- android init {{args}}

# Run the Android app in the emulator, with hot reload
android-dev *args: _need-android
    @[ -d apps/desktop/src-tauri/gen/android ] || { echo "No Android project yet. Run: just android-init"; exit 1; }
    npm run tauri -- android dev {{args}}

_need-xcode:
    @xcodebuild -version >/dev/null 2>&1 || { echo "Xcode is missing or not set up. Install Xcode from the App Store, open it once to finish setup, then run: sudo xcode-select -s /Applications/Xcode.app. See docs/features/mobile.md"; exit 1; }

_need-android:
    @{ [ -d "${ANDROID_HOME:-}" ] && [ -d "${NDK_HOME:-}" ]; } || { echo "The Android SDK is missing. Install Android Studio with the SDK and NDK, then set ANDROID_HOME and NDK_HOME. See docs/features/mobile.md"; exit 1; }

# Delete build output
clean:
    cargo clean
    rm -rf apps/desktop/dist
