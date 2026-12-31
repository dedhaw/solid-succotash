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

/** A pull request on GitHub, as far as a worktree's badge needs it. */
export interface PullRequest {
  number: number;
  title: string;
  url: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  checks: "none" | "pending" | "passing" | "failing";
  /** Set to merge by itself once its requirements are met. */
  auto_merge: boolean;
  conflicts: boolean;
  review: "approved" | "changes_requested" | "review_required" | null;
}

/** The pull request of the branch a worktree has checked out. */
export interface WorktreePull {
  /** The worktree's path, the same string as `Worktree.path`. */
  path: string;
  branch: string;
  pull: PullRequest;
}

export interface RepoPulls {
  /** Id of the repository. */
  repo: string;
  pulls: WorktreePull[];
  /** Why nothing can be said (no `gh`, not signed in, not on GitHub); `pulls` is empty then. */
  unavailable: string | null;
}

/** The part of an agent session (`GET /api/agents/sessions`) this feature reads. */
interface AgentSession {
  worktree?: string | null;
  status?: string;
  terminal_id?: string | null;
}

/** The part of a terminal (`GET /api/terminal`) this feature reads. */
interface Terminal {
  id?: string;
  cwd?: string;
  running?: boolean;
}

/** What is running in the worktrees, as far as the daemon can say. */
export interface Activity {
  /** Running agents, counted by the worktree they were started in. */
  agents: Record<string, number>;
  /** Working directories of running terminals that are not an agent's own. */
  terminals: string[];
}

export const NO_ACTIVITY: Activity = { agents: {}, terminals: [] };

export function listWorktrees(signal?: AbortSignal): Promise<RepoWorktrees[]> {
  return api<RepoWorktrees[]>("/api/worktrees", { signal });
}

/**
 * The pull requests of the worktrees' branches, per repository. `fresh` asks
 * the daemon to ask GitHub now instead of answering from what it remembers.
 * A daemon from before pull requests rejects with a 404 `DaemonError`.
 */
export function fetchPulls(
  options: { repo?: string; fresh?: boolean; signal?: AbortSignal } = {},
): Promise<RepoPulls[]> {
  return api<RepoPulls[]>("/api/worktrees/pulls", {
    query: { repo: options.repo, fresh: options.fresh ? true : undefined },
    signal: options.signal,
  });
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

function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Running agents and terminals. Either feature may be missing or failing;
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
  const [sessions, terminals] = await Promise.all([
    list<AgentSession>("/api/agents/sessions"),
    list<Terminal>("/api/terminal"),
  ]);

  const agents: Record<string, number> = {};
  // An agent runs in a terminal of its own, which must not be counted twice.
  const owned = new Set<string>();
  for (const session of sessions) {
    if (session?.status !== "running" || typeof session.worktree !== "string") continue;
    const key = withoutTrailingSlash(session.worktree);
    agents[key] = (agents[key] ?? 0) + 1;
    if (typeof session.terminal_id === "string") owned.add(session.terminal_id);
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
