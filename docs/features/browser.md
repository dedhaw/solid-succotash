# Browser

A Browser tab in the main area for looking at what agents build: local dev
servers mostly, sometimes docs or any other site. It has its own tabs, an
address bar, back, forward and reload.

There is no daemon or core part. The feature is UI
(`apps/desktop/src/features/browser/`) plus one native command
(`apps/desktop/src-tauri/src/features/browser.rs`).

## Opening a page from another feature

Dispatch a window event and switch to the tab. Do not import this feature.

```ts
window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url } }));
useShell.getState().setActiveMain("browser");
```

The URL opens in a new browser tab. It goes through the same checks as the
address bar; a refused URL opens an empty tab with the reason shown.

## Addresses

| Typed | Loaded |
|---|---|
| `localhost:3000`, `127.0.0.1:8080`, `[::1]:3000`, `my-mac:8080`, `devbox.local` | `http://…` |
| `example.com`, `docs.rs/tauri` | `https://…` |
| `http://…`, `https://…` | as typed |

Refused, with a plain message: any other scheme (`file:`, `javascript:`,
`data:`, `tauri:`, `about:`, `blob:`, `ws:` …), text with spaces, addresses
with a user name or password, and the app's own origin (`tauri.localhost`,
`ipc.localhost`, `asset.localhost`, and in a dev build the dev server
`localhost:1420` under any loopback name). There is no search fallback.

The rules live in `normalize_url` (Rust, authoritative in the app) and
`normalizeUrl` in `url.ts` (instant feedback, and the only check in the iframe
fallback). The two have matching tests.

## Two ways of showing a page

**In the desktop app** each browser tab is a native child webview
(`Window::add_child`, Tauri's `unstable` feature) inside the window that holds
the panel. A native webview is not part of the DOM: it floats above it. So the
panel:

- sends the rectangle of its empty `.browser-view` element as the webview's
  bounds, and again whenever a `ResizeObserver` or a window `resize` says it
  moved;
- hides the webview whenever the panel is not on screen: another main tab is
  active (an ancestor has `hidden`), settings are open
  (`useShell().settings !== null`), or the active browser tab has no page;
- closes every `browser-*` webview in its window when it mounts and unmounts,
  so reloading the UI leaves no orphan floating over the app.

**Anywhere else** (`make dev-web`, mobile, or if the native side answers "not
available on this platform") each tab is an
`<iframe sandbox="allow-scripts allow-same-origin allow-forms allow-popups">`,
with a note that some sites refuse to be framed. Back and forward then only
cover addresses entered in the address bar, because a cross-origin frame does
not report where it went.

## Native command

`invoke("browser_cmd", { action, args })`. `id` is the tab id chosen by the UI
(1-64 of `A-Z a-z 0-9 - _`); the webview's label is `browser-<id>`, so an id
can never address one of the app's own webviews. `bounds` is
`{ x, y, width, height }` in logical (CSS) pixels relative to the window, i.e.
what `getBoundingClientRect()` returns. Unknown actions, missing fields and
extra fields are errors.

| action | args | returns |
|---|---|---|
| `open` | `{ id, url, bounds, window?, visible? }` | `{ id, url }` (normalised). `window` defaults to `"main"`. If the tab exists it is navigated and moved instead. |
| `navigate` | `{ id, url }` | `{ id, url }` |
| `back`, `forward` | `{ id }` | `null`. Runs `history.back()` / `history.forward()` in the page; the webview API has no history calls. |
| `reload` | `{ id }` | `null` |
| `set_bounds` | `{ id, bounds }` | `null` |
| `show` | `{ id, bounds? }` | `null` |
| `hide` | `{ id }` | `null` |
| `close` | `{ id }` | `null`, also when the tab is already gone |
| `close_all` | `{ window? }` | `{ closed }` |
| `state` | `{ id }` | `{ id, url }`, the page's current URL |
| `normalize` | `{ url }` | `{ url }`, touches no webview |

Errors are strings starting with `browser: ` for programming mistakes, or a
sentence meant for the user when an address is refused.

### Tauri events (native webview → the window that opened it)

These are Tauri events (`listen` from `@tauri-apps/api/event`), not daemon
events, so they are not in the event contract table.

| event | payload | when |
|---|---|---|
| `browser:page` | `{ id, url, loading }` | a page starts (`loading: true`) or finishes loading |
| `browser:title` | `{ id, title }` | the document title changes |
| `browser:new-tab` | `{ id, url }` | the page asked for a new window (`target="_blank"`, `window.open`). No native window is ever created; the UI opens a tab. |

## Security

Pages shown here are untrusted, including local dev servers running code an
agent just wrote. They must not be able to call the app.

1. **Tauri gives remote origins no commands.** For every IPC call Tauri
   decides whether the caller is local (`Webview::is_local_url`: the
   `tauri://` origin, the dev URL, or a registered custom protocol) or remote.
   A remote caller is always checked against the ACL, including for the app's
   own commands (`Webview::on_message`: `plugin_command.is_some() ||
   has_app_acl_manifest || !is_local`), and `RuntimeAuthority::resolve_access`
   only returns a command whose capability *context* matches the origin. A
   capability without a `remote` block has a local context. Our only
   capability, `capabilities/default.json`, has `"windows": ["*"]` and no
   `remote`, so although its window pattern does match a child webview in
   `main`, it grants that webview nothing while it shows an `http(s)` page:
   not `daemon_info` (which holds the daemon token), not `browser_cmd`, not
   any `core:` or plugin command. (Checked in tauri 2.13.1 source,
   `src/webview/mod.rs` and `src/ipc/authority.rs`.)

   **Never add a `remote` block to a capability that matches `browser-*`
   webviews or `"*"`.** That is the one change that would hand pages the app.

2. **A page cannot become local.** Because the capability matches by window,
   a browser webview that managed to load the app's own origin would count as
   local and get everything. So the address bar refuses that origin, and
   `on_navigation` (`navigation_allowed`) cancels any navigation, redirect or
   frame load to it or to any scheme other than `http`, `https`,
   `about:blank`, `about:srcdoc`, `blob:` and `data:`.

3. **No new native windows.** `on_new_window` always answers `Deny`.

Known and accepted: Tauri injects its IPC bootstrap script into every webview,
so `window.__TAURI_INTERNALS__` exists inside these pages. It is inert there:
every call is rejected by the ACL as above. Tauri exempts one internal command
from the ACL (`plugin:__TAURI_CHANNEL__|fetch`), which only returns data
already queued for the calling webview's own channels; a remote page has none.

Browser webviews share the app's WebKit data store, so sign-ins persist
between tabs and launches. Storage is still partitioned by origin: a page
cannot read the app's `localStorage`.

## Limits

- Anything the app draws over the browser area while a page is showing (a
  dropdown, a toast, a modal other than settings) is covered by the native
  webview. A feature that needs to overlay the main area should say so; the
  fix is to hide the webview while the overlay is open.
- A page that fails to load (server not running) shows WebKit's blank page;
  the webview API reports no load errors. The loading line gives up after 20
  seconds.
- Back and Forward are always enabled in the app, since the webview does not
  report whether there is history.
- No downloads, no find-in-page, no devtools button (in a debug build,
  right-click → Inspect Element works).
- Browser tabs are not remembered across restarts.
