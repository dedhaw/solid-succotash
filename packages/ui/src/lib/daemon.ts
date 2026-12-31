/**
 * Connection to a Workspace daemon.
 *
 * Inside the desktop app the daemon is embedded and we ask Tauri where it is.
 * Anywhere else (a browser tab during `make dev-web`, the mobile app, or the
 * desktop app pointed at another machine) the target is a URL plus token that
 * the user chose, remembered in localStorage (the token on an iPhone in the
 * Keychain: `secrets.ts`).
 */
import { DAEMON_KEY, openTokens, recordsChanged, tokenInRecord, tokenOf } from "./secrets";

export interface DaemonTarget {
  /** Base URL with no trailing slash, e.g. `http://100.64.0.2:7433`. */
  url: string;
  token?: string;
  /** True when this is the daemon embedded in the desktop app. */
  embedded?: boolean;
}

/** Thrown by `api()` for any non-2xx response. `code` mirrors `ApiError.code`. */
export class DaemonError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DaemonError";
  }
}

const DEFAULT_URL = "http://127.0.0.1:7433";

/** How long a health check may go unanswered before the daemon counts as offline. */
export const PING_TIMEOUT_MS = 4000;

// A placeholder until `initDaemon` or `setDaemon` has picked the real daemon.
// Nothing is sent anywhere while `resolved` is false: see `daemonReady`.
let target: DaemonTarget = { url: DEFAULT_URL };
let resolved = false;
let resolving: Promise<DaemonTarget> | null = null;
// Bumped by every explicit choice, so a slower `initDaemon` cannot undo it.
let generation = 0;
const listeners = new Set<(target: DaemonTarget) => void>();

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function normalise(next: DaemonTarget): DaemonTarget {
  const clean: DaemonTarget = { ...next, url: next.url.replace(/\/+$/, "") };
  // Stored JSON and hand-built targets can carry `token: null` or "".
  if (typeof clean.token !== "string" || clean.token === "") delete clean.token;
  return clean;
}

function stored(): DaemonTarget | null {
  try {
    const raw = localStorage.getItem(DAEMON_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonTarget>;
    return typeof parsed.url === "string"
      ? normalise({ url: parsed.url, token: tokenOf(parsed.url, parsed.token) })
      : null;
  } catch {
    return null;
  }
}

/** The embedded daemon's address, or null outside the desktop app. */
export async function embeddedDaemon(): Promise<DaemonTarget | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const info = await invoke<{ url: string; token: string }>("daemon_info");
    return { ...info, embedded: true };
  } catch {
    return null;
  }
}

/**
 * Picks the daemon to talk to. A target the user chose earlier wins; otherwise
 * the embedded daemon; otherwise `VITE_DAEMON_URL` or the default local port.
 */
export function initDaemon(): Promise<DaemonTarget> {
  const started = ++generation;
  const run = (async () => {
    await openTokens();
    const chosen = stored() ?? (await embeddedDaemon());
    // `setDaemon` or a newer `initDaemon` ran while we were asking Tauri.
    if (started !== generation) return resolved ? target : daemonReady();
    target = chosen ?? normalise({ url: import.meta.env.VITE_DAEMON_URL ?? DEFAULT_URL });
    resolved = true;
    for (const listener of listeners) listener(target);
    return target;
  })();
  resolving = run;
  return run;
}

/**
 * Resolves once the daemon target is known, picking it if nobody has yet.
 * `api()`, `pingDaemon()` and the event stream wait for this, so no request
 * or socket ever goes to the placeholder address.
 */
export function daemonReady(): Promise<DaemonTarget> {
  if (resolved) return Promise.resolve(target);
  return resolving ?? initDaemon();
}

/** False until the target has been picked. Before that `getDaemon()` is a placeholder. */
export function isDaemonReady(): boolean {
  return resolved;
}

export function getDaemon(): DaemonTarget {
  return target;
}

/** Points the app at another daemon and remembers the choice. */
export function setDaemon(next: DaemonTarget): void {
  generation += 1;
  target = normalise(next);
  resolved = true;
  const { url, token } = target;
  localStorage.setItem(DAEMON_KEY, JSON.stringify(tokenInRecord() ? { url, token } : { url }));
  recordsChanged(url, token);
  for (const listener of listeners) listener(target);
}

/** Forgets a chosen remote daemon and goes back to the default. */
export async function resetDaemon(): Promise<DaemonTarget> {
  localStorage.removeItem(DAEMON_KEY);
  recordsChanged();
  return initDaemon();
}

/** Calls `listener` whenever the daemon target changes. Returns an unsubscribe. */
export function onDaemonChange(listener: (target: DaemonTarget) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface ApiOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Serialised as JSON. A `Blob` (a `File`) is sent as its bytes. */
  body?: unknown;
  /** Appended as a query string; undefined and null values are skipped. */
  query?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
}

/**
 * What a request that got no answer throws, in words for a person: the
 * browser's own are "Load failed" or "Failed to fetch". Still a `TypeError`,
 * as from `fetch`; anything else, such as an abort, is passed on as it is.
 */
export function unanswered(cause: unknown): never {
  throw cause instanceof TypeError ? new TypeError("Can't reach the daemon", { cause }) : cause;
}

/** `fetch` for the daemon: see `unanswered`. */
export function request(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, init).catch(unanswered);
}

function queryString(query: ApiOptions["query"]): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * Calls the daemon. `path` starts with `/`, e.g. `api("/api/worktrees")`.
 * Returns the parsed JSON body, or undefined for an empty response. Throws a
 * `DaemonError` for an answer that is not 2xx, a `TypeError` for no answer.
 */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  if ((options.method ?? "GET") !== "GET") return send(path, options);
  return read(options.signal, (signal) => send(path, { ...options, signal }));
}

async function send<T>(path: string, options: ApiOptions): Promise<T> {
  if (!resolved) await daemonReady();
  const headers: Record<string, string> = {};
  if (target.token) headers.Authorization = `Bearer ${target.token}`;
  const raw = options.body instanceof Blob ? options.body : undefined;
  if (raw) headers["Content-Type"] = "application/octet-stream";
  else if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const response = await request(`${target.url}${path}${queryString(options.query)}`, {
    method: options.method ?? "GET",
    headers,
    body: raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    signal: options.signal,
  });

  const text = await response.text().catch(unanswered);
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }

  if (!response.ok) {
    const error = data as { code?: string; message?: string } | undefined;
    throw new DaemonError(
      response.status,
      error?.code ?? "internal",
      error?.message ?? (text || response.statusText),
    );
  }
  return data as T;
}

/** The reads that wait for an answer, and since when. */
const reads = new Map<AbortController, number>();

/**
 * Gives up on reads that got no answer in the time a health check may take.
 * For a daemon that does not answer that check either: a browser keeps six
 * connections to one address at most, and requests that hang (they have no
 * limit of their own) would hold them all, long after the daemon is back. Only
 * reads: what a hung change did is not known. Returns whether there were any.
 */
export function dropReads(): boolean {
  let any = false;
  for (const [read, since] of reads) {
    if (Date.now() - since < PING_TIMEOUT_MS) continue;
    any = true;
    read.abort();
  }
  return any;
}

/** Runs a GET so that `dropReads` can end it, with an error like any lost connection's. */
async function read<T>(
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const mine = new AbortController();
  const abort = () => mine.abort(signal?.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort);
  reads.set(mine, Date.now());
  try {
    return await run(mine.signal);
  } catch (error) {
    throw mine.signal.aborted && !signal?.aborted
      ? new TypeError("Can't reach the daemon", { cause: error })
      : error;
  } finally {
    reads.delete(mine);
    signal?.removeEventListener("abort", abort);
  }
}

/** WebSocket URL for a daemon path, with the token as a query parameter. */
export function wsUrl(path: string, query: ApiOptions["query"] = {}): string {
  const base = target.url.replace(/^http/, "ws");
  return `${base}${path}${queryString({ ...query, token: target.token })}`;
}

/**
 * True if the daemon answers its health check. Never hangs: no answer within
 * `timeoutMs` (an unreachable address can stall a connection for minutes)
 * counts as offline. `signal` abandons the check early, also as false.
 */
export async function pingDaemon(
  signal?: AbortSignal,
  timeoutMs = PING_TIMEOUT_MS,
): Promise<boolean> {
  if (!resolved) await daemonReady();
  if (signal?.aborted) return false;
  const { url } = target;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort);
  // Raced against the fetch as well, in case a fetch ignores its signal.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(false);
    }, timeoutMs);
    controller.signal.addEventListener("abort", () => resolve(false));
  });
  try {
    const answered = fetch(`${url}/health`, { signal: controller.signal }).then(
      (response) => response.ok,
      () => false,
    );
    return await Promise.race([answered, gaveUp]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
