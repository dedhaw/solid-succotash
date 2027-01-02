# ADR-022: The iPhone app has its own project

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-003](003-one-feature-one-slot-per-layer.md), [ADR-005](005-the-phone-runs-no-daemon.md), [ADR-008](008-native-access-through-narrow-commands.md), [ADR-013](013-the-phone-keeps-tokens-in-the-keychain.md)

## Context

One Tauri project, `apps/desktop`, built both the Mac app and the iPhone app.
They had one bundle id, and each carried code of the other behind `cfg`: the
Keychain, the camera and pairing links in the Mac app, windows and web views in
the iPhone app. You could not tell from the folders that there is an iPhone app.

## Decision

Each app is an npm workspace and a Tauri project of its own, and the UI they
share is a package:

| Folder | What |
|---|---|
| `apps/mobile` | The iPhone app: entry point, `Info.ios.plist`, the Keychain, the camera, pairing links |
| `apps/desktop` | The Mac app, with the embedded daemon |
| `packages/ui` | The UI both show, with its tests, and the place where it is put on the page (`src/main.tsx`) |

An app's own `src/main.tsx` only loads that of `packages/ui`, by path and not by
package name. Git worktrees here often borrow another checkout's `node_modules`,
where the name leads to that checkout's UI.

The iPhone app's bundle id is `app.workspace.mobile`. The Mac app keeps
`app.workspace.desktop`: its data folder is named after it.

The shared UI asks both shells the same questions. A shell answers for what it
does not have: the iPhone app says that it has no daemon, web views or windows
(`features/not_here.rs`), the Mac app that it has no store for tokens
(`features/secrets.rs`).

## Consequences

### Positive
- Each project holds only what its app needs. The iPhone app's manifest does not
  name the daemon, so no target condition has to keep it out.
- The two apps can get their own version, icon, signing and permissions.

### Negative
- To iOS it is a new app. One installed before this stays beside it, with its
  saved machines, until it is deleted. iOS may keep the tokens it had in the
  Keychain even then; the new app cannot read them. The new one has to be paired
  again. While both are installed, iOS chooses which of them opens a
  `workspace://pair` link.
- The two Vite configurations are nearly the same, and a new native command the
  shared UI calls needs an answer in both shells.
- What only a phone shows (scanning, pairing) is still in `packages/ui`, next to
  the connect screen, which a browser tab uses too.

### Rules
- `apps/mobile` MUST NOT depend on `workspace-core` or `workspace-daemon`.
- One app MUST NOT import from the other, and `packages/ui` from neither.
- A command the shared UI calls in either app MUST have an answer in both, or
  the UI MUST handle that it is missing.
- The bundle ids MUST NOT change: what an app has stored belongs to its id.

## Enforced by

- `apps/mobile/src-tauri/src/lib.rs`: `the_phone_app_has_no_daemon`.
- `apps/mobile/src-tauri/src/features/not_here.rs`:
  `the_browser_panel_knows_the_answer`, `no_window_is_open_and_none_can_be`.
- `apps/desktop/src-tauri/src/features/secrets.rs`:
  `this_app_says_it_has_no_store`.
- CI typechecks, lints and builds the UI of both on a pull request, and checks
  both Tauri crates on macOS after a merge. It builds no iOS app: run
  `make ios-sim`.
- Review only for the rest.

## Alternatives considered

- **Keep one project:** Tauri supports it, and it is less configuration. Turned
  down for the reasons under Context.
- **Keep the old bundle id for the iPhone app:** no app has been released, so
  nobody has to pair again but those who built it themselves, and changing it
  after a release would cost every user their data.

## References

- [Mobile](../features/mobile.md), [Architecture](../architecture.md)

## Amendment (2026-12-31)

Writing the iPhone app again in React Native was considered and turned down.
Only the code that talks to the daemon could be shared with the Mac app; the
agent chat, the terminal and pairing would be written a second time, and every
change after that made twice. The Tauri app already ran them. dedhaw asked for React Native at first, and then
left the choice open: Tauri is fine if it is better.

On a phone the shared UI offers agents and terminals only
([Mobile](../features/mobile.md)).

## Amendment (2027-01-01)

dedhaw narrowed what the phone is for: it shows the repositories that are open
on a computer and never opens one itself, and inside one it has agents,
terminals and the review of the workspace's changes. So which repositories are
open, until now known only to the app's window, is told to the daemon
(`PATCH /api/worktrees/open`), which a phone reads. That a phone can reach the
daemon inside the Mac app is [ADR-028](028-the-mac-app-lets-a-phone-in-when-asked.md).

- A phone MUST NOT register, open or close a repository on the computer.
- The list MUST NOT be empty only because no app has reported: then every
  repository the daemon knows is listed.

Enforced by `packages/ui/src/app/workspace/openRepos.test.tsx`,
`crates/daemon/tests/worktrees.rs` and `apps/mobile/e2e/shell.spec.ts`.
