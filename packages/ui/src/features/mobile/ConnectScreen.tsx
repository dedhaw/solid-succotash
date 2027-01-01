import { useEffect, useRef, useState } from "react";
import { useCover } from "../../app/covers";
import { useShell } from "../../app/store";
import { TryNow } from "../../app/TryNow";
import { AppMark } from "../../app/ui/AppMark";
import { LoaderMark } from "../../app/ui/Loader";
import { isTauri, setDaemon } from "../../lib/daemon";
import { onStreamClosed } from "../../lib/events";
import { isLoopbackUrl } from "../network/address";
import { loadMachines, type SavedMachine } from "../network/machines";
import { ConnectForm } from "./ConnectForm";
import { checkDaemon, hasChosenDaemon } from "./connect";
import { useDaemonTarget, useEmbeddedDaemon } from "./hooks";
import { PairScreen } from "./PairScreen";

/**
 * How long "connecting" may last before we stop waiting quietly, and how long a
 * machine that did answer may be away: one that restarts, or a phone that wakes
 * up before its VPN does, is often back by then.
 */
const STALL_MS = 1500;

/** What can cover the whole app on a phone. */
export function ConnectScreen() {
  return (
    <>
      <WhichMachine />
      <PairScreen />
    </>
  );
}

/**
 * Full-screen "which machine?" prompt. Mounted for the life of the main
 * window; shows itself only when this app has no daemon of its own (a phone,
 * or a browser tab) and the one it points at is not answering. A request to a
 * mesh address with the VPN off can hang for a minute, so a connection attempt
 * that is still pending after a moment counts as not answering.
 *
 * Also shown when the daemon answers but refuses the token this app has (or
 * the lack of one): it counts as online then, and every request would fail.
 */
function WhichMachine() {
  const status = useShell((state) => state.daemonStatus);
  const embedded = useEmbeddedDaemon();
  const target = useDaemonTarget();
  const [stalled, setStalled] = useState(false);
  /** The address that answered last. */
  const [answered, setAnswered] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [refused, setRefused] = useState(false);

  const { url, token } = target;
  const online = status === "online";
  useEffect(() => {
    setStalled(false);
    if (online) {
      setDismissed(false);
      setAnswered(url);
      return;
    }
    const timer = setTimeout(() => setStalled(true), STALL_MS);
    return () => clearTimeout(timer);
  }, [online, url]);

  const ask = embedded === null && online;
  useEffect(() => {
    setRefused(false);
    if (!ask) return;
    let current = true;
    const check = () =>
      void checkDaemon(url, token).then((result) => {
        if (!current) return;
        if (result.ok) setRefused(false);
        else if (result.reason === "unauthorized") setRefused(true);
      });
    check();
    // A daemon that came back with another token may not have been missed: it
    // closes the event stream, and refuses it from then on.
    const stop = onStreamClosed(check);
    return () => {
      current = false;
      stop();
    };
  }, [ask, url, token]);

  const unreachable = stalled ? !online : status === "offline" && answered !== url;
  const shown = embedded === null && (unreachable || refused) && !dismissed;
  const screen = useRef<HTMLDivElement>(null);
  useCover("dialog", shown, screen);
  if (!shown) return null;

  const chosen = hasChosenDaemon();
  // The daemon is expected on this very device: the user picked a loopback
  // address, or this is a browser tab left on the default one. (In the phone
  // app the default address is only a placeholder; nothing was chosen yet.)
  // A VPN has no part in reaching it, so the advice below is different.
  const local = isLoopbackUrl(target.url) && (chosen || !isTauri());
  return (
    <div
      className="connect-screen"
      ref={screen}
      role="dialog"
      aria-modal="true"
      aria-labelledby="connect-title"
    >
      <div className="connect-card">
        <AppMark size={56} className="connect-mark" />
        <h1 id="connect-title">
          {refused
            ? "This daemon needs its token"
            : local
              ? "Can't reach the daemon on this machine"
              : chosen
                ? "Can't reach your machine"
                : "Connect to your machine"}
        </h1>
        {refused ? (
          <p>
            <span className="connect-target">{target.url}</span> is running, but{" "}
            {token ? "it does not accept the token saved here" : "it only answers with its token"}.
            It shows the token when it starts, unless it was given one.
          </p>
        ) : local ? (
          <p>
            <span className="connect-target">{target.url}</span> isn't answering. Start{" "}
            <code>workspaced</code> on this machine; Workspace keeps trying and reconnects by itself
            when it is up. Or connect to a different machine below.
          </p>
        ) : chosen ? (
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
        {local || refused ? null : (
          <p className="connect-vpn">
            Turn on your VPN (Tailscale, ZeroTier, NetBird or similar) on this device first. The
            daemon is only reachable through it.
          </p>
        )}
        {!refused && (chosen || local) ? (
          <div className="connect-actions connect-try">
            <TryNow />
          </div>
        ) : null}
        <SavedMachines except={chosen ? target.url : null} />
        <ConnectForm
          // Start again from what is saved whenever the target changes.
          key={`${target.url} ${refused}`}
          initialAddress={chosen || refused ? target.url : ""}
          initialToken={chosen ? (target.token ?? "") : ""}
          focusOnMount={!chosen && !refused}
          onCancel={!refused && (chosen || local) ? () => setDismissed(true) : undefined}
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

/** The other machines this device knows: one tap, with no token to type. */
function SavedMachines({ except }: { except: string | null }) {
  const [checking, setChecking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const machines = loadMachines().filter((machine) => machine.url !== except);
  if (machines.length === 0) return null;

  const connect = async ({ name, url, token }: SavedMachine) => {
    if (checking !== null) return;
    setChecking(url);
    setError(null);
    const result = await checkDaemon(url, token);
    if (!alive.current) return;
    setChecking(null);
    if (result.ok) setDaemon({ url, token: token || undefined });
    else setError(`${name}: ${result.message}`);
  };

  return (
    <section className="connect-saved" aria-labelledby="connect-saved">
      <h2 id="connect-saved">Saved machines</h2>
      {machines.map((machine) => (
        <button
          key={machine.url}
          type="button"
          aria-label={`Connect to ${machine.name}`}
          aria-busy={checking === machine.url}
          onClick={() => void connect(machine)}
        >
          <span>{machine.name}</span>
          {checking === machine.url ? <LoaderMark /> : null}
          <span className="connect-target">{machine.url}</span>
        </button>
      ))}
      {error ? (
        <p className="connect-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
