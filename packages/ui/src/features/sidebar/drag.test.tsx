/**
 * Dragging in the sidebar: a workspace to another place, a tab's row and a
 * branch onto a workspace; and the pin on a workspace's row.
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { resetWorkspace, selectWorktree, useWorkspace } from "../../app/workspace/store";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import { resetAgentData } from "../agents/agentData";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { resetPulls } from "../worktrees/pulls";
import { rowDragActive } from "./drag";
import { SidebarContents } from "./SidebarContents";

vi.mock("../../lib/native", async (original) => ({
  ...(await original<typeof import("../../lib/native")>()),
  canReveal: vi.fn(() => false),
}));

const worktree = (path: string, branch: string, group: string, main = false): Worktree => ({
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
  workspace: group,
});

/** main; ws_a with two worktrees; ws_b and ws_c with one each. */
const LIST: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [
    worktree("/code/app", "main", "main:r1", true),
    worktree("/code/app-auth", "auth", "ws_a"),
    worktree("/code/app-swarm", "swarm", "ws_a"),
    worktree("/code/app-b", "bravo", "ws_b"),
    worktree("/code/app-c", "charlie", "ws_c"),
  ],
  error: null,
  workspaces: [
    { id: "main:r1", name: null, worktrees: ["/code/app"], created_ms: 1 },
    { id: "ws_a", name: null, worktrees: ["/code/app-auth", "/code/app-swarm"], created_ms: 2 },
    { id: "ws_b", name: null, worktrees: ["/code/app-b"], created_ms: 3 },
    { id: "ws_c", name: null, worktrees: ["/code/app-c"], created_ms: 4 },
  ],
};

const store = () => useWorkspace.getState();
const ids = () => store().workspaces.map((workspace) => workspace.id);

/** Every workspace's item is 40px tall, one under the other, 260px wide. */
const ROW = 40;
const middle = (id: string) => ids().indexOf(id) * ROW + ROW / 2;

function layout() {
  const rect = (left: number, top: number, width: number, height: number) =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const item = this.closest<HTMLElement>(".sb-ws[data-ws]");
    if (item) return rect(0, ids().indexOf(item.dataset.ws ?? "") * ROW, 260, ROW);
    // The list and its box: tall enough for every row. The other lists are under it.
    if (this.matches(".sb-ws-list, .sb-ws-scroll")) return rect(0, 0, 260, 400);
    return rect(0, 500, 260, 32);
  });
}

function pointer(target: EventTarget, type: string, x: number, y: number) {
  act(() => {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }),
    );
  });
}

/** Presses on a row, drags to each height in turn, and (unless told not to) lets go. */
function drag(handle: HTMLElement, heights: number[], release = true) {
  const box = handle.getBoundingClientRect();
  pointer(handle, "pointerdown", 30, box.top + 10);
  for (const y of heights) pointer(window, "pointermove", 40, y);
  if (release) pointer(window, "pointerup", 40, heights[heights.length - 1] ?? 0);
}

const workspaceRow = (name: string) =>
  within(screen.getByRole("region", { name: "Workspaces" })).getByRole("button", {
    name: new RegExp(`^${name}`),
  });

let moves: unknown[] = [];
let listed: RepoWorktrees = LIST;

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  setDaemon({ url: "http://daemon.test" });
  moves = [];
  listed = LIST;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspaces/move") {
        moves.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: 200 });
      }
      if (url.pathname === "/api/worktrees") return new Response(JSON.stringify([listed]));
      return new Response("[]", { status: 200 });
    }),
  );
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  resetAgentData();
  resetPulls();
  store().syncDaemon([LIST], []);
  store().openRepo("r1");
  layout();
});

afterEach(() => {
  useOverlays.setState({ toasts: [], confirm: null });
  resetDaemon();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.querySelector(".sb-ghost")?.remove();
});

describe("Pinning a workspace", () => {
  it("shows main as pinned and pins another from its row", async () => {
    render(<SidebarContents />);
    expect(workspaceRow("main")).toHaveTextContent(/pinned/);
    expect(workspaceRow("bravo")).not.toHaveTextContent(/pinned/);

    await userEvent.click(screen.getByRole("button", { name: "Pin bravo to the top" }));
    expect(ids()).toEqual(["main:r1", "ws_b", "ws_a", "ws_c"]);
    expect(workspaceRow("bravo")).toHaveTextContent(/pinned/);

    await userEvent.click(screen.getByRole("button", { name: "Unpin bravo" }));
    expect(workspaceRow("bravo")).not.toHaveTextContent(/pinned/);
    await userEvent.click(screen.getByRole("button", { name: "Unpin main" }));
    expect(workspaceRow("main")).not.toHaveTextContent(/pinned/);
  });

  it("has commands that pin the selected workspace and move it", async () => {
    render(<SidebarContents />);
    act(() => store().selectWorkspace("ws_c"));
    const titles = () => listCommands().map((command) => command.title);
    expect(titles()).toContain("Pin this workspace to the top");
    await act(async () => void runCommand("workspace.moveUp"));
    expect(ids()).toEqual(["main:r1", "ws_a", "ws_c", "ws_b"]);
    await act(async () => void runCommand("workspace.moveDown"));
    expect(ids()).toEqual(["main:r1", "ws_a", "ws_b", "ws_c"]);
    // Last of the rest: no further down.
    expect(runCommand("workspace.moveDown")).toBe(false);
    await act(async () => void runCommand("workspace.pin"));
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
    expect(titles()).toContain("Unpin this workspace");
  });
});

describe("Dragging a workspace", () => {
  it("moves it to where it is dropped, and selects nothing", () => {
    render(<SidebarContents />);
    const selected = store().workspaceId;
    const row = workspaceRow("charlie");
    drag(row, [middle("ws_c") - 12, middle("ws_a") - 12], false);
    expect(rowDragActive()).toBe(true);
    expect(document.querySelector(".sb-ghost")).toHaveTextContent("charlie");
    expect(document.querySelector(".sb-ins")).not.toBeNull();
    pointer(window, "pointerup", 40, middle("ws_a") - 12);
    // The click that ends a drag is not a click on the row.
    pointer(row, "click", 40, 50);
    expect(rowDragActive()).toBe(false);
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
    expect(store().workspaceId).toBe(selected);
    expect(document.querySelector(".sb-ins")).toBeNull();
  });

  it("does not go over the pinned ones", () => {
    render(<SidebarContents />);
    drag(workspaceRow("charlie"), [60, 5]);
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
  });

  it("is still a click when the pointer hardly moves, and Escape gives it up", async () => {
    render(<SidebarContents />);
    const row = workspaceRow("charlie");
    const y = row.getBoundingClientRect().top + 10;
    pointer(row, "pointerdown", 30, y);
    pointer(window, "pointermove", 32, y + 1);
    pointer(window, "pointerup", 32, y + 1);
    expect(rowDragActive()).toBe(false);
    await userEvent.click(row);
    expect(store().workspaceId).toBe("ws_c");

    drag(row, [60, middle("ws_a") - 12], false);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(rowDragActive()).toBe(false);
    expect(ids()).toEqual(["main:r1", "ws_a", "ws_b", "ws_c"]);
  });
});

describe("Dragging a tab's row onto a workspace", () => {
  it("moves the tab into that workspace and leaves the selection", () => {
    act(() => store().openTab("term", { fresh: true }));
    const tab = store()
      .panes.flatMap((pane) => pane.tabs)
      .find((other) => other.kind === "term");
    if (!tab) throw new Error("no terminal tab");
    render(<SidebarContents />);
    const row = within(screen.getByRole("region", { name: "Terminals" })).getByRole("button", {
      name: "Terminal",
    });
    drag(row, [300, middle("ws_b")], false);
    expect(document.querySelector('.sb-ws[data-ws="ws_b"]')?.getAttribute("data-drop")).toBe(
      "into",
    );
    pointer(window, "pointerup", 40, middle("ws_b"));
    expect(document.querySelector("[data-drop]")).toBeNull();
    expect(store().workspaceId).toBe("main:r1");
    expect(
      store().parked.ws_b?.panes.flatMap((pane) => pane.tabs.map((other) => other.id)),
    ).toEqual([tab.id]);
    expect(
      store()
        .panes.flatMap((pane) => pane.tabs)
        .some((other) => other.id === tab.id),
    ).toBe(false);
    expect(useOverlays.getState().toasts).toHaveLength(1);
  });

  it("has a command for each workspace that takes the tab in front", async () => {
    act(() => store().openTab("term", { fresh: true }));
    render(<SidebarContents />);
    const titles = listCommands().map((command) => command.title);
    expect(titles).toContain("Move this tab to workspace: bravo");
    expect(titles).not.toContain("Move this tab to workspace: main");
    await act(async () => void runCommand("workspace.takeTab.ws_b"));
    expect(store().parked.ws_b?.panes.flatMap((pane) => pane.tabs.map((tab) => tab.kind))).toEqual([
      "term",
    ]);
  });

  it("does nothing when dropped on its own workspace", () => {
    act(() => store().openTab("term", { fresh: true }));
    render(<SidebarContents />);
    const row = within(screen.getByRole("region", { name: "Terminals" })).getByRole("button", {
      name: "Terminal",
    });
    drag(row, [300, middle("main:r1")]);
    expect(
      store()
        .panes.flatMap((pane) => pane.tabs)
        .some((tab) => tab.kind === "term"),
    ).toBe(true);
    expect(Object.keys(store().parked)).toEqual([]);
  });
});

describe("Dragging a branch", () => {
  const swarm = () =>
    within(screen.getByRole("list", { name: "Worktrees of auth" })).getByRole("button", {
      name: /^swarm/,
    });

  it("joins the workspace it is dropped on, without being selected", async () => {
    render(<SidebarContents />);
    drag(swarm(), [60, middle("ws_b")]);
    await waitFor(() =>
      expect(moves).toEqual([{ repo: "r1", path: "/code/app-swarm", workspace: "ws_b" }]),
    );
    expect(store().workspaceId).toBe("main:r1");
  });

  it("does not join main, and stays when dropped on its own workspace", async () => {
    render(<SidebarContents />);
    drag(swarm(), [60, middle("main:r1")]);
    drag(swarm(), [middle("ws_a") + 2]);
    await act(async () => {});
    expect(moves).toEqual([]);
  });

  it("says why a move failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        new URL(String(input)).pathname === "/api/workspaces/move"
          ? new Response(JSON.stringify({ code: "invalid", message: "no such workspace" }), {
              status: 400,
            })
          : new Response("[]", { status: 200 }),
      ),
    );
    render(<SidebarContents />);
    drag(swarm(), [60, middle("ws_b")]);
    await waitFor(() =>
      expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
        "Could not move swarm: no such workspace",
      ]),
    );
  });

  it("has commands that move the current branch, for the keyboard", async () => {
    render(<SidebarContents />);
    const titles = () => listCommands().map((command) => command.title);
    // Main's branch does not move, and a workspace of one branch has none to give.
    expect(titles().some((title) => title.startsWith("Move main to"))).toBe(false);
    act(() => selectWorktree("/code/app-swarm"));
    expect(titles()).toContain("Move swarm to workspace: bravo");
    expect(titles()).toContain("Move swarm to a workspace of its own");
    expect(titles()).not.toContain("Move swarm to workspace: main");
    expect(titles()).not.toContain("Move swarm to workspace: auth");
    await act(async () => void runCommand("workspace.moveBranch.ws_b"));
    await waitFor(() =>
      expect(moves).toEqual([{ repo: "r1", path: "/code/app-swarm", workspace: "ws_b" }]),
    );
    act(() => store().selectWorkspace("ws_c"));
    expect(titles().some((title) => title.startsWith("Move charlie to"))).toBe(false);
  });

  it("becomes a workspace of its own between rows, listed there", async () => {
    render(<SidebarContents />);
    // What the daemon lists once the branch has a workspace to itself.
    listed = {
      ...LIST,
      worktrees: LIST.worktrees.map((each) =>
        each.path === "/code/app-swarm" ? { ...each, workspace: "ws_d" } : each,
      ),
      workspaces: [
        ...(LIST.workspaces ?? []).map((group) =>
          group.id === "ws_a" ? { ...group, worktrees: ["/code/app-auth"] } : group,
        ),
        { id: "ws_d", name: null, worktrees: ["/code/app-swarm"], created_ms: 5 },
      ],
    };
    // The top edge of charlie's row: between bravo and charlie.
    drag(swarm(), [60, ids().indexOf("ws_c") * ROW + 2]);
    await waitFor(() =>
      expect(moves).toEqual([{ repo: "r1", path: "/code/app-swarm", workspace: null }]),
    );
    await waitFor(() => expect(ids()).toEqual(["main:r1", "ws_a", "ws_b", "ws_d", "ws_c"]));
  });
});
