import { beforeEach, describe, expect, it } from "vitest";
import type { ChatSession } from "../../features/agents/chat";
import type { AgentReport, Session } from "../../features/agents/types";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { useShell } from "../store";
import { focusedTab } from "./model";
import {
  attention,
  describeWorktree,
  draftBecame,
  draftOfChat,
  everyPane,
  everyTab,
  findTabAnywhere,
  forgetDaemon,
  leaveRepo,
  leaveWorktree,
  onTabsDropped,
  resetWorkspace,
  selectCanReopen,
  selectSidebarShown,
  selectSolo,
  selectTrayPlace,
  selectTrayVisible,
  selectWorktree,
  setCloseGuard,
  showTab,
  stageKey,
  tabHome,
  tabRoot,
  tabWorkspace,
  useWorkspace,
} from "./store";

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

const APP: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  // Listed out of order: main still comes first.
  worktrees: [worktree("/code/app-login", "feat/login"), worktree("/code/app", "main", true)],
  error: null,
};

const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [{ ...worktree("/code/site", "main", true), repo: "r2" }],
  error: null,
};

const session = (worktreePath: string, status: Session["status"], at = 1): Session => ({
  id: `s${at}`,
  provider: "claude",
  worktree: worktreePath,
  terminal_id: `t${at}`,
  title: "",
  status,
  exit_code: status === "running" ? null : 0,
  started_at_ms: at,
});

const workspace = () => useWorkspace.getState();

beforeEach(() => {
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  workspace().syncDaemon([APP, SITE], []);
});

describe("how long an agent has been working", () => {
  it("is the start of the newest session still running in the worktree", () => {
    workspace().openRepo("r1");
    workspace().syncDaemon(null, [
      session("/code/app-login", "finished", 5),
      session("/code/app-login", "running", 9),
    ]);
    const [main, login] = workspace().workspaces;
    expect(login).toMatchObject({ status: "working", since: 9 });
    expect(main?.since).toBeNull();
    workspace().syncDaemon(null, [session("/code/app-login", "finished", 9)]);
    // Its program has ended and no tab shows it: nothing of it is left here.
    expect(workspace().workspaces[1]).toMatchObject({ status: "idle", since: null });
  });
});

describe("opening and closing a repository", () => {
  it("starts on the welcome screen: no repository, the sidebar a pill, no tray", () => {
    expect(workspace().repo).toBeNull();
    expect(workspace().repos.map((repo) => repo.name)).toEqual(["app", "site"]);
    expect(selectSidebarShown(workspace())).toBe(false);
    expect(selectTrayVisible(workspace())).toBe(false);
  });

  it("opens a repository in its main worktree, with one workspace per worktree", () => {
    workspace().openRepo("r1");
    expect(workspace().repo).toMatchObject({ id: "r1", name: "app" });
    expect(workspace().workspaces.map((ws) => [ws.branch, ws.main])).toEqual([
      ["main", true],
      ["feat/login", false],
    ]);
    expect(workspace().workspaceId).toBe("/code/app");
    expect(useShell.getState().activeWorktree).toBe("/code/app");
    expect(selectSolo(workspace())).toBe(true);
    expect(selectSidebarShown(workspace())).toBe(true);
    expect(selectTrayVisible(workspace())).toBe(true);
  });

  it("closes back to the welcome screen when it was the only one open", () => {
    workspace().openRepo("r1");
    useShell.getState().dismissWelcome();
    workspace().closeRepo();
    expect(workspace().repo).toBeNull();
    expect(workspace().workspaces).toEqual([]);
    expect(workspace().openRepos).toEqual([]);
    expect(useShell.getState()).toMatchObject({ activeWorktree: null, welcomeDismissed: false });
  });

  it("follows a worktree selected elsewhere, switching repository if need be", () => {
    workspace().openRepo("r1");
    useShell.getState().setActiveWorktree("/code/site");
    expect(workspace().repo?.id).toBe("r2");
    expect(workspace().workspaceId).toBe("/code/site");
    useShell.getState().setActiveWorktree(null);
    expect(workspace().repo).toBeNull();
  });

  it("stands a worktree in for its repository until the daemon has listed it", () => {
    resetWorkspace();
    useShell.getState().setActiveWorktree("/code/app-login");
    expect(workspace().repo).toMatchObject({ name: "app-login", provisional: true });
    expect(workspace().workspaceId).toBe("/code/app-login");

    workspace().syncDaemon([APP], []);
    expect(workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().workspaces).toHaveLength(2);
  });

  it("keeps the repository on screen, unconfirmed, when the window switches daemon", () => {
    workspace().openRepo("r1");
    workspace().openTab("term");
    const panes = workspace().panes;
    forgetDaemon();
    expect(workspace().repos).toEqual([]);
    expect(workspace().repo).toMatchObject({ id: "r1", provisional: true });
    expect(useShell.getState().activeWorktree).toBe("/code/app");

    workspace().syncDaemon([APP], []);
    expect(workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(workspace().panes).toEqual(panes);
  });

  it("goes to main when the selected worktree is removed, and to welcome with its repository", () => {
    // Opened straight into the worktree: there is no workspace used before it.
    useShell.getState().setActiveWorktree("/code/app-login");
    workspace().syncDaemon([{ ...APP, worktrees: APP.worktrees.slice(1) }, SITE], null);
    expect(workspace().workspaceId).toBe("/code/app");
    expect(useShell.getState().activeWorktree).toBe("/code/app");

    // No other repository is open: the one that is listed was never opened.
    workspace().syncDaemon([SITE], null);
    expect(workspace().repo).toBeNull();
    expect(workspace().openRepos).toEqual([]);
    expect(useShell.getState().activeWorktree).toBeNull();
  });
});

describe("the open repositories", () => {
  const CART = worktree("/code/app-cart", "fix/cart");
  const APP3: RepoWorktrees = { ...APP, worktrees: [...APP.worktrees, CART] };
  const DOCS: RepoWorktrees = {
    repo: { id: "r3", path: "/code/docs", name: "docs" },
    worktrees: [{ ...worktree("/code/docs", "main", true), repo: "r3" }],
    error: null,
  };
  const without = (entry: RepoWorktrees, path: string): RepoWorktrees => ({
    ...entry,
    worktrees: entry.worktrees.filter((candidate) => candidate.path !== path),
  });

  beforeEach(() => workspace().syncDaemon([APP3, SITE, DOCS], null));

  it("are those that were opened or selected, most recently used first", () => {
    expect(workspace().openRepos).toEqual([]);
    workspace().openRepo("r1");
    workspace().openRepo("r2");
    expect(workspace().openRepos).toEqual(["/code/site", "/code/app"]);
    // Selected from elsewhere (the bell, a pop-out) counts too.
    useShell.getState().setActiveWorktree("/code/app-login");
    expect(workspace().openRepos).toEqual(["/code/app", "/code/site"]);
    // Listed by the daemon is not open.
    expect(workspace().repos).toHaveLength(3);
  });

  it("closing one shows the one used before it, in the workspace last selected there", () => {
    workspace().openRepo("r3");
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    workspace().openRepo("r2");
    useShell.getState().dismissWelcome();

    workspace().closeRepo();
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");
    expect(workspace().openRepos).toEqual(["/code/app", "/code/docs"]);

    workspace().closeRepo();
    expect(workspace().repo?.id).toBe("r3");
    expect(workspace().workspaceId).toBe("/code/docs");

    // Only the last one closed leads to the welcome screen.
    workspace().closeRepo();
    expect(workspace().repo).toBeNull();
    expect(useShell.getState()).toMatchObject({ activeWorktree: null, welcomeDismissed: false });
  });

  it("switching back to one returns to its last workspace, and to its tabs", () => {
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("term");
    const panes = workspace().panes;
    workspace().openRepo("r2");
    workspace().openRepo("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().panes).toEqual(panes);

    // Closed, it is forgotten: opened again it starts in main.
    workspace().closeRepo();
    expect(workspace().repo?.id).toBe("r2");
    workspace().openRepo("r1");
    expect(workspace().workspaceId).toBe("/code/app");
  });

  it("a removed workspace gives way to the one used before it, not always to main", () => {
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    workspace().selectWorkspace("/code/app-cart");
    workspace().syncDaemon([without(APP3, "/code/app-cart"), SITE, DOCS], null);
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");

    // The one before that is gone as well by now: main is what is left.
    workspace().selectWorkspace("/code/app");
    workspace().selectWorkspace("/code/app-login");
    workspace().syncDaemon([APP3, SITE, DOCS], null);
    workspace().selectWorkspace("/code/app-cart");
    workspace().syncDaemon(
      [without(without(APP3, "/code/app-cart"), "/code/app-login"), SITE, DOCS],
      null,
    );
    expect(workspace().workspaceId).toBe("/code/app");
  });

  it("a workspace that is not selected goes without moving the selection", () => {
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-cart");
    workspace().selectWorkspace("/code/app-login");
    workspace().syncDaemon([without(APP3, "/code/app-cart"), SITE, DOCS], null);
    expect(workspace().workspaceId).toBe("/code/app-login");
    // And it is no longer somewhere to go back to.
    workspace().syncDaemon([without(without(APP3, "/code/app-cart"), "/code/app-login")], null);
    expect(workspace().workspaceId).toBe("/code/app");
  });

  it("when the repository on screen is removed, another open one shows", () => {
    workspace().openRepo("r2");
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    workspace().syncDaemon([SITE, DOCS], null);
    expect(workspace().repo?.id).toBe("r2");
    expect(useShell.getState().activeWorktree).toBe("/code/site");
    expect(workspace().openRepos).toEqual(["/code/site"]);
  });

  it("when its last workspace disappears, another open one shows", () => {
    workspace().openRepo("r2");
    workspace().openRepo("r1");
    workspace().syncDaemon([{ ...APP3, worktrees: [] }, SITE, DOCS], null);
    expect(workspace().repo?.id).toBe("r2");
    expect(workspace().openRepos).toEqual(["/code/site"]);
  });

  it("a repository the daemon stops listing is no longer open", () => {
    workspace().openRepo("r2");
    workspace().openRepo("r1");
    workspace().syncDaemon([APP3, DOCS], null);
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().openRepos).toEqual(["/code/app"]);
    workspace().closeRepo();
    expect(workspace().repo).toBeNull();
  });

  it("a repository that cannot be read for a moment stays as it is", () => {
    workspace().openRepo("r2");
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    const unread: RepoWorktrees = { ...APP3, worktrees: [], error: "git: index.lock exists" };
    workspace().syncDaemon([unread, SITE, DOCS], null);
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().workspaces).toHaveLength(3);
    expect(workspace().openRepos).toEqual(["/code/app", "/code/site"]);

    // Nor does the other one lose its place while it cannot be read.
    workspace().syncDaemon([APP3, { ...SITE, worktrees: [], error: "busy" }, DOCS], null);
    workspace().closeRepo();
    expect(useShell.getState().activeWorktree).toBe("/code/site");
    workspace().syncDaemon([APP3, SITE, DOCS], null);
    expect(workspace().repo).toEqual({ id: "r2", path: "/code/site", name: "site" });
  });

  it("a worktree nobody lists does not stand in for a repository once the list is known", () => {
    workspace().openRepo("r2");
    workspace().openRepo("r1");
    useShell.getState().setActiveWorktree("/code/gone");
    // Until the list says otherwise it is one more workspace of the repository on screen.
    expect(workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(workspace().workspaceId).toBe("/code/gone");
    workspace().syncDaemon([APP3, SITE, DOCS], null);
    expect(workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(useShell.getState().activeWorktree).toBe("/code/app");

    // With nothing open, that is the welcome screen.
    workspace().closeRepo();
    workspace().closeRepo();
    useShell.getState().setActiveWorktree("/code/gone");
    workspace().syncDaemon([APP3, SITE, DOCS], null);
    expect(workspace().repo).toBeNull();
    expect(useShell.getState().activeWorktree).toBeNull();
  });

  it("a list asked for before the worktree was selected cannot say it is gone", () => {
    workspace().openRepo("r1");
    useShell.getState().setActiveWorktree("/code/app-new");
    expect(workspace().workspaceId).toBe("/code/app-new");
    workspace().syncDaemon([APP3, SITE, DOCS], null, false);
    expect(useShell.getState().activeWorktree).toBe("/code/app-new");
    // Nor while a repository that may hold it cannot be read.
    workspace().syncDaemon([APP3, { ...SITE, worktrees: [], error: "busy" }, DOCS], null);
    expect(useShell.getState().activeWorktree).toBe("/code/app-new");

    workspace().syncDaemon([APP3, SITE, DOCS], null);
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().workspaceId).toBe("/code/app");
  });

  it("leaveWorktree: a worktree removed here gives way at once, before the list says so", () => {
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    workspace().selectWorkspace("/code/app-cart");
    // Not the one on screen: only forgotten.
    leaveWorktree("/code/app-login");
    expect(workspace().workspaceId).toBe("/code/app-cart");
    leaveWorktree("/code/app-cart/");
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().workspaceId).toBe("/code/app");
  });

  it("leaveRepo: a repository removed here gives way to another open one, else to welcome", () => {
    workspace().openRepo("r2");
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    // Not the one on screen: only closed.
    leaveRepo("/code/site");
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().openRepos).toEqual(["/code/app"]);
    workspace().openRepo("r3");
    workspace().openRepo("r1");
    leaveRepo("/code/app", ["/code/app", "/code/app-login", "/code/app-cart"]);
    expect(workspace().repo?.id).toBe("r3");
    leaveRepo("/code/docs", ["/code/docs"]);
    expect(workspace().repo).toBeNull();
  });
});

describe("workspaces", () => {
  beforeEach(() => workspace().openRepo("r1"));

  it("selecting one makes it the active worktree", () => {
    workspace().selectWorkspace("/code/app-login");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");
    workspace().selectWorkspace("/nowhere");
    expect(workspace().workspaceId).toBe("/code/app-login");
  });

  it("take their harness and status from the agent sessions", () => {
    workspace().syncDaemon(null, [
      session("/code/app-login", "finished", 1),
      session("/code/app-login/", "running", 2),
      session("/code/app", "failed", 3),
    ]);
    expect(workspace().workspaces).toMatchObject([
      { branch: "main", harness: null, status: "idle" },
      { branch: "feat/login", harness: "claude", status: "working" },
    ]);
    workspace().syncDaemon(null, []);
    expect(workspace().workspaces.map((ws) => ws.status)).toEqual(["idle", "idle"]);
  });

  it("have the status a terminal agent gives itself, since when it does", () => {
    const says = (state: AgentReport["state"]) => {
      const report = { state, question: false, message: null, at_ms: 50 };
      workspace().syncDaemon(null, [{ ...session("/code/app-login", "running", 2), report }]);
      return workspace().workspaces[1];
    };
    expect(says("needs")).toMatchObject({ status: "needs", since: 50 });
    expect(attention(workspace()).map((ws) => ws.branch)).toEqual(["feat/login"]);
    expect(says("working")).toMatchObject({ status: "working", since: 50 });
    // Done since it said so.
    expect(says("done")).toMatchObject({ status: "done", since: 50 });
    expect(says("idle")).toMatchObject({ status: "idle", since: null });
  });

  it("can be marked as needing a person, which is what attention lists", () => {
    expect(attention(workspace())).toEqual([]);
    workspace().setWorkspaceStatus("/code/app-login", "needs");
    expect(attention(workspace()).map((ws) => ws.branch)).toEqual(["feat/login"]);
    // The daemon's own view does not undo it.
    workspace().syncDaemon(null, [session("/code/app-login", "running")]);
    expect(attention(workspace())).toHaveLength(1);
    workspace().setWorkspaceStatus("/code/app-login", null);
    expect(workspace().workspaces[1]?.status).toBe("working");
  });

  it("an agent tab shows its pinned workspace, else the selected one", () => {
    const state = workspace();
    expect(tabWorkspace(state, { ws: null })?.branch).toBe("main");
    expect(tabWorkspace(state, { ws: "/code/app-login" })?.branch).toBe("feat/login");
  });
});

describe("panes, tabs and trays", () => {
  beforeEach(() => workspace().openRepo("r1"));

  it("puts the Environment tray beside an agent or a file and in a menu for anything else", () => {
    expect(selectTrayPlace(workspace())).toBe("over");
    workspace().openTab("term");
    expect(selectSolo(workspace())).toBe(false);
    expect(selectTrayPlace(workspace())).toBe("menu");
    workspace().openTab("agent");
    expect(selectTrayPlace(workspace())).toBe("over");
    workspace().setLayout("cols2");
    expect(selectTrayPlace(workspace())).toBe("menu");
    // The menu is closed until asked for, and is not remembered.
    expect(workspace().trayMenuOpen).toBe(false);
    workspace().setTrayMenuOpen(true);
    expect(workspace().trayMenuOpen).toBe(true);
    expect(
      JSON.parse(localStorage.getItem("workspace.layout") ?? "{}").trayMenuOpen,
    ).toBeUndefined();
    expect(selectTrayVisible(workspace())).toBe(true);
    workspace().setTrayTab("changes");
    expect(workspace().trayTab).toBe("changes");
  });

  it("keeps useShell's active feature in step with the focused tab, both ways", () => {
    expect(useShell.getState().activeMain).toBe("agents");
    workspace().openTab("browser");
    expect(useShell.getState().activeMain).toBe("browser");
    // What a feature does to show its own panel.
    useShell.getState().setActiveMain("editor");
    const pane = workspace().panes[0];
    expect(pane?.tabs.map((tab) => tab.kind)).toEqual(["agent", "browser", "editor"]);
    expect(pane?.tabs.find((tab) => tab.id === pane.active)?.kind).toBe("editor");
    // Closing it brings the tab before it, and its feature, to the front.
    if (pane) workspace().closeTab(pane.id, pane.active);
    expect(useShell.getState().activeMain).toBe("browser");
  });

  it("moves a tab between panes, splits a pane with one, and resizes the split", () => {
    workspace().setLayout("cols2");
    const [left, right] = workspace().panes;
    const tab = right?.tabs[0];
    if (!left || !tab) throw new Error("expected two panes");
    workspace().moveTab(tab.id, left.id);
    expect(workspace().layout).toBe("single");
    expect(workspace().panes[0]?.tabs).toHaveLength(2);

    workspace().splitPane(left.id, "bottom", tab.id);
    expect(workspace().panes).toHaveLength(2);
    expect(workspace().layout).toBe("custom");
    const { tree } = workspace();
    if (tree.type !== "split") throw new Error("expected a split");
    expect(tree).toMatchObject({ dir: "col", ratio: 0.5, a: { id: left.id } });
    workspace().setSplitRatio(tree.id, 0.05);
    expect(workspace().tree).toMatchObject({ ratio: 0.2 });
  });

  it("remembers whether the Environment tray was pushed away", () => {
    expect(workspace().trayOpen).toBeNull();
    workspace().setTrayOpen(false);
    expect(workspace().trayOpen).toBe(false);
    expect(JSON.parse(localStorage.getItem("workspace.layout") ?? "{}").trayOpen).toBe(false);
    // Back to following the window's size: nothing is kept.
    workspace().setTrayOpen(null);
    expect(JSON.parse(localStorage.getItem("workspace.layout") ?? "{}").trayOpen).toBeUndefined();
  });

  it("has the Environment menu whatever else takes the main screen", () => {
    for (const kind of ["term", "browser", "draw"] as const) {
      workspace().openTab(kind);
      expect(selectTrayPlace(workspace())).toBe("menu");
    }
    // Untitled, then a file: the tray is their file list. A review has its own.
    workspace().openTab("editor");
    expect(selectTrayPlace(workspace())).toBe("over");
    workspace().openTab("editor", { ref: "/code/app\nREADME.md" });
    expect(selectTrayPlace(workspace())).toBe("over");
    workspace().openTab("editor", { ref: "review:/code/app" });
    expect(selectTrayPlace(workspace())).toBe("menu");
    workspace().closeRepo();
    expect(selectTrayPlace(workspace())).toBeNull();
  });

  it("toggles the sidebar, in step with useShell, and only with a repository open", () => {
    workspace().toggleSidebar();
    expect(selectSidebarShown(workspace())).toBe(false);
    expect(useShell.getState().sidebarHidden).toBe(true);
    // What `revealSidebar` does.
    useShell.getState().toggleSidebar();
    expect(workspace().sidebarOpen).toBe(true);

    workspace().closeRepo();
    workspace().toggleSidebar();
    expect(workspace().sidebarOpen).toBe(true);
    expect(selectSidebarShown(workspace())).toBe(false);
  });

  it("remembers each repository's tabs and layout", () => {
    workspace().openTab("draw");
    workspace().setLayout("rows2");
    const saved = workspace().panes;
    const tree = workspace().tree;

    workspace().openRepo("r2");
    expect(workspace().layout).toBe("single");
    expect(selectSolo(workspace())).toBe(true);

    workspace().openRepo("r1");
    expect(workspace().layout).toBe("rows2");
    expect(workspace().panes).toEqual(saved);
    expect(workspace().tree).toEqual(tree);
  });
});

const chat = (
  worktreePath: string,
  status: ChatSession["status"],
  overrides: Partial<ChatSession> = {},
): ChatSession => ({
  id: "c1",
  provider: "codex",
  worktree: worktreePath,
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

describe("chat sessions", () => {
  const login = () =>
    workspace().workspaces.find((candidate) => candidate.id === "/code/app-login");

  beforeEach(() => workspace().openRepo("r1"));

  it("give a workspace its status, harness and when the work began", () => {
    workspace().syncChats([chat("/code/app-login", "working", { updated_at_ms: 40 })]);
    expect(login()).toMatchObject({ status: "working", harness: "codex", since: 40 });

    // Waiting for a person is part of the same stretch of work.
    workspace().syncChats([chat("/code/app-login", "needs", { updated_at_ms: 90 })]);
    expect(login()).toMatchObject({ status: "needs", since: 40 });
    expect(attention(workspace()).map((candidate) => candidate.id)).toEqual(["/code/app-login"]);

    workspace().syncChats([chat("/code/app-login", "working", { updated_at_ms: 120 })]);
    expect(login()).toMatchObject({ status: "working", since: 40 });

    workspace().syncChats([chat("/code/app-login", "done", { updated_at_ms: 200, unseen: true })]);
    // Done since it was first seen so, whatever moves `updated_at_ms` later.
    expect(login()).toMatchObject({ status: "done", since: 200 });
    workspace().syncChats([chat("/code/app-login", "done", { updated_at_ms: 900, unseen: true })]);
    expect(login()).toMatchObject({ status: "done", since: 200 });

    // The next turn is timed from its own start.
    workspace().syncChats([chat("/code/app-login", "working", { updated_at_ms: 300 })]);
    expect(login()).toMatchObject({ status: "working", since: 300 });

    workspace().syncChats([chat("/code/app-login", "failed", { unseen: true })]);
    expect(login()?.status).toBe("done");
    workspace().syncChats([chat("/code/app-login", "idle")]);
    expect(login()?.status).toBe("idle");
    workspace().syncChats([]);
    expect(login()).toMatchObject({ status: "idle", harness: null });
  });

  it("list the harnesses of a workspace once each, the one used last first", () => {
    // Through and not looked at yet: an agent of the workspace, and no history.
    const rests = { unseen: true };
    const codex = (status: ChatSession["status"], at: number) =>
      chat("/code/app-login", status, { ...rests, id: "c1", updated_at_ms: at });
    const claude = (status: ChatSession["status"], at: number, id = "c2") =>
      chat("/code/app-login", status, { ...rests, id, provider: "claude", updated_at_ms: at });

    workspace().syncChats([codex("done", 10)]);
    expect(login()?.harnesses).toEqual(["codex"]);
    workspace().syncChats([codex("done", 10), claude("done", 20), claude("done", 5, "c3")]);
    expect(login()?.harnesses).toEqual(["claude", "codex"]);

    // The one whose agent begins a turn comes to the top, and stays there once through.
    workspace().syncChats([codex("working", 30), claude("done", 20), claude("done", 5, "c3")]);
    expect(login()?.harnesses).toEqual(["codex", "claude"]);
    workspace().syncChats([codex("done", 40), claude("done", 20), claude("done", 5, "c3")]);
    expect(login()?.harnesses).toEqual(["codex", "claude"]);
    workspace().syncChats([codex("done", 40), claude("done", 20), claude("working", 50, "c3")]);
    expect(login()?.harnesses).toEqual(["claude", "codex"]);

    // A chat that is history has no mark.
    workspace().syncChats([chat("/code/app-login", "idle")]);
    expect(login()?.harnesses).toEqual([]);
  });

  it("are at work while a sub-agent goes on after the turn", () => {
    const after = { still_working: true, updated_at_ms: 40 };
    workspace().syncChats([chat("/code/app-login", "done", after)]);
    expect(login()).toMatchObject({ status: "working", since: 40 });
    workspace().syncChats([chat("/code/app-login", "done", { updated_at_ms: 90, unseen: true })]);
    expect(login()).toMatchObject({ status: "done", since: 90 });
  });

  it("say that the agent waits for a pull request's checks, after the turn too", () => {
    const waits = { pull_step: { kind: "checks" as const, number: 7 }, updated_at_ms: 40 };
    workspace().syncChats([chat("/code/app-login", "done", waits)]);
    expect(login()).toMatchObject({ status: "working", since: 40, waits: "checks" });
    workspace().syncChats([chat("/code/app-login", "working", { pull_step: { kind: "merging" } })]);
    expect(login()).toMatchObject({ status: "working", waits: "merging" });
    // A question beats it, and it is gone with the command.
    workspace().syncChats([chat("/code/app-login", "needs", waits)]);
    expect(login()?.status).toBe("needs");
    expect(login()?.waits).toBeUndefined();
    workspace().syncChats([chat("/code/app-login", "done", { unseen: true })]);
    expect(login()?.status).toBe("done");
    expect(login()?.waits).toBeUndefined();
  });

  it("say that they monitor a pull request, also once no check is left", () => {
    const monitors = (checks?: { total: number; pending: number; failed: number }) => {
      const pull_step = { kind: "monitoring" as const, number: 7, ...(checks ? { checks } : {}) };
      workspace().syncChats([chat("/code/app-login", "done", { pull_step })]);
    };
    monitors();
    expect(login()).toMatchObject({ status: "working", waits: "monitoring" });
    monitors({ total: 7, pending: 3, failed: 0 });
    expect(login()).toMatchObject({ status: "working", waits: "monitoring" });
    monitors({ total: 7, pending: 0, failed: 1 });
    expect(login()?.status).toBe("working");
    expect(login()?.waits).toBe("monitoring");
    // A kind of a newer daemon's.
    const pull_step = { kind: "reviewing" } as unknown as NonNullable<ChatSession["pull_step"]>;
    workspace().syncChats([chat("/code/app-login", "done", { pull_step })]);
    expect(login()?.status).toBe("working");
    expect(login()?.waits).toBeUndefined();
  });

  it("count together with agents started in a terminal", () => {
    // A finished terminal agent, then a chat that waits: the chat wins.
    workspace().syncDaemon(null, [session("/code/app-login", "finished", 1)]);
    workspace().syncChats([chat("/code/app-login", "needs")]);
    expect(login()).toMatchObject({ status: "needs", harness: "codex" });

    // A chat that is done, and a newer terminal agent still running.
    workspace().syncChats([chat("/code/app-login", "done")]);
    workspace().syncDaemon(null, [session("/code/app-login", "running", 50)]);
    expect(login()).toMatchObject({ status: "working", harness: "claude", since: 50 });
  });

  it("are forgotten with the daemon", () => {
    workspace().syncChats([chat("/code/app-login", "needs")]);
    forgetDaemon();
    workspace().syncDaemon([APP, SITE], []);
    expect(login()?.status).toBe("idle");
  });

  it("describeWorktree names the repository and branch of any listed worktree", () => {
    expect(describeWorktree("/code/site")).toMatchObject({
      repo: { id: "r2", name: "site" },
      branch: "main",
      main: true,
    });
    expect(describeWorktree("/code/app-login/")?.branch).toBe("feat/login");
    expect(describeWorktree("/elsewhere")).toBeUndefined();
  });
});

describe("a worktree an agent created", () => {
  const SPAWNED: RepoWorktrees = {
    ...APP,
    worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")],
  };
  const cart = () => workspace().workspaces.find((candidate) => candidate.id === "/code/app-cart");

  beforeEach(() => workspace().openRepo("r1"));

  it("gets its own row, opened by the agent that made it, which stays where it belongs", () => {
    workspace().syncDaemon(
      [SPAWNED, SITE],
      [{ ...session("/code/app", "running", 7), spawned: ["/code/app-cart/"] }],
    );
    // Making a worktree does not move the agent there: one agent, one workspace.
    expect(cart()).toMatchObject({
      branch: "fix/cart",
      harness: null,
      status: "idle",
      since: null,
      opener: "claude",
    });
    // The agent counts where it started, and nobody opened that one.
    expect(workspace().workspaces[0]).toMatchObject({
      harness: "claude",
      status: "working",
      since: 7,
      opener: null,
    });
    expect(workspace().workspaces[1]).toMatchObject({ harness: null, opener: null });
  });

  it("has the chat whose home it is, and only that workspace has it", () => {
    workspace().syncDaemon([SPAWNED, SITE], []);
    expect(cart()).toMatchObject({ harness: null, status: "idle", opener: null });

    // Made by a chat that stays in main: main waits, the new row says who opened it.
    workspace().syncChats([chat("/code/app", "needs", { spawned: ["/code/app-cart"] })]);
    expect(cart()).toMatchObject({ harness: null, status: "idle", opener: "codex" });
    expect(workspace().workspaces[0]).toMatchObject({ harness: "codex", status: "needs" });

    // The daemon says the chat belongs to the worktree it made (`home`).
    const moved = { spawned: ["/code/app-cart"], home: "/code/app-cart/" };
    workspace().syncChats([chat("/code/app", "needs", moved)]);
    expect(cart()).toMatchObject({ harness: "codex", status: "needs", opener: "codex" });
    expect(workspace().workspaces[0]).toMatchObject({ harness: null, status: "idle" });

    workspace().syncChats([chat("/code/app", "done", { ...moved, unseen: true })]);
    expect(cart()).toMatchObject({ status: "done", opener: "codex" });
  });

  it("is still known as that agent's once its session is gone", () => {
    workspace().syncDaemon([SPAWNED, SITE], []);
    workspace().syncOpeners([
      { path: "/code/app-cart/", provider: "claude", kind: "terminal", at_ms: 3 },
    ]);
    expect(cart()).toMatchObject({ harness: null, status: "idle", opener: "claude" });
    expect(workspace().workspaces[0]).toMatchObject({ opener: null });

    // An agent that is still listed says it first.
    workspace().syncChats([chat("/code/app", "done", { spawned: ["/code/app-cart"] })]);
    expect(cart()).toMatchObject({ opener: "codex" });

    // The daemon drops the record with the worktree.
    workspace().syncChats([]);
    workspace().syncOpeners([]);
    expect(cart()).toMatchObject({ opener: null });
  });

  it("does not move the selection", () => {
    workspace().selectWorkspace("/code/app-login");
    workspace().syncDaemon(
      [SPAWNED, SITE],
      [{ ...session("/code/app-login", "running", 7), spawned: ["/code/app-cart"] }],
    );
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");
  });
});

describe("closed tabs", () => {
  const refs = () => workspace().panes.map((pane) => pane.tabs.map((tab) => tab.ref ?? tab.kind));
  const open = (ref: string) => workspace().openTab("browser", { ref, fresh: true });
  const pane = () => workspace().panes[0];
  const tabOf = (ref: string) => pane()?.tabs.find((tab) => tab.ref === ref)?.id ?? "";

  beforeEach(() => {
    workspace().openRepo("r1");
  });

  it("come back last closed first, where they were", () => {
    open("one");
    open("two");
    workspace().updateTab(tabOf("one"), { title: "One" });
    expect(selectCanReopen(workspace())).toBe(false);
    workspace().closeTab(pane()?.id ?? "", tabOf("one"));
    workspace().closeTab(pane()?.id ?? "", tabOf("two"));
    expect(refs()).toEqual([["agent"]]);
    expect(selectCanReopen(workspace())).toBe(true);

    workspace().reopenClosedTab();
    expect(refs()).toEqual([["agent", "two"]]);
    workspace().reopenClosedTab();
    expect(refs()).toEqual([["agent", "one", "two"]]);
    expect(pane()?.tabs[1]).toMatchObject({ kind: "browser", ref: "one", title: "One" });
    expect(pane()?.active).toBe(tabOf("one"));
    expect(selectCanReopen(workspace())).toBe(false);
    workspace().reopenClosedTab();
    expect(refs()).toEqual([["agent", "one", "two"]]);
  });

  it("belong to the repository they were closed in", () => {
    open("one");
    workspace().closeTab(pane()?.id ?? "", tabOf("one"));
    workspace().openRepo("r2");
    expect(selectCanReopen(workspace())).toBe(false);
    workspace().reopenClosedTab();
    expect(refs()).toEqual([["agent"]]);
    workspace().openRepo("r1");
    expect(selectCanReopen(workspace())).toBe(true);
    workspace().reopenClosedTab();
    expect(refs()).toEqual([["agent", "one"]]);
  });

  it("belong to the workspace they were closed in", () => {
    open("one");
    workspace().closeTab(pane()?.id ?? "", tabOf("one"));
    workspace().selectWorkspace("/code/app-login");
    expect(selectCanReopen(workspace())).toBe(false);
    workspace().reopenClosedTab();
    expect(refs()).toEqual([["agent"]]);
    workspace().selectWorkspace("/code/app");
    expect(selectCanReopen(workspace())).toBe(true);
    workspace().reopenClosedTab();
    expect(refs()).toEqual([["agent", "one"]]);
  });

  it("do not include a tab its close guard kept open", () => {
    open("one");
    setCloseGuard("browser", () => false);
    try {
      workspace().closeTab(pane()?.id ?? "", tabOf("one"));
      expect(refs()).toEqual([["agent", "one"]]);
      expect(selectCanReopen(workspace())).toBe(false);
    } finally {
      setCloseGuard("browser", null);
    }
  });
});

describe("closing several tabs", () => {
  const refs = () => workspace().panes.map((pane) => pane.tabs.map((tab) => tab.ref ?? tab.kind));
  const pane = () => workspace().panes[0];
  const tabOf = (ref: string) => pane()?.tabs.find((tab) => tab.ref === ref)?.id ?? "";

  beforeEach(() => {
    workspace().openRepo("r1");
    for (const ref of ["one", "two", "three"]) {
      workspace().openTab("browser", { ref, fresh: true });
    }
  });

  it("closes the other tabs of a pane, and only of that pane", () => {
    workspace().splitPane(pane()?.id ?? "", "right", tabOf("three"));
    workspace().closeOtherTabs(pane()?.id ?? "", tabOf("one"));
    expect(refs()).toEqual([["one"], ["three"]]);
    expect(workspace().closedTabs.map((closed) => closed.tab.ref ?? closed.tab.kind)).toEqual([
      "agent",
      "two",
    ]);
  });

  it("closes every tab of every pane, leaving one agent tab", () => {
    workspace().splitPane(pane()?.id ?? "", "right", tabOf("three"));
    workspace().closeAllTabs();
    expect(refs()).toEqual([["agent"]]);
    expect(workspace().closedTabs).toHaveLength(4);
  });

  it("leaves a tab its close guard keeps", () => {
    setCloseGuard("browser", (tab) => tab.ref !== "two");
    try {
      workspace().closeOtherTabs(pane()?.id ?? "", tabOf("three"));
      expect(refs()).toEqual([["two", "three"]]);
      workspace().closeAllTabs();
      expect(refs()).toEqual([["two"]]);
    } finally {
      setCloseGuard("browser", null);
    }
  });
});

describe("a workspace with no worktree yet (a draft)", () => {
  const draft = () => workspace().workspaces.find((candidate) => candidate.draft);

  beforeEach(() => {
    workspace().openRepo("r1");
    localStorage.removeItem("workspace.layout");
  });

  it("is added after the worktrees, selected, on the main worktree, with an agent tab in front", () => {
    workspace().openTab("term", { fresh: true });
    const id = workspace().newDraft();
    expect(id).toBe("draft:1");
    expect(workspace().workspaces.map((ws) => ws.id)).toEqual([
      "/code/app",
      "/code/app-login",
      "draft:1",
    ]);
    expect(draft()).toMatchObject({
      branch: "New workspace",
      path: "/code/app",
      main: false,
      status: "idle",
      harness: null,
      draft: { chats: [] },
    });
    expect(workspace().workspaceId).toBe("draft:1");
    // Terminals and files have somewhere real to be.
    expect(useShell.getState().activeWorktree).toBe("/code/app");
    const front = workspace().panes[0]?.tabs.find((tab) => tab.id === workspace().panes[0]?.active);
    expect(front?.kind).toBe("agent");
    expect(tabWorkspace(workspace(), front ?? {})?.id).toBe("draft:1");
  });

  it("is not there without a confirmed repository", () => {
    workspace().closeRepo();
    expect(workspace().newDraft()).toBeNull();
    useShell.getState().setActiveWorktree("/somewhere/unlisted");
    expect(workspace().repo?.provisional).toBe(true);
    expect(workspace().newDraft()).toBeNull();
  });

  it("stays selected through what the daemon says, until another workspace is picked", () => {
    workspace().newDraft();
    workspace().syncDaemon([APP, SITE], []);
    workspace().syncChats([]);
    expect(workspace().workspaceId).toBe("draft:1");
    expect(draft()).toBeDefined();

    // The main worktree has the same path: picking it is still a change.
    workspace().selectWorkspace("/code/app");
    expect(workspace().workspaceId).toBe("/code/app");
    workspace().syncDaemon([APP, SITE], []);
    expect(workspace().workspaceId).toBe("/code/app");
    workspace().selectWorkspace("draft:1");
    expect(workspace().workspaceId).toBe("draft:1");
    workspace().selectWorkspace("/code/app-login");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");
  });

  it("is never somewhere to come back to after a restart, nor a place a layout adds a pane for", () => {
    workspace().newDraft();
    const saved = JSON.parse(localStorage.getItem("workspace.layout") ?? "{}");
    expect(JSON.stringify(saved.open ?? {})).not.toContain("draft:");
    workspace().setLayout("grid");
    const pinned = workspace().panes.flatMap((pane) => pane.tabs.map((tab) => tab.ws));
    expect(pinned).not.toContain("draft:1");
  });

  it("says what the chats started in it do, and only those", () => {
    workspace().newDraft();
    workspace().syncChats([
      chat("/code/app", "working", { id: "c1", started_at_ms: 20 }),
      chat("/code/app", "needs", { id: "c2", started_at_ms: 30 }),
    ]);
    // Both run in the main worktree; neither was started in the draft.
    expect(draft()).toMatchObject({ status: "idle", harness: null });
    expect(workspace().workspaces[0]).toMatchObject({ status: "needs" });

    workspace().noteDraftChat("draft:1", "c1");
    expect(draft()).toMatchObject({
      status: "working",
      harness: "codex",
      draft: { chats: ["c1"] },
    });
    expect(draftOfChat("c1")).toBe("draft:1");
    expect(draftOfChat("c2")).toBeUndefined();
  });

  it("discarded, gives way to the workspace used before it and lets go of its tabs", () => {
    workspace().selectWorkspace("/code/app-login");
    workspace().newDraft();
    workspace().openTab("agent", { ws: "draft:1", fresh: true });
    workspace().discardDraft("draft:1");
    expect(draft()).toBeUndefined();
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");
    // What was open in the draft went with it: the workspace before it shows its own stage.
    expect(workspace().panes.flatMap((pane) => pane.tabs.map((tab) => tab.ws ?? null))).toEqual([
      null,
    ]);
    expect(workspace().parked).not.toHaveProperty("draft:1");
  });

  it("discarded, tabs elsewhere that were pinned to it follow the selection again", () => {
    workspace().newDraft();
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("agent", { ws: "draft:1", fresh: true });
    workspace().selectWorkspace("/code/app");
    workspace().discardDraft("draft:1");
    const login = workspace().parked["/code/app-login"];
    expect(login?.panes.flatMap((pane) => pane.tabs.map((tab) => tab.ws ?? null))).toEqual([
      null,
      null,
    ]);
    expect(Object.keys(workspace().parked)).toEqual(["/code/app-login"]);
  });

  it("resolved while parked, hands its stage to the worktree it became", () => {
    workspace().newDraft();
    workspace().openTab("term", { fresh: true });
    const tabs = workspace().panes[0]?.tabs.map((tab) => tab.id);
    workspace().selectWorkspace("/code/app-login");
    const CART = { ...APP, worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")] };
    workspace().syncDaemon([CART, SITE], []);
    expect(workspace().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().parked["/code/app-cart"]?.panes[0]?.tabs.map((tab) => tab.id)).toEqual(tabs);
    expect(workspace().parked).not.toHaveProperty("draft:1");
    workspace().selectWorkspace("/code/app-cart");
    expect(workspace().panes[0]?.tabs.map((tab) => tab.id)).toEqual(tabs);
  });

  it("discarded while another workspace is selected, changes nothing else", () => {
    workspace().newDraft();
    workspace().selectWorkspace("/code/app-login");
    workspace().discardDraft("draft:1");
    expect(workspace().workspaces.map((ws) => ws.id)).toEqual(["/code/app", "/code/app-login"]);
    expect(workspace().workspaceId).toBe("/code/app-login");
  });

  it("becomes the worktree made for it: same selection, its tabs and its chats go along", () => {
    workspace().newDraft();
    workspace().openTab("agent", { ws: "draft:1", fresh: true });
    workspace().noteDraftChat("draft:1", "c1");
    const CART = { ...APP, worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")] };

    // Not before the daemon lists the worktree.
    expect(workspace().resolveDraft("draft:1", "/code/app-cart")).toBe(false);
    expect(draft()).toBeDefined();

    workspace().syncDaemon([CART, SITE], []);
    expect(workspace().workspaceId).toBe("draft:1");
    expect(workspace().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    expect(workspace().workspaces.map((ws) => [ws.id, ws.branch])).toEqual([
      ["/code/app", "main"],
      ["/code/app-login", "feat/login"],
      ["/code/app-cart", "fix/cart"],
    ]);
    expect(workspace().workspaceId).toBe("/code/app-cart");
    expect(useShell.getState().activeWorktree).toBe("/code/app-cart");
    expect(draftBecame("draft:1")).toBe("/code/app-cart");
    expect(draftOfChat("c1")).toBeUndefined();
    const pinned = workspace().panes.flatMap((pane) => pane.tabs.map((tab) => tab.ws ?? null));
    expect(pinned).toEqual([null, "/code/app-cart"]);
    // Once.
    expect(workspace().resolveDraft("draft:1", "/code/app-login")).toBe(false);
  });

  it("resolved while another workspace is selected, leaves the selection alone", () => {
    workspace().newDraft();
    workspace().selectWorkspace("/code/app-login");
    const CART = { ...APP, worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")] };
    workspace().syncDaemon([CART, SITE], []);
    expect(workspace().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().workspaces.some((ws) => ws.draft)).toBe(false);
  });

  it("a tab pinned to a draft that is gone shows the worktree it became, else the selection", () => {
    workspace().newDraft();
    const CART = { ...APP, worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")] };
    workspace().syncDaemon([CART, SITE], []);
    workspace().resolveDraft("draft:1", "/code/app-cart");
    workspace().selectWorkspace("/code/app");
    expect(tabWorkspace(workspace(), { ws: "draft:1" })?.id).toBe("/code/app-cart");
    // A draft of an earlier launch: nothing is known of it.
    expect(tabWorkspace(workspace(), { ws: "draft:99" })?.id).toBe("/code/app");
  });

  it("goes with its repository", () => {
    workspace().newDraft();
    workspace().syncDaemon([SITE], []);
    expect(workspace().workspaces.some((ws) => ws.draft)).toBe(false);
    expect(draftOfChat("c1")).toBeUndefined();
  });

  it("is kept while another repository is on screen", () => {
    workspace().newDraft();
    workspace().openRepo("r2");
    expect(workspace().workspaces.map((ws) => ws.id)).toEqual(["/code/site"]);
    workspace().openRepo("r1");
    expect(workspace().workspaces.map((ws) => ws.id)).toContain("draft:1");
  });
});

describe("a stage per workspace", () => {
  const kinds = () => workspace().panes.map((pane) => pane.tabs.map((tab) => tab.kind));
  const saved = () => JSON.parse(localStorage.getItem("workspace.layout") ?? "{}");
  /** The key the app repository is remembered under, whichever daemon the tests talk to. */
  const appKey = () =>
    Object.keys(saved().repos ?? {}).find((key) => key.endsWith("|/code/app")) ?? "";

  beforeEach(() => {
    localStorage.removeItem("workspace.layout");
    workspace().openRepo("r1");
  });

  it("a workspace with nothing open starts with the agent view, not another's tabs", () => {
    workspace().openTab("term", { fresh: true });
    workspace().openTab("browser", { fresh: true });
    workspace().setLayout("cols2");
    workspace().selectWorkspace("/code/app-login");
    expect(kinds()).toEqual([["agent"]]);
    expect(workspace().layout).toBe("single");
    expect(selectSolo(workspace())).toBe(true);
    expect(useShell.getState().activeMain).toBe("agents");
  });

  it("selecting a workspace parks the stage on screen and brings its own back as it was", () => {
    workspace().openTab("term", { fresh: true });
    workspace().setLayout("rows2");
    const main = {
      panes: workspace().panes,
      tree: workspace().tree,
      focused: workspace().focusedPane,
    };

    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("draw");
    const login = workspace().panes;
    expect(workspace().parked["/code/app"]?.panes).toBe(main.panes);
    expect(Object.keys(workspace().parked)).toEqual(["/code/app"]);

    // However the selection changes: here through `useShell`, as another window would.
    useShell.getState().setActiveWorktree("/code/app");
    expect(workspace().panes).toBe(main.panes);
    expect(workspace().tree).toBe(main.tree);
    expect(workspace().layout).toBe("rows2");
    expect(workspace().focusedPane).toBe(main.focused);
    expect(workspace().parked["/code/app-login"]?.panes).toBe(login);
    expect(Object.keys(workspace().parked)).toEqual(["/code/app-login"]);
  });

  it("lists every tab of the repository, and says which workspace each lives in", () => {
    workspace().openTab("term", { ref: "t-main" });
    const here = workspace().panes[0]?.tabs[1]?.id ?? "";
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("browser", { ref: "http://x" });
    const there = workspace().panes[0]?.tabs[1]?.id ?? "";

    expect(everyTab(workspace()).map((tab) => tab.kind)).toEqual([
      "agent",
      "browser",
      "agent",
      "term",
    ]);
    expect(everyPane(workspace())).toHaveLength(2);
    expect(tabHome(workspace(), here)).toBe("/code/app");
    expect(tabHome(workspace(), there)).toBe("/code/app-login");
    expect(tabHome(workspace(), "nope")).toBeNull();
    expect(findTabAnywhere(workspace(), (tab) => tab.ref === "t-main")).toMatchObject({
      ws: "/code/app",
      tab: { id: here },
    });
    // An unpinned tab of a parked stage is in its own workspace, not the selected one.
    expect(tabWorkspace(workspace(), { id: here })?.id).toBe("/code/app");
    expect(tabWorkspace(workspace(), { id: there })?.id).toBe("/code/app-login");
    expect(tabWorkspace(workspace(), { id: here, ws: "/code/app-login" })?.id).toBe(
      "/code/app-login",
    );
  });

  it("showTab goes to the workspace a tab lives in and brings it to the front", () => {
    workspace().openTab("term", { ref: "t-main" });
    const term = workspace().panes[0]?.tabs[1]?.id ?? "";
    workspace().activateTab(
      workspace().panes[0]?.id ?? "",
      workspace().panes[0]?.tabs[0]?.id ?? "",
    );
    workspace().selectWorkspace("/code/app-login");
    expect(showTab(term)).toBe(true);
    expect(workspace().workspaceId).toBe("/code/app");
    expect(workspace().panes[0]?.active).toBe(term);
    expect(showTab("nope")).toBe(false);
  });

  it("a feature can name, mark, rename and close a tab of a parked stage", () => {
    workspace().openTab("term", { fresh: true });
    const pane = workspace().panes[0]?.id ?? "";
    const term = workspace().panes[0]?.tabs[1]?.id ?? "";
    workspace().selectWorkspace("/code/app-login");
    const shown = workspace().panes;

    workspace().updateTab(term, { title: "npm run dev", sub: "app" });
    workspace().setTabDirty(term, true);
    workspace().renameTab(term, " server ");
    expect(workspace().parked["/code/app"]?.panes[0]?.tabs[1]).toMatchObject({
      title: "npm run dev",
      sub: "app",
      dirty: true,
      name: "server",
    });
    expect(workspace().panes).toBe(shown);
    workspace().renameTab(term, null);
    expect(workspace().parked["/code/app"]?.panes[0]?.tabs[1]).not.toHaveProperty("name");

    workspace().closeTab(pane, term);
    expect(everyTab(workspace()).map((tab) => tab.kind)).toEqual(["agent", "agent"]);
    // Closed in main: that is where it can be brought back.
    expect(selectCanReopen(workspace())).toBe(false);
    workspace().selectWorkspace("/code/app");
    expect(selectCanReopen(workspace())).toBe(true);
  });

  it("renames a tab on screen", () => {
    workspace().openTab("term", { fresh: true });
    const term = workspace().panes[0]?.tabs[1]?.id ?? "";
    workspace().renameTab(term, "logs");
    expect(workspace().panes[0]?.tabs[1]?.name).toBe("logs");
    workspace().renameTab(term, "");
    expect(workspace().panes[0]?.tabs[1]).not.toHaveProperty("name");
  });

  it("a workspace that is removed takes its stage with it, parked or on screen", () => {
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("term", { ref: "t-login" });
    workspace().selectWorkspace("/code/app");
    expect(workspace().parked).toHaveProperty("/code/app-login");
    const gone = { ...APP, worktrees: APP.worktrees.filter((item) => item.main) };
    // A list from before the selection says nothing.
    workspace().syncDaemon([gone, SITE], null, false);
    expect(workspace().parked).toHaveProperty("/code/app-login");
    workspace().syncDaemon([gone, SITE], null);
    expect(workspace().parked).toEqual({});

    workspace().syncDaemon([APP, SITE], null);
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("term", { ref: "t-login" });
    workspace().syncDaemon([gone, SITE], null);
    expect(workspace().workspaceId).toBe("/code/app");
    expect(workspace().parked).toEqual({});
    expect(everyTab(workspace()).map((tab) => tab.kind)).toEqual(["agent"]);
  });

  it("a workspace that is removed leaves its unsaved tabs to the one on screen", () => {
    const gone = { ...APP, worktrees: APP.worktrees.filter((item) => item.main) };
    const openTwo = () => {
      workspace().selectWorkspace("/code/app-login");
      workspace().openTab("term", { ref: "t-login" });
      workspace().openTab("editor", { ref: "/code/app-login/notes.txt" });
      const id = focusedTab(workspace())?.id ?? "";
      workspace().setTabDirty(id, true);
      return id;
    };

    // Selected, with the unsaved file in front: it stays in front.
    const first = openTwo();
    workspace().syncDaemon([gone, SITE], null);
    expect(workspace().workspaceId).toBe("/code/app");
    expect(workspace().parked).toEqual({});
    expect(everyTab(workspace()).map((tab) => tab.kind)).toEqual(["agent", "editor"]);
    expect(focusedTab(workspace())).toMatchObject({ id: first, dirty: true });
    expect(focusedTab(workspace())).not.toHaveProperty("wt");
    workspace().closeTab(workspace().focusedPane, first, true);

    // Out of sight: it is kept, and what is in front stays there.
    workspace().syncDaemon([APP, SITE], null);
    const second = openTwo();
    workspace().selectWorkspace("/code/app");
    const front = focusedTab(workspace())?.id;
    workspace().syncDaemon([gone, SITE], null);
    expect(everyTab(workspace()).map((tab) => tab.id)).toContain(second);
    expect(focusedTab(workspace())?.id).toBe(front);
  });

  it("is remembered for each workspace, and comes back with the repository", () => {
    workspace().openTab("term", { ref: "t-main" });
    workspace().renameTab(workspace().panes[0]?.tabs[1]?.id ?? "", "server");
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("browser", { ref: "http://x" });
    const login = workspace().panes;
    const main = workspace().parked["/code/app"]?.panes;
    expect(Object.keys(saved().repos[appKey()].stages).sort()).toEqual([
      "/code/app",
      "/code/app-login",
    ]);

    workspace().openRepo("r2");
    expect(workspace().parked).toEqual({});
    workspace().openRepo("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().panes).toEqual(login);
    expect(workspace().parked["/code/app"]?.panes).toEqual(main);
    expect(workspace().parked["/code/app"]?.panes[0]?.tabs[1]?.name).toBe("server");
  });

  it("brings an agent's tab back after a restart in the workspace it moved to, selected with it in front", () => {
    // The chat c1 began in main and moved into feat/login: its tab went along, and the window followed.
    workspace().updateTab(workspace().panes[0]?.tabs[0]?.id ?? "", { ref: "c1" });
    const id = workspace().panes[0]?.tabs[0]?.id ?? "";
    workspace().openTab("term", { ref: "t-main" });
    expect(workspace().moveTabToWorkspace(id, "/code/app-login")).toBe(true);
    workspace().selectWorkspace("/code/app-login");
    expect(Object.keys(saved().repos[appKey()].stages).sort()).toEqual([
      "/code/app",
      "/code/app-login",
    ]);

    // The app restarts: the window starts afresh, on the worktree it last showed.
    resetWorkspace();
    useShell.setState({ activeWorktree: null });
    useShell.getState().setActiveWorktree("/code/app-login");
    const moved = chat("/code/app", "working", {
      home: "/code/app-login",
      spawned: ["/code/app-login"],
    });
    workspace().syncChats([moved]);
    workspace().syncDaemon([APP, SITE], []);

    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().panes.flatMap((pane) => pane.tabs)).toEqual([
      expect.objectContaining({ id, kind: "agent", ref: "c1" }),
    ]);
    expect(workspace().panes[0]?.active).toBe(id);
    const main = workspace().parked["/code/app"]?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(main.map((tab) => tab.ref ?? tab.kind)).toEqual(["t-main"]);
    // Listed in the workspace it moved to only.
    const row = (path: string) => workspace().workspaces.find((each) => each.id === path);
    expect(row("/code/app-login")).toMatchObject({ status: "working", harness: "codex" });
    expect(row("/code/app")).toMatchObject({ status: "idle", harness: null });
  });

  it("brings a terminal agent's tab back after a restart in the workspace it moved to", () => {
    const id = workspace().panes[0]?.tabs[0]?.id ?? "";
    workspace().updateTab(id, { ref: "s1" });
    expect(workspace().moveTabToWorkspace(id, "/code/app-login")).toBe(true);

    resetWorkspace();
    useShell.setState({ activeWorktree: null });
    useShell.getState().setActiveWorktree("/code/app");
    const session: Session = {
      id: "s1",
      provider: "codex",
      // A restarted terminal agent runs where it was started, and keeps its home.
      worktree: "/code/app",
      home: "/code/app-login",
      terminal_id: "t1",
      title: "Codex",
      status: "running",
      exit_code: null,
      started_at_ms: 1,
      spawned: ["/code/app-login"],
      model: null,
    };
    workspace().syncDaemon([APP, SITE], [session]);

    expect(workspace().workspaceId).toBe("/code/app");
    expect(
      workspace()
        .panes.flatMap((pane) => pane.tabs)
        .some((tab) => tab.ref === "s1"),
    ).toBe(false);
    const login = workspace().parked["/code/app-login"]?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(login).toEqual([expect.objectContaining({ id, ref: "s1" })]);
    const row = (path: string) => workspace().workspaces.find((each) => each.id === path);
    expect(row("/code/app-login")).toMatchObject({ status: "working", harness: "codex" });
    expect(row("/code/app")).toMatchObject({ status: "idle", harness: null });
  });

  it("does not remember a draft's stage", () => {
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    workspace().selectWorkspace("/code/app");
    expect(workspace().parked).toHaveProperty("draft:1");
    expect(Object.keys(saved().repos[appKey()].stages)).toEqual(["/code/app"]);
  });

  it("reads a layout saved before stages were per workspace as the first workspace shown", () => {
    workspace().openTab("term", { ref: "t-old" });
    const old = {
      layout: workspace().layout,
      tree: workspace().tree,
      panes: workspace().panes,
      focusedPane: workspace().focusedPane,
    };
    workspace().openRepo("r2");
    const store = saved();
    store.repos[appKey()] = { ...old, trayTab: "changes" };
    localStorage.setItem("workspace.layout", JSON.stringify(store));

    workspace().openRepo("r1");
    expect(workspace().panes).toEqual(old.panes);
    expect(workspace().trayTab).toBe("changes");
    expect(workspace().parked).toEqual({});
    workspace().selectWorkspace("/code/app-login");
    expect(kinds()).toEqual([["agent"]]);
    expect(Object.keys(saved().repos[appKey()].stages).sort()).toEqual([
      "/code/app",
      "/code/app-login",
    ]);
  });
});

describe("stages at the edges", () => {
  const refsOf = (panes: { tabs: { ref?: string; kind: string }[] }[] | undefined) =>
    (panes ?? []).flatMap((pane) => pane.tabs.map((tab) => tab.ref ?? tab.kind));
  const refs = () => refsOf(workspace().panes);
  const CART = { ...APP, worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")] };

  beforeEach(() => {
    localStorage.removeItem("workspace.layout");
    workspace().openRepo("r1");
  });

  it("a draft's stage waits while another repository is on screen, and comes back", () => {
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    workspace().selectWorkspace("/code/app");
    workspace().openRepo("r2");
    expect(workspace().parked).toEqual({});
    workspace().openRepo("r1");
    expect(refsOf(workspace().parked["draft:1"]?.panes)).toEqual(["agent", "t-draft"]);

    // Selected when the repository gives way: the same.
    workspace().selectWorkspace("draft:1");
    workspace().closeRepo();
    expect(workspace().repo?.id).toBe("r2");
    workspace().openRepo("r1");
    expect(refsOf(workspace().parked["draft:1"]?.panes)).toEqual(["agent", "t-draft"]);
  });

  it("says which tabs went when a waiting draft's repository leaves the daemon", () => {
    const dropped: string[] = [];
    const stop = onTabsDropped((tabs) => dropped.push(...tabs.map((tab) => tab.ref ?? tab.kind)));
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    workspace().openRepo("r2");
    workspace().syncDaemon([APP, SITE], null);
    expect(dropped).toEqual([]);
    workspace().syncDaemon([SITE], null);
    expect(dropped).toEqual(["agent", "t-draft"]);
    stop();
  });

  it("a discarded draft's tabs move to the main workspace, all but an untouched agent tab", () => {
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    workspace().openTab("browser", { ref: "http://x" });
    const ids = workspace()
      .panes[0]?.tabs.slice(1)
      .map((tab) => tab.id);
    // Selected: main is where it lands, with the tabs.
    workspace().discardDraft("draft:1");
    expect(workspace().workspaceId).toBe("/code/app");
    expect(refs()).toEqual(["agent", "t-draft", "http://x"]);
    expect(
      workspace()
        .panes[0]?.tabs.slice(1)
        .map((tab) => tab.id),
    ).toEqual(ids);
    expect(workspace().parked).toEqual({});

    // Parked, with main parked too.
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-two" });
    workspace().selectWorkspace("/code/app-login");
    workspace().discardDraft("draft:2");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(refsOf(workspace().parked["/code/app"]?.panes)).toEqual([
      "agent",
      "t-draft",
      "http://x",
      "t-two",
    ]);
    expect(Object.keys(workspace().parked)).toEqual(["/code/app"]);
  });

  it("a discarded draft with nothing but its agent tab leaves nothing behind", () => {
    workspace().newDraft();
    workspace().discardDraft("draft:1");
    expect(refs()).toEqual(["agent"]);
    expect(workspace().parked).toEqual({});
  });

  it("keeps the stage of a worktree git calls prunable, and of a repository that cannot be read", () => {
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("term", { ref: "t-login" });
    workspace().selectWorkspace("/code/app");
    const prunable = {
      ...APP,
      worktrees: APP.worktrees.map((item) => (item.main ? item : { ...item, prunable: true })),
    };
    workspace().syncDaemon([prunable, SITE], null);
    expect(workspace().parked).toHaveProperty("/code/app-login");
    workspace().syncDaemon([{ ...APP, worktrees: [], error: "busy" }, SITE], null);
    expect(workspace().parked).toHaveProperty("/code/app-login");
  });

  it("does not bring back the saved stage of a worktree that was removed meanwhile", () => {
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("term", { ref: "t-login" });
    workspace().selectWorkspace("/code/app");
    workspace().openRepo("r2");
    workspace().syncDaemon(
      [{ ...APP, worktrees: APP.worktrees.filter((item) => item.main) }, SITE],
      null,
    );
    workspace().openRepo("r1");
    expect(workspace().parked).toEqual({});
    const saved = JSON.parse(localStorage.getItem("workspace.layout") ?? "{}");
    const key = Object.keys(saved.repos).find((other) => other.endsWith("|/code/app")) ?? "";
    expect(Object.keys(saved.repos[key].stages)).toEqual(["/code/app"]);
  });

  it("a draft resolved into a workspace that already has a stage joins it", () => {
    // Parked draft, target on screen.
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    workspace().syncDaemon([CART, SITE], []);
    workspace().selectWorkspace("/code/app-cart");
    workspace().openTab("browser", { ref: "http://cart" });
    expect(workspace().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    expect(refs()).toEqual(["agent", "http://cart", "agent", "t-draft"]);
    expect(workspace().parked).not.toHaveProperty("draft:1");

    // Selected draft, target parked: the draft's stage stays on screen and takes the other's tabs.
    workspace().syncDaemon(
      [{ ...CART, worktrees: [...CART.worktrees, worktree("/code/app-pay", "fix/pay")] }, SITE],
      [],
    );
    workspace().selectWorkspace("/code/app-pay");
    workspace().openTab("term", { ref: "t-pay" });
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-two" });
    const shown = workspace().panes[0]?.id;
    expect(workspace().resolveDraft("draft:2", "/code/app-pay")).toBe(true);
    expect(workspace().workspaceId).toBe("/code/app-pay");
    expect(workspace().panes[0]?.id).toBe(shown);
    expect(refs()).toEqual(["agent", "t-two", "t-pay"]);
    expect(workspace().parked).not.toHaveProperty("/code/app-pay");
  });

  it("a stage keeps its key when its draft gets a worktree, or a repository adopts it", () => {
    workspace().newDraft();
    expect(stageKey("draft:1")).toBe("draft:1");
    workspace().syncDaemon([CART, SITE], []);
    workspace().resolveDraft("draft:1", "/code/app-cart");
    expect(stageKey("/code/app-cart")).toBe("draft:1");
    expect(stageKey("/code/app")).toBe("/code/app");

    useShell.setState({ activeWorktree: null });
    resetWorkspace();
    localStorage.removeItem("workspace.layout");
    expect(stageKey(null)).toBe("");
    const panes = workspace().panes;
    useShell.getState().setActiveWorktree("/code/app");
    expect(workspace().repo?.provisional).toBe(true);
    expect(workspace().panes).toBe(panes);
    expect(stageKey("/code/app")).toBe("");
    workspace().syncDaemon([APP, SITE], []);
    expect(workspace().panes).toBe(panes);
    expect(stageKey("/code/app")).toBe("");
  });

  it("selectWorktree leaves a draft for the main worktree it stands on", () => {
    workspace().newDraft();
    useShell.getState().setActiveWorktree("/code/app");
    expect(workspace().workspaceId).toBe("draft:1");
    selectWorktree("/code/app");
    expect(workspace().workspaceId).toBe("/code/app");
    selectWorktree("/code/app-login");
    expect(workspace().workspaceId).toBe("/code/app-login");
    selectWorktree("/code/site");
    expect(workspace().repo?.id).toBe("r2");
  });

  it("a worktree selected before the daemon lists it keeps the repository and every stage", () => {
    workspace().openTab("term", { ref: "t-main" });
    const main = workspace().panes;
    useShell.getState().setActiveWorktree("/code/app-new");
    expect(workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(workspace().workspaces.map((ws) => ws.id)).toEqual([
      "/code/app",
      "/code/app-login",
      "/code/app-new",
    ]);
    expect(refs()).toEqual(["agent"]);
    expect(workspace().parked["/code/app"]?.panes).toBe(main);
    workspace().openTab("term", { ref: "t-new" });
    const fresh = workspace().panes;
    // Nothing of it is saved under this repository: it may be another's.
    const saved = JSON.parse(localStorage.getItem("workspace.layout") ?? "{}");
    expect(JSON.stringify(saved.repos)).not.toContain("/code/app-new");
    // An old list changes nothing; the row stays.
    workspace().syncDaemon([APP, SITE], null, false);
    expect(workspace().workspaces).toHaveLength(3);

    workspace().syncDaemon(
      [{ ...APP, worktrees: [...APP.worktrees, worktree("/code/app-new", "feat/new")] }, SITE],
      null,
    );
    expect(workspace().workspaceId).toBe("/code/app-new");
    expect(workspace().workspaces[2]?.branch).toBe("feat/new");
    expect(workspace().panes).toBe(fresh);
    expect(workspace().parked["/code/app"]?.panes).toBe(main);
  });

  it("an unlisted worktree that turns out to be another repository's takes its stage there", () => {
    useShell.getState().setActiveWorktree("/code/docs");
    workspace().openTab("term", { ref: "t-docs" });
    const panes = workspace().panes;
    workspace().syncDaemon(
      [
        APP,
        SITE,
        {
          repo: { id: "r3", path: "/code/docs", name: "docs" },
          worktrees: [{ ...worktree("/code/docs", "main", true), repo: "r3" }],
          error: null,
        },
      ],
      null,
    );
    expect(workspace().repo?.id).toBe("r3");
    expect(workspace().panes).toBe(panes);
  });

  it("tabRoot is the tab's own worktree, and never the selected one for a parked tab", () => {
    workspace().openTab("term", { ref: "t-main" });
    const term = workspace().panes[0]?.tabs[1];
    expect(tabRoot(workspace(), term ?? {})).toBe("/code/app");
    workspace().selectWorkspace("/code/app-login");
    expect(tabRoot(workspace(), term ?? {})).toBe("/code/app");
    // Its workspace is not listed (the row is gone, the stage not yet): no folder, not the selection's.
    useWorkspace.setState({
      workspaces: workspace().workspaces.filter((ws) => ws.id !== "/code/app"),
    });
    expect(tabRoot(workspace(), term ?? {})).toBeNull();
    expect(tabRoot(workspace(), workspace().panes[0]?.tabs[0] ?? {})).toBe("/code/app-login");
  });
});

describe("saved layouts that are damaged or old", () => {
  const read = () => JSON.parse(localStorage.getItem("workspace.layout") ?? "{}");
  const refsOf = (panes: { tabs: { ref?: string; kind: string }[] }[] | undefined) =>
    (panes ?? []).flatMap((pane) => pane.tabs.map((tab) => tab.ref ?? tab.kind));
  const stage = (pane: string, ...tabs: object[]) => ({
    layout: "single",
    tree: { type: "pane", id: pane },
    focusedPane: pane,
    panes: [{ id: pane, active: (tabs[0] as { id?: string })?.id, tabs }],
  });
  const term = (id: string) => ({ id, kind: "term", ref: id });

  /** Puts `saved` where the app repository is remembered, then opens it. */
  const openSaved = (saved: unknown) => {
    workspace().openRepo("r1");
    workspace().openRepo("r2");
    const store = read();
    const key = Object.keys(store.repos).find((other) => other.endsWith("|/code/app")) ?? "";
    expect(key).not.toBe("");
    store.repos[key] = saved;
    localStorage.setItem("workspace.layout", JSON.stringify(store));
    workspace().openRepo("r1");
  };

  it("opens the repository with an agent tab when nothing saved can be used", () => {
    for (const saved of [
      7,
      null,
      {},
      { stages: {} },
      { stages: { "/code/app": null, "/code/app-login": { panes: "none" } } },
    ]) {
      openSaved(saved);
      expect(workspace().repo?.id).toBe("r1");
      expect(refsOf(workspace().panes)).toEqual(["agent"]);
      expect(workspace().parked).toEqual({});
    }
  });

  it("keeps the stages that can be read beside one that cannot", () => {
    openSaved({
      trayTab: 4,
      stages: { "/code/app": { panes: [{}] }, "/code/app-login": stage("p1", term("t-login")) },
    });
    expect(refsOf(workspace().panes)).toEqual(["agent"]);
    expect(refsOf(workspace().parked["/code/app-login"]?.panes)).toEqual(["t-login"]);
    expect(workspace().trayTab).toBe("files");
  });

  it("gives a tab two stages claim to the first one only", () => {
    openSaved({
      stages: {
        "/code/app": stage("p1", term("same")),
        "/code/app-login": stage("p2", term("same")),
      },
    });
    expect(refsOf(workspace().panes)).toEqual(["same"]);
    expect(workspace().parked).toEqual({});
  });

  it("does not bring back the stage of a draft from an earlier launch, nor a pin to one", () => {
    openSaved({
      stages: {
        "/code/app": stage("p1", { id: "a1", kind: "agent", ws: "draft:7", ref: "c1" }),
        "draft:7": stage("p2", term("t-draft")),
      },
    });
    expect(workspace().parked).toEqual({});
    // The tab is there, as an empty chat of the selected workspace.
    expect(workspace().panes[0]?.tabs).toEqual([{ id: "a1", kind: "agent" }]);
    expect(tabWorkspace(workspace(), workspace().panes[0]?.tabs[0] ?? {})?.id).toBe("/code/app");
  });

  it("ignores ids that are not there any more", () => {
    workspace().openRepo("r1");
    workspace().openTab("term", { ref: "t1" });
    const before = workspace();
    before.openRepo("gone");
    before.selectWorkspace("gone");
    before.closeTab("gone", "gone");
    before.closeOtherTabs(before.panes[0]?.id ?? "", "gone");
    before.renameTab("gone", "x");
    before.noteDraftChat("draft:9", "c1");
    before.discardDraft("draft:9");
    expect(before.resolveDraft("draft:9", "/code/app-login")).toBe(false);
    expect(showTab("gone")).toBe(false);
    expect(workspace()).toBe(before);
  });
});

describe("closing the last tab", () => {
  it("of a parked workspace leaves that stage one empty chat of its own", () => {
    workspace().openRepo("r1");
    const pane = workspace().panes[0];
    const tab = pane?.tabs[0]?.id ?? "";
    workspace().updateTab(tab, { ref: "c1" });
    workspace().selectWorkspace("/code/app-login");
    const shown = workspace().panes;
    workspace().closeTab(pane?.id ?? "", tab);
    expect(workspace().panes).toBe(shown);
    const left = workspace().parked["/code/app"]?.panes;
    expect(left?.map((each) => each.tabs.length)).toEqual([1]);
    expect(left?.[0]?.tabs[0]).toMatchObject({ kind: "agent", ws: "/code/app" });
    expect(left?.[0]?.tabs[0]?.ref).toBeUndefined();
    // It is brought back in the workspace it was closed in, not the one on screen.
    expect(selectCanReopen(workspace())).toBe(false);
    workspace().selectWorkspace("/code/app");
    workspace().reopenClosedTab();
    expect(everyTab(workspace()).filter((each) => each.ref === "c1")).toHaveLength(1);
  });

  it("finds a tab in any parked workspace, not only the first", () => {
    const CART = { ...APP, worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")] };
    workspace().syncDaemon([CART, SITE], []);
    workspace().openRepo("r1");
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("term", { ref: "t-login" });
    const tab = workspace().panes[0]?.tabs[1]?.id ?? "";
    workspace().selectWorkspace("/code/app-cart");
    workspace().renameTab(tab, "server");
    expect(findTabAnywhere(workspace(), (each) => each.id === tab)).toMatchObject({
      ws: "/code/app-login",
      tab: { name: "server" },
    });
  });
});

describe("a repository there is little to show of", () => {
  const only = (over: Partial<Worktree>): RepoWorktrees => ({
    ...APP,
    worktrees: [{ ...worktree("/code/app", "main", true), ...over }],
  });

  it("with no worktree to work in cannot be opened", () => {
    workspace().syncDaemon([only({ bare: true }), SITE], []);
    workspace().openRepo("r1");
    expect(workspace().repo).toBeNull();
    expect(useShell.getState().activeWorktree).toBeNull();
  });

  it("whose main worktree is bare has nowhere for a draft to stand", () => {
    const bare = only({ bare: true });
    workspace().syncDaemon(
      [
        { ...bare, worktrees: [...bare.worktrees, worktree("/code/app-login", "feat/login")] },
        SITE,
      ],
      [],
    );
    workspace().openRepo("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().newDraft()).toBeNull();
    expect(workspace().workspaces.map((ws) => ws.id)).toEqual(["/code/app-login"]);
  });

  it("names a worktree on no branch by its commit, and one with no commit as detached", () => {
    workspace().syncDaemon([only({ branch: null, detached: true })], []);
    workspace().openRepo("r1");
    expect(workspace().workspaces[0]?.branch).toBe("abc1234");
    workspace().syncDaemon([only({ branch: null, head: null, detached: true })], []);
    expect(workspace().workspaces[0]?.branch).toBe("detached");
  });
});

describe("drafts and what else is open", () => {
  const CART = { ...APP, worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")] };
  const refsOf = (panes: { tabs: { ref?: string; kind: string }[] }[] | undefined) =>
    (panes ?? []).flatMap((pane) => pane.tabs.map((tab) => tab.ref ?? tab.kind));

  beforeEach(() => {
    localStorage.removeItem("workspace.layout");
    workspace().openRepo("r1");
  });

  it("a chat is noted in its draft once", () => {
    workspace().newDraft();
    workspace().noteDraftChat("draft:1", "c1");
    workspace().noteDraftChat("draft:1", "c1");
    expect(workspace().workspaces.find((ws) => ws.draft)?.draft?.chats).toEqual(["c1"]);
  });

  it("a tab closed in a draft can be reopened in the workspace the draft became", () => {
    workspace().openTab("browser", { ref: "http://main" });
    const main = workspace().panes[0];
    workspace().closeTab(main?.id ?? "", main?.tabs[1]?.id ?? "");
    workspace().newDraft();
    workspace().openTab("browser", { ref: "http://draft" });
    const pane = workspace().panes[0];
    workspace().closeTab(pane?.id ?? "", pane?.tabs[1]?.id ?? "");
    workspace().syncDaemon([CART, SITE], []);
    expect(workspace().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    expect(selectCanReopen(workspace())).toBe(true);
    workspace().reopenClosedTab();
    expect(refsOf(workspace().panes)).toEqual(["agent", "http://draft"]);
    // The one closed in the main workspace is still that one's.
    expect(selectCanReopen(workspace())).toBe(false);
    workspace().selectWorkspace("/code/app");
    expect(selectCanReopen(workspace())).toBe(true);
  });

  it("a draft discarded from another repository says which of its tabs went", () => {
    const dropped: string[] = [];
    const stop = onTabsDropped((tabs) => dropped.push(...tabs.map((tab) => tab.ref ?? tab.kind)));
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    workspace().openRepo("r2");
    const panes = workspace().panes;
    workspace().discardDraft("draft:1");
    stop();
    expect(dropped).toEqual(["agent", "t-draft"]);
    expect(workspace().repo?.id).toBe("r2");
    expect(workspace().panes).toBe(panes);
    workspace().openRepo("r1");
    expect(workspace().workspaces.some((ws) => ws.draft)).toBe(false);
  });

  it("a discarded draft's tabs make a stage for a main workspace that had none", () => {
    // Opened straight on another worktree: main was never on screen, nor saved.
    resetWorkspace();
    localStorage.removeItem("workspace.layout");
    useShell.setState({ activeWorktree: null });
    workspace().syncDaemon([APP, SITE], []);
    useShell.getState().setActiveWorktree("/code/app-login");
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    workspace().selectWorkspace("/code/app-login");
    expect(workspace().parked).not.toHaveProperty("/code/app");
    workspace().discardDraft("draft:1");
    expect(refsOf(workspace().parked["/code/app"]?.panes)).toEqual(["t-draft"]);
    expect(workspace().workspaceId).toBe("/code/app-login");
  });

  it("resolved from another repository, its tabs show on going straight to the worktree", () => {
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-draft" });
    const ids = workspace().panes[0]?.tabs.map((tab) => tab.id);
    workspace().openRepo("r2");
    workspace().syncDaemon([CART, SITE], []);
    expect(workspace().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    useShell.getState().setActiveWorktree("/code/app-cart");
    expect(workspace().workspaceId).toBe("/code/app-cart");
    expect(workspace().panes[0]?.tabs.map((tab) => tab.id)).toEqual(ids);
    expect(workspace().parked).not.toHaveProperty("draft:1");
  });

  it("resolved from another repository into a worktree with tabs of its own, joins them", () => {
    workspace().syncDaemon([CART, SITE], []);
    // Once with the repository opened on that worktree, once on another one.
    for (const [draft, landing] of [
      ["draft:1", "/code/app-cart"],
      ["draft:2", "/code/app"],
    ] as const) {
      localStorage.removeItem("workspace.layout");
      workspace().selectWorkspace("/code/app-cart");
      workspace().openTab("browser", { ref: "http://cart" });
      expect(workspace().newDraft()).toBe(draft);
      workspace().openTab("term", { ref: draft });
      workspace().selectWorkspace(landing);
      workspace().openRepo("r2");
      expect(workspace().resolveDraft(draft, "/code/app-cart")).toBe(true);
      useShell.getState().setActiveWorktree(landing);
      expect(workspace().workspaceId).toBe(landing);
      const cart =
        landing === "/code/app-cart"
          ? workspace().panes
          : workspace().parked["/code/app-cart"]?.panes;
      expect(refsOf(cart)).toContain("http://cart");
      expect(refsOf(cart)).toContain(draft);
    }
  });

  it("two drafts that became the same worktree while away share its stage", () => {
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-one" });
    workspace().newDraft();
    workspace().openTab("term", { ref: "t-two" });
    workspace().openRepo("r2");
    workspace().syncDaemon([CART, SITE], []);
    workspace().resolveDraft("draft:1", "/code/app-cart");
    workspace().resolveDraft("draft:2", "/code/app-cart");
    useShell.getState().setActiveWorktree("/code/app-cart");
    expect(refsOf(workspace().panes).filter((ref) => ref !== "agent")).toEqual(["t-one", "t-two"]);
  });

  it("a remembered tab pinned to a draft comes back pinned to what the draft became", () => {
    workspace().newDraft();
    workspace().selectWorkspace("/code/app-login");
    workspace().openTab("agent", { ws: "draft:1", fresh: true, ref: "c1" });
    workspace().openRepo("r2");
    workspace().syncDaemon([CART, SITE], []);
    workspace().resolveDraft("draft:1", "/code/app-cart");
    workspace().openRepo("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(workspace().panes[0]?.tabs[1]).toMatchObject({ ws: "/code/app-cart", ref: "c1" });
  });
});
