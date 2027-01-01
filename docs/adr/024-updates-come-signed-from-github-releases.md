# ADR-024: Updates come signed from GitHub Releases, and install on a click

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md), [ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md), [ADR-008](008-native-access-through-narrow-commands.md), [ADR-009](009-test-tiers-and-what-ci-runs.md)

## Context

The first version of the Mac app goes to people as a disk image by email. From
then on they need new versions without another email, so the app has to fetch
and replace itself. Code that replaces the app is the most dangerous code in
it: whoever can feed it an archive runs their program on every machine.

Until now the app talked only to its own daemon, to machines the user added,
and to what the user's agents and browser tab reach. It never called anyone by
itself.

There is no Apple Developer ID yet, so the app is not notarized, and releases
are built on one laptop.

## Decision

**Where updates come from.** The GitHub Releases of this repository, over
HTTPS. The app asks
`https://github.com/dedhaw/solid-succotash/releases/latest/download/latest.json`
and downloads the archive that file names.

**The app calls out by itself.** The UI asks at launch and every 6 hours. This
is the first request the app makes to a third party without being asked. It
carries the address and nothing about the user or the machine. GitHub sees the
IP address and the time, as any web server does.

**Every update is verified.** An archive is installed only if its minisign
signature verifies against the public key built into the app, and the
signature was made for the version that was announced
(`requireSignedVersion`). `latest.json` is not signed; the second check is
what stops it from passing an old signed archive off as a new version. The
app never installs a version that is not higher than its own.

**Nothing is installed without a click.** A check downloads nothing. The
download and the install start when the user presses the button, or when the
app was started by hand with `WORKSPACE_UPDATE_ON_LAUNCH=install`.

**The UI reaches the updater through one command.** `updates_cmd` with
`version`, `check` and `install`, as [ADR-008](008-native-access-through-narrow-commands.md)
asks. The updater plugin is used from Rust only.

**The restart is a quit.** Before the app starts again the embedded daemon is
shut down as Quit does it, so chats and terminals come back
([ADR-001](001-daemon-owns-everything-with-a-lifetime.md)).

**The version.** `X.Y.Z`, starting at `0.0.0`; the first number 0 means pre-alpha.
It is written in `Cargo.toml` (`[workspace.package]`) and nowhere else by hand.
A tag `vX.Y.Z` and a GitHub release exist for each version that was published,
and a published version is never rebuilt or replaced.

## Consequences

### Positive
- A person installs once and stays current.
- Taking over the release address is not enough to push code to users: it
  also takes the private key, which is not on GitHub.
- Hosting costs nothing and needs no server of ours.

### Negative
- The app makes a request the user did not start. There is no switch to turn
  it off yet.
- If the private key is lost, installed apps can never be updated again. It
  has no password and lives on one laptop, so its backup is the only copy
  that counts.
- A stolen key together with the GitHub account is enough to ship anything.
- GitHub's "latest" skips pre-releases, so a release must never be marked as
  one, and there is one channel for everybody.
- Releases are made by hand on one machine, and the production checks run
  after the release exists, not before.
- Without notarization the first launch needs "Open Anyway", and macOS asks
  again for the microphone after each update.

### Rules
- An update MUST be installed only after its signature verified against the
  key in `tauri.conf.json`. No setting, variable or argument may skip or
  weaken that check, and `requireSignedVersion` MUST stay on.
- The endpoint MUST be HTTPS. Plain HTTP is allowed only to this computer, and
  only through `WORKSPACE_UPDATE_ENDPOINT`. The archive MUST come over HTTPS
  too, except from this computer when the endpoint is there.
- `dangerousAcceptInvalidCerts`, `dangerousAcceptInvalidHostnames`,
  `allowDowngrades` and `dangerousInsecureTransportProtocol` MUST NOT be set
  in `tauri.conf.json`.
- The UI MUST reach the updater only through `updates_cmd`. No updater
  permission in `capabilities/`, no `@tauri-apps/plugin-updater`.
- Nothing may download or install an update without a click by the user, or
  the launch variable.
- The request to the release address MUST NOT carry anything about the user,
  the machine or the app's state.
- Release notes and anything else from the release MUST NOT be logged
  ([ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md)), and MUST be
  shown as plain text.
- The app MUST restart after an update with `request_restart`, so that the
  daemon is shut down first.
- The private key MUST NOT be committed, printed or put in CI logs.
- The version MUST be changed with `make release-bump`, and
  `tauri.conf.json` MUST NOT have a `version`.

## Enforced by

- `apps/desktop/src-tauri/src/features/updates.rs`, run by `make test-desktop`:
  - `the_shipped_configuration_asks_github_over_https_and_checks_signatures`:
    the address, the key, `requireSignedVersion`, and none of the four
    switches.
  - `the_endpoint_variable_takes_https_or_this_computer`,
    `another_endpoint_keeps_the_public_key` and
    `the_archive_comes_over_https_or_from_a_local_test_server`.
  - `the_ui_has_no_updater_permission`.
  - `only_an_app_bundle_can_update_itself`: a development build never
    replaces its own folder.
  - `a_version_from_the_network_must_be_semver` and
    `notes_lose_control_characters_and_are_cut`.
- The signature check itself is the plugin's (`tauri-plugin-updater`), with
  tests of its own. It was tried against two real builds, with a tampered
  archive and a signature from another key: see
  [Updates](../features/updates.md), "Tested".
- `scripts/version.sh check`, in `make check` and in CI on every pull request;
  `scripts/version.test.sh` checks the check.
- `scripts/release.sh` stops when the update's signature is for another
  version than the app; `scripts/release-publish.sh` when the tag exists or
  the commit is not on `main`. `scripts/release.test.sh` checks `latest.json`.
- Review only: that nothing but the button and the launch variable calls
  `install`, what the request carries, the restart through `request_restart`,
  the 6 hours (in the UI), and the custody of the key.

## Alternatives considered

- **A server of our own for updates:** not needed while GitHub serves a public
  repository's releases, and it would be one more thing to run and to secure.
- **The updater's JavaScript API with its permissions:** turned down by
  ADR-008. The UI could then pass its own headers, proxy and target to the
  updater.
- **Installing in the background and applying at the next launch:** turned
  down. An install stops every running agent and terminal, so the user picks
  the moment.
- **Signing `latest.json` as well:** the plugin has no such check.
  `requireSignedVersion` covers what an unsigned `latest.json` could do.
- **Waiting for a Developer ID before the first release:** turned down, to get
  the pre-alpha to people now. The build takes the certificate from the environment
  when there is one.

## References

- [Updates and releases](../features/updates.md) and
  [the version pill and the Updates page](../features/updates-ui.md)
- `apps/desktop/src-tauri/src/features/updates.rs`, `scripts/release.sh`,
  `scripts/release-publish.sh`, `scripts/version.sh`
