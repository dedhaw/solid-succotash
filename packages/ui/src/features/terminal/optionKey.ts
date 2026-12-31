/**
 * What the Option key does in a terminal on a Mac: type the character the
 * keyboard layout has there (the default), or send Escape before the key, as
 * the Meta key of old keyboards did. It is about this Mac's keyboard, so it is
 * kept here and not by the daemon.
 */
import { create } from "zustand";

const KEY = "terminal.optionIsMeta";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) === "true";
  } catch {
    return false;
  }
}

export const useOptionKey = create<{ meta: boolean; setMeta: (meta: boolean) => void }>((set) => ({
  meta: load(),
  setMeta: (meta) => {
    set({ meta });
    try {
      localStorage.setItem(KEY, String(meta));
    } catch {
      // No storage: it holds until the window closes.
    }
  },
}));

// Changed in another window.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === KEY || event.key === null) useOptionKey.setState({ meta: load() });
  });
}
