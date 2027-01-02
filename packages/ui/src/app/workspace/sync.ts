/**
 * Feeds the daemon's worktrees and agent sessions into the workspace store,
 * and opens repositories by path. Mounted once per workspace window.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { useAgentData } from "../../features/agents/agentData";
import { fetchProviders, fetchSessions, fetchSpawned } from "../../features/agents/api";
import {
  agentInFront,
  followAgentHome,
  showAgentTab,
  takeAgentTabsAlong,
} from "../../features/agents/show";
import { harnessName, knowsHarness, useAttention } from "../../features/attention/store";
import type { RepoWorktrees, WorktreeCopied } from "../../features/worktrees/api";
import { addRepo, listWorktrees } from "../../features/worktrees/api";
import { noteSetups } from "../../features/worktrees/setups";
import { onDaemonChange } from "../../lib/daemon";
import { type DaemonEvent, subscribe } from "../../lib/events";
import { canPickFolder, pickFolder } from "../../lib/native";
import { isHandheld } from "../../lib/touch";
import { toast } from "../overlays";
import { useShell, windowRole } from "../store";
import {
  draftOfChat,
  draftWorktreeAnnounced,
  draftWorktreeOfChat,
  forgetDaemon,
  homeOfAgent,
  isWorkspace,
  samePath,
  selectWorkspace,
  selectWorktree,
  trimSlash,
  useWorkspace,
  type Workspace,
  workspaceOfPath,
} from "./store";

let latestWorktrees = 0;
let latestSessions = 0;
let latestOpeners = 0;

/** The request for the list that was made last: what a request it overtook waits for. */
let newestWorktrees: Promise<void> = Promise.resolve();

/**
 * No list has come from the daemon yet. A new object for each daemon (and
 * each window), so an answer from the one before is not taken for the first.
 */
let firstList = { waiting: true };

function awaitFirstList(): void {
  firstList = { waiting: true };
}

/**
 * Asks the daemon for its repositories and worktrees again. Resolves once the
 * store holds an answer at least as new as this request: a request that was
 * overtaken by a later one waits for that one, so what the caller reads next
 * is never older than its own question.
 *
 * An answer that was overtaken is dropped, except the very first one: while a
 * window starts it asks several times over, and it has nothing better to show
 * than the first list that comes. As with any list that may be out of date,
 * that one cannot say a worktree is gone.
 */
export function refreshWorktrees(): Promise<void> {
  const request = ++latestWorktrees;
  const selected = useShell.getState().activeWorktree;
  const first = firstList;
  const mine = (async () => {
    try {
      const list = await listWorktrees({ dirty: false });
      if (request !== latestWorktrees) {
        if (first === firstList && first.waiting && Array.isArray(list)) {
          first.waiting = false;
          useWorkspace.getState().syncDaemon(list, null, false);
        }
        return await newestWorktrees;
      }
      // Anything that is not a list (an older daemon, a proxy's error page) says nothing.
      if (!Array.isArray(list)) return;
      // A worktree selected while the list was on its way (restored at launch,
      // or just created) may be missing from it without being gone: ask again.
      const fresh = useShell.getState().activeWorktree === selected;
      noteSetups(list);
      first.waiting = false;
      useWorkspace.getState().syncDaemon(list, null, fresh);
      if (!fresh) await refreshWorktrees();
    } catch {
      // The status in the top bar already says when the daemon is unreachable.
      if (request !== latestWorktrees) await newestWorktrees;
    }
  })();
  newestWorktrees = mine;
  return mine;
}

/**
 * A list of worktrees that another part of the window read itself (the
 * Worktrees page) reaches the sidebar too. It may be older than what the
 * store holds, so it cannot say a workspace is gone: the store asks the
 * daemon again for that.
 */
export function offerWorktrees(list: RepoWorktrees[]): void {
  if (!Array.isArray(list)) return;
  useWorkspace.getState().syncDaemon(list, null, false);
  void refreshWorktrees();
}

/** Asks the daemon for its agent sessions again. */
export async function refreshSessions(): Promise<void> {
  const request = ++latestSessions;
  try {
    const list = await fetchSessions();
    if (request !== latestSessions) return;
    useWorkspace.getState().syncDaemon(null, list);
  } catch {
    // No agents service: every workspace is idle.
  }
}

/**
 * Asks the daemon which agent created which worktree again. It remembers
 * that after the agent's session is gone.
 */
export async function refreshOpeners(): Promise<void> {
  const request = ++latestOpeners;
  try {
    const list = await fetchSpawned();
    if (request !== latestOpeners) return;
    useWorkspace.getState().syncOpeners(list);
  } catch {
    // An older daemon: only an agent that is still listed is known as the opener.
  }
}

/**
 * Asks for the list until it holds the worktree at `path` as a workspace
 * (listed, and not kept out of the app), which was just created: an answer
 * that was already on its way may not have it, and the daemon marks a
 * worktree an agent made as shown a moment after it lists it. False if it
 * never shows up.
 */
export async function worktreeListed(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await refreshWorktrees();
    if (isWorkspace(path)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** The agent named in `agents`/`worktree_spawned`. */
interface SpawningAgent {
  kind: "terminal" | "chat";
  id: string;
  provider: string;
  /** The worktree the agent was started in. */
  worktree: string;
}

/** Payload of `agents`/`worktree_spawned`: an agent created a worktree. */
interface WorktreeSpawned {
  repo: string;
  path: string;
  branch: string | null;
  agent: SpawningAgent;
  /**
   * This made `path` the agent's home: it created the worktree for itself
   * and belongs there from now on. False when it is fanning out (a
   * sub-agent's worktree, one of several): it stays where it was. Missing
   * from an older daemon: false.
   */
  moved: boolean;
  /** The agent's home just before this: the workspace it leaves if it moved. */
  from: string;
  /**
   * Id of the workspace the new worktree joined: the one holding the agent's
   * home, or for an agent in main the one its first worktree started. Empty
   * when the daemon does not say (an older one): the lists tell.
   */
  workspace: string;
}

/** Payload of `agents`/`moved`: a terminal agent's home changed. */
interface AgentMoved {
  id: string;
  provider: string;
  home: string;
}

/** How long the "opened" toast stays: long enough to reach its button. */
export const SPAWNED_TOAST_MS = 8000;
/**
 * How long the window waits, after an agent moved into a worktree it
 * created, before its tabs go there with it (and the window follows, when
 * the person is focused on it). A second worktree from the same agent within
 * this time means a swarm, which the daemon answers by taking the agent back
 * home: nothing moves. Longer than the daemon's burst window (1 s).
 */
export const SPAWN_SETTLE_MS = 1200;

/**
 * The agent belongs in the worktree it made, by the lists the store holds.
 * An agent they do not hold yet is taken at the event's word (`moved`).
 */
function livesThere(made: WorktreeSpawned): boolean {
  const home = homeOfAgent({
    ...made.agent,
    worktree: made.moved ? made.path : made.agent.worktree,
  });
  return samePath(home, made.path);
}

/**
 * Selects the workspace of a worktree, opening its repository if another one
 * is open. If the agent that created it lives there, its tab comes to the
 * front (its tabs moved there with it); an agent that only created it stays
 * in its own workspace, and no tab here is bound to it. Returns false when
 * the workspace is gone.
 */
async function showWorktree(made: WorktreeSpawned): Promise<boolean> {
  const { path, agent } = made;
  await refreshWorktrees();
  // The workspace that holds it, with it current there.
  if (workspaceOfPath(path)) selectWorktree(path);
  else if (isWorkspace(path)) useShell.getState().setActiveWorktree(path);
  else return false;
  const shown = selectWorkspace(useWorkspace.getState());
  if (shown && workspaceOfPath(path, [shown]) && livesThere(made)) showAgentTab(shown.id, agent);
  return true;
}

/**
 * The selected workspace is the one this agent just left. A draft is never
 * it: its own chats are handled before this is asked.
 */
function watching(made: WorktreeSpawned): boolean {
  const selected = selectWorkspace(useWorkspace.getState());
  return selected !== undefined && workspaceOfPath(made.from, [selected]) !== undefined;
}

/**
 * The person is focused on the agent: the workspace it just left is the
 * selected one, and a tab that shows the agent is the one in front in its
 * pane. The tab still has the agent though it has moved (`staying`,
 * features/agents/agentData.ts).
 */
function focusedOn(made: WorktreeSpawned): boolean {
  return watching(made) && agentInFront(made.agent.id);
}

/**
 * The daemon said where an agent belongs now. Both stores hear it at once,
 * not when the lists come: the agent is listed in its new workspace and no
 * longer in the one it left, and a tab that shows it keeps it for a moment
 * (`staying`) while the window decides whether to follow.
 */
function noteMove(kind: "terminal" | "chat", id: string, home: string, from?: string): void {
  if (id === "" || home === "") return;
  useAgentData.getState().agentMoved(kind, id, home, from);
  useWorkspace.getState().agentMoved(kind, id, home);
}

/** `agents`/`moved`: a terminal agent's home changed (it moved, or its worktree is gone). */
function agentMoved(payload: Partial<AgentMoved> | null): void {
  if (typeof payload?.id !== "string" || typeof payload.home !== "string") return;
  noteMove("terminal", payload.id, payload.home);
}

/**
 * The window does not follow the agent (or already has): its tabs stop
 * showing it where it was, once the new workspace is listed for the ones that
 * go there with it.
 */
function letGo(made: WorktreeSpawned, moving?: Promise<unknown>): void {
  const release = () => useAgentData.getState().release(made.agent.id);
  if (moving) void moving.then(release, release);
  else release();
}

/**
 * The agent's name as the rest of the window says it. A provider of the
 * user's own is known by its id only until someone has asked the daemon.
 */
async function nameOf(provider: string): Promise<string> {
  const listed = (list: { id: string; name: string }[] | null) =>
    list?.find((entry) => entry.id === provider)?.name;
  const known = listed(useAgentData.getState().providers);
  if (known) return known;
  try {
    return listed(await fetchProviders()) ?? provider;
  } catch {
    return provider;
  }
}

/** What the toasts call the new worktree: its branch, else its folder's name. */
function branchOf(made: WorktreeSpawned): string {
  return made.branch || trimSlash(made.path).split(/[\\/]/).pop() || made.path;
}

/** Says something with the agent's harness name in it. */
function withHarness(provider: string, say: (name: string) => void): void {
  const { names } = useAttention.getState();
  // A name that is known is said at once; only an unknown one waits for the daemon.
  if (knowsHarness(provider, names)) say(harnessName(provider, names));
  else void nameOf(provider).then(say);
}

function sayOpened(made: WorktreeSpawned, show: boolean): void {
  const branch = branchOf(made);
  const run = async () => {
    if (!(await showWorktree(made))) toast("That workspace is gone.");
  };
  withHarness(made.agent.provider, (name) =>
    toast(`${name} opened ${branch}`, {
      duration: SPAWNED_TOAST_MS,
      ...(show ? { action: { label: "Show", run: () => void run() } } : {}),
    }),
  );
}

/**
 * The selected workspace, when the new worktree joined it (the daemon's
 * `workspace`, else the workspace the lists put it in): it is on screen
 * already, so there is nothing to show. Never a draft.
 */
function joinedSelected(made: WorktreeSpawned): Workspace | undefined {
  const selected = selectWorkspace(useWorkspace.getState());
  if (!selected || selected.draft) return undefined;
  const joined = made.workspace !== "" ? made.workspace : workspaceAt(made.path);
  return joined === selected.id ? selected : undefined;
}

/**
 * The toast for a worktree the window does not go to. One that joined the
 * selected workspace says so, with no Show: "Claude Code added feat/x to
 * auth-rework". One elsewhere (a new workspace, another that is not
 * selected): "Claude Code opened feat/x", with Show.
 */
function sayMade(made: WorktreeSpawned): void {
  const here = joinedSelected(made);
  if (!here) {
    sayOpened(made, true);
    return;
  }
  const branch = branchOf(made);
  const into = here.name;
  withHarness(made.agent.provider, (name) =>
    toast(`${name} added ${branch} to ${into}`, { duration: SPAWNED_TOAST_MS }),
  );
}

/** The workspace (not a draft) that holds a worktree, in the open repository. */
function workspaceAt(path: string): string | undefined {
  return workspaceOfPath(path)?.id;
}

/** Worktrees an agent just moved into, by agent id, until the window decides. */
const settling = new Map<
  string,
  {
    made: WorktreeSpawned[];
    /** The new workspace being asked for since the event: true once it is listed. */
    moving: Promise<boolean>;
    /** The person was focused on the agent when the event came. */
    focused: boolean;
    /** The workspace that was selected then. */
    selected: string | null;
    timer: ReturnType<typeof setTimeout>;
  }
>();

/**
 * The wait is over. One worktree, and the agent still lives there:
 *
 * - It joined the workspace the agent was in (the daemon's rule for an agent
 *   outside main): the agent's tabs stay on that stage and work in the new
 *   worktree (`followAgentHome`). If the person was focused on the agent and
 *   still is, the new worktree becomes the workspace's current one.
 * - It is in another workspace: every tab bound to the agent in the
 *   workspace it left moves to the new workspace's stage
 *   (`takeAgentTabsAlong`). If the person was focused on the agent and still
 *   is (the same workspace selected, the agent's tab in front), the window
 *   follows with that tab in front and the toast has no button.
 *
 * Otherwise the toast is `sayMade`'s. Several worktrees (a swarm, which the
 * daemon answers by taking the agent back home): nothing moves, and each
 * gets its toast.
 */
async function settle(agentId: string): Promise<void> {
  const batch = settling.get(agentId);
  settling.delete(agentId);
  if (!batch) return;
  const [only] = batch.made;
  // The new workspace has been asked for since the event: it must be listed to hold a stage.
  const listed = await batch.moving;
  if (only && batch.made.length === 1 && listed && livesThere(only)) {
    const follow =
      batch.focused && useWorkspace.getState().workspaceId === batch.selected && focusedOn(only);
    const from = workspaceAt(only.from);
    const to = workspaceAt(only.path);
    if (from !== undefined && from === to) {
      followAgentHome(agentId, to, only.path);
      letGo(only);
      if (follow) useWorkspace.getState().setCurrentWorktree(to, only.path);
      sayMade(only);
      return;
    }
    const moved =
      from !== undefined && to !== undefined ? takeAgentTabsAlong(agentId, from, to) : [];
    if (to !== undefined) followAgentHome(agentId, to, only.path);
    letGo(only);
    if (follow && moved.length > 0 && (await showWorktree(only))) {
      sayOpened(only, false);
      return;
    }
    sayMade(only);
    return;
  }
  for (const made of batch.made) sayMade(made);
  if (only) letGo(only);
}

/**
 * The agent of a draft workspace made its worktree: the draft becomes that
 * workspace, under the name the agent gave it. Selected, it stays selected
 * with the agent's tab in front; otherwise a toast offers to show it.
 */
async function draftSpawned(draftId: string, made: WorktreeSpawned): Promise<void> {
  const selected = useWorkspace.getState().workspaceId === draftId;
  // Said to the store first: if the list is late to hold the worktree, the
  // draft still becomes it when a later list does.
  const { chats } = useWorkspace.getState().workspaces.find((each) => each.id === draftId)
    ?.draft ?? { chats: [] };
  const mine = chats.includes(made.agent.id);
  const resolved =
    mine &&
    (draftWorktreeAnnounced(made.agent.id, made.path) ||
      ((await worktreeListed(made.path)) && draftWorktreeAnnounced(made.agent.id, made.path)));
  const shown = selectWorkspace(useWorkspace.getState());
  const here = resolved && selected && shown !== undefined && !!workspaceOfPath(made.path, [shown]);
  if (here) showAgentTab(shown.id, made.agent);
  sayOpened(made, !here);
  letGo(made);
}

/** The worktrees of each draft's chats that are being looked at, in the order they were announced. */
const draftWaits = new Map<string, Promise<void>>();

/** One worktree of a draft's chat at a time: the first one announced is the draft's. */
function queueDraftSpawned(draftId: string, made: WorktreeSpawned): void {
  const before = draftWaits.get(draftId) ?? Promise.resolve();
  const mine = before.then(() => draftSpawned(draftId, made)).catch(() => undefined);
  draftWaits.set(draftId, mine);
  void mine.then(() => {
    if (draftWaits.get(draftId) === mine) draftWaits.delete(draftId);
  });
}

/**
 * The worktree is the one a draft already became (the lists said so before
 * the event came): the same end as `draftSpawned`, with nothing left to wait for.
 */
function draftAlreadyThere(made: WorktreeSpawned): void {
  const selected = selectWorkspace(useWorkspace.getState());
  const here = selected !== undefined && samePath(selected.path, made.path);
  if (here) showAgentTab(selected.id, made.agent);
  sayOpened(made, !here);
  letGo(made);
}

/**
 * An agent created a worktree: its row appears. If that made it the agent's
 * home (`moved`), the agent is listed there and no longer where it was. If
 * the person is focused on that agent (the workspace it left is the selected
 * one, with the agent's tab in front), the window follows it into the new
 * workspace, unless more worktrees follow at once. Otherwise the selected
 * workspace stays, as the person may be typing in it, and a toast offers to
 * show the new one. An agent that is fanning out (`moved` false) stays where
 * it is, and so does the window.
 */
function worktreeSpawned(payload: Partial<WorktreeSpawned> | null): void {
  void refreshWorktrees();
  const path = payload?.path;
  const agent = payload?.agent;
  if (typeof path !== "string" || typeof agent?.provider !== "string") return;
  const made: WorktreeSpawned = {
    repo: payload?.repo ?? "",
    path,
    branch: payload?.branch ?? null,
    agent: {
      kind: agent.kind === "chat" ? "chat" : "terminal",
      id: typeof agent.id === "string" ? agent.id : "",
      provider: agent.provider,
      worktree: typeof agent.worktree === "string" ? agent.worktree : "",
    },
    moved: payload?.moved === true,
    from: "",
    workspace: typeof payload?.workspace === "string" ? payload.workspace : "",
  };
  // Where the agent was: the daemon says. One that does not: what the lists
  // knew before the move, else where the agent was started.
  const before = homeOfAgent(made.agent);
  made.from =
    typeof payload?.from === "string" && payload.from !== ""
      ? payload.from
      : (useAgentData.getState().staying[made.agent.id] ??
        (samePath(before, made.path) ? made.agent.worktree : before));
  // Asked before anything else changes: what the tabs show is what the person saw.
  const focused = made.moved && focusedOn(made);
  let moving: Promise<boolean> | undefined;
  if (made.moved) {
    noteMove(made.agent.kind, made.agent.id, made.path, made.from);
    moving = worktreeListed(made.path);
  }
  // The first worktree of a chat that began in a draft is that draft's.
  const draft = made.agent.kind === "chat" ? draftOfChat(made.agent.id) : undefined;
  if (draft !== undefined && windowRole() !== "pop-out") {
    queueDraftSpawned(draft, made);
    return;
  }
  const born = made.agent.kind === "chat" ? draftWorktreeOfChat(made.agent.id) : undefined;
  if (born !== undefined && samePath(born, made.path) && windowRole() !== "pop-out") {
    draftAlreadyThere(made);
    return;
  }
  const waiting = settling.get(made.agent.id);
  if (waiting) {
    waiting.made.push(made);
    return;
  }
  // A pop-out follows the first window: it never picks a workspace, nor moves tabs.
  if (windowRole() === "pop-out" || !moving) {
    sayMade(made);
    letGo(made, moving);
    return;
  }
  const agentId = made.agent.id;
  settling.set(agentId, {
    made: [made],
    moving,
    focused,
    selected: useWorkspace.getState().workspaceId,
    timer: setTimeout(() => void settle(agentId), SPAWN_SETTLE_MS),
  });
}

/**
 * Registers the repository at `path` (on the daemon's machine) and opens it
 * in its main worktree. Rejects with the daemon's own message.
 */
export async function openRepoByPath(path: string): Promise<void> {
  const mine = ++latestOpening;
  const name = trimSlash(path.trim()).split(/[\\/]/).pop() || path;
  useRepoOpening.setState({ opening: { name } });
  try {
    const repo = await addRepo(path);
    await refreshWorktrees();
    // Answered on the welcome screen: with a repository open, the switcher
    // would take the prompt for its own, and open with the keyboard in it.
    if (!useWorkspace.getState().repo) useRepoPrompt.getState().setOpen(false);
    useWorkspace.getState().openRepo(repo.id);
  } finally {
    // A newer open owns the state now; this one, done or failed, leaves it be.
    if (mine === latestOpening) useRepoOpening.setState({ opening: null });
  }
}

let latestOpening = 0;

interface RepoOpening {
  /**
   * The repository being opened by path, from the moment it is picked until
   * its workspace is on screen or the daemon refused it. Null otherwise. The
   * shell shows the stage loader ("Opening <name>…") while it is set.
   */
  opening: { name: string } | null;
}

export const useRepoOpening = create<RepoOpening>(() => ({ opening: null }));

/**
 * "Open a repository" (the welcome prompt, Mod+O). Where the window can show
 * the system's folder dialog (the desktop app on its own daemon) it does;
 * elsewhere the path has to be typed, so this asks for the path field
 * (`useRepoPrompt`), on the welcome screen or in the repository switcher.
 */
export async function askForRepository(): Promise<void> {
  // A phone opens none: the computer does.
  if (isHandheld()) return;
  if (!canPickFolder()) {
    // With no repository the field is on the welcome screen: bring that back.
    if (!useWorkspace.getState().repo) useShell.setState({ welcomeDismissed: false });
    useRepoPrompt.getState().setOpen(true);
    return;
  }
  try {
    const path = await pickFolder({ title: "Open a repository" });
    if (path) await openRepoByPath(path);
  } catch (failure) {
    toast(failure instanceof Error ? failure.message : "Could not open that repository.");
  }
}

interface RepoPrompt {
  /** The "open a repository" path field is asked for (Mod+O). */
  open: boolean;
  setOpen: (open: boolean) => void;
}

/**
 * Whether the path field for opening a repository is showing. The welcome
 * screen shows it when there is no repository, the repo switcher otherwise.
 */
export const useRepoPrompt = create<RepoPrompt>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

/**
 * Says when a new worktree did not get all the ignored files it was to get.
 * When it did there is nothing to say.
 */
function sayNotCopied(copied: Partial<WorktreeCopied> | null): void {
  const name = copied?.path?.split("/").filter(Boolean).pop();
  if (!copied || !name) return;
  if (copied.error) {
    toast(`Could not copy ignored files into ${name}: ${copied.error}`);
    return;
  }
  const first = copied.skipped?.[0];
  if (!first) return;
  const more = (copied.skipped_total ?? 1) - 1;
  toast(
    `Not copied into ${name}: ${first.path} (${first.reason})${more > 0 ? ` and ${more} more` : ""}`,
  );
}

/** Keeps the workspace store in step with the daemon. */
export function useWorkspaceSync(): void {
  const daemonStatus = useShell((state) => state.daemonStatus);

  useEffect(() => {
    if (daemonStatus === "offline") return;
    void refreshWorktrees();
    void refreshSessions();
    void refreshOpeners();
  }, [daemonStatus]);

  useEffect(() => {
    const stops = [
      subscribe((event: DaemonEvent) => {
        void refreshWorktrees();
        if (event.kind === "copied") sayNotCopied(event.payload as Partial<WorktreeCopied> | null);
        // The daemon forgets who created a worktree when it is removed.
        if (event.kind === "removed") void refreshOpeners();
      }, "worktrees"),
      subscribe((event: DaemonEvent) => {
        void refreshSessions();
        if (event.kind === "moved") agentMoved(event.payload as Partial<AgentMoved> | null);
        if (event.kind === "worktree_spawned") {
          void refreshOpeners();
          worktreeSpawned(event.payload as Partial<WorktreeSpawned> | null);
        }
      }, "agents"),
      subscribe(() => {
        void refreshWorktrees();
        void refreshSessions();
        void refreshOpeners();
      }, "connection"),
      onDaemonChange(() => {
        forgetDaemon();
        awaitFirstList();
        void refreshWorktrees();
        void refreshSessions();
        void refreshOpeners();
      }),
    ];
    return () => {
      latestWorktrees++;
      awaitFirstList();
      latestSessions++;
      latestOpeners++;
      for (const batch of settling.values()) clearTimeout(batch.timer);
      settling.clear();
      draftWaits.clear();
      for (const stop of stops) stop();
    };
  }, []);
}
