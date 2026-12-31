// Diagrams view: a small SVG drawing canvas standing in for Excalidraw. Registers WS.views.draw.
// Diagram data lives in this module (not in the store), so it survives the tab being closed and reopened.
(function () {
  const WS = window.WS;
  const h = WS.h;
  const NS = 'http://www.w3.org/2000/svg';
  const PALETTE = ['#7fb7c9', '#ecdcbd', '#a9c08f', '#ffb3c1', '#d0a868'];
  const LINE = '#aea698';
  const TOOLS = [
    ['select', 'cursor', 'Select', 'v'], ['rect', 'rect', 'Rectangle', 'r'], ['diamond', 'diamond', 'Diamond', 'd'],
    ['ellipse', 'ellipse', 'Ellipse', 'o'], ['arrow', 'fwd', 'Arrow', 'a'], ['line', 'line', 'Line', 'l'],
    ['pencil', 'pencil', 'Pencil', 'p'], ['text', 'texti', 'Text', 't'], ['eraser', 'eraser', 'Eraser', 'e'],
  ];
  const EXTRA_ICONS = {
    dots: '<circle cx="5" cy="12" r="1.1"/><circle cx="12" cy="12" r="1.1"/><circle cx="19" cy="12" r="1.1"/>',
    trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5"/>',
    image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m5 18 5-4.5 3 2.5 3-3 4 4"/>',
  };
  const icon = (name, size) => {
    if (WS.ICONS[name]) return WS.icon(name, size);
    const t = document.createElement('template');
    t.innerHTML = `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="flex:none">${EXTRA_ICONS[name] || ''}</svg>`;
    return t.content.firstChild;
  };
  const rm = () => WS.reducedMotion();
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const r1 = (n) => Math.round(n * 10) / 10;
  let uid = 0;
  const nid = (p) => p + '_' + (++uid);

  // ---------- seed content ----------
  const S = (id, type, x, y, w, hh, color, label) => ({ id, type, x, y, w, h: hh, color, label });
  const L = (id, type, from, to, label) => ({ id, type, from, to, x1: 0, y1: 0, x2: 0, y2: 0, label: label || '' });
  const SEEDS = {
    architecture: () => [
      S('browser', 'rect', 50, 50, 140, 56, '#ecdcbd', 'Browser'),
      S('app', 'rect', 270, 50, 140, 56, '#7fb7c9', 'storefront app'),
      S('api', 'rect', 270, 190, 140, 60, '#7fb7c9', 'API routes'),
      S('pg', 'ellipse', 60, 320, 150, 62, '#a9c08f', 'Postgres'),
      S('stripe', 'rect', 490, 192, 130, 56, '#ffb3c1', 'Stripe'),
      S('auth', 'rect', 490, 318, 130, 56, '#d0a868', 'Auth'),
      L('a1', 'arrow', 'browser', 'app', 'HTTPS'), L('a2', 'arrow', 'app', 'api'), L('a3', 'arrow', 'api', 'pg', 'SQL'),
      L('a4', 'arrow', 'api', 'stripe', 'charges'), L('a5', 'arrow', 'api', 'auth', 'sessions'),
    ],
    'checkout-flow': () => [
      S('cart', 'rect', 40, 60, 120, 52, '#ecdcbd', 'Cart'),
      S('ship', 'rect', 215, 60, 120, 52, '#7fb7c9', 'Shipping'),
      S('pay', 'rect', 390, 60, 120, 52, '#7fb7c9', 'Payment'),
      S('paid', 'diamond', 390, 176, 120, 88, '#d0a868', 'Paid?'),
      S('err', 'rect', 215, 194, 120, 52, '#ffb3c1', 'Show error'),
      S('done', 'rect', 570, 194, 140, 52, '#a9c08f', 'Confirmation'),
      S('mail', 'ellipse', 575, 316, 130, 56, '#a9c08f', 'Send receipt'),
      L('c1', 'arrow', 'cart', 'ship'), L('c2', 'arrow', 'ship', 'pay'), L('c3', 'arrow', 'pay', 'paid'),
      L('c4', 'arrow', 'paid', 'done', 'yes'), L('c5', 'arrow', 'paid', 'err', 'no'), L('c6', 'arrow', 'err', 'pay', 'retry'),
      L('c7', 'arrow', 'done', 'mail'),
    ],
    'data-model': () => [
      S('users', 'rect', 50, 70, 130, 56, '#ecdcbd', 'users'),
      S('orders', 'rect', 260, 70, 130, 56, '#7fb7c9', 'orders'),
      S('payments', 'rect', 470, 70, 130, 56, '#ffb3c1', 'payments'),
      S('items', 'rect', 260, 220, 130, 56, '#7fb7c9', 'order_items'),
      S('products', 'rect', 470, 220, 130, 56, '#a9c08f', 'products'),
      L('m1', 'line', 'users', 'orders', 'has many'), L('m2', 'line', 'orders', 'payments', 'paid by'),
      L('m3', 'line', 'orders', 'items', 'contains'), L('m4', 'line', 'items', 'products', 'refers to'),
      { id: 'note', type: 'text', x: 50, y: 236, text: 'Checkout schema' },
    ],
  };
  // What a simulated agent adds to architecture, one batch per write.
  const ARCH_BATCHES = [
    [S('cache', 'rect', 270, 330, 140, 56, '#d0a868', 'Redis cache'), L('g1', 'arrow', 'api', 'cache', 'cart'),
      S('cdn', 'rect', 490, 50, 130, 56, '#ecdcbd', 'CDN'), L('g2', 'arrow', 'app', 'cdn', 'assets')],
    [S('hooks', 'rect', 690, 192, 130, 56, '#ffb3c1', 'Webhooks'), L('g3', 'arrow', 'stripe', 'hooks', 'events'),
      S('email', 'ellipse', 690, 314, 130, 60, '#a9c08f', 'Email'), L('g4', 'arrow', 'hooks', 'email', 'receipts')],
  ];

  // ---------- documents (module state) ----------
  let docs = [];
  let currentId = null;
  const instances = new Set();
  function makeDoc(name, els) {
    return { id: nid('doc'), name, els, saved: JSON.stringify(els), status: 'saved', lastEdit: 0, undo: [], redo: [], view: null, auto: true, conflict: null, batch: 0, t: 0 };
  }
  function resetDocs() {
    docs.forEach((d) => clearTimeout(d.t));
    docs = Object.keys(SEEDS).map((n) => makeDoc(n, SEEDS[n]()));
    currentId = docs[0].id;
    instances.forEach((i) => i.reload());
  }
  resetDocs();
  WS.store.watch((s) => s.repo, () => resetDocs());
  const docById = (id) => docs.find((d) => d.id === id) || null;
  const byId = (doc, id) => doc.els.find((e) => e.id === id) || null;
  const isShape = (e) => e.type === 'rect' || e.type === 'diamond' || e.type === 'ellipse';
  const isLine = (e) => e.type === 'arrow' || e.type === 'line';

  // save cycle: Edited -> (0.8 s) Saving… -> Saved. Nothing is written while a conflict is open.
  function setStatus(doc, st) { doc.status = st; instances.forEach((i) => i.refreshStatus(doc)); }
  function touch(doc) {
    doc.lastEdit = Date.now();
    clearTimeout(doc.t);
    if (doc.conflict) return setStatus(doc, 'conflict');
    setStatus(doc, 'edited');
    doc.t = setTimeout(() => save(doc), rm() ? 60 : 800);
  }
  function save(doc) {
    clearTimeout(doc.t);
    const snap = JSON.stringify(doc.els);
    setStatus(doc, 'saving');
    doc.t = setTimeout(() => { doc.saved = snap; setStatus(doc, 'saved'); }, rm() ? 60 : 700);
  }
  function pushUndo(doc) { doc.undo.push(JSON.stringify(doc.els)); if (doc.undo.length > 80) doc.undo.shift(); doc.redo = []; }

  // ---------- changed on disk ----------
  function agentBatch(doc, base) {
    const have = new Set(base.map((e) => e.id));
    let add = [];
    if (doc.name === 'architecture' && doc.batch < ARCH_BATCHES.length) {
      add = JSON.parse(JSON.stringify(ARCH_BATCHES[doc.batch])).filter((e) => !have.has(e.id));
    } else {
      const shapes = base.filter(isShape);
      const last = shapes[shapes.length - 1];
      const maxX = shapes.reduce((m, s) => Math.max(m, s.x + s.w), 0);
      const box = S(nid('s'), 'rect', maxX + 70, last ? last.y : 80, 130, 56, PALETTE[doc.batch % PALETTE.length], 'New step');
      add = [box];
      if (last) add.push(L(nid('a'), 'arrow', last.id, box.id, ''));
    }
    const ids = new Set(base.concat(add).map((e) => e.id));
    return add.filter((e) => !isLine(e) || (ids.has(e.from) && ids.has(e.to)));
  }
  function diskChange(doc) {
    const base = JSON.parse(doc.saved);
    const add = agentBatch(doc, base);
    const disk = base.concat(add);
    const ids = add.map((e) => e.id);
    const dirty = doc.status === 'edited' || doc.status === 'saving' || doc.status === 'conflict' || Date.now() - doc.lastEdit < 5000;
    if (dirty) {
      clearTimeout(doc.t);
      doc.conflict = { els: disk, ids };
      setStatus(doc, 'conflict');
      instances.forEach((i) => i.refreshBanner());
    } else applyDisk(doc, disk, ids);
  }
  function applyDisk(doc, disk, ids) {
    clearTimeout(doc.t);
    pushUndo(doc);
    doc.els = JSON.parse(JSON.stringify(disk));
    doc.saved = JSON.stringify(doc.els);
    doc.conflict = null;
    doc.batch++;
    setStatus(doc, 'updated');
    doc.t = setTimeout(() => setStatus(doc, 'saved'), 2200);
    instances.forEach((i) => { i.refreshBanner(); i.replaced(doc, ids); });
  }
  WS.on('file:written', (ev) => {
    const m = ev && /^diagrams\/(.+)\.excalidraw$/.exec(ev.path || '');
    if (!m) return;
    let doc = docs.find((d) => d.name === m[1]);
    if (doc) return diskChange(doc);
    // the agent created a file that is not in the list yet
    const els = SEEDS[m[1]] ? SEEDS[m[1]]() : [];
    doc = makeDoc(m[1], els);
    docs.push(doc);
    if (!currentId) currentId = doc.id;
    instances.forEach((i) => i.reload());
  });

  // ---------- geometry ----------
  const center = (s) => ({ x: s.x + s.w / 2, y: s.y + s.h / 2 });
  function edge(s, toward, gap) {
    const c = center(s), dx = toward.x - c.x, dy = toward.y - c.y;
    const len = Math.hypot(dx, dy);
    if (len < 0.01) return c;
    const hw = s.w / 2, hh = s.h / 2;
    let t;
    if (s.type === 'ellipse') t = 1 / Math.sqrt((dx / hw) * (dx / hw) + (dy / hh) * (dy / hh));
    else if (s.type === 'diamond') t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
    else t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
    t = Math.min(t + gap / len, 1);
    return { x: c.x + dx * t, y: c.y + dy * t };
  }
  function ends(el, doc) {
    const a = el.from && byId(doc, el.from), b = el.to && byId(doc, el.to);
    const p1 = a ? center(a) : { x: el.x1, y: el.y1 }, p2 = b ? center(b) : { x: el.x2, y: el.y2 };
    return [a ? edge(a, p2, 1) : p1, b ? edge(b, p1, 3) : p2];
  }
  function textSize(el) { return { w: Math.max(24, (el.text || '').length * 7.4), h: 20 }; }
  function bounds(doc) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
    doc.els.forEach((e) => {
      if (isShape(e)) { add(e.x, e.y); add(e.x + e.w, e.y + e.h); }
      else if (e.type === 'text') { const s = textSize(e); add(e.x, e.y); add(e.x + s.w, e.y + s.h); }
      else if (e.type === 'pen') e.pts.forEach((p) => add(p[0], p[1]));
      else if (isLine(e)) ends(e, doc).forEach((p) => add(p.x, p.y));
    });
    return x0 === Infinity ? null : { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  }
  function hitShape(doc, p, skip) {
    for (let i = doc.els.length - 1; i >= 0; i--) {
      const e = doc.els[i];
      if (isShape(e) && e.id !== skip && p.x >= e.x && p.x <= e.x + e.w && p.y >= e.y && p.y <= e.y + e.h) return e;
    }
    return null;
  }
  function labelText(x, y, anchor, size, fill, text) {
    return text ? `<text class="dg-label" x="${r1(x)}" y="${r1(y)}" text-anchor="${anchor}" font-size="${size}" fill="${fill}">${esc(text)}</text>` : '';
  }
  function lineLabelPos(p1, p2) {
    const dx = p2.x - p1.x, dy = p2.y - p1.y, len = Math.hypot(dx, dy) || 1;
    let nx = dy / len, ny = -dx / len; // the normal that points up
    if (ny > 0 || (ny === 0 && nx < 0)) { nx = -nx; ny = -ny; }
    return { x: (p1.x + p2.x) / 2 + nx * 8, y: (p1.y + p2.y) / 2 + ny * 7 + 4 * (1 - Math.abs(ny)), anchor: nx > 0.3 ? 'start' : nx < -0.3 ? 'end' : 'middle' };
  }
  function markup(el, doc) {
    if (isShape(el)) {
      const c = el.color, common = `fill="${c}" fill-opacity="0.09" stroke="${c}" stroke-width="1.6" stroke-linejoin="round"`;
      const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
      let s;
      if (el.type === 'rect') s = `<rect x="${r1(el.x)}" y="${r1(el.y)}" width="${r1(el.w)}" height="${r1(el.h)}" rx="${Math.min(10, el.w / 2, el.h / 2)}" ${common}/>`;
      else if (el.type === 'ellipse') s = `<ellipse cx="${r1(cx)}" cy="${r1(cy)}" rx="${r1(el.w / 2)}" ry="${r1(el.h / 2)}" ${common}/>`;
      else s = `<polygon points="${r1(cx)},${r1(el.y)} ${r1(el.x + el.w)},${r1(cy)} ${r1(cx)},${r1(el.y + el.h)} ${r1(el.x)},${r1(cy)}" ${common}/>`;
      return s + labelText(cx, cy + 5, 'middle', 14, '#f1ece3', el.label);
    }
    if (el.type === 'text') {
      const s = textSize(el);
      return `<rect x="${r1(el.x - 3)}" y="${r1(el.y - 2)}" width="${r1(s.w + 6)}" height="${s.h + 4}" fill="transparent"/>` + labelText(el.x, el.y + 15, 'start', 14, '#f1ece3', el.text);
    }
    if (el.type === 'pen') {
      const d = el.pts.map((p, i) => (i ? 'L' : 'M') + p[0] + ' ' + p[1]).join(' ');
      return `<path d="${d}" fill="none" stroke="#d8d0c2" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="${d}" fill="none" stroke="transparent" stroke-width="12"/>`;
    }
    const [p1, p2] = ends(el, doc);
    let out = `<line x1="${r1(p1.x)}" y1="${r1(p1.y)}" x2="${r1(p2.x)}" y2="${r1(p2.y)}" stroke="${LINE}" stroke-width="1.5" stroke-linecap="round"/>`;
    if (el.type === 'arrow') {
      const a = Math.atan2(p2.y - p1.y, p2.x - p1.x), back = 8.5, side = 4.4;
      const pt = (s) => r1(p2.x - back * Math.cos(a) + s * side * Math.sin(a)) + ' ' + r1(p2.y - back * Math.sin(a) - s * side * Math.cos(a));
      out += `<path d="M${pt(1)} L${r1(p2.x)} ${r1(p2.y)} L${pt(-1)}" fill="none" stroke="${LINE}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    out += `<line x1="${r1(p1.x)}" y1="${r1(p1.y)}" x2="${r1(p2.x)}" y2="${r1(p2.y)}" stroke="transparent" stroke-width="12"/>`;
    const lp = lineLabelPos(p1, p2);
    return out + labelText(lp.x, lp.y, lp.anchor, 11.5, '#918979', el.label);
  }
  const svgEl = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const k in attrs || {}) n.setAttribute(k, attrs[k]); return n; };

  function validName(raw, selfId) {
    let n = String(raw).trim().replace(/\.excalidraw$/i, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/.test(n) || n.includes('..')) return null;
    if (docs.some((d) => d.id !== selfId && d.name.toLowerCase() === n.toLowerCase())) return null;
    return n;
  }

  // ---------- the view ----------
  function mount(host, ctx) {
    const tabId = (ctx && ctx.tab && ctx.tab.id) || nid('tab');
    const exportMenuId = 'export:' + tabId, moreMenuId = 'drawmore:' + tabId;
    let active = !ctx || ctx.active !== false;
    let tool = 'select', sel = null, drag = null, hover = false, editor = null, quiet = false;
    let view = { x: 0, y: 0, z: 1 }, tv = { x: 0, y: 0, z: 1 }, raf = 0, viewReady = false;
    let showTok = 0, wordTok = 0, wordNext = null;
    const nodes = new Map(), rows = new Map(), enterDelay = new Map();
    const cur = () => docById(currentId);

    // ----- list -----
    const rowsEl = h('div', { class: 'dg-rows ws-scroll' });
    const list = h('aside', { class: 'dg-list', 'aria-label': 'Diagrams' },
      h('div', { class: 'dg-list-head' }, h('span', { class: 'dg-list-title' }, 'DIAGRAMS'),
        h('button', { type: 'button', class: 'ws-iconbtn', 'aria-label': 'New diagram', onclick: () => newDoc() }, icon('plus', 14))),
      rowsEl);

    // ----- header -----
    const nameEl = h('span', { class: 'dg-name' });
    const statusEl = h('span', { class: 'dg-status', 'aria-live': 'polite' });
    const titleEl = h('div', { class: 'dg-title' }, nameEl, statusEl);
    const toggleBtn = h('button', { type: 'button', class: 'ws-iconbtn dg-toggle', 'aria-label': 'Show diagrams', 'aria-expanded': 'false', onclick: () => setListOpen(root.dataset.list !== 'open') }, icon('sidebar', 14));
    const exportBtn = h('button', { type: 'button', class: 'dg-export', 'data-menu': exportMenuId, 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => WS.actions.toggleMenu(exportMenuId) }, icon('dl', 13), 'Export');
    const moreBtn = h('button', { type: 'button', class: 'ws-iconbtn dg-more', 'aria-label': 'More', 'data-menu': moreMenuId, 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => WS.actions.toggleMenu(moreMenuId) }, icon('dots', 15));
    const head = h('div', { class: 'dg-head' }, toggleBtn, titleEl, h('div', { class: 'dg-head-acts' }, exportBtn, moreBtn));
    const menuItem = (ic, label, fn) => h('button', { type: 'button', class: 'ws-menu-item', role: 'menuitem', onclick: () => { WS.actions.closeMenu(); fn(); } }, icon(ic, 14), label);
    const doExport = (ext) => { const d = cur(); if (d) WS.actions.toast('Exported ' + d.name + '.' + ext); };
    const exportMenu = h('div', { class: 'ws-menu dg-menu', role: 'menu', 'data-menu': exportMenuId },
      menuItem('image', 'Export as PNG', () => doExport('png')), menuItem('code', 'Export as SVG', () => doExport('svg')));
    const moreMenu = h('div', { class: 'ws-menu dg-menu', role: 'menu', 'data-menu': moreMenuId },
      menuItem('reload', 'Simulate change on disk', () => { const d = cur(); if (d) diskChange(d); }));

    // ----- banner -----
    const bannerWrap = h('div', { class: 'dg-banner-wrap', 'data-open': 'false' }, h('div', { class: 'dg-banner-clip' },
      h('div', { class: 'dg-banner', role: 'alert' }, h('span', null, 'This diagram changed on disk while you were editing.'),
        h('div', { class: 'dg-banner-btns' },
          h('button', { type: 'button', class: 'dg-btn', onclick: () => { const d = cur(); if (d && d.conflict) { d.conflict = null; refreshBanner(); save(d); } } }, 'Overwrite'),
          h('button', { type: 'button', class: 'dg-btn dg-primary', onclick: () => { const d = cur(); if (d && d.conflict) applyDisk(d, d.conflict.els, d.conflict.ids); } }, 'Reload from disk')))));
    bannerWrap.inert = true;

    // ----- canvas -----
    const svg = svgEl('svg', { class: 'dg-svg', role: 'img', 'aria-label': 'Diagram' });
    const world = svgEl('g', { class: 'dg-world' });
    const gLines = svgEl('g'), gShapes = svgEl('g'), gSel = svgEl('g', { class: 'dg-sel' }), gPrev = svgEl('g', { class: 'dg-preview' });
    world.append(gLines, gShapes, gPrev, gSel);
    svg.append(world);
    const toolBtns = {};
    const toolsEl = h('div', { class: 'dg-tools', role: 'toolbar', 'aria-label': 'Drawing tools' }, TOOLS.map(([id, ic, label, key]) =>
      (toolBtns[id] = h('button', { type: 'button', class: 'dg-tool', 'aria-label': label, title: label + ' (' + key.toUpperCase() + ')', 'aria-pressed': 'false', onclick: () => setTool(id) }, icon(ic, 15)))));
    const pctBtn = h('button', { type: 'button', class: 'dg-zoom-pct', 'aria-label': 'Fit to view', title: 'Fit to view', onclick: () => { const d = cur(); if (d) { d.auto = true; const f = fit(d); if (f) { tv = f; kick(); } } } }, '100%');
    const zoomEl = h('div', { class: 'dg-zoom' },
      h('button', { type: 'button', 'aria-label': 'Zoom out', onclick: () => zoomAt(1 / 1.25) }, '\u2212'), pctBtn,
      h('button', { type: 'button', 'aria-label': 'Zoom in', onclick: () => zoomAt(1.25) }, '+'));
    const emptyEl = h('div', { class: 'dg-empty' }, h('button', { type: 'button', class: 'dg-btn', onclick: () => newDoc() }, icon('plus', 14), 'New diagram'));
    const canvas = h('div', { class: 'dg-canvas', tabindex: '0', 'data-tool': 'select' }, svg, h('div', { class: 'dg-tools-wrap' }, toolsEl), zoomEl, emptyEl);
    const main = h('div', { class: 'dg-main' }, head, bannerWrap, canvas);
    const root = h('div', { class: 'dg-root', 'data-narrow': 'false', 'data-list': 'closed' }, list, main);
    host.append(root);

    // ----- view transform -----
    function applyView() {
      world.setAttribute('transform', `translate(${r1(view.x)} ${r1(view.y)}) scale(${Math.round(view.z * 1000) / 1000})`);
      const g = 22 * view.z * (view.z < 0.55 ? 2 : 1);
      canvas.style.backgroundSize = g + 'px ' + g + 'px';
      canvas.style.backgroundPosition = view.x + 'px ' + view.y + 'px';
      pctBtn.textContent = Math.round(tv.z * 100) + '%';
      if (sel) drawSel();
    }
    function kick() {
      const d = cur(); if (d) d.view = { x: tv.x, y: tv.y, z: tv.z };
      if (rm() || !active) { view = { x: tv.x, y: tv.y, z: tv.z }; applyView(); return; }
      if (raf) return;
      const step = () => {
        raf = 0;
        const far = Math.abs(tv.x - view.x) > 0.3 || Math.abs(tv.y - view.y) > 0.3 || Math.abs(tv.z - view.z) > 0.002;
        if (far) { view.x += (tv.x - view.x) * 0.24; view.y += (tv.y - view.y) * 0.24; view.z += (tv.z - view.z) * 0.24; raf = requestAnimationFrame(step); }
        else view = { x: tv.x, y: tv.y, z: tv.z };
        applyView();
      };
      raf = requestAnimationFrame(step);
    }
    function snapView(v) { cancelAnimationFrame(raf); raf = 0; tv = { x: v.x, y: v.y, z: v.z }; view = { x: v.x, y: v.y, z: v.z }; applyView(); }
    function fit(doc) {
      const cw = canvas.clientWidth, ch = canvas.clientHeight;
      if (!cw || !ch) return null;
      const b = bounds(doc);
      if (!b) return { x: 0, y: 0, z: 1 };
      const aw = Math.max(60, cw - 48), ah = Math.max(60, ch - 96);
      const z = Math.max(0.2, Math.min(1, aw / b.w, ah / b.h));
      return { x: 24 + (aw - b.w * z) / 2 - b.x * z, y: 58 + (ah - b.h * z) / 2 - b.y * z, z };
    }
    function zoomAt(factor, lx, ly) {
      if (!cur()) return;
      commitEdit();
      if (lx == null) { lx = canvas.clientWidth / 2; ly = canvas.clientHeight / 2; }
      const nz = Math.max(0.2, Math.min(4, tv.z * factor));
      tv = { x: lx - (lx - tv.x) * nz / tv.z, y: ly - (ly - tv.y) * nz / tv.z, z: nz };
      cur().auto = false;
      kick();
    }

    // ----- drawing the elements -----
    function sync() {
      const doc = cur();
      const seen = new Set();
      (doc ? doc.els : []).forEach((el) => {
        let n = nodes.get(el.id);
        if (!n) {
          n = svgEl('g', { class: 'dg-el', 'data-id': el.id });
          if (!quiet && enterDelay.has(el.id) && !rm()) { n.classList.add('dg-enter'); n.style.setProperty('--dg-d', enterDelay.get(el.id) + 'ms'); }
          (isLine(el) ? gLines : gShapes).appendChild(n);
          nodes.set(el.id, n);
        }
        const sig = isLine(el) ? JSON.stringify([el, ends(el, doc)]) : JSON.stringify(el);
        if (n._sig !== sig) { n._sig = sig; n.innerHTML = markup(el, doc); }
        seen.add(el.id);
      });
      nodes.forEach((n, id) => {
        if (seen.has(id)) return;
        nodes.delete(id);
        n.removeAttribute('data-id');
        if (quiet || rm()) n.remove(); else { n.classList.add('dg-leave'); setTimeout(() => n.remove(), 220); }
      });
      enterDelay.clear();
      if (sel && !seen.has(sel)) sel = null;
      drawSel();
    }
    function selBox(el) {
      if (isShape(el)) return { x: el.x, y: el.y, w: el.w, h: el.h };
      const n = nodes.get(el.id);
      let b = null;
      try { b = n && n.getBBox(); } catch (e) { b = null; }
      return b ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
    }
    function drawSel() {
      const doc = cur(), el = doc && sel && byId(doc, sel);
      const b = el && selBox(el);
      if (!b) { gSel.innerHTML = ''; return; }
      const pad = 5 / view.z, hs = 7 / view.z;
      const x = b.x - pad, y = b.y - pad, w = b.w + pad * 2, hh = b.h + pad * 2;
      let out = `<rect class="dg-sel-box" x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(hh)}" rx="${r1(3 / view.z)}"/>`;
      if (isShape(el)) [[x, y], [x + w, y], [x + w, y + hh], [x, y + hh]].forEach((c, i) => {
        out += `<rect class="dg-handle" data-handle="${i}" x="${r1(c[0] - hs / 2)}" y="${r1(c[1] - hs / 2)}" width="${r1(hs)}" height="${r1(hs)}" rx="${r1(1.5 / view.z)}"/>`;
      });
      gSel.innerHTML = out;
    }
    function setTool(t) {
      commitEdit();
      tool = t;
      canvas.dataset.tool = t;
      for (const id in toolBtns) toolBtns[id].setAttribute('aria-pressed', String(id === t));
      if (t !== 'select' && sel) { sel = null; drawSel(); }
    }
    function mutate(fn) { const doc = cur(); if (!doc) return; pushUndo(doc); fn(doc); touch(doc); sync(); }
    function removeEl(id) { mutate((doc) => { doc.els = doc.els.filter((e) => e.id !== id && e.from !== id && e.to !== id); }); }
    function undo(redo) {
      const doc = cur(); if (!doc) return;
      const from = redo ? doc.redo : doc.undo, to = redo ? doc.undo : doc.redo;
      if (!from.length) return;
      commitEdit();
      to.push(JSON.stringify(doc.els));
      doc.els = JSON.parse(from.pop());
      touch(doc);
      sync();
    }

    // ----- label editor -----
    function openEditor(el, isNew) {
      commitEdit();
      const doc = cur(); if (!doc) return;
      const z = view.z;
      const input = h('input', { class: 'dg-edit', type: 'text', 'aria-label': 'Label', spellcheck: 'false', maxlength: '60' });
      input.value = (el.type === 'text' ? el.text : el.label) || '';
      let lx, ly;
      if (isShape(el)) { lx = el.x + el.w / 2; ly = el.y + el.h / 2; input.classList.add('dg-center'); input.style.width = Math.max(96, Math.min(el.w * z - 10, 260)) + 'px'; }
      else if (isLine(el)) { const [p1, p2] = ends(el, doc); lx = (p1.x + p2.x) / 2; ly = (p1.y + p2.y) / 2; input.classList.add('dg-center'); input.style.width = '110px'; }
      else { lx = el.x - 7 / z; ly = el.y - 4 / z; input.style.width = '180px'; }
      const cw = canvas.clientWidth, chh = canvas.clientHeight;
      input.style.left = Math.max(4, Math.min(cw - 60, view.x + lx * z)) + 'px';
      input.style.top = Math.max(4, Math.min(chh - 30, view.y + ly * z)) + 'px';
      const node = nodes.get(el.id);
      if (node) node.classList.add('dg-editing');
      editor = { input, id: el.id, el, isNew, done: false };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commitEdit(); canvas.focus({ preventScroll: true }); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commitEdit(true); canvas.focus({ preventScroll: true }); }
      });
      input.addEventListener('blur', () => commitEdit());
      input.addEventListener('pointerdown', (e) => e.stopPropagation());
      canvas.append(input);
      input.focus({ preventScroll: true });
      input.select();
    }
    function commitEdit(cancel) {
      const ed = editor; if (!ed || ed.done) return;
      ed.done = true; editor = null;
      const val = ed.input.value.trim();
      ed.input.remove();
      const node = nodes.get(ed.id);
      if (node) node.classList.remove('dg-editing');
      const doc = cur(); if (!doc || cancel) return;
      if (ed.isNew) {
        if (!val) return;
        ed.el.text = val;
        mutate((d) => d.els.push(ed.el));
        sel = ed.el.id; setTool('select'); sel = ed.el.id; drawSel();
        return;
      }
      const el = byId(doc, ed.id); if (!el) return;
      const key = el.type === 'text' ? 'text' : 'label';
      if ((el[key] || '') === val) return;
      if (el.type === 'text' && !val) return removeEl(el.id);
      mutate(() => { el[key] = val; });
    }

    // ----- pointer -----
    function pt(e) {
      const r = svg.getBoundingClientRect(), s = WS.scale() || 1;
      const lx = (e.clientX - r.left) / s, ly = (e.clientY - r.top) / s;
      return { lx, ly, x: (lx - view.x) / view.z, y: (ly - view.y) / view.z };
    }
    function idAt(target) { const n = target && target.closest && target.closest('[data-id]'); return n ? n.getAttribute('data-id') : null; }
    function markTarget(id) { nodes.forEach((n, k) => n.classList.toggle('dg-target', k === id)); }
    svg.addEventListener('pointerdown', (e) => {
      const doc = cur();
      if (!doc || (e.button !== 0 && e.button !== 1)) return;
      commitEdit();
      setListOpen(false);
      const p = pt(e);
      const id = idAt(e.target), el = id && byId(doc, id);
      const handle = e.target.getAttribute && e.target.getAttribute('data-handle');
      let d = null;
      if (e.button === 1 || (tool === 'select' && !el && handle == null)) {
        if (sel) { sel = null; drawSel(); }
        d = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: tv.x, vy: tv.y };
        if (e.button === 1) e.preventDefault();
      } else if (tool === 'select') {
        const s = handle != null && sel && byId(doc, sel);
        if (s) d = { kind: 'resize', id: s.id, corner: +handle, o: { x: s.x, y: s.y, w: s.w, h: s.h }, moved: false };
        else { sel = el.id; drawSel(); d = { kind: 'move', id: el.id, start: p, last: p, moved: false }; }
      } else if (tool === 'rect' || tool === 'diamond' || tool === 'ellipse') {
        const n = doc.els.filter(isShape).length;
        d = { kind: 'shape', start: p, el: { id: nid('s'), type: tool, x: p.x, y: p.y, w: 0, h: 0, color: PALETTE[n % PALETTE.length], label: '' } };
      } else if (tool === 'arrow' || tool === 'line') {
        const s = hitShape(doc, p);
        d = { kind: 'link', start: p, el: { id: nid('a'), type: tool, from: s ? s.id : null, to: null, x1: r1(p.x), y1: r1(p.y), x2: r1(p.x), y2: r1(p.y), label: '' } };
        markTarget(s && s.id);
      } else if (tool === 'pencil') {
        d = { kind: 'pen', el: { id: nid('p'), type: 'pen', pts: [[r1(p.x), r1(p.y)]] } };
      } else if (tool === 'text') {
        d = { kind: 'text', p, hit: el && (el.type === 'text' || isShape(el) || isLine(el)) ? el : null };
      } else if (tool === 'eraser') {
        if (el) removeEl(el.id);
        d = { kind: 'erase' };
      }
      drag = d;
      if (d) { canvas.dataset.drag = d.kind; try { svg.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ } }
    });
    svg.addEventListener('pointermove', (e) => {
      const d = drag, doc = cur();
      if (!d || !doc) return;
      const p = pt(e), s = WS.scale() || 1;
      if (d.kind === 'pan') {
        const dx = (e.clientX - d.sx) / s, dy = (e.clientY - d.sy) / s;
        if (Math.abs(dx) + Math.abs(dy) > 2) doc.auto = false;
        snapView({ x: d.vx + dx, y: d.vy + dy, z: tv.z });
        doc.view = { x: tv.x, y: tv.y, z: tv.z };
      } else if (d.kind === 'move') {
        const el = byId(doc, d.id); if (!el) return;
        let dx = p.x - d.last.x, dy = p.y - d.last.y;
        if (!d.moved) {
          if (Math.hypot(p.x - d.start.x, p.y - d.start.y) * view.z < 3) return;
          pushUndo(doc); d.moved = true; dx = p.x - d.start.x; dy = p.y - d.start.y;
        }
        d.last = p;
        if (isShape(el) || el.type === 'text') { el.x = r1(el.x + dx); el.y = r1(el.y + dy); }
        else if (el.type === 'pen') el.pts = el.pts.map((q) => [r1(q[0] + dx), r1(q[1] + dy)]);
        else { if (!el.from) { el.x1 = r1(el.x1 + dx); el.y1 = r1(el.y1 + dy); } if (!el.to) { el.x2 = r1(el.x2 + dx); el.y2 = r1(el.y2 + dy); } }
        sync();
      } else if (d.kind === 'resize') {
        const el = byId(doc, d.id); if (!el) return;
        if (!d.moved) { pushUndo(doc); d.moved = true; }
        const o = d.o, pad = 5 / view.z;
        const fx = d.corner === 0 || d.corner === 3 ? o.x + o.w : o.x, fy = d.corner < 2 ? o.y + o.h : o.y; // the fixed corner
        const mx = p.x + (p.x < fx ? pad : -pad), my = p.y + (p.y < fy ? pad : -pad);
        el.x = r1(Math.min(fx, mx)); el.y = r1(Math.min(fy, my));
        el.w = r1(Math.max(24, Math.abs(mx - fx))); el.h = r1(Math.max(24, Math.abs(my - fy)));
        if (mx < fx) el.x = r1(fx - el.w); if (my < fy) el.y = r1(fy - el.h);
        sync();
      } else if (d.kind === 'shape') {
        const el = d.el;
        el.x = r1(Math.min(d.start.x, p.x)); el.y = r1(Math.min(d.start.y, p.y));
        el.w = r1(Math.abs(p.x - d.start.x)); el.h = r1(Math.abs(p.y - d.start.y));
        gPrev.innerHTML = el.w > 1 && el.h > 1 ? markup(el, doc) : '';
      } else if (d.kind === 'link') {
        const el = d.el, s = hitShape(doc, p, el.from);
        el.to = s ? s.id : null; el.x2 = r1(p.x); el.y2 = r1(p.y);
        markTarget(s ? s.id : null);
        gPrev.innerHTML = markup(el, doc);
      } else if (d.kind === 'pen') {
        const pts = d.el.pts, last = pts[pts.length - 1];
        if (Math.hypot(p.x - last[0], p.y - last[1]) * view.z >= 2) { pts.push([r1(p.x), r1(p.y)]); gPrev.innerHTML = markup(d.el, doc); }
      } else if (d.kind === 'erase') {
        const id = idAt(document.elementFromPoint(e.clientX, e.clientY));
        if (id && byId(doc, id)) removeEl(id);
      }
    });
    function endDrag(e, cancelled) {
      const d = drag, doc = cur();
      drag = null;
      delete canvas.dataset.drag;
      gPrev.innerHTML = '';
      markTarget(null);
      try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* not captured */ }
      if (!d || !doc || cancelled) return;
      if ((d.kind === 'move' || d.kind === 'resize') && d.moved) touch(doc);
      else if (d.kind === 'shape') {
        const el = d.el;
        if (el.w < 8 || el.h < 8) { el.w = 140; el.h = el.type === 'diamond' ? 84 : 56; el.x = r1(d.start.x - el.w / 2); el.y = r1(d.start.y - el.h / 2); }
        mutate((dd) => dd.els.push(el));
        setTool('select'); sel = el.id; drawSel();
      } else if (d.kind === 'link') {
        const el = d.el, pe = ends(el, doc);
        if (Math.hypot(pe[1].x - pe[0].x, pe[1].y - pe[0].y) < 10 || (el.from && el.from === el.to)) return;
        mutate((dd) => dd.els.push(el));
        setTool('select'); sel = el.id; drawSel();
      } else if (d.kind === 'pen') {
        if (d.el.pts.length > 1) mutate((dd) => dd.els.push(d.el));
      } else if (d.kind === 'text') {
        if (d.hit) openEditor(d.hit, false);
        else openEditor({ id: nid('t'), type: 'text', x: r1(d.p.x), y: r1(d.p.y - 10), text: '' }, true);
      }
    }
    svg.addEventListener('pointerup', (e) => endDrag(e, false));
    svg.addEventListener('pointercancel', (e) => endDrag(e, true));
    svg.addEventListener('dblclick', (e) => {
      const doc = cur(); if (!doc || tool !== 'select') return;
      const id = idAt(e.target) || sel, el = id && byId(doc, id);
      if (el && el.type !== 'pen') { e.preventDefault(); sel = el.id; drawSel(); openEditor(el, false); }
    });
    svg.addEventListener('wheel', (e) => {
      if (!cur()) return;
      e.preventDefault();
      const p = pt(e);
      zoomAt(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) * 0.0022), p.lx, p.ly);
    }, { passive: false });
    canvas.addEventListener('pointerenter', () => { hover = true; });
    canvas.addEventListener('pointerleave', () => { hover = false; });
    canvas.addEventListener('pointerdown', (e) => { if (!editor || e.target !== editor.input) canvas.focus({ preventScroll: true }); });

    // ----- keys: only while the pointer is over the canvas or it has focus -----
    function onKey(e) {
      if (!active || !cur() || e.defaultPrevented) return;
      const t = e.target, ae = document.activeElement;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return;
      const inside = canvas.contains(ae);
      if (!inside) {
        if (!hover) return;
        if (ae && ae !== document.body && !root.contains(ae) && !/^(BUTTON|A)$/.test(ae.tagName)) return; // another view owns the keyboard
      }
      const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
      if (mod && k === 'z') { e.preventDefault(); undo(e.shiftKey); return; }
      if (mod && k === 'y') { e.preventDefault(); undo(true); return; }
      if (mod || e.altKey) return;
      if (k === 'delete' || k === 'backspace') { if (sel) { e.preventDefault(); removeEl(sel); } return; }
      if (k === 'escape') { if (sel || tool !== 'select') { setTool('select'); sel = null; drawSel(); } return; }
      if (k === 'enter' && sel && inside) { const el = byId(cur(), sel); if (el && el.type !== 'pen') { e.preventDefault(); openEditor(el, false); } return; }
      const hit = TOOLS.find((x) => x[3] === k);
      if (hit && t.tagName !== 'BUTTON') { e.preventDefault(); setTool(hit[0]); }
    }
    document.addEventListener('keydown', onKey);

    // ----- list rows -----
    let rowMode = null; // { id, mode: 'rename' | 'confirm' }
    function buildRow(doc, fresh) {
      const name = h('span', { class: 'dg-row-name' });
      const mainBtn = h('button', { type: 'button', class: 'dg-row-main', onclick: () => { openDoc(doc.id); setListOpen(false); } }, icon('shapes', 13), name);
      const acts = h('span', { class: 'dg-row-acts' },
        h('button', { type: 'button', class: 'ws-iconbtn', 'aria-label': 'Rename', title: 'Rename', onclick: () => setRowMode(doc.id, 'rename') }, icon('pencil', 12)),
        h('button', { type: 'button', class: 'ws-iconbtn', 'aria-label': 'Delete', title: 'Delete', onclick: () => setRowMode(doc.id, 'confirm') }, icon('trash', 12)));
      const row = h('div', { class: 'dg-row' + (fresh ? ' dg-new' : ''), 'data-id': doc.id }, mainBtn, acts);
      row.addEventListener('dblclick', (e) => { if (e.target.closest('.dg-row-main')) setRowMode(doc.id, 'rename'); });
      return { row, name, mainBtn, extra: null };
    }
    function refreshRows(freshId) {
      const seen = new Set();
      docs.forEach((doc) => {
        let r = rows.get(doc.id);
        if (!r) { r = buildRow(doc, doc.id === freshId); rows.set(doc.id, r); rowsEl.append(r.row); }
        if (r.name.textContent !== doc.name) r.name.textContent = doc.name;
        r.row.classList.toggle('dg-on', doc.id === currentId);
        r.mainBtn.setAttribute('aria-current', String(doc.id === currentId));
        seen.add(doc.id);
      });
      rows.forEach((r, id) => {
        if (seen.has(id)) return;
        rows.delete(id);
        r.row.classList.add('dg-gone');
        r.row.inert = true;
        setTimeout(() => r.row.remove(), rm() ? 0 : 340);
      });
    }
    function setRowMode(id, mode) {
      if (rowMode) { const o = rows.get(rowMode.id); if (o) { if (o.extra) o.extra.remove(); o.extra = null; delete o.row.dataset.mode; } }
      rowMode = null;
      const r = id && rows.get(id), doc = docById(id);
      if (!r || !doc || !mode) return;
      rowMode = { id, mode };
      r.row.dataset.mode = mode;
      if (mode === 'rename') {
        const input = h('input', { class: 'dg-rename', type: 'text', 'aria-label': 'Diagram name', spellcheck: 'false', maxlength: '80' });
        input.value = doc.name;
        let done = false;
        const finish = (commit) => {
          if (done) return;
          if (commit) {
            const n = validName(input.value, doc.id);
            if (!n) { input.classList.remove('dg-bad'); void input.offsetWidth; input.classList.add('dg-bad'); return false; }
            doc.name = n;
          }
          done = true;
          setRowMode(null);
          refreshRows();
          if (doc.id === currentId) nameEl.textContent = doc.name;
          return true;
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); if (finish(true)) r.mainBtn.focus({ preventScroll: true }); }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); r.mainBtn.focus({ preventScroll: true }); }
        });
        input.addEventListener('blur', () => { if (!finish(true)) finish(false); });
        r.extra = input;
        r.row.append(input);
        input.focus({ preventScroll: true });
        input.select();
      } else {
        const no = h('button', { type: 'button', onclick: () => { setRowMode(null); r.mainBtn.focus({ preventScroll: true }); } }, 'No');
        r.extra = h('div', { class: 'dg-confirm' }, h('span', null, 'Delete?'),
          h('button', { type: 'button', class: 'dg-yes', onclick: () => deleteDoc(doc.id) }, 'Yes'), no);
        r.row.append(r.extra);
        no.focus({ preventScroll: true });
      }
    }
    function newDoc() {
      let n = 1;
      while (docs.some((d) => d.name === 'untitled-' + n)) n++;
      const doc = makeDoc('untitled-' + n, []);
      docs.push(doc);
      openDoc(doc.id, doc.id);
      instances.forEach((i) => { if (i !== api) i.reload(); });
      setRowMode(doc.id, 'rename');
      const r = rows.get(doc.id);
      if (r && r.row.scrollIntoView) r.row.scrollIntoView({ block: 'nearest' });
    }
    function deleteDoc(id) {
      const i = docs.findIndex((d) => d.id === id); if (i < 0) return;
      clearTimeout(docs[i].t);
      rowMode = null;
      docs.splice(i, 1);
      if (currentId === id) { const next = docs[i] || docs[i - 1] || null; currentId = next ? next.id : null; showDoc(true); }
      refreshRows();
      instances.forEach((x) => { if (x !== api) x.reload(); });
    }
    function openDoc(id, freshId) {
      if (id === currentId) { refreshRows(freshId); return; }
      const prev = cur();
      commitEdit();
      if (prev && prev.status === 'edited') save(prev); // pending edits are written when you open another diagram
      currentId = id;
      refreshRows(freshId);
      showDoc(true);
    }
    function setListOpen(open) {
      open = !!open && root.dataset.narrow === 'true';
      root.dataset.list = open ? 'open' : 'closed';
      toggleBtn.setAttribute('aria-expanded', String(open));
      list.inert = root.dataset.narrow === 'true' && !open;
    }

    // ----- header + banner -----
    const WORDS = { saved: 'Saved', edited: 'Edited', saving: 'Saving\u2026', conflict: 'Not saved', updated: 'Updated from disk' };
    function setWord(state, instant) {
      const text = state ? WORDS[state] : '';
      if (wordNext && wordNext.text === text) return;
      wordNext = { text, state: state || '' };
      const tok = ++wordTok;
      const put = () => { if (tok !== wordTok) return; statusEl.textContent = wordNext.text; statusEl.dataset.state = wordNext.state; statusEl.style.opacity = '1'; };
      if (instant || rm() || !statusEl.textContent) return put();
      statusEl.style.opacity = '0';
      setTimeout(put, 130);
    }
    function refreshStatus(doc, instant) { if (!doc || doc.id === currentId) setWord(cur() ? cur().status : null, instant); }
    function refreshBanner() {
      const d = cur(), open = !!(d && d.conflict);
      bannerWrap.dataset.open = String(open);
      bannerWrap.inert = !open;
    }
    function showDoc(animate) {
      const tok = ++showTok;
      commitEdit();
      const run = () => {
        if (tok !== showTok) return;
        const doc = cur();
        root.dataset.empty = String(!doc);
        nameEl.textContent = doc ? doc.name : '';
        refreshStatus(null, true);
        refreshBanner();
        sel = null; drag = null;
        quiet = true;
        nodes.forEach((n) => n.remove()); nodes.clear();
        gLines.innerHTML = ''; gShapes.innerHTML = ''; gPrev.innerHTML = '';
        if (doc) { const v = (!doc.auto && doc.view) || fit(doc) || doc.view; if (v) { snapView(v); viewReady = !!canvas.clientWidth; } }
        sync();
        quiet = false;
        svg.classList.remove('dg-fading'); titleEl.style.opacity = '';
      };
      if (animate && !rm() && active) { svg.classList.add('dg-fading'); titleEl.style.opacity = '0'; setTimeout(run, 170); } else run();
    }

    // ----- size -----
    const ro = new ResizeObserver((entries) => {
      const w = entries[0].contentRect.width;
      if (!w) return;
      const narrow = w < 560;
      if (String(narrow) !== root.dataset.narrow) { root.dataset.narrow = String(narrow); setListOpen(false); }
      const doc = cur();
      if (!doc) return;
      const f = fit(doc);
      if (!f) return;
      if (!viewReady || doc.auto || !doc.view) { if (viewReady && !rm()) { tv = f; kick(); } else { snapView(f); doc.view = f; } viewReady = true; }
    });
    ro.observe(root);

    const unwatch = WS.store.watch((s) => s.menu, (m) => {
      [[exportMenuId, exportMenu, exportBtn], [moreMenuId, moreMenu, moreBtn]].forEach(([id, menu, btn]) => {
        const open = m === id;
        btn.setAttribute('aria-expanded', String(open));
        if (open && !menu.isConnected) main.append(menu); else if (!open && menu.isConnected) menu.remove();
      });
    });

    const api = {
      reload() { rowMode = null; refreshRows(); showDoc(false); },
      refreshStatus, refreshBanner,
      replaced(doc, ids) {
        if (doc.id !== currentId) return;
        commitEdit();
        ids.forEach((id, i) => enterDelay.set(id, 120 + i * 260));
        sel = null;
        sync();
        if (doc.auto) { const f = fit(doc); if (f) { tv = f; kick(); } }
      },
    };
    instances.add(api);
    setTool('select');
    refreshRows();
    showDoc(false);

    return {
      update(c) {
        const was = active;
        active = !c || c.active !== false;
        if (was && !active) { commitEdit(); const d = cur(); if (d && d.status === 'edited') save(d); if (drag) { drag = null; gPrev.innerHTML = ''; delete canvas.dataset.drag; } }
      },
      destroy() {
        commitEdit();
        cancelAnimationFrame(raf);
        document.removeEventListener('keydown', onKey);
        ro.disconnect();
        unwatch();
        instances.delete(api);
        const st = WS.store.get();
        if (st.menu === exportMenuId || st.menu === moreMenuId) WS.actions.closeMenu();
        root.remove();
      },
    };
  }

  WS.views.draw = { mount };
})();
