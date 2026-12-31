// Top bar (traffic lights, sidebar toggle, repo switcher, layout picker, bell) and window-level overlays (toasts, confirm modal).
(function () {
  const { h, icon, store, actions, sel, data } = WS;

  // Collapse a keyed node out of a list, then remove it.
  function leave(el, ms) {
    if (el.dataset.leaving) return;
    el.dataset.leaving = '1';
    el.inert = true;
    if (WS.reducedMotion()) { el.remove(); return; }
    el.style.height = el.offsetHeight + 'px';
    void el.offsetHeight; // commit the start height so the collapse transitions
    el.classList.add('tb-leaving');
    setTimeout(() => el.remove(), ms || 340);
  }
  // Menus stay in the DOM; open/close is a class so both directions animate.
  function setOpen(menu, trigger, open) {
    menu.classList.toggle('tb-open', open);
    menu.inert = !open;
    if (trigger) trigger.setAttribute('aria-expanded', String(open));
  }

  // ---------------------------------------------------------------- top bar
  WS.modules.topbar = {
    mount(root) {
      root.classList.add('tb-bar');

      // left: traffic lights + sidebar toggle
      const sideBtn = h('button', { type: 'button', class: 'ws-iconbtn tb-side tb-repo-only', 'aria-label': 'Toggle sidebar', title: 'Toggle sidebar (Cmd+B)', onclick: () => actions.toggleSidebar() }, icon('sidebar', 15));
      const left = h('div', { class: 'tb-left' },
        h('div', { class: 'tb-lights', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')),
        sideBtn);

      // centre: "Workspace" label <-> repo switcher (+ " / branch" while the sidebar is closed)
      const label = h('span', { class: 'tb-label' }, 'Workspace');
      const repoName = h('span', { class: 'tb-switch-name' });
      const switcher = h('button', { type: 'button', class: 'tb-switch', 'data-menu': 'repo', 'aria-label': 'Switch repository', 'aria-haspopup': 'menu', title: 'Switch repository (Cmd+O)', onclick: () => actions.toggleMenu('repo') }, repoName, icon('updown', 13));
      const branchName = h('span', { class: 'tb-branch-name' });
      const branch = h('span', { class: 'tb-branch ws-mono' }, h('span', { class: 'tb-branch-slash', 'aria-hidden': 'true' }, '/'), branchName);
      const repoList = h('div', { class: 'tb-repo-list' });
      const repoMenu = h('div', { class: 'ws-menu tb-menu tb-repo-menu', 'data-menu': 'repo', role: 'menu', 'aria-label': 'Repositories' },
        repoList,
        h('div', { class: 'tb-divider' }),
        h('button', { type: 'button', class: 'ws-menu-item', role: 'menuitem', onclick: () => actions.closeRepo() }, icon('x', 14), h('span', null, 'Close repository')));
      const centre = h('div', { class: 'tb-centre' }, label, h('div', { class: 'tb-anchor tb-switch-wrap' }, switcher, branch, repoMenu));

      // right: layout picker + bell
      const layoutBtn = h('button', { type: 'button', class: 'ws-iconbtn tb-layout-btn', 'data-menu': 'layout', 'aria-label': 'Layout', 'aria-haspopup': 'menu', title: 'Layout', onclick: () => actions.toggleMenu('layout') }, icon('layout', 15));
      const layoutName = h('span', { class: 'tb-layout-name' });
      const tiles = {};
      const tileGrid = h('div', { class: 'tb-tiles' }, Object.keys(data.LAYOUTS).map((name) => {
        const t = h('button', { type: 'button', class: 'tb-tile', role: 'menuitemradio', 'aria-label': data.LAYOUT_LABELS[name], title: data.LAYOUT_LABELS[name],
          onclick: () => actions.setLayout(name),
          onpointerenter: () => (layoutName.textContent = data.LAYOUT_LABELS[name]),
          onfocus: () => (layoutName.textContent = data.LAYOUT_LABELS[name]) },
          h('span', { class: 'tb-diagram' }, data.LAYOUTS[name].map(([x, y, w, ht]) => h('span', { style: {
            left: 'calc(' + x * 100 + '% + 1px)', top: 'calc(' + y * 100 + '% + 1px)', width: 'calc(' + w * 100 + '% - 2px)', height: 'calc(' + ht * 100 + '% - 2px)' } }))));
        tiles[name] = t;
        return t;
      }));
      const currentLabel = () => (layoutName.textContent = data.LAYOUT_LABELS[store.get().layout] || '');
      tileGrid.addEventListener('pointerleave', currentLabel);
      tileGrid.addEventListener('focusout', currentLabel);
      const layoutMenu = h('div', { class: 'ws-menu tb-menu tb-layout-menu', 'data-menu': 'layout', role: 'menu', 'aria-label': 'Layout' },
        h('div', { class: 'tb-pop-head' }, h('span', { class: 'tb-pop-title' }, 'Layout'), layoutName), tileGrid);

      const badge = h('span', { class: 'tb-badge', 'aria-hidden': 'true' });
      const bellIcon = h('span', { class: 'tb-bell-icon' }, icon('bell', 15));
      const bell = h('button', { type: 'button', class: 'ws-iconbtn tb-bell', 'data-menu': 'attention', 'aria-label': 'Needs your attention', 'aria-haspopup': 'true', title: 'Needs your attention', onclick: () => actions.toggleMenu('attention') }, bellIcon, badge);
      const attnCount = h('span', { class: 'tb-attn-count' });
      const attnHead = h('div', { class: 'tb-pop-head' }, h('span', { class: 'tb-pop-title' }, 'Needs your attention'), attnCount);
      const attnList = h('div', { class: 'tb-attn-list' });
      const attnEmpty = h('div', { class: 'tb-attn-empty' }, 'Nothing needs you');
      const attnMenu = h('div', { class: 'ws-menu tb-menu tb-attn-menu', 'data-menu': 'attention', role: 'dialog', 'aria-label': 'Needs your attention' }, attnHead, attnList, attnEmpty);

      const right = h('div', { class: 'tb-right tb-repo-only' },
        h('div', { class: 'tb-anchor' }, layoutBtn, layoutMenu),
        h('div', { class: 'tb-anchor' }, bell, attnMenu));

      root.append(left, centre, right);

      // ----- repo open/closed
      store.watch((s) => s.repo, (repo) => {
        root.classList.toggle('tb-has-repo', !!repo);
        if (repo) repoName.textContent = repo; // keep the old name while it fades out
        sideBtn.inert = right.inert = switcher.inert = !repo;
      });
      store.watch((s) => s.sidebarOpen, (open) => sideBtn.setAttribute('aria-pressed', String(!!open)));

      // ----- branch beside the switcher, only while the sidebar is closed
      let swapTimer = 0;
      store.watch((s) => ({ show: !!s.repo && !s.sidebarOpen, branch: s.repo ? sel.ws(s).branch : null }), (v) => {
        const was = branch.classList.contains('tb-on');
        branch.classList.toggle('tb-on', v.show);
        branch.setAttribute('aria-hidden', String(!v.show));
        if (v.branch == null || v.branch === branchName.dataset.value) return;
        branchName.dataset.value = v.branch;
        clearTimeout(swapTimer);
        if (!was || !v.show || WS.reducedMotion()) { branchName.textContent = v.branch; branchName.classList.remove('tb-swap'); return; }
        branchName.classList.add('tb-swap'); // fade the old name out, then the new one in
        swapTimer = setTimeout(() => { branchName.textContent = branchName.dataset.value; branchName.classList.remove('tb-swap'); }, 150);
      });

      // ----- menus
      store.watch((s) => (s.repo ? s.menu : null), (menu) => {
        setOpen(repoMenu, switcher, menu === 'repo');
        setOpen(layoutMenu, layoutBtn, menu === 'layout');
        setOpen(attnMenu, bell, menu === 'attention');
        if (menu === 'layout') currentLabel();
      });

      // ----- repo list
      store.watch((s) => ({ repos: s.repos, repo: s.repo }), ({ repos, repo }) => {
        if (!repo) return; // closing: leave the list as it is while the bar fades
        repoList.replaceChildren(...repos.map((r) => h('button', { type: 'button', class: 'ws-menu-item tb-repo-item', role: 'menuitemradio', 'aria-checked': String(r.name === repo), onclick: () => actions.openRepo(r.name) },
          h('span', { class: 'tb-repo-text' }, h('span', { class: 'tb-repo-name' }, r.name), h('span', { class: 'tb-repo-path ws-mono' }, r.path)),
          h('span', { class: 'tb-check' }, r.name === repo ? icon('check', 14) : null))));
      });

      // ----- layout tiles
      store.watch((s) => s.layout, (layout) => {
        for (const name in tiles) tiles[name].setAttribute('aria-checked', String(name === layout));
        currentLabel();
      });

      // ----- bell + attention list
      let lastCount = null;
      const rows = new Map(); // wsId -> { el, title, branch, cmd }
      store.watch((s) => (s.repo ? sel.attention(s) : []), (items) => {
        const n = items.length;
        if (n) badge.textContent = n; // keep the digit while the badge pops out
        badge.classList.toggle('tb-on', n > 0);
        bell.setAttribute('aria-label', n ? 'Needs your attention: ' + n : 'Needs your attention');
        if (lastCount !== null && n > lastCount && !WS.reducedMotion()) {
          bellIcon.classList.remove('tb-shake');
          void bellIcon.offsetWidth;
          bellIcon.classList.add('tb-shake');
        }
        lastCount = n;

        attnCount.textContent = n === 1 ? '1 task' : n + ' tasks';
        attnMenu.classList.toggle('tb-empty', n === 0);

        const seen = new Set();
        items.forEach((it) => {
          seen.add(it.wsId);
          let r = rows.get(it.wsId);
          if (!r) {
            r = { branch: h('span', { class: 'tb-attn-branch ws-mono' }), title: h('span', { class: 'tb-attn-title' }), cmd: h('span', { class: 'tb-attn-cmd ws-mono' }) };
            r.el = h('div', { class: 'tb-attn-item' },
              h('button', { type: 'button', class: 'tb-attn-body', title: 'Go to workspace', onclick: () => actions.selectWorkspace(it.wsId) },
                h('span', { class: 'tb-attn-dot' }),
                h('span', { class: 'tb-attn-text' }, r.branch, r.title, r.cmd)),
              h('div', { class: 'tb-attn-actions' },
                h('button', { type: 'button', class: 'tb-btn tb-btn-primary', onclick: () => actions.answerApproval(it.wsId, true) }, 'Allow'),
                h('button', { type: 'button', class: 'tb-btn', onclick: () => actions.answerApproval(it.wsId, false) }, 'Deny')));
            rows.set(it.wsId, r);
            attnList.append(r.el);
          }
          r.branch.textContent = it.branch;
          r.title.textContent = it.title;
          r.cmd.textContent = it.detail;
          r.cmd.hidden = !it.detail;
        });
        rows.forEach((r, wsId) => { if (!seen.has(wsId)) { rows.delete(wsId); leave(r.el); } });
      });
    },
  };

  // ---------------------------------------------------------------- overlays
  WS.modules.overlays = {
    mount(root) {
      // ----- toasts
      const stack = h('div', { class: 'tb-toasts', role: 'status', 'aria-live': 'polite' });
      const toasts = new Map();
      store.watch((s) => s.toasts.map((t) => ({ id: t.id, text: t.text })), (list) => {
        const seen = new Set();
        list.forEach((t) => {
          seen.add(t.id);
          if (toasts.has(t.id)) return;
          const el = h('div', { class: 'tb-toast' }, h('span', { class: 'tb-toast-in' }, t.text));
          toasts.set(t.id, el);
          stack.append(el);
        });
        toasts.forEach((el, id) => { if (!seen.has(id)) { toasts.delete(id); leave(el); } });
      });

      // ----- confirm modal
      const title = h('h2', { class: 'tb-modal-title', id: 'tb-modal-title' });
      const body = h('p', { class: 'tb-modal-body', id: 'tb-modal-body' });
      const cancel = h('button', { type: 'button', class: 'tb-btn tb-btn-lg', onclick: () => actions.dismissConfirm() }, 'Cancel');
      const ok = h('button', { type: 'button', class: 'tb-btn tb-btn-lg tb-btn-danger', onclick: () => { const c = store.get().confirm; if (c && c.onConfirm) c.onConfirm(); if (store.get().confirm === c) actions.dismissConfirm(); } });
      const card = h('div', { class: 'tb-modal', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'tb-modal-title', 'aria-describedby': 'tb-modal-body' },
        title, body, h('div', { class: 'tb-modal-actions' }, cancel, ok));
      const scrim = h('div', { class: 'tb-scrim', onpointerdown: (e) => { if (e.target === scrim) actions.dismissConfirm(); } }, card);
      scrim.inert = true;
      let returnFocus = null;
      store.watch((s) => (s.confirm ? { title: s.confirm.title, body: s.confirm.body, label: s.confirm.confirmLabel } : null), (c) => {
        const open = !!c;
        if (c) { // keep the last text while the card fades out
          title.textContent = c.title || '';
          body.textContent = c.body || '';
          ok.textContent = c.label || 'Confirm';
        }
        const was = scrim.classList.contains('tb-open');
        scrim.classList.toggle('tb-open', open);
        scrim.inert = !open;
        if (open && !was) { returnFocus = document.activeElement; cancel.focus({ preventScroll: true }); }
        if (!open && was) { if (returnFocus && returnFocus.isConnected && returnFocus !== document.body) returnFocus.focus({ preventScroll: true }); returnFocus = null; }
      });

      root.append(stack, scrim);
    },
  };
})();
