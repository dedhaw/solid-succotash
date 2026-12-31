/**
 * The stage's geometry as pure functions: where a dragged tab would land,
 * what the drop does to the panes, how far a split handle moved, and which
 * tabs are still on their way out of a strip. No DOM, no store: `tabDrag.ts`,
 * `Stage.tsx` and `TabStrip.tsx` measure and draw, these decide.
 */
import {
  clampRatio,
  moveTab,
  type PaneState,
  type Rect,
  type SplitInfo,
  type SplitSide,
  splitPane,
} from "../workspace/model";

/** A rectangle in pixels, in whatever space its caller measures in. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A tab's slot in its strip: where layout put it, before any drag shift. */
export interface TabBox {
  id: string;
  left: number;
  width: number;
}

/** What the drag needs to know about one pane. All in the same space as the pointer. */
export interface PaneBox {
  id: string;
  /** The whole pane, strip included. */
  pane: Box;
  /** The pane's body, under the strip. */
  body: Box;
  /** The pane's tabs in strip order (tabs on their way out left off). */
  tabs: TabBox[];
}

export type DropZone = "strip" | "center" | SplitSide;

/** Where a dragged tab would land. `index` counts the strip's tabs without the dragged one. */
export type DropTarget =
  { paneId: string; zone: "strip"; index: number } | { paneId: string; zone: "center" | SplitSide };

/** Pixels the pointer travels before a press on a tab becomes a drag. */
export const DRAG_START = 5;
/** The share of a body, from each edge, that splits the pane on a drop. */
export const EDGE = 0.28;
/** How far a strip's tabs part around the insertion marker. */
export const GAP = 18;
/** How far one arrow key press moves a split handle. */
export const HANDLE_STEP = 0.02;

/** Which stage edges a pane touches: those sides get the stage's own margin. */
export function edgesOf(rect: Rect): Record<SplitSide, boolean> {
  const eps = 1e-4;
  return {
    left: rect.x <= eps,
    top: rect.y <= eps,
    right: rect.x + rect.w >= 1 - eps,
    bottom: rect.y + rect.h >= 1 - eps,
  };
}

/**
 * Where in a strip a tab dropped at `x` goes: before the first tab whose
 * middle is right of the pointer. The dragged tab itself is not counted.
 */
export function stripIndex(x: number, tabs: TabBox[], dragTabId: string): number {
  let index = 0;
  for (const tab of tabs) {
    if (tab.id === dragTabId) continue;
    if (x > tab.left + tab.width / 2) index += 1;
  }
  return index;
}

/**
 * What is under the pointer while `drag.tabId` (from pane `drag.paneId`) is
 * dragged: a strip (reorder or move), a body edge (split), a body's middle
 * (move into that pane), or nothing.
 */
export function hitTest(
  x: number,
  y: number,
  panes: PaneBox[],
  drag: { tabId: string; paneId: string },
): DropTarget | null {
  for (const box of panes) {
    const { pane, body } = box;
    if (x < pane.left || x > pane.left + pane.width) continue;
    if (y < pane.top || y > pane.top + pane.height) continue;
    if (y < body.top) {
      return { paneId: box.id, zone: "strip", index: stripIndex(x, box.tabs, drag.tabId) };
    }
    const own = box.id === drag.paneId;
    // Its own only tab: there is nothing to split or move here.
    if (own && box.tabs.length === 1) return null;
    const fx = (x - body.left) / (body.width || 1);
    const fy = (y - body.top) / (body.height || 1);
    const distance: Record<SplitSide, number> = {
      left: fx,
      right: 1 - fx,
      top: fy,
      bottom: 1 - fy,
    };
    let side: SplitSide = "left";
    for (const candidate of ["right", "top", "bottom"] as const) {
      if (distance[candidate] < distance[side]) side = candidate;
    }
    if (distance[side] < EDGE) return { paneId: box.id, zone: side };
    return own ? null : { paneId: box.id, zone: "center" };
  }
  return null;
}

export function sameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (!a || !b) return a === b;
  if (a.paneId !== b.paneId || a.zone !== b.zone) return false;
  return a.zone !== "strip" || b.zone !== "strip" || a.index === b.index;
}

/**
 * The highlight drawn over a body for a drop there: the half nearest that
 * edge, or the whole body for "move into this pane", inset by 4px.
 */
export function zoneBox(body: Box, zone: "center" | SplitSide): Box {
  let { left, top, width, height } = body;
  if (zone === "left" || zone === "right") {
    width /= 2;
    if (zone === "right") left += width;
  }
  if (zone === "top" || zone === "bottom") {
    height /= 2;
    if (zone === "bottom") top += height;
  }
  return {
    left: left + 4,
    top: top + 4,
    width: Math.max(0, width - 8),
    height: Math.max(0, height - 8),
  };
}

/**
 * How a strip makes room for a drop at `index`: the ids of the tabs that
 * slide right by `GAP`, and where the insertion marker stands (same space as
 * the tabs' `left`).
 */
export function stripGap(
  tabs: TabBox[],
  dragTabId: string,
  index: number,
): { shifted: string[]; mark: number } {
  const shifted: string[] = [];
  let at: number | null = null;
  let end = 0;
  let position = 0;
  for (const tab of tabs) {
    if (tab.id === dragTabId) continue;
    if (position >= index) {
      if (at === null) at = tab.left;
      shifted.push(tab.id);
    }
    end = tab.left + tab.width;
    position += 1;
  }
  return { shifted, mark: (at === null ? end + 6 : at) + GAP / 2 - 1 };
}

/** The two pane actions a drop can turn into. */
export interface DropActions {
  moveTab: (tabId: string, toPaneId: string, index?: number) => void;
  splitPane: (targetPaneId: string, side: SplitSide, tabId: string) => void;
}

/** Carries out a drop: a strip reorders or moves, a body's middle moves, an edge splits. */
export function commitDrop(actions: DropActions, tabId: string, target: DropTarget): void {
  if (target.zone === "strip") actions.moveTab(tabId, target.paneId, target.index);
  else if (target.zone === "center") actions.moveTab(tabId, target.paneId);
  else actions.splitPane(target.paneId, target.zone, tabId);
}

/** The panes after a drop: `commitDrop` against the pure model. */
export function applyDrop(state: PaneState, tabId: string, target: DropTarget): PaneState {
  let next = state;
  commitDrop(
    {
      moveTab: (tab, pane, index) => {
        next = moveTab(next, tab, pane, index);
      },
      splitPane: (pane, side, tab) => {
        next = splitPane(next, pane, side, tab);
      },
    },
    tabId,
    target,
  );
  return next;
}

/**
 * A split's ratio after its handle was dragged `delta` pixels (along the
 * split's axis) from where the ratio was `start`. `stage` is the stage's
 * size in pixels. Clamped like every ratio.
 */
export function dragRatio(
  split: Pick<SplitInfo, "dir" | "rect">,
  start: number,
  delta: number,
  stage: { width: number; height: number },
): number {
  const size = split.dir === "row" ? stage.width * split.rect.w : stage.height * split.rect.h;
  if (!(size > 0)) return clampRatio(start);
  return clampRatio(start + delta / size);
}

/** Where the new-tab menu opens: under the "+", kept inside the pane. */
export function menuPlace(pane: Box, add: Box, menuWidth = 200): { left: number; top: number } {
  const left = Math.max(8, Math.min(add.left - pane.left, pane.width - menuWidth - 12));
  return { left, top: add.top + add.height - pane.top + 6 };
}

/** An item that is drawn: one of the current ones, or one still animating out. */
export interface Kept<T> {
  item: T;
  leaving: boolean;
}

/**
 * The list to draw after `items` changed: the current items in their order,
 * with the ones that just went (and the ones already going) left where they
 * were, marked `leaving`. `gone` are ids whose leave has finished.
 */
export function keepLeaving<T extends { id: string }>(
  previous: Kept<T>[],
  items: T[],
  gone: ReadonlySet<string> = new Set(),
): Kept<T>[] {
  const current = new Set(items.map((item) => item.id));
  const result: Kept<T>[] = items.map((item) => ({ item, leaving: false }));
  // Each leaving item goes back in after the nearest earlier item that is still drawn.
  let anchor: string | null = null;
  for (const entry of previous) {
    const id = entry.item.id;
    if (current.has(id)) {
      anchor = id;
      continue;
    }
    if (gone.has(id)) continue;
    const after = anchor;
    const at = after === null ? -1 : result.findIndex((kept) => kept.item.id === after);
    result.splice(at + 1, 0, { item: entry.item, leaving: true });
    anchor = id;
  }
  return result;
}
