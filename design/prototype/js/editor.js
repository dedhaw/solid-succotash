// Code editor view (module: editor, prefix ed-). One tab is one file: ctx.tab.ref is a repo-relative path.
// A transparent <textarea> sits exactly over a highlighted layer, so typing, selection, undo and the caret are native.
// Buffers are kept per path in `docs` for the session, so a tab that is closed and reopened keeps its edits.
(function () {
  const WS = window.WS;
  const { h, store, actions } = WS;
  const LINE = 20, PAD_TOP = 6, PAD_LEFT = 12;
  const rm = () => WS.reducedMotion();
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  // =====================================================================================
  // File contents
  // =====================================================================================
  const R = String.raw;
  const CONTENT = {
    'app/checkout/page.tsx': R`import { redirect } from 'next/navigation'
import { getSession } from '@/lib/auth'
import { LineItem } from '@/components/cart/line-item'
import { Totals } from '@/components/cart/totals'
import { Button } from '@/components/button'
import { getCart, placeOrder } from './actions'

export const metadata = { title: 'Checkout' }

const TAX_RATE = 0.0825
const FREE_SHIPPING_OVER = 7500 // cents

export default async function CheckoutPage() {
  const session = await getSession()
  if (!session) redirect('/login?next=/checkout')

  const cart = await getCart(session.userId)
  if (cart.items.length === 0) redirect('/')

  const subtotal = cart.items.reduce((sum, item) => sum + item.price * item.quantity, 0)
  const shipping = subtotal >= FREE_SHIPPING_OVER ? 0 : 599
  const tax = Math.round(subtotal * TAX_RATE)

  return (
    <main className="checkout">
      <h1>Checkout</h1>
      <section aria-label="Your cart">
        <ul className="checkout-items">
          {cart.items.map((item) => (
            <LineItem key={item.id} item={item} />
          ))}
        </ul>
      </section>
      {/* Totals are computed on the server so the client cannot change them. */}
      <Totals subtotal={subtotal} shipping={shipping} tax={tax} />
      <form action={placeOrder}>
        <input type="hidden" name="cartId" value={cart.id} />
        <Button type="submit" disabled={cart.items.length === 0}>
          Pay now
        </Button>
      </form>
    </main>
  )
}
`,
    'app/checkout/actions.ts': R`'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { requireSession } from '@/lib/auth'
import { createPaymentIntent } from '@/lib/stripe'

export type CartItem = { id: string; name: string; price: number; quantity: number }
export type Cart = { id: string; items: CartItem[] }

const carts = new Map<string, Cart>()

export async function getCart(userId: string): Promise<Cart> {
  const cart = carts.get(userId)
  if (cart) return cart
  const empty: Cart = { id: crypto.randomUUID(), items: [] }
  carts.set(userId, empty)
  return empty
}

export async function setQuantity(itemId: string, quantity: number) {
  const session = await requireSession()
  const cart = await getCart(session.userId)
  const item = cart.items.find((i) => i.id === itemId)
  if (!item) return
  if (quantity <= 0) cart.items = cart.items.filter((i) => i.id !== itemId)
  else item.quantity = Math.min(quantity, 99)
  revalidatePath('/checkout')
}

export async function placeOrder(form: FormData) {
  const session = await requireSession()
  const cart = await getCart(session.userId)
  if (form.get('cartId') !== cart.id) throw new Error('This cart is out of date. Reload the page.')

  const amount = cart.items.reduce((sum, i) => sum + i.price * i.quantity, 0)
  const intent = await createPaymentIntent({ amount, customer: session.userId, cartId: cart.id })
  redirect('/checkout/pay?intent=' + intent.id)
}
`,
    'app/layout.tsx': R`import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import Link from 'next/link'
import { getSession } from '@/lib/auth'
import './globals.css'

export const metadata: Metadata = {
  title: { default: 'Storefront', template: '%s · Storefront' },
  description: 'Small-batch goods, shipped from our workshop.',
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const session = await getSession()

  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <Link href="/" className="site-name">
            Storefront
          </Link>
          <nav aria-label="Main">
            <Link href="/checkout">Cart</Link>
            {session ? <Link href="/account">Account</Link> : <Link href="/login">Sign in</Link>}
          </nav>
        </header>
        {children}
        <footer className="site-footer">Free shipping on orders over $75.</footer>
      </body>
    </html>
  )
}
`,
    'app/page.tsx': R`import Link from 'next/link'
import { Button } from '@/components/button'

type Product = { id: string; name: string; price: number; blurb: string }

const PRODUCTS: Product[] = [
  { id: 'mug', name: 'Stoneware mug', price: 2400, blurb: 'Holds 350 ml. Dishwasher safe.' },
  { id: 'tote', name: 'Canvas tote', price: 3200, blurb: 'Heavy cotton with a zip pocket.' },
  { id: 'notebook', name: 'Dot grid notebook', price: 1800, blurb: '160 pages that lie flat.' },
  { id: 'candle', name: 'Cedar candle', price: 2800, blurb: 'Burns for about 40 hours.' },
]

const money = (cents: number) => '$' + (cents / 100).toFixed(2)

export default function HomePage() {
  return (
    <main className="home">
      <h1>Small-batch goods</h1>
      <ul className="product-grid">
        {PRODUCTS.map((product) => (
          <li key={product.id} className="product">
            <h2>{product.name}</h2>
            <p>{product.blurb}</p>
            <span className="price">{money(product.price)}</span>
            <Button variant="quiet">Add to cart</Button>
          </li>
        ))}
      </ul>
      <Link href="/checkout">Go to checkout</Link>
    </main>
  )
}
`,
    'app/globals.css': R`:root {
  --bg: #fbf9f4;
  --ink: #1d1b18;
  --muted: #6f685c;
  --line: #e4ded2;
  --accent: #b2452c;
  --radius: 10px;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 16px/1.5 'Geist', system-ui, sans-serif;
}

/* header and footer */
.site-header {
  display: flex;
  justify-content: space-between;
  padding: 16px 24px;
  border-bottom: 1px solid var(--line);
}

.site-footer {
  padding: 24px;
  color: var(--muted);
  font-size: 0.875rem;
}

.checkout {
  max-width: 640px;
  margin: 0 auto;
  padding: 32px 24px;
}

.checkout-items {
  margin: 0;
  padding: 0;
  list-style: none;
}

.button:hover {
  background: color-mix(in srgb, var(--accent) 88%, black);
}

@media (max-width: 600px) {
  .checkout {
    padding: 20px 16px;
  }
}
`,
    'components/cart/totals.tsx': R`type Props = {
  subtotal: number
  shipping: number
  tax: number
}

const money = (cents: number) => '$' + (cents / 100).toFixed(2)

export function Totals({ subtotal, shipping, tax }: Props) {
  const total = subtotal + shipping + tax

  return (
    <dl className="totals">
      <div className="totals-row">
        <dt>Subtotal</dt>
        <dd>{money(subtotal)}</dd>
      </div>
      <div className="totals-row">
        <dt>Shipping</dt>
        <dd>{shipping === 0 ? 'Free' : money(shipping)}</dd>
      </div>
      <div className="totals-row">
        <dt>Tax</dt>
        <dd>{money(tax)}</dd>
      </div>
      <div className="totals-row totals-total">
        <dt>Total</dt>
        <dd>{money(total)}</dd>
      </div>
    </dl>
  )
}
`,
    'components/cart/line-item.tsx': R`'use client'

import { useTransition } from 'react'
import { setQuantity } from '@/app/checkout/actions'
import type { CartItem } from '@/app/checkout/actions'

const money = (cents: number) => '$' + (cents / 100).toFixed(2)

export function LineItem({ item }: { item: CartItem }) {
  const [pending, startTransition] = useTransition()

  function change(by: number) {
    startTransition(() => setQuantity(item.id, item.quantity + by))
  }

  return (
    <li className="line-item" aria-busy={pending}>
      <span className="line-item-name">{item.name}</span>
      <div className="line-item-qty">
        <button type="button" onClick={() => change(-1)} aria-label="Remove one">
          -
        </button>
        <span>{item.quantity}</span>
        <button type="button" onClick={() => change(1)} aria-label="Add one">
          +
        </button>
      </div>
      <span className="line-item-price">{money(item.price * item.quantity)}</span>
    </li>
  )
}
`,
    'components/button.tsx': R`import type { ButtonHTMLAttributes } from 'react'

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'quiet'
}

export function Button({ variant = 'primary', className, children, ...rest }: Props) {
  const classes = ['button', 'button-' + variant, className].filter(Boolean).join(' ')

  return (
    <button className={classes} {...rest}>
      {children}
    </button>
  )
}
`,
    'diagrams/architecture.excalidraw': R`{
  "type": "excalidraw",
  "version": 2,
  "source": "workspace",
  "elements": [
    { "id": "web", "type": "rectangle", "x": 80, "y": 120, "width": 180, "height": 64, "label": "Next.js app" },
    { "id": "api", "type": "rectangle", "x": 340, "y": 120, "width": 180, "height": 64, "label": "API routes" },
    { "id": "auth", "type": "rectangle", "x": 340, "y": 260, "width": 180, "height": 64, "label": "Auth" },
    { "id": "stripe", "type": "ellipse", "x": 600, "y": 110, "width": 160, "height": 84, "label": "Stripe" },
    { "id": "pg", "type": "rectangle", "x": 600, "y": 260, "width": 180, "height": 64, "label": "Postgres" },
    { "id": "a1", "type": "arrow", "start": "web", "end": "api" },
    { "id": "a2", "type": "arrow", "start": "api", "end": "stripe" },
    { "id": "a3", "type": "arrow", "start": "api", "end": "auth" },
    { "id": "a4", "type": "arrow", "start": "auth", "end": "pg" }
  ],
  "appState": {
    "viewBackgroundColor": "#171513",
    "gridSize": null
  },
  "files": {}
}
`,
    'diagrams/checkout-flow.excalidraw': R`{
  "type": "excalidraw",
  "version": 2,
  "source": "workspace",
  "elements": [
    { "id": "cart", "type": "rectangle", "x": 60, "y": 140, "width": 150, "height": 60, "label": "Cart" },
    { "id": "signin", "type": "diamond", "x": 270, "y": 120, "width": 140, "height": 100, "label": "Signed in?" },
    { "id": "login", "type": "rectangle", "x": 270, "y": 290, "width": 140, "height": 60, "label": "Log in" },
    { "id": "checkout", "type": "rectangle", "x": 470, "y": 140, "width": 150, "height": 60, "label": "Checkout" },
    { "id": "pay", "type": "rectangle", "x": 680, "y": 140, "width": 150, "height": 60, "label": "Payment" },
    { "id": "done", "type": "ellipse", "x": 890, "y": 135, "width": 130, "height": 70, "label": "Receipt" },
    { "id": "f1", "type": "arrow", "start": "cart", "end": "signin" },
    { "id": "f2", "type": "arrow", "start": "signin", "end": "checkout", "label": "yes" },
    { "id": "f3", "type": "arrow", "start": "signin", "end": "login", "label": "no" },
    { "id": "f4", "type": "arrow", "start": "login", "end": "checkout" },
    { "id": "f5", "type": "arrow", "start": "checkout", "end": "pay" },
    { "id": "f6", "type": "arrow", "start": "pay", "end": "done" }
  ],
  "appState": {
    "viewBackgroundColor": "#171513",
    "gridSize": null
  },
  "files": {}
}
`,
    'lib/auth.ts': R`import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'

export type Session = { userId: string; email: string; expires: number }

const COOKIE = 'sf_session'
const MAX_AGE = 60 * 60 * 24 * 7 // one week, in seconds

function decode(value: string): Session | null {
  try {
    const session = JSON.parse(atob(value)) as Session
    return session.expires > Date.now() ? session : null
  } catch {
    return null
  }
}

export async function getSession(): Promise<Session | null> {
  const store = await cookies()
  const raw = store.get(COOKIE)?.value
  return raw ? decode(raw) : null
}

export async function requireSession(next = '/'): Promise<Session> {
  const session = await getSession()
  if (!session) redirect('/login?next=' + encodeURIComponent(next))
  return session
}

// Only same-site paths are allowed, so a crafted link cannot send people elsewhere.
export function safeRedirect(next: string | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//')) return '/'
  return next
}

export async function signIn(userId: string, email: string, next: string | null) {
  const session: Session = { userId, email, expires: Date.now() + MAX_AGE * 1000 }
  const store = await cookies()
  store.set(COOKIE, btoa(JSON.stringify(session)), { httpOnly: true, sameSite: 'lax', maxAge: MAX_AGE })
  redirect(safeRedirect(next))
}

export async function signOut() {
  const store = await cookies()
  store.delete(COOKIE)
  redirect('/')
}
`,
    'lib/stripe.ts': R`import Stripe from 'stripe'

const secret = process.env.STRIPE_SECRET_KEY
if (!secret) throw new Error('STRIPE_SECRET_KEY is not set. Copy .env.example to .env.local.')

export const stripe = new Stripe(secret)

type IntentInput = { amount: number; customer: string; cartId: string }

export async function createPaymentIntent({ amount, customer, cartId }: IntentInput) {
  if (amount < 50) throw new Error('The order total is below the minimum charge.')

  return stripe.paymentIntents.create(
    {
      amount,
      currency: 'usd',
      automatic_payment_methods: { enabled: true },
      metadata: { customer, cartId },
    },
    { idempotencyKey: 'cart-' + cartId },
  )
}

export async function verifyWebhook(body: string, signature: string | null) {
  const key = process.env.STRIPE_WEBHOOK_SECRET
  if (!key || !signature) return null
  try {
    return stripe.webhooks.constructEvent(body, signature, key)
  } catch {
    return null
  }
}
`,
    'package.json': R`{
  "name": "storefront",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start",
    "lint": "next lint",
    "test": "vitest run"
  },
  "dependencies": {
    "next": "^15.1.3",
    "react": "^19.0.0",
    "react-dom": "^19.0.0",
    "stripe": "^17.5.0",
    "zod": "^3.24.1"
  },
  "devDependencies": {
    "@testing-library/react": "^16.1.0",
    "@types/node": "^22.10.5",
    "@types/react": "^19.0.4",
    "@vitejs/plugin-react": "^4.3.4",
    "eslint": "^9.17.0",
    "eslint-config-next": "^15.1.3",
    "jsdom": "^25.0.1",
    "typescript": "^5.7.2",
    "vitest": "^2.1.8"
  },
  "engines": {
    "node": ">=22"
  }
}
`,
    'README.md': [
      '# Storefront',
      '',
      'A small Next.js shop: a product list, a cart and a Stripe checkout.',
      '',
      '## Getting started',
      '',
      '```bash',
      'cp .env.example .env.local',
      'npm install',
      'npm run dev',
      '```',
      '',
      'The app runs at [localhost:3000](http://localhost:3000).',
      '',
      '## Layout',
      '',
      '- `app/` holds the routes. `app/checkout` is the checkout page and its server actions.',
      '- `components/` holds shared pieces such as the cart line items and totals.',
      '- `lib/auth.ts` reads the session cookie. `lib/stripe.ts` wraps the Stripe client.',
      '- `diagrams/` holds the architecture and checkout flow drawings.',
      '',
      '## Scripts',
      '',
      '1. `npm run dev` starts the dev server.',
      '2. `npm test` runs the tests once.',
      '3. `npm run lint` checks the code.',
      '',
      '> Prices are stored as **integer cents** and formatted where they are shown.',
      '',
    ].join('\n'),
    'tsconfig.json': R`{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["dom", "dom.iterable", "esnext"],
    "module": "esnext",
    "moduleResolution": "bundler",
    "jsx": "preserve",
    "strict": true,
    "noEmit": true,
    "incremental": true,
    "esModuleInterop": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "skipLibCheck": true,
    "plugins": [{ "name": "next" }],
    "paths": {
      "@/*": ["./*"]
    }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules"]
}
`,
    '.env.example': R`# Copy this file to .env.local and fill in the values.

# Stripe (test mode keys from the dashboard)
STRIPE_SECRET_KEY=sk_test_replace_me
STRIPE_WEBHOOK_SECRET=whsec_replace_me
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_replace_me

# Sessions
SESSION_SECRET=replace_with_32_random_bytes
SESSION_MAX_AGE_DAYS=7

# Where the app is served
NEXT_PUBLIC_SITE_URL=http://localhost:3000

# Postgres
DATABASE_URL=postgres://storefront:storefront@localhost:5432/storefront

# Feature flags
FEATURE_GUEST_CHECKOUT=false
FEATURE_SAVED_CARDS=false

# Logging: debug, info, warn or error
LOG_LEVEL=info
`,
  };

  // Every file in the tree gets content; a path that is not written above gets a short stub.
  function treePaths() {
    const out = [];
    const walk = (nodes, prefix) => (nodes || []).forEach((n) => { const p = prefix + n.name; if (n.dir) walk(n.kids, p + '/'); else out.push(p); });
    walk(WS.data && WS.data.FILES, '');
    return out;
  }
  function stub(path) {
    const name = path.split('/').pop();
    const lang = langOf(path).id;
    if (lang === 'json') return '{\n  "name": "' + name.replace(/\.[^.]+$/, '') + '"\n}\n';
    if (lang === 'css') return '/* ' + name + ' */\n';
    if (lang === 'md') return '# ' + name.replace(/\.[^.]+$/, '') + '\n';
    if (lang === 'ts' || lang === 'tsx' || lang === 'js') return '// ' + path + '\n\nexport {}\n';
    return '';
  }
  treePaths().forEach((p) => { if (CONTENT[p] == null) CONTENT[p] = stub(p); });

  // =====================================================================================
  // Languages and tokenizers. A tokenizer returns [[class, text], ...]; class '' is plain text.
  // =====================================================================================
  function langOf(path) {
    const name = String(path).split('/').pop().toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    if (ext === 'tsx') return { id: 'tsx', label: 'TypeScript JSX' };
    if (ext === 'ts') return { id: 'ts', label: 'TypeScript' };
    if (ext === 'jsx') return { id: 'tsx', label: 'JavaScript JSX' };
    if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return { id: 'js', label: 'JavaScript' };
    if (ext === 'json' || ext === 'excalidraw') return { id: 'json', label: 'JSON' };
    if (ext === 'css') return { id: 'css', label: 'CSS' };
    if (ext === 'md' || ext === 'mdx') return { id: 'md', label: 'Markdown' };
    if (/^\.env/.test(name)) return { id: 'env', label: 'Environment' };
    return { id: 'plain', label: 'Plain text' };
  }

  function sink() {
    const out = [];
    const push = (cls, text) => {
      if (!text) return;
      const last = out[out.length - 1];
      if (last && last[0] === cls) last[1] += text; else out.push([cls, text]);
    };
    return { out, push };
  }

  const KW = new Set('import from export default const let var function return if else for while do switch case break continue new try catch finally throw async await class extends implements interface type enum as of in typeof instanceof void delete this super yield static readonly public private protected declare namespace satisfies keyof'.split(' '));
  const CONSTS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);
  const PRIMS = new Set(['string', 'number', 'boolean', 'any', 'unknown', 'never', 'object', 'bigint', 'symbol']);
  const RX = {
    ws: /\s+/y, id: /[A-Za-z_$][\w$]*/y, num: /0x[\da-f]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?n?/yi,
    line: /\/\/[^\n]*/y, block: /\/\*[\s\S]*?(?:\*\/|$)/y,
    sq: /'(?:[^'\\\n]|\\.)*'?/y, dq: /"(?:[^"\\\n]|\\.)*"?/y, tpl: /`(?:[^`\\]|\\[\s\S])*`?/y,
    tagOpen: /<[A-Za-z][\w.$-]*/y, tagClose: /<\/[\w.$-]*/y, attr: /[A-Za-z_$][\w$:-]*/y, text: /[^<{]+/y,
  };

  // JS / TS, with JSX when jsx is true. A small mode stack tells code, a tag's attributes and an element's children apart.
  function tokJS(src, jsx, ts) {
    const { out, push } = sink();
    const stack = [{ m: 'code', b: 0 }];
    const n = src.length;
    let i = 0, last = 'op'; // what came before: 'word' (a value) or 'op'; a "<" after a value is a comparison, not a tag
    const m = (r) => { r.lastIndex = i; const x = r.exec(src); return x ? x[0] : null; };
    while (i < n) {
      const top = stack[stack.length - 1], ch = src[i];
      let t;
      if (top.m === 'kids') {
        if (ch === '{') { push('pu', ch); i++; stack.push({ m: 'code', b: 0 }); last = 'op'; continue; }
        if (ch === '<') {
          if (src[i + 1] === '/') { t = m(RX.tagClose); push('pu', '</'); push('t', t.slice(2)); i += t.length; stack.pop(); stack.push({ m: 'tag', close: true }); continue; }
          if ((t = m(RX.tagOpen))) { push('pu', '<'); push('t', t.slice(1)); i += t.length; stack.push({ m: 'tag' }); continue; }
          if (src[i + 1] === '>') { push('pu', '<>'); i += 2; stack.push({ m: 'kids' }); continue; }
          push('', ch); i++; continue;
        }
        t = m(RX.text); push('', t); i += t.length; continue;
      }
      if (top.m === 'tag') {
        if ((t = m(RX.ws))) { push('', t); i += t.length; continue; }
        if (ch === '{') { push('pu', ch); i++; stack.push({ m: 'code', b: 0 }); last = 'op'; continue; }
        if (ch === '/' && src[i + 1] === '>') { push('pu', '/>'); i += 2; stack.pop(); last = 'word'; continue; }
        if (ch === '>') { push('pu', '>'); i++; stack.pop(); if (!top.close) stack.push({ m: 'kids' }); last = 'word'; continue; }
        if ((t = m(ch === '"' ? RX.dq : ch === "'" ? RX.sq : RX.ws))) { push('s', t); i += t.length; continue; }
        if ((t = m(RX.attr))) { push('a', t); i += t.length; continue; }
        push('pu', ch); i++; continue;
      }
      // code
      if ((t = m(RX.ws))) { push('', t); i += t.length; continue; }
      if (ch === '/' && src[i + 1] === '/') { t = m(RX.line); push('c', t); i += t.length; continue; }
      if (ch === '/' && src[i + 1] === '*') { t = m(RX.block); push('c', t); i += t.length; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { t = m(ch === "'" ? RX.sq : ch === '"' ? RX.dq : RX.tpl); push('s', t); i += t.length; last = 'word'; continue; }
      if (/\d/.test(ch) && (t = m(RX.num))) { push('n', t); i += t.length; last = 'word'; continue; }
      if ((t = m(RX.id))) {
        const prev = src[i - 1];
        i += t.length;
        let j = i; while (src[j] === ' ') j++;
        const call = src[j] === '(';
        if (prev === '.') { push(call ? 'f' : '', t); last = 'word'; }
        else if (KW.has(t)) { push('k', t); last = t === 'this' || t === 'super' ? 'word' : 'op'; }
        else if (CONSTS.has(t)) { push('n', t); last = 'word'; }
        else if (ts && PRIMS.has(t) && !call) { push('t', t); last = 'word'; }
        else if (/^[A-Z][A-Z0-9_]+$/.test(t)) { push('n', t); last = 'word'; }
        else if (/^[A-Z]/.test(t)) { push('t', t); last = 'word'; }
        else { push(call ? 'f' : '', t); last = 'word'; }
        continue;
      }
      if (jsx && ch === '<' && last !== 'word') {
        if ((t = m(RX.tagOpen))) { push('pu', '<'); push('t', t.slice(1)); i += t.length; stack.push({ m: 'tag' }); continue; }
        if (src[i + 1] === '>') { push('pu', '<>'); i += 2; stack.push({ m: 'kids' }); continue; }
      }
      if (ch === '{') top.b++;
      else if (ch === '}') {
        if (top.b === 0 && stack.length > 1) { stack.pop(); push('pu', ch); i++; last = 'word'; continue; }
        top.b = Math.max(0, top.b - 1);
      }
      last = ch === ')' || ch === ']' ? 'word' : 'op';
      push('', ch); i++;
    }
    return out;
  }

  // rules: [[sticky regex, class | (match) => class]]; anything unmatched is plain
  function scan(src, rules) {
    const { out, push } = sink();
    let i = 0;
    outer: while (i < src.length) {
      for (const [re, cls] of rules) {
        re.lastIndex = i;
        const x = re.exec(src);
        if (x && x[0]) { push(typeof cls === 'function' ? cls(x[0]) : cls, x[0]); i += x[0].length; continue outer; }
      }
      push('', src[i]); i++;
    }
    return out;
  }
  const JSON_RULES = [
    [/"(?:[^"\\\n]|\\.)*"(?=\s*:)/y, 'p'], [/"(?:[^"\\\n]|\\.)*"?/y, 's'],
    [/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/yi, 'n'], [/\b(?:true|false|null)\b/y, 'n'], [/[\w$]+/y, ''],
  ];
  const tokJSON = (src) => scan(src, JSON_RULES);

  function tokCSS(src) {
    const { out, push } = sink();
    const n = src.length;
    let i = 0, val = false; // val: inside a declaration's value or an at-rule's prelude
    const m = (r) => { r.lastIndex = i; const x = r.exec(src); return x ? x[0] : null; };
    while (i < n) {
      const ch = src[i];
      let t;
      if (ch === '/' && src[i + 1] === '*') { t = m(RX.block); push('c', t); i += t.length; continue; }
      if (ch === '"' || ch === "'") { t = m(ch === '"' ? RX.dq : RX.sq); push('s', t); i += t.length; continue; }
      if (ch === '\n' || ch === ';' || ch === '{' || ch === '}') { val = false; push('', ch); i++; continue; }
      if ((t = m(/@[\w-]+/y))) { push('k', t); i += t.length; val = true; continue; }
      if ((t = m(/--[\w-]+/y))) { push('p', t); i += t.length; if (/^\s*:/.test(src.slice(i, i + 4))) val = true; continue; }
      if (!val && (t = m(/[\w-]+(?=\s*:[^{}\n]*(?:;|\n|$))/y))) { push('p', t); i += t.length; val = true; continue; }
      if (val) {
        if ((t = m(/#[0-9a-fA-F]{3,8}\b/y))) { push('n', t); i += t.length; continue; }
        if ((t = m(/-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|%|vh|vw|ms|s|deg|fr)?/y))) { push('n', t); i += t.length; continue; }
        if ((t = m(/[\w-]+(?=\()/y))) { push('f', t); i += t.length; continue; }
        if ((t = m(/[\w-]+/y))) { push('', t); i += t.length; continue; }
      } else if ((t = m(/[.#]?[\w-]+|[*&]/y))) { push('t', t); i += t.length; continue; }
      push('', ch); i++;
    }
    return out;
  }

  const MD_INLINE = [
    [/`[^`\n]*`/y, 's'], [/\*\*[^*\n]+\*\*/y, 'f'], [/\[[^\]\n]*\](?=\()/y, 't'], [/\((?:https?:|\/|\.)[^)\s]*\)/y, 'c'], [/[^`*[(]+/y, ''],
  ];
  function tokMD(src) {
    const { out, push } = sink();
    let fence = false;
    src.split('\n').forEach((line, li) => {
      if (li) push('', '\n');
      let x;
      if (/^\s*(```|~~~)/.test(line)) { push('c', line); fence = !fence; }
      else if (fence) push('s', line);
      else if ((x = /^(#{1,6}\s+)(.*)$/.exec(line))) { push('k', x[1]); push('f', x[2]); }
      else if (/^\s*>/.test(line)) { x = /^(\s*>\s?)(.*)$/.exec(line); push('k', x[1]); scan(x[2], MD_INLINE).forEach((t) => push(t[0], t[1])); }
      else {
        x = /^(\s*(?:[-*+]|\d+\.)\s+)/.exec(line);
        if (x) push('k', x[1]);
        scan(x ? line.slice(x[1].length) : line, MD_INLINE).forEach((t) => push(t[0], t[1]));
      }
    });
    return out;
  }
  function tokEnv(src) {
    const { out, push } = sink();
    src.split('\n').forEach((line, li) => {
      if (li) push('', '\n');
      let x;
      if (/^\s*#/.test(line)) push('c', line);
      else if ((x = /^(\s*[\w.]+)(\s*=\s*)(.*)$/.exec(line))) { push('p', x[1]); push('', x[2]); push(/^(?:true|false|\d+)$/.test(x[3]) ? 'n' : 's', x[3]); }
      else push('', line);
    });
    return out;
  }
  function tokenize(lang, src) {
    try {
      if (lang === 'tsx') return tokJS(src, true, true);
      if (lang === 'ts') return tokJS(src, false, true);
      if (lang === 'js') return tokJS(src, true, false);
      if (lang === 'json') return tokJSON(src);
      if (lang === 'css') return tokCSS(src);
      if (lang === 'md') return tokMD(src);
      if (lang === 'env') return tokEnv(src);
    } catch (e) { console.error('editor: tokenizer failed', e); }
    return [['', src]];
  }
  // tokens -> one HTML string per line
  function linesHTML(tokens) {
    const lines = [''];
    for (const [cls, text] of tokens) {
      const parts = text.split('\n');
      for (let k = 0; k < parts.length; k++) {
        if (k) lines.push('');
        if (parts[k]) lines[lines.length - 1] += cls ? '<span class="ed-' + cls + '">' + esc(parts[k]) + '</span>' : esc(parts[k]);
      }
    }
    return lines;
  }

  // =====================================================================================
  // Documents (one per path, shared by every tab showing it)
  // =====================================================================================
  // doc.text is the buffer; doc.disk is the file as last saved or last written by an agent.
  // doc.base is the file without the person's edits and doc.baseAgent its per-line gutter marks for what agents changed:
  // 'a' (added), 'm' (modified) or null. The buffer's marks are worked out from those by comparing lines (lineMarks).
  const docs = new Map();
  const instances = new Set();
  const nulls = (n) => new Array(n).fill(null);
  const hash = (s) => { let x = 7; for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) >>> 0; return x; };

  // Where an agent's uncommitted changes sit in a file. Known files get marks on the lines that match what the agent did.
  const MARK_RULES = {
    'components/cart/totals.tsx': (line, i, n) => (i < n - 1 ? 'a' : null),
    'app/checkout/page.tsx': (line) => (/const subtotal|<main/.test(line) ? 'm' : /Totals|shipping|\btax\b|TAX_RATE|FREE_SHIPPING/.test(line) ? 'a' : null),
    'lib/auth.ts': (line) => (/redirect\(safeRedirect|if \(!session\) redirect/.test(line) ? 'm' : /safeRedirect|Only same-site|^\s*return next$/.test(line) ? 'a' : null),
    'package.json': (line) => (/"\^\d/.test(line) ? 'm' : null),
  };
  function agentMarks(path, lines, ch) {
    const n = lines.length;
    if (!ch) return nulls(n);
    if (MARK_RULES[path]) return lines.map((l, i) => MARK_RULES[path](l, i, n));
    if (!ch.del && ch.add >= n - 3) return lines.map((l, i) => (i < n - 1 || l ? 'a' : null));
    const out = nulls(n);
    const adds = Math.min(ch.add, Math.max(2, Math.round(n * 0.22))), mods = Math.min(ch.del, Math.max(1, Math.round(n * 0.08)));
    const first = Math.ceil(adds * 0.6);
    let at = 3 + (hash(path) % Math.max(1, n - adds - mods - 12));
    const put = (count, kind) => { for (let k = 0; k < count && at < n - 1; k++, at++) out[at] = kind; at += 4; };
    put(first, 'a'); if (ch.del) put(mods, 'm'); put(adds - first, 'a');
    return out;
  }
  const changeFor = (s, path) => ((s.changes && s.changes[s.workspaceId]) || []).find((c) => c.path === path) || null;

  // Gutter marks for the buffer: a line also in base keeps base's mark, a line that replaces one is 'm', a new line is 'a'.
  function lineMarks(base, baseAgent, cur) {
    const out = nulls(cur.length);
    let p = 0;
    while (p < base.length && p < cur.length && base[p] === cur[p]) { out[p] = baseAgent[p]; p++; }
    let s = 0;
    while (s < base.length - p && s < cur.length - p && base[base.length - 1 - s] === cur[cur.length - 1 - s]) { out[cur.length - 1 - s] = baseAgent[base.length - 1 - s]; s++; }
    const A = base.length - p - s, B = cur.length - p - s;
    if (!B) return out;
    if (!A || A * B > 400000) { for (let j = 0; j < B; j++) out[p + j] = A ? 'm' : 'a'; return out; }
    // longest common subsequence of the lines in between: dp[i][j] is its length for base[i..] and cur[j..]
    const W = B + 1, dp = new Uint16Array((A + 1) * W);
    for (let i = A - 1; i >= 0; i--) for (let j = B - 1; j >= 0; j--) {
      dp[i * W + j] = base[p + i] === cur[p + j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    }
    let i = 0, j = 0, gone = 0; // gone: base lines dropped since the last line both sides share
    while (j < B) {
      if (i < A && base[p + i] === cur[p + j]) { out[p + j] = baseAgent[p + i]; i++; j++; gone = 0; }
      else if (i < A && dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { i++; gone++; }
      else { out[p + j] = gone > 0 ? 'm' : 'a'; if (gone > 0) gone--; j++; }
    }
    return out;
  }

  function getDoc(path) {
    let d = docs.get(path);
    if (d) return d;
    const s = store.get();
    const text = CONTENT[path] != null ? CONTENT[path] : stub(path);
    const ch = changeFor(s, path);
    const base = text.split('\n');
    d = {
      path, lang: langOf(path), text, base, baseAgent: agentMarks(path, base, ch), disk: { text },
      status: 'saved', conflict: false, wsId: s.workspaceId, seen: ch ? ch.add + ch.del : 0, patches: 0, lastDisk: 0,
      timer: null, scroll: null, sel: null, flash: null,
    };
    docs.set(path, d);
    return d;
  }
  const isDirty = (d) => d.text !== d.disk.text;
  const each = (d, fn) => instances.forEach((i) => { if (i.doc === d) fn(i); });

  function setStatus(d, status) {
    d.status = status;
    each(d, (i) => i.showStatus());
  }
  function settle(d) { // the status the buffer has when nothing is in flight
    setStatus(d, d.conflict ? 'conflict' : isDirty(d) ? 'edited' : 'saved');
  }
  function save(d) {
    if (d.conflict) { each(d, (i) => i.nudgeBanner()); return; } // the save is refused until the conflict is answered
    clearTimeout(d.timer);
    setStatus(d, 'saving');
    d.timer = setTimeout(() => {
      d.disk = { text: d.text };
      setStatus(d, 'saved');
      each(d, (i) => i.syncDirty());
    }, rm() ? 0 : 520);
  }

  // ----- an agent writes the file -----
  const TS_ADDS = [
    ['', "export const dynamic = 'force-dynamic'"],
    ['', '// Prices are integer cents everywhere; format them where they are shown.'],
    ['', 'const MAX_QUANTITY = 99'],
  ];
  const SCRIPT_ADDS = ['    "typecheck": "tsc --noEmit",', '    "format": "prettier --write .",', '    "test:watch": "vitest",'];
  const CSS_ADDS = [
    ['', '.totals-row {', '  display: flex;', '  justify-content: space-between;', '}'],
    ['', '.totals-total {', '  font-weight: 600;', '}'],
    ['', '.line-item[aria-busy="true"] {', '  opacity: 0.6;', '}'],
  ];
  const MD_ADDS = [
    ['', '## Recent changes', '', '- The checkout page shows order totals.'],
    ['- Shipping is free on orders over $75.'],
    ['- Tax is worked out on the server.'],
  ];
  const ENV_ADDS = [['', '# Checkout', 'FEATURE_ORDER_TOTALS=true'], ['TAX_RATE=0.0825'], ['FREE_SHIPPING_OVER_CENTS=7500']];
  // -> { lines, from, count, kind } : the file after the agent's k-th edit and the lines it touched
  function diskPatch(lang, lines, k) {
    lines = lines.slice();
    const end = lines.length && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length; // before the final newline
    const insert = (at, add) => { lines.splice(at, 0, ...add); return { lines, from: at, count: add.length, kind: 'a' }; };
    if (lang === 'ts' || lang === 'tsx' || lang === 'js') {
      let at = 0;
      lines.forEach((l, i) => { if (/^import\s|^'use /.test(l)) at = i + 1; });
      const add = TS_ADDS[k % TS_ADDS.length];
      return insert(at, at ? add : add.slice(1).concat(''));
    }
    if (lang === 'json') {
      const scripts = lines.findIndex((l) => /^\s*"scripts"\s*:\s*\{\s*$/.test(l));
      if (scripts >= 0) return insert(scripts + 1, [SCRIPT_ADDS[k % SCRIPT_ADDS.length]]);
      const nums = lines.map((l, i) => (/:\s*-?\d+\b/.test(l) ? i : -1)).filter((i) => i >= 0);
      if (nums.length) {
        const at = nums[(1 + k * 2) % nums.length];
        lines[at] = lines[at].replace(/(:\s*)(-?\d+)\b/, (_, a, b) => a + (+b + 20));
        return { lines, from: at, count: 1, kind: 'm' };
      }
      return insert(Math.min(1, end), ['  "updated": true,']);
    }
    if (lang === 'css') return insert(end, CSS_ADDS[k % CSS_ADDS.length]);
    if (lang === 'md') return insert(end, MD_ADDS[k % MD_ADDS.length]);
    if (lang === 'env') return insert(end, ENV_ADDS[k % ENV_ADDS.length]);
    return insert(end, ['# edited by the agent']);
  }
  function diskChanged(d) {
    const now = Date.now();
    if (now - d.lastDisk < 300) return; // the event and the state change name the same write
    d.lastDisk = now;
    const wasDirty = isDirty(d) || d.status === 'saving';
    const k = d.patches++;
    const p = diskPatch(d.lang.id, d.disk.text.split('\n'), k); // the same edit lands in the file on disk and in the base the marks compare against
    const b = diskPatch(d.lang.id, d.base, k);
    if (b.kind === 'a') d.baseAgent.splice(b.from, 0, ...new Array(b.count).fill('a')); else d.baseAgent[b.from] = d.baseAgent[b.from] || 'm';
    d.base = b.lines;
    d.disk = { text: p.lines.join('\n') };
    d.flash = { from: p.from, count: p.count };
    if (wasDirty || d.conflict) {
      clearTimeout(d.timer);
      d.conflict = true;
      setStatus(d, 'conflict');
      each(d, (i) => i.showBanner());
      return;
    }
    takeDisk(d);
  }
  // the buffer becomes what is on disk; the lines the agent touched flash
  function takeDisk(d) {
    const before = d.text;
    d.text = d.disk.text;
    d.conflict = false;
    clearTimeout(d.timer);
    setStatus(d, 'updated');
    d.timer = setTimeout(() => settle(d), 2200);
    each(d, (i) => { i.replaced(before, d.flash); i.showBanner(); i.syncDirty(); });
  }
  function overwrite(d) { // keep the buffer; the agent's version is replaced on save
    d.conflict = false;
    each(d, (i) => i.showBanner());
    save(d);
  }

  let lastRepo = store.get().repo;
  store.subscribe((s) => {
    if (s.repo !== lastRepo) { lastRepo = s.repo; docs.forEach((d) => clearTimeout(d.timer)); docs.clear(); return; }
    docs.forEach((d) => {
      const ch = changeFor(s, d.path), total = ch ? ch.add + ch.del : 0;
      if (s.workspaceId !== d.wsId) { // another worktree's changes: redraw the marks, the text is not touched
        d.wsId = s.workspaceId; d.seen = total;
        d.baseAgent = agentMarks(d.path, d.base, ch);
        each(d, (i) => i.render());
      } else if (total > d.seen) { d.seen = total; diskChanged(d); }
      else d.seen = total;
    });
  });
  WS.on('file:written', (e) => {
    if (!e || !docs.has(e.path)) return;
    const s = store.get();
    if (e.wsId && e.wsId !== s.workspaceId) return;
    const d = docs.get(e.path), ch = changeFor(s, d.path);
    if (ch) d.seen = Math.max(d.seen, ch.add + ch.del);
    diskChanged(d);
  });

  // =====================================================================================
  // The view
  // =====================================================================================
  const WORDS = { saved: 'Saved', edited: 'Edited', saving: 'Saving\u2026', conflict: 'Not saved', updated: 'Updated from disk' };

  WS.views.editor = {
    mount(el, ctx) {
      let doc = null, tabId = ctx.tab.id, active = !!ctx.active, dead = false;
      let lineCount = 0, curLine = -1, charW = 0, wordTok = 0, wordNow = null, flashTimer = null, raf = 0;

      const crumbs = h('div', { class: 'ed-crumbs' });
      const statusEl = h('span', { class: 'ed-status', role: 'status' });
      const langEl = h('span', { class: 'ed-lang ws-mono' });
      const head = h('div', { class: 'ed-head' }, crumbs, statusEl, langEl);

      const banner = h('div', { class: 'ed-banner', role: 'alert' }, h('span', null, 'This file changed on disk while you were editing.'),
        h('div', { class: 'ed-banner-btns' },
          h('button', { type: 'button', class: 'ed-btn', onclick: () => { if (doc.conflict) { overwrite(doc); ta.focus({ preventScroll: true }); } } }, 'Overwrite'),
          h('button', { type: 'button', class: 'ed-btn ed-primary', onclick: () => { if (doc.conflict) { takeDisk(doc); ta.focus({ preventScroll: true }); } } }, 'Reload from disk')));
      const bannerWrap = h('div', { class: 'ed-banner-wrap', 'data-open': 'false' }, h('div', { class: 'ed-banner-clip' }, banner));
      bannerWrap.inert = true;

      const gutter = h('div', { class: 'ed-gutter ws-mono', 'aria-hidden': 'true' });
      const curBand = h('div', { class: 'ed-cur' });
      const hl = h('div', { class: 'ed-hl', 'aria-hidden': 'true' });
      const ta = h('textarea', { class: 'ed-ta', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', wrap: 'off' });
      const probe = h('span', { class: 'ed-probe', 'aria-hidden': 'true' }, 'xxxxxxxxxxxxxxxxxxxx');
      const code = h('div', { class: 'ed-code' }, curBand, hl, ta, probe);
      const inner = h('div', { class: 'ed-inner' }, gutter, code);
      const scroller = h('div', { class: 'ed-scroll ws-scroll' }, inner);
      const root = h('div', { class: 'ed-root' }, head, bannerWrap, scroller);
      el.append(root);

      // ----- header -----
      function drawCrumbs() {
        const parts = doc.path.split('/');
        const file = parts.pop();
        crumbs.replaceChildren(h('span', { class: 'ed-file' }, file));
        if (parts.length) crumbs.prepend(h('span', { class: 'ed-dirs' }, parts.map((p) => [h('span', { class: 'ed-dir' }, p), h('span', { class: 'ed-sep' }, '/')])));
        crumbs.title = doc.path;
        langEl.textContent = doc.lang.label;
        ta.setAttribute('aria-label', 'Edit ' + doc.path);
      }
      function showStatus(instant) {
        const state = doc.status;
        if (wordNow === state) return;
        wordNow = state;
        const tok = ++wordTok;
        const put = () => { if (tok !== wordTok || dead) return; statusEl.textContent = WORDS[state]; statusEl.dataset.state = state; statusEl.style.opacity = '1'; };
        if (instant || rm() || !statusEl.textContent) return put();
        statusEl.style.opacity = '0';
        setTimeout(put, 130);
      }
      function showBanner() {
        const open = !!doc.conflict;
        bannerWrap.dataset.open = String(open);
        bannerWrap.inert = !open;
      }
      function nudgeBanner() {
        if (rm() || !banner.animate) return;
        banner.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(0)' }], { duration: 240, easing: 'ease-in-out' });
      }
      function syncDirty() {
        const dirty = isDirty(doc) || doc.conflict;
        if (!actions.setTabDirty) return;
        const s = store.get();
        let tab = null;
        (s.panes || []).forEach((p) => p.tabs.forEach((t) => { if (t.id === tabId) tab = t; }));
        if (tab && !!tab.dirty !== dirty) actions.setTabDirty(tabId, dirty);
      }

      // ----- drawing -----
      function render() {
        const html = linesHTML(tokenize(doc.lang.id, doc.text));
        const n = html.length;
        const marks = lineMarks(doc.base, doc.baseAgent, doc.text.split('\n'));
        hl.innerHTML = html.map((l) => '<div class="ed-l">' + l + '</div>').join('');
        if (n !== lineCount) {
          while (gutter.childElementCount > n) gutter.lastElementChild.remove();
          for (let i = gutter.childElementCount; i < n; i++) gutter.append(h('div', { class: 'ed-gl' }, String(i + 1)));
          lineCount = n;
          root.dataset.digits = String(Math.max(2, String(n).length));
          if (gutter.children[curLine]) gutter.children[curLine].classList.remove('ed-on');
          curLine = -1;
        }
        const rows = gutter.children;
        for (let i = 0; i < n; i++) {
          const mark = marks[i] || '';
          if (rows[i].dataset.mark !== mark) rows[i].dataset.mark = mark;
          if (rows[i].classList.contains('ed-flash')) rows[i].classList.remove('ed-flash');
        }
        drawCaret();
      }
      const caretOffset = () => (ta.selectionDirection === 'backward' ? ta.selectionStart : ta.selectionEnd);
      function drawCaret() {
        const pos = caretOffset();
        let line = 0;
        for (let i = doc.text.indexOf('\n'); i !== -1 && i < pos; i = doc.text.indexOf('\n', i + 1)) line++;
        const collapsed = ta.selectionStart === ta.selectionEnd;
        curBand.style.transform = 'translateY(' + line * LINE + 'px)';
        curBand.style.opacity = collapsed ? '1' : '0';
        if (line !== curLine) {
          const rows = gutter.children;
          if (rows[curLine]) rows[curLine].classList.remove('ed-on');
          if (rows[line]) rows[line].classList.add('ed-on');
          curLine = line;
        }
        return line;
      }
      function measure() {
        const w = probe.getBoundingClientRect().width / (WS.scale() || 1) / 20;
        if (w > 0) charW = w;
        return charW;
      }
      // keep the caret on screen: the textarea itself never scrolls, the pane does
      function reveal() {
        const line = drawCaret();
        const pos = caretOffset();
        const col = pos - (doc.text.lastIndexOf('\n', pos - 1) + 1);
        const top = PAD_TOP + line * LINE;
        const padBottom = parseFloat(getComputedStyle(inner).paddingBottom) || 0;
        const viewH = scroller.clientHeight - Math.min(padBottom, scroller.clientHeight / 2);
        if (top < scroller.scrollTop + LINE) scroller.scrollTop = Math.max(0, top - LINE);
        else if (top + LINE > scroller.scrollTop + viewH - LINE) scroller.scrollTop = top + 2 * LINE - viewH;
        const cw = charW || measure();
        if (!cw) return;
        const x = PAD_LEFT + col * cw, gw = gutter.offsetWidth, viewW = scroller.clientWidth - gw;
        if (x < scroller.scrollLeft + 2 * cw) scroller.scrollLeft = Math.max(0, x - 6 * cw - PAD_LEFT);
        else if (x > scroller.scrollLeft + viewW - 4 * cw) scroller.scrollLeft = x - viewW + 8 * cw;
      }
      function flash(range) {
        if (!range || rm()) return;
        clearTimeout(flashTimer);
        const rows = [];
        for (let i = range.from; i < range.from + range.count; i++) { if (hl.children[i]) rows.push(hl.children[i]); if (gutter.children[i]) rows.push(gutter.children[i]); }
        rows.forEach((r) => r.classList.add('ed-flash'));
        flashTimer = setTimeout(() => rows.forEach((r) => r.classList.remove('ed-flash')), 1900);
        // bring the change into view unless the person is typing here
        const top = PAD_TOP + range.from * LINE, bottom = top + range.count * LINE;
        if (document.activeElement !== ta && (top < scroller.scrollTop || bottom > scroller.scrollTop + scroller.clientHeight - 40)) {
          scroller.scrollTo({ top: Math.max(0, top - scroller.clientHeight / 3), behavior: 'smooth' });
        }
      }
      // the buffer was replaced from disk
      function replaced(before, range) {
        let a = ta.selectionStart, b = ta.selectionEnd;
        const lines = doc.text.split('\n');
        const at = range ? lines.slice(0, range.from).join('\n').length : 0;
        const delta = doc.text.length - before.length;
        if (a > at) a = Math.max(at, a + delta);
        if (b > at) b = Math.max(at, b + delta);
        const st = scroller.scrollTop, sl = scroller.scrollLeft;
        ta.value = doc.text;
        try { ta.setSelectionRange(Math.min(a, doc.text.length), Math.min(b, doc.text.length)); } catch (e) {}
        scroller.scrollTop = st; scroller.scrollLeft = sl;
        render();
        flash(range);
      }

      // ----- editing -----
      function onInput() {
        const next = ta.value;
        if (next === doc.text) return;
        doc.text = next;
        clearTimeout(doc.timer);
        settle(doc);
        render();
        syncDirty();
        reveal();
      }
      // insert text as a native edit so undo keeps working; fall back to a plain replace
      function insert(text) {
        let ok = false;
        try { ok = document.execCommand('insertText', false, text); } catch (e) {}
        if (!ok) { ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end'); onInput(); }
      }
      function indentLines(out) {
        const v = ta.value, a = ta.selectionStart, b = ta.selectionEnd;
        const from = v.lastIndexOf('\n', a - 1) + 1;
        let to = v.indexOf('\n', b > a && v[b - 1] === '\n' ? b - 1 : b); if (to < 0) to = v.length;
        const block = v.slice(from, to).split('\n');
        const next = block.map((l) => (out ? l.replace(/^ {1,2}/, '') : l ? '  ' + l : l));
        const first = next[0].length - block[0].length;
        const text = next.join('\n');
        if (text === block.join('\n')) return;
        ta.setSelectionRange(from, to);
        insert(text);
        ta.setSelectionRange(Math.max(from, a + first), Math.max(from, b + text.length - (to - from)));
      }
      ta.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        const mod = e.metaKey || e.ctrlKey;
        const k = e.key.toLowerCase();
        if (mod && k === 's') { e.preventDefault(); e.stopPropagation(); save(doc); return; }
        // main.js leaves Cmd/Ctrl+B alone while a text field has focus; this field has it most of the time, so pass it on
        if (mod && k === 'b') { e.preventDefault(); actions.toggleSidebar(); return; }
        if (e.key === 'Tab' && !mod && !e.altKey) {
          e.preventDefault();
          if (e.shiftKey || ta.value.slice(ta.selectionStart, ta.selectionEnd).includes('\n')) indentLines(e.shiftKey);
          else insert('  ');
          return;
        }
        if (e.key === 'Enter' && !mod && !e.altKey && !e.shiftKey) {
          e.preventDefault();
          const v = ta.value, a = ta.selectionStart;
          const start = v.lastIndexOf('\n', a - 1) + 1;
          const lead = /^[ \t]*/.exec(v.slice(start, a))[0];
          const opens = /[{([]$/.test(v.slice(start, a).trimEnd());
          insert('\n' + lead + (opens ? '  ' : ''));
          return;
        }
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => { if (!dead && document.activeElement === ta) reveal(); }); // arrows, Home/End, paging
      });
      ta.addEventListener('input', onInput);
      ta.addEventListener('scroll', () => { if (ta.scrollTop) ta.scrollTop = 0; if (ta.scrollLeft) ta.scrollLeft = 0; });
      ['pointerup', 'keyup', 'focus', 'select'].forEach((type) => ta.addEventListener(type, drawCaret));
      ta.addEventListener('focus', () => { root.dataset.focus = 'true'; });
      ta.addEventListener('blur', () => { root.dataset.focus = 'false'; });
      const onSelection = () => { if (document.activeElement === ta) drawCaret(); };
      document.addEventListener('selectionchange', onSelection);
      // a click on the line numbers selects that line; a click below the text puts the caret at the end
      gutter.addEventListener('mousedown', (e) => {
        const row = e.target.closest('.ed-gl'); if (!row) return;
        e.preventDefault();
        const i = Array.prototype.indexOf.call(gutter.children, row), lines = doc.text.split('\n');
        const from = lines.slice(0, i).join('\n').length + (i ? 1 : 0);
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(from, Math.min(doc.text.length, from + lines[i].length + 1));
        drawCaret();
      });
      scroller.addEventListener('mousedown', (e) => {
        if (e.target !== scroller && e.target !== inner) return;
        e.preventDefault();
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(doc.text.length, doc.text.length);
        drawCaret();
      });

      const ro = new ResizeObserver(() => { root.dataset.narrow = String(root.clientWidth < 400); });
      ro.observe(root);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (!dead) measure(); });

      // ----- load a file into this tab -----
      function load(path) {
        if (doc) remember();
        doc = api.doc = getDoc(path || 'README.md');
        lineCount = 0; curLine = -1; wordNow = null;
        gutter.replaceChildren();
        ta.value = doc.text;
        const sel = doc.sel || [0, 0];
        try { ta.setSelectionRange(sel[0], sel[1]); } catch (e) {}
        drawCrumbs();
        showStatus(true);
        showBanner();
        render();
        const sc = doc.scroll || [0, 0];
        scroller.scrollTop = sc[0]; scroller.scrollLeft = sc[1];
        syncDirty();
      }
      function remember() {
        doc.scroll = [scroller.scrollTop, scroller.scrollLeft];
        doc.sel = [ta.selectionStart, ta.selectionEnd];
      }

      const api = { doc: null, render, showStatus: () => showStatus(false), showBanner, nudgeBanner, syncDirty, replaced };
      instances.add(api);
      load(ctx.tab.ref);
      // take the keyboard only when nothing else has it
      if (active && ctx.focused && (!document.activeElement || document.activeElement === document.body)) ta.focus({ preventScroll: true });

      return {
        update(next) {
          tabId = next.tab.id;
          const path = next.tab.ref || 'README.md';
          if (!docs.has(doc.path) || docs.get(doc.path) !== doc || path !== doc.path) load(path); // another file, or the repository was reopened
          active = !!next.active;
        },
        destroy() {
          dead = true;
          remember();
          instances.delete(api);
          document.removeEventListener('selectionchange', onSelection);
          ro.disconnect();
          clearTimeout(flashTimer);
          cancelAnimationFrame(raf);
          root.remove();
        },
      };
    },
  };
})();
