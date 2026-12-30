import { create } from "zustand";
import { type DaemonTarget, getDaemon, onDaemonChange } from "../lib/daemon";
import { windowChannel } from "./windowChannel";

export type DaemonStatus = "connecting" | "online" | "offline";

/**
 * State shared across features. Keep this small: anything owned by one feature
 * belongs in that feature's own store.
 *
 * Every window (main, pop-out, widget) has its own copy. `activeWorktree` is
 * kept the same in all of them and remembered per daemon; `activeMain` is
 * remembered for the main window only.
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

const STORAGE_KEY = "workspace.shell";

/** What localStorage remembers under `STORAGE_KEY`. */
interface Saved {
  /** Key of the daemon the app last talked to. */
  daemon?: string;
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
    if (typeof parsed?.daemon === "string") saved.daemon = parsed.daemon;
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

/** False in a `?view=<feature>` window (a pop-out or widget). */
function isMainWindow(): boolean {
  if (typeof window === "undefined") return true;
  return !new URLSearchParams(window.location.search).get("view");
}

const main = isMainWindow();
const saved = load();
// The real target is only known once `initDaemon` has run. Until then assume
// the daemon of the last launch, so a new window starts on the right worktree.
let daemon = saved.daemon;

export const useShell = create<ShellState>((set) => ({
  daemonStatus: "connecting",
  setDaemonStatus: (daemonStatus) => set({ daemonStatus }),

  activeWorktree: (daemon !== undefined ? saved.worktrees[daemon] : undefined) ?? null,
  setActiveWorktree: (activeWorktree) => {
    set({ activeWorktree });
    const key = daemon ?? daemonKey(getDaemon());
    save((next) => {
      if (activeWorktree) next.worktrees[key] = activeWorktree;
      else delete next.worktrees[key];
    });
    windowChannel.post({ type: "worktree", daemon: key, path: activeWorktree } as WorktreeMessage);
  },

  activeMain: (main ? saved.activeMain : undefined) ?? "terminal",
  setActiveMain: (activeMain) => {
    set({ activeMain });
    // A pop-out sets this too (to ask for a panel it does not show); that
    // must not become the main window's tab.
    if (main) {
      save((next) => {
        next.activeMain = activeMain;
      });
    }
  },

  settings: null,
  openSettings: (id) => set({ settings: id ?? "" }),
  closeSettings: () => set({ settings: null }),
}));

onDaemonChange((target) => {
  const key = daemonKey(target);
  if (key === daemon) return;
  const remembered = load().worktrees[key] ?? null;
  // With no earlier daemon on record this is not a switch, so keep a
  // selection made before the target was known.
  const activeWorktree =
    daemon === undefined ? (useShell.getState().activeWorktree ?? remembered) : remembered;
  daemon = key;
  useShell.setState({ activeWorktree });
  save((next) => {
    next.daemon = key;
    if (activeWorktree) next.worktrees[key] = activeWorktree;
  });
});

windowChannel.subscribe((message) => {
  const sent = message as Partial<WorktreeMessage> | null;
  if (sent?.type !== "worktree" || typeof sent.daemon !== "string") return;
  if (sent.path !== null && typeof sent.path !== "string") return;
  // A window still pointed at another daemon keeps its own selection.
  if (daemon !== undefined && sent.daemon !== daemon) return;
  useShell.setState({ activeWorktree: sent.path });
});
