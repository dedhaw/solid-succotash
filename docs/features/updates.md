# Updates and releases

How the Mac app learns of a newer version and installs it, and how a version
is built and published. What the app shows (the version pill, Settings >
Updates) is in [updates-ui.md](updates-ui.md). The rules are
[ADR-024](../adr/024-updates-come-signed-from-github-releases.md).

Native only: no daemon or core slot. Mac on Apple Silicon only, for now.

## How an update happens

1. The app asks
   `https://github.com/dedhaw/solid-succotash/releases/latest/download/latest.json`.
   GitHub answers with the `latest.json` of the newest release. The UI asks a
   few seconds after launch and every 6 hours.
2. If the version in it is higher than the running one, the UI offers it.
   Nothing has been downloaded yet.
3. On **Install and restart** the app downloads the archive `latest.json`
   names, and checks its signature against the public key built into the app.
   The signature must also be for the version that was announced. An archive
   that fails either check is thrown away and the app stays as it is.
4. The app on disk is swapped for the new one, the embedded daemon is shut
   down the way Quit does it (chats and terminals are remembered and come
   back), and the app starts again.

The only thing sent to GitHub is the request itself: the address above, and
then the archive's. No identifier, no version, no settings.

## The command

`apps/desktop/src-tauri/src/features/updates.rs`, `invoke("updates_cmd", { action, args })`:

| action | args | returns |
|---|---|---|
| `version` | `{}` | `{ "version": "0.0.0" }` |
| `check` | `{}` | `{ "current": "0.0.0", "available": null }`, or `available: { "version": "0.0.1", "notes": string \| null, "date": string \| null }` |
| `install` | `{}` | `null`; then the app restarts |

- Errors reject with a plain string, `updates: <reason>`.
- `install` installs what the last `check` found, and rejects with
  `updates: no update was found` if that was nothing.
- While it downloads, every window gets the event `updates://progress` with
  `{ "downloaded": bytes, "total": bytes | null }`, about every 256 KB.
- Versions are plain semver without a `v`. `date` is RFC 3339. `notes` is
  plain text with control characters removed, cut at 4000 characters. A
  release whose version is not semver is refused.
- The log gets the versions and the outcome, never the notes.

The updater plugin (`tauri-plugin-updater`) is used from Rust only. The UI has
no updater permission in `capabilities/default.json` and there is no
JavaScript package for it ([ADR-008](../adr/008-native-access-through-narrow-commands.md)).

### Where it refuses

| Where | `check` and `install` say |
|---|---|
| A development build (`make run-local`): the program is not inside a `.app` | `updates: this build cannot update itself` |
| The app is run from the disk image, or macOS runs it from a read-only copy because it was never moved after the download ("translocation") | `updates: move Workspace into the Applications folder and open it from there, then try again` |
| `latest.json` names an archive that is not `https://` | `updates: the release names a download that is not HTTPS` |

`version` works everywhere.

If the app is in a folder the user cannot write to, macOS asks for an
administrator's password during the install. `/Applications` on a Mac with one
administrator does not ask.

## The version

One number, `X.Y.Z`. The first release is `0.0.0`; while the first number is 0
the app calls itself a pre-alpha and the UI shows `v0.0p-a`.

It is written once: `version` under `[workspace.package]` in `Cargo.toml`. The
app takes it from there (`tauri.conf.json` has no `version`). `Cargo.lock`,
the `package.json` of `apps/desktop` and `packages/ui`, and `package-lock.json`
hold copies. `make version-check` (part of `make check`, and of CI on every
pull request) fails when a copy differs, or when `tauri.conf.json` gets a
version of its own. `make release-bump VERSION=0.0.1` writes all of them.

The iPhone app has its own version in `apps/mobile`.

## Making a release

You need: an Apple Silicon Mac, the updater's private key (see "The key"), and
`gh` signed in with write access to the repository.

1. **Bump.** On a branch: `make release-bump VERSION=0.0.1`, commit, open the
   pull request, merge it. A version that was published is never built again.
2. **Build.** On `main`, at that commit, with nothing uncommitted:

       make release

   Optional: `RELEASE_NOTES_FILE=notes.md make release` puts your text in the
   release and in the app's Updates page (plain text; the app shows it as
   written). The result is in `target/release-artifacts/v0.0.1/`:

   | File | For |
   |---|---|
   | `Workspace_0.0.1_aarch64.dmg` | People who install by hand. This is the file to email |
   | `Workspace_0.0.1_aarch64.app.tar.gz` | Installed apps download this to update |
   | `Workspace_0.0.1_aarch64.app.tar.gz.sig` | Its signature |
   | `latest.json` | What installed apps ask for |
   | `notes.md`, `SHA256SUMS` | The notes, and checksums of the files above |

   The script stops if the tree is not clean, the versions disagree, the key
   is missing, the app is not arm64, its code signature does not verify, or
   the update's signature is for another version.
3. **Try it.** Open the `.dmg`, drag the app out, start it. To try the update
   itself before anyone else gets it, see "Testing an update".
4. **Publish.** First `make release-publish DRY_RUN=1`, which checks
   everything and prints the one command it would run. Then:

       make release-publish

   This creates the tag `v0.0.1` at the commit and a GitHub release with the
   four files, marked as the latest. From that moment installed apps are
   offered the version. It ends by fetching the public `latest.json` and
   comparing its version.

   The tag and the release each start the production checks
   (`.github/workflows/production.yml`). They run after the fact: they do not
   hold the release back.

Never mark a release as a pre-release on GitHub: "latest" skips those, and no
app would see it. Never replace the files of a published release: publish the
next version.

To take a bad release back, delete it on GitHub (or mark it a pre-release).
The release before it is "latest" again. Apps that already installed the bad
one stay on it until a higher version is out: the app never goes down a
version.

## Installing the emailed app

For whoever receives `Workspace_X.Y.Z_aarch64.dmg`. It needs a Mac with Apple
Silicon and macOS 11 or later.

The app is not yet signed with an Apple Developer ID, and not notarized. macOS
therefore refuses to open it the first time, and says "Apple could not verify
'Workspace' is free of malware". This is expected.

1. Open the `.dmg` and drag **Workspace** onto **Applications**. Eject the
   disk image.
2. Open Workspace from Applications. macOS refuses. Choose **Done** (not "Move
   to Trash").
3. Open **System Settings > Privacy & Security**, scroll to **Security**. It
   says "Workspace" was blocked. Click **Open Anyway**, confirm, and enter
   your password.

Or, in place of steps 2 and 3, in Terminal:

    xattr -dr com.apple.quarantine /Applications/Workspace.app

That removes the mark macOS puts on downloaded files, and the app opens like
any other. Updates installed from inside the app do not get the mark, so this
is needed once.

Do move the app to Applications before opening it: run from the disk image or
from Downloads it cannot update itself (see "Where it refuses").

After an update macOS asks again for the microphone, if voice input was
allowed: each ad hoc signed build is a different program to it. A Developer
ID ends that.

What was checked, on macOS 27.2, is under "Tested" below.

## The key

Updates are signed with a minisign key pair made by `tauri signer generate`.

- The **public** half is in `apps/desktop/src-tauri/tauri.conf.json`
  (`plugins.updater.pubkey`), and so in every app that was shipped.
- The **private** half is a file on the release machine,
  `~/.tauri/workspace-updater.key` (`RELEASE_KEY` names another place). It has
  no password. It is not in the repository and must never be.

**Back it up now**, somewhere that survives the laptop: a password manager
entry holding the file's content is enough. If it is lost, no update can be
signed for the apps people have. They would stay on their version for good,
and each person would have to install a new `.dmg` by hand, built with a new
key.

If it leaks, whoever has it can sign an archive the apps accept. They would
still have to get it served from the release address, which takes the GitHub
account as well.

To change the key while the old one still exists:

1. `npm run tauri signer generate -- -w ~/.tauri/workspace-updater-2.key`
2. Put the new public key in `tauri.conf.json` and release that version,
   **signed with the old key** (`RELEASE_KEY` unchanged). Installed apps accept
   it, and from then on trust the new key.
3. Sign every later release with the new key. Apps that skipped the version of
   step 2 cannot update any more and need the `.dmg`; keep that version as the
   latest long enough.

## Testing an update

Two environment variables, read by the app at launch. They need a terminal, so
start the program itself, not the icon:

| Variable | Does |
|---|---|
| `WORKSPACE_UPDATE_ENDPOINT` | Asks this address for `latest.json` in place of GitHub's. Only `https://…`, or `http://` on `127.0.0.1` / `localhost`. The signature check stays as it is |
| `WORKSPACE_UPDATE_ON_LAUNCH` | `check`: check once at launch and write the result to the log. `install`: check, and install what is found, without the UI |

Neither weakens anything: the archive must still be signed with the release
key, for the version announced. The second one is the only way an update is
installed without a click, and it takes starting the app by hand with it.

To rehearse a release from a local folder:

    # the installed app is 0.0.0; target/release-artifacts/v0.0.1 is built
    cd target/release-artifacts/v0.0.1
    ../../../scripts/release.sh manifest 0.0.1 Workspace_0.0.1_aarch64.app.tar.gz.sig \
      http://127.0.0.1:8123/Workspace_0.0.1_aarch64.app.tar.gz notes.md > local.json
    python3 -m http.server 8123 --bind 127.0.0.1 &
    WORKSPACE_UPDATE_ENDPOINT=http://127.0.0.1:8123/local.json \
      /Applications/Workspace.app/Contents/MacOS/workspace-desktop

Then use Settings > Updates, or add `WORKSPACE_UPDATE_ON_LAUNCH=install`. The
log is `~/Library/Application Support/app.workspace.desktop/logs/workspace.log`.

A build with another identifier keeps its data apart from the real app's, and
both can be open at once (the one below does share the browser's sign-ins:
[Browser](browser.md), "Staying signed in"):

    echo '{"identifier":"app.workspace.desktop.updatetest"}' > /tmp/id.json
    RELEASE_ALLOW_DIRTY=1 RELEASE_OUT=/tmp/out RELEASE_TAURI_ARGS="--config /tmp/id.json" scripts/release.sh

## Tested

On 2026-12-31, on macOS 27.2 (Apple Silicon), with two real builds made by
`scripts/release.sh` under the identifier `app.workspace.desktop.updatetest`,
0.0.0 and a 0.0.1 that was not committed, served from `python3 -m http.server`
on this computer:

- **0.0.0 updated itself to 0.0.1.** Started with
  `WORKSPACE_UPDATE_ON_LAUNCH=install`: it found 0.0.1, downloaded it,
  replaced its own bundle (`Info.plist` then said 0.0.1, `codesign --verify
  --deep --strict` passed), shut the embedded daemon down, and came back by
  itself. Five seconds later the UI's own check, through `updates_cmd`,
  logged "no update is available" for 0.0.1.
- **A changed archive was refused** ("The signature verification failed"), as
  was **a signature made with another key**, and **the 0.0.1 archive announced
  as 0.0.2**. The bundle stayed 0.0.0 each time.
- **An app under a path with a symbolic link in it** (`/tmp/...`) does not
  update; the log names the reason.
- **The disk image** mounts and holds `Workspace.app` and the link to
  Applications. The program is `arm64`, signed ad hoc with the hardened
  runtime and the microphone entitlement.
- **A copy marked as downloaded** (the quarantine attribute set by hand) is
  rejected by `spctl`, and `xattr -dr com.apple.quarantine` removes the mark.

Not tried: the "Install and restart" button by hand in the built app (the
install above went through the same Rust function, started by the launch
variable), the "Open Anyway" clicks on a second Mac, an update from GitHub
itself (nothing is published yet), and whether chats and terminals come back
after an update's restart.

Fast tests: `cargo test -p workspace-desktop updates` (arguments, what the UI
gets, the endpoint and download rules, where it refuses, the shipped
configuration), `scripts/version.test.sh`, `scripts/release.test.sh`.

## Not done yet

- **Developer ID and notarization.** The app is signed ad hoc. With a
  certificate, set `APPLE_SIGNING_IDENTITY`, and `APPLE_ID`, `APPLE_PASSWORD`
  (an app-specific password) and `APPLE_TEAM_ID`, before `make release`. Tauri
  then signs with it and notarizes; no file here changes. Recipients then skip
  "Open Anyway". This has not been tried.
- **Intel Macs.** Only `darwin-aarch64` is built and listed in `latest.json`.
  An Intel app would be told there is nothing for it.
- **Releases from CI.** They are built on one laptop, because the key and a
  future certificate are there.
- **Delta updates.** Each update downloads the whole app, about 27 MB.
- **A release channel for testers.** There is one channel: the latest release.
- **Windows and Linux.**
- The relaunched app opens behind other windows (`open -g`); click its Dock
  icon.
