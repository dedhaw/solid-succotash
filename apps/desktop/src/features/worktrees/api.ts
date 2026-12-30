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
  /** true: must create the branch. false: must exist. Omitted: create if missing. */
  new_branch?: boolean;
  /** Start point for a new branch. Defaults to the main worktree's HEAD. */
  base?: string;
  /** Absolute path. Defaults to `<repo parent>/<repo name>-<branch>`. */
  path?: string;
}

/** The part of an agent session (`GET /api/agents/sessions`) this feature reads. */
interface AgentSession {
  worktree?: string | null;
  status?: string;
}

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

function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * How many agents are running in each worktree, keyed by worktree path.
 * The agents feature may be missing or failing; that just means no badges.
 */
export async function runningAgents(signal?: AbortSignal): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  try {
    const sessions = await api<AgentSession[]>("/api/agents/sessions", { signal });
    if (!Array.isArray(sessions)) return counts;
    for (const session of sessions) {
      if (session?.status !== "running" || typeof session.worktree !== "string") continue;
      const key = withoutTrailingSlash(session.worktree);
      counts[key] = (counts[key] ?? 0) + 1;
    }
  } catch {
    // Treated as "no agents".
  }
  return counts;
}

export function agentsIn(counts: Record<string, number>, path: string): number {
  return counts[withoutTrailingSlash(path)] ?? 0;
}
