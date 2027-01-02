import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { api, DaemonError } from "../../lib/daemon";
import { isLoopbackUrl } from "./address";
import { pairLink } from "./pairLink";
import type { PairCode as Code, PairStatus } from "./types";

/** How often the daemon is asked whether the code was used. */
const POLL_MS = 2000;

type View =
  | { state: "hidden" }
  | { state: "making" }
  | { state: "shown"; url: string; code: string; until: number }
  | { state: "over"; url: string; message: string }
  | { state: "failed"; url: string; message: string };

/**
 * The addresses a phone can reach this daemon at, each with a button for a QR
 * code that connects it there. The code is a secret while it works, so it
 * appears only after a click, and goes when it was used, when its two minutes
 * are over, and with this page.
 *
 * One list and not one component per address: the daemon keeps one code, so
 * a code for the second address ends the one for the first.
 */
export function PairAddresses({ urls }: { urls: string[] }) {
  const [view, setView] = useState<View>({ state: "hidden" });
  const alive = useRef(true);
  const shown = useRef(false);
  shown.current = view.state === "shown";

  const cancel = useCallback(() => {
    // It stops working by itself soon, so a request that fails is no harm.
    void api("/api/pair", { method: "DELETE" }).catch(() => {});
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (shown.current) cancel();
    };
  }, [cancel]);

  const show = async (url: string) => {
    setView({ state: "making" });
    try {
      const made = await api<Code>("/api/pair", { method: "POST" });
      if (!alive.current) return cancel();
      const until = Date.now() + made.expires_in_seconds * 1000;
      setView({ state: "shown", url, code: made.code, until });
    } catch (error) {
      if (!alive.current) return;
      const old = error instanceof DaemonError && error.status === 404;
      setView({
        state: "failed",
        url,
        message: old
          ? "The daemon on this machine is too old to pair a phone. Update it, or enter the address and token on the phone."
          : "Could not make a code. Try again.",
      });
    }
  };

  const until = view.state === "shown" ? view.until : null;
  useEffect(() => {
    if (until === null) return;
    const timer = setInterval(() => {
      if (Date.now() >= until) {
        setView((now) =>
          now.state === "shown"
            ? { state: "over", url: now.url, message: "The code has expired." }
            : now,
        );
        return;
      }
      api<PairStatus>("/api/pair")
        .then(({ waiting }) => {
          if (!alive.current || waiting) return;
          setView((now) =>
            now.state === "shown" && now.until === until
              ? {
                  state: "over",
                  url: now.url,
                  message: "The code was used. Your phone should be connected.",
                }
              : now,
          );
        })
        .catch(() => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [until]);

  const hide = () => {
    cancel();
    setView({ state: "hidden" });
  };

  return (
    <ul className="net-addresses">
      {urls.map((url) => (
        <li key={url}>
          <code>{url}</code>
          {isLoopbackUrl(url) ? (
            <span className="net-note"> Only for the iPhone simulator on this Mac.</span>
          ) : null}
          {view.state === "shown" && view.url === url ? (
            <Shown url={url} code={view.code} onHide={hide} />
          ) : (
            <div className="net-pair-ask">
              <button
                type="button"
                className="net-button"
                aria-label={`Pair a phone with ${url}`}
                disabled={view.state === "making"}
                onClick={() => show(url)}
              >
                Pair a phone
              </button>
              {view.state === "over" && view.url === url ? (
                <span className="net-note" role="status">
                  {view.message}
                </span>
              ) : null}
              {view.state === "failed" && view.url === url ? (
                <span className="net-error" role="alert">
                  {view.message}
                </span>
              ) : null}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function Shown({ url, code, onHide }: { url: string; code: string; onHide: () => void }) {
  const link = pairLink({ url, code });
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  // For a phone with no camera to point: the simulator.
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  };
  return (
    <div className="net-pair">
      <Qr text={link} />
      <div className="net-pair-text">
        {isLoopbackUrl(url) ? (
          <p className="net-note">
            The simulator has no camera. Copy the link and open it there. It connects to{" "}
            <code>{url}</code>.
          </p>
        ) : (
          <p className="net-note">
            Point your iPhone's Camera at this code, with Workspace and the same VPN on the phone.
            It connects to <code>{url}</code>.
          </p>
        )}
        <p className="net-note">
          Whoever scans it or has the link can use this machine as you do. It works once, for two
          minutes.
        </p>
        <div className="net-row-side">
          <button type="button" className="net-button" onClick={copy}>
            {copied === "yes" ? "Copied" : "Copy link"}
          </button>
          <button type="button" className="net-button" onClick={onHide}>
            Hide the code
          </button>
        </div>
        {copied === "failed" ? (
          <p className="net-error" role="alert">
            Could not copy the link.
          </p>
        ) : null}
      </div>
    </div>
  );
}

function Qr({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const { size, data } = encode(text, { ecc: "M", border: 4 });
    const path = data
      .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")))
      .join("");
    return { size, path };
  }, [text]);
  return (
    <svg
      className="net-qr"
      role="img"
      aria-label="Pairing code"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
    >
      <path d={path} />
    </svg>
  );
}
