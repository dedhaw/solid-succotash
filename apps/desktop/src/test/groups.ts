/**
 * Tests only: a repository whose workspace `ws_a` holds two worktrees
 * (auth-rework, then swarm-1), as a daemon that keeps workspaces lists it.
 */
import { useWorkspace } from "../app/workspace/store";
import type { RepoWorktrees, Worktree } from "../features/worktrees/api";

export const groupWorktree = (
  path: string,
  branch: string,
  main = false,
  group?: string,
): Worktree => ({
  repo: "r1",
  path,
  branch,
  head: "abc1234def",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main,
  dirty: false,
  ...(group ? { workspace: group } : {}),
});

export const MAIN_PATH = "/code/app";
export const AUTH_PATH = "/code/app-auth";
export const SWARM_PATH = "/code/app-swarm";

export const GROUPED: RepoWorktrees = {
  repo: { id: "r1", path: MAIN_PATH, name: "app" },
  worktrees: [
    groupWorktree(MAIN_PATH, "main", true, "main:r1"),
    groupWorktree(AUTH_PATH, "auth-rework", false, "ws_a"),
    groupWorktree(SWARM_PATH, "feat/swarm-1", false, "ws_a"),
  ],
  workspaces: [
    { id: "main:r1", name: null, worktrees: [MAIN_PATH], created_ms: 1 },
    { id: "ws_a", name: null, worktrees: [AUTH_PATH, SWARM_PATH], created_ms: 2 },
  ],
  error: null,
};

/** Opens GROUPED with `ws_a` selected. Call after `resetWorkspace()`. */
export function openGrouped(): void {
  const state = useWorkspace.getState();
  state.syncDaemon([GROUPED], []);
  state.openRepo("r1");
  useWorkspace.getState().selectWorkspace("ws_a");
}
