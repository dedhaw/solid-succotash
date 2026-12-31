import { beforeEach, describe, expect, it } from "vitest";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, tabWorkspace, useWorkspace } from "../../app/workspace/store";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { chatForTab } from "./AgentView";
import { resetAgentData, useAgentData } from "./agentData";
import type { ChatSession } from "./chat";
import { draftKey, draftOf, editDraft, resetDrafts } from "./drafts";
import {
  agentInFront,
  agentTabs,
  newAgentTab,
  showAgentTab,
  takeAgentTabsAlong,
} from "./show";
import type { Session } from "./types";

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
  worktrees: [worktree("/code/app", "main", true), worktree("/code/app-cart", "fix/cart")],
  error: null,
};

const chat = (id: string, path: string, spawned: string[] = []): ChatSession => ({
  id,
  provider: "claude",
  worktree: path,
  title: "",
  status: "working",
  running: true,
  model: null,
  cost_usd: null,
  pending: [],
  subagents: [],
  spawned,
  started_at_ms: 1,
  updated_at_ms: 1,
  seq: 1,
});

const store = () => useWorkspace.getState();
const tabs = () => store().panes.flatMap((pane) => pane.tabs);

beforeEach(() => {
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAgentData();
  resetDrafts();
  store().syncDaemon([APP], []);
  store().openRepo("r1");
  // The chat's home is fix/cart, which is selected.
  useAgentData.setState({ chats: [chat("c1", "/code/app-cart")] });
  store().selectWorkspace("/code/app-cart");
});

describe("showing an agent's tab in a workspace", () => {
  it("goes to the tab that already has the chat", () => {
    const [first] = tabs();
    store().updateTab(first?.id ?? "", { ref: "c1" });
    store().openTab("term");

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(tabs()).toHaveLength(2);
    expect(focusedTab(store())).toMatchObject({ id: first?.id, ref: "c1" });
  });

  it('ends the tab\'s "new chat" there: it has a chat again', () => {
    const [first] = tabs();
    const { setFresh } = useAgentData.getState();
    setFresh(first?.id ?? "", "/code/app-cart", true);

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(focusedTab(store())).toMatchObject({ id: first?.id, ref: "c1" });
    expect(useAgentData.getState().fresh).toEqual({});
  });

  it("gives the chat to the workspace's agent tab when that has none of its own", () => {
    const [first] = tabs();
    // Still bound to a chat of the workspace the window came from.
    useAgentData.setState({
      chats: [chat("c1", "/code/app-cart"), chat("c2", "/code/app")],
    });
    store().updateTab(first?.id ?? "", { ref: "c2" });

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(tabs()).toHaveLength(1);
    expect(focusedTab(store())).toMatchObject({ id: first?.id, ref: "c1" });
  });

  it("opens a tab beside one that shows a chat of this workspace", () => {
    const [first] = tabs();
    useAgentData.setState({
      chats: [chat("c1", "/code/app-cart"), chat("c3", "/code/app-cart")],
    });
    store().updateTab(first?.id ?? "", { ref: "c3" });

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(tabs().map((tab) => tab.ref)).toEqual(["c3", "c1"]);
    expect(focusedTab(store())).toMatchObject({ ref: "c1", ws: "/code/app-cart" });
  });

  it("binds the tab of a terminal agent to that session, with its harness", () => {
    showAgentTab("/code/app-cart", { kind: "terminal", id: "s1", provider: "codex" });

    const tab = focusedTab(store());
    expect(tabs()).toHaveLength(1);
    expect(tab).toMatchObject({ kind: "agent", ref: "s1" });
    expect(useAgentData.getState().picked[tab?.id ?? ""]).toBe("codex");
  });

  it("opens THAT terminal agent: another tab beside the one that shows its neighbour", () => {
    const session = (id: string) =>
      ({ id, provider: "codex", worktree: "/code/app-cart", status: "running" }) as Session;
    useAgentData.setState({ sessions: [session("s1"), session("s2")] });
    showAgentTab("/code/app-cart", { kind: "terminal", id: "s1", provider: "codex" });
    showAgentTab("/code/app-cart", { kind: "terminal", id: "s2", provider: "codex" });
    expect(tabs().map((tab) => tab.ref)).toEqual(["s1", "s2"]);

    // Asked for the first again: its own tab, not a third.
    showAgentTab("/code/app-cart", { kind: "terminal", id: "s1", provider: "codex" });
    expect(tabs()).toHaveLength(2);
    expect(focusedTab(store())).toMatchObject({ ref: "s1" });
  });

  it("prefers the tab that shows the chat in the workspace asked for", () => {
    const [first] = tabs();
    // Pinned to main with the chat, and listed first.
    store().openTab("agent", { ws: "/code/app", fresh: true, ref: "c1" });
    store().moveTab(tabs()[1]?.id ?? "", store().panes[0]?.id ?? "", 0);
    store().updateTab(first?.id ?? "", { ref: "c1" });

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(store().workspaceId).toBe("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ id: first?.id, ref: "c1" });
  });

  it("goes to the workspace of the tab that has an agent the lists do not have yet, not to a second tab", () => {
    useAgentData.setState({ chats: [] });
    store().openTab("agent", { ws: "/code/app", fresh: true, ref: "c9" });

    showAgentTab("/code/app-cart", { kind: "chat", id: "c9" });

    expect(tabs().filter((tab) => tab.ref === "c9")).toHaveLength(1);
    // The tab is in fix/cart's stage: that is where it is on screen.
    expect(store().workspaceId).toBe("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ ref: "c9", ws: "/code/app" });
  });

  it("binds nothing in a workspace that is not the agent's home", () => {
    // The agent lives in main and made fix/cart: asked to be shown there.
    useAgentData.setState({ chats: [chat("c1", "/code/app", ["/code/app-cart"])] });

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(store().workspaceId).toBe("/code/app-cart");
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]?.ref).toBeUndefined();
  });

  it("gives back a tab that asked for a new chat, and lets it keep the chat afterwards", () => {
    const [first] = tabs();
    useAgentData.getState().setFresh(first?.id ?? "", "/code/app-cart", true);

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(focusedTab(store())).toMatchObject({ id: first?.id, ref: "c1" });
    expect(useAgentData.getState().fresh).toEqual({});
  });
});

describe("a new agent tab", () => {
  it("is another tab for the selected workspace, in front in the focused pane", () => {
    const [first] = tabs();
    store().updateTab(first?.id ?? "", { ref: "c1" });

    newAgentTab();

    expect(tabs()).toHaveLength(2);
    const opened = focusedTab(store());
    expect(opened).toMatchObject({ kind: "agent", ws: "/code/app-cart" });
    expect(opened?.id).not.toBe(first?.id);
    expect(opened?.ref).toBeUndefined();

    // Again, with two agent tabs of the workspace open: a third.
    newAgentTab();
    expect(tabs().map((tab) => tab.kind)).toEqual(["agent", "agent", "agent"]);
  });

  it("starts empty: it takes neither the open chat nor an older one of the workspace", () => {
    const chats = [chat("c1", "/code/app-cart"), chat("old", "/code/app-cart")];
    useAgentData.setState({ chats });
    const [first] = tabs();
    store().updateTab(first?.id ?? "", { ref: "c1" });

    newAgentTab();

    const opened = focusedTab(store());
    if (!opened) throw new Error("no tab was opened");
    expect(chatForTab(opened, "/code/app-cart", chats, new Set(["c1"]), false)).toBeUndefined();
  });

  it("opens in the pane it is given", () => {
    store().openTab("term");
    const [first] = tabs();
    const term = tabs()[1];
    store().splitPane(store().panes[0]?.id ?? "", "right", term?.id ?? "");
    const left = store().panes.find((pane) => pane.tabs.some((tab) => tab.id === first?.id));
    expect(store().focusedPane).not.toBe(left?.id);

    newAgentTab(left?.id);

    const now = store().panes.find((pane) => pane.id === left?.id);
    expect(now?.tabs.map((tab) => tab.kind)).toEqual(["agent", "agent"]);
    expect(store().focusedPane).toBe(left?.id);
  });
});

describe("the tabs that show an agent", () => {
  it("are the ones bound to it, and in front when one is its pane's visible tab", () => {
    expect(agentTabs("c1")).toEqual([]);
    expect(agentInFront("c1")).toBe(false);
    const [first] = tabs();
    store().updateTab(first?.id ?? "", { ref: "c1" });
    expect(agentTabs("c1").map(({ tab }) => tab.id)).toEqual([first?.id]);
    expect(agentInFront("c1")).toBe(true);
    // An agent without an id is nobody's.
    expect(agentTabs("")).toEqual([]);

    store().openTab("term");
    expect(agentInFront("c1")).toBe(false);
    // In front in another pane than the focused one is still on screen.
    store().splitPane(store().panes[0]?.id ?? "", "right", tabs()[1]?.id ?? "");
    expect(store().panes).toHaveLength(2);
    expect(agentInFront("c1")).toBe(true);
  });

  it("in another workspace's stage are looked for there", () => {
    const [first] = tabs();
    store().updateTab(first?.id ?? "", { ref: "c1" });
    store().selectWorkspace("/code/app");
    expect(agentTabs("c1")).toEqual([]);
    expect(agentTabs("c1", "/code/app-cart").map(({ tab }) => tab.id)).toEqual([first?.id]);
  });
});

describe("an agent's tabs going with it to another workspace", () => {
  it("move to the new stage with their id, ref and typed text; the old stage gets an empty agent tab", () => {
    store().selectWorkspace("/code/app");
    const [first] = tabs();
    const id = first?.id ?? "";
    store().updateTab(id, { ref: "c1" });
    editDraft(draftKey(id, "/code/app"), (draft) => ({
      ...draft,
      text: "and the totals",
      queue: [{ id: 1, text: "then the tax" }],
    }));

    expect(takeAgentTabsAlong("c1", "/code/app", "/code/app-cart")).toEqual([id]);

    // Main is left with one empty agent tab, pinned to it: not the chat that left.
    const left = tabs();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ kind: "agent", ws: "/code/app" });
    expect(left[0]?.ref).toBeUndefined();
    expect(left[0]?.id).not.toBe(id);
    // fix/cart had nothing open: its stage is this tab alone, in front.
    const cart = store().parked["/code/app-cart"];
    expect(cart?.panes.flatMap((pane) => pane.tabs).map((tab) => tab.id)).toEqual([id]);
    expect(cart?.panes[0]?.active).toBe(id);
    expect(cart?.panes[0]?.tabs[0]?.ref).toBe("c1");
    expect(draftOf(draftKey(id, "/code/app-cart")).text).toBe("and the totals");
    expect(draftOf(draftKey(id, "/code/app-cart")).queue.map((entry) => entry.text)).toEqual([
      "then the tax",
    ]);
    expect(draftOf(draftKey(id, "/code/app")).text).toBe("");
    // The selection did not change.
    expect(store().workspaceId).toBe("/code/app");
  });

  it("join a stage that has tabs, and a tab pinned to the old workspace is pinned to the new one", () => {
    // fix/cart is selected with a terminal open beside its agent tab.
    store().openTab("term");
    store().selectWorkspace("/code/app");
    const [first] = tabs();
    store().updateTab(first?.id ?? "", { ref: "c1" });
    newAgentTab();
    const pinned = tabs()[1]?.id ?? "";
    store().updateTab(pinned, { ref: "c1" });

    const moved = takeAgentTabsAlong("c1", "/code/app", "/code/app-cart");
    expect(moved).toEqual([first?.id, pinned]);
    const cart = store().parked["/code/app-cart"]?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(cart.map((tab) => tab.kind)).toEqual(["agent", "term", "agent", "agent"]);
    expect(cart.find((tab) => tab.id === pinned)?.ws).toBe("/code/app-cart");
    // Only tabs of this agent move.
    expect(takeAgentTabsAlong("c2", "/code/app", "/code/app-cart")).toEqual([]);
  });

  it("replace the untouched agent tab of a stage that has nothing else", () => {
    // fix/cart was shown once: its stage is one empty agent tab.
    store().updateTab(tabs()[0]?.id ?? "", { ref: undefined });
    store().selectWorkspace("/code/app");
    store().updateTab(tabs()[0]?.id ?? "", { ref: "c1" });
    const id = tabs()[0]?.id ?? "";
    takeAgentTabsAlong("c1", "/code/app", "/code/app-cart");
    const cart = store().parked["/code/app-cart"]?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(cart.map((tab) => tab.id)).toEqual([id]);
  });

  it("keep a terminal agent's tab bound to its session", () => {
    store().selectWorkspace("/code/app");
    const id = tabs()[0]?.id ?? "";
    store().updateTab(id, { ref: "s1" });
    takeAgentTabsAlong("s1", "/code/app", "/code/app-cart");
    store().selectWorkspace("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ id, kind: "agent", ref: "s1" });
  });
});

describe("an agent's tab when each workspace has its own stage", () => {
  it("shows the tab in the workspace asked for, not in the one on screen", () => {
    // Main is on screen; the chat is to be shown in fix/cart.
    store().selectWorkspace("/code/app");
    const here = tabs().map((tab) => tab.id);

    showAgentTab("/code/app-cart", { kind: "chat", id: "c1" });

    expect(store().workspaceId).toBe("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
    // Main's own tabs were left as they were, in its parked stage.
    const parked = store().parked["/code/app"]?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(parked.map((tab) => tab.id)).toEqual(here);
    expect(parked.some((tab) => tab.ref === "c1")).toBe(false);
  });

  it("resolves a hidden tab's workspace as its own, not the selected one", () => {
    const [cart] = tabs();
    if (!cart) throw new Error("no agent tab");
    store().selectWorkspace("/code/app");
    expect(tabWorkspace(store(), cart)?.id).toBe("/code/app-cart");
  });
});
