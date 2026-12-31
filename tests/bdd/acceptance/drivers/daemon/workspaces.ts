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

  /**
   * Whether two worktrees made by `seedPair` were deleted, folder and all,
   * and whether the repository still has their branches.
   */
  async deleted(
    ctx: VerbContext,
    body: { repo: string; first: string; second: string },
  ): Promise<{ gone: boolean; branchesKept: boolean }> {
    const root = repoPath(ctx, body.repo);
    const branches = [body.first, body.second];
    const listed = (await entryOf(ctx, body.repo))?.worktrees.map((each) => each.branch) ?? [];
    // Only an empty answer about the repository itself would make this hollow.
    let gone = listed.includes("main") && !branches.some((branch) => listed.includes(branch));
    let branchesKept = true;
    for (const branch of branches) {
      const folder = await daemonCall(ctx, "GET", "/api/fs/tree", {
        query: { root: `${root}-${branch}` },
      });
      if (folder.ok) gone = false;
      const ref = await daemonCall(ctx, "GET", "/api/fs/file", {
        query: { root, path: `.git/refs/heads/${branch}` },
      });
      if (!ref.ok) branchesKept = false;
    }
    return { gone, branchesKept };
  },
};

export const verbsMeta = {
  seedPair: { title: "Make a workspace of two worktrees through the daemon" },
  deleted: { title: "Check that worktrees are deleted and their branches kept" },
};
