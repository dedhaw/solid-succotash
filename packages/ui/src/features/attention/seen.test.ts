import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { RepoWorktrees } from "../worktrees/api";
import { resetAttention, useAttention } from "./store";
import { chatSession } from "./testing";

const markChatSeen = vi.hoisted(() => vi.fn());
vi.mock("../agents/chat", async (original) => ({
  ...(await original<typeof import("../agents/chat")>()),
  markChatSeen,
}));

const { PRESENT_MS, startSeen } = await import("./seen");

const APP: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [
    {
      repo: "r1",
      path: "/code/app",
      branch: "main",
      head: "abc1234def",
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
      main: true,
      dirty: false,
    },
  ],
  error: null,
};

let focused = true;
let now = 1_000_000;
let stop = () => {};

const workspace = () => useWorkspace.getState();
const finish = (id = "c1") =>
  useAttention.setState({
    chats: [chatSession({ id, worktree: "/code/app", status: "done", unseen: true })],
  });
const move = () => window.dispatchEvent(new Event("pointermove"));

beforeEach(() => {
  markChatSeen.mockReset().mockResolvedValue(undefined);
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  useShell.setState({ settings: null, activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAttention();
  workspace().syncDaemon([APP], []);
  workspace().openRepo("r1");
  workspace().updateTab(focusedTab(workspace())?.id ?? "", { ref: "c1" });
  stop = startSeen();
});
afterEach(() => stop());

describe("a chat that finished", () => {
  it("is seen when it finishes in front of someone, and is told once", () => {
    move();
    finish();
    move();
    expect(markChatSeen.mock.calls).toEqual([["c1"]]);
  });

  it("is not seen while nobody is there, until someone moves", () => {
    move();
    now += PRESENT_MS + 1;
    finish();
    expect(markChatSeen).not.toHaveBeenCalled();
    move();
    expect(markChatSeen).toHaveBeenCalledTimes(1);
  });

  it("is not seen behind another tab, Settings or another app", () => {
    move();
    workspace().openTab("agent", { fresh: true, ref: "c2" });
    finish();
    move();
    expect(markChatSeen).not.toHaveBeenCalled();

    useShell.getState().openSettings();
    const first = workspace().panes[0];
    workspace().activateTab(first?.id ?? "", first?.tabs[0]?.id ?? "");
    move();
    expect(markChatSeen).not.toHaveBeenCalled();

    focused = false;
    useShell.getState().closeSettings();
    expect(markChatSeen).not.toHaveBeenCalled();
    focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(markChatSeen.mock.calls).toEqual([["c1"]]);
  });

  it("is left for a while when the daemon could not be told", () => {
    markChatSeen.mockRejectedValue(new Error("offline"));
    move();
    finish();
    move();
    expect(markChatSeen).toHaveBeenCalledTimes(1);
    now += 10_000;
    move();
    expect(markChatSeen).toHaveBeenCalledTimes(2);
  });
});
