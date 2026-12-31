import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { ChatSession } from "../agents/chat";
import type { AgentReport, Session } from "../agents/types";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { chatSession, pendingRequest, terminalAgent, waitingChat } from "./testing";

let report: (chats: ChatSession[]) => void = () => {};
const stopWatching = vi.fn();
const showNative = vi.fn().mockResolvedValue(true);
const announces = vi.fn(() => true);
const getSettings = vi.fn();
const fetchProviders = vi.fn();
const fetchSessions = vi.fn<() => Promise<Session[]>>();
let publish: (event: { topic: string; kind: string }) => void = () => {};

vi.mock("../agents/chat", async (original) => ({
  ...(await original<typeof import("../agents/chat")>()),
  watchChats: (onChange: (chats: ChatSession[]) => void) => {
    report = onChange;
    return stopWatching;
  },
}));
vi.mock("../agents/api", () => ({
  fetchProviders: () => fetchProviders(),
  fetchSessions: () => fetchSessions(),
}));
vi.mock("../../lib/events", async (original) => ({
  ...(await original<typeof import("../../lib/events")>()),
  subscribe: (handler: typeof publish) => {
    publish = handler;
    return () => {
      publish = () => {};
    };
  },
}));
vi.mock("../notifications/api", () => ({ getSettings: () => getSettings() }));
vi.mock("../notifications/native", () => ({
  announcesNatively: () => announces(),
  showNative: (...args: unknown[]) => showNative(...args),
}));

const { startAttentionSync, notificationFor } = await import("./sync");
const { attentionItems, resetAttention, useAttention } = await import("./store");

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
  worktrees: [worktree("/code/app", "main", true), worktree("/code/app-login", "fix/login")],
  error: null,
};

/** Lets the settings request and what follows it finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let focused = false;
let stop: () => void = () => {};

beforeEach(() => {
  vi.clearAllMocks();
  announces.mockReturnValue(true);
  getSettings.mockResolvedValue({ agents: true, terminals: "off", sound: true });
  fetchProviders.mockResolvedValue([]);
  fetchSessions.mockResolvedValue([]);
  focused = false;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAttention();
  useWorkspace.getState().syncDaemon([APP], []);
  useWorkspace.getState().openRepo("r1");
  stop();
  stop = startAttentionSync();
});

const statusOf = (path: string) =>
  useWorkspace.getState().workspaces.find((workspace) => workspace.id === path)?.status;

describe("attention sync", () => {
  it("gives each workspace the status of its chats", () => {
    report([chatSession({ status: "working" })]);
    expect(statusOf("/code/app-login")).toBe("working");
    expect(statusOf("/code/app")).toBe("idle");

    report([waitingChat()]);
    expect(statusOf("/code/app-login")).toBe("needs");
    expect(useAttention.getState().loaded).toBe(true);
    expect(attentionItems(useAttention.getState().chats)).toHaveLength(1);

    report([chatSession({ status: "done" })]);
    expect(statusOf("/code/app-login")).toBe("done");

    report([]);
    expect(statusOf("/code/app-login")).toBe("idle");
  });

  it("does not announce what was already waiting when the window opened", async () => {
    report([waitingChat()]);
    await settle();
    expect(showNative).not.toHaveBeenCalled();
  });

  it("announces a new request once, with the sound setting", async () => {
    getSettings.mockResolvedValue({ agents: true, terminals: "off", sound: false });
    report([chatSession()]);
    report([waitingChat()]);
    await settle();
    expect(showNative).toHaveBeenCalledTimes(1);
    expect(showNative).toHaveBeenCalledWith(
      {
        id: "attention-c1:r1",
        title: "Codex needs you",
        body: "Fix the login redirect\nWants approval to run npm install",
      },
      false,
    );

    // The same request again (another event of the session) says nothing new.
    report([waitingChat({ seq: 9 })]);
    await settle();
    expect(showNative).toHaveBeenCalledTimes(1);

    // A second request of the same chat is news.
    report([waitingChat({ pending: [pendingRequest(), pendingRequest({ request_id: "r2" })] })]);
    await settle();
    expect(showNative).toHaveBeenCalledTimes(2);
  });

  it("stays quiet while this window is in front showing that workspace", async () => {
    focused = true;
    useWorkspace.getState().selectWorkspace("/code/app-login");
    report([]);
    report([waitingChat()]);
    await settle();
    expect(showNative).not.toHaveBeenCalled();
  });

  it("announces when the window has the focus but is hidden", async () => {
    focused = true;
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    useWorkspace.getState().selectWorkspace("/code/app-login");
    report([]);
    report([waitingChat()]);
    await settle();
    expect(showNative).toHaveBeenCalledTimes(1);
  });

  it("announces when the window is in front but shows another workspace", async () => {
    focused = true;
    useWorkspace.getState().selectWorkspace("/code/app");
    report([]);
    report([waitingChat()]);
    await settle();
    expect(showNative).toHaveBeenCalledTimes(1);
  });

  it("leaves it to the one window that raises system notifications", async () => {
    announces.mockReturnValue(false);
    report([]);
    report([waitingChat()]);
    await settle();
    expect(showNative).not.toHaveBeenCalled();
    expect(getSettings).not.toHaveBeenCalled();
  });

  it("respects agent notifications being turned off", async () => {
    getSettings.mockResolvedValue({ agents: false, terminals: "off", sound: true });
    report([]);
    report([waitingChat()]);
    await settle();
    expect(showNative).not.toHaveBeenCalled();
  });

  it("still announces when the settings cannot be read", async () => {
    getSettings.mockRejectedValue(new Error("offline"));
    report([]);
    report([waitingChat()]);
    await settle();
    expect(showNative).toHaveBeenCalledWith(expect.anything(), true);
  });

  it("asks the daemon for names only for a provider it cannot name", async () => {
    report([chatSession({ provider: "claude" })]);
    expect(fetchProviders).not.toHaveBeenCalled();
    fetchProviders.mockResolvedValue([{ id: "mine", name: "My Agent" }]);
    report([chatSession({ provider: "mine" })]);
    await settle();
    expect(fetchProviders).toHaveBeenCalledTimes(1);
    expect(useAttention.getState().names).toEqual({ mine: "My Agent" });
  });

  it("stops watching", () => {
    stop();
    stop = () => {};
    expect(stopWatching).toHaveBeenCalled();
  });
});

describe("an agent in a terminal", () => {
  /** The daemon lists the agent saying this, and tells the window. */
  const says = async (report: Partial<AgentReport> | undefined, more: Partial<Session> = {}) => {
    fetchSessions.mockResolvedValue([terminalAgent(report, more)]);
    publish({ topic: "agents", kind: "status" });
    await settle();
  };
  const waiting = () =>
    attentionItems(useAttention.getState().chats, useAttention.getState().sessions);

  it("is announced and listed when it says it needs the person, until it says otherwise", async () => {
    await settle();
    await says({ state: "working" });
    expect(waiting()).toEqual([]);

    await says({ state: "needs", message: "approve Bash: npm install", at_ms: 7 });
    expect(waiting()).toMatchObject([
      { sessionId: "s1", terminal: true, requestId: null, target: "approve Bash: npm install" },
    ]);
    expect(showNative).toHaveBeenCalledTimes(1);
    expect(showNative).toHaveBeenCalledWith(
      {
        id: "attention-s1:needs:7",
        title: "Codex needs you",
        body: "Fix the login redirect\nApprove Bash: npm install",
      },
      true,
    );

    await says({ state: "needs", message: "approve Bash: npm install", at_ms: 7 });
    expect(showNative).toHaveBeenCalledTimes(1);
    await says({ state: "done" });
    expect(waiting()).toEqual([]);
    await says({ state: "needs", question: true, message: "Red or blue?", at_ms: 9 });
    expect(showNative).toHaveBeenCalledTimes(2);
    expect(showNative.mock.lastCall?.[0].body).toBe("Fix the login redirect\nAsks Red or blue?");
  });

  it("is never taken to need the person when it says nothing, or has ended", async () => {
    await settle();
    await says(undefined);
    await says({ state: "needs" }, { status: "failed", exit_code: 1 });
    expect(waiting()).toEqual([]);
    expect(showNative).not.toHaveBeenCalled();
  });

  it("is not announced when it was already waiting as the window opened", async () => {
    stop();
    fetchSessions.mockResolvedValue([terminalAgent({ state: "needs" })]);
    stop = startAttentionSync();
    await settle();
    expect(waiting()).toHaveLength(1);
    expect(showNative).not.toHaveBeenCalled();
  });
});

describe("notificationFor", () => {
  it("says who waits and for what", () => {
    const [item] = attentionItems([chatSession({ status: "needs", title: "" })]);
    expect(item && notificationFor(item, {})).toEqual({
      id: "attention-c1:needs",
      title: "Codex needs you",
      body: "Needs you",
    });
  });
});
