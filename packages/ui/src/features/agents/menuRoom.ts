/**
 * How tall a menu over the text bar may be: as tall as the room between it and
 * the top of its pane, which is little while a phone's keyboard is up. It goes
 * into `--ag-menu-room`, which agent.css reads on small screens.
 */
import { type RefObject, useLayoutEffect } from "react";
import { menuRoom } from "./composer";

export function useMenuRoom(menu: RefObject<HTMLElement | null>, open: boolean): void {
  useLayoutEffect(() => {
    const node = menu.current;
    const root = node?.closest(".ag-root");
    // What it is placed against: the selector, or the effort pill.
    const anchor = node?.parentElement;
    if (!open || !node || !root || !anchor) return;
    const measure = () => {
      const room = anchor.getBoundingClientRect().top - root.getBoundingClientRect().top;
      node.style.setProperty("--ag-menu-room", `${menuRoom(room)}px`);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    // The keyboard came or went.
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [menu, open]);
}
