/**
 * The terminal feature's part of a workspace window that is not a tab: its
 * commands, the `workspace:focus-terminal` event, and ending the shell of a
 * tab that was closed. Mounted once per workspace window (not in pop-outs,
 * where `TerminalPanel` does these for itself).
 */
import { useEffect } from "react";
import { type Command, isMac, useCommands } from "../../app/commands";
import { useIsFront } from "../../app/store";
import { findTab, focusedTab, tabTitle } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import { clearTerminal } from "./api";
import {
  allTerminalTabs,
  focusTerminal,
  folderName,
  newTerminalTab,
  openTerminalTab,
  terminalTabs,
  useTerminalList,
  useTerminals,
  watchClosedTabs,
} from "./terminals";
import type { FocusTerminalDetail } from "./types";

/** Shows the next or the previous terminal tab of the selected workspace, across panes, round and round. */
function cycle(delta: -1 | 1): void {
  const workspace = useWorkspace.getState();
  const tabs = terminalTabs(workspace);
  const index = tabs.findIndex((tab) => tab.id === focusedTab(workspace)?.id);
  const next = tabs[(index + delta + tabs.length) % tabs.length];
  const hit = next && findTab(workspace, (tab) => tab.id === next.id);
  if (hit) workspace.activateTab(hit.pane.id, hit.tab.id);
}

export function TerminalBackground() {
  useTerminalList();
  const list = useTerminals((state) => state.list);
  const panes = useWorkspace((state) => state.panes);
  // The tab shortcuts are shared with the editor and the browser: whichever
  // tab is in front answers them. The welcome screen covers all three.
  const front = useIsFront("terminal");
  const parked = useWorkspace((state) => state.parked);
  const inFront = useWorkspace((state) => {
    const tab = focusedTab(state);
    return tab?.kind === "term" ? tab.ref : undefined;
  });
  // On screen: what the tab shortcuts move through.
  const tabs = terminalTabs({ panes });
  // In any workspace: a terminal's tab keeps its name while it is parked.
  const everywhere = allTerminalTabs({ panes, parked });

  useEffect(() => watchClosedTabs(), []);

  // Other features ask for a terminal to be shown (an agent's, a login's).
  useEffect(() => {
    const onFocus = (event: Event) => {
      const id = (event as CustomEvent<Partial<FocusTerminalDetail> | null>).detail?.id;
      if (typeof id === "string") void focusTerminal(id);
    };
    window.addEventListener("workspace:focus-terminal", onFocus);
    return () => window.removeEventListener("workspace:focus-terminal", onFocus);
  }, []);

  const commands: Command[] = [
    {
      id: "terminal.new",
      title: "New terminal",
      group: "Terminal",
      // Control+Shift+` as in VS Code. Outside a Mac it is what opens one from
      // a terminal, which keeps Control+T; on a Mac Command+T does.
      shortcut: ["Mod+T", isMac() ? "Ctrl+Shift+`" : "Mod+Shift+`"],
      keywords: ["shell", "console", "open", "tab"],
      run: () => newTerminalTab(),
    },
    {
      id: "terminal.close",
      title: "Close terminal",
      group: "Terminal",
      // Control+W deletes a word in a shell, so only Command+W may close one.
      shortcut: isMac() ? "Mod+W" : undefined,
      keywords: ["kill", "end", "tab"],
      enabled: front,
      run: () => {
        const workspace = useWorkspace.getState();
        const tab = focusedTab(workspace);
        const hit = tab?.kind === "term" && findTab(workspace, (item) => item.id === tab.id);
        if (hit) workspace.closeTab(hit.pane.id, hit.tab.id);
      },
    },
    {
      // On a Mac also Command+K, but only while the terminal has the keyboard
      // (Xterm.tsx): anywhere else that key is the palette's.
      id: "terminal.clear",
      title: "Clear terminal",
      group: "Terminal",
      keywords: ["scrollback", "screen", "output", "erase"],
      enabled: front && inFront !== undefined,
      run: () => (inFront ? clearTerminal(inFront) : undefined),
    },
    {
      id: "terminal.next",
      title: "Next terminal",
      group: "Terminal",
      // With Shift held the key arrives as "}", not "]".
      shortcut: "Mod+Shift+]",
      keywords: ["tab", "switch"],
      enabled: front && tabs.length > 1,
      run: () => cycle(1),
    },
    {
      id: "terminal.previous",
      title: "Previous terminal",
      group: "Terminal",
      shortcut: "Mod+Shift+[",
      keywords: ["tab", "switch"],
      enabled: front && tabs.length > 1,
      run: () => cycle(-1),
    },
    // Every terminal the daemon has, with a tab or without: one an agent or
    // another window started is reached from here.
    ...(list ?? []).map((terminal): Command => {
      const tab = everywhere.find((candidate) => candidate.ref === terminal.id);
      const name = (tab && tabTitle(tab)) ?? terminal.title;
      return {
        id: `terminal.show.${terminal.id}`,
        // Titles repeat ("zsh"); the folder tells them apart.
        title: `Open terminal: ${name} (${folderName(terminal.live_cwd ?? terminal.cwd)})`,
        group: "Terminal",
        keywords: ["switch", "show", terminal.title, terminal.cwd],
        run: () => openTerminalTab(terminal.id),
      };
    }),
  ];
  useCommands(commands);
  return null;
}
