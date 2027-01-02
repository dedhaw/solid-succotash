/**
 * Dragging a tab: along its strip to reorder it, onto another pane's strip or
 * body to move it, onto a pane's edge to split that pane, onto a workspace's
 * row in the sidebar to move it into that workspace (`workspaceDrop.ts`).
 *
 * This is the thin pointer layer. It measures the panes, asks
 * `stageGeometry.ts` what is under the pointer and draws the answer (a ghost
 * of the tab, the strip's insertion marker, the drop zone over a body); the
 * drop itself is `moveTab` / `splitPane`. It works on the DOM the stage
 * renders and only sets what React does not own there: inline styles and
 * `data-*` attributes, never class names of tabs.
 *
 * Also here: the growing in and out of a tab, and the short loop that keeps
 * each strip's sliding highlight under its tab while tabs change width.
 */
import { flushSync } from "react-dom";
import { isSolo } from "../workspace/model";
import { useWorkspace } from "../workspace/store";
import {
  commitDrop,
  DRAG_START,
  type DropTarget,
  GAP,
  hitTest,
  type PaneBox,
  sameTarget,
  stripGap,
  zoneBox,
} from "./stageGeometry";
import {
  dropTabOnWorkspace,
  markDrop,
  rowAt,
  tabHasSomewhere,
  takesTab,
  workspaceRows,
} from "./workspaceDrop";

const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const MED = 320;

export function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Scripted motion can run: the person has not asked for less, and the engine animates elements. */
export function motionOk(): boolean {
  return typeof Element.prototype.animate === "function" && !reducedMotion();
}

// ---------- the highlight tracker ----------

/** Each mounted strip's "put the highlight (and menu) where it belongs now". */
const strips = new Set<() => void>();
let trackUntil = 0;
let trackFrame = 0;

export function registerStrip(sync: () => void): () => void {
  strips.add(sync);
  return () => {
    strips.delete(sync);
  };
}

function track() {
  for (const sync of strips) sync();
  trackFrame = performance.now() < trackUntil ? requestAnimationFrame(track) : 0;
}

/** Follows the tabs for a moment: they change width and place while they animate. */
export function startTrack(): void {
  trackUntil = performance.now() + 700;
  for (const sync of strips) sync();
  if (!trackFrame && motionOk()) trackFrame = requestAnimationFrame(track);
}

// ---------- a tab growing in and out ----------

function collapsed(): Keyframe {
  return {
    width: "0px",
    paddingLeft: "0px",
    paddingRight: "0px",
    marginLeft: "0px",
    opacity: 0,
  };
}

function full(element: HTMLElement): Keyframe {
  const style = getComputedStyle(element);
  return {
    width: `${element.offsetWidth}px`,
    paddingLeft: style.paddingLeft,
    paddingRight: style.paddingRight,
    marginLeft: style.marginLeft,
    opacity: 1,
  };
}

/**
 * Grows a tab in from nothing, or out to nothing. `done` runs when it has
 * finished (at once where there is no motion). The returned animation can be
 * cancelled; `done` does not run then.
 */
export function growTab(
  element: HTMLElement,
  entering: boolean,
  done?: () => void,
): Animation | null {
  if (!motionOk()) {
    done?.();
    return null;
  }
  const whole = full(element);
  element.dataset.anim = "";
  const animation = element.animate(entering ? [collapsed(), whole] : [whole, collapsed()], {
    duration: entering ? MED : 220,
    easing: EASE,
    fill: entering ? "none" : "forwards",
  });
  const settle = () => {
    // A drag that took the tab meanwhile keeps it clipped.
    if (!("src" in element.dataset)) delete element.dataset.anim;
  };
  animation.onfinish = () => {
    settle();
    done?.();
  };
  animation.oncancel = settle;
  return animation;
}

// ---------- the drag ----------

interface Drag {
  tabId: string;
  paneId: string;
  root: HTMLElement;
  tab: HTMLElement;
  pane: HTMLElement | null;
  ghost: HTMLElement;
  drop: HTMLElement | null;
  gx: number;
  gy: number;
  offX: number;
  offY: number;
  target: DropTarget | null;
  /** Id of the workspace whose sidebar row is under the pointer and would take the tab. */
  workspace: string | null;
  collapse: Animation | null;
  zoneShown: boolean;
  uneat: () => void;
  stop: () => void;
}

let dnd: Drag | null = null;

const liveTabs = (scope: Element) =>
  Array.from(scope.querySelectorAll<HTMLElement>(".st-tab[data-tab]:not([data-leaving])"));
const livePanes = (root: Element) =>
  Array.from(
    root.querySelectorAll<HTMLElement>(
      ".st-panes:not(.st-parked) > .st-pane[data-pane]:not(.st-leaving)",
    ),
  );
const paneOf = (root: Element, paneId: string) =>
  livePanes(root).find((pane) => pane.dataset.pane === paneId) ?? null;
const tabOf = (root: Element, tabId: string) =>
  livePanes(root)
    .flatMap(liveTabs)
    .find((tab) => tab.dataset.tab === tabId) ?? null;

/** The panes as the pointer sees them. Tab slots are where layout put them, without the drag's shift. */
function measure(root: HTMLElement): PaneBox[] {
  return livePanes(root).flatMap((pane) => {
    const body = pane.querySelector<HTMLElement>(".st-body");
    const tabs = pane.querySelector<HTMLElement>(".st-tabs");
    if (!body || !tabs) return [];
    // Where the row's content starts: the row scrolls when its tabs do not fit.
    const left = tabs.getBoundingClientRect().left - tabs.scrollLeft;
    return [
      {
        id: pane.dataset.pane ?? "",
        pane: pane.getBoundingClientRect(),
        body: body.getBoundingClientRect(),
        tabs: liveTabs(tabs).map((tab) => ({
          id: tab.dataset.tab ?? "",
          left: left + tab.offsetLeft,
          width: tab.offsetWidth,
        })),
      },
    ];
  });
}

/**
 * Call from the `pointerdown` of a tab (`tab` is its `.st-tab` element). Nothing happens until the pointer has
 * travelled a few pixels, so a click still activates the tab.
 */
export function armTabDrag(
  event: PointerEvent,
  tab: HTMLElement,
  paneId: string,
  tabId: string,
): void {
  if (event.button !== 0 || dnd) return;
  // The close button, and any control a kind's label puts in the tab, are not drag handles.
  if ((event.target as Element | null)?.closest?.("button, input, select, a, [role='menu']"))
    return;
  const x0 = event.clientX;
  const y0 = event.clientY;

  const move = (moved: PointerEvent) => {
    if (dnd) {
      moveDrag(moved);
      return;
    }
    if (Math.hypot(moved.clientX - x0, moved.clientY - y0) < DRAG_START) return;
    begin(tab, paneId, tabId, x0, y0, stop);
    if (dnd) moveDrag(moved);
    else stop();
  };
  const up = () => {
    stop();
    if (dnd) endDrag(true);
  };
  const cancel = () => {
    stop();
    if (dnd) endDrag(false);
  };
  const key = (pressed: KeyboardEvent) => {
    if (pressed.key !== "Escape" || !dnd) return;
    pressed.preventDefault();
    pressed.stopPropagation();
    cancel();
  };
  function stop() {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", cancel, true);
    window.removeEventListener("keydown", key, true);
  }
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("keydown", key, true);
}

function begin(
  tab: HTMLElement,
  paneId: string,
  tabId: string,
  x0: number,
  y0: number,
  stop: () => void,
) {
  const root = tab.closest<HTMLElement>(".st-stage");
  // A tab on its own has nowhere to go but another workspace.
  if (!root || !tab.isConnected) return;
  if (isSolo(useWorkspace.getState()) && !tabHasSomewhere(tabId)) return;
  const box = tab.getBoundingClientRect();

  // The ghost is a copy of the tab as drawn, whatever its kind's label put in it.
  const inner = tab.cloneNode(true) as HTMLElement;
  inner.className = "st-ghost-in";
  for (const name of ["data-tab", "data-anim", "data-src", "data-shift"])
    inner.removeAttribute(name);
  inner.style.transform = "";
  for (const id of inner.querySelectorAll("[id]")) id.removeAttribute("id");
  const ghost = document.createElement("div");
  ghost.className = "st-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.append(inner);
  root.append(ghost);

  // The slot it leaves closes up.
  const whole = full(tab);
  tab.dataset.anim = "";
  tab.dataset.src = "";
  const collapse =
    typeof tab.animate === "function"
      ? tab.animate([whole, collapsed()], {
          duration: reducedMotion() ? 1 : 200,
          easing: EASE,
          fill: "forwards",
        })
      : null;
  const pane = paneOf(root, paneId);
  if (pane && tab.classList.contains("st-active")) pane.dataset.srcActive = "";
  root.classList.add("st-dnd");

  // The click that ends the drag must not also activate the tab.
  const eat = (clicked: MouseEvent) => {
    clicked.stopPropagation();
    clicked.preventDefault();
    window.removeEventListener("click", eat, true);
  };
  window.addEventListener("click", eat, true);

  dnd = {
    tabId,
    paneId,
    root,
    tab,
    pane,
    ghost,
    drop: root.querySelector<HTMLElement>(".st-drop"),
    gx: 0,
    gy: 0,
    offX: x0 - box.left,
    offY: y0 - box.top,
    target: null,
    workspace: null,
    collapse,
    zoneShown: false,
    uneat: () => setTimeout(() => window.removeEventListener("click", eat, true), 0),
    stop,
  };
  startTrack();
}

function moveDrag(event: PointerEvent) {
  const drag = dnd;
  if (!drag) return;
  const stage = drag.root.getBoundingClientRect();
  drag.gx = event.clientX - stage.left - drag.offX;
  drag.gy = event.clientY - stage.top - drag.offY;
  // Over the sidebar, a workspace's row takes the tab.
  const row = rowAt(event.clientX, event.clientY, workspaceRows());
  const workspace = row && takesTab(drag.tabId, row.id) ? row.id : null;
  if (workspace !== drag.workspace) {
    drag.workspace = workspace;
    markDrop(workspace);
  }
  // The stage clips what leaves it: out there the ghost is the window's.
  const inside =
    event.clientX >= stage.left &&
    event.clientX <= stage.right &&
    event.clientY >= stage.top &&
    event.clientY <= stage.bottom;
  placeGhost(drag, !inside, stage);
  const panes = measure(drag.root);
  showTarget(
    drag,
    workspace === null ? hitTest(event.clientX, event.clientY, panes, drag) : null,
    panes,
  );
}

/** Draws the ghost at `gx`, `gy` (in the stage's space): inside the stage, or over the whole window. */
function placeGhost(drag: Drag, out: boolean, stage: DOMRect) {
  const { ghost } = drag;
  if (out !== ghost.classList.contains("st-ghost-out")) {
    // Moved in the page, its lift would play again.
    const inner = ghost.firstElementChild as HTMLElement | null;
    if (inner) inner.style.animation = "none";
    ghost.classList.toggle("st-ghost-out", out);
    (out ? document.body : drag.root).append(ghost);
  }
  const x = out ? drag.gx + stage.left : drag.gx;
  const y = out ? drag.gy + stage.top : drag.gy;
  ghost.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
}

function clearStrips(root: HTMLElement) {
  for (const mark of root.querySelectorAll<HTMLElement>(".st-mark")) delete mark.dataset.on;
  for (const tabs of root.querySelectorAll<HTMLElement>(".st-tabs")) delete tabs.dataset.gap;
  for (const tab of root.querySelectorAll<HTMLElement>(".st-tab[data-shift]")) {
    delete tab.dataset.shift;
    tab.style.transform = "";
  }
  for (const sync of strips) sync();
}

function showTarget(drag: Drag, target: DropTarget | null, panes: PaneBox[]) {
  const previous = drag.target;
  drag.target = target;
  if (sameTarget(previous, target)) return;
  clearStrips(drag.root);
  const drop = drag.drop;
  if (drop && (!target || target.zone === "strip")) {
    delete drop.dataset.on;
    drag.zoneShown = false;
  }
  if (!target) return;
  const pane = paneOf(drag.root, target.paneId);
  const box = panes.find((candidate) => candidate.id === target.paneId);
  if (!pane || !box) return;

  if (target.zone === "strip") {
    // Neighbours slide apart around an insertion marker.
    const tabs = pane.querySelector<HTMLElement>(".st-tabs");
    if (!tabs) return;
    const origin = tabs.getBoundingClientRect().left - tabs.scrollLeft;
    const { shifted, mark } = stripGap(box.tabs, drag.tabId, target.index);
    for (const tab of liveTabs(tabs)) {
      if (!shifted.includes(tab.dataset.tab ?? "")) continue;
      tab.dataset.shift = String(GAP);
      tab.style.transform = `translateX(${GAP}px)`;
    }
    // Room for them, which moves the "+" along.
    tabs.dataset.gap = "";
    const marker = tabs.querySelector<HTMLElement>(".st-mark");
    if (marker) {
      marker.style.left = `${mark - origin}px`;
      marker.dataset.on = "";
    }
    for (const sync of strips) sync();
    return;
  }

  // A body zone: the half nearest that edge, or the whole body for "move into this pane".
  if (!drop) return;
  const stage = drag.root.getBoundingClientRect();
  const zone = zoneBox(box.body, target.zone);
  // It appears in place, then glides between zones.
  if (!drag.zoneShown) drop.style.transition = "none";
  drop.style.left = `${zone.left - stage.left}px`;
  drop.style.top = `${zone.top - stage.top}px`;
  drop.style.width = `${zone.width}px`;
  drop.style.height = `${zone.height}px`;
  if (!drag.zoneShown) {
    void drop.offsetWidth;
    drop.style.transition = "";
  }
  drop.dataset.zone = target.zone;
  drop.dataset.on = "";
  drag.zoneShown = true;
}

/** The ghost flies to wherever the tab ended up (its new slot, or back home), then fades. */
function landGhost(drag: Drag, find: () => HTMLElement | null) {
  const { ghost, root } = drag;
  if (!motionOk()) {
    ghost.remove();
    return;
  }
  ghost.classList.add("st-landing");
  const start = performance.now();
  let { gx, gy } = drag;
  const tick = (now: number) => {
    const element = find();
    if (element?.isConnected && root.isConnected && (now - start) / 260 < 1) {
      const stage = root.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      gx += (box.left - stage.left - gx) * 0.26;
      gy += (box.top - stage.top - gy) * 0.26;
      ghost.style.transform = `translate(${gx.toFixed(1)}px,${gy.toFixed(1)}px)`;
      requestAnimationFrame(tick);
    } else {
      ghost.classList.add("st-gone");
      setTimeout(() => ghost.remove(), 140);
    }
  };
  requestAnimationFrame(tick);
}

function endDrag(drop: boolean, hard = false) {
  const drag = dnd;
  if (!drag) return;
  const target = drop ? drag.target : null;
  const workspace = drop ? drag.workspace : null;
  dnd = null;
  markDrop(null);
  clearStrips(drag.root);
  if (drag.drop) delete drag.drop.dataset.on;
  drag.root.classList.remove("st-dnd");
  if (drag.pane) delete drag.pane.dataset.srcActive;
  drag.uneat();

  const release = () => {
    drag.collapse?.cancel();
    delete drag.tab.dataset.src;
    delete drag.tab.dataset.anim;
  };
  if (hard) {
    release();
    drag.ghost.remove();
    return;
  }
  const find = () => tabOf(drag.root, drag.tabId);
  if (workspace !== null) {
    // Into another workspace: its stage is not on screen, so the ghost has nowhere to fly.
    let moved = false;
    flushSync(() => {
      moved = dropTabOnWorkspace(drag.tabId, workspace);
    });
    if (moved) {
      delete drag.tab.dataset.src;
      if (find() === drag.tab) release();
      drag.ghost.classList.add("st-gone");
      setTimeout(() => drag.ghost.remove(), 140);
      startTrack();
      return;
    }
  }
  // Back in the stage, where it lands.
  if (drag.ghost.classList.contains("st-ghost-out")) {
    placeGhost(drag, false, drag.root.getBoundingClientRect());
  }
  if (target) {
    // Rendered before we look for where the tab went.
    flushSync(() => commitDrop(useWorkspace.getState(), drag.tabId, target));
  }
  if (find() === drag.tab) {
    // The tab's own element comes back: a cancel, or a reorder inside its strip.
    release();
    growTab(drag.tab, true);
  } else {
    // It went to another strip; this one is on its way out, already closed up.
    delete drag.tab.dataset.src;
  }
  startTrack();
  landGhost(drag, find);
}

/** Drops whatever drag is in progress without moving anything (the stage is going away). */
export function abortTabDrag(): void {
  if (!dnd) return;
  dnd.stop();
  endDrag(false, true);
}

/** True while a tab is being dragged. */
export function tabDragActive(): boolean {
  return dnd !== null;
}
