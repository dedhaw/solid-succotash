// Right Environment tray: Files / Agents / Changes. Mounts into #tray. Owned by env (prefix env-).
(function () {
  const { h, icon, store, actions, sel } = WS;
  const TABS = [['files', 'Files'], ['agents', 'Agents'], ['changes', 'Changes']];
  const STATUS_LABEL = { working: 'Working', needs: 'Needs you', done: 'Done', idle: '' };
  const MED = 320;
  const dur = () => (WS.reducedMotion() ? 0 : MED);
  const reflow = (el) => void el.offsetWidth;
  // restart a one-shot CSS animation class
  function replay(el, cls) { el.classList.remove(cls); reflow(el); el.classList.add(cls); }
  // a block that animates its own height: fold(open, ...kids) -> element; toggle with setFold
  function fold(cls, open, ...kids) { return h('div', { class: 'env-fold ' + cls + (open ? ' is-open' : '') }, h('div', null, ...kids)); }
  function setFold(el, open) { el.classList.toggle('is-open', !!open); el.inert = !open; }

  const EXT = { tsx: ['code', '#7fb7c9'], ts: ['code', '#7fb7c9'], json: ['braces', '#d0a868'], css: ['braces', '#ffb3c1'], excalidraw: ['shapes', '#a9c08f'], md: ['text', '#aea698'] };
  const fileLook = (path) => EXT[path.split('.').pop()] || ['file', '#aea698'];

  WS.modules.tray = {
    mount(root) {
      // ================= shell =================
      const ind = h('span', { class: 'env-ind', 'aria-hidden': 'true' });
      const badge = h('span', { class: 'env-badge', hidden: true }, '0');
      const tabBtns = {};
      const pages = {};
      const tabsEl = h('div', { class: 'env-tabs', role: 'tablist', 'aria-label': 'Environment' }, ind,
        TABS.map(([id, label]) => (tabBtns[id] = h('button', { type: 'button', class: 'env-tab', role: 'tab', id: 'env-tab-' + id, 'aria-controls': 'env-page-' + id, 'aria-selected': 'false', onclick: () => actions.setTrayTab(id) }, label, id === 'agents' ? badge : null))));
      const pagesEl = h('div', { class: 'env-pages' },
        TABS.map(([id]) => (pages[id] = h('div', { class: 'env-page', role: 'tabpanel', id: 'env-page-' + id, 'aria-labelledby': 'env-tab-' + id, dataset: { page: id } }))));
      const scroll = h('div', { class: 'env-scroll ws-scroll' }, pagesEl);
      const panel = h('div', { class: 'env-panel' }, scroll);
      root.append(h('div', { class: 'env-tray' }, tabsEl, panel));

      // ---------- tab switching: indicator travels, panel height animates, pages crossfade ----------
      let curTab = null;
      let sizeTimer = 0;
      function placeInd(animate) {
        const b = tabBtns[curTab];
        if (!b) return;
        ind.classList.toggle('is-live', !!animate);
        ind.style.width = b.offsetWidth + 'px';
        ind.style.transform = 'translateX(' + b.offsetLeft + 'px)';
      }
      function showTab(tab) {
        if (!pages[tab]) tab = 'files';
        if (tab === curTab) return;
        const first = curTab === null;
        const dir = first ? 0 : TABS.findIndex((t) => t[0] === tab) > TABS.findIndex((t) => t[0] === curTab) ? 1 : -1;
        const h0 = panel.offsetHeight;
        const prev = curTab;
        curTab = tab;
        TABS.forEach(([id]) => {
          const on = id === tab;
          tabBtns[id].setAttribute('aria-selected', String(on));
          tabBtns[id].tabIndex = on ? 0 : -1;
          pages[id].inert = !on;
          if (id === prev) pages[id].style.setProperty('--env-shift', -10 * dir + 'px'); // leaves away from the new tab
          if (on && !first) { // enters from the side it lives on
            pages[id].style.transition = 'none';
            pages[id].style.setProperty('--env-shift', 10 * dir + 'px');
            reflow(pages[id]);
            pages[id].style.transition = '';
          }
          pages[id].classList.toggle('is-on', on);
        });
        scroll.scrollTop = 0;
        placeInd(!first);
        if (first) return;
        // FLIP the panel height: measure the incoming content (capped by the tray's max height), then transition to it
        clearTimeout(sizeTimer);
        panel.classList.remove('is-sizing');
        panel.style.height = '';
        const h1 = panel.offsetHeight;
        if (h0 === h1 || !dur()) return;
        panel.style.height = h0 + 'px';
        panel.classList.add('is-sizing');
        reflow(panel);
        panel.style.height = h1 + 'px';
        sizeTimer = setTimeout(() => { panel.classList.remove('is-sizing'); panel.style.height = ''; }, MED + 40);
      }
      tabsEl.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const i = TABS.findIndex((t) => t[0] === curTab);
        const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length][0];
        e.preventDefault();
        actions.setTrayTab(next);
        tabBtns[next].focus();
      });

      // ================= Files =================
      const openDirs = {};     // path -> bool (local; seeded from the data's open flags)
      const fileRows = {};     // path -> { row, dot }
      const dirEls = {};       // path -> { dir, row, kids, dot }
      let selectedFile = null;
      function buildNode(n, depth, parent) {
        const path = parent ? parent + '/' + n.name : n.name;
        const pad = { paddingLeft: 8 + depth * 16 + 'px' };
        const dot = h('span', { class: 'env-dot', 'aria-hidden': 'true' });
        if (n.dir) {
          openDirs[path] = !!n.open;
          const row = h('button', { type: 'button', class: 'env-row is-dir', style: pad, 'aria-expanded': String(!!n.open), onclick: () => toggleDir(path) },
            h('span', { class: 'env-chev' }, icon('chevr', 12)), h('span', { class: 'env-folder' }, icon('folder', 14)), h('span', { class: 'env-row-name' }, n.name), dot);
          const kids = fold('env-kids', n.open, (n.kids || []).map((k) => buildNode(k, depth + 1, path)));
          kids.inert = !n.open;
          const dir = h('div', { class: 'env-dir' + (n.open ? ' is-open' : '') }, row, kids);
          dirEls[path] = { dir, row, kids, dot };
          return dir;
        }
        const ico = h('span', { class: 'env-fico', style: { color: n.color || '#aea698' } }, icon(n.icon || 'file', 14, 1.8));
        const row = h('button', { type: 'button', class: 'env-row', style: pad, title: path, onclick: () => selectFile(path) },
          h('span', { class: 'env-chev' }), ico, h('span', { class: 'env-row-name' }, n.name), dot);
        fileRows[path] = { row, dot };
        return row;
      }
      function toggleDir(path) {
        const d = dirEls[path];
        const open = (openDirs[path] = !openDirs[path]);
        d.dir.classList.toggle('is-open', open);
        d.row.setAttribute('aria-expanded', String(open));
        setFold(d.kids, open);
      }
      function selectFile(path) {
        if (selectedFile && fileRows[selectedFile]) fileRows[selectedFile].row.classList.remove('is-sel');
        selectedFile = path;
        if (actions.openFile && !/\.excalidraw$/.test(path)) actions.openFile(path); else if (/\.excalidraw$/.test(path)) actions.openTab('draw');
        fileRows[path].row.classList.add('is-sel');
      }
      function markChanged(list) {
        const files = {}, dirs = {};
        list.forEach((c) => {
          files[c.path] = c.del === 0 ? 'new' : 'mod';
          const parts = c.path.split('/');
          for (let i = 1; i < parts.length; i++) dirs[parts.slice(0, i).join('/')] = true;
        });
        for (const p in fileRows) { const d = fileRows[p].dot; d.classList.toggle('is-on', !!files[p]); d.classList.toggle('is-new', files[p] === 'new'); }
        for (const p in dirEls) dirEls[p].dot.classList.toggle('is-on', !!dirs[p]);
      }
      pages.files.append(...WS.data.FILES.map((n) => buildNode(n, 0, '')));

      // ================= Agents =================
      // A tree: one row per workspace's main agent, its sub-agents indented under it.
      const agents = {};     // wsId -> { wrap, node, main, name, word, toggle, subs, list, st, kids:{id -> {wrap,row,name,st}} }
      const agentOpen = {};  // wsId -> bool (local; open unless collapsed by hand)
      function buildAgent(w) {
        const a = { st: null, kids: {} };
        a.name = h('span', { class: 'env-aname' });
        a.word = h('span', { class: 'env-aword' });
        a.main = h('button', { type: 'button', class: 'env-amain', onclick: () => actions.selectWorkspace(w.id) }, h('span', { class: 'env-sdot', 'aria-hidden': 'true' }), a.name, a.word);
        a.toggle = h('button', { type: 'button', class: 'env-atoggle', hidden: true, 'aria-label': 'Toggle sub-agents', onclick: () => {
          agentOpen[w.id] = agentOpen[w.id] === false;
          syncOpen(w.id);
        } }, icon('chevr', 12));
        a.list = h('div', { class: 'env-sublist' });
        a.subs = fold('env-subs', false, a.list);
        a.node = h('div', { class: 'env-anode', dataset: { ws: w.id } }, h('div', { class: 'env-arow' }, a.main, a.toggle), a.subs);
        a.wrap = fold('env-awrap', false, a.node);
        return a;
      }
      function syncOpen(wsId) {
        const a = agents[wsId];
        const has = Object.keys(a.kids).length > 0;
        const open = has && agentOpen[wsId] !== false;
        a.toggle.hidden = !has;
        a.toggle.setAttribute('aria-expanded', String(open));
        a.node.classList.toggle('is-open', open);
        setFold(a.subs, open);
      }
      function updateAgents(list, selId, animate) {
        const seen = {};
        let prevEl = null;
        list.forEach((w) => {
          seen[w.id] = true;
          let a = agents[w.id];
          if (!a) {
            a = agents[w.id] = buildAgent(w);
            if (prevEl) prevEl.after(a.wrap); else pages.agents.prepend(a.wrap);
            if (animate) reflow(a.wrap);
            a.wrap.classList.add('is-open');
          }
          prevEl = a.wrap;
          if (a.name.textContent !== w.harness) a.name.textContent = w.harness;
          if (a.st !== w.status) {
            const had = a.st !== null;
            a.st = w.status;
            a.node.dataset.status = w.status;
            a.word.textContent = w.status === 'needs' ? 'Needs you' : '';
            if (had && animate && w.status === 'needs') replay(a.word, 'is-swap');
          }
          a.node.classList.toggle('is-sel', w.id === selId);
          a.main.setAttribute('aria-current', w.id === selId ? 'true' : 'false');
          a.main.setAttribute('aria-label', w.harness + ', ' + w.branch + (STATUS_LABEL[w.status] ? ', ' + STATUS_LABEL[w.status].toLowerCase() : ''));
          // sub-agents, keyed by id
          const kidSeen = {};
          w.subs.forEach((k) => {
            kidSeen[k.id] = true;
            let c = a.kids[k.id];
            if (!c) {
              c = a.kids[k.id] = {};
              c.name = h('span', { class: 'env-subname' }, k.name);
              c.row = h('div', { class: 'env-sub' }, h('span', { class: 'env-subdot', 'aria-hidden': 'true' }), c.name);
              c.wrap = fold('env-subwrap', false, c.row);
              a.list.append(c.wrap);
              if (animate) reflow(c.wrap); else c.wrap.style.transition = 'none';
              c.wrap.classList.add('is-open');
              if (!animate) { reflow(c.wrap); c.wrap.style.transition = ''; }
            }
            if (c.name.textContent !== k.name) c.name.textContent = k.name;
            c.row.dataset.status = k.status;
          });
          for (const kid in a.kids) if (!kidSeen[kid]) {
            const c = a.kids[kid];
            delete a.kids[kid];
            c.wrap.classList.add('is-gone');
            c.wrap.classList.remove('is-open');
            setTimeout(() => c.wrap.remove(), dur() + 20);
          }
          syncOpen(w.id);
        });
        // closed workspaces: collapse, then drop
        for (const wsId in agents) if (!seen[wsId]) {
          const a = agents[wsId];
          delete agents[wsId];
          a.wrap.inert = true;
          a.wrap.classList.remove('is-open');
          setTimeout(() => a.wrap.remove(), dur() + 20);
        }
        const n = list.filter((w) => w.status === 'working' || w.status === 'needs').length;
        if (badge.textContent !== String(n) || badge.hidden !== (n === 0)) {
          badge.textContent = String(n);
          badge.hidden = n === 0;
          if (animate && n) replay(badge, 'is-tick');
          placeInd(animate);
        }
      }

      // ================= Changes =================
      const totalFiles = h('span');
      const totalAdd = h('span', { class: 'env-add' });
      const totalDel = h('span', { class: 'env-del' });
      const total = fold('env-total', false, h('div', null, totalFiles, h('span', { class: 'env-counts' }, totalAdd, ' ', totalDel)));
      const none = h('div', { class: 'env-none' }, 'No changes');
      const rowsEl = h('div', { class: 'env-crows' });
      pages.changes.append(total, none, rowsEl);
      let changeWs = null;
      let changeRows = {}; // path -> { wrap, add, del, a, d }
      const peekOpen = {}; // wsId + '\n' + path -> true (local)

      // a tiny made-up diff for a path: 3-5 lines
      const PEEKS = {
        'components/cart/totals.tsx': [['+', 'export function Totals({ cart }: Props) {'], ['+', '  const subtotal = sum(cart.items)'], ['+', '  const tax = subtotal * cart.taxRate'], ['+', '  return <TotalsRow total={subtotal + tax} />']],
        'app/checkout/page.tsx': [[' ', "import { Cart } from '@/components/cart'"], ['+', "import { Totals } from '@/components/cart/totals'"], [' ', '  <Cart items={cart.items} />'], ['-', '  <p>Total at next step</p>'], ['+', '  <Totals cart={cart} />']],
        'lib/auth.ts': [[' ', 'export async function afterLogin(req) {'], ['-', "  const next = req.cookies.get('next')"], ['+', '  const session = await getSession(req)'], ['+', "  const next = session?.next ?? '/'"], [' ', '  return redirect(next)']],
        'package.json': [[' ', '  "dependencies": {'], ['-', '    "next-auth": "^4.24.5",'], ['+', '    "next-auth": "^4.24.11",'], [' ', '    "react": "^18.3.1",']],
        'diagrams/architecture.excalidraw': [['+', '{ "type": "excalidraw", "version": 2,'], ['+', '  "elements": [{ "type": "rectangle",'], ['+', '    "id": "checkout", "x": 120, "y": 80 },']],
      };
      function peekLines(c) {
        if (PEEKS[c.path]) return PEEKS[c.path];
        const name = c.path.split('/').pop().replace(/\..*$/, '');
        return c.del ? [[' ', 'export function ' + name + '() {'], ['-', '  return null'], ['+', '  const data = load()'], ['+', '  return render(data)']] : [['+', 'export function ' + name + '() {'], ['+', '  return render(load())'], ['+', '}']];
      }
      function buildChangeRow(c, wsId) {
        const key = wsId + '\n' + c.path;
        const i = c.path.lastIndexOf('/');
        const [ico, color] = fileLook(c.path);
        const r = { a: c.add, d: c.del };
        r.add = h('span', { class: 'env-add' }, '+' + c.add);
        r.del = h('span', { class: 'env-del' }, '\u2212' + c.del);
        r.peek = fold('env-peek', !!peekOpen[key], h('div', { 'aria-label': 'Diff preview' }, peekLines(c).map(([s, t]) => h('div', { class: 'env-line' + (s === '+' ? ' is-add' : s === '-' ? ' is-del' : '') }, s + ' ' + t))));
        r.peek.inert = !peekOpen[key];
        r.btn = h('button', { type: 'button', class: 'env-crow', title: c.path, 'aria-expanded': String(!!peekOpen[key]), onclick: () => {
          const open = (peekOpen[key] = !peekOpen[key]);
          r.btn.setAttribute('aria-expanded', String(open));
          setFold(r.peek, open);
        } },
          h('span', { class: 'env-fico', style: { color } }, icon(ico, 14, 1.8)),
          h('span', { class: 'env-crow-text' }, h('span', { class: 'env-crow-name' }, c.path.slice(i + 1)), h('span', { class: 'env-crow-dir' }, i < 0 ? '' : c.path.slice(0, i))),
          h('span', { class: 'env-counts' }, r.add, ' ', r.del));
        r.wrap = fold('env-cwrap', false, r.btn, r.peek);
        return r;
      }
      function setCount(el, text, animate) {
        if (el.textContent === text) return;
        el.textContent = text;
        if (animate) replay(el, 'is-tick');
      }
      function updateChanges(wsId, list) {
        const fresh = wsId !== changeWs; // another workspace: swap the list without row-by-row motion
        if (fresh) {
          changeWs = wsId;
          changeRows = {};
          rowsEl.replaceChildren();
          if (curTab === 'changes') { rowsEl.style.animation = 'none'; reflow(rowsEl); rowsEl.style.animation = 'ws-fade var(--med) ease'; }
        }
        const seen = {};
        list.forEach((c) => {
          seen[c.path] = true;
          let r = changeRows[c.path];
          if (!r) {
            r = changeRows[c.path] = buildChangeRow(c, wsId);
            rowsEl.append(r.wrap);
            if (fresh) { r.wrap.style.transition = 'none'; r.wrap.classList.add('is-open'); reflow(r.wrap); r.wrap.style.transition = ''; }
            else { reflow(r.wrap); r.wrap.classList.add('is-open'); }
            return;
          }
          setCount(r.add, '+' + c.add, true);
          setCount(r.del, '\u2212' + c.del, true);
        });
        for (const p in changeRows) if (!seen[p]) {
          const r = changeRows[p];
          delete changeRows[p];
          r.wrap.inert = true;
          r.wrap.classList.remove('is-open');
          setTimeout(() => r.wrap.remove(), dur() + 20);
        }
        const n = list.length;
        totalFiles.textContent = n + (n === 1 ? ' file changed' : ' files changed');
        setCount(totalAdd, '+' + list.reduce((t, c) => t + c.add, 0), !fresh);
        setCount(totalDel, '\u2212' + list.reduce((t, c) => t + c.del, 0), !fresh);
        if (fresh) { total.style.transition = 'none'; setFold(total, n > 0); reflow(total); total.style.transition = ''; } else setFold(total, n > 0);
        none.hidden = n > 0;
        markChanged(list);
      }

      // ================= live state =================
      let primed = false;
      store.watch((s) => s.trayTab, showTab);
      store.watch(
        (s) => ({
          sel: s.workspaceId,
          list: s.workspaces.map((w) => ({ id: w.id, branch: w.branch, harness: w.harness, status: w.status, subs: (w.subagents || []).map((k) => ({ id: k.id, name: k.name, status: k.status })) })),
        }),
        (v) => updateAgents(v.list, v.sel, primed)
      );
      store.watch((s) => ({ ws: s.repo ? s.workspaceId : '', list: s.changes[s.workspaceId] || [] }), (v) => updateChanges(v.ws + '|' + (store.get().repo || ''), v.list));
      primed = true;

      // tab widths depend on the webfont and the window scale
      placeInd(false);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => placeInd(false));
      WS.on('resize', () => placeInd(false));
    },
  };
})();
