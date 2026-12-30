/**
 * Connection to a Workspace daemon.
 *
 * Inside the desktop app the daemon is embedded and we ask Tauri where it is.
 * Anywhere else (a browser tab during `make dev-web`, the mobile app, or the
 * desktop app pointed at another machine) the target is a URL plus token that
 * the user chose, remembered in localStorage.
 */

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

const STORAGE_KEY = "workspace.daemon";
const DEFAULT_URL = "http://127.0.0.1:7433";

let target: DaemonTarget = { url: DEFAULT_URL };
const listeners = new Set<(target: DaemonTarget) => void>();

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function normalise(next: DaemonTarget): DaemonTarget {
  return { ...next, url: next.url.replace(/\/+$/, "") };
}

function stored(): DaemonTarget | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonTarget>;
    return typeof parsed.url === "string"
      ? normalise({ url: parsed.url, token: parsed.token })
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
export async function initDaemon(): Promise<DaemonTarget> {
  const chosen = stored() ?? (await embeddedDaemon());
  target = chosen ?? normalise({ url: import.meta.env.VITE_DAEMON_URL ?? DEFAULT_URL });
  for (const listener of listeners) listener(target);
  return target;
}

export function getDaemon(): DaemonTarget {
  return target;
}

/** Points the app at another daemon and remembers the choice. */
export function setDaemon(next: DaemonTarget): void {
  target = normalise(next);
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ url: target.url, token: target.token }));
  for (const listener of listeners) listener(target);
}

/** Forgets a chosen remote daemon and goes back to the default. */
export async function resetDaemon(): Promise<DaemonTarget> {
  localStorage.removeItem(STORAGE_KEY);
  return initDaemon();
}

/** Calls `listener` whenever the daemon target changes. Returns an unsubscribe. */
export function onDaemonChange(listener: (target: DaemonTarget) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface ApiOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Serialised as JSON. */
  body?: unknown;
  /** Appended as a query string; undefined values are skipped. */
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
}

function queryString(query: ApiOptions["query"]): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * Calls the daemon. `path` starts with `/`, e.g. `api("/api/worktrees")`.
 * Returns the parsed JSON body, or undefined for an empty response.
 */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (target.token) headers.Authorization = `Bearer ${target.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${target.url}${path}${queryString(options.query)}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
  });

  const text = await response.text();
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

/** WebSocket URL for a daemon path, with the token as a query parameter. */
export function wsUrl(path: string, query: ApiOptions["query"] = {}): string {
  const base = target.url.replace(/^http/, "ws");
  return `${base}${path}${queryString({ ...query, token: target.token })}`;
}

/** True if the daemon answers its health check. */
export async function pingDaemon(signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`${target.url}/health`, { signal });
    return response.ok;
  } catch {
    return false;
  }
}
