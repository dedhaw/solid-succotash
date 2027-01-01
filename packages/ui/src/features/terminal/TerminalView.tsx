/**
 * One terminal: connects an <Xterm> to the daemon's WebSocket for that
 * terminal. The daemon replays recent output on every connection, so a view
 * can be mounted, unmounted or reconnected at any time without losing state.
 */
import {
  type ClipboardEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "../../app/overlays";
import { useShell } from "../../app/store";
import { LoaderMark } from "../../app/ui/Loader";
import { dropFailure, filesOf, hasFiles, keepFiles, shellQuote } from "../../lib/drops";
import { DIAL_LIMIT_MS, isStreamDown, onConnectionBack, onConnectionLost } from "../../lib/events";
import { focusForTyping, isTouchOnly } from "../../lib/touch";
import { clearTerminal, terminalSocketUrl } from "./api";
import { KeyRow } from "./KeyRow";
import { type ExtraKey, keyBytes, withCtrl } from "./keys";
import { setShown, wasShown } from "./replay";
import type { ResizeMessage, ServerMessage } from "./types";
import { restarts, Unsent } from "./unsent";
import { Xterm, type XtermHandle } from "./Xterm";

const RECONNECT_MS = 1500;
/** The replay comes at once. After this long there is none. */
const SILENT_MS = 1000;
const NOT_SENT = "What you typed without a connection was not sent";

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

/** The daemon forgets the output and tells every view of the terminal, this one too. */
function clear(id: string) {
  clearTerminal(id).catch(() => toast("Could not clear the terminal"));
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
  const unsent = useRef(new Unsent());
  const isShell = useRef(shell);
  isShell.current = shell;

  const sendResize = useCallback((cols: number, rows: number) => {
    const current = socket.current;
    if (!current || current.readyState !== WebSocket.OPEN || cols < 1 || rows < 1) return;
    const message: ResizeMessage = { type: "resize", cols, rows };
    current.send(JSON.stringify(message));
  }, []);

  const sendInput = useCallback((bytes: Uint8Array<ArrayBuffer>) => {
    if (exited.current) return;
    const current = socket.current;
    // What is already waiting goes first.
    if (current?.readyState === WebSocket.OPEN && !unsent.current.waiting) current.send(bytes);
    else if (isTouchOnly()) unsent.current.add(bytes);
  }, []);

  // Ctrl of the key row (KeyRow.tsx) goes with whatever is typed next. The ref
  // is what counts: two keys can arrive before React draws again.
  const ctrlHeld = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  const holdCtrl = useCallback((held: boolean) => {
    ctrlHeld.current = held;
    setCtrl(held);
  }, []);
  const typed = useCallback(
    (bytes: Uint8Array<ArrayBuffer>) => {
      const held = ctrlHeld.current;
      if (held) holdCtrl(false);
      sendInput(held ? withCtrl(bytes) : bytes);
    },
    [sendInput, holdCtrl],
  );
  const onKey = (key: ExtraKey) => {
    const bytes = keyBytes(key, ctrlHeld.current, xterm.current?.applicationCursor() ?? false);
    holdCtrl(false);
    xterm.current?.type(bytes);
  };

  const [selected, setSelected] = useState(false);
  const copy = async () => {
    if (!(await xterm.current?.copy())) toast("Could not copy");
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) xterm.current?.paste(text);
      else toast("There is no text to paste");
    } catch {
      toast("Could not read the clipboard");
    }
  };

  useEffect(() => {
    if (typeof WebSocket === "undefined") return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let limit: ReturnType<typeof setTimeout> | undefined;
    /** How many restarts of the daemon the last replay told of. */
    let restarted: number | null = null;

    const connect = () => {
      const current = new WebSocket(terminalSocketUrl(id));
      clearTimeout(limit);
      limit = setTimeout(() => {
        if (current.readyState === WebSocket.CONNECTING) current.close();
      }, DIAL_LIMIT_MS);
      current.binaryType = "arraybuffer";
      socket.current = current;
      // The next output is everything the terminal remembers, not news.
      let replay = true;
      const sendUnsent = () => {
        if (!unsent.current.waiting) return;
        const chunks = unsent.current.take();
        if (chunks) chunks.forEach(sendInput);
        else toast(NOT_SENT);
      };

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
        // A program that has printed nothing has nothing to replay.
        setTimeout(() => {
          if (socket.current === current && replay) sendUnsent();
        }, SILENT_MS);
      };
      current.onmessage = (message) => {
        if (typeof message.data !== "string") {
          const output = new Uint8Array(message.data as ArrayBuffer);
          if (!replay) {
            xterm.current?.write(output);
            return;
          }
          replay = false;
          if (wasShown(id)) xterm.current?.replay(output);
          else xterm.current?.write(output);
          setShown(id);
          const before = restarted;
          restarted = restarts(output);
          if (before !== null && restarted > before && unsent.current.waiting) {
            unsent.current.take();
            toast(NOT_SENT);
          }
          sendUnsent();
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
          replay = true;
        }
      };
      current.onerror = () => current.close();
      current.onclose = () => {
        if (disposed || socket.current !== current) return;
        socket.current = null;
        setConnected(false);
        disconnected.current?.();
        wait();
      };
    };
    const wait = () => {
      retry = setTimeout(() => {
        // With the event stream down the daemon is away: `onConnectionBack` says when.
        if (!isStreamDown()) connect();
      }, RECONNECT_MS);
    };
    connect();
    // The daemon is back: no need to wait for the next try.
    const stopWaiting = onConnectionBack(() => {
      if (socket.current) return;
      if (retry) clearTimeout(retry);
      retry = null;
      connect();
    });
    // Typing into a dead connection goes nowhere, and it can look open for
    // many minutes. One that is already waiting to be dialled again is not here.
    const stopWatching = onConnectionLost(() => {
      const dead = socket.current;
      if (!dead) return;
      socket.current = null;
      dead.close();
      if (!isStreamDown()) connect();
    });

    return () => {
      disposed = true;
      stopWatching();
      stopWaiting();
      clearTimeout(limit);
      if (retry) clearTimeout(retry);
      const current = socket.current;
      socket.current = null;
      current?.close();
    };
  }, [id, sendResize, sendInput]);

  useEffect(() => {
    if (!active) return;
    // Someone typing elsewhere (the command palette, a form) keeps the keyboard.
    const now = document.activeElement;
    const typing =
      now instanceof HTMLElement &&
      (now.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(now.tagName)) &&
      !now.closest(".tl-term");
    if (!typing) focusForTyping(xterm.current);
  }, [active]);

  useEffect(() => {
    if (visible) xterm.current?.fit();
  }, [visible]);

  // Files being dragged over the terminal; a drag over a child fires its own
  // enter and leave, so they are counted.
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);

  /**
   * Types the path of each file at the prompt, as a terminal does for a file
   * dropped on it. The daemon keeps the file first, so the path is one the
   * program can read, whichever machine the app is on.
   */
  const typeFiles = useCallback((files: File[]) => {
    if (files.length === 0 || exited.current) return;
    keepFiles(files)
      .then((kept) => {
        // A space after, so the next thing typed is not part of the path.
        xterm.current?.paste(`${kept.map((file) => shellQuote(file.path)).join(" ")} `);
        xterm.current?.focus();
      })
      .catch((cause: unknown) => toast(dropFailure(cause)));
  }, []);

  const onDragEnter = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    dragDepth.current += 1;
    setDropping(true);
  };
  const onDragLeave = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropping(false);
  };
  const onDragOver = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    // This is what tells the browser that a drop is welcome here.
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };
  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDropping(false);
    typeFiles(filesOf(event.dataTransfer));
  };
  // Before xterm sees it: xterm pastes text only, so a copied picture did
  // nothing. Text is left to xterm, also when a file comes with it (a table
  // copied from a spreadsheet is both its text and a picture of it).
  const onPaste = (event: ClipboardEvent) => {
    const files = filesOf(event.clipboardData);
    if (files.length === 0 || event.clipboardData.getData("text/plain")) return;
    event.preventDefault();
    event.stopPropagation();
    typeFiles(files);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target, not a control; the terminal inside takes the keyboard
    <div
      className="tl-term"
      data-dropping={dropping || undefined}
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onPasteCapture={onPaste}
      // There is one size for everyone who shows this terminal, and the last to
      // ask has it. Whoever comes to type here wants it to fit here.
      onFocus={() => {
        const size = xterm.current?.size();
        if (size) sendResize(size.cols, size.rows);
      }}
    >
      <Xterm
        ref={xterm}
        label={`Terminal: ${title}`}
        onInput={typed}
        onResize={sendResize}
        onLink={openLink}
        onClear={() => clear(id)}
        onSelect={setSelected}
      />
      {isTouchOnly() ? (
        <KeyRow
          ctrl={ctrl}
          onCtrl={() => holdCtrl(!ctrlHeld.current)}
          onKey={onKey}
          selected={selected}
          onCopy={() => void copy()}
          onPaste={() => void paste()}
        />
      ) : null}
      {connected === false ? (
        <p className="tl-notice" role="status">
          <LoaderMark />
          Connection lost. Reconnecting…
        </p>
      ) : null}
    </div>
  );
}
