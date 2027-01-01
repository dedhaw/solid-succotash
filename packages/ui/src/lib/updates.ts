/**
 * The app's own version, and updating it from inside the app. The native side
 * is `updates_cmd` in `apps/desktop/src-tauri/src/features/updates.rs`.
 *
 * Only the Mac app has the command. In a browser tab and on a phone
 * `appVersion()` resolves to null, and nothing else here may be called.
 *
 * See docs/features/updates-ui.md.
 */
import { isTauri } from "./daemon";

/** Emitted while "install" downloads. Bytes; `total` is null when the size is unknown. */
export const UPDATE_PROGRESS_EVENT = "updates://progress";

/** A version newer than the running one. */
export interface AvailableUpdate {
  version: string;
  /** Release notes as written: plain text to show as is, never HTML. */
  notes: string | null;
  date: string | null;
}

export interface UpdateCheck {
  /** Semver of the running app. */
  current: string;
  available: AvailableUpdate | null;
}

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
}

async function updatesCmd<T>(action: "version" | "check" | "install"): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>("updates_cmd", { action, args: {} });
  } catch (error) {
    // The native side rejects with a plain string, "updates: <reason>".
    const text = error instanceof Error ? error.message : String(error);
    throw new Error(text.replace(/^updates: /, ""));
  }
}

/**
 * Semver of the running app ("0.0.0"), or null where the app cannot say: a
 * browser tab, the phone app, a desktop app from before updates. Never rejects.
 */
export async function appVersion(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const answer = await updatesCmd<{ version?: unknown } | null>("version");
    const version = answer?.version;
    return typeof version === "string" && version !== "" ? version : null;
  } catch {
    return null;
  }
}

/** Asks whether a newer version is out. Downloads nothing. Rejects with a reason to show. */
export async function checkForUpdate(): Promise<UpdateCheck> {
  const answer = await updatesCmd<UpdateCheck>("check");
  return { current: answer.current, available: answer.available ?? null };
}

/**
 * Downloads and installs the update the last `checkForUpdate()` found, then
 * restarts the app: the promise may never resolve. Rejects with a reason to
 * show ("no update was found" when the check found none).
 */
export async function installUpdate(
  onProgress?: (progress: UpdateProgress) => void,
): Promise<void> {
  let unlisten: (() => void) | undefined;
  if (onProgress) {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      unlisten = await listen<UpdateProgress>(UPDATE_PROGRESS_EVENT, (event) =>
        onProgress(event.payload),
      );
    } catch {
      // No progress then: the install itself does not need it.
    }
  }
  try {
    await updatesCmd<null>("install");
  } finally {
    unlisten?.();
  }
}

interface Parsed {
  major: number;
  minor: number;
}

function parse(version: string): Parsed | null {
  const match = /^v?(\d+)\.(\d+)(?:\.|$|[-+])/.exec(version.trim());
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null;
}

/** Major version 0 is the pre-alpha. */
export function isPreAlpha(version: string): boolean {
  return parse(version)?.major === 0;
}

/**
 * The short label for a semver: `v<major>.<minor>`, with `p-a` while it is a
 * pre-alpha. "0.0.3" is `v0.0p-a`, "1.2.0" is `v1.2`. Something that is not a
 * version is shown as it is.
 */
export function versionLabel(version: string): string {
  const parsed = parse(version);
  if (!parsed) return version.trim();
  return `v${parsed.major}.${parsed.minor}${parsed.major === 0 ? "p-a" : ""}`;
}

/** The whole version, in words: "Workspace 0.0.3 (pre-alpha)". */
export function versionName(version: string): string {
  return `Workspace ${version.trim()}${isPreAlpha(version) ? " (pre-alpha)" : ""}`;
}
