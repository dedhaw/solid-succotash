/**
 * The "browser" tab kind: one pane tab is one page. The tab's `ref` is the
 * page's address (absent: an empty tab), its `title` the document title and
 * its `sub` the page's host, as in `localhost:3000` (the host alone is the
 * `title` until the page has said its own). The view keeps them in
 * step as the page navigates, so the tab comes back on its page after a
 * restart and the sidebar can list it. See docs/ui-shell.md.
 */
import { useEffect, useRef, useState } from "react";
import { GlobeIcon } from "../../app/icons/ws";
import { tabTitle } from "../../app/workspace/model";
import { findTabAnywhere, useWorkspace } from "../../app/workspace/store";
import type { TabKindDef, TabLabelProps, TabViewProps } from "../tabs";
import { BrowserView, type BrowserViewHandle } from "./BrowserView";
import { browserTabLabel, browserTabUrl, pageName, registerNavigator } from "./pages";

// Webview names are app-wide, and two windows can hold a tab with the same id.
const WINDOW = Math.random().toString(36).slice(2, 8);

/**
 * The pane a tab is in right now: tabs move between panes without remounting.
 * In any stage: a page can close itself while its workspace is not the selected one.
 */
function paneOf(tabId: string): string | undefined {
  return findTabAnywhere(useWorkspace.getState(), (tab) => tab.id === tabId)?.pane.id;
}

/**
 * What a tab is called for a page: its document title, with the host as the
 * quieter second line; the host alone until the page has said its title.
 */
function naming(url: string, documentTitle: string): { title?: string; sub?: string } {
  const host = pageName(url) || undefined;
  const title = documentTitle.trim();
  return title && title !== host ? { title, sub: host } : { title: host, sub: undefined };
}

function BrowserTabView({ tab, visible, focused }: TabViewProps) {
  const tabId = tab.id;
  const [initialUrl] = useState(() => browserTabUrl(tab));
  // The name the tab was saved with: the page's last known title stays until the page says otherwise.
  const [saved] = useState(() => ({ title: tab.title, sub: tab.sub }));
  const view = useRef<BrowserViewHandle>(null);
  /** The address the page is on, for naming the tab when its title arrives. */
  const address = useRef(initialUrl);

  useEffect(() => registerNavigator(tabId, (url) => view.current?.open(url)), [tabId]);
  // A tab opened on a page (`openTab("browser", { ref })`) has no name yet,
  // and one whose saved address is no longer allowed starts empty.
  useEffect(() => {
    const host = pageName(initialUrl);
    // Saved as title + host; or, by a version before the title led, as host + title.
    const known =
      initialUrl && saved.sub === host
        ? (saved.title ?? "")
        : initialUrl && saved.title === host
          ? (saved.sub ?? "")
          : "";
    useWorkspace.getState().updateTab(tabId, {
      ref: initialUrl || undefined,
      ...naming(initialUrl, known),
    });
  }, [tabId, initialUrl, saved]);

  return (
    <BrowserView
      ref={view}
      id={`${tabId}-${WINDOW}`}
      initialUrl={initialUrl}
      visible={visible}
      focused={focused}
      // Another page: its title is not known until it says.
      onUrl={(url) => {
        address.current = url;
        useWorkspace.getState().updateTab(tabId, { ref: url || undefined, ...naming(url, "") });
      }}
      onTitle={(title) => useWorkspace.getState().updateTab(tabId, naming(address.current, title))}
      onOpen={(url) =>
        useWorkspace.getState().openTab("browser", { ref: url, paneId: paneOf(tabId), fresh: true })
      }
      onClose={() => {
        const paneId = paneOf(tabId);
        if (paneId) useWorkspace.getState().closeTab(paneId, tabId);
      }}
    />
  );
}

function BrowserTabLabel({ tab }: TabLabelProps) {
  return (
    <>
      <span className="st-tab-icon">
        <GlobeIcon size={13} />
      </span>
      <span className="st-tab-title" title={browserTabUrl(tab) || undefined}>
        {tabTitle(tab) ?? browserTabLabel(tab)}
      </span>
    </>
  );
}

const tab: TabKindDef = {
  kind: "browser",
  feature: "browser",
  label: "Browser",
  Icon: GlobeIcon,
  View: BrowserTabView,
  Label: BrowserTabLabel,
};

export default tab;
