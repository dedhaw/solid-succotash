import { Plus, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { type Command, isMac, useCommands } from "../../app/commands";
import { useIsFront, useShell } from "../../app/store";
import { DaemonError, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { clearTerminal, createTerminal, listTerminals, removeTerminal } from "./api";
import type { FocusTerminalDetail, TerminalInfo } from "./types";
import "./terminal.css";
import { Loader } from "../../app/ui/Loader";

// Loaded on first use: xterm.js is large, and only needed once a terminal exists.
const TerminalView = lazy(() =>
  import("./TerminalView").then((module) => ({ default: module.TerminalView })),
);

function describe(error: unknown): string {
  if (error instanceof DaemonError) return error.message;
  return "The daemon did not answer. Check that it is running and reachable.";
}

function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "/";
}

/**
 * What a tab says about a process that has ended. Only a command something
 * started (an agent, a login) that failed is a warning. The user's own shell
 * just "ended", whatever status its last command left behind: on macOS a
 * plain `exit` in a fresh shell reports 1.
 */
function endState(terminal: TerminalInfo): { label: string; failed: boolean } | null {
  if (terminal.running) return null;
  if (terminal.shell || terminal.exit_code === null) return { label: "ended", failed: false };
  return { label: `exit ${terminal.exit_code}`, failed: terminal.exit_code !== 0 };
}

const CLOSED_NOTICE = "That terminal was closed.";

/** Brings the Terminal tab to the front, past the welcome screen. */
function showPanel() {
  const shell = useShell.getState();
  shell.dismissWelcome();
  shell.setActiveMain("terminal");
}

export function TerminalPanel() {
  const activeWorktree = useShell((state) => state.activeWorktree);
  // The tab shortcuts are shared with the editor and the browser: whichever
  // panel is on screen answers them. The welcome screen covers all three.
  const front = useIsFront("terminal");
  const daemonStatus = useShell((state) => state.daemonStatus);
  /** Null until the first answer from the daemon. */
  const [terminals, setTerminals] = useState<TerminalInfo[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  /** Says that a terminal another feature asked for no longer exists. */
  const [notice, setNotice] = useState<string | null>(null);
  const latestRefresh = useRef(0);
  /** The terminals as last rendered, for handlers that outlive a render. */
  const known = useRef<TerminalInfo[]>([]);
  /**
   * A terminal another feature asked to show that was not in the list: it is
   * selected, or reported as closed, by the first refresh started after the
   * request (`after` is the last refresh started before it).
   */
  const wanted = useRef<{ id: string; after: number } | null>(null);

  const refresh = useCallback(async () => {
    const ticket = ++latestRefresh.current;
    try {
      const list = await listTerminals();
      // A slower, older answer must not overwrite a newer one.
      if (ticket !== latestRefresh.current) return;
      setTerminals(list);
      setLoadError(null);
      const request = wanted.current;
      if (request && ticket > request.after) {
        wanted.current = null;
        if (list.some((terminal) => terminal.id === request.id)) setSelected(request.id);
        // Otherwise keep showing what was selected, and say why nothing moved.
        else setNotice(CLOSED_NOTICE);
      }
    } catch (error) {
      if (ticket !== latestRefresh.current) return;
      setLoadError(describe(error));
    }
  }, []);

  // Load now, and again whenever the set of terminals may have changed.
  useEffect(() => {
    refresh();
    const stopEvents = subscribe(() => refresh(), "terminal");
    const stopTarget = onDaemonChange(() => {
      setTerminals(null);
      refresh();
    });
    return () => {
      stopEvents();
      stopTarget();
    };
  }, [refresh]);

  useEffect(() => {
    if (daemonStatus === "online") refresh();
  }, [daemonStatus, refresh]);

  // Other features ask for a terminal to be shown (an agent's, a login's).
  useEffect(() => {
    const onFocus = (event: Event) => {
      const id = (event as CustomEvent<Partial<FocusTerminalDetail> | null>).detail?.id;
      if (typeof id !== "string") return;
      setNotice(null);
      if (known.current.some((terminal) => terminal.id === id)) {
        wanted.current = null;
        setSelected(id);
        return;
      }
      // Not one we know: it was just started, or it has been closed. Ask the
      // daemon before selecting anything.
      wanted.current = { id, after: latestRefresh.current };
      refresh();
    };
    window.addEventListener("workspace:focus-terminal", onFocus);
    return () => window.removeEventListener("workspace:focus-terminal", onFocus);
  }, [refresh]);

  const open = async () => {
    setCreating(true);
    setActionError(null);
    setNotice(null);
    try {
      const created = await createTerminal(activeWorktree ? { cwd: activeWorktree } : {});
      // A list that was requested before the terminal existed may still be on
      // its way (other clients' terminals cause refreshes all the time). It
      // must not take the new tab away again: discard it and ask afresh.
      latestRefresh.current += 1;
      refresh();
      setTerminals((current) => [
        ...(current ?? []).filter((terminal) => terminal.id !== created.id),
        created,
      ]);
      setSelected(created.id);
    } catch (error) {
      setActionError(`Could not open a terminal. ${describe(error)}`);
    } finally {
      setCreating(false);
    }
  };

  const list = terminals ?? [];
  known.current = list;
  const current = list.find((terminal) => terminal.id === selected) ?? list[list.length - 1];

  const close = async (terminal: TerminalInfo) => {
    setActionError(null);
    try {
      await removeTerminal(terminal.id);
    } catch (error) {
      // Already gone is what we wanted.
      if (!(error instanceof DaemonError && error.status === 404)) {
        setActionError(`Could not close ${terminal.title}. ${describe(error)}`);
        return;
      }
    }
    // As in `open`: an older list still on its way would bring the tab back.
    latestRefresh.current += 1;
    refresh();
    const index = list.findIndex((item) => item.id === terminal.id);
    const neighbour = list[index + 1] ?? list[index - 1];
    if (current?.id === terminal.id) setSelected(neighbour?.id ?? null);
    setTerminals((items) => (items ?? []).filter((item) => item.id !== terminal.id));
  };

  const select = (id: string) => {
    setNotice(null);
    setSelected(id);
  };

  // On a narrow screen the tab row scrolls sideways; keep the shown tab in it.
  const currentId = current?.id;
  useEffect(() => {
    if (!currentId) return;
    // The tab's wrapper, so that its close button comes into view with it.
    const tab = document.getElementById(`terminal-tab-${currentId}`)?.parentElement;
    tab?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [currentId]);

  const cycle = (delta: -1 | 1) => {
    const index = list.findIndex((terminal) => terminal.id === current?.id);
    const next = list[(index + delta + list.length) % list.length];
    if (next) select(next.id);
  };

  const commands: Command[] = [
    {
      id: "terminal.new",
      title: "New terminal",
      group: "Terminal",
      // Control+Shift+` as in VS Code (a terminal that has the focus keeps Control keys).
      shortcut: ["Mod+T", "Ctrl+Shift+`"],
      keywords: ["shell", "console", "open"],
      run: () => {
        showPanel();
        if (!creating) return open();
      },
    },
    {
      id: "terminal.close",
      title: "Close terminal",
      group: "Terminal",
      // Control+W deletes a word in a shell, so only Command+W may close one.
      shortcut: isMac() ? "Mod+W" : undefined,
      keywords: ["kill", "end"],
      enabled: front && current !== undefined,
      run: () => {
        if (current) return close(current);
      },
    },
    {
      id: "terminal.clear",
      title: "Clear terminal",
      group: "Terminal",
      keywords: ["scrollback", "screen", "output", "erase"],
      enabled: front && current !== undefined,
      run: () => (current ? clearTerminal(current.id) : undefined),
    },
    {
      id: "terminal.next",
      title: "Next terminal",
      group: "Terminal",
      // With Shift held the key arrives as "}", not "]".
      shortcut: "Mod+Shift+]",
      keywords: ["tab", "switch"],
      enabled: front && list.length > 1,
      run: () => cycle(1),
    },
    {
      id: "terminal.previous",
      title: "Previous terminal",
      group: "Terminal",
      shortcut: "Mod+Shift+[",
      keywords: ["tab", "switch"],
      enabled: front && list.length > 1,
      run: () => cycle(-1),
    },
    ...list.map(
      (terminal): Command => ({
        id: `terminal.show.${terminal.id}`,
        // Titles repeat ("zsh"); the folder tells them apart, as on the tabs.
        title: `Switch to terminal: ${terminal.title} (${folderName(terminal.cwd)})`,
        group: "Terminal",
        keywords: [terminal.cwd],
        run: () => {
          showPanel();
          select(terminal.id);
        },
      }),
    ),
  ];
  useCommands(commands);

  const newButton = (
    <button type="button" className="terminal-new" onClick={open} disabled={creating}>
      <Plus size={14} aria-hidden="true" />
      <span className="terminal-new-label">New terminal</span>
    </button>
  );
  const closedNotice = notice ? (
    <p className="terminal-info" role="status">
      {notice}
    </p>
  ) : null;

  if (list.length === 0) {
    return (
      <div className="terminal terminal-empty">
        {terminals === null && loadError === null ? (
          <Loader label="Loading terminals…" />
        ) : loadError !== null ? (
          <>
            <p role="alert">Could not load terminals. {loadError}</p>
            <button type="button" className="terminal-new" onClick={refresh}>
              Try again
            </button>
          </>
        ) : (
          <>
            {closedNotice}
            <p>No terminals open.</p>
            <p className="terminal-hint">
              {activeWorktree
                ? `A new terminal starts in ${activeWorktree}.`
                : "A new terminal starts in your home folder. Select a worktree to start there instead."}
            </p>
            {newButton}
            {actionError ? <p role="alert">{actionError}</p> : null}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="terminal">
      <div className="terminal-bar">
        <div className="terminal-tabs" role="tablist" aria-label="Terminals">
          {list.map((terminal) => {
            const state = endState(terminal);
            const isCurrent = terminal.id === current?.id;
            return (
              <div
                key={terminal.id}
                className={isCurrent ? "terminal-tab selected" : "terminal-tab"}
                role="presentation"
              >
                <button
                  type="button"
                  role="tab"
                  id={`terminal-tab-${terminal.id}`}
                  aria-selected={isCurrent}
                  aria-controls={`terminal-pane-${terminal.id}`}
                  title={terminal.cwd}
                  onClick={() => select(terminal.id)}
                >
                  <span className="terminal-tab-title">{terminal.title}</span>
                  <span className="terminal-tab-cwd">{folderName(terminal.cwd)}</span>
                  {state ? (
                    <span
                      className={state.failed ? "terminal-tab-state failed" : "terminal-tab-state"}
                    >
                      {state.label}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="icon-button terminal-tab-close"
                  onClick={() => close(terminal)}
                >
                  <X size={13} aria-hidden="true" />
                  <span className="sr-only">Close {terminal.title}</span>
                </button>
              </div>
            );
          })}
        </div>
        {newButton}
      </div>
      {closedNotice}
      {actionError ? (
        <p className="terminal-error" role="alert">
          {actionError}
        </p>
      ) : null}
      {loadError ? (
        <p className="terminal-error" role="alert">
          Could not refresh terminals. {loadError}
        </p>
      ) : null}
      <div className="terminal-panes">
        {/* Every view stays mounted, so switching tabs keeps what is on screen. */}
        {list.map((terminal) => (
          <div
            key={terminal.id}
            className="terminal-pane"
            role="tabpanel"
            id={`terminal-pane-${terminal.id}`}
            aria-labelledby={`terminal-tab-${terminal.id}`}
            hidden={terminal.id !== current?.id}
          >
            <Suspense fallback={null}>
              <TerminalView
                id={terminal.id}
                title={terminal.title}
                active={terminal.id === current?.id}
                shell={terminal.shell === true}
                onDisconnect={refresh}
              />
            </Suspense>
          </div>
        ))}
      </div>
    </div>
  );
}
