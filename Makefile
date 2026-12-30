# Workspace: commands for humans. Run `make` to see them all.
# The justfile has the same commands, if you prefer `just`.

.DEFAULT_GOAL := help
.PHONY: help setup run-local dev-web daemon relay test test-rust test-web lint fmt fmt-check typecheck check build clean

help: ## Show this list
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z_-]+:.*## / {printf "  \033[36mmake %-12s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

setup: ## Install everything needed to build and run
	@command -v cargo >/dev/null || { echo "Rust is missing. Install it from https://rustup.rs"; exit 1; }
	@command -v npm >/dev/null || { echo "Node.js is missing. Install it from https://nodejs.org"; exit 1; }
	rustup component add rustfmt clippy
	npm install
	cargo fetch

run-local: ## Run the desktop app (daemon embedded), with hot reload
	npm run tauri dev

dev-web: ## Run only the UI in a browser at http://localhost:1420 (needs `make daemon`)
	npm run dev

daemon: ## Run the headless daemon on 127.0.0.1:7433
	cargo run -p workspace-daemon

relay: ## Run the relay server on 127.0.0.1:7434
	cargo run -p workspace-relay

test: test-rust test-web ## Run every test

test-rust: ## Run Rust tests
	cargo test

test-web: ## Run UI tests
	npm test

lint: ## Lint Rust and TypeScript
	cargo clippy --all-targets -- -D warnings
	npm run lint

typecheck: ## Typecheck TypeScript
	npm run typecheck

fmt: ## Format Rust and TypeScript
	cargo fmt --all
	npm run fmt

fmt-check: ## Fail if anything is unformatted
	cargo fmt --all -- --check

check: fmt-check lint typecheck test ## Everything CI runs

build: ## Build the Mac app into target/release/bundle
	npm run tauri build

clean: ## Delete build output
	cargo clean
	rm -rf apps/desktop/dist
