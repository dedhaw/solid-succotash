/**
 * Audit: agent sessions missing from, or attached to several, workspaces.
 * Each test states what a person would expect to see. A failing test is a
 * finding; the "as built" tests pass and pin down what happens today.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { chatSession } from "../../features/attention/testing";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { useShell } from "../store";
import { draftBecame, resetWorkspace, tabWorkspace, useWorkspace, worksIn } from "./store";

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
  worktrees: [worktree("/code/app", "main", true), worktree("/code/app-login", "feat/login")],
  error: null,
};
const WITH_CART: RepoWorktrees = {
  ...APP,
  worktrees: [...APP.worktrees, worktree("/code/app-cart", "fix/cart")],
};
const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [{ ...worktree("/code/site", "main", true), repo: "r2" }],
  error: null,
};

const store = () => useWorkspace.getState();
const row = (id: string) => store().workspaces.find((workspace) => workspace.id === id);
const statuses = () =>
  Object.fromEntries(store().workspaces.map((workspace) => [workspace.id, workspace.status]));

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  store().syncDaemon([APP, SITE], []);
  store().openRepo("r1");
});

describe("audit: a draft's chat is attached to more than its own workspace", () => {
  it("F1 while it is a draft, its agent does not make the main workspace look busy", () => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
    store().syncChats([chatSession({ id: "c1", worktree: "/code/app", status: "working" })]);
    expect(row("draft:1")?.status).toBe("working");
    // Fails: the chat runs on the main worktree's path, so main says "working" too.
    expect(row("/code/app")?.status).toBe("idle");
  });

  it("F2 once it has its worktree, its agent is that workspace's and not main's", () => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
    store().syncDaemon([WITH_CART, SITE], null);
    expect(store().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    store().syncChats([
      chatSession({
        id: "c1",
        worktree: "/code/app",
        status: "working",
        spawned: ["/code/app-cart"],
      }),
    ]);
    expect(row("/code/app-cart")?.status).toBe("working");
    // Fails: `worktree` stays the main one for the chat's whole life.
    expect(row("/code/app")?.status).toBe("idle");
  });

  it("F3 a draft whose agent already made the worktree becomes it when the lists say so", () => {
    // `worktree_spawned` was missed (the event stream was down, or the window
    // gave up waiting for the list): only the lists carry the news.
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
    store().syncChats([
      chatSession({
        id: "c1",
        worktree: "/code/app",
        status: "working",
        spawned: ["/code/app-cart"],
      }),
    ]);
    store().syncDaemon([WITH_CART, SITE], null);
    // As built: one chat, three rows.
    expect(statuses()).toEqual({
      "/code/app": "working",
      "/code/app-login": "idle",
      "/code/app-cart": "working",
      "draft:1": "working",
    });
    // Fails: nothing but the event resolves a draft.
    expect(store().workspaces.some((workspace) => workspace.draft)).toBe(false);
    expect(draftBecame("draft:1")).toBe("/code/app-cart");
  });

  it("F4 a draft resolved while another repository is on screen keeps its pinned tab", () => {
    store().newDraft();
    store().openTab("agent", { ws: "draft:1", fresh: true, ref: "c1" });
    store().noteDraftChat("draft:1", "c1");
    store().openRepo("r2");
    store().syncDaemon([WITH_CART, SITE], null);
    expect(store().resolveDraft("draft:1", "/code/app-cart")).toBe(true);
    store().openRepo("r1");
    const tab = store()
      .panes.flatMap((pane) => pane.tabs)
      .find((candidate) => candidate.ref === "c1");
    expect(tab).toBeDefined();
    // Fails: the saved panes still say `draft:1`, which `restore` unpins.
    expect(tab?.ws).toBe("/code/app-cart");
    expect(tabWorkspace(store(), tab ?? {})?.id).toBe("/code/app-cart");
  });
});

describe("audit: as built (these pass)", () => {
  it("after a reload the draft is gone and its chat is the main workspace's alone", () => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
    const chats = [chatSession({ id: "c1", worktree: "/code/app", status: "working" })];
    store().syncChats(chats);
    // A reload: nothing of the window's own is left, the daemon says the same.
    resetWorkspace();
    store().syncDaemon([APP, SITE], []);
    store().openRepo("r1");
    store().syncChats(chats);
    expect(statuses()).toEqual({ "/code/app": "working", "/code/app-login": "idle" });
  });

  it("an agent of another repository is not counted here", () => {
    store().syncChats([chatSession({ id: "c9", worktree: "/code/site", status: "working" })]);
    expect(statuses()).toEqual({ "/code/app": "idle", "/code/app-login": "idle" });
    store().openRepo("r2");
    expect(statuses()).toEqual({ "/code/site": "working" });
  });

  it("chats that arrive before the worktree list are counted once it does", () => {
    resetWorkspace();
    useShell.setState({ activeWorktree: "/code/app-login" });
    store().syncChats([chatSession({ id: "c1", worktree: "/code/app-login", status: "working" })]);
    store().syncDaemon([APP, SITE], []);
    expect(row("/code/app-login")?.status).toBe("working");
  });
});

describe("audit: paths are compared as text", () => {
  it("F5 an agent whose path differs only by case or a symlink is still that worktree's", () => {
    // macOS: a case-insensitive volume, and /tmp is /private/tmp.
    expect(worksIn({ worktree: "/Code/App-Login" }, "/code/app-login")).toBe(true);
  });
});
