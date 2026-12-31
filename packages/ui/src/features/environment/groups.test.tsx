/**
 * The Environment tray in a workspace of several worktrees: the Agents tab
 * names the branch each agent works in, and the Files and Changes tabs show
 * the worktree of the focused tab.
 */
import { act, render, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EnvTray } from "../../app/shell/EnvTray";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { AUTH_PATH, GROUPED, MAIN_PATH, openGrouped, SWARM_PATH } from "../../test/groups";
import type { ChatSession } from "../agents/chat";
import { agentRows, resetEnv, trayWorktree, useEnv } from "./data";
import { openFile } from "./FilesTab";

vi.mock("../../lib/events", () => ({
  subscribe: (_handler: (event: DaemonEvent) => void) => () => undefined,
}));

const chat = (id: string, home: string, more: Partial<ChatSession> = {}): ChatSession => ({
  id,
  provider: "claude",
  worktree: AUTH_PATH,
  home,
  title: id,
  status: "working",
  running: true,
  model: null,
  cost_usd: null,
  pending: [],
  subagents: [],
  started_at_ms: id === "c1" ? 1 : 2,
  updated_at_ms: 1,
  seq: 1,
  ...more,
});

/** The worktrees the tray asked the daemon about, by route. */
let asked: { route: string; worktree: string | null }[] = [];
let chats: ChatSession[] = [];

const store = () => useWorkspace.getState();
const group = () => store().workspaces.find((each) => each.id === "ws_a");

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetEnv();
  asked = [];
  chats = [];
  setDaemon({ url: "http://host:1", token: "secret" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const worktree = url.searchParams.get("worktree") ?? url.searchParams.get("root");
      asked.push({ route: url.pathname, worktree });
      const body =
        url.pathname === "/api/changes"
          ? { worktree, files: [], totals: { files: 0, added: 0, removed: 0 }, truncated: false }
          : url.pathname === "/api/fs/tree"
            ? { path: "", entries: [], truncated: false }
            : url.pathname === "/api/agents/chats"
              ? chats
              : url.pathname === "/api/agents/providers"
                ? [{ id: "claude", name: "Claude Code" }]
                : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
});

describe("the Agents tab", () => {
  it("names the branch each agent works in, in a workspace of several worktrees", async () => {
    chats = [chat("c1", AUTH_PATH), chat("c2", SWARM_PATH)];
    openGrouped();
    useWorkspace.setState({ trayTab: "agents" });
    render(<EnvTray shown />);
    await waitFor(() => expect(useEnv.getState().chats).toHaveLength(2));

    const page = within(document.getElementById("env-page-agents") as HTMLElement);
    const rows = page
      .getAllByRole("button", { name: /Claude Code/ })
      .filter((row) => row.classList.contains("env-amain"));
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "c2, Claude Code, in feat/swarm-1, working",
      "c1, Claude Code, in auth-rework, working",
    ]);
    expect(rows.map((row) => row.querySelector(".env-awt")?.textContent)).toEqual([
      "feat/swarm-1",
      "auth-rework",
    ]);
  });

  it("names none in a workspace of one worktree", () => {
    store().syncDaemon([GROUPED], []);
    store().openRepo("r1");
    const main = store().workspaces.find((each) => each.id === "main:r1");
    if (!main) throw new Error("no main workspace");
    const rows = agentRows({ chats: [chat("c1", MAIN_PATH)], sessions: [], providers: {} }, main);
    expect(rows.map((row) => row.worktree)).toEqual([null]);
  });
});

describe("the Files and Changes tabs", () => {
  it("show the worktree of the focused tab, else the workspace's current one", async () => {
    openGrouped();
    useWorkspace.setState({ trayTab: "changes" });
    render(<EnvTray shown />);
    await waitFor(() =>
      expect(asked).toContainEqual({ route: "/api/changes", worktree: AUTH_PATH }),
    );

    // A terminal in the swarm worktree, in front: the tray goes with it.
    act(() => store().openTab("term", { fresh: true, wt: SWARM_PATH }));
    expect(trayWorktree(store())).toBe(SWARM_PATH);
    await waitFor(() =>
      expect(asked).toContainEqual({ route: "/api/changes", worktree: SWARM_PATH }),
    );

    // The Files tab lists the same worktree.
    asked = [];
    act(() => useWorkspace.setState({ trayTab: "files" }));
    await waitFor(() =>
      expect(asked).toContainEqual({ route: "/api/fs/tree", worktree: SWARM_PATH }),
    );

    // Back on the agent tab, in the current worktree.
    const agent = store().panes[0]?.tabs[0];
    if (!agent) throw new Error("no agent tab");
    act(() => store().activateTab(store().panes[0]?.id ?? "", agent.id));
    expect(focusedTab(store())?.kind).toBe("agent");
    expect(trayWorktree(store())).toBe(AUTH_PATH);
    expect(group()?.path).toBe(AUTH_PATH);
  });

  it("show the current worktree with no tab in front, and in a workspace of one", () => {
    openGrouped();
    useWorkspace.setState({ panes: [], focusedPane: "" });
    expect(trayWorktree(store())).toBe(AUTH_PATH);
    act(() => store().selectWorkspace("main:r1"));
    act(() => store().openTab("term", { fresh: true }));
    expect(trayWorktree(store())).toBe(MAIN_PATH);
  });

  it("open a file in the worktree they show", () => {
    openGrouped();
    act(() => openFile(SWARM_PATH, "README.md"));
    const tab = store()
      .panes.flatMap((pane) => pane.tabs)
      .find((each) => each.kind === "editor");
    expect(tab).toMatchObject({ ref: `${SWARM_PATH}\nREADME.md`, wt: SWARM_PATH });
  });
});
