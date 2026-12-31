/**
 * Keeps native webviews over their DOM rectangles.
 *
 * A native webview floats above the page, so nothing tells it that the element
 * it covers moved, or that the app drew something over that element. A
 * `ResizeObserver` sees a change of size, not of position: a pane gliding to
 * another place, the stage sliding as the sidebar opens. So each view gives
 * `follow` a function that re-reads its rectangle, and this module calls it
 *
 * - on every animation frame for a short while after anything that can move
 *   or cover a pane: a CSS transition or animation starting or ending, a
 *   window resize, a key or pointer press, a drag;
 * - for as long as that function keeps reporting a change;
 * - a few times a second otherwise, for what arrives unannounced (a toast).
 */

import type { Bounds } from "./native";

/** Re-reads the view's place. True when it had to move, show or hide its webview. */
export type Follower = () => boolean;

/** How long to watch every frame after a trigger: longer than the shell's slowest motion. */
const WATCH_MS = 700;
/** How long to keep watching after the last frame in which something moved. */
const SETTLE_MS = 250;
/** The slow check for changes nothing announced. */
const IDLE_MS = 300;

const followers = new Set<Follower>();
let frame = 0;
let watchUntil = 0;
let idle: ReturnType<typeof setInterval> | null = null;

function now(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

function tick(): void {
  frame = 0;
  let moved = false;
  for (const follower of [...followers]) moved = follower() || moved;
  if (moved) watchUntil = Math.max(watchUntil, now() + SETTLE_MS);
  if (followers.size > 0 && now() < watchUntil) frame = requestAnimationFrame(tick);
}

/** Checks on the next frame, and every frame for `ms` after that. */
export function watch(ms: number = WATCH_MS): void {
  if (followers.size === 0) return;
  watchUntil = Math.max(watchUntil, now() + ms);
  if (!frame) frame = requestAnimationFrame(tick);
}

const onTrigger = () => watch();
const onDrag = (event: PointerEvent) => {
  if (event.buttons !== 0) watch(SETTLE_MS);
};

const WINDOW_EVENTS = ["resize", "pointerdown", "pointerup", "keydown", "keyup"] as const;
const MOTION_EVENTS = [
  "transitionrun",
  "transitionend",
  "transitioncancel",
  "animationstart",
  "animationend",
] as const;

function install(): void {
  for (const name of WINDOW_EVENTS) window.addEventListener(name, onTrigger, true);
  for (const name of MOTION_EVENTS) document.addEventListener(name, onTrigger, true);
  window.addEventListener("pointermove", onDrag, true);
  idle = setInterval(() => watch(0), IDLE_MS);
}

function uninstall(): void {
  for (const name of WINDOW_EVENTS) window.removeEventListener(name, onTrigger, true);
  for (const name of MOTION_EVENTS) document.removeEventListener(name, onTrigger, true);
  window.removeEventListener("pointermove", onDrag, true);
  if (idle !== null) clearInterval(idle);
  idle = null;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  watchUntil = 0;
}

/** Calls `follower` whenever its view may have moved. Returns a function that stops it. */
export function follow(follower: Follower): () => void {
  if (followers.size === 0) install();
  followers.add(follower);
  watch();
  return () => {
    followers.delete(follower);
    if (followers.size === 0) uninstall();
  };
}

// ---------- is something drawn over the view? ----------

/** Things the app raises over the stage. Anything else is caught by the point samples. */
const OVERLAYS = [
  ".ws-menu",
  ".ov-toast",
  ".ov-scrim",
  ".palette",
  '[role="menu"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  "[popover]",
].join(",");

/** Sample points per side: a 5 × 5 grid, kept off the very edge. */
const GRID = 5;
const EDGE = 0.04;

function drawn(element: Element): boolean {
  const check = (element as Element & { checkVisibility?: (options?: object) => boolean })
    .checkVisibility;
  if (typeof check !== "function") return true;
  return check.call(element, { opacityProperty: true, visibilityProperty: true });
}

/**
 * True when the app is drawing something over `element`'s rectangle: a menu,
 * a dialog, a toast, the command palette, a drop zone. Two tests, because
 * neither is enough alone: the rectangles of the known kinds of overlay (a
 * small menu can fall between sample points), and what the page says is on
 * top at a grid of points (catches kinds nobody listed here).
 */
export function isCovered(element: HTMLElement, bounds: Bounds): boolean {
  const rect = {
    left: bounds.x,
    top: bounds.y,
    right: bounds.x + bounds.width,
    bottom: bounds.y + bounds.height,
    width: bounds.width,
    height: bounds.height,
  };
  for (const overlay of document.querySelectorAll(OVERLAYS)) {
    if (element.contains(overlay) || overlay.contains(element) || !drawn(overlay)) continue;
    const box = overlay.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    const apart =
      box.right <= rect.left ||
      box.left >= rect.right ||
      box.bottom <= rect.top ||
      box.top >= rect.bottom;
    if (!apart) return true;
  }
  if (typeof document.elementFromPoint !== "function") return false;
  for (let row = 0; row < GRID; row += 1) {
    for (let column = 0; column < GRID; column += 1) {
      const x = rect.left + rect.width * (EDGE + ((1 - 2 * EDGE) * column) / (GRID - 1));
      const y = rect.top + rect.height * (EDGE + ((1 - 2 * EDGE) * row) / (GRID - 1));
      const top = document.elementFromPoint(x, y);
      // Nothing there: the point is outside the window. An ancestor: the view
      // itself is not taking pointer events just now, which hides nothing.
      if (top && !element.contains(top) && !top.contains(element)) return true;
    }
  }
  return false;
}
