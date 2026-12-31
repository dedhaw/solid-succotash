/**
 * The Environment tray floats over the stage's right side. In a window too
 * narrow to hold the sidebar, a readable view and the tray together, the tray
 * stays away.
 */
import { useSyncExternalStore } from "react";

/** Below this the tray is not drawn: 280 of sidebar + 264 of tray leave too little between them. */
export const TRAY_MIN_WINDOW = 900;

const query = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(`(min-width: ${TRAY_MIN_WINDOW}px)`)
    : null;

function subscribe(changed: () => void): () => void {
  const media = query();
  media?.addEventListener?.("change", changed);
  return () => media?.removeEventListener?.("change", changed);
}

/** True when the window is wide enough for the tray (and wherever that cannot be asked). */
export function useTrayFits(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? true,
    () => true,
  );
}
