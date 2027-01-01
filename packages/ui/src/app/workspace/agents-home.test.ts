/**
 * One agent, one workspace: where the store lists an agent, what a draft does
 * with the chats started in it, and what is left pointing at a workspace that
 * went away or that the daemon keeps out of the app.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { chatSession } from "../../features/attention/testing";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { useShell } from "../store";
import { reopenTab } from "./model";
import {
  agentsOf,
  attention,
  chatsOf,
  describeWorktree,
  draftBecame,
  draftWorktreeAnnounced,
  draftWorktreeOfChat,
  everyTab,
  homeOf,
  homeOfAgent,
  isWorkspace,
  leaveWorktree,
  resetWorkspace,
  samePath,
  tabHome,
  tabWorkspace,
  useWorkspace,
  worksIn,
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

const MAIN = worktree("/code/app", "main", true);
const LOGIN = worktree("/code/app-login", "feat/login");
const CART = worktree("/code/app-cart", "fix/cart");
const app = (...worktrees: Worktree[]): RepoWorktrees => ({
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees,
  error: null,
});
const APP = app(MAIN, LOGIN);
const WITH_CART = app(MAIN, LOGIN, CART);
const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [{ ...worktree("/code/site", "main", true), repo: "r2" }],
  error: null,
};

const store = () => useWorkspace.getState();
const row = (id: string) => store().workspaces.find((workspace) => workspace.id === id);
const ids = () => store().workspaces.map((workspace) => workspace.id);
const statuses = () =>
  Object.fromEntries(store().workspaces.map((workspace) => [workspace.id, workspace.status]));
const tabs = () => store().panes.flatMap((pane) => pane.tabs);
const terminal = (path: string, spawned: string[] = []) => ({
  id: "s1",
  provider: "claude",
  worktree: path,
  terminal_id: "t1",
  title: "",
  status: "running" as const,
  exit_code: null,
  started_at_ms: 5,
  spawned,
});

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  store().syncDaemon([APP, SITE], []);
  store().openRepo("r1");
});

describe("where an agent belongs", () => {
  it("is its home when the daemon says one, else the worktree it started in", () => {
    expect(homeOf({ worktree: "/code/app" })).toBe("/code/app");
    expect(homeOf({ worktree: "/code/app", home: "/code/app-cart" })).toBe("/code/app-cart");
    expect(worksIn({ worktree: "/code/app", home: "/code/app-cart/" }, "/code/app-cart")).toBe(
      true,
    );
    expect(worksIn({ worktree: "/code/app", home: "/code/app-cart" }, "/code/app")).toBe(false);
  });

  it("is not a worktree it only created", () => {
    const maker = { worktree: "/code/app", spawned: ["/code/app-cart"] };
    expect(worksIn(maker, "/code/app")).toBe(true);
    expect(worksIn(maker, "/code/app-cart")).toBe(false);
  });

  it("compares paths give or take a trailing slash", () => {
    expect(samePath("/code/app/", "/code/app")).toBe(true);
    expect(samePath("/", "/")).toBe(true);
    expect(samePath("/code/app", "/code/app-login")).toBe(false);
  });

  it("puts one request of an agent that made three worktrees on one row", () => {
    const A = worktree("/code/app-a", "swarm/a");
    const B = worktree("/code/app-b", "swarm/b");
    store().syncDaemon([app(MAIN, A, B), SITE], []);
    store().syncChats([
      chatSession({
        id: "c1",
        worktree: "/code/app",
        status: "needs",
        spawned: ["/code/app-a", "/code/app-b"],
      }),
    ]);
    expect(statuses()).toEqual({
      "/code/app": "needs",
      "/code/app-a": "idle",
      "/code/app-b": "idle",
    });
    expect(attention(store())).toHaveLength(1);
    // The rows still say who opened them.
    expect(row("/code/app-a")?.opener).toBe("codex");
  });

  it("counts a terminal agent where it started, not in a worktree it made", () => {
    store().syncDaemon([WITH_CART, SITE], [terminal("/code/app", ["/code/app-cart"])]);
    expect(statuses()).toMatchObject({ "/code/app": "working", "/code/app-cart": "idle" });
    expect(row("/code/app-cart")?.opener).toBe("claude");
  });

  it("counts a terminal agent in the worktree it made for itself, and only there", () => {
    store().syncDaemon(
      [WITH_CART, SITE],
      [{ ...terminal("/code/app", ["/code/app-cart"]), home: "/code/app-cart/" }],
    );
    expect(statuses()).toMatchObject({ "/code/app": "idle", "/code/app-cart": "working" });
    expect(row("/code/app-cart")).toMatchObject({ harness: "claude", opener: "claude" });
    expect(row("/code/app")?.harness).toBeNull();
    expect(homeOfAgent({ kind: "terminal", id: "s1", worktree: "/code/app" })).toBe(
      "/code/app-cart/",
    );
  });

  it("an empty home says nothing: the worktree it started in", () => {
    expect(homeOf({ worktree: "/code/app", home: "" })).toBe("/code/app");
  });

  it("moves an agent the moment the daemon says so, and back the same way", () => {
    store().syncDaemon([WITH_CART, SITE], [terminal("/code/app")]);
    store().syncChats([chatSession({ id: "c1", worktree: "/code/app-login", status: "working" })]);
    expect(statuses()).toMatchObject({ "/code/app": "working", "/code/app-login": "working" });

    store().agentMoved("terminal", "s1", "/code/app-cart");
    expect(statuses()).toEqual({
      "/code/app": "idle",
      "/code/app-login": "working",
      "/code/app-cart": "working",
    });
    store().agentMoved("chat", "c1", "/code/app-cart/");
    expect(statuses()).toMatchObject({ "/code/app-login": "idle", "/code/app-cart": "working" });
    // An agent the lists do not hold: nothing to move.
    store().agentMoved("terminal", "s9", "/code/app-login");
    expect(statuses()).toMatchObject({ "/code/app-login": "idle" });

    store().agentMoved("terminal", "s1", "/code/app");
    store().agentMoved("chat", "c1", "/code/app-login");
    expect(statuses()).toEqual({
      "/code/app": "working",
      "/code/app-login": "working",
      "/code/app-cart": "idle",
    });
  });

  it("moves a tab to another workspace's stage, keeping its id", () => {
    store().openTab("term");
    const [agent, term] = tabs();
    const id = agent?.id ?? "";
    expect(store().moveTabToWorkspace(id, "/code/app-login")).toBe(true);
    // Main keeps its terminal; the agent tab is login's, and its view is the same one.
    expect(tabs().map((tab) => tab.id)).toEqual([term?.id]);
    const login = store().parked["/code/app-login"];
    expect(login?.panes.flatMap((pane) => pane.tabs).map((tab) => tab.id)).toEqual([id]);
    expect(tabHome(store(), id)).toBe("/code/app-login");
    // Already there, or not open: nothing to do.
    expect(store().moveTabToWorkspace(id, "/code/app-login")).toBe(false);
    expect(store().moveTabToWorkspace("t-none", "/code/app")).toBe(false);
    // Into the selected stage, from a parked one: behind what is in front.
    expect(store().moveTabToWorkspace(id, "/code/app")).toBe(true);
    expect(tabs().map((tab) => tab.id)).toEqual([term?.id, id]);
    expect(store().panes[0]?.active).toBe(term?.id);
    // Login was left with nothing: it has what a stage starts with, an empty agent tab.
    const after = store().parked["/code/app-login"]?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ kind: "agent", ws: "/code/app-login" });
    expect(after[0]?.ref).toBeUndefined();
  });

  it("does not count an agent of another repository", () => {
    store().syncChats([chatSession({ id: "c9", worktree: "/code/site", status: "working" })]);
    expect(statuses()).toEqual({ "/code/app": "idle", "/code/app-login": "idle" });
    store().openRepo("r2");
    expect(statuses()).toEqual({ "/code/site": "working" });
  });

  it("counts chats that arrived before the worktree list", () => {
    resetWorkspace();
    useShell.setState({ activeWorktree: "/code/app-login" });
    store().syncChats([chatSession({ id: "c1", worktree: "/code/app-login", status: "working" })]);
    store().syncDaemon([APP, SITE], []);
    expect(row("/code/app-login")?.status).toBe("working");
  });
});

describe("the agents of a workspace (chatsOf, agentsOf)", () => {
  const ofDraft = chatSession({ id: "c-draft", worktree: "/code/app" });
  const ofMain = chatSession({ id: "c-main", worktree: "/code/app" });
  const ofLogin = chatSession({ id: "c-login", worktree: "/code/app-login" });
  const all = [ofDraft, ofMain, ofLogin];
  const idsOf = (list: { id: string }[]) => list.map((chat) => chat.id);

  beforeEach(() => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c-draft");
  });

  it("a draft has the chats started in it and no terminal agents", () => {
    const draft = row("draft:1");
    if (!draft) throw new Error("no draft");
    const here = agentsOf(draft, { chats: all, sessions: [terminal("/code/app")] });
    expect(idsOf(here.chats)).toEqual(["c-draft"]);
    expect(here.sessions).toEqual([]);
  });

  it("the main workspace does not have a draft's chat, though they share a path", () => {
    const main = row("/code/app");
    if (!main) throw new Error("no main");
    const here = agentsOf(main, { chats: all, sessions: [terminal("/code/app")] });
    expect(idsOf(here.chats)).toEqual(["c-main"]);
    expect(here.sessions).toHaveLength(1);
    expect(idsOf(chatsOf({ path: "/code/app-login" }, all))).toEqual(["c-login"]);
  });

  it("once the draft has its worktree, its chat is that workspace's alone", () => {
    store().syncDaemon([WITH_CART, SITE], null);
    expect(store().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    // An older daemon: the chat still says the main worktree.
    expect(idsOf(chatsOf({ path: "/code/app-cart" }, all))).toEqual(["c-draft"]);
    expect(idsOf(chatsOf({ path: "/code/app" }, all))).toEqual(["c-main"]);
    expect(draftWorktreeOfChat("c-draft")).toBe("/code/app-cart");
    expect(homeOfAgent({ kind: "chat", id: "c-draft", worktree: "/code/app" })).toBe(
      "/code/app-cart",
    );
  });

  it("a chat that began in a draft moves on when the daemon names another worktree", () => {
    const DOCS = worktree("/code/app-docs", "docs");
    store().syncDaemon([app(MAIN, LOGIN, CART, DOCS), SITE], []);
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
    expect(store().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    const chat = (home?: string) => ({
      id: "c1",
      worktree: "/code/app",
      ...(home ? { home } : {}),
    });
    // A list that has not heard of the draft's worktree does not take the chat back to main.
    expect(homeOf(chat())).toBe("/code/app-cart");
    expect(homeOf(chat("/code/app"))).toBe("/code/app-cart");
    expect(homeOf(chat("/code/app-cart/"))).toBe("/code/app-cart");
    // The agent made another worktree for itself: it lives there now.
    expect(homeOf(chat("/code/app-docs"))).toBe("/code/app-docs");
    expect(homeOfAgent({ kind: "chat", id: "c1", worktree: "/code/app" })).toBe("/code/app-cart");
    expect(homeOfAgent({ kind: "chat", id: "c1", worktree: "/code/app-docs" })).toBe(
      "/code/app-docs",
    );
  });

  it("a chat discarded with its draft is the main workspace's again", () => {
    store().discardDraft("draft:1");
    expect(idsOf(chatsOf({ path: "/code/app" }, all))).toEqual(["c-draft", "c-main"]);
  });
});

describe("a draft's chat on the rows", () => {
  const working = (more = {}) =>
    chatSession({ id: "c1", worktree: "/code/app", status: "working", ...more });

  beforeEach(() => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
  });

  it("while it is a draft, its agent does not make the main workspace look busy", () => {
    store().syncChats([working()]);
    expect(statuses()).toEqual({
      "/code/app": "idle",
      "/code/app-login": "idle",
      "draft:1": "working",
    });
  });

  it("once it has its worktree, its agent is that workspace's and not main's", () => {
    store().syncDaemon([WITH_CART, SITE], null);
    expect(store().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    store().syncChats([working({ spawned: ["/code/app-cart"] })]);
    expect(statuses()).toEqual({
      "/code/app": "idle",
      "/code/app-login": "idle",
      "/code/app-cart": "working",
    });
  });

  it("after a reload the draft is gone and its chat is the main workspace's alone", () => {
    const chats = [working()];
    store().syncChats(chats);
    resetWorkspace();
    store().syncDaemon([APP, SITE], []);
    store().openRepo("r1");
    store().syncChats(chats);
    expect(statuses()).toEqual({ "/code/app": "working", "/code/app-login": "idle" });
  });
});

describe("a draft becomes its worktree from what the lists say", () => {
  beforeEach(() => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
  });

  it("when the chat lists a worktree it made and the list holds it (event missed)", () => {
    store().syncChats([
      chatSession({
        id: "c1",
        worktree: "/code/app",
        status: "working",
        spawned: ["/code/app-cart"],
      }),
    ]);
    // Not before the list holds it.
    expect(ids()).toContain("draft:1");
    store().syncDaemon([WITH_CART, SITE], null);
    expect(statuses()).toEqual({
      "/code/app": "idle",
      "/code/app-login": "idle",
      "/code/app-cart": "working",
    });
    expect(draftBecame("draft:1")).toBe("/code/app-cart");
    expect(store().workspaceId).toBe("/code/app-cart");
    expect(useShell.getState().activeWorktree).toBe("/code/app-cart");
  });

  it("when the list came first and the chat says so afterwards", () => {
    store().syncDaemon([WITH_CART, SITE], null);
    expect(ids()).toContain("draft:1");
    store().syncChats([
      chatSession({ id: "c1", worktree: "/code/app", spawned: ["/code/app-cart"] }),
    ]);
    expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]);
  });

  it("to the chat's home when the daemon says one, not to another worktree it made", () => {
    const DOCS = worktree("/code/app-docs", "docs");
    store().syncDaemon([app(MAIN, LOGIN, DOCS, CART), SITE], null);
    // Still waiting for its own worktree: `home` is the main one.
    store().syncChats([
      chatSession({ id: "c1", worktree: "/code/app", home: "/code/app", awaiting_worktree: true }),
    ]);
    expect(ids()).toContain("draft:1");
    store().syncChats([
      chatSession({
        id: "c1",
        worktree: "/code/app",
        home: "/code/app-cart",
        spawned: ["/code/app-docs", "/code/app-cart"],
      }),
    ]);
    expect(draftBecame("draft:1")).toBe("/code/app-cart");
  });

  it("leaves the selection alone when another workspace is selected", () => {
    store().selectWorkspace("/code/app-login");
    store().syncChats([
      chatSession({ id: "c1", worktree: "/code/app", spawned: ["/code/app-cart"] }),
    ]);
    store().syncDaemon([WITH_CART, SITE], null);
    expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]);
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("when the event named a worktree the list did not hold yet", () => {
    expect(draftWorktreeAnnounced("c1", "/code/app-cart")).toBe(false);
    // Only the first worktree announced for the chat is the draft's.
    expect(draftWorktreeAnnounced("c1", "/code/app-docs")).toBe(false);
    store().syncDaemon([app(MAIN, LOGIN, worktree("/code/app-docs", "docs"), CART), SITE], null);
    expect(draftBecame("draft:1")).toBe("/code/app-cart");
    expect(draftWorktreeAnnounced("c1", "/code/app-cart")).toBe(true);
  });

  it("only once its repository can be read again", () => {
    const chat = chatSession({ worktree: "/code/app", spawned: ["/code/app-cart"] });
    store().syncDaemon([{ ...WITH_CART, error: "git: index.lock exists" }, SITE], null);
    store().syncChats([chat]);
    expect(draftBecame("draft:1")).toBeUndefined();
    expect(store().workspaceId).toBe("draft:1");
    store().syncDaemon([WITH_CART, SITE], null);
    expect(draftBecame("draft:1")).toBe("/code/app-cart");
    expect(store().workspaceId).toBe("/code/app-cart");
  });

  it("goes with its pinned tab though another repository was on screen", () => {
    store().openTab("agent", { ws: "draft:1", fresh: true, ref: "c1" });
    store().openRepo("r2");
    store().syncDaemon([WITH_CART, SITE], null);
    expect(store().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    store().openRepo("r1");
    // In the stage the draft's became: the new workspace's, wherever the repository opened.
    const tab = everyTab(store()).find((candidate) => candidate.ref === "c1");
    expect(tabHome(store(), tab?.id ?? "")).toBe("/code/app-cart");
    expect(tab?.ws).toBe("/code/app-cart");
    expect(tabWorkspace(store(), tab ?? {})?.id).toBe("/code/app-cart");
  });
});

describe("a worktree the daemon keeps out of the app (shown: false)", () => {
  const HIDDEN = { ...worktree("/code/app/.claude/worktrees/agent-1", "agent-1"), shown: false };

  it("is not a workspace, but can still be looked up", () => {
    store().syncDaemon([app(MAIN, LOGIN, HIDDEN), SITE], null);
    expect(ids()).toEqual(["/code/app", "/code/app-login"]);
    expect(isWorkspace(HIDDEN.path)).toBe(false);
    expect(isWorkspace("/code/app-login")).toBe(true);
    expect(describeWorktree(HIDDEN.path)).toMatchObject({ branch: "agent-1" });
    // Not something to select.
    store().selectWorkspace(HIDDEN.path);
    expect(store().workspaceId).toBe("/code/app");
  });

  it("an older daemon says nothing: every worktree is a workspace", () => {
    store().syncDaemon([WITH_CART, SITE], null);
    expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]);
  });

  it("a selected workspace that becomes hidden gives way like one that went away", () => {
    store().syncDaemon([WITH_CART, SITE], null);
    store().selectWorkspace("/code/app-login");
    store().selectWorkspace("/code/app-cart");
    store().syncDaemon([app(MAIN, LOGIN, { ...CART, shown: false }), SITE], null);
    expect(ids()).toEqual(["/code/app", "/code/app-login"]);
    expect(store().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");
    // Nor somewhere to go back to.
    store().openRepo("r2");
    store().openRepo("r1");
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("a draft waits until its worktree is shown, not only listed", () => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
    store().syncChats([
      chatSession({ id: "c1", worktree: "/code/app", spawned: ["/code/app-cart"] }),
    ]);
    store().syncDaemon([app(MAIN, LOGIN, { ...CART, shown: false }), SITE], null);
    expect(ids()).toEqual(["/code/app", "/code/app-login", "draft:1"]);
    expect(store().resolveDraft("draft:1", "/code/app-cart")).toBe(false);
    // The daemon marks it shown once it has credited the agent.
    store().syncDaemon([app(MAIN, LOGIN, { ...CART, shown: true }), SITE], null);
    expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]);
  });
});

describe("a workspace that went away", () => {
  beforeEach(() => {
    store().syncDaemon([WITH_CART, SITE], null);
  });

  const pinned = () => tabs().filter((tab) => tab.ws === "/code/app-cart");

  it("leaves no tab pinned to it when the list drops it", () => {
    store().openTab("agent", { ws: "/code/app-cart", fresh: true, ref: "c1" });
    store().syncDaemon([APP, SITE], null);
    expect(pinned()).toEqual([]);
    for (const tab of tabs()) {
      expect(tabWorkspace(store(), tab)).toBeDefined();
      expect(tab.ref).toBeUndefined();
    }
  });

  it("keeps the pin on a list that cannot say it is gone", () => {
    store().openTab("agent", { ws: "/code/app-cart", fresh: true, ref: "c1" });
    store().syncDaemon([APP, SITE], null, false);
    expect(pinned()).toHaveLength(1);
    store().syncDaemon([{ ...APP, worktrees: [], error: "git failed" }, SITE], null);
    expect(pinned()).toHaveLength(1);
  });

  it("leaves no tab pinned to it when it is closed here", () => {
    store().openTab("agent", { ws: "/code/app-cart", fresh: true, ref: "c1" });
    store().selectWorkspace("/code/app-cart");
    leaveWorktree("/code/app-cart");
    expect(pinned()).toEqual([]);
    expect(tabs().every((tab) => tab.ref === undefined)).toBe(true);
  });

  it("is not what a remembered tab comes back pinned to", () => {
    store().openTab("agent", { ws: "/code/app-cart", fresh: true, ref: "c1" });
    store().openRepo("r2");
    store().syncDaemon([APP, SITE], null);
    store().openRepo("r1");
    expect(pinned()).toEqual([]);
  });

  it("is not what a reopened tab comes back pinned to, nor is a discarded draft", () => {
    store().openTab("agent", { ws: "/code/app-cart", fresh: true, ref: "c1" });
    const pane = store().panes[0];
    const tab = pane?.tabs.find((candidate) => candidate.ws === "/code/app-cart");
    store().closeTab(pane?.id ?? "", tab?.id ?? "");
    store().syncDaemon([APP, SITE], null);
    store().reopenClosedTab();
    expect(tabs().filter((each) => each.kind === "agent")).toHaveLength(2);
    expect(tabs().every((each) => each.ws == null && each.ref === undefined)).toBe(true);

    const draft = store().newDraft() ?? "";
    store().openTab("agent", { ws: draft, fresh: true });
    const again = store().panes[0];
    const own = again?.tabs.find((candidate) => candidate.ws === draft);
    store().closeTab(again?.id ?? "", own?.id ?? "");
    store().discardDraft(draft);
    store().reopenClosedTab();
    const known = ids();
    for (const each of tabs()) expect(each.ws == null || known.includes(each.ws)).toBe(true);
  });

  it("takes its status override with it", () => {
    store().setWorkspaceStatus("/code/app-cart", "needs");
    expect(row("/code/app-cart")?.status).toBe("needs");
    store().syncDaemon([APP, SITE], null);
    store().syncDaemon([WITH_CART, SITE], null);
    expect(row("/code/app-cart")?.status).toBe("idle");
  });
});

describe("reopening a closed agent tab", () => {
  it("shows the tab that took its chat meanwhile, whatever either is pinned to", () => {
    store().openTab("agent", { ws: "/code/app", fresh: true, ref: "c1" });
    const pane = store().panes[0];
    const pinned = pane?.tabs.find((tab) => tab.ref === "c1");
    store().closeTab(pane?.id ?? "", pinned?.id ?? "");
    // The tab that follows the selection takes the chat.
    const follower = tabs().find((tab) => tab.kind === "agent");
    store().updateTab(follower?.id ?? "", { ref: "c1" });
    store().reopenClosedTab();
    expect(tabs().filter((tab) => tab.ref === "c1")).toHaveLength(1);
  });

  it("is the model's rule: an agent tab is the same tab by its chat alone", () => {
    const state = {
      layout: store().layout,
      tree: store().tree,
      panes: store().panes,
      focusedPane: store().focusedPane,
    };
    const pane = state.panes[0];
    if (!pane) throw new Error("no pane");
    const first = pane.tabs[0];
    if (!first) throw new Error("no tab");
    const bound = { ...state, panes: [{ ...pane, tabs: [{ ...first, ref: "c1" }] }] };
    const next = reopenTab(bound, {
      tab: { kind: "agent", ws: "/code/app", ref: "c1" },
      paneId: pane.id,
      index: 1,
    });
    expect(next.panes[0]?.tabs).toHaveLength(1);
  });
});

describe("selecting a workspace with another workspace's agent tab in front", () => {
  beforeEach(() => {
    // "New agent" in main left a tab pinned to main, in front.
    store().openTab("agent", { ws: "/code/app", fresh: true, ref: "c1" });
  });

  const front = () => {
    const pane = store().panes.find((candidate) => candidate.id === store().focusedPane);
    return pane?.tabs.find((tab) => tab.id === pane.active);
  };

  it("brings the tab that follows the selection to the front", () => {
    expect(front()?.ws).toBe("/code/app");
    store().selectWorkspace("/code/app-login");
    expect(front()?.ws ?? null).toBeNull();
    expect(tabWorkspace(store(), front() ?? {})?.id).toBe("/code/app-login");
  });

  // Each workspace has its own stage: the rule works on the stage that
  // comes on screen, so the tabs are set up in that workspace's.
  it("prefers nothing over a tab pinned to the new selection only when there is no follower", () => {
    store().selectWorkspace("/code/app-login");
    const pane = store().panes[0];
    const follower = pane?.tabs.find((tab) => !tab.ws);
    store().openTab("agent", { ws: "/code/app", fresh: true, ref: "c2" });
    store().openTab("agent", { ws: "/code/app-login", fresh: true });
    store().closeTab(pane?.id ?? "", follower?.id ?? "");
    store().activateTab(pane?.id ?? "", tabs().find((tab) => tab.ws === "/code/app")?.id ?? "");
    store().selectWorkspace("/code/app");
    store().selectWorkspace("/code/app-login");
    expect(front()?.ws).toBe("/code/app-login");
  });

  it("does nothing when the pane has no agent tab of that workspace, or another kind is in front", () => {
    store().selectWorkspace("/code/app-login");
    const pane = store().panes[0];
    const follower = pane?.tabs.find((tab) => !tab.ws);
    store().openTab("agent", { ws: "/code/app", fresh: true, ref: "c2" });
    store().closeTab(pane?.id ?? "", follower?.id ?? "");
    store().selectWorkspace("/code/app");
    store().selectWorkspace("/code/app-login");
    expect(front()?.ws).toBe("/code/app");

    store().openTab("agent", { fresh: true });
    store().openTab("term", { fresh: true });
    store().selectWorkspace("/code/app");
    store().selectWorkspace("/code/app-login");
    expect(front()?.kind).toBe("term");
  });
});

describe("an agent whose workspace goes away", () => {
  const born = () => {
    const draft = store().newDraft() ?? "";
    store().noteDraftChat(draft, "c1");
    store().syncDaemon([WITH_CART, SITE], null);
    expect(store().resolveDraft(draft, "/code/app-cart")).toBe(true);
    expect(draftWorktreeOfChat("c1")).toBe("/code/app-cart");
  };

  it("belongs where it was started again once its worktree is not listed", () => {
    born();
    store().syncDaemon([APP, SITE], null);
    expect(draftWorktreeOfChat("c1")).toBeUndefined();
    expect(homeOf({ id: "c1", worktree: "/code/app" })).toBe("/code/app");
  });

  it("and at once when the worktree is closed here, with its status override", () => {
    born();
    store().setWorkspaceStatus("/code/app-cart", "needs");
    store().setWorkspaceStatus("/code/app-login", "working");
    leaveWorktree("/code/app-cart/");
    expect(draftWorktreeOfChat("c1")).toBeUndefined();
    // Recomputed from what is left: only the closed one's override went.
    store().syncDaemon([WITH_CART, SITE], null);
    expect(row("/code/app-cart")?.status).toBe("idle");
    expect(row("/code/app-login")?.status).toBe("working");
  });

  it("leaves no parked tab pinned to it", () => {
    store().syncDaemon([WITH_CART, SITE], null);
    store().openTab("agent", { ws: "/code/app-cart", fresh: true, ref: "c1" });
    store().selectWorkspace("/code/app-login");
    store().syncDaemon([APP, SITE], null);
    const parked = store().parked["/code/app"]?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(parked).toHaveLength(2);
    expect(parked.every((tab) => tab.ws == null && tab.ref === undefined)).toBe(true);
  });
});

describe("an agent that is through", () => {
  const finished = (overrides: Parameters<typeof chatSession>[0] = {}) =>
    chatSession({ id: "c1", worktree: "/code/app", status: "done", running: false, ...overrides });
  const closeAgentTabs = () => {
    for (const pane of store().panes)
      for (const tab of pane.tabs)
        if (tab.kind === "agent") store().closeTab(pane.id, tab.id, true);
  };

  it("is not said of main once it left for its own worktree and only a browser is there", () => {
    store().openTab("browser", { ref: "https://github.com" });
    // Main's history: chats whose tabs were closed long ago.
    const history = [finished({ id: "old1" }), finished({ id: "old2", status: "failed" })];
    const agent = finished({ status: "working", running: true });
    store().syncChats([...history, agent]);
    expect(row("/code/app")).toMatchObject({ status: "working", harness: "codex" });

    store().syncDaemon([WITH_CART, SITE], null);
    store().agentMoved("chat", "c1", "/code/app-cart");
    expect(row("/code/app")).toMatchObject({ status: "idle", harness: null, since: null });
    expect(row("/code/app-cart")).toMatchObject({ status: "working", harness: "codex" });
  });

  it("counts while a tab of its workspace shows it, and goes with the tab", () => {
    store().syncChats([finished()]);
    expect(row("/code/app")).toMatchObject({ status: "idle", harness: null });
    store().openTab("agent", { fresh: true, ref: "c1" });
    expect(row("/code/app")).toMatchObject({ status: "done", harness: "codex" });
    // The tab is parked, not closed.
    store().selectWorkspace("/code/app-login");
    expect(row("/code/app")?.status).toBe("done");
    store().selectWorkspace("/code/app");
    closeAgentTabs();
    expect(row("/code/app")).toMatchObject({ status: "idle", harness: null });
  });

  it("is not counted for a tab in another workspace", () => {
    store().syncChats([finished()]);
    store().selectWorkspace("/code/app-login");
    store().openTab("agent", { fresh: true, ref: "c1" });
    expect(statuses()).toEqual({ "/code/app": "idle", "/code/app-login": "idle" });
  });

  it("counts without a tab until somebody has looked at it", () => {
    store().syncChats([finished({ unseen: true })]);
    expect(row("/code/app")).toMatchObject({ status: "done", unseen: true });
    store().syncChats([finished()]);
    expect(row("/code/app")).toMatchObject({ status: "idle", unseen: false });
  });

  it("counts in a terminal only while its program runs", () => {
    const report = { state: "done" as const, question: false, message: null, at_ms: 9 };
    store().syncDaemon(null, [{ ...terminal("/code/app"), report }]);
    expect(row("/code/app")).toMatchObject({ status: "done", harness: "claude" });
    store().syncDaemon(null, [{ ...terminal("/code/app"), status: "finished", exit_code: 0 }]);
    expect(row("/code/app")).toMatchObject({ status: "idle", harness: null });
  });
});

describe("what the daemon's lists say of an agent", () => {
  it("names its home for an event that only names where it started", () => {
    store().syncChats([chatSession({ worktree: "/code/app", home: "/code/app-login" })]);
    const event = { id: "c1", worktree: "/code/app" };
    expect(homeOfAgent({ kind: "chat", ...event })).toBe("/code/app-login");
    // A terminal session with the same id is another agent.
    expect(homeOfAgent({ kind: "terminal", ...event })).toBe("/code/app");
  });

  it("names the newest of two agents that made a worktree as the one that opened it", () => {
    store().syncDaemon([WITH_CART, SITE], [terminal("/code/app", ["/code/app-cart"])]);
    store().syncChats([
      chatSession({ worktree: "/code/app", started_at_ms: 9, spawned: ["/code/app-cart"] }),
    ]);
    expect(row("/code/app-cart")?.opener).toBe("codex");
  });

  it("shows a status it does not know, from a newer daemon, as idle", () => {
    store().syncChats([chatSession({ status: "dreaming" as never, unseen: true })]);
    expect(row("/code/app-login")).toMatchObject({ status: "idle", harness: "codex" });
  });
});
