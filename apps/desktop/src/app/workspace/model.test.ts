import { describe, expect, it } from "vitest";
import {
  activateTab,
  activeTab,
  adoptTabs,
  closedTabOf,
  closeTab,
  cyclePane,
  cycleTab,
  focusedTab,
  focusPane,
  initialPanes,
  isSolo,
  KIND_FEATURE,
  kindOfFeature,
  LAYOUT_IDS,
  LAYOUT_PANES,
  moveTab,
  nameTab,
  openTab,
  type PaneState,
  paneRects,
  patchTab,
  pinWorktree,
  reopenTab,
  sanitizePanes,
  setLayout,
  setSplitRatio,
  setTabDirty,
  splitPane,
  stageOfTabs,
  TAB_KINDS,
  tabTitle,
  treePanes,
  treeSplits,
} from "./model";

const kinds = (state: PaneState) => state.panes.map((pane) => pane.tabs.map((tab) => tab.kind));

describe("the split tree", () => {
  it("gives every preset as many panes as it holds, tiling the stage", () => {
    for (const layout of LAYOUT_IDS) {
      const state = setLayout(initialPanes(), layout);
      expect(state.layout).toBe(layout);
      expect(state.panes).toHaveLength(LAYOUT_PANES[layout]);
      expect(treePanes(state.tree)).toEqual(state.panes.map((pane) => pane.id));
      const rects = Object.values(paneRects(state.tree));
      expect(rects).toHaveLength(LAYOUT_PANES[layout]);
      expect(rects.reduce((sum, rect) => sum + rect.w * rect.h, 0)).toBeCloseTo(1);
    }
  });

  it("places one left and two right as the mock has them", () => {
    const state = setLayout(initialPanes(), "left1right2");
    const [a, b, c] = state.panes.map((pane) => paneRects(state.tree)[pane.id]);
    expect(a).toEqual({ x: 0, y: 0, w: 0.5, h: 1 });
    expect(b).toEqual({ x: 0.5, y: 0, w: 0.5, h: 0.5 });
    expect(c).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
    expect(treeSplits(state.tree).map((split) => [split.dir, split.rect])).toEqual([
      ["row", { x: 0, y: 0, w: 1, h: 1 }],
      ["col", { x: 0.5, y: 0, w: 0.5, h: 1 }],
    ]);
  });

  it("moves a divider within 0.2–0.8, which makes the layout custom", () => {
    const state = setLayout(initialPanes(), "cols2");
    const split = treeSplits(state.tree)[0];
    if (!split) throw new Error("expected a split");
    const moved = setSplitRatio(state, split.id, 0.95);
    expect(moved.layout).toBe("custom");
    expect(paneRects(moved.tree)[moved.panes[0]?.id ?? ""]?.w).toBeCloseTo(0.8);
    expect(setSplitRatio(moved, split.id, 0.8)).toBe(moved);
    expect(setSplitRatio(moved, "nope", 0.3)).toBe(moved);
  });

  it("splits a pane on any side with a tab dragged out of it", () => {
    const start = openTab(initialPanes(), "term");
    const pane = start.panes[0];
    const term = pane?.tabs[1];
    if (!pane || !term) throw new Error("expected two tabs");

    const right = splitPane(start, pane.id, "right", term.id);
    expect(kinds(right)).toEqual([["agent"], ["term"]]);
    expect(right.layout).toBe("custom");
    expect(right.focusedPane).toBe(right.panes[1]?.id);
    expect(paneRects(right.tree)[right.panes[1]?.id ?? ""]).toEqual({ x: 0.5, y: 0, w: 0.5, h: 1 });

    const top = splitPane(start, pane.id, "top", term.id);
    expect(paneRects(top.tree)[top.panes[1]?.id ?? ""]).toEqual({ x: 0, y: 0, w: 1, h: 0.5 });

    // A pane's only tab cannot split its own pane.
    expect(splitPane(right, right.panes[1]?.id ?? "", "left", term.id)).toBe(right);
  });

  it("drops the source pane when its last tab splits another, and the sibling takes the space", () => {
    const grid = setLayout(initialPanes(), "grid");
    const [agent, term, browser, draw] = grid.panes;
    const moving = draw?.tabs[0];
    if (!agent || !term || !browser || !draw || !moving) throw new Error("expected four panes");
    const next = splitPane(grid, agent.id, "left", moving.id);
    expect(next.panes).toHaveLength(4);
    expect(next.panes.some((pane) => pane.id === draw.id)).toBe(false);
    const rects = paneRects(next.tree);
    // The browser pane, which shared a column with the pane that left, has the whole column.
    expect(rects[browser.id]).toEqual({ x: 0.5, y: 0, w: 0.5, h: 1 });
    expect(rects[next.focusedPane]).toEqual({ x: 0, y: 0, w: 0.25, h: 0.5 });
    expect(treePanes(next.tree).sort()).toEqual(next.panes.map((pane) => pane.id).sort());
  });
});

describe("tabs", () => {
  it("starts solo: one pane with one agent tab that follows the selected workspace", () => {
    const state = initialPanes();
    expect(kinds(state)).toEqual([["agent"]]);
    expect(state.panes[0]?.tabs[0]?.ws).toBeNull();
    expect(isSolo(state)).toBe(true);
    expect(state.focusedPane).toBe(state.panes[0]?.id);
  });

  it("opens a tab in the focused pane and shows it", () => {
    const state = openTab(initialPanes(), "term");
    expect(kinds(state)).toEqual([["agent", "term"]]);
    expect(focusedTab(state)?.kind).toBe("term");
    expect(isSolo(state)).toBe(false);
  });

  it("jumps to an open tab instead of opening the same thing twice", () => {
    let state = openTab(initialPanes(), "term");
    state = openTab(state, "agent");
    expect(kinds(state)).toEqual([["agent", "term"]]);
    expect(focusedTab(state)?.kind).toBe("agent");
    // A different terminal, or an agent pinned to another workspace, is another tab.
    state = openTab(state, "term", { ref: "t2" });
    state = openTab(state, "agent", { ws: "/repo/feature" });
    expect(kinds(state)).toEqual([["agent", "term", "term", "agent"]]);
    expect(openTab(state, "term", { ref: "t2" })).toEqual({
      ...state,
      panes: [{ ...state.panes[0], active: state.panes[0]?.tabs[2]?.id }],
    });
    // Unless a new one is asked for outright.
    expect(kinds(openTab(state, "draw", { fresh: true }))[0]).toHaveLength(5);
  });

  it("activating a tab focuses its pane; unknown ids change nothing", () => {
    const state = setLayout(initialPanes(), "cols2");
    const [left, right] = state.panes;
    if (!left || !right) throw new Error("expected two panes");
    expect(state.focusedPane).toBe(left.id);
    const next = activateTab(state, right.id, right.active);
    expect(next.focusedPane).toBe(right.id);
    expect(activateTab(next, right.id, "nope")).toBe(next);
    expect(activateTab(next, right.id, right.active)).toBe(next);
  });

  it("closing the visible tab shows the one before it", () => {
    let state = openTab(openTab(initialPanes(), "term"), "browser");
    const pane = state.panes[0];
    if (!pane) throw new Error("expected a pane");
    state = closeTab(state, pane.id, pane.active);
    expect(kinds(state)).toEqual([["agent", "term"]]);
    expect(focusedTab(state)?.kind).toBe("term");
  });

  it("closing a pane's last tab drops the pane; its sibling takes the space", () => {
    let state = setLayout(initialPanes(), "left1right2");
    expect(kinds(state)).toEqual([["agent"], ["term"], ["browser"]]);
    const last = state.panes[2];
    if (!last) throw new Error("expected three panes");
    state = activateTab(state, last.id, last.active);
    state = closeTab(state, last.id, last.active);
    // Its sibling, the terminal, takes the whole right column.
    expect(state.layout).toBe("custom");
    expect(kinds(state)).toEqual([["agent"], ["term"]]);
    expect(paneRects(state.tree)[state.panes[1]?.id ?? ""]).toEqual({ x: 0.5, y: 0, w: 0.5, h: 1 });
    expect(state.focusedPane).toBe(state.panes[0]?.id);
  });

  it("is never empty: the last tab of the last pane becomes an agent tab", () => {
    let state = openTab(initialPanes(), "term");
    const pane = state.panes[0];
    if (!pane) throw new Error("expected a pane");
    for (const tab of pane.tabs) state = closeTab(state, pane.id, tab.id);
    expect(kinds(state)).toEqual([["agent"]]);
    expect(activeTab(state.panes[0] as never)).toBeDefined();
  });

  it("replaces a closed last agent tab with one pinned to the workspace: an empty chat", () => {
    const state = initialPanes();
    const pane = state.panes[0];
    if (!pane) throw new Error("expected a pane");
    const next = closeTab(state, pane.id, pane.active, "/code/app");
    const tab = next.panes[0]?.tabs[0];
    expect(tab).toMatchObject({ kind: "agent", ws: "/code/app" });
    expect(tab?.id).not.toBe(pane.active);
    // Another kind of last tab gives way to the workspace's agent as it is.
    const term = openTab(closeTab(state, pane.id, pane.active), "term");
    const only = term.panes[0];
    if (!only) throw new Error("expected a pane");
    let after = term;
    for (const each of only.tabs) {
      if (each.kind === "agent") after = closeTab(after, only.id, each.id, "/code/app");
    }
    const last = after.panes[0]?.tabs[0];
    if (!last) throw new Error("expected a tab");
    after = closeTab(after, only.id, last.id, "/code/app");
    expect(after.panes[0]?.tabs[0]).toMatchObject({ kind: "agent", ws: null });
  });

  it("moves a tab to another pane, keeping its id, and drops a pane left empty", () => {
    let state = setLayout(initialPanes(), "cols2");
    const [left, right] = state.panes;
    const moved = right?.tabs[0];
    if (!left || !right || !moved) throw new Error("expected two panes");
    state = moveTab(state, moved.id, left.id, 0);
    expect(state.layout).toBe("single");
    expect(state.panes[0]?.tabs.map((tab) => tab.id)).toEqual([moved.id, left.tabs[0]?.id]);
    expect(state.panes[0]?.active).toBe(moved.id);
    // Within a pane it reorders.
    state = moveTab(state, moved.id, left.id);
    expect(state.panes[0]?.tabs.map((tab) => tab.kind)).toEqual(["agent", "term"]);
  });
});

describe("reordering a tab in its own pane", () => {
  it("keeps the visible tab, and changes nothing when the tab ends up where it was", () => {
    let state = openTab(initialPanes(), "term");
    state = openTab(state, "browser");
    const pane = state.panes[0];
    const [agent, term, browser] = pane?.tabs ?? [];
    if (!pane || !agent || !term || !browser) throw new Error("expected three tabs");
    expect(pane.active).toBe(browser.id);

    const moved = moveTab(state, agent.id, pane.id, 1);
    expect(moved.panes[0]?.tabs.map((tab) => tab.id)).toEqual([term.id, agent.id, browser.id]);
    expect(moved.panes[0]?.active).toBe(browser.id);
    expect(moved.tree).toBe(state.tree);
    expect(moved.layout).toBe(state.layout);

    expect(moveTab(state, agent.id, pane.id, 0)).toBe(state);
    expect(moveTab(state, browser.id, pane.id)).toBe(state);
    // Out of range is the nearest end.
    expect(moveTab(state, agent.id, pane.id, 99).panes[0]?.tabs[2]?.id).toBe(agent.id);
    expect(moveTab(state, browser.id, pane.id, -3).panes[0]?.tabs[0]?.id).toBe(browser.id);
  });

  it("focuses the pane", () => {
    let state = setLayout(initialPanes(), "cols2");
    const right = state.panes[1];
    if (!right) throw new Error("expected two panes");
    state = openTab(state, "browser", { paneId: right.id });
    state = focusPane(state, state.panes[0]?.id ?? "");
    const tab = state.panes[1]?.tabs[1];
    const next = moveTab(state, tab?.id ?? "", right.id, 0);
    expect(next.focusedPane).toBe(right.id);
    expect(next.panes[1]?.tabs[0]?.id).toBe(tab?.id);
  });
});

describe("unsaved changes", () => {
  it("are marked on the tab and cleared again", () => {
    const state = openTab(initialPanes(), "editor", { ref: "a.ts" });
    const tab = state.panes[0]?.tabs[1];
    if (!tab) throw new Error("expected an editor tab");
    const dirty = setTabDirty(state, tab.id, true);
    expect(dirty.panes[0]?.tabs[1]).toEqual({ ...tab, dirty: true });
    expect(setTabDirty(dirty, tab.id, true)).toBe(dirty);
    const clean = setTabDirty(dirty, tab.id, false);
    expect(clean.panes[0]?.tabs[1]).toEqual(tab);
    expect(setTabDirty(clean, tab.id, false)).toBe(clean);
    expect(setTabDirty(state, "nope", true)).toBe(state);
  });

  it("are not remembered across launches", () => {
    const state = openTab(initialPanes(), "editor", { ref: "a.ts" });
    const dirty = setTabDirty(state, state.panes[0]?.tabs[1]?.id ?? "", true);
    const restored = sanitizePanes(JSON.parse(JSON.stringify(dirty)));
    expect(restored?.panes[0]?.tabs[1]).toEqual({ ...state.panes[0]?.tabs[1] });
  });
});

describe("changing the layout", () => {
  it("adds panes, each with a tool that is not on screen yet", () => {
    const state = setLayout(initialPanes(), "grid");
    expect(kinds(state)).toEqual([["agent"], ["term"], ["browser"], ["draw"]]);
  });

  it("adds a new agent tab of the workspace once the tools are on screen", () => {
    let state = initialPanes();
    for (const kind of ["term", "browser", "draw"] as const) state = openTab(state, kind);
    state = setLayout(state, "cols2", { workspaceId: "/repo" });
    expect(state.panes[1]?.tabs).toMatchObject([{ kind: "agent", ws: "/repo" }]);
  });

  it("merges the extra panes' tabs into the last pane kept, losing none", () => {
    const grid = setLayout(initialPanes(), "grid");
    const ids = grid.panes.flatMap((pane) => pane.tabs.map((tab) => tab.id));
    const two = setLayout(grid, "rows2");
    expect(kinds(two)).toEqual([["agent"], ["term", "browser", "draw"]]);
    expect(two.panes.flatMap((pane) => pane.tabs.map((tab) => tab.id))).toEqual(ids);
    const one = setLayout({ ...two, focusedPane: two.panes[1]?.id ?? "" }, "single");
    expect(kinds(one)).toEqual([["agent", "term", "browser", "draw"]]);
    expect(one.focusedPane).toBe(one.panes[0]?.id);
  });
});

describe("stored pane state", () => {
  it("round-trips what the store saves", () => {
    const state = setLayout(openTab(initialPanes(), "editor", { ref: "src/a.ts" }), "cols2");
    expect(sanitizePanes(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it("drops what it does not understand and repairs the rest", () => {
    expect(sanitizePanes(null)).toBeNull();
    expect(sanitizePanes({ panes: [{ id: "p", tabs: [{ id: "t", kind: "nope" }] }] })).toBeNull();
    const repaired = sanitizePanes({
      layout: "grid",
      focusedPane: "gone",
      panes: [
        {
          id: "p1",
          active: "gone",
          tabs: [
            { id: "t1", kind: "term" },
            { id: "t1", kind: "term" },
          ],
        },
        { id: "p2", active: "t2", tabs: [{ id: "t2", kind: "agent", ws: 7 }] },
      ],
    });
    expect(repaired).toEqual({
      layout: "cols2",
      tree: {
        type: "split",
        id: expect.any(String),
        dir: "row",
        ratio: 0.5,
        a: { type: "pane", id: "p1" },
        b: { type: "pane", id: "p2" },
      },
      focusedPane: "p1",
      panes: [
        { id: "p1", active: "t1", tabs: [{ id: "t1", kind: "term" }] },
        { id: "p2", active: "t2", tabs: [{ id: "t2", kind: "agent", ws: null }] },
      ],
    });
  });
});

describe("a stored tree", () => {
  it("is kept when it holds exactly the stored panes, with its ratios clamped", () => {
    const stored = JSON.parse(JSON.stringify(setLayout(initialPanes(), "cols2")));
    stored.tree.ratio = 7;
    stored.layout = "custom";
    const read = sanitizePanes(stored);
    expect(read?.layout).toBe("custom");
    expect(read?.tree).toMatchObject({ type: "split", dir: "row", ratio: 0.8 });
  });

  it("is rebuilt when it names a pane that is not there", () => {
    const stored = JSON.parse(JSON.stringify(setLayout(initialPanes(), "cols2")));
    stored.tree.b.id = "ghost";
    const read = sanitizePanes(stored);
    expect(read?.panes).toHaveLength(2);
    expect(treePanes(read?.tree as never)).toEqual(read?.panes.map((pane) => pane.id));
  });
});

describe("tab kinds and features", () => {
  it("maps each kind to one feature and back", () => {
    for (const kind of TAB_KINDS) expect(kindOfFeature(KIND_FEATURE[kind])).toBe(kind);
    expect(kindOfFeature("network")).toBeUndefined();
  });
});

describe("stepping through tabs and panes", () => {
  const three = () => {
    let state = initialPanes();
    state = openTab(state, "term", { fresh: true });
    state = openTab(state, "browser", { fresh: true });
    return state;
  };
  const front = (state: PaneState) => focusedTab(state)?.kind;

  it("shows the next and the previous tab of the focused pane, wrapping", () => {
    let state = three();
    expect(front(state)).toBe("browser");
    state = cycleTab(state, 1);
    expect(front(state)).toBe("agent");
    state = cycleTab(state, 1);
    expect(front(state)).toBe("term");
    state = cycleTab(state, -1);
    state = cycleTab(state, -1);
    expect(front(state)).toBe("browser");
  });

  it("stays in the focused pane, and changes nothing for a pane with one tab", () => {
    const split = splitPane(three(), three().panes[0]?.id ?? "", "right", "");
    expect(split.panes).toHaveLength(1);
    const base = three();
    const moved = splitPane(base, base.panes[0]?.id ?? "", "right", focusedTab(base)?.id ?? "");
    const [left, right] = moved.panes;
    expect(moved.focusedPane).toBe(right?.id);
    expect(cycleTab(moved, 1)).toBe(moved);
    const back = cycleTab(focusPane(moved, left?.id ?? ""), 1);
    expect(back.panes[1]).toBe(moved.panes[1]);
    expect(front(back)).toBe("agent");
  });

  it("focuses the next and the previous pane in reading order, wrapping", () => {
    let state = setLayout(initialPanes(), "cols3");
    const order = treePanes(state.tree);
    expect(state.focusedPane).toBe(order[0]);
    state = cyclePane(state, 1);
    expect(state.focusedPane).toBe(order[1]);
    state = cyclePane(cyclePane(state, 1), 1);
    expect(state.focusedPane).toBe(order[0]);
    state = cyclePane(state, -1);
    expect(state.focusedPane).toBe(order[2]);
    const single = initialPanes();
    expect(cyclePane(single, 1)).toBe(single);
  });
});

describe("bringing a closed tab back", () => {
  const closeIt = (state: PaneState, tabId: string) => {
    const paneId = state.panes.find((pane) => pane.tabs.some((tab) => tab.id === tabId))?.id ?? "";
    const closed = closedTabOf(state, paneId, tabId);
    return { closed, state: closeTab(state, paneId, tabId) };
  };

  it("puts it back where it was, with its kind, ref and title", () => {
    let state = openTab(initialPanes(), "browser", { ref: "http://localhost:5173/" });
    const browser = focusedTab(state);
    state = patchTab(state, browser?.id ?? "", { title: "Vite", sub: "localhost" });
    state = setTabDirty(state, browser?.id ?? "", true);
    state = openTab(state, "editor", { ref: "/code/app\nsrc/main.ts" });
    const { closed, state: after } = closeIt(state, browser?.id ?? "");
    expect(closed).toEqual({
      tab: { kind: "browser", ref: "http://localhost:5173/", title: "Vite", sub: "localhost" },
      paneId: state.panes[0]?.id,
      index: 1,
    });
    if (!closed) return;
    const back = reopenTab(after, closed);
    expect(kinds(back)).toEqual([["agent", "browser", "editor"]]);
    expect(focusedTab(back)).toMatchObject(closed.tab);
    expect(focusedTab(back)?.id).not.toBe(browser?.id);
    expect(focusedTab(back)?.dirty).toBeUndefined();
  });

  it("keeps an agent tab's workspace and chat", () => {
    const state = openTab(initialPanes(), "agent", {
      ws: "/code/app-login",
      ref: "c1",
      fresh: true,
    });
    const { closed, state: after } = closeIt(state, focusedTab(state)?.id ?? "");
    expect(closed?.tab).toEqual({ kind: "agent", ws: "/code/app-login", ref: "c1" });
    if (!closed) return;
    expect(focusedTab(reopenTab(after, closed))).toMatchObject({
      ws: "/code/app-login",
      ref: "c1",
    });
  });

  it("brings a terminal back by name, without the shell that ended with it", () => {
    let state = openTab(initialPanes(), "term", { ref: "t1" });
    const term = focusedTab(state);
    state = patchTab(state, term?.id ?? "", { title: "Terminal 2" });
    expect(closeIt(state, term?.id ?? "").closed?.tab).toEqual({
      kind: "term",
      title: "Terminal 2",
    });
  });

  it("has nothing to bring back of an editor tab with no file", () => {
    const state = openTab(initialPanes(), "editor");
    expect(closeIt(state, focusedTab(state)?.id ?? "").closed).toBeNull();
  });

  it("opens in the focused pane when its own pane is gone", () => {
    let state = setLayout(initialPanes(), "cols2");
    const [left, right] = state.panes;
    const term = right?.tabs[0];
    const closed = closedTabOf(state, right?.id ?? "", term?.id ?? "");
    state = closeTab(state, right?.id ?? "", term?.id ?? "");
    expect(state.panes).toHaveLength(1);
    if (!closed) throw new Error("nothing was remembered");
    const back = reopenTab(state, closed);
    expect(kinds(back)).toEqual([["agent", "term"]]);
    expect(back.focusedPane).toBe(left?.id);
  });

  it("shows the tab that has the same thing, when one was opened since", () => {
    const first = openTab(initialPanes(), "editor", { ref: "/code/app\nREADME.md" });
    const { closed, state } = closeIt(first, focusedTab(first)?.id ?? "");
    const again = activateTab(
      openTab(state, "editor", { ref: "/code/app\nREADME.md" }),
      state.panes[0]?.id ?? "",
      state.panes[0]?.tabs[0]?.id ?? "",
    );
    if (!closed) throw new Error("nothing was remembered");
    const back = reopenTab(again, closed);
    expect(kinds(back)).toEqual([["agent", "editor"]]);
    expect(focusedTab(back)?.kind).toBe("editor");
  });
});

describe("a tab's name", () => {
  it("is what the user typed, and wins over the feature's title", () => {
    let state = openTab(initialPanes(), "term");
    const id = state.panes[0]?.tabs[1]?.id ?? "";
    state = patchTab(state, id, { title: "zsh" });
    expect(tabTitle(state.panes[0]?.tabs[1] ?? {})).toBe("zsh");
    state = nameTab(state, id, "  dev server ");
    expect(state.panes[0]?.tabs[1]).toMatchObject({ title: "zsh", name: "dev server" });
    expect(tabTitle(state.panes[0]?.tabs[1] ?? {})).toBe("dev server");
    expect(nameTab(state, id, "dev server")).toBe(state);
  });

  it("goes back to the feature's when cleared, and is kept by storage and by a reopened tab", () => {
    let state = openTab(initialPanes(), "term");
    const pane = state.panes[0]?.id ?? "";
    const id = state.panes[0]?.tabs[1]?.id ?? "";
    state = nameTab(patchTab(state, id, { title: "zsh" }), id, "logs");
    expect(sanitizePanes(JSON.parse(JSON.stringify(state)))?.panes[0]?.tabs[1]?.name).toBe("logs");
    expect(closedTabOf(state, pane, id)?.tab.name).toBe("logs");
    for (const empty of [null, "", "   "]) {
      const cleared = nameTab(state, id, empty);
      expect(cleared.panes[0]?.tabs[1]).not.toHaveProperty("name");
      expect(tabTitle(cleared.panes[0]?.tabs[1] ?? {})).toBe("zsh");
    }
    expect(nameTab(state, "nope", "x")).toBe(state);
  });
});

describe("an id that is not there any more", () => {
  // A pane or tab can close between a press and what it does: nothing may change.
  it("changes nothing, whatever is asked of it", () => {
    const state = setLayout(initialPanes(), "cols2");
    const pane = state.panes[0]?.id ?? "";
    const tab = state.panes[0]?.tabs[0]?.id ?? "";
    expect(patchTab(state, "gone", { title: "x" })).toBe(state);
    expect(nameTab(state, "gone", "x")).toBe(state);
    expect(setTabDirty(state, "gone", true)).toBe(state);
    expect(closeTab(state, "gone", tab)).toBe(state);
    expect(closeTab(state, pane, "gone")).toBe(state);
    expect(moveTab(state, "gone", pane)).toBe(state);
    expect(moveTab(state, tab, "gone")).toBe(state);
    expect(splitPane(state, "gone", "left", tab)).toBe(state);
    expect(setSplitRatio(state, "gone", 0.3)).toBe(state);
    expect(closedTabOf(state, "gone", tab)).toBeNull();
    expect(closedTabOf(state, pane, "gone")).toBeNull();
  });
});

describe("tabs that come from another stage", () => {
  it("go last in the focused pane and leave the tab in front there", () => {
    const state = openTab(initialPanes(), "editor", { ref: "a.ts" });
    const front = focusedTab(state)?.id;
    const next = adoptTabs(state, [{ id: "moved", kind: "term", ref: "t1" }]);
    expect(kinds(next)).toEqual([["agent", "editor", "term"]]);
    expect(focusedTab(next)?.id).toBe(front);
    expect(adoptTabs(state, [])).toBe(state);
  });

  it("make a stage of their own with the first in front, and none without tabs", () => {
    const stage = stageOfTabs([
      { id: "a", kind: "term" },
      { id: "b", kind: "browser" },
    ]);
    expect(stage?.panes).toHaveLength(1);
    expect(stage && focusedTab(stage)?.id).toBe("a");
    expect(stage && treePanes(stage.tree)).toEqual([stage?.focusedPane]);
    expect(stageOfTabs([])).toBeNull();
  });
});

describe("damaged stored state", () => {
  const pane = (id: string) => ({
    id,
    active: `${id}-tab`,
    tabs: [{ id: `${id}-tab`, kind: "term", ref: id }],
  });
  const leaf = (id: string) => ({ type: "pane", id });

  it("keeps the panes and tabs that can be read beside ones that cannot", () => {
    const read = sanitizePanes({
      focusedPane: 4,
      panes: [
        null,
        { id: 3, tabs: [] },
        { id: "no-tabs" },
        {
          id: "p1",
          active: "t1",
          tabs: [null, { id: 9, kind: "term" }, { id: "t1", kind: "draw" }],
        },
        // The same pane id twice: the second would be drawn on top of the first.
        { id: "p1", active: "t2", tabs: [{ id: "t2", kind: "term" }] },
      ],
    });
    expect(read).toEqual({
      layout: "single",
      tree: { type: "pane", id: "p1" },
      focusedPane: "p1",
      panes: [{ id: "p1", active: "t1", tabs: [{ id: "t1", kind: "draw" }] }],
    });
  });

  it("rebuilds a tree with a node it cannot read, or a pane in two places", () => {
    const panes = [pane("p1"), pane("p2")];
    const split = (over: object) => ({
      type: "split",
      id: "s1",
      dir: "col",
      ratio: 0.3,
      a: leaf("p1"),
      b: leaf("p2"),
      ...over,
    });
    for (const tree of [
      split({ dir: "diagonal" }),
      split({ type: "tabs" }),
      split({ a: null }),
      split({ b: leaf("p1") }),
      leaf("p1"),
    ]) {
      const read = sanitizePanes({ layout: "custom", focusedPane: "p2", panes, tree });
      expect(read?.tree).toMatchObject({ dir: "row", ratio: 0.5, a: leaf("p1"), b: leaf("p2") });
      // What was open and focused is not lost with the arrangement.
      expect(read?.panes).toEqual(panes);
      expect(read?.focusedPane).toBe("p2");
    }
  });

  it("repairs a split with no id and a share that is not a number", () => {
    const read = sanitizePanes({
      layout: "someday",
      focusedPane: "p1",
      panes: [pane("p1"), pane("p2")],
      tree: { type: "split", dir: "col", ratio: "wide", a: leaf("p1"), b: leaf("p2") },
    });
    expect(read?.layout).toBe("custom");
    expect(read?.tree).toMatchObject({ dir: "col", ratio: 0.5 });
    // The divider needs an id to be dragged by.
    const id = read ? (treeSplits(read.tree)[0]?.id ?? "") : "";
    expect(id).not.toBe("");
    expect(read && treeSplits(setSplitRatio(read, id, 0.7).tree)[0]?.ratio).toBe(0.7);
  });

  it("loses no tab when more panes than any preset holds have no usable tree", () => {
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const read = sanitizePanes({ focusedPane: "p6", panes: ids.map(pane), tree: null });
    expect(read?.panes).toHaveLength(4);
    expect(read?.panes.flatMap((each) => each.tabs.map((tab) => tab.ref)).sort()).toEqual(ids);
    expect(read && treePanes(read.tree)).toHaveLength(4);
    // The focused pane was merged away: another one that exists has the keyboard.
    expect(read?.panes.map((each) => each.id)).toContain(read?.focusedPane);
  });
});

describe("a stage whose ids do not agree", () => {
  it("shows the first tab and acts on the first pane", () => {
    const state = openTab(initialPanes(), "term");
    const pane = state.panes[0];
    if (!pane) throw new Error("no pane");
    const stale = { ...state, focusedPane: "gone", panes: [{ ...pane, active: "gone" }] };
    expect(focusedTab(stale)?.kind).toBe("agent");
    expect(focusedTab(cycleTab(stale, 1))?.kind).toBe("term");
    expect(kinds(openTab(stale, "draw"))).toEqual([["agent", "term", "draw"]]);
  });
});

describe("the worktree a tab works in", () => {
  it("is the one asked for, else the stage's root, and nothing without either", () => {
    let state = openTab(initialPanes(), "term", { fresh: true });
    expect(focusedTab(state)?.wt).toBeUndefined();
    state = openTab(state, "term", { fresh: true }, "/w/a");
    expect(focusedTab(state)?.wt).toBe("/w/a");
    state = openTab(state, "term", { fresh: true, wt: "/w/b" }, "/w/a");
    expect(focusedTab(state)?.wt).toBe("/w/b");
  });

  it("narrows what an open tab may be reused for to that worktree, a tab with none being in the root", () => {
    let state = openTab(initialPanes(), "browser", { ref: "http://x" });
    const first = focusedTab(state)?.id;
    // No worktree asked for: the open page is the one.
    state = openTab(state, "browser", { ref: "http://x" }, "/w/b");
    expect(focusedTab(state)?.id).toBe(first);
    // The tab with no worktree is in the root, "/w/a": not the one for "/w/b".
    state = openTab(state, "browser", { ref: "http://x", wt: "/w/b" }, "/w/a");
    expect(focusedTab(state)?.id).not.toBe(first);
    state = openTab(state, "browser", { ref: "http://x", wt: "/w/a" }, "/w/a");
    expect(focusedTab(state)?.id).toBe(first);
  });

  it("is kept when a tab is stored, closed and brought back", () => {
    const state = openTab(initialPanes(), "term", { fresh: true, wt: "/w/a" });
    const tab = focusedTab(state);
    expect(sanitizePanes(JSON.parse(JSON.stringify(state)))?.panes[0]?.tabs[1]?.wt).toBe("/w/a");
    const closed = closedTabOf(state, state.focusedPane, tab?.id ?? "");
    expect(closed?.tab.wt).toBe("/w/a");
  });

  it("pinWorktree gives every tab without one this one, and leaves the rest", () => {
    const state = openTab(initialPanes(), "term", { fresh: true, wt: "/w/b" });
    const pinned = pinWorktree(state, "/w/a");
    expect(pinned.panes[0]?.tabs.map((tab) => tab.wt)).toEqual(["/w/a", "/w/b"]);
    expect(pinWorktree(pinned, "/w/c")).toBe(pinned);
  });
});
