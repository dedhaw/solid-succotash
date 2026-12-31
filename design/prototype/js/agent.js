// Agent view: transcript, status pills, text bar and harness menu. Registers WS.views.agent.
(function () {
  const WS = window.WS;
  const { h, store, sel } = WS;
  const A = WS.actions;
  const PILLS = WS.data.PILLS;
  const NARROW = 520;

  const anim = (el, frames, ms) => (WS.reducedMotion() || !el.animate ? null : el.animate(frames, { duration: ms || 220, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }));

  // ---------- message nodes ----------
  function toolNode(m) {
    const verb = h('span', { class: 'ag-verb' }, h('span', { class: 'ag-verb-t' }, m.verb), h('span', { class: 'ag-ell', 'aria-hidden': 'true' }, h('i', null, '.'), h('i', null, '.'), h('i', null, '.')));
    const counts = h('span', { class: 'ag-counts' });
    const el = h('div', { class: 'ag-msg ag-tool' }, h('span', { class: 'ag-dot' }), verb, h('span', { class: 'ag-what' }, m.what), counts);
    el._verb = null; el._live = null; el._counts = null;
    el._patch = (msg, first) => {
      const live = !!msg.live;
      if (el._live !== live) { el._live = live; el.classList.toggle('ag-live', live); }
      if (el._verb !== msg.verb) {
        const t = verb.firstChild;
        t.textContent = msg.verb;
        if (!first) { verb.classList.remove('ag-swap'); void verb.offsetWidth; verb.classList.add('ag-swap'); }
        el._verb = msg.verb;
      }
      const ck = msg.add == null && msg.del == null ? '' : (msg.add || 0) + '/' + (msg.del || 0);
      if (el._counts !== ck) {
        el._counts = ck;
        counts.replaceChildren();
        if (ck) counts.append(h('span', { class: 'ag-add' }, '+' + (msg.add || 0)), ' ', h('span', { class: 'ag-del' }, '\u2212' + (msg.del || 0)));
      }
    };
    return el;
  }

  function approvalNode(m, getWsId) {
    const el = h('div', { class: 'ag-msg ag-approval' });
    el._state = null;
    el._patch = (msg, first) => {
      if (el._state === msg.state) return;
      const from = el._state; el._state = msg.state;
      const before = from && !first ? el.getBoundingClientRect().height : 0;
      if (msg.state === 'pending') {
        el.classList.remove('ag-done');
        el.replaceChildren(h('div', { class: 'ag-approval-card' },
          h('div', { class: 'ag-approval-text' }, h('span', { class: 'ag-approval-title' }, msg.title), h('span', { class: 'ag-approval-cmd' }, msg.cmd)),
          h('div', { class: 'ag-approval-btns' },
            h('button', { type: 'button', class: 'ag-btn', onclick: () => A.answerApproval(getWsId(), false) }, 'Deny'),
            h('button', { type: 'button', class: 'ag-btn ag-btn-primary', onclick: () => A.answerApproval(getWsId(), true) }, 'Allow'))));
      } else {
        el.classList.add('ag-done');
        el.replaceChildren(h('div', { class: 'ag-answered', dataset: { state: msg.state } }, h('span', { class: 'ag-dot' }),
          h('span', { class: 'ag-verb' }, msg.state === 'allowed' ? 'Allowed' : 'Denied'), h('span', { class: 'ag-what' }, msg.cmd)));
      }
      if (before && !WS.reducedMotion()) { // collapse the card to the one-line summary
        const after = el.getBoundingClientRect().height;
        el.style.height = before + 'px';
        void el.offsetHeight;
        el.style.height = after + 'px';
        setTimeout(() => { el.style.height = ''; }, 360);
      }
    };
    return el;
  }

  function msgNode(m, getWsId) {
    if (m.type === 'user') return h('div', { class: 'ag-msg ag-user' }, m.text);
    if (m.type === 'tool') return toolNode(m);
    if (m.type === 'approval') return approvalNode(m, getWsId);
    return h('div', { class: 'ag-msg ag-say' }, m.text);
  }

  // ---------- pill pieces ----------
  function pillNode(id, onGrip, onKey) {
    const grip = h('button', { type: 'button', class: 'ag-grip', 'aria-label': 'Move status item', title: 'Drag to reorder' }, h('i'), h('i'), h('i'), h('i'), h('i'), h('i'));
    grip.addEventListener('pointerdown', (e) => onGrip(e, id, grip));
    grip.addEventListener('keydown', (e) => onKey(e, id, grip));
    const el = h('div', { class: 'ag-pill', dataset: { id } }, grip);
    (PILLS[id] || []).forEach((sg) => {
      if (sg.kind === 'sep') el.append(h('span', { class: 'ag-seg-sep' }, '\u2502'));
      else if (sg.kind === 'bar') {
        const on = Math.max(0, Math.min(10, Math.round((sg.value || 0) * 10)));
        el.append(h('span', { class: 'ag-seg-bar', 'aria-hidden': 'true' }, h('span', { class: 'ag-bar-on' }, '\u2501'.repeat(on)), h('span', { class: 'ag-bar-off' }, '\u2500'.repeat(10 - on))));
      } else {
        const st = {};
        if (sg.color) st.color = sg.color;
        if (sg.bold) st.fontWeight = '700';
        el.append(h('span', { class: !sg.color && /^[\d$]/.test(sg.text) ? 'ag-seg-val' : null, style: st }, sg.text));
      }
    });
    return el;
  }
  function pillShort(id) {
    const segs = PILLS[id] || [];
    const first = segs.find((x) => x.kind === 'text') || { text: id };
    const word = (first.text.replace(/^[^A-Za-z0-9]+/, '').split(/\s+/)[0] || id).slice(0, 3);
    return { label: word, color: (segs.find((x) => x.color) || {}).color || '#aea698' };
  }

  // ---------- the view ----------
  function mount(host, ctx0) {
    let ctx = ctx0;
    let alive = true;
    let layer = null;        // { wsId, scroll, chat, nodes: Map, thinking }
    let narrow = false;
    let expanded = false;
    let fitCap = Infinity;   // most pills that fit the row at its current width
    let shownIds = [];       // pill ids drawn as pills right now, in order
    let pillKey = '';
    let wasSized = false;
    let lastW = 0;
    let drag = null;
    let menuEl = null, menuKey = '';
    let suppressClick = false;
    let wsId = null;
    const pillNodes = new Map();

    const body = h('div', { class: 'ag-body' });
    const selDot = h('span', { class: 'ag-sel-dot' });
    const selName = h('span', { class: 'ag-sel-name' });
    const selBtn = h('button', { type: 'button', class: 'ag-sel', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => A.toggleMenu(menuId()) }, selDot, selName, WS.icon('chev', 12));
    const selWrap = h('div', { class: 'ag-selwrap' }, selBtn);
    const stack = h('button', { type: 'button', class: 'ag-stack', hidden: true });
    const pillsEl = h('div', { class: 'ag-pills' }, stack);
    const input = h('input', { class: 'ag-input', type: 'text', placeholder: 'Ask anything', 'aria-label': 'Message', autocomplete: 'off', spellcheck: 'false' });
    const sendBtn = h('button', { type: 'button', class: 'ag-send', 'aria-label': 'Send', disabled: true, onclick: submit }, WS.icon('up', 14), h('span', { class: 'ag-send-stop' }));
    const bar = h('div', { class: 'ag-bar' }, input, h('button', { type: 'button', class: 'ws-iconbtn ag-attach', 'aria-label': 'Attach' }, WS.icon('clip', 15)), sendBtn);
    const foot = h('div', { class: 'ag-foot' }, h('div', { class: 'ag-row' }, selWrap, pillsEl), bar);
    const root = h('div', { class: 'ag-root', dataset: { solo: String(!!ctx.solo) } }, body, foot);
    host.append(root);

    const menuId = () => 'harness:' + ctx.tab.id;
    const liveTab = (s) => { for (const p of s.panes) for (const t of p.tabs) if (t.id === ctx.tab.id) return t; return ctx.tab; };
    const curWs = () => sel.tabWs(store.get(), liveTab(store.get()));

    // ----- composer -----
    function submit() {
      const text = input.value.trim();
      const w = curWs();
      if (!text || w.status === 'working') return;
      A.send(w.id, text);
      input.value = '';
      syncSend();
      input.focus();
    }
    function syncSend() {
      const working = curWs().status === 'working';
      sendBtn.disabled = working || !input.value.trim();
      sendBtn.dataset.working = String(working);
      sendBtn.setAttribute('aria-label', working ? 'Agent is working' : 'Send');
    }
    input.addEventListener('input', syncSend);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); } });
    input.addEventListener('focus', () => root.classList.add('ag-focus'));
    input.addEventListener('blur', () => root.classList.remove('ag-focus'));
    bar.addEventListener('pointerdown', (e) => { if (e.target === bar) { e.preventDefault(); input.focus(); } });

    // ----- transcript -----
    function newLayer(id) {
      const thinking = h('div', { class: 'ag-thinking', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'));
      const chat = h('div', { class: 'ag-chat', role: 'log', 'aria-live': 'polite' }, thinking);
      const scroll = h('div', { class: 'ag-scroll ws-scroll' }, chat);
      const L = { wsId: id, scroll, chat, nodes: new Map(), thinking, stick: true };
      scroll.addEventListener('scroll', () => { L.stick = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48; }, { passive: true });
      return L;
    }
    function toBottom(smooth) {
      if (!layer) return;
      const s = layer.scroll;
      const go = () => { if (smooth && !WS.reducedMotion() && s.scrollTo) s.scrollTo({ top: s.scrollHeight, behavior: 'smooth' }); else s.scrollTop = s.scrollHeight; };
      go();
      if (smooth) requestAnimationFrame(go);
    }
    function renderChat(s, w) {
      const msgs = s.chats[w.id] || [];
      const reset = layer && layer.wsId === w.id && layer.nodes.size > 0 && !msgs.some((m) => layer.nodes.has(m.id));
      let fresh = false;
      if (!layer || layer.wsId !== w.id || reset) { // another chat: crossfade
        const old = layer;
        layer = newLayer(w.id);
        if (old) {
          old.scroll.classList.add('ag-layer-out');
          setTimeout(() => old.scroll.remove(), WS.reducedMotion() ? 0 : 200);
          layer.scroll.classList.add('ag-layer-in');
        }
        body.append(layer.scroll);
        fresh = true;
      }
      const L = layer;
      const seen = new Set();
      let added = false;
      msgs.forEach((m) => {
        seen.add(m.id);
        let n = L.nodes.get(m.id);
        if (!n) {
          n = msgNode(m, () => L.wsId);
          n.dataset.id = m.id;
          if (!fresh) { n.classList.add('ag-new'); n.addEventListener('animationend', () => n.classList.remove('ag-new'), { once: true }); }
          L.nodes.set(m.id, n);
          L.chat.insertBefore(n, L.thinking);
          added = true;
          if (n._patch) n._patch(m, true);
        } else if (n._patch) n._patch(m, false);
      });
      L.nodes.forEach((n, id) => { if (!seen.has(id)) { n.remove(); L.nodes.delete(id); } });
      const last = msgs[msgs.length - 1];
      const think = w.status === 'working' && !(last && last.type === 'tool' && last.live);
      const was = L.thinking.classList.contains('ag-on');
      L.thinking.classList.toggle('ag-on', think);
      if (fresh) toBottom(false);
      else if (added || (think && !was)) toBottom(true);
    }

    // ----- harness menu -----
    function renderMenu(s, w) {
      const open = s.menu === menuId();
      selBtn.setAttribute('aria-expanded', String(open && !!ctx.solo));
      const key = open ? (ctx.solo ? 'up' : 'down') : '';
      if (key !== menuKey) {
        if (menuEl) { const gone = menuEl; gone.classList.add('ag-closing'); gone.removeAttribute('data-menu'); setTimeout(() => gone.remove(), 130); menuEl = null; }
        if (open) {
          menuEl = h('div', { class: 'ws-menu ag-menu ag-menu-' + key, role: 'menu', 'aria-label': 'Agent harness', dataset: { menu: menuId() } });
          WS.data.HARNESSES.forEach((name) => menuEl.append(h('button', { type: 'button', class: 'ws-menu-item', role: 'menuitemradio', dataset: { name }, onclick: () => A.setHarness(wsId, name) }, h('span', { class: 'ag-menu-dot' }), h('span', null, name))));
          (ctx.solo ? selWrap : root).append(menuEl);
        }
        menuKey = key;
      }
      if (menuEl) menuEl.querySelectorAll('.ws-menu-item').forEach((b) => {
        const on = b.dataset.name === w.harness;
        if ((b.getAttribute('aria-checked') === 'true') === on && b.hasAttribute('aria-checked')) return;
        b.setAttribute('aria-checked', String(on));
        const chk = b.querySelector('svg');
        if (on && !chk) b.append(WS.icon('check', 14)); else if (!on && chk) chk.remove();
      });
    }

    // ----- pills -----
    const rects = () => { const m = new Map(); pillNodes.forEach((n, id) => { if (n.isConnected) m.set(id, n.getBoundingClientRect()); }); if (!stack.hidden) m.set('#stack', stack.getBoundingClientRect()); return m; };
    function flip(before, skipId) {
      if (WS.reducedMotion()) return;
      const sc = WS.scale();
      const each = (n, id) => {
        if (id === skipId || !n.isConnected) return;
        const a = before.get(id); if (!a) return;
        const b = n.getBoundingClientRect();
        const dx = (a.left - b.left) / sc, dy = (a.top - b.top) / sc;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) anim(n, [{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }], 220);
      };
      pillNodes.forEach(each);
      if (!stack.hidden) each(stack, '#stack');
    }
    function placeShown(ids, animateNew) {
      pillNodes.forEach((n, id) => { if (!ids.includes(id) && n.isConnected) n.remove(); });
      let at = pillsEl.firstChild; // only touch nodes that are out of place: re-inserting restarts their animations
      ids.forEach((id) => {
        let n = pillNodes.get(id);
        if (!n) { n = pillNode(id, gripDown, gripKey); pillNodes.set(id, n); }
        if (n === at) { at = at.nextSibling; return; }
        if (!n.isConnected && animateNew) { n.classList.add('ag-new'); n.addEventListener('animationend', () => n.classList.remove('ag-new'), { once: true }); }
        pillsEl.insertBefore(n, at);
      });
      shownIds = ids.slice();
    }
    function drawStack(all, n) {
      const hidden = all.slice(n);
      const collapsible = expanded;
      stack.hidden = !hidden.length && !collapsible;
      stack.setAttribute('aria-expanded', String(expanded));
      stack.setAttribute('aria-label', expanded ? 'Show fewer status items' : hidden.length + ' more status item' + (hidden.length === 1 ? '' : 's'));
      stack.replaceChildren();
      if (expanded) { stack.append(h('span', { class: 'ag-circle ag-circle-less' }, WS.icon('chevr', 12))); return; }
      const named = hidden.length > 2 ? hidden.slice(0, 2) : hidden;
      named.forEach((id) => { const p = pillShort(id); stack.append(h('span', { class: 'ag-circle', dataset: { id }, style: { color: p.color } }, p.label)); });
      if (hidden.length > 2) stack.append(h('span', { class: 'ag-circle' }, '+' + (hidden.length - 2)));
    }
    function renderPills(s) {
      if (drag) return;
      const all = s.pills.filter((id) => PILLS[id]);
      const want = narrow ? 1 : Math.max(1, Math.min(s.pillsShown, all.length));
      if (expanded && want >= all.length) expanded = false;
      let n = expanded ? all.length : Math.min(want, fitCap);
      const key = all.join(',') + '|' + n + '|' + expanded;
      if (key === pillKey) return;
      const sized = pillsEl.clientWidth > 0;
      const first = !pillKey || !wasSized;
      wasSized = sized;
      pillKey = key;
      const before = rects();
      pillsEl.classList.toggle('ag-expanded', expanded);
      placeShown(all.slice(0, n), !first);
      drawStack(all, n);
      if (!expanded && sized) { // drop pills that do not fit on the line
        while (n > 1 && pillsEl.scrollWidth > pillsEl.clientWidth + 1) { n--; placeShown(all.slice(0, n), false); drawStack(all, n); }
        if (n < want) { fitCap = n; pillKey = all.join(',') + '|' + n + '|' + expanded; }
      }
      if (!first) flip(before);
    }
    const shownCount = () => shownIds.length;

    function gripKey(e, id, grip) {
      const d = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
      if (!d) return;
      const i = shownIds.indexOf(id), j = i + d;
      if (j < 0 || j >= shownIds.length) return;
      e.preventDefault();
      A.movePill(i, j);
      queueMicrotask(() => queueMicrotask(() => { const n = pillNodes.get(id); if (n) n.querySelector('.ag-grip').focus(); }));
    }
    function gripDown(e, id, grip) {
      if (e.button || drag) return;
      e.preventDefault();
      const node = pillNodes.get(id);
      const r = node.getBoundingClientRect();
      drag = { id, node, grip, pid: e.pointerId, offX: e.clientX - r.left, offY: e.clientY - r.top, tx: 0, ty: 0, order: shownIds.slice(), from: shownIds.indexOf(id), lock: 0, overStack: false };
      try { grip.setPointerCapture(e.pointerId); } catch (_) {}
      node.classList.add('ag-dragging');
      grip.addEventListener('pointermove', gripMove);
      grip.addEventListener('pointerup', gripUp);
      grip.addEventListener('pointercancel', gripUp);
    }
    function dragPlace(e) {
      const sc = WS.scale();
      const r = drag.node.getBoundingClientRect();
      const baseL = r.left - drag.tx * sc, baseT = r.top - drag.ty * sc;
      drag.tx = (e.clientX - drag.offX - baseL) / sc;
      drag.ty = Math.max(-40, Math.min(40, (e.clientY - drag.offY - baseT) / sc));
      if (!expanded) drag.ty *= 0.35;
      drag.node.style.transform = 'translate(' + drag.tx + 'px,' + drag.ty + 'px)';
    }
    const inRect = (r, x, y, pad) => x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
    function gripMove(e) {
      if (!drag) return;
      dragPlace(e);
      const x = e.clientX, y = e.clientY;
      const canStack = !expanded && !narrow && !stack.hidden && drag.order.length > 1;
      const over = canStack && inRect(stack.getBoundingClientRect(), x, y, 6);
      if (over !== drag.overStack) { drag.overStack = over; stack.classList.toggle('ag-drop', over); }
      if (over || performance.now() < drag.lock) return;
      const ci = drag.order.indexOf(drag.id);
      for (let ti = 0; ti < drag.order.length; ti++) {
        if (ti === ci) continue;
        const r = pillNodes.get(drag.order[ti]).getBoundingClientRect();
        if (!inRect(r, x, y, 4)) continue;
        const cx = (r.left + r.right) / 2;
        if ((ti > ci && x > cx) || (ti < ci && x < cx)) {
          const before = rects();
          drag.order.splice(ti, 0, drag.order.splice(ci, 1)[0]);
          drag.order.forEach((id) => pillsEl.insertBefore(pillNodes.get(id), stack));
          flip(before, drag.id);
          dragPlace(e);
          drag.lock = performance.now() + (WS.reducedMotion() ? 0 : 140);
        }
        break;
      }
    }
    function gripUp(e) {
      if (!drag) return;
      const d = drag;
      d.grip.removeEventListener('pointermove', gripMove);
      d.grip.removeEventListener('pointerup', gripUp);
      d.grip.removeEventListener('pointercancel', gripUp);
      try { d.grip.releasePointerCapture(d.pid); } catch (_) {}
      stack.classList.remove('ag-drop');
      d.node.classList.remove('ag-dragging');
      const to = d.order.indexOf(d.id);
      const n = d.order.length;
      drag = null;
      if (d.overStack && e.type === 'pointerup') { // onto the stack: one pill fewer
        d.node.style.transform = '';
        shownIds = d.order.slice();
        pillKey = '?';
        if (to !== d.from) A.movePill(d.from, to);
        A.movePill(to, n - 1);
        A.setPillsShown(n - 1);
        return;
      }
      anim(d.node, [{ transform: 'translate(' + d.tx + 'px,' + d.ty + 'px)' }, { transform: 'none' }], 180);
      d.node.style.transform = '';
      shownIds = d.order.slice();
      if (to !== d.from) { pillKey = '?'; A.movePill(d.from, to); }
    }

    // the stack: click expands/collapses; a named circle can be dragged out to the row
    let cdrag = null;
    stack.addEventListener('click', () => {
      if (suppressClick) { suppressClick = false; return; }
      expanded = !expanded;
      fitCap = Infinity;
      renderPills(store.get());
    });
    stack.addEventListener('pointerdown', (e) => {
      const c = e.target.closest && e.target.closest('.ag-circle[data-id]');
      suppressClick = false;
      if (!c || e.button || expanded || narrow) return;
      cdrag = { el: c, id: c.dataset.id, x: e.clientX, y: e.clientY, on: false, pid: e.pointerId };
      try { stack.setPointerCapture(e.pointerId); } catch (_) {}
    });
    stack.addEventListener('pointermove', (e) => {
      if (!cdrag) return;
      const sc = WS.scale();
      const dx = (e.clientX - cdrag.x) / sc, dy = (e.clientY - cdrag.y) / sc;
      if (!cdrag.on && Math.hypot(dx, dy) < 5) return;
      cdrag.on = true; cdrag.dx = dx; cdrag.dy = dy;
      cdrag.el.classList.add('ag-dragging');
      cdrag.el.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    });
    const circleUp = (e) => {
      if (!cdrag) return;
      const d = cdrag; cdrag = null;
      try { stack.releasePointerCapture(d.pid); } catch (_) {}
      if (!d.on) return;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      const sr = stack.getBoundingClientRect();
      const out = e.type === 'pointerup' && !inRect(sr, e.clientX, e.clientY, 2);
      if (!out) {
        anim(d.el, [{ transform: 'translate(' + d.dx + 'px,' + d.dy + 'px)' }, { transform: 'none' }], 180);
        d.el.style.transform = ''; d.el.classList.remove('ag-dragging');
        return;
      }
      const s = store.get();
      const from = s.pills.indexOf(d.id);
      let k = 0;
      shownIds.forEach((id) => { const r = pillNodes.get(id).getBoundingClientRect(); if ((r.left + r.right) / 2 < e.clientX) k++; });
      const n = shownCount();
      fitCap = Infinity;
      A.movePill(from, k);
      A.setPillsShown(n + 1);
    };
    stack.addEventListener('pointerup', circleUp);
    stack.addEventListener('pointercancel', circleUp);

    // ----- render -----
    function render() {
      if (!alive) return;
      const s = store.get();
      if (!s.repo) return;
      const tab = liveTab(s);
      const w = sel.tabWs(s, tab);
      wsId = w.id;
      const solo = String(!!ctx.solo);
      if (root.dataset.solo !== solo) { root.dataset.solo = solo; fitCap = Infinity; pillKey = pillKey && '?'; }
      const pane = host.closest('.st-pane');
      const corner = String(pane ? pane.hasAttribute('data-edge-left') && pane.hasAttribute('data-edge-bottom') : !!ctx.solo);
      if (root.dataset.corner !== corner) root.dataset.corner = corner;
      if (selName.textContent !== w.harness) selName.textContent = w.harness;
      if (selDot.dataset.status !== w.status) selDot.dataset.status = w.status;
      if (selBtn.dataset.menu !== menuId()) selBtn.dataset.menu = menuId();
      renderChat(s, w);
      syncSend();
      renderMenu(s, w);
      renderPills(s);
    }

    let wasActive = ctx.active !== false;
    const unsub = store.subscribe(() => { if (ctx.active !== false) render(); });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
      const wd = entries[0].contentRect.width;
      if (layer && layer.stick) toBottom(false); // keep the end of the chat in view as the pane resizes
      if (!wd || Math.abs(wd - lastW) < 0.5) return;
      const grew = wd > lastW;
      lastW = wd;
      const nw = wd < NARROW;
      const flipNarrow = nw !== narrow;
      if (flipNarrow) { narrow = nw; if (narrow) expanded = false; }
      const overflow = !expanded && pillsEl.scrollWidth > pillsEl.clientWidth + 1;
      if (!flipNarrow && !overflow && !(grew && fitCap !== Infinity) && wasSized) return;
      fitCap = Infinity;
      pillKey = pillKey && '?';
      if (!drag && store.get().repo) renderPills(store.get());
    }) : null;
    if (ro) ro.observe(root);
    render();

    return {
      update(next) {
        ctx = next || ctx;
        const act = ctx.active !== false;
        if (act) { render(); if (!wasActive) toBottom(false); }
        wasActive = act;
      },
      destroy() {
        alive = false;
        unsub();
        if (ro) ro.disconnect();
        root.remove();
      },
    };
  }

  WS.views.agent = { mount };
})();
