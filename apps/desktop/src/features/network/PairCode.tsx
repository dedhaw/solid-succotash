import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { api, DaemonError } from "../../lib/daemon";
import { pairLink } from "./pairLink";
import type { PairCode as Code, PairStatus } from "./types";

/** How often the daemon is asked whether the code was used. */
const POLL_MS = 2000;

type View =
  | { state: "hidden" }
  | { state: "making" }
  | { state: "shown"; code: string; until: number }
  | { state: "over"; message: string }
  | { state: "failed"; message: string };

/**
 * A QR code that connects a phone to the daemon at `url`. It is a secret while
 * it works, so it appears only after a click, and goes when it was used, when
 * its two minutes are over, and with this page.
 */
export function PairCode({ url }: { url: string }) {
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

  const show = async () => {
    setView({ state: "making" });
    try {
      const made = await api<Code>("/api/pair", { method: "POST" });
      if (!alive.current) return cancel();
      const until = Date.now() + made.expires_in_seconds * 1000;
      setView({ state: "shown", code: made.code, until });
    } catch (error) {
      if (!alive.current) return;
      const old = error instanceof DaemonError && error.status === 404;
      setView({
        state: "failed",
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
        setView({ state: "over", message: "The code has expired." });
        return;
      }
      api<PairStatus>("/api/pair")
        .then(({ waiting }) => {
          if (!alive.current || waiting) return;
          setView((now) =>
            now.state === "shown" && now.until === until
              ? { state: "over", message: "The code was used. Your phone should be connected." }
              : now,
          );
        })
        .catch(() => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [until]);

  if (view.state === "shown") {
    return (
      <div className="net-pair">
        <Qr text={pairLink({ url, code: view.code })} />
        <div className="net-pair-text">
          <p className="net-note">
            Point your iPhone's Camera at this code, with Workspace and the same VPN on the phone.
            It connects to <code>{url}</code>.
          </p>
          <p className="net-note">
            Whoever scans it can use this machine as you do. It works once, for two minutes.
          </p>
          <button
            type="button"
            className="net-button"
            onClick={() => {
              cancel();
              setView({ state: "hidden" });
            }}
          >
            Hide the code
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="net-pair-ask">
      <button
        type="button"
        className="net-button"
        aria-label={`Pair a phone with ${url}`}
        disabled={view.state === "making"}
        onClick={show}
      >
        Pair a phone
      </button>
      {view.state === "over" ? (
        <span className="net-note" role="status">
          {view.message}
        </span>
      ) : null}
      {view.state === "failed" ? (
        <span className="net-error" role="alert">
          {view.message}
        </span>
      ) : null}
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
