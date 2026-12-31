/**
 * The desktop app's side of the Browser panel: each tab is a native child
 * webview driven through `browser_cmd` (see `apps/desktop/src-tauri/src/features/browser.rs`).
 * Nothing here may be called outside Tauri; check `isTauri()` first.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

/** Logical (CSS) pixels relative to the window, as `getBoundingClientRect()` gives. */
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserAction =
  | "open"
  | "navigate"
  | "back"
  | "forward"
  | "reload"
  | "set_bounds"
  | "show"
  | "hide"
  | "close"
  | "close_all"
  | "state"
  | "normalize";

/** `browser:page`: a page started or finished loading in a tab. */
export interface PageEvent {
  id: string;
  url: string;
  loading: boolean;
}

/** `browser:title`: a tab's document title changed. */
export interface TitleEvent {
  id: string;
  title: string;
}

/** `browser:new-tab`: a page in tab `id` asked to open `url` in a new window. */
export interface NewTabEvent {
  id: string;
  url: string;
}

export function browserCmd<T = unknown>(
  action: BrowserAction,
  args: Record<string, unknown> = {},
): Promise<T> {
  return invoke<T>("browser_cmd", { action, args });
}

/** Label of the window this panel is in; webviews are created inside it. */
export function currentWindowLabel(): string {
  return getCurrentWindow().label;
}

export interface BrowserListeners {
  onPage: (event: PageEvent) => void;
  onTitle: (event: TitleEvent) => void;
  onNewTab: (event: NewTabEvent) => void;
}

/** Subscribes to the native webviews' events. Returns an unsubscribe. */
export function listenBrowser(listeners: BrowserListeners): () => void {
  const pending = [
    listen<PageEvent>("browser:page", (event) => listeners.onPage(event.payload)),
    listen<TitleEvent>("browser:title", (event) => listeners.onTitle(event.payload)),
    listen<NewTabEvent>("browser:new-tab", (event) => listeners.onNewTab(event.payload)),
  ];
  // Works whether or not the subscription has finished being set up.
  return () => {
    for (const promise of pending) promise.then((unlisten) => unlisten()).catch(() => {});
  };
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^browser: /, "");
}

// ---------- shared by every browser view in this window ----------

/** What one view wants to hear about its own webview. */
export interface ViewListeners {
  onPage: (event: PageEvent) => void;
  onTitle: (event: TitleEvent) => void;
  onNewTab: (event: NewTabEvent) => void;
}

let queue: Promise<unknown> = Promise.resolve();
const views = new Map<string, ViewListeners>();
let stopListening: (() => void) | null = null;

/**
 * Runs a native command after every one asked for before it, whichever view
 * asked: the webviews of one window are driven in the order the UI decided.
 */
export function runBrowser<T = unknown>(
  action: BrowserAction,
  args: Record<string, unknown> = {},
): Promise<T> {
  const result = queue.then(() => browserCmd<T>(action, args));
  queue = result.catch(() => {});
  return result;
}

/**
 * Starts delivering webview `id`'s events to `listeners`. Returns a function
 * that stops it. Call it before the view's first `runBrowser`: native webviews
 * outlive a reload of the UI, so the first view to attach closes whatever an
 * earlier page load left floating over the window.
 */
export function attachView(id: string, listeners: ViewListeners): () => void {
  if (views.size === 0) {
    runBrowser("close_all", { window: currentWindowLabel() }).catch(() => {});
    stopListening = listenBrowser({
      onPage: (event) => views.get(event.id)?.onPage(event),
      onTitle: (event) => views.get(event.id)?.onTitle(event),
      onNewTab: (event) => views.get(event.id)?.onNewTab(event),
    });
  }
  views.set(id, listeners);
  return () => {
    if (views.get(id) === listeners) views.delete(id);
    if (views.size === 0) {
      stopListening?.();
      stopListening = null;
    }
  };
}
