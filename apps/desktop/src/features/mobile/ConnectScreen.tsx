import { useEffect, useState } from "react";
import { useShell } from "../../app/store";
import { ConnectForm } from "./ConnectForm";
import { hasChosenDaemon } from "./connect";
import { useDaemonTarget, useEmbeddedDaemon } from "./hooks";

/** How long "connecting" may last before we stop waiting quietly. */
const STALL_MS = 1500;

/**
 * Full-screen "which machine?" prompt. Mounted for the life of the main
 * window; shows itself only when this app has no daemon of its own (a phone,
 * or a browser tab) and the one it points at is not answering. A request to a
 * mesh address with the VPN off can hang for a minute, so a connection attempt
 * that is still pending after a moment counts as not answering.
 */
export function ConnectScreen() {
  const status = useShell((state) => state.daemonStatus);
  const embedded = useEmbeddedDaemon();
  const target = useDaemonTarget();
  const [stalled, setStalled] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (status === "online") setDismissed(false);
    if (status !== "connecting") {
      setStalled(false);
      return;
    }
    const timer = setTimeout(() => setStalled(true), STALL_MS);
    return () => clearTimeout(timer);
  }, [status]);

  const unreachable = status === "offline" || (status === "connecting" && stalled);
  if (embedded !== null || !unreachable || dismissed) return null;

  const chosen = hasChosenDaemon();
  return (
    <div className="connect-screen" role="dialog" aria-modal="true" aria-labelledby="connect-title">
      <div className="connect-card">
        <h1 id="connect-title">
          {chosen ? "Can't reach your machine" : "Connect to your machine"}
        </h1>
        {chosen ? (
          <p>
            <span className="connect-target">{target.url}</span> isn't answering. Workspace keeps
            trying; it reconnects by itself when the machine is back.
          </p>
        ) : (
          <p>
            Workspace on this device is a remote control for the Workspace daemon running on your
            Mac or server.
          </p>
        )}
        <p className="connect-vpn">
          Turn on your VPN (Tailscale, ZeroTier, NetBird or similar) on this device first. The
          daemon is only reachable through it.
        </p>
        <ConnectForm
          // Start again from what is saved whenever the target changes.
          key={target.url}
          initialAddress={chosen ? target.url : ""}
          initialToken={chosen ? (target.token ?? "") : ""}
          focusOnMount={!chosen}
          onCancel={chosen ? () => setDismissed(true) : undefined}
          cancelLabel="Keep waiting"
        />
        <details className="connect-help">
          <summary>How do I start the daemon?</summary>
          <p>On the machine you want to control, run:</p>
          <pre>
            <code>{"WORKSPACE_TOKEN=<secret> workspaced --host <vpn-address>"}</code>
          </pre>
          <p>Then enter that address and the same secret here.</p>
        </details>
      </div>
    </div>
  );
}
