import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "./api.js";

// `/api/worktrees` over HTTP: seeding repositories for a `Given`.

export const verbs = {
  /**
   * Makes a fixture repository known to Workspace, the fast way. Scenarios
   * share one daemon, so adding it twice (a re-run) is fine.
   */
  async register(ctx: VerbContext, body: { repo: string }): Promise<{ registered: boolean }> {
    const path = repoPath(ctx, body.repo);
    const added = await daemonCall(ctx, "POST", "/api/worktrees/repos", { body: { path } });
    if (added.ok) return { registered: true };
    const listed = await daemonCall(ctx, "GET", "/api/worktrees");
    const known =
      Array.isArray(listed.json) &&
      listed.json.some((entry) => (entry as { repo?: { path?: string } })?.repo?.path === path);
    return { registered: known };
  },
};

export const verbsMeta = {
  register: { title: "Register a fixture repository with the daemon" },
};
