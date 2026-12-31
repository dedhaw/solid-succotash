import { create } from "zustand";
import {
  type AvailableUpdate,
  appVersion,
  checkForUpdate,
  installUpdate,
  type UpdateProgress,
} from "../../lib/updates";

/** How long after the window is up the first check runs. */
export const FIRST_CHECK_MS = 5_000;
/** And how often after that, while the app runs. */
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export interface UpdatesState {
  /** Semver of the running app. Null: this is not an app that can update itself. */
  version: string | null;
  /** What is going on right now. */
  busy: "checking" | "installing" | null;
  /** The newer version the last check found. */
  available: AvailableUpdate | null;
  /** When the last check that worked finished (ms since the epoch). */
  checkedAt: number | null;
  /** Why the last check failed. Cleared by one that works. */
  checkError: string | null;
  /** Why the last install failed. */
  installError: string | null;
  /** Bytes downloaded, while installing and once the first report is in. */
  progress: UpdateProgress | null;

  /** Reads the app's version, once. Resolves to whether there is one. */
  init: () => Promise<boolean>;
  /** Asks for a newer version. Never rejects: a failure is in `checkError`. */
  check: () => Promise<void>;
  /** Downloads, installs and restarts. Never rejects: a failure is in `installError`. */
  install: () => Promise<void>;
}

let reading: Promise<boolean> | null = null;

export const useUpdates = create<UpdatesState>((set, get) => ({
  version: null,
  busy: null,
  available: null,
  checkedAt: null,
  checkError: null,
  installError: null,
  progress: null,

  init: () => {
    reading ??= appVersion().then((version) => {
      set({ version });
      return version !== null;
    });
    return reading;
  },

  check: async () => {
    if (get().version === null || get().busy !== null) return;
    set({ busy: "checking" });
    try {
      const { current, available } = await checkForUpdate();
      set({
        busy: null,
        version: current || get().version,
        available,
        checkedAt: Date.now(),
        checkError: null,
      });
    } catch (error) {
      set({ busy: null, checkError: reason(error) });
    }
  },

  install: async () => {
    if (get().available === null || get().busy !== null) return;
    set({ busy: "installing", installError: null, progress: null });
    try {
      await installUpdate((progress) => {
        if (get().busy === "installing") set({ progress });
      });
      // Resolved without a restart yet: it is on its way. Stay as we are.
    } catch (error) {
      set({ busy: null, progress: null, installError: reason(error) });
    }
  },
}));

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether Settings has an Updates page here: see `FeatureDef.available`. */
export const updatesAvailable = {
  get: (): boolean => useUpdates.getState().version !== null,
  subscribe: (changed: () => void): (() => void) => useUpdates.subscribe(changed),
};

/** For tests: as if the app had just started. */
export function resetUpdates(): void {
  reading = null;
  useUpdates.setState({
    version: null,
    busy: null,
    available: null,
    checkedAt: null,
    checkError: null,
    installError: null,
    progress: null,
  });
}
