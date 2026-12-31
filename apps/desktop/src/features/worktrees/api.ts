/**
 * Client for `/api/worktrees`. The types mirror
 * `crates/protocol/src/worktrees.rs`.
 */
import { api } from "../../lib/daemon";

export interface Repo {
  id: string;
  /** Absolute path of the main worktree (or bare repository) on the daemon's machine. */
  path: string;
  name: string;
}

export interface Worktree {
  /** Id of the repository this worktree belongs to. */
  repo: string;
  path: string;
  /** Short branch name; null when detached or bare. */
  branch: string | null;
  /** Full commit id; null for a bare repository. */
  head: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  /** The directory is gone from disk. */
  prunable: boolean;
  /** The repository's main worktree, which cannot be removed. */
  main: boolean;
  /** Uncommitted or untracked changes. */
  dirty: boolean;
  /**
   * False for a worktree that is not a workspace of the app: one neither the
   * user nor the app (or an agent in it) made, and that the user did not
   * choose to show. Missing on an older daemon: shown.
   */
  shown?: boolean;
}

/** The worktree is kept out of the workspaces: made outside the app and not chosen. */
export function isHidden(worktree: Pick<Worktree, "shown">): boolean {
  return worktree.shown === false;
}

export interface RepoWorktrees {
  repo: Repo;
  worktrees: Worktree[];
  /** Why the worktrees could not be listed; `worktrees` is empty then. */
  error: string | null;
}

export interface CreateWorktree {
  repo: string;
  branch: string;
  /**
   * true: must create the branch. false: must exist. Omitted: check out the
   * local branch, else track the one remote that has it, else create it.
   */
  new_branch?: boolean;
  /** Start point for a new branch. Defaults to the main worktree's HEAD. */
  base?: string;
  /** Absolute or `~/…` path. Defaults to `<repo parent>/<repo name>-<branch>`. */
  path?: string;
}

/** The part of an agent session (`GET /api/agents/sessions`) this feature reads. */
interface AgentSession {
  worktree?: string | null;
  status?: string;
  terminal_id?: string | null;
}

/** The part of a chat session (`GET /api/agents/chats`) this feature reads. */
interface AgentChat {
  worktree?: string | null;
  /** The one worktree the chat belongs in. Missing on an older daemon: where it started. */
  home?: string | null;
  /** Its agent's process is alive, working or not. */
  running?: boolean;
}

/** The part of a terminal (`GET /api/terminal`) this feature reads. */
interface Terminal {
  id?: string;
  cwd?: string;
  running?: boolean;
}

/** What is running in the worktrees, as far as the daemon can say. */
export interface Activity {
  /**
   * Running agents by worktree: terminal agents by the one they were started
   * in, chats by their home (the worktree made for their work, if one was).
   */
  agents: Record<string, number>;
  /** Working directories of running terminals that are not an agent's own. */
  terminals: string[];
}

export const NO_ACTIVITY: Activity = { agents: {}, terminals: [] };

export function listWorktrees(signal?: AbortSignal): Promise<RepoWorktrees[]> {
  return api<RepoWorktrees[]>("/api/worktrees", { signal });
}

export function addRepo(path: string): Promise<Repo> {
  return api<Repo>("/api/worktrees/repos", { method: "POST", body: { path } });
}

export function removeRepo(id: string): Promise<void> {
  return api<void>(`/api/worktrees/repos/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function createWorktree(request: CreateWorktree): Promise<Worktree> {
  return api<Worktree>("/api/worktrees", { method: "POST", body: request });
}

export function removeWorktree(repo: string, path: string, force = false): Promise<void> {
  return api<void>("/api/worktrees", { method: "DELETE", query: { repo, path, force } });
}

/** Lists a worktree made outside the app as a workspace from now on. */
export function showWorktree(path: string): Promise<void> {
  return api<void>("/api/worktrees/show", { method: "POST", body: { path } });
}

/** Takes a worktree out of the workspaces. Nothing on disk changes. */
export function hideWorktree(path: string): Promise<void> {
  return api<void>("/api/worktrees/hide", { method: "POST", body: { path } });
}

function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/**
 * Running agents (terminal sessions and chats) and terminals. Any of them may be missing or failing;
 * that just means no badges and nothing to warn about.
 */
export async function activity(signal?: AbortSignal): Promise<Activity> {
  const list = async <T>(path: string): Promise<T[]> => {
    try {
      const items = await api<T[]>(path, { signal });
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  };
  const [sessions, chats, terminals] = await Promise.all([
    list<AgentSession>("/api/agents/sessions"),
    list<AgentChat>("/api/agents/chats"),
    list<Terminal>("/api/terminal"),
  ]);

  const agents: Record<string, number> = {};
  const count = (path: string) => {
    const key = withoutTrailingSlash(path);
    agents[key] = (agents[key] ?? 0) + 1;
  };
  // An agent runs in a terminal of its own, which must not be counted twice.
  const owned = new Set<string>();
  for (const session of sessions) {
    if (session?.status !== "running" || typeof session.worktree !== "string") continue;
    count(session.worktree);
    if (typeof session.terminal_id === "string") owned.add(session.terminal_id);
  }
  // A chat whose agent is alive, working or waiting for the next message.
  for (const chat of chats) {
    if (chat?.running !== true) continue;
    const home = typeof chat.home === "string" && chat.home ? chat.home : chat.worktree;
    if (typeof home === "string") count(home);
  }
  return {
    agents,
    terminals: terminals
      .filter((terminal) => terminal?.running === true && typeof terminal.cwd === "string")
      .filter((terminal) => !(typeof terminal.id === "string" && owned.has(terminal.id)))
      .map((terminal) => withoutTrailingSlash(terminal.cwd as string)),
  };
}

/** Whether two paths name the same directory, give or take a trailing slash. */
export function samePath(a: string, b: string): boolean {
  return withoutTrailingSlash(a) === withoutTrailingSlash(b);
}

export function agentsIn(counts: Record<string, number>, path: string): number {
  return counts[withoutTrailingSlash(path)] ?? 0;
}

/** How many of those terminals were started in `path` or somewhere inside it. */
export function terminalsIn(terminals: string[], path: string): number {
  const base = withoutTrailingSlash(path);
  const inside = base === "/" ? base : `${base}/`;
  return terminals.filter((cwd) => cwd === base || cwd.startsWith(inside)).length;
}

/**
 * Says what would be left without a directory if the worktree went, or null
 * when nothing would. `agents` and `terminals`: how many are running in it.
 */
export function inUse(agents: number, terminals: number): string | null {
  const parts: string[] = [];
  if (agents > 0) parts.push(agents === 1 ? "1 agent" : `${agents} agents`);
  if (terminals > 0) parts.push(terminals === 1 ? "1 terminal" : `${terminals} terminals`);
  if (parts.length === 0) return null;
  const several = agents + terminals > 1;
  return `${parts.join(" and ")} ${several ? "are" : "is"} still running in it and will be left without a directory.`;
}

/** `inUse` for one worktree, from what `activity()` said. */
export function inUseAt(running: Activity, path: string): string | null {
  return inUse(agentsIn(running.agents, path), terminalsIn(running.terminals, path));
}
