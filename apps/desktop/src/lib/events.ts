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
/** Whether this stream's daemon sends heartbeats, and the checks since it was last heard. */
let beats = false;
let silent = 0;
let watchdog: ReturnType<typeof setInterval> | null = null;
const lostListeners = new Set<() => void>();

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
    if (socket !== current || !beats || ++silent < SILENT_CHECKS) return;
    disconnect();
    connect();
    for (const lost of [...lostListeners]) lost();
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

function connect() {
  if (socket || handlers.size === 0 || typeof WebSocket === "undefined") return;
  if (!isDaemonReady()) {
    // Never dial the placeholder address: wait until the daemon is picked.
    void daemonReady().then(connect);
    return;
  }
  const current = new WebSocket(wsUrl("/api/events"));
  socket = current;
  watch(current);
  current.onopen = () => {
    if (socket !== current) return;
    // Client-side event: whatever was published while we were away is gone,
    // so subscribers that mirror daemon state refetch on this.
    deliver({ topic: "connection", kind: "open", payload: {}, ts_ms: Date.now() });
  };
  current.onmessage = (message) => {
    // A socket we already replaced belongs to the previous daemon.
    if (socket !== current) return;
    silent = 0;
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
    if (handlers.size > 0 && !retry) {
      retry = setTimeout(() => {
        retry = null;
        connect();
      }, 1500);
    }
  };
  current.onerror = () => current.close();
}

function disconnect() {
  if (retry) clearTimeout(retry);
  retry = null;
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
