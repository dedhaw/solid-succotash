/**
 * The computers a phone is paired with, on its start screen: which one it
 * shows, and a tap to another. Adding one is Settings → Connection.
 */
import { useId, useState } from "react";
import { useWorkspace } from "../../app/workspace/store";
import { setDaemon } from "../../lib/daemon";
import { checkMachine, hostLabel, loadMachines, type SavedMachine } from "../network/machines";
import { useDaemonTarget } from "./hooks";

/** What the computer the app is connected to is called. */
export function useMachineName(): string {
  const { url } = useDaemonTarget();
  return loadMachines().find((machine) => machine.url === url)?.name ?? hostLabel(url);
}

/** Nothing with one computer: there is no choice to make. */
export function Machines() {
  const title = useId();
  const { url } = useDaemonTarget();
  const machines = loadMachines();
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!machines.some((machine) => machine.url !== url)) return null;

  const go = async (machine: SavedMachine) => {
    if (asking !== null || machine.url === url) return;
    setAsking(machine.url);
    setError(null);
    const result = await checkMachine(machine.url, machine.token);
    setAsking(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setDaemon({ url: machine.url, token: machine.token || undefined });
    // To what is open there, not into where this phone was last.
    useWorkspace.getState().leaveRepo();
  };

  return (
    <section className="wl-section" aria-labelledby={title}>
      <h2 className="wl-heading" id={title}>
        Computers
      </h2>
      <ul className="wl-repos" aria-label="Computers">
        {machines.map((machine) => (
          <li key={machine.url}>
            <button
              type="button"
              className="wl-repo"
              aria-current={machine.url === url || undefined}
              aria-busy={asking === machine.url}
              onClick={() => void go(machine)}
            >
              <span className="wl-repo-name">{machine.name}</span>
              <span className="wl-repo-path">
                {asking === machine.url
                  ? "Connecting…"
                  : machine.url === url
                    ? "Connected"
                    : hostLabel(machine.url)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {error ? (
        <p className="wl-error wl-machine-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
