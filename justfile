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

# Run the headless daemon on 127.0.0.1:7433
daemon *args:
    cargo run -p workspace-daemon -- {{args}}

# Run the relay server on 127.0.0.1:7434
relay *args:
    cargo run -p workspace-relay -- {{args}}

# Run every test
test: test-rust test-web

# Run Rust tests
test-rust:
    cargo test

# Run UI tests
test-web:
    npm test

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

# Everything CI runs
check: fmt-check lint typecheck test

# Build the Mac app into target/release/bundle
build:
    npm run tauri build

# Delete build output
clean:
    cargo clean
    rm -rf apps/desktop/dist
