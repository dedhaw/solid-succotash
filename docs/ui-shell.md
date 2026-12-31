# The workspace shell: contract for feature work

The window is built from the design of record
(`design/plans/workspace-ui-spec.html`, wireframes in
`design/wireframes/screens/`) and its clickable prototype (ox plan
`workspace-clickable-prototype`), which is the behavioural target, animations
included. This page says what the shell provides, which file each piece of
work owns, and what is still a placeholder.

Rule of thumb: **a feature pull request edits only the files listed as its
own below.** The shell files (`app/App.tsx`, `app/shell.css`, `app/tokens.css`,
`app/mobile.css`, `app/workspace/*`, `app/overlays/*`, `features/tabKinds.ts`,
`features/tabs.ts`, `features/registry.ts`) are shared: change them only when
the contract itself has to change, and keep such a change small.

All paths are under `apps/desktop/src/`.

## The window

```
.shell  [data-repo=open|none] [data-welcome=shown|hidden]
        [data-sidebar=open|pill] [data-tray=shown|hidden] [data-drawer=open|closed]
├─ header.topbar.tb-bar            40px, drags the window            app/shell/TopBar.tsx
│   ├─ .tb-left                    drawer button (narrow screens)
│   ├─ .tb-centre                  <RepoSwitcher/>                   features/topbar
│   └─ .tb-right                   daemon status, <LayoutMenu/>, <Bell/>
├─ .shell-main                     margin 0 8 8, radius 18
│   ├─ .shell-welcome              <Welcome/>, always mounted        features/welcome
│   └─ main.st-stage               left 272px, 0 when the sidebar is a pill   app/shell/Stage.tsx
│       ├─ .st-panes > section.st-pane (one per pane, keyed by pane id)
│       │     ├─ .st-strip         tab strip, height 0 when solo     app/shell/TabStrip.tsx
│       │     └─ .st-body          holds this pane's .st-view hosts
│       └─ .st-handles             split handles
├─ aside.sb-box#sidebar            ONE element: pill <-> tray        app/shell/Sidebar.tsx
│   ├─ .sb-content                 <SidebarContents/>                features/sidebar
│   └─ .sb-foot ×2                 Account, Settings (travel by transform)
├─ .env-region#tray > aside.env-tray   <EnvTray/>                    app/shell/EnvTray.tsx
│       ├─ .env-tabs               tab row
│       └─ .env-panel              the active tab's Body             features/environment
└─ settings dialog, command palette, <Overlays/>, feature Backgrounds
```

The `data-*` attributes on `.shell` are the hooks for CSS: style and animate
against them (`.shell[data-sidebar="open"] .x { … }`), as the prototype does
with `#app[data-…]`.

Geometry and motion tokens are in `app/tokens.css` (the source of truth; it
matches the spec's "Carbon Bone + Blush"): colours (`--bg`, `--bg-raised`,
`--bg-sunken`, `--bg-hover`, `--bg-active`, `--tray`, `--tray-shadow`,
`--surf`, `--composer`, `--composer-pane`, `--border`, `--border-strong`,
`--text`, `--text-soft`, `--text-muted`, `--text-faint`, `--dim`, `--accent`,
`--accent-contrast`, `--pop`, `--ok`, `--warn`, `--danger`, `--info`), fonts
(`--font-ui` Geist, `--font-mono` Geist Mono, bundled with `@fontsource-variable`),
motion (`--ease`, `--ease-in-out`, `--fast` 160ms, `--med` 320ms, `--slow`
520ms) and frame sizes (`--topbar-h`, `--side-w` 264px, `--tray-w` 248px).
The prototype's names map as `--raised` → `--bg-raised`, `--sunken` →
`--bg-sunken`, `--hover` → `--bg-hover`, `--active` → `--bg-active`,
`--muted` → `--text-muted`, `--faint` → `--text-faint`, `--accent-ink` →
`--accent-contrast`, `--sans`/`--mono` → `--font-ui`/`--font-mono`.

Shared classes in `app/shell.css`: `.ws-iconbtn`, `.ws-menu`,
`.ws-menu-item`, `.ws-btn` (`-primary`, `-danger`, `-lg`), `.ws-mono`, and the
keyframes `ws-pop`, `ws-fade`, `ws-rise`, `ws-pulse`. A global
`prefers-reduced-motion` rule there shortens every animation and transition,
so regions need not repeat it.

Stylesheet order: `tokens.css` and `shell.css` load first, each region's
stylesheet with its component, `mobile.css` last.

## State: `app/workspace/store.ts`

`useWorkspace` (zustand). Pure layout logic and types are in
`app/workspace/model.ts`.

| State | Type | Meaning |
|---|---|---|
| `repo` | `RepoRef \| null` | The open repository (`id`, `name`, `path`, `provisional?`). `null` = welcome. |
| `repos` | `RepoRef[]` | Every repository the daemon knows (for the switcher). |
| `sidebarOpen` | `boolean` | Tray or pill. Without a repository it is always drawn as the pill. Remembered. |
| `workspaces` | `Workspace[]` | One per git worktree of `repo`, main first: `id` (= `path`), `branch`, `path`, `harness` (provider id of the newest agent session, or null), `status` (`idle \| working \| needs \| done`), `main`. |
| `workspaceId` | `string \| null` | The selected workspace. |
| `layout` | `Layout` | `single \| cols2 \| rows2 \| left1right2 \| top2bottom1 \| cols3 \| grid`. |
| `panes` | `Pane[]` | `{ id, tabs: Tab[], active }`; `Tab` = `{ id, kind, ws?, ref? }`. |
| `focusedPane` | `string` | The pane keyboard commands act on. (Not in the spec's model; the prototype has it.) |
| `trayTab` | `TrayTab` | `files \| agents \| changes`. |
| `splits` | `Partial<Record<Layout, Split>>` | Divider positions (`{ x, y }` as fractions) the user changed. |

| Action | Does |
|---|---|
| `openRepo(repoId)` | Opens a known repository in its main worktree. |
| `closeRepo()` | Back to welcome. |
| `selectWorkspace(id)` | Selects a workspace; sets `useShell().activeWorktree` to its path. |
| `toggleSidebar()` / `setSidebarOpen(open)` | Toggle does nothing without a repository. |
| `openTab(kind, { ws?, ref?, paneId?, fresh? })` | Jumps to the open tab that matches (same `ref`; agents: same `ws`; no `ref` given: any tab of the kind), else opens one in `paneId` or the focused pane. `fresh: true` always opens. |
| `closeTab(paneId, tabId)` | An emptied pane goes away and the layout shrinks; the last tab of the last pane is replaced by an agent tab. |
| `activateTab(paneId, tabId)` | Shows the tab and focuses its pane. |
| `moveTab(tabId, toPaneId, index?)` | Reorders within a pane or moves across panes; the view is not remounted. |
| `focusPane(paneId)` | |
| `setLayout(layout)` | Extra panes merge into the last one kept; missing panes are added with a tool not on screen yet (term, browser, draw), else an agent for a workspace not on screen. |
| `setSplit(layout, { x?, y? })` | Clamped to 0.2–0.8. |
| `setTrayTab(tab)` | |
| `setWorkspaceStatus(id, status \| null)` | Overrides a workspace's status until cleared. The daemon only reports running/ended, so **`needs` must be set by whoever knows an agent is waiting** (the approvals work). |
| `syncDaemon(entries, sessions)` | Called by `useWorkspaceSync`; features do not call it. |

Derived (exported from `store.ts`): `selectSolo`, `selectTrayVisible`,
`selectSidebarShown`, `selectWorkspace` (selectors for `useWorkspace(…)`);
hooks `useSolo()`, `useTrayVisible()`, `useSelectedWorkspace()`,
`useAttentionCount()`; functions `attention(state)` (workspaces with status
`needs`; returns a new array, so do not use it as a selector) and
`tabWorkspace(state, tab)` (the workspace an agent tab shows: its `ws`, else
the selected one). `forgetDaemon()` is called by the sync when the window
switches daemon; `resetWorkspace()` is for tests.

From `model.ts`: types `Tab`, `Pane`, `TabKind`, `Layout`, `Split`, `Rect`,
`Handle`, `PaneState`; `LAYOUT_IDS`, `LAYOUT_LABELS`, `LAYOUT_PANES`,
`DEFAULT_SPLIT`, `paneRects(layout, split?)`, `layoutHandles(layout, split?)`,
`activeTab(pane)`, `focusedPane(state)`, `focusedTab(state)`, `findTab`,
`isSolo`, `KIND_FEATURE`, `kindOfFeature`.

Persistence (`localStorage["workspace.layout"]`, first workspace window only):
`sidebarOpen`, and per daemon + repository path: `layout`, `panes`,
`focusedPane`, `trayTab`, `splits`.

`app/workspace/sync.ts`: `useWorkspaceSync()` (mounted by the shell: loads
`/api/worktrees` and `/api/agents/sessions`, refetches on the `worktrees`,
`agents` and `connection` events), `refreshWorktrees()`, `refreshSessions()`,
`openRepoByPath(path)` (registers a repository and opens it; rejects with the
daemon's message) and `useRepoPrompt` (`{ open, setOpen }`: the "open a
repository" path field is asked for; Mod+O sets it).

### How this relates to `useShell`

`useShell` (`app/store.ts`) is unchanged and still what pop-out windows,
widgets and the existing panels read. `useWorkspace` keeps three of its fields
in step, in both directions:

- `activeWorktree` ⇄ the selected workspace's path. Setting it from anywhere
  (another window, the Worktrees settings page) selects that workspace, and
  opens its repository if another one was open. A path the daemon has not
  listed yet opens a *provisional* repository holding just that worktree.
- `activeMain` ⇄ the feature of the focused pane's visible tab
  (`KIND_FEATURE`: agent → `agents`, term → `terminal`, browser → `browser`,
  draw → `diagrams`, editor → `editor`). So `useIsFront("terminal")` still
  means "the terminal is what the user is looking at", and a feature calling
  `setActiveMain("browser")` still shows its panel: the shell opens or
  focuses a tab of that kind. `activeMain` is no longer what is restored at
  launch (the saved panes are); `useShell` still writes it to storage, which
  is harmless.
- `sidebarHidden` ⇄ `!sidebarOpen` (so `revealSidebar()` still works).

`welcomeDismissed` still lives in `useShell`: the welcome screen shows while
`repo === null && !welcomeDismissed`. A feature that needs its panel with no
repository open (a terminal in the home folder) calls `dismissWelcome()` as
before; the stage then shows with the sidebar as a pill.

New code should use `useWorkspace`; a tab view should prefer its `visible` /
`focused` props to `activeMain`.

## Seams

### Tab kinds: `features/<feature>/tab.tsx`

`features/tabs.ts` has the types, `features/tabKinds.ts` the list (do not
edit either for feature work).

```ts
interface TabKindDef {
  kind: TabKind;                 // "agent" | "term" | "browser" | "draw" | "editor"
  feature: string;               // registry id; must equal KIND_FEATURE[kind]
  label: string;                 // new-tab menu, default tab title
  Icon: ComponentType<{ size?: number }>;
  View: ComponentType<TabViewProps>;   // { tab, paneId, visible, focused }
  Label?: ComponentType<TabLabelProps>; // { tab, active }: replaces icon + title in the tab
}
```

| Kind | File | Owner | Now |
|---|---|---|---|
| `agent` | `features/agents/tab.tsx` | agent / chat PR | Old Agents panel in a column (`.ag-placeholder`); `Label` shows status dot + provider id. |
| `term` | `features/terminal/tab.tsx` | terminal PR | Whole `TerminalPanel` (its own inner tab bar). |
| `browser` | `features/browser/tab.tsx` | browser PR | Whole `Browser` panel (its own inner tabs). |
| `draw` | `features/diagrams/tab.tsx` | diagrams PR | Whole `DiagramsPanel`. |
| `editor` | `features/editor/tab.tsx` | files PR | Whole `EditorPanel` (file tree + editor). Not in the mocks; kept so the editor stays reachable. |

Facts a `View` can rely on:

- It is mounted once per tab and stays mounted, hidden with `visibility`
  (so it keeps its size), until the tab closes. Moving the tab to another
  pane or changing the layout does not remount it (the view lives in its own
  host element, `.st-view[data-tab][data-kind]`, which panes adopt).
- `visible` is false while another tab is in front or the welcome screen
  covers the stage; `focused` is `visible` and in the focused pane.
- The host is `position: absolute; inset: 0; overflow: auto` inside the pane
  body (`.st-body`, radius 14, `--surf`; transparent with no padding for a
  solo agent pane, which sits directly on the stage with the Environment tray
  floating over its right 264px).

**The wrapped panels are singletons**: each still keeps all its own terminals
/ browser tabs / files inside one panel and registers its commands once.
Until a kind's owner makes its `View` per-tab (driven by `tab.ref`), open at
most one tab of that kind (which is what `openTab(kind)` without `ref` does).
The prototype's model — one pane tab per terminal / browser tab, listed in
the sidebar — is the target: give each tab a `ref`, and render titles with
`Label`.

To add a kind: add it to `TabKind`, `TAB_KINDS` and `KIND_FEATURE` in
`model.ts`, write `features/<feature>/tab.tsx`, and list it in
`tabKinds.ts`. The feature needs a `features/registry.ts` entry with
`area: "main"` (its `Panel` is what `?view=<id>` pop-outs show).

### Sidebar: `features/sidebar/` (owner: sidebar PR)

`SidebarContents.tsx` (no props) + `sidebar.css`. Rendered inside
`.sb-content`, which is always laid out at the tray's width and made `inert`
while the sidebar is a pill. Now: Workspaces (branch, "harness · status",
status dot, ⌘n hint; click selects), Terminals and Browsers (the open pane
tabs of those kinds, and a + that calls `openTab`). Rows carry
`style="--i: n"` for the staggered rise.

The sidebar owner also owns `app/shell/Sidebar.tsx` + `app/shell/sidebar.css`
(the morphing box and the two footer buttons) if the box itself must change.

### Welcome: `features/welcome/` (owner: sidebar / welcome PR)

`Welcome.tsx` (no props) + `welcome.css`. Always mounted in `.shell-welcome`;
hidden by `.shell[data-welcome="hidden"]` (fade + scale, in `welcome.css`).
"Open a repository ⌘O" turns into a path field (the daemon may be another
machine, so there is no native folder picker) with the known repositories
under it.

### Top bar: `features/topbar/` (owner: top bar PR; `Bell.tsx`: approvals PR)

`RepoSwitcher.tsx`, `LayoutMenu.tsx`, `Bell.tsx` (no props) + `topbar.css`.
The frame (`app/shell/TopBar.tsx`, `app/shell/topbar.css`) places them and
keeps the daemon status dot; the bar gets `.tb-has-repo` while a repository is
open. Now: the switcher lists `repos`, has a path field and "Close
repository", and shows `/ branch` while the sidebar is closed; the layout
menu sets the seven layouts; the bell shows the `attention` count only.

### Environment tray: `features/environment/` (owner: environment PR; one file per tab)

`index.ts` exports `trayTabs: TrayTabDef[]` (`{ id, label, Body, Badge? }`);
`FilesTab.tsx`, `AgentsTab.tsx`, `ChangesTab.tsx` are placeholders; `env.css`.
`Body` is mounted only while its tab is selected. The container
(`app/shell/EnvTray.tsx`, `app/shell/tray.css`: tray, tab row with the curved
joins, `.env-panel`) belongs to the environment owner too.

Files tab: open a file with `useWorkspace.getState().openTab("editor")` and
the existing `workspace:open-file` event (see docs/features/editor.md).

### Stage: `app/shell/Stage.tsx`, `TabStrip.tsx`, `stage.css` (owner: stage PR)

Panes are absolutely positioned by `paneRects` in %, keyed by pane id, with
`data-edge-*`, `data-kind`, `.st-solo`, `.st-multi`, `.st-focused`,
`.st-first-active`. Handles drag `setSplit` (plain: no keyboard, no snap).
The new-tab menu lists `tabKinds`.

### Overlays: `app/overlays/` (shared)

```ts
import { toast, confirm } from "../../app/overlays";
toast("Opened ~/code/app in Finder");
const ok = await confirm({ title, body?, confirmLabel?, cancelLabel?, danger? }); // Promise<boolean>
```

`<Overlays />` is mounted by the shell (`.ov-*` in `overlays.css`). One
confirm at a time; Escape, Cancel, a click on the scrim or a second
`confirm()` resolve the first as `false`.

### Menus

`app/shell/useDismiss.ts`: `useDismiss(open, close, ref)` closes a popover on
Escape and on a press outside. Use `.ws-menu` / `.ws-menu-item`.

## Prototype modules → app files

| Prototype | Prefix | App files | Animations done | Left for the owner |
|---|---|---|---|---|
| `core.js`, `base.css` | `ws-` | `app/workspace/*`, `app/tokens.css`, `app/shell.css`, `app/App.tsx` | Reduced-motion rule; `ws-*` keyframes | — (no agent simulation: real data) |
| `sidebar.*` | `sb-` | `app/shell/Sidebar.tsx`, `app/shell/sidebar.css`, `features/sidebar/*`, `features/welcome/*` (`wl-`) | Pill ⇄ tray grow; footer buttons travel; rows rise in staggered; welcome fades/scales out; status dot pulse | Sliding selection highlight (`.sb-hl`); row enter/leave collapse; hover actions (Reveal, Close) |
| `topbar.*` | `tb-` | `app/shell/TopBar.tsx`, `app/shell/topbar.css`, `features/topbar/*` | Label/switcher and `/ branch` fade in; menus pop | Label ⇄ switcher cross-slide; menus kept in the DOM to animate out; branch name swap; bell shake, badge pop; attention popover |
| toasts, confirm (in `topbar.*`) | `ov-` | `app/overlays/*` | Toast and modal enter | Toast/modal leave |
| `stage.*` | `st-` | `app/shell/Stage.tsx`, `TabStrip.tsx`, `stage.css` | Stage edge slides with the sidebar; panes glide between layouts and fade in; strip grows in/out for solo; body radius/background; tab views crossfade; strip clears the tray | Sliding tab highlight (`.st-hl`); tab enter/leave; pane leave; drag tabs between panes; handle hover/keyboard |
| `agent.*` | `ag-` | `features/agents/tab.tsx` (+ new files there) | — | All: chat, text bar, pills, approvals, harness menu |
| `env.*` | `env-` | `app/shell/EnvTray.tsx`, `app/shell/tray.css`, `features/environment/*` | Tray slides in/out | Travelling tab indicator (`.env-ind`); height animation between tabs; page slide; folds; badge tick |
| `tools.*` | `tl-` | `features/terminal/tab.tsx`, `features/browser/tab.tsx` | — | All |
| `diagrams.*` | `dg-` | `features/diagrams/tab.tsx` | — | All |

## Commands and keys

Shell commands are in `app/shell/commands.tsx`: `Mod+K` palette, `Mod+O`
open a repository (`repo.open`), `Mod+B` sidebar, `Mod+1…9` select the nth
workspace (`workspace.select.<n>`), `Mod+,` settings; without keys: `Show
Terminal / Browser / Diagrams / Agent / Editor` (`shell.show.<feature>`),
`Close this tab`, `Layout: …`, `Open repository: <name>`, `Close the
repository` (`shell.welcome`).

## What moved, and what is a placeholder

- The old sidebar's **Worktrees** panel (add/remove repository, create/remove
  worktree) is now a settings page (`features/worktrees`, `area:
  "settings"`): Settings → Worktrees. Its commands (`New worktree`, `Add
  repository`…) exist only while that page is open, and its `Mod+O` then
  doubles with the shell's. The sidebar PR's Reveal / Close workspace
  replaces the removal part; creating a worktree has no place in the mocks.
- The old sidebar's **Agents** panel is the placeholder agent tab. Its `New
  agent` command still calls `revealSidebar()`, which now only opens the tray.
- The old main tab row (Terminal, Editor, Browser, Diagrams) is gone: each is
  a tab kind. "Open … in a new window / as a widget" remain palette commands.
- The daemon status is a dot in the top bar; it says "Connecting" / "Daemon
  offline" in words only when not connected.
- Account (the pill's left button) opens Settings → Machines.
- Narrow screens (`app/mobile.css`): the sidebar is the drawer, the
  Environment tray is hidden, panes keep their tab strips.
- Placeholders: the agent view, all three Environment bodies, the bell, the
  Terminals/Browsers sidebar lists, static (non-sliding) tab highlights.
- `tests/bdd` drivers have not been updated to the new shell.
