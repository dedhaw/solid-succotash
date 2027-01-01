# ADR-026: The app keeps the browser's cookies in a file of its own

**Status:** Accepted
**Date:** 2026-12-31
**Decision makers:** dedhaw
**Related:** [ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md), [ADR-008](008-native-access-through-narrow-commands.md), [ADR-019](019-one-daemon-owns-a-data-directory.md)

## Context

People had to sign in to sites in the Browser tabs again and again. WebKit
writes a cookie to disk only if it has an expiry date, and many sites sign
people in with one that has none. `make run-local-rerun` restarts the app on
every merge. WebKit also keeps separate cookies for each copy of the app, so
the one being developed and the installed one needed a sign-in each.

## Decision

The desktop app also keeps all cookies of its browser, those without an expiry
date included, in `app.workspace.browser/cookies.json` beside the apps' data
folders. Each running copy merges its webviews' cookies with that file: before
its first page opens, after a page loads, and every 15 seconds while a page is
open. The builds that share the file are named in the code.

## Consequences

### Positive
- A sign-in lasts until the site ends it or the person signs out, and counts in
  every copy. So does a sign-out.

### Negative
- A cookie meant to end with the browser no longer does.
- The file is not encrypted. Any program running as the user can read it,
  agents included. That was already so for the cookies WebKit saves.
- What changed in the last seconds before the app is killed can be missed.

### Rules
- The file and its folder MUST be readable by the user only.
- A cookie MUST NOT be logged, or returned by a command.
- A cookie missing from the webview after a launch MUST NOT count as a sign-out.
- A build that is not named MUST keep its cookies to itself.

## Enforced by

Tests in `apps/desktop/src-tauri/src/features/browser/logins.rs`:
`only_this_user_can_read_the_files`, `a_session_cookie_comes_back_after_a_restart`,
`two_apps_share_sign_ins_and_sign_outs` and
`a_build_under_another_name_keeps_to_itself`. The cookie type has no `Debug`.
Review only for the rest.

## Alternatives considered

- **Encrypting the file with a key in the Keychain:** the app is signed ad hoc,
  so each build is a new program to macOS and could ask for the Keychain again.
  Worth another look once the app has a Developer ID.
- **Tauri's cookie calls:** their cookie type drops the leading dot of a domain,
  so a cookie for every host under a domain comes back for one host only.

## References

- [Browser](../features/browser.md), "Staying signed in"
