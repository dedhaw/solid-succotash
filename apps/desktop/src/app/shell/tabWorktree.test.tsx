/** The tab strip's worktree chip: shown while a tab's workspace holds several worktrees. */
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GROUPED, openGrouped, SWARM_PATH } from "../../test/groups";
import { useShell } from "../store";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import { shortBranch, TabStrip } from "./TabStrip";

vi.mock("../../features/tabKinds", () => {
  const Icon = () => <svg aria-hidden="true" />;
  const kinds = [
    { kind: "term", feature: "terminal", label: "Terminal", Icon, View: () => null },
    { kind: "agent", feature: "agents", label: "Agent", Icon, View: () => null },
  ];
  return {
    tabKinds: kinds,
    tabKind: (kind: string) => kinds.find((each) => each.kind === kind),
  };
});

const store = () => useWorkspace.getState();

function Strip() {
  const pane = useWorkspace((state) => state.panes[0]);
  return pane ? <TabStrip pane={pane} solo={false} /> : null;
}

const chips = () =>
  Array.from(document.querySelectorAll(".st-tab-wt")).map((chip) => chip.textContent);

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
});

describe("the worktree chip", () => {
  it("names each tab's worktree by its branch, in short, and in full in the tooltip", () => {
    openGrouped();
    act(() => store().openTab("term", { fresh: true }));
    act(() => store().openTab("term", { fresh: true, wt: SWARM_PATH }));
    render(<Strip />);
    // The agent tab follows the current worktree (auth-rework); the terminals have their own.
    expect(chips()).toEqual(["auth-rework", "auth-rework", "swarm-1"]);
    const swarm = document.querySelectorAll(".st-tab-main")[2];
    expect(swarm?.getAttribute("title")).toBe("Terminal · feat/swarm-1");

    // Another worktree made current: open tabs stay where they are, a new one opens there.
    act(() => store().setCurrentWorktree("ws_a", SWARM_PATH));
    act(() => store().openTab("term", { fresh: true }));
    expect(chips()).toEqual(["auth-rework", "auth-rework", "swarm-1", "swarm-1"]);
  });

  it("is not there while the workspace holds one worktree", () => {
    store().syncDaemon([GROUPED], []);
    store().openRepo("r1");
    act(() => store().selectWorkspace("main:r1"));
    act(() => store().openTab("term", { fresh: true }));
    render(<Strip />);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(chips()).toEqual([]);
    expect(document.querySelector(".st-tab-main")?.getAttribute("title")).toBe("Agent");
  });

  it("shortens a branch to its last part", () => {
    expect(shortBranch("feat/swarm-1")).toBe("swarm-1");
    expect(shortBranch("main")).toBe("main");
    expect(shortBranch("odd/")).toBe("odd");
  });
});
