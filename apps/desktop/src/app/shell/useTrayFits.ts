/**
 * The Environment tray needs room. In a window too narrow to hold the
 * sidebar, a readable view and the tray together, the tray starts pushed
 * away: its arrow tab at the window's edge brings it back.
 */
import { useSyncExternalStore } from "react";
import type { TrayPlace } from "../workspace/store";

/** Below this a tray over a single pane starts closed: 280 of sidebar + 264 of tray leave too little between them. */
export const TRAY_MIN_WINDOW = 900;
/** Beside split panes the tray takes its width from them, so it needs a wider window. */
export const TRAY_MIN_WINDOW_SPLIT = 1200;

const query = (width: number) =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(`(min-width: ${width}px)`)
    : null;

/** True when the window is wide enough for the tray (and wherever that cannot be asked). */
export function useTrayFits(place: TrayPlace | null = "over"): boolean {
  const width = place === "beside" ? TRAY_MIN_WINDOW_SPLIT : TRAY_MIN_WINDOW;
  return useSyncExternalStore(
    (changed) => {
      const media = query(width);
      media?.addEventListener?.("change", changed);
      return () => media?.removeEventListener?.("change", changed);
    },
    () => query(width)?.matches ?? true,
    () => true,
  );
}
