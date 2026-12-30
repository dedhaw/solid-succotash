import type { VerbContext } from "@sageox/attest";
import { repoPath } from "../daemon/api.js";
import { click, clickText, fill, gone, q, read, see, textOf } from "./page.js";

// The Worktrees section of the sidebar (apps/desktop/src/features/worktrees/Panel.tsx).

/** The sidebar entry of one repository: its name carries the path as its title. */
export function repoEntry(ctx: VerbContext, repo: string): string {
  return `.wt-repo:has(.wt-repo-name[title=${q(repoPath(ctx, repo))}])`;
}

/** Selects a worktree of a repository by its branch, as a click in the sidebar. */
export async function selectWorktree(
  ctx: VerbContext,
  repo: string,
  branch: string,
): Promise<string> {
  const entry = repoEntry(ctx, repo);
  await see(ctx, entry, `${repo} is in the sidebar`);
  await clickText(
    ctx,
    { within: entry, candidates: ".wt-select", text: branch },
    `Select the ${branch} worktree of ${repo}`,
  );
  await see(ctx, `${entry} .wt-select[aria-current="true"]`, "The worktree is marked as selected");
  return (await textOf(ctx, ".topbar-worktree", "Read the selected worktree in the top bar")) ?? "";
}

export const verbs = {
  /** Adds a repository by typing its path on the daemon's machine. */
  async addRepository(ctx: VerbContext, body: { repo: string }): Promise<{ added: boolean }> {
    await see(ctx, ".wt-add input", "The add-repository field is ready");
    await fill(ctx, ".wt-add input", repoPath(ctx, body.repo), "Type the repository's path");
    await click(ctx, '.wt-add button[type="submit"]', "Add the repository");
    return { added: true };
  },

  /** Creates a worktree for a branch with the repository's "new worktree" form. */
  async createWorktree(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ created: boolean }> {
    const entry = repoEntry(ctx, body.repo);
    const form = `${entry} form.wt-form`;
    await see(ctx, entry, `${body.repo} is in the sidebar`);
    await clickText(
      ctx,
      {
        within: entry,
        candidates: ".wt-repo-head button",
        text: "New worktree in",
        contains: true,
      },
      `Start a new worktree in ${body.repo}`,
    );
    await fill(ctx, `${form} input[placeholder="feature/name"]`, body.branch, "Name the branch");
    await click(ctx, `${form} button[type="submit"]`, "Create the worktree");
    // The form closes only when the daemon created it.
    await gone(ctx, form, "The new-worktree form closes");
    return { created: true };
  },

  async select(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ selected: boolean; worktree: string }> {
    const worktree = await selectWorktree(ctx, body.repo, body.branch);
    return { selected: worktree.length > 0, worktree };
  },

  /** Which worktrees the sidebar lists for a repository, and whether `branch` is one. */
  async listed(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ listed: boolean; worktrees: string[] }> {
    const entry = repoEntry(ctx, body.repo);
    const project = `(repo) => ({
      worktrees: Array.from(repo.querySelectorAll(".wt-list .wt-select")).map((row) =>
        (row.textContent ?? "").trim(),
      ),
    })`;
    const found = await read<{ worktrees: string[] }>(
      ctx,
      entry,
      project,
      `Read the worktrees listed under ${body.repo}`,
      { done: `(value) => value.worktrees.includes(${JSON.stringify(body.branch)})` },
    );
    const worktrees = found?.worktrees ?? [];
    return { listed: worktrees.includes(body.branch), worktrees };
  },
};

export const verbsMeta = {
  addRepository: { title: "Add a repository by its path" },
  createWorktree: { title: "Create a worktree for a branch" },
  select: { title: "Select a worktree in the sidebar" },
  listed: { title: "Look for a worktree in the sidebar" },
};
