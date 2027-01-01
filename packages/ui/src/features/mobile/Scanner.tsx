import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isPhoneApp } from "./connect";
import { openPairLink, setScanStop } from "./PairScreen";

/** Mirrors `Failure` in `apps/mobile/src-tauri/src/features/scan.rs`. */
const MESSAGES: Record<string, string | null> = {
  denied:
    "Workspace may not use the camera. Allow it in the phone's Settings, or enter the address and token.",
  cancelled: null,
  unavailable: "The camera does not work here. Enter the address and token.",
};

async function command(action: "scan" | "cancel"): Promise<unknown> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("scan_cmd", { action });
}

/**
 * "Scan a pairing code". What it finds goes to `PairScreen`, which asks before
 * it connects, as for a link. Nothing in a browser or the desktop app.
 */
export function ScanButton() {
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const alive = useRef(true);
  const running = useRef(false);

  const cancel = useCallback(() => void command("cancel").catch(() => {}), []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (running.current) cancel();
    };
  }, [cancel]);

  if (!isPhoneApp()) return null;

  const scan = async () => {
    if (running.current) return;
    running.current = true;
    setMessage(null);
    setScanning(true);
    setScanStop(() => {
      // Gone from the screen at once, so that the question gets the focus.
      cancel();
      setScanning(false);
    });
    let said: string | null = null;
    try {
      const link = await command("scan");
      if (typeof link === "string") {
        if (alive.current) openPairLink(link);
      } else
        said = "That is not a pairing code. On your computer: Settings, Machines, Pair a phone.";
    } catch (error) {
      const known = MESSAGES[String(error)];
      said = known === undefined ? (MESSAGES.unavailable ?? null) : known;
    }
    running.current = false;
    setScanStop(null);
    if (!alive.current) return;
    setScanning(false);
    setMessage(said);
  };

  return (
    <div className="connect-scan">
      <button type="button" onClick={scan}>
        Scan a pairing code
      </button>
      {message ? (
        <p className="connect-hint" role="alert">
          {message}
        </p>
      ) : null}
      {scanning ? <Viewfinder onCancel={cancel} /> : null}
    </div>
  );
}

/** The camera picture is behind the page, so everything but this goes. */
function Viewfinder({ onCancel }: { onCancel: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  // Layout: the focus is back before the question about a found code takes it.
  useLayoutEffect(() => {
    // What is out of sight must not take a tap or a key either.
    const behind = [...document.body.children].filter(
      (element) => !element.contains(button.current) && !element.hasAttribute("inert"),
    );
    const before = document.activeElement;
    document.documentElement.dataset.scanning = "";
    for (const element of behind) element.setAttribute("inert", "");
    button.current?.focus();
    return () => {
      delete document.documentElement.dataset.scanning;
      for (const element of behind) element.removeAttribute("inert");
      if (before instanceof HTMLElement) before.focus();
    };
  }, []);
  return createPortal(
    <div className="scan-view" role="dialog" aria-modal="true" aria-label="Scan a pairing code">
      <div className="scan-frame" />
      <p>Point the camera at the code on your computer.</p>
      <button ref={button} type="button" onClick={onCancel}>
        Cancel
      </button>
    </div>,
    document.body,
  );
}
