/**
 * Keeps a transcript's rows clear of the Environment tray while it floats
 * over the pane: see trayExclusion.ts for the rule. This hook measures the
 * tray and the transcript, and marks the rows again when either changes size,
 * the transcript scrolls or its content changes.
 *
 * A block that steps aside gets taller, and one that comes back shorter. The
 * rows under the tray must not move for that: they are what is being read.
 * So the scroll position takes up the difference before the paint, and the
 * change shows only beside the tray.
 */
import { type RefObject, useLayoutEffect, useRef } from "react";
import { useTray } from "../../app/shell/useTray";
import {
  type Exclusion,
  exclusion,
  type Marks,
  mark,
  NO_MARKS,
  pageReader,
  plan,
} from "./trayExclusion";

/** A block that changes moves others across the tray's edge: how often they are looked at again. */
const PASSES = 4;
/** How long the rows take to step aside when the tray comes or goes (`--fast`, and a little). */
const MOVE_MS = 220;

const same = (one: Marks, other: Marks) =>
  one.wrap.length === other.wrap.length &&
  one.free.length === other.free.length &&
  one.wrap.every((element, index) => element === other.wrap[index]) &&
  one.free.every((element, index) => element === other.free[index]);

/**
 * A block under the tray that neither set of marks changes: the last one
 * that is free, since every block that steps aside or comes back is before it.
 */
function below(had: Marks, next: Marks): Element | null {
  let last: Element | null = null;
  for (const element of [...had.free, ...next.free]) {
    if (!element.isConnected) continue;
    if (!last || last.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)
      last = element;
  }
  return last;
}

/**
 * `scroller` is the transcript's scrolling element; its rows are the children
 * of the `.ag-chat` inside it. A hidden tab keeps its size, so its rows stay
 * marked and nothing moves when it comes back.
 */
export function useTrayExclusion(scroller: RefObject<HTMLElement | null>) {
  const tray = useTray();
  // Elsewhere the tray is a menu that drops down and goes: nothing steps aside for it.
  const floating = tray.open && tray.place === "over";
  /** Marks the rows again, with what was last measured. Set while the tray floats. */
  const again = useRef<(() => void) | null>(null);

  // Before the first paint, so no text is ever drawn under the tray.
  useLayoutEffect(() => {
    const node = scroller.current;
    const chat = node?.querySelector<HTMLElement>(".ag-chat");
    const region = document.getElementById("tray");
    const card = region?.querySelector<HTMLElement>(".env-tray");
    if (!floating || !node || !chat || !region || !card) return;

    const read = pageReader();
    let now: Exclusion | null = null;
    let marks: Marks = NO_MARKS;

    const apply = () => {
      for (let pass = 0; pass < PASSES; pass += 1) {
        const next = now ? plan(chat, now.edge, read) : NO_MARKS;
        if (same(marks, next)) return;
        const kept = below(marks, next);
        const top = kept?.getBoundingClientRect().top ?? 0;
        marks = mark(marks, next);
        const moved = (kept?.getBoundingClientRect().top ?? 0) - top;
        // Nothing moved: no block crossed the edge for it either.
        if (moved === 0) return;
        node.scrollTop += moved;
      }
    };

    /** The rows step aside in one short move, but only for the tray: never while scrolling. */
    let moving = 0;
    const move = () => {
      node.setAttribute("data-tray-moving", "");
      window.clearTimeout(moving);
      moving = window.setTimeout(() => node.removeAttribute("data-tray-moving"), MOVE_MS);
    };

    const measure = () => {
      const outer = node.getBoundingClientRect();
      // Not laid out (the tab went behind another): keep the last answer.
      if (outer.height === 0) return;
      // The region's box, not the card's: the card slides in with a transform.
      const place = region.getBoundingClientRect();
      const height = card.offsetHeight;
      const inner = chat.getBoundingClientRect();
      const style = getComputedStyle(chat);
      const next = exclusion(
        height > 0 && place.width > 0
          ? { left: place.left, right: place.right, top: place.top, bottom: place.top + height }
          : null,
        outer,
        {
          left: inner.left + (Number.parseFloat(style.paddingLeft) || 0),
          right: inner.right - (Number.parseFloat(style.paddingRight) || 0),
          top: inner.top,
          bottom: inner.bottom,
        },
      );
      if (next?.clear !== now?.clear) {
        move();
        if (next) node.style.setProperty("--ag-tray-clear", `${next.clear}px`);
        else node.style.removeProperty("--ag-tray-clear");
      }
      now = next;
      apply();
    };

    measure();
    again.current = apply;
    // Scroll events come once a frame at most, and a pass that changes nothing writes nothing.
    node.addEventListener("scroll", apply, { passive: true });
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(card);
    observer?.observe(node);
    // The content: a block that steps aside gets taller and moves the ones under it.
    observer?.observe(chat);
    return () => {
      again.current = null;
      node.removeEventListener("scroll", apply);
      window.removeEventListener("resize", measure);
      observer?.disconnect();
      move();
      mark(marks, NO_MARKS);
      node.style.removeProperty("--ag-tray-clear");
    };
  }, [scroller, floating]);

  // After every draw: a marked row may have been replaced by another.
  useLayoutEffect(() => {
    again.current?.();
  });
}
