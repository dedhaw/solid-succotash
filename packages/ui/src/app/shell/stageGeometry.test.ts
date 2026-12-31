import { describe, expect, it } from "vitest";
import {
  initialPanes,
  openTab,
  type PaneState,
  paneRects,
  splitPane,
  treePanes,
} from "../workspace/model";
import {
  applyDrop,
  type Box,
  dragRatio,
  EDGE,
  edgesOf,
  GAP,
  hitTest,
  keepLeaving,
  menuPlace,
  type PaneBox,
  sameTarget,
  stripGap,
  stripIndex,
  zoneBox,
} from "./stageGeometry";

/** A pane 400 wide and 340 tall at `left`: a 40px strip over a 300px body, tabs 100px wide from its left edge. */
function paneBox(id: string, left: number, tabIds: string[]): PaneBox {
  return {
    id,
    pane: { left, top: 0, width: 400, height: 340 },
    body: { left, top: 40, width: 400, height: 300 },
    tabs: tabIds.map((tab, index) => ({ id: tab, left: left + index * 100, width: 100 })),
  };
}

const tabIds = (state: PaneState) => state.panes.map((pane) => pane.tabs.map((tab) => tab.kind));

describe("which stage edges a pane touches", () => {
  it("reads them off the pane's rectangle", () => {
    expect(edgesOf({ x: 0, y: 0, w: 1, h: 1 })).toEqual({
      left: true,
      top: true,
      right: true,
      bottom: true,
    });
    expect(edgesOf({ x: 0.5, y: 0, w: 0.5, h: 0.5 })).toEqual({
      left: false,
      top: true,
      right: true,
      bottom: false,
    });
    // Thirds do not add up exactly: still the right edge.
    expect(edgesOf({ x: 2 / 3, y: 0, w: 1 / 3, h: 1 }).right).toBe(true);
  });
});

describe("where in a strip a tab lands", () => {
  const tabs = [
    { id: "a", left: 0, width: 100 },
    { id: "b", left: 100, width: 100 },
    { id: "c", left: 200, width: 100 },
  ];

  it("goes before the first tab whose middle is right of the pointer", () => {
    expect(stripIndex(10, tabs, "x")).toBe(0);
    expect(stripIndex(49, tabs, "x")).toBe(0);
    expect(stripIndex(51, tabs, "x")).toBe(1);
    expect(stripIndex(160, tabs, "x")).toBe(2);
    expect(stripIndex(900, tabs, "x")).toBe(3);
  });

  it("does not count the dragged tab itself", () => {
    expect(stripIndex(900, tabs, "b")).toBe(2);
    expect(stripIndex(160, tabs, "b")).toBe(1);
    expect(stripIndex(10, tabs, "a")).toBe(0);
  });

  it("is 0 in an empty strip", () => {
    expect(stripIndex(500, [], "x")).toBe(0);
  });
});

describe("what is under the pointer", () => {
  const panes = [paneBox("p1", 0, ["a", "b"]), paneBox("p2", 400, ["c"])];
  const drag = { tabId: "a", paneId: "p1" };

  it("is nothing outside every pane", () => {
    expect(hitTest(900, 100, panes, drag)).toBeNull();
    expect(hitTest(100, 400, panes, drag)).toBeNull();
  });

  it("is a strip above a body, with the index to insert at", () => {
    expect(hitTest(460, 20, panes, drag)).toEqual({ paneId: "p2", zone: "strip", index: 1 });
    expect(hitTest(410, 20, panes, drag)).toEqual({ paneId: "p2", zone: "strip", index: 0 });
    // Its own strip: a reorder. The dragged tab is not counted.
    expect(hitTest(390, 20, panes, drag)).toEqual({ paneId: "p1", zone: "strip", index: 1 });
  });

  it("is the nearest edge within the outer 28% of a body", () => {
    expect(hitTest(410, 190, panes, drag)).toEqual({ paneId: "p2", zone: "left" });
    expect(hitTest(790, 190, panes, drag)).toEqual({ paneId: "p2", zone: "right" });
    expect(hitTest(600, 50, panes, drag)).toEqual({ paneId: "p2", zone: "top" });
    expect(hitTest(600, 330, panes, drag)).toEqual({ paneId: "p2", zone: "bottom" });
    // A corner goes to the edge the pointer is closer to, as a share of the body.
    expect(hitTest(420, 50, panes, drag)).toEqual({ paneId: "p2", zone: "top" });
    expect(hitTest(404, 70, panes, drag)).toEqual({ paneId: "p2", zone: "left" });
  });

  it("is the middle of another pane's body past the edges", () => {
    expect(hitTest(600, 190, panes, drag)).toEqual({ paneId: "p2", zone: "center" });
    const inside = 400 + 400 * EDGE + 1;
    expect(hitTest(inside, 190, panes, drag)).toEqual({ paneId: "p2", zone: "center" });
    expect(hitTest(inside - 2, 190, panes, drag)).toEqual({ paneId: "p2", zone: "left" });
  });

  it("splits its own pane at an edge, and does nothing in its own middle", () => {
    expect(hitTest(10, 190, panes, drag)).toEqual({ paneId: "p1", zone: "left" });
    expect(hitTest(200, 190, panes, drag)).toBeNull();
  });

  it("does nothing over the body of a pane whose only tab is the dragged one", () => {
    const only = { tabId: "c", paneId: "p2" };
    expect(hitTest(410, 190, panes, only)).toBeNull();
    expect(hitTest(600, 190, panes, only)).toBeNull();
    // Its strip still answers (a reorder that changes nothing), and other panes do.
    expect(hitTest(600, 20, panes, only)).toEqual({ paneId: "p2", zone: "strip", index: 0 });
    expect(hitTest(200, 190, panes, only)).toEqual({ paneId: "p1", zone: "center" });
  });
});

describe("comparing drop targets", () => {
  it("looks at the pane, the zone and a strip's index", () => {
    expect(sameTarget(null, null)).toBe(true);
    expect(sameTarget(null, { paneId: "p", zone: "left" })).toBe(false);
    expect(sameTarget({ paneId: "p", zone: "left" }, { paneId: "p", zone: "left" })).toBe(true);
    expect(sameTarget({ paneId: "p", zone: "left" }, { paneId: "q", zone: "left" })).toBe(false);
    expect(sameTarget({ paneId: "p", zone: "left" }, { paneId: "p", zone: "top" })).toBe(false);
    expect(
      sameTarget(
        { paneId: "p", zone: "strip", index: 1 },
        { paneId: "p", zone: "strip", index: 2 },
      ),
    ).toBe(false);
    expect(
      sameTarget(
        { paneId: "p", zone: "strip", index: 1 },
        { paneId: "p", zone: "strip", index: 1 },
      ),
    ).toBe(true);
  });
});

describe("the drop zone drawn over a body", () => {
  const body: Box = { left: 100, top: 40, width: 400, height: 300 };

  it("is the half nearest the edge, inset by 4px", () => {
    expect(zoneBox(body, "left")).toEqual({ left: 104, top: 44, width: 192, height: 292 });
    expect(zoneBox(body, "right")).toEqual({ left: 304, top: 44, width: 192, height: 292 });
    expect(zoneBox(body, "top")).toEqual({ left: 104, top: 44, width: 392, height: 142 });
    expect(zoneBox(body, "bottom")).toEqual({ left: 104, top: 194, width: 392, height: 142 });
  });

  it("is the whole body for a move into the pane", () => {
    expect(zoneBox(body, "center")).toEqual({ left: 104, top: 44, width: 392, height: 292 });
  });

  it("never has a negative size", () => {
    expect(zoneBox({ left: 0, top: 0, width: 6, height: 6 }, "left")).toMatchObject({
      width: 0,
      height: 0,
    });
  });
});

describe("how a strip makes room for a drop", () => {
  const tabs = [
    { id: "a", left: 0, width: 100 },
    { id: "b", left: 106, width: 100 },
    { id: "c", left: 212, width: 100 },
  ];

  it("shifts the tabs from the index on and marks the gap before them", () => {
    expect(stripGap(tabs, "x", 1)).toEqual({ shifted: ["b", "c"], mark: 106 + GAP / 2 - 1 });
    expect(stripGap(tabs, "x", 0)).toEqual({ shifted: ["a", "b", "c"], mark: GAP / 2 - 1 });
  });

  it("marks the end of the strip for a drop after the last tab", () => {
    expect(stripGap(tabs, "x", 3)).toEqual({ shifted: [], mark: 312 + 6 + GAP / 2 - 1 });
  });

  it("leaves the dragged tab out of the count", () => {
    expect(stripGap(tabs, "a", 1)).toEqual({ shifted: ["c"], mark: 212 + GAP / 2 - 1 });
    expect(stripGap(tabs, "b", 1).shifted).toEqual(["c"]);
  });
});

describe("what a drop does to the panes", () => {
  function twoTabs(): { state: PaneState; pane: string; agent: string; term: string } {
    const state = openTab(initialPanes(), "term");
    const pane = state.panes[0];
    const [agent, term] = pane?.tabs ?? [];
    if (!pane || !agent || !term) throw new Error("expected one pane with two tabs");
    return { state, pane: pane.id, agent: agent.id, term: term.id };
  }

  it("splits the target on an edge: the tab opens in a new pane on that side", () => {
    const { state, pane, term } = twoTabs();
    for (const [zone, dir, first] of [
      ["right", "row", false],
      ["left", "row", true],
      ["bottom", "col", false],
      ["top", "col", true],
    ] as const) {
      const next = applyDrop(state, term, { paneId: pane, zone });
      expect(next.tree).toMatchObject({ type: "split", dir, ratio: 0.5 });
      const fresh = next.panes.find((candidate) => candidate.id !== pane);
      expect(fresh?.tabs.map((tab) => tab.id)).toEqual([term]);
      expect(treePanes(next.tree)).toEqual(first ? [fresh?.id, pane] : [pane, fresh?.id]);
      expect(next.focusedPane).toBe(fresh?.id);
      expect(next.layout).toBe("custom");
    }
  });

  it("nests a split inside the half it was dropped on", () => {
    const { state, pane, agent, term } = twoTabs();
    let next = openTab(state, "browser", { paneId: pane });
    const browser = next.panes[0]?.tabs[2]?.id ?? "";
    next = applyDrop(next, term, { paneId: pane, zone: "right" });
    const right = next.panes.find((candidate) => candidate.tabs[0]?.id === term)?.id ?? "";
    next = applyDrop(next, browser, { paneId: right, zone: "bottom" });
    const below = next.panes.find((candidate) => candidate.tabs[0]?.id === browser)?.id ?? "";

    expect(treePanes(next.tree)).toEqual([pane, right, below]);
    const rects = paneRects(next.tree);
    expect(rects[pane]).toEqual({ x: 0, y: 0, w: 0.5, h: 1 });
    expect(rects[right]).toEqual({ x: 0.5, y: 0, w: 0.5, h: 0.5 });
    expect(rects[below]).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
    expect(
      next.panes.find((candidate) => candidate.id === pane)?.tabs.map((tab) => tab.id),
    ).toEqual([agent]);
  });

  it("moves into another pane from its middle, and merges away the pane left empty", () => {
    const { state, pane, term } = twoTabs();
    const split = splitPane(state, pane, "right", term);
    const right = split.panes[1]?.id ?? "";
    const next = applyDrop(split, term, { paneId: pane, zone: "center" });
    expect(next.panes).toHaveLength(1);
    expect(next.tree).toEqual({ type: "pane", id: pane });
    expect(next.layout).toBe("single");
    expect(tabIds(next)).toEqual([["agent", "term"]]);
    expect(next.panes[0]?.active).toBe(term);
    expect(next.panes.some((candidate) => candidate.id === right)).toBe(false);
  });

  it("moves onto another strip at the index dropped at", () => {
    const { state, pane, term } = twoTabs();
    const split = splitPane(state, pane, "right", term);
    const next = applyDrop(split, term, { paneId: pane, zone: "strip", index: 0 });
    expect(tabIds(next)).toEqual([["term", "agent"]]);
  });

  it("reorders along its own strip without changing which tab shows", () => {
    const { state, pane, agent, term } = twoTabs();
    const next = applyDrop(state, term, { paneId: pane, zone: "strip", index: 0 });
    expect(next.panes[0]?.tabs.map((tab) => tab.id)).toEqual([term, agent]);
    expect(next.panes[0]?.active).toBe(term);
    const back = applyDrop(next, agent, { paneId: pane, zone: "strip", index: 0 });
    expect(back.panes[0]?.tabs.map((tab) => tab.id)).toEqual([agent, term]);
    expect(back.panes[0]?.active).toBe(term);
    expect(back.tree).toBe(state.tree);
  });

  it("changes nothing when a tab is dropped back where it was", () => {
    const { state, pane, term } = twoTabs();
    expect(applyDrop(state, term, { paneId: pane, zone: "strip", index: 1 })).toBe(state);
  });

  it("changes nothing when a pane's only tab is dropped on its own edge", () => {
    const state = initialPanes();
    const pane = state.panes[0];
    const next = applyDrop(state, pane?.tabs[0]?.id ?? "", {
      paneId: pane?.id ?? "",
      zone: "left",
    });
    expect(next).toBe(state);
  });
});

describe("dragging a split handle", () => {
  const stage = { width: 1000, height: 600 };
  const whole = { x: 0, y: 0, w: 1, h: 1 };

  it("moves the ratio by the pointer's travel over the split's own size", () => {
    expect(dragRatio({ dir: "row", rect: whole }, 0.5, 100, stage)).toBeCloseTo(0.6);
    expect(dragRatio({ dir: "col", rect: whole }, 0.5, -60, stage)).toBeCloseTo(0.4);
    // A split that divides the right half is 500px wide: the same travel is twice the share.
    const half = { x: 0.5, y: 0, w: 0.5, h: 1 };
    expect(dragRatio({ dir: "row", rect: half }, 0.5, 100, stage)).toBeCloseTo(0.7);
  });

  it("clamps to 0.2–0.8", () => {
    expect(dragRatio({ dir: "row", rect: whole }, 0.5, 900, stage)).toBe(0.8);
    expect(dragRatio({ dir: "row", rect: whole }, 0.5, -900, stage)).toBe(0.2);
  });

  it("keeps the ratio when the stage has no size", () => {
    expect(dragRatio({ dir: "row", rect: whole }, 0.4, 50, { width: 0, height: 0 })).toBe(0.4);
  });
});

describe("where the new-tab menu opens", () => {
  const pane: Box = { left: 100, top: 50, width: 600, height: 400 };

  it("hangs 6px under the + at its left edge", () => {
    const add: Box = { left: 300, top: 62, width: 24, height: 24 };
    expect(menuPlace(pane, add)).toEqual({ left: 200, top: 42 });
  });

  it("stays inside the pane", () => {
    expect(menuPlace(pane, { left: 680, top: 62, width: 24, height: 24 }).left).toBe(388);
    expect(menuPlace(pane, { left: 101, top: 62, width: 24, height: 24 }).left).toBe(8);
  });
});

describe("keeping items that are on their way out", () => {
  const item = (id: string) => ({ id });
  const ids = (list: { item: { id: string }; leaving: boolean }[]) =>
    list.map((entry) => (entry.leaving ? `(${entry.item.id})` : entry.item.id));
  const kept = (...names: string[]) => names.map((id) => ({ item: item(id), leaving: false }));

  it("keeps a removed item where it was, marked leaving", () => {
    expect(ids(keepLeaving(kept("a", "b", "c"), [item("a"), item("c")]))).toEqual([
      "a",
      "(b)",
      "c",
    ]);
    expect(ids(keepLeaving(kept("a", "b"), [item("b")]))).toEqual(["(a)", "b"]);
    expect(ids(keepLeaving(kept("a", "b"), [item("a")]))).toEqual(["a", "(b)"]);
  });

  it("follows the new order and takes in new items", () => {
    const next = keepLeaving(kept("a", "b", "c"), [item("c"), item("a"), item("d")]);
    expect(ids(next)).toEqual(["c", "a", "(b)", "d"]);
  });

  it("keeps neighbours that leave together in order", () => {
    expect(ids(keepLeaving(kept("a", "b", "c"), [item("c")]))).toEqual(["(a)", "(b)", "c"]);
  });

  it("keeps an item that is already leaving until it is gone", () => {
    const once = keepLeaving(kept("a", "b"), [item("a")]);
    const again = keepLeaving(once, [item("a"), item("c")]);
    expect(ids(again)).toEqual(["a", "(b)", "c"]);
    expect(ids(keepLeaving(again, [item("a"), item("c")], new Set(["b"])))).toEqual(["a", "c"]);
  });

  it("takes back an item that returns while leaving, and uses the current object", () => {
    const once = keepLeaving(kept("a", "b"), [item("a")]);
    const back = { id: "b", fresh: true };
    const next = keepLeaving(once, [item("a"), back]);
    expect(ids(next)).toEqual(["a", "b"]);
    expect(next[1]?.item).toBe(back);
  });
});
