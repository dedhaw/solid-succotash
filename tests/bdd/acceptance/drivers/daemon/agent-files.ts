import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "./api.js";

// The files the stand-in agent changes when it may (tests/bdd/fakes/claude.mjs),
// as they are on the machine.

async function contentOf(ctx: VerbContext, repo: string, file: string): Promise<string> {
  const answer = await daemonCall(ctx, "GET", "/api/fs/file", {
    query: { root: repoPath(ctx, repo), path: file },
  });
  return (answer.json as { content?: string } | null)?.content ?? "";
}

/** What the slow job has written: "started" and "finished", in the order it happened. */
async function jobLog(ctx: VerbContext, repo: string): Promise<string[]> {
  return (await contentOf(ctx, repo, "slow-job.log")).split("\n").filter(Boolean);
}

export const verbs = {
  /** Whether a file of a repository is one line that says `text`. */
  async says(
    ctx: VerbContext,
    body: { repo: string; file: string; text: string },
  ): Promise<{ same: boolean; content: string }> {
    const content = await contentOf(ctx, body.repo, body.file);
    return { same: content === `${body.text}\n`, content };
  },

  /** Whether the slow job has started, once, and is not done. */
  async jobRunning(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ running: boolean; log: string[] }> {
    let log: string[] = [];
    for (let attempt = 0; attempt < 40 && log.length === 0; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      log = await jobLog(ctx, body.repo);
    }
    return { running: log.join() === "started", log };
  },

  /** Whether of the slow job's two runs only the second came to its end. */
  async jobLog(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ once: boolean; log: string[] }> {
    const log = await jobLog(ctx, body.repo);
    return { once: log.join() === "started,started,finished", log };
  },
};

export const verbsMeta = {
  jobRunning: { title: "See that the agent's command runs" },
  jobLog: { title: "Read how often the agent's command ran and finished" },
  says: { title: "Read a file the agent may have changed" },
};
