/**
 * The Environment tray floats over the stage's right side and is as tall as
 * its content, down to the window's bottom margin. A view with something
 * pinned to its bottom edge (the agent's text bar) asks here whether the tray
 * has grown down onto it, and makes room when it has.
 */
import { type RefObject, useEffect, useState } from "react";
import { useTray } from "./useTray";

/** Space kept between the tray's bottom edge and the element. */
const GAP = 8;

/**
 * True while the tray reaches down to `target`. The answer does not flip
 * back and forth: making room can only make the element taller (its text
 * wraps), which keeps it under the tray, and giving the room back can only
 * make it shorter.
 */
export function useUnderTray(target: RefObject<HTMLElement | null>): boolean {
  const tray = useTray();
  // Dropped down from the top bar it is a menu: no view makes room for it.
  const trayShown = tray.open && tray.place === "over";
  const [under, setUnder] = useState(false);

  useEffect(() => {
    const element = target.current;
    const region = document.getElementById("tray");
    const tray = region?.querySelector<HTMLElement>(".env-tray");
    if (!trayShown || !element || !region || !tray) {
      setUnder(false);
      return;
    }
    const measure = () => {
      // The region's box, not the card's: the card comes in with a transform.
      const place = region.getBoundingClientRect();
      const height = tray.offsetHeight;
      const box = element.getBoundingClientRect();
      // No tray on screen (the narrow layout removes it): nothing to clear.
      if (height === 0 || place.width === 0) {
        setUnder(false);
        return;
      }
      // Not laid out (a hidden tab): keep the last answer.
      if (box.height === 0) return;
      setUnder(place.top + height + GAP > box.top && place.left < box.right);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(tray);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [target, trayShown]);

  return under;
}
