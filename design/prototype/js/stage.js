// Stage: panes, split layouts, tab strips and the pane bodies every view mounts into.
// Registers WS.modules.stage. Owns css/stage.css (prefix st-).
//
// DOM a view can rely on:
//   #stage.st-stage
//     .st-pane[data-pane-id][data-kind][data-edge-left|right|top|bottom]  (+ .st-solo, .st-focused, .st-multi)
//       .st-strip > .st-tabs > .st-tab[data-tab-id][data-kind] ... , button.st-add
//       .st-body > .st-view[data-tab-id][data-kind]   <- ctx.el, one per tab, kept alive (+ .st-on when active)
(function () {
  const WS = window.WS;
  const { h, store, actions, sel } = WS;
  const EPS = 1e-4;
  const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
  const MED = 320;
  const KIND_ICON = { term: 'term', browser: 'globe', draw: 'shapes' };
  const NEW_ITEMS = [['agent', 'Agent', 'spark'], ['term', 'Terminal', 'term'], ['browser', 'Browser', 'globe'], ['draw', 'Diagrams', 'shapes']];

  let root, panesEl, handlesEl;
  const paneRecs = new Map(); // pane id -> record
  const views = new Map(); // tab id -> { el, inst, kind, live }
  const handleEls = new Map(); // key -> { el, handle }
  let rects = null, rectsLayout = null; // module-local pane rects (fractions), reset when the layout changes
  let repo = null;
  let drag = null;
  let trackUntil = 0, trackRaf = 0;

  const pct = (v) => (v * 100).toFixed(4) + '%';
  const motion = () => !WS.reducedMotion();

  // ---------- rects and handles ----------
  function resetRects(s) {
    const base = WS.data.LAYOUTS[s.layout] || WS.data.LAYOUTS.single;
    rects = s.panes.map((_, i) => (base[i] || [0, 0, 1, 1]).slice());
    rectsLayout = s.layout + '/' + s.panes.length;
  }
  function edgesOf(r) {
    return { left: r[0] <= EPS, top: r[1] <= EPS, right: r[0] + r[2] >= 1 - EPS, bottom: r[1] + r[3] >= 1 - EPS };
  }
  // Interior boundaries between panes. Vertical lines merge into one handle per line; horizontal lines split where
  // both sides break (so a 2x2 grid gets one vertical handle and one horizontal handle per column, as in the mocks).
  function computeHandles() {
    const out = [];
    [0, 1].forEach((ax) => {
      const o = 1 - ax; // the other axis
      const lines = [];
      rects.forEach((r) => { const v = r[ax] + r[ax + 2]; if (v < 1 - EPS && !lines.some((x) => Math.abs(x - v) < EPS)) lines.push(v); });
      lines.forEach((pos) => {
        const items = [];
        rects.forEach((r, i) => {
          if (Math.abs(r[ax] + r[ax + 2] - pos) < EPS) items.push({ i, side: 0, a: r[o], b: r[o] + r[o + 2] });
          else if (Math.abs(r[ax] - pos) < EPS) items.push({ i, side: 1, a: r[o], b: r[o] + r[o + 2] });
        });
        items.sort((p, q) => p.a - q.a || p.side - q.side);
        let g = null;
        const flush = () => { if (g && g.before.length && g.after.length) { g.key = (ax ? 'y' : 'x') + ':' + g.before.join('.') + '|' + g.after.join('.'); out.push(g); } };
        items.forEach((it) => {
          const joins = g && (ax === 0 ? it.a <= g.b + EPS : it.a < g.b - EPS);
          if (!joins) { flush(); g = { ax, pos, a: it.a, b: it.b, before: [], after: [] }; }
          g.b = Math.max(g.b, it.b);
          (it.side ? g.after : g.before).push(it.i);
        });
        flush();
      });
    });
    return out;
  }
  function moveHandle(hd, pos) {
    const ax = hd.ax;
    const lo = Math.min(...hd.before.map((i) => rects[i][ax]));
    const hi = Math.max(...hd.after.map((i) => rects[i][ax] + rects[i][ax + 2]));
    pos = Math.max(lo + 0.2 * (hi - lo), Math.min(lo + 0.8 * (hi - lo), pos));
    hd.before.forEach((i) => { rects[i][ax + 2] = pos - rects[i][ax]; });
    hd.after.forEach((i) => { const end = rects[i][ax] + rects[i][ax + 2]; rects[i][ax] = pos; rects[i][ax + 2] = end - pos; });
    hd.pos = pos;
  }
  function placeHandle(el, hd) {
    const st = el.style;
    if (hd.ax === 0) { st.left = pct(hd.pos); st.top = pct(hd.a); st.height = pct(hd.b - hd.a); st.width = ''; }
    else { st.top = pct(hd.pos); st.left = pct(hd.a); st.width = pct(hd.b - hd.a); st.height = ''; }
  }
  function renderHandles() {
    const list = computeHandles();
    const seen = new Set();
    list.forEach((hd) => {
      seen.add(hd.key);
      let rec = handleEls.get(hd.key);
      if (!rec) {
        const el = h('button', { type: 'button', class: 'st-handle', 'aria-label': 'Resize panes', dataset: { axis: hd.ax ? 'y' : 'x' } });
        rec = { el, handle: hd };
        el.addEventListener('pointerdown', (e) => startDrag(e, rec));
        el.addEventListener('keydown', (e) => {
          const d = rec.handle.ax === 0 ? { ArrowLeft: -1, ArrowRight: 1 }[e.key] : { ArrowUp: -1, ArrowDown: 1 }[e.key];
          if (!d) return;
          e.preventDefault();
          moveHandle(rec.handle, rec.handle.pos + d * 0.02);
          layoutPanes(); renderHandles();
        });
        handleEls.set(hd.key, rec);
        handlesEl.append(el);
      }
      rec.handle = hd;
      placeHandle(rec.el, hd);
    });
    handleEls.forEach((rec, key) => { if (!seen.has(key)) { rec.el.remove(); handleEls.delete(key); } });
  }
  function startDrag(e, rec) {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = rec.el;
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
    drag = { rec, x: e.clientX, y: e.clientY, pos: rec.handle.pos };
    root.classList.add('st-dragging');
    el.classList.add('st-active');
    const move = (ev) => {
      if (!drag) return;
      const hd = rec.handle;
      const size = (hd.ax === 0 ? root.offsetWidth : root.offsetHeight) || 1;
      const delta = ((hd.ax === 0 ? ev.clientX - drag.x : ev.clientY - drag.y) / WS.scale()) / size;
      moveHandle(hd, drag.pos + delta);
      layoutPanes();
      renderHandles();
    };
    const end = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      drag = null;
      root.classList.remove('st-dragging');
      el.classList.remove('st-active');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  // ---------- panes ----------
  function layoutPanes() {
    const s = store.get();
    s.panes.forEach((p, i) => {
      const rec = paneRecs.get(p.id); const r = rects[i];
      if (!rec || !r) return;
      const st = rec.el.style;
      st.left = pct(r[0]); st.top = pct(r[1]); st.width = pct(r[2]); st.height = pct(r[3]);
      const e = edgesOf(r);
      ['left', 'right', 'top', 'bottom'].forEach((k) => rec.el.toggleAttribute('data-edge-' + k, e[k]));
    });
  }
  function makePane(pane) {
    const hl = h('span', { class: 'st-hl st-noanim', 'aria-hidden': 'true' });
    const add = h('button', { type: 'button', class: 'st-add', 'aria-label': 'New tab', 'aria-haspopup': 'menu', dataset: { menu: 'newtab:' + pane.id }, onclick: () => actions.toggleMenu('newtab:' + pane.id) }, WS.icon('plus', 13));
    const tabsEl = h('div', { class: 'st-tabs', role: 'tablist' }, hl, add);
    const strip = h('div', { class: 'st-strip' }, tabsEl);
    const body = h('div', { class: 'st-body' });
    const el = h('section', { class: 'st-pane', dataset: { paneId: pane.id } }, strip, body);
    el.addEventListener('pointerdown', () => actions.focusPane(pane.id), true);
    el.addEventListener('focusin', () => actions.focusPane(pane.id));
    const rec = { id: pane.id, el, strip, tabsEl, hl, add, body, tabs: new Map(), menu: null, fresh: true, hlKey: '' };
    if (window.ResizeObserver) { rec.ro = new ResizeObserver(() => syncHl(rec)); rec.ro.observe(tabsEl); }
    return rec;
  }
  function dropPane(rec) {
    paneRecs.delete(rec.id);
    if (rec.ro) rec.ro.disconnect();
    rec.el.classList.add('st-leaving');
    rec.el.inert = true;
    setTimeout(() => rec.el.remove(), motion() ? 200 : 0);
  }

  // ---------- tabs ----------
  function makeTab(pane, tab) {
    const icon = h('span', { class: 'st-tab-icon' });
    if (tab.kind === 'agent') icon.append(h('span', { class: 'st-dot' })); else icon.append(WS.icon(KIND_ICON[tab.kind] || 'file', 13));
    const title = h('span', { class: 'st-tab-title' });
    const sub = h('span', { class: 'st-tab-sub ws-mono' });
    const main = h('button', { type: 'button', class: 'st-tab-main', role: 'tab', onclick: () => actions.activateTab(pane.id, tab.id) }, icon, title, sub);
    const el = h('div', { class: 'st-tab', dataset: { tabId: tab.id, kind: tab.kind } }, main);
    let chev = null;
    if (tab.kind === 'agent') {
      chev = h('button', { type: 'button', class: 'st-tab-btn st-tab-chev', 'aria-label': 'Change harness', 'aria-haspopup': 'menu', dataset: { menu: 'harness:' + tab.id }, onclick: (e) => { e.stopPropagation(); actions.toggleMenu('harness:' + tab.id); } }, WS.icon('chev', 12));
      el.append(chev);
    }
    const x = h('button', { type: 'button', class: 'st-tab-btn st-tab-x', 'aria-label': 'Close tab', onclick: (e) => { e.stopPropagation(); actions.closeTab(pane.id, tab.id); } }, WS.icon('x', 10));
    el.append(x);
    return { el, main, icon, title, sub, chev, x };
  }
  function growTab(el, entering, done) {
    if (!motion() || !el.animate) { if (done) done(); return; }
    const cs = getComputedStyle(el);
    const full = { width: el.offsetWidth + 'px', paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight, marginLeft: cs.marginLeft, opacity: 1 };
    const none = { width: '0px', paddingLeft: '0px', paddingRight: '0px', marginLeft: '0px', opacity: 0 };
    el.classList.add('st-anim');
    const a = el.animate(entering ? [none, full] : [full, none], { duration: entering ? MED : 220, easing: EASE, fill: entering ? 'none' : 'forwards' });
    a.onfinish = a.oncancel = () => { el.classList.remove('st-anim'); if (done) done(); };
  }
  function renderTabs(s, pane, rec, solo) {
    const multi = s.panes.length > 1;
    const seen = new Set();
    pane.tabs.forEach((tab, i) => {
      seen.add(tab.id);
      let t = rec.tabs.get(tab.id);
      const isNew = !t;
      if (isNew) { t = makeTab(pane, tab); rec.tabs.set(tab.id, t); rec.tabsEl.insertBefore(t.el, rec.add); }
      const active = tab.id === rec.active;
      t.el.classList.toggle('st-active', active);
      t.el.classList.toggle('st-first', i === 0);
      t.main.setAttribute('aria-selected', String(active));
      const title = sel.tabTitle(s, tab);
      if (t.title.textContent !== title) t.title.textContent = title;
      const sub = ''; // agent tabs show the harness only: the branch lives in the sidebar (or the top bar when it is closed)
      if (t.sub.textContent !== sub) t.sub.textContent = sub;
      t.sub.hidden = !sub;
      t.x.setAttribute('aria-label', 'Close ' + title);
      if (tab.kind === 'agent') {
        const dot = t.icon.firstChild;
        const w = sel.tabWs(s, tab);
        dot.style.background = sel.statusColor(w.status) || '#ffb3c1';
        dot.classList.toggle('st-live', w.status === 'working');
        t.chev.hidden = !active;
        t.chev.setAttribute('aria-expanded', String(s.menu === 'harness:' + tab.id));
        t.chev.classList.toggle('st-open', s.menu === 'harness:' + tab.id);
      }
      if (isNew && !rec.fresh && !solo) growTab(t.el, true);
    });
    rec.tabs.forEach((t, id) => {
      if (seen.has(id)) return;
      rec.tabs.delete(id);
      t.el.classList.add('st-leaving');
      t.el.classList.remove('st-active');
      growTab(t.el, false, () => t.el.remove());
    });
    rec.add.setAttribute('aria-expanded', String(s.menu === 'newtab:' + pane.id));
    rec.add.classList.toggle('st-open', s.menu === 'newtab:' + pane.id);
  }
  // The active highlight is one element per strip that slides under the active tab.
  function syncHl(rec) {
    const t = rec.tabs.get(rec.active);
    if (!t) return;
    const key = t.el.offsetLeft + ':' + t.el.offsetWidth;
    if (key === rec.hlKey) return;
    rec.hlKey = key;
    rec.hl.style.left = t.el.offsetLeft + 'px';
    rec.hl.style.width = t.el.offsetWidth + 'px';
  }
  function track() {
    paneRecs.forEach(syncHl);
    paneRecs.forEach((rec) => { if (rec.menu) placeMenu(rec); });
    if (performance.now() < trackUntil) trackRaf = requestAnimationFrame(track); else trackRaf = 0;
  }
  function startTrack() {
    trackUntil = performance.now() + 700;
    paneRecs.forEach(syncHl);
    if (!trackRaf && motion()) trackRaf = requestAnimationFrame(track);
  }

  // ---------- new tab menu ----------
  function openNew(pane, kind) {
    const s = store.get();
    const has = (k) => s.panes.some((p) => p.tabs.some((t) => t.kind === k));
    actions.focusPane(pane.id);
    if (kind === 'term' && has('term')) return actions.addTerminal();
    if (kind === 'browser' && has('browser')) return actions.addBrowser();
    if (kind === 'agent') {
      // a second agent tab shows a workspace that is not on screen yet
      const shown = (wsId) => s.panes.some((p) => p.tabs.some((t) => t.kind === 'agent' && (t.ws || s.workspaceId) === wsId));
      const unpinned = s.panes.some((p) => p.tabs.some((t) => t.kind === 'agent' && !t.ws));
      const other = unpinned && s.workspaces.find((w) => !shown(w.id));
      return actions.openTab('agent', { paneId: pane.id, ws: other ? other.id : null });
    }
    actions.openTab(kind, { paneId: pane.id });
  }
  function placeMenu(rec) {
    const sc = WS.scale() || 1;
    const pr = rec.el.getBoundingClientRect(), br = rec.add.getBoundingClientRect();
    const pw = rec.el.offsetWidth;
    let left = (br.left - pr.left) / sc;
    left = Math.max(8, Math.min(left, pw - 200 - 12));
    rec.menu.style.left = left + 'px';
    rec.menu.style.top = (br.bottom - pr.top) / sc + 6 + 'px';
  }
  function renderMenu(s, pane, rec) {
    const open = s.menu === 'newtab:' + pane.id;
    if (open && !rec.menu) {
      rec.menu = h('div', { class: 'ws-menu st-menu', role: 'menu', 'aria-label': 'New tab', dataset: { menu: 'newtab:' + pane.id } },
        NEW_ITEMS.map(([kind, label, icon]) => h('button', { type: 'button', class: 'ws-menu-item', role: 'menuitem', onclick: () => openNew(pane, kind) }, WS.icon(icon, 14), label)));
      rec.el.append(rec.menu);
      placeMenu(rec);
    } else if (!open && rec.menu) { rec.menu.remove(); rec.menu = null; }
    rec.el.classList.toggle('st-has-menu', open);
  }

  // ---------- views ----------
  function mountView(v, ctx) {
    const def = WS.views[v.kind];
    if (!def) return;
    v.el.textContent = '';
    v.el.classList.remove('st-empty');
    try { v.inst = def.mount(v.el, ctx) || {}; } catch (e) { console.error('view mount failed: ' + v.kind, e); v.inst = {}; }
    v.live = true;
  }
  function destroyView(id) {
    const v = views.get(id);
    if (!v) return;
    views.delete(id);
    try { if (v.inst && v.inst.destroy) v.inst.destroy(); } catch (e) { console.error('view destroy failed: ' + v.kind, e); }
    v.el.classList.remove('st-on');
    v.el.classList.add('st-gone');
    setTimeout(() => v.el.remove(), motion() ? 180 : 0);
  }
  function renderViews(s, pane, rec, solo) {
    const focused = s.focusedPane === pane.id;
    pane.tabs.forEach((tab) => {
      const active = tab.id === rec.active;
      let v = views.get(tab.id);
      const fresh = !v;
      if (fresh) {
        v = { kind: tab.kind, inst: null, live: false, el: h('div', { class: 'st-view', dataset: { tabId: tab.id, kind: tab.kind } }) };
        views.set(tab.id, v);
      }
      if (v.el.parentNode !== rec.body) rec.body.append(v.el); // also re-homes a tab that moved panes
      const ctx = { el: v.el, pane, tab, solo, focused, active };
      if (!v.live) {
        if (WS.views[v.kind]) mountView(v, ctx);
        else { // the view's script is not loaded: a quiet stand-in so the stage works alone
          v.el.classList.add('st-empty');
          const title = sel.tabTitle(s, tab);
          if (v.el.textContent !== title) v.el.textContent = title;
        }
      }
      v.el.classList.toggle('st-on', active);
      v.el.inert = !active;
      v.el.setAttribute('aria-hidden', String(!active));
      if (v.live && !fresh && v.inst && v.inst.update) { try { v.inst.update(ctx); } catch (e) { console.error('view update failed: ' + v.kind, e); } }
    });
  }

  // ---------- render ----------
  function clearAll() {
    Array.from(views.keys()).forEach(destroyView);
    paneRecs.forEach((rec) => { if (rec.ro) rec.ro.disconnect(); rec.el.remove(); });
    paneRecs.clear();
    handleEls.forEach((rec) => rec.el.remove());
    handleEls.clear();
    rects = null; rectsLayout = null;
  }
  function render(s) {
    if (s.repo !== repo) { clearAll(); repo = s.repo; }
    if (!s.repo) return;
    if (rectsLayout !== s.layout + '/' + s.panes.length) resetRects(s);
    const solo = sel.solo(s);
    const multi = s.panes.length > 1;
    const liveTabs = new Set();
    root.classList.toggle('st-is-solo', solo);

    s.panes.forEach((pane) => {
      let rec = paneRecs.get(pane.id);
      if (!rec) { rec = makePane(pane); paneRecs.set(pane.id, rec); panesEl.append(rec.el); rec.el.classList.add('st-enter'); }
      const activeTab = sel.activeTab(pane);
      rec.active = activeTab.id;
      pane.tabs.forEach((t) => liveTabs.add(t.id));
      const el = rec.el;
      el.dataset.kind = activeTab.kind;
      el.classList.toggle('st-solo', solo);
      el.classList.toggle('st-multi', multi);
      el.classList.toggle('st-focused', s.focusedPane === pane.id);
      el.classList.toggle('st-first-active', pane.tabs[0].id === activeTab.id);
      rec.strip.inert = solo;
      renderTabs(s, pane, rec, solo);
      renderViews(s, pane, rec, solo);
      renderMenu(s, pane, rec);
    });
    paneRecs.forEach((rec) => { if (!s.panes.some((p) => p.id === rec.id)) dropPane(rec); });
    Array.from(views.keys()).forEach((id) => { if (!liveTabs.has(id)) destroyView(id); });

    layoutPanes();
    renderHandles();
    paneRecs.forEach((rec) => {
      if (!rec.fresh) return;
      // first paint of a pane: place the highlight without sliding in from the corner
      rec.hlKey = ''; syncHl(rec);
      void rec.hl.offsetWidth;
      rec.hl.classList.remove('st-noanim');
      rec.fresh = false;
    });
    startTrack();
  }

  WS.modules.stage = {
    mount(el) {
      root = el;
      root.classList.add('st-stage');
      panesEl = h('div', { class: 'st-panes' });
      handlesEl = h('div', { class: 'st-handles' });
      root.append(panesEl, handlesEl);
      store.subscribe(render);
      render(store.get());
      const again = () => { paneRecs.forEach((rec) => { rec.hlKey = ''; syncHl(rec); if (rec.menu) placeMenu(rec); }); };
      WS.on('resize', again);
      if (window.ResizeObserver) new ResizeObserver(again).observe(root);
    },
  };
})();
