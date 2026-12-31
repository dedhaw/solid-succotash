/**
 * Messages between this app's windows.
 *
 * The main window, pop-outs and widgets are separate webviews, each with its
 * own JS state. They all load the same origin, so they share a
 * `BroadcastChannel` and localStorage; that is true of Tauri webviews and of
 * browser windows opened by `window.open` alike.
 */
export interface WindowChannel {
  /** Sends to every other window of the app. Never delivered to the sender. */
  post(message: unknown): void;
  /** Calls `listener` with each message from another window. Returns an unsubscribe. */
  subscribe(listener: (message: unknown) => void): () => void;
}

const NAME = "workspace.windows";

function broadcastChannel(): WindowChannel {
  const channel = new BroadcastChannel(NAME);
  return {
    post(message) {
      try {
        channel.postMessage(message);
      } catch {
        // Not cloneable, or the channel is closed: the other windows miss one update.
      }
    },
    subscribe(listener) {
      const onMessage = (event: MessageEvent) => listener(event.data);
      channel.addEventListener("message", onMessage);
      return () => channel.removeEventListener("message", onMessage);
    },
  };
}

/**
 * For webviews with no `BroadcastChannel`: writing a localStorage key raises a
 * `storage` event in every other window of the origin, and only there.
 */
function storageChannel(): WindowChannel {
  let sent = 0;
  return {
    post(message) {
      try {
        // The counter and time make each write a change, so the event fires.
        sent += 1;
        localStorage.setItem(NAME, JSON.stringify({ sent, at: Date.now(), message }));
      } catch {
        // Storage is unavailable or full.
      }
    },
    subscribe(listener) {
      const onStorage = (event: StorageEvent) => {
        if (event.key !== NAME || !event.newValue) return;
        try {
          listener((JSON.parse(event.newValue) as { message: unknown }).message);
        } catch {
          // Not ours.
        }
      };
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    },
  };
}

export function openWindowChannel(): WindowChannel {
  if (typeof BroadcastChannel === "function") return broadcastChannel();
  if (typeof window !== "undefined") return storageChannel();
  return { post() {}, subscribe: () => () => {} };
}

/** The channel every window of the app listens on. */
export const windowChannel = openWindowChannel();
