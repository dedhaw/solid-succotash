/**
 * The daemon's event stream. One shared WebSocket, reconnecting, fanned out to
 * every subscriber. Event contracts are listed in docs/architecture.md.
 */
import { daemonReady, isDaemonReady, onDaemonChange, wsUrl } from "./daemon";

export interface DaemonEvent<P = unknown> {
  topic: string;
  kind: string;
  payload: P;
  ts_ms: number;
}

type Handler = (event: DaemonEvent) => void;

const handlers = new Set<Handler>();
let socket: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let watchingTarget = false;

/** How often the stream is checked for silence: as often as the daemon sends a heartbeat. */
const CHECK_MS = 5000;
/** This many checks in a row without a word from the daemon, and the connection is dead. */
const SILENT_CHECKS = 3;
/** How long a WebSocket to the daemon may take to open before it is dialled again. */
export const DIAL_LIMIT_MS = 5000;
/** Whether this stream's daemon sends heartbeats, and the checks since it was last heard. */
let beats = false;
let silent = 0;
let watchdog: ReturnType<typeof setInterval> | null = null;
const lostListeners = new Set<() => void>();
const closedListeners = new Set<() => void>();
const backListeners = new Set<() => void>();
/** When the open stream was last heard, by the clock. */
let heard = 0;
/** When the socket was dialled, while it has not opened. */
let dialled = 0;
/** The stream closed, and nobody has said since that the daemon answers (`dialAgain`). */
let away = false;

function deliver(event: DaemonEvent) {
  for (const handler of handlers) handler(event);
}

/**
 * Gives up on a stream that went silent. A connection that died without being
 * closed (the machine slept, the network changed, a tunnel dropped) looks open
 * for many minutes. Checks are counted rather than time, so waking up is not
 * taken for silence. An older daemon sends no heartbeat: its silence says
 * nothing.
 */
function watch(current: WebSocket) {
  beats = false;
  silent = 0;
  if (watchdog) clearInterval(watchdog);
  watchdog = setInterval(() => {
    // A dial has no limit of its own: one that got no answer hangs for minutes.
    if (socket === current && dialled && Date.now() - dialled >= DIAL_LIMIT_MS) {
      current.close();
      return;
    }
    if (socket !== current || !beats || ++silent < SILENT_CHECKS) return;
    disconnect();
    away = closedListeners.size > 0;
    connect();
    for (const lost of [...lostListeners]) lost();
    for (const closed of [...closedListeners]) closed();
  }, CHECK_MS);
}

/**
 * Calls back when the event stream was found dead and is dialled again: any
 * other connection to the daemon opened before then is as dead. Returns an
 * unsubscribe function.
 */
export function onConnectionLost(listener: () => void): () => void {
  lostListeners.add(listener);
  return () => lostListeners.delete(listener);
}

/**
 * Calls back when the event stream closes. With a listener the stream is not
 * dialled again by itself: the listener finds out whether the daemon answers
 * and then calls `dialAgain`. Returns an unsubscribe function.
 */
export function onStreamClosed(listener: () => void): () => void {
  closedListeners.add(listener);
  return () => closedListeners.delete(listener);
}

/** Calls back when the daemon answers again (`dialAgain`). Returns an unsubscribe function. */
export function onConnectionBack(listener: () => void): () => void {
  backListeners.add(listener);
  return () => backListeners.delete(listener);
}

/**
 * The daemon answers: dials the event stream unless it has a connection, and
 * lets every other WebSocket that waits go. With `anew` an open stream is
 * dialled again too, so that everybody reads again what they missed.
 */
export function dialAgain(anew = false) {
  if (anew && socket && !dialled) {
    disconnect();
    // Where reads hung, the other connections may be dead as well, and the new
    // stream will not go silent to say so.
    for (const lost of [...lostListeners]) lost();
  }
  away = false;
  connect();
  for (const back of [...backListeners]) back();
}

/** True while the event stream is wanted and not open: other WebSockets wait for `onConnectionBack`. */
export function isStreamDown(): boolean {
  return closedListeners.size > 0 && handlers.size > 0 && (!socket || dialled > 0);
}

/**
 * True when nothing was heard on the open stream for longer than a daemon is
 * ever silent. By the clock, so also right after a phone froze the page: then
 * the stream may be dead, and `watch` would take its time to find out.
 */
export function isStreamQuiet(): boolean {
  return socket !== null && dialled === 0 && Date.now() - heard > (SILENT_CHECKS - 1) * CHECK_MS;
}

function connect() {
  if (socket || away || handlers.size === 0 || typeof WebSocket === "undefined") return;
  if (!isDaemonReady()) {
    // Never dial the placeholder address: wait until the daemon is picked.
    void daemonReady().then(connect);
    return;
  }
  const current = new WebSocket(wsUrl("/api/events"));
  socket = current;
  dialled = Date.now();
  watch(current);
  current.onopen = () => {
    if (socket !== current) return;
    dialled = 0;
    heard = Date.now();
    // Client-side event: whatever was published while we were away is gone,
    // so subscribers that mirror daemon state refetch on this.
    deliver({ topic: "connection", kind: "open", payload: {}, ts_ms: Date.now() });
  };
  current.onmessage = (message) => {
    // A socket we already replaced belongs to the previous daemon.
    if (socket !== current) return;
    silent = 0;
    heard = Date.now();
    let event: DaemonEvent;
    try {
      event = JSON.parse(String(message.data)) as DaemonEvent;
    } catch {
      return;
    }
    if (event.topic === "heartbeat") {
      beats = true;
      return;
    }
    deliver(event);
  };
  current.onclose = () => {
    if (socket !== current) return;
    socket = null;
    // Whether the daemon is there is asked with a request, which can be given up
    // on. A dial cannot: WebKit makes one at a time, and a dial that hangs keeps
    // the next waiting for ten seconds, closed or not.
    away = closedListeners.size > 0;
    if (!away && handlers.size > 0 && !retry) {
      retry = setTimeout(() => {
        retry = null;
        connect();
      }, 1500);
    }
    for (const closed of [...closedListeners]) closed();
  };
  current.onerror = () => current.close();
}

function disconnect() {
  if (retry) clearTimeout(retry);
  retry = null;
  away = false;
  if (watchdog) clearInterval(watchdog);
  watchdog = null;
  const current = socket;
  socket = null;
  current?.close();
}

/**
 * Subscribes to daemon events, optionally only one topic. Every time the
 * stream opens (first connect and each reconnect) subscribers also get a
 * client-side `{ topic: "connection", kind: "open" }` event.
 * Returns an unsubscribe function.
 */
export function subscribe(handler: Handler, topic?: string): () => void {
  const wrapped: Handler = topic ? (event) => event.topic === topic && handler(event) : handler;
  handlers.add(wrapped);
  if (!watchingTarget) {
    watchingTarget = true;
    // A different daemon means a different stream.
    onDaemonChange(() => {
      disconnect();
      connect();
    });
  }
  connect();
  return () => {
    handlers.delete(wrapped);
    if (handlers.size === 0) disconnect();
  };
}
