// Workspace prototype: shared core. Owns state, actions, the agent simulation and small DOM helpers.
// Every other script reads state through WS.store and changes it only through WS.actions.
(function () {
  const WS = (window.WS = window.WS || {});

  // ---------- DOM helpers ----------
  // h('div', {class:'x', onclick: fn, dataset:{id:1}, style:{...}}, child, 'text', [more])
  WS.h = function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    const add = (c) => {
      if (c == null || c === false) return;
      if (Array.isArray(c)) c.forEach(add);
      else el.append(c.nodeType ? c : document.createTextNode(String(c)));
    };
    kids.forEach(add);
    return el;
  };
  WS.iconHTML = (name, size = 14, sw = 1.6) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" style="flex:none">${WS.ICONS[name] || ''}</svg>`;
  WS.icon = (name, size, sw) => {
    const t = document.createElement('template');
    t.innerHTML = WS.iconHTML(name, size, sw);
    return t.content.firstChild;
  };
  // The app is scaled down with a CSS transform when the viewport is under 1280x800.
  // Divide pointer deltas (clientX differences) by WS.scale() when dragging.
  WS._scale = 1;
  WS.scale = () => WS._scale;
  WS.reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------- event bus ----------
  const listeners = {};
  WS.on = (name, fn) => ((listeners[name] = listeners[name] || []).push(fn), () => (listeners[name] = listeners[name].filter((f) => f !== fn)));
  WS.emit = (name, payload) => (listeners[name] || []).forEach((f) => f(payload));

  // ---------- views + modules registry ----------
  WS.views = {};   // kind -> { mount(el, ctx) -> { update?(ctx), destroy?() } }   kinds: agent, term, browser, draw
  WS.modules = {}; // name -> { mount(el) }   names: sidebar, welcome, topbar, overlays, stage, tray

  // ---------- static data ----------
  const HARNESSES = ['Claude Code', 'Codex', 'opencode', 'Gemini CLI'];
  const LAYOUTS = {
    // name -> list of pane rects as fractions of the stage [x, y, w, h]
    single: [[0, 0, 1, 1]],
    cols2: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]],
    rows2: [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]],
    left1right2: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
    top2bottom1: [[0, 0, 0.5, 0.58], [0.5, 0, 0.5, 0.58], [0, 0.58, 1, 0.42]],
    cols3: [[0, 0, 1 / 3, 1], [1 / 3, 0, 1 / 3, 1], [2 / 3, 0, 1 / 3, 1]],
    grid: [[0, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
  };
  // The same presets as split trees over pane indices: a number is a pane, [dir, ratio, a, b] is a split.
  const LAYOUT_TREES = {
    single: 0,
    cols2: ['row', 0.5, 0, 1],
    rows2: ['col', 0.5, 0, 1],
    left1right2: ['row', 0.5, 0, ['col', 0.5, 1, 2]],
    top2bottom1: ['col', 0.58, ['row', 0.5, 0, 1], 2],
    cols3: ['row', 1 / 3, 0, ['row', 0.5, 1, 2]],
    grid: ['row', 0.5, ['col', 0.5, 0, 1], ['col', 0.5, 2, 3]],
  };
  const LAYOUT_LABELS = { single: 'Single', cols2: 'Side by side', rows2: 'Top and bottom', left1right2: 'One left, two right', top2bottom1: 'Two on top, one below', cols3: 'Three columns', grid: 'Two by two' };
  const FILES = [
    { name: 'app', dir: true, open: true, kids: [
      { name: 'checkout', dir: true, open: true, kids: [{ name: 'page.tsx', icon: 'code', color: '#7fb7c9' }, { name: 'actions.ts', icon: 'code', color: '#7fb7c9' }] },
      { name: 'layout.tsx', icon: 'code', color: '#7fb7c9' }, { name: 'page.tsx', icon: 'code', color: '#7fb7c9' }, { name: 'globals.css', icon: 'braces', color: '#ffb3c1' }] },
    { name: 'components', dir: true, open: false, kids: [
      { name: 'cart', dir: true, open: false, kids: [{ name: 'totals.tsx', icon: 'code', color: '#7fb7c9' }, { name: 'line-item.tsx', icon: 'code', color: '#7fb7c9' }] },
      { name: 'button.tsx', icon: 'code', color: '#7fb7c9' }] },
    { name: 'diagrams', dir: true, open: false, kids: [{ name: 'architecture.excalidraw', icon: 'shapes', color: '#a9c08f' }, { name: 'checkout-flow.excalidraw', icon: 'shapes', color: '#a9c08f' }] },
    { name: 'lib', dir: true, open: false, kids: [{ name: 'auth.ts', icon: 'code', color: '#7fb7c9' }, { name: 'stripe.ts', icon: 'code', color: '#7fb7c9' }] },
    { name: 'package.json', icon: 'braces', color: '#d0a868' },
    { name: 'README.md', icon: 'text', color: '#aea698' },
    { name: 'tsconfig.json', icon: 'braces', color: '#d0a868' },
    { name: '.env.example', icon: 'gear', color: '#918979' },
  ];
  const PILLS = {
    // id -> segments. kind: text | sep | bar (value 0..1)
    ox: [{ kind: 'text', text: '● ox', color: '#87af87', bold: true }],
    model: [{ kind: 'text', text: 'Fable 5.2', color: '#c1542d', bold: true }, { kind: 'sep' }, { kind: 'bar', value: 0.42 }, { kind: 'text', text: '42%' }, { kind: 'sep' }, { kind: 'text', text: '$3.20' }],
    usage: [{ kind: 'text', text: 'Usage' }, { kind: 'bar', value: 0.18 }, { kind: 'text', text: '18%' }],
    git: [{ kind: 'text', text: 'git', color: '#7fb7c9', bold: true }, { kind: 'text', text: 'main ↑2' }],
    ci: [{ kind: 'text', text: 'ci', color: '#8fcf9b', bold: true }, { kind: 'text', text: 'passing' }],
    node: [{ kind: 'text', text: 'node', color: '#a9c08f', bold: true }, { kind: 'text', text: 'v22.4' }],
  };
  WS.data = { HARNESSES, LAYOUTS, LAYOUT_LABELS, FILES, PILLS };

  // ---------- state ----------
  let uid = 0;
  const id = (p) => p + ++uid;
  const tool = (verb, what, extra) => Object.assign({ id: id('m'), type: 'tool', verb, what }, extra);
  const say = (text) => ({ id: id('m'), type: 'say', text });
  const user = (text) => ({ id: id('m'), type: 'user', text });

  function initial() {
    return {
      repo: null, // null = welcome screen (no repository open); else a repo name
      repos: [{ name: 'storefront', path: '~/code/storefront' }, { name: 'docs-site', path: '~/code/docs-site' }, { name: 'api-gateway', path: '~/code/api-gateway' }],
      sidebarOpen: true,
      workspaces: [
        { id: 'main', branch: 'main', path: '~/code/storefront', harness: 'Claude Code', status: 'idle', sub: 'your checkout', subagents: [] },
        { id: 'feat', branch: 'feat/checkout-totals', path: '~/code/storefront-worktrees/feat-checkout-totals', harness: 'Claude Code', status: 'working', sub: 'Claude Code · working', subagents: [{ id: 'sa1', name: 'Explore', status: 'done' }, { id: 'sa2', name: 'test-runner', status: 'working' }] },
        { id: 'fix', branch: 'fix/login-redirect', path: '~/code/storefront-worktrees/fix-login-redirect', harness: 'Codex', status: 'needs', sub: 'Codex · needs you', subagents: [{ id: 'sa3', name: 'Explore', status: 'done' }] },
        { id: 'chore', branch: 'chore/upgrade-deps', path: '~/code/storefront-worktrees/chore-upgrade-deps', harness: 'opencode', status: 'done', sub: 'opencode · done', subagents: [] },
      ],
      workspaceId: 'main',
      chats: {
        main: [],
        feat: [user('Add order totals to the checkout page.'), say("I'll add a totals component and wire it into checkout."), tool('Read', 'app/checkout/page.tsx'), tool('Edited', 'components/cart/totals.tsx', { add: 31, del: 0 }), tool('Edited', 'app/checkout/page.tsx', { add: 48, del: 6 }), tool('Running', 'npm test', { live: true })],
        fix: [user('Fix the redirect after login.'), say('The redirect reads a stale session cookie. Updating the auth library fixes it.'), tool('Read', 'lib/auth.ts'), tool('Edited', 'lib/auth.ts', { add: 9, del: 4 }), { id: id('m'), type: 'approval', title: 'Codex wants to run a command', cmd: 'npm install next-auth@latest', state: 'pending' }],
        chore: [user('Upgrade dependencies to their latest minor versions.'), tool('Edited', 'package.json', { add: 14, del: 14 }), tool('Ran', 'npm test'), say('All dependencies are upgraded and the tests pass.')],
      },
      changes: {
        main: [],
        feat: [{ path: 'components/cart/totals.tsx', add: 31, del: 0 }, { path: 'app/checkout/page.tsx', add: 48, del: 6 }],
        fix: [{ path: 'lib/auth.ts', add: 9, del: 4 }],
        chore: [{ path: 'package.json', add: 14, del: 14 }],
      },
      layout: 'single', // the preset last applied with setLayout, or 'custom' once a drag changed the tree
      // how the panes tile the stage: { type:'pane', id } or { id, type:'split', dir:'row'|'col', ratio, a, b }
      // (row = a left of b, col = a above b; ratio is a's share, 0.2..0.8)
      tree: { type: 'pane', id: 'p1' },
      panes: [{ id: 'p1', tabs: [{ id: 't1', kind: 'agent', ws: null }], active: 't1' }],
      focusedPane: 'p1',
      terminals: [{ id: 'term1', title: 'Terminal 1', sub: 'zsh' }],
      browsers: [{ id: 'web1', title: 'localhost:3000', sub: 'storefront' }],
      trayTab: 'files', // files | agents | changes
      menu: null, // one open menu/popover at a time: 'repo' | 'attention' | 'harness:<tabId>' | 'pills:<tabId>' | 'newtab:<paneId>' | null
      confirm: null, // { title, body, confirmLabel, onConfirm } modal
      toasts: [], // { id, text }
      pills: ['ox', 'model', 'usage', 'git', 'ci', 'node'], // order; the first pillsShown are pills, the rest stack as circles
      pillsShown: 3,
    };
  }
  let state = initial();
  const subs = new Set();
  let queued = false;
  function notify() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; subs.forEach((f) => f(state)); });
  }
  WS.store = {
    get: () => state,
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    // watch(selector, cb): cb(value, state) runs now and whenever JSON.stringify(selector(state)) changes.
    watch(selector, cb) {
      let prev;
      const run = (s) => { const v = selector(s); const k = JSON.stringify(v); if (k !== prev) { prev = k; cb(v, s); } };
      run(state);
      return WS.store.subscribe(run);
    },
  };

  // ---------- split tree ----------
  function walk(n, r, fn) {
    if (!n) return;
    fn(n, r);
    if (n.type !== 'split') return;
    const [x, y, w, h] = r;
    if (n.dir === 'row') { walk(n.a, [x, y, w * n.ratio, h], fn); walk(n.b, [x + w * n.ratio, y, w * (1 - n.ratio), h], fn); }
    else { walk(n.a, [x, y, w, h * n.ratio], fn); walk(n.b, [x, y + h * n.ratio, w, h * (1 - n.ratio)], fn); }
  }
  // where a node sits: { node, parent, key } (parent null = the root)
  function locate(match, n, parent, key) {
    n = n || state.tree;
    if (match(n)) return { node: n, parent: parent || null, key: key || null };
    if (n.type !== 'split') return null;
    return locate(match, n.a, n, 'a') || locate(match, n.b, n, 'b');
  }
  const locatePane = (paneId) => locate((n) => n.type === 'pane' && n.id === paneId);
  function swapNode(loc, next) { if (loc.parent) loc.parent[loc.key] = next; else state.tree = next; }
  // Drop a pane: its sibling takes the space of the split they shared.
  function removePane(paneId) {
    const loc = locatePane(paneId);
    if (!loc || !loc.parent) return;
    const sibling = loc.parent[loc.key === 'a' ? 'b' : 'a'];
    swapNode(locate((n) => n === loc.parent), sibling);
    state.panes = state.panes.filter((p) => p.id !== paneId);
    if (state.focusedPane === paneId) state.focusedPane = state.panes[0].id;
  }
  const clampRatio = (r) => Math.max(0.2, Math.min(0.8, +r || 0.5));
  const treeChanged = () => { state.layout = state.tree.type === 'pane' ? 'single' : 'custom'; };
  function buildTree(spec) {
    if (typeof spec === 'number') return { type: 'pane', id: state.panes[spec].id };
    return { id: id('s'), type: 'split', dir: spec[0], ratio: spec[1], a: buildTree(spec[2]), b: buildTree(spec[3]) };
  }
  // take a tab out of its pane, keeping the pane's active tab valid (the pane may be left empty)
  function detach(pane, tab) {
    const i = pane.tabs.indexOf(tab);
    pane.tabs.splice(i, 1);
    if (pane.active === tab.id && pane.tabs.length) pane.active = pane.tabs[Math.max(0, i - 1)].id;
  }

  // ---------- derived ----------
  const sel = (WS.sel = {
    ws: (s, wsId) => s.workspaces.find((w) => w.id === (wsId || s.workspaceId)) || s.workspaces[0],
    pane: (s, paneId) => s.panes.find((p) => p.id === paneId),
    activeTab: (pane) => pane.tabs.find((t) => t.id === pane.active) || pane.tabs[0],
    // workspace an agent tab shows: its own if pinned, else the selected workspace
    tabWs: (s, tab) => sel.ws(s, tab.ws || s.workspaceId),
    tabTitle(s, tab) {
      if (tab.kind === 'agent') return sel.tabWs(s, tab).harness;
      if (tab.kind === 'term') return (s.terminals.find((t) => t.id === tab.ref) || {}).title || 'Terminal';
      if (tab.kind === 'browser') return (s.browsers.find((b) => b.id === tab.ref) || {}).title || 'Browser';
      if (tab.kind === 'editor') return String(tab.ref || 'Untitled').split('/').pop();
      return 'Diagrams';
    },
    // one pane holding one tab: draw it with no tab strip
    solo: (s) => s.panes.length === 1 && s.panes[0].tabs.length === 1,
    // the right Environment tray shows only for a single pane whose active tab is an agent
    trayVisible: (s) => !!s.repo && s.panes.length === 1 && /^(agent|editor)$/.test(sel.activeTab(s.panes[0]).kind),
    attention: (s) => s.workspaces.filter((w) => w.status === 'needs').map((w) => {
      const a = (s.chats[w.id] || []).find((m) => m.type === 'approval' && m.state === 'pending');
      return { wsId: w.id, branch: w.branch, harness: w.harness, title: a ? a.title : w.harness + ' needs you', detail: a ? a.cmd : '' };
    }),
    // pane id -> [x, y, w, h] as fractions of the stage, from the split tree
    paneRects(s) {
      const out = {};
      walk(s.tree, [0, 0, 1, 1], (n, r) => { if (n.type === 'pane') out[n.id] = r; });
      return out;
    },
    // every split, for the drag handles: rect is the area the split divides
    splits(s) {
      const out = [];
      walk(s.tree, [0, 0, 1, 1], (n, r) => { if (n.type === 'split') out.push({ id: n.id, dir: n.dir, ratio: n.ratio, rect: r }); });
      return out;
    },
    statusColor: (status) => ({ working: '#ffb3c1', needs: '#d0a868', done: '#6f685c', idle: null }[status]),
  });

  // ---------- agent simulation ----------
  const timers = [];
  const later = (ms, fn) => timers.push(setTimeout(() => { fn(); notify(); }, WS.reducedMotion() ? Math.min(ms, 60) : ms));
  function setStatus(wsId, status) {
    const w = state.workspaces.find((x) => x.id === wsId);
    if (!w) return;
    w.status = status;
    if (status === 'done' || status === 'idle') (w.subagents || []).forEach((a) => (a.status = 'done'));
    w.sub = wsId === 'main' && status === 'idle' ? 'your checkout' : w.harness + ' · ' + ({ working: 'working', needs: 'needs you', done: 'done', idle: 'idle' }[status]);
  }
  function push(wsId, msg) { if (state.chats[wsId]) state.chats[wsId].push(msg); return msg; }
  function change(wsId, path, add, del) {
    const list = state.changes[wsId]; if (!list) return;
    const c = list.find((x) => x.path === path);
    if (c) { c.add += add; c.del += del; } else list.push({ path, add, del });
  }
  function finishLive(wsId, verb) {
    (state.chats[wsId] || []).forEach((m) => { if (m.type === 'tool' && m.live) { m.live = false; m.verb = verb || 'Ran'; } });
  }
  function runScript(wsId, steps) { // steps: [ms, fn] run one after another
    let t = 0;
    steps.forEach(([ms, fn]) => { t += ms; later(t, fn); });
  }
  function reply(wsId, text) {
    const wantsDiagram = /diagram|draw|architecture/i.test(text);
    setStatus(wsId, 'working');
    const w0 = state.workspaces.find((x) => x.id === wsId);
    if (w0) { w0.subagents = [{ id: id('sa'), name: 'Explore', status: 'working' }]; later(1500, () => { w0.subagents[0].status = 'done'; if (w0.status === 'working') w0.subagents.push({ id: id('sa'), name: 'test-runner', status: 'working' }); }); }
    if (wantsDiagram) {
      runScript(wsId, [
        [700, () => push(wsId, say('I mapped the services the checkout touches and will save it as a diagram.'))],
        [800, () => push(wsId, tool('Read', 'app/checkout/page.tsx'))],
        [700, () => push(wsId, tool('Read', 'lib/stripe.ts'))],
        [900, () => push(wsId, tool('Writing', 'diagrams/architecture.excalidraw', { live: true }))],
        [1600, () => { finishLive(wsId, 'Wrote'); change(wsId, 'diagrams/architecture.excalidraw', 212, 0); WS.emit('file:written', { wsId, path: 'diagrams/architecture.excalidraw' }); }],
        [500, () => { push(wsId, say('Saved diagrams/architecture.excalidraw. Open the Diagrams tab to see it.')); setStatus(wsId, 'done'); }],
      ]);
    } else {
      runScript(wsId, [
        [700, () => push(wsId, say("On it. I'll read the relevant files first."))],
        [800, () => push(wsId, tool('Read', 'app/checkout/page.tsx'))],
        [900, () => { push(wsId, tool('Edited', 'app/checkout/page.tsx', { add: 12, del: 3 })); change(wsId, 'app/checkout/page.tsx', 12, 3); }],
        [800, () => push(wsId, tool('Running', 'npm test', { live: true }))],
        [2200, () => finishLive(wsId, 'Ran')],
        [400, () => { push(wsId, say('Done. The change is in and the tests pass.')); setStatus(wsId, 'done'); }],
      ]);
    }
  }

  // ---------- actions ----------
  const DEFAULT_KINDS = ['term', 'browser', 'draw', 'agent'];
  function newTab(kind, opts) {
    const t = { id: id('t'), kind };
    if (kind === 'agent') t.ws = (opts && opts.ws) || null;
    if (kind === 'term') t.ref = (opts && opts.ref) || state.terminals[0].id;
    if (kind === 'browser') t.ref = (opts && opts.ref) || state.browsers[0].id;
    if (kind === 'editor') { t.ref = (opts && opts.ref) || 'README.md'; t.dirty = false; } // ref = repo-relative file path
    return t;
  }
  function findTab(pred) {
    for (const p of state.panes) for (const t of p.tabs) if (pred(t)) return { pane: p, tab: t };
    return null;
  }
  function toast(text) {
    const t = { id: id('toast'), text };
    state.toasts.push(t);
    timers.push(setTimeout(() => { state.toasts = state.toasts.filter((x) => x !== t); notify(); }, 3600));
  }
  const A = (WS.actions = {
    openRepo(name) {
      const keep = state.repos;
      timers.splice(0).forEach(clearTimeout);
      state = initial();
      state.repos = keep;
      state.repo = name || keep[0].name;
      // background work in the other worktrees
      runScript('feat', [[9000, () => finishLive('feat', 'Ran')], [500, () => { push('feat', say('Order totals are on the checkout page and all 42 tests pass.')); setStatus('feat', 'done'); }]]);
      notify();
    },
    closeRepo() { timers.splice(0).forEach(clearTimeout); const keep = state.repos; state = initial(); state.repos = keep; notify(); },
    toggleSidebar() { if (state.repo) { state.sidebarOpen = !state.sidebarOpen; notify(); } },
    selectWorkspace(wsId) { if (state.workspaces.some((w) => w.id === wsId)) { state.workspaceId = wsId; state.menu = null; notify(); } },
    // A page cannot open Finder; the prototype shows a toast saying what the app would do.
    revealWorkspace(wsId) { const w = sel.ws(state, wsId); toast('Opened ' + w.path + ' in Finder'); notify(); },
    // Closing a workspace removes its worktree folder from disk, so it asks first. main cannot be closed.
    requestCloseWorkspace(wsId) {
      const w = sel.ws(state, wsId);
      if (w.id === 'main') return;
      state.confirm = { title: 'Close ' + w.branch + '?', body: 'This deletes the worktree folder ' + w.path + ' from disk. The branch is kept.', confirmLabel: 'Close and delete folder', onConfirm: () => A.closeWorkspace(w.id) };
      notify();
    },
    closeWorkspace(wsId) {
      const w = sel.ws(state, wsId);
      if (w.id === 'main') return;
      state.workspaces = state.workspaces.filter((x) => x.id !== w.id);
      state.panes.forEach((p) => p.tabs.forEach((t) => { if (t.ws === w.id) t.ws = null; }));
      if (state.workspaceId === w.id) state.workspaceId = 'main';
      state.confirm = null;
      toast('Deleted ' + w.path);
      notify();
    },
    dismissConfirm() { state.confirm = null; notify(); },
    toast(text) { toast(text); notify(); },

    // ----- layout, panes, tabs -----
    setLayout(name) {
      if (!LAYOUTS[name]) return;
      const n = LAYOUTS[name].length;
      while (state.panes.length > n) { // merge the extra panes' tabs into the last pane kept
        const extra = state.panes.pop();
        state.panes[n - 1 < state.panes.length ? n - 1 : state.panes.length - 1].tabs.push(...extra.tabs);
      }
      while (state.panes.length < n) { // new panes open with a tool that is not on screen yet
        let kind = DEFAULT_KINDS.find((k) => k !== 'agent' && !findTab((t) => t.kind === k)) || 'agent';
        let opts;
        if (kind === 'agent') { const other = state.workspaces.find((w) => !findTab((t) => t.kind === 'agent' && (t.ws || state.workspaceId) === w.id)); opts = { ws: other ? other.id : null }; }
        const t = newTab(kind, opts);
        state.panes.push({ id: id('p'), tabs: [t], active: t.id });
      }
      state.layout = name;
      state.tree = buildTree(LAYOUT_TREES[name]);
      if (!sel.pane(state, state.focusedPane)) state.focusedPane = state.panes[0].id;
      state.menu = null;
      notify();
    },
    focusPane(paneId) { if (state.focusedPane !== paneId && sel.pane(state, paneId)) { state.focusedPane = paneId; notify(); } },
    activateTab(paneId, tabId) { const p = sel.pane(state, paneId); if (p) { p.active = tabId; state.focusedPane = paneId; notify(); } },
    // Open a tab of this kind in the focused pane, or jump to it if it is already open. opts: { ref, ws, paneId }
    openTab(kind, opts) {
      opts = opts || {};
      const hit = findTab((t) => t.kind === kind && (kind === 'agent' ? (t.ws || null) === (opts.ws || null) : kind === 'draw' || (kind === 'editor' ? t.ref === (opts.ref || 'README.md') : t.ref === (opts.ref || t.ref))));
      if (hit) { hit.pane.active = hit.tab.id; state.focusedPane = hit.pane.id; }
      else { const p = sel.pane(state, opts.paneId || state.focusedPane) || state.panes[0]; const t = newTab(kind, opts); p.tabs.push(t); p.active = t.id; state.focusedPane = p.id; }
      state.menu = null;
      notify();
    },
    closeTab(paneId, tabId) {
      const p = sel.pane(state, paneId); if (!p) return;
      const i = p.tabs.findIndex((t) => t.id === tabId); if (i < 0) return;
      p.tabs.splice(i, 1);
      if (p.tabs.length) { if (p.active === tabId) p.active = p.tabs[Math.max(0, i - 1)].id; }
      else if (state.panes.length > 1) { removePane(p.id); treeChanged(); } // its sibling takes the space
      else { const t = newTab('agent'); p.tabs.push(t); p.active = t.id; } // never empty
      notify();
    },
    // Move a tab to another pane, or reorder it in its own. index counts the target pane's tabs WITHOUT the moved tab
    // (omit it to append). A source pane left empty is removed and its sibling takes its space.
    moveTab(tabId, toPaneId, index) {
      const hit = findTab((t) => t.id === tabId); const to = sel.pane(state, toPaneId);
      if (!hit || !to) return;
      const from = hit.pane;
      if (from === to) {
        const rest = from.tabs.filter((t) => t !== hit.tab);
        const i = index == null ? rest.length : Math.max(0, Math.min(rest.length, +index));
        rest.splice(i, 0, hit.tab);
        from.tabs = rest;
      } else {
        detach(from, hit.tab);
        const i = index == null ? to.tabs.length : Math.max(0, Math.min(to.tabs.length, +index));
        to.tabs.splice(i, 0, hit.tab);
        to.active = hit.tab.id;
        if (!from.tabs.length) { removePane(from.id); treeChanged(); }
      }
      state.focusedPane = to.id;
      state.menu = null;
      notify();
    },
    // Split a pane: the tab leaves its pane and opens in a new pane on that side of the target (left|right|top|bottom).
    // Splitting a pane with its own only tab changes nothing.
    splitPane(targetPaneId, side, tabId) {
      const hit = findTab((t) => t.id === tabId); const target = sel.pane(state, targetPaneId);
      if (!hit || !target || !/^(left|right|top|bottom)$/.test(side)) return;
      const from = hit.pane;
      if (from === target && from.tabs.length === 1) return;
      detach(from, hit.tab);
      const pane = { id: id('p'), tabs: [hit.tab], active: hit.tab.id };
      state.panes.push(pane);
      const loc = locatePane(target.id);
      const fresh = { type: 'pane', id: pane.id };
      const first = side === 'left' || side === 'top';
      swapNode(loc, { id: id('s'), type: 'split', dir: side === 'left' || side === 'right' ? 'row' : 'col', ratio: 0.5, a: first ? fresh : loc.node, b: first ? loc.node : fresh });
      if (!from.tabs.length) removePane(from.id);
      state.focusedPane = pane.id;
      state.menu = null;
      treeChanged();
      notify();
    },
    setSplitRatio(splitId, ratio) {
      const loc = locate((n) => n.type === 'split' && n.id === splitId);
      if (!loc) return;
      const r = clampRatio(ratio);
      if (r === loc.node.ratio) return;
      loc.node.ratio = r;
      state.layout = 'custom';
      notify();
    },
    // Open a file in an editor tab (or jump to the tab already showing it). path is repo-relative.
    openFile(path) { A.openTab('editor', { ref: path || 'README.md' }); },
    setTabDirty(tabId, dirty) { const hit = findTab((t) => t.id === tabId); if (hit && !!hit.tab.dirty !== !!dirty) { hit.tab.dirty = !!dirty; notify(); } },
    addTerminal() { const n = state.terminals.length + 1; const t = { id: id('term'), title: 'Terminal ' + n, sub: 'zsh' }; state.terminals.push(t); A.openTab('term', { ref: t.id }); },
    addBrowser() { const b = { id: id('web'), title: 'New tab', sub: 'about:blank' }; state.browsers.push(b); A.openTab('browser', { ref: b.id }); },
    setBrowserTitle(ref, title, sub) { const b = state.browsers.find((x) => x.id === ref); if (b) { b.title = title; if (sub != null) b.sub = sub; notify(); } },

    // ----- tray, menus -----
    setTrayTab(tab) { state.trayTab = tab; notify(); },
    toggleMenu(menuId) { state.menu = state.menu === menuId ? null : menuId; notify(); },
    closeMenu() { if (state.menu) { state.menu = null; notify(); } },

    // ----- agents -----
    setHarness(wsId, name) { const w = sel.ws(state, wsId); w.harness = name; setStatus(w.id, w.status); state.menu = null; notify(); },
    send(wsId, text) {
      const w = sel.ws(state, wsId); text = (text || '').trim(); if (!text || w.status === 'working') return;
      push(w.id, user(text)); reply(w.id, text); notify();
    },
    answerApproval(wsId, allow) {
      const w = sel.ws(state, wsId);
      const a = (state.chats[w.id] || []).find((m) => m.type === 'approval' && m.state === 'pending'); if (!a) return;
      a.state = allow ? 'allowed' : 'denied';
      if (allow) {
        setStatus(w.id, 'working');
        push(w.id, tool('Running', a.cmd, { live: true }));
        runScript(w.id, [[2400, () => { finishLive(w.id, 'Ran'); change(w.id, 'package.json', 1, 1); }], [600, () => { push(w.id, say('The auth library is updated and the redirect works after login.')); setStatus(w.id, 'done'); }]]);
      } else { push(w.id, say("Okay, I won't run it. Tell me how you'd like to proceed.")); setStatus(w.id, 'idle'); }
      notify();
    },
    movePill(from, to) { const p = state.pills; if (from === to || from < 0 || to < 0 || from >= p.length || to >= p.length) return; p.splice(to, 0, p.splice(from, 1)[0]); notify(); },
    setPillsShown(n) { state.pillsShown = Math.max(1, Math.min(state.pills.length, n)); notify(); },
  });
})();
