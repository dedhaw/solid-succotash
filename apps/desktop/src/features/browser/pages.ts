/**
 * What the rest of the app can know about the open browser tabs.
 *
 * A browser tab is a pane tab of kind `browser` in the workspace store, and
 * its `ref` is the address of the page it shows (absent: an empty tab). That
 * is all the Browsers list in the sidebar needs for a row:
 *
 *   const title = useBrowserPages((state) => state.titles[tab.id]);
 *   <Row label={browserTabLabel(tab)} sub={title} />
 *
 * Document titles are only known while the page is loaded, so they live here
 * and not in the saved layout.
 */
import { create } from "zustand";
import { shortLabel, storedUrl } from "./url";

interface PagesState {
  /** Document title by pane tab id, for tabs whose page has reported one. */
  titles: Record<string, string>;
}

export const useBrowserPages = create<PagesState>(() => ({ titles: {} }));

/** Records a tab's document title. An empty title forgets it. */
export function reportTitle(tabId: string, title: string): void {
  const { titles } = useBrowserPages.getState();
  if ((titles[tabId] ?? "") === title) return;
  const next = { ...titles };
  if (title) next[tabId] = title;
  else delete next[tabId];
  useBrowserPages.setState({ titles: next });
}

/** The address a browser tab shows, or "" for an empty tab. */
export function browserTabUrl(tab: { ref?: string }): string {
  return storedUrl(tab.ref);
}

/** The name of a browser tab: its page's host, as in `localhost:3000`. */
export function browserTabLabel(tab: { ref?: string }): string {
  const url = browserTabUrl(tab);
  if (!url) return "New tab";
  try {
    return new URL(url).host;
  } catch {
    return shortLabel(url);
  }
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
