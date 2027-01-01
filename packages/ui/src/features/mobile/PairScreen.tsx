import { useCallback, useEffect, useRef, useState } from "react";
import { useCover } from "../../app/covers";
import { AppMark } from "../../app/ui/AppMark";
import { LoaderMark } from "../../app/ui/Loader";
import { getDaemon, isTauri, setDaemon } from "../../lib/daemon";
import { rememberMachine } from "../network/machines";
import { type PairTarget, readPairLink } from "../network/pairLink";
import { checkDaemon, claimPairing, hasChosenDaemon } from "./connect";

/** A link from the scanner. Nothing happens when no `PairScreen` is mounted. */
let show: ((link: string) => void) | null = null;
export const openPairLink = (link: string) => show?.(link);

/** Ends the scan that is running: the picture of the camera covers the question. */
let stopScan: (() => void) | null = null;
export const setScanStop = (stop: (() => void) | null) => {
  stopScan = stop;
};

/** The link that opened the app, if one did (`apps/mobile/src-tauri/src/features/links.rs`). */
async function takeLink(): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  const link = await invoke("links_cmd", { action: "take_pair" });
  return typeof link === "string" ? link : null;
}

/** Calls `onLink` with every link the app is opened with, the first one included. */
function usePairLinks(onLink: (link: string) => void) {
  useEffect(() => {
    if (!isTauri()) return;
    let current = true;
    let stop = () => {};
    const take = () =>
      takeLink()
        .then((link) => {
          if (current && link !== null) onLink(link);
        })
        // The desktop app before this command, or a test.
        .catch(() => {});
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen("links:pair", take))
      .then((unlisten) => {
        if (current) stop = unlisten;
        else unlisten();
      })
      .catch(() => {})
      // After listening, so that no link falls in between.
      .then(take);
    return () => {
      current = false;
      stop();
    };
  }, [onLink]);
}

/**
 * Asks before connecting to the machine in a pairing link. Anybody can send a
 * link, so nothing is sent to that address until the person says yes.
 */
export function PairScreen() {
  const [link, setLink] = useState<{ target: PairTarget | null } | null>(null);
  const onLink = useCallback((text: string) => {
    stopScan?.();
    setLink({ target: readPairLink(text) });
  }, []);
  usePairLinks(onLink);
  useEffect(() => {
    show = onLink;
    return () => {
      show = null;
    };
  }, [onLink]);
  if (!link) return null;
  // A second link while the first is on screen starts over.
  const key = link.target ? `${link.target.url} ${link.target.code}` : "";
  return <PairPrompt key={key} target={link.target} onClose={() => setLink(null)} />;
}

export function PairPrompt({
  target,
  onClose,
}: {
  target: PairTarget | null;
  onClose: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const screen = useRef<HTMLDivElement>(null);
  useCover("dialog", true, screen);
  const alive = useRef(true);
  /** The code works once: a second try goes on with what it gave. */
  const token = useRef<string | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const connect = async ({ url, code }: PairTarget) => {
    setChecking(true);
    setError(null);
    if (token.current === null) {
      const claimed = await claimPairing(url, code);
      if (!alive.current) return;
      if (!claimed.ok) {
        setChecking(false);
        setError(claimed.message);
        setOver(claimed.over === true);
        return;
      }
      token.current = claimed.token;
    }
    const result = await checkDaemon(url, token.current);
    if (!alive.current) return;
    setChecking(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    rememberMachine(result.url, token.current);
    setDaemon({ url: result.url, token: token.current });
    onClose();
  };

  const now = hasChosenDaemon() ? getDaemon().url : null;
  return (
    <div
      className="connect-screen"
      ref={screen}
      role="dialog"
      aria-modal="true"
      aria-labelledby="pair-title"
    >
      <div className="connect-card">
        <AppMark size={56} className="connect-mark" />
        <h1 id="pair-title">
          {target ? "Connect to this machine?" : "This pairing link does not work"}
        </h1>
        {target ? (
          <>
            <p className="connect-target connect-pair-target">{target.url}</p>
            <p>
              Go on only if this is the address next to the code on your own computer. What you type
              here goes to that machine.
              {now && now !== target.url ? (
                <>
                  {" "}
                  This phone then leaves <span className="connect-target">{now}</span>.
                </>
              ) : null}
            </p>
          </>
        ) : (
          <p>It is not complete. On your computer, open Settings, Machines and show a new code.</p>
        )}
        {error ? (
          <p className="connect-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="connect-actions">
          {target && !over ? (
            <button
              type="button"
              className="connect-primary"
              disabled={checking}
              onClick={() => connect(target)}
            >
              {checking ? <LoaderMark /> : null}
              {checking ? "Connecting…" : error ? "Try again" : "Connect"}
            </button>
          ) : null}
          <button type="button" className="connect-secondary" onClick={onClose}>
            {target && !over ? "Cancel" : "Close"}
          </button>
        </div>
      </div>
    </div>
  );
}
