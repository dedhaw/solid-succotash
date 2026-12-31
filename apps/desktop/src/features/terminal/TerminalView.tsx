/**
 * One terminal: connects an <Xterm> to the daemon's WebSocket for that
 * terminal. The daemon replays recent output on every connection, so a view
 * can be mounted, unmounted or reconnected at any time without losing state.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useShell } from "../../app/store";
import { LoaderMark } from "../../app/ui/Loader";
import { terminalSocketUrl } from "./api";
import type { ResizeMessage, ServerMessage } from "./types";
import { Xterm, type XtermHandle } from "./Xterm";

const RECONNECT_MS = 1500;

export interface TerminalViewProps {
  id: string;
  title: string;
  /** True when this is the terminal the keyboard should go to: it takes the focus. */
  active: boolean;
  /**
   * For a terminal that stays mounted while something else is in front (a
   * pane tab): true while it is the one on screen. It is fitted again each
   * time it comes back.
   */
  visible?: boolean;
  /**
   * True when this is the user's own shell rather than a command something
   * started. Its exit code is not shown: leaving a shell is not a failure,
   * whatever status the last command happened to leave behind.
   */
  shell?: boolean;
  /**
   * The connection dropped or could not be made. The terminal may be gone
   * (removed elsewhere, or the daemon restarted), so the list is worth
   * refreshing.
   */
  onDisconnect?: () => void;
}

function exitNotice(exitCode: number | null, shell: boolean): string {
  const text = shell
    ? "Shell ended."
    : exitCode === null
      ? "Process ended."
      : `Process exited with code ${exitCode}.`;
  // Dim, on its own line.
  return `\r\n\x1b[2m[${text}]\x1b[0m\r\n`;
}

function openLink(url: string) {
  // The browser feature listens for this. If it is not there, nothing happens.
  window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url } }));
  useShell.getState().setActiveMain("browser");
}

export function TerminalView({
  id,
  title,
  active,
  visible,
  shell = false,
  onDisconnect,
}: TerminalViewProps) {
  const xterm = useRef<XtermHandle>(null);
  const socket = useRef<WebSocket | null>(null);
  const exited = useRef(false);
  const [connected, setConnected] = useState<boolean | null>(null);
  const disconnected = useRef(onDisconnect);
  disconnected.current = onDisconnect;
  const isShell = useRef(shell);
  isShell.current = shell;

  const sendResize = useCallback((cols: number, rows: number) => {
    const current = socket.current;
    if (!current || current.readyState !== WebSocket.OPEN || cols < 1 || rows < 1) return;
    const message: ResizeMessage = { type: "resize", cols, rows };
    current.send(JSON.stringify(message));
  }, []);

  const sendInput = useCallback((bytes: Uint8Array<ArrayBuffer>) => {
    const current = socket.current;
    if (!current || current.readyState !== WebSocket.OPEN || exited.current) return;
    current.send(bytes);
  }, []);

  useEffect(() => {
    if (typeof WebSocket === "undefined") return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      const current = new WebSocket(terminalSocketUrl(id));
      current.binaryType = "arraybuffer";
      socket.current = current;

      current.onopen = () => {
        // The daemon is about to replay everything this terminal remembers.
        xterm.current?.reset();
        exited.current = false;
        setConnected(true);
        // Null for a terminal that has never been visible here (a tab in the
        // background): it has no size to ask for, and asking for a made-up one
        // would garble the window that is showing it. Xterm reports the real
        // size through `onResize` once the tab is shown.
        const size = xterm.current?.size();
        if (size) sendResize(size.cols, size.rows);
      };
      current.onmessage = (message) => {
        if (typeof message.data !== "string") {
          xterm.current?.write(new Uint8Array(message.data as ArrayBuffer));
          return;
        }
        let parsed: Partial<ServerMessage> | null;
        try {
          parsed = JSON.parse(message.data) as Partial<ServerMessage> | null;
        } catch {
          return;
        }
        if (parsed?.type === "exit") {
          exited.current = true;
          xterm.current?.write(exitNotice(parsed.exit_code ?? null, isShell.current));
        } else if (parsed?.type === "reset") {
          // We fell too far behind to be sent everything. The next frame is
          // the whole scrollback: start again from it rather than show a gap.
          xterm.current?.reset();
        }
      };
      current.onerror = () => current.close();
      current.onclose = () => {
        if (socket.current === current) socket.current = null;
        if (disposed) return;
        setConnected(false);
        disconnected.current?.();
        retry = setTimeout(connect, RECONNECT_MS);
      };
    };
    connect();

    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      const current = socket.current;
      socket.current = null;
      current?.close();
    };
  }, [id, sendResize]);

  useEffect(() => {
    if (!active) return;
    // Someone typing elsewhere (the command palette, a form) keeps the keyboard.
    const now = document.activeElement;
    const typing =
      now instanceof HTMLElement &&
      (now.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(now.tagName)) &&
      !now.closest(".tl-term");
    if (!typing) xterm.current?.focus();
  }, [active]);

  useEffect(() => {
    if (visible) xterm.current?.fit();
  }, [visible]);

  return (
    <div className="tl-term">
      <Xterm
        ref={xterm}
        label={`Terminal: ${title}`}
        onInput={sendInput}
        onResize={sendResize}
        onLink={openLink}
      />
      {connected === false ? (
        <p className="tl-notice" role="status">
          <LoaderMark />
          Connection lost. Reconnecting…
        </p>
      ) : null}
    </div>
  );
}
