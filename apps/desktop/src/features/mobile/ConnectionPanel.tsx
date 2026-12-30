import { useState } from "react";
import { useShell } from "../../app/store";
import { resetDaemon } from "../../lib/daemon";
import { ConnectForm } from "./ConnectForm";
import { hasChosenDaemon } from "./connect";
import { useDaemonTarget, useEmbeddedDaemon } from "./hooks";

const STATUS_TEXT = {
  connecting: "Connecting…",
  online: "Connected",
  offline: "Not reachable",
} as const;

/** Settings → Connection: which daemon this app talks to, and changing it. */
export function ConnectionPanel() {
  const target = useDaemonTarget();
  const embedded = useEmbeddedDaemon();
  const status = useShell((state) => state.daemonStatus);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const chosen = !target.embedded && hasChosenDaemon();
  const kind = target.embedded
    ? "Built into this app"
    : chosen
      ? "Another machine"
      : "Default local address (none chosen)";

  const disconnect = async () => {
    setBusy(true);
    try {
      await resetDaemon();
    } finally {
      setBusy(false);
      setEditing(false);
    }
  };

  return (
    <section className="connection" aria-labelledby="connection-title">
      <h2 id="connection-title">Connection</h2>
      <p className="connection-intro">
        Everything in Workspace runs on a daemon. This is the one this app is talking to.
      </p>

      <dl className="connection-facts">
        <dt>Daemon</dt>
        <dd className="connect-target">{target.url}</dd>
        <dt>Kind</dt>
        <dd>{kind}</dd>
        <dt>Status</dt>
        <dd className={`connection-status connection-status-${status}`}>{STATUS_TEXT[status]}</dd>
        <dt>Token</dt>
        <dd>{target.token ? "Set" : "None"}</dd>
      </dl>

      {editing ? (
        <ConnectForm
          initialAddress={chosen ? target.url : ""}
          focusOnMount
          onConnected={() => setEditing(false)}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <div className="connect-actions">
          <button type="button" className="connect-primary" onClick={() => setEditing(true)}>
            {chosen ? "Change" : "Connect to another machine"}
          </button>
          {chosen ? (
            <button
              type="button"
              className="connect-secondary"
              onClick={disconnect}
              disabled={busy}
            >
              Disconnect
            </button>
          ) : null}
        </div>
      )}

      {chosen && !editing ? (
        <p className="connect-hint">
          {embedded
            ? "Disconnecting goes back to the daemon built into this app."
            : "Disconnecting forgets this machine and its token on this device."}
        </p>
      ) : null}
      {embedded === null && !editing ? (
        <p className="connect-hint">
          This device runs no daemon of its own. Turn on your VPN to reach the machine that does.
        </p>
      ) : null}
    </section>
  );
}
