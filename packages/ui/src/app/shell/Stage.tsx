/**
 * The stage: the panes, tiled by the split tree, each with its tab strip and
 * body, and the handles between them.
 *
 * Every tab's view lives in one DOM element of its own (a "host") for as long
 * as the tab is open. The views are rendered here, in one flat list, through
 * portals into those hosts; each pane body adopts the hosts of its tabs. So a
 * view is not remounted when its tab moves to another pane or the layout
 * changes, and a hidden view keeps its state. Dragging a tab (`tabDrag.ts`)
 * goes through the same pane actions, so it does not remount one either.
 *
 * Each workspace of the open repository has its own stage. The selected
 * one's panes are on screen; the others' (`parked` in the store) are drawn
 * too, in a layer of their own that is hidden and inert but laid out the
 * same, so their views stay mounted at their size and nothing moves in the
 * DOM when another workspace is selected.
 */
import { type KeyboardEvent, type PointerEvent, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { tabKind } from "../../features/tabKinds";
import {
  activeTab,
  isSolo,
  type Pane,
  type PaneState,
  paneRects,
  type Rect,
  type SplitInfo,
  treeSplits,
} from "../workspace/model";
import { stageKey, useWorkspace } from "../workspace/store";
import { useNamingInStrip } from "./rename";
import { dragRatio, edgesOf, HANDLE_STEP } from "./stageGeometry";
import { TabStrip, useLeaving } from "./TabStrip";
import { abortTabDrag } from "./tabDrag";
import "./stage.css";

const hosts = new Map<string, HTMLElement>();

/** The element a tab's view is rendered into. Created on first use, kept until the tab closes. */
function hostFor(tabId: string): HTMLElement {
  let host = hosts.get(tabId);
  if (!host) {
    host = document.createElement("div");
    host.className = "st-view";
    host.setAttribute("role", "tabpanel");
    host.dataset.tab = tabId;
    hosts.set(tabId, host);
  }
  return host;
}

/**
 * Renders every open tab's view into its host: the selected workspace's, and
 * those of the parked stages, which are neither visible nor focused.
 */
function TabViews({ shown }: { shown: boolean }) {
  const panes = useWorkspace((state) => state.panes);
  const parked = useWorkspace((state) => state.parked);
  const focusedPane = useWorkspace((state) => state.focusedPane);

  // Hosts of closed tabs go once React has let go of their portals. A tab of
  // a workspace that is not selected is still open.
  useEffect(() => {
    const stages = [panes, ...Object.values(parked).map((stage) => stage.panes)];
    const open = new Set(stages.flat().flatMap((pane) => pane.tabs.map((tab) => tab.id)));
    for (const [id, host] of hosts) {
      if (open.has(id)) continue;
      host.remove();
      hosts.delete(id);
    }
  }, [panes, parked]);

  const views = (list: Pane[], live: boolean) =>
    list.flatMap((pane) =>
      pane.tabs.map((tab) => {
        const { View } = tabKind(tab.kind);
        const visible = live && shown && activeTab(pane)?.id === tab.id;
        return createPortal(
          <View
            tab={tab}
            paneId={pane.id}
            visible={visible}
            focused={visible && pane.id === focusedPane}
          />,
          hostFor(tab.id),
          tab.id,
        );
      }),
    );
  return [
    ...views(panes, true),
    ...Object.values(parked).flatMap((stage) => views(stage.panes, false)),
  ];
}

/** Which stage edges a pane touches: those sides get the stage's own margin. */
function edges(rect: Rect) {
  const touches = edgesOf(rect);
  return {
    "data-edge-top": touches.top || undefined,
    "data-edge-left": touches.left || undefined,
    "data-edge-right": touches.right || undefined,
    "data-edge-bottom": touches.bottom || undefined,
  };
}

const percent = (fraction: number) => `${(fraction * 100).toFixed(4)}%`;

/** How long a pane that lost its last tab takes to fade out. */
const PANE_LEAVE_MS = 200;

interface PaneViewProps {
  pane: Pane;
  rect: Rect;
  solo: boolean;
  /** The pane keyboard commands act on. */
  focused: boolean;
  /** Its stage holds more than one pane. */
  multi: boolean;
  /** Its stage is the selected workspace's: on screen. A parked pane only keeps its views laid out. */
  live: boolean;
  /** The pane is gone from the layout and fading out: it holds no views any more. */
  leaving: boolean;
  onGone: (id: string) => void;
}

function PaneView({ pane, rect, solo, focused, multi, live, leaving, onGone }: PaneViewProps) {
  const focusPane = useWorkspace((state) => state.focusPane);
  const body = useRef<HTMLDivElement>(null);
  const current = activeTab(pane);

  // Adopt this pane's tab views, and show the active one.
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || leaving) return;
    for (const tab of pane.tabs) {
      const host = hostFor(tab.id);
      if (host.parentElement !== element) element.appendChild(host);
      const on = live && tab.id === current?.id;
      host.classList.toggle("st-on", on);
      host.inert = !on;
      host.setAttribute("aria-hidden", on ? "false" : "true");
      host.setAttribute("aria-label", tabKind(tab.kind).label);
      host.dataset.kind = tab.kind;
    }
  }, [pane.tabs, current?.id, leaving, live]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => onGone(pane.id), PANE_LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leaving, onGone, pane.id]);

  const classes = ["st-pane"];
  if (solo) classes.push("st-solo");
  if (multi) classes.push("st-multi");
  if (focused) classes.push("st-focused");
  if (leaving) classes.push("st-leaving");
  if (pane.tabs[0]?.id === current?.id) classes.push("st-first-active");

  return (
    <section
      className={classes.join(" ")}
      data-pane={pane.id}
      data-kind={current?.kind}
      inert={leaving}
      aria-hidden={leaving || undefined}
      style={{
        left: percent(rect.x),
        top: percent(rect.y),
        width: percent(rect.w),
        height: percent(rect.h),
      }}
      onPointerDownCapture={live ? () => focusPane(pane.id) : undefined}
      onFocusCapture={live ? () => focusPane(pane.id) : undefined}
      {...edges(rect)}
    >
      {/* A parked pane keeps the strip's height, so its views keep their size. */}
      {live ? (
        <TabStrip pane={pane} solo={solo} />
      ) : (
        <div className="st-strip" aria-hidden="true" />
      )}
      <div className="st-body" ref={body} />
    </section>
  );
}

/**
 * A split's divider. Dragging it moves the split's ratio by as far as the
 * pointer went; the arrow keys along its axis nudge it.
 */
function SplitHandle({ split }: { split: SplitInfo }) {
  const setSplitRatio = useWorkspace((state) => state.setSplitRatio);
  const { rect, dir, ratio } = split;
  const row = dir === "row";

  const drag = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const target = event.currentTarget;
    const stage = target.closest<HTMLElement>(".st-stage");
    if (!stage) return;
    event.preventDefault();
    try {
      target.setPointerCapture?.(event.pointerId);
    } catch {
      // The pointer is already gone: the listeners below still end the drag.
    }
    const start = { x: event.clientX, y: event.clientY, ratio };
    // While a handle is dragged nothing glides.
    stage.classList.add("st-dragging");
    target.classList.add("st-active");
    const move = (moved: globalThis.PointerEvent) => {
      const box = stage.getBoundingClientRect();
      const delta = row ? moved.clientX - start.x : moved.clientY - start.y;
      setSplitRatio(split.id, dragRatio({ dir, rect }, start.ratio, delta, box));
    };
    const stop = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", stop);
      target.removeEventListener("pointercancel", stop);
      target.classList.remove("st-active");
      // The last ratio paints before the transitions come back.
      requestAnimationFrame(() => stage.classList.remove("st-dragging"));
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", stop);
    target.addEventListener("pointercancel", stop);
  };

  const nudge = (event: KeyboardEvent<HTMLButtonElement>) => {
    const steps: Record<string, number> = row
      ? { ArrowLeft: -1, ArrowRight: 1 }
      : { ArrowUp: -1, ArrowDown: 1 };
    const step = steps[event.key];
    if (!step) return;
    event.preventDefault();
    setSplitRatio(split.id, ratio + step * HANDLE_STEP);
  };

  const style = row
    ? { left: percent(rect.x + rect.w * ratio), top: percent(rect.y), height: percent(rect.h) }
    : { top: percent(rect.y + rect.h * ratio), left: percent(rect.x), width: percent(rect.w) };
  return (
    <button
      type="button"
      className="st-handle"
      data-axis={row ? "x" : "y"}
      style={style}
      aria-label={row ? "Resize columns" : "Resize rows"}
      onPointerDown={drag}
      onKeyDown={nudge}
    />
  );
}

const WHOLE: Rect = { x: 0, y: 0, w: 1, h: 1 };

/**
 * One workspace's panes, tiled by its tree. The selected workspace's layer is
 * on screen with its split handles; a parked one is hidden and inert.
 */
function StageLayer({ stage, live }: { stage: PaneState; live: boolean }) {
  const { panes, tree, focusedPane } = stage;
  // Naming a lone agent's tab: its strip is out until the name is typed.
  const naming = useNamingInStrip();
  const solo = isSolo(stage) && !(live && naming);
  const rects = paneRects(tree);
  // A pane that lost its last tab stays where it was while it fades out.
  const [drawn, gone] = useLeaving(panes);
  const last = useRef(new Map<string, Rect>());
  for (const pane of panes) last.current.set(pane.id, rects[pane.id] ?? WHOLE);
  useEffect(() => {
    const kept = new Set(drawn.map((entry) => entry.item.id));
    for (const id of last.current.keys()) if (!kept.has(id)) last.current.delete(id);
  }, [drawn]);

  return (
    <>
      <div
        className={live ? "st-panes" : "st-panes st-parked"}
        inert={!live}
        aria-hidden={!live || undefined}
      >
        {drawn.map(({ item: pane, leaving }) => (
          <PaneView
            key={pane.id}
            pane={pane}
            rect={last.current.get(pane.id) ?? WHOLE}
            solo={solo && !leaving}
            focused={live && focusedPane === pane.id}
            multi={panes.length > 1}
            live={live}
            leaving={leaving}
            onGone={gone}
          />
        ))}
      </div>
      {live ? (
        <div className="st-handles">
          {treeSplits(tree).map((split) => (
            <SplitHandle key={split.id} split={split} />
          ))}
        </div>
      ) : null}
    </>
  );
}

/**
 * `shown` is false while the welcome screen covers the stage: nothing in it is
 * visible then. `covered`: something is over it that has the keyboard. Its
 * views are out of reach but go on as if they were in front.
 */
export function Stage({ shown, covered = false }: { shown: boolean; covered?: boolean }) {
  const layout = useWorkspace((state) => state.layout);
  const tree = useWorkspace((state) => state.tree);
  const panes = useWorkspace((state) => state.panes);
  const focusedPane = useWorkspace((state) => state.focusedPane);
  const parked = useWorkspace((state) => state.parked);
  const workspaceId = useWorkspace((state) => state.workspaceId);

  // A layer goes by its stage's key, which outlives a change of workspace id
  // (a draft that got its worktree, the stage a repository adopted), and the
  // layers keep the order they first appeared in: selecting another workspace
  // or naming a draft moves nothing in the DOM (a moved frame would load again).
  const live = stageKey(workspaceId);
  const stages = new Map<string, PaneState>([[live, { layout, tree, panes, focusedPane }]]);
  for (const [id, stage] of Object.entries(parked)) {
    if (id !== workspaceId && !stages.has(stageKey(id))) stages.set(stageKey(id), stage);
  }
  const order = useRef<string[]>([]);
  order.current = [
    ...order.current.filter((key) => stages.has(key)),
    ...[...stages.keys()].filter((key) => !order.current.includes(key)),
  ];

  // A drag does not outlive the stage.
  useEffect(() => abortTabDrag, []);

  return (
    <main className="st-stage" id="stage" inert={!shown || covered} aria-hidden={!shown}>
      {order.current.map((key) => {
        const stage = stages.get(key);
        return stage ? <StageLayer key={key} stage={stage} live={key === live} /> : null;
      })}
      <div className="st-drop" aria-hidden="true" />
      <TabViews shown={shown} />
    </main>
  );
}
