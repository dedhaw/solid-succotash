/**
 * A row of the bell's list names the workspace of the chat that asked and,
 * pressed, shows that chat there. And whether a person is already looking at it.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { useAgentData } from "../agents/agentData";
import type { ChatSession } from "../agents/chat";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { AttentionList } from "./AttentionList";
import { attentionItems } from "./store";
import { isLookingAt } from "./sync";
import { terminalAgent, waitingChat } from "./testing";

/** A waiting chat; `home` is the worktree it belongs in, when that is not where it started. */
const waiting = (more: Partial<ChatSession> & { home?: string }): ChatSession => waitingChat(more);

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

const workspace = () => useWorkspace.getState();
const agentTabs = () =>
  workspace()
    .panes.flatMap((pane) => pane.tabs)
    .filter((tab) => tab.kind === "agent");

beforeEach(() => {
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  useOverlays.setState({ toasts: [], confirm: null });
  workspace().syncDaemon([APP], []);
  workspace().openRepo("r1");
});

function list(chats: ChatSession[]) {
  workspace().syncChats(chats);
  render(
    <AttentionList items={attentionItems(chats)} open onGo={() => {}} onAnswered={() => {}} />,
  );
}

describe("pressing a request in the bell's list", () => {
  it("shows a terminal agent that waits in its own tab, with nothing to allow from here", async () => {
    const agent = terminalAgent({ state: "needs", message: "approve Bash: npm install" });
    workspace().syncDaemon(null, [agent]);
    useAgentData.setState({ sessions: [agent] });
    render(
      <AttentionList
        items={attentionItems([], [agent])}
        open
        onGo={() => {}}
        onAnswered={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: /needs you: approve Bash: npm install/ }),
    );
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(focusedTab(workspace())).toMatchObject({ kind: "agent", ref: "s1" });
  });

  it("brings the tab of the chat that asked to the front, not another agent tab of the workspace", async () => {
    // Two chats in one workspace, each in its own tab; the first tab is in front.
    const first = agentTabs()[0];
    act(() => {
      workspace().updateTab(first?.id ?? "", { ref: "c1" });
      workspace().openTab("agent", { ws: "/code/app", fresh: true, ref: "c2" });
      workspace().activateTab(workspace().panes[0]?.id ?? "", first?.id ?? "");
    });
    list([
      waiting({ id: "c1", worktree: "/code/app", title: "First", pending: [] }),
      waiting({ id: "c2", worktree: "/code/app", title: "Second" }),
    ]);

    await userEvent.click(screen.getByText("Second"));
    expect(focusedTab(workspace())?.ref).toBe("c2");
  });

  it("shows the draft workspace a chat was started in, not the main worktree's", async () => {
    act(() => {
      workspace().newDraft();
      workspace().noteDraftChat("draft:1", "c1");
      workspace().selectWorkspace("/code/app-login");
    });
    // A draft's chat runs in the main worktree until it has one of its own.
    list([waiting({ id: "c1", worktree: "/code/app", title: "Draft work" })]);

    await userEvent.click(screen.getByText("Draft work"));
    expect(workspace().workspaceId).toBe("draft:1");
  });

  it("goes to the tab that already shows the chat, in that tab's workspace", async () => {
    // The chat's own tab is pinned to the worktree its agent created; main has a tab too.
    act(() => {
      workspace().openTab("agent", { ws: "/code/app-login", fresh: true, ref: "c1" });
      workspace().activateTab(workspace().panes[0]?.id ?? "", agentTabs()[0]?.id ?? "");
    });
    list([
      waiting({
        id: "c1",
        worktree: "/code/app",
        home: "/code/app-login",
        spawned: ["/code/app-login"],
        title: "Login fix",
      }),
    ]);

    await userEvent.click(screen.getByText("Login fix"));
    expect(focusedTab(workspace())?.ref).toBe("c1");
    // The tab is pinned to login but open in main's stage: it is on screen there.
    expect(workspace().workspaceId).toBe("/code/app");
    expect(agentTabs().filter((tab) => tab.ref === "c1")).toHaveLength(1);
  });

  it("shows a chat no tab has in its home workspace, in a tab bound to it", async () => {
    list([
      waiting({ id: "c1", worktree: "/code/app", home: "/code/app-login", title: "Login fix" }),
    ]);

    // The row names the workspace the chat belongs in, not where it started.
    expect(screen.getByText(/app · fix\/login/)).toBeInTheDocument();
    await userEvent.click(screen.getByText("Login fix"));
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(focusedTab(workspace())?.ref).toBe("c1");
  });
});

describe("a request of a chat whose worktree was removed", () => {
  it("does not open a made-up repository for a folder that is gone", async () => {
    // The workspace was closed (its folder deleted) while its chat was still listed.
    list([waiting({ id: "c1", worktree: "/code/app-gone", title: "Orphan" })]);

    await userEvent.click(screen.getByText("Orphan"));
    expect(workspace().repo).toMatchObject({ id: "r1" });
    expect(workspace().repo?.provisional ?? false).toBe(false);
    expect(workspace().workspaceId).toBe("/code/app");
    expect(useOverlays.getState().toasts.map((each) => each.text)).toEqual([
      "That workspace is gone.",
    ]);
  });
});

describe("is the person looking at the agent that asks", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  it("is, in the chat's home workspace, with or without a slash at the end", () => {
    const chat = waiting({
      id: "c1",
      worktree: "/code/app",
      home: "/code/app-login/",
      spawned: ["/code/app-login/"],
    });
    workspace().syncChats([chat]);
    workspace().selectWorkspace("/code/app-login");
    expect(isLookingAt(chat)).toBe(true);

    workspace().selectWorkspace("/code/app");
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    expect(isLookingAt(chat)).toBe(false);
  });

  it("is not, in a draft that does not show the main worktree's agent", () => {
    const chat = waiting({ id: "c1", worktree: "/code/app" });
    workspace().syncChats([chat]);
    expect(isLookingAt(chat)).toBe(true);
    workspace().newDraft();
    // The draft's agent tab is an empty chat: nothing of c1 is on screen.
    expect(isLookingAt(chat)).toBe(false);
  });

  it("is, in the draft the chat was started in, and not in the main workspace beside it", () => {
    const chat = waiting({ id: "c1", worktree: "/code/app" });
    workspace().syncChats([chat]);
    workspace().newDraft();
    workspace().noteDraftChat("draft:1", "c1");
    expect(isLookingAt(chat)).toBe(true);

    workspace().selectWorkspace("/code/app");
    expect(isLookingAt(chat)).toBe(false);
  });
});
