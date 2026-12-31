// Sidebar (pill <-> tray) and the welcome prompt. The morph itself is CSS driven by #app[data-sidebar];
// this file builds the DOM once and patches rows in place.
(function () {
  const { h, icon, store, actions, sel } = WS;
  const LEAVE_MS = 340;

  // ---------- welcome ----------
  WS.modules.welcome = {
    mount(el) {
      const btn = h('button', { type: 'button', class: 'sb-open', title: 'Open a repository', onclick: () => actions.openRepo() },
        h('span', null, 'Open a repository'),
        h('span', { class: 'sb-keys', 'aria-hidden': 'true' }, h('kbd', { class: 'sb-key' }, '\u2318'), h('kbd', { class: 'sb-key' }, 'O')));
      el.append(btn);
      // keep the hidden prompt out of the tab order while a repository is open
      store.watch((s) => !!s.repo, (open) => { el.inert = open; });
    },
  };

  // ---------- keyed rows with enter/leave motion ----------
  function enter(el) {
    if (WS.reducedMotion()) return;
    const target = el.offsetHeight;
    el.classList.add('sb-entering');
    el.style.height = '0px';
    void el.offsetHeight;
    el.style.height = target + 'px';
    setTimeout(() => { el.classList.remove('sb-entering'); el.style.height = ''; }, LEAVE_MS);
  }
  function leave(el) {
    if (WS.reducedMotion()) { el.remove(); return; }
    el.inert = true;
    el.style.height = el.offsetHeight + 'px';
    void el.offsetHeight;
    el.classList.add('sb-leaving');
    setTimeout(() => el.remove(), LEAVE_MS);
  }
  // Returns true when a row was added or removed.
  function sync(listEl, anchor, map, items, make, patch, animate) {
    const seen = new Set();
    let prev = anchor, changed = false;
    items.forEach((it, i) => {
      let node = map.get(it.id);
      if (!node) {
        node = make(it);
        map.set(it.id, node);
        listEl.insertBefore(node.el, prev ? prev.nextSibling : listEl.firstChild);
        if (animate) enter(node.el);
        changed = true;
      }
      patch(node, it, i);
      prev = node.el;
      seen.add(it.id);
    });
    map.forEach((node, id) => {
      if (seen.has(id)) return;
      map.delete(id);
      changed = true;
      if (animate) leave(node.el); else node.el.remove();
    });
    return changed;
  }
  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };

  // ---------- sidebar ----------
  WS.modules.sidebar = {
    mount(el) {
      let mounted = false;

      // workspaces
      const hl = h('div', { class: 'sb-hl sb-snap', 'aria-hidden': 'true' });
      const wsList = h('div', { class: 'sb-list' }, hl);
      const wsRows = new Map();
      function makeWs(w) {
        const dot = h('span', { class: 'sb-dot sb-none' });
        const hint = h('span', { class: 'sb-hint' });
        const branch = h('span', { class: 'sb-branch' });
        const sub = h('span', { class: 'sb-sub' });
        const main = h('button', { type: 'button', class: 'sb-row sb-row-ws', onclick: () => actions.selectWorkspace(w.id) },
          h('span', { class: 'sb-ico' }, icon('branch', 14)),
          h('span', { class: 'sb-text' }, branch, sub),
          h('span', { class: 'sb-meta' }, dot, hint));
        const acts = h('div', { class: 'sb-acts' },
          h('button', { type: 'button', class: 'ws-iconbtn sb-act', 'aria-label': 'Reveal ' + w.branch + ' in Finder', title: 'Reveal in Finder', onclick: () => actions.revealWorkspace(w.id) }, icon('folder', 13)),
          w.id !== 'main' && h('button', { type: 'button', class: 'ws-iconbtn sb-act sb-act-close', 'aria-label': 'Close workspace ' + w.branch, title: 'Close workspace', onclick: () => actions.requestCloseWorkspace(w.id) }, icon('x', 13)));
        return { el: h('div', { class: 'sb-item sb-ws' }, main, acts), main, dot, hint, branch, sub };
      }
      function patchWs(n, w, i) {
        const s = store.get();
        setText(n.branch, w.branch);
        setText(n.sub, w.sub || '');
        setText(n.hint, i < 9 ? '\u2318' + (i + 1) : '');
        n.main.title = w.branch;
        const color = sel.statusColor(w.status);
        n.dot.classList.toggle('sb-none', !color);
        n.dot.classList.toggle('sb-working', w.status === 'working');
        if (color) n.dot.style.backgroundColor = color;
        const on = w.id === s.workspaceId;
        n.main.classList.toggle('sb-sel', on);
        if (on) n.main.setAttribute('aria-current', 'true'); else n.main.removeAttribute('aria-current');
      }
      function placeHl() {
        const n = wsRows.get(store.get().workspaceId);
        hl.classList.toggle('sb-on', !!n);
        if (!n) return;
        hl.style.transform = 'translateY(' + n.el.offsetTop + 'px)';
        hl.style.height = n.el.offsetHeight + 'px';
      }
      function snapHl() { hl.classList.add('sb-snap'); placeHl(); void hl.offsetHeight; hl.classList.remove('sb-snap'); }
      // While rows collapse or grow, the selected row moves: keep the highlight glued to it frame by frame.
      let followUntil = 0, following = false;
      function followHl() {
        followUntil = performance.now() + LEAVE_MS + 60;
        if (following) return;
        following = true;
        hl.classList.add('sb-snap');
        const tick = () => {
          placeHl();
          if (performance.now() < followUntil) requestAnimationFrame(tick);
          else { following = false; void hl.offsetHeight; hl.classList.remove('sb-snap'); }
        };
        requestAnimationFrame(tick);
      }

      // terminals and browsers share one row shape
      function toolSection(kind, iconName, label, addLabel, add) {
        const list = h('div', { class: 'sb-list' });
        const head = h('div', { class: 'sb-item sb-head sb-head-add' }, h('span', { class: 'sb-label' }, label),
          h('button', { type: 'button', class: 'ws-iconbtn', 'aria-label': addLabel, title: addLabel, onclick: add }, icon('plus', 14)));
        list.append(head);
        const rows = new Map();
        const make = (t) => {
          const title = h('span', { class: 'sb-title' });
          const sub = h('span', { class: 'sb-sub' });
          const main = h('button', { type: 'button', class: 'sb-row', onclick: () => actions.openTab(kind, { ref: t.id }) }, h('span', { class: 'sb-ico' }, icon(iconName, 14)), title, sub);
          return { el: h('div', { class: 'sb-item' }, main), main, title, sub };
        };
        const patch = (n, t) => { setText(n.title, t.title); setText(n.sub, t.sub || ''); n.main.title = t.title; };
        return {
          list, rows,
          update(items) { sync(list, head, rows, items, make, patch, mounted); },
          mark(activeRef) { rows.forEach((n, id) => { const on = kind + ':' + id === activeRef; n.main.classList.toggle('sb-active', on); if (on) n.main.setAttribute('aria-current', 'true'); else n.main.removeAttribute('aria-current'); }); },
        };
      }
      const terms = toolSection('term', 'term', 'TERMINALS', 'New terminal', () => actions.addTerminal());
      const webs = toolSection('browser', 'globe', 'BROWSERS', 'New browser tab', () => actions.addBrowser());

      const content = h('div', { class: 'sb-content ws-scroll' },
        h('div', { class: 'sb-item sb-head' }, h('span', { class: 'sb-label' }, 'WORKSPACES')),
        wsList, terms.list, webs.list);
      const account = h('button', { type: 'button', class: 'sb-foot sb-account', 'aria-label': 'Account', title: 'Account', onclick: () => actions.toast('Account is not part of this prototype') }, icon('user', 18, 1.7));
      const settings = h('button', { type: 'button', class: 'sb-foot sb-settings', 'aria-label': 'Settings', title: 'Settings', onclick: () => actions.toast('Settings are not part of this prototype') }, icon('settings', 18, 1.7));
      el.append(content, account, settings);

      // stagger order: every visible item top to bottom
      function restagger() {
        let i = 0;
        content.querySelectorAll('.sb-item:not(.sb-leaving)').forEach((item) => item.style.setProperty('--i', i++));
      }

      store.watch((s) => ({ list: s.workspaces.map((w) => [w.id, w.branch, w.sub, w.status]), sel: s.workspaceId }), (v, s) => {
        const changed = sync(wsList, hl, wsRows, s.workspaces, makeWs, patchWs, mounted);
        restagger();
        if (!mounted) snapHl(); else if (changed && !WS.reducedMotion()) followHl(); else if (!following) placeHl();
      });
      const activeRef = (s) => {
        const p = sel.pane(s, s.focusedPane) || s.panes[0];
        const t = p && sel.activeTab(p);
        return s.repo && t && (t.kind === 'term' || t.kind === 'browser') ? t.kind + ':' + t.ref : '';
      };
      store.watch((s) => ({ t: s.terminals, b: s.browsers, a: activeRef(s) }), (v) => {
        terms.update(v.t); webs.update(v.b);
        terms.mark(v.a); webs.mark(v.a);
        restagger();
        if (mounted && !WS.reducedMotion()) followHl();
      });
      // hidden content must not take focus
      store.watch((s) => !!s.repo && s.sidebarOpen, (open) => { content.inert = !open; });

      // row heights depend on the web font; re-measure once it is in
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(snapHl);
      WS.on('resize', () => { if (!following) snapHl(); });
      mounted = true;
    },
  };
})();
