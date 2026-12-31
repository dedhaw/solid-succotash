// Boot: size the window, keep #app's data attributes in step with state, mount modules, global keys.
(function () {
  const { store, actions, sel } = WS;
  const app = document.getElementById('app');

  function fit() {
    const s = Math.min(1, innerWidth / 1280, innerHeight / 800);
    WS._scale = s;
    app.style.width = Math.round(innerWidth / s) + 'px';
    app.style.height = Math.round(innerHeight / s) + 'px';
    app.style.transform = s < 1 ? 'scale(' + s + ')' : '';
    WS.emit('resize');
  }
  addEventListener('resize', fit);
  fit();

  store.watch(
    (s) => ({ repo: s.repo ? 'open' : 'none', sidebar: !s.repo ? 'pill' : s.sidebarOpen ? 'open' : 'closed', tray: sel.trayVisible(s) ? 'shown' : 'hidden', solo: String(sel.solo(s)), layout: s.layout, menu: s.menu || '' }),
    (v) => Object.assign(app.dataset, v)
  );

  const mounts = { topbar: 'topbar', welcome: 'welcome', sidebar: 'sidebar', stage: 'stage', tray: 'tray', overlays: 'overlays' };
  for (const name in mounts) {
    const m = WS.modules[name];
    if (!m) { console.warn('module not registered:', name); continue; }
    try { m.mount(document.getElementById(mounts[name])); } catch (e) { console.error('mount failed: ' + name, e); }
  }


  // Test hook for local checks only: index.html?do=openRepo,setLayout:cols2,toggleSidebar runs those actions on load.
  const doParam = new URLSearchParams(location.search).get('do');
  if (doParam) doParam.split(',').forEach((step) => { const [name, ...args] = step.split(':'); if (actions[name]) actions[name](...args); });
  addEventListener('keydown', (e) => {
    const s = store.get();
    const mod = e.metaKey || e.ctrlKey;
    const typing = /^(INPUT|TEXTAREA)$/.test(e.target.tagName) || e.target.isContentEditable;
    if (e.key === 'Escape') { if (s.confirm) actions.dismissConfirm(); else actions.closeMenu(); return; }
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 'o') { e.preventDefault(); s.repo ? actions.toggleMenu('repo') : actions.openRepo(); }
    else if (k === 'b' && !typing) { e.preventDefault(); actions.toggleSidebar(); }
    else if (/^[1-9]$/.test(k) && s.repo) { const w = s.workspaces[+k - 1]; if (w) { e.preventDefault(); actions.selectWorkspace(w.id); } }
    else if (k === '\\' && s.repo) { e.preventDefault(); actions.setLayout(s.layout === 'single' ? 'cols2' : 'single'); }
  });
  // close the open menu on a click outside it. Menus and the buttons that open them carry data-menu="<id>".
  addEventListener('pointerdown', (e) => {
    const s = store.get();
    if (s.menu && !(e.target.closest && e.target.closest('[data-menu]'))) actions.closeMenu();
  }, true);
})();
