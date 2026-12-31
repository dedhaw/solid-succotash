/**
 * The Environment tray's state on screen: where the layout puts it, and
 * whether it is open. A person's choice (the arrow tab, the command) wins;
 * until they make one the tray is open in a window that has room for it and
 * pushed away in one that does not.
 */
import { useCallback } from "react";
import { selectTrayPlace, type TrayPlace, useWorkspace } from "../workspace/store";
import { useTrayFits } from "./useTrayFits";

export interface TrayState {
  /** Where the tray goes in this layout; null when the layout has none. */
  place: TrayPlace | null;
  open: boolean;
  /** Opens it, or pushes it away. */
  toggle: () => void;
}

export function useTray(): TrayState {
  const place = useWorkspace(selectTrayPlace);
  const chosen = useWorkspace((state) => state.trayOpen);
  const fits = useTrayFits(place);
  const open = place !== null && (chosen ?? fits);
  const toggle = useCallback(() => {
    if (place === null) return;
    const next = !open;
    // Back to what the window's size would do anyway: the choice is dropped,
    // so the tray follows the window again.
    useWorkspace.getState().setTrayOpen(next === fits ? null : next);
  }, [place, open, fits]);
  return { place, open, toggle };
}
