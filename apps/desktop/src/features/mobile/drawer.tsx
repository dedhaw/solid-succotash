/**
 * The sidebar as a slide-over drawer on narrow screens. `App.tsx` renders
 * these pieces; the layout itself is in `app/mobile.css`.
 */

import { PanelLeft } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { isComposing } from "../../app/commands";
import { useShell } from "../../app/store";
import { activeTab } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";

/** Must match the media query in `app/mobile.css`. */
export const NARROW_QUERY =
  "(max-width: 700px), (max-height: 500px) and (hover: none) and (pointer: coarse)";

function media(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(NARROW_QUERY)
    : null;
}

function subscribeNarrow(onChange: () => void): () => void {
  const query = media();
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

/** True when the shell is in its one-column (phone) layout. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => media()?.matches ?? false,
    () => false,
  );
}

interface DrawerState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useDrawerStore = create<DrawerState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

/**
 * Makes the sidebar usable: opens the drawer on a narrow screen, brings the
 * column back elsewhere. For commands that put the keyboard in a sidebar form.
 */
export function revealSidebar(): void {
  if (window.matchMedia?.(NARROW_QUERY).matches) useDrawerStore.getState().setOpen(true);
  else if (useShell.getState().sidebarHidden) useShell.getState().toggleSidebar();
}

/**
 * Drawer state for the shell: `undefined` at desktop widths (the sidebar is a
 * normal column), otherwise `"open"` or `"closed"`. Also closes the drawer on
 * Escape and when the user picks something that changes the main area.
 */
export function useDrawer(): "open" | "closed" | undefined {
  const narrow = useNarrow();
  const open = useDrawerStore((state) => state.open);
  const setOpen = useDrawerStore((state) => state.setOpen);

  useEffect(() => {
    if (!narrow) setOpen(false);
  }, [narrow, setOpen]);

  useEffect(() => {
    if (!narrow || !open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isComposing(event)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    // Choosing a worktree, or anything that switches the main tab (opening a
    // file, focusing a terminal), is the end of a trip to the sidebar.
    const unsubscribe = useShell.subscribe((state, previous) => {
      if (
        state.activeWorktree !== previous.activeWorktree ||
        state.activeMain !== previous.activeMain ||
        (state.settings !== null && previous.settings === null)
      ) {
        setOpen(false);
      }
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      unsubscribe();
    };
  }, [narrow, open, setOpen]);

  if (!narrow) return undefined;
  return open ? "open" : "closed";
}

/** What is in front on the stage: the focused pane's tab and what it shows. */
function inFront(state: ReturnType<typeof useWorkspace.getState>): string {
  const pane = state.panes.find((one) => one.id === state.focusedPane) ?? state.panes[0];
  const tab = pane && activeTab(pane);
  return `${tab?.id} ${tab?.ref}`;
}

/**
 * Closes the Environment tray when something chosen in it (a file, an agent,
 * the review) comes to the front: on a narrow screen it covers the stage.
 */
export function useTrayGivesWay(): void {
  const narrow = useNarrow();
  const open = useWorkspace((state) => state.trayMenuOpen);
  useEffect(() => {
    if (!narrow || !open) return;
    return useWorkspace.subscribe((state, previous) => {
      if (inFront(state) !== inFront(previous)) state.setTrayMenuOpen(false);
    });
  }, [narrow, open]);
}

/** Top-bar button that opens the sidebar drawer. Renders nothing at desktop widths. */
export function DrawerButton() {
  const narrow = useNarrow();
  const open = useDrawerStore((state) => state.open);
  const setOpen = useDrawerStore((state) => state.setOpen);
  if (!narrow) return null;
  return (
    <button
      type="button"
      className="icon-button drawer-button"
      aria-expanded={open}
      aria-controls="sidebar"
      onClick={() => setOpen(!open)}
    >
      <PanelLeft size={18} aria-hidden="true" />
      <span className="sr-only">Sidebar</span>
    </button>
  );
}

/** Dims the page behind the open drawer; tapping it closes the drawer. */
export function DrawerScrim() {
  const narrow = useNarrow();
  const open = useDrawerStore((state) => state.open);
  const setOpen = useDrawerStore((state) => state.setOpen);
  if (!narrow || !open) return null;
  return (
    <button type="button" className="drawer-scrim" tabIndex={-1} onClick={() => setOpen(false)}>
      <span className="sr-only">Close sidebar</span>
    </button>
  );
}
