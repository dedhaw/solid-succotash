/** Which file the review tab (`ReviewView.tsx`) is showing, for its list of files. */
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { FileChange } from "../environment/changes";

/** A header this close under the page's top counts as being there. */
const NEAR_TOP = 8;

/** What says that a scroll is the person's own. */
const HANDS_ON = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

/**
 * The file at the top of the page, followed as it scrolls, or the one jumped
 * to until the person scrolls on: near the page's end a file cannot get to the
 * top. `hold` says that a jump is about to happen.
 */
export function useCurrentFile(
  scroller: RefObject<HTMLElement | null>,
  sections: RefObject<Map<string, HTMLElement>>,
  files: readonly FileChange[],
): { current: string | null; hold: (path: string) => void } {
  const [current, setCurrent] = useState<string | null>(null);
  const held = useRef<string | null>(null);

  const hold = useCallback((path: string) => {
    held.current = path;
    setCurrent(path);
  }, []);

  useEffect(() => {
    const page = scroller.current;
    if (!page) return;
    let frame = 0;
    const look = () => {
      frame = 0;
      // A hidden tab has no size and says nothing.
      if (held.current !== null || page.clientHeight === 0) return;
      const line = page.getBoundingClientRect().top + NEAR_TOP;
      // The last section that starts at or above the line; they are in order.
      let low = 0;
      let high = files.length - 1;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const section = sections.current.get(files[middle]?.path ?? "");
        if (section && section.getBoundingClientRect().top <= line) low = middle;
        else high = middle - 1;
      }
      setCurrent(files[low]?.path ?? null);
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(look);
    };
    const letGo = () => {
      held.current = null;
    };
    look();
    page.addEventListener("scroll", soon, { passive: true });
    for (const kind of HANDS_ON) page.addEventListener(kind, letGo, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      page.removeEventListener("scroll", soon);
      for (const kind of HANDS_ON) page.removeEventListener(kind, letGo);
    };
  }, [scroller, sections, files]);

  const known = files.some((file) => file.path === current);
  return { current: known ? current : (files[0]?.path ?? null), hold };
}
