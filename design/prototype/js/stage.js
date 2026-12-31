// Stage: panes, the split tree, tab strips (with tab drag-and-drop) and the pane bodies every view mounts into.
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
  const KIND_ICON = { term: 'term', browser: 'globe', draw: 'shapes', editor: 'code' };
  const NEW_ITEMS = [['agent', 'Agent', 'spark'], ['term', 'Terminal', 'term'], ['browser', 'Browser', 'globe'], ['editor', 'Editor', 'code'], ['draw', 'Diagrams', 'shapes']];

  let root, panesEl, handlesEl, dropEl;
  const paneRecs = new Map(); // pane id -> record
  const views = new Map(); // tab id -> { el, inst, kind, live }
  const handleEls = new Map(); // split id -> { el, split }
  let dnd = null; // a tab drag in progress
  let repo = null;
  let drag = null;
  let trackUntil = 0, trackRaf = 0;

  const pct = (v) => (v * 100).toFixed(4) + '%';
  const motion = () => !WS.reducedMotion();

  // ---------- handles (one per split in state.tree) ----------
  function edgesOf(r) {
    return { left: r[0] <= EPS, top: r[1] <= EPS, right: r[0] + r[2] >= 1 - EPS, bottom: r[1] + r[3] >= 1 - EPS };
  }
  function placeHandle(el, sp) {
    const st = el.style; const [x, y, w, ht] = sp.rect;
    if (sp.dir === 'row') { st.left = pct(x + w * sp.ratio); st.top = pct(y); st.height = pct(ht); st.width = ''; }
    else { st.top = pct(y + ht * sp.ratio); st.left = pct(x); st.width = pct(w); st.height = ''; }
  }
  function renderHandles(s) {
    const seen = new Set();
    sel.splits(s).forEach((sp) => {
      seen.add(sp.id);
      let rec = handleEls.get(sp.id);
      if (!rec) {
        const el = h('button', { type: 'button', class: 'st-handle', 'aria-label': 'Resize panes' });
        rec = { el, split: sp };
        el.addEventListener('pointerdown', (e) => startDrag(e, rec));
        el.addEventListener('keydown', (e) => {
          const d = rec.split.dir === 'row' ? { ArrowLeft: -1, ArrowRight: 1 }[e.key] : { ArrowUp: -1, ArrowDown: 1 }[e.key];
          if (!d) return;
          e.preventDefault();
          actions.setSplitRatio(rec.split.id, rec.split.ratio + d * 0.02);
        });
        handleEls.set(sp.id, rec);
        handlesEl.append(el);
      }
      rec.split = sp;
      rec.el.dataset.axis = sp.dir === 'row' ? 'x' : 'y';
      placeHandle(rec.el, sp);
    });
    handleEls.forEach((rec, key) => { if (!seen.has(key)) { rec.el.remove(); handleEls.delete(key); } });
  }
  function startDrag(e, rec) {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = rec.el;
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
    drag = { x: e.clientX, y: e.clientY, ratio: rec.split.ratio };
    root.classList.add('st-dragging');
    el.classList.add('st-active');
    const move = (ev) => {
      if (!drag) return;
      const sp = rec.split; const row = sp.dir === 'row';
      const size = ((row ? root.offsetWidth : root.offsetHeight) || 1) * (row ? sp.rect[2] : sp.rect[3]);
      const delta = ((row ? ev.clientX - drag.x : ev.clientY - drag.y) / WS.scale()) / size;
      actions.setSplitRatio(sp.id, drag.ratio + delta);
    };
    const end = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      drag = null;
      // let the last ratio paint before transitions come back
      requestAnimationFrame(() => { if (!drag) root.classList.remove('st-dragging'); });
      el.classList.remove('st-active');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  // ---------- panes ----------
  function layoutPanes(s) {
    const rects = sel.paneRects(s);
    s.panes.forEach((p) => {
      const rec = paneRecs.get(p.id); const r = rects[p.id];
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
    const mark = h('span', { class: 'st-mark', 'aria-hidden': 'true' });
    const tabsEl = h('div', { class: 'st-tabs', role: 'tablist' }, hl, add, mark);
    const strip = h('div', { class: 'st-strip' }, tabsEl);
    const body = h('div', { class: 'st-body' });
    const el = h('section', { class: 'st-pane', dataset: { paneId: pane.id } }, strip, body);
    el.addEventListener('pointerdown', () => actions.focusPane(pane.id), true);
    el.addEventListener('focusin', () => actions.focusPane(pane.id));
    const rec = { id: pane.id, el, strip, tabsEl, hl, add, mark, body, tabs: new Map(), menu: null, fresh: true, hlKey: '' };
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
    el.addEventListener('pointerdown', (e) => armTabDrag(e, pane.id, tab.id));
    let chev = null;
    if (tab.kind === 'agent') {
      chev = h('button', { type: 'button', class: 'st-tab-btn st-tab-chev', 'aria-label': 'Change harness', 'aria-haspopup': 'menu', dataset: { menu: 'harness:' + tab.id }, onclick: (e) => { e.stopPropagation(); actions.toggleMenu('harness:' + tab.id); } }, WS.icon('chev', 12));
      el.append(chev);
    }
    const x = h('button', { type: 'button', class: 'st-tab-btn st-tab-x', 'aria-label': 'Close tab', onclick: (e) => { e.stopPropagation(); actions.closeTab(pane.id, tab.id); } }, WS.icon('x', 10), h('span', { class: 'st-tab-dirty', 'aria-hidden': 'true' }));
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
    let prev = rec.hl;
    pane.tabs.forEach((tab, i) => {
      seen.add(tab.id);
      let t = rec.tabs.get(tab.id);
      const isNew = !t;
      if (isNew) { t = makeTab(pane, tab); rec.tabs.set(tab.id, t); }
      let next = prev.nextSibling; // keep DOM order in step with state order, stepping over tabs that are animating out
      while (next && next.classList.contains('st-leaving')) next = next.nextSibling;
      if (next !== t.el) rec.tabsEl.insertBefore(t.el, next);
      prev = t.el;
      const active = tab.id === rec.active;
      t.el.classList.toggle('st-active', active);
      t.el.classList.toggle('st-first', i === 0);
      t.main.setAttribute('aria-selected', String(active));
      const title = sel.tabTitle(s, tab);
      if (t.title.textContent !== title) t.title.textContent = title;
      const sub = ''; // agent tabs show the harness only: the branch lives in the sidebar (or the top bar when it is closed)
      if (t.sub.textContent !== sub) t.sub.textContent = sub;
      t.sub.hidden = !sub;
      t.x.setAttribute('aria-label', 'Close ' + title + (tab.dirty ? ' (unsaved changes)' : ''));
      t.el.classList.toggle('st-dirty', !!tab.dirty);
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
    const key = t.el.offsetLeft + (t.shift || 0) + ':' + t.el.offsetWidth;
    if (key === rec.hlKey) return;
    rec.hlKey = key;
    rec.hl.style.left = t.el.offsetLeft + (t.shift || 0) + 'px';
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
    if (kind === 'editor') return actions.openFile('README.md');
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

  // ---------- tab drag and drop ----------
  // Drag a tab to reorder it, move it to another pane's strip or body, or drop it on a pane's edge to split that pane.
  const DRAG_START = 5, EDGE = 0.28, GAP = 18;
  function armTabDrag(e, paneId, tabId) {
    if (e.button !== 0 || dnd || e.target.closest('.st-tab-btn')) return; // close and harness buttons are not drag handles
    const x0 = e.clientX, y0 = e.clientY;
    const move = (ev) => {
      if (dnd) return moveTabDrag(ev);
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_START * WS.scale()) return;
      beginTabDrag(paneId, tabId, x0, y0);
      if (dnd) moveTabDrag(ev); else stop();
    };
    const up = () => { stop(); if (dnd) endTabDrag(true); };
    const key = (ev) => { if (ev.key === 'Escape' && dnd) { ev.preventDefault(); ev.stopPropagation(); stop(); endTabDrag(false); } };
    const cancel = () => { stop(); if (dnd) endTabDrag(false); };
    function stop() {
      removeEventListener('pointermove', move, true); removeEventListener('pointerup', up, true);
      removeEventListener('pointercancel', cancel, true); removeEventListener('keydown', key, true);
    }
    addEventListener('pointermove', move, true); addEventListener('pointerup', up, true);
    addEventListener('pointercancel', cancel, true); addEventListener('keydown', key, true);
  }
  function beginTabDrag(paneId, tabId, x0, y0) {
    const rec = paneRecs.get(paneId); const t = rec && rec.tabs.get(tabId);
    if (!t || sel.solo(store.get())) return;
    const sc = WS.scale() || 1;
    const tr = t.el.getBoundingClientRect();
    const body = t.el.cloneNode(true);
    body.className = 'st-ghost-in';
    body.removeAttribute('data-tab-id');
    body.querySelectorAll('button').forEach((b) => { b.tabIndex = -1; b.removeAttribute('data-menu'); });
    const ghost = h('div', { class: 'st-ghost', 'aria-hidden': 'true' }, body);
    ghost.inert = true;
    root.append(ghost);
    dnd = { tabId, paneId, t, rec, ghost, gx: 0, gy: 0, offX: (x0 - tr.left) / sc, offY: (y0 - tr.top) / sc, target: null, anim: null, zoneShown: false };
    // the slot it leaves collapses
    t.el.classList.add('st-anim', 'st-src');
    if (t.el.animate) {
      const cs = getComputedStyle(t.el);
      dnd.anim = t.el.animate([
        { width: t.el.offsetWidth + 'px', paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight, marginLeft: cs.marginLeft, opacity: 1 },
        { width: '0px', paddingLeft: '0px', paddingRight: '0px', marginLeft: '0px', opacity: 0 }], { duration: motion() ? 200 : 1, easing: EASE, fill: 'forwards' });
    }
    if (rec.active === tabId) rec.el.classList.add('st-src-active');
    root.classList.add('st-dnd');
    startTrack();
    // swallow the click that follows the drag so the tab is not also activated
    const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    addEventListener('click', eat, true);
    dnd.uneat = () => setTimeout(() => removeEventListener('click', eat, true), 0);
  }
  function placeGhost(e) {
    const sc = WS.scale() || 1; const rr = root.getBoundingClientRect();
    dnd.gx = (e.clientX - rr.left) / sc - dnd.offX;
    dnd.gy = (e.clientY - rr.top) / sc - dnd.offY;
    dnd.ghost.style.transform = 'translate(' + dnd.gx.toFixed(1) + 'px,' + dnd.gy.toFixed(1) + 'px)';
  }
  // What is under the pointer: { paneId, zone:'strip', index } | { paneId, zone:'center'|'left'|'right'|'top'|'bottom' } | null
  function hitTest(e) {
    const s = store.get(); const sc = WS.scale() || 1;
    const x = e.clientX, y = e.clientY;
    for (const rec of paneRecs.values()) {
      const pr = rec.el.getBoundingClientRect();
      if (x < pr.left || x > pr.right || y < pr.top || y > pr.bottom) continue;
      const pane = sel.pane(s, rec.id); if (!pane) return null;
      const br = rec.body.getBoundingClientRect();
      if (y < br.top) { // the strip: insert before the first tab whose middle is right of the pointer
        const sl = rec.tabsEl.getBoundingClientRect().left;
        let index = 0;
        pane.tabs.forEach((tab) => {
          if (tab.id === dnd.tabId) return;
          const t = rec.tabs.get(tab.id);
          if (t && x > sl + (t.el.offsetLeft + t.el.offsetWidth / 2) * sc) index++;
        });
        return { paneId: rec.id, zone: 'strip', index };
      }
      const own = rec.id === dnd.paneId;
      if (own && pane.tabs.length === 1) return null; // its own only tab: nothing to do here
      const fx = (x - br.left) / (br.width || 1), fy = (y - br.top) / (br.height || 1);
      const d = { left: fx, right: 1 - fx, top: fy, bottom: 1 - fy };
      const side = Object.keys(d).reduce((a, b) => (d[b] < d[a] ? b : a));
      if (d[side] < EDGE) return { paneId: rec.id, zone: side };
      return own ? null : { paneId: rec.id, zone: 'center' };
    }
    return null;
  }
  function clearStripTarget() {
    paneRecs.forEach((rec) => {
      rec.mark.classList.remove('st-on');
      rec.add.style.transform = '';
      rec.tabs.forEach((t) => { if (t.shift) { t.shift = 0; t.el.style.transform = ''; } });
      rec.hlKey = ''; syncHl(rec);
    });
  }
  function showTarget(target) {
    const prev = dnd.target;
    const same = prev && target && prev.paneId === target.paneId && prev.zone === target.zone && prev.index === target.index;
    dnd.target = target;
    if (same || (!prev && !target)) return;
    clearStripTarget();
    if (!target || target.zone === 'strip') { dropEl.classList.remove('st-on'); dnd.zoneShown = false; }
    if (!target) return;
    const rec = paneRecs.get(target.paneId); const s = store.get(); const pane = sel.pane(s, target.paneId);
    const sc = WS.scale() || 1;
    if (target.zone === 'strip') { // neighbours slide apart around an insertion marker
      let i = 0, at = null, end = 0;
      pane.tabs.forEach((tab) => {
        if (tab.id === dnd.tabId) return;
        const t = rec.tabs.get(tab.id); if (!t) return;
        if (i >= target.index) { if (at == null) at = t.el.offsetLeft; t.shift = GAP; t.el.style.transform = 'translateX(' + GAP + 'px)'; }
        end = t.el.offsetLeft + t.el.offsetWidth;
        i++;
      });
      rec.add.style.transform = 'translateX(' + GAP + 'px)';
      rec.mark.style.left = (at == null ? end + 6 : at) + GAP / 2 - 1 + 'px';
      rec.mark.classList.add('st-on');
      rec.hlKey = ''; syncHl(rec);
      return;
    }
    // a body zone: the half nearest that edge, or the whole body for "move into this pane"
    const rr = root.getBoundingClientRect(); const br = rec.body.getBoundingClientRect();
    let x = (br.left - rr.left) / sc, y = (br.top - rr.top) / sc, w = br.width / sc, ht = br.height / sc;
    if (target.zone === 'left' || target.zone === 'right') { if (target.zone === 'right') x += w / 2; w /= 2; }
    if (target.zone === 'top' || target.zone === 'bottom') { if (target.zone === 'bottom') y += ht / 2; ht /= 2; }
    const st = dropEl.style;
    if (!dnd.zoneShown) dropEl.classList.add('st-noanim'); // appear in place, then glide between zones
    st.left = x + 4 + 'px'; st.top = y + 4 + 'px'; st.width = Math.max(0, w - 8) + 'px'; st.height = Math.max(0, ht - 8) + 'px';
    if (!dnd.zoneShown) { void dropEl.offsetWidth; dropEl.classList.remove('st-noanim'); }
    dropEl.dataset.zone = target.zone;
    dropEl.classList.add('st-on');
    dnd.zoneShown = true;
  }
  function moveTabDrag(e) {
    placeGhost(e);
    showTarget(hitTest(e));
  }
  // The ghost flies to wherever the tab ended up (its new slot, or back home), then fades.
  function landGhost(d, getEl) {
    const ghost = d.ghost;
    if (!motion()) { ghost.remove(); return; }
    ghost.classList.add('st-landing');
    const t0 = performance.now(); let gx = d.gx, gy = d.gy;
    const tick = (now) => {
      const el = getEl(); const k = (now - t0) / 260;
      if (el && el.isConnected && k < 1) {
        const sc = WS.scale() || 1; const rr = root.getBoundingClientRect(); const r = el.getBoundingClientRect();
        gx += ((r.left - rr.left) / sc - gx) * 0.26; gy += ((r.top - rr.top) / sc - gy) * 0.26;
        ghost.style.transform = 'translate(' + gx.toFixed(1) + 'px,' + gy.toFixed(1) + 'px)';
        requestAnimationFrame(tick);
      } else { ghost.classList.add('st-gone'); setTimeout(() => ghost.remove(), 140); }
    };
    requestAnimationFrame(tick);
  }
  function endTabDrag(drop, hard) {
    const d = dnd; if (!d) return;
    const target = drop ? d.target : null;
    clearStripTarget();
    dnd = null;
    dropEl.classList.remove('st-on');
    root.classList.remove('st-dnd');
    d.rec.el.classList.remove('st-src-active');
    if (d.uneat) d.uneat();
    const restore = () => { // the tab's own element comes back (cancel, or a reorder inside its strip)
      if (d.anim) d.anim.cancel();
      d.t.el.classList.remove('st-anim', 'st-src');
      if (d.t.el.isConnected) growTab(d.t.el, true);
    };
    if (hard) { if (d.anim) d.anim.cancel(); d.t.el.classList.remove('st-anim', 'st-src'); d.ghost.remove(); return; }
    const find = () => { for (const rec of paneRecs.values()) { const t = rec.tabs.get(d.tabId); if (t) return t.el; } return null; };
    if (!target) { restore(); startTrack(); landGhost(d, find); return; }
    if (target.zone === 'strip') actions.moveTab(d.tabId, target.paneId, target.index);
    else if (target.zone === 'center') actions.moveTab(d.tabId, target.paneId);
    else actions.splitPane(target.paneId, target.zone, d.tabId);
    // the store notifies in a microtask; by the next one the stage has rendered the result
    queueMicrotask(() => queueMicrotask(() => {
      const el = find();
      if (el === d.t.el) restore(); else d.t.el.classList.remove('st-src');
      startTrack();
      landGhost(d, find);
    }));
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
    if (dnd) endTabDrag(false, true);
    Array.from(views.keys()).forEach(destroyView);
    paneRecs.forEach((rec) => { if (rec.ro) rec.ro.disconnect(); rec.el.remove(); });
    paneRecs.clear();
    handleEls.forEach((rec) => rec.el.remove());
    handleEls.clear();
  }
  function render(s) {
    if (s.repo !== repo) { clearAll(); repo = s.repo; }
    if (!s.repo) return;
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

    layoutPanes(s);
    renderHandles(s);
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
      dropEl = h('div', { class: 'st-drop', 'aria-hidden': 'true' });
      root.append(panesEl, handlesEl, dropEl);
      store.subscribe(render);
      render(store.get());
      const again = () => { paneRecs.forEach((rec) => { rec.hlKey = ''; syncHl(rec); if (rec.menu) placeMenu(rec); }); };
      WS.on('resize', again);
      if (window.ResizeObserver) new ResizeObserver(again).observe(root);
    },
  };
})();
