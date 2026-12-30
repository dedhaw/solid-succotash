/**
 * The daemon's event stream. One shared WebSocket, reconnecting, fanned out to
 * every subscriber. Event contracts are listed in docs/architecture.md.
 */
import { onDaemonChange, wsUrl } from "./daemon";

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

function connect() {
  if (socket || handlers.size === 0 || typeof WebSocket === "undefined") return;
  const current = new WebSocket(wsUrl("/api/events"));
  socket = current;
  current.onmessage = (message) => {
    let event: DaemonEvent;
    try {
      event = JSON.parse(String(message.data)) as DaemonEvent;
    } catch {
      return;
    }
    for (const handler of handlers) handler(event);
  };
  current.onclose = () => {
    if (socket === current) socket = null;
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
  const current = socket;
  socket = null;
  current?.close();
}

/**
 * Subscribes to daemon events, optionally only one topic.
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
