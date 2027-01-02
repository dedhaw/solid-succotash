# Mobile

On a phone or tablet, Workspace runs no daemon of its own. It is a remote
control for a daemon on your Mac or server, reached over your mesh VPN
(Tailscale, ZeroTier, NetBird, ...). The mobile app is a Tauri project of its own,
`apps/mobile`, and shows the same React UI as the desktop app, `packages/ui`
([ADR-022](../adr/022-the-iphone-app-has-its-own-project.md)).

Status: early. The iOS app builds and works in the iPhone simulator, where
`make test-sim` uses it as a person does. It has not been run on a real iPhone, and **no Android
build has been produced yet** (see [What is verified](#what-is-and-is-not-verified)).

## What is in this slot

| Piece | Where |
|---|---|
| One-column layout, drawer, tab strip, safe areas, touch targets | `packages/ui/src/app/mobile.css` |
| Room for the on-screen keyboard | `features/mobile/keyboard.ts` |
| Drawer state and its top-bar button | `packages/ui/src/features/mobile/drawer.tsx` (rendered by `App.tsx`) |
| Which kinds of tab can be opened here | `packages/ui/src/features/offered.ts` |
| First-run / "can't reach your machine" connect screen | `features/mobile/ConnectScreen.tsx` (in the feature's `Background`) |
| Settings → Connection | `features/mobile/ConnectionPanel.tsx` |
| The pre-save checks | `features/mobile/connect.ts` |
| Address parsing, shared with the Machines panel | `features/network/address.ts` |
| Entry point | `apps/mobile/src/main.tsx`, which loads `packages/ui/src/main.tsx` |
| Pairing links, camera, Keychain | `apps/mobile/src-tauri/src/features/` (`links.rs`, `scan.rs`, `secrets.rs`) |
| Answers for what a phone does not have | `apps/mobile/src-tauri/src/features/not_here.rs` |
| `make ios-init`, `ios-sim`, `ios-dev`, `android-init`, `android-dev` (same in `just`) | `Makefile`, `justfile`, `scripts/ios.sh` |
| iOS additions to `Info.plist` | `apps/mobile/src-tauri/Info.ios.plist` |

This slot has no daemon routes and publishes no events.

## Layout on small screens

The phone layout applies when this media query matches (it is written once in
`app/mobile.css` and once as `NARROW_QUERY` in `drawer.tsx`; keep them equal):

    (max-width: 700px), (max-height: 500px) and (hover: none) and (pointer: coarse)

That is: any window narrower than 700px, or a phone turned on its side. The
desktop window's minimum width is 720px, so the Mac app never enters it.

In that layout:

- The sidebar is a drawer that slides over the page. The button at the left of
  the top bar opens it; tapping outside it, pressing Escape, picking a worktree,
  or anything that switches the main tab closes it. While closed it is `inert`.
  What it holds is under [Agents, terminals and changes only](#agents-terminals-and-changes-only).
- Panes keep their tab strip, 44px tall. More tabs than fit scroll with a swipe
  along the row. Only the tab in front has a close button: to close another,
  go to it first, or use its row in the drawer.
- There is no Environment tray. In place of its button is **Review changes**.
- Settings covers everything below the top bar, which says "Settings", with its
  sections in a scrolling row that ends before the close button. Sections about
  a keyboard or about windows (Keyboard shortcuts, Windows, Terminal's Option
  key) are not listed on a touch device: `available: notOnTouch` from
  `lib/touch.ts`. A problem a section reports is scrolled into view
  (`app/alertsInView.ts`).
- Notifications and other messages come in under the top bar, clear of the
  message box, an agent's Allow and Deny, and a terminal's keys. On the start
  screen, and while the bell's list is open, they come in at the bottom.
- Buttons, selects and text inputs are at least 44px tall; inputs use 16px text
  so that what you type is easy to read. A box is ticked by its whole line.
- A field for a path, an address or a name has `spellCheck={false}`, and with it
  `autoCapitalize="off"` and `autoCorrect="off"`.
- Safe-area insets (notch, home indicator) are padded on every edge.
- Light mode has a darker `--text-faint` and `--warn` here, for 4.5 to 1.
- The layout ends where the on-screen keyboard begins, so the message box, the
  end of a terminal and the top bar stay in view. iOS only lays the keyboard
  over the page; `features/mobile/keyboard.ts` measures what it covers and sets
  `--keyboard-h` (its height) and `data-keyboard` on `<html>`. Use
  `var(--safe-bottom)` for the home indicator: it is 0 while the keyboard is up.
- The page does not zoom in on a focused field (`maximum-scale` in
  `index.html`), whatever the size of its text.

On any touch device, at any width (`(hover: none) and (pointer: coarse)`, e.g.
an iPad), the top bar drops the 84px it reserves for macOS window buttons.

There, key hints ("⌘ O", "⌘1") are not shown either: `withKeys` and
`useTouchOnly`. What a mouse finds by pointing or double-clicking has a button:
each workspace's row in the sidebar has a "More" menu with Rename, Add a
worktree and Close workspace.

On a touch device the keyboard opens when you tap a field, not because a tab
came to the front or an approval was answered: call `focusForTyping` from
`lib/touch.ts` instead of `focus()` for a field the person did not tap.

In an agent's chat on a touch device, Return in the message box is a new line,
as an on-screen keyboard has no Shift+Return; the button sends. (With a keyboard
attached, Command+Return sends.) While the agent works and something is typed,
a **Queue message** button stands beside Stop. On a narrow screen the model and
effort menus end below the top bar however high the keyboard is
(`features/agents/menuRoom.ts`), and the lists over the message box say all of
each row on a second line. The lists of earlier chats and messages open without
the keyboard, and their Rename and Delete always show.

For other features: the shell element carries `data-drawer="open" | "closed"`
on narrow screens and no such attribute on desktop; the sidebar is `#sidebar`.
Style your own panel for small screens with the same media query in your own
CSS. Do not import from `features/mobile`.

### Agents, terminals and changes only

Decided 2026-12-31, and reviews added 2027-01-01: on a phone a workspace has
agents, terminals and the review of its changes. Files, browser pages and
drawings are for a bigger screen. The rule follows the phone layout, so an iPad,
or a desktop window that is wide enough, has everything.

`features/offered.ts` is the one place that says which kinds can be opened.
Anything that opens a tab asks it (`isOffered`, or `useOffered` while drawing).

- **Review changes**, at the right of the top bar, says how many files are
  uncommitted in the worktree of the tab in front, and opens the review
  ([changes](changes.md)): every diff on one page, "Uncommitted" or "Branch". A
  tap on a line's number writes a comment, which goes to an agent's message box.
  Files cannot be opened from it.
- **The drawer** lists workspaces, agents and terminals. Agents of the workspace
  that have no tab here, such as one started on the computer, are listed too; a
  tap opens them.
- **The new-tab menu** offers an agent, a terminal and the changes; the commands
  an agent and a terminal. Split layouts are not offered, only the way back to a single pane.
- **A tab of another kind that is already open stays**, in the strip and in the
  drawer, until the person closes it. A desktop window may be narrow for a
  moment, and the tab may hold text nobody saved. Its list has no `+`, and goes
  when its last tab closes.
- **A file an agent names** is plain text, not a link. An HTML file still shows
  its preview in the chat, and the row of an edit opens to what changed.
- **Web addresses and pull requests** open outside the app
  (`features/browser/link.ts`). The iPhone app's web view opens no windows, so
  its shell opens Safari (`links_cmd`, `http` and `https` only). Where neither
  works the address is copied and a message says so.

### The start screen

Decided 2027-01-01: a phone lists the repositories that are **open on the
computer**, and opens none itself. It has no "Open a repository", in the start
screen, the switcher or the commands, and no Worktrees section in Settings. This
goes by the device (`isHandheld` in `lib/touch.ts`), not by the width.

- The app on the computer tells its daemon what it opens and closes
  (`app/workspace/openRepos.ts`, [worktrees](worktrees.md)), and the phone's list
  follows at once. One that is closed there stays on the phone's screen for who
  is in it, and is gone from the list. Opened again later, the phone starts on
  the list instead.
- When no app has ever told this daemon anything (a server, or an older daemon),
  every repository it knows is listed.
- Over the list is what needs an answer, what works and what is finished.
- With more than one saved computer, a list of them switches to another. A
  computer is called what the person named it, else what it calls itself.
- "All repositories" in the switcher comes back here, and closes nothing.

A narrow window on a computer keeps "Open a repository".

## Connecting

`lib/daemon.ts` already knows how to talk to a chosen remote daemon. This slot
adds the screens around it.

**Connect screen.** A full-screen dialog, shown when the app has no embedded
daemon (a phone, or a browser tab) and the current target is offline, or a
connection attempt has been pending for more than 1.5 seconds. (A request to a
mesh address with the VPN off does not fail quickly; it hangs.) A machine that
did answer also gets 1.5 seconds to come back before the dialog covers the app:
a daemon restarts, and a phone wakes up before its VPN. It lists the other
saved machines, each a tap away, and has an
address field, a token field, and a reminder to turn on the VPN. If a machine
was saved before, the dialog names it and offers "Keep waiting", which hides
the dialog until the next time the connection drops. The shell keeps trying
every 1.5 seconds either way, and at once when the app comes back to the front,
at a tap, or with **Try now**; the dialog goes away when the daemon answers.

It also appears when the daemon answers but refuses the token this app has, or
the lack of one: "This daemon needs its token", with the address filled in. It
looks again each time the event stream closes, so a daemon that restarts with a
new token within seconds is noticed too.

In the phone app a machine you connect to, with this form or by pairing, is also
kept under **Saved machines** in Settings → Machines.

When the daemon is expected on this very device (a loopback address was
chosen, or a browser tab is still on the default `127.0.0.1:7433`) the dialog
says so instead: "Can't reach the daemon on this machine", start `workspaced`,
and no VPN reminder, since a VPN has no part in reaching loopback. In the
phone app the unchosen default is only a placeholder, so first run there
still asks for a machine and the VPN.

**Checks before saving** (`checkDaemon`). Nothing is stored and the current
connection is not touched until all pass:

1. The address parses, by the same rules as the Machines panel (see
   [Typing an address](network.md#typing-an-address)). A bare host gets
   `http://` and port 7433 (`100.64.0.2` becomes `http://100.64.0.2:7433`); a
   typed port is kept, including `:80`; a bare IPv6 address is accepted. URLs
   with a user, password, query or fragment are rejected, so a token cannot
   end up in the address.
2. `GET <url>/health` answers, to the end, within 6 seconds with `name: "workspaced"`.
   Otherwise: "couldn't reach" (with the VPN hint, unless the address is this
   device; on a phone, where no daemon runs, it then says that it is), or "something answered but it isn't a Workspace daemon".
3. `GET <url>/api/terminal` with `Authorization: Bearer <token>` is not 401 or
   403. `/health` needs no token, so this is the step that catches a wrong
   one. Any other status counts as accepted: the daemon requires the token for
   every path under `/api`, including ones that do not exist.

**Pairing link** (`PairScreen`). A `workspace://pair` link, from the QR code on
the computer ([Pair a phone](network.md#pair-a-phone)), opens the app and asks
"Connect to this machine?" with the address. Nothing is sent before the answer.
The link reaches the page through `links_cmd`
(`apps/mobile/src-tauri/src/features/links.rs`), which keeps it in memory and gives it out
once. The scheme is registered in `Info.ios.plist`.

**Scanner** (`Scanner.tsx`). In the phone app the same form has "Scan a pairing
code". It reads the QR code with the camera and asks as for a link. The camera
is reached through `scan_cmd` (`apps/mobile/src-tauri/src/features/scan.rs`), which hands
over pairing links only. In a simulator, which has no camera, it says so. A
pairing link that arrives meanwhile ends the scan and is asked about.

**Connection panel** (Settings → Connection). Shows the daemon URL, its kind,
the status, and whether a token is set (never the token itself). The kind
comes from the address, not from how it was picked: "Built into this app",
"This machine (local daemon)" for any loopback address, "Another machine"
otherwise, with "none chosen" added for the unchosen default. The "turn on
your VPN" hint shows only for a daemon on another machine. "Change" opens
the same form. "Disconnect" forgets the chosen address: on desktop the app
returns to its embedded daemon, on mobile the connect screen comes back. A
machine under Saved machines stays there, with its token, until **Forget**.

Saved machines and peer discovery belong to the `network` feature ("Machines"),
not to this one.

## No embedded daemon on mobile

- `apps/mobile/src-tauri/Cargo.toml` does not name `workspace-core` or
  `workspace-daemon`, so `portable-pty` and the rest of the daemon are not
  compiled for phones. A test keeps it so.
- `daemon_info` returns `Err("this build has no embedded daemon")`.
  `embeddedDaemon()` in `lib/daemon.ts` treats a rejected invoke as "none", so
  the UI falls through to the saved target or the connect screen.

## An app built before it had its own project

The bundle id was `app.workspace.desktop` and is `app.workspace.mobile` now. iOS
takes that for another app: delete the old one, and pair the new one. While both
are installed, either may open a pairing link.

## Prerequisites

iOS (needs a Mac):

- Xcode from the App Store (the full app, not only the command line tools),
  opened once so it finishes installing components and you accept the licence.
  `xcodebuild -version` must work; if it complains about the command line
  tools, run `sudo xcode-select -s /Applications/Xcode.app`.
- An iOS simulator runtime (Xcode → Settings → Components).
- Homebrew. `tauri ios init` uses it to install `xcodegen` and CocoaPods if
  they are missing, and uses `rustup` to add the iOS Rust targets
  (`aarch64-apple-ios`, `aarch64-apple-ios-sim`, `x86_64-apple-ios`).
- For a real device: an Apple developer team id.

Android:

- Android Studio with the SDK, platform tools and NDK.
- `ANDROID_HOME` and `NDK_HOME` set; `JAVA_HOME` pointing at Android Studio's
  JDK.

## Building for iOS

1. `make setup`
2. `make ios-init`, once per checkout. Creates `apps/mobile/src-tauri/gen/apple`
   and copies our icon into it from `apps/mobile/src-tauri/icons/ios` (the
   generated project has Tauri's; see [The app icon](#the-app-icon)).
3. Have a daemon to connect to. The simulator shares the Mac's network. For
   what is open in the Mac app, switch on
   [Let your phone connect](network.md#let-your-phone-connect-to-the-mac-app)
   there, and pair with its `127.0.0.1` address by "Copy link". Or run
   `make daemon` and enter `127.0.0.1` with the token the daemon shows.
4. `make ios-sim SIM="iPhone 17"` builds a debug app with the UI inside it,
   installs it and opens it. Without `SIM` it uses the simulator that is
   already running. The connect screen appears.

`make ios-dev` does the same with hot reload. It needs port 1420, the one
`make run-local` uses, so the two cannot run together; `ios-sim` has no dev
server and can run beside the desktop app.

For a real iPhone (not tried yet):

- Set the signing team: `export APPLE_DEVELOPMENT_TEAM=<team id>`, or
  `apps/mobile/src-tauri/tauri.ios.conf.json` with
  `{ "bundle": { "iOS": { "developmentTeam": "<team id>" } } }`.
- `make ios-dev ARGS="--host"` (the dev server must listen on the network;
  `vite.config.ts` honours `TAURI_DEV_HOST`), or a release build with
  `npm run tauri -w @workspace/mobile -- ios build`.
- Switch on "Let your phone connect" in the Mac app, or run a daemon on the VPN
  address with a token:
  `WORKSPACE_TOKEN=<secret> cargo run -p workspace-daemon -- --host <vpn-ip>`.

Android is the same shape: `make android-init`, then `make android-dev`.
Release builds block cleartext `http://` by default there; it needs a network
security config, the Android counterpart of the next section.

### Plain `http://` to a VPN address

iOS blocks plain HTTP unless the app's `Info.plist` allows it. Tried one key at
a time in the simulator (iOS 27.3), connecting to a `100.x.y.z` address:

| `NSAppTransportSecurity` | Result |
|---|---|
| nothing | blocked |
| `NSAllowsLocalNetworking` | blocked |
| `NSAllowsArbitraryLoadsInWebContent` | works |

So `Info.ios.plist`, which the Tauri CLI merges into the app's `Info.plist`,
has only the last one. A blocked request looks the same to the UI as a machine
that is off: "Couldn't reach ...".

### The app icon

The icon is the dark drawing from [`design/icon`](../../design/icon/README.md).
iOS wants a square with no transparency and cuts the corners itself, so the
phone's files are not `icon-dark.svg` as it is: the tile is drawn as a plain
`#1b1917` square with no rounded corners.

- `apps/mobile/src-tauri/icons/ios/AppIcon-*.png` are the 18 files of the Xcode
  asset catalog, with the names `tauri icon` gives them. `AppIcon-512@2x.png`
  is the 1024 px source. None has an alpha channel
  (`sips -g hasAlpha apps/mobile/src-tauri/icons/ios/*.png`).
- `tauri ios init` does not read them; it writes Tauri's logo.
  `scripts/ios.sh init` copies ours over it. After changing the icon, run
  `make ios-init` again or copy the files into
  `gen/apple/Assets.xcassets/AppIcon.appiconset` yourself.
- `icons/icon.png` (512 px) is the one `tauri.conf.json` lists. It is the same
  square drawing but keeps an alpha channel, all opaque, because Tauri's build
  refuses a PNG that is not RGBA.

To make them again: take `design/icon/icon-dark.svg`, remove `rx="22.5"` from
the first `rect`, render it at 1024 px (headless Chrome's `--screenshot` gives
a PNG with no alpha), and scale that to each size with
`sips -z <px> <px> AppIcon-512@2x.png --out <name>`. Do not use the files
`tauri icon` writes to `icons/ios` as they are: they have an alpha channel.

### Why the Xcode project is not committed

`src-tauri/gen/` stays in `.gitignore`. Tauri's documentation does not say
which to choose: its project template ignores only `gen/schemas`, and the
generated `gen/apple` has a `.gitignore` of its own for build output, so
committing it is supported. We do not, because nothing in it is written by
hand:

- Everything we set has a place outside it that `ios-init` and each build read:
  `Info.ios.plist`, `tauri.conf.json` / `tauri.ios.conf.json` (name, version,
  signing team, entitlements, frameworks), `src-tauri/icons/ios` and the icon
  step in `scripts/ios.sh`. If the project itself has to change, `bundle.iOS.template`
  takes a `project.yml` of our own.
- Builds write to it (the version in its `Info.plist`), so a committed copy
  shows up as changed.
- A committed copy goes stale silently when the Tauri CLI is updated.

Commit it the day something has to be edited in Xcode that none of those can
express, such as an app extension.

## What is and is not verified

Two suites of tests use the app, described in
[`apps/mobile/e2e/README.md`](../../apps/mobile/e2e/README.md):

- `make test-phone`: the built UI in WebKit with an iPhone's screen and touch,
  against a real `workspaced`. Connecting and pairing, the agent chat, the
  terminal, the drawer, the start screen, the bell and every page of Settings;
  and on all of them, upright and on its side, on a small and a large phone,
  light and dark: nothing wider than the screen, no control under 44px, no
  field under 16px, a name for each control, and text that stands out.
- `make test-sim`: the built app in an iPhone simulator. Connecting over plain
  HTTP, the token in the Keychain and in none of the app's files, the on-screen
  keyboard, a pairing link, coming back from the background, typing, deleting
  and pasting in the terminal, a link that opens in Safari, and turning the
  phone.

The shell's Rust tests are compiled for the Mac: `make test-mobile`.

Not verified:

- The camera: the scanner has run only against a fake one.
- Dictation, VoiceOver, and a keyboard for Japanese or Chinese.
- A real iPhone or iPad, a signed or release build, and `make ios-dev`.
- Any Android build.

## Known gaps before this is a real mobile app

- **Notifications when the app is closed.** The app hears about finished agents
  over a WebSocket, which only exists while it is in the foreground. Telling a
  locked phone needs a push service (APNs / FCM) and something server-side to
  send through it, most naturally the relay.
- **Plain `http://` to a mesh IP on iOS.** Allowed for the whole web view (see
  [above](#plain-http-to-a-vpn-address)). The cleaner fix is HTTPS on the daemon's VPN name (for
  example `tailscale serve`, which gives `https://<machine>.<tailnet>.ts.net`
  with a real certificate); the connect screen already accepts `https://`
  addresses.
- **Background WebSockets.** iOS suspends the app, and its sockets, shortly
  after it leaves the screen, sometimes without closing them. On return, an
  event stream that was silent for more than 10 seconds by the clock is dialled
  again as soon as the daemon answers, and every other WebSocket with it
  (`isStreamQuiet` in `lib/events.ts`, touch devices only). Events in between are
  lost; features that keep state from events must refetch on reconnect, and a
  terminal needs to replay its scrollback.
- **Token storage on Android.** On an iPhone the token is in the Keychain
  ([ADR-013](../adr/013-the-phone-keeps-tokens-in-the-keychain.md)). An Android
  build would keep it in `localStorage`, as the desktop does, until
  `secrets_cmd` has a Keystore side.
- **No content security policy** in the iPhone app (`csp: null`). Code that got
  into the page could read the tokens through `secrets_cmd`. One is worth
  adding, and has to be tried in the simulator.
- **Editor, browser and drawings by touch.** A phone does not offer them; an
  iPad does, and they have had no pass for touch there.
- **Launch screen and store metadata**, and an Android icon.
- **CI** runs `make test-phone` after a merge and before a release. It builds no
  iOS app: run `make test-sim`.
