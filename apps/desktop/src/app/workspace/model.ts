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
  /** What the tab shows within its feature: a terminal id, a browser tab id, a file path. */
  ref?: string;
}

export interface Pane {
  id: string;
  tabs: Tab[];
  /** Id of the visible tab. */
  active: string;
}

export type Layout =
  "single" | "cols2" | "rows2" | "left1right2" | "top2bottom1" | "cols3" | "grid";

export const LAYOUT_IDS: Layout[] = [
  "single",
  "cols2",
  "rows2",
  "left1right2",
  "top2bottom1",
  "cols3",
  "grid",
];

export const LAYOUT_LABELS: Record<Layout, string> = {
  single: "Single",
  cols2: "Side by side",
  rows2: "Top and bottom",
  left1right2: "One left, two right",
  top2bottom1: "Two on top, one below",
  cols3: "Three columns",
  grid: "Two by two",
};

/** How many panes each layout holds. */
export const LAYOUT_PANES: Record<Layout, number> = {
  single: 1,
  cols2: 2,
  rows2: 2,
  left1right2: 3,
  top2bottom1: 3,
  cols3: 3,
  grid: 4,
};

/** Where a layout's dividers sit, as fractions of the stage. */
export interface Split {
  /** The vertical divider (the first one, in three columns). */
  x: number;
  /** The horizontal divider. */
  y: number;
}

export const DEFAULT_SPLIT: Record<Layout, Split> = {
  single: { x: 0.5, y: 0.5 },
  cols2: { x: 0.5, y: 0.5 },
  rows2: { x: 0.5, y: 0.5 },
  left1right2: { x: 0.5, y: 0.5 },
  top2bottom1: { x: 0.5, y: 0.58 },
  cols3: { x: 1 / 3, y: 0.5 },
  grid: { x: 0.5, y: 0.5 },
};

const MIN_SPLIT = 0.2;

export function clampSplit(split: Split): Split {
  const clamp = (value: number) => Math.min(1 - MIN_SPLIT, Math.max(MIN_SPLIT, value));
  return { x: clamp(split.x), y: clamp(split.y) };
}

/** A pane's rectangle as fractions of the stage. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The rectangles of a layout's panes, in pane order. */
export function paneRects(layout: Layout, split: Split = DEFAULT_SPLIT[layout]): Rect[] {
  const { x, y } = split;
  switch (layout) {
    case "single":
      return [{ x: 0, y: 0, w: 1, h: 1 }];
    case "cols2":
      return [
        { x: 0, y: 0, w: x, h: 1 },
        { x, y: 0, w: 1 - x, h: 1 },
      ];
    case "rows2":
      return [
        { x: 0, y: 0, w: 1, h: y },
        { x: 0, y, w: 1, h: 1 - y },
      ];
    case "left1right2":
      return [
        { x: 0, y: 0, w: x, h: 1 },
        { x, y: 0, w: 1 - x, h: y },
        { x, y, w: 1 - x, h: 1 - y },
      ];
    case "top2bottom1":
      return [
        { x: 0, y: 0, w: x, h: y },
        { x, y: 0, w: 1 - x, h: y },
        { x: 0, y, w: 1, h: 1 - y },
      ];
    case "cols3": {
      const rest = (1 - x) / 2;
      return [
        { x: 0, y: 0, w: x, h: 1 },
        { x, y: 0, w: rest, h: 1 },
        { x: x + rest, y: 0, w: rest, h: 1 },
      ];
    }
    case "grid":
      return [
        { x: 0, y: 0, w: x, h: y },
        { x: 0, y, w: x, h: 1 - y },
        { x, y: 0, w: 1 - x, h: y },
        { x, y, w: 1 - x, h: 1 - y },
      ];
  }
}

/** A divider between panes: a line at `at` along `axis`, spanning `from`..`to` on the other axis. */
export interface Handle {
  axis: "x" | "y";
  at: number;
  from: number;
  to: number;
}

/** The dividers a layout can be resized by. */
export function layoutHandles(layout: Layout, split: Split = DEFAULT_SPLIT[layout]): Handle[] {
  const { x, y } = split;
  const vertical = (from = 0, to = 1): Handle => ({ axis: "x", at: x, from, to });
  const horizontal = (from = 0, to = 1): Handle => ({ axis: "y", at: y, from, to });
  switch (layout) {
    case "single":
      return [];
    case "cols2":
    case "cols3":
      return [vertical()];
    case "rows2":
      return [horizontal()];
    case "left1right2":
      return [vertical(), horizontal(x, 1)];
    case "top2bottom1":
      return [horizontal(), vertical(0, y)];
    case "grid":
      return [vertical(), horizontal()];
  }
}

/** The part of the state the functions below work on. */
export interface PaneState {
  layout: Layout;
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
}

export function newTab(kind: TabKind, options: TabOptions = {}): Tab {
  const tab: Tab = { id: newId("t"), kind };
  if (kind === "agent") tab.ws = options.ws ?? null;
  if (options.ref !== undefined) tab.ref = options.ref;
  return tab;
}

/** What a window starts with: one pane holding one agent tab. */
export function initialPanes(): PaneState {
  const tab = newTab("agent");
  const pane: Pane = { id: newId("p"), tabs: [tab], active: tab.id };
  return { layout: "single", panes: [pane], focusedPane: pane.id };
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

/** The layout a window falls back to when a pane closes. */
function layoutFor(count: number): Layout {
  if (count >= 4) return "grid";
  if (count === 3) return "left1right2";
  return count === 2 ? "cols2" : "single";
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
 * Without a `ref`, any tab of the kind matches.
 */
export function openTab(state: PaneState, kind: TabKind, options: OpenOptions = {}): PaneState {
  if (!options.fresh) {
    const hit = findTab(state, (tab) => {
      if (tab.kind !== kind) return false;
      if (kind === "agent") return (tab.ws ?? null) === (options.ws ?? null);
      return options.ref === undefined || tab.ref === options.ref;
    });
    if (hit) return activateTab(state, hit.pane.id, hit.tab.id);
  }
  const pane = (options.paneId && findPane(state, options.paneId)) || focusedPane(state);
  if (!pane) return state;
  const tab = newTab(kind, options);
  return {
    ...replacePane(state, { ...pane, tabs: [...pane.tabs, tab], active: tab.id }),
    focusedPane: pane.id,
  };
}

/** Drops a pane that has no tabs left and picks the layout for what remains. */
function dropPane(state: PaneState, paneId: string): PaneState {
  const panes = state.panes.filter((pane) => pane.id !== paneId);
  return withFocus({ ...state, panes, layout: layoutFor(panes.length) });
}

/**
 * Closes a tab. A pane left empty goes away, and the layout shrinks to fit.
 * The last tab of the last pane is replaced by an agent tab: never empty.
 */
export function closeTab(state: PaneState, paneId: string, tabId: string): PaneState {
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
  const tab = newTab("agent");
  return replacePane(state, { ...pane, tabs: [tab], active: tab.id });
}

/**
 * Moves a tab to `toPaneId` (at `index`, default last), within its pane or
 * across panes. The tab becomes the visible one there. A source pane left
 * empty goes away.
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
    return { ...replacePane(state, { ...source, tabs: rest, active: tabId }), focusedPane: to.id };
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

/** Kinds a new pane opens with, in order of preference. */
const NEW_PANE_KINDS: TabKind[] = ["term", "browser", "draw"];

export interface LayoutContext {
  /** Ids of the open repository's workspaces. */
  workspaces: string[];
  /** The selected workspace. */
  workspaceId: string | null;
}

/**
 * Changes the split layout. Extra panes are merged into the last one kept;
 * missing panes are added, each with a tool that is not on screen yet, or
 * else an agent for a workspace that is not.
 */
export function setLayout(
  state: PaneState,
  layout: Layout,
  context: LayoutContext = { workspaces: [], workspaceId: null },
): PaneState {
  const count = LAYOUT_PANES[layout];
  let panes = state.panes;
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
    let tab: Tab;
    if (kind) {
      tab = newTab(kind);
    } else {
      const shown = (id: string) =>
        findTab(
          current,
          (other) => other.kind === "agent" && (other.ws ?? context.workspaceId) === id,
        );
      tab = newTab("agent", { ws: context.workspaces.find((id) => !shown(id)) ?? null });
    }
    next = { ...next, panes: [...next.panes, { id: newId("p"), tabs: [tab], active: tab.id }] };
  }
  return withFocus(next);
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
      tabs.push(clean);
    }
    if (tabs.length === 0 || seen.has(pane.id)) continue;
    seen.add(pane.id);
    const active = tabs.some((tab) => tab.id === pane.active) ? (pane.active as string) : "";
    panes.push({ id: pane.id, tabs, active: active || (tabs[0]?.id ?? "") });
  }
  if (panes.length === 0) return null;
  const wanted = LAYOUT_IDS.includes(raw.layout as Layout) ? (raw.layout as Layout) : null;
  const layout = wanted && LAYOUT_PANES[wanted] === panes.length ? wanted : layoutFor(panes.length);
  // More panes than any layout holds: fold the rest into the fourth.
  const fitted = setLayout({ layout, panes, focusedPane: "" }, layout);
  const focused = typeof raw.focusedPane === "string" ? raw.focusedPane : "";
  return withFocus({ ...fitted, focusedPane: focused });
}
