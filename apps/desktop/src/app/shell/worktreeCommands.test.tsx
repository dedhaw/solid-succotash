/** "New terminal in worktree…" and "New agent in worktree…". */
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTH_PATH, GROUPED, openGrouped, SWARM_PATH } from "../../test/groups";
import { listCommands, runCommand, useCommandStore } from "../commands";
import { useShell } from "../store";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import {
  agentInMode,
  TERMINAL_IN_PREFIX,
  terminalInMode,
  WorktreeCommands,
} from "./worktreeCommands";

const store = () => useWorkspace.getState();
const tabs = () => store().panes.flatMap((pane) => pane.tabs);
const ids = () => listCommands().map((command) => command.id);
const search = (mode: typeof terminalInMode, query: string) => {
  const found = mode.search(query, new AbortController().signal);
  if (!Array.isArray(found)) throw new Error("expected rows at once");
  return found;
};

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
});

afterEach(() => {
  useCommandStore.setState({ paletteOpen: false });
});

describe("opening a tab in another worktree of the workspace", () => {
  it("is offered in a workspace of several worktrees, and lists them, the current one marked", () => {
    openGrouped();
    render(<WorktreeCommands />);
    expect(ids()).toEqual(
      expect.arrayContaining(["terminal.newInWorktree", "agents.newInWorktree"]),
    );

    act(() => {
      runCommand("terminal.newInWorktree");
    });
    // `runCommand` runs it on the next tick.
    return Promise.resolve().then(() => {
      expect(useCommandStore.getState()).toMatchObject({
        paletteOpen: true,
        paletteText: TERMINAL_IN_PREFIX,
      });
      expect(search(terminalInMode, "").map((row) => [row.title, row.detail])).toEqual([
        ["auth-rework", "current"],
        ["feat/swarm-1", "app-swarm"],
      ]);
      expect(search(terminalInMode, "swarm").map((row) => row.title)).toEqual(["feat/swarm-1"]);
    });
  });

  it("opens a terminal there, or an agent tab pinned to the workspace", () => {
    openGrouped();
    const [swarm] = search(terminalInMode, "swarm");
    act(() => void swarm?.run());
    expect(tabs().at(-1)).toMatchObject({ kind: "term", wt: SWARM_PATH });

    const [auth] = search(agentInMode, "auth");
    act(() => void auth?.run());
    expect(tabs().at(-1)).toMatchObject({ kind: "agent", ws: "ws_a", wt: AUTH_PATH });
    // The workspace's current worktree did not change.
    expect(store().workspaces.find((each) => each.id === "ws_a")?.path).toBe(AUTH_PATH);
  });

  it("is hidden while the workspace holds one worktree, and lists nothing", () => {
    store().syncDaemon([GROUPED], []);
    store().openRepo("r1");
    act(() => store().selectWorkspace("main:r1"));
    render(<WorktreeCommands />);
    expect(ids()).not.toContain("terminal.newInWorktree");
    expect(ids()).not.toContain("agents.newInWorktree");
    expect(search(agentInMode, "")).toEqual([]);
  });
});
