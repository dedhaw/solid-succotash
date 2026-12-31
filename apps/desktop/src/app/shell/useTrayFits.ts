/**
 * The Environment tray over a single pane needs room. In a window too narrow
 * to hold the sidebar, a readable view and the tray together, the tray starts
 * pushed away: its arrow tab at the window's edge brings it back.
 */
import { useSyncExternalStore } from "react";

/** Below this the tray starts closed: 280 of sidebar + 264 of tray leave too little between them. */
export const TRAY_MIN_WINDOW = 900;

const query = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(`(min-width: ${TRAY_MIN_WINDOW}px)`)
    : null;

/** True when the window is wide enough for the tray (and wherever that cannot be asked). */
export function useTrayFits(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const media = query();
      media?.addEventListener?.("change", changed);
      return () => media?.removeEventListener?.("change", changed);
    },
    () => query()?.matches ?? true,
    () => true,
  );
}
