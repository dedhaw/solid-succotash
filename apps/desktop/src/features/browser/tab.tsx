/**
 * The "browser" tab kind: one pane tab is one page. The tab's `ref` is the
 * page's address (absent: an empty tab), its `title` the page's host, as in
 * `localhost:3000`, and its `sub` the document title. The view keeps them in
 * step as the page navigates, so the tab comes back on its page after a
 * restart and the sidebar can list it. See docs/ui-shell.md.
 */
import { Globe } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { findTab } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import type { TabKindDef, TabLabelProps, TabViewProps } from "../tabs";
import { BrowserView, type BrowserViewHandle } from "./BrowserView";
import { browserTabLabel, browserTabUrl, pageName, registerNavigator } from "./pages";

// Webview names are app-wide, and two windows can hold a tab with the same id.
const WINDOW = Math.random().toString(36).slice(2, 8);

/** The pane a tab is in right now: tabs move between panes without remounting. */
function paneOf(tabId: string): string | undefined {
  return findTab(useWorkspace.getState(), (tab) => tab.id === tabId)?.pane.id;
}

function BrowserTabView({ tab, visible, focused }: TabViewProps) {
  const tabId = tab.id;
  const [initialUrl] = useState(() => browserTabUrl(tab));
  const view = useRef<BrowserViewHandle>(null);

  useEffect(() => registerNavigator(tabId, (url) => view.current?.open(url)), [tabId]);
  // A tab opened on a page (`openTab("browser", { ref })`) has no name yet,
  // and one whose saved address is no longer allowed starts empty.
  useEffect(() => {
    useWorkspace.getState().updateTab(tabId, {
      ref: initialUrl || undefined,
      title: pageName(initialUrl) || undefined,
      ...(initialUrl ? {} : { sub: undefined }),
    });
  }, [tabId, initialUrl]);

  return (
    <BrowserView
      ref={view}
      id={`${tabId}-${WINDOW}`}
      initialUrl={initialUrl}
      visible={visible}
      focused={focused}
      // Another page: its title is not known until it says.
      onUrl={(url) =>
        useWorkspace.getState().updateTab(tabId, {
          ref: url || undefined,
          title: pageName(url) || undefined,
          sub: undefined,
        })
      }
      onTitle={(title) => useWorkspace.getState().updateTab(tabId, { sub: title || undefined })}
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
        <Globe size={13} aria-hidden="true" />
      </span>
      <span className="st-tab-title" title={browserTabUrl(tab) || undefined}>
        {browserTabLabel(tab)}
      </span>
    </>
  );
}

const tab: TabKindDef = {
  kind: "browser",
  feature: "browser",
  label: "Browser",
  Icon: Globe,
  View: BrowserTabView,
  Label: BrowserTabLabel,
};

export default tab;
