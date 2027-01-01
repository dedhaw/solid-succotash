# Workspace: commands for humans. Run `make` to see them all.
# The justfile has the same commands, if you prefer `just`.

.DEFAULT_GOAL := help
.PHONY: help setup run-local run-local-rerun dev-web daemon relay test test-rust test-web test-slow test-all test-changed protect-main lint fmt fmt-check typecheck check bdd bdd-report bdd-publish build clean

help: ## Show this list
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z_-]+:.*## / {printf "  \033[36mmake %-12s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

setup: ## Install everything needed to build and run
	@command -v cargo >/dev/null || { echo "Rust is missing. Install it from https://rustup.rs"; exit 1; }
	@command -v npm >/dev/null || { echo "Node.js is missing. Install it from https://nodejs.org"; exit 1; }
	rustup component add rustfmt clippy
	npm ci
	cargo fetch

run-local: ## Run the desktop app (daemon embedded), with hot reload
	npm run tauri dev

run-local-rerun: ## Run the desktop app on main, and restart it when main gets new commits (INTERVAL=30 seconds)
	scripts/run-local-rerun.sh

dev-web: ## Run only the UI in a browser at http://localhost:1420 (needs `make daemon`)
	npm run dev

daemon: ## Run the headless daemon on 127.0.0.1:7433 (flags: make daemon ARGS="--port 7500")
	cargo run -p workspace-daemon -- $(ARGS)

relay: ## Run the relay server on 127.0.0.1:7434 (flags: make relay ARGS="--addr 127.0.0.1:7600")
	cargo run -p workspace-relay -- $(ARGS)

test: test-rust test-web ## Run the fast tests (what pull requests run)

test-rust: ## Run fast Rust tests
	cargo test

test-web: ## Run fast UI tests
	npm test

test-changed: ## Run only the fast tests your change needs (compared with origin/main)
	scripts/affected.sh run

test-slow: ## Run only the slow tests (real timeouts, heavy git work)
	cargo test -- --ignored
	npm run test:slow

test-all: ## Run fast and slow tests (what production checks run)
	cargo test -- --include-ignored
	npm run test:all

.PHONY: coverage coverage-rust coverage-web
coverage: coverage-rust coverage-web ## Measure line coverage of all fast and slow tests

coverage-rust: ## Rust line coverage (needs cargo-llvm-cov)
	@command -v cargo-llvm-cov >/dev/null || { echo "cargo-llvm-cov is missing. Run: rustup component add llvm-tools-preview && cargo install cargo-llvm-cov --locked"; exit 1; }
	cargo llvm-cov --html -- --include-ignored
	cargo llvm-cov report

coverage-web: ## UI line coverage (report in packages/ui/coverage)
	npm run test:coverage

# The Tauri crates (the Mac app, the iPhone app) are not default workspace
# members (they are slow and embed the built UI at compile time), so plain
# `cargo test` and `cargo clippy` skip them. CI checks them on macOS after a merge, not on pull requests.
.PHONY: build-web test-desktop test-mobile check-all ci-guard
build-web: ## Build the UI of both apps into apps/*/dist
	npm run build

test-desktop: build-web ## Lint and test the desktop shell (the Tauri crate)
	cargo clippy -p workspace-desktop --all-targets -- -D warnings
	cargo test -p workspace-desktop

test-mobile: build-web ## Lint and test the iPhone app's shell, built for this computer
	cargo clippy -p workspace-mobile --all-targets -- -D warnings
	cargo test -p workspace-mobile

.PHONY: test-phone test-sim
test-phone: ## Run the iPhone app's UI tests in WebKit, against a real daemon (ARGS="agent.spec.ts")
	cargo build -p workspace-daemon
	npm run build -w @workspace/mobile
	npx playwright install webkit
	npm run test:e2e -w @workspace/mobile -- $(ARGS)

test-sim: ## Build the iPhone app and test it in a simulator of its own (ARGS="--no-build"; needs Xcode, make ios-init)
	@$(NEED_XCODE)
	cargo build -p workspace-daemon
	node apps/mobile/sim-tests/run.ts $(ARGS)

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

check-all: ci-guard version-check fmt-check lint typecheck test-all test-desktop test-mobile test-phone ## Everything CI runs anywhere: slow tests and the app shells too

ci-guard: ## Fail if CI runs a command no make check runs, or Rust code starts a program by itself
	@scripts/ci-guard.sh
	@scripts/starts-guard.sh

check: ci-guard version-check fmt-check lint typecheck test build-web ## Everything CI runs on a pull request

# BDD: user journeys in a real browser against a real daemon, one microVM per
# scenario. Not part of `check`: it needs shuru. See tests/bdd/README.md.
# Narrow a run with BDD_ARGS, e.g. `make bdd BDD_ARGS="features/terminal.feature"`.
bdd: ## Run the BDD scenarios (needs shuru; see tests/bdd/README.md)
	./scripts/bdd.sh $(BDD_ARGS)

bdd-report: ## Open the report of the last BDD run (or RUN=<run id>)
	npx --no-install attest report --app tests/bdd $(RUN)

bdd-publish: ## Publish the last BDD run to SageOx
	./scripts/bdd-publish.sh

build: ## Build the Mac app into target/release/bundle
	npm run tauri build

# Releases of the Mac app. The runbook is docs/features/updates.md.
.PHONY: version-check release release-publish release-bump
version-check: ## Fail if the places that hold the app's version disagree
	@scripts/version.sh check

release: ## Build the Mac installer (.dmg) and the update files into target/release-artifacts
	scripts/release.sh

release-publish: ## Tag the version and publish the built release on GitHub (DRY_RUN=1 to only show what it would do)
	scripts/release-publish.sh $(if $(DRY_RUN),--dry-run)

release-bump: ## Set the app's version everywhere (make release-bump VERSION=0.0.1)
	scripts/version.sh set $(VERSION)

# Mobile. The phone app runs no daemon: it connects to one on your Mac or
# server over your VPN. Setup and known gaps: docs/features/mobile.md.
# Pass extra flags with ARGS, e.g. `make ios-dev ARGS="--host"` for a real phone.
.PHONY: ios-init ios-dev ios-sim android-init android-dev
IOS_PROJECT := apps/mobile/src-tauri/gen/apple
ANDROID_PROJECT := apps/mobile/src-tauri/gen/android
NEED_XCODE = xcodebuild -version >/dev/null 2>&1 || { echo "Xcode is missing or not set up. Install Xcode from the App Store, open it once to finish setup, then run: sudo xcode-select -s /Applications/Xcode.app. See docs/features/mobile.md"; exit 1; }
NEED_ANDROID = { [ -d "$${ANDROID_HOME:-}" ] && [ -d "$${NDK_HOME:-}" ]; } || { echo "The Android SDK is missing. Install Android Studio with the SDK and NDK, then set ANDROID_HOME and NDK_HOME. See docs/features/mobile.md"; exit 1; }

ios-init: ## Create the iOS project (once per checkout; needs Xcode)
	@$(NEED_XCODE)
	scripts/ios.sh init $(ARGS)

ios-dev: ## Run the iOS app in the simulator, with hot reload
	@$(NEED_XCODE)
	@[ -d $(IOS_PROJECT) ] || { echo "No iOS project yet. Run: make ios-init"; exit 1; }
	npm run tauri -w @workspace/mobile -- ios dev $(ARGS)

ios-sim: ## Build the iOS app and open it in a simulator, no dev server (SIM="iPhone 17"; default: the running one)
	@$(NEED_XCODE)
	scripts/ios.sh sim $(if $(SIM),"$(SIM)")

android-init: ## Create the Android project (once per checkout; needs the SDK)
	@$(NEED_ANDROID)
	npm run tauri -w @workspace/mobile -- android init $(ARGS)

android-dev: ## Run the Android app in the emulator, with hot reload
	@$(NEED_ANDROID)
	@[ -d $(ANDROID_PROJECT) ] || { echo "No Android project yet. Run: make android-init"; exit 1; }
	npm run tauri -w @workspace/mobile -- android dev $(ARGS)

protect-main: ## Apply the rules for main kept in .github/ (needs repo admin)
	scripts/protect-main.sh

clean: ## Delete build output
	cargo clean
	rm -rf apps/desktop/dist apps/mobile/dist
