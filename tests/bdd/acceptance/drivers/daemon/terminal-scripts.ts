import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "./api.js";

// Scripts for terminal scenarios, written into a fixture repository through
// `/api/fs`. A scenario can only type lowercase letters, digits and spaces,
// so anything that needs more (a trap, quotes) has to be a file it runs.

/**
 * Prints "started", then "resized" every time its terminal is told its size
 * changed (SIGWINCH), until it is stopped.
 */
const RESIZE_REPORTER = [
  "trap 'echo resized' WINCH",
  "echo started",
  "while :; do sleep 0.1; done",
  "",
].join("\n");

export const verbs = {
  /** Puts the resize-reporting script in a fixture repository's main worktree. */
  async resizeReporter(
    ctx: VerbContext,
    body: { repo: string; name: string },
  ): Promise<{ written: boolean; status: number }> {
    const saved = await daemonCall(ctx, "PUT", "/api/fs/file", {
      body: {
        root: repoPath(ctx, body.repo),
        path: body.name,
        content: RESIZE_REPORTER,
      },
    });
    return { written: saved.ok, status: saved.status };
  },
};

export const verbsMeta = {
  resizeReporter: { title: "Write a script that reports terminal resizes" },
};
