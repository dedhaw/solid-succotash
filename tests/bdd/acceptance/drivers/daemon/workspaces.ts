import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "./api.js";

// Workspaces over HTTP (docs/features/worktrees.md, "Workspaces: groups of
// worktrees"): seeding for a `Given`. Workspace shows a workspace as one row
// of the sidebar, with one stage, whatever number of worktrees it holds.

interface Entry {
  repo: { id: string; path: string };
  worktrees: { path: string; branch: string | null; workspace?: string }[];
}

async function entryOf(ctx: VerbContext, repo: string): Promise<Entry | undefined> {
  const path = repoPath(ctx, repo);
  const all = await daemonCall(ctx, "GET", "/api/worktrees");
  return (Array.isArray(all.json) ? (all.json as unknown as Entry[]) : []).find(
    (entry) => entry?.repo?.path === path,
  );
}

/** Id of the workspace that holds a branch's worktree; "" when there is none. */
async function workspaceOf(ctx: VerbContext, repo: string, branch: string): Promise<string> {
  const entry = await entryOf(ctx, repo);
  return entry?.worktrees.find((worktree) => worktree.branch === branch)?.workspace ?? "";
}

export const verbs = {
  /** Makes two worktrees on new branches and puts them in one workspace. */
  async seedPair(
    ctx: VerbContext,
    body: { repo: string; first: string; second: string },
  ): Promise<{ together: boolean }> {
    const entry = await entryOf(ctx, body.repo);
    if (!entry) return { together: false };
    await daemonCall(ctx, "POST", "/api/worktrees", {
      body: { repo: entry.repo.id, branch: body.first },
    });
    const workspace = await workspaceOf(ctx, body.repo, body.first);
    if (!workspace) return { together: false };
    await daemonCall(ctx, "POST", "/api/worktrees", {
      body: { repo: entry.repo.id, branch: body.second, workspace },
    });
    return { together: (await workspaceOf(ctx, body.repo, body.second)) === workspace };
  },
};

export const verbsMeta = {
  seedPair: { title: "Make a workspace of two worktrees through the daemon" },
};
