import { useEffect, useState } from "react";
import { useCommands } from "../../app/commands";
import { useShell } from "../../app/store";
import { api, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { isStatus } from "./RelayPanel";
import type { RelayStatus } from "./types";

/**
 * Relay commands. They need the relay's state while the settings page is
 * closed, so this follows it for the life of the main window.
 */
export function Background() {
  const online = useShell((state) => state.daemonStatus === "online");
  const [status, setStatus] = useState<RelayStatus | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `online` asks again once the daemon is (back) up.
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      api<RelayStatus>("/api/relay/status")
        .then((next) => {
          if (!cancelled) setStatus(isStatus(next) ? next : null);
        })
        // Unknown state: the commands stay hidden.
        .catch(() => {
          if (!cancelled) setStatus(null);
        });
    };
    load();
    const unwatch = onDaemonChange(load);
    const unsubscribe = subscribe((event) => {
      if (event.kind === "status" && isStatus(event.payload)) setStatus(event.payload);
    }, "relay");
    return () => {
      cancelled = true;
      unwatch();
      unsubscribe();
    };
  }, [online]);

  const publicUrl = status?.state === "connected" ? status.public_url : null;

  useCommands([
    {
      id: "relay.disconnect",
      title: "Disconnect from the relay",
      group: "Relay",
      keywords: ["stop", "cloud agents"],
      // The page's own rule for its Disconnect button.
      enabled: status !== null && status.state !== "disconnected",
      run: async () => {
        setStatus(await api<RelayStatus>("/api/relay/disconnect", { method: "POST" }));
      },
    },
    {
      id: "relay.copyUrl",
      title: "Copy relay URL for cloud agents",
      group: "Relay",
      keywords: ["public url", "clipboard"],
      enabled: Boolean(publicUrl),
      run: async () => {
        if (publicUrl) await navigator.clipboard.writeText(publicUrl);
      },
    },
  ]);
  return null;
}
