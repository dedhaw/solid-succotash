# Workspace prototype: build contract

A clickable, animated prototype of the Workspace desktop app (runs coding agents across git worktrees).
Plain HTML/CSS/JS, classic scripts (no modules, no build, no libraries). It will be hosted as a static page.

Folder: design/prototype
Visual source of truth: the static mocks in design/wireframes/screens/*.dc.html
(inline-styled HTML, 1280x800 each). Match their sizes, colours, radii and spacing. The generator that wrote them is
design/wireframes/generate.py if you want the exact numbers for a piece.

## Files already written (read them first; do NOT edit them)
- index.html: regions and script order.
- css/base.css: colour/typography/motion tokens (use the CSS variables), region geometry, .ws-iconbtn, .ws-menu, .ws-menu-item, .ws-scroll, keyframes ws-pop/ws-fade/ws-rise/ws-pulse.
- js/icons.js: WS.ICONS. js/core.js: WS.h, WS.icon, WS.iconHTML, WS.store, WS.sel, WS.actions, WS.data, WS.on/emit, WS.scale().
- js/main.js: mounts modules, sets data attributes on #app, global keys (Cmd/Ctrl+O, +B, +1..9, +\, Escape), closes menus on outside click.

## Rules
- Edit ONLY the files you own (listed in your brief). If core is missing something, work around it locally and say so in your report.
- Read state with WS.store.get() / WS.store.watch(selector, cb). Change it ONLY through WS.actions. Purely local UI state (hover, a text field's value, scroll, a drag in progress) stays in your module.
- Keep DOM alive and update it in place (toggle classes, patch text, add/remove keyed nodes). Never rebuild a whole region on every state change: it kills transitions and focus.
- Everything clickable is a real <button> (or <a>, <input>), with aria-label when icon-only.
- Motion: use transitions/animations with the tokens (--fast 160ms, --med 320ms, --slow 520ms, --ease). Animate transform/opacity where you can. Entering content fades/rises in, leaving content fades out, things that move between places travel there. base.css already neutralises motion under prefers-reduced-motion; JS-driven motion must check WS.reducedMotion().
- Prefix your CSS classes with your module's prefix (given in your brief) so files cannot collide.
- The window is at least 1280x800 but can be larger: lay out with flex/grid, not fixed pixel positions.
- #app is CSS-scaled on small viewports: for pointer drags divide clientX/Y deltas by WS.scale().
- Menus/popovers: one open at a time, tracked in state.menu. Open with actions.toggleMenu(id). Put data-menu="<id>" on BOTH the button and the menu element so the outside-click closer ignores them.
- No emoji. Icons are WS.icon(name, size). Text is sentence case, short.
- To check a state quickly, open index.html?do=openRepo,setLayout:cols2 : the ?do= list runs WS.actions on load (name:arg:arg).
- Finish by reporting: what you built, any contract gaps, anything you could not verify.

## #app data attributes (set by main.js; use them in CSS)
data-repo="none|open", data-sidebar="pill|open|closed" (pill = no repo), data-tray="shown|hidden", data-solo="true|false", data-layout="<preset name or custom>", data-menu="<open menu id or empty>".

## Regions and owners
| Region | Module | Registers | Files |
|---|---|---|---|
| #topbar, #overlays | topbar (prefix tb-) | WS.modules.topbar, WS.modules.overlays | js/topbar.js, css/topbar.css |
| #sidebar, #welcome | sidebar (prefix sb-) | WS.modules.sidebar, WS.modules.welcome | js/sidebar.js, css/sidebar.css |
| #stage | stage (prefix st-) | WS.modules.stage | js/stage.js, css/stage.css |
| agent view | agent (prefix ag-) | WS.views.agent | js/agent.js, css/agent.css |
| #tray | env (prefix env-) | WS.modules.tray | js/env.js, css/env.css |
| terminal + browser views | tools (prefix tl-) | WS.views.term, WS.views.browser | js/tools.js, css/tools.css |
| editor view | editor (prefix ed-) | WS.views.editor | js/editor.js, css/editor.css |
| diagrams view | diagrams (prefix dg-) | WS.views.draw | js/diagrams.js, css/diagrams.css |

A module is `WS.modules.name = { mount(el) {} }`, called once with its region element.
A view is `WS.views.kind = { mount(el, ctx) { return { update(ctx) {}, destroy() {} }; } }`.

## Geometry (from the mocks)
- Top bar 40px. #main is the rounded panel (margin 0 8px 8px, radius 18, --bg).
- Sidebar tray: left 16, top 48, bottom 16, width 264, radius 25, background --tray with --tray-shadow. With no repo (and when closed with Cmd+B) it is a pill at left 16, bottom 16 holding the Account and Settings buttons (36px circles, #24221f; pill padding 7, gap 24). The pill IS the sidebar: it grows into the tray, the Account button stays bottom-left, Settings travels to the bottom-right. Tray footer padding is 14px.
- #stage fills #main; base.css moves its left edge between 272px (sidebar open) and 0.
- Right Environment tray: right 16, top 48, width 248, height fits its content. It floats OVER the stage's right side.
- The view-to-stage contract for an agent in a pane that touches the stage's bottom-left corner while the sidebar is closed: the composer must start to the right of the pill (left margin 134px). The stage sets data-edge-left / data-edge-bottom / data-edge-right / data-edge-top (present or absent) on each pane element so views can tell.

## The stage -> view contract
ctx = { el, pane, tab, solo, focused, active }
- solo: true when this is the only tab of the only pane (drawn with no tab strip, directly on the stage's --bg). Otherwise the view sits inside a pane body coloured --surf under a tab strip.
- active: false while its tab is in the background (the stage hides the element; keep state, pause timers).
- The stage calls mount once per tab and keeps the element alive until the tab closes (then destroy). It calls update(ctx) whenever state changes.
- The view's element is a flex column filling the pane body: `display:flex; flex-direction:column; min-width:0; min-height:0; flex:1`.
- Each pane element has class st-pane and data-pane-id, plus the data-edge-* attributes.
- Tabs can be dragged: reorder in a strip, drop on another pane's strip or body to move, drop near a pane's edge to split it. A tab keeps its mounted view element (ctx.el) through every move; ctx.pane changes. While a tab is dragged the stage has class st-dnd and views get no pointer events.
- Tab icons: agent = status dot, term, globe, shapes, code (editor). A dirty editor tab shows a dot in place of its close x.

## State (WS.store.get())
repo (null = welcome), repos[{name,path}], sidebarOpen, workspaces[{id,branch,path,harness,status:'idle|working|needs|done',sub,subagents:[{id,name,status:'working|done'}]}], workspaceId,
chats{wsId:[msg]}, changes{wsId:[{path,add,del}]}, layout (preset name last applied by setLayout, 'single' whenever one pane is left, 'custom' once a drag changed the tree), tree, panes[{id,tabs:[{id,kind:'agent|term|browser|draw|editor',ws?,ref?,dirty?}],active}], focusedPane,
terminals[{id,title,sub}], browsers[{id,title,sub}], trayTab:'files|agents|changes', menu, confirm{title,body,confirmLabel,onConfirm}|null, toasts[{id,text}], pills[ids], pillsShown.
msg: {id,type:'user',text} | {id,type:'say',text} | {id,type:'tool',verb,what,add?,del?,live?} | {id,type:'approval',title,cmd,state:'pending|allowed|denied'}

tree is how the panes tile the stage: `{type:'pane', id}` or `{id, type:'split', dir:'row'|'col', ratio, a, b}` (row = a left of b, col = a above b; ratio is a's share, clamped 0.2..0.8). panes[] holds the pane records (tabs, active); every pane id appears exactly once in the tree. There is no layout menu: panes are split by dragging tabs (the stage does this). Editor tabs: ref is a repo-relative file path, dirty is true while there are unsaved changes.

## Selectors (WS.sel)
ws(s, wsId?), pane(s, id), activeTab(pane), tabWs(s, tab) (the workspace an agent tab shows: tab.ws or the selected one), tabTitle(s, tab), solo(s), trayVisible(s) (one pane whose active tab is an agent or an editor), paneRects(s) -> { paneId: [x,y,w,h] } fractions of the stage, splits(s) -> [{ id, dir, ratio, rect:[x,y,w,h] }] (rect = the area that split divides), attention(s) -> [{wsId,branch,harness,title,detail}], statusColor(status).

## Actions (WS.actions)
openRepo(name?), closeRepo(), toggleSidebar(), selectWorkspace(id), revealWorkspace(id) (toast: opened in Finder), requestCloseWorkspace(id) (confirm modal; confirming deletes the worktree folder), dismissConfirm(), toast(text),
setLayout(name) (builds the tree for one of the seven presets; used by Cmd+\ and the ?do= hook only), moveTab(tabId, toPaneId, index?) (move or reorder; index counts the target's tabs without the moved tab, omitted = append; a source pane left empty is removed and its sibling takes its space), splitPane(targetPaneId, side:'left'|'right'|'top'|'bottom', tabId) (the tab opens in a new pane on that side of the target; a pane's only tab splitting its own pane is a no-op), setSplitRatio(splitId, ratio), openFile(path) (= openTab('editor', {ref: path}): jumps to the editor tab already showing that file, else opens one), setTabDirty(tabId, dirty), focusPane(id), activateTab(paneId, tabId), openTab(kind, {ref, ws, paneId}), closeTab(paneId, tabId), addTerminal(), addBrowser(), setBrowserTitle(ref, title, sub),
setTrayTab(tab), toggleMenu(id), closeMenu(), setHarness(wsId, name), send(wsId, text), answerApproval(wsId, allow), movePill(from, to), setPillsShown(n).
Events: WS.on('file:written', ({wsId, path}) => ...) fires when a simulated agent writes a file; WS.on('resize', ...).

## Data (WS.data)
HARNESSES, LAYOUTS (preset name -> [[x,y,w,h] fractions per pane]; reference only, the stage positions panes from sel.paneRects), LAYOUT_LABELS, FILES (tree), PILLS (id -> segments).

## Product rules the user set (do not break these)
- Dark only. Flat buttons (no skeuomorphic/glossy buttons). Few words: no helper paragraphs, no empty-state essays.
- Welcome (no repo): almost blank. "Open a repository" with Cmd+O keycaps in the centre, the pill bottom-left. Nothing else.
- Sidebar lists WORKSPACES (main first), TERMINALS, BROWSERS. No repo name, no Home, no "New worktree" in the sidebar. The repo name with a switcher lives in the top bar, centred.
- Clicking a workspace selects it; each workspace row also has a "Reveal in Finder" action (actions.revealWorkspace) and, except main, a close action (actions.requestCloseWorkspace) that deletes its folder after the confirm modal.
- Bell (needs attention) is top right.
- Agent chat is empty until the user sends something ("similar to Claude Code"); the text bar is a thin pill that says "Ask anything".
- Tabs look like browser tabs: the active tab is joined to the panel below with curved corners (see the mocks).
- Terminal, browser and diagram views take the full stage width; the right tray shows only with a single agent pane.
