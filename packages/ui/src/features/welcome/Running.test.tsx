/** The welcome screen on a phone says what is running, and each row leads there. */
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { useRepoPrompt } from "../../app/workspace/sync";
import type { ChatSession } from "../agents/chat";
import type { Session } from "../agents/types";
import { resetAttention, useAttention } from "../attention/store";
import { chatSession, waitingChat } from "../attention/testing";
import { NARROW_QUERY } from "../mobile/drawer";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { nextPlay, PLAYS, type Play } from "./Logo";
import { runningAgents } from "./Running";
import { Welcome } from "./Welcome";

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

const terminal = (more: Partial<Session> = {}): Session => ({
  id: "t1",
  provider: "claude",
  worktree: "/code/app",
  terminal_id: "term-1",
  title: "Claude Code",
  status: "running",
  exit_code: null,
  started_at_ms: 1,
  ...more,
});

const working = chatSession({ id: "w1", title: "Write the docs", started_at_ms: 5 });
const finished = (id: string, updated_at_ms: number, more: Partial<ChatSession> = {}) =>
  chatSession({ id, title: `Done ${id}`, status: "done", updated_at_ms, ...more });

const workspace = () => useWorkspace.getState();

function show(chats: ChatSession[], sessions: Session[] = [], narrow = true) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: narrow && query === NARROW_QUERY,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  workspace().syncDaemon([APP], sessions);
  workspace().syncChats(chats);
  useAttention.setState({ chats, sessions, loaded: true });
  render(<Welcome />);
}

const section = (name: string) => screen.getByRole("region", { name });

beforeEach(() => {
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  useRepoPrompt.setState({ open: false });
  resetWorkspace();
  resetAttention();
});
afterEach(() => vi.unstubAllGlobals());

describe("runningAgents", () => {
  const ids = (chats: ChatSession[], sessions: Session[] = []) =>
    runningAgents(chats, sessions).map(({ id, status }) => `${id} ${status}`);

  it("has the agents of now, newest first, without the ones that wait for a person", () => {
    const chats = [
      working,
      waitingChat({ id: "n1" }),
      finished("d1", 20),
      finished("asleep", 30, { running: false, asleep: true }),
      finished("ended", 90, { running: false }),
      finished("f1", 10, { status: "failed" }),
    ];
    expect(ids(chats)).toEqual(["asleep done", "d1 done", "f1 failed", "w1 working"]);
  });

  it("takes a terminal agent at its word, and one that says nothing as working", () => {
    const report = { question: false, message: null, at_ms: 7 };
    expect(
      ids(
        [],
        [
          terminal({ id: "quiet", started_at_ms: 9 }),
          terminal({ id: "done", report: { ...report, state: "done" } }),
          terminal({ id: "needs", report: { ...report, state: "needs" } }),
          terminal({ id: "ended", status: "finished" }),
        ],
      ),
    ).toEqual(["quiet working", "done done"]);
  });
});

describe("the welcome screen on a narrow screen", () => {
  it("lists what needs an answer, then what works, then what is done, then the repositories", () => {
    show([finished("d1", 20), working, waitingChat({ id: "n1", title: "Publish it" })]);
    const all = screen.getAllByRole("heading").map((heading) => heading.textContent);
    expect(all).toEqual(["Needs your attention", "Working", "Finished", "Repositories"]);
    expect(within(section("Needs your attention")).getByText("Publish it")).toBeInTheDocument();
    expect(within(section("Working")).getByText("Write the docs")).toBeInTheDocument();
    expect(within(section("Working")).getByText(/app · fix\/login/)).toBeInTheDocument();
    expect(within(section("Finished")).getByText("Done d1")).toBeInTheDocument();
    expect(within(section("Repositories")).getByText("app")).toBeInTheDocument();
  });

  it("opens the chat, in its workspace, when its row is pressed", async () => {
    show([working]);
    await userEvent.click(screen.getByRole("button", { name: /Write the docs/ }));
    expect(workspace().repo?.id).toBe("r1");
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(focusedTab(workspace())).toMatchObject({ kind: "agent", ref: "w1" });
  });

  it("opens a terminal agent, also one that waits", async () => {
    const report = { state: "needs", question: false, message: "Run it?", at_ms: 7 } as const;
    show([], [terminal(), terminal({ id: "t2", worktree: "/code/app-login", report })]);
    expect(within(section("Working")).getByText("in a terminal")).toBeInTheDocument();
    await userEvent.click(within(section("Needs your attention")).getByRole("button"));
    expect(workspace().workspaceId).toBe("/code/app-login");
    expect(focusedTab(workspace())).toMatchObject({ kind: "agent", ref: "t2" });
  });

  it("opens a repository, and still offers to open another", async () => {
    show([]);
    expect(screen.queryByRole("heading", { name: "Working" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open a repository" })).toBeInTheDocument();
    await userEvent.click(within(section("Repositories")).getByRole("button", { name: /app/ }));
    expect(workspace().repo?.id).toBe("r1");
  });

  it("shows five finished ones, and the rest when asked", async () => {
    show([1, 2, 3, 4, 5, 6, 7].map((n) => finished(`d${n}`, n)));
    const count = () => within(section("Finished")).getAllByText(/^Done /).length;
    expect(count()).toBe(5);
    await userEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(count()).toBe(7);
  });

  it("leaves out an agent whose worktree is not a workspace: there is nowhere to show it", () => {
    show([working, chatSession({ id: "x", title: "Lost", worktree: "/gone" })]);
    expect(screen.queryByText("Lost")).toBeNull();
  });

  it("follows the daemon", () => {
    show([working]);
    act(() => useAttention.setState({ chats: [finished("w1", 9)] }));
    expect(screen.queryByRole("heading", { name: "Working" })).toBeNull();
    expect(within(section("Finished")).getByText("Done w1")).toBeInTheDocument();
  });
});

it("offers to open a repository, and the mark to click, and nothing else on a wide screen", () => {
  show([working, waitingChat({ id: "n1" })], [], false);
  const buttons = screen.getAllByRole("button").map((button) => button.className);
  expect(buttons).toEqual(["wl-open", "wl-logo"]);
  expect(screen.queryByRole("heading")).toBeNull();
});

it("plays an animation when the mark is clicked, another one each time", async () => {
  show([], [], false);
  const logo = screen.getByRole("button", { name: "Animate the logo" });
  expect(logo.querySelector(".ws-mark")).toHaveAttribute("aria-hidden", "true");
  expect(logo).not.toHaveAttribute("data-play");
  let last: string | undefined;
  for (let click = 0; click < 12; click++) {
    const drawn = logo.querySelector(".ws-mark");
    await userEvent.click(logo);
    expect(PLAYS).toContain(logo.dataset.play);
    expect(logo.dataset.play).not.toBe(last);
    // Drawn anew, so that the animation starts from its beginning.
    expect(logo.querySelector(".ws-mark")).not.toBe(drawn);
    last = logo.dataset.play;
  }
  expect(useRepoPrompt.getState().open).toBe(false);
});

it("can pick each animation but the one before", () => {
  const picks = (last: Play | null) =>
    new Set(Array.from({ length: 60 }, (_, n) => nextPlay(last, n / 60)));
  expect([...picks(null)]).toEqual([...PLAYS]);
  for (const play of PLAYS) {
    expect([...picks(play)]).toEqual(PLAYS.filter((other) => other !== play));
  }
});

it("keeps the mark while the path of a repository is asked for", () => {
  useRepoPrompt.setState({ open: true });
  show([], [], false);
  expect(section("Welcome").querySelector(".ws-mark")).toHaveAttribute("aria-hidden", "true");
});
