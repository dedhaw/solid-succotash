/**
 * The Environment tray's Agents tab lists the agents of the selected
 * workspace. A workspace with no worktree yet (a draft) stands on the main
 * worktree's path, but only the chats started in it are its agents.
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatShortcut } from "../../app/commands";
import { EnvTray } from "../../app/shell/EnvTray";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { ChatSession } from "../agents/chat";
import { keepListed, useLeftChats } from "../agents/leftChats";
import type { Session } from "../agents/types";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { resetEnv, useEnv } from "./data";

const handlers = new Set<(event: DaemonEvent) => void>();

vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  },
}));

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

function chat(more: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "c1",
    provider: "claude",
    worktree: "/code/app",
    title: "",
    status: "working",
    running: true,
    model: null,
    cost_usd: null,
    pending: [],
    subagents: [],
    started_at_ms: 1,
    updated_at_ms: 1,
    seq: 1,
    ...more,
  };
}

const terminal = (more: Partial<Session> = {}): Session => ({
  id: "s1",
  provider: "codex",
  worktree: "/code/app",
  terminal_id: "t1",
  title: "",
  status: "running",
  exit_code: null,
  started_at_ms: 1,
  ...more,
});

/** Answers by path. A function may return a promise, to answer late. */
let routes: Record<string, () => unknown> = {};

beforeEach(() => {
  handlers.clear();
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetEnv();
  setDaemon({ url: "http://host:1", token: "secret" });
  routes = {
    "/api/fs/tree": () => ({ path: "", entries: [], truncated: false }),
    "/api/changes": () => ({
      worktree: "/code/app",
      files: [],
      totals: { files: 0, added: 0, removed: 0 },
      truncated: false,
    }),
    "/api/agents/chats": () => [],
    "/api/agents/sessions": () => [],
    "/api/agents/providers": () => [
      { id: "claude", name: "Claude Code" },
      { id: "codex", name: "Codex" },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const route = routes[new URL(String(input)).pathname];
      if (!route) return new Response(JSON.stringify({ code: "not_found" }), { status: 404 });
      return new Response(JSON.stringify((await route()) ?? null), { status: 200 });
    }),
  );
  useWorkspace.getState().syncDaemon([APP], []);
  useWorkspace.getState().openRepo("r1");
  useWorkspace.setState({ trayTab: "agents" });
});

const page = () => within(document.getElementById("env-page-agents") as HTMLElement);
const tray = () => within(screen.getByRole("complementary", { name: "Environment" }));

describe("the tray's Agents tab of a workspace with no worktree yet (a draft)", () => {
  it("does not list the main worktree's agents: only the chats started in the draft are its", async () => {
    // One chat and one terminal agent run in the main worktree. Neither was started in the draft.
    routes["/api/agents/chats"] = () => [chat({ id: "main-chat" })];
    routes["/api/agents/sessions"] = () => [terminal()];
    act(() => {
      useWorkspace.getState().newDraft();
    });
    expect(useWorkspace.getState().workspaceId).toBe("draft:1");
    render(<EnvTray shown />);
    await waitFor(() => expect(useEnv.getState().chats).toHaveLength(1));
    await waitFor(() => expect(useEnv.getState().sessions).toHaveLength(1));

    // The draft's own agent tab is an empty chat (docs/ui-shell.md, "Its chat"),
    // and its sidebar row says "no worktree yet": the tray must agree.
    expect(page().queryByRole("button", { name: /^(?!Close ).*Claude Code/ })).toBeNull();
    expect(page().queryByRole("button", { name: /Codex/ })).toBeNull();
    expect(tray().getByRole("tab", { name: "Agents" })).toBeInTheDocument();
  });

  it("lists the draft's own chat, and not another draft's", async () => {
    routes["/api/agents/chats"] = () => [
      chat({ id: "of-first", title: "first" }),
      chat({ id: "of-second", title: "second", status: "needs" }),
    ];
    act(() => {
      useWorkspace.getState().newDraft();
      useWorkspace.getState().noteDraftChat("draft:1", "of-first");
      useWorkspace.getState().newDraft();
      useWorkspace.getState().noteDraftChat("draft:2", "of-second");
    });
    expect(useWorkspace.getState().workspaceId).toBe("draft:2");
    render(<EnvTray shown />);
    await waitFor(() => expect(useEnv.getState().chats).toHaveLength(2));

    // Only the second draft's chat (the one that needs a person) is its agent.
    const rows = page().queryAllByRole("button", { name: /^(?!Close ).*Claude Code/ });
    // A chat is named by its title, then its harness.
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "second, Claude Code, needs you",
    ]);
    expect(rows[0]?.querySelector(".env-atitle")).toHaveTextContent("second");
  });

  it("keeps a draft's chat out of the main workspace it runs beside", async () => {
    routes["/api/agents/chats"] = () => [
      chat({ id: "of-draft", status: "needs" }),
      chat({ id: "of-main" }),
    ];
    act(() => {
      useWorkspace.getState().newDraft();
      useWorkspace.getState().noteDraftChat("draft:1", "of-draft");
      useWorkspace.getState().selectWorkspace("/code/app");
    });
    render(<EnvTray shown />);
    await waitFor(() => expect(useEnv.getState().chats).toHaveLength(2));

    const rows = page().queryAllByRole("button", { name: /^(?!Close ).*Claude Code/ });
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual(["Claude Code, working"]);
    // One agent working here; the one that needs a person is the draft's.
    expect(tray().getByRole("tab", { name: "Agents1" })).toBeInTheDocument();
  });
});

describe("New agent", () => {
  it("opens another agent tab for the selected workspace, every time", async () => {
    render(<EnvTray shown />);
    const add = page().getByRole("button", { name: "New agent" });
    expect(add).toHaveAttribute("title", `New agent (${formatShortcut("Mod+N")})`);
    const tabs = () => useWorkspace.getState().panes.flatMap((pane) => pane.tabs);
    expect(tabs()).toHaveLength(1);
    await userEvent.click(add);
    await userEvent.click(add);
    expect(tabs().map((tab) => [tab.kind, tab.ws ?? null])).toEqual([
      ["agent", null],
      ["agent", "/code/app"],
      ["agent", "/code/app"],
    ]);
    // The new one is in front.
    expect(useWorkspace.getState().panes[0]?.active).toBe(tabs()[2]?.id);
  });

  it("is there with no agents to list", () => {
    render(<EnvTray shown />);
    expect(page().getByText("No agents")).toBeInTheDocument();
    expect(page().getByRole("button", { name: "New agent" })).toBeEnabled();
  });
});

it("calls an agent by the name typed for its tab", async () => {
  routes["/api/agents/chats"] = () => [chat({ id: "c1", title: "Fix the login" })];
  render(<EnvTray shown />);
  await waitFor(() => expect(useEnv.getState().chats).toHaveLength(1));
  expect(page().getByRole("button", { name: /^Fix the login, Claude Code/ })).toBeInTheDocument();
  const tab = useWorkspace.getState().panes[0]?.tabs[0]?.id ?? "";
  act(() => useWorkspace.getState().updateTab(tab, { ref: "c1" }));
  act(() => useWorkspace.getState().renameTab(tab, "reviewer"));
  expect(page().getByRole("button", { name: /^reviewer, Claude Code/ })).toBeInTheDocument();
});

describe("an agent row's X", () => {
  const state = () => useWorkspace.getState();
  const tabs = () => state().panes.flatMap((pane) => pane.tabs);

  it("closes that agent's tab, and leaves the other agent tabs", async () => {
    routes["/api/agents/chats"] = () => [chat({ id: "c1" }), chat({ id: "c2", provider: "codex" })];
    render(<EnvTray shown />);
    await waitFor(() => expect(useEnv.getState().chats).toHaveLength(2));
    act(() => {
      state().updateTab(tabs()[0]?.id ?? "", { ref: "c1" });
      state().openTab("agent", { ws: "/code/app", fresh: true, ref: "c2" });
    });
    expect(tabs().map((tab) => tab.ref)).toEqual(["c1", "c2"]);

    await userEvent.click(await page().findByRole("button", { name: "Close Claude Code" }));
    expect(tabs().map((tab) => tab.ref)).toEqual(["c2"]);
  });

  it("closing the last agent tab leaves a fresh one, as the tab's own X does", async () => {
    routes["/api/agents/chats"] = () => [chat({ id: "c1" })];
    render(<EnvTray shown />);
    await waitFor(() => expect(useEnv.getState().chats).toHaveLength(1));
    act(() => state().updateTab(tabs()[0]?.id ?? "", { ref: "c1" }));

    await userEvent.click(await page().findByRole("button", { name: "Close Claude Code" }));
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]).toMatchObject({ kind: "agent" });
    expect(tabs()[0]?.ref).toBeUndefined();
  });

  it("stops an agent that no tab shows: a chat, then a terminal agent", async () => {
    routes["/api/agents/chats"] = () => [chat({ id: "c1" })];
    routes["/api/agents/sessions"] = () => [terminal({ id: "s1", terminal_id: "t9" })];
    const posted: string[] = [];
    routes["/api/agents/chats/c1/stop"] = () => {
      posted.push("chat c1");
      return null;
    };
    routes["/api/terminal/t9/kill"] = () => {
      posted.push("terminal t9");
      return null;
    };
    render(<EnvTray shown />);
    await waitFor(() => expect(useEnv.getState().sessions).toHaveLength(1));
    const before = tabs().map((tab) => tab.id);

    await userEvent.click(await page().findByRole("button", { name: "Close Claude Code" }));
    await userEvent.click(await page().findByRole("button", { name: "Close Codex, terminal" }));
    await waitFor(() => expect(posted).toEqual(["chat c1", "terminal t9"]));
    // No tab of either was there to close.
    expect(tabs().map((tab) => tab.id)).toEqual(before);
  });
});

describe("a chat left for another harness", () => {
  it("stays in the list beside a terminal agent of the same harness, until its X", async () => {
    // Ended, as a chat is when its tab goes on with another harness.
    routes["/api/agents/chats"] = () => [
      chat({ id: "left", provider: "codex", title: "hey", status: "done", running: false }),
      chat({ id: "old", title: "older", status: "done", running: false }),
    ];
    routes["/api/agents/sessions"] = () => [terminal()];
    act(() => keepListed("left"));
    render(<EnvTray shown />);

    // The two are told apart, and other ended chats are still history.
    const row = await page().findByRole("button", { name: /^hey, Codex/ });
    const inTerminal = await page().findByRole("button", { name: /^Codex, terminal/ });
    expect(inTerminal).toHaveTextContent("Terminal");
    expect(row).not.toHaveTextContent("Terminal");
    expect(page().queryByRole("button", { name: /older/ })).toBeNull();

    // A click brings the chat back, not the terminal agent.
    await userEvent.click(row);
    const refs = () =>
      useWorkspace
        .getState()
        .panes.flatMap((pane) => pane.tabs)
        .map((tab) => tab.ref);
    expect(refs()).toContain("left");
    expect(refs()).not.toContain("s1");

    await userEvent.click(page().getByRole("button", { name: /^Close hey/ }));
    expect(useLeftChats.getState().ids).toEqual([]);
    await waitFor(() => expect(page().queryByRole("button", { name: /^hey/ })).toBeNull());
  });
});
