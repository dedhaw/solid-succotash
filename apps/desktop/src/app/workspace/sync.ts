/**
 * Feeds the daemon's worktrees and agent sessions into the workspace store,
 * and opens repositories by path. Mounted once per workspace window.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { fetchSessions, fetchSpawned } from "../../features/agents/api";
import { showAgentTab } from "../../features/agents/show";
import { harnessName, useAttention } from "../../features/attention/store";
import { addRepo, listWorktrees } from "../../features/worktrees/api";
import { onDaemonChange } from "../../lib/daemon";
import { type DaemonEvent, subscribe } from "../../lib/events";
import { canPickFolder, pickFolder } from "../../lib/native";
import { toast } from "../overlays";
import { useShell, windowRole } from "../store";
import { describeWorktree, draftOfChat, forgetDaemon, useWorkspace } from "./store";

let latestWorktrees = 0;
let latestSessions = 0;
let latestOpeners = 0;

/** Asks the daemon for its repositories and worktrees again. */
export async function refreshWorktrees(): Promise<void> {
  const request = ++latestWorktrees;
  const selected = useShell.getState().activeWorktree;
  try {
    const list = await listWorktrees();
    // Anything that is not a list (an older daemon, a proxy's error page) says nothing.
    if (request !== latestWorktrees || !Array.isArray(list)) return;
    // A worktree selected while the list was on its way (restored at launch,
    // or just created) may be missing from it without being gone: ask again.
    const fresh = useShell.getState().activeWorktree === selected;
    useWorkspace.getState().syncDaemon(list, null, fresh);
    if (!fresh) void refreshWorktrees();
  } catch {
    // The status in the top bar already says when the daemon is unreachable.
  }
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
 * Asks for the list until it holds the worktree at `path`, which was just
 * created: an answer that was already on its way may not have it. False if it
 * never shows up.
 */
export async function worktreeListed(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await refreshWorktrees();
    if (describeWorktree(path)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** The agent named in `agents`/`worktree_spawned`. */
interface SpawningAgent {
  kind: "terminal" | "chat";
  id: string;
  provider: string;
  /** The worktree the agent itself runs in. */
  worktree: string;
}

/** Payload of `agents`/`worktree_spawned`: an agent created a worktree. */
interface WorktreeSpawned {
  repo: string;
  path: string;
  branch: string | null;
  agent: SpawningAgent;
}

/** How long the "opened" toast stays: long enough to reach its button. */
export const SPAWNED_TOAST_MS = 8000;
/**
 * How long the window waits, after the agent on screen created a worktree,
 * before it follows the agent there. A second worktree from the same agent
 * within this time means a swarm: the window stays where it is.
 */
export const SPAWN_SETTLE_MS = 1200;

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

function samePath(a: string, b: string): boolean {
  return trimSlash(a) === trimSlash(b);
}

/**
 * Selects the workspace of a worktree, opening its repository if another one
 * is open, and brings the tab of the agent that created it to the front
 * there. Returns false when the workspace is gone.
 */
async function showWorktree(path: string, agent: SpawningAgent): Promise<boolean> {
  await refreshWorktrees();
  const store = useWorkspace.getState();
  const here = store.workspaces.find((workspace) => samePath(workspace.id, path));
  if (here) store.selectWorkspace(here.id);
  else if (describeWorktree(path)) useShell.getState().setActiveWorktree(path);
  else return false;
  const shown = useWorkspace.getState().workspaceId;
  if (shown !== null && samePath(shown, path)) showAgentTab(shown, agent);
  return true;
}

/** True if the selected workspace is the one this agent started in. */
function watching(agent: SpawningAgent): boolean {
  const selected = useWorkspace.getState().workspaceId;
  return selected !== null && samePath(selected, agent.worktree);
}

function sayOpened(made: WorktreeSpawned, show: boolean): void {
  const name = harnessName(made.agent.provider, useAttention.getState().names);
  const branch = made.branch || trimSlash(made.path).split(/[\\/]/).pop() || made.path;
  const run = async () => {
    if (!(await showWorktree(made.path, made.agent))) toast("That workspace is gone.");
  };
  toast(`${name} opened ${branch}`, {
    duration: SPAWNED_TOAST_MS,
    ...(show ? { action: { label: "Show", run: () => void run() } } : {}),
  });
}

/** Worktrees the agent on screen just created, by agent id, until the window decides. */
const settling = new Map<
  string,
  { made: WorktreeSpawned[]; timer: ReturnType<typeof setTimeout> }
>();

/**
 * The wait is over. One worktree, and the user still watches the agent that
 * made it: the window goes there with the agent's tab. Several (a swarm), or
 * the user has moved on: it stays, and each worktree gets its toast.
 */
async function settle(agentId: string): Promise<void> {
  const batch = settling.get(agentId);
  settling.delete(agentId);
  if (!batch) return;
  const [only] = batch.made;
  if (
    only &&
    batch.made.length === 1 &&
    watching(only.agent) &&
    (await showWorktree(only.path, only.agent))
  ) {
    sayOpened(only, false);
    return;
  }
  for (const made of batch.made) sayOpened(made, true);
}

/**
 * The agent of a draft workspace made its worktree: the draft becomes that
 * workspace, under the name the agent gave it. Selected, it stays selected
 * with the agent's tab in front; otherwise a toast offers to show it.
 */
async function draftSpawned(draftId: string, made: WorktreeSpawned): Promise<void> {
  const selected = useWorkspace.getState().workspaceId === draftId;
  const resolved =
    (await worktreeListed(made.path)) && useWorkspace.getState().resolveDraft(draftId, made.path);
  const shown = useWorkspace.getState().workspaceId;
  const here = resolved && selected && shown !== null && samePath(shown, made.path);
  if (here) showAgentTab(shown, made.agent);
  sayOpened(made, !here);
}

/**
 * An agent created a worktree: its row appears. If the user is watching that
 * agent (its workspace is the selected one), the window follows it into the
 * new workspace, unless more worktrees follow at once. Otherwise the selected
 * workspace stays, as the user may be typing in it, and a toast offers to
 * show the new one.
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
  };
  // The first worktree of a chat that began in a draft is that draft's.
  const draft = made.agent.kind === "chat" ? draftOfChat(made.agent.id) : undefined;
  if (draft !== undefined && windowRole() !== "pop-out") {
    void draftSpawned(draft, made);
    return;
  }
  const waiting = settling.get(made.agent.id);
  if (waiting) {
    waiting.made.push(made);
    return;
  }
  // A pop-out follows the first window; it never picks a workspace itself.
  if (windowRole() === "pop-out" || !watching(made.agent)) {
    sayOpened(made, true);
    return;
  }
  const agentId = made.agent.id;
  settling.set(agentId, {
    made: [made],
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
        // The daemon forgets who created a worktree when it is removed.
        if (event.kind === "removed") void refreshOpeners();
      }, "worktrees"),
      subscribe((event: DaemonEvent) => {
        void refreshSessions();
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
        void refreshWorktrees();
        void refreshSessions();
        void refreshOpeners();
      }),
    ];
    return () => {
      latestWorktrees++;
      latestSessions++;
      latestOpeners++;
      for (const batch of settling.values()) clearTimeout(batch.timer);
      settling.clear();
      for (const stop of stops) stop();
    };
  }, []);
}
