# Browser

Browser tabs in the panes, for looking at what agents build: local dev
servers mostly, sometimes docs or any other site. **One pane tab is one
page**: an address row (back, forward, reload, the address) over the page.
Any number can be open, in any panes, side by side.

There is no daemon or core part. The feature is UI
(`packages/ui/src/features/browser/`) plus one native command
(`apps/desktop/src-tauri/src/features/browser.rs`, with the sign-ins in
`browser/logins.rs` beside it).

| File | What |
|---|---|
| `tab.tsx` | The `browser` tab kind: view and label, wired to the workspace store. |
| `BrowserView.tsx`, `browser.css` | One page: the address row, the loading bar, the frame (classes `tl-…`, from the prototype's `tools` module). |
| `Background.tsx` | Per workspace window: the tab commands and `workspace:open-url`. |
| `Browser.tsx` | The pop-out window's panel (`?view=browser`): one page. |
| `pages.ts` | A browser tab's address and name, worked out from the pane tab. |
| `native.ts`, `follow.ts` | The native webviews: commands, events, keeping them in place. |
| `url.ts` | Address rules. |

## Tabs

A browser tab is a pane tab of kind `browser` in the workspace store
(docs/ui-shell.md). The view keeps three of the tab's fields in step with its
page (`updateTab`): `ref` is the page's address, `title` its document title
and `sub` its host (`localhost:3000`); until the page has said its title the
host is the `title` and there is no `sub`. So:

- the saved layout brings every browser tab back on its page, under the
  title it last had (a tab saved when the host led, `title` host and `sub`
  title, is read the new way round);
- the tab strip and the sidebar's Browsers list name the tab after the page
  ("New tab" while empty), and the sidebar shows the host beside it; a name
  the user typed (`tab.name`) wins in both;
- a tab belongs to its workspace's stage: while another workspace is selected
  its view stays mounted with `visible` false, so the native webview is
  hidden and the page stays loaded. A page that closes itself then still
  closes its tab;
- a `ref` that is not a full http(s) URL the browser may load (see Addresses)
  is treated as no page (`browserTabUrl(tab)` in `pages.ts`).

A new browser tab is empty, with the caret in its address row. Back and
forward history is not saved: after a restart a tab has its page only.

## Opening a page from another feature

Dispatch a window event. Do not import this feature.

```ts
window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url } }));
```

The page opens in a browser tab in the focused pane, in front: the tab already
on that URL if there is one, else an empty browser tab, else a new one. (So
calling `useShell.getState().setActiveMain("browser")` as well, before or
after, is harmless and no longer needed.) The URL goes through the same checks
as the address row; a refused one opens nothing and the reason is shown as a
toast. In a pop-out window the page opens in that window's one view, and a
refused URL is explained in its address row.

## Commands

| Id | Keys | When |
|---|---|---|
| `browser.newTab` | | always: a new empty browser tab in the focused pane |
| `browser.show.<tabId>` | | one per browser tab with a page |
| `browser.nextTab`, `browser.previousTab` | `Mod+Shift+]`, `Mod+Shift+[` | a browser tab is focused and there is another |
| `browser.closeTab` | `Mod+W` | a browser tab is focused (closes that pane tab) |
| `browser.reload`, `browser.back`, `browser.forward` | `Mod+R`, `Mod+[`, `Mod+]` | the focused browser tab has a page |
| `browser.focusAddress` | `Mod+L` | a browser tab is focused |

The pop-out window has the last four only (no tabs there).

## Addresses

| Typed | Loaded |
|---|---|
| `localhost:3000`, `127.0.0.1:8080`, `[::1]:3000`, `my-mac:8080`, `devbox.local` | `http://…` |
| `example.com`, `docs.rs/tauri` | `https://…` |
| `http://…`, `https://…` | as typed |

Refused, with a plain message: any other scheme (`file:`, `javascript:`,
`data:`, `tauri:`, `about:`, `blob:`, `ws:` …), text with spaces (from
anywhere but the address row, which searches for it), addresses
with a user name or password, and the app's own origin (`tauri.localhost`,
`ipc.localhost`, `asset.localhost`, and in a dev build the dev server
`localhost:1420` under any loopback name).

**Search.** What is typed in the address row and is not an address is searched
for on Google (`https://www.google.com/search?q=…`): text with spaces in it,
or one word that names no page (`cats`, `c++`). One word is an address when
it has a scheme, a dot, a port or a slash, or is `localhost`, so `my-mac/`
and `my-mac:8080` still open that machine. Only the address row searches
(`resolveTyped` in `url.ts`); `workspace:open-url` and saved tabs take
addresses only, and the search page's address goes through the same checks as
any other. To change the search engine, change `searchUrl`.

The rules live in `normalize_url` (Rust, authoritative in the app) and
`normalizeUrl` in `url.ts` (instant feedback, and the only check in the iframe
fallback). The two have matching tests.

## Two ways of showing a page

**In the desktop app** each browser tab is a native child webview
(`Window::add_child`, Tauri's `unstable` feature) inside the window that holds
the tab, named after the tab. A native webview is not part of the DOM: it
floats above it, a plain rectangle. So each view (`BrowserView.tsx`):

- sends the rectangle of its empty `.tl-frame` element as the webview's
  bounds, and keeps it there. A `ResizeObserver` only sees sizes change, and
  panes move without resizing (a split, a tab dragged to another pane, the
  stage sliding as the sidebar opens), so `follow.ts` re-reads the rectangle
  on every animation frame for a short while after anything that can move a
  pane (a CSS transition or animation starting or ending, a window resize, a
  key or pointer press, a drag), for as long as it keeps changing, and a few
  times a second otherwise. Only the newest rectangle is sent while the
  native side is still answering the last one;
- hides the webview whenever the frame is not what the user sees there: its
  tab is behind another or the welcome screen is up (`visible` is false),
  settings or the command palette are open, the tab has no page, or the app
  drew something over the frame. That last one is `isCovered` in `follow.ts`:
  the rectangles of menus, dialogs and toasts (`.ws-menu`, `.ov-toast`,
  `.ov-scrim`, `.palette`, `[role=menu|dialog|alertdialog|listbox|tooltip]`,
  `[popover]`), and `document.elementFromPoint` at a 5 × 5 grid of points for
  everything else. The page comes back when the overlay goes;
  The native side also moves a hidden webview out of the window (`Place` in
  `browser.rs`), at the same size. WebKit decides who takes a drag from a
  webview's frame alone, hidden or not: left in place, it took every file
  dropped on the part of the app it used to cover, such as a screenshot
  dropped on an agent's text bar with a browser tab open behind it;
- closes its webview when the tab closes. The first view to appear in a
  window also closes every `browser-*` webview left in it, so reloading the
  UI leaves no orphan floating over the app;
- keeps its frame clear of the account pill while the sidebar is closed (the
  pill floats over the stage's bottom-left corner, and the webview would
  cover it), and has square corners.

Pages follow the app's dark or light mode, because both follow the system's:
a page's `prefers-color-scheme` is the window's. On macOS the webviews also
say they are this Mac's Safari (`user_agent` in `browser.rs`). WKWebView
leaves the `Version/… Safari/…` end off, and Google answers that with an old
page that is always light; with it, a search is dark when the app is. The
very first Google page in a new profile can still be light: Google learns the
scheme from the page and remembers it in a cookie.

**Anywhere else** (`make dev-web`, mobile, or if the native side answers "not
available on this platform") the page is an
`<iframe sandbox="allow-scripts allow-same-origin allow-forms allow-popups">`.
Some sites refuse to be framed and appear blank. Back and forward then only
cover addresses entered in the address row, because a cross-origin frame does
not report where it went.

## Native command

`invoke("browser_cmd", { action, args })`. `id` is chosen by the UI (the pane tab's id plus a
per-window suffix; 1-64 of `A-Z a-z 0-9 - _`); the webview's label is `browser-<id>`, so an id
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
| `set_bounds` | `{ id, bounds }` | `null`. Of a hidden webview: remembered for when it shows. |
| `show` | `{ id, bounds? }` | `null` |
| `hide` | `{ id }` | `null`. Also moves it out of the window. |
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
| `browser:new-tab` | `{ id, url }` | the page asked for a new window (`target="_blank"`, `window.open`). No native window is ever created; the UI opens a browser tab beside this one (a pop-out window goes there itself). |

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

Browser webviews share the app's WebKit data store. Storage is still
partitioned by origin: a page cannot read the app's `localStorage`.

## Staying signed in

WebKit saves only cookies that have an expiry date, and keeps them apart for
each copy of the app. So on macOS the app also keeps all of them itself
(`features/browser/logins.rs`, [ADR-026](../adr/026-the-app-keeps-the-browsers-cookies.md)),
in `~/Library/Application Support/app.workspace.browser/cookies.json`.

- The first `open` puts the saved cookies into WebKit before the page loads.
- While a page is open, WebKit and the file are brought in step a second after
  a page has loaded and every 15 seconds. What either side changed since they
  last agreed goes to the other; if both changed a cookie, this app's wins.
- So signing in or out in one copy of the app does the same in the other. The
  copies that share are in `SHARING`; any other build has a file of its own in
  its data folder.
- Only cookies are kept. A site that keeps its sign-in in `localStorage` is
  remembered by WebKit, for each copy apart.
- To sign out everywhere, quit every copy, then delete that folder and the
  copies' cookies in `~/Library/HTTPStorages`.

## Limits

- An overlay the app draws over a page is noticed within about a tenth of a
  second when it follows a key or pointer press, and within about a third of a second
  otherwise; until then the webview covers it. An overlay that takes no
  pointer events and has none of the roles above is not noticed at all.
- While a pane glides the webview trails it by a frame or so: every move is a
  round trip to the native side.
- A page that fails to load (server not running) shows WebKit's blank page;
  the webview API reports no load errors. The loading bar gives up after 20
  seconds.
- Back and Forward are always enabled in the app, since the webview does not
  report whether there is history.
- A click inside a page goes to the webview, not to the app: it does not make
  that pane the focused one, and while the page has the keyboard the app's
  shortcuts do not fire.
- No downloads, no find-in-page, no devtools button (in a debug build,
  right-click → Inspect Element works).
- Back/forward history and the pop-out window's page are not remembered
  across restarts.
