import { readFileSync } from "node:fs";
import type { RestCallAction, RestCallRaw, VerbContext } from "@sageox/attest";

/** Staged into every session by `session.fixtures` in attest.server.ts. */
const RUN_FACTS = "/fixtures/bdd-run.json";

/** Where this run's daemon is: written by scripts/bdd.sh, new every run. */
export interface DaemonFacts {
  /** `http://<lan-ip>:<port>`, no trailing slash. */
  url: string;
  token: string;
  /** Directory on the daemon's machine that holds repo-01, repo-02, ... */
  fixtures: string;
}

let cached: DaemonFacts | undefined;

/**
 * The daemon facts. Calling this registers the token as a secret of the
 * session, so everything recorded afterwards masks it. Every verb that needs
 * the token gets it from here and from nowhere else.
 */
export function daemonFacts(ctx: VerbContext): DaemonFacts {
  if (!cached) {
    let parsed: Partial<DaemonFacts>;
    try {
      parsed = JSON.parse(readFileSync(RUN_FACTS, "utf8")) as Partial<DaemonFacts>;
    } catch {
      throw new Error(`${RUN_FACTS} is missing from the session. Run the suite with \`make bdd\`.`);
    }
    const { url, token, fixtures } = parsed;
    if (!url || !token || !fixtures) throw new Error(`${RUN_FACTS} is incomplete.`);
    cached = { url: url.replace(/\/+$/, ""), token, fixtures: fixtures.replace(/\/+$/, "") };
  }
  ctx.exportPrivate("daemonToken", cached.token);
  return cached;
}

/** Absolute path, on the daemon's machine, of a fixture repository such as `repo-07`. */
export function repoPath(ctx: VerbContext, repo: string): string {
  if (!/^repo-\d{2}$/.test(repo)) {
    throw new Error(`"${repo}" is not a fixture repository name; use repo-01 .. repo-40.`);
  }
  return `${daemonFacts(ctx).fixtures}/${repo}`;
}

/** One authenticated call to the daemon's HTTP API. */
export async function daemonCall(
  ctx: VerbContext,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  options: { query?: Record<string, string>; body?: unknown } = {},
): Promise<RestCallRaw> {
  const { token } = daemonFacts(ctx);
  const action: RestCallAction = {
    executor: "rest-api",
    kind: "call",
    payload: {
      method,
      // Resolved against the rest-api executor's baseUrl (attest.server.ts).
      path,
      headers: { authorization: `Bearer ${token}` },
      query: options.query ?? {},
      bodyKind: options.body === undefined ? "none" : "json",
      body: (options.body ?? null) as RestCallAction["payload"]["body"],
      timeoutMs: 15_000,
      followRedirects: true,
      expectRedirects: null,
    },
  };
  const outcome = await ctx.dispatch(action);
  if (outcome.status !== "completed") {
    throw new Error(`The daemon did not answer ${method} ${path}.`);
  }
  return outcome.raw;
}

// This module is mostly helpers for the other drivers. It is registered as a
// driver (and so needs a verb) because only registered driver modules travel
// into the session; siblings import it as "./api.js" or "../daemon/api.js".
export const verbs = {
  /** Whether the daemon answers its health check. */
  async health(ctx: VerbContext): Promise<{ healthy: boolean }> {
    const answer = await daemonCall(ctx, "GET", "/health");
    return { healthy: answer.ok };
  },
};

export const verbsMeta = {
  health: { title: "Ask the daemon whether it is up" },
};
