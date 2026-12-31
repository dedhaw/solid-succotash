# ADR-008: Native access goes through narrow Rust commands

**Status:** Accepted
**Date:** 2026-12-30
**Decision makers:** dedhaw
**Related:** [ADR-002](002-token-on-every-api-request.md), [ADR-003](003-one-feature-one-slot-per-layer.md)

## Context

Some features need the operating system: a folder dialog, showing a folder in
Finder, browser pages, extra windows. Tauri's plugins offer these to the UI
through permissions, but the permissions cover more than the app needs. The
opener plugin's cover opening files and URLs, limited by path patterns.
Worktrees can be anywhere on disk, so no useful pattern could be written.

The app also shows untrusted web pages in its Browser tab. Those pages must not
be able to call the app.

## Decision

Each native feature has one Rust command, `<feature>_cmd(action, args)`, that
does a small set of named things and checks its arguments. A plugin may be used
from Rust without giving the UI its permissions. For example, the UI can ask to
pick one folder, but has no dialog permission.

Web pages get nothing. The only capability has no `remote` block.

## Consequences

### Positive
- What the UI can ask of the system is a short list that can be read in
  `apps/desktop/src-tauri/src/features/`.
- A page in the Browser tab cannot call any command, `daemon_info` with the
  daemon's token included.

### Negative
- Each new native action has to be written and checked in Rust, also where a
  plugin has it ready.
- The capability applies to every window, so a page that loaded the app's own
  origin would count as the app. Navigation has to refuse that origin.

### Rules
- A native action MUST be added to a `<feature>_cmd`, and MUST check its
  arguments in Rust.
- A path MUST be passed to a program as one argument, never through a shell.
- A plugin permission MUST NOT be added to
  `apps/desktop/src-tauri/capabilities/default.json` when a narrow command would
  do. Notifications and a few window actions are there today.
- A capability that matches `"*"` or `browser-*` MUST NOT get a `remote` block.

## Enforced by

- Tauri's access control, with `capabilities/default.json`.
- `apps/desktop/src-tauri/src/features/native.rs`:
  `reveal_needs_an_absolute_path`, `reveal_accepts_only_existing_directories`
  and `the_folder_is_one_argument_to_the_file_manager`.
- `apps/desktop/src-tauri/src/features/browser.rs`:
  `the_apps_own_origin_is_refused` and `page_started_navigations_are_filtered`.
- Review only for additions to `default.json`. The Rust tests here run on pushes
  to `main` and with `make test-desktop`, not on pull requests.

## Alternatives considered

- **`tauri-plugin-opener` for "Reveal in Finder":** turned down for the reason
  under Context.
- **Giving the UI the dialog plugin's permissions and JavaScript package:** not
  done, so that the UI cannot ask for save dialogs or message boxes.

## References

- [Native folders](../features/native.md), "Permissions, and why", and
  [Browser](../features/browser.md), "Security"
- [#37](https://github.com/dedhaw/solid-succotash/pull/37) folder picker and
  reveal, [#6](https://github.com/dedhaw/solid-succotash/pull/6) the browser

## Amendment (2026-12-31)

The iPhone app has commands and a capability of its own, in
`apps/mobile/src-tauri` ([ADR-022](022-the-iphone-app-has-its-own-project.md)).
The rules hold for both.
