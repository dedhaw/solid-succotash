/**
 * One agent, one workspace row: an agent's status shows on the row of the
 * worktree it belongs in (its home), not on every worktree it created, and a
 * chat begun in a draft leaves the main row when the draft has its worktree.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useShell } from "../../app/store";
import { attention, resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { ChatSession } from "../agents/chat";
import type { RepoWorktrees, Worktree } from "../worktrees/api";

const worktree = (path: string, branch: string, main = false): Worktree => ({
  repo: "r1",
  path,
  branch,
  head: "abc1234def",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main,
  dirty: false,
});

const repo = (...worktrees: Worktree[]): RepoWorktrees => ({
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees,
  error: null,
});

const MAIN = worktree("/code/app", "main", true);
const A = worktree("/code/app-a", "swarm/a");
const B = worktree("/code/app-b", "swarm/b");
const C = worktree("/code/app-c", "swarm/c");

const chat = (more: Partial<ChatSession> = {}): ChatSession => ({
  id: "c1",
  provider: "claude",
  worktree: "/code/app",
  title: "",
  status: "working",
  running: true,
  model: null,
  cost_usd: null,
  pending: [],
  subagents: [],
  started_at_ms: 1,
  updated_at_ms: 1,
  seq: 1,
  ...more,
});

const workspace = () => useWorkspace.getState();
const statuses = () =>
  Object.fromEntries(workspace().workspaces.map((each) => [each.branch, each.status]));

beforeEach(() => {
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  workspace().syncDaemon([repo(MAIN, A, B, C)], []);
  workspace().openRepo("r1");
});

describe("one agent, one workspace", () => {
  const request = {
    request_id: "r1",
    item_id: "i1",
    tool: "Bash",
    kind: "command" as const,
    target: "ls",
    at_ms: 1,
  };

  it("an agent that made three worktrees puts its one request on one row", () => {
    workspace().syncChats([
      chat({
        status: "needs",
        spawned: ["/code/app-a", "/code/app-b", "/code/app-c"],
        pending: [request],
      }),
    ]);
    expect(statuses()).toEqual({
      main: "needs",
      "swarm/a": "idle",
      "swarm/b": "idle",
      "swarm/c": "idle",
    });
    expect(attention(workspace())).toHaveLength(1);
  });

  it("a chat with a home shows there, and not where it started", () => {
    workspace().syncChats([
      chat({ status: "needs", home: "/code/app-b", spawned: ["/code/app-b"], pending: [request] }),
    ]);
    expect(statuses()).toEqual({
      main: "idle",
      "swarm/a": "idle",
      "swarm/b": "needs",
      "swarm/c": "idle",
    });
    expect(attention(workspace()).map((each) => each.branch)).toEqual(["swarm/b"]);
  });

  it("a chat begun in a draft leaves the main row for good once the draft has its worktree", () => {
    workspace().newDraft();
    workspace().noteDraftChat("draft:1", "c1");
    workspace().syncChats([chat()]);
    // While it is a draft's, the main row does not speak for it either.
    expect(statuses()).toMatchObject({ main: "idle", "New workspace": "working" });

    // Its agent made the worktree: the draft becomes that workspace, with its chat.
    workspace().syncChats([chat({ spawned: ["/code/app-a"] })]);
    expect(statuses()).toEqual({
      main: "idle",
      "swarm/a": "working",
      "swarm/b": "idle",
      "swarm/c": "idle",
    });
  });
});
