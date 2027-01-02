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

/** The file a scenario leaves in the repository to tell its stand-in which branch to open. */
const CUE = "standin-cue";

/**
 * A stand-in that creates a worktree when it is told to, the way a coding
 * agent does in the middle of its work: it prints its line, waits for the
 * cue file, runs `git worktree add` for the branch named there (inside the
 * repository, under the branch's own name, like `seed` in
 * ../web/worktrees-outside.ts), and then waits again. It prints just before
 * and just after, which is the evidence the daemon needs to say this agent
 * made the worktree (docs/features/agents.md, "Worktrees an agent creates").
 */
function worktreeMakerBody(repo: string): string {
  return [
    `echo standin agent tidied ${repo}`,
    `until [ -s ${CUE} ]; do sleep 0.2; done`,
    `read -r branch < ${CUE}`,
    'echo "standin agent opens $branch"',
    'git worktree add -q -b "$branch" "$branch"',
    'echo "standin agent opened $branch"',
    "exec sleep 600",
    "",
  ].join("\n");
}

/**
 * A stand-in that says it waits for a person when it is told to, with the
 * sequence the coding agents use for it (OSC 7501, docs/features/agents.md,
 * "What a terminal agent says it is doing"). The cue file holds its question,
 * as the sequence wants it: in base64.
 */
function askerBody(repo: string): string {
  return [
    `echo standin agent tidied ${repo}`,
    `until [ -s ${CUE} ]; do sleep 0.2; done`,
    `read -r question < ${CUE}`,
    `printf '\\033]7501;state=blocked:kind=permission:msg=%s\\033\\\\' "$question"`,
    "exec sleep 600",
    "",
  ].join("\n");
}

/** Leaves a word for the stand-in in the file it waits for. */
async function cue(ctx: VerbContext, repo: string, word: string): Promise<boolean> {
  const left = await daemonCall(ctx, "PUT", "/api/fs/file", {
    body: { root: repoPath(ctx, repo), path: CUE, content: `${word}\n` },
  });
  return left.ok;
}

/**
 * The daemon's data dir. scripts/bdd.sh keeps it beside the fixture
 * repositories (`$WORK/data` and `$WORK/repos`); the run facts name only the
 * latter.
 */
function dataDir(ctx: VerbContext): string {
  return daemonFacts(ctx).fixtures.replace(/\/[^/]+$/, "/data");
}

/**
 * What the stand-in for the `claude` CLI was sent in a repository, word for
 * word, oldest first (tests/bdd/fakes/claude.mjs keeps it in its home).
 */
async function heardIn(ctx: VerbContext, repo: string): Promise<string[]> {
  const answer = await daemonCall(ctx, "GET", "/api/fs/file", {
    query: {
      root: daemonFacts(ctx).fixtures.replace(/\/[^/]+$/, "/home"),
      path: `.fake-claude/heard-${repo}.json`,
    },
  });
  const content = (answer.json as { content?: string } | null)?.content;
  return answer.ok && content ? (JSON.parse(content) as string[]) : [];
}

/** What it was sent, once there is something. */
async function firstHeard(ctx: VerbContext, repo: string): Promise<string[]> {
  let messages: string[] = [];
  for (let attempt = 0; attempt < 40 && messages.length === 0; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
    messages = await heardIn(ctx, repo);
  }
  return messages;
}

async function heardOnly(
  ctx: VerbContext,
  repo: string,
  wanted: string,
): Promise<{ heard: boolean; messages: string[] }> {
  const messages = await firstHeard(ctx, repo);
  return { heard: messages.length === 1 && messages[0] === wanted, messages };
}

/** The message Workspace makes of comments on lines that were added. */
function commentsOn(
  comments: { file: string; lines: string; quoted: string[]; comment: string }[],
): string {
  const parts = comments.map(({ file, lines, quoted, comment }) =>
    [
      `${file}, ${lines}:`,
      "```diff quoted",
      ...quoted.map((line) => `+${line}`),
      "```",
      comment,
    ].join("\n"),
  );
  return ["Comments on the changes:", ...parts].join("\n\n");
}

interface SessionJson {
  id?: string;
  terminal_id?: string;
  status?: string;
}

/**
 * Defines the stand-in provider on the machine and starts one session of it
 * in a fixture repository's main worktree, running `script`. Scenarios share
 * the daemon and the provider file, so every scenario writes the same
 * provider; what differs is the script, which is a file of the repository.
 */
async function start(
  ctx: VerbContext,
  repo: string,
  script: string,
): Promise<{ running: boolean; status: number }> {
  const worktree = repoPath(ctx, repo);
  const written = await daemonCall(ctx, "PUT", "/api/fs/file", {
    body: { root: worktree, path: SCRIPT, content: script },
  });
  if (!written.ok) return { running: false, status: written.status };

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
  // Every scenario defines the same provider in the one file. Writing it
  // again while another scenario's window asks for the providers can hand that
  // window a list without the stand-in, so it is written only when it differs.
  const have = await daemonCall(ctx, "GET", "/api/fs/file", {
    query: { root: dataDir(ctx), path: "agents/providers.toml" },
  });
  if ((have.json as { content?: string } | null)?.content !== provider) {
    const defined = await daemonCall(ctx, "PUT", "/api/fs/file", {
      body: { root: dataDir(ctx), path: "agents/providers.toml", content: provider },
    });
    if (!defined.ok) return { running: false, status: defined.status };
  }

  const started = await daemonCall(ctx, "POST", "/api/agents/sessions", {
    body: { provider: PROVIDER, worktree, title: `Tidy ${repo}` },
  });
  const session = started.json as SessionJson | null;
  return { running: started.ok && session?.status === "running", status: started.status };
}

/** The branches git lists as worktrees of a fixture repository, asked through the daemon. */
async function branchesOf(ctx: VerbContext, repo: string): Promise<string[]> {
  const path = repoPath(ctx, repo);
  const answer = await daemonCall(ctx, "GET", "/api/worktrees");
  const entries = Array.isArray(answer.json) ? answer.json : [];
  const entry = entries.find(
    (candidate) => (candidate as { repo?: { path?: string } })?.repo?.path === path,
  ) as { worktrees?: { branch: string | null }[] } | undefined;
  return (entry?.worktrees ?? []).map((worktree) => worktree.branch ?? "");
}

export const verbs = {
  /** What the chat agent of a repository was sent, and whether `message` is in it. */
  async heard(
    ctx: VerbContext,
    body: { repo: string; message: string },
  ): Promise<{ heard: boolean; messages: string[] }> {
    const messages = await heardIn(ctx, body.repo);
    return { heard: messages.includes(body.message), messages };
  },

  /** Whether the chat agent of a repository is sent `message` within a few seconds. */
  async heardSoon(
    ctx: VerbContext,
    body: { repo: string; message: string },
  ): Promise<{ heard: boolean; messages: string[] }> {
    let messages: string[] = [];
    for (let attempt = 0; attempt < 40; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      messages = await heardIn(ctx, body.repo);
      if (messages.includes(body.message)) break;
    }
    return { heard: messages.includes(body.message), messages };
  },

  /** How often the chat agent of a repository was told to go on after a restart. */
  async carriedOn(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ times: number; messages: string[] }> {
    const messages = await heardIn(ctx, body.repo);
    const closed = "The app was closed during this turn";
    return { times: messages.filter((one) => one.startsWith(closed)).length, messages };
  },

  /** Whether the chat agent of a repository was sent these messages, in this order, and no other. */
  async heardAll(
    ctx: VerbContext,
    body: { repo: string; first: string; second: string },
  ): Promise<{ heard: boolean; messages: string[] }> {
    const messages = await heardIn(ctx, body.repo);
    return {
      heard: JSON.stringify(messages) === JSON.stringify([body.first, body.second]),
      messages,
    };
  },

  /** Whether the chat agent of a repository was sent exactly this, and nothing else. */
  async heardComment(
    ctx: VerbContext,
    body: { repo: string; file: string; line: string; quoted: string; comment: string },
  ): Promise<{ heard: boolean; messages: string[] }> {
    const wanted = commentsOn([{ ...body, lines: `line ${body.line}`, quoted: [body.quoted] }]);
    return heardOnly(ctx, body.repo, wanted);
  },

  /** The same for one comment on two lines, one after the other. */
  async heardRange(
    ctx: VerbContext,
    body: {
      repo: string;
      file: string;
      from: string;
      to: string;
      first: string;
      last: string;
      comment: string;
    },
  ): Promise<{ heard: boolean; messages: string[] }> {
    const lines = `lines ${body.from} to ${body.to}`;
    const wanted = commentsOn([{ ...body, lines, quoted: [body.first, body.last] }]);
    return heardOnly(ctx, body.repo, wanted);
  },

  /** The same for two comments, each on a line of a file of its own. */
  async heardTwo(
    ctx: VerbContext,
    body: { repo: string; file: string; comment: string; other: string; second: string },
  ): Promise<{ heard: boolean; messages: string[] }> {
    // One message, with each comment under its file and in the order written.
    const messages = await firstHeard(ctx, body.repo);
    const [message = ""] = messages;
    const parts = message.split("\n\n").slice(1);
    const about = (part: string | undefined, file: string, comment: string) =>
      part !== undefined && part.startsWith(`${file}, line `) && part.endsWith(`\n${comment}`);
    return {
      heard:
        messages.length === 1 &&
        parts.length === 2 &&
        about(parts[0], body.file, body.comment) &&
        about(parts[1], body.other, body.second),
      messages,
    };
  },

  /** Starts an agent CLI in a terminal, as Dana may have done before: a stand-in, as in a chat. */
  async startInTerminal(
    ctx: VerbContext,
    body: { harness: string; repo: string },
  ): Promise<{ running: boolean; status: number }> {
    // Only one that has a stand-in (tests/bdd/fakes).
    const provider = { Codex: "codex", Antigravity: "agy" }[body.harness];
    if (!provider) throw new Error(`"${body.harness}" has no stand-in to run in a terminal.`);
    const started = await daemonCall(ctx, "POST", "/api/agents/sessions", {
      body: { provider, worktree: repoPath(ctx, body.repo) },
    });
    const session = started.json as SessionJson | null;
    return { running: started.ok && session?.status === "running", status: started.status };
  },

  /** Starts a stand-in agent that prints a line and then waits. */
  async startStandIn(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ running: boolean; status: number }> {
    return start(ctx, body.repo, scriptBody(body.repo));
  },

  /** Starts a stand-in agent that creates a worktree once `makeWorktree` tells it to. */
  async startWorktreeMaker(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ running: boolean; status: number }> {
    return start(ctx, body.repo, worktreeMakerBody(body.repo));
  },

  /** Starts a stand-in agent that waits for a person once `needPerson` tells it to. */
  async startAsker(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ running: boolean; status: number }> {
    return start(ctx, body.repo, askerBody(body.repo));
  },

  /** Has the stand-in started by `startAsker` say that it waits for an answer to `question`. */
  async needPerson(
    ctx: VerbContext,
    body: { repo: string; question: string },
  ): Promise<{ told: boolean }> {
    const question = Buffer.from(body.question).toString("base64");
    return { told: await cue(ctx, body.repo, question) };
  },

  /**
   * Tells the stand-in started by `startWorktreeMaker` to create a worktree
   * for a new branch, and waits until git lists it. The agent does the work:
   * this only leaves the branch's name where the agent's script looks for it.
   * Nothing in the window is touched, so what the window then does is its own
   * doing.
   */
  async makeWorktree(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ created: boolean; worktrees: string[] }> {
    if (!/^[a-z0-9]+$/.test(body.branch)) {
      throw new Error(`"${body.branch}": use lowercase letters and digits for the branch.`);
    }
    if (!(await cue(ctx, body.repo, body.branch))) return { created: false, worktrees: [] };
    // Nothing on screen is asked: the Then steps are about what the window
    // does by itself. Git is, until the agent's worktree is there.
    let worktrees: string[] = [];
    for (let attempt = 0; attempt < 60; attempt++) {
      worktrees = await branchesOf(ctx, body.repo);
      if (worktrees.includes(body.branch)) return { created: true, worktrees };
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { created: false, worktrees };
  },
};

export const verbsMeta = {
  heard: { title: "Look for a message among those the agent was sent" },
  carriedOn: { title: "Count how often the agent was told to go on" },
  heardAll: { title: "Read all the agent was sent" },
  heardComment: { title: "Read what the agent was sent" },
  heardRange: { title: "Read what the agent was sent about several lines" },
  heardTwo: { title: "Read what the agent was sent with two comments" },
  startInTerminal: { title: "Start an agent CLI in a terminal of a repository" },
  startStandIn: { title: "Start a stand-in agent in a repository" },
  startWorktreeMaker: { title: "Start a stand-in agent that creates a worktree when told to" },
  startAsker: { title: "Start a stand-in agent that asks when told to" },
  needPerson: { title: "Have the stand-in agent wait for a person" },
  makeWorktree: { title: "Tell the stand-in agent to create a worktree" },
};
