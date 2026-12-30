import { useEffect, useState, useSyncExternalStore } from "react";
import { type DaemonTarget, embeddedDaemon, getDaemon, onDaemonChange } from "../../lib/daemon";

/** The daemon the app is pointed at right now; re-renders when it changes. */
export function useDaemonTarget(): DaemonTarget {
  return useSyncExternalStore(onDaemonChange, getDaemon, getDaemon);
}

/**
 * The daemon built into this app: `undefined` while asking, `null` when there
 * is none (a phone, or a browser tab), otherwise its address.
 */
export function useEmbeddedDaemon(): DaemonTarget | null | undefined {
  const [embedded, setEmbedded] = useState<DaemonTarget | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    embeddedDaemon().then((found) => {
      if (!cancelled) setEmbedded(found);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return embedded;
}
