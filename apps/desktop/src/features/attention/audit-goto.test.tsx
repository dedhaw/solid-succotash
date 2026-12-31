/**
 * audit: a row of the bell's list names an agent and, pressed, shows it. Each
 * test states what a person expects and fails where the list does otherwise.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, tabWorkspace, useWorkspace } from "../../app/workspace/store";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { AttentionList } from "./AttentionList";
import { attentionItems } from "./store";
import { isLookingAt } from "./sync";
import { waitingChat } from "./testing";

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
  workspace().syncDaemon([APP], []);
  workspace().openRepo("r1");
});

function list(chats: ReturnType<typeof waitingChat>[]) {
  workspace().syncChats(chats);
  render(
    <AttentionList items={attentionItems(chats)} open onGo={() => {}} onAnswered={() => {}} />,
  );
}

describe("audit: pressing a request in the bell's list", () => {
  it("brings the tab of the chat that asked to the front, not another agent tab of the workspace", async () => {
    // Two chats in one workspace, each in its own tab; the first tab is in front.
    const first = agentTabs()[0];
    act(() => {
      workspace().updateTab(first?.id ?? "", { ref: "c1" });
      workspace().openTab("agent", { ws: "/code/app", fresh: true, ref: "c2" });
      workspace().activateTab(workspace().panes[0]?.id ?? "", first?.id ?? "");
    });
    list([
      waitingChat({ id: "c1", worktree: "/code/app", title: "First", pending: [] }),
      waitingChat({ id: "c2", worktree: "/code/app", title: "Second" }),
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
    list([waitingChat({ id: "c1", worktree: "/code/app", title: "Draft work" })]);

    await userEvent.click(screen.getByText("Draft work"));
    expect(workspace().workspaceId).toBe("draft:1");
  });

  it("shows the chat in the tab that comes to the front", async () => {
    // The chat's own tab is pinned to the worktree its agent created; main has a tab too.
    act(() => {
      workspace().openTab("agent", { ws: "/code/app-login", fresh: true, ref: "c1" });
      workspace().activateTab(workspace().panes[0]?.id ?? "", agentTabs()[0]?.id ?? "");
    });
    list([
      waitingChat({
        id: "c1",
        worktree: "/code/app",
        spawned: ["/code/app-login"],
        title: "Login fix",
      }),
    ]);

    await userEvent.click(screen.getByText("Login fix"));
    expect(focusedTab(workspace())?.ref).toBe("c1");
  });

  it("names the worktree the agent created for the work, where one was made for it", () => {
    list([
      waitingChat({
        id: "c1",
        worktree: "/code/app",
        spawned: ["/code/app-login"],
        title: "Login fix",
      }),
    ]);
    // The sidebar shows "needs you" on fix/login (and on main): the bell says main only.
    expect(screen.getByText(/fix\/login/)).toBeInTheDocument();
  });
});

describe("audit: a request of a chat whose worktree was removed", () => {
  it("does not open a made-up repository for a folder that is gone", async () => {
    // The workspace was closed (its folder deleted) while its chat was still listed.
    list([waitingChat({ id: "c1", worktree: "/code/app-gone", title: "Orphan" })]);

    await userEvent.click(screen.getByText("Orphan"));
    expect(workspace().repo).toMatchObject({ id: "r1" });
    expect(workspace().repo?.provisional ?? false).toBe(false);
  });
});

describe("audit: is the person looking at the agent that asks", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  it("is, in the workspace of a worktree that agent created", () => {
    const chat = waitingChat({ id: "c1", worktree: "/code/app", spawned: ["/code/app-login"] });
    workspace().syncChats([chat]);
    workspace().selectWorkspace("/code/app-login");
    // The agent's tab is on screen here (`worksIn`), yet the notification rule goes by `worktree`.
    const shown = tabWorkspace(workspace(), {});
    expect(shown?.status).toBe("needs");
    expect(isLookingAt(chat.worktree) || (chat.spawned ?? []).some(isLookingAt)).toBe(true);
    expect(isLookingAt(attentionItems([chat])[0]?.worktree ?? "")).toBe(true);
  });

  it("is not, in a draft that does not show the main worktree's agent", () => {
    const chat = waitingChat({ id: "c1", worktree: "/code/app" });
    workspace().syncChats([chat]);
    workspace().newDraft();
    // The draft's agent tab is an empty chat: nothing of c1 is on screen.
    expect(isLookingAt(chat.worktree)).toBe(false);
  });
});
