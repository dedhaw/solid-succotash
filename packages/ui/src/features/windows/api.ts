/**
 * Client for the native `windows_cmd` command, plus the browser fallback used
 * when the UI runs outside the desktop app (`make dev-web`).
 */
import { isTauri } from "../../lib/daemon";

export type WindowKind = "main" | "panel" | "widget";

/** Mirrors `WindowInfo` in `apps/desktop/src-tauri/src/features/windows.rs`. */
export interface WindowInfo {
  label: string;
  /** Feature id shown in the window; null for a full workspace window. */
  feature: string | null;
  kind: WindowKind;
  title: string;
  focused: boolean;
}

export interface PopOutOptions {
  /** A small always-on-top window with no shell chrome. */
  widget?: boolean;
  /** Open another window even if this feature already has one of this kind. */
  new?: boolean;
  /** Window title. Defaults to the feature's title. */
  title?: string;
  /** Size in logical pixels. Widgets otherwise reopen at their last size. */
  width?: number;
  height?: number;
}

/** Emitted by the native side whenever a window it opened opens or closes. */
export const WINDOWS_CHANGED = "windows:changed";

const WIDGET_SIZE = { width: 320, height: 220 };

async function command<T>(action: string, args: Record<string, unknown> = {}): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>("windows_cmd", { action, args });
}

/** The URL a pop-out window loads; `App` renders it as a single panel. */
export function viewUrl(featureId: string, widget = false): string {
  const params = new URLSearchParams({ view: featureId });
  if (widget) params.set("widget", "1");
  return `${window.location.pathname}?${params}`;
}

async function titleOf(featureId: string): Promise<string | undefined> {
  // Imported on demand: the registry imports this feature, so a static import
  // would be circular.
  const { findFeature } = await import("../registry");
  return findFeature(featureId)?.title;
}

/**
 * Opens a feature's panel in its own window, or focuses the one already open.
 * The shell's pop-out button calls this.
 */
export async function popOut(featureId: string, options: PopOutOptions = {}): Promise<void> {
  const widget = options.widget === true;

  if (isTauri()) {
    await command<WindowInfo>("open", {
      feature: featureId,
      kind: widget ? "widget" : "panel",
      new: options.new === true,
      title: options.title ?? (await titleOf(featureId)),
      width: options.width,
      height: options.height,
    });
    return;
  }

  // In a browser: a named target makes a second click reuse the same window.
  const name = `workspace-${widget ? "widget" : "panel"}-${featureId}`;
  const target = options.new ? "_blank" : name;
  const size = {
    width: options.width ?? (widget ? WIDGET_SIZE.width : undefined),
    height: options.height ?? (widget ? WIDGET_SIZE.height : undefined),
  };
  const features =
    size.width && size.height ? `popup,width=${size.width},height=${size.height}` : "";
  const opened = window.open(viewUrl(featureId, widget), target, features);
  if (!opened) throw new Error("The browser blocked the new window. Allow pop-ups for this page.");
  opened.focus?.();
}

/**
 * Opens another full workspace window: the whole shell, starting on the
 * welcome screen with no worktree selected. Every window has its own state and
 * talks to the same daemon. In a browser it opens the app in a new tab.
 */
export async function newWorkspaceWindow(): Promise<void> {
  if (isTauri()) {
    await command<WindowInfo>("open_main");
    return;
  }
  // The bare app URL: no `?view=`, so the new tab renders the full shell.
  const opened = window.open(window.location.pathname, "_blank");
  if (!opened) throw new Error("The browser blocked the new window. Allow pop-ups for this page.");
  opened.focus?.();
}

/** Open windows. Empty outside the desktop app, where they cannot be listed. */
export async function listWindows(): Promise<WindowInfo[]> {
  if (!isTauri()) return [];
  return command<WindowInfo[]>("list");
}

export async function focusWindow(label: string): Promise<void> {
  await command("focus", { label });
}

export async function closeWindow(label: string): Promise<void> {
  await command("close", { label });
}

/** Closes every panel and widget window (never a full workspace window). */
export async function closeAllWindows(kind?: "panel" | "widget"): Promise<number> {
  const { closed } = await command<{ closed: number }>("close_all", { kind });
  return closed;
}

/** Calls `listener` when a window opens or closes. Returns an unsubscribe. */
export async function onWindowsChanged(listener: () => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen(WINDOWS_CHANGED, () => listener());
}

/** Closes the window this code is running in. */
export async function closeThisWindow(): Promise<void> {
  if (isTauri()) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  } else {
    window.close();
  }
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Something went wrong.";
}
