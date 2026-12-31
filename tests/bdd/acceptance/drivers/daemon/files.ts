import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "./api.js";

// `/api/fs` over HTTP: what the daemon holds on disk, independent of any window.

export const verbs = {
  /** Adds a line at the end of a file in a fixture repository's main worktree. */
  async addLine(
    ctx: VerbContext,
    body: { repo: string; file: string; line: string },
  ): Promise<{ added: boolean; status: number }> {
    const at = { root: repoPath(ctx, body.repo), path: body.file };
    const have = await daemonCall(ctx, "GET", "/api/fs/file", { query: at });
    const content = (have.json as { content?: unknown } | null)?.content;
    if (typeof content !== "string") return { added: false, status: have.status };
    const written = await daemonCall(ctx, "PUT", "/api/fs/file", {
      body: { ...at, content: `${content}${body.line}\n` },
    });
    return { added: written.ok, status: written.status };
  },

  /** Whether a file in a fixture repository's main worktree contains `text` on disk. */
  async contains(
    ctx: VerbContext,
    body: { repo: string; file: string; text: string },
  ): Promise<{ contains: boolean; status: number }> {
    const read = await daemonCall(ctx, "GET", "/api/fs/file", {
      query: { root: repoPath(ctx, body.repo), path: body.file },
    });
    const content = (read.json as { content?: unknown } | null)?.content;
    return {
      contains: typeof content === "string" && content.includes(body.text),
      status: read.status,
    };
  },
};

export const verbsMeta = {
  addLine: { title: "Add a line to a file through the daemon" },
  contains: { title: "Read a file through the daemon and look for text" },
};
