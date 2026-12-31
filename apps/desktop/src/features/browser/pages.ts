/**
 * A browser tab is a pane tab of kind `browser` in the workspace store. Its
 * `ref` is the address of the page it shows (absent: an empty tab), its
 * `title` the page's host and its `sub` the page's document title; the view
 * keeps all three in step with the page (tab.tsx). These helpers read a tab.
 */
import { shortLabel, storedUrl } from "./url";

/** The address a browser tab shows, or "" for an empty tab. */
export function browserTabUrl(tab: { ref?: string }): string {
  return storedUrl(tab.ref);
}

/** The name of the page at `url`: its host, as in `localhost:3000`. "" for no page. */
export function pageName(url: string): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return shortLabel(url);
  }
}

/** The name of a browser tab: its page's host, or "New tab" while it is empty. */
export function browserTabLabel(tab: { ref?: string }): string {
  return pageName(browserTabUrl(tab)) || "New tab";
}

// A mounted view can be told to go somewhere (see `openUrl` in Background.tsx).
const navigators = new Map<string, (url: string) => void>();

export function registerNavigator(tabId: string, navigate: (url: string) => void): () => void {
  navigators.set(tabId, navigate);
  return () => {
    if (navigators.get(tabId) === navigate) navigators.delete(tabId);
  };
}

/** Sends an open tab to `url`. False when its view is not mounted (yet). */
export function navigateTab(tabId: string, url: string): boolean {
  const navigate = navigators.get(tabId);
  if (!navigate) return false;
  navigate(url);
  return true;
}
