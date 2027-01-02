/**
 * Client for `/api/worktrees`. The types mirror
 * `crates/protocol/src/worktrees.rs`.
 */
import { homeOf, trimSlash } from "../../app/workspace/store";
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
  /** Uncommitted or untracked changes. Always false in a list asked for without them. */
  dirty: boolean;
  /**
   * False for a worktree that is not a workspace of the app: one neither the
   * user nor the app (or an agent in it) made, and that the user did not
   * choose to show. Missing on an older daemon: shown.
   */
  shown?: boolean;
  /**
   * Id of the workspace (`WorkspaceGroup`) that holds this worktree. Absent
   * when it is not shown, and on an older daemon (each worktree its own).
   */
  workspace?: string;
  /** How its setup command stands. Absent when it had none, or it was dismissed. */
  setup?: WorktreeSetup;
}

/** The setup command of a worktree (`npm ci`), run in a terminal of its own. */
export interface WorktreeSetup {
  /** `waiting`: the repository's command is not approved, and does not run until it is. */
  state: "waiting" | "running" | "done" | "failed";
  /** What runs, ran, or waits to be approved. */
  command: string;
  /** The user's own setting, or `.worktreesetup` in the repository. */
  source: "settings" | "repository";
  terminal_id: string | null;
  /** Null unless it ended by itself. */
  exit_code: number | null;
  /** Why it could not be started. */
  error: string | null;
  /** Put down to an agent, which can be wrong: it waits even if its command is approved. */
  credited?: boolean;
}

/** Payload of `worktrees` / `setup`. */
export interface WorktreeSetupChanged {
  repo: string;
  repo_id: string;
  path: string;
  setup: WorktreeSetup;
}

/**
 * A workspace: a named unit of work that holds one or more worktrees, kept by
 * the daemon. Mirrors `WorkspaceGroup` in `crates/protocol/src/worktrees.rs`.
 */
export interface WorkspaceGroup {
  /** `"main:<repo id>"` for the main worktree's, else `"ws_<ulid>"`. */
  id: string;
  /** Null: clients show the first worktree's branch. */
  name: string | null;
  /** Paths, in the order they joined: `[0]` is the one it was made with. */
  worktrees: string[];
  created_ms: number;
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
  /**
   * The repository's workspaces, main first, then by `created_ms`. Absent on
   * an older daemon: each shown worktree is then a workspace of its own.
   */
  workspaces?: WorkspaceGroup[];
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
  /** Id of the workspace the new worktree joins. Omitted: a new workspace of its own. */
  workspace?: string;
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

/** How a repository's new worktrees are made ready to work in. */
export interface RepoSetup {
  /** Patterns the daemon keeps, in gitignore syntax: ignored files to copy. */
  copy: string;
  /** The text of the repository's `.worktreeinclude`, whose patterns count too. */
  include: string | null;
  /** The user's setup command, run in every new worktree. Empty: the repository's, if any. */
  command: string;
  /** The text of the repository's `.worktreesetup`. */
  script: string | null;
  /** The user approved exactly that text. */
  script_approved: boolean;
  /** What a new worktree would get now: the first ones of `matches_total`. */
  matches: { path: string; dir: boolean }[];
  matches_total: number;
  /** What is wrong with the patterns or the file. */
  problems: string[];
}

/** Payload of `worktrees` / `copied`. */
export interface WorktreeCopied {
  repo: string;
  repo_id: string;
  path: string;
  copied: number;
  skipped: { path: string; reason: string }[];
  skipped_total: number;
  /** Why nothing could be copied at all. */
  error: string | null;
}

/** The part of an agent session (`GET /api/agents/sessions`) this feature reads. */
interface AgentSession {
  worktree?: string | null;
  /** The one worktree the agent belongs in. Missing on an older daemon: where it started. */
  home?: string | null;
  status?: string;
  terminal_id?: string | null;
}

/** The part of a chat session (`GET /api/agents/chats`) this feature reads. */
interface AgentChat {
  id?: string;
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
   * Running agents by worktree: each by its home (the worktree it made for
   * its work, if it did, else the one it was started in).
   */
  agents: Record<string, number>;
  /** Working directories of running terminals that are not an agent's own. */
  terminals: string[];
}

export const NO_ACTIVITY: Activity = { agents: {}, terminals: [] };

/**
 * Every repository with its worktrees. `dirty: false` leaves out the look for
 * uncommitted changes (`Worktree.dirty` is then always false), which is a
 * `git status` in every worktree: only the Worktrees page shows it. A daemon
 * from before the option looks anyway.
 */
export function listWorktrees(options: { dirty?: false } = {}): Promise<RepoWorktrees[]> {
  return api<RepoWorktrees[]>("/api/worktrees", { query: { dirty: options.dirty } });
}

/** The daemon's `OpenRepos`. */
export interface OpenRepos {
  /** The one opened last first. Null: no app on a computer has ever said. */
  paths: string[] | null;
}

/** The repositories open in Workspace on the daemon's computer. */
export function fetchOpenRepos(): Promise<OpenRepos> {
  return api<OpenRepos>("/api/worktrees/open");
}

/** Says what this window opened and closed (app/workspace/openRepos.ts). */
export function changeOpenRepos(change: {
  opened: string[];
  closed: string[];
}): Promise<OpenRepos> {
  return api<OpenRepos>("/api/worktrees/open", { method: "PATCH", body: change });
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

/** `PullFailures`, `PullComments` and theirs: see crates/protocol/src/worktrees.rs. */
export interface FailedCheck {
  name: string;
  workflow: string | null;
  result: string;
  url: string;
  log: { step: string | null; text: string; cut: boolean } | null;
  log_unavailable: string | null;
}

export interface PullFailures {
  number: number;
  url: string;
  commit: string;
  /** Its branch is in another repository: what the checks printed may be an outsider's. */
  from_fork: boolean;
  checks: FailedCheck[];
  more: number;
  running: number;
}

export interface PullComment {
  author: string;
  bot: boolean;
  /** Owns the project, is in its organization, or was invited to it. */
  member: boolean;
  body: string;
  cut: number;
  url: string;
  at: string;
}

export interface PullComments {
  number: number;
  url: string;
  threads: {
    path: string | null;
    line: number | null;
    outdated: boolean;
    comments: PullComment[];
    more: number;
  }[];
  more: number;
}

/** The failed checks of the worktree's pull request. Text somebody else wrote (ADR-015). */
export function fetchPullFailures(path: string, signal?: AbortSignal): Promise<PullFailures> {
  return api<PullFailures>("/api/worktrees/pulls/failures", { query: { path }, signal });
}

/** The open comments on it. Text somebody else wrote (ADR-015). */
export function fetchPullComments(path: string, signal?: AbortSignal): Promise<PullComments> {
  return api<PullComments>("/api/worktrees/pulls/comments", { query: { path }, signal });
}

export function addRepo(path: string): Promise<Repo> {
  return api<Repo>("/api/worktrees/repos", { method: "POST", body: { path } });
}

export function removeRepo(id: string): Promise<void> {
  return api<void>(`/api/worktrees/repos/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function fetchRepoSetup(repo: string): Promise<RepoSetup> {
  return api<RepoSetup>(`/api/worktrees/repos/${encodeURIComponent(repo)}/setup`);
}

/** What is left out stays as it is. */
export function changeRepoSetup(
  repo: string,
  change: { copy?: string; command?: string },
): Promise<RepoSetup> {
  return api<RepoSetup>(`/api/worktrees/repos/${encodeURIComponent(repo)}/setup`, {
    method: "PATCH",
    body: change,
  });
}

/**
 * Runs the setup command in a worktree, again if it ran before. `approve` is
 * the command exactly as the person was shown it. The answer is `waiting` when
 * they have to be asked first, or it reads differently by now.
 */
export function runSetup(path: string, approve?: string): Promise<WorktreeSetup> {
  return api<WorktreeSetup>("/api/worktrees/setup/run", {
    method: "POST",
    body: { path, approve },
  });
}

/** Stops saying how a worktree's setup stands. */
export function dismissSetup(path: string): Promise<void> {
  return api<void>("/api/worktrees/setup/dismiss", { method: "POST", body: { path } });
}

export function createWorktree(request: CreateWorktree): Promise<Worktree> {
  return api<Worktree>("/api/worktrees", { method: "POST", body: request });
}

export function removeWorktree(repo: string, path: string, force = false): Promise<void> {
  return api<void>("/api/worktrees", { method: "DELETE", query: { repo, path, force } });
}

/**
 * Moves a shown linked worktree into a workspace, or with `workspace: null`
 * into a new workspace of its own. The main worktree cannot move, and nothing
 * can move into main's workspace. A workspace left empty is deleted.
 */
export function moveWorktree(request: {
  repo: string;
  path: string;
  workspace: string | null;
}): Promise<void> {
  return api<void>("/api/workspaces/move", { method: "POST", body: request });
}

/** Names a workspace; null goes back to showing its first worktree's branch. */
export function renameWorkspace(id: string, name: string | null): Promise<void> {
  return api<void>(`/api/workspaces/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { name },
  });
}

/** Lists a worktree made outside the app as a workspace from now on. */
export function showWorktree(path: string): Promise<void> {
  return api<void>("/api/worktrees/show", { method: "POST", body: { path } });
}

/** Takes a worktree out of the workspaces. Nothing on disk changes. */
export function hideWorktree(path: string): Promise<void> {
  return api<void>("/api/worktrees/hide", { method: "POST", body: { path } });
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
    const key = trimSlash(path);
    agents[key] = (agents[key] ?? 0) + 1;
  };
  // An agent runs in a terminal of its own, which must not be counted twice.
  const owned = new Set<string>();
  for (const session of sessions) {
    if (session?.status !== "running" || typeof session.worktree !== "string") continue;
    count(session.home || session.worktree);
    if (typeof session.terminal_id === "string") owned.add(session.terminal_id);
  }
  // A chat whose agent is alive, working or waiting for the next message.
  for (const chat of chats) {
    if (chat?.running !== true) continue;
    if (typeof chat.worktree !== "string") continue;
    count(homeOf({ id: chat.id, worktree: chat.worktree, home: chat.home || undefined }));
  }
  return {
    agents,
    terminals: terminals
      .filter((terminal) => terminal?.running === true && typeof terminal.cwd === "string")
      .filter((terminal) => !(typeof terminal.id === "string" && owned.has(terminal.id)))
      .map((terminal) => trimSlash(terminal.cwd as string)),
  };
}

export function agentsIn(counts: Record<string, number>, path: string): number {
  return counts[trimSlash(path)] ?? 0;
}

/** How many of those terminals were started in `path` or somewhere inside it. */
export function terminalsIn(terminals: string[], path: string): number {
  const base = trimSlash(path);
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
