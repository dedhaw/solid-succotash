/**
 * The operating system's own folder UI: a "choose a folder" dialog and "show
 * this folder in the file manager" (Finder, Explorer, ...). The native side is
 * `native_cmd` in `apps/desktop/src-tauri/src/features/native.rs`.
 *
 * Both act on the machine this window is on, so they are only offered when
 * that is also the machine the daemon runs on: the desktop app talking to its
 * own embedded daemon. In a browser tab, on a phone, or in the desktop app
 * connected to another machine, a path picked here would mean nothing to the
 * daemon and a worktree's folder is not on this disk. Check `canPickFolder()`
 * / `canReveal()` and offer something else (typing a path) when they are false.
 *
 * See docs/features/native.md.
 */
import { getDaemon, isDaemonReady, isTauri } from "./daemon";

/** Thrown by `pickFolder` and `revealInFileManager` where they cannot work. */
export class NativeUnavailableError extends Error {
  constructor(what: string) {
    super(`${what} is only available in the desktop app, connected to this computer`);
    this.name = "NativeUnavailableError";
  }
}

/** The desktop app, connected to the daemon embedded in it. */
function onThisComputer(): boolean {
  // `embedded` is only ever set from the app's own `daemon_info`, which
  // fails on phones: true here implies Tauri on a desktop.
  return isTauri() && isDaemonReady() && getDaemon().embedded === true;
}

/**
 * Whether `pickFolder()` can show a dialog right now. Synchronous and cheap:
 * call it on every render. It changes when the daemon target does
 * (`onDaemonChange`), and is false until the target is known.
 */
export function canPickFolder(): boolean {
  return onThisComputer();
}

/** Whether `revealInFileManager()` can work right now. As `canPickFolder()`. */
export function canReveal(): boolean {
  return onThisComputer();
}

/** What the file manager is called here, for a "Reveal in ..." label. */
export function fileManagerName(): string {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Mac/i.test(agent)) return "Finder";
  if (/Windows/i.test(agent)) return "File Explorer";
  return "file manager";
}

async function nativeCmd<T>(action: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>("native_cmd", { action, args });
  } catch (error) {
    // The native side rejects with a plain string, "native: <reason>".
    const text = error instanceof Error ? error.message : String(error);
    throw new Error(text.replace(/^native: /, ""));
  }
}

export interface PickFolderOptions {
  /** The dialog's title, e.g. "Open a repository". At most 80 characters. */
  title?: string;
}

/**
 * Shows the system's folder dialog. Resolves to the chosen folder's absolute
 * path, or to null if the user cancelled.
 *
 * Rejects with `NativeUnavailableError` when `canPickFolder()` is false (no
 * dialog is shown), and with an `Error` if the dialog itself failed.
 */
export async function pickFolder(options: PickFolderOptions = {}): Promise<string | null> {
  if (!canPickFolder()) throw new NativeUnavailableError("Choosing a folder");
  const chosen = await nativeCmd<string | null>("pick_folder", { title: options.title });
  return chosen || null;
}

/**
 * Shows the folder at `path` in the file manager (selected in its parent
 * folder on macOS and Windows, opened on Linux). `path` must be an absolute
 * path to an existing folder; nothing else is ever opened or run.
 *
 * Rejects with `NativeUnavailableError` when `canReveal()` is false, and with
 * an `Error` whose message can be shown as is (e.g. "not a folder: /x/y")
 * when the path is refused or the file manager could not be started.
 */
export async function revealInFileManager(path: string): Promise<void> {
  if (!canReveal()) throw new NativeUnavailableError("Showing a folder");
  await nativeCmd<null>("reveal", { path });
}
