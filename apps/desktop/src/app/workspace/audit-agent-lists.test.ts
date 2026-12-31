/**
 * audit: what the workspace rows say about the agents in them, and what is
 * left of a workspace's agents when it is closed.
 *
 * The "design" block passes: it pins down behaviour the docs ask for that
 * shows one agent under several workspaces. The others fail where the store
 * does something a person does not expect.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { ChatSession } from "../../features/agents/chat";
import { showAgentTab } from "../../features/agents/show";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { useShell } from "../store";
import { focusedTab } from "./model";
import { attention, leaveWorktree, resetWorkspace, tabWorkspace, useWorkspace } from "./store";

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

describe("audit (design): one agent, several workspaces", () => {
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

describe("audit (design): agent tabs are the repository's, not the workspace's", () => {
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

describe("audit: a workspace is closed (its worktree removed)", () => {
  it("leaves no agent tab pinned to a workspace that is gone", () => {
    workspace().openTab("agent", { ws: "/code/app-a", fresh: true, ref: "c1" });
    workspace().syncChats([chat({ id: "c1", worktree: "/code/app-a" })]);
    workspace().selectWorkspace("/code/app-a");

    // What `closeWorkspace` (features/sidebar/actions.ts) does once the daemon agreed.
    leaveWorktree("/code/app-a");
    workspace().syncDaemon([repo(MAIN, B, C)], []);

    const pinned = workspace()
      .panes.flatMap((pane) => pane.tabs)
      .filter((tab) => tab.kind === "agent" && tab.ws === "/code/app-a");
    // Such a tab has no workspace: it shows no chat and cannot start one,
    // yet stays in the tab strip and in the sidebar's Agents list.
    expect(pinned.map((tab) => tabWorkspace(workspace(), tab)?.id ?? null)).not.toContain(null);
  });
});

describe("audit: showing an agent from a workspace's list", () => {
  it("shows the chat in the workspace it was asked for, not in a tab pinned to another", () => {
    // c1 started in main and created swarm/a: it is listed in both. Its tab is pinned to main.
    workspace().syncChats([chat({ spawned: ["/code/app-a"] })]);
    workspace().openTab("agent", { ws: "/code/app", fresh: true, ref: "c1" });
    workspace().selectWorkspace("/code/app-a");

    // The Agents tab of swarm/a, row c1.
    showAgentTab("/code/app-a", { id: "c1", kind: "chat" });
    const front = focusedTab(workspace());
    expect(front?.ref).toBe("c1");
    expect(front ? tabWorkspace(workspace(), front)?.id : null).toBe("/code/app-a");
  });
});
