/**
 * The stage: the panes, tiled by the split tree, each with its tab strip and
 * body, and the handles between them.
 *
 * Every tab's view lives in one DOM element of its own (a "host") for as long
 * as the tab is open. The views are rendered here, in one flat list, through
 * portals into those hosts; each pane body adopts the hosts of its tabs. So a
 * view is not remounted when its tab moves to another pane or the layout
 * changes, and a hidden view keeps its state.
 */
import { type PointerEvent, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { tabKind } from "../../features/tabKinds";
import {
  activeTab,
  type Pane,
  paneRects,
  type Rect,
  type SplitInfo,
  treeSplits,
} from "../workspace/model";
import { selectSolo, useWorkspace } from "../workspace/store";
import { TabStrip } from "./TabStrip";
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

/** Renders every open tab's view into its host. */
function TabViews({ shown }: { shown: boolean }) {
  const panes = useWorkspace((state) => state.panes);
  const focusedPane = useWorkspace((state) => state.focusedPane);

  // Hosts of closed tabs go once React has let go of their portals.
  useEffect(() => {
    const open = new Set(panes.flatMap((pane) => pane.tabs.map((tab) => tab.id)));
    for (const [id, host] of hosts) {
      if (open.has(id)) continue;
      host.remove();
      hosts.delete(id);
    }
  }, [panes]);

  return panes.flatMap((pane) =>
    pane.tabs.map((tab) => {
      const { View } = tabKind(tab.kind);
      const visible = shown && activeTab(pane)?.id === tab.id;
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
}

/** Which stage edges a pane touches: those sides get the stage's own margin. */
function edges(rect: Rect) {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.001;
  return {
    "data-edge-top": near(rect.y, 0) || undefined,
    "data-edge-left": near(rect.x, 0) || undefined,
    "data-edge-right": near(rect.x + rect.w, 1) || undefined,
    "data-edge-bottom": near(rect.y + rect.h, 1) || undefined,
  };
}

const percent = (fraction: number) => `${(fraction * 100).toFixed(4)}%`;

function PaneView({ pane, rect, solo }: { pane: Pane; rect: Rect; solo: boolean }) {
  const focused = useWorkspace((state) => state.focusedPane === pane.id);
  const multi = useWorkspace((state) => state.panes.length > 1);
  const focusPane = useWorkspace((state) => state.focusPane);
  const body = useRef<HTMLDivElement>(null);
  const current = activeTab(pane);

  // Adopt this pane's tab views, and show the active one.
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    for (const tab of pane.tabs) {
      const host = hostFor(tab.id);
      if (host.parentElement !== element) element.appendChild(host);
      const on = tab.id === current?.id;
      host.classList.toggle("st-on", on);
      host.inert = !on;
      host.setAttribute("aria-hidden", on ? "false" : "true");
      host.setAttribute("aria-label", tabKind(tab.kind).label);
      host.dataset.kind = tab.kind;
    }
  }, [pane.tabs, current?.id]);

  const classes = ["st-pane"];
  if (solo) classes.push("st-solo");
  if (multi) classes.push("st-multi");
  if (focused) classes.push("st-focused");
  if (pane.tabs[0]?.id === current?.id) classes.push("st-first-active");

  return (
    <section
      className={classes.join(" ")}
      data-pane={pane.id}
      data-kind={current?.kind}
      style={{
        left: percent(rect.x),
        top: percent(rect.y),
        width: percent(rect.w),
        height: percent(rect.h),
      }}
      onPointerDownCapture={() => focusPane(pane.id)}
      onFocusCapture={() => focusPane(pane.id)}
      {...edges(rect)}
    >
      <TabStrip pane={pane} solo={solo} />
      <div className="st-body" ref={body} />
    </section>
  );
}

/** A split's divider. Dragging it moves the split's ratio. Plain: no snapping, no keyboard. */
function SplitHandle({ split }: { split: SplitInfo }) {
  const setSplitRatio = useWorkspace((state) => state.setSplitRatio);
  const { rect, dir, ratio } = split;

  const drag = (event: PointerEvent<HTMLButtonElement>) => {
    const stage = event.currentTarget.closest(".st-stage");
    if (!stage) return;
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    stage.classList.add("st-dragging");
    const move = (moved: globalThis.PointerEvent) => {
      const box = stage.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return;
      // The pointer's place within the area this split divides.
      const along =
        dir === "row"
          ? (moved.clientX - box.left - rect.x * box.width) / (rect.w * box.width)
          : (moved.clientY - box.top - rect.y * box.height) / (rect.h * box.height);
      setSplitRatio(split.id, along);
    };
    const stop = () => {
      stage.classList.remove("st-dragging");
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", stop);
      target.removeEventListener("pointercancel", stop);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", stop);
    target.addEventListener("pointercancel", stop);
  };

  const style =
    dir === "row"
      ? { left: percent(rect.x + rect.w * ratio), top: percent(rect.y), height: percent(rect.h) }
      : { top: percent(rect.y + rect.h * ratio), left: percent(rect.x), width: percent(rect.w) };
  return (
    <button
      type="button"
      className="st-handle"
      data-axis={dir === "row" ? "x" : "y"}
      style={style}
      tabIndex={-1}
      aria-label={dir === "row" ? "Resize columns" : "Resize rows"}
      onPointerDown={drag}
    />
  );
}

/** `shown` is false while the welcome screen covers the stage: nothing in it is visible then. */
export function Stage({ shown }: { shown: boolean }) {
  const panes = useWorkspace((state) => state.panes);
  const tree = useWorkspace((state) => state.tree);
  const solo = useWorkspace(selectSolo);
  const rects = paneRects(tree);
  const whole: Rect = { x: 0, y: 0, w: 1, h: 1 };

  return (
    <main className="st-stage" id="stage" inert={!shown} aria-hidden={!shown}>
      <div className="st-panes">
        {panes.map((pane) => (
          <PaneView key={pane.id} pane={pane} rect={rects[pane.id] ?? whole} solo={solo} />
        ))}
      </div>
      <div className="st-handles">
        {treeSplits(tree).map((split) => (
          <SplitHandle key={split.id} split={split} />
        ))}
      </div>
      <TabViews shown={shown} />
    </main>
  );
}
