import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import type { ChatSession } from "../agents/chat";
import { chatSession, pendingRequest, waitingChat } from "../attention/testing";
import type { RepoWorktrees, Worktree } from "../worktrees/api";

let report: (chats: ChatSession[]) => void = () => {};
const answerPermission = vi.fn();
const markChatSeen = vi.fn();

vi.mock("../agents/chat", async (original) => ({
  ...(await original<typeof import("../agents/chat")>()),
  watchChats: (onChange: (chats: ChatSession[]) => void) => {
    report = onChange;
    return () => {};
  },
  answerPermission: (...args: unknown[]) => answerPermission(...args),
  markChatSeen: (...args: unknown[]) => markChatSeen(...args),
}));
vi.mock("../agents/api", async (original) => ({
  ...(await original<typeof import("../agents/api")>()),
  fetchSessions: () => Promise.resolve([]),
}));
vi.mock("../notifications/native", () => ({
  announcesNatively: () => false,
  showNative: vi.fn(),
}));

const { Bell } = await import("./Bell");
const { resetAttention } = await import("../attention/store");
const { LEAVE_MS } = await import("../attention/AttentionList");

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

const APP: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [
    worktree("r1", "/code/app", "main", true),
    worktree("r1", "/code/app-login", "fix/login"),
  ],
  error: null,
};

const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [worktree("r2", "/code/site", "main", true)],
  error: null,
};

const NOW = 1_000_000_000;

beforeEach(() => {
  vi.clearAllMocks();
  answerPermission.mockResolvedValue(undefined);
  markChatSeen.mockResolvedValue(undefined);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  useShell.setState({ settings: null, activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAttention();
  useWorkspace.getState().syncDaemon([APP, SITE], []);
  useWorkspace.getState().openRepo("r1");
});

const bell = () => screen.getByRole("button", { name: /Needs your attention/ });
const list = () => screen.getByRole("dialog", { name: "Needs your attention" });
const say = (chats: ChatSession[]) => act(() => report(chats));

const login = () => waitingChat({ pending: [pendingRequest({ at_ms: NOW - 3 * 60_000 })] });
const site = () =>
  waitingChat({
    id: "c2",
    provider: "claude",
    worktree: "/code/site",
    title: "Upgrade the deps",
    pending: [
      pendingRequest({ request_id: "r7", kind: "edit", target: "package.json", at_ms: NOW }),
    ],
  });

describe("Bell", () => {
  it("counts what waits for a person, in every repository", () => {
    render(<Bell />);
    expect(bell()).toHaveAccessibleName("Needs your attention");
    expect(bell()).toHaveAttribute("aria-expanded", "false");

    say([login(), site(), chatSession({ id: "c3", status: "working" })]);
    expect(bell()).toHaveAccessibleName("Needs your attention: 2");
    expect(bell().querySelector(".at-badge")).toHaveClass("at-on");
    expect(bell().querySelector(".at-badge")).toHaveTextContent("2");
  });

  it("shakes for a new request, but not for what was waiting at the start", () => {
    render(<Bell />);
    say([login()]);
    expect(bell().querySelector(".at-shake")).toBeNull();
    say([login(), site()]);
    expect(bell().querySelector(".at-shake")).not.toBeNull();
  });

  it("keeps the digit while the badge pops out", () => {
    render(<Bell />);
    say([login()]);
    say([]);
    const badge = bell().querySelector(".at-badge");
    expect(badge).not.toHaveClass("at-on");
    expect(badge).toHaveTextContent("1");
  });

  it("closes Settings when a person goes to an agent from it", () => {
    render(<Bell />);
    say([login()]);
    act(() => useShell.getState().openSettings());
    fireEvent.click(bell());
    fireEvent.click(within(list()).getByTitle("Go to workspace"));
    expect(useShell.getState().settings).toBeNull();
    expect(bell()).toHaveAttribute("aria-expanded", "false");
  });

  it("lists each request: the task, what is asked, where and when", () => {
    render(<Bell />);
    say([login(), site()]);
    fireEvent.click(bell());

    expect(bell()).toHaveAttribute("aria-expanded", "true");
    expect(list()).toHaveClass("at-open");
    expect(list()).toHaveFocus();
    expect(within(list()).getByText("2 tasks")).toBeInTheDocument();
    expect(
      within(list()).getByText(
        "Agents that are working, or done and looked at, don't show up here.",
      ),
    ).toBeInTheDocument();

    const rows = list().querySelectorAll(".at-item");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Fix the login redirect");
    expect(rows[0]).toHaveTextContent("Codex wants approval to run npm install");
    expect(rows[0]).toHaveTextContent("app · fix/login · 3m ago");
    expect(rows[1]).toHaveTextContent("Upgrade the deps");
    expect(rows[1]).toHaveTextContent("Claude Code wants approval to edit package.json");
    expect(rows[1]).toHaveTextContent("site · main · now");
  });

  it("says so when nothing waits", () => {
    render(<Bell />);
    fireEvent.click(bell());
    expect(within(list()).getByText("Nothing needs you")).toBeInTheDocument();
    expect(within(list()).queryByText(/tasks?$/)).toBeNull();
    expect(within(list()).queryByText(/don't show up here/)).toBeNull();
  });

  it("answers from the list, and the row collapses once the daemon says it is answered", async () => {
    render(<Bell />);
    say([login(), site()]);
    fireEvent.click(bell());

    const first = list().querySelectorAll<HTMLElement>(".at-item")[0] as HTMLElement;
    fireEvent.click(within(first).getByRole("button", { name: "Allow" }));
    expect(answerPermission).toHaveBeenCalledWith("c1", "r1", "allow");
    // Not twice while the answer is on its way.
    expect(within(first).getByRole("button", { name: "Allow" })).toBeDisabled();
    expect(within(first).getByRole("button", { name: "Deny" })).toBeDisabled();

    say([chatSession({ status: "working" }), site()]);
    expect(bell()).toHaveAccessibleName("Needs your attention: 1");
    expect(within(list()).getByText("1 task")).toBeInTheDocument();
    // Still there, collapsing, and out of reach.
    expect(first).toBeInTheDocument();
    expect(first).toHaveAttribute("data-leaving", "true");
    expect(first).toHaveAttribute("inert");
    await waitFor(() => expect(first).not.toBeInTheDocument(), { timeout: LEAVE_MS + 500 });
    expect(list().querySelectorAll(".at-item")).toHaveLength(1);

    fireEvent.click(within(list()).getByRole("button", { name: "Deny" }));
    expect(answerPermission).toHaveBeenLastCalledWith("c2", "r7", "deny");
  });

  it("lets a failed answer be tried again", async () => {
    answerPermission.mockRejectedValueOnce(new DaemonError(500, "internal", "The agent is gone."));
    render(<Bell />);
    say([login()]);
    fireEvent.click(bell());
    fireEvent.click(within(list()).getByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(within(list()).getByRole("button", { name: "Allow" })).toBeEnabled(),
    );
  });

  it("goes to the workspace and its agent tab when a row is clicked", () => {
    render(<Bell />);
    say([login()]);
    useWorkspace.getState().openTab("term");
    fireEvent.click(bell());
    fireEvent.click(within(list()).getByRole("button", { name: /Fix the login redirect/ }));

    const state = useWorkspace.getState();
    expect(state.workspaceId).toBe("/code/app-login");
    const pane = state.panes.find((candidate) => candidate.id === state.focusedPane);
    expect(pane?.tabs.find((tab) => tab.id === pane.active)?.kind).toBe("agent");
    expect(bell()).toHaveAttribute("aria-expanded", "false");
  });

  it("opens the other repository for a request from there", () => {
    render(<Bell />);
    say([site()]);
    fireEvent.click(bell());
    fireEvent.click(within(list()).getByRole("button", { name: /Upgrade the deps/ }));
    expect(useWorkspace.getState().repo?.id).toBe("r2");
    expect(useWorkspace.getState().workspaceId).toBe("/code/site");
  });

  it("closes on Escape and on a press outside, and gives the focus back", () => {
    render(
      <>
        <Bell />
        <CommandLayer />
      </>,
    );
    bell().focus();
    fireEvent.click(bell());
    expect(list()).toHaveFocus();
    // Dropping a word half typed in Japanese is not closing the menu.
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(bell()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bell()).toHaveFocus();

    fireEvent.click(bell());
    fireEvent.pointerDown(document.body);
    expect(bell()).toHaveAttribute("aria-expanded", "false");
  });

  it("does not let a press in the list drag the window", () => {
    render(<Bell />);
    fireEvent.click(bell());
    // Tauri starts a drag from a mousedown that reaches the document.
    const reached = vi.fn();
    document.addEventListener("mousedown", reached);
    fireEvent.mouseDown(within(list()).getByText("Nothing needs you"));
    fireEvent.mouseDown(bell());
    document.removeEventListener("mousedown", reached);
    expect(reached).toHaveBeenCalledTimes(1);
  });

  it("lists what finished and nobody looked at apart, and can clear it", () => {
    render(<Bell />);
    const finished = chatSession({ id: "c9", status: "done", unseen: true, title: "Tidy up" });
    say([login(), finished, chatSession({ id: "c8", status: "done", title: "Old news" })]);
    expect(bell()).toHaveAccessibleName("Needs your attention: 1, 1 finished");
    expect(bell().querySelector(".at-news")).toBeNull();
    fireEvent.click(bell());
    expect(within(list()).getByText("1 task")).toBeInTheDocument();
    expect(within(list()).getByText("Finished, not looked at yet")).toBeInTheDocument();
    expect(within(list()).getByRole("button", { name: /Tidy up/ })).toHaveTextContent(
      "Codex finished",
    );
    expect(within(list()).queryByText("Old news")).toBeNull();

    say([finished]);
    expect(bell()).toHaveAccessibleName("Needs your attention, 1 finished");
    expect(bell().querySelector(".at-news")).not.toBeNull();
    fireEvent.click(within(list()).getByRole("button", { name: "Clear" }));
    expect(markChatSeen.mock.calls).toEqual([["c9"]]);
  });

  it("has a command and a shortcut that go to the next agent", async () => {
    render(<Bell />);
    say([login()]);
    const next = listCommands().find((command) => command.id === "attention.next");
    expect(next?.shortcut).toBe("Mod+Shift+J");
    act(() => {
      runCommand("attention.next");
    });
    await waitFor(() => expect(useWorkspace.getState().workspaceId).toBe("/code/app-login"));
  });

  it("has a command that opens the list", async () => {
    render(<Bell />);
    expect(listCommands().map((command) => command.id)).toContain("attention.show");
    act(() => {
      runCommand("attention.show");
    });
    await waitFor(() => expect(bell()).toHaveAttribute("aria-expanded", "true"));
  });
});
