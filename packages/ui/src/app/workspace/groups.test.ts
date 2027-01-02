/**
 * Workspaces that hold several worktrees (`RepoWorktrees.workspaces`): one
 * stage per workspace, each tab in a worktree of its own (`Tab.wt`), and the
 * fallback to one workspace per worktree for a daemon that sends no groups.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { ChatSession } from "../../features/agents/chat";
import type { Session } from "../../features/agents/types";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { useShell } from "../store";
import {
  agentsOf,
  chatsOf,
  draftBecame,
  draftWorktreeOfChat,
  everyTab,
  isWorkspace,
  leaveWorktree,
  resetWorkspace,
  selectWorktree,
  tabRoot,
  useWorkspace,
  workspaceOfPath,
} from "./store";

const worktree = (path: string, branch: string, main = false, group?: string): Worktree => ({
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
  ...(group ? { workspace: group } : {}),
});

/** The same repository as an older daemon lists it: no groups. */
const FLAT: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [
    worktree("/code/app", "main", true),
    worktree("/code/app-auth", "auth-rework"),
    worktree("/code/app-swarm", "swarm-1"),
  ],
  error: null,
};

/** An agent in auth-rework swarmed a second worktree, which joined its workspace. */
const GROUPED: RepoWorktrees = {
  ...FLAT,
  worktrees: [
    worktree("/code/app", "main", true, "main:r1"),
    worktree("/code/app-auth", "auth-rework", false, "ws_a"),
    worktree("/code/app-swarm", "swarm-1", false, "ws_a"),
  ],
  workspaces: [
    { id: "main:r1", name: null, worktrees: ["/code/app"], created_ms: 1 },
    { id: "ws_a", name: null, worktrees: ["/code/app-auth", "/code/app-swarm"], created_ms: 2 },
  ],
};

const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [{ ...worktree("/code/site", "main", true), repo: "r2" }],
  error: null,
};

const session = (path: string, status: Session["status"], at = 1): Session => ({
  id: `s${at}`,
  provider: "claude",
  worktree: path,
  terminal_id: `t${at}`,
  title: "",
  status,
  exit_code: status === "running" ? null : 0,
  started_at_ms: at,
});

const chat = (
  path: string,
  status: ChatSession["status"],
  overrides: Partial<ChatSession> = {},
): ChatSession => ({
  id: "c1",
  provider: "codex",
  worktree: path,
  title: "",
  status,
  running: true,
  model: null,
  cost_usd: null,
  pending:
    status === "needs"
      ? [{ request_id: "r1", item_id: "i1", tool: "Bash", kind: "command", target: "ls", at_ms: 5 }]
      : [],
  subagents: [],
  started_at_ms: 10,
  updated_at_ms: 10,
  seq: 1,
  ...overrides,
});

const workspace = () => useWorkspace.getState();
const group = () => workspace().workspaces.find((candidate) => candidate.id === "ws_a");
const tabs = () => workspace().panes.flatMap((pane) => pane.tabs);
const saved = () => JSON.parse(localStorage.getItem("workspace.layout") ?? "{}");
const appKey = () =>
  Object.keys(saved().repos ?? {}).find((key) => key.endsWith("|/code/app")) ?? "";

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
});

describe("an older daemon, which sends no groups", () => {
  beforeEach(() => {
    workspace().syncDaemon([FLAT, SITE], []);
    workspace().openRepo("r1");
  });

  it("has one workspace per worktree, named by its branch read as a title, its id its path", () => {
    expect(
      workspace().workspaces.map((ws) => [ws.id, ws.name, ws.path, ws.worktrees.length]),
    ).toEqual([
      ["/code/app", "main", "/code/app", 1],
      ["/code/app-auth", "Auth rework", "/code/app-auth", 1],
      ["/code/app-swarm", "Swarm 1", "/code/app-swarm", 1],
    ]);
  });

  it("gives each worktree its own stage, as before", () => {
    selectWorktree("/code/app-auth");
    expect(workspace().workspaceId).toBe("/code/app-auth");
    workspace().openTab("term", { fresh: true });
    selectWorktree("/code/app-swarm");
    expect(workspace().workspaceId).toBe("/code/app-swarm");
    expect(tabs().map((tab) => tab.kind)).toEqual(["agent"]);
    expect(Object.keys(workspace().parked).sort()).toEqual(["/code/app", "/code/app-auth"]);
  });
});

describe("a workspace of several worktrees", () => {
  beforeEach(() => {
    workspace().syncDaemon([GROUPED, SITE], []);
    workspace().openRepo("r1");
  });

  it("is one row, named by its first worktree's branch until it has a name", () => {
    expect(workspace().workspaces.map((ws) => [ws.id, ws.name, ws.main])).toEqual([
      ["main:r1", "main", true],
      ["ws_a", "Auth rework", false],
    ]);
    expect(group()?.worktrees.map((wt) => [wt.path, wt.branch])).toEqual([
      ["/code/app-auth", "auth-rework"],
      ["/code/app-swarm", "swarm-1"],
    ]);
    // The first worktree is current until another is chosen.
    expect(group()).toMatchObject({ path: "/code/app-auth", branch: "auth-rework" });

    const NAMED: RepoWorktrees = {
      ...GROUPED,
      workspaces: GROUPED.workspaces?.map((each) =>
        each.id === "ws_a" ? { ...each, name: "Auth" } : each,
      ),
    };
    workspace().syncDaemon([NAMED, SITE], []);
    expect(group()?.name).toBe("Auth");
  });

  it("isWorkspace and workspaceOfPath know every worktree in it", () => {
    expect(isWorkspace("/code/app-swarm")).toBe(true);
    expect(workspaceOfPath("/code/app-swarm")?.id).toBe("ws_a");
    expect(workspaceOfPath("/code/app-auth/")?.id).toBe("ws_a");
    expect(workspaceOfPath("/code/app")?.id).toBe("main:r1");
    expect(workspaceOfPath("/code/elsewhere")).toBeUndefined();
  });

  it("takes the most pressing status of its worktrees, each keeping its own", () => {
    workspace().syncDaemon(null, [session("/code/app-swarm", "running", 3)]);
    workspace().syncChats([chat("/code/app-auth", "done", { unseen: true })]);
    expect(group()).toMatchObject({ status: "working", since: 3, harness: "claude" });
    expect(group()?.worktrees.map((wt) => wt.status)).toEqual(["done", "working"]);

    workspace().syncChats([chat("/code/app-auth", "needs", { updated_at_ms: 7 })]);
    expect(group()).toMatchObject({ status: "needs", harness: "codex" });
    expect(group()?.worktrees.map((wt) => wt.status)).toEqual(["needs", "working"]);
  });

  it("has the agents whose home is any of its worktrees", () => {
    const list = [
      chat("/code/app-auth", "idle", { id: "c1" }),
      chat("/code/app-swarm", "idle", { id: "c2" }),
      chat("/code/app", "idle", { id: "c3" }),
    ];
    const ws = group();
    if (!ws) throw new Error("no group");
    expect(chatsOf(ws, list).map((each) => each.id)).toEqual(["c1", "c2"]);
    const sessions = [session("/code/app-swarm", "running", 1), session("/code/app", "running", 2)];
    expect(agentsOf(ws, { chats: [], sessions }).sessions.map((each) => each.id)).toEqual(["s1"]);
    // A bare place is still the one worktree.
    expect(chatsOf({ path: "/code/app-swarm" }, list).map((each) => each.id)).toEqual(["c2"]);
  });

  it("selectWorktree selects the workspace that holds it and makes it current", () => {
    selectWorktree("/code/app-swarm");
    expect(workspace().workspaceId).toBe("ws_a");
    expect(group()?.path).toBe("/code/app-swarm");
    expect(useShell.getState().activeWorktree).toBe("/code/app-swarm");

    // Back from main: still the worktree that was current.
    selectWorktree("/code/app");
    expect(workspace().workspaceId).toBe("main:r1");
    workspace().selectWorkspace("ws_a");
    expect(useShell.getState().activeWorktree).toBe("/code/app-swarm");
  });

  it("follows a worktree selected elsewhere through useShell", () => {
    useShell.getState().setActiveWorktree("/code/app-swarm");
    expect(workspace().workspaceId).toBe("ws_a");
    expect(group()?.path).toBe("/code/app-swarm");
  });

  it("has one stage, shared by its worktrees, each tab in its own", () => {
    workspace().selectWorkspace("ws_a");
    workspace().openTab("term", { fresh: true });
    const auth = tabs()[1];
    expect(auth?.wt).toBe("/code/app-auth");
    const panes = workspace().panes;

    workspace().setCurrentWorktree("ws_a", "/code/app-swarm");
    // The same stage: nothing was parked, nothing swapped.
    expect(workspace().workspaceId).toBe("ws_a");
    expect(workspace().parked["ws_a"]).toBeUndefined();
    expect(workspace().panes.map((pane) => pane.id)).toEqual(panes.map((pane) => pane.id));
    expect(useShell.getState().activeWorktree).toBe("/code/app-swarm");

    workspace().openTab("term", { fresh: true });
    const swarm = tabs()[2];
    expect(swarm?.wt).toBe("/code/app-swarm");
    expect(tabRoot(workspace(), auth ?? {})).toBe("/code/app-auth");
    expect(tabRoot(workspace(), swarm ?? {})).toBe("/code/app-swarm");
    // The agent tab the stage started with was in auth-rework, and stays there.
    expect(tabs()[0]?.wt).toBe("/code/app-auth");
    expect(tabRoot(workspace(), tabs()[0] ?? {})).toBe("/code/app-auth");
  });

  it("a tab with no worktree of its own is in the current one", () => {
    workspace().selectWorkspace("ws_a");
    const [agent] = tabs();
    expect(agent?.wt).toBeUndefined();
    expect(tabRoot(workspace(), agent ?? {})).toBe("/code/app-auth");
  });

  it("opens a tab in the worktree asked for, and finds one only there", () => {
    workspace().selectWorkspace("ws_a");
    workspace().openTab("term", { ref: "t1" });
    workspace().openTab("term", { wt: "/code/app-swarm" });
    expect(tabs().map((tab) => [tab.kind, tab.wt ?? null])).toEqual([
      ["agent", null],
      ["term", "/code/app-auth"],
      ["term", "/code/app-swarm"],
    ]);
    // Without a worktree asked for, any terminal is the one.
    workspace().openTab("term");
    expect(tabs()).toHaveLength(3);
  });

  it("setCurrentWorktree on a workspace not selected selects nothing, and pins its parked tabs", () => {
    workspace().selectWorkspace("ws_a");
    workspace().openTab("browser", { ref: "http://x" });
    selectWorktree("/code/app");
    const parked = workspace().parked["ws_a"];
    expect(parked?.panes[0]?.tabs[1]?.wt).toBe("/code/app-auth");

    workspace().setCurrentWorktree("ws_a", "/code/app-swarm");
    expect(workspace().workspaceId).toBe("main:r1");
    expect(useShell.getState().activeWorktree).toBe("/code/app");
    expect(group()?.path).toBe("/code/app-swarm");
    // Its untouched agent tab was in auth-rework: it stays there.
    expect(workspace().parked["ws_a"]?.panes[0]?.tabs[0]?.wt).toBe("/code/app-auth");

    // Not one of its worktrees: nothing changes.
    workspace().setCurrentWorktree("ws_a", "/code/app");
    expect(group()?.path).toBe("/code/app-swarm");
  });

  it("closed tabs come back in the worktree they were in", () => {
    workspace().selectWorkspace("ws_a");
    workspace().openTab("browser", { ref: "http://x", fresh: true });
    const browser = tabs()[1];
    workspace().setCurrentWorktree("ws_a", "/code/app-swarm");
    workspace().closeTab(workspace().panes[0]?.id ?? "", browser?.id ?? "");
    workspace().reopenClosedTab();
    expect(tabs()[1]).toMatchObject({ kind: "browser", ref: "http://x", wt: "/code/app-auth" });
  });

  it("a removed current worktree gives way to another of the workspace", () => {
    selectWorktree("/code/app-swarm");
    workspace().openTab("term", { fresh: true });
    leaveWorktree("/code/app-swarm");
    expect(workspace().workspaceId).toBe("ws_a");
    expect(useShell.getState().activeWorktree).toBe("/code/app-auth");

    // The list says so too: the tab that was in it stands in the current one.
    const GONE: RepoWorktrees = {
      ...GROUPED,
      worktrees: GROUPED.worktrees.filter((wt) => wt.path !== "/code/app-swarm"),
      workspaces: GROUPED.workspaces?.map((each) =>
        each.id === "ws_a" ? { ...each, worktrees: ["/code/app-auth"] } : each,
      ),
    };
    workspace().syncDaemon([GONE, SITE], []);
    expect(group()?.worktrees.map((wt) => wt.path)).toEqual(["/code/app-auth"]);
    const term = tabs().find((tab) => tab.kind === "term");
    expect(term?.wt).toBe("/code/app-swarm");
    expect(tabRoot(workspace(), term ?? {})).toBe("/code/app-auth");
  });

  it("whose current worktree the list no longer holds moves to another of its worktrees", () => {
    selectWorktree("/code/app-swarm");
    const GONE: RepoWorktrees = {
      ...GROUPED,
      worktrees: GROUPED.worktrees.filter((wt) => wt.path !== "/code/app-swarm"),
      workspaces: GROUPED.workspaces?.map((each) =>
        each.id === "ws_a" ? { ...each, worktrees: ["/code/app-auth"] } : each,
      ),
    };
    workspace().syncDaemon([GONE, SITE], []);
    expect(workspace().workspaceId).toBe("ws_a");
    expect(useShell.getState().activeWorktree).toBe("/code/app-auth");
  });

  it("a shown worktree no group lists is a workspace of its own", () => {
    const LOOSE: RepoWorktrees = {
      ...GROUPED,
      worktrees: [...GROUPED.worktrees, worktree("/code/app-loose", "loose")],
    };
    workspace().syncDaemon([LOOSE, SITE], []);
    expect(workspace().workspaces.map((ws) => ws.id)).toEqual([
      "main:r1",
      "ws_a",
      "/code/app-loose",
    ]);
  });

  it("remembers its stage under its id, and its current worktree", () => {
    selectWorktree("/code/app-swarm");
    workspace().openTab("term", { ref: "t1" });
    expect(Object.keys(saved().repos[appKey()].stages).sort()).toEqual(["main:r1", "ws_a"]);
    expect(saved().repos[appKey()].current).toEqual({ ws_a: "/code/app-swarm" });

    // A window started afresh, in main: the workspace comes back in the worktree it was left in.
    resetWorkspace();
    workspace().syncDaemon([GROUPED, SITE], []);
    useShell.getState().setActiveWorktree("/code/app");
    expect(group()?.path).toBe("/code/app-swarm");
    workspace().selectWorkspace("ws_a");
    expect(useShell.getState().activeWorktree).toBe("/code/app-swarm");
    expect(tabs().map((tab) => tab.kind)).toEqual(["agent", "term"]);
  });
});

describe("what was kept by a worktree's path", () => {
  /** Two worktrees' stages, saved before workspaces held several worktrees. */
  function saveFlat(): void {
    const stage = (pane: string, tab: { id: string; kind: string; ref?: string }) => ({
      layout: "single",
      tree: { type: "pane", id: pane },
      panes: [{ id: pane, tabs: [tab], active: tab.id }],
      focusedPane: pane,
    });
    workspace().syncDaemon([FLAT, SITE], []);
    workspace().openRepo("r1");
    workspace().openRepo("r2");
    const store = saved();
    store.repos[appKey()] = {
      stages: {
        "/code/app": stage("p0", { id: "a0", kind: "agent" }),
        "/code/app-auth": stage("p1", { id: "t-auth", kind: "term", ref: "x1" }),
        "/code/app-swarm": stage("p2", { id: "t-swarm", kind: "browser", ref: "http://s" }),
      },
      trayTab: "files",
    };
    localStorage.setItem("workspace.layout", JSON.stringify(store));
    resetWorkspace();
  }

  it("saved stages go to the workspace that holds the worktree, their tabs staying in it", () => {
    saveFlat();
    workspace().syncDaemon([GROUPED, SITE], []);
    useShell.getState().setActiveWorktree("/code/app-swarm");
    expect(workspace().workspaceId).toBe("ws_a");
    // One stage of both, in the order they were saved.
    expect(tabs().map((tab) => [tab.id, tab.wt])).toEqual([
      ["t-auth", "/code/app-auth"],
      ["t-swarm", "/code/app-swarm"],
    ]);
    expect(Object.keys(workspace().parked)).toEqual(["main:r1"]);
    expect(workspace().parked["main:r1"]?.panes[0]?.tabs.map((tab) => tab.id)).toEqual(["a0"]);
    expect(Object.keys(saved().repos[appKey()].stages).sort()).toEqual(["main:r1", "ws_a"]);
  });

  it("stages on screen move to the workspace when the daemon starts grouping", () => {
    workspace().syncDaemon([FLAT, SITE], []);
    workspace().openRepo("r1");
    selectWorktree("/code/app-auth");
    workspace().openTab("term", { ref: "x1", fresh: true });
    selectWorktree("/code/app-swarm");
    workspace().openTab("browser", { ref: "http://s", fresh: true });
    workspace().closeTab(workspace().panes[0]?.id ?? "", tabs()[1]?.id ?? "");

    workspace().syncDaemon([GROUPED, SITE], []);
    expect(workspace().workspaceId).toBe("ws_a");
    expect(useShell.getState().activeWorktree).toBe("/code/app-swarm");
    expect(Object.keys(workspace().parked).sort()).toEqual(["main:r1"]);
    const found = everyTab(workspace()).filter((tab) => tab.kind === "term");
    expect(found.map((tab) => [tab.ref, tab.wt])).toEqual([["x1", "/code/app-auth"]]);
    // A tab closed in a worktree's stage comes back in its workspace.
    workspace().reopenClosedTab();
    expect(tabs().some((tab) => tab.kind === "browser" && tab.wt === "/code/app-swarm")).toBe(true);
  });

  it("an agent tab pinned by a worktree's path is pinned to the workspace that holds it", () => {
    workspace().syncDaemon([FLAT, SITE], []);
    workspace().openRepo("r1");
    workspace().openTab("agent", { ws: "/code/app-swarm", fresh: true });
    workspace().syncDaemon([GROUPED, SITE], []);
    expect(tabs().map((tab) => tab.ws ?? null)).toEqual([null, "ws_a"]);
  });
});

describe("a draft whose agent made a worktree in a workspace of several", () => {
  it("becomes that workspace, with the new worktree current", () => {
    workspace().syncDaemon([GROUPED, SITE], []);
    workspace().openRepo("r1");
    const draft = workspace().newDraft();
    expect(draft).toBe("draft:1");
    workspace().noteDraftChat("draft:1", "c1");
    workspace().openTab("term", { fresh: true });
    // A draft has no worktree: its tabs get the one it becomes.
    expect(tabs()[1]?.wt).toBeUndefined();

    workspace().syncChats([chat("/code/app", "working", { id: "c1", home: "/code/app-swarm" })]);
    expect(workspace().workspaceId).toBe("ws_a");
    expect(draftBecame("draft:1")).toBe("ws_a");
    expect(draftWorktreeOfChat("c1")).toBe("/code/app-swarm");
    expect(group()?.path).toBe("/code/app-swarm");
    expect(useShell.getState().activeWorktree).toBe("/code/app-swarm");
    const term = tabs().find((tab) => tab.kind === "term");
    expect(tabRoot(workspace(), term ?? {})).toBe("/code/app-swarm");
  });
});
