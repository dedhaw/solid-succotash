/**
 * The workspace window's state: the open repository, its workspaces (each a
 * group of one or more git worktrees, kept by the daemon), the split layout,
 * panes and tabs, and the two trays. The contract for feature code is
 * docs/ui-shell.md.
 *
 * `useShell` (app/store.ts) stays the home of what pop-out windows and the
 * existing feature panels read. This store keeps three of its fields in step:
 *
 * - `activeWorktree` is the selected workspace's current worktree (both directions);
 * - `activeMain` is the feature of the focused tab (both directions), so
 *   `useIsFront` and a feature's own `setActiveMain("terminal")` keep working;
 * - `sidebarHidden` mirrors `sidebarOpen` (both directions).
 */
import { create } from "zustand";
import type { ChatSession } from "../../features/agents/chat";
import { type PullWait, pullWait } from "../../features/agents/pullStep";
import { type Session, type SpawnedWorktree, sessionState } from "../../features/agents/types";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { getDaemon, onDaemonChange } from "../../lib/daemon";
import { daemonKey, useShell, windowRole } from "../store";
import {
  type Arrangement,
  arrange,
  arrangementOf,
  isPinned,
  NO_ARRANGEMENT,
  pin,
  place,
} from "./arrange";
import {
  activateTab,
  activeTab,
  adoptTabs,
  type ClosedTab,
  closedTabOf,
  closeTab,
  cyclePane,
  cycleTab,
  editsText,
  findTab,
  focusedTab,
  focusPane,
  initialPanes,
  isSolo,
  KIND_FEATURE,
  kindOfFeature,
  type LayoutPreset,
  moveTab,
  nameTab,
  type OpenOptions,
  openTab,
  type Pane,
  type PaneState,
  patchTab,
  pinWorktree,
  reopenTab,
  type SplitSide,
  sanitizePanes,
  setLayout,
  setSplitRatio,
  setTabDirty,
  splitPane,
  stageOfTabs,
  type Tab,
  type TabKind,
  type TabPatch,
} from "./model";
import { branchTitle } from "./naming";

export type WorkspaceStatus = "idle" | "working" | "needs" | "done";

/** One worktree of a workspace, with what its own agents are doing. */
export interface WorkspaceWorktree {
  /** The worktree's absolute path on the daemon's machine. */
  path: string;
  /** Branch name; a short commit id when detached. */
  branch: string;
  /** The repository's main worktree. */
  main: boolean;
  status: WorkspaceStatus;
  /** Provider id of the newest agent here that is not history (`runsOf`), or null when there is none. */
  harness: string | null;
  /**
   * When the agent here began the work it is on, while it works or waits;
   * when it was through, while it is done; otherwise null.
   */
  since: number | null;
  /** Provider id of the agent that created this worktree, if one did. */
  opener: string | null;
  /** A chat here finished and nobody has looked at it since. */
  unseen?: boolean;
  /** The agent that works here waits for a pull request's checks, or merges one. */
  waits?: PullWait;
}

/** What an agent at work is doing about a pull request, when its commands say. */
export type { PullWait };

/**
 * A workspace of the open repository: a named group of one or more of its
 * git worktrees (`RepoWorktrees.workspaces`), with one stage. On an older
 * daemon each shown worktree is a workspace of its own, its id its path.
 */
export interface Workspace {
  /**
   * The daemon's id of the group (`main:<repo id>`, `ws_…`). On an older
   * daemon, and for a worktree not in any group, the worktree's path.
   */
  id: string;
  /**
   * What the workspace is called: the name it was given, else its first
   * worktree's branch read as a title (`branchTitle`: "feat/pin-and-drag" is
   * "Pin and drag"); main's is its branch as it is.
   */
  name: string;
  /** Branch of the current worktree (`path`); a short commit id when detached. */
  branch: string;
  /**
   * The current worktree: the one of `worktrees` that new tabs open in, and
   * `useShell().activeWorktree` while the workspace is selected.
   */
  path: string;
  /** Its worktrees, in the order they joined it: the first is the one it was made with. A draft has none. */
  worktrees: WorkspaceWorktree[];
  /** Provider id of the newest agent in it that is not history (`runsOf`), or null when there is none. */
  harness: string | null;
  /**
   * Provider ids of all its agents that are not history, each once: the one
   * used last first (its agent began a turn, or was through, last). Empty
   * or missing: none. `harness` is one of them, but not always the first.
   */
  harnesses?: string[];
  /** The most pressing of its worktrees' statuses: needs, then working, then done, then idle. */
  status: WorkspaceStatus;
  /** Holds the repository's main worktree: always listed, cannot be closed. */
  main: boolean;
  /** It stands with the pinned workspaces, first in the list. Main is until it is unpinned. */
  pinned?: boolean;
  /**
   * When the agent here began the work it is on (ms since the epoch), while it
   * is working or waiting; when it was through, while it is done; else null:
   * for "working 2m" and "done 5m".
   */
  since?: number | null;
  /**
   * Provider id of the agent that created its first worktree, if one did.
   * Still known after that agent's session is gone.
   */
  opener?: string | null;
  /** A chat in it finished and nobody has looked at it since. */
  unseen?: boolean;
  /** The agent its status is of waits for a pull request's checks, or merges one. */
  waits?: PullWait;
  /**
   * Set on a workspace that has no worktree yet (a draft, the sidebar's "+").
   * Its `id` starts with `DRAFT_PREFIX`, its `path` is the repository's main
   * worktree (where an agent asked here starts, until it has made the
   * worktree), its `name` and `branch` are `DRAFT_LABEL` and it has no
   * `worktrees`. `chats`: ids of the chats
   * started in it, oldest first.
   */
  draft?: { chats: string[] };
}

/** What a draft workspace's id starts with. No worktree path does. */
export const DRAFT_PREFIX = "draft:";
/** What stands for a draft's name where a branch is shown. */
export const DRAFT_LABEL = "New workspace";

export const isDraftId = (id: string | null | undefined): boolean =>
  typeof id === "string" && id.startsWith(DRAFT_PREFIX);

export interface RepoRef {
  id: string;
  name: string;
  /** Absolute path of the main worktree on the daemon's machine. */
  path: string;
  /** True until the daemon's list has confirmed this repository. */
  provisional?: boolean;
}

/** Ids of the Environment tray's tabs. The tabs themselves: features/environment. */
export type TrayTab = "files" | "agents" | "changes" | (string & {});

export interface WorkspaceState extends PaneState {
  /** The open repository. Null: the welcome screen. */
  repo: RepoRef | null;
  /** Every repository the daemon knows, for the switcher. */
  repos: RepoRef[];
  /**
   * Paths of the repositories that are open in this window, most recently
   * used first: `repo` is one of them, the others are a switch away with their
   * tabs and their last workspace. Remembered per daemon (first window only).
   */
  openRepos: string[];
  /** The sidebar is a tray (true) or the small pill. It is always the pill without a repository. */
  sidebarOpen: boolean;
  workspaces: Workspace[];
  /** Id of the selected workspace, or null without a repository. */
  workspaceId: string | null;
  /**
   * The stages of the open repository's other workspaces, by workspace id:
   * each workspace has its own panes, tabs and layout. `layout`, `tree`,
   * `panes` and `focusedPane` are the selected workspace's; selecting another
   * one parks them here and takes that one's out (a workspace with nothing
   * open starts with one agent tab). Their views stay mounted, hidden.
   */
  parked: Record<string, PaneState>;
  trayTab: TrayTab;
  /**
   * The Environment tray as the person left it: open (true) or pushed away
   * (false). Null until they choose: it then follows the window's size
   * (`app/shell/useTray.ts`). Remembered.
   */
  trayOpen: boolean | null;
  /**
   * The Environment menu of a split layout is dropped down from its top bar
   * button. A menu: closed until asked for, and never remembered.
   */
  trayMenuOpen: boolean;
  /**
   * The tabs closed in this window, the last one closed last, each with the
   * ids of the repository and the workspace it was open in. Not remembered
   * across launches.
   */
  closedTabs: (ClosedTab & { repo: string | null; ws: string | null })[];

  /**
   * Opens a known repository (by id): in the workspace last selected there
   * while it was open, else in its main worktree.
   */
  openRepo: (repoId: string) => void;
  /**
   * Closes the repository on screen and shows the open repository used before
   * it, in its last workspace. The welcome screen only when none is left open.
   */
  closeRepo: () => void;
  /**
   * Back to the start screen with the repository still open: how a phone
   * leaves one. It shows again in the workspace it was left in.
   */
  leaveRepo: () => void;
  selectWorkspace: (workspaceId: string) => void;
  /**
   * Makes one of a workspace's worktrees its current one: where its new tabs
   * open, and the active worktree while it is selected. Tabs already open
   * stay in their own worktree. Selects nothing.
   */
  setCurrentWorktree: (workspaceId: string, path: string) => void;
  /**
   * Adds a workspace with no name and no worktree to the open repository,
   * selects it and shows an agent tab. Nothing is created on disk. Returns
   * its id, or null when there is no confirmed repository to add it to.
   */
  newDraft: () => string | null;
  /** A chat was started in a draft: it is that draft's from now on. */
  noteDraftChat: (draftId: string, chatId: string) => void;
  /**
   * Drops a draft. Nothing was on disk; a chat started in it stays where its
   * agent ran, in the main worktree. If it was selected, the workspace used
   * before it shows.
   */
  discardDraft: (draftId: string) => void;
  /**
   * A draft got its worktree (the user named it, or its agent made one): the
   * draft's row becomes that workspace, its tabs go with it, and it stays
   * selected if it was. False when the daemon's list does not hold `path`
   * yet: refresh the list first.
   */
  resolveDraft: (draftId: string, path: string) => boolean;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;

  /** Jumps to the matching open tab, else opens one in the focused pane. */
  openTab: (kind: TabKind, options?: OpenOptions) => void;
  /**
   * Closes a tab, unless its kind's close guard (`setCloseGuard`) says not
   * now. `force` skips the guard: it is what a guard calls once the user agreed.
   */
  closeTab: (paneId: string, tabId: string, force?: boolean) => void;
  /** Closes every other tab of a pane. Each goes through `closeTab`, so a close guard can keep one. */
  closeOtherTabs: (paneId: string, tabId: string) => void;
  /** Closes every tab of every pane, through `closeTab`: what is left is one agent tab, and what a guard kept. */
  closeAllTabs: () => void;
  /** Brings back the tab closed last in the selected workspace (see `reopenTab` in `model.ts`). */
  reopenClosedTab: () => void;
  /** Shows the next (`1`) or previous (`-1`) tab of the focused pane, round and round. */
  cycleTab: (delta: 1 | -1) => void;
  /** Focuses the next (`1`) or previous (`-1`) pane, in reading order, round and round. */
  cyclePane: (delta: 1 | -1) => void;
  /** A feature names one of its tabs, or points it at something else: `ref`, `title`, `sub`. */
  updateTab: (tabId: string, patch: TabPatch) => void;
  /**
   * Gives a tab the name the user typed, which then wins over the feature's
   * `title` (`tabTitle`). Null or an empty name: back to the feature's name.
   */
  renameTab: (tabId: string, name: string | null) => void;
  activateTab: (paneId: string, tabId: string) => void;
  /**
   * Moves a tab to another pane or reorders it in its own. `index` counts the
   * target pane's tabs without the moved one; omitted, the tab goes last.
   */
  moveTab: (tabId: string, toPaneId: string, index?: number) => void;
  /** The tab leaves its pane and opens in a new pane on that side of the target. */
  splitPane: (targetPaneId: string, side: SplitSide, tabId: string) => void;
  /** Moves a split's divider: `ratio` is the first side's share, clamped to 0.2–0.8. */
  setSplitRatio: (splitId: string, ratio: number) => void;
  /** Marks a tab as holding unsaved changes: its close button shows a dot. */
  setTabDirty: (tabId: string, dirty: boolean) => void;
  focusPane: (paneId: string) => void;
  /** Applies a preset: panes are added or merged to fit. */
  setLayout: (layout: LayoutPreset) => void;
  setTrayTab: (tab: TrayTab) => void;
  /** Opens or pushes away the Environment tray; null hands it back to the window's size. */
  setTrayOpen: (open: boolean | null) => void;
  /** Drops the Environment menu of a split layout down, or closes it. */
  setTrayMenuOpen: (open: boolean) => void;

  /**
   * Overrides a workspace's status until cleared with null. The daemon only
   * says running or ended; "needs" comes from whoever knows an agent waits.
   */
  setWorkspaceStatus: (workspaceId: string, status: WorkspaceStatus | null) => void;
  /**
   * Feeds the daemon's worktrees and agent sessions in. Called by
   * `useWorkspaceSync`. `fresh` is false for a list that was asked for before
   * the active worktree was selected: such a list cannot say it is gone.
   */
  syncDaemon: (
    entries: RepoWorktrees[] | null,
    sessions: Session[] | null,
    fresh?: boolean,
  ) => void;
  /**
   * Feeds the daemon's chat sessions in (every chat, any repository). Called
   * by the attention feature's sync, the one watcher of chats for status.
   */
  syncChats: (chats: ChatSession[]) => void;
  /**
   * The daemon said an agent's home is another worktree now (`agents`/`moved`,
   * or `worktree_spawned` with `moved`): the agent is listed there, and no
   * longer where it was, without waiting for the daemon's lists. Called by
   * `useWorkspaceSync`.
   */
  agentMoved: (kind: "terminal" | "chat", id: string, home: string) => void;
  /**
   * Moves an open tab, with its id (so its view is not remounted), from the
   * stage that holds it into another workspace's stage: last in that stage's
   * focused pane, or in place of the one untouched agent tab a stage starts
   * with; a workspace with no stage yet gets one of this tab alone. The stage
   * it leaves loses an emptied pane, and gets an empty agent tab pinned to its
   * workspace if it had no other tab. An agent tab pinned to a workspace is
   * pinned to the new one. What is in front of the selected stage does not
   * change, unless the tab was it. False when the tab is not open or already
   * there. `useWorkspaceSync` calls it when an agent moves into a worktree it
   * made: its tabs go with it.
   */
  moveTabToWorkspace: (
    tabId: string,
    workspaceId: string,
    options?: {
      /**
       * The tab goes on working in the folder it works in now (a terminal's
       * shell is there, a person dragged it), not the other workspace's
       * current worktree.
       */
      keepRoot?: boolean;
    },
  ) => boolean;
  /**
   * Pins a workspace of the open repository (it lists with the pinned ones,
   * first, as the last of them) or unpins it (the first of the rest).
   * Remembered with the layout. A draft cannot be pinned.
   */
  pinWorkspace: (id: string, pinned: boolean) => void;
  /**
   * Moves a workspace of the open repository to stand before another in the
   * list (`beforeId` null: last). It stays among the pinned ones, or among
   * the rest: whichever it is. Remembered with the layout. Not a draft.
   */
  placeWorkspace: (id: string, beforeId: string | null) => void;
  /**
   * Feeds in the daemon's record of which agent created which worktree
   * (`GET /api/agents/spawned`). Called by `useWorkspaceSync`.
   */
  syncOpeners: (spawned: SpawnedWorktree[]) => void;
}

/**
 * Asked before a tab of its kind is closed. Return true to let the tab close
 * now. Return false to keep it open: the guard then owns the question (ask
 * the user, save) and closes the tab itself with `closeTab(paneId, tabId, true)`.
 */
export type CloseGuard = (tab: Tab, paneId: string) => boolean;

const closeGuards = new Map<TabKind, CloseGuard>();

/** Sets (or with null, removes) the close guard of a tab kind. One per kind. */
export function setCloseGuard(kind: TabKind, guard: CloseGuard | null): void {
  if (guard) closeGuards.set(kind, guard);
  else closeGuards.delete(kind);
}

const STORAGE_KEY = "workspace.layout";

/**
 * What is remembered of a repository: a stage per workspace. Before stages
 * were per workspace the repository's one stage was stored flat, as the
 * `PaneState` fields; that is still read, as the stage of the workspace the
 * repository is first shown in.
 */
interface SavedRepo extends Partial<PaneState> {
  /** By workspace id; before workspaces held several worktrees, by worktree path. */
  stages?: Record<string, PaneState>;
  /** The current worktree of each workspace that holds more than one, by workspace id. */
  current?: Record<string, string>;
  /** The workspaces as the person ordered them, by id (`arrange.ts`). */
  order?: string[];
  /** Which workspaces are pinned, by id, where the person chose. */
  pins?: Record<string, boolean>;
  trayTab?: TrayTab;
}

/** A repository that is open in the window. */
interface OpenRepo {
  /** Path of its main worktree: what names a repository across launches. */
  path: string;
  /** Paths of the worktrees last current in its selected workspace, the last first. */
  recent: string[];
}

/** How many closed tabs a window remembers. */
const CLOSED_MAX = 20;

/** How many workspaces of one repository are kept in order of use. */
const RECENT_MAX = 12;

interface Saved {
  sidebarOpen?: boolean;
  trayOpen?: boolean;
  /** By daemon key and repository path. */
  repos: Record<string, SavedRepo>;
  /** The open repositories by daemon key, most recently used first. */
  open: Record<string, OpenRepo[]>;
}

function openReposOf(value: unknown): OpenRepo[] {
  if (!Array.isArray(value)) return [];
  const list: OpenRepo[] = [];
  for (const item of value as Partial<OpenRepo>[]) {
    if (typeof item?.path !== "string" || !item.path) continue;
    if (list.some((other) => other.path === item.path)) continue;
    const recent = Array.isArray(item.recent)
      ? item.recent.filter((path): path is string => typeof path === "string" && path !== "")
      : [];
    list.push({ path: item.path, recent: recent.slice(0, RECENT_MAX) });
  }
  return list;
}

function load(): Saved {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<Saved> | null;
    const open: Saved["open"] = {};
    if (parsed?.open && typeof parsed.open === "object") {
      for (const [key, value] of Object.entries(parsed.open)) open[key] = openReposOf(value);
    }
    return {
      sidebarOpen: typeof parsed?.sidebarOpen === "boolean" ? parsed.sidebarOpen : undefined,
      trayOpen: typeof parsed?.trayOpen === "boolean" ? parsed.trayOpen : undefined,
      repos: parsed?.repos && typeof parsed.repos === "object" ? parsed.repos : {},
      open,
    };
  } catch {
    return { repos: {}, open: {} };
  }
}

function save(change: (saved: Saved) => void): void {
  // Only the first workspace window is remembered, as with `useShell`.
  if (windowRole() !== "main") return;
  try {
    const saved = load();
    change(saved);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // Storage is unavailable or full: the layout lasts for this session only.
  }
}

function repoKey(repo: Pick<RepoRef, "path">): string {
  return `${daemonKey(getDaemon())}|${repo.path}`;
}

/** How each repository's workspaces are ordered and pinned, by `repoKey`: read from storage once. */
const arrangements = new Map<string, Arrangement>();

function arrangementFor(repo: Pick<RepoRef, "path">): Arrangement {
  const key = repoKey(repo);
  let known = arrangements.get(key);
  if (!known) {
    // Only the first workspace window is remembered.
    const saved = windowRole() === "main" ? load().repos[key] : undefined;
    known =
      saved && typeof saved === "object" ? arrangementOf(saved.order, saved.pins) : NO_ARRANGEMENT;
    arrangements.set(key, known);
  }
  return known;
}

/** `order` and `pins` as they are saved: left out while nothing was arranged. */
function savedArrangement(repo: Pick<RepoRef, "path">): Pick<SavedRepo, "order" | "pins"> {
  const { order, pins } = arrangementFor(repo);
  return {
    ...(order.length > 0 ? { order } : {}),
    ...(Object.keys(pins).length > 0 ? { pins } : {}),
  };
}

interface Restored {
  /** The stage of the workspace being shown, when one was remembered. */
  stage: PaneState | null;
  /** The workspaces' current worktrees as they were left, by workspace id. */
  current: Record<string, string>;
  /** The remembered stages of the repository's other workspaces. */
  parked: Record<string, PaneState>;
  trayTab: TrayTab;
}

/**
 * What was open the last time this repository was: the stage of each of its
 * workspaces, `workspaceId` being the one about to be shown. Null: nothing.
 * A stage saved under a worktree's path (before workspaces held several
 * worktrees) is the stage of the workspace that holds that worktree now, and
 * its tabs stay in that worktree; two such stages of one workspace become one.
 */
function restore(repo: RepoRef, workspaceId: string, entry?: RepoWorktrees): Restored | null {
  if (windowRole() !== "main") return null;
  const saved = load().repos[repoKey(repo)];
  if (!saved || typeof saved !== "object") return null;
  const raw: [string, unknown][] =
    saved.stages && typeof saved.stages === "object"
      ? Object.entries(saved.stages)
      : [[workspaceId, saved]];
  const listed = entry ?? entries.find((candidate) => candidate.repo.id === repo.id);
  const stages: Record<string, PaneState> = {};
  const seen = new Set<string>();
  for (const [key, value] of raw) {
    // A draft does not outlive the window, and neither does what was open in it.
    if (isDraftId(key)) continue;
    const id = entry && entry.error === null ? ownerOf(entry, key) : key;
    // Nor is a worktree that was removed meanwhile somewhere to keep tabs for.
    // (Not judged while the repository cannot be read; the next save forgets it.)
    if (entry && entry.error === null && id !== workspaceId && !holdsWorkspace(entry, id)) {
      continue;
    }
    const clean = sanitizePanes(value);
    if (!clean) continue;
    // One tab, one view: an id two stages claim is the first one's.
    const ids = clean.panes.flatMap((pane) => [pane.id, ...pane.tabs.map((tab) => tab.id)]);
    if (ids.some((other) => seen.has(other))) continue;
    for (const other of ids) seen.add(other);
    // A tab that was pinned to a draft goes where the draft went (a draft does
    // not outlive the window: after a reload it follows the selection); one
    // pinned to a worktree that is no longer listed follows the selection too.
    let stage: PaneState = { ...clean, panes: repin(clean.panes, listed) };
    // Saved under a worktree's path: its tabs stay in that worktree.
    if (id !== key) stage = pinWorktree(stage, key);
    const other = stages[id];
    stages[id] = other ? adoptTabs(other, tabsOf(stage)) : stage;
  }
  const current: Record<string, string> = {};
  if (saved.current && typeof saved.current === "object") {
    for (const [id, path] of Object.entries(saved.current)) {
      if (typeof path === "string" && path) current[id] = path;
    }
  }
  if (Object.keys(stages).length === 0) return null;
  const { [workspaceId]: stage, ...parked } = stages;
  return {
    stage: stage ?? null,
    current,
    parked,
    trayTab: typeof saved.trayTab === "string" ? saved.trayTab : "files",
  };
}

/**
 * What a tab's `ws` should say now: itself while it names a live draft or a
 * listed worktree, the worktree a resolved draft became, else null (the
 * workspace is gone: the tab follows the selection). `entry` is the tabs'
 * repository as the daemon listed it; without one (not listed yet, or
 * unreadable) a worktree is taken to be there.
 */
function wsNow(ws: string, entry: RepoWorktrees | undefined): string | null {
  if (isDraftId(ws)) {
    // A draft of this window, in this repository: not a `draft:<n>` saved by an earlier launch.
    if (drafts.some((draft) => draft.id === ws && draft.repo === entry?.repo.id)) return ws;
    const next = became.get(ws);
    return next === undefined ? null : wsNow(next, entry);
  }
  if (!entry || entry.error !== null) return ws;
  // A pin saved under a worktree's path is the workspace's that holds it now.
  return shownIdOf(entry, ws);
}

/**
 * A worktree that is a workspace: not bare, not prunable, and not one the
 * daemon says to keep out of the app (`shown: false`: made by something
 * other than the user or the app). An older daemon says nothing: shown.
 */
function isShown(worktree: RepoWorktrees["worktrees"][number]): boolean {
  return !worktree.bare && !worktree.prunable && worktree.shown !== false;
}

/** The daemon listed this worktree in the repository, as one that is a workspace. */
function listedIn(entry: RepoWorktrees, path: string): boolean {
  return entry.worktrees.some((worktree) => isShown(worktree) && samePath(worktree.path, path));
}

/**
 * Lets go of the workspaces that are gone: a tab pinned to one follows the
 * selection from now on, as an empty conversation (its chat went with the
 * workspace, or was never the selected one's). A tab pinned to a draft that
 * got its worktree is pinned to that worktree.
 */
function repin(panes: Pane[], entry: RepoWorktrees | undefined): Pane[] {
  let changed = false;
  const next = panes.map((pane) => {
    if (!pane.tabs.some((tab) => typeof tab.ws === "string" && wsNow(tab.ws, entry) !== tab.ws)) {
      return pane;
    }
    changed = true;
    return { ...pane, tabs: pane.tabs.map((tab) => repinTab(tab, entry)) };
  });
  return changed ? next : panes;
}

function repinTab<T extends { ws?: string | null; ref?: string }>(
  tab: T,
  entry: RepoWorktrees | undefined,
): T {
  if (typeof tab.ws !== "string") return tab;
  const now = wsNow(tab.ws, entry);
  if (now === tab.ws) return tab;
  if (now !== null) return { ...tab, ws: now };
  const { ws: _ws, ref: _ref, ...rest } = tab;
  return rest as T;
}

/** Points the agent tabs pinned to a matching workspace at another one (null: the selected one). */
function retarget(pane: Pane, from: (ws: string) => boolean, to: string | null): Pane {
  if (!pane.tabs.some((tab) => typeof tab.ws === "string" && from(tab.ws))) return pane;
  return {
    ...pane,
    tabs: pane.tabs.map((tab) =>
      typeof tab.ws === "string" && from(tab.ws) ? { ...tab, ws: to } : tab,
    ),
  };
}

/**
 * The daemon's list holds this path as a worktree of the repository that the
 * app shows, or would once git has it in order (prunable): somewhere tabs can
 * wait. Not one the daemon keeps out of the app (`shown: false`).
 */
function holdsPath(entry: RepoWorktrees, path: string): boolean {
  return entry.worktrees.some(
    (worktree) => worktree.shown !== false && samePath(worktree.path, path),
  );
}

/** A workspace as the daemon groups it: its id and name, and its shown worktrees in order. */
interface Group {
  id: string;
  name: string | null;
  worktrees: Worktree[];
}

/**
 * The repository's workspaces with the worktrees each shows, main's first as
 * the daemon lists them. A shown worktree no group holds is a workspace of
 * its own, its id its path: every worktree on an older daemon, which sends
 * no groups. A group with no shown worktree is not one.
 */
function groupsOf(entry: RepoWorktrees): Group[] {
  const shown = entry.worktrees.filter(isShown);
  if (!Array.isArray(entry.workspaces)) {
    return shown.map((worktree) => ({ id: worktree.path, name: null, worktrees: [worktree] }));
  }
  const taken = new Set<Worktree>();
  const groups: Group[] = entry.workspaces.map((group) => {
    const worktrees: Worktree[] = [];
    for (const path of Array.isArray(group.worktrees) ? group.worktrees : []) {
      const worktree = shown.find((other) => !taken.has(other) && samePath(other.path, path));
      if (!worktree) continue;
      taken.add(worktree);
      worktrees.push(worktree);
    }
    const name = typeof group.name === "string" && group.name.trim() ? group.name.trim() : null;
    return { id: group.id, name, worktrees };
  });
  for (const worktree of shown) {
    if (taken.has(worktree)) continue;
    const named = groups.find((group) => group.id === worktree.workspace);
    if (named) named.worktrees.push(worktree);
    else groups.push({ id: worktree.path, name: null, worktrees: [worktree] });
  }
  return groups.filter((group) => group.worktrees.length > 0);
}

/**
 * Id of the workspace of the repository that is `key` (an id) or holds the
 * shown worktree at `key` (a path). Null: no workspace shown here is or has it.
 */
function shownIdOf(entry: RepoWorktrees, key: string): string | null {
  const groups = groupsOf(entry);
  const hit =
    groups.find((group) => group.id === key) ??
    groups.find((group) => group.worktrees.some((worktree) => samePath(worktree.path, key)));
  return hit?.id ?? null;
}

/**
 * The id that what was kept under `key` goes by now: the workspace whose id
 * it is, else the workspace the daemon put the worktree at `key` in (shown
 * or not), else `key` itself. On an older daemon always `key`.
 */
function ownerOf(entry: RepoWorktrees, key: string): string {
  const groups = entry.workspaces;
  if (!Array.isArray(groups) || groups.some((group) => group.id === key)) return key;
  const holder = groups.find(
    (group) =>
      Array.isArray(group.worktrees) && group.worktrees.some((path) => samePath(path, key)),
  );
  if (holder) return holder.id;
  const worktree = entry.worktrees.find((other) => samePath(other.path, key));
  return typeof worktree?.workspace === "string" ? worktree.workspace : key;
}

/** Somewhere a stage can wait: a workspace the daemon lists, or a worktree it holds (`holdsPath`). */
function holdsWorkspace(entry: RepoWorktrees, id: string): boolean {
  return (entry.workspaces?.some((group) => group.id === id) ?? false) || holdsPath(entry, id);
}

/**
 * The current worktree of each workspace, by id, as last chosen. A workspace
 * not in here, or whose choice is no longer one of its worktrees, has its
 * first worktree current.
 */
const currents = new Map<string, string>();

function currentIn(group: Group): string | undefined {
  const wanted = currents.get(group.id);
  const chosen =
    wanted === undefined
      ? undefined
      : group.worktrees.find((worktree) => samePath(worktree.path, wanted));
  return (chosen ?? group.worktrees[0])?.path;
}

/** The current worktree of a workspace of any listed repository. */
function currentOf(workspaceId: string): string | undefined {
  for (const entry of entries) {
    const group = groupsOf(entry).find((candidate) => candidate.id === workspaceId);
    if (group) return currentIn(group);
  }
  return undefined;
}

/**
 * Makes `path` the current worktree of a workspace. The tabs that had no
 * worktree of their own were in the one current until now, and stay there.
 */
function makeCurrent(workspaceId: string, path: string): void {
  const before = currentOf(workspaceId);
  currents.set(workspaceId, path);
  if (before === undefined || samePath(before, path)) return;
  const state = useWorkspace.getState();
  if (state.workspaceId === workspaceId) {
    const pinned = pinWorktree(paneStateOf(state), before);
    if (pinned.panes !== state.panes) useWorkspace.setState({ panes: pinned.panes });
    return;
  }
  const stage = state.parked[workspaceId];
  if (!stage) return;
  const pinned = pinWorktree(stage, before);
  if (pinned !== stage)
    useWorkspace.setState({ parked: { ...state.parked, [workspaceId]: pinned } });
}

/** A path without its trailing slashes (the root keeps its own). */
export function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/**
 * Whether two paths on the daemon's machine name the same directory, give or
 * take a trailing slash. The one comparison of worktree paths in the UI.
 */
export function samePath(a: string, b: string): boolean {
  return trimSlash(a) === trimSlash(b);
}

/** The last segment of a path. */
export function baseName(path: string): string {
  return trimSlash(path).split(/[\\/]/).pop() || path;
}

// What the daemon last said. Kept beside the store: the store holds what the
// window shows, these are what it is worked out from.
let entries: RepoWorktrees[] = [];
let sessions: Session[] = [];
let chats: ChatSession[] = [];
/** Who created which worktree, as the daemon remembers it. */
let openers: SpawnedWorktree[] = [];
/** When each chat that is working (or waiting on a person) began that turn, by chat id. */
let chatSince: Record<string, number> = {};
/** When each chat that is not at work was first seen so, by chat id: for "done 5m". */
let chatRested: Record<string, number> = {};
let statusOverrides: Record<string, WorkspaceStatus> = {};

/** A workspace that has no worktree yet. Kept by this window only, never saved. */
interface Draft {
  id: string;
  /** Id of the repository it was added to. */
  repo: string;
  /** That repository's main worktree: where its agent starts. */
  base: string;
  chats: string[];
}
let drafts: Draft[] = [];
let draftCount = 0;
/** The worktree each resolved draft became, by draft id. */
const became = new Map<string, string>();
/**
 * The worktree the draft of a chat became, by chat id: where that chat
 * belongs from then on, whatever an older daemon (no `home`) or a list that
 * was read earlier says. Forgotten when the worktree is no longer listed.
 */
const born = new Map<string, string>();
/** Where the draft of each of those chats stood (the main worktree), by chat id. */
const bornBase = new Map<string, string>();
/**
 * The first worktree the daemon announced as made by a chat of a draft
 * (`worktree_spawned`), by chat id, until the draft has become it.
 */
const announced = new Map<string, string>();

/**
 * The worktree a draft became once it was named or its agent made one.
 * Undefined for a draft that is still one, was discarded, or never was.
 */
export function draftBecame(draftId: string | null | undefined): string | undefined {
  return typeof draftId === "string" ? became.get(draftId) : undefined;
}

/** The draft that owns a chat, if the chat was started in one that is still a draft. */
export function draftOfChat(chatId: string): string | undefined {
  return drafts.find((draft) => draft.chats.includes(chatId))?.id;
}

/**
 * The daemon announced that a chat of a draft made a worktree. The draft
 * becomes that workspace now if the list holds it, else as soon as a list
 * does (`syncDaemon`). Only the first worktree announced for a chat counts.
 * True when the draft has become that workspace.
 */
export function draftWorktreeAnnounced(chatId: string, path: string): boolean {
  const draft = draftOfChat(chatId);
  if (draft !== undefined && !announced.has(chatId)) announced.set(chatId, path);
  resolveDrafts();
  const now = born.get(chatId);
  return now !== undefined && samePath(now, path);
}

/**
 * The worktree the draft of a chat became, if the chat was started in a draft
 * of this window that has its worktree now. Undefined otherwise.
 */
export function draftWorktreeOfChat(chatId: string): string | undefined {
  return born.get(chatId);
}

/** One agent in a worktree, started in a terminal or as a chat. */
interface Run {
  provider: string;
  started: number;
  status: WorkspaceStatus;
  since: number;
  unseen?: boolean;
  waits?: PullWait;
}

const CHAT_STATUS: Record<ChatSession["status"], WorkspaceStatus> = {
  idle: "idle",
  working: "working",
  needs: "needs",
  done: "done",
  failed: "done",
};

/** What the UI needs of a chat or a terminal agent session to say where it belongs. */
export interface AgentPlace {
  id?: string;
  /** Where it was started. */
  worktree: string;
  /** The worktree it belongs to, from a daemon that says so. */
  home?: string;
  /** The worktrees it created. They do not make it belong there. */
  spawned?: string[];
}

/**
 * The one worktree an agent belongs to: what the daemon says (`home`), else
 * the worktree it started in. A chat begun in a draft of this window belongs
 * to the worktree that draft became, whatever a daemon or a list that has not
 * heard of it says, until the daemon names another worktree: it moved on.
 */
export function homeOf(agent: AgentPlace): string {
  const said = agent.home || agent.worktree;
  const own = agent.id !== undefined ? born.get(agent.id) : undefined;
  if (own === undefined || agent.id === undefined) return said;
  // The daemon names a third worktree: the agent has moved on from the one its draft became.
  const base = bornBase.get(agent.id);
  const movedOn = base !== undefined && !samePath(said, base) && !samePath(said, own);
  return movedOn ? said : own;
}

/**
 * The agent belongs to this worktree. An agent has one home (`homeOf`): the
 * worktrees it created do not list it. To list the agents of a workspace use
 * `chatsOf` / `agentsOf`, which know a draft from the main worktree it stands on.
 */
export function worksIn(agent: AgentPlace, path: string): boolean {
  return samePath(homeOf(agent), path);
}

/**
 * The chats of a workspace, in the order given. A draft has the chats that
 * were started in it and no others. A worktree has the chats whose home it
 * is, without those a draft of this window still holds (they run on the main
 * worktree's path until the draft has its own).
 */
export function chatsOf<C extends AgentPlace & { id: string }>(
  workspace: WorkspacePlace,
  list: readonly C[],
): C[] {
  const own = workspace.draft?.chats;
  if (own) return list.filter((chat) => own.includes(chat.id));
  const paths = placePaths(workspace);
  return list.filter(
    (chat) => paths.some((path) => worksIn(chat, path)) && draftOfChat(chat.id) === undefined,
  );
}

/**
 * What `chatsOf` and `agentsOf` need of a workspace: its worktrees, else
 * (a bare `{ path }`) the one worktree at `path`; and whether it is a draft.
 */
export type WorkspacePlace = Pick<Workspace, "path" | "draft"> & {
  worktrees?: readonly { path: string }[];
};

function placePaths(workspace: WorkspacePlace): string[] {
  const own = workspace.worktrees;
  return own && own.length > 0 ? own.map((worktree) => worktree.path) : [workspace.path];
}

/**
 * The agents of a workspace: its chats (`chatsOf`) and the terminal agent
 * sessions whose home is one of its worktrees. A draft has no terminal
 * sessions: what runs in a terminal on the main worktree is the main workspace's.
 */
export function agentsOf<C extends AgentPlace & { id: string }, S extends AgentPlace>(
  workspace: WorkspacePlace,
  agents: { chats: readonly C[]; sessions: readonly S[] },
): { chats: C[]; sessions: S[] } {
  const paths = placePaths(workspace);
  return {
    chats: chatsOf(workspace, agents.chats),
    sessions: workspace.draft
      ? []
      : agents.sessions.filter((session) => paths.some((path) => worksIn(session, path))),
  };
}

/**
 * Where the agent named in an event belongs, as far as this window knows:
 * from the lists the daemon last sent, else the worktree the event names.
 */
export function homeOfAgent(agent: {
  kind: "chat" | "terminal";
  id: string;
  worktree: string;
}): string {
  const list: AgentPlace[] = agent.kind === "chat" ? chats : sessions;
  const known = list.find((candidate) => candidate.id === agent.id);
  if (known) return homeOf(known);
  return agent.kind === "chat"
    ? homeOf({ id: agent.id, worktree: agent.worktree })
    : agent.worktree;
}

function madeBy(agent: { spawned?: string[] }, path: string): boolean {
  return agent.spawned?.some((made) => samePath(made, path)) ?? false;
}

/**
 * Provider id of the agent that created this worktree, or null: the newest
 * session that lists it, else what the daemon remembers of one that is gone.
 */
function openerOf(path: string): string | null {
  const makers = [...sessions, ...chats]
    .filter((agent) => madeBy(agent, path))
    .sort((a, b) => b.started_at_ms - a.started_at_ms);
  const live = makers[0]?.provider;
  if (live) return live;
  return openers.find((made) => samePath(made.path, path))?.provider ?? null;
}

/** What the agent tabs of a workspace's stage show: ids of chats and terminal agents. */
function shownIn(workspaceId: string): ReadonlySet<string> {
  const state = useWorkspace.getState();
  const stage = state.workspaceId === workspaceId ? state : state.parked[workspaceId];
  const refs = new Set<string>();
  for (const tab of stage ? tabsOf(stage) : []) {
    if (tab.kind === "agent" && tab.ref !== undefined) refs.add(tab.ref);
  }
  return refs;
}

/**
 * The agents a workspace's row speaks of, newest first. The daemon keeps every
 * chat there ever was, so one that is through counts only while a tab of the
 * workspace shows it (`shown`) or nobody has looked at it: otherwise it is
 * history, and the row would say "done" of an agent that is long gone.
 * Without `shown` (a draft, which has only its own chats) all of them count.
 */
function runsOf(workspace: WorkspacePlace, shown?: ReadonlySet<string>): Run[] {
  const here = agentsOf(workspace, { chats, sessions });
  const running = here.sessions.filter(
    (session) => !shown || session.status === "running" || shown.has(session.id),
  );
  const terminal = running.map(
    (session): Run => ({
      provider: session.provider,
      started: session.started_at_ms,
      status: CHAT_STATUS[sessionState(session)] ?? "idle",
      since: session.report?.at_ms ?? session.started_at_ms,
    }),
  );
  const talking = here.chats.flatMap((chat): Run[] => {
    const run = chatRun(chat);
    const busy = run.status === "working" || run.status === "needs";
    return !shown || busy || run.unseen || shown.has(chat.id) ? [run] : [];
  });
  return [...terminal, ...talking].sort((a, b) => b.started - a.started);
}

function chatRun(session: ChatSession): Run {
  const waits = session.pull_step && pullWait(session.pull_step);
  return {
    provider: session.provider,
    started: session.started_at_ms,
    // A request nobody answered yet is what "needs" means, whatever the status says.
    status:
      session.pending.length > 0
        ? "needs"
        : (session.still_working || session.pull_step) && session.status !== "needs"
          ? "working"
          : (CHAT_STATUS[session.status] ?? "idle"),
    since: chatSince[session.id] ?? chatRested[session.id] ?? session.updated_at_ms,
    unseen: session.unseen === true,
    ...(waits ? { waits } : {}),
  };
}

/** What a workspace shows of the agents in it, newest first: someone waiting beats someone working. */
function summary(
  here: Run[],
): Pick<Workspace, "harness" | "harnesses" | "status" | "since" | "unseen" | "waits"> {
  const newest = here[0];
  const waiting = here.find((run) => run.status === "needs");
  const working = here.find((run) => run.status === "working");
  const active = waiting ?? working;
  let status: WorkspaceStatus = "idle";
  if (active) status = active.status;
  else if (newest) status = newest.status;
  return {
    harness: (active ?? newest)?.provider ?? null,
    harnesses: harnessesOf(here),
    status,
    // Of the agent the status is of: since when it works or waits, or is done.
    since: active ? active.since : newest && status === "done" ? newest.since : null,
    unseen: here.some((run) => run.unseen),
    // Only of the agent the status is of, and not while it waits for a person.
    ...(active?.status === "working" && active.waits ? { waits: active.waits } : {}),
  };
}

/** The providers of these agents, each once: the one used last first. */
function harnessesOf(here: Run[]): string[] {
  const byUse = [...here].sort((a, b) => b.since - a.since);
  return [...new Set(byUse.map((run) => run.provider))];
}

function branchOf(worktree: RepoWorktrees["worktrees"][number]): string {
  return worktree.branch ?? (worktree.head ? worktree.head.slice(0, 7) : "detached");
}

/** How pressing a status is, for a workspace's dot: the most pressing of its worktrees' wins. */
const STATUS_RANK: Record<WorkspaceStatus, number> = { idle: 0, done: 1, working: 2, needs: 3 };

function worktreeOf(worktree: Worktree, inTabs: ReadonlySet<string>): WorkspaceWorktree {
  const shown = summary(runsOf({ path: worktree.path }, inTabs));
  return {
    path: worktree.path,
    branch: branchOf(worktree),
    main: worktree.main,
    status: statusOverrides[worktree.path] ?? shown.status,
    harness: shown.harness,
    since: shown.since ?? null,
    opener: openerOf(worktree.path),
    unseen: shown.unseen,
    ...(shown.waits ? { waits: shown.waits } : {}),
  };
}

function workspacesOf(entry: RepoWorktrees): Workspace[] {
  return groupsOf(entry)
    .flatMap((group): Workspace[] => {
      const inTabs = shownIn(group.id);
      const worktrees = group.worktrees.map((worktree) => worktreeOf(worktree, inTabs));
      const first = worktrees[0];
      if (!first) return [];
      const path = currentIn(group);
      const current = worktrees.find((worktree) => worktree.path === path) ?? first;
      // The first of the most pressing: the workspace's dot, harness and "working 2m".
      const lead = worktrees.reduce((best, worktree) =>
        STATUS_RANK[worktree.status] > STATUS_RANK[best.status] ? worktree : best,
      );
      return [
        {
          id: group.id,
          // Main is the checkout, called what its branch is.
          name: group.name ?? (first.main ? first.branch : branchTitle(first.branch)),
          branch: current.branch,
          path: current.path,
          worktrees,
          harness: lead.harness,
          harnesses: harnessesOf(
            group.worktrees.flatMap((worktree) => runsOf({ path: worktree.path }, inTabs)),
          ),
          status: statusOverrides[group.id] ?? lead.status,
          main: worktrees.some((worktree) => worktree.main),
          since: lead.since,
          opener: first.opener,
          unseen: worktrees.some((worktree) => worktree.unseen),
          ...(lead.status === "working" && lead.waits ? { waits: lead.waits } : {}),
        },
      ];
    })
    .sort((a, b) => Number(b.main) - Number(a.main));
}

/** The workspaces as the person arranged them: each says whether it is pinned. */
function arranged(list: Workspace[], repo: Pick<RepoRef, "path">): Workspace[] {
  const arrangement = arrangementFor(repo);
  return arrange(list, arrangement).map((workspace) => {
    const pinned = isPinned(workspace, arrangement);
    return (workspace.pinned ?? false) === pinned ? workspace : { ...workspace, pinned };
  });
}

/** The drafts of a repository as workspaces, oldest first. They say what their own chats do. */
function draftsOf(repoId: string): Workspace[] {
  return drafts
    .filter((draft) => draft.repo === repoId)
    .map((draft): Workspace => {
      const runs = runsOf({ path: draft.base, draft: { chats: draft.chats } });
      return {
        id: draft.id,
        name: DRAFT_LABEL,
        branch: DRAFT_LABEL,
        path: draft.base,
        worktrees: [],
        ...summary(runs),
        main: false,
        opener: null,
        draft: { chats: draft.chats },
      };
    });
}

/**
 * What the window lists for a repository: its worktrees as the person
 * arranged them (the pinned ones first, main among them until it is
 * unpinned), then its drafts.
 */
function shownWorkspaces(entry: RepoWorktrees): Workspace[] {
  const own = draftsOf(entry.repo.id);
  const listed = arranged(workspacesOf(entry), entry.repo);
  return own.length > 0 ? [...listed, ...own] : listed;
}

/** The open repository's arrangement changes: the list follows at once, and it is saved. */
function rearrange(change: (list: Workspace[], arrangement: Arrangement) => Arrangement): void {
  const { repo, workspaces } = useWorkspace.getState();
  if (!repo || repo.provisional) return;
  const before = arrangementFor(repo);
  const next = change(workspaces, before);
  if (next === before) return;
  const key = repoKey(repo);
  arrangements.set(key, next);
  save((saved) => {
    const { order: _order, pins: _pins, ...rest } = saved.repos[key] ?? {};
    saved.repos[key] = { ...rest, ...savedArrangement(repo) };
  });
  useWorkspace.setState({ workspaces: arranged(workspaces, repo) });
}

/** The draft that is selected, if the selected workspace is one. */
function selectedDraft(): Draft | undefined {
  const { workspaceId, repo } = useWorkspace.getState();
  if (!isDraftId(workspaceId)) return undefined;
  return drafts.find((draft) => draft.id === workspaceId && draft.repo === repo?.id);
}

function entryOf(path: string): RepoWorktrees | undefined {
  return entries.find((entry) => entry.worktrees.some((worktree) => samePath(worktree.path, path)));
}

function sameWorkspaces(a: Workspace[], b: Workspace[]): boolean {
  return (
    a.length === b.length &&
    a.every((workspace, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        workspace.id === other.id &&
        workspace.name === other.name &&
        workspace.branch === other.branch &&
        workspace.path === other.path &&
        sameWorktrees(workspace.worktrees, other.worktrees) &&
        workspace.harness === other.harness &&
        (workspace.harnesses ?? []).join("\n") === (other.harnesses ?? []).join("\n") &&
        workspace.status === other.status &&
        (workspace.unseen ?? false) === (other.unseen ?? false) &&
        workspace.waits === other.waits &&
        (workspace.since ?? null) === (other.since ?? null) &&
        (workspace.opener ?? null) === (other.opener ?? null) &&
        (workspace.draft?.chats.join("\n") ?? null) === (other.draft?.chats.join("\n") ?? null) &&
        workspace.main === other.main &&
        (workspace.pinned ?? false) === (other.pinned ?? false)
      );
    })
  );
}

function sameWorktrees(a: WorkspaceWorktree[], b: WorkspaceWorktree[]): boolean {
  return (
    a.length === b.length &&
    a.every((worktree, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        worktree.path === other.path &&
        worktree.branch === other.branch &&
        worktree.main === other.main &&
        worktree.status === other.status &&
        (worktree.unseen ?? false) === (other.unseen ?? false) &&
        worktree.waits === other.waits &&
        worktree.harness === other.harness &&
        worktree.since === other.since &&
        worktree.opener === other.opener
      );
    })
  );
}

function sameRepos(a: RepoRef[], b: RepoRef[]): boolean {
  return (
    a.length === b.length &&
    a.every((repo, index) => {
      const other = b[index];
      return repo.id === other?.id && repo.name === other.name && repo.path === other.path;
    })
  );
}

const paneStateOf = (state: PaneState): PaneState => ({
  layout: state.layout,
  tree: state.tree,
  panes: state.panes,
  focusedPane: state.focusedPane,
});

type Stages = Pick<WorkspaceState, keyof PaneState | "parked" | "workspaceId">;

const stagesPart = (state: Stages): Stages => ({
  ...paneStateOf(state),
  parked: state.parked,
  workspaceId: state.workspaceId,
});

const tabsOf = (stage: PaneState): Tab[] => stage.panes.flatMap((pane) => pane.tabs);

/** An agent tab nobody has asked anything in: what a stage starts with, and nothing to keep. */
const emptyAgent = (tab: Tab): boolean => tab.kind === "agent" && tab.ref === undefined;

/** Adds tabs from another stage to a workspace's stage: the shown one, a parked one, or a new one. */
function putTabs(stages: Stages, workspaceId: string, tabs: Tab[]): Stages {
  if (tabs.length === 0) return stages;
  if (stages.workspaceId === workspaceId) return { ...stages, ...adoptTabs(stages, tabs) };
  const stage = stages.parked[workspaceId];
  const next = stage ? adoptTabs(stage, tabs) : stageOfTabs(tabs);
  return next ? { ...stages, parked: { ...stages.parked, [workspaceId]: next } } : stages;
}

// ---------- what names a stage on screen ----------

// A stage is drawn as one layer, which must stay the same element for as long
// as the stage lives, or its views would be taken out of the page and put
// back (a frame then loads again). A stage usually goes by its workspace's
// id; one that changes workspace (a draft that got its worktree, the stage
// shown before a repository was known) keeps the key it had.
const stageKeys = new Map<string, string>();

/** The key of a workspace's stage, for the layer that draws it. Stable for as long as the stage lives. */
export function stageKey(workspaceId: string | null): string {
  if (workspaceId === null) return "";
  return stageKeys.get(workspaceId) ?? workspaceId;
}

/** The stage of `from` is `to`'s from now on. */
function carryKey(from: string | null, to: string): void {
  const key = stageKey(from);
  // One stage, one key: whoever had it before no longer shows this stage.
  for (const [id, other] of stageKeys) if (other === key || id === to) stageKeys.delete(id);
  if (key !== to) stageKeys.set(to, key);
}

// ---------- stages that are not on screen with their repository ----------

// A draft's stage is this window's only: it is not saved. While another
// repository is on screen it waits here (by workspace id: a draft's, or the
// worktree's once the draft got one), and goes back when its repository shows.
const stashed = new Map<string, { repo: string; stage: PaneState }>();

/** The repository on screen is about to give way: its drafts' stages are kept for its return. */
function stashDrafts(state: WorkspaceState): void {
  if (!state.repo || state.repo.provisional) return;
  for (const { ws, stage } of stagesOf(state)) {
    const draft = ws === null ? undefined : drafts.find((candidate) => candidate.id === ws);
    if (ws !== null && draft) stashed.set(ws, { repo: draft.repo, stage });
  }
}

const droppedHandlers = new Set<(tabs: Tab[]) => void>();

/**
 * Tabs were dropped with a stage that was not in the store at the time (a
 * draft's, kept while another repository was on screen, when that draft or
 * its repository went). The store's own `panes`/`parked` never showed them
 * going, so whoever ends something with its tab (a shell) hears it here.
 */
export function onTabsDropped(handler: (tabs: Tab[]) => void): () => void {
  droppedHandlers.add(handler);
  return () => {
    droppedHandlers.delete(handler);
  };
}

/** Drops the kept stages whose draft or repository is gone, and says which tabs went. */
function sweepStashed(): void {
  for (const [id, item] of stashed) {
    const alive =
      entries.some((entry) => entry.repo.id === item.repo) &&
      (!isDraftId(id) || drafts.some((draft) => draft.id === id));
    if (alive) continue;
    stashed.delete(id);
    const tabs = tabsOf(item.stage);
    for (const handler of droppedHandlers) handler(tabs);
  }
}

/** The path is known as another repository, or as a workspace of one that is open. */
function remembered(path: string, except: RepoRef): boolean {
  if (entries.some((entry) => samePath(entry.repo.path, path))) return true;
  return openSet().some(
    (candidate) =>
      !samePath(candidate.path, except.path) &&
      (samePath(candidate.path, path) || candidate.recent.some((other) => samePath(other, path))),
  );
}

/** A worktree selected under the open repository before the daemon listed it. */
let phantom: string | null = null;

/** A workspace of just the worktree at `path`, which the daemon has not listed (yet). */
function loneWorkspace(path: string, main: boolean): Workspace {
  const branch = baseName(path);
  return {
    id: path,
    name: branch,
    branch,
    path,
    worktrees: [{ path, branch, main, status: "idle", harness: null, since: null, opener: null }],
    harness: null,
    status: "idle",
    main,
  };
}

function phantomWorkspace(path: string): Workspace {
  return loneWorkspace(path, false);
}

/**
 * Every tab a person would find again: those of the open repository
 * (`everyTab`), of the drafts kept while another repository is on screen, and
 * of the other repositories of this daemon as their layouts were saved.
 */
export function everyKeptTab(state: Stages): Tab[] {
  const tabs = everyTab(state);
  for (const { stage } of stashed.values()) tabs.push(...tabsOf(stage));
  if (windowRole() !== "main") return tabs;
  const mine = `${daemonKey(getDaemon())}|`;
  for (const [key, saved] of Object.entries(load().repos)) {
    if (!key.startsWith(mine) || !saved || typeof saved !== "object") continue;
    const stages =
      saved.stages && typeof saved.stages === "object" ? Object.values(saved.stages) : [saved];
    for (const stage of stages) {
      const clean = sanitizePanes(stage);
      if (clean) tabs.push(...clean.panes.flatMap((pane) => pane.tabs));
    }
  }
  return tabs;
}

/** Every stage of the open repository: the shown one first, then the parked ones. */
function stagesOf(state: Stages): { ws: string | null; stage: PaneState }[] {
  return [
    { ws: state.workspaceId, stage: paneStateOf(state) },
    ...Object.entries(state.parked).map(([ws, stage]) => ({ ws, stage })),
  ];
}

/**
 * The change that selects another workspace of the same repository: the
 * stage on screen is parked under the workspace it belongs to (`keep` false:
 * that workspace is gone, and its stage with it), and the next one's comes
 * out, or the stage a workspace starts with: one agent tab. One change, so
 * nothing ever sees one workspace selected with another's tabs.
 */
function swapStage(
  state: Stages,
  next: string,
  keep = true,
): Partial<Pick<WorkspaceState, keyof PaneState | "parked" | "workspaceId">> {
  if (state.workspaceId === next) return {};
  const parked = { ...state.parked };
  if (keep && state.workspaceId !== null) parked[state.workspaceId] = paneStateOf(state);
  const stage = parked[next];
  delete parked[next];
  return { workspaceId: next, parked, ...(stage ?? initialPanes()) };
}

/** `retarget` over every stage. What nothing changed in keeps its identity. */
function retargetStages(
  state: Pick<WorkspaceState, "panes" | "parked">,
  from: (ws: string) => boolean,
  to: string | null,
): Pick<WorkspaceState, "panes" | "parked"> {
  const each = (panes: Pane[]): Pane[] => {
    const next = panes.map((pane) => retarget(pane, from, to));
    return next.some((pane, index) => pane !== panes[index]) ? next : panes;
  };
  let parked = state.parked;
  for (const [ws, stage] of Object.entries(state.parked)) {
    const panes = each(stage.panes);
    if (panes !== stage.panes) parked = { ...parked, [ws]: { ...stage, panes } };
  }
  return { panes: each(state.panes), parked };
}

function withoutStage(
  parked: Record<string, PaneState>,
  workspaceId: string,
): Record<string, PaneState> {
  if (!(workspaceId in parked)) return parked;
  const { [workspaceId]: _gone, ...rest } = parked;
  return rest;
}

export const useWorkspace = create<WorkspaceState>((set, get) => {
  /** Applies a pure change from `model.ts`. */
  const change = (apply: (state: PaneState) => PaneState) => {
    const before = paneStateOf(get());
    const after = apply(before);
    if (after !== before) set(paneStateOf(after));
  };

  /**
   * Applies a pure change to the stage that `holds` what it is about: the
   * shown one, else a parked one (a hidden terminal still names its tab).
   */
  const changeIn = (
    holds: (stage: PaneState) => boolean,
    apply: (state: PaneState) => PaneState,
  ) => {
    const state = get();
    if (holds(state)) return change(apply);
    for (const [ws, stage] of Object.entries(state.parked)) {
      if (!holds(stage)) continue;
      const after = apply(stage);
      if (after !== stage) set({ parked: { ...state.parked, [ws]: after } });
      return;
    }
  };
  const holdsTab = (tabId: string) => (stage: PaneState) =>
    findTab(stage, (tab) => tab.id === tabId) !== undefined;

  return {
    repo: null,
    repos: [],
    openRepos: [],
    sidebarOpen: load().sidebarOpen ?? true,
    workspaces: [],
    workspaceId: null,
    parked: {},
    trayTab: "files",
    trayOpen: load().trayOpen ?? null,
    trayMenuOpen: false,
    closedTabs: [],
    ...initialPanes(),

    openRepo: (repoId) => {
      const entry = entries.find((candidate) => candidate.repo.id === repoId);
      if (!entry) return;
      // Back in the workspace last used there, when it is one of the open ones.
      const known = openSet().find((candidate) => samePath(candidate.path, entry.repo.path));
      const landing = (known ? landingOf(known, null) : null) ?? workspacesOf(entry)[0]?.path;
      if (!landing) return;
      useShell.getState().setActiveWorktree(landing);
      followWorktree(landing);
    },
    closeRepo: () => {
      const { repo, workspaceId } = get();
      if (repo) {
        dropOpen(
          (candidate) =>
            samePath(candidate.path, repo.path) ||
            // Not confirmed yet: it is the repository this worktree was last selected in.
            (repo.provisional === true &&
              workspaceId !== null &&
              candidate.recent.some((path) => samePath(path, workspaceId))),
        );
      }
      showNextOpen(repo?.provisional ? workspaceId : null);
    },
    leaveRepo: () => {
      useShell.getState().showWelcome();
      followWorktree(null);
    },
    selectWorkspace: (workspaceId) => {
      const workspace = get().workspaces.find((candidate) => candidate.id === workspaceId);
      if (!workspace) return;
      // Said first: a draft shares its path with the main worktree, so the
      // path alone does not say which of the two is meant.
      if (workspace.draft || isDraftId(get().workspaceId)) set(swapStage(get(), workspace.id));
      useShell.getState().setActiveWorktree(workspace.path);
      followWorktree(workspace.path);
      // The agent tab in front is another workspace's own: this one's comes forward.
      const state = get();
      const pane = state.panes.find((candidate) => candidate.id === state.focusedPane);
      const front = pane ? activeTab(pane) : undefined;
      if (!pane || front?.kind !== "agent" || !front.ws) return;
      if (tabWorkspace(state, front)?.id === workspace.id) return;
      const here = pane.tabs.filter(
        (tab) => tab.kind === "agent" && tabWorkspace(state, tab)?.id === workspace.id,
      );
      const next = here.find((tab) => !tab.ws) ?? here[0];
      if (next) get().activateTab(pane.id, next.id);
    },
    setCurrentWorktree: (workspaceId, path) => {
      const workspace = get().workspaces.find((candidate) => candidate.id === workspaceId);
      const worktree = workspace?.draft
        ? undefined
        : workspace?.worktrees.find((candidate) => samePath(candidate.path, path));
      if (!worktree) return;
      makeCurrent(workspaceId, worktree.path);
      refreshWorkspaces();
      const active = useShell.getState().activeWorktree;
      if (
        get().workspaceId === workspaceId &&
        (active === null || !samePath(active, worktree.path))
      ) {
        useShell.getState().setActiveWorktree(worktree.path);
      }
    },
    newDraft: () => {
      const { repo } = get();
      if (!repo || repo.provisional) return null;
      const entry = entries.find((candidate) => candidate.repo.id === repo.id);
      const main = entry ? workspacesOf(entry).find((workspace) => workspace.main) : undefined;
      const base = main?.worktrees.find((worktree) => worktree.main)?.path ?? main?.path;
      if (!entry || base === undefined) return null;
      draftCount += 1;
      const id = `${DRAFT_PREFIX}${draftCount}`;
      drafts = [...drafts, { id, repo: repo.id, base, chats: [] }];
      set({ workspaces: shownWorkspaces(entry) });
      get().selectWorkspace(id);
      // The agent tab its stage starts with follows the selection: in a draft it is an empty chat.
      get().openTab("agent");
      return id;
    },
    noteDraftChat: (draftId, chatId) => {
      const draft = drafts.find((candidate) => candidate.id === draftId);
      if (!draft || draft.chats.includes(chatId)) return;
      drafts = drafts.map((candidate) =>
        candidate === draft ? { ...draft, chats: [...draft.chats, chatId] } : candidate,
      );
      refreshWorkspaces();
    },
    discardDraft: (draftId) => {
      const draft = drafts.find((candidate) => candidate.id === draftId);
      if (!draft) return;
      const selected = get().workspaceId === draftId;
      drafts = drafts.filter((candidate) => candidate !== draft);
      for (const chat of draft.chats) announced.delete(chat);
      if (get().repo?.id !== draft.repo) {
        // Its repository is not on screen: its stage waits beside the store.
        sweepStashed();
        refreshWorkspaces();
        return;
      }
      const kept = retargetStages(get(), (ws) => ws === draftId, null);
      const base: Stages = { ...stagesPart(get()), ...kept };
      // What was open in the draft is not lost with it: a draft stands on the
      // main worktree, so its terminals, pages and files go to that workspace.
      // An agent tab nobody asked anything in is all that is dropped.
      const own = selected ? paneStateOf(base) : base.parked[draftId];
      const moving = own ? tabsOf(own).filter((tab) => !emptyAgent(tab)) : [];
      const main = get().workspaces.find((workspace) => workspace.main)?.id ?? draft.base;
      let next: Stages;
      let landing: string | null = null;
      if (selected) {
        const known = openSet().find((candidate) =>
          samePath(candidate.path, get().repo?.path ?? ""),
        );
        landing = (known ? landingOf(known, null) : null) ?? draft.base;
        const entry = entries.find((candidate) => candidate.repo.id === draft.repo);
        const landingId = (entry ? shownIdOf(entry, landing) : null) ?? landing;
        next = { ...base, ...swapStage(base, landingId, false) };
      } else {
        next = { ...base, parked: withoutStage(base.parked, draftId) };
      }
      // One change: the tabs are never in no stage at all.
      set(putTabs(next, main, moving));
      refreshWorkspaces();
      if (landing === null) return;
      useShell.getState().setActiveWorktree(landing);
      followWorktree(landing);
    },
    resolveDraft: (draftId, path) => {
      const draft = drafts.find((candidate) => candidate.id === draftId);
      return draft !== undefined && settleDraft(draft, path);
    },
    toggleSidebar: () => {
      if (get().repo) get().setSidebarOpen(!get().sidebarOpen);
    },
    setSidebarOpen: (sidebarOpen) => {
      if (get().sidebarOpen === sidebarOpen) return;
      set({ sidebarOpen });
      save((saved) => {
        saved.sidebarOpen = sidebarOpen;
      });
    },

    openTab: (kind, options) =>
      change((state) => openTab(state, kind, options, newTabRoot(options?.ws ?? null))),
    closeTab: (paneId, tabId, force = false) => {
      // The tab may be in a parked stage: another workspace's row or command closed it.
      const holds = (stage: PaneState) =>
        stage.panes.some(
          (pane) => pane.id === paneId && pane.tabs.some((candidate) => candidate.id === tabId),
        );
      const home = stagesOf(get()).find(({ stage }) => holds(stage));
      if (!home) return;
      if (!force) {
        const tab = findTab(home.stage, (candidate) => candidate.id === tabId)?.tab;
        const guard = tab && closeGuards.get(tab.kind);
        if (tab && guard && !guard(tab, paneId)) return;
      }
      const closed = closedTabOf(home.stage, paneId, tabId);
      changeIn(holds, (state) => closeTab(state, paneId, tabId, home.ws));
      if (closed && !findTabAnywhere(get(), (candidate) => candidate.id === tabId)) {
        const repo = get().repo?.id ?? null;
        set({
          closedTabs: [...get().closedTabs, { ...closed, repo, ws: home.ws }].slice(-CLOSED_MAX),
        });
      }
    },
    closeOtherTabs: (paneId, tabId) => {
      const pane = get().panes.find((candidate) => candidate.id === paneId);
      if (!pane?.tabs.some((tab) => tab.id === tabId)) return;
      for (const tab of pane.tabs) if (tab.id !== tabId) get().closeTab(paneId, tab.id);
    },
    closeAllTabs: () => {
      for (const pane of get().panes) {
        for (const tab of pane.tabs) get().closeTab(pane.id, tab.id);
      }
    },
    reopenClosedTab: () => {
      const repo = get().repo?.id ?? null;
      const ws = get().workspaceId;
      const closedTabs = get().closedTabs;
      const closed = [...closedTabs]
        .reverse()
        .find((candidate) => candidate.repo === repo && candidate.ws === ws);
      if (!closed) return;
      set({ closedTabs: closedTabs.filter((candidate) => candidate !== closed) });
      // The workspace it was pinned to may be gone since: it then follows the selection.
      const entry = entries.find((candidate) => candidate.repo.id === repo);
      const back = { ...closed, tab: repinTab(closed.tab, entry) };
      change((state) => reopenTab(state, back));
    },
    cycleTab: (delta) => change((state) => cycleTab(state, delta)),
    cyclePane: (delta) => change((state) => cyclePane(state, delta)),
    updateTab: (tabId, patch) =>
      changeIn(holdsTab(tabId), (state) => patchTab(state, tabId, patch)),
    renameTab: (tabId, name) => changeIn(holdsTab(tabId), (state) => nameTab(state, tabId, name)),
    activateTab: (paneId, tabId) => change((state) => activateTab(state, paneId, tabId)),
    moveTab: (tabId, toPaneId, index) => change((state) => moveTab(state, tabId, toPaneId, index)),
    splitPane: (targetPaneId, side, tabId) =>
      change((state) => splitPane(state, targetPaneId, side, tabId)),
    setSplitRatio: (splitId, ratio) => change((state) => setSplitRatio(state, splitId, ratio)),
    setTabDirty: (tabId, dirty) =>
      changeIn(holdsTab(tabId), (state) => setTabDirty(state, tabId, dirty)),
    focusPane: (paneId) => change((state) => focusPane(state, paneId)),
    setLayout: (layout) =>
      change((state) => setLayout(state, layout, { workspaceId: get().workspaceId })),
    setTrayTab: (trayTab) => set({ trayTab }),
    setTrayMenuOpen: (trayMenuOpen) => {
      if (get().trayMenuOpen !== trayMenuOpen) set({ trayMenuOpen });
    },
    setTrayOpen: (trayOpen) => {
      if (get().trayOpen === trayOpen) return;
      set({ trayOpen });
      save((saved) => {
        if (trayOpen === null) delete saved.trayOpen;
        else saved.trayOpen = trayOpen;
      });
    },

    setWorkspaceStatus: (workspaceId, status) => {
      const next = { ...statusOverrides };
      if (status === null) delete next[workspaceId];
      else next[workspaceId] = status;
      statusOverrides = next;
      refreshWorkspaces();
    },
    syncDaemon: (nextEntries, nextSessions, fresh = true) => {
      if (nextEntries) entries = nextEntries;
      if (nextSessions) sessions = nextSessions;
      const repos = entries.map((entry): RepoRef => ({ ...entry.repo }));
      if (!sameRepos(repos, get().repos)) set({ repos });
      const before = get().workspaceId;
      if (nextEntries) {
        listKnown = true;
        // A draft goes with its repository.
        if (drafts.some((draft) => !entries.some((entry) => entry.repo.id === draft.repo))) {
          drafts = drafts.filter((draft) => entries.some((entry) => entry.repo.id === draft.repo));
        }
        // What the daemon no longer lists is not open, nor a workspace to go back to.
        pruneOpen();
        if (fresh) forgetGone();
        // Stages kept under a worktree's path go to the workspace that holds it now.
        rekeyStages();
        const { repo, workspaceId } = get();
        const active = useShell.getState().activeWorktree;
        if (windowRole() === "pop-out") {
          // What shows when something is gone is the first window's to say
          // (the Worktrees pop-out feeds its list in here too).
        } else if (repo && !repo.provisional) {
          const entry = entries.find((candidate) => candidate.repo.id === repo.id);
          if (!entry) {
            // The open repository was removed: on to another open one, else welcome.
            showNextOpen();
          } else if (entry.error === null) {
            const listed = workspacesOf(entry);
            const main = listed[0];
            if (!main) {
              // Its last workspace is gone: nothing of it is left to show.
              dropOpen((candidate) => samePath(candidate.path, repo.path));
              showNextOpen();
            } else if (
              fresh &&
              !selectedDraft() &&
              !listed.some((workspace) => workspace.id === workspaceId) &&
              // A worktree not listed yet may be in a repository that cannot be read just now.
              (workspaceId !== phantom || entries.every((other) => other.error === null)) &&
              // Listed after all, in another repository: that one shows (below).
              (workspaceId === null || (entryOf(workspaceId) ?? entry).repo.id === repo.id)
            ) {
              // The selected worktree was removed: the workspace used before it, else main.
              const known = openSet().find((candidate) => samePath(candidate.path, repo.path));
              useShell
                .getState()
                .setActiveWorktree((known ? landingOf(known, null) : null) ?? main.path);
            } else if (fresh && active !== null && !isWorkspace(active) && !selectedDraft()) {
              // The selected workspace is still there, without the worktree that was
              // current in it: another of its worktrees is.
              const selected = listed.find((workspace) => workspace.id === workspaceId);
              if (selected && !samePath(selected.path, active)) {
                useShell.getState().setActiveWorktree(selected.path);
              }
            }
          }
        } else if (
          repo &&
          fresh &&
          active !== null &&
          !entryOf(active) &&
          // A repository that cannot be read just now may be the one that holds it.
          entries.every((entry) => entry.error === null)
        ) {
          // A worktree nobody lists (remembered from the last launch, then
          // removed): it has no repository to stand in for.
          showNextOpen(active);
        }
      }
      resolveDrafts();
      followWorktree(useShell.getState().activeWorktree);
      if (nextEntries && fresh) repinShown();
      refreshWorkspaces();
      // A list from before the selection cannot say a worktree is gone.
      if (nextEntries && fresh) pruneParked(before);
      if (nextEntries) sweepStashed();
    },
    syncChats: (nextChats) => {
      const since: Record<string, number> = {};
      const rested: Record<string, number> = {};
      for (const chat of nextChats) {
        if (
          chat.status === "working" ||
          chat.status === "needs" ||
          chat.still_working ||
          chat.pending.length > 0
        ) {
          since[chat.id] = chatSince[chat.id] ?? chat.updated_at_ms;
        } else {
          // Kept from when it was first seen resting: `updated_at_ms` moves
          // on for other reasons (a new title, someone looked at it).
          rested[chat.id] = chatRested[chat.id] ?? chat.updated_at_ms;
        }
      }
      chats = nextChats;
      chatSince = since;
      chatRested = rested;
      resolveDrafts();
      refreshWorkspaces();
    },
    agentMoved: (kind, id, home) => {
      const move = <T extends AgentPlace>(list: T[]): T[] =>
        list.some((agent) => agent.id === id && !samePath(agent.home || agent.worktree, home))
          ? list.map((agent) => (agent.id === id ? { ...agent, home } : agent))
          : list;
      if (kind === "chat") chats = move(chats);
      else sessions = move(sessions);
      resolveDrafts();
      refreshWorkspaces();
    },
    pinWorkspace: (id, pinned) =>
      rearrange((list, arrangement) => pin(list, arrangement, id, pinned)),
    placeWorkspace: (id, beforeId) =>
      rearrange((list, arrangement) => place(list, arrangement, id, beforeId)),
    moveTabToWorkspace: (tabId, workspaceId, options) => {
      const state = get();
      const hit = findTabAnywhere(state, (tab) => tab.id === tabId);
      if (!hit || hit.ws === null || hit.ws === workspaceId) return false;
      // In the other workspace it works in that one's current worktree, unless it is to stay where it works.
      const { wt: _wt, ...rest } = hit.tab;
      const root = options?.keepRoot
        ? (tabRoot(state, hit.tab) ?? newTabRoot(workspaceId))
        : newTabRoot(workspaceId);
      const kept: Tab = root === undefined ? rest : { ...rest, wt: root };
      const tab: Tab = typeof kept.ws === "string" ? { ...kept, ws: workspaceId } : kept;
      const shown = hit.ws === state.workspaceId;
      const source = shown ? paneStateOf(state) : state.parked[hit.ws];
      if (!source) return false;
      // Out of its stage as if closed, but not remembered as closed: it lives on.
      const left = closeTab(source, hit.pane.id, tabId, hit.ws);
      let next: Stages = shown
        ? { ...stagesPart(state), ...left }
        : { ...stagesPart(state), parked: { ...state.parked, [hit.ws]: left } };
      const target =
        workspaceId === next.workspaceId ? paneStateOf(next) : next.parked[workspaceId];
      const untouched = target && tabsOf(target).length === 1 && tabsOf(target).every(emptyAgent);
      if (target && untouched) {
        // A stage that only holds what every stage starts with: the tab takes its place.
        const stage = stageOfTabs([tab]);
        if (stage) {
          next =
            workspaceId === next.workspaceId
              ? { ...next, ...stage }
              : { ...next, parked: { ...next.parked, [workspaceId]: stage } };
        }
      } else {
        next = putTabs(next, workspaceId, [tab]);
      }
      set(next);
      return true;
    },
    syncOpeners: (spawned) => {
      openers = spawned;
      refreshWorkspaces();
    },
  };
});

// ---------- the open repositories ----------

// Which repositories are open, most recently used first, and in what order
// each one's workspaces were last selected. The store's `openRepos` is the
// list of their paths.
let openList: OpenRepo[] = [];
/** Key of the daemon `openList` belongs to. Null: not read yet. */
let openKey: string | null = null;
/** The daemon has listed its repositories since the window last changed daemon. */
let listKnown = false;

/** The open repositories of the daemon the window talks to now. */
function openSet(): OpenRepo[] {
  const key = daemonKey(getDaemon());
  if (key !== openKey) {
    openKey = key;
    // Another window of the app starts with none, as it starts with no worktree.
    openList = windowRole() === "main" ? (load().open[key] ?? []) : [];
    publishOpen();
  }
  return openList;
}

function publishOpen(): void {
  const paths = openList.map((candidate) => candidate.path);
  const shown = useWorkspace.getState().openRepos;
  if (paths.length !== shown.length || paths.some((path, index) => path !== shown[index])) {
    useWorkspace.setState({ openRepos: paths });
  }
}

function setOpen(next: OpenRepo[]): void {
  const key = openKey ?? daemonKey(getDaemon());
  openKey = key;
  openList = next;
  publishOpen();
  save((saved) => {
    if (next.length > 0) saved.open[key] = next;
    else delete saved.open[key];
  });
}

/** A repository is on screen in one of its workspaces: both become the most recently used. */
function touch(repo: RepoRef, workspace: string): void {
  const set = openSet();
  const at = set.findIndex((candidate) => samePath(candidate.path, repo.path));
  const before = at === -1 ? undefined : set[at];
  const recent = [
    workspace,
    ...(before?.recent ?? []).filter((path) => !samePath(path, workspace)),
  ].slice(0, RECENT_MAX);
  if (
    at === 0 &&
    before &&
    before.recent.length === recent.length &&
    before.recent.every((path, index) => path === recent[index])
  ) {
    return;
  }
  setOpen([{ path: repo.path, recent }, ...set.filter((_, index) => index !== at)]);
}

function dropOpen(gone: (candidate: OpenRepo) => boolean): void {
  const set = openSet();
  const next = set.filter((candidate) => !gone(candidate));
  if (next.length !== set.length) setOpen(next);
}

/** The paths of the repositories open in this window, on the daemon it talks to now. */
export const openRepoPaths = (): string[] => openSet().map((candidate) => candidate.path);

/** A phone forgets where it was in repositories that are no longer open on the computer. */
export function keepOpen(paths: readonly string[]): void {
  const shown = useWorkspace.getState().repo?.path;
  dropOpen(
    (candidate) =>
      !(shown !== undefined && samePath(candidate.path, shown)) &&
      !paths.some((path) => samePath(path, candidate.path)),
  );
}

/** Drops what the daemon's list no longer holds: repositories, and workspaces to go back to. */
function pruneOpen(): void {
  const set = openSet();
  const next: OpenRepo[] = [];
  let changed = false;
  for (const candidate of set) {
    const entry = entries.find((other) => samePath(other.repo.path, candidate.path));
    if (!entry) {
      changed = true;
      continue;
    }
    // A repository that cannot be read just now keeps what it had.
    const recent =
      entry.error === null
        ? candidate.recent.filter((path) => listedIn(entry, path))
        : candidate.recent;
    if (recent.length === candidate.recent.length) next.push(candidate);
    else {
      changed = true;
      next.push({ ...candidate, recent });
    }
  }
  if (changed) setOpen(next);
}

/**
 * Where an open repository is shown: the workspace last selected there that
 * still exists, else its main worktree. Null when nothing of it can be shown.
 * `except` is a worktree known to be gone, whatever the last list says.
 */
function landingOf(candidate: OpenRepo, except: string | null): string | null {
  const gone = (path: string) => except !== null && samePath(path, except);
  const entry = entries.find((other) => samePath(other.repo.path, candidate.path));
  if (!entry && listKnown) return null;
  if (!entry || entry.error !== null) {
    // Not listed yet (or unreadable): as remembered, to be confirmed by the list.
    return [...candidate.recent, candidate.path].find((path) => !gone(path)) ?? null;
  }
  const listed = workspacesOf(entry).flatMap((workspace) =>
    // The current worktree first: where the workspace is shown without a choice.
    [workspace.path, ...workspace.worktrees.map((worktree) => worktree.path)].filter(
      (path) => !gone(path),
    ),
  );
  for (const path of candidate.recent) {
    const worktree = listed.find((other) => samePath(other, path));
    if (worktree !== undefined) return worktree;
  }
  return listed[0] ?? null;
}

/**
 * Shows the most recently used open workspace: of each open repository in
 * turn, the workspace last selected there. The welcome screen when no
 * repository is open. `except`: a worktree that is gone.
 */
function showNextOpen(except: string | null = null): void {
  // A pop-out follows its window: it has no open repositories of its own to go to.
  if (windowRole() === "pop-out") return;
  for (const candidate of openSet()) {
    const path = landingOf(candidate, except);
    if (path === null) continue;
    // Through `useShell`, so pop-outs follow and the next launch starts here.
    useShell.getState().setActiveWorktree(path);
    followWorktree(path);
    return;
  }
  // Not restored at the next launch either: nothing is open.
  useShell.getState().showWelcome();
  followWorktree(null);
}

/**
 * A worktree is gone (removed here, or no longer listed), before the workspace
 * store has heard: nothing goes back to it, and if it is the one on screen the
 * workspace used before it shows (else another open repository, else welcome).
 * A pop-out leaves that to the window it follows.
 */
export function leaveWorktree(path: string): void {
  if (windowRole() === "pop-out") return;
  const set = openSet();
  const next = set.map((candidate) =>
    candidate.recent.some((other) => samePath(other, path))
      ? { ...candidate, recent: candidate.recent.filter((other) => !samePath(other, path)) }
      : candidate,
  );
  if (next.some((candidate, index) => candidate !== set[index])) setOpen(next);
  const selected = selectWorkspace(useWorkspace.getState());
  forgetWorktree(path);
  const active = useShell.getState().activeWorktree;
  if (active === null || !samePath(active, path)) return;
  // Another worktree of the same workspace takes its place, else the workspace used before.
  const other = selected?.draft
    ? undefined
    : selected?.worktrees.find((worktree) => !samePath(worktree.path, path));
  if (other) useShell.getState().setActiveWorktree(other.path);
  else showNextOpen(path);
}

/** Nothing of the window goes on pointing at a worktree that is gone. */
function forgetWorktree(path: string): void {
  // A workspace that has nothing but this worktree goes with it.
  const lonely = new Set<string>();
  for (const entry of entries) {
    for (const group of groupsOf(entry)) {
      if (group.worktrees.every((worktree) => samePath(worktree.path, path))) lonely.add(group.id);
    }
  }
  const gone = (other: string) => samePath(other, path) || lonely.has(other);
  for (const [id, current] of currents) if (samePath(current, path)) currents.delete(id);
  if (Object.keys(statusOverrides).some(gone)) {
    statusOverrides = Object.fromEntries(
      Object.entries(statusOverrides).filter(([key]) => !gone(key)),
    );
  }
  for (const [chat, home] of born) if (gone(home)) born.delete(chat);
  // In every stage: a parked tab is pinned like any other.
  const unpin = (panes: Pane[]): Pane[] => {
    if (
      !panes.some((pane) => pane.tabs.some((tab) => typeof tab.ws === "string" && gone(tab.ws)))
    ) {
      return panes;
    }
    return panes.map((pane) => ({
      ...pane,
      tabs: pane.tabs.map((tab) => {
        if (typeof tab.ws !== "string" || !gone(tab.ws)) return tab;
        const { ws: _ws, ref: _ref, ...rest } = tab;
        return rest;
      }),
    }));
  };
  const state = useWorkspace.getState();
  let parked = state.parked;
  for (const [ws, stage] of Object.entries(state.parked)) {
    const panes = unpin(stage.panes);
    if (panes !== stage.panes) parked = { ...parked, [ws]: { ...stage, panes } };
  }
  const panes = unpin(state.panes);
  if (panes !== state.panes || parked !== state.parked) useWorkspace.setState({ panes, parked });
}

/**
 * After a list that can say what is gone: forgets what was kept by the path
 * of a worktree no repository lists any more. Nothing is forgotten while a
 * repository cannot be read: it may be the one that holds the worktree.
 */
function forgetGone(): void {
  if (entries.some((entry) => entry.error !== null)) return;
  const listed = (path: string) => entries.some((entry) => listedIn(entry, path));
  const kept = (key: string) =>
    isDraftId(key) ||
    listed(key) ||
    entries.some((entry) => groupsOf(entry).some((group) => group.id === key));
  if (Object.keys(statusOverrides).some((key) => !kept(key))) {
    statusOverrides = Object.fromEntries(
      Object.entries(statusOverrides).filter(([key]) => kept(key)),
    );
  }
  for (const [chat, home] of born) if (!listed(home)) born.delete(chat);
}

/** The tabs on screen let go of the workspaces the open repository no longer has. */
function repinShown(): void {
  if (windowRole() === "pop-out") return;
  const { repo, panes } = useWorkspace.getState();
  if (!repo || repo.provisional) return;
  const entry = entries.find((candidate) => candidate.repo.id === repo.id);
  if (!entry) return;
  // Every stage, not only the one on screen: a parked tab is pinned like any other.
  let parked = useWorkspace.getState().parked;
  for (const [ws, stage] of Object.entries(parked)) {
    const kept = repin(stage.panes, entry);
    if (kept !== stage.panes) parked = { ...parked, [ws]: { ...stage, panes: kept } };
  }
  const next = repin(panes, entry);
  if (next !== panes || parked !== useWorkspace.getState().parked) {
    useWorkspace.setState({ panes: next, parked });
  }
}

/**
 * A draft got its worktree: its row becomes that workspace, its tabs and its
 * chats go with it, and it stays selected if it was. False when the daemon's
 * list does not hold `path` as a workspace of the draft's repository.
 */
function settleDraft(draft: Draft, path: string): boolean {
  const { getState: get, setState: set } = useWorkspace;
  const entry = entryOf(path);
  if (!entry || entry.repo.id !== draft.repo) return false;
  // The worktree as listed, and the workspace that holds it: the one the draft becomes.
  const worktree = entry.worktrees.find((other) => isShown(other) && samePath(other.path, path));
  const id = worktree ? shownIdOf(entry, worktree.path) : null;
  if (!worktree || id === null) return false;
  const selected = get().workspaceId === draft.id;
  drafts = drafts.filter((candidate) => candidate !== draft);
  became.set(draft.id, id);
  for (const chat of draft.chats) {
    born.set(chat, worktree.path);
    bornBase.set(chat, draft.base);
    announced.delete(chat);
  }
  // The draft's work is in that worktree: it is the workspace's current one.
  makeCurrent(id, worktree.path);
  const draftId = draft.id;
  const moved = retargetStages(get(), (ws) => ws === draftId, id);
  const base: Stages = { ...stagesPart(get()), ...moved };
  // The draft's stage is the new workspace's. If that workspace already
  // has one (someone looked at the worktree first), the two become one:
  // nothing that was open in either is dropped but an untouched agent tab.
  let next: Stages = base;
  const kept = stashed.get(draftId);
  if (kept) {
    // Its repository is not on screen: the stage waits under the worktree's id.
    stashed.delete(draftId);
    const other = stashed.get(id);
    const own: PaneState = {
      ...kept.stage,
      panes: kept.stage.panes.map((pane) => retarget(pane, (ws) => ws === draftId, id)),
    };
    const stage = other ? adoptTabs(other.stage, tabsOf(own)) : own;
    stashed.set(id, { repo: kept.repo, stage });
  } else if (selected) {
    const other = base.parked[id];
    next = { ...base, workspaceId: id, parked: withoutStage(base.parked, id) };
    if (other) {
      next = putTabs(
        next,
        id,
        tabsOf(other).filter((tab) => !emptyAgent(tab)),
      );
    }
    carryKey(draftId, id);
  } else {
    const stage = base.parked[draftId];
    next = { ...base, parked: withoutStage(base.parked, draftId) };
    if (stage && (next.workspaceId === id || id in next.parked)) {
      next = putTabs(next, id, tabsOf(stage));
    } else if (stage) {
      next = { ...next, parked: { ...next.parked, [id]: stage } };
      carryKey(draftId, id);
    }
  }
  const closedTabs = get().closedTabs;
  const { workspaceId: _selected, ...stages } = next;
  set({
    ...stages,
    ...(closedTabs.some((closed) => closed.ws === draftId)
      ? {
          closedTabs: closedTabs.map((closed) =>
            closed.ws === draftId ? { ...closed, ws: id } : closed,
          ),
        }
      : {}),
    // The same change as the row's: a tab never sees the draft gone and nothing in its place.
    ...(get().repo?.id === entry.repo.id ? { workspaces: shownWorkspaces(entry) } : {}),
    ...(selected ? { workspaceId: id } : {}),
  });
  if (selected) {
    useShell.getState().setActiveWorktree(worktree.path);
    followWorktree(worktree.path);
  }
  return true;
}

/**
 * Drafts follow what the daemon's lists say, not only the event that
 * announces a worktree (which can be missed, or come before the list holds
 * the worktree as a workspace): a draft whose chat has a worktree of its own
 * becomes that workspace as soon as it is listed and shown. That worktree is
 * the chat's `home` when the daemon says one, else the first worktree the
 * chat created.
 */
function resolveDrafts(): void {
  for (const draft of [...drafts]) {
    const entry = entries.find((candidate) => candidate.repo.id === draft.repo);
    if (!entry || entry.error !== null) continue;
    for (const id of draft.chats) {
      const chat = chats.find((candidate) => candidate.id === id);
      let own = announced.get(id);
      if (own === undefined && chat?.home === undefined) {
        own = chat?.spawned?.find((path) => listedIn(entry, path));
      } else if (own === undefined && chat?.home !== undefined) {
        if (!samePath(chat.home, draft.base)) own = chat.home;
      }
      if (own !== undefined && listedIn(entry, own) && settleDraft(draft, own)) break;
    }
  }
}

/**
 * The daemon lists this worktree as a workspace of some repository: listed,
 * and not kept out of the app (`shown: false`). `describeWorktree` answers
 * for every listed worktree, hidden or not.
 */
export function isWorkspace(path: string): boolean {
  return entries.some((entry) => listedIn(entry, path));
}

/**
 * A repository was removed from the daemon: it is no longer open, and if one
 * of its worktrees (`worktrees`) is on screen another open repository shows.
 */
export function leaveRepo(path: string, worktrees: string[] = []): void {
  if (windowRole() === "pop-out") return;
  dropOpen((candidate) => samePath(candidate.path, path));
  const active = useShell.getState().activeWorktree;
  if (active !== null && [path, ...worktrees].some((other) => samePath(other, active))) {
    showNextOpen();
  }
}

/**
 * Drops the parked stages of workspaces the open repository no longer has:
 * a worktree the daemon's list no longer holds at all (one git calls
 * prunable is still held: its tabs wait), or a draft that is gone.
 * Tabs with unsaved changes are not dropped with their workspace: they go to
 * the one on screen, where the editor says what became of the file and offers
 * the text. `left` is the workspace that was selected before this list: if it
 * is the one that went, the unsaved tab the person was on stays in front.
 */
function pruneParked(left: string | null): void {
  const { repo, parked } = useWorkspace.getState();
  if (!repo || repo.provisional) return;
  const entry = entries.find((candidate) => candidate.repo.id === repo.id);
  if (!entry || entry.error !== null) return;
  if (phantom !== null) phantom = null;
  const kept = Object.fromEntries(
    Object.entries(parked).filter(([id]) =>
      isDraftId(id) ? drafts.some((draft) => draft.id === id) : holdsWorkspace(entry, id),
    ),
  );
  if (Object.keys(kept).length === Object.keys(parked).length) return;
  let next: Stages = { ...stagesPart(useWorkspace.getState()), parked: kept };
  for (const [id, stage] of Object.entries(parked)) {
    if (kept[id] || next.workspaceId === null) continue;
    // Its worktree is gone: here it is only a tab with text to rescue.
    const unsaved = tabsOf(stage)
      .filter((tab) => tab.dirty)
      .map(({ wt: _wt, ws: _ws, ...tab }): Tab => tab);
    next = putTabs(next, next.workspaceId, unsaved);
    const front = id === left ? focusedTab(stage)?.id : undefined;
    if (unsaved.some((tab) => tab.id === front)) {
      next = { ...next, ...activateTab(next, next.focusedPane, front ?? "") };
    }
  }
  // One change: a tab that is kept is never in no stage at all, which would close it.
  useWorkspace.setState(next);
}

/**
 * The worktree a tab opened now works in: the current worktree of the
 * workspace it is pinned to (`ws`), else of the selected one. None in a
 * draft, which has no worktree: its tabs get the one it becomes.
 */
function newTabRoot(ws: string | null): string | undefined {
  const state = useWorkspace.getState();
  const id = ws ?? state.workspaceId;
  const workspace = state.workspaces.find((candidate) => candidate.id === id);
  return workspace && !workspace.draft ? workspace.path : undefined;
}

/**
 * The open repository's stages that are kept under a worktree's path (shown
 * before the daemon grouped its worktrees, or before it said where a new one
 * went) go to the workspace that holds that worktree now; their tabs stay in
 * it. Two stages of one workspace become one, as when a draft resolves.
 */
function rekeyStages(): void {
  const { getState: get, setState: set } = useWorkspace;
  const { repo } = get();
  if (!repo || repo.provisional) return;
  const entry = entries.find((candidate) => candidate.repo.id === repo.id);
  if (!entry || entry.error !== null || !Array.isArray(entry.workspaces)) return;
  const nowOf = (key: string) => (isDraftId(key) || key === phantom ? key : ownerOf(entry, key));
  let next: Stages = stagesPart(get());
  const moves = new Map<string, string>();
  const selected = next.workspaceId;
  if (selected !== null && nowOf(selected) !== selected) {
    const id = nowOf(selected);
    moves.set(selected, id);
    const other = next.parked[id];
    next = {
      ...next,
      ...pinWorktree(paneStateOf(next), selected),
      workspaceId: id,
      parked: withoutStage(next.parked, id),
    };
    if (other)
      next = putTabs(
        next,
        id,
        tabsOf(other).filter((tab) => !emptyAgent(tab)),
      );
    carryKey(selected, id);
  }
  for (const [key, stage] of Object.entries(next.parked)) {
    const id = nowOf(key);
    if (id === key) continue;
    moves.set(key, id);
    const own = pinWorktree(stage, key);
    const parked = withoutStage(next.parked, key);
    if (id === next.workspaceId || id in parked) {
      next = putTabs({ ...next, parked }, id, tabsOf(own));
    } else {
      next = { ...next, parked: { ...parked, [id]: own } };
      carryKey(key, id);
    }
  }
  if (moves.size === 0) return;
  const closedTabs = get().closedTabs;
  set({
    ...next,
    ...(closedTabs.some((closed) => closed.ws !== null && moves.has(closed.ws))
      ? {
          closedTabs: closedTabs.map((closed) => {
            const to = closed.ws === null ? undefined : moves.get(closed.ws);
            return to === undefined ? closed : { ...closed, ws: to };
          }),
        }
      : {}),
  });
}

/** Recomputes the open repository's workspaces from what the daemon last said. */
function refreshWorkspaces(): void {
  const { repo, workspaces } = useWorkspace.getState();
  if (!repo || repo.provisional) return;
  const entry = entries.find((candidate) => candidate.repo.id === repo.id);
  if (!entry || entry.error !== null) return;
  let next = shownWorkspaces(entry);
  if (phantom !== null) {
    const path = phantom;
    // Listed now (here or in another repository): it is a workspace like any other.
    if (entryOf(path)) phantom = null;
    else if (!next.some((workspace) => samePath(workspace.id, path))) {
      next = [...next, phantomWorkspace(path)];
    }
  }
  if (!sameWorkspaces(next, workspaces)) useWorkspace.setState({ workspaces: next });
}

/**
 * Brings the store in line with the active worktree: which repository is
 * open and which workspace is selected. A path the daemon has not listed
 * (yet) opens a provisional repository holding just that worktree.
 */
function followWorktree(path: string | null): void {
  const state = useWorkspace.getState();
  if (path === null) {
    if (state.repo !== null) {
      stashDrafts(state);
      useWorkspace.setState({ repo: null, workspaces: [], workspaceId: null, parked: {} });
    }
    return;
  }
  // A selected draft stands on the main worktree's path: that path is the
  // draft's while it is selected (`selectWorkspace` says when it is not).
  const draft = selectedDraft();
  if (draft && samePath(draft.base, path)) return;
  const entry = entryOf(path);
  if (entry) {
    // The worktree as listed, and the workspace that holds it, which it becomes current in.
    const listed = entry.worktrees.find((worktree) => samePath(worktree.path, path))?.path ?? path;
    const held = shownIdOf(entry, listed);
    if (held !== null) makeCurrent(held, listed);
    const workspaceId = held ?? path;
    touch(entry.repo, held === null ? path : listed);
    if (state.repo?.id === entry.repo.id && !state.repo.provisional) {
      // Another workspace of the repository on screen: its own stage shows.
      const now = useWorkspace.getState();
      if (now.workspaceId !== workspaceId) useWorkspace.setState(swapStage(now, workspaceId));
      // Its current worktree may be another one now.
      refreshWorkspaces();
      return;
    }
    const repo: RepoRef = { ...entry.repo };
    // The stage on screen stays when it is this very worktree's: a repository
    // that stood in for it (provisional) turned out real, or the worktree was
    // selected under another repository before the daemon had listed it.
    const same = state.workspaceId !== null && samePath(state.workspaceId, workspaceId);
    const keeps = state.repo !== null && (state.repo.provisional === true || same);
    if (keeps && same && phantom !== null && samePath(phantom, workspaceId)) phantom = null;
    stashDrafts(state);
    const saved = restore(repo, workspaceId, entry);
    for (const [id, current] of Object.entries(saved?.current ?? {})) {
      if (!currents.has(id)) currents.set(id, current);
    }
    let stage = saved?.stage ?? null;
    // Its tabs with no worktree of their own were in the one current when it was left.
    const left = saved?.current[workspaceId];
    if (stage && left !== undefined && !samePath(left, listed)) stage = pinWorktree(stage, left);
    let parked = saved?.parked ?? {};
    // Its drafts' stages waited while another repository was on screen.
    for (const [id, item] of stashed) {
      if (item.repo !== repo.id) continue;
      stashed.delete(id);
      if (id === workspaceId) {
        stage = stage ? adoptTabs(stage, tabsOf(item.stage)) : item.stage;
      } else {
        const other = parked[id];
        parked = { ...parked, [id]: other ? adoptTabs(other, tabsOf(item.stage)) : item.stage };
      }
    }
    if (!stage && keeps) carryKey(state.workspaceId, workspaceId);
    useWorkspace.setState({
      repo,
      workspaces: shownWorkspaces(entry),
      workspaceId,
      parked,
      ...(saved ? { trayTab: saved.trayTab } : {}),
      // Unless a stage is remembered for this workspace.
      ...(stage ?? (keeps ? {} : initialPanes())),
    });
    return;
  }
  const known =
    state.workspaces.find((workspace) => samePath(workspace.id, path)) ??
    workspaceOfPath(path, state.workspaces);
  if (known) {
    if (state.workspaceId !== known.id) useWorkspace.setState(swapStage(state, known.id));
    return;
  }
  if (state.repo && !state.repo.provisional && !remembered(path, state.repo)) {
    // A worktree the daemon has not listed yet (just created, or this window
    // heard of it first), selected while a repository is open: it shows as one
    // more workspace of that repository until the list says where it belongs.
    // The repository and every stage stay as they are.
    phantom = path;
    useWorkspace.setState({
      workspaces: [...state.workspaces, phantomWorkspace(path)],
      ...swapStage(state, path),
    });
    return;
  }
  const name = baseName(path);
  if (state.repo === null) carryKey(null, path);
  useWorkspace.setState({
    repo: { id: `path:${path}`, name, path, provisional: true },
    workspaces: [loneWorkspace(path, true)],
    workspaceId: path,
    parked: {},
    ...(state.repo === null ? {} : initialPanes()),
  });
}

// ---------- derived ----------

/** One pane holding one tab: drawn with no tab strip. */
export const selectSolo = (state: WorkspaceState): boolean => isSolo(state);

/**
 * Where the Environment tray goes. Over the right side of a single pane with
 * an agent or a file in front (both keep clear of the tray). Whenever
 * something else has the stage or shares it (a terminal, a review, split
 * panes) it is a menu: the top bar's Environment button drops it down over
 * them. Null: no tray, with no repository open.
 */
export type TrayPlace = "over" | "menu";

export const selectTrayPlace = (state: WorkspaceState): TrayPlace | null => {
  const only = state.panes[0];
  if (state.repo === null || !only) return null;
  if (state.panes.length > 1) return "menu";
  const front = activeTab(only);
  return front?.kind === "agent" || editsText(front) ? "over" : "menu";
};

/** The focused tab is a file, or an untitled buffer: the tray turns to its Files page. */
export const selectEditsText = (state: WorkspaceState): boolean => editsText(focusedTab(state));

/** The layout has an Environment tray. Whether it is open is `useTray` (app/shell). */
export const selectTrayVisible = (state: WorkspaceState): boolean =>
  selectTrayPlace(state) !== null;

/** A tab closed in the selected workspace can be brought back. */
export const selectCanReopen = (state: WorkspaceState): boolean => {
  const repo = state.repo?.id ?? null;
  return state.closedTabs.some((closed) => closed.repo === repo && closed.ws === state.workspaceId);
};

/** The sidebar is drawn as the full tray, not the pill. */
export const selectSidebarShown = (state: WorkspaceState): boolean =>
  state.repo !== null && state.sidebarOpen;

/** The selected workspace. */
export const selectWorkspace = (state: WorkspaceState): Workspace | undefined =>
  state.workspaces.find((workspace) => workspace.id === state.workspaceId);

/**
 * The repository and branch of a worktree the daemon listed, in any
 * repository (not only the open one). Not reactive: read it while rendering
 * something that already follows the daemon.
 */
export function describeWorktree(
  path: string,
): { repo: RepoRef; branch: string; main: boolean } | undefined {
  const entry = entryOf(path);
  const worktree = entry?.worktrees.find((candidate) => samePath(candidate.path, path));
  if (!entry || !worktree) return undefined;
  return { repo: { ...entry.repo }, branch: branchOf(worktree), main: worktree.main };
}

/** Workspaces whose agent is waiting for a person. Keep the result out of selectors: it is a new array. */
export function attention(state: Pick<WorkspaceState, "workspaces">): Workspace[] {
  return state.workspaces.filter((workspace) => workspace.status === "needs");
}

export const useSolo = (): boolean => useWorkspace(selectSolo);
export const useTrayVisible = (): boolean => useWorkspace(selectTrayVisible);
export const useSelectedWorkspace = (): Workspace | undefined => useWorkspace(selectWorkspace);

/** How many workspaces need a person. */
export const useAttentionCount = (): number => useWorkspace((state) => attention(state).length);

/** The panes of every stage of the open repository: the shown ones first, then the parked. */
export function everyPane(state: Stages): Pane[] {
  const parked = Object.values(state.parked);
  return parked.length === 0
    ? state.panes
    : [...state.panes, ...parked.flatMap((stage) => stage.panes)];
}

/**
 * Every open tab of the open repository, in whichever workspace. This, not
 * `panes`, says whether a tab is still open: selecting another workspace
 * takes a tab off the screen, not away.
 */
export function everyTab(state: Stages): Tab[] {
  return everyPane(state).flatMap((pane) => pane.tabs);
}

/** A tab in any stage, with its pane and the id of the workspace whose stage that is. */
export function findTabAnywhere(
  state: Stages,
  match: (tab: Tab) => boolean,
): { tab: Tab; pane: Pane; ws: string | null } | undefined {
  for (const { ws, stage } of stagesOf(state)) {
    const hit = findTab(stage, match);
    if (hit) return { ...hit, ws };
  }
  return undefined;
}

/** Id of the workspace whose stage holds the tab. Null: no such tab (or no repository). */
export function tabHome(state: Stages, tabId: string): string | null {
  return findTabAnywhere(state, (tab) => tab.id === tabId)?.ws ?? null;
}

/**
 * The workspace of the open repository that holds the worktree at `path`
 * (never a draft, which holds none). `workspaces` defaults to the store's.
 */
export function workspaceOfPath(
  path: string,
  workspaces: readonly Workspace[] = useWorkspace.getState().workspaces,
): Workspace | undefined {
  return workspaces.find(
    (workspace) =>
      !workspace.draft && workspace.worktrees.some((worktree) => samePath(worktree.path, path)),
  );
}

/**
 * Selects the workspace of the open repository that holds a worktree, and
 * makes that worktree its current one. Unlike
 * `useShell().setActiveWorktree(path)` it also leaves a selected draft for
 * the main worktree, whose path the draft shares. A path that is no
 * workspace's here goes through `setActiveWorktree`, as before.
 */
export function selectWorktree(path: string): void {
  const state = useWorkspace.getState();
  const workspace = workspaceOfPath(path, state.workspaces);
  if (!workspace || !state.repo) {
    useShell.getState().setActiveWorktree(path);
    return;
  }
  state.setCurrentWorktree(workspace.id, path);
  useWorkspace.getState().selectWorkspace(workspace.id);
}

/** Shows a tab wherever it is: selects the workspace it lives in if another one is, then the tab. */
export function showTab(tabId: string): boolean {
  const hit = findTabAnywhere(useWorkspace.getState(), (tab) => tab.id === tabId);
  if (!hit) return false;
  if (hit.ws !== null && hit.ws !== useWorkspace.getState().workspaceId) {
    useWorkspace.getState().selectWorkspace(hit.ws);
  }
  useWorkspace.getState().activateTab(hit.pane.id, tabId);
  return useWorkspace.getState().panes.some((pane) => pane.id === hit.pane.id);
}

/**
 * The workspace a tab is in: the one an agent tab is pinned to, else the one
 * whose stage holds the tab, which is the selected one for a tab on screen.
 * A view stays mounted while its workspace is not selected, so it asks this
 * (with its `tab`, `id` included), not for the selected workspace.
 */
export function tabWorkspace(
  state: Pick<WorkspaceState, "workspaces" | "workspaceId"> & {
    parked?: Record<string, PaneState>;
  },
  tab: { id?: string; ws?: string | null },
): Workspace | undefined {
  let home: string | undefined;
  if (tab.ws == null && tab.id !== undefined && state.parked) {
    const id = tab.id;
    home = Object.keys(state.parked).find((ws) =>
      state.parked?.[ws]?.panes.some((pane) => pane.tabs.some((other) => other.id === id)),
    );
  }
  const id = tab.ws ?? home ?? state.workspaceId;
  const own =
    state.workspaces.find((workspace) => workspace.id === id) ??
    // Pinned by a worktree's path (saved before workspaces held several): the one holding it.
    (typeof tab.ws === "string" && !isDraftId(tab.ws)
      ? workspaceOfPath(tab.ws, state.workspaces)
      : undefined);
  if (own || !isDraftId(tab.ws)) return own;
  // Pinned to a draft that is gone: the worktree it became, else the selected workspace.
  const next = draftBecame(tab.ws) ?? state.workspaceId;
  return state.workspaces.find((workspace) => workspace.id === next);
}

/**
 * The folder a tab stands in: its own worktree (`wt`), else its workspace's
 * current one. A `wt` the daemon no longer lists is not a folder to stand in:
 * the workspace's current worktree is. Where the workspace cannot be told,
 * the active worktree, but only for a tab on screen (or with no repository
 * open): a tab of a parked stage whose workspace is no longer listed has no
 * folder (null), and must not take the selected workspace's.
 */
export function tabRoot(
  state: Pick<WorkspaceState, "workspaces" | "workspaceId" | "parked" | "panes" | "repo">,
  tab: { id?: string; ws?: string | null; wt?: string },
): string | null {
  const workspace = tabWorkspace(state, tab);
  const wt = tab.wt;
  if (workspace && wt !== undefined && !workspace.draft) {
    const stands =
      workspace.worktrees.some((worktree) => samePath(worktree.path, wt)) ||
      // Not judged before the daemon has confirmed the repository.
      state.repo === null ||
      state.repo.provisional === true ||
      isWorkspace(wt);
    if (stands) return wt;
  }
  const home = workspace?.path;
  if (home) return home;
  const id = tab.id;
  const parked =
    id !== undefined &&
    Object.values(state.parked).some((stage) =>
      stage.panes.some((pane) => pane.tabs.some((other) => other.id === id)),
    );
  return state.repo === null || !parked ? useShell.getState().activeWorktree : null;
}

// ---------- keeping `useShell` in step ----------

/** The current worktree of each workspace that has a choice of more than one. */
function currentsOf(workspaces: Workspace[]): Record<string, string> {
  const current: Record<string, string> = {};
  for (const workspace of workspaces) {
    if (!workspace.draft && workspace.worktrees.length > 1) current[workspace.id] = workspace.path;
  }
  return current;
}

/** What was saved of the current worktrees last, to save again only when it changes. */
let savedCurrents = "{}";

function focusedFeature(state: PaneState): string | undefined {
  const tab = focusedTab(state);
  return tab ? KIND_FEATURE[tab.kind] : undefined;
}

useWorkspace.subscribe((state, previous) => {
  const feature = focusedFeature(state);
  if (feature && feature !== useShell.getState().activeMain) {
    // Not `setActiveMain`: this is the store's own change coming back.
    useShell.setState({ activeMain: feature });
  }
  if (state.sidebarOpen === useShell.getState().sidebarHidden) {
    useShell.setState({ sidebarHidden: !state.sidebarOpen });
  }

  const { repo } = state;
  if (!repo || repo.provisional) return;
  const changed =
    state.layout !== previous.layout ||
    state.tree !== previous.tree ||
    state.panes !== previous.panes ||
    state.focusedPane !== previous.focusedPane ||
    state.parked !== previous.parked ||
    state.workspaceId !== previous.workspaceId ||
    state.trayTab !== previous.trayTab;
  const current = currentsOf(state.workspaces);
  const currentKey = JSON.stringify(current);
  if (!changed && repo === previous.repo && currentKey === savedCurrents) return;
  savedCurrents = currentKey;
  save((saved) => {
    // A stage per workspace. A draft's is this window's only.
    const stages: Record<string, PaneState> = {};
    // Nor is that of a worktree the daemon has not listed: it may be another repository's.
    for (const { ws, stage } of stagesOf(state)) {
      if (ws !== null && !isDraftId(ws) && ws !== phantom) stages[ws] = stage;
    }
    saved.repos[repoKey(repo)] = {
      stages,
      ...(Object.keys(current).length > 0 ? { current } : {}),
      ...savedArrangement(repo),
      trayTab: state.trayTab,
    };
  });
});

// A finished agent is part of a workspace for as long as a tab there shows it (`runsOf`).
useWorkspace.subscribe((state, previous) => {
  if (state.panes !== previous.panes || state.parked !== previous.parked) refreshWorkspaces();
});

useShell.subscribe((shell, previous) => {
  if (shell.activeWorktree !== previous.activeWorktree) followWorktree(shell.activeWorktree);
  if (shell.activeMain !== previous.activeMain) {
    const workspace = useWorkspace.getState();
    const kind = kindOfFeature(shell.activeMain);
    // A feature asked for its panel: show a tab of its kind.
    if (kind && focusedFeature(workspace) !== shell.activeMain) workspace.openTab(kind);
  }
  if (shell.sidebarHidden !== previous.sidebarHidden) {
    useWorkspace.getState().setSidebarOpen(!shell.sidebarHidden);
  }
});

// The open repositories are those of the daemon the window talks to.
onDaemonChange(() => {
  listKnown = false;
  openSet();
});
openSet();

// A window that starts with a worktree already selected (restored, or set by
// a test) and whatever `useShell` says about the tab and the sidebar.
followWorktree(useShell.getState().activeWorktree);
{
  const feature = focusedFeature(useWorkspace.getState());
  if (feature) useShell.setState({ activeMain: feature });
  useShell.setState({ sidebarHidden: !useWorkspace.getState().sidebarOpen });
}

/**
 * The window now talks to another daemon: nothing is known about its
 * repositories yet. An open repository stays on screen, unconfirmed, until
 * the new daemon's list says what the active worktree belongs to.
 */
export function forgetDaemon(): void {
  entries = [];
  sessions = [];
  chats = [];
  openers = [];
  chatSince = {};
  chatRested = {};
  statusOverrides = {};
  drafts = [];
  became.clear();
  // Shells of the daemon left behind cannot be ended from here: they stay its.
  stashed.clear();
  phantom = null;
  born.clear();
  bornBase.clear();
  announced.clear();
  currents.clear();
  listKnown = false;
  openSet();
  const { repo } = useWorkspace.getState();
  useWorkspace.setState({
    repos: [],
    ...(repo && !repo.provisional ? { repo: { ...repo, provisional: true } } : {}),
  });
}

/** Tests only: back to a freshly opened window with nothing from the daemon. */
export function resetWorkspace(): void {
  entries = [];
  sessions = [];
  chats = [];
  openers = [];
  chatSince = {};
  chatRested = {};
  statusOverrides = {};
  drafts = [];
  draftCount = 0;
  became.clear();
  stashed.clear();
  stageKeys.clear();
  phantom = null;
  born.clear();
  bornBase.clear();
  announced.clear();
  currents.clear();
  savedCurrents = "{}";
  arrangements.clear();
  listKnown = false;
  openList = [];
  openKey = daemonKey(getDaemon());
  useWorkspace.setState({
    repo: null,
    repos: [],
    openRepos: [],
    sidebarOpen: true,
    workspaces: [],
    workspaceId: null,
    parked: {},
    trayTab: "files",
    trayOpen: null,
    trayMenuOpen: false,
    closedTabs: [],
    ...initialPanes(),
  });
}

export type {
  ClosedTab,
  Layout,
  LayoutPreset,
  OpenOptions,
  Pane,
  PaneState,
  SplitSide,
  SplitTree,
  Tab,
  TabKind,
  TabPatch,
} from "./model";
