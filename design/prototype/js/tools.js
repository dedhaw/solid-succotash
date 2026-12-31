// Terminal and browser views (module: tools, prefix tl-).
// State is kept per ctx.tab.ref in the maps below so a tab that is closed and reopened comes back as it was.
(function () {
  const WS = window.WS;
  const { h, store, actions, sel } = WS;
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const c = (cls, text) => '<span class="tl-c-' + cls + '">' + text + '</span>';
  const isField = (el) => !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
  // main.js skips Cmd/Ctrl+B while an input has focus; our inputs hold focus most of the time, so pass it on.
  function passSidebarKey(e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); actions.toggleSidebar(); return true; }
    return false;
  }

  // =====================================================================================
  // Terminal
  // =====================================================================================
  const terms = new Map(); // ref -> model
  const MAX_LINES = 400;

  const DEV_LINES = [
    [c('mu', '&gt; storefront@0.1.0 dev'), 260],
    [c('mu', '&gt; next dev'), 90],
    [' ', 380],
    ['  ' + c('hi', 'Local:') + '   http://localhost:3000', 120],
    ['  ' + c('ok', '✓') + ' Ready in 1.2s', 620],
    ['  ' + c('mu', '○ Compiling /checkout ...'), 520],
    ['  ' + c('ok', '✓') + ' Compiled /checkout in 640ms', 640],
    ['  GET /checkout ' + c('ok', '200') + ' in 712ms', 240],
    ['  GET /api/cart ' + c('ok', '200') + ' in 38ms', 160],
    ['  ' + c('ok', '✓') + ' Ready', 200],
  ];
  const TESTS = [
    ['tests/cart/totals.test.ts', 7, 12], ['tests/cart/line-item.test.ts', 5, 9], ['tests/checkout/page.test.tsx', 8, 41], ['tests/checkout/actions.test.ts', 6, 18],
    ['tests/lib/auth.test.ts', 6, 23], ['tests/lib/stripe.test.ts', 4, 31], ['tests/components/button.test.tsx', 3, 8], ['tests/app/layout.test.tsx', 3, 15],
  ];

  function termModel(ref) {
    const owner = store.get().terminals.find((t) => t.id === ref) || null;
    let m = terms.get(ref);
    if (!m || m.owner !== owner) { // new terminal, or the repo was reopened and the id reused
      m = { owner, lines: [], hist: [], queue: [], busy: false, booted: false, typed: null };
      terms.set(ref, m);
    }
    return m;
  }
  function promptHTML() {
    const s = store.get();
    return c('ok', '→') + ' ' + c('ac', esc(s.repo || 'storefront')) + ' git:(' + c('pop', esc(sel.ws(s).branch)) + ') ';
  }
  // Fake commands. Each returns a list of queue steps.
  function runCommand(m, raw) {
    const cmd = raw.trim().replace(/\s+/g, ' ');
    const L = (html, d) => ({ t: 'line', html, d: d == null ? 40 : d });
    const s = store.get();
    if (!cmd) return [];
    if (cmd === 'clear') return [{ t: 'clear' }];
    if (cmd === 'help') return [
      L(c('hi', 'Commands')), L('  ls           list files'), L('  git status   show changed files'), L('  npm test     run the tests'),
      L('  npm run dev  start the dev server'), L('  clear        clear the screen'), L('  help         show this list'),
    ];
    if (cmd === 'ls') return [
      L(['app', 'components', 'diagrams', 'lib', 'node_modules', 'tests'].map((d) => c('info', d)).join('  ')),
      L(['README.md', 'package.json', 'tsconfig.json'].join('  ')),
    ];
    if (cmd === 'pwd') return [L(esc(sel.ws(s).path.replace(/^~/, '/Users/you')))];
    if (/^echo( |$)/.test(cmd)) return [L(esc(cmd.slice(5)) || ' ')];
    if (cmd === 'git status') {
      const w = sel.ws(s); const ch = s.changes[w.id] || [];
      const out = [L('On branch ' + esc(w.branch), 120)];
      if (!ch.length) out.push(L('nothing to commit, working tree clean'));
      else {
        out.push(L('Changes not staged for commit:'), L(c('mu', '  (use "git add &lt;file&gt;..." to update what will be committed)')));
        ch.forEach((f) => out.push(L(c('bad', '\tmodified:   ' + esc(f.path)))));
        out.push(L(' '), L('no changes added to commit'));
      }
      return out;
    }
    if (cmd === 'npm test' || cmd === 'npm run test') {
      const out = [L(c('mu', '&gt; storefront@0.1.0 test'), 240), L(c('mu', '&gt; vitest run'), 80), L(' ', 420)];
      let total = 0;
      TESTS.forEach(([file, n, ms], i) => { total += n; out.push(L(' ' + c('ok', '✓') + ' ' + file + ' ' + c('mu', '(' + n + ' tests) ' + ms + 'ms'), 190 + (i % 3) * 110)); });
      out.push(L(' ', 320), L(c('mu', ' Test Files  ') + c('ok', TESTS.length + ' passed') + c('mu', ' (' + TESTS.length + ')'), 60),
        L(c('mu', '      Tests  ') + c('ok', total + ' passed') + c('mu', ' (' + total + ')'), 60), L(c('mu', '   Duration  ') + '1.84s', 60));
      return out;
    }
    if (cmd === 'npm run dev') return DEV_LINES.map(([html, d]) => L(html, d));
    return [L('command not found: ' + esc(cmd.split(' ')[0]), 60)];
  }

  WS.views.term = {
    mount(el, ctx) {
      const m = termModel(ctx.tab.ref);
      let active = !!ctx.active, focusedPane = !!ctx.focused, timer = null, dead = false, histAt = -1, draft = '';

      const out = h('div', { class: 'tl-term-out' });
      const live = h('div', { class: 'tl-ln tl-term-live' });
      const scroll = h('div', { class: 'tl-term-scroll ws-scroll' }, out, live);
      const input = h('input', { class: 'tl-term-input', type: 'text', 'aria-label': 'Terminal input', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
      const root = h('div', { class: 'tl-term', dataset: { busy: 'false', focus: 'false', typing: 'false' } }, scroll, input);
      el.append(root);

      const toBottom = () => { scroll.scrollTop = scroll.scrollHeight; };
      function lineEl(html, fresh) { const d = h('div', { class: 'tl-ln' + (fresh ? ' tl-ln-new' : ''), html }); return d; }
      function addLine(html) {
        m.lines.push(html);
        out.append(lineEl(html, true));
        while (m.lines.length > MAX_LINES) { m.lines.shift(); out.firstChild.remove(); }
      }
      function drawLive() {
        root.dataset.busy = String(m.busy);
        root.dataset.typing = String(m.typed != null);
        if (m.typed != null) live.innerHTML = promptHTML() + c('hi', esc(m.typed)) + '<span class="tl-cur"></span>';
        else if (m.busy) live.innerHTML = '<span class="tl-cur"></span>';
        else {
          const v = input.value;
          const at = document.activeElement === input ? Math.min(input.selectionStart == null ? v.length : input.selectionStart, v.length) : v.length;
          live.innerHTML = promptHTML() + c('hi', esc(v.slice(0, at))) + '<span class="tl-cur">' + esc(v.charAt(at)) + '</span>' + c('hi', esc(v.slice(at + 1)));
        }
        toBottom();
      }

      // ----- the stream: one step at a time, paused while the tab is in the background -----
      function apply(step) {
        if (step.t === 'line') addLine(step.html);
        else if (step.t === 'clear') { m.lines.length = 0; out.textContent = ''; }
        else if (step.t === 'char') m.typed = (m.typed || '') + step.ch;
        else if (step.t === 'prompt') m.typed = '';
        else if (step.t === 'enter') { addLine(promptHTML() + c('hi', esc(m.typed || ''))); m.typed = null; }
        else if (step.t === 'done') { m.busy = false; m.typed = null; }
      }
      function pump() {
        if (dead || timer) return;
        if (WS.reducedMotion()) { while (m.queue.length) apply(m.queue.shift()); drawLive(); return; }
        if (!active || !m.queue.length) return;
        timer = setTimeout(() => {
          timer = null;
          if (dead) return;
          const step = m.queue.shift();
          if (step) { apply(step); drawLive(); }
          pump();
        }, m.queue[0].d || 0);
      }
      function enqueue(steps) { m.busy = true; m.queue.push(...steps, { t: 'done', d: 120 }); drawLive(); pump(); }
      function typeSteps(text) {
        const steps = [{ t: 'prompt', d: 0 }];
        text.split('').forEach((ch, i) => steps.push({ t: 'char', ch, d: i ? 55 + ((i * 37) % 60) : 520 }));
        steps.push({ t: 'enter', d: 320 });
        return steps;
      }
      function interrupt() {
        if (!m.busy) { addLine(promptHTML() + c('hi', esc(input.value)) + '^C'); input.value = ''; drawLive(); return; }
        clearTimeout(timer); timer = null;
        if (m.typed != null) apply({ t: 'enter' });
        m.queue.length = 0;
        addLine('^C');
        apply({ t: 'done' });
        drawLive();
      }
      function submit() {
        const raw = input.value;
        input.value = ''; histAt = -1; draft = '';
        addLine(promptHTML() + c('hi', esc(raw)));
        if (raw.trim() && m.hist[m.hist.length - 1] !== raw.trim()) m.hist.push(raw.trim());
        const steps = runCommand(m, raw);
        if (steps.length) enqueue(steps); else drawLive();
      }

      // ----- typing -----
      input.addEventListener('keydown', (e) => {
        if (passSidebarKey(e)) return;
        if (e.ctrlKey && e.key.toLowerCase() === 'c') { e.preventDefault(); interrupt(); return; }
        if (e.ctrlKey && e.key.toLowerCase() === 'l') { e.preventDefault(); apply({ t: 'clear' }); drawLive(); return; }
        if (m.busy) { if (!e.metaKey && !e.ctrlKey && e.key !== 'Tab') e.preventDefault(); return; }
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          if (!m.hist.length) return;
          if (histAt < 0) { if (e.key === 'ArrowDown') return; draft = input.value; histAt = m.hist.length; }
          histAt += e.key === 'ArrowUp' ? -1 : 1;
          if (histAt < 0) histAt = 0;
          if (histAt >= m.hist.length) { histAt = -1; input.value = draft; }
          else input.value = m.hist[histAt];
          input.setSelectionRange(input.value.length, input.value.length);
          drawLive();
        } else if (e.key === 'Tab') e.preventDefault();
        else requestAnimationFrame(drawLive); // caret moves (arrows, Home, End)
      });
      input.addEventListener('input', () => { if (m.busy) input.value = ''; drawLive(); });
      input.addEventListener('focus', () => { root.dataset.focus = 'true'; drawLive(); });
      input.addEventListener('blur', () => { root.dataset.focus = 'false'; drawLive(); });
      root.addEventListener('click', () => {
        const picked = window.getSelection && String(window.getSelection());
        if (!picked) input.focus({ preventScroll: true });
      });
      const takeFocus = () => requestAnimationFrame(() => { if (!dead && active && focusedPane && !isField(document.activeElement)) input.focus({ preventScroll: true }); });

      // ----- first paint -----
      m.lines.forEach((html) => out.append(lineEl(html)));
      const stopBranch = store.watch((s) => [s.repo, sel.ws(s).branch], () => drawLive());
      if (!m.booted) { m.booted = true; enqueue(typeSteps('npm run dev').concat(DEV_LINES.map(([html, d]) => ({ t: 'line', html, d })))); }
      else { drawLive(); pump(); }
      if (active && focusedPane) takeFocus();

      return {
        update(next) {
          const was = active && focusedPane;
          active = !!next.active; focusedPane = !!next.focused;
          if (!active) { clearTimeout(timer); timer = null; if (document.activeElement === input) input.blur(); }
          else { requestAnimationFrame(toBottom); pump(); }
          if (active && focusedPane && !was) takeFocus();
        },
        destroy() {
          dead = true; clearTimeout(timer); timer = null; stopBranch();
          // finish whatever was still streaming so the terminal reads complete if it is opened again
          while (m.queue.length) {
            const step = m.queue.shift();
            if (step.t === 'line') m.lines.push(step.html);
            else if (step.t === 'clear') m.lines.length = 0;
            else if (step.t === 'char') m.typed = (m.typed || '') + step.ch;
            else if (step.t === 'prompt') m.typed = '';
            else if (step.t === 'enter') { m.lines.push(promptHTML() + c('hi', esc(m.typed || ''))); m.typed = null; }
          }
          m.busy = false; m.typed = null;
          if (!store.get().repo) terms.delete(ctx.tab.ref);
          root.remove();
        },
      };
    },
  };

  // =====================================================================================
  // Browser
  // =====================================================================================
  const webs = new Map(); // ref -> model
  const HOST = 'localhost:3000';
  const LOAD_MS = 500;
  const PRODUCTS = [
    { id: 'tote', name: 'Canvas tote', price: 36 }, { id: 'mug', name: 'Stoneware mug', price: 48 }, { id: 'book', name: 'Dot notebook', price: 14 },
    { id: 'lamp', name: 'Desk lamp', price: 72 }, { id: 'candle', name: 'Cedar candle', price: 22 }, { id: 'plant', name: 'Small planter', price: 30 },
  ];
  const SHIPPING = 6;
  const product = (id) => PRODUCTS.find((p) => p.id === id);
  const money = (n) => '$' + n.toFixed(2);
  const PAGES = { '/': 'Shop', '/cart': 'Cart', '/checkout': 'Checkout' };

  function webModel(ref) {
    const owner = store.get().browsers.find((b) => b.id === ref) || null;
    let m = webs.get(ref);
    if (!m || m.owner !== owner) {
      const blank = !!owner && owner.sub === 'about:blank';
      m = { owner, stack: blank ? [] : [{ host: HOST, path: '/checkout' }], idx: blank ? -1 : 0, cart: ['tote', 'mug'], fresh: blank };
      webs.set(ref, m);
    }
    return m;
  }
  // "localhost:3000/cart", "http://localhost:3000/cart", "/cart", "cart", "example.com/x" -> { host, path }
  function parseURL(text) {
    let t = text.trim().replace(/^[a-z]+:\/\//i, '');
    if (!t) return null;
    if (t[0] === '/') return { host: HOST, path: cleanPath(t) };
    const cut = t.indexOf('/');
    const head = cut < 0 ? t : t.slice(0, cut), rest = cut < 0 ? '/' : t.slice(cut);
    if (/^localhost(:\d+)?$/i.test(head) || /[.:]/.test(head)) return { host: /^localhost$/i.test(head) ? HOST : head.toLowerCase(), path: cleanPath(rest) };
    return { host: HOST, path: cleanPath('/' + t) };
  }
  function cleanPath(p) { p = p.split(/[?#]/)[0].replace(/\/+$/, ''); return p || '/'; }
  const urlText = (u) => (u ? u.host + (u.path === '/' ? '' : u.path) : '');
  const pageName = (u) => (u && u.host === HOST && PAGES[u.path]) || null;

  function shape(id) {
    if (id === 'lamp') return h('span', { class: 'tl-shape-wrap', style: { width: '40px', height: '52px' } }, h('i', { class: 'tl-shape tl-shape-lamp' }));
    return h('i', { class: 'tl-shape tl-shape-' + id });
  }
  const tile = (id) => h('div', { class: 'tl-tile' }, shape(id));

  WS.views.browser = {
    mount(el, ctx) {
      const ref = ctx.tab.ref;
      const m = webModel(ref);
      let active = !!ctx.active, dead = false, loadTimer = null, pending = null, chipTimer = null, payTimers = [];

      const btn = (label, icon, fn) => h('button', { class: 'tl-nb', type: 'button', 'aria-label': label, title: label, onclick: fn }, WS.icon(icon, 14));
      const back = btn('Back', 'back', () => go(-1));
      const fwd = btn('Forward', 'fwd', () => go(1));
      const reload = btn('Reload', 'reload', () => { spin(); load(null, true); });
      const show = h('div', { class: 'tl-addr-show', 'aria-hidden': 'true' });
      const input = h('input', { class: 'tl-addr-input', type: 'text', 'aria-label': 'Address', placeholder: 'Enter a URL', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
      const chip = h('span', { class: 'tl-chip', role: 'status' }, 'Reloaded');
      const addr = h('div', { class: 'tl-addr' }, WS.icon('globe', 12), h('div', { class: 'tl-addr-field' }, input, show), chip);
      const bar = h('div', { class: 'tl-bar' }, back, fwd, reload, addr);
      const loader = h('div', { class: 'tl-load' });
      const view = h('div', { class: 'tl-view' });
      const frame = h('div', { class: 'tl-frame', dataset: { blank: 'true', loading: 'false' } }, loader, view);
      const root = h('div', { class: 'tl-web' }, bar, frame);
      el.append(root);

      const cur = () => (m.idx >= 0 ? m.stack[m.idx] : null);
      function syncBar() {
        const u = cur();
        back.disabled = m.idx <= 0;
        fwd.disabled = m.idx >= m.stack.length - 1;
        reload.disabled = !u;
        if (document.activeElement !== input) input.value = urlText(u);
        show.innerHTML = u ? esc(u.host) + (u.path === '/' ? '' : '<i>' + esc(u.path) + '</i>') : '';
      }
      function spin() {
        if (WS.reducedMotion()) return;
        reload.classList.remove('tl-spin'); void reload.offsetWidth; reload.classList.add('tl-spin');
      }
      function publishTitle() {
        const u = cur(); if (!u) return;
        actions.setBrowserTitle(ref, u.host, pageName(u) || 'Not found');
      }

      // ----- pages -----
      const nav = (path, label, extra) => h('button', Object.assign({ type: 'button', dataset: { nav: path } }, extra), label);
      function header(here) {
        const link = (path, label) => nav(path, label, here === path ? { 'aria-current': 'page' } : null);
        return h('div', { class: 'tl-pg-head' }, nav('/', 'storefront', { class: 'tl-pg-logo', 'aria-label': 'storefront home' }),
          h('div', { class: 'tl-pg-nav' }, link('/', 'Shop'), link('/cart', 'Cart (' + m.cart.length + ')')));
      }
      const subtotal = () => m.cart.reduce((n, id) => n + product(id).price, 0);
      function pageShop() {
        return [header('/'), h('h1', { class: 'tl-pg-h' }, 'Shop'),
          h('div', { class: 'tl-grid' }, PRODUCTS.map((p) => h('div', { class: 'tl-card' }, tile(p.id),
            h('div', { class: 'tl-card-row' }, h('span', { class: 'tl-card-name' }, p.name), h('span', { class: 'tl-card-price' }, '$' + p.price)),
            h('button', { class: 'tl-add', type: 'button', 'aria-label': 'Add ' + p.name + ' to cart', onclick: () => { m.cart.push(p.id); navigate({ host: HOST, path: '/cart' }); } }, 'Add to cart'))))];
      }
      function emptyCart() { return h('div', { class: 'tl-pg-sub' }, 'Your cart is empty. ', nav('/', 'Shop', { class: 'tl-pg-link' })); }
      function pageCart() {
        const totalEl = h('span', null, money(subtotal()));
        const rows = h('div', { class: 'tl-rows' });
        const sum = h('div', { class: 'tl-sum' }, h('div', { class: 'tl-sum-row tl-total' }, h('span', null, 'Subtotal'), totalEl),
          nav('/checkout', 'Checkout', { class: 'tl-pay' }));
        const body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '18px' } });
        const head = header('/cart');
        const fill = () => { body.textContent = ''; body.append(...(m.cart.length ? [rows, sum] : [emptyCart()])); };
        m.cart.forEach((id) => {
          const p = product(id);
          const row = h('div', { class: 'tl-row' }, tile(id), h('span', { class: 'tl-row-name' }, p.name), h('span', { class: 'tl-row-qty' }, 'Qty 1'), h('span', null, money(p.price)),
            h('button', { class: 'tl-row-x', type: 'button', 'aria-label': 'Remove ' + p.name, onclick: () => {
              const i = m.cart.indexOf(id); if (i < 0 || row.classList.contains('tl-out')) return;
              m.cart.splice(i, 1);
              row.classList.add('tl-out');
              head.querySelector('[data-nav="/cart"]').textContent = 'Cart (' + m.cart.length + ')';
              totalEl.textContent = money(subtotal());
              setTimeout(() => { row.remove(); if (!m.cart.length) fill(); }, WS.reducedMotion() ? 0 : 170);
            } }, WS.icon('x', 12)));
          rows.append(row);
        });
        fill();
        return [head, h('h1', { class: 'tl-pg-h' }, 'Cart'), body];
      }
      function pageCheckout() {
        if (!m.cart.length) return [header('/checkout'), h('h1', { class: 'tl-pg-h' }, 'Checkout'), emptyCart()];
        const sub = subtotal();
        const label = h('span', { class: 'tl-pay-label' }, 'Pay now');
        const pay = h('button', { class: 'tl-pay', type: 'button', dataset: { state: 'idle' } }, label);
        const setPay = (state, text, lead) => {
          pay.dataset.state = state;
          const next = h('span', { class: 'tl-pay-label', style: { display: 'flex', alignItems: 'center', gap: '8px' } }, lead, text);
          pay.replaceChildren(next);
        };
        pay.addEventListener('click', () => {
          if (pay.dataset.state !== 'idle') return;
          pay.disabled = true;
          const quick = WS.reducedMotion();
          pay.classList.add('tl-pressed');
          payTimers.push(setTimeout(() => { pay.classList.remove('tl-pressed'); setPay('busy', 'Processing', h('span', { class: 'tl-spinner' })); }, quick ? 0 : 140));
          payTimers.push(setTimeout(() => setPay('paid', 'Paid ' + money(sub + SHIPPING), WS.icon('check', 14, 2.2)), quick ? 20 : 1500));
        });
        const row = (a, b, total) => h('div', { class: 'tl-sum-row' + (total ? ' tl-total' : '') }, h('span', null, a), h('span', null, b));
        return [header('/checkout'), h('h1', { class: 'tl-pg-h' }, 'Checkout'),
          h('div', { class: 'tl-cards' }, m.cart.map((id) => { const p = product(id); return h('div', { class: 'tl-card' }, tile(id),
            h('div', { class: 'tl-card-row' }, h('span', { class: 'tl-card-name' }, p.name), h('span', { class: 'tl-card-price' }, '$' + p.price))); })),
          h('div', { class: 'tl-sum' }, row('Subtotal', money(sub)), row('Shipping', money(SHIPPING)), row('Total', money(sub + SHIPPING), true), pay)];
      }
      function pageMissing(u) {
        return [h('div', { class: 'tl-404' }, h('div', { class: 'tl-404-title' }, "This page isn't available"), h('div', { class: 'tl-404-url' }, urlText(u) || u.host),
          nav('/', 'Go to storefront', { class: 'tl-pg-link' }))];
      }
      function render(animate) {
        payTimers.forEach(clearTimeout); payTimers = [];
        const u = cur();
        frame.dataset.blank = String(!u);
        view.textContent = '';
        if (!u) return;
        const kids = u.host !== HOST ? pageMissing(u) : u.path === '/' ? pageShop() : u.path === '/cart' ? pageCart() : u.path === '/checkout' ? pageCheckout() : pageMissing(u);
        view.append(h('div', { class: 'tl-pg' + (animate ? ' tl-pg-in' : '') }, kids));
      }
      view.addEventListener('click', (e) => {
        const b = e.target.closest('[data-nav]');
        if (b && view.contains(b)) navigate({ host: HOST, path: b.dataset.nav });
      });

      // ----- navigation -----
      // load(apply, keepTitle): run the loading bar, then apply the history change (if any) and draw the page.
      function load(apply, keepTitle) {
        clearTimeout(loadTimer);
        if (pending) pending(); // a navigation was still loading: land it first so history stays in order
        const land = () => {
          pending = null; loadTimer = null;
          frame.dataset.loading = 'false';
          render(true);
          if (!keepTitle) publishTitle();
        };
        if (apply) apply();
        syncBar();
        if (WS.reducedMotion() || !active) { land(); return; }
        frame.dataset.blank = 'false';
        frame.dataset.loading = 'true';
        loader.classList.remove('tl-run'); void loader.offsetWidth; loader.classList.add('tl-run');
        pending = land;
        loadTimer = setTimeout(land, LOAD_MS);
      }
      function navigate(u) {
        if (!u) return;
        load(() => { m.stack = m.stack.slice(0, m.idx + 1); m.stack.push(u); m.idx = m.stack.length - 1; m.fresh = false; });
      }
      function go(d) {
        const to = m.idx + d;
        if (to < 0 || to >= m.stack.length) return;
        load(() => { m.idx = to; });
      }
      function hotReload() {
        if (dead || !active || !cur()) return;
        load(null, true);
        chip.classList.add('tl-on');
        clearTimeout(chipTimer);
        chipTimer = setTimeout(() => chip.classList.remove('tl-on'), 1800);
      }

      input.addEventListener('focus', () => { input.value = urlText(cur()); requestAnimationFrame(() => { if (document.activeElement === input) input.select(); }); });
      input.addEventListener('blur', () => { input.value = urlText(cur()); input.scrollLeft = 0; });
      input.addEventListener('keydown', (e) => {
        if (passSidebarKey(e)) return;
        if (e.key === 'Enter') { e.preventDefault(); const u = parseURL(input.value); input.blur(); if (u) navigate(u); }
        else if (e.key === 'Escape') input.blur();
      });

      // a simulated agent wrote a file in the selected workspace: behave like a dev server hot reload
      let lastHot = 0;
      const hot = () => { const now = Date.now(); if (now - lastHot < 400) return; lastHot = now; hotReload(); };
      const offWritten = WS.on('file:written', (p) => { if (!p || p.wsId === store.get().workspaceId) hot(); });
      let seen = null;
      const offChanges = store.watch((s) => [s.workspaceId, (s.changes[s.workspaceId] || []).reduce((n, f) => n + f.add + f.del, 0), (s.changes[s.workspaceId] || []).length], (v) => {
        if (seen && seen[0] === v[0] && (v[1] > seen[1] || v[2] > seen[2])) hot();
        seen = v;
      });

      syncBar();
      render(false);
      const focusAddress = () => requestAnimationFrame(() => { if (!dead && active && m.fresh && !cur()) input.focus({ preventScroll: true }); });
      focusAddress();

      return {
        update(next) {
          const was = active;
          active = !!next.active;
          if (!active && pending) { clearTimeout(loadTimer); pending(); } // do not leave a page half loaded in the background
          if (active && !was) focusAddress();
        },
        destroy() {
          dead = true;
          clearTimeout(loadTimer); clearTimeout(chipTimer); payTimers.forEach(clearTimeout);
          offWritten(); offChanges();
          if (!store.get().repo) webs.delete(ref);
          root.remove();
        },
      };
    },
  };
})();
