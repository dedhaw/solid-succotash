# The workspace shell: contract for feature work

The window is built from the design of record
(`design/plans/workspace-ui-spec.html`, wireframes in
`design/wireframes/screens/`) and its clickable prototype
(`design/prototype/`, ox plan `workspace-clickable-prototype`), which is the
behavioural target, animations included. This page says what the shell provides, which file each piece of
work owns, and what is still a placeholder.

Rule of thumb: **a feature pull request edits only the files listed as its
own below.** The shell files (`app/App.tsx`, `app/shell.css`, `app/tokens.css`,
`app/mobile.css`, `app/workspace/*`, `app/overlays/*`, `app/ui/*`, `features/tabKinds.ts`,
`features/tabs.ts`, `features/registry.ts`) are shared: change them only when
the contract itself has to change, and keep such a change small.

All paths are under `packages/ui/src/`.

## The window

```
.shell  [data-repo=open|none] [data-welcome=shown|hidden]
        [data-sidebar=open|pill] [data-tray=shown|menu|hidden] [data-tray-place=over|menu|none]
        [data-drawer=open|closed]
├─ header.topbar.tb-bar            40px, drags the window            app/shell/TopBar.tsx
│   ├─ .tb-left                    sidebar toggle; drawer button (narrow screens)
│   ├─ .tb-centre                  <RepoSwitcher/>                   features/topbar
│   └─ .tb-right                   daemon status, Environment button (not on narrow screens, nor while the tray is open beside a single pane's agent or file), <Bell/>
├─ .shell-main                     margin 0 8 8, radius 18
│   ├─ .shell-welcome              <Welcome/>, always mounted        features/welcome
│   └─ main.st-stage               left --stage-left: 272px, 0 when the sidebar is a pill or a drawer   app/shell/Stage.tsx
│       ├─ .st-panes > section.st-pane (one per pane, keyed by pane id)
│       │     ├─ .st-strip         tab strip, height 0 when solo     app/shell/TabStrip.tsx
│       │     └─ .st-body          holds this pane's .st-view hosts
│       └─ .st-handles             split handles
├─ aside.sb-box#sidebar            ONE element: pill <-> tray        app/shell/Sidebar.tsx
│   ├─ .sb-content                 <SidebarContents/>                features/sidebar
│   ├─ .sb-foot ×2                 Account, Settings (travel by transform)
│   └─ button.up-pill              <VersionPill/>: the app's version, between the two; tray only   features/updates
├─ .env-region#tray > aside.env-tray   <EnvTray/>                    app/shell/EnvTray.tsx
│       ├─ .env-tabs               tab row
│       └─ .env-panel > .env-page  one per tab, each tab's Body       features/environment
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

Icons: the shell's own regions (top bar, sidebar, tab strips, the new-tab
menu) draw the design's icon set, `app/icons/ws.tsx` (the prototype's
`icons.js`: 24x24, 1.6 stroke), so a tab kind's `Icon` comes from there too.
Everything else uses lucide-react.

Stylesheet order: `tokens.css` and `shell.css` load first, each region's
stylesheet with its component, `mobile.css` last.

## State: `app/workspace/store.ts`

`useWorkspace` (zustand). Pure layout logic and types are in
`app/workspace/model.ts`.

| State | Type | Meaning |
|---|---|---|
| `repo` | `RepoRef \| null` | The repository on screen (`id`, `name`, `path`, `provisional?`). `null` = welcome. |
| `repos` | `RepoRef[]` | Every repository the daemon knows (for the switcher). |
| `openRepos` | `string[]` | Paths of the repositories that are *open* in this window, most recently used first: `repo` and the ones a switch away, each with its tabs and its last workspace. See "Open repositories" below. Remembered. |
| `sidebarOpen` | `boolean` | Tray or pill. Without a repository it is always drawn as the pill. Remembered. |
| `workspaces` | `Workspace[]` | The workspaces of `repo`, in the order the person arranged them: the pinned ones first (`pinned`; main is pinned until it is unpinned), then the rest, then the drafts (see "Pinned workspaces and their order" below). Each is a **group of one or more of its worktrees** as the daemon keeps them (`RepoWorktrees.workspaces`; on an older daemon one per worktree, see "Which worktrees are workspaces" below). `id` (the daemon's group id, `main:<repo id>` or `ws_…`; on an older daemon, and for a shown worktree no group holds, the worktree's path), `name` (what to call it: the name it was given, else its first worktree's branch), `worktrees` (`WorkspaceWorktree[]`: `{ path, branch, main, status, harness, since, opener }` per shown worktree, in the order they joined, the first being the one it was made with), `path` (its **current** worktree: where new tabs open, and `useShell().activeWorktree` while it is selected; the first worktree until another is made current), `branch` (the current worktree's), `harness` (provider id of the agent that is working or waiting, else of the newest one, or null), `harnesses?` (provider ids of all its agents that are not history, each once, the one used last first: the one whose agent began a turn, or was through, last; for the stacked marks of its row), `status` (`idle \| working \| needs \| done`: the most pressing of its worktrees', needs > working > done > idle, each worktree keeping its own in `worktrees`), `main` (it holds the main worktree, which is always a workspace of its own), `since?` (ms since the epoch when the agent there began what it is on, while it is working or waiting; when it was through, while it is done; else null: for "working 2m" and "done 5m"), `waits?` (`checks \| merging`: the agent the status is of has a command running that waits for a pull request's checks, or merges one, from the chat's `pull_step`; only while `status` is `working`). Agents started in a terminal and chat sessions both count, each in the **one** workspace it belongs to (see "Which workspace an agent belongs to" below): the worktree an agent made for itself lists it and the one it left no longer does; a worktree it only created (a sub-agent's, one of several) does not. `opener?` is the provider id of the agent that created its first worktree, or null: from the sessions' `spawned`, else from the daemon's record (`syncOpeners`), so it stays after the session is gone. After the worktrees come the **drafts** (`draft: { chats }`), workspaces that have no worktree yet: see "Workspaces without a worktree" below. |
| `workspaceId` | `string \| null` | The selected workspace. |
| `parked` | `Record<string, PaneState>` | The stages (`layout`, `tree`, `panes`, `focusedPane`) of the open repository's other workspaces, by workspace id. **Each workspace has its own stage, shared by all its worktrees**; the four fields below are the selected workspace's. See "A stage per workspace". |
| `tree` | `SplitTree` | How the panes tile the stage, a free binary tree: `{ type: "pane", id }` or `{ type: "split", id, dir: "row" \| "col", ratio, a, b }` (`row`: `a` left of `b`; `col`: `a` above `b`; `ratio` is `a`'s share, 0.2–0.8). |
| `layout` | `Layout` | The preset last applied (`single \| cols2 \| rows2 \| left1right2 \| top2bottom1 \| cols3 \| grid`), or `custom` once a tab or handle drag changed the tree. |
| `panes` | `Pane[]` | `{ id, tabs: Tab[], active }`; `Tab` = `{ id, kind, ws?, ref?, title?, sub?, name?, wt? }` (`wt`: the worktree the tab works in, one of its workspace's, set when it is opened from the workspace's current worktree; absent: the current one; `title` and `sub`: the name and second line a feature gave its tab, e.g. "Terminal 1" / "zsh"; `name`: the name the user typed, which wins: print a tab's name with `tabTitle(tab)` from `model.ts`; all saved with the layout). The selected workspace's panes only. |
| `focusedPane` | `string` | The pane keyboard commands act on. (Not in the spec's model; the prototype has it.) |
| `trayTab` | `TrayTab` | `files \| agents \| changes`. |
| `closedTabs` | `(ClosedTab & { repo, ws })[]` | The tabs closed in this window, newest last, at most 20, each with the ids of the repository and the workspace it was closed in. `closeTab` adds to it. Not saved. |
| `trayOpen` | `boolean \| null` | The Environment tray as the person left it: open or pushed away. `null` until they choose: it then follows the window's size. Remembered. Read it through `useTray()` (`app/shell/useTray.ts`), which also knows the layout and the window. |

| Action | Does |
|---|---|
| `openRepo(repoId)` | Opens a known repository: in the workspace last selected there while it has been open, else in its main worktree. |
| `closeRepo()` | Closes the repository on screen and shows the open repository used before it, in its last workspace. The welcome screen only when no repository is left open. |
| `selectWorkspace(id)` | Selects a workspace; sets `useShell().activeWorktree` to its current worktree (`path`). The stage on screen is parked and that workspace's shows: as it was left, else one agent tab. Then, in that stage: If the focused pane's visible tab is an agent tab pinned to another workspace, an agent tab of that pane that shows the new selection comes to the front (the one that follows the selection first, else one pinned to it); with no such tab, or another kind of tab in front, nothing moves. |
| `setCurrentWorktree(id, path)` | Makes one of a workspace's worktrees its current one (`path`): where its new tabs open, and the active worktree while it is selected. The stage stays: tabs already open stay in the worktree they were opened in (one without a `wt` gets the worktree that was current). Selects nothing; a path that is not one of its worktrees, or a draft, changes nothing. To select and make current at once: `selectWorktree(path)`. |
| `newDraft()` | Adds a workspace with no name and no worktree to the open repository, selects it and shows the agent tab that follows the selection. Nothing is created on disk. Returns its id (`draft:<n>`), or null without a confirmed repository. |
| `noteDraftChat(draftId, chatId)` | A chat was started in a draft: it is that draft's. The agent tab calls it. |
| `discardDraft(draftId)` | Drops a draft. If it was selected, the workspace used before it shows. What was open in it moves to the main workspace's stage (every tab but an agent tab with no chat): a draft stands on the main worktree, so its terminals already run there. A chat started in it stays in the main worktree, where its agent ran. |
| `resolveDraft(draftId, path)` | The draft got its worktree: its row becomes that workspace, its stage, the tabs pinned to it and its chats go along (a stage that workspace already had is joined with it: no tab is dropped but an untouched agent tab), and it stays selected if it was. False while the daemon's list does not hold `path` as a workspace (`worktreeListed(path)` in `sync.ts` waits for it). The store also does this by itself from the daemon's lists: see drafts below. |
| `toggleSidebar()` / `setSidebarOpen(open)` | Toggle does nothing without a repository. |
| `openTab(kind, { ws?, ref?, wt?, paneId?, fresh? })` | Jumps to the open tab that matches (same `ref`; agents: same `ws`; no `ref` given: any tab of the kind; with `wt`, only a tab in that worktree), else opens one in `paneId` or the focused pane. `fresh: true` always opens. A new tab's `wt` is the one given, else the current worktree of the workspace it is pinned to (`ws`) or of the selected one; none in a draft. |
| `closeTab(paneId, tabId, force?)` | An emptied pane goes away and its sibling in the tree takes the space; the last tab of the last pane is replaced by an agent tab (for a closed agent tab, one pinned to the workspace: an empty chat, not the one just closed). Closing an agent tab stops its chat's agent unless it is in the middle of a turn or another tab shows the chat (`features/agents/closed.ts`). A kind's close guard (below) can keep the tab open; `force` skips the guard. Works on a tab of a parked stage too. |
| `closeOtherTabs(paneId, tabId)` / `closeAllTabs()` | Close every other tab of a pane, or every tab of every pane, one `closeTab` at a time: a close guard can keep a tab. After `closeAllTabs` one agent tab is left, and whatever a guard kept. |
| `reopenClosedTab()` | Brings back the tab closed last in the selected workspace: same kind, `ws`, `ref`, `title`, `sub` and `name`, a new id, at its old place in its pane (last in the focused pane when that pane is gone). If a tab showing the same thing (same `ref`; for an agent tab that is its chat, whatever either tab is pinned to) was opened since, that one is shown. A tab that was pinned to a workspace that is gone since (its worktree no longer listed, a discarded draft) comes back following the selection, with no chat; one pinned to a draft that got its worktree comes back pinned to that worktree. A terminal tab comes back by name with a new shell, because closing it ended the old one. An editor tab with no file is not remembered. |
| `cycleTab(1 \| -1)` | Shows the next or previous tab of the focused pane, wrapping. |
| `cyclePane(1 \| -1)` | Focuses the next or previous pane in reading order (`treePanes`), wrapping. |
| `updateTab(tabId, { ref?, title?, sub? })` | A feature names its tab or points it at something else. The view is not remounted. Reaches a tab of a parked stage (a hidden terminal still names itself). |
| `renameTab(tabId, name \| null)` | The user's own name for a tab (trimmed), which wins over `title`. Null or empty: back to the feature's name. Any stage. |
| `activateTab(paneId, tabId)` | Shows the tab and focuses its pane. |
| `moveTab(tabId, toPaneId, index?)` | Reorders within a pane or moves across panes (`index` counts the target's tabs without the moved one; omitted: last). Within its pane the visible tab does not change; in another pane the moved tab shows. A source pane left empty is removed. The view is not remounted. |
| `splitPane(targetPaneId, side, tabId)` | The tab leaves its pane and opens in a new pane on that side (`left \| right \| top \| bottom`) of the target. A pane's only tab cannot split its own pane. |
| `setSplitRatio(splitId, ratio)` | Moves a divider; clamped to 0.2–0.8. |
| `setTabDirty(tabId, dirty)` | Marks a tab as holding unsaved changes (`tab.dirty`): its close x shows a dot. Not remembered. Any stage. |
| `focusPane(paneId)` | |
| `setLayout(preset)` | Rebuilds the tree as a preset. Extra panes merge into the last one kept; missing panes are added with a tool not on screen yet (term, browser, draw), else a new, empty agent tab of this workspace. |
| `setTrayTab(tab)` | |
| `setTrayOpen(open \| null)` | Opens the Environment tray or pushes it away; `null` hands it back to the window's size. The top bar's Environment button and the command go through `useTray().toggle`. |
| `setWorkspaceStatus(id, status \| null)` | Overrides a workspace's status until cleared, or until its worktree goes away. Nothing uses it now: `needs` comes from the chat sessions (below). |
| `syncChats(chats)` | Called by the attention feature's sync with the daemon's chat sessions; features do not call it. A chat with an unanswered permission request makes its workspace `needs`; `working` → `working`; `done` and `failed` → `done` (it stays until the agent is asked again or the chat is removed, as in the prototype); `idle` → `idle`. Waiting beats working beats whatever the newest agent says. An agent that is through (neither working nor waiting) counts only while an agent tab in the workspace's own stage shows it, while nobody has looked at it (`unseen`), or, in a terminal, while its program runs: the daemon keeps every chat there ever was, and the rest is history (`runsOf`). So a workspace the agent left, or whose agent tab was closed, is idle again. |
| `agentMoved(kind, id, home)` | Called by `useWorkspaceSync` when the daemon says an agent's home is another worktree now (`agents`/`moved`, or `worktree_spawned` with `moved`): the rows say so at once, before the lists are answered. Features do not call it. |
| `pinWorkspace(id, pinned)` | Pins a workspace of the open repository (it becomes the last of the pinned ones) or unpins it (the first of the rest). Not a draft. Remembered. |
| `placeWorkspace(id, beforeId \| null)` | Moves a workspace to stand before another (`null`: last). It stays among the pinned ones, or among the rest, whichever it is: a place in the other group is that end of its own. Not a draft. Remembered. |
| `moveTabToWorkspace(tabId, workspaceId, { keepRoot? })` | Moves an open tab, same id (its view is not remounted), from whichever stage holds it into that workspace's stage: last in its focused pane, or in place of the one untouched agent tab a stage starts with; a workspace with no stage yet gets one of this tab alone. The stage it leaves loses an emptied pane, and gets an empty agent tab pinned to its workspace if no tab is left. An agent tab pinned to a workspace is pinned to the new one. The selection does not change. False when the tab is not open or already there. `useWorkspaceSync` calls it to take an agent's tabs along: see "When an agent creates a worktree". The tab then works in the other workspace's current worktree; with `keepRoot` it goes on working in the folder it was in (`tabRoot`), which is what a person's drag asks for: a terminal's shell is still there. |
| `syncOpeners(spawned)` | Called by `useWorkspaceSync` with `GET /api/agents/spawned`: which agent created which worktree, as the daemon remembers it. Features do not call it. |
| `syncDaemon(entries, sessions, fresh?)` | Called by `useWorkspaceSync`; features do not call it (a feature that read the list itself hands it over with `offerWorktrees(list)` from `sync.ts`). `fresh: false` marks a list that may be older than what the window knows (asked for before the active worktree was selected, or read elsewhere): it cannot say a worktree is gone. A fresh list also lets go of what pointed at a worktree that is gone: tabs pinned to it (`ws` and `ref` cleared: they follow the selection, empty) and its status override. |

Derived (exported from `store.ts`): `selectSolo`, `selectTrayPlace` (`over`
a single pane with an agent or a file in front; `menu` for anything else; or
`null` with no repository), `selectTrayVisible` (there is a tray, open or not),
`selectCanReopen` (a tab closed in
the selected workspace can be brought back),
`selectSidebarShown`, `selectWorkspace` (selectors for `useWorkspace(…)`);
hooks `useSolo()`, `useTrayVisible()`, `useSelectedWorkspace()`,
`useAttentionCount()`; functions `attention(state)` (workspaces with status
`needs`; returns a new array, so do not use it as a selector) and
`tabWorkspace(state, tab)` (the workspace a tab is in: an agent tab's `ws`,
else the workspace whose stage holds the tab, which is the selected one for
a tab on screen; a tab pinned to a draft that is gone shows the worktree the
draft became, else the selected one), `everyPane(state)` / `everyTab(state)`
(the panes and tabs of every stage, shown ones first), `tabHome(state,
tabId)` (id of the workspace whose stage holds the tab, or null),
`findTabAnywhere(state, match)` (`{ tab, pane, ws }`) and `showTab(tabId)`
(selects the tab's workspace if another one is, then shows the tab), `tabRoot(state, tab)` (the
tab's folder: see "A stage per workspace"), `workspaceOfPath(path,
workspaces?)` (the workspace of the open repository that holds a worktree;
never a draft), `selectWorktree(path)` (selects the workspace holding it and
makes it current), `isDraftId(id)`, `draftBecame(draftId)`
(the id of the workspace a draft turned into) and `draftOfChat(chatId)` (the draft a chat
was started in, while it is one), `draftWorktreeOfChat(chatId)` (the worktree
that chat's draft became), the helpers of "Which workspace an agent belongs
to" below (`homeOf`, `worksIn`, `chatsOf`, `agentsOf`, `homeOfAgent`),
`samePath(a, b)`, `trimSlash(path)` and `baseName(path)` (the one comparison
of worktree paths in the UI: import it, do not write another),
`isWorkspace(path)` (the daemon lists that worktree as one of a workspace's:
listed and not hidden) and `describeWorktree(path)` (repository and branch of a
worktree in any listed repository, hidden ones too; not reactive). `forgetDaemon()` is called by the sync when the window
switches daemon; `resetWorkspace()` is for tests. `leaveWorktree(path)` and
`leaveRepo(path, worktrees?)` are for code that has just removed a worktree
or a repository itself (the sidebar's Close, the Worktrees settings page):
see below. **Nothing deselects with `setActiveWorktree(null)` because
something went away**: that is the welcome screen, whatever else is open.

From `model.ts`: types `Tab`, `Pane`, `TabKind`, `Layout`, `LayoutPreset`,
`SplitTree`, `SplitSide`, `SplitInfo`, `Rect`, `PaneState`; `LAYOUT_IDS`,
`LAYOUT_LABELS`, `LAYOUT_PANES`, `paneRects(tree)` (rect by pane id, as
fractions of the stage), `treeSplits(tree)` (each split with the rect it
divides, for handles and drop zones), `treePanes(tree)`, `presetTree`,
`activeTab(pane)`, `focusedPane(state)`, `focusedTab(state)`, `findTab`,
`isSolo`, `KIND_FEATURE`, `kindOfFeature`, and the pure versions of every
pane action.

Persistence (`localStorage["workspace.layout"]`, first workspace window only):
`sidebarOpen`; per daemon + repository path: `stages` (by workspace id, each
`layout`, `tree`, `panes`, `focusedPane`; a draft's is not saved), `current`
(the current worktree of each workspace that holds more than one, by
workspace id; left out when there is none), `order` and `pins` (how the
workspaces are arranged, below; left out until something was arranged) and
`trayTab`; and per daemon key
(`open`): the open repositories, `[{ path, recent }]`, most recently used
first, `recent` being the worktrees last current in that repository's
selected workspace, the last first. Unreadable storage is the same as none.
A layout saved before stages were per workspace (the four fields flat, per
repository) is read as the stage of the workspace the repository is first
shown in. **A stage saved under a worktree's path** (before workspaces held
several worktrees) is read as the stage of the workspace that holds that
worktree now, its tabs getting that worktree as their `wt`; two such stages
of one workspace become one. The stages on screen move the same way when the
daemon starts grouping while the window is open, and so do agent tabs pinned
(`ws`) by a worktree's path and closed tabs.

### Pinned workspaces and their order

The sidebar lists a repository's workspaces as the person arranged them
(`app/workspace/arrange.ts`, pure): the **pinned** ones first, then the rest,
then the drafts. Main is pinned until it is unpinned; nothing else is until
it is pinned. `Workspace.pinned` says which.

- The arrangement is `{ order, pins }`: the workspace ids in the order they
  were last arranged, and pinned or not by id where the person chose
  otherwise than the default. A workspace the order does not hold (a new one)
  lists after those it does, as the daemon lists it.
- `pinWorkspace` and `placeWorkspace` change it. A workspace only moves among
  those of its own group. Drafts stay last and are neither pinned nor moved.
- It is **this window's**, saved with the layout per daemon and repository,
  like the stages: another machine or a phone has its own order. The daemon
  knows nothing of it. Ids that are no longer listed are forgotten the next
  time something is arranged.
- `Mod+1…9` follow the list as it is arranged.

### A stage per workspace

The tabs that are open belong to a workspace. Each workspace of the open
repository has its own stage: its panes, their tabs, the layout and the
focused pane. **A workspace of several worktrees has one stage for all of
them**: making another of its worktrees current (`setCurrentWorktree`,
`selectWorktree`) swaps nothing; it only says where new tabs open. Each tab
works in one of the workspace's worktrees (`tab.wt`). `layout`, `tree`, `panes` and `focusedPane` are always the
selected workspace's, so every pane action works on what is on screen; the
other workspaces' stages wait in `parked`.

- **Selecting a workspace** (the sidebar, Mod+n, `useShell().activeWorktree`
  from anywhere) parks the stage on screen under its workspace and takes the
  other one out, in the same store change as `workspaceId`. A workspace with
  nothing open yet shows the default: one agent tab. Never another
  workspace's terminal.
- **Parked views stay mounted.** The stage draws a hidden, inert layer
  (`.st-panes.st-parked`) per parked stage with the same geometry, so a
  terminal keeps its size and its shell, a page stays loaded and unsaved
  text stays. Such a view gets `visible = false` and `focused = false`, and
  its host is `aria-hidden`. Nothing moves in the DOM on a switch.
- **"Is this tab still open?" is `everyTab(state)` / `everyPane(state)`, not
  `panes`.** A tab that left `panes` because another workspace was selected
  is still open. Code that ends something when its tab closes (a shell, a
  page) must compare every stage.
- **"Which workspace am I in?" is `tabWorkspace(state, tab)`** (or
  `tabHome(state, tab.id)` for the id), not the selected workspace: a parked
  view keeps rendering while another workspace is selected, and must not
  follow the selection.
- **To move a tab to another workspace** call `moveTabToWorkspace(tabId,
  workspaceId)`: it keeps its id, so its view, its agent and what was typed
  in it (`moveDraft`, features/agents/drafts.ts, for the text keyed by
  workspace) stay. An agent's tabs go with it this way when it moves into a
  worktree it made.
- **To show a tab that may be parked** call `showTab(tabId)`;
  `findTabAnywhere` finds one by what it shows. `openTab`'s "jump to the
  open tab" looks at the selected workspace's stage only.
- `updateTab`, `renameTab`, `setTabDirty` and `closeTab` work on a tab of any
  stage. The other pane actions act on the shown stage.
- **A draft** has a stage like any workspace (not saved). When it gets its
  worktree the stage becomes that workspace's; discarded, its tabs move to
  the main workspace (see "Workspaces without a worktree").
  **A workspace the daemon's fresh list no longer holds** loses its stage:
  its tabs are then closed, as `everyTab` says, but for those with unsaved
  changes (`tab.dirty`): they move to the workspace on screen, in front if
  the person was on one, where the editor offers the text. A worktree git calls
  prunable is still held, and nothing is judged while the repository cannot
  be read. A saved stage of a worktree that was removed while the repository
  was not on screen is not brought back.
- **A worktree selected before the daemon lists it** (just created; another
  window's selection) shows as one more workspace of the open repository,
  with a stage of its own; the repository and every stage stay. When the
  list holds it, it is a workspace like any other, and if it turns out to be
  another repository's that repository opens with the stage it had. Only a
  path known as another repository, or selected with no confirmed repository
  open, stands in as a *provisional* repository.
- **A tab's folder** is `tabRoot(state, tab)` / the hook `useTabRoot(tab)`
  (`app/workspace/useTabRoot.ts`): its own worktree (`tab.wt`) while the
  daemon still lists it, else its workspace's current worktree; the active
  worktree only for a tab on screen or with no repository; for a parked tab
  whose workspace is no longer listed, null (the hook: the folder it last
  had), never the selected workspace's.
- Switching **repository** still replaces everything: the other repository's
  stages come back from storage and its views are mounted again.

### Which workspace an agent belongs to

**An agent is listed in exactly one workspace**: its *home*. Everything that
lists or counts agents per workspace (the sidebar's status, the Environment
tray's Agents tab, the agent tab's choice of chat, "who is watching") goes
through these, all in `store.ts`, so the rule has one place:

| Helper | Says |
|---|---|
| `homeOf(agent)` | The worktree an agent belongs to. `agent` is a `ChatSession` or a terminal `Session` (`AgentPlace`: `{ id?, worktree, home?, spawned? }`). The daemon's `home`: the worktree it started in, then the worktree it made for itself or was handed, and back when that one is removed. Missing or empty (an older daemon): `worktree`. A chat begun in a draft of this window belongs to the worktree that draft became, whatever a list that has not heard of it says, until the daemon names a third worktree (the agent moved on). |
| `worksIn(agent, path)` | `samePath(homeOf(agent), path)`. The worktrees an agent *created* (`spawned`) do not list it: they only say who opened them (`Workspace.opener`). |
| `chatsOf(workspace, chats)` | The chats of a workspace (pass the `Workspace`, not a path: a draft stands on the main worktree's path). A draft: the chats started in it, no others. Otherwise the chats whose home is any of its `worktrees` (a bare `{ path }`: that one worktree), without those a live draft of this window holds. |
| `agentsOf(workspace, { chats, sessions })` | `{ chats, sessions }` of a workspace: `chatsOf`, and the terminal sessions whose home is any of its worktrees. A draft has no terminal sessions. |
| `homeOfAgent({ kind, id, worktree })` | The home of the agent an event names, from the lists the store holds, else the event's `worktree`. |

**An agent that makes a worktree for itself moves there.** The daemon says so
in the agent's `home` (docs/features/agents.md): from then on the agent is
listed in the new workspace and nowhere else: not in the one it left, in the
sidebar, the Agents tab, the bell, the Worktrees page's count, the agent
tab's `/resume` history (`ChatHistory`, which lists `chatsOf`) or an agent
tab. Its tabs move with it to the new workspace's stage (see "When an agent
creates a worktree"). An agent that is fanning out (a worktree for a sub-agent, several in a
burst) stays where it was, and the worktrees only say who opened them. If the
worktree it moved into is removed, its home is where it was before, and the
lists follow.

So a chat started in a draft is the draft's alone while it is a draft (the
main workspace does not list it, though the agent runs on the main worktree's
path), and its new workspace's alone afterwards. After a reload, when the
draft is gone, the daemon's `home` says the same; an older daemon without
`home` puts such a chat in the main workspace.

### Which worktrees are workspaces

A workspace is a **group of worktrees** the daemon keeps
(`RepoWorktrees.workspaces`: `{ id, name, worktrees, created_ms }`, main's
first; each shown worktree says its group in `workspace`). Main's worktree
is a workspace of its own. A worktree an agent makes joins its agent's
workspace (an agent in main starts one); the user can move a worktree to
another workspace or into one of its own (`moveWorktree` in
`features/worktrees/api.ts`) and rename one (`renameWorkspace`); the daemon
says so with `worktrees`/`changed` and the store lists again. A shown
worktree no group holds is a workspace of its own, its id its path, and so is
every worktree on an **older daemon**, which sends no groups: that is the
behaviour from before workspaces held several worktrees. A group none of
whose worktrees is shown is not a workspace.

The daemon lists every git worktree of a repository, and marks the ones that
are not the app's business with `shown: false`: worktrees neither the user
nor the app (nor an agent in it) made, such as a harness's own
`.claude/worktrees/agent-*`. (Missing on an older daemon: everything is
shown.) A hidden worktree is **not a workspace**: no row, not selectable, not
somewhere to go back to, never what a draft becomes, and a selected workspace
that becomes hidden gives way like one that was removed. `describeWorktree`
still answers for it; `isWorkspace(path)` does not. When the selected
workspace's current worktree goes but the workspace stays, another of its
worktrees becomes current. The daemon marks a
worktree an agent made as shown right after it has credited the agent, so it
can be listed hidden for a moment first: the store waits for `shown`.

### Open repositories, and what closing shows

One repository is on screen (`repo`); several can be *open*. A repository
becomes open when it is shown: opened from the welcome screen or the
switcher, or one of its worktrees selected from anywhere (`activeWorktree`).
It stays open, with its saved tabs and the order its workspaces were used in,
until it is closed or the daemon stops listing it. The rule everywhere is
**go to the most recently used workspace that is still there; the welcome
screen only when no repository is open**:

- **A workspace goes away** (the sidebar's Close workspace, the Worktrees
  page, `git worktree remove` in a terminal): if it was selected, the
  workspace selected before it in that repository shows, else the main
  worktree. Never the welcome screen.
- **Close repository** (the switcher, the `shell.welcome` command): the
  repository leaves the open set, and the open repository used before it
  shows in the workspace last selected there. With none left, the welcome
  screen; the next launch then starts there too. The closed one is out of
  the switcher's menu, and no refresh, reconnect or relaunch puts it back:
  the menu lists the open set, not what the daemon knows. **Closing is only
  about the window.** The daemon keeps the repository and its workspaces,
  nothing on disk changes, and nothing running in it stops: its agents and
  terminals go on, and the bell still says when one of them needs a person.
  It opens again by its path or folder, from the welcome screen's list, with
  the palette's "Open repository: <name>", or by going to one of its agents,
  and has its workspaces and tabs again. To take a repository off the daemon's
  list, use the x on the Worktrees settings page.
- **The repository on screen is removed from the daemon, or has no worktree
  left to show**: as Close repository.
- **Switching to an open repository** (`openRepo`) returns to the workspace
  last selected there, with its tabs. A repository that was closed starts in
  its main worktree again.
- **At launch** `useShell` restores the last worktree, which stands in for
  its repository (*provisional*) until the daemon's list arrives; the list
  confirms it and the saved tabs come back. The other open repositories are
  still open. A remembered worktree the list does not hold does not stay as a
  dead repository: the same rule picks what shows.
- **Only the daemon's list drops anything.** A repository the list no longer
  holds leaves the open set, and a worktree it no longer holds is no longer
  somewhere to go back to. Nothing is dropped while the list has not arrived
  (starting, offline), nor for a repository whose worktrees cannot be read
  just now (`error`), nor on a list that was already on its way when the
  worktree was selected (`refreshWorktrees` asks again).

The set belongs to the daemon the window talks to (the key `useShell` uses:
the URL, or `embedded`); another daemon has its own. A further workspace
window (`windowRole() === "extra"`) starts with none open and saves nothing,
though closing works the same within it. A pop-out never decides: it follows
the first window (`leaveWorktree` and `leaveRepo` do nothing there).

Code that removes a worktree or repository itself calls
`leaveWorktree(path)` / `leaveRepo(repoPath, worktreePaths)` once the daemon
has agreed, so the switch does not wait for the next list. Both apply the
rule above when the thing removed is on screen, and otherwise only forget it.

`app/workspace/sync.ts`: `useWorkspaceSync()` (mounted by the shell: loads
`/api/worktrees`, `/api/agents/sessions` and `/api/agents/spawned`, refetches
on the `worktrees`, `agents` and `connection` events, and hands
`agents`/`moved` and `worktree_spawned` on as described under "When an agent
creates a worktree"), `refreshWorktrees()`
(resolves once the store holds an answer at least as new as the call: a
request that a later one overtook waits for that one), `offerWorktrees(list)`
(for a feature that read `/api/worktrees` itself, the Worktrees page: the list
reaches the sidebar but cannot say a workspace is gone, and the store asks the
daemon again), `worktreeListed(path)` (asks until the list holds `path` as a
workspace), `refreshSessions()`, `refreshOpeners()`,
`openRepoByPath(path)` (registers a repository and opens it; rejects with the
daemon's message), `askForRepository()` (what "Open a repository" and Mod+O
do: the system folder dialog where `lib/native.ts` has one, else it asks for
the path field) and `useRepoPrompt` (`{ open, setOpen }`: the path field is
asked for; the welcome screen shows it with no repository, the switcher
otherwise) and `useRepoOpening` (`{ opening: { name } | null }`: set by
`openRepoByPath` from the moment a repository is picked until its workspace
is on screen or the daemon refused it; the shell draws the stage loader,
`.shell-opening`, while it is set, and the caller shows the error).

### When an agent creates a worktree

`useWorkspaceSync` handles `agents`/`worktree_spawned` in each workspace
window, by that window's own selection. The payload is `{ repo, path, branch,
agent: { kind, id, provider, worktree }, moved, from, workspace }`: `moved`
says this made `path` the agent's home, `from` is its home just before,
`workspace` the id of the workspace the new worktree joined (the agent's
own; for an agent in main, a new one), empty when the daemon does not say.
An older daemon sends none of them: nothing moved, and each worktree is a
workspace of its own.

- **It joined the selected workspace** (`workspace`, else the workspace the
  lists put it in, is the selected one): it is already on screen there, so
  the toast is "<Harness> added <branch> to <workspace name>", with no Show,
  whether or not the agent moved. If the agent moved into it, after
  `SPAWN_SETTLE_MS` the agent's tabs on that stage work in the new worktree
  (`followAgentHome`, features/agents/show.ts, sets their `wt`: the chat's
  home), and if the person was focused on the agent (the rule below) and
  still is, the new worktree becomes the workspace's current one
  (`setCurrentWorktree`). Several within the wait (a swarm): each its toast,
  nothing moves and nothing becomes current. The same agent tabs follow
  their chat into the new worktree when the workspace it joined is not
  selected, and there the toast is the one below, with Show (which selects
  the workspace with that worktree current).
- **Otherwise** (it started a workspace of its own, or joined one that is
  not selected), the rules below hold.
- The new workspace's row appears; its accessible name says it was opened
  by that agent (the row has no icon to show it).
- **The agent moved there** (`moved`): it is listed in the new workspace at
  once and no longer in `from`, without waiting for the lists (`agentMoved`
  on both stores; `agents`/`moved` does the same for a terminal agent, whose
  list of sessions comes later than the event, and an answer that was asked
  for before the move is dropped).
- **Its tabs go with it**, whether or not the window follows: after
  `SPAWN_SETTLE_MS` (1.2 s, longer than the daemon's 1 s burst window), once
  the list holds the new workspace, every tab of `from`'s stage bound to the
  agent (`tab.ref`) moves into the new workspace's stage
  (`takeAgentTabsAlong`, features/agents/show.ts, through
  `moveTabToWorkspace`). The tab keeps its id, so its chat or terminal, what
  was typed in it and its queue stay; a tab pinned to `from` is pinned to the
  new workspace. `from`'s stage no longer shows the agent: if nothing is left
  in it, it gets an empty agent tab. So the agent and its tab are only ever in
  one workspace, and after a reload the saved stages put the tab there again.
- **The window follows only if the person is focused on that agent**: when
  the event came, the selected workspace was `from` *and* a tab bound to the
  agent was the visible tab of some pane (`agentInFront`,
  features/agents/show.ts), and at the end of the wait both still hold (the
  same workspace selected, no other tab brought to the front). Then it
  selects the new workspace with the agent's tab in front, and the toast
  "<Harness> opened <branch>" has no button.
- **Otherwise** (another workspace selected, another tab in front, the person
  switched during the wait): the selection stays, as the person may be typing
  there. The tab still moves, and the toast has a **Show** button, which
  selects the new workspace (opening its repository if another one is on
  screen) and brings the agent's tab to the front there (`showAgentTab`).
- **Several worktrees within the wait** (a swarm, which the daemon answers by
  taking the agent back home), or the agent's home is no longer the new
  worktree by then: nothing moves, and each worktree gets its toast with Show.
- **The agent did not move** (`moved` false, or an older daemon): nothing
  moves, the toast has Show at once, and Show selects the workspace only: no
  tab there is bound to an agent that is not there.

A pop-out never picks a workspace nor moves a tab: it follows the first
window.

The toast names the harness as the sidebar does: a provider of the user's own
by its name from `GET /api/agents/providers`, not by its id.

**The tab keeps its agent until it has moved.** An agent tab lets go of an
agent that is not its workspace's, and the lists say the agent moved before
the wait is over. So when an agent's home changes, whichever of the list and
the event says so first, the agent stays on show in the workspace it left
(`staying` in `useAgentData`, read with `staysIn`) for the tab bound to it
there, also while that stage is parked because the person switched away. The
hold ends when the tabs have moved or the window decided they do not
(`release`), and after `STAY_MS` (6 s) at the latest. A moved tab is bound to
the agent again in any case.

### Workspaces without a worktree (drafts)

The **+** beside the sidebar's "Workspaces" heading (and the command
`workspace.draft`, "New workspace without a name") adds a draft: a row with an
empty name field and "no worktree yet", selected, with an empty chat in front.
**Nothing is created**: no branch, no folder, no request to the daemon. A
draft is this window's own and is not saved: it is gone after a reload.

- A draft is a `Workspace` with `draft: { chats }`, id `draft:<n>`, `name`
  and `branch` `DRAFT_LABEL` ("New workspace") and no `worktrees`, listed
  after the other workspaces. Its
  `path` is the repository's main worktree, so a terminal opened there, the
  Files tab and `useShell().activeWorktree` have somewhere real to be. The
  path does not say which of the two is selected: `workspaceId` does. Code
  that compares the selection with a path should compare the selected
  workspace's `path`, not its id.
- **Its chat.** Only the chats started in a draft are its chats (an agent tab
  there is an empty chat, whatever runs in the main worktree). The first
  message starts the chat in the main worktree with `make_worktree: true`
  (docs/features/agents.md): the daemon asks the agent, with that message, to
  create a worktree for the work on a branch it names, and to work there. The
  draft's row says what that agent is doing.
- **No terminal agent.** An agent that runs in a terminal cannot be asked to
  make a worktree, so a draft never has one: the main worktree's do not show
  in it, and its agent tab does not start one, but says to name the workspace
  first.
- **The agent creates the worktree**: the draft becomes the workspace that
  holds that worktree (the daemon starts one for a draft's first worktree, as
  its chat runs in main), with that worktree current, under the branch the
  agent chose, with the chat still in its tab. Its tabs have no `wt` of their
  own until then (a draft has no worktree), so they work in that one. The store does
  this from the daemon's lists, whichever says so first: the chat's `home`
  (else, on an older daemon, the first of its `spawned`), or the worktree
  `agents`/`worktree_spawned` named for a chat of the draft
  (`draftWorktreeAnnounced`), as soon as the list of worktrees holds it as a
  workspace. So a missed event or a late list does not leave a draft beside
  the worktree its agent made. The event is what says "<Harness> opened
  <branch>" as a toast; if another workspace is selected the selection stays
  and the toast has **Show**. Only the first worktree of that chat is the
  draft's, in the order they were announced; later ones follow "When an agent
  creates a worktree" above, and the chat's home is then the workspace the
  draft became, until the daemon says it moved into another one.
- **The user names it** (Enter in the row's field, or leaving the field;
  spaces become dashes): `nameDraft` (features/sidebar/actions.ts) creates the
  worktree for that branch with `createWorktree`, as "New workspace" does, and
  the draft becomes that workspace. Chats that already began in the draft are
  handed the worktree (`POST /api/agents/chats/{id}/worktrees`): they show in
  the new workspace, and the agent is told with its next message to work
  there. A name git refuses is said under the field and the draft stays.
- **Close** on the row discards the draft without asking: there is nothing to
  delete, and nothing open is lost. Its terminals, pages, files and chats
  move to the main workspace (`discardDraft`); only an agent tab nobody asked
  anything in goes. Escape in the field clears the name.
- **While another repository is on screen** a draft and what is open in it
  wait (in memory, by this window): they are back when its repository shows
  again. If the draft's repository leaves the daemon's list meanwhile, the
  draft goes and `onTabsDropped(handler)` (`store.ts`) says which tabs went
  with it: the terminal feature ends their shells. After the window changes
  daemon (`forgetDaemon`) nothing is said: the shells are the other daemon's.
- **To leave a draft for the main worktree by path** call
  `selectWorktree(path)` (`store.ts`): `setActiveWorktree(mainPath)` changes
  nothing while a draft is selected, since the draft has that path. The
  Worktrees panel uses it. (A pop-out window still goes through
  `setActiveWorktree`, so from there the draft stays selected.)
- The main workspace does not list a draft's chat, though its agent runs on
  the main worktree's path until it has a worktree: a chat belongs to one
  workspace (`chatsOf`). A discarded draft's chat is the main workspace's,
  and so is the tab that showed it.

### How this relates to `useShell`

`useShell` (`app/store.ts`) is unchanged and still what pop-out windows,
widgets and the existing panels read. `useWorkspace` keeps three of its fields
in step, in both directions:

- `activeWorktree` ⇄ the selected workspace's path. Setting it from anywhere
  (another window, the Worktrees settings page) selects that workspace, and
  opens its repository if another one was open. A path the daemon has not
  listed yet is one more workspace of the open repository until the list
  says where it belongs; with no confirmed repository open (or for a path
  known as another repository) it opens a *provisional* repository holding
  just that worktree.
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
  Label?: ComponentType<TabLabelProps>; // { tab, active }: replaces icon + title in the tab; may hold buttons
}
```

| Kind | File | Owner | Now |
|---|---|---|---|
| `agent` | `features/agents/tab.tsx` | agent / chat PR | **Real.** `AgentView.tsx`: one chat per tab (`tab.ref` = the daemon's chat id, or a terminal agent session's id; an agent belongs to one workspace, see "Which workspace an agent belongs to"), transcript, text bar, status pills, approvals; a provider without a chat shows its terminal (`TerminalEmbed`). `Label` = status dot + the agent's mark + the model it is on (`runningModel`: what its CLI reports; what was asked for until then; else `Default`), on every agent tab, in front or not; the harness's name is not written on the tab (the mark stands for it; it is said to a screen reader, `.ag-tab-mark > .sr-only`, and in the tooltip). A name the user typed comes before the model (`.st-tab-title[data-named]`), which is then dimmer. The tab in front has the model menu's button ("Change model") right after the model. Then the chat's title when it says more than the harness (`.ag-tab-chat`: plain text, dimmer). In a narrow strip the title gives way first, then the worktree chip, then the model, each with an ellipsis; under 340px the title and the chip go, under 260px the model after a typed name goes (the name stays), and under 170px the status, the mark and the arrow are left. The tooltip has it all: "<harness>: <title>" (with a typed name, "<name>: <title>" and "Agent: <harness>"), the model and the worktree. The sidebar's Agents rows show the same dot, mark, model and title. `/resume` in the text bar (or the command "Show chat history") lists the workspace's chats to open, rename or delete one, and `/rename <title>` renames the tab's chat. The selector on the text bar (`.ag-sel`, "Agent model: <harness>, <model>") shows the same mark, harness and model as the tab; it is there when the agent has the whole stage (one pane, with or without a tab strip; `data-sel` on `.ag-root`), not in a pane beside others nor on a phone, and opens the same menu, which opens beside the button pressed (`menuFrom` in `agentData.ts`: up from the selector, down under the tab). The model menu (`ModelMenu.tsx`, `role="menu"`, "Agent model") has one section per entry of `GET /api/agents/models` (the providers that are installed and not signed out): the provider's name as a heading, a `Default` row (with the default's model name when the daemon knows it), then one row per model the CLI lists. The checked row is the tab's provider and model. Nothing to list: "No agents available" and a row that opens Settings > Accounts. The menu scrolls when it is long and the headings stay at the top. Picking a model of the provider a running chat has changes that chat's model in place (`POST /api/agents/chats/{id}/model`; the pick goes back and the error shows if that fails); on a chat that has ended, or with no chat, it is kept for the tab's next chat (`startChat` and `startSession` take `model`). Picking a model of another provider gives the tab a new, empty chat. Rows other than the checked one are off while a turn runs. A terminal agent that runs shows the model it started with. The pick is kept per tab (`picked`, `pickedModel` in `agentData.ts`) and the last one in localStorage (`agents.harness`, `agents.model`); a remembered model the provider no longer lists is `Default`. A daemon from before models answers 404: the sections are then the installed, not signed-out providers of `GET /api/agents/providers`, each with `Default` only. See docs/features/agents.md, "UI". |
| `term` | `features/terminal/tab.tsx` | terminal PR | **Real.** One tab = one daemon terminal, `ref` = terminal id. A tab opened without a `ref` starts a shell in its own workspace's worktree and sets `ref`. It keeps `title` and `sub` current with `updateTab`, parked or not: the foreground command and the folder ("npm run dev" / "app"), or the folder and the shell at a prompt ("app" / "zsh"). Closing the tab, or its workspace going away, ends the shell; selecting another workspace does not. Find a terminal's tab with `openTerminalTab(id)`, which looks in every stage. For another terminal tab open `openTab("term", { fresh: true })` or call `newTerminalTab()`; plain `openTab("term")` jumps to an open one. See docs/features/terminal.md. |
| `browser` | `features/browser/tab.tsx` | browser PR | **Real: one tab per page.** `ref` is the page's URL (absent: an empty tab with the caret in its address row), `title` its document title (its host until the page has said one) and `sub` its host (`localhost:3000`); all three follow the page as it navigates (`updateTab`), so they are saved with the layout. Any number of browser tabs, in any panes. See "Browser tabs" below. |
| `draw` | `features/diagrams/tab.tsx` | diagrams PR | Real: one tab browses its workspace's diagrams (list, header, banner, zoom strip around Excalidraw): the workspace whose stage holds the tab, so a hidden tab does not follow the selection. `ref` = `diagrams/<name>.excalidraw`, the diagram it shows, and `title` that diagram's name, both kept up to date by the view. `openDiagram(path)` in `features/diagrams/ref.ts` points the tab at a file. docs/features/diagrams.md. |
| `editor` | `features/editor/tab.tsx` | editor PR | **Real.** One tab per file; `ref` names the file (see "Editor tabs" below); `title` is the file's name and `sub` its folder ("Untitled" for a buffer with no file), for the sidebar. No tree: that is the Files tab. |

Facts a `View` can rely on:

- It is mounted once per tab and stays mounted, hidden with `visibility`
  (so it keeps its size), until the tab closes. Moving the tab to another
  pane, changing the layout or selecting another workspace does not remount
  it (the view lives in its own host element,
  `.st-view[data-tab][data-kind]`, which panes adopt).
- `visible` is false while another tab is in front, the welcome screen
  covers the stage, or another workspace is selected (the tab's stage is
  parked); `focused` is `visible` and in the focused pane.
- While its stage is parked the view still renders: it reads its workspace
  with `tabWorkspace(state, tab)`, not the selected one.
- The host is `position: absolute; inset: 0; overflow: auto` inside the pane
  body (`.st-body`, radius 14, `--surf`; transparent with no padding for a
  solo agent pane, which sits directly on the stage with the Environment tray
  floating over its top-right corner: 248px wide, 16px from the window's
  edge, as tall as its content.
  A view keeps what it shows clear of it; the agent's transcript wraps around
  it, see features/agents.md).

**The wrapped panels are singletons**: each still keeps all its own terminals
/ browser tabs / files inside one panel and registers its commands once.
Until a kind's owner makes its `View` per-tab (driven by `tab.ref`), open at
most one tab of that kind (which is what `openTab(kind)` without `ref` does).
The prototype's model — one pane tab per terminal / browser tab, listed in
the sidebar — is the target: give each tab a `ref`, and render titles with
`Label`.

**Close guard.** A kind can be asked before one of its tabs closes:
`setCloseGuard(kind, (tab, paneId) => boolean)` from `app/workspace/store.ts`
(one guard per kind, set at module scope in the kind's `tab.tsx`). `closeTab`
calls it wherever the close came from (the strip's ×, a command, another
feature). Return `true` to let the tab close. Return `false` to keep it: the
guard then asks the user itself (`confirm` from `app/overlays`) and, if they
agree, calls `closeTab(paneId, tabId, true)`. `force` is only for that, and
for closing a tab whose content is already gone. The editor uses it for files
with unsaved changes.

#### Editor tabs (`features/editor/`)

One editor tab is one file. `ref` is `<root>\n<path>`: the root (the
worktree's absolute path on the daemon's machine, no trailing slash; any
folder works), a newline, and the path inside it, `/`-separated. Do not build
it by hand; `features/editor/open.ts` (no editor code in it, cheap to import)
has:

```ts
import { fileRef, openFile, openFileAt, parseFileRef } from "../editor/open";
openFile(workspace.path, "src/app.tsx");   // focuses the file's tab, else opens one (optional 3rd arg: paneId)
openFileAt("/abs/path/on/the/daemon.rs");   // inside the selected worktree: relative to it; else to its folder
fileRef(root, path);                        // the ref, e.g. to find a file's tab
parseFileRef(tab.ref);                      // { root, path } | null
```

`openFile` is `openTab("editor", { ref: fileRef(root, path) })` plus one
thing: an editor tab with no file is used up, unless text was typed into it.
The `workspace:open-file` window event (docs/features/editor.md) still works
and does the same, from any window. An editor tab with no `ref` (the new-tab
menu, `openTab("editor")`) is an untitled buffer beside the worktree's file
tree; saving it names the file and sets the tab's `ref`.

One more `ref` is not a file: `review:<worktree path>` is the review of that
worktree's uncommitted changes (`openReview(worktree)`, `reviewRef`,
`parseReviewRef` in the same module; docs/features/changes.md, "The review
tab"). Its view names the tab "Changes" with `updateTab`. `isUntitled(tab)`
tells an editor tab with nothing in it from both.

The tab's label is the file name (plus the worktree's name for a file outside
the selected one). While the file has unsaved changes the tab's view calls
`setTabDirty(tab.id, true)`, and the strip draws its dot over the close
button; the editor has no rule of its own for it. Closing such a
tab asks first (the close guard). Open documents live in `useEditor`
(`features/editor/store.ts`), keyed `tabId(root, path)`; a file's state
(saved / edited / conflict) can be read there.

#### Browser tabs (`features/browser/`)

One browser tab is one page (docs/features/browser.md). Open one
with `openTab("browser", { fresh: true })` (empty) or `openTab("browser", {
ref: url })` (jumps to the tab already on that URL, else opens one); from
another feature, dispatch `workspace:open-url` as before. The view keeps the
tab in step with its page through `updateTab`: `ref` is the URL, `title` the
page's document title (the host until it is known) and `sub` the host
(`localhost:3000`), which is what the sidebar's Browsers list shows. An empty tab has none of the three (its
label reads "New tab").

In the desktop app the page is a native webview floating over the view's
`.tl-frame`, not DOM. The view hides it while something is drawn over that
rectangle and follows the rectangle through layout animations
(`features/browser/follow.ts`). It notices menus, dialogs and toasts by
selector (`.ws-menu`, `.ov-toast`, `.ov-scrim`, `.palette`, `[role=menu]`,
`[role=dialog]`, `[role=listbox]`, `[role=tooltip]`, `[popover]`) and anything
else by asking the page what is on top at a grid of points. So: **an overlay
over the stage must take pointer events or carry one of those roles**, or a
browser page will cover it; and **a see-through layer over the stage must have
`pointer-events: none`**, or browser pages under it stay hidden.

To add a kind: add it to `TabKind`, `TAB_KINDS` and `KIND_FEATURE` in
`model.ts`, write `features/<feature>/tab.tsx`, and list it in
`tabKinds.ts`. The feature needs a `features/registry.ts` entry with
`area: "main"` (its `Panel` is what `?view=<id>` pop-outs show).

### Sidebar: `features/sidebar/` (owner: sidebar PR)

`SidebarContents.tsx` (no props) + `sidebar.css`. Rendered inside
`.sb-content`, which is always laid out at the tray's width and made `inert`
while the sidebar is a pill. Every item carries `style="--i: n"` for the
staggered rise.

- **Sizes**: Workspaces is the largest list. `nav.sb-lists` is a column as
  tall as the tray; the lists below (`section.sb-tools`) take what their
  rows need, an empty one a shorter heading (`.sb-head-empty`), and
  Workspaces (`section.sb-ws-sec`) takes the rest and scrolls inside it
  (`ul.sb-ws-list`). It takes the rest with few workspaces too, so the
  lists below stand at the tray's end, over the account and settings
  buttons (not in a phone's drawer, where they follow Workspaces). It gives way only down to 55% of the tray, or to its
  own rows when they are fewer (`--sb-ws-need`, measured in
  `SidebarContents.tsx`); past that the tray scrolls as a whole. While
  workspaces are out of sight, `.sb-ws-scroll` carries `data-more-below`
  or `data-more-above` (`scrollHints`): that edge fades into the tray under
  a chevron (`.sb-more`).
- **Workspaces**: one row per `workspaces[]` entry: its name, a subtitle
  (`your checkout` for an idle main, else the marks of its agents and then
  `working 2m | needs you 2m | done 5m | idle`, with `waiting on checks` or
  `merging` in place of `working` while the agent's commands say so
  (`waits`). The line does not name the harness. The marks say it
  (`AgentMarks`): one `AgentLogo` for each harness in `harnesses`, at most
  three, overlapping, the one used last first and on top, so the stack
  changes order as another harness's agent begins a turn. Their names are
  the stack's label and tooltip ("Codex, Claude Code"), from
  `/api/agents/providers`, asked for once a workspace has a harness. The
  time is how long the agent has worked or waited, or how long ago it was
  through: minutes, hours, then days (`3d`); nothing under a minute), the
  status dot (`data-status`), the Mod+n
  hint. The name is the one it was given, else its first worktree's branch
  read as a title (`branchTitle`, `app/workspace/naming.ts`: the part after
  the last slash, dashes and underscores as spaces, a capital first, so
  `feat/pin-and-drag` reads "Pin and drag"; a name with none of those, and
  main's, is shown as it is). It is drawn in the interface's font and the row
  has no icon: the branches are the nested rows, which keep theirs. A
  one-worktree workspace's tooltip has a line "Branch feat/pin-and-drag"
  when the name is not the branch, and the row's button carries the branch
  as `data-branch`. Click selects. A highlight (`li.sb-hl`) slides behind the selected
  row. On hover or focus the dot and hint give way to **Reveal in Finder**
  (only where `canReveal()`, `lib/native.ts`), **Add worktree** (below) and,
  except on main, **Close**: `actions.ts` asks with one `confirm` that lists
  every worktree the workspace holds, deletes each (`removeWorktree`), asks
  once more, for all of them together, before forcing those git refuses
  (`DaemonError.code === "invalid"`, uncommitted changes), says how it went
  in one toast and refreshes the list. What git refused and was not forced
  stays.
- **A workspace with several worktrees** (`workspace.worktrees.length > 1`)
  lists them under its row, in the same item (`.sb-ws-main` is the row,
  `ul.sb-wt-list` the worktrees; `worktreeRows.tsx`): branch, status dot and
  its own pull request badge (`usePull(path)`; the workspace's row then shows
  none). The current worktree (`workspace.path`, where new tabs open) is lit
  (`.sb-cur`, `aria-current`; filled while the workspace is selected). A
  press calls `selectWorktree(path)`: the workspace is selected and that
  worktree becomes current. The highlight covers the whole item and follows
  it as nested rows grow in and collapse out (`usePresence` per list, and a
  `ResizeObserver` on the rows). A one-worktree workspace nests nothing and
  looks as it always did. Each nested row's one hover action is **Remove
  worktree** (a confirm, the same force-once ask, one toast); main's
  worktree has none. A nested row moves to another workspace by dragging
  (below), and for the keyboard the palette has, for the selected
  workspace's current branch while it holds several, "Move <branch> to
  workspace: <name>" (`workspace.moveBranch.<id>`: the other workspaces the
  daemon keeps, never main's) and "Move <branch> to a workspace of its own"
  (`workspace.moveBranch.own`; `moveWorktree`, `workspace: null`).
- **Add worktree** (the workspace row's `+`, not on main): a branch field in
  a nested row; Enter → `createWorktree({ workspace: id })`, waits until it
  is listed, then `selectWorktree` makes it current. A refusal is shown under
  the field; Escape, or leaving it empty, closes it.
- **On a touch-only device** a row has one button, always there, in place of the
  hover actions: "More for <name>", a menu with the pull request's entries,
  Rename, Add a worktree and Close workspace. The Mod+n hint is not shown.
- **Pin**: a pinned workspace has a small pin beside its dot (main from the
  start). The hover action **Pin to the top** / **Unpin** (in the touch
  menu too) calls `pinWorkspace`; the palette has "Pin this workspace to the
  top" / "Unpin this workspace" (`workspace.pin`) for the selected one.
- **Dragging** (`drag.ts`, a pointer layer like the stage's `tabDrag.ts`;
  the decisions are pure functions in `dropGeometry.ts`). With a mouse or a
  pen, after 5px of travel; Escape cancels; a drag selects nothing, and the
  click that ends it is not a click on the row. A copy of the row
  (`.sb-ghost`, on `document.body`) follows the pointer, the item it came
  from is dimmed (`data-dragging`), the row that would take the drop is lit
  (`.sb-ws[data-drop="into"]`) and a line (`.sb-ins`, in `.sb-ws-scroll`)
  shows a place between rows. A finger scrolls the list and drags nothing.
  - **A workspace's row** moves to another place among the pinned ones, or
    among the rest (`placeWorkspace`). For the keyboard: "Move this workspace
    up / down" (`workspace.moveUp`, `workspace.moveDown`).
  - **A branch** (a worktree's row under a workspace of several) dropped on another workspace joins it
    (`moveToWorkspace`); dropped near a row's edge, or under the last row, it
    becomes a workspace of its own, listed there. Main and a draft take none,
    and its own workspace is nowhere to drop it. It is not selected.
  - **An open tab's row** (Terminals, Browsers, Editors, Drawings) dropped on
    another workspace's row moves the tab into that workspace: see "Dragging
    a tab into another workspace" under Stage. For the keyboard: "Move this
    tab to workspace: <name>" (`workspace.takeTab.<id>`), one per workspace
    that would take the tab in front.
- **Rename a workspace**: double-click its row, or F2 on it: the name becomes
  a field (`WorkspaceNameField`). Enter or leaving it keeps the name
  (`renameWorkspace`, then the list is asked again), Escape does not, and an
  empty name, or the title it had from its first worktree's branch typed
  back, is `null`: the title from the branch shows again. Main can be named too.
- **An older daemon** keeps no groups: a workspace's id is then its path
  (`isGroup` in `actions.ts` looks for `main:` / `ws_`). Add worktree, Move
  and Rename are not offered, and Close deletes the one worktree as before.
  A move or rename the daemon refuses (404 `not_found` included) is a toast.
- **A workspace's pull request**: when the branch of a worktree has a pull
  request on GitHub, its row shows a small badge after the subtitle
  (`PullBadge`, features/worktrees/PullBadge.tsx): a mark for the state and
  `#108`. `describePull` (features/worktrees/pulls.ts) decides what it says,
  the most pressing thing first: merged, closed, draft, then for an open one
  conflicts, checks failing, auto-merge on (set to merge by itself), checks
  running, changes requested, checks passing or approved, else open. The mark
  is coloured by that (`data-tone`: `danger`, `busy` = `--pop`, `warn`, `ok`,
  `merged` = `--info`, `muted`, `plain`; auto-merge on is `busy` with the
  ordinary open mark, the merge mark is for merged alone); the number is
  `--text-muted`. The row is a button, so the badge is not one, and it is
  for the eye only (`aria-hidden`): the row's tooltip gains a line ("Pull
  request #108 Title — checks passing"), which is also the row's description,
  the one place a screen reader hears of it (the row's name stays branch and
  status). The hover actions gain **Pull request #108** (first, on main
  too): while it is open a menu (`RowMenu.tsx`) with **Open on
  GitHub**, **Fix failing checks…** and **Address comments…**
  (docs/features/worktrees.md, "Handing it to an agent"); once it is merged or
  closed a button that opens it. Opening shows the page in a browser tab as a
  link in an agent's answer does (`openPull`). The palette has "Open pull request #108: Title"
  (`workspace.openPull`; the title is cut at 80 characters, and left out with
  its colon when empty) while the selected workspace has one. Only an
  `https:` or `http:` address is opened (`pullLink`, any host): with another
  the badge shows, and there is no hover action, no command and, on the
  Worktrees page, no button. The Worktrees page also says which workspace each
  worktree is in (its name, else its first worktree's branch read as a
  title, as in the sidebar) and has a
  **Move to…** select (the other non-main workspaces, and "Own workspace"
  when it shares one); neither shows on an older daemon, for main, or for a
  hidden worktree. A draft shows nothing. The Worktrees settings
  page draws the same badge as a button on each worktree's row ("Open pull
  request #108 Title — checks passing", label and tooltip). Both read one
  shared store (`usePull(path)`, `usePulls()`): one `GET /api/worktrees/pulls`
  for every reader, asked again on `worktrees` events, `connection`/`open`, a
  daemon change, the window coming back, and every 60 seconds while the
  window shows and something reads; nothing is asked while nothing reads.
  `agents`/`finished` and `terminal`/`exited` ask with `fresh=true` (whatever
  ended may have just pushed or opened one), as the Worktrees page's Refresh
  does: the first such event starts a 2 second wait (`PULLS_SETTLE_MS`) and
  every other one in that time shares its one request; in a hidden window
  they ask nothing, and the window coming back then asks with `fresh=true`.
  A failed request keeps the badges, as does an entry that is not a pull
  request (no number, title or address: left out); another daemon drops them
  at once, and an answer from the daemon the window has left is not shown.
  Where GitHub cannot be asked (`unavailable`) or the daemon is older (its
  own 404, `code: "not_found"`; then not asked again until the stream
  reopens, the daemon is switched, Refresh is pressed or ten minutes have
  passed) there is no badge and no message. Any other 404 (a relay's or a
  proxy's page) is a failed request like the rest.
- **Terminals**, **Browsers**, **Editor**, **Drawings**: what is
  open in the selected workspace, one row per tab of that kind in its stage
  (`panes`), so the lists change with the selection. A list with nothing open
  is its heading and `+` only. Click: `activateTab`; `+`: `newTerminalTab()`
  for a terminal, `openTab(kind, { fresh: true })` for the others. Agents are
  not listed here: they are in the Environment tray's Agents tab, with their
  "New agent" button. Only a narrow screen, which has no tray, has an
  **Agents** list too, above Terminals (`useNarrow()`; its `+` is
  `newAgentTab()`). It also has the workspace's agents that have no tab here.
  Kinds that cannot be opened there (`features/offered.ts`) have a list only
  while such a tab is open, without a `+`.
  The row of the tab in front in the focused pane is lit (`.sb-active`,
  `aria-current`).
  - **What a row says**: `tabTitle(tab)` (the name the user typed, else the
    feature's `title`) and, quieter on the right, `sub`. A tab with neither
    shows the kind's `Label` (in `span.sb-tab`; an agent row shows `AgentName`,
    the status dot, the harness's mark and the model as on the tab, because
    the tab's whole `Label` holds a button and a row is one), else its icon and `label`; a drawing falls back
    to its file's name. A typed name wins over all of them.
  - **Close**: on hover or focus a `×` (`.sb-acts > .sb-act-close`, "Close
    <name>") lies over the row's right edge and calls `closeTab`, so a kind's
    close guard still asks. A tab with unsaved changes (`tab.dirty`) shows a
    dot (`.sb-unsaved`) there until then.
  - **Switching workspace swaps the rows at once**: `usePresence(items,
    scope)` with the workspace id as scope neither collapses the old rows nor
    grows the new ones in (`.sb-instant` for a moment, so they do not rise
    either). Closing a row with the keyboard moves the focus to the next row,
    else the one before, else the list's `+`. On a touch screen (`hover:
    none`) the `×` is always shown.
  - **Rename**: double-click a row, or F2 on it: the name becomes a field
    (`RenameField`, app/shell/rename.tsx). Enter or leaving the field keeps
    it (`renameTab`), Escape does not, an empty name goes back to the
    automatic one.
- `rows.tsx`: `usePresence(items)` + `<Row>` keep a removed row in place
  while it collapses (`.sb-leaving`, `ROW_MS`) and grow an added one in
  (`.sb-entering`). The lists are keyed by repository, so switching
  repositories does not animate every row; with no repository the last lists
  stay mounted (hidden, inert) so they can fade as the tray shrinks.
- The heading's **+** ("New workspace") adds a draft, a workspace with no
  name and no worktree: `DraftRow` is its row, a name field instead of a
  branch. See "Workspaces without a worktree" above.
- `NewWorkspace.tsx`: the palette command **New workspace**
  (`workspace.new`): a branch-name field where the palette was →
  `createWorktree` → the new workspace is selected.

The sidebar owner also owns `app/shell/Sidebar.tsx` + `app/shell/sidebar.css`
(the morphing box and the two footer buttons) if the box itself must change.

Between the two footer buttons the open tray shows the **version pill**
(`features/updates/VersionPill.tsx`, `v0.0p-a`): the Mac app only, and never in
the small pill, where it is `inert` and faded out. It opens Settings > Updates.
See docs/features/updates-ui.md.

### Welcome: `features/welcome/` (owner: sidebar / welcome PR)

`Welcome.tsx` (no props) + `welcome.css`. Always mounted in `.shell-welcome`;
hidden by `.shell[data-welcome="hidden"]` (fade + scale, in `welcome.css`).
The prompt is in the middle of the panel and the app's mark (`AppMark`, 64 px)
under it. A click on the mark (`Logo.tsx`) plays one of six short animations,
picked at random and never the same twice in a row.
"Open a repository ⌘O" turns into a path field (the daemon may be another
machine, so there is no native folder picker) with the known repositories
under it.

On a narrow screen `Running.tsx` takes the place of that button when there is
something to list: the agents that need an answer (the bell's rows,
`AttentionRows`), the ones that work, the ones that are done (five, then "Show
more"), and the repositories. The top bar has no bell until a repository is
open, so this is where a phone that was just connected sees them.

### Top bar: `features/topbar/` (owner: top bar PR; `Bell.tsx`: attention)

`RepoSwitcher.tsx`, `Bell.tsx` (no props) + `topbar.css`.
The frame (`app/shell/TopBar.tsx`, `app/shell/topbar.css`) places them and
holds the sidebar toggle (left, after the window buttons; not on narrow
screens, which have the drawer button), the daemon status and the
Environment button. The bar gets
`.tb-has-repo` while a repository is open; anything with `.tb-repo-only` (the
toggle, the bell's slot `.tb-bell-slot`) fades and slides in with it and is
`inert` without a repository.

The centre always holds both the "Workspace" label and the switcher (the
hidden one `aria-hidden`, the switcher also `inert`), so they cross-slide. The
switcher keeps the last repository's name while it fades out. Its menu
(`role="menu"`, "Repositories") lists the open repositories (those of `repos`
in `openRepos`) with the one on screen checked (on a narrow screen every known one,
the open ones first), then "Open a repository…" (the
system folder dialog; where there is none, a path field, which Mod+O focuses,
and which offers the repositories that are not open once part of a name or
path is typed) and "Close repository" (to the open repository used before this
one, else the welcome screen). Arrow keys, Home and End
move through it, Escape and Tab close it and hand focus back to the switcher;
it stays mounted for `MENU_LEAVE_MS` after closing (`.tb-closing`) to animate
out. `/ branch` (`.tb-branch`, `.tb-on` while the sidebar is closed) is always
in the DOM; a branch change while it shows fades the old name out and the new
one in (`.tb-swap`). There is no layout menu (the design dropped it).

### Needs attention: `features/attention/` (+ `features/topbar/Bell.tsx`)

Prefix `at-`, styles in `features/attention/attention.css` (not in
`topbar.css`).

- `sync.ts`: `useAttentionSync()`, mounted by the bell (one per workspace
  window, none in pop-outs). It is the window's one `watchChats`, and reads
  the terminal agents again on each `agents` event: it keeps
  `useAttention` current, calls `useWorkspace.syncChats`, and raises a system
  notification when a request appears that nobody is looking at
  (`isLookingAt(chat)`: the window is in front and the selected workspace is
  the chat's, by `chatsOf`, so a draft and the main worktree it stands on are
  told apart).
- `store.ts`: `useAttention` (`chats`: every chat session on the daemon;
  `sessions`: every agent in a terminal; `names`; `loaded`),
  `attentionItems(chats, sessions)` (one item per terminal agent whose own
  `report` says it needs the person, which is answered in its terminal, and per unanswered
  permission request or question, all repositories, oldest first; a question
  has nothing to allow or deny there and is answered in the chat), `harnessName(id,
  names?)`, `wants(item)`, `ago(at, now)`. **Pending requests have one source,
  the daemon's chat sessions**: the chat's Allow / Deny card and the
  Environment tray's Agents tab stay consistent with the bell by reading the
  same sessions (`watchChat` / `watchChats`, or `useAttention`), never a copy
  of their own.
- `AttentionList.tsx`: the popover's rows. A row has the whole command, over as
  many lines as it takes, because it can be allowed there. Where it cannot show
  all that is asked (`showsWhole`, `features/agents/whole.ts`: a long command, a
  file's new text, a tool's input, empty lines, a character that does not show),
  it says so and has "Go to workspace" in place of Allow. It names the workspace the chat
  belongs in (`item.home`, the store's `homeOf`). `goToAgent(item)` shows the
  chat that asked: the workspace of the tab that already has it, else the
  draft it was started in, else its home (opening its repository if needed),
  and there `showAgentTab` brings that chat's tab to the front. A home that is
  gone, or is not a workspace (`isWorkspace`), gets the toast "That workspace
  is gone." and nothing is opened.
- `Bell.tsx`: the button, badge and popover; commands `attention.show` ("Show
  what needs your attention") and `attention.next` (`Mod+Shift+J`, "Go to the
  next agent that needs you"). The number is of agents that wait; with none
  waiting, a small dot says that something finished.
- `next.ts`: `goToNextAgent()`: the chats that wait, oldest request first, then
  the unseen ones (`finishedItems`), in every open repository. It keeps what
  was visited, so the round goes on when a chat leaves the list because it was
  looked at, and a new request comes first.
- `seen.ts`: takes the mark off a finished chat (`ChatSession.unseen`) once it
  is looked at: its tab in front in its pane, Settings closed, the window in
  front, and a pointer or key used in the last minute (or as soon as one is).
  The mark is a green dot on the tab, the sidebar's rows and the Environment
  tray's agents (`data-unseen`), and a section of its own in the bell's list,
  where "Clear" takes them all off.

The system notification goes through the notifications feature's
`showNative` in the one window where `announcesNatively()` is true, so it is
said once however many windows are open; see docs/features/notifications.md.

### Environment tray: `features/environment/` (owner: environment PR; one file per tab)

`index.ts` exports `trayTabs: TrayTabDef[]` (`{ id, label, Body, Badge? }`).
Every `Body` stays mounted (so a page can slide out) and gets
`{ active }`: true while its tab shows and the tray is on screen. The
container (`app/shell/EnvTray.tsx`, `app/shell/tray.css`: tray, tab row,
travelling indicator `.env-ind` with the curved joins, `.env-panel` whose
height animates between tabs, `.env-page`s) belongs to the environment owner
too, and mounts `useEnvFeed(shown)`.

- `data.ts`: the `useEnv` store (`changes` by worktree path, `chats`,
  `sessions`, `providers`) and its feed: `watchChats`, `/api/agents/sessions`
  on `agents` events, and `/api/changes` for the tray's worktree while the
  tray shows (docs/features/changes.md says when). Only the newest request
  for the sessions counts, so a late answer never drops an agent that just
  started. `agentRows(state, workspace)` and `busyCount(rows)` are what the
  Agents tab and its badge show: the agents of the selected workspace
  (`agentsOf`), each in its one home: the chats first, the one started last
  at the top (by start, not by last change, so a row does not jump while
  its agent works), then the terminal agents. A chat's row says its title,
  then its harness (`AgentRow.title`; null, and the harness alone, when the
  title is empty or only repeats the harness, and for a terminal agent). A worktree lists the chats and terminal
  agents that belong in it, not those that merely created it; a workspace with
  no worktree yet (a draft) lists only the chats started in it, and the main
  workspace does not list a draft's chat. In a workspace of several worktrees
  each row also names the branch its agent works in (`AgentRow.worktree`:
  the branch of its home; null in a workspace of one).
  A terminal agent's row says "Terminal", so it is not taken for a chat of the
  same harness. A chat its tab left because another harness was picked has
  ended, but stays listed (`features/agents/leftChats.ts`, kept in
  localStorage) until its X, or until the tab that shows it again is closed.
  Each row has an X (`Close <title>, <harness>`, shown on hover, on focus,
  on the row of the tab in front, and always on a touch screen):
  `closeAgent(row)` closes the agent's tabs in the workspace on screen, as
  the tab's own X does (an idle chat then stops, `features/agents/closed.ts`;
  a stage left empty gets a fresh agent tab). An agent that no tab shows
  (its tab was closed while it worked) is stopped instead: a chat with
  `POST /api/agents/chats/{id}/stop` (it stays in `/resume`), a terminal
  agent by ending its terminal's process (the terminal stays).
  `trayWorktree(state)` / `useTrayWorktree()`: **the worktree the Files and
  Changes tabs show**, the one the focused tab works in (`tabRoot`) while it
  is one of the selected workspace's, else the workspace's current one.
- `FilesTab.tsx`: the tray worktree's tree (`/api/fs/tree`, a folder
  listed when first opened, listed again when files appear or go), change dots
  from `changeMarks` (amber; green for a new file; a folder's dot shows while
  it is closed). A click calls `openFile(worktree, path)`:
  `openTab("editor", { ref: path, wt: worktree })` with the worktree-relative path, and the
  `workspace:open-file` event with the absolute path for the editor panel
  that still keeps its own open files (docs/features/editor.md). The row of
  the file the editor in front shows (`tab.ref`) is marked. Files dropped on
  it are added to the worktree (docs/features/editor.md, "Adding files").
- `AgentsTab.tsx`: the selected workspace's current chats (alive or asleep, working or waiting, or shown in an open agent tab: an ended chat is history and is in the agent tab's resume list; provider name, status dot,
  "Needs you" / "Failed"), each with its sub-agents beneath (a button each:
  it shows the agent's tab and that sub-agent in it, `showSubagent`,
  docs/features/agents.md "A sub-agent's view") and, while it
  waits, what it asks for with Allow / Deny (`answerPermission`), or "Show in
  chat" in place of Allow by the bell's rule (`showsWhole`); then agents
  run in a terminal as plain rows. A click shows the agent tab whose `ref` is
  the session id, else the workspace's agent tab, else opens one. `AgentsBadge`
  counts the agents working or waiting.
- `ChangesTab.tsx`: see docs/features/changes.md. **Review changes** opens
  the worktree's review tab (`openReview`, above).
- `motion.tsx`: `Fold` (a block that animates its height), `useLingering`
  (rows that stay for their fold when they leave), `Tick` (text that ticks
  when it changes). `env.css` has the timing.

### Stage: `app/shell/Stage.tsx`, `TabStrip.tsx`, `tabDrag.ts`, `workspaceDrop.ts`, `stageGeometry.ts`, `stage.css` (owner: stage PR)

Panes are absolutely positioned by `paneRects(tree)` in %, keyed by pane id
(`data-pane`), with `data-edge-*`, `data-kind`, `.st-solo`, `.st-multi`,
`.st-focused`, `.st-first-active`. A pane that lost its last tab stays for
200ms as `.st-leaving` (inert, holding no views) while it fades.

There is one `.st-panes` layer per workspace that has a stage, keyed by
`stageKey(workspaceId)` (`store.ts`: the workspace's id, except that a stage
keeps the key it had when its draft gets a worktree or a repository adopts
the stage shown before it was known, so the layer is never remounted) and
kept in the order they first appeared. The selected one is
on screen, with the `.st-handles` of its splits; the others are
`.st-panes.st-parked` (hidden, inert, `aria-hidden`): the same panes at the
same rects, each with an empty `.st-strip` in place of its tab strip, so the
views keep their size. Tab drags and split handles see the shown layer only.

The strip (`.st-strip`) holds the row of tabs (`.st-tabs[role=tablist]`) and,
right after it, the `+` (`.st-add`). With more tabs than fit the row scrolls;
the `+` stays at the strip's end and never lies on a tab. The row holds one
`.st-hl` (the highlight that slides under the active tab and joins it to the
body), the tabs and the insertion marker (`.st-mark`):

```
.st-tab[data-tab][data-kind]  (+ .st-active .st-first .st-dirty; data-leaving while it closes up)
├─ div.st-tab-main[role=tab][tabindex=0]   the kind's Label, else icon + title
│  └─ span.st-tab-wt                       the worktree chip, see below
└─ button.st-tab-btn.st-tab-x              "Close <title> tab"
```

**The worktree chip**: while the tab's workspace holds more than one
worktree, `.st-tab-wt` after the label says which one the tab works in
(`useTabWorktree(tab)`: the branch of `tabRoot`), shortened to the branch's
last part ("feat/login" → "login"); the tab's tooltip (`title` on
`.st-tab-main`) is "<title> · <branch>" in full. Not drawn while the name is
being typed, nor in a workspace of one worktree.

`.st-tab-main` is a `div`, not a button, so a kind's `Label` may hold
buttons of its own (the agent tab's model menu): a press on any `button`,
`a`, `input` or `[role=menu]` inside a tab neither drags it nor is swallowed.
Without a `Label` the title is `tab.title`, else the file name of an editor
tab's `ref`, else the kind's `label`. **Renaming**: a double-click on the
tab's name, or F2 on the focused tab, puts a field (`.st-tab-name`) in place
of the label, whatever the kind: the strip draws it, so a kind's `Label` does
not have to know. `app/shell/rename.tsx` has `startRename(tabId, place?)`
(`"strip"`, or `"sidebar"` for the tab's sidebar row: the default when the
pane is alone and has no strip; the sidebar is opened for it. A lone agent has
no row there in a wide window, so its strip comes out while its name is typed:
`useNamingInStrip`, Stage.tsx), `useIsRenaming`
and the field. What is typed is kept in `useRenaming().draft`: if the field
goes away without a blur (another workspace is selected, the pane is left
alone) the name is kept and the rename is over. The commands "Rename tab" (`shell.renameTab`) and "Reset tab
name" (`shell.resetTabName`) act on the tab in front. A kind with its own
`Label` must print `tabTitle(tab)` for a typed name to show in the strip. `tab.dirty` (set with
`setTabDirty(tabId, dirty)`, not remembered) shows a dot in place of the
close x. Enter/Space show a tab, Left/Right move between tabs.

The `+` opens the new-tab menu (hung from the pane, under the `+`; arrow
keys, Escape): the kinds of `tabKinds` that `features/offered.ts` allows here
(on a phone, agents and terminals), Agent first. Agent always opens a new
agent tab for the selected workspace (`newAgentTab(paneId)`, as the Environment
tray's "New agent" and `Mod+N` do); Terminal and Editor always open a new
tab (`openTab(kind, { fresh: true })`); the other kinds jump to their open tab,
because their panels are still shared. **A kind that becomes one-thing-per-tab
adds itself to `PER_TAB` in `TabStrip.tsx`.**

Dragging a tab (`tabDrag.ts`, after 5px of travel; Escape cancels): along a
strip reorders it (`moveTab` with an index; the pane keeps showing the tab it
showed), onto another pane's strip or the middle of its body moves it, onto
the outer 28% of a body splits that pane on that side (`splitPane`). While
it lasts the stage has `.st-dnd` (views take no pointer events), a copy of
the tab (`.st-ghost`) follows the pointer, `.st-drop` shows the body zone and
the strip's tabs part around `.st-mark`. The decisions are pure functions in
`stageGeometry.ts` (`hitTest`, `stripIndex`, `zoneBox`, `stripGap`,
`applyDrop`, `dragRatio`, `keepLeaving`); the pointer layer only measures
and draws, and sets nothing on a tab but inline styles and `data-*`
(`data-src`, `data-anim`, `data-shift`). No view is remounted by any of it
(`Stage.test.tsx` proves it).

**Dragging a tab into another workspace** (`app/shell/workspaceDrop.ts`,
shared by this drag and the sidebar's): over the sidebar, the workspace row
under the pointer is lit (`.sb-ws-list > .sb-ws[data-ws]` is the contract
with the sidebar; `data-drop="into"`), and a drop there calls
`dropTabOnWorkspace`: `moveTabToWorkspace(tabId, workspaceId, { keepRoot:
true })`, so the tab keeps its id, its view and the folder it works in, and a
toast says where it went, with **Show** (`showTab`). The selection does not
change. The tab's own workspace takes nothing, and **an agent's tab is not
taken**: an agent belongs to the workspace of its home worktree, and its tab
goes where it goes. Past the stage's edge the ghost is moved to
`document.body` (`.st-ghost-out`, fixed), because the stage clips. So a tab
alone in its stage can be dragged too, when a workspace would take it: from
its sidebar row, as a lone tab has no strip.

One handle per split (`button.st-handle[data-axis]`, 4×44 / 44×4) drags
`setSplitRatio` by the pointer's travel and moves by 0.02 with the arrow
keys along its axis; ratios clamp to 0.2–0.8. Everything draggable also has
a keyboard path: `Mod+\` toggles side by side, "Move this tab to a new pane
on the right / below", "Layout: …" for the presets.

Scripted motion (tabs growing in and out, the ghost's landing, the
highlight following a tab) is skipped under `prefers-reduced-motion` and
where the engine has no Web Animations (jsdom): then nothing lingers.

### Overlays: `app/overlays/` (shared)

```ts
import { toast, confirm } from "../../app/overlays";
const id = toast("Opened ~/code/app in Finder", { duration? });   // ms, default TOAST_MS
toast("Claude Code opened feat/login", { action: { label: "Show", run } }); // one button on the toast
const ok = await confirm({ title, body?, confirmLabel?, cancelLabel?, danger? }); // Promise<boolean>
```

`<Overlays />` is mounted by the shell (`.ov-*` in `overlays.css`).

Toasts stack at the bottom, oldest on top, at most `MAX_TOASTS` (a newer one
pushes the oldest out). A toast goes after its duration or when clicked
(`dismissToast(id)`): it is marked `leaving`, collapses for `TOAST_LEAVE_MS`,
then leaves the store.

One confirm at a time; Escape, Cancel, a press on the scrim or a second
`confirm()` resolve the first as `false`. The dialog stays in the DOM (`inert`
and `aria-hidden` while closed, `.ov-open` while open) so it animates both
ways. Focus starts on the confirm button, or on Cancel when `danger`; Tab
stays inside; focus returns to where it was on close (`useCover`, below).

### Covers: `app/covers.ts` (shared)

Whatever covers a view must take the keyboard from it: what was typed over a
terminal ran in it. A new dialog, menu or full-window screen calls one hook:

```tsx
useCover("dialog", open, element);
```

| Kind | Used by | What it makes `inert` |
|---|---|---|
| `dialog` | `confirm()`, New workspace, a picture shown large, the connect screen, a pairing link | all of `.shell-behind`: the top bar, stage, sidebar, tray and Settings |
| `palette` | the command palette | the same; keys that change what it lists still work |
| `settings` | Settings | the stage, the welcome screen, the sidebar, the tray |
| `drawer` | the phone's sidebar | the stage and the welcome screen |
| `opening` | the loader while a repository opens | the stage and the welcome screen |
| `menu` | the bell's list, the repository menu, the Environment dropped down | nothing: a press outside closes it |

- When it opens, the focus moves to the element, unless a field inside took it.
- What is behind stays mounted and goes on updating: a terminal's output and
  an agent's answer arrive as before. Nothing is unmounted or paused.
- When it closes, the focus goes back to what had it. If that is gone, or
  nothing had it, it goes to the terminal, text bar or editor in front (not on
  a touch screen, where that would bring the keyboard up). Something that took
  the focus as the cover closed keeps it.
- Covers stack. Escape is for the one on top (`topCover()`); one that closes
  under another leaves the way back to the view. `opening` is always at the
  bottom, as it is drawn: a repository that opens behind Settings takes nothing
  from it.
- App shortcuts that act on what is hidden do nothing: see "Shortcuts" in
  docs/features/commands.md.
- Text that loses the focus loses the selection too: WebKit types into the
  selected text of an editor even while a button has the focus.

A small menu that opens at its own button and moves the focus in and out itself
(a tab's **+**, the model menu, a row's pull request menu) needs none of this.

### Views loaded on demand: `app/ui/lazyView.tsx` (shared)

A view with a large library in it (the terminal, the diagram editor) is fetched
when it is first shown. That request can fail, and an error in React's root
takes the whole window away. So never use `React.lazy` directly:

```tsx
const clock = lazySource<ClockProps>("The clock", () => import("./Clock").then((m) => m.Clock));
<Lazy source={clock} props={{ zone }} fallback={<Loader label="Loading…" fill />} />
```

In place of a view that did not load, or stopped with an error, it says so and
offers "Try again". If that does not help the button becomes "Reload window":
WebKit remembers for as long as the page lives that a file failed, when it was
one the view's code imports, and no request for it is made again.

### Loading states: `app/ui/Loader.tsx`, `loader.css` (shared)

The app has one loader. Anything that makes a person wait shows it, never a
line of grey text on its own and never a stock spinner. The mark is drawn from
the app icon (`design/loaders/`): the frog and its golden-cut boxes, as inline
SVG that CSS alone animates, so it keeps moving while the JS thread is busy.

```tsx
<Loader size="inline|block|stage" variant? label="Loading agents…" hideLabel? immediate? fill? className? />
<LoaderMark size? variant? />   // the mark alone, aria-hidden
```

| Size | Mark | Use it for |
|---|---|---|
| `inline` | 14px, **boxes**, label beside it | A line in a list, a row or a settings panel that has not loaded ("Loading…", "Checking installed agents…"). It takes the text colour and size of where it sits. |
| `block` | 24px, **froak**, label under it | A pane or tab whose content has not come: a file opening, a terminal starting, a chat's transcript. Add `fill` to centre it in the nearest positioned ancestor. |
| `stage` | 40px, **peek**, label under it | A wait that takes over the main stage. Only opening a repository does today ("Opening solid-succotash…", `useRepoOpening`). |

There are four drawings. Each size has its own; `variant` names another.

| Variant | What moves | Loop | Smallest size |
|---|---|---|---|
| `boxes` | The four boxes light up one after another, largest first | 1.6s | 14px |
| `froak` | The frog's face: the pupils glance from side to side and the eyes blink | 3.2s | 14px |
| `peek` | The frog rises from behind the big box, waits, and sinks | 2.6s | 24px |
| `blink` | The frog behind the big box looks left, blinks, and looks right | 3.2s | 24px |

Rules:

- **Label**: always give one, a sentence that says what is being waited for
  and ends in "…" ("Opening main.rs…", not "Please wait"). It is the status
  text for screen readers (`role="status"`, `aria-live="polite"`) and what
  tests query; `hideLabel` keeps it for screen readers only.
- **Delay**: the loader is invisible for its first 150ms and then fades in, so
  an answer that comes quickly never flashes one. Do not add timers of your
  own. `immediate` skips the delay; use it only inside something that already
  waited (the stage overlay does).
- **Busy buttons** keep their busy word as the label ("Opening", "Creating…")
  and put `<LoaderMark />` in front of it. A button is not a status region, so
  it gets the mark, not a `Loader`.
- **No layout shift**: the mark's box has a fixed size and only transforms and
  opacity move. Reduced motion leaves the mark drawn and still: all boxes
  lit, the frog up with its eyes open.
- **Colour**: the boxes are `currentColor`, so style the text around them, not
  the mark; at `block` and `stage` the smallest box is blush. The frog has the
  icon's colours, for the dark and the light scheme (`--ws-loader-frog`,
  `-white`, `-ink`, `-face`, `-big` in `loader.css`): bone (`--accent`) on
  dark, `--text` on light, behind a blush box. At `inline` the frog is
  `currentColor` too.
- The browser tab keeps its own loading bar (`tl-load`): a page load is
  progress along the address row, as in the prototype.

### The app's mark: `app/ui/AppMark.tsx`, `app-mark.css` (shared)

The icon from `design/icon/` as a component: a frog looking over the largest
of four boxes cut by the golden ratio. It has no letters, and no name is
written next to it.

```tsx
<AppMark size={64} tile? title? className? />
```

- **Size**: `size` is the width and height in px (64 by default). At 32 px and
  below the two smallest boxes are drawn as one, as in the `-small` icon files.
- **Tile**: without `tile` the frog and the boxes sit straight on the surface;
  this is what the app's own screens use. `tile` draws the rounded square of
  the app icon behind them, for a place where the mark stands for the app
  among other apps.
- **Colour**: the icon's six colours (the table in `design/icon/README.md`)
  are custom properties on `.ws-mark`, `--ws-mark-tile`, `-box`, `-big`,
  `-frog`, `-eye` and `-pupil`. The dark drawing goes with the dark scheme and
  the light one with the light scheme (`prefers-color-scheme`, as in
  `tokens.css`). They are the icon's own colours, not theme tokens.
- **Screen readers**: decoration by default (`aria-hidden`). Give `title` only
  where the mark stands alone with no text that says the same; it then is an
  image with that name.
- The SVG is inline and has no `id`s, so any number can be on a page. The frog
  is cut short of the big box in the path itself, where the icon files paint a
  stroke in the tile's colour, so the gap shows the surface behind it.

Where it is shown:

| Place | Size | File |
|---|---|---|
| Welcome screen, under "Open a repository" and under the path field; a click animates it | 64 px | `features/welcome/Logo.tsx` (`.wl-logo`) |
| Connect screen ("Connect to your machine" and its other headings), over the heading | 56 px | `features/mobile/ConnectScreen.tsx` (`.connect-mark`) |
| Pairing prompt ("Connect to this machine?"), over the heading | 56 px | `features/mobile/PairScreen.tsx` (`.connect-mark`) |

The list of what is running on a narrow screen (`Running.tsx`) and Settings →
Connection do not show it: they are working screens, not the app introducing
itself.

### Menus

`app/shell/useDismiss.ts`: `useDismiss(open, close, ref)` closes a popover on
Escape and on a press outside. Use `.ws-menu` / `.ws-menu-item`.

## Prototype modules → app files

| Prototype | Prefix | App files | Animations done | Left for the owner |
|---|---|---|---|---|
| `core.js`, `base.css` | `ws-` | `app/workspace/*`, `app/tokens.css`, `app/shell.css`, `app/App.tsx` | Reduced-motion rule; `ws-*` keyframes | — (no agent simulation: real data) |
| `sidebar.*` | `sb-` | `app/shell/Sidebar.tsx`, `app/shell/sidebar.css`, `features/sidebar/*`, `features/welcome/*` (`wl-`) | Pill ⇄ tray grow; footer buttons travel; rows rise in staggered (also on first open, via `@starting-style`); welcome fades/scales out; status dot pulse; sliding selection highlight (`.sb-hl`), glued to its row while others collapse; row enter/leave collapse; hover actions slide in over the dot and hint | — |
| `topbar.*` | `tb-` | `app/shell/TopBar.tsx`, `app/shell/topbar.css`, `features/topbar/*` | Label ⇄ switcher cross-slide; repo-only controls fade/slide in; `/ branch` slides in and out; branch name swap; repository menu opens and closes | — (bell shake, badge pop, attention popover and its collapsing rows: `features/attention`, prefix `at-`) |
| toasts, confirm (in `topbar.*`) | `ov-` | `app/overlays/*` | Toast enter and collapse out; modal and scrim in and out | — |
| `stage.*` | `st-` | `app/shell/Stage.tsx`, `TabStrip.tsx`, `tabDrag.ts`, `stageGeometry.ts`, `stage.css` | Stage edge slides with the sidebar; panes glide to their new rectangles, fade in and fade out; strip grows in/out for solo; body radius/background; tab views crossfade; strip clears the tray; sliding tab highlight with the curved joins; tabs grow in and out; tab drag (lift, ghost, drop zones, strip gap and marker, landing); handle hover/drag/keyboard | A closed tab's view fading out (`.st-gone`): the view unmounts with its tab |
| `agent.*` | `ag-` | `features/agents/tab.tsx`, `AgentView.tsx`, `Transcript.tsx`, `ModelMenu.tsx`, `TerminalAgent.tsx`, `Markdown.tsx`, `agentData.ts`, `agent.css`; pills: `features/statusline` | Rows rise in; verb swap; live dot and ellipsis; thinking dots; approval card collapsing to its summary; chat fading in when the tab moves to another workspace; send ⇄ stop; selector tab folding away in a pane beside others; model menu in and out; foot clearing the sidebar pill | The old chat fading out under the new one (it is replaced at once); an attach button (the chat API takes text only) |
| `env.*` | `env-` | `app/shell/EnvTray.tsx`, `app/shell/tray.css`, `features/environment/*` | Tray slides in/out; travelling tab indicator; height animation between tabs; pages slide past each other; folds (folders, rows arriving and leaving, sub-agents, diffs); badge and count ticks; change dots | — |
| `tools.*` (terminal) | `tl-` | `features/terminal/*` | View fades in; cursor blinks (xterm's own) | Lines fading in one by one and the typed-command replay: the prototype's fake output, not for a real terminal |
| `tools.*` (browser) | `tl-` | `features/browser/*` (`BrowserView.tsx`, `browser.css`) | View fades in; loading bar (`tl-load`, as transitions: a real load has no fixed length); page rises in (`tl-page`) and dims while loading (both iframe mode only: a native webview is not DOM); reload icon turns (`tl-rot`); address row focus ring | The "Reloaded" chip (needs a hot-reload signal from a dev server) |
| `editor.*` | `ed-` | `features/editor/*` (`EditorTab.tsx`, `theme.ts`, `editor.css`) | Header status word cross-fade; changed-on-disk banner folds in and shakes on a refused save; flash on lines written from disk; change bars in the gutter; dirty dot on the tab; pill clearance | Gutter marks for unsaved edits (bars show the diff against HEAD as last saved); click a line number to select the line |
| `diagrams.*` | `dg-` | `features/diagrams/*` (`diagrams.css`) | List rows (rise in, collapse out, rename shake, hover actions); narrow list slides over; save word fades between states; banner slides down; title and canvas fade on switching; menus pop | The stand-in canvas itself (shapes scaling in, `dg-in`'s scale): the canvas is Excalidraw, which only fades in |

## Commands and keys

`app/shell/worktreeCommands.tsx` adds **New terminal in worktree…**
(`terminal.newInWorktree`) and **New agent in worktree…**
(`agents.newInWorktree`), listed only while the selected workspace holds
more than one worktree. Each opens the palette on a list of its worktrees
(modes `@terminal ` and `@agent `: branch, then "current" or the folder's
name) and opens the new tab there (`openTab(kind, { wt })`, an agent tab
pinned to the workspace); the current worktree does not change. An agent
tab starts its chat in its own worktree (`useAgentWorktree`,
`features/agents/AgentView.tsx`), not the workspace's current one.

Shell commands are in `app/shell/commands.tsx`: `Mod+K` palette, `Mod+O`
open a repository (`repo.open`), `Mod+B` sidebar, `Mod+Alt+B` Environment
tray (`shell.tray`), `Mod+1…9` select the nth workspace
(`workspace.select.<n>`), `Mod+\` split side by side or back to one pane
(`layout.toggleSplit`), `Mod+,` settings; without keys: `Show Browser /
Diagrams / Agent / Editor` (`shell.show.<feature>`), `Move this tab to a new
pane on the right / below` (`layout.split.<side>`), `Layout: …`
(`layout.<preset>`), `Open repository: <name>`, `Close the repository`
(`shell.welcome`: to the open repository used before it, the welcome screen
when none is left).

Moving around the window, with VS Code's keys:

| Keys | Command | Notes |
|---|---|---|
| `Mod+W` | `shell.closeTab` Close this tab | Always in the palette. It holds the key only while the tab in front is a kind whose feature has no close command of its own (an agent, a diagram): Terminal, Editor and Browser keep their `Mod+W`, so one command answers the key at a time. A new tab kind gets the shell's key unless it is added to `OWN_CLOSE_KEY`. Outside a Mac the key is written `Ctrl+W` and so left to a terminal that has the focus. |
| `Mod+Shift+T` | `shell.reopenTab` Reopen closed tab | `reopenClosedTab()`. Listed only while there is one to bring back. |
| `Mod+Alt+ArrowRight` / `ArrowLeft`, `Ctrl+Tab` / `Ctrl+Shift+Tab` | `shell.nextTab` / `shell.previousTab` | `cycleTab`: the focused pane's tabs, wrapping. The features' `Mod+Shift+]` / `[` step through tabs of one kind across panes. |
| `Mod+Alt+ArrowDown` / `ArrowUp` | `shell.nextPane` / `shell.previousPane` | `cyclePane`. Listed only in a split layout. |
| `Mod+J`, ``Ctrl+` `` | `shell.show.terminal` Show Terminal | The open terminal tab, else a new one. New terminal is the terminal feature's `Mod+T` / ``Ctrl+Shift+` ``. |
| `Mod+Shift+E` / `Mod+Shift+G` | `shell.tray.files` / `shell.tray.changes` Show files / changes | Sets `trayTab` and opens the tray when it is pushed away. Where the tray is a menu it drops the Environment menu down on that page. Not listed with no repository. |
| none | `shell.closeOtherTabs`, `shell.closeAllTabs` | `closeOtherTabs` (the focused pane) and `closeAllTabs`. Close guards apply: a file with unsaved changes stays and asks. |

Closing and stepping are off while the welcome screen covers the panes.
Stepping to another tab or pane lets go of the keyboard held inside the pane
(`releaseFocus`), so the view that comes to the front takes it: a view leaves
the focus alone while someone is typing elsewhere.

The shell also makes an "Open <title> settings" command for every settings
section (`settings.open.<feature id>`); a section's `keywords` in its
`FeatureDef` are added to that command's. A section whose `FeatureDef` has
`available` (Updates: the Mac app only) is listed, and has its command, only
where that says so: Settings and the shell read the sections with
`useFeaturesIn("settings")`, not `featuresIn`. Settings → Keyboard shortcuts
(`features/shortcuts`, `area: "settings"`) lists every registered command
with its keys, read live from the command registry: see
docs/features/commands.md.

## What moved, and what is a placeholder

- The old sidebar's **Worktrees** panel (add/remove repository, create/remove
  worktree) is now a settings page (`features/worktrees`, `area:
  "settings"`): Settings → Worktrees. Its commands (`New worktree`, `Add
  repository`…) exist only while that page is open, and its `Mod+O` then
  doubles with the shell's. The sidebar's Reveal (`lib/native.ts`,
  docs/features/native.md) / Close workspace replaces the removal part;
  creating one is the palette's "New workspace", or the sidebar's **+**,
  which adds a workspace that gets its worktree when it is named or when its
  agent makes one.
- The old sidebar's **Agents** panel (terminal agents: start with a prompt,
  show, stop, remove; providers) is a settings page, Settings → Terminal agents, and
  still the `?view=agents` pop-out. Its commands exist while it is mounted.
- The old main tab row (Terminal, Editor, Browser, Diagrams) is gone: each is
  a tab kind. "Open … in a new window / as a widget" remain palette commands.
- The daemon status shows nothing in the top bar while connected (the words
  are there for a screen reader); when not, it is a dot with "Connecting" /
  "Daemon offline", with **Try now** beside it.
- Account (the pill's left button) opens Settings → Machines.
- Escape closes the settings dialog, unless the palette, a confirmation or a
  menu is open over it. While it is open it has the keyboard, whatever is
  behind it (see "Covers").
- While Settings is open the top bar is its own (`.tb-in-settings`): the
  centre says "Settings" in place of the repository switcher, and there is no
  sidebar toggle, drawer button or Environment button. Their commands and keys
  (`shell.sidebar`, `shell.tray`, `shell.tray.files`, `shell.tray.changes`)
  are off, so nothing changes unseen behind it: closing Settings brings back
  the sidebar and the tray as they were. The bell stays, and drops down over
  Settings; going to an agent from it closes Settings. `Mod+O` closes Settings
  when there is no folder dialog, because the path is typed behind it.
- Narrow screens (`app/mobile.css`): the sidebar is the drawer, and there is no
  Environment tray, button or command for it (`useTray().place` is null). Only
  agents, terminals and the review of changes can be opened, the last from
  **Review changes** in the top bar
  ([mobile.md](features/mobile.md#agents-terminals-and-changes-only)). Panes keep their
  tab strips.
- The Environment tray goes over the right side of a single pane with an agent
  or a file in front (`data-tray="shown"`: the view keeps clear of
  it; an editor's ends 12px to its left, level with its top edge and tabs).
  It turns to Files when a file or an untitled tab comes to the front, and back
  to the page it showed when something else does
  (`app/shell/useFilesForEditor.ts`). The top bar's **Environment** button, left of the bell, or
  `Mod+Alt+B`, pushes it away and brings it back. Until the person chooses, it is open in
  a window with room for it (900px wide) and pushed away in a smaller one.
- When something else has the main screen or shares it (a terminal, a review,
  a browser, a drawing, split panes) the tray is a menu
  (`data-tray-place="menu"`): the same button drops it down over the panes (`data-tray="menu"`), as does
  `Mod+Alt+B` or `Mod+Shift+E` / `G`. Everything in it can be clicked while it
  is open; Escape, a press outside it, or the button closes it, and so does
  opening something from it (a file, the review, an agent), which it would
  cover (`app/shell/leaveTrayMenu.ts`). It starts
  closed and is not remembered (`trayMenuOpen`, read through `useTray()`).
- Between the two the tray flies (`app/shell/trayFlight.ts`, run by
  `EnvTray`): an open tray shrinks up into the Environment button, which
  lights up as it arrives, and grows out of it back over an agent or a file. A
  flight turned round starts from where the card is. No flight with reduced
  motion, for a tray that was pushed away, or for the menu opening and
  closing, which only drops down. What measures the tray uses the region's
  box and the card's `offsetHeight`, never the card's own box, which is on
  the move.
- Placeholders: whatever the table above still lists.
- `tests/bdd` drivers follow this shell through `tests/bdd/acceptance/drivers/web/shell.ts`,
  which relies on the `data-*` attributes and `aria-label`s named on this page
  (and `.st-view[data-tab][aria-label][aria-hidden]`, `.st-tab[data-tab]`). Renaming one of them means fixing that file.
