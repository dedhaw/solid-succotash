/**
 * The workspace window's state: the open repository, its workspaces (one per
 * git worktree), the split layout, panes and tabs, and the two trays.
 * The contract for feature code is docs/ui-shell.md.
 *
 * `useShell` (app/store.ts) stays the home of what pop-out windows and the
 * existing feature panels read. This store keeps three of its fields in step:
 *
 * - `activeWorktree` is the selected workspace's path (both directions);
 * - `activeMain` is the feature of the focused tab (both directions), so
 *   `useIsFront` and a feature's own `setActiveMain("terminal")` keep working;
 * - `sidebarHidden` mirrors `sidebarOpen` (both directions).
 */
import { create } from "zustand";
import type { ChatSession } from "../../features/agents/chat";
import type { Session, SpawnedWorktree } from "../../features/agents/types";
import type { RepoWorktrees } from "../../features/worktrees/api";
import { getDaemon, onDaemonChange } from "../../lib/daemon";
import { daemonKey, useShell, windowRole } from "../store";
import {
  activateTab,
  activeTab,
  type ClosedTab,
  closedTabOf,
  closeTab,
  cyclePane,
  cycleTab,
  findTab,
  focusedTab,
  focusPane,
  initialPanes,
  isSolo,
  KIND_FEATURE,
  kindOfFeature,
  type LayoutPreset,
  moveTab,
  type OpenOptions,
  openTab,
  type Pane,
  type PaneState,
  patchTab,
  reopenTab,
  type SplitSide,
  sanitizePanes,
  setLayout,
  setSplitRatio,
  setTabDirty,
  splitPane,
  type Tab,
  type TabKind,
  type TabPatch,
} from "./model";

export type WorkspaceStatus = "idle" | "working" | "needs" | "done";

/** One git worktree of the open repository. */
export interface Workspace {
  /** The worktree's absolute path on the daemon's machine. */
  id: string;
  /** Branch name; a short commit id when detached. */
  branch: string;
  path: string;
  /** Provider id of the newest agent session here, or null when there is none. */
  harness: string | null;
  status: WorkspaceStatus;
  /** The repository's main worktree: always listed, cannot be closed. */
  main: boolean;
  /**
   * When the agent here began the work it is on (ms since the epoch), while it
   * is working or waiting for a person; otherwise null. For "working 2m".
   */
  since?: number | null;
  /**
   * Provider id of the agent that created this worktree, if one did. Still
   * known after that agent's session is gone.
   */
  opener?: string | null;
  /**
   * Set on a workspace that has no worktree yet (a draft, the sidebar's "+").
   * Its `id` starts with `DRAFT_PREFIX`, its `path` is the repository's main
   * worktree (where an agent asked here starts, until it has made the
   * worktree) and its `branch` is `DRAFT_LABEL`. `chats`: ids of the chats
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
   * id of the repository it was open in. Not remembered across launches.
   */
  closedTabs: (ClosedTab & { repo: string | null })[];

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
  selectWorkspace: (workspaceId: string) => void;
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
  /** Brings back the tab closed last in the open repository (see `reopenTab` in `model.ts`). */
  reopenClosedTab: () => void;
  /** Shows the next (`1`) or previous (`-1`) tab of the focused pane, round and round. */
  cycleTab: (delta: 1 | -1) => void;
  /** Focuses the next (`1`) or previous (`-1`) pane, in reading order, round and round. */
  cyclePane: (delta: 1 | -1) => void;
  /** A feature names one of its tabs, or points it at something else: `ref`, `title`, `sub`. */
  updateTab: (tabId: string, patch: TabPatch) => void;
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
  /** Pins an agent tab to a workspace: it shows that one whatever is selected. */
  pinTab: (tabId: string, workspaceId: string) => void;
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

interface SavedRepo extends PaneState {
  trayTab?: TrayTab;
}

/** A repository that is open in the window. */
interface OpenRepo {
  /** Path of its main worktree: what names a repository across launches. */
  path: string;
  /** Paths of its workspaces, the last selected first. */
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

function repoKey(repo: RepoRef): string {
  return `${daemonKey(getDaemon())}|${repo.path}`;
}

/** What was on screen the last time this repository was open, if anything. */
function restore(repo: RepoRef): Pick<WorkspaceState, keyof PaneState | "trayTab"> | null {
  if (windowRole() !== "main") return null;
  const saved = load().repos[repoKey(repo)];
  const clean = sanitizePanes(saved);
  if (!clean) return null;
  // A tab that was pinned to a draft goes where the draft went (a draft does
  // not outlive the window: after a reload it follows the selection); one
  // pinned to a worktree that is no longer listed follows the selection too.
  const entry = entries.find((candidate) => candidate.repo.id === repo.id);
  const panes: PaneState = { ...clean, panes: repin(clean.panes, entry) };
  return {
    ...panes,
    trayTab: typeof saved?.trayTab === "string" ? saved.trayTab : "files",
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
  return listedIn(entry, ws) ? ws : null;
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
  workspace: Pick<Workspace, "path" | "draft">,
  list: readonly C[],
): C[] {
  const own = workspace.draft?.chats;
  if (own) return list.filter((chat) => own.includes(chat.id));
  return list.filter((chat) => worksIn(chat, workspace.path) && draftOfChat(chat.id) === undefined);
}

/**
 * The agents of a workspace: its chats (`chatsOf`) and the terminal agent
 * sessions whose home it is. A draft has no terminal sessions: what runs in a
 * terminal on the main worktree is the main workspace's.
 */
export function agentsOf<C extends AgentPlace & { id: string }, S extends AgentPlace>(
  workspace: Pick<Workspace, "path" | "draft">,
  agents: { chats: readonly C[]; sessions: readonly S[] },
): { chats: C[]; sessions: S[] } {
  return {
    chats: chatsOf(workspace, agents.chats),
    sessions: workspace.draft
      ? []
      : agents.sessions.filter((session) => worksIn(session, workspace.path)),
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

/** Every agent the daemon reported in a workspace, newest first. */
function runsOf(workspace: Pick<Workspace, "path" | "draft">): Run[] {
  const here = agentsOf(workspace, { chats, sessions });
  const terminal = here.sessions.map(
    (session): Run => ({
      provider: session.provider,
      started: session.started_at_ms,
      status: session.status === "running" ? "working" : "done",
      since: session.started_at_ms,
    }),
  );
  return [...terminal, ...here.chats.map(chatRun)].sort((a, b) => b.started - a.started);
}

function chatRun(session: ChatSession): Run {
  return {
    provider: session.provider,
    started: session.started_at_ms,
    // A request nobody answered yet is what "needs" means, whatever the status says.
    status: session.pending.length > 0 ? "needs" : (CHAT_STATUS[session.status] ?? "idle"),
    since: chatSince[session.id] ?? session.updated_at_ms,
  };
}

/** What a workspace shows of the agents in it, newest first: someone waiting beats someone working. */
function summary(here: Run[]): Pick<Workspace, "harness" | "status" | "since"> {
  const newest = here[0];
  const waiting = here.find((run) => run.status === "needs");
  const working = here.find((run) => run.status === "working");
  const active = waiting ?? working;
  let status: WorkspaceStatus = "idle";
  if (active) status = active.status;
  else if (newest) status = newest.status;
  return {
    harness: (active ?? newest)?.provider ?? null,
    status,
    since: active ? active.since : null,
  };
}

function branchOf(worktree: RepoWorktrees["worktrees"][number]): string {
  return worktree.branch ?? (worktree.head ? worktree.head.slice(0, 7) : "detached");
}

function workspacesOf(entry: RepoWorktrees): Workspace[] {
  return entry.worktrees
    .filter(isShown)
    .map((worktree): Workspace => {
      const shown = summary(runsOf({ path: worktree.path }));
      return {
        id: worktree.path,
        branch: branchOf(worktree),
        path: worktree.path,
        harness: shown.harness,
        status: statusOverrides[worktree.path] ?? shown.status,
        main: worktree.main,
        since: shown.since,
        opener: openerOf(worktree.path),
      };
    })
    .sort((a, b) => Number(b.main) - Number(a.main));
}

/** The drafts of a repository as workspaces, oldest first. They say what their own chats do. */
function draftsOf(repoId: string): Workspace[] {
  return drafts
    .filter((draft) => draft.repo === repoId)
    .map((draft): Workspace => {
      const runs = runsOf({ path: draft.base, draft: { chats: draft.chats } });
      return {
        id: draft.id,
        branch: DRAFT_LABEL,
        path: draft.base,
        ...summary(runs),
        main: false,
        opener: null,
        draft: { chats: draft.chats },
      };
    });
}

/** What the window lists for a repository: its worktrees, main first, then its drafts. */
function shownWorkspaces(entry: RepoWorktrees): Workspace[] {
  const own = draftsOf(entry.repo.id);
  return own.length > 0 ? [...workspacesOf(entry), ...own] : workspacesOf(entry);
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
        workspace.branch === other.branch &&
        workspace.harness === other.harness &&
        workspace.status === other.status &&
        (workspace.since ?? null) === (other.since ?? null) &&
        (workspace.opener ?? null) === (other.opener ?? null) &&
        (workspace.draft?.chats.join("\n") ?? null) === (other.draft?.chats.join("\n") ?? null) &&
        workspace.main === other.main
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

export const useWorkspace = create<WorkspaceState>((set, get) => {
  /** Applies a pure change from `model.ts`. */
  const change = (apply: (state: PaneState) => PaneState) => {
    const before = paneStateOf(get());
    const after = apply(before);
    if (after !== before) set(paneStateOf(after));
  };

  return {
    repo: null,
    repos: [],
    openRepos: [],
    sidebarOpen: load().sidebarOpen ?? true,
    workspaces: [],
    workspaceId: null,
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
    selectWorkspace: (workspaceId) => {
      const workspace = get().workspaces.find((candidate) => candidate.id === workspaceId);
      if (!workspace) return;
      // Said first: a draft shares its path with the main worktree, so the
      // path alone does not say which of the two is meant.
      if (workspace.draft || isDraftId(get().workspaceId)) set({ workspaceId: workspace.id });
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
    newDraft: () => {
      const { repo } = get();
      if (!repo || repo.provisional) return null;
      const entry = entries.find((candidate) => candidate.repo.id === repo.id);
      const base = entry ? workspacesOf(entry).find((workspace) => workspace.main) : undefined;
      if (!entry || !base) return null;
      draftCount += 1;
      const id = `${DRAFT_PREFIX}${draftCount}`;
      drafts = [...drafts, { id, repo: repo.id, base: base.path, chats: [] }];
      set({ workspaces: shownWorkspaces(entry) });
      get().selectWorkspace(id);
      // The agent tab that follows the selection: in a draft it is an empty chat.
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
      set({ panes: get().panes.map((pane) => retarget(pane, (ws) => ws === draftId, null)) });
      refreshWorkspaces();
      if (!selected) return;
      const known = openSet().find((candidate) => samePath(candidate.path, get().repo?.path ?? ""));
      const landing = (known ? landingOf(known, null) : null) ?? draft.base;
      set({ workspaceId: landing });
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

    openTab: (kind, options) => change((state) => openTab(state, kind, options)),
    closeTab: (paneId, tabId, force = false) => {
      if (!force) {
        const tab = get()
          .panes.find((pane) => pane.id === paneId)
          ?.tabs.find((candidate) => candidate.id === tabId);
        const guard = tab && closeGuards.get(tab.kind);
        if (tab && guard && !guard(tab, paneId)) return;
      }
      const closed = closedTabOf(get(), paneId, tabId);
      change((state) => closeTab(state, paneId, tabId));
      if (closed && !findTab(get(), (candidate) => candidate.id === tabId)) {
        const repo = get().repo?.id ?? null;
        set({ closedTabs: [...get().closedTabs, { ...closed, repo }].slice(-CLOSED_MAX) });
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
      const closedTabs = get().closedTabs;
      const closed = [...closedTabs].reverse().find((candidate) => candidate.repo === repo);
      if (!closed) return;
      set({ closedTabs: closedTabs.filter((candidate) => candidate !== closed) });
      // The workspace it was pinned to may be gone since: it then follows the selection.
      const entry = entries.find((candidate) => candidate.repo.id === repo);
      const back = { ...closed, tab: repinTab(closed.tab, entry) };
      change((state) => reopenTab(state, back));
    },
    cycleTab: (delta) => change((state) => cycleTab(state, delta)),
    cyclePane: (delta) => change((state) => cyclePane(state, delta)),
    updateTab: (tabId, patch) => change((state) => patchTab(state, tabId, patch)),
    activateTab: (paneId, tabId) => change((state) => activateTab(state, paneId, tabId)),
    moveTab: (tabId, toPaneId, index) => change((state) => moveTab(state, tabId, toPaneId, index)),
    splitPane: (targetPaneId, side, tabId) =>
      change((state) => splitPane(state, targetPaneId, side, tabId)),
    setSplitRatio: (splitId, ratio) => change((state) => setSplitRatio(state, splitId, ratio)),
    setTabDirty: (tabId, dirty) => change((state) => setTabDirty(state, tabId, dirty)),
    focusPane: (paneId) => change((state) => focusPane(state, paneId)),
    setLayout: (layout) =>
      change((state) =>
        setLayout(state, layout, {
          workspaces: get()
            .workspaces.filter((workspace) => !workspace.draft)
            .map((workspace) => workspace.id),
          workspaceId: get().workspaceId,
        }),
      ),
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
      if (nextEntries) {
        listKnown = true;
        // A draft goes with its repository.
        if (drafts.some((draft) => !entries.some((entry) => entry.repo.id === draft.repo))) {
          drafts = drafts.filter((draft) => entries.some((entry) => entry.repo.id === draft.repo));
        }
        // What the daemon no longer lists is not open, nor a workspace to go back to.
        pruneOpen();
        if (fresh) forgetGone();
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
              !listed.some((workspace) => workspace.id === workspaceId)
            ) {
              // The selected worktree was removed: the workspace used before it, else main.
              const known = openSet().find((candidate) => samePath(candidate.path, repo.path));
              useShell
                .getState()
                .setActiveWorktree((known ? landingOf(known, null) : null) ?? main.path);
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
    },
    syncChats: (nextChats) => {
      const since: Record<string, number> = {};
      for (const chat of nextChats) {
        if (chat.status === "working" || chat.status === "needs" || chat.pending.length > 0) {
          since[chat.id] = chatSince[chat.id] ?? chat.updated_at_ms;
        }
      }
      chats = nextChats;
      chatSince = since;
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
    pinTab: (tabId, workspaceId) => {
      const moves = (tab: Tab) =>
        tab.id === tabId && tab.kind === "agent" && tab.ws !== workspaceId;
      if (!get().panes.some((pane) => pane.tabs.some(moves))) return;
      set({
        panes: get().panes.map((pane) => ({
          ...pane,
          tabs: pane.tabs.map((tab) => (moves(tab) ? { ...tab, ws: workspaceId } : tab)),
        })),
      });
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
  const listed = workspacesOf(entry).filter((workspace) => !gone(workspace.path));
  for (const path of candidate.recent) {
    const workspace = listed.find((other) => samePath(other.path, path));
    if (workspace) return workspace.path;
  }
  return listed[0]?.path ?? null;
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
  forgetWorktree(path);
  const active = useShell.getState().activeWorktree;
  if (active !== null && samePath(active, path)) showNextOpen(path);
}

/** Nothing of the window goes on pointing at a worktree that is gone. */
function forgetWorktree(path: string): void {
  const gone = (other: string) => samePath(other, path);
  if (Object.keys(statusOverrides).some(gone)) {
    statusOverrides = Object.fromEntries(
      Object.entries(statusOverrides).filter(([key]) => !gone(key)),
    );
  }
  for (const [chat, home] of born) if (gone(home)) born.delete(chat);
  const { panes } = useWorkspace.getState();
  if (!panes.some((pane) => pane.tabs.some((tab) => typeof tab.ws === "string" && gone(tab.ws)))) {
    return;
  }
  useWorkspace.setState({
    panes: panes.map((pane) => ({
      ...pane,
      tabs: pane.tabs.map((tab) => {
        if (typeof tab.ws !== "string" || !gone(tab.ws)) return tab;
        const { ws: _ws, ref: _ref, ...rest } = tab;
        return rest;
      }),
    })),
  });
}

/**
 * After a list that can say what is gone: forgets what was kept by the path
 * of a worktree no repository lists any more. Nothing is forgotten while a
 * repository cannot be read: it may be the one that holds the worktree.
 */
function forgetGone(): void {
  if (entries.some((entry) => entry.error !== null)) return;
  const listed = (path: string) => entries.some((entry) => listedIn(entry, path));
  if (Object.keys(statusOverrides).some((path) => !isDraftId(path) && !listed(path))) {
    statusOverrides = Object.fromEntries(
      Object.entries(statusOverrides).filter(([path]) => isDraftId(path) || listed(path)),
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
  const next = repin(panes, entry);
  if (next !== panes) useWorkspace.setState({ panes: next });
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
  const id = workspacesOf(entry).find((workspace) => samePath(workspace.id, path))?.id;
  if (id === undefined) return false;
  const selected = get().workspaceId === draft.id;
  drafts = drafts.filter((candidate) => candidate !== draft);
  became.set(draft.id, id);
  for (const chat of draft.chats) {
    born.set(chat, id);
    bornBase.set(chat, draft.base);
    announced.delete(chat);
  }
  set({
    panes: get().panes.map((pane) => retarget(pane, (ws) => ws === draft.id, id)),
    // The same change as the row's: a tab never sees the draft gone and nothing in its place.
    ...(get().repo?.id === entry.repo.id ? { workspaces: shownWorkspaces(entry) } : {}),
    ...(selected ? { workspaceId: id } : {}),
  });
  if (selected) {
    useShell.getState().setActiveWorktree(id);
    followWorktree(id);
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

/** Recomputes the open repository's workspaces from what the daemon last said. */
function refreshWorkspaces(): void {
  const { repo, workspaces } = useWorkspace.getState();
  if (!repo || repo.provisional) return;
  const entry = entries.find((candidate) => candidate.repo.id === repo.id);
  if (!entry || entry.error !== null) return;
  const next = shownWorkspaces(entry);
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
    if (state.repo !== null)
      useWorkspace.setState({ repo: null, workspaces: [], workspaceId: null });
    return;
  }
  // A selected draft stands on the main worktree's path: that path is the
  // draft's while it is selected (`selectWorkspace` says when it is not).
  const draft = selectedDraft();
  if (draft && samePath(draft.base, path)) return;
  const entry = entryOf(path);
  if (entry) {
    const workspaces = shownWorkspaces(entry);
    const workspaceId = workspaces.find((workspace) => samePath(workspace.id, path))?.id ?? path;
    touch(entry.repo, workspaceId);
    if (state.repo?.id === entry.repo.id && !state.repo.provisional) {
      if (state.workspaceId !== workspaceId) useWorkspace.setState({ workspaceId });
      return;
    }
    const repo: RepoRef = { ...entry.repo };
    useWorkspace.setState({
      repo,
      workspaces,
      workspaceId,
      // A provisional repository that turned out real keeps what is on screen
      // unless this repository has a remembered layout.
      ...(restore(repo) ?? (state.repo?.provisional ? {} : initialPanes())),
    });
    return;
  }
  const known = state.workspaces.find((workspace) => samePath(workspace.id, path));
  if (known) {
    if (state.workspaceId !== known.id) useWorkspace.setState({ workspaceId: known.id });
    return;
  }
  const name = baseName(path);
  useWorkspace.setState({
    repo: { id: `path:${path}`, name, path, provisional: true },
    workspaces: [{ id: path, branch: name, path, harness: null, status: "idle", main: true }],
    workspaceId: path,
    ...(state.repo === null ? {} : initialPanes()),
  });
}

// ---------- derived ----------

/** One pane holding one tab: drawn with no tab strip. */
export const selectSolo = (state: WorkspaceState): boolean => isSolo(state);

/**
 * Where the Environment tray goes. Over the right side of a single pane whose
 * visible tab is an agent or an editor (the view keeps clear of it). In a
 * split layout the panes take the whole stage, so it is a menu: the top bar's
 * Environment button drops it down over them. Null: no tray, which is a
 * single pane showing anything else, or no repository.
 */
export type TrayPlace = "over" | "menu";

export const selectTrayPlace = (state: WorkspaceState): TrayPlace | null => {
  const only = state.panes[0];
  if (state.repo === null || !only) return null;
  if (state.panes.length > 1) return "menu";
  const kind = activeTab(only)?.kind;
  return kind === "agent" || kind === "editor" ? "over" : null;
};

/** The layout has an Environment tray. Whether it is open is `useTray` (app/shell). */
export const selectTrayVisible = (state: WorkspaceState): boolean =>
  selectTrayPlace(state) !== null;

/**
 * The tab to bring to the front for the layout to have an Environment tray,
 * when it has none: the only pane's first agent or editor tab. Undefined when
 * there is a tray already, or no such tab, or no repository.
 */
export const selectTrayHost = (state: WorkspaceState): Tab | undefined => {
  if (state.repo === null || selectTrayPlace(state) !== null) return undefined;
  return state.panes[0]?.tabs.find((tab) => tab.kind === "agent" || tab.kind === "editor");
};

/** A tab closed in the open repository can be brought back. */
export const selectCanReopen = (state: WorkspaceState): boolean => {
  const repo = state.repo?.id ?? null;
  return state.closedTabs.some((closed) => closed.repo === repo);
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

/** The workspace an agent tab shows: its own if pinned, else the selected one. */
export function tabWorkspace(
  state: Pick<WorkspaceState, "workspaces" | "workspaceId">,
  tab: { ws?: string | null },
): Workspace | undefined {
  const id = tab.ws ?? state.workspaceId;
  const own = state.workspaces.find((workspace) => workspace.id === id);
  if (own || !isDraftId(tab.ws)) return own;
  // Pinned to a draft that is gone: the worktree it became, else the selected workspace.
  const next = draftBecame(tab.ws) ?? state.workspaceId;
  return state.workspaces.find((workspace) => workspace.id === next);
}

// ---------- keeping `useShell` in step ----------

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
    state.trayTab !== previous.trayTab;
  if (!changed && repo === previous.repo) return;
  save((saved) => {
    saved.repos[repoKey(repo)] = {
      ...paneStateOf(state),
      trayTab: state.trayTab,
    };
  });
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
  statusOverrides = {};
  drafts = [];
  became.clear();
  born.clear();
  bornBase.clear();
  announced.clear();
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
  statusOverrides = {};
  drafts = [];
  draftCount = 0;
  became.clear();
  born.clear();
  bornBase.clear();
  announced.clear();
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
