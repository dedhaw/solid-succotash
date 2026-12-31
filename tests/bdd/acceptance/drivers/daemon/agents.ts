import type { VerbContext } from "@sageox/attest";
import { daemonCall, daemonFacts, repoPath } from "./api.js";

// `/api/agents` over HTTP: seeding an agent session for a `Given`.
//
// No scenario starts a real coding agent. The agent here is a provider of the
// user's own, which Workspace supports through `<data dir>/agents/providers.toml`
// (docs/features/agents.md, "Your own providers"): a shell script that prints
// a line and then waits, like an agent waiting for its next instruction.

const PROVIDER = "standin";
const SCRIPT = "standin-agent";

/**
 * What the stand-in prints: it names its repository, so a scenario can tell
 * its own agent's terminal from another scenario's.
 */
function scriptBody(repo: string): string {
  return [`echo standin agent tidied ${repo}`, "exec sleep 600", ""].join("\n");
}

/**
 * The daemon's data dir. scripts/bdd.sh keeps it beside the fixture
 * repositories (`$WORK/data` and `$WORK/repos`); the run facts name only the
 * latter.
 */
function dataDir(ctx: VerbContext): string {
  return daemonFacts(ctx).fixtures.replace(/\/[^/]+$/, "/data");
}

interface SessionJson {
  id?: string;
  terminal_id?: string;
  status?: string;
}

export const verbs = {
  /**
   * Defines the stand-in provider on the machine and starts one session of it
   * in a fixture repository's main worktree. Scenarios share the daemon, so
   * every scenario that uses this writes the same provider file.
   */
  async startStandIn(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ running: boolean; status: number }> {
    const worktree = repoPath(ctx, body.repo);
    const script = await daemonCall(ctx, "PUT", "/api/fs/file", {
      body: { root: worktree, path: SCRIPT, content: scriptBody(body.repo) },
    });
    if (!script.ok) return { running: false, status: script.status };

    // The script is run by the shell, so it needs no execute bit, and the
    // version check is something every `sh` can answer.
    const provider = [
      "[[provider]]",
      'name = "Stand-in agent"',
      `id = "${PROVIDER}"`,
      'program = "/bin/sh"',
      `args = ["${SCRIPT}"]`,
      'version_args = ["-c", "echo standin 1"]',
      "",
    ].join("\n");
    // The folder is only there once the daemon has needed it; making it again
    // is refused, which is fine.
    await daemonCall(ctx, "POST", "/api/fs/create", {
      body: { root: dataDir(ctx), path: "agents", kind: "dir" },
    });
    const defined = await daemonCall(ctx, "PUT", "/api/fs/file", {
      body: { root: dataDir(ctx), path: "agents/providers.toml", content: provider },
    });
    if (!defined.ok) return { running: false, status: defined.status };

    const started = await daemonCall(ctx, "POST", "/api/agents/sessions", {
      body: { provider: PROVIDER, worktree, title: `Tidy ${body.repo}` },
    });
    const session = started.json as SessionJson | null;
    return { running: started.ok && session?.status === "running", status: started.status };
  },
};

export const verbsMeta = {
  startStandIn: { title: "Start a stand-in agent in a repository" },
};
