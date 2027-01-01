/**
 * What the browser does for a workspace window whether or not a browser tab
 * is open: the commands that open and switch between browser tabs, and
 * answering `workspace:open-url`.
 */
import { useEffect } from "react";
import { type Command, useCommands } from "../../app/commands";
import { toast } from "../../app/overlays";
import { useIsFront, useShell } from "../../app/store";
import { focusedTab, type Pane, type Tab, tabTitle } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import { useOffered } from "../offered";
import { browserTabLabel, browserTabUrl, navigateTab } from "./pages";
import { normalizeUrl } from "./url";

function browserTabs(panes: Pane[]): { pane: Pane; tab: Tab }[] {
  return panes.flatMap((pane) =>
    pane.tabs.filter((tab) => tab.kind === "browser").map((tab) => ({ pane, tab })),
  );
}

/** A new browser tab, in front, past the welcome screen. Empty without a `url`. */
function newTab(url?: string): void {
  useShell.getState().dismissWelcome();
  useWorkspace.getState().openTab("browser", { ref: url, fresh: true });
}

/**
 * Shows `url` in a browser tab: the one already on that page, else an empty
 * one (the shell may just have opened it for this request), else a new one.
 */
export function openUrl(url: string): void {
  const workspace = useWorkspace.getState();
  const open = browserTabs(workspace.panes);
  const there = open.find(({ tab }) => tab.ref === url);
  const empty =
    open.find(({ tab }) => tab.id === focusedTab(workspace)?.id && !browserTabUrl(tab)) ??
    open.find(({ tab }) => !browserTabUrl(tab));
  useShell.getState().dismissWelcome();
  if (there) {
    workspace.activateTab(there.pane.id, there.tab.id);
  } else if (empty) {
    workspace.activateTab(empty.pane.id, empty.tab.id);
    // A view that is not mounted yet starts on its tab's address.
    if (!navigateTab(empty.tab.id, url)) workspace.updateTab(empty.tab.id, { ref: url });
  } else {
    newTab(url);
  }
}

export function BrowserBackground() {
  const panes = useWorkspace((state) => state.panes);
  const current = useWorkspace((state) => focusedTab(state));
  // The tab shortcuts are shared with the terminal and the editor: whichever
  // is in front answers them. The welcome screen covers all three.
  const front = useIsFront("browser");
  const open = browserTabs(panes);
  const offered = useOffered("browser");

  useEffect(() => {
    const onOpen = (event: Event) => {
      const url = (event as CustomEvent<{ url?: unknown }>).detail?.url;
      if (typeof url !== "string") return;
      const checked = normalizeUrl(url);
      if (checked.ok) openUrl(checked.url);
      else toast(checked.error);
    };
    window.addEventListener("workspace:open-url", onOpen);
    return () => window.removeEventListener("workspace:open-url", onOpen);
  }, []);

  const cycle = (delta: -1 | 1) => {
    const index = open.findIndex(({ tab }) => tab.id === current?.id);
    const next = open[(index + delta + open.length) % open.length];
    if (next) useWorkspace.getState().activateTab(next.pane.id, next.tab.id);
  };
  const cycling = front && current?.kind === "browser" && open.length > 1;

  const commands: Command[] = [
    {
      id: "browser.newTab",
      title: "New browser tab",
      group: "Browser",
      keywords: ["open", "page"],
      enabled: offered,
      run: () => newTab(),
    },
    {
      id: "browser.nextTab",
      title: "Next browser tab",
      group: "Browser",
      // With Shift held the key arrives as "}", not "]".
      shortcut: "Mod+Shift+]",
      keywords: ["switch"],
      enabled: cycling,
      run: () => cycle(1),
    },
    {
      id: "browser.previousTab",
      title: "Previous browser tab",
      group: "Browser",
      shortcut: "Mod+Shift+[",
      keywords: ["switch"],
      enabled: cycling,
      run: () => cycle(-1),
    },
    ...open
      // An empty tab has nothing to tell it apart by.
      .filter(({ tab }) => browserTabUrl(tab) !== "")
      .map(
        ({ pane, tab }): Command => ({
          id: `browser.show.${tab.id}`,
          title: `Switch to browser tab: ${tabTitle(tab) ?? browserTabLabel(tab)}`,
          group: "Browser",
          keywords: [browserTabUrl(tab)],
          run: () => {
            useShell.getState().dismissWelcome();
            useWorkspace.getState().activateTab(pane.id, tab.id);
          },
        }),
      ),
  ];
  useCommands(commands);
  return null;
}
