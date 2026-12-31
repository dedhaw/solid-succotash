import { getCurrentWindow } from "@tauri-apps/api/window";
import { create } from "zustand";
import { type DaemonTarget, getDaemon, isTauri, onDaemonChange } from "../lib/daemon";
import { windowChannel } from "./windowChannel";

export type DaemonStatus = "connecting" | "online" | "offline";

/**
 * State shared across features. Keep this small: anything owned by one feature
 * belongs in that feature's own store.
 *
 * Every window has its own copy. The first workspace window, its pop-outs and
 * its widgets keep `activeWorktree` the same and remember it per daemon;
 * `activeMain` is remembered for the first workspace window only. Any further
 * workspace window is on its own: see `WindowRole`.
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

const STORAGE_KEY = "workspace.shell";

/** What localStorage remembers under `STORAGE_KEY`. */
interface Saved {
  /** Active worktree by daemon key: a path only means something on its own machine. */
  worktrees: Record<string, string>;
  activeMain?: string;
}

/** Sent to the other windows when the active worktree changes. */
interface WorktreeMessage {
  type: "worktree";
  daemon: string;
  path: string | null;
}

/**
 * Names a daemon across launches. The embedded daemon listens on a new port
 * every launch, so its URL cannot be the key.
 */
export function daemonKey(target: DaemonTarget): string {
  return target.embedded ? "embedded" : target.url;
}

function load(): Saved {
  const saved: Saved = { worktrees: {} };
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<Saved> | null;
    if (typeof parsed?.activeMain === "string") saved.activeMain = parsed.activeMain;
    for (const [key, path] of Object.entries(parsed?.worktrees ?? {})) {
      if (typeof path === "string" && path) saved.worktrees[key] = path;
    }
  } catch {
    // Unreadable or missing: start empty.
  }
  return saved;
}

/** Re-reads before writing, so windows do not overwrite each other's fields. */
function save(change: (saved: Saved) => void): void {
  try {
    const saved = load();
    change(saved);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // Storage is unavailable or full: the choice lasts for this session only.
  }
}

/** The feature a pop-out window shows (`?view=<id>`), or null in a full shell window. */
function singleView(): string | null {
  return typeof window === "undefined"
    ? null
    : new URLSearchParams(window.location.search).get("view") || null;
}

/**
 * - `main`: the workspace window the app starts with. Its worktree and tab
 *   are remembered, and pop-outs follow it.
 * - `pop-out`: a `?view=<feature>` panel or widget. It has no sidebar to pick
 *   a worktree in, so it works on the main window's.
 * - `extra`: another full workspace window. It starts on the welcome screen
 *   and keeps its own worktree and tab, so two windows can work in two
 *   worktrees; nothing of it is remembered or shared.
 */
export type WindowRole = "main" | "pop-out" | "extra";

function readWindowRole(): WindowRole {
  if (typeof window === "undefined") return "main";
  if (singleView() !== null) return "pop-out";
  if (isTauri()) {
    try {
      // `main`, then `main:2`, `main:3` (see `windows.rs`).
      return getCurrentWindow().label === "main" ? "main" : "extra";
    } catch {
      return "main";
    }
  }
  // In a browser, `newWorkspaceWindow` opens the bare URL in a new tab.
  return window.opener ? "extra" : "main";
}

const role = readWindowRole();

/** What this window is among the app's windows. Fixed for the window's life. */
export function windowRole(): WindowRole {
  return role;
}

// Key of the daemon this window talks to. Unknown until `initDaemon` has run;
// the worktree is restored only then. Restoring it earlier would show a path
// before it is known whose machine it is on, and panels would ask the default
// daemon address for it.
let daemon: string | undefined;

export const useShell = create<ShellState>((set, get) => ({
  daemonStatus: "connecting",
  setDaemonStatus: (daemonStatus) => set({ daemonStatus }),

  activeWorktree: null,
  setActiveWorktree: (activeWorktree) => {
    set({ activeWorktree });
    if (role === "extra") return;
    const key = daemon ?? daemonKey(getDaemon());
    save((next) => {
      if (activeWorktree) next.worktrees[key] = activeWorktree;
      else delete next.worktrees[key];
    });
    windowChannel.post({ type: "worktree", daemon: key, path: activeWorktree } as WorktreeMessage);
  },

  activeMain: (role === "main" ? load().activeMain : undefined) ?? "terminal",
  setActiveMain: (activeMain) => {
    set({ activeMain });
    // A pop-out sets this too (to ask for a panel it does not show); that
    // must not become the main window's tab.
    if (role === "main") {
      save((next) => {
        next.activeMain = activeMain;
      });
    }
  },

  welcomeDismissed: false,
  dismissWelcome: () => set({ welcomeDismissed: true }),
  showWelcome: () => {
    // Through the setter, so it is not restored at the next launch and this
    // window's pop-outs follow.
    get().setActiveWorktree(null);
    set({ welcomeDismissed: false });
  },

  sidebarHidden: false,
  toggleSidebar: () => set((state) => ({ sidebarHidden: !state.sidebarHidden })),

  settings: null,
  openSettings: (id) => set({ settings: id ?? "" }),
  closeSettings: () => set({ settings: null }),
}));

onDaemonChange((target) => {
  const key = daemonKey(target);
  if (key === daemon) return;
  const remembered = role === "extra" ? null : (load().worktrees[key] ?? null);
  // The first target is not a switch: keep a selection made before it was known.
  const activeWorktree =
    daemon === undefined ? (useShell.getState().activeWorktree ?? remembered) : remembered;
  daemon = key;
  useShell.setState({ activeWorktree });
  if (role !== "extra" && activeWorktree && activeWorktree !== remembered) {
    save((next) => {
      next.worktrees[key] = activeWorktree;
    });
  }
});

windowChannel.subscribe((message) => {
  const sent = message as Partial<WorktreeMessage> | null;
  if (sent?.type !== "worktree" || typeof sent.daemon !== "string") return;
  if (sent.path !== null && typeof sent.path !== "string") return;
  // Only from windows on the same daemon. Before this window knows its own,
  // nothing is lost: the sender saved the change, and it is read from there.
  if (sent.daemon !== daemon) return;
  // Another workspace window has its own worktree.
  if (role === "extra") return;
  useShell.setState({ activeWorktree: sent.path });
});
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
