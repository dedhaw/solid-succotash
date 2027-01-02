import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabLabelProps, TabViewProps } from "../../features/tabs";
import { useShell } from "../store";
import type { SplitTree, TabKind } from "../workspace/model";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import { Stage } from "./Stage";
import { abortTabDrag } from "./tabDrag";
import { FakeResizeObserver } from "./testing";

const { mounts, unmounts } = vi.hoisted(() => ({
  mounts: {} as Record<string, number>,
  unmounts: {} as Record<string, number>,
}));

// Stand-in tab kinds: each view counts its mounts and holds a field, the way a
// terminal or an editor holds state that a remount would lose. The agent kind
// supplies its own label with a control inside, as the real one does.
vi.mock("../../features/tabKinds", async () => {
  const { useEffect } = await import("react");
  function View({ tab, paneId, visible }: TabViewProps) {
    useEffect(() => {
      mounts[tab.id] = (mounts[tab.id] ?? 0) + 1;
      return () => {
        unmounts[tab.id] = (unmounts[tab.id] ?? 0) + 1;
      };
    }, [tab.id]);
    return (
      <div data-testid={`view-${tab.kind}`} data-pane-id={paneId} data-visible={visible}>
        <input aria-label={`${tab.kind} field`} />
      </div>
    );
  }
  function AgentLabel({ active }: TabLabelProps) {
    return (
      <>
        <span className="st-tab-title">Claude Code</span>
        {active ? (
          <button type="button" aria-label="Change model">
            v
          </button>
        ) : null}
      </>
    );
  }
  const Icon = () => <svg aria-hidden="true" />;
  const names: [TabKind, string, string][] = [
    ["term", "terminal", "Terminal"],
    ["browser", "browser", "Browser"],
    ["draw", "diagrams", "Diagrams"],
    ["agent", "agents", "Agent"],
    ["editor", "editor", "Editor"],
  ];
  const tabKinds = names.map(([kind, feature, label]) => ({
    kind,
    feature,
    label,
    Icon,
    View,
    ...(kind === "agent" ? { Label: AgentLabel } : {}),
  }));
  return {
    tabKinds,
    tabKind: (kind: TabKind) => tabKinds.find((candidate) => candidate.kind === kind),
  };
});

const STAGE = { width: 1000, height: 600 };
const TAB_WIDTH = 100;

/**
 * jsdom lays nothing out, so the stage gets a made-up geometry: a 1000×600
 * stage, each pane where its inline percentages put it, a 40px strip over the
 * body, tabs 100px wide from the pane's left edge.
 */
function fakeLayout() {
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
  const paneRect = (pane: HTMLElement) => {
    const share = (value: string) => Number.parseFloat(value) / 100;
    return rect(
      share(pane.style.left) * STAGE.width,
      share(pane.style.top) * STAGE.height,
      share(pane.style.width) * STAGE.width,
      share(pane.style.height) * STAGE.height,
    );
  };
  const slot = (tab: Element) =>
    Array.from(tab.parentElement?.querySelectorAll(".st-tab:not([data-leaving])") ?? []).indexOf(
      tab,
    ) * TAB_WIDTH;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const pane = this.closest<HTMLElement>(".st-pane");
    if (this.classList.contains("st-stage")) return rect(0, 0, STAGE.width, STAGE.height);
    if (!pane) return rect(0, 0, 0, 0);
    const box = paneRect(pane);
    if (this === pane) return box;
    if (this.classList.contains("st-body"))
      return rect(box.left, box.top + 40, box.width, box.height - 40);
    if (this.classList.contains("st-tabs")) return rect(box.left, box.top, box.width, 40);
    if (this.classList.contains("st-tab")) return rect(box.left + slot(this), box.top, 100, 30);
    return rect(box.left, box.top, 0, 0);
  });
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("st-tab") ? slot(this) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("st-tab") ? TAB_WIDTH : 0;
  });
}

/** A pointer event with a position: jsdom's own PointerEvent drops the coordinates. */
function pointer(target: EventTarget, type: string, x: number, y: number, button = 0) {
  act(() => {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button }),
    );
  });
}

const tabElement = (name: RegExp) => {
  const element = screen.getByRole("tab", { name }).closest<HTMLElement>(".st-tab");
  if (!element) throw new Error(`no tab ${name}`);
  return element;
};

/** Presses on a tab, drags to each point in turn, and (unless told not to) lets go. */
function drag(name: RegExp, points: [number, number][], release = true) {
  const tab = tabElement(name);
  const box = tab.getBoundingClientRect();
  pointer(screen.getByRole("tab", { name }), "pointerdown", box.left + 10, box.top + 10);
  for (const [x, y] of points) pointer(window, "pointermove", x, y);
  const end = points[points.length - 1] ?? [0, 0];
  if (release) pointer(window, "pointerup", end[0], end[1]);
}

const state = () => useWorkspace.getState();
const kinds = () => state().panes.map((pane) => pane.tabs.map((tab) => tab.kind));
const views = (container: HTMLElement) =>
  Object.fromEntries(
    Array.from(container.querySelectorAll<HTMLElement>(".st-view")).map((host) => [
      host.dataset.kind,
      host,
    ]),
  );
const split = (tree: SplitTree) => {
  if (tree.type !== "split") throw new Error("expected a split");
  return tree;
};

beforeEach(() => {
  resetWorkspace();
  for (const key of Object.keys(mounts)) delete mounts[key];
  for (const key of Object.keys(unmounts)) delete unmounts[key];
});

afterEach(async () => {
  // A drag a failed test left behind must not leak into the next one.
  abortTabDrag();
  vi.restoreAllMocks();
  // A drag stops swallowing clicks a tick after it ends.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

describe("a pane's tab strip", () => {
  it("is hidden for a solo pane and takes the tabs once there are two", () => {
    const { container } = render(<Stage shown />);
    const pane = container.querySelector(".st-pane");
    expect(pane).toHaveClass("st-solo");
    expect(container.querySelector(".st-strip")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();

    act(() => state().openTab("term"));
    expect(pane).not.toHaveClass("st-solo");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
    // One sliding highlight and one insertion marker per strip.
    expect(container.querySelectorAll(".st-hl")).toHaveLength(1);
    expect(container.querySelectorAll(".st-mark")).toHaveLength(1);
  });

  it("marks the pane whose first tab is the visible one, for the body's square corner", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const pane = container.querySelector(".st-pane");
    expect(pane).not.toHaveClass("st-first-active");
    expect(pane).toHaveAttribute("data-kind", "term");
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    expect(pane).toHaveClass("st-first-active");
    expect(pane).toHaveAttribute("data-kind", "agent");
  });

  it("puts the highlight under the visible tab", () => {
    fakeLayout();
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const highlight = container.querySelector<HTMLElement>(".st-hl");
    expect(highlight?.style.left).toBe("100px");
    expect(highlight?.style.width).toBe("100px");
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    expect(highlight?.style.left).toBe("0px");
  });

  it("uses a kind's own label, controls included, and its plain title otherwise", () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    expect(screen.getByRole("tab", { name: "Terminal" })).toBeInTheDocument();
    // The agent's label shows its control only while its tab is the visible one.
    expect(screen.queryByRole("button", { name: "Change model" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    expect(screen.getByRole("button", { name: "Change model" })).toBeInTheDocument();
  });

  it("names an editor tab after its file", () => {
    render(<Stage shown />);
    act(() => state().openTab("editor", { ref: "src/app/main.ts" }));
    expect(screen.getByRole("tab", { name: "main.ts" })).toBeInTheDocument();
  });

  it("marks a tab with unsaved changes", () => {
    render(<Stage shown />);
    act(() => state().openTab("editor", { ref: "a.ts" }));
    const tab = state().panes[0]?.tabs[1];
    act(() => state().setTabDirty(tab?.id ?? "", true));
    expect(tabElement(/a\.ts/)).toHaveClass("st-dirty");
    expect(
      screen.getByRole("button", { name: "Close Editor tab (unsaved changes)" }),
    ).toBeInTheDocument();
    act(() => state().setTabDirty(tab?.id ?? "", false));
    expect(tabElement(/a\.ts/)).not.toHaveClass("st-dirty");
  });

  it("shows a tab on click, Enter or Space, and moves between tabs with the arrow keys", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    const agent = screen.getByRole("tab", { name: /Claude Code/ });
    const terminal = screen.getByRole("tab", { name: "Terminal" });

    await userEvent.click(agent);
    expect(agent).toHaveAttribute("aria-selected", "true");
    terminal.focus();
    await userEvent.keyboard("{Enter}");
    expect(terminal).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{ArrowLeft}");
    expect(agent).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(agent).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{ArrowRight}");
    expect(terminal).toHaveFocus();
  });

  it("stops at either end of the strip, and leaves other keys to the tab", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    const first = screen.getByRole("tab", { name: /Claude Code/ });
    first.focus();
    await userEvent.keyboard("{ArrowLeft}{ArrowDown}a");
    expect(first).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
  });

  it("closes a tab from its close button without showing it first", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    await userEvent.click(screen.getByRole("button", { name: "Close Terminal tab" }));
    expect(kinds()).toEqual([["agent"]]);
  });
});

describe("a strip with more tabs than fit", () => {
  let room = 250;

  /** Four tabs of 100px in a row that shows `room` of them. */
  function crowded() {
    room = 250;
    FakeResizeObserver.reset();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    fakeLayout();
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => room);
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
      return this.querySelectorAll(".st-tab").length * TAB_WIDTH;
    });
    const view = render(<Stage shown />);
    for (const kind of ["term", "browser", "draw"] as const) act(() => state().openTab(kind));
    const row = view.container.querySelector<HTMLElement>(".st-tabs");
    if (!row) throw new Error("no strip");
    return { ...view, row };
  }

  it("scrolls to the tab that is shown, with the + beside the row", () => {
    const { row } = crowded();
    // Beside it, not in what scrolls: there it would lie over a tab.
    expect(row).not.toContainElement(screen.getByRole("button", { name: "New tab" }));
    // The last tab ends at 400; 10px of the 250 are for the highlight's corner.
    expect(row.scrollLeft).toBe(160);
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    expect(row.scrollLeft).toBe(0);
    // Already in view: nothing moves.
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(row.scrollLeft).toBe(0);
  });

  it("stays where a person scrolled it, until the pane changes width", () => {
    const { row, unmount } = crowded();
    row.scrollLeft = 20;
    // A tab's title changed: no reason to jump.
    act(() => FakeResizeObserver.resize(tabElement(/Terminal/)));
    expect(row.scrollLeft).toBe(20);
    room = 150;
    act(() => FakeResizeObserver.resize(row));
    expect(row.scrollLeft).toBe(260);
    unmount();
    expect(FakeResizeObserver.watches(row)).toBe(false);
  });

  it("keeps the tab in front in full view when it grows, unless a person scrolled it away", () => {
    const { row } = crowded();
    const last = tabElement(/Diagrams/);
    const grow = (width: number) => {
      vi.spyOn(last, "offsetWidth", "get").mockReturnValue(width);
      act(() => FakeResizeObserver.resize(last));
    };
    // A longer model name, say: its close button stays in reach.
    grow(140);
    expect(row.scrollLeft).toBe(200);
    row.scrollLeft = 20;
    grow(160);
    expect(row.scrollLeft).toBe(20);
  });

  it("stays where a person scrolled it when the tab in front, out of view at the left, grows", () => {
    const { row } = crowded();
    const second = screen.getByRole("tab", { name: "Terminal" });
    fireEvent.click(second);
    row.scrollLeft = 150;
    const tab = tabElement(/Terminal/);
    vi.spyOn(tab, "offsetWidth", "get").mockReturnValue(140);
    act(() => FakeResizeObserver.resize(tab));
    expect(row.scrollLeft).toBe(150);
  });

  it("turns a mouse wheel's up and down into sideways, and leaves a sideways swipe alone", () => {
    const { row } = crowded();
    row.scrollLeft = 50;
    fireEvent.wheel(row, { deltaY: 30, deltaX: 2 });
    expect(row.scrollLeft).toBe(80);
    fireEvent.wheel(row, { deltaY: 2, deltaX: 30 });
    expect(row.scrollLeft).toBe(80);
  });
});

it("says a tab's name in full when pointed at, in a workspace of one worktree too", () => {
  render(<Stage shown />);
  for (const kind of ["term", "browser", "draw"] as const) act(() => state().openTab(kind));
  for (const name of ["Terminal", "Browser", "Diagrams"]) {
    expect(screen.getByRole("tab", { name })).toHaveAttribute("title", name);
  }
});

describe("renaming a tab in the strip", () => {
  const term = () => state().panes[0]?.tabs.find((tab) => tab.kind === "term");

  it("double-click turns the title into a field; Enter keeps the name and hands the focus back", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    await userEvent.dblClick(screen.getByRole("tab", { name: "Terminal" }));
    const field = screen.getByRole("textbox", { name: /^Name for / });
    expect(field).toHaveFocus();
    await userEvent.type(field, "dev server{Enter}");
    expect(term()?.name).toBe("dev server");
    expect(screen.queryByRole("textbox", { name: /^Name for / })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "dev server" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Close dev server tab" })).toBeInTheDocument();
  });

  it("F2 renames the focused tab, whatever its kind's label; Escape cancels; empty clears", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    const agent = screen.getByRole("tab", { name: /Claude Code/ });
    agent.focus();
    await userEvent.keyboard("{F2}");
    // The strip draws the field in place of the kind's own label.
    expect(within(agent).queryByText("Claude Code")).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: /^Name for / }), "reviewer{Escape}");
    expect(state().panes[0]?.tabs[0]?.name).toBeUndefined();
    expect(within(agent).getByText("Claude Code")).toBeInTheDocument();

    act(() => state().renameTab(term()?.id ?? "", "mine"));
    screen.getByRole("tab", { name: "mine" }).focus();
    await userEvent.keyboard("{F2}");
    const field = screen.getByRole("textbox", { name: /^Name for / });
    expect(field).toHaveValue("mine");
    await userEvent.clear(field);
    await userEvent.keyboard("{Enter}");
    expect(term()?.name).toBeUndefined();
    expect(screen.getByRole("tab", { name: "Terminal" })).toBeInTheDocument();
  });

  it("typing a space or an arrow in the field does not show or leave the tab", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    await userEvent.dblClick(screen.getByRole("tab", { name: "Terminal" }));
    const field = screen.getByRole("textbox", { name: /^Name for / });
    await userEvent.type(field, "a b{ArrowLeft}");
    expect(field).toHaveFocus();
    expect(field).toHaveValue("a b");
  });

  it("a double-click on a control inside a kind's label is not a rename", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    await userEvent.dblClick(screen.getByRole("button", { name: "Change model" }));
    expect(screen.queryByRole("textbox", { name: /^Name for / })).not.toBeInTheDocument();
  });
});

describe("the new-tab menu", () => {
  it("opens from the +, lists the kinds, and opens the one picked in that pane", async () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    const add = screen.getByRole("button", { name: "New tab" });
    expect(add).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(add);
    expect(add).toHaveAttribute("aria-expanded", "true");
    const menu = within(screen.getByRole("menu", { name: "New tab" }));
    expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Agent",
      "Terminal",
      "Browser",
      "Editor",
      "Diagrams",
    ]);
    await userEvent.click(menu.getByRole("menuitem", { name: "Browser" }));
    expect(kinds()).toEqual([["agent", "term", "browser"]]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("works from the keyboard and closes on Escape or a press outside", async () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const add = screen.getByRole("button", { name: "New tab" });
    add.focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("menuitem", { name: "Agent" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Terminal" })).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: "Diagrams" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(add).toHaveFocus();

    await userEvent.click(add);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    const body = container.querySelector(".st-body");
    if (!body) throw new Error("no pane body");
    await userEvent.click(body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens another terminal each time, and jumps to the open tab of a shared-panel kind", async () => {
    render(<Stage shown />);
    // Diagrams is still one shared panel; a browser tab is a page of its own.
    act(() => state().openTab("draw"));
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    await userEvent.click(screen.getByRole("button", { name: "New tab" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Diagrams" }));
    expect(kinds()).toEqual([["agent", "draw"]]);
    expect(screen.getByRole("tab", { name: /Diagram/ })).toHaveAttribute("aria-selected", "true");
    for (const _ of [1, 2]) {
      await userEvent.click(screen.getByRole("button", { name: "New tab" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Browser" }));
    }
    expect(kinds()).toEqual([["agent", "draw", "browser", "browser"]]);

    for (const _ of [1, 2]) {
      await userEvent.click(screen.getByRole("button", { name: "New tab" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Terminal" }));
    }
    expect(kinds()).toEqual([["agent", "draw", "browser", "browser", "term", "term"]]);

    // An editor tab is one file: Editor opens another, which asks for a path.
    for (const _ of [1, 2]) {
      await userEvent.click(screen.getByRole("button", { name: "New tab" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Editor" }));
    }
    expect(kinds()).toEqual([
      ["agent", "draw", "browser", "browser", "term", "term", "editor", "editor"],
    ]);
  });

  it("shows the title a feature gave its tab, in the tab and on its close button", () => {
    render(<Stage shown />);
    act(() => state().openTab("browser"));
    act(() => state().updateTab(state().panes[0]?.tabs[1]?.id ?? "", { title: "localhost:3000" }));
    expect(screen.getByRole("tab", { name: "localhost:3000" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close localhost:3000 tab" })).toBeInTheDocument();
  });

  it("opens another agent tab for the selected workspace, however many are open", async () => {
    const workspace = (id: string, main: boolean) => ({
      id,
      branch: id,
      name: id,
      worktrees: [],
      path: id,
      harness: null,
      status: "idle" as const,
      main,
    });
    useWorkspace.setState({
      workspaces: [workspace("/repo", true), workspace("/repo-feature", false)],
      workspaceId: "/repo",
    });
    render(<Stage shown />);
    act(() => state().openTab("term"));
    await userEvent.click(screen.getByRole("button", { name: "New tab" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Agent" }));
    // Pinned to the selected workspace, so it starts as an empty conversation.
    expect(state().panes[0]?.tabs.map((tab) => [tab.kind, tab.ws ?? null])).toEqual([
      ["agent", null],
      ["term", null],
      ["agent", "/repo"],
    ]);
    expect(state().panes[0]?.active).toBe(state().panes[0]?.tabs[2]?.id);
    // Never a jump to an open one: Agent again is a third tab.
    await userEvent.click(screen.getByRole("button", { name: "New tab" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Agent" }));
    expect(state().panes[0]?.tabs.map((tab) => tab.kind)).toEqual([
      "agent",
      "term",
      "agent",
      "agent",
    ]);
  });
});

describe("split handles", () => {
  beforeEach(() => {
    act(() => state().setLayout("cols2"));
  });

  it("drag the split by as far as the pointer travels, clamped", () => {
    fakeLayout();
    const { container } = render(<Stage shown />);
    const handle = screen.getByRole("button", { name: "Resize columns" });
    const stage = container.querySelector(".st-stage");
    expect(Number.parseFloat(handle.style.left)).toBe(50);

    pointer(handle, "pointerdown", 500, 300);
    expect(stage).toHaveClass("st-dragging");
    expect(handle).toHaveClass("st-active");
    pointer(handle, "pointermove", 600, 310);
    expect(split(state().tree).ratio).toBeCloseTo(0.6);
    expect(state().layout).toBe("custom");
    expect(Number.parseFloat(handle.style.left)).toBeCloseTo(60);
    pointer(handle, "pointermove", 990, 300);
    expect(split(state().tree).ratio).toBe(0.8);
    pointer(handle, "pointerup", 990, 300);
    expect(handle).not.toHaveClass("st-active");
    // Released: further movement does nothing.
    pointer(handle, "pointermove", 300, 300);
    expect(split(state().tree).ratio).toBe(0.8);
  });

  it("only answer the main mouse button, and follow the pointer down between rows", () => {
    fakeLayout();
    const { container } = render(<Stage shown />);
    const columns = screen.getByRole("button", { name: "Resize columns" });
    pointer(columns, "pointerdown", 500, 300, 2);
    pointer(columns, "pointermove", 700, 300);
    expect(split(state().tree).ratio).toBe(0.5);
    expect(container.querySelector(".st-stage")).not.toHaveClass("st-dragging");

    act(() => state().setLayout("rows2"));
    const rows = screen.getByRole("button", { name: "Resize rows" });
    pointer(rows, "pointerdown", 500, 300);
    // 60 of the 600px down, however far sideways.
    pointer(rows, "pointermove", 900, 360);
    pointer(rows, "pointerup", 900, 360);
    expect(split(state().tree).ratio).toBeCloseTo(0.6);
  });

  it("move with the arrow keys along their axis", async () => {
    render(<Stage shown />);
    const handle = screen.getByRole("button", { name: "Resize columns" });
    handle.focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(split(state().tree).ratio).toBeCloseTo(0.54);
    await userEvent.keyboard("{ArrowLeft}");
    expect(split(state().tree).ratio).toBeCloseTo(0.52);
    await userEvent.keyboard("{ArrowUp}");
    expect(split(state().tree).ratio).toBeCloseTo(0.52);

    act(() => state().setLayout("rows2"));
    const rows = screen.getByRole("button", { name: "Resize rows" });
    rows.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(split(state().tree).ratio).toBeCloseTo(0.52);
  });

  it("is one per split", () => {
    const { container } = render(<Stage shown />);
    expect(container.querySelectorAll(".st-handle")).toHaveLength(1);
    act(() => state().setLayout("grid"));
    expect(container.querySelectorAll(".st-handle")).toHaveLength(3);
    act(() => state().setLayout("single"));
    expect(container.querySelectorAll(".st-handle")).toHaveLength(0);
  });
});

describe("dragging a tab", () => {
  beforeEach(() => {
    fakeLayout();
  });

  it("splits a pane, moves between panes and reorders without ever remounting a view", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    act(() => state().openTab("browser"));
    const before = views(container);
    // Something a remount would lose.
    fireEvent.change(screen.getByLabelText("term field"), { target: { value: "npm test" } });
    fireEvent.change(screen.getByLabelText("agent field"), { target: { value: "draft" } });

    // Onto the right edge of the body: the terminal opens in a new pane on the right.
    drag(/Terminal/, [
      [300, 300],
      [950, 300],
    ]);
    expect(kinds()).toEqual([["agent", "browser"], ["term"]]);
    expect(state().tree).toMatchObject({ type: "split", dir: "row", ratio: 0.5 });
    expect(container.querySelectorAll(".st-pane")).toHaveLength(2);
    expect(container.querySelectorAll(".st-handle")).toHaveLength(1);

    // Onto the bottom edge of the left pane: the browser opens under the agent.
    drag(/Browser/, [
      [200, 300],
      [250, 580],
    ]);
    expect(kinds()).toEqual([["agent"], ["term"], ["browser"]]);
    expect(split(state().tree).a).toMatchObject({ type: "split", dir: "col" });

    // Onto the left pane's strip: the terminal joins the agent, and its pane merges away.
    drag(/Terminal/, [
      [600, 100],
      [20, 20],
    ]);
    expect(kinds()).toEqual([["term", "agent"], ["browser"]]);
    expect(state().tree).toMatchObject({ type: "split", dir: "col" });

    // Into the middle of the other pane's body.
    drag(/Claude Code/, [
      [300, 100],
      [500, 450],
    ]);
    expect(kinds()).toEqual([["term"], ["browser", "agent"]]);

    // Along its own strip.
    drag(/Claude Code/, [
      [150, 320],
      [20, 320],
    ]);
    expect(kinds()).toEqual([["term"], ["agent", "browser"]]);

    const after = views(container);
    for (const kind of ["agent", "term", "browser"]) {
      expect(after[kind]).toBe(before[kind]);
      expect(after[kind]).toBeInTheDocument();
    }
    expect(Object.values(mounts)).toEqual([1, 1, 1]);
    expect(unmounts).toEqual({});
    expect(screen.getByLabelText("term field")).toHaveValue("npm test");
    expect(screen.getByLabelText("agent field")).toHaveValue("draft");
    // Each view sits in the body of the pane its tab is in now.
    for (const pane of state().panes) {
      const body = container.querySelector(`.st-pane[data-pane="${pane.id}"] > .st-body`);
      for (const tab of pane.tabs) {
        expect(container.querySelector(`.st-view[data-tab="${tab.id}"]`)?.parentElement).toBe(body);
      }
    }
  });

  it("shows a ghost of the tab, the drop zone over a body and the gap in a strip", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    act(() =>
      state().splitPane(state().panes[0]?.id ?? "", "right", state().panes[0]?.tabs[1]?.id ?? ""),
    );
    act(() => state().openTab("browser"));
    const stage = container.querySelector<HTMLElement>(".st-stage");
    const drop = container.querySelector<HTMLElement>(".st-drop");
    if (!stage || !drop) throw new Error("no stage");

    // Panes: agent on the left (0–500), terminal and browser on the right.
    drag(/Browser/, [[700, 300]], false);
    const ghost = container.querySelector<HTMLElement>(".st-ghost");
    expect(stage).toHaveClass("st-dnd");
    expect(ghost).toHaveAttribute("aria-hidden", "true");
    expect(ghost).toHaveTextContent("Browser");
    expect(ghost?.style.transform.replace(/\s/g, "")).toBe("translate(690px,290px)");
    expect(tabElement(/Browser/)).toHaveAttribute("data-src");
    // The ghost is not a second tab to assistive tech or to the drag itself.
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(ghost?.querySelector("[data-tab]")).toBeNull();

    // The middle of its own body is not a target.
    expect(drop).not.toHaveAttribute("data-on");
    // The left pane's right edge: the right half of that body.
    pointer(window, "pointermove", 480, 300);
    expect(drop).toHaveAttribute("data-on");
    expect(drop).toHaveAttribute("data-zone", "right");
    expect(drop.style.left).toBe("254px");
    expect(drop.style.top).toBe("44px");
    expect(drop.style.width).toBe("242px");
    expect(drop.style.height).toBe("552px");
    // Its middle: the whole body.
    pointer(window, "pointermove", 250, 300);
    expect(drop).toHaveAttribute("data-zone", "center");
    expect(drop.style.width).toBe("492px");

    // The left strip, before its only tab: the tab and the + part around the marker.
    pointer(window, "pointermove", 20, 20);
    expect(drop).not.toHaveAttribute("data-on");
    const agent = tabElement(/Claude Code/);
    const strip = agent.closest<HTMLElement>(".st-tabs");
    expect(agent.style.transform).toBe("translateX(18px)");
    expect(strip).toHaveAttribute("data-gap");
    expect(strip?.querySelector(".st-mark")).toHaveAttribute("data-on");
    expect(strip?.querySelector<HTMLElement>(".st-mark")?.style.left).toBe("8px");
    // The highlight stays under the shifted tab.
    expect(strip?.querySelector<HTMLElement>(".st-hl")?.style.left).toBe("18px");
    // After it.
    pointer(window, "pointermove", 300, 20);
    expect(agent.style.transform).toBe("");
    expect(strip?.querySelector<HTMLElement>(".st-mark")?.style.left).toBe("114px");

    pointer(window, "pointerup", 300, 20);
    expect(kinds()).toEqual([["agent", "browser"], ["term"]]);
    expect(stage).not.toHaveClass("st-dnd");
    expect(container.querySelector(".st-ghost")).toBeNull();
    expect(container.querySelector("[data-src]")).toBeNull();
    expect(container.querySelector("[data-shift]")).toBeNull();
    expect(container.querySelector(".st-mark[data-on]")).toBeNull();
    expect(strip).not.toHaveAttribute("data-gap");
  });

  it("carries a kind's own label in the ghost, without its controls becoming reachable", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    fireEvent.click(screen.getByRole("tab", { name: /Claude Code/ }));
    drag(/Claude Code/, [[400, 300]], false);
    expect(container.querySelector(".st-ghost")).toHaveTextContent("Claude Code");
    expect(screen.getAllByRole("button", { name: "Change model" })).toHaveLength(1);
    pointer(window, "pointerup", 400, 300);
    expect(screen.getByRole("button", { name: "Change model" })).toBeInTheDocument();
  });

  it("is cancelled by Escape, and by letting go over nothing", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const before = state();

    drag(/Terminal/, [[950, 300]], false);
    expect(container.querySelector(".st-ghost")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".st-ghost")).toBeNull();
    expect(container.querySelector(".st-stage")).not.toHaveClass("st-dnd");
    expect(container.querySelector(".st-drop")).not.toHaveAttribute("data-on");
    // The pointer is still down, but the drag is over.
    pointer(window, "pointermove", 950, 310);
    pointer(window, "pointerup", 950, 310);
    expect(state().panes).toBe(before.panes);
    expect(state().tree).toBe(before.tree);

    drag(/Terminal/, [[500, 300]]);
    expect(state().panes).toBe(before.panes);
    expect(container.querySelector(".st-ghost")).toBeNull();
    expect(tabElement(/Terminal/)).not.toHaveAttribute("data-src");
  });

  it("goes on when another key is pressed", () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    drag(/Terminal/, [[950, 300]], false);
    fireEvent.keyDown(window, { key: "Shift" });
    pointer(window, "pointerup", 950, 300);
    expect(kinds()).toEqual([["agent"], ["term"]]);
  });

  it("is cancelled when the system takes the pointer away", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    drag(/Terminal/, [[950, 300]], false);
    pointer(window, "pointercancel", 950, 300);
    expect(kinds()).toEqual([["agent", "term"]]);
    expect(container.querySelector(".st-ghost")).toBeNull();
  });

  it("starts only after the pointer has travelled, so a click still shows the tab", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const agent = screen.getByRole("tab", { name: /Claude Code/ });
    pointer(agent, "pointerdown", 10, 10);
    pointer(window, "pointermove", 12, 12);
    expect(container.querySelector(".st-ghost")).toBeNull();
    pointer(window, "pointerup", 12, 12);
    fireEvent.click(agent);
    expect(agent).toHaveAttribute("aria-selected", "true");
  });

  it("does not also show the tab with the click that ends the drag", () => {
    render(<Stage shown />);
    act(() => state().openTab("term"));
    const agent = screen.getByRole("tab", { name: /Claude Code/ });
    drag(/Claude Code/, [[500, 300]]);
    fireEvent.click(agent);
    expect(agent).toHaveAttribute("aria-selected", "false");
  });

  it("does not start from a tab's buttons, from another mouse button, or for a solo tab", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    pointer(screen.getByRole("button", { name: "Close Terminal tab" }), "pointerdown", 110, 10);
    pointer(window, "pointermove", 950, 300);
    expect(container.querySelector(".st-ghost")).toBeNull();
    pointer(window, "pointerup", 950, 300);

    pointer(screen.getByRole("tab", { name: "Terminal" }), "pointerdown", 110, 10, 1);
    pointer(window, "pointermove", 950, 300);
    expect(container.querySelector(".st-ghost")).toBeNull();
    pointer(window, "pointerup", 950, 300);
    expect(kinds()).toEqual([["agent", "term"]]);

    // A lone tab has a strip to press on only in theory; pressing it moves nothing.
    act(() => state().closeTab(state().panes[0]?.id ?? "", state().panes[0]?.tabs[1]?.id ?? ""));
    const lone = container.querySelector<HTMLElement>(".st-tab-main");
    if (!lone) throw new Error("no tab");
    pointer(lone, "pointerdown", 10, 10);
    pointer(window, "pointermove", 950, 300);
    expect(container.querySelector(".st-ghost")).toBeNull();
    pointer(window, "pointerup", 950, 300);
    expect(state().panes).toHaveLength(1);
  });

  it("ends with the stage", () => {
    const { container, unmount } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const before = state().panes;
    drag(/Terminal/, [[950, 300]], false);
    const ghost = container.querySelector(".st-ghost");
    unmount();
    expect(ghost?.isConnected).toBe(false);
    pointer(window, "pointerup", 950, 300);
    expect(state().panes).toBe(before);
  });
});

describe("with motion", () => {
  interface FakeAnimation {
    onfinish: (() => void) | null;
    oncancel: (() => void) | null;
    cancel: () => void;
    element: Element;
    frames: Keyframe[];
  }
  let animations: FakeAnimation[] = [];

  beforeEach(() => {
    animations = [];
    // jsdom has no Web Animations: with a stand-in the stage takes its animated paths.
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value(this: Element, frames: Keyframe[]) {
        const animation: FakeAnimation = {
          onfinish: null,
          oncancel: null,
          cancel: () => animation.oncancel?.(),
          element: this,
          frames,
        };
        animations.push(animation);
        return animation;
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, "animate");
    vi.useRealTimers();
  });

  const finish = (element: Element) => {
    act(() => {
      for (const animation of animations) if (animation.element === element) animation.onfinish?.();
    });
  };

  it("grows a new tab in, and a closed one out before it goes", () => {
    render(<Stage shown />);
    // The first tabs of a strip are simply there.
    expect(animations).toHaveLength(0);
    act(() => state().openTab("term"));
    const terminal = tabElement(/Terminal/);
    expect(animations.map((animation) => animation.element)).toEqual([terminal]);
    expect(animations[0]?.frames[0]).toMatchObject({ width: "0px", opacity: 0 });
    expect(terminal).toHaveAttribute("data-anim");
    finish(terminal);
    expect(terminal).not.toHaveAttribute("data-anim");

    act(() => state().openTab("browser"));
    const pane = state().panes[0];
    act(() => state().closeTab(pane?.id ?? "", pane?.tabs[1]?.id ?? ""));
    // Still drawn, between its neighbours, but out of reach.
    expect(terminal).toBeInTheDocument();
    expect(terminal).toHaveAttribute("data-leaving");
    expect(terminal).toHaveAttribute("aria-hidden", "true");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(animations[animations.length - 1]?.frames[1]).toMatchObject({ width: "0px" });
    finish(terminal);
    expect(terminal).not.toBeInTheDocument();
  });

  /** Where the ghost is drawn, as [x, y]. */
  const ghostAt = (ghost: HTMLElement) =>
    (ghost.style.transform.match(/-?[\d.]+(?=px)/g) ?? []).map(Number);

  it("flies the ghost to where the dropped tab went, then takes it away", () => {
    vi.useFakeTimers();
    fakeLayout();
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    drag(/Terminal/, [[950, 300]]);
    expect(kinds()).toEqual([["agent"], ["term"]]);
    const ghost = container.querySelector<HTMLElement>(".st-ghost");
    if (!ghost) throw new Error("no ghost");
    expect(ghost).toHaveClass("st-landing");
    // Let go at 940,290; the tab's new slot is at 500,0.
    act(() => vi.advanceTimersByTime(200));
    const [x = 0, y = 0] = ghostAt(ghost);
    expect(x).toBeGreaterThanOrEqual(500);
    expect(x).toBeLessThan(560);
    expect(y).toBeLessThan(40);
    act(() => vi.advanceTimersByTime(500));
    expect(ghost.isConnected).toBe(false);
  });

  it("flies the ghost home when the drag is cancelled, and the tab grows back there", () => {
    vi.useFakeTimers();
    fakeLayout();
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const terminal = tabElement(/Terminal/);
    finish(terminal);
    drag(/Terminal/, [[950, 300]], false);
    // The slot it left is closed up while it is away.
    expect(animations[animations.length - 1]?.element).toBe(terminal);
    expect(animations[animations.length - 1]?.frames[1]).toMatchObject({ width: "0px" });
    act(() => void fireEvent.keyDown(window, { key: "Escape" }));
    expect(terminal).not.toHaveAttribute("data-src");
    expect(animations[animations.length - 1]?.frames[0]).toMatchObject({ width: "0px" });
    finish(terminal);
    expect(terminal).not.toHaveAttribute("data-anim");
    const ghost = container.querySelector<HTMLElement>(".st-ghost");
    act(() => vi.advanceTimersByTime(200));
    expect(ghostAt(ghost as HTMLElement)[0]).toBeLessThan(200);
    act(() => vi.advanceTimersByTime(500));
    expect(ghost?.isConnected).toBe(false);
  });

  it("takes the ghost away when the tab closes before it has landed", () => {
    vi.useFakeTimers();
    fakeLayout();
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    drag(/Terminal/, [[950, 300]]);
    const right = state().panes[1];
    act(() => state().closeTab(right?.id ?? "", right?.tabs[0]?.id ?? ""));
    act(() => vi.advanceTimersByTime(50));
    expect(container.querySelector(".st-ghost")).toHaveClass("st-gone");
    act(() => vi.advanceTimersByTime(200));
    expect(container.querySelector(".st-ghost")).toBeNull();
  });

  it("fades a pane out where it was when its last tab closes", () => {
    vi.useFakeTimers();
    const { container } = render(<Stage shown />);
    act(() => state().setLayout("cols2"));
    const right = state().panes[1];
    const element = container.querySelector(`.st-pane[data-pane="${right?.id}"]`);
    const host = container.querySelector(`.st-view[data-tab="${right?.tabs[0]?.id}"]`);
    expect(host?.parentElement?.parentElement).toBe(element);

    act(() => state().closeTab(right?.id ?? "", right?.tabs[0]?.id ?? ""));
    expect(state().panes).toHaveLength(1);
    expect(element).toBeInTheDocument();
    expect(element).toHaveClass("st-leaving");
    expect(element).toHaveAttribute("aria-hidden", "true");
    expect(Number.parseFloat((element as HTMLElement).style.left)).toBe(50);
    // The pane that stays takes the stage at once (and glides there).
    expect(container.querySelector(".st-pane:not(.st-leaving)")).toHaveClass("st-solo");
    // The closed tab's view is gone with the tab.
    expect(host).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(250));
    expect(element).not.toBeInTheDocument();
    expect(container.querySelectorAll(".st-pane")).toHaveLength(1);
  });

  it("keeps a moved tab's view in its new pane while the old pane fades", () => {
    vi.useFakeTimers();
    const { container } = render(<Stage shown />);
    act(() => state().setLayout("cols2"));
    const [left, right] = state().panes;
    const moved = right?.tabs[0];
    const host = container.querySelector(`.st-view[data-tab="${moved?.id}"]`);

    act(() => state().moveTab(moved?.id ?? "", left?.id ?? ""));
    expect(container.querySelectorAll(".st-pane.st-leaving")).toHaveLength(1);
    const body = container.querySelector(`.st-pane[data-pane="${left?.id}"] > .st-body`);
    expect(host?.parentElement).toBe(body);
    expect(host).toHaveClass("st-on");
    expect(mounts[moved?.id ?? ""]).toBe(1);

    act(() => vi.advanceTimersByTime(250));
    expect(container.querySelectorAll(".st-pane")).toHaveLength(1);
    expect(host?.parentElement).toBe(body);
    expect(unmounts).toEqual({});
  });
});

describe("a stage per workspace", () => {
  const tree = (path: string, branch: string, main = false) => ({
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
  const APP = {
    repo: { id: "r1", path: "/code/app", name: "app" },
    worktrees: [tree("/code/app", "main", true), tree("/code/app-login", "feat/login")],
    error: null,
  };
  const live = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLElement>(".st-panes:not(.st-parked) .st-view"));

  beforeEach(() => {
    fakeLayout();
    useShell.setState({ activeWorktree: null });
    act(() => {
      state().syncDaemon([APP], []);
      state().openRepo("r1");
    });
  });

  afterEach(() => {
    act(() => useShell.setState({ activeWorktree: null }));
  });

  it("shows the selected workspace's tabs only, and keeps the others' views mounted and hidden", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term", { fresh: true }));
    const term = state().panes[0]?.tabs[1]?.id ?? "";
    fireEvent.change(screen.getByLabelText("term field"), { target: { value: "npm test" } });
    const host = container.querySelector<HTMLElement>(`.st-view[data-tab="${term}"]`);
    const body = host?.parentElement;

    act(() => state().selectWorkspace("/code/app-login"));
    // The workspace starts with its agent view: nothing of main's is on screen.
    expect(live(container).map((view) => view.dataset.kind)).toEqual(["agent"]);
    expect(screen.queryByRole("tab", { name: /Terminal/ })).toBeNull();
    expect(container.querySelectorAll(".st-panes")).toHaveLength(2);
    const parked = container.querySelector<HTMLElement>(".st-panes.st-parked");
    expect(parked).toHaveAttribute("inert");
    expect(parked).toHaveAttribute("aria-hidden", "true");

    // Main's terminal is still mounted, where it was, hidden and told so.
    expect(container.querySelector(`.st-view[data-tab="${term}"]`)).toBe(host);
    expect(host?.parentElement).toBe(body);
    expect(host).toHaveAttribute("aria-hidden", "true");
    expect(host).not.toHaveClass("st-on");
    expect(within(host as HTMLElement).getByTestId("view-term")).toHaveAttribute(
      "data-visible",
      "false",
    );
    expect(mounts[term]).toBe(1);
    expect(unmounts[term]).toBeUndefined();

    act(() => state().selectWorkspace("/code/app"));
    expect(container.querySelector(`.st-view[data-tab="${term}"]`)).toBe(host);
    expect(host?.parentElement).toBe(body);
    expect(host).toHaveClass("st-on");
    expect(screen.getByLabelText("term field")).toHaveValue("npm test");
    expect(within(host as HTMLElement).getByTestId("view-term")).toHaveAttribute(
      "data-visible",
      "true",
    );
    expect(mounts[term]).toBe(1);
    expect(unmounts[term]).toBeUndefined();
  });

  it("a parked pane keeps its place and its strip's room, without a tab strip to press", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term", { fresh: true }));
    act(() => state().setLayout("cols2"));
    const before = Array.from(container.querySelectorAll<HTMLElement>(".st-pane")).map(
      (pane) => pane.style.cssText,
    );
    act(() => state().selectWorkspace("/code/app-login"));
    const parked = Array.from(
      container.querySelectorAll<HTMLElement>(".st-panes.st-parked .st-pane"),
    );
    expect(parked.map((pane) => pane.style.cssText)).toEqual(before);
    for (const pane of parked) {
      expect(pane.querySelector(".st-strip")).not.toBeNull();
      expect(pane.querySelector("[role='tablist']")).toBeNull();
      expect(pane).not.toHaveClass("st-leaving");
    }
    // The split handle is the shown stage's, which has no split.
    expect(container.querySelectorAll(".st-handle")).toHaveLength(0);
    expect(container.querySelectorAll(".st-pane.st-focused")).toHaveLength(1);
  });

  it("drops a view only when its tab closes or its workspace goes", () => {
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term", { fresh: true }));
    const pane = state().panes[0]?.id ?? "";
    const term = state().panes[0]?.tabs[1]?.id ?? "";
    act(() => state().selectWorkspace("/code/app-login"));
    act(() => state().closeTab(pane, term));
    expect(container.querySelector(`.st-view[data-tab="${term}"]`)).toBeNull();
    expect(unmounts[term]).toBe(1);

    const agent = state().parked["/code/app"]?.panes[0]?.tabs[0]?.id ?? "";
    expect(container.querySelector(`.st-view[data-tab="${agent}"]`)).not.toBeNull();
    act(() =>
      state().syncDaemon([{ ...APP, worktrees: APP.worktrees.filter((item) => !item.main) }], null),
    );
    expect(container.querySelector(`.st-view[data-tab="${agent}"]`)).toBeNull();
    expect(container.querySelectorAll(".st-panes")).toHaveLength(1);
  });

  it("keeps a draft's layer and views in place when the draft gets its worktree", () => {
    const { container } = render(<Stage shown />);
    act(() => {
      state().newDraft();
    });
    act(() => state().openTab("term", { fresh: true }));
    const term = state().panes[0]?.tabs[1]?.id ?? "";
    const layer = container.querySelector(".st-panes:not(.st-parked)");
    const host = container.querySelector<HTMLElement>(`.st-view[data-tab="${term}"]`);
    const body = host?.parentElement;
    const CART = { ...APP, worktrees: [...APP.worktrees, tree("/code/app-cart", "fix/cart")] };
    act(() => state().syncDaemon([CART], []));
    act(() => {
      state().resolveDraft("draft:1", "/code/app-cart");
    });
    expect(state().workspaceId).toBe("/code/app-cart");
    expect(container.querySelector(".st-panes:not(.st-parked)")).toBe(layer);
    expect(container.querySelector(`.st-view[data-tab="${term}"]`)).toBe(host);
    expect(host?.parentElement).toBe(body);
    expect(body?.isConnected).toBe(true);
    expect(mounts[term]).toBe(1);

    // Parked and back: still the same layer.
    act(() => state().selectWorkspace("/code/app"));
    act(() => state().selectWorkspace("/code/app-cart"));
    expect(container.querySelector(".st-panes:not(.st-parked)")).toBe(layer);
    expect(host?.parentElement).toBe(body);
  });

  it("drags tabs within the shown stage only", () => {
    render(<Stage shown />);
    act(() => state().openTab("term", { fresh: true }));
    act(() => state().selectWorkspace("/code/app-login"));
    act(() => state().openTab("browser", { fresh: true }));
    const parked = state().parked;
    drag(/Browser/, [
      [300, 300],
      [950, 300],
    ]);
    expect(kinds()).toEqual([["agent"], ["browser"]]);
    expect(state().parked).toBe(parked);
  });
});

describe("dragging a tab onto a workspace's row in the sidebar", () => {
  const listed = (path: string, branch: string, group: string, main = false) => ({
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

  /** A repository with two workspaces, and the sidebar's rows for them left of the stage. */
  function withSidebar() {
    state().syncDaemon(
      [
        {
          repo: { id: "r1", path: "/code/app", name: "app" },
          worktrees: [
            listed("/code/app", "main", "main:r1", true),
            listed("/code/app-b", "bravo", "ws_b"),
          ],
          error: null,
          workspaces: [
            { id: "main:r1", name: null, worktrees: ["/code/app"], created_ms: 1 },
            { id: "ws_b", name: null, worktrees: ["/code/app-b"], created_ms: 2 },
          ],
        },
      ],
      [],
    );
    state().openRepo("r1");
    const box = (top: number, height: number) => () =>
      ({ left: -264, right: -8, top, bottom: top + height, width: 256, height }) as DOMRect;
    const list = document.createElement("ul");
    list.className = "sb-ws-list";
    list.getBoundingClientRect = box(0, 600);
    for (const [index, id] of ["main:r1", "ws_b"].entries()) {
      const row = document.createElement("li");
      row.className = "sb-ws";
      row.dataset.ws = id;
      row.getBoundingClientRect = box(index * 40, 40);
      list.append(row);
    }
    document.body.append(list);
    return list;
  }

  afterEach(() => {
    document.querySelector(".sb-ws-list")?.remove();
    document.querySelector("body > .st-ghost")?.remove();
  });

  it("moves the tab into that workspace, and keeps the selection", () => {
    fakeLayout();
    const list = withSidebar();
    const { container } = render(<Stage shown />);
    act(() => state().openTab("term"));
    const terminal = state().panes[0]?.tabs.find((tab) => tab.kind === "term");
    const mounted = { ...mounts };

    drag(
      /Terminal/,
      [
        [400, 300],
        [-100, 60],
      ],
      false,
    );
    const row = list.querySelector('[data-ws="ws_b"]');
    expect(row).toHaveAttribute("data-drop", "into");
    // Past the stage's edge the ghost is the window's, where the pointer is.
    const ghost = document.querySelector<HTMLElement>("body > .st-ghost");
    expect(ghost).toHaveClass("st-ghost-out");
    expect(container.querySelector(".st-drop")).not.toHaveAttribute("data-on");
    // Its own workspace takes nothing.
    pointer(window, "pointermove", -100, 20);
    expect(list.querySelector("[data-drop]")).toBeNull();
    pointer(window, "pointermove", -100, 60);
    pointer(window, "pointerup", -100, 60);

    expect(row).not.toHaveAttribute("data-drop");
    expect(state().workspaceId).toBe("main:r1");
    expect(kinds()).toEqual([["agent"]]);
    expect(state().parked.ws_b?.panes.flatMap((pane) => pane.tabs.map((tab) => tab.id))).toEqual([
      terminal?.id,
    ]);
    // It works on where it did, and its view was not mounted again.
    expect(state().parked.ws_b?.panes[0]?.tabs[0]?.wt).toBe("/code/app");
    expect(mounts).toEqual(mounted);
    expect(container.querySelector(".st-stage")).not.toHaveClass("st-dnd");
  });

  it("does not take an agent's tab", () => {
    fakeLayout();
    const list = withSidebar();
    render(<Stage shown />);
    act(() => state().openTab("term"));
    drag(
      /Claude Code/,
      [
        [400, 300],
        [-100, 60],
      ],
      false,
    );
    expect(list.querySelector("[data-drop]")).toBeNull();
    pointer(window, "pointerup", -100, 60);
    expect(kinds()).toEqual([["agent", "term"]]);
    expect(state().parked.ws_b).toBeUndefined();
  });
});
