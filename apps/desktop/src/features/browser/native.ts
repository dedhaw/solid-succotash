/**
 * The desktop app's side of the Browser panel: each tab is a native child
 * webview driven through `browser_cmd` (see `src-tauri/src/features/browser.rs`).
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
