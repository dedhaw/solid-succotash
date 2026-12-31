import type { VerbContext } from "@sageox/attest";
import { daemonCall, spareDir, useSpare } from "./api.js";

// A machine whose daemon a scenario may restart. scripts/bdd.sh keeps a few
// spare daemons, each on its own data, and starts one again when a file
// called `restart` turns up in its folder. It counts the starts in `starts`.

async function starts(ctx: VerbContext): Promise<number> {
  try {
    const answer = await daemonCall(ctx, "GET", "/api/fs/file", {
      query: { root: spareDir(ctx), path: "starts" },
    });
    return Number((answer.json as { content?: string } | null)?.content ?? 0);
  } catch {
    // Between two runs of the daemon nobody answers.
    return 0;
  }
}

export const verbs = {
  async choose(ctx: VerbContext, body: { machine: string }): Promise<{ answers: boolean }> {
    useSpare(ctx, body.machine);
    return { answers: (await starts(ctx)) > 0 };
  },

  async restart(ctx: VerbContext): Promise<{ restarted: boolean; starts: number }> {
    const before = await starts(ctx);
    const asked = await daemonCall(ctx, "PUT", "/api/fs/file", {
      body: { root: spareDir(ctx), path: "restart", content: "now\n" },
    });
    if (!asked.ok || before === 0) return { restarted: false, starts: before };
    let now = 0;
    for (let attempt = 0; attempt < 60 && now <= before; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      now = await starts(ctx);
    }
    return { restarted: now === before + 1, starts: now };
  },
};

export const verbsMeta = {
  choose: { title: "Use a machine whose daemon can be restarted" },
  restart: { title: "Restart the machine's daemon" },
};
