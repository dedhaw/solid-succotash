import { beforeEach, describe, expect, it } from "vitest";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { ChatSession } from "../agents/chat";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { goToNextAgent, resetNextAgent } from "./next";
import { resetAttention, useAttention } from "./store";
import { chatSession, pendingRequest, terminalAgent, waitingChat } from "./testing";

const worktree = (repo: string, path: string, branch: string, main = false): Worktree => ({
  repo,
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

const repo = (id: string, name: string, ...branches: string[]): RepoWorktrees => ({
  repo: { id, path: `/code/${name}`, name },
  worktrees: [
    worktree(id, `/code/${name}`, "main", true),
    ...branches.map((branch) => worktree(id, `/code/${name}-${branch}`, branch)),
  ],
  error: null,
});

const workspace = () => useWorkspace.getState();
const say = (chats: ChatSession[]) => {
  useAttention.setState({ chats, loaded: true });
  workspace().syncChats(chats);
};
/** Presses the shortcut and says which chat is in front. */
const press = () => {
  goToNextAgent();
  return focusedTab(workspace())?.ref;
};
const toasts = () => useOverlays.getState().toasts.map((each) => each.text);

const waits = (id: string, worktree: string, at_ms: number) =>
  waitingChat({ id, worktree, pending: [pendingRequest({ request_id: `r-${id}`, at_ms })] });
const finished = (id: string, worktree: string, updated_at_ms: number) =>
  chatSession({ id, worktree, status: "done", unseen: true, updated_at_ms });

beforeEach(() => {
  useShell.setState({ settings: null, activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAttention();
  resetNextAgent();
  useOverlays.setState({ toasts: [], confirm: null });
  workspace().syncDaemon([repo("r1", "app", "login", "docs"), repo("r2", "site")], []);
  workspace().openRepo("r2");
  workspace().openRepo("r1");
});

describe("going to the next agent that needs the person", () => {
  it("goes round the open repositories: who waits first, then what finished", () => {
    let chats = [
      finished("f1", "/code/app-docs", 5),
      finished("f2", "/code/app-docs", 9),
      waits("w2", "/code/site", 200),
      waits("w1", "/code/app-login", 100),
      chatSession({ id: "busy", worktree: "/code/app", status: "working" }),
      chatSession({ id: "old", worktree: "/code/app", status: "done" }),
    ];
    say(chats);
    expect(press()).toBe("w1");
    expect(press()).toBe("w2");
    expect(workspace().repo?.id).toBe("r2");
    expect(press()).toBe("f1");
    // Looked at, so no longer in the list; the round goes on all the same.
    chats = chats.filter((chat) => chat.id !== "f1");
    say(chats);
    expect(press()).toBe("f2");
    say(chats.filter((chat) => chat.id !== "f2"));
    expect(press()).toBe("w1");
    expect(press()).toBe("w2");
  });

  it("goes to a new request before the rest of the round", () => {
    say([waits("w1", "/code/app-login", 1), finished("f1", "/code/app-docs", 2)]);
    expect(press()).toBe("w1");
    say([
      waits("w1", "/code/app-login", 1),
      waits("w3", "/code/app", 3),
      finished("f1", "/code/app-docs", 2),
    ]);
    expect(press()).toBe("w3");
    expect(press()).toBe("f1");
  });

  it("skips the one on screen, unless Settings covers it", () => {
    say([waits("w1", "/code/app-login", 1)]);
    expect(press()).toBe("w1");
    press();
    expect(toasts()).toEqual(["No other agent needs you."]);
    useShell.getState().openSettings();
    expect(press()).toBe("w1");
    expect(useShell.getState().settings).toBeNull();
  });

  it("leaves repositories that are not open alone, and says when there is nobody", () => {
    workspace().syncDaemon([repo("r1", "app"), repo("r3", "closed")], []);
    say([waits("w1", "/code/closed", 1), waits("w2", "/code/gone", 2)]);
    press();
    expect(workspace().repo?.id).toBe("r1");
    expect(toasts()).toEqual(["No agent needs you."]);
  });

  it("goes to a terminal agent that says it waits, in its turn, and not to one that is done", () => {
    const agents = [
      terminalAgent(
        { state: "needs", at_ms: 2 },
        { id: "s1", worktree: "/code/app-docs", started_at_ms: 1 },
      ),
      terminalAgent({ state: "done", at_ms: 1 }, { id: "s2", worktree: "/code/app" }),
    ];
    say([waits("c1", "/code/app-login", 1), waits("c3", "/code/site", 3)]);
    useAttention.setState({ sessions: agents });
    workspace().syncDaemon(null, agents);
    expect([press(), press(), press(), press()]).toEqual(["c1", "s1", "c3", "c1"]);
  });
});
