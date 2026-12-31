/**
 * PART TWO, NOT INVERTED YET: skipped. These pin down what the sidebar rows
 * said before a chat had one home (audit findings D1 and D2): one agent on
 * several rows. Once the workspace store's single-home rule has merged they
 * are rewritten to say the opposite (one request, one row; a chat begun in a
 * draft leaves the main row when it has its worktree), and un-skipped.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useShell } from "../../app/store";
import { attention, resetWorkspace, tabWorkspace, useWorkspace } from "../../app/workspace/store";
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

describe.skip("part two (design before the single-home rule): one agent, several workspaces", () => {
  it("an agent that made three worktrees puts its one request on four rows", () => {
    workspace().syncChats([
      chat({
        status: "needs",
        spawned: ["/code/app-a", "/code/app-b", "/code/app-c"],
        pending: [
          {
            request_id: "r1",
            item_id: "i1",
            tool: "Bash",
            kind: "command",
            target: "ls",
            at_ms: 1,
          },
        ],
      }),
    ]);
    // As documented (`worksIn`): the agent is in the worktree it started in and in each it made.
    expect(statuses()).toEqual({
      main: "needs",
      "swarm/a": "needs",
      "swarm/b": "needs",
      "swarm/c": "needs",
    });
    expect(attention(workspace())).toHaveLength(4);
  });

  it("a chat begun in a draft stays on the main row for good once the draft has its worktree", () => {
    workspace().newDraft();
    workspace().noteDraftChat("draft:1", "c1");
    workspace().syncChats([chat({ spawned: ["/code/app-a"] })]);
    expect(workspace().resolveDraft("draft:1", "/code/app-a")).toBe(true);
    // The agent works in swarm/a; main, which the person never asked it in, says working too.
    expect(statuses()).toMatchObject({ main: "working", "swarm/a": "working" });
  });
});

describe.skip("part two (design before the single-home rule): agent tabs are the repository's, not the workspace's", () => {
  it("a tab opened with New agent in one workspace is still listed, with its chat, in every other", () => {
    workspace().syncChats([chat({ id: "of-a", worktree: "/code/app-a" })]);
    workspace().selectWorkspace("/code/app-a");
    // What the sidebar's Agents "+" and Mod+N do (`newAgentTab`): a tab pinned to swarm/a.
    workspace().openTab("agent", { ws: "/code/app-a", fresh: true, ref: "of-a" });

    workspace().selectWorkspace("/code/app-b");
    const tabs = workspace()
      .panes.flatMap((pane) => pane.tabs)
      .filter((tab) => tab.kind === "agent");
    // The tab strip and the sidebar's Agents list draw every one of these while swarm/b is selected.
    // Nothing on the pinned one says it is swarm/a's (the tab shows the harness, never the branch).
    expect(tabs.map((tab) => tabWorkspace(workspace(), tab)?.branch)).toEqual([
      "swarm/b",
      "swarm/a",
    ]);
    expect(tabs[1]?.ref).toBe("of-a");
  });
});
