import { useWorkspace } from "../workspace/store";

/**
 * Something in the Environment tray has opened a tab: as a menu, the tray
 * would lie over what it opened, so it closes. Over a full agent view the
 * tray is not a menu and stays as it is.
 */
export function leaveTrayMenu(): void {
  useWorkspace.getState().setTrayMenuOpen(false);
}
