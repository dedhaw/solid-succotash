import { appendFileSync, readFileSync } from "node:fs";
import type { RestCallAction, RestCallRaw, VerbContext } from "@sageox/attest";

/** Staged into every session by `session.fixtures` in attest.server.ts. */
const RUN_FACTS = "/fixtures/bdd-run.json";

/** Where this run's daemon is: written by scripts/bdd.sh, new every run. */
export interface DaemonFacts {
  /** `http://danas-laptop.example:<port>` (see `knowMachine`), no trailing slash. */
  url: string;
  token: string;
  /** Directory on the daemon's machine that holds repo-01, repo-02, ... */
  fixtures: string;
}

/** A daemon a scenario may restart: `spare-1`, `spare-2`, ... */
interface Spare {
  url: string;
  /** Its folder on the machine: its data, and how it is told to restart. */
  dir: string;
}

let cached: (DaemonFacts & { spares: Record<string, Spare> }) | undefined;

let known = false;

/**
 * Teaches this session's microVM the made-up name of the machine the suite runs
 * on. The browser and the API calls dial that name, so the machine's real
 * address is in no picture, request log or report. Call it before the first
 * request; later calls do nothing.
 */
export function knowMachine(): void {
  if (known) return;
  const { host, address } = JSON.parse(readFileSync(RUN_FACTS, "utf8")) as {
    host?: string;
    address?: string;
  };
  if (!host || !address) throw new Error(`${RUN_FACTS} does not say where the machine is.`);
  appendFileSync("/etc/hosts", `127.0.0.1 localhost\n${address} ${host}\n`);
  known = true;
}

/** Where a scenario keeps the name of the spare daemon it works with. */
const SPARE_KEY = "daemon.spare";

/**
 * The daemon facts. Calling this registers the token as a secret of the
 * session, so everything recorded afterwards masks it. Every verb that needs
 * the token gets it from here and from nowhere else.
 */
export function daemonFacts(ctx: VerbContext): DaemonFacts {
  if (!cached) {
    let parsed: Partial<DaemonFacts> & { spares?: Record<string, Spare> };
    try {
      parsed = JSON.parse(readFileSync(RUN_FACTS, "utf8")) as typeof parsed;
    } catch {
      throw new Error(`${RUN_FACTS} is missing from the session. Run the suite with \`make bdd\`.`);
    }
    const { url, token, fixtures, spares } = parsed;
    if (!url || !token || !fixtures) throw new Error(`${RUN_FACTS} is incomplete.`);
    knowMachine();
    cached = {
      url: url.replace(/\/+$/, ""),
      token,
      fixtures: fixtures.replace(/\/+$/, ""),
      spares: spares ?? {},
    };
  }
  ctx.exportPrivate("daemonToken", cached.token);
  const spare = spareName(ctx);
  return spare ? { ...cached, url: spareOf(spare).url } : cached;
}

function spareName(ctx: VerbContext): string | undefined {
  const name = ctx.state.get(SPARE_KEY);
  return typeof name === "string" ? name : undefined;
}

function spareOf(name: string): Spare {
  const spare = cached?.spares[name];
  if (!spare) {
    const known = Object.keys(cached?.spares ?? {}).join(", ") || "none";
    throw new Error(`There is no machine "${name}"; scripts/bdd.sh starts: ${known}.`);
  }
  return spare;
}

/** From here on the scenario works with a spare daemon: `daemonFacts` and `daemonCall` mean it. */
export function useSpare(ctx: VerbContext, name: string): void {
  daemonFacts(ctx);
  spareOf(name);
  ctx.state.set(SPARE_KEY, name);
}

/** The folder of the spare daemon this scenario works with. */
export function spareDir(ctx: VerbContext): string {
  daemonFacts(ctx);
  const name = spareName(ctx);
  if (!name) throw new Error('Put `works on the machine "spare-N"` before this step.');
  return spareOf(name).dir;
}

/** Absolute path, on the daemon's machine, of a fixture repository such as `repo-07`. */
export function repoPath(ctx: VerbContext, repo: string): string {
  if (!/^repo-\d{2}$/.test(repo)) {
    throw new Error(`"${repo}" is not a fixture repository name; use repo-01 .. repo-50.`);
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
  const spare = spareName(ctx);
  const action: RestCallAction = {
    executor: "rest-api",
    kind: "call",
    payload: {
      method,
      // Resolved against the rest-api executor's baseUrl, or the spare
      // daemon's (attest.server.ts).
      ...(spare ? { target: spare } : {}),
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
