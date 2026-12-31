import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "./api.js";

// Seeding and checking for the editor scenarios: worktrees that come and go
// behind the window, and the exact bytes of a file on disk.

/** A file whose lines do not agree on their ending: CRLF, LF, CRLF, LF. */
const MIXED = "first line\r\nsecond line\nthird line\r\nfourth line\n";

interface Listed {
  repo: { id: string; path: string };
  worktrees: { path: string; branch: string | null }[];
}

async function listed(ctx: VerbContext, repo: string): Promise<Listed | undefined> {
  const path = repoPath(ctx, repo);
  const all = await daemonCall(ctx, "GET", "/api/worktrees");
  return (Array.isArray(all.json) ? (all.json as unknown as Listed[]) : []).find(
    (entry) => entry?.repo?.path === path,
  );
}

export const verbs = {
  /** Gives a registered repository a worktree on a new branch. */
  async createWorktree(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ created: boolean }> {
    const entry = await listed(ctx, body.repo);
    if (!entry) return { created: false };
    await daemonCall(ctx, "POST", "/api/worktrees", {
      body: { repo: entry.repo.id, branch: body.branch },
    });
    const after = await listed(ctx, body.repo);
    return { created: after?.worktrees.some((item) => item.branch === body.branch) ?? false };
  },

  /** Removes a branch's worktree from the machine, as a teammate or a script would. */
  async removeWorktree(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ removed: boolean; status: number }> {
    const entry = await listed(ctx, body.repo);
    const worktree = entry?.worktrees.find((item) => item.branch === body.branch);
    if (!entry || !worktree) return { removed: false, status: 0 };
    const answer = await daemonCall(ctx, "DELETE", "/api/worktrees", {
      query: { repo: entry.repo.id, path: worktree.path, force: "true" },
    });
    return { removed: answer.ok, status: answer.status };
  },

  /** Writes a file with mixed line endings into a repository's main worktree. */
  async seedMixedEndings(
    ctx: VerbContext,
    body: { repo: string; file: string },
  ): Promise<{ seeded: boolean }> {
    const answer = await daemonCall(ctx, "PUT", "/api/fs/file", {
      body: { root: repoPath(ctx, body.repo), path: body.file, content: MIXED },
    });
    return { seeded: answer.ok };
  },

  /**
   * Whether the seeded file on disk differs from what was seeded only by
   * `text` having been added: every line ending is the one it had.
   */
  async onlyAdded(
    ctx: VerbContext,
    body: { repo: string; file: string; text: string },
  ): Promise<{ untouched: boolean; added: boolean; onDisk: string }> {
    const answer = await daemonCall(ctx, "GET", "/api/fs/file", {
      query: { root: repoPath(ctx, body.repo), path: body.file },
    });
    const content = (answer.json as { content?: unknown } | null)?.content;
    const text = typeof content === "string" ? content : "";
    return {
      untouched: text.replace(body.text, "") === MIXED,
      added: text.includes(body.text),
      // Escaped, so the report shows which endings were written.
      onDisk: JSON.stringify(text),
    };
  },
};

export const verbsMeta = {
  createWorktree: { title: "Create a worktree for a branch through the daemon" },
  removeWorktree: { title: "Remove a worktree through the daemon" },
  seedMixedEndings: { title: "Write a file with mixed line endings" },
  onlyAdded: { title: "Compare the file on disk with what was seeded" },
};
