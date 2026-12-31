/**
 * The workspace window's layout as plain data and pure functions: split
 * layouts, panes and their tabs. No React, no store, no daemon: `store.ts`
 * wraps this. See docs/ui-shell.md.
 */

/** What a tab shows. Each kind's view is registered in `features/tabKinds.ts`. */
export type TabKind = "agent" | "term" | "browser" | "draw" | "editor";

export const TAB_KINDS: TabKind[] = ["agent", "term", "browser", "draw", "editor"];

/**
 * The feature (`features/registry.ts` id) behind each kind. `useShell`'s
 * `activeMain` holds one of these for the focused tab, which is how
 * `useIsFront` and the features' own "show my panel" calls keep working.
 */
export const KIND_FEATURE: Record<TabKind, string> = {
  agent: "agents",
  term: "terminal",
  browser: "browser",
  draw: "diagrams",
  editor: "editor",
};

export function kindOfFeature(feature: string): TabKind | undefined {
  return TAB_KINDS.find((kind) => KIND_FEATURE[kind] === feature);
}

export interface Tab {
  id: string;
  kind: TabKind;
  /** Agent tabs: the workspace this tab is pinned to. Null or absent: follows the selected one. */
  ws?: string | null;
  /** What the tab shows within its feature: a terminal id, a browser page's URL, a file path. */
  ref?: string;
  /** Unsaved changes: the tab shows a dot in place of its close button. Not remembered. */
  dirty?: boolean;
  /** What the tab is called, when its feature has a name for it ("Terminal 1"). Kept by the feature. */
  title?: string;
  /** A second, quieter line for lists that show one (the sidebar): "zsh". Kept by the feature. */
  sub?: string;
  /** A name the user typed for the tab. It wins over `title` wherever the tab is named. Remembered. */
  name?: string;
  /**
   * The worktree the tab works in: one of its workspace's, chosen when the tab
   * was opened (the workspace's current worktree then). Absent: the
   * workspace's current worktree (`tabRoot`). Remembered.
   */
  wt?: string;
}

/** What a tab is called: the name the user gave it, else the one its feature gave it. */
export function tabTitle(tab: Pick<Tab, "name" | "title">): string | undefined {
  return tab.name || tab.title;
}

export interface Pane {
  id: string;
  tabs: Tab[];
  /** Id of the visible tab. */
  active: string;
}

/** What the `ref` of an editor tab that reviews a worktree's changes starts with (`features/editor/open.ts`). */
export const REVIEW_REF = "review:";

/** The tab edits text: an editor tab, unless it reviews a worktree's changes. */
export const editsText = (tab: Tab | undefined): boolean =>
  tab?.kind === "editor" && !tab.ref?.startsWith(REVIEW_REF);

/** A preset arrangement of panes. Dragging a tab or a handle makes the layout "custom". */
export type LayoutPreset =
  "single" | "cols2" | "rows2" | "left1right2" | "top2bottom1" | "cols3" | "grid";

/** The preset last applied with `setLayout`, or "custom" once the tree was changed by hand. */
export type Layout = LayoutPreset | "custom";

export const LAYOUT_IDS: LayoutPreset[] = [
  "single",
  "cols2",
  "rows2",
  "left1right2",
  "top2bottom1",
  "cols3",
  "grid",
];

export const LAYOUT_LABELS: Record<LayoutPreset, string> = {
  single: "Single",
  cols2: "Side by side",
  rows2: "Top and bottom",
  left1right2: "One left, two right",
  top2bottom1: "Two on top, one below",
  cols3: "Three columns",
  grid: "Two by two",
};

/**
 * How the panes tile the stage: a free binary tree. A leaf is a pane; a
 * split puts `a` left of `b` (`row`) or above it (`col`), `ratio` being
 * `a`'s share (0.2 to 0.8).
 */
export type SplitTree =
  | { type: "pane"; id: string }
  | { type: "split"; id: string; dir: "row" | "col"; ratio: number; a: SplitTree; b: SplitTree };

export type SplitSide = "left" | "right" | "top" | "bottom";

/** A preset as a tree over pane indices: a number is a pane, `[dir, ratio, a, b]` a split. */
type TreeSpec = number | ["row" | "col", number, TreeSpec, TreeSpec];

const LAYOUT_TREES: Record<LayoutPreset, TreeSpec> = {
  single: 0,
  cols2: ["row", 0.5, 0, 1],
  rows2: ["col", 0.5, 0, 1],
  left1right2: ["row", 0.5, 0, ["col", 0.5, 1, 2]],
  top2bottom1: ["col", 0.58, ["row", 0.5, 0, 1], 2],
  cols3: ["row", 1 / 3, 0, ["row", 0.5, 1, 2]],
  grid: ["row", 0.5, ["col", 0.5, 0, 1], ["col", 0.5, 2, 3]],
};

function specPanes(spec: TreeSpec): number {
  return typeof spec === "number" ? 1 : specPanes(spec[2]) + specPanes(spec[3]);
}

/** How many panes each preset holds. */
export const LAYOUT_PANES = Object.fromEntries(
  LAYOUT_IDS.map((id) => [id, specPanes(LAYOUT_TREES[id])]),
) as Record<LayoutPreset, number>;

const MIN_RATIO = 0.2;

export function clampRatio(ratio: number): number {
  return Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, Number.isFinite(ratio) ? ratio : 0.5));
}

/** A rectangle as fractions of the stage. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const WHOLE: Rect = { x: 0, y: 0, w: 1, h: 1 };

function walk(node: SplitTree, rect: Rect, visit: (node: SplitTree, rect: Rect) => void): void {
  visit(node, rect);
  if (node.type !== "split") return;
  const { x, y, w, h } = rect;
  if (node.dir === "row") {
    walk(node.a, { x, y, w: w * node.ratio, h }, visit);
    walk(node.b, { x: x + w * node.ratio, y, w: w * (1 - node.ratio), h }, visit);
  } else {
    walk(node.a, { x, y, w, h: h * node.ratio }, visit);
    walk(node.b, { x, y: y + h * node.ratio, w, h: h * (1 - node.ratio) }, visit);
  }
}

/** Each pane's rectangle, by pane id. */
export function paneRects(tree: SplitTree): Record<string, Rect> {
  const rects: Record<string, Rect> = {};
  walk(tree, WHOLE, (node, rect) => {
    if (node.type === "pane") rects[node.id] = rect;
  });
  return rects;
}

/** A split, for its drag handle: `rect` is the area the split divides. */
export interface SplitInfo {
  id: string;
  dir: "row" | "col";
  ratio: number;
  rect: Rect;
}

export function treeSplits(tree: SplitTree): SplitInfo[] {
  const splits: SplitInfo[] = [];
  walk(tree, WHOLE, (node, rect) => {
    if (node.type === "split") splits.push({ id: node.id, dir: node.dir, ratio: node.ratio, rect });
  });
  return splits;
}

/** Ids of the tree's panes, in reading order. */
export function treePanes(tree: SplitTree): string[] {
  return tree.type === "pane" ? [tree.id] : [...treePanes(tree.a), ...treePanes(tree.b)];
}

/** A preset's tree over these panes (as many as the preset holds). */
export function presetTree(layout: LayoutPreset, paneIds: string[]): SplitTree {
  const build = (spec: TreeSpec): SplitTree =>
    typeof spec === "number"
      ? { type: "pane", id: paneIds[spec] ?? "" }
      : {
          type: "split",
          id: newId("s"),
          dir: spec[0],
          ratio: spec[1],
          a: build(spec[2]),
          b: build(spec[3]),
        };
  return build(LAYOUT_TREES[layout]);
}

/** The tree without a pane: its sibling takes the space of the split they shared. */
function withoutPane(tree: SplitTree, paneId: string): SplitTree {
  if (tree.type === "pane") return tree;
  if (tree.a.type === "pane" && tree.a.id === paneId) return tree.b;
  if (tree.b.type === "pane" && tree.b.id === paneId) return tree.a;
  const a = withoutPane(tree.a, paneId);
  const b = withoutPane(tree.b, paneId);
  return a === tree.a && b === tree.b ? tree : { ...tree, a, b };
}

/** The tree with one node replaced. */
function replaceNode(
  tree: SplitTree,
  match: (node: SplitTree) => boolean,
  next: (node: SplitTree) => SplitTree,
): SplitTree {
  if (match(tree)) return next(tree);
  if (tree.type === "pane") return tree;
  const a = replaceNode(tree.a, match, next);
  const b = replaceNode(tree.b, match, next);
  return a === tree.a && b === tree.b ? tree : { ...tree, a, b };
}

const layoutOf = (tree: SplitTree): Layout => (tree.type === "pane" ? "single" : "custom");

/** The part of the state the functions below work on. */
export interface PaneState {
  layout: Layout;
  tree: SplitTree;
  panes: Pane[];
  /** The pane keyboard commands act on. Always one of `panes`. */
  focusedPane: string;
}

let counter = 0;

/** An id that does not collide with ids restored from an earlier launch. */
export function newId(prefix: string): string {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}`;
}

export interface TabOptions {
  ws?: string | null;
  ref?: string;
  /** The worktree the tab works in (`Tab.wt`). */
  wt?: string;
}

export function newTab(kind: TabKind, options: TabOptions = {}): Tab {
  const tab: Tab = { id: newId("t"), kind };
  if (kind === "agent") tab.ws = options.ws ?? null;
  if (options.ref !== undefined) tab.ref = options.ref;
  if (options.wt !== undefined) tab.wt = options.wt;
  return tab;
}

/**
 * Gives every tab that has no worktree of its own (`wt`) this one. What the
 * store does before a workspace's current worktree changes: a tab stays in
 * the folder it was opened in.
 */
export function pinWorktree(state: PaneState, wt: string): PaneState {
  if (!state.panes.some((pane) => pane.tabs.some((tab) => tab.wt === undefined))) return state;
  return {
    ...state,
    panes: state.panes.map((pane) =>
      pane.tabs.some((tab) => tab.wt === undefined)
        ? { ...pane, tabs: pane.tabs.map((tab) => (tab.wt === undefined ? { ...tab, wt } : tab)) }
        : pane,
    ),
  };
}

/** What a window starts with: one pane holding one agent tab. */
export function initialPanes(): PaneState {
  const tab = newTab("agent");
  const pane: Pane = { id: newId("p"), tabs: [tab], active: tab.id };
  return {
    layout: "single",
    tree: { type: "pane", id: pane.id },
    panes: [pane],
    focusedPane: pane.id,
  };
}

export function activeTab(pane: Pane): Tab | undefined {
  return pane.tabs.find((tab) => tab.id === pane.active) ?? pane.tabs[0];
}

export function findPane(state: PaneState, paneId: string): Pane | undefined {
  return state.panes.find((pane) => pane.id === paneId);
}

export function focusedPane(state: PaneState): Pane | undefined {
  return findPane(state, state.focusedPane) ?? state.panes[0];
}

/** The tab keyboard commands act on: the focused pane's visible tab. */
export function focusedTab(state: PaneState): Tab | undefined {
  const pane = focusedPane(state);
  return pane ? activeTab(pane) : undefined;
}

export function findTab(
  state: PaneState,
  match: (tab: Tab) => boolean,
): { pane: Pane; tab: Tab } | undefined {
  for (const pane of state.panes) {
    const tab = pane.tabs.find(match);
    if (tab) return { pane, tab };
  }
  return undefined;
}

/** One pane holding one tab: drawn with no tab strip. */
export function isSolo(state: Pick<PaneState, "panes">): boolean {
  return state.panes.length === 1 && state.panes[0]?.tabs.length === 1;
}

function withFocus(state: PaneState): PaneState {
  if (state.panes.some((pane) => pane.id === state.focusedPane)) return state;
  return { ...state, focusedPane: state.panes[0]?.id ?? "" };
}

function replacePane(state: PaneState, next: Pane): PaneState {
  return { ...state, panes: state.panes.map((pane) => (pane.id === next.id ? next : pane)) };
}

export function focusPane(state: PaneState, paneId: string): PaneState {
  if (state.focusedPane === paneId || !findPane(state, paneId)) return state;
  return { ...state, focusedPane: paneId };
}

/** What a feature may change about one of its tabs once it is open. */
export type TabPatch = Partial<Pick<Tab, "ref" | "title" | "sub" | "wt">>;

/** Changes a tab's `ref`, `title`, `sub` or `wt` in place. The tab keeps its id, so its view is not remounted. */
export function patchTab(state: PaneState, tabId: string, patch: TabPatch): PaneState {
  const hit = findTab(state, (tab) => tab.id === tabId);
  if (!hit) return state;
  const keys = Object.keys(patch) as (keyof TabPatch)[];
  if (keys.every((key) => hit.tab[key] === patch[key])) return state;
  const next: Tab = { ...hit.tab, ...patch };
  for (const key of keys) if (patch[key] === undefined) delete next[key];
  return replacePane(state, {
    ...hit.pane,
    tabs: hit.pane.tabs.map((tab) => (tab.id === tabId ? next : tab)),
  });
}

/** Gives a tab the name the user typed. Null, or nothing but spaces: back to the feature's own name. */
export function nameTab(state: PaneState, tabId: string, name: string | null): PaneState {
  const hit = findTab(state, (tab) => tab.id === tabId);
  if (!hit) return state;
  const wanted = name?.trim() ?? "";
  if ((hit.tab.name ?? "") === wanted) return state;
  const { name: _was, ...rest } = hit.tab;
  const next: Tab = wanted ? { ...rest, name: wanted } : rest;
  return replacePane(state, {
    ...hit.pane,
    tabs: hit.pane.tabs.map((tab) => (tab.id === tabId ? next : tab)),
  });
}

/**
 * Takes in tabs that were open in another stage: they go last in the focused
 * pane, and what was in front stays in front. The tabs keep their ids, so
 * their views are not remounted.
 */
export function adoptTabs(state: PaneState, tabs: Tab[]): PaneState {
  const pane = focusedPane(state);
  if (!pane || tabs.length === 0) return state;
  return replacePane(state, { ...pane, tabs: [...pane.tabs, ...tabs] });
}

/** A stage made of these tabs alone: one pane, the first tab in front. Null without tabs. */
export function stageOfTabs(tabs: Tab[]): PaneState | null {
  const first = tabs[0];
  if (!first) return null;
  const pane: Pane = { id: newId("p"), tabs, active: first.id };
  return {
    layout: "single",
    tree: { type: "pane", id: pane.id },
    panes: [pane],
    focusedPane: pane.id,
  };
}

export function activateTab(state: PaneState, paneId: string, tabId: string): PaneState {
  const pane = findPane(state, paneId);
  if (!pane?.tabs.some((tab) => tab.id === tabId)) return state;
  if (pane.active === tabId && state.focusedPane === paneId) return state;
  return { ...replacePane(state, { ...pane, active: tabId }), focusedPane: paneId };
}

export interface OpenOptions extends TabOptions {
  /** Pane to open a new tab in. Defaults to the focused pane. */
  paneId?: string;
  /** True: always a new tab, even when one like it is open. */
  fresh?: boolean;
}

/**
 * Shows a tab of this kind: jumps to the one already open that matches
 * (same `ref`; for agents, same `ws`), else opens one in the focused pane.
 * Without a `ref`, any tab of the kind matches. With a `wt`, only a tab in
 * that worktree matches (a tab with none is in `root`). A new tab works in
 * `wt`, else in `root` when one is given.
 */
export function openTab(
  state: PaneState,
  kind: TabKind,
  options: OpenOptions = {},
  /** The worktree of the stage's workspace that new tabs open in now. */
  root?: string,
): PaneState {
  if (!options.fresh) {
    const hit = findTab(state, (tab) => {
      if (tab.kind !== kind) return false;
      if (options.wt !== undefined && (tab.wt ?? root) !== options.wt) return false;
      if (kind === "agent") return (tab.ws ?? null) === (options.ws ?? null);
      return options.ref === undefined || tab.ref === options.ref;
    });
    if (hit) return activateTab(state, hit.pane.id, hit.tab.id);
  }
  const pane = (options.paneId && findPane(state, options.paneId)) || focusedPane(state);
  if (!pane) return state;
  const wt = options.wt ?? root;
  const tab = newTab(kind, wt === undefined ? options : { ...options, wt });
  return {
    ...replacePane(state, { ...pane, tabs: [...pane.tabs, tab], active: tab.id }),
    focusedPane: pane.id,
  };
}

/** Drops a pane (it has no tabs left): its sibling in the tree takes the space. */
function dropPane(state: PaneState, paneId: string): PaneState {
  const panes = state.panes.filter((pane) => pane.id !== paneId);
  const tree = withoutPane(state.tree, paneId);
  return withFocus({ ...state, panes, tree, layout: layoutOf(tree) });
}

/**
 * Closes a tab. A pane left empty goes away, and its sibling takes the space.
 * The last tab of the last pane is replaced by an agent tab: never empty.
 */
export function closeTab(
  state: PaneState,
  paneId: string,
  tabId: string,
  /** The workspace the stage belongs to, for the agent tab that takes a closed agent tab's place. */
  home: string | null = null,
): PaneState {
  const pane = findPane(state, paneId);
  if (!pane) return state;
  const index = pane.tabs.findIndex((tab) => tab.id === tabId);
  if (index < 0) return state;
  const tabs = pane.tabs.filter((tab) => tab.id !== tabId);
  if (tabs.length > 0) {
    const active = pane.active === tabId ? (tabs[Math.max(0, index - 1)]?.id ?? "") : pane.active;
    return replacePane(state, { ...pane, tabs, active });
  }
  if (state.panes.length > 1) return dropPane(state, paneId);
  // An agent tab that was closed is not shown again by the tab that takes its
  // place: that one is pinned to the workspace, which makes it an empty chat.
  const closed = pane.tabs[index];
  const tab = newTab("agent", closed?.kind === "agent" && home !== null ? { ws: home } : {});
  return replacePane(state, { ...pane, tabs: [tab], active: tab.id });
}

/** A closed tab, as much of it as is needed to bring it back. */
export interface ClosedTab {
  /** What the tab was: its kind and, where it had them, `ws`, `ref`, `title`, `sub`, `name` and `wt`. */
  tab: Omit<Tab, "id" | "dirty">;
  /** Where it was: the pane, and its place among that pane's tabs. */
  paneId: string;
  index: number;
}

/**
 * What to remember of a tab that is about to be closed, or null when there
 * is nothing to bring back: an editor tab with no file is only a prompt.
 */
export function closedTabOf(state: PaneState, paneId: string, tabId: string): ClosedTab | null {
  const pane = findPane(state, paneId);
  const index = pane?.tabs.findIndex((tab) => tab.id === tabId) ?? -1;
  const found = pane?.tabs[index];
  if (!found) return null;
  if (found.kind === "editor" && found.ref === undefined) return null;
  const { id: _id, dirty: _dirty, ...tab } = found;
  // A terminal's shell ends with its tab: the tab comes back by name, with a new shell.
  if (tab.kind === "term") delete tab.ref;
  return { tab, paneId, index };
}

/**
 * Brings a closed tab back: in the pane it was in and at its old place when
 * that pane is still there, else last in the focused pane. If a tab showing
 * the same thing was opened since (same `ref`: for an agent tab the chat,
 * whichever workspace either tab is pinned to), that tab is shown instead.
 */
export function reopenTab(state: PaneState, closed: ClosedTab): PaneState {
  const { tab } = closed;
  if (tab.ref !== undefined) {
    const open = findTab(state, (other) => other.kind === tab.kind && other.ref === tab.ref);
    if (open) return activateTab(state, open.pane.id, open.tab.id);
  }
  const home = findPane(state, closed.paneId);
  const pane = home ?? focusedPane(state);
  if (!pane) return state;
  const back: Tab = { ...tab, id: newId("t") };
  const tabs = [...pane.tabs];
  tabs.splice(home ? Math.min(Math.max(closed.index, 0), tabs.length) : tabs.length, 0, back);
  return { ...replacePane(state, { ...pane, tabs, active: back.id }), focusedPane: pane.id };
}

/** Shows the next (`1`) or previous (`-1`) tab of the focused pane, round and round. */
export function cycleTab(state: PaneState, delta: 1 | -1): PaneState {
  const pane = focusedPane(state);
  if (!pane || pane.tabs.length < 2) return state;
  const index = pane.tabs.findIndex((tab) => tab.id === activeTab(pane)?.id);
  const next = pane.tabs[(index + delta + pane.tabs.length) % pane.tabs.length];
  return next ? activateTab(state, pane.id, next.id) : state;
}

/** Focuses the next (`1`) or previous (`-1`) pane, in reading order, round and round. */
export function cyclePane(state: PaneState, delta: 1 | -1): PaneState {
  const order = treePanes(state.tree).filter((id) => findPane(state, id));
  if (order.length < 2) return state;
  const index = order.indexOf(focusedPane(state)?.id ?? "");
  const next = order[(Math.max(index, 0) + delta + order.length) % order.length];
  return next ? focusPane(state, next) : state;
}

/**
 * Moves a tab to `toPaneId` (at `index`, default last), within its pane or
 * across panes. In another pane the tab becomes the visible one; within its
 * own pane it is only reordered. A source pane left empty goes away.
 */
export function moveTab(
  state: PaneState,
  tabId: string,
  toPaneId: string,
  index?: number,
): PaneState {
  const from = findTab(state, (tab) => tab.id === tabId);
  const to = findPane(state, toPaneId);
  if (!from || !to) return state;
  const { pane: source, tab } = from;

  if (source.id === to.id) {
    const rest = source.tabs.filter((other) => other.id !== tabId);
    const at = Math.min(Math.max(index ?? rest.length, 0), rest.length);
    rest.splice(at, 0, tab);
    // A reorder: the pane keeps showing the tab it showed.
    if (rest.every((other, position) => other === source.tabs[position])) {
      return focusPane(state, to.id);
    }
    return { ...replacePane(state, { ...source, tabs: rest }), focusedPane: to.id };
  }

  const left = source.tabs.filter((other) => other.id !== tabId);
  const at = Math.min(Math.max(index ?? to.tabs.length, 0), to.tabs.length);
  const moved = [...to.tabs];
  moved.splice(at, 0, tab);
  let next = replacePane(state, { ...to, tabs: moved, active: tabId });
  next = { ...next, focusedPane: to.id };
  if (left.length === 0) return dropPane(next, source.id);
  const sourceIndex = source.tabs.findIndex((other) => other.id === tabId);
  const active =
    source.active === tabId ? (left[Math.max(0, sourceIndex - 1)]?.id ?? "") : source.active;
  return replacePane(next, { ...source, tabs: left, active });
}

/**
 * Splits a pane: the tab leaves its pane and opens in a new pane on that
 * side of the target. Splitting a pane with its own only tab changes nothing.
 */
export function splitPane(
  state: PaneState,
  targetPaneId: string,
  side: SplitSide,
  tabId: string,
): PaneState {
  const from = findTab(state, (tab) => tab.id === tabId);
  const target = findPane(state, targetPaneId);
  if (!from || !target) return state;
  const { pane: source, tab } = from;
  if (source.id === target.id && source.tabs.length === 1) return state;

  const index = source.tabs.findIndex((other) => other.id === tabId);
  const left = source.tabs.filter((other) => other.id !== tabId);
  const active = source.active === tabId ? (left[Math.max(0, index - 1)]?.id ?? "") : source.active;
  const fresh: Pane = { id: newId("p"), tabs: [tab], active: tab.id };
  const first = side === "left" || side === "top";
  const tree = replaceNode(
    state.tree,
    (node) => node.type === "pane" && node.id === target.id,
    (node) => ({
      type: "split",
      id: newId("s"),
      dir: side === "left" || side === "right" ? "row" : "col",
      ratio: 0.5,
      a: first ? { type: "pane", id: fresh.id } : node,
      b: first ? node : { type: "pane", id: fresh.id },
    }),
  );
  const next: PaneState = {
    layout: "custom",
    tree,
    panes: [
      ...state.panes.map((pane) =>
        pane.id === source.id ? { ...pane, tabs: left, active } : pane,
      ),
      fresh,
    ],
    focusedPane: fresh.id,
  };
  if (left.length > 0) return next;
  return { ...dropPane(next, source.id), layout: "custom", focusedPane: fresh.id };
}

/** Marks a tab as holding unsaved changes, or not. */
export function setTabDirty(state: PaneState, tabId: string, dirty: boolean): PaneState {
  const hit = findTab(state, (tab) => tab.id === tabId);
  if (!hit || Boolean(hit.tab.dirty) === dirty) return state;
  const tabs = hit.pane.tabs.map((tab) => {
    if (tab.id !== tabId) return tab;
    const { dirty: _was, ...rest } = tab;
    return dirty ? { ...rest, dirty: true } : rest;
  });
  return replacePane(state, { ...hit.pane, tabs });
}

/** Moves a split's divider. `ratio` is the first side's share, clamped to 0.2–0.8. */
export function setSplitRatio(state: PaneState, splitId: string, ratio: number): PaneState {
  const wanted = clampRatio(ratio);
  const tree = replaceNode(
    state.tree,
    (node) => node.type === "split" && node.id === splitId,
    (node) => (node.type === "split" && node.ratio !== wanted ? { ...node, ratio: wanted } : node),
  );
  return tree === state.tree ? state : { ...state, tree, layout: "custom" };
}

/** Kinds a new pane opens with, in order of preference. */
const NEW_PANE_KINDS: TabKind[] = ["term", "browser", "draw"];

export interface LayoutContext {
  /** The selected workspace: the one whose stage this is. */
  workspaceId: string | null;
}

/**
 * Applies a preset. Extra panes are merged into the last one kept; missing
 * panes are added, each with a tool that is not on screen yet, or else a new,
 * empty agent tab of this workspace.
 */
export function setLayout(
  state: PaneState,
  layout: LayoutPreset,
  context: LayoutContext = { workspaceId: null },
): PaneState {
  const count = LAYOUT_PANES[layout];
  // In the order they are on screen, so a preset keeps panes where they were.
  const order = treePanes(state.tree);
  const place = (pane: Pane) => {
    const at = order.indexOf(pane.id);
    return at < 0 ? order.length : at;
  };
  let panes = [...state.panes].sort((a, b) => place(a) - place(b));
  if (panes.length > count) {
    const kept = panes.slice(0, count);
    const extra = panes.slice(count).flatMap((pane) => pane.tabs);
    const last = kept[count - 1];
    if (last) kept[count - 1] = { ...last, tabs: [...last.tabs, ...extra] };
    panes = kept;
  }
  let next: PaneState = { ...state, panes, layout };
  while (next.panes.length < count) {
    const current = next;
    const kind = NEW_PANE_KINDS.find((wanted) => !findTab(current, (tab) => tab.kind === wanted));
    // Pinned to its workspace, an agent tab starts as an empty chat.
    const tab = kind ? newTab(kind) : newTab("agent", { ws: context.workspaceId });
    next = { ...next, panes: [...next.panes, { id: newId("p"), tabs: [tab], active: tab.id }] };
  }
  const tree = presetTree(
    layout,
    next.panes.map((pane) => pane.id),
  );
  return withFocus({ ...next, tree });
}

/** A stored tree, if it is well formed and holds exactly these panes. */
function sanitizeTree(value: unknown, paneIds: string[]): SplitTree | null {
  const seen = new Set<string>();
  const read = (raw: unknown): SplitTree | null => {
    const node = raw as Partial<Extract<SplitTree, { type: "split" }>> | null;
    if (!node || typeof node !== "object") return null;
    if ((node.type as string) === "pane") {
      if (typeof node.id !== "string" || seen.has(node.id) || !paneIds.includes(node.id))
        return null;
      seen.add(node.id);
      return { type: "pane", id: node.id };
    }
    if (node.type !== "split" || (node.dir !== "row" && node.dir !== "col")) return null;
    const a = read(node.a);
    const b = read(node.b);
    if (!a || !b) return null;
    return {
      type: "split",
      id: typeof node.id === "string" ? node.id : newId("s"),
      dir: node.dir,
      ratio: clampRatio(Number(node.ratio)),
      a,
      b,
    };
  };
  const tree = read(value);
  return tree && seen.size === paneIds.length ? tree : null;
}

/** A tree for panes whose stored tree is unusable: side by side, as far as presets go. */
function fallbackTree(panes: Pane[]): { tree: SplitTree; panes: Pane[]; layout: Layout } {
  const preset = (["single", "cols2", "left1right2", "grid"] as const)[
    Math.min(panes.length, 4) - 1
  ];
  const layout: LayoutPreset = preset ?? "single";
  const fitted = setLayout(
    { layout, tree: { type: "pane", id: panes[0]?.id ?? "" }, panes, focusedPane: "" },
    layout,
  );
  return { tree: fitted.tree, panes: fitted.panes, layout };
}

/** Makes stored or otherwise untrusted pane state safe to use, or returns null. */
export function sanitizePanes(value: unknown): PaneState | null {
  const raw = value as Partial<PaneState> | null;
  if (!raw || !Array.isArray(raw.panes)) return null;
  const seen = new Set<string>();
  const panes: Pane[] = [];
  for (const pane of raw.panes as Partial<Pane>[]) {
    if (!pane || typeof pane.id !== "string" || !Array.isArray(pane.tabs)) continue;
    const tabs: Tab[] = [];
    for (const tab of pane.tabs as Partial<Tab>[]) {
      if (!tab || typeof tab.id !== "string" || seen.has(tab.id)) continue;
      if (!TAB_KINDS.includes(tab.kind as TabKind)) continue;
      seen.add(tab.id);
      const clean: Tab = { id: tab.id, kind: tab.kind as TabKind };
      if (clean.kind === "agent") clean.ws = typeof tab.ws === "string" ? tab.ws : null;
      if (typeof tab.ref === "string") clean.ref = tab.ref;
      if (typeof tab.title === "string") clean.title = tab.title;
      if (typeof tab.sub === "string") clean.sub = tab.sub;
      if (typeof tab.name === "string" && tab.name.trim()) clean.name = tab.name.trim();
      if (typeof tab.wt === "string" && tab.wt) clean.wt = tab.wt;
      tabs.push(clean);
    }
    if (tabs.length === 0 || seen.has(pane.id)) continue;
    seen.add(pane.id);
    const active = tabs.some((tab) => tab.id === pane.active) ? (pane.active as string) : "";
    panes.push({ id: pane.id, tabs, active: active || (tabs[0]?.id ?? "") });
  }
  if (panes.length === 0) return null;
  const focused = typeof raw.focusedPane === "string" ? raw.focusedPane : "";
  const tree = sanitizeTree(
    raw.tree,
    panes.map((pane) => pane.id),
  );
  if (!tree) return withFocus({ ...fallbackTree(panes), focusedPane: focused });
  const preset = LAYOUT_IDS.includes(raw.layout as LayoutPreset) ? (raw.layout as Layout) : null;
  const layout = tree.type === "pane" ? "single" : (preset ?? "custom");
  return withFocus({ layout, tree, panes, focusedPane: focused });
}
