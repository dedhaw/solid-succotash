import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "./api.js";

// The files the stand-in agent changes when it may (tests/bdd/fakes/claude.mjs),
// as they are on the machine.

export const verbs = {
  /** Whether a file of a repository is one line that says `text`. */
  async says(
    ctx: VerbContext,
    body: { repo: string; file: string; text: string },
  ): Promise<{ same: boolean; content: string }> {
    const answer = await daemonCall(ctx, "GET", "/api/fs/file", {
      query: { root: repoPath(ctx, body.repo), path: body.file },
    });
    const content = (answer.json as { content?: string } | null)?.content ?? "";
    return { same: content === `${body.text}\n`, content };
  },
};

export const verbsMeta = {
  says: { title: "Read a file the agent may have changed" },
};
