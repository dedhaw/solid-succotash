# Mobile

On a phone or tablet, Workspace runs no daemon of its own. It is a remote
control for a daemon on your Mac or server, reached over your mesh VPN
(Tailscale, ZeroTier, NetBird, ...). The mobile app is the same React UI and the
same Tauri project as the desktop app (`apps/desktop`), built for Tauri 2's
mobile targets.

Status: groundwork. The UI works at phone sizes and can connect to a remote
daemon; **no iOS or Android build has been produced yet** (see
[What is verified](#what-is-and-is-not-verified)).

## What is in this slot

| Piece | Where |
|---|---|
| One-column layout, drawer, bottom tabs, safe areas, touch targets | `apps/desktop/src/app/mobile.css` |
| Drawer state and its top-bar button | `apps/desktop/src/features/mobile/drawer.tsx` (rendered by `App.tsx`) |
| First-run / "can't reach your machine" connect screen | `features/mobile/ConnectScreen.tsx` (the feature's `Background`) |
| Settings → Connection | `features/mobile/ConnectionPanel.tsx` |
| The pre-save checks | `features/mobile/connect.ts` |
| Address parsing, shared with the Machines panel | `features/network/address.ts` |
| Desktop-only embedded daemon | `apps/desktop/src-tauri/src/lib.rs`, `src-tauri/Cargo.toml` |
| `make ios-init`, `ios-dev`, `android-init`, `android-dev` (same in `just`) | `Makefile`, `justfile` |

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
- The main tabs (Terminal, Editor, Browser) are a bar at the bottom. The
  pop-out button is hidden.
- Settings covers everything below the top bar, which says "Settings", with its
  sections in a scrolling row.
- Buttons, selects and text inputs are at least 44px tall; inputs use 16px text
  so iOS does not zoom the page on focus.
- Safe-area insets (notch, home indicator) are padded on every edge.

On any touch device, at any width (`(hover: none) and (pointer: coarse)`, e.g.
an iPad), the top bar drops the 84px it reserves for macOS window buttons.

For other features: the shell element carries `data-drawer="open" | "closed"`
on narrow screens and no such attribute on desktop; the sidebar is `#sidebar`.
Style your own panel for small screens with the same media query in your own
CSS. Do not import from `features/mobile`.

## Connecting

`lib/daemon.ts` already knows how to talk to a chosen remote daemon. This slot
adds the screens around it.

**Connect screen.** A full-screen dialog, shown when the app has no embedded
daemon (a phone, or a browser tab) and the current target is offline, or a
connection attempt has been pending for more than 1.5 seconds. (A request to a
mesh address with the VPN off does not fail quickly; it hangs.) It has an
address field, a token field, and a reminder to turn on the VPN. If a machine
was saved before, the dialog names it and offers "Keep waiting", which hides
the dialog until the next time the connection drops; the shell keeps retrying
every 5 seconds either way and the dialog goes away when the daemon answers.

It also appears when the daemon answers but refuses the token this app has, or
the lack of one: "This daemon needs its token", with the address filled in.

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
2. `GET <url>/health` answers within 6 seconds with `name: "workspaced"`.
   Otherwise: "couldn't reach" (with the VPN hint, unless the address is this
   device), or "something answered but it isn't a Workspace daemon".
3. `GET <url>/api/terminal` with `Authorization: Bearer <token>` is not 401 or
   403. `/health` needs no token, so this is the step that catches a wrong
   one. Any other status counts as accepted: the daemon requires the token for
   every path under `/api`, including ones that do not exist.

**Connection panel** (Settings → Connection). Shows the daemon URL, its kind,
the status, and whether a token is set (never the token itself). The kind
comes from the address, not from how it was picked: "Built into this app",
"This machine (local daemon)" for any loopback address, "Another machine"
otherwise, with "none chosen" added for the unchosen default. The "turn on
your VPN" hint shows only for a daemon on another machine. "Change" opens
the same form. "Disconnect" forgets the saved machine: on desktop the app
returns to its embedded daemon, on mobile the connect screen comes back.

Saved machines and peer discovery belong to the `network` feature ("Machines"),
not to this one.

## No embedded daemon on mobile

- `src-tauri/src/lib.rs` starts the embedded daemon only under `#[cfg(desktop)]`.
- `daemon_info` returns `Err("this build has no embedded daemon")` when nothing
  was started. `embeddedDaemon()` in `lib/daemon.ts` treats a rejected invoke as
  "none", so the UI falls through to the saved target or the connect screen.
- `workspace-core` and `workspace-daemon` are dependencies only for
  `cfg(not(any(target_os = "ios", target_os = "android")))`, so `portable-pty`
  and the rest of the daemon are not compiled for phones. `Cargo.lock` is
  unchanged.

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

## The first iOS build, step by step

None of this has been run yet. The steps follow the Tauri CLI in this repo
(`@tauri-apps/cli` 2.13.1).

1. `make setup`
2. `make ios-init`. Creates `apps/desktop/src-tauri/gen/apple`. That directory
   is git-ignored, so this is once per checkout, and hand edits inside it do
   not survive; put iOS settings in the two files below instead.
3. Allow plain `http://` to a VPN address. Create
   `apps/desktop/src-tauri/Info.ios.plist` (the CLI merges it into the app's
   `Info.plist`):

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>NSAppTransportSecurity</key>
     <dict>
       <key>NSAllowsLocalNetworking</key>
       <true/>
       <key>NSAllowsArbitraryLoadsInWebContent</key>
       <true/>
     </dict>
   </dict>
   </plist>
   ```

   Which of the two keys a `100.x.y.z` address actually needs is not known
   until it is tried on a device; start with both, then remove one at a time.
4. For a real device, set the signing team: either
   `export APPLE_DEVELOPMENT_TEAM=<team id>`, or create
   `apps/desktop/src-tauri/tauri.ios.conf.json` with
   `{ "bundle": { "iOS": { "developmentTeam": "<team id>" } } }`.
5. Start a daemon to connect to. For the simulator, which shares the Mac's
   network: `make daemon`, then in the app enter `127.0.0.1` and the token
   the daemon shows.
6. `make ios-dev` and pick a simulator. The connect screen should appear.
7. On a real phone: `make ios-dev ARGS="--host"` (the dev server must listen
   on the network; `vite.config.ts` already honours `TAURI_DEV_HOST`). Run the
   daemon on the VPN address with a token:
   `WORKSPACE_TOKEN=<secret> cargo run -p workspace-daemon -- --host <vpn-ip>`.
8. A release build: `npm run tauri -- ios build`.

Android is the same shape: `make android-init`, then `make android-dev`.

### What will probably need fixing on that first build

- `src-tauri/capabilities/default.json` grants window permissions
  (`core:window:allow-set-always-on-top`, `core:webview:allow-create-webview-window`, ...).
  If the mobile build rejects them, split them into a capability with
  `"platforms": ["macOS", "windows", "linux"]`.
- The native `browser` and `windows` slots (`src-tauri/src/features/`) use
  desktop-only Tauri APIs (child webviews, extra windows) once implemented.
  They will need `#[cfg(desktop)]` bodies with a mobile fallback that returns
  an error.
- Android blocks cleartext `http://` in release builds by default; it needs a
  network security config, the Android counterpart of step 3.

## What is and is not verified

Verified on a Mac:

- UI tests (`npm test`): drawer behaviour at a narrow viewport, the connect
  screen (success, unreachable, wrong token, missing token, not a daemon,
  timeout), the Connection panel, and the mobile contract that a rejected
  `daemon_info` leads to the connect screen. The existing `App.test.tsx` passes
  unchanged.
- The built UI in headless Chrome against a real `workspaced` with a token, at
  390x844 (touch emulation), 844x390, 1280x820 and 720x480: first-run screen,
  wrong token and unreachable errors, successful connect, drawer open and
  close, bottom tabs, full-screen settings, 44px targets, no horizontal
  overflow; and at desktop sizes the same geometry as before (260px sidebar,
  38px top bar, 84px left padding, no drawer attribute).
- Desktop Rust build: `npm run build && cargo clippy -p workspace-desktop --all-targets -- -D warnings`.
- The `make` / `just` mobile targets print their help when Xcode, the Android
  SDK, or the generated project is missing.

Not verified:

- Any iOS or Android build, simulator or device. No mobile Rust target is
  installed on the machine this was built on, so `cargo check --target
  aarch64-apple-ios` was not possible. The `#[cfg(desktop)]` split was only
  exercised by temporarily disabling the desktop branch on the host.
- Safe-area insets, the on-screen keyboard, and scrolling feel in a real
  WKWebView or Android WebView.
- The App Transport Security settings above.
- `make ios-init` / `ios-dev` beyond their checks.

## Known gaps before this is a real mobile app

- **Notifications when the app is closed.** The app hears about finished agents
  over a WebSocket, which only exists while it is in the foreground. Telling a
  locked phone needs a push service (APNs / FCM) and something server-side to
  send through it, most naturally the relay.
- **Plain `http://` to a mesh IP on iOS.** Needs the App Transport Security
  exception in step 3. The cleaner fix is HTTPS on the daemon's VPN name (for
  example `tailscale serve`, which gives `https://<machine>.<tailnet>.ts.net`
  with a real certificate); the connect screen already accepts `https://`
  addresses.
- **Background WebSockets.** iOS suspends the app, and its sockets, shortly
  after it leaves the screen. On return the event stream reconnects, but events
  in between are lost; features that keep state from events must refetch on
  reconnect, and a terminal needs to replay its scrollback.
- **Token storage.** The daemon token is kept in `localStorage`, like on
  desktop. On a phone it belongs in the Keychain / Keystore.
- **Entering the token.** Typing a long secret on a phone is unpleasant; a QR
  code shown by the desktop app would fix that.
- **Features not designed for touch yet.** Terminal (no Ctrl / Esc / arrow
  keys on the on-screen keyboard), editor, and the browser panel (a native
  child webview on desktop) each need their own small-screen pass.
- **App icons, launch screen and store metadata** for iOS and Android.
- **CI** does not build mobile targets.
