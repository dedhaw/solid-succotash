/**
 * What the workspace window knows about the daemon's terminals, and what it
 * does with terminal tabs. One terminal tab shows one daemon terminal: the
 * tab's `ref` is the terminal's id (see docs/ui-shell.md).
 *
 * The pop-out panel (`TerminalPanel`) keeps its own list; this file is for the
 * tabs in the panes.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { toast } from "../../app/overlays";
import { useShell } from "../../app/store";
import { findTab, type PaneState, type Tab } from "../../app/workspace/model";
import {
  findTabAnywhere,
  onTabsDropped,
  showTab,
  tabRoot,
  useWorkspace,
  type WorkspaceState,
} from "../../app/workspace/store";
import { DaemonError, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { createTerminal, listTerminals, removeTerminal } from "./api";
import type { TerminalActivity, TerminalInfo } from "./types";

interface TerminalsState {
  /** The daemon's terminals, oldest first. Null until its first answer. */
  list: TerminalInfo[] | null;
  /** Why a tab without a terminal could not be given one, by tab id. */
  failed: Record<string, string>;
}

export const useTerminals = create<TerminalsState>(() => ({ list: null, failed: {} }));

export function describe(error: unknown): string {
  if (error instanceof DaemonError) return error.message;
  return "The daemon did not answer.";
}

export function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "/";
}

let latest = 0;
/** How many answers to "which terminals are there" are on their way. */
let asking = 0;

/** Asks the daemon for its terminals. Resolves with the list, or null when it could not be read. */
export async function refreshTerminals(): Promise<TerminalInfo[] | null> {
  const ticket = ++latest;
  asking += 1;
  try {
    const list = await listTerminals().finally(() => {
      asking -= 1;
    });
    // A slower, older answer must not overwrite a newer one.
    if (ticket !== latest) return useTerminals.getState().list;
    useTerminals.setState({ list });
    return list;
  } catch {
    return null;
  }
}

/** Puts a terminal this window just made in the list, ahead of the daemon's next answer. */
function remember(terminal: TerminalInfo): void {
  // A list that was asked for before the terminal existed may still be on its
  // way; it must not take the terminal away again.
  latest += 1;
  useTerminals.setState((state) => ({
    list: [...(state.list ?? []).filter((item) => item.id !== terminal.id), terminal],
  }));
  void refreshTerminals();
}

function forget(id: string): void {
  latest += 1;
  useTerminals.setState((state) => ({
    list: state.list ? state.list.filter((item) => item.id !== id) : state.list,
  }));
  void refreshTerminals();
}

/**
 * Puts what an `activity` event says into the list. False when it cannot be
 * (no list yet, a terminal the list does not hold, a payload without the
 * fields): the caller then asks for the list.
 */
function applyActivity(payload: unknown): boolean {
  const activity = payload as Partial<TerminalActivity> | null;
  if (!activity || typeof activity.id !== "string") return false;
  if (!("command" in activity) || !("live_cwd" in activity)) return false;
  const list = useTerminals.getState().list;
  const at = list?.findIndex((terminal) => terminal.id === activity.id) ?? -1;
  const before = list?.[at];
  if (!list || !before) return false;
  const { command: _command, live_cwd: _cwd, ...rest } = before;
  const next: TerminalInfo = { ...rest };
  if (typeof activity.command === "string") next.command = activity.command;
  if (typeof activity.live_cwd === "string") next.live_cwd = activity.live_cwd;
  // A list on its way may be older than this: let the caller ask again.
  if (asking > 0) return false;
  useTerminals.setState({ list: list.map((terminal, index) => (index === at ? next : terminal)) });
  return true;
}

let watchers = 0;
let stopWatching: (() => void) | null = null;

/** Keeps the list fresh while something on screen needs it. */
export function useTerminalList(): void {
  const online = useShell((state) => state.daemonStatus === "online");
  useEffect(() => {
    watchers += 1;
    if (watchers === 1) {
      const stopEvents = subscribe((event) => {
        // What runs in a terminal changes often, and the event says it all:
        // no need to ask for the whole list again.
        if (event.kind === "activity" && applyActivity(event.payload)) return;
        void refreshTerminals();
      }, "terminal");
      const stopTarget = onDaemonChange(() => {
        latest += 1;
        useTerminals.setState({ list: null });
        void refreshTerminals();
      });
      stopWatching = () => {
        stopEvents();
        stopTarget();
      };
      void refreshTerminals();
    }
    return () => {
      watchers -= 1;
      if (watchers === 0) {
        stopWatching?.();
        stopWatching = null;
      }
    };
  }, []);
  useEffect(() => {
    if (online) void refreshTerminals();
  }, [online]);
}

// ---------- tabs ----------

/** The terminal tabs on screen: those of the selected workspace. */
export function terminalTabs(state: Pick<PaneState, "panes">): Tab[] {
  return state.panes.flatMap((pane) => pane.tabs.filter((tab) => tab.kind === "term"));
}

/** Every open terminal tab, in whichever workspace of the open repository. */
export function allTerminalTabs(state: Pick<WorkspaceState, "panes" | "parked">): Tab[] {
  const panes = [...state.panes, ...Object.values(state.parked).flatMap((stage) => stage.panes)];
  return terminalTabs({ panes });
}

/**
 * What a terminal's tab calls itself, as cmux does: the command in front
 * while one runs ("npm run dev") with the folder beside it, else the folder
 * the shell is in with the shell's name beside it. A terminal something else
 * started (an agent, a login) keeps the name the daemon gave it. Null from a
 * daemon that does not say what runs: the tab is then numbered, as before.
 */
export function autoName(terminal: TerminalInfo): { title: string; sub: string } | null {
  if (terminal.live_cwd === undefined && terminal.command === undefined) return null;
  const folder = folderName(terminal.live_cwd ?? terminal.cwd);
  if (terminal.shell === false) return { title: terminal.title, sub: folder };
  const command = terminal.command?.trim();
  return command ? { title: command, sub: folder } : { title: folder, sub: terminal.title };
}

/** "Terminal 1", "Terminal 2", …: one more than the highest number on an open tab. */
function nextTitle(except: string): string {
  let highest = 0;
  for (const tab of allTerminalTabs(useWorkspace.getState())) {
    if (tab.id === except) continue;
    const number = Number(/^Terminal (\d+)$/.exec(tab.title ?? "")?.[1] ?? 0);
    if (number > highest) highest = number;
  }
  return `Terminal ${highest + 1}`;
}

/** Tabs a terminal is being started for right now. */
const starting = new Set<string>();

export function isStarting(tabId: string): boolean {
  return starting.has(tabId);
}

function setFailed(tabId: string, message: string | null): void {
  useTerminals.setState((state) => {
    const failed = { ...state.failed };
    if (message === null) delete failed[tabId];
    else failed[tabId] = message;
    return { failed };
  });
}

/**
 * Starts a shell for a tab and points the tab at it: in `cwd`, else the
 * worktree of the workspace the tab lives in (which need not be the selected
 * one by the time this runs), else (no repository open) the home folder.
 * The terminal the tab showed before, if any, is ended by `watchClosedTabs`.
 */
export async function startTerminal(tabId: string, cwd?: string): Promise<void> {
  if (starting.has(tabId)) return;
  starting.add(tabId);
  setFailed(tabId, null);
  try {
    const before = findTabAnywhere(useWorkspace.getState(), (tab) => tab.id === tabId);
    // The tab's own workspace; the active worktree only for a tab on screen.
    const folder = cwd ?? tabRoot(useWorkspace.getState(), before?.tab ?? { id: tabId });
    if (!folder && before && before.ws !== useWorkspace.getState().workspaceId) {
      // A tab of a workspace that is not selected and no longer listed: there
      // is no folder that is its own, and the selected one's is not.
      setFailed(tabId, "Could not open a terminal: its workspace is gone.");
      return;
    }
    const created = await createTerminal(folder ? { cwd: folder } : {});
    if (typeof created?.id !== "string")
      throw new DaemonError(502, "invalid", "No terminal came back.");
    const workspace = useWorkspace.getState();
    const hit = findTabAnywhere(workspace, (tab) => tab.id === tabId);
    if (!hit) {
      // The tab was closed while the shell was starting.
      removeTerminal(created.id).catch(() => {});
      return;
    }
    remember(created);
    const named = autoName(created);
    workspace.updateTab(tabId, {
      ref: created.id,
      title: named?.title ?? hit.tab.title ?? nextTitle(tabId),
      sub: named?.sub ?? created.title,
    });
  } catch (error) {
    setFailed(tabId, `Could not open a terminal. ${describe(error)}`);
  } finally {
    starting.delete(tabId);
  }
}

/** Opens a new terminal tab in the focused pane; its view starts the shell. Works with no repository open. */
export function newTerminalTab(paneId?: string): void {
  useShell.getState().dismissWelcome();
  useWorkspace.getState().openTab("term", { fresh: true, paneId });
}

/**
 * Shows a terminal the daemon already has: the tab that holds it, in
 * whichever workspace that tab is (the workspace is selected), else a new
 * tab. A terminal tab that has no terminal yet (the shell opened one because
 * a feature asked for "the terminal panel") is used for it.
 */
export function openTerminalTab(id: string): void {
  useShell.getState().dismissWelcome();
  const workspace = useWorkspace.getState();
  const open = findTabAnywhere(workspace, (tab) => tab.kind === "term" && tab.ref === id);
  if (open) {
    showTab(open.tab.id);
    return;
  }
  const spare = findTab(
    workspace,
    (tab) => tab.kind === "term" && tab.ref === undefined && !starting.has(tab.id),
  );
  const failed = spare ? useTerminals.getState().failed[spare.tab.id] : undefined;
  if (spare && failed === undefined) {
    workspace.updateTab(spare.tab.id, { ref: id });
    workspace.activateTab(spare.pane.id, spare.tab.id);
    return;
  }
  workspace.openTab("term", { ref: id });
}

/**
 * What `workspace:focus-terminal` does: shows the terminal straight away (it
 * may have been started a moment ago, before the list heard of it), then
 * takes the tab away again if the daemon says there is no such terminal.
 */
export async function focusTerminal(id: string): Promise<void> {
  const known = useTerminals.getState().list?.some((terminal) => terminal.id === id) ?? false;
  const had = findTabAnywhere(
    useWorkspace.getState(),
    (tab) => tab.kind === "term" && tab.ref === id,
  );
  openTerminalTab(id);
  if (known || had) return;
  const list = await refreshTerminals();
  if (!list || list.some((terminal) => terminal.id === id)) return;
  const workspace = useWorkspace.getState();
  const hit = findTabAnywhere(workspace, (tab) => tab.kind === "term" && tab.ref === id);
  if (hit) workspace.closeTab(hit.pane.id, hit.tab.id);
  toast("That terminal was closed.");
}

/**
 * Ends the terminal of a closed tab. A shell goes with its tab. A command
 * something else started (an agent, a login) and that is still running is
 * left alone: its owner ends it, and "Open terminal" still reaches it.
 */
function endTerminal(id: string): void {
  const info = useTerminals.getState().list?.find((terminal) => terminal.id === id);
  if (info && info.shell === false && info.running) return;
  forget(id);
  removeTerminal(id).catch((error: unknown) => {
    // Already gone is what we wanted.
    if (error instanceof DaemonError && error.status === 404) return;
    toast(`Could not close ${info?.title ?? "the terminal"}. ${describe(error)}`);
    void refreshTerminals();
  });
}

/**
 * Ends terminals whose tab was closed (or pointed at another terminal). A
 * tab is open while any stage holds it: selecting another workspace parks
 * its stage and ends nothing, while a worktree that is removed takes its
 * stage and so its shells with it. (A discarded draft's terminals move to the
 * main worktree's stage, where they run.) Switching repository swaps every
 * stage at once and ends nothing: those tabs come back with the repository.
 */
export function watchClosedTabs(): () => void {
  // A stage dropped while it was not in the store (a draft's, kept while
  // another repository was on screen): the store tells which tabs went.
  const stopDropped = onTabsDropped((tabs) => {
    const open = new Set(allTerminalTabs(useWorkspace.getState()).map((tab) => tab.ref));
    for (const tab of tabs) {
      if (tab.kind === "term" && tab.ref !== undefined && !open.has(tab.ref)) endTerminal(tab.ref);
    }
  });
  const stopStore = useWorkspace.subscribe((state, previous) => {
    if (state.panes === previous.panes && state.parked === previous.parked) return;
    if (state.repo !== previous.repo) return;
    const open = new Set(allTerminalTabs(state).map((tab) => tab.ref));
    for (const tab of allTerminalTabs(previous)) {
      if (tab.ref !== undefined && !open.has(tab.ref)) endTerminal(tab.ref);
    }
  });
  return () => {
    stopDropped();
    stopStore();
  };
}

/** Tests only. */
export function resetTerminals(): void {
  latest += 1;
  starting.clear();
  useTerminals.setState({ list: null, failed: {} });
}
