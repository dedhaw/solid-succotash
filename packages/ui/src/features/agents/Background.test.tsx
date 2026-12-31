import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { resetAgentData } from "./agentData";
import { Background } from "./Background";
import features from "./index";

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
  worktrees: [worktree("/code/app", "main", true), worktree("/code/app-cart", "fix/cart")],
  error: null,
};

const store = () => useWorkspace.getState();
const agents = () =>
  store()
    .panes.flatMap((pane) => pane.tabs)
    .filter((tab) => tab.kind === "agent");

function open() {
  store().syncDaemon([APP], []);
  store().openRepo("r1");
}

function Window() {
  return (
    <>
      <Background />
      <CommandLayer />
    </>
  );
}

beforeEach(() => {
  // It tells the daemon which chats are open.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  // Command and Control are different keys on a Mac, which is where both shortcuts matter.
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAgentData();
});

describe("New agent tab", () => {
  it("is mounted with the workspace window, by the agents feature", () => {
    const list = Array.isArray(features) ? features : [features];
    expect(list.find((feature) => feature.id === "agents")?.Background).toBe(Background);
  });

  it("opens another agent tab for the selected workspace", async () => {
    open();
    store().selectWorkspace("/code/app-cart");
    render(<Window />);
    expect(listCommands().find((command) => command.id === "agents.newTab")).toMatchObject({
      title: "New agent tab",
      group: "Agents",
      shortcut: ["Mod+N", "Ctrl+N"],
    });
    expect(agents()).toHaveLength(1);

    expect(runCommand("agents.newTab")).toBe(true);

    await vi.waitFor(() => expect(agents()).toHaveLength(2));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ws: "/code/app-cart" });
  });

  it("runs from Command+N and from Control+N", async () => {
    open();
    render(<Window />);
    await userEvent.keyboard("{Meta>}n{/Meta}");
    await vi.waitFor(() => expect(agents()).toHaveLength(2));
    await userEvent.keyboard("{Control>}n{/Control}");
    await vi.waitFor(() => expect(agents()).toHaveLength(3));
    // Each is a tab of its own, the last one in front.
    expect(new Set(agents().map((tab) => tab.id)).size).toBe(3);
    expect(focusedTab(store())?.id).toBe(agents()[2]?.id);
  });

  it("leaves Control+N to a terminal that has the focus", async () => {
    open();
    render(
      <>
        <div className="xterm">
          <textarea aria-label="terminal input" />
        </div>
        <Window />
      </>,
    );
    screen.getByLabelText("terminal input").focus();
    await userEvent.keyboard("{Control>}n{/Control}");
    await Promise.resolve();
    expect(agents()).toHaveLength(1);
  });

  it("is off without a repository", async () => {
    render(<Window />);
    expect(runCommand("agents.newTab")).toBe(false);
    await userEvent.keyboard("{Meta>}n{/Meta}");
    await Promise.resolve();
    expect(agents()).toHaveLength(1);
  });
});
