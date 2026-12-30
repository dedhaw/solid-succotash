import { create } from "zustand";

export type DaemonStatus = "connecting" | "online" | "offline";

/**
 * State shared across features. Keep this small: anything owned by one feature
 * belongs in that feature's own store.
 */
export interface ShellState {
  daemonStatus: DaemonStatus;
  setDaemonStatus: (status: DaemonStatus) => void;

  /** Absolute path of the worktree the user is looking at, on the daemon's machine. */
  activeWorktree: string | null;
  setActiveWorktree: (path: string | null) => void;

  /** Id of the visible feature in the main area. */
  activeMain: string;
  setActiveMain: (id: string) => void;

  /**
   * The welcome screen fills the main area while no worktree is selected,
   * until the user asks for the panels anyway (a terminal in the home folder).
   */
  welcomeDismissed: boolean;
  dismissWelcome: () => void;
  /** Back to the welcome screen: no worktree selected. */
  showWelcome: () => void;

  /** Desktop widths only; on a phone the sidebar is a drawer. */
  sidebarHidden: boolean;
  toggleSidebar: () => void;

  /** Id of the open settings panel, or null when settings are closed. */
  settings: string | null;
  openSettings: (id?: string) => void;
  closeSettings: () => void;
}

/** The feature a pop-out window shows (`?view=<id>`), or null in a full shell window. */
function singleView(): string | null {
  return typeof window === "undefined"
    ? null
    : new URLSearchParams(window.location.search).get("view");
}

export const useShell = create<ShellState>((set) => ({
  daemonStatus: "connecting",
  setDaemonStatus: (daemonStatus) => set({ daemonStatus }),

  activeWorktree: null,
  setActiveWorktree: (activeWorktree) => set({ activeWorktree }),

  activeMain: "terminal",
  setActiveMain: (activeMain) => set({ activeMain }),

  welcomeDismissed: false,
  dismissWelcome: () => set({ welcomeDismissed: true }),
  showWelcome: () => set({ activeWorktree: null, welcomeDismissed: false }),

  sidebarHidden: false,
  toggleSidebar: () => set((state) => ({ sidebarHidden: !state.sidebarHidden })),

  settings: null,
  openSettings: (id) => set({ settings: id ?? "" }),
  closeSettings: () => set({ settings: null }),
}));

/**
 * True while a main-area feature is what the user is looking at: its tab is
 * selected and the welcome screen is not covering it, or this is a pop-out
 * window showing only that feature. Commands that act on "the active tab"
 * are enabled by this, so one shortcut can serve several features.
 */
export function useIsFront(featureId: string): boolean {
  const selected = useShell(
    (state) =>
      state.activeMain === featureId && (state.activeWorktree !== null || state.welcomeDismissed),
  );
  return selected || singleView() === featureId;
}
