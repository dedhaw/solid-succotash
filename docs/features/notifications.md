# Notifications

Tells the user when an agent or another process finishes: as a system
notification, as a toast inside the app, and in a history list, on every
device connected to the daemon.

Slot name: `notify` in the daemon and core, `notifications` in the UI.

## What raises a notification

| Source | When | Level |
|---|---|---|
| `agents` | `agents` / `finished`. Names the provider ("Claude Code", from `provider_name`) and the worktree folder; the body has the full worktree path. | `success` for exit code 0, `error` for any other code (body starts with `Exit code N`), `error` for one that crashed or was killed from outside ("… ended unexpectedly"), `info` when there is no exit code (stopped). A stopped agent is the user's own doing, so it is only added to the history: no toast, no system notification, no sound. |
| `terminal` | `terminal` / `exited` for a terminal that is not an agent session. Off by default; can be "only when it fails" or "always". A terminal that was killed (no exit code) never notifies. | `success` for 0, `error` otherwise. |
| `external` | Someone called `POST /api/notify`. | Whatever the caller chose. |
| `test` | The "Send test notification" button, `POST /api/notify/test`. | `info` |

One more notification is raised by the app, not the daemon: **an agent started
waiting for a person** (a chat session got a permission request, or an agent
in a terminal says it waits). It is a
system notification only, "<Harness> needs you" with the task and what is
asked; it is not in the history and has no toast, because the bell in the top
bar already lists it. It is skipped while the window is in front and showing
that agent's workspace, for what was already waiting when the window opened,
and when the "agents" setting is off; the "sound" setting applies. Code:
`apps/desktop/src/features/attention/sync.ts`.

Agents that end because the daemon stops raise nothing: they come back.

What an agent in a terminal says comes from whatever prints there. So it is
announced only once it has waited for a second, and at most once in 30 seconds
for each agent; if it waits for something else by then, that is announced when
the time is over. The bell is not held back. Its words are shown after "Says:"
or "Asks", not as the app's own.

An agent's terminal does not notify a second time. The daemon learns which
terminals belong to agents from `agents` / `started` (`terminal_id`). Because
a process can end before that event is published, a terminal's exit is held
for 400 ms before it is decided.

## Reporting work from a script or a cloud agent

```sh
curl -X POST "$WORKSPACE_URL/api/notify" \
  -H "Authorization: Bearer $WORKSPACE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "Deploy finished", "body": "staging is live", "level": "success"}'
```

- `title`: required, 1 to 200 characters.
- `body`: optional, up to 2000 characters.
- `level`: optional, `info` (default), `success` or `error`.

Control characters are removed; line breaks are kept only in the body. Text
over the limits is rejected with `400`, and a request over 32 KB with `413`.
The response is `201` with the stored notification.

## HTTP API

Everything is under `/api/notify` and needs the daemon token like the rest of
`/api`. Errors use the usual `{ code, message }` body.

| Method and path | Does | Returns |
|---|---|---|
| `GET /api/notify` | History, newest first. | `{ notifications: Notification[], unread }` |
| `POST /api/notify` | Raises a notification (see above). | `201`, `Notification` |
| `DELETE /api/notify` | Clears the history. | `204` |
| `POST /api/notify/read` | Marks everything read. | `{ marked }` |
| `POST /api/notify/{id}/read` | Marks one read. `404` if unknown. | `Notification` |
| `GET /api/notify/settings` | Current settings. | `Settings` |
| `PATCH /api/notify/settings` | Changes only the fields sent. | `Settings` |
| `POST /api/notify/test` | Sends a sample notification. | `Notification` |

```ts
type Notification = {
  id: string; title: string; body: string;
  level: "info" | "success" | "error";
  source: string;   // "agents" | "terminal" | "external" | "test"
  provider?: string; // the agent's provider id, when source is "agents"
  ts_ms: number;    // milliseconds since the Unix epoch
  read: boolean;
};
type Settings = {
  agents: boolean;                         // default true
  terminals: "off" | "failures" | "all";   // default "off"
  sound: boolean;                          // default true
};
```

Wire types: `crates/protocol/src/notify.rs`, mirrored in
`apps/desktop/src/features/notifications/types.ts`.

## Events

| topic | kind | payload |
|---|---|---|
| `notify` | `notification` | `{ id, title, body, level, source }` (the contract in `docs/architecture.md`) |
| `notify` | `settings` | `Settings`, published when a setting changes. **Added by this feature.** |
| `notify` | `history` | `{ unread }`, published when the history changes without a new announcement: one or all marked read, cleared, or an entry recorded quietly (a stopped agent). Not published when nothing changed. **Added by this feature.** |

`notification` means "announce this" (and the history grew by one);
`history` means "reload if you show the list or an unread count". A feature
that shows a badge listens for both. To raise a notification from Rust, call
`core.notify.create(NewNotification { .. })`.

## Storage

`data_dir/notify/settings.json` and `data_dir/notify/history.json`. The history
keeps the newest 300 notifications. Unreadable files are ignored and replaced
on the next save. Settings belong to the daemon, so they are the same on every
device; permission to show system notifications belongs to each device.

## In the app

- `Background` (mounted once in the main window) listens to the `notify` topic.
  For each notification it shows a toast (6 s, 12 s for failures, or until
  dismissed; at most four at once) and a system notification: through
  `@tauri-apps/plugin-notification` inside the app, through the web
  `Notification` API in a browser tab. A `history` event is never announced.
- Inside the app, permission is requested the first time it is needed, once.
  A browser only allows asking after a click, so there it is asked from the
  settings panel. If permission is refused the toast still appears.
- An event more than 10 s old is not announced (it still appears in the
  history). This compares the daemon's clock with the device's, so a device
  whose clock is far off a remote daemon's would miss system notifications.
- Settings > Notifications has the toggles, the permission state with an
  "Allow notifications" button, "Send test notification", and the history
  with "Mark all read" and "Clear". The list and unread count follow
  `notification` and `history` events, so marking read or clearing on one
  device shows on the others.
- When the event stream (re)opens (`connection` / `open`), the panel reloads
  settings and history and `Background` reloads the sound setting, because
  events sent while it was down are not replayed. Reloading announces nothing.
- Under `tauri dev` on macOS the app is not a bundle: the plugin always
  reports permission as granted and banners post as the terminal that started
  it. The panel says so there instead of "Allowed on this device."

## Limits worth knowing

- "Needs you" is decided by the one window per device that raises system
  notifications. If another window of the same device is in front showing
  that workspace, it is announced anyway.

- A notification is delivered to devices that are connected when it happens.
  A phone that is asleep or offline sees it in the history later; there is no
  push delivery yet.
- Pop-out and widget windows do not show toasts; only the main window does.
- `POST /api/notify` is not rate-limited. Anyone holding the token can fill the
  history (which is bounded) and interrupt the user.
