/**
 * Feeds the daemon's worktrees and agent sessions into the workspace store,
 * and opens repositories by path. Mounted once per workspace window.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { fetchSessions } from "../../features/agents/api";
import { harnessName, useAttention } from "../../features/attention/store";
import { addRepo, listWorktrees } from "../../features/worktrees/api";
import { onDaemonChange } from "../../lib/daemon";
import { type DaemonEvent, subscribe } from "../../lib/events";
import { canPickFolder, pickFolder } from "../../lib/native";
import { toast } from "../overlays";
import { useShell } from "../store";
import { describeWorktree, forgetDaemon, useWorkspace } from "./store";

let latestWorktrees = 0;
let latestSessions = 0;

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

/** Payload of `agents`/`worktree_spawned`: an agent created a worktree. */
interface WorktreeSpawned {
  repo: string;
  path: string;
  branch: string | null;
  agent: { kind: "terminal" | "chat"; id: string; provider: string; worktree: string };
}

/** How long the "opened" toast stays: long enough to reach its button. */
export const SPAWNED_TOAST_MS = 8000;

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/** Selects the workspace of a worktree, opening its repository if another one is open. */
async function showWorktree(path: string): Promise<void> {
  await refreshWorktrees();
  const store = useWorkspace.getState();
  const here = store.workspaces.find((workspace) => trimSlash(workspace.id) === trimSlash(path));
  if (here) store.selectWorkspace(here.id);
  else if (describeWorktree(path)) useShell.getState().setActiveWorktree(path);
  else toast("That workspace is gone.");
}

/**
 * An agent created a worktree: its row appears, and a toast offers to show
 * it. The selected workspace stays: the user may be typing in it.
 */
function worktreeSpawned(payload: Partial<WorktreeSpawned> | null): void {
  void refreshWorktrees();
  const path = payload?.path;
  const provider = payload?.agent?.provider;
  if (typeof path !== "string" || typeof provider !== "string") return;
  const name = harnessName(provider, useAttention.getState().names);
  const branch = payload?.branch || trimSlash(path).split(/[\\/]/).pop() || path;
  toast(`${name} opened ${branch}`, {
    duration: SPAWNED_TOAST_MS,
    action: { label: "Show", run: () => void showWorktree(path) },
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
  }, [daemonStatus]);

  useEffect(() => {
    const stops = [
      subscribe(() => void refreshWorktrees(), "worktrees"),
      subscribe((event: DaemonEvent) => {
        void refreshSessions();
        if (event.kind === "worktree_spawned") {
          worktreeSpawned(event.payload as Partial<WorktreeSpawned> | null);
        }
      }, "agents"),
      subscribe(() => {
        void refreshWorktrees();
        void refreshSessions();
      }, "connection"),
      onDaemonChange(() => {
        forgetDaemon();
        void refreshWorktrees();
        void refreshSessions();
      }),
    ];
    return () => {
      latestWorktrees++;
      latestSessions++;
      for (const stop of stops) stop();
    };
  }, []);
}
