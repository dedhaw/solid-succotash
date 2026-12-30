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

  /** Id of the open settings panel, or null when settings are closed. */
  settings: string | null;
  openSettings: (id?: string) => void;
  closeSettings: () => void;
}

export const useShell = create<ShellState>((set) => ({
  daemonStatus: "connecting",
  setDaemonStatus: (daemonStatus) => set({ daemonStatus }),

  activeWorktree: null,
  setActiveWorktree: (activeWorktree) => set({ activeWorktree }),

  activeMain: "terminal",
  setActiveMain: (activeMain) => set({ activeMain }),

  settings: null,
  openSettings: (id) => set({ settings: id ?? "" }),
  closeSettings: () => set({ settings: null }),
}));
