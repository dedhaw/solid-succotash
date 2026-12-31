/**
 * Makes room for the on-screen keyboard.
 *
 * iOS does not resize the page when the keyboard opens: it lays the keyboard
 * over the page and pans the page until the focused field shows, taking the
 * top bar off the screen. Here the covered height goes into `--keyboard-h`
 * instead, `app/mobile.css` ends the layout above it, and the pan is undone.
 */
import { TOUCH_QUERY } from "../../lib/touch";

/** Less than this is a browser's own toolbar coming or going, not a keyboard. */
const MIN_KEYBOARD_PX = 80;

/** Height of the part of the page the keyboard covers, 0 when it is closed. */
export function coveredHeight(pageHeight: number, view: { height: number; scale: number }): number {
  const covered = Math.round(pageHeight - view.height * view.scale);
  return covered >= MIN_KEYBOARD_PX ? covered : 0;
}

/** Follows the keyboard until the returned function is called. */
export function followKeyboard(): () => void {
  const view = window.visualViewport;
  if (!view || !window.matchMedia?.(TOUCH_QUERY).matches) return () => {};
  const root = document.documentElement;
  let last = 0;

  const update = () => {
    // Not `innerHeight`: iOS shrinks that with the keyboard.
    const covered = coveredHeight(root.clientHeight, view);
    if (covered !== last) {
      last = covered;
      root.style.setProperty("--keyboard-h", `${covered}px`);
      root.toggleAttribute("data-keyboard", covered > 0);
      // The field may now be below the end of the panel it scrolls in.
      if (covered > 0) document.activeElement?.scrollIntoView({ block: "nearest" });
    }
    if (covered > 0 && (view.offsetTop > 0 || window.scrollY > 0)) window.scrollTo(0, 0);
  };

  view.addEventListener("resize", update);
  view.addEventListener("scroll", update);
  update();
  return () => {
    view.removeEventListener("resize", update);
    view.removeEventListener("scroll", update);
    root.style.removeProperty("--keyboard-h");
    root.removeAttribute("data-keyboard");
  };
}
