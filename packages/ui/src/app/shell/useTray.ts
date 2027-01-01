/**
 * The Environment tray's state on screen: where the layout puts it, and
 * whether it is open.
 *
 * Over an agent or a file a person's choice (the top bar's Environment button, the command) wins;
 * until they make one the tray is open in a window that has room for it and
 * pushed away in one that does not. With anything else on the stage it is a
 * menu under the top bar's Environment button: closed until that button, or
 * the command, drops it down. The phone layout has no tray: its files and
 * changes open in tabs that are not offered there (features/offered.ts), and
 * the drawer lists the agents.
 */
import { useCallback } from "react";
import { useNarrow } from "../../features/mobile/drawer";
import { selectTrayPlace, type TrayPlace, useWorkspace } from "../workspace/store";
import { useTrayFits } from "./useTrayFits";

export interface TrayState {
  /** Where the tray goes in this layout; null with no repository open, and on a phone. */
  place: TrayPlace | null;
  open: boolean;
  /** Opens it, or pushes it away. */
  toggle: () => void;
}

export function useTray(): TrayState {
  const narrow = useNarrow();
  const wide = useWorkspace(selectTrayPlace);
  const place = narrow ? null : wide;
  const chosen = useWorkspace((state) => state.trayOpen);
  const dropped = useWorkspace((state) => state.trayMenuOpen);
  const fits = useTrayFits();
  const open = place === "menu" ? dropped : place !== null && (chosen ?? fits);
  const toggle = useCallback(() => {
    if (place === null) return;
    const next = !open;
    if (place === "menu") {
      useWorkspace.getState().setTrayMenuOpen(next);
      return;
    }
    // Back to what the window's size would do anyway: the choice is dropped,
    // so the tray follows the window again.
    useWorkspace.getState().setTrayOpen(next === fits ? null : next);
  }, [place, open, fits]);
  return { place, open, toggle };
}
