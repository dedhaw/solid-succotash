# Updates: the version pill and the Updates page

What the app shows of its own version, and how a newer one is installed from
inside it. The native side (the updater, the installer, signing) is in
[updates.md](updates.md).

## UI

Slot: `packages/ui/src/features/updates/`. Bridge: `packages/ui/src/lib/updates.ts`.

### Where it exists

Only the Mac app has the native command (`updates_cmd`). The UI asks it for
the version once (`appVersion()`); no answer means no updates here.

| Where the UI runs | Version pill | Settings > Updates | "Check for updates" command |
|---|---|---|---|
| Mac app | yes | yes | yes |
| Browser tab (`make dev-web`) | no | no | no |
| iPhone app | no | no | no |

In a browser tab the command is never called. On the phone it is called once,
fails, and that is the end of it: nothing is shown and nothing is logged.

### The label

`versionLabel(semver)`: `v<major>.<minor>`, with `p-a` while the major version
is 0 (the pre-alpha). `0.0.0` and `0.0.3` are `v0.0p-a`; `1.2.0` is `v1.2`.
`versionName(semver)` is the whole thing in words: "Workspace 0.0.3 (pre-alpha)".

### The pill

`VersionPill.tsx`, drawn by `app/shell/Sidebar.tsx` between the Account and
Settings buttons. The sidebar is one box that is either the small pill or the
tray, and those two buttons travel between the two by transform. The version
pill does not travel: it is centred in the tray's footer (`left: --side-w / 2`,
at most `--side-w - 128px` wide, so it cannot reach either button) and is
shown only while the tray is open. Closed, it is `opacity: 0`,
`visibility: hidden`, `inert` and `aria-hidden`; it fades out as the tray
shrinks and fades in once the tray has grown most of the way. On a narrow
screen the sidebar is a drawer that is always the full tray, so the pill is
always in it, 24px tall with a larger area to tap.

- No update known: quiet (`--bg-hover`, `--text-faint`). Label and tooltip
  "Workspace 0.0.3 (pre-alpha)".
- A newer version is out: `data-update="available"`, the label in `--accent`
  with a `--pop` dot before it. The label stays `v0.0p-a`; tooltip
  "Update available: 0.0.4".

Either way a click opens Settings on the Updates page.

### Checking

`Background.tsx` (mounted once per workspace window): the version is read at
start; if there is one, a check runs 5 seconds later (`FIRST_CHECK_MS`) and
every 6 hours after that (`CHECK_EVERY_MS`). A check only asks; it downloads
nothing. Each window checks for itself.

A check that fails by itself says nothing: the reason is kept
(`checkError`) and the Updates page shows it. The "Check for updates" button
and the palette command of that name (`updates.check`, which opens the page
first) show the reason at once, on that page. A failed check keeps the last
good answer, so an update found earlier can still be installed.

### Settings > Updates

`Panel.tsx`, section id `updates` (`openSettings("updates")`), last in the list.

- **This version**: "Workspace 0.0.3", the label, and "Pre-alpha" while it is one.
- **Check for updates**: "Not checked yet." / "Checking for updates…" /
  "Workspace is up to date as of 3:42 PM." / "Version 0.0.4 is available." /
  "Could not check for updates: <reason>".
- **Version 0.0.4** (only when one is available): its date, its release notes
  in a `<pre>` as plain text (never as HTML or Markdown), a warning, and
  **Install and restart**.

The warning: "Installing restarts Workspace. Running agents and terminals are
stopped, and come back after the restart. Nothing is downloaded until you
press the button." The daemon is embedded in the app, so it stops with it.

While installing, both buttons are off and a progress bar shows: "Installing…"
until the first `updates://progress` event, then a percentage when the size is
known and megabytes when it is not. The app then restarts; the UI waits for
that and does nothing else. If the install fails, "The update was not
installed: <reason>" shows and both buttons work again.

Nothing is ever installed, or downloaded, without that click.

### State

`store.ts`, `useUpdates` (zustand, per window, not persisted):

| Field | Meaning |
|---|---|
| `version` | Semver of the running app; null where there are no updates |
| `busy` | `"checking"`, `"installing"` or null. One thing at a time |
| `available` | `{ version, notes, date }` the last check found, or null |
| `checkedAt` | When the last check that worked finished |
| `checkError` / `installError` | Why the last one failed |
| `progress` | `{ downloaded, total }` in bytes, while installing |

Actions: `init()` (reads the version, once), `check()`, `install()`. None of
them rejects.

### A section that is not always there

`FeatureDef.available` (`{ get, subscribe }`) is new with this feature: a
Settings section that has it is listed only where `get()` is true. Settings
and the shell's "Open … settings" commands read sections through
`useFeaturesIn("settings")`. A request to open a section that is not there
shows the first one.
