import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { useCommands } from "../../app/commands";
import { useShell } from "../../app/store";
import { getDaemon, onDaemonChange, resetDaemon } from "../../lib/daemon";

/** `round` is bumped to make the open Machines page look for machines again. */
export const useRefresh = create<{ round: number }>(() => ({ round: 0 }));

/**
 * Machines commands. They live here because the settings page, which holds the
 * rest of the feature, is only mounted while it is open.
 */
export function Background() {
  const target = useSyncExternalStore(onDaemonChange, getDaemon, getDaemon);

  useCommands([
    {
      id: "network.connect",
      title: "Connect to another machine",
      group: "Machines",
      keywords: ["daemon", "remote", "address", "tailscale", "vpn"],
      run: () => useShell.getState().openSettings("network"),
    },
    {
      id: "network.reset",
      title: "Back to this machine",
      group: "Machines",
      keywords: ["disconnect", "local", "built-in daemon"],
      // The page's own rule for its "Back to this Mac" button.
      enabled: !target.embedded,
      run: async () => {
        await resetDaemon();
      },
    },
    {
      id: "network.refresh",
      title: "Refresh machines",
      group: "Machines",
      keywords: ["reload", "discover", "peers", "network"],
      run: () => {
        // A page that opens now searches by itself; an open one needs the nudge.
        useRefresh.setState((state) => ({ round: state.round + 1 }));
        useShell.getState().openSettings("network");
      },
    },
  ]);
  return null;
}
