import type { VerbContext } from "@sageox/attest";
import { repoPath } from "../daemon/api.js";
import { click, clickText, fill, gone, q, see } from "./page.js";
import {
  closeSettings,
  openRepository,
  openRepositoryByPath,
  openSettings,
  selectWorktree,
  workspaces,
} from "./shell.js";

// Repositories and worktrees. A repository is opened from the welcome screen
// or the top bar, and its worktrees are the Workspaces of the sidebar (both
// in ./shell.ts). Managing them (a new worktree, refresh, removal) is the
// Settings -> Worktrees page (apps/desktop/src/features/worktrees/Panel.tsx).

/** The entry of one repository on the Worktrees page: its name carries the path as its title. */
export function repoEntry(ctx: VerbContext, repo: string): string {
  return `[role="dialog"][aria-label="Settings"] .wt-repo:has(.wt-repo-name[title=${q(repoPath(ctx, repo))}])`;
}

/** Opens Settings on the Worktrees page and waits for a repository's entry. */
export async function openWorktreesPage(ctx: VerbContext, repo: string): Promise<string> {
  await openSettings(ctx, "Worktrees");
  const entry = repoEntry(ctx, repo);
  await see(ctx, entry, `${repo} is on the Worktrees page`);
  return entry;
}

export const verbs = {
  /** Adds a repository by typing its path on the daemon's machine, on the welcome screen. */
  async addRepository(ctx: VerbContext, body: { repo: string }): Promise<{ added: boolean }> {
    await openRepositoryByPath(ctx, body.repo);
    return { added: true };
  },

  /**
   * Creates a worktree for a branch of a repository: opens the repository,
   * then uses its "new worktree" form on the Worktrees page of Settings.
   */
  async createWorktree(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ created: boolean }> {
    await openRepository(ctx, body.repo);
    const entry = await openWorktreesPage(ctx, body.repo);
    const form = `${entry} form.wt-form`;
    await clickText(
      ctx,
      { within: entry, candidates: "button", text: "New worktree in", contains: true },
      `Start a new worktree in ${body.repo}`,
    );
    await fill(ctx, `${form} input[placeholder="feature/name"]`, body.branch, "Name the branch");
    await click(ctx, `${form} button[type="submit"]`, "Create the worktree");
    // The form closes only when the daemon created it.
    await gone(ctx, form, "The new-worktree form closes");
    await closeSettings(ctx);
    return { created: true };
  },

  async select(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ selected: boolean; worktree: string }> {
    const worktree = await selectWorktree(ctx, body.repo, body.branch);
    return { selected: worktree.length > 0, worktree };
  },

  /**
   * Which worktrees the sidebar lists for a repository, and whether `branch`
   * is one. The sidebar lists the open repository's, so the repository is
   * opened first if it is not.
   */
  async listed(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ listed: boolean; worktrees: string[] }> {
    await openRepository(ctx, body.repo);
    const found = await workspaces(
      ctx,
      body.branch,
      `Read the worktrees the sidebar lists for ${body.repo}`,
      "(value) => value.path.length > 0",
    );
    return { listed: found.path.length > 0, worktrees: found.branches };
  },
};

export const verbsMeta = {
  addRepository: { title: "Add a repository by its path" },
  createWorktree: { title: "Create a worktree for a branch" },
  select: { title: "Select a worktree in the sidebar" },
  listed: { title: "Look for a worktree in the sidebar" },
};
