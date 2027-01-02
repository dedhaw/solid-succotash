/**
 * The computers a phone is paired with, on its start screen: which one it
 * shows, and a tap to another. Adding one is Settings → Connection.
 */
import { useEffect, useId, useState } from "react";
import { useShell } from "../../app/store";
import { useWorkspace } from "../../app/workspace/store";
import { api, setDaemon } from "../../lib/daemon";
import { useHandheld } from "../../lib/touch";
import {
  checkMachine,
  hostLabel,
  loadMachines,
  type SavedMachine,
  saveMachine,
} from "../network/machines";
import type { SelfInfo } from "../network/types";
import { useDaemonTarget } from "./hooks";

/**
 * What the computer the app is connected to is called: as the person named it,
 * else as it calls itself, else its address. Its own name is kept, for the
 * list of computers to show when it is another one's turn.
 */
export function useMachineName(): string {
  const { url } = useDaemonTarget();
  const handheld = useHandheld();
  const online = useShell((state) => state.daemonStatus === "online");
  const [own, setOwn] = useState<{ url: string; name: string } | null>(null);
  const saved = loadMachines().find((machine) => machine.url === url);
  const named = saved !== undefined && saved.name !== hostLabel(url);

  useEffect(() => {
    if (!handheld || !online || named) return;
    const controller = new AbortController();
    api<Partial<SelfInfo>>("/api/network/self", { signal: controller.signal }).then(
      ({ hostname }) => {
        const name = typeof hostname === "string" ? hostname.replace(/\.local$/, "") : "";
        if (!name || controller.signal.aborted) return;
        const machine = loadMachines().find((each) => each.url === url);
        if (machine) saveMachine({ ...machine, name });
        setOwn({ url, name });
      },
      // Its address will do.
      () => {},
    );
    return () => controller.abort();
  }, [handheld, online, named, url]);

  if (saved && named) return saved.name;
  return own?.url === url ? own.name : hostLabel(url);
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
