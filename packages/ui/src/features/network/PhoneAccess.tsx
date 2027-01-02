import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderMark } from "../../app/ui/Loader";
import { api } from "../../lib/daemon";
import { PairAddresses } from "./PairCode";
import { type PhoneAccess as Access, DEFAULT_DAEMON_PORT } from "./types";

/** How often the addresses are read again: a VPN can come up, or go. */
const POLL_MS = 5000;

/**
 * The switch that lets a phone reach the daemon inside the Mac app, and where
 * (`crates/daemon/src/phone.rs`). Only for that daemon: `workspaced` listens
 * where it was told to when it was started.
 */
export function PhoneAccess() {
  const [access, setAccess] = useState<Access | null>(null);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An answer from before the last change would show the switch as it was.
  const round = useRef(0);

  const read = useCallback(async () => {
    const mine = round.current;
    try {
      const now = await api<Access>("/api/network/phone");
      if (mine === round.current && Array.isArray(now?.urls)) setAccess(now);
    } catch {
      // What is shown stays. That the daemon is gone is said above.
    }
  }, []);

  useEffect(() => {
    void read();
    const timer = setInterval(read, POLL_MS);
    return () => {
      clearInterval(timer);
      round.current += 1;
    };
  }, [read]);

  const change = async (on: boolean) => {
    round.current += 1;
    const mine = round.current;
    setChanging(true);
    setError(null);
    try {
      const now = await api<Access>("/api/network/phone", { method: "PUT", body: { on } });
      if (mine === round.current) setAccess(now);
    } catch (cause) {
      if (mine !== round.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      void read();
    } finally {
      setChanging(false);
    }
  };

  if (!access) return null;
  const urls = access.local_url ? [...access.urls, access.local_url] : access.urls;
  return (
    <div className="net-self">
      <label className="net-switch">
        <input
          type="checkbox"
          role="switch"
          checked={access.on}
          aria-checked={access.on}
          disabled={changing}
          onChange={(event) => change(event.target.checked)}
        />
        Let your phone connect
        {changing ? <LoaderMark /> : null}
      </label>
      <p className="net-note">
        Your phone then shows what is open in this app, and can run commands on this Mac. It
        connects over your VPN and has to be paired first. This works while the app is open.
      </p>
      {error ? (
        <p className="net-error" role="alert">
          {error}
        </p>
      ) : null}
      {access.on ? (
        <>
          {access.problem ? (
            <p className="net-error" role="status">
              {access.problem}
            </p>
          ) : access.urls.length === 0 ? (
            <p className="net-note" role="status">
              Workspace sees no VPN on this Mac. Turn on a VPN such as Tailscale here and on your
              phone. Its address then appears here within a minute.
            </p>
          ) : null}
          {access.port !== null && access.port !== DEFAULT_DAEMON_PORT ? (
            <p className="net-note">
              This Mac uses port {access.port}, because another program had port{" "}
              {DEFAULT_DAEMON_PORT}.
            </p>
          ) : null}
          <PairAddresses urls={urls} />
        </>
      ) : null}
    </div>
  );
}
